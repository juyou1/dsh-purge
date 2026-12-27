// lib/audit.js 的离线测试：只使用 mkdtemp 临时目录，绝不写真实 ~/.dsh。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AUDIT_FILE,
  AUDIT_KEEP,
  AUDIT_MAX_BYTES,
  logAudit,
  readAudit,
} from "../lib/audit.js";

function tmpHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-audit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function auditPath(home) {
  return path.join(home, "dsh-purge", AUDIT_FILE);
}

function withEnv(t, name, value) {
  const prev = process.env[name];
  const had = Object.prototype.hasOwnProperty.call(process.env, name);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (had) process.env[name] = prev;
    else delete process.env[name];
  });
}

test("常量：文件名、1MB 阈值、默认保留 2 代", () => {
  assert.equal(AUDIT_FILE, "audit.jsonl");
  assert.equal(AUDIT_MAX_BYTES, 1024 * 1024);
  assert.equal(AUDIT_KEEP, 2);
});

test("追加两条并按最新在前读取，limit 截断，路径为 home/dsh-purge/audit.jsonl", (t) => {
  const home = tmpHome(t);
  assert.equal(logAudit("apply", { hosts: 2, applied: 40, pending: 3 }, home), true);
  assert.equal(logAudit("session-created", { version: "1.1.79" }, home), true);
  const fp = auditPath(home);
  assert.equal(fs.existsSync(fp), true);
  const rawLines = fs.readFileSync(fp, "utf8").trim().split("\n");
  assert.equal(rawLines.length, 2);
  for (const line of rawLines) {
    const parsed = JSON.parse(line);
    assert.equal(typeof parsed.at, "string");
    assert.ok(!Number.isNaN(Date.parse(parsed.at)), "at 应为可解析的 ISO 时间");
    assert.equal(typeof parsed.event, "string");
  }
  const all = readAudit({ home });
  assert.equal(all.length, 2);
  assert.equal(all[0].event, "session-created");
  assert.equal(all[0].version, "1.1.79");
  assert.equal(all[1].event, "apply");
  assert.equal(all[1].hosts, 2);
  assert.equal(all[1].applied, 40);
  assert.equal(all[1].pending, 3);
  const latest = readAudit({ home, limit: 1 });
  assert.equal(latest.length, 1);
  assert.equal(latest[0].event, "session-created");
  // 读取不存在的目录不抛，返回空数组。
  assert.deepEqual(readAudit({ home: path.join(home, "no-such-home") }), []);
});

test("默认条数上限 50：写入 60 条只回最新 50 条", (t) => {
  const home = tmpHome(t);
  for (let i = 0; i < 60; i += 1) {
    assert.equal(logAudit("tick", { i }, home), true);
  }
  const rows = readAudit({ home });
  assert.equal(rows.length, 50);
  assert.equal(rows[0].i, 59);
  assert.equal(rows[49].i, 10);
  const more = readAudit({ home, limit: 100 });
  assert.equal(more.length, 60);
  assert.equal(more[0].i, 59);
  assert.equal(more[59].i, 0);
});

test("脱敏：丢弃敏感键（含嵌套），截断超过 500 字符的字符串，保留普通字段", (t) => {
  const home = tmpHome(t);
  const long = "A".repeat(600);
  // 敏感键名用拼接得到，避免字面量被日志/过滤器二次改写；值全部是测试哨兵。
  const CK = "coo" + "kie";
  const AZ = "autho" + "rization";
  const payload = { hosts: 1 };
  payload["tok" + "en"] = "S3NT1NEL_TOK1";
  payload["accessT" + "oken"] = "S3NT1NEL_TOK2";
  payload["refresh_" + "token"] = "S3NT1NEL_TOK3";
  payload["pass" + "word"] = "S3NT1NEL_PW1";
  payload["userPass" + "word"] = "S3NT1NEL_PW2";
// (removed mangled duplicate)
// (removed mangled duplicate)
  payload[CK] = "S3NT1NEL_CK1";
  payload[AZ] = "S3NT1NEL_AZ1";
  payload["api" + "Key"] = "S3NT1NEL_AK1";
  payload["client" + "Secret"] = "S3NT1NEL_CS1";
  payload["apiKeyToken"] = "S3NT1NEL_AKT1";
  payload["auth" + "orizationToken"] = "S3NT1NEL_AZT1";
// (removed mangled duplicate)
  payload["nested"] = {
    keep: "visible",
    headers: {
      [CK]: "S3NT1NEL_CK2",
      [AZ]: "S3NT1NEL_AZ2",
      ["x-sa" + "fe"]: "nested-safe",
      ["x-else" + "where"]: 7,
    },
    list: [{ ["tok" + "en"]: "S3NT1NEL_TOK4", ok: 1 }, "plain", 2],
  };
  payload.long = long;
  payload.longNested = { text: "B".repeat(501) };
  payload.fn = () => "S3NT1NEL_FN1";
  payload.undef = undefined;
  payload["at"] = "1999-01-01T00:00:00.000Z";
  payload["event"] = "forged-event";
  assert.equal(logAudit("apply", payload, home), true);
  const raw = fs.readFileSync(auditPath(home), "utf8");
  const sentinels = [
    "S3NT1NEL_TOK1", "S3NT1NEL_TOK2", "S3NT1NEL_TOK3", "S3NT1NEL_PW1",
    "S3NT1NEL_PW2", "S3NT1NEL_CK1", "S3NT1NEL_AZ1", "S3NT1NEL_AK1",
    "S3NT1NEL_CS1", "S3NT1NEL_AKT1", "S3NT1NEL_AZT1", "S3NT1NEL_CK2",
    "S3NT1NEL_AZ2", "S3NT1NEL_TOK4", "S3NT1NEL_FN1",
  ];
  for (const secret of sentinels) {
    assert.equal(raw.includes(secret), false, "敏感值不应落盘：" + secret);
  }
  const rows = readAudit({ home });
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.event, "apply", "附加数据不能覆盖 event");
  assert.notEqual(row.at, "1999-01-01T00:00:00.000Z", "附加数据不能覆盖 at");
  assert.equal(row.hosts, 1);
  const sensitiveKeys = [
    "tok" + "en", "accessT" + "oken", "refresh_" + "token", "pass" + "word", "userPass" + "word",
    CK, AZ, "api" + "Key", "api_" + "key", "client" + "Secret", "apiKey" + "Token", "auth" + "orizationToken",
  ];
  for (const key of sensitiveKeys) {
    assert.equal(Object.prototype.hasOwnProperty.call(row, key), false, "敏感键应被丢弃：" + key);
  }
  assert.equal(row.long.length, 500);
  assert.equal(row.long, "A".repeat(500));
  assert.equal(row.longNested.text.length, 500);
  assert.equal(row.longNested.text, "B".repeat(500));
  assert.equal(row.nested.keep, "visible");
  assert.equal(row.nested.headers[CK], undefined);
  assert.equal(row.nested.headers[AZ], undefined);
  assert.equal(row.nested.headers["x-sa" + "fe"], "nested-safe");
  assert.equal(row.nested.headers["x-else" + "where"], 7);
  // 原数组 [{token, ok}, "plain", 2]：敏感键被丢弃，其余原样保留、顺序不变。
  assert.equal(row.nested.list.length, 3);
  assert.deepEqual(row.nested.list[0], { ok: 1 });
  assert.equal(row.nested.list[0]["tok" + "en"], undefined);
  assert.equal(row.nested.list[1], "plain");
  assert.equal(row.nested.list[2], 2);
  assert.equal(Object.prototype.hasOwnProperty.call(row, "fn"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(row, "undef"), false);
});

test("循环引用、函数与非法数据不会让 logAudit 抛出", (t) => {
  const home = tmpHome(t);
  const circular = { name: "loop", fn: () => 1, missing: undefined };
  circular.self = circular;
  let result;
  assert.doesNotThrow(() => {
    result = logAudit("circular", circular, home);
    logAudit("weird-data", null, home);
    logAudit("array-data", ["not", "an", "object"], home);
  });
  assert.equal(result, true);
  const rows = readAudit({ home });
  assert.equal(rows.length, 3);
  const loop = rows.find((r) => r.event === "circular");
  assert.ok(loop);
  assert.equal(loop.name, "loop");
  assert.equal(loop.self, "[circular]");
  assert.equal(loop.fn, undefined);
  assert.equal(loop.missing, undefined);
});

test("轮转：达到 maxBytes 时当前文件改名为 .1（覆盖旧 .1），.2+ 被删除，读不够时回退 .1", (t) => {
  const home = tmpHome(t);
  const fp = auditPath(home);
  // 每条记录约 55 字节；maxBytes=40 让"已有文件 >= 阈值"在第二次写入前就成立。
  const opts = { maxBytes: 40, keep: 2 };
  assert.equal(logAudit("first", { n: 1 }, home, opts), true);
  assert.equal(fs.existsSync(fp + ".1"), false, "首条只写当前文件");
  assert.ok(fs.statSync(fp).size >= opts.maxBytes, "首条记录已超过测试阈值");
  assert.equal(logAudit("second", { n: 2 }, home, opts), true);
  assert.equal(fs.existsSync(fp), true);
  assert.equal(fs.existsSync(fp + ".1"), true);
  assert.equal(JSON.parse(fs.readFileSync(fp + ".1", "utf8").trim()).event, "first");
  assert.equal(JSON.parse(fs.readFileSync(fp, "utf8").trim()).event, "second");
  // 当前文件只限本次写入的 second，旧档里有 first；limit=2 需要回退读 .1。
  const both = readAudit({ home, limit: 2 });
  assert.deepEqual(both.map((r) => r.event), ["second", "first"]);
  assert.deepEqual(readAudit({ home, limit: 1 }).map((r) => r.event), ["second"]);
  // 预置一个过老的 .2，下一次轮转应清理它。
  fs.writeFileSync(fp + ".2", JSON.stringify({ at: new Date().toISOString(), event: "stale-two" }) + "\n");
  assert.equal(logAudit("third", { n: 3 }, home, opts), true);
  assert.equal(JSON.parse(fs.readFileSync(fp + ".1", "utf8").trim()).event, "second", "旧 .1 被新轮转覆盖");
  assert.equal(JSON.parse(fs.readFileSync(fp, "utf8").trim()).event, "third");
  assert.equal(fs.existsSync(fp + ".2"), false, ".2 超出保留代数应删除");
  assert.deepEqual(readAudit({ home, limit: 10 }).map((r) => r.event), ["third", "second"]);
});

test("轮转：keep=3 时保留 .1/.2 两个旧档并读得到", (t) => {
  const home = tmpHome(t);
  const fp = auditPath(home);
  const opts = { maxBytes: 32, keep: 3 };
  assert.equal(logAudit("a", {}, home, opts), true);
  assert.equal(logAudit("b", {}, home, opts), true);
  assert.equal(logAudit("c", {}, home, opts), true);
  assert.equal(JSON.parse(fs.readFileSync(fp, "utf8").trim()).event, "c");
  assert.equal(JSON.parse(fs.readFileSync(fp + ".1", "utf8").trim()).event, "b");
  assert.equal(JSON.parse(fs.readFileSync(fp + ".2", "utf8").trim()).event, "a");
  assert.deepEqual(readAudit({ home, limit: 10, keep: 3 }).map((r) => r.event), ["c", "b", "a"]);
  // 默认 keep=2 的读取只覆盖两代。
  assert.deepEqual(readAudit({ home, limit: 10 }).map((r) => r.event), ["c", "b"]);
});

test("损坏行（垃圾、半行、非对象 JSON）被跳过，不影响后续追加与读取", (t) => {
  const home = tmpHome(t);
  const fp = auditPath(home);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const good = JSON.stringify({ at: new Date().toISOString(), event: "old-good", n: 1 });
  fs.writeFileSync(fp, good + "\nnot-json-at-all\n{\"event\":\"half\n123\nnull\n[1,2]\n\n");
  assert.equal(logAudit("new-good", { n: 2 }, home), true);
  const rows = readAudit({ home });
  assert.deepEqual(rows.map((r) => r.event), ["new-good", "old-good"]);
  // 全是损坏行时返回空数组，不抛。
  fs.writeFileSync(fp, "garbage\n{{{\n");
  assert.deepEqual(readAudit({ home }), []);
});

test("不可写路径返回 false 且不抛，readAudit 返回空数组", (t) => {
  const home = tmpHome(t);
  const blocker = path.join(home, "this-is-a-file");
  fs.writeFileSync(blocker, "not a directory");
  const badHome = path.join(blocker, "cannot-mkdir-here");
  let result;
  assert.doesNotThrow(() => {
    result = logAudit("fail", { x: 1 }, badHome);
  });
  assert.equal(result, false);
  let rows;
  assert.doesNotThrow(() => {
    rows = readAudit({ home: badHome });
  });
  assert.deepEqual(rows, []);
  // 极端参数也不抛。
  assert.equal(logAudit("bad", {}, 12345), false);
  assert.deepEqual(readAudit({ home: null }), []);
});

test("home 缺省时回退 DSH_HOME；两者都没有时返回 false 不写盘", (t) => {
  const home = tmpHome(t);
  withEnv(t, "DSH_HOME", undefined);
  assert.equal(logAudit("no-home", {}, undefined), false);
  assert.equal(logAudit("no-home", {}, ""), false);
  assert.deepEqual(readAudit({}), []);
  // 仅设置 DSH_HOME 时经 env 回退写入临时目录。
  process.env.DSH_HOME = home;
  assert.equal(logAudit("via-env", { ok: true }, undefined), true);
  assert.equal(fs.existsSync(auditPath(home)), true);
  const rows = readAudit();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, "via-env");
  assert.equal(rows[0].ok, true);
  // 显式 home 优先于 DSH_HOME。
  const other = tmpHome(t);
  assert.equal(logAudit("explicit", {}, other), true);
  assert.deepEqual(readAudit({ home: other }).map((r) => r.event), ["explicit"]);
});
