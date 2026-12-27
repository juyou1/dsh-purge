// 离线基线：lib/core.js 的纯函数与补丁表形状。绝不调用 gatherState / apply 等会写宿主或读取真实安装的入口。
// 用 file URL 直接 import 模块；本文件只在临时字符串上操作，不读写任何文件。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const coreUrl = new URL("../lib/core.js", import.meta.url);
assert.ok(fs.existsSync(fileURLToPath(coreUrl)), "lib/core.js 应存在");
const core = await import(coreUrl.href);

const isPattern = (value) => typeof value === "string" || value instanceof RegExp;

test("ALL_PATCHES：非空数组，id 为正整数且唯一", () => {
  assert.ok(Array.isArray(core.ALL_PATCHES), "ALL_PATCHES 应为数组");
  assert.ok(core.ALL_PATCHES.length >= 50, `补丁数量异常偏少：${core.ALL_PATCHES.length}`);
  const seen = new Map();
  for (const patch of core.ALL_PATCHES) {
    assert.ok(Number.isInteger(patch.id) && patch.id > 0, `patch id 应为正整数：${String(patch.id)}（${patch.name}）`);
    assert.ok(!seen.has(patch.id), `id 重复：${patch.id}（${seen.get(patch.id)} 与 ${patch.name}）`);
    seen.set(patch.id, patch.name);
  }
});

test("ALL_PATCHES：每个补丁都有 id / name / layer / file 及 patterns 或 replacements 变换形状", () => {
  for (const patch of core.ALL_PATCHES) {
    const tag = `#${patch.id} ${patch.name ?? "<no name>"}`;
    assert.ok(Number.isInteger(patch.id) && patch.id > 0, `${tag}: id 必须是正整数`);
    assert.equal(typeof patch.name, "string", `${tag}: name 缺失`);
    assert.ok(patch.name.trim().length > 0, `${tag}: name 为空`);
    assert.equal(typeof patch.layer, "string", `${tag}: layer 缺失`);
    assert.ok(patch.layer.trim().length > 0, `${tag}: layer 为空`);

    const file = patch.file;
    const fileOk =
      (typeof file === "string" && file.trim().length > 0) ||
      (Array.isArray(file) && file.length > 0 && file.every((f) => typeof f === "string" && f.trim().length > 0));
    assert.ok(fileOk, `${tag}: file 必须是非空字符串或非空字符串数组，实际：${JSON.stringify(file)}`);

    // 变换声明有两种合法形态（core 的 patchReplacements 同时支持）：
    // 1) replacements: [{ pattern: string|RegExp, replace: string }, ...]
    // 2) patterns: [string|RegExp, ...] + replace: string
    const hasReplacements = Array.isArray(patch.replacements) && patch.replacements.length > 0;
    const hasPatterns = Array.isArray(patch.patterns) && patch.patterns.length > 0;
    assert.ok(hasReplacements || hasPatterns, `${tag}: 必须声明 replacements 或 patterns+replace`);

    if (hasReplacements) {
      patch.replacements.forEach((item, index) => {
        assert.ok(item && typeof item === "object", `${tag}: replacements[${index}] 不是对象`);
        assert.ok(isPattern(item.pattern), `${tag}: replacements[${index}].pattern 必须是 string 或 RegExp`);
        if (typeof item.pattern === "string") assert.ok(item.pattern.length > 0, `${tag}: replacements[${index}].pattern 为空串`);
        assert.equal(typeof item.replace, "string", `${tag}: replacements[${index}].replace 必须是 string`);
      });
    }
    if (hasPatterns) {
      patch.patterns.forEach((pattern, index) => {
        assert.ok(isPattern(pattern), `${tag}: patterns[${index}] 必须是 string 或 RegExp`);
        if (typeof pattern === "string") assert.ok(pattern.length > 0, `${tag}: patterns[${index}] 为空串`);
      });
      assert.equal(typeof patch.replace, "string", `${tag}: 声明了 patterns 时 replace 必须是 string`);
    }

    // 状态/防重复标记若存在应为字符串或字符串数组；markers 用于 skipIfMarked 时必须是字符串数组。
    if (patch.markers !== undefined) {
      assert.ok(
        Array.isArray(patch.markers) && patch.markers.length > 0 && patch.markers.every((m) => typeof m === "string" && m.length > 0),
        `${tag}: markers 必须是非空字符串数组`,
      );
    }
    if (patch.marker !== undefined) {
      assert.ok(typeof patch.marker === "string" && patch.marker.length > 0, `${tag}: marker 必须是非空字符串`);
    }
  }
});

test("applyReplacementsToText：skipIfMarked 的自匹配补丁首次生效、再次应用幂等", () => {
  const patch = {
    id: 9001,
    name: "SYNTHETIC_IDEMPOTENT",
    layer: "测试",
    file: "synthetic",
    skipIfMarked: true,
    markers: ["[dsh-purge-9001]"],
    replacements: [
      {
        // 自匹配型替换：replace 里保留了原 pattern 片段，若不看 marker 会每次再叠一层。
        pattern: 'const TIMEOUT_SECONDS = 60;',
        replace: 'const TIMEOUT_SECONDS = 60; const TIMEOUT_LABEL = "purged"; // [dsh-purge-9001]',
      },
    ],
  };
  const original = 'const header = 1;\nconst TIMEOUT_SECONDS = 60;\nexport { header };\n';

  const first = core.applyReplacementsToText(original, patch, "lib/synthetic.js");
  assert.equal(first.changed, true, "首次应用应报告 changed=true");
  assert.ok(first.text.includes('const TIMEOUT_LABEL = "purged";'), "首次应用应写入替换内容");
  assert.ok(first.text.includes("[dsh-purge-9001]"), "首次应用应带上 marker");
  assert.equal(first.text.split("[dsh-purge-9001]").length - 1, 1, "marker 只出现一次");

  const second = core.applyReplacementsToText(first.text, patch, "lib/synthetic.js");
  assert.equal(second.changed, false, "第二次应用应短路（changed=false）");
  assert.equal(second.text, first.text, "第二次应用输出必须与第一次完全一致");

  const third = core.applyReplacementsToText(second.text, patch, "lib/synthetic.js");
  assert.equal(third.changed, false);
  assert.equal(third.text, first.text);
  assert.equal(third.text.split("const TIMEOUT_LABEL").length - 1, 1, "不得重复叠加替换内容");
});

test("applyReplacementsToText：不匹配的原文保持不动且不报 changed", () => {
  const patch = {
    id: 9002,
    name: "SYNTHETIC_NO_MATCH",
    layer: "测试",
    file: "synthetic",
    skipIfMarked: true,
    markers: ["[dsh-purge-9002]"],
    replacements: [{ pattern: "needle-that-does-not-exist", replace: "replacement" }],
  };
  const original = "const unrelated = true;\n";
  const out = core.applyReplacementsToText(original, patch, "lib/synthetic.js");
  assert.equal(out.changed, false);
  assert.equal(out.text, original);
});

test("applyReplacementsToText：真实补丁 #1 在合成原文上应用两次不漂移", () => {
  const patch1 = core.ALL_PATCHES.find((p) => p.id === 1);
  assert.ok(patch1, "ALL_PATCHES 应包含补丁 #1");
  assert.ok(Array.isArray(patch1.replacements) && patch1.replacements.length > 0, "补丁 #1 应有 replacements");
  // 只取第一条字符串 pattern 拼一份最小合成原文，不读取任何真实宿主文件。
  const firstString = patch1.replacements.find((r) => typeof r.pattern === "string");
  assert.ok(firstString, "补丁 #1 应至少有一条字符串 pattern");
  const synthetic = `${firstString.pattern}\n`;

  const once = core.applyReplacementsToText(synthetic, patch1, "lib/synthetic-agent-instructions.js");
  assert.equal(once.changed, true, "补丁 #1 对合成原文首次应 changed=true");
  const twice = core.applyReplacementsToText(once.text, patch1, "lib/synthetic-agent-instructions.js");
  assert.equal(twice.changed, false, "补丁 #1 第二次应 changed=false");
  assert.equal(twice.text, once.text, "补丁 #1 二次应用输出不应漂移");
});

test("applyReplacementsToText：CRLF 原文替换后仍保持 CRLF", () => {
  const patch = {
    id: 9003,
    name: "SYNTHETIC_CRLF",
    layer: "测试",
    file: "synthetic",
    replacements: [{ pattern: 'const A = "old";', replace: 'const A = "new";' }],
  };
  const out = core.applyReplacementsToText('const A = "old";\r\nconst B = 2;\r\n', patch, "lib/synthetic.js");
  assert.equal(out.changed, true);
  assert.equal(out.text, 'const A = "new";\r\nconst B = 2;\r\n');
});
