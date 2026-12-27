// 注入范围控制（纯函数 + 三个小 IO 帮助函数）。
// 决定某次会话（preset/model/session）是否注入提示词；不匹配时放行原生行为（fail to native）。
// 配置在 $DSH_HOME/dsh-purge/inject-scope.json，损坏或缺失一律回默认（全部放行、不改现有行为）。

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export const SCOPE_FILE = "inject-scope.json";
export const PRESET_MODES = Object.freeze(["all", "allow", "exclude"]);

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function trimStr(v) {
  if (typeof v === "string") return v.trim();
  return v == null ? "" : String(v).trim();
}

function toList(v) {
  if (Array.isArray(v)) return v.map(trimStr).filter(Boolean);
  if (typeof v === "string") return v.split(/[\s,;，；]+/).map(trimStr).filter(Boolean);
  return [];
}

function dedupe(arr) {
  const seen = new Set();
  const out = [];
  for (const x of arr) {
    const k = x.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out;
}

function normMode(raw) {
  const m = trimStr(raw).toLowerCase();
  return PRESET_MODES.includes(m) ? m : "all";
}

/**
 * normalizeScope(raw) -> {
 *   presets: { mode: 'all'|'allow'|'exclude', list: string[] },
 *   models: { patterns: string[] },
 *   excludeSessions: string[],
 *   layers: { main: true, boost: true, protocol: true }
 * }
 * 容忍缺失/松散输入：列表可为逗号/分号/空白分隔字符串或数组；去空白、大小写不敏感去重；
 * 非法 mode 回 "all"；层开关只有显式 false 才关闭。
 */
export function normalizeScope(raw) {
  let r = raw;
  if (typeof r === "string") {
    try { r = JSON.parse(r); } catch { r = {}; }
  }
  if (!isObj(r)) r = {};

  const presetsRaw = isObj(r.presets) ? r.presets : {};
  const mode = normMode(presetsRaw.mode ?? r.presetMode);
  const list = dedupe(
    toList(presetsRaw.list ?? presetsRaw.allow ?? presetsRaw.ids ?? r.presetList)
      .map((x) => x.toLowerCase())
  );

  const modelsRaw = r.models;
  let rawPatterns;
  if (Array.isArray(modelsRaw)) rawPatterns = modelsRaw;
  else if (typeof modelsRaw === "string") rawPatterns = modelsRaw;
  else if (isObj(modelsRaw)) rawPatterns = modelsRaw.patterns ?? modelsRaw.allow ?? modelsRaw.ids ?? [];
  else rawPatterns = r.modelPatterns ?? [];
  // 模型匹配不区分大小写：统一存小写，便于精确查表与 "*" 通配。
  const patterns = dedupe(toList(rawPatterns).map((p) => p.toLowerCase()));

  const sessionsRaw = isObj(r.sessions) ? r.sessions.exclude : undefined;
  const excludeSessions = dedupe(
    toList(r.excludeSessions ?? r.excludedSessions ?? sessionsRaw).map((x) => x.toLowerCase())
  );

  const lr = isObj(r.layers) ? r.layers : {};
  const layer = (v) => v !== false;
  const layers = Object.freeze({
    main: layer(lr.main),
    boost: layer(lr.boost),
    protocol: layer(lr.protocol),
  });

  return {
    presets: Object.freeze({ mode, list: Object.freeze(list) }),
    models: Object.freeze({ patterns: Object.freeze(patterns) }),
    excludeSessions: Object.freeze(excludeSessions),
    layers,
  };
}

/**
 * matchModel(pattern, modelId)：大小写不敏感的 '*' 通配（* 匹配任意 0+ 字符）。
 * 空 pattern 不匹配；"*" 匹配任何 modelId。
 */
export function matchModel(pattern, modelId) {
  const pat = trimStr(pattern).toLowerCase();
  const id = trimStr(modelId).toLowerCase();
  if (!pat) return false;
  if (pat === "*") return true;
  const rx = "^" + pat.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$";
  return new RegExp(rx, "i").test(id);
}

/** preset 是否被允许（scope 可为未归一化输入）。allow 模式下未列名/空 id 不允许；exclude 模式下列名不允许，空 id 保守不允许。 */
export function presetAllowed(scope, presetId) {
  const s = normalizeScope(scope);
  const id = trimStr(presetId).toLowerCase();
  if (s.presets.mode === "all") return true;
  if (!id) return false;
  const listed = s.presets.list.includes(id);
  if (s.presets.mode === "allow") return listed;
  if (s.presets.mode === "exclude") return !listed;
  return false;
}

/**
 * scopeDecision(scope, {presetId, modelId, sessionId}={}) -> {inject, main, boost, protocol, reason}
 * 优先级：excludeSessions 最高；其次 presets；再 models；layers 的 main 乘到 inject，
 * boost/protocol 只如实报告层开关。任何未知/空值在不放行的模式下都返回 inject=false（放行原生）。
 */
export function scopeDecision(scope, info = {}) {
  const s = normalizeScope(scope);
  const { presetId, modelId, sessionId } = isObj(info) ? info : {};
  const layers = s.layers;
  const out = (ok, reason) => ({
    inject: Boolean(ok) && layers.main === true,
    main: layers.main === true,
    boost: layers.boost === true,
    protocol: layers.protocol === true,
    reason,
  });

  // 1) 会话排除：命中即不注入（大小写不敏感，精确匹配）。
  const sid = trimStr(sessionId).toLowerCase();
  if (sid && s.excludeSessions.includes(sid)) return out(false, "session-excluded");

  // 2) 预设模式。
  const pid = trimStr(presetId).toLowerCase();
  const pmode = s.presets.mode;
  if (pmode === "allow") {
    if (!pid) return out(false, "preset-empty-not-allowed");
    if (!s.presets.list.includes(pid)) return out(false, "preset-not-in-allowlist");
  } else if (pmode === "exclude") {
    if (!pid) return out(false, "preset-unknown");
    if (s.presets.list.includes(pid)) return out(false, "preset-excluded");
  } else if (pmode !== "all") {
    return out(false, "preset-mode-invalid");
  }

  // 3) 模型模式：patterns 非空 → modelId 必须命中至少一个；未知 modelId 不注入；"*" 通配所有。
  if (s.models.patterns.length > 0) {
    const mid = trimStr(modelId);
    if (s.models.patterns.includes("*")) {
      // 通配所有（含未知）。
    } else if (!mid) {
      return out(false, "model-unknown");
    } else if (!s.models.patterns.some((p) => matchModel(p, mid))) {
      return out(false, "model-not-matched");
    }
  }

  // 4) 层：main 关闭 => inject=false；boost/protocol 只如实报告，不改变 inject。
  if (!layers.main) return out(false, "layer-main-disabled");
  return out(true, "allowed");
}

/** 范围配置的根目录：优先显式 home，其次 DSH_HOME/DSH_BASE，最后 os.homedir()。 */
function resolveHome(home) {
  const h = trimStr(home);
  return h || trimStr(process.env.DSH_HOME) || trimStr(process.env.DSH_BASE) || os.homedir();
}

export function scopePath(home) {
  return path.join(resolveHome(home), "dsh-purge", SCOPE_FILE);
}

/** 读取范围配置；文件缺失/损坏/不可读 => 默认（全部放行）。 */
export function loadScope(home) {
  try {
    const p = scopePath(home);
    let txt;
    try {
      txt = fs.readFileSync(p, "utf8");
    } catch {
      return normalizeScope({});
    }
    let raw;
    try {
      raw = JSON.parse(txt);
    } catch {
      return normalizeScope({});
    }
    if (!isObj(raw)) return normalizeScope({});
    return normalizeScope(raw);
  } catch {
    return normalizeScope({});
  }
}

/** 近似原子写入：同目录临时文件 + rename；rename 失败时清理临时文件并回退为直接写。返回写入后的归一化配置。 */
export function saveScope(home, scope) {
  let normalized;
  try { normalized = normalizeScope(scope); } catch { normalized = normalizeScope({}); }
  const p = scopePath(home);
  const dir = path.dirname(p);
  fs.mkdirSync(dir, { recursive: true });
  const data = JSON.stringify({
    version: 1,
    presets: normalized.presets,
    models: normalized.models,
    excludeSessions: normalized.excludeSessions,
    layers: normalized.layers,
  }, null, 2) + "\n";
  const tmp = path.join(dir, "." + SCOPE_FILE + "." + process.pid + "." + Date.now().toString(36) + ".tmp");
  try {
    fs.writeFileSync(tmp, data, "utf8");
    fs.renameSync(tmp, p);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    fs.writeFileSync(p, data, "utf8");
  }
  return normalized;
}

export default { SCOPE_FILE, normalizeScope, matchModel, presetAllowed, scopeDecision, scopePath, loadScope, saveScope };
