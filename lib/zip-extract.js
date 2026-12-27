import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const HIDDEN = {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "ignore"],
  windowsHide: true,
  timeout: 60000,
};

/** zip 炸弹防护默认值：条目数上限与解压后总字节数上限（512 MiB）。 */
export const DEFAULT_ZIP_MAX_ENTRIES = 20000;
export const DEFAULT_ZIP_MAX_BYTES = 512 * 1024 * 1024;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** 各平台解压顺序。node 不调用外部命令，macOS / Linux / Windows 都能用。 */
export function unzipTools(platform = process.platform) {
  // Windows：优先纯 Node 解压（UTF-8 条目名正确），外部 tar/powershell 仅作兜底。
  // bsdtar 3.3 在非 UTF-8 控制台会把 CJK 文件名按 ANSI 解码，导致与非 ASCII 清单不一致。
  if (platform === "win32") return ["node", "tar", "powershell"];
  return ["tar", "unzip", "python3", "bsdtar", "node"];
}

function invalidZipPath() {
  return new Error("Invalid zip path");
}

/**
 * 校验并归一化 zip 条目名（POSIX 相对路径，分隔符统一为 '/'）。
 *
 * 返回：
 *  - 普通文件条目：归一化后的相对路径，例如 "dsh-purge-master/lib/core.js"；
 *  - 空名称或纯目录条目（以 '/' 或 '\' 结尾，如 "dsh-purge-master/"）：空字符串，调用方跳过；
 *  - 任何可能逃逸目标目录或 Windows 解释为特殊路径的条目：抛错（不静默改写）。
 *
 * 拒绝规则：
 *  - 绝对路径与 UNC 路径（开头 '/' 或 Windows 反斜杠转换后的 '//'）；
 *  - 盘符与 NTFS 备用数据流（任何位置出现 ':'）；
 *  - NUL 与其他 ASCII 控制字符；
 *  - 空段（连续斜杠）、"."、".."、以 '.' 或空格结尾的段（Windows 会静默去掉尾部点/空格）；
 *  - Windows 保留设备名（CON / PRN / AUX / NUL / COM1-9 / LPT1-9）作为任意一段，
 *    忽略大小写、扩展名与尾部点/空格，例如 "aux.txt"、"NUL .log"、"dir/COM1"。
 *
 * 目录条目同样要经过完整校验，只是校验通过后返回空字符串（跳过创建目录）。
 * @param {unknown} name 原始条目名
 * @returns {string}
 */
export function safeZipName(name) {
  const raw = String(name || "").replace(/\\/g, "/");
  if (!raw) return "";
  if (CONTROL_CHARS.test(raw)) throw invalidZipPath();
  if (raw.startsWith("/")) throw invalidZipPath();
  if (/^[A-Za-z]:/.test(raw)) throw invalidZipPath();

  // 纯目录条目：允许零个或多个尾部斜杠（"dir/"、"dir///"），也统一按目录处理。
  const rel = raw.replace(/\/+$/, "");
  const isDirectory = raw.endsWith("/");
  if (!rel) throw invalidZipPath();

  const parts = rel.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") throw invalidZipPath();
    if (CONTROL_CHARS.test(part) || part.includes(":")) throw invalidZipPath();
    if (part.endsWith(".") || part.endsWith(" ")) throw invalidZipPath();
    // 忽略尾部的点/空格后再取第一个点之前的主干，识别 Windows 设备名。
    const stem = part.replace(/[. ]+$/g, "").split(".")[0].replace(/ +$/g, "");
    if (WINDOWS_DEVICE_NAME.test(stem)) throw invalidZipPath();
  }
  return isDirectory ? "" : parts.join("/");
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  throw new Error("Not a zip file");
}

function readZipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error("Not a zip file");
  const eocd = findEocd(buf);
  const total = buf.readUInt16LE(eocd + 10);
  let cursor = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < total; n += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Corrupt zip central directory");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLen > buf.length) throw new Error("Corrupt zip central directory");
    const name = buf.toString("utf8", cursor + 46, cursor + 46 + nameLen);
    entries.push({ name, method, compSize, uncompSize, localOffset });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export function listZipEntries(buf) {
  return readZipEntries(buf).map((entry) => entry.name.replace(/\\/g, "/"));
}

export function listZipFile(zipPath) {
  return listZipEntries(fs.readFileSync(zipPath));
}

function localDataOffset(buf, localOffset) {
  if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
    throw new Error("Corrupt zip local header");
  }
  const nameLen = buf.readUInt16LE(localOffset + 26);
  const extraLen = buf.readUInt16LE(localOffset + 28);
  return localOffset + 30 + nameLen + extraLen;
}

/** 读取可选上限；未提供或非法时退回默认值。允许 0（表示不允许任何字节/条目）。 */
function limitOf(value, fallback) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/**
 * 解压前预检（只读中央目录，不写盘）：
 *  - 条目总数（含目录条目）不超过 maxEntries；
 *  - 每个条目名都通过 safeZipName（目录条目返回 "" 被跳过）；
 *  - zip64 哨兵与不支持的压缩方式直接拒绝；
 *  - 中央目录声明的解压后大小总和不超过 maxBytes。
 * 返回待写盘的 [{ entry, rel }]，任何危险条目都会在创建文件前抛错。
 */
function planExtraction(buf, { maxEntries, maxBytes }) {
  const entries = readZipEntries(buf);
  if (entries.length > maxEntries) {
    throw new Error(`zip has too many entries (${entries.length} > ${maxEntries})`);
  }
  const plan = [];
  let declaredTotal = 0;
  for (const entry of entries) {
    const rel = safeZipName(entry.name);
    if (!rel) continue; // 纯目录条目或空名称：跳过
    if (
      entry.compSize === 0xffffffff ||
      entry.uncompSize === 0xffffffff ||
      entry.localOffset === 0xffffffff
    ) {
      throw new Error("zip64 is not supported");
    }
    if (entry.method !== 0 && entry.method !== 8) {
      throw new Error(`Unsupported zip compression method ${entry.method}`);
    }
    declaredTotal += entry.uncompSize;
    if (declaredTotal > maxBytes) {
      throw new Error(`zip uncompressed size exceeds limit of ${maxBytes} bytes`);
    }
    plan.push({ entry, rel });
  }
  return plan;
}

/**
 * 用 Node 自身解压 zip 缓冲到 dest（不调用外部命令）。
 *
 * 安全保证：
 *  - 所有条目名先经过 safeZipName，且每个最终路径都必须位于 dest 之内（双保险）；
 *  - 目录条目跳过；声明大小基于中央目录预检，实际解压再用 zlib maxOutputLength 限制单条输出，
 *    并累计实际写出字节数，伪造声明大小或压缩比极高的 zip 炸弹会在写盘前/写盘中被拒绝；
 *  - 实际解压大小必须与中央目录记录一致。
 *
 * @param {Buffer} buf zip 文件内容
 * @param {string} dest 目标目录（不存在会创建）
 * @param {{maxBytes?: number, maxEntries?: number}} [options] 覆盖默认的 512MiB / 20000 条上限
 */
export function extractZipBuffer(buf, dest, options = {}) {
  const maxBytes = limitOf(options && options.maxBytes, DEFAULT_ZIP_MAX_BYTES);
  const maxEntries = limitOf(options && options.maxEntries, DEFAULT_ZIP_MAX_ENTRIES);
  // 先完整预检再建目录/写文件：危险归档不会留下半成品。
  const plan = planExtraction(buf, { maxEntries, maxBytes });
  fs.mkdirSync(dest, { recursive: true });
  const root = path.resolve(dest);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  let totalBytes = 0;
  for (const { entry, rel } of plan) {
    const start = localDataOffset(buf, entry.localOffset);
    const end = start + entry.compSize;
    if (end > buf.length) throw new Error("Truncated zip data");
    const compressed = buf.subarray(start, end);
    const remaining = maxBytes - totalBytes;
    let body;
    if (entry.method === 0) {
      if (compressed.length > remaining) {
        throw new Error(`zip uncompressed size exceeds limit of ${maxBytes} bytes`);
      }
      body = compressed;
    } else {
      try {
        body = zlib.inflateRawSync(compressed, { maxOutputLength: Math.max(1, remaining) });
      } catch (error) {
        if (error && error.code === "ERR_BUFFER_TOO_LARGE") {
          throw new Error(`zip uncompressed size exceeds limit of ${maxBytes} bytes`);
        }
        throw error;
      }
    }
    if (body.length !== entry.uncompSize) {
      throw new Error("zip entry size does not match central directory");
    }
    totalBytes += body.length;
    if (totalBytes > maxBytes) {
      throw new Error(`zip uncompressed size exceeds limit of ${maxBytes} bytes`);
    }
    const out = path.resolve(root, rel);
    if (out !== root && !out.startsWith(prefix)) throw invalidZipPath();
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, body);
  }
}

function attempt(file, args, extra = {}) {
  try {
    execFileSync(file, args, {
      ...HIDDEN,
      stdio: ["ignore", "pipe", "pipe"],
      ...extra,
    });
    return "";
  } catch (error) {
    const detail = String((error && (error.stderr || error.stdout || error.message)) || "")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)[0];
    return detail ? `${file}: ${detail}` : file;
  }
}

/**
 * 按平台试外部工具，最后用 Node 解 zip。成功返回用到的方式。
 *
 * 调用外部工具前先用同一套中央目录预检（路径、条目数、声明大小）拦下恶意归档；
 * 外部工具路径无法限制实际解压输出，因此最终仍以 Node 路径的逐字节上限为准。
 * 对无法解析中央目录的归档保持原有降级行为：继续尝试外部工具。
 *
 * @param {string} zipPath zip 文件路径
 * @param {string} dest 目标目录
 * @param {string[]} [tools] 解压器顺序，默认 unzipTools()
 * @param {{maxBytes?: number, maxEntries?: number}} [options] 仅 Node 路径及预检使用
 */
export function extractZipArchive(zipPath, dest, tools = unzipTools(), options = {}) {
  fs.mkdirSync(dest, { recursive: true });
  const maxBytes = limitOf(options && options.maxBytes, DEFAULT_ZIP_MAX_BYTES);
  const maxEntries = limitOf(options && options.maxEntries, DEFAULT_ZIP_MAX_ENTRIES);
  let buffer = null;
  let preflightError = null;
  try {
    buffer = fs.readFileSync(zipPath);
    planExtraction(buffer, { maxEntries, maxBytes });
  } catch (error) {
    // 只有「已解析出中央目录但判定不安全」才立即拒绝；解析失败保持旧行为交给外部工具。
    const message = String(error && error.message ? error.message : error);
    if (/^Invalid zip path$|^zip has too many entries|^zip uncompressed size exceeds|^zip64 is not supported$|^Unsupported zip compression method/.test(message)) {
      preflightError = error;
    }
  }
  if (preflightError) throw preflightError;
  if (!buffer) buffer = fs.readFileSync(zipPath);
  const notes = [];
  for (const tool of tools) {
    if (tool === "node") {
      try {
        extractZipBuffer(buffer, dest, { maxBytes, maxEntries });
        return "node";
      } catch (error) {
        notes.push(`node: ${error && error.message ? error.message : error}`);
        break;
      }
    }
    if (tool === "tar" || tool === "bsdtar") {
      const note = attempt(tool, ["-xf", zipPath, "-C", dest]);
      if (!note) return tool;
      notes.push(note);
      continue;
    }
    if (tool === "unzip") {
      const note = attempt("unzip", ["-o", "-q", zipPath, "-d", dest]);
      if (!note) return "unzip";
      notes.push(note);
      continue;
    }
    if (tool === "python3") {
      const note = attempt("python3", ["-m", "zipfile", "-e", zipPath, dest]);
      if (!note) return "python3";
      notes.push(note);
      continue;
    }
    if (tool === "powershell") {
      const note = attempt(
        "powershell",
        ["-NoProfile", "-Command", "Expand-Archive -LiteralPath $env:DSH_UPD_ZIP -DestinationPath $env:DSH_UPD_DIR -Force"],
        { env: { ...process.env, DSH_UPD_ZIP: zipPath, DSH_UPD_DIR: dest } },
      );
      if (!note) return "powershell";
      notes.push(note);
    }
  }
  throw new Error(`Extraction failed: ${notes.join(" | ") || "no extractor available"}`);
}
