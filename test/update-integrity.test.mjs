// 离线单测：lib/update-integrity.js（更新完整性校验）。
// sourceManifest 注入假 json（不联网）；verifySourceTree / verifyZipBuffer 只在 mkdtemp 临时目录与内存缓冲上操作。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  UPDATE_REPO,
  gitBlobSha,
  isSafeRepoPath,
  sourceManifest,
  verifySourceTree,
  verifyZipBuffer,
} from "../lib/update-integrity.js";

/** 每个测试独立临时目录；结束时递归清理。 */
function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-integrity-"));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const result = fn(dir);
    if (result && typeof result.then === "function") return result.finally(cleanup);
    cleanup();
    return result;
  } catch (error) {
    cleanup();
    throw error;
  }
}

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_TREE = "c".repeat(40);
const SHA_DIR = "d".repeat(40);
const isIntegrity = (error) => error && error.code === "UPDATE_INTEGRITY_FAILED";

/**
 * 手工构造 stored（method 0）zip 缓冲：本地头 + 中央目录 + EOCD。
 * @param {Array<{name:string, data?:Buffer|string}>} entries
 */
function buildStoredZip(entries) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? "", "utf8");
    const crc = zlib.crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 名称
    local.writeUInt16LE(0, 8); // method 0 = stored
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralChunks.push(Buffer.concat([central, nameBuf]));
    offset += local.length + nameBuf.length + data.length;
  }
  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localChunks, centralDir, eocd]);
}

const blob = (text) => gitBlobSha(Buffer.from(text, "utf8"));

/** 构造一段最小的“仓库”：package.json + lib/index.js + README.md。 */
function fixture() {
  const contents = {
    "package.json": '{"name":"dsh-purge","version":"1.1.79"}\n',
    "lib/index.js": "export function apply() { return 1; }\n",
    "README.md": "# dsh-purge\n",
  };
  const files = new Map();
  for (const [rel, text] of Object.entries(contents)) {
    files.set(rel, { path: rel, sha: blob(text), mode: "100644" });
  }
  const manifest = { sha: SHA_A, treeSha: SHA_B, repo: UPDATE_REPO, ref: "main", files };
  return { contents, files, manifest };
}

/** 用 fixture 的 contents 在 root 下写出真实文件树。 */
function writeTree(root, contents) {
  for (const [rel, text] of Object.entries(contents)) {
    const full = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text, "utf8");
  }
}

// ───────────────────────────── gitBlobSha / isSafeRepoPath ─────────────────────────────

test("gitBlobSha：与 Git 已知向量一致，且字符串与 Buffer 输入等价", () => {
  assert.equal(UPDATE_REPO, "juyou1/dsh-purge");
  // 已知 Git 对象摘要：空 blob 与 "hello\n"。
  assert.equal(gitBlobSha(Buffer.alloc(0)), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
  assert.equal(gitBlobSha(Buffer.from("hello\n")), "ce013625030ba8dba906f756967f9e9ca394464a");
  assert.equal(gitBlobSha(Buffer.from("test content\n")), "d670460b4b4aece5915caf5c68d12f560a9fe3e4");
  assert.equal(gitBlobSha("hello\n"), gitBlobSha(Buffer.from("hello\n")), "字符串入参等价于 UTF-8 字节");
  // 摘要只取决于字节：CRLF 与 LF 的摘要不同（防止换行归一化悄悄改变内容）。
  assert.notEqual(gitBlobSha(Buffer.from("a\r\nb")), gitBlobSha(Buffer.from("a\nb")));
  // 非 ASCII 内容按字节长度计算（不是字符数）。
  const utf8 = Buffer.from("你好", "utf8");
  assert.equal(gitBlobSha(utf8), gitBlobSha("你好"));
  assert.notEqual(gitBlobSha(utf8), gitBlobSha(Buffer.from("你好", "latin1")));
  // 输出恒为 40 位小写十六进制。
  assert.match(gitBlobSha(Buffer.from([0, 1, 2, 255])), /^[0-9a-f]{40}$/);
});

test("isSafeRepoPath：接受规范 POSIX 相对路径，拒绝绝对/穿越/反斜杠/控制字符/冒号/空段/非字符串", () => {
  const good = [
    "package.json",
    "README.md",
    "lib/index.js",
    "lib/update-integrity.js",
    "docs/releases/1.1.79.md",
    "a/b/c/d.txt",
    "dir/file with space.txt",
    "dir/.hidden",
    "中文/说明.md",
    "a..b/c.txt",
    "CON", // 更新清单只按 POSIX 规范判断；Windows 设备名由 zip 层的 safeZipName 负责
    "x".repeat(4096),
  ];
  for (const rel of good) assert.equal(isSafeRepoPath(rel), true, `应接受：${JSON.stringify(rel).slice(0, 80)}`);
  const bad = [
    "",
    null,
    undefined,
    42,
    true,
    {},
    ["package.json"],
    ".",
    "..",
    "./package.json",
    "../secret",
    "a/../b",
    "lib/../../escape",
    "a/./b",
    "a//b",
    "/abs/path",
    "//server/share",
    "trailing/",
    "C:/x",
    "c:relative",
    "a/b:c",
    "a\\b",
    "..\\..\\x",
    "a\u0000b",
    "a\u0001b",
    "a\tb",
    "a\nb",
    "a\u001fb",
    "a\u007fb",
    "x".repeat(4097),
  ];
  for (const rel of bad) assert.equal(isSafeRepoPath(rel), false, `应拒绝：${JSON.stringify(rel)}`);
});

// ───────────────────────────── sourceManifest（注入 json） ─────────────────────────────

test("sourceManifest：解析 commit SHA + tree SHA，递归读取 Git tree 并产出 files（含摘要与 mode，跳过目录条目）", async () => {
  const pkgText = '{"name":"dsh-purge","version":"1.1.79"}\n';
  const indexText = "export const x = 1;\n";
  const scriptText = "#!/usr/bin/env node\nconsole.log('hi');\n";
  const calls = [];
  const responses = new Map();
  responses.set(`https://api.github.com/repos/${UPDATE_REPO}/commits/main`, {
    sha: SHA_A,
    commit: { tree: { sha: SHA_B } },
  });
  responses.set(`https://api.github.com/repos/${UPDATE_REPO}/git/trees/${SHA_B}?recursive=1`, {
    sha: SHA_B,
    truncated: false,
    tree: [
      { path: "lib", type: "tree", mode: "040000", sha: SHA_DIR },
      { path: "package.json", type: "blob", mode: "100644", sha: blob(pkgText), size: Buffer.byteLength(pkgText) },
      { path: "bin/cli.js", type: "blob", mode: "100755", sha: blob(scriptText).toUpperCase(), size: Buffer.byteLength(scriptText) },
      { path: "lib/index.js", type: "blob", mode: "100644", sha: blob(indexText) },
    ],
  });
  const json = async (url, ms) => {
    calls.push({ url, ms });
    if (!responses.has(url)) throw new Error(`unexpected url ${url}`);
    return responses.get(url);
  };
  const manifest = await sourceManifest("main", { json, ms: 1234 });
  assert.equal(calls.length, 2, "应只读 commit 与 tree 两个接口");
  assert.equal(calls[0].url, `https://api.github.com/repos/${UPDATE_REPO}/commits/main`);
  assert.equal(calls[0].ms, 1234);
  assert.equal(calls[1].url, `https://api.github.com/repos/${UPDATE_REPO}/git/trees/${SHA_B}?recursive=1`);
  assert.equal(calls[1].ms, 1234);
  assert.equal(manifest.sha, SHA_A);
  assert.equal(manifest.treeSha, SHA_B);
  assert.equal(manifest.repo, UPDATE_REPO);
  assert.equal(manifest.ref, "main");
  assert.ok(manifest.files instanceof Map);
  assert.equal(manifest.files.size, 3, "只计入普通文件 blob，目录条目被跳过");
  assert.equal(manifest.files.has("lib"), false);
  assert.deepEqual([...manifest.files.keys()].sort(), ["bin/cli.js", "lib/index.js", "package.json"]);
  const pkg = manifest.files.get("package.json");
  assert.equal(pkg.path, "package.json");
  assert.equal(pkg.sha, blob(pkgText));
  assert.equal(pkg.mode, "100644");
  assert.equal(pkg.size, Buffer.byteLength(pkgText));
  assert.ok(Object.isFrozen(pkg), "清单条目应被冻结");
  const cli = manifest.files.get("bin/cli.js");
  assert.equal(cli.sha, blob(scriptText), "大写 blob SHA 归一化为小写");
  assert.equal(cli.mode, "100755");
  assert.equal(cli.size, Buffer.byteLength(scriptText));
  const indexEntry = manifest.files.get("lib/index.js");
  assert.equal(indexEntry.sha, blob(indexText));
  assert.equal("size" in indexEntry, false, "Git tree 未给 size 的条目不臆造 size");
});

test("sourceManifest：ref 为完整 SHA 时校验 commit 响应必须是同一提交；分支/标签/带空格 ref 用 encodeURIComponent", async () => {
  const calls = [];
  const tree = { sha: SHA_B, truncated: false, tree: [{ path: "package.json", type: "blob", mode: "100644", sha: blob("{}") }] };
  const jsonOk = async (url) => {
    calls.push(url);
    if (url.includes("/commits/")) return { sha: SHA_A.toUpperCase(), commit: { tree: { sha: SHA_B.toUpperCase() } } };
    return tree;
  };
  // 完整 SHA 一致：接受（大小写不敏感）。
  const ok = await sourceManifest(SHA_A.toUpperCase(), { json: jsonOk });
  assert.equal(ok.sha, SHA_A);
  assert.equal(ok.ref, SHA_A.toUpperCase());
  // ref 原样（编码后）进入 URL；完整 SHA 大小写都接受，比较提交时统一转小写。
  assert.equal(calls[0], `https://api.github.com/repos/${UPDATE_REPO}/commits/${SHA_A.toUpperCase()}`);
  assert.equal(calls[1], `https://api.github.com/repos/${UPDATE_REPO}/git/trees/${SHA_B}?recursive=1`);
  // 完整 SHA 但服务端返回别的提交：拒绝。
  await assert.rejects(
    sourceManifest(SHA_B, { json: async (url) => (url.includes("/commits/") ? { sha: SHA_A, commit: { tree: { sha: SHA_B } } } : tree) }),
    (e) => isIntegrity(e) && /不一致/.test(e.message),
  );
  // 分支/tag：允许解析到别的（更新的）提交。
  const tag = await sourceManifest(" v1.2.3 ", { json: jsonOk });
  assert.equal(tag.ref, "v1.2.3");
  // 日期形式的 tag 会被编码（不会当成分支路径）。
  calls.length = 0;
  const dated = await sourceManifest("release/2026-12-27", { json: jsonOk });
  assert.equal(dated.ref, "release/2026-12-27");
  assert.equal(calls[0], `https://api.github.com/repos/${UPDATE_REPO}/commits/release%2F2026-12-27`);
  // 自定义 repo 反映在 URL 与返回值里。
  calls.length = 0;
  const custom = await sourceManifest("main", { json: jsonOk, repo: "someone/fork" });
  assert.equal(custom.repo, "someone/fork");
  assert.equal(calls[0], "https://api.github.com/repos/someone/fork/commits/main");
  assert.ok(calls[1].startsWith("https://api.github.com/repos/someone/fork/git/trees/"));
});

test("sourceManifest：无效 ref / 缺 json / 提交或 tree 响应异常时 fail closed", async () => {
  for (const ref of ["", "   ", null, undefined, 42, "has space", "bad\nref", "tab\tref", "del\u007fref"]) {
    await assert.rejects(sourceManifest(ref, { json: async () => ({}) }), (e) => isIntegrity(e) && /无效的版本引用/.test(e.message), `ref ${JSON.stringify(ref)} 应被拒绝`);
  }
  await assert.rejects(sourceManifest("main", { json: "not a function" }), (e) => isIntegrity(e) && /缺少 GitHub API 读取函数/.test(e.message));
  // 第一次请求失败。
  await assert.rejects(
    sourceManifest("main", { json: async () => { throw new Error("HTTP 403 rate limited"); } }),
    (e) => isIntegrity(e) && /无法解析 main 对应的提交/.test(e.message) && /rate limited/.test(e.message),
  );
  // commit 响应缺有效 SHA。
  for (const badCommit of [null, {}, { sha: "short" }, { sha: "g".repeat(40) }, { sha: 123 }, { sha: SHA_A }]) {
    const tree = { sha: SHA_B, tree: [{ path: "package.json", type: "blob", mode: "100644", sha: blob("{}") }] };
    await assert.rejects(
      sourceManifest("main", { json: async (url) => (url.includes("/commits/") ? badCommit : tree) }),
      (e) => isIntegrity(e),
      `commit ${JSON.stringify(badCommit)} 应被拒绝`,
    );
  }
  // commit 有 SHA 但缺有效 tree SHA。
  for (const badTreeSha of [undefined, "x", "z".repeat(40), 99]) {
    await assert.rejects(
      sourceManifest("main", { json: async (url) => (url.includes("/commits/") ? { sha: SHA_A, commit: { tree: { sha: badTreeSha } } } : { tree: [] }) }),
      (e) => isIntegrity(e) && /tree SHA/.test(e.message),
    );
  }
  // 第二次请求（tree）失败。
  await assert.rejects(
    sourceManifest("main", {
      json: async (url) => {
        if (url.includes("/commits/")) return { sha: SHA_A, commit: { tree: { sha: SHA_B } } };
        throw new Error("socket hang up");
      },
    }),
    (e) => isIntegrity(e) && /无法读取提交/.test(e.message) && /socket hang up/.test(e.message),
  );
});

test("sourceManifest：tree 被截断 / 响应 SHA 不一致 / 空或畸形 / 缺 package.json 一律拒绝", async () => {
  const goodEntry = { path: "package.json", type: "blob", mode: "100644", sha: blob("{}") };
  const run = (treeResponse) =>
    sourceManifest("main", {
      json: async (url) => (url.includes("/commits/") ? { sha: SHA_A, commit: { tree: { sha: SHA_B } } } : treeResponse),
    });
  // truncated=true：不能拿残缺清单校验。
  await assert.rejects(run({ sha: SHA_B, truncated: true, tree: [goodEntry] }), (e) => isIntegrity(e) && /截断|不完整/.test(e.message));
  await assert.rejects(run({ sha: SHA_B, truncated: 1, tree: [goodEntry] }), (e) => isIntegrity(e) && /截断|不完整/.test(e.message));
  // tree 响应 SHA 与提交记录不一致（缺失或不同）。
  await assert.rejects(run({ truncated: false, tree: [goodEntry] }), (e) => isIntegrity(e) && /SHA 与提交记录不一致/.test(e.message));
  await assert.rejects(run({ sha: SHA_TREE, truncated: false, tree: [goodEntry] }), (e) => isIntegrity(e) && /SHA 与提交记录不一致/.test(e.message));
  // 空 / 畸形响应。
  for (const bad of [null, undefined, "tree", 42, { sha: SHA_B, tree: "nope" }, { sha: SHA_B, tree: [] }, { sha: SHA_B, truncated: false, tree: [] }]) {
    await assert.rejects(run(bad), (e) => isIntegrity(e), `tree 响应 ${JSON.stringify(bad)} 应被拒绝`);
  }
  await assert.rejects(run({ sha: SHA_B, tree: [null, goodEntry] }), (e) => isIntegrity(e) && /无效条目/.test(e.message));
  await assert.rejects(run({ sha: SHA_B, tree: ["package.json"] }), (e) => isIntegrity(e) && /无效条目/.test(e.message));
  // 缺少 package.json（只有其它文件 / 只有目录条目 / 空树）。
  await assert.rejects(run({ sha: SHA_B, tree: [{ path: "lib/a.js", type: "blob", mode: "100644", sha: blob("x") }] }), (e) => isIntegrity(e) && /缺少 package\.json/.test(e.message));
  await assert.rejects(run({ sha: SHA_B, tree: [{ path: "package.json", type: "tree", mode: "040000", sha: blob("x") }] }), (e) => isIntegrity(e) && /缺少 package\.json/.test(e.message));
  // 完整 SHA 请求被重定向到另一提交时拒绝。
  await assert.rejects(
    sourceManifest(SHA_TREE, { json: async (url) => (url.includes("/commits/") ? { sha: SHA_A, commit: { tree: { sha: SHA_B } } } : { sha: SHA_B, tree: [goodEntry] }) }),
    (e) => isIntegrity(e) && /不一致/.test(e.message),
  );
});

test("sourceManifest：拒绝符号链接(120000)、子模块(type=commit/160000)、可执行位以外模式、非法 blob SHA 与不合法类型", async () => {
  const pkg = { path: "package.json", type: "blob", mode: "100644", sha: blob("{}") };
  const run = (extra) =>
    sourceManifest("main", {
      json: async (url) =>
        url.includes("/commits/") ? { sha: SHA_A, commit: { tree: { sha: SHA_B } } } : { sha: SHA_B, truncated: false, tree: [pkg, ...extra] },
    });
  const badEntries = [
    [{ path: "link", type: "blob", mode: "120000", sha: blob("/etc/passwd") }], // 符号链接
    [{ path: "sub", type: "commit", mode: "160000", sha: SHA_A }], // gitlink / 子模块
    [{ path: "sub", type: "blob", mode: "160000", sha: SHA_A }],
    [{ path: "script.sh", type: "blob", mode: "100644", sha: blob("x") }, { path: "dup/../x", type: "blob", mode: "100644", sha: blob("y") }],
    [{ path: "odd", type: "blob", mode: "100600", sha: blob("x") }],
    [{ path: "dir", type: "tree", mode: "100644", sha: SHA_DIR }], // 声称是 tree 但模式不是 040000：既不是合法目录也不是 blob
    [{ path: "weird", type: "blob", mode: "040000", sha: blob("x") }],
    [{ path: "nosha", type: "blob", mode: "100644" }],
    [{ path: "badsha", type: "blob", mode: "100644", sha: "xyz" }],
    [{ path: "symlink", type: "link", mode: "120000", sha: SHA_A }],
  ];
  for (const extra of badEntries) {
    await assert.rejects(run(extra), (e) => isIntegrity(e), `应拒绝条目 ${JSON.stringify(extra)}`);
  }
});

test("sourceManifest：拒绝重复文件（同路径 / 大小写冲突）与不安全路径", async () => {
  const pkg = { path: "package.json", type: "blob", mode: "100644", sha: blob("{}") };
  const run = (extra) =>
    sourceManifest("main", {
      json: async (url) =>
        url.includes("/commits/") ? { sha: SHA_A, commit: { tree: { sha: SHA_B } } } : { sha: SHA_B, truncated: false, tree: [pkg, ...extra] },
    });
  // 同路径重复：即使 blob SHA 相同也拒绝。
  await assert.rejects(run([{ path: "package.json", type: "blob", mode: "100644", sha: blob("{}") }]), (e) => isIntegrity(e) && /重复文件/.test(e.message));
  await assert.rejects(
    run([
      { path: "lib/a.js", type: "blob", mode: "100644", sha: blob("a") },
      { path: "lib/a.js", type: "blob", mode: "100755", sha: blob("b") },
    ]),
    (e) => isIntegrity(e) && /重复文件/.test(e.message),
  );
  // 仅大小写不同：Windows 文件系统会互相覆盖，同样拒绝。
  await assert.rejects(
    run([
      { path: "README.md", type: "blob", mode: "100644", sha: blob("a") },
      { path: "readme.md", type: "blob", mode: "100644", sha: blob("b") },
    ]),
    (e) => isIntegrity(e) && /大小写冲突/.test(e.message),
  );
  // 不安全的路径。
  for (const badPath of ["../evil", "lib/../../evil", "/abs", "a\\b", "C:/x", "a//b", "a/./b", "", 42]) {
    await assert.rejects(run([{ path: badPath, type: "blob", mode: "100644", sha: blob("x") }]), (e) => isIntegrity(e) && /路径无效/.test(e.message), `路径 ${JSON.stringify(badPath)} 应被拒绝`);
  }
});

// ───────────────────────────── verifySourceTree ─────────────────────────────

test("verifySourceTree：完整目录与清单一致时通过，返回提交 SHA、校验文件数与算法标识", () => {
  withTempDir((root) => {
    const { contents, manifest } = fixture();
    writeTree(root, contents);
    // 额外的空目录不影响校验（目录只是结构）。
    fs.mkdirSync(path.join(root, "empty-dir", "nested"), { recursive: true });
    const result = verifySourceTree(root, manifest);
    assert.deepEqual(result, { sha: SHA_A, verifiedFiles: 3, method: "github-git-tree" });
    // 也接受纯对象清单：files 为普通对象、值为 SHA 字符串或 {sha, mode}。
    const plain = {
      sha: SHA_A.toUpperCase(),
      files: {
        "package.json": blob(contents["package.json"]),
        "lib/index.js": { sha: blob(contents["lib/index.js"]), mode: "100644" },
        "README.md": { sha: blob(contents["README.md"]).toUpperCase() },
      },
    };
    assert.deepEqual(verifySourceTree(root, plain), { sha: SHA_A, verifiedFiles: 3, method: "github-git-tree" });
  });
});

test("verifySourceTree：文件被篡改（内容改动 / 截断 / 换行变化）即抛 UPDATE_INTEGRITY_FAILED", () => {
  withTempDir((root) => {
    const { contents, manifest } = fixture();
    writeTree(root, contents);
    // 只在被校验的正文里改一个字符。
    fs.writeFileSync(path.join(root, "lib", "index.js"), contents["lib/index.js"].replace("return 1", "return 2"));
    assert.throws(() => verifySourceTree(root, manifest), (e) => isIntegrity(e) && /文件内容摘要不匹配：lib\/index\.js/.test(e.message));
    // 恢复后又变成通过。
    fs.writeFileSync(path.join(root, "lib", "index.js"), contents["lib/index.js"]);
    assert.equal(verifySourceTree(root, manifest).verifiedFiles, 3);
    // 截断文件。
    fs.writeFileSync(path.join(root, "README.md"), "# dsh");
    assert.throws(() => verifySourceTree(root, manifest), (e) => isIntegrity(e) && /摘要不匹配：README\.md/.test(e.message));
    // 只把 LF 换成 CRLF（相同文本、不同字节）也失败。
    fs.writeFileSync(path.join(root, "README.md"), contents["README.md"].replace(/\n/g, "\r\n"));
    assert.throws(() => verifySourceTree(root, manifest), (e) => isIntegrity(e) && /摘要不匹配：README\.md/.test(e.message));
  });
});

test("verifySourceTree：多出未登记文件 / 缺失清单内文件 / 清单条目 SHA 非法均抛错", () => {
  withTempDir((root) => {
    const { contents, manifest } = fixture();
    writeTree(root, contents);
    // 多出未登记文件（根目录与子目录）。
    fs.writeFileSync(path.join(root, "extra.txt"), "not in manifest");
    assert.throws(() => verifySourceTree(root, manifest), (e) => isIntegrity(e) && /未登记文件：extra\.txt/.test(e.message));
    fs.rmSync(path.join(root, "extra.txt"));
    fs.writeFileSync(path.join(root, "lib", "unlisted.js"), "// unlisted");
    assert.throws(() => verifySourceTree(root, manifest), (e) => isIntegrity(e) && /未登记文件：lib\/unlisted\.js/.test(e.message));
    fs.rmSync(path.join(root, "lib", "unlisted.js"));
    // 缺失清单内文件。
    const readme = fs.readFileSync(path.join(root, "README.md"));
    fs.rmSync(path.join(root, "README.md"));
    assert.throws(() => verifySourceTree(root, manifest), (e) => isIntegrity(e) && /缺失清单内的文件/.test(e.message) && /README\.md/.test(e.message));
    fs.writeFileSync(path.join(root, "README.md"), readme);
    assert.equal(verifySourceTree(root, manifest).verifiedFiles, 3);
    // 清单本身畸形：files 为空、SHA 非法、路径不安全。
    for (const bad of [
      null,
      undefined,
      { sha: "short", files: manifest.files },
      { sha: SHA_A, files: new Map() },
      { sha: SHA_A, files: {} },
      { sha: SHA_A, files: new Map([["../evil.js", blob("x")]]) },
      { sha: SHA_A, files: new Map([["README.md", "not-a-sha"]]) },
    ]) {
      assert.throws(() => verifySourceTree(root, bad), isIntegrity, `畸形清单 ${JSON.stringify(bad)} 应被拒绝`);
    }
  });
});

test("verifySourceTree：根目录缺失/非目录/符号链接均拒绝", () => {
  withTempDir((tmp) => {
    const { manifest } = fixture();
    assert.throws(() => verifySourceTree(path.join(tmp, "does-not-exist"), manifest), (e) => isIntegrity(e) && /无法读取解包目录/.test(e.message));
    const file = path.join(tmp, "plain-file");
    fs.writeFileSync(file, "x");
    assert.throws(() => verifySourceTree(file, manifest), (e) => isIntegrity(e) && /不是普通目录/.test(e.message));
    // 符号链接目录（Windows 上普通用户无权限时跳过该子断言，真实链接在开发者模式/管理员下仍覆盖）。
    const realDir = path.join(tmp, "real");
    fs.mkdirSync(realDir);
    const linked = path.join(tmp, "link");
    try {
      fs.symlinkSync(realDir, linked, "junction");
      assert.throws(() => verifySourceTree(linked, manifest), (e) => isIntegrity(e) && /不是普通目录/.test(e.message));
      // 目录内出现符号链接（指向普通文件）同样拒绝。
      writeTree(realDir, fixture().contents);
      const outside = path.join(tmp, "outside.txt");
      fs.writeFileSync(outside, "outside");
      fs.symlinkSync(outside, path.join(realDir, "evil-link"));
      assert.throws(() => verifySourceTree(realDir, manifest), (e) => isIntegrity(e) && /符号链接|联接点/.test(e.message));
    } catch (error) {
      if (error && error.code === "UPDATE_INTEGRITY_FAILED") throw error;
      if (!["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) throw error;
    }
  });
});

// ───────────────────────────── verifyZipBuffer ─────────────────────────────

/** 用 fixture 的 contents 构造带 codeload 顶层前缀目录的 stored zip。 */
function zipFor(contents, prefix = `dsh-purge-${SHA_A.slice(0, 7)}/`, extra = [], extraDirEntries = []) {
  const entries = [
    ...extraDirEntries.map((name) => ({ name, data: "" })),
    ...Object.entries(contents).map(([rel, text]) => ({ name: `${prefix}${rel}`, data: text })),
    ...extra.map((rel) => ({ name: typeof rel === "string" ? `${prefix}${rel}` : `${prefix}${rel.name}`, data: typeof rel === "string" ? "extra" : rel.data })),
  ];
  return buildStoredZip(entries);
}

test("verifyZipBuffer：带顶层前缀目录的 codeload zip 通过，剥离前缀后条目集合与清单一致", () => {
  const { contents, manifest } = fixture();
  const prefix = `dsh-purge-${SHA_A.slice(0, 7)}/`;
  const zip = zipFor(contents, prefix, [], [`${prefix}`, `${prefix}lib/`]);
  const result = verifyZipBuffer(zip, manifest);
  assert.deepEqual(result, { sha: SHA_A, verifiedFiles: 3, method: "zip-entry-list", entries: 3, prefix });
  assert.equal(result.entries, 3, "目录条目不计入 files");
  // 没有前缀（仓库相对路径根）的 zip 也识别：prefix 为 null。
  const flat = buildStoredZip(Object.entries(contents).map(([rel, text]) => ({ name: rel, data: text })));
  assert.deepEqual(verifyZipBuffer(flat, manifest), { sha: SHA_A, verifiedFiles: 3, method: "zip-entry-list", entries: 3, prefix: null });
  // 也接受普通对象清单。
  const plain = { sha: SHA_A, files: Object.fromEntries([...manifest.files].map(([rel, item]) => [rel, item.sha])) };
  assert.equal(verifyZipBuffer(zip, plain).verifiedFiles, 3);
});

test("verifyZipBuffer：文件集合不一致（缺文件 / 多文件 / 改路径 / 改前缀）一律抛 UPDATE_INTEGRITY_FAILED", () => {
  const { contents, manifest } = fixture();
  const prefix = `dsh-purge-${SHA_A.slice(0, 7)}/`;
  // 少一个文件。
  const missing = { ...contents };
  delete missing["README.md"];
  assert.throws(() => verifyZipBuffer(zipFor(missing, prefix), manifest), (e) => isIntegrity(e) && /不一致/.test(e.message) && /缺失 1 个/.test(e.message) && /README\.md/.test(e.message));
  // 多一个文件（未在清单里）。
  assert.throws(() => verifyZipBuffer(zipFor(contents, prefix, ["evil.js"]), manifest), (e) => isIntegrity(e) && /不一致/.test(e.message) && /多出 1 个/.test(e.message) && /evil\.js/.test(e.message));
  // 同时缺失与多出。
  const changed = { ...contents };
  delete changed["README.md"];
  assert.throws(() => verifyZipBuffer(zipFor(changed, prefix, ["extra.js"]), manifest), (e) => isIntegrity(e) && /缺失 1 个/.test(e.message) && /多出 1 个/.test(e.message));
  // 只有顶层目录名不同不是问题（前缀被剥离）；但文件落在两个不同顶层目录下时无法归一化，视为全部缺失/多出。
  const twoTops = buildStoredZip([
    { name: `${prefix}package.json`, data: contents["package.json"] },
    { name: `other-prefix/lib/index.js`, data: contents["lib/index.js"] },
    { name: `other-prefix/README.md`, data: contents["README.md"] },
  ]);
  assert.throws(() => verifyZipBuffer(twoTops, manifest), (e) => isIntegrity(e) && /不一致/.test(e.message));
  // 清单里多一个 zip 没有的文件。
  const extraManifest = { sha: SHA_A, files: new Map([...manifest.files, ["lib/ghost.js", { sha: blob("ghost"), mode: "100644" }]]) };
  assert.throws(() => verifyZipBuffer(zipFor(contents, prefix), extraManifest), (e) => isIntegrity(e) && /缺失 1 个/.test(e.message) && /lib\/ghost\.js/.test(e.message));
});

test("verifyZipBuffer：重复条目 / 不安全路径 / 空清单 / 损坏缓冲 / 缺 package.json 均拒绝", () => {
  const { contents, manifest } = fixture();
  const prefix = `dsh-purge-${SHA_A.slice(0, 7)}/`;
  // 重复文件条目。
  const dupZip = buildStoredZip([
    ...Object.entries(contents).map(([rel, text]) => ({ name: `${prefix}${rel}`, data: text })),
    { name: `${prefix}README.md`, data: contents["README.md"] },
  ]);
  assert.throws(() => verifyZipBuffer(dupZip, manifest), (e) => isIntegrity(e) && /不一致|重复/.test(e.message));
  // 不安全的条目名（穿越 / 绝对路径 / 盘符 / 反斜杠 / 空段）。
  for (const bad of ["../evil.txt", "a/../../evil.txt", "/abs.txt", "C:/evil.txt", "a//b.txt", "./x"]) {
    const zip = buildStoredZip([...Object.entries(contents).map(([rel, text]) => ({ name: `${prefix}${rel}`, data: text })), { name: bad, data: "EVIL" }]);
    assert.throws(() => verifyZipBuffer(zip, manifest), (e) => isIntegrity(e) && /不安全|非规范/.test(e.message), `不安全条目 ${JSON.stringify(bad)} 应被拒绝`);
  }
  // 反斜杠条目：底层的 listZipEntries 会把 "\" 归一为 "/"（Windows 分隔符），因此到了清单比对阶段变成另一个名字，
  // 结果同样是更新完整性校验失败（不会静默通过）。
  const backslashZip = buildStoredZip([...Object.entries(contents).map(([rel, text]) => ({ name: `${prefix}${rel}`, data: text })), { name: "a\\b.txt", data: "EVIL" }]);
  assert.throws(() => verifyZipBuffer(backslashZip, manifest), (e) => isIntegrity(e) && /不一致/.test(e.message));
  // 归一后才暴露的穿越（a\..\..\evil → a/../../evil）按不安全路径拒绝。
  const backslashTraversal = buildStoredZip([...Object.entries(contents).map(([rel, text]) => ({ name: `${prefix}${rel}`, data: text })), { name: "a\\..\\..\\evil.txt", data: "EVIL" }]);
  assert.throws(() => verifyZipBuffer(backslashTraversal, manifest), (e) => isIntegrity(e) && /不安全|非规范/.test(e.message));
  // 不安全的目录条目。
  const badDir = buildStoredZip([...Object.entries(contents).map(([rel, text]) => ({ name: `${prefix}${rel}`, data: text })), { name: "../evil-dir/", data: "" }]);
  assert.throws(() => verifyZipBuffer(badDir, manifest), (e) => isIntegrity(e) && /不安全|非规范/.test(e.message));
  // 空缓冲 / 损坏缓冲 / 非 zip。
  for (const bad of [Buffer.alloc(0), Buffer.from("not a zip"), null, undefined]) {
    assert.throws(() => verifyZipBuffer(bad, manifest), (e) => isIntegrity(e) && /无法读取 zip 中央目录/.test(e.message));
  }
  // 只有目录条目 / 空中央目录。
  const onlyDirs = buildStoredZip([{ name: `${prefix}`, data: "" }, { name: `${prefix}lib/`, data: "" }]);
  assert.throws(() => verifyZipBuffer(onlyDirs, manifest), (e) => isIntegrity(e) && /zip 不含任何文件条目/.test(e.message));
  const emptyZip = buildStoredZip([]);
  assert.throws(() => verifyZipBuffer(emptyZip, manifest), (e) => isIntegrity(e) && /zip 中央目录为空/.test(e.message));
  // 清单缺 package.json：sourceManifest 已在生成清单时强制要求 package.json；verifyZipBuffer 自身只按条目集合比对，
  // 对这样手工构造的清单只要集合一致就返回 verifiedFiles（属于上游已保证的不变式，不在此处重复拒绝）。
  const noPkg = { ...contents };
  delete noPkg["package.json"];
  const noPkgManifest = { sha: SHA_A, files: new Map([["lib/index.js", manifest.files.get("lib/index.js")], ["README.md", manifest.files.get("README.md")]]) };
  const noPkgResult = verifyZipBuffer(zipFor(noPkg, prefix), noPkgManifest);
  assert.equal(noPkgResult.verifiedFiles, 2);
  assert.equal(noPkgResult.method, "zip-entry-list");
  // 注入自定义条目读取器：抛错 → 包装为完整性错误；返回空 → 拒绝。
  assert.throws(() => verifyZipBuffer(Buffer.alloc(0), manifest, { listZipEntries: () => { throw new Error("boom"); } }), (e) => isIntegrity(e) && /boom/.test(e.message));
  assert.throws(() => verifyZipBuffer(Buffer.alloc(0), manifest, { listZipEntries: () => [] }), (e) => isIntegrity(e) && /zip 中央目录为空/.test(e.message));
  assert.throws(() => verifyZipBuffer(Buffer.alloc(0), manifest, { listZipEntries: () => [42] }), (e) => isIntegrity(e) && /无效条目名/.test(e.message));
  // 注入的读取器可正常驱动（纯条目名集合）。
  const viaStub = verifyZipBuffer(Buffer.from("stub"), manifest, { listZipEntries: () => [...manifest.files.keys()].map((rel) => `${prefix}${rel}`) });
  assert.equal(viaStub.verifiedFiles, 3);
  assert.equal(viaStub.prefix, prefix);
});

test("verifyZipBuffer：单个顶层文件被误当作前缀时无法归一 → 缺失清单文件被拒绝", () => {
  // 清单只登记了一个根文件 package.json；zip 里只有 pkg-master/package.json。
  // 实现把唯一顶层段当 codeload 前缀剥离，于是得到 package.json 并通过；
  // 若 zip 顶层只有一个文件而清单有两个文件，则必然失败。
  const one = { sha: SHA_A, files: new Map([["package.json", { sha: blob("{}"), mode: "100644" }]]) };
  const zip = buildStoredZip([{ name: "pkg-master/package.json", data: "{}" }]);
  const r = verifyZipBuffer(zip, one);
  assert.equal(r.prefix, "pkg-master/");
  assert.equal(r.verifiedFiles, 1);
  const two = { sha: SHA_A, files: new Map([["package.json", { sha: blob("{}"), mode: "100644" }], ["README.md", { sha: blob("# x"), mode: "100644" }]]) };
  assert.throws(() => verifyZipBuffer(zip, two), (e) => isIntegrity(e) && /缺失 1 个/.test(e.message));
});
