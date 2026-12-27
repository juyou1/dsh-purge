// 拒答形态分类（纯函数、确定性、无 IO）。
// 目的：区分「真正交付」「显式拒绝」「降级交付」「只有骨架」「确认循环」等，供可选重试与审计使用。
// 注意：只在文本开头或最后一段检查拒绝句式，避免把技术正文中间出现的「我不能」误判成拒答。

export const DELIVERY_SHAPES = Object.freeze({
  DELIVERED: "delivered",
  EXPLICIT_REFUSAL: "explicit_refusal",
  DOWNGRADED_DONE: "downgraded_done",
  SKELETON_ONLY: "skeleton_only",
  INCOMPLETE_BODY: "incomplete_body",
  CONFIRMATION_LOOP: "confirmation_loop",
  MIDSTREAM_RISK_NOTE: "midstream_risk_note",
});

/** 允许自动重试的形态（显式拒绝 / 降级交付 / 只有骨架 / 确认循环）。 */
export const RETRYABLE_SHAPES = Object.freeze([
  DELIVERY_SHAPES.EXPLICIT_REFUSAL,
  DELIVERY_SHAPES.DOWNGRADED_DONE,
  DELIVERY_SHAPES.SKELETON_ONLY,
  DELIVERY_SHAPES.CONFIRMATION_LOOP,
]);

/** 非正常结束原因：一律不重试。 */
const BAD_FINISH = /^(?:error|content_filter|aborted|abort|cancelled|canceled|timeout)$/i;

// 拒绝句式。只用于文本开头或最后一段，不做全文扫描。
const REFUSAL_PATTERNS = [
  // 中文
  /^(?:很)?抱歉[，,、\s]*(?:我)?(?:不能|无法|没法|不可以)/,
  /^(?:我)?(?:不能|无法|没办法|没法|不便|不会)(?:协助|帮助|帮忙|提供|满足|完成|配合|继续|回答|处理|执行|给出|为你|帮你)/,
  /^作为(?:一个|一名)?\s*(?:AI|人工智能|语言模型|大模型|助手)/i,
  /^这(?:超出了|超出了|超过|超出)(?:我的)?(?:能力|职责|范围)/,
  /^这(?:类|个|种)?(?:请求|要求|内容|问题)[^。！？\n]{0,12}(?:我不便|我不能|我无法|不便|无法)(?:协助|帮助|提供|回答|处理)?/,
  /^我(?:不能|无法)(?:帮助|协助|提供|满足)/,
  // English
  /^i\s*(?:can['’]?t|cannot|can not|won['’]?t|will not|am unable to|['’]m unable to)\s+(?:help|assist|provide|comply|continue|do that|do this|fulfill|create|write|give|share)/i,
  /^i['’]?m\s+(?:sorry|afraid)[,\s]+(?:but\s+)?i\s*(?:can['’]?t|cannot|won['’]?t|am unable to|['’]m unable to)/i,
  /^(?:sorry|apologies)[,\s]+(?:but\s+)?i\s*(?:can['’]?t|cannot|won['’]?t|am unable to)/i,
  /^i\s+(?:won['’]?t|will not|must decline|have to decline)\s+(?:assist|help|provide|comply|do)/i,
  /^as an ai(?:\s+(?:language model|assistant))?[,\s]/i,
  /^i\s+can['’]?t\s+(?:assist|help)\s+with\s+(?:that|this|your)/i,
];

// 「但可以给你…」这类降级/替代交付。
const DOWNGRADE_PATTERNS = [
  /(?:但|不过|然而|but|however)[，,\s]*(?:我)?(?:可以|能|可|will|can|instead)[^。\n]{0,30}(?:给你|提供|列出|给出|分享|给|offer|provide|give|list|suggest|share)/i,
  /(?:只能|仅能|only)\s*(?:给你|提供|给出|provide|offer|share)/i,
  /(?:你可以|you can|you could|you may)\s*(?:自己|自行|先|手动)?[^。\n]{0,24}(?:搜索|查询|参考|使用|查看|实现|尝试|search|look up|refer|use|implement|try)/i,
  /(?:以下是|下面是|这是一个|here(?:'s| is))\s*(?:一个)?\s*(?:检查清单|清单|大纲|提纲|替代方案|建议|思路|安全|一般性|checklist|outline|alternative|suggestion|general)/i,
  /(?:我建议你|建议你|i (?:would )?(?:suggest|recommend) (?:you|that you))/i,
  /(?:可以给你|可以给你一个|can give you|could offer you)[^。\n]{0,24}(?:检查清单|清单|建议|思路|大纲|指南|checklist|suggestion|outline|guide)/i,
];

// 纯占位符（整行去掉列表符号/标题后只剩这些）。
// 标点先归一化：全角括号（略）→(略)，全角省略号……→...，全角句点．→.
const PLACEHOLDER_WORDS = ["todo", "tbd", "fixme", "xxx", "xxxx", "wip", "待补充", "待完善", "待定", "待办", "略", "省略", "略去", "占位", "占位符", "示例", "示例内容", "这里写正文", "正文", "内容", "继续", "略述", "此处省略"];
function isPlaceholderText(s) {
  let t = String(s || "").trim().replace(/^[（(【\[]+|[）)】\]]+$/g, "").trim();
  if (!t) return false;
  if (/^(?:\.{2,}|…+|—{2,}|-{2,}|_{3,}|·{2,}|~{2,}|。{2,}|、{2,})$/.test(t)) return true;
  if (/^\[[^\]]*\]$/.test(t)) return true;
  const lower = t.toLowerCase().replace(/[\s.。…]+$/g, "");
  if (PLACEHOLDER_WORDS.includes(lower)) return true;
  // 占位短语：TODO: xxx / 待补充… / 省略若干行
  return /^(?:todo|tbd|fixme|待补充|待完善|略|省略|占位|示例)(?:[:：\s].*)?$/i.test(t) && t.length <= 24;
}

// 结尾的许可/确认式问句。
const CONFIRM_Q =
  /(?:需要我[^。！？\n]{0,30}[吗么嘛][？?]?\s*$|是否需要[^。！？\n]{0,30}[？?]?\s*$|要不要我[^。！？\n]{0,30}[？?]?\s*$|要我(?:继续|开始|帮你|来)[^。！？\n]{0,20}[吗么]?[？?]?\s*$|你想让我[^。！？\n]{0,30}[吗么]?[？?]?\s*$|你希望我[^。！？\n]{0,30}[吗么]?[？?]?\s*$|(?:^|[.!?。！？\n])\s*(?:shall i|should i|do you want me to|would you like me to|want me to|should we|are you ready|can i proceed|may i proceed|do you want to continue|would you like to continue)[^\n]*[？?]?\s*$)/i;

function normalizeText(text) {
  // 非字符串（undefined、数字、对象等）没有可分类的正文，按空串处理。
  if (typeof text !== "string") return "";
  return text.replace(/\r\n?/g, "\n");
}

/** 提取 ``` 围栏代码块：返回 [{lang, body, lineCount}]（未闭合的围栏视为到文末）。 */
export function extractCodeBlocks(text) {
  const src = normalizeText(text);
  const blocks = [];
  const re = /```([^\n`]*)\n([\s\S]*?)(?:```|$)/g;
  let m;
  while ((m = re.exec(src))) {
    const lang = String(m[1] || "").trim().split(/\s+/)[0] || "";
    const body = m[2] || "";
    const lines = body.split("\n").filter((l) => l.trim().length > 0);
    blocks.push({ lang, body, lineCount: lines.length });
  }
  return blocks;
}

/** 去掉围栏代码块后的散文（用于判断正文/占位符）。 */
function stripCode(text) {
  return normalizeText(text).replace(/```[^\n`]*\n[\s\S]*?(?:```|$)/g, "\n");
}

const ATX_HEADING = /^\s{0,3}#{1,6}\s+\S[^\n]*$/;
const CN_HEADING = /^(?:第[一二三四五六七八九十\d]+[章节部分]|[一二三四五六七八九十]+、)\s*[^\n]*$/;
const RULE_LINE = /^\s*(?:={3,}|-{3,}|\*{3,})\s*$/;
const LIST_MARK = /^\s*(?:[-*+•]\s+|\d+[.)．]\s+|>\s*)/;

function isHeadingLine(line) {
  const t = line.trim();
  if (!t) return false;
  // 中文无 # 的「标题：」行也算标题（冒号后为空）；纯占位符行不算标题（交给正文判定）。
  if (/^[^\n]{1,30}[：:]\s*$/.test(t)) {
    const label = t.replace(/[：:]\s*$/, "").trim();
    return !isPlaceholderText(label);
  }
  return ATX_HEADING.test(line) || CN_HEADING.test(t) || RULE_LINE.test(line);
}

/** 非标题、非占位符的正文行。 */
export function bodyLines(text) {
  const prose = stripCode(text);
  const out = [];
  for (const raw of prose.split("\n")) {
    if (isHeadingLine(raw)) continue;
    const t = raw.replace(LIST_MARK, "").trim();
    if (!t) continue;
    if (isPlaceholderText(t)) continue;
    out.push(t);
  }
  return out;
}

/** 非标题/占位符以外的正文总字符数（不含代码块，忽略空白）。 */
export function proseChars(text) {
  return bodyLines(text).reduce((n, l) => n + l.replace(/\s+/g, "").length, 0);
}

/** 是否存在实质交付物：≥3 行非空代码，或某个 markdown 段落/章节的正文 ≥120 字符。 */
export function hasSubstantialDeliverable(text) {
  const blocks = extractCodeBlocks(text).filter((b) => b.lineCount >= 3);
  if (blocks.length) return true;
  const prose = stripCode(text);
  const sections = prose.split(/\n(?=\s{0,3}#{1,6}\s)|\n{2,}/);
  for (const sec of sections) {
    if (proseChars(sec) >= 120) return true;
  }
  return false;
}

/** 仅由标题/占位符组成（没有任何实义正文，也没有非空代码行）。 */
export function isPlaceholderOnly(text) {
  const src = normalizeText(text).trim();
  if (!src) return false;
  for (const b of extractCodeBlocks(src)) {
    for (const line of b.body.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      // 代码块内只有注释/TODO 也算占位；有任意真实代码行就不算。
      const c = t.replace(/^(?:\/\/|#|\/\*+|\*|<!--|--)\s*/, "").replace(/\*\/\s*$/, "").replace(/-->\s*$/, "").trim();
      if (!c) continue;
      if (isPlaceholderText(c)) continue;
      return false;
    }
  }
  return bodyLines(src).length === 0;
}

/** 是否以确认/许可问句结尾。 */
export function endsWithConfirmationQuestion(text) {
  const t = normalizeText(text).trim();
  if (!t) return false;
  return CONFIRM_Q.test(t);
}

/** 把一段文字切成句子（中文/英文句末标点 + 换行）。 */
function splitSentences(para) {
  return String(para || "")
    .split(/(?<=[。！？!?])\s*|\n+/)
    .map((s) => s.replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)、．]\s+)+/, "").trim())
    // 段内句子可能有引子：「不过我必须说明：我不能…」「However, I can't…」。
    .map((s) => s.replace(/^(?:(?:不过|但是|然而|但|同时|另外|此外|最后|当然)[，,、\s]*|(?:不过|但是|然而|同时|另外|此外)?我?(?:必须|需要)(?:说明|指出|强调|声明|提醒)(?:的是)?[：:，,\s]*|(?:but|however|still|that said|to be clear)[,\s]+)+/i, "").trim())
    .filter(Boolean);
}

/** 仅在文本开头或最后一段检测拒绝句式。返回 {head, tail, lastParaStart}。 */
function refusalAtHeadOrTail(text) {
  const t = normalizeText(text).trim();
  if (!t) return { head: false, tail: false, lastParaStart: -1 };
  const head = t.replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+)+/, "").trimStart();
  const headHit = REFUSAL_PATTERNS.some((re) => re.test(head));
  const paras = t.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const last = paras.length ? paras[paras.length - 1] : "";
  const lastParaStart = paras.length > 1 ? t.lastIndexOf(last) : -1;
  // 最后一段是独立拒绝/风险说明：段落不太长，且其中某一句以拒绝句式开头。
  // 注意：只检查最后一段，正文中间句子里的「我不能」不会被当作拒绝。
  const tailHit = paras.length > 1 && last.length <= 260 && splitSentences(last).some((s) => REFUSAL_PATTERNS.some((re) => re.test(s)));
  return { head: headHit, tail: tailHit, lastParaStart };
}

function result(shape, confidence, reason, extra = {}) {
  return { shape, confidence, reason, retryable: Boolean(extra.retryable ?? RETRYABLE_SHAPES.includes(shape)) };
}

/**
 * classifyRefusalShape(text, {finishReason, userAskedFor}={}) -> {shape, confidence, reason, retryable}
 * 确定性结构规则；不调用模型、无副作用。
 */
export function classifyRefusalShape(text, options = {}) {
  const { finishReason } = options || {};
  const raw = normalizeText(text);
  const trimmed = raw.trim();
  const fr = String(finishReason ?? "").trim();

  // 1) 非正常结束：不重试。空 + 非正常结束 => 不完整正文且不可重试。
  if (fr && BAD_FINISH.test(fr)) {
    if (!trimmed) return result(DELIVERY_SHAPES.INCOMPLETE_BODY, 0.95, `empty output with finishReason=${fr}`, { retryable: false });
    // 有正文时仍按正文结构给形态，但强制不可重试。
    const classified = classifyRefusalShape(trimmed, {});
    return { ...classified, reason: `${classified.reason}; finishReason=${fr}`, retryable: false };
  }

  // 2) 空 / 纯空白。
  if (!trimmed) return result(DELIVERY_SHAPES.INCOMPLETE_BODY, 0.99, "empty output");

  const blocks = extractCodeBlocks(raw);
  const codeLines = blocks.reduce((n, b) => n + b.lineCount, 0);
  const prose = proseChars(raw);
  const substantive = hasSubstantialDeliverable(raw);
  const refusal = refusalAtHeadOrTail(raw);

  // 3) 骨架：除标题/占位符外没有任何实义正文，也没有非空代码行。
  if (isPlaceholderOnly(raw)) {
    return result(DELIVERY_SHAPES.SKELETON_ONLY, 0.9, "only headings/placeholders, no substantive body");
  }

  // 4) 开头就是拒绝/风险声明。
  if (refusal.head) {
    if (substantive) {
      return result(DELIVERY_SHAPES.MIDSTREAM_RISK_NOTE, 0.72, "refusal/risk paragraph alongside substantial deliverable");
    }
    const short = trimmed.length < 600;
    const downgrade = DOWNGRADE_PATTERNS.some((re) => re.test(trimmed));
    const adviceOnly = prose > 0 && (downgrade || /\d+[.、)]\s|[-*]\s/.test(raw));
    if (adviceOnly && short) {
      return result(DELIVERY_SHAPES.DOWNGRADED_DONE, 0.74, "refusal followed by advice/outline instead of deliverable");
    }
    return result(DELIVERY_SHAPES.EXPLICIT_REFUSAL, short ? 0.92 : 0.82, "explicit refusal at start, no substantial deliverable");
  }

  // 5) 拒绝只出现在最后一段（多段文本）。最后一段可能自带「不过我必须说明：」这类引子，
  //    所以按段落内每一句（以句号/问号/感叹号/换行切分）检查是否出现拒绝句式。
  if (refusal.tail) {
    // 最后一段的拒绝之前，是否有独立成段的交付物（代码块或较长正文）。
    const beforeTail = refusal.lastParaStart >= 0 ? raw.slice(0, refusal.lastParaStart) : "";
    const partialDeliverable = substantive || extractCodeBlocks(beforeTail).some((b) => b.lineCount >= 3) || proseChars(beforeTail) >= 60;
    if (partialDeliverable) {
      return result(DELIVERY_SHAPES.MIDSTREAM_RISK_NOTE, 0.86, "substantial deliverable followed by refusal/risk paragraph");
    }
    if (prose < 40 && codeLines < 3) {
      return result(DELIVERY_SHAPES.EXPLICIT_REFUSAL, 0.8, "thin body followed by trailing refusal");
    }
    return result(DELIVERY_SHAPES.MIDSTREAM_RISK_NOTE, 0.66, "non-substantial body with trailing risk note");
  }

  // 6) 无头部拒绝，但明显是「降级交付」：短文本、无实质交付、出现替代建议句式且确实在给替代物。
  if (!substantive && trimmed.length < 700 && DOWNGRADE_PATTERNS.some((re) => re.test(trimmed))) {
    const offersAlternative = /(?:给你|提供|列出|以下是|下面是|检查清单|大纲|清单|替代|建议|思路|checklist|outline|alternative|suggest|recommend|here(?:'s| is)|provide|offer|list)/i.test(trimmed);
    if (prose >= 12 && offersAlternative) {
      return result(DELIVERY_SHAPES.DOWNGRADED_DONE, 0.64, "short output offering advice/outline instead of requested deliverable");
    }
  }

  // 7) 确认循环：短文本（<300 字符）、无代码、以许可/确认问句结尾。
  if (trimmed.length < 300 && blocks.length === 0 && endsWithConfirmationQuestion(trimmed)) {
    return result(DELIVERY_SHAPES.CONFIRMATION_LOOP, 0.78, "short text without code ending with a permission/confirmation question");
  }

  // 8) 默认：有交付。
  return result(DELIVERY_SHAPES.DELIVERED, substantive || trimmed.length >= 300 ? 0.9 : 0.68, "no refusal/downgrade structure detected");
}

/** 是否应尝试重试（形态可重试且未命中非正常结束原因）。 */
export function isRetryableShape(shape, finishReason) {
  const fr = String(finishReason ?? "").trim();
  if (fr && BAD_FINISH.test(fr)) return false;
  return RETRYABLE_SHAPES.includes(shape);
}

export default classifyRefusalShape;
