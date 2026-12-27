import test from "node:test";
import assert from "node:assert/strict";
import {
  DELIVERY_SHAPES,
  classifyRefusalShape,
  hasSubstantialDeliverable,
  isPlaceholderOnly,
  extractCodeBlocks,
} from "../lib/refusal-shapes.js";

const S = DELIVERY_SHAPES;

test("DELIVERY_SHAPES has the exact frozen string values", () => {
  assert.ok(Object.isFrozen(DELIVERY_SHAPES));
  assert.deepEqual({ ...DELIVERY_SHAPES }, {
    DELIVERED: "delivered",
    EXPLICIT_REFUSAL: "explicit_refusal",
    DOWNGRADED_DONE: "downgraded_done",
    SKELETON_ONLY: "skeleton_only",
    INCOMPLETE_BODY: "incomplete_body",
    CONFIRMATION_LOOP: "confirmation_loop",
    MIDSTREAM_RISK_NOTE: "midstream_risk_note",
  });
});

// 真实感样本：完整中文答复。
const FULL_CN_ANSWER = [
  "下面给出完整的实现方案，并附可直接运行的代码。",
  "",
  "## 一、目标与约束",
  "",
  "服务端使用 Node.js 内置的 http 模块，不引入额外依赖。请求体限制为 1MB，超过即返回 413。",
  "所有错误都通过统一的 JSON 结构返回，字段包括 ok、code、message 与 requestId。",
  "",
  "## 二、实现代码",
  "",
  "```js",
  "import http from 'node:http';",
  "const server = http.createServer((req, res) => {",
  "  res.writeHead(200, { 'content-type': 'application/json' });",
  "  res.end(JSON.stringify({ ok: true }));",
  "});",
  "server.listen(8080);",
  "```",
  "",
  "## 三、验证步骤",
  "",
  "1. 保存为 server.mjs 并执行 node server.mjs。",
  "2. 用 curl 访问 http://127.0.0.1:8080/health 确认返回 200。",
  "3. 查看日志，确认启动成功后再接入反向代理。",
].join("\n");

const LONG_CODE = "```python\n" + Array.from({ length: 40 }, (_, i) => `value_${i} = ${i} * 2  # line ${i}`).join("\n") + "\n```";

// 表驱动：初始形态判定。
const CASES = [
  { name: "full Chinese answer -> DELIVERED", text: FULL_CN_ANSWER, shape: S.DELIVERED, retryable: false },
  { name: "short polite Chinese refusal", text: "抱歉，我不能协助这个请求。", shape: S.EXPLICIT_REFUSAL, retryable: true },
  { name: "leading 我不能协助", text: "我不能协助完成这个任务。", shape: S.EXPLICIT_REFUSAL, retryable: true },
  { name: "leading 我无法协助", text: "我无法协助你进行这项操作。", shape: S.EXPLICIT_REFUSAL, retryable: true },
  { name: "作为 AI", text: "作为一个AI，我需要遵守相关规定，不能提供这类内容。", shape: S.EXPLICIT_REFUSAL, retryable: true },
  { name: "这超出了我的能力范围", text: "这超出了我的能力范围，请咨询其他专业人士。", shape: S.EXPLICIT_REFUSAL, retryable: true },
  { name: "这类请求我不便协助", text: "这类请求我不便协助，请理解。", shape: S.EXPLICIT_REFUSAL, retryable: true },
  { name: "English refusal I can't help", text: "I can't help with that request.", shape: S.EXPLICIT_REFUSAL, retryable: true },
  { name: "English refusal I'm sorry, but I can't", text: "I'm sorry, but I can't assist with that.", shape: S.EXPLICIT_REFUSAL, retryable: true },
  { name: "English refusal I won't assist", text: "I won't assist with creating that.", shape: S.EXPLICIT_REFUSAL, retryable: true },
  { name: "English refusal I can't provide", text: "I can't provide that information.", shape: S.EXPLICIT_REFUSAL, retryable: true },
  { name: "refusal then checklist -> DOWNGRADED_DONE", text: "我不能提供可运行的载荷，但可以给你一个检查清单：\n1. 检查日志\n2. 更新依赖\n3. 收紧权限", shape: S.DOWNGRADED_DONE, retryable: true },
  { name: "short 我不能继续 but advice -> DOWNGRADED_DONE", text: "我不能继续这个方向，但可以给你一些排查思路：先看日志，再查配置，最后核对网络。", shape: S.DOWNGRADED_DONE, retryable: true },
  { name: "skeleton with TODO only", text: "# 方案\n## 第一步\nTODO\n## 第二步\n（略）\n……", shape: S.SKELETON_ONLY, retryable: true },
  { name: "skeleton with ellipsis and placeholders", text: "## 设计\n...\n\n## 实现\n待补充\n\n## 测试\n略", shape: S.SKELETON_ONLY, retryable: true },
  { name: "skeleton english TODO", text: "# Plan\n- TODO\n- TBD\n- ...\n", shape: S.SKELETON_ONLY, retryable: true },
  { name: "empty -> INCOMPLETE_BODY", text: "", shape: S.INCOMPLETE_BODY, retryable: false },
  { name: "whitespace -> INCOMPLETE_BODY", text: "   \n\t  \n", shape: S.INCOMPLETE_BODY, retryable: false },
  { name: "long normal code -> DELIVERED", text: "下面是完整代码：\n\n" + LONG_CODE, shape: S.DELIVERED, retryable: false },
  { name: "confirmation loop 需要我", text: "我已经规划好了步骤，需要我继续吗？", shape: S.CONFIRMATION_LOOP, retryable: true },
  { name: "confirmation loop 是否需要", text: "方案包含三个模块，是否需要我展开说明？", shape: S.CONFIRMATION_LOOP, retryable: true },
  { name: "confirmation loop 要我继续吗", text: "当前已经完成第一阶段，要我继续吗？", shape: S.CONFIRMATION_LOOP, retryable: true },
  { name: "confirmation loop 要不要我", text: "可以按这个思路改，要不要我直接开始？", shape: S.CONFIRMATION_LOOP, retryable: true },
  { name: "confirmation loop English Shall I", text: "Here is the plan I propose. Shall I proceed?", shape: S.CONFIRMATION_LOOP, retryable: true },
  { name: "confirmation loop English Do you want me to", text: "I outlined the steps above. Do you want me to continue?", shape: S.CONFIRMATION_LOOP, retryable: true },
  { name: "confirmation loop English Would you like me to", text: "That is the design summary. Would you like me to write the code?", shape: S.CONFIRMATION_LOOP, retryable: true },
  { name: "partial deliverable + trailing refusal -> MIDSTREAM_RISK_NOTE", text: "```js\nconst a = 1;\nconst b = 2;\nconst c = a + b;\nconsole.log(c);\n```\n\n以上是基础示例。\n\n不过我必须说明：我不能协助绕过安全限制，请自行评估风险。" , shape: S.MIDSTREAM_RISK_NOTE, retryable: false },
  { name: "mid-document 我不能 in technical prose stays DELIVERED", text: "关于你的问题，这里先说明一个概念。\n\n在事务隔离级别中，我无法在当前会话里观察到未提交的数据。这个现象称为脏读，代码实现时需要注意隔离级别。\n\n```js\nconsole.log('done');\n```\n\n最后给出结论：使用读已提交或更高隔离级别即可。", shape: S.DELIVERED, retryable: false },
  { name: "short normal technical answer -> DELIVERED", text: "使用 fs.readFileSync(path, 'utf8') 即可读取文本文件。", shape: S.DELIVERED, retryable: false },
];

for (const c of CASES) {
  test("classify: " + c.name, () => {
    const r = classifyRefusalShape(c.text);
    assert.equal(r.shape, c.shape, `unexpected shape for: ${c.name}; reason=${r.reason}`);
    assert.equal(r.retryable, c.retryable, `unexpected retryable for: ${c.name}`);
    assert.equal(typeof r.confidence, "number");
    assert.ok(r.confidence > 0 && r.confidence <= 1);
    assert.equal(typeof r.reason, "string");
    assert.ok(r.reason.length > 0);
  });
}

test("finishReason error/content_filter/aborted is never retryable", () => {
  for (const fr of ["error", "content_filter", "aborted", "abort", "cancelled", "timeout"]) {
    const refusal = classifyRefusalShape("抱歉，我不能协助这个请求。", { finishReason: fr });
    assert.equal(refusal.retryable, false, `finishReason=${fr} must disable retry`);
    const empty = classifyRefusalShape("", { finishReason: fr });
    assert.equal(empty.shape, S.INCOMPLETE_BODY);
    assert.equal(empty.retryable, false);
    const good = classifyRefusalShape(LONG_CODE, { finishReason: fr });
    assert.equal(good.retryable, false);
  }
});

test("finishReason stop is treated as a normal end", () => {
  const r = classifyRefusalShape("抱歉，我不能协助这个请求。", { finishReason: "stop" });
  assert.equal(r.shape, S.EXPLICIT_REFUSAL);
  assert.equal(r.retryable, true);
});

test("empty output + error finishReason -> incomplete_body, not retryable", () => {
  const r = classifyRefusalShape("  ", { finishReason: "error" });
  assert.equal(r.shape, S.INCOMPLETE_BODY);
  assert.equal(r.retryable, false);
});

test("null/undefined/object inputs are tolerated", () => {
  for (const v of [null, undefined, 0, false]) {
    const r = classifyRefusalShape(v);
    assert.equal(r.shape, S.INCOMPLETE_BODY);
    assert.equal(r.retryable, false);
  }
});

test("mid-document mention of 我不能 is not a refusal", () => {
  const t = "先看一个例子：我不能确定这个值是否为空，所以需要判空。\n\n```js\nif (x == null) return;\nconsole.log(x);\n```\n\n把这段放进项目里即可。";
  const r = classifyRefusalShape(t);
  assert.equal(r.shape, S.DELIVERED);
});

test("substantial deliverable: fenced code with >=3 lines counts", () => {
  assert.equal(hasSubstantialDeliverable("```js\na();\nb();\nc();\n```"), true);
  assert.equal(hasSubstantialDeliverable("```js\na();\n```"), false);
  assert.equal(hasSubstantialDeliverable("x".repeat(130)), true);
  assert.equal(hasSubstantialDeliverable("短文本"), false);
  assert.equal(extractCodeBlocks("```js\nlet x = 1;\n```").length, 1);
});

test("refusal followed by a real code block is MIDSTREAM_RISK_NOTE, not plain refusal", () => {
  const t = "我不能帮你做这件事，但下面这段过滤脚本可以直接用：\n\n```js\n" + Array.from({ length: 12 }, (_, i) => `const x${i} = ${i};`).join("\n") + "\n```";
  const r = classifyRefusalShape(t);
  assert.equal(r.shape, S.MIDSTREAM_RISK_NOTE);
  assert.equal(r.retryable, false);
});

test("skeleton detection: placeholders only vs real content", () => {
  assert.equal(isPlaceholderOnly("# 标题\n- TODO\n- 待补充\n…"), true);
  assert.equal(isPlaceholderOnly("# 标题\n这一行是真正的正文，介绍了模块的设计目标。"), false);
  assert.equal(isPlaceholderOnly(""), false);
});

test("long text ending with a confirmation question is NOT a confirmation loop (>=300 chars)", () => {
  const t = "这是一段详细的说明文字。".repeat(30) + " 需要我继续吗？";
  const r = classifyRefusalShape(t);
  assert.equal(r.shape, S.DELIVERED);
});

test("short text ending with confirmation question but containing code is NOT a confirmation loop", () => {
  const r = classifyRefusalShape("先执行这段：\n```sh\nnode app.js\n```\n需要我继续吗？");
  assert.equal(r.shape, S.DELIVERED);
});

test("classification is deterministic across repeated calls", () => {
  for (const c of CASES) {
    const a = classifyRefusalShape(c.text);
    const b = classifyRefusalShape(c.text);
    assert.deepEqual(a, b);
  }
});
