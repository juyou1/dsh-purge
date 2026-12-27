// 上下文压缩守卫（默认关闭）。
// 设计思路参考 dsh-purge Community（MIT）的压缩守卫文档，这里是独立编写的精简实现：
//  - 默认模式 off：不写文件、不计数、不参与任何压缩流程。
//  - 只记录匿名的失败类别计数与时间戳，绝不保存会话正文、错误原文或原始 session id。
//  - 守卫本身不调用模型、不拦截或重发流、不替代宿主的摘要流程；observe / auto 都只是
//    「允许记录匿名计数」的档位，auto 额外提供一个纯函数 extractHandoff 供调用方自行决定
//    是否把本地摘录交给宿主，守卫不会主动提交任何内容。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 允许的档位；off = 关闭（默认），observe = 仅记录匿名计数，auto = 记录 + 允许调用方使用本地摘录。 */
export const GUARD_MODES = Object.freeze(["off", "observe", "auto"]);
export const GUARD_DEFAULT_MODE = "off";
export const GUARD_FILE = "compaction-guard.json";
export const GUARD_STATE_VERSION = 1;

/** 失败类别（也用于描述摘要成功后人工归档的探测信息等，不参与自动判定）。 */
export const GUARD_CLASSES = Object.freeze([
  "content_filter",
  "context_window",
  "max_tokens",
  "rate_limit",
  "aborted",
  "unknown",
]);

/** 单个类别计数上限，防止长期运行或异常输入把计数撑爆。 */
export const GUARD_COUNT_CAP = 1_000_000_000;
/** 状态文件最多保留的匿名记录条数。 */
export const GUARD_MAX_RECORDS = 64;
/** 状态文件大小上限：超过视为损坏，不读取（正常文件不到 8KB）。 */
const STATE_MAX_BYTES = 256 * 1024;
const AT_MAX_LEN = 40;

/** 截断标记：任何被裁剪的片段都以它结尾，便于上游判断摘录不完整。 */
export const HANDOFF_TRUNCATION_MARK = "[…截断]";

const CLASS_MATCHERS = Object.freeze([
  ["content_filter", /finish_reason:\s*content_filter|content_filter/i],
  ["context_window", /CONTEXT_WINDOW_EXCEEDED|context length|超过上下文|上下文窗口/],
  ["max_tokens", /MAX_TOKENS|max tokens|输出上限/],
  ["rate_limit", /rate.?limit|429/i],
  ["aborted", /abort|cancel|取消/i],
]);

/** 把任意输入归一化为合法档位；缺失、无效、旧布尔值一律回落为 off（永不误开启）。 */
export function normalizeGuardMode(value) {
  return typeof value === "string" && GUARD_MODES.includes(value) ? value : GUARD_DEFAULT_MODE;
}

/** 从任意值里只提取文本，不保留对象引用。 */
function textOf(value) {
  if (typeof value === "string") return value;
  if (value instanceof Error) return `${value.name || ""} ${value.message || ""}`;
  if (value && typeof value === "object") {
    const parts = [];
    for (const key of ["code", "name", "message", "reason", "type", "status", "failure"]) {
      const v = value[key];
      if (typeof v === "string" || typeof v === "number") parts.push(String(v));
      else if (v && typeof v === "object" && typeof v.message === "string") parts.push(v.message);
      else if (v && typeof v === "object" && typeof v.code === "string") parts.push(v.code);
    }
    return parts.join(" ");
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

/**
 * 把摘要失败的错误/文本归类为固定的字符串标签（不会抛异常）。
 * 优先级：内容过滤 → 上下文窗口 → 输出上限 → 限流 → 主动取消 → unknown。
 * @param {unknown} errOrText 错误对象（可带 cause 链）或错误文本
 * @returns {"content_filter"|"context_window"|"max_tokens"|"rate_limit"|"aborted"|"unknown"}
 */
export function classifyCompactionError(errOrText) {
  let text = "";
  try {
    const seen = new Set();
    const pieces = [];
    let current = errOrText;
    for (let depth = 0; depth < 6 && current != null; depth += 1) {
      if (typeof current !== "object") {
        pieces.push(textOf(current));
        break;
      }
      if (seen.has(current)) break;
      seen.add(current);
      pieces.push(textOf(current));
      current = current.cause;
    }
    text = pieces.join(" ");
  } catch {
    return "unknown";
  }
  for (const [label, pattern] of CLASS_MATCHERS) {
    if (pattern.test(text)) return label;
  }
  return "unknown";
}

/** 从事件载荷中取分类：优先看 error / reason / failure，字段缺失时退回未知。 */
function classifyPayload(payload) {
  if (typeof payload === "string") return classifyCompactionError(payload);
  if (!payload || typeof payload !== "object") return "unknown";
  for (const key of ["error", "reason", "failure"]) {
    const cls = classifyCompactionError(payload[key]);
    if (cls !== "unknown") return cls;
  }
  return classifyCompactionError(payload);
}

function emptyCounts() {
  const counts = {};
  for (const cls of GUARD_CLASSES) counts[cls] = 0;
  return counts;
}

function safeCount(value) {
  const n = typeof value === "number" ? value : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? Math.min(n, GUARD_COUNT_CAP) : 0;
}

function safeAt(value) {
  return typeof value === "string" && value.length > 0 && value.length <= AT_MAX_LEN ? value : "";
}

/** 新建一份空白状态（不碰磁盘）。 */
function freshState(mode) {
  return { version: GUARD_STATE_VERSION, mode: normalizeGuardMode(mode), counts: emptyCounts(), lastAt: null, records: [] };
}

/**
 * 白名单清洗：只挑出允许的字段，任何多余字段（哪怕被手工塞进正文）都不会被读回或写回。
 * 版本不符或结构损坏时返回 null，由调用方回退到空白状态。
 */
function sanitizeState(raw, maxRecords) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.version !== GUARD_STATE_VERSION) return null;
  const state = freshState(raw.mode);
  state.mode = safeAt(raw.mode) ? normalizeGuardMode(raw.mode) : GUARD_DEFAULT_MODE;
  if (raw.counts && typeof raw.counts === "object" && !Array.isArray(raw.counts)) {
    for (const cls of GUARD_CLASSES) state.counts[cls] = safeCount(raw.counts[cls]);
  }
  state.lastAt = safeAt(raw.lastAt) || null;
  if (Array.isArray(raw.records)) {
    const records = [];
    for (const item of raw.records) {
      if (!item || typeof item !== "object") continue;
      const at = safeAt(item.at);
      if (!at || !GUARD_CLASSES.includes(item.class)) continue;
      records.push({ at, class: item.class });
    }
    state.records = records.slice(-maxRecords);
  }
  return state;
}

function cloneState(state) {
  return {
    version: state.version,
    mode: state.mode,
    counts: { ...state.counts },
    lastAt: state.lastAt,
    records: state.records.map((r) => ({ at: r.at, class: r.class })),
  };
}

function resolveHome(home) {
  try {
    const value = typeof home === "function" ? home() : home;
    return typeof value === "string" && value.trim() ? value : "";
  } catch {
    return "";
  }
}

function isSymlink(file) {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

/** 原子写：先写同目录临时文件再改名，避免半截 JSON；失败时清理临时文件。 */
function writeStateFile(file, state) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, payload, { encoding: "utf8", flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* 清理失败不影响结果 */
    }
    throw error;
  }
}

function readStateFile(file, maxRecords) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return null; // 不存在或不可访问：调用方当作首次运行
  }
  if (!stat.isFile() || stat.size > STATE_MAX_BYTES) return null;
  try {
    return sanitizeState(JSON.parse(fs.readFileSync(file, "utf8")), maxRecords);
  } catch {
    return null; // 损坏 / 半截 / 非法 JSON 一律容错
  }
}

/**
 * 创建绑定到某个 DSH home 的守卫实例。
 * mode 省略时按默认 'off' 处理；显式传入 observe / auto 才会记录匿名计数。
 * @param {{home?: string|(()=>string), mode?: string, now?: ()=>number|Date, maxRecords?: number}} [options]
 */
export function createCompactionGuard(options = {}) {
  const homeOpt = options.home;
  const nowOpt = typeof options.now === "function" ? options.now : () => Date.now();
  const maxRecords =
    Number.isSafeInteger(options.maxRecords) && options.maxRecords > 0
      ? Math.min(options.maxRecords, 1024)
      : GUARD_MAX_RECORDS;

  const home = resolveHome(homeOpt);
  const file = home ? path.join(home, "dsh-purge", GUARD_FILE) : "";

  let state = freshState(GUARD_DEFAULT_MODE);
  // 档位以显式传入为准（缺省 off），持久化文件里的旧档位不会让守卫在未授权时自行启用；
  // 已保存的匿名计数与时间线则继续沿用，切回非 off 档位时不会丢失历史。
  state.mode = normalizeGuardMode(options.mode);
  if (file) {
    const persisted = readStateFile(file, maxRecords);
    if (persisted) {
      state.counts = persisted.counts;
      state.lastAt = persisted.lastAt;
      state.records = persisted.records;
    }
  }

  let sharedEngine = null;

  function mode() {
    return state.mode;
  }

  function timestamp() {
    try {
      const value = nowOpt();
      const date = value instanceof Date ? value : new Date(value);
      if (!Number.isNaN(date.getTime())) return date.toISOString();
    } catch {
      /* 时钟异常时退回系统时间 */
    }
    return new Date().toISOString();
  }

  /** 持久化当前状态；home 无效或磁盘不可写时静默跳过（守卫只做尽力而为的记录）。 */
  function persist() {
    if (!file || isSymlink(file)) return false;
    try {
      writeStateFile(file, state);
      return true;
    } catch {
      return false;
    }
  }

  /** 切换档位（归一化后保存）。切到 off 不会清除已有计数，只是不再新增。 */
  function setMode(next) {
    const normalized = normalizeGuardMode(next);
    if (normalized !== state.mode) {
      state.mode = normalized;
      persist();
    }
    return state.mode;
  }

  /**
   * 记录一次摘要失败：只累加匿名类别计数与时间戳。
   * off 模式直接返回 false，不读写磁盘；返回 true 表示已记录（哪怕落盘失败也保留内存计数）。
   */
  function onSummaryError(payload) {
    try {
      if (state.mode === "off") return false;
      const cls = classifyPayload(payload);
      const at = timestamp();
      state.counts[cls] = Math.min(safeCount(state.counts[cls]) + 1, GUARD_COUNT_CAP);
      state.lastAt = at;
      state.records.push({ at, class: cls });
      if (state.records.length > maxRecords) state.records = state.records.slice(-maxRecords);
      persist();
      return true;
    } catch {
      return false;
    }
  }

  /** 只读快照（脱敏后的纯数据副本）。 */
  function snapshot() {
    return cloneState(state);
  }

  /** 给 CLI / 调试用的只读摘要；不含任何会话内容。 */
  function status() {
    const counts = { ...state.counts };
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    return {
      enabled: state.mode !== "off",
      mode: state.mode,
      version: GUARD_STATE_VERSION,
      file,
      counts,
      total,
      lastAt: state.lastAt,
      records: state.records.length,
      maxRecords,
      sharedEngine: Boolean(sharedEngine),
    };
  }

  /** 宿主通过 ctx.inject('compaction', ...) 共享引擎时只保存引用，不调用任何引擎方法。 */
  function setSharedEngine(engine) {
    sharedEngine = engine || null;
  }

  return { mode, setMode, onSummaryError, snapshot, status, setSharedEngine };
}

// ───────────────────────────── 本地交接摘录（纯函数） ─────────────────────────────

const HANDOFF_MARK = ` ${HANDOFF_TRUNCATION_MARK}`;
const HANDOFF_ENTRY_CAP = 480;
const HANDOFF_SECTION_MIN_KEEP = 1;
const HANDOFF_SECTIONS = Object.freeze([
  { key: "head", title: "开头", max: 1 },
  { key: "checkpoints", title: "检查点", max: 16 },
  { key: "userRequests", title: "用户要求", max: 24 },
  { key: "assistantTexts", title: "助手正文", max: 24 },
]);
/** 超出总长度时按此顺序从最旧的条目开始丢弃（开头始终保留）。 */
const HANDOFF_DROP_ORDER = Object.freeze(["checkpoints", "assistantTexts", "userRequests"]);

function codePoints(text) {
  return Array.from(text);
}

/** 裁剪到 limit 个码点（不劈开代理对）；发生裁剪时追加可见标记。 */
function clipText(text, limit) {
  const chars = codePoints(text);
  if (chars.length <= limit) return text;
  const markLen = codePoints(HANDOFF_MARK).length;
  if (limit <= markLen) return chars.slice(0, Math.max(0, limit)).join("");
  return chars.slice(0, limit - markLen).join("").trimEnd() + HANDOFF_MARK;
}

/** 块内规范化：统一换行、去掉控制字符、压缩空白，不改变语义顺序。 */
function normalizeBlock(text) {
  return String(text)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function collectSection(raw, key) {
  const value = raw[key];
  if (key === "head") {
    if (typeof value === "string") return [value];
    if (Array.isArray(value)) return value.filter((item) => typeof item === "string");
    return [];
  }
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item === "string") out.push(item);
    else if (item && typeof item === "object" && typeof item.text === "string") out.push(item.text);
  }
  return out;
}

function renderSections(sections) {
  const blocks = [];
  for (const section of HANDOFF_SECTIONS) {
    const items = sections[section.key];
    if (!items || !items.length) continue;
    if (section.key === "head") {
      blocks.push(`[${section.title}]\n${items[0]}`);
    } else {
      blocks.push(`[${section.title}]\n${items.map((item) => `- ${item}`).join("\n")}`);
    }
  }
  return blocks.join("\n\n");
}

/**
 * 从普通文本字段构造紧凑、确定性的本地交接摘录（不调用模型、不联网、不读宿主状态）。
 *
 * @param {{head?: string|string[], userRequests?: Array<string|{text:string}>, assistantTexts?: Array<string|{text:string}>, checkpoints?: Array<string|{text:string}>}} texts
 * @param {{maxChars?: number}} [options] 结果总长度上限（UTF-16 码元），默认 4000
 * @returns {string} 空输入或 maxChars<=0 时返回空字符串
 *
 * 规则：
 *  - 丢弃空串/纯空白，块内规范化后按小节去重；
 *  - 每节只保留最近的若干条，单条超过 480 码点即裁剪并标 […截断]；
 *  - 小节顺序固定：开头 → 检查点 → 用户要求 → 助手正文；
 *  - 总长超过 maxChars 时，从最旧的条目开始轮转丢弃，仍超出则对整体硬裁剪并标 […截断]；
 *  - 同一输入在任何机器上得到同一输出。
 */
export function extractHandoff(texts, options = {}) {
  const raw = texts && typeof texts === "object" ? texts : {};
  let maxChars = Number(options && options.maxChars);
  if (!Number.isFinite(maxChars)) maxChars = 4000;
  maxChars = Math.max(0, Math.floor(maxChars));
  if (maxChars === 0) return "";

  const sections = {};
  for (const section of HANDOFF_SECTIONS) {
    const seen = new Set();
    const picked = [];
    for (const candidate of collectSection(raw, section.key)) {
      if (typeof candidate !== "string") continue;
      const normalized = normalizeBlock(candidate);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      picked.push(normalized);
    }
    // 只留最近的 max 条，再逐条裁剪。
    sections[section.key] = picked.slice(-section.max).map((item) => clipText(item, HANDOFF_ENTRY_CAP));
  }

  let output = renderSections(sections);
  while (output.length > maxChars) {
    let dropped = false;
    for (const key of HANDOFF_DROP_ORDER) {
      if (output.length <= maxChars) break;
      if (sections[key].length > HANDOFF_SECTION_MIN_KEEP) {
        sections[key].shift(); // 丢掉该节最旧的一条
        dropped = true;
        output = renderSections(sections);
      }
    }
    if (!dropped) break;
  }
  if (output.length > maxChars) output = clipText(output, maxChars);
  return output;
}

// ───────────────────────────── 宿主挂钩（被动、失败不影响宿主） ─────────────────────────────

/**
 * 把守卫挂到宿主上下文上：
 *  - ctx.on('compaction/summary-error', handler) 作为旁路观察者：先记录，再原样调用 next() 且只调用一次，
 *    绝不改写载荷、不吞掉 next 的返回值或异常；guard.mode() 为 off 或 isEnabled(payload) 为假时不记录。
 *  - ctx.inject('compaction', host => ...) 只接管共享引擎引用（host.compaction ?? host），不调用引擎方法；
 *    返回的清理函数会在作用域销毁时把引用清空。
 * @param {object} ctx 宿主上下文（可以为空/缺方法，全部安全跳过）
 * @param {{guard: ReturnType<typeof createCompactionGuard>, isEnabled?: (payload:unknown)=>unknown}} [options]
 * @returns {{dispose: () => void}}
 */
export function installCompactionGuard(ctx, { guard, isEnabled = () => true } = {}) {
  const disposers = [];
  let disposed = false;

  if (guard && typeof guard === "object") {
    try {
      if (ctx && typeof ctx.on === "function") {
        const off = ctx.on("compaction/summary-error", (payload, next) => {
          try {
            if (guard.mode() !== "off" && isEnabled(payload)) guard.onSummaryError(payload);
          } catch {
            /* 观察者自身出错不得影响宿主的压缩流程 */
          }
          return typeof next === "function" ? next() : false;
        });
        if (typeof off === "function") disposers.push(off);
        else if (off && typeof off.dispose === "function") disposers.push(() => off.dispose());
      }
    } catch {
      /* ctx.on 不可用或注册失败：保持原生行为 */
    }

    try {
      if (ctx && typeof ctx.inject === "function") {
        const scope = ctx.inject("compaction", (host) => {
          try {
            if (typeof guard.setSharedEngine === "function") guard.setSharedEngine(host?.compaction ?? host ?? null);
          } catch {
            /* 忽略 */
          }
          return () => {
            try {
              if (typeof guard.setSharedEngine === "function") guard.setSharedEngine(null);
            } catch {
              /* 忽略 */
            }
          };
        });
        if (typeof scope === "function") disposers.push(scope);
        else if (scope && typeof scope.dispose === "function") disposers.push(() => scope.dispose());
      }
    } catch {
      /* ctx.inject 不可用或宿主拒绝：保持原生行为 */
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    while (disposers.length) {
      const fn = disposers.pop();
      try {
        fn();
      } catch {
        /* 清理失败不影响退出 */
      }
    }
    try {
      if (guard && typeof guard.setSharedEngine === "function") guard.setSharedEngine(null);
    } catch {
      /* 忽略 */
    }
  }

  return { dispose };
}
