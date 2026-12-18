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
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  cliPath?: string | null;
  fetchImpl?: typeof fetch;
}

type WorldPlatform = "qq" | "feishu" | "telegram" | "discord" | "wechat";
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
}

interface WorldBotInfo {
  botId: string;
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
  enabled: boolean;
  compatibility?: WorldCompatibilityResult;
}

interface WorldOverviewResponse {
  bots?: WorldBotInfo[];
  scopes?: WorldScopeNode[];
  bindings?: WorldBindingRecord[];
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
  messages: WorldHistoryMessage[];
  notice?: string;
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

const VALID_PLATFORMS = new Set<string>(["qq", "feishu", "telegram", "discord", "wechat"]);
const VALID_ON_MODES = new Set<string>(["off", "mention", "all"]);
const VALID_BACK_MODES = new Set<string>(["off", "reply", "send"]);
const VALID_EMIT_MODES = new Set<string>(["final", "each"]);
const VALID_CHAT_KINDS = new Set<string>(["group", "private"]);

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
  "--preset",
  "--text",
  "--consumer",
  "--event-type",
  "--sender",
  "--action",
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
    if (arg === "--token") {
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
    if (arg.startsWith("--token=")) {
      tokenFlag = arg.slice("--token=".length);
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
  const resolvedServer = serverFlag?.trim() || envServer || undefined;
  const resolvedToken = tokenFlag?.trim() || envToken || undefined;

  return {
    ...(resolvedServer ? { serverUrl: resolvedServer } : {}),
    ...(resolvedToken ? { token: resolvedToken } : {}),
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

/** Ensures sensitive token strings are never echoed to stdout or stderr. */
function redactSecret(text: string, token?: string): string {
  if (!token) return text;
  return text.split(token).join("[REDACTED]");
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

function buildAuthHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (token) {
    if (token.includes("=")) {
      headers.Cookie = token;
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

async function requestWorldApi<T>(
  config: { baseUrl: string; token?: string; fetchImpl: typeof fetch },
  method: "GET" | "POST" | "DELETE",
  apiPath: string,
  body?: unknown,
): Promise<HttpCallOk<T> | HttpCallErr> {
  const url = `${config.baseUrl}${apiPath}`;
  const headers = buildAuthHeaders(config.token);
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
    const reason = redactSecret(rawReason, config.token);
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
    const detail = redactSecret(extractApiErrorMessage(parsed, rawText), config.token);
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        message: `鉴权失败（HTTP ${response.status}）：${detail}（请检查 --token 或 PENGUIN_AUTH_TOKEN）`,
      };
    }
    if (response.status === 404) {
      return {
        ok: false,
        message: `资源不存在（HTTP 404）：${detail}`,
      };
    }
    if (response.status === 422) {
      return {
        ok: false,
        message: `规则不兼容或校验未通过（HTTP 422）：${detail}`,
      };
    }
    return {
      ok: false,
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
  booleans: Record<string, boolean>;
  error?: string;
}

function parseSubcommandArgs(
  args: readonly string[],
  spec: {
    stringFlags?: readonly string[];
    booleanFlags?: readonly string[];
    negatableBooleans?: readonly string[];
  },
): ParsedSubcommandArgs {
  const stringSet = new Set(spec.stringFlags ?? []);
  const boolSet = new Set(spec.booleanFlags ?? []);
  const negSet = new Set(spec.negatableBooleans ?? []);
  const positionals: string[] = [];
  const strings: Record<string, string> = {};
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

    if (stringSet.has(rawName)) {
      if (inlineValue !== undefined) {
        strings[rawName] = inlineValue;
      } else {
        if (i + 1 >= args.length) {
          return { positionals, strings, booleans, error: `参数 --${rawName} 缺少值。` };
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
      booleans,
      error: `未知参数：--${rawName}`,
    };
  }

  return { positionals, strings, booleans };
}

function formatServerHelp(): string {
  return [
    "Penguin World 实时服务端同步模式（--server <url> 或 PENGUIN_SERVER_URL）",
    "",
    "用法：",
    "  penguin world --server <url> [--token <token>] <子命令> [参数...]",
    "",
    "子命令：",
    "  status [--json]                                  查看 World 实时运行时状态",
    "  ls [scopeKey] [--json]                           列出机器人与空间，或查看单个空间能力矩阵",
    "  history <scopeKey> [--limit N] [--json]          查看空间历史消息（自动标注平台远端/本机记录）",
    "  binding ls [--json]                              列出空间挂载规则（兼容别名：hook ls）",
    "  binding set --scope <scopeKey> --session <id>    新增或更新空间挂载规则（兼容别名：hook set）",
    "              [--name <name>] [--platform <p>] [--bot <id>] [--chat-kind group|private]",
    "              [--chat-label <label>] [--topic <t>] [--on off|mention|all]",
    "              [--back off|reply|send] [--emit final|each] [--observe] [--split]",
    "              [--markdown] [--retain-history] [--json]",
    "  binding rm <name> [--purge-history] [--json]     删除空间挂载规则（兼容别名：hook rm）",
    "  explain [--preset <p>] [--scope <scopeKey>]      无副作用预演消息路由与可用动作",
    "          [--text <text>] [--mention] [--json]",
    "",
    "鉴权：",
    "  --token <token> 或环境变量 PENGUIN_AUTH_TOKEN（包含 '=' 时作为 Cookie 发送，否则作为 Bearer Token）",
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
  lines.push(`历史消息 — ${resp.scopeKey}`);
  lines.push(
    `来源：${sourceLabel} | 条数：${resp.count} | 本机留存：${resp.retained ? "已开启" : "未开启"}`,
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
      lines.push(`[${ts}] (${dir}) ${sender}: ${msg.body}${attachText}`);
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
    lines.push(`- ${b.name} [${status}]`);
    lines.push(`  空间：${b.scopeKey} (${b.platform}/${b.botId} · ${kind} · ${b.chatLabel}${topic})`);
    lines.push(
      `  会话：${b.sessionId} | 触发：on=${b.on}${b.observe ? " (全量观察)" : ""} | 回复：back=${b.back} | 输出：emit=${b.emit} | 历史：${b.retainHistory ? "开启" : "关闭"}`,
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
  config: { baseUrl: string; token?: string; fetchImpl: typeof fetch },
  io: Pick<WorldCliIo, "stdout" | "stderr">,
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
      stringFlags: ["limit", "since", "scope"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> history <scopeKey> [--limit N] [--since <ms>] [--json]\n");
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
        booleanFlags: ["observe", "split", "markdown", "retain-history", "json"],
        negatableBooleans: ["observe", "split", "markdown", "retain-history"],
      });
      if (parsed.booleans.help) {
        io.stdout.write(
          `用法：penguin world --server <url> ${cmd} set --scope <scopeKey> --session <sessionId> [--name <name>] [--platform <p>] [--bot <id>] [--chat-kind group|private] [--chat-label <label>] [--topic <t>] [--on off|mention|all] [--back off|reply|send] [--emit final|each] [--observe] [--split] [--markdown] [--retain-history] [--json]\n`,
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
          "无法识别平台类型：请通过 --platform 指定 qq/feishu/telegram/discord/wechat，或使用 <platform>/<botId>/<group|private>/<id> 格式的 --scope。\n",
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
            `  策略：on=${b.on}${b.observe ? " (全量观察)" : ""} | back=${b.back} | emit=${b.emit} | split=${b.split ? "开" : "关"} | markdown=${b.markdown ? "开" : "关"} | 历史留存=${b.retainHistory ? "开" : "关"}`,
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

  if (cmd === "explain") {
    return await runExplainSubcommand(rest, config, io);
  }

  io.stderr.write(
    `服务端同步模式下不支持子命令「${cmd}」（支持：status、ls、history、binding、hook、explain）。\n`,
  );
  return 1;
}

async function runExplainSubcommand(
  rest: readonly string[],
  config: { baseUrl: string; token?: string; fetchImpl: typeof fetch },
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
