/**
 * `penguin world [args...]` — dual-mode World CLI.
 *
 * 1. **Standalone proxy mode** (default when neither `--server` nor `PENGUIN_SERVER_URL` is set):
 *    100% transparent thin proxy to the standalone `world-im/src/cli.mjs` entrypoint, forwarding
 *    all arguments verbatim (`--help`, `demo --json`, `ls`, `binding`, `hook`, etc.) without
 *    bundling or coupling `world-im`.
 *
 * 2. **Live Penguin Server sync mode** (when `--server <url>` or `PENGUIN_SERVER_URL` is set):
 *    Talks directly to the running Penguin Server's `/api/world/...` HTTP API so CLI queries and
 *    binding changes synchronize immediately with the live Web UI and runtime.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { Bind, Component } from "@prismshadow/penguin-core/kernel";
import type {
  CliCommandCode,
  CliCommandContext,
  CliCommandProgram,
  CliCommandStream,
} from "@prismshadow/penguin-core/cli";
import type { CliMessages } from "../messages/index.js";

/** The node the host located for a key, typed with this package's commander. */
const node = (command: CliCommandProgram): Command => command as Command;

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

type WorldPlatform = "qq" | "feishu" | "telegram" | "discord" | "wechat" | "github";
type WorldChatKind = "group" | "private";
type WorldOnMode = "off" | "mention" | "all";
type WorldBackMode = "off" | "reply" | "send";
type WorldEmitMode = "final" | "each";

interface WorldRuntimeReceiverInfo {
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

interface WorldRuntimeStatus {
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

type WorldMemberToolPolicy = "chat_only" | "workspace_readonly" | "inherit";

interface WorldTrustedControllerRecord {
  senderId: string;
  label?: string;
  sourceScopeKey?: string;
  sourceChatLabel?: string;
  grantedAt?: string;
}

interface WorldRecentSpeakerRecord {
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

interface WorldBotInfo {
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

interface WorldScopeCapabilityItem {
  key: string;
  label: string;
  category?: string;
  status: "allowed" | "locked" | "unsupported";
  statusLabel?: string;
  reason: string;
  unlockHint?: string;
  ttlMs?: number;
}

interface WorldCompatibilityResult {
  status: "compatible" | "degraded" | "incompatible";
  code: string;
  reason: string;
  warnings?: string[];
}

interface WorldScopeNode {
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

interface WorldBindingRecord {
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
  isPassThrough?: boolean;
  enabled: boolean;
  compatibility?: WorldCompatibilityResult;
}

interface WorldAccountRecord {
  name: string;
  platform: string;
  botId: string;
  botLabel: string;
  agentId: string;
  enabled: boolean;
  config?: Record<string, unknown>;
}

interface WorldApprovalDeliveryResult {
  scopeKey: string;
  chatLabel: string;
  delivered: boolean;
  reason?: string;
  receiptId?: string;
}

interface WorldApprovalRecord {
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

interface WorldOverviewResponse {
  bots?: WorldBotInfo[];
  scopes?: WorldScopeNode[];
  bindings?: WorldBindingRecord[];
  accounts?: WorldAccountRecord[];
  approvals?: WorldApprovalRecord[];
}

interface WorldHistoryAttachment {
  kind: string;
  label?: string;
  fileName?: string;
  text?: string;
}

interface WorldHistoryMessage {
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

interface WorldScopeMessagesResponse {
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

interface WorldCursorRecord {
  consumer: string;
  scopeKey: string;
  cursorSeq: number;
  metadata?: Record<string, unknown>;
  updatedAt: string;
}

interface WorldAuthAccountSummary {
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

interface WorldAuthChallenge {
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

interface WorldOneTimeAuthSubmit {
  code: string;
  platform: string;
  platformLabel?: string;
  url: string;
  expiresAt: string;
  securityNotice?: string;
}

interface WorldInboundFilterRule {
  name: string;
  scopeKey: string;
  kind: "debounce" | "command";
  config: Record<string, unknown>;
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

interface WorldWorkerRunRecord {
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

interface WorldPendingOwnerClaim {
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

interface WorldRecipeCard {
  id: string;
  topic: string;
  title: string;
  summary: string;
  whenToUse: string;
  atomicSteps: string[];
  cliExamples: string[];
  safetyNotes?: string[];
}

interface WorldGuideResponse {
  topic?: string;
  overview: string;
  modelingDocPath: string;
  recipes: WorldRecipeCard[];
}

interface WorldExplainResponse {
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

interface WorldStopTurnResult {
  ok: boolean;
  scopeKey: string;
  sessionId?: string;
  aborted: boolean;
  clearedQueued?: number;
  summary: string;
  code?: string;
  reason?: string;
}

interface WorldRelaySessionResult {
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

interface WorldQuestionOption {
  id: string;
  label: string;
  description?: string;
}

interface WorldQuestionRecord {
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

interface WorldAskResponse {
  question: WorldQuestionRecord;
  delivery: {
    delivered: boolean;
    renderMode: "buttons" | "text";
    messageId?: string;
    reason?: string;
  };
}

interface WorldActiveSessionSummaryItem {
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

interface WorldActiveSessionsResponse {
  sessions: WorldActiveSessionSummaryItem[];
  activeWorkerCount: number;
  maxConcurrentWorkers: number;
  queuedDispatchCount: number;
}

const VALID_PLATFORMS = new Set<string>(["qq", "feishu", "telegram", "discord", "wechat", "github"]);
const VALID_ON_MODES = new Set<string>(["off", "mention", "all"]);
const VALID_BACK_MODES = new Set<string>(["off", "reply", "send"]);
const VALID_EMIT_MODES = new Set<string>(["final", "each"]);
const VALID_CHAT_KINDS = new Set<string>(["group", "private"]);
const VALID_MEMBER_TOOL_POLICIES = new Set<string>(["chat_only", "workspace_readonly", "inherit"]);
const VALID_APPROVAL_STATUSES = new Set<string>(["pending", "approved", "rejected"]);
const VALID_GRANULARITIES = new Set<string>(["per_channel", "per_account"]);
const VALID_GROUP_JOIN_POLICIES = new Set<string>(["discover_only", "auto_session"]);
const VALID_FILTER_KINDS = new Set<string>(["debounce", "command"]);
const VALID_WORKER_STATUSES = new Set<string>(["running", "completed", "failed", "awaiting_human"]);

/** Options whose immediately following token is a value (not another global flag). */
const KNOWN_VALUE_OPTIONS = new Set<string>([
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

/** Collects a directory and up to `depth` parent directories. */
function ancestorDirs(startDir: string, depth: number): string[] {
  const dirs: string[] = [];
  let cur = path.resolve(startDir);
  for (let i = 0; i <= depth; i += 1) {
    dirs.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

/**
 * Resolves the standalone `world-im/src/cli.mjs` entrypoint without bundling or coupling `world-im`.
 *
 * Search order:
 * 1. `WORLD_CLI_PATH` environment variable (if set and existing)
 * 2. Ancestor directories of `cwd` and this module (`world-im/src/cli.mjs`, `node_modules/world-im/src/cli.mjs`, `node_modules/world/src/cli.mjs`)
 * 3. Node module resolution for `world-im/src/cli.mjs`
 */
export function resolveWorldCliPath(options: ResolveWorldCliOptions = {}): string | null {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const moduleDir = options.moduleDir ?? path.dirname(fileURLToPath(import.meta.url));

  const seen = new Set<string>();
  const tryCandidate = (candidate: string): string | null => {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) return null;
    seen.add(resolved);
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) return resolved;
    } catch {
      // Ignore unreadable candidates and continue searching.
    }
    return null;
  };

  const envPath = env.WORLD_CLI_PATH?.trim();
  if (envPath) {
    const hit = tryCandidate(path.isAbsolute(envPath) ? envPath : path.resolve(cwd, envPath));
    if (hit) return hit;
  }

  const roots = [...ancestorDirs(cwd, 6), ...ancestorDirs(moduleDir, 6)];
  for (const dir of roots) {
    const sibling = tryCandidate(path.join(dir, "world-im", "src", "cli.mjs"));
    if (sibling) return sibling;
  }
  for (const dir of roots) {
    const pkgHit =
      tryCandidate(path.join(dir, "node_modules", "world-im", "src", "cli.mjs")) ??
      tryCandidate(path.join(dir, "node_modules", "world", "src", "cli.mjs"));
    if (pkgHit) return pkgHit;
  }

  try {
    const req = createRequire(import.meta.url);
    const resolved = req.resolve("world-im/src/cli.mjs");
    const hit = tryCandidate(resolved);
    if (hit) return hit;
  } catch {
    // Standalone world-im package is optional in node_modules.
  }

  return null;
}

interface ExtractedServerFlags {
  serverUrl?: string;
  token?: string;
  cookie?: string;
  hasServerFlag: boolean;
  rest: string[];
  error?: string;
}

function extractGlobalServerFlags(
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
function formatSafeBaseUrl(rawUrl: string): string {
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
function redactSecret(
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

function normalizeServerBaseUrl(rawUrl: string): { baseUrl: string } | { error: string } {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      error: "无效的服务端地址（--server / PENGUIN_SERVER_URL）：请提供 http:// 或 https:// 开头的完整 URL。",
    };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      error: "服务端地址协议不支持：仅支持 http:// 或 https://。",
    };
  }
  return { baseUrl: trimmed.replace(/\/+$/, "") };
}

function buildAuthHeaders(token?: string, cookie?: string): Record<string, string> {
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

interface HttpCallOk<T> {
  ok: true;
  status: number;
  data: T;
}

interface HttpCallErr {
  ok: false;
  status?: number;
  data?: unknown;
  message: string;
}

function extractApiErrorMessage(payload: unknown, rawText: string): string {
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

interface WorldServerRequestConfig {
  baseUrl: string;
  token?: string;
  cookie?: string;
  fetchImpl: typeof fetch;
}

async function requestWorldApi<T>(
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
  const platform: WorldPlatform | "board" | undefined =
    VALID_PLATFORMS.has(rawPlatform)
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

interface ParsedSubcommandArgs {
  positionals: string[];
  strings: Record<string, string>;
  stringLists: Record<string, string[]>;
  booleans: Record<string, boolean>;
  error?: string;
}

function parseSubcommandArgs(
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
          return { positionals, strings, stringLists, booleans, error: `参数 --${rawName} 缺少值。` };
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
          return { positionals, strings, stringLists, booleans, error: `参数 --${rawName} 缺少值。` };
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

function formatServerHelp(): string {
  return [
    "Penguin World 实时服务端同步模式（--server <url> 或 PENGUIN_SERVER_URL）",
    "",
    "用法：",
    "  penguin world --server <url> [--token <token>] [--cookie <cookie>] <子命令> [参数...]",
    "",
    "子命令：",
    "  status [--json]                                  查看 World 实时运行时状态",
    "  ls [scopeKey] [--json]                           列出机器人与空间，或查看单个空间能力矩阵",
    "  history <scopeKey> [--limit N] [--since <ms>]    查看空间历史消息（支持 --since-seq / --before-seq 增量拉取与 latestSeq）",
    "          [--since-seq <n>] [--before-seq <n>] [--json]",
    "  cursor ls [--consumer <c>] [--scope <scopeKey>] [--json]  列出持久化消费进度游标",
    "  cursor get <consumer> <scopeKey> [--json]        查询单个消费进度游标",
    "  cursor set <consumer> <scopeKey> --seq <n> [--meta '<json>'] [--json]  更新消费进度游标",
    "  cursor rm <consumer> <scopeKey> [--json]         删除消费进度游标",
    "  auth status [--json]                             查看所有外部平台机器人接入与在线状态",
    "  auth start <platform> [--json]                   获取指定平台标准接入引导流（扫码/安全录入/CLI，密钥不入聊天）",
    "  auth login <qq|wechat> --qr [--session <id>] [--no-wait] [--timeout-sec <n>] [--json]  终端扫码登录并轮询完成",
    "  auth onetime <platform> [--json]                 生成 5 分钟单次有效本机安全提交短链（纯 IM 降级用）",
    "  auth set <platform> [--prompt] [--bot-id <id>] [--label <name>] [--app-id <id>] [--app-secret <sec>]  保存账号凭据并探活（--prompt 隐蔽 stdin 读取，零回显明文密钥）",
    "       [--token <tok>] [--bot-token <tok>] [--installation-id <id>] [--private-key-path <path>] [--repos <a/b,c/d>]",
    "       [--granularity per_channel|per_account] [--group-join-policy discover_only|auto_session] [--json]",
    "  auth owners [--json]                             查看等待首消息认主的发送者列表",
    "  auth claim-owner <platform> <botId> <senderId> [--label <name>] [--no-bind] [--json]  首消息认主并可选自动绑定私聊",
    "  filter ls [--json]                               列出持久化运行时入站前置过滤器",
    "  filter set <name> --scope <scopeKey|*> --type debounce|command  配置持久化防抖/本地命令入站过滤器",
    "         [--window-ms <n>] [--max-wait-ms <n>] [--command <cmd>] [--args '<json>'] [--timeout-ms <n>] [--disabled] [--json]",
    "  filter rm <name> [--json]                        删除指定入站前置过滤器",
    "  guide [topic] [--json]                           查阅内置协作配方（onboarding/multi_group/group_timing/router_worker/cli_atoms）",
    "  handover <scopeKey> [--session <id>] [--title <t>] [--prompt <task>] [--repo <path>] [--branch <name>]  精确 Scope 直通接管 / 派发隔离 Worker 或 --release 摘绑回落 Router",
    "           [--notify <scopeKey>] [--force-new] [--cleanup-worktree] [--release] [--json]",
    "  workers ls [--scope <scopeKey>] [--status running|completed|failed|awaiting_human] [--json]  列出已派发 Worker 运行状态",
    "  workers status <sessionId> [--json]              查看单个 Worker 详情（worktree / 分支 / 摘要 / PR 链接）",
    "  stop <scopeKey> [--session <id>] [--reason <text>] [--json]  中止指定空间当前运行中的轮次并保留会话上下文",
    "  relay <fromScopeKey> <toScopeKey> [--force] [--json]         会话接力迁移（如私聊调通后无缝搬进团队群）",
    "  ask <scopeKey> --question <text> --options <a,b,c>           发送 2–4 选 1 互动选择卡（原生按钮或编号文本回退）",
    "      [--session <id>] [--timeout-sec <n>] [--json]",
    "  sessions [--account <name>] [--json]             查看所有活跃绑定会话、运行状态、Worker 分支与并发负载",
    "  binding ls [--json]                              列出空间挂载规则（含 [直通 Pass-Through] 标注，兼容别名：hook ls）",
    "  binding set --scope <scopeKey> --session <id>    新增或更新空间挂载规则（兼容别名：hook set）",
    "              [--name <name>] [--platform <p>] [--bot <id>] [--chat-kind group|private]",
    "              [--chat-label <label>] [--topic <t>] [--on off|mention|all]",
    "              [--back off|reply|send] [--emit final|each] [--observe] [--split]",
    "              [--markdown] [--retain-history] [--allow-proactive-tool] [--sync-desktop-output] [--json]",
    "  binding rm <name> [--purge-history] [--json]     删除空间挂载规则（兼容别名：hook rm）",
    "  explain [--preset <p>] [--scope <scopeKey>]      无副作用预演消息路由与可用动作",
    "          [--text <text>] [--mention] [--json]",
    "  call send <scopeKey> [--text <msg>]              向已授权或在线账号空间主动发送消息/图片/文件（走 sendChecked 复核）",
    "       [--image <path>] [--file <path>] [--markdown | --no-markdown] [--session <id>] [--json]",
    "  call reply <scopeKey> --to <eventId> --text <msg> [--markdown | --no-markdown] [--session <id>] [--json]  显式原路引用回复指定消息（back=off 也可用）",
    "  call <action> <scopeKey>                         调用平台动作（如 qq.group.state、github.pr.files、github.pr.checks、github.issue.create、discord.commands.sync）",
    "       [--args '<json>'] [--event <id>] [--json]",
    "  controllers ls <accountName> [--json]            查看机器人可信主人与最近发言成员",
    "  controllers grant <accountName> <senderId>       授予可信主人权限（立即生效并持久化）",
    "              [--label <name>] [--scope <scopeKey>] [--chat <label>] [--json]",
    "  controllers revoke <accountName> <senderId>      撤销可信主人权限（立即失效）",
    "  security get <accountName> [--json]              查看普通群友本机工具安全档位",
    "  security set <accountName> --policy <policy>     切换安全档位（chat_only|workspace_readonly|inherit）",
    "  approvals ls [--status pending|approved|rejected] [--json]  查看本机审批列表",
    "  approvals approve <id> [--version <n>] [--note <text>] [--json]  批准敏感操作并查看通知送达明细",
    "  approvals reject <id> [--version <n>] [--note <text>] [--json]   拒绝敏感操作",
    "",
    "鉴权：",
    "  --token <token> / PENGUIN_AUTH_TOKEN（Bearer Token 或含 '=' 的 Cookie）",
    "  --cookie <cookie> / PENGUIN_COOKIE（直接作为 Cookie 请求头发送）",
    "",
  ].join("\n");
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const secs = Math.floor(ms / 1000);
  const mins = Math.floor(secs / 60);
  const hours = Math.floor(mins / 60);
  if (hours > 0) return `${hours}h ${mins % 60}m ${secs % 60}s`;
  if (mins > 0) return `${mins}m ${secs % 60}s`;
  return `${secs}s`;
}

function formatRuntimeStatus(status: WorldRuntimeStatus): string {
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
      lines.push(`  - ${r.platform}/${r.botId}${idPart}${modePart}: ${statePart}${scopesPart}${errPart}`);
    }
  } else {
    lines.push("活跃接收器：无");
  }
  return `${lines.join("\n")}\n`;
}

function formatOverviewList(overview: WorldOverviewResponse): string {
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
      lines.push(`  - [${platform}] ${b.label} (${b.botId}) — ${status}${identity} · ${b.scopeCount} 个空间${auto}`);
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
      lines.push(`  - ${s.scopeKey} | ${s.chatLabel}${topic} (${kind}) [${status}]${isolation} -> 会话: ${sessions}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function capabilityStatusIcon(status: WorldScopeCapabilityItem["status"]): string {
  if (status === "allowed") return "✅";
  if (status === "locked") return "🔒";
  return "⛔";
}

function formatScopeDetail(scope: WorldScopeNode): string {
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

function resolveHistorySourceLabel(resp: WorldScopeMessagesResponse): string {
  if (resp.sourceLabel && resp.sourceLabel.trim()) {
    return resp.sourceLabel.trim();
  }
  if (resp.source === "remote") return "平台远端";
  if (resp.source === "local_db") return "本机记录";
  return "无记录";
}

function formatHistoryResponse(resp: WorldScopeMessagesResponse): string {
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
      const ts = Number.isFinite(msg.createdAtMs)
        ? new Date(msg.createdAtMs).toISOString()
        : "-";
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

function formatBindingsList(bindings: readonly WorldBindingRecord[]): string {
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
    lines.push(`  空间：${b.scopeKey} (${b.platform}/${b.botId} · ${kind} · ${b.chatLabel}${topic})`);
    lines.push(
      `  会话：${b.sessionId} | 触发：on=${b.on}${b.observe ? " (全量观察)" : ""} | 回复：back=${b.back} | 输出：emit=${b.emit} | 历史：${b.retainHistory ? "开启" : "关闭"} | 主动工具：${b.allowProactiveTool === false ? "关" : "开"} | 桌面播报：${b.syncDesktopOutput ? "开" : "关"}`,
    );
    if (b.compatibility && b.compatibility.status !== "compatible") {
      lines.push(`  兼容性：${b.compatibility.status} — ${b.compatibility.reason}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function formatExplainResult(resp: WorldExplainResponse): string {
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

async function runWorldServerCommand(
  args: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr" | "stdin" | "cwd">,
): Promise<number> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    io.stdout.write(formatServerHelp());
    return 0;
  }

  const [cmd, ...rest] = args;

  if (cmd === "status") {
    const parsed = parseSubcommandArgs(rest, { booleanFlags: ["json"] });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> status [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    if (parsed.positionals.length > 0) {
      io.stderr.write(`status 不接受额外位置参数：${parsed.positionals.join(" ")}\n`);
      return 1;
    }
    const res = await requestWorldApi<WorldRuntimeStatus>(config, "GET", "/api/world/runtime/status");
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      io.stdout.write(formatRuntimeStatus(res.data));
    }
    return 0;
  }

  if (cmd === "ls") {
    const parsed = parseSubcommandArgs(rest, { booleanFlags: ["json"] });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> ls [scopeKey] [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    if (parsed.positionals.length > 1) {
      io.stderr.write("ls 最多接受一个 scopeKey 参数。\n");
      return 1;
    }
    const targetScope = parsed.positionals[0]?.trim();
    const res = await requestWorldApi<WorldOverviewResponse>(config, "GET", "/api/world/overview");
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (!targetScope) {
      if (parsed.booleans.json) {
        io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
      } else {
        io.stdout.write(formatOverviewList(res.data));
      }
      return 0;
    }
    const scope = (res.data.scopes ?? []).find((s) => s.scopeKey === targetScope);
    if (!scope) {
      io.stderr.write(`未找到对应的 World 空间：${targetScope}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(scope, null, 2)}\n`);
    } else {
      io.stdout.write(formatScopeDetail(scope));
    }
    return 0;
  }

  if (cmd === "history") {
    const parsed = parseSubcommandArgs(rest, {
      stringFlags: ["limit", "since", "since-seq", "before-seq", "scope"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> history <scopeKey> [--limit N] [--since <ms>] [--since-seq <n>] [--before-seq <n>] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
    if (!scopeKey) {
      io.stderr.write("history 缺少必填参数 <scopeKey>，例如：penguin world --server <url> history qq/bot1/group/123\n");
      return 1;
    }
    const query = new URLSearchParams();
    if (parsed.strings.limit !== undefined) {
      const limit = Number(parsed.strings.limit);
      if (!Number.isInteger(limit) || limit < 1) {
        io.stderr.write("参数 --limit 必须为正整数。\n");
        return 1;
      }
      query.set("limit", String(limit));
    } else {
      query.set("limit", "30");
    }
    if (parsed.strings.since !== undefined) {
      const since = Number(parsed.strings.since);
      if (!Number.isFinite(since)) {
        io.stderr.write("参数 --since 必须为毫秒时间戳数字。\n");
        return 1;
      }
      query.set("since", String(Math.floor(since)));
    }
    if (parsed.strings["since-seq"] !== undefined) {
      const sinceSeq = Number(parsed.strings["since-seq"]);
      if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
        io.stderr.write("参数 --since-seq 必须为非负整数。\n");
        return 1;
      }
      query.set("sinceSeq", String(sinceSeq));
    }
    if (parsed.strings["before-seq"] !== undefined) {
      const beforeSeq = Number(parsed.strings["before-seq"]);
      if (!Number.isInteger(beforeSeq) || beforeSeq < 1) {
        io.stderr.write("参数 --before-seq 必须为正整数。\n");
        return 1;
      }
      query.set("beforeSeq", String(beforeSeq));
    }

    const encodedScope = encodeURIComponent(scopeKey);
    const res = await requestWorldApi<WorldScopeMessagesResponse>(
      config,
      "GET",
      `/api/world/scopes/${encodedScope}/messages?${query.toString()}`,
    );
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      io.stdout.write(formatHistoryResponse(res.data));
    }
    return 0;
  }

  if (cmd === "binding" || cmd === "hook") {
    const [sub, ...subRest] = rest;
    if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
      io.stdout.write(
        [
          `用法：penguin world --server <url> ${cmd} <ls|set|rm|explain> [参数...]`,
          `  ${cmd} ls [--json]`,
          `  ${cmd} set --scope <scopeKey> --session <sessionId> [--name <name>] [--platform <p>] [--bot <id>] [--chat-kind group|private] [--chat-label <label>] [--topic <t>] [--on off|mention|all] [--back off|reply|send] [--emit final|each] [--observe] [--split] [--markdown] [--retain-history] [--json]`,
          `  ${cmd} rm <name> [--purge-history] [--json]`,
          "",
        ].join("\n"),
      );
      return 0;
    }

    if (sub === "ls" || sub === "list") {
      const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
      if (parsed.booleans.help) {
        io.stdout.write(`用法：penguin world --server <url> ${cmd} ls [--json]\n`);
        return 0;
      }
      if (parsed.error) {
        io.stderr.write(`${parsed.error}\n`);
        return 1;
      }
      const res = await requestWorldApi<WorldOverviewResponse>(config, "GET", "/api/world/overview");
      if (!res.ok) {
        io.stderr.write(`${res.message}\n`);
        return 1;
      }
      const bindings = res.data.bindings ?? [];
      if (parsed.booleans.json) {
        io.stdout.write(`${JSON.stringify({ bindings, count: bindings.length }, null, 2)}\n`);
      } else {
        io.stdout.write(formatBindingsList(bindings));
      }
      return 0;
    }

    if (sub === "set") {
      const parsed = parseSubcommandArgs(subRest, {
        stringFlags: [
          "scope",
          "session",
          "name",
          "platform",
          "bot",
          "bot-id",
          "chat-kind",
          "chat-label",
          "topic",
          "on",
          "back",
          "emit",
        ],
        booleanFlags: [
          "observe",
          "split",
          "markdown",
          "retain-history",
          "allow-proactive-tool",
          "sync-desktop-output",
          "json",
        ],
        negatableBooleans: [
          "observe",
          "split",
          "markdown",
          "retain-history",
          "allow-proactive-tool",
          "sync-desktop-output",
        ],
      });
      if (parsed.booleans.help) {
        io.stdout.write(
          `用法：penguin world --server <url> ${cmd} set --scope <scopeKey> --session <sessionId> [--name <name>] [--platform <p>] [--bot <id>] [--chat-kind group|private] [--chat-label <label>] [--topic <t>] [--on off|mention|all] [--back off|reply|send] [--emit final|each] [--observe] [--split] [--markdown] [--retain-history] [--allow-proactive-tool|--no-allow-proactive-tool] [--sync-desktop-output|--no-sync-desktop-output] [--json]\n`,
        );
        return 0;
      }
      if (parsed.error) {
        io.stderr.write(`${parsed.error}\n`);
        return 1;
      }
      const scopeKey = parsed.strings.scope?.trim();
      const sessionId = parsed.strings.session?.trim();
      if (!scopeKey) {
        io.stderr.write("binding set 缺少必填参数 --scope <scopeKey>。\n");
        return 1;
      }
      if (!sessionId) {
        io.stderr.write("binding set 缺少必填参数 --session <sessionId>。\n");
        return 1;
      }

      const derived = deriveScopeParts(scopeKey);
      const platform = parsed.strings.platform?.trim().toLowerCase() || derived.platform;
      if (!platform || (!VALID_PLATFORMS.has(platform) && platform !== "board")) {
        io.stderr.write(
          "无法识别平台类型：请通过 --platform 指定 qq/feishu/telegram/discord/wechat/github，或使用 <platform>/<botId>/<group|private|repo>/<id> 格式的 --scope。\n",
        );
        return 1;
      }

      const botId =
        parsed.strings.bot?.trim() ||
        parsed.strings["bot-id"]?.trim() ||
        derived.botId ||
        "default";

      const rawChatKind = parsed.strings["chat-kind"]?.trim().toLowerCase();
      if (rawChatKind !== undefined && !VALID_CHAT_KINDS.has(rawChatKind)) {
        io.stderr.write("参数 --chat-kind 必须为 group 或 private。\n");
        return 1;
      }
      const chatKind: WorldChatKind =
        (rawChatKind as WorldChatKind | undefined) ?? derived.chatKind ?? "group";

      const rawOn = parsed.strings.on?.trim().toLowerCase();
      if (rawOn !== undefined && !VALID_ON_MODES.has(rawOn)) {
        io.stderr.write("参数 --on 必须为 off、mention 或 all。\n");
        return 1;
      }
      const rawBack = parsed.strings.back?.trim().toLowerCase();
      if (rawBack !== undefined && !VALID_BACK_MODES.has(rawBack)) {
        io.stderr.write("参数 --back 必须为 off、reply 或 send。\n");
        return 1;
      }
      const rawEmit = parsed.strings.emit?.trim().toLowerCase();
      if (rawEmit !== undefined && !VALID_EMIT_MODES.has(rawEmit)) {
        io.stderr.write("参数 --emit 必须为 final 或 each。\n");
        return 1;
      }

      const name = parsed.strings.name?.trim() || parsed.positionals[0]?.trim();
      const chatLabel = parsed.strings["chat-label"]?.trim() || derived.chatLabel;
      const topicLabel = parsed.strings.topic?.trim() || derived.topicLabel;

      const payload: Record<string, unknown> = {
        scopeKey,
        sessionId,
        platform,
        botId,
        chatKind,
        ...(name ? { name } : {}),
        ...(chatLabel ? { chatLabel } : {}),
        ...(topicLabel ? { topicLabel } : {}),
        ...(rawOn ? { on: rawOn as WorldOnMode } : {}),
        ...(rawBack ? { back: rawBack as WorldBackMode } : {}),
        ...(rawEmit ? { emit: rawEmit as WorldEmitMode } : {}),
        ...(parsed.booleans.observe !== undefined ? { observe: parsed.booleans.observe } : {}),
        ...(parsed.booleans.split !== undefined ? { split: parsed.booleans.split } : {}),
        ...(parsed.booleans.markdown !== undefined ? { markdown: parsed.booleans.markdown } : {}),
        ...(parsed.booleans["retain-history"] !== undefined
          ? { retainHistory: parsed.booleans["retain-history"] }
          : {}),
        ...(parsed.booleans["allow-proactive-tool"] !== undefined
          ? { allowProactiveTool: parsed.booleans["allow-proactive-tool"] }
          : {}),
        ...(parsed.booleans["sync-desktop-output"] !== undefined
          ? { syncDesktopOutput: parsed.booleans["sync-desktop-output"] }
          : {}),
      };

      const res = await requestWorldApi<{
        binding?: WorldBindingRecord;
        compatibility?: WorldCompatibilityResult;
      }>(config, "POST", "/api/world/bindings", payload);
      if (!res.ok) {
        io.stderr.write(`${res.message}\n`);
        return 1;
      }
      if (parsed.booleans.json) {
        io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
      } else {
        const b = res.data.binding;
        if (b) {
          const kind = b.chatKind === "private" ? "私聊" : "群聊";
          const lines = [
            `已保存空间挂载规则：${b.name}`,
            `  空间：${b.scopeKey} (${b.platform}/${b.botId} · ${kind} · ${b.chatLabel}${b.topicLabel ? ` / ${b.topicLabel}` : ""})`,
            `  会话：${b.sessionId}`,
            `  策略：on=${b.on}${b.observe ? " (全量观察)" : ""} | back=${b.back} | emit=${b.emit} | split=${b.split ? "开" : "关"} | markdown=${b.markdown ? "开" : "关"} | 历史留存=${b.retainHistory ? "开" : "关"} | 主动工具=${b.allowProactiveTool === false ? "关" : "开"} | 桌面播报=${b.syncDesktopOutput ? "开" : "关"}`,
          ];
          const warnings = res.data.compatibility?.warnings ?? b.compatibility?.warnings ?? [];
          for (const w of warnings) {
            lines.push(`  注意：${w}`);
          }
          io.stdout.write(`${lines.join("\n")}\n`);
        } else {
          io.stdout.write("已保存空间挂载规则。\n");
        }
      }
      return 0;
    }

    if (sub === "rm" || sub === "remove" || sub === "delete") {
      const parsed = parseSubcommandArgs(subRest, {
        stringFlags: ["name"],
        booleanFlags: ["purge-history", "json"],
      });
      if (parsed.booleans.help) {
        io.stdout.write(`用法：penguin world --server <url> ${cmd} rm <name> [--purge-history] [--json]\n`);
        return 0;
      }
      if (parsed.error) {
        io.stderr.write(`${parsed.error}\n`);
        return 1;
      }
      const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
      if (!name) {
        io.stderr.write(`${cmd} rm 缺少必填参数 <name>。\n`);
        return 1;
      }
      const suffix = parsed.booleans["purge-history"] ? "?purgeHistory=true" : "";
      const res = await requestWorldApi<{ ok?: boolean; name?: string }>(
        config,
        "DELETE",
        `/api/world/bindings/${encodeURIComponent(name)}${suffix}`,
      );
      if (!res.ok) {
        io.stderr.write(`${res.message}\n`);
        return 1;
      }
      if (parsed.booleans.json) {
        io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
      } else {
        io.stdout.write(`已删除空间挂载规则：${res.data.name ?? name}\n`);
      }
      return 0;
    }

    if (sub === "explain") {
      return await runExplainSubcommand(subRest, config, io);
    }

    io.stderr.write(`未知的 ${cmd} 子命令：${sub}（支持 ls、set、rm、explain）。\n`);
    return 1;
  }

  if (cmd === "cursor" || cmd === "cursors") {
    return await runCursorSubcommand(rest, config, io);
  }

  if (cmd === "auth") {
    return await runAuthSubcommand(rest, config, io);
  }

  if (cmd === "filter" || cmd === "filters") {
    return await runFilterSubcommand(rest, config, io);
  }

  if (cmd === "guide") {
    return await runGuideSubcommand(rest, config, io);
  }

  if (cmd === "handover") {
    return await runHandoverSubcommand(rest, config, io);
  }

  if (cmd === "workers" || cmd === "worker") {
    return await runWorkersSubcommand(rest, config, io);
  }

  if (cmd === "stop") {
    return await runStopSubcommand(rest, config, io);
  }

  if (cmd === "relay") {
    return await runRelaySubcommand(rest, config, io);
  }

  if (cmd === "ask") {
    return await runAskSubcommand(rest, config, io);
  }

  if (cmd === "sessions" || cmd === "session") {
    return await runSessionsSubcommand(rest, config, io);
  }

  if (cmd === "explain") {
    return await runExplainSubcommand(rest, config, io);
  }

  if (cmd === "call") {
    return await runCallSubcommand(rest, config, io);
  }

  if (cmd === "controllers" || cmd === "controller") {
    return await runControllersSubcommand(rest, config, io);
  }

  if (cmd === "security") {
    return await runSecuritySubcommand(rest, config, io);
  }

  if (cmd === "approvals" || cmd === "approval") {
    return await runApprovalsSubcommand(rest, config, io);
  }

  io.stderr.write(
    `服务端同步模式下不支持子命令「${cmd}」（支持：status、ls、history、cursor、auth、filter、guide、handover、workers、stop、relay、ask、sessions、binding、hook、explain、call、controllers、security、approvals）。\n`,
  );
  return 1;
}

const MEMBER_POLICY_LABELS: Readonly<Record<WorldMemberToolPolicy, string>> = {
  chat_only: "🛡️ 纯聊天最安全（禁止普通群友访问本机文件与终端）",
  workspace_readonly: "📖 仅允许只读查资料（禁止写入与终端）",
  inherit: "⚙️ 跟随电脑端权限（高权限注意）",
};

async function runCallSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr" | "cwd">,
): Promise<number> {
  if (rest.length === 0 || rest[0] === "--help" || rest[0] === "-h") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> call send <scopeKey> [--text <msg>] [--image <path>] [--file <path>] [--markdown|--no-markdown] [--session <id>] [--json]",
        "  penguin world --server <url> call reply <scopeKey> --to <eventId> --text <msg> [--markdown|--no-markdown] [--session <id>] [--json]",
        "  penguin world --server <url> call <action> <scopeKey> [--args '<json>'] [--event <id>] [--json]",
        "",
        "示例：",
        "  penguin world --server <url> call reply qq/bot1/group/10001 --to ev_12 --text '补充回答...'",
        "  penguin world --server <url> call github.pr.files github/<botId>/repo/<owner>/<repo>/pr/12",
        "  penguin world --server <url> call github.pr.checks github/<botId>/repo/<owner>/<repo>/pr/12",
        "  penguin world --server <url> call github.issue.create github/<botId>/repo/<owner>/<repo> --args '{\"title\":\"Bug\",\"body\":\"...\"}'",
        "  penguin world --server <url> call discord.commands.sync discord/<botId>/group/<channelId>",
        "",
      ].join("\n"),
    );
    return 0;
  }

  const [actionName, ...subRest] = rest;
  if (!actionName) {
    io.stderr.write("call 缺少动作名，例如：call send <scopeKey> --text ...、call reply <scopeKey> --to <eventId> --text ... 或 call qq.group.state <scopeKey>。\n");
    return 1;
  }

  if (actionName === "reply") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["scope", "to", "text", "session"],
      booleanFlags: ["markdown", "json"],
      negatableBooleans: ["markdown"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> call reply <scopeKey> --to <eventId> --text <msg> [--markdown|--no-markdown] [--session <id>] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
    const replyToMessageId = parsed.strings.to?.trim();
    const text = parsed.strings.text ?? "";
    if (!scopeKey) {
      io.stderr.write("call reply 缺少目标空间 <scopeKey>。\n");
      return 1;
    }
    if (!replyToMessageId) {
      io.stderr.write("call reply 缺少必填参数 --to <eventId>。\n");
      return 1;
    }
    if (!text.trim()) {
      io.stderr.write("call reply 缺少必填参数 --text <msg>。\n");
      return 1;
    }

    const payload: Record<string, unknown> = {
      scopeKey,
      text,
      replyToMessageId,
      ...(parsed.strings.session?.trim() ? { sessionId: parsed.strings.session.trim() } : {}),
      ...(parsed.booleans.markdown !== undefined ? { markdown: parsed.booleans.markdown } : {}),
    };
    const res = await requestWorldApi<{
      ok: boolean;
      code?: string;
      reason: string;
      receipt?: { id: string; scopeKey: string; remoteMessageId?: string };
      delivery?: { state: string; stateLabel?: string };
    }>(config, "POST", "/api/world/runtime/send", payload);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else if (res.data.ok) {
      const rec = res.data.receipt;
      const dlv = res.data.delivery;
      io.stdout.write(
        [
          `✅ 已原路引用回复至 ${scopeKey}（目标消息：${replyToMessageId}）`,
          `  投递状态：${dlv?.stateLabel ?? dlv?.state ?? "已送达"}`,
          ...(rec?.id ? [`  回执 ID：${rec.id}${rec.remoteMessageId ? ` (平台消息 ID: ${rec.remoteMessageId})` : ""}`] : []),
          `  说明：${res.data.reason}`,
          "",
        ].join("\n"),
      );
    } else {
      io.stderr.write(`原路回复被拦截（${res.data.code ?? "denied"}）：${res.data.reason}\n`);
    }
    return res.data.ok ? 0 : 1;
  }

  if (actionName === "send") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["scope", "text", "session"],
      repeatableStringFlags: ["image", "file"],
      booleanFlags: ["markdown", "json"],
      negatableBooleans: ["markdown"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> call send <scopeKey> [--text <msg>] [--image <path>] [--file <path>] [--markdown|--no-markdown] [--session <id>] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
    const text = parsed.strings.text ?? "";
    const rawImages = parsed.stringLists.image ?? [];
    const rawFiles = parsed.stringLists.file ?? [];
    if (!scopeKey) {
      io.stderr.write("call send 缺少目标空间 <scopeKey>。\n");
      return 1;
    }
    if (!text.trim() && rawImages.length === 0 && rawFiles.length === 0) {
      io.stderr.write("call send 需要至少提供 --text <msg>、--image <path> 或 --file <path> 之一。\n");
      return 1;
    }

    const baseCwd = io.cwd ?? process.cwd();
    const attachments: Array<{ kind: "image" | "file"; filePath: string; fileName: string }> = [];
    for (const imgPath of rawImages) {
      const resolved = path.isAbsolute(imgPath) ? imgPath : path.resolve(baseCwd, imgPath);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        io.stderr.write(`图片路径不存在或不是有效文件：${imgPath}\n`);
        return 1;
      }
      attachments.push({ kind: "image", filePath: resolved, fileName: path.basename(resolved) });
    }
    for (const filePath of rawFiles) {
      const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(baseCwd, filePath);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        io.stderr.write(`文件路径不存在或不是有效文件：${filePath}\n`);
        return 1;
      }
      attachments.push({ kind: "file", filePath: resolved, fileName: path.basename(resolved) });
    }

    const payload: Record<string, unknown> = {
      scopeKey,
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(parsed.strings.session?.trim() ? { sessionId: parsed.strings.session.trim() } : {}),
      ...(parsed.booleans.markdown !== undefined ? { markdown: parsed.booleans.markdown } : {}),
    };
    const res = await requestWorldApi<{
      ok: boolean;
      code?: string;
      reason: string;
      receipt?: { id: string; scopeKey: string; remoteMessageId?: string };
      delivery?: { state: string; stateLabel?: string };
    }>(config, "POST", "/api/world/runtime/send", payload);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else if (res.data.ok) {
      const rec = res.data.receipt;
      const dlv = res.data.delivery;
      io.stdout.write(
        [
          `✅ 已发送消息至 ${scopeKey}`,
          `  投递状态：${dlv?.stateLabel ?? dlv?.state ?? "已送达"}`,
          ...(rec?.id ? [`  回执 ID：${rec.id}${rec.remoteMessageId ? ` (平台消息 ID: ${rec.remoteMessageId})` : ""}`] : []),
          `  说明：${res.data.reason}`,
          "",
        ].join("\n"),
      );
    } else {
      io.stderr.write(`发送被拦截（${res.data.code ?? "denied"}）：${res.data.reason}\n`);
    }
    return res.data.ok ? 0 : 1;
  }

  // Generic platform action (`call <action> <scopeKey> [--args '<json>'] [--event <id>]`)
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["scope", "args", "event"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      `用法：penguin world --server <url> call ${actionName} <scopeKey> [--args '<json>'] [--event <id>] [--json]\n`,
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
  if (!scopeKey) {
    io.stderr.write(`call ${actionName} 缺少目标空间 <scopeKey>。\n`);
    return 1;
  }
  let actionArgs: Record<string, unknown> | undefined;
  if (parsed.strings.args !== undefined) {
    try {
      const parsedJson = JSON.parse(parsed.strings.args) as unknown;
      if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
        io.stderr.write("参数 --args 必须是 JSON 对象，例如：--args '{\"emoji\":\"1\"}'\n");
        return 1;
      }
      actionArgs = parsedJson as Record<string, unknown>;
    } catch (err) {
      io.stderr.write(
        `参数 --args JSON 解析失败：${err instanceof Error ? err.message : String(err)}\n`,
      );
      return 1;
    }
  }

  const res = await requestWorldApi<{
    ok: boolean;
    status: string;
    action: string;
    scopeKey: string;
    viaTransport?: boolean;
    result?: Record<string, unknown>;
    reason: string;
    unlockHint?: string;
    errorCode?: string;
  }>(config, "POST", "/api/world/runtime/action", {
    scopeKey,
    action: actionName,
    ...(actionArgs ? { args: actionArgs } : {}),
    ...(parsed.strings.event?.trim() ? { eventId: parsed.strings.event.trim() } : {}),
  });
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else if (res.data.ok) {
    const lines = [
      `✅ 已执行动作 ${res.data.action}（${res.data.scopeKey}）${res.data.viaTransport ? " [实网通道]" : ""}`,
      `  说明：${res.data.reason}`,
    ];
    if (res.data.result && Object.keys(res.data.result).length > 0) {
      lines.push(...formatCallActionResultLines(res.data.action, res.data.result));
    }
    io.stdout.write(`${lines.join("\n")}\n`);
  } else {
    const lines = [
      `动作 ${res.data.action} 未执行（${res.data.errorCode ?? res.data.status}）：${res.data.reason}`,
    ];
    if (res.data.unlockHint) {
      lines.push(`解锁提示：${res.data.unlockHint}`);
    }
    io.stderr.write(`${lines.join("\n")}\n`);
  }
  return res.data.ok ? 0 : 1;
}

function formatCallActionResultLines(action: string, result: Record<string, unknown>): string[] {
  if (action === "github.pr.files" && Array.isArray(result.files)) {
    const files = result.files.filter(
      (f): f is Record<string, unknown> => f !== null && typeof f === "object" && !Array.isArray(f),
    );
    const out = [`  变更文件（${files.length} 个）：`];
    for (const f of files.slice(0, 30)) {
      const name = typeof f.filename === "string" ? f.filename : "(unknown)";
      const status = typeof f.status === "string" ? f.status : "modified";
      const add = typeof f.additions === "number" ? f.additions : 0;
      const del = typeof f.deletions === "number" ? f.deletions : 0;
      out.push(`    - ${name} [${status}] (+${add}/-${del})`);
    }
    if (files.length > 30) {
      out.push(`    ... 其余 ${files.length - 30} 个文件已省略（加 --json 查看完整输出）`);
    }
    return out;
  }

  if (action === "github.pr.checks") {
    const out: string[] = [];
    const summaryState =
      typeof result.state === "string"
        ? result.state
        : typeof result.conclusion === "string"
          ? result.conclusion
          : undefined;
    if (summaryState) {
      out.push(`  总体检查状态：${summaryState}`);
    }
    const checks = Array.isArray(result.checkRuns)
      ? result.checkRuns
      : Array.isArray(result.checks)
        ? result.checks
        : [];
    const validChecks = checks.filter(
      (c): c is Record<string, unknown> => c !== null && typeof c === "object" && !Array.isArray(c),
    );
    if (validChecks.length > 0) {
      out.push(`  检查项（${validChecks.length} 个）：`);
      for (const c of validChecks.slice(0, 20)) {
        const name = typeof c.name === "string" ? c.name : "(check)";
        const status = typeof c.status === "string" ? c.status : "";
        const conclusion = typeof c.conclusion === "string" ? c.conclusion : "";
        out.push(`    - ${name}: ${conclusion || status || "unknown"}`);
      }
      return out;
    }
  }

  if (action === "discord.commands.sync") {
    const scope = typeof result.scope === "string" ? result.scope : "global";
    const guildPart = typeof result.guildId === "string" ? ` (Guild: ${result.guildId})` : "";
    const cmds = Array.isArray(result.commands)
      ? result.commands.filter((c): c is string => typeof c === "string")
      : [];
    return [
      `  注册范围：${scope}${guildPart}`,
      `  已同步斜杠命令（${cmds.length}）：${cmds.map((c) => `/${c}`).join("、") || "无"}`,
    ];
  }

  if (action === "github.issue.create") {
    const out: string[] = [];
    if (result.number !== undefined) out.push(`  新 Issue 编号：#${String(result.number)}`);
    if (typeof result.htmlUrl === "string" || typeof result.url === "string") {
      out.push(`  链接：${String(result.htmlUrl ?? result.url)}`);
    }
    if (typeof result.scopeKey === "string") out.push(`  空间标识：${result.scopeKey}`);
    if (out.length > 0) return out;
  }

  return [`  返回结果：${JSON.stringify(result, null, 2)}`];
}

async function runControllersSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> controllers ls <accountName> [--json]",
        "  penguin world --server <url> controllers grant <accountName> <senderId> [--label <name>] [--scope <scopeKey>] [--chat <label>] [--json]",
        "  penguin world --server <url> controllers revoke <accountName> <senderId> [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "ls" || sub === "list") {
    const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const accountName = parsed.positionals[0]?.trim();
    if (!accountName) {
      io.stderr.write("controllers ls 缺少必填参数 <accountName>。\n");
      return 1;
    }
    const res = await requestWorldApi<{
      accountName: string;
      platform: string;
      botId: string;
      controllers: WorldTrustedControllerRecord[];
      recentSpeakers: WorldRecentSpeakerRecord[];
    }>(config, "GET", `/api/world/accounts/${encodeURIComponent(accountName)}/controllers`);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const ctrls = res.data.controllers ?? [];
      const speakers = res.data.recentSpeakers ?? [];
      const lines = [
        `可信主人列表 — 账号 ${res.data.accountName} (${res.data.platform}/${res.data.botId})`,
        `已授权可信主人（${ctrls.length}）：`,
      ];
      if (ctrls.length === 0) {
        lines.push("  （暂无手机端可信主人，当前仅限电脑端操作）");
      } else {
        for (const c of ctrls) {
          const from = c.sourceChatLabel ? ` · 来自「${c.sourceChatLabel}」` : "";
          lines.push(`  - ${c.label || c.senderId} (ID: ${c.senderId})${from}`);
        }
      }
      lines.push("");
      lines.push(`最近发言成员（${speakers.length}）：`);
      if (speakers.length === 0) {
        lines.push("  （暂无最近发言记录）");
      } else {
        for (const s of speakers) {
          const tag = s.isTrusted ? "[可信主人]" : "[普通成员]";
          lines.push(
            `  - ${tag} ${s.senderLabel || s.senderId} (ID: ${s.senderId}) · 最近在「${s.chatLabel}」发言 ${s.messageCount} 条`,
          );
        }
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "grant" || sub === "add") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["label", "scope", "chat"],
      booleanFlags: ["json"],
    });
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const accountName = parsed.positionals[0]?.trim();
    const senderId = parsed.positionals[1]?.trim();
    if (!accountName || !senderId) {
      io.stderr.write("controllers grant 缺少必填参数：<accountName> <senderId>。\n");
      return 1;
    }
    const res = await requestWorldApi<{
      ok: boolean;
      accountName: string;
      controllers: WorldTrustedControllerRecord[];
    }>(config, "POST", `/api/world/accounts/${encodeURIComponent(accountName)}/controllers`, {
      senderId,
      ...(parsed.strings.label?.trim() ? { label: parsed.strings.label.trim() } : {}),
      ...(parsed.strings.scope?.trim() ? { sourceScopeKey: parsed.strings.scope.trim() } : {}),
      ...(parsed.strings.chat?.trim() ? { sourceChatLabel: parsed.strings.chat.trim() } : {}),
    });
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      io.stdout.write(
        `✅ 已将 ${parsed.strings.label?.trim() || senderId} (${senderId}) 设为账号「${accountName}」的可信主人（当前共 ${res.data.controllers.length} 位）。\n`,
      );
    }
    return 0;
  }

  if (sub === "revoke" || sub === "rm" || sub === "remove") {
    const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const accountName = parsed.positionals[0]?.trim();
    const senderId = parsed.positionals[1]?.trim();
    if (!accountName || !senderId) {
      io.stderr.write("controllers revoke 缺少必填参数：<accountName> <senderId>。\n");
      return 1;
    }
    const res = await requestWorldApi<{
      ok: boolean;
      removed: boolean;
      accountName: string;
      controllers: WorldTrustedControllerRecord[];
    }>(
      config,
      "DELETE",
      `/api/world/accounts/${encodeURIComponent(accountName)}/controllers/${encodeURIComponent(senderId)}`,
    );
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      io.stdout.write(
        res.data.removed
          ? `✅ 已撤销 ${senderId} 在账号「${accountName}」的可信主人权限（立即生效，剩余 ${res.data.controllers.length} 位）。\n`
          : `提示：${senderId} 不在账号「${accountName}」的可信主人列表中。\n`,
      );
    }
    return 0;
  }

  io.stderr.write(`未知的 controllers 子命令：${sub}（支持 ls、grant、revoke）。\n`);
  return 1;
}

async function runSecuritySubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> security get <accountName> [--json]",
        "  penguin world --server <url> security set <accountName> --policy chat_only|workspace_readonly|inherit [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "get" || sub === "ls" || sub === "show") {
    const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const accountName = parsed.positionals[0]?.trim();
    if (!accountName) {
      io.stderr.write("security get 缺少必填参数 <accountName>。\n");
      return 1;
    }
    const res = await requestWorldApi<WorldOverviewResponse>(config, "GET", "/api/world/overview");
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const bot = (res.data.bots ?? []).find((b) => b.accountName === accountName);
    const acc = (res.data.accounts ?? []).find((a) => a.name === accountName);
    if (!bot && !acc) {
      io.stderr.write(`未找到机器人账号「${accountName}」。\n`);
      return 1;
    }
    const rawPolicy = bot?.memberToolPolicy ?? acc?.config?.memberToolPolicy;
    const policy: WorldMemberToolPolicy =
      rawPolicy === "workspace_readonly" || rawPolicy === "inherit" ? rawPolicy : "chat_only";
    const result = {
      accountName,
      platform: bot?.platform ?? acc?.platform,
      botId: bot?.botId ?? acc?.botId,
      memberToolPolicy: policy,
      description: MEMBER_POLICY_LABELS[policy],
    };
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      io.stdout.write(
        [
          `普通群友本机工具安全档位 — 账号 ${accountName}`,
          `  当前档位：${policy}（${MEMBER_POLICY_LABELS[policy]}）`,
          "",
        ].join("\n"),
      );
    }
    return 0;
  }

  if (sub === "set") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["policy"],
      booleanFlags: ["json"],
    });
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const accountName = parsed.positionals[0]?.trim();
    const policy = (parsed.strings.policy ?? parsed.positionals[1])?.trim();
    if (!accountName) {
      io.stderr.write("security set 缺少必填参数 <accountName>。\n");
      return 1;
    }
    if (!policy || !VALID_MEMBER_TOOL_POLICIES.has(policy)) {
      io.stderr.write("参数 --policy 必须为 chat_only、workspace_readonly 或 inherit。\n");
      return 1;
    }
    const res = await requestWorldApi<{
      ok: boolean;
      accountName: string;
      memberToolPolicy: WorldMemberToolPolicy;
    }>(config, "PATCH", `/api/world/accounts/${encodeURIComponent(accountName)}/security`, {
      memberToolPolicy: policy,
    });
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const p = res.data.memberToolPolicy;
      io.stdout.write(
        `✅ 已更新账号「${res.data.accountName}」普通群友安全档位：${p}（${MEMBER_POLICY_LABELS[p]}）。\n`,
      );
    }
    return 0;
  }

  io.stderr.write(`未知的 security 子命令：${sub}（支持 get、set）。\n`);
  return 1;
}

async function runApprovalsSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> approvals ls [--status pending|approved|rejected] [--json]",
        "  penguin world --server <url> approvals approve <id> [--version <n>] [--note <text>] [--json]",
        "  penguin world --server <url> approvals reject <id> [--version <n>] [--note <text>] [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "ls" || sub === "list") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["status"],
      booleanFlags: ["json"],
    });
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const status = parsed.strings.status?.trim();
    if (status && !VALID_APPROVAL_STATUSES.has(status)) {
      io.stderr.write("参数 --status 必须为 pending、approved 或 rejected。\n");
      return 1;
    }
    const qs = status ? `?status=${encodeURIComponent(status)}` : "";
    const res = await requestWorldApi<{
      approvals: WorldApprovalRecord[];
      pendingCount: number;
    }>(config, "GET", `/api/world/approvals${qs}`);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const list = res.data.approvals ?? [];
      if (list.length === 0) {
        io.stdout.write("暂无符合条件的本机审批项。\n");
      } else {
        const lines = [`本机审批列表（共 ${list.length} 条，待处理 ${res.data.pendingCount} 条）：`];
        for (const a of list) {
          const st = a.status === "pending" ? "待确认" : a.status === "approved" ? "已批准" : "已拒绝";
          lines.push(
            `- ${a.id} [v${a.viewVersion ?? 1} · ${st}] ${a.kindLabel || a.kind}：${a.title}`,
          );
          lines.push(`  说明：${a.summary}`);
        }
        io.stdout.write(`${lines.join("\n")}\n`);
      }
    }
    return 0;
  }

  if (sub === "approve" || sub === "reject") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["version", "note"],
      booleanFlags: ["json"],
    });
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const approvalId = parsed.positionals[0]?.trim();
    if (!approvalId) {
      io.stderr.write(`approvals ${sub} 缺少必填参数 <id>。\n`);
      return 1;
    }
    let viewVersion: number | undefined;
    if (parsed.strings.version !== undefined) {
      const n = Number(parsed.strings.version);
      if (!Number.isInteger(n) || n < 1) {
        io.stderr.write("参数 --version 必须为正整数。\n");
        return 1;
      }
      viewVersion = n;
    }
    const res = await requestWorldApi<{
      approval: WorldApprovalRecord;
      effect?: {
        applied: boolean;
        summary: string;
        newSessionId?: string;
        deliveryResults?: WorldApprovalDeliveryResult[];
      };
      duplicate?: boolean;
    }>(config, "POST", `/api/world/approvals/${encodeURIComponent(approvalId)}/resolve`, {
      decision: sub,
      ...(viewVersion !== undefined ? { viewVersion } : {}),
      ...(parsed.strings.note?.trim() ? { note: parsed.strings.note.trim() } : {}),
      interactionId: `cli_${approvalId}_${sub}_${Date.now().toString(36)}`,
    });
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const a = res.data.approval;
      const eff = res.data.effect;
      const lines = [
        `${sub === "approve" ? "✅ 已批准" : "🛑 已拒绝"}审批 ${a.id}（${a.title}，当前版本 v${a.viewVersion ?? 1}）`,
      ];
      if (eff?.summary) lines.push(`  结果：${eff.summary}`);
      if (eff?.newSessionId) lines.push(`  新会话 ID：${eff.newSessionId}`);
      if (eff?.deliveryResults && eff.deliveryResults.length > 0) {
        lines.push("  进群通知送达明细：");
        for (const item of eff.deliveryResults) {
          lines.push(
            `    ${item.delivered ? "✅ 已通知" : "⚠️ 未发进群通知"}「${item.chatLabel}」${item.reason ? ` — ${item.reason}` : ""}`,
          );
        }
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  io.stderr.write(`未知的 approvals 子命令：${sub}（支持 ls、approve、reject）。\n`);
  return 1;
}

async function runCursorSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> cursor ls [--consumer <c>] [--scope <scopeKey>] [--json]",
        "  penguin world --server <url> cursor get <consumer> <scopeKey> [--json]",
        "  penguin world --server <url> cursor set <consumer> <scopeKey> --seq <n> [--meta '<json>'] [--json]",
        "  penguin world --server <url> cursor rm <consumer> <scopeKey> [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "ls" || sub === "list") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["consumer", "scope"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> cursor ls [--consumer <c>] [--scope <scopeKey>] [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const query = new URLSearchParams();
    if (parsed.strings.consumer?.trim()) query.set("consumer", parsed.strings.consumer.trim());
    if (parsed.strings.scope?.trim()) query.set("scopeKey", parsed.strings.scope.trim());
    const qs = query.toString() ? `?${query.toString()}` : "";
    const res = await requestWorldApi<{ cursors?: WorldCursorRecord[]; count?: number } | WorldCursorRecord[]>(
      config,
      "GET",
      `/api/world/cursors${qs}`,
    );
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const cursors = Array.isArray(res.data) ? res.data : (res.data.cursors ?? []);
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify({ cursors, count: cursors.length }, null, 2)}\n`);
    } else if (cursors.length === 0) {
      io.stdout.write("暂无持久化消息游标。\n");
    } else {
      const lines = [`消息进度游标（${cursors.length}）：`];
      for (const cur of cursors) {
        lines.push(`- [${cur.consumer}] ${cur.scopeKey} -> seq=${cur.cursorSeq} (更新于 ${cur.updatedAt})`);
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "get") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["consumer", "scope"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> cursor get <consumer> <scopeKey> [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const consumer = parsed.positionals[0]?.trim() || parsed.strings.consumer?.trim();
    const scopeKey = parsed.positionals[1]?.trim() || parsed.strings.scope?.trim();
    if (!consumer || !scopeKey) {
      io.stderr.write("cursor get 缺少必填参数：<consumer> <scopeKey>。\n");
      return 1;
    }
    const qs = new URLSearchParams({ consumer, scopeKey }).toString();
    const res = await requestWorldApi<{ cursor?: WorldCursorRecord | null; cursors?: WorldCursorRecord[] }>(
      config,
      "GET",
      `/api/world/cursors?${qs}`,
    );
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const cursor =
      res.data.cursor !== undefined
        ? res.data.cursor
        : (res.data.cursors ?? []).find((c) => c.consumer === consumer && c.scopeKey === scopeKey) ?? null;
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify({ consumer, scopeKey, found: cursor !== null, cursor }, null, 2)}\n`);
    } else if (!cursor) {
      io.stdout.write(`未找到游标：[${consumer}] ${scopeKey}（尚未记录进度，可视为 seq=0）。\n`);
    } else {
      const lines = [
        `游标详情：[${cursor.consumer}] ${cursor.scopeKey}`,
        `  当前 seq：${cursor.cursorSeq}`,
        `  更新时间：${cursor.updatedAt}`,
      ];
      if (cursor.metadata && Object.keys(cursor.metadata).length > 0) {
        lines.push(`  元信息：${JSON.stringify(cursor.metadata)}`);
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "set") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["consumer", "scope", "seq", "meta"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> cursor set <consumer> <scopeKey> --seq <n> [--meta '<json>'] [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const consumer = parsed.positionals[0]?.trim() || parsed.strings.consumer?.trim();
    const scopeKey = parsed.positionals[1]?.trim() || parsed.strings.scope?.trim();
    if (!consumer || !scopeKey) {
      io.stderr.write("cursor set 缺少必填参数：<consumer> <scopeKey>。\n");
      return 1;
    }
    if (parsed.strings.seq === undefined) {
      io.stderr.write("cursor set 缺少必填参数 --seq <n>。\n");
      return 1;
    }
    const cursorSeq = Number(parsed.strings.seq);
    if (!Number.isInteger(cursorSeq) || cursorSeq < 0) {
      io.stderr.write("参数 --seq 必须为非负整数。\n");
      return 1;
    }
    let metadata: Record<string, unknown> | undefined;
    if (parsed.strings.meta !== undefined) {
      try {
        const parsedMeta = JSON.parse(parsed.strings.meta) as unknown;
        if (!parsedMeta || typeof parsedMeta !== "object" || Array.isArray(parsedMeta)) {
          io.stderr.write("参数 --meta 必须是 JSON 对象，例如：--meta '{\"note\":\"ok\"}'\n");
          return 1;
        }
        metadata = parsedMeta as Record<string, unknown>;
      } catch (err) {
        io.stderr.write(`参数 --meta JSON 解析失败：${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
    }
    const res = await requestWorldApi<{ ok?: boolean; cursor: WorldCursorRecord }>(
      config,
      "PUT",
      "/api/world/cursors",
      {
        consumer,
        scopeKey,
        cursorSeq,
        ...(metadata ? { metadata } : {}),
      },
    );
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const cur = res.data.cursor;
      io.stdout.write(`✅ 已更新游标 [${cur.consumer}] ${cur.scopeKey} -> seq=${cur.cursorSeq}\n`);
    }
    return 0;
  }

  if (sub === "rm" || sub === "remove" || sub === "delete") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["consumer", "scope"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> cursor rm <consumer> <scopeKey> [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const consumer = parsed.positionals[0]?.trim() || parsed.strings.consumer?.trim();
    const scopeKey = parsed.positionals[1]?.trim() || parsed.strings.scope?.trim();
    if (!consumer || !scopeKey) {
      io.stderr.write("cursor rm 缺少必填参数：<consumer> <scopeKey>。\n");
      return 1;
    }
    const qs = new URLSearchParams({ consumer, scopeKey }).toString();
    const res = await requestWorldApi<{
      ok?: boolean;
      deleted?: boolean;
      removed?: boolean;
      consumer?: string;
      scopeKey?: string;
    }>(
      config,
      "DELETE",
      `/api/world/cursors?${qs}`,
    );
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const wasRemoved = res.data.deleted ?? res.data.removed ?? true;
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      io.stdout.write(
        !wasRemoved
          ? `提示：未找到游标 [${consumer}] ${scopeKey}。\n`
          : `✅ 已删除游标 [${consumer}] ${scopeKey}\n`,
      );
    }
    return 0;
  }

  io.stderr.write(`未知的 cursor 子命令：${sub}（支持 ls、get、set、rm）。\n`);
  return 1;
}

interface StdinSecretReader {
  readSecret(promptText: string): Promise<string>;
  close(): void;
}

/**
 * Reads secret values from stdin line-by-line without EVER echoing secret characters to stdout/stderr.
 * Supports both interactive TTY (muted raw mode) and piped non-TTY stdin (for scripts & automated tests).
 */
function createStdinSecretReader(
  io: Pick<WorldCliIo, "stderr" | "stdin">,
): StdinSecretReader {
  const stream = io.stdin ?? (process.stdin as NodeJS.ReadableStream & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => void;
  });

  if (stream.isTTY && typeof stream.setRawMode === "function") {
    return {
      async readSecret(promptText: string): Promise<string> {
        io.stderr.write(promptText);
        const prevRaw = Boolean((stream as { isRaw?: boolean }).isRaw);
        stream.setRawMode!(true);
        stream.resume();
        return await new Promise<string>((resolve, reject) => {
          let buf = "";
          const finish = (val: string, err?: Error) => {
            stream.removeListener("data", onData);
            stream.removeListener("end", onEnd);
            stream.removeListener("error", onError);
            try {
              stream.setRawMode!(prevRaw);
            } catch {
              // ignore tty restore errors
            }
            stream.pause();
            io.stderr.write("\n");
            if (err) reject(err);
            else resolve(val.trim());
          };
          const onData = (chunk: Buffer | string) => {
            const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
            for (const ch of text) {
              if (ch === "\u0003") {
                finish("", new Error("用户已取消输入（Ctrl+C）。"));
                return;
              }
              if (ch === "\r" || ch === "\n") {
                finish(buf);
                return;
              }
              if (ch === "\u007f" || ch === "\b") {
                buf = buf.slice(0, -1);
                continue;
              }
              buf += ch;
            }
          };
          const onEnd = () => finish(buf);
          const onError = (err: Error) => finish("", err);
          stream.on("data", onData);
          stream.on("end", onEnd);
          stream.on("error", onError);
        });
      },
      close() {
        // Nothing persistent held for TTY reader
      },
    };
  }

  // Non-TTY / piped stdin: read chunks cleanly line-by-line, buffering any remaining lines.
  let buffer = "";
  let ended = false;
  let streamError: Error | null = null;
  const queuedLines: string[] = [];
  const waiters: Array<{ resolve: (line: string) => void; reject: (err: Error) => void }> = [];

  const flushLines = () => {
    while (true) {
      const nlIdx = buffer.indexOf("\n");
      if (nlIdx < 0) break;
      const line = buffer.slice(0, nlIdx).replace(/\r$/, "");
      buffer = buffer.slice(nlIdx + 1);
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(line.trim());
      else queuedLines.push(line.trim());
    }
    if (ended) {
      if (buffer.length > 0) {
        const tail = buffer.replace(/\r$/, "").trim();
        buffer = "";
        const waiter = waiters.shift();
        if (waiter) waiter.resolve(tail);
        else queuedLines.push(tail);
      }
      while (waiters.length > 0) {
        waiters.shift()!.resolve("");
      }
    }
  };

  const onData = (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    flushLines();
  };
  const onEnd = () => {
    ended = true;
    flushLines();
  };
  const onError = (err: Error) => {
    streamError = err;
    while (waiters.length > 0) {
      waiters.shift()!.reject(err);
    }
  };

  stream.on("data", onData);
  stream.on("end", onEnd);
  stream.on("error", onError);
  if (typeof stream.resume === "function") {
    stream.resume();
  }

  return {
    async readSecret(_promptText: string): Promise<string> {
      if (queuedLines.length > 0) {
        return queuedLines.shift()!;
      }
      if (streamError) throw streamError;
      if (ended) return "";
      return await new Promise<string>((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
    },
    close() {
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
    },
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runAuthSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr" | "stdin">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> auth status [--json]",
        "  penguin world --server <url> auth start <platform> [--json]",
        "  penguin world --server <url> auth login <qq|wechat> --qr [--session <id>] [--no-wait] [--timeout-sec <n>] [--json]",
        "  penguin world --server <url> auth onetime <platform> [--json]",
        "  penguin world --server <url> auth set <platform> [--prompt] [--bot-id <id>] [--label <name>] [--agent <id>]",
        "                               [--app-id <id>] [--app-secret <sec>] [--token <tok>] [--bot-token <tok>]",
        "                               [--installation-id <id>] [--private-key-path <path>] [--repos <a/b,c/d>]",
        "                               [--granularity per_channel|per_account] [--group-join-policy discover_only|auto_session] [--json]",
        "  penguin world --server <url> auth owners [--json]",
        "  penguin world --server <url> auth claim-owner <platform> <botId> <senderId> [--label <name>] [--no-bind] [--json]",
        "",
        "安全说明：推荐优先使用 `auth set <platform> --prompt` 通过隐蔽标准输入录入密钥，避免密钥留在命令历史中；严禁向终端 stdout/stderr 回显任何明文 Token / AppSecret / 私钥。",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "status") {
    const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> auth status [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const res = await requestWorldApi<
      | {
          accounts?: WorldAuthAccountSummary[];
          pendingOwners?: WorldPendingOwnerClaim[];
          pendingOwnerClaims?: WorldPendingOwnerClaim[];
          securityNotice?: string;
        }
      | WorldAuthAccountSummary[]
    >(config, "GET", "/api/world/auth/status");
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const accounts = Array.isArray(res.data) ? res.data : (res.data.accounts ?? []);
    const pendingOwnerClaims = Array.isArray(res.data)
      ? []
      : (res.data.pendingOwners ?? res.data.pendingOwnerClaims ?? []);
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const lines = [`World 接入状态（共 ${accounts.length} 个账号）：`];
      if (accounts.length === 0) {
        lines.push("  （尚未接入任何机器人，请运行 `penguin world --server <url> auth start <platform>` 获取引导）");
      } else {
        for (const a of accounts) {
          const online = a.connected ? "✅ 在线" : a.enabled ? "⏳ 未连接" : "⏸ 已停用";
          const creds = a.hasCredentials ? "凭据已配置" : "缺少凭据";
          const gran = a.sessionGranularity === "per_account" ? "整号单会话(per_account)" : "分群独立(per_channel)";
          const idPart = a.identityLabel ? ` · ${a.identityLabel}` : "";
          lines.push(
            `  - [${a.platformLabel || a.platform}] ${a.botLabel} (${a.botId})${idPart} | ${online} | ${creds} | 可信主人 ${a.controllerCount} 位 | ${gran}`,
          );
        }
      }
      if (pendingOwnerClaims.length > 0) {
        lines.push("");
        lines.push(`待首消息认主：${pendingOwnerClaims.length} 条（运行 \`auth owners\` 查看并认领）`);
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "start") {
    const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> auth start <platform> [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const platform = parsed.positionals[0]?.trim().toLowerCase();
    if (!platform || !VALID_PLATFORMS.has(platform)) {
      io.stderr.write("auth start 缺少有效平台参数：请指定 qq、feishu、telegram、discord、wechat 或 github。\n");
      return 1;
    }
    const res = await requestWorldApi<
      WorldAuthChallenge | { challenge: WorldAuthChallenge; oneTimeUrl?: string }
    >(
      config,
      "POST",
      "/api/world/auth/start",
      { platform },
    );
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const challenge =
      "challenge" in res.data && res.data.challenge
        ? res.data.challenge
        : (res.data as WorldAuthChallenge);
    const oneTimeUrl =
      challenge.oneTimeUrl ??
      ("oneTimeUrl" in res.data && typeof res.data.oneTimeUrl === "string"
        ? res.data.oneTimeUrl
        : undefined);
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const lines = [
        `接入引导 — ${challenge.title} (${challenge.platformLabel || challenge.platform})`,
        `说明：${challenge.summary}`,
      ];
      if (challenge.steps && challenge.steps.length > 0) {
        lines.push("步骤：");
        challenge.steps.forEach((step, idx) => {
          lines.push(`  ${idx + 1}. ${step}`);
        });
      }
      if (oneTimeUrl) {
        lines.push(`一次性安全录入链接：${oneTimeUrl}（5 分钟有效，密钥直写保险库不进聊天记录）`);
      }
      if (challenge.cliCommand) {
        lines.push(`终端命令：${challenge.cliCommand}`);
      }
      if (challenge.qrSupported && challenge.qrEndpoint) {
        lines.push(`扫码端点：${challenge.qrEndpoint}`);
      }
      if (challenge.webUrl) {
        lines.push(`本机安全页面：${challenge.webUrl}`);
      }
      if (challenge.securityNotice) {
        lines.push(`安全提醒：${challenge.securityNotice}`);
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "login") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["session", "timeout-sec"],
      booleanFlags: ["qr", "wait", "json"],
      negatableBooleans: ["wait"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> auth login <qq|wechat> --qr [--session <id>] [--no-wait] [--timeout-sec <n>] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const platform = parsed.positionals[0]?.trim().toLowerCase();
    if (platform !== "qq" && platform !== "wechat") {
      io.stderr.write(
        "auth login --qr 仅支持 qq 或 wechat 扫码登录；其他平台请使用 `auth set <platform> --prompt`。\n",
      );
      return 1;
    }
    let timeoutSec = 120;
    if (parsed.strings["timeout-sec"] !== undefined) {
      const n = Number(parsed.strings["timeout-sec"]);
      if (!Number.isFinite(n) || n <= 0) {
        io.stderr.write("参数 --timeout-sec 必须为正数。\n");
        return 1;
      }
      timeoutSec = n;
    }

    const startRes = await requestWorldApi<WorldAuthChallenge | { challenge: WorldAuthChallenge }>(
      config,
      "POST",
      "/api/world/auth/start",
      { platform },
    );
    if (!startRes.ok) {
      io.stderr.write(`${startRes.message}\n`);
      return 1;
    }
    const challenge =
      "challenge" in startRes.data && startRes.data.challenge
        ? startRes.data.challenge
        : (startRes.data as WorldAuthChallenge);

    let scanEndpoint = challenge.qrEndpoint || `/api/sessions/:sessionId/messaging/${platform}/scan`;
    if (scanEndpoint.startsWith("http://") || scanEndpoint.startsWith("https://")) {
      try {
        scanEndpoint = new URL(scanEndpoint).pathname;
      } catch {
        // keep as-is
      }
    }
    if (scanEndpoint.includes(":sessionId")) {
      let sessionId = parsed.strings.session?.trim();
      if (!sessionId) {
        const ov = await requestWorldApi<WorldOverviewResponse>(config, "GET", "/api/world/overview");
        if (ov.ok) {
          sessionId = ov.data.bindings?.[0]?.sessionId;
        }
      }
      sessionId = sessionId || "default";
      scanEndpoint = scanEndpoint.replace(":sessionId", encodeURIComponent(sessionId));
    }

    const scanRes = await requestWorldApi<{
      taskId: string;
      qrUrl?: string;
      qrAscii?: string;
      pollMs?: number;
      status?: string;
      expiresAt?: string;
    }>(config, "POST", scanEndpoint, {});
    if (!scanRes.ok) {
      const hint = challenge.webUrl ? `\n备选：请访问本机安全页面 ${challenge.webUrl} 完成扫码。` : "";
      io.stderr.write(`发起 ${platform} 扫码登录失败：${scanRes.message}${hint}\n`);
      return 1;
    }

    const { taskId, qrUrl, qrAscii, pollMs } = scanRes.data;
    const waitForCompletion = parsed.booleans.wait !== false;

    if (!waitForCompletion) {
      const outPayload = {
        ok: true,
        platform,
        status: scanRes.data.status ?? "pending",
        taskId,
        ...(qrUrl ? { qrUrl } : {}),
        ...(qrAscii ? { qrAscii } : {}),
        ...(pollMs !== undefined ? { pollMs } : {}),
        scanEndpoint,
        ...(challenge.securityNotice ? { securityNotice: challenge.securityNotice } : {}),
      };
      if (parsed.booleans.json) {
        io.stdout.write(`${JSON.stringify(outPayload, null, 2)}\n`);
      } else {
        const lines = [
          `📱 ${challenge.platformLabel || platform} 扫码登录已启动（--no-wait，未阻塞轮询）`,
          `  任务 ID：${taskId}`,
          ...(qrUrl ? [`  二维码链接：${qrUrl}`] : []),
          ...(qrAscii ? ["", qrAscii, ""] : []),
          `  轮询端点：POST ${scanEndpoint}/poll`,
          ...(challenge.securityNotice ? [`  安全提醒：${challenge.securityNotice}`] : []),
        ];
        io.stdout.write(`${lines.join("\n")}\n`);
      }
      return 0;
    }

    if (!parsed.booleans.json) {
      const lines = [
        `📱 ${challenge.platformLabel || platform} 终端扫码登录`,
        `  任务 ID：${taskId}`,
        ...(qrUrl ? [`  请用手机扫描二维码或打开链接：${qrUrl}`] : []),
        ...(qrAscii ? ["", qrAscii, ""] : []),
        "  正在等待手机端扫码确认...",
      ];
      io.stdout.write(`${lines.join("\n")}\n`);
    }

    const deadlineMs = Date.now() + timeoutSec * 1000;
    const intervalMs = Math.max(10, Math.min(typeof pollMs === "number" && Number.isFinite(pollMs) ? pollMs : 1500, 5000));
    let lastStatus = scanRes.data.status ?? "pending";

    while (Date.now() <= deadlineMs) {
      const pollRes = await requestWorldApi<{
        status: string;
        appId?: string;
        botId?: string;
        accountId?: string;
        binding?: Record<string, unknown>;
      }>(config, "POST", `${scanEndpoint}/poll`, { taskId });
      if (!pollRes.ok) {
        io.stderr.write(`轮询扫码状态失败：${pollRes.message}\n`);
        return 1;
      }
      const st = pollRes.data.status;
      if (st === "completed") {
        const accountId = pollRes.data.appId ?? pollRes.data.botId ?? pollRes.data.accountId;
        if (parsed.booleans.json) {
          io.stdout.write(
            `${JSON.stringify(
              {
                ...pollRes.data,
                ok: true,
                platform,
                status: "completed",
                taskId,
                ...(qrUrl ? { qrUrl } : {}),
                ...(accountId ? { accountId } : {}),
              },
              null,
              2,
            )}\n`,
          );
        } else {
          const lines = [
            `✅ ${challenge.platformLabel || platform} 扫码登录成功！${accountId ? `（账号：${accountId}）` : ""}`,
            "  下一步：用手机给机器人发一条私聊消息，然后在本机运行 `auth owners` 与 `auth claim-owner` 完成首消息认主。",
          ];
          io.stdout.write(`${lines.join("\n")}\n`);
        }
        return 0;
      }
      if (st === "expired" || st === "failed" || st === "cancelled") {
        if (parsed.booleans.json) {
          io.stdout.write(
            `${JSON.stringify({ ok: false, platform, status: st, taskId }, null, 2)}\n`,
          );
        }
        io.stderr.write(`扫码登录未完成（状态：${st}），请重新运行 auth login ${platform} --qr。\n`);
        return 1;
      }
      if (st !== lastStatus && !parsed.booleans.json) {
        io.stdout.write(`  当前扫码状态：${st}\n`);
        lastStatus = st;
      }
      if (Date.now() + intervalMs > deadlineMs) break;
      await sleepMs(intervalMs);
    }

    io.stderr.write(`扫码登录等待超时（>${timeoutSec}s），请重新运行 auth login ${platform} --qr。\n`);
    return 1;
  }

  if (sub === "onetime") {
    const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> auth onetime <platform> [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const platform = parsed.positionals[0]?.trim().toLowerCase();
    if (!platform || !VALID_PLATFORMS.has(platform)) {
      io.stderr.write("auth onetime 缺少有效平台参数：请指定 qq、feishu、telegram、discord、wechat 或 github。\n");
      return 1;
    }
    const res = await requestWorldApi<WorldOneTimeAuthSubmit | { submit: WorldOneTimeAuthSubmit }>(
      config,
      "POST",
      "/api/world/auth/onetime",
      { platform },
    );
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const submit =
      "submit" in res.data && res.data.submit ? res.data.submit : (res.data as WorldOneTimeAuthSubmit);
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const lines = [
        `🔐 已生成 5 分钟单次有效本机安全提交链接（${submit.platformLabel || submit.platform}）`,
        `  链接：${submit.url}`,
        `  过期时间：${submit.expiresAt}`,
        `  安全提醒：${submit.securityNotice || "该链接仅限本机浏览器单次提交凭据，5 分钟后自动作废；严禁在聊天框发送明文密钥。"}`,
      ];
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "set") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: [
        "bot-id",
        "label",
        "agent",
        "app-id",
        "app-secret",
        "token",
        "bot-token",
        "installation-id",
        "private-key-path",
        "repos",
        "granularity",
        "group-join-policy",
      ],
      booleanFlags: ["prompt", "json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> auth set <platform> [--prompt] [--bot-id <id>] [--label <name>] [--agent <id>] [--app-id <id>] [--app-secret <sec>] [--token <tok>] [--bot-token <tok>] [--installation-id <id>] [--private-key-path <path>] [--repos <a/b,c/d>] [--granularity per_channel|per_account] [--group-join-policy discover_only|auto_session] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const platform = parsed.positionals[0]?.trim().toLowerCase();
    if (!platform || !VALID_PLATFORMS.has(platform)) {
      io.stderr.write("auth set 缺少有效平台参数：请指定 qq、feishu、telegram、discord、wechat 或 github。\n");
      return 1;
    }
    const granularity = parsed.strings.granularity?.trim();
    if (granularity !== undefined && !VALID_GRANULARITIES.has(granularity)) {
      io.stderr.write("参数 --granularity 必须为 per_channel 或 per_account。\n");
      return 1;
    }
    const groupJoinPolicy = parsed.strings["group-join-policy"]?.trim();
    if (groupJoinPolicy !== undefined && !VALID_GROUP_JOIN_POLICIES.has(groupJoinPolicy)) {
      io.stderr.write("参数 --group-join-policy 必须为 discover_only 或 auto_session。\n");
      return 1;
    }

    const appId = parsed.strings["app-id"]?.trim();
    let appSecret = parsed.strings["app-secret"]?.trim();
    let botTok = parsed.strings["bot-token"]?.trim();
    let rawTok = parsed.strings.token?.trim();
    const installationId = parsed.strings["installation-id"]?.trim();
    let privateKeyPath = parsed.strings["private-key-path"]?.trim();
    let privateKeyPem: string | undefined;
    const repos = parsed.strings.repos
      ? parsed.strings.repos
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : undefined;

    if (parsed.booleans.prompt) {
      const reader = createStdinSecretReader(io);
      try {
        if (platform === "telegram" || platform === "discord") {
          if (!botTok && !rawTok) {
            const val = await reader.readSecret(`请输入 ${platform} Bot Token（隐蔽输入，不回显）：`);
            if (!val) {
              io.stderr.write("未从标准输入读取到有效 Bot Token，已取消保存。\n");
              return 1;
            }
            botTok = val;
          }
        } else if (platform === "qq" || platform === "feishu") {
          if (!appSecret) {
            const val = await reader.readSecret(`请输入 ${platform} App Secret（隐蔽输入，不回显）：`);
            if (!val) {
              io.stderr.write("未从标准输入读取到有效 App Secret，已取消保存。\n");
              return 1;
            }
            appSecret = val;
          }
        } else if (platform === "wechat") {
          if (!rawTok && !botTok) {
            const val = await reader.readSecret("请输入微信 Token（隐蔽输入，不回显）：");
            if (!val) {
              io.stderr.write("未从标准输入读取到有效微信 Token，已取消保存。\n");
              return 1;
            }
            rawTok = val;
          }
        } else if (platform === "github") {
          if (!privateKeyPath) {
            const val = await reader.readSecret("请输入 GitHub App .pem 私钥路径或内容（隐蔽输入，不回显）：");
            if (!val) {
              io.stderr.write("未从标准输入读取到有效私钥信息，已取消保存。\n");
              return 1;
            }
            if (val.startsWith("-----BEGIN")) privateKeyPem = val;
            else privateKeyPath = val;
          }
        }
      } catch (err) {
        io.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      } finally {
        reader.close();
      }
    }

    const rawSecretsToRedact = [appSecret, botTok, rawTok, privateKeyPem].filter(
      (v): v is string => typeof v === "string" && v.length > 0,
    );

    const credentials: Record<string, unknown> = {
      ...(appId ? { appId } : {}),
      ...(appSecret ? { appSecret } : {}),
      ...(rawTok ? { token: rawTok } : {}),
      ...(botTok ? { botToken: botTok } : {}),
      ...(installationId ? { installationId } : {}),
      ...(privateKeyPath ? { privateKeyPath } : {}),
      ...(privateKeyPem ? { privateKeyPem } : {}),
      ...(repos && repos.length > 0 ? { repos } : {}),
    };

    const payload: Record<string, unknown> = {
      platform,
      agentId: parsed.strings.agent?.trim() || "default",
      ...(parsed.strings["bot-id"]?.trim() ? { botId: parsed.strings["bot-id"].trim() } : {}),
      ...(parsed.strings.label?.trim() ? { botLabel: parsed.strings.label.trim() } : {}),
      ...(granularity ? { sessionGranularity: granularity } : {}),
      ...(groupJoinPolicy ? { groupJoinPolicy } : {}),
      ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
      runDiagnostic: true,
    };

    const res = await requestWorldApi<{
      account: WorldAccountRecord & { sessionGranularity?: string; groupJoinPolicy?: string };
      hasCredentials?: boolean;
      diagnostic?: {
        ok?: boolean;
        statusLabel?: string;
        summary?: string;
        fixHint?: string;
      };
    }>(config, "POST", "/api/world/accounts", payload, rawSecretsToRedact);
    if (!res.ok) {
      io.stderr.write(`${redactSecret(res.message, config.token, config.cookie, rawSecretsToRedact)}\n`);
      return 1;
    }

    if (parsed.booleans.json) {
      const safeJson = redactSecret(
        JSON.stringify(res.data, null, 2),
        config.token,
        config.cookie,
        rawSecretsToRedact,
      );
      io.stdout.write(`${safeJson}\n`);
    } else {
      const acc = res.data.account;
      const lines = [
        `✅ 已保存 ${acc.platform} 机器人账号：${acc.botLabel} (${acc.botId})`,
        `  账号标识：${acc.name} | 凭据状态：${res.data.hasCredentials ? "已安全写入（不回显明文）" : "未提供凭据"}`,
      ];
      if (acc.sessionGranularity) {
        lines.push(`  会话粒度：${acc.sessionGranularity}`);
      }
      if (acc.groupJoinPolicy || groupJoinPolicy) {
        lines.push(`  进群默认策略：${acc.groupJoinPolicy ?? groupJoinPolicy}`);
      }
      if (res.data.diagnostic) {
        lines.push(
          `  探活诊断：${res.data.diagnostic.statusLabel ?? (res.data.diagnostic.ok ? "正常" : "异常")} — ${res.data.diagnostic.summary ?? ""}`,
        );
        if (res.data.diagnostic.fixHint) {
          lines.push(`  修复建议：${res.data.diagnostic.fixHint}`);
        }
      }
      const safeOut = redactSecret(
        `${lines.join("\n")}\n`,
        config.token,
        config.cookie,
        rawSecretsToRedact,
      );
      io.stdout.write(safeOut);
    }
    return 0;
  }

  if (sub === "owners" || sub === "pending-owners") {
    const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> auth owners [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const res = await requestWorldApi<
      { pendingOwners?: WorldPendingOwnerClaim[]; claims?: WorldPendingOwnerClaim[] } | WorldPendingOwnerClaim[]
    >(config, "GET", "/api/world/auth/pending-owners");
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const list = Array.isArray(res.data)
      ? res.data
      : (res.data.pendingOwners ?? res.data.claims ?? []);
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify({ pendingOwners: list, count: list.length }, null, 2)}\n`);
    } else if (list.length === 0) {
      io.stdout.write("当前没有等待首消息认主的发送者。\n");
    } else {
      const lines = [`待首消息认主列表（${list.length}）：`];
      for (const item of list) {
        const who = item.senderLabel ? `${item.senderLabel} (${item.senderId})` : item.senderId;
        const preview = item.firstMessagePreview ? ` · 首条消息：「${item.firstMessagePreview}」` : "";
        lines.push(
          `  - [${item.platformLabel || item.platform}/${item.botId}] ${who} · 来自「${item.chatLabel}」(${item.messageCount}条)${preview}`,
        );
        lines.push(
          `    认领命令：penguin world --server ${formatSafeBaseUrl(config.baseUrl)} auth claim-owner ${item.platform} ${item.botId} ${item.senderId}`,
        );
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "claim-owner") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["label"],
      booleanFlags: ["bind", "json"],
      negatableBooleans: ["bind"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> auth claim-owner <platform> <botId> <senderId> [--label <name>] [--no-bind] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const platform = parsed.positionals[0]?.trim().toLowerCase();
    const botId = parsed.positionals[1]?.trim();
    const senderId = parsed.positionals[2]?.trim();
    if (!platform || !VALID_PLATFORMS.has(platform) || !botId || !senderId) {
      io.stderr.write("auth claim-owner 缺少必填参数：<platform> <botId> <senderId>。\n");
      return 1;
    }
    const bindPrivateChat = parsed.booleans.bind !== false;
    const res = await requestWorldApi<{
      ok?: boolean;
      accountName?: string;
      summary?: string;
      binding?: WorldBindingRecord | null;
      reason?: string;
    }>(config, "POST", "/api/world/auth/claim-owner", {
      platform,
      botId,
      senderId,
      ...(parsed.strings.label?.trim() ? { label: parsed.strings.label.trim() } : {}),
      bindPrivateChat,
    });
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const labelText = parsed.strings.label?.trim() || senderId;
      const lines = [
        `✅ 已完成首消息认主：${labelText} (${senderId}) -> ${platform}/${botId}`,
        ...(res.data.summary ? [`  说明：${res.data.summary}`] : []),
        ...(res.data.binding ? [`  私聊已绑定：${res.data.binding.scopeKey} -> 会话 ${res.data.binding.sessionId}`] : []),
      ];
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  io.stderr.write(`未知的 auth 子命令：${sub}（支持 status、start、login、onetime、set、owners、claim-owner）。\n`);
  return 1;
}

async function runFilterSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> filter ls [--json]",
        "  penguin world --server <url> filter set <name> --scope <scopeKey|*> --type debounce|command",
        "                               [--window-ms <n>] [--max-wait-ms <n>]",
        "                               [--command <cmd>] [--args '<json>'] [--timeout-ms <n>]",
        "                               [--disabled] [--json]",
        "  penguin world --server <url> filter rm <name> [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "ls" || sub === "list") {
    const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> filter ls [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const res = await requestWorldApi<
      { filters?: WorldInboundFilterRule[]; count?: number } | WorldInboundFilterRule[]
    >(config, "GET", "/api/world/filters");
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const filters = Array.isArray(res.data) ? res.data : (res.data.filters ?? []);
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify({ filters, count: filters.length }, null, 2)}\n`);
    } else if (filters.length === 0) {
      io.stdout.write("暂无持久化入站前置过滤器。\n");
    } else {
      const lines = [`持久化入站前置过滤器（${filters.length}）：`];
      for (const f of filters) {
        const st = f.enabled ? "已启用" : "已禁用";
        lines.push(`- ${f.name} [${f.kind} · ${st}] scope=${f.scopeKey}`);
        lines.push(`  配置：${JSON.stringify(f.config ?? {})}`);
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "set") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: [
        "name",
        "scope",
        "type",
        "window-ms",
        "max-wait-ms",
        "command",
        "args",
        "timeout-ms",
      ],
      booleanFlags: ["disabled", "enabled", "json"],
      negatableBooleans: ["enabled"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> filter set <name> --scope <scopeKey|*> --type debounce|command [--window-ms <n>] [--max-wait-ms <n>] [--command <cmd>] [--args '<json>'] [--timeout-ms <n>] [--disabled] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
    if (!name) {
      io.stderr.write("filter set 缺少必填参数 <name>。\n");
      return 1;
    }
    const kind = parsed.strings.type?.trim().toLowerCase();
    if (!kind || !VALID_FILTER_KINDS.has(kind)) {
      io.stderr.write("filter set 缺少或无效的参数 --type（必须为 debounce 或 command）。\n");
      return 1;
    }
    const scopeKey = parsed.strings.scope?.trim() || "*";
    const enabled =
      parsed.booleans.disabled === true
        ? false
        : parsed.booleans.enabled !== undefined
          ? parsed.booleans.enabled
          : true;

    const filterConfig: Record<string, unknown> = {};
    if (kind === "debounce") {
      if (parsed.strings["window-ms"] !== undefined) {
        const n = Number(parsed.strings["window-ms"]);
        if (!Number.isFinite(n) || n <= 0) {
          io.stderr.write("参数 --window-ms 必须为正整数（毫秒）。\n");
          return 1;
        }
        filterConfig.windowMs = Math.floor(n);
      }
      if (parsed.strings["max-wait-ms"] !== undefined) {
        const n = Number(parsed.strings["max-wait-ms"]);
        if (!Number.isFinite(n) || n <= 0) {
          io.stderr.write("参数 --max-wait-ms 必须为正整数（毫秒）。\n");
          return 1;
        }
        filterConfig.maxWaitMs = Math.floor(n);
      }
    } else {
      const command = parsed.strings.command?.trim();
      if (!command) {
        io.stderr.write("command 类型过滤器缺少必填参数 --command <cmd>。\n");
        return 1;
      }
      filterConfig.command = command;
      if (parsed.strings.args !== undefined) {
        try {
          const parsedArgs = JSON.parse(parsed.strings.args) as unknown;
          if (!Array.isArray(parsedArgs) || parsedArgs.some((item) => typeof item !== "string")) {
            io.stderr.write('参数 --args 必须是 JSON 字符串数组，例如：--args \'["script.mjs","--strict"]\'\n');
            return 1;
          }
          filterConfig.args = parsedArgs;
        } catch (err) {
          io.stderr.write(
            `参数 --args JSON 解析失败：${err instanceof Error ? err.message : String(err)}\n`,
          );
          return 1;
        }
      }
      if (parsed.strings["timeout-ms"] !== undefined) {
        const n = Number(parsed.strings["timeout-ms"]);
        if (!Number.isFinite(n) || n <= 0) {
          io.stderr.write("参数 --timeout-ms 必须为正整数（毫秒）。\n");
          return 1;
        }
        filterConfig.timeoutMs = Math.floor(n);
      }
    }

    const res = await requestWorldApi<{ filter?: WorldInboundFilterRule } & Partial<WorldInboundFilterRule>>(
      config,
      "POST",
      "/api/world/filters",
      {
        name,
        scopeKey,
        kind,
        config: filterConfig,
        enabled,
      },
    );
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const saved = res.data.filter ?? (res.data as WorldInboundFilterRule);
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      io.stdout.write(
        `✅ 已保存入站前置过滤器：${saved.name ?? name} [${saved.kind ?? kind} · ${(saved.enabled ?? enabled) ? "已启用" : "已禁用"}] scope=${saved.scopeKey ?? scopeKey}\n`,
      );
    }
    return 0;
  }

  if (sub === "rm" || sub === "remove" || sub === "delete") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["name"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> filter rm <name> [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
    if (!name) {
      io.stderr.write("filter rm 缺少必填参数 <name>。\n");
      return 1;
    }
    const res = await requestWorldApi<{ ok?: boolean; deleted?: boolean; removed?: boolean; name?: string }>(
      config,
      "DELETE",
      `/api/world/filters/${encodeURIComponent(name)}`,
    );
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const wasRemoved = res.data.deleted ?? res.data.removed ?? true;
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      io.stdout.write(
        !wasRemoved
          ? `提示：未找到过滤器 ${name}。\n`
          : `✅ 已删除入站前置过滤器：${res.data.name ?? name}\n`,
      );
    }
    return 0;
  }

  io.stderr.write(`未知的 filter 子命令：${sub}（支持 ls、set、rm）。\n`);
  return 1;
}

function buildLocalFallbackGuide(topic?: string): WorldGuideResponse {
  const all: WorldRecipeCard[] = [
    {
      id: "onboarding",
      topic: "onboarding",
      title: "Day 0 零 WebUI 接入与首消息认主",
      summary: "通过 auth status / start / set / owners / claim-owner 完成四类平台接入与首消息认主，严禁明文密钥进聊天。",
      whenToUse: "首次接入外部 IM 或 GitHub App 时使用。",
      atomicSteps: [
        "1. 运行 `auth status` 与 `auth start <platform>` 查看接入步骤。",
        "2. 通过本机终端 `auth set <platform> ...` 安全保存凭据并探活（零回显密钥）。",
        "3. 发首条私聊消息后在本机运行 `auth owners` 与 `auth claim-owner` 认主。",
      ],
      cliExamples: [
        "penguin world --server <url> auth status",
        "penguin world --server <url> auth start telegram",
        "penguin world --server <url> auth owners",
      ],
    },
    {
      id: "multi_group",
      topic: "multi_group",
      title: "4 类高频多群协同配方",
      summary: "平行隔离 per_channel、监听采集+单向播报、审批式跨群共享、私聊指挥台遥控多群。",
      whenToUse: "管理多个项目群/客户群或跨群汇总播报时使用。",
      atomicSteps: [
        "1. 平行隔离：每群独立 `binding set`。",
        "2. 采集播报：源群 `on=off --retain-history` + `history --since-seq` + `cursor set` → 目标群 `call send`。",
        "3. 跨群共享：走 `cross_group_share` 本机审批；私聊指挥台：授予 `controllers grant`。",
      ],
      cliExamples: [
        "penguin world --server <url> history <scopeKey> --since-seq 0",
        "penguin world --server <url> call send <targetScope> --text '汇总...'",
      ],
    },
    {
      id: "group_timing",
      topic: "group_timing",
      title: "群聊自定义有状态回复时机（4 大参考用例）",
      summary: "基于 on=off/mention/all + seq/cursor + InboundFilter(drop/defer/dispatch) + NO_REPLY + call reply --to 自由拼装。",
      whenToUse: "实现 3 分钟无人答再出手、连发合批、旁听沉默、VIP 发图才回复等自定义触发策略时使用。",
      atomicSteps: [
        "1. 3 分钟无人答再出手：`on=off + retainHistory` + `history --since-seq` + `call reply --to <eventId>` + `cursor set`。",
        "2. 连发合批：前置 `InboundFilter` 挂 `debounce` 返回 `defer(ms)`。",
        "3. 闲聊沉默：`on=all + back=off` 或输出 `NO_REPLY` + 显式 `call reply --to`。",
        "4. VIP 发图才回：前置 `InboundFilter` 检查 senderId + attachments 返回 `dispatch/drop`。",
      ],
      cliExamples: [
        "penguin world --server <url> call reply <scopeKey> --to <eventId> --text '补充回答'",
        "penguin world --server <url> cursor set watcher <scopeKey> --seq 15",
      ],
    },
    {
      id: "router_worker",
      topic: "router_worker",
      title: "Router-Worker 并发研发与直通闭环（DSH Super-Agent / Magpie 范式）",
      summary: "per_account 轻量 Router 分诊 + 独立 Worker Session + handover 精确直通 PR + 审批合并 + release 回落。",
      whenToUse: "多任务并发维护 GitHub PR/Issue 或 IM 指挥仓库研发时使用。",
      atomicSteps: [
        "1. 账号设为 `per_account` 绑定轻量 Router Session。",
        "2. 派发隔离 Worker Session 后执行 `handover <prScope> --session <workerSessionId>` 精确直通。",
        "3. 合并 PR 走 `github_pr_merge` 审批，完成后执行 `handover <prScope> --release` 回落 Router。",
      ],
      cliExamples: [
        "penguin world --server <url> handover github/12345/repo/owner/repo/pr/43 --session sess_w43",
        "penguin world --server <url> handover github/12345/repo/owner/repo/pr/43 --release",
      ],
    },
    {
      id: "cli_atoms",
      topic: "cli_atoms",
      title: "长尾开放需求原子 CLI 自由拼装指南",
      summary: "① binding + origin 回复 / ② call send & call reply & call <action> / ③ ls & history & cursor + auth/handover/approvals。",
      whenToUse: "编写自动化脚本或组合长尾定制工作流时使用。",
      atomicSteps: [
        "1. 所有原子子命令支持 `--json` 稳定输出。",
        "2. 配合 `explain` 无副作用预演规则与能力矩阵。",
      ],
      cliExamples: [
        "penguin world --server <url> status --json",
        "penguin world --server <url> binding ls --json",
      ],
    },
  ];
  const norm = topic?.trim().toLowerCase() ?? "";
  const filtered = norm
    ? all.filter(
        (r) =>
          r.topic === norm ||
          r.title.toLowerCase().includes(norm) ||
          r.summary.toLowerCase().includes(norm),
      )
    : all;
  return {
    ...(topic ? { topic } : {}),
    overview: "Penguin × World 协作配方总览（本地兜底摘要；完整建模见 docs/world-product-modeling.md）。",
    modelingDocPath: "docs/world-product-modeling.md",
    recipes: filtered.length > 0 ? filtered : all,
  };
}

function formatGuideResponse(guide: WorldGuideResponse): string {
  const lines: string[] = [
    `Penguin × World 协作配方指南${guide.topic ? `（主题：${guide.topic}）` : ""}`,
    `总览：${guide.overview}`,
    `建模文档：${guide.modelingDocPath}`,
    "",
  ];
  for (const r of guide.recipes) {
    lines.push(`=== [${r.topic}] ${r.title} ===`);
    lines.push(`摘要：${r.summary}`);
    lines.push(`适用场景：${r.whenToUse}`);
    if (r.atomicSteps.length > 0) {
      lines.push("原子拼装步骤：");
      for (const step of r.atomicSteps) {
        lines.push(`  - ${step}`);
      }
    }
    if (r.cliExamples.length > 0) {
      lines.push("CLI 示例：");
      for (const ex of r.cliExamples) {
        lines.push(`  $ ${ex}`);
      }
    }
    if (r.safetyNotes && r.safetyNotes.length > 0) {
      lines.push("安全边界：");
      for (const note of r.safetyNotes) {
        lines.push(`  ! ${note}`);
      }
    }
    lines.push("");
  }
  return `${lines.join("\n")}`;
}

async function runGuideSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, { booleanFlags: ["json"] });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> guide [onboarding|multi_group|group_timing|router_worker|cli_atoms|<关键词>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const topic = parsed.positionals[0]?.trim();
  const qs = topic ? `?topic=${encodeURIComponent(topic)}` : "";
  const res = await requestWorldApi<WorldGuideResponse>(config, "GET", `/api/world/guide${qs}`);
  const guide: WorldGuideResponse = res.ok ? res.data : buildLocalFallbackGuide(topic);
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(guide, null, 2)}\n`);
  } else {
    io.stdout.write(formatGuideResponse(guide));
  }
  return 0;
}

interface HandoverLimitInfo {
  code?: string;
  reason?: string;
  summary?: string;
  activeWorkerCount?: number;
  maxConcurrentWorkers?: number;
  activeWorkers?: WorldWorkerRunRecord[];
}

function extractHandoverLimitInfo(data: unknown): HandoverLimitInfo | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const obj = data as Record<string, unknown>;
  const errObj =
    obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)
      ? (obj.error as Record<string, unknown>)
      : undefined;
  const code =
    typeof obj.code === "string"
      ? obj.code
      : typeof errObj?.code === "string"
        ? errObj.code
        : undefined;
  const reason =
    typeof obj.reason === "string"
      ? obj.reason
      : typeof errObj?.message === "string"
        ? errObj.message
        : typeof obj.message === "string"
          ? obj.message
          : undefined;
  const summary = typeof obj.summary === "string" ? obj.summary : undefined;
  const activeWorkerCount =
    typeof obj.activeWorkerCount === "number" ? obj.activeWorkerCount : undefined;
  const maxConcurrentWorkers =
    typeof obj.maxConcurrentWorkers === "number" ? obj.maxConcurrentWorkers : undefined;
  const activeWorkers = Array.isArray(obj.activeWorkers)
    ? (obj.activeWorkers as WorldWorkerRunRecord[])
    : undefined;
  if (
    code !== "worker_concurrency_limit" &&
    activeWorkerCount === undefined &&
    maxConcurrentWorkers === undefined &&
    activeWorkers === undefined
  ) {
    return null;
  }
  return {
    ...(code ? { code } : {}),
    ...(reason ? { reason } : {}),
    ...(summary ? { summary } : {}),
    ...(activeWorkerCount !== undefined ? { activeWorkerCount } : {}),
    ...(maxConcurrentWorkers !== undefined ? { maxConcurrentWorkers } : {}),
    ...(activeWorkers ? { activeWorkers } : {}),
  };
}

function formatWorkerConcurrencyLimit(info: HandoverLimitInfo): string {
  const active =
    info.activeWorkerCount ??
    (Array.isArray(info.activeWorkers) ? info.activeWorkers.length : undefined);
  const max = info.maxConcurrentWorkers;
  const capText =
    active !== undefined && max !== undefined
      ? `（活跃 Worker：${active} / ${max}）`
      : max !== undefined
        ? `（上限：${max}）`
        : "";
  const lines = [`⚠️ 已达到全局并发 Worker 上限（worker_concurrency_limit）${capText}`];
  const detail = info.summary || info.reason;
  if (detail) {
    lines.push(`  原因：${detail}`);
  }
  const list = info.activeWorkers ?? [];
  if (list.length > 0) {
    lines.push(`  当前活跃 Worker（${list.length}）：`);
    for (const w of list) {
      const branchPart = w.branch ? ` | 分支: ${w.branch}` : "";
      const wtPart = w.worktreePath ? ` | worktree: ${w.worktreePath}` : "";
      lines.push(`    - [${w.status}] ${w.sessionId} -> ${w.scopeKey}${branchPart}${wtPart}`);
    }
  }
  lines.push("  建议：等待现有 Worker 完成，或执行 `handover <scopeKey> --release` 释放名额后再派工。");
  return `${lines.join("\n")}\n`;
}

async function runHandoverSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["scope", "session", "title", "prompt", "repo", "branch", "notify", "on", "back"],
    booleanFlags: ["release", "retain-history", "cleanup-worktree", "force-new", "json"],
    negatableBooleans: ["retain-history", "cleanup-worktree"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> handover <scopeKey> [--session <id>] [--title <t>]",
        "                                        [--prompt <task>] [--repo <path>] [--branch <name>]",
        "                                        [--notify <scopeKey>] [--on off|mention|all] [--back off|reply|send]",
        "                                        [--retain-history] [--force-new] [--cleanup-worktree] [--release] [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
  if (!scopeKey) {
    io.stderr.write("handover 缺少必填参数 <scopeKey>。\n");
    return 1;
  }
  const isRelease = parsed.booleans.release === true;
  const rawOn = parsed.strings.on?.trim().toLowerCase();
  if (rawOn !== undefined && !VALID_ON_MODES.has(rawOn)) {
    io.stderr.write("参数 --on 必须为 off、mention 或 all。\n");
    return 1;
  }
  const rawBack = parsed.strings.back?.trim().toLowerCase();
  if (rawBack !== undefined && !VALID_BACK_MODES.has(rawBack)) {
    io.stderr.write("参数 --back 必须为 off、reply 或 send。\n");
    return 1;
  }

  const payload: Record<string, unknown> = {
    action: isRelease ? "release" : "handover",
    release: isRelease,
    scopeKey,
    ...(parsed.strings.session?.trim() ? { sessionId: parsed.strings.session.trim() } : {}),
    ...(parsed.strings.title?.trim() ? { title: parsed.strings.title.trim() } : {}),
    ...(parsed.strings.prompt?.trim() ? { prompt: parsed.strings.prompt.trim() } : {}),
    ...(parsed.strings.repo?.trim() ? { repoPath: parsed.strings.repo.trim() } : {}),
    ...(parsed.strings.branch?.trim() ? { branch: parsed.strings.branch.trim() } : {}),
    ...(parsed.strings.notify?.trim() ? { notifyScopeKey: parsed.strings.notify.trim() } : {}),
    ...(parsed.booleans["cleanup-worktree"] !== undefined
      ? { cleanupWorktree: parsed.booleans["cleanup-worktree"] }
      : {}),
    ...(parsed.booleans["force-new"] ? { forceNew: true } : {}),
    ...(rawOn ? { on: rawOn } : {}),
    ...(rawBack ? { back: rawBack } : {}),
    ...(parsed.booleans["retain-history"] !== undefined
      ? { retainHistory: parsed.booleans["retain-history"] }
      : {}),
  };

  const res = await requestWorldApi<{
    ok: boolean;
    action?: "handover" | "release";
    scopeKey?: string;
    isPassThrough?: boolean;
    reusedExisting?: boolean;
    activeWorkerCount?: number;
    maxConcurrentWorkers?: number;
    activeWorkers?: WorldWorkerRunRecord[];
    binding?: WorldBindingRecord | null;
    workerRun?: WorldWorkerRunRecord | null;
    removedBindingName?: string;
    fallbackSessionId?: string;
    summary?: string;
    code?: string;
    reason?: string;
  }>(config, "POST", "/api/world/runtime/handover", payload);
  if (!res.ok) {
    const limitInfo = extractHandoverLimitInfo(res.data);
    if (res.status === 429 || limitInfo?.code === "worker_concurrency_limit") {
      if (parsed.booleans.json) {
        io.stdout.write(
          `${JSON.stringify(
            res.data ?? {
              ok: false,
              code: "worker_concurrency_limit",
              reason: res.message,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        io.stderr.write(
          formatWorkerConcurrencyLimit(
            limitInfo ?? { code: "worker_concurrency_limit", reason: res.message },
          ),
        );
      }
      return 1;
    }
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else if (res.data.ok) {
    if (isRelease) {
      const lines = [
        `✅ 已释放精确直通绑定：${res.data.scopeKey ?? scopeKey}`,
        ...(res.data.removedBindingName ? [`  移除规则：${res.data.removedBindingName}`] : []),
        ...(res.data.fallbackSessionId ? [`  回落默认 Router 会话：${res.data.fallbackSessionId}`] : []),
        ...(res.data.summary ? [`  说明：${res.data.summary}`] : []),
      ];
      io.stdout.write(`${lines.join("\n")}\n`);
    } else if (res.data.reusedExisting || res.data.code === "worker_already_running") {
      const b = res.data.binding;
      const w = res.data.workerRun;
      const capLine =
        typeof res.data.activeWorkerCount === "number" &&
        typeof res.data.maxConcurrentWorkers === "number"
          ? `  活跃 Worker：${res.data.activeWorkerCount} / ${res.data.maxConcurrentWorkers}`
          : undefined;
      const lines = [
        `♻️ 目标空间已有运行中的 Worker，已复用现有任务（worker_already_running）：${res.data.scopeKey ?? scopeKey}`,
        ...(w
          ? [`  现有 Worker 会话：${w.sessionId} [${w.status}]`]
          : b
            ? [`  现有挂载规则：${b.name} -> Worker 会话 ${b.sessionId}`]
            : []),
        ...(w?.branch ? [`  工作分支：${w.branch}${w.worktreePath ? ` (${w.worktreePath})` : ""}`] : []),
        ...(capLine ? [capLine] : []),
        ...(res.data.summary ? [`  说明：${res.data.summary}`] : []),
        "  提示：如需强制新开 Worker，请附加 `--force-new`。",
      ];
      io.stdout.write(`${lines.join("\n")}\n`);
    } else {
      const b = res.data.binding;
      const w = res.data.workerRun;
      const capLine =
        typeof res.data.activeWorkerCount === "number" &&
        typeof res.data.maxConcurrentWorkers === "number"
          ? `  活跃 Worker：${res.data.activeWorkerCount} / ${res.data.maxConcurrentWorkers}`
          : undefined;
      const lines = [
        `✅ 已建立精确直通接管（Pass-Through）：${res.data.scopeKey ?? scopeKey}`,
        ...(b ? [`  挂载规则：${b.name} -> Worker 会话 ${b.sessionId}`] : []),
        ...(w?.branch ? [`  工作分支：${w.branch}${w.worktreePath ? ` (${w.worktreePath})` : ""}`] : []),
        ...(w?.notifyScopeKey ? [`  完成通知：${w.notifyScopeKey}`] : []),
        ...(w?.status ? [`  Worker 状态：${w.status}`] : []),
        ...(capLine ? [capLine] : []),
        ...(res.data.summary ? [`  说明：${res.data.summary}`] : []),
      ];
      io.stdout.write(`${lines.join("\n")}\n`);
    }
  } else if (res.data.code === "worker_concurrency_limit") {
    io.stderr.write(
      formatWorkerConcurrencyLimit({
        code: res.data.code,
        reason: res.data.reason,
        summary: res.data.summary,
        activeWorkerCount: res.data.activeWorkerCount,
        maxConcurrentWorkers: res.data.maxConcurrentWorkers,
        activeWorkers: res.data.activeWorkers,
      }),
    );
  } else {
    io.stderr.write(
      `handover 操作未成功（${res.data.code ?? "failed"}）：${res.data.reason ?? "未知错误"}\n`,
    );
  }
  return res.data.ok ? 0 : 1;
}

async function runWorkersSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> workers ls [--scope <scopeKey>] [--status running|completed|failed|awaiting_human] [--json]",
        "  penguin world --server <url> workers status <sessionId> [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "ls" || sub === "list") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["scope", "status"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> workers ls [--scope <scopeKey>] [--status running|completed|failed|awaiting_human] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const status = parsed.strings.status?.trim();
    if (status !== undefined && !VALID_WORKER_STATUSES.has(status)) {
      io.stderr.write("参数 --status 必须为 running、completed、failed 或 awaiting_human。\n");
      return 1;
    }
    const query = new URLSearchParams();
    if (parsed.strings.scope?.trim()) query.set("scopeKey", parsed.strings.scope.trim());
    if (status) query.set("status", status);
    const qs = query.toString() ? `?${query.toString()}` : "";
    const res = await requestWorldApi<
      | {
          workers?: WorldWorkerRunRecord[];
          count?: number;
          activeWorkerCount?: number;
          maxConcurrentWorkers?: number;
        }
      | WorldWorkerRunRecord[]
    >(config, "GET", `/api/world/runtime/workers${qs}`);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const workers = Array.isArray(res.data) ? res.data : (res.data.workers ?? []);
    const activeWorkerCount =
      !Array.isArray(res.data) && typeof res.data.activeWorkerCount === "number"
        ? res.data.activeWorkerCount
        : workers.filter((w) => w.status === "running").length;
    const maxConcurrentWorkers =
      !Array.isArray(res.data) && typeof res.data.maxConcurrentWorkers === "number"
        ? res.data.maxConcurrentWorkers
        : undefined;
    if (parsed.booleans.json) {
      io.stdout.write(
        `${JSON.stringify(
          {
            workers,
            count: workers.length,
            ...(activeWorkerCount !== undefined ? { activeWorkerCount } : {}),
            ...(maxConcurrentWorkers !== undefined ? { maxConcurrentWorkers } : {}),
          },
          null,
          2,
        )}\n`,
      );
    } else if (workers.length === 0) {
      const capSuffix =
        maxConcurrentWorkers !== undefined
          ? `（活跃 Worker：${activeWorkerCount} / ${maxConcurrentWorkers}）`
          : "";
      io.stdout.write(`暂无已派发的 Worker 任务记录${capSuffix}。\n`);
    } else {
      const capPart =
        maxConcurrentWorkers !== undefined
          ? ` | 活跃 Worker：${activeWorkerCount} / ${maxConcurrentWorkers}`
          : ` | 活跃 Worker：${activeWorkerCount}`;
      const lines = [`Worker 任务列表（${workers.length}${capPart}）：`];
      for (const w of workers) {
        const branchPart = w.branch ? ` | 分支: ${w.branch}` : "";
        const wtPart = w.worktreePath ? ` | worktree: ${w.worktreePath}` : "";
        lines.push(`- [${w.status}] ${w.sessionId} -> ${w.scopeKey}${branchPart}${wtPart}`);
        if (w.summary) lines.push(`  摘要：${w.summary}`);
        if (w.prUrl) lines.push(`  PR：${w.prUrl}`);
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "status" || sub === "get" || sub === "show") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["session"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> workers status <sessionId> [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const sessionId = parsed.positionals[0]?.trim() || parsed.strings.session?.trim();
    if (!sessionId) {
      io.stderr.write(`workers ${sub} 缺少必填参数 <sessionId>。\n`);
      return 1;
    }
    const res = await requestWorldApi<
      { worker?: WorldWorkerRunRecord | null } & Partial<WorldWorkerRunRecord>
    >(config, "GET", `/api/world/runtime/workers/${encodeURIComponent(sessionId)}`);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const worker =
      "worker" in res.data ? res.data.worker ?? null : (res.data.sessionId ? (res.data as WorldWorkerRunRecord) : null);
    if (!worker) {
      if (parsed.booleans.json) {
        io.stdout.write(`${JSON.stringify({ found: false, sessionId, worker: null }, null, 2)}\n`);
      } else {
        io.stderr.write(`未找到 Worker 会话：${sessionId}\n`);
      }
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const lines = [
        `Worker 状态详情：${worker.sessionId}`,
        `  状态：${worker.status}`,
        `  空间：${worker.scopeKey}`,
        ...(worker.parentSessionId ? [`  父 Router 会话：${worker.parentSessionId}`] : []),
        ...(worker.notifyScopeKey ? [`  完成通知空间：${worker.notifyScopeKey}`] : []),
        ...(worker.repoPath ? [`  仓库路径：${worker.repoPath}`] : []),
        ...(worker.worktreePath ? [`  Worktree：${worker.worktreePath}`] : []),
        ...(worker.branch ? [`  分支：${worker.branch}`] : []),
        ...(worker.promptPreview ? [`  任务预览：${worker.promptPreview}`] : []),
        ...(worker.summary ? [`  摘要：${worker.summary}`] : []),
        ...(worker.prUrl ? [`  PR 链接：${worker.prUrl}`] : []),
        `  开始时间：${worker.startedAt} | 更新时间：${worker.updatedAt}`,
      ];
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  io.stderr.write(`未知的 workers 子命令：${sub}（支持 ls、status）。\n`);
  return 1;
}

async function runStopSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["scope", "session", "reason"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> stop <scopeKey> [--session <id>] [--reason <text>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
  if (!scopeKey) {
    io.stderr.write("stop 缺少必填参数 <scopeKey>，例如：penguin world --server <url> stop qq/bot1/group/10001\n");
    return 1;
  }
  const sessionId = parsed.strings.session?.trim();
  const reason = parsed.strings.reason?.trim();

  const payload: Record<string, unknown> = {
    scopeKey,
    ...(sessionId ? { sessionId } : {}),
    ...(reason ? { reason } : {}),
  };

  const res = await requestWorldApi<WorldStopTurnResult>(
    config,
    "POST",
    "/api/world/runtime/stop",
    payload,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else if (res.data.ok) {
    const header = res.data.aborted
      ? `⏹️ 已中止当前轮次：${res.data.scopeKey}`
      : `ℹ️ 当前空间无运行中轮次：${res.data.scopeKey}`;
    const lines = [
      header,
      ...(res.data.sessionId ? [`  会话：${res.data.sessionId}`] : []),
      ...(typeof res.data.clearedQueued === "number"
        ? [`  清理排队消息：${res.data.clearedQueued} 条`]
        : []),
      ...(res.data.summary ? [`  说明：${res.data.summary}`] : []),
    ];
    io.stdout.write(`${lines.join("\n")}\n`);
  } else {
    io.stderr.write(
      `stop 操作未成功（${res.data.code ?? "failed"}）：${res.data.reason ?? res.data.summary ?? "未知错误"}\n`,
    );
  }
  return res.data.ok ? 0 : 1;
}

async function runRelaySubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["from", "to"],
    booleanFlags: ["force", "json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> relay <fromScopeKey> <toScopeKey> [--force] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const fromScopeKey = parsed.positionals[0]?.trim() || parsed.strings.from?.trim();
  const toScopeKey = parsed.positionals[1]?.trim() || parsed.strings.to?.trim();
  if (!fromScopeKey || !toScopeKey) {
    io.stderr.write(
      "relay 缺少必填参数 <fromScopeKey> <toScopeKey>，例如：penguin world --server <url> relay telegram/tg1/private/u_1 telegram/tg1/group/-1001\n",
    );
    return 1;
  }
  if (fromScopeKey === toScopeKey) {
    io.stderr.write("来源空间与目标空间相同，无需执行会话接力。\n");
    return 1;
  }

  const payload: Record<string, unknown> = {
    fromScopeKey,
    toScopeKey,
    ...(parsed.booleans.force ? { force: true } : {}),
  };

  const res = await requestWorldApi<WorldRelaySessionResult>(
    config,
    "POST",
    "/api/world/runtime/relay",
    payload,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else if (res.data.ok) {
    const lines = [
      `🔀 已完成会话接力迁移：${res.data.fromScopeKey} -> ${res.data.toScopeKey}`,
      `  迁移会话：${res.data.sessionId}`,
      ...(res.data.createdBindingName ? [`  新建规则：${res.data.createdBindingName}`] : []),
      ...(res.data.removedBindingNames?.length
        ? [`  移除旧规则：${res.data.removedBindingNames.join(", ")}`]
        : []),
    ];
    if (res.data.notifiedScopes?.length) {
      lines.push("  空间通知：");
      for (const n of res.data.notifiedScopes) {
        const icon = n.delivered ? "✅" : "⚠️";
        const detail = n.reason ? ` (${n.reason})` : "";
        lines.push(`    ${icon} ${n.scopeKey}${detail}`);
      }
    }
    if (res.data.summary) {
      lines.push(`  说明：${res.data.summary}`);
    }
    io.stdout.write(`${lines.join("\n")}\n`);
  } else {
    io.stderr.write(
      `relay 操作未成功（${res.data.code ?? "failed"}）：${res.data.reason ?? res.data.summary ?? "未知错误"}\n`,
    );
  }
  return res.data.ok ? 0 : 1;
}

async function runAskSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["scope", "question", "options", "session", "timeout-sec"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> ask <scopeKey> --question <text> --options <a,b,c> [--session <id>] [--timeout-sec <n>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
  const question = parsed.strings.question?.trim();
  const rawOptions = parsed.strings.options?.trim();
  if (!scopeKey) {
    io.stderr.write("ask 缺少必填参数 <scopeKey>。\n");
    return 1;
  }
  if (!question) {
    io.stderr.write("ask 缺少必填参数 --question <text>。\n");
    return 1;
  }
  if (!rawOptions) {
    io.stderr.write("ask 缺少必填参数 --options <a,b,c>（需提供 2 至 4 个逗号分隔的选项）。\n");
    return 1;
  }

  const labels = rawOptions
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (labels.length < 2 || labels.length > 4) {
    io.stderr.write("参数 --options 必须提供 2 至 4 个非空选项（以逗号分隔）。\n");
    return 1;
  }
  const options: WorldQuestionOption[] = labels.map((label, idx) => ({
    id: `opt_${idx + 1}`,
    label,
  }));

  let timeoutSec: number | undefined;
  if (parsed.strings["timeout-sec"] !== undefined) {
    const n = Number(parsed.strings["timeout-sec"]);
    if (!Number.isInteger(n) || n < 10) {
      io.stderr.write("参数 --timeout-sec 必须为不小于 10 的整数。\n");
      return 1;
    }
    timeoutSec = n;
  }

  const sessionId = parsed.strings.session?.trim();
  const payload: Record<string, unknown> = {
    scopeKey,
    ...(sessionId ? { sessionId } : {}),
    question,
    options,
    ...(timeoutSec !== undefined ? { timeoutSec } : {}),
  };

  const res = await requestWorldApi<WorldAskResponse>(
    config,
    "POST",
    "/api/world/runtime/ask",
    payload,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    const { question: q, delivery } = res.data;
    const renderLabel =
      delivery.renderMode === "buttons" ? "原生按钮卡片 (buttons)" : "编号文本回退 (text)";
    const optList = q.options.map((o, idx) => `${idx + 1}. ${o.label} (${o.id})`).join(" | ");
    const header = delivery.delivered
      ? `❓ 已发送互动提问卡：${q.id}`
      : `⚠️ 已创建互动提问卡（未自动送达）：${q.id}`;
    const lines = [
      header,
      `  空间：${q.scopeKey}`,
      `  问题：${q.question}`,
      `  选项：${optList}`,
      `  渲染方式：${renderLabel} | 送达：${delivery.delivered ? "已送达" : "未送达"}${delivery.messageId ? ` | 消息ID：${delivery.messageId}` : ""}`,
      `  状态：${q.status} | 过期时间：${q.expiresAt}`,
      ...(delivery.reason ? [`  提示：${delivery.reason}`] : []),
    ];
    io.stdout.write(`${lines.join("\n")}\n`);
  }
  return 0;
}

async function runSessionsSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["account"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> sessions [--account <name>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const account = parsed.strings.account?.trim();
  const qs = account ? `?account=${encodeURIComponent(account)}` : "";
  const res = await requestWorldApi<WorldActiveSessionsResponse>(
    config,
    "GET",
    `/api/world/runtime/sessions${qs}`,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    const { sessions = [], activeWorkerCount = 0, maxConcurrentWorkers = 3, queuedDispatchCount = 0 } =
      res.data;
    const lines = [
      `活跃 World 会话总览（${sessions.length} 个会话 | 活跃 Worker：${activeWorkerCount} / ${maxConcurrentWorkers} | 排队任务：${queuedDispatchCount}）：`,
    ];
    if (sessions.length === 0) {
      lines.push("  （暂无活跃绑定会话）");
    } else {
      for (const s of sessions) {
        const tags = [
          s.activeTurn ? "[运行中]" : "",
          s.isPassThrough ? "[直通 Pass-Through]" : "",
          s.workerStatus ? `[Worker:${s.workerStatus}]` : "",
        ]
          .filter(Boolean)
          .join(" ");
        const tagPart = tags ? ` ${tags}` : "";
        const branchPart = s.workerBranch ? ` | 分支：${s.workerBranch}` : "";
        lines.push(`- ${s.sessionId} <- ${s.scopeKey} (${s.chatLabel})${tagPart}`);
        lines.push(`  平台：${s.platform}/${s.botId} | 触发：on=${s.on} | 发回：back=${s.back}${branchPart}`);
        if (s.prUrl) {
          lines.push(`  PR：${s.prUrl}`);
        }
      }
    }
    io.stdout.write(`${lines.join("\n")}\n`);
  }
  return 0;
}

async function runExplainSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["preset", "scope", "text", "platform", "chat-kind", "topic", "consumer", "event-type", "sender", "action"],
    booleanFlags: ["mention", "mentioned", "json"],
    negatableBooleans: ["mention", "mentioned"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> explain [--preset <p>] [--scope <scopeKey>] [--text <text>] [--mention] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }

  const mentioned =
    parsed.booleans.mention !== undefined
      ? parsed.booleans.mention
      : parsed.booleans.mentioned;

  const payload: Record<string, unknown> = {
    ...(parsed.strings.preset?.trim() ? { preset: parsed.strings.preset.trim() } : {}),
    ...(parsed.strings.scope?.trim() ? { scopeKey: parsed.strings.scope.trim() } : {}),
    ...(parsed.strings.text !== undefined ? { text: parsed.strings.text } : {}),
    ...(mentioned !== undefined ? { mentioned } : {}),
    ...(parsed.strings.platform?.trim() ? { platform: parsed.strings.platform.trim() } : {}),
    ...(parsed.strings["chat-kind"]?.trim() ? { chatKind: parsed.strings["chat-kind"].trim() } : {}),
    ...(parsed.strings.topic?.trim() ? { topicLabel: parsed.strings.topic.trim() } : {}),
    ...(parsed.strings.consumer?.trim() ? { consumer: parsed.strings.consumer.trim() } : {}),
    ...(parsed.strings["event-type"]?.trim() ? { eventType: parsed.strings["event-type"].trim() } : {}),
    ...(parsed.strings.sender?.trim() ? { senderId: parsed.strings.sender.trim() } : {}),
    ...(parsed.strings.action?.trim() ? { action: parsed.strings.action.trim() } : {}),
  };

  const res = await requestWorldApi<WorldExplainResponse>(
    config,
    "POST",
    "/api/world/runtime/explain",
    payload,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    io.stdout.write(formatExplainResult(res.data));
  }
  return 0;
}

/**
 * Runs `penguin world`:
 * - When `--server <url>` or `PENGUIN_SERVER_URL` is set, calls the live Penguin Server HTTP API.
 * - Otherwise, transparently spawns standalone `world-im/src/cli.mjs` via `process.execPath`.
 */
export async function runWorldCli(
  args: readonly string[],
  io: WorldCliIo = {
    stdout: { write: (text) => void process.stdout.write(text) },
    stderr: { write: (text) => void process.stderr.write(text) },
  },
): Promise<number> {
  const env = io.env ?? process.env;
  const extracted = extractGlobalServerFlags(args, env);

  if (extracted.error) {
    io.stderr.write(`${extracted.error}\n`);
    return 1;
  }

  if (extracted.serverUrl) {
    const normalized = normalizeServerBaseUrl(extracted.serverUrl);
    if ("error" in normalized) {
      io.stderr.write(`${normalized.error}\n`);
      return 1;
    }
    return await runWorldServerCommand(
      extracted.rest,
      {
        baseUrl: normalized.baseUrl,
        ...(extracted.token ? { token: extracted.token } : {}),
        ...(extracted.cookie ? { cookie: extracted.cookie } : {}),
        fetchImpl: io.fetchImpl ?? fetch,
      },
      io,
    );
  }

  // Standalone transparent proxy mode — 100% unchanged forwarding to `world-im/src/cli.mjs`.
  const cliPath =
    io.cliPath !== undefined
      ? io.cliPath
      : resolveWorldCliPath({ env, cwd: io.cwd });

  if (!cliPath) {
    io.stderr.write(
      "Could not locate world-im CLI (world-im/src/cli.mjs). Set WORLD_CLI_PATH or place world-im beside this repository.\n",
    );
    return 1;
  }

  return await new Promise<number>((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: io.cwd ?? process.cwd(),
      env,
      stdio: ["inherit", "pipe", "pipe"],
    });

    child.stdout.on("data", (chunk: Buffer | string) => {
      io.stdout.write(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      io.stderr.write(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
    child.on("error", (err: Error) => {
      io.stderr.write(`Failed to launch world-im CLI: ${err.message}\n`);
      resolve(1);
    });
    child.on("close", (code, signal) => {
      if (typeof code === "number") {
        resolve(code);
        return;
      }
      resolve(signal ? 1 : 0);
    });
  });
}

export function registerWorldCommand(
  world: Command,
  ctx: Pick<CliCommandContext<CliMessages>, "stdout" | "stderr" | "exit">,
): void {
  world
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .passThroughOptions(true)
    .argument("[args...]")
    .action(async (args: string[] = []) => {
      const code = await runWorldCli(args, {
        stdout: ctx.stdout,
        stderr: ctx.stderr,
      });
      ctx.exit(code);
    });
}

/** `penguin world`. */
@Component({
  contributes: {
    "CliCommandsModule.commands": [
      {
        id: "cli.world",
        key: "world",
        summary: {
          en: "Explore, watch, call and bind external World spaces",
          zh: "探索、监听、调用并挂载外部 World 空间（支持直连服务端或透传 world-im CLI）",
        },
      },
    ],
  },
})
export class WorldCommand {
  @Bind("cli.world") command!: CliCommandCode<CliMessages>;
  setup() {
    this.command = {
      register: (command, ctx) => {
        registerWorldCommand(node(command), ctx);
      },
    };
  }
}
