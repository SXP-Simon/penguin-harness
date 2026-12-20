/**
 * World Runtime Bridge — Layer 0 foundation module.
 *
 * Responsibilities:
 * - Shared domain types, constants, `WorldControllerError`, ID & scopeKey utilities
 * - Dynamic `world-im` runtime discovery, protocol v1 negotiation, receiver mounting & routing
 * - Authentic multi-platform inbound frame normalization (`normalizePlatformFrame`)
 * - Pre-send `sendChecked` verification, delivery state tracking, `isSensitiveOrControlText`, `isNoReplyText`
 * - Isolated inbound/outbound multimodal attachment staging helpers
 *
 * ZERO imports from `../world-live-controller.js` or sibling `./world/*.ts` modules.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { MessagingTaskRunnerShape } from "../bridge.js";
import type { MessagingHistory, WorldState } from "../messaging.js";
import type { MessagingChannels } from "../ports.js";
import {
  DELIVERY_STATE_LABELS,
  redactDiagnosticSecrets,
  type WorldImCapabilitiesHooks,
} from "../world-capabilities.js";
import type {
  WorldTransportCredentials,
  WorldTransportOutboundRequest,
  WorldTransportSupervisor,
} from "../world-transports/index.js";
import {
  buildGitHubScopeKey,
  normalizeWorldGroupJoinPolicy,
  normalizeWorldSessionGranularity,
  parseGitHubScopePath,
  type WorldAccountRecord,
  type WorldActivityEntry,
  type WorldActivityKind,
  type WorldApprovalEffect,
  type WorldApprovalRecord,
  type WorldBackMode,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldDeliveryRecord,
  type WorldDeliveryState,
  type WorldDiagnosticStep,
  type WorldDiscoveredScope,
  type WorldEmitMode,
  type WorldGitHubResourceKind,
  type WorldHistoryAttachment,
  type WorldMessagePart,
  type WorldOnMode,
  type WorldOutboundButton,
  type WorldOutboxReceipt,
  type WorldPlatform,
  type WorldQuotedMessage,
  type WorldTransportStatusInfo,
  type WorldTrustedControllerRecord,
  type WorldWorkerRunStatus,
} from "../world-vocabulary.js";

// ---- Shared Constants ----

export const REQUIRED_WORLD_FEATURES = [
  "scopes",
  "origin.reply",
  "qq.receiver",
  "feishu.receiver",
  "telegram.receiver",
  "discord.receiver",
] as const;

export const WORLD_SUBSCRIPTION = "world-live";
export const WORLD_CONSUMER = "world-live";
export const MAX_OUTBOX_ENTRIES = 500;
export const MAX_ACTIVITY_ENTRIES = 100;
export const MAX_DEDUPE_ENTRIES = 5_000;
export const WATCHER_SAFETY_TTL_MS = 10 * 60_000;
export const UNAVAILABLE_SENTINEL = "内容不可用，请勿猜测";
export const SAFE_OPAQUE_ID_RE = /^[A-Za-z0-9_.:/@-]{1,160}$/;
export const DEFAULT_WHITELIST_HINT =
  "已收到来自该聊天的新消息，出于安全默认未自动回复。请在「我的机器人与群」中为它关联对话后再开始回复。";

export const PLATFORM_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub",
};

export const MAX_INBOUND_VISION_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB
export const MAX_INBOUND_TEXT_PREVIEW_BYTES = 16 * 1024; // 16KB

export const STEP_STATUS_LABELS: Readonly<Record<WorldDiagnosticStep["status"], string>> = {
  passed: "通过",
  warning: "提示",
  failed: "失败",
  skipped: "跳过",
};

// ---- World-IM Runtime Protocol Shapes ----

export interface WorldImProtocol {
  major: number;
  features: readonly string[];
}

export interface WorldImReceiverRuntime {
  run(action: string, params?: Record<string, unknown>): unknown;
  sweep?(): void;
}

export interface WorldImReceiver {
  runtime: WorldImReceiverRuntime;
  routes: ReadonlyArray<{ on: string; key: string; bot: string }>;
  owns(event: unknown): boolean;
  state(next: string, transport?: Record<string, unknown>): void;
  accept(event: unknown, send?: unknown, read?: unknown): void;
}

export interface WorldImModule extends WorldImCapabilitiesHooks {
  protocol?: WorldImProtocol;
  negotiate: (request: { major: number; required: readonly string[] }) => WorldImProtocol;
  qqReceiver: (token: string, config: Record<string, unknown>, now?: () => number) => WorldImReceiver;
  qqPeer: (appId: string, kind: "private" | "group", openid: string) => string;
  feishuReceiver: (token: string, config: Record<string, unknown>, now?: () => number) => WorldImReceiver;
  telegramReceiver: (token: string, config: Record<string, unknown>, now?: () => number) => WorldImReceiver;
  discordReceiver: (token: string, config: Record<string, unknown>, now?: () => number) => WorldImReceiver;
  sendChecked?: (
    target: Record<string, unknown>,
    expected: Record<string, unknown>,
    sendFn: () => Promise<unknown>,
    now?: () => number,
  ) => Promise<{ state: WorldDeliveryState; reason?: string; result?: unknown }>;
}

// ---- Core Public & Shared Controller Types ----

export interface WorldSessionRecord {
  sessionId: string;
  projectId: string;
  agentId: string;
  provider?: string;
  modelId?: string;
  workspace?: string;
  title?: string | null;
}

export interface WorldSessionLookup {
  findById(sessionId: string): WorldSessionRecord | null;
  listByProject?(projectId: string): WorldSessionRecord[];
  updateTitle?(sessionId: string, title: string): void;
}

export interface WorldCreateSessionArgs {
  projectId: string;
  agentId: string;
  provider?: string;
  modelId?: string;
  workspace?: string;
  title?: string;
}

export interface WorldDefaultProjectAgent {
  projectId: string;
  agentId: string;
  provider?: string;
  modelId?: string;
  workspace?: string;
}

export interface WorldLiveControllerDeps {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  runner: MessagingTaskRunnerShape;
  channels: MessagingChannels;
  sessions?: WorldSessionLookup;
  createSession?: (args: WorldCreateSessionArgs) => Promise<WorldSessionRecord>;
  resolveDefaultProjectAgent?: (preferredAgentId?: string) => Promise<WorldDefaultProjectAgent | null>;
  runtimePath?: string;
  /** Optional 0o600 JSON vault file for persisting bot credentials outside SQLite. */
  credentialStorePath?: string;
  /** Optional controlled base directory for staging downloaded inbound media. */
  mediaStagingDir?: string;
  /** Optional provider hydrating credentials saved in legacy messaging_bindings rows. */
  legacyCredentialsProvider?: () => Map<string, WorldTransportCredentials>;
  /** Optional maximum number of concurrent running background Workers (default 3). */
  maxConcurrentWorkers?: number;
  log?: (line: string) => void;
  now?: () => number;
}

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

export interface WorldIngestResult {
  outcome:
    | "dispatched"
    | "observed"
    | "duplicate"
    | "ignored"
    | "denied"
    | "discovered_unbound"
    | "rotated"
    | "approval_requested"
    | "approval_resolved"
    | "conflict";
  scopeKey: string;
  eventId: string;
  reason?: string;
  conflictCode?: "stale_view" | "already_resolved" | "not_found";
  duplicate?: boolean;
  sessionId?: string;
  oldSessionId?: string;
  newSessionId?: string;
  autoCreatedSession?: boolean;
  viaWorldRuntime?: boolean;
  bindingNames?: string[];
  approval?: WorldApprovalRecord;
  effect?: WorldApprovalEffect;
  receipts?: WorldOutboxReceipt[];
  delivery?: WorldDeliveryRecord;
  pending?: boolean;
  discoveredScope?: WorldDiscoveredScope;
  whitelistHint?: string;
}

export interface WorldOutboxFilter {
  scopeKey?: string;
  platform?: WorldPlatform;
  sessionId?: string;
  limit?: number;
}

export interface WorldDeliveryFilter {
  scopeKey?: string;
  bindingName?: string;
  state?: WorldDeliveryState;
  limit?: number;
}

export interface WorldActivityFilter {
  scopeKey?: string;
  limit?: number;
}

export interface WorldSplitIndependentResult {
  binding: WorldBindingRecord;
  newSessionId: string;
  previousSessionId: string;
  summary: string;
}

export interface WorldManageBindingArgs {
  operation: "upsert" | "update" | "pause" | "resume" | "remove";
  scopeKey?: string;
  bindingName?: string;
  on?: WorldOnMode;
  observe?: boolean;
  back?: WorldBackMode;
  emit?: WorldEmitMode;
  split?: boolean;
  markdown?: boolean;
  retainHistory?: boolean;
  allowProactiveTool?: boolean;
  syncDesktopOutput?: boolean;
  inboundFilter?: string | null;
  outboundFilter?: string | null;
  sessionId?: string;
  chatLabel?: string;
  topicLabel?: string;
  requestedBy?: string;
}

export interface WorldManageBindingResult {
  ok: boolean;
  operation: WorldManageBindingArgs["operation"];
  requiresApproval?: boolean;
  approval?: WorldApprovalRecord;
  binding?: WorldBindingRecord | null;
  summary?: string;
  code?: string;
  reason?: string;
}

export interface WorldScopeActionArgs {
  scopeKey: string;
  action: string;
  args?: Record<string, unknown>;
  eventId?: string;
}

export interface WorldScopeActionResult {
  ok: boolean;
  status: "allowed" | "locked" | "unsupported";
  action: string;
  scopeKey: string;
  viaTransport?: boolean;
  result?: Record<string, unknown>;
  reason: string;
  unlockHint?: string;
  errorCode?: string;
}

export interface WorldProactiveSendAttachment {
  kind: "image" | "file" | "voice";
  filePath: string;
  fileName?: string;
  mimeType?: string;
}

export interface WorldProactiveSendArgs {
  scopeKey: string;
  text: string;
  sessionId?: string;
  markdown?: boolean;
  /** Optional explicit origin message/event ID for in-place reply (`mode: "reply"`, even when `back: "off"`). */
  replyToMessageId?: string;
  /** Allows desktop/CLI sends to an unbound scope when an enabled account or active live transport exists (default true). */
  allowUnbound?: boolean;
  /** Optional local image/file/voice attachments to send alongside or instead of text. */
  attachments?: WorldProactiveSendAttachment[];
  /** Deterministic pre-send check simulation: target account or scope drift. */
  simulateTargetDrift?: "account" | "scope";
  /** Deterministic pre-send check simulation: ambiguous transport timeout -> `uncertain` (no auto-retry). */
  simulateUncertainError?: boolean;
}

export interface WorldProactiveSendResult {
  ok: boolean;
  code?: string;
  reason: string;
  receipt?: WorldOutboxReceipt;
  delivery?: WorldDeliveryRecord;
}

export interface WorldActiveSessionSummaryItem {
  bindingName: string;
  scopeKey: string;
  sessionId: string;
  platform: WorldPlatform;
  platformLabel: string;
  botId: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  on: WorldOnMode;
  back: WorldBackMode;
  isPassThrough: boolean;
  activeTurn: boolean;
  activeTurnElapsedMs?: number;
  activeTurnStepCount?: number;
  activeTurnLastTool?: string;
  workerStatus?: WorldWorkerRunStatus;
  workerBranch?: string;
  prUrl?: string;
}

export interface WorldActiveSessionsSummary {
  sessions: WorldActiveSessionSummaryItem[];
  activeWorkerCount: number;
  maxConcurrentWorkers: number;
  queuedDispatchCount: number;
}

export interface ActiveSessionTurn {
  scopeKey: string;
  sessionId: string;
  senderId?: string;
  senderLabel?: string;
  eventId?: string;
  aborted: boolean;
  forceFinish: () => void;
  startedAtMs: number;
  stepCount: number;
  lastTool?: string;
}

export interface ObservedNativeUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  observedAt: string;
}

export class WorldControllerError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "WorldControllerError";
  }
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

export interface MountedReceiverEntry {
  platform: WorldPlatform;
  botId: string;
  mode: string;
  connection: string;
  scopeCount: number;
  viaWorldRuntime: boolean;
  receiver: WorldImReceiver | null;
  routeByScope: Map<string, { on: string; key: string; match: string; subscription: string }>;
  config: {
    appId?: string;
    tenantKey?: string;
    selfOpenId?: string;
    tgBotId?: string;
    selfUsername?: string;
    applicationId?: string;
    guildId?: string;
  };
  transportCalls: Array<Record<string, unknown>>;
}

export interface WorldReplyLease {
  receiver: WorldImReceiver;
  on: string;
  subscription: string;
  consumer: string;
  deliveryId: string;
  worldEventId: string;
  used: boolean;
}

export interface ActivityRecordInput {
  kind: WorldActivityKind;
  status: WorldActivityEntry["status"];
  platform?: WorldPlatform;
  scopeKey?: string;
  chatLabel?: string;
  sessionId?: string;
  summary: string;
  detail?: string;
  at?: string;
}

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

/** Reserved control commands and credential-bearing strings must never persist into local history. */
export function isSensitiveOrControlText(text: string): boolean {
  if (!text) return false;
  if (/^\s*\/(?:pair|confirm)(?:\s|$)/i.test(text)) return true;
  if (/\/(?:pair|confirm)\s+[a-f0-9]{16,}/i.test(text)) return true;
  if (/\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|xoxb-[A-Za-z0-9-]{16,})\b/.test(text)) {
    return true;
  }
  if (/(?:bot_?token|app_?secret|api_?key|access_?token)\s*[:=]\s*\S{8,}/i.test(text)) {
    return true;
  }
  return false;
}

/**
 * Recognizes the explicit silent-exit sentinel (`NO_REPLY` / `[NO_REPLY]`, ignoring
 * surrounding whitespace and inline/fenced backticks). When an assistant emits this sentinel,
 * World suppresses all external delivery cleanly with zero outbox receipts.
 */
export function isNoReplyText(text: string): boolean {
  if (!text) return false;
  const stripped = text.trim().replace(/^`+|`+$/g, "").trim();
  return /^\[?NO_REPLY\]?$/i.test(stripped);
}

export function safeActivityPreview(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (isSensitiveOrControlText(trimmed)) return "（已隐藏敏感或控制消息）";
  return redactDiagnosticSecrets(trimmed.slice(0, 100));
}

export function defaultPlatformReplyTtlMs(platform: WorldPlatform): number {
  if (platform === "qq") return 5 * 60_000;
  if (platform === "wechat") return 10 * 60_000;
  return 60 * 60_000;
}

export function isAmbiguousTransportError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /ETIMEDOUT|ECONNRESET|EPIPE|EAI_AGAIN|timeout|timed out|uncertain|ambiguous|network/i.test(msg);
}

// ---- Attachment & Multimodal Staging Helpers ----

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
      const asrText = asNonEmptyString(item.content ?? item.asr_refer_text ?? item.asr_text ?? item.text);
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

export function stripLeadingMention(text: string, pattern: RegExp): string {
  return text.replace(pattern, "").trim();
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
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".bmp":
      return "image/bmp";
    default:
      return "image/png";
  }
}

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
  const ext = path.extname(filePath).toLowerCase();
  return [
    ".txt",
    ".md",
    ".markdown",
    ".json",
    ".jsonl",
    ".yaml",
    ".yml",
    ".toml",
    ".ini",
    ".cfg",
    ".conf",
    ".env",
    ".csv",
    ".tsv",
    ".xml",
    ".html",
    ".htm",
    ".css",
    ".js",
    ".mjs",
    ".cjs",
    ".ts",
    ".tsx",
    ".jsx",
    ".py",
    ".rb",
    ".go",
    ".rs",
    ".java",
    ".kt",
    ".c",
    ".h",
    ".cpp",
    ".hpp",
    ".cs",
    ".sh",
    ".bash",
    ".ps1",
    ".sql",
    ".log",
  ].includes(ext);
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
        content: hasText
          ? att.text!.slice(0, 32_000)
          : att.localPath || UNAVAILABLE_SENTINEL,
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

export function validateOutboundAttachments(
  attachments: readonly WorldProactiveSendAttachment[] | undefined,
):
  | { ok: true; attachments: NonNullable<WorldTransportOutboundRequest["attachments"]> }
  | { ok: false; code: "attachment_not_found"; reason: string } {
  const outboundAttachments: NonNullable<WorldTransportOutboundRequest["attachments"]> = [];
  if (!attachments || attachments.length === 0) {
    return { ok: true, attachments: outboundAttachments };
  }
  for (const att of attachments) {
    const filePath = att.filePath.trim();
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return {
        ok: false,
        code: "attachment_not_found",
        reason: `附件路径不存在或不是有效文件：${att.filePath}`,
      };
    }
    outboundAttachments.push({
      kind: att.kind,
      filePath,
      ...(att.fileName?.trim() ? { fileName: att.fileName.trim() } : {}),
      ...(att.mimeType?.trim() ? { mimeType: att.mimeType.trim() } : {}),
    });
  }
  return { ok: true, attachments: outboundAttachments };
}

// ---- Multi-Platform Inbound Frame Normalizer ----

export function normalizePlatformFrame(
  req: WorldIngestRequest,
  nowMs: number,
  knownBotSelf?: { selfOpenId?: string; selfId?: string; selfUsername?: string },
): NormalizedFrame | null {
  const { platform, frame } = req;
  const fallbackBotId = req.botId?.trim() || "default";

  if (platform === "qq") {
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
      chatLabel: asNonEmptyString(d.group_name) ?? (isPrivate ? "QQ 私聊" : `QQ 群 ${chatId.slice(-6)}`),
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

  if (platform === "feishu") {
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
    const rawContent = typeof message.content === "string" ? message.content : JSON.stringify({ text: "" });
    const rawMentions = Array.isArray(message.mentions) ? message.mentions : [];
    const mentions = rawMentions
      .filter(isRecord)
      .map((m) => ({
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
      chatLabel: asNonEmptyString(message.chat_name) ?? (chatKind === "private" ? "飞书私聊" : `飞书群 ${chatId.slice(-6)}`),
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

  if (platform === "telegram") {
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
    const senderId =
      from.id !== undefined && from.id !== null ? String(from.id) : "tg_user";
    const senderLabel =
      asNonEmptyString(from.first_name) ?? asNonEmptyString(from.username);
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
      const rName =
        asNonEmptyString(rFrom?.first_name) ?? asNonEmptyString(rFrom?.username);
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
      chatLabel: asNonEmptyString(chat.title) ?? (chatKind === "private" ? "Telegram 私聊" : `Telegram 群 ${chatId}`),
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

  if (platform === "discord") {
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
      d.id !== undefined && d.id !== null
        ? String(d.id)
        : `dc_${nowMs}_${randomUUID().slice(0, 8)}`;
    const senderId =
      actor.id !== undefined && actor.id !== null ? String(actor.id) : "dc_user";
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
      const selfMentionRe = selfId ? new RegExp(`<@!?${selfId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}>`, "g") : null;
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

  if (platform === "github") {
    if (frame.isBot === true) return null;
    const scopeParsed = req.scopeKey ? parseGitHubScopePath(req.scopeKey) : null;
    const owner = asNonEmptyString(frame.owner) ?? scopeParsed?.owner;
    const repo = asNonEmptyString(frame.repo) ?? scopeParsed?.repo;
    const fullRepo =
      owner && repo
        ? `${owner}/${repo}`
        : (asNonEmptyString(frame.repoFullName ?? frame.repository) ?? "github/repo");
    const numRaw =
      frame.number ?? frame.issueNumber ?? frame.prNumber ?? frame.discussionNumber ?? scopeParsed?.number;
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
          : scopeParsed?.resourceKind ?? "issue";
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
      asNonEmptyString(req.chatLabel) ??
      asNonEmptyString(frame.chatLabel) ??
      defaultChatLabel;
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
    if (reviewCommentIdRaw !== undefined && reviewCommentIdRaw !== null && String(reviewCommentIdRaw).trim() !== "") {
      mergedMeta.reviewCommentId = String(reviewCommentIdRaw).trim();
    }
    const discussionNodeId = asNonEmptyString(
      frame.discussionNodeId ?? frameMeta.discussionNodeId ?? req.metadata?.discussionNodeId,
    );
    if (discussionNodeId) {
      mergedMeta.discussionNodeId = discussionNodeId;
    }
    const commentKind = asNonEmptyString(frame.commentKind ?? frameMeta.commentKind);
    if (commentKind) {
      mergedMeta.commentKind = commentKind;
    }
    const diffPath = asNonEmptyString(frame.path ?? frameMeta.path);
    if (diffPath) mergedMeta.path = diffPath;
    if (typeof frame.line === "number") mergedMeta.line = frame.line;
    const replyToMessageId =
      asNonEmptyString(mergedMeta.reviewCommentId) ?? eventId;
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

  // WeChat fallback normalization
  const chatKind: WorldChatKind = frame.chatKind === "group" ? "group" : "private";
  const chatId = asNonEmptyString(frame.chatId ?? frame.from) ?? "wx_chat";
  const senderId = asNonEmptyString(frame.senderId ?? frame.from) ?? chatId;
  const eventId = asNonEmptyString(frame.id ?? frame.messageId) ?? `wx_${nowMs}_${randomUUID().slice(0, 8)}`;
  const text = (asNonEmptyString(frame.text ?? frame.content) ?? "").trim();
  const att = normalizeAttachments(frame.attachments);
  const parts = normalizeMessageParts(frame.parts);
  return {
    platform: "wechat",
    botId: fallbackBotId,
    chatKind,
    chatId,
    chatLabel: asNonEmptyString(frame.chatLabel) ?? (chatKind === "private" ? "微信私聊" : "微信群聊"),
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

// ---- Dynamic `world-im` Runtime Loader & Receiver Mounting ----

export function candidateWorldRuntimePaths(explicitRuntimePath?: string): string[] {
  const out: string[] = [];
  const push = (p: string | undefined) => {
    if (!p) return;
    const resolved = path.resolve(p);
    if (!out.includes(resolved)) out.push(resolved);
  };

  push(explicitRuntimePath);
  push(process.env.PENGUIN_WORLD_RUNTIME_PATH);

  const bases: string[] = [process.cwd()];
  try {
    let cur = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 7; i += 1) {
      bases.push(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch {
    // ignore if import.meta.url cannot be resolved to file path
  }

  for (const base of bases) {
    push(path.join(base, "plugins", "world-receiver", "runtime", "node_modules", "world", "src", "runtime.mjs"));
    push(path.join(base, "..", "world-im", "src", "runtime.mjs"));
  }
  return out;
}

export async function loadWorldImRuntime(opts: {
  runtimePath?: string;
  log: (line: string) => void;
}): Promise<{
  worldMod: WorldImModule;
  worldRuntimePath: string;
  worldProtocolMajor: number;
  worldFeatures: string[];
} | null> {
  for (const candidate of candidateWorldRuntimePaths(opts.runtimePath)) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const mod = (await import(/* @vite-ignore */ pathToFileURL(candidate).href)) as WorldImModule;
      if (typeof mod.negotiate !== "function") continue;
      const negotiated = mod.negotiate({
        major: 1,
        required: REQUIRED_WORLD_FEATURES,
      });
      return {
        worldMod: mod,
        worldRuntimePath: candidate,
        worldProtocolMajor: negotiated.major,
        worldFeatures: [...negotiated.features],
      };
    } catch (err) {
      opts.log(
        `[world] failed to load world-im runtime at ${candidate}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  opts.log("[world] world-im runtime not found on disk; running in fallback mode");
  return null;
}

export function subscribeReceiverRoutes(
  rec: WorldImReceiver,
  channelList: Array<{ scopeKey: string; subscription: string; channel: Record<string, unknown> }>,
  routeByScope: Map<string, { on: string; key: string; match: string; subscription: string }>,
): void {
  for (let i = 0; i < channelList.length; i += 1) {
    const route = rec.routes[i];
    const item = channelList[i];
    if (!route || !item) continue;
    const isGroup = item.channel.kind === "group";
    const match = isGroup ? "mention" : "message";
    try {
      rec.runtime.run("subscriptions.create", {
        on: route.on,
        subscription: item.subscription,
        consumer: WORLD_CONSUMER,
        match,
      });
    } catch {
      // Ignore if already subscribed.
    }
    routeByScope.set(item.scopeKey, {
      on: route.on,
      key: route.key,
      match,
      subscription: item.subscription,
    });
  }
}

export function mountWorldBotReceiver(args: {
  worldMod: WorldImModule | null;
  online: boolean;
  receiverToken: string;
  now: () => number;
  log: (line: string) => void;
  platform: WorldPlatform;
  botId: string;
  bindings: WorldBindingRecord[];
  account?: WorldAccountRecord;
}): MountedReceiverEntry {
  const { worldMod, online, receiverToken, now, log, platform, botId, bindings, account } = args;
  const scopeMap = new Map<string, WorldBindingRecord>();
  for (const b of bindings) {
    if (!scopeMap.has(b.scopeKey)) scopeMap.set(b.scopeKey, b);
  }
  const scopes = [...scopeMap.values()];
  const routeByScope = new Map<string, { on: string; key: string; match: string; subscription: string }>();
  const transportCalls: Array<Record<string, unknown>> = [];
  const accCfg = account?.config ?? {};

  if (!worldMod || scopes.length === 0 || platform === "wechat" || platform === "github") {
    return {
      platform,
      botId,
      mode:
        platform === "wechat"
          ? "wechat-fallback"
          : platform === "github"
            ? "github-app"
            : `${platform}-account-standby`,
      connection: online ? "ready" : "idle",
      scopeCount: scopes.length,
      viaWorldRuntime: Boolean(worldMod && platform !== "wechat" && platform !== "github"),
      receiver: null,
      routeByScope,
      config: {
        appId: asNonEmptyString(accCfg.appId) ?? botId,
        tenantKey: asNonEmptyString(accCfg.tenantKey) ?? "tenant_default",
        selfOpenId: asNonEmptyString(accCfg.selfOpenId),
        tgBotId: platform === "telegram" ? toNumericId(botId, false) : undefined,
        selfUsername: asNonEmptyString(accCfg.selfUsername),
        applicationId: platform === "discord" ? toSnowflake(asNonEmptyString(accCfg.applicationId) ?? botId) : undefined,
        guildId: asNonEmptyString(accCfg.guildId),
      },
      transportCalls,
    };
  }

  const transportSend = async (payload: Record<string, unknown>) => {
    transportCalls.push({ ...payload, sentAt: now() });
    return { ok: true };
  };

  try {
    if (platform === "qq") {
      const appId = toWorldId(asNonEmptyString(accCfg.appId) ?? botId, "qqapp");
      const seenKeys = new Set<string>();
      const channelList: Array<{ scopeKey: string; subscription: string; channel: Record<string, unknown> }> = [];
      for (const [idx, b] of scopes.entries()) {
        const parsed = parseScopeKey(b.scopeKey, "qq", botId, b.chatKind);
        const peer = worldMod.qqPeer(appId, parsed.chatKind, parsed.chatId);
        const dedupe = `${parsed.chatKind}:${peer}`;
        if (seenKeys.has(dedupe)) continue;
        seenKeys.add(dedupe);
        const subName = toWorldId(`world_live_${idx}`, "wl");
        channelList.push({
          scopeKey: b.scopeKey,
          subscription: subName,
          channel: {
            name: toWorldId(`ch_${idx}_${parsed.chatId.slice(-8)}`, "ch"),
            kind: parsed.chatKind,
            peer,
            ...(parsed.chatKind === "group"
              ? { receive: b.on === "all" || b.observe ? "all" : "mention" }
              : {}),
            reply: { subscription: subName, consumer: WORLD_CONSUMER },
            exclusive: true,
          },
        });
      }
      const rec = worldMod.qqReceiver(
        receiverToken,
        { appId, alias: "qq", channels: channelList.map((c) => c.channel) },
        now,
      );
      rec.state("ready");
      subscribeReceiverRoutes(rec, channelList, routeByScope);
      const st = rec.runtime.run("status") as { mode?: string; connection?: string };
      return {
        platform,
        botId,
        mode: st.mode ?? "qq-origin-reply",
        connection: st.connection ?? "ready",
        scopeCount: scopes.length,
        viaWorldRuntime: true,
        receiver: rec,
        routeByScope,
        config: { appId },
        transportCalls,
      };
    }

    if (platform === "feishu") {
      const appId = toWorldId(asNonEmptyString(accCfg.appId) ?? botId, "fsapp");
      const tenantKey = toWorldId(asNonEmptyString(accCfg.tenantKey) ?? "tenant_default", "fst");
      const selfOpenId = toWorldId(asNonEmptyString(accCfg.selfOpenId) ?? `ou_bot_${appId}`, "ou");
      const nameByChat = new Map<string, string>();
      const seenRoute = new Set<string>();
      const channelList: Array<{ scopeKey: string; subscription: string; channel: Record<string, unknown> }> = [];
      for (const [idx, b] of scopes.entries()) {
        const parsed = parseScopeKey(b.scopeKey, "feishu", botId, b.chatKind);
        const chatId = toWorldId(parsed.chatId, "oc");
        const threadId = parsed.threadId ? toWorldId(parsed.threadId, "omt") : undefined;
        const rk = `${chatId}::${threadId ?? ""}`;
        if (seenRoute.has(rk)) continue;
        seenRoute.add(rk);
        let name = nameByChat.get(chatId);
        if (!name) {
          name = toWorldId(`fs_${idx}_${chatId.slice(-8)}`, "fs");
          nameByChat.set(chatId, name);
        }
        const isGroup = parsed.chatKind === "group";
        const subName = toWorldId(`world_live_${idx}`, "wl");
        channelList.push({
          scopeKey: b.scopeKey,
          subscription: subName,
          channel: {
            chatId,
            name,
            kind: parsed.chatKind,
            ...(threadId ? { threadId, thread: toWorldId(`th_${idx}_${threadId.slice(-8)}`, "th") } : {}),
            receive: isGroup ? (b.on === "all" || b.observe ? "all" : "mention") : "all",
            reply: { subscription: subName, consumer: WORLD_CONSUMER },
            send: isGroup && !threadId && b.back === "send",
          },
        });
      }
      const rec = worldMod.feishuReceiver(
        receiverToken,
        { appId, tenantKey, alias: "fs", channels: channelList.map((c) => c.channel) },
        now,
      );
      rec.state("ready", { selfOpenId, send: transportSend });
      subscribeReceiverRoutes(rec, channelList, routeByScope);
      const st = rec.runtime.run("status") as { mode?: string; connection?: string };
      return {
        platform,
        botId,
        mode: st.mode ?? "feishu",
        connection: st.connection ?? "ready",
        scopeCount: scopes.length,
        viaWorldRuntime: true,
        receiver: rec,
        routeByScope,
        config: { appId, tenantKey, selfOpenId },
        transportCalls,
      };
    }

    if (platform === "telegram") {
      const tgBotId = toNumericId(botId, false);
      const selfUsername =
        asNonEmptyString(accCfg.selfUsername)?.replace(/^@/, "") ?? "penguin_world_bot";
      const nameByParent = new Map<string, string>();
      const seenRoute = new Set<string>();
      const channelList: Array<{ scopeKey: string; subscription: string; channel: Record<string, unknown> }> = [];
      for (const [idx, b] of scopes.entries()) {
        const parsed = parseScopeKey(b.scopeKey, "telegram", botId, b.chatKind);
        const isGroup = parsed.chatKind === "group";
        const chatId = toNumericId(parsed.chatId, isGroup);
        const topicId = parsed.threadId ? toNumericId(parsed.threadId, false) : undefined;
        const rk = `${parsed.chatKind}:${chatId}:${topicId ?? ""}`;
        if (seenRoute.has(rk)) continue;
        seenRoute.add(rk);
        const pKey = `${parsed.chatKind}:${chatId}`;
        let name = nameByParent.get(pKey);
        if (!name) {
          name = toWorldId(`tg_${idx}_${Math.abs(Number(chatId.slice(-8)) || idx)}`, "tg");
          nameByParent.set(pKey, name);
        }
        const subName = toWorldId(`world_live_${idx}`, "wl");
        channelList.push({
          scopeKey: b.scopeKey,
          subscription: subName,
          channel: {
            name,
            chatId,
            kind: parsed.chatKind,
            ...(topicId ? { topicId, topic: toWorldId(`tp_${topicId}`, "tp") } : {}),
            receive: isGroup ? (b.on === "all" || b.observe ? "all" : "mention") : "all",
            reply: { subscription: subName, consumer: WORLD_CONSUMER },
            send: b.back === "send",
          },
        });
      }
      const rec = worldMod.telegramReceiver(
        receiverToken,
        { botId: tgBotId, alias: "tg", channels: channelList.map((c) => c.channel) },
        now,
      );
      rec.state("ready", { selfId: tgBotId, selfUsername, send: transportSend });
      subscribeReceiverRoutes(rec, channelList, routeByScope);
      const st = rec.runtime.run("status") as { mode?: string; connection?: string };
      return {
        platform,
        botId,
        mode: st.mode ?? "telegram",
        connection: st.connection ?? "ready",
        scopeCount: scopes.length,
        viaWorldRuntime: true,
        receiver: rec,
        routeByScope,
        config: { tgBotId, selfUsername },
        transportCalls,
      };
    }

    if (platform === "discord") {
      const applicationId = toSnowflake(asNonEmptyString(accCfg.applicationId) ?? botId);
      const guildId = asNonEmptyString(accCfg.guildId)
        ? toSnowflake(asNonEmptyString(accCfg.guildId)!)
        : undefined;
      const nameByParent = new Map<string, string>();
      const seenRoute = new Set<string>();
      const channelList: Array<{ scopeKey: string; subscription: string; channel: Record<string, unknown> }> = [];
      for (const [idx, b] of scopes.entries()) {
        const parsed = parseScopeKey(b.scopeKey, "discord", botId, b.chatKind);
        const isGroup = parsed.chatKind === "group";
        const channelId = toSnowflake(parsed.chatId);
        const threadId = parsed.threadId ? toSnowflake(parsed.threadId) : undefined;
        const rk = `${parsed.chatKind}:${channelId}:${threadId ?? ""}`;
        if (seenRoute.has(rk)) continue;
        seenRoute.add(rk);
        const pKey = `${parsed.chatKind}:${channelId}`;
        let name = nameByParent.get(pKey);
        if (!name) {
          name = toWorldId(`dc_${idx}_${channelId.slice(-8)}`, "dc");
          nameByParent.set(pKey, name);
        }
        const subName = toWorldId(`world_live_${idx}`, "wl");
        channelList.push({
          scopeKey: b.scopeKey,
          subscription: subName,
          channel: {
            name,
            channelId,
            kind: parsed.chatKind,
            ...(threadId ? { threadId, thread: toWorldId(`th_${threadId.slice(-8)}`, "th") } : {}),
            receive: isGroup ? (b.on === "all" || b.observe ? "all" : "mention") : "all",
            reply: { subscription: subName, consumer: WORLD_CONSUMER },
            send: b.back === "send",
          },
        });
      }
      const rec = worldMod.discordReceiver(
        receiverToken,
        {
          applicationId,
          ...(guildId ? { guildId } : {}),
          alias: "dc",
          messageContentIntent: true,
          channels: channelList.map((c) => c.channel),
        },
        now,
      );
      rec.state("ready", {
        selfId: applicationId,
        send: transportSend,
        deferInteraction: async () => {},
      });
      subscribeReceiverRoutes(rec, channelList, routeByScope);
      const st = rec.runtime.run("status") as { mode?: string; connection?: string };
      return {
        platform,
        botId,
        mode: st.mode ?? "discord",
        connection: st.connection ?? "ready",
        scopeCount: scopes.length,
        viaWorldRuntime: true,
        receiver: rec,
        routeByScope,
        config: { applicationId, ...(guildId ? { guildId } : {}) },
        transportCalls,
      };
    }
  } catch (err) {
    log(
      `[world] failed to mount world-im ${platform} receiver (${botId}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return {
    platform,
    botId,
    mode: `${platform}-fallback`,
    connection: online ? "ready" : "idle",
    scopeCount: scopes.length,
    viaWorldRuntime: false,
    receiver: null,
    routeByScope,
    config: {},
    transportCalls,
  };
}

export function routeFrameThroughWorldReceiver(args: {
  mounted: Map<string, MountedReceiverEntry>;
  scopeKey: string;
  frame: NormalizedFrame;
  now: () => number;
  log: (line: string) => void;
}): { viaWorldRuntime: boolean; lease: WorldReplyLease | null } {
  const { mounted, scopeKey, frame, now, log } = args;
  const entry = mounted.get(`${frame.platform}:${frame.botId}`);
  if (!entry?.receiver) return { viaWorldRuntime: false, lease: null };

  const rec = entry.receiver;
  const route = entry.routeByScope.get(scopeKey);
  try {
    if (frame.platform === "qq") {
      const adapted = {
        kind: frame.chatKind === "private" ? "c2c" : "group",
        openid: frame.chatId,
        messageId: frame.eventId,
        senderOpenid: frame.senderId,
        content: frame.text,
        full: frame.chatKind === "group" && !frame.mentioned,
        mentioned: frame.mentioned,
        original: true,
      };
      const owned = rec.owns(adapted);
      if (!owned) return { viaWorldRuntime: false, lease: null };
      rec.accept(adapted, async (replyText: string) => {
        entry.transportCalls.push({ platform: "qq", chatId: frame.chatId, text: replyText, sentAt: now() });
        return { ok: true };
      });
    } else if (frame.platform === "feishu") {
      const selfOpenId = entry.config.selfOpenId ?? "ou_bot";
      const rawMentions = frame.mentioned ? [{ openId: selfOpenId, key: "@_user_1" }] : [];
      const contentText =
        frame.mentioned && !frame.text.startsWith("@_user_1")
          ? `@_user_1 ${frame.text}`
          : frame.text;
      const adapted = {
        appId: entry.config.appId ?? frame.botId,
        tenantKey: entry.config.tenantKey ?? "tenant_default",
        chatId: toWorldId(frame.chatId, "oc"),
        chatType: frame.chatKind === "private" ? "p2p" : "group",
        ...(frame.threadId ? { threadId: toWorldId(frame.threadId, "omt") } : {}),
        messageType: "text",
        senderType: "user",
        senderId: toWorldId(frame.senderId, "ou"),
        messageId: toWorldId(frame.eventId, "om"),
        content: JSON.stringify({ text: contentText || " " }),
        mentions: rawMentions,
      };
      const owned = rec.owns(adapted);
      if (!owned) return { viaWorldRuntime: false, lease: null };
      rec.accept(adapted);
    } else if (frame.platform === "telegram") {
      const selfUsername = entry.config.selfUsername ?? "penguin_world_bot";
      const tgChatId = toNumericId(frame.chatId, frame.chatKind === "group");
      const tgSenderId = toNumericId(frame.senderId, false);
      const tgMsgId = toNumericId(frame.eventId, false);
      const tgTopicId = frame.threadId ? toNumericId(frame.threadId, false) : undefined;
      const mentionPrefix = frame.mentioned && frame.chatKind === "group" ? `@${selfUsername} ` : "";
      const adapted = {
        message: {
          message_id: tgMsgId,
          chat: { id: tgChatId, type: frame.chatKind === "private" ? "private" : "supergroup" },
          ...(tgTopicId ? { message_thread_id: tgTopicId } : {}),
          from: { id: tgSenderId, is_bot: false },
          text: `${mentionPrefix}${frame.text || " "}`,
          ...(mentionPrefix
            ? { entities: [{ type: "mention", offset: 0, length: mentionPrefix.trim().length }] }
            : {}),
        },
      };
      const owned = rec.owns(adapted);
      if (!owned) return { viaWorldRuntime: false, lease: null };
      rec.accept(adapted);
    } else if (frame.platform === "discord") {
      const selfId = entry.config.applicationId ?? toSnowflake(frame.botId);
      const channelId = toSnowflake(frame.chatId);
      const threadId = frame.threadId ? toSnowflake(frame.threadId) : undefined;
      const senderId = toSnowflake(frame.senderId);
      const msgId = toSnowflake(frame.eventId);
      const mentionPrefix = frame.mentioned && frame.chatKind === "group" ? `<@${selfId}> ` : "";
      const adapted = {
        t: "MESSAGE_CREATE",
        d: {
          id: msgId,
          ...(frame.chatKind === "group" ? { guild_id: entry.config.guildId ?? "100000000000000001" } : {}),
          channel_id: channelId,
          ...(threadId ? { thread_id: threadId } : {}),
          author: { id: senderId, bot: false },
          content: `${mentionPrefix}${frame.text || " "}`,
          mentions: frame.mentioned ? [{ id: selfId }] : [],
        },
      };
      const owned = rec.owns(adapted);
      if (!owned) return { viaWorldRuntime: false, lease: null };
      rec.accept(adapted);
    } else {
      return { viaWorldRuntime: false, lease: null };
    }

    const subName = route?.subscription ?? WORLD_SUBSCRIPTION;
    const pulled = rec.runtime.run("inbox.pull", {
      subscription: subName,
      consumer: WORLD_CONSUMER,
    }) as { deliveryId?: string; event?: { eventId?: string } } | null;

    if (pulled?.deliveryId && pulled.event?.eventId && route) {
      return {
        viaWorldRuntime: true,
        lease: {
          receiver: rec,
          on: route.on,
          subscription: subName,
          consumer: WORLD_CONSUMER,
          deliveryId: pulled.deliveryId,
          worldEventId: pulled.event.eventId,
          used: false,
        },
      };
    }
    return { viaWorldRuntime: true, lease: null };
  } catch (err) {
    log(
      `[world] world-im receiver accept fallback (${frame.platform}): ${err instanceof Error ? err.message : String(err)}`,
    );
    return { viaWorldRuntime: false, lease: null };
  }
}

// ---- Scope Resolution & Exact Pass-Through Precedence ----

export function prioritizeExactPassThroughBindings(
  worldState: WorldState,
  bindings: WorldBindingRecord[],
): WorldBindingRecord[] {
  if (bindings.length <= 1) return bindings;
  const accounts = worldState.listAccounts();
  const passThrough = bindings.filter((b) => {
    const acc = accounts.find((a) => a.platform === b.platform && a.botId === b.botId);
    if (!acc) return false;
    const granularity = normalizeWorldSessionGranularity(
      acc.sessionGranularity ?? acc.config.sessionGranularity,
    );
    const accSessionId = acc.accountSessionId ?? asNonEmptyString(acc.config.accountSessionId);
    return granularity === "per_account" && Boolean(accSessionId) && b.sessionId !== accSessionId;
  });
  if (passThrough.length > 0 && passThrough.length < bindings.length) {
    return passThrough;
  }
  return bindings;
}

export function resolveScopeAndBindings(
  worldState: WorldState,
  explicitScopeKey: string | undefined,
  frame: NormalizedFrame,
): { scopeKey: string; matchedBindings: WorldBindingRecord[] } {
  const allBindings = worldState.listBindings().filter((b) => b.enabled);

  if (explicitScopeKey && explicitScopeKey.trim() !== "") {
    const key = explicitScopeKey.trim();
    const matched = prioritizeExactPassThroughBindings(
      worldState,
      allBindings.filter((b) => b.scopeKey === key),
    );
    return { scopeKey: key, matchedBindings: matched };
  }

  const canonical =
    frame.platform === "github" && frame.threadId
      ? (() => {
          const num = Number(frame.threadId);
          const [owner, repo] = frame.chatId.split("/");
          const resourceKind: WorldGitHubResourceKind =
            frame.githubResourceKind ??
            (frame.rawFrame.resourceKind === "discussion"
              ? "discussion"
              : frame.rawFrame.resourceKind === "pr" || frame.rawFrame.isPullRequest === true
                ? "pr"
                : "issue");
          if (owner && repo && Number.isInteger(num) && num > 0) {
            return buildGitHubScopeKey({
              botId: frame.botId,
              owner,
              repo,
              resourceKind,
              number: num,
            });
          }
          return `${frame.platform}/${frame.botId}/repo/${frame.chatId}/${resourceKind}/${frame.threadId}`;
        })()
      : frame.threadId
        ? `${frame.platform}/${frame.botId}/${frame.chatKind}/${frame.chatId}/topic/${frame.threadId}`
        : `${frame.platform}/${frame.botId}/${frame.chatKind}/${frame.chatId}`;

  const exact = allBindings.filter((b) => b.scopeKey === canonical);
  if (exact.length > 0) {
    return {
      scopeKey: canonical,
      matchedBindings: prioritizeExactPassThroughBindings(worldState, exact),
    };
  }

  const structural = allBindings.filter((b) => {
    if (b.platform !== frame.platform) return false;
    if (frame.botId !== "default" && b.botId !== frame.botId) return false;
    const p = parseScopeKey(b.scopeKey, b.platform, b.botId, b.chatKind);
    return (
      p.chatKind === frame.chatKind &&
      p.chatId === frame.chatId &&
      (p.threadId ?? undefined) === (frame.threadId ?? undefined)
    );
  });
  if (structural.length > 0) {
    return {
      scopeKey: structural[0]!.scopeKey,
      matchedBindings: prioritizeExactPassThroughBindings(worldState, structural),
    };
  }

  return { scopeKey: canonical, matchedBindings: [] };
}

// ---- `sendChecked` Pre-Send Verification & Delivery State Machine ----

export function computeAccountFingerprint(
  worldState: WorldState,
  mounted: Map<string, MountedReceiverEntry>,
  binding: Pick<WorldBindingRecord, "platform" | "botId">,
): string {
  const acc = worldState
    .listAccounts()
    .find((a) => a.platform === binding.platform && a.botId === binding.botId);
  const entry = mounted.get(`${binding.platform}:${binding.botId}`);
  const identityToken =
    entry?.config.appId ??
    entry?.config.tgBotId ??
    entry?.config.applicationId ??
    binding.botId;
  // Notice: chatLabel (display name) is intentionally EXCLUDED so display renames pass!
  return sha256Hex([
    binding.platform,
    binding.botId,
    identityToken,
    acc?.agentId ?? "",
    acc?.enabled ?? true,
  ]).slice(0, 16);
}

export function createInboundDeliveryRecord(args: {
  deliveries: WorldDeliveryRecord[];
  now: () => number;
  binding: WorldBindingRecord;
  eventId: string;
  accountFingerprint: string;
  replyTtlMs?: number;
}): WorldDeliveryRecord {
  const nowMs = args.now();
  const nowIso = new Date(nowMs).toISOString();
  const ttlMs =
    typeof args.replyTtlMs === "number" && Number.isFinite(args.replyTtlMs)
      ? args.replyTtlMs
      : args.binding.back === "reply"
        ? defaultPlatformReplyTtlMs(args.binding.platform)
        : undefined;
  const record: WorldDeliveryRecord = {
    id: `dlv_${randomUUID().slice(0, 12)}`,
    scopeKey: args.binding.scopeKey,
    bindingName: args.binding.name,
    sessionId: args.binding.sessionId,
    platform: args.binding.platform,
    botId: args.binding.botId,
    accountFingerprint: args.accountFingerprint,
    chatLabel: args.binding.chatLabel,
    eventId: args.eventId,
    state: "waiting",
    stateLabel: DELIVERY_STATE_LABELS.waiting,
    reason: "任务已入队，等待助手生成回复。",
    ...(ttlMs !== undefined ? { replyExpiresAtMs: nowMs + ttlMs } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  args.deliveries.push(record);
  while (args.deliveries.length > MAX_OUTBOX_ENTRIES) {
    args.deliveries.shift();
  }
  return record;
}

export function createProactiveDeliveryRecord(args: {
  deliveries: WorldDeliveryRecord[];
  now: () => number;
  binding: Pick<
    WorldBindingRecord,
    "name" | "scopeKey" | "sessionId" | "platform" | "botId" | "chatLabel"
  >;
  eventId: string;
  accountFingerprint: string;
  scopeKey: string;
}): WorldDeliveryRecord {
  const nowMs = args.now();
  const nowIso = new Date(nowMs).toISOString();
  const record: WorldDeliveryRecord = {
    id: `dlv_${randomUUID().slice(0, 12)}`,
    scopeKey: args.scopeKey,
    bindingName: args.binding.name,
    sessionId: args.binding.sessionId,
    platform: args.binding.platform,
    botId: args.binding.botId,
    accountFingerprint: args.accountFingerprint,
    chatLabel: args.binding.chatLabel,
    eventId: args.eventId,
    state: "waiting",
    stateLabel: DELIVERY_STATE_LABELS.waiting,
    reason: "正在执行发送前复核（账号指纹与目标路径校验）。",
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  args.deliveries.push(record);
  while (args.deliveries.length > MAX_OUTBOX_ENTRIES) {
    args.deliveries.shift();
  }
  return record;
}

export function transitionDeliveryRecord(args: {
  record: WorldDeliveryRecord;
  state: WorldDeliveryState;
  reason: string;
  now: () => number;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  extra?: { receiptId?: string; chatLabel?: string };
}): void {
  const { record, state, reason, now, recordActivity, extra } = args;
  record.state = state;
  record.stateLabel = DELIVERY_STATE_LABELS[state];
  record.reason = reason;
  record.updatedAt = new Date(now()).toISOString();
  if (extra?.receiptId) record.receiptId = extra.receiptId;
  if (extra?.chatLabel) record.chatLabel = extra.chatLabel;

  if (
    state === "blocked_target_changed" ||
    state === "reply_expired" ||
    state === "uncertain"
  ) {
    recordActivity({
      kind: "delivery",
      status: state === "uncertain" ? "error" : "warning",
      platform: record.platform,
      scopeKey: record.scopeKey,
      chatLabel: record.chatLabel,
      sessionId: record.sessionId,
      summary: `「${record.chatLabel}」投递状态：${DELIVERY_STATE_LABELS[state]}`,
      detail: reason,
    });
  }
}

export type SendCheckedOutcome =
  | { ok: true }
  | { ok: false; state: "blocked_target_changed" | "reply_expired"; reason: string };

/**
 * Pure pre-send `sendChecked` invariant verifier:
 * 1. Account fingerprint stability (blocks bot switch / drift);
 * 2. Stable `scopeKey` (display chatLabel renames allowed, scope/topic drift blocked);
 * 3. Reply window TTL when `back === "reply"` (never silently downgrades to proactive send).
 */
export function verifySendChecked(args: {
  fresh: WorldBindingRecord;
  deliveryRecord: WorldDeliveryRecord;
  currentFingerprint: string;
  nowMs: number;
  simulateTargetDrift?: "account" | "scope";
  checkReplyTtl?: boolean;
  contextLabel?: string;
}): SendCheckedOutcome {
  const label = args.contextLabel ?? "本次投递";
  if (
    args.simulateTargetDrift === "account" ||
    args.currentFingerprint !== args.deliveryRecord.accountFingerprint
  ) {
    return {
      ok: false,
      state: "blocked_target_changed",
      reason: `目标机器人账号指纹已变更，已拦截${label}以防止错发到其他账号。`,
    };
  }
  if (
    args.simulateTargetDrift === "scope" ||
    args.fresh.scopeKey !== args.deliveryRecord.scopeKey
  ) {
    return {
      ok: false,
      state: "blocked_target_changed",
      reason: `目标群聊或话题路径已漂移（scopeKey 不一致），已拦截${label}。`,
    };
  }
  if (
    args.checkReplyTtl &&
    args.fresh.back === "reply" &&
    args.deliveryRecord.replyExpiresAtMs !== undefined &&
    args.nowMs > args.deliveryRecord.replyExpiresAtMs
  ) {
    return {
      ok: false,
      state: "reply_expired",
      reason: "原消息回复窗口已过期，已停止投递（绝不静默降级为主动发送）。",
    };
  }
  return { ok: true };
}

// ---- Low-Level Outbound Delivery, Transport Permissions/Status & Auto-Session Helpers ----

export interface RuntimeBridgeHost {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  transportSupervisor: WorldTransportSupervisor;
  mounted: Map<string, MountedReceiverEntry>;
  outbox: WorldOutboxReceipt[];
  wechatContextTokens: Map<string, string>;
  scopePlatformPermissions: Map<
    string,
    {
      observeAll?: boolean;
      proactiveSend?: boolean;
      receiveScope?: string;
      adminPermissions?: Record<string, boolean>;
    }
  >;
  lastTransportStatusSig: Map<string, string>;
  liveTransportSeenBots: Set<string>;
  inFlightAutoSessions: Map<string, Promise<WorldBindingRecord | null>>;
  inFlightAccountSessions: Map<string, Promise<string | null>>;
  sessions?: WorldSessionLookup;
  createSession?: (args: WorldCreateSessionArgs) => Promise<WorldSessionRecord>;
  resolveDefaultProjectAgent?: (preferredAgentId?: string) => Promise<WorldDefaultProjectAgent | null>;
  now: () => number;
  log: (line: string) => void;
  sync: () => void;
  bumpOutbound: (deliveredAt: string) => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  listBotControllers: (platform: WorldPlatform, botId: string) => WorldTrustedControllerRecord[];
  sendProactiveMessage: (args: WorldProactiveSendArgs) => Promise<WorldProactiveSendResult>;
}

export interface DeliverOutboundArgs {
  binding: WorldBindingRecord;
  chatId: string;
  threadId?: string;
  replyToMessageId?: string;
  text: string;
  markdown: boolean;
  lease: WorldReplyLease | null;
  throwOnAmbiguousError?: boolean;
  activitySummary?: string;
  attachments?: WorldTransportOutboundRequest["attachments"];
  buttons?: WorldOutboundButton[][];
  metadata?: Record<string, unknown>;
}

export async function deliverOutboundWithHost(
  host: RuntimeBridgeHost,
  args: DeliverOutboundArgs,
): Promise<WorldOutboxReceipt> {
  const {
    binding,
    chatId,
    threadId,
    replyToMessageId,
    text,
    markdown,
    lease,
    throwOnAmbiguousError,
    activitySummary,
    attachments,
    buttons,
    metadata,
  } = args;
  const nowMs = host.now();
  const id = `out_${randomUUID().slice(0, 12)}`;
  let viaWorldRuntime = false;
  let transportDelivered: boolean | undefined;
  let transportError: string | undefined;
  let remoteMessageId: string | undefined;
  let uploadedAttachments: WorldHistoryAttachment[] | undefined;

  const activeTransport = host.transportSupervisor.getTransport(binding.platform, binding.botId);
  if (activeTransport) {
    const contextToken = host.wechatContextTokens.get(binding.scopeKey);
    const sendRes = await host.transportSupervisor.sendMessage(binding.platform, binding.botId, {
      scopeKey: binding.scopeKey,
      chatKind: binding.chatKind,
      chatId,
      ...(threadId ? { threadId } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      text,
      markdown,
      mode: replyToMessageId ? "reply" : "send",
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(buttons && buttons.length > 0 ? { buttons } : {}),
      ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
      ...(contextToken ? { contextToken } : {}),
    });
    if (sendRes.uncertain) {
      throw new Error(sendRes.errorMessage || "ETIMEDOUT: uncertain transport outcome");
    }
    if (!sendRes.ok) {
      transportDelivered = false;
      transportError = sendRes.errorMessage || sendRes.errorCode || "send_failed";
      host.recordActivity({
        kind: "delivery",
        status: "error",
        platform: binding.platform,
        scopeKey: binding.scopeKey,
        chatLabel: binding.chatLabel,
        sessionId: binding.sessionId,
        summary: `「${binding.chatLabel}」实时通道发送失败（${sendRes.errorCode ?? "send_failed"}）`,
        ...(sendRes.errorMessage ? { detail: sendRes.errorMessage } : {}),
      });
      host.log(
        `[world] live transport send failed (${binding.platform}:${binding.botId}): ${sendRes.errorCode ?? "unknown"} ${sendRes.errorMessage ?? ""}`,
      );
    } else {
      transportDelivered = true;
      remoteMessageId = sendRes.remoteMessageId;
      if (sendRes.attachments && sendRes.attachments.length > 0) {
        uploadedAttachments = sendRes.attachments;
      }
    }
  }

  if (lease && !lease.used) {
    try {
      const useIdempotency = binding.platform !== "qq";
      await Promise.resolve(
        lease.receiver.runtime.run("reply", {
          subscription: lease.subscription,
          consumer: lease.consumer,
          deliveryId: lease.deliveryId,
          eventId: lease.worldEventId,
          text: text.slice(0, 1_500),
          ...(markdown && binding.platform !== "qq" ? { markdown: true } : {}),
          ...(useIdempotency ? { idempotencyKey: sha256Hex(["reply", id]) } : {}),
        }),
      );
      lease.used = true;
      try {
        lease.receiver.runtime.run("inbox.ack", {
          subscription: lease.subscription,
          consumer: lease.consumer,
          deliveryId: lease.deliveryId,
        });
      } catch {
        // ignore ack error
      }
      viaWorldRuntime = true;
    } catch (err) {
      if (throwOnAmbiguousError && isAmbiguousTransportError(err)) {
        throw err;
      }
    }
  }

  if (!viaWorldRuntime) {
    const entry = host.mounted.get(`${binding.platform}:${binding.botId}`);
    const route = entry?.routeByScope.get(binding.scopeKey);
    if (entry?.receiver && route && binding.back === "send") {
      try {
        await Promise.resolve(
          entry.receiver.runtime.run("send", {
            on: route.on,
            scopeId: route.key,
            text: text.slice(0, 1_500),
            ...(markdown && binding.platform !== "qq" ? { markdown: true } : {}),
            idempotencyKey: sha256Hex(["send", id]),
          }),
        );
        viaWorldRuntime = true;
      } catch (err) {
        if (throwOnAmbiguousError && isAmbiguousTransportError(err)) {
          throw err;
        }
      }
    }
  }

  const receipt: WorldOutboxReceipt = {
    id,
    scopeKey: binding.scopeKey,
    platform: binding.platform,
    botId: binding.botId,
    chatId,
    ...(threadId ? { threadId } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    sessionId: binding.sessionId,
    text,
    markdown,
    deliveredAt: new Date(nowMs).toISOString(),
    viaWorldRuntime,
    ...(transportDelivered !== undefined ? { transportDelivered } : {}),
    ...(transportError ? { transportError } : {}),
    ...(remoteMessageId ? { remoteMessageId } : {}),
    ...(uploadedAttachments ? { attachments: uploadedAttachments } : {}),
  };

  host.outbox.push(receipt);
  while (host.outbox.length > MAX_OUTBOX_ENTRIES) {
    host.outbox.shift();
  }
  host.bumpOutbound(receipt.deliveredAt);

  host.recordActivity({
    kind: "outbound",
    status: transportDelivered === false ? "error" : "ok",
    platform: binding.platform,
    scopeKey: binding.scopeKey,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    summary:
      activitySummary ?? `已向 ${PLATFORM_LABELS[binding.platform]}「${binding.chatLabel}」送达回复`,
    ...(safeActivityPreview(text) ? { detail: safeActivityPreview(text) } : {}),
    at: receipt.deliveredAt,
  });

  if (host.messagingHistory.getPolicy(binding.scopeKey).retain) {
    host.messagingHistory.append(
      {
        scopeKey: binding.scopeKey,
        eventId: id,
        platform: binding.platform,
        senderId: `bot:${binding.botId}`,
        senderLabel: "机器人回复",
        direction: "outbound",
        body: text,
        ...(uploadedAttachments ? { attachments: uploadedAttachments } : {}),
        createdAtMs: nowMs,
      },
      nowMs,
    );
  }

  return receipt;
}

export function recordQQBotStatePermissionsInMap(
  scopePlatformPermissions: RuntimeBridgeHost["scopePlatformPermissions"],
  scopeKey: string,
  d: Record<string, unknown>,
): void {
  const receiveScope =
    typeof d.recv_msg_setting === "string"
      ? d.recv_msg_setting
      : typeof d.receive_mode === "string"
        ? d.receive_mode
        : typeof d.recv_scope === "string"
          ? d.recv_scope
          : typeof d.receive_scope === "string"
            ? d.receive_scope
            : undefined;
  const observeAll =
    receiveScope === "all" ||
    receiveScope === "mention_and_context" ||
    d.receive_all === true ||
    d.all_messages === true
      ? true
      : receiveScope === "only_mention" || receiveScope === "mention"
        ? false
        : undefined;
  const proactiveSend =
    d.allow_proactive_msg === true ||
    d.allow_proactive_msg === 1 ||
    d.push_enabled === true ||
    d.proactive_msg === true ||
    d.proactive_enabled === true ||
    d.active_msg_enabled === true
      ? true
      : d.allow_proactive_msg === false ||
          d.allow_proactive_msg === 0 ||
          d.push_enabled === false ||
          d.proactive_msg === false
        ? false
        : undefined;
  const rawAdmin = isRecord(d.admin_permissions) ? d.admin_permissions : null;
  const adminPermissions = rawAdmin
    ? Object.fromEntries(
        Object.entries(rawAdmin).filter(([, v]) => typeof v === "boolean") as Array<
          [string, boolean]
        >,
      )
    : undefined;
  if (
    observeAll === undefined &&
    proactiveSend === undefined &&
    !receiveScope &&
    (!adminPermissions || Object.keys(adminPermissions).length === 0)
  ) {
    return;
  }
  const prev = scopePlatformPermissions.get(scopeKey) ?? {};
  scopePlatformPermissions.set(scopeKey, {
    ...prev,
    ...(observeAll !== undefined ? { observeAll } : {}),
    ...(proactiveSend !== undefined ? { proactiveSend } : {}),
    ...(receiveScope ? { receiveScope } : {}),
    ...(adminPermissions && Object.keys(adminPermissions).length > 0 ? { adminPermissions } : {}),
  });
}

export async function refreshLiveQQGroupPermissionsWithHost(
  host: RuntimeBridgeHost,
  botId: string,
): Promise<void> {
  const groupScopes = new Set<string>();
  for (const b of host.worldState.listBindings()) {
    if (b.platform === "qq" && b.botId === botId && b.chatKind === "group") {
      groupScopes.add(b.scopeKey);
    }
  }
  for (const d of host.worldState.listDiscoveredScopes()) {
    if (d.platform === "qq" && d.botId === botId && d.chatKind === "group") {
      groupScopes.add(d.scopeKey);
    }
  }
  for (const scopeKey of groupScopes) {
    const chatId = scopeKey.split("/")[3]?.trim();
    if (!chatId) continue;
    try {
      const res = await host.transportSupervisor.callAction("qq", botId, {
        scopeKey,
        chatId,
        chatKind: "group",
        action: "qq.group.state",
      });
      if (res.ok && res.result) {
        recordQQBotStatePermissionsInMap(host.scopePlatformPermissions, scopeKey, res.result);
      }
    } catch {
      // Best-effort background refresh
    }
  }
}

export function handleTransportStatusChangeWithHost(
  host: RuntimeBridgeHost,
  status: WorldTransportStatusInfo,
): void {
  const key = `${status.platform}:${status.botId}`;
  if (status.mode === "live") {
    host.liveTransportSeenBots.add(key);
    if (status.platform === "qq" && status.state === "connected") {
      void refreshLiveQQGroupPermissionsWithHost(host, status.botId);
    }
  } else if (!host.liveTransportSeenBots.has(key)) {
    return;
  }

  const sig = `${status.mode}|${status.state}|${status.reconnectAttempts}|${status.lastError ?? ""}`;
  if (host.lastTransportStatusSig.get(key) === sig) return;
  host.lastTransportStatusSig.set(key, sig);

  const botLabel = status.identityLabel || status.botId;
  const platformLabel = PLATFORM_LABELS[status.platform];
  let entryStatus: WorldActivityEntry["status"] = "info";
  let summary: string;
  switch (status.state) {
    case "connected":
      entryStatus = "ok";
      summary = `${platformLabel} 机器人（${botLabel}）实时连接已就绪`;
      break;
    case "connecting":
      entryStatus = "info";
      summary = `${platformLabel} 机器人（${botLabel}）正在建立实时连接`;
      break;
    case "reconnecting":
      entryStatus = "warning";
      summary = `${platformLabel} 机器人（${botLabel}）正在自动重连（第 ${status.reconnectAttempts} 次）`;
      break;
    case "error":
      entryStatus = "error";
      summary = `${platformLabel} 机器人（${botLabel}）实时连接异常`;
      break;
    case "disconnected":
      entryStatus = "info";
      summary = `${platformLabel} 机器人（${botLabel}）实时连接已断开`;
      break;
    default:
      entryStatus = "info";
      summary = `${platformLabel} 机器人（${botLabel}）已切换为演示/离线模式`;
      break;
  }

  host.recordActivity({
    kind: "transport",
    status: entryStatus,
    platform: status.platform,
    summary,
    ...(status.lastError ? { detail: status.lastError } : {}),
  });
}

export function recordInboundHistoryWithHost(
  messagingHistory: MessagingHistory,
  scopeKey: string,
  frame: NormalizedFrame,
  binding: WorldBindingRecord,
): void {
  if (isSensitiveOrControlText(frame.text)) return;
  const policy = messagingHistory.getPolicy(scopeKey);
  if (!policy.retain) return;
  const body =
    frame.text || frame.historyAttachments.map((a) => `[${a.label}]`).join(" ") || "";
  if (!body && frame.historyAttachments.length === 0) return;
  messagingHistory.append(
    {
      scopeKey,
      eventId: frame.eventId,
      platform: binding.platform,
      senderId: frame.senderId,
      ...(frame.senderLabel ? { senderLabel: frame.senderLabel } : {}),
      direction: "inbound",
      body,
      ...(frame.historyAttachments.length > 0 ? { attachments: frame.historyAttachments } : {}),
      createdAtMs: frame.timestampMs,
    },
    frame.timestampMs,
  );
}

export function tryRecordDiscoveredScopeWithHost(
  host: RuntimeBridgeHost,
  scopeKey: string,
  frame: NormalizedFrame,
  nowMs: number,
): WorldDiscoveredScope | null {
  const accounts = host.worldState.listAccounts();
  const matchingAccount = accounts.find(
    (a) =>
      a.enabled &&
      a.platform === frame.platform &&
      (a.botId === frame.botId || frame.botId === "default"),
  );
  const hasExistingBotBinding = host.worldState
    .listBindings()
    .some((b) => b.platform === frame.platform && b.botId === frame.botId);
  const hasMountedReceiver = host.mounted.has(`${frame.platform}:${frame.botId}`);

  if (!matchingAccount && !hasExistingBotBinding && !hasMountedReceiver) {
    return null;
  }

  const effectiveBotId = matchingAccount?.botId ?? frame.botId;
  const rawPreview = frame.text.trim();
  const safePreview =
    rawPreview !== ""
      ? isSensitiveOrControlText(rawPreview)
        ? "（已隐藏敏感或控制消息）"
        : rawPreview.slice(0, 120)
      : frame.historyAttachments[0]
        ? `[${frame.historyAttachments[0].label}]`
        : undefined;

  return host.worldState.upsertDiscoveredScope({
    scopeKey,
    platform: frame.platform,
    botId: effectiveBotId,
    chatKind: frame.chatKind,
    chatLabel: frame.chatLabel,
    ...(frame.topicLabel ? { topicLabel: frame.topicLabel } : {}),
    senderId: frame.senderLabel || frame.senderId,
    ...(safePreview ? { firstMessagePreview: safePreview } : {}),
    whitelistHint: DEFAULT_WHITELIST_HINT,
    seenAt: new Date(nowMs).toISOString(),
  });
}

export async function notifyTrustedOwnerOfNewGroupWithHost(
  host: RuntimeBridgeHost,
  discovered: WorldDiscoveredScope,
  frame: NormalizedFrame,
): Promise<void> {
  const accounts = host.worldState.listAccounts();
  const account =
    accounts.find(
      (a) =>
        a.enabled &&
        a.platform === frame.platform &&
        (a.botId === frame.botId || frame.botId === "default"),
    ) ??
    accounts.find(
      (a) => a.platform === frame.platform && (a.botId === frame.botId || frame.botId === "default"),
    );
  if (!account) return;
  const groupJoinPolicy = normalizeWorldGroupJoinPolicy(
    account.groupJoinPolicy ?? account.config.groupJoinPolicy,
  );
  if (groupJoinPolicy !== "discover_only") return;

  const controllers = host.listBotControllers(account.platform, account.botId);
  if (controllers.length === 0) return;

  const owner = controllers[0]!;
  let ownerPrivateScopeKey: string | undefined;
  if (owner.sourceScopeKey) {
    const parsedSource = parseScopeKey(owner.sourceScopeKey, account.platform, account.botId);
    if (parsedSource.chatKind === "private") {
      ownerPrivateScopeKey = owner.sourceScopeKey;
    }
  }
  if (!ownerPrivateScopeKey) {
    const existingPrivate = host.worldState
      .listBindings()
      .find(
        (b) =>
          b.enabled &&
          b.platform === account.platform &&
          b.botId === account.botId &&
          b.chatKind === "private" &&
          b.scopeKey.endsWith(`/${owner.senderId}`),
      );
    if (existingPrivate) {
      ownerPrivateScopeKey = existingPrivate.scopeKey;
    }
  }
  if (!ownerPrivateScopeKey && owner.senderId.trim()) {
    ownerPrivateScopeKey = `${account.platform}/${account.botId}/private/${owner.senderId.trim()}`;
  }
  if (!ownerPrivateScopeKey) return;

  const text = `👋 机器人刚被拉进新群「${discovered.chatLabel}」（目前静默保护中，不会乱插嘴）。想让我在这个群怎么配合，直接回复一句即可设定规则。`;
  try {
    await host.sendProactiveMessage({
      scopeKey: ownerPrivateScopeKey,
      text,
      allowUnbound: true,
    });
  } catch {
    // Best-effort owner private notification
  }
}

async function resolveOrCreateSharedAccountSessionWithHost(
  host: RuntimeBridgeHost,
  account: WorldAccountRecord,
  frame: NormalizedFrame,
  defaults: WorldDefaultProjectAgent | null | undefined,
  projectId: string,
  agentId: string,
): Promise<string | null> {
  const accountKey = `${account.platform}:${account.botId}`;
  const existingInFlight = host.inFlightAccountSessions.get(accountKey);
  if (existingInFlight) return existingInFlight;

  const freshAccount =
    host.worldState.listAccounts().find((a) => a.name === account.name) ?? account;
  const savedAccountSessionId =
    freshAccount.accountSessionId ?? asNonEmptyString(freshAccount.config.accountSessionId);
  const existingValid =
    savedAccountSessionId &&
    (!host.sessions || host.sessions.findById(savedAccountSessionId) !== null);
  if (existingValid) return savedAccountSessionId;

  if (!host.createSession) return null;
  const createSession = host.createSession;
  const work = (async (): Promise<string | null> => {
    const sharedTitle = `${PLATFORM_LABELS[frame.platform]} · ${freshAccount.botLabel}（整号共享对话）`;
    const created = await createSession({
      projectId,
      agentId,
      ...(defaults?.provider && defaults?.modelId
        ? { provider: defaults.provider, modelId: defaults.modelId }
        : {}),
      ...(defaults?.workspace ? { workspace: defaults.workspace } : {}),
      title: sharedTitle,
    });
    if (host.sessions?.updateTitle) {
      try {
        host.sessions.updateTitle(created.sessionId, sharedTitle);
      } catch {
        // non-blocking
      }
    }
    host.worldState.upsertAccount({
      name: freshAccount.name,
      platform: freshAccount.platform,
      botId: freshAccount.botId,
      botLabel: freshAccount.botLabel,
      agentId: freshAccount.agentId,
      autoSession: freshAccount.autoSession,
      defaultOn: freshAccount.defaultOn,
      defaultBack: freshAccount.defaultBack,
      retainHistory: freshAccount.retainHistory,
      enabled: freshAccount.enabled,
      config: {
        ...freshAccount.config,
        sessionGranularity: "per_account",
        accountSessionId: created.sessionId,
      },
    });
    return created.sessionId;
  })();

  host.inFlightAccountSessions.set(accountKey, work);
  try {
    return await work;
  } finally {
    if (host.inFlightAccountSessions.get(accountKey) === work) {
      host.inFlightAccountSessions.delete(accountKey);
    }
  }
}

async function createAutoSessionBindingWithHost(
  host: RuntimeBridgeHost,
  scopeKey: string,
  frame: NormalizedFrame,
  account: WorldAccountRecord,
): Promise<WorldBindingRecord | null> {
  const defaults = await host.resolveDefaultProjectAgent?.(account.agentId);
  const projectId = defaults?.projectId ?? "default_project";
  const agentId = account.agentId || defaults?.agentId || "default_agent";
  const granularity = normalizeWorldSessionGranularity(
    account.sessionGranularity ?? account.config.sessionGranularity,
  );

  const alreadyBound = host.worldState
    .listBindings()
    .filter((b) => b.enabled && b.scopeKey === scopeKey);
  if (alreadyBound.length > 0) {
    return prioritizeExactPassThroughBindings(host.worldState, alreadyBound)[0]!;
  }

  let targetSessionId: string;
  if (granularity === "per_account") {
    const sharedId = await resolveOrCreateSharedAccountSessionWithHost(
      host,
      account,
      frame,
      defaults,
      projectId,
      agentId,
    );
    if (!sharedId) return null;
    targetSessionId = sharedId;
  } else {
    if (!host.createSession) return null;
    const title = `${PLATFORM_LABELS[frame.platform]} · ${frame.chatLabel}${frame.topicLabel ? ` / ${frame.topicLabel}` : ""}`;
    const created = await host.createSession({
      projectId,
      agentId,
      ...(defaults?.provider && defaults?.modelId
        ? { provider: defaults.provider, modelId: defaults.modelId }
        : {}),
      ...(defaults?.workspace ? { workspace: defaults.workspace } : {}),
      title,
    });
    if (host.sessions?.updateTitle) {
      try {
        host.sessions.updateTitle(created.sessionId, title);
      } catch {
        // non-blocking
      }
    }
    targetSessionId = created.sessionId;
  }

  const scopeDisambiguator =
    granularity === "per_account" || frame.threadId
      ? `-${sha256Hex(scopeKey).slice(0, 6)}`
      : "";
  const name = sanitizeSlug(
    `auto-${frame.platform}-${frame.chatId.slice(-8)}${scopeDisambiguator}-${targetSessionId.slice(-6)}`,
  );
  const binding = host.worldState.upsertBinding({
    name,
    scopeKey,
    sessionId: targetSessionId,
    botId: account.botId,
    platform: frame.platform,
    chatKind: frame.chatKind,
    chatLabel: frame.chatLabel,
    ...(frame.topicLabel ? { topicLabel: frame.topicLabel } : {}),
    on: account.defaultOn,
    observe: false,
    back: account.defaultBack,
    emit: "final",
    split: false,
    markdown: true,
    retainHistory: account.retainHistory,
    enabled: true,
  });
  if (account.retainHistory) {
    host.messagingHistory.setPolicy(scopeKey, { retain: true });
  }
  host.sync();
  return binding;
}

export async function tryAutoSessionWithHost(
  host: RuntimeBridgeHost,
  scopeKey: string,
  frame: NormalizedFrame,
): Promise<WorldBindingRecord | null> {
  const existingInFlight = host.inFlightAutoSessions.get(scopeKey);
  if (existingInFlight) return existingInFlight;

  const alreadyBound = host.worldState
    .listBindings()
    .filter((b) => b.enabled && b.scopeKey === scopeKey);
  if (alreadyBound.length > 0) {
    return prioritizeExactPassThroughBindings(host.worldState, alreadyBound)[0]!;
  }

  const account = host.worldState
    .listAccounts()
    .find(
      (a) =>
        a.enabled &&
        a.autoSession &&
        a.platform === frame.platform &&
        (a.botId === frame.botId || frame.botId === "default"),
    );
  if (!account) return null;

  const groupJoinPolicy = normalizeWorldGroupJoinPolicy(
    account.groupJoinPolicy ?? account.config.groupJoinPolicy,
  );
  if (frame.chatKind === "group" && groupJoinPolicy === "discover_only") {
    return null;
  }

  const qualifies = frame.chatKind === "private" || frame.mentioned || account.defaultOn === "all";
  if (!qualifies) return null;

  const work = createAutoSessionBindingWithHost(host, scopeKey, frame, account);
  host.inFlightAutoSessions.set(scopeKey, work);
  try {
    return await work;
  } finally {
    if (host.inFlightAutoSessions.get(scopeKey) === work) {
      host.inFlightAutoSessions.delete(scopeKey);
    }
  }
}

export async function createRotatedSessionWithHost(
  host: RuntimeBridgeHost,
  binding: WorldBindingRecord,
  title: string,
  explicitBaseSessionId?: string,
): Promise<WorldSessionRecord> {
  if (!host.createSession) {
    throw new Error("WorldLiveController 未配置 createSession 能力，无法创建新会话。");
  }
  const baseId = explicitBaseSessionId ?? binding.sessionId;
  const existing = host.sessions?.findById(baseId) ?? null;
  const defaults = existing ? null : await host.resolveDefaultProjectAgent?.();
  const projectId = existing?.projectId ?? defaults?.projectId ?? "default_project";
  const agentId = existing?.agentId ?? defaults?.agentId ?? "default_agent";
  const provider = existing?.provider ?? defaults?.provider;
  const modelId = existing?.modelId ?? defaults?.modelId;
  const workspace = existing?.workspace ?? defaults?.workspace;

  const created = await host.createSession({
    projectId,
    agentId,
    ...(provider && modelId ? { provider, modelId } : {}),
    ...(workspace ? { workspace } : {}),
    title,
  });
  if (host.sessions?.updateTitle) {
    try {
      host.sessions.updateTitle(created.sessionId, title);
    } catch {
      // non-blocking
    }
  }
  return created;
}

export function fireTurnProgressReactionWithHost(
  host: RuntimeBridgeHost,
  binding: WorldBindingRecord,
  frame: NormalizedFrame,
  targetMessageId: string,
  emoji: string,
): void {
  const activeTransport = host.transportSupervisor.getTransport(binding.platform, binding.botId);
  if (activeTransport) {
    void host.transportSupervisor
      .callAction(binding.platform, binding.botId, {
        scopeKey: binding.scopeKey,
        chatId: frame.chatId,
        chatKind: binding.chatKind,
        ...(frame.threadId ? { threadId: frame.threadId } : {}),
        action: "reaction.add",
        args: { emoji, content: emoji, messageId: targetMessageId },
        eventId: targetMessageId,
      })
      .catch(() => {});
    return;
  }
  host.recordActivity({
    kind: "action",
    status: "info",
    platform: binding.platform,
    scopeKey: binding.scopeKey,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    summary: `已为 ${PLATFORM_LABELS[binding.platform]}「${binding.chatLabel}」标记进度表情 ${emoji}`,
    detail: `reaction.add(${emoji}) -> ${targetMessageId}`,
  });
}
