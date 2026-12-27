/**
 * test/patch-registry.test.mjs — lib/patch-registry.js 的离线测试。
 *
 * 只做元数据校验：用合成的坏条目验证规则，再对 core.ALL_PATCHES 做真实校验。
 * 不调用 gatherState / apply / revert，不写任何文件，不联网。
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../lib/core.js";
import {
  PATCH_GROUPS,
  groupOf,
  patchSummary,
  validatePatches,
} from "../lib/patch-registry.js";

/** 一条形状合法的最小补丁（replacements 形态）。 */
function goodReplacementPatch(overrides = {}) {
  return {
    id: 901,
    name: "TEST_PATCH_REPLACEMENTS",
    layer: "代码",
    layer_en: "Code",
    desc: "test fixture",
    file: "agent-loop",
    replacements: [{ pattern: "const a = 1;", replace: "const a = 2;" }],
    markers: ["[dsh-purge-test]"],
    ...overrides,
  };
}

/** 一条形状合法的最小补丁（patterns + replace 形态）。 */
function goodPairPatch(overrides = {}) {
  return {
    id: 902,
    name: "TEST_PATCH_PAIR",
    layer: "代码",
    layer_en: "Code",
    file: "agent-loop",
    patterns: ["const a = 1;"],
    replace: "const a = 2;",
    ...overrides,
  };
}

test("validatePatches([]) 没有问题", () => {
  assert.deepEqual(validatePatches([]), []);
});

test("validatePatches 对非数组返回一条问题而非抛异常", () => {
  const problems = validatePatches(undefined);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /数组/);
});

test("合法的最小补丁通过校验（两种主要形态）", () => {
  assert.deepEqual(validatePatches([goodReplacementPatch(), goodPairPatch()]), []);
});

test("marker 形态与 markers 形态都被接受", () => {
  const withMarker = {
    id: 903,
    name: "TEST_MARKER_ONLY",
    layer: "代码",
    layer_en: "Code",
    file: "cordis.patch.yml",
    marker: "mode: danger-full-access",
  };
  const withMarkers = {
    id: 904,
    name: "TEST_MARKERS_ONLY",
    layer: "提示词",
    layer_en: "Prompt",
    file: ["agent-preset", "web-app"],
    markers: ["marker-a", "marker-b"],
    markersAny: true,
  };
  assert.deepEqual(validatePatches([withMarker, withMarkers]), []);
});

test("重复 id 会被检出", () => {
  const a = goodReplacementPatch({ id: 910 });
  const b = goodPairPatch({ id: 910 });
  const problems = validatePatches([a, b]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /#910/);
  assert.match(problems[0], /重复|duplicate/);
});

test("非法 id：0、负数、小数、字符串、缺失", () => {
  for (const bad of [0, -3, 1.5, "7", undefined, null]) {
    const problems = validatePatches([goodReplacementPatch({ id: bad })]);
    assert.ok(problems.some((p) => /id 必须是正整数/.test(p)), `id=${JSON.stringify(bad)} 应被拒: ${problems.join(" | ")}`);
  }
});

test("name 缺失或不是大写常量风格会被检出", () => {
  for (const bad of ["", "   ", "lower_case", "mixedCase", "a", "has space", undefined, 123]) {
    const problems = validatePatches([goodReplacementPatch({ name: bad })]);
    assert.ok(problems.some((p) => /name/.test(p)), `name=${JSON.stringify(bad)} 应被拒`);
  }
});

test("layer 缺失会被检出；layer_en 可选但给了就必须非空", () => {
  const noLayer = validatePatches([goodReplacementPatch({ layer: "" })]);
  assert.ok(noLayer.some((p) => /缺少 layer/.test(p)));
  const { layer_en: _drop, ...withoutEn } = goodReplacementPatch();
  assert.deepEqual(validatePatches([withoutEn]), []);
  const badEn = validatePatches([goodReplacementPatch({ layer_en: 42 })]);
  assert.ok(badEn.some((p) => /layer_en/.test(p)));
});

test("file 缺失或空数组会被检出；字符串数组形态被接受", () => {
  for (const bad of [undefined, "", "  ", [], [""], 7]) {
    const problems = validatePatches([goodReplacementPatch({ file: bad })]);
    assert.ok(problems.some((p) => /缺少 file/.test(p)), `file=${JSON.stringify(bad)} 应被拒`);
  }
  assert.deepEqual(validatePatches([goodReplacementPatch({ file: ["a-preset", "b-preset"] })]), []);
});

test("没有任何替换声明（patterns+replace / replacements / marker）会被检出", () => {
  const bare = {
    id: 920,
    name: "TEST_BARE",
    layer: "代码",
    layer_en: "Code",
    file: "agent-loop",
  };
  const problems = validatePatches([bare]);
  assert.ok(problems.some((p) => /replacements|patterns\+replace|marker/.test(p)), problems.join(" | "));

  const emptyReplacements = validatePatches([goodReplacementPatch({ replacements: [] })]);
  assert.ok(emptyReplacements.some((p) => /replacements/.test(p)));

  const emptyMarkers = validatePatches([
    { ...bare, id: 921, markers: [] },
  ]);
  assert.ok(emptyMarkers.length > 0);
});

test("patterns 与 replace 必须成对且长度一致", () => {
  const onlyPatterns = validatePatches([
    { id: 930, name: "TEST_ONLY_PATTERNS", layer: "代码", file: "x", patterns: ["a"] },
  ]);
  assert.ok(onlyPatterns.some((p) => /同时出现/.test(p)), onlyPatterns.join(" | "));

  const mismatch = validatePatches([goodPairPatch({ patterns: ["a", "b"], replace: ["x"] })]);
  assert.ok(mismatch.some((p) => /长度不一致/.test(p)), mismatch.join(" | "));

  const nonStringReplace = validatePatches([goodPairPatch({ patterns: ["a"], replace: [1] })]);
  assert.ok(nonStringReplace.some((p) => /非字符串|must be a string|replace/.test(p)), nonStringReplace.join(" | "));

  // 正则 pattern 合法
  assert.deepEqual(validatePatches([goodPairPatch({ patterns: [/a+/g], replace: "b" })]), []);
});

test("replacements 条目缺 pattern 或 replace 会被逐项点名", () => {
  const problems = validatePatches([
    goodReplacementPatch({
      replacements: [{ pattern: "a", replace: "b" }, { pattern: "", replace: "x" }, { pattern: "c" }, null],
    }),
  ]);
  assert.ok(problems.some((p) => /replacements\[1\]/.test(p)), problems.join(" | "));
  assert.ok(problems.some((p) => /replacements\[2\]/.test(p)), problems.join(" | "));
  assert.ok(problems.some((p) => /replacements\[3\]/.test(p)), problems.join(" | "));
  assert.ok(!problems.some((p) => /replacements\[0\]/.test(p)));
});

test("问题会跨多个条目累积，且坏条目不打断后续检查", () => {
  const problems = validatePatches([
    null,
    goodReplacementPatch({ id: 940 }),
    goodReplacementPatch({ id: 940 }),
    goodReplacementPatch({ id: 0, name: "lower" }),
  ]);
  assert.ok(problems.some((p) => /#0/.test(p) && /不是对象/.test(p)));
  assert.ok(problems.some((p) => /#940.*重复/.test(p)));
  assert.ok(problems.some((p) => /正整数/.test(p)));
  assert.ok(problems.some((p) => /name/.test(p)));
});

test("patchSummary 统计总数、按层计数与 id 顺序", () => {
  const list = [
    goodReplacementPatch({ id: 3, layer: "代码" }),
    goodReplacementPatch({ id: 1, layer: "提示词" }),
    goodPairPatch({ id: 2, layer: "代码" }),
  ];
  const s = patchSummary(list);
  assert.equal(s.total, 3);
  assert.deepEqual(s.byLayer, { "代码": 2, "提示词": 1 });
  assert.deepEqual(s.ids, [3, 1, 2]);
  assert.deepEqual(patchSummary([]), { total: 0, byLayer: {}, ids: [] });
  assert.deepEqual(patchSummary(null), { total: 0, byLayer: {}, ids: [] });
});

test("PATCH_GROUPS 就是 core.PATCH_DISPLAY_GROUPS，groupOf 能反查", () => {
  assert.equal(PATCH_GROUPS, core.PATCH_DISPLAY_GROUPS);
  for (const [key, ids] of Object.entries(PATCH_GROUPS)) {
    assert.ok(Array.isArray(ids) && ids.length > 0, `分组 ${key} 应为非空数组`);
    for (const id of ids) assert.equal(groupOf(id), key, `groupOf(${id}) 应为 ${key}`);
  }
  assert.equal(groupOf(-12345), null);
});

test("core.ALL_PATCHES 全部通过元数据校验且非空", () => {
  assert.ok(Array.isArray(core.ALL_PATCHES));
  assert.ok(core.ALL_PATCHES.length > 0, "ALL_PATCHES 不应为空");
  const problems = validatePatches(core.ALL_PATCHES);
  assert.deepEqual(problems, [], `ALL_PATCHES 元数据问题:\n${problems.join("\n")}`);
});

test("core.ALL_PATCHES 的汇总数字自洽", () => {
  const s = patchSummary(core.ALL_PATCHES);
  assert.equal(s.total, core.ALL_PATCHES.length);
  assert.equal(s.ids.length, s.total, "每个补丁都应有整数 id");
  assert.equal(new Set(s.ids).size, s.total, "id 不应重复");
  assert.equal(Object.values(s.byLayer).reduce((a, b) => a + b, 0), s.total);
});
