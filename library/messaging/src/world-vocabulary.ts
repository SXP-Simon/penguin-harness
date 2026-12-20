/**
 * Shared HTTP & domain vocabulary for the World Management API (`/api/world/...`)
 * and persistent local message history (Contract 2).
 */

export type WorldPlatform = "qq" | "feishu" | "telegram" | "discord" | "wechat" | "github";

export type WorldSessionGranularity = "per_channel" | "per_account";

export function normalizeWorldSessionGranularity(raw: unknown): WorldSessionGranularity {
  return raw === "per_account" ? "per_account" : "per_channel";
}

export type WorldGroupJoinPolicy = "discover_only" | "auto_session";

export function normalizeWorldGroupJoinPolicy(raw: unknown): WorldGroupJoinPolicy {
  return raw === "discover_only" ? "discover_only" : "auto_session";
}

export type WorldTurnProgressMode = "off" | "reaction" | "live_edit";

export function normalizeWorldTurnProgressMode(raw: unknown): WorldTurnProgressMode {
  if (raw === "off" || raw === "live_edit" || raw === "reaction") {
    return raw;
  }
  return "reaction";
}

export interface WorldQuestionOption {
  id: string;
  label: string;
  description?: string;
}

export type WorldQuestionStatus = "pending" | "answered" | "expired" | "cancelled";

export interface WorldQuestionRecord {
  id: string;
  scopeKey: string;
  sessionId?: string;
  question: string;
  options: WorldQuestionOption[];
  allowedSenderIds?: string[];
  status: WorldQuestionStatus;
  selectedOptionId?: string;
  answerText?: string;
  answeredBy?: string;
  messageId?: string;
  renderMode?: "buttons" | "text";
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorldRelaySessionResult {
  ok: boolean;
  fromScopeKey: string;
  toScopeKey: string;
  sessionId: string;
  removedBindingNames: string[];
  createdBindingName: string;
  notifiedScopes: Array<{ scopeKey: string; delivered: boolean; reason?: string }>;
  summary: string;
}

export interface WorldStopTurnResult {
  ok: boolean;
  scopeKey: string;
  sessionId?: string;
  aborted: boolean;
  clearedQueued?: number;
  summary: string;
}

export type WorldInboundFilterKind = "debounce" | "command";

export type WorldHookFilterDirection = "inbound" | "outbound";

export type WorldHookFilterOnError = "drop" | "dispatch" | "send";

export function normalizeWorldHookFilterDirection(raw: unknown): WorldHookFilterDirection {
  return raw === "outbound" ? "outbound" : "inbound";
}

export function normalizeWorldHookFilterOnError(
  raw: unknown,
  direction: WorldHookFilterDirection = "inbound",
): WorldHookFilterOnError {
  if (raw === "drop") return "drop";
  if (direction === "inbound" && raw === "dispatch") return "dispatch";
  if (direction === "outbound" && raw === "send") return "send";
  // Safe default: fail-closed drop on both directions (outbound strictly defaults to drop to prevent raw leaks).
  return "drop";
}

export interface WorldHookFilterRule {
  name: string;
  /** Exact scopeKey or `*` wildcard (or platform prefix like `telegram/*`). */
  scopeKey: string;
  /** Hook direction: `inbound` (World -> Session) or `outbound` (Session -> World). Defaults to `inbound`. */
  direction: WorldHookFilterDirection;
  /** Optional binding name when attached directly to a specific Binding. */
  bindingName?: string;
  kind: WorldInboundFilterKind;
  config: Record<string, unknown>;
  /** Error/timeout fallback policy: defaults to `drop` (fail-closed). */
  onError?: WorldHookFilterOnError;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Backwards-compatible alias for persisted runtime hook filter rules. */
export type WorldInboundFilterRule = WorldHookFilterRule;

export interface WorldOutboundFilterContext {
  direction: "outbound";
  source: "inbound_reply" | "desktop_sync";
  bindingName: string;
  scopeKey: string;
  platform: WorldPlatform;
  sessionId: string;
  origin: {
    scopeKey: string;
    chatId?: string;
    threadId?: string;
    replyToMessageId?: string;
    senderId?: string;
  };
  text: string;
  markdown: boolean;
  attachments?: WorldHistoryAttachment[];
}

export type WorldOutboundFilterDecision =
  | { action: "drop"; reason?: string }
  | { action: "send"; textOverride?: string; markdown?: boolean; reason?: string };

export type WorldWorkerRunStatus = "running" | "completed" | "failed" | "awaiting_human";

export interface WorldWorkerRunRecord {
  sessionId: string;
  scopeKey: string;
  parentSessionId?: string;
  notifyScopeKey?: string;
  repoPath?: string;
  worktreePath?: string;
  branch?: string;
  promptPreview?: string;
  status: WorldWorkerRunStatus;
  summary?: string;
  prUrl?: string;
  startedAt: string;
  updatedAt: string;
}

export interface WorldOneTimeAuthSubmit {
  code: string;
  platform: WorldPlatform;
  platformLabel: string;
  url: string;
  expiresAt: string;
  securityNotice: string;
}

export interface WorldOutboundButton {
  label: string;
  callbackData: string;
  style?: "primary" | "success" | "danger" | "secondary";
}

export interface WorldQuotedMessage {
  id?: string;
  senderName?: string;
  text: string;
}

export type WorldGitHubResourceKind = "issue" | "pr" | "discussion";

export interface ParsedGitHubScopePath {
  botId: string;
  owner: string;
  repo: string;
  resourceKind: WorldGitHubResourceKind;
  number: number;
}

/**
 * Parses canonical GitHub 3-resource World scope keys:
 * - `github/<botId>/repo/<owner>/<repo>/issue/<num>`
 * - `github/<botId>/repo/<owner>/<repo>/pr/<num>`
 * - `github/<botId>/repo/<owner>/<repo>/discussion/<num>`
 * Backwards-compatible with `github/<botId>/group/<owner>/<repo>#<num>` or legacy `issue/<num>`.
 */
export function parseGitHubScopePath(scopeKey: string): ParsedGitHubScopePath | null {
  const trimmed = scopeKey.trim();
  if (!trimmed) return null;
  const canonical =
    /^github\/([^/]+)\/repo\/([^/]+)\/([^/]+)\/(issue|pr|discussion)\/(\d+)(?:\/|$)/i.exec(
      trimmed,
    );
  if (canonical) {
    const num = Number(canonical[5]);
    if (!Number.isInteger(num) || num <= 0) return null;
    const rawKind = canonical[4]!.toLowerCase();
    const resourceKind: WorldGitHubResourceKind =
      rawKind === "pr" ? "pr" : rawKind === "discussion" ? "discussion" : "issue";
    return {
      botId: canonical[1]!,
      owner: canonical[2]!,
      repo: canonical[3]!,
      resourceKind,
      number: num,
    };
  }
  const legacyGroup = /^github\/([^/]+)\/group\/([^/#]+)\/([^/#]+)#(\d+)$/i.exec(trimmed);
  if (legacyGroup) {
    const num = Number(legacyGroup[4]);
    if (!Number.isInteger(num) || num <= 0) return null;
    return {
      botId: legacyGroup[1]!,
      owner: legacyGroup[2]!,
      repo: legacyGroup[3]!,
      resourceKind: "issue",
      number: num,
    };
  }
  return null;
}

export function buildGitHubScopeKey(input: {
  botId: string;
  owner: string;
  repo: string;
  resourceKind: WorldGitHubResourceKind;
  number: number;
}): string {
  return `github/${input.botId}/repo/${input.owner}/${input.repo}/${input.resourceKind}/${input.number}`;
}

export interface WorldAccountCredentialsInput {
  appId?: string;
  appSecret?: string;
  token?: string;
  botToken?: string;
  /** GitHub App Installation ID (numeric string). */
  installationId?: string;
  /** Controlled local `.pem` private key file path for GitHub App RS256 signing (never echoed). */
  privateKeyPath?: string;
  /** Raw PEM private key content for GitHub App RS256 signing (never echoed or persisted in SQLite). */
  privateKeyPem?: string;
  /** Target GitHub repositories (`owner/repo`) watched by the GitHub App transport. */
  repos?: string[];
  /** GitHub Webhook HMAC-SHA256 signing secret (persisted ONLY in 0o600 vault, NEVER in SQLite or logs). */
  webhookSecret?: string;
}

export type WorldResourceKind = "private" | "group" | "resource" | "video" | "post" | "board";

export type WorldChatKind = "private" | "group";

export interface WorldMessagePart {
  type: string;
  text?: string;
  target?: string;
  [key: string]: unknown;
}

export interface WorldPlatformManifestResource {
  kind: string;
  maxDepth: number;
  segmentKinds?: string[];
}

export interface WorldPlatformManifestEvent {
  type: string;
  versions: number[];
  optionalFields?: string[];
  matchFilters?: string[];
}

export interface WorldSetupGuideField {
  key: string;
  label: string;
  placeholder: string;
  hint: string;
  required: boolean;
  secret?: boolean;
}

export interface WorldSetupGuideChecklistItem {
  id: string;
  title: string;
  detail: string;
}

export interface WorldSetupGuideTroubleshootItem {
  symptom: string;
  cause: string;
  fix: string;
}

export interface WorldCapabilityCatalogItem {
  key: string;
  label: string;
  category: "core" | "optional" | "platform";
  description: string;
  unlockSteps?: string;
}

export interface WorldPromptExample {
  id: string;
  title: string;
  subtitle: string;
  prompt: string;
  category: "history" | "reopen" | "share" | "capabilities" | "send" | "binding" | "action";
}

export interface WorldScopeCapabilityItem {
  key: string;
  label: string;
  category: "core" | "optional" | "platform";
  status: "allowed" | "locked" | "unsupported";
  statusLabel: string;
  reason: string;
  unlockHint?: string;
  ttlMs?: number;
}

export interface WorldScopeIsolationPeer {
  scopeKey: string;
  chatLabel: string;
  topicLabel?: string;
  platformLabel: string;
}

export interface WorldScopeIsolationInfo {
  mode: "unbound" | "independent" | "shared";
  label: string;
  summary: string;
  sharedWith: WorldScopeIsolationPeer[];
}

export type WorldActivityKind =
  | "inbound"
  | "outbound"
  | "discovered"
  | "approval"
  | "skipped"
  | "delivery"
  | "isolation"
  | "transport"
  | "action";

export type WorldTransportMode = "live" | "demo" | "disabled";

export type WorldTransportState =
  | "connected"
  | "connecting"
  | "reconnecting"
  | "disconnected"
  | "demo"
  | "error";

export interface WorldTransportStatusInfo {
  platform: WorldPlatform;
  botId: string;
  mode: WorldTransportMode;
  state: WorldTransportState;
  stateLabel: string;
  reconnectAttempts: number;
  lastConnectedAt?: string;
  lastError?: string;
  identityLabel?: string;
  apiBaseUrl?: string;
  gatewayUrl?: string;
}

export interface WorldActivityEntry {
  id: string;
  kind: WorldActivityKind;
  status: "ok" | "info" | "warning" | "error";
  platform?: WorldPlatform;
  scopeKey?: string;
  chatLabel?: string;
  sessionId?: string;
  summary: string;
  detail?: string;
  at: string;
}

export interface WorldPlatformSetupGuide {
  displayName: string;
  tagline: string;
  helpUrl?: string;
  helpLabel?: string;
  supportsQrScan?: boolean;
  quickstartSteps: string[];
  fields: WorldSetupGuideField[];
  checklist: WorldSetupGuideChecklistItem[];
  troubleshooting: WorldSetupGuideTroubleshootItem[];
  friendlyHint: string;
  capabilitiesSummary: string[];
  capabilityCatalog?: WorldCapabilityCatalogItem[];
  promptExamples?: WorldPromptExample[];
}

export type WorldDiagnosticStage =
  | "credential.verify"
  | "permission.check"
  | "connection.start"
  | "message.receive"
  | "message.send";

export interface WorldDiagnosticStep {
  stage: WorldDiagnosticStage;
  stageLabel: string;
  status: "passed" | "warning" | "failed" | "skipped";
  detail: string;
  fixHint?: string;
}

export interface WorldDiagnosticResult {
  ok: boolean;
  platform: WorldPlatform;
  botId: string;
  status: "healthy" | "warning" | "error";
  statusLabel: string;
  stage: WorldDiagnosticStage;
  stageLabel: string;
  title: string;
  summary: string;
  fixHint?: string;
  checkedAt: string;
  referenceId: string;
  steps: WorldDiagnosticStep[];
  copyText: string;
  /** Whether credential/network checks ran against a live protocol endpoint or local offline check. */
  probeMode?: "live" | "local";
  /** Sanitized bot identity discovered during live probe (never contains secrets). */
  identityLabel?: string;
}

export interface WorldDiscoveredScope {
  scopeKey: string;
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  senderId?: string;
  firstMessagePreview?: string;
  discoveredAt: string;
  lastSeenAt: string;
  messageCount: number;
  whitelistHint: string;
}

export interface WorldPlatformManifest {
  platform: string;
  adapter: string;
  readOnly: boolean;
  supportedResources: WorldPlatformManifestResource[];
  supportedEvents: WorldPlatformManifestEvent[];
  requiredActions: string[];
  optionalActions: string[];
  platformSpecificActions: string[];
  dynamicConditions?: Record<string, string>;
  setupGuide?: WorldPlatformSetupGuide;
}

export interface WorldConsumerAcceptRule {
  kind: string;
  segments?: string[] | null;
  eventType: string;
  versions: number[];
  fields?: string[];
  requiredFields?: string[];
}

export interface WorldConsumerManifest {
  consumer: string;
  accepts: WorldConsumerAcceptRule[];
  supportsInteractions?: boolean;
  supportsParts?: boolean;
}

export type WorldCompatibilityStatus = "compatible" | "degraded" | "incompatible";

export interface WorldCompatibilityResult {
  status: WorldCompatibilityStatus;
  code: string;
  reason: string;
  warnings: string[];
  missingFields?: string[];
}

export type WorldExplainPreset =
  | "plain_group"
  | "mention_group"
  | "rich_parts"
  | "channel_button"
  | "topic_button"
  | "board_event";

export interface WorldExplainRequest {
  preset?: WorldExplainPreset;
  scopeKey?: string;
  platform?: WorldPlatform | "board";
  chatKind?: string;
  topicLabel?: string;
  text?: string;
  mentioned?: boolean;
  eventType?: "message.created" | "interaction.created";
  eventVersion?: number;
  parts?: WorldMessagePart[];
  interactionId?: string;
  action?: string;
  senderId?: string;
  consumer?: string;
}

export interface WorldExplainMatch {
  bindingName: string;
  sessionId?: string;
  decision: "matched" | "skipped" | "incompatible";
  code: string;
  reason: string;
  compatibility?: WorldCompatibilityResult;
}

export interface WorldExplainAction {
  name: string;
  available: boolean;
  reason: string;
  ttlMs?: number;
}

export interface WorldExplainResponse {
  sideEffects: false;
  eventSummary: {
    type: string;
    version: number;
    kind: string;
    mentioned: boolean;
    hasParts: boolean;
    partsCount?: number;
    interactionId?: string;
    platform: string;
    scopeKey?: string;
    textPreview?: string;
  };
  matches: WorldExplainMatch[];
  actions: WorldExplainAction[];
}

export type WorldDeliveryState =
  | "waiting"
  | "running_deferred"
  | "delivered"
  | "reply_expired"
  | "blocked_target_changed"
  | "uncertain";

export interface WorldDeliveryRecord {
  id: string;
  scopeKey: string;
  bindingName: string;
  sessionId: string;
  platform: WorldPlatform;
  botId: string;
  accountFingerprint: string;
  chatLabel: string;
  eventId?: string;
  state: WorldDeliveryState;
  stateLabel: string;
  reason: string;
  replyExpiresAtMs?: number;
  receiptId?: string;
  createdAt: string;
  updatedAt: string;
}

/** Inbound wakeup mode: off (muted), mention (@ only), or all messages. */
export type WorldOnMode = "off" | "mention" | "all";

/** Outbound reply routing: off (manual/no auto send), reply (in-place reply), or send (proactive/standalone). */
export type WorldBackMode = "off" | "reply" | "send";

/** Outbound emit cadence: final reply only or each assistant message. */
export type WorldEmitMode = "final" | "each";

export type WorldApprovalKind =
  | "cross_group_share"
  | "group_reopen"
  | "file_send"
  | "github_pr_merge";
export type WorldApprovalStatus = "pending" | "approved" | "rejected";

export interface WorldHistoryPolicy {
  scopeKey: string;
  retain: boolean;
  maxMessages: number;
  ttlMs: number;
  updatedAt?: string;
}

export interface WorldHistoryAttachment {
  kind: "voice" | "image" | "file" | "unsupported";
  label: string;
  text?: string;
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
  /** Controlled local staged path (ephemeral when retainHistory is false). */
  localPath?: string;
  /** Sanitized platform media/file reference id (never raw secret tokens). */
  mediaId?: string;
}

export interface WorldHistoryMessage {
  id: number;
  scopeKey: string;
  eventId: string;
  platform: WorldPlatform;
  senderId: string;
  senderLabel?: string;
  direction: "inbound" | "outbound";
  body: string;
  attachments?: WorldHistoryAttachment[];
  createdAtMs: number;
}

export type WorldHistorySource = "remote" | "local_db" | "none";

export interface WorldScopeMessagesResponse {
  source: WorldHistorySource;
  sourceLabel?: string;
  coverage: "remote_recent" | "partial" | "none";
  complete: boolean;
  scopeKey: string;
  retained: boolean;
  count: number;
  /** Highest monotonically increasing local sequence ID for this scope (0 if empty). */
  latestSeq?: number;
  messages: WorldHistoryMessage[];
  notice?: string;
}

export interface WorldCursorRecord {
  consumer: string;
  scopeKey: string;
  cursorSeq: number;
  metadata?: Record<string, unknown>;
  updatedAt: string;
}

export type WorldInboundFilterDecision =
  | { action: "drop"; reason?: string }
  | { action: "defer"; delayMs: number; reason?: string }
  | { action: "dispatch"; textOverride?: string; reason?: string };

export interface WorldInboundFilterContext {
  platform: WorldPlatform;
  botId: string;
  scopeKey: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  eventId: string;
  senderId: string;
  senderName?: string;
  text: string;
  mentioned: boolean;
  timestampMs: number;
  attachments?: WorldHistoryAttachment[];
  quotedMessage?: WorldQuotedMessage;
  /** Read-only slice of recent local history messages for this scope (if retained). */
  recentMessages: readonly WorldHistoryMessage[];
  /** Buffered deferred messages accumulated before this evaluation (if any). */
  deferredMessages?: ReadonlyArray<{
    eventId: string;
    senderId: string;
    senderName?: string;
    text: string;
    timestampMs: number;
  }>;
}

export type WorldInboundFilterFn = (
  ctx: WorldInboundFilterContext,
) => WorldInboundFilterDecision | Promise<WorldInboundFilterDecision>;

export type WorldAuthChallengeKind = "qr_scan" | "credential_input" | "app_key";

export interface WorldAuthChallenge {
  platform: WorldPlatform;
  platformLabel: string;
  kind: WorldAuthChallengeKind;
  title: string;
  summary: string;
  steps: string[];
  cliCommand: string;
  webUrl?: string;
  /** Optional 5-minute single-use local secure submit URL (for zero-redirect chat cards & pure-IM fallback). */
  oneTimeUrl?: string;
  qrSupported: boolean;
  qrEndpoint?: string;
  fields: Array<{
    key: string;
    label: string;
    required: boolean;
    secret?: boolean;
    hint?: string;
  }>;
  securityNotice: string;
}

export interface WorldAuthAccountSummary {
  name: string;
  platform: WorldPlatform;
  platformLabel: string;
  botId: string;
  botLabel: string;
  enabled: boolean;
  hasCredentials: boolean;
  connected: boolean;
  transportState: WorldTransportState;
  identityLabel?: string;
  controllerCount: number;
  sessionGranularity: WorldSessionGranularity;
}

export interface WorldPendingOwnerClaim {
  platform: WorldPlatform;
  platformLabel: string;
  botId: string;
  accountName: string;
  botLabel: string;
  senderId: string;
  senderLabel?: string;
  scopeKey: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  firstMessagePreview?: string;
  messageCount: number;
  lastSeenAt: string;
}

export interface WorldScopeCapabilities {
  mentionOnly: boolean;
  observeAll: boolean;
  proactiveSend: boolean;
  localHistoryEnabled: boolean;
  localHistoryCount: number;
}

export type WorldSenderTrustTier = "local_desktop" | "trusted_controller" | "untrusted_member";

export type WorldMemberToolPolicy = "chat_only" | "workspace_readonly" | "inherit";

export function normalizeWorldMemberToolPolicy(raw: unknown): WorldMemberToolPolicy {
  if (raw === "workspace_readonly" || raw === "inherit" || raw === "chat_only") {
    return raw;
  }
  return "chat_only";
}

export interface WorldTrustedControllerRecord {
  senderId: string;
  label?: string;
  sourceScopeKey?: string;
  sourceChatLabel?: string;
  grantedAt: string;
}

export interface WorldRecentSpeakerRecord {
  senderId: string;
  senderLabel?: string;
  platform: WorldPlatform;
  botId: string;
  scopeKey: string;
  chatLabel: string;
  messageCount: number;
  lastSeenAt: string;
  isTrusted?: boolean;
}

export interface WorldSessionTriggerOrigin {
  tier: WorldSenderTrustTier;
  platform?: WorldPlatform;
  botId?: string;
  scopeKey?: string;
  chatKind?: WorldChatKind;
  chatLabel?: string;
  senderId?: string;
  senderLabel?: string;
  eventId?: string;
  startedAtMs: number;
}

/**
 * Normalizes `account.config.controllers` (supports both legacy `string[]` and rich
 * `WorldTrustedControllerRecord[]` entries without losing backwards compatibility).
 */
export function normalizeWorldControllers(raw: unknown): WorldTrustedControllerRecord[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: WorldTrustedControllerRecord[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ senderId: id, grantedAt: "" });
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const id = typeof obj.senderId === "string" ? obj.senderId.trim() : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : undefined;
      const sourceScopeKey =
        typeof obj.sourceScopeKey === "string" && obj.sourceScopeKey.trim()
          ? obj.sourceScopeKey.trim()
          : undefined;
      const sourceChatLabel =
        typeof obj.sourceChatLabel === "string" && obj.sourceChatLabel.trim()
          ? obj.sourceChatLabel.trim()
          : undefined;
      const grantedAt = typeof obj.grantedAt === "string" ? obj.grantedAt : "";
      out.push({
        senderId: id,
        ...(label ? { label } : {}),
        ...(sourceScopeKey ? { sourceScopeKey } : {}),
        ...(sourceChatLabel ? { sourceChatLabel } : {}),
        grantedAt,
      });
    }
  }
  return out;
}

export interface WorldBotInfo {
  botId: string;
  accountName?: string;
  platform: WorldPlatform;
  platformLabel: string;
  label: string;
  state: "connected" | "configured" | "disconnected" | "attention";
  statusLabel: string;
  hint: string;
  autoSession: boolean;
  /** Session granularity: per_channel (isolated per group/topic) or per_account (shared account session with origin-tracked reply). */
  sessionGranularity?: WorldSessionGranularity;
  /** Persisted shared session ID when sessionGranularity === "per_account". */
  accountSessionId?: string;
  /** Policy when bot receives a first message from an unbound group (`discover_only` vs `auto_session`). */
  groupJoinPolicy?: WorldGroupJoinPolicy;
  /** Lightweight turn progress feedback mode (`off`, `reaction` 👀->✅, or `live_edit` progress message + Stop button). */
  turnProgressMode?: WorldTurnProgressMode;
  agentId?: string;
  scopeCount: number;
  hasCredentials?: boolean;
  lastDiagnostic?: WorldDiagnosticResult;
  transportMode?: WorldTransportMode;
  transportState?: WorldTransportState;
  transportLabel?: string;
  reconnectAttempts?: number;
  identityLabel?: string;
  lastTransportError?: string;
  /** Authorized trusted controllers (human owners) who may manage this bot from IM. */
  controllers?: WorldTrustedControllerRecord[];
  /** Recently observed real speakers for this bot (sanitized, zero secrets) for one-click trust grant. */
  recentSpeakers?: WorldRecentSpeakerRecord[];
  /** Security policy for local Penguin tools when triggered by untrusted group members (default "chat_only"). */
  memberToolPolicy?: WorldMemberToolPolicy;
}

export interface WorldScopePlatformPermissions {
  observeAll?: boolean;
  proactiveSend?: boolean;
  receiveScope?: string;
  adminPermissions?: Record<string, boolean>;
}

export interface WorldScopeNode {
  scopeKey: string;
  botId: string;
  platform: WorldPlatform;
  platformLabel: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  statusLabel: string;
  hint: string;
  capabilities: WorldScopeCapabilities;
  /** Live platform-reported permissions (e.g. QQ `bot_state` `recv_msg_setting` / `allow_proactive_msg` / `admin_permissions`). */
  platformPermissions?: WorldScopePlatformPermissions;
  boundSessionIds: string[];
  bindingNames: string[];
  compatibility?: WorldCompatibilityResult;
  /** True when auto-discovered from an authentic first inbound message without a bound session yet. */
  discovered?: boolean;
  lastSeenAt?: string;
  firstMessagePreview?: string;
  whitelistHint?: string;
  /** Live per-scope dynamic Capability Discovery matrix (✅ 可用 / 🔒 未开通 / ⛔ 平台不支持). */
  capabilityMatrix?: WorldScopeCapabilityItem[];
  /** Explicit context isolation state (unbound / independent / shared with peer groups). */
  isolation?: WorldScopeIsolationInfo;
  /** Ready-to-use natural-language prompt examples for this scope. */
  promptExamples?: WorldPromptExample[];
  /** True when an exact scope binding takes precedence over an account-level `per_account` Router session. */
  isPassThrough?: boolean;
  /** Persisted consumer cursors attached to this scope. */
  cursors?: WorldCursorRecord[];
}

export interface WorldBindingRecord {
  name: string;
  scopeKey: string;
  sessionId: string;
  botId: string;
  platform: WorldPlatform;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  on: WorldOnMode;
  observe: boolean;
  back: WorldBackMode;
  emit: WorldEmitMode;
  split: boolean;
  markdown: boolean;
  retainHistory: boolean;
  /** Whether the Agent is allowed to explicitly send messages via `world_send_message` (independent of auto-reply Hook). */
  allowProactiveTool?: boolean;
  /** Whether desktop-initiated replies in this session auto-broadcast to this scope (Output Hook broadcast mode; default false). */
  syncDesktopOutput?: boolean;
  /** Optional direct inbound hook filter name attached to this binding. */
  inboundFilter?: string;
  /** Optional direct outbound hook filter name attached to this binding. */
  outboundFilter?: string;
  enabled: boolean;
  compatibility?: WorldCompatibilityResult;
  isolation?: WorldScopeIsolationInfo;
  /** True when this exact scope binding overrides an account-level `per_account` Router session (Pass-Through). */
  isPassThrough?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorldAccountRecord {
  name: string;
  platform: WorldPlatform;
  botId: string;
  botLabel: string;
  agentId: string;
  autoSession: boolean;
  /** Session granularity: per_channel (default) or per_account (shared single session with origin reply). */
  sessionGranularity?: WorldSessionGranularity;
  /** Shared session ID when sessionGranularity === "per_account". */
  accountSessionId?: string;
  /** Policy for newly encountered unbound groups (`discover_only` prevents unsolicited replies). */
  groupJoinPolicy?: WorldGroupJoinPolicy;
  /** Turn progress feedback mode (`off` | `reaction` | `live_edit`, default `reaction`). */
  turnProgressMode?: WorldTurnProgressMode;
  defaultOn: WorldOnMode;
  defaultBack: WorldBackMode;
  retainHistory: boolean;
  enabled: boolean;
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface WorldApprovalRecord {
  id: string;
  kind: WorldApprovalKind;
  kindLabel: string;
  status: WorldApprovalStatus;
  title: string;
  summary: string;
  impact: string;
  sourceScopeKey?: string;
  targetScopeKey?: string;
  sessionId?: string;
  requestedBy?: string;
  payload: Record<string, unknown>;
  /** Optimistic concurrency revision (starts at 1, increments on resolution). */
  viewVersion?: number;
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  resolutionNote?: string;
}

export interface WorldRuntimeReceiverInfo {
  platform: WorldPlatform;
  botId: string;
  mode: string;
  connection: string;
  scopeCount: number;
  viaWorldRuntime: boolean;
  transportMode?: WorldTransportMode;
  transportState?: WorldTransportState;
  reconnectAttempts?: number;
  identityLabel?: string;
  lastError?: string;
}

export interface WorldRuntimeStatus {
  online: boolean;
  startedAt: string | null;
  uptimeMs: number;
  worldProtocolMajor: number | null;
  worldRuntimePath: string | null;
  worldFeatures: string[];
  activeReceivers: WorldRuntimeReceiverInfo[];
  bindingCount: number;
  accountCount: number;
  inboundCount: number;
  outboundCount: number;
  lastEventAt: string | null;
  /** Number of inbound dispatches currently waiting in per-session FIFO serial queues. */
  queuedDispatchCount?: number;
  /** Number of currently running isolated Worker sessions. */
  activeWorkerCount?: number;
  /** Maximum concurrent running Worker sessions allowed before guardrails engage (default 3). */
  maxConcurrentWorkers?: number;
}

export interface WorldOutboxReceipt {
  id: string;
  scopeKey: string;
  platform: WorldPlatform;
  botId: string;
  chatId: string;
  threadId?: string;
  replyToMessageId?: string;
  sessionId: string;
  text: string;
  markdown: boolean;
  deliveredAt: string;
  viaWorldRuntime: boolean;
  transportDelivered?: boolean;
  transportError?: string;
  remoteMessageId?: string;
  attachments?: WorldHistoryAttachment[];
}

export interface WorldApprovalDeliveryResult {
  scopeKey: string;
  chatLabel: string;
  delivered: boolean;
  reason?: string;
  receiptId?: string;
}

export interface WorldApprovalEffect {
  applied: boolean;
  kind: WorldApprovalKind;
  summary: string;
  newSessionId?: string;
  updatedBindings?: string[];
  receiptId?: string;
  /** Honest per-group notification outcome (e.g. when one group lacks QQ proactive-message permission). */
  deliveryResults?: WorldApprovalDeliveryResult[];
  /** True when a GitHub PR merge failed due to HTTP 405/409 merge conflict / dirty state. */
  conflict?: boolean;
  /** Structured recovery action hint (e.g. `"reopen_worker_rebase"`). */
  suggestedAction?: string;
  /** Associated Worker Session ID that received or should receive rebase-fix dispatch on merge conflict. */
  reopenedWorkerSessionId?: string;
}

export interface WorldResolveApprovalResponse {
  approval: WorldApprovalRecord;
  effect?: WorldApprovalEffect;
  duplicate?: boolean;
  guardStatus?: "accepted" | "duplicate";
}

export interface WorldAccountTestRequest {
  platform: WorldPlatform;
  botId: string;
  botLabel?: string;
  agentId?: string;
  credentials?: WorldAccountCredentialsInput;
  /** When true, performs lightweight real protocol probe against platform API (or configured apiBaseUrl). */
  liveProbe?: boolean;
  /** Optional custom REST API base URL (defaults to official platform API; tests point to local mock gateway). */
  apiBaseUrl?: string;
  /** Optional custom WebSocket/Gateway URL (defaults to official platform gateway; tests point to local mock gateway). */
  gatewayUrl?: string;
}

export interface WorldOverviewResponse {
  bots: WorldBotInfo[];
  scopes: WorldScopeNode[];
  bindings: WorldBindingRecord[];
  accounts: WorldAccountRecord[];
  approvals: WorldApprovalRecord[];
  runtime?: WorldRuntimeStatus;
  deliveries?: WorldDeliveryRecord[];
  setupGuides?: Partial<Record<WorldPlatform, WorldPlatformSetupGuide>>;
  discoveredScopes?: WorldDiscoveredScope[];
  diagnosticsByBot?: Record<string, WorldDiagnosticResult>;
  recentActivity?: WorldActivityEntry[];
  cursors?: WorldCursorRecord[];
  pendingOwners?: WorldPendingOwnerClaim[];
  filters?: WorldInboundFilterRule[];
  workers?: WorldWorkerRunRecord[];
  questions?: WorldQuestionRecord[];
}
