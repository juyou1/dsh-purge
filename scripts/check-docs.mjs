#!/usr/bin/env node
// dsh-purge 文档门禁：确保 package.json、release-notes.md、README（中/英）和 docs/releases 的版本信息不漂移。
// 纯离线、只读；不访问网络，不读取任何宿主安装。可被 CI 直接调用：node scripts/check-docs.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 首屏 = 文件开头这么多行。版本号徽标必须在首屏，不能藏在底部。 */
const FIRST_SCREEN_LINES = 40;
/** docs/releases/<version>.md 的软上限：8 KiB。 */
const RELEASE_DOC_MAX_BYTES = 8 * 1024;

/** 转义正则元字符，版本号/目标里的点号按字面匹配。 */
function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 校验 README 是否在首屏展示当前版本。
 * 硬要求：首屏（前 FIRST_SCREEN_LINES 行）必须出现字面 Markdown 粗体 `**<version>**`。
 * 返回问题字符串列表（空数组 = 通过）。
 */
function checkReadmeVersion(text, relFile, version) {
  const problems = [];
  // 统一换行，避免 CRLF 或裸 CR 造成行数偏差。
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n").slice(0, FIRST_SCREEN_LINES);
  const head = lines.join("\n");
  if (!head.includes(`**${version}**`)) {
    problems.push(`${relFile}: 首屏（前 ${FIRST_SCREEN_LINES} 行）缺少当前版本 **${version}**`);
  }
  return problems;
}

/**
 * 纯函数：给定各文件文本，返回问题列表。便于离线测试，不读磁盘。
 */
export function checkDocs({ pkg, releaseNotes, readme, readmeZh, releaseDoc = null, releaseDocName = null }) {
  const problems = [];
  const version = pkg?.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    problems.push(`package.json: version 缺失或格式不合法：${JSON.stringify(version)}`);
  }

  // 1. release-notes.md 第一个标题必须是 "# <version>"。
  if (typeof releaseNotes !== "string") {
    problems.push("release-notes.md: 文件不存在或不可读");
  } else {
    const firstHeading = releaseNotes.replace(/\r\n?/g, "\n").split("\n").find((line) => /^#\s/.test(line));
    const expected = version ? `# ${version}` : "# <version>";
    if (!firstHeading) problems.push(`release-notes.md: 找不到一级标题，期望 "${expected}"`);
    else if (firstHeading.trim() !== expected) problems.push(`release-notes.md: 第一条标题是 "${firstHeading.trim()}"，package.json version 是 ${version}，期望 "${expected}"`);
  }

  // 2. 中/英文 README 首屏必须出现当前版本。
  if (version) {
    problems.push(...checkReadmeVersion(readme ?? "", "README.md", version));
    problems.push(...checkReadmeVersion(readmeZh ?? "", "README.zh-CN.md", version));
  }

  // 3. package.json scripts 必须能跑测试与文档门禁。
  const scripts = pkg?.scripts || {};
  const testScript = scripts.test;
  if (typeof testScript !== "string" || !/\bnode\s+--test\b/.test(testScript)) {
    problems.push(`package.json: scripts.test 缺失或未调用 node --test（当前：${JSON.stringify(testScript)}）`);
  }
  if (typeof scripts["check:docs"] !== "string" || !/scripts\/check-docs\.mjs/.test(scripts["check:docs"])) {
    problems.push(`package.json: scripts["check:docs"] 缺失或未调用 scripts/check-docs.mjs（当前：${JSON.stringify(scripts["check:docs"])}）`);
  }

  // 4. dshTarget 必须与两份 README 首屏/适配范围写的目标一致。
  const dshTarget = pkg?.dshTarget;
  if (typeof dshTarget !== "string" || !dshTarget.trim()) {
    problems.push("package.json: dshTarget 缺失");
  } else {
    const targetRe = new RegExp(escapeRe(dshTarget));
    for (const [relFile, text] of [["README.md", readme ?? ""], ["README.zh-CN.md", readmeZh ?? ""]]) {
      if (!targetRe.test(text)) {
        problems.push(`${relFile}: 未出现 package.json dshTarget "${dshTarget}"（DSH 目标版本与 docs 不一致或已过期）`);
      }
    }
  }

  // 5. 发布摘要必须存在且不超过 8 KiB。
  if (version) {
    const name = releaseDocName || `docs/releases/${version}.md`;
    if (releaseDoc === null || releaseDoc === undefined) {
      problems.push(`${name}: 发布摘要缺失（每个版本必须有 docs/releases/<version>.md）`);
    } else if (Buffer.byteLength(String(releaseDoc), "utf8") > RELEASE_DOC_MAX_BYTES) {
      problems.push(`${name}: 超过 ${RELEASE_DOC_MAX_BYTES} 字节上限（当前 ${Buffer.byteLength(String(releaseDoc), "utf8")} 字节）`);
    } else if (!releaseDoc.includes(version)) {
      problems.push(`${name}: 未提及版本号 ${version}`);
    }
  }
  return problems;
}

/** 从仓库磁盘读取并校验；返回问题列表。 */
export function checkRepo(repo = REPO) {
  const readMaybe = (rel) => {
    try {
      return fs.readFileSync(path.join(repo, rel), "utf8");
    } catch {
      return null;
    }
  };
  let pkg = null;
  try {
    pkg = JSON.parse(readMaybe("package.json") ?? "null");
  } catch (error) {
    return [`package.json: 不是合法 JSON：${error.message}`];
  }
  if (!pkg || typeof pkg !== "object") return ["package.json: 缺失或为空"];
  const version = pkg.version;
  const releaseDocRel = typeof version === "string" ? `docs/releases/${version}.md` : "";
  return checkDocs({
    pkg,
    releaseNotes: readMaybe("release-notes.md"),
    readme: readMaybe("README.md"),
    readmeZh: readMaybe("README.zh-CN.md"),
    releaseDoc: releaseDocRel ? readMaybe(releaseDocRel) : null,
    releaseDocName: releaseDocRel || "docs/releases/<version>.md",
  });
}

// 作为脚本直接运行时才输出并设置退出码；被测试 import 时保持安静。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = checkRepo(REPO);
  if (problems.length > 0) {
    console.error(`check-docs: 发现 ${problems.length} 个问题：`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
  } else {
    console.log(`check-docs: OK（版本与发布说明、README 一致）`);
  }
}
