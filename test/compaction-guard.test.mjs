// 离线单测：lib/compaction-guard.js（上下文压缩守卫，默认关）。
// 只使用 mkdtemp 临时 home；不读真实 ~/.dsh，不调用模型，不联网。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  GUARD_MODES,
  GUARD_DEFAULT_MODE,
  GUARD_FILE,
  GUARD_STATE_VERSION,
  GUARD_CLASSES,
  HANDOFF_TRUNCATION_MARK,
  normalizeGuardMode,
  classifyCompactionError,
  createCompactionGuard,
  extractHandoff,
  installCompactionGuard,
} from "../lib/compaction-guard.js";

/** 每个测试独立的临时 home；结束时清理。 */
function withTempHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-guard-"));
  const cleanup = () => fs.rmSync(home, { recursive: true, force: true });
  try {
    const result = fn(home);
    if (result && typeof result.then === "function") return result.finally(cleanup);
    cleanup();
    return result;
  } catch (error) {
    cleanup();
    throw error;
  }
}

const statePath = (home) => path.join(home, "dsh-purge", GUARD_FILE);
const readStateJson = (home) => JSON.parse(fs.readFileSync(statePath(home), "utf8"));

test("常量：默认 off，档位白名单只有 off / observe / auto", () => {
  assert.equal(GUARD_DEFAULT_MODE, "off");
  assert.deepEqual([...GUARD_MODES], ["off", "observe", "auto"]);
  assert.equal(GUARD_FILE, "compaction-guard.json");
  assert.equal(GUARD_STATE_VERSION, 1);
  assert.deepEqual([...GUARD_CLASSES], [
    "content_filter",
    "context_window",
    "max_tokens",
    "rate_limit",
    "aborted",
    "unknown",
  ]);
  assert.equal(HANDOFF_TRUNCATION_MARK, "[…截断]");
});

test("normalizeGuardMode：只接受精确的合法档位字符串，其余一律回落 off", () => {
  assert.equal(normalizeGuardMode("off"), "off");
  assert.equal(normalizeGuardMode("observe"), "observe");
  assert.equal(normalizeGuardMode("auto"), "auto");
  for (const bad of [undefined, null, "", true, false, 1, 0, "ON", "AUTO", "Observe", " observe ", "yes", {}, [], ["auto"]]) {
    assert.equal(normalizeGuardMode(bad), "off", `非法输入 ${JSON.stringify(bad)} 必须回落 off`);
  }
});

test("默认关闭：mode() 为 off，onSummaryError 不记录、不写状态文件", () => {
  withTempHome((home) => {
    const guard = createCompactionGuard({ home });
    assert.equal(guard.mode(), "off");
    const result = guard.onSummaryError({ error: "finish_reason: content_filter", text: "SECRET-CONVERSATION", sessionId: "sess-raw-123" });
    assert.equal(result, false);
    const snap = guard.snapshot();
    assert.equal(snap.mode, "off");
    assert.equal(snap.version, GUARD_STATE_VERSION);
    assert.deepEqual(snap.counts, { content_filter: 0, context_window: 0, max_tokens: 0, rate_limit: 0, aborted: 0, unknown: 0 });
    assert.deepEqual(snap.records, []);
    assert.equal(snap.lastAt, null);
    assert.equal(fs.existsSync(statePath(home)), false, "off 模式不应创建 dsh-purge/ 或状态文件");
    // 状态自省同样全为零。
    const st = guard.status();
    assert.equal(st.enabled, false);
    assert.equal(st.mode, "off");
    assert.equal(st.total, 0);
    assert.equal(st.records, 0);
  });
});

test("默认关闭：即使磁盘上残留 observe/auto 的旧状态文件，也不自行开启、不新增计数", () => {
  withTempHome((home) => {
    fs.mkdirSync(path.join(home, "dsh-purge"), { recursive: true });
    const stale = {
      version: GUARD_STATE_VERSION,
      mode: "auto",
      counts: { content_filter: 2, context_window: 0, max_tokens: 0, rate_limit: 0, aborted: 0, unknown: 1 },
      lastAt: "2026-01-01T00:00:00.000Z",
      records: [{ at: "2026-01-01T00:00:00.000Z", class: "content_filter" }],
    };
    fs.writeFileSync(statePath(home), `${JSON.stringify(stale)}\n`);
    const guard = createCompactionGuard({ home });
    assert.equal(guard.mode(), "off", "未显式传 mode 时不得被旧文件带成 auto");
    assert.equal(guard.onSummaryError({ error: "finish_reason: content_filter" }), false);
    const snap = guard.snapshot();
    assert.equal(snap.mode, "off");
    assert.equal(snap.counts.content_filter, 2, "保留历史计数但不累加");
    assert.equal(snap.counts.unknown, 1);
    assert.equal(snap.records.length, 1);
    assert.deepEqual(readStateJson(home), stale, "off 下不得改写状态文件");
  });
});

test("observe 模式：按 classifyCompactionError 的类别累加匿名计数，并写出一条匿名记录", () => {
  withTempHome((home) => {
    let tick = 0;
    const guard = createCompactionGuard({
      home,
      mode: "observe",
      now: () => Date.UTC(2026, 4, 6, 7, 8, 9) + tick++ * 1000,
    });
    assert.equal(guard.mode(), "observe");
    assert.equal(guard.onSummaryError({ error: "finish_reason: content_filter" }), true);
    guard.onSummaryError({ error: new Error("CONTEXT_WINDOW_EXCEEDED: prompt too long") });
    guard.onSummaryError({ error: "MAX_TOKENS reached while summarizing" });
    guard.onSummaryError({ error: { status: 429, message: "rate limit" } });
    guard.onSummaryError("用户取消了摘要"); // aborted
    guard.onSummaryError("something completely different"); // unknown
    guard.onSummaryError({}); // unknown
    guard.onSummaryError({ error: { cause: { code: "429" } } }); // rate_limit via cause 链
    const snap = guard.snapshot();
    assert.equal(snap.mode, "observe");
    assert.equal(snap.version, GUARD_STATE_VERSION);
    assert.deepEqual(snap.counts, {
      content_filter: 1,
      context_window: 1,
      max_tokens: 1,
      rate_limit: 2,
      aborted: 1,
      unknown: 2,
    });
    assert.equal(snap.records.length, 8);
    assert.deepEqual(snap.records.map((r) => r.class), [
      "content_filter",
      "context_window",
      "max_tokens",
      "rate_limit",
      "aborted",
      "unknown",
      "unknown",
      "rate_limit",
    ]);
    for (const record of snap.records) {
      assert.deepEqual(Object.keys(record).sort(), ["at", "class"], "记录只能有匿名时间和类别");
      assert.ok(!Number.isNaN(Date.parse(record.at)), "at 必须是可解析的时间戳");
    }
    assert.equal(snap.lastAt, "2026-05-06T07:08:16.000Z");
    // 磁盘上的状态与快照一致；文件只有白名单字段。
    const onDisk = readStateJson(home);
    assert.deepEqual(onDisk, snap);
    assert.deepEqual(Object.keys(onDisk).sort(), ["counts", "lastAt", "mode", "records", "version"]);
    const st = guard.status();
    assert.equal(st.enabled, true);
    assert.equal(st.mode, "observe");
    assert.equal(st.total, 8);
    assert.equal(st.records, 8);
    assert.equal(st.lastAt, snap.lastAt);
    assert.equal(st.sharedEngine, false);
  });
});

test("auto 模式同样只累加匿名计数；返回 false 仅出现在 off 或内部异常", () => {
  withTempHome((home) => {
    const guard = createCompactionGuard({ home, mode: "auto", now: () => "2026-02-03T04:05:06.000Z" });
    assert.equal(guard.mode(), "auto");
    assert.equal(guard.onSummaryError({ reason: "aborted by user" }), true);
    assert.equal(guard.onSummaryError({ error: "finish_reason: content_filter" }), true);
    const snap = guard.snapshot();
    assert.equal(snap.mode, "auto");
    assert.deepEqual(snap.counts, { content_filter: 1, context_window: 0, max_tokens: 0, rate_limit: 0, aborted: 1, unknown: 0 });
    // now 返回 Date 实例也能取到 ISO 时间。
    const guard2 = createCompactionGuard({ home, mode: "auto", now: () => new Date("2026-02-03T04:05:06.000Z") });
    guard2.onSummaryError("unknown failure");
    assert.equal(guard2.snapshot().lastAt, "2026-02-03T04:05:06.000Z");
  });
});

test("状态文件不落正文、不落原始 session id、不落错误原文", () => {
  withTempHome((home) => {
    const guard = createCompactionGuard({ home, mode: "observe", now: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
    guard.onSummaryError({
      error: "finish_reason: content_filter while summarizing",
      reason: "rate limit 429 with prompt SECRET-CONVERSATION",
      failure: { message: "SECRET-CONVERSATION" },
      text: "SECRET-CONVERSATION",
      content: "SECRET-CONVERSATION",
      sessionId: "sess-raw-123",
      messages: [{ role: "user", content: "SECRET-CONVERSATION" }],
    });
    guard.onSummaryError({ error: "aborted", prompt: "SECRET-CONVERSATION", sessionId: "sess-raw-123" });
    const raw = fs.readFileSync(statePath(home), "utf8");
    assert.ok(!raw.includes("SECRET-CONVERSATION"), "状态文件不得包含会话正文或错误原文");
    assert.ok(!raw.includes("sess-raw-123"), "状态文件不得包含原始 session id");
    assert.ok(!raw.includes("summarizing"), "状态文件不得包含错误原文片段");
    // 快照/status 的内存对象同样不含任何原始字段。
    const snap = guard.snapshot();
    const serialized = JSON.stringify(snap);
    assert.ok(!serialized.includes("SECRET-CONVERSATION"));
    assert.ok(!serialized.includes("sess-raw-123"));
    assert.equal(guard.status().total, 2);
    assert.deepEqual(snap.counts, { content_filter: 1, context_window: 0, max_tokens: 0, rate_limit: 0, aborted: 1, unknown: 0 });
    // 快照是副本：改动快照不会影响守卫内部状态。
    snap.counts.content_filter = 999;
    snap.records.push({ at: "x", class: "unknown" });
    assert.equal(guard.snapshot().counts.content_filter, 1);
    assert.equal(guard.snapshot().records.length, 2);
  });
});

test("损坏的状态文件（非法 JSON / 半截 / 版本不符 / 形状错误）在重建时被容忍", () => {
  withTempHome((home) => {
    fs.mkdirSync(path.join(home, "dsh-purge"), { recursive: true });
    const file = statePath(home);
    const corruptPayloads = [
      "{ this is not json",
      "",
      "null",
      "[]",
      "123",
      JSON.stringify({ version: 99, mode: "observe", counts: { content_filter: 5 } }),
      JSON.stringify({ version: GUARD_STATE_VERSION, counts: "nope", records: "nope" }),
      JSON.stringify({ version: GUARD_STATE_VERSION, mode: "observe", counts: { content_filter: "SECRET-CONVERSATION" }, records: [null, 1, { at: "x" }, { at: "2026-01-01T00:00:00.000Z", class: "not-a-class" }] }),
    ];
    for (const payload of corruptPayloads) {
      fs.writeFileSync(file, payload);
      const guard = createCompactionGuard({ home, mode: "observe", now: () => "2026-01-01T00:00:00.000Z" });
      assert.equal(guard.mode(), "observe");
      assert.deepEqual(guard.snapshot().counts, { content_filter: 0, context_window: 0, max_tokens: 0, rate_limit: 0, aborted: 0, unknown: 0 }, `损坏载荷 ${JSON.stringify(payload)} 应回退为空白计数`);
      let snap = guard.snapshot();
      for (const record of snap.records) {
        assert.ok(GUARD_CLASSES.includes(record.class));
        assert.equal(typeof record.at, "string");
      }
      assert.ok(!JSON.stringify(snap).includes("SECRET-CONVERSATION"));
      // 损坏后仍可正常记录并重写为合法状态文件。
      assert.equal(guard.onSummaryError("aborted"), true);
      snap = guard.snapshot();
      assert.equal(snap.counts.aborted, 1);
      assert.equal(readStateJson(home).counts.aborted, 1);
    }
    // 白名单清洗：合法版本里混入的正文/原始 session id/未知类别都不会被读回。
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: GUARD_STATE_VERSION,
        mode: "observe",
        counts: { content_filter: 3, injectedClass: 42 },
        lastAt: "2026-01-01T00:00:00.000Z",
        records: [
          { at: "2026-01-01T00:00:00.000Z", class: "aborted", text: "SECRET-CONVERSATION", sessionId: "sess-raw-123" },
          { at: "2026-01-01T00:00:01.000Z", class: "unknown", token: "leak" },
        ],
        sessionId: "sess-raw-123",
      }),
    );
    const cleaned = createCompactionGuard({ home, mode: "observe" });
    const snap = cleaned.snapshot();
    assert.equal(snap.counts.content_filter, 3);
    assert.equal(snap.counts.injectedClass, undefined);
    assert.equal(snap.records.length, 2);
    assert.deepEqual(snap.records.map((r) => r.class), ["aborted", "unknown"]);
    const serialized = JSON.stringify(snap);
    assert.ok(!serialized.includes("SECRET-CONVERSATION"));
    assert.ok(!serialized.includes("sess-raw-123"));
    assert.ok(!serialized.includes("leak"));
    assert.ok(!serialized.includes("sessionId"));
  });
});

test("setMode：归一化切换并持久化；切 off 不再新增计数也不丢历史", () => {
  withTempHome((home) => {
    const guard = createCompactionGuard({ home, mode: "observe", now: () => "2026-01-01T00:00:00.000Z" });
    guard.onSummaryError("aborted");
    assert.equal(guard.setMode("bogus"), "off");
    assert.equal(guard.mode(), "off");
    assert.equal(readStateJson(home).mode, "off");
    assert.equal(guard.onSummaryError("rate limit 429"), false);
    assert.equal(guard.snapshot().counts.aborted, 1, "切到 off 不清除已有计数");
    assert.equal(guard.snapshot().counts.rate_limit, 0);
    // 新实例显式 observe 时沿用已落盘的历史。
    const again = createCompactionGuard({ home, mode: "observe", now: () => "2026-01-01T00:00:01.000Z" });
    assert.equal(again.snapshot().counts.aborted, 1);
    assert.equal(again.snapshot().records.length, 1);
    assert.equal(again.setMode("auto"), "auto");
    assert.equal(readStateJson(home).mode, "auto");
    assert.equal(again.onSummaryError("MAX_TOKENS"), true);
    assert.equal(readStateJson(home).counts.max_tokens, 1);
  });
});

test("记录条数超过 maxRecords 时只保留最近若干条，计数不丢", () => {
  withTempHome((home) => {
    const guard = createCompactionGuard({ home, mode: "observe", maxRecords: 3 });
    for (let i = 0; i < 5; i += 1) {
      assert.equal(guard.onSummaryError(`context length exceeded #${i}`), true);
    }
    const snap = guard.snapshot();
    assert.equal(snap.counts.context_window, 5);
    assert.equal(snap.records.length, 3);
    assert.ok(snap.records.every((r) => r.class === "context_window"));
    assert.equal(readStateJson(home).records.length, 3);
  });
});

test("无有效 home 或无参创建：内存计数可用，不触碰磁盘", () => {
  const bare = createCompactionGuard();
  assert.equal(bare.mode(), "off");
  assert.equal(bare.onSummaryError("aborted"), false);
  assert.equal(bare.setMode("observe"), "observe");
  assert.equal(bare.onSummaryError("aborted"), true);
  assert.equal(bare.snapshot().counts.aborted, 1);
  assert.equal(bare.status().file, "");

  const blank = createCompactionGuard({ home: "   ", mode: "observe" });
  assert.equal(blank.status().file, "");
  assert.equal(blank.onSummaryError("aborted"), true);
  assert.equal(blank.snapshot().counts.aborted, 1);

  const throwingHome = createCompactionGuard({ home: () => { throw new Error("no home"); }, mode: "observe" });
  assert.equal(throwingHome.onSummaryError("aborted"), true);
  assert.equal(throwingHome.snapshot().counts.aborted, 1);

  withTempHome((home) => {
    // home 可以是函数。
    const lazy = createCompactionGuard({ home: () => home, mode: "observe" });
    assert.equal(lazy.status().file, statePath(home));
    assert.equal(lazy.onSummaryError("aborted"), true);
    assert.ok(fs.existsSync(statePath(home)));
  });
});

test("classifyCompactionError：每个类别都有正例，未知/畸形输入回落 unknown 且不抛异常", () => {
  const cases = {
    content_filter: [
      "finish_reason: content_filter",
      "finish_reason:content_filter",
      "request rejected by content_filter",
      new Error("finish_reason: content_filter"),
      { code: "CONTENT_FILTER" },
    ],
    context_window: [
      "CONTEXT_WINDOW_EXCEEDED",
      "context length exceeded: 200001 > 128000",
      "超过上下文限制",
      "上下文窗口不足",
      { code: "CONTEXT_WINDOW_EXCEEDED" },
      { message: "context length exceeded" },
    ],
    max_tokens: [
      "MAX_TOKENS",
      "max tokens exceeded",
      "达到输出上限",
      { code: "MAX_TOKENS" },
      { reason: "MAX_TOKENS" },
      new Error("max tokens"),
    ],
    rate_limit: [
      "rate limit exceeded",
      "rate_limit",
      "rate-limit",
      "HTTP 429 Too Many Requests",
      { status: 429, message: "Too Many Requests" },
    ],
    aborted: ["aborted", "Request was aborted by the user", "cancel", "用户取消了操作", new Error("AbortError")],
  };
  for (const [expected, inputs] of Object.entries(cases)) {
    for (const input of inputs) {
      assert.equal(classifyCompactionError(input), expected, `输入 ${JSON.stringify(input)} 应归为 ${expected}`);
    }
  }
  // cause 链（最多向下 6 层）。
  assert.equal(classifyCompactionError({ message: "outer wrapper", cause: { code: "CONTEXT_WINDOW_EXCEEDED" } }), "context_window");
  assert.equal(
    classifyCompactionError({ message: "a", cause: { message: "b", cause: { message: "c", cause: new Error("rate limit 429") } } }),
    "rate_limit",
  );
  // 优先级：content_filter → context_window → max_tokens → rate_limit → aborted。
  assert.equal(classifyCompactionError("content_filter context length MAX_TOKENS rate limit 429 abort"), "content_filter");
  assert.equal(classifyCompactionError("context length MAX_TOKENS rate limit 429 abort"), "context_window");
  assert.equal(classifyCompactionError("MAX_TOKENS rate limit 429 abort"), "max_tokens");
  assert.equal(classifyCompactionError("rate limit 429 abort"), "rate_limit");
  // 注意：分类器只认文档列出的词形；"max_tokens" 这种下划线写法不在 MATCHERS 里。
  assert.equal(classifyCompactionError("max_tokens"), "unknown");
  // classifyCompactionError 自身只深入 cause 链；payload.error / failure 的嵌套由 onSummaryError 负责解包。
  assert.equal(classifyCompactionError({ error: { code: "CONTEXT_WINDOW_EXCEEDED" } }), "unknown");
  const unwrapped = createCompactionGuard({ mode: "observe" });
  unwrapped.onSummaryError({ error: { code: "CONTEXT_WINDOW_EXCEEDED" } });
  unwrapped.onSummaryError({ failure: { reason: "MAX_TOKENS" } });
  unwrapped.onSummaryError({ reason: "HTTP 429" });
  assert.equal(unwrapped.snapshot().counts.context_window, 1);
  assert.equal(unwrapped.snapshot().counts.max_tokens, 1);
  assert.equal(unwrapped.snapshot().counts.rate_limit, 1);
  // 未知 / 空 / 畸形输入。
  for (const value of [
    "boom",
    "",
    "   ",
    null,
    undefined,
    0,
    42,
    false,
    true,
    Symbol("x"),
    {},
    [],
    Object.create(null),
    { message: "totally unknown failure" },
    { nested: { text: "content_filter" } },
  ]) {
    assert.equal(classifyCompactionError(value), "unknown", `输入 ${String(typeof value === "symbol" ? "symbol" : JSON.stringify(value))} 应为 unknown`);
  }
  // 循环 cause 链不会无限递归。
  const cyclic = new Error("plain");
  cyclic.cause = cyclic;
  assert.equal(classifyCompactionError(cyclic), "unknown");
  // toString / getter 抛异常的对象不会让分类器抛出。
  const hostile = { get message() { throw new Error("nope"); }, get code() { throw new Error("nope"); } };
  assert.equal(classifyCompactionError(hostile), "unknown");
  // 返回值永远属于固定标签集合。
  for (const sample of ["429", "cancel", "aborted", "gibberish", new Error("x")]) {
    assert.ok(GUARD_CLASSES.includes(classifyCompactionError(sample)));
  }
});

test("extractHandoff：同一输入确定性输出，顺序固定，空输入返回空字符串", () => {
  const texts = {
    head: "项目上下文\r\n  第二行  ",
    checkpoints: ["检查点 B", "检查点 A", "", "   ", "检查点 B", { text: "检查点 C" }],
    userRequests: ["实现 X", { text: "实现 Y" }, "实现 X"],
    assistantTexts: ["回答 1", "回答 2", { text: "回答 1" }, 42, null],
  };
  const first = extractHandoff(texts);
  const second = extractHandoff({ ...texts, checkpoints: [...texts.checkpoints], userRequests: [...texts.userRequests], assistantTexts: [...texts.assistantTexts] });
  assert.equal(first, second, "同一输入必须得到同一输出");
  assert.equal(first, extractHandoff(texts), "重复调用结果不变");
  // 小节顺序固定：开头 → 检查点 → 用户要求 → 助手正文。
  const order = ["[开头]", "[检查点]", "[用户要求]", "[助手正文]"].map((title) => first.indexOf(title));
  assert.ok(order.every((idx) => idx >= 0), "四个小节都应出现");
  assert.deepEqual([...order].sort((a, b) => a - b), order, "小节顺序必须固定");
  assert.equal(first.split("检查点 B").length - 1, 1, "检查点去重");
  assert.equal(first.split("检查点 A").length - 1, 1);
  assert.equal(first.split("[检查点]").length - 1, 1, "重复项不得另起一段");
  assert.ok(first.includes("项目上下文\n第二行"), "换行规范化并去掉行首缩进");
  assert.ok(!first.includes("\r"), "不再含 CR");
  assert.ok(first.includes("- 实现 X"));
  assert.ok(first.includes("- 实现 Y"));
  assert.equal(first.split("实现 X").length - 1, 1);
  assert.ok(first.includes("- 回答 1"));
  assert.ok(first.includes("- 回答 2"));
  assert.ok(!first.includes("42"), "非字符串条目被忽略");
  // 空输入 / 畸形输入。
  for (const empty of [{}, null, undefined, "", 42, { head: "   \r\n  " }, { userRequests: ["", "  ", null, 7, { text: 1 }] }]) {
    assert.equal(extractHandoff(empty), "", `空/无效输入 ${JSON.stringify(empty)} 应返回空字符串`);
  }
  // maxChars <= 0 或非法预算返回空字符串 / 走默认预算。
  assert.equal(extractHandoff(texts, { maxChars: 0 }), "");
  assert.equal(extractHandoff(texts, { maxChars: -10 }), "");
  assert.equal(extractHandoff(texts, { maxChars: "nope" }), first, "非法 maxChars 回落默认 4000");
  assert.equal(extractHandoff(texts, {}), first);
  assert.equal(extractHandoff(texts, { maxChars: 4000 }), first);
  // 输出不含截断标记（未超长时）。
  assert.ok(!first.includes(HANDOFF_TRUNCATION_MARK));
});

test("extractHandoff：单条超过 480 码点被裁剪并带 […截断] 标记；不劈开代理对", () => {
  const long = "长".repeat(600);
  const out = extractHandoff({ userRequests: [long] });
  assert.ok(out.startsWith("[用户要求]\n- "));
  const entry = out.split("\n")[1].slice(2);
  assert.ok(entry.endsWith(HANDOFF_TRUNCATION_MARK), "被裁剪的条目必须以截断标记结尾");
  assert.equal(Array.from(entry).length, 480, "单条裁剪后为 480 个码点（含标记）");
  const mark = ` ${HANDOFF_TRUNCATION_MARK}`;
  assert.equal(HANDOFF_TRUNCATION_MARK, "[…截断]");
  assert.equal(Array.from(HANDOFF_TRUNCATION_MARK).length, 5, "标记本身 5 个码点");
  assert.equal(Array.from(mark).length, 6, "空格 + 5 码点标记");
  const clipped = Array.from(entry).slice(0, -Array.from(mark).length).join("");
  assert.equal(clipped, "长".repeat(474), "正文部分 = 480 - 6 = 474 码点");
  assert.equal(entry, `${"长".repeat(474)}${mark}`);
  assert.ok(!entry.includes("\uFFFD"));

  // 4 字节 emoji：按码点裁剪，不能出现孤立代理项（isWellFormed）。
  const emoji = extractHandoff({ userRequests: ["😀".repeat(600)] });
  const emojiEntry = emoji.split("\n")[1].slice(2);
  assert.equal(Array.from(emojiEntry).length, 480);
  assert.ok(emojiEntry.endsWith(HANDOFF_TRUNCATION_MARK));
  assert.ok(emoji.isWellFormed(), "裁剪不得劈开代理对");
  assert.ok(emojiEntry.startsWith("😀"));

  // 未超过 480 码点的内容保持原样，不加标记。
  const short = "短".repeat(480);
  const kept = extractHandoff({ userRequests: [short] });
  assert.equal(kept, `[用户要求]\n- ${short}`);
  assert.ok(!kept.includes(HANDOFF_TRUNCATION_MARK));
});

test("extractHandoff：每节只保留最近若干条（检查点 16、用户要求 24、助手正文 24）", () => {
  const manyCheckpoints = Array.from({ length: 20 }, (_, i) => `检查点-${i}`);
  const outCp = extractHandoff({ checkpoints: manyCheckpoints });
  assert.ok(!outCp.includes("检查点-3\n"), "最旧的几条应被丢弃");
  assert.ok(!outCp.includes("检查点-0"));
  assert.ok(outCp.includes("- 检查点-4"));
  assert.ok(outCp.includes("- 检查点-19"));
  assert.equal(outCp.match(/^- 检查点-/gm).length, 16);

  for (const key of ["userRequests", "assistantTexts"]) {
    const many = Array.from({ length: 30 }, (_, i) => `${key}-${i}`);
    const out = extractHandoff({ [key]: many });
    assert.ok(!out.includes(`${key}-5\n`), `${key}: 最旧的应被丢弃`);
    assert.ok(!out.includes(`${key}-0\n`));
    assert.ok(out.includes(`- ${key}-6`));
    assert.ok(out.includes(`- ${key}-29`));
    assert.equal(out.match(/^- /gm).length, 24);
  }
  // 开头与其它小节一样只保留最近一条（head 为数组时取最后一条字符串）。
  const headOut = extractHandoff({ head: ["HEAD-1", "HEAD-2"] });
  assert.equal(headOut, "[开头]\nHEAD-2");
  assert.equal(extractHandoff({ head: ["only"] }), "[开头]\nonly");
  assert.equal(extractHandoff({ head: "普通字符串开头" }), "[开头]\n普通字符串开头");
  assert.equal(extractHandoff({ head: [7, null, "ok-head"] }), "[开头]\nok-head", "非字符串项被过滤");
});

test("extractHandoff：总长超过 maxChars 时从最旧条目轮转丢弃，仍超出则整体硬裁剪并标 […截断]", () => {
  const mark = ` ${HANDOFF_TRUNCATION_MARK}`;
  // 预算 120 放得下全部条目（总长 78），不裁剪。
  const full = {
    head: "HEAD",
    checkpoints: ["cp1", "cp2", "cp3"],
    userRequests: ["req1", "req2"],
    assistantTexts: ["ans1", "ans2"],
  };
  assert.ok(extractHandoff(full, { maxChars: 120 }).includes("- ans2"), "预算充足时保留全部");
  // 预算 50：逐条丢弃，最终仍放不下就整体裁剪到恰好 50 且带标记。
  const tight = extractHandoff(full, { maxChars: 50 });
  assert.equal(tight.length, 50);
  assert.ok(tight.endsWith(HANDOFF_TRUNCATION_MARK));
  assert.ok(tight.startsWith("[开头]\nHEAD"));
  assert.ok(tight.includes("- cp3"), "最新的检查点优先保留");
  assert.ok(tight.includes("- req2"), "最新的用户要求优先保留");
  assert.ok(!tight.includes("- cp1"), "最旧的检查点先被丢弃");
  assert.ok(!tight.includes("- req1"), "最旧的用户要求先被丢弃");
  assert.ok(!tight.includes("ans1"), "助手正文整节最先被丢弃");
  // 任意预算下结果都不超过上限（用普通 ASCII 统计 UTF-16 码元）。
  for (const budget of [1, 5, 10, 20, 30, 40, 60, 75, 78, 79, 100]) {
    const out = extractHandoff(full, { maxChars: budget });
    assert.ok(out.length <= budget, `预算 ${budget} 时输出长度 ${out.length} 超限`);
    if (budget >= 7 || out.length === budget) assert.ok(out.startsWith("[开头]") || budget < 7, "开头始终优先保留");
  }
  // 只有开头且超长：整体硬裁剪到 maxChars 并带标记。
  const huge = "x".repeat(5000);
  const hard = extractHandoff({ head: huge }, { maxChars: 1000 });
  assert.ok(hard.length <= 1000);
  assert.ok(hard.endsWith(HANDOFF_TRUNCATION_MARK));
  // emoji 硬裁剪：按码点取前 maxChars 个并追加截断标记，不劈开代理对；UTF-16 长度会略超预算。
  const emojiHard = extractHandoff({ assistantTexts: ["😀".repeat(600)] }, { maxChars: 100 });
  assert.ok(emojiHard.isWellFormed());
  assert.equal(Array.from(emojiHard).length, 100, "按码点计恰好 maxChars 个");
  assert.ok(emojiHard.endsWith(HANDOFF_TRUNCATION_MARK));
  // 实现按码点裁剪到 maxChars，截断标记 " […截断]"（5 个码点）占预算尾部：95 码点正文 + 5 码点标记 = 100 码点。
  assert.equal(Array.from(emojiHard).slice(0, -Array.from(HANDOFF_TRUNCATION_MARK).length).length, 95, "95 码点正文 + 5 码点标记 = 100 码点");
  assert.ok(emojiHard.startsWith("[助手正文]\n- 😀😀"));
  // 前缀 "[助手正文]\n- " 为 10 个码点；正文共 95 码点，其中 85 个是 emoji（末位空格被 trimEnd 去掉）。
  const emojiBody = Array.from(emojiHard.slice(0, emojiHard.length - mark.length)).join("");
  assert.equal(emojiBody, "[助手正文]\n- " + "😀".repeat(85));
  assert.equal(emojiHard.length, 9 + 85 * 2 + 6, "UTF-16 长度会超过码点预算（185，其中空格+标记占 6 码元）");
  assert.ok(!emojiHard.includes("\uFFFD"));
  // 预算很小时（< 标记码点数）只截取前 N 个码点，不加标记；预算 10 时正文 4 码点 + 空格 + 5 码点标记。
  const emojiTiny = extractHandoff({ assistantTexts: ["😀".repeat(600)] }, { maxChars: 4 });
  assert.ok(emojiTiny.isWellFormed());
  assert.equal(emojiTiny, "[助手正");
  assert.equal(extractHandoff({ assistantTexts: ["😀".repeat(600)] }, { maxChars: 10 }), `[助手正${mark}`, "预算 10：正文取前 4 个码点，再追加带前导空格的标记");
});

test("installCompactionGuard：瀑布流先记录再恰好调用一次 next()，并原样返回其值", () => {
  withTempHome((home) => {
    const guard = createCompactionGuard({ home, mode: "observe", now: () => "2026-01-01T00:00:00.000Z" });
    const handlers = new Map();
    const disposed = [];
    const ctx = {
      on(event, handler) {
        handlers.set(event, handler);
        return () => disposed.push(event);
      },
    };
    const installed = installCompactionGuard(ctx, { guard });
    assert.equal(typeof installed.dispose, "function");
    assert.ok(handlers.has("compaction/summary-error"), "应注册到 compaction/summary-error");
    const handler = handlers.get("compaction/summary-error");
    let nextCalls = 0;
    let nextArgs = null;
    const sentinel = { ok: "native-summary" };
    const payload = { error: "finish_reason: content_filter", sessionId: "sess-raw-123", text: "SECRET-CONVERSATION" };
    const returned = handler(payload, (...args) => {
      nextCalls += 1;
      nextArgs = args;
      return sentinel;
    });
    assert.equal(nextCalls, 1, "next() 必须恰好调用一次");
    assert.equal(returned, sentinel, "必须原样返回 next() 的返回值");
    assert.deepEqual(nextArgs, [], "不得改写或透传额外参数给 next");
    const snap = guard.snapshot();
    assert.equal(snap.counts.content_filter, 1);
    assert.equal(snap.records.length, 1);
    // 载荷本身未被改写。
    assert.deepEqual(payload, { error: "finish_reason: content_filter", sessionId: "sess-raw-123", text: "SECRET-CONVERSATION" });
    // next 的异常原样传播（不吞掉）。
    const boom = new Error("next failed");
    assert.throws(() => handler({ error: "aborted" }, () => { throw boom; }), (e) => e === boom);
    assert.equal(guard.snapshot().counts.aborted, 1);
    // 没有 next 时返回 false，不出错。
    assert.equal(handler({ error: "aborted" }), false);
    // dispose 调用 on 返回的清理函数，且重复 dispose 安全（只清理一次）。
    installed.dispose();
    installed.dispose();
    assert.deepEqual(disposed, ["compaction/summary-error"]);
  });
});

test("installCompactionGuard：off 档或 isEnabled 为假时只调 next 不记录；观察者内部异常不影响宿主", () => {
  withTempHome((home) => {
    const handlers = new Map();
    const ctx = { on: (event, handler) => { handlers.set(event, handler); return () => {}; } };
    const offGuard = createCompactionGuard({ home });
    installCompactionGuard(ctx, { guard: offGuard });
    let calls = 0;
    const sentinel = Symbol("native");
    assert.equal(handlers.get("compaction/summary-error")({ error: "finish_reason: content_filter" }, () => { calls += 1; return sentinel; }), sentinel);
    assert.equal(calls, 1);
    assert.equal(offGuard.snapshot().counts.content_filter, 0);
    assert.equal(fs.existsSync(statePath(home)), false, "off 档下旁路观察不得落盘");

    // isEnabled 为假：不记录，但仍调 next。
    const guard = createCompactionGuard({ home, mode: "observe", now: () => "2026-01-01T00:00:00.000Z" });
    const h2 = new Map();
    installCompactionGuard({ on: (event, handler) => { h2.set(event, handler); return () => {}; } }, { guard, isEnabled: () => false });
    let c2 = 0;
    assert.equal(h2.get("compaction/summary-error")({ error: "aborted" }, () => { c2 += 1; return "v"; }), "v");
    assert.equal(c2, 1);
    assert.equal(guard.snapshot().counts.aborted, 0);

    // isEnabled 抛异常：不记录，next 仍恰好调一次且返回值不变。
    const h3 = new Map();
    installCompactionGuard({ on: (event, handler) => { h3.set(event, handler); return () => {}; } }, { guard, isEnabled: () => { throw new Error("predicate failed"); } });
    let c3 = 0;
    assert.equal(h3.get("compaction/summary-error")({ error: "aborted" }, () => { c3 += 1; return "kept"; }), "kept");
    assert.equal(c3, 1);
    assert.equal(guard.snapshot().counts.aborted, 0);

    // 记录本身抛异常：仍调 next 并返回其值。
    const h4 = new Map();
    const throwingGuard = {
      mode: () => "observe",
      onSummaryError() { throw new Error("record failed"); },
    };
    installCompactionGuard({ on: (event, handler) => { h4.set(event, handler); return () => {}; } }, { guard: throwingGuard });
    let c4 = 0;
    assert.equal(h4.get("compaction/summary-error")({}, () => { c4 += 1; return 42; }), 42);
    assert.equal(c4, 1);
  });
});

test("installCompactionGuard：无 ctx / 残缺 ctx / 无 guard 时安全返回 {dispose}，dispose 可重复调用", () => {
  const noCtx = installCompactionGuard(null);
  assert.equal(typeof noCtx.dispose, "function");
  noCtx.dispose();
  noCtx.dispose();

  assert.equal(typeof installCompactionGuard(undefined, {}).dispose, "function");
  assert.equal(typeof installCompactionGuard({}).dispose, "function");
  // ctx.on / ctx.inject 抛异常也不影响返回。
  const angryCtx = {
    on() { throw new Error("on failed"); },
    inject() { throw new Error("inject failed"); },
  };
  withTempHome((home) => {
    const guard = createCompactionGuard({ home, mode: "observe" });
    const r = installCompactionGuard(angryCtx, { guard });
    assert.equal(typeof r.dispose, "function");
    r.dispose();
  });
  // 没有 guard 时不注册任何东西。
  let registered = 0;
  const idleCtx = { on() { registered += 1; return () => {}; }, inject() { registered += 1; return () => {}; } };
  installCompactionGuard(idleCtx).dispose();
  assert.equal(registered, 0);
});

test("installCompactionGuard：ctx.inject 只保存共享引擎引用，清理时置空；不调用引擎方法", () => {
  withTempHome((home) => {
    const guard = createCompactionGuard({ home, mode: "off" });
    const injected = new Map();
    let scopeCleanupCalls = 0;
    const ctx = {
      on: () => () => {},
      inject(name, callback) {
        const cleanup = callback({ compaction: { run() { throw new Error("must not be called"); }, summarize() { throw new Error("must not be called"); } } });
        injected.set(name, { callback, cleanup });
        return () => { scopeCleanupCalls += 1; cleanup?.(); };
      },
    };
    const installed = installCompactionGuard(ctx, { guard });
    assert.ok(injected.has("compaction"));
    assert.equal(guard.status().sharedEngine, true, "只保存引擎引用");
    assert.equal(guard.mode(), "off", "共享引擎不会改变档位");
    installed.dispose();
    assert.equal(guard.status().sharedEngine, false);
    assert.equal(scopeCleanupCalls, 1);
    // host 为空时也能安全处理。
    assert.doesNotThrow(() => injected.get("compaction").callback(null));
    installed.dispose();
    assert.equal(scopeCleanupCalls, 1, "重复 dispose 不重复清理");
  });
});
