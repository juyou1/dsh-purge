// 更新完整性校验：先把手上的 ref 固定到完整 commit SHA，再向 GitHub 取该提交的 Git tree 清单；
// 下载归档后核对 zip 条目清单，解包后逐个文件核对 Git blob 摘要。任何一步不通过都 fail closed。
// 设计要点：
//   - 清单来自 GitHub Git 数据库 API（/commits/<ref> → /git/trees/<treeSha>?recursive=1），不是归档本身；
//   - 只接受普通文件 blob（100644 / 100755），符号链接(120000)、子模块(160000)等一律拒绝；
//   - 所有校验函数都是纯本地操作，离线可测（sourceManifest 的 json 可注入，zip 列表函数可注入）。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as zipExtract from "./zip-extract.js";

export const UPDATE_REPO = "juyou1/dsh-purge";
const SHA40 = /^[0-9a-f]{40}$/;
const BLOB_SHA = /^[0-9a-f]{40}$/;
const FILE_MODES = new Set(["100644", "100755"]);
const MAX_REL_PATH = 4096;

function integrityError(message, cause) {
  const error = new Error(`更新完整性校验失败：${message}`);
  error.code = "UPDATE_INTEGRITY_FAILED";
  if (cause !== undefined) error.cause = cause;
  return error;
}

/** 默认的 GitHub API JSON 读取函数；仅 sourceManifest 未注入 json 时使用。 */
async function defaultJson(url, ms = 45000) {
  const res = await fetch(url, {
    headers: { accept: "application/vnd.github+json", "user-agent": "dsh-purge-update" },
    signal: AbortSignal.timeout(ms),
  });
  if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
  return res.json();
}

/** 仓库相对路径（POSIX 分隔符）是否安全、规范。 */
export function isSafeRepoPath(rel) {
  if (typeof rel !== "string" || !rel || rel.length > MAX_REL_PATH) return false;
  // 反斜杠、控制字符（含 NUL/DEL）、冒号（盘符 / NTFS 备用数据流）一律不允许。
  if (/[\\\x00-\x1f\x7f:]/.test(rel)) return false;
  if (rel.startsWith("/") || rel.endsWith("/")) return false;
  return rel.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/** Git 对象摘要：sha1("blob <byteLength>\0" + content)。 */
export function gitBlobSha(bytes) {
  const body = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex");
}

/**
 * 把 ref（分支/标签/短 SHA/完整 SHA）解析成清单。
 * @returns {Promise<{sha:string, treeSha:string, repo:string, ref:string, files:Map<string,{path:string,sha:string,mode:string,size?:number}>}>}
 */
export async function sourceManifest(ref, { json = defaultJson, ms = 45000, repo = UPDATE_REPO } = {}) {
  const target = typeof ref === "string" ? ref.trim() : "";
  if (!target || /[\x00-\x20\x7f]/.test(target)) {
    throw integrityError(`无效的版本引用 ${JSON.stringify(ref)}`);
  }
  if (typeof json !== "function") throw integrityError("缺少 GitHub API 读取函数");
  const base = `https://api.github.com/repos/${repo}`;

  let commit;
  try {
    commit = await json(`${base}/commits/${encodeURIComponent(target)}`, ms);
  } catch (e) {
    throw integrityError(`无法解析 ${target} 对应的提交（${e && e.message ? e.message : e}）`, e);
  }
  const sha = typeof commit?.sha === "string" ? commit.sha.toLowerCase() : "";
  if (!SHA40.test(sha)) throw integrityError(`${target} 的提交响应缺少有效的 40 位提交 SHA`);
  // 调用方已经给了完整 SHA 时，响应必须正好是这个提交，不能被重定向到别的提交。
  if (/^[0-9a-f]{40}$/i.test(target) && target.toLowerCase() !== sha) {
    throw integrityError(`提交响应与请求的完整 SHA 不一致（请求 ${target}，响应 ${sha}）`);
  }
  const treeSha = typeof commit?.commit?.tree?.sha === "string" ? commit.commit.tree.sha.toLowerCase() : "";
  if (!BLOB_SHA.test(treeSha)) throw integrityError(`${target} 的提交响应缺少有效的 tree SHA`);

  let tree;
  try {
    tree = await json(`${base}/git/trees/${treeSha}?recursive=1`, ms);
  } catch (e) {
    throw integrityError(`无法读取提交 ${sha.slice(0, 12)} 的 Git tree（${e && e.message ? e.message : e}）`, e);
  }
  if (!tree || typeof tree !== "object") throw integrityError("Git tree 响应格式错误");
  // truncated=true 表示 GitHub 没有返回完整树，不能拿残缺清单去校验。
  if (tree.truncated) throw integrityError("GitHub 返回的 Git tree 被截断，清单不完整");
  if (String(tree.sha || "").toLowerCase() !== treeSha) {
    throw integrityError("Git tree 响应 SHA 与提交记录不一致");
  }
  if (!Array.isArray(tree.tree) || tree.tree.length === 0) throw integrityError("Git tree 为空或格式错误");

  const files = new Map();
  const lowerSeen = new Map();
  for (const entry of tree.tree) {
    if (!entry || typeof entry !== "object") throw integrityError("Git tree 含有无效条目");
    const rel = entry.path;
    if (!isSafeRepoPath(rel)) throw integrityError(`Git tree 路径无效：${JSON.stringify(rel)}`);
    // 目录条目只是结构提示，不参与文件摘要；其余类型必须是我们支持的普通文件 blob。
    if (entry.type === "tree" && entry.mode === "040000") continue;
    if (entry.type !== "blob") {
      throw integrityError(`Git tree 含不支持的文件类型：${rel}（type=${entry.type}）`);
    }
    if (!FILE_MODES.has(entry.mode)) {
      throw integrityError(`Git tree 含不支持的权限模式：${rel}（mode=${entry.mode}）`);
    }
    const blobSha = typeof entry.sha === "string" ? entry.sha.toLowerCase() : "";
    if (!BLOB_SHA.test(blobSha)) throw integrityError(`Git tree 条目缺少有效 blob SHA：${rel}`);
    if (files.has(rel)) throw integrityError(`Git tree 含重复文件：${rel}`);
    // Windows 文件系统大小写不敏感，大小写不同的同名文件会互相覆盖，也按重复处理。
    const folded = rel.toLowerCase();
    if (lowerSeen.has(folded)) {
      throw integrityError(`Git tree 含大小写冲突的重复文件：${rel} 与 ${lowerSeen.get(folded)}`);
    }
    lowerSeen.set(folded, rel);
    const item = { path: rel, sha: blobSha, mode: entry.mode };
    if (Number.isSafeInteger(entry.size) && entry.size >= 0) item.size = entry.size;
    files.set(rel, Object.freeze(item));
  }
  if (!files.has("package.json")) throw integrityError("Git tree 缺少 package.json");
  return { sha, treeSha, repo, ref: target, files };
}

/** 把清单的 files（Map 或普通对象，值可为 {sha,mode} 或 SHA 字符串）规范化并做基本校验。 */
function normalizeManifest(manifest) {
  if (!manifest || typeof manifest !== "object") throw integrityError("缺少更新清单");
  const sha = typeof manifest.sha === "string" ? manifest.sha.toLowerCase() : "";
  if (!SHA40.test(sha)) throw integrityError("更新清单缺少有效的提交 SHA");
  const raw = manifest.files;
  const entries = raw instanceof Map ? [...raw.entries()] : raw && typeof raw === "object" ? Object.entries(raw) : null;
  if (!entries || entries.length === 0) throw integrityError("更新清单为空或格式错误");
  const files = new Map();
  for (const [rel, value] of entries) {
    if (!isSafeRepoPath(rel)) throw integrityError(`更新清单含不安全路径：${JSON.stringify(rel)}`);
    const blob = (typeof value === "string" ? value : value && value.sha ? value.sha : "").toLowerCase();
    if (!BLOB_SHA.test(blob)) throw integrityError(`更新清单条目缺少有效 blob SHA：${rel}`);
    files.set(rel, { path: rel, sha: blob, mode: value && typeof value === "object" ? value.mode : null });
  }
  return { sha, files };
}

function briefList(names, max = 5) {
  const head = names.slice(0, max).join(", ");
  return names.length > max ? `${head} 等` : head;
}

/**
 * 校验解包后的源码目录：拒绝符号链接/非普通文件/未登记文件，逐个核对 Git blob SHA1 和缺失文件。
 * root 应是已解包的仓库根目录（package.json 直接位于其下），不允许再带顶层前缀目录。
 * @returns {{sha:string, verifiedFiles:number, method:"github-git-tree"}}
 */
export function verifySourceTree(root, manifest, options = {}) {
  const { sha, files } = normalizeManifest(manifest);
  const io = options.fs || fs;
  let rootStat;
  try {
    rootStat = io.lstatSync(root);
  } catch (e) {
    throw integrityError(`无法读取解包目录 ${root}（${e && e.message ? e.message : e}）`, e);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw integrityError(`解包目录不是普通目录：${root}`);
  }
  const seen = new Set();
  const visit = (dir, prefix) => {
    let names;
    try {
      names = io.readdirSync(dir).map(String).sort();
    } catch (e) {
      throw integrityError(`无法列出解包目录 ${prefix || "."}（${e && e.message ? e.message : e}）`, e);
    }
    for (const name of names) {
      const rel = prefix ? `${prefix}/${name}` : name;
      const full = path.join(dir, name);
      let st;
      try {
        st = io.lstatSync(full);
      } catch (e) {
        throw integrityError(`无法读取解包条目 ${rel}（${e && e.message ? e.message : e}）`, e);
      }
      // lstat：符号链接、Windows 目录联接点都显示为 symlink，不能跟随。
      if (st.isSymbolicLink()) throw integrityError(`更新包含符号链接或联接点，拒绝安装：${rel}`);
      if (st.isDirectory()) {
        visit(full, rel);
        continue;
      }
      if (!st.isFile()) throw integrityError(`更新包含非普通文件，拒绝安装：${rel}`);
      const entry = files.get(rel);
      if (!entry) throw integrityError(`更新包含未登记文件：${rel}`);
      if (seen.has(rel)) throw integrityError(`更新包重复出现文件：${rel}`);
      let bytes;
      try {
        bytes = io.readFileSync(full);
      } catch (e) {
        throw integrityError(`无法读取解包文件 ${rel}（${e && e.message ? e.message : e}）`, e);
      }
      if (gitBlobSha(bytes) !== entry.sha) throw integrityError(`文件内容摘要不匹配：${rel}`);
      seen.add(rel);
    }
  };
  visit(root, "");
  const missing = [...files.keys()].filter((rel) => !seen.has(rel)).sort();
  if (missing.length) {
    throw integrityError(`更新包缺失清单内的文件：${briefList(missing)}（共 ${missing.length} 个）`);
  }
  return { sha, verifiedFiles: seen.size, method: "github-git-tree" };
}

/**
 * 只按 zip 中央目录的文件名做清单预检（不解压、不读内容）。
 * GitHub codeload 归档带单一顶层目录 `<repo>-<sha>/`，这里在“全部文件条目共享同一顶层目录”时剥离它；
 * 不带前缀的仓库相对 zip 也能识别。内容真伪必须随后用 verifySourceTree 校验。
 * @returns {{sha:string, verifiedFiles:number, method:"zip-entry-list", entries:number, prefix:string|null}}
 */
export function verifyZipBuffer(buffer, manifest, options = {}) {
  const { sha, files } = normalizeManifest(manifest);
  const list = options.listZipEntries || zipExtract.listZipEntries;
  if (typeof list !== "function") throw integrityError("zip 条目读取器不可用");
  let rawNames;
  try {
    rawNames = list(buffer);
  } catch (e) {
    throw integrityError(`无法读取 zip 中央目录（${e && e.message ? e.message : e}）`, e);
  }
  if (!Array.isArray(rawNames) || rawNames.length === 0) throw integrityError("zip 中央目录为空");

  const fileEntries = [];
  for (const rawName of rawNames) {
    if (typeof rawName !== "string" || !rawName) throw integrityError("zip 含无效条目名");
    if (rawName.endsWith("/")) {
      // 纯目录条目不参与文件集合比较，但路径本身仍必须安全规范。
      const dirRel = rawName.replace(/\/+$/, "");
      if (!isSafeRepoPath(dirRel)) throw integrityError(`zip 含不安全的目录条目：${JSON.stringify(rawName)}`);
      continue;
    }
    if (!isSafeRepoPath(rawName)) throw integrityError(`zip 含不安全或非规范的条目名：${JSON.stringify(rawName)}`);
    fileEntries.push(rawName);
  }
  if (!fileEntries.length) throw integrityError("zip 不含任何文件条目");

  const tops = new Set(fileEntries.map((name) => name.split("/")[0]));
  // 所有文件都在同一个顶层目录之下 → 视为 codeload 的 <repo>-<sha>/ 前缀。
  const prefix = tops.size === 1 ? `${[...tops][0]}/` : "";
  const got = new Map();
  for (const rawName of fileEntries) {
    const rel = prefix ? rawName.slice(prefix.length) : rawName;
    if (!rel) throw integrityError(`zip 条目无法归一到仓库相对路径：${rawName}`);
    if (got.has(rel)) throw integrityError(`zip 含重复文件条目：${rel}`);
    got.set(rel, rawName);
  }

  const missing = [...files.keys()].filter((rel) => !got.has(rel));
  const extra = [...got.keys()].filter((rel) => !files.has(rel));
  if (missing.length || extra.length) {
    const parts = [];
    if (missing.length) parts.push(`缺失 ${missing.length} 个（${briefList(missing)}）`);
    if (extra.length) parts.push(`多出 ${extra.length} 个（${briefList(extra)}）`);
    throw integrityError(`zip 文件清单与 Git tree 不一致：${parts.join("；")}`);
  }
  return {
    sha,
    verifiedFiles: got.size,
    method: "zip-entry-list",
    entries: fileEntries.length,
    prefix: prefix || null,
  };
}
