// 审计日志：只追加的 JSONL，记录插件可观测到的动作（apply / revert / session-created 等）。
// 边界：这里只记录"谁在什么时候做了什么、结果如何"的元数据，不记提示词正文或会话内容。
// 审计失败不能拖垮主流程：logAudit / readAudit 都不向调用方抛异常。
import fs from "node:fs";
import path from "node:path";

// 审计文件名与默认阈值（约 1 MiB）。
export const AUDIT_FILE = "audit.jsonl";
export const AUDIT_MAX_BYTES = 1024 * 1024;
// keep = 轮转后保留的总代数（含当前文件）：2 => 当前 audit.jsonl + 一份旧档 audit.jsonl.1；.2+ 删除。
export const AUDIT_KEEP = 2;

const AUDIT_DIR = "dsh-purge";
const MAX_STRING = 500;
const MAX_DEPTH = 8;
// 命中即丢弃整条键值：不记 token/secret/password/cookie/authorization/apikey 类字段。
const SENSITIVE_KEY = /token|secret|password|cookie|authorization|apikey|api_key/i;

/**
 * 只有"完全没提供 home"（未传 / null / 空串）才回退 process.env.DSH_HOME。
 * 显式传入任何其他值（非字符串、空白串）都视为无效并返回空串，绝不回退到环境里的真实 DSH_HOME。
 */
function resolveHome(home) {
  if (home === undefined || home === null || home === "") {
    return String(process.env.DSH_HOME || "").trim();
  }
  if (typeof home !== "string") return "";
  return home.trim() ? home : "";
}

function auditFile(home) {
  return path.join(home, AUDIT_DIR, AUDIT_FILE);
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * 递归脱敏：丢弃敏感键、函数、undefined、symbol；超长字符串截断到 500 字符；
 * 处理循环引用与过深层级，保证结果可被 JSON.stringify 序列化。
 */
function sanitizeValue(value, seen, depth) {
  if (value === null) return null;
  const type = typeof value;
  if (type === "string") return value.length > MAX_STRING ? value.slice(0, MAX_STRING) : value;
  if (type === "number") return Number.isFinite(value) ? value : null;
  if (type === "boolean") return value;
  if (type === "bigint") {
    const text = value.toString();
    return text.length > MAX_STRING ? text.slice(0, MAX_STRING) : text;
  }
  if (type === undefined || type === "function" || type === "symbol") return undefined;
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (seen.has(value)) return "[circular]";
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? value.toISOString() : null;
  }
  if (value instanceof Error) {
    return sanitizeValue({ name: value.name, message: value.message }, seen, depth + 1);
  }
  if (type !== "object") return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = [];
      for (const item of value) {
        const next = sanitizeValue(item, seen, depth + 1);
        if (next !== undefined) out.push(next);
      }
      return out;
    }
    const out = {};
    for (const key of Object.keys(value)) {
      let raw;
      try {
        raw = value[key];
      } catch {
        continue;
      }
      if (raw === undefined || typeof raw === "function" || typeof raw === "symbol") continue;
      if (SENSITIVE_KEY.test(key)) continue;
      const next = sanitizeValue(raw, seen, depth + 1);
      if (next !== undefined) out[key] = next;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** 对附加数据做脱敏；非对象（null / 数组 / 字符串等）返回空对象。 */
function sanitizeData(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  const seen = new WeakSet();
  return sanitizeValue(data, seen, 0) || {};
}

function unlinkQuiet(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    /* ENOENT 或删除失败：交给后续步骤决定是否失败 */
  }
}

/**
 * 文件达到阈值时轮转：当前文件 -> .1，旧档依次后移；只保留 keep-1 份旧档。
 * 默认 keep=2：覆盖式写入 .1，并清掉 .2、.3...（与文档"保留 1 份旧文件"一致）。
 */
function rotateIfNeeded(file, maxBytes, keep) {
  let size = 0;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return;
    size = st.size;
  } catch (e) {
    if (e && e.code === "ENOENT") return;
    throw e;
  }
  if (size < maxBytes) return;
  const archives = Math.max(1, keep - 1);
  // 超出保留代数的旧档（默认 keep=2 时的 .2、.3...）直接删除。
  for (let i = archives + 1; i <= MAX_ARCHIVE_INDEX; i += 1) unlinkQuiet(auditFileIndex(file, i));
  // 保留代数内从最老一份往前挪，避免覆盖尚未后移的旧档。
  for (let i = archives; i >= 2; i -= 1) {
    const from = auditFileIndex(file, i - 1);
    const to = auditFileIndex(file, i);
    unlinkQuiet(to);
    try {
      fs.renameSync(from, to);
    } catch (e) {
      if (!e || e.code !== "ENOENT") throw e;
    }
  }
  // 当前文件改名为 .1（覆盖已有 .1），随后由 append 新建当前文件。
  const first = auditFileIndex(file, 1);
  unlinkQuiet(first);
  fs.renameSync(file, first);
}

function auditFileIndex(file, index) {
  return index <= 1 ? file + ".1" : file + "." + index;
}

// 只清理有限的已知档位（audit.jsonl.1 ... .64），不扫描或删除目录里的其他文件。
const MAX_ARCHIVE_INDEX = 64;

/**
 * 追加一条审计记录：{ at: ISO, event, ...sanitized data }。
 * @param {string} event 事件名，如 apply / session-created
 * @param {object} [data] 附加字段（写入前脱敏）
 * @param {string} [home] DSH 数据目录；缺省回退 process.env.DSH_HOME
 * @param {object} [options] 仅供测试注入阈值 maxBytes 与总保留代数 keep
 * @returns {boolean} 是否写入成功；任何错误都吞掉并返回 false
 */
export function logAudit(event, data = {}, home, options = {}) {
  try {
    const root = resolveHome(home);
    if (!root) return false;
    const opts = options && typeof options === "object" ? options : {};
    const maxBytes = positiveInt(opts.maxBytes, AUDIT_MAX_BYTES);
    const keep = Math.max(2, positiveInt(opts.keep, AUDIT_KEEP));
    const file = auditFile(root);
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    rotateIfNeeded(file, maxBytes, keep);
    const eventText = String(event === undefined || event === null ? "" : event);
    const extra = sanitizeData(data);
    // at / event 是日志自身的可信字段，不允许被附加数据覆盖。
    delete extra.at;
    delete extra.event;
    const row = {
      at: new Date().toISOString(),
      event: eventText.length > MAX_STRING ? eventText.slice(0, MAX_STRING) : eventText,
      ...extra,
    };
    const line = JSON.stringify(row);
    fs.appendFileSync(file, line + "\n", { encoding: "utf8", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function parseAuditFile(file) {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const rows = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      // 只接受对象行；半行、非 JSON、被截断的写入一律跳过。
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) rows.push(parsed);
    } catch {
      /* 损坏行忽略 */
    }
  }
  return rows;
}

/**
 * 读取最近 limit 条审计记录，最新在前。
 * 先读 audit.jsonl；不够再依次读 audit.jsonl.1、audit.jsonl.2...（只读已知档位，不递归目录）。
 * 文件缺失、不可读或行损坏都不抛异常。
 * @param {object} [options] limit 条数上限、home 数据目录、keep 读取的总代数（含当前文件）
 * @returns {object[]}
 */
export function readAudit({ limit = 50, home, keep = AUDIT_KEEP } = {}) {
  try {
    const root = resolveHome(home);
    if (!root) return [];
    const file = auditFile(root);
    const n = positiveInt(limit, 50);
    const archives = Math.max(0, positiveInt(keep, AUDIT_KEEP) - 1);
    const rows = [];
    for (let gen = 0; gen <= archives && rows.length < n; gen += 1) {
      const fp = gen === 0 ? file : auditFileIndex(file, gen);
      const chunk = parseAuditFile(fp);
      // 同一代内越靠后的行越新；倒序追加即可保持整体新 -> 旧。
      for (let i = chunk.length - 1; i >= 0 && rows.length < n; i -= 1) rows.push(chunk[i]);
    }
    return rows;
  } catch {
    return [];
  }
}
