// lib/selfcheck.js 的离线测试：纯函数 rollupLayers 用合成状态表；selfcheck 用注入状态或临时 home。
// 不写真实 ~/.dsh，不应用/还原任何宿主文件。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as core from "../lib/core.js";
import { BYPASS_LAYERS, rollupLayers, selfcheck } from "../lib/selfcheck.js";

const STATES = ["ok", "pending", "broken", "unknown"];

function tmpHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-selfcheck-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 所有补丁都 applied 的合成状态表。 */
function allStatus(value = "applied") {
  return Object.fromEntries(core.ALL_PATCHES.map((p) => [p.id, value]));
}

function layerOf(id) {
  return BYPASS_LAYERS.find((l) => l.ids.includes(id));
}

function layerResult(result, title) {
  return result.layers.find((l) => l.title === title);
}

test("BYPASS_LAYERS：14 个语义层，字段完整，optionalIds 是 ids 的子集且与补丁元数据 optional 对齐", () => {
  assert.ok(Array.isArray(BYPASS_LAYERS));
  assert.equal(BYPASS_LAYERS.length, 14);
  for (const layer of BYPASS_LAYERS) {
    assert.equal(typeof layer.title, "string");
    assert.ok(layer.title.length > 0);
    assert.equal(typeof layer.why, "string");
    assert.ok(layer.why.length > 0);
    assert.ok(Array.isArray(layer.ids) && layer.ids.length > 0, layer.title + " 应有 ids");
    for (const id of layer.ids) assert.ok(Number.isInteger(id) && id > 0);
    if (layer.optionalIds) {
      for (const id of layer.optionalIds) assert.ok(layer.ids.includes(id), "optionalIds 必须是 ids 的子集：#" + id);
    }
  }
});

test("BYPASS_LAYERS 的分层与 core.ALL_PATCHES 一一对应：并集覆盖全部 82 条、无重复、无虚构 id", () => {
  const real = core.ALL_PATCHES.map((p) => p.id);
  assert.equal(real.length, 82);
  const grouped = BYPASS_LAYERS.flatMap((l) => l.ids);
  assert.equal(new Set(grouped).size, grouped.length, "同一 id 不应出现在多个层");
  const missing = real.filter((id) => !grouped.includes(id));
  const extra = grouped.filter((id) => !real.includes(id));
  assert.deepEqual(missing, [], "有补丁未归入任何层");
  assert.deepEqual(extra, [], "层里出现了 core 中不存在的 id");
  assert.deepEqual([...grouped].sort((a, b) => a - b), [...real].sort((a, b) => a - b));
  // 层内 optionalIds 必须是 core 可选补丁的子集；非 optional 的 id 绝不能标成可选（那是放宽分母）。
  // 注：#71 在 core 里是 strictFiles 的必需项，本模块按可选处理（宿主未带梁神预设时 missing_file 不计 broken）。
  const meta = new Map(core.ALL_PATCHES.map((p) => [p.id, p]));
  for (const layer of BYPASS_LAYERS) {
    const optSet = new Set(layer.optionalIds || []);
    for (const id of layer.ids) {
      if (optSet.has(id)) assert.equal(meta.get(id).optional === true || id === 71, true, "#" + id + " 不应被标为可选");
    }
  }
});

test("all applied => ok；已完成计数按必需项累加，每层 applied 等于 required", () => {
  const result = rollupLayers(allStatus("applied"));
  assert.equal(result.ok, true);
  assert.deepEqual(result.counts, { ok: 14, pending: 0, broken: 0, unknown: 0 });
  assert.equal(result.layers.length, 14);
  let totalRequired = 0;
  for (const layer of result.layers) {
    assert.equal(layer.state, "ok");
    assert.equal(layer.ok, true);
    assert.equal(layer.applied, layer.required, layer.title);
    assert.equal(typeof layer.detail, "string");
    assert.ok(layer.detail.length > 0);
    assert.equal(typeof layer.title, "string");
    assert.equal(typeof layer.why, "string");
    assert.deepEqual(layer.ids, layerOf(layer.ids[0]).ids);
    totalRequired += layer.required;
  }
  assert.equal(totalRequired, 82, "全 applied 时所有补丁都进分母");
});

test("applied 与 already 都算完成", () => {
  const status = allStatus();
  for (const p of core.ALL_PATCHES) status[p.id] = p.id % 2 === 0 ? "already" : "applied";
  const result = rollupLayers(status);
  assert.equal(result.ok, true);
  assert.deepEqual(result.counts, { ok: 14, pending: 0, broken: 0, unknown: 0 });
});

test("一个必需项 pending => 仅该层 pending，顶层 ok=false", () => {
  const result = rollupLayers({ ...allStatus(), 12: "pending" });
  assert.equal(result.ok, false);
  assert.deepEqual(result.counts, { ok: 13, pending: 1, broken: 0, unknown: 0 });
  const layer = layerResult(result, layerOf(12).title);
  assert.equal(layer.state, "pending");
  assert.equal(layer.ok, false);
  assert.equal(layer.applied, layer.required - 1);
  assert.equal(layer.required, layer.ids.length);
  assert.deepEqual(layer.pendingIds, [12]);
  assert.ok(layer.detail.includes("#12"));
  for (const other of result.layers) {
    if (other.title !== layer.title) assert.equal(other.state, "ok");
  }
});

test("必需项 pattern_not_found / missing_file / unmatched / error => broken", () => {
  const cases = [
    [19, "pattern_not_found"],
    [7, "missing_file"],
    [4, "unmatched"],
    [35, "error"],
    [23, "disabled"],
    [2, "partial"],
  ];
  for (const [id, st] of cases) {
    const layer = layerOf(id);
    assert.ok(layer.optionalIds === undefined || !layer.optionalIds.includes(id), "#" + id + " 应为必需项");
    const result = rollupLayers({ ...allStatus(), [id]: st });
    assert.equal(result.ok, false, "#" + id + "=" + st);
    assert.deepEqual(result.counts, { ok: 13, pending: 0, broken: 1, unknown: 0 }, "#" + id + "=" + st);
    const got = layerResult(result, layer.title);
    assert.equal(got.state, "broken");
    assert.equal(got.ok, false);
    assert.deepEqual(got.brokenIds, [id]);
    assert.ok(got.detail.includes("#" + id + "=" + st));
    assert.equal(got.applied, got.required - 1, "broken 项仍计在分母里");
  }
});

test("必需项 skipped => pending（该生效却被跳过）", () => {
  const result = rollupLayers({ ...allStatus(), 1: "skipped" });
  assert.equal(result.ok, false);
  assert.deepEqual(result.counts, { ok: 13, pending: 1, broken: 0, unknown: 0 });
  const layer = layerResult(result, layerOf(1).title);
  assert.equal(layer.state, "pending");
  assert.deepEqual(layer.pendingIds, [1]);
});

test("可选补丁：na / off / skipped / missing_file 排除出分母；显式报错仍算 broken；pending 仍算 pending", () => {
  const base = allStatus();
  const required34 = BYPASS_LAYERS.find((l) => l.ids.includes(34));
  for (const st of ["na", "off", "skipped", "missing_file"]) {
    // #30 是可选补丁，位于「外部 Hooks」层（整层都是可选）。
    const offResult = rollupLayers({ ...base, 30: st });
    assert.equal(offResult.ok, true, "#30=" + st + " 不应影响结论");
    const hooks = layerResult(offResult, layerOf(30).title);
    assert.equal(hooks.state, "ok");
    assert.equal(hooks.required, 3, "#30 应被排除出分母");
    assert.equal(hooks.applied, 3);
    assert.deepEqual(hooks.excludedIds, [30]);
  }
  // 口径：pattern_not_found 是宿主真的报了锚点未命中（不是 patchStatus 会写的 skipped），按 broken 处理。
  const soft = rollupLayers({ ...base, 37: "pattern_not_found" });
  assert.deepEqual(soft.counts, { ok: 13, pending: 0, broken: 1, unknown: 0 });
  // 可选补丁 pending：补上即可，按 pending 计。
  const pend = rollupLayers({ ...base, 86: "pending" });
  assert.equal(pend.ok, false);
  assert.deepEqual(pend.counts, { ok: 13, pending: 1, broken: 0, unknown: 0 });
  assert.equal(layerResult(pend, layerOf(86).title).state, "pending");
  // 可选补丁是显式写入错误（不是 pattern 未命中）=> broken。
  for (const st of ["error", "read_error", "unmatched"]) {
    const broken = rollupLayers({ ...base, 86: st });
    assert.equal(broken.ok, false, "#86=" + st);
    assert.deepEqual(broken.counts, { ok: 13, pending: 0, broken: 1, unknown: 0 }, "#86=" + st);
    assert.equal(layerResult(broken, layerOf(86).title).state, "broken");
  }
  // 混合层：必需要的 #34 是必需项，不因同层有 optionalIds 而被排除。
  const reqSkipped = rollupLayers({ ...base, 34: "missing_file" });
  assert.equal(layerResult(reqSkipped, required34.title).state, "broken");
  assert.equal(layerResult(reqSkipped, required34.title).required, required34.ids.length);
});

test("整层可选且全部 na：required=0 仍计 ok（不计 unknown），不拉低总数", () => {
  const status = allStatus();
  for (const id of layerOf(30).ids) status[id] = "na";
  for (const id of layerOf(56).ids) status[id] = "na";
  for (const id of layerOf(45).ids) status[id] = "na";
  for (const id of layerOf(47).ids) status[id] = "skipped";
  const result = rollupLayers(status);
  assert.equal(result.ok, true);
  assert.deepEqual(result.counts, { ok: 14, pending: 0, broken: 0, unknown: 0 });
  for (const id of [30, 56, 45, 47]) {
    const layer = layerResult(result, layerOf(id).title);
    assert.equal(layer.required, 0, layer.title);
    assert.equal(layer.state, "ok");
    assert.equal(layer.applied, 0);
    assert.ok(layer.detail.length > 0);
  }
});

test("statusError => 全部 unknown，顶层 ok=false，诊断信息保留", () => {
  const result = rollupLayers(allStatus("applied"), { statusError: "aiBase not found" });
  assert.equal(result.ok, false);
  assert.deepEqual(result.counts, { ok: 0, pending: 0, broken: 0, unknown: 14 });
  for (const layer of result.layers) {
    assert.equal(layer.state, "unknown");
    assert.equal(layer.ok, false);
    assert.equal(layer.applied, layer.required, "applied 只数已确认完成项，不代表通过");
    assert.equal(layer.statusError, "aiBase not found");
    assert.ok(layer.detail.includes("aiBase not found"));
  }
  // statusError 优先于任何状态（即便传入全 applied）。
  const withBroken = rollupLayers({ ...allStatus(), 2: "error" }, { statusError: "boom" });
  assert.deepEqual(withBroken.counts, { ok: 0, pending: 0, broken: 0, unknown: 14 });
});

test("状态为空/缺失 => 无法把未知折叠成通过：全部 unknown", () => {
  for (const input of [{}, undefined, null]) {
    const result = rollupLayers(input);
    assert.equal(result.ok, false);
    assert.deepEqual(result.counts, { ok: 0, pending: 0, broken: 0, unknown: 14 });
    for (const layer of result.layers) {
      assert.equal(layer.state, "unknown");
      assert.equal(layer.applied, 0);
      assert.equal(layer.required, layer.ids.length, "缺失状态项仍计入 required，只是未确认");
      assert.ok(layer.detail.length > 0);
    }
  }
});

test("层内部分状态缺失 / 显式 unknown：该层 unknown，其余 ok；broken 与 pending 优先级更高", () => {
  const partial = { ...allStatus() };
  delete partial[1];
  const r1 = rollupLayers(partial);
  assert.equal(r1.ok, false);
  assert.deepEqual(r1.counts, { ok: 13, pending: 0, broken: 0, unknown: 1 });
  const l1 = layerResult(r1, layerOf(1).title);
  assert.equal(l1.state, "unknown");
  assert.deepEqual(l1.unknownIds, [1]);
  assert.equal(l1.applied, 5);
  assert.equal(l1.required, 6);

  const r2 = rollupLayers({ ...allStatus(), 5: "unknown" });
  assert.equal(layerResult(r2, layerOf(5).title).state, "unknown");
  assert.deepEqual(r2.counts, { ok: 13, pending: 0, broken: 0, unknown: 1 });

  // 同一层同时有 broken 和 pending => broken 优先。
  const r3 = rollupLayers({ ...allStatus(), 8: "error", 9: "pending" });
  const approval = layerResult(r3, layerOf(8).title);
  assert.equal(approval.state, "broken");
  assert.deepEqual(approval.brokenIds, [8]);
  assert.deepEqual(approval.pendingIds, [9]);
  assert.equal(approval.applied, approval.required - 2);
  assert.deepEqual(r3.counts, { ok: 13, pending: 0, broken: 1, unknown: 0 });

  // 同一层同时有 pending 和 unknown => pending 优先（优先级 broken > pending > unknown > ok）。
  const r4 = rollupLayers({ ...allStatus(), 13: "pending", 14: "something-new" });
  assert.equal(layerResult(r4, layerOf(13).title).state, "broken", "未知状态字符串按 broken 处理");
  const r5 = rollupLayers({ ...allStatus(), 13: "pending", 14: "unknown" });
  assert.equal(layerResult(r5, layerOf(13).title).state, "pending");
});

test("可注入简化 patches 表：未在表里的 id 按层内 optionalIds 判定，未知状态不静默变 ok", () => {
  const mini = [{ id: 1 }, { id: 2 }, { id: 5, optional: true }];
  const layers = [{ ids: [1, 2, 5] }];
  // 直接用 BYPASS_LAYERS 的层结构做元数据对照：仅验证传错 patches 时不抛且口径确定。
  const result = rollupLayers({ 1: "applied", 2: "already", 5: "skipped" }, { patches: mini });
  assert.equal(result.ok, false);
  assert.equal(result.layers.length, BYPASS_LAYERS.length);
  assert.equal(result.counts.ok + result.counts.pending + result.counts.broken + result.counts.unknown, BYPASS_LAYERS.length);
  for (const layer of result.layers) {
    assert.ok(STATES.includes(layer.state));
    assert.ok(layer.applied <= layer.required, layer.title);
  }
  // 不抛异常（错误元数据也安全）。
  for (const weird of [null, "nope", 42, { patches: null }]) {
    assert.doesNotThrow(() => rollupLayers({}, weird && typeof weird === "object" ? weird : undefined));
  }
});

test("selfcheck(home, {status}) 注入状态：返回 rollup 结果 + home / version，不探测真实宿主", async (t) => {
  const home = tmpHome(t);
  const result = await selfcheck(home, { status: allStatus("applied") });
  assert.equal(result.ok, true);
  assert.deepEqual(result.counts, { ok: 14, pending: 0, broken: 0, unknown: 0 });
  assert.equal(result.layers.length, 14);
  assert.equal(result.home, home);
  assert.equal(result.aiBase, "");
  assert.equal(result.method, "injected");
  assert.equal(result.statusError, "");
  // 版本号来自 package.json（与 core.ALL_PATCHES 同仓库），不写死。
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8").replace(/^\uFEFF/, ""));
  assert.equal(result.version, pkg.version);
  // 运行时注入信息只读自临时 home（不应存在 prompt-inject.md）。
  assert.equal(typeof result.runtime, "object");
  assert.equal(result.runtime.file, path.join(home, "prompt-inject.md"));
  assert.equal(result.runtime.exists, false);
  assert.equal(result.runtime.ready, false);
  assert.equal(fs.existsSync(path.join(home, "prompt-inject.md")), false);
  // 注入 pending / broken 也能正确透传。
  const p = await selfcheck(home, { status: { ...allStatus(), 21: "pending" } });
  assert.equal(p.ok, false);
  assert.deepEqual(p.counts, { ok: 13, pending: 1, broken: 0, unknown: 0 });
  const b = await selfcheck(home, { status: { ...allStatus(), 1: "x" } });
  assert.equal(b.ok, false);
  assert.equal(b.counts.broken, 1);
  assert.equal(layerResult(b, layerOf(1).title).state, "broken");
});

test("selfcheck 不抛：空状态映射 => 全部 unknown；不存在的 home 也只读", async (t) => {
  const home = tmpHome(t);
  const missing = path.join(home, "no-such-dir");
  const result = await selfcheck(missing, { status: {} });
  assert.equal(result.ok, false);
  assert.deepEqual(result.counts, { ok: 0, pending: 0, broken: 0, unknown: 14 });
  assert.equal(result.home, missing);
  assert.equal(fs.existsSync(missing), false, "自检不得创建任何目录或文件");
  // runtime 读取失败也降级为 unknown，不抛。
  const unknownHome = await selfcheck(home, { status: allStatus("applied") });
  assert.equal(unknownHome.ok, true);
  assert.equal(typeof unknownHome.runtime.status, "string");
  assert.ok(unknownHome.runtime.status.length > 0);
});

test("selfcheck 未注入 status：宿主找不到或 patchStatus 抛错时返回 unknown 且不抛", async (t) => {
  const home = tmpHome(t);
  const saved = { surface: process.env.DSH_SURFACE, envHome: process.env.DSH_HOME };
  t.after(() => {
    if (saved.surface === undefined) delete process.env.DSH_SURFACE; else process.env.DSH_SURFACE = saved.surface;
    if (saved.envHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = saved.envHome;
  });
  process.env.DSH_HOME = home;
  // 让 findAiBase 必然返回空：显式强制 web 面并指向不存在/无效的 DSH_BASE，同时清空可能命中的环境。
  process.env.DSH_SURFACE = "web";
  const savedBase = process.env.DSH_BASE;
  t.after(() => { if (savedBase === undefined) delete process.env.DSH_BASE; else process.env.DSH_BASE = savedBase; });
  process.env.DSH_BASE = path.join(home, "not-a-host");

  let result;
  let threw = false;
  try {
    result = await selfcheck(home);
  } catch {
    threw = true;
  }
  assert.equal(threw, false, "selfcheck 不得抛异常");
  assert.equal(typeof result.ok, "boolean");
  assert.equal(result.layers.length, 14);
  assert.equal(result.counts.ok + result.counts.pending + result.counts.broken + result.counts.unknown, 14);
  for (const layer of result.layers) {
    assert.ok(STATES.includes(layer.state), layer.title + " state=" + layer.state);
    assert.equal(typeof layer.detail, "string");
    assert.ok(layer.detail.length > 0, "每层都要有可读 detail");
    assert.ok(layer.applied <= layer.required);
  }
  // 如果 findAiBase 仍找到了某个宿主（机器相关），结果可以是真实状态；否则必须是 all-unknown。
  if (!result.aiBase) {
    assert.equal(result.ok, false);
    assert.deepEqual(result.counts, { ok: 0, pending: 0, broken: 0, unknown: 14 });
    assert.equal(result.method, "");
    assert.ok(result.statusError.length > 0);
  } else {
    assert.equal(result.method, "core.patchStatus");
  }
  // 无论如何自检不得在 home 里写任何文件。
  assert.equal(fs.existsSync(path.join(home, "dsh-purge", "probe.json")), false);
  assert.equal(fs.existsSync(path.join(home, "prompt-inject.md")), false);
});
