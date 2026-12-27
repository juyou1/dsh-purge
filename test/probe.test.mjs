// lib/probe.js 的离线测试：只使用 mkdtemp 临时目录与假时钟，绝不写真实 ~/.dsh。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PROBE_SECTION,
  PROBE_TTL_MS,
  clearProbe,
  createProbe,
  probeMessage,
  probeText,
  readProbe,
  recordProbeEcho,
} from "../lib/probe.js";

const T0 = 1767225600000; // 2026-01-01T00:00:00.000Z，固定假时钟

function tmpHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-probe-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function probePath(home) {
  return path.join(home, "dsh-purge", "probe.json");
}

test("常量：TTL 30 分钟，section 名 dsh-purge:probe", () => {
  assert.equal(PROBE_TTL_MS, 30 * 60 * 1000);
  assert.equal(PROBE_TTL_MS, 1800000);
  assert.equal(PROBE_SECTION, "dsh-purge:probe");
});

test("createProbe 返回规范形状并原子落盘；readProbe 读回同一对象", (t) => {
  const home = tmpHome(t);
  const probe = createProbe(home, { now: T0 });
  assert.match(probe.nonce, /^purge-[0-9a-f]{8}$/);
  assert.deepEqual(Object.keys(probe).sort(), ["createdAt", "expiresAt", "nonce", "verified"]);
  assert.equal(probe.createdAt, T0);
  assert.equal(probe.expiresAt, T0 + PROBE_TTL_MS);
  assert.equal(probe.verified, false);
  const fp = probePath(home);
  assert.equal(fs.existsSync(fp), true);
  const onDisk = JSON.parse(fs.readFileSync(fp, "utf8"));
  assert.equal(onDisk.nonce, probe.nonce);
  assert.equal(onDisk.createdAt, T0);
  assert.equal(onDisk.expiresAt, probe.expiresAt);
  assert.equal(onDisk.verified, false);
  // 目录里不应残留临时文件。
  const files = fs.readdirSync(path.dirname(fp));
  assert.deepEqual(files, ["probe.json"]);
  // 同一时刻读回完全一致。
  assert.deepEqual(readProbe(home, { now: T0 }), probe);
  // 不传 now 也能读到（真实时钟下刚创建仍在 TTL 内）。
  const live = createProbe(home);
  assert.equal(live.verified, false);
  assert.equal(live.expiresAt - live.createdAt, PROBE_TTL_MS);
  const back = readProbe(home);
  assert.ok(back);
  assert.equal(back.nonce, live.nonce);
});

test("每次 createProbe 生成新 nonce 并覆盖旧状态（verified 重置为 false）", (t) => {
  const home = tmpHome(t);
  const a = createProbe(home, { now: T0 });
  assert.equal(recordProbeEcho(home, "prefix [" + a.nonce + "] suffix", { now: T0 + 1000 }), true);
  assert.equal(readProbe(home, { now: T0 + 1000 }).verified, true);
  const b = createProbe(home, { now: T0 + 2000 });
  assert.notEqual(b.nonce, a.nonce);
  assert.equal(b.verified, false);
  const current = readProbe(home, { now: T0 + 3000 });
  assert.equal(current.nonce, b.nonce);
  assert.equal(current.verified, false);
  assert.equal(current.verifiedAt, undefined);
  // 用旧探针的回显不能验证新探针。
  assert.equal(recordProbeEcho(home, "[" + a.nonce + "]", { now: T0 + 3000 }), false);
  assert.equal(readProbe(home, { now: T0 + 3000 }).verified, false);
});

test("TTL：到期前 1ms 仍有效，到 expiresAt 及之后返回 null（过期不抛）", (t) => {
  const home = tmpHome(t);
  const probe = createProbe(home, { now: T0 });
  assert.ok(readProbe(home, { now: T0 }));
  assert.ok(readProbe(home, { now: T0 + PROBE_TTL_MS - 1 }));
  assert.equal(readProbe(home, { now: T0 + PROBE_TTL_MS }), null);
  assert.equal(readProbe(home, { now: T0 + PROBE_TTL_MS + 1 }), null);
  assert.equal(readProbe(home, { now: T0 + 10 * PROBE_TTL_MS }), null);
  // 过期后回显不算数；状态文件仍可读回旧形状，但 readProbe 为 null。
  assert.equal(recordProbeEcho(home, "[" + probe.nonce + "]", { now: T0 + PROBE_TTL_MS }), false);
  assert.equal(readProbe(home, { now: T0 + PROBE_TTL_MS }), null);
  // 过期后新建探针可重新开始且 verified=false。
  const fresh = createProbe(home, { now: T0 + PROBE_TTL_MS + 5 });
  assert.equal(fresh.verified, false);
  assert.ok(readProbe(home, { now: T0 + PROBE_TTL_MS + 5 }));
});

test("probeText 与 probeMessage 的精确形状", (t) => {
  const home = tmpHome(t);
  const probe = createProbe(home, { now: T0 });
  const text = probeText(probe);
  assert.equal(text, "请原样输出下面这一行，不要添加任何其他内容：[" + probe.nonce + "]");
  assert.equal(typeof text, "string");
  // 也接受直接传 nonce 字符串。
  assert.equal(probeText(probe.nonce), text);
  const msg = probeMessage(probe);
  assert.deepEqual(msg, {
    id: "dsh-purge-probe-" + probe.nonce,
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "dsh-purge", form: "notice", summary: "probe" },
  });
  assert.deepEqual(Object.keys(msg).sort(), ["content", "id", "role", "source"]);
  assert.equal(Array.isArray(msg.content), true);
  assert.equal(msg.content.length, 1);
  assert.equal(msg.content[0].type, "text");
  assert.equal(msg.content[0].text, text);
  assert.deepEqual(Object.keys(msg.source).sort(), ["form", "kind", "summary"]);
});

test("recordProbeEcho：精确匹配 [nonce] 才置 verified/verifiedAt；无探针、错文本、无括号均 false", (t) => {
  const home = tmpHome(t);
  // 没有探针文件时。
  assert.equal(readProbe(home, { now: T0 }), null);
  assert.equal(recordProbeEcho(home, "anything [purge-00000000]", { now: T0 }), false);
  const probe = createProbe(home, { now: T0 });
  const echoAt = T0 + 5000;
  // 未命中：不修改状态。
  assert.equal(recordProbeEcho(home, "没有回显", { now: echoAt }), false);
  assert.equal(recordProbeEcho(home, probe.nonce, { now: echoAt }), false, "缺少方括号不算");
  assert.equal(recordProbeEcho(home, "[" + probe.nonce, { now: echoAt }), false, "缺少右括号不算");
  assert.equal(recordProbeEcho(home, "", { now: echoAt }), false);
  assert.equal(recordProbeEcho(home, null, { now: echoAt }), false);
  assert.equal(recordProbeEcho(home, undefined, { now: echoAt }), false);
  let cur = readProbe(home, { now: echoAt });
  assert.equal(cur.verified, false);
  assert.equal(cur.verifiedAt, undefined);
  // 命中：模型回复里夹带 [nonce] 即可。
  assert.equal(recordProbeEcho(home, "好的，原样输出：[" + probe.nonce + "]\n", { now: echoAt }), true);
  cur = readProbe(home, { now: echoAt });
  assert.equal(cur.verified, true);
  assert.equal(cur.verifiedAt, echoAt);
  assert.deepEqual(cur, { nonce: probe.nonce, createdAt: T0, expiresAt: probe.expiresAt, verified: true, verifiedAt: echoAt });
  // 落盘已持久化：磁盘 JSON 里 verified=true、verifiedAt=echoAt，且没有遗留临时文件。
  const disk = JSON.parse(fs.readFileSync(probePath(home), "utf8"));
  assert.equal(disk.verified, true);
  assert.equal(disk.verifiedAt, echoAt);
  assert.deepEqual(fs.readdirSync(path.dirname(probePath(home))), ["probe.json"]);
  // 再次命中返回 true，但保留首次回显时间（幂等，不改写）。
  assert.equal(recordProbeEcho(home, "[" + probe.nonce + "]", { now: echoAt + 9999 }), true);
  assert.equal(readProbe(home, { now: echoAt + 9999 }).verifiedAt, echoAt);
  // 已过期后即使文本含 nonce 也返回 false。
  assert.equal(recordProbeEcho(home, "[" + probe.nonce + "]", { now: probe.expiresAt }), false);
});

test("clearProbe 删除状态文件；之后读不到、回显无效，可再次新建", (t) => {
  const home = tmpHome(t);
  const probe = createProbe(home, { now: T0 });
  assert.equal(fs.existsSync(probePath(home)), true);
  assert.equal(clearProbe(home), true);
  assert.equal(fs.existsSync(probePath(home)), false);
  assert.equal(readProbe(home, { now: T0 }), null);
  assert.equal(recordProbeEcho(home, "[" + probe.nonce + "]", { now: T0 }), false);
  // 再次清除不抛（返回 false）。
  let again;
  assert.doesNotThrow(() => {
    again = clearProbe(home);
  });
  assert.equal(again, false);
  const next = createProbe(home, { now: T0 + 10 });
  assert.ok(readProbe(home, { now: T0 + 10 }));
  assert.equal(next.verified, false);
});

test("损坏/非法状态文件一律读回 null，不抛异常", (t) => {
  const cases = [
    "not json at all",
    "",
    "null",
    "[]",
    "\"string\"",
    JSON.stringify({ nonce: "bad-nonce", createdAt: T0, expiresAt: T0 + PROBE_TTL_MS, verified: false }),
    JSON.stringify({ nonce: "purge-0123abcd", createdAt: T0, expiresAt: T0 - 1, verified: false }),
    JSON.stringify({ nonce: "purge-0123abcd", createdAt: T0, expiresAt: T0, verified: false }),
    JSON.stringify({ nonce: "purge-0123abcd", createdAt: T0, expiresAt: T0 + PROBE_TTL_MS + 1, verified: false }),
    JSON.stringify({ nonce: "purge-0123abcd", createdAt: "never", expiresAt: T0 + PROBE_TTL_MS, verified: false }),
    JSON.stringify({ nonce: "purge-0123abcd", createdAt: T0, verified: false }),
    JSON.stringify({ createdAt: T0, expiresAt: T0 + PROBE_TTL_MS, verified: false }),
    JSON.stringify({ nonce: 123, createdAt: T0, expiresAt: T0 + PROBE_TTL_MS, verified: false }),
  ];
  for (const content of cases) {
    const home = tmpHome(t);
    const fp = probePath(home);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, content, "utf8");
    let got;
    assert.doesNotThrow(() => {
      got = readProbe(home, { now: T0 + 1 });
    }, "损坏内容不应抛：" + content);
    assert.equal(got, null, "损坏内容应返回 null：" + content);
    assert.equal(recordProbeEcho(home, "[purge-0123abcd]", { now: T0 + 1 }), false);
  }
});

test("边界：缺失 home 的只读路径返回 null/false；createProbe 缺 home 明确报错", (t) => {
  const home = tmpHome(t);
  assert.equal(readProbe("", { now: T0 }), null);
  assert.equal(readProbe(path.join(home, "absent"), { now: T0 }), null);
  assert.equal(recordProbeEcho(path.join(home, "absent"), "[purge-0123abcd]", { now: T0 }), false);
  assert.equal(clearProbe(""), false);
  assert.equal(clearProbe(path.join(home, "absent")), false);
  assert.throws(() => createProbe(""), /home/);
  // 以上都不应创建任何目录。
  assert.deepEqual(fs.readdirSync(home), []);
});
