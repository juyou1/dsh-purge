// 跨进程维护锁：把 apply / revert / update 这类会改写宿主文件的维护动作串行化。
// 设计（比社区参考实现更简单，但保留关键安全性质）：
//   - 锁是 base 目录下的单个 JSON 文件 maintenance.lock，用 flag "wx" 原子创建（同目录内互斥）；
//   - owner 记录 {schema,host,pid,createdAt,token}，每次获取生成随机 token；
//   - 只有 owner.host === 本机 hostname 且能证明原进程已死亡（kill(pid,0) 抛 ESRCH），
//     或能证明 pid 已被复用（进程出生时间 > createdAt + 2000ms）时才允许接管陈旧锁；
//   - EPERM / 查询失败 / 无法证明 = 不陈旧，一律 MAINTENANCE_BUSY；
//   - release() 只删除仍然属于自己的锁；发现锁内容已变（被接管 / 丢失）抛 LOCK_LOST，绝不误删别人的锁。
// 测试可注入 fs / kill / birth / hostname / now（见 io 选项）。
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MAINTENANCE_LOCK_FILE = "maintenance.lock";
const SCHEMA = 1;
const PID_REUSE_MARGIN_MS = 2000;
// 记录本进程获取且尚未成功释放的锁：上次 release 失败（如 Windows 上文件被杀软/索引器短暂占用）时，
// 再次 acquire 同一 base 先重试释放旧锁，避免自己把自己挡在 MAINTENANCE_BUSY。
const pendingReleases = new Map();

function busyError(detail, cause) {
  const error = new Error(`维护锁被占用，未并发修改：${detail}。请确认原维护进程已退出，不要手工删除活动锁。`);
  error.code = "MAINTENANCE_BUSY";
  if (cause !== undefined) error.cause = cause;
  return error;
}

function lostError(detail, cause) {
  const error = new Error(`维护锁归属无法确认（LOCK_LOST）：${detail}。本次操作已停止，未继续写入。`);
  error.code = "LOCK_LOST";
  if (cause !== undefined) error.cause = cause;
  return error;
}

const isAbsent = (error) => error?.code === "ENOENT";
const isTransientIo = (error) => isAbsent(error) || ["EPERM", "EACCES", "EBUSY", "ENOTEMPTY", "EEXIST"].includes(error?.code);

// 当前进程的出生时间：进程启动时刻 ≈ 现在 - uptime。只用于本进程作为 owner 时的 pid 复用判断。
const SELF_BORN_AT = Date.now() - process.uptime() * 1000;

/** 查询任意 pid 的出生时间（Unix 毫秒）。查不到返回 NaN（调用方视为“未知”，不当作死亡）。 */
function processBirth(pid, { spawn = execFileSync, platform = process.platform } = {}) {
  if (pid === process.pid) return SELF_BORN_AT;
  try {
    if (platform === "win32") {
      // Get-Process 的 StartTime 在本机时区给出，转 UTC 再取 Unix 毫秒。
      const script = `$p = Get-Process -Id ${Number(pid)} -ErrorAction Stop; ([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()`;
      const out = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { encoding: "utf8", timeout: 8000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      const value = Number(String(out || "").trim());
      return Number.isFinite(value) ? value : NaN;
    }
    const out = spawn(
      "/bin/ps",
      ["-p", String(Number(pid)), "-o", "etimes="],
      { encoding: "utf8", timeout: 8000, env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] },
    );
    const seconds = Number(String(out || "").trim());
    return Number.isFinite(seconds) && seconds >= 0 ? Date.now() - seconds * 1000 : NaN;
  } catch {
    return NaN;
  }
}

function normalizeOwner(value) {
  if (!value || typeof value !== "object") return null;
  return {
    schema: value.schema,
    host: typeof value.host === "string" ? value.host : "",
    pid: value.pid,
    createdAt: value.createdAt,
    token: typeof value.token === "string" ? value.token : "",
  };
}

/** 解析锁文件内容。无法解析时返回 null（调用方按“归属未知”处理，不接管）。 */
export function parseLockOwner(raw) {
  try {
    return normalizeOwner(JSON.parse(String(raw)));
  } catch {
    return null;
  }
}

/**
 * 判断 owner 是否确定已死亡（可安全接管）。
 * 只有两种肯定证据：1) 同主机且 kill(pid,0) 明确报 ESRCH；2) 同主机且 pid 存活但出生时间晚于锁创建时间 + 余量（pid 复用）。
 * 跨主机、字段缺失、EPERM、查询失败一律返回 false。
 */
export function isOwnerDead(owner, io = {}) {
  const host = io.hostname ?? os.hostname();
  const kill = io.kill || ((pid, signal) => process.kill(pid, signal));
  const birth = io.birth || ((pid) => processBirth(pid));
  if (!owner || owner.host !== host) return false;
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
  let alive = true;
  try {
    kill(owner.pid, 0);
  } catch (error) {
    if (error?.code !== "ESRCH") return false; // EPERM / 未知错误不代表进程已死
    alive = false;
  }
  if (!alive) return true;
  // 进程还活着：只有当它的出生时间明确晚于锁创建时间（超过计时余量）才说明是复用了旧 pid 的新进程。
  const createdAt = Number(owner.createdAt);
  if (!Number.isFinite(createdAt)) return false;
  let born;
  try {
    born = birth(owner.pid);
  } catch {
    return false;
  }
  return Number.isFinite(born) && born > createdAt + PID_REUSE_MARGIN_MS;
}

/**
 * 获取维护锁。
 * @param {string} base 锁所在目录（不存在会自动创建）
 * @param {object} [options] 可注入 fs / kill / birth / hostname / now / pid / fsync
 * @returns {{release:()=>boolean, check:()=>boolean, token:string, path:string, owner:{schema:number,host:string,pid:number,createdAt:number,token:string}}}
 */
export function acquireMaintenanceLock(base, options = {}) {
  if (typeof base !== "string" || !base.trim()) throw new TypeError("acquireMaintenanceLock: 缺少锁目录 base");
  const io = {
    fs,
    kill: (pid, signal) => process.kill(pid, signal),
    hostname: os.hostname(),
    now: () => Date.now(),
    pid: process.pid,
    // PowerShell 启动很慢，只有真的需要判断 pid 复用（进程还活着）时才调用 birth。
    birth: (pid) => processBirth(pid),
    fsync: true,
    ...options,
  };
  // 注意：可注入的 io.birth 也用于之前的 dead 判断，保留用户注入值。
  const baseDir = path.resolve(base);
  const lockPath = path.join(baseDir, MAINTENANCE_LOCK_FILE);

  // 同一进程内之前 release 失败的锁先重试释放；仍失败则保留旧锁并报忙。
  // release() 成功时返回 true（不是错误）；只有抛异常或返回 falsy 才说明旧锁还在。
  const pending = pendingReleases.get(baseDir);
  if (pending) {
    let outcome = null;
    try {
      outcome = pending();
    } catch (error) {
      throw busyError("上次释放失败，旧锁仍保留", error);
    }
    if (outcome !== true) throw busyError("上次释放失败，旧锁仍保留", outcome);
  }

  try {
    io.fs.mkdirSync(baseDir, { recursive: true });
  } catch (error) {
    throw busyError(`无法创建锁目录 ${baseDir}（${error?.message || error}）`, error);
  }

  const token = randomBytes(16).toString("hex");
  const owner = Object.freeze({
    schema: SCHEMA,
    host: String(io.hostname),
    pid: io.pid,
    createdAt: io.now(),
    token,
  });
  const raw = JSON.stringify(owner);

  // 原子写入完整内容：先写唯一临时文件，再 link 到正式名（link 在目标已存在时失败，不会覆盖）。
  // link 不可用（个别文件系统）时退回 flag "wx" 直接写。
  const stage = path.join(baseDir, `.maintenance-${token}.tmp`);
  const publish = () => {
    // 每次尝试都要重新写一份临时文件：上一轮 publish 已经 link 过 stage，或把锁清掉后重试时，
    // stage 仍然存在；不先删掉再 "wx" 会 EEXIST，被误判成"锁已存在"而死循环到 MAINTENANCE_BUSY。
    // 先删再建仍是独占创建（同一 token 只有本进程使用），不会覆盖别人的文件。
    try { io.fs.unlinkSync(stage); } catch { /* 首次或已清理：不存在就继续 */ }
    let fd;
    try {
      fd = io.fs.openSync(stage, "wx", 0o600);
      io.fs.writeFileSync(fd, raw, "utf8");
      if (io.fsync && typeof io.fs.fsyncSync === "function") {
        try { io.fs.fsyncSync(fd); } catch { /* 某些文件系统不支持 fsync，忽略 */ }
      }
    } finally {
      try { if (fd !== undefined) io.fs.closeSync(fd); } catch { /* ignore */ }
    }
    try {
      io.fs.linkSync(stage, lockPath);
    } catch (error) {
      if (error?.code === "EEXIST") throw error;
      if (!["EPERM", "ENOSYS", "EOPNOTSUPP", "EXDEV", "EINVAL"].includes(error?.code)) throw error;
      // 文件系统不支持硬链接：退回 O_EXCL 直接创建正式锁文件。
      let wfd;
      try {
        wfd = io.fs.openSync(lockPath, "wx", 0o600);
        io.fs.writeFileSync(wfd, raw, "utf8");
      } finally {
        try { if (wfd !== undefined) io.fs.closeSync(wfd); } catch { /* ignore */ }
      }
    }
  };

  const readOwner = () => {
    const text = io.fs.readFileSync(lockPath, "utf8");
    return { text, owner: parseLockOwner(text) };
  };

  const describe = (prior) => {
    if (!prior) return "锁文件内容无法解析，归属未知";
    return `持有者 host=${prior.host || "?"} pid=${prior.pid ?? "?"}`;
  };

  let held = false;
  try {
    for (let attempt = 0; attempt < 5 && !held; attempt += 1) {
      try {
        publish();
        held = true;
        break;
      } catch (error) {
        if (error?.code !== "EEXIST") throw busyError(`无法创建锁文件（${error?.message || error}）`, error);
      }

      // 锁已存在：lstat 确认是普通文件而非符号链接 / 目录 / 联接点。
      let stat;
      try {
        stat = io.fs.lstatSync(lockPath);
      } catch (error) {
        if (isAbsent(error)) continue; // 持有者在释放，重试竞争
        throw busyError(`无法检查现有锁（${error?.code || error?.message || error}）`, error);
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw busyError("现有锁不是普通文件，保留现场不接管");
      }

      let previousText;
      let prior;
      try {
        const read = readOwner();
        previousText = read.text;
        prior = read.owner;
      } catch (error) {
        if (isAbsent(error)) continue;
        throw busyError(`现有锁不可读（${error?.code || error?.message || error}）`, error);
      }

      if (!isOwnerDead(prior, io)) {
        const why = prior && prior.host && prior.host !== io.hostname
          ? `锁来自其他主机 ${prior.host}，不能判定对方已退出`
          : "原进程仍存活或归属无法确认";
        throw busyError(`${describe(prior)}，${why}`);
      }

      // 可接管：删除前再次确认文本内容未变（内容变 = 已被别人重新获取），避免误删刚被替换的新锁。
      try {
        const again = readOwner();
        if (again.text !== previousText) continue;
        const fresh = io.fs.lstatSync(lockPath);
        if (fresh.isSymbolicLink() || !fresh.isFile()) throw busyError("接管前复检发现锁文件类型异常，保留现场");
      } catch (error) {
        if (error?.code === "MAINTENANCE_BUSY") throw error;
        if (isAbsent(error)) continue;
        throw busyError(`接管前复检旧锁失败（${error?.code || error?.message || error}）`, error);
      }
      try {
        io.fs.unlinkSync(lockPath);
      } catch (error) {
        if (isAbsent(error)) continue;
        // 其他竞争者已接管：重试后会看到它的锁并按存活处理。
        if (["EPERM", "EACCES", "EBUSY"].includes(error?.code)) continue;
        throw busyError(`无法清理陈旧锁（${error?.code || error?.message || error}）`, error);
      }
    }
    if (!held) throw busyError("多次竞争后仍未取得维护锁（其他维护进程正在接管）");
  } finally {
    // 清理临时文件；正式锁已经 link 成功后临时名不再需要。
    try { io.fs.unlinkSync(stage); } catch { /* ignore */ }
  }

  const assertOwned = () => {
    let read;
    try {
      read = readOwner();
    } catch (error) {
      throw lostError(`读取锁文件失败（${error?.code || error?.message || error}）`, error);
    }
    if (read.text !== raw || read.owner?.token !== token) {
      throw lostError("锁文件内容已被改写或替换为其他持有者");
    }
    return read.owner;
  };

  let released = false;
  let terminalLoss = null;
  const release = () => {
    if (released) return true;
    if (terminalLoss) throw terminalLoss;
    let failure = null;
    let lostOrMissing = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        assertOwned();
        io.fs.unlinkSync(lockPath);
        released = true;
        pendingReleases.delete(baseDir);
        return true;
      } catch (error) {
        if (error?.code === "LOCK_LOST" || isAbsent(error)) {
          // 锁已不属于我们或已经消失：绝不再删；本次不再保留待释放闭包（否则下次 acquire 会被它挡住）。
          failure = error?.code === "LOCK_LOST" ? error : lostError("锁文件已不存在（可能被外部接管或删除）", error);
          lostOrMissing = true;
          pendingReleases.delete(baseDir);
          break;
        }
        failure = error;
      }
    }
    if (!released) {
      if (lostOrMissing) {
        // 归属已失或文件已被外部删除：不再重试释放，也不保留待释放闭包；
        // 后续 release() 仍抛同一个 LOCK_LOST（不会误删或假装成功），下次 acquire 正常竞争。
        terminalLoss = failure;
        pendingReleases.delete(baseDir);
        throw failure;
      }
      // 仅暂时性 IO 失败（EPERM 等）才保留待释放闭包，下次本进程 acquire 同一 base 时先重试。
      pendingReleases.set(baseDir, release);
      throw failure?.code === "LOCK_LOST"
        ? failure
        : lostError(`释放锁失败（${failure?.code || failure?.message || failure}）`, failure);
    }
    return true;
  };

  /** 维护期间检查锁仍归自己所有；被外部删除/替换时抛 LOCK_LOST。 */
  const check = () => {
    if (released) throw lostError("锁已释放");
    assertOwned();
    return true;
  };

  return {
    release,
    check,
    token,
    path: lockPath,
    owner: { schema: owner.schema, host: owner.host, pid: owner.pid, createdAt: owner.createdAt, token: owner.token },
  };
}
