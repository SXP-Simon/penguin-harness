/**
 * Shared types, official endpoint defaults, secret redaction, and HTTP/WS helpers
 * for the unified 5-platform World transport layer (QQ, Feishu, Telegram, Discord, WeChat).
 */
import type {
  WorldAccountCredentialsInput,
  WorldChatKind,
  WorldDiagnosticStage,
  WorldHistoryAttachment,
  WorldHistoryMessage,
  WorldOutboundButton,
  WorldPlatform,
  WorldQuotedMessage,
  WorldTransportState,
  WorldTransportStatusInfo,
} from "../world-vocabulary.js";

export type { WorldQuotedMessage };

/** Official REST API base URLs (production defaults — zero mock branches). */
export const OFFICIAL_API_BASE_URLS: Readonly<Record<WorldPlatform, string>> = {
  qq: "https://api.bot.qq.com",
  feishu: "https://open.feishu.cn",
  telegram: "https://api.telegram.org",
  discord: "https://discord.com/api/v10",
  wechat: "https://ilinkai.weixin.qq.com",
  github: "https://api.github.com",
};

/** Official Discord Gateway v10 WebSocket fallback URL. */
export const OFFICIAL_DISCORD_GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";

/** Human-readable Chinese labels for transport states. */
export const TRANSPORT_STATE_LABELS: Readonly<Record<WorldTransportState, string>> = {
  connected: "已连接",
  connecting: "正在连接",
  reconnecting: "自动重连中",
  disconnected: "已断开",
  demo: "演示/离线模式",
  error: "连接异常",
};

/** Credentials stored in the isolated credential vault (never persisted in SQLite config_json). */
export type WorldTransportCredentials = WorldAccountCredentialsInput;

/** Per-account configurable transport endpoints and timing knobs. */
export interface WorldTransportEndpointConfig {
  apiBaseUrl?: string;
  gatewayUrl?: string;
  pollIntervalMs?: number;
  heartbeatMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  liveTransport?: boolean;
}

/** Normalized inbound frame carried by any live platform transport toward WorldLiveController. */
export interface WorldTransportNormalizedFrame extends Record<string, unknown> {
  /** Optional reply-quote context (Telegram `reply_to_message` / Discord `referenced_message`). */
  quotedMessage?: WorldQuotedMessage;
}

/** Normalized inbound event emitted by any live platform transport toward WorldLiveController. */
export interface WorldTransportInboundPayload {
  platform: WorldPlatform;
  botId: string;
  frame: WorldTransportNormalizedFrame;
  scopeKey?: string;
  /** Optional human-readable chat/group name resolved from platform metadata (e.g. QQ `group_name`). */
  chatLabel?: string;
  /** Optional reply-quote context forwarded alongside the frame. */
  quotedMessage?: WorldQuotedMessage;
  /** Live platform-reported group permissions (e.g. QQ `bot_state` or `GROUP_MESSAGE_CREATE` full-message proof). */
  platformPermissions?: {
    observeAll?: boolean;
    proactiveSend?: boolean;
    receiveScope?: string;
    adminPermissions?: Record<string, boolean>;
  };
  interactionId?: string;
  attachments?: WorldHistoryAttachment[];
  /** WeChat iLink per-peer context_token for interactive reply window tracking. */
  contextToken?: string;
}

/** Unified outbound message delivery request. */
export interface WorldTransportOutboundRequest {
  scopeKey: string;
  chatKind: WorldChatKind;
  chatId: string;
  threadId?: string;
  replyToMessageId?: string;
  text: string;
  markdown?: boolean;
  mode: "reply" | "send";
  attachments?: Array<{
    kind: "image" | "file" | "voice";
    filePath: string;
    fileName?: string;
    mimeType?: string;
  }>;
  /** Optional native interactive button rows (Telegram inline_keyboard / Discord Action Row components). */
  buttons?: WorldOutboundButton[][];
  /** Optional platform-specific delivery metadata (e.g. GitHub PR review comment reply ID or Discussion node ID). */
  metadata?: Record<string, unknown>;
  contextToken?: string;
}

/** Unified outbound message delivery result. */
export interface WorldTransportOutboundResult {
  ok: boolean;
  remoteMessageId?: string;
  attachments?: WorldHistoryAttachment[];
  errorCode?: string;
  errorMessage?: string;
  /** True when the network call timed out or aborted mid-flight and delivery outcome is unknown. */
  uncertain?: boolean;
}

/** Live protocol credential & connectivity probe result (guaranteed secret-free). */
export interface WorldTransportProbeResult {
  ok: boolean;
  stage: WorldDiagnosticStage;
  identityLabel?: string;
  detail: string;
  fixHint?: string;
  httpStatus?: number;
  permissionWarnings?: string[];
}

/** Remote history pull result (Feishu & Discord return `source: "remote"`; others `supported: false`). */
export interface WorldTransportHistoryResult {
  ok: boolean;
  supported: boolean;
  source: "remote" | "none";
  messages: WorldHistoryMessage[];
  notice?: string;
  errorCode?: string;
}

/** Platform-specific dynamic action call result. */
export interface WorldTransportActionResult {
  ok: boolean;
  action: string;
  result?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
}

/** Controlled media stager injected by WorldTransportSupervisor into each platform transport. */
export interface WorldTransportMediaStager {
  stageInboundMedia(input: {
    scopeKey: string;
    kind: WorldHistoryAttachment["kind"];
    data: Buffer;
    fileName?: string;
    mimeType?: string;
    mediaId?: string;
    retain: boolean;
    label?: string;
  }): Promise<WorldHistoryAttachment>;
  shouldRetainScopeMedia(scopeKey: string): boolean;
}

/** Lifecycle & inbound callbacks provided by WorldTransportSupervisor to each transport. */
export interface WorldTransportCallbacks {
  onInbound(payload: WorldTransportInboundPayload): void | Promise<void>;
  onStatusChange?(status: WorldTransportStatusInfo): void;
  log?(line: string): void;
}

/** Common constructor options shared by all 5 platform transports. */
export interface WorldTransportOptions {
  botId: string;
  credentials: WorldTransportCredentials;
  endpoints?: WorldTransportEndpointConfig;
  callbacks: WorldTransportCallbacks;
  mediaStager?: WorldTransportMediaStager;
}

/** Unified 5-platform transport contract. */
export interface WorldPlatformTransport {
  readonly platform: WorldPlatform;
  readonly botId: string;
  getStatus(): WorldTransportStatusInfo;
  start(): Promise<void>;
  stop(): Promise<void>;
  probe(): Promise<WorldTransportProbeResult>;
  sendTyping?(req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
  }): Promise<void>;
  sendMessage(req: WorldTransportOutboundRequest): Promise<WorldTransportOutboundResult>;
  fetchHistory?(req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
    limit: number;
  }): Promise<WorldTransportHistoryResult>;
  downloadAttachment?(req: {
    scopeKey: string;
    mediaId?: string;
    url?: string;
    fileName?: string;
    kind: WorldHistoryAttachment["kind"];
    retain: boolean;
  }): Promise<WorldHistoryAttachment | null>;
  callAction?(req: {
    scopeKey: string;
    chatId: string;
    chatKind: WorldChatKind;
    threadId?: string;
    action: string;
    args?: Record<string, unknown>;
    eventId?: string;
  }): Promise<WorldTransportActionResult>;
}

/** Removes trailing slashes from a configured URL or falls back to the official default. */
export function normalizeBaseUrl(url: string | undefined, fallback: string): string {
  const trimmed = typeof url === "string" ? url.trim() : "";
  const chosen = trimmed !== "" ? trimmed : fallback;
  return chosen.replace(/\/+$/, "");
}

/** Extracts all non-empty secret strings from a credential object for guaranteed redaction. */
export function collectCredentialSecrets(creds?: WorldTransportCredentials | null): string[] {
  if (!creds) return [];
  const secrets: string[] = [];
  for (const val of [creds.appSecret, creds.token, creds.botToken, creds.privateKeyPem]) {
    if (typeof val === "string" && val.trim().length >= 4) {
      secrets.push(val.trim());
    }
  }
  return secrets;
}

/**
 * Redacts all known credentials plus common wire token patterns (`/bot<token>`,
 * `Authorization: Bot/Bearer/QQBot <token>`, PEM private keys, GitHub tokens)
 * from any text before returning or logging.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    if (out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && out.includes(encoded)) {
      out = out.split(encoded).join("[REDACTED]");
    }
  }
  // Redact PEM private key blocks unconditionally
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED_PRIVATE_KEY]",
  );
  // Redact GitHub App / OAuth / PAT tokens (ghs_, ghp_, gho_, ghu_, github_pat_)
  out = out.replace(/\b(?:gh[pous]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/g, "[REDACTED_GH_TOKEN]");
  // Redact Telegram URL-embedded bot tokens (/bot12345:SECRET/...)
  out = out.replace(/\/bot[0-9]{4,}:[^/\s?#]+/gi, "/bot[REDACTED]");
  // Redact explicit Authorization header tokens if echoed
  out = out.replace(/\b(Bearer|Bot|QQBot)\s+[A-Za-z0-9._:-]{8,}/gi, "$1 [REDACTED]");
  return out;
}

/** Returns true if an error represents a timeout or AbortSignal cancellation. */
export function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "AbortError" || err.name === "TimeoutError";
}

/** Formats an unknown thrown value into a concise, secret-redacted message string. */
export function sanitizeErrorText(err: unknown, secrets: readonly string[]): string {
  let raw: string;
  if (err instanceof Error) {
    if (isAbortError(err)) {
      raw = "请求超时";
    } else {
      const cause = (err as { cause?: unknown }).cause;
      if (cause instanceof Error && cause.message.trim() !== "") {
        raw = `${err.message}: ${cause.message}`;
      } else {
        raw = err.message;
      }
    }
  } else {
    raw = String(err);
  }
  return redactSecrets(raw, secrets);
}

/** Exponential backoff delay for reconnect loops (bounded between baseMs and maxMs). */
export function computeReconnectDelayMs(
  attempt: number,
  baseMs = 500,
  maxMs = 30_000,
): number {
  const safeBase = Math.max(20, baseMs);
  const safeMax = Math.max(safeBase, maxMs);
  const exp = Math.max(0, attempt - 1);
  return Math.min(safeBase * 2 ** Math.min(exp, 16), safeMax);
}

/** Abort-aware sleep helper for long-poll backoff loops. */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Safe record check helper. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Best-effort MIME inference from filename extension for multipart uploads & staging. */
export function guessMimeType(fileName: string | undefined, kind: "image" | "file" | "voice" | "unsupported"): string {
  const ext = fileName ? fileName.split(".").pop()?.toLowerCase() ?? "" : "";
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "pdf":
      return "application/pdf";
    case "txt":
    case "md":
      return "text/plain";
    case "json":
      return "application/json";
    case "ogg":
    case "opus":
      return "audio/ogg";
    case "mp3":
      return "audio/mpeg";
    default:
      if (kind === "image") return "image/png";
      if (kind === "voice") return "audio/ogg";
      return "application/octet-stream";
  }
}

/** Sanitizes a filename so staged media stays strictly inside its scope directory. */
export function sanitizeFileName(name: string | undefined, fallback: string): string {
  const base = (name ?? "").replace(/[/\\]+/g, "_").replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]/g, "_").trim();
  const clean = base.replace(/^\.+/, "");
  return clean !== "" ? clean.slice(0, 120) : fallback;
}
