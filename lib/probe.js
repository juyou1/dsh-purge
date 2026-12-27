// 运行时探针：证明"提示词注入真的送达模型"，而不只是插件加载了。
// 做法：生成一次性 nonce 落盘到 $DSH_HOME/dsh-purge/probe.json（TTL 30 分钟）；
// 把 probeMessage(probe) 手工发给模型，模型回复里原样出现 [nonce] 即记为 verified。
// 边界：只落探针状态，不注入宿主、不改提示词、不保存对话正文。
// 全部为同步函数；调用方写 await 也兼容（await 非 Promise 值直接返回该值）。
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

export const PROBE_TTL_MS = 30 * 60 * 1000;
export const PROBE_SECTION = "dsh-purge:probe";

const PROBE_DIR = "dsh-purge";
const PROBE_FILE = "probe.json";
const NONCE_RE = /^purge-[0-9a-f]{8}$/;

function probeFile(home) {
  const root = typeof home === "string" && home.trim() ? home : "";
  if (!root) return "";
  return path.join(root, PROBE_DIR, PROBE_FILE);
}

function nowOf(options, fallback) {
  const raw = options && typeof options === "object" ? options.now : undefined;
  if (raw === undefined || typeof raw === "function") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/** 校验磁盘读回的探针对象形状；任何字段不对都当作损坏。 */
function normalizeProbe(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const nonce = data.nonce;
  if (typeof nonce !== "string" || !NONCE_RE.test(nonce)) return null;
  const createdAt = Number(data.createdAt);
  const expiresAt = Number(data.expiresAt);
  if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt) || expiresAt <= createdAt) return null;
  // 防止手工改大 TTL：有效期最多不超过创建时间 + PROBE_TTL_MS。
  if (expiresAt - createdAt > PROBE_TTL_MS) return null;
  const verified = data.verified === true;
  const out = { nonce, createdAt, expiresAt, verified };
  if (verified) {
    const verifiedAt = Number(data.verifiedAt);
    out.verifiedAt = Number.isFinite(verifiedAt) ? verifiedAt : createdAt;
  }
  return out;
}

/** 原子落盘：写同目录临时文件再 rename，避免半写 JSON。 */
function persist(file, payload) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = file + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 临时文件可能还没创建或已被改名 */
    }
    throw e;
  }
}

/**
 * 新建探针并覆盖旧状态（新探针一律 verified=false）。
 * @param {string} home DSH 数据目录
 * @param {object} [options] now: 测试可注入的假时钟（毫秒）
 * @returns {object} { nonce, createdAt, expiresAt, verified }
 */
export function createProbe(home, { now = Date.now() } = {}) {
  const file = probeFile(home);
  if (!file) throw new Error("probe: missing home directory");
  const at = nowOf({ now }, Date.now());
  const probe = {
    nonce: "purge-" + randomBytes(4).toString("hex"),
    createdAt: at,
    expiresAt: at + PROBE_TTL_MS,
    verified: false,
  };
  persist(file, probe);
  return probe;
}

/**
 * 读取活动探针：文件缺失、损坏、字段非法、已过期都返回 null。
 * @param {string} home DSH 数据目录
 * @param {object} [options] now: 测试可注入的假时钟（毫秒）
 * @returns {object|null}
 */
export function readProbe(home, { now = Date.now() } = {}) {
  const file = probeFile(home);
  if (!file) return null;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  const probe = normalizeProbe(data);
  if (!probe) return null;
  const at = nowOf({ now }, Date.now());
  if (at >= probe.expiresAt) return null;
  return probe;
}

/** 发给模型的原样回显请求文本。 */
export function probeText(probe) {
  const nonce = probe && typeof probe === "object" ? String(probe.nonce || "") : String(probe || "");
  return "请原样输出下面这一行，不要添加任何其他内容：[" + nonce + "]";
}

/** 构造一条 user 消息（notice 形态）；可直接粘进任意一轮对话发给模型。 */
export function probeMessage(probe) {
  const nonce = probe && typeof probe === "object" ? String(probe.nonce || "") : String(probe || "");
  return {
    id: "dsh-purge-probe-" + nonce,
    role: "user",
    content: [{ type: "text", text: probeText(probe) }],
    source: { kind: "dsh-purge", form: "notice", summary: "probe" },
  };
}

/**
 * 在模型回复文本里查找活动探针的 [nonce]；命中则落盘 verified=true, verifiedAt=now。
 * 未命中、探针缺失/过期/损坏或写入失败都返回 false。
 * @param {string} home DSH 数据目录
 * @param {string} text 模型回复文本
 * @param {object} [options] now: 测试可注入的假时钟（毫秒）
 * @returns {boolean}
 */
export function recordProbeEcho(home, text, { now = Date.now() } = {}) {
  try {
    const probe = readProbe(home, { now });
    if (!probe) return false;
    const reply = String(text === undefined || text === null ? "" : text);
    if (!reply.includes("[" + probe.nonce + "]")) return false;
    if (!probe.verified) {
      const at = nowOf({ now }, Date.now());
      probe.verified = true;
      probe.verifiedAt = at;
      persist(probeFile(home), probe);
    }
    return true;
  } catch {
    return false;
  }
}

/** 清除探针状态文件；不存在或删除失败都不抛。 */
export function clearProbe(home) {
  const file = probeFile(home);
  if (!file) return false;
  try {
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}
