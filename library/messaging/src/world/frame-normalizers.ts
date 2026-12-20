/**
 * World Platform Frame Normalizers — Layer 0a pure inbound frame normalization.
 *
 * Responsibilities:
 * - Pure ID, scopeKey, and attachment normalization helpers
 * - Per-platform authentic inbound frame normalizers (`normalizeQqFrame`, `normalizeFeishuFrame`,
 *   `normalizeTelegramFrame`, `normalizeDiscordFrame`, `normalizeWechatFrame`, `normalizeGitHubFrame`)
 *   dispatched via a typed platform map (`PLATFORM_FRAME_NORMALIZERS`)
 *
 * ZERO imports from `../world-live-controller.js` or sibling `./world/*.ts` modules.
 */
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  parseGitHubScopePath,
  type WorldChatKind,
  type WorldGitHubResourceKind,
  type WorldHistoryAttachment,
  type WorldMessagePart,
  type WorldPlatform,
  type WorldQuotedMessage,
} from "../world-vocabulary.js";

// ---- Shared Pure Constants ----

export const UNAVAILABLE_SENTINEL = "内容不可用，请勿猜测";
export const SAFE_OPAQUE_ID_RE = /^[A-Za-z0-9_.:/@-]{1,160}$/;
export const MAX_INBOUND_VISION_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB
export const MAX_INBOUND_TEXT_PREVIEW_BYTES = 16 * 1024; // 16KB

export const PLATFORM_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub",
};

// ---- Pure Frame & Scope Types ----

export interface WorldIngestRequest {
  platform: WorldPlatform;
  botId?: string;
  scopeKey?: string;
  frame: Record<string, unknown>;
  waitForReplyMs?: number;
  authorizedReopen?: boolean;
  /** Optional explicit interaction id for idempotency testing or structured callbacks. */
  interactionId?: string;
  /** Optional override for original-event reply TTL in ms (for deterministic deferred/expiry verification). */
  replyTtlMs?: number;
  /** Deterministic pre-send check simulation: target account or scope drift. */
  simulateTargetDrift?: "account" | "scope";
  /** Deterministic pre-send check simulation: ambiguous transport timeout -> `uncertain` (no auto-retry). */
  simulateUncertainError?: boolean;
  /** Optional artificial delay (ms) before running `sendChecked` delivery. */
  simulateDelayMs?: number;
  /** Controlled local staged inbound attachments downloaded by a live transport. */
  stagedAttachments?: WorldHistoryAttachment[];
  /** Optional human-readable chat label forwarded from platform transport metadata. */
  chatLabel?: string;
  /** Optional reply-quote context forwarded from platform transport (Telegram / Discord). */
  quotedMessage?: WorldQuotedMessage;
  /** Optional platform-specific inbound metadata (e.g. GitHub PR inline reviewCommentId). */
  metadata?: Record<string, unknown>;
  /** WeChat iLink per-peer context token for reply window tracking. */
  contextToken?: string;
}

export interface EnvelopeAttachment {
  kind: "voice" | "image" | "file" | "unsupported";
  content: string;
  transcript?: "platform_asr" | "unavailable";
  name?: string;
}

export interface NormalizedFrame {
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatId: string;
  threadId?: string;
  chatLabel: string;
  topicLabel?: string;
  eventId: string;
  senderId: string;
  senderLabel?: string;
  mentioned: boolean;
  text: string;
  quotedMessage?: WorldQuotedMessage;
  replyToMessageId?: string;
  metadata?: Record<string, unknown>;
  githubResourceKind?: WorldGitHubResourceKind;
  parts?: WorldMessagePart[];
  attachments: EnvelopeAttachment[];
  historyAttachments: WorldHistoryAttachment[];
  timestampMs: number;
  feishuMeta?: {
    appId: string;
    tenantKey: string;
    messageType: string;
    rawContent: string;
    rootId?: string;
    parentId?: string;
    mentions: Array<{ openId?: string; key?: string }>;
  };
  rawFrame: Record<string, unknown>;
}

export interface ParsedScopeKey {
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatId: string;
  threadId?: string;
  githubResourceKind?: WorldGitHubResourceKind;
}

export interface KnownBotSelfIdentity {
  selfOpenId?: string;
  selfId?: string;
  selfUsername?: string;
}

export type PlatformFrameNormalizer = (
  req: WorldIngestRequest,
  nowMs: number,
  knownBotSelf?: KnownBotSelfIdentity,
) => NormalizedFrame | null;

// ---- Core Utility Helpers ----

export function sha256Hex(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function toSafeOpaqueId(raw: string): string {
  const trimmed = raw.trim();
  if (SAFE_OPAQUE_ID_RE.test(trimmed)) return trimmed;
  return sha256Hex(trimmed);
}

export function toWorldId(raw: string, prefix = "id"): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 96);
  if (cleaned && /^[A-Za-z0-9_-]{1,128}$/.test(cleaned)) return cleaned;
  return `${prefix}_${sha256Hex(raw).slice(0, 16)}`;
}

export function toNumericId(raw: string, allowNegative: boolean): string {
  const trimmed = raw.trim();
  if (allowNegative ? /^-?[1-9][0-9]{0,19}$/.test(trimmed) : /^[1-9][0-9]{0,19}$/.test(trimmed)) {
    return trimmed;
  }
  const hex = sha256Hex(trimmed).slice(0, 12);
  const num = (BigInt("0x" + hex) % 900_000_000_000n) + 100_000_000_000n;
  return allowNegative ? `-${num.toString()}` : num.toString();
}

export function toSnowflake(raw: string): string {
  const trimmed = raw.trim();
  if (/^[1-9][0-9]{0,19}$/.test(trimmed)) return trimmed;
  const hex = sha256Hex(trimmed).slice(0, 14);
  const num = (BigInt("0x" + hex) % 8_000_000_000_000_000n) + 1_000_000_000_000_000n;
  return num.toString();
}

export function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned || `world-${Date.now().toString(36)}`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export function isWorldPlatform(v: unknown): v is WorldPlatform {
  return (
    v === "qq" ||
    v === "feishu" ||
    v === "telegram" ||
    v === "discord" ||
    v === "wechat" ||
    v === "github"
  );
}

export function parseScopeKey(
  scopeKey: string,
  fallbackPlatform: WorldPlatform,
  fallbackBotId = "default",
  fallbackChatKind: WorldChatKind = "group",
): ParsedScopeKey {
  const parts = scopeKey.split("/");
  const platform = isWorldPlatform(parts[0]) ? parts[0] : fallbackPlatform;
  const botId = parts[1] || fallbackBotId;
  if (platform === "github") {
    const ghParsed = parseGitHubScopePath(scopeKey);
    if (ghParsed) {
      return {
        platform: "github",
        botId: ghParsed.botId,
        chatKind: "group",
        chatId: `${ghParsed.owner}/${ghParsed.repo}`,
        threadId: String(ghParsed.number),
        githubResourceKind: ghParsed.resourceKind,
      };
    }
    if (parts[2] === "repo" && parts[3] && parts[4]) {
      const chatId = `${parts[3]}/${parts[4]}`;
      const threadId =
        (parts[5] === "issue" ||
          parts[5] === "pr" ||
          parts[5] === "discussion" ||
          parts[5] === "thread" ||
          parts[5] === "topic") &&
        parts[6]
          ? parts[6]
          : undefined;
      const githubResourceKind: WorldGitHubResourceKind | undefined =
        parts[5] === "pr"
          ? "pr"
          : parts[5] === "discussion"
            ? "discussion"
            : parts[5] === "issue"
              ? "issue"
              : undefined;
      return {
        platform: "github",
        botId,
        chatKind: "group",
        chatId,
        ...(threadId ? { threadId } : {}),
        ...(githubResourceKind ? { githubResourceKind } : {}),
      };
    }
    if (
      (parts[2] === "group" || parts[2] === "private" || parts[2] === "dm") &&
      parts[3] &&
      parts[4] &&
      (parts[5] === "thread" ||
        parts[5] === "topic" ||
        parts[5] === "issue" ||
        parts[5] === "pr" ||
        parts[5] === "discussion") &&
      parts[6]
    ) {
      return {
        platform: "github",
        botId,
        chatKind: parts[2] === "private" || parts[2] === "dm" ? "private" : "group",
        chatId: `${parts[3]}/${parts[4]}`,
        threadId: parts[6],
        ...(parts[5] === "pr" || parts[5] === "discussion" || parts[5] === "issue"
          ? { githubResourceKind: parts[5] }
          : {}),
      };
    }
    if ((parts[2] === "group" || parts[2] === "repo") && parts[3] && parts[4] && !parts[5]) {
      return {
        platform: "github",
        botId,
        chatKind: "group",
        chatId: `${parts[3]}/${parts[4]}`,
      };
    }
  }
  const chatKind: WorldChatKind =
    parts[2] === "private" || parts[2] === "dm"
      ? "private"
      : parts[2] === "group"
        ? "group"
        : fallbackChatKind;
  const chatId = parts[3] || "default";
  const threadId =
    (parts[4] === "topic" || parts[4] === "thread") && parts[5] ? parts[5] : undefined;
  return { platform, botId, chatKind, chatId, ...(threadId ? { threadId } : {}) };
}

export function stripLeadingMention(text: string, pattern: RegExp): string {
  return text.replace(pattern, "").trim();
}

// ---- Attachment & Multimodal Helpers ----

export function normalizeAttachments(
  rawList: unknown,
): { envelope: EnvelopeAttachment[]; history: WorldHistoryAttachment[] } {
  if (!Array.isArray(rawList) || rawList.length === 0) {
    return { envelope: [], history: [] };
  }
  const envelope: EnvelopeAttachment[] = [];
  const history: WorldHistoryAttachment[] = [];

  for (const item of rawList.slice(0, 4)) {
    if (!isRecord(item)) continue;
    const explicitKind = asNonEmptyString(item.kind);
    const mime = String(item.content_type ?? item.mime ?? "").toLowerCase();
    const fileName = asNonEmptyString(item.name ?? item.filename);

    let kind: EnvelopeAttachment["kind"];
    if (
      explicitKind === "voice" ||
      explicitKind === "image" ||
      explicitKind === "file" ||
      explicitKind === "unsupported"
    ) {
      kind = explicitKind;
    } else if (mime === "voice" || mime.startsWith("audio/")) {
      kind = "voice";
    } else if (mime === "image" || mime.startsWith("image/")) {
      kind = "image";
    } else if (mime || fileName) {
      kind = "file";
    } else {
      kind = "unsupported";
    }

    if (kind === "voice") {
      const asrText = asNonEmptyString(
        item.content ?? item.asr_refer_text ?? item.asr_text ?? item.text,
      );
      const explicitTranscript = item.transcript;
      const available =
        Boolean(asrText) &&
        asrText !== UNAVAILABLE_SENTINEL &&
        explicitTranscript !== "unavailable";
      envelope.push({
        kind: "voice",
        transcript: available ? "platform_asr" : "unavailable",
        content: available ? asrText!.slice(0, 32_000) : UNAVAILABLE_SENTINEL,
      });
      history.push({
        kind: "voice",
        label: available ? "语音转写" : "语音（未转写）",
        ...(available ? { text: asrText!.slice(0, 4_000) } : {}),
      });
    } else if (kind === "image") {
      const content = asNonEmptyString(item.content ?? item.url) ?? UNAVAILABLE_SENTINEL;
      envelope.push({ kind: "image", content: content.slice(0, 32_000) });
      history.push({ kind: "image", label: fileName ? `图片 · ${fileName}` : "图片" });
    } else if (kind === "file") {
      const content = asNonEmptyString(item.content ?? item.text) ?? UNAVAILABLE_SENTINEL;
      envelope.push({
        kind: "file",
        ...(fileName ? { name: fileName.slice(0, 120) } : {}),
        content: content.slice(0, 32_000),
      });
      history.push({
        kind: "file",
        label: fileName ? `文件 · ${fileName}` : "文件",
        ...(content !== UNAVAILABLE_SENTINEL ? { text: content.slice(0, 4_000) } : {}),
      });
    } else {
      envelope.push({ kind: "unsupported", content: UNAVAILABLE_SENTINEL });
      history.push({ kind: "unsupported", label: "暂不支持的附件" });
    }
  }

  return { envelope, history };
}

export function normalizeMessageParts(raw: unknown): WorldMessagePart[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: WorldMessagePart[] = [];
  for (const item of raw.slice(0, 64)) {
    if (!isRecord(item)) continue;
    const type = asNonEmptyString(item.type);
    if (!type || type.length > 64) continue;
    const part: WorldMessagePart = { ...item, type };
    if (typeof item.text === "string") part.text = item.text.slice(0, 4_000);
    if (typeof item.target === "string") part.target = item.target.slice(0, 160);
    out.push(part);
  }
  return out.length > 0 ? out : undefined;
}

export function normalizeQuotedMessage(raw: unknown): WorldQuotedMessage | undefined {
  if (!isRecord(raw)) return undefined;
  const text = typeof raw.text === "string" ? raw.text.trim() : "";
  if (!text) return undefined;
  const id = raw.id !== undefined && raw.id !== null ? String(raw.id).trim() : undefined;
  const senderName = asNonEmptyString(raw.senderName);
  return {
    ...(id ? { id } : {}),
    ...(senderName ? { senderName: senderName.slice(0, 80) } : {}),
    text: text.length > 400 ? `${text.slice(0, 400)}…` : text,
  };
}

export function inferInboundMimeType(filePath: string, explicitMime?: string): string {
  const clean = explicitMime?.split(";")[0]?.trim().toLowerCase();
  if (clean && clean !== "application/octet-stream") return clean;
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
  };
  return map[ext] ?? "image/png";
}

const READABLE_TEXT_EXTS = new Set([
  ".txt", ".md", ".markdown", ".json", ".jsonl", ".yaml", ".yml", ".toml",
  ".ini", ".cfg", ".conf", ".env", ".csv", ".tsv", ".xml", ".html", ".htm",
  ".css", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".rb", ".go",
  ".rs", ".java", ".kt", ".c", ".h", ".cpp", ".hpp", ".cs", ".sh", ".bash",
  ".ps1", ".sql", ".log",
]);

export function isReadableTextFile(filePath: string, mimeType?: string): boolean {
  const mime = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/javascript" ||
    mime === "application/typescript" ||
    mime === "application/x-yaml" ||
    mime === "application/yaml"
  ) {
    return true;
  }
  return READABLE_TEXT_EXTS.has(path.extname(filePath).toLowerCase());
}

export function mergeStagedAttachments(
  normalized: NormalizedFrame,
  staged: readonly WorldHistoryAttachment[] | undefined,
): NormalizedFrame {
  if (!staged || staged.length === 0) return normalized;
  const bounded = staged.slice(0, 4);
  const envelope: EnvelopeAttachment[] = bounded.map((att) => {
    if (att.kind === "voice") {
      const hasText = Boolean(att.text && att.text.trim() !== "");
      return {
        kind: "voice",
        transcript: hasText ? "platform_asr" : "unavailable",
        content: hasText ? att.text!.slice(0, 32_000) : att.localPath || UNAVAILABLE_SENTINEL,
      };
    }
    if (att.kind === "image") {
      return {
        kind: "image",
        ...(att.fileName ? { name: att.fileName.slice(0, 120) } : {}),
        content: (att.localPath || att.mediaId || att.label || UNAVAILABLE_SENTINEL).slice(0, 32_000),
      };
    }
    if (att.kind === "file") {
      return {
        kind: "file",
        ...(att.fileName ? { name: att.fileName.slice(0, 120) } : {}),
        content: (att.text || att.localPath || att.mediaId || UNAVAILABLE_SENTINEL).slice(0, 32_000),
      };
    }
    return { kind: "unsupported", content: UNAVAILABLE_SENTINEL };
  });
  return {
    ...normalized,
    attachments: envelope,
    historyAttachments: bounded.map((a) => ({ ...a })),
  };
}

// ---- Per-Platform Frame Normalizers ----

export function normalizeQqFrame(
  req: WorldIngestRequest,
  nowMs: number,
  knownBotSelf?: KnownBotSelfIdentity,
): NormalizedFrame {
  const { frame } = req;
  const fallbackBotId = req.botId?.trim() || "default";
  const t = asNonEmptyString(frame.t) ?? "GROUP_AT_MESSAGE_CREATE";
  const d = isRecord(frame.d) ? frame.d : frame;
  const author = isRecord(d.author) ? d.author : {};
  const isPrivate = t === "C2C_MESSAGE_CREATE";
  const chatKind: WorldChatKind = isPrivate ? "private" : "group";
  const senderId =
    asNonEmptyString(author.member_openid) ??
    asNonEmptyString(author.user_openid) ??
    asNonEmptyString(author.id) ??
    "qq_user";
  const chatId = isPrivate
    ? (asNonEmptyString(author.user_openid) ?? senderId)
    : (asNonEmptyString(d.group_openid) ?? asNonEmptyString(d.group_id) ?? "qq_group");
  const eventId = asNonEmptyString(d.id) ?? `qq_${nowMs}_${randomUUID().slice(0, 8)}`;
  const rawContent = typeof d.content === "string" ? d.content : "";
  const qqMentions = Array.isArray(d.mentions) ? d.mentions : [];
  const selfMentionObj = qqMentions.find(
    (m) =>
      isRecord(m) &&
      (m.is_you === true ||
        (knownBotSelf?.selfId && String(m.id ?? "").trim() === knownBotSelf.selfId)),
  ) as Record<string, unknown> | undefined;
  const mentioned =
    t === "GROUP_AT_MESSAGE_CREATE"
      ? true
      : t === "GROUP_MESSAGE_CREATE"
        ? d.mentioned === true || Boolean(selfMentionObj)
        : false;
  let cleanText = rawContent.trim();
  if (mentioned) {
    if (selfMentionObj && typeof selfMentionObj.id === "string" && selfMentionObj.id.trim() !== "") {
      const escapedId = selfMentionObj.id.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      cleanText = stripLeadingMention(cleanText, new RegExp(`^<@!?${escapedId}>\\s*`));
    }
    cleanText = stripLeadingMention(cleanText, /^<@!?[^>]+>\s*/);
  }
  const att = normalizeAttachments(d.attachments);
  const parts = normalizeMessageParts(d.parts ?? frame.parts);
  return {
    platform: "qq",
    botId: fallbackBotId,
    chatKind,
    chatId,
    chatLabel:
      asNonEmptyString(d.group_name) ?? (isPrivate ? "QQ 私聊" : `QQ 群 ${chatId.slice(-6)}`),
    eventId,
    senderId,
    senderLabel: asNonEmptyString(author.username ?? author.nick ?? author.nickname),
    mentioned,
    text: cleanText,
    ...(parts ? { parts } : {}),
    attachments: att.envelope,
    historyAttachments: att.history,
    timestampMs: nowMs,
    rawFrame: frame,
  };
}

export function normalizeFeishuFrame(
  req: WorldIngestRequest,
  nowMs: number,
  knownBotSelf?: KnownBotSelfIdentity,
): NormalizedFrame | null {
  const { frame } = req;
  const fallbackBotId = req.botId?.trim() || "default";
  const header = isRecord(frame.header) ? frame.header : {};
  const event = isRecord(frame.event) ? frame.event : frame;
  const sender = isRecord(event.sender) ? event.sender : {};
  const senderType = asNonEmptyString(sender.sender_type) ?? "user";
  if (senderType !== "user") return null;
  const senderIdObj = isRecord(sender.sender_id) ? sender.sender_id : {};
  const senderId =
    asNonEmptyString(senderIdObj.open_id) ??
    asNonEmptyString(senderIdObj.user_id) ??
    asNonEmptyString(senderIdObj.union_id) ??
    "fs_user";
  const message = isRecord(event.message) ? event.message : {};
  const chatType = asNonEmptyString(message.chat_type) ?? "group";
  const chatKind: WorldChatKind = chatType === "p2p" ? "private" : "group";
  const chatId = asNonEmptyString(message.chat_id) ?? "fs_chat";
  const threadId = asNonEmptyString(message.thread_id);
  const rootId = asNonEmptyString(message.root_id);
  const parentId = asNonEmptyString(message.parent_id);
  const eventId = asNonEmptyString(message.message_id) ?? `fs_${nowMs}_${randomUUID().slice(0, 8)}`;
  const appId = asNonEmptyString(header.app_id) ?? fallbackBotId;
  const tenantKey = asNonEmptyString(header.tenant_key) ?? "tenant_default";
  const messageType = asNonEmptyString(message.message_type) ?? "text";
  const rawContent =
    typeof message.content === "string" ? message.content : JSON.stringify({ text: "" });
  const rawMentions = Array.isArray(message.mentions) ? message.mentions : [];
  const mentions = rawMentions.filter(isRecord).map((m) => ({
    openId: isRecord(m.id) ? asNonEmptyString(m.id.open_id) : asNonEmptyString(m.openId),
    key: asNonEmptyString(m.key),
  }));

  let parsedContent: Record<string, unknown> = {};
  try {
    const p: unknown = JSON.parse(rawContent);
    if (isRecord(p)) parsedContent = p;
  } catch {
    parsedContent = { text: rawContent };
  }

  let text = "";
  const extraAttachments: unknown[] = Array.isArray(message.attachments) ? message.attachments : [];
  if (messageType === "text") {
    text = typeof parsedContent.text === "string" ? parsedContent.text : "";
  } else if (messageType === "audio") {
    extraAttachments.push({
      kind: "voice",
      content: parsedContent.asr_text ?? parsedContent.text,
      transcript: parsedContent.asr_text || parsedContent.text ? "platform_asr" : "unavailable",
    });
  } else if (messageType === "image") {
    extraAttachments.push({ kind: "image", content: parsedContent.image_key ?? UNAVAILABLE_SENTINEL });
  } else if (messageType === "file") {
    extraAttachments.push({
      kind: "file",
      name: parsedContent.file_name,
      content: parsedContent.text ?? UNAVAILABLE_SENTINEL,
    });
  } else {
    extraAttachments.push({ kind: "unsupported", content: UNAVAILABLE_SENTINEL });
  }

  const botOpenId = knownBotSelf?.selfOpenId;
  const myMentions = mentions.filter(
    (m) => m.key && (!botOpenId || !m.openId || m.openId === botOpenId),
  );
  const mentioned = myMentions.some((m) => m.key && text.includes(m.key));
  let cleanText = text.trim();
  for (const m of myMentions) {
    if (m.key && cleanText.startsWith(m.key)) {
      cleanText = cleanText.slice(m.key.length).trim();
    }
  }
  const att = normalizeAttachments(extraAttachments);
  const parts = normalizeMessageParts(message.parts ?? frame.parts);
  return {
    platform: "feishu",
    botId: req.botId?.trim() || appId,
    chatKind,
    chatId,
    ...(threadId ? { threadId } : {}),
    chatLabel:
      asNonEmptyString(message.chat_name) ??
      (chatKind === "private" ? "飞书私聊" : `飞书群 ${chatId.slice(-6)}`),
    ...(threadId ? { topicLabel: `话题 ${threadId.slice(-6)}` } : {}),
    eventId,
    senderId,
    senderLabel: asNonEmptyString(sender.name),
    mentioned,
    text: cleanText,
    ...(parts ? { parts } : {}),
    attachments: att.envelope,
    historyAttachments: att.history,
    timestampMs: nowMs,
    feishuMeta: {
      appId,
      tenantKey,
      messageType,
      rawContent,
      ...(rootId ? { rootId } : {}),
      ...(parentId ? { parentId } : {}),
      mentions,
    },
    rawFrame: frame,
  };
}

export function normalizeTelegramFrame(
  req: WorldIngestRequest,
  nowMs: number,
  knownBotSelf?: KnownBotSelfIdentity,
): NormalizedFrame | null {
  const { frame } = req;
  const fallbackBotId = req.botId?.trim() || "default";
  const msg = isRecord(frame.message) ? frame.message : frame;
  const from = isRecord(msg.from) ? msg.from : {};
  if (from.is_bot === true) return null;
  const chat = isRecord(msg.chat) ? msg.chat : {};
  const chatType = asNonEmptyString(chat.type) ?? "group";
  const chatKind: WorldChatKind = chatType === "private" ? "private" : "group";
  const chatId = chat.id !== undefined && chat.id !== null ? String(chat.id) : "0";
  const threadRaw = msg.message_thread_id ?? msg.messageThreadId;
  const threadId = threadRaw !== undefined && threadRaw !== null ? String(threadRaw) : undefined;
  const eventId =
    msg.message_id !== undefined && msg.message_id !== null
      ? String(msg.message_id)
      : `tg_${nowMs}_${randomUUID().slice(0, 8)}`;
  const senderId = from.id !== undefined && from.id !== null ? String(from.id) : "tg_user";
  const senderLabel = asNonEmptyString(from.first_name) ?? asNonEmptyString(from.username);
  const rawText =
    typeof msg.text === "string"
      ? msg.text
      : typeof msg.caption === "string"
        ? msg.caption
        : "";
  const entities = Array.isArray(msg.entities)
    ? msg.entities
    : Array.isArray(msg.caption_entities)
      ? msg.caption_entities
      : [];
  const selfUser = knownBotSelf?.selfUsername
    ? `@${knownBotSelf.selfUsername.toLowerCase()}`
    : undefined;

  let mentioned = false;
  let cleanText = rawText.trim();
  for (const entity of entities) {
    if (!isRecord(entity)) continue;
    const eType = asNonEmptyString(entity.type);
    const offset = typeof entity.offset === "number" ? entity.offset : -1;
    const length = typeof entity.length === "number" ? entity.length : 0;
    if (offset < 0 || length <= 0 || offset + length > rawText.length) continue;
    const span = rawText.slice(offset, offset + length);
    if (
      (eType === "mention" && (!selfUser || span.toLowerCase() === selfUser)) ||
      eType === "text_mention" ||
      (eType === "bot_command" && span.includes("@"))
    ) {
      mentioned = true;
      if (offset === 0 && eType === "mention") {
        cleanText = rawText.slice(length).trim();
      } else if (offset === 0 && eType === "bot_command" && span.includes("@")) {
        const cmdOnly = span.slice(0, span.indexOf("@"));
        cleanText = `${cmdOnly}${rawText.slice(length)}`.trim();
      }
    }
  }
  if (selfUser) {
    const selfUserRe = new RegExp(
      `${selfUser.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s|$|[，。！？,.!?])`,
      "gi",
    );
    if (selfUserRe.test(rawText)) {
      mentioned = true;
      cleanText = cleanText.replace(selfUserRe, " ").replace(/\s{2,}/g, " ").trim();
    }
  }
  const replyMsg = isRecord(msg.reply_to_message) ? msg.reply_to_message : null;
  if (replyMsg && !replyMsg.forum_topic_created) {
    const replyFrom = isRecord(replyMsg.from) ? replyMsg.from : {};
    if (
      replyFrom.is_bot === true ||
      (knownBotSelf?.selfId && String(replyFrom.id) === knownBotSelf.selfId)
    ) {
      mentioned = true;
    }
  }

  const extraAttachments: unknown[] = Array.isArray(msg.attachments) ? [...msg.attachments] : [];
  if (isRecord(msg.voice)) {
    extraAttachments.push({
      kind: "voice",
      content: msg.voice.transcript_text ?? msg.voice.text,
      transcript: msg.voice.transcript_text || msg.voice.text ? "platform_asr" : "unavailable",
    });
  }
  if (isRecord(msg.document)) {
    extraAttachments.push({
      kind: "file",
      name: msg.document.file_name,
      content: msg.document.content ?? UNAVAILABLE_SENTINEL,
    });
  }
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    extraAttachments.push({ kind: "image", content: "telegram_photo" });
  }
  const createdTopic = isRecord(msg.forum_topic_created) ? msg.forum_topic_created : null;
  const editedTopic = isRecord(msg.forum_topic_edited) ? msg.forum_topic_edited : null;
  const replyCreatedTopic =
    replyMsg && isRecord(replyMsg.forum_topic_created) ? replyMsg.forum_topic_created : null;
  const replyEditedTopic =
    replyMsg && isRecord(replyMsg.forum_topic_edited) ? replyMsg.forum_topic_edited : null;
  const resolvedTopicName =
    asNonEmptyString(msg._world_topic_name) ??
    asNonEmptyString(editedTopic?.name) ??
    asNonEmptyString(createdTopic?.name) ??
    asNonEmptyString(replyEditedTopic?.name) ??
    asNonEmptyString(replyCreatedTopic?.name);
  const att = normalizeAttachments(extraAttachments);
  const parts = normalizeMessageParts(msg.parts ?? frame.parts);
  const rawReplyQuoted: WorldQuotedMessage | undefined = (() => {
    const explicit = normalizeQuotedMessage(req.quotedMessage ?? frame.quotedMessage);
    if (explicit) return explicit;
    if (!replyMsg) return undefined;
    const rText =
      typeof replyMsg.text === "string" && replyMsg.text.trim() !== ""
        ? replyMsg.text.trim()
        : typeof replyMsg.caption === "string" && replyMsg.caption.trim() !== ""
          ? replyMsg.caption.trim()
          : "";
    if (replyMsg.forum_topic_created && !rText) return undefined;
    const rHasMedia = Boolean(
      (Array.isArray(replyMsg.photo) && replyMsg.photo.length > 0) ||
        isRecord(replyMsg.document) ||
        isRecord(replyMsg.voice) ||
        isRecord(replyMsg.audio),
    );
    const textVal = rText || (rHasMedia ? "[附件]" : "");
    if (!textVal) return undefined;
    const rFrom = isRecord(replyMsg.from) ? replyMsg.from : null;
    const rName = asNonEmptyString(rFrom?.first_name) ?? asNonEmptyString(rFrom?.username);
    const rId =
      replyMsg.message_id !== undefined && replyMsg.message_id !== null
        ? String(replyMsg.message_id)
        : undefined;
    return normalizeQuotedMessage({ id: rId, senderName: rName, text: textVal });
  })();
  return {
    platform: "telegram",
    botId: fallbackBotId,
    chatKind,
    chatId,
    ...(threadId ? { threadId } : {}),
    chatLabel:
      asNonEmptyString(chat.title) ??
      (chatKind === "private" ? "Telegram 私聊" : `Telegram 群 ${chatId}`),
    ...(threadId ? { topicLabel: resolvedTopicName ?? `话题 #${threadId}` } : {}),
    eventId,
    senderId,
    ...(senderLabel ? { senderLabel } : {}),
    mentioned,
    text: cleanText,
    ...(rawReplyQuoted ? { quotedMessage: rawReplyQuoted } : {}),
    ...(parts ? { parts } : {}),
    attachments: att.envelope,
    historyAttachments: att.history,
    timestampMs: nowMs,
    rawFrame: frame,
  };
}

export function normalizeDiscordFrame(
  req: WorldIngestRequest,
  nowMs: number,
  knownBotSelf?: KnownBotSelfIdentity,
): NormalizedFrame | null {
  const { frame } = req;
  const fallbackBotId = req.botId?.trim() || "default";
  const t = asNonEmptyString(frame.t) ?? "MESSAGE_CREATE";
  const d = isRecord(frame.d) ? frame.d : frame;
  const isInteraction = t === "INTERACTION_CREATE";
  const actor = isRecord(d.author)
    ? d.author
    : isRecord(d.member) && isRecord(d.member.user)
      ? d.member.user
      : isRecord(d.user)
        ? d.user
        : {};
  if (actor.bot === true || actor.system === true) return null;
  const isGroup = d.guild_id !== undefined && d.guild_id !== null;
  const chatKind: WorldChatKind = isGroup ? "group" : "private";
  const chatId =
    d.channel_id !== undefined && d.channel_id !== null ? String(d.channel_id) : "dc_channel";
  const threadRaw = d.thread_id ?? d.threadId;
  const threadId = threadRaw !== undefined && threadRaw !== null ? String(threadRaw) : undefined;
  const eventId =
    d.id !== undefined && d.id !== null ? String(d.id) : `dc_${nowMs}_${randomUUID().slice(0, 8)}`;
  const senderId = actor.id !== undefined && actor.id !== null ? String(actor.id) : "dc_user";
  const senderLabel = asNonEmptyString(actor.username ?? actor.global_name);

  let text = "";
  let mentioned = false;
  if (isInteraction) {
    const data = isRecord(d.data) ? d.data : {};
    text =
      asNonEmptyString(data.custom_id) ??
      asNonEmptyString(data.name) ??
      asNonEmptyString(d.content) ??
      "";
    mentioned = true;
  } else {
    const rawContent = typeof d.content === "string" ? d.content : "";
    const mentions = Array.isArray(d.mentions) ? d.mentions.filter(isRecord) : [];
    const selfId = knownBotSelf?.selfId || fallbackBotId;
    const explicitMentionInList = mentions.some(
      (m) => m.id !== undefined && (!selfId || String(m.id) === selfId),
    );
    const selfMentionRe = selfId
      ? new RegExp(`<@!?${selfId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}>`, "g")
      : null;
    const explicitMentionInText = selfMentionRe ? selfMentionRe.test(rawContent) : false;
    const refMsg = isRecord(d.referenced_message) ? d.referenced_message : null;
    const refAuthor = refMsg && isRecord(refMsg.author) ? refMsg.author : null;
    const replyToBot =
      Boolean(refAuthor?.bot === true) ||
      Boolean(selfId && refAuthor?.id !== undefined && String(refAuthor.id) === selfId);
    mentioned = explicitMentionInList || explicitMentionInText || replyToBot;
    if (mentioned) {
      const strippedSelf = selfMentionRe
        ? rawContent.replace(selfMentionRe, " ").replace(/\s{2,}/g, " ").trim()
        : rawContent.trim();
      text = stripLeadingMention(strippedSelf, /^<@!?\d+>\s*/);
    } else {
      text = rawContent.trim();
    }
  }

  const att = normalizeAttachments(d.attachments);
  const parts = normalizeMessageParts(d.parts ?? frame.parts);
  const rawChannelName = asNonEmptyString(d.channel_name);
  const formattedChannelName = rawChannelName
    ? isGroup && !rawChannelName.startsWith("#")
      ? `#${rawChannelName}`
      : rawChannelName
    : isGroup
      ? `Discord 频道 ${chatId.slice(-6)}`
      : "Discord 私聊";
  const rawThreadName = asNonEmptyString(d.thread_name);
  const discordQuoted: WorldQuotedMessage | undefined = (() => {
    const explicit = normalizeQuotedMessage(req.quotedMessage ?? frame.quotedMessage);
    if (explicit) return explicit;
    const refMsg = isRecord(d.referenced_message) ? d.referenced_message : null;
    if (!refMsg) return undefined;
    const rContent = typeof refMsg.content === "string" ? refMsg.content.trim() : "";
    const rHasAtts = Array.isArray(refMsg.attachments) && refMsg.attachments.length > 0;
    const rText = rContent || (rHasAtts ? "[附件]" : "");
    if (!rText) return undefined;
    const rAuthor = isRecord(refMsg.author) ? refMsg.author : null;
    const rName = asNonEmptyString(rAuthor?.global_name ?? rAuthor?.username);
    const rId = refMsg.id !== undefined && refMsg.id !== null ? String(refMsg.id) : undefined;
    return normalizeQuotedMessage({ id: rId, senderName: rName, text: rText });
  })();
  return {
    platform: "discord",
    botId: fallbackBotId,
    chatKind,
    chatId,
    ...(threadId ? { threadId } : {}),
    chatLabel: formattedChannelName,
    ...(threadId ? { topicLabel: rawThreadName ?? `子区 ${threadId.slice(-6)}` } : {}),
    eventId,
    senderId,
    ...(senderLabel ? { senderLabel } : {}),
    mentioned,
    text,
    ...(discordQuoted ? { quotedMessage: discordQuoted } : {}),
    ...(parts ? { parts } : {}),
    attachments: att.envelope,
    historyAttachments: att.history,
    timestampMs: nowMs,
    rawFrame: frame,
  };
}

export function normalizeGitHubFrame(
  req: WorldIngestRequest,
  nowMs: number,
): NormalizedFrame | null {
  const { frame } = req;
  if (frame.isBot === true) return null;
  const fallbackBotId = req.botId?.trim() || "default";
  const scopeParsed = req.scopeKey ? parseGitHubScopePath(req.scopeKey) : null;
  const owner = asNonEmptyString(frame.owner) ?? scopeParsed?.owner;
  const repo = asNonEmptyString(frame.repo) ?? scopeParsed?.repo;
  const fullRepo =
    owner && repo
      ? `${owner}/${repo}`
      : (asNonEmptyString(frame.repoFullName ?? frame.repository) ?? "github/repo");
  const numRaw =
    frame.number ??
    frame.issueNumber ??
    frame.prNumber ??
    frame.discussionNumber ??
    scopeParsed?.number;
  const threadId =
    numRaw !== undefined && numRaw !== null && String(numRaw).trim() !== ""
      ? String(numRaw).trim()
      : undefined;
  const rawKind = asNonEmptyString(frame.resourceKind ?? frame.kind)?.toLowerCase();
  const resourceKind: WorldGitHubResourceKind =
    rawKind === "discussion"
      ? "discussion"
      : rawKind === "pr" || frame.isPullRequest === true
        ? "pr"
        : (scopeParsed?.resourceKind ?? "issue");
  const issueTitle = asNonEmptyString(frame.issueTitle ?? frame.discussionTitle ?? frame.title);
  const topicLabel = threadId
    ? resourceKind === "discussion"
      ? issueTitle
        ? `Discussion #${threadId} ${issueTitle}`
        : `Discussion #${threadId}`
      : issueTitle
        ? `#${threadId} ${issueTitle}`
        : `#${threadId}`
    : issueTitle;
  const defaultChatLabel =
    resourceKind === "discussion" && threadId
      ? `${fullRepo} Discussion #${threadId}`
      : resourceKind === "pr" && threadId
        ? `${fullRepo} #${threadId} (PR)`
        : fullRepo;
  const chatLabel =
    asNonEmptyString(req.chatLabel) ?? asNonEmptyString(frame.chatLabel) ?? defaultChatLabel;
  const commentIdRaw = frame.commentId ?? frame.reviewCommentId ?? frame.id;
  const eventId =
    commentIdRaw !== undefined && commentIdRaw !== null && String(commentIdRaw).trim() !== ""
      ? String(commentIdRaw).trim()
      : `gh_${nowMs}_${randomUUID().slice(0, 8)}`;
  const authorIdRaw = frame.authorId;
  const authorLogin = asNonEmptyString(frame.authorLogin ?? frame.author);
  const senderId =
    authorIdRaw !== undefined && authorIdRaw !== null && String(authorIdRaw).trim() !== ""
      ? String(authorIdRaw).trim()
      : (authorLogin ?? "gh_user");
  const rawBody =
    typeof frame.body === "string"
      ? frame.body
      : typeof frame.text === "string"
        ? frame.text
        : "";
  const text = rawBody.trim();
  const mentioned = frame.mentioned === true;
  const att = normalizeAttachments(frame.attachments);
  const parts = normalizeMessageParts(frame.parts);
  const quotedMessage = normalizeQuotedMessage(req.quotedMessage ?? frame.quotedMessage);
  const frameMeta = isRecord(frame.metadata) ? frame.metadata : {};
  const mergedMeta: Record<string, unknown> = {
    ...frameMeta,
    ...(req.metadata ?? {}),
    resourceKind,
  };
  const reviewCommentIdRaw =
    frame.reviewCommentId ??
    frame.inReplyToId ??
    frameMeta.reviewCommentId ??
    req.metadata?.reviewCommentId;
  if (
    reviewCommentIdRaw !== undefined &&
    reviewCommentIdRaw !== null &&
    String(reviewCommentIdRaw).trim() !== ""
  ) {
    mergedMeta.reviewCommentId = String(reviewCommentIdRaw).trim();
  }
  const discussionNodeId = asNonEmptyString(
    frame.discussionNodeId ?? frameMeta.discussionNodeId ?? req.metadata?.discussionNodeId,
  );
  if (discussionNodeId) mergedMeta.discussionNodeId = discussionNodeId;
  const commentKind = asNonEmptyString(frame.commentKind ?? frameMeta.commentKind);
  if (commentKind) mergedMeta.commentKind = commentKind;
  const diffPath = asNonEmptyString(frame.path ?? frameMeta.path);
  if (diffPath) mergedMeta.path = diffPath;
  if (typeof frame.line === "number") mergedMeta.line = frame.line;
  const replyToMessageId = asNonEmptyString(mergedMeta.reviewCommentId) ?? eventId;
  return {
    platform: "github",
    botId: fallbackBotId,
    chatKind: "group",
    chatId: fullRepo,
    ...(threadId ? { threadId } : {}),
    chatLabel,
    ...(topicLabel ? { topicLabel } : {}),
    eventId,
    senderId,
    ...(authorLogin ? { senderLabel: authorLogin } : {}),
    mentioned,
    text,
    ...(quotedMessage ? { quotedMessage } : {}),
    replyToMessageId,
    metadata: mergedMeta,
    githubResourceKind: resourceKind,
    ...(parts ? { parts } : {}),
    attachments: att.envelope,
    historyAttachments: att.history,
    timestampMs: nowMs,
    rawFrame: frame,
  };
}

export function normalizeWechatFrame(
  req: WorldIngestRequest,
  nowMs: number,
): NormalizedFrame {
  const { frame } = req;
  const fallbackBotId = req.botId?.trim() || "default";
  const chatKind: WorldChatKind = frame.chatKind === "group" ? "group" : "private";
  const chatId = asNonEmptyString(frame.chatId ?? frame.from) ?? "wx_chat";
  const senderId = asNonEmptyString(frame.senderId ?? frame.from) ?? chatId;
  const eventId =
    asNonEmptyString(frame.id ?? frame.messageId) ?? `wx_${nowMs}_${randomUUID().slice(0, 8)}`;
  const text = (asNonEmptyString(frame.text ?? frame.content) ?? "").trim();
  const att = normalizeAttachments(frame.attachments);
  const parts = normalizeMessageParts(frame.parts);
  return {
    platform: "wechat",
    botId: fallbackBotId,
    chatKind,
    chatId,
    chatLabel:
      asNonEmptyString(frame.chatLabel) ?? (chatKind === "private" ? "微信私聊" : "微信群聊"),
    eventId,
    senderId,
    senderLabel: asNonEmptyString(frame.senderLabel),
    mentioned: frame.mentioned === true || chatKind === "private",
    text,
    ...(parts ? { parts } : {}),
    attachments: att.envelope,
    historyAttachments: att.history,
    timestampMs: nowMs,
    rawFrame: frame,
  };
}

export const PLATFORM_FRAME_NORMALIZERS: Readonly<Record<WorldPlatform, PlatformFrameNormalizer>> = {
  qq: normalizeQqFrame,
  feishu: normalizeFeishuFrame,
  telegram: normalizeTelegramFrame,
  discord: normalizeDiscordFrame,
  wechat: normalizeWechatFrame,
  github: normalizeGitHubFrame,
};

export function normalizePlatformFrame(
  req: WorldIngestRequest,
  nowMs: number,
  knownBotSelf?: KnownBotSelfIdentity,
): NormalizedFrame | null {
  const normalizer = PLATFORM_FRAME_NORMALIZERS[req.platform] ?? normalizeWechatFrame;
  return normalizer(req, nowMs, knownBotSelf);
}
