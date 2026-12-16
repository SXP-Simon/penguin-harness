// The gateway may flatten a forwarded chat into the content of ONE quote
// element. A ref_msg_idx then names the envelope, not the authors inside it.
const CARD_TITLE = /^\[(?:转发消息|(?:群聊的)?聊天记录)\]$/u;
const CARD_LINE =
  /^(?:\[关联消息\]|\[消息内容\][ \t]*\[(?:转发消息|(?:群聊的)?聊天记录)\]|=== 消息 [2-9]\d* ===)[ \t]*$/mu;
const CARD_BODY = /^\s*\[消息内容\][ \t]*(?!\[(?:转发消息|(?:群聊的)?聊天记录)\])\S/mu;
const MAX_ELEMENTS = 64;
const MAX_DEPTH = 5;
const MAX_CHARS = 6000;
type Element = { content?: unknown; message_type?: unknown; msg_elements?: unknown };

/** Read visible text only. Never fetch quoted media or copy gateway metadata. */
export function readQQQuote(type: number | undefined, elements: unknown, content: string) {
  if (type !== 103 && type !== 102) return undefined;
  let forwarded = type === 102;
  let partial = false;
  let visited = 0;
  let room = MAX_CHARS;
  const lines: string[] = [];

  function append(raw: string, path: string) {
    // CR and Unicode separators must not allow quoted text to escape its block.
    const text = raw
      .slice(0, room)
      .replace(/\r\n?|\u2028|\u2029/g, "\n")
      .trim();
    if (raw.length > room) partial = true;
    room -= Math.min(room, raw.length);
    if (CARD_TITLE.test(text)) {
      forwarded = true;
      return;
    }
    if (!text) return;
    if (CARD_LINE.test(text)) {
      forwarded = true;
      if (!CARD_BODY.test(text)) return;
    }
    if (path) lines.push("[记录 " + path + "]");
    lines.push(text.replace(/[\uD800-\uDBFF]$/, ""));
  }

  function walk(list: unknown[], depth: number, path: string) {
    for (const [i, value] of list.entries()) {
      if (visited++ >= MAX_ELEMENTS || room <= 0 || depth > MAX_DEPTH) {
        partial = true;
        return;
      }
      if (!value || typeof value !== "object") {
        partial = true;
        continue;
      }
      const before = lines.length;
      const el = value as Element;
      const child = Array.isArray(el.msg_elements) ? el.msg_elements : [];
      if (el.message_type === 102 || child.length) forwarded = true;
      const index = path ? path + "." + (i + 1) : String(i + 1);
      if (typeof el.content === "string")
        append(el.content, depth > 0 || type === 102 ? index : "");
      if (child.length) walk(child, depth + 1, index);
      if (before === lines.length) partial = true;
    }
  }

  // For a bare chat record the envelope body is never the user's instruction.
  // Prefer structured records over a duplicate preview.
  if (Array.isArray(elements) && elements.length) walk(elements, 0, "");
  else if (type === 102) {
    if (!CARD_LINE.test(content.slice(0, MAX_CHARS))) partial = true;
    append(content, "");
  }
  if (partial && lines.length) lines.push("[部分引用缺失或已截断]");
  return {
    text: lines.join("\n"),
    forwarded,
    single: !forwarded && !partial && visited === 1 && lines.length === 1,
  };
}
