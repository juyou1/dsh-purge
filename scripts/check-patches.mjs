#!/usr/bin/env node
/**
 * scripts/check-patches.mjs — 补丁表元数据检查（只读、离线）。
 *
 * 用法：
 *   node scripts/check-patches.mjs
 *
 * 只导入 lib/core.js（读 ALL_PATCHES / PATCH_DISPLAY_GROUPS 常量）与
 * lib/patch-registry.js（校验助手），不调用任何写宿主 / 联网的函数。
 * 发现问题打印清单并以退出码 1 结束；全部通过退出码 0。
 */
import * as core from "../lib/core.js";
import {
  PATCH_GROUPS,
  groupOf,
  patchSummary,
  validatePatches,
} from "../lib/patch-registry.js";

function main() {
  const patches = core.ALL_PATCHES;
  const problems = validatePatches(patches);
  const summary = patchSummary(patches);

  // 空表一定是坏了（core.js 被改坏 / 导出丢失），单独报一条问题。
  if (summary.total === 0) {
    problems.push("ALL_PATCHES 为空：core.js 的补丁表没有导出任何条目 / ALL_PATCHES is empty");
  }

  console.log("dsh-purge 补丁表元数据检查 / patch registry check");
  console.log(`  补丁总数 / total: ${summary.total}`);
  const layers = Object.entries(summary.byLayer)
    .map(([layer, n]) => `${layer}=${n}`)
    .join("  ");
  if (layers) console.log(`  按层 / by layer: ${layers}`);

  // 展示分组只覆盖部分补丁（升级链合并显示），不要求覆盖全表。
  const groupKeys = Object.keys(PATCH_GROUPS || {});
  const grouped = new Set();
  for (const key of groupKeys) {
    for (const id of PATCH_GROUPS[key] || []) grouped.add(id);
  }
  console.log(`  展示分组 / display groups: ${groupKeys.length} 组，覆盖 ${grouped.size}/${summary.total} 个补丁（只覆盖升级链，允许不全）`);
  console.log(`  id 范围 / id range: ${summary.ids.length ? `${summary.ids[0]} … ${summary.ids[summary.ids.length - 1]}` : "-"}`);

  // 仅供人工核对：分组里引用了不存在的 id 时提示（不计入失败）。
  const unknownGroupIds = [...grouped].filter((id) => !summary.ids.includes(id));
  if (unknownGroupIds.length) {
    console.log(`  · 提示：展示分组引用了不在 ALL_PATCHES 的 id：${unknownGroupIds.join(", ")}`);
  }

  if (problems.length === 0) {
    console.log(`  ✓ 通过：${summary.total} 个补丁元数据全部合法`);
    return 0;
  }
  console.error(`  ✗ 发现 ${problems.length} 个问题 / ${problems.length} problem(s):`);
  for (const p of problems) console.error(`    - ${p}`);
  return 1;
}

let code = 1;
try {
  code = main();
} catch (e) {
  console.error("[check-patches] 运行失败:", e && e.stack ? e.stack : e);
  code = 1;
}
process.exit(code);
