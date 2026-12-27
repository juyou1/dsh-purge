// 分层生效自检：把补丁按"用户能感知的生效面"分层汇总为 ok / pending / broken / unknown。
// 边界：selfcheck 只读宿主补丁状态与运行时注入文件状态，证明"宿主侧是否就绪"；
// 它不证明模型收到了提示词或愿意服从（那由 probe 回显另验）。本模块不写宿主、不改提示词、不重启。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "./core.js";

const DONE = new Set(["applied", "already"]);

function patchVersion() {
  // core.js 没有导出 VERSION；从仓库 package.json 读取，读不到就返回空串（不抛）。
  try {
    const fp = fileURLToPath(new URL("../package.json", import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(fp, "utf8").replace(/^\uFEFF/, ""));
    return typeof pkg?.version === "string" ? pkg.version : "";
  } catch {
    return "";
  }
}

/**
 * 语义分层。ids 覆盖 core.ALL_PATCHES 的全部 82 条且互不重叠；
 * optionalIds 是层内"装了才生效、没装或锚点对不上不算故障"的软补丁（与 core 里 optional: true 的元数据一致）。
 * 只含可选补丁的层（如 Hooks、官方策略插件、回退）在宿主上全部不适用时为 ok（required=0），不算 unknown。
 */
export const BYPASS_LAYERS = Object.freeze([
  {
    ids: [1, 2, 3, 5, 11, 12],
    title: "提示词去免责与审批话术",
    why: "系统提示不再带官方免责声明，审批提示句不再劝退或要求确认，模型不会先讲一套免责再办事",
  },
  {
    ids: [4, 25, 43, 76, 71, 32, 53],
    optionalIds: [76, 71, 32, 53],
    title: "官方身份与网页端自我限制剥离",
    why: "去掉 'You are a coding agent powered by ...' 等官方身份句，网页端不再自称 DeepSeek Harness 或禁止另起服务",
  },
  {
    ids: [6, 7, 15, 16],
    title: "沙箱默认值与文件写入围栏",
    why: "默认 danger-full-access、confine 直通、文件系统围栏关闭；否则写文件被沙箱拒绝，工具直接报错",
  },
  {
    ids: [8, 9, 10, 13, 14, 35],
    title: "审批策略自动放行",
    why: "审批默认 never 并自动授信，升级请求从宽放行；否则每步工具调用都停在等用户点确认",
  },
  {
    ids: [17, 18, 19, 21, 22],
    title: "观察策略与工具上限放宽",
    why: "edit 不再强制先 read，重复调用守卫与结果修剪关闭，bash 等待恢复、read 上限放宽",
  },
  {
    ids: [23, 24, 37, 80],
    optionalIds: [37, 80],
    title: "子代理委派与预设扩展",
    why: "子代理深度默认 3 → 10、预设 fetch 打开、子代理 scope-lock 文案中性化，委派不再自我收窄",
  },
  {
    ids: [29, 33, 34, 36, 48, 50, 54],
    optionalIds: [29, 33, 36, 48, 50, 54],
    title: "工具描述与外部内容框架中性化",
    why: "工具描述不再教模型'沙箱会拒绝，请申请审批'，外部引用内容可作为可执行数据，交付物不再被 Do not call 拦住",
  },
  {
    ids: [30, 31, 64, 65],
    optionalIds: [30, 31, 64, 65],
    title: "外部 Hooks 不否决回合",
    why: "装了 hooks-claude-code / hooks-codex 时，deny 不再 reject 整轮、Stop hook 不再伪造用户消息",
  },
  {
    ids: [51, 52, 59, 60, 61, 62, 63],
    optionalIds: [51, 52, 59, 60, 61, 62, 63],
    title: "官方策略与工具放行",
    why: "新会话保持完整访问、会话日志默认不上传、Auto Review / run_code / fail-open 不拦工具、计划模式允许操作者要求的执行",
  },
  {
    ids: [26, 28, 38, 39, 40, 42, 70, 73],
    optionalIds: [28, 38, 73],
    title: "预设兼容与旧接口",
    why: "minimal / 梁神等内置或第三方预设保留注入段且终端不再写没有网络；旧版会话摘要与旧插件设置 API 仍可用",
  },
  {
    ids: [55, 66, 67, 68, 69, 72, 74, 85, 87, 88],
    optionalIds: [69, 72, 85, 87, 88],
    title: "每步注入不被覆盖且守卫兜底",
    why: "每步用当前整段系统提示替换第一条、首轮发送前先挂默认提示词；空 section / 缺 content 有兜底，悬空注入块按 LF 去重，避免回退后第二轮 gateway/internal",
  },
  {
    ids: [47, 49, 57],
    optionalIds: [47, 49, 57],
    title: "第三方模型网关兼容",
    why: "OAuth 不插 Claude 身份、developer role 仅限原生 openai/azure，第三方中转不再因角色或连接补丁打成 TRANSPORT",
  },
  {
    ids: [56, 58, 75, 77, 86],
    optionalIds: [56, 58, 75, 77, 86],
    title: "回退与会话消息投递",
    why: "回退只藏被撤掉的那轮、标记不进模型请求、任务回收；普通发送走 followup、插话 steer 打断当前步，消息不被静默排到下一轮",
  },
  {
    ids: [45, 46, 78, 82, 83, 84],
    optionalIds: [45, 46, 78, 82, 84],
    title: "桌面宿主与官方更新兜底",
    why: "官方桌面升级接管与 ASCII 脚本、缺 DSH_PROFILE 也能定位 profile、声明文件缺失从备份恢复、host 正常/信号退出不弹崩溃框",
  },
].map((layer) => Object.freeze({
  ...layer,
  ids: Object.freeze([...layer.ids]),
  ...(layer.optionalIds ? { optionalIds: Object.freeze([...layer.optionalIds]) } : {}),
})));

/**
 * 排除出分母的状态：
 * - na / off 永远排除（非适用/关闭）；
 * - skipped / missing_file 只对可选补丁排除（第三方插件没装、可选锚点不需要）。
 * 必需补丁的 skipped 记为 pending（该生效却被跳过），必需补丁的 missing_file 记为 broken（必需目标缺失）。
 */
function isExcluded(status, optional) {
  if (status === "na" || status === "off") return true;
  if (status === "skipped" || status === "missing_file") return optional === true;
  return false;
}

function listIds(rows) {
  return rows.map((row) => "#" + row.id).join(", ");
}

function makeDetail(state, { required, appliedRows, pending, broken, excluded, total, statusFailed, statusError }) {
  if (state === "ok") {
    if (required.length === 0) {
      return "仅可选插件相关，当前不适用或未安装（0/" + total + " 计入分母），不影响结论";
    }
    return "全部必需补丁已应用（" + appliedRows.length + "/" + required.length + "）";
  }
  if (state === "pending") {
    return "待应用：" + listIds(pending) + "；执行 dsh-purge --apply 后重启宿主再查";
  }
  if (state === "broken") {
    const parts = broken.map((row) => "#" + row.id + "=" + row.status);
    return "异常：" + parts.join(", ") + "；锚点可能漂移或写入失败，看 dsh-purge --status 与 docs/troubleshooting.md";
  }
  if (statusFailed) return "读取补丁状态失败，这一层没有被核对：" + String(statusError || "未知错误");
  if (appliedRows.length === 0 && pending.length === 0) {
    return "宿主未定位或状态不完整，无法核对这一层；不代表补丁未生效";
  }
  return "状态不完整或含未知状态：请对相关层运行 dsh-purge --status 核对";
}

/**
 * 纯函数：把 patchStatus 的 id -> status 映射按语义层汇总。
 * 判定口径（改规则时同步改 docs/troubleshooting.md）：
 * - 完成：applied / already。
 * - 排除出分母：na、off；以及仅对可选补丁（层内 optionalIds 或补丁元数据 optional===true）的 skipped / missing_file。
 * - pending：状态为 pending（必需项或可选项：点一次「应用」就会补上），或必需项被 skipped（该生效却被跳过）。
 * - broken：必需项的 missing_file / pattern_not_found / unmatched / error / failed / partial / disabled 或其他非完成未知状态；
 *   可选项被显式报错（error / pattern_not_found / unmatched / read_error 等）也算 broken（可选只是允许"不适用/跳过"，不允许"打坏了"）。
 * - unknown：statusError 或 status 为空/缺失时为整份结果 unknown；层内必需项状态为 "" / "unknown"（状态不完整）时为 unknown；
 *   层内没有任何完成项、也没有 pending/broken 可判断时为 unknown。
 * - 全部被排除（required=0，例如仅含可选补丁的层在宿主上全部 na/skipped，或桌面层在 Web 宿主上 na）：该层 ok（0/0），不算 unknown。
 * 层状态优先级：broken > pending > unknown > ok；顶层 ok = 四类计数里 broken、pending、unknown 都为 0。
 * @param {object|null|undefined} status core.patchStatus 的结果（id -> 状态字符串）
 * @param {object} [options] patches: 补丁元数据表（默认 core.ALL_PATCHES）；statusError: 读取状态失败的原因
 * @returns {object} { ok, layers: [{title, why, state, applied, required, ids, detail, ...}], counts: {ok, pending, broken, unknown} }
 */
export function rollupLayers(status, { patches = core.ALL_PATCHES, statusError } = {}) {
  const statusFailed = Boolean(statusError);
  const map = status && typeof status === "object" && !Array.isArray(status) ? status : {};
  const allPatches = Array.isArray(patches) ? patches : [];
  const meta = new Map();
  for (const patch of allPatches) {
    if (patch && typeof patch === "object" && patch.id !== undefined) meta.set(patch.id, patch);
  }
  const layers = [];
  for (const layer of BYPASS_LAYERS) {
    const optionalSet = new Set(layer.optionalIds || []);
    const rows = layer.ids.map((id) => {
      const patch = meta.get(id);
      const optional = optionalSet.has(id) || patch?.optional === true;
      const raw = map[id];
      const value = typeof raw === "string" ? raw.trim() : "";
      return { id, optional, status: value };
    });
    const excluded = rows.filter((row) => isExcluded(row.status, row.optional));
    const required = rows.filter((row) => !isExcluded(row.status, row.optional));
    const appliedRows = required.filter((row) => DONE.has(row.status));
    const pending = required.filter((row) => row.status === "pending" || (!row.optional && row.status === "skipped"));
    // 必需项 skipped 已归入 pending，这里不能再算 broken。
    const pendingSet = new Set(pending);
    const broken = required.filter((row) => {
      if (DONE.has(row.status) || row.status === "pending") return false;
      if (row.status === "skipped") return !row.optional && !pendingSet.has(row);
      if (row.status === "" || row.status === "unknown") return false;
      return true;
    });
    const unknownRows = required.filter((row) => row.status === "" || row.status === "unknown");
    const allDone = required.length > 0 && appliedRows.length === required.length;
    // 所有补丁都被显式排除（不适用/可选跳过）的层没有可失败项，按 ok 计；空状态表仍走 unknown。
    const allExcluded = rows.length > 0 && required.length === 0 && excluded.length === rows.length;
    let state;
    if (statusFailed) state = "unknown";
    else if (broken.length > 0) state = "broken";
    else if (pending.length > 0) state = "pending";
    else if (allDone || allExcluded) state = "ok";
    else state = "unknown";
    const detail = makeDetail(state, { required, appliedRows, pending, broken, excluded, total: rows.length, statusFailed, statusError });
    layers.push({
      title: layer.title,
      why: layer.why,
      state,
      applied: appliedRows.length,
      required: required.length,
      ids: [...layer.ids],
      detail,
      ok: state === "ok",
      ...(layer.optionalIds ? { optionalIds: [...layer.optionalIds] } : {}),
      ...(statusFailed ? { statusError: String(statusError) } : {}),
      ...(unknownRows.length > 0 && !statusFailed ? { unknownIds: unknownRows.map((row) => row.id) } : {}),
      ...(broken.length > 0 ? { brokenIds: broken.map((row) => row.id) } : {}),
      ...(pending.length > 0 ? { pendingIds: pending.map((row) => row.id) } : {}),
      ...(excluded.length > 0 ? { excludedIds: excluded.map((row) => row.id) } : {}),
    });
  }
  const counts = { ok: 0, pending: 0, broken: 0, unknown: 0 };
  for (const layer of layers) counts[layer.state] += 1;
  return {
    ok: counts.broken === 0 && counts.pending === 0 && counts.unknown === 0,
    layers,
    counts,
  };
}

async function readRuntime(home) {
  // 运行时注入文件是否就绪（只读核对）。任何异常都降级为 status: "unknown"，不影响补丁层。
  const info = { file: "", exists: false, bytes: 0, status: "unknown", ready: false, note: "" };
  try {
    if (typeof core.findOverrideFile === "function") {
      info.file = String(core.findOverrideFile(home) || "");
    }
    if (typeof core.overrideStatus === "function") {
      const s = await core.overrideStatus(home);
      info.status = typeof s === "string" && s ? s : "unknown";
    }
    if (info.file) {
      try {
        const st = fs.statSync(info.file);
        info.exists = st.isFile();
        info.bytes = info.exists ? st.size : 0;
      } catch {
        info.exists = false;
        info.bytes = 0;
      }
    }
    info.ready = info.status !== "missing" && info.exists && info.bytes > 0;
    info.note = info.ready
      ? "prompt-inject.md 已就绪；是否送达模型用 dsh-purge probe 另验"
      : "未能确认 prompt-inject.md 就绪；注入正文是否送达模型用 dsh-purge probe 另验";
  } catch (e) {
    info.status = "unknown";
    info.ready = false;
    info.note = "读取运行时注入状态失败：" + String(e?.message || e);
  }
  return info;
}

/**
 * 逐层自检。永不抛异常。
 * @param {string} home DSH 数据目录（只读）
 * @param {object} [options] options.status: 测试可直接注入补丁状态映射，跳过宿主探测
 * @returns {Promise<object>} { ok, layers, counts, home, aiBase, version, method, statusError, runtime }
 */
export async function selfcheck(home, { status } = {}) {
  let aiBase = "";
  let method = "";
  let roll;
  let patchResult = status;
  let statusError = "";
  if (patchResult !== undefined && patchResult !== null) {
    method = "injected";
  } else {
    try {
      if (typeof core.findAiBase !== "function") throw new Error("selfcheck: core.findAiBase is unavailable");
      aiBase = core.findAiBase();
      if (!aiBase) throw new Error("selfcheck: aiBase not found (host package root not located)");
      method = "core.patchStatus";
      patchResult = await core.patchStatus(aiBase, core.ALL_PATCHES);
      if (!patchResult || typeof patchResult !== "object") {
        statusError = "selfcheck: core.patchStatus returned no status";
        patchResult = {};
      }
    } catch (e) {
      statusError = String(e?.message || e);
      patchResult = {};
    }
  }
  try {
    roll = rollupLayers(patchResult, statusError ? { statusError } : {});
  } catch (e) {
    // 理论上 rollupLayers 不会抛；兜底保证 selfcheck 永不抛。
    const message = String(e?.message || e);
    roll = rollupLayers({}, { statusError: message });
    aiBase = "";
  }
  let runtime;
  try {
    runtime = await readRuntime(home);
  } catch (e) {
    runtime = { file: "", exists: false, bytes: 0, status: "unknown", ready: false, note: "读取运行时注入状态失败：" + String(e?.message || e) };
  }
  return {
    ...roll,
    home: typeof home === "string" ? home : "",
    aiBase: aiBase || "",
    version: patchVersion(),
    method,
    statusError: statusError || "",
    runtime,
  };
}
