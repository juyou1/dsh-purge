// 离线单测：lib/maintenance-lock.js（跨进程维护锁）。
// 全部在一个 mkdtemp 临时目录里进行；用注入的 io（kill / birth / hostname / now / pid / fs）模拟死亡、存活与跨主机，
// 只有“真实进程互斥”用例会启动一个短命的 node 子进程（仍只操作临时目录）。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  acquireMaintenanceLock,
  parseLockOwner,
  isOwnerDead,
  MAINTENANCE_LOCK_FILE,
} from "../lib/maintenance-lock.js";

/** 每个测试独立的临时 base；结束时清理。 */
function withTempBase(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-lock-"));
  const cleanup = () => fs.rmSync(base, { recursive: true, force: true });
  try {
    const result = fn(base);
    if (result && typeof result.then === "function") return result.finally(cleanup);
    cleanup();
    return result;
  } catch (error) {
    cleanup();
    throw error;
  }
}

const HOST = os.hostname();
const lockPathOf = (base) => path.join(base, MAINTENANCE_LOCK_FILE);
/** 模拟“进程已死”：kill(pid, 0) 抛 ESRCH。 */
const deadKill = () => {
  const error = new Error("process not found");
  error.code = "ESRCH";
  throw error;
};
/** 写入一份指定归属的锁文件，模拟陈旧/他人持有的锁。 */
function writeLockFile(base, owner) {
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(lockPathOf(base), typeof owner === "string" ? owner : JSON.stringify(owner), "utf8");
}
const staleOwner = (overrides = {}) => ({
  schema: 1,
  host: HOST,
  pid: 999993,
  createdAt: Date.now() - 100000,
  token: "stale-token-x",
  ...overrides,
});

// ───────────────────────────── 基本获取 / 释放 / 重入 ─────────────────────────────

test("获取：fresh 临时目录返回 {release, check, token, path, owner}，锁文件是普通 JSON，owner 字段完整", () => {
  withTempBase((base) => {
    const before = Date.now();
    const lock = acquireMaintenanceLock(base);
    const after = Date.now();
    assert.equal(typeof lock.release, "function");
    assert.equal(typeof lock.check, "function");
    assert.match(lock.token, /^[0-9a-f]{32}$/, "token 应为 16 字节随机数的 hex");
    assert.equal(lock.path, lockPathOf(base));
    assert.equal(lock.owner.schema, 1);
    assert.equal(lock.owner.host, HOST);
    assert.equal(lock.owner.pid, process.pid);
    assert.ok(lock.owner.createdAt >= before && lock.owner.createdAt <= after, "createdAt 应是当前时间");
    assert.equal(lock.owner.token, lock.token);
    assert.deepEqual(Object.keys(lock.owner).sort(), ["createdAt", "host", "pid", "schema", "token"]);
    // 磁盘内容与 lock.owner 一致，可被 parseLockOwner 解析。
    const raw = fs.readFileSync(lock.path, "utf8");
    assert.deepEqual(JSON.parse(raw), lock.owner);
    assert.deepEqual(parseLockOwner(raw), lock.owner);
    // 目录里只有正式锁文件：没有遗留临时 stage 文件。
    assert.deepEqual(fs.readdirSync(base), [MAINTENANCE_LOCK_FILE]);
    // check() 在持有期间返回 true；release() 返回 true 并删除锁文件。
    assert.equal(lock.check(), true);
    assert.equal(lock.release(), true);
    assert.equal(fs.existsSync(lock.path), false);
    assert.deepEqual(fs.readdirSync(base), []);
  });
});

test("基础路径：base 不存在（多级）会自动创建", () => {
  withTempBase((base) => {
    const nested = path.join(base, "a", "b", "c");
    const lock = acquireMaintenanceLock(nested);
    assert.equal(lock.path, path.join(nested, MAINTENANCE_LOCK_FILE));
    assert.equal(fs.existsSync(lock.path), true);
    assert.equal(lock.release(), true);
    assert.deepEqual(fs.readdirSync(nested), []);
  });
});

test("缺少 base 参数时抛 TypeError", () => {
  for (const bad of [undefined, null, "", "   ", 42]) {
    assert.throws(() => acquireMaintenanceLock(bad), TypeError);
  }
});

test("并发：同一 base 第二次 acquire 抛 MAINTENANCE_BUSY；不破坏原锁、不留临时文件", () => {
  withTempBase((base) => {
    const first = acquireMaintenanceLock(base);
    assert.throws(
      () => acquireMaintenanceLock(base),
      (error) => error.code === "MAINTENANCE_BUSY" && /维护锁被占用/.test(error.message),
      "同进程嵌套获取应被拒绝",
    );
    // 原锁文件原封不动，仍属于 first。
    assert.deepEqual(JSON.parse(fs.readFileSync(first.path, "utf8")), first.owner);
    assert.equal(first.check(), true);
    // 没有遗留 .maintenance-*.tmp。
    assert.deepEqual(fs.readdirSync(base), [MAINTENANCE_LOCK_FILE]);
    // first 仍可正常释放并重新获取（新 token 不同）。
    assert.equal(first.release(), true);
    const second = acquireMaintenanceLock(base);
    assert.notEqual(second.token, first.token);
    assert.notEqual(second.owner.token, first.owner.token);
    assert.equal(second.owner.pid, process.pid);
    assert.equal(second.check(), true);
    assert.equal(second.release(), true);
  });
});

test("释放：release 幂等（第二次返回 true 且不抛）；释放后可重入；check 在释放后抛 LOCK_LOST", () => {
  withTempBase((base) => {
    const lock = acquireMaintenanceLock(base);
    assert.equal(lock.release(), true);
    assert.equal(fs.existsSync(lock.path), false);
    // 二次 release 安全：已 released 直接返回 true。
    assert.equal(lock.release(), true);
    assert.throws(() => lock.check(), (error) => error.code === "LOCK_LOST" && /已释放/.test(error.message));
    // 重入成功。
    const again = acquireMaintenanceLock(base);
    assert.notEqual(again.token, lock.token);
    assert.equal(again.check(), true);
    assert.equal(again.release(), true);
    assert.equal(fs.existsSync(again.path), false);
  });
});

test("跨进程互斥：另一个 node 进程在锁被持有时得到 MAINTENANCE_BUSY，释放后可获取", () => {
  withTempBase((base) => {
    const moduleUrl = new URL("../lib/maintenance-lock.js", import.meta.url).href;
    const script = [
      "const { acquireMaintenanceLock } = await import(process.argv[1]);",
      "try {",
      "  const lock = acquireMaintenanceLock(process.argv[2]);",
      "  lock.release();",
      "  console.log(JSON.stringify({ ok: true }));",
      "} catch (error) {",
      "  console.log(JSON.stringify({ ok: false, code: error.code }));",
      "}",
    ].join("\n");
    const runChild = () => {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, moduleUrl, base], {
        encoding: "utf8",
        timeout: 30000,
        windowsHide: true,
      });
      assert.equal(child.status, 0, `子进程异常退出：${child.stderr}`);
      return JSON.parse(child.stdout.trim());
    };
    const held = acquireMaintenanceLock(base);
    try {
      assert.deepEqual(runChild(), { ok: false, code: "MAINTENANCE_BUSY" }, "锁被本进程持有时，另一个进程必须忙碌");
      assert.equal(held.check(), true, "子进程的失败尝试不得影响现有锁");
      assert.deepEqual(JSON.parse(fs.readFileSync(held.path, "utf8")), held.owner);
    } finally {
      held.release();
    }
    assert.deepEqual(runChild(), { ok: true }, "释放后另一个进程可获取并释放");
    assert.deepEqual(fs.readdirSync(base), []);
  });
});

// ───────────────────────────── 陈旧锁判定与接管 ─────────────────────────────

test("陈旧锁接管：同主机 + pid 已死（kill 抛 ESRCH）时 acquire 成功并写入自己的 token", () => {
  withTempBase((base) => {
    writeLockFile(base, staleOwner());
    const killCalls = [];
    let birthCalled = 0;
    const lock = acquireMaintenanceLock(base, {
      kill: (pid, signal) => {
        killCalls.push([pid, signal]);
        deadKill();
      },
      birth: () => {
        birthCalled += 1;
        throw new Error("进程已确认死亡，不应查询出生时间");
      },
    });
    assert.deepEqual(killCalls, [[999993, 0]], "只用 signal 0 探测陈旧 owner 的 pid");
    assert.equal(birthCalled, 0, "死亡已由 ESRCH 证明，无需 birth");
    assert.notEqual(lock.token, "stale-token-x");
    assert.equal(lock.owner.token, lock.token);
    assert.equal(lock.owner.host, HOST);
    assert.equal(lock.owner.pid, process.pid);
    // 磁盘上的锁已被替换成我们的；目录里只有正式锁文件（无遗留 stage）。
    assert.deepEqual(JSON.parse(fs.readFileSync(lock.path, "utf8")), lock.owner);
    assert.deepEqual(fs.readdirSync(base), [MAINTENANCE_LOCK_FILE]);
    assert.equal(lock.check(), true);
    // 持有期间再次 acquire 必须忙（真实 io：本进程存活，不接管自己的锁）。
    assert.throws(() => acquireMaintenanceLock(base), (error) => error.code === "MAINTENANCE_BUSY");
    // 重新写入一份已被替换的锁并不影响我们持有的锁。
    assert.deepEqual(JSON.parse(fs.readFileSync(lock.path, "utf8")), lock.owner);
    assert.equal(lock.release(), true);
    assert.deepEqual(fs.readdirSync(base), []);
  });
});

test("陈旧锁接管：pid 被复用（存活但出生时间 > createdAt + 2000ms）也视为陈旧", () => {
  withTempBase((base) => {
    const createdAt = 1_000_000;
    writeLockFile(base, { schema: 1, host: HOST, pid: 424242, createdAt, token: "old-token" });
    const bornAt = createdAt + 2001;
    const lock = acquireMaintenanceLock(base, {
      kill: () => true, // 进程“存活”
      birth: (pid) => {
        assert.equal(pid, 424242);
        return bornAt;
      },
    });
    assert.notEqual(lock.token, "old-token");
    assert.equal(lock.owner.pid, process.pid);
    assert.equal(lock.owner.createdAt > bornAt, true, "新 owner 记录当前时间");
    assert.equal(lock.release(), true);
    // 边界：刚好等于 createdAt + 2000ms 不算复用（不接管）。
    writeLockFile(base, { schema: 1, host: HOST, pid: 424242, createdAt, token: "old-token" });
    assert.throws(() => acquireMaintenanceLock(base, { kill: () => true, birth: () => createdAt + 2000 }), (error) => error.code === "MAINTENANCE_BUSY");
    // 出生时间早于锁创建时间：进程比锁更老，是原持有者或更早的进程，不接管。
    assert.throws(() => acquireMaintenanceLock(base, { kill: () => true, birth: () => createdAt - 5000 }), (error) => error.code === "MAINTENANCE_BUSY");
    // 出生时间未知（NaN / 抛异常）：不能证明复用，不接管。
    assert.throws(() => acquireMaintenanceLock(base, { kill: () => true, birth: () => NaN }), (error) => error.code === "MAINTENANCE_BUSY");
    assert.throws(() => acquireMaintenanceLock(base, { kill: () => true, birth: () => { throw new Error("ps failed"); } }), (error) => error.code === "MAINTENANCE_BUSY");
    // 以上失败都不破坏旧锁。
    assert.deepEqual(JSON.parse(fs.readFileSync(lockPathOf(base), "utf8")), { schema: 1, host: HOST, pid: 424242, createdAt, token: "old-token" });
  });
});

test("跨主机：owner.host 不是本机时不陈旧，直接 MAINTENANCE_BUSY，且不调用 kill 探测、不删除锁", () => {
  withTempBase((base) => {
    const foreign = staleOwner({ host: "some-other-host", pid: 999993 });
    writeLockFile(base, foreign);
    const rawBefore = fs.readFileSync(lockPathOf(base), "utf8");
    let killCalls = 0;
    let birthCalls = 0;
    assert.throws(
      () =>
        acquireMaintenanceLock(base, {
          kill: () => {
            killCalls += 1;
            deadKill();
          },
          birth: () => {
            birthCalls += 1;
            return NaN;
          },
        }),
      (error) => error.code === "MAINTENANCE_BUSY" && /some-other-host|其他主机/.test(error.message),
    );
    assert.equal(killCalls, 0, "跨主机 owner 绝不能用本机 kill 判定");
    assert.equal(birthCalls, 0);
    assert.equal(fs.readFileSync(lockPathOf(base), "utf8"), rawBefore, "他人的锁必须原样保留");
    assert.deepEqual(fs.readdirSync(base), [MAINTENANCE_LOCK_FILE]);
    // 即使显式注入不同 hostname，也按注入值判断为跨主机。
    assert.throws(() => acquireMaintenanceLock(base, { hostname: "another-local-host", kill: deadKill, birth: () => NaN }), (error) => error.code === "MAINTENANCE_BUSY");
    assert.equal(fs.readFileSync(lockPathOf(base), "utf8"), rawBefore);
  });
});

test("存活进程：kill(pid, 0) 正常返回（仍存活）且非 pid 复用时 MAINTENANCE_BUSY，锁保持不动", () => {
  withTempBase((base) => {
    const alive = staleOwner({ createdAt: 5_000_000 });
    writeLockFile(base, alive);
    const rawBefore = fs.readFileSync(lockPathOf(base), "utf8");
    let killCalls = 0;
    assert.throws(
      () =>
        acquireMaintenanceLock(base, {
          kill: (pid, signal) => {
            killCalls += 1;
            assert.equal(pid, alive.pid);
            assert.equal(signal, 0);
            return true; // 进程存活
          },
          birth: () => 5_000_000 - 60_000, // 比锁老：不是 pid 复用
        }),
      (error) => error.code === "MAINTENANCE_BUSY" && /存活|归属无法确认/.test(error.message),
    );
    assert.equal(killCalls, 1);
    assert.equal(fs.readFileSync(lockPathOf(base), "utf8"), rawBefore);
    assert.deepEqual(fs.readdirSync(base), [MAINTENANCE_LOCK_FILE]);
  });
});

test("无法证明死亡：kill 抛 EPERM / 未知错误 / 非 Error 值，或锁内容损坏，一律 MAINTENANCE_BUSY 不接管", () => {
  withTempBase((base) => {
    const owner = staleOwner();
    writeLockFile(base, owner);
    const rawBefore = fs.readFileSync(lockPathOf(base), "utf8");
    for (const code of ["EPERM", "EACCES", "EINVAL", "EUNKNOWN", undefined]) {
      let birthCalls = 0;
      assert.throws(
        () =>
          acquireMaintenanceLock(base, {
            kill: () => {
              const error = new Error(`cannot probe (${code})`);
              if (code !== undefined) error.code = code;
              throw error;
            },
            birth: () => {
              birthCalls += 1;
              return NaN;
            },
          }),
        (error) => error.code === "MAINTENANCE_BUSY",
        `kill 抛 ${code} 不能被当作死亡`,
      );
      assert.equal(birthCalls, 0, "kill 未明确 ESRCH 时不应继续用 birth 判死");
      assert.equal(fs.readFileSync(lockPathOf(base), "utf8"), rawBefore);
    }
    // 锁文件损坏 / 不是合法 owner：归属未知，不接管不删除。
    for (const broken of ["{ not json", "", "null", "[]", "123", JSON.stringify({ schema: 1, host: HOST, pid: -5, createdAt: Date.now(), token: "x" }), JSON.stringify({ schema: 1, host: HOST, pid: "999993", createdAt: Date.now(), token: "x" })]) {
      fs.writeFileSync(lockPathOf(base), broken, "utf8");
      let killCalls = 0;
      assert.throws(
        () =>
          acquireMaintenanceLock(base, {
            kill: () => {
              killCalls += 1;
              return true;
            },
            birth: () => NaN,
          }),
        (error) => error.code === "MAINTENANCE_BUSY",
        `损坏锁 ${JSON.stringify(broken)} 不应被接管`,
      );
      assert.equal(fs.readFileSync(lockPathOf(base), "utf8"), broken, "损坏的锁文件保留现场");
    }
  });
});

test("陈旧锁接管带有边界余量：新锁写入后旧 owner 的 token 不再生效，残留临时文件被清理", () => {
  withTempBase((base) => {
    // 模拟上次崩溃遗留的 stage 文件（文件名不同）：不影响接管，且不影响新锁的原子发布。
    writeLockFile(base, staleOwner({ token: "crashed-token" }));
    fs.writeFileSync(path.join(base, ".maintenance-crashed-token.tmp"), "leftover", "utf8");
    const lock = acquireMaintenanceLock(base, { kill: deadKill, birth: () => NaN });
    assert.notEqual(lock.token, "crashed-token");
    assert.ok(fs.existsSync(lock.path));
    const files = fs.readdirSync(base).sort();
    assert.ok(files.includes(MAINTENANCE_LOCK_FILE));
    assert.ok(!files.includes(`.maintenance-${lock.token}.tmp`), "成功获取后不应留下本次的临时 stage 文件");
    assert.equal(lock.release(), true);
    assert.ok(!fs.existsSync(lock.path));
  });
});

// ───────────────────────────── 归属保护：release / check ─────────────────────────────

test("release 只删除属于自己的锁：锁被他人替换/改写时抛 LOCK_LOST 且保留对方锁文件", () => {
  withTempBase((base) => {
    // 每个子场景使用独立子目录，避免 pendingReleases 记忆互相影响。
    // (1) 锁文件被替换成另一个持有者的完整锁。
    const baseA = path.join(base, "replaced");
    const lockA = acquireMaintenanceLock(baseA);
    const otherRaw = JSON.stringify({ schema: 1, host: HOST, pid: process.pid, createdAt: Date.now() + 1, token: "someone-elses-token" });
    fs.writeFileSync(lockA.path, otherRaw, "utf8");
    // check 立即发现归属已失。
    assert.throws(() => lockA.check(), (error) => error.code === "LOCK_LOST" && /已被改写或替换/.test(error.message));
    // release 拒绝删除别人的锁。
    assert.throws(() => lockA.release(), (error) => error.code === "LOCK_LOST");
    assert.equal(fs.readFileSync(lockA.path, "utf8"), otherRaw, "他人的锁文件必须原样保留");
    // 归属已失视为本次持有的终态：再次 release 仍抛同一个 LOCK_LOST（不会假装成功），同样绝不删除别人的锁。
    let firstLoss = null;
    try { lockA.release(); } catch (error) { firstLoss = error; }
    assert.equal(firstLoss?.code, "LOCK_LOST");
    let secondLoss = null;
    try { lockA.release(); } catch (error) { secondLoss = error; }
    assert.equal(secondLoss, firstLoss, "重复 release 抛同一个终态 LOCK_LOST 错误对象");
    assert.equal(fs.readFileSync(lockA.path, "utf8"), otherRaw, "他人的锁文件必须原样保留");
    // check 在失锁后依然是 LOCK_LOST。
    assert.throws(() => lockA.check(), (error) => error.code === "LOCK_LOST");

    // (2) 同一 token 的锁文件只被手工追加一个字节：同样不算自己的锁，不删除。
    const baseB = path.join(base, "mutated");
    const lockB = acquireMaintenanceLock(baseB);
    fs.appendFileSync(lockB.path, " ", "utf8");
    const mutatedRaw = fs.readFileSync(lockB.path, "utf8");
    assert.throws(() => lockB.check(), (error) => error.code === "LOCK_LOST");
    assert.throws(() => lockB.release(), (error) => error.code === "LOCK_LOST");
    assert.equal(fs.readFileSync(lockB.path, "utf8"), mutatedRaw, "被改写的锁不删除");

    // (3) 锁被外部替换：release 报 LOCK_LOST 并清除该 base 的待释放记录，随后锁若被新持有者释放，本进程即可重新获取。
    const baseC = path.join(base, "takeover");
    const lockC = acquireMaintenanceLock(baseC);
    const stolenRaw = JSON.stringify({ schema: 1, host: "other-host", pid: 12345, createdAt: Date.now(), token: "new-owner-token" });
    fs.writeFileSync(lockC.path, stolenRaw, "utf8");
    assert.throws(() => lockC.release(), (error) => error.code === "LOCK_LOST");
    assert.equal(fs.readFileSync(lockC.path, "utf8"), stolenRaw);
    fs.rmSync(lockC.path, { force: true }); // 模拟新持有者自行释放
    const reacquired = acquireMaintenanceLock(baseC);
    assert.notEqual(reacquired.token, lockC.token);
    assert.equal(reacquired.check(), true);
    assert.equal(reacquired.release(), true);
    assert.deepEqual(fs.readdirSync(baseC), []);

    // (4) 锁被外部删除：release 报 LOCK_LOST 并清除待释放记录；之后其他持有者可获取，本进程也可再次获取。
    const baseD = path.join(base, "deleted");
    const lockD = acquireMaintenanceLock(baseD);
    fs.rmSync(lockD.path, { force: true });
    assert.throws(() => lockD.release(), (error) => error.code === "LOCK_LOST");
    const freshD = acquireMaintenanceLock(baseD);
    assert.notEqual(freshD.token, lockD.token);
    assert.equal(freshD.release(), true);
    assert.deepEqual(fs.readdirSync(baseD), []);
  });
});

test("锁被外部删除或替换为目录：check 抛 LOCK_LOST；对缺失/异常的锁 release 报 LOCK_LOST 且不重建不误删", () => {
  withTempBase((base) => {
    // (1) 锁文件被外部删除。
    const lock = acquireMaintenanceLock(path.join(base, "missing"));
    fs.rmSync(lock.path);
    assert.throws(() => lock.check(), (error) => error.code === "LOCK_LOST");
    assert.throws(() => lock.release(), (error) => error.code === "LOCK_LOST" && /已不存在|无法确认/.test(error.message));
    assert.equal(fs.existsSync(lock.path), false, "release 不得重新创建已丢失的锁");
    // 归属已失的终态之后，再 release 仍抛同一个 LOCK_LOST，不会去碰这个路径。
    assert.throws(() => lock.release(), (error) => error.code === "LOCK_LOST");
    assert.equal(fs.existsSync(lock.path), false);
    // 目录路径仍然可以被新的持有者正常占用（不残留 pending 阻挡）。
    const reacquired = acquireMaintenanceLock(path.join(base, "missing"));
    assert.equal(reacquired.release(), true);

    // (2) 持有的锁文件被外部换成同名目录。
    const lock2 = acquireMaintenanceLock(path.join(base, "as-dir"));
    fs.rmSync(lock2.path);
    fs.mkdirSync(lock.path);
    fs.mkdirSync(lock2.path);
    assert.throws(() => lock2.check(), (error) => error.code === "LOCK_LOST");
    assert.throws(() => lock2.release(), (error) => error.code === "LOCK_LOST");
    assert.throws(() => lock2.release(), (error) => error.code === "LOCK_LOST", "终态后再 release 仍报 LOCK_LOST");
    assert.equal(fs.statSync(lock2.path).isDirectory(), true, "同名目录不被删除");
    fs.rmdirSync(lock2.path);
    // 目录移走后，该 base 不再被 pending 记录挡住。
    const afterDir = acquireMaintenanceLock(path.join(base, "as-dir"));
    assert.equal(afterDir.release(), true);
  });
});

test("外部把陈旧锁直接替换为符号链接/目录时 acquire 拒绝接管（MAINTENANCE_BUSY）", () => {
  withTempBase((base) => {
    // 目录占位。
    fs.mkdirSync(lockPathOf(base));
    assert.throws(() => acquireMaintenanceLock(base, { kill: deadKill, birth: () => NaN }), (error) => error.code === "MAINTENANCE_BUSY" && /不是普通文件/.test(error.message));
    fs.rmdirSync(lockPathOf(base));
    // 符号链接占位（Windows 上无权限时跳过该子断言）。
    const target = path.join(base, "target.json");
    fs.writeFileSync(target, JSON.stringify(staleOwner({ host: "foreign-host" })));
    try {
      fs.symlinkSync(target, lockPathOf(base));
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) throw error;
      return;
    }
    assert.throws(() => acquireMaintenanceLock(base, { kill: deadKill, birth: () => NaN }), (error) => error.code === "MAINTENANCE_BUSY" && /不是普通文件/.test(error.message));
    assert.equal(fs.lstatSync(lockPathOf(base)).isSymbolicLink(), true, "符号链接不被删除");
    fs.unlinkSync(lockPathOf(base));
  });
});

// ───────────────────────────── 注入 io 与纯函数 ─────────────────────────────

test("注入 io：now / pid / hostname 进入 owner 与锁文件；fs 可完全注入", () => {
  withTempBase((base) => {
    const lock = acquireMaintenanceLock(base, {
      now: () => 1234567890,
      pid: 4242,
      hostname: "fake-host",
      kill: () => true,
      birth: () => NaN,
    });
    assert.deepEqual(lock.owner, { schema: 1, host: "fake-host", pid: 4242, createdAt: 1234567890, token: lock.token });
    assert.deepEqual(JSON.parse(fs.readFileSync(lock.path, "utf8")), lock.owner);
    assert.equal(lock.check(), true);
    // 这份锁的 host 不是本机，另一个“真实 host”的实例不能接管它。
    assert.throws(() => acquireMaintenanceLock(base), (error) => error.code === "MAINTENANCE_BUSY");
    assert.equal(lock.release(), true);
    // fs 完全注入：记录调用即可（自定义内存 fs 的最小子集）。
    const calls = [];
    const fakeFs = {
      mkdirSync(dir) { calls.push(["mkdir", dir]); },
      unlinkSync(p) { calls.push(["unlink", p]); },
      openSync(p, flag) { calls.push(["open", p, flag]); return 7; },
      writeFileSync(fd) { calls.push(["write", fd]); },
      fsyncSync(fd) { calls.push(["fsync", fd]); },
      closeSync(fd) { calls.push(["close", fd]); },
      linkSync(from, to) { calls.push(["link", from, to]); },
      lstatSync() { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
      readFileSync() { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
    };
    const viaFake = acquireMaintenanceLock(path.join(base, "virtual"), { fs: fakeFs, fsync: false, pid: 7, hostname: "mem-host" });
    assert.equal(viaFake.owner.host, "mem-host");
    assert.equal(viaFake.owner.pid, 7);
    assert.ok(calls.some(([name]) => name === "mkdir"));
    assert.ok(calls.some(([name, , flag]) => name === "open" && flag === "wx"));
    assert.ok(calls.some(([name]) => name === "link"));
    assert.ok(calls.some(([name]) => name === "fsync") === false, "fsync:false 不调用 fsyncSync");
    assert.ok(calls.some(([name, p]) => name === "unlink" && String(p).includes(".maintenance-")), "临时 stage 总会被清理");
  });
});

test("isOwnerDead 纯函数：仅同主机且 ESRCH 或 birth > createdAt+2000 才为 true", () => {
  const owner = { schema: 1, host: HOST, pid: 999993, createdAt: 1_000_000, token: "x" };
  assert.equal(isOwnerDead(owner, { hostname: HOST, kill: deadKill, birth: () => NaN }), true);
  assert.equal(isOwnerDead(owner, { hostname: HOST, kill: () => true, birth: () => 1_002_001 }), true);
  assert.equal(isOwnerDead(owner, { hostname: HOST, kill: () => true, birth: () => 1_002_000 }), false);
  assert.equal(isOwnerDead(owner, { hostname: "other", kill: deadKill, birth: () => NaN }), false, "跨主机永不判死");
  assert.equal(isOwnerDead(owner, { hostname: HOST, kill: () => { throw Object.assign(new Error("no"), { code: "EPERM" }); }, birth: () => NaN }), false);
  for (const bad of [null, undefined, { ...owner, pid: 0 }, { ...owner, pid: -1 }, { ...owner, pid: "999993" }, { ...owner, pid: 1.5 }]) {
    assert.equal(isOwnerDead(bad, { hostname: HOST, kill: deadKill, birth: () => NaN }), false, `畸形 owner ${JSON.stringify(bad)} 不判死`);
  }
  // createdAt 非数字：即便存活且 birth 为数字也不能证明 pid 复用。
  assert.equal(isOwnerDead({ ...owner, createdAt: "yesterday" }, { hostname: HOST, kill: () => true, birth: () => 9e15 }), false);
  // 默认 hostname 取 os.hostname()。
  assert.equal(isOwnerDead(owner, { kill: deadKill, birth: () => NaN }), true);
});

test("parseLockOwner：解析合法 JSON，畸形/非对象归一为 null 或空字段", () => {
  assert.equal(parseLockOwner("not json"), null);
  assert.equal(parseLockOwner(""), null);
  // 非对象标量（数字/布尔/字符串）经 JSON.parse 后再被 normalizeOwner 判为非对象 → null。
  for (const scalar of ["123", "true", "\"str\""]) {
    assert.equal(parseLockOwner(scalar), null, `标量 ${scalar} 不是 owner 对象`);
  }
  // 数组是对象：归一成只有 5 个空字段的 owner（不会带上数组内容作为宿主字段），且 isOwnerDead 永不判死。
  for (const arrayRaw of ["[1,2]", "[]"]) {
    const arr = parseLockOwner(arrayRaw);
    assert.deepEqual(Object.keys(arr).sort(), ["createdAt", "host", "pid", "schema", "token"]);
    assert.equal(arr.host, "");
    assert.equal(arr.token, "");
    assert.equal(arr.schema, undefined);
    assert.equal(arr.pid, undefined);
    assert.equal(isOwnerDead(arr, { hostname: HOST, kill: deadKill, birth: () => NaN }), false, "数组归一出的空字段 owner 永不判死");
  }
  // null / 空串 / 非法 JSON 由 normalizeOwner 的 undefined 判断或 JSON.parse 抛错 → null。
  assert.equal(parseLockOwner("null"), null);
  assert.equal(parseLockOwner("undefined"), null, "JSON 字符串不是 owner 对象");
  assert.deepEqual(parseLockOwner(JSON.stringify({ schema: 1, host: "h", pid: 5, createdAt: 9, token: "t" })), { schema: 1, host: "h", pid: 5, createdAt: 9, token: "t" });
  assert.deepEqual(parseLockOwner(JSON.stringify({ schema: 1, host: 42, pid: 5, createdAt: 9, token: null })), { schema: 1, host: "", pid: 5, createdAt: 9, token: "" });
  // 缺字段的对象归一为默认值；schema 等字段是否正确由 isOwnerDead / stale 判定负责。
  assert.deepEqual(parseLockOwner("{}"), { schema: undefined, host: "", pid: undefined, createdAt: undefined, token: "" });
  assert.deepEqual(parseLockOwner(JSON.stringify({ schema: 1, host: "h", pid: 5, createdAt: 9, token: "t", extra: "ignored" })), { schema: 1, host: "h", pid: 5, createdAt: 9, token: "t" });
});

// ───────────────────────────── 释放失败后的重试（pendingReleases） ─────────────────────────────

test("release 暂时失败（EPERM/EBUSY）后保留旧锁并抛 LOCK_LOST；下一次 acquire 先重试释放再成功获取", () => {
  withTempBase((base) => {
    let failuresLeft = 3; // release 最多尝试 3 次，全部失败
    const flakyFs = {
      ...fs,
      unlinkSync(p, ...rest) {
        if (p === lockPathOf(base) && failuresLeft > 0) {
          failuresLeft -= 1;
          const error = new Error("file is busy");
          error.code = "EPERM";
          throw error;
        }
        return fs.unlinkSync(p, ...rest);
      },
    };
    const first = acquireMaintenanceLock(base, { fs: flakyFs });
    assert.throws(
      () => first.release(),
      (error) => error.code === "LOCK_LOST" && /释放锁失败|无法确认/.test(error.message),
      "三次释放都失败时应报 LOCK_LOST（不清除待释放记录）",
    );
    // 释放失败后旧锁仍保留，并且仍属于 first。
    assert.equal(fs.existsSync(first.path), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(first.path, "utf8")), first.owner);
    assert.equal(first.check(), true);
    // 下一次 acquire（此时 unlink 已恢复正常）：pending 重试释放成功，随后应顺利取得新锁。
    let second;
    try {
      second = acquireMaintenanceLock(base);
    } catch (error) {
      if (error.code === "MAINTENANCE_BUSY") {
        assert.fail("pending release 重试已成功移除旧锁，不应再报 MAINTENANCE_BUSY（见 lib/maintenance-lock.js:145-154 把 release() 的 true 当错误）");
      }
      throw error;
    }
    assert.notEqual(second.token, first.token);
    assert.equal(second.check(), true);
    assert.deepEqual(fs.readdirSync(base), [MAINTENANCE_LOCK_FILE], "重试成功后只应留下新锁");
    assert.equal(second.release(), true);
    assert.deepEqual(fs.readdirSync(base), []);
  });
});
