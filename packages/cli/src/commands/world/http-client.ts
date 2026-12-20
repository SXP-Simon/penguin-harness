/**
 * Shared types, CLI option parsing, HTTP client, scope parsing, and formatters
 * for `penguin world --server <url>`.
 *
 * Strict DAG rule: MUST NOT import `../world.js` or any sibling command file.
 */
import type { CliCommandStream } from "@prismshadow/penguin-core/cli";

export interface ResolveWorldCliOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  moduleDir?: string;
}

export interface WorldCliIo {
  stdout: Pick<CliCommandStream, "write">;
  stderr: Pick<CliCommandStream, "write">;
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (mode: boolean) => void };
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  cliPath?: string | null;
  fetchImpl?: typeof fetch;
}

export type WorldPlatform = "qq" | "feishu" | "telegram" | "discord" | "wechat" | "github";
export type WorldChatKind = "group" | "private";
export type WorldOnMode = "off" | "mention" | "all";
export type WorldBackMode = "off" | "reply" | "send";
export type WorldEmitMode = "final" | "each";
export type WorldHookFilterDirection = "inbound" | "outbound";
export type WorldHookFilterOnError = "drop" | "dispatch" | "send";

export interface WorldRuntimeReceiverInfo {
  platform: string;
  botId: string;
  mode?: string;
  connection?: string;
  scopeCount?: number;
  viaWorldRuntime?: boolean;
  transportMode?: string;
  transportState?: string;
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
  worldFeatures?: string[];
  activeReceivers?: WorldRuntimeReceiverInfo[];
  bindingCount: number;
  accountCount: number;
  inboundCount: number;
  outboundCount: number;
  lastEventAt: string | null;
  queuedDispatchCount?: number;
  activeWorkerCount?: number;
  maxConcurrentWorkers?: number;
}

export type WorldMemberToolPolicy = "chat_only" | "workspace_readonly" | "inherit";

export interface WorldTrustedControllerRecord {
  senderId: string;
  label?: string;
  sourceScopeKey?: string;
  sourceChatLabel?: string;
  grantedAt?: string;
}

export interface WorldRecentSpeakerRecord {
  senderId: string;
  senderLabel?: string;
  platform: string;
  botId: string;
  scopeKey: string;
  chatLabel: string;
  messageCount: number;
  lastSeenAt: string;
  isTrusted?: boolean;
}

export interface WorldBotInfo {
  botId: string;
  accountName?: string;
  platform: string;
  platformLabel?: string;
  label: string;
  state: string;
  statusLabel?: string;
  hint?: string;
  autoSession?: boolean;
  agentId?: string;
  scopeCount: number;
  transportMode?: string;
  transportState?: string;
  transportLabel?: string;
  identityLabel?: string;
  lastTransportError?: string;
  memberToolPolicy?: WorldMemberToolPolicy;
  controllers?: WorldTrustedControllerRecord[];
  recentSpeakers?: WorldRecentSpeakerRecord[];
}

export interface WorldScopeCapabilityItem {
  key: string;
  label: string;
  category?: string;
  status: "allowed" | "locked" | "unsupported";
  statusLabel?: string;
  reason: string;
  unlockHint?: string;
  ttlMs?: number;
}

export interface WorldCompatibilityResult {
  status: "compatible" | "degraded" | "incompatible";
  code: string;
  reason: string;
  warnings?: string[];
}

export interface WorldScopeNode {
  scopeKey: string;
  botId: string;
  platform: string;
  platformLabel?: string;
  chatKind: string;
  chatLabel: string;
  topicLabel?: string;
  statusLabel?: string;
  hint?: string;
  capabilities?: {
    mentionOnly?: boolean;
    observeAll?: boolean;
    proactiveSend?: boolean;
    localHistoryEnabled?: boolean;
    localHistoryCount?: number;
  };
  boundSessionIds?: string[];
  bindingNames?: string[];
  compatibility?: WorldCompatibilityResult;
  discovered?: boolean;
  capabilityMatrix?: WorldScopeCapabilityItem[];
  isolation?: {
    mode: string;
    label: string;
    summary?: string;
  };
}

export interface WorldBindingRecord {
  name: string;
  scopeKey: string;
  sessionId: string;
  botId: string;
  platform: string;
  chatKind: string;
  chatLabel: string;
  topicLabel?: string;
  on: string;
  observe: boolean;
  back: string;
  emit: string;
  split: boolean;
  markdown: boolean;
  retainHistory: boolean;
  allowProactiveTool?: boolean;
  syncDesktopOutput?: boolean;
  inboundFilter?: string;
  outboundFilter?: string;
  isPassThrough?: boolean;
  enabled: boolean;
  compatibility?: WorldCompatibilityResult;
}

export interface WorldAccountRecord {
  name: string;
  platform: string;
  botId: string;
  botLabel: string;
  agentId: string;
  enabled: boolean;
  config?: Record<string, unknown>;
}

export interface WorldApprovalDeliveryResult {
  scopeKey: string;
  chatLabel: string;
  delivered: boolean;
  reason?: string;
  receiptId?: string;
}

export interface WorldApprovalRecord {
  id: string;
  kind: string;
  kindLabel?: string;
  status: "pending" | "approved" | "rejected";
  title: string;
  summary: string;
  impact?: string;
  sourceScopeKey?: string;
  targetScopeKey?: string;
  sessionId?: string;
  requestedBy?: string;
  viewVersion?: number;
  createdAt?: string;
  resolvedAt?: string;
  resolvedBy?: string;
  resolutionNote?: string;
}

export interface WorldOverviewResponse {
  bots?: WorldBotInfo[];
  scopes?: WorldScopeNode[];
  bindings?: WorldBindingRecord[];
  accounts?: WorldAccountRecord[];
  approvals?: WorldApprovalRecord[];
}

export interface WorldHistoryAttachment {
  kind: string;
  label?: string;
  fileName?: string;
  text?: string;
}

export interface WorldHistoryMessage {
  id: number;
  scopeKey: string;
  eventId: string;
  platform: string;
  senderId: string;
  senderLabel?: string;
  direction: "inbound" | "outbound";
  body: string;
  attachments?: WorldHistoryAttachment[];
  createdAtMs: number;
}

export interface WorldScopeMessagesResponse {
  source: "remote" | "local_db" | "none";
  sourceLabel?: string;
  coverage?: string;
  complete?: boolean;
  scopeKey: string;
  retained: boolean;
  count: number;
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

export interface WorldAuthAccountSummary {
  name: string;
  platform: string;
  platformLabel?: string;
  botId: string;
  botLabel: string;
  enabled: boolean;
  hasCredentials: boolean;
  connected: boolean;
  transportState?: string;
  identityLabel?: string;
  controllerCount: number;
  sessionGranularity?: "per_channel" | "per_account";
}

export interface WorldAuthChallenge {
  platform: string;
  platformLabel?: string;
  kind: "qr_scan" | "credential_input" | "app_key";
  title: string;
  summary: string;
  steps: string[];
  cliCommand: string;
  webUrl?: string;
  oneTimeUrl?: string;
  qrSupported?: boolean;
  qrEndpoint?: string;
  fields?: Array<{
    key: string;
    label: string;
    required: boolean;
    secret?: boolean;
    hint?: string;
  }>;
  securityNotice?: string;
}

export interface WorldOneTimeAuthSubmit {
  code: string;
  platform: string;
  platformLabel?: string;
  url: string;
  expiresAt: string;
  securityNotice?: string;
}

export interface WorldHookFilterRule {
  name: string;
  scopeKey: string;
  direction?: WorldHookFilterDirection;
  bindingName?: string;
  kind: "debounce" | "command";
  config: Record<string, unknown>;
  onError?: WorldHookFilterOnError;
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export type WorldInboundFilterRule = WorldHookFilterRule;

export interface WorldWorkerRunRecord {
  sessionId: string;
  scopeKey: string;
  parentSessionId?: string;
  notifyScopeKey?: string;
  repoPath?: string;
  worktreePath?: string;
  branch?: string;
  promptPreview?: string;
  status: "running" | "completed" | "failed" | "awaiting_human";
  summary?: string;
  prUrl?: string;
  startedAt: string;
  updatedAt: string;
}

export interface WorldPendingOwnerClaim {
  platform: string;
  platformLabel?: string;
  botId: string;
  accountName: string;
  botLabel: string;
  senderId: string;
  senderLabel?: string;
  scopeKey: string;
  chatKind: string;
  chatLabel: string;
  firstMessagePreview?: string;
  messageCount: number;
  lastSeenAt: string;
}

export interface WorldRecipeCard {
  id: string;
  topic: string;
  title: string;
  summary: string;
  whenToUse: string;
  atomicSteps: string[];
  cliExamples: string[];
  safetyNotes?: string[];
}

export interface WorldGuideResponse {
  topic?: string;
  overview: string;
  modelingDocPath: string;
  recipes: WorldRecipeCard[];
}

export interface WorldExplainResponse {
  sideEffects?: boolean;
  eventSummary?: {
    type?: string;
    version?: number;
    kind?: string;
    mentioned?: boolean;
    hasParts?: boolean;
    partsCount?: number;
    platform?: string;
    scopeKey?: string;
    textPreview?: string;
  };
  matches?: Array<{
    bindingName: string;
    sessionId?: string;
    decision: "matched" | "skipped" | "incompatible";
    code: string;
    reason: string;
  }>;
  actions?: Array<{
    name: string;
    available: boolean;
    reason: string;
    ttlMs?: number;
  }>;
}

export interface WorldStopTurnResult {
  ok: boolean;
  scopeKey: string;
  sessionId?: string;
  aborted: boolean;
  clearedQueued?: number;
  summary: string;
  code?: string;
  reason?: string;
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
  code?: string;
  reason?: string;
}

export interface WorldQuestionOption {
  id: string;
  label: string;
  description?: string;
}

export interface WorldQuestionRecord {
  id: string;
  scopeKey: string;
  sessionId?: string;
  question: string;
  options: WorldQuestionOption[];
  allowedSenderIds?: string[];
  status: "pending" | "answered" | "expired" | "cancelled";
  selectedOptionId?: string;
  answerText?: string;
  answeredBy?: string;
  messageId?: string;
  renderMode?: "buttons" | "text";
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorldAskResponse {
  question: WorldQuestionRecord;
  delivery: {
    delivered: boolean;
    renderMode: "buttons" | "text";
    messageId?: string;
    reason?: string;
  };
}

export interface WorldActiveSessionSummaryItem {
  scopeKey: string;
  platform: string;
  botId: string;
  chatLabel: string;
  sessionId: string;
  on: string;
  back: string;
  isPassThrough?: boolean;
  activeTurn?: boolean;
  workerStatus?: string;
  workerBranch?: string;
  prUrl?: string;
}

export interface WorldActiveSessionsResponse {
  sessions: WorldActiveSessionSummaryItem[];
  activeWorkerCount: number;
  maxConcurrentWorkers: number;
  queuedDispatchCount: number;
}

export const VALID_PLATFORMS = new Set<string>([
  "qq",
  "feishu",
  "telegram",
  "discord",
  "wechat",
  "github",
]);
export const VALID_ON_MODES = new Set<string>(["off", "mention", "all"]);
export const VALID_BACK_MODES = new Set<string>(["off", "reply", "send"]);
export const VALID_EMIT_MODES = new Set<string>(["final", "each"]);
export const VALID_CHAT_KINDS = new Set<string>(["group", "private"]);
export const VALID_MEMBER_TOOL_POLICIES = new Set<string>([
  "chat_only",
  "workspace_readonly",
  "inherit",
]);
export const VALID_APPROVAL_STATUSES = new Set<string>(["pending", "approved", "rejected"]);
export const VALID_GRANULARITIES = new Set<string>(["per_channel", "per_account"]);
export const VALID_GROUP_JOIN_POLICIES = new Set<string>(["discover_only", "auto_session"]);
export const VALID_FILTER_KINDS = new Set<string>(["debounce", "command"]);
export const VALID_FILTER_DIRECTIONS = new Set<string>(["inbound", "outbound"]);
export const VALID_FILTER_ON_ERRORS = new Set<string>(["drop", "dispatch", "send"]);
export const VALID_WORKER_STATUSES = new Set<string>([
  "running",
  "completed",
  "failed",
  "awaiting_human",
]);

/** Options whose immediately following token is a value (not another global flag). */
export const KNOWN_VALUE_OPTIONS = new Set<string>([
  "--scope",
  "--session",
  "--name",
  "--platform",
  "--bot",
  "--bot-id",
  "--chat-kind",
  "--chat-label",
  "--topic",
  "--on",
  "--back",
  "--emit",
  "--limit",
  "--since",
  "--since-seq",
  "--before-seq",
  "--seq",
  "--meta",
  "--to",
  "--title",
  "--preset",
  "--text",
  "--consumer",
  "--event-type",
  "--sender",
  "--action",
  "--args",
  "--event",
  "--label",
  "--chat",
  "--policy",
  "--status",
  "--version",
  "--note",
  "--image",
  "--file",
  "--agent",
  "--app-id",
  "--app-secret",
  "--bot-token",
  "--installation-id",
  "--private-key-path",
  "--repos",
  "--granularity",
  "--group-join-policy",
  "--timeout-sec",
  "--type",
  "--kind",
  "--direction",
  "--binding",
  "--on-error",
  "--inbound-filter",
  "--outbound-filter",
  "--inbound-script",
  "--outbound-script",
  "--window-ms",
  "--max-wait-ms",
  "--command",
  "--timeout-ms",
  "--repo",
  "--branch",
  "--notify",
  "--reason",
  "--from",
  "--question",
  "--options",
  "--account",
]);

export interface ExtractedServerFlags {
  serverUrl?: string;
  token?: string;
  cookie?: string;
  hasServerFlag: boolean;
  rest: string[];
  error?: string;
}

export function extractGlobalServerFlags(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ExtractedServerFlags {
  let serverFlag: string | undefined;
  let tokenFlag: string | undefined;
  let cookieFlag: string | undefined;
  let hasServerFlag = false;
  const rest: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      rest.push(...args.slice(i));
      break;
    }
    if (arg === "--server") {
      hasServerFlag = true;
      if (i + 1 >= args.length) {
        return {
          hasServerFlag: true,
          rest,
          error: "参数 --server 缺少服务端地址，例如：--server http://127.0.0.1:7369",
        };
      }
      serverFlag = args[i + 1]!;
      i += 1;
      continue;
    }
    if (arg.startsWith("--server=")) {
      hasServerFlag = true;
      serverFlag = arg.slice("--server=".length);
      continue;
    }
    const inAuthSet = rest[0] === "auth" && rest[1] === "set";
    if (!inAuthSet && arg === "--token") {
      if (i + 1 >= args.length) {
        return {
          hasServerFlag,
          rest,
          error: "参数 --token 缺少认证凭据。",
        };
      }
      tokenFlag = args[i + 1]!;
      i += 1;
      continue;
    }
    if (!inAuthSet && arg.startsWith("--token=")) {
      tokenFlag = arg.slice("--token=".length);
      continue;
    }
    if (inAuthSet && arg === "--token" && i + 1 < args.length) {
      rest.push(arg, args[i + 1]!);
      i += 1;
      continue;
    }
    if (!inAuthSet && arg === "--prompt" && i + 1 < args.length) {
      rest.push(arg, args[i + 1]!);
      i += 1;
      continue;
    }
    if (arg === "--cookie") {
      if (i + 1 >= args.length) {
        return {
          hasServerFlag,
          rest,
          error: "参数 --cookie 缺少 Cookie 字符串。",
        };
      }
      cookieFlag = args[i + 1]!;
      i += 1;
      continue;
    }
    if (arg.startsWith("--cookie=")) {
      cookieFlag = arg.slice("--cookie=".length);
      continue;
    }
    if (KNOWN_VALUE_OPTIONS.has(arg) && i + 1 < args.length) {
      rest.push(arg, args[i + 1]!);
      i += 1;
      continue;
    }
    rest.push(arg);
  }

  if (hasServerFlag && !serverFlag?.trim()) {
    return {
      hasServerFlag: true,
      rest,
      error: "参数 --server 不能为空，请提供 http:// 或 https:// 开头的服务端地址。",
    };
  }

  const envServer = env.PENGUIN_SERVER_URL?.trim();
  const envToken = env.PENGUIN_AUTH_TOKEN?.trim();
  const envCookie = env.PENGUIN_COOKIE?.trim();
  const resolvedServer = serverFlag?.trim() || envServer || undefined;
  const resolvedToken = tokenFlag?.trim() || envToken || undefined;
  const resolvedCookie = cookieFlag?.trim() || envCookie || undefined;

  return {
    ...(resolvedServer ? { serverUrl: resolvedServer } : {}),
    ...(resolvedToken ? { token: resolvedToken } : {}),
    ...(resolvedCookie ? { cookie: resolvedCookie } : {}),
    hasServerFlag,
    rest,
  };
}

/** Strips any embedded userinfo so error messages never leak URL credentials. */
export function formatSafeBaseUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return "(无效地址)";
  }
}

/** Ensures sensitive token/cookie/secret strings are never echoed to stdout or stderr. */
export function redactSecret(
  text: string,
  token?: string,
  cookie?: string,
  extraSecrets?: readonly string[],
): string {
  let out = text;
  if (token) out = out.split(token).join("[REDACTED]");
  if (cookie) out = out.split(cookie).join("[REDACTED]");
  if (extraSecrets) {
    for (const secret of extraSecrets) {
      if (secret && secret.length > 0) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
  }
  return out;
}

export function normalizeServerBaseUrl(rawUrl: string): { baseUrl: string } | { error: string } {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      error:
        "无效的服务端地址（--server / PENGUIN_SERVER_URL）：请提供 http:// 或 https:// 开头的完整 URL。",
    };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      error: "服务端地址协议不支持：仅支持 http:// 或 https://。",
    };
  }
  return { baseUrl: trimmed.replace(/\/+$/, "") };
}

export function buildAuthHeaders(token?: string, cookie?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (cookie) {
    headers.Cookie = cookie;
  }
  if (token) {
    if (token.includes("=")) {
      headers.Cookie = headers.Cookie ? `${headers.Cookie}; ${token}` : token;
    } else {
      headers.Authorization = `Bearer ${token}`;
    }
  }
  return headers;
}

export interface HttpCallOk<T> {
  ok: true;
  status: number;
  data: T;
}

export interface HttpCallErr {
  ok: false;
  status?: number;
  data?: unknown;
  message: string;
}

export function extractApiErrorMessage(payload: unknown, rawText: string): string {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const obj = payload as Record<string, unknown>;
    if (obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)) {
      const errObj = obj.error as Record<string, unknown>;
      if (typeof errObj.message === "string" && errObj.message.trim()) {
        return errObj.message.trim();
      }
      if (typeof errObj.code === "string" && errObj.code.trim()) {
        return errObj.code.trim();
      }
    }
    if (typeof obj.error === "string" && obj.error.trim()) {
      return obj.error.trim();
    }
    if (typeof obj.message === "string" && obj.message.trim()) {
      return obj.message.trim();
    }
  }
  const cleanText = rawText.trim();
  if (cleanText.length > 0 && cleanText.length <= 300) {
    return cleanText;
  }
  return "请求失败";
}

export interface WorldServerRequestConfig {
  baseUrl: string;
  token?: string;
  cookie?: string;
  fetchImpl: typeof fetch;
}

export async function worldServerFetch<T>(
  config: WorldServerRequestConfig,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  apiPath: string,
  body?: unknown,
  extraSecrets?: readonly string[],
): Promise<HttpCallOk<T> | HttpCallErr> {
  const url = `${config.baseUrl}${apiPath}`;
  const headers = buildAuthHeaders(config.token, config.cookie);
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  let response: Response;
  try {
    response = await config.fetchImpl(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    const rawReason = err instanceof Error ? err.message : String(err);
    const reason = redactSecret(rawReason, config.token, config.cookie, extraSecrets);
    return {
      ok: false,
      message: `无法连接到 Penguin Server（${formatSafeBaseUrl(config.baseUrl)}）：${reason}`,
    };
  }

  const rawText = await response.text();
  let parsed: unknown = undefined;
  if (rawText.trim().length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = undefined;
    }
  }

  if (!response.ok) {
    const detail = redactSecret(
      extractApiErrorMessage(parsed, rawText),
      config.token,
      config.cookie,
      extraSecrets,
    );
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        status: response.status,
        data: parsed,
        message: `鉴权失败（HTTP ${response.status}）：${detail}（请检查 --token、--cookie 或 PENGUIN_AUTH_TOKEN）`,
      };
    }
    if (response.status === 404) {
      return {
        ok: false,
        status: response.status,
        data: parsed,
        message: `资源不存在（HTTP 404）：${detail}`,
      };
    }
    if (response.status === 422) {
      return {
        ok: false,
        status: response.status,
        data: parsed,
        message: `规则不兼容或校验未通过（HTTP 422）：${detail}`,
      };
    }
    return {
      ok: false,
      status: response.status,
      data: parsed,
      message: `服务端返回错误（HTTP ${response.status}）：${detail}`,
    };
  }

  if (parsed === undefined) {
    return {
      ok: false,
      message: `服务端返回了非 JSON 响应（HTTP ${response.status}）。`,
    };
  }

  return { ok: true, status: response.status, data: parsed as T };
}

export const requestWorldApi = worldServerFetch;

export interface DerivedScopeParts {
  platform?: WorldPlatform | "board";
  botId?: string;
  chatKind?: WorldChatKind;
  chatLabel?: string;
  topicLabel?: string;
}

/**
 * Derives `platform`, `botId`, `chatKind`, `chatLabel`, and `topicLabel` from a standard
 * World `scopeKey` such as `qq/bot1/group/12345` or `telegram/tg1/group/-1001/topic/42`.
 */
export function deriveScopeParts(scopeKey: string): DerivedScopeParts {
  const parts = scopeKey
    .split("/")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return {};

  const rawPlatform = parts[0]!.toLowerCase();
  const platform: WorldPlatform | "board" | undefined = VALID_PLATFORMS.has(rawPlatform)
    ? (rawPlatform as WorldPlatform)
    : rawPlatform === "board"
      ? "board"
      : undefined;

  const botId = parts[1] || undefined;
  if (platform === "github") {
    if (parts[2] === "repo" && parts[3] && parts[4]) {
      const repoLabel = `${parts[3]}/${parts[4]}`;
      const topicLabel =
        (parts[5] === "issue" ||
          parts[5] === "pr" ||
          parts[5] === "discussion" ||
          parts[5] === "thread" ||
          parts[5] === "topic") &&
        parts[6]
          ? parts[5] === "discussion"
            ? `Discussion #${parts[6]}`
            : `#${parts[6]}`
          : undefined;
      return {
        platform: "github",
        ...(botId ? { botId } : {}),
        chatKind: "group",
        chatLabel: repoLabel,
        ...(topicLabel ? { topicLabel } : {}),
      };
    }
    if (
      (parts[2] === "group" || parts[2] === "private") &&
      parts[3] &&
      parts[4] &&
      (parts[5] === "thread" || parts[5] === "topic") &&
      parts[6]
    ) {
      return {
        platform: "github",
        ...(botId ? { botId } : {}),
        chatKind: parts[2] === "private" ? "private" : "group",
        chatLabel: `${parts[3]}/${parts[4]}`,
        topicLabel: `#${parts[6]}`,
      };
    }
  }
  const kindToken = parts[2]?.toLowerCase();
  const chatKind: WorldChatKind | undefined =
    kindToken === "private" || kindToken === "dm" || kindToken === "c2c" || kindToken === "direct"
      ? "private"
      : kindToken
        ? "group"
        : undefined;
  const chatLabel = parts[3] || undefined;
  const topicLabel =
    (parts[4] === "topic" || parts[4] === "thread") && parts[5] ? parts[5] : undefined;

  return {
    ...(platform ? { platform } : {}),
    ...(botId ? { botId } : {}),
    ...(chatKind ? { chatKind } : {}),
    ...(chatLabel ? { chatLabel } : {}),
    ...(topicLabel ? { topicLabel } : {}),
  };
}

export interface ParsedSubcommandArgs {
  positionals: string[];
  strings: Record<string, string>;
  stringLists: Record<string, string[]>;
  booleans: Record<string, boolean>;
  error?: string;
}

export function parseSubcommandArgs(
  args: readonly string[],
  spec: {
    stringFlags?: readonly string[];
    repeatableStringFlags?: readonly string[];
    booleanFlags?: readonly string[];
    negatableBooleans?: readonly string[];
  },
): ParsedSubcommandArgs {
  const stringSet = new Set(spec.stringFlags ?? []);
  const repeatSet = new Set(spec.repeatableStringFlags ?? []);
  const boolSet = new Set(spec.booleanFlags ?? []);
  const negSet = new Set(spec.negatableBooleans ?? []);
  const positionals: string[] = [];
  const strings: Record<string, string> = {};
  const stringLists: Record<string, string[]> = {};
  const booleans: Record<string, boolean> = {};

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      booleans.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }

    const eqIdx = arg.indexOf("=");
    const rawName = eqIdx >= 0 ? arg.slice(2, eqIdx) : arg.slice(2);
    const inlineValue = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;

    if (repeatSet.has(rawName)) {
      let val: string;
      if (inlineValue !== undefined) {
        val = inlineValue;
      } else {
        if (i + 1 >= args.length) {
          return {
            positionals,
            strings,
            stringLists,
            booleans,
            error: `参数 --${rawName} 缺少值。`,
          };
        }
        val = args[i + 1]!;
        i += 1;
      }
      const list = stringLists[rawName] ?? [];
      list.push(val);
      stringLists[rawName] = list;
      continue;
    }

    if (stringSet.has(rawName)) {
      if (inlineValue !== undefined) {
        strings[rawName] = inlineValue;
      } else {
        if (i + 1 >= args.length) {
          return {
            positionals,
            strings,
            stringLists,
            booleans,
            error: `参数 --${rawName} 缺少值。`,
          };
        }
        strings[rawName] = args[i + 1]!;
        i += 1;
      }
      continue;
    }

    if (boolSet.has(rawName)) {
      if (inlineValue === undefined || inlineValue === "true" || inlineValue === "1") {
        booleans[rawName] = true;
      } else if (inlineValue === "false" || inlineValue === "0") {
        booleans[rawName] = false;
      } else {
        return {
          positionals,
          strings,
          stringLists,
          booleans,
          error: `布尔参数 --${rawName} 的值无效（仅支持 true 或 false）。`,
        };
      }
      continue;
    }

    if (rawName.startsWith("no-") && negSet.has(rawName.slice(3))) {
      const target = rawName.slice(3);
      booleans[target] = false;
      continue;
    }

    return {
      positionals,
      strings,
      stringLists,
      booleans,
      error: `未知参数：--${rawName}`,
    };
  }

  return { positionals, strings, stringLists, booleans };
}

/** Parses a script command string such as `node scripts/prob30.mjs --rate 0.3` into command + args. */
export function parseCommandScriptString(raw: string): { command: string; args: string[] } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < trimmed.length) {
        cur += trimmed[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) {
    tokens.push(cur);
  }
  if (tokens.length === 0) return null;
  return { command: tokens[0]!, args: tokens.slice(1) };
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const secs = Math.floor(ms / 1000);
  const mins = Math.floor(secs / 60);
  const hours = Math.floor(mins / 60);
  if (hours > 0) return `${hours}h ${mins % 60}m ${secs % 60}s`;
  if (mins > 0) return `${mins}m ${secs % 60}s`;
  return `${secs}s`;
}

export function formatRuntimeStatus(status: WorldRuntimeStatus): string {
  const lines: string[] = [];
  lines.push(`World 运行时状态：${status.online ? "在线" : "离线"}`);
  if (status.startedAt) {
    lines.push(`启动时间：${status.startedAt}（已运行 ${formatDurationMs(status.uptimeMs)}）`);
  }
  if (status.worldProtocolMajor !== null) {
    lines.push(`协议主版本：v${status.worldProtocolMajor}`);
  }
  lines.push(
    `统计：挂载规则 ${status.bindingCount} 条 | 机器人账号 ${status.accountCount} 个 | 入站 ${status.inboundCount} | 出站 ${status.outboundCount}`,
  );
  const concurrencyParts: string[] = [];
  if (
    typeof status.activeWorkerCount === "number" ||
    typeof status.maxConcurrentWorkers === "number"
  ) {
    const active = typeof status.activeWorkerCount === "number" ? status.activeWorkerCount : 0;
    const max = typeof status.maxConcurrentWorkers === "number" ? status.maxConcurrentWorkers : 3;
    concurrencyParts.push(`活跃 Worker：${active} / ${max}`);
  }
  if (typeof status.queuedDispatchCount === "number") {
    concurrencyParts.push(`排队任务：${status.queuedDispatchCount}`);
  }
  if (concurrencyParts.length > 0) {
    lines.push(`并发调度：${concurrencyParts.join(" | ")}`);
  }
  lines.push(`最近事件：${status.lastEventAt ?? "无"}`);

  const receivers = status.activeReceivers ?? [];
  if (receivers.length > 0) {
    lines.push(`活跃接收器（${receivers.length}）：`);
    for (const r of receivers) {
      const statePart = r.transportState || r.connection || "unknown";
      const modePart = r.transportMode ? ` [${r.transportMode}]` : "";
      const idPart = r.identityLabel ? ` (${r.identityLabel})` : "";
      const scopesPart = typeof r.scopeCount === "number" ? ` · ${r.scopeCount} 个空间` : "";
      const errPart = r.lastError ? ` · 错误: ${r.lastError}` : "";
      lines.push(
        `  - ${r.platform}/${r.botId}${idPart}${modePart}: ${statePart}${scopesPart}${errPart}`,
      );
    }
  } else {
    lines.push("活跃接收器：无");
  }
  return `${lines.join("\n")}\n`;
}

export function formatOverviewList(overview: WorldOverviewResponse): string {
  const bots = overview.bots ?? [];
  const scopes = overview.scopes ?? [];
  const lines: string[] = [];

  lines.push(`机器人（${bots.length}）：`);
  if (bots.length === 0) {
    lines.push("  （暂无机器人）");
  } else {
    for (const b of bots) {
      const platform = b.platformLabel || b.platform;
      const status = b.transportLabel || b.statusLabel || b.state;
      const identity = b.identityLabel ? ` · ${b.identityLabel}` : "";
      const auto = b.autoSession ? ` · 自动建会话(${b.agentId ?? "default"})` : "";
      lines.push(
        `  - [${platform}] ${b.label} (${b.botId}) — ${status}${identity} · ${b.scopeCount} 个空间${auto}`,
      );
    }
  }

  lines.push("");
  lines.push(`World 空间（${scopes.length}）：`);
  if (scopes.length === 0) {
    lines.push("  （暂无空间）");
  } else {
    for (const s of scopes) {
      const kind = s.chatKind === "private" ? "私聊" : "群聊";
      const topic = s.topicLabel ? ` / ${s.topicLabel}` : "";
      const sessions = s.boundSessionIds?.length ? s.boundSessionIds.join(", ") : "未绑定";
      const status = s.statusLabel || (s.discovered ? "待绑定" : "正常");
      const isolation = s.isolation?.label ? ` · ${s.isolation.label}` : "";
      lines.push(
        `  - ${s.scopeKey} | ${s.chatLabel}${topic} (${kind}) [${status}]${isolation} -> 会话: ${sessions}`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

export function capabilityStatusIcon(status: WorldScopeCapabilityItem["status"]): string {
  if (status === "allowed") return "✅";
  if (status === "locked") return "🔒";
  return "⛔";
}

export function formatScopeDetail(scope: WorldScopeNode): string {
  const lines: string[] = [];
  const kind = scope.chatKind === "private" ? "私聊" : "群聊";
  lines.push(`空间详情：${scope.scopeKey}`);
  lines.push(
    `平台：${scope.platformLabel || scope.platform} | 机器人：${scope.botId} | 类型：${kind} | 名称：${scope.chatLabel}${scope.topicLabel ? ` / ${scope.topicLabel}` : ""}`,
  );
  if (scope.statusLabel) {
    lines.push(`状态：${scope.statusLabel}`);
  }
  lines.push(
    `绑定会话：${scope.boundSessionIds?.length ? scope.boundSessionIds.join(", ") : "未绑定"}`,
  );
  lines.push(
    `挂载规则：${scope.bindingNames?.length ? scope.bindingNames.join(", ") : "无"}`,
  );
  if (scope.isolation) {
    lines.push(
      `上下文隔离：${scope.isolation.label}${scope.isolation.summary ? ` — ${scope.isolation.summary}` : ""}`,
    );
  }
  if (scope.compatibility) {
    lines.push(`兼容性：${scope.compatibility.status} — ${scope.compatibility.reason}`);
  }
  if (scope.capabilities) {
    const cap = scope.capabilities;
    lines.push(
      `基础能力：仅@触发=${cap.mentionOnly ? "是" : "否"} | 全量观察=${cap.observeAll ? "是" : "否"} | 主动发送=${cap.proactiveSend ? "是" : "否"} | 本机历史=${cap.localHistoryEnabled ? `开启(${cap.localHistoryCount ?? 0}条)` : "关闭"}`,
    );
  }
  if (scope.hint) {
    lines.push(`提示：${scope.hint}`);
  }

  const matrix = scope.capabilityMatrix ?? [];
  if (matrix.length > 0) {
    lines.push("");
    lines.push(`能力矩阵（${matrix.length}）：`);
    for (const item of matrix) {
      const icon = capabilityStatusIcon(item.status);
      const statusLabel = item.statusLabel || item.status;
      lines.push(`  ${icon} ${item.label} (${item.key}) [${statusLabel}] — ${item.reason}`);
      if (item.unlockHint) {
        lines.push(`     解锁方式：${item.unlockHint}`);
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

export function resolveHistorySourceLabel(resp: WorldScopeMessagesResponse): string {
  if (resp.sourceLabel && resp.sourceLabel.trim()) {
    return resp.sourceLabel.trim();
  }
  if (resp.source === "remote") return "平台远端";
  if (resp.source === "local_db") return "本机记录";
  return "无记录";
}

export function formatHistoryResponse(resp: WorldScopeMessagesResponse): string {
  const lines: string[] = [];
  const sourceLabel = resolveHistorySourceLabel(resp);
  const seqPart =
    typeof resp.latestSeq === "number" && Number.isFinite(resp.latestSeq)
      ? ` | 最新 seq：${resp.latestSeq}`
      : "";
  lines.push(`历史消息 — ${resp.scopeKey}`);
  lines.push(
    `来源：${sourceLabel} | 条数：${resp.count} | 本机留存：${resp.retained ? "已开启" : "未开启"}${seqPart}`,
  );
  if (resp.notice) {
    lines.push(`提示：${resp.notice}`);
  }
  lines.push("");

  const messages = resp.messages ?? [];
  if (messages.length === 0) {
    lines.push("（暂无消息记录）");
  } else {
    for (const msg of messages) {
      const ts = Number.isFinite(msg.createdAtMs) ? new Date(msg.createdAtMs).toISOString() : "-";
      const dir = msg.direction === "outbound" ? "发出" : "收到";
      const sender = msg.senderLabel || msg.senderId || "unknown";
      const attachText =
        msg.attachments && msg.attachments.length > 0
          ? ` [附件: ${msg.attachments.map((a) => a.fileName || a.label || a.kind).join(", ")}]`
          : "";
      const seqTag = Number.isFinite(msg.id) ? `#${msg.id} ` : "";
      lines.push(`${seqTag}[${ts}] (${dir}) ${sender}: ${msg.body}${attachText}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function formatBindingsList(bindings: readonly WorldBindingRecord[]): string {
  if (bindings.length === 0) {
    return "暂无空间挂载规则。\n";
  }
  const lines: string[] = [`空间挂载规则（${bindings.length}）：`];
  for (const b of bindings) {
    const kind = b.chatKind === "private" ? "私聊" : "群聊";
    const topic = b.topicLabel ? ` / ${b.topicLabel}` : "";
    const status = b.enabled ? "已启用" : "已暂停";
    const passThroughTag = b.isPassThrough ? " [直通 Pass-Through]" : "";
    lines.push(`- ${b.name} [${status}]${passThroughTag}`);
    lines.push(
      `  空间：${b.scopeKey} (${b.platform}/${b.botId} · ${kind} · ${b.chatLabel}${topic})`,
    );
    const filterParts: string[] = [];
    if (b.inboundFilter) filterParts.push(`入站脚本=${b.inboundFilter}`);
    if (b.outboundFilter) filterParts.push(`出站脚本=${b.outboundFilter}`);
    const filterSuffix = filterParts.length > 0 ? ` | ${filterParts.join(" | ")}` : "";
    lines.push(
      `  会话：${b.sessionId} | 触发：on=${b.on}${b.observe ? " (全量观察)" : ""} | 回复：back=${b.back} | 输出：emit=${b.emit} | 历史：${b.retainHistory ? "开启" : "关闭"} | 主动工具：${b.allowProactiveTool === false ? "关" : "开"} | 桌面播报：${b.syncDesktopOutput ? "开" : "关"}${filterSuffix}`,
    );
    if (b.compatibility && b.compatibility.status !== "compatible") {
      lines.push(`  兼容性：${b.compatibility.status} — ${b.compatibility.reason}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function formatExplainResult(resp: WorldExplainResponse): string {
  const lines: string[] = ["路由预演结果（无副作用）"];
  const es = resp.eventSummary;
  if (es) {
    lines.push(
      `事件：平台=${es.platform ?? "-"} | 类型=${es.type ?? "-"} v${es.version ?? 1} | 形态=${es.kind ?? "-"} | @提及=${es.mentioned ? "是" : "否"}`,
    );
    if (es.scopeKey) lines.push(`空间：${es.scopeKey}`);
    if (es.textPreview) lines.push(`内容预览：${es.textPreview}`);
  }

  const matches = resp.matches ?? [];
  lines.push("");
  lines.push(`规则匹配（${matches.length}）：`);
  if (matches.length === 0) {
    lines.push("  （无匹配挂载规则）");
  } else {
    for (const m of matches) {
      const label =
        m.decision === "matched" ? "匹配" : m.decision === "incompatible" ? "不兼容" : "跳过";
      const target = m.sessionId ? ` -> ${m.sessionId}` : "";
      lines.push(`  - [${label}] ${m.bindingName}${target} (${m.code}): ${m.reason}`);
    }
  }

  const actions = resp.actions ?? [];
  if (actions.length > 0) {
    lines.push("");
    lines.push(`动作可用性（${actions.length}）：`);
    for (const a of actions) {
      const icon = a.available ? "✅" : "⛔";
      lines.push(`  ${icon} ${a.name}: ${a.reason}`);
    }
  }

  return `${lines.join("\n")}\n`;
}
