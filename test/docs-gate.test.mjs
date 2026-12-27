// 离线测试：scripts/check-docs.mjs 的纯校验函数 + 真实仓库门禁。
// 只读仓库内文档；不访问网络，不接触宿主安装。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { checkDocs, checkRepo } from "../scripts/check-docs.mjs";

const REPO = fileURLToPath(new URL("../", import.meta.url));

/** 一份自洽的合成文档集：版本 9.9.9 适配 1.2.3-rc.4。 */
function baseDocs() {
  return {
    pkg: {
      version: "9.9.9",
      dshTarget: "1.2.3-rc.4",
      scripts: { test: "node --test test/", "check:docs": "node scripts/check-docs.mjs" },
    },
    releaseNotes: "# 9.9.9\n\n## English\n- entry\n\n# 9.9.8\n- older\n",
    readme: "# dsh-purge\n\n**9.9.9**\n\nTargets DSH 1.2.3-rc.4.\n",
    readmeZh: "# dsh-purge\n\n**9.9.9**\n\n适配 DSH 1.2.3-rc.4。\n",
    releaseDoc: "# dsh-purge 9.9.9\n\nSummary.\n",
  };
}

test("checkDocs：自洽的合成文档集应零问题", () => {
  assert.deepEqual(checkDocs(baseDocs()), []);
});

test("checkDocs：release-notes 第一条标题与 package.json 版本不一致时报错", () => {
  const docs = baseDocs();
  docs.releaseNotes = "# 9.9.8\n\n- old\n";
  const problems = checkDocs(docs);
  assert.ok(problems.some((p) => p.includes("release-notes.md") && p.includes("9.9.9") && p.includes("# 9.9.8")), problems.join("\n"));
});

test("checkDocs：README（中/英）首屏缺少 **<version>** 均报错；仅出现在首屏之后也算缺失", () => {
  const en = baseDocs();
  en.readme = "# dsh-purge\n\nVersion 9.9.9, DSH 1.2.3-rc.4\n" + "\n".repeat(60) + "**9.9.9**\n";
  const enProblems = checkDocs(en);
  assert.ok(enProblems.some((p) => p.startsWith("README.md")), enProblems.join("\n"));

  const zh = baseDocs();
  zh.readmeZh = "# dsh-purge\n\n**9.9.8**\n\n适配 DSH 1.2.3-rc.4。\n";
  const zhProblems = checkDocs(zh);
  assert.ok(zhProblems.some((p) => p.startsWith("README.zh-CN.md")), zhProblems.join("\n"));
  // 中英文分别报错：en 坏时 zh 没问题，反之亦然。
  assert.ok(!enProblems.some((p) => p.startsWith("README.zh-CN.md")));
  assert.ok(!zhProblems.some((p) => p.startsWith("README.md")));
});

test("checkDocs：dshTarget 与 README 中写的目标不一致时报错", () => {
  const en = baseDocs();
  en.readme = en.readme.replace("1.2.3-rc.4", "1.2.3-rc.3");
  const enProblems = checkDocs(en);
  assert.ok(enProblems.some((p) => p.includes("dshTarget") && p.includes("README.md")), enProblems.join("\n"));

  const zh = baseDocs();
  zh.readmeZh = "# dsh-purge\n\n**9.9.9**\n\n适配旧版。\n";
  const zhProblems = checkDocs(zh);
  assert.ok(zhProblems.some((p) => p.includes("dshTarget") && p.includes("README.zh-CN.md")), zhProblems.join("\n"));
});

test("checkDocs：package.json scripts 缺少 test / check:docs 时报错", () => {
  const noTest = baseDocs();
  delete noTest.pkg.scripts.test;
  assert.ok(checkDocs(noTest).some((p) => p.includes("scripts.test")), "缺少 scripts.test 应报错");

  const badTest = baseDocs();
  badTest.pkg.scripts.test = "echo not-a-test-runner";
  assert.ok(checkDocs(badTest).some((p) => p.includes("scripts.test")), "scripts.test 未调用 node --test 应报错");

  const noDocs = baseDocs();
  delete noDocs.pkg.scripts["check:docs"];
  assert.ok(checkDocs(noDocs).some((p) => p.includes("check:docs")), "缺少 scripts['check:docs'] 应报错");
});

test("checkDocs：docs/releases/<version>.md 缺失、超 8 KiB 或未写版本号时报错", () => {
  const missing = baseDocs();
  missing.releaseDoc = null;
  assert.ok(checkDocs(missing).some((p) => p.includes("docs/releases/9.9.9.md")), "缺失发布摘要应报错");

  const tooBig = baseDocs();
  tooBig.releaseDoc = "# 9.9.9\n" + "x".repeat(8 * 1024);
  assert.ok(checkDocs(tooBig).some((p) => p.includes("8") && p.includes("字节")), "超过 8 KiB 应报错");

  const noVersion = baseDocs();
  noVersion.releaseDoc = "# Summary\n\nNo version here.\n";
  assert.ok(checkDocs(noVersion).some((p) => p.includes("9.9.9") && p.includes("docs/releases/9.9.9.md")), "未提及版本号应报错");
});

test("真实仓库：checkRepo() 应零问题（版本/README/release-notes/docs 同步）", () => {
  const problems = checkRepo(REPO);
  assert.deepEqual(problems, [], `文档门禁未通过：\n${problems.join("\n")}`);
});

test("真实仓库：package.json 的 test / check:docs 脚本与任务约定一致，且版本未被改动", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.version, "1.1.79");
  assert.equal(pkg.scripts.test, "node --test test/");
  assert.equal(pkg.scripts["check:docs"], "node scripts/check-docs.mjs");
  // 原有脚本保留
  for (const name of ["embed-prompt", "build:client", "postinstall"]) assert.equal(typeof pkg.scripts[name], "string", `原有脚本 ${name} 不应被删除`);
});
