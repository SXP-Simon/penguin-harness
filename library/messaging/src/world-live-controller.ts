/**
 * World Live Controller — unified live runtime bridging:
 * 1. Real `world-im` runtime (`qqReceiver`, `feishuReceiver`, `telegramReceiver`, `discordReceiver`)
 *    with protocol v1 negotiation and process-restart auto-rehydration from SQLite (`WorldState`).
 * 2. Authentic platform protocol frame ingestion (`ingestFrame`) with deduplication, opt-in local
 *    history (`MessagingHistory`), `autoSession`, natural control/approval triggers, and native
 *    External IM Envelope generation (matching `packages/web/src/lib/amsp/external-message.ts`).
 * 3. Real Penguin Task execution (`MessagingTaskRunner` + `MessagingChannels`) with stale-binding
 *    suppression, live `world-im` delivery, structured outbox receipts, and real approval side effects.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  appendAttachmentLines,
  attachedFileLine,
  imageUrlMessage,
  modelVisiblePath,
  userText,
} from "@prismshadow/penguin-core";
import type { AmspRecord } from "@prismshadow/penguin-core";
import { toFallbackMarkdown } from "@prismshadow/a2ui";
import type { ChannelEvent } from "@prismshadow/penguin-library-session";
import {
  splitReplyLines,
  type MessagingTaskRunnerShape,
} from "./bridge.js";
import type { MessagingChannels } from "./ports.js";
import type { MessagingHistory, WorldState } from "./messaging.js";
import type {
  ResolveApprovalGuardedResult,
  UpsertWorldInboundFilterInput,
} from "./repos/world-state.js";
import {
  buildScopeCapabilityMatrix,
  checkBindingCompatibility,
  computeScopeIsolation,
  DELIVERY_STATE_LABELS,
  DIAGNOSTIC_STAGE_LABELS,
  diagnoseBotSetupFallback,
  evaluateExplain,
  extractKnownSecrets,
  getPlatformManifest,
  getScopePromptExamples,
  getSetupGuides,
  PLATFORM_SETUP_GUIDES,
  redactDiagnosticSecrets,
  sanitizeDiagnosticResult,
  type BindingCompatibilityInput,
  type BuildScopeCapabilityMatrixInput,
  type WorldImCapabilitiesHooks,
} from "./world-capabilities.js";
import {
  WorldTransportSupervisor,
  type WorldTransportCredentials,
  type WorldTransportInboundPayload,
  type WorldTransportOutboundRequest,
  type WorldTransportProbeResult,
} from "./world-transports/index.js";
import {
  buildGitHubScopeKey,
  normalizeWorldControllers,
  normalizeWorldGroupJoinPolicy,
  normalizeWorldMemberToolPolicy,
  normalizeWorldSessionGranularity,
  normalizeWorldTurnProgressMode,
  parseGitHubScopePath,
  type WorldAccountRecord,
  type WorldAccountTestRequest,
  type WorldActivityEntry,
  type WorldActivityKind,
  type WorldApprovalDeliveryResult,
  type WorldApprovalEffect,
  type WorldApprovalRecord,
  type WorldAuthAccountSummary,
  type WorldAuthChallenge,
  type WorldAuthChallengeKind,
  type WorldBackMode,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldCompatibilityResult,
  type WorldCursorRecord,
  type WorldDeliveryRecord,
  type WorldDeliveryState,
  type WorldDiagnosticResult,
  type WorldDiagnosticStage,
  type WorldGitHubResourceKind,
  type WorldGroupJoinPolicy,
  type WorldHistoryMessage,
  type WorldInboundFilterContext,
  type WorldInboundFilterDecision,
  type WorldInboundFilterFn,
  type WorldInboundFilterKind,
  type WorldInboundFilterRule,
  type WorldMemberToolPolicy,
  type WorldOneTimeAuthSubmit,
  type WorldOutboundButton,
  type WorldPendingOwnerClaim,
  type WorldQuestionOption,
  type WorldQuestionRecord,
  type WorldQuestionStatus,
  type WorldQuotedMessage,
  type WorldRecentSpeakerRecord,
  type WorldRelaySessionResult,
  type WorldSenderTrustTier,
  type WorldSessionGranularity,
  type WorldSessionTriggerOrigin,
  type WorldStopTurnResult,
  type WorldTrustedControllerRecord,
  type WorldTurnProgressMode,
  type WorldWorkerRunRecord,
  type WorldWorkerRunStatus,
  WorldDiagnosticStep,
  WorldDiscoveredScope,
  WorldEmitMode,
  WorldExplainRequest,
  WorldExplainResponse,
  WorldHistoryAttachment,
  WorldMessagePart,
  WorldOnMode,
  WorldOutboxReceipt,
  WorldPlatform,
  WorldPlatformManifest,
  WorldPlatformSetupGuide,
  WorldPromptExample,
  WorldRuntimeReceiverInfo,
  WorldRuntimeStatus,
  WorldScopeCapabilityItem,
  WorldScopeMessagesResponse,
  WorldTransportStatusInfo,
} from "./world-vocabulary.js";

const REQUIRED_WORLD_FEATURES = [
  "scopes",
  "origin.reply",
  "qq.receiver",
  "feishu.receiver",
  "telegram.receiver",
  "discord.receiver",
] as const;

const WORLD_SUBSCRIPTION = "world-live";
const WORLD_CONSUMER = "world-live";
const MAX_OUTBOX_ENTRIES = 500;
const MAX_ACTIVITY_ENTRIES = 100;
const MAX_DEDUPE_ENTRIES = 5_000;
const WATCHER_SAFETY_TTL_MS = 10 * 60_000;
const UNAVAILABLE_SENTINEL = "内容不可用，请勿猜测";
const SAFE_OPAQUE_ID_RE = /^[A-Za-z0-9_.:/@-]{1,160}$/;
const DEFAULT_WHITELIST_HINT =
  "已收到来自该聊天的新消息，出于安全默认未自动回复。请在「我的机器人与群」中为它关联对话后再开始回复。";

const PLATFORM_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub",
};

const MAX_INBOUND_VISION_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB
const MAX_INBOUND_TEXT_PREVIEW_BYTES = 16 * 1024; // 16KB
const PERSISTED_FILTER_PREFIX = "persisted:";
const DEFAULT_COMMAND_FILTER_TIMEOUT_MS = 5_000;
const MAX_COMMAND_FILTER_TIMEOUT_MS = 15_000;
const MAX_COMMAND_FILTER_STDIO_BYTES = 256 * 1024;
const ONETIME_AUTH_TTL_MS = 5 * 60_000;
const GITHUB_PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/i;

interface WorldImProtocol {
  major: number;
  features: readonly string[];
}

interface WorldImReceiverRuntime {
  run(action: string, params?: Record<string, unknown>): unknown;
  sweep?(): void;
}

interface WorldImReceiver {
  runtime: WorldImReceiverRuntime;
  routes: ReadonlyArray<{ on: string; key: string; bot: string }>;
  owns(event: unknown): boolean;
  state(next: string, transport?: Record<string, unknown>): void;
  accept(event: unknown, send?: unknown, read?: unknown): void;
}

interface WorldImModule extends WorldImCapabilitiesHooks {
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

export interface WorldRequestCrossGroupShareOptions {
  targetScopeKey?: string;
  requestedBy?: string;
}

export interface WorldRequestCrossGroupShareResult {
  approval: WorldApprovalRecord;
}

export interface WorldRequestGroupReopenOptions {
  reason?: string;
  requestedBy?: string;
}

export interface WorldRequestFileSendOptions {
  summary?: string;
  reason?: string;
  requestedBy?: string;
  filePath?: string;
  fileName?: string;
  mimeType?: string;
  fileKind?: "image" | "file" | "voice";
}

export interface WorldRequestGitHubPrMergeOptions {
  mergeMethod?: "merge" | "squash" | "rebase";
  commitTitle?: string;
  commitMessage?: string;
  sha?: string;
  reason?: string;
  requestedBy?: string;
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

export interface WorldApprovalRequestResult {
  approval: WorldApprovalRecord;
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

export interface WorldHandoverScopeArgs {
  scopeKey: string;
  action?: "handover" | "release";
  release?: boolean;
  sessionId?: string;
  title?: string;
  chatLabel?: string;
  topicLabel?: string;
  on?: WorldOnMode;
  back?: WorldBackMode;
  retainHistory?: boolean;
  requestedBy?: string;
  /** Optional initial task prompt immediately dispatched into the Worker Session. */
  prompt?: string;
  /** Optional local Git repository path from which to create an isolated Git Worktree for the Worker. */
  repoPath?: string;
  /** Optional branch name for the isolated Git Worktree (auto-generated if omitted). */
  branch?: string;
  /** Optional World scopeKey (e.g. human owner Telegram/Discord DM) notified upon Worker completion/PR creation. */
  notifyScopeKey?: string;
  /** Optional parent Router sessionId that initiated this Worker handover. */
  parentSessionId?: string;
  /** When `action === "release"`, best-effort removes the Worker's isolated Git Worktree if true. */
  cleanupWorktree?: boolean;
  /** When true, bypasses the same-scopeKey running-worker reuse guard and spawns a new Worker. */
  forceNew?: boolean;
}

export interface WorldWorkerRunView extends WorldWorkerRunRecord {
  pendingApprovalCount?: number;
}

export interface WorldHandoverScopeResult {
  ok: boolean;
  action: "handover" | "release";
  scopeKey: string;
  reusedExisting?: boolean;
  code?: "worker_already_running" | "worker_concurrency_limit";
  activeWorkerCount?: number;
  maxConcurrentWorkers?: number;
  activeWorkers?: WorldWorkerRunRecord[];
  sessionId?: string;
  binding?: WorldBindingRecord;
  previousSessionId?: string;
  removedBindings?: string[];
  removedBindingName?: string;
  fallbackSessionId?: string;
  isPassThrough: boolean;
  summary: string;
  worker?: WorldWorkerRunRecord;
  worktreePath?: string;
  branch?: string;
  dispatched?: boolean;
  cleanedWorktree?: boolean;
  [key: string]: unknown;
}

export interface WorldAuthPlatformSummary {
  platform: WorldPlatform;
  platformLabel: string;
  kind: WorldAuthChallengeKind;
  qrSupported: boolean;
  accountCount: number;
  connectedCount: number;
}

export interface WorldAuthStatusResponse {
  accounts: WorldAuthAccountSummary[];
  pendingOwners: WorldPendingOwnerClaim[];
  platforms: WorldAuthPlatformSummary[];
  [key: string]: unknown;
}

export interface WorldStartAuthFlowResult extends WorldAuthChallenge {
  challenge: WorldAuthChallenge;
  existingAccounts: WorldAuthAccountSummary[];
}

export interface WorldClaimFirstOwnerInput {
  platform: WorldPlatform;
  botId: string;
  senderId: string;
  label?: string;
  bindPrivateChat?: boolean;
}

export interface WorldClaimFirstOwnerResult {
  ok: true;
  accountName: string;
  controller: WorldTrustedControllerRecord;
  binding?: WorldBindingRecord;
  sessionId?: string;
  summary: string;
  [key: string]: unknown;
}

export interface WorldNativeApprovalCardResult {
  ok: boolean;
  dispatched: boolean;
  scopeKey?: string;
  platform?: WorldPlatform;
  messageId?: string;
  receipt?: WorldOutboxReceipt;
  reason: string;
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

export interface WorldAskUserArgs {
  scopeKey: string;
  sessionId?: string;
  question: string;
  options: WorldQuestionOption[];
  allowedSenderIds?: string[];
  timeoutSec?: number;
}

export interface WorldAskUserResult {
  question: WorldQuestionRecord;
  delivery: {
    delivered: boolean;
    ok: boolean;
    renderMode: "buttons" | "text";
    messageId?: string;
    receipt?: WorldOutboxReceipt;
    reason?: string;
  };
}

export interface WorldAnswerQuestionArgs {
  optionId?: string;
  text?: string;
  answeredBy: string;
  senderId?: string;
  interactionId?: string;
}

export interface WorldAnswerQuestionResult {
  ok: boolean;
  duplicate?: boolean;
  status: "answered" | "duplicate" | "not_found" | "expired" | "cancelled" | "unauthorized" | "invalid_option";
  question?: WorldQuestionRecord;
  continuedSession?: boolean;
  summary: string;
  reason?: string;
}

interface ActiveSessionTurn {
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

interface ObservedNativeUsage {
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

export type WorldResolveGuardedOutcome =
  | { status: "not_found" }
  | {
      status: "duplicate";
      approval: WorldApprovalRecord;
      effect?: WorldApprovalEffect;
    }
  | {
      status: "stale_view";
      approval: WorldApprovalRecord;
      currentViewVersion: number;
      reason: string;
    }
  | {
      status: "already_resolved";
      approval: WorldApprovalRecord;
      reason: string;
    }
  | {
      status: "accepted";
      approval: WorldApprovalRecord;
      effect: WorldApprovalEffect;
    };

interface EnvelopeAttachment {
  kind: "voice" | "image" | "file" | "unsupported";
  content: string;
  transcript?: "platform_asr" | "unavailable";
  name?: string;
}

interface NormalizedFrame {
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

interface ParsedScopeKey {
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatId: string;
  threadId?: string;
  githubResourceKind?: WorldGitHubResourceKind;
}

interface MountedReceiverEntry {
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

interface WorldReplyLease {
  receiver: WorldImReceiver;
  on: string;
  subscription: string;
  consumer: string;
  deliveryId: string;
  worldEventId: string;
  used: boolean;
}

function sha256Hex(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function toSafeOpaqueId(raw: string): string {
  const trimmed = raw.trim();
  if (SAFE_OPAQUE_ID_RE.test(trimmed)) return trimmed;
  return sha256Hex(trimmed);
}

function toWorldId(raw: string, prefix = "id"): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 96);
  if (cleaned && /^[A-Za-z0-9_-]{1,128}$/.test(cleaned)) return cleaned;
  return `${prefix}_${sha256Hex(raw).slice(0, 16)}`;
}

function toNumericId(raw: string, allowNegative: boolean): string {
  const trimmed = raw.trim();
  if (allowNegative ? /^-?[1-9][0-9]{0,19}$/.test(trimmed) : /^[1-9][0-9]{0,19}$/.test(trimmed)) {
    return trimmed;
  }
  const hex = sha256Hex(trimmed).slice(0, 12);
  const num = (BigInt("0x" + hex) % 900_000_000_000n) + 100_000_000_000n;
  return allowNegative ? `-${num.toString()}` : num.toString();
}

function toSnowflake(raw: string): string {
  const trimmed = raw.trim();
  if (/^[1-9][0-9]{0,19}$/.test(trimmed)) return trimmed;
  const hex = sha256Hex(trimmed).slice(0, 14);
  const num = (BigInt("0x" + hex) % 8_000_000_000_000_000n) + 1_000_000_000_000_000n;
  return num.toString();
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned || `world-${Date.now().toString(36)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function isWorldPlatform(v: unknown): v is WorldPlatform {
  return (
    v === "qq" ||
    v === "feishu" ||
    v === "telegram" ||
    v === "discord" ||
    v === "wechat" ||
    v === "github"
  );
}

function parseScopeKey(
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

/**
 * Minimal, zero-business-assumption reference InboundFilter that coalesces rapid bursts
 * of messages on the same `scopeKey` within `windowMs` (capped at `maxWaitMs`), then
 * dispatches once with the combined newline-joined `textOverride`.
 *
 * Opt-in only: NOT enabled by default; callers register via `controller.registerInboundFilter`.
 */
export function createDebounceInboundFilter(opts?: {
  windowMs?: number;
  maxWaitMs?: number;
}): WorldInboundFilterFn {
  const windowMs = Math.max(0, Math.floor(opts?.windowMs ?? 1_500));
  const maxWaitMs = Math.max(windowMs, Math.floor(opts?.maxWaitMs ?? Math.max(windowMs * 4, 8_000)));
  const scopeWindows = new Map<string, { firstAt: number; lastAt: number; lastEventId: string }>();

  return (ctx: WorldInboundFilterContext): WorldInboundFilterDecision => {
    if (windowMs <= 0) {
      return { action: "dispatch" };
    }
    const now = Date.now();
    const state = scopeWindows.get(ctx.scopeKey);
    const isTimerWakeup = Boolean(
      ctx.deferredMessages &&
        ctx.deferredMessages.some((m) => m.eventId === ctx.eventId) &&
        state?.lastEventId === ctx.eventId,
    );

    if (isTimerWakeup) {
      scopeWindows.delete(ctx.scopeKey);
      const combined = (ctx.deferredMessages ?? [])
        .map((m) => m.text.trim())
        .filter((t) => t.length > 0)
        .join("\n");
      return {
        action: "dispatch",
        ...(combined ? { textOverride: combined } : {}),
        reason: "debounce_flushed",
      };
    }

    const firstAt = state ? state.firstAt : now;
    const waited = now - firstAt;
    if (state && waited >= maxWaitMs) {
      scopeWindows.delete(ctx.scopeKey);
      const seen = new Set<string>();
      const parts: string[] = [];
      for (const m of [...(ctx.deferredMessages ?? []), { eventId: ctx.eventId, text: ctx.text }]) {
        if (seen.has(m.eventId)) continue;
        seen.add(m.eventId);
        const t = m.text.trim();
        if (t) parts.push(t);
      }
      const combined = parts.join("\n");
      return {
        action: "dispatch",
        ...(combined ? { textOverride: combined } : {}),
        reason: "debounce_max_wait",
      };
    }

    scopeWindows.set(ctx.scopeKey, { firstAt, lastAt: now, lastEventId: ctx.eventId });
    const remaining = Math.max(1, Math.min(windowMs, maxWaitMs - waited));
    return {
      action: "defer",
      delayMs: remaining,
      reason: "debounce_wait",
    };
  };
}

/**
 * Matches a persisted InboundFilter rule's `scopeKey` pattern against an event `scopeKey`.
 * Supports `"*"`, exact equality, or prefix wildcards ending with `"*"` (e.g. `"telegram/*"`).
 */
export function matchesFilterScope(ruleScopeKey: string, eventScopeKey: string): boolean {
  const rule = ruleScopeKey.trim();
  const event = eventScopeKey.trim();
  if (!rule || rule === "*") return true;
  if (rule === event) return true;
  if (rule.endsWith("*")) {
    const prefix = rule.slice(0, -1);
    return event.startsWith(prefix);
  }
  return false;
}

function sanitizeGitBranchName(raw?: string): string {
  const fallback = `world-worker-${Date.now().toString(36)}`;
  if (!raw || !raw.trim()) return fallback;
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._/-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/\/{2,}/g, "/")
    .replace(/^[-./]+|[-./]+$/g, "")
    .slice(0, 120);
  return cleaned || fallback;
}

function runGitCommand(
  cwd: string,
  args: string[],
  timeoutMs = 30_000,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (typeof stderr === "string" ? stderr : String(stderr ?? "")).trim() || err.message;
          reject(new Error(detail || `git ${args[0] ?? ""} failed`));
          return;
        }
        resolve({
          stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
          stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
        });
      },
    );
  });
}

function parseCommandFilterOutput(stdout: string): WorldInboundFilterDecision | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  const tryParse = (raw: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(raw);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  let obj = tryParse(trimmed);
  if (!obj) {
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length > 0) {
      obj = tryParse(lines[lines.length - 1]!);
    }
  }
  if (!obj) return null;

  const action = obj.action;
  const reason = asNonEmptyString(obj.reason);
  if (action === "drop") {
    return { action: "drop", ...(reason ? { reason } : {}) };
  }
  if (action === "defer") {
    const rawDelay = Number(obj.delayMs);
    const delayMs =
      Number.isFinite(rawDelay) && rawDelay > 0
        ? Math.max(1, Math.min(60_000, Math.floor(rawDelay)))
        : 1_000;
    return { action: "defer", delayMs, ...(reason ? { reason } : {}) };
  }
  if (action === "dispatch") {
    const textOverride = typeof obj.textOverride === "string" ? obj.textOverride : undefined;
    return {
      action: "dispatch",
      ...(textOverride !== undefined ? { textOverride } : {}),
      ...(reason ? { reason } : {}),
    };
  }
  return null;
}

const WORLD_AUTH_PLATFORMS: readonly WorldPlatform[] = [
  "qq",
  "wechat",
  "telegram",
  "discord",
  "feishu",
  "github",
] as const;

export function getWorldAuthChallengeKind(platform: WorldPlatform): WorldAuthChallengeKind {
  if (platform === "qq" || platform === "wechat") return "qr_scan";
  if (platform === "github") return "app_key";
  return "credential_input";
}

/**
 * Builds a CLI-first, three-surface-compatible auth challenge for `platform` (ZERO secrets).
 * Guides Desktop WebUI, pure IM fallback, and local CLI without ever placing raw tokens in prompts.
 */
export function buildWorldAuthChallenge(
  platform: WorldPlatform,
  opts?: { serverUrl?: string },
): WorldAuthChallenge {
  const serverBase = (opts?.serverUrl?.trim() || "http://127.0.0.1:4096").replace(/\/+$/, "");
  const webUrl = `${serverBase}/session-tools/messaging`;
  const guide = PLATFORM_SETUP_GUIDES[platform];
  const platformLabel = PLATFORM_LABELS[platform];
  const fields = (guide?.fields ?? []).map((f) => ({
    key: f.key,
    label: f.label,
    required: f.required,
    ...(f.secret !== undefined ? { secret: f.secret } : {}),
    ...(f.hint ? { hint: f.hint } : {}),
  }));

  if (platform === "qq") {
    return {
      platform,
      platformLabel,
      kind: "qr_scan",
      title: "接入 QQ 机器人（支持扫码或开放平台凭证）",
      summary: "桌面端/WebUI 支持扫码登录，也支持通过本机 CLI 提交 QQ 开放平台 App ID 与 App Secret。",
      steps: [
        `方式 A（扫码）：在桌面端或浏览器打开 ${webUrl}，启动 QQ 扫码绑定（接口 /api/sessions/:sessionId/messaging/qq/scan）。`,
        "方式 B（正式开放平台 Bot）：在终端执行下方 CLI 命令安全提交 App ID 与 App Secret。",
        "接入上线后，向机器人发一句「你好」，随后即可通过首消息一键认主，无需手抄 OpenID。",
      ],
      cliCommand: "penguin world --server auth set qq --bot-id <appId> --app-secret <secret>",
      webUrl,
      qrSupported: true,
      qrEndpoint: "/api/sessions/:sessionId/messaging/qq/scan",
      fields,
      securityNotice:
        "安全提示：严禁将 App Secret、Bot Token 或私钥直接粘贴进第三方聊天记录或大模型对话中；请始终通过本机终端 CLI 或本机 WebUI 保险库提交。",
    };
  }

  if (platform === "wechat") {
    return {
      platform,
      platformLabel,
      kind: "qr_scan",
      title: "接入微信机器人（支持扫码登录或本机凭证）",
      summary: "支持通过本机扫码流程连接微信，或通过本机 CLI 提交 Bot Token，凭证仅存本机 0o600 保险库。",
      steps: [
        `方式 A（扫码）：在桌面端或浏览器打开 ${webUrl}，发起微信扫码登录（接口 /api/sessions/:sessionId/messaging/wechat/scan）。`,
        "方式 B（CLI 提交）：在终端运行下方命令写入本机凭证保险库并自动探活。",
        "连上后在手机端发一句「你好」，即可通过首消息自动捕捉并一键设为可信主人。",
      ],
      cliCommand: "penguin world --server auth set wechat --bot-id <botId> --token <token>",
      webUrl,
      qrSupported: true,
      qrEndpoint: "/api/sessions/:sessionId/messaging/wechat/scan",
      fields,
      securityNotice:
        "安全提示：严禁将微信 Token 或扫码凭证发到第三方群聊或大模型上下文中；请在终端或本机 WebUI 完成授权。",
    };
  }

  if (platform === "github") {
    return {
      platform,
      platformLabel,
      kind: "app_key",
      title: "接入 GitHub App（本地 .pem 私钥 RS256 签发）",
      summary: "只需提供 GitHub App ID、Installation ID、本机 .pem 私钥路径与目标仓库，私钥绝不离开本机。",
      steps: [
        "在 GitHub Settings → Developer settings → GitHub Apps 创建或选择应用，记录 App ID、Installation ID 并下载 .pem 私钥文件到本地。",
        "在终端执行下方 CLI 命令（传入本地 --private-key-path），系统会自动验签并探活目标仓库权限。",
        "上线后可配置 per_account 作为轻量 Router，配合精确 PR Scope 绑定实现 Worker 直通。",
      ],
      cliCommand:
        "penguin world --server auth set github --app-id <appId> --installation-id <installationId> --private-key-path <pemPath> --repos owner/repo",
      webUrl,
      qrSupported: false,
      fields,
      securityNotice:
        "安全提示：严禁将 .pem 私钥明文粘贴进任何聊天窗口或大模型 Prompt 中；请仅传递本机文件路径 --private-key-path 或在本机 WebUI 提交。",
    };
  }

  if (platform === "telegram") {
    return {
      platform,
      platformLabel,
      kind: "credential_input",
      title: "接入 Telegram 机器人（BotFather Token）",
      summary: "2 步完成接入：获取 BotFather Token 后通过本机 CLI 或本机 WebUI 安全提交，自动识别 Bot ID 与身份。",
      steps: [
        "在 Telegram 中找到 @BotFather，发送 /newbot 创建机器人并复制 Bot Token（如需群内全量旁听，再执行 /setprivacy → Disable）。",
        `在本机终端运行下方 CLI 命令，或打开本机页面 ${webUrl} 提交 Token。`,
        "上线后给机器人私聊发一句「你好」，即可通过首消息自动认主并绑定私聊。",
      ],
      cliCommand: "penguin world --server auth set telegram",
      webUrl,
      qrSupported: false,
      fields,
      securityNotice:
        "安全提示：严禁将 Telegram Bot Token 粘贴进第三方聊天记录或大模型 Prompt 中；请仅在本机终端 CLI 或本机 WebUI 安全表单提交。",
    };
  }

  if (platform === "discord") {
    return {
      platform,
      platformLabel,
      kind: "credential_input",
      title: "接入 Discord 机器人（Bot Token）",
      summary: "开启 Message Content Intent 后通过本机 CLI 或 WebUI 提交 Bot Token，自动解析 Bot ID 并检测权限。",
      steps: [
        "在 Discord Developer Portal 创建应用，打开 Bot → Privileged Gateway Intents → 启用 Message Content Intent，复制 Bot Token。",
        `在本机终端运行下方 CLI 命令，或打开本机页面 ${webUrl} 安全保存 Token。`,
        "邀请机器人进服务器并在频道或私聊发一句「你好」，随后可一键认主。",
      ],
      cliCommand: "penguin world --server auth set discord",
      webUrl,
      qrSupported: false,
      fields,
      securityNotice:
        "安全提示：严禁将 Discord Bot Token 粘贴进第三方聊天记录或大模型 Prompt 中；请仅在本机终端 CLI 或本机 WebUI 提交。",
    };
  }

  // feishu
  return {
    platform: "feishu",
    platformLabel,
    kind: "credential_input",
    title: "接入飞书应用机器人（App ID + App Secret）",
    summary: "开启飞书长连接订阅后，通过本机 CLI 或本机 WebUI 提交 App ID 与 App Secret，自动换令牌探活。",
    steps: [
      "在飞书开放平台创建企业自建应用，开启「机器人」能力与「长连接接收事件（im.message.receive_v1）」，发布版本并复制 App ID 与 App Secret。",
      `在本机终端运行下方 CLI 命令，或打开本机页面 ${webUrl} 安全提交凭证。`,
      "上线后给飞书机器人私聊发一句「你好」，即可通过首消息自动捕捉并一键设为可信主人。",
    ],
    cliCommand: "penguin world --server auth set feishu",
    webUrl,
    qrSupported: false,
    fields,
    securityNotice:
      "安全提示：严禁将飞书 App Secret 粘贴进第三方聊天记录或大模型 Prompt 中；请仅在本机终端 CLI 或本机 WebUI 保险库提交。",
  };
}

function normalizeAttachments(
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

function stripLeadingMention(text: string, pattern: RegExp): string {
  return text.replace(pattern, "").trim();
}

function normalizeMessageParts(raw: unknown): WorldMessagePart[] | undefined {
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

interface ParsedApprovalInteraction {
  interactionId: string;
  approvalId: string;
  decision: "approved" | "rejected";
  viewVersion?: number;
  resolvedBy: string;
  note?: string;
  scopeKey?: string;
  senderId?: string;
  botId?: string;
  chatKind?: WorldChatKind;
  chatId?: string;
  threadId?: string;
  cardMessageId?: string;
  callbackQueryId?: string;
  isNativeButton?: boolean;
}

function parseDecisionValue(raw: unknown): "approved" | "rejected" | null {
  if (raw === "approve" || raw === "approved" || raw === "confirm") return "approved";
  if (raw === "reject" || raw === "rejected" || raw === "deny") return "rejected";
  return null;
}

function extractApprovalInteraction(req: WorldIngestRequest): ParsedApprovalInteraction | null {
  const { frame, platform } = req;

  // 1. Canonical World `interaction.created` frame
  if (frame.type === "interaction.created") {
    const approvalId = asNonEmptyString(frame.approvalId);
    const decision = parseDecisionValue(frame.decision ?? frame.action);
    if (!approvalId || !decision) return null;
    const interactionId =
      asNonEmptyString(frame.interactionId) ??
      asNonEmptyString(req.interactionId) ??
      `int_${randomUUID().slice(0, 12)}`;
    const vvRaw = frame.viewVersion;
    const viewVersion =
      typeof vvRaw === "number" && Number.isFinite(vvRaw) ? Math.floor(vvRaw) : undefined;
    const senderId =
      asNonEmptyString(frame.senderId) ??
      asNonEmptyString(frame.operatorId);
    const resolvedBy =
      asNonEmptyString(frame.senderLabel) ??
      asNonEmptyString(frame.sender) ??
      senderId ??
      "platform_user";
    const note = asNonEmptyString(frame.note);
    return {
      interactionId,
      approvalId,
      decision,
      ...(viewVersion !== undefined ? { viewVersion } : {}),
      resolvedBy,
      ...(note ? { note } : {}),
      ...(req.scopeKey ? { scopeKey: req.scopeKey } : {}),
      ...(senderId ? { senderId } : {}),
      ...(req.botId ? { botId: req.botId } : {}),
    };
  }

  // 2. Telegram `callback_query` native approval button click
  if (platform === "telegram" && isRecord(frame.callback_query)) {
    const cq = frame.callback_query;
    const dataStr = asNonEmptyString(cq.data) ?? "";
    const cbMatch = /^(?:world_appr:)?(approve|reject|confirm):([A-Za-z0-9_-]+)(?::v(\d+))?$/i.exec(
      dataStr,
    );
    if (!cbMatch) return null;
    const decision = parseDecisionValue(cbMatch[1]!.toLowerCase());
    const approvalId = cbMatch[2]!;
    const viewVersion = cbMatch[3] ? Number(cbMatch[3]) : undefined;
    if (!approvalId || !decision) return null;

    const from = isRecord(cq.from) ? cq.from : {};
    const senderId = from.id !== undefined && from.id !== null ? String(from.id) : undefined;
    const resolvedBy =
      asNonEmptyString(from.first_name) ??
      asNonEmptyString(from.username) ??
      senderId ??
      "telegram_user";
    const msg = isRecord(cq.message) ? cq.message : {};
    const chat = isRecord(msg.chat) ? msg.chat : {};
    const chatKind: WorldChatKind = chat.type === "private" ? "private" : "group";
    const chatId = chat.id !== undefined && chat.id !== null ? String(chat.id) : undefined;
    const threadRaw = msg.message_thread_id;
    const threadId = threadRaw !== undefined && threadRaw !== null ? String(threadRaw) : undefined;
    const cardMessageId =
      msg.message_id !== undefined && msg.message_id !== null ? String(msg.message_id) : undefined;
    const callbackQueryId = cq.id !== undefined && cq.id !== null ? String(cq.id) : undefined;
    const interactionId =
      callbackQueryId ??
      asNonEmptyString(req.interactionId) ??
      `tg_cb_${randomUUID().slice(0, 10)}`;
    const botId =
      req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
    const scopeKey =
      req.scopeKey ??
      (chatId
        ? threadId
          ? `telegram/${botId}/${chatKind}/${chatId}/topic/${threadId}`
          : `telegram/${botId}/${chatKind}/${chatId}`
        : undefined);

    return {
      interactionId,
      approvalId,
      decision,
      ...(viewVersion !== undefined ? { viewVersion } : {}),
      resolvedBy,
      ...(scopeKey ? { scopeKey } : {}),
      ...(senderId ? { senderId } : {}),
      botId,
      chatKind,
      ...(chatId ? { chatId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(cardMessageId ? { cardMessageId } : {}),
      ...(callbackQueryId ? { callbackQueryId } : {}),
      isNativeButton: true,
    };
  }

  // 3. Discord `INTERACTION_CREATE` approval button callback
  if (platform === "discord" && asNonEmptyString(frame.t) === "INTERACTION_CREATE") {
    const d = isRecord(frame.d) ? frame.d : frame;
    const data = isRecord(d.data) ? d.data : {};
    const customId = asNonEmptyString(data.custom_id) ?? "";
    let approvalId = asNonEmptyString(data.approvalId);
    let decision = parseDecisionValue(data.decision);
    let viewVersion =
      typeof data.viewVersion === "number" && Number.isFinite(data.viewVersion)
        ? Math.floor(data.viewVersion)
        : undefined;

    const cidMatch = /^(?:world_appr:)?(approve|reject|confirm):([A-Za-z0-9_-]+)(?::v(\d+))?$/i.exec(
      customId,
    );
    if (cidMatch) {
      decision = decision ?? parseDecisionValue(cidMatch[1]!.toLowerCase());
      approvalId = approvalId ?? cidMatch[2]!;
      if (viewVersion === undefined && cidMatch[3]) {
        viewVersion = Number(cidMatch[3]);
      }
    }
    if (!approvalId || !decision) return null;
    const actor = isRecord(d.member) && isRecord(d.member.user)
      ? d.member.user
      : isRecord(d.user)
        ? d.user
        : {};
    const senderId = actor.id !== undefined && actor.id !== null ? String(actor.id) : undefined;
    const resolvedBy =
      asNonEmptyString(actor.username) ??
      senderId ??
      "discord_user";
    const interactionId =
      asNonEmptyString(d.id) ??
      asNonEmptyString(req.interactionId) ??
      `dc_int_${randomUUID().slice(0, 10)}`;
    const isGroup = d.guild_id !== undefined && d.guild_id !== null;
    const chatKind: WorldChatKind = isGroup ? "group" : "private";
    const chatId =
      d.channel_id !== undefined && d.channel_id !== null ? String(d.channel_id) : undefined;
    const threadId =
      d.thread_id !== undefined && d.thread_id !== null ? String(d.thread_id) : undefined;
    const msg = isRecord(d.message) ? d.message : null;
    const cardMessageId =
      msg && msg.id !== undefined && msg.id !== null ? String(msg.id) : undefined;
    const botId =
      req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
    const scopeKey =
      req.scopeKey ??
      (chatId
        ? threadId
          ? `discord/${botId}/${chatKind}/${chatId}/thread/${threadId}`
          : `discord/${botId}/${chatKind}/${chatId}`
        : undefined);
    return {
      interactionId,
      approvalId,
      decision,
      ...(viewVersion !== undefined ? { viewVersion } : {}),
      resolvedBy,
      ...(scopeKey ? { scopeKey } : {}),
      ...(senderId ? { senderId } : {}),
      botId,
      chatKind,
      ...(chatId ? { chatId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(cardMessageId ? { cardMessageId } : {}),
      isNativeButton: /^world_appr:/i.test(customId),
    };
  }

  // 4. Feishu card action trigger (`card.action.trigger` or `event.action.value`)
  if (platform === "feishu") {
    const header = isRecord(frame.header) ? frame.header : {};
    const event = isRecord(frame.event) ? frame.event : frame;
    const actionObj = isRecord(event.action) ? event.action : null;
    const value = actionObj && isRecord(actionObj.value) ? actionObj.value : null;
    if (value && (header.event_type === "card.action.trigger" || value.approvalId)) {
      const approvalId = asNonEmptyString(value.approvalId);
      const decision = parseDecisionValue(value.decision ?? value.action);
      if (!approvalId || !decision) return null;
      const vvRaw = value.viewVersion;
      const viewVersion =
        typeof vvRaw === "number" && Number.isFinite(vvRaw) ? Math.floor(vvRaw) : undefined;
      const operator = isRecord(event.operator) ? event.operator : {};
      const resolvedBy =
        asNonEmptyString(operator.open_id) ??
        asNonEmptyString(operator.user_id) ??
        "feishu_user";
      const interactionId =
        asNonEmptyString(header.event_id) ??
        asNonEmptyString(event.token) ??
        asNonEmptyString(req.interactionId) ??
        `fs_int_${randomUUID().slice(0, 10)}`;
      return {
        interactionId,
        approvalId,
        decision,
        ...(viewVersion !== undefined ? { viewVersion } : {}),
        resolvedBy,
        ...(req.scopeKey ? { scopeKey: req.scopeKey } : {}),
      };
    }
  }

  return null;
}

interface ParsedStopCallback {
  interactionId: string;
  rawSessionToken: string;
  senderId?: string;
  senderLabel?: string;
  botId: string;
  chatKind?: WorldChatKind;
  chatId?: string;
  threadId?: string;
  scopeKey?: string;
  callbackQueryId?: string;
  messageId?: string;
}

function extractStopCallback(req: WorldIngestRequest): ParsedStopCallback | null {
  const { platform, frame } = req;

  // 1. Canonical / direct frame `wstop:<sessionId>`
  const directData =
    asNonEmptyString(frame.callbackData) ??
    asNonEmptyString(frame.custom_id) ??
    asNonEmptyString(frame.data);
  if (directData && directData.startsWith("wstop:")) {
    const rawSessionToken = directData.slice("wstop:".length).trim();
    if (!rawSessionToken) return null;
    const botId =
      req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
    const senderId = asNonEmptyString(frame.senderId);
    const senderLabel = asNonEmptyString(frame.senderLabel ?? frame.resolvedBy);
    const chatKind: WorldChatKind | undefined =
      frame.chatKind === "private" || frame.chatKind === "group" ? frame.chatKind : undefined;
    return {
      interactionId:
        asNonEmptyString(req.interactionId) ??
        asNonEmptyString(frame.interactionId) ??
        `stop_cb_${randomUUID().slice(0, 10)}`,
      rawSessionToken,
      ...(senderId ? { senderId } : {}),
      ...(senderLabel ? { senderLabel } : {}),
      botId,
      ...(chatKind ? { chatKind } : {}),
      ...(req.scopeKey ? { scopeKey: req.scopeKey } : {}),
    };
  }

  // 2. Telegram `callback_query` with `wstop:<sessionId>`
  if (platform === "telegram" && isRecord(frame.callback_query)) {
    const cq = frame.callback_query;
    const dataStr = asNonEmptyString(cq.data) ?? "";
    if (!dataStr.startsWith("wstop:")) return null;
    const rawSessionToken = dataStr.slice("wstop:".length).trim();
    if (!rawSessionToken) return null;
    const from = isRecord(cq.from) ? cq.from : {};
    const senderId = from.id !== undefined && from.id !== null ? String(from.id) : undefined;
    const senderLabel =
      asNonEmptyString(from.first_name) ?? asNonEmptyString(from.username) ?? senderId;
    const msg = isRecord(cq.message) ? cq.message : {};
    const chat = isRecord(msg.chat) ? msg.chat : {};
    const chatKind: WorldChatKind = chat.type === "private" ? "private" : "group";
    const chatId = chat.id !== undefined && chat.id !== null ? String(chat.id) : undefined;
    const threadRaw = msg.message_thread_id;
    const threadId = threadRaw !== undefined && threadRaw !== null ? String(threadRaw) : undefined;
    const messageId =
      msg.message_id !== undefined && msg.message_id !== null ? String(msg.message_id) : undefined;
    const callbackQueryId = cq.id !== undefined && cq.id !== null ? String(cq.id) : undefined;
    const botId =
      req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
    const scopeKey =
      req.scopeKey ??
      (chatId
        ? threadId
          ? `telegram/${botId}/${chatKind}/${chatId}/topic/${threadId}`
          : `telegram/${botId}/${chatKind}/${chatId}`
        : undefined);
    return {
      interactionId:
        callbackQueryId ?? asNonEmptyString(req.interactionId) ?? `tg_stop_${randomUUID().slice(0, 10)}`,
      rawSessionToken,
      ...(senderId ? { senderId } : {}),
      ...(senderLabel ? { senderLabel } : {}),
      botId,
      chatKind,
      ...(chatId ? { chatId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      ...(callbackQueryId ? { callbackQueryId } : {}),
      ...(messageId ? { messageId } : {}),
    };
  }

  // 3. Discord `INTERACTION_CREATE` with `wstop:<sessionId>`
  if (platform === "discord" && asNonEmptyString(frame.t) === "INTERACTION_CREATE") {
    const d = isRecord(frame.d) ? frame.d : frame;
    const data = isRecord(d.data) ? d.data : {};
    const customId = asNonEmptyString(data.custom_id) ?? "";
    if (!customId.startsWith("wstop:")) return null;
    const rawSessionToken = customId.slice("wstop:".length).trim();
    if (!rawSessionToken) return null;
    const actor =
      isRecord(d.member) && isRecord(d.member.user)
        ? d.member.user
        : isRecord(d.user)
          ? d.user
          : {};
    const senderId = actor.id !== undefined && actor.id !== null ? String(actor.id) : undefined;
    const senderLabel = asNonEmptyString(actor.global_name ?? actor.username) ?? senderId;
    const isGroup = d.guild_id !== undefined && d.guild_id !== null;
    const chatKind: WorldChatKind = isGroup ? "group" : "private";
    const chatId =
      d.channel_id !== undefined && d.channel_id !== null ? String(d.channel_id) : undefined;
    const threadId =
      d.thread_id !== undefined && d.thread_id !== null ? String(d.thread_id) : undefined;
    const msg = isRecord(d.message) ? d.message : null;
    const messageId = msg && msg.id !== undefined && msg.id !== null ? String(msg.id) : undefined;
    const botId =
      req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
    const scopeKey =
      req.scopeKey ??
      (chatId
        ? threadId
          ? `discord/${botId}/${chatKind}/${chatId}/thread/${threadId}`
          : `discord/${botId}/${chatKind}/${chatId}`
        : undefined);
    return {
      interactionId:
        asNonEmptyString(d.id) ?? asNonEmptyString(req.interactionId) ?? `dc_stop_${randomUUID().slice(0, 10)}`,
      rawSessionToken,
      ...(senderId ? { senderId } : {}),
      ...(senderLabel ? { senderLabel } : {}),
      botId,
      chatKind,
      ...(chatId ? { chatId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      ...(messageId ? { messageId } : {}),
    };
  }

  return null;
}

interface ParsedQuestionCallback {
  interactionId: string;
  questionId: string;
  optionId: string;
  senderId?: string;
  senderLabel?: string;
  botId: string;
  chatKind?: WorldChatKind;
  chatId?: string;
  threadId?: string;
  scopeKey?: string;
  callbackQueryId?: string;
  messageId?: string;
}

function extractQuestionCallback(req: WorldIngestRequest): ParsedQuestionCallback | null {
  const { platform, frame } = req;

  // 1. Canonical / direct frame `wask:<qid>:<optId>`
  const directData =
    asNonEmptyString(frame.callbackData) ??
    asNonEmptyString(frame.custom_id) ??
    asNonEmptyString(frame.data);
  if (directData) {
    const m = /^wask:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/.exec(directData.trim());
    if (m) {
      const botId =
        req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
      const senderId = asNonEmptyString(frame.senderId);
      const senderLabel = asNonEmptyString(frame.senderLabel ?? frame.answeredBy);
      const chatKind: WorldChatKind | undefined =
        frame.chatKind === "private" || frame.chatKind === "group" ? frame.chatKind : undefined;
      return {
        interactionId:
          asNonEmptyString(req.interactionId) ??
          asNonEmptyString(frame.interactionId) ??
          `ask_cb_${randomUUID().slice(0, 10)}`,
        questionId: m[1]!,
        optionId: m[2]!,
        ...(senderId ? { senderId } : {}),
        ...(senderLabel ? { senderLabel } : {}),
        botId,
        ...(chatKind ? { chatKind } : {}),
        ...(req.scopeKey ? { scopeKey: req.scopeKey } : {}),
      };
    }
  }

  // 2. Telegram `callback_query` with `wask:<qid>:<optId>`
  if (platform === "telegram" && isRecord(frame.callback_query)) {
    const cq = frame.callback_query;
    const dataStr = asNonEmptyString(cq.data) ?? "";
    const m = /^wask:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/.exec(dataStr);
    if (!m) return null;
    const from = isRecord(cq.from) ? cq.from : {};
    const senderId = from.id !== undefined && from.id !== null ? String(from.id) : undefined;
    const senderLabel =
      asNonEmptyString(from.first_name) ?? asNonEmptyString(from.username) ?? senderId;
    const msg = isRecord(cq.message) ? cq.message : {};
    const chat = isRecord(msg.chat) ? msg.chat : {};
    const chatKind: WorldChatKind = chat.type === "private" ? "private" : "group";
    const chatId = chat.id !== undefined && chat.id !== null ? String(chat.id) : undefined;
    const threadRaw = msg.message_thread_id;
    const threadId = threadRaw !== undefined && threadRaw !== null ? String(threadRaw) : undefined;
    const messageId =
      msg.message_id !== undefined && msg.message_id !== null ? String(msg.message_id) : undefined;
    const callbackQueryId = cq.id !== undefined && cq.id !== null ? String(cq.id) : undefined;
    const botId =
      req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
    const scopeKey =
      req.scopeKey ??
      (chatId
        ? threadId
          ? `telegram/${botId}/${chatKind}/${chatId}/topic/${threadId}`
          : `telegram/${botId}/${chatKind}/${chatId}`
        : undefined);
    return {
      interactionId:
        callbackQueryId ?? asNonEmptyString(req.interactionId) ?? `tg_ask_${randomUUID().slice(0, 10)}`,
      questionId: m[1]!,
      optionId: m[2]!,
      ...(senderId ? { senderId } : {}),
      ...(senderLabel ? { senderLabel } : {}),
      botId,
      chatKind,
      ...(chatId ? { chatId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      ...(callbackQueryId ? { callbackQueryId } : {}),
      ...(messageId ? { messageId } : {}),
    };
  }

  // 3. Discord `INTERACTION_CREATE` with `wask:<qid>:<optId>`
  if (platform === "discord" && asNonEmptyString(frame.t) === "INTERACTION_CREATE") {
    const d = isRecord(frame.d) ? frame.d : frame;
    const data = isRecord(d.data) ? d.data : {};
    const customId = asNonEmptyString(data.custom_id) ?? "";
    const m = /^wask:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/.exec(customId);
    if (!m) return null;
    const actor =
      isRecord(d.member) && isRecord(d.member.user)
        ? d.member.user
        : isRecord(d.user)
          ? d.user
          : {};
    const senderId = actor.id !== undefined && actor.id !== null ? String(actor.id) : undefined;
    const senderLabel = asNonEmptyString(actor.global_name ?? actor.username) ?? senderId;
    const isGroup = d.guild_id !== undefined && d.guild_id !== null;
    const chatKind: WorldChatKind = isGroup ? "group" : "private";
    const chatId =
      d.channel_id !== undefined && d.channel_id !== null ? String(d.channel_id) : undefined;
    const threadId =
      d.thread_id !== undefined && d.thread_id !== null ? String(d.thread_id) : undefined;
    const msg = isRecord(d.message) ? d.message : null;
    const messageId = msg && msg.id !== undefined && msg.id !== null ? String(msg.id) : undefined;
    const botId =
      req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
    const scopeKey =
      req.scopeKey ??
      (chatId
        ? threadId
          ? `discord/${botId}/${chatKind}/${chatId}/thread/${threadId}`
          : `discord/${botId}/${chatKind}/${chatId}`
        : undefined);
    return {
      interactionId:
        asNonEmptyString(d.id) ?? asNonEmptyString(req.interactionId) ?? `dc_ask_${randomUUID().slice(0, 10)}`,
      questionId: m[1]!,
      optionId: m[2]!,
      ...(senderId ? { senderId } : {}),
      ...(senderLabel ? { senderLabel } : {}),
      botId,
      chatKind,
      ...(chatId ? { chatId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      ...(messageId ? { messageId } : {}),
    };
  }

  return null;
}

function matchQuestionOption(
  options: readonly WorldQuestionOption[],
  input: { optionId?: string; text?: string },
): WorldQuestionOption | null {
  const optId = input.optionId?.trim();
  if (optId) {
    const exact = options.find((o) => o.id === optId) ?? options.find((o) => o.id.toLowerCase() === optId.toLowerCase());
    if (exact) return exact;
  }
  const rawText = input.text?.trim();
  if (!rawText) return null;
  // 1-based number matching ("1", "2", "1.", "2)", etc.)
  const numMatch = /^(\d{1,2})(?:[.)、．])?$/.exec(rawText);
  if (numMatch) {
    const idx = Number(numMatch[1]) - 1;
    if (idx >= 0 && idx < options.length) {
      return options[idx]!;
    }
  }
  const lower = rawText.toLowerCase();
  return (
    options.find((o) => o.id.toLowerCase() === lower) ??
    options.find((o) => o.label.trim().toLowerCase() === lower) ??
    null
  );
}

function isUnifiedControlCommand(trimmedText: string): boolean {
  return /^\/(stop|sessions|status|relay)(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(trimmedText);
}

interface ParsedDiscordSlashCommand {
  interactionId: string;
  interactionToken?: string;
  applicationId?: string;
  commandName: string;
  options: Record<string, unknown>;
  senderId: string;
  senderLabel?: string;
  botId: string;
  chatKind: WorldChatKind;
  chatId: string;
  threadId?: string;
  guildId?: string;
  scopeKey: string;
  chatLabel: string;
  topicLabel?: string;
}

function extractDiscordSlashCommand(req: WorldIngestRequest): ParsedDiscordSlashCommand | null {
  if (req.platform !== "discord") return null;
  const { frame } = req;
  if (asNonEmptyString(frame.t) !== "INTERACTION_CREATE") return null;
  const d = isRecord(frame.d) ? frame.d : frame;
  if (d.type !== 2 && !asNonEmptyString(frame.commandName)) return null;
  const data = isRecord(d.data) ? d.data : {};
  const commandName = (
    asNonEmptyString(frame.commandName) ??
    asNonEmptyString(data.name) ??
    ""
  ).toLowerCase();
  if (!commandName) return null;

  const options: Record<string, unknown> = isRecord(frame.options) ? { ...frame.options } : {};
  if (Array.isArray(data.options)) {
    for (const opt of data.options) {
      if (!isRecord(opt) || typeof opt.name !== "string") continue;
      if (!(opt.name in options)) {
        options[opt.name] = opt.value;
      }
    }
  }

  const actor =
    isRecord(d.member) && isRecord(d.member.user)
      ? d.member.user
      : isRecord(d.user)
        ? d.user
        : {};
  const senderId =
    asNonEmptyString(frame.senderId) ??
    (actor.id !== undefined && actor.id !== null ? String(actor.id) : "dc_user");
  const senderLabel = asNonEmptyString(actor.global_name ?? actor.username);
  const interactionId =
    asNonEmptyString(d.id) ??
    asNonEmptyString(req.interactionId) ??
    `dc_cmd_${randomUUID().slice(0, 10)}`;
  const interactionToken = asNonEmptyString(frame.interactionToken ?? d.token);
  const applicationId = asNonEmptyString(frame.applicationId ?? d.application_id);
  const isGroup =
    (d.guild_id !== undefined && d.guild_id !== null) ||
    (frame.guildId !== undefined && frame.guildId !== null);
  const guildId =
    asNonEmptyString(frame.guildId) ??
    (d.guild_id !== undefined && d.guild_id !== null ? String(d.guild_id) : undefined);
  const chatKind: WorldChatKind = isGroup ? "group" : "private";
  const chatId =
    asNonEmptyString(frame.channelId) ??
    (d.channel_id !== undefined && d.channel_id !== null ? String(d.channel_id) : "dc_channel");
  const threadRaw = d.thread_id ?? d.threadId;
  const threadId = threadRaw !== undefined && threadRaw !== null ? String(threadRaw) : undefined;
  const botId =
    req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
  const scopeKey =
    req.scopeKey?.trim() ||
    (threadId
      ? `discord/${botId}/${chatKind}/${chatId}/thread/${threadId}`
      : `discord/${botId}/${chatKind}/${chatId}`);
  const rawChannelName = asNonEmptyString(d.channel_name);
  const chatLabel = rawChannelName
    ? isGroup && !rawChannelName.startsWith("#")
      ? `#${rawChannelName}`
      : rawChannelName
    : isGroup
      ? `Discord 频道 ${chatId.slice(-6)}`
      : "Discord 私聊";
  const topicLabel = threadId
    ? (asNonEmptyString(d.thread_name) ?? `子区 ${threadId.slice(-6)}`)
    : undefined;

  return {
    interactionId,
    ...(interactionToken ? { interactionToken } : {}),
    ...(applicationId ? { applicationId } : {}),
    commandName,
    options,
    senderId,
    ...(senderLabel ? { senderLabel } : {}),
    botId,
    chatKind,
    chatId,
    ...(threadId ? { threadId } : {}),
    ...(guildId ? { guildId } : {}),
    scopeKey,
    chatLabel,
    ...(topicLabel ? { topicLabel } : {}),
  };
}

function normalizeQuotedMessage(raw: unknown): WorldQuotedMessage | undefined {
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

function defaultPlatformReplyTtlMs(platform: WorldPlatform): number {
  if (platform === "qq") return 5 * 60_000;
  if (platform === "wechat") return 10 * 60_000;
  return 60 * 60_000;
}

function isAmbiguousTransportError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /ETIMEDOUT|ECONNRESET|EPIPE|EAI_AGAIN|timeout|timed out|uncertain|ambiguous|network/i.test(msg);
}

function normalizePlatformFrame(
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

function detectApprovalIntent(
  text: string,
  chatKind: WorldChatKind,
  isNewCommand: boolean,
  authorizedReopen: boolean,
): "group_reopen" | "cross_group_share" | "file_send" | null {
  if (isNewCommand && chatKind === "group" && !authorizedReopen) {
    return "group_reopen";
  }
  if (/申请共享|跨群共享|请让.*共享会话|一起共享会话|同步到.*群/.test(text)) {
    return "cross_group_share";
  }
  if (/申请发送文件|发送文件到|请把.*发到本群|把.*文件.*发到|发送附件/.test(text)) {
    return "file_send";
  }
  if (
    chatKind === "group" &&
    /请求重开授权|申请重开|重开会话|我们重新开个对话|重新开个对话|重新开一个会话|开启新会话/.test(
      text,
    )
  ) {
    return "group_reopen";
  }
  return null;
}

function inferInboundMimeType(filePath: string, explicitMime?: string): string {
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

function isReadableTextFile(filePath: string, mimeType?: string): boolean {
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

interface TrackedApprovalCard {
  platform: "telegram" | "discord";
  botId: string;
  scopeKey: string;
  chatKind: WorldChatKind;
  chatId: string;
  threadId?: string;
  messageId: string;
}

const STEP_STATUS_LABELS: Readonly<Record<WorldDiagnosticStep["status"], string>> = {
  passed: "通过",
  warning: "提示",
  failed: "失败",
  skipped: "跳过",
};

function mergeStagedAttachments(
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

interface DeferredScopeMessageItem {
  eventId: string;
  senderId: string;
  senderName?: string;
  text: string;
  timestampMs: number;
}

interface DeferredScopeBuffer {
  timer: ReturnType<typeof setTimeout> | null;
  messages: DeferredScopeMessageItem[];
  latest: {
    req: WorldIngestRequest;
    normalized: NormalizedFrame;
    wakingBindings: WorldBindingRecord[];
    lease: WorldReplyLease | null;
    viaWorldRuntime: boolean;
    autoCreatedSession: boolean;
  };
}

export class WorldLiveController {
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly receiverToken = randomUUID().replace(/-/g, "");
  private readonly transportSupervisor: WorldTransportSupervisor;
  private worldMod: WorldImModule | null = null;
  private worldRuntimePath: string | null = null;
  private worldProtocolMajor: number | null = null;
  private worldFeatures: string[] = [];

  private online = false;
  private startedAtMs: number | null = null;
  private startedAtIso: string | null = null;
  private inboundCount = 0;
  private outboundCount = 0;
  private lastEventAt: string | null = null;

  private readonly mounted = new Map<string, MountedReceiverEntry>();
  private readonly dedupeKeys = new Set<string>();
  private readonly outbox: WorldOutboxReceipt[] = [];
  private readonly deliveries: WorldDeliveryRecord[] = [];
  private readonly activityLog: WorldActivityEntry[] = [];
  private readonly activeWatchers = new Set<() => void>();
  private readonly outputHookUnsubs = new Map<string, () => void>();
  private readonly activeInboundSessions = new Map<string, number>();
  private readonly activeTriggerBySession = new Map<string, WorldSessionTriggerOrigin>();
  private readonly activeTurnsBySession = new Map<string, ActiveSessionTurn>();
  private readonly stopCallbackSessionAliases = new Map<string, string>();
  private readonly lastObservedUsageBySession = new Map<string, ObservedNativeUsage>();
  private readonly sessionDispatchChains = new Map<string, Promise<void>>();
  private readonly inFlightAutoSessions = new Map<string, Promise<WorldBindingRecord | null>>();
  private readonly inFlightAccountSessions = new Map<string, Promise<string | null>>();
  private readonly dispatchedEventSessions = new Set<string>();
  private queuedDispatchCount = 0;
  private readonly maxConcurrentWorkers: number;
  private readonly botCredentialPresence = new Map<string, boolean>();
  private readonly botDiagnostics = new Map<string, WorldDiagnosticResult>();
  private readonly scopePlatformPermissions = new Map<
    string,
    {
      observeAll?: boolean;
      proactiveSend?: boolean;
      receiveScope?: string;
      adminPermissions?: Record<string, boolean>;
    }
  >();
  private readonly lastTransportStatusSig = new Map<string, string>();
  private readonly liveTransportSeenBots = new Set<string>();
  private readonly wechatContextTokens = new Map<string, string>();
  private readonly approvalCardMessages = new Map<string, TrackedApprovalCard[]>();
  private readonly inboundFilters = new Map<string, WorldInboundFilterFn>();
  private readonly persistedFilterKeys = new Set<string>();
  private readonly deferredScopes = new Map<string, DeferredScopeBuffer>();
  private readonly oneTimeAuthTokens = new Map<
    string,
    { platform: WorldPlatform; createdAtMs: number; expiresAtMs: number }
  >();
  private observedServerOrigin?: string;

  /**
   * Records the latest HTTP request origin observed by the server routes so
   * Agent-initiated onboarding tools (`world_onboard`) generate accurate
   * `oneTimeUrl` and web setup links on non-default ports or reverse proxies.
   */
  observeServerOrigin(origin: string): void {
    const trimmed = origin.trim().replace(/\/+$/, "");
    if (/^https?:\/\//i.test(trimmed)) {
      this.observedServerOrigin = trimmed;
    }
  }

  constructor(private readonly deps: WorldLiveControllerDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.log = deps.log ?? (() => {});
    this.maxConcurrentWorkers =
      typeof deps.maxConcurrentWorkers === "number" &&
      Number.isFinite(deps.maxConcurrentWorkers) &&
      deps.maxConcurrentWorkers >= 1
        ? Math.floor(deps.maxConcurrentWorkers)
        : 3;
    this.transportSupervisor = new WorldTransportSupervisor({
      ...(deps.credentialStorePath ? { credentialStorePath: deps.credentialStorePath } : {}),
      ...(deps.mediaStagingDir ? { mediaStagingDir: deps.mediaStagingDir } : {}),
      shouldRetainScopeMedia: (scopeKey) => this.shouldRetainScopeMedia(scopeKey),
      onInbound: async (payload) => {
        await this.handleTransportInbound(payload);
      },
      onStatusChange: (status) => {
        this.handleTransportStatusChange(status);
      },
      log: this.log,
    });
  }

  /**
   * Boots the World Live Controller: loads & negotiates `world-im` runtime v1,
   * rehydrates ALL persisted `world_accounts` and `world_bindings` from SQLite,
   * and activates any enabled live platform transports.
   */
  async start(): Promise<void> {
    await this.loadWorldRuntime();
    this.online = true;
    this.startedAtMs = this.now();
    this.startedAtIso = new Date(this.startedAtMs).toISOString();
    this.hydratePersistedInboundFilters();
    await this.syncAsync();
    this.syncOutputHooks();
    this.log(
      `[world] live controller started (protocol=${this.worldProtocolMajor ?? "fallback"}, receivers=${this.mounted.size}, outputHooks=${this.outputHookUnsubs.size}, filters=${this.persistedFilterKeys.size})`,
    );
  }

  /**
   * Re-reads persisted `world_accounts` and `world_bindings` from `WorldState`,
   * hot-reloads `world-im` receivers, AND reconciles live 5-platform transports.
   */
  async syncAsync(): Promise<void> {
    this.sync();
    await this.transportSupervisor.syncAccounts(
      this.deps.worldState.listAccounts(),
      this.deps.legacyCredentialsProvider?.(),
    );
  }

  /**
   * Re-reads persisted `world_accounts` and `world_bindings` from `WorldState` and
   * hot-reloads the live `world-im` platform receivers immediately.
   */
  sync(): void {
    // Gracefully idle all previously mounted receivers.
    for (const entry of this.mounted.values()) {
      try {
        entry.receiver?.state("idle");
      } catch {
        // Ignore teardown errors on stale receivers.
      }
    }
    this.mounted.clear();

    const bindings = this.deps.worldState.listBindings();
    const accounts = this.deps.worldState.listAccounts();

    const accountByBot = new Map<string, WorldAccountRecord>();
    for (const acc of accounts) {
      if (!acc.enabled) continue;
      accountByBot.set(`${acc.platform}:${acc.botId}`, acc);
    }

    const bindingsByBot = new Map<string, WorldBindingRecord[]>();
    for (const b of bindings) {
      if (!b.enabled) continue;
      const key = `${b.platform}:${b.botId}`;
      const list = bindingsByBot.get(key) ?? [];
      list.push(b);
      bindingsByBot.set(key, list);
    }

    const botKeys = new Set<string>([...accountByBot.keys(), ...bindingsByBot.keys()]);
    for (const key of botKeys) {
      const botBindings = bindingsByBot.get(key) ?? [];
      const account = accountByBot.get(key);
      const platform = (botBindings[0]?.platform ?? account!.platform) as WorldPlatform;
      const botId = botBindings[0]?.botId ?? account!.botId;

      const entry = this.mountBotReceiver(platform, botId, botBindings, account);
      this.mounted.set(key, entry);
    }

    this.syncOutputHooks();
  }

  /**
   * Determines whether desktop-initiated replies on a Session should be auto-broadcast to `b`.
   * Explicit `syncDesktopOutput` wins; for legacy pure-output bindings (`on === "off" && !observe && back === "send"`),
   * defaults to true. Interactive bindings (`on === "mention" | "all"`) default to false so private desktop chats
   * NEVER accidentally leak into live IM groups!
   */
  private isDesktopOutputSyncEnabled(b: WorldBindingRecord): boolean {
    if (typeof b.syncDesktopOutput === "boolean") return b.syncDesktopOutput;
    return b.on === "off" && !b.observe && b.back === "send";
  }

  /**
   * Synchronizes persistent Session channel output hooks so desktop-initiated turns
   * on any `sessionId` with `syncDesktopOutput` explicitly enabled (or pure-output
   * `on === "off" && back === "send"` bindings) are automatically mirrored outward.
   */
  syncOutputHooks(): void {
    const desiredSessions = new Set<string>();
    if (this.online) {
      for (const b of this.deps.worldState.listBindings()) {
        if (b.enabled && this.isDesktopOutputSyncEnabled(b) && b.sessionId) {
          desiredSessions.add(b.sessionId);
        }
      }
    }

    for (const [sessionId, unsub] of [...this.outputHookUnsubs.entries()]) {
      if (!desiredSessions.has(sessionId)) {
        this.outputHookUnsubs.delete(sessionId);
        try {
          unsub();
        } catch {
          // ignore
        }
      }
    }

    for (const sessionId of desiredSessions) {
      if (this.outputHookUnsubs.has(sessionId)) continue;
      const unsub = this.attachPersistentOutputHook(sessionId);
      this.outputHookUnsubs.set(sessionId, unsub);
    }
  }

  private clearDeferredScopes(): void {
    for (const buf of this.deferredScopes.values()) {
      if (buf.timer) {
        clearTimeout(buf.timer);
        buf.timer = null;
      }
    }
    this.deferredScopes.clear();
  }

  /** Cleanly disposes all session channel watchers, persistent output hooks, live `world-im` receivers, and platform transports. */
  stop(): void {
    this.online = false;
    this.clearDeferredScopes();
    for (const dispose of [...this.activeWatchers]) {
      try {
        dispose();
      } catch {
        // ignore
      }
    }
    this.activeWatchers.clear();
    for (const unsub of [...this.outputHookUnsubs.values()]) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
    this.outputHookUnsubs.clear();
    this.activeInboundSessions.clear();
    this.activeTriggerBySession.clear();
    this.activeTurnsBySession.clear();
    this.inFlightAutoSessions.clear();
    this.inFlightAccountSessions.clear();
    for (const entry of this.mounted.values()) {
      try {
        entry.receiver?.state("idle");
      } catch {
        // ignore
      }
    }
    this.mounted.clear();
    void this.transportSupervisor.stopAll();
    this.log("[world] live controller stopped");
  }

  /** Async clean teardown awaiting all live platform transport sockets/pollers to close cleanly. */
  async stopAsync(): Promise<void> {
    this.online = false;
    this.clearDeferredScopes();
    for (const dispose of [...this.activeWatchers]) {
      try {
        dispose();
      } catch {
        // ignore
      }
    }
    this.activeWatchers.clear();
    for (const unsub of [...this.outputHookUnsubs.values()]) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
    this.outputHookUnsubs.clear();
    this.activeInboundSessions.clear();
    this.activeTriggerBySession.clear();
    this.activeTurnsBySession.clear();
    this.inFlightAutoSessions.clear();
    this.inFlightAccountSessions.clear();
    for (const entry of this.mounted.values()) {
      try {
        entry.receiver?.state("idle");
      } catch {
        // ignore
      }
    }
    this.mounted.clear();
    await this.transportSupervisor.stopAll();
    this.log("[world] live controller stopped (async)");
  }

  /** Returns live runtime health, loaded `world-im` protocol/features, and traffic counters. */
  status(): WorldRuntimeStatus {
    const bindings = this.deps.worldState.listBindings();
    const accounts = this.deps.worldState.listAccounts();
    const activeReceivers: WorldRuntimeReceiverInfo[] = [...this.mounted.values()].map((m) => {
      const ts = this.transportSupervisor.getStatus(m.platform, m.botId);
      return {
        platform: m.platform,
        botId: m.botId,
        mode: m.mode,
        connection: m.connection,
        scopeCount: m.scopeCount,
        viaWorldRuntime: m.viaWorldRuntime,
        transportMode: ts.mode,
        transportState: ts.state,
        reconnectAttempts: ts.reconnectAttempts,
        ...(ts.identityLabel ? { identityLabel: ts.identityLabel } : {}),
        ...(ts.lastError ? { lastError: ts.lastError } : {}),
      };
    });
    return {
      online: this.online,
      startedAt: this.startedAtIso,
      uptimeMs: this.online && this.startedAtMs !== null ? Math.max(0, this.now() - this.startedAtMs) : 0,
      worldProtocolMajor: this.worldProtocolMajor,
      worldRuntimePath: this.worldRuntimePath,
      worldFeatures: [...this.worldFeatures],
      activeReceivers,
      bindingCount: bindings.length,
      accountCount: accounts.length,
      inboundCount: this.inboundCount,
      outboundCount: this.outboundCount,
      lastEventAt: this.lastEventAt,
      queuedDispatchCount: this.queuedDispatchCount,
      activeWorkerCount: this.listWorkerRuns({ status: "running" }).length,
      maxConcurrentWorkers: this.maxConcurrentWorkers,
    };
  }

  /** Lists delivered outbound platform receipts (newest last, optional filters). */
  getOutbox(filter: WorldOutboxFilter = {}): WorldOutboxReceipt[] {
    let items = this.outbox;
    if (filter.scopeKey) items = items.filter((r) => r.scopeKey === filter.scopeKey);
    if (filter.platform) items = items.filter((r) => r.platform === filter.platform);
    if (filter.sessionId) items = items.filter((r) => r.sessionId === filter.sessionId);
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)));
    return items.slice(-limit);
  }

  /** Lists delivery state-machine records (newest first, optional filters). */
  getDeliveries(filter: WorldDeliveryFilter = {}): WorldDeliveryRecord[] {
    let items = this.deliveries;
    if (filter.scopeKey) items = items.filter((d) => d.scopeKey === filter.scopeKey);
    if (filter.bindingName) items = items.filter((d) => d.bindingName === filter.bindingName);
    if (filter.state) items = items.filter((d) => d.state === filter.state);
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)));
    return items.slice(-limit).reverse().map((d) => ({ ...d }));
  }

  /** Returns declarative Platform Manifest (from loaded `world-im` or built-in Contract 1 fallback). */
  getManifest(platform: string): WorldPlatformManifest {
    return getPlatformManifest(platform, this.worldMod);
  }

  /** Returns plain-Chinese setup guides (preferring loaded `world-im` manifests with fallback). */
  getSetupGuides(): Record<WorldPlatform, WorldPlatformSetupGuide> {
    return getSetupGuides(this.worldMod);
  }

  /** Builds dynamic Capability Discovery matrix for a scope using loaded `world-im` manifests when available. */
  buildScopeCapabilityMatrix(
    input: Omit<BuildScopeCapabilityMatrixInput, "worldMod">,
  ): WorldScopeCapabilityItem[] {
    const scopeKey = input.binding?.scopeKey;
    const livePerms = scopeKey ? this.scopePlatformPermissions.get(scopeKey) : undefined;
    return buildScopeCapabilityMatrix({
      ...input,
      ...(input.platformPermissions ?? livePerms
        ? { platformPermissions: { ...livePerms, ...input.platformPermissions } }
        : {}),
      worldMod: this.worldMod,
    });
  }

  getScopePlatformPermissions(scopeKey: string): {
    observeAll?: boolean;
    proactiveSend?: boolean;
    receiveScope?: string;
    adminPermissions?: Record<string, boolean>;
  } | undefined {
    return this.scopePlatformPermissions.get(scopeKey);
  }

  // ---- 3-Tier Trusted Identity & Controller Management ----

  /**
   * Returns the trigger origin for the currently executing run on `sessionId`.
   * Defaults to `{ tier: "local_desktop" }` whenever the run was initiated locally from desktop/web.
   */
  getActiveTriggerOrigin(sessionId?: string): WorldSessionTriggerOrigin {
    if (sessionId) {
      const active = this.activeTriggerBySession.get(sessionId);
      if (active) return { ...active };
    }
    return { tier: "local_desktop", startedAtMs: this.now() };
  }

  /** Lists normalized trusted controller records for a bot (supports legacy `string[]` & rich objects). */
  listBotControllers(platform: WorldPlatform, botId: string): WorldTrustedControllerRecord[] {
    const accounts = this.deps.worldState
      .listAccounts()
      .filter((a) => a.platform === platform && a.botId === botId);
    const seen = new Set<string>();
    const out: WorldTrustedControllerRecord[] = [];
    for (const acc of accounts) {
      for (const rec of normalizeWorldControllers(acc.config.controllers)) {
        if (seen.has(rec.senderId)) continue;
        seen.add(rec.senderId);
        out.push(rec);
      }
    }
    return out;
  }

  /** Checks whether `senderId` is currently an authorized trusted controller for `(platform, botId)`. */
  isTrustedController(platform: WorldPlatform, botId: string, senderId?: string): boolean {
    const id = senderId?.trim();
    if (!id) return false;
    return this.listBotControllers(platform, botId).some((c) => c.senderId === id);
  }

  /** Returns the persisted local-tool security policy for untrusted group members (defaults to `"chat_only"`). */
  getMemberToolPolicy(platform?: WorldPlatform, botId?: string): WorldMemberToolPolicy {
    if (!platform || !botId) return "chat_only";
    const acc = this.deps.worldState
      .listAccounts()
      .find((a) => a.platform === platform && a.botId === botId);
    return normalizeWorldMemberToolPolicy(acc?.config?.memberToolPolicy);
  }

  /** Updates the persisted local-tool security policy for untrusted members on an account. */
  setAccountMemberToolPolicy(
    accountName: string,
    policy: WorldMemberToolPolicy,
  ): { account: WorldAccountRecord; memberToolPolicy: WorldMemberToolPolicy } {
    const account = this.deps.worldState.findAccount(accountName);
    if (!account) {
      throw new WorldControllerError(404, "world_account_not_found", `未找到机器人账号「${accountName}」。`);
    }
    const normalized = normalizeWorldMemberToolPolicy(policy);
    const updated = this.deps.worldState.upsertAccount({
      name: account.name,
      platform: account.platform,
      botId: account.botId,
      botLabel: account.botLabel,
      agentId: account.agentId,
      autoSession: account.autoSession,
      defaultOn: account.defaultOn,
      defaultBack: account.defaultBack,
      retainHistory: account.retainHistory,
      enabled: account.enabled,
      config: {
        ...account.config,
        memberToolPolicy: normalized,
      },
    });
    const labelMap: Record<WorldMemberToolPolicy, string> = {
      chat_only: "纯聊天最安全（禁止本机文件与终端）",
      workspace_readonly: "仅允许只读查资料（禁止写入与终端）",
      inherit: "跟随电脑端权限",
    };
    this.recordActivity({
      kind: "approval",
      status: normalized === "inherit" ? "warning" : "ok",
      platform: account.platform,
      chatLabel: account.botLabel,
      summary: `已更新普通群友电脑权限档位：「${labelMap[normalized]}」（${account.botLabel}）`,
    });
    return { account: updated, memberToolPolicy: normalized };
  }

  /** Returns the persisted turn progress feedback mode for a bot account (defaults to `"reaction"`). */
  getAccountTurnProgressMode(platform?: WorldPlatform, botId?: string): WorldTurnProgressMode {
    if (!platform || !botId) return "reaction";
    const matching = this.deps.worldState
      .listAccounts()
      .filter((a) => a.platform === platform && a.botId === botId);
    const acc = matching.find((a) => a.enabled) ?? matching[0];
    return normalizeWorldTurnProgressMode(acc?.turnProgressMode ?? acc?.config?.turnProgressMode);
  }

  /** Updates the persisted turn progress feedback mode (`off` | `reaction` | `live_edit`) on an account. */
  setAccountTurnProgressMode(
    accountName: string,
    mode: WorldTurnProgressMode,
  ): { account: WorldAccountRecord; turnProgressMode: WorldTurnProgressMode } {
    const account = this.deps.worldState.findAccount(accountName);
    if (!account) {
      throw new WorldControllerError(404, "world_account_not_found", `未找到机器人账号「${accountName}」。`);
    }
    const normalized = normalizeWorldTurnProgressMode(mode);
    const updated = this.deps.worldState.upsertAccount({
      name: account.name,
      platform: account.platform,
      botId: account.botId,
      botLabel: account.botLabel,
      agentId: account.agentId,
      autoSession: account.autoSession,
      defaultOn: account.defaultOn,
      defaultBack: account.defaultBack,
      retainHistory: account.retainHistory,
      enabled: account.enabled,
      config: {
        ...account.config,
        turnProgressMode: normalized,
      },
    });
    const labelMap: Record<WorldTurnProgressMode, string> = {
      off: "关闭进度提示",
      reaction: "表情进度提示（👀 → ✅）",
      live_edit: "实时进度消息 + 停止按钮（Telegram/Discord）",
    };
    this.recordActivity({
      kind: "action",
      status: "ok",
      platform: account.platform,
      chatLabel: account.botLabel,
      summary: `已更新机器人进度反馈模式：「${labelMap[normalized]}」（${account.botLabel}）`,
    });
    return { account: updated, turnProgressMode: normalized };
  }

  /** Atomically updates optional `memberToolPolicy` and/or `turnProgressMode` on an account. */
  setAccountSecuritySettings(
    accountName: string,
    patch: {
      memberToolPolicy?: WorldMemberToolPolicy;
      turnProgressMode?: WorldTurnProgressMode;
    },
  ): {
    account: WorldAccountRecord;
    memberToolPolicy: WorldMemberToolPolicy;
    turnProgressMode: WorldTurnProgressMode;
  } {
    const account = this.deps.worldState.findAccount(accountName);
    if (!account) {
      throw new WorldControllerError(404, "world_account_not_found", `未找到机器人账号「${accountName}」。`);
    }
    const nextPolicy =
      patch.memberToolPolicy !== undefined
        ? normalizeWorldMemberToolPolicy(patch.memberToolPolicy)
        : normalizeWorldMemberToolPolicy(account.config.memberToolPolicy);
    const nextProgress =
      patch.turnProgressMode !== undefined
        ? normalizeWorldTurnProgressMode(patch.turnProgressMode)
        : normalizeWorldTurnProgressMode(account.turnProgressMode ?? account.config.turnProgressMode);
    const updated = this.deps.worldState.upsertAccount({
      name: account.name,
      platform: account.platform,
      botId: account.botId,
      botLabel: account.botLabel,
      agentId: account.agentId,
      autoSession: account.autoSession,
      defaultOn: account.defaultOn,
      defaultBack: account.defaultBack,
      retainHistory: account.retainHistory,
      enabled: account.enabled,
      config: {
        ...account.config,
        memberToolPolicy: nextPolicy,
        turnProgressMode: nextProgress,
      },
    });
    this.recordActivity({
      kind: "approval",
      status: nextPolicy === "inherit" ? "warning" : "ok",
      platform: account.platform,
      chatLabel: account.botLabel,
      summary: `已更新账号安全与反馈设置（权限=${nextPolicy}，进度反馈=${nextProgress}，${account.botLabel}）`,
    });
    return {
      account: updated,
      memberToolPolicy: nextPolicy,
      turnProgressMode: nextProgress,
    };
  }

  /** Updates the persisted session granularity (`per_channel` | `per_account`) on an account. */
  setAccountSessionGranularity(
    accountName: string,
    granularity: WorldSessionGranularity,
  ): {
    account: WorldAccountRecord;
    sessionGranularity: WorldSessionGranularity;
    accountSessionId?: string;
  } {
    const account = this.deps.worldState.findAccount(accountName);
    if (!account) {
      throw new WorldControllerError(404, "world_account_not_found", `未找到机器人账号「${accountName}」。`);
    }
    const normalized = normalizeWorldSessionGranularity(granularity);
    const updated = this.deps.worldState.upsertAccount({
      name: account.name,
      platform: account.platform,
      botId: account.botId,
      botLabel: account.botLabel,
      agentId: account.agentId,
      autoSession: account.autoSession,
      defaultOn: account.defaultOn,
      defaultBack: account.defaultBack,
      retainHistory: account.retainHistory,
      enabled: account.enabled,
      config: {
        ...account.config,
        sessionGranularity: normalized,
      },
    });
    const labelMap: Record<WorldSessionGranularity, string> = {
      per_channel: "按群/频道独立建会话（默认隔离）",
      per_account: "整号共享单一对话（回复严格回原渠道）",
    };
    this.recordActivity({
      kind: "isolation",
      status: "ok",
      platform: account.platform,
      chatLabel: account.botLabel,
      ...(updated.accountSessionId ? { sessionId: updated.accountSessionId } : {}),
      summary: `已切换账号对话粒度：「${labelMap[normalized]}」（${account.botLabel}）`,
    });
    return {
      account: updated,
      sessionGranularity: normalized,
      ...(updated.accountSessionId ? { accountSessionId: updated.accountSessionId } : {}),
    };
  }

  // ---- Pluggable Pre-Dispatch Inbound Filter / Hook Extension Point ----

  /**
   * Registers a named pre-dispatch inbound filter (zero business assumptions in kernel).
   * Returns a disposer function that removes this registration.
   */
  registerInboundFilter(name: string, fn: WorldInboundFilterFn): () => void {
    const key = name.trim();
    if (!key) {
      throw new WorldControllerError(400, "invalid_filter_name", "前置过滤器名称不能为空。");
    }
    this.inboundFilters.set(key, fn);
    return () => {
      if (this.inboundFilters.get(key) === fn) {
        this.inboundFilters.delete(key);
      }
    };
  }

  /** Unregisters a named pre-dispatch inbound filter. */
  unregisterInboundFilter(name: string): boolean {
    return this.inboundFilters.delete(name.trim());
  }

  /** Lists currently registered pre-dispatch inbound filter names in execution order. */
  listInboundFilters(): string[] {
    return [...this.inboundFilters.keys()];
  }

  /**
   * Hydrates all enabled persisted `world_inbound_filters` from SQLite onto the live
   * runtime filter map without disturbing programmatic filters registered via `registerInboundFilter`.
   */
  hydratePersistedInboundFilters(): void {
    for (const key of this.persistedFilterKeys) {
      this.inboundFilters.delete(key);
    }
    this.persistedFilterKeys.clear();

    const rules = this.deps.worldState.listInboundFilters();
    for (const rule of rules) {
      if (!rule.enabled) continue;
      const internalKey = `${PERSISTED_FILTER_PREFIX}${rule.name}`;
      this.inboundFilters.set(internalKey, this.buildPersistedInboundFilterFn(rule));
      this.persistedFilterKeys.add(internalKey);
    }
  }

  /** Lists all persisted inbound filter rules from SQLite. */
  listPersistedInboundFilters(): WorldInboundFilterRule[] {
    return this.deps.worldState.listInboundFilters();
  }

  /** Persists an inbound filter rule to SQLite and immediately re-hydrates live filters. */
  upsertPersistedInboundFilter(input: UpsertWorldInboundFilterInput): WorldInboundFilterRule {
    const name = input.name.trim();
    if (!name) {
      throw new WorldControllerError(400, "invalid_filter_name", "前置过滤器名称不能为空。");
    }
    if (input.kind !== "debounce" && input.kind !== "command") {
      throw new WorldControllerError(
        400,
        "invalid_filter_kind",
        '前置过滤器类型必须为 "debounce" 或 "command"。',
      );
    }
    const config = isRecord(input.config) ? input.config : {};
    if (input.kind === "command") {
      const command = asNonEmptyString(config.command);
      if (!command) {
        throw new WorldControllerError(
          400,
          "invalid_filter_config",
          'command 类型过滤器必须在 config 中提供非空 "command"。',
        );
      }
    }
    const rule = this.deps.worldState.upsertInboundFilter({
      name,
      scopeKey: input.scopeKey.trim() || "*",
      kind: input.kind,
      config,
      enabled: input.enabled ?? true,
    });
    this.hydratePersistedInboundFilters();
    this.recordActivity({
      kind: "action",
      status: "ok",
      ...(rule.scopeKey !== "*" ? { scopeKey: rule.scopeKey } : {}),
      summary: `已更新持久化入站过滤器「${rule.name}」（${rule.kind}，范围 ${rule.scopeKey}，${rule.enabled ? "已启用" : "已停用"}）`,
    });
    return rule;
  }

  /** Deletes a persisted inbound filter rule from SQLite and immediately unmounts it. */
  deletePersistedInboundFilter(name: string): boolean {
    const trimmed = name.trim();
    if (!trimmed) return false;
    const deleted = this.deps.worldState.deleteInboundFilter(trimmed);
    this.hydratePersistedInboundFilters();
    if (deleted) {
      this.recordActivity({
        kind: "action",
        status: "ok",
        summary: `已移除持久化入站过滤器「${trimmed}」`,
      });
    }
    return deleted;
  }

  private buildPersistedInboundFilterFn(rule: WorldInboundFilterRule): WorldInboundFilterFn {
    if (rule.kind === "debounce") {
      const rawWindow = Number(rule.config.windowMs);
      const windowMs = Number.isFinite(rawWindow) && rawWindow > 0 ? Math.floor(rawWindow) : 4_000;
      const rawMaxWait = Number(rule.config.maxWaitMs);
      const maxWaitMs =
        Number.isFinite(rawMaxWait) && rawMaxWait > 0 ? Math.floor(rawMaxWait) : undefined;
      const debounceFn = createDebounceInboundFilter({
        windowMs,
        ...(maxWaitMs !== undefined ? { maxWaitMs } : {}),
      });
      return (ctx) => {
        if (!matchesFilterScope(rule.scopeKey, ctx.scopeKey)) {
          return { action: "dispatch" };
        }
        return debounceFn(ctx);
      };
    }

    return async (ctx) => {
      if (!matchesFilterScope(rule.scopeKey, ctx.scopeKey)) {
        return { action: "dispatch" };
      }
      return await this.runCommandInboundFilter(rule, ctx);
    };
  }

  private runCommandInboundFilter(
    rule: WorldInboundFilterRule,
    ctx: WorldInboundFilterContext,
  ): Promise<WorldInboundFilterDecision> {
    const command = asNonEmptyString(rule.config.command);
    if (!command) {
      return Promise.resolve({ action: "dispatch" });
    }
    const rawArgs = Array.isArray(rule.config.args) ? rule.config.args : [];
    const args = rawArgs.map((item) => String(item));
    const rawTimeout = Number(rule.config.timeoutMs);
    const timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.max(100, Math.min(MAX_COMMAND_FILTER_TIMEOUT_MS, Math.floor(rawTimeout)))
        : DEFAULT_COMMAND_FILTER_TIMEOUT_MS;
    const cwd = asNonEmptyString(rule.config.cwd);

    return new Promise<WorldInboundFilterDecision>((resolve) => {
      let settled = false;
      let timedOut = false;
      let stdout = "";
      let stderr = "";
      let timer: ReturnType<typeof setTimeout> | null = null;

      const finish = (decision: WorldInboundFilterDecision, warningDetail?: string) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (warningDetail) {
          this.recordActivity({
            kind: "skipped",
            status: "warning",
            platform: ctx.platform,
            scopeKey: ctx.scopeKey,
            chatLabel: ctx.chatLabel,
            summary: `入站命令过滤器「${rule.name}」执行异常，已安全放行`,
            detail: warningDetail.slice(0, 300),
          });
        }
        resolve(decision);
      };

      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(command, args, {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          ...(cwd ? { cwd } : {}),
        });
      } catch (err) {
        finish(
          { action: "dispatch" },
          `spawn_failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }

      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          try {
            child.kill();
          } catch {
            // ignore
          }
        }
        finish({ action: "dispatch" }, `timeout after ${timeoutMs}ms`);
      }, timeoutMs);

      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (stdout.length < MAX_COMMAND_FILTER_STDIO_BYTES) {
          stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        }
      });

      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (stderr.length < MAX_COMMAND_FILTER_STDIO_BYTES) {
          stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        }
      });

      child.stdin?.on("error", () => {
        // Ignore EPIPE when filter exits before reading stdin completely.
      });

      child.on("error", (err) => {
        finish({ action: "dispatch" }, `process_error: ${err.message}`);
      });

      child.on("close", (code, signal) => {
        if (timedOut) {
          finish({ action: "dispatch" }, `timeout after ${timeoutMs}ms`);
          return;
        }
        if (code !== 0) {
          const errSnippet = stderr.trim().slice(0, 180);
          finish(
            { action: "dispatch" },
            `exit_code=${code ?? "null"}${signal ? ` signal=${signal}` : ""}${errSnippet ? ` stderr=${errSnippet}` : ""}`,
          );
          return;
        }
        const parsed = parseCommandFilterOutput(stdout);
        if (!parsed) {
          finish({ action: "dispatch" }, "invalid_json_decision");
          return;
        }
        finish(parsed);
      });

      try {
        child.stdin?.end(JSON.stringify(ctx));
      } catch {
        // Ignore stdin write errors; process close/error handler will settle.
      }
    });
  }

  // ---- Atomic Scope Handover / Release (Pass-Through over Account Router + Worker Lifecycle) ----

  private enrichWorkerRun(record: WorldWorkerRunRecord): WorldWorkerRunView {
    const pendingCount = this.deps.worldState
      .listApprovals("pending")
      .filter((a) => a.sessionId === record.sessionId).length;
    if (pendingCount > 0) {
      return {
        ...record,
        status: "awaiting_human",
        pendingApprovalCount: pendingCount,
      };
    }
    return { ...record };
  }

  /** Lists persisted Worker runs enriched with live pending-approval status. */
  listWorkerRuns(filter?: { scopeKey?: string; status?: string }): WorldWorkerRunView[] {
    const scopeKey = filter?.scopeKey?.trim() || undefined;
    const status = filter?.status?.trim() || undefined;
    const raw = this.deps.worldState.listWorkerRuns({
      ...(scopeKey ? { scopeKey } : {}),
    });
    const enriched = raw.map((r) => this.enrichWorkerRun(r));
    if (status) {
      return enriched.filter((r) => r.status === status);
    }
    return enriched;
  }

  /** Returns one persisted Worker run enriched with live pending-approval status. */
  getWorkerRun(sessionId: string): WorldWorkerRunView | null {
    const trimmed = sessionId.trim();
    if (!trimmed) return null;
    const raw = this.deps.worldState.findWorkerRun(trimmed);
    return raw ? this.enrichWorkerRun(raw) : null;
  }

  private async createIsolatedGitWorktree(
    repoPath: string,
    rawBranch?: string,
  ): Promise<{ resolvedRepo: string; branch: string; worktreePath: string }> {
    const resolvedRepo = path.resolve(repoPath.trim());
    if (!fs.existsSync(resolvedRepo) || !fs.statSync(resolvedRepo).isDirectory()) {
      throw new WorldControllerError(
        400,
        "invalid_repo_path",
        `指定的仓库目录不存在：${resolvedRepo}`,
      );
    }
    try {
      const check = await runGitCommand(resolvedRepo, ["rev-parse", "--is-inside-work-tree"]);
      if (check.stdout.trim() !== "true") {
        throw new Error("not inside git work tree");
      }
    } catch (err) {
      throw new WorldControllerError(
        400,
        "invalid_git_repo",
        `指定目录不是有效的 Git 仓库：${resolvedRepo}（${err instanceof Error ? err.message : String(err)}）`,
      );
    }

    const branch = sanitizeGitBranchName(rawBranch);
    const worktreeBase = path.join(path.dirname(resolvedRepo), ".world-worktrees");
    fs.mkdirSync(worktreeBase, { recursive: true });
    const safeDirName = `${sanitizeSlug(path.basename(resolvedRepo))}-${sanitizeSlug(branch)}-${Date.now().toString(36).slice(-4)}-${randomUUID().slice(0, 4)}`;
    const worktreePath = path.join(worktreeBase, safeDirName);

    let branchExists = false;
    try {
      await runGitCommand(resolvedRepo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
      branchExists = true;
    } catch {
      branchExists = false;
    }

    try {
      if (branchExists) {
        await runGitCommand(resolvedRepo, ["worktree", "add", worktreePath, branch]);
      } else {
        await runGitCommand(resolvedRepo, ["worktree", "add", "-b", branch, worktreePath]);
      }
    } catch (err) {
      throw new WorldControllerError(
        500,
        "git_worktree_failed",
        `创建隔离 Git Worktree 失败（分支 ${branch}）：${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return { resolvedRepo, branch, worktreePath };
  }

  private autoBindWorkerPrScope(input: {
    owner: string;
    repo: string;
    prNumber: number;
    sessionId: string;
  }): WorldBindingRecord | null {
    const ghAccount = this.deps.worldState
      .listAccounts()
      .find((a) => a.enabled && a.platform === "github");
    if (!ghAccount) return null;

    const prScopeKey = buildGitHubScopeKey({
      botId: ghAccount.botId,
      owner: input.owner,
      repo: input.repo,
      resourceKind: "pr",
      number: input.prNumber,
    });
    const accountSessionId =
      ghAccount.accountSessionId ?? asNonEmptyString(ghAccount.config.accountSessionId);
    const existingForPr = this.deps.worldState
      .listBindings()
      .filter((b) => b.scopeKey === prScopeKey);

    const existingReusableName = existingForPr.find(
      (b) => b.sessionId === input.sessionId || (!accountSessionId || b.sessionId !== accountSessionId),
    )?.name;
    for (const b of existingForPr) {
      if (
        b.name !== existingReusableName &&
        accountSessionId &&
        b.sessionId === accountSessionId &&
        b.sessionId !== input.sessionId
      ) {
        this.deps.worldState.deleteBinding(b.name);
      }
    }

    const bindingName =
      existingReusableName ??
      sanitizeSlug(`worker-pr-${input.owner}-${input.repo}-${input.prNumber}-${input.sessionId.slice(-6)}`);
    const binding = this.deps.worldState.upsertBinding({
      name: bindingName,
      scopeKey: prScopeKey,
      sessionId: input.sessionId,
      botId: ghAccount.botId,
      platform: "github",
      chatKind: "group",
      chatLabel: `${input.owner}/${input.repo}`,
      topicLabel: `#${input.prNumber}`,
      on: "all",
      observe: false,
      back: "reply",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: ghAccount.retainHistory,
      allowProactiveTool: true,
      enabled: true,
    });
    this.deps.worldState.deleteDiscoveredScope(prScopeKey);
    this.sync();
    this.recordActivity({
      kind: "isolation",
      status: "ok",
      platform: "github",
      scopeKey: prScopeKey,
      chatLabel: `${input.owner}/${input.repo}`,
      sessionId: input.sessionId,
      summary: `已自动将新创建的 PR ${input.owner}/${input.repo}#${input.prNumber} 直通绑定至 Worker 会话（${input.sessionId}）`,
    });
    return binding;
  }

  private async startWorkerTaskAndWatch(args: {
    sessionId: string;
    scopeKey: string;
    prompt: string;
    notifyScopeKey?: string;
    branch?: string;
  }): Promise<void> {
    const { sessionId, scopeKey, prompt, notifyScopeKey, branch } = args;
    let settled = false;
    let inCompaction = false;
    let sawRunning = false;
    let lastAssistantText: string | null = null;
    const assistantTexts: string[] = [];
    let capturedError: string | null = null;
    let unsubscribe: (() => void) | null = null;
    let safetyTimer: ReturnType<typeof setTimeout> | null = null;

    const detach = () => {
      if (safetyTimer) {
        clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      if (unsubscribe) {
        const unsub = unsubscribe;
        unsubscribe = null;
        this.activeWatchers.delete(detach);
        try {
          unsub();
        } catch {
          // ignore
        }
      }
    };

    const finalize = async (failed: boolean, errorDetail?: string) => {
      if (settled) return;
      settled = true;
      detach();

      const combinedText = assistantTexts.join("\n").trim();
      const prMatch = GITHUB_PR_URL_RE.exec(combinedText);
      const prUrl = prMatch ? prMatch[0] : undefined;

      let prBound = false;
      if (prMatch) {
        try {
          const bound = this.autoBindWorkerPrScope({
            owner: prMatch[1]!,
            repo: prMatch[2]!,
            prNumber: Number(prMatch[3]),
            sessionId,
          });
          prBound = Boolean(bound);
        } catch {
          // Best-effort PR auto-binding; never crash worker completion.
        }
      }

      const pendingApprovals = this.deps.worldState
        .listApprovals("pending")
        .filter((a) => a.sessionId === sessionId);
      const status: WorldWorkerRunStatus = failed
        ? "failed"
        : pendingApprovals.length > 0
          ? "awaiting_human"
          : "completed";
      const summary = failed
        ? (errorDetail || capturedError || lastAssistantText || "Worker 任务执行失败。").slice(0, 600)
        : (lastAssistantText || "Worker 任务已完成。").slice(0, 600);

      this.deps.worldState.upsertWorkerRun({
        sessionId,
        scopeKey,
        status,
        summary,
        ...(prUrl ? { prUrl } : {}),
      });

      this.recordActivity({
        kind: "action",
        status: failed ? "error" : status === "awaiting_human" ? "warning" : "ok",
        scopeKey,
        sessionId,
        summary: failed
          ? `Worker 会话（${sessionId}）执行失败`
          : status === "awaiting_human"
            ? `Worker 会话（${sessionId}）正在等待人工确认`
            : `Worker 会话（${sessionId}）已完成任务${prUrl ? `并产出 ${prUrl}` : ""}`,
        detail: summary.slice(0, 240),
      });

      if (notifyScopeKey) {
        const header =
          status === "failed"
            ? "❌ Worker 任务执行失败"
            : status === "awaiting_human"
              ? "⚠️ Worker 任务等待人工确认"
              : "✅ Worker 任务已完成";
        const lines = [
          header,
          `会话：${sessionId}`,
          ...(branch ? [`分支：${branch}`] : []),
          ...(prUrl
            ? [`PR：${prUrl}${prBound ? "（已自动直通绑定 PR 评论）" : ""}`]
            : []),
          `摘要：${summary.slice(0, 400)}`,
        ];
        try {
          await this.sendProactiveMessage({
            scopeKey: notifyScopeKey,
            text: lines.join("\n"),
            allowUnbound: true,
          });
        } catch {
          // Best-effort milestone notification; never throw.
        }
      }
    };

    const channel = this.deps.channels.get(sessionId);
    unsubscribe = channel.subscribe((evt: ChannelEvent) => {
      if (settled) return;
      let data: unknown;
      try {
        data = JSON.parse(evt.data);
      } catch {
        return;
      }

      if (evt.event === "server_event") {
        const ev = data as { type?: string; state?: string; message?: string; error?: string };
        if (ev.type === "error") {
          capturedError = asNonEmptyString(ev.message) ?? asNonEmptyString(ev.error) ?? "task_error";
          void finalize(true, capturedError);
          return;
        }
        if (ev.type === "task_state" && typeof ev.state === "string") {
          if (ev.state === "running") {
            sawRunning = true;
          } else if (ev.state === "error" || ev.state === "failed") {
            capturedError = asNonEmptyString(ev.message) ?? asNonEmptyString(ev.error) ?? "task_failed";
            void finalize(true, capturedError);
          } else if (ev.state === "idle" && (sawRunning || lastAssistantText !== null || capturedError !== null)) {
            void finalize(capturedError !== null, capturedError ?? undefined);
          }
        }
        return;
      }

      const msg = data as AmspRecord;
      if (msg.origin !== undefined && msg.origin.length > 0) return;
      const payload = msg.payload as { type?: string; role?: string; text?: string; message?: string };
      if (msg.type === "event_msg") {
        if (payload.type === "compaction_begin") inCompaction = true;
        else if (payload.type === "compaction_end") inCompaction = false;
        else if (payload.type === "error") {
          capturedError = asNonEmptyString(payload.message) ?? asNonEmptyString(payload.text) ?? "event_error";
        }
        return;
      }
      if (msg.type !== "model_msg" || inCompaction) return;
      if (payload.type === "text" && payload.role === "assistant" && typeof payload.text === "string") {
        const body = toFallbackMarkdown(payload.text).trim();
        if (!body) return;
        lastAssistantText = body;
        assistantTexts.push(body);
      }
    });

    this.activeWatchers.add(detach);
    safetyTimer = setTimeout(() => {
      detach();
    }, WATCHER_SAFETY_TTL_MS);

    try {
      await this.deps.runner.startTask(sessionId, [userText(prompt)], { queueIfBusy: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await finalize(true, msg);
      throw err;
    }
  }

  /**
   * Thin atomic composition for Router -> Worker Pass-Through:
   * - `handover`: resolves or creates an isolated Worker Session (optionally inside its own
   *   isolated Git Worktree), upserts an enabled exact binding for `scopeKey`, persists a
   *   `world_worker_runs` record, and when `prompt` is supplied immediately dispatches the task
   *   and watches for completion / PR creation / milestone callback notification.
   * - `release`: removes exact binding(s) for `scopeKey`, marks worker run completed, and when
   *   `cleanupWorktree === true` best-effort removes the isolated Git Worktree.
   */
  async handoverScope(args: WorldHandoverScopeArgs): Promise<WorldHandoverScopeResult> {
    const scopeKey = args.scopeKey.trim();
    if (!scopeKey) {
      throw new WorldControllerError(400, "invalid_scope_key", "scopeKey 不能为空。");
    }
    const firstSeg = scopeKey.split("/")[0];
    if (!isWorldPlatform(firstSeg)) {
      throw new WorldControllerError(
        400,
        "invalid_scope_key",
        `无效的 scopeKey 平台前缀：「${firstSeg ?? ""}」。`,
      );
    }
    const parsed = parseScopeKey(scopeKey, firstSeg);
    const action: "handover" | "release" =
      args.action === "release" || args.release === true ? "release" : "handover";
    const allBindings = this.deps.worldState.listBindings();
    const scopeBindings = allBindings.filter((b) => b.scopeKey === scopeKey);
    const account = this.deps.worldState
      .listAccounts()
      .find((a) => a.platform === parsed.platform && a.botId === parsed.botId);
    const accountGranularity = account
      ? normalizeWorldSessionGranularity(account.sessionGranularity ?? account.config.sessionGranularity)
      : "per_channel";
    const accountSessionId =
      account?.accountSessionId ?? asNonEmptyString(account?.config.accountSessionId);

    if (action === "release") {
      const removedBindings: string[] = [];
      const removedSessionIds = new Set<string>();
      for (const b of scopeBindings) {
        const deleted = this.deps.worldState.deleteBinding(b.name);
        if (deleted) {
          removedBindings.push(deleted.name);
          if (deleted.sessionId) removedSessionIds.add(deleted.sessionId);
        }
      }

      const workerBySession = new Map<string, WorldWorkerRunRecord>();
      if (args.sessionId?.trim()) {
        const found = this.deps.worldState.findWorkerRun(args.sessionId.trim());
        if (found) workerBySession.set(found.sessionId, found);
      } else {
        for (const w of this.deps.worldState.listWorkerRuns({ scopeKey })) {
          workerBySession.set(w.sessionId, w);
        }
        for (const sid of removedSessionIds) {
          const found = this.deps.worldState.findWorkerRun(sid);
          if (found) workerBySession.set(found.sessionId, found);
        }
      }
      const targetWorkers = [...workerBySession.values()];

      let cleanedWorktree = false;
      for (const worker of targetWorkers) {
        if (worker.status !== "completed") {
          this.deps.worldState.upsertWorkerRun({
            sessionId: worker.sessionId,
            scopeKey: worker.scopeKey,
            status: "completed",
            ...(worker.summary ? {} : { summary: "已释放 Worker 直通绑定。" }),
          });
        }
        if (args.cleanupWorktree === true && worker.worktreePath && worker.repoPath) {
          try {
            if (fs.existsSync(worker.worktreePath)) {
              await runGitCommand(worker.repoPath, ["worktree", "remove", "--force", worker.worktreePath]);
              cleanedWorktree = true;
            }
          } catch {
            // Best-effort cleanup; never fail release.
          }
        }
      }

      this.sync();
      const summary =
        removedBindings.length > 0
          ? `已解除「${scopeKey}」的精确直通绑定（共移除 ${removedBindings.length} 条），后续事件将自动回落至账号默认会话。`
          : `「${scopeKey}」当前无精确绑定，事件将按账号默认规则路由。`;
      this.recordActivity({
        kind: "isolation",
        status: "ok",
        platform: parsed.platform,
        scopeKey,
        ...(accountSessionId ? { sessionId: accountSessionId } : {}),
        summary,
      });
      return {
        ok: true,
        action: "release",
        scopeKey,
        removedBindings,
        ...(removedBindings[0] ? { removedBindingName: removedBindings[0] } : {}),
        ...(accountSessionId ? { fallbackSessionId: accountSessionId } : {}),
        ...(args.cleanupWorktree ? { cleanedWorktree } : {}),
        isPassThrough: false,
        summary,
      };
    }

    const runningWorkers = this.listWorkerRuns({ status: "running" });
    const existingScopeRunning = this.listWorkerRuns({ scopeKey, status: "running" })[0];
    if (existingScopeRunning && !args.forceNew) {
      const existingBinding = scopeBindings.find(
        (b) => b.enabled && b.sessionId === existingScopeRunning.sessionId,
      );
      const summary = `「${scopeKey}」已有运行中的后台 Worker（${existingScopeRunning.sessionId}${existingScopeRunning.branch ? `，分支 ${existingScopeRunning.branch}` : ""}），已直接复用现有 Worker，未重复创建工作树。`;
      this.recordActivity({
        kind: "isolation",
        status: "info",
        platform: parsed.platform,
        scopeKey,
        sessionId: existingScopeRunning.sessionId,
        summary,
      });
      return {
        ok: true,
        action: "handover",
        reusedExisting: true,
        code: "worker_already_running",
        scopeKey,
        sessionId: existingScopeRunning.sessionId,
        ...(existingBinding ? { binding: existingBinding } : {}),
        ...(existingScopeRunning.worktreePath ? { worktreePath: existingScopeRunning.worktreePath } : {}),
        ...(existingScopeRunning.branch ? { branch: existingScopeRunning.branch } : {}),
        worker: existingScopeRunning,
        isPassThrough: true,
        activeWorkerCount: runningWorkers.length,
        maxConcurrentWorkers: this.maxConcurrentWorkers,
        summary,
      };
    }

    const trimmedPrompt = args.prompt?.trim();
    const isSpawningNewWorker =
      !args.sessionId?.trim() || Boolean(args.repoPath?.trim()) || Boolean(trimmedPrompt);
    if (isSpawningNewWorker && runningWorkers.length >= this.maxConcurrentWorkers) {
      const summary = `当前运行中的后台 Worker 已达并发上限（${runningWorkers.length}/${this.maxConcurrentWorkers}），请等待现有任务完成或释放后再派发。`;
      this.recordActivity({
        kind: "isolation",
        status: "warning",
        platform: parsed.platform,
        scopeKey,
        summary,
      });
      return {
        ok: false,
        action: "handover",
        code: "worker_concurrency_limit",
        scopeKey,
        activeWorkerCount: runningWorkers.length,
        maxConcurrentWorkers: this.maxConcurrentWorkers,
        activeWorkers: runningWorkers,
        isPassThrough: false,
        summary,
      };
    }

    const existingAnchor =
      scopeBindings.find((b) => b.enabled && (!accountSessionId || b.sessionId !== accountSessionId)) ??
      scopeBindings.find((b) => b.enabled) ??
      scopeBindings[0];
    const discovered = this.deps.worldState
      .listDiscoveredScopes()
      .find((d) => d.scopeKey === scopeKey);
    const previousSessionId = existingAnchor?.sessionId ?? accountSessionId;

    const chatLabel =
      args.chatLabel?.trim() ||
      existingAnchor?.chatLabel ||
      discovered?.chatLabel ||
      (parsed.platform === "github"
        ? parsed.chatId
        : `${PLATFORM_LABELS[parsed.platform]} ${parsed.chatKind === "private" ? "私聊" : "群聊"} ${parsed.chatId}`);
    const topicLabel =
      args.topicLabel?.trim() ||
      existingAnchor?.topicLabel ||
      discovered?.topicLabel ||
      (parsed.threadId
        ? parsed.platform === "github"
          ? `#${parsed.threadId}`
          : parsed.threadId
        : undefined);

    let resolvedRepo: string | undefined;
    let worktreePath: string | undefined;
    let branch: string | undefined;
    if (args.repoPath?.trim()) {
      const wt = await this.createIsolatedGitWorktree(args.repoPath.trim(), args.branch);
      resolvedRepo = wt.resolvedRepo;
      worktreePath = wt.worktreePath;
      branch = wt.branch;
    }

    let targetSessionId = args.sessionId?.trim();
    if (!targetSessionId) {
      if (!this.deps.createSession) {
        throw new WorldControllerError(
          500,
          "create_session_unavailable",
          "当前运行时未提供 createSession 能力，请显式传入 sessionId。",
        );
      }
      const defaults = await this.deps.resolveDefaultProjectAgent?.(account?.agentId);
      const projectId = defaults?.projectId ?? "default_project";
      const agentId = account?.agentId || defaults?.agentId || "default_agent";
      const title =
        args.title?.trim() ||
        `${PLATFORM_LABELS[parsed.platform]} Worker · ${chatLabel}${topicLabel ? ` / ${topicLabel}` : ""}`;
      const effectiveWorkspace = worktreePath ?? defaults?.workspace;
      const created = await this.deps.createSession({
        projectId,
        agentId,
        ...(defaults?.provider && defaults?.modelId
          ? { provider: defaults.provider, modelId: defaults.modelId }
          : {}),
        ...(effectiveWorkspace ? { workspace: effectiveWorkspace } : {}),
        title,
      });
      if (this.deps.sessions?.updateTitle) {
        try {
          this.deps.sessions.updateTitle(created.sessionId, title);
        } catch {
          // non-blocking
        }
      }
      targetSessionId = created.sessionId;
    }

    // Remove any existing Router/auto bindings on this exact scope pointing to another session
    // (such as accountSessionId) so subsequent events route strictly to the Worker with zero Router noise.
    const existingReusableName = scopeBindings.find(
      (b) => b.sessionId === targetSessionId || (!accountSessionId || b.sessionId !== accountSessionId),
    )?.name;
    for (const b of scopeBindings) {
      if (b.name !== existingReusableName && accountSessionId && b.sessionId === accountSessionId && b.sessionId !== targetSessionId) {
        this.deps.worldState.deleteBinding(b.name);
      }
    }

    const bindingName =
      existingReusableName ??
      sanitizeSlug(`handover-${parsed.platform}-${sha256Hex(scopeKey).slice(0, 8)}-${targetSessionId.slice(-6)}`);
    const retainHistory =
      args.retainHistory ?? existingAnchor?.retainHistory ?? account?.retainHistory ?? false;
    const binding = this.deps.worldState.upsertBinding({
      name: bindingName,
      scopeKey,
      sessionId: targetSessionId,
      botId: parsed.botId,
      platform: parsed.platform,
      chatKind: existingAnchor?.chatKind ?? discovered?.chatKind ?? parsed.chatKind,
      chatLabel,
      ...(topicLabel ? { topicLabel } : {}),
      on: args.on ?? existingAnchor?.on ?? account?.defaultOn ?? "all",
      observe: existingAnchor?.observe ?? false,
      back: args.back ?? existingAnchor?.back ?? account?.defaultBack ?? "reply",
      emit: existingAnchor?.emit ?? "final",
      split: existingAnchor?.split ?? false,
      markdown: existingAnchor?.markdown ?? true,
      retainHistory,
      allowProactiveTool: true,
      enabled: true,
    });

    this.deps.worldState.deleteDiscoveredScope(scopeKey);
    if (args.retainHistory !== undefined) {
      this.deps.messagingHistory.setPolicy(scopeKey, { retain: retainHistory });
    }
    this.sync();

    const notifyScopeKey = args.notifyScopeKey?.trim() || undefined;
    const parentSessionId = args.parentSessionId?.trim() || previousSessionId || undefined;
    const workerRun = this.deps.worldState.upsertWorkerRun({
      sessionId: targetSessionId,
      scopeKey,
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(notifyScopeKey ? { notifyScopeKey } : {}),
      ...(resolvedRepo ? { repoPath: resolvedRepo } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      ...(branch ? { branch } : {}),
      ...(trimmedPrompt ? { promptPreview: trimmedPrompt.slice(0, 240) } : {}),
      status: trimmedPrompt ? "running" : "completed",
    });

    let dispatched = false;
    if (trimmedPrompt) {
      await this.startWorkerTaskAndWatch({
        sessionId: targetSessionId,
        scopeKey,
        prompt: trimmedPrompt,
        ...(notifyScopeKey ? { notifyScopeKey } : {}),
        ...(branch ? { branch } : {}),
      });
      dispatched = true;
    }

    const latestWorker = this.getWorkerRun(targetSessionId) ?? workerRun;
    const isPassThrough = Boolean(
      account &&
        accountGranularity === "per_account" &&
        accountSessionId &&
        targetSessionId !== accountSessionId,
    );
    const enrichedBinding: WorldBindingRecord = isPassThrough
      ? { ...binding, isPassThrough: true }
      : binding;
    const summary = isPassThrough
      ? `已将「${chatLabel}${topicLabel ? ` / ${topicLabel}` : ""}」精确直通移交至隔离 Worker 会话（${targetSessionId}）${branch ? `（分支 ${branch}）` : ""}${dispatched ? "，并已立即派发执行任务" : ""}，后续事件将跳过账号级 Router 直接送达该会话。`
      : `已将「${chatLabel}${topicLabel ? ` / ${topicLabel}` : ""}」绑定至目标会话（${targetSessionId}）${branch ? `（分支 ${branch}）` : ""}${dispatched ? "，并已立即派发执行任务" : ""}。`;

    this.recordActivity({
      kind: "isolation",
      status: "ok",
      platform: parsed.platform,
      scopeKey,
      chatLabel,
      sessionId: targetSessionId,
      summary,
    });

    return {
      ok: true,
      action: "handover",
      scopeKey,
      sessionId: targetSessionId,
      binding: enrichedBinding,
      ...(previousSessionId ? { previousSessionId } : {}),
      worker: latestWorker,
      ...(worktreePath ? { worktreePath } : {}),
      ...(branch ? { branch } : {}),
      dispatched,
      isPassThrough,
      activeWorkerCount: this.listWorkerRuns({ status: "running" }).length,
      maxConcurrentWorkers: this.maxConcurrentWorkers,
      summary,
    };
  }

  // ---- One-Time Local Secure Auth Submit Links (ZERO secrets stored in token map) ----

  private purgeExpiredOneTimeAuthTokens(): void {
    const nowMs = this.now();
    for (const [code, entry] of this.oneTimeAuthTokens.entries()) {
      if (nowMs >= entry.expiresAtMs) {
        this.oneTimeAuthTokens.delete(code);
      }
    }
  }

  /**
   * Issues a short-lived (5-minute TTL) one-time local secure auth submit URL for `platform`.
   * Zero secrets are stored in memory or returned in the descriptor.
   */
  createOneTimeAuthSubmit(
    platform: WorldPlatform,
    opts?: { serverUrl?: string },
  ): WorldOneTimeAuthSubmit {
    if (!isWorldPlatform(platform)) {
      throw new WorldControllerError(
        400,
        "invalid_platform",
        "platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。",
      );
    }
    this.purgeExpiredOneTimeAuthTokens();
    const code = randomBytes(24).toString("base64url");
    const createdAtMs = this.now();
    const expiresAtMs = createdAtMs + ONETIME_AUTH_TTL_MS;
    this.oneTimeAuthTokens.set(code, { platform, createdAtMs, expiresAtMs });
    const base = (
      opts?.serverUrl?.trim() ||
      this.observedServerOrigin ||
      "http://127.0.0.1:4096"
    ).replace(/\/+$/, "");
    return {
      code,
      platform,
      platformLabel: PLATFORM_LABELS[platform],
      url: `${base}/api/world/auth/onetime/${code}`,
      expiresAt: new Date(expiresAtMs).toISOString(),
      securityNotice:
        "一次性本机安全提交链接（5 分钟内有效，提交一次后立即失效）。凭证将直接写入本机保险库，绝不经过聊天记录或大模型上下文。",
    };
  }

  /** Validates an active one-time auth code without consuming it. */
  peekOneTimeAuthToken(
    code: string,
  ): { platform: WorldPlatform; createdAtMs: number; expiresAtMs: number } | null {
    this.purgeExpiredOneTimeAuthTokens();
    const trimmed = code.trim();
    if (!trimmed) return null;
    const entry = this.oneTimeAuthTokens.get(trimmed);
    if (!entry) return null;
    if (this.now() >= entry.expiresAtMs) {
      this.oneTimeAuthTokens.delete(trimmed);
      return null;
    }
    return entry;
  }

  /** Atomically validates and immediately deletes a one-time auth code so it cannot be reused. */
  consumeOneTimeAuthToken(
    code: string,
  ): { platform: WorldPlatform; createdAtMs: number; expiresAtMs: number } | null {
    this.purgeExpiredOneTimeAuthTokens();
    const trimmed = code.trim();
    if (!trimmed) return null;
    const entry = this.oneTimeAuthTokens.get(trimmed);
    if (!entry) return null;
    this.oneTimeAuthTokens.delete(trimmed);
    if (this.now() >= entry.expiresAtMs) {
      return null;
    }
    return entry;
  }

  // ---- CLI-First Unified `world auth` & First-Message Owner Claim ----

  /** Returns sanitized auth summaries for all configured accounts, pending owner claims, and platform matrix (ZERO secrets). */
  getAuthStatus(): WorldAuthStatusResponse {
    const accounts: WorldAuthAccountSummary[] = this.deps.worldState.listAccounts().map((acc) => {
      const ts = this.getTransportStatus(acc.platform, acc.botId);
      const controllers = this.listBotControllers(acc.platform, acc.botId);
      const sessionGranularity =
        acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity);
      return {
        name: acc.name,
        platform: acc.platform,
        platformLabel: PLATFORM_LABELS[acc.platform],
        botId: acc.botId,
        botLabel: acc.botLabel,
        enabled: acc.enabled,
        hasCredentials: this.hasBotCredentials(acc.platform, acc.botId),
        connected: ts.state === "connected",
        transportState: ts.state,
        ...(ts.identityLabel ? { identityLabel: ts.identityLabel } : {}),
        controllerCount: controllers.length,
        sessionGranularity,
      };
    });

    const pendingOwners = this.listPendingOwnerClaims();
    const platforms: WorldAuthPlatformSummary[] = WORLD_AUTH_PLATFORMS.map((platform) => {
      const matching = accounts.filter((a) => a.platform === platform);
      return {
        platform,
        platformLabel: PLATFORM_LABELS[platform],
        kind: getWorldAuthChallengeKind(platform),
        qrSupported: platform === "qq" || platform === "wechat",
        accountCount: matching.length,
        connectedCount: matching.filter((a) => a.connected).length,
      };
    });

    return { accounts, pendingOwners, platforms };
  }

  /** Initiates a CLI-first auth guide / challenge for `platform` (ZERO secrets). */
  startAuthFlow(
    platform: WorldPlatform,
    opts?: { serverUrl?: string },
  ): WorldStartAuthFlowResult {
    const effectiveOpts =
      opts?.serverUrl?.trim()
        ? opts
        : this.observedServerOrigin
          ? { ...opts, serverUrl: this.observedServerOrigin }
          : opts;
    const baseChallenge = buildWorldAuthChallenge(platform, effectiveOpts);
    const oneTime = this.createOneTimeAuthSubmit(platform, effectiveOpts);
    const challenge: WorldAuthChallenge = {
      ...baseChallenge,
      oneTimeUrl: oneTime.url,
    };
    const existingAccounts = this.getAuthStatus().accounts.filter((a) => a.platform === platform);
    return {
      ...challenge,
      challenge,
      existingAccounts,
    };
  }

  /**
   * Lists observed real speakers on accounts that currently have 0 trusted controllers,
   * preferring private chats first so a newly connected bot offers one-click owner claim
   * without manually copying OpenID/UserID.
   */
  listPendingOwnerClaims(): WorldPendingOwnerClaim[] {
    const accounts = this.deps.worldState.listAccounts();
    const discoveredByScope = new Map(
      this.deps.worldState.listDiscoveredScopes().map((d) => [d.scopeKey, d]),
    );
    const out: WorldPendingOwnerClaim[] = [];
    const seenKeys = new Set<string>();

    for (const acc of accounts) {
      if (normalizeWorldControllers(acc.config.controllers).length > 0) continue;
      if (this.listBotControllers(acc.platform, acc.botId).length > 0) continue;

      const speakers = this.deps.worldState.listRecentSpeakers({
        platform: acc.platform,
        botId: acc.botId,
      });

      for (const sp of speakers) {
        const sid = sp.senderId.trim();
        if (!sid || sid.startsWith("bot:") || sid === "system") continue;
        const dedupeKey = `${acc.platform}:${acc.botId}:${sid}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);

        const discovered = discoveredByScope.get(sp.scopeKey);
        const parsed = parseScopeKey(sp.scopeKey, acc.platform, acc.botId);
        const chatKind: WorldChatKind = discovered?.chatKind ?? parsed.chatKind;
        out.push({
          platform: acc.platform,
          platformLabel: PLATFORM_LABELS[acc.platform],
          botId: acc.botId,
          accountName: acc.name,
          botLabel: acc.botLabel,
          senderId: sid,
          ...(sp.senderLabel ? { senderLabel: sp.senderLabel } : {}),
          scopeKey: sp.scopeKey,
          chatKind,
          chatLabel: sp.chatLabel || discovered?.chatLabel || (chatKind === "private" ? "私聊" : "群聊"),
          ...(discovered?.firstMessagePreview
            ? { firstMessagePreview: discovered.firstMessagePreview }
            : {}),
          messageCount: sp.messageCount,
          lastSeenAt: sp.lastSeenAt,
        });
      }
    }

    return out.sort((a, b) => {
      if (a.chatKind !== b.chatKind) {
        return a.chatKind === "private" ? -1 : 1;
      }
      return b.lastSeenAt.localeCompare(a.lastSeenAt);
    });
  }

  /**
   * Claims first-message owner identity on an account:
   * 1. Grants `senderId` as `trusted_controller` on the matching account;
   * 2. Unless `bindPrivateChat === false`, finds or creates a private chat session + enabled
   *    binding for that owner's private scope so they can immediately chat from IM.
   */
  async claimFirstOwner(input: WorldClaimFirstOwnerInput): Promise<WorldClaimFirstOwnerResult> {
    const senderId = input.senderId.trim();
    if (!senderId) {
      throw new WorldControllerError(400, "invalid_sender_id", "senderId 不能为空。");
    }
    const matchingAccounts = this.deps.worldState
      .listAccounts()
      .filter((a) => a.platform === input.platform && a.botId === input.botId);
    const account = matchingAccounts.find((a) => a.enabled) ?? matchingAccounts[0];
    if (!account) {
      throw new WorldControllerError(
        404,
        "world_account_not_found",
        `未找到 ${PLATFORM_LABELS[input.platform]} 机器人账号（botId=${input.botId}）。`,
      );
    }

    const recentSpeaker = this.deps.worldState
      .listRecentSpeakers({ platform: account.platform, botId: account.botId })
      .find((sp) => sp.senderId === senderId);
    const label = input.label?.trim() || recentSpeaker?.senderLabel;
    const sourceScopeKey = recentSpeaker?.scopeKey;
    const sourceChatLabel = recentSpeaker?.chatLabel;

    const granted = this.grantAccountController(account.name, {
      senderId,
      ...(label ? { label } : {}),
      ...(sourceScopeKey ? { sourceScopeKey } : {}),
      ...(sourceChatLabel ? { sourceChatLabel } : {}),
    });
    const controller =
      granted.controllers.find((c) => c.senderId === senderId) ??
      granted.controllers[granted.controllers.length - 1]!;

    let binding: WorldBindingRecord | undefined;
    let sessionId: string | undefined;

    if (input.bindPrivateChat !== false) {
      const parsedSource = sourceScopeKey
        ? parseScopeKey(sourceScopeKey, account.platform, account.botId)
        : null;
      const privateScopeKey =
        parsedSource && parsedSource.chatKind === "private"
          ? sourceScopeKey!
          : `${account.platform}/${account.botId}/private/${senderId}`;

      const existingPrivate = this.deps.worldState
        .listBindings()
        .find((b) => b.enabled && b.scopeKey === privateScopeKey);

      if (existingPrivate) {
        binding = existingPrivate;
        sessionId = existingPrivate.sessionId;
      } else {
        const chatLabel = label
          ? `${label}（主人私聊）`
          : `${PLATFORM_LABELS[account.platform]} 主人私聊`;
        if (this.deps.createSession) {
          const defaults = await this.deps.resolveDefaultProjectAgent?.(account.agentId);
          const created = await this.deps.createSession({
            projectId: defaults?.projectId ?? "default_project",
            agentId: account.agentId || defaults?.agentId || "default_agent",
            ...(defaults?.provider && defaults?.modelId
              ? { provider: defaults.provider, modelId: defaults.modelId }
              : {}),
            ...(defaults?.workspace ? { workspace: defaults.workspace } : {}),
            title: `${PLATFORM_LABELS[account.platform]} · ${chatLabel}`,
          });
          sessionId = created.sessionId;
        } else {
          sessionId = `sess_owner_${sanitizeSlug(`${account.platform}-${account.botId}`)}`;
        }

        const bindingName = sanitizeSlug(
          `owner-${account.platform}-${account.botId.slice(-8)}-${sha256Hex(privateScopeKey).slice(0, 6)}`,
        );
        binding = this.deps.worldState.upsertBinding({
          name: bindingName,
          scopeKey: privateScopeKey,
          sessionId,
          botId: account.botId,
          platform: account.platform,
          chatKind: "private",
          chatLabel,
          on: "all",
          observe: false,
          back: "reply",
          emit: "final",
          split: false,
          markdown: true,
          retainHistory: account.retainHistory,
          allowProactiveTool: true,
          enabled: true,
        });
        this.deps.worldState.deleteDiscoveredScope(privateScopeKey);
        this.sync();
      }
    }

    const displayName = label ? `${label} (${senderId})` : senderId;
    const summary = binding
      ? `已将「${displayName}」设为「${account.botLabel}」的可信主人，并自动绑定私聊会话（${sessionId}），现在可直接从手机私聊指挥 Penguin。`
      : `已将「${displayName}」设为「${account.botLabel}」的可信主人。`;

    return {
      ok: true,
      accountName: account.name,
      controller,
      ...(binding ? { binding } : {}),
      ...(sessionId ? { sessionId } : {}),
      summary,
    };
  }

  /** Records a sanitized audit log entry whenever the World HostToolGuard blocks an untrusted tool call. */
  recordToolGuardBlock(input: {
    platform?: WorldPlatform;
    scopeKey?: string;
    chatLabel?: string;
    sessionId?: string;
    toolName: string;
    policy: WorldMemberToolPolicy;
    senderLabel?: string;
    senderId?: string;
  }): void {
    const who = input.senderLabel || input.senderId || "未授权群成员";
    this.recordActivity({
      kind: "approval",
      status: "warning",
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.scopeKey ? { scopeKey: input.scopeKey } : {}),
      ...(input.chatLabel ? { chatLabel: input.chatLabel } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      summary: `安全沙箱拦截普通群友调用本机工具「${input.toolName}」（${who}）`,
      detail: `当前群友安全档位为 ${input.policy}，已阻止执行以防提示词注入。`,
    });
  }

  /**
   * Lists recently observed real human speakers for `(platform, botId)`, merging persisted
   * `world_recent_speakers` rows with any inbound speakers already retained in `messaging_history`.
   */
  listBotRecentSpeakers(platform: WorldPlatform, botId: string): WorldRecentSpeakerRecord[] {
    const trustedIds = new Set(this.listBotControllers(platform, botId).map((c) => c.senderId));
    const merged = new Map<string, WorldRecentSpeakerRecord>();

    for (const sp of this.deps.worldState.listRecentSpeakers({ platform, botId })) {
      merged.set(sp.senderId, { ...sp, isTrusted: trustedIds.has(sp.senderId) });
    }

    // Also harvest real inbound speakers already stored in local history for this bot's scopes
    const scopeBindings = this.deps.worldState
      .listBindings()
      .filter((b) => b.platform === platform && b.botId === botId);
    const seenScopes = new Set<string>();
    for (const b of scopeBindings) {
      if (seenScopes.has(b.scopeKey)) continue;
      seenScopes.add(b.scopeKey);
      const hist = this.deps.messagingHistory.query(b.scopeKey, { limit: 50 });
      for (const msg of hist.messages) {
        if (msg.direction !== "inbound") continue;
        const sid = msg.senderId?.trim();
        if (!sid || sid.startsWith("bot:") || sid === "system") continue;
        const seenIso = new Date(msg.createdAtMs).toISOString();
        const existing = merged.get(sid);
        if (!existing) {
          merged.set(sid, {
            platform,
            botId,
            senderId: sid,
            ...(msg.senderLabel?.trim() ? { senderLabel: msg.senderLabel.trim() } : {}),
            scopeKey: b.scopeKey,
            chatLabel: b.chatLabel,
            messageCount: 1,
            lastSeenAt: seenIso,
            isTrusted: trustedIds.has(sid),
          });
        } else {
          if (!existing.senderLabel && msg.senderLabel?.trim()) {
            existing.senderLabel = msg.senderLabel.trim();
          }
          if (seenIso > existing.lastSeenAt) {
            existing.lastSeenAt = seenIso;
            existing.scopeKey = b.scopeKey;
            existing.chatLabel = b.chatLabel;
          }
        }
      }
    }

    return [...merged.values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt)).slice(0, 30);
  }

  /** Persists a trusted controller onto a World account (immediate effect, survives restart). */
  grantAccountController(
    accountName: string,
    input: {
      senderId: string;
      label?: string;
      sourceScopeKey?: string;
      sourceChatLabel?: string;
    },
  ): { account: WorldAccountRecord; controllers: WorldTrustedControllerRecord[] } {
    const account = this.deps.worldState.findAccount(accountName);
    if (!account) {
      throw new WorldControllerError(404, "world_account_not_found", `未找到机器人账号「${accountName}」。`);
    }
    const senderId = input.senderId.trim();
    if (!senderId) {
      throw new WorldControllerError(400, "invalid_sender_id", "请提供有效的用户 ID（senderId）。");
    }
    const existing = normalizeWorldControllers(account.config.controllers);
    const nowIso = new Date(this.now()).toISOString();
    const label = input.label?.trim() || existing.find((c) => c.senderId === senderId)?.label;
    const sourceScopeKey =
      input.sourceScopeKey?.trim() ||
      existing.find((c) => c.senderId === senderId)?.sourceScopeKey;
    const sourceChatLabel =
      input.sourceChatLabel?.trim() ||
      existing.find((c) => c.senderId === senderId)?.sourceChatLabel;

    const nextRecord: WorldTrustedControllerRecord = {
      senderId,
      ...(label ? { label } : {}),
      ...(sourceScopeKey ? { sourceScopeKey } : {}),
      ...(sourceChatLabel ? { sourceChatLabel } : {}),
      grantedAt: existing.find((c) => c.senderId === senderId)?.grantedAt || nowIso,
    };
    const nextControllers = [
      ...existing.filter((c) => c.senderId !== senderId),
      nextRecord,
    ];

    const updated = this.deps.worldState.upsertAccount({
      name: account.name,
      platform: account.platform,
      botId: account.botId,
      botLabel: account.botLabel,
      agentId: account.agentId,
      autoSession: account.autoSession,
      defaultOn: account.defaultOn,
      defaultBack: account.defaultBack,
      retainHistory: account.retainHistory,
      enabled: account.enabled,
      config: {
        ...account.config,
        controllers: nextControllers,
      },
    });

    const displayName = label ? `${label} (${senderId.slice(0, 12)})` : senderId.slice(0, 16);
    this.recordActivity({
      kind: "approval",
      status: "ok",
      platform: account.platform,
      chatLabel: account.botLabel,
      summary: `已授予「${displayName}」可信主人权限（${account.botLabel}）`,
      detail: "该账号现在可在群内 /new 重开对话、调整单群安全规则，并在私聊中 /confirm 确认审批。",
    });
    return { account: updated, controllers: nextControllers };
  }

  /** Immediately revokes a trusted controller from a World account (immediate effect, survives restart). */
  revokeAccountController(
    accountName: string,
    senderId: string,
  ): {
    account: WorldAccountRecord;
    controllers: WorldTrustedControllerRecord[];
    removed: boolean;
  } {
    const account = this.deps.worldState.findAccount(accountName);
    if (!account) {
      throw new WorldControllerError(404, "world_account_not_found", `未找到机器人账号「${accountName}」。`);
    }
    const targetId = senderId.trim();
    const existing = normalizeWorldControllers(account.config.controllers);
    const removedEntry = existing.find((c) => c.senderId === targetId);
    const nextControllers = existing.filter((c) => c.senderId !== targetId);
    const removed = nextControllers.length !== existing.length;

    const updated = this.deps.worldState.upsertAccount({
      name: account.name,
      platform: account.platform,
      botId: account.botId,
      botLabel: account.botLabel,
      agentId: account.agentId,
      autoSession: account.autoSession,
      defaultOn: account.defaultOn,
      defaultBack: account.defaultBack,
      retainHistory: account.retainHistory,
      enabled: account.enabled,
      config: {
        ...account.config,
        controllers: nextControllers,
      },
    });

    if (removed) {
      const displayName = removedEntry?.label
        ? `${removedEntry.label} (${targetId.slice(0, 12)})`
        : targetId.slice(0, 16);
      this.recordActivity({
        kind: "approval",
        status: "warning",
        platform: account.platform,
        chatLabel: account.botLabel,
        summary: `已撤销「${displayName}」的可信主人权限（${account.botLabel}）`,
        detail: "撤权立即生效：该账号后续将按普通成员处理，无法再直接重开群会话或确认审批。",
      });
    }
    return { account: updated, controllers: nextControllers, removed };
  }

  /** Returns natural-language prompt examples for a scope, preferring loaded `world-im` manifests. */
  getScopePromptExamples(platform: WorldPlatform, chatLabel?: string): WorldPromptExample[] {
    return getScopePromptExamples(platform, chatLabel, this.worldMod);
  }

  /** Returns recent bounded live runtime activity entries (newest first, strictly secret-redacted). */
  getRecentActivity(opts: WorldActivityFilter = {}): WorldActivityEntry[] {
    let items = this.activityLog;
    if (opts.scopeKey) {
      items = items.filter((a) => a.scopeKey === opts.scopeKey);
    }
    const limit = Math.max(1, Math.min(MAX_ACTIVITY_ENTRIES, Math.floor(opts.limit ?? 50)));
    return items.slice(0, limit).map((a) => ({ ...a }));
  }

  /**
   * Splits a scope into a brand-new isolated Penguin session so it no longer shares
   * conversation memory with any peer groups. Preserves the previous session intact.
   */
  async splitScopeToIndependentSession(scopeKey: string): Promise<WorldSplitIndependentResult> {
    const scopeBindings = this.deps.worldState
      .listBindings()
      .filter((b) => b.scopeKey === scopeKey);
    if (scopeBindings.length === 0) {
      throw new WorldControllerError(
        404,
        "world_scope_not_bound",
        "未找到该聊天的挂载记录，请先为它关联对话。",
      );
    }
    const anchor = scopeBindings.find((b) => b.enabled) ?? scopeBindings[0]!;
    const previousSessionId = anchor.sessionId;
    const title = `${PLATFORM_LABELS[anchor.platform]} · ${anchor.chatLabel}${anchor.topicLabel ? ` / ${anchor.topicLabel}` : ""}`;

    let newSessionId: string;
    if (this.deps.createSession) {
      const created = await this.createRotatedSession(anchor, title, previousSessionId);
      newSessionId = created.sessionId;
    } else {
      newSessionId = `sess_indep_${randomUUID().slice(0, 10)}`;
    }

    let updatedPrimary: WorldBindingRecord = { ...anchor, sessionId: newSessionId };
    for (const b of scopeBindings) {
      const patched = this.deps.worldState.patchBinding(b.name, { sessionId: newSessionId });
      if (patched && b.name === anchor.name) {
        updatedPrimary = patched;
      }
    }
    this.sync();

    const summary = `已为「${anchor.chatLabel}」创建全新独立对话，后续发言将与其它群完全隔离（原对话记录已完整保留）。`;
    this.recordActivity({
      kind: "isolation",
      status: "ok",
      platform: anchor.platform,
      scopeKey: anchor.scopeKey,
      chatLabel: anchor.chatLabel,
      sessionId: newSessionId,
      summary: `「${anchor.chatLabel}」已拆分为专属独立对话（不串群）`,
      detail: `新会话 ${newSessionId}（原会话 ${previousSessionId} 已保留）`,
    });

    return {
      binding: updatedPrimary,
      newSessionId,
      previousSessionId,
      summary,
    };
  }

  /**
   * Creates a real pending `cross_group_share` local approval for a bound group scope,
   * optionally paired with an explicit or auto-selected peer group scope.
   * Strict invariant: NEVER permits private/DM scopes to participate in cross-group sharing.
   */
  requestCrossGroupShare(
    sourceScopeKey: string,
    opts: WorldRequestCrossGroupShareOptions = {},
  ): WorldRequestCrossGroupShareResult {
    const allBindings = this.deps.worldState.listBindings();
    const sourceBinding =
      allBindings.find((b) => b.enabled && b.scopeKey === sourceScopeKey) ??
      allBindings.find((b) => b.scopeKey === sourceScopeKey);
    if (!sourceBinding) {
      throw new WorldControllerError(
        404,
        "world_scope_not_bound",
        "未找到该群聊的挂载记录，请先为它关联对话。",
      );
    }
    if (sourceBinding.chatKind !== "group") {
      throw new WorldControllerError(
        400,
        "world_private_share_forbidden",
        "私聊会话严格隔离，不允许参与跨群共享。",
      );
    }

    const explicitTargetKey = opts.targetScopeKey?.trim();
    let targetBinding: WorldBindingRecord | undefined;
    if (explicitTargetKey) {
      if (explicitTargetKey === sourceScopeKey) {
        throw new WorldControllerError(
          400,
          "world_same_scope_share",
          "源群与目标群不能是同一个群聊。",
        );
      }
      targetBinding =
        allBindings.find((b) => b.enabled && b.scopeKey === explicitTargetKey) ??
        allBindings.find((b) => b.scopeKey === explicitTargetKey);
      if (!targetBinding) {
        throw new WorldControllerError(
          404,
          "world_target_scope_not_found",
          "未找到目标群聊的挂载记录，请先为目标群关联对话。",
        );
      }
      if (targetBinding.chatKind !== "group") {
        throw new WorldControllerError(
          400,
          "world_private_share_forbidden",
          "目标聊天为私聊，私聊会话绝不参与跨群共享。",
        );
      }
    } else {
      const otherGroupBindings = allBindings.filter(
        (b) => b.enabled && b.chatKind === "group" && b.scopeKey !== sourceScopeKey,
      );
      targetBinding =
        otherGroupBindings.find(
          (b) => b.platform === sourceBinding.platform && b.botId === sourceBinding.botId,
        ) ?? otherGroupBindings[0];
    }

    const approval = this.deps.worldState.createApproval({
      kind: "cross_group_share",
      title: targetBinding
        ? `跨群共享会话授权：${sourceBinding.chatLabel} ↔ ${targetBinding.chatLabel}`
        : "跨群共享会话授权",
      summary: targetBinding
        ? `请求创建全新共享会话，让「${sourceBinding.chatLabel}」与「${targetBinding.chatLabel}」共享同一 AI 对话上下文。`
        : `请求为「${sourceBinding.chatLabel}」创建独立跨群共享会话。`,
      impact: targetBinding
        ? `批准后将创建全新共享会话，并将「${sourceBinding.chatLabel}」与「${targetBinding.chatLabel}」共同挂载至该会话，绝不触碰任何私聊会话。`
        : "批准后将创建独立跨群共享会话并完成群挂载，绝不触碰任何私聊会话。",
      sourceScopeKey: sourceBinding.scopeKey,
      ...(targetBinding ? { targetScopeKey: targetBinding.scopeKey } : {}),
      sessionId: sourceBinding.sessionId,
      requestedBy: opts.requestedBy?.trim() || "local_user",
      payload: {
        sourceBindingName: sourceBinding.name,
        ...(targetBinding ? { targetBindingName: targetBinding.name } : {}),
        platform: sourceBinding.platform,
        botId: sourceBinding.botId,
      },
    });

    this.recordActivity({
      kind: "approval",
      status: "warning",
      platform: sourceBinding.platform,
      scopeKey: sourceBinding.scopeKey,
      chatLabel: sourceBinding.chatLabel,
      sessionId: sourceBinding.sessionId,
      summary: targetBinding
        ? `已发起跨群共享审批：「${sourceBinding.chatLabel}」↔「${targetBinding.chatLabel}」`
        : `已发起跨群共享审批：「${sourceBinding.chatLabel}」`,
      detail: approval.summary,
    });

    void this.maybeAutoDispatchApprovalCard(approval);
    return { approval };
  }

  /**
   * Creates a real pending `group_reopen` local approval (`viewVersion: 1`) for a bound group scope.
   * Rejects unbound scopes (404) and private/DM scopes (400).
   */
  requestGroupReopenApproval(
    scopeKey: string,
    opts: WorldRequestGroupReopenOptions = {},
  ): WorldApprovalRequestResult {
    const allBindings = this.deps.worldState.listBindings();
    const binding =
      allBindings.find((b) => b.enabled && b.scopeKey === scopeKey) ??
      allBindings.find((b) => b.scopeKey === scopeKey);
    if (!binding) {
      throw new WorldControllerError(
        404,
        "world_scope_not_bound",
        "未找到该群聊的挂载记录，请先为它关联对话。",
      );
    }
    if (binding.chatKind !== "group") {
      throw new WorldControllerError(
        400,
        "world_private_reopen_no_approval",
        "私聊会话无需群聊重开审批，可直接重开对话。",
      );
    }

    const parsed = parseScopeKey(binding.scopeKey, binding.platform, binding.botId, binding.chatKind);
    const reason = opts.reason?.trim();
    const approval = this.deps.worldState.createApproval({
      kind: "group_reopen",
      title: `单群重开会话授权：${binding.chatLabel}`,
      summary: reason
        ? `「${binding.chatLabel}」请求重开新会话：${reason}`
        : `请求为「${binding.chatLabel}」创建全新会话并切换挂载。`,
      impact: `批准后将为「${binding.chatLabel}」创建全新 Penguin 会话并切换挂载，原有会话与历史记录将完整保留。`,
      sourceScopeKey: binding.scopeKey,
      sessionId: binding.sessionId,
      requestedBy: opts.requestedBy?.trim() || "local_user",
      payload: {
        bindingName: binding.name,
        platform: binding.platform,
        botId: binding.botId,
        chatId: parsed.chatId,
        ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
        ...(reason ? { reason } : {}),
      },
    });

    this.recordActivity({
      kind: "approval",
      status: "warning",
      platform: binding.platform,
      scopeKey: binding.scopeKey,
      chatLabel: binding.chatLabel,
      sessionId: binding.sessionId,
      summary: `已发起单群重开审批：「${binding.chatLabel}」`,
      detail: approval.summary,
    });

    void this.maybeAutoDispatchApprovalCard(approval);
    return { approval };
  }

  /**
   * Creates a real pending `file_send` local approval (`viewVersion: 1`) for a bound scope.
   * Rejects unbound scopes (404).
   */
  requestFileSendApproval(
    scopeKey: string,
    opts: WorldRequestFileSendOptions = {},
  ): WorldApprovalRequestResult {
    const allBindings = this.deps.worldState.listBindings();
    const binding =
      allBindings.find((b) => b.enabled && b.scopeKey === scopeKey) ??
      allBindings.find((b) => b.scopeKey === scopeKey);
    if (!binding) {
      throw new WorldControllerError(
        404,
        "world_scope_not_bound",
        "未找到该空间的挂载记录，请先为它关联对话。",
      );
    }

    const parsed = parseScopeKey(binding.scopeKey, binding.platform, binding.botId, binding.chatKind);
    const summaryText = opts.summary?.trim();
    const reasonText = opts.reason?.trim();
    const detailText =
      summaryText && reasonText
        ? `${summaryText}（${reasonText}）`
        : summaryText || reasonText;
    const approval = this.deps.worldState.createApproval({
      kind: "file_send",
      title: `外部文件发送确认：${binding.chatLabel}`,
      summary: detailText
        ? `请求向「${binding.chatLabel}」发送文件或资料：${detailText}`
        : `请求向「${binding.chatLabel}」发送文件或资料。`,
      impact: `批准后将向「${binding.chatLabel}」投递本次确认的文件或资料；拒绝则不会向外部发送任何内容。`,
      sourceScopeKey: binding.scopeKey,
      targetScopeKey: binding.scopeKey,
      sessionId: binding.sessionId,
      requestedBy: opts.requestedBy?.trim() || "local_user",
      payload: {
        bindingName: binding.name,
        platform: binding.platform,
        botId: binding.botId,
        chatId: parsed.chatId,
        ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
        ...(summaryText
          ? { requestText: summaryText }
          : reasonText
            ? { requestText: reasonText }
            : {}),
        ...(reasonText ? { reason: reasonText } : {}),
        ...(opts.filePath?.trim() ? { filePath: opts.filePath.trim() } : {}),
        ...(opts.fileName?.trim() ? { fileName: opts.fileName.trim() } : {}),
        ...(opts.mimeType?.trim() ? { mimeType: opts.mimeType.trim() } : {}),
        ...(opts.fileKind ? { fileKind: opts.fileKind } : {}),
      },
    });

    this.recordActivity({
      kind: "approval",
      status: "warning",
      platform: binding.platform,
      scopeKey: binding.scopeKey,
      chatLabel: binding.chatLabel,
      sessionId: binding.sessionId,
      summary: `已发起文件发送审批：「${binding.chatLabel}」`,
      detail: approval.summary,
    });

    void this.maybeAutoDispatchApprovalCard(approval);
    return { approval };
  }

  /**
   * Creates a real pending `github_pr_merge` local approval (`viewVersion: 1`) for a GitHub PR scope.
   * PR merge is ALWAYS approval-gated and never executed directly from `world_call_action`.
   */
  requestGitHubPrMerge(
    scopeKey: string,
    opts: WorldRequestGitHubPrMergeOptions = {},
  ): WorldApprovalRequestResult {
    const trimmedScope = scopeKey.trim();
    const ghParsed = parseGitHubScopePath(trimmedScope);
    if (!ghParsed || ghParsed.resourceKind === "discussion") {
      throw new WorldControllerError(
        400,
        "invalid_github_pr_scope",
        "合并 GitHub PR 审批需要有效的 GitHub PR 空间路径（例如 github/<botId>/repo/<owner>/<repo>/pr/<num>）。",
      );
    }

    const allBindings = this.deps.worldState.listBindings();
    const binding =
      allBindings.find((b) => b.enabled && b.scopeKey === trimmedScope) ??
      allBindings.find((b) => b.scopeKey === trimmedScope);

    const mergeMethod: "merge" | "squash" | "rebase" =
      opts.mergeMethod === "squash" || opts.mergeMethod === "rebase" ? opts.mergeMethod : "merge";
    const commitTitle = opts.commitTitle?.trim();
    const commitMessage = opts.commitMessage?.trim();
    const sha = opts.sha?.trim();
    const reason = opts.reason?.trim();
    const prLabel = `${ghParsed.owner}/${ghParsed.repo} #${ghParsed.number}`;

    const approval = this.deps.worldState.createApproval({
      kind: "github_pr_merge",
      title: `合并 GitHub PR：${prLabel}`,
      summary: reason
        ? `请求使用 ${mergeMethod} 方式合并 PR ${prLabel}：${reason}`
        : `请求使用 ${mergeMethod} 方式合并 PR ${prLabel}。`,
      impact: `批准后将调用 GitHub API（${mergeMethod}）将 ${prLabel} 合并至目标分支；若 GitHub App 未开通 Contents: Read & Write 权限，将返回明确权限提示。`,
      sourceScopeKey: trimmedScope,
      targetScopeKey: trimmedScope,
      ...(binding?.sessionId ? { sessionId: binding.sessionId } : {}),
      requestedBy: opts.requestedBy?.trim() || "local_user",
      payload: {
        platform: "github",
        botId: ghParsed.botId,
        owner: ghParsed.owner,
        repo: ghParsed.repo,
        prNumber: ghParsed.number,
        mergeMethod,
        ...(commitTitle ? { commitTitle } : {}),
        ...(commitMessage ? { commitMessage } : {}),
        ...(sha ? { sha } : {}),
        ...(reason ? { reason } : {}),
        ...(binding ? { bindingName: binding.name } : {}),
      },
    });

    this.recordActivity({
      kind: "approval",
      status: "warning",
      platform: "github",
      scopeKey: trimmedScope,
      chatLabel: binding?.chatLabel ?? `${prLabel} (PR)`,
      ...(binding?.sessionId ? { sessionId: binding.sessionId } : {}),
      summary: `已发起 GitHub PR 合并审批：${prLabel}（${mergeMethod}）`,
      detail: approval.summary,
    });

    void this.maybeAutoDispatchApprovalCard(approval);
    return { approval };
  }

  /**
   * Sends a controlled proactive message (with optional image/file attachments) to a bound scope,
   * or — for local desktop/CLI calls (`triggerOrigin.tier === "local_desktop"`, `allowUnbound !== false`) —
   * directly to an unbound scope whose bot account is enabled or has an active live transport.
   * Enforces `sendChecked` pre-send verification (account fingerprint + stable `scopeKey`),
   * respects `binding.split` & `markdown`, records `deliveries`, `outbox`, opt-in
   * `messagingHistory`, and `activityLog`.
   */
  async sendProactiveMessage(args: WorldProactiveSendArgs): Promise<WorldProactiveSendResult> {
    const scopeKey = args.scopeKey.trim();
    const replyToMessageId = args.replyToMessageId?.trim() || undefined;
    const isExplicitReply = Boolean(replyToMessageId);
    const enabledForScope = this.deps.worldState
      .listBindings()
      .filter((b) => b.enabled && b.scopeKey === scopeKey);

    const binding =
      (args.sessionId
        ? (enabledForScope.find((b) => b.sessionId === args.sessionId && b.back === "send") ??
          enabledForScope.find((b) => b.sessionId === args.sessionId))
        : undefined) ??
      enabledForScope.find((b) => b.back === "send") ??
      enabledForScope[0];

    const triggerOrigin = this.getActiveTriggerOrigin(args.sessionId);
    let effectiveTarget: WorldBindingRecord | undefined = binding;
    let isUnboundDirect = false;

    if (!effectiveTarget) {
      if (args.allowUnbound !== false && triggerOrigin.tier === "local_desktop") {
        const firstSeg = scopeKey.split("/")[0];
        if (isWorldPlatform(firstSeg)) {
          const parsedUnbound = parseScopeKey(scopeKey, firstSeg);
          const matchingAccount = this.deps.worldState
            .listAccounts()
            .find(
              (a) =>
                a.enabled &&
                a.platform === parsedUnbound.platform &&
                a.botId === parsedUnbound.botId,
            );
          const activeTransport = this.transportSupervisor.getTransport(
            parsedUnbound.platform,
            parsedUnbound.botId,
          );
          if (matchingAccount || activeTransport) {
            const discovered = this.deps.worldState
              .listDiscoveredScopes()
              .find((d) => d.scopeKey === scopeKey);
            const nowIso = new Date(this.now()).toISOString();
            effectiveTarget = {
              name: `unbound:${parsedUnbound.platform}:${parsedUnbound.botId}`,
              scopeKey,
              sessionId: args.sessionId?.trim() || "unbound_direct",
              botId: parsedUnbound.botId,
              platform: parsedUnbound.platform,
              chatKind: discovered?.chatKind ?? parsedUnbound.chatKind,
              chatLabel:
                discovered?.chatLabel ??
                (parsedUnbound.platform === "github"
                  ? parsedUnbound.chatId
                  : `${PLATFORM_LABELS[parsedUnbound.platform]} ${parsedUnbound.chatKind === "private" ? "私聊" : "群聊"} ${parsedUnbound.chatId}`),
              ...(discovered?.topicLabel
                ? { topicLabel: discovered.topicLabel }
                : parsedUnbound.threadId
                  ? { topicLabel: parsedUnbound.threadId }
                  : {}),
              on: "off",
              observe: false,
              back: isExplicitReply ? "reply" : "send",
              emit: "final",
              split: false,
              markdown: args.markdown ?? true,
              retainHistory: this.deps.messagingHistory.getPolicy(scopeKey).retain,
              allowProactiveTool: true,
              syncDesktopOutput: false,
              enabled: true,
              createdAt: nowIso,
              updatedAt: nowIso,
            };
            isUnboundDirect = true;
          }
        }
      }
      if (!effectiveTarget) {
        return {
          ok: false,
          code: "binding_not_found",
          reason: "未找到该空间的已启用挂载规则，无法发送消息。",
        };
      }
    }

    if (!isUnboundDirect && !isExplicitReply && effectiveTarget.allowProactiveTool === false) {
      return {
        ok: false,
        code: "proactive_tool_disabled",
        reason: "本机规则已关闭「允许 AI 按指令主动发群消息」，请在「回复规则」中打开后再试。",
      };
    }

    const platformPerms = this.scopePlatformPermissions.get(effectiveTarget.scopeKey);
    if (!isExplicitReply && platformPerms?.proactiveSend === false) {
      return {
        ok: false,
        code: "platform_proactive_denied",
        reason: "平台侧未对该群开通主动发消息权限（allow_proactive_msg = false），请在群机器人设置中开启。",
      };
    }

    if (!isUnboundDirect && !isExplicitReply) {
      const canSendProactive =
        effectiveTarget.back === "send" ||
        platformPerms?.proactiveSend === true ||
        (effectiveTarget.platform !== "qq" &&
          effectiveTarget.platform !== "wechat" &&
          effectiveTarget.allowProactiveTool === true);

      if (!canSendProactive) {
        return {
          ok: false,
          code: "proactive_send_disabled",
          reason: "当前空间未确认平台主动发送权限且未开启独立发送模式，无法主动发消息。",
        };
      }
    }

    const outboundAttachments: WorldTransportOutboundRequest["attachments"] = [];
    if (args.attachments && args.attachments.length > 0) {
      for (const att of args.attachments) {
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
    }

    const body = toFallbackMarkdown(args.text ?? "").trim();
    if (!body && outboundAttachments.length === 0) {
      return {
        ok: false,
        code: "empty_text",
        reason: "发送内容不能为空。",
      };
    }

    const expectedFingerprint = this.computeAccountFingerprint(effectiveTarget);
    const deliveryRecord = this.createProactiveDeliveryRecord(
      effectiveTarget,
      `proactive_${randomUUID().slice(0, 10)}`,
      expectedFingerprint,
      effectiveTarget.scopeKey,
    );

    let fresh: WorldBindingRecord;
    if (isUnboundDirect) {
      fresh = effectiveTarget;
      const matchingAccount = this.deps.worldState
        .listAccounts()
        .find((a) => a.platform === fresh.platform && a.botId === fresh.botId);
      const currentFingerprint = this.computeAccountFingerprint(fresh);
      if (
        args.simulateTargetDrift === "account" ||
        (matchingAccount && !matchingAccount.enabled) ||
        currentFingerprint !== deliveryRecord.accountFingerprint
      ) {
        const reason = "目标机器人账号指纹已变更或账号已停用，已拦截主动发送以防止错发到其他账号。";
        this.transitionDelivery(deliveryRecord, "blocked_target_changed", reason);
        return {
          ok: false,
          code: "blocked_target_changed",
          reason,
          delivery: { ...deliveryRecord },
        };
      }
      if (args.simulateTargetDrift === "scope" || fresh.scopeKey !== deliveryRecord.scopeKey) {
        const reason = "目标群聊或话题路径已漂移（scopeKey 不一致），已拦截本次主动发送。";
        this.transitionDelivery(deliveryRecord, "blocked_target_changed", reason);
        return {
          ok: false,
          code: "blocked_target_changed",
          reason,
          delivery: { ...deliveryRecord },
        };
      }
    } else {
      const found = this.deps.worldState.findBinding(effectiveTarget.name);
      const freshPlatformPerms = found
        ? this.scopePlatformPermissions.get(found.scopeKey)
        : undefined;
      const freshCanSend =
        found != null &&
        found.enabled &&
        (isExplicitReply ||
          (found.allowProactiveTool !== false &&
            freshPlatformPerms?.proactiveSend !== false &&
            (found.back === "send" ||
              freshPlatformPerms?.proactiveSend === true ||
              (found.platform !== "qq" && found.platform !== "wechat"))));
      if (!found || !freshCanSend) {
        const reason = "目标挂载规则已停用或主动发送权限已关闭，已拦截本次主动发送。";
        this.transitionDelivery(deliveryRecord, "blocked_target_changed", reason);
        return {
          ok: false,
          code: "blocked_target_changed",
          reason,
          delivery: { ...deliveryRecord },
        };
      }
      fresh = found;

      const matchingAccount = this.deps.worldState
        .listAccounts()
        .find((a) => a.platform === fresh.platform && a.botId === fresh.botId);
      const currentFingerprint = this.computeAccountFingerprint(fresh);
      if (
        args.simulateTargetDrift === "account" ||
        (matchingAccount && !matchingAccount.enabled) ||
        currentFingerprint !== deliveryRecord.accountFingerprint
      ) {
        const reason = "目标机器人账号指纹已变更或账号已停用，已拦截主动发送以防止错发到其他账号。";
        this.transitionDelivery(deliveryRecord, "blocked_target_changed", reason);
        return {
          ok: false,
          code: "blocked_target_changed",
          reason,
          delivery: { ...deliveryRecord },
        };
      }

      if (args.simulateTargetDrift === "scope" || fresh.scopeKey !== deliveryRecord.scopeKey) {
        const reason = "目标群聊或话题路径已漂移（scopeKey 不一致），已拦截本次主动发送。";
        this.transitionDelivery(deliveryRecord, "blocked_target_changed", reason);
        return {
          ok: false,
          code: "blocked_target_changed",
          reason,
          delivery: { ...deliveryRecord },
        };
      }
    }

    const parsed = parseScopeKey(fresh.scopeKey, fresh.platform, fresh.botId, fresh.chatKind);
    const markdown = args.markdown ?? fresh.markdown;
    const rawPieces = body ? (fresh.split ? splitReplyLines(body) : [body]) : [""];
    const pieces = rawPieces.length > 0 ? rawPieces : [""];
    let lastReceipt: WorldOutboxReceipt | undefined;

    for (let idx = 0; idx < pieces.length; idx += 1) {
      const piece = pieces[idx]!;
      const pieceAttachments = idx === 0 && outboundAttachments.length > 0 ? outboundAttachments : undefined;
      try {
        if (args.simulateUncertainError === true) {
          throw new Error("ETIMEDOUT: uncertain transport outcome");
        }
        lastReceipt = await this.deliverOutbound({
          binding: fresh,
          chatId: parsed.chatId,
          threadId: parsed.threadId,
          ...(replyToMessageId ? { replyToMessageId } : {}),
          text: piece,
          markdown,
          lease: null,
          ...(pieceAttachments ? { attachments: pieceAttachments } : {}),
          throwOnAmbiguousError: true,
          activitySummary: replyToMessageId
            ? `已向 ${PLATFORM_LABELS[fresh.platform]}「${fresh.chatLabel}」显式原路回复消息`
            : isUnboundDirect
              ? `已向 ${PLATFORM_LABELS[fresh.platform]}「${fresh.chatLabel}」直发消息（无需绑定对话）`
              : `已向 ${PLATFORM_LABELS[fresh.platform]}「${fresh.chatLabel}」主动发送消息`,
        });
      } catch (err) {
        const reason =
          "外发通道返回不确定结果（网络超时或状态未知），已暂停且绝不自动重发，请人工核实。";
        this.transitionDelivery(deliveryRecord, "uncertain", reason, {
          chatLabel: fresh.chatLabel,
        });
        this.log(
          `[world] uncertain proactive send paused (no auto-retry) for binding=${fresh.name}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return {
          ok: false,
          code: "uncertain",
          reason,
          delivery: { ...deliveryRecord },
        };
      }
    }

    const okReason = isUnboundDirect
      ? "消息已通过账号核验并直接投递（独立发送，未创建对话绑定）。"
      : "消息已通过发送前复核并成功投递。";
    this.transitionDelivery(deliveryRecord, "delivered", okReason, {
      ...(lastReceipt ? { receiptId: lastReceipt.id } : {}),
      chatLabel: fresh.chatLabel,
    });

    return {
      ok: true,
      reason: okReason,
      ...(lastReceipt ? { receipt: lastReceipt } : {}),
      delivery: { ...deliveryRecord },
    };
  }
  /** Persists bot credentials in the isolated 0o600 vault (never SQLite) and records credential presence. */
  saveBotCredentials(
    platform: WorldPlatform,
    botId: string,
    credentials: WorldTransportCredentials,
  ): void {
    this.transportSupervisor.setCredentials(platform, botId, credentials);
    if (this.transportSupervisor.hasCredentials(platform, botId)) {
      this.markBotCredentialsSaved(platform, botId, true);
    }
  }

  /** Records in-memory credential presence for a bot without ever persisting raw secrets to World SQLite. */
  markBotCredentialsSaved(platform: WorldPlatform, botId: string, hasCredentials: boolean): void {
    const key = `${platform}:${botId}`;
    if (hasCredentials) {
      this.botCredentialPresence.set(key, true);
    } else {
      this.botCredentialPresence.delete(key);
    }
  }

  /** Returns whether credentials have been recorded for this bot (in-memory or isolated credential vault). */
  hasBotCredentials(platform: WorldPlatform, botId: string): boolean {
    return (
      this.botCredentialPresence.get(`${platform}:${botId}`) === true ||
      this.transportSupervisor.hasCredentials(platform, botId)
    );
  }

  /** Returns live transport connection status for a bot (never contains secrets). */
  getTransportStatus(platform: WorldPlatform, botId: string): WorldTransportStatusInfo {
    return this.transportSupervisor.getStatus(platform, botId);
  }

  /** Lists all known transport connection statuses across managed bots. */
  listTransportStatuses(): WorldTransportStatusInfo[] {
    return this.transportSupervisor.listStatuses();
  }

  /** Returns whether inbound media for `scopeKey` should be retained locally (follows opt-in history policy). */
  shouldRetainScopeMedia(scopeKey: string): boolean {
    if (this.deps.messagingHistory.getPolicy(scopeKey).retain) return true;
    return this.deps.worldState
      .listBindings()
      .some((b) => b.enabled && b.scopeKey === scopeKey && b.retainHistory);
  }

  private async handleTransportInbound(payload: WorldTransportInboundPayload): Promise<void> {
    if (payload.contextToken && payload.scopeKey) {
      this.wechatContextTokens.set(payload.scopeKey, payload.contextToken);
    }
    if (payload.platformPermissions && payload.scopeKey) {
      const prev = this.scopePlatformPermissions.get(payload.scopeKey) ?? {};
      this.scopePlatformPermissions.set(payload.scopeKey, {
        ...prev,
        ...payload.platformPermissions,
      });
    }
    let resolvedScopeKey = payload.scopeKey;
    try {
      const result = await this.ingestFrame({
        platform: payload.platform,
        botId: payload.botId,
        ...(payload.scopeKey ? { scopeKey: payload.scopeKey } : {}),
        ...(payload.chatLabel ? { chatLabel: payload.chatLabel } : {}),
        ...(payload.quotedMessage ? { quotedMessage: payload.quotedMessage } : {}),
        frame: payload.frame,
        ...(payload.interactionId ? { interactionId: payload.interactionId } : {}),
        ...(payload.attachments && payload.attachments.length > 0
          ? { stagedAttachments: payload.attachments }
          : {}),
        ...(payload.contextToken ? { contextToken: payload.contextToken } : {}),
      });
      resolvedScopeKey = result.scopeKey || resolvedScopeKey;
      if (payload.contextToken && resolvedScopeKey) {
        this.wechatContextTokens.set(resolvedScopeKey, payload.contextToken);
      }
      if (payload.platformPermissions && resolvedScopeKey) {
        const prev = this.scopePlatformPermissions.get(resolvedScopeKey) ?? {};
        this.scopePlatformPermissions.set(resolvedScopeKey, {
          ...prev,
          ...payload.platformPermissions,
        });
      }
    } finally {
      const scopeToCheck = resolvedScopeKey ?? payload.scopeKey;
      if (scopeToCheck && !this.shouldRetainScopeMedia(scopeToCheck)) {
        await this.transportSupervisor.cleanupEphemeralMedia(scopeToCheck);
        if (payload.scopeKey && payload.scopeKey !== scopeToCheck) {
          await this.transportSupervisor.cleanupEphemeralMedia(payload.scopeKey);
        }
      }
    }
  }

  private recordQQBotStatePermissions(scopeKey: string, d: Record<string, unknown>): void {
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
          Object.entries(rawAdmin).filter(([, v]) => typeof v === "boolean") as Array<[string, boolean]>,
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
    const prev = this.scopePlatformPermissions.get(scopeKey) ?? {};
    this.scopePlatformPermissions.set(scopeKey, {
      ...prev,
      ...(observeAll !== undefined ? { observeAll } : {}),
      ...(proactiveSend !== undefined ? { proactiveSend } : {}),
      ...(receiveScope ? { receiveScope } : {}),
      ...(adminPermissions && Object.keys(adminPermissions).length > 0 ? { adminPermissions } : {}),
    });
  }

  private async refreshLiveQQGroupPermissions(botId: string): Promise<void> {
    const groupScopes = new Set<string>();
    for (const b of this.deps.worldState.listBindings()) {
      if (b.platform === "qq" && b.botId === botId && b.chatKind === "group") {
        groupScopes.add(b.scopeKey);
      }
    }
    for (const d of this.deps.worldState.listDiscoveredScopes()) {
      if (d.platform === "qq" && d.botId === botId && d.chatKind === "group") {
        groupScopes.add(d.scopeKey);
      }
    }
    for (const scopeKey of groupScopes) {
      const chatId = scopeKey.split("/")[3]?.trim();
      if (!chatId) continue;
      try {
        const res = await this.transportSupervisor.callAction("qq", botId, {
          scopeKey,
          chatId,
          chatKind: "group",
          action: "qq.group.state",
        });
        if (res.ok && res.result) {
          this.recordQQBotStatePermissions(scopeKey, res.result);
        }
      } catch {
        // Best-effort background refresh
      }
    }
  }

  private handleTransportStatusChange(status: WorldTransportStatusInfo): void {
    const key = `${status.platform}:${status.botId}`;
    if (status.mode === "live") {
      this.liveTransportSeenBots.add(key);
      if (status.platform === "qq" && status.state === "connected") {
        void this.refreshLiveQQGroupPermissions(status.botId);
      }
    } else if (!this.liveTransportSeenBots.has(key)) {
      // Avoid noisy initial standby entries for demo/offline accounts
      return;
    }

    const sig = `${status.mode}|${status.state}|${status.reconnectAttempts}|${status.lastError ?? ""}`;
    if (this.lastTransportStatusSig.get(key) === sig) return;
    this.lastTransportStatusSig.set(key, sig);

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

    this.recordActivity({
      kind: "transport",
      status: entryStatus,
      platform: status.platform,
      summary,
      ...(status.lastError ? { detail: status.lastError } : {}),
    });
  }

  /** Returns a shallow copy of cached staged diagnostics keyed by `${platform}:${botId}`. */
  getDiagnosticsByBot(): Record<string, WorldDiagnosticResult> {
    const out: Record<string, WorldDiagnosticResult> = {};
    for (const [k, v] of this.botDiagnostics.entries()) {
      out[k] = { ...v, steps: v.steps.map((s) => ({ ...s })) };
    }
    return out;
  }

  /**
   * Runs the 5-stage connection & setup diagnostic (`credential.verify` -> `permission.check` ->
   * `connection.start` -> `message.receive` -> `message.send`), delegating to loaded `world-im`
   * `diagnoseBotSetup` when available or `diagnoseBotSetupFallback` otherwise.
   * NEVER echoes raw secrets; caches the result per `${platform}:${botId}`.
   */
  testAccountConnection(req: WorldAccountTestRequest): WorldDiagnosticResult {
    const key = `${req.platform}:${req.botId}`;
    const hasCredentials = this.hasBotCredentials(req.platform, req.botId);
    const receiverEntry = this.mounted.get(key);
    const receiverReady = Boolean(this.online && receiverEntry?.connection === "ready");
    const hasBindings = this.deps.worldState
      .listBindings()
      .some((b) => b.enabled && b.platform === req.platform && b.botId === req.botId);
    const discoveredCount = this.deps.worldState
      .listDiscoveredScopes()
      .filter((d) => d.platform === req.platform && d.botId === req.botId).length;
    const knownSecrets = [
      ...extractKnownSecrets(req.credentials),
      ...(req.credentials?.privateKeyPem ? [req.credentials.privateKeyPem] : []),
    ];

    let result: WorldDiagnosticResult | null = null;
    const hasWorldImManifest = Boolean(
      this.worldMod?.getManifest?.(req.platform) ?? this.worldMod?.manifests?.[req.platform],
    );
    if (typeof this.worldMod?.diagnoseBotSetup === "function" && hasWorldImManifest) {
      try {
        const external = this.worldMod.diagnoseBotSetup({
          platform: req.platform,
          botId: req.botId,
          ...(req.credentials ? { credentials: req.credentials } : {}),
          hasCredentials,
          receiverReady,
          now: this.now,
        });
        if (
          external &&
          typeof external === "object" &&
          Array.isArray(external.steps) &&
          external.steps.length > 0 &&
          typeof external.copyText === "string"
        ) {
          result = sanitizeDiagnosticResult(
            {
              ...external,
              platform: req.platform,
              botId: req.botId,
            },
            knownSecrets,
          );
        }
      } catch {
        // Fall back to deterministic built-in 5-stage diagnostic cleanly.
      }
    }

    if (!result) {
      result = diagnoseBotSetupFallback(req, {
        hasCredentials,
        receiverReady,
        hasBindings,
        discoveredCount,
        now: this.now,
      });
    }

    this.botDiagnostics.set(key, result);
    return result;
  }

  /**
   * Runs either a real live protocol probe (when `req.liveProbe === true`, saved account has
   * `config.liveTransport === true`, or custom `apiBaseUrl`/`gatewayUrl` is supplied) OR delegates
   * to the local offline 5-stage diagnostic (`probeMode: "local"`).
   * Guaranteed ZERO secret leakage in `summary`, `steps`, `identityLabel`, and `copyText`.
   */
  async testAccountConnectionLive(req: WorldAccountTestRequest): Promise<WorldDiagnosticResult> {
    const key = `${req.platform}:${req.botId}`;
    const savedAccount = this.deps.worldState
      .listAccounts()
      .find((a) => a.platform === req.platform && a.botId === req.botId);
    const savedCfg = savedAccount?.config ?? {};
    const apiBaseUrl =
      req.apiBaseUrl?.trim() ||
      (typeof savedCfg.apiBaseUrl === "string" && savedCfg.apiBaseUrl.trim() !== ""
        ? savedCfg.apiBaseUrl.trim()
        : undefined);
    const gatewayUrl =
      req.gatewayUrl?.trim() ||
      (typeof savedCfg.gatewayUrl === "string" && savedCfg.gatewayUrl.trim() !== ""
        ? savedCfg.gatewayUrl.trim()
        : undefined);

    const shouldLiveProbe =
      req.liveProbe === true ||
      savedCfg.liveTransport === true ||
      Boolean(req.apiBaseUrl?.trim() || req.gatewayUrl?.trim());

    if (!shouldLiveProbe) {
      const localRes: WorldDiagnosticResult = {
        ...this.testAccountConnection(req),
        probeMode: "local",
      };
      this.botDiagnostics.set(key, localRes);
      return localRes;
    }

    const probe: WorldTransportProbeResult = await this.transportSupervisor.probeAccount({
      ...req,
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
      ...(gatewayUrl ? { gatewayUrl } : {}),
    });

    const knownSecrets = [
      ...extractKnownSecrets(req.credentials),
      ...(req.credentials?.privateKeyPem ? [req.credentials.privateKeyPem] : []),
    ];
    const nowMs = this.now();
    const checkedAt = new Date(nowMs).toISOString();
    const referenceId = `diag_${nowMs.toString(36)}_${randomUUID().slice(0, 6)}`;
    const hasBindings = this.deps.worldState
      .listBindings()
      .some((b) => b.enabled && b.platform === req.platform && b.botId === req.botId);
    const discoveredCount = this.deps.worldState
      .listDiscoveredScopes()
      .filter((d) => d.platform === req.platform && d.botId === req.botId).length;
    const liveStatus = this.transportSupervisor.getStatus(req.platform, req.botId);

    const permWarnings = probe.permissionWarnings ?? [];
    let credStep: WorldDiagnosticStep;
    let permStep: WorldDiagnosticStep;
    let connStep: WorldDiagnosticStep;
    let recvStep: WorldDiagnosticStep;
    let sendStep: WorldDiagnosticStep;

    if (!probe.ok) {
      if (probe.stage === "credential.verify") {
        credStep = {
          stage: "credential.verify",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
          status: "failed",
          detail: probe.detail,
          ...(probe.fixHint ? { fixHint: probe.fixHint } : {}),
        };
        permStep = {
          stage: "permission.check",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["permission.check"],
          status: "skipped",
          detail: "远端密钥校验未通过，已跳过权限检查。",
        };
        connStep = {
          stage: "connection.start",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["connection.start"],
          status: "skipped",
          detail: "等待远端密钥校验通过后再连接平台服务。",
        };
        recvStep = {
          stage: "message.receive",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["message.receive"],
          status: "skipped",
          detail: "等待前序步骤通过后再检查消息接收。",
        };
        sendStep = {
          stage: "message.send",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["message.send"],
          status: "skipped",
          detail: "等待前序步骤通过后再检查消息发送。",
        };
      } else if (probe.stage === "permission.check") {
        credStep = {
          stage: "credential.verify",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
          status: "passed",
          detail: probe.identityLabel
            ? `远端凭证认证通过（${probe.identityLabel}）。`
            : "远端凭证认证通过。",
        };
        permStep = {
          stage: "permission.check",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["permission.check"],
          status: "failed",
          detail: probe.detail,
          ...(probe.fixHint ? { fixHint: probe.fixHint } : {}),
        };
        connStep = {
          stage: "connection.start",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["connection.start"],
          status: "skipped",
          detail: "权限检查未通过，暂未启动实时连接。",
        };
        recvStep = {
          stage: "message.receive",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["message.receive"],
          status: "skipped",
          detail: "等待权限检查通过后再检查消息接收。",
        };
        sendStep = {
          stage: "message.send",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["message.send"],
          status: "skipped",
          detail: "等待权限检查通过后再检查消息发送。",
        };
      } else {
        credStep = {
          stage: "credential.verify",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
          status: "passed",
          detail: probe.identityLabel
            ? `远端凭证认证通过（${probe.identityLabel}）。`
            : "远端凭证认证通过。",
        };
        permStep = {
          stage: "permission.check",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["permission.check"],
          status: permWarnings.length > 0 ? "warning" : "passed",
          detail:
            permWarnings.length > 0
              ? permWarnings.join(" ")
              : "基础平台权限探测通过。",
        };
        connStep = {
          stage: "connection.start",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["connection.start"],
          status: "failed",
          detail: probe.detail,
          ...(probe.fixHint ? { fixHint: probe.fixHint } : {}),
        };
        recvStep = {
          stage: "message.receive",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["message.receive"],
          status: "skipped",
          detail: "等待连接探测通过后再检查消息接收。",
        };
        sendStep = {
          stage: "message.send",
          stageLabel: DIAGNOSTIC_STAGE_LABELS["message.send"],
          status: "skipped",
          detail: "等待连接探测通过后再检查消息发送。",
        };
      }
    } else {
      credStep = {
        stage: "credential.verify",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["credential.verify"],
        status: "passed",
        detail: probe.identityLabel
          ? `远端协议认证通过，机器人身份：${probe.identityLabel}。`
          : probe.detail,
      };
      permStep =
        permWarnings.length > 0
          ? {
              stage: "permission.check",
              stageLabel: DIAGNOSTIC_STAGE_LABELS["permission.check"],
              status: "warning",
              detail: permWarnings.join(" "),
              ...(probe.fixHint ? { fixHint: probe.fixHint } : {}),
            }
          : {
              stage: "permission.check",
              stageLabel: DIAGNOSTIC_STAGE_LABELS["permission.check"],
              status: "passed",
              detail: "平台权限检查通过。",
            };
      connStep = {
        stage: "connection.start",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["connection.start"],
        status: "passed",
        detail:
          liveStatus.mode === "live" && liveStatus.state === "connected"
            ? "实时长连接/轮询通道已在线运行。"
            : probe.detail,
      };
      recvStep = {
        stage: "message.receive",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["message.receive"],
        status: "passed",
        detail: hasBindings
          ? "实时入站通道已就绪，已关联的群聊/私聊可正常接收消息。"
          : discoveredCount > 0
            ? `实时入站通道已就绪，已自动发现 ${discoveredCount} 个待关联聊天。`
            : "实时入站探测通过：保存并上线后，去群里发一句话即可自动发现聊天。",
      };
      sendStep = {
        stage: "message.send",
        stageLabel: DIAGNOSTIC_STAGE_LABELS["message.send"],
        status: "passed",
        detail:
          req.platform === "qq" || req.platform === "wechat"
            ? "实时回发接口探测就绪（受平台窗口限制，默认原处安全回复）。"
            : "实时回发接口探测就绪，关联 AI 对话后即可按规则回复或主动发送。",
      };
    }

    const steps: WorldDiagnosticStep[] = [credStep, permStep, connStep, recvStep, sendStep];
    const firstFailed = steps.find((s) => s.status === "failed");
    const firstWarning = steps.find((s) => s.status === "warning");

    let ok: boolean;
    let status: WorldDiagnosticResult["status"];
    let statusLabel: string;
    let stage: WorldDiagnosticStage;
    let stageLabel: string;
    let title: string;
    let summary: string;
    let fixHint: string | undefined;

    if (firstFailed) {
      ok = false;
      status = "error";
      statusLabel = "需要处理";
      stage = firstFailed.stage;
      stageLabel = firstFailed.stageLabel;
      title = `${firstFailed.stageLabel}未通过`;
      summary = firstFailed.detail;
      fixHint = firstFailed.fixHint;
    } else if (firstWarning) {
      ok = true;
      status = "warning";
      statusLabel = "配置待完善";
      stage = firstWarning.stage;
      stageLabel = firstWarning.stageLabel;
      title = `${firstWarning.stageLabel}待确认`;
      summary = firstWarning.detail;
      fixHint = firstWarning.fixHint;
    } else {
      ok = true;
      status = "healthy";
      statusLabel = "连接健康";
      stage = "message.send";
      stageLabel = DIAGNOSTIC_STAGE_LABELS["message.send"];
      title = "5 项实网探测全部通过";
      summary = probe.identityLabel
        ? `已通过远端协议实测（${probe.identityLabel}），密钥、权限与实时收发通道均就绪。`
        : "已通过远端协议实测，密钥、权限与实时收发通道均就绪。";
    }

    const probedIdentityId = probe.identityLabel
      ? /\((\d{6,22})\)\s*$/.exec(probe.identityLabel.trim())?.[1]
      : undefined;
    const effectiveBotId =
      (!req.botId || req.botId === "discord-pending") && probedIdentityId
        ? probedIdentityId
        : req.botId;
    const effectiveKey = `${req.platform}:${effectiveBotId}`;

    const lines = [
      `[Penguin 机器人实时协议诊断]`,
      `诊断编号: ${referenceId}`,
      `探测模式: 实网协议探测 (live)`,
      `平台: ${PLATFORM_SETUP_GUIDES[req.platform]?.displayName ?? PLATFORM_LABELS[req.platform]} (${req.platform})`,
      `机器人编号: ${effectiveBotId}`,
      ...(probe.identityLabel ? [`机器人身份: ${probe.identityLabel}`] : []),
      `结果: ${statusLabel} · ${title}`,
      `检查时间: ${checkedAt}`,
      ...steps.map(
        (s, i) => `${i + 1}. [${STEP_STATUS_LABELS[s.status]}] ${s.stageLabel}：${s.detail}`,
      ),
      ...(fixHint ? [`建议处理: ${fixHint}`] : []),
    ];

    const sanitized = sanitizeDiagnosticResult(
      {
        ok,
        platform: req.platform,
        botId: effectiveBotId,
        status,
        statusLabel,
        stage,
        stageLabel,
        title,
        summary,
        ...(fixHint ? { fixHint } : {}),
        checkedAt,
        referenceId,
        steps,
        copyText: lines.join("\n"),
        probeMode: "live",
        ...(probe.identityLabel
          ? { identityLabel: redactDiagnosticSecrets(probe.identityLabel, knownSecrets) }
          : {}),
      },
      knownSecrets,
    );

    this.botDiagnostics.set(effectiveKey, sanitized);
    if (effectiveKey !== key) {
      this.botDiagnostics.set(key, sanitized);
    }
    return sanitized;
  }

  /**
   * Remote-history-first message query for a scope:
   * - Feishu / Discord with an active live transport pull recent messages directly via platform API
   *   (`source: "remote"`, `coverage: "remote_recent"`).
   * - Otherwise falls back to opt-in server local DB (`source: "local_db"`, `coverage: "partial"`).
   */
  async getScopeHistory(
    scopeKey: string,
    opts: { limit?: number; sinceMs?: number; sinceSeq?: number; beforeSeq?: number } = {},
  ): Promise<WorldScopeMessagesResponse> {
    const trimmedKey = scopeKey.trim();
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 30)));
    const allBindings = this.deps.worldState.listBindings();
    const binding =
      allBindings.find((b) => b.enabled && b.scopeKey === trimmedKey) ??
      allBindings.find((b) => b.scopeKey === trimmedKey);
    const discovered = this.deps.worldState
      .listDiscoveredScopes()
      .find((d) => d.scopeKey === trimmedKey);

    const parsed = parseScopeKey(
      trimmedKey,
      binding?.platform ?? discovered?.platform ?? "qq",
      binding?.botId ?? discovered?.botId ?? "default",
      binding?.chatKind ?? discovered?.chatKind ?? "group",
    );
    const platform = binding?.platform ?? discovered?.platform ?? parsed.platform;
    const botId = binding?.botId ?? discovered?.botId ?? parsed.botId;
    const chatKind = binding?.chatKind ?? discovered?.chatKind ?? parsed.chatKind;

    const usesLocalCursorPagination =
      opts.sinceSeq !== undefined || opts.beforeSeq !== undefined;

    if (
      !usesLocalCursorPagination &&
      (platform === "feishu" || platform === "discord" || platform === "github") &&
      this.transportSupervisor.getTransport(platform, botId)
    ) {
      const remote = await this.transportSupervisor.fetchRemoteHistory(platform, botId, {
        scopeKey: trimmedKey,
        chatId: parsed.chatId,
        chatKind,
        ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
        limit,
      });
      if (remote.ok && remote.supported && remote.source === "remote") {
        const filtered =
          opts.sinceMs !== undefined
            ? remote.messages.filter((m) => m.createdAtMs >= opts.sinceMs!)
            : remote.messages;
        return {
          source: "remote",
          sourceLabel: "平台远端历史",
          coverage: "remote_recent",
          complete: false,
          scopeKey: trimmedKey,
          retained: true,
          count: filtered.length,
          messages: filtered,
          notice: remote.notice ?? "已通过平台远端历史接口获取最近消息。",
        };
      }
    }

    const queried = this.deps.messagingHistory.query(trimmedKey, {
      limit,
      ...(opts.sinceMs !== undefined ? { sinceMs: opts.sinceMs } : {}),
      ...(opts.sinceSeq !== undefined ? { sinceSeq: opts.sinceSeq } : {}),
      ...(opts.beforeSeq !== undefined ? { beforeSeq: opts.beforeSeq } : {}),
    });
    return {
      ...queried,
      source: "local_db",
      sourceLabel: queried.retained ? "本机局部记录" : "未开启记录",
      coverage: "partial",
      complete: false,
      ...(queried.retained
        ? {}
        : { notice: "当前空间未开启本机聊天记录，无法查看历史消息，请勿编造。" }),
    };
  }

  /**
   * Controlled single-scope binding management (for Agent natural-language rule updates).
   * Strict isolation guard: NEVER attaches a second distinct scope to an already-bound session;
   * automatically submits a real `viewVersion: 1` `cross_group_share` local approval instead.
   */
  manageScopeBinding(args: WorldManageBindingArgs): WorldManageBindingResult {
    const op = args.operation;
    const allBindings = this.deps.worldState.listBindings();
    const explicitName = args.bindingName?.trim();
    const explicitScope = args.scopeKey?.trim();

    const existing =
      (explicitName ? allBindings.find((b) => b.name === explicitName) : undefined) ??
      (explicitScope
        ? (args.sessionId
            ? allBindings.find(
                (b) => b.scopeKey === explicitScope && b.sessionId === args.sessionId && b.enabled,
              ) ??
              allBindings.find(
                (b) => b.scopeKey === explicitScope && b.sessionId === args.sessionId,
              )
            : undefined) ??
          allBindings.find((b) => b.scopeKey === explicitScope && b.enabled) ??
          allBindings.find((b) => b.scopeKey === explicitScope)
        : undefined);

    const checkCrossGroupGuard = (
      targetScopeKey: string,
      targetSessionId: string,
      targetChatKind: WorldChatKind,
    ): WorldManageBindingResult | null => {
      const otherBound = allBindings.find(
        (b) => b.enabled && b.sessionId === targetSessionId && b.scopeKey !== targetScopeKey,
      );
      if (!otherBound) return null;

      if (otherBound.chatKind === "private" || targetChatKind === "private") {
        return {
          ok: false,
          operation: op,
          code: "private_session_isolated",
          reason: "私聊会话严格隔离，不允许与其他群聊共享同一 AI 会话上下文。",
        };
      }

      const targetAlreadyBound = allBindings.some((b) => b.scopeKey === targetScopeKey);
      let approval: WorldApprovalRecord;
      if (targetAlreadyBound) {
        ({ approval } = this.requestCrossGroupShare(otherBound.scopeKey, {
          targetScopeKey,
          requestedBy: args.requestedBy?.trim() || "agent",
        }));
      } else {
        const parsedTarget = parseScopeKey(targetScopeKey, otherBound.platform, otherBound.botId, targetChatKind);
        const targetLabel = args.chatLabel?.trim() || parsedTarget.chatId;
        approval = this.deps.worldState.createApproval({
          kind: "cross_group_share",
          title: `跨群共享会话授权：${otherBound.chatLabel} ↔ ${targetLabel}`,
          summary: `请求将「${targetLabel}」接入已绑定「${otherBound.chatLabel}」的 AI 会话，涉及跨群共享上下文。`,
          impact: `批准后将创建独立共享会话并同步相关群挂载，绝不触碰任何私聊会话。`,
          sourceScopeKey: otherBound.scopeKey,
          targetScopeKey,
          sessionId: otherBound.sessionId,
          requestedBy: args.requestedBy?.trim() || "agent",
          payload: {
            sourceBindingName: otherBound.name,
            platform: parsedTarget.platform,
            botId: parsedTarget.botId,
          },
        });
        this.recordActivity({
          kind: "approval",
          status: "warning",
          platform: otherBound.platform,
          scopeKey: otherBound.scopeKey,
          chatLabel: otherBound.chatLabel,
          sessionId: otherBound.sessionId,
          summary: `已自动拦截跨群绑定并发起本机审批：「${otherBound.chatLabel}」↔「${targetLabel}」`,
          detail: approval.summary,
        });
        void this.maybeAutoDispatchApprovalCard(approval);
      }

      return {
        ok: false,
        operation: op,
        requiresApproval: true,
        approval,
        code: "cross_group_approval_required",
        reason: "该操作涉及跨群共享上下文，已自动发起本机审批，请在「本机审批」中确认。",
      };
    };

    if (op === "pause" || op === "resume" || op === "remove") {
      if (!existing) {
        return {
          ok: false,
          operation: op,
          code: "binding_not_found",
          reason: "未找到对应的空间挂载规则，请先调用 world_list_scopes 确认绑定名称或空间标识。",
        };
      }

      if (op === "resume") {
        const blocked = checkCrossGroupGuard(existing.scopeKey, existing.sessionId, existing.chatKind);
        if (blocked) return blocked;
        const updated = this.deps.worldState.patchBinding(existing.name, { enabled: true });
        this.sync();
        const summary = `已恢复「${existing.chatLabel}」的挂载规则（${existing.name}）。`;
        this.recordActivity({
          kind: "isolation",
          status: "ok",
          platform: existing.platform,
          scopeKey: existing.scopeKey,
          chatLabel: existing.chatLabel,
          sessionId: existing.sessionId,
          summary,
        });
        return { ok: true, operation: op, binding: updated, summary };
      }

      if (op === "pause") {
        const updated = this.deps.worldState.patchBinding(existing.name, { enabled: false });
        this.sync();
        const summary = `已暂停「${existing.chatLabel}」的挂载规则（${existing.name}）。`;
        this.recordActivity({
          kind: "isolation",
          status: "info",
          platform: existing.platform,
          scopeKey: existing.scopeKey,
          chatLabel: existing.chatLabel,
          sessionId: existing.sessionId,
          summary,
        });
        return { ok: true, operation: op, binding: updated, summary };
      }

      // remove
      const deleted = this.deps.worldState.deleteBinding(existing.name);
      const remaining = this.deps.worldState
        .listBindings()
        .filter((b) => b.scopeKey === existing.scopeKey);
      if (remaining.length === 0 && existing.retainHistory) {
        this.deps.messagingHistory.setPolicy(existing.scopeKey, { retain: false });
      }
      this.sync();
      const summary = `已移除「${existing.chatLabel}」的挂载规则（${existing.name}）。`;
      this.recordActivity({
        kind: "isolation",
        status: "info",
        platform: existing.platform,
        scopeKey: existing.scopeKey,
        chatLabel: existing.chatLabel,
        sessionId: existing.sessionId,
        summary,
      });
      return { ok: true, operation: op, binding: deleted, summary };
    }

    if (op === "update" || (op === "upsert" && existing)) {
      if (!existing) {
        return {
          ok: false,
          operation: op,
          code: "binding_not_found",
          reason: "未找到要更新的挂载规则，请先确认 scopeKey 或 bindingName。",
        };
      }
      const nextSessionId = args.sessionId?.trim() || existing.sessionId;
      const blocked = checkCrossGroupGuard(existing.scopeKey, nextSessionId, existing.chatKind);
      if (blocked) return blocked;

      const nextOn = args.on ?? existing.on;
      const nextObserve = args.observe ?? existing.observe;
      const nextBack = args.back ?? existing.back;
      const compat = this.checkCompatibility({
        platform: existing.platform,
        scopeKey: existing.scopeKey,
        chatKind: existing.chatKind,
        topicLabel: args.topicLabel ?? existing.topicLabel,
        on: nextOn,
        observe: nextObserve,
        back: nextBack,
      });
      if (compat.status === "incompatible") {
        return {
          ok: false,
          operation: op,
          code: compat.code,
          reason: compat.reason,
        };
      }

      const updated = this.deps.worldState.patchBinding(existing.name, {
        ...(args.sessionId?.trim() ? { sessionId: args.sessionId.trim() } : {}),
        ...(args.chatLabel?.trim() ? { chatLabel: args.chatLabel.trim() } : {}),
        ...(args.topicLabel !== undefined ? { topicLabel: args.topicLabel.trim() || null } : {}),
        ...(args.on !== undefined ? { on: args.on } : {}),
        ...(args.observe !== undefined ? { observe: args.observe } : {}),
        ...(args.back !== undefined ? { back: args.back } : {}),
        ...(args.emit !== undefined ? { emit: args.emit } : {}),
        ...(args.split !== undefined ? { split: args.split } : {}),
        ...(args.markdown !== undefined ? { markdown: args.markdown } : {}),
        ...(args.retainHistory !== undefined ? { retainHistory: args.retainHistory } : {}),
        ...(args.allowProactiveTool !== undefined
          ? { allowProactiveTool: args.allowProactiveTool }
          : {}),
        ...(args.syncDesktopOutput !== undefined
          ? { syncDesktopOutput: args.syncDesktopOutput }
          : {}),
      });
      if (args.retainHistory !== undefined) {
        this.deps.messagingHistory.setPolicy(existing.scopeKey, { retain: args.retainHistory });
      }
      this.sync();
      const summary = `已更新「${updated?.chatLabel ?? existing.chatLabel}」的挂载规则（on=${updated?.on ?? nextOn}, back=${updated?.back ?? nextBack}, retainHistory=${String(updated?.retainHistory ?? existing.retainHistory)}）。`;
      this.recordActivity({
        kind: "isolation",
        status: "ok",
        platform: existing.platform,
        scopeKey: existing.scopeKey,
        chatLabel: updated?.chatLabel ?? existing.chatLabel,
        sessionId: updated?.sessionId ?? existing.sessionId,
        summary,
      });
      return { ok: true, operation: op, binding: updated, summary };
    }

    // upsert (create brand-new binding)
    if (!explicitScope) {
      return {
        ok: false,
        operation: "upsert",
        code: "missing_scope_key",
        reason: "新建挂载规则必须提供 scopeKey。",
      };
    }
    const targetSessionId = args.sessionId?.trim();
    if (!targetSessionId) {
      return {
        ok: false,
        operation: "upsert",
        code: "missing_session_id",
        reason: "新建挂载规则必须指定目标 sessionId。",
      };
    }

    const discovered = this.deps.worldState
      .listDiscoveredScopes()
      .find((d) => d.scopeKey === explicitScope);
    const parsed = parseScopeKey(
      explicitScope,
      discovered?.platform ?? "qq",
      discovered?.botId ?? "default",
      discovered?.chatKind ?? "group",
    );
    const chatKind = discovered?.chatKind ?? parsed.chatKind;

    const blocked = checkCrossGroupGuard(explicitScope, targetSessionId, chatKind);
    if (blocked) return blocked;

    const onMode = args.on ?? "mention";
    const observe = args.observe ?? false;
    const backMode = args.back ?? "reply";
    const emitMode = args.emit ?? "final";
    const split = args.split ?? false;
    const markdown = args.markdown ?? true;
    const retainHistory = args.retainHistory ?? false;
    const chatLabel =
      args.chatLabel?.trim() ||
      discovered?.chatLabel ||
      `${PLATFORM_LABELS[parsed.platform]} ${chatKind === "private" ? "私聊" : "群聊"} ${parsed.chatId}`;
    const topicLabel = args.topicLabel?.trim() || discovered?.topicLabel;

    const compat = this.checkCompatibility({
      platform: parsed.platform,
      scopeKey: explicitScope,
      chatKind,
      ...(topicLabel ? { topicLabel } : {}),
      on: onMode,
      observe,
      back: backMode,
    });
    if (compat.status === "incompatible") {
      return {
        ok: false,
        operation: "upsert",
        code: compat.code,
        reason: compat.reason,
      };
    }

    const name = explicitName
      ? sanitizeSlug(explicitName)
      : sanitizeSlug(`${parsed.platform}-${parsed.chatId.slice(-8)}-${targetSessionId.slice(-6)}`);

    const created = this.deps.worldState.upsertBinding({
      name,
      scopeKey: explicitScope,
      sessionId: targetSessionId,
      botId: discovered?.botId ?? parsed.botId,
      platform: discovered?.platform ?? parsed.platform,
      chatKind,
      chatLabel,
      ...(topicLabel ? { topicLabel } : {}),
      on: onMode,
      observe,
      back: backMode,
      emit: emitMode,
      split,
      markdown,
      retainHistory,
      ...(args.allowProactiveTool !== undefined
        ? { allowProactiveTool: args.allowProactiveTool }
        : {}),
      ...(args.syncDesktopOutput !== undefined
        ? { syncDesktopOutput: args.syncDesktopOutput }
        : {}),
      enabled: true,
    });
    this.deps.worldState.deleteDiscoveredScope(explicitScope);
    this.deps.messagingHistory.setPolicy(explicitScope, { retain: retainHistory });
    this.sync();

    const summary = `已为「${created.chatLabel}」创建独立挂载规则（${created.name}）。`;
    this.recordActivity({
      kind: "isolation",
      status: "ok",
      platform: created.platform,
      scopeKey: created.scopeKey,
      chatLabel: created.chatLabel,
      sessionId: created.sessionId,
      summary,
    });
    return { ok: true, operation: "upsert", binding: created, summary };
  }

  /**
   * Executes a manifest-declared platform action for a scope after checking `buildScopeCapabilityMatrix`
   * and platform manifest declarations. Uses the live platform transport when active, or performs a
   * safe manifest-declared simulation in demo/offline mode.
   */
  async callScopeAction(args: WorldScopeActionArgs): Promise<WorldScopeActionResult> {
    const scopeKey = args.scopeKey.trim();
    const action = args.action.trim();
    const allBindings = this.deps.worldState.listBindings();
    const scopeBindings = allBindings.filter((b) => b.scopeKey === scopeKey);
    const primaryBinding = scopeBindings.find((b) => b.enabled) ?? scopeBindings[0];
    const discovered = this.deps.worldState
      .listDiscoveredScopes()
      .find((d) => d.scopeKey === scopeKey);

    const parsed = parseScopeKey(
      scopeKey,
      primaryBinding?.platform ?? discovered?.platform ?? "qq",
      primaryBinding?.botId ?? discovered?.botId ?? "default",
      primaryBinding?.chatKind ?? discovered?.chatKind ?? "group",
    );
    const platform = primaryBinding?.platform ?? discovered?.platform ?? parsed.platform;
    const botId = primaryBinding?.botId ?? discovered?.botId ?? parsed.botId;
    const chatKind = primaryBinding?.chatKind ?? discovered?.chatKind ?? parsed.chatKind;
    const chatLabel = primaryBinding?.chatLabel ?? discovered?.chatLabel ?? parsed.chatId;
    const topicLabel = primaryBinding?.topicLabel ?? discovered?.topicLabel;

    const historyPolicy = this.deps.messagingHistory.getPolicy(scopeKey);
    const localHistoryCount = this.deps.messagingHistory.countScope(scopeKey);
    const matrix = this.buildScopeCapabilityMatrix({
      platform,
      chatKind,
      ...(topicLabel ? { topicLabel } : {}),
      capabilities: {
        mentionOnly: primaryBinding ? primaryBinding.on === "mention" : true,
        observeAll: primaryBinding ? primaryBinding.on === "all" || primaryBinding.observe : false,
        proactiveSend: primaryBinding ? primaryBinding.enabled && primaryBinding.back === "send" : false,
        localHistoryEnabled: historyPolicy.retain || primaryBinding?.retainHistory === true,
        localHistoryCount,
      },
      ...(primaryBinding ? { binding: primaryBinding } : {}),
    });

    if (action === "github.pr.merge") {
      return {
        ok: false,
        status: "locked",
        action,
        scopeKey,
        errorCode: "approval_required",
        reason:
          "安全保护：合并 GitHub PR（github.pr.merge）必须经过本机审批确认，禁止直接调用。请通过 POST /api/world/approvals/github-pr-merge 或 world_request_action 提交审批。",
        unlockHint:
          '调用 world_request_action（action: "github_pr_merge"）或 POST /api/world/approvals/github-pr-merge 发起本机审批，由主人确认后再执行合并。',
      };
    }

    const manifest = this.getManifest(platform);
    const isBound = Boolean(primaryBinding && primaryBinding.enabled);
    const activeTransport = this.transportSupervisor.getTransport(platform, botId);
    const declared = new Set([
      ...manifest.requiredActions,
      ...manifest.optionalActions,
      ...manifest.platformSpecificActions,
      ...(platform === "discord" ? ["discord.commands.sync"] : []),
      ...(platform === "github"
        ? [
            "github.pr.files",
            "github.pr.checks",
            "github.pr.review",
            "github.pr.reviewers.request",
            "github.issue.create",
            "github.issue.state",
            "github.label.remove",
            "github.assignees.set",
            "github.discussion.answer",
          ]
        : []),
    ]);
    const matrixItem = matrix.find((item) => item.key === action);

    // Core Model Fix ②: when an active live transport is online for this account,
    // allow manifest-declared platform actions even on unbound scopes (still respecting
    // unsupported platform checks and group-only topic/thread creation rules).
    const canBypassUnboundViaTransport = !isBound && Boolean(activeTransport);

    if (matrixItem) {
      if (matrixItem.status === "unsupported") {
        return {
          ok: false,
          status: "unsupported",
          action,
          scopeKey,
          reason: matrixItem.reason,
          ...(matrixItem.unlockHint ? { unlockHint: matrixItem.unlockHint } : {}),
        };
      }
      if (matrixItem.status === "locked") {
        const allowViaLiveTransport =
          canBypassUnboundViaTransport &&
          (matrixItem.category === "platform" || declared.has(action)) &&
          !(action === "discord.thread.create" && chatKind !== "group") &&
          !(action === "telegram.topic.create" && chatKind !== "group");
        if (!allowViaLiveTransport) {
          return {
            ok: false,
            status: "locked",
            action,
            scopeKey,
            reason: matrixItem.reason,
            ...(matrixItem.unlockHint ? { unlockHint: matrixItem.unlockHint } : {}),
          };
        }
      }
    } else if (action === "telegram.topic.create") {
      if (platform !== "telegram" || chatKind !== "group") {
        return {
          ok: false,
          status: "unsupported",
          action,
          scopeKey,
          reason:
            platform !== "telegram"
              ? `平台「${PLATFORM_LABELS[platform]}」不支持创建 Telegram Forum 话题（telegram.topic.create）。`
              : "仅 Telegram 超级群聊支持创建 Forum 话题。",
        };
      }
      if (!isBound && !canBypassUnboundViaTransport) {
        return {
          ok: false,
          status: "locked",
          action,
          scopeKey,
          reason: "该 Telegram 群尚未关联启用的 AI 对话，暂无法创建话题。",
          unlockHint: "请先在「关联对话」中绑定并启用该 Telegram 群。",
        };
      }
    } else if (action === "discord.thread.create") {
      if (platform !== "discord" || chatKind !== "group") {
        return {
          ok: false,
          status: "unsupported",
          action,
          scopeKey,
          reason:
            platform !== "discord"
              ? `平台「${PLATFORM_LABELS[platform]}」不支持创建 Discord 子线程（discord.thread.create）。`
              : "仅 Discord 服务器频道支持创建子线程（Thread）。",
        };
      }
      if (!isBound && !canBypassUnboundViaTransport) {
        return {
          ok: false,
          status: "locked",
          action,
          scopeKey,
          reason: "该 Discord 频道尚未关联启用的 AI 对话，暂无法创建子线程。",
          unlockHint: "请先在「关联对话」中绑定并启用该 Discord 频道。",
        };
      }
    } else {
      if (!declared.has(action)) {
        return {
          ok: false,
          status: "unsupported",
          action,
          scopeKey,
          reason: `平台「${PLATFORM_LABELS[platform]}」未声明支持动作「${action}」。`,
          unlockHint: "请先调用 world_inspect_capabilities 查看该空间支持的能力列表。",
        };
      }
      if (!isBound && !canBypassUnboundViaTransport) {
        return {
          ok: false,
          status: "locked",
          action,
          scopeKey,
          reason: `当前空间尚未关联启用的 AI 对话，动作「${action}」暂未开通。`,
          unlockHint: "请先为该聊天关联并启用一个 AI 对话。",
        };
      }
    }

    // Allowed! Dispatch to live transport if active, otherwise perform safe demo simulation.
    if (activeTransport) {
      const res = await this.transportSupervisor.callAction(platform, botId, {
        scopeKey,
        chatId: parsed.chatId,
        chatKind,
        ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
        action,
        ...(args.args ? { args: args.args } : {}),
        ...(args.eventId ? { eventId: args.eventId } : {}),
      });
      if (res.ok && res.result && platform === "qq" && action === "qq.group.state") {
        this.recordQQBotStatePermissions(scopeKey, res.result);
      }
      if (
        res.ok &&
        res.result &&
        (action === "telegram.topic.create" || action === "discord.thread.create")
      ) {
        const createdScopeKey = asNonEmptyString(res.result.scopeKey);
        if (createdScopeKey) {
          const createdTopicLabel =
            asNonEmptyString(res.result.name) ??
            asNonEmptyString(args.args?.name ?? args.args?.title);
          this.deps.worldState.upsertDiscoveredScope({
            scopeKey: createdScopeKey,
            platform,
            botId,
            chatKind: "group",
            chatLabel,
            ...(createdTopicLabel ? { topicLabel: createdTopicLabel } : {}),
            whitelistHint: DEFAULT_WHITELIST_HINT,
            seenAt: new Date(this.now()).toISOString(),
          });
        }
      }
      this.recordActivity({
        kind: "action",
        status: res.ok ? "ok" : "error",
        platform,
        scopeKey,
        chatLabel,
        ...(primaryBinding ? { sessionId: primaryBinding.sessionId } : {}),
        summary: res.ok
          ? `已在 ${PLATFORM_LABELS[platform]}「${chatLabel}」执行平台动作：${action}`
          : `在 ${PLATFORM_LABELS[platform]}「${chatLabel}」执行动作 ${action} 失败`,
        ...(res.errorMessage ? { detail: res.errorMessage } : {}),
      });
      return {
        ok: res.ok,
        status: "allowed",
        action,
        scopeKey,
        viaTransport: true,
        ...(res.result ? { result: res.result } : {}),
        ...(res.errorCode ? { errorCode: res.errorCode } : {}),
        reason: res.ok
          ? `已通过实时平台通道执行动作「${action}」。`
          : (res.errorMessage ?? `平台动作「${action}」执行失败。`),
      };
    }

    // Demo / offline mode safe simulation
    let result: Record<string, unknown>;
    if (action === "qq.group.state") {
      result = {
        simulated: true,
        action,
        scopeKey,
        chatId: parsed.chatId,
        receiveMode: primaryBinding?.on ?? "off",
        proactiveSend: primaryBinding?.back === "send",
        observe: primaryBinding?.observe ?? false,
        enabled: Boolean(primaryBinding?.enabled),
      };
    } else {
      result = {
        simulated: true,
        action,
        scopeKey,
        ...(args.eventId ? { eventId: args.eventId } : {}),
        args: args.args ?? {},
      };
    }

    this.recordActivity({
      kind: "action",
      status: "ok",
      platform,
      scopeKey,
      chatLabel,
      ...(primaryBinding ? { sessionId: primaryBinding.sessionId } : {}),
      summary: `已在 ${PLATFORM_LABELS[platform]}「${chatLabel}」执行平台动作：${action}（演示模式）`,
    });

    return {
      ok: true,
      status: "allowed",
      action,
      scopeKey,
      viaTransport: false,
      result,
      reason: `已在演示模式下完成平台动作「${action}」。`,
    };
  }

  /** Evaluates Platform & Consumer Manifest compatibility for a binding or event specification. */
  checkCompatibility(input: BindingCompatibilityInput): WorldCompatibilityResult {
    return checkBindingCompatibility(input, this.worldMod);
  }

  /**
   * Side-Effect-Free Routing & Capability Explain (Contract 3):
   * Pure evaluation with ZERO DB writes, ZERO inbox mutations, ZERO model tasks, ZERO sends.
   */
  explainEvent(input: WorldExplainRequest): WorldExplainResponse {
    return evaluateExplain(
      input,
      {
        bindings: this.deps.worldState.listBindings(),
        accounts: this.deps.worldState.listAccounts(),
        isHistoryRetained: (scopeKey) => this.deps.messagingHistory.getPolicy(scopeKey).retain,
      },
      this.worldMod,
    );
  }

  /**
   * Resolves a Telegram/Discord DM scope owned by an authorized trusted controller so
   * native interactive approval button cards can be pushed directly to the owner's phone.
   */
  private resolveAutoApprovalCardTargetScope(approval: WorldApprovalRecord): string | null {
    const payloadPlatform = isWorldPlatform(approval.payload.platform)
      ? approval.payload.platform
      : undefined;
    const payloadBotId = asNonEmptyString(approval.payload.botId);
    const sourceParsed = approval.sourceScopeKey
      ? parseScopeKey(approval.sourceScopeKey, payloadPlatform ?? "qq", payloadBotId ?? "default")
      : null;
    const preferredPlatform = payloadPlatform ?? sourceParsed?.platform;
    const preferredBotId = payloadBotId ?? sourceParsed?.botId;

    const allBindings = this.deps.worldState.listBindings();
    const allAccounts = this.deps.worldState.listAccounts().filter((a) => a.enabled);

    const candidateBots: Array<{ platform: "telegram" | "discord"; botId: string }> = [];
    if (
      (preferredPlatform === "telegram" || preferredPlatform === "discord") &&
      preferredBotId
    ) {
      candidateBots.push({ platform: preferredPlatform, botId: preferredBotId });
    }
    for (const acc of allAccounts) {
      if (acc.platform !== "telegram" && acc.platform !== "discord") continue;
      if (!candidateBots.some((b) => b.platform === acc.platform && b.botId === acc.botId)) {
        candidateBots.push({ platform: acc.platform, botId: acc.botId });
      }
    }

    for (const bot of candidateBots) {
      const controllers = this.listBotControllers(bot.platform, bot.botId);
      if (controllers.length === 0) continue;

      // 1. Prefer a controller's explicitly recorded private DM scopeKey on Telegram/Discord.
      for (const ctrl of controllers) {
        if (ctrl.sourceScopeKey) {
          const parsed = parseScopeKey(ctrl.sourceScopeKey, bot.platform, bot.botId);
          if (
            (parsed.platform === "telegram" || parsed.platform === "discord") &&
            parsed.chatKind === "private"
          ) {
            return ctrl.sourceScopeKey;
          }
        }
      }

      // 2. Match an existing enabled private DM binding for this bot and trusted controller.
      const dmBinding = allBindings.find((b) => {
        if (!b.enabled || b.platform !== bot.platform || b.botId !== bot.botId || b.chatKind !== "private") {
          return false;
        }
        const parsed = parseScopeKey(b.scopeKey, b.platform, b.botId, "private");
        return controllers.some((c) => c.senderId === parsed.chatId);
      });
      if (dmBinding) return dmBinding.scopeKey;

      // 3. For Telegram, numeric senderId IS the private DM chat_id when a live transport is active.
      if (bot.platform === "telegram" && this.transportSupervisor.getTransport("telegram", bot.botId)) {
        const numericCtrl = controllers.find((c) => /^-?\d+$/.test(c.senderId.trim()));
        if (numericCtrl) {
          return `telegram/${bot.botId}/private/${numericCtrl.senderId.trim()}`;
        }
      }
    }

    return null;
  }

  /**
   * Dispatches a native interactive approval card with Approve / Reject buttons
   * (Telegram `inline_keyboard` or Discord Action Row `components`).
   */
  async dispatchNativeApprovalCard(
    approval: WorldApprovalRecord,
    opts?: { targetScopeKey?: string },
  ): Promise<WorldNativeApprovalCardResult> {
    const targetScopeKey =
      opts?.targetScopeKey?.trim() || this.resolveAutoApprovalCardTargetScope(approval);
    if (!targetScopeKey) {
      return {
        ok: false,
        dispatched: false,
        reason: "未找到可用的 Telegram 或 Discord 私聊/目标空间，无法发送原生交互审批卡片。",
      };
    }

    const firstSeg = targetScopeKey.split("/")[0];
    if (firstSeg !== "telegram" && firstSeg !== "discord") {
      return {
        ok: false,
        dispatched: false,
        scopeKey: targetScopeKey,
        reason: `原生交互审批按钮卡片仅支持 Telegram 或 Discord 空间（当前目标：${targetScopeKey}）。`,
      };
    }

    const parsed = parseScopeKey(targetScopeKey, firstSeg);
    const existingBinding = this.deps.worldState
      .listBindings()
      .find((b) => b.enabled && b.scopeKey === targetScopeKey);
    const nowIso = new Date(this.now()).toISOString();
    const cardBinding: WorldBindingRecord = existingBinding ?? {
      name: `approval-card:${parsed.platform}:${parsed.botId}`,
      scopeKey: targetScopeKey,
      sessionId: approval.sessionId ?? "approval_card",
      botId: parsed.botId,
      platform: parsed.platform,
      chatKind: parsed.chatKind,
      chatLabel:
        parsed.chatKind === "private"
          ? `${PLATFORM_LABELS[parsed.platform]} 私聊`
          : `${PLATFORM_LABELS[parsed.platform]} 群聊 ${parsed.chatId}`,
      ...(parsed.threadId ? { topicLabel: parsed.threadId } : {}),
      on: "off",
      observe: false,
      back: "send",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: this.deps.messagingHistory.getPolicy(targetScopeKey).retain,
      allowProactiveTool: true,
      syncDesktopOutput: false,
      enabled: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const version = approval.viewVersion ?? 1;
    const buttons: WorldOutboundButton[][] = [
      [
        {
          label: "✅ 批准",
          callbackData: `world_appr:approve:${approval.id}:v${version}`,
          style: "success",
        },
        {
          label: "❌ 拒绝",
          callbackData: `world_appr:reject:${approval.id}:v${version}`,
          style: "danger",
        },
      ],
    ];

    const cardText = [
      `🔐 本机审批确认（${approval.kindLabel} · v${version}）`,
      `标题：${approval.title}`,
      `摘要：${approval.summary}`,
      `影响：${approval.impact}`,
      `审批编号：${approval.id}`,
    ].join("\n");

    const receipt = await this.deliverOutbound({
      binding: cardBinding,
      chatId: parsed.chatId,
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      text: cardText,
      markdown: true,
      lease: null,
      buttons,
      activitySummary: `已向 ${PLATFORM_LABELS[parsed.platform]}「${cardBinding.chatLabel}」推送原生审批按钮卡片`,
    });

    if (receipt.transportDelivered === false) {
      return {
        ok: false,
        dispatched: false,
        scopeKey: targetScopeKey,
        platform: parsed.platform,
        receipt,
        reason: receipt.transportError ?? "原生审批卡片发送失败。",
      };
    }

    if (receipt.remoteMessageId) {
      const list = this.approvalCardMessages.get(approval.id) ?? [];
      list.push({
        platform: firstSeg,
        botId: parsed.botId,
        scopeKey: targetScopeKey,
        chatKind: parsed.chatKind,
        chatId: parsed.chatId,
        ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
        messageId: receipt.remoteMessageId,
      });
      this.approvalCardMessages.set(approval.id, list);
    }

    return {
      ok: true,
      dispatched: true,
      scopeKey: targetScopeKey,
      platform: parsed.platform,
      ...(receipt.remoteMessageId ? { messageId: receipt.remoteMessageId } : {}),
      receipt,
      reason: "已推送原生交互审批卡片。",
    };
  }

  private async maybeAutoDispatchApprovalCard(approval: WorldApprovalRecord): Promise<void> {
    if (approval.status !== "pending") return;
    const targetScopeKey = this.resolveAutoApprovalCardTargetScope(approval);
    if (!targetScopeKey) return;
    const firstSeg = targetScopeKey.split("/")[0];
    if (firstSeg !== "telegram" && firstSeg !== "discord") return;
    const parsed = parseScopeKey(targetScopeKey, firstSeg);
    // Auto-push only when a live Telegram/Discord transport is online so offline/demo tests stay deterministic.
    if (!this.transportSupervisor.getTransport(firstSeg, parsed.botId)) return;
    try {
      await this.dispatchNativeApprovalCard(approval, { targetScopeKey });
    } catch (err) {
      this.log(
        `[world] auto approval card dispatch failed for ${approval.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async updateDispatchedApprovalCards(
    approval: WorldApprovalRecord,
    effect: WorldApprovalEffect | undefined,
    extraCard?: TrackedApprovalCard,
  ): Promise<void> {
    const tracked = [...(this.approvalCardMessages.get(approval.id) ?? [])];
    if (
      extraCard &&
      !tracked.some(
        (c) =>
          c.platform === extraCard.platform &&
          c.botId === extraCard.botId &&
          c.chatId === extraCard.chatId &&
          c.messageId === extraCard.messageId,
      )
    ) {
      tracked.push(extraCard);
    }
    if (tracked.length === 0) return;

    const statusLine =
      approval.status === "approved"
        ? `✅ 已批准：${approval.title}`
        : `❌ 已拒绝：${approval.title}`;
    const updatedText = [
      statusLine,
      ...(approval.resolvedBy ? [`处理人：${approval.resolvedBy}`] : []),
      ...(effect?.summary ? [`结果：${effect.summary}`] : []),
      `审批编号：${approval.id}（v${approval.viewVersion ?? 1}）`,
    ].join("\n");

    for (const card of tracked) {
      if (!this.transportSupervisor.getTransport(card.platform, card.botId)) continue;
      const action =
        card.platform === "telegram" ? "telegram.message.edit" : "discord.message.edit";
      try {
        await this.transportSupervisor.callAction(card.platform, card.botId, {
          scopeKey: card.scopeKey,
          chatId: card.chatId,
          chatKind: card.chatKind,
          ...(card.threadId ? { threadId: card.threadId } : {}),
          action,
          args: {
            messageId: card.messageId,
            text: updatedText,
            clearButtons: true,
          },
          eventId: card.messageId,
        });
      } catch (err) {
        this.log(
          `[world] failed to edit approval card (${card.platform}:${card.messageId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    this.approvalCardMessages.delete(approval.id);
  }

  /**
   * Guarded approval resolution with interactionId idempotency & viewVersion optimistic concurrency.
   * Shared by HTTP `/api/world/approvals/:id/resolve`, structured `interaction.created` callbacks,
   * and text fallback commands (`/confirm`, `/approve`, `/reject`).
   */
  async resolveApprovalWithGuard(
    id: string,
    input: {
      decision: "approved" | "rejected";
      resolvedBy: string;
      note?: string;
      viewVersion?: number;
      interactionId?: string;
    },
  ): Promise<WorldResolveGuardedOutcome> {
    const guarded: ResolveApprovalGuardedResult = this.deps.worldState.resolveApprovalGuarded(
      id,
      input,
    );
    if (guarded.status === "not_found") return { status: "not_found" };
    if (guarded.status === "duplicate") {
      return {
        status: "duplicate",
        approval: guarded.approval,
        ...(guarded.cachedEffect ? { effect: guarded.cachedEffect } : {}),
      };
    }
    if (guarded.status === "stale_view") {
      return guarded;
    }
    if (guarded.status === "already_resolved") {
      return guarded;
    }
    const effect = await this.executeApproval(guarded.approval);
    if (input.interactionId) {
      this.deps.worldState.recordInteractionReceipt(
        input.interactionId,
        guarded.approval.id,
        input.decision,
        effect,
      );
    }
    this.recordActivity({
      kind: "approval",
      status: guarded.approval.status === "approved" ? "ok" : "info",
      ...(guarded.approval.sourceScopeKey ? { scopeKey: guarded.approval.sourceScopeKey } : {}),
      ...(effect.newSessionId ?? guarded.approval.sessionId
        ? { sessionId: effect.newSessionId ?? guarded.approval.sessionId }
        : {}),
      summary: `审批已${guarded.approval.status === "approved" ? "批准" : "拒绝"}：${guarded.approval.title}`,
      detail: effect.summary,
    });
    await this.updateDispatchedApprovalCards(guarded.approval, effect);
    return {
      status: "accepted",
      approval: guarded.approval,
      effect,
    };
  }

  // ---- Mid-Turn Abort (`/stop`), Session Relay (`relaySession`), Active Sessions Summary & Interactive Questions ----

  /**
   * Aborts the currently running task for `scopeKey` (or explicit `opts.sessionId`) without destroying
   * the underlying Session or losing its conversation context, releasing the per-session FIFO lock promptly.
   */
  async abortScopeTurn(
    scopeKey: string,
    opts?: { sessionId?: string; actor?: string; reason?: string },
  ): Promise<WorldStopTurnResult> {
    const trimmedScope = scopeKey.trim();
    const allBindings = this.deps.worldState.listBindings();
    const enabledForScope = this.prioritizeExactPassThroughBindings(
      allBindings.filter((b) => b.enabled && b.scopeKey === trimmedScope),
    );

    let targetSessionId = opts?.sessionId?.trim() || enabledForScope[0]?.sessionId;
    if (!targetSessionId && trimmedScope) {
      for (const turn of this.activeTurnsBySession.values()) {
        if (turn.scopeKey === trimmedScope) {
          targetSessionId = turn.sessionId;
          break;
        }
      }
    }
    if (!targetSessionId && trimmedScope) {
      const firstSeg = trimmedScope.split("/")[0];
      if (isWorldPlatform(firstSeg)) {
        const parsed = parseScopeKey(trimmedScope, firstSeg);
        const acc = this.deps.worldState
          .listAccounts()
          .find((a) => a.enabled && a.platform === parsed.platform && a.botId === parsed.botId);
        const accSessionId = acc?.accountSessionId ?? asNonEmptyString(acc?.config?.accountSessionId);
        if (accSessionId) targetSessionId = accSessionId;
      }
    }
    if (!targetSessionId && trimmedScope) {
      targetSessionId = allBindings.find((b) => b.scopeKey === trimmedScope)?.sessionId;
    }

    if (!targetSessionId) {
      return {
        ok: true,
        scopeKey: trimmedScope,
        aborted: false,
        summary: "当前空间尚未绑定活跃会话，暂无可中止的任务。",
      };
    }

    const activeTurn = this.activeTurnsBySession.get(targetSessionId);
    let runnerAborted = false;
    try {
      runnerAborted = Boolean(this.deps.runner.abortTask?.(targetSessionId));
    } catch (err) {
      this.log(
        `[world] runner.abortTask failed for session=${targetSessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const hadActiveTurn = Boolean(activeTurn && !activeTurn.aborted);
    if (activeTurn) {
      activeTurn.aborted = true;
      try {
        activeTurn.forceFinish();
      } catch {
        // ignore cleanup error
      }
    }

    const aborted = runnerAborted || hadActiveTurn;
    const effectiveScope = trimmedScope || activeTurn?.scopeKey || "";
    const firstSeg = effectiveScope.split("/")[0];
    const platform = isWorldPlatform(firstSeg) ? firstSeg : undefined;
    const summary = aborted
      ? `⏹ 已中止当前正在执行的任务（会话 ${targetSessionId}），会话上下文已完整保留，您可以直接发送下一条消息。`
      : `当前会话（${targetSessionId}）没有正在执行的任务。`;

    this.recordActivity({
      kind: "action",
      status: aborted ? "warning" : "info",
      ...(platform ? { platform } : {}),
      ...(effectiveScope ? { scopeKey: effectiveScope } : {}),
      sessionId: targetSessionId,
      summary: aborted
        ? `已中止会话 ${targetSessionId} 的进行中任务${opts?.actor ? `（操作人：${opts.actor}）` : ""}`
        : `收到中止指令，但会话 ${targetSessionId} 当前处于空闲状态`,
      ...(opts?.reason ? { detail: opts.reason } : {}),
    });

    return {
      ok: true,
      scopeKey: effectiveScope,
      sessionId: targetSessionId,
      aborted,
      summary,
    };
  }

  /**
   * Relays (migrates) a bound Session cleanly from `fromScopeKey` to `toScopeKey`:
   * unbinds source, binds target to the exact same `sessionId` preserving settings, syncs runtime,
   * and best-effort notifies both scopes with honest delivery outcomes.
   */
  async relaySession(args: {
    fromScopeKey: string;
    toScopeKey: string;
    force?: boolean;
    actor?: string;
  }): Promise<WorldRelaySessionResult> {
    const fromScopeKey = args.fromScopeKey.trim();
    const toScopeKey = args.toScopeKey.trim();

    const validateScopeKey = (sk: string, label: string): ParsedScopeKey => {
      if (!sk) {
        throw new WorldControllerError(400, "invalid_scope_key", `${label}不能为空。`);
      }
      const parts = sk.split("/").filter(Boolean);
      const prefix = parts[0];
      if (!isWorldPlatform(prefix) || parts.length < 3) {
        throw new WorldControllerError(
          400,
          "invalid_scope_key",
          `${label}格式无效（${sk}），必须以有效平台前缀开头（如 telegram/bot/private/123）。`,
        );
      }
      return parseScopeKey(sk, prefix);
    };

    const parsedFrom = validateScopeKey(fromScopeKey, "源空间 scopeKey");
    const parsedTo = validateScopeKey(toScopeKey, "目标空间 scopeKey");

    if (fromScopeKey === toScopeKey) {
      throw new WorldControllerError(
        400,
        "same_scope_key",
        "源空间与目标空间完全相同，无需进行会话接力迁移。",
      );
    }

    const allBindings = this.deps.worldState.listBindings();
    const sourceBindings = allBindings.filter((b) => b.enabled && b.scopeKey === fromScopeKey);
    if (sourceBindings.length === 0) {
      throw new WorldControllerError(
        404,
        "source_binding_not_found",
        `源空间「${fromScopeKey}」未找到已启用的会话绑定，无法发起接力迁移。`,
      );
    }

    const primarySource = this.prioritizeExactPassThroughBindings(sourceBindings)[0]!;
    const sessionId = primarySource.sessionId;

    const targetBindings = allBindings.filter((b) => b.enabled && b.scopeKey === toScopeKey);
    const conflictingTargets = targetBindings.filter((b) => b.sessionId !== sessionId);
    if (conflictingTargets.length > 0 && !args.force) {
      throw new WorldControllerError(
        409,
        "target_scope_occupied",
        `目标空间「${toScopeKey}」已绑定到其他会话（${conflictingTargets[0]!.sessionId}）。如需强制接管，请指定 force: true。`,
      );
    }

    const removedBindingNames: string[] = [];
    if (conflictingTargets.length > 0 && args.force) {
      for (const conflict of conflictingTargets) {
        this.deps.worldState.deleteBinding(conflict.name);
        removedBindingNames.push(conflict.name);
      }
    }

    for (const src of sourceBindings) {
      this.deps.worldState.deleteBinding(src.name);
      removedBindingNames.push(src.name);
    }

    const existingTargetMeta =
      targetBindings[0] ?? allBindings.find((b) => b.scopeKey === toScopeKey);
    const discoveredTarget = this.deps.worldState
      .listDiscoveredScopes()
      .find((d) => d.scopeKey === toScopeKey);
    const toChatLabel =
      existingTargetMeta?.chatLabel ??
      discoveredTarget?.chatLabel ??
      (parsedTo.platform === "github"
        ? parsedTo.chatId
        : parsedTo.chatKind === "private"
          ? `${PLATFORM_LABELS[parsedTo.platform]} 私聊`
          : `${PLATFORM_LABELS[parsedTo.platform]} 群聊 ${parsedTo.chatId}`);
    const toTopicLabel =
      existingTargetMeta?.topicLabel ?? discoveredTarget?.topicLabel ?? parsedTo.threadId;

    const existingSameSessionOnTarget = targetBindings.find((b) => b.sessionId === sessionId);
    const createdBindingName =
      existingSameSessionOnTarget?.name ??
      sanitizeSlug(
        `relay-${parsedTo.platform}-${parsedTo.botId}-${parsedTo.chatId}-${sessionId.slice(-6)}`,
      );

    const createdBinding = this.deps.worldState.upsertBinding({
      name: createdBindingName,
      scopeKey: toScopeKey,
      sessionId,
      botId: parsedTo.botId,
      platform: parsedTo.platform,
      chatKind: existingTargetMeta?.chatKind ?? discoveredTarget?.chatKind ?? parsedTo.chatKind,
      chatLabel: toChatLabel,
      ...(toTopicLabel ? { topicLabel: toTopicLabel } : {}),
      on: primarySource.on,
      observe: primarySource.observe,
      back: primarySource.back,
      emit: primarySource.emit,
      split: primarySource.split,
      markdown: primarySource.markdown,
      retainHistory: primarySource.retainHistory,
      ...(primarySource.allowProactiveTool !== undefined
        ? { allowProactiveTool: primarySource.allowProactiveTool }
        : {}),
      ...(primarySource.syncDesktopOutput !== undefined
        ? { syncDesktopOutput: primarySource.syncDesktopOutput }
        : {}),
      enabled: true,
    });
    this.deps.worldState.deleteDiscoveredScope(toScopeKey);
    this.sync();

    const fromLabel = primarySource.chatLabel || fromScopeKey;
    const toLabel = createdBinding.chatLabel || toScopeKey;
    const notifiedScopes: Array<{ scopeKey: string; delivered: boolean; reason?: string }> = [];

    const notifyOne = async (
      targetScope: string,
      bindingForSend: WorldBindingRecord,
      parsedScope: ParsedScopeKey,
      text: string,
    ) => {
      const perms = this.scopePlatformPermissions.get(targetScope);
      if (perms?.proactiveSend === false) {
        notifiedScopes.push({
          scopeKey: targetScope,
          delivered: false,
          reason: "平台侧未开通主动发消息权限",
        });
        return;
      }
      try {
        const receipt = await this.deliverOutbound({
          binding: bindingForSend,
          chatId: parsedScope.chatId,
          ...(parsedScope.threadId ? { threadId: parsedScope.threadId } : {}),
          text,
          markdown: bindingForSend.markdown,
          lease: null,
          activitySummary: `已向 ${PLATFORM_LABELS[bindingForSend.platform]}「${bindingForSend.chatLabel}」发送会话接力通知`,
        });
        if (receipt.transportDelivered === false) {
          notifiedScopes.push({
            scopeKey: targetScope,
            delivered: false,
            reason: receipt.transportError ?? "transport_send_failed",
          });
        } else {
          notifiedScopes.push({ scopeKey: targetScope, delivered: true });
        }
      } catch (err) {
        notifiedScopes.push({
          scopeKey: targetScope,
          delivered: false,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    };

    await notifyOne(
      fromScopeKey,
      primarySource,
      parsedFrom,
      `📋 本会话已接力迁移至「${toLabel}」，后续对话将在目标空间继续。`,
    );
    await notifyOne(
      toScopeKey,
      createdBinding,
      parsedTo,
      `📋 已接力来自「${fromLabel}」的会话上下文（原聊天历史保留在源空间，AI 记忆已无缝衔接）。`,
    );

    const summary = `已将会话 ${sessionId} 从「${fromLabel}」（${fromScopeKey}）接力迁移至「${toLabel}」（${toScopeKey}）。`;
    this.recordActivity({
      kind: "isolation",
      status: "ok",
      platform: createdBinding.platform,
      scopeKey: toScopeKey,
      chatLabel: toLabel,
      sessionId,
      summary: `${summary}${args.actor ? `（操作人：${args.actor}）` : ""}`,
    });

    return {
      ok: true,
      fromScopeKey,
      toScopeKey,
      sessionId,
      removedBindingNames,
      createdBindingName,
      notifiedScopes,
      summary,
    };
  }

  /**
   * Lists all enabled scope-to-session bindings enriched with Pass-Through state, active turn status,
   * Worker metadata, and global Worker/queue counters.
   */
  listActiveSessionsSummary(filter?: {
    accountName?: string;
    platform?: WorldPlatform;
    botId?: string;
  }): WorldActiveSessionsSummary {
    const accounts = this.deps.worldState.listAccounts();
    const accountByBot = new Map<string, WorldAccountRecord>();
    for (const acc of accounts) {
      const k = `${acc.platform}:${acc.botId}`;
      if (!accountByBot.has(k) || acc.enabled) {
        accountByBot.set(k, acc);
      }
    }

    let filterPlatform = filter?.platform;
    let filterBotId = filter?.botId?.trim() || undefined;
    if (filter?.accountName?.trim()) {
      const acc = this.deps.worldState.findAccount(filter.accountName.trim());
      if (acc) {
        filterPlatform = acc.platform;
        filterBotId = acc.botId;
      } else {
        return {
          sessions: [],
          activeWorkerCount: this.listWorkerRuns({ status: "running" }).length,
          maxConcurrentWorkers: this.maxConcurrentWorkers,
          queuedDispatchCount: this.queuedDispatchCount,
        };
      }
    }

    const workers = this.listWorkerRuns();
    const workerBySession = new Map<string, WorldWorkerRunView>();
    const workerByScope = new Map<string, WorldWorkerRunView>();
    for (const w of workers) {
      if (!workerBySession.has(w.sessionId)) workerBySession.set(w.sessionId, w);
      if (!workerByScope.has(w.scopeKey) || w.status === "running") {
        workerByScope.set(w.scopeKey, w);
      }
    }

    const nowMs = this.now();
    const enabledBindings = this.deps.worldState
      .listBindings()
      .filter((b) => {
        if (!b.enabled) return false;
        if (filterPlatform && b.platform !== filterPlatform) return false;
        if (filterBotId && b.botId !== filterBotId) return false;
        return true;
      });

    const sessions: WorldActiveSessionSummaryItem[] = enabledBindings.map((b) => {
      const acc = accountByBot.get(`${b.platform}:${b.botId}`);
      const accGranularity = acc
        ? (acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity))
        : "per_channel";
      const accSessionId = acc
        ? (acc.accountSessionId ?? asNonEmptyString(acc.config.accountSessionId))
        : undefined;
      const isPassThrough = Boolean(
        acc && accGranularity === "per_account" && accSessionId && b.sessionId !== accSessionId,
      );
      const turn = this.activeTurnsBySession.get(b.sessionId);
      const running = Boolean(turn && !turn.aborted);
      const worker = workerBySession.get(b.sessionId) ?? workerByScope.get(b.scopeKey);
      return {
        bindingName: b.name,
        scopeKey: b.scopeKey,
        sessionId: b.sessionId,
        platform: b.platform,
        platformLabel: PLATFORM_LABELS[b.platform],
        botId: b.botId,
        chatKind: b.chatKind,
        chatLabel: b.chatLabel,
        ...(b.topicLabel ? { topicLabel: b.topicLabel } : {}),
        on: b.on,
        back: b.back,
        isPassThrough,
        activeTurn: running,
        ...(running && turn
          ? {
              activeTurnElapsedMs: Math.max(0, nowMs - turn.startedAtMs),
              activeTurnStepCount: turn.stepCount,
              ...(turn.lastTool ? { activeTurnLastTool: turn.lastTool } : {}),
            }
          : {}),
        ...(worker
          ? {
              workerStatus: worker.status,
              ...(worker.branch ? { workerBranch: worker.branch } : {}),
              ...(worker.prUrl ? { prUrl: worker.prUrl } : {}),
            }
          : {}),
      };
    });

    const activeWorkerCount = workers.filter((w) => w.status === "running").length;
    return {
      sessions,
      activeWorkerCount,
      maxConcurrentWorkers: this.maxConcurrentWorkers,
      queuedDispatchCount: this.queuedDispatchCount,
    };
  }

  /**
   * Lists persisted interactive questions (`world_ask_user`).
   */
  listQuestions(filter?: { scopeKey?: string; status?: WorldQuestionStatus }): WorldQuestionRecord[] {
    return this.deps.worldState.listQuestions(filter);
  }

  /**
   * Sends a generic interactive question (2–4 options) to any World scope:
   * - Telegram / Discord: native button rows (`callbackData: "wask:<qid>:<optId>"`, <= 40 bytes)
   * - QQ / GitHub / WeChat / Feishu: cleanly numbered plain-Chinese text prompt
   * Persists in `world_questions` for crash-safe tracking and answer correlation.
   */
  async askUser(args: WorldAskUserArgs): Promise<WorldAskUserResult> {
    const scopeKey = args.scopeKey.trim();
    if (!scopeKey) {
      throw new WorldControllerError(400, "invalid_scope_key", "scopeKey 不能为空。");
    }
    const firstSeg = scopeKey.split("/")[0];
    if (!isWorldPlatform(firstSeg)) {
      throw new WorldControllerError(
        400,
        "invalid_scope_key",
        `无效的平台 scopeKey：${scopeKey}`,
      );
    }
    const question = args.question.trim();
    if (!question) {
      throw new WorldControllerError(400, "invalid_question", "提问内容（question）不能为空。");
    }
    if (!Array.isArray(args.options) || args.options.length < 2 || args.options.length > 4) {
      throw new WorldControllerError(
        400,
        "invalid_question_options",
        "交互式提问必须提供 2 至 4 个选项。",
      );
    }

    const usedIds = new Set<string>();
    const normalizedOptions: WorldQuestionOption[] = args.options.map((raw, idx) => {
      const label = typeof raw?.label === "string" ? raw.label.trim() : "";
      if (!label) {
        throw new WorldControllerError(
          400,
          "invalid_question_options",
          `第 ${idx + 1} 个选项缺少有效文本（label）。`,
        );
      }
      let id =
        typeof raw?.id === "string" && /^[A-Za-z0-9_-]{1,16}$/.test(raw.id.trim())
          ? raw.id.trim()
          : `opt${idx + 1}`;
      if (usedIds.has(id)) {
        id = `opt${idx + 1}`;
      }
      usedIds.add(id);
      const description =
        typeof raw?.description === "string" && raw.description.trim()
          ? raw.description.trim()
          : undefined;
      return {
        id,
        label,
        ...(description ? { description } : {}),
      };
    });

    const timeoutSec = Math.max(
      30,
      Math.min(
        3600,
        Math.floor(
          typeof args.timeoutSec === "number" && Number.isFinite(args.timeoutSec)
            ? args.timeoutSec
            : 600,
        ),
      ),
    );
    const nowMs = this.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + timeoutSec * 1000).toISOString();
    const id = `q_${randomUUID().slice(0, 8)}`;

    const parsed = parseScopeKey(scopeKey, firstSeg);
    const existingBinding = this.prioritizeExactPassThroughBindings(
      this.deps.worldState.listBindings().filter((b) => b.enabled && b.scopeKey === scopeKey),
    )[0];
    const discovered = this.deps.worldState
      .listDiscoveredScopes()
      .find((d) => d.scopeKey === scopeKey);
    const sessionId = args.sessionId?.trim() || existingBinding?.sessionId;
    const allowedSenderIds = Array.isArray(args.allowedSenderIds)
      ? [...new Set(args.allowedSenderIds.map((s) => String(s ?? "").trim()).filter(Boolean))]
      : undefined;

    const renderMode: "buttons" | "text" =
      parsed.platform === "telegram" || parsed.platform === "discord" ? "buttons" : "text";

    const sendBinding: WorldBindingRecord = existingBinding ?? {
      name: `question:${parsed.platform}:${parsed.botId}`,
      scopeKey,
      sessionId: sessionId ?? "world_question",
      botId: parsed.botId,
      platform: parsed.platform,
      chatKind: discovered?.chatKind ?? parsed.chatKind,
      chatLabel:
        discovered?.chatLabel ??
        (parsed.platform === "github"
          ? parsed.chatId
          : parsed.chatKind === "private"
            ? `${PLATFORM_LABELS[parsed.platform]} 私聊`
            : `${PLATFORM_LABELS[parsed.platform]} 群聊 ${parsed.chatId}`),
      ...(discovered?.topicLabel
        ? { topicLabel: discovered.topicLabel }
        : parsed.threadId
          ? { topicLabel: parsed.threadId }
          : {}),
      on: "off",
      observe: false,
      back: "send",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: this.deps.messagingHistory.getPolicy(scopeKey).retain,
      allowProactiveTool: true,
      syncDesktopOutput: false,
      enabled: true,
      createdAt,
      updatedAt: createdAt,
    };

    let buttons: WorldOutboundButton[][] | undefined;
    let promptText: string;
    if (renderMode === "buttons") {
      const flatButtons: WorldOutboundButton[] = normalizedOptions.map((opt) => ({
        label: opt.label,
        callbackData: `wask:${id}:${opt.id}`,
        style: "primary",
      }));
      buttons = [];
      for (let i = 0; i < flatButtons.length; i += 2) {
        buttons.push(flatButtons.slice(i, i + 2));
      }
      const descLines = normalizedOptions
        .filter((o) => o.description)
        .map((o) => `• ${o.label}：${o.description}`);
      promptText = [`❓ ${question}`, ...descLines].join("\n");
    } else {
      const optionLines = normalizedOptions.map(
        (o, idx) => `${idx + 1}. ${o.label}${o.description ? ` — ${o.description}` : ""}`,
      );
      promptText = [
        `❓ ${question}`,
        ...optionLines,
        "请直接回复编号或选项名称作答",
      ].join("\n");
    }

    const receipt = await this.deliverOutbound({
      binding: sendBinding,
      chatId: parsed.chatId,
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      text: promptText,
      markdown: true,
      lease: null,
      ...(buttons ? { buttons } : {}),
      activitySummary: `已向 ${PLATFORM_LABELS[parsed.platform]}「${sendBinding.chatLabel}」发起交互式提问（${id}）`,
    });

    const messageId = receipt.remoteMessageId ?? receipt.id;
    const saved = this.deps.worldState.upsertQuestion({
      id,
      scopeKey,
      ...(sessionId ? { sessionId } : {}),
      question,
      options: normalizedOptions,
      ...(allowedSenderIds && allowedSenderIds.length > 0 ? { allowedSenderIds } : {}),
      status: "pending",
      messageId,
      renderMode,
      expiresAt,
      createdAt,
      updatedAt: createdAt,
    });

    return {
      question: saved,
      delivery: {
        delivered: receipt.transportDelivered !== false,
        ok: receipt.transportDelivered !== false,
        renderMode,
        ...(messageId ? { messageId } : {}),
        receipt,
        ...(receipt.transportError ? { reason: receipt.transportError } : {}),
      },
    };
  }

  /**
   * Resolves an interactive question (`wask:<qid>:<optId>`, text reply, or desktop HTTP API):
   * validates existence, idempotency, expiration, authorization, freezes original button card,
   * and continues the originating Session with a structured user-answer turn.
   */
  async answerQuestion(
    questionId: string,
    args: WorldAnswerQuestionArgs,
  ): Promise<WorldAnswerQuestionResult> {
    const q = this.deps.worldState.findQuestion(questionId.trim());
    if (!q) {
      return {
        ok: false,
        status: "not_found",
        summary: `未找到编号为「${questionId}」的交互式提问。`,
        reason: `未找到编号为「${questionId}」的交互式提问。`,
      };
    }

    if (q.status === "answered") {
      const summary = `该提问已由 ${q.answeredBy ?? "用户"} 作答（选择：${q.answerText ?? q.selectedOptionId ?? ""}），本次重复操作已幂等忽略。`;
      return {
        ok: true,
        duplicate: true,
        status: "duplicate",
        question: q,
        summary,
      };
    }

    if (q.status === "expired" || q.status === "cancelled") {
      const reason = q.status === "expired" ? "该提问已过期，无法继续作答。" : "该提问已取消。";
      return {
        ok: false,
        status: q.status,
        question: q,
        summary: reason,
        reason,
      };
    }

    const nowMs = this.now();
    const expiresMs = Date.parse(q.expiresAt);
    if (Number.isFinite(expiresMs) && nowMs > expiresMs) {
      const expired = this.deps.worldState.upsertQuestion({
        ...q,
        status: "expired",
        updatedAt: new Date(nowMs).toISOString(),
      });
      const reason = "该提问已超过有效作答时间，已自动标记为过期。";
      return {
        ok: false,
        status: "expired",
        question: expired,
        summary: reason,
        reason,
      };
    }

    // Authorization check: local_desktop always allowed; IM callers must match allowedSenderIds or be trusted_controller
    const isLocalDesktop = args.answeredBy === "local_desktop";
    const firstSeg = q.scopeKey.split("/")[0];
    const parsedScope = isWorldPlatform(firstSeg) ? parseScopeKey(q.scopeKey, firstSeg) : null;
    if (!isLocalDesktop && q.allowedSenderIds && q.allowedSenderIds.length > 0) {
      const callerId = args.senderId?.trim() || args.answeredBy.trim();
      const isTrusted =
        parsedScope && callerId
          ? this.isTrustedController(parsedScope.platform, parsedScope.botId, callerId)
          : false;
      const isAllowedSender = callerId !== "" && q.allowedSenderIds.includes(callerId);
      if (!isTrusted && !isAllowedSender) {
        const reason =
          "权限不足：您不在该提问的允许作答名单中，仅指定用户或获授权的可信主人可以作答。";
        this.recordActivity({
          kind: "action",
          status: "warning",
          ...(parsedScope ? { platform: parsedScope.platform } : {}),
          scopeKey: q.scopeKey,
          ...(q.sessionId ? { sessionId: q.sessionId } : {}),
          summary: `已拦截未授权的交互式提问作答（${args.answeredBy}）`,
          detail: reason,
        });
        return {
          ok: false,
          status: "unauthorized",
          question: q,
          summary: reason,
          reason,
        };
      }
    }

    const matched = matchQuestionOption(q.options, {
      ...(args.optionId !== undefined ? { optionId: args.optionId } : {}),
      ...(args.text !== undefined ? { text: args.text } : {}),
    });
    if (!matched) {
      const hint = q.options.map((o, i) => `${i + 1}. ${o.label}`).join(" / ");
      const reason = `无效选项，请选择有效编号或选项名称：${hint}`;
      return {
        ok: false,
        status: "invalid_option",
        question: q,
        summary: reason,
        reason,
      };
    }

    const updated = this.deps.worldState.upsertQuestion({
      ...q,
      status: "answered",
      selectedOptionId: matched.id,
      answerText: matched.label,
      answeredBy: args.answeredBy,
      updatedAt: new Date(nowMs).toISOString(),
    });

    // Best-effort freeze/edit original Telegram/Discord button card
    if (
      updated.renderMode === "buttons" &&
      updated.messageId &&
      parsedScope &&
      (parsedScope.platform === "telegram" || parsedScope.platform === "discord") &&
      this.transportSupervisor.getTransport(parsedScope.platform, parsedScope.botId)
    ) {
      const editAction =
        parsedScope.platform === "telegram" ? "telegram.message.edit" : "discord.message.edit";
      try {
        await this.transportSupervisor.callAction(parsedScope.platform, parsedScope.botId, {
          scopeKey: updated.scopeKey,
          chatId: parsedScope.chatId,
          chatKind: parsedScope.chatKind,
          ...(parsedScope.threadId ? { threadId: parsedScope.threadId } : {}),
          action: editAction,
          args: {
            messageId: updated.messageId,
            text: `✅ 已选择：${matched.label}（由 ${args.answeredBy} 确认）\n原问题：${updated.question}`,
            clearButtons: true,
          },
          eventId: updated.messageId,
        });
      } catch (err) {
        this.log(
          `[world] failed to freeze question card (${updated.id}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    this.recordActivity({
      kind: "action",
      status: "ok",
      ...(parsedScope ? { platform: parsedScope.platform } : {}),
      scopeKey: updated.scopeKey,
      ...(updated.sessionId ? { sessionId: updated.sessionId } : {}),
      summary: `交互式提问 ${updated.id} 已作答：「${matched.label}」（${args.answeredBy}）`,
    });

    // Continue originating Session seamlessly if `q.sessionId` exists
    let continuedSession = false;
    if (updated.sessionId) {
      const answerRecords: AmspRecord[] = [
        userText(
          [
            `[交互式提问已作答 · ${updated.id}]`,
            `问题：${updated.question}`,
            `已选选项：${matched.label}（optionId=${matched.id}）`,
            `作答人：${args.answeredBy}`,
          ].join("\n"),
        ),
      ];
      const matchedBinding = this.deps.worldState
        .listBindings()
        .find((b) => b.enabled && b.scopeKey === updated.scopeKey && b.sessionId === updated.sessionId);
      if (matchedBinding && parsedScope) {
        const eventId = args.interactionId ?? `qans_${updated.id}_${nowMs}`;
        const syntheticFrame: NormalizedFrame = {
          platform: matchedBinding.platform,
          botId: matchedBinding.botId,
          chatKind: matchedBinding.chatKind,
          chatId: parsedScope.chatId,
          ...(parsedScope.threadId ? { threadId: parsedScope.threadId } : {}),
          chatLabel: matchedBinding.chatLabel,
          ...(matchedBinding.topicLabel ? { topicLabel: matchedBinding.topicLabel } : {}),
          eventId,
          senderId: args.senderId?.trim() || args.answeredBy,
          senderLabel: args.answeredBy,
          mentioned: true,
          text: matched.label,
          attachments: [],
          historyAttachments: [],
          timestampMs: nowMs,
          rawFrame: { questionId: updated.id, optionId: matched.id },
        };
        const syntheticReq: WorldIngestRequest = {
          platform: matchedBinding.platform,
          botId: matchedBinding.botId,
          scopeKey: matchedBinding.scopeKey,
          frame: syntheticFrame.rawFrame,
          waitForReplyMs: 0,
        };
        const deliveryRec = this.createDeliveryRecord(matchedBinding, eventId, syntheticReq);
        continuedSession = true;
        void this.dispatchToSession(
          matchedBinding,
          syntheticFrame,
          answerRecords,
          null,
          deliveryRec,
          syntheticReq,
        ).catch((err: unknown) => {
          this.log(
            `[world] question continuation dispatch failed (${updated.id}): ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      } else {
        try {
          await this.deps.runner.startTask(updated.sessionId, answerRecords, { queueIfBusy: true });
          continuedSession = true;
        } catch (err) {
          this.log(
            `[world] question continuation startTask failed (${updated.id}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    return {
      ok: true,
      status: "answered",
      question: updated,
      continuedSession,
      summary: `已确认选择「${matched.label}」（${updated.id}）。`,
    };
  }

  private formatScopeStatusMessage(
    scopeKey: string,
    primary: WorldBindingRecord | undefined,
    fallbackChatLabel: string,
    fallbackTopicLabel?: string,
  ): string {
    const allBindings = this.deps.worldState.listBindings();
    const accounts = this.deps.worldState.listAccounts();
    const firstSeg = scopeKey.split("/")[0];
    const platform: WorldPlatform = primary?.platform ?? (isWorldPlatform(firstSeg) ? firstSeg : "qq");
    const botId = primary?.botId ?? (scopeKey.split("/")[1] || "default");
    const acc = accounts.find((a) => a.platform === platform && a.botId === botId);
    const accGranularity = acc
      ? (acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity))
      : "per_channel";
    const accSessionId = acc
      ? (acc.accountSessionId ?? asNonEmptyString(acc.config.accountSessionId))
      : undefined;
    const isPassThrough = Boolean(
      primary?.enabled && acc && accGranularity === "per_account" && accSessionId && primary.sessionId !== accSessionId,
    );

    const isolation = computeScopeIsolation(scopeKey, allBindings, []);
    const activeTurn = primary ? this.activeTurnsBySession.get(primary.sessionId) : undefined;
    const turnRunning = Boolean(activeTurn && !activeTurn.aborted);
    const elapsedMs = turnRunning && activeTurn ? Math.max(0, this.now() - activeTurn.startedAtMs) : 0;
    const workers = this.listWorkerRuns();
    const activeWorkers = workers.filter((w) => w.status === "running").length;
    const observedUsage = primary ? this.lastObservedUsageBySession.get(primary.sessionId) : undefined;

    const chatLabel = primary?.chatLabel ?? fallbackChatLabel;
    const topicLabel = primary?.topicLabel ?? fallbackTopicLabel;
    const lines = [
      `📊 空间状态：${chatLabel}${topicLabel ? ` / ${topicLabel}` : ""}`,
      `• 空间标识：${scopeKey}`,
      primary
        ? `• 绑定会话：${primary.sessionId}（${primary.enabled ? "已启用" : "已暂停"}，唤醒=${primary.on}，回发=${primary.back}）`
        : "• 绑定会话：未绑定",
      `• 隔离/路由：${isolation.label}${isPassThrough ? " · Pass-Through 直通模式" : ""}`,
      turnRunning && activeTurn
        ? `• 当前任务：运行中（已耗时 ${elapsedMs}ms / ${(elapsedMs / 1000).toFixed(1)}s${activeTurn.stepCount > 0 ? `，步骤 ${activeTurn.stepCount}` : ""}${activeTurn.lastTool ? `，最近工具 ${activeTurn.lastTool}` : ""}）`
        : "• 当前任务：空闲",
      `• 排队消息数：${this.queuedDispatchCount}`,
      `• 活跃 Worker：${activeWorkers} / ${this.maxConcurrentWorkers}`,
    ];
    if (observedUsage) {
      const parts: string[] = [];
      if (observedUsage.inputTokens !== undefined) parts.push(`输入 ${observedUsage.inputTokens}`);
      if (observedUsage.outputTokens !== undefined) parts.push(`输出 ${observedUsage.outputTokens}`);
      if (observedUsage.totalTokens !== undefined) parts.push(`总计 ${observedUsage.totalTokens}`);
      if (parts.length > 0) {
        lines.push(`• 原生用量（实测）：${parts.join(" / ")} tokens`);
      }
    }
    return lines.join("\n");
  }

  private formatActiveSessionsMessage(summary: WorldActiveSessionsSummary): string {
    const header = `📋 活跃绑定会话列表（共 ${summary.sessions.length} 项 · 活跃 Worker ${summary.activeWorkerCount} / ${summary.maxConcurrentWorkers} · 排队消息 ${summary.queuedDispatchCount}）`;
    if (summary.sessions.length === 0) {
      return `${header}\n当前该机器人暂无已启用的绑定会话。`;
    }
    const lines = summary.sessions.slice(0, 20).map((s, idx) => {
      const tags: string[] = [];
      if (s.isPassThrough) tags.push("Pass-Through直通");
      if (s.activeTurn) {
        const sec = ((s.activeTurnElapsedMs ?? 0) / 1000).toFixed(1);
        tags.push(`运行中 ${sec}s`);
      } else {
        tags.push("空闲");
      }
      if (s.workerStatus) {
        tags.push(`Worker:${s.workerStatus}${s.workerBranch ? `@${s.workerBranch}` : ""}`);
      }
      return `${idx + 1}. ${s.chatLabel}${s.topicLabel ? ` / ${s.topicLabel}` : ""} → 会话 ${s.sessionId} [${tags.join(" · ")}]\n   scope: ${s.scopeKey}${s.prUrl ? `\n   PR: ${s.prUrl}` : ""}`;
    });
    return [header, ...lines].join("\n");
  }

  private fireTurnProgressReaction(
    binding: WorldBindingRecord,
    frame: NormalizedFrame,
    targetMessageId: string,
    emoji: string,
  ): void {
    const activeTransport = this.transportSupervisor.getTransport(binding.platform, binding.botId);
    if (activeTransport) {
      void this.transportSupervisor
        .callAction(binding.platform, binding.botId, {
          scopeKey: binding.scopeKey,
          chatId: frame.chatId,
          chatKind: binding.chatKind,
          ...(frame.threadId ? { threadId: frame.threadId } : {}),
          action: "reaction.add",
          args: { emoji, content: emoji, messageId: targetMessageId },
          eventId: targetMessageId,
        })
        .catch(() => {
          // Best-effort progress feedback — never throw or block main turn.
        });
      return;
    }
    // Offline/demo mode: record cleanly without blocking.
    this.recordActivity({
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

  private buildStopCallbackData(sessionId: string): string {
    const direct = `wstop:${sessionId}`;
    if (Buffer.byteLength(direct, "utf8") <= 64) {
      return direct;
    }
    const shortToken = randomUUID().replace(/-/g, "").slice(0, 12);
    this.stopCallbackSessionAliases.set(shortToken, sessionId);
    if (this.stopCallbackSessionAliases.size > 1_000) {
      const oldest = this.stopCallbackSessionAliases.keys().next().value;
      if (oldest !== undefined) this.stopCallbackSessionAliases.delete(oldest);
    }
    return `wstop:${shortToken}`;
  }

  /**
   * Ingests an authentic platform protocol frame (QQ / Feishu / Telegram / Discord / WeChat / GitHub)
   * through the real `world-im` runtime -> deduplication -> opt-in history -> binding/autoSession
   * -> natural control/approval -> native External IM Envelope -> real Penguin Task -> live reply.
   */
  async ingestFrame(req: WorldIngestRequest): Promise<WorldIngestResult> {
    const nowMs = this.now();

    // 0. Structured `interaction.created` callbacks (Telegram callback_query / Discord / Feishu / canonical World buttons)
    //    bypass message dedupe so the Interaction Guard handles idempotency & viewVersion cleanly!
    const interaction = extractApprovalInteraction(req);
    if (interaction) {
      const existingApproval = this.deps.worldState.findApproval(interaction.approvalId);
      const fallbackScope =
        interaction.scopeKey ??
        existingApproval?.sourceScopeKey ??
        `${req.platform}/${req.botId ?? "default"}`;

      // Enforce trusted-controller / DM-owner identity check on native approval button clicks!
      if (interaction.isNativeButton) {
        const checkBotId =
          interaction.botId ??
          req.botId ??
          asNonEmptyString(existingApproval?.payload.botId) ??
          (fallbackScope.split("/")[1] || "default");
        const senderId = interaction.senderId?.trim();
        const controllers = this.listBotControllers(req.platform, checkBotId);
        const isTrusted = senderId
          ? this.isTrustedController(req.platform, checkBotId, senderId)
          : false;
        const isDmOwner =
          interaction.chatKind === "private" &&
          Boolean(senderId) &&
          controllers.length === 0 &&
          this.deps.worldState.listBindings().some((b) => {
            if (!b.enabled || b.platform !== req.platform || b.botId !== checkBotId || b.chatKind !== "private") {
              return false;
            }
            const parsedDm = parseScopeKey(b.scopeKey, b.platform, b.botId, "private");
            return parsedDm.chatId === senderId;
          });

        if (!isTrusted && !isDmOwner) {
          const denyMsg =
            "权限不足：仅获授权的可信主人或私聊主人可点击审批按钮，该审批仍保持待确认状态。";
          this.recordActivity({
            kind: "approval",
            status: "warning",
            platform: req.platform,
            scopeKey: fallbackScope,
            summary: `已拦截未授权审批按钮点击（${interaction.resolvedBy}）`,
            detail: denyMsg,
          });
          if (
            req.platform === "telegram" &&
            interaction.callbackQueryId &&
            this.transportSupervisor.getTransport("telegram", checkBotId)
          ) {
            void this.transportSupervisor
              .callAction("telegram", checkBotId, {
                scopeKey: fallbackScope,
                chatId: interaction.chatId ?? "0",
                chatKind: interaction.chatKind ?? "group",
                ...(interaction.threadId ? { threadId: interaction.threadId } : {}),
                action: "telegram.callback.answer",
                args: {
                  callbackQueryId: interaction.callbackQueryId,
                  text: denyMsg,
                  showAlert: true,
                },
              })
              .catch(() => {});
          }
          return {
            outcome: "denied",
            reason: denyMsg,
            scopeKey: fallbackScope,
            eventId: interaction.interactionId,
            ...(existingApproval ? { approval: existingApproval } : {}),
          };
        }
      }

      const extraCard: TrackedApprovalCard | undefined =
        (req.platform === "telegram" || req.platform === "discord") &&
        interaction.cardMessageId &&
        interaction.chatId
          ? {
              platform: req.platform,
              botId: interaction.botId ?? req.botId ?? "default",
              scopeKey: fallbackScope,
              chatKind: interaction.chatKind ?? "private",
              chatId: interaction.chatId,
              ...(interaction.threadId ? { threadId: interaction.threadId } : {}),
              messageId: interaction.cardMessageId,
            }
          : undefined;
      if (extraCard) {
        const list = this.approvalCardMessages.get(interaction.approvalId) ?? [];
        if (
          !list.some(
            (c) =>
              c.platform === extraCard.platform &&
              c.botId === extraCard.botId &&
              c.chatId === extraCard.chatId &&
              c.messageId === extraCard.messageId,
          )
        ) {
          list.push(extraCard);
          this.approvalCardMessages.set(interaction.approvalId, list);
        }
      }

      const outcome = await this.resolveApprovalWithGuard(interaction.approvalId, {
        decision: interaction.decision,
        resolvedBy: interaction.resolvedBy,
        ...(interaction.note ? { note: interaction.note } : {}),
        ...(interaction.viewVersion !== undefined ? { viewVersion: interaction.viewVersion } : {}),
        interactionId: interaction.interactionId,
      });
      const resolvedFallbackScope =
        interaction.scopeKey ??
        (outcome.status !== "not_found" ? outcome.approval.sourceScopeKey : undefined) ??
        `${req.platform}/${req.botId ?? "default"}`;

      if (outcome.status === "not_found") {
        return {
          outcome: "conflict",
          conflictCode: "not_found",
          reason: "未找到对应的审批请求。",
          scopeKey: resolvedFallbackScope,
          eventId: interaction.interactionId,
        };
      }
      if (outcome.status === "duplicate") {
        return {
          outcome: "duplicate",
          duplicate: true,
          reason: "重复交互已幂等返回上次处理结果，未重复执行副作用。",
          scopeKey: resolvedFallbackScope,
          eventId: interaction.interactionId,
          approval: outcome.approval,
          ...(outcome.effect ? { effect: outcome.effect } : {}),
        };
      }
      if (outcome.status === "stale_view" || outcome.status === "already_resolved") {
        return {
          outcome: "conflict",
          conflictCode: outcome.status,
          reason: outcome.reason,
          scopeKey: resolvedFallbackScope,
          eventId: interaction.interactionId,
          approval: outcome.approval,
        };
      }
      this.inboundCount += 1;
      this.lastEventAt = new Date(nowMs).toISOString();
      return {
        outcome: "approval_resolved",
        scopeKey: resolvedFallbackScope,
        eventId: interaction.interactionId,
        approval: outcome.approval,
        effect: outcome.effect,
      };
    }

    // 0a2. `wstop:<sessionId>` stop-turn button callback (Telegram callback_query / Discord INTERACTION_CREATE / canonical)
    const stopCb = extractStopCallback(req);
    if (stopCb) {
      const targetSessionId =
        this.stopCallbackSessionAliases.get(stopCb.rawSessionToken) ?? stopCb.rawSessionToken;
      const activeTurn = this.activeTurnsBySession.get(targetSessionId);
      const triggerOrigin = this.activeTriggerBySession.get(targetSessionId);
      const bindingForSession = this.deps.worldState
        .listBindings()
        .find((b) => b.enabled && b.sessionId === targetSessionId);
      const resolvedScope =
        stopCb.scopeKey ??
        activeTurn?.scopeKey ??
        bindingForSession?.scopeKey ??
        `${req.platform}/${stopCb.botId}`;
      const callerId = stopCb.senderId?.trim();
      const isTrusted = callerId
        ? this.isTrustedController(req.platform, stopCb.botId, callerId)
        : false;
      const isDm = stopCb.chatKind === "private";
      const isOriginatingSender = Boolean(
        callerId &&
          ((activeTurn?.senderId && activeTurn.senderId === callerId) ||
            (triggerOrigin?.senderId && triggerOrigin.senderId === callerId)),
      );

      const answerTelegramCb = async (toastText: string, showAlert = false) => {
        if (
          req.platform === "telegram" &&
          stopCb.callbackQueryId &&
          this.transportSupervisor.getTransport("telegram", stopCb.botId)
        ) {
          await this.transportSupervisor
            .callAction("telegram", stopCb.botId, {
              scopeKey: resolvedScope,
              chatId: stopCb.chatId ?? "0",
              chatKind: stopCb.chatKind ?? "group",
              ...(stopCb.threadId ? { threadId: stopCb.threadId } : {}),
              action: "telegram.callback.answer",
              args: {
                callbackQueryId: stopCb.callbackQueryId,
                text: toastText,
                showAlert,
              },
            })
            .catch(() => {});
        }
      };

      if (!isTrusted && !isDm && !isOriginatingSender) {
        const denyMsg =
          "权限不足：仅获授权的可信主人或当前任务的发起人可以点击停止按钮中止回复。";
        this.recordActivity({
          kind: "action",
          status: "warning",
          platform: req.platform,
          scopeKey: resolvedScope,
          sessionId: targetSessionId,
          summary: `已拦截未授权的停止按钮点击（${stopCb.senderLabel || stopCb.senderId || "unknown"}）`,
          detail: denyMsg,
        });
        await answerTelegramCb(denyMsg, true);
        return {
          outcome: "denied",
          reason: "stop_unauthorized",
          scopeKey: resolvedScope,
          eventId: stopCb.interactionId,
          sessionId: targetSessionId,
        };
      }

      const stopRes = await this.abortScopeTurn(resolvedScope, {
        sessionId: targetSessionId,
        ...(stopCb.senderLabel || stopCb.senderId
          ? { actor: stopCb.senderLabel || stopCb.senderId }
          : {}),
        reason: "button_stop",
      });
      await answerTelegramCb(stopRes.aborted ? "⏹ 已停止当前任务" : "当前无正在运行的任务", false);
      this.inboundCount += 1;
      this.lastEventAt = new Date(nowMs).toISOString();
      return {
        outcome: "observed",
        reason: stopRes.aborted ? "turn_aborted" : "turn_not_running",
        scopeKey: resolvedScope,
        eventId: stopCb.interactionId,
        ...(stopRes.sessionId ? { sessionId: stopRes.sessionId } : {}),
      };
    }

    // 0a3. `wask:<questionId>:<optionId>` interactive question button callback
    const questionCb = extractQuestionCallback(req);
    if (questionCb) {
      const existingQ = this.deps.worldState.findQuestion(questionCb.questionId);
      const resolvedScope =
        questionCb.scopeKey ??
        existingQ?.scopeKey ??
        `${req.platform}/${questionCb.botId}`;
      const answerRes = await this.answerQuestion(questionCb.questionId, {
        optionId: questionCb.optionId,
        answeredBy: questionCb.senderLabel || questionCb.senderId || `${req.platform}_user`,
        ...(questionCb.senderId ? { senderId: questionCb.senderId } : {}),
        interactionId: questionCb.interactionId,
      });

      if (
        req.platform === "telegram" &&
        questionCb.callbackQueryId &&
        this.transportSupervisor.getTransport("telegram", questionCb.botId)
      ) {
        void this.transportSupervisor
          .callAction("telegram", questionCb.botId, {
            scopeKey: resolvedScope,
            chatId: questionCb.chatId ?? "0",
            chatKind: questionCb.chatKind ?? "group",
            ...(questionCb.threadId ? { threadId: questionCb.threadId } : {}),
            action: "telegram.callback.answer",
            args: {
              callbackQueryId: questionCb.callbackQueryId,
              text: answerRes.ok
                ? answerRes.duplicate
                  ? "该提问已完成选择"
                  : `✅ 已选择：${answerRes.question?.answerText ?? questionCb.optionId}`
                : (answerRes.reason ?? answerRes.summary),
              showAlert: !answerRes.ok,
            },
          })
          .catch(() => {});
      }

      if (answerRes.status === "unauthorized") {
        return {
          outcome: "denied",
          reason: answerRes.reason ?? "question_unauthorized",
          scopeKey: resolvedScope,
          eventId: questionCb.interactionId,
        };
      }
      if (answerRes.status === "duplicate") {
        return {
          outcome: "duplicate",
          duplicate: true,
          reason: answerRes.summary,
          scopeKey: resolvedScope,
          eventId: questionCb.interactionId,
          ...(answerRes.question?.sessionId ? { sessionId: answerRes.question.sessionId } : {}),
        };
      }
      if (!answerRes.ok) {
        return {
          outcome: "conflict",
          conflictCode: answerRes.status === "not_found" ? "not_found" : "already_resolved",
          reason: answerRes.reason ?? answerRes.summary,
          scopeKey: resolvedScope,
          eventId: questionCb.interactionId,
        };
      }
      this.inboundCount += 1;
      this.lastEventAt = new Date(nowMs).toISOString();
      return {
        outcome: "observed",
        reason: "question_answered",
        scopeKey: resolvedScope,
        eventId: questionCb.interactionId,
        ...(answerRes.question?.sessionId ? { sessionId: answerRes.question.sessionId } : {}),
      };
    }

    // 0b. Discord Slash Commands (`INTERACTION_CREATE` type=2: `/status`, `/new`, `/share`, `/stop`, `/sessions`, `/relay`)
    const slashCmd = extractDiscordSlashCommand(req);
    if (
      slashCmd &&
      (slashCmd.commandName === "status" ||
        slashCmd.commandName === "new" ||
        slashCmd.commandName === "share" ||
        slashCmd.commandName === "stop" ||
        slashCmd.commandName === "sessions" ||
        slashCmd.commandName === "relay")
    ) {
      return await this.handleDiscordSlashCommand(slashCmd, req, nowMs);
    }

    const preEntry = req.botId ? this.mounted.get(`${req.platform}:${req.botId}`) : undefined;
    const preAccount = req.botId
      ? this.deps.worldState
          .listAccounts()
          .find((a) => a.platform === req.platform && a.botId === req.botId)
      : undefined;
    const liveStatus = req.botId
      ? this.transportSupervisor.getStatus(req.platform, req.botId)
      : undefined;
    const liveIdLabel = liveStatus?.identityLabel ?? "";
    const liveFeishuOpenId = /\((ou_[A-Za-z0-9_-]+)\)/.exec(liveIdLabel)?.[1];
    const liveDiscordSelfId = /\((\d{6,22})\)/.exec(liveIdLabel)?.[1];
    const liveTelegramUsername = /@([A-Za-z0-9_]+)/.exec(liveIdLabel)?.[1];
    const explicitSelfOpenId = asNonEmptyString(preAccount?.config?.selfOpenId);
    const explicitSelfUsername = asNonEmptyString(preAccount?.config?.selfUsername);
    const explicitAppId = asNonEmptyString(preAccount?.config?.applicationId);

    const resolvedSelfOpenId =
      req.platform === "feishu"
        ? (liveFeishuOpenId ?? explicitSelfOpenId)
        : preEntry?.config.selfOpenId;
    const resolvedSelfId =
      req.platform === "discord"
        ? (liveDiscordSelfId ?? explicitAppId ?? preEntry?.config.applicationId)
        : (preEntry?.config.tgBotId ?? preEntry?.config.applicationId);
    const resolvedSelfUsername =
      req.platform === "telegram"
        ? (liveTelegramUsername ?? explicitSelfUsername ?? preEntry?.config.selfUsername)
        : preEntry?.config.selfUsername;

    const rawNormalized = normalizePlatformFrame(req, nowMs, {
      ...(resolvedSelfOpenId ? { selfOpenId: resolvedSelfOpenId } : {}),
      ...(resolvedSelfId ? { selfId: resolvedSelfId } : {}),
      ...(resolvedSelfUsername ? { selfUsername: resolvedSelfUsername } : {}),
    });
    if (!rawNormalized) {
      return {
        outcome: "ignored",
        reason: "non_user_or_empty_frame",
        scopeKey: req.scopeKey ?? `${req.platform}/${req.botId ?? "default"}`,
        eventId: `ignored_${nowMs}`,
      };
    }
    const normalized = mergeStagedAttachments(rawNormalized, req.stagedAttachments);

    const { scopeKey, matchedBindings: initialBindings } = this.resolveScopeAndBindings(
      req.scopeKey,
      normalized,
    );
    if (req.platform === "qq" && asNonEmptyString(req.frame.t) === "GROUP_MESSAGE_CREATE") {
      const prev = this.scopePlatformPermissions.get(scopeKey) ?? {};
      this.scopePlatformPermissions.set(scopeKey, { ...prev, observeAll: true });
    }

    // 1. Deduplication by (scopeKey, eventId) — checked in-memory and in persisted history.
    if (this.isDuplicateEvent(scopeKey, normalized.eventId)) {
      return {
        outcome: "duplicate",
        scopeKey,
        eventId: normalized.eventId,
      };
    }
    this.rememberEvent(scopeKey, normalized.eventId);

    this.inboundCount += 1;
    this.lastEventAt = new Date(nowMs).toISOString();

    // Record real human speaker cleanly for one-click trusted-controller granting (ZERO secrets).
    const trimmedSender = normalized.senderId.trim();
    if (trimmedSender && !trimmedSender.startsWith("bot:") && trimmedSender !== "system") {
      try {
        const speakerBotId = initialBindings[0]?.botId ?? normalized.botId;
        const speakerChatLabel = initialBindings[0]?.chatLabel ?? normalized.chatLabel;
        this.deps.worldState.upsertRecentSpeaker({
          platform: normalized.platform,
          botId: speakerBotId,
          senderId: trimmedSender,
          ...(normalized.senderLabel?.trim() ? { senderLabel: normalized.senderLabel.trim() } : {}),
          scopeKey,
          chatLabel: speakerChatLabel,
          seenAt: this.lastEventAt,
        });
      } catch {
        // Non-blocking: never fail inbound delivery if speaker index write fails.
      }
    }

    // 2. Match existing bindings OR trigger autoSession if an enabled World account qualifies.
    let bindings = initialBindings;
    let autoCreatedSession = false;

    if (bindings.length === 0) {
      const created = await this.tryAutoSession(scopeKey, normalized);
      if (created) {
        this.deps.worldState.deleteDiscoveredScope(scopeKey);
        bindings = [created];
        autoCreatedSession = true;
      } else {
        // Check if an unbound scope has a single active pending interactive question matching this text reply.
        const unboundPendingQs = this.deps.worldState
          .listQuestions({ scopeKey, status: "pending" })
          .filter((q) => {
            const exp = Date.parse(q.expiresAt);
            return !Number.isFinite(exp) || nowMs <= exp;
          });
        if (
          unboundPendingQs.length === 1 &&
          matchQuestionOption(unboundPendingQs[0]!.options, { text: normalized.text.trim() })
        ) {
          const targetQ = unboundPendingQs[0]!;
          const answerRes = await this.answerQuestion(targetQ.id, {
            text: normalized.text.trim(),
            answeredBy: normalized.senderLabel || normalized.senderId,
            senderId: normalized.senderId,
            interactionId: req.interactionId ?? `txt_${normalized.eventId}`,
          });
          if (answerRes.status === "unauthorized") {
            return {
              outcome: "denied",
              reason: "question_unauthorized",
              scopeKey,
              eventId: normalized.eventId,
            };
          }
          if (answerRes.ok) {
            return {
              outcome: "observed",
              reason: "question_answered",
              scopeKey,
              eventId: normalized.eventId,
              ...(answerRes.question?.sessionId ? { sessionId: answerRes.question.sessionId } : {}),
            };
          }
        }
        const discovered = this.tryRecordDiscoveredScope(scopeKey, normalized, nowMs);
        if (discovered) {
          this.recordActivity({
            kind: "discovered",
            status: "info",
            platform: normalized.platform,
            scopeKey,
            chatLabel: discovered.chatLabel,
            summary: `发现新聊天待绑定：${PLATFORM_LABELS[normalized.platform]}「${discovered.chatLabel}」`,
            ...(discovered.firstMessagePreview ? { detail: discovered.firstMessagePreview } : {}),
          });
          if (normalized.chatKind === "group" && discovered.messageCount === 1) {
            await this.notifyTrustedOwnerOfNewGroup(discovered, normalized);
          }
          return {
            outcome: "discovered_unbound",
            reason: "unbound_whitelist_default",
            scopeKey,
            eventId: normalized.eventId,
            discoveredScope: discovered,
            whitelistHint: discovered.whitelistHint,
          };
        }
        this.recordActivity({
          kind: "skipped",
          status: "info",
          platform: normalized.platform,
          scopeKey,
          chatLabel: normalized.chatLabel,
          summary: `收到未绑定来源消息（${PLATFORM_LABELS[normalized.platform]}），已安全忽略`,
        });
        return {
          outcome: "ignored",
          reason: "unbound",
          scopeKey,
          eventId: normalized.eventId,
        };
      }
    }

    // 3. Route through the mounted real `world-im` receiver (`owns()` / `accept()`).
    const { viaWorldRuntime, lease } = this.routeThroughWorldReceiver(scopeKey, normalized);

    // 4. Opt-in Server Local Message History (ZERO writes when retain is OFF; filter controls/secrets).
    const primary = bindings[0]!;
    this.recordInboundHistory(scopeKey, normalized, primary);

    // 5. Enforce `on` (`off` / `mention` / `all`) and `observe`, deduplicating by (scopeKey, sessionId).
    const trimmedText = normalized.text.trim();
    const wakingBindings = this.deduplicateBindingsByScopeSession(
      bindings.filter((b) => {
        if (!b.enabled) return false;
        if (b.on === "off") return false;
        if (b.chatKind === "group" && b.on === "mention" && !normalized.mentioned) return false;
        return true;
      }),
    );

    // Allow explicit unified control commands (`/stop`, `/sessions`, `/status`, `/relay`) and
    // matching plain-text answers to a single pending interactive question even without `@mention`
    // in group chats where an enabled non-`off` binding exists.
    const enabledNonOffBindings = this.deduplicateBindingsByScopeSession(
      bindings.filter((b) => b.enabled && b.on !== "off"),
    );
    const pendingQuestionsForScope = this.deps.worldState
      .listQuestions({ scopeKey, status: "pending" })
      .filter((q) => {
        const exp = Date.parse(q.expiresAt);
        return !Number.isFinite(exp) || nowMs <= exp;
      });
    const singlePendingQuestion =
      pendingQuestionsForScope.length === 1 ? pendingQuestionsForScope[0]! : null;
    const matchesPendingQuestionOption = Boolean(
      singlePendingQuestion && matchQuestionOption(singlePendingQuestion.options, { text: trimmedText }),
    );
    const isDirectControlOrQuestionReply =
      enabledNonOffBindings.length > 0 &&
      (isUnifiedControlCommand(trimmedText) || matchesPendingQuestionOption);

    if (wakingBindings.length === 0 && !isDirectControlOrQuestionReply) {
      const anyObserve = bindings.some((b) => b.on === "off" || b.observe);
      this.recordActivity({
        kind: "skipped",
        status: "info",
        platform: normalized.platform,
        scopeKey,
        chatLabel: primary.chatLabel,
        sessionId: primary.sessionId,
        summary: anyObserve
          ? `「${primary.chatLabel}」收到消息（仅观察模式，未唤醒 AI）`
          : `「${primary.chatLabel}」收到未 @ 消息，按规则已跳过`,
        ...(this.safeActivityPreview(normalized.text)
          ? { detail: this.safeActivityPreview(normalized.text) }
          : {}),
      });
      return {
        outcome: anyObserve ? "observed" : "ignored",
        reason: anyObserve ? "observe_only" : "not_mentioned",
        scopeKey,
        eventId: normalized.eventId,
        viaWorldRuntime,
      };
    }

    const activePrimary = wakingBindings[0] ?? enabledNonOffBindings[0]!;

    // 5b. Text fallback approval commands (`/confirm`, `/approve`, `/reject`):
    //     STRICT SECURITY BOUNDARY:
    //     - Group chat `/confirm` is ALWAYS hard-denied (prevents group members from self-approving!).
    //     - Private DM `/confirm` is ONLY allowed for authorized trusted controllers!
    const textApprovalCmd = /^\/(confirm|approve|reject)(?:\s+(apr_[A-Za-z0-9_-]+))?(?:\s+v(\d+))?(?:\s+(.*))?$/i.exec(
      trimmedText,
    );
    if (textApprovalCmd) {
      const senderIsTrusted = this.isTrustedController(
        activePrimary.platform,
        activePrimary.botId,
        normalized.senderId,
      );

      if (activePrimary.chatKind !== "private") {
        const denyMsg =
          "为防止群内越权，审批不能在群聊里直接通过 /confirm 确认。请由获授权的主人在电脑端「本机审批」弹窗点击，或私聊机器人发送 /confirm 确认。";
        this.recordActivity({
          kind: "approval",
          status: "warning",
          platform: activePrimary.platform,
          scopeKey,
          chatLabel: activePrimary.chatLabel,
          sessionId: activePrimary.sessionId,
          summary: `已拦截群内越权审批指令（${normalized.senderLabel || normalized.senderId}）`,
          detail: denyMsg,
        });
        const receipt = await this.deliverOutbound({
          binding: activePrimary,
          chatId: normalized.chatId,
          threadId: normalized.threadId,
          replyToMessageId: normalized.eventId,
          text: denyMsg,
          markdown: activePrimary.markdown,
          lease,
        });
        return {
          outcome: "denied",
          reason: "approval_group_forbidden",
          scopeKey,
          eventId: normalized.eventId,
          viaWorldRuntime,
          receipts: [receipt],
        };
      }

      if (!senderIsTrusted) {
        const denyMsg =
          "权限不足：你当前不是获授权的可信主人，无法通过私聊确认审批。请在电脑端「本机审批」处理，或先在「我的机器人与群 → 谁可以指挥机器人」中授予可信主人权限。";
        this.recordActivity({
          kind: "approval",
          status: "warning",
          platform: activePrimary.platform,
          scopeKey,
          chatLabel: activePrimary.chatLabel,
          sessionId: activePrimary.sessionId,
          summary: `已拦截未授权私聊审批指令（${normalized.senderLabel || normalized.senderId}）`,
          detail: denyMsg,
        });
        const receipt = await this.deliverOutbound({
          binding: activePrimary,
          chatId: normalized.chatId,
          threadId: normalized.threadId,
          replyToMessageId: normalized.eventId,
          text: denyMsg,
          markdown: activePrimary.markdown,
          lease,
        });
        return {
          outcome: "denied",
          reason: "approval_untrusted_sender",
          scopeKey,
          eventId: normalized.eventId,
          viaWorldRuntime,
          receipts: [receipt],
        };
      }

      const cmdVerb = textApprovalCmd[1]!.toLowerCase();
      const decision: "approved" | "rejected" = cmdVerb === "reject" ? "rejected" : "approved";
      const explicitId = textApprovalCmd[2];
      const explicitVersion = textApprovalCmd[3] ? Number(textApprovalCmd[3]) : undefined;
      const note = textApprovalCmd[4]?.trim() || undefined;
      const allApprovals = this.deps.worldState.listApprovals();
      const botPrefix = `${activePrimary.platform}/${activePrimary.botId}/`;
      const targetApproval = explicitId
        ? this.deps.worldState.findApproval(explicitId)
        : (allApprovals.find(
            (a) =>
              a.status === "pending" &&
              (a.sourceScopeKey === scopeKey ||
                a.targetScopeKey === scopeKey ||
                a.sourceScopeKey?.startsWith(botPrefix) ||
                a.targetScopeKey?.startsWith(botPrefix)),
          ) ??
          allApprovals.find(
            (a) =>
              a.sourceScopeKey === scopeKey ||
              a.targetScopeKey === scopeKey ||
              a.sourceScopeKey?.startsWith(botPrefix),
          ) ??
          null);

      if (!targetApproval) {
        return {
          outcome: "conflict",
          conflictCode: "not_found",
          reason: "当前空间未找到待处理的审批请求。",
          scopeKey,
          eventId: normalized.eventId,
          viaWorldRuntime,
        };
      }

      const guardOutcome = await this.resolveApprovalWithGuard(targetApproval.id, {
        decision,
        resolvedBy: normalized.senderLabel || normalized.senderId,
        ...(note ? { note } : {}),
        ...(explicitVersion !== undefined ? { viewVersion: explicitVersion } : {}),
        interactionId: req.interactionId ?? `txt_${normalized.eventId}`,
      });

      if (guardOutcome.status === "not_found") {
        return {
          outcome: "conflict",
          conflictCode: "not_found",
          reason: "未找到对应的审批请求。",
          scopeKey,
          eventId: normalized.eventId,
          viaWorldRuntime,
        };
      }
      if (guardOutcome.status === "duplicate") {
        return {
          outcome: "duplicate",
          duplicate: true,
          reason: "重复指令已幂等返回上次结果，未重复执行。",
          scopeKey,
          eventId: normalized.eventId,
          viaWorldRuntime,
          approval: guardOutcome.approval,
          ...(guardOutcome.effect ? { effect: guardOutcome.effect } : {}),
        };
      }
      if (guardOutcome.status === "stale_view" || guardOutcome.status === "already_resolved") {
        const receipt = await this.deliverOutbound({
          binding: activePrimary,
          chatId: normalized.chatId,
          threadId: normalized.threadId,
          replyToMessageId: normalized.eventId,
          text: guardOutcome.reason,
          markdown: activePrimary.markdown,
          lease,
        });
        return {
          outcome: "conflict",
          conflictCode: guardOutcome.status,
          reason: guardOutcome.reason,
          scopeKey,
          eventId: normalized.eventId,
          viaWorldRuntime,
          approval: guardOutcome.approval,
          receipts: [receipt],
        };
      }
      const receipt = await this.deliverOutbound({
        binding: activePrimary,
        chatId: normalized.chatId,
        threadId: normalized.threadId,
        replyToMessageId: normalized.eventId,
        text: `已通过文本指令完成审批：${guardOutcome.effect.summary}`,
        markdown: activePrimary.markdown,
        lease,
      });
      return {
        outcome: "approval_resolved",
        scopeKey,
        eventId: normalized.eventId,
        viaWorldRuntime,
        approval: guardOutcome.approval,
        effect: guardOutcome.effect,
        receipts: [receipt],
      };
    }

    // 5c. Unified Cross-Platform IM Control Commands (`/stop`, `/sessions`, `/status`, `/relay`)
    //     Intercepted BEFORE FIFO wait & LLM dispatch, obeying strict trust tiers!
    const unifiedCmdMatch = /^\/(stop|sessions|status|relay)(?:@[A-Za-z0-9_]+)?(?:\s+(.*))?$/i.exec(
      trimmedText,
    );
    if (unifiedCmdMatch) {
      const cmdVerb = unifiedCmdMatch[1]!.toLowerCase();
      const cmdArgStr = (unifiedCmdMatch[2] ?? "").trim();
      const senderIsTrusted = this.isTrustedController(
        activePrimary.platform,
        activePrimary.botId,
        normalized.senderId,
      );

      if (cmdVerb === "stop") {
        const activeTurn = this.activeTurnsBySession.get(activePrimary.sessionId);
        const triggerOrigin = this.activeTriggerBySession.get(activePrimary.sessionId);
        const isOriginatingSender = Boolean(
          normalized.senderId &&
            ((activeTurn?.senderId && activeTurn.senderId === normalized.senderId) ||
              (triggerOrigin?.senderId && triggerOrigin.senderId === normalized.senderId)),
        );
        if (activePrimary.chatKind !== "private" && !senderIsTrusted && !isOriginatingSender) {
          const denyMsg =
            "权限不足：仅获授权的可信主人或当前任务的发起人可以在群聊中使用 /stop 中止回复。";
          const receipt = await this.deliverOutbound({
            binding: activePrimary,
            chatId: normalized.chatId,
            threadId: normalized.threadId,
            replyToMessageId: normalized.eventId,
            text: denyMsg,
            markdown: activePrimary.markdown,
            lease,
          });
          return {
            outcome: "denied",
            reason: "stop_unauthorized",
            scopeKey,
            eventId: normalized.eventId,
            sessionId: activePrimary.sessionId,
            viaWorldRuntime,
            receipts: [receipt],
          };
        }
        const stopRes = await this.abortScopeTurn(scopeKey, {
          sessionId: activePrimary.sessionId,
          actor: normalized.senderLabel || normalized.senderId,
          reason: "im_stop_command",
        });
        const receipt = await this.deliverOutbound({
          binding: activePrimary,
          chatId: normalized.chatId,
          threadId: normalized.threadId,
          replyToMessageId: normalized.eventId,
          text: stopRes.summary,
          markdown: activePrimary.markdown,
          lease,
        });
        return {
          outcome: "observed",
          reason: stopRes.aborted ? "turn_aborted" : "turn_not_running",
          scopeKey,
          eventId: normalized.eventId,
          sessionId: stopRes.sessionId ?? activePrimary.sessionId,
          viaWorldRuntime,
          receipts: [receipt],
        };
      }

      if (cmdVerb === "sessions") {
        if (activePrimary.chatKind !== "private" && !senderIsTrusted) {
          const denyMsg =
            "权限不足：仅获授权的可信主人或私聊可使用 /sessions 查看活跃绑定会话列表。";
          const receipt = await this.deliverOutbound({
            binding: activePrimary,
            chatId: normalized.chatId,
            threadId: normalized.threadId,
            replyToMessageId: normalized.eventId,
            text: denyMsg,
            markdown: activePrimary.markdown,
            lease,
          });
          return {
            outcome: "denied",
            reason: "sessions_unauthorized",
            scopeKey,
            eventId: normalized.eventId,
            sessionId: activePrimary.sessionId,
            viaWorldRuntime,
            receipts: [receipt],
          };
        }
        const summary = this.listActiveSessionsSummary({
          platform: activePrimary.platform,
          botId: activePrimary.botId,
        });
        const receipt = await this.deliverOutbound({
          binding: activePrimary,
          chatId: normalized.chatId,
          threadId: normalized.threadId,
          replyToMessageId: normalized.eventId,
          text: this.formatActiveSessionsMessage(summary),
          markdown: activePrimary.markdown,
          lease,
        });
        return {
          outcome: "observed",
          reason: "im_sessions_command",
          scopeKey,
          eventId: normalized.eventId,
          sessionId: activePrimary.sessionId,
          viaWorldRuntime,
          receipts: [receipt],
        };
      }

      if (cmdVerb === "status") {
        const statusText = this.formatScopeStatusMessage(
          scopeKey,
          activePrimary,
          normalized.chatLabel,
          normalized.topicLabel,
        );
        const receipt = await this.deliverOutbound({
          binding: activePrimary,
          chatId: normalized.chatId,
          threadId: normalized.threadId,
          replyToMessageId: normalized.eventId,
          text: statusText,
          markdown: activePrimary.markdown,
          lease,
        });
        return {
          outcome: "observed",
          reason: "im_status_command",
          scopeKey,
          eventId: normalized.eventId,
          sessionId: activePrimary.sessionId,
          viaWorldRuntime,
          receipts: [receipt],
        };
      }

      // `/relay <targetScopeKey> [--force]` — strictly trusted_controller only!
      if (!senderIsTrusted) {
        const denyMsg =
          "权限不足：/relay 会话接力迁移仅限获授权的可信主人执行。请先在电脑端「我的机器人与群 → 谁可以指挥机器人」中完成授权。";
        const receipt = await this.deliverOutbound({
          binding: activePrimary,
          chatId: normalized.chatId,
          threadId: normalized.threadId,
          replyToMessageId: normalized.eventId,
          text: denyMsg,
          markdown: activePrimary.markdown,
          lease,
        });
        return {
          outcome: "denied",
          reason: "relay_unauthorized",
          scopeKey,
          eventId: normalized.eventId,
          sessionId: activePrimary.sessionId,
          viaWorldRuntime,
          receipts: [receipt],
        };
      }
      const tokens = cmdArgStr.split(/\s+/).filter(Boolean);
      const force = tokens.includes("--force") || tokens.includes("-f");
      const toScopeKey = tokens.find((t) => t !== "--force" && t !== "-f") ?? "";
      if (!toScopeKey) {
        const receipt = await this.deliverOutbound({
          binding: activePrimary,
          chatId: normalized.chatId,
          threadId: normalized.threadId,
          replyToMessageId: normalized.eventId,
          text: "用法：/relay <目标 scopeKey> [--force]\n例如：/relay telegram/bot1/private/12345",
          markdown: activePrimary.markdown,
          lease,
        });
        return {
          outcome: "observed",
          reason: "relay_usage_hint",
          scopeKey,
          eventId: normalized.eventId,
          sessionId: activePrimary.sessionId,
          viaWorldRuntime,
          receipts: [receipt],
        };
      }
      try {
        const relayRes = await this.relaySession({
          fromScopeKey: scopeKey,
          toScopeKey,
          force,
          actor: normalized.senderLabel || normalized.senderId,
        });
        const receipt = await this.deliverOutbound({
          binding: activePrimary,
          chatId: normalized.chatId,
          threadId: normalized.threadId,
          replyToMessageId: normalized.eventId,
          text: `✅ ${relayRes.summary}`,
          markdown: activePrimary.markdown,
          lease,
        });
        return {
          outcome: "observed",
          reason: "session_relayed",
          scopeKey,
          eventId: normalized.eventId,
          sessionId: relayRes.sessionId,
          viaWorldRuntime,
          receipts: [receipt],
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const receipt = await this.deliverOutbound({
          binding: activePrimary,
          chatId: normalized.chatId,
          threadId: normalized.threadId,
          replyToMessageId: normalized.eventId,
          text: `❌ 会话接力迁移失败：${errMsg}`,
          markdown: activePrimary.markdown,
          lease,
        });
        return {
          outcome: err instanceof WorldControllerError && err.statusCode === 409 ? "conflict" : "denied",
          reason: err instanceof WorldControllerError ? err.code : "relay_failed",
          scopeKey,
          eventId: normalized.eventId,
          sessionId: activePrimary.sessionId,
          viaWorldRuntime,
          receipts: [receipt],
        };
      }
    }

    // 5d. Plain-text answer matching for a single active pending interactive question in `scopeKey`
    if (singlePendingQuestion && matchesPendingQuestionOption) {
      const answerRes = await this.answerQuestion(singlePendingQuestion.id, {
        text: trimmedText,
        answeredBy: normalized.senderLabel || normalized.senderId,
        senderId: normalized.senderId,
        interactionId: req.interactionId ?? `txt_${normalized.eventId}`,
      });
      if (answerRes.status === "unauthorized") {
        const receipt = await this.deliverOutbound({
          binding: activePrimary,
          chatId: normalized.chatId,
          threadId: normalized.threadId,
          replyToMessageId: normalized.eventId,
          text: answerRes.reason ?? answerRes.summary,
          markdown: activePrimary.markdown,
          lease,
        });
        return {
          outcome: "denied",
          reason: "question_unauthorized",
          scopeKey,
          eventId: normalized.eventId,
          viaWorldRuntime,
          receipts: [receipt],
        };
      }
      if (answerRes.ok) {
        const receipt = await this.deliverOutbound({
          binding: activePrimary,
          chatId: normalized.chatId,
          threadId: normalized.threadId,
          replyToMessageId: normalized.eventId,
          text: `✅ 已收到选择：${answerRes.question?.answerText ?? trimmedText}`,
          markdown: activePrimary.markdown,
          lease,
        });
        return {
          outcome: "observed",
          reason: "question_answered",
          scopeKey,
          eventId: normalized.eventId,
          ...(answerRes.question?.sessionId ? { sessionId: answerRes.question.sessionId } : {}),
          viaWorldRuntime,
          receipts: [receipt],
        };
      }
    }

    const isNewCmd = /^\/new(?:\s|$)/i.test(trimmedText);
    const isAuthorizedReopen = this.isAuthorizedForDirectReopen(
      activePrimary,
      normalized,
      req.authorizedReopen === true,
    );

    // 6. Direct authorized `/new` -> atomically rotate to a brand-new Session (keeping old intact).
    if (isNewCmd && isAuthorizedReopen) {
      const oldSessionId = activePrimary.sessionId;
      const created = await this.createRotatedSession(
        activePrimary,
        `${PLATFORM_LABELS[activePrimary.platform]} · ${activePrimary.chatLabel}${activePrimary.topicLabel ? ` / ${activePrimary.topicLabel}` : ""}`,
      );
      for (const b of wakingBindings) {
        this.deps.worldState.patchBinding(b.name, { sessionId: created.sessionId });
      }
      this.sync();
      const receipt = await this.deliverOutbound({
        binding: { ...activePrimary, sessionId: created.sessionId },
        chatId: normalized.chatId,
        threadId: normalized.threadId,
        replyToMessageId: normalized.eventId,
        text: "已开启全新会话，后续消息将进入新会话继续对话。",
        markdown: activePrimary.markdown,
        lease,
      });
      return {
        outcome: "rotated",
        scopeKey,
        eventId: normalized.eventId,
        oldSessionId,
        newSessionId: created.sessionId,
        sessionId: created.sessionId,
        autoCreatedSession,
        viaWorldRuntime,
        bindingNames: wakingBindings.map((b) => b.name),
        receipts: [receipt],
      };
    }

    // 7. Natural sensitive / approval triggers (ZERO fake DB seeding; deduped to prevent untrusted queue spam).
    const approvalKind = detectApprovalIntent(
      trimmedText,
      activePrimary.chatKind,
      isNewCmd,
      isAuthorizedReopen,
    );
    if (approvalKind !== null) {
      const existingPending = this.deps.worldState
        .listApprovals("pending")
        .find((a) => a.kind === approvalKind && a.sourceScopeKey === scopeKey);
      const approval =
        existingPending ?? this.createNaturalApproval(approvalKind, activePrimary, normalized);
      const replyText =
        approvalKind === "group_reopen" && !isAuthorizedReopen
          ? existingPending
            ? "权限不足：普通群成员无法直接重开群会话。当前已有待确认的单群重开申请，请等待获授权的主人在电脑端「本机审批」或私聊确认。"
            : "权限不足：你当前不是获授权的可信主人，无法直接重开群会话。该请求已提交至电脑端「本机审批」，需由获授权的主人确认后才会生效。"
          : `该操作（${approval.kindLabel}）需要获授权的主人确认，已提交至 Penguin「本机审批」等待处理（也可由可信主人私聊机器人回复 /confirm 确认）。`;
      const receipt = await this.deliverOutbound({
        binding: activePrimary,
        chatId: normalized.chatId,
        threadId: normalized.threadId,
        replyToMessageId: normalized.eventId,
        text: replyText,
        markdown: activePrimary.markdown,
        lease,
      });
      return {
        outcome: "approval_requested",
        scopeKey,
        eventId: normalized.eventId,
        sessionId: activePrimary.sessionId,
        autoCreatedSession,
        viaWorldRuntime,
        bindingNames: wakingBindings.map((b) => b.name),
        approval,
        receipts: [receipt],
      };
    }

    // 7.5 Pluggable Pre-Dispatch Inbound Filters (drop / defer / dispatch — zero business hardcoding).
    let effectiveNormalized = normalized;
    if (this.inboundFilters.size > 0) {
      const existingBuf = this.deferredScopes.get(scopeKey);
      const filterDecision = await this.evaluateInboundFilters({
        scopeKey,
        primary: activePrimary,
        normalized,
        ...(existingBuf ? { deferredMessages: [...existingBuf.messages] } : {}),
      });

      if (filterDecision.action === "drop") {
        this.recordActivity({
          kind: "skipped",
          status: "info",
          platform: normalized.platform,
          scopeKey,
          chatLabel: activePrimary.chatLabel,
          sessionId: activePrimary.sessionId,
          summary: `「${activePrimary.chatLabel}」消息已被前置过滤器丢弃，未唤醒 AI`,
          ...(filterDecision.reason ? { detail: filterDecision.reason } : {}),
        });
        return {
          outcome: "ignored",
          reason: filterDecision.reason ?? "dropped_by_inbound_filter",
          scopeKey,
          eventId: normalized.eventId,
          viaWorldRuntime,
        };
      }

      if (filterDecision.action === "defer") {
        this.scheduleDeferredScope(scopeKey, filterDecision.delayMs, {
          req,
          normalized,
          wakingBindings,
          lease,
          viaWorldRuntime,
          autoCreatedSession,
        });
        return {
          outcome: "ignored",
          reason: filterDecision.reason ?? "deferred_by_inbound_filter",
          scopeKey,
          eventId: normalized.eventId,
          viaWorldRuntime,
          pending: true,
        };
      }

      // Dispatched cleanly — clear any existing defer buffer for this scope.
      if (existingBuf) {
        if (existingBuf.timer) clearTimeout(existingBuf.timer);
        this.deferredScopes.delete(scopeKey);
      }
      if (filterDecision.textOverride !== undefined) {
        effectiveNormalized = { ...normalized, text: filterDecision.textOverride };
      }
    }

    // 8. Build canonical native External IM Envelope (+ multimodal image_url / file parts) and dispatch real Penguin Task(s)!
    return await this.dispatchInboundToBindings({
      scopeKey,
      normalized: effectiveNormalized,
      wakingBindings,
      lease,
      viaWorldRuntime,
      autoCreatedSession,
      req,
    });
  }

  private async evaluateInboundFilters(args: {
    scopeKey: string;
    primary: WorldBindingRecord;
    normalized: NormalizedFrame;
    deferredMessages?: DeferredScopeMessageItem[];
  }): Promise<
    | { action: "drop"; reason?: string }
    | { action: "defer"; delayMs: number; reason?: string }
    | { action: "dispatch"; textOverride?: string; reason?: string }
  > {
    const { scopeKey, primary, normalized, deferredMessages } = args;
    const recentMessages: readonly WorldHistoryMessage[] = this.deps.messagingHistory.getPolicy(scopeKey)
      .retain
      ? this.deps.messagingHistory.query(scopeKey, { limit: 20 }).messages
      : [];

    let effectiveText = normalized.text;
    let hasOverride = false;
    let lastReason: string | undefined;

    for (const [filterName, fn] of [...this.inboundFilters.entries()]) {
      const ctx: WorldInboundFilterContext = {
        platform: normalized.platform,
        botId: primary.botId,
        scopeKey,
        chatKind: primary.chatKind,
        chatLabel: primary.chatLabel,
        ...(primary.topicLabel ? { topicLabel: primary.topicLabel } : {}),
        eventId: normalized.eventId,
        senderId: normalized.senderId,
        ...(normalized.senderLabel ? { senderName: normalized.senderLabel } : {}),
        text: effectiveText,
        mentioned: normalized.mentioned,
        timestampMs: normalized.timestampMs,
        ...(normalized.historyAttachments.length > 0
          ? { attachments: normalized.historyAttachments }
          : {}),
        ...(normalized.quotedMessage ? { quotedMessage: normalized.quotedMessage } : {}),
        recentMessages,
        ...(deferredMessages && deferredMessages.length > 0
          ? { deferredMessages: [...deferredMessages] }
          : {}),
      };
      const decision = await fn(ctx);
      if (decision.action === "drop") {
        return {
          action: "drop",
          reason: decision.reason ?? `dropped_by_inbound_filter:${filterName}`,
        };
      }
      if (decision.action === "defer") {
        const delayMs =
          typeof decision.delayMs === "number" && Number.isFinite(decision.delayMs)
            ? Math.max(1, Math.min(60_000, Math.floor(decision.delayMs)))
            : 50;
        return {
          action: "defer",
          delayMs,
          reason: decision.reason ?? `deferred_by_inbound_filter:${filterName}`,
        };
      }
      if (decision.textOverride !== undefined) {
        effectiveText = decision.textOverride;
        hasOverride = true;
      }
      if (decision.reason) {
        lastReason = decision.reason;
      }
    }

    return {
      action: "dispatch",
      ...(hasOverride ? { textOverride: effectiveText } : {}),
      ...(lastReason ? { reason: lastReason } : {}),
    };
  }

  private scheduleDeferredScope(
    scopeKey: string,
    delayMs: number,
    entry: DeferredScopeBuffer["latest"],
  ): void {
    const existing = this.deferredScopes.get(scopeKey);
    const msgItem: DeferredScopeMessageItem = {
      eventId: entry.normalized.eventId,
      senderId: entry.normalized.senderId,
      ...(entry.normalized.senderLabel ? { senderName: entry.normalized.senderLabel } : {}),
      text: entry.normalized.text,
      timestampMs: entry.normalized.timestampMs,
    };

    const buffer: DeferredScopeBuffer = existing ?? {
      timer: null,
      messages: [],
      latest: entry,
    };
    if (buffer.timer) {
      clearTimeout(buffer.timer);
      buffer.timer = null;
    }
    if (!buffer.messages.some((m) => m.eventId === msgItem.eventId)) {
      buffer.messages.push(msgItem);
    }
    buffer.latest = entry;
    buffer.timer = setTimeout(() => {
      void this.flushDeferredScope(scopeKey);
    }, delayMs);
    this.deferredScopes.set(scopeKey, buffer);
  }

  private async flushDeferredScope(scopeKey: string): Promise<void> {
    if (!this.online) return;
    const buffer = this.deferredScopes.get(scopeKey);
    if (!buffer) return;
    buffer.timer = null;

    const latest = buffer.latest;
    const enabledCurrent = this.deps.worldState
      .listBindings()
      .filter((b) => b.enabled && b.scopeKey === scopeKey && b.on !== "off");
    const effectiveBindings = this.deduplicateBindingsByScopeSession(
      enabledCurrent.length > 0
        ? this.prioritizeExactPassThroughBindings(enabledCurrent)
        : latest.wakingBindings.filter((b) => this.deps.worldState.findBinding(b.name)?.enabled),
    );
    if (effectiveBindings.length === 0) {
      this.deferredScopes.delete(scopeKey);
      return;
    }

    const activePrimary = effectiveBindings[0]!;
    let effectiveNormalized = latest.normalized;

    if (this.inboundFilters.size > 0) {
      const decision = await this.evaluateInboundFilters({
        scopeKey,
        primary: activePrimary,
        normalized: latest.normalized,
        deferredMessages: [...buffer.messages],
      });
      if (decision.action === "drop") {
        this.deferredScopes.delete(scopeKey);
        this.recordActivity({
          kind: "skipped",
          status: "info",
          platform: latest.normalized.platform,
          scopeKey,
          chatLabel: activePrimary.chatLabel,
          sessionId: activePrimary.sessionId,
          summary: `「${activePrimary.chatLabel}」暂缓消息已被前置过滤器丢弃，未唤醒 AI`,
          ...(decision.reason ? { detail: decision.reason } : {}),
        });
        return;
      }
      if (decision.action === "defer") {
        buffer.timer = setTimeout(() => {
          void this.flushDeferredScope(scopeKey);
        }, decision.delayMs);
        return;
      }
      if (decision.textOverride !== undefined) {
        effectiveNormalized = { ...latest.normalized, text: decision.textOverride };
      }
    }

    this.deferredScopes.delete(scopeKey);
    await this.dispatchInboundToBindings({
      scopeKey,
      normalized: effectiveNormalized,
      wakingBindings: effectiveBindings,
      lease: latest.lease,
      viaWorldRuntime: latest.viaWorldRuntime,
      autoCreatedSession: latest.autoCreatedSession,
      req: { ...latest.req, waitForReplyMs: 0 },
    });
  }

  private async dispatchInboundToBindings(args: {
    scopeKey: string;
    normalized: NormalizedFrame;
    wakingBindings: WorldBindingRecord[];
    lease: WorldReplyLease | null;
    viaWorldRuntime: boolean;
    autoCreatedSession: boolean;
    req: WorldIngestRequest;
  }): Promise<WorldIngestResult> {
    const { scopeKey, normalized, lease, viaWorldRuntime, autoCreatedSession, req } = args;
    const wakingBindings = this.deduplicateBindingsByScopeSession(args.wakingBindings);
    const activePrimary = wakingBindings[0]!;
    const inputRecords = await this.buildExternalInboundRecords(activePrimary, normalized);
    if (!inputRecords || inputRecords.length === 0) {
      this.recordActivity({
        kind: "skipped",
        status: "info",
        platform: normalized.platform,
        scopeKey,
        chatLabel: activePrimary.chatLabel,
        sessionId: activePrimary.sessionId,
        summary: `「${activePrimary.chatLabel}」收到空内容消息，已跳过`,
      });
      return {
        outcome: "ignored",
        reason: "empty_payload",
        scopeKey,
        eventId: normalized.eventId,
        viaWorldRuntime,
      };
    }

    this.recordActivity({
      kind: "inbound",
      status: "ok",
      platform: normalized.platform,
      scopeKey,
      chatLabel: activePrimary.chatLabel,
      sessionId: activePrimary.sessionId,
      summary: `收到 ${PLATFORM_LABELS[normalized.platform]}「${activePrimary.chatLabel}」消息，已转交 AI 对话处理`,
      ...(this.safeActivityPreview(normalized.text)
        ? { detail: this.safeActivityPreview(normalized.text) }
        : {}),
    });

    const replyPromises: Array<Promise<WorldOutboxReceipt[]>> = [];
    const trackedDeliveries: WorldDeliveryRecord[] = [];
    for (const [idx, binding] of wakingBindings.entries()) {
      const dispatchKey = `${binding.scopeKey}::${normalized.eventId}::${binding.sessionId}`;
      if (this.dispatchedEventSessions.has(dispatchKey)) {
        continue;
      }
      this.rememberDispatchedEventSession(dispatchKey);
      const bindingLease = idx === 0 ? lease : null;
      const deliveryRec = this.createDeliveryRecord(binding, normalized.eventId, req);
      trackedDeliveries.push(deliveryRec);
      const replyPromise = this.dispatchToSession(
        binding,
        normalized,
        inputRecords,
        bindingLease,
        deliveryRec,
        req,
      );
      replyPromises.push(replyPromise);
    }

    const waitMs =
      typeof req.waitForReplyMs === "number" && Number.isFinite(req.waitForReplyMs)
        ? Math.max(0, Math.min(60_000, Math.floor(req.waitForReplyMs)))
        : 0;

    if (waitMs > 0) {
      const combined = Promise.all(replyPromises).then((lists) => lists.flat());
      const raced = await Promise.race([
        combined.then((receipts) => ({ done: true as const, receipts })),
        new Promise<{ done: false; receipts: WorldOutboxReceipt[] }>((resolve) =>
          setTimeout(() => resolve({ done: false, receipts: [] }), waitMs),
        ),
      ]);
      if (!raced.done) {
        for (const d of trackedDeliveries) {
          if (d.state === "waiting") {
            this.transitionDelivery(
              d,
              "running_deferred",
              "前台等待超时，后台任务继续运行，完成后将自动复核目标并延迟投递。",
            );
          }
        }
      }
      return {
        outcome: "dispatched",
        scopeKey,
        eventId: normalized.eventId,
        sessionId: activePrimary.sessionId,
        autoCreatedSession,
        viaWorldRuntime,
        bindingNames: wakingBindings.map((b) => b.name),
        receipts: raced.receipts,
        ...(trackedDeliveries[0] ? { delivery: { ...trackedDeliveries[0] } } : {}),
        pending: !raced.done,
      };
    }

    // Background execution: mark as running_deferred immediately & log unhandled rejections cleanly.
    for (const d of trackedDeliveries) {
      if (d.state === "waiting") {
        this.transitionDelivery(
          d,
          "running_deferred",
          "已转入后台延迟投递模式，任务完成后将执行账号指纹、目标路径与回复窗口复核。",
        );
      }
    }
    void Promise.all(replyPromises).catch((err: unknown) => {
      this.log(`[world] background task delivery error: ${err instanceof Error ? err.message : String(err)}`);
    });

    return {
      outcome: "dispatched",
      scopeKey,
      eventId: normalized.eventId,
      sessionId: activePrimary.sessionId,
      autoCreatedSession,
      viaWorldRuntime,
      bindingNames: wakingBindings.map((b) => b.name),
      ...(trackedDeliveries[0] ? { delivery: { ...trackedDeliveries[0] } } : {}),
      pending: true,
    };
  }

  private async handleDiscordSlashCommand(
    cmd: ParsedDiscordSlashCommand,
    req: WorldIngestRequest,
    nowMs: number,
  ): Promise<WorldIngestResult> {
    this.inboundCount += 1;
    this.lastEventAt = new Date(nowMs).toISOString();

    const allBindings = this.deps.worldState.listBindings();
    const enabledBindings = allBindings.filter((b) => b.enabled && b.scopeKey === cmd.scopeKey);
    const primary = enabledBindings[0] ?? allBindings.find((b) => b.scopeKey === cmd.scopeKey);

    const sendSlashReply = async (text: string, sessionIdOverride?: string): Promise<WorldOutboxReceipt> => {
      const hasLiveTransport = Boolean(this.transportSupervisor.getTransport("discord", cmd.botId));
      if (hasLiveTransport && cmd.interactionToken) {
        const followup = await this.transportSupervisor.callAction("discord", cmd.botId, {
          scopeKey: cmd.scopeKey,
          chatId: cmd.chatId,
          chatKind: cmd.chatKind,
          ...(cmd.threadId ? { threadId: cmd.threadId } : {}),
          action: "discord.interaction.followup",
          args: {
            ...(cmd.applicationId ? { applicationId: cmd.applicationId } : {}),
            interactionToken: cmd.interactionToken,
            content: text,
          },
          eventId: cmd.interactionId,
        });
        const receipt: WorldOutboxReceipt = {
          id: `out_${randomUUID().slice(0, 12)}`,
          scopeKey: cmd.scopeKey,
          platform: "discord",
          botId: cmd.botId,
          chatId: cmd.chatId,
          ...(cmd.threadId ? { threadId: cmd.threadId } : {}),
          replyToMessageId: cmd.interactionId,
          sessionId: sessionIdOverride ?? primary?.sessionId ?? "discord_slash",
          text,
          markdown: true,
          deliveredAt: new Date(this.now()).toISOString(),
          viaWorldRuntime: false,
          transportDelivered: followup.ok,
          ...(followup.ok ? {} : { transportError: followup.errorMessage ?? followup.errorCode }),
        };
        this.outbox.push(receipt);
        while (this.outbox.length > MAX_OUTBOX_ENTRIES) this.outbox.shift();
        this.outboundCount += 1;
        this.lastEventAt = receipt.deliveredAt;
        return receipt;
      }

      const nowIso = new Date(nowMs).toISOString();
      const syntheticBinding: WorldBindingRecord = primary ?? {
        name: `discord-slash:${cmd.botId}`,
        scopeKey: cmd.scopeKey,
        sessionId: sessionIdOverride ?? "discord_slash",
        botId: cmd.botId,
        platform: "discord",
        chatKind: cmd.chatKind,
        chatLabel: cmd.chatLabel,
        ...(cmd.topicLabel ? { topicLabel: cmd.topicLabel } : {}),
        on: "mention",
        observe: false,
        back: "reply",
        emit: "final",
        split: false,
        markdown: true,
        retainHistory: false,
        enabled: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      return await this.deliverOutbound({
        binding: sessionIdOverride ? { ...syntheticBinding, sessionId: sessionIdOverride } : syntheticBinding,
        chatId: cmd.chatId,
        ...(cmd.threadId ? { threadId: cmd.threadId } : {}),
        replyToMessageId: cmd.interactionId,
        text,
        markdown: true,
        lease: null,
        activitySummary: `已响应 Discord 斜杠命令 /${cmd.commandName}（${syntheticBinding.chatLabel}）`,
      });
    };

    if (cmd.commandName === "status") {
      const historyPolicy = this.deps.messagingHistory.getPolicy(cmd.scopeKey);
      const localHistoryCount = this.deps.messagingHistory.countScope(cmd.scopeKey);
      const matrix = this.buildScopeCapabilityMatrix({
        platform: "discord",
        chatKind: cmd.chatKind,
        ...(primary?.topicLabel ?? cmd.topicLabel
          ? { topicLabel: primary?.topicLabel ?? cmd.topicLabel }
          : {}),
        capabilities: {
          mentionOnly: primary ? primary.on === "mention" : true,
          observeAll: primary ? primary.on === "all" || primary.observe : false,
          proactiveSend: primary ? primary.enabled && primary.back === "send" : false,
          localHistoryEnabled: historyPolicy.retain || primary?.retainHistory === true,
          localHistoryCount,
        },
        ...(primary ? { binding: primary } : {}),
      });
      const allowedCaps = matrix
        .filter((c) => c.status === "allowed")
        .map((c) => c.label)
        .slice(0, 6);
      const lockedCaps = matrix
        .filter((c) => c.status === "locked")
        .map((c) => c.label)
        .slice(0, 4);
      const statusText = this.formatScopeStatusMessage(
        cmd.scopeKey,
        primary,
        cmd.chatLabel,
        cmd.topicLabel,
      );
      const lines = [
        statusText,
        `• 本机记录：${historyPolicy.retain || primary?.retainHistory ? `已开启（${localHistoryCount} 条）` : "未开启"}`,
        ...(allowedCaps.length > 0 ? [`• 可用能力：${allowedCaps.join("、")}`] : []),
        ...(lockedCaps.length > 0 ? [`• 未开通能力：${lockedCaps.join("、")}`] : []),
      ];
      const receipt = await sendSlashReply(lines.join("\n"));
      return {
        outcome: "observed",
        reason: "discord_slash_status",
        scopeKey: cmd.scopeKey,
        eventId: cmd.interactionId,
        ...(primary ? { sessionId: primary.sessionId, bindingNames: enabledBindings.map((b) => b.name) } : {}),
        receipts: [receipt],
      };
    }

    if (cmd.commandName === "stop") {
      const activeTurn = primary ? this.activeTurnsBySession.get(primary.sessionId) : undefined;
      const triggerOrigin = primary ? this.activeTriggerBySession.get(primary.sessionId) : undefined;
      const isTrusted = this.isTrustedController("discord", cmd.botId, cmd.senderId);
      const isOriginating = Boolean(
        cmd.senderId &&
          ((activeTurn?.senderId && activeTurn.senderId === cmd.senderId) ||
            (triggerOrigin?.senderId && triggerOrigin.senderId === cmd.senderId)),
      );
      if (cmd.chatKind !== "private" && !isTrusted && !isOriginating) {
        const denyMsg =
          "权限不足：仅获授权的可信主人或当前任务的发起人可以在频道中使用 /stop 中止回复。";
        const receipt = await sendSlashReply(denyMsg);
        return {
          outcome: "denied",
          reason: "stop_unauthorized",
          scopeKey: cmd.scopeKey,
          eventId: cmd.interactionId,
          ...(primary ? { sessionId: primary.sessionId } : {}),
          receipts: [receipt],
        };
      }
      const stopRes = await this.abortScopeTurn(cmd.scopeKey, {
        ...(primary ? { sessionId: primary.sessionId } : {}),
        actor: cmd.senderLabel || cmd.senderId,
        reason: "discord_slash_stop",
      });
      const receipt = await sendSlashReply(stopRes.summary, stopRes.sessionId);
      return {
        outcome: "observed",
        reason: stopRes.aborted ? "turn_aborted" : "turn_not_running",
        scopeKey: cmd.scopeKey,
        eventId: cmd.interactionId,
        ...(stopRes.sessionId ? { sessionId: stopRes.sessionId } : {}),
        receipts: [receipt],
      };
    }

    if (cmd.commandName === "sessions") {
      const isTrusted = this.isTrustedController("discord", cmd.botId, cmd.senderId);
      if (cmd.chatKind !== "private" && !isTrusted) {
        const receipt = await sendSlashReply(
          "权限不足：仅获授权的可信主人或私聊可使用 /sessions 查看活跃会话列表。",
        );
        return {
          outcome: "denied",
          reason: "sessions_unauthorized",
          scopeKey: cmd.scopeKey,
          eventId: cmd.interactionId,
          receipts: [receipt],
        };
      }
      const summary = this.listActiveSessionsSummary({ platform: "discord", botId: cmd.botId });
      const receipt = await sendSlashReply(this.formatActiveSessionsMessage(summary));
      return {
        outcome: "observed",
        reason: "discord_slash_sessions",
        scopeKey: cmd.scopeKey,
        eventId: cmd.interactionId,
        receipts: [receipt],
      };
    }

    if (cmd.commandName === "relay") {
      const isTrusted = this.isTrustedController("discord", cmd.botId, cmd.senderId);
      if (!isTrusted) {
        const receipt = await sendSlashReply("权限不足：/relay 会话接力迁移仅限获授权的可信主人执行。");
        return {
          outcome: "denied",
          reason: "relay_unauthorized",
          scopeKey: cmd.scopeKey,
          eventId: cmd.interactionId,
          receipts: [receipt],
        };
      }
      const targetScope = asNonEmptyString(cmd.options.target ?? cmd.options.to ?? cmd.options.scopeKey) ?? "";
      const force = cmd.options.force === true;
      if (!targetScope) {
        const receipt = await sendSlashReply("用法：/relay target:<目标 scopeKey>");
        return {
          outcome: "observed",
          reason: "relay_usage_hint",
          scopeKey: cmd.scopeKey,
          eventId: cmd.interactionId,
          receipts: [receipt],
        };
      }
      try {
        const relayRes = await this.relaySession({
          fromScopeKey: cmd.scopeKey,
          toScopeKey: targetScope,
          force,
          actor: cmd.senderLabel || cmd.senderId,
        });
        const receipt = await sendSlashReply(`✅ ${relayRes.summary}`, relayRes.sessionId);
        return {
          outcome: "observed",
          reason: "session_relayed",
          scopeKey: cmd.scopeKey,
          eventId: cmd.interactionId,
          sessionId: relayRes.sessionId,
          receipts: [receipt],
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const receipt = await sendSlashReply(`❌ 会话接力迁移失败：${errMsg}`);
        return {
          outcome: err instanceof WorldControllerError && err.statusCode === 409 ? "conflict" : "denied",
          reason: err instanceof WorldControllerError ? err.code : "relay_failed",
          scopeKey: cmd.scopeKey,
          eventId: cmd.interactionId,
          receipts: [receipt],
        };
      }
    }

    if (cmd.commandName === "new") {
      const isAuthorized =
        cmd.chatKind === "private" ||
        req.authorizedReopen === true ||
        this.isTrustedController("discord", cmd.botId, cmd.senderId);
      if (!isAuthorized) {
        const denyMsg =
          "权限不足：仅获授权的可信主人可在频道中使用 /new 重开 AI 对话。请由可信主人操作，或前往电脑端「本机审批」处理。";
        this.recordActivity({
          kind: "approval",
          status: "warning",
          platform: "discord",
          scopeKey: cmd.scopeKey,
          chatLabel: primary?.chatLabel ?? cmd.chatLabel,
          ...(primary ? { sessionId: primary.sessionId } : {}),
          summary: `已拦截未授权的 Discord /new 指令（${cmd.senderLabel || cmd.senderId}）`,
          detail: denyMsg,
        });
        const receipt = await sendSlashReply(denyMsg);
        return {
          outcome: "denied",
          reason: "slash_new_untrusted_member",
          scopeKey: cmd.scopeKey,
          eventId: cmd.interactionId,
          ...(primary ? { sessionId: primary.sessionId } : {}),
          receipts: [receipt],
        };
      }

      if (!primary || enabledBindings.length === 0) {
        const receipt = await sendSlashReply(
          "当前频道尚未绑定已启用的 AI 对话，请先在「我的机器人与群」中关联对话后再使用 /new。",
        );
        return {
          outcome: "ignored",
          reason: "unbound",
          scopeKey: cmd.scopeKey,
          eventId: cmd.interactionId,
          receipts: [receipt],
        };
      }

      const oldSessionId = primary.sessionId;
      const created = await this.createRotatedSession(
        primary,
        `${PLATFORM_LABELS[primary.platform]} · ${primary.chatLabel}${primary.topicLabel ? ` / ${primary.topicLabel}` : ""}`,
      );
      for (const b of enabledBindings) {
        this.deps.worldState.patchBinding(b.name, { sessionId: created.sessionId });
      }
      this.sync();
      const receipt = await sendSlashReply(
        `✅ 已开启全新 AI 对话（新会话：\`${created.sessionId}\`），后续消息将进入新会话继续对话。`,
        created.sessionId,
      );
      return {
        outcome: "rotated",
        scopeKey: cmd.scopeKey,
        eventId: cmd.interactionId,
        oldSessionId,
        newSessionId: created.sessionId,
        sessionId: created.sessionId,
        bindingNames: enabledBindings.map((b) => b.name),
        receipts: [receipt],
      };
    }

    // `/share` — NEVER bypasses approval! Always creates a real `cross_group_share` approval.
    if (!primary) {
      const receipt = await sendSlashReply(
        "当前频道尚未绑定 AI 对话，无法发起跨群共享审批。请先在「我的机器人与群」中关联对话。",
      );
      return {
        outcome: "ignored",
        reason: "unbound",
        scopeKey: cmd.scopeKey,
        eventId: cmd.interactionId,
        receipts: [receipt],
      };
    }
    if (primary.chatKind !== "group") {
      const receipt = await sendSlashReply("私聊会话严格隔离，不允许参与跨群共享。");
      return {
        outcome: "denied",
        reason: "world_private_share_forbidden",
        scopeKey: cmd.scopeKey,
        eventId: cmd.interactionId,
        sessionId: primary.sessionId,
        receipts: [receipt],
      };
    }

    const rawTarget = asNonEmptyString(cmd.options.target);
    let resolvedTargetScopeKey: string | undefined;
    if (rawTarget) {
      const lowerTarget = rawTarget.toLowerCase();
      const otherGroups = allBindings.filter(
        (b) => b.enabled && b.chatKind === "group" && b.scopeKey !== cmd.scopeKey,
      );
      const matchedTarget =
        otherGroups.find((b) => b.scopeKey === rawTarget) ??
        otherGroups.find(
          (b) =>
            b.chatLabel.toLowerCase() === lowerTarget ||
            b.chatLabel.toLowerCase().includes(lowerTarget),
        );
      resolvedTargetScopeKey = matchedTarget?.scopeKey ?? rawTarget;
    }

    try {
      const { approval } = this.requestCrossGroupShare(cmd.scopeKey, {
        ...(resolvedTargetScopeKey ? { targetScopeKey: resolvedTargetScopeKey } : {}),
        requestedBy: cmd.senderLabel || cmd.senderId,
      });
      const receipt = await sendSlashReply(
        `🔐 已提交跨群共享本机审批（审批编号：\`${approval.id}\`，v${approval.viewVersion ?? 1}），绝不会自动跳过审批。请由获授权的主人在 Penguin「本机审批」或私聊审批卡片中确认。`,
      );
      return {
        outcome: "approval_requested",
        scopeKey: cmd.scopeKey,
        eventId: cmd.interactionId,
        sessionId: primary.sessionId,
        bindingNames: enabledBindings.map((b) => b.name),
        approval,
        receipts: [receipt],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const receipt = await sendSlashReply(`无法发起跨群共享审批：${msg}`);
      return {
        outcome: "denied",
        reason: err instanceof WorldControllerError ? err.code : "share_request_failed",
        scopeKey: cmd.scopeKey,
        eventId: cmd.interactionId,
        sessionId: primary.sessionId,
        receipts: [receipt],
      };
    }
  }

  /**
   * Executes real side effects when a local approval is resolved via `/api/world/approvals/:id/resolve`.
   */
  async executeApproval(approval: WorldApprovalRecord): Promise<WorldApprovalEffect> {
    if (approval.status !== "approved") {
      return {
        applied: false,
        kind: approval.kind,
        summary: "已拒绝该请求，未执行外部操作。",
      };
    }

    const allBindings = this.deps.worldState.listBindings();

    if (approval.kind === "group_reopen") {
      const bindingName = asNonEmptyString(approval.payload.bindingName);
      const targets = allBindings.filter(
        (b) =>
          (bindingName && b.name === bindingName) ||
          (approval.sourceScopeKey && b.scopeKey === approval.sourceScopeKey),
      );
      const anchor = targets[0];
      if (!anchor) {
        return {
          applied: false,
          kind: "group_reopen",
          summary: "已批准，但未找到对应的群挂载记录。",
        };
      }
      const created = await this.createRotatedSession(
        anchor,
        `${PLATFORM_LABELS[anchor.platform]} · ${anchor.chatLabel}${anchor.topicLabel ? ` / ${anchor.topicLabel}` : ""}`,
        approval.sessionId,
      );
      const updatedBindings: string[] = [];
      for (const b of targets) {
        this.deps.worldState.patchBinding(b.name, { sessionId: created.sessionId });
        updatedBindings.push(b.name);
      }
      this.sync();
      const parsed = parseScopeKey(anchor.scopeKey, anchor.platform, anchor.botId, anchor.chatKind);
      const receipt = await this.deliverOutbound({
        binding: { ...anchor, sessionId: created.sessionId },
        chatId: parsed.chatId,
        threadId: parsed.threadId,
        text: "主人已批准单群重开授权，已自动切换至全新会话（原会话记录已保留）。",
        markdown: anchor.markdown,
        lease: null,
      });
      const deliveredOk = receipt.transportDelivered !== false;
      const failReason = !deliveredOk
        ? /主动消息|主动在群聊内发言|proactive/i.test(receipt.transportError ?? "")
          ? "该群未开启 QQ 群主动发言开关，未发送进群通知（新会话已生效，不影响在群里 @ 机器人正常聊天）"
          : (receipt.transportError ?? "群通知未能实时送达（新会话已生效）")
        : undefined;
      const deliveryResults: WorldApprovalDeliveryResult[] = [
        {
          scopeKey: anchor.scopeKey,
          chatLabel: anchor.chatLabel,
          delivered: deliveredOk,
          ...(failReason ? { reason: failReason } : {}),
          receiptId: receipt.id,
        },
      ];
      return {
        applied: true,
        kind: "group_reopen",
        summary: deliveredOk
          ? "已批准并自动切换至新会话（原会话已保留）。"
          : `已批准并切换至新会话（原会话已保留）；但「${anchor.chatLabel}」${failReason}。`,
        newSessionId: created.sessionId,
        updatedBindings,
        receiptId: receipt.id,
        deliveryResults,
      };
    }

    if (approval.kind === "cross_group_share") {
      const sourceBindings = allBindings.filter(
        (b) =>
          b.chatKind === "group" &&
          ((approval.sourceScopeKey && b.scopeKey === approval.sourceScopeKey) ||
            (typeof approval.payload.sourceBindingName === "string" &&
              b.name === approval.payload.sourceBindingName)),
      );
      const targetBindings = allBindings.filter(
        (b) =>
          b.chatKind === "group" &&
          ((approval.targetScopeKey && b.scopeKey === approval.targetScopeKey) ||
            (typeof approval.payload.targetBindingName === "string" &&
              b.name === approval.payload.targetBindingName)),
      );
      const combined = new Map<string, WorldBindingRecord>();
      for (const b of [...sourceBindings, ...targetBindings]) {
        // Strict invariant: cross-group sharing NEVER touches private/DM bindings.
        if (b.chatKind === "group") combined.set(b.name, b);
      }
      const anchor = sourceBindings[0] ?? targetBindings[0];
      if (!anchor) {
        return {
          applied: false,
          kind: "cross_group_share",
          summary: "已批准，但未找到可参与共享的群挂载记录。",
        };
      }
      const srcLabel = sourceBindings[0]?.chatLabel ?? "源群";
      const tgtLabel = targetBindings[0]?.chatLabel ?? "目标群";
      const created = await this.createRotatedSession(
        anchor,
        `跨群共享 · ${srcLabel} ↔ ${tgtLabel}`,
        approval.sessionId,
      );
      const updatedBindings: string[] = [];
      for (const b of combined.values()) {
        this.deps.worldState.patchBinding(b.name, { sessionId: created.sessionId });
        updatedBindings.push(b.name);
      }
      this.sync();

      let lastReceiptId: string | undefined;
      const deliveryResults: WorldApprovalDeliveryResult[] = [];
      for (const b of combined.values()) {
        const parsed = parseScopeKey(b.scopeKey, b.platform, b.botId, b.chatKind);
        const r = await this.deliverOutbound({
          binding: { ...b, sessionId: created.sessionId },
          chatId: parsed.chatId,
          threadId: parsed.threadId,
          text: `主人已批准跨群共享，本群已挂载至新的共享会话（${srcLabel} ↔ ${tgtLabel}）。`,
          markdown: b.markdown,
          lease: null,
        });
        lastReceiptId = r.id;
        const ok = r.transportDelivered !== false;
        const failReason = !ok
          ? /主动消息|主动在群聊内发言|proactive/i.test(r.transportError ?? "")
            ? "未开启 QQ 群主动发言开关，未发送进群通知（共享已生效，不影响在群里 @ 机器人正常聊天）"
            : (r.transportError ?? "未能实时送达进群通知（共享已生效）")
          : undefined;
        deliveryResults.push({
          scopeKey: b.scopeKey,
          chatLabel: b.chatLabel,
          delivered: ok,
          ...(failReason ? { reason: failReason } : {}),
          receiptId: r.id,
        });
      }
      const deliveredNames = deliveryResults.filter((d) => d.delivered).map((d) => `「${d.chatLabel}」`);
      const failedItems = deliveryResults.filter((d) => !d.delivered);
      const summaryText =
        failedItems.length === 0
          ? "已批准并创建全新共享会话，相关群挂载已同步切换（未触碰任何私聊）。"
          : `跨群共享已生效（未触碰任何私聊）：${
              deliveredNames.length > 0 ? `已通知${deliveredNames.join("、")}；` : ""
            }${failedItems
              .map((f) => `「${f.chatLabel}」${f.reason ?? "未发送进群通知"}`)
              .join("；")}。`;

      this.recordActivity({
        kind: "isolation",
        status: failedItems.length > 0 ? "warning" : "ok",
        platform: anchor.platform,
        scopeKey: anchor.scopeKey,
        chatLabel: `${srcLabel} ↔ ${tgtLabel}`,
        sessionId: created.sessionId,
        summary: `已启用跨群共享上下文：「${srcLabel}」↔「${tgtLabel}」`,
        detail:
          failedItems.length > 0
            ? `${summaryText}（共享会话 ${created.sessionId}）`
            : `共享会话 ${created.sessionId}（绝不触碰任何私聊）`,
      });
      return {
        applied: true,
        kind: "cross_group_share",
        summary: summaryText,
        newSessionId: created.sessionId,
        updatedBindings,
        ...(lastReceiptId ? { receiptId: lastReceiptId } : {}),
        deliveryResults,
      };
    }

    if (approval.kind === "github_pr_merge") {
      const scopeKey = approval.sourceScopeKey ?? approval.targetScopeKey ?? "";
      const ghParsed = parseGitHubScopePath(scopeKey);
      const botId = asNonEmptyString(approval.payload.botId) ?? ghParsed?.botId ?? "default";
      const owner = asNonEmptyString(approval.payload.owner) ?? ghParsed?.owner ?? "";
      const repo = asNonEmptyString(approval.payload.repo) ?? ghParsed?.repo ?? "";
      const prNumberRaw = approval.payload.prNumber ?? approval.payload.number ?? ghParsed?.number;
      const prNumber =
        typeof prNumberRaw === "number" && Number.isInteger(prNumberRaw) && prNumberRaw > 0
          ? prNumberRaw
          : typeof prNumberRaw === "string" && /^\d+$/.test(prNumberRaw.trim())
            ? Number(prNumberRaw.trim())
            : null;
      if (!owner || !repo || !prNumber) {
        return {
          applied: false,
          kind: "github_pr_merge",
          summary: "已批准，但缺少有效的 GitHub 仓库或 PR 编号，未能执行合并。",
        };
      }
      const mergeMethodRaw = asNonEmptyString(approval.payload.mergeMethod ?? approval.payload.merge_method);
      const mergeMethod: "merge" | "squash" | "rebase" =
        mergeMethodRaw === "squash" || mergeMethodRaw === "rebase" ? mergeMethodRaw : "merge";
      const commitTitle = asNonEmptyString(approval.payload.commitTitle ?? approval.payload.commit_title);
      const commitMessage = asNonEmptyString(approval.payload.commitMessage ?? approval.payload.commit_message);
      const sha = asNonEmptyString(approval.payload.sha);

      const transport = this.transportSupervisor.getTransport("github", botId);
      if (!transport) {
        return {
          applied: false,
          kind: "github_pr_merge",
          summary: `未找到在线的 GitHub App 实时通道（botId=${botId}），无法执行 ${owner}/${repo} #${prNumber} 合并。请先确保 GitHub 机器人在线后再试。`,
        };
      }

      const mergeRes = await this.transportSupervisor.callAction("github", botId, {
        scopeKey: scopeKey || buildGitHubScopeKey({ botId, owner, repo, resourceKind: "pr", number: prNumber }),
        chatId: `${owner}/${repo}`,
        chatKind: "group",
        threadId: String(prNumber),
        action: "github.pr.merge",
        args: {
          owner,
          repo,
          pullNumber: prNumber,
          prNumber,
          number: prNumber,
          merge_method: mergeMethod,
          ...(commitTitle ? { commit_title: commitTitle } : {}),
          ...(commitMessage ? { commit_message: commitMessage } : {}),
          ...(sha ? { sha } : {}),
        },
      });

      if (!mergeRes.ok) {
        const rawErr = mergeRes.errorMessage || mergeRes.errorCode || "merge_failed";
        const isPermissionErr = /403|forbidden|resource not accessible|permission|contents/i.test(
          `${mergeRes.errorCode ?? ""} ${rawErr}`,
        );
        const failSummary = isPermissionErr
          ? `合并 GitHub PR ${owner}/${repo} #${prNumber} 失败（权限不足）：${rawErr}。请在 GitHub App 设置中确认已开通「Contents: Read & Write」与「Pull requests: Read & Write」权限。`
          : `合并 GitHub PR ${owner}/${repo} #${prNumber} 失败（${mergeRes.errorCode ?? "merge_failed"}）：${rawErr}。`;
        return {
          applied: false,
          kind: "github_pr_merge",
          summary: failSummary,
        };
      }

      const mergeSha = asNonEmptyString(mergeRes.result?.sha);
      const effectiveScopeKey =
        scopeKey || buildGitHubScopeKey({ botId, owner, repo, resourceKind: "pr", number: prNumber });
      const prBinding =
        allBindings.find((b) => b.scopeKey === effectiveScopeKey) ??
        allBindings.find((b) => b.name === approval.payload.bindingName);
      let receiptId: string | undefined;
      let deliveryResults: WorldApprovalDeliveryResult[] | undefined;
      if (prBinding) {
        try {
          const r = await this.deliverOutbound({
            binding: prBinding,
            chatId: `${owner}/${repo}`,
            threadId: String(prNumber),
            text: `主人已批准合并请求，已通过 ${mergeMethod} 方式完成 PR #${prNumber} 合并${mergeSha ? `（Commit SHA: \`${mergeSha.slice(0, 12)}\`）` : ""}。`,
            markdown: true,
            lease: null,
            activitySummary: `已批准并合并 GitHub PR ${owner}/${repo} #${prNumber}`,
          });
          receiptId = r.id;
          deliveryResults = [
            {
              scopeKey: prBinding.scopeKey,
              chatLabel: prBinding.chatLabel,
              delivered: r.transportDelivered !== false,
              ...(r.transportDelivered === false && r.transportError ? { reason: r.transportError } : {}),
              receiptId: r.id,
            },
          ];
        } catch {
          // Best-effort PR notification
        }
      }
      return {
        applied: true,
        kind: "github_pr_merge",
        summary: `已批准并成功合并 GitHub PR ${owner}/${repo} #${prNumber}（方式：${mergeMethod}${mergeSha ? `，SHA: ${mergeSha.slice(0, 12)}` : ""}）。`,
        ...(receiptId ? { receiptId } : {}),
        ...(deliveryResults ? { deliveryResults } : {}),
      };
    }

    // file_send
    const scopeKey = approval.targetScopeKey ?? approval.sourceScopeKey;
    const binding =
      allBindings.find((b) => b.scopeKey === scopeKey) ??
      allBindings.find((b) => b.name === approval.payload.bindingName);
    if (!binding && !scopeKey) {
      return {
        applied: false,
        kind: "file_send",
        summary: "已批准，但缺少目标群信息，未发送文件。",
      };
    }
    const effectiveScopeKey = binding?.scopeKey ?? scopeKey!;
    const parsed = parseScopeKey(
      effectiveScopeKey,
      binding?.platform ?? "qq",
      binding?.botId ?? "default",
      binding?.chatKind ?? "group",
    );
    const filePath = asNonEmptyString(approval.payload.filePath);
    const fileName =
      asNonEmptyString(approval.payload.fileName) ??
      (filePath ? path.basename(filePath) : undefined);
    const rawKind = asNonEmptyString(approval.payload.fileKind ?? approval.payload.kind);
    const fileKind: "image" | "file" | "voice" =
      rawKind === "image" || rawKind === "voice" || rawKind === "file"
        ? rawKind
        : /\.(png|jpe?g|gif|webp|bmp)$/i.test(fileName ?? filePath ?? "")
          ? "image"
          : /\.(ogg|opus|mp3|wav|amr|m4a)$/i.test(fileName ?? filePath ?? "")
            ? "voice"
            : "file";
    const mimeType = asNonEmptyString(approval.payload.mimeType);
    const outboundAttachments: WorldTransportOutboundRequest["attachments"] = filePath
      ? [
          {
            kind: fileKind,
            filePath,
            ...(fileName ? { fileName } : {}),
            ...(mimeType ? { mimeType } : {}),
          },
        ]
      : undefined;

    const fileNote =
      fileName ??
      asNonEmptyString(approval.payload.requestText) ??
      approval.title;
    const effectiveBinding: WorldBindingRecord = binding ?? {
      name: "approved-file-send",
      scopeKey: effectiveScopeKey,
      sessionId: approval.sessionId ?? "approved",
      botId: parsed.botId,
      platform: parsed.platform,
      chatKind: parsed.chatKind,
      chatLabel: parsed.chatId,
      on: "mention",
      observe: false,
      back: "send",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: this.deps.messagingHistory.getPolicy(effectiveScopeKey).retain,
      enabled: true,
      createdAt: new Date(this.now()).toISOString(),
      updatedAt: new Date(this.now()).toISOString(),
    };
    const receipt = await this.deliverOutbound({
      binding: effectiveBinding,
      chatId: parsed.chatId,
      threadId: parsed.threadId,
      text: `主人已批准文件发送请求，已投递：${fileNote}`,
      markdown: binding?.markdown ?? true,
      lease: null,
      ...(outboundAttachments ? { attachments: outboundAttachments } : {}),
      ...(outboundAttachments
        ? {
            activitySummary: `已批准并上传文件至 ${PLATFORM_LABELS[effectiveBinding.platform]}「${effectiveBinding.chatLabel}」：${fileNote}`,
          }
        : {}),
    });
    return {
      applied: true,
      kind: "file_send",
      summary:
        receipt.transportDelivered && receipt.attachments && receipt.attachments.length > 0
          ? `已批准并完成外部群聊文件上传与投递（${fileNote}）。`
          : "已批准并完成外部群聊文件投递。",
      receiptId: receipt.id,
    };
  }

  // ---- Internal: Real `world-im` runtime loading & mounting ----

  private candidateRuntimePaths(): string[] {
    const out: string[] = [];
    const push = (p: string | undefined) => {
      if (!p) return;
      const resolved = path.resolve(p);
      if (!out.includes(resolved)) out.push(resolved);
    };

    push(this.deps.runtimePath);
    push(process.env.PENGUIN_WORLD_RUNTIME_PATH);

    const bases: string[] = [process.cwd()];
    try {
      let cur = path.dirname(fileURLToPath(import.meta.url));
      for (let i = 0; i < 6; i += 1) {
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

  private async loadWorldRuntime(): Promise<void> {
    if (this.worldMod) return;
    for (const candidate of this.candidateRuntimePaths()) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const mod = (await import(/* @vite-ignore */ pathToFileURL(candidate).href)) as WorldImModule;
        if (typeof mod.negotiate !== "function") continue;
        const negotiated = mod.negotiate({
          major: 1,
          required: REQUIRED_WORLD_FEATURES,
        });
        this.worldMod = mod;
        this.worldRuntimePath = candidate;
        this.worldProtocolMajor = negotiated.major;
        this.worldFeatures = [...negotiated.features];
        return;
      } catch (err) {
        this.log(
          `[world] failed to load world-im runtime at ${candidate}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    this.log("[world] world-im runtime not found on disk; running in fallback mode");
  }

  private mountBotReceiver(
    platform: WorldPlatform,
    botId: string,
    bindings: WorldBindingRecord[],
    account?: WorldAccountRecord,
  ): MountedReceiverEntry {
    // Deduplicate scopes under this bot.
    const scopeMap = new Map<string, WorldBindingRecord>();
    for (const b of bindings) {
      if (!scopeMap.has(b.scopeKey)) scopeMap.set(b.scopeKey, b);
    }
    const scopes = [...scopeMap.values()];
    const routeByScope = new Map<string, { on: string; key: string; match: string; subscription: string }>();
    const transportCalls: Array<Record<string, unknown>> = [];
    const accCfg = account?.config ?? {};

    if (!this.worldMod || scopes.length === 0 || platform === "wechat" || platform === "github") {
      return {
        platform,
        botId,
        mode:
          platform === "wechat"
            ? "wechat-fallback"
            : platform === "github"
              ? "github-app"
              : `${platform}-account-standby`,
        connection: this.online ? "ready" : "idle",
        scopeCount: scopes.length,
        viaWorldRuntime: Boolean(this.worldMod && platform !== "wechat" && platform !== "github"),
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
      transportCalls.push({ ...payload, sentAt: this.now() });
      return { ok: true };
    };

    try {
      if (platform === "qq") {
        const appId = toWorldId(asNonEmptyString(accCfg.appId) ?? botId, "qqapp");
        const seenKeys = new Set<string>();
        const channelList: Array<{ scopeKey: string; subscription: string; channel: Record<string, unknown> }> = [];
        for (const [idx, b] of scopes.entries()) {
          const parsed = parseScopeKey(b.scopeKey, "qq", botId, b.chatKind);
          const peer = this.worldMod.qqPeer(appId, parsed.chatKind, parsed.chatId);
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
        const rec = this.worldMod.qqReceiver(
          this.receiverToken,
          { appId, alias: "qq", channels: channelList.map((c) => c.channel) },
          this.now,
        );
        rec.state("ready");
        this.subscribeReceiverRoutes(rec, channelList, routeByScope);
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
        const rec = this.worldMod.feishuReceiver(
          this.receiverToken,
          { appId, tenantKey, alias: "fs", channels: channelList.map((c) => c.channel) },
          this.now,
        );
        rec.state("ready", { selfOpenId, send: transportSend });
        this.subscribeReceiverRoutes(rec, channelList, routeByScope);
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
        const rec = this.worldMod.telegramReceiver(
          this.receiverToken,
          { botId: tgBotId, alias: "tg", channels: channelList.map((c) => c.channel) },
          this.now,
        );
        rec.state("ready", { selfId: tgBotId, selfUsername, send: transportSend });
        this.subscribeReceiverRoutes(rec, channelList, routeByScope);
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
        const rec = this.worldMod.discordReceiver(
          this.receiverToken,
          {
            applicationId,
            ...(guildId ? { guildId } : {}),
            alias: "dc",
            messageContentIntent: true,
            channels: channelList.map((c) => c.channel),
          },
          this.now,
        );
        rec.state("ready", {
          selfId: applicationId,
          send: transportSend,
          deferInteraction: async () => {},
        });
        this.subscribeReceiverRoutes(rec, channelList, routeByScope);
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
      this.log(
        `[world] failed to mount world-im ${platform} receiver (${botId}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return {
      platform,
      botId,
      mode: `${platform}-fallback`,
      connection: this.online ? "ready" : "idle",
      scopeCount: scopes.length,
      viaWorldRuntime: false,
      receiver: null,
      routeByScope,
      config: {},
      transportCalls,
    };
  }

  private subscribeReceiverRoutes(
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

  private routeThroughWorldReceiver(
    scopeKey: string,
    frame: NormalizedFrame,
  ): { viaWorldRuntime: boolean; lease: WorldReplyLease | null } {
    const entry = this.mounted.get(`${frame.platform}:${frame.botId}`);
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
          entry.transportCalls.push({ platform: "qq", chatId: frame.chatId, text: replyText, sentAt: this.now() });
          return { ok: true };
        });
      } else if (frame.platform === "feishu") {
        const selfOpenId = entry.config.selfOpenId ?? "ou_bot";
        const rawMentions =
          frame.mentioned
            ? [{ openId: selfOpenId, key: "@_user_1" }]
            : [];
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
      this.log(
        `[world] world-im receiver accept fallback (${frame.platform}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return { viaWorldRuntime: false, lease: null };
    }
  }

  // ---- Internal: Scope resolution, dedupe, history, autoSession ----

  /**
   * Exact Scope Pass-Through precedence: when a scope belongs to a `per_account` Router account
   * and has BOTH an exact non-Router Worker binding (`sessionId !== accountSessionId`) AND a
   * Router binding (`sessionId === accountSessionId`), the exact Worker binding STRICTLY takes
   * precedence so the Router receives zero noise.
   */
  private prioritizeExactPassThroughBindings(bindings: WorldBindingRecord[]): WorldBindingRecord[] {
    if (bindings.length <= 1) return bindings;
    const accounts = this.deps.worldState.listAccounts();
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

  private resolveScopeAndBindings(
    explicitScopeKey: string | undefined,
    frame: NormalizedFrame,
  ): { scopeKey: string; matchedBindings: WorldBindingRecord[] } {
    const allBindings = this.deps.worldState.listBindings().filter((b) => b.enabled);

    if (explicitScopeKey && explicitScopeKey.trim() !== "") {
      const key = explicitScopeKey.trim();
      const matched = this.prioritizeExactPassThroughBindings(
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
        matchedBindings: this.prioritizeExactPassThroughBindings(exact),
      };
    }

    // Also match bindings whose scopeKey uses `/thread/` instead of `/topic/` or matches structural parts.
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
        matchedBindings: this.prioritizeExactPassThroughBindings(structural),
      };
    }

    return { scopeKey: canonical, matchedBindings: [] };
  }

  private isDuplicateEvent(scopeKey: string, eventId: string): boolean {
    const key = `${scopeKey}::${eventId}`;
    if (this.dedupeKeys.has(key)) return true;
    // Also check persisted local history for cross-restart deduplication when retained.
    try {
      const recent = this.deps.messagingHistory.query(scopeKey, { limit: 100 });
      if (recent.messages.some((m) => m.eventId === eventId)) {
        this.rememberEvent(scopeKey, eventId);
        return true;
      }
    } catch {
      // ignore read errors
    }
    return false;
  }

  private rememberEvent(scopeKey: string, eventId: string): void {
    const key = `${scopeKey}::${eventId}`;
    this.dedupeKeys.add(key);
    while (this.dedupeKeys.size > MAX_DEDUPE_ENTRIES) {
      const oldest = this.dedupeKeys.values().next();
      if (oldest.done) break;
      this.dedupeKeys.delete(oldest.value);
    }
  }

  private recordInboundHistory(
    scopeKey: string,
    frame: NormalizedFrame,
    binding: WorldBindingRecord,
  ): void {
    if (isSensitiveOrControlText(frame.text)) return;
    const policy = this.deps.messagingHistory.getPolicy(scopeKey);
    if (!policy.retain) return;
    const body =
      frame.text ||
      frame.historyAttachments.map((a) => `[${a.label}]`).join(" ") ||
      "";
    if (!body && frame.historyAttachments.length === 0) return;
    this.deps.messagingHistory.append(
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

  private tryRecordDiscoveredScope(
    scopeKey: string,
    frame: NormalizedFrame,
    nowMs: number,
  ): WorldDiscoveredScope | null {
    const accounts = this.deps.worldState.listAccounts();
    const matchingAccount = accounts.find(
      (a) =>
        a.enabled &&
        a.platform === frame.platform &&
        (a.botId === frame.botId || frame.botId === "default"),
    );
    const hasExistingBotBinding = this.deps.worldState
      .listBindings()
      .some((b) => b.platform === frame.platform && b.botId === frame.botId);
    const hasMountedReceiver = this.mounted.has(`${frame.platform}:${frame.botId}`);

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

    return this.deps.worldState.upsertDiscoveredScope({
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

  private async notifyTrustedOwnerOfNewGroup(
    discovered: WorldDiscoveredScope,
    frame: NormalizedFrame,
  ): Promise<void> {
    const accounts = this.deps.worldState.listAccounts();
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

    const controllers = this.listBotControllers(account.platform, account.botId);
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
      const existingPrivate = this.deps.worldState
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
      await this.sendProactiveMessage({
        scopeKey: ownerPrivateScopeKey,
        text,
        allowUnbound: true,
      });
    } catch {
      // Best-effort owner private notification; never fail group discovery.
    }
  }

  private deduplicateBindingsByScopeSession(bindings: WorldBindingRecord[]): WorldBindingRecord[] {
    const seen = new Set<string>();
    const out: WorldBindingRecord[] = [];
    for (const b of bindings) {
      const key = `${b.scopeKey}::${b.sessionId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(b);
    }
    return out;
  }

  private rememberDispatchedEventSession(key: string): void {
    this.dispatchedEventSessions.add(key);
    while (this.dispatchedEventSessions.size > MAX_DEDUPE_ENTRIES) {
      const oldest = this.dispatchedEventSessions.values().next();
      if (oldest.done) break;
      this.dispatchedEventSessions.delete(oldest.value);
    }
  }

  private async tryAutoSession(
    scopeKey: string,
    frame: NormalizedFrame,
  ): Promise<WorldBindingRecord | null> {
    const existingInFlight = this.inFlightAutoSessions.get(scopeKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const alreadyBound = this.deps.worldState
      .listBindings()
      .filter((b) => b.enabled && b.scopeKey === scopeKey);
    if (alreadyBound.length > 0) {
      return this.prioritizeExactPassThroughBindings(alreadyBound)[0]!;
    }

    const accounts = this.deps.worldState.listAccounts();
    const account = accounts.find(
      (a) =>
        a.enabled &&
        a.autoSession &&
        a.platform === frame.platform &&
        (a.botId === frame.botId || frame.botId === "default"),
    );
    if (!account) return null;

    // First-time group join zero-spam protection: when groupJoinPolicy === "discover_only",
    // NEVER auto-create a session or reply in an unbound group (even on @mention or defaultOn === "all").
    const groupJoinPolicy = normalizeWorldGroupJoinPolicy(
      account.groupJoinPolicy ?? account.config.groupJoinPolicy,
    );
    if (frame.chatKind === "group" && groupJoinPolicy === "discover_only") {
      return null;
    }

    // Auto-session activates on DM, explicit @mention, or when defaultOn === 'all'.
    const qualifies =
      frame.chatKind === "private" || frame.mentioned || account.defaultOn === "all";
    if (!qualifies) return null;

    const work = this.createAutoSessionBinding(scopeKey, frame, account);
    this.inFlightAutoSessions.set(scopeKey, work);
    try {
      return await work;
    } finally {
      if (this.inFlightAutoSessions.get(scopeKey) === work) {
        this.inFlightAutoSessions.delete(scopeKey);
      }
    }
  }

  private async resolveOrCreateSharedAccountSession(
    account: WorldAccountRecord,
    frame: NormalizedFrame,
    defaults: WorldDefaultProjectAgent | null | undefined,
    projectId: string,
    agentId: string,
  ): Promise<string | null> {
    const accountKey = `${account.platform}:${account.botId}`;
    const existingInFlight = this.inFlightAccountSessions.get(accountKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const freshAccount =
      this.deps.worldState
        .listAccounts()
        .find((a) => a.name === account.name) ?? account;
    const savedAccountSessionId =
      freshAccount.accountSessionId ?? asNonEmptyString(freshAccount.config.accountSessionId);
    const existingValid =
      savedAccountSessionId &&
      (!this.deps.sessions || this.deps.sessions.findById(savedAccountSessionId) !== null);
    if (existingValid) {
      return savedAccountSessionId;
    }

    if (!this.deps.createSession) return null;
    const createSession = this.deps.createSession;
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
      if (this.deps.sessions?.updateTitle) {
        try {
          this.deps.sessions.updateTitle(created.sessionId, sharedTitle);
        } catch {
          // non-blocking
        }
      }
      this.deps.worldState.upsertAccount({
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

    this.inFlightAccountSessions.set(accountKey, work);
    try {
      return await work;
    } finally {
      if (this.inFlightAccountSessions.get(accountKey) === work) {
        this.inFlightAccountSessions.delete(accountKey);
      }
    }
  }

  private async createAutoSessionBinding(
    scopeKey: string,
    frame: NormalizedFrame,
    account: WorldAccountRecord,
  ): Promise<WorldBindingRecord | null> {
    const defaults = await this.deps.resolveDefaultProjectAgent?.(account.agentId);
    const projectId = defaults?.projectId ?? "default_project";
    const agentId = account.agentId || defaults?.agentId || "default_agent";
    const granularity = normalizeWorldSessionGranularity(
      account.sessionGranularity ?? account.config.sessionGranularity,
    );

    // Double-check after async defaults resolution in case a binding was created concurrently.
    const alreadyBound = this.deps.worldState
      .listBindings()
      .filter((b) => b.enabled && b.scopeKey === scopeKey);
    if (alreadyBound.length > 0) {
      return this.prioritizeExactPassThroughBindings(alreadyBound)[0]!;
    }

    let targetSessionId: string;
    if (granularity === "per_account") {
      const sharedId = await this.resolveOrCreateSharedAccountSession(
        account,
        frame,
        defaults,
        projectId,
        agentId,
      );
      if (!sharedId) return null;
      targetSessionId = sharedId;
    } else {
      if (!this.deps.createSession) return null;
      const title = `${PLATFORM_LABELS[frame.platform]} · ${frame.chatLabel}${frame.topicLabel ? ` / ${frame.topicLabel}` : ""}`;
      const created = await this.deps.createSession({
        projectId,
        agentId,
        ...(defaults?.provider && defaults?.modelId
          ? { provider: defaults.provider, modelId: defaults.modelId }
          : {}),
        ...(defaults?.workspace ? { workspace: defaults.workspace } : {}),
        title,
      });
      if (this.deps.sessions?.updateTitle) {
        try {
          this.deps.sessions.updateTitle(created.sessionId, title);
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
    const binding = this.deps.worldState.upsertBinding({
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
      this.deps.messagingHistory.setPolicy(scopeKey, { retain: true });
    }
    this.sync();
    return binding;
  }

  private isAuthorizedForDirectReopen(
    binding: WorldBindingRecord,
    frame: NormalizedFrame,
    explicitAuthorized: boolean,
  ): boolean {
    if (binding.chatKind === "private") return true;
    if (explicitAuthorized) return true;
    return this.isTrustedController(binding.platform, binding.botId, frame.senderId);
  }

  private async createRotatedSession(
    binding: WorldBindingRecord,
    title: string,
    explicitBaseSessionId?: string,
  ): Promise<WorldSessionRecord> {
    if (!this.deps.createSession) {
      throw new Error("WorldLiveController 未配置 createSession 能力，无法创建新会话。");
    }
    const baseId = explicitBaseSessionId ?? binding.sessionId;
    const existing = this.deps.sessions?.findById(baseId) ?? null;
    const defaults = existing ? null : await this.deps.resolveDefaultProjectAgent?.();
    const projectId = existing?.projectId ?? defaults?.projectId ?? "default_project";
    const agentId = existing?.agentId ?? defaults?.agentId ?? "default_agent";
    const provider = existing?.provider ?? defaults?.provider;
    const modelId = existing?.modelId ?? defaults?.modelId;
    const workspace = existing?.workspace ?? defaults?.workspace;

    const created = await this.deps.createSession({
      projectId,
      agentId,
      ...(provider && modelId ? { provider, modelId } : {}),
      ...(workspace ? { workspace } : {}),
      title,
    });
    if (this.deps.sessions?.updateTitle) {
      try {
        this.deps.sessions.updateTitle(created.sessionId, title);
      } catch {
        // non-blocking
      }
    }
    return created;
  }

  private createNaturalApproval(
    kind: "group_reopen" | "cross_group_share" | "file_send",
    binding: WorldBindingRecord,
    frame: NormalizedFrame,
  ): WorldApprovalRecord {
    const preview = frame.text.slice(0, 140) || "（控制指令）";
    const requestedBy = frame.senderLabel || frame.senderId;

    let approval: WorldApprovalRecord;
    if (kind === "group_reopen") {
      approval = this.deps.worldState.createApproval({
        kind: "group_reopen",
        title: "单群重开会话授权",
        summary: `「${binding.chatLabel}」收到重开新会话请求：${preview}`,
        impact: `批准后将为「${binding.chatLabel}」创建全新 Penguin 会话并切换挂载，原有会话与历史记录将完整保留。`,
        sourceScopeKey: binding.scopeKey,
        sessionId: binding.sessionId,
        requestedBy,
        payload: {
          bindingName: binding.name,
          platform: binding.platform,
          botId: binding.botId,
          chatId: frame.chatId,
          ...(frame.threadId ? { threadId: frame.threadId } : {}),
          eventId: frame.eventId,
        },
      });
    } else if (kind === "cross_group_share") {
      const otherGroupBindings = this.deps.worldState
        .listBindings()
        .filter((b) => b.enabled && b.chatKind === "group" && b.scopeKey !== binding.scopeKey);
      const targetBinding =
        otherGroupBindings.find((b) => frame.text.includes(b.chatLabel)) ??
        otherGroupBindings.find((b) => b.platform === binding.platform && b.botId === binding.botId) ??
        otherGroupBindings[0];

      approval = this.deps.worldState.createApproval({
        kind: "cross_group_share",
        title: "跨群共享会话授权",
        summary: `「${binding.chatLabel}」发起跨群共享请求：${preview}`,
        impact: targetBinding
          ? `批准后将创建全新共享会话，并将「${binding.chatLabel}」与「${targetBinding.chatLabel}」共同挂载至该会话，绝不触碰任何私聊会话。`
          : "批准后将创建独立跨群共享会话并完成群挂载，绝不触碰任何私聊会话。",
        sourceScopeKey: binding.scopeKey,
        ...(targetBinding ? { targetScopeKey: targetBinding.scopeKey } : {}),
        sessionId: binding.sessionId,
        requestedBy,
        payload: {
          sourceBindingName: binding.name,
          ...(targetBinding ? { targetBindingName: targetBinding.name } : {}),
          platform: binding.platform,
          botId: binding.botId,
          chatId: frame.chatId,
          ...(frame.threadId ? { threadId: frame.threadId } : {}),
          eventId: frame.eventId,
        },
      });
    } else {
      approval = this.deps.worldState.createApproval({
        kind: "file_send",
        title: "外部群聊文件发送确认",
        summary: `「${binding.chatLabel}」请求向外部群聊发送文件或资料：${preview}`,
        impact: `批准后将向「${binding.chatLabel}」投递本次确认的文件或资料摘要；拒绝则不会向外部发送任何内容。`,
        sourceScopeKey: binding.scopeKey,
        targetScopeKey: binding.scopeKey,
        sessionId: binding.sessionId,
        requestedBy,
        payload: {
          bindingName: binding.name,
          platform: binding.platform,
          botId: binding.botId,
          chatId: frame.chatId,
          ...(frame.threadId ? { threadId: frame.threadId } : {}),
          eventId: frame.eventId,
          requestText: preview,
        },
      });
    }

    this.recordActivity({
      kind: "approval",
      status: "warning",
      platform: binding.platform,
      scopeKey: binding.scopeKey,
      chatLabel: binding.chatLabel,
      sessionId: binding.sessionId,
      summary: `触发本机审批：${approval.kindLabel}（${binding.chatLabel}）`,
      detail: approval.summary,
    });
    void this.maybeAutoDispatchApprovalCard(approval);
    return approval;
  }

  // ---- Internal: Canonical External IM Envelope & Real Task Dispatch ----

  private async buildExternalInboundRecords(
    binding: WorldBindingRecord,
    frame: NormalizedFrame,
  ): Promise<AmspRecord[] | null> {
    const rawText = frame.text.slice(0, 4_000);
    const quotePrefix = frame.quotedMessage
      ? `[引用回复 ${frame.quotedMessage.senderName || "原消息"}: ${frame.quotedMessage.text}]`
      : "";
    const text = quotePrefix
      ? (rawText ? `${quotePrefix}\n${rawText}` : quotePrefix).slice(0, 4_000)
      : rawText;
    const envelopeAttachments: EnvelopeAttachment[] = frame.attachments
      .slice(0, 4)
      .map((a) => ({ ...a }));
    const imageRecords: AmspRecord[] = [];
    const fileLines: string[] = [];

    for (let idx = 0; idx < Math.min(frame.historyAttachments.length, 4); idx += 1) {
      const att = frame.historyAttachments[idx]!;
      const localPath = att.localPath?.trim();
      if (!localPath) continue;

      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(localPath);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size <= 0) continue;

      if (att.kind === "image" && stat.size <= MAX_INBOUND_VISION_IMAGE_BYTES) {
        try {
          const bytes = await fs.promises.readFile(localPath);
          const mimeType = inferInboundMimeType(localPath, att.mimeType);
          imageRecords.push(imageUrlMessage(`data:${mimeType};base64,${bytes.toString("base64")}`));
        } catch {
          // Non-fatal: keep metadata envelope even if file read fails
        }
      } else if (att.kind === "file") {
        fileLines.push(attachedFileLine(modelVisiblePath(localPath)));
        if (
          stat.size <= MAX_INBOUND_TEXT_PREVIEW_BYTES &&
          isReadableTextFile(att.fileName ?? localPath, att.mimeType)
        ) {
          try {
            const bytes = await fs.promises.readFile(localPath);
            if (!bytes.includes(0)) {
              const preview = bytes.toString("utf8").slice(0, MAX_INBOUND_TEXT_PREVIEW_BYTES);
              if (preview.trim() !== "") {
                const targetEnv = envelopeAttachments[idx];
                if (targetEnv && targetEnv.kind === "file") {
                  targetEnv.content = preview;
                } else {
                  envelopeAttachments.push({
                    kind: "file",
                    ...(att.fileName ? { name: att.fileName.slice(0, 120) } : {}),
                    content: preview,
                  });
                }
              }
            }
          } catch {
            // Non-fatal: still expose [attached file: ...] line
          }
        }
      }
    }

    if (
      text === "" &&
      envelopeAttachments.length === 0 &&
      imageRecords.length === 0 &&
      fileLines.length === 0
    ) {
      return null;
    }

    const senderTrusted = this.isTrustedController(
      binding.platform,
      binding.botId,
      frame.senderId,
    );
    const senderTrustTier: WorldSenderTrustTier = senderTrusted
      ? "trusted_controller"
      : "untrusted_member";
    const senderTrustLabel =
      senderTrustTier === "trusted_controller"
        ? "授权主人/维护者"
        : "普通群友/外部贡献者";

    const envelopePlatform = binding.platform === "wechat" ? "qq" : binding.platform;
    const envelope: Record<string, unknown> = {
      world: 1,
      origin: {
        platform: envelopePlatform,
        scope: binding.scopeKey,
        scopeId: toSafeOpaqueId(binding.scopeKey),
        eventId: toSafeOpaqueId(frame.eventId),
        kind: binding.chatKind,
        chatLabel: binding.chatLabel,
        ...(binding.topicLabel ? { topicLabel: binding.topicLabel } : {}),
        mentioned: frame.mentioned,
      },
      sender: toSafeOpaqueId(frame.senderId),
      ...(frame.senderLabel ? { senderLabel: frame.senderLabel } : {}),
      senderTrustTier,
      senderTrustLabel,
      text,
      ...(frame.quotedMessage ? { quotedMessage: frame.quotedMessage } : {}),
      ...(frame.parts && frame.parts.length > 0 ? { parts: frame.parts } : {}),
      ...(envelopeAttachments.length > 0 ? { attachments: envelopeAttachments.slice(0, 4) } : {}),
    };

    const records: AmspRecord[] = [userText(JSON.stringify(envelope)), ...imageRecords];
    if (fileLines.length > 0) {
      // Keep the JSON envelope record untouched so Web UI `parseExternalMessage` parses cleanly,
      // while appending canonical `[attached file: ...]` lines in a trailing text record for the model.
      records.push(...appendAttachmentLines([], fileLines));
    }
    return records;
  }

  private computeAccountFingerprint(binding: WorldBindingRecord): string {
    const acc = this.deps.worldState
      .listAccounts()
      .find((a) => a.platform === binding.platform && a.botId === binding.botId);
    const mounted = this.mounted.get(`${binding.platform}:${binding.botId}`);
    const identityToken =
      mounted?.config.appId ??
      mounted?.config.tgBotId ??
      mounted?.config.applicationId ??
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

  private createDeliveryRecord(
    binding: WorldBindingRecord,
    eventId: string,
    req: WorldIngestRequest,
  ): WorldDeliveryRecord {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const ttlMs =
      typeof req.replyTtlMs === "number" && Number.isFinite(req.replyTtlMs)
        ? req.replyTtlMs
        : binding.back === "reply"
          ? defaultPlatformReplyTtlMs(binding.platform)
          : undefined;
    const record: WorldDeliveryRecord = {
      id: `dlv_${randomUUID().slice(0, 12)}`,
      scopeKey: binding.scopeKey,
      bindingName: binding.name,
      sessionId: binding.sessionId,
      platform: binding.platform,
      botId: binding.botId,
      accountFingerprint: this.computeAccountFingerprint(binding),
      chatLabel: binding.chatLabel,
      eventId,
      state: "waiting",
      stateLabel: DELIVERY_STATE_LABELS.waiting,
      reason: "任务已入队，等待助手生成回复。",
      ...(ttlMs !== undefined ? { replyExpiresAtMs: nowMs + ttlMs } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.deliveries.push(record);
    while (this.deliveries.length > MAX_OUTBOX_ENTRIES) {
      this.deliveries.shift();
    }
    return record;
  }

  private createProactiveDeliveryRecord(
    binding: Pick<
      WorldBindingRecord,
      "name" | "scopeKey" | "sessionId" | "platform" | "botId" | "chatLabel"
    >,
    eventId: string,
    accountFingerprint: string,
    scopeKey: string,
  ): WorldDeliveryRecord {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const record: WorldDeliveryRecord = {
      id: `dlv_${randomUUID().slice(0, 12)}`,
      scopeKey,
      bindingName: binding.name,
      sessionId: binding.sessionId,
      platform: binding.platform,
      botId: binding.botId,
      accountFingerprint,
      chatLabel: binding.chatLabel,
      eventId,
      state: "waiting",
      stateLabel: DELIVERY_STATE_LABELS.waiting,
      reason: "正在执行发送前复核（账号指纹与目标路径校验）。",
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.deliveries.push(record);
    while (this.deliveries.length > MAX_OUTBOX_ENTRIES) {
      this.deliveries.shift();
    }
    return record;
  }

  private attachPersistentOutputHook(sessionId: string): () => void {
    let disposed = false;
    let inCompaction = false;
    let sawRunning = false;
    const heldByBinding = new Map<
      string,
      { text: string; accountFingerprint: string; scopeKey: string; chatLabel: string }
    >();
    let sendChain: Promise<void> = Promise.resolve();

    const enqueueHookDelivery = (
      bindingName: string,
      body: string,
      snapshot: { accountFingerprint: string; scopeKey: string; chatLabel: string },
    ) => {
      sendChain = sendChain.then(async () => {
        if (disposed || !this.online) return;
        const fresh = this.deps.worldState.findBinding(bindingName);
        const fallbackParsed = parseScopeKey(snapshot.scopeKey, "qq");
        if (isNoReplyText(body)) {
          this.recordActivity({
            kind: "skipped",
            status: "info",
            platform: fresh?.platform ?? fallbackParsed.platform,
            scopeKey: snapshot.scopeKey,
            chatLabel: fresh?.chatLabel ?? snapshot.chatLabel,
            sessionId,
            summary: "助手输出 NO_REPLY，已静默抑制外发",
          });
          return;
        }
        const deliveryRecord = this.createProactiveDeliveryRecord(
          fresh ?? {
            name: bindingName,
            scopeKey: snapshot.scopeKey,
            sessionId,
            platform: fallbackParsed.platform,
            botId: fallbackParsed.botId,
            chatLabel: snapshot.chatLabel,
          },
          `hook_${randomUUID().slice(0, 10)}`,
          snapshot.accountFingerprint,
          snapshot.scopeKey,
        );

        if (
          !fresh ||
          !fresh.enabled ||
          fresh.sessionId !== sessionId ||
          !this.isDesktopOutputSyncEnabled(fresh)
        ) {
          this.transitionDelivery(
            deliveryRecord,
            "blocked_target_changed",
            "挂载会话已切换、规则已停用或主动发送权限已关闭，已拦截桌面自动同步。",
          );
          return;
        }

        const currentFingerprint = this.computeAccountFingerprint(fresh);
        if (currentFingerprint !== deliveryRecord.accountFingerprint) {
          this.transitionDelivery(
            deliveryRecord,
            "blocked_target_changed",
            "目标机器人账号指纹已变更，已拦截桌面自动同步以防止错发到其他账号。",
          );
          return;
        }

        if (fresh.scopeKey !== deliveryRecord.scopeKey) {
          this.transitionDelivery(
            deliveryRecord,
            "blocked_target_changed",
            "目标群聊或话题路径已漂移（scopeKey 不一致），已拦截桌面自动同步。",
          );
          return;
        }

        const parsed = parseScopeKey(fresh.scopeKey, fresh.platform, fresh.botId, fresh.chatKind);
        const rawPieces = fresh.split ? splitReplyLines(body) : [body];
        const pieces = rawPieces.length > 0 ? rawPieces : [body];
        const renamedDisplayOnly = fresh.chatLabel !== snapshot.chatLabel;

        for (const piece of pieces) {
          try {
            const receipt = await this.deliverOutbound({
              binding: fresh,
              chatId: parsed.chatId,
              threadId: parsed.threadId,
              text: piece,
              markdown: fresh.markdown,
              lease: null,
              throwOnAmbiguousError: true,
              activitySummary: `桌面回复已自动同步至「${fresh.chatLabel}」`,
            });
            this.transitionDelivery(
              deliveryRecord,
              "delivered",
              renamedDisplayOnly
                ? `群显示名已变更为「${fresh.chatLabel}」，桌面回复已完成账号指纹与目标路径复核并自动同步投递。`
                : "桌面回复已完成账号指纹与目标路径复核并自动同步投递。",
              { receiptId: receipt.id, chatLabel: fresh.chatLabel },
            );
          } catch (err) {
            this.transitionDelivery(
              deliveryRecord,
              "uncertain",
              "桌面自动同步外发通道返回不确定结果（网络超时或状态未知），已暂停且绝不自动重发，请人工核实。",
              { chatLabel: fresh.chatLabel },
            );
            this.log(
              `[world] uncertain desktop output hook delivery paused (no auto-retry) for binding=${fresh.name}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            return;
          }
        }
      });
    };

    const channel = this.deps.channels.get(sessionId);
    const unsub = channel.subscribe((evt: ChannelEvent) => {
      if (disposed || !this.online) return;
      // Strict mutual exclusion: NEVER duplicate replies for active inbound IM tasks!
      if ((this.activeInboundSessions.get(sessionId) ?? 0) > 0) return;

      let data: unknown;
      try {
        data = JSON.parse(evt.data);
      } catch {
        return;
      }

      if (evt.event === "server_event") {
        const ev = data as { type?: string; state?: string };
        if (ev.type === "task_state" && typeof ev.state === "string") {
          if (ev.state === "running") {
            sawRunning = true;
            inCompaction = false;
            heldByBinding.clear();
          } else if (ev.state === "idle") {
            if (heldByBinding.size > 0) {
              const entries = [...heldByBinding.entries()];
              heldByBinding.clear();
              for (const [bindingName, held] of entries) {
                enqueueHookDelivery(bindingName, held.text, held);
              }
            }
            if (sawRunning) {
              sawRunning = false;
            }
          }
        }
        return;
      }

      const msg = data as AmspRecord;
      if (msg.origin !== undefined && msg.origin.length > 0) return;
      const payload = msg.payload as { type?: string; role?: string; text?: string } | undefined;
      if (!payload || typeof payload !== "object") return;

      if (msg.type === "event_msg") {
        if (payload.type === "compaction_begin") inCompaction = true;
        else if (payload.type === "compaction_end") inCompaction = false;
        return;
      }

      if (msg.type !== "model_msg" || inCompaction) return;
      if (payload.type !== "text" || payload.role !== "assistant" || typeof payload.text !== "string") {
        return;
      }

      const body = toFallbackMarkdown(payload.text).trim();
      if (!body) return;

      const targetBindings = this.deps.worldState
        .listBindings()
        .filter((b) => b.enabled && b.sessionId === sessionId && this.isDesktopOutputSyncEnabled(b));
      if (targetBindings.length === 0) return;

      for (const binding of targetBindings) {
        const snapshot = {
          accountFingerprint: this.computeAccountFingerprint(binding),
          scopeKey: binding.scopeKey,
          chatLabel: binding.chatLabel,
        };
        if (binding.emit === "final") {
          heldByBinding.set(binding.name, { text: body, ...snapshot });
        } else {
          enqueueHookDelivery(binding.name, body, snapshot);
        }
      }
    });

    return () => {
      disposed = true;
      heldByBinding.clear();
      unsub();
    };
  }

  private transitionDelivery(
    record: WorldDeliveryRecord,
    state: WorldDeliveryState,
    reason: string,
    extra?: { receiptId?: string; chatLabel?: string },
  ): void {
    record.state = state;
    record.stateLabel = DELIVERY_STATE_LABELS[state];
    record.reason = reason;
    record.updatedAt = new Date(this.now()).toISOString();
    if (extra?.receiptId) record.receiptId = extra.receiptId;
    if (extra?.chatLabel) record.chatLabel = extra.chatLabel;

    if (
      state === "blocked_target_changed" ||
      state === "reply_expired" ||
      state === "uncertain"
    ) {
      this.recordActivity({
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

  private safeActivityPreview(text: string): string | undefined {
    const trimmed = text.trim();
    if (!trimmed) return undefined;
    if (isSensitiveOrControlText(trimmed)) return "（已隐藏敏感或控制消息）";
    return redactDiagnosticSecrets(trimmed.slice(0, 100));
  }

  private recordActivity(
    input: {
      kind: WorldActivityKind;
      status: WorldActivityEntry["status"];
      platform?: WorldPlatform;
      scopeKey?: string;
      chatLabel?: string;
      sessionId?: string;
      summary: string;
      detail?: string;
      at?: string;
    },
    knownSecrets: readonly string[] = [],
  ): WorldActivityEntry {
    const entry: WorldActivityEntry = {
      id: `act_${this.now().toString(36)}_${randomUUID().slice(0, 6)}`,
      kind: input.kind,
      status: input.status,
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.scopeKey ? { scopeKey: input.scopeKey } : {}),
      ...(input.chatLabel ? { chatLabel: redactDiagnosticSecrets(input.chatLabel, knownSecrets) } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      summary: redactDiagnosticSecrets(input.summary, knownSecrets),
      ...(input.detail ? { detail: redactDiagnosticSecrets(input.detail, knownSecrets) } : {}),
      at: input.at ?? new Date(this.now()).toISOString(),
    };
    this.activityLog.unshift(entry);
    if (this.activityLog.length > MAX_ACTIVITY_ENTRIES) {
      this.activityLog.length = MAX_ACTIVITY_ENTRIES;
    }
    return entry;
  }

  private isBindingStillOnSession(bindingName: string, sessionId: string): WorldBindingRecord | null {
    const current = this.deps.worldState.findBinding(bindingName);
    if (!current || !current.enabled || current.sessionId !== sessionId) return null;
    return current;
  }

  private async dispatchToSession(
    binding: WorldBindingRecord,
    frame: NormalizedFrame,
    inputRecords: AmspRecord[],
    lease: WorldReplyLease | null,
    deliveryRecord: WorldDeliveryRecord,
    req: WorldIngestRequest,
  ): Promise<WorldOutboxReceipt[]> {
    const runSessionId = binding.sessionId;
    const prevChain = this.sessionDispatchChains.get(runSessionId);
    let releaseSlot!: () => void;
    const currentSlot = new Promise<void>((resolve) => {
      releaseSlot = resolve;
    });
    this.sessionDispatchChains.set(runSessionId, currentSlot);

    if (prevChain) {
      this.queuedDispatchCount += 1;
      try {
        await prevChain;
      } catch {
        // Swallow prior turn errors so a failed turn NEVER jams subsequent queued turns.
      } finally {
        this.queuedDispatchCount = Math.max(0, this.queuedDispatchCount - 1);
      }
    }

    try {
      return await this.executeSerializedSessionTurn(
        binding,
        frame,
        inputRecords,
        lease,
        deliveryRecord,
        req,
      );
    } finally {
      releaseSlot();
      if (this.sessionDispatchChains.get(runSessionId) === currentSlot) {
        this.sessionDispatchChains.delete(runSessionId);
      }
    }
  }

  private async executeSerializedSessionTurn(
    binding: WorldBindingRecord,
    frame: NormalizedFrame,
    inputRecords: AmspRecord[],
    lease: WorldReplyLease | null,
    deliveryRecord: WorldDeliveryRecord,
    req: WorldIngestRequest,
  ): Promise<WorldOutboxReceipt[]> {
    const runSessionId = binding.sessionId;
    const delivered: WorldOutboxReceipt[] = [];
    const turnProgressMode = this.getAccountTurnProgressMode(binding.platform, binding.botId);
    const reactionTargetId = (frame.replyToMessageId ?? frame.eventId)?.trim() || undefined;
    const supportsLiveEdit =
      turnProgressMode === "live_edit" &&
      (binding.platform === "telegram" || binding.platform === "discord") &&
      binding.back !== "off" &&
      Boolean(this.transportSupervisor.getTransport(binding.platform, binding.botId));

    let resolveDone!: (receipts: WorldOutboxReceipt[]) => void;
    const donePromise = new Promise<WorldOutboxReceipt[]>((resolve) => {
      resolveDone = resolve;
    });

    let settled = false;
    let inboundTracked = false;
    let inCompaction = false;
    let sawRunning = false;
    let finalDelivered = false;
    let heldReply: string | null = null;
    let sendChain: Promise<void> = Promise.resolve();
    let progressEditChain: Promise<void> = Promise.resolve();
    let unsubscribe: (() => void) | null = null;
    let safetyTimer: ReturnType<typeof setTimeout> | null = null;
    let placeholderMsgId: string | null = null;
    let placeholderFinalized = false;
    let lastProgressEditAtMs = 0;
    const turnStartedAtMs = this.now();

    const editPlaceholderBestEffort = (text: string, clearButtons: boolean): Promise<boolean> => {
      if (!placeholderMsgId) return Promise.resolve(false);
      if (binding.platform !== "telegram" && binding.platform !== "discord") {
        return Promise.resolve(false);
      }
      const msgId = placeholderMsgId;
      const editAction =
        binding.platform === "telegram" ? "telegram.message.edit" : "discord.message.edit";
      const op = progressEditChain
        .catch(() => {})
        .then(async () => {
          const res = await this.transportSupervisor.callAction(binding.platform, binding.botId, {
            scopeKey: binding.scopeKey,
            chatId: frame.chatId,
            chatKind: binding.chatKind,
            ...(frame.threadId ? { threadId: frame.threadId } : {}),
            action: editAction,
            args: {
              messageId: msgId,
              text,
              ...(clearButtons ? { clearButtons: true } : {}),
            },
            eventId: msgId,
          });
          return res.ok;
        })
        .catch(() => false);
      progressEditChain = op.then(() => {});
      return op;
    };

    const recordObservedUsage = (candidate: unknown): void => {
      if (!isRecord(candidate)) return;
      const pickNum = (...keys: string[]): number | undefined => {
        for (const k of keys) {
          const v = candidate[k];
          if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.floor(v);
        }
        return undefined;
      };
      const inputTokens = pickNum("inputTokens", "input_tokens", "promptTokens", "prompt_tokens");
      const outputTokens = pickNum(
        "outputTokens",
        "output_tokens",
        "completionTokens",
        "completion_tokens",
      );
      const totalTokens = pickNum("totalTokens", "total_tokens");
      if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
        return;
      }
      this.lastObservedUsageBySession.set(runSessionId, {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
        observedAt: new Date(this.now()).toISOString(),
      });
    };

    let activeTurn!: ActiveSessionTurn;

    const releaseInboundTracking = () => {
      if (!inboundTracked) return;
      inboundTracked = false;
      const remaining = (this.activeInboundSessions.get(runSessionId) ?? 1) - 1;
      if (remaining <= 0) {
        this.activeInboundSessions.delete(runSessionId);
      } else {
        this.activeInboundSessions.set(runSessionId, remaining);
      }
      if (this.activeTriggerBySession.get(runSessionId)?.eventId === frame.eventId) {
        this.activeTriggerBySession.delete(runSessionId);
      }
      if (this.activeTurnsBySession.get(runSessionId) === activeTurn) {
        this.activeTurnsBySession.delete(runSessionId);
      }
    };

    const cleanup = (finishMode: "completed" | "aborted" | "error" | "timeout" = "completed") => {
      releaseInboundTracking();
      if (safetyTimer) {
        clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      if (unsubscribe) {
        const unsub = unsubscribe;
        unsubscribe = null;
        this.activeWatchers.delete(cleanupWatcher);
        try {
          unsub();
        } catch {
          // ignore
        }
      }
      if (!settled) {
        settled = true;
        if (placeholderMsgId && !placeholderFinalized) {
          placeholderFinalized = true;
          if (activeTurn.aborted || finishMode === "aborted") {
            void editPlaceholderBestEffort("⏹ 已停止处理。", true);
          } else if (finishMode === "completed") {
            void editPlaceholderBestEffort("✅ 已完成", true);
          }
        }
        if (
          turnProgressMode === "reaction" &&
          reactionTargetId &&
          !activeTurn.aborted &&
          finishMode === "completed"
        ) {
          this.fireTurnProgressReaction(binding, frame, reactionTargetId, "✅");
        }
        resolveDone(delivered);
      }
    };

    const cleanupWatcher = () => cleanup("aborted");

    activeTurn = {
      scopeKey: binding.scopeKey,
      sessionId: runSessionId,
      ...(frame.senderId ? { senderId: frame.senderId } : {}),
      ...(frame.senderLabel ? { senderLabel: frame.senderLabel } : {}),
      eventId: frame.eventId,
      aborted: false,
      forceFinish: () => {
        activeTurn.aborted = true;
        cleanup("aborted");
      },
      startedAtMs: turnStartedAtMs,
      stepCount: 0,
    };

    const enqueueDelivery = (body: string) => {
      sendChain = sendChain.then(async () => {
        if (activeTurn.aborted) return;
        if (isNoReplyText(body)) {
          this.recordActivity({
            kind: "skipped",
            status: "info",
            platform: binding.platform,
            scopeKey: binding.scopeKey,
            chatLabel: binding.chatLabel,
            sessionId: runSessionId,
            summary: "助手输出 NO_REPLY，已静默抑制外发",
          });
          return;
        }

        if (
          typeof req.simulateDelayMs === "number" &&
          Number.isFinite(req.simulateDelayMs) &&
          req.simulateDelayMs > 0
        ) {
          await new Promise((r) => setTimeout(r, Math.min(10_000, Math.floor(req.simulateDelayMs!))));
        }

        if (activeTurn.aborted) return;

        // `sendChecked` Pre-Send Verification (dsh-im-inspired, Contract 5):
        const fresh = this.deps.worldState.findBinding(binding.name);
        if (!fresh || !fresh.enabled || fresh.sessionId !== runSessionId) {
          this.transitionDelivery(
            deliveryRecord,
            "blocked_target_changed",
            "挂载会话已切换或规则已停用，旧会话迟到回复已拦截。",
          );
          this.log(
            `[world] suppressed stale reply for binding=${binding.name} oldSession=${runSessionId}`,
          );
          return;
        }
        if (fresh.back === "off") return;
        if (fresh.emit === "final" && finalDelivered) return;

        // 1. Account Fingerprint verification (blocks bot switch / drift).
        const currentFingerprint = this.computeAccountFingerprint(fresh);
        if (
          req.simulateTargetDrift === "account" ||
          currentFingerprint !== deliveryRecord.accountFingerprint
        ) {
          this.transitionDelivery(
            deliveryRecord,
            "blocked_target_changed",
            "目标机器人账号指纹已变更，已拦截投递以防止错发到其他账号。",
          );
          return;
        }

        // 2. Stable scopeKey verification (display chatLabel rename ALLOWED; scope/topic drift BLOCKED).
        if (
          req.simulateTargetDrift === "scope" ||
          fresh.scopeKey !== deliveryRecord.scopeKey
        ) {
          this.transitionDelivery(
            deliveryRecord,
            "blocked_target_changed",
            "目标群聊或话题路径已漂移（scopeKey 不一致），已拦截本次投递。",
          );
          return;
        }

        const renamedDisplayOnly = fresh.chatLabel !== binding.chatLabel;

        // 3. Original-event reply TTL verification (NEVER silently downgrades to proactive send!).
        if (
          fresh.back === "reply" &&
          deliveryRecord.replyExpiresAtMs !== undefined &&
          this.now() > deliveryRecord.replyExpiresAtMs
        ) {
          this.transitionDelivery(
            deliveryRecord,
            "reply_expired",
            "原消息回复窗口已过期，已停止投递（绝不静默降级为主动发送）。",
            { chatLabel: fresh.chatLabel },
          );
          return;
        }

        // 4. Execute checked outbound send; ambiguous transport failure -> `uncertain` (NEVER auto-retry!).
        if (fresh.emit === "final") {
          finalDelivered = true;
        }
        const pieces = fresh.split ? splitReplyLines(body) : [body];

        // Live-edit in-place completion when a single message fits within the platform edit cap.
        if (
          placeholderMsgId &&
          !placeholderFinalized &&
          pieces.length === 1 &&
          req.simulateUncertainError !== true
        ) {
          const singleText = pieces[0]!;
          const maxEditChars = fresh.platform === "discord" ? 2_000 : 4_000;
          if (singleText.length <= maxEditChars) {
            const editedOk = await editPlaceholderBestEffort(singleText, true);
            if (editedOk) {
              placeholderFinalized = true;
              const nowMs = this.now();
              const receiptId = `out_${randomUUID().slice(0, 12)}`;
              const replyId =
                fresh.back === "reply" || Boolean(frame.metadata?.reviewCommentId)
                  ? (frame.replyToMessageId ?? frame.eventId)
                  : undefined;
              const receipt: WorldOutboxReceipt = {
                id: receiptId,
                scopeKey: fresh.scopeKey,
                platform: fresh.platform,
                botId: fresh.botId,
                chatId: frame.chatId,
                ...(frame.threadId ? { threadId: frame.threadId } : {}),
                ...(replyId ? { replyToMessageId: replyId } : {}),
                sessionId: fresh.sessionId,
                text: singleText,
                markdown: fresh.markdown,
                deliveredAt: new Date(nowMs).toISOString(),
                viaWorldRuntime: false,
                transportDelivered: true,
                remoteMessageId: placeholderMsgId,
              };
              this.outbox.push(receipt);
              while (this.outbox.length > MAX_OUTBOX_ENTRIES) this.outbox.shift();
              this.outboundCount += 1;
              this.lastEventAt = receipt.deliveredAt;
              this.recordActivity({
                kind: "outbound",
                status: "ok",
                platform: fresh.platform,
                scopeKey: fresh.scopeKey,
                chatLabel: fresh.chatLabel,
                sessionId: fresh.sessionId,
                summary: `已通过实时编辑向 ${PLATFORM_LABELS[fresh.platform]}「${fresh.chatLabel}」送达最终回复`,
                ...(this.safeActivityPreview(singleText)
                  ? { detail: this.safeActivityPreview(singleText) }
                  : {}),
                at: receipt.deliveredAt,
              });
              if (this.deps.messagingHistory.getPolicy(fresh.scopeKey).retain) {
                this.deps.messagingHistory.append(
                  {
                    scopeKey: fresh.scopeKey,
                    eventId: receiptId,
                    platform: fresh.platform,
                    senderId: `bot:${fresh.botId}`,
                    senderLabel: "机器人回复",
                    direction: "outbound",
                    body: singleText,
                    createdAtMs: nowMs,
                  },
                  nowMs,
                );
              }
              delivered.push(receipt);
              this.transitionDelivery(
                deliveryRecord,
                "delivered",
                renamedDisplayOnly
                  ? `群显示名已变更为「${fresh.chatLabel}」，已原地编辑更新最终回复。`
                  : "已原地编辑进度消息为最终回复并移除停止按钮。",
                { receiptId: receipt.id, chatLabel: fresh.chatLabel },
              );
              return;
            }
          }
        }

        for (const piece of pieces) {
          try {
            if (req.simulateUncertainError === true) {
              throw new Error("ETIMEDOUT: uncertain transport outcome");
            }
            const replyId =
              fresh.back === "reply" || Boolean(frame.metadata?.reviewCommentId)
                ? (frame.replyToMessageId ?? frame.eventId)
                : undefined;
            const r = await this.deliverOutbound({
              binding: fresh,
              chatId: frame.chatId,
              threadId: frame.threadId,
              ...(replyId ? { replyToMessageId: replyId } : {}),
              ...(frame.metadata ? { metadata: frame.metadata } : {}),
              text: piece,
              markdown: fresh.markdown,
              lease,
              throwOnAmbiguousError: true,
            });
            delivered.push(r);
            this.transitionDelivery(
              deliveryRecord,
              "delivered",
              renamedDisplayOnly
                ? `群显示名已变更为「${fresh.chatLabel}」，账号指纹与目标路径复核通过，已成功投递。`
                : "已完成账号指纹、目标路径与回复窗口复核并成功投递。",
              { receiptId: r.id, chatLabel: fresh.chatLabel },
            );
          } catch (err) {
            this.transitionDelivery(
              deliveryRecord,
              "uncertain",
              "外发通道返回不确定结果（网络超时或状态未知），已暂停且绝不自动重发，请人工核实。",
              { chatLabel: fresh.chatLabel },
            );
            this.log(
              `[world] uncertain delivery paused (no auto-retry) for binding=${fresh.name}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            return;
          }
        }

        if (placeholderMsgId && !placeholderFinalized) {
          placeholderFinalized = true;
          await editPlaceholderBestEffort("✅ 已完成", true);
        }
      });
    };

    const handleProgressStep = (toolName: string) => {
      activeTurn.stepCount += 1;
      activeTurn.lastTool = toolName;
      if (!placeholderMsgId || placeholderFinalized || activeTurn.aborted) return;
      const now = this.now();
      if (lastProgressEditAtMs !== 0 && now - lastProgressEditAtMs < 1_500) return;
      lastProgressEditAtMs = now;
      const elapsedSec = Math.max(0, Math.round((now - activeTurn.startedAtMs) / 1000));
      const text = `⏳ 正在处理中…（第 ${activeTurn.stepCount} 步 · ${toolName} · 已耗时 ${elapsedSec}s）`;
      void editPlaceholderBestEffort(text, false);
    };

    const channel = this.deps.channels.get(runSessionId);
    unsubscribe = channel.subscribe((evt: ChannelEvent) => {
      if (settled) return;
      let data: unknown;
      try {
        data = JSON.parse(evt.data);
      } catch {
        return;
      }

      if (evt.event === "server_event") {
        const ev = data as Record<string, unknown>;
        if (ev.usage !== undefined) {
          recordObservedUsage(ev.usage);
        } else if (ev.type === "usage") {
          recordObservedUsage(ev);
        }
        if (ev.type === "tool_call" || ev.type === "tool_start" || ev.type === "status") {
          const toolLabel =
            asNonEmptyString(ev.tool) ??
            asNonEmptyString(ev.toolName) ??
            asNonEmptyString(ev.name) ??
            asNonEmptyString(ev.status);
          if (toolLabel) {
            handleProgressStep(toolLabel);
          }
          return;
        }
        if (ev.type === "task_state" && typeof ev.state === "string") {
          if (ev.state === "running") {
            sawRunning = true;
          } else if (ev.state === "idle" && (sawRunning || heldReply !== null || delivered.length > 0)) {
            const finalText = heldReply;
            heldReply = null;
            if (finalText !== null && !activeTurn.aborted) {
              enqueueDelivery(finalText);
            }
            void sendChain.finally(() => cleanup(activeTurn.aborted ? "aborted" : "completed"));
          }
        }
        return;
      }

      const msg = data as AmspRecord;
      if (msg.origin !== undefined && msg.origin.length > 0) return;
      const payload = (msg.payload as unknown as Record<string, unknown> | undefined) ?? {};
      if (payload.usage !== undefined) {
        recordObservedUsage(payload.usage);
      } else if (payload.type === "usage") {
        recordObservedUsage(payload);
      }
      if (msg.type === "event_msg") {
        if (payload.type === "compaction_begin") inCompaction = true;
        else if (payload.type === "compaction_end") inCompaction = false;
        else if (
          payload.type === "tool_call" ||
          payload.type === "tool_start" ||
          payload.type === "tool_use" ||
          payload.type === "status"
        ) {
          const toolLabel =
            asNonEmptyString(payload.name) ??
            asNonEmptyString(payload.tool) ??
            asNonEmptyString(payload.toolName) ??
            asNonEmptyString(payload.label);
          if (toolLabel) {
            handleProgressStep(toolLabel);
          }
        }
        return;
      }
      if (msg.type !== "model_msg" || inCompaction) return;
      if (payload.type === "tool_call" || payload.type === "tool_use") {
        const toolLabel =
          asNonEmptyString(payload.name) ??
          asNonEmptyString(payload.tool_name) ??
          asNonEmptyString(payload.toolName);
        if (toolLabel) {
          handleProgressStep(toolLabel);
        }
        return;
      }
      if (payload.type === "text" && payload.role === "assistant" && typeof payload.text === "string") {
        if (activeTurn.aborted) return;
        const body = toFallbackMarkdown(payload.text).trim();
        if (!body) return;
        const fresh = this.isBindingStillOnSession(binding.name, runSessionId);
        if (!fresh) {
          this.transitionDelivery(
            deliveryRecord,
            "blocked_target_changed",
            "挂载会话在任务运行期间已切换，已拦截旧会话的迟到回复。",
          );
          return;
        }
        if (fresh.emit === "final") {
          heldReply = body;
        } else {
          enqueueDelivery(body);
        }
      }
    });

    this.activeWatchers.add(cleanupWatcher);
    safetyTimer = setTimeout(() => cleanup("timeout"), WATCHER_SAFETY_TTL_MS);

    this.activeInboundSessions.set(
      runSessionId,
      (this.activeInboundSessions.get(runSessionId) ?? 0) + 1,
    );
    const senderTrusted = this.isTrustedController(
      binding.platform,
      binding.botId,
      frame.senderId,
    );
    const triggerTier: WorldSenderTrustTier = senderTrusted
      ? "trusted_controller"
      : "untrusted_member";
    this.activeTriggerBySession.set(runSessionId, {
      tier: triggerTier,
      platform: binding.platform,
      botId: binding.botId,
      scopeKey: binding.scopeKey,
      chatKind: binding.chatKind,
      chatLabel: binding.chatLabel,
      senderId: frame.senderId,
      ...(frame.senderLabel ? { senderLabel: frame.senderLabel } : {}),
      eventId: frame.eventId,
      startedAtMs: turnStartedAtMs,
    });
    this.activeTurnsBySession.set(runSessionId, activeTurn);
    inboundTracked = true;

    try {
      if (turnProgressMode === "reaction" && reactionTargetId) {
        this.fireTurnProgressReaction(binding, frame, reactionTargetId, "👀");
      } else if (supportsLiveEdit) {
        try {
          const replyId =
            binding.back === "reply" ? (frame.replyToMessageId ?? frame.eventId) : undefined;
          const stopBtnData = this.buildStopCallbackData(runSessionId);
          const placeholderRes = await this.transportSupervisor.sendMessage(
            binding.platform,
            binding.botId,
            {
              scopeKey: binding.scopeKey,
              chatKind: binding.chatKind,
              chatId: frame.chatId,
              ...(frame.threadId ? { threadId: frame.threadId } : {}),
              ...(replyId ? { replyToMessageId: replyId } : {}),
              text: "⏳ 正在处理中…",
              markdown: false,
              mode: replyId ? "reply" : "send",
              buttons: [
                [
                  {
                    label: "⏹ 停止",
                    callbackData: stopBtnData,
                    style: "danger",
                  },
                ],
              ],
            },
          );
          if (placeholderRes.ok && placeholderRes.remoteMessageId) {
            placeholderMsgId = placeholderRes.remoteMessageId;
          }
        } catch {
          // Best-effort placeholder; never block main turn execution.
        }
      }

      void this.transportSupervisor.sendTyping(binding.platform, binding.botId, {
        scopeKey: binding.scopeKey,
        chatId: frame.chatId,
        chatKind: binding.chatKind,
        ...(frame.threadId ? { threadId: frame.threadId } : {}),
      });
      await this.deps.runner.startTask(runSessionId, inputRecords, { queueIfBusy: true });
    } catch (err) {
      cleanup("error");
      throw err;
    }

    return donePromise;
  }

  private async deliverOutbound(args: {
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
  }): Promise<WorldOutboxReceipt> {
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
    const nowMs = this.now();
    const id = `out_${randomUUID().slice(0, 12)}`;
    let viaWorldRuntime = false;
    let transportDelivered: boolean | undefined;
    let transportError: string | undefined;
    let remoteMessageId: string | undefined;
    let uploadedAttachments: WorldHistoryAttachment[] | undefined;

    // 1. Live 5-platform real protocol outbound delivery when a transport is active for this bot.
    const activeTransport = this.transportSupervisor.getTransport(binding.platform, binding.botId);
    if (activeTransport) {
      const contextToken = this.wechatContextTokens.get(binding.scopeKey);
      const sendRes = await this.transportSupervisor.sendMessage(binding.platform, binding.botId, {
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
        this.recordActivity({
          kind: "delivery",
          status: "error",
          platform: binding.platform,
          scopeKey: binding.scopeKey,
          chatLabel: binding.chatLabel,
          sessionId: binding.sessionId,
          summary: `「${binding.chatLabel}」实时通道发送失败（${sendRes.errorCode ?? "send_failed"}）`,
          ...(sendRes.errorMessage ? { detail: sendRes.errorMessage } : {}),
        });
        this.log(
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

    // 2. Attempt real `world-im` delivery via active reply permit or scope send action.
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
        // Fallback to proactive send or direct outbox receipt below.
      }
    }

    if (!viaWorldRuntime) {
      const entry = this.mounted.get(`${binding.platform}:${binding.botId}`);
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
          // Scope may not have proactive send enabled in world-im; record receipt cleanly.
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

    this.outbox.push(receipt);
    while (this.outbox.length > MAX_OUTBOX_ENTRIES) {
      this.outbox.shift();
    }
    this.outboundCount += 1;
    this.lastEventAt = receipt.deliveredAt;

    this.recordActivity({
      kind: "outbound",
      status: transportDelivered === false ? "error" : "ok",
      platform: binding.platform,
      scopeKey: binding.scopeKey,
      chatLabel: binding.chatLabel,
      sessionId: binding.sessionId,
      summary: activitySummary ?? `已向 ${PLATFORM_LABELS[binding.platform]}「${binding.chatLabel}」送达回复`,
      ...(this.safeActivityPreview(text) ? { detail: this.safeActivityPreview(text) } : {}),
      at: receipt.deliveredAt,
    });

    // Persist outbound reply into opt-in local message history if retained for this scope.
    if (this.deps.messagingHistory.getPolicy(binding.scopeKey).retain) {
      this.deps.messagingHistory.append(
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
}
