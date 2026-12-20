/**
 * Shared types, validation helpers, HTML renderers, and overview builder for
 * World Management HTTP routes (`/api/world/...`).
 *
 * ZERO imports from `../world-routes.js` or sibling route modules.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { Context } from "hono";
import type { AppEnv } from "@prismshadow/penguin-library-http";
import { HttpError } from "@prismshadow/penguin-library-http";
import {
  badRequest,
  optionalBoolean,
  optionalString,
  readJson,
  requireString,
} from "@prismshadow/penguin-library-http/validate";
import type { MessagingBridge } from "../bridge.js";
import type { MessagingBindings, MessagingHistory, WorldState } from "../messaging.js";
import type { ResolveApprovalGuardedResult } from "../repos/world-state.js";
import {
  WorldControllerError,
  type WorldLiveController,
} from "../world-live-controller.js";
import { getWebhookSecret } from "../world/auth-vault.js";
import type { WorldResolveGuardedOutcome } from "../world/approvals.js";
import {
  GitHubWebhookDeliveryCache,
  normalizeGitHubWebhookEvent,
  verifyGitHubWebhookSignature,
} from "../world-transports/github/github-webhook.js";
import {
  buildScopeCapabilityMatrix,
  checkBindingCompatibility,
  computeScopeIsolation,
  diagnoseBotSetupFallback,
  getScopePromptExamples,
  getSetupGuides,
  PLATFORM_SETUP_GUIDES,
  type BindingCompatibilityInput,
} from "../world-capabilities.js";
import {
  normalizeWorldControllers,
  normalizeWorldGroupJoinPolicy,
  normalizeWorldMemberToolPolicy,
  normalizeWorldSessionGranularity,
  normalizeWorldTurnProgressMode,
  type WorldAccountRecord,
  type WorldAccountTestRequest,
  type WorldApprovalKind,
  type WorldAuthAccountSummary,
  type WorldBackMode,
  type WorldBindingRecord,
  type WorldBotInfo,
  type WorldChatKind,
  type WorldCompatibilityResult,
  type WorldCursorRecord,
  type WorldDeliveryState,
  type WorldDiagnosticResult,
  type WorldEmitMode,
  type WorldExplainPreset,
  type WorldGroupJoinPolicy,
  type WorldHookFilterDirection,
  type WorldHookFilterOnError,
  type WorldOnMode,
  type WorldOneTimeAuthSubmit,
  type WorldOverviewResponse,
  type WorldPendingOwnerClaim,
  type WorldPlatform,
  type WorldScopeNode,
} from "../world-vocabulary.js";

export { badRequest, optionalBoolean, optionalString, readJson, requireString };

export interface WorldRouteDeps {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  messagingRepo?: Pick<MessagingBindings, "listAll"> & Partial<Pick<MessagingBindings, "upsert">>;
  messaging?: Pick<MessagingBridge, "statusOf">;
  controller?: WorldLiveController;
  /** Optional path to the 0o600 credential store (used to locate sibling 0o600 webhook secret vault). */
  credentialStorePath?: string;
  /** Optional in-memory webhook secret overrides keyed by `github:<botId>` or account name (never logged). */
  webhookSecrets?: Map<string, string>;
}

export interface RouteFallbackState {
  credentialPresence: Map<string, boolean>;
  diagnostics: Map<string, WorldDiagnosticResult>;
  oneTimeAuthTokens: Map<string, { platform: WorldPlatform; createdAtMs: number; expiresAtMs: number }>;
}

export function createRouteFallbackState(): RouteFallbackState {
  return {
    credentialPresence: new Map(),
    diagnostics: new Map(),
    oneTimeAuthTokens: new Map(),
  };
}

export const FALLBACK_ONETIME_AUTH_TTL_MS = 5 * 60_000;

export const PLATFORM_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub",
};

export const PLATFORM_HINTS: Readonly<Record<WorldPlatform, string>> = {
  qq: "群聊中通过 @ 机器人触发回复；单次被动回复需在平台时间窗口内完成。",
  feishu: "长连接就绪后可在私聊或群聊中直接对话，支持 Markdown 卡片排版。",
  telegram: "若需群内全量观察，请在 @BotFather 中关闭群组隐私模式（/setprivacy → Disable）。",
  discord: "请确保已在开发者后台开启 Message Content Intent 并授予频道读取与回复权限。",
  wechat: "微信机器人受平台主动消息窗口限制，建议通过互动触发及时回复。",
  github: "配置 GitHub App（App ID、Installation ID、私钥与目标仓库）后，可在 Issue 与 PR 评论中实时响应并拉取上下文。",
};

export const AUTH_PLATFORMS_ORDER: readonly WorldPlatform[] = [
  "qq",
  "wechat",
  "telegram",
  "discord",
  "feishu",
  "github",
] as const;

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderOneTimeAuthFormHtml(
  code: string,
  platform: WorldPlatform,
  expiresAtIso: string,
): string {
  const guide = PLATFORM_SETUP_GUIDES[platform];
  const platformLabel = PLATFORM_LABELS[platform];
  const fields = guide?.fields ?? [];
  const fieldBlocks = fields
    .map((f) => {
      const inputType = f.secret ? "password" : "text";
      const requiredAttr = f.required ? "required" : "";
      return `
        <div class="field">
          <label for="f_${escapeHtml(f.key)}">${escapeHtml(f.label)}${f.required ? " *" : ""}</label>
          <input id="f_${escapeHtml(f.key)}" name="${escapeHtml(f.key)}" type="${inputType}" placeholder="${escapeHtml(f.placeholder)}" autocomplete="off" ${requiredAttr} />
          ${f.hint ? `<p class="hint">${escapeHtml(f.hint)}</p>` : ""}
        </div>`;
    })
    .join("\n");
  const extraBotIdField =
    platform === "wechat"
      ? `
        <div class="field">
          <label for="f_botId">机器人标识（botId，可选）</label>
          <input id="f_botId" name="botId" type="text" placeholder="例如 wx-bot-1（留空自动生成）" autocomplete="off" />
        </div>`
      : "";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>本机安全提交凭证 · ${escapeHtml(platformLabel)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 32px 16px; }
    .card { max-width: 520px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; box-shadow: 0 12px 32px rgba(0,0,0,0.35); }
    h1 { font-size: 20px; margin: 0 0 8px; }
    .notice { background: #172554; border: 1px solid #1d4ed8; color: #bfdbfe; border-radius: 8px; padding: 12px; font-size: 13px; line-height: 1.5; margin: 14px 0 18px; }
    .field { margin-bottom: 14px; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; color: #f8fafc; }
    input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 14px; }
    .hint { font-size: 12px; color: #94a3b8; margin: 5px 0 0; }
    button { width: 100%; padding: 11px 16px; border: 0; border-radius: 8px; background: #2563eb; color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; margin-top: 8px; }
    button:hover { background: #1d4ed8; }
    .meta { font-size: 12px; color: #94a3b8; margin-top: 12px; }
  </style>
</head>
<body>
  <main class="card">
    <h1>本机安全提交 ${escapeHtml(platformLabel)} 凭证</h1>
    <div class="notice">
      <strong>安全保证：</strong>此处填写的密钥仅会直接写入本机凭证保险库，绝不会进入聊天记录或大模型上下文。本一次性链接提交一次后立即失效。
    </div>
    <form method="POST" action="/api/world/auth/onetime/${encodeURIComponent(code)}" autocomplete="off">
      ${fieldBlocks}
      ${extraBotIdField}
      <div class="field">
        <label for="f_botLabel">机器人显示名称（可选）</label>
        <input id="f_botLabel" name="botLabel" type="text" placeholder="例如 我的 ${escapeHtml(platformLabel)} 助手" autocomplete="off" />
      </div>
      <button type="submit">安全写入本机保险库并启用</button>
    </form>
    <p class="meta">链接有效期至：${escapeHtml(expiresAtIso)}</p>
  </main>
</body>
</html>`;
}

export function renderOneTimeAuthGoneHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>一次性链接已失效</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 32px 16px; }
    .card { max-width: 480px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; }
    h1 { font-size: 18px; margin: 0 0 10px; color: #fca5a5; }
    p { font-size: 14px; line-height: 1.6; color: #cbd5e1; margin: 0; }
  </style>
</head>
<body>
  <main class="card">
    <h1>一次性安全链接已过期或已使用</h1>
    <p>出于安全保护，每个一次性提交链接仅可使用一次且 5 分钟内有效。如需重新配置，请在终端或对话中重新生成新的提交链接。</p>
  </main>
</body>
</html>`;
}

export function renderOneTimeAuthResultHtml(input: {
  ok: boolean;
  platformLabel: string;
  botId?: string;
  title: string;
  summary: string;
}): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(input.title)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 32px 16px; }
    .card { max-width: 500px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; }
    h1 { font-size: 19px; margin: 0 0 10px; color: ${input.ok ? "#86efac" : "#fca5a5"}; }
    p { font-size: 14px; line-height: 1.6; color: #cbd5e1; margin: 0 0 8px; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(input.title)}</h1>
    <p>平台：${escapeHtml(input.platformLabel)}${input.botId ? `（Bot ID: ${escapeHtml(input.botId)}）` : ""}</p>
    <p>${escapeHtml(input.summary)}</p>
    <p>本一次性链接已立即销毁，页面不回显任何原始密钥，您可以安全关闭此窗口。</p>
  </main>
</body>
</html>`;
}

export function parseReposList(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const out = raw
      .filter((item): item is string => typeof item === "string")
      .map((s) => s.trim())
      .filter((s) => s !== "");
    return out.length > 0 ? [...new Set(out)] : undefined;
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    const out = raw
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter((s) => s !== "");
    return out.length > 0 ? [...new Set(out)] : undefined;
  }
  return undefined;
}

export function parseCredentialsInput(raw: unknown): WorldAccountTestRequest["credentials"] | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const pick = (key: string) => {
    const val = obj[key];
    if (typeof val === "string" && val.trim() !== "") return val.trim();
    if (typeof val === "number" && Number.isFinite(val)) return String(val);
    return undefined;
  };
  const appId = pick("appId");
  const appSecret = pick("appSecret");
  const token = pick("token");
  const botToken = pick("botToken");
  const installationId = pick("installationId");
  const privateKeyPath =
    typeof obj.privateKeyPath === "string" && obj.privateKeyPath.trim() !== ""
      ? obj.privateKeyPath.trim()
      : undefined;
  const privateKeyPem =
    typeof obj.privateKeyPem === "string" && obj.privateKeyPem.trim() !== ""
      ? obj.privateKeyPem.trim()
      : undefined;
  const webhookSecret = pick("webhookSecret");
  const repos = parseReposList(obj.repos);
  if (
    !appId &&
    !appSecret &&
    !token &&
    !botToken &&
    !installationId &&
    !privateKeyPath &&
    !privateKeyPem &&
    !webhookSecret &&
    !repos
  ) {
    return undefined;
  }
  return {
    ...(appId ? { appId } : {}),
    ...(appSecret ? { appSecret } : {}),
    ...(token ? { token } : {}),
    ...(botToken ? { botToken } : {}),
    ...(installationId ? { installationId } : {}),
    ...(privateKeyPath ? { privateKeyPath } : {}),
    ...(privateKeyPem ? { privateKeyPem } : {}),
    ...(webhookSecret ? { webhookSecret } : {}),
    ...(repos ? { repos } : {}),
  };
}

export function hasSecretCredential(creds?: WorldAccountTestRequest["credentials"]): boolean {
  if (!creds) return false;
  return Boolean(
    creds.appSecret ||
      creds.token ||
      creds.botToken ||
      creds.privateKeyPath ||
      creds.privateKeyPem,
  );
}

export function legacyRowHasCredentials(channel: string, config: Record<string, unknown>): boolean {
  if (channel === "qq" || channel === "feishu") {
    return typeof config.appSecret === "string" && config.appSecret.trim().length > 0;
  }
  if (channel === "telegram" || channel === "wechat") {
    return typeof config.botToken === "string" && config.botToken.trim().length > 0;
  }
  return false;
}

export function persistLegacyCredentials(
  deps: WorldRouteDeps,
  platform: WorldPlatform,
  botId: string,
  sessionId: string | undefined,
  credentials: WorldAccountTestRequest["credentials"] | undefined,
): void {
  if (!sessionId || !credentials || !deps.messagingRepo?.upsert) return;
  if (platform === "qq" && credentials.appSecret) {
    deps.messagingRepo.upsert({
      sessionId,
      channel: "qq",
      accountId: credentials.appId ?? botId,
      config: {
        appId: credentials.appId ?? botId,
        appSecret: credentials.appSecret,
      },
    });
  } else if (platform === "feishu" && credentials.appSecret) {
    deps.messagingRepo.upsert({
      sessionId,
      channel: "feishu",
      accountId: credentials.appId ?? botId,
      config: {
        appId: credentials.appId ?? botId,
        appSecret: credentials.appSecret,
      },
    });
  } else if (platform === "telegram" && (credentials.botToken || credentials.token)) {
    deps.messagingRepo.upsert({
      sessionId,
      channel: "telegram",
      accountId: botId,
      config: {
        botToken: credentials.botToken ?? credentials.token,
      },
    });
  }
}

export function decodeDiscordBotIdFromToken(rawToken: string): string | undefined {
  const trimmed = rawToken.trim().replace(/^Bot\s+/i, "");
  const firstDot = trimmed.indexOf(".");
  if (firstDot <= 0) return undefined;
  const seg = trimmed.slice(0, firstDot).replace(/-/g, "+").replace(/_/g, "/");
  const padded = seg + "=".repeat((4 - (seg.length % 4)) % 4);
  try {
    const decoded = Buffer.from(padded, "base64").toString("utf8").trim();
    return /^\d{15,22}$/.test(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

export function deriveBotIdFromCredentials(
  platform: WorldPlatform,
  credentials?: WorldAccountTestRequest["credentials"],
): string | undefined {
  if (!credentials) return undefined;
  if (credentials.appId?.trim()) return credentials.appId.trim();
  const tok = (credentials.botToken ?? credentials.token ?? "").trim();
  if (!tok) return undefined;
  if (platform === "telegram") {
    const colon = tok.indexOf(":");
    if (colon > 0) {
      const id = tok.slice(0, colon).trim();
      if (id) return id;
    }
  }
  if (platform === "discord") {
    return decodeDiscordBotIdFromToken(tok);
  }
  return undefined;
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

export function isWorldOnMode(v: unknown): v is WorldOnMode {
  return v === "off" || v === "mention" || v === "all";
}

export function isWorldBackMode(v: unknown): v is WorldBackMode {
  return v === "off" || v === "reply" || v === "send";
}

export function isWorldEmitMode(v: unknown): v is WorldEmitMode {
  return v === "final" || v === "each";
}

export function isWorldChatKind(v: unknown): v is WorldChatKind {
  return v === "private" || v === "group";
}

export function isWorldApprovalKind(v: unknown): v is WorldApprovalKind {
  return (
    v === "cross_group_share" ||
    v === "group_reopen" ||
    v === "file_send" ||
    v === "github_pr_merge"
  );
}

export function isWorldExplainPreset(v: unknown): v is WorldExplainPreset {
  return (
    v === "plain_group" ||
    v === "mention_group" ||
    v === "rich_parts" ||
    v === "channel_button" ||
    v === "topic_button" ||
    v === "board_event"
  );
}

export function isWorldDeliveryState(v: unknown): v is WorldDeliveryState {
  return (
    v === "waiting" ||
    v === "running_deferred" ||
    v === "delivered" ||
    v === "reply_expired" ||
    v === "blocked_target_changed" ||
    v === "uncertain"
  );
}

export function isWorldHookFilterDirection(v: unknown): v is WorldHookFilterDirection {
  return v === "inbound" || v === "outbound";
}

export function isWorldHookFilterOnError(v: unknown): v is WorldHookFilterOnError {
  return v === "drop" || v === "dispatch" || v === "send";
}

export function validateFilterOnErrorForDirection(
  rawOnError: unknown,
  direction: WorldHookFilterDirection,
): WorldHookFilterOnError | undefined {
  if (rawOnError === undefined) return undefined;
  if (!isWorldHookFilterOnError(rawOnError)) {
    throw badRequest('onError 必须为 "drop"、"dispatch" 或 "send"。');
  }
  if (direction === "inbound" && rawOnError === "send") {
    throw badRequest('入站过滤器（direction="inbound"）的 onError 仅支持 "drop" 或 "dispatch"。');
  }
  if (direction === "outbound" && rawOnError === "dispatch") {
    throw badRequest('出站过滤器（direction="outbound"）的 onError 仅支持 "drop" 或 "send"。');
  }
  return rawOnError;
}

export function evaluateCompatibility(
  deps: WorldRouteDeps,
  input: BindingCompatibilityInput,
): WorldCompatibilityResult {
  return deps.controller
    ? deps.controller.checkCompatibility(input)
    : checkBindingCompatibility(input);
}

export function mergeCompatibility(
  a: WorldCompatibilityResult | undefined,
  b: WorldCompatibilityResult,
): WorldCompatibilityResult {
  if (!a) return b;
  const rank = (s: WorldCompatibilityResult["status"]) =>
    s === "incompatible" ? 2 : s === "degraded" ? 1 : 0;
  const worst = rank(b.status) > rank(a.status) ? b : a;
  const warnings = [...new Set([...a.warnings, ...b.warnings])];
  return {
    status: worst.status,
    code: worst.code,
    reason: worst.reason,
    warnings,
  };
}

export function safeDecodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export async function readOptionalJson(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  const raw = await c.req.text();
  if (!raw || raw.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw badRequest("请求体必须为合法的 JSON 对象。");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw badRequest("请求体必须为 JSON 对象。");
  }
  return parsed as Record<string, unknown>;
}

export function rethrowControllerError(err: unknown): never {
  if (err instanceof WorldControllerError) {
    throw new HttpError(err.statusCode, err.code, err.message);
  }
  throw err;
}

export function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned || `item-${Date.now().toString(36)}`;
}

export function friendlyBotState(
  state: string | undefined,
  enabled: boolean,
): { state: WorldBotInfo["state"]; statusLabel: string } {
  if (!enabled) return { state: "disconnected", statusLabel: "未开启" };
  if (state === "connected") return { state: "connected", statusLabel: "已连接" };
  if (state === "connecting") return { state: "configured", statusLabel: "连接中" };
  if (state === "error") return { state: "attention", statusLabel: "需要检查配置" };
  return { state: "configured", statusLabel: "已配置待激活" };
}

export function computeFallbackPendingOwnerClaims(worldState: WorldState): WorldPendingOwnerClaim[] {
  const accounts = worldState.listAccounts();
  const discoveredByScope = new Map(
    worldState.listDiscoveredScopes().map((d) => [d.scopeKey, d]),
  );
  const out: WorldPendingOwnerClaim[] = [];
  const seen = new Set<string>();

  for (const acc of accounts) {
    if (normalizeWorldControllers(acc.config.controllers).length > 0) continue;
    const speakers = worldState.listRecentSpeakers({
      platform: acc.platform,
      botId: acc.botId,
    });
    for (const sp of speakers) {
      const sid = sp.senderId.trim();
      if (!sid || sid.startsWith("bot:") || sid === "system") continue;
      const dedupeKey = `${acc.platform}:${acc.botId}:${sid}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const discovered = discoveredByScope.get(sp.scopeKey);
      const parts = sp.scopeKey.split("/");
      const inferredKind: WorldChatKind =
        discovered?.chatKind ?? (parts[2] === "private" || parts[2] === "dm" ? "private" : "group");
      out.push({
        platform: acc.platform,
        platformLabel: PLATFORM_LABELS[acc.platform],
        botId: acc.botId,
        accountName: acc.name,
        botLabel: acc.botLabel,
        senderId: sid,
        ...(sp.senderLabel ? { senderLabel: sp.senderLabel } : {}),
        scopeKey: sp.scopeKey,
        chatKind: inferredKind,
        chatLabel: sp.chatLabel || discovered?.chatLabel || (inferredKind === "private" ? "私聊" : "群聊"),
        ...(discovered?.firstMessagePreview
          ? { firstMessagePreview: discovered.firstMessagePreview }
          : {}),
        messageCount: sp.messageCount,
        lastSeenAt: sp.lastSeenAt,
      });
    }
  }

  return out.sort((a, b) => {
    if (a.chatKind !== b.chatKind) return a.chatKind === "private" ? -1 : 1;
    return b.lastSeenAt.localeCompare(a.lastSeenAt);
  });
}

export function buildOverview(
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
): WorldOverviewResponse {
  const rawBindings = deps.worldState.listBindings();
  const accounts = deps.worldState.listAccounts();
  const accountByBot = new Map<string, WorldAccountRecord>();
  for (const acc of accounts) {
    const key = `${acc.platform}:${acc.botId}`;
    if (!accountByBot.has(key) || acc.enabled) {
      accountByBot.set(key, acc);
    }
  }

  const bindings: WorldBindingRecord[] = rawBindings.map((b) => {
    const acc = accountByBot.get(`${b.platform}:${b.botId}`);
    const accGranularity = acc
      ? (acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity))
      : "per_channel";
    const accSessionId = acc
      ? (acc.accountSessionId ??
          (typeof acc.config.accountSessionId === "string" && acc.config.accountSessionId.trim() !== ""
            ? acc.config.accountSessionId.trim()
            : undefined))
      : undefined;
    const isPassThrough = Boolean(
      b.enabled && acc && accGranularity === "per_account" && accSessionId && b.sessionId !== accSessionId,
    );
    return {
      ...b,
      ...(isPassThrough ? { isPassThrough: true } : {}),
      compatibility: evaluateCompatibility(deps, {
        platform: b.platform,
        scopeKey: b.scopeKey,
        chatKind: b.chatKind,
        topicLabel: b.topicLabel,
        on: b.on,
        observe: b.observe,
        back: b.back,
      }),
    };
  });
  const approvals = deps.worldState.listApprovals();
  const cursors = deps.worldState.listCursors();
  const cursorsByScope = new Map<string, WorldCursorRecord[]>();
  for (const cur of cursors) {
    const list = cursorsByScope.get(cur.scopeKey) ?? [];
    list.push(cur);
    cursorsByScope.set(cur.scopeKey, list);
  }
  const policies = new Map(
    deps.messagingHistory.listPolicies().map((p) => [p.scopeKey, p]),
  );

  // Build unified bot catalog from World accounts, World bindings, and legacy messaging bindings.
  const botMap = new Map<string, WorldBotInfo>();
  const botKey = (platform: WorldPlatform, botId: string) => `${platform}:${botId}`;
  const legacyCredBots = new Set<string>();

  for (const acc of accounts) {
    const key = botKey(acc.platform, acc.botId);
    const controllers = deps.controller
      ? deps.controller.listBotControllers(acc.platform, acc.botId)
      : normalizeWorldControllers(acc.config.controllers);
    const recentSpeakers = deps.controller
      ? deps.controller.listBotRecentSpeakers(acc.platform, acc.botId)
      : deps.worldState
          .listRecentSpeakers({ platform: acc.platform, botId: acc.botId })
          .map((sp) => ({
            ...sp,
            isTrusted: controllers.some((c) => c.senderId === sp.senderId),
          }));
    const sessionGranularity =
      acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity);
    const groupJoinPolicy: WorldGroupJoinPolicy =
      acc.groupJoinPolicy ?? normalizeWorldGroupJoinPolicy(acc.config.groupJoinPolicy);
    const accountSessionId =
      acc.accountSessionId ??
      (typeof acc.config.accountSessionId === "string" && acc.config.accountSessionId.trim() !== ""
        ? acc.config.accountSessionId.trim()
        : undefined);
    botMap.set(key, {
      botId: acc.botId,
      accountName: acc.name,
      platform: acc.platform,
      platformLabel: PLATFORM_LABELS[acc.platform],
      label: acc.botLabel || `${PLATFORM_LABELS[acc.platform]} 机器人`,
      state: acc.enabled ? "connected" : "disconnected",
      statusLabel: acc.enabled ? "已就绪" : "已停用",
      hint: acc.autoSession
        ? sessionGranularity === "per_account"
          ? `已开启整号共享单一对话（目标助手：${acc.agentId}，回复严格回原渠道）。${PLATFORM_HINTS[acc.platform]}`
          : `已开启自动按群建会话（目标助手：${acc.agentId}）。${PLATFORM_HINTS[acc.platform]}`
        : PLATFORM_HINTS[acc.platform],
      autoSession: acc.autoSession,
      sessionGranularity,
      groupJoinPolicy,
      turnProgressMode: deps.controller
        ? deps.controller.getAccountTurnProgressMode(acc.platform, acc.botId)
        : normalizeWorldTurnProgressMode(acc.turnProgressMode ?? acc.config.turnProgressMode),
      ...(accountSessionId ? { accountSessionId } : {}),
      agentId: acc.agentId,
      scopeCount: 0,
      controllers,
      recentSpeakers,
      memberToolPolicy: deps.controller
        ? deps.controller.getMemberToolPolicy(acc.platform, acc.botId)
        : normalizeWorldMemberToolPolicy(acc.config.memberToolPolicy),
    });
  }

  for (const legacy of deps.messagingRepo?.listAll() ?? []) {
    if (!isWorldPlatform(legacy.channel)) continue;
    const key = botKey(legacy.channel, legacy.accountId);
    if (legacyRowHasCredentials(legacy.channel, legacy.config)) {
      legacyCredBots.add(key);
    }
    const runtime = deps.messaging?.statusOf(legacy.sessionId, legacy.channel);
    const mapped = friendlyBotState(runtime?.state, legacy.enabled);
    const existing = botMap.get(key);
    if (!existing) {
      botMap.set(key, {
        botId: legacy.accountId,
        platform: legacy.channel,
        platformLabel: PLATFORM_LABELS[legacy.channel],
        label: `${PLATFORM_LABELS[legacy.channel]} (${legacy.accountId})`,
        state: mapped.state,
        statusLabel: mapped.statusLabel,
        hint: PLATFORM_HINTS[legacy.channel],
        autoSession: false,
        scopeCount: 0,
      });
    } else if (runtime?.state === "connected") {
      existing.state = "connected";
      existing.statusLabel = "已连接";
    } else if (runtime?.state === "error") {
      existing.state = "attention";
      existing.statusLabel = "需要检查配置";
    }
  }

  // Group bindings by scopeKey to construct the World resource tree nodes.
  const scopeMap = new Map<string, WorldScopeNode>();

  for (const b of bindings) {
    const bKey = botKey(b.platform, b.botId);
    if (!botMap.has(bKey)) {
      botMap.set(bKey, {
        botId: b.botId,
        platform: b.platform,
        platformLabel: PLATFORM_LABELS[b.platform],
        label: `${PLATFORM_LABELS[b.platform]} (${b.botId})`,
        state: b.enabled ? "connected" : "configured",
        statusLabel: b.enabled ? "已就绪" : "已暂停",
        hint: PLATFORM_HINTS[b.platform],
        autoSession: false,
        scopeCount: 0,
      });
    }

    const policy = policies.get(b.scopeKey);
    const localHistoryEnabled = policy ? policy.retain : b.retainHistory;
    const localHistoryCount = deps.messagingHistory.countScope(b.scopeKey);

    let node = scopeMap.get(b.scopeKey);
    if (!node) {
      const proactiveSend = b.back === "send" || (b.platform !== "qq" && b.platform !== "wechat" && b.back !== "off");
      const observeAll = b.on === "all" || b.observe;
      const mentionOnly = b.on === "mention" && !b.observe;
      node = {
        scopeKey: b.scopeKey,
        botId: b.botId,
        platform: b.platform,
        platformLabel: PLATFORM_LABELS[b.platform],
        chatKind: b.chatKind,
        chatLabel: b.chatLabel,
        ...(b.topicLabel ? { topicLabel: b.topicLabel } : {}),
        statusLabel: b.enabled ? "已挂载" : "已暂停",
        hint: localHistoryEnabled
          ? `已开启本机局部历史（当前缓存 ${localHistoryCount} 条），仅保留本机收发记录。`
          : "本地历史默认关闭；如需在会话中回顾上下文，可手动开启本机记录。",
        capabilities: {
          mentionOnly,
          observeAll,
          proactiveSend,
          localHistoryEnabled,
          localHistoryCount,
        },
        boundSessionIds: [],
        bindingNames: [],
        ...(b.compatibility ? { compatibility: b.compatibility } : {}),
      };
      scopeMap.set(b.scopeKey, node);
    } else {
      if (b.on === "all" || b.observe) {
        node.capabilities.observeAll = true;
        node.capabilities.mentionOnly = false;
      }
      if (b.back === "send") node.capabilities.proactiveSend = true;
      if (localHistoryEnabled) node.capabilities.localHistoryEnabled = true;
      if (b.compatibility) {
        node.compatibility = mergeCompatibility(node.compatibility, b.compatibility);
      }
    }

    if (!node.boundSessionIds.includes(b.sessionId)) {
      node.boundSessionIds.push(b.sessionId);
    }
    if (!node.bindingNames.includes(b.name)) {
      node.bindingNames.push(b.name);
    }
  }

  // Merge auto-discovered unbound scopes into the tree (safe default whitelist).
  const discoveredScopes = deps.worldState
    .listDiscoveredScopes()
    .filter((d) => !scopeMap.has(d.scopeKey));

  for (const d of discoveredScopes) {
    const bKey = botKey(d.platform, d.botId);
    if (!botMap.has(bKey)) {
      botMap.set(bKey, {
        botId: d.botId,
        platform: d.platform,
        platformLabel: PLATFORM_LABELS[d.platform],
        label: `${PLATFORM_LABELS[d.platform]} (${d.botId})`,
        state: "connected",
        statusLabel: "已就绪",
        hint: PLATFORM_HINTS[d.platform],
        autoSession: false,
        scopeCount: 0,
      });
    }
    const policy = policies.get(d.scopeKey);
    const count = deps.messagingHistory.countScope(d.scopeKey);
    scopeMap.set(d.scopeKey, {
      scopeKey: d.scopeKey,
      botId: d.botId,
      platform: d.platform,
      platformLabel: PLATFORM_LABELS[d.platform],
      chatKind: d.chatKind,
      chatLabel: d.chatLabel,
      ...(d.topicLabel ? { topicLabel: d.topicLabel } : {}),
      statusLabel: "刚发现 · 待绑定",
      hint: d.whitelistHint,
      capabilities: {
        mentionOnly: d.platform === "qq",
        observeAll: false,
        proactiveSend: d.platform !== "qq" && d.platform !== "wechat",
        localHistoryEnabled: Boolean(policy?.retain),
        localHistoryCount: count,
      },
      boundSessionIds: [],
      bindingNames: [],
      discovered: true,
      lastSeenAt: d.lastSeenAt,
      ...(d.firstMessagePreview ? { firstMessagePreview: d.firstMessagePreview } : {}),
      whitelistHint: d.whitelistHint,
    });
  }

  // Also include any scope that has an explicit history policy even if currently unbound.
  for (const [scopeKey, policy] of policies.entries()) {
    if (scopeMap.has(scopeKey)) continue;
    const parts = scopeKey.split("/");
    const rawPlatform = parts[0];
    const platform: WorldPlatform = isWorldPlatform(rawPlatform) ? rawPlatform : "qq";
    const botId = parts[1] || "default";
    const isGithubRepoScope =
      platform === "github" &&
      (parts[2] === "repo" || parts[2] === "group") &&
      Boolean(parts[3]) &&
      Boolean(parts[4]);
    const chatKind: WorldChatKind = parts[2] === "private" || parts[2] === "dm" ? "private" : "group";
    const chatLabel = isGithubRepoScope
      ? `${parts[3]}/${parts[4]}`
      : parts[3] || (chatKind === "private" ? "私聊" : "群聊");
    const topicLabel = isGithubRepoScope
      ? (parts[5] === "issue" ||
          parts[5] === "pr" ||
          parts[5] === "discussion" ||
          parts[5] === "thread" ||
          parts[5] === "topic") &&
        parts[6]
        ? parts[5] === "discussion"
          ? `Discussion #${parts[6]}`
          : `#${parts[6]}`
        : undefined
      : (parts[4] === "topic" || parts[4] === "thread") && parts[5]
        ? parts[5]
        : undefined;
    const count = deps.messagingHistory.countScope(scopeKey);
    const bKey = botKey(platform, botId);
    if (!botMap.has(bKey)) {
      botMap.set(bKey, {
        botId,
        platform,
        platformLabel: PLATFORM_LABELS[platform],
        label: `${PLATFORM_LABELS[platform]} (${botId})`,
        state: "configured",
        statusLabel: "已配置",
        hint: PLATFORM_HINTS[platform],
        autoSession: false,
        scopeCount: 0,
      });
    }
    scopeMap.set(scopeKey, {
      scopeKey,
      botId,
      platform,
      platformLabel: PLATFORM_LABELS[platform],
      chatKind,
      chatLabel,
      ...(topicLabel ? { topicLabel } : {}),
      statusLabel: "未挂载会话",
      hint: policy.retain
        ? `尚未关联会话，当前缓存 ${count} 条本机记录。`
        : "尚未关联会话，可点击一键关联或新建会话。",
      capabilities: {
        mentionOnly: platform === "qq",
        observeAll: false,
        proactiveSend: platform !== "qq" && platform !== "wechat",
        localHistoryEnabled: policy.retain,
        localHistoryCount: count,
      },
      boundSessionIds: [],
      bindingNames: [],
    });
  }

  for (const scope of scopeMap.values()) {
    const bot = botMap.get(botKey(scope.platform, scope.botId));
    if (bot) bot.scopeCount += 1;
  }

  const runtime = deps.controller?.status();
  if (runtime?.online) {
    for (const r of runtime.activeReceivers) {
      const bot = botMap.get(botKey(r.platform, r.botId));
      if (bot && r.connection === "ready") {
        bot.state = "connected";
        bot.statusLabel = r.viaWorldRuntime ? "运行时在线" : "已就绪";
      }
    }
  }

  const diagnosticsByBot: Record<string, WorldDiagnosticResult> = {};
  for (const [k, v] of fallbackState.diagnostics.entries()) {
    diagnosticsByBot[k] = v;
  }
  if (deps.controller) {
    Object.assign(diagnosticsByBot, deps.controller.getDiagnosticsByBot());
  }

  for (const [key, bot] of botMap.entries()) {
    bot.hasCredentials = Boolean(
      deps.controller?.hasBotCredentials(bot.platform, bot.botId) ||
        fallbackState.credentialPresence.get(key) ||
        legacyCredBots.has(key),
    );
    const diag = diagnosticsByBot[key];
    if (diag) {
      bot.lastDiagnostic = diag;
    }
    if (deps.controller) {
      const ts = deps.controller.getTransportStatus(bot.platform, bot.botId);
      bot.transportMode = ts.mode;
      bot.transportState = ts.state;
      bot.transportLabel = ts.stateLabel;
      bot.reconnectAttempts = ts.reconnectAttempts;
      if (ts.identityLabel) {
        bot.identityLabel = ts.identityLabel;
      }
      if (ts.lastError) {
        bot.lastTransportError = ts.lastError;
      }
      if (ts.mode === "live") {
        if (ts.state === "connected") {
          bot.state = "connected";
          bot.statusLabel = "实时在线";
        } else if (ts.state === "connecting" || ts.state === "reconnecting") {
          bot.state = "configured";
          bot.statusLabel = ts.stateLabel;
        } else if (ts.state === "error") {
          bot.state = "attention";
          bot.statusLabel = ts.stateLabel;
        }
      }
    }
  }

  const deliveries = deps.controller?.getDeliveries({ limit: 30 }) ?? [];
  const setupGuides = deps.controller ? deps.controller.getSetupGuides() : getSetupGuides();
  const scopes = [...scopeMap.values()];

  const primaryBindingByScope = new Map<string, WorldBindingRecord>();
  for (const b of bindings) {
    const existing = primaryBindingByScope.get(b.scopeKey);
    if (!existing || (!existing.enabled && b.enabled)) {
      primaryBindingByScope.set(b.scopeKey, b);
    }
  }

  for (const scope of scopes) {
    const primaryBinding = primaryBindingByScope.get(scope.scopeKey);
    const livePerms = deps.controller?.getScopePlatformPermissions(scope.scopeKey);
    if (livePerms) {
      scope.platformPermissions = livePerms;
    }
    scope.capabilityMatrix = deps.controller
      ? deps.controller.buildScopeCapabilityMatrix({
          platform: scope.platform,
          chatKind: scope.chatKind,
          ...(scope.topicLabel ? { topicLabel: scope.topicLabel } : {}),
          capabilities: scope.capabilities,
          ...(primaryBinding ? { binding: primaryBinding } : {}),
          ...(livePerms ? { platformPermissions: livePerms } : {}),
        })
      : buildScopeCapabilityMatrix({
          platform: scope.platform,
          chatKind: scope.chatKind,
          ...(scope.topicLabel ? { topicLabel: scope.topicLabel } : {}),
          capabilities: scope.capabilities,
          ...(primaryBinding ? { binding: primaryBinding } : {}),
        });
    scope.isolation = computeScopeIsolation(scope.scopeKey, bindings, scopes);
    scope.promptExamples = deps.controller
      ? deps.controller.getScopePromptExamples(scope.platform, scope.chatLabel)
      : getScopePromptExamples(scope.platform, scope.chatLabel);
    if (bindings.some((b) => b.scopeKey === scope.scopeKey && b.isPassThrough === true)) {
      scope.isPassThrough = true;
    }
    const scopeCursors = cursorsByScope.get(scope.scopeKey);
    if (scopeCursors && scopeCursors.length > 0) {
      scope.cursors = scopeCursors;
    }
  }

  for (const b of bindings) {
    b.isolation =
      scopeMap.get(b.scopeKey)?.isolation ??
      computeScopeIsolation(b.scopeKey, bindings, scopes);
  }

  const recentActivity = deps.controller?.getRecentActivity({ limit: 25 }) ?? [];
  const pendingOwners = deps.controller
    ? deps.controller.listPendingOwnerClaims()
    : computeFallbackPendingOwnerClaims(deps.worldState);
  const filters = deps.controller
    ? deps.controller.listPersistedFilters()
    : deps.worldState.listHookFilters();
  const workers = deps.controller
    ? deps.controller.listWorkerRuns()
    : deps.worldState.listWorkerRuns();
  const questions = deps.controller
    ? deps.controller.listQuestions()
    : deps.worldState.listQuestions();

  return {
    bots: [...botMap.values()],
    scopes,
    bindings,
    accounts,
    approvals,
    ...(runtime ? { runtime } : {}),
    deliveries,
    setupGuides,
    discoveredScopes,
    diagnosticsByBot,
    recentActivity,
    cursors,
    pendingOwners,
    filters,
    workers,
    questions,
  };
}

// ---- Consolidated Fallback & Webhook Route Helpers ----

export function listAccountControllersAndSpeakers(deps: WorldRouteDeps, account: WorldAccountRecord) {
  const controllers = deps.controller
    ? deps.controller.listBotControllers(account.platform, account.botId)
    : normalizeWorldControllers(account.config.controllers);
  const recentSpeakers = deps.controller
    ? deps.controller.listBotRecentSpeakers(account.platform, account.botId)
    : deps.worldState
        .listRecentSpeakers({ platform: account.platform, botId: account.botId })
        .map((sp) => ({
          ...sp,
          isTrusted: controllers.some((ctrl) => ctrl.senderId === sp.senderId),
        }));
  return { controllers, recentSpeakers };
}

export function patchAccountConfigFallback(
  worldState: WorldState,
  name: string,
  updater: (account: WorldAccountRecord) => Record<string, unknown>,
): WorldAccountRecord {
  const account = worldState.findAccount(name);
  if (!account) {
    throw new HttpError(404, "world_account_not_found", `未找到机器人账号「${name}」。`);
  }
  return worldState.upsertAccount({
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
    config: updater(account),
  });
}

export function diagnoseAccountFallback(
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
  testReq: WorldAccountTestRequest,
  legacyHasCreds: boolean,
): WorldDiagnosticResult {
  const key = `${testReq.platform}:${testReq.botId}`;
  const hasCredentials = fallbackState.credentialPresence.get(key) === true || legacyHasCreds;
  const receiverReady = deps.worldState
    .listAccounts()
    .some((a) => a.enabled && a.platform === testReq.platform && a.botId === testReq.botId);
  const hasBindings = deps.worldState
    .listBindings()
    .some((b) => b.enabled && b.platform === testReq.platform && b.botId === testReq.botId);
  const discoveredCount = deps.worldState
    .listDiscoveredScopes()
    .filter((d) => d.platform === testReq.platform && d.botId === testReq.botId).length;
  const result = diagnoseBotSetupFallback(testReq, {
    hasCredentials,
    receiverReady,
    hasBindings,
    discoveredCount,
  });
  fallbackState.diagnostics.set(key, result);
  return result;
}

export function buildFallbackAuthAccounts(
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
): WorldAuthAccountSummary[] {
  return deps.worldState.listAccounts().map((acc) => {
    const key = `${acc.platform}:${acc.botId}`;
    const legacyHasCreds = (deps.messagingRepo?.listAll() ?? []).some(
      (row) =>
        row.channel === acc.platform &&
        row.accountId === acc.botId &&
        legacyRowHasCredentials(row.channel, row.config),
    );
    const hasCredentials = Boolean(fallbackState.credentialPresence.get(key) || legacyHasCreds);
    const controllers = normalizeWorldControllers(acc.config.controllers);
    const sessionGranularity =
      acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity);
    return {
      name: acc.name,
      platform: acc.platform,
      platformLabel: PLATFORM_LABELS[acc.platform],
      botId: acc.botId,
      botLabel: acc.botLabel,
      enabled: acc.enabled,
      hasCredentials,
      connected: false,
      transportState: "disconnected",
      controllerCount: controllers.length,
      sessionGranularity,
    };
  });
}

export function purgeFallbackOneTimeTokens(fallbackState: RouteFallbackState): void {
  const now = Date.now();
  for (const [k, v] of fallbackState.oneTimeAuthTokens.entries()) {
    if (now >= v.expiresAtMs) fallbackState.oneTimeAuthTokens.delete(k);
  }
}

export function createFallbackOneTimeToken(
  fallbackState: RouteFallbackState,
  platform: WorldPlatform,
  serverUrl: string,
): WorldOneTimeAuthSubmit {
  purgeFallbackOneTimeTokens(fallbackState);
  const code = randomBytes(24).toString("base64url");
  const createdAtMs = Date.now();
  const expiresAtMs = createdAtMs + FALLBACK_ONETIME_AUTH_TTL_MS;
  fallbackState.oneTimeAuthTokens.set(code, { platform, createdAtMs, expiresAtMs });
  return {
    code,
    platform,
    platformLabel: PLATFORM_LABELS[platform],
    url: `${serverUrl.replace(/\/+$/, "")}/api/world/auth/onetime/${code}`,
    expiresAt: new Date(expiresAtMs).toISOString(),
    securityNotice:
      "一次性本机安全提交链接（5 分钟内有效，提交一次后立即失效）。凭证将直接写入本机保险库，绝不经过聊天记录或大模型上下文。",
  };
}

export function peekFallbackOneTimeToken(
  fallbackState: RouteFallbackState,
  code: string,
): { platform: WorldPlatform; expiresAtMs: number } | null {
  purgeFallbackOneTimeTokens(fallbackState);
  const found = fallbackState.oneTimeAuthTokens.get(code);
  return found && Date.now() < found.expiresAtMs ? found : null;
}

export function consumeFallbackOneTimeToken(
  fallbackState: RouteFallbackState,
  code: string,
): { platform: WorldPlatform; expiresAtMs: number } | null {
  purgeFallbackOneTimeTokens(fallbackState);
  const found = fallbackState.oneTimeAuthTokens.get(code);
  if (!found) return null;
  fallbackState.oneTimeAuthTokens.delete(code);
  return Date.now() < found.expiresAtMs ? found : null;
}

export function respondApprovalGuardedOutcome(
  c: Context<AppEnv>,
  outcome: WorldResolveGuardedOutcome | ResolveApprovalGuardedResult,
) {
  if (outcome.status === "not_found") {
    throw new HttpError(404, "world_approval_not_found", "未找到对应的审批请求。");
  }
  if (outcome.status === "duplicate") {
    const effect =
      "effect" in outcome
        ? outcome.effect
        : "cachedEffect" in outcome
          ? outcome.cachedEffect
          : undefined;
    return c.json({
      approval: outcome.approval,
      ...(effect ? { effect } : {}),
      duplicate: true,
      guardStatus: "duplicate",
    });
  }
  if (outcome.status === "stale_view" || outcome.status === "already_resolved") {
    const currentViewVersion =
      outcome.status === "stale_view"
        ? outcome.currentViewVersion
        : (outcome.approval.viewVersion ?? 1);
    return c.json(
      {
        error: {
          code: outcome.status,
          message: outcome.reason,
          details: {
            currentViewVersion: String(currentViewVersion),
            status: outcome.approval.status,
          },
        },
        approval: outcome.approval,
      },
      409,
    );
  }
  const effect = "effect" in outcome ? outcome.effect : undefined;
  return c.json({
    approval: outcome.approval,
    ...(effect ? { effect } : {}),
    duplicate: false,
    guardStatus: "accepted",
  });
}

export function fallbackSplitScopeIndependent(worldState: WorldState, scopeKey: string) {
  const scopeBindings = worldState.listBindings().filter((b) => b.scopeKey === scopeKey);
  if (scopeBindings.length === 0) {
    throw new HttpError(404, "world_scope_not_bound", "未找到该聊天的挂载记录，请先为它关联对话。");
  }
  const anchor = scopeBindings.find((b) => b.enabled) ?? scopeBindings[0]!;
  const previousSessionId = anchor.sessionId;
  const newSessionId = `sess_indep_${randomUUID().slice(0, 10)}`;
  let updatedPrimary: WorldBindingRecord = { ...anchor, sessionId: newSessionId };
  for (const b of scopeBindings) {
    const patched = worldState.patchBinding(b.name, { sessionId: newSessionId });
    if (patched && b.name === anchor.name) updatedPrimary = patched;
  }
  return {
    binding: updatedPrimary,
    newSessionId,
    previousSessionId,
    summary: `已为「${anchor.chatLabel}」创建全新独立对话，后续发言将与其它群完全隔离（原对话记录已完整保留）。`,
  };
}

export function fallbackRequestCrossGroupShare(
  worldState: WorldState,
  scopeKey: string,
  targetScopeKey: string | undefined,
  requestedBy: string,
) {
  const allBindings = worldState.listBindings();
  const findScope = (key: string) =>
    allBindings.find((b) => b.enabled && b.scopeKey === key) ??
    allBindings.find((b) => b.scopeKey === key);
  const sourceBinding = findScope(scopeKey);
  if (!sourceBinding) {
    throw new HttpError(404, "world_scope_not_bound", "未找到该群聊的挂载记录，请先为它关联对话。");
  }
  if (sourceBinding.chatKind !== "group") {
    throw new HttpError(400, "world_private_share_forbidden", "私聊会话严格隔离，不允许参与跨群共享。");
  }
  let targetBinding: WorldBindingRecord | undefined;
  if (targetScopeKey) {
    if (targetScopeKey === scopeKey) {
      throw new HttpError(400, "world_same_scope_share", "源群与目标群不能是同一个群聊。");
    }
    targetBinding = findScope(targetScopeKey);
    if (!targetBinding) {
      throw new HttpError(404, "world_target_scope_not_found", "未找到目标群聊的挂载记录，请先为目标群关联对话。");
    }
    if (targetBinding.chatKind !== "group") {
      throw new HttpError(400, "world_private_share_forbidden", "目标聊天为私聊，私聊会话绝不参与跨群共享。");
    }
  } else {
    const others = allBindings.filter((b) => b.enabled && b.chatKind === "group" && b.scopeKey !== scopeKey);
    targetBinding =
      others.find((b) => b.platform === sourceBinding.platform && b.botId === sourceBinding.botId) ?? others[0];
  }
  const approval = worldState.createApproval({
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
    requestedBy,
    payload: {
      sourceBindingName: sourceBinding.name,
      ...(targetBinding ? { targetBindingName: targetBinding.name } : {}),
      platform: sourceBinding.platform,
      botId: sourceBinding.botId,
    },
  });
  return { approval };
}

export function fallbackResolveQuestion(
  worldState: WorldState,
  id: string,
  input: { optionId?: string; text?: string; answeredBy: string },
) {
  const q = worldState.findQuestion(id);
  if (!q) {
    throw new HttpError(404, "question_not_found", `未找到编号为「${id}」的交互式提问。`);
  }
  if (q.status === "answered") {
    return {
      ok: true,
      duplicate: true,
      status: "duplicate",
      question: q,
      summary: `该提问已完成作答（${q.answerText ?? q.selectedOptionId ?? ""}）。`,
    };
  }
  if (q.status === "expired" || q.status === "cancelled") {
    throw new HttpError(409, `question_${q.status}`, "该提问已失效，无法作答。");
  }
  const expMs = Date.parse(q.expiresAt);
  if (Number.isFinite(expMs) && Date.now() > expMs) {
    worldState.upsertQuestion({ ...q, status: "expired" });
    throw new HttpError(409, "question_expired", "该提问已过期，无法继续作答。");
  }
  const matched =
    (input.optionId
      ? q.options.find(
          (o) => o.id === input.optionId || o.id.toLowerCase() === input.optionId!.toLowerCase(),
        )
      : undefined) ??
    (input.text
      ? (() => {
          const num = /^(\d{1,2})$/.exec(input.text!);
          if (num) {
            const idx = Number(num[1]) - 1;
            if (idx >= 0 && idx < q.options.length) return q.options[idx];
          }
          const lower = input.text!.toLowerCase();
          return q.options.find(
            (o) => o.id.toLowerCase() === lower || o.label.trim().toLowerCase() === lower,
          );
        })()
      : undefined);
  if (!matched) {
    throw badRequest("未匹配到有效选项。");
  }
  const updated = worldState.upsertQuestion({
    ...q,
    status: "answered",
    selectedOptionId: matched.id,
    answerText: matched.label,
    answeredBy: input.answeredBy,
  });
  return {
    ok: true,
    status: "answered",
    question: updated,
    summary: `已确认选择「${matched.label}」。`,
  };
}

export function fallbackListActiveSessions(worldState: WorldState, accountName?: string) {
  const accounts = worldState.listAccounts();
  const accountByBot = new Map(accounts.map((a) => [`${a.platform}:${a.botId}`, a]));
  const targetAccount = accountName ? worldState.findAccount(accountName) : undefined;
  const workers = worldState.listWorkerRuns();
  const enabled = worldState.listBindings().filter((b) => {
    if (!b.enabled) return false;
    if (accountName) {
      if (!targetAccount) return false;
      return b.platform === targetAccount.platform && b.botId === targetAccount.botId;
    }
    return true;
  });
  const sessions = enabled.map((b) => {
    const acc = accountByBot.get(`${b.platform}:${b.botId}`);
    const gran = acc
      ? (acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity))
      : "per_channel";
    const accSessionId = acc
      ? (acc.accountSessionId ??
          (typeof acc.config.accountSessionId === "string" ? acc.config.accountSessionId : undefined))
      : undefined;
    const worker = workers.find((w) => w.sessionId === b.sessionId || w.scopeKey === b.scopeKey);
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
      isPassThrough: Boolean(acc && gran === "per_account" && accSessionId && b.sessionId !== accSessionId),
      activeTurn: false,
      ...(worker
        ? {
            workerStatus: worker.status,
            ...(worker.branch ? { workerBranch: worker.branch } : {}),
            ...(worker.prUrl ? { prUrl: worker.prUrl } : {}),
          }
        : {}),
    };
  });
  return {
    sessions,
    activeWorkerCount: workers.filter((w) => w.status === "running").length,
    maxConcurrentWorkers: 3,
    queuedDispatchCount: 0,
  };
}

export function fallbackClaimFirstOwner(
  worldState: WorldState,
  input: {
    platform: WorldPlatform;
    botId: string;
    senderId: string;
    label?: string;
    bindPrivateChat?: boolean;
  },
) {
  const matchingAccounts = worldState
    .listAccounts()
    .filter((a) => a.platform === input.platform && a.botId === input.botId);
  const account = matchingAccounts.find((a) => a.enabled) ?? matchingAccounts[0];
  if (!account) {
    throw new HttpError(
      404,
      "world_account_not_found",
      `未找到机器人账号（${input.platform}:${input.botId}）。`,
    );
  }
  const recentSpeaker = worldState
    .listRecentSpeakers({ platform: input.platform, botId: input.botId })
    .find((sp) => sp.senderId === input.senderId);
  const effectiveLabel = input.label || recentSpeaker?.senderLabel;
  const existingControllers = normalizeWorldControllers(account.config.controllers);
  const controller = {
    senderId: input.senderId,
    ...(effectiveLabel ? { label: effectiveLabel } : {}),
    ...(recentSpeaker?.scopeKey ? { sourceScopeKey: recentSpeaker.scopeKey } : {}),
    ...(recentSpeaker?.chatLabel ? { sourceChatLabel: recentSpeaker.chatLabel } : {}),
    grantedAt: new Date().toISOString(),
  };
  patchAccountConfigFallback(worldState, account.name, (acc) => ({
    ...acc.config,
    controllers: [
      ...existingControllers.filter((item) => item.senderId !== input.senderId),
      controller,
    ],
  }));

  let binding: WorldBindingRecord | undefined;
  let sessionId: string | undefined;
  if (input.bindPrivateChat !== false) {
    const privateScopeKey = `${input.platform}/${input.botId}/private/${input.senderId}`;
    const existingPrivate = worldState
      .listBindings()
      .find((b) => b.enabled && b.scopeKey === privateScopeKey);
    if (existingPrivate) {
      binding = existingPrivate;
      sessionId = existingPrivate.sessionId;
    } else {
      sessionId = `sess_owner_${sanitizeSlug(`${input.platform}-${input.botId}`)}`;
      binding = worldState.upsertBinding({
        name: sanitizeSlug(
          `owner-${input.platform}-${input.botId.slice(-8)}-${input.senderId.slice(-6)}`,
        ),
        scopeKey: privateScopeKey,
        sessionId,
        botId: input.botId,
        platform: input.platform,
        chatKind: "private",
        chatLabel: effectiveLabel
          ? `${effectiveLabel}（主人私聊）`
          : `${PLATFORM_LABELS[input.platform]} 主人私聊`,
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
      worldState.deleteDiscoveredScope(privateScopeKey);
    }
  }
  return {
    ok: true,
    accountName: account.name,
    controller,
    ...(binding ? { binding } : {}),
    ...(sessionId ? { sessionId } : {}),
    summary: binding
      ? `已将「${effectiveLabel || input.senderId}」设为可信主人并自动绑定私聊会话（${sessionId}）。`
      : `已将「${effectiveLabel || input.senderId}」设为可信主人。`,
  };
}

// ---- Real-Time GitHub Webhook Handler (HMAC-SHA256 + Delivery Idempotency) ----

const webhookDeliveryCaches = new WeakMap<WorldState, GitHubWebhookDeliveryCache>();

function getWebhookDeliveryCache(worldState: WorldState): GitHubWebhookDeliveryCache {
  let cache = webhookDeliveryCaches.get(worldState);
  if (!cache) {
    cache = new GitHubWebhookDeliveryCache(2_000);
    webhookDeliveryCaches.set(worldState, cache);
  }
  return cache;
}

export async function handleGitHubWebhookRequest(c: Context<AppEnv>, deps: WorldRouteDeps) {
  // Always read raw text BEFORE JSON.parse so HMAC-SHA256 verifies exact raw bytes!
  const rawBody = await c.req.text();
  const accountName = safeDecodeParam(c.req.param("accountName") ?? "").trim();
  const account =
    deps.worldState.findAccount(accountName) ??
    deps.worldState
      .listAccounts()
      .find((a) => a.platform === "github" && (a.name === accountName || a.botId === accountName));

  if (!account || account.platform !== "github") {
    return c.json(
      {
        ok: false,
        code: "invalid_webhook_signature",
        error: "GitHub Webhook 签名校验失败或账号未配置。",
      },
      401,
    );
  }

  const webhookSecret =
    deps.webhookSecrets?.get(`account:${account.name}`) ??
    deps.webhookSecrets?.get(`${account.platform}:${account.botId}`) ??
    deps.webhookSecrets?.get(account.name) ??
    getWebhookSecret(deps.worldState, {
      platform: "github",
      botId: account.botId,
      accountName: account.name,
      credentialStorePath: deps.credentialStorePath,
    });

  const signatureHeader = c.req.header("x-hub-signature-256") ?? c.req.header("X-Hub-Signature-256");
  if (!webhookSecret || !verifyGitHubWebhookSignature(rawBody, signatureHeader, webhookSecret)) {
    return c.json(
      {
        ok: false,
        code: "invalid_webhook_signature",
        error: "GitHub Webhook HMAC-SHA256 签名无效或未配置 Webhook 密钥。",
      },
      401,
    );
  }

  let payload: Record<string, unknown> = {};
  if (rawBody.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json({ ok: false, code: "invalid_payload", error: "Webhook 请求体必须为 JSON 对象。" }, 400);
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, code: "invalid_json", error: "Webhook 请求体 JSON 解析失败。" }, 400);
    }
  }

  const eventName = (c.req.header("x-github-event") ?? c.req.header("X-GitHub-Event") ?? "").trim();
  const deliveryId =
    (c.req.header("x-github-delivery") ?? c.req.header("X-GitHub-Delivery") ?? "").trim() ||
    undefined;

  if (eventName.toLowerCase() === "ping") {
    const zen = typeof payload.zen === "string" ? payload.zen : undefined;
    return c.json(
      {
        ok: true,
        event: "ping",
        ...(zen ? { zen } : {}),
        ...(deliveryId ? { deliveryId } : {}),
      },
      200,
    );
  }

  const deliveryCache = getWebhookDeliveryCache(deps.worldState);
  const deliveryCheck = deliveryCache.checkAndRecord(deliveryId);
  if (deliveryCheck.duplicate) {
    return c.json(
      {
        ok: true,
        duplicate: true,
        ...(deliveryCheck.deliveryId ? { deliveryId: deliveryCheck.deliveryId } : {}),
      },
      200,
    );
  }

  const identityLabel = deps.controller?.getTransportStatus("github", account.botId).identityLabel;
  const botLoginMatch = identityLabel ? /^([A-Za-z0-9_-]+)(?:\[bot\])?/.exec(identityLabel) : null;
  const normalized = normalizeGitHubWebhookEvent({
    eventName,
    ...(deliveryId ? { deliveryId } : {}),
    payload,
    botId: account.botId,
    ...(botLoginMatch?.[1] ? { botLogin: botLoginMatch[1] } : {}),
  });

  if (normalized.kind === "ping") {
    return c.json({ ok: true, event: "ping", ...(normalized.zen ? { zen: normalized.zen } : {}) }, 200);
  }

  if (normalized.kind === "ignored") {
    return c.json(
      {
        ok: true,
        ...(deliveryId ? { deliveryId } : {}),
        ignored: true,
        ingested: false,
        reason: normalized.reason,
      },
      200,
    );
  }

  const { scopeKey, frame } = normalized.payload;
  if (!deps.controller) {
    return c.json(
      {
        ok: true,
        ...(deliveryId ? { deliveryId } : {}),
        scopeKey,
        ingested: false,
        reason: "controller_not_mounted",
      },
      200,
    );
  }

  const result = await deps.controller.ingestFrame({
    platform: "github",
    botId: account.botId,
    ...(scopeKey ? { scopeKey } : {}),
    frame,
  });

  return c.json(
    {
      ok: true,
      ...(deliveryId ? { deliveryId } : {}),
      scopeKey,
      ingested: true,
      result,
    },
    200,
  );
}
