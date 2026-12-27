/**
 * lib/patch-registry.js — 补丁表只读元数据助手。
 *
 * 只读地观察 core.ALL_PATCHES / core.PATCH_DISPLAY_GROUPS，不修改 core.js，
 * 不写盘、不联网、不调用宿主相关函数。供 `scripts/check-patches.mjs`、测试和
 * 其它需要「补丁表长什么样」的工具使用。
 *
 * 说明：core.js 里补丁有四种合法声明形态：
 *   1) patterns + replace      （成对数组或字符串）
 *   2) replacements: [{pattern, replace}]  （多条替换链）
 *   3) marker                  （单个字符串，多用于 YAML 等）
 *   4) markers / markersAny     （字符串数组，含匹配型/插入型标记）
 * 本模块只做元数据层校验，不验证锚点是否真能在宿主原文里命中（那是 apply 的事）。
 */
import * as core from "./core.js";

/** 展示分组：直接复用 core.PATCH_DISPLAY_GROUPS（约定只读，不要改它）。 */
export const PATCH_GROUPS = core.PATCH_DISPLAY_GROUPS;

/** id → 展示分组 key 的反查表；未进分组的补丁返回 null。 */
const GROUP_BY_ID = new Map();
for (const [key, ids] of Object.entries(PATCH_GROUPS || {})) {
  for (const id of ids || []) GROUP_BY_ID.set(id, key);
}

/**
 * 返回补丁 id 所属的展示分组 key（如 87 → "hang"）；未分组返回 null。
 * @param {number} id
 * @returns {string|null}
 */
export function groupOf(id) {
  return GROUP_BY_ID.get(id) ?? null;
}

/** 名称是否「像大写常量」：至少两个字符，全是 A-Z0-9_，至少含一个大写字母。 */
function looksUppercaseName(name) {
  return typeof name === "string" && name.length >= 2 && /^[A-Z0-9_]+$/.test(name) && /[A-Z]/.test(name);
}

function isNonEmptyString(v) {
  return typeof v === "string" && v.trim().length > 0;
}

/** 字符串或 RegExp 都可以当 pattern；空串不算。 */
function isPattern(v) {
  if (v instanceof RegExp) return true;
  return isNonEmptyString(v);
}

/**
 * 补丁是否有可执行的「替换声明」：patterns+replace、replacements[] 或 marker(s)。
 * 只检查形状，不看内容。
 */
function hasApplyDeclaration(p) {
  const hasPatternsReplace =
    Array.isArray(p.patterns) &&
    p.patterns.length > 0 &&
    p.patterns.every(isPattern) &&
    (isNonEmptyString(p.replace) || Array.isArray(p.replace));
  const hasReplacements =
    Array.isArray(p.replacements) &&
    p.replacements.length > 0 &&
    p.replacements.every(
      (r) => r && typeof r === "object" && isPattern(r.pattern) && typeof r.replace === "string",
    );
  const hasMarker =
    (isNonEmptyString(p.marker)) ||
    (Array.isArray(p.markers) && p.markers.length > 0 && p.markers.every(isNonEmptyString));
  return hasPatternsReplace || hasReplacements || hasMarker;
}

/**
 * 校验补丁表元数据，返回问题描述数组（空数组 = 通过）。
 * 不抛异常：非数组输入返回一条问题，坏条目不打断其余条目的检查。
 *
 * 检查项：
 *  - id 必须是正整数且不重复
 *  - name 必填、像大写常量（≥2 字符，[A-Z0-9_]，至少含一个大写字母）
 *  - layer 必填（非空字符串）
 *  - file 必须声明（非空字符串或非空字符串数组）
 *  - 必须有 patterns+replace / replacements[] / marker(s) 之一
 *  - patterns 与 replace 要么成对出现，要么都不出现；出现时长度必须一致
 *  - replacements[] 每项要有合法的 pattern 与字符串 replace
 *
 * @param {unknown} patches
 * @returns {string[]}
 */
export function validatePatches(patches) {
  if (!Array.isArray(patches)) return ['补丁表必须是数组 / patches must be an array'];
  const problems = [];
  const seenIds = new Map();
  patches.forEach((p, idx) => {
    const label = `#${idx}`;
    if (!p || typeof p !== "object") {
      problems.push(`${label}: 补丁条目不是对象 / patch entry is not an object`);
      return;
    }
    const tag = p.id !== undefined ? `#${p.id}` : label;

    // ── id：正整数、不重复 ──────────────────────────────
    if (typeof p.id !== "number" || !Number.isInteger(p.id) || p.id <= 0) {
      problems.push(`${tag}: id 必须是正整数 / id must be a positive integer (got ${JSON.stringify(p.id)})`);
    } else if (seenIds.has(p.id)) {
      problems.push(`${tag}: id 重复（先出现于 #${seenIds.get(p.id)}）/ duplicate id`);
    } else {
      seenIds.set(p.id, idx);
    }

    // ── name：必填、大写常量风格 ─────────────────────────
    if (!isNonEmptyString(p.name)) {
      problems.push(`${tag}: 缺少 name / missing name`);
    } else if (!looksUppercaseName(p.name)) {
      problems.push(`${tag}: name 应为大写常量风格（如 FOO_BAR_01）/ name should be UPPER_SNAKE_CASE (got ${JSON.stringify(p.name)})`);
    }

    // ── layer / layer_en ────────────────────────────────
    if (!isNonEmptyString(p.layer)) problems.push(`${tag}: 缺少 layer / missing layer`);
    if (p.layer_en !== undefined && !isNonEmptyString(p.layer_en)) {
      problems.push(`${tag}: layer_en 必须是非空字符串 / layer_en must be a non-empty string`);
    }

    // ── file：字符串或字符串数组 ─────────────────────────
    const fileOk =
      isNonEmptyString(p.file) ||
      (Array.isArray(p.file) && p.file.length > 0 && p.file.every(isNonEmptyString));
    if (!fileOk) problems.push(`${tag}: 缺少 file（字符串或非空字符串数组）/ missing file key(s)`);

    // ── 替换声明 ────────────────────────────────────────
    if (!hasApplyDeclaration(p)) {
      problems.push(`${tag}: 必须有 patterns+replace、replacements[] 或 marker(s) 之一 / needs patterns+replace, replacements[] or marker(s)`);
    }

    // patterns / replace 成对与长度
    const hasPatterns = p.patterns !== undefined;
    const hasReplace = p.replace !== undefined;
    if (hasPatterns !== hasReplace) {
      problems.push(`${tag}: patterns 与 replace 必须同时出现 / patterns and replace must appear together`);
    }
    if (hasPatterns && hasReplace) {
      if (!Array.isArray(p.patterns) || p.patterns.length === 0) {
        problems.push(`${tag}: patterns 必须是非空数组 / patterns must be a non-empty array`);
      } else if (!p.patterns.every(isPattern)) {
        problems.push(`${tag}: patterns 里存在空串或非法 pattern / invalid entry in patterns`);
      }
      const replaceIsArray = Array.isArray(p.replace);
      if (replaceIsArray && Array.isArray(p.patterns) && p.replace.length !== p.patterns.length) {
        problems.push(`${tag}: patterns 与 replace 数组长度不一致 / patterns and replace length mismatch`);
      } else if (replaceIsArray && !p.replace.every((r) => typeof r === "string")) {
        problems.push(`${tag}: replace 数组里存在非字符串项 / non-string entry in replace array`);
      } else if (!replaceIsArray && typeof p.replace !== "string") {
        problems.push(`${tag}: replace 必须是字符串或数组 / replace must be a string or array`);
      }
    }

    // replacements[] 形状
    if (p.replacements !== undefined) {
      if (!Array.isArray(p.replacements) || p.replacements.length === 0) {
        problems.push(`${tag}: replacements 必须是非空数组 / replacements must be a non-empty array`);
      } else {
        p.replacements.forEach((r, j) => {
          if (!r || typeof r !== "object") {
            problems.push(`${tag}: replacements[${j}] 不是对象 / not an object`);
          } else if (!isPattern(r.pattern)) {
            problems.push(`${tag}: replacements[${j}] 缺少合法 pattern / missing valid pattern`);
          } else if (typeof r.replace !== "string") {
            problems.push(`${tag}: replacements[${j}] 缺少字符串 replace / missing string replace`);
          }
        });
      }
    }

    // markers 形状（出现时必须是字符串数组）
    if (p.markers !== undefined) {
      if (!Array.isArray(p.markers) || p.markers.length === 0 || !p.markers.every(isNonEmptyString)) {
        problems.push(`${tag}: markers 必须是非空字符串数组 / markers must be a non-empty string array`);
      }
    }
    if (p.marker !== undefined && !isNonEmptyString(p.marker)) {
      problems.push(`${tag}: marker 必须是非空字符串 / marker must be a non-empty string`);
    }
  });
  return problems;
}

/**
 * 汇总补丁表：总数、按 layer 计数、按表顺序的 id 列表。
 * @param {Array} patches 默认应传入 core.ALL_PATCHES；非数组按空表处理。
 * @returns {{total:number, byLayer:Record<string, number>, ids:number[]}}
 */
export function patchSummary(patches) {
  const list = Array.isArray(patches) ? patches : [];
  const byLayer = {};
  const ids = [];
  for (const p of list) {
    if (!p || typeof p !== "object") continue;
    const layer = isNonEmptyString(p.layer) ? p.layer : "(未分类)";
    byLayer[layer] = (byLayer[layer] || 0) + 1;
    if (Number.isInteger(p.id)) ids.push(p.id);
  }
  return { total: list.length, byLayer, ids };
}
