/**
 * World Management HTTP API (`/api/world/...`) — Contract 2.
 *
 * Exposes:
 * - `GET /api/world/overview` — bots, scope tree with Chinese capability badges & plain-language hints,
 *   multi-to-many bindings, Agent-to-Bot account auto-session rules, and local approvals
 * - `GET /api/world/scopes/:scopeKey/messages` — persisted local history (`local_db`, partial)
 * - `DELETE /api/world/scopes/:scopeKey/messages` — purge persisted local history for one scope
 * - `POST /api/world/scopes/:scopeKey/history-policy` — toggle per-scope opt-in retention
 * - `POST /api/world/bindings`, `PATCH /api/world/bindings/:name`, `DELETE /api/world/bindings/:name`
 * - `POST /api/world/accounts`, `DELETE /api/world/accounts/:name`
 * - `GET /api/world/approvals`, `POST /api/world/approvals`, `POST /api/world/approvals/:id/resolve`
 */
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { Hono, type Context } from "hono";
import type { AppEnv } from "@prismshadow/penguin-library-http";
import { HttpError } from "@prismshadow/penguin-library-http";
import {
  badRequest,
  optionalBoolean,
  optionalString,
  readJson,
  requireString,
} from "@prismshadow/penguin-library-http/validate";
import type { MessagingBridge } from "./bridge.js";
import type { MessagingBindings, MessagingHistory, WorldState } from "./messaging.js";
import {
  buildWorldAuthChallenge,
  getWorldAuthChallengeKind,
  WorldControllerError,
  type WorldLiveController,
  type WorldProactiveSendAttachment,
} from "./world-live-controller.js";
import { getWorldGuideRecipes } from "./world-recipes.js";
import {
  buildScopeCapabilityMatrix,
  checkBindingCompatibility,
  computeScopeIsolation,
  diagnoseBotSetupFallback,
  evaluateExplain,
  getScopePromptExamples,
  getSetupGuides,
  PLATFORM_SETUP_GUIDES,
  type BindingCompatibilityInput,
} from "./world-capabilities.js";
import {
  normalizeWorldControllers,
  normalizeWorldGroupJoinPolicy,
  normalizeWorldMemberToolPolicy,
  normalizeWorldSessionGranularity,
  normalizeWorldTurnProgressMode,
  parseGitHubScopePath,
  type WorldAccountRecord,
  type WorldAccountTestRequest,
  type WorldApprovalKind,
  type WorldApprovalStatus,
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
  type WorldExplainRequest,
  type WorldGroupJoinPolicy,
  type WorldInboundFilterKind,
  type WorldMemberToolPolicy,
  type WorldMessagePart,
  type WorldOnMode,
  type WorldOneTimeAuthSubmit,
  type WorldOverviewResponse,
  type WorldPendingOwnerClaim,
  type WorldPlatform,
  type WorldQuestionOption,
  type WorldQuestionStatus,
  type WorldRuntimeStatus,
  type WorldScopeNode,
  type WorldSessionGranularity,
  type WorldTurnProgressMode,
} from "./world-vocabulary.js";

export interface WorldRouteDeps {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  messagingRepo?: Pick<MessagingBindings, "listAll"> & Partial<Pick<MessagingBindings, "upsert">>;
  messaging?: Pick<MessagingBridge, "statusOf">;
  controller?: WorldLiveController;
}

interface RouteFallbackState {
  credentialPresence: Map<string, boolean>;
  diagnostics: Map<string, WorldDiagnosticResult>;
  oneTimeAuthTokens: Map<string, { platform: WorldPlatform; createdAtMs: number; expiresAtMs: number }>;
}

const FALLBACK_ONETIME_AUTH_TTL_MS = 5 * 60_000;

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderOneTimeAuthFormHtml(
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

function renderOneTimeAuthGoneHtml(): string {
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

function renderOneTimeAuthResultHtml(input: {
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

function parseReposList(raw: unknown): string[] | undefined {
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

function parseCredentialsInput(raw: unknown): WorldAccountTestRequest["credentials"] | undefined {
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
  const repos = parseReposList(obj.repos);
  if (
    !appId &&
    !appSecret &&
    !token &&
    !botToken &&
    !installationId &&
    !privateKeyPath &&
    !privateKeyPem &&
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
    ...(repos ? { repos } : {}),
  };
}

function hasSecretCredential(creds?: WorldAccountTestRequest["credentials"]): boolean {
  if (!creds) return false;
  return Boolean(
    creds.appSecret ||
      creds.token ||
      creds.botToken ||
      creds.privateKeyPath ||
      creds.privateKeyPem,
  );
}

function legacyRowHasCredentials(channel: string, config: Record<string, unknown>): boolean {
  if (channel === "qq" || channel === "feishu") {
    return typeof config.appSecret === "string" && config.appSecret.trim().length > 0;
  }
  if (channel === "telegram" || channel === "wechat") {
    return typeof config.botToken === "string" && config.botToken.trim().length > 0;
  }
  return false;
}

function persistLegacyCredentials(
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

const PLATFORM_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub",
};

const PLATFORM_HINTS: Readonly<Record<WorldPlatform, string>> = {
  qq: "群聊中通过 @ 机器人触发回复；单次被动回复需在平台时间窗口内完成。",
  feishu: "长连接就绪后可在私聊或群聊中直接对话，支持 Markdown 卡片排版。",
  telegram: "若需群内全量观察，请在 @BotFather 中关闭群组隐私模式（/setprivacy → Disable）。",
  discord: "请确保已在开发者后台开启 Message Content Intent 并授予频道读取与回复权限。",
  wechat: "微信机器人受平台主动消息窗口限制，建议通过互动触发及时回复。",
  github: "配置 GitHub App（App ID、Installation ID、私钥与目标仓库）后，可在 Issue 与 PR 评论中实时响应并拉取上下文。",
};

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

function isWorldOnMode(v: unknown): v is WorldOnMode {
  return v === "off" || v === "mention" || v === "all";
}

function isWorldBackMode(v: unknown): v is WorldBackMode {
  return v === "off" || v === "reply" || v === "send";
}

function isWorldEmitMode(v: unknown): v is WorldEmitMode {
  return v === "final" || v === "each";
}

function isWorldChatKind(v: unknown): v is WorldChatKind {
  return v === "private" || v === "group";
}

function isWorldApprovalKind(v: unknown): v is WorldApprovalKind {
  return (
    v === "cross_group_share" ||
    v === "group_reopen" ||
    v === "file_send" ||
    v === "github_pr_merge"
  );
}

function isWorldExplainPreset(v: unknown): v is WorldExplainPreset {
  return (
    v === "plain_group" ||
    v === "mention_group" ||
    v === "rich_parts" ||
    v === "channel_button" ||
    v === "topic_button" ||
    v === "board_event"
  );
}

function isWorldDeliveryState(v: unknown): v is WorldDeliveryState {
  return (
    v === "waiting" ||
    v === "running_deferred" ||
    v === "delivered" ||
    v === "reply_expired" ||
    v === "blocked_target_changed" ||
    v === "uncertain"
  );
}

function evaluateCompatibility(
  deps: WorldRouteDeps,
  input: BindingCompatibilityInput,
): WorldCompatibilityResult {
  return deps.controller
    ? deps.controller.checkCompatibility(input)
    : checkBindingCompatibility(input);
}

function mergeCompatibility(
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

function safeDecodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

async function readOptionalJson(c: Context<AppEnv>): Promise<Record<string, unknown>> {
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

function rethrowControllerError(err: unknown): never {
  if (err instanceof WorldControllerError) {
    throw new HttpError(err.statusCode, err.code, err.message);
  }
  throw err;
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned || `item-${Date.now().toString(36)}`;
}

function friendlyBotState(
  state: string | undefined,
  enabled: boolean,
): { state: WorldBotInfo["state"]; statusLabel: string } {
  if (!enabled) return { state: "disconnected", statusLabel: "未开启" };
  if (state === "connected") return { state: "connected", statusLabel: "已连接" };
  if (state === "connecting") return { state: "configured", statusLabel: "连接中" };
  if (state === "error") return { state: "attention", statusLabel: "需要检查配置" };
  return { state: "configured", statusLabel: "已配置待激活" };
}

const AUTH_PLATFORMS_ORDER: readonly WorldPlatform[] = [
  "qq",
  "wechat",
  "telegram",
  "discord",
  "feishu",
  "github",
] as const;

function computeFallbackPendingOwnerClaims(worldState: WorldState): WorldPendingOwnerClaim[] {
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

function buildOverview(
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
    ? deps.controller.listPersistedInboundFilters()
    : deps.worldState.listInboundFilters();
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

/** Mounted at `/api/world`. */
export function worldRoutes(deps: WorldRouteDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    try {
      const origin = new URL(c.req.url).origin;
      if (origin && origin !== "null") {
        deps.controller?.observeServerOrigin(origin);
      }
    } catch {
      // ignore malformed request URL
    }
    await next();
  });
  const fallbackState: RouteFallbackState = {
    credentialPresence: new Map(),
    diagnostics: new Map(),
    oneTimeAuthTokens: new Map(),
  };

  app.get("/overview", (c) => c.json(buildOverview(deps, fallbackState)));

  // ---- Live World Runtime endpoints ----

  app.get("/runtime/status", (c) => {
    if (deps.controller) {
      return c.json(deps.controller.status());
    }
    const fallback: WorldRuntimeStatus = {
      online: false,
      startedAt: null,
      uptimeMs: 0,
      worldProtocolMajor: null,
      worldRuntimePath: null,
      worldFeatures: [],
      activeReceivers: [],
      bindingCount: deps.worldState.listBindings().length,
      accountCount: deps.worldState.listAccounts().length,
      inboundCount: 0,
      outboundCount: 0,
      lastEventAt: null,
      queuedDispatchCount: 0,
      activeWorkerCount: deps.worldState.listWorkerRuns({ status: "running" }).length,
      maxConcurrentWorkers: 3,
    };
    return c.json(fallback);
  });

  app.post("/runtime/ingest", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未启动。");
    }
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const rawFrame = (body as { frame?: unknown }).frame;
    if (rawFrame === null || typeof rawFrame !== "object" || Array.isArray(rawFrame)) {
      throw badRequest("frame 必须为平台原始协议帧对象。");
    }
    const botId = optionalString(body, "botId", { maxLen: 200 })?.trim();
    const scopeKey = optionalString(body, "scopeKey", { maxLen: 200 })?.trim();
    const waitRaw = (body as { waitForReplyMs?: unknown }).waitForReplyMs;
    const waitForReplyMs =
      typeof waitRaw === "number" && Number.isFinite(waitRaw) ? waitRaw : undefined;
    const authorizedReopen = optionalBoolean(body, "authorizedReopen") ?? false;
    const interactionId = optionalString(body, "interactionId", { maxLen: 200 })?.trim();
    const replyTtlRaw = (body as { replyTtlMs?: unknown }).replyTtlMs;
    const replyTtlMs =
      typeof replyTtlRaw === "number" && Number.isFinite(replyTtlRaw) ? replyTtlRaw : undefined;
    const driftRaw = (body as { simulateTargetDrift?: unknown }).simulateTargetDrift;
    const simulateTargetDrift =
      driftRaw === "account" || driftRaw === "scope" ? driftRaw : undefined;
    const simulateUncertainError = optionalBoolean(body, "simulateUncertainError") ?? false;
    const delayRaw = (body as { simulateDelayMs?: unknown }).simulateDelayMs;
    const simulateDelayMs =
      typeof delayRaw === "number" && Number.isFinite(delayRaw) ? delayRaw : undefined;

    const result = await deps.controller.ingestFrame({
      platform: rawPlatform,
      ...(botId ? { botId } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      frame: rawFrame as Record<string, unknown>,
      ...(waitForReplyMs !== undefined ? { waitForReplyMs } : {}),
      ...(authorizedReopen ? { authorizedReopen: true } : {}),
      ...(interactionId ? { interactionId } : {}),
      ...(replyTtlMs !== undefined ? { replyTtlMs } : {}),
      ...(simulateTargetDrift ? { simulateTargetDrift } : {}),
      ...(simulateUncertainError ? { simulateUncertainError: true } : {}),
      ...(simulateDelayMs !== undefined ? { simulateDelayMs } : {}),
    });
    return c.json(result);
  });

  app.post("/runtime/explain", async (c) => {
    const body = await readJson(c);
    const rawPreset = (body as { preset?: unknown }).preset;
    if (rawPreset !== undefined && !isWorldExplainPreset(rawPreset)) {
      throw badRequest(
        "preset 必须为 plain_group、mention_group、rich_parts、channel_button、topic_button 或 board_event 之一。",
      );
    }
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (rawPlatform !== undefined && rawPlatform !== "board" && !isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat、github 或 board 之一。");
    }
    const rawEventType = (body as { eventType?: unknown }).eventType;
    if (
      rawEventType !== undefined &&
      rawEventType !== "message.created" &&
      rawEventType !== "interaction.created"
    ) {
      throw badRequest("eventType 必须为 message.created 或 interaction.created。");
    }
    const rawParts = (body as { parts?: unknown }).parts;
    const parts = Array.isArray(rawParts)
      ? (rawParts.filter((p) => p !== null && typeof p === "object" && !Array.isArray(p)) as WorldMessagePart[])
      : undefined;
    const versionRaw = (body as { eventVersion?: unknown }).eventVersion;
    const eventVersion =
      typeof versionRaw === "number" && Number.isFinite(versionRaw) ? Math.floor(versionRaw) : undefined;

    const explainInput: WorldExplainRequest = {
      ...(rawPreset ? { preset: rawPreset } : {}),
      ...(optionalString(body, "scopeKey", { maxLen: 200 })?.trim()
        ? { scopeKey: optionalString(body, "scopeKey", { maxLen: 200 })!.trim() }
        : {}),
      ...(rawPlatform ? { platform: rawPlatform } : {}),
      ...(optionalString(body, "chatKind", { maxLen: 40 })?.trim()
        ? { chatKind: optionalString(body, "chatKind", { maxLen: 40 })!.trim() }
        : {}),
      ...(optionalString(body, "topicLabel", { maxLen: 120 })?.trim()
        ? { topicLabel: optionalString(body, "topicLabel", { maxLen: 120 })!.trim() }
        : {}),
      ...(optionalString(body, "text", { maxLen: 2_000 }) !== undefined
        ? { text: optionalString(body, "text", { maxLen: 2_000 }) }
        : {}),
      ...(optionalBoolean(body, "mentioned") !== undefined
        ? { mentioned: optionalBoolean(body, "mentioned") }
        : {}),
      ...(rawEventType ? { eventType: rawEventType } : {}),
      ...(eventVersion !== undefined ? { eventVersion } : {}),
      ...(parts ? { parts } : {}),
      ...(optionalString(body, "interactionId", { maxLen: 160 })?.trim()
        ? { interactionId: optionalString(body, "interactionId", { maxLen: 160 })!.trim() }
        : {}),
      ...(optionalString(body, "action", { maxLen: 120 })?.trim()
        ? { action: optionalString(body, "action", { maxLen: 120 })!.trim() }
        : {}),
      ...(optionalString(body, "senderId", { maxLen: 160 })?.trim()
        ? { senderId: optionalString(body, "senderId", { maxLen: 160 })!.trim() }
        : {}),
      ...(optionalString(body, "consumer", { maxLen: 80 })?.trim()
        ? { consumer: optionalString(body, "consumer", { maxLen: 80 })!.trim() }
        : {}),
    };

    const result = deps.controller
      ? deps.controller.explainEvent(explainInput)
      : evaluateExplain(explainInput, {
          bindings: deps.worldState.listBindings(),
          accounts: deps.worldState.listAccounts(),
          isHistoryRetained: (key) => deps.messagingHistory.getPolicy(key).retain,
        });
    return c.json(result);
  });

  app.get("/runtime/deliveries", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim();
    const bindingName = c.req.query("bindingName")?.trim();
    const rawState = c.req.query("state")?.trim();
    if (rawState !== undefined && rawState !== "" && !isWorldDeliveryState(rawState)) {
      throw badRequest(
        "state 必须为 waiting、running_deferred、delivered、reply_expired、blocked_target_changed 或 uncertain。",
      );
    }
    const limitRaw = c.req.query("limit");
    const limit = limitRaw !== undefined ? Number(limitRaw) : 100;
    if (!Number.isFinite(limit) || limit < 1) {
      throw badRequest("limit 必须为正整数。");
    }
    const deliveries =
      deps.controller?.getDeliveries({
        ...(scopeKey ? { scopeKey } : {}),
        ...(bindingName ? { bindingName } : {}),
        ...(rawState && isWorldDeliveryState(rawState) ? { state: rawState } : {}),
        limit: Math.min(500, Math.floor(limit)),
      }) ?? [];
    const summary: Record<WorldDeliveryState, number> = {
      waiting: 0,
      running_deferred: 0,
      delivered: 0,
      reply_expired: 0,
      blocked_target_changed: 0,
      uncertain: 0,
    };
    for (const d of deliveries) {
      summary[d.state] += 1;
    }
    return c.json({ deliveries, count: deliveries.length, summary });
  });

  app.get("/runtime/outbox", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim();
    const rawPlatform = c.req.query("platform")?.trim();
    if (rawPlatform !== undefined && rawPlatform !== "" && !isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const sessionId = c.req.query("sessionId")?.trim();
    const limitRaw = c.req.query("limit");
    const limit = limitRaw !== undefined ? Number(limitRaw) : 100;
    if (!Number.isFinite(limit) || limit < 1) {
      throw badRequest("limit 必须为正整数。");
    }
    const receipts =
      deps.controller?.getOutbox({
        ...(scopeKey ? { scopeKey } : {}),
        ...(rawPlatform && isWorldPlatform(rawPlatform) ? { platform: rawPlatform } : {}),
        ...(sessionId ? { sessionId } : {}),
        limit: Math.min(500, Math.floor(limit)),
      }) ?? [];
    return c.json({ receipts, count: receipts.length });
  });

  app.get("/runtime/activity", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim();
    const limitRaw = c.req.query("limit");
    const limit = limitRaw !== undefined ? Number(limitRaw) : 50;
    if (!Number.isFinite(limit) || limit < 1) {
      throw badRequest("limit 必须为正整数。");
    }
    const activities =
      deps.controller?.getRecentActivity({
        ...(scopeKey ? { scopeKey } : {}),
        limit: Math.min(100, Math.floor(limit)),
      }) ?? [];
    return c.json({ activities, count: activities.length });
  });

  app.post("/runtime/action", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未启动。");
    }
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 200 }).trim();
    const action = requireString(body, "action", { minLen: 1, maxLen: 120 }).trim();
    const rawArgs = (body as { args?: unknown }).args;
    if (
      rawArgs !== undefined &&
      (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))
    ) {
      throw badRequest("args 必须为 JSON 对象。");
    }
    const eventId = optionalString(body, "eventId", { maxLen: 200 })?.trim();
    const result = await deps.controller.callScopeAction({
      scopeKey,
      action,
      ...(rawArgs ? { args: rawArgs as Record<string, unknown> } : {}),
      ...(eventId ? { eventId } : {}),
    });
    return c.json(result, 200);
  });

  app.post("/runtime/send", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未启动。");
    }
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 200 }).trim();
    const rawText = optionalString(body, "text", { maxLen: 16_000 }) ?? "";
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    const replyToMessageId = optionalString(body, "replyToMessageId", { maxLen: 200 })?.trim();
    const markdown = optionalBoolean(body, "markdown");
    const allowUnbound = optionalBoolean(body, "allowUnbound");
    const simulateTargetDriftRaw = optionalString(body, "simulateTargetDrift", { maxLen: 32 });
    const simulateTargetDrift =
      simulateTargetDriftRaw === "account" || simulateTargetDriftRaw === "scope"
        ? simulateTargetDriftRaw
        : undefined;

    const attachments: WorldProactiveSendAttachment[] = [];
    const pushAttachment = (kind: "image" | "file" | "voice", rawPath: unknown, fileName?: string, mimeType?: string) => {
      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw badRequest("附件路径 filePath 必须为非空字符串。");
      }
      const filePath = rawPath.trim();
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        throw badRequest(`本地附件不存在或不是有效文件：${filePath}`);
      }
      attachments.push({
        kind,
        filePath,
        ...(fileName?.trim() ? { fileName: fileName.trim() } : {}),
        ...(mimeType?.trim() ? { mimeType: mimeType.trim() } : {}),
      });
    };

    const rawImages = (body as { images?: unknown }).images;
    if (rawImages !== undefined) {
      if (!Array.isArray(rawImages)) throw badRequest("images 必须为文件路径数组。");
      for (const p of rawImages) pushAttachment("image", p);
    }
    const rawFiles = (body as { files?: unknown }).files;
    if (rawFiles !== undefined) {
      if (!Array.isArray(rawFiles)) throw badRequest("files 必须为文件路径数组。");
      for (const p of rawFiles) pushAttachment("file", p);
    }
    const rawAttachments = (body as { attachments?: unknown }).attachments;
    if (rawAttachments !== undefined) {
      if (!Array.isArray(rawAttachments)) throw badRequest("attachments 必须为附件对象数组。");
      for (const item of rawAttachments) {
        if (item === null || typeof item !== "object" || Array.isArray(item)) {
          throw badRequest("attachments 中每一项必须为对象。");
        }
        const rec = item as Record<string, unknown>;
        const kindRaw = rec.kind;
        const kind: "image" | "file" | "voice" =
          kindRaw === "image" || kindRaw === "voice" ? kindRaw : "file";
        pushAttachment(
          kind,
          rec.filePath,
          typeof rec.fileName === "string" ? rec.fileName : undefined,
          typeof rec.mimeType === "string" ? rec.mimeType : undefined,
        );
      }
    }

    if (rawText.trim() === "" && attachments.length === 0) {
      throw badRequest("text 与附件（images/files/attachments）不能同时为空。");
    }

    const result = await deps.controller.sendProactiveMessage({
      scopeKey,
      text: rawText,
      ...(sessionId ? { sessionId } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(markdown !== undefined ? { markdown } : {}),
      ...(allowUnbound !== undefined ? { allowUnbound } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(simulateTargetDrift ? { simulateTargetDrift } : {}),
    });
    return c.json(result, 200);
  });

  app.post("/runtime/handover", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未启动。");
    }
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 240 }).trim();
    const rawAction = optionalString(body, "action", { maxLen: 24 })?.trim();
    if (rawAction !== undefined && rawAction !== "handover" && rawAction !== "release") {
      throw badRequest('action 必须为 "handover" 或 "release"。');
    }
    const action: "handover" | "release" | undefined = rawAction;
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    const title = optionalString(body, "title", { maxLen: 200 })?.trim();
    const chatLabel = optionalString(body, "chatLabel", { maxLen: 120 })?.trim();
    const topicLabel = optionalString(body, "topicLabel", { maxLen: 120 })?.trim();
    const onRaw = (body as { on?: unknown }).on;
    if (onRaw !== undefined && !isWorldOnMode(onRaw)) {
      throw badRequest("on 必须为 off、mention 或 all。");
    }
    const backRaw = (body as { back?: unknown }).back;
    if (backRaw !== undefined && !isWorldBackMode(backRaw)) {
      throw badRequest("back 必须为 off、reply 或 send。");
    }
    const retainHistory = optionalBoolean(body, "retainHistory");
    const prompt = optionalString(body, "prompt", { maxLen: 20_000 })?.trim();
    const repoPath = optionalString(body, "repoPath", { maxLen: 1_000 })?.trim();
    const branch = optionalString(body, "branch", { maxLen: 160 })?.trim();
    const notifyScopeKey = optionalString(body, "notifyScopeKey", { maxLen: 240 })?.trim();
    const parentSessionId = optionalString(body, "parentSessionId", { maxLen: 200 })?.trim();
    const cleanupWorktree = optionalBoolean(body, "cleanupWorktree");
    const forceNew = optionalBoolean(body, "forceNew");
    try {
      const result = await deps.controller.handoverScope({
        scopeKey,
        ...(action ? { action } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(title ? { title } : {}),
        ...(chatLabel ? { chatLabel } : {}),
        ...(topicLabel ? { topicLabel } : {}),
        ...(onRaw !== undefined ? { on: onRaw } : {}),
        ...(backRaw !== undefined ? { back: backRaw } : {}),
        ...(retainHistory !== undefined ? { retainHistory } : {}),
        ...(prompt ? { prompt } : {}),
        ...(repoPath ? { repoPath } : {}),
        ...(branch ? { branch } : {}),
        ...(notifyScopeKey ? { notifyScopeKey } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(cleanupWorktree !== undefined ? { cleanupWorktree } : {}),
        ...(forceNew !== undefined ? { forceNew } : {}),
      });
      const status = result.ok === false && result.code === "worker_concurrency_limit" ? 429 : 200;
      return c.json(result, status);
    } catch (err) {
      rethrowControllerError(err);
    }
  });

  app.get("/runtime/workers", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim() || undefined;
    const status = c.req.query("status")?.trim() || undefined;
    const filter = {
      ...(scopeKey ? { scopeKey } : {}),
      ...(status ? { status } : {}),
    };
    const workers = deps.controller
      ? deps.controller.listWorkerRuns(filter)
      : deps.worldState.listWorkerRuns(filter);
    return c.json({ workers });
  });

  app.get("/runtime/workers/:sessionId", (c) => {
    const sessionId = safeDecodeParam(c.req.param("sessionId")).trim();
    if (!sessionId) throw badRequest("sessionId 不能为空。");
    const worker = deps.controller
      ? deps.controller.getWorkerRun(sessionId)
      : deps.worldState.findWorkerRun(sessionId);
    if (!worker) {
      throw new HttpError(404, "world_worker_not_found", "未找到对应的 Worker 运行记录。");
    }
    return c.json({ worker });
  });

  app.post("/runtime/stop", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未挂载，无法中止会话任务。");
    }
    const body = await readJson(c);
    const scopeKey = optionalString(body, "scopeKey", { maxLen: 400 })?.trim() ?? "";
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    if (!scopeKey && !sessionId) {
      throw badRequest("scopeKey 与 sessionId 至少需提供一项。");
    }
    const actor = optionalString(body, "actor", { maxLen: 120 })?.trim();
    const reason = optionalString(body, "reason", { maxLen: 300 })?.trim();
    try {
      const result = await deps.controller.abortScopeTurn(scopeKey, {
        ...(sessionId ? { sessionId } : {}),
        ...(actor ? { actor } : {}),
        ...(reason ? { reason } : {}),
      });
      return c.json(result);
    } catch (err) {
      rethrowControllerError(err);
    }
  });

  app.post("/runtime/relay", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未挂载，无法执行会话接力迁移。");
    }
    const body = await readJson(c);
    const fromScopeKey = requireString(body, "fromScopeKey", { minLen: 1, maxLen: 400 }).trim();
    const toScopeKey = requireString(body, "toScopeKey", { minLen: 1, maxLen: 400 }).trim();
    const force = optionalBoolean(body, "force") ?? false;
    const actor = optionalString(body, "actor", { maxLen: 120 })?.trim();
    try {
      const result = await deps.controller.relaySession({
        fromScopeKey,
        toScopeKey,
        force,
        ...(actor ? { actor } : {}),
      });
      return c.json(result);
    } catch (err) {
      rethrowControllerError(err);
    }
  });

  app.post("/runtime/ask", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未挂载，无法发送交互式提问。");
    }
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 400 }).trim();
    const question = requireString(body, "question", { minLen: 1, maxLen: 2000 }).trim();
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    const rawOptions = (body as { options?: unknown }).options;
    if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > 4) {
      throw badRequest("options 必须为包含 2 至 4 个选项的数组。");
    }
    const options: WorldQuestionOption[] = rawOptions.map((item, idx) => {
      if (typeof item === "string") {
        return { id: `opt${idx + 1}`, label: item.trim() };
      }
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw badRequest(`第 ${idx + 1} 个选项格式无效。`);
      }
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `opt${idx + 1}`;
      const label = typeof rec.label === "string" ? rec.label.trim() : "";
      const description =
        typeof rec.description === "string" && rec.description.trim()
          ? rec.description.trim()
          : undefined;
      return { id, label, ...(description ? { description } : {}) };
    });
    const rawAllowed = (body as { allowedSenderIds?: unknown }).allowedSenderIds;
    const allowedSenderIds = Array.isArray(rawAllowed)
      ? rawAllowed.map((v) => String(v ?? "").trim()).filter(Boolean)
      : undefined;
    const rawTimeout = (body as { timeoutSec?: unknown }).timeoutSec;
    const timeoutSec =
      typeof rawTimeout === "number" && Number.isFinite(rawTimeout) ? rawTimeout : undefined;
    try {
      const result = await deps.controller.askUser({
        scopeKey,
        ...(sessionId ? { sessionId } : {}),
        question,
        options,
        ...(allowedSenderIds && allowedSenderIds.length > 0 ? { allowedSenderIds } : {}),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}),
      });
      return c.json(result, 201);
    } catch (err) {
      rethrowControllerError(err);
    }
  });

  app.get("/runtime/questions", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim() || undefined;
    const rawStatus = c.req.query("status")?.trim();
    let status: WorldQuestionStatus | undefined;
    if (rawStatus) {
      if (
        rawStatus !== "pending" &&
        rawStatus !== "answered" &&
        rawStatus !== "expired" &&
        rawStatus !== "cancelled"
      ) {
        throw badRequest('status 必须为 "pending"、"answered"、"expired" 或 "cancelled"。');
      }
      status = rawStatus;
    }
    const filter = {
      ...(scopeKey ? { scopeKey } : {}),
      ...(status ? { status } : {}),
    };
    const questions = deps.controller
      ? deps.controller.listQuestions(filter)
      : deps.worldState.listQuestions(filter);
    return c.json({ questions });
  });

  app.post("/runtime/questions/:id/answer", async (c) => {
    const id = safeDecodeParam(c.req.param("id")).trim();
    if (!id) throw badRequest("questionId 不能为空。");
    const body = await readJson(c);
    const optionId = optionalString(body, "optionId", { maxLen: 100 })?.trim();
    const text = optionalString(body, "text", { maxLen: 500 })?.trim();
    const answeredBy =
      optionalString(body, "answeredBy", { maxLen: 120 })?.trim() || "local_desktop";
    const senderId = optionalString(body, "senderId", { maxLen: 160 })?.trim();
    const interactionId = optionalString(body, "interactionId", { maxLen: 160 })?.trim();

    if (!optionId && !text) {
      throw badRequest("optionId 与 text 至少需提供一项。");
    }

    if (deps.controller) {
      const result = await deps.controller.answerQuestion(id, {
        ...(optionId ? { optionId } : {}),
        ...(text ? { text } : {}),
        answeredBy,
        ...(senderId ? { senderId } : {}),
        ...(interactionId ? { interactionId } : {}),
      });
      if (result.status === "not_found") {
        throw new HttpError(404, "question_not_found", result.reason ?? result.summary);
      }
      if (result.status === "unauthorized") {
        throw new HttpError(403, "question_unauthorized", result.reason ?? result.summary);
      }
      if (result.status === "expired" || result.status === "cancelled") {
        throw new HttpError(409, `question_${result.status}`, result.reason ?? result.summary);
      }
      if (result.status === "invalid_option") {
        throw badRequest(result.reason ?? result.summary);
      }
      return c.json(result);
    }

    // Fallback without live controller (direct worldState update)
    const q = deps.worldState.findQuestion(id);
    if (!q) {
      throw new HttpError(404, "question_not_found", `未找到编号为「${id}」的交互式提问。`);
    }
    if (q.status === "answered") {
      return c.json({
        ok: true,
        duplicate: true,
        status: "duplicate",
        question: q,
        summary: `该提问已完成作答（${q.answerText ?? q.selectedOptionId ?? ""}）。`,
      });
    }
    if (q.status === "expired" || q.status === "cancelled") {
      throw new HttpError(409, `question_${q.status}`, "该提问已失效，无法作答。");
    }
    const expMs = Date.parse(q.expiresAt);
    if (Number.isFinite(expMs) && Date.now() > expMs) {
      deps.worldState.upsertQuestion({ ...q, status: "expired" });
      throw new HttpError(409, "question_expired", "该提问已过期，无法继续作答。");
    }
    const matched =
      (optionId
        ? q.options.find((o) => o.id === optionId || o.id.toLowerCase() === optionId.toLowerCase())
        : undefined) ??
      (text
        ? (() => {
            const num = /^(\d{1,2})$/.exec(text);
            if (num) {
              const idx = Number(num[1]) - 1;
              if (idx >= 0 && idx < q.options.length) return q.options[idx];
            }
            const lower = text.toLowerCase();
            return q.options.find(
              (o) => o.id.toLowerCase() === lower || o.label.trim().toLowerCase() === lower,
            );
          })()
        : undefined);
    if (!matched) {
      throw badRequest("未匹配到有效选项。");
    }
    const updated = deps.worldState.upsertQuestion({
      ...q,
      status: "answered",
      selectedOptionId: matched.id,
      answerText: matched.label,
      answeredBy,
    });
    return c.json({
      ok: true,
      status: "answered",
      question: updated,
      summary: `已确认选择「${matched.label}」。`,
    });
  });

  app.get("/runtime/sessions", (c) => {
    const accountName = c.req.query("accountName")?.trim() || undefined;
    if (deps.controller) {
      return c.json(
        deps.controller.listActiveSessionsSummary({
          ...(accountName ? { accountName } : {}),
        }),
      );
    }
    const accounts = deps.worldState.listAccounts();
    const accountByBot = new Map(accounts.map((a) => [`${a.platform}:${a.botId}`, a]));
    const targetAccount = accountName ? deps.worldState.findAccount(accountName) : undefined;
    const workers = deps.worldState.listWorkerRuns();
    const enabled = deps.worldState.listBindings().filter((b) => {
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
    return c.json({
      sessions,
      activeWorkerCount: workers.filter((w) => w.status === "running").length,
      maxConcurrentWorkers: 3,
      queuedDispatchCount: 0,
    });
  });

  // ---- Persisted Runtime Inbound Filters (`world_inbound_filters`) ----

  app.get("/filters", (c) => {
    const filters = deps.controller
      ? deps.controller.listPersistedInboundFilters()
      : deps.worldState.listInboundFilters();
    return c.json({ filters });
  });

  app.post("/filters", async (c) => {
    const body = await readJson(c);
    const name = requireString(body, "name", { minLen: 1, maxLen: 120 }).trim();
    const scopeKey = optionalString(body, "scopeKey", { maxLen: 240 })?.trim() || "*";
    const rawKind = (body as { kind?: unknown }).kind;
    if (rawKind !== "debounce" && rawKind !== "command") {
      throw badRequest('kind 必须为 "debounce" 或 "command"。');
    }
    const kind: WorldInboundFilterKind = rawKind;
    const rawConfig = (body as { config?: unknown }).config;
    if (rawConfig !== undefined && (rawConfig === null || typeof rawConfig !== "object" || Array.isArray(rawConfig))) {
      throw badRequest("config 必须为 JSON 对象。");
    }
    const config = (rawConfig as Record<string, unknown> | undefined) ?? {};
    const enabled = optionalBoolean(body, "enabled") ?? true;

    if (deps.controller) {
      try {
        const filter = deps.controller.upsertPersistedInboundFilter({
          name,
          scopeKey,
          kind,
          config,
          enabled,
        });
        return c.json({ filter }, 201);
      } catch (err) {
        rethrowControllerError(err);
      }
    }
    if (kind === "command" && (typeof config.command !== "string" || config.command.trim() === "")) {
      throw badRequest('command 类型过滤器必须在 config 中提供非空 "command"。');
    }
    const filter = deps.worldState.upsertInboundFilter({
      name,
      scopeKey,
      kind,
      config,
      enabled,
    });
    return c.json({ filter }, 201);
  });

  app.delete("/filters/:name", (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    if (!name) throw badRequest("name 不能为空。");
    const deleted = deps.controller
      ? deps.controller.deletePersistedInboundFilter(name)
      : deps.worldState.deleteInboundFilter(name);
    return c.json({ deleted, name }, 200);
  });

  // ---- Local / remote message history per scope (with monotonic seq cursor pagination) ----

  const queryScopeMessages = async (c: Context<AppEnv>, scopeKey: string) => {
    const limitRaw = c.req.query("limit");
    const sinceRaw = c.req.query("since");
    const sinceSeqRaw = c.req.query("sinceSeq") ?? c.req.query("sinceId");
    const beforeSeqRaw = c.req.query("beforeSeq") ?? c.req.query("beforeId");
    const limit = limitRaw !== undefined ? Number(limitRaw) : 30;
    const sinceMs = sinceRaw !== undefined ? Number(sinceRaw) : undefined;
    const sinceSeq = sinceSeqRaw !== undefined && sinceSeqRaw !== "" ? Number(sinceSeqRaw) : undefined;
    const beforeSeq = beforeSeqRaw !== undefined && beforeSeqRaw !== "" ? Number(beforeSeqRaw) : undefined;

    if (!Number.isFinite(limit) || limit < 1) {
      throw badRequest("limit 必须为正整数。");
    }
    if (sinceMs !== undefined && !Number.isFinite(sinceMs)) {
      throw badRequest("since 必须为毫秒时间戳。");
    }
    if (sinceSeq !== undefined && (!Number.isFinite(sinceSeq) || sinceSeq < 0)) {
      throw badRequest("sinceSeq / sinceId 必须为非负整数。");
    }
    if (beforeSeq !== undefined && (!Number.isFinite(beforeSeq) || beforeSeq < 1)) {
      throw badRequest("beforeSeq / beforeId 必须为正整数。");
    }
    const queryOpts = {
      limit: Math.min(500, Math.floor(limit)),
      ...(sinceMs !== undefined ? { sinceMs: Math.floor(sinceMs) } : {}),
      ...(sinceSeq !== undefined ? { sinceSeq: Math.floor(sinceSeq) } : {}),
      ...(beforeSeq !== undefined ? { beforeSeq: Math.floor(beforeSeq) } : {}),
    };
    if (deps.controller) {
      return c.json(await deps.controller.getScopeHistory(scopeKey, queryOpts));
    }
    return c.json(deps.messagingHistory.query(scopeKey, queryOpts));
  };

  app.get("/messages", async (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim() ?? "";
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    return await queryScopeMessages(c, scopeKey);
  });

  app.get("/scopes/:scopeKey/messages", async (c) => {
    const scopeKey = safeDecodeParam(c.req.param("scopeKey")).trim();
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    return await queryScopeMessages(c, scopeKey);
  });

  // ---- Persistent Consumer Cursors (`world_cursors`) ----

  app.get("/cursors", (c) => {
    const consumer = c.req.query("consumer")?.trim() || undefined;
    const scopeKey = c.req.query("scopeKey")?.trim() || undefined;
    const cursors = deps.worldState.listCursors({
      ...(consumer ? { consumer } : {}),
      ...(scopeKey ? { scopeKey } : {}),
    });
    return c.json({ cursors });
  });

  app.put("/cursors", async (c) => {
    const body = await readJson(c);
    const consumer = requireString(body, "consumer", { minLen: 1, maxLen: 160 }).trim();
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 240 }).trim();
    const rawSeq = (body as { cursorSeq?: unknown }).cursorSeq;
    if (typeof rawSeq !== "number" || !Number.isFinite(rawSeq) || rawSeq < 0) {
      throw badRequest("cursorSeq 必须为非负整数。");
    }
    const rawMeta = (body as { metadata?: unknown }).metadata;
    if (
      rawMeta !== undefined &&
      (rawMeta === null || typeof rawMeta !== "object" || Array.isArray(rawMeta))
    ) {
      throw badRequest("metadata 必须为 JSON 对象。");
    }
    const cursor = deps.worldState.upsertCursor({
      consumer,
      scopeKey,
      cursorSeq: Math.floor(rawSeq),
      ...(rawMeta ? { metadata: rawMeta as Record<string, unknown> } : {}),
    });
    return c.json({ cursor });
  });

  app.delete("/cursors", (c) => {
    const consumer = c.req.query("consumer")?.trim() ?? "";
    const scopeKey = c.req.query("scopeKey")?.trim() ?? "";
    if (consumer === "" || scopeKey === "") {
      throw badRequest("consumer 与 scopeKey 均不能为空。");
    }
    const deleted = deps.worldState.deleteCursor(consumer, scopeKey);
    return c.json({ deleted, consumer, scopeKey });
  });

  // ---- CLI-First Unified `world auth`, First-Message Owner Claim & Built-in Guide Recipes ----

  const buildFallbackAuthAccounts = (): WorldAuthAccountSummary[] =>
    deps.worldState.listAccounts().map((acc) => {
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
        transportState: acc.enabled ? "disconnected" : "disconnected",
        controllerCount: controllers.length,
        sessionGranularity,
      };
    });

  app.get("/auth/status", (c) => {
    if (deps.controller) {
      return c.json(deps.controller.getAuthStatus());
    }
    const accounts = buildFallbackAuthAccounts();
    const pendingOwners = computeFallbackPendingOwnerClaims(deps.worldState);
    const platforms = AUTH_PLATFORMS_ORDER.map((platform) => {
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
    return c.json({ accounts, pendingOwners, platforms });
  });

  const purgeFallbackOneTimeTokens = () => {
    const now = Date.now();
    for (const [k, v] of fallbackState.oneTimeAuthTokens.entries()) {
      if (now >= v.expiresAtMs) fallbackState.oneTimeAuthTokens.delete(k);
    }
  };

  app.post("/auth/start", async (c) => {
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const explicitServerUrl = optionalString(body, "serverUrl", { maxLen: 400 })?.trim();
    let defaultOrigin = "http://127.0.0.1:4096";
    try {
      defaultOrigin = new URL(c.req.url).origin;
    } catch {
      // fallback defaultOrigin
    }
    const serverUrl = explicitServerUrl || defaultOrigin;

    if (deps.controller) {
      const started = deps.controller.startAuthFlow(rawPlatform, { serverUrl });
      return c.json({
        challenge: started.challenge,
        existingAccounts: started.existingAccounts,
      });
    }
    const baseChallenge = buildWorldAuthChallenge(rawPlatform, { serverUrl });
    purgeFallbackOneTimeTokens();
    const now = Date.now();
    const code = randomBytes(24).toString("base64url");
    fallbackState.oneTimeAuthTokens.set(code, {
      platform: rawPlatform,
      createdAtMs: now,
      expiresAtMs: now + FALLBACK_ONETIME_AUTH_TTL_MS,
    });
    const challenge = {
      ...baseChallenge,
      oneTimeUrl: `${serverUrl.replace(/\/+$/, "")}/api/world/auth/onetime/${code}`,
    };
    const existingAccounts = buildFallbackAuthAccounts().filter((a) => a.platform === rawPlatform);
    return c.json({ challenge, existingAccounts });
  });

  // ---- One-Time Local Secure Auth Submit Links (5-minute TTL, single-use, ZERO secret echo) ----

  app.post("/auth/onetime", async (c) => {
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const explicitServerUrl = optionalString(body, "serverUrl", { maxLen: 400 })?.trim();
    let defaultOrigin = "http://127.0.0.1:4096";
    try {
      defaultOrigin = new URL(c.req.url).origin;
    } catch {
      // fallback defaultOrigin
    }
    const serverUrl = (explicitServerUrl || defaultOrigin).replace(/\/+$/, "");

    if (deps.controller) {
      try {
        const submit = deps.controller.createOneTimeAuthSubmit(rawPlatform, { serverUrl });
        return c.json({ submit }, 201);
      } catch (err) {
        rethrowControllerError(err);
      }
    }

    purgeFallbackOneTimeTokens();
    const code = randomBytes(24).toString("base64url");
    const createdAtMs = Date.now();
    const expiresAtMs = createdAtMs + FALLBACK_ONETIME_AUTH_TTL_MS;
    fallbackState.oneTimeAuthTokens.set(code, { platform: rawPlatform, createdAtMs, expiresAtMs });
    const submit: WorldOneTimeAuthSubmit = {
      code,
      platform: rawPlatform,
      platformLabel: PLATFORM_LABELS[rawPlatform],
      url: `${serverUrl}/api/world/auth/onetime/${code}`,
      expiresAt: new Date(expiresAtMs).toISOString(),
      securityNotice:
        "一次性本机安全提交链接（5 分钟内有效，提交一次后立即失效）。凭证将直接写入本机保险库，绝不经过聊天记录或大模型上下文。",
    };
    return c.json({ submit }, 201);
  });

  app.get("/auth/onetime/:code", (c) => {
    const code = safeDecodeParam(c.req.param("code")).trim();
    let entry: { platform: WorldPlatform; expiresAtMs: number } | null = null;
    if (deps.controller) {
      entry = deps.controller.peekOneTimeAuthToken(code);
    } else {
      purgeFallbackOneTimeTokens();
      const found = fallbackState.oneTimeAuthTokens.get(code);
      entry = found && Date.now() < found.expiresAtMs ? found : null;
    }
    c.header("Cache-Control", "no-store");
    if (!entry) {
      return c.html(renderOneTimeAuthGoneHtml(), 410);
    }
    return c.html(
      renderOneTimeAuthFormHtml(code, entry.platform, new Date(entry.expiresAtMs).toISOString()),
      200,
    );
  });

  app.post("/auth/onetime/:code", async (c) => {
    const code = safeDecodeParam(c.req.param("code")).trim();
    const accept = (c.req.header("accept") ?? "").toLowerCase();
    const wantsHtml = accept.includes("text/html") && !accept.includes("application/json");
    c.header("Cache-Control", "no-store");

    // Immediately consume & delete code (strict single-use!).
    let entry: { platform: WorldPlatform; expiresAtMs: number } | null = null;
    if (deps.controller) {
      entry = deps.controller.consumeOneTimeAuthToken(code);
    } else {
      purgeFallbackOneTimeTokens();
      const found = fallbackState.oneTimeAuthTokens.get(code);
      if (found) {
        fallbackState.oneTimeAuthTokens.delete(code);
        if (Date.now() < found.expiresAtMs) {
          entry = found;
        }
      }
    }

    if (!entry) {
      if (wantsHtml) {
        return c.html(renderOneTimeAuthGoneHtml(), 410);
      }
      return c.json(
        {
          error: {
            code: "onetime_token_expired",
            message: "该一次性安全提交链接已过期或已被使用，请重新生成。",
          },
        },
        410,
      );
    }

    const platform = entry.platform;
    const contentType = (c.req.header("content-type") ?? "").toLowerCase();
    let body: Record<string, unknown> = {};
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const rawText = await c.req.text();
      const params = new URLSearchParams(rawText);
      const parsed: Record<string, unknown> = {};
      for (const [k, v] of params.entries()) {
        if (v !== "") parsed[k] = v;
      }
      body = parsed;
    } else {
      const rawText = await c.req.text();
      if (rawText.trim() !== "") {
        try {
          const parsed: unknown = JSON.parse(rawText);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>;
          } else {
            throw new Error("not an object");
          }
        } catch {
          const params = new URLSearchParams(rawText);
          const parsed: Record<string, unknown> = {};
          for (const [k, v] of params.entries()) {
            if (v !== "") parsed[k] = v;
          }
          body = parsed;
        }
      }
    }

    const credentials =
      parseCredentialsInput((body as { credentials?: unknown }).credentials) ??
      parseCredentialsInput(body);
    const rawBotId = typeof body.botId === "string" ? body.botId.trim() : "";
    const topAppId = typeof body.appId === "string" ? body.appId.trim() : undefined;
    const botId =
      rawBotId ||
      deriveBotIdFromCredentials(platform, credentials) ||
      (platform === "github" ? topAppId : undefined) ||
      (platform === "wechat" && hasSecretCredential(credentials)
        ? `wechat-${Date.now().toString(36)}`
        : "");

    if (!botId || !credentials || !hasSecretCredential(credentials)) {
      const errMsg = "缺少必要凭证或机器人标识（botId / Token / Secret / 私钥路径），请重新生成一次性链接并完整填写。";
      if (wantsHtml) {
        return c.html(
          renderOneTimeAuthResultHtml({
            ok: false,
            platformLabel: PLATFORM_LABELS[platform],
            title: "凭证提交未完成",
            summary: errMsg,
          }),
          400,
        );
      }
      return c.json({ error: { code: "invalid_credentials", message: errMsg } }, 400);
    }

    const existingAccount = deps.worldState
      .listAccounts()
      .find((a) => a.platform === platform && a.botId === botId);
    const name = existingAccount?.name ?? sanitizeSlug(`${platform}-${botId}`);
    const agentId =
      (typeof body.agentId === "string" && body.agentId.trim()) ||
      existingAccount?.agentId ||
      "default";
    const botLabel =
      (typeof body.botLabel === "string" && body.botLabel.trim()) ||
      existingAccount?.botLabel ||
      `${PLATFORM_LABELS[platform]} 机器人 (${botId})`;
    const apiBaseUrl =
      typeof body.apiBaseUrl === "string" && body.apiBaseUrl.trim() ? body.apiBaseUrl.trim() : undefined;
    const gatewayUrl =
      typeof body.gatewayUrl === "string" && body.gatewayUrl.trim() ? body.gatewayUrl.trim() : undefined;
    const liveProbe =
      typeof body.liveProbe === "boolean"
        ? body.liveProbe
        : body.liveProbe === "true"
          ? true
          : body.liveProbe === "false"
            ? false
            : undefined;

    const existingSafeConfig: Record<string, unknown> = existingAccount
      ? Object.fromEntries(
          Object.entries(existingAccount.config ?? {}).filter(
            ([k]) => !/secret|token|password|key|pem/i.test(k),
          ),
        )
      : {};
    const safeConfig: Record<string, unknown> = { ...existingSafeConfig };
    if (credentials.appId) safeConfig.appId = credentials.appId;
    if (credentials.installationId) safeConfig.installationId = credentials.installationId;
    if (credentials.repos) safeConfig.repos = credentials.repos;
    if (apiBaseUrl) safeConfig.apiBaseUrl = apiBaseUrl;
    if (gatewayUrl) safeConfig.gatewayUrl = gatewayUrl;

    const key = `${platform}:${botId}`;
    fallbackState.credentialPresence.set(key, true);
    deps.controller?.saveBotCredentials(platform, botId, credentials);

    const account = deps.worldState.upsertAccount({
      name,
      platform,
      botId,
      botLabel,
      agentId,
      autoSession: existingAccount?.autoSession ?? true,
      defaultOn: existingAccount?.defaultOn ?? "mention",
      defaultBack: existingAccount?.defaultBack ?? "reply",
      retainHistory: existingAccount?.retainHistory ?? false,
      enabled: true,
      config: safeConfig,
    });
    if (deps.controller) {
      await deps.controller.syncAsync();
    }

    const testReq: WorldAccountTestRequest = {
      platform,
      botId,
      botLabel,
      agentId,
      credentials,
      ...(liveProbe !== undefined ? { liveProbe } : {}),
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
      ...(gatewayUrl ? { gatewayUrl } : {}),
    };
    const diagnostic = deps.controller
      ? await deps.controller.testAccountConnectionLive(testReq)
      : diagnoseBotSetupFallback(testReq, { hasCredentials: true, receiverReady: true });
    if (!deps.controller) {
      fallbackState.diagnostics.set(key, diagnostic);
    }

    if (wantsHtml) {
      return c.html(
        renderOneTimeAuthResultHtml({
          ok: true,
          platformLabel: PLATFORM_LABELS[platform],
          botId,
          title: "凭证已安全写入本机保险库",
          summary: `${diagnostic.title}：${diagnostic.summary}`,
        }),
        200,
      );
    }

    return c.json(
      {
        ok: true,
        platform,
        botId,
        account,
        hasCredentials: true,
        diagnostic,
      },
      200,
    );
  });

  app.get("/auth/pending-owners", (c) => {
    const pendingOwners = deps.controller
      ? deps.controller.listPendingOwnerClaims()
      : computeFallbackPendingOwnerClaims(deps.worldState);
    return c.json({ pendingOwners, count: pendingOwners.length });
  });

  app.post("/auth/claim-owner", async (c) => {
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const botId = requireString(body, "botId", { minLen: 1, maxLen: 200 }).trim();
    const senderId = requireString(body, "senderId", { minLen: 1, maxLen: 200 }).trim();
    const label = optionalString(body, "label", { maxLen: 120 })?.trim();
    const bindPrivateChat = optionalBoolean(body, "bindPrivateChat");

    if (deps.controller) {
      try {
        const res = await deps.controller.claimFirstOwner({
          platform: rawPlatform,
          botId,
          senderId,
          ...(label ? { label } : {}),
          ...(bindPrivateChat !== undefined ? { bindPrivateChat } : {}),
        });
        return c.json(res, 200);
      } catch (err) {
        rethrowControllerError(err);
      }
    }

    const matchingAccounts = deps.worldState
      .listAccounts()
      .filter((a) => a.platform === rawPlatform && a.botId === botId);
    const account = matchingAccounts.find((a) => a.enabled) ?? matchingAccounts[0];
    if (!account) {
      throw new HttpError(404, "world_account_not_found", `未找到机器人账号（${rawPlatform}:${botId}）。`);
    }
    const recentSpeaker = deps.worldState
      .listRecentSpeakers({ platform: rawPlatform, botId })
      .find((sp) => sp.senderId === senderId);
    const effectiveLabel = label || recentSpeaker?.senderLabel;
    const existingControllers = normalizeWorldControllers(account.config.controllers);
    const controller = {
      senderId,
      ...(effectiveLabel ? { label: effectiveLabel } : {}),
      ...(recentSpeaker?.scopeKey ? { sourceScopeKey: recentSpeaker.scopeKey } : {}),
      ...(recentSpeaker?.chatLabel ? { sourceChatLabel: recentSpeaker.chatLabel } : {}),
      grantedAt: new Date().toISOString(),
    };
    const nextControllers = [
      ...existingControllers.filter((item) => item.senderId !== senderId),
      controller,
    ];
    deps.worldState.upsertAccount({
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
      config: { ...account.config, controllers: nextControllers },
    });

    let binding: WorldBindingRecord | undefined;
    let sessionId: string | undefined;
    if (bindPrivateChat !== false) {
      const privateScopeKey = `${rawPlatform}/${botId}/private/${senderId}`;
      const existingPrivate = deps.worldState
        .listBindings()
        .find((b) => b.enabled && b.scopeKey === privateScopeKey);
      if (existingPrivate) {
        binding = existingPrivate;
        sessionId = existingPrivate.sessionId;
      } else {
        sessionId = `sess_owner_${sanitizeSlug(`${rawPlatform}-${botId}`)}`;
        binding = deps.worldState.upsertBinding({
          name: sanitizeSlug(`owner-${rawPlatform}-${botId.slice(-8)}-${senderId.slice(-6)}`),
          scopeKey: privateScopeKey,
          sessionId,
          botId,
          platform: rawPlatform,
          chatKind: "private",
          chatLabel: effectiveLabel ? `${effectiveLabel}（主人私聊）` : `${PLATFORM_LABELS[rawPlatform]} 主人私聊`,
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
        deps.worldState.deleteDiscoveredScope(privateScopeKey);
      }
    }
    return c.json({
      ok: true,
      accountName: account.name,
      controller,
      ...(binding ? { binding } : {}),
      ...(sessionId ? { sessionId } : {}),
      summary: binding
        ? `已将「${effectiveLabel || senderId}」设为可信主人并自动绑定私聊会话（${sessionId}）。`
        : `已将「${effectiveLabel || senderId}」设为可信主人。`,
    });
  });

  app.get("/guide", (c) => {
    const topic = c.req.query("topic")?.trim() || undefined;
    return c.json(getWorldGuideRecipes(topic));
  });

  app.delete("/scopes/:scopeKey/messages", (c) => {
    const scopeKey = safeDecodeParam(c.req.param("scopeKey")).trim();
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    const deleted = deps.messagingHistory.purgeScope(scopeKey);
    return c.json({ ok: true, scopeKey, deleted });
  });

  app.post("/scopes/:scopeKey/history-policy", async (c) => {
    const scopeKey = safeDecodeParam(c.req.param("scopeKey")).trim();
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    const body = await readJson(c);
    const retain = (body as { retain?: unknown }).retain;
    if (typeof retain !== "boolean") throw badRequest("retain 必须为布尔值。");
    const maxMessagesRaw = (body as { maxMessages?: unknown }).maxMessages;
    const ttlMsRaw = (body as { ttlMs?: unknown }).ttlMs;
    const purgeOnDisable = optionalBoolean(body, "purgeOnDisable") ?? false;
    const policy = deps.messagingHistory.setPolicy(scopeKey, {
      retain,
      ...(typeof maxMessagesRaw === "number" && Number.isFinite(maxMessagesRaw)
        ? { maxMessages: maxMessagesRaw }
        : {}),
      ...(typeof ttlMsRaw === "number" && Number.isFinite(ttlMsRaw) ? { ttlMs: ttlMsRaw } : {}),
      purgeOnDisable,
    });
    // Keep any matching bindings' retainHistory flag in sync with the scope policy.
    for (const b of deps.worldState.listBindings()) {
      if (b.scopeKey === scopeKey && b.retainHistory !== retain) {
        deps.worldState.patchBinding(b.name, { retainHistory: retain });
      }
    }
    deps.controller?.sync();
    return c.json({ policy });
  });

  // ---- Scope context isolation actions (split independent / request cross-group share) ----

  app.post("/scopes/:scopeKey/split-independent", async (c) => {
    const scopeKey = safeDecodeParam(c.req.param("scopeKey")).trim();
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");

    if (deps.controller) {
      try {
        const result = await deps.controller.splitScopeToIndependentSession(scopeKey);
        return c.json(result, 200);
      } catch (err) {
        rethrowControllerError(err);
      }
    }

    const scopeBindings = deps.worldState.listBindings().filter((b) => b.scopeKey === scopeKey);
    if (scopeBindings.length === 0) {
      throw new HttpError(404, "world_scope_not_bound", "未找到该聊天的挂载记录，请先为它关联对话。");
    }
    const anchor = scopeBindings.find((b) => b.enabled) ?? scopeBindings[0]!;
    const previousSessionId = anchor.sessionId;
    const newSessionId = `sess_indep_${randomUUID().slice(0, 10)}`;
    let updatedPrimary: WorldBindingRecord = { ...anchor, sessionId: newSessionId };
    for (const b of scopeBindings) {
      const patched = deps.worldState.patchBinding(b.name, { sessionId: newSessionId });
      if (patched && b.name === anchor.name) {
        updatedPrimary = patched;
      }
    }
    const summary = `已为「${anchor.chatLabel}」创建全新独立对话，后续发言将与其它群完全隔离（原对话记录已完整保留）。`;
    return c.json({ binding: updatedPrimary, newSessionId, previousSessionId, summary }, 200);
  });

  app.post("/scopes/:scopeKey/request-share", async (c) => {
    const scopeKey = safeDecodeParam(c.req.param("scopeKey")).trim();
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    const body = await readOptionalJson(c);
    const targetScopeKey = optionalString(body, "targetScopeKey", { maxLen: 200 })?.trim();
    const requestedBy = c.var.user?.userId ?? "local_user";

    if (deps.controller) {
      try {
        const result = deps.controller.requestCrossGroupShare(scopeKey, {
          ...(targetScopeKey ? { targetScopeKey } : {}),
          requestedBy,
        });
        return c.json(result, 201);
      } catch (err) {
        rethrowControllerError(err);
      }
    }

    const allBindings = deps.worldState.listBindings();
    const sourceBinding =
      allBindings.find((b) => b.enabled && b.scopeKey === scopeKey) ??
      allBindings.find((b) => b.scopeKey === scopeKey);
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
      targetBinding =
        allBindings.find((b) => b.enabled && b.scopeKey === targetScopeKey) ??
        allBindings.find((b) => b.scopeKey === targetScopeKey);
      if (!targetBinding) {
        throw new HttpError(404, "world_target_scope_not_found", "未找到目标群聊的挂载记录，请先为目标群关联对话。");
      }
      if (targetBinding.chatKind !== "group") {
        throw new HttpError(400, "world_private_share_forbidden", "目标聊天为私聊，私聊会话绝不参与跨群共享。");
      }
    } else {
      const otherGroupBindings = allBindings.filter(
        (b) => b.enabled && b.chatKind === "group" && b.scopeKey !== scopeKey,
      );
      targetBinding =
        otherGroupBindings.find(
          (b) => b.platform === sourceBinding.platform && b.botId === sourceBinding.botId,
        ) ?? otherGroupBindings[0];
    }

    const approval = deps.worldState.createApproval({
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
    return c.json({ approval }, 201);
  });

  // ---- Multi-to-many Scope <-> Session bindings ----

  app.post("/bindings", async (c) => {
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 200 }).trim();
    const sessionId = requireString(body, "sessionId", { minLen: 1, maxLen: 200 }).trim();
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (rawPlatform !== "board" && !isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const botId =
      optionalString(body, "botId", { maxLen: 200 })?.trim() ||
      scopeKey.split("/")[1] ||
      "default";
    const chatKindRaw = (body as { chatKind?: unknown }).chatKind;
    const resourceKindRaw = optionalString(body, "resourceKind", { maxLen: 64 })?.trim();
    const eventTypeRaw = optionalString(body, "eventType", { maxLen: 64 })?.trim();
    const consumerRaw = optionalString(body, "consumer", { maxLen: 80 })?.trim();
    const rawReqFields = (body as { requiredFields?: unknown }).requiredFields;
    const requiredFields = Array.isArray(rawReqFields)
      ? rawReqFields.filter((f): f is string => typeof f === "string" && f.trim() !== "")
      : undefined;

    const chatKind: WorldChatKind = isWorldChatKind(chatKindRaw) ? chatKindRaw : "group";
    const explicitNonImKind =
      resourceKindRaw ??
      (typeof chatKindRaw === "string" && !isWorldChatKind(chatKindRaw) ? chatKindRaw.trim() : undefined);

    const chatLabel =
      optionalString(body, "chatLabel", { maxLen: 120 })?.trim() ||
      (chatKind === "private" ? "私聊" : "群聊");
    const topicLabel = optionalString(body, "topicLabel", { maxLen: 120 })?.trim();
    const rawName = optionalString(body, "name", { maxLen: 120 })?.trim();
    const name = rawName ? sanitizeSlug(rawName) : sanitizeSlug(`${rawPlatform}-${chatLabel}-${sessionId.slice(-6)}`);

    const onRaw = (body as { on?: unknown }).on;
    if (onRaw !== undefined && !isWorldOnMode(onRaw)) {
      throw badRequest("on 必须为 off、mention 或 all。");
    }
    const backRaw = (body as { back?: unknown }).back;
    if (backRaw !== undefined && !isWorldBackMode(backRaw)) {
      throw badRequest("back 必须为 off、reply 或 send。");
    }
    const emitRaw = (body as { emit?: unknown }).emit;
    if (emitRaw !== undefined && !isWorldEmitMode(emitRaw)) {
      throw badRequest("emit 必须为 final 或 each。");
    }

    const observe = optionalBoolean(body, "observe") ?? false;
    const split = optionalBoolean(body, "split") ?? false;
    const markdown = optionalBoolean(body, "markdown") ?? true;
    const retainHistory = optionalBoolean(body, "retainHistory") ?? false;
    const allowProactiveTool = optionalBoolean(body, "allowProactiveTool");
    const syncDesktopOutput = optionalBoolean(body, "syncDesktopOutput");
    const enabled = optionalBoolean(body, "enabled") ?? true;

    // Platform / Consumer Manifest Compatibility Check (Contract 1 & 2)
    const compatibility = evaluateCompatibility(deps, {
      platform: rawPlatform,
      scopeKey,
      chatKind,
      ...(explicitNonImKind ? { resourceKind: explicitNonImKind } : {}),
      ...(topicLabel ? { topicLabel } : {}),
      on: onRaw ?? "mention",
      observe,
      back: backRaw ?? "reply",
      ...(eventTypeRaw ? { eventType: eventTypeRaw } : {}),
      ...(requiredFields ? { requiredFields } : {}),
      ...(consumerRaw ? { consumer: consumerRaw } : {}),
    });

    if (compatibility.status === "incompatible" || !isWorldPlatform(rawPlatform)) {
      return c.json(
        {
          error: {
            code: compatibility.code || "incompatible_binding",
            message: compatibility.reason || "当前平台或资源类型与 IM 消费者不兼容，无法创建挂载。",
          },
          compatibility,
        },
        422,
      );
    }

    const binding = deps.worldState.upsertBinding({
      name,
      scopeKey,
      sessionId,
      botId,
      platform: rawPlatform,
      chatKind,
      chatLabel,
      ...(topicLabel ? { topicLabel } : {}),
      on: onRaw ?? "mention",
      observe,
      back: backRaw ?? "reply",
      emit: emitRaw ?? "final",
      split,
      markdown,
      retainHistory,
      ...(allowProactiveTool !== undefined ? { allowProactiveTool } : {}),
      ...(syncDesktopOutput !== undefined ? { syncDesktopOutput } : {}),
      enabled,
    });

    // Clear any auto-discovered unbound record so the scope transitions seamlessly to bound.
    deps.worldState.deleteDiscoveredScope(scopeKey);

    // Explicitly synchronize opt-in history policy (default OFF).
    deps.messagingHistory.setPolicy(scopeKey, { retain: retainHistory });
    deps.controller?.sync();

    return c.json({ binding: { ...binding, compatibility }, compatibility }, 201);
  });

  app.patch("/bindings/:name", async (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const existing = deps.worldState.findBinding(name);
    if (!existing) {
      throw new HttpError(404, "world_binding_not_found", "未找到对应的空间挂载规则。");
    }
    const body = await readJson(c);
    const onRaw = (body as { on?: unknown }).on;
    if (onRaw !== undefined && !isWorldOnMode(onRaw)) {
      throw badRequest("on 必须为 off、mention 或 all。");
    }
    const backRaw = (body as { back?: unknown }).back;
    if (backRaw !== undefined && !isWorldBackMode(backRaw)) {
      throw badRequest("back 必须为 off、reply 或 send。");
    }
    const emitRaw = (body as { emit?: unknown }).emit;
    if (emitRaw !== undefined && !isWorldEmitMode(emitRaw)) {
      throw badRequest("emit 必须为 final 或 each。");
    }

    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    const chatLabel = optionalString(body, "chatLabel", { maxLen: 120 })?.trim();
    const rawTopic = (body as { topicLabel?: unknown }).topicLabel;
    const topicLabel =
      rawTopic === null
        ? null
        : typeof rawTopic === "string"
          ? rawTopic.trim() || null
          : undefined;

    const observe = optionalBoolean(body, "observe");
    const split = optionalBoolean(body, "split");
    const markdown = optionalBoolean(body, "markdown");
    const retainHistory = optionalBoolean(body, "retainHistory");
    const allowProactiveTool = optionalBoolean(body, "allowProactiveTool");
    const syncDesktopOutput = optionalBoolean(body, "syncDesktopOutput");
    const enabled = optionalBoolean(body, "enabled");

    const binding = deps.worldState.patchBinding(name, {
      ...(sessionId ? { sessionId } : {}),
      ...(chatLabel ? { chatLabel } : {}),
      ...(topicLabel !== undefined ? { topicLabel } : {}),
      ...(onRaw !== undefined ? { on: onRaw } : {}),
      ...(observe !== undefined ? { observe } : {}),
      ...(backRaw !== undefined ? { back: backRaw } : {}),
      ...(emitRaw !== undefined ? { emit: emitRaw } : {}),
      ...(split !== undefined ? { split } : {}),
      ...(markdown !== undefined ? { markdown } : {}),
      ...(retainHistory !== undefined ? { retainHistory } : {}),
      ...(allowProactiveTool !== undefined ? { allowProactiveTool } : {}),
      ...(syncDesktopOutput !== undefined ? { syncDesktopOutput } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    });

    if (retainHistory !== undefined && binding) {
      deps.messagingHistory.setPolicy(binding.scopeKey, { retain: retainHistory });
    }
    deps.controller?.sync();

    const compatibility = binding
      ? evaluateCompatibility(deps, {
          platform: binding.platform,
          scopeKey: binding.scopeKey,
          chatKind: binding.chatKind,
          topicLabel: binding.topicLabel,
          on: binding.on,
          observe: binding.observe,
          back: binding.back,
        })
      : undefined;

    return c.json({
      binding: binding && compatibility ? { ...binding, compatibility } : binding,
      ...(compatibility ? { compatibility } : {}),
    });
  });

  app.delete("/bindings/:name", (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const deleted = deps.worldState.deleteBinding(name);
    if (!deleted) {
      throw new HttpError(404, "world_binding_not_found", "未找到对应的空间挂载规则。");
    }
    const purgeHistory = c.req.query("purgeHistory") === "true";
    const remaining = deps.worldState
      .listBindings()
      .filter((b) => b.scopeKey === deleted.scopeKey);
    if (purgeHistory || (remaining.length === 0 && deleted.retainHistory)) {
      deps.messagingHistory.setPolicy(deleted.scopeKey, {
        retain: false,
        purgeOnDisable: purgeHistory,
      });
    }
    deps.controller?.sync();
    return c.json({ ok: true, name });
  });

function decodeDiscordBotIdFromToken(rawToken: string): string | undefined {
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

function deriveBotIdFromCredentials(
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

  // ---- Agent-to-Bot Account autoSession rules & Staged Connection Test ----

  app.post("/accounts/test", async (c) => {
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const credentials = parseCredentialsInput((body as { credentials?: unknown }).credentials);
    const rawBotId = optionalString(body, "botId", { maxLen: 200 })?.trim() ?? "";
    const topAppId = optionalString(body, "appId", { maxLen: 200 })?.trim();
    const derivedBotId =
      rawBotId ||
      deriveBotIdFromCredentials(rawPlatform, credentials) ||
      (rawPlatform === "github" ? topAppId : undefined) ||
      "";
    const botId =
      derivedBotId ||
      (rawPlatform === "discord" && Boolean(credentials?.botToken || credentials?.token)
        ? "discord-pending"
        : "");
    if (!botId) {
      throw badRequest("缺少 botId（或可自动识别身份的机器人 Token / GitHub App ID）。");
    }
    const botLabel = optionalString(body, "botLabel", { maxLen: 120 })?.trim();
    const agentId = optionalString(body, "agentId", { maxLen: 200 })?.trim();
    const liveProbe = optionalBoolean(body, "liveProbe");
    const apiBaseUrl = optionalString(body, "apiBaseUrl", { maxLen: 500 })?.trim();
    const gatewayUrl = optionalString(body, "gatewayUrl", { maxLen: 500 })?.trim();

    const testReq: WorldAccountTestRequest = {
      platform: rawPlatform,
      botId,
      ...(botLabel ? { botLabel } : {}),
      ...(agentId ? { agentId } : {}),
      ...(credentials ? { credentials } : {}),
      ...(liveProbe !== undefined ? { liveProbe } : {}),
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
      ...(gatewayUrl ? { gatewayUrl } : {}),
    };

    const key = `${rawPlatform}:${botId}`;
    const legacyHasCreds = (deps.messagingRepo?.listAll() ?? []).some(
      (row) =>
        row.channel === rawPlatform &&
        row.accountId === botId &&
        legacyRowHasCredentials(row.channel, row.config),
    );

    if (deps.controller) {
      if (legacyHasCreds && !deps.controller.hasBotCredentials(rawPlatform, botId)) {
        deps.controller.markBotCredentialsSaved(rawPlatform, botId, true);
      }
      const result = await deps.controller.testAccountConnectionLive(testReq);
      return c.json(result, 200);
    }

    const hasCredentials = fallbackState.credentialPresence.get(key) === true || legacyHasCreds;
    const receiverReady = deps.worldState
      .listAccounts()
      .some((a) => a.enabled && a.platform === rawPlatform && a.botId === botId);
    const hasBindings = deps.worldState
      .listBindings()
      .some((b) => b.enabled && b.platform === rawPlatform && b.botId === botId);
    const discoveredCount = deps.worldState
      .listDiscoveredScopes()
      .filter((d) => d.platform === rawPlatform && d.botId === botId).length;
    const result = diagnoseBotSetupFallback(testReq, {
      hasCredentials,
      receiverReady,
      hasBindings,
      discoveredCount,
    });
    fallbackState.diagnostics.set(key, result);
    return c.json(result, 200);
  });

  app.post("/accounts", async (c) => {
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const credentials = parseCredentialsInput((body as { credentials?: unknown }).credentials);
    const rawBotId = optionalString(body, "botId", { maxLen: 200 })?.trim() ?? "";
    const rawConfig = (body as { config?: unknown }).config;
    const config =
      rawConfig !== null && typeof rawConfig === "object" && !Array.isArray(rawConfig)
        ? (rawConfig as Record<string, unknown>)
        : {};
    const cfgAppId = typeof config.appId === "string" && config.appId.trim() !== "" ? config.appId.trim() : undefined;
    const topAppId = optionalString(body, "appId", { maxLen: 200 })?.trim();
    const botId =
      rawBotId ||
      deriveBotIdFromCredentials(rawPlatform, credentials) ||
      (rawPlatform === "github" ? (topAppId ?? cfgAppId) : undefined) ||
      "";
    if (!botId) {
      throw badRequest("缺少 botId（对于 Discord/Telegram/GitHub，也可通过 Token 或 App ID 自动识别）。");
    }
    const agentId = requireString(body, "agentId", { minLen: 1, maxLen: 200 }).trim();
    const botLabel =
      optionalString(body, "botLabel", { maxLen: 120 })?.trim() ||
      `${PLATFORM_LABELS[rawPlatform]} 机器人 (${botId})`;
    const rawName = optionalString(body, "name", { maxLen: 120 })?.trim();
    const name = rawName ? sanitizeSlug(rawName) : sanitizeSlug(`${rawPlatform}-${botId}`);

    const defaultOnRaw = (body as { defaultOn?: unknown }).defaultOn;
    if (defaultOnRaw !== undefined && !isWorldOnMode(defaultOnRaw)) {
      throw badRequest("defaultOn 必须为 off、mention 或 all。");
    }
    const defaultBackRaw = (body as { defaultBack?: unknown }).defaultBack;
    if (defaultBackRaw !== undefined && !isWorldBackMode(defaultBackRaw)) {
      throw badRequest("defaultBack 必须为 off、reply 或 send。");
    }
    const rawGranularity = (body as { sessionGranularity?: unknown }).sessionGranularity;
    if (
      rawGranularity !== undefined &&
      rawGranularity !== "per_channel" &&
      rawGranularity !== "per_account"
    ) {
      throw badRequest('sessionGranularity 必须为 "per_channel" 或 "per_account"。');
    }
    const rawGroupJoinPolicy = (body as { groupJoinPolicy?: unknown }).groupJoinPolicy;
    if (
      rawGroupJoinPolicy !== undefined &&
      rawGroupJoinPolicy !== "discover_only" &&
      rawGroupJoinPolicy !== "auto_session"
    ) {
      throw badRequest('groupJoinPolicy 必须为 "discover_only" 或 "auto_session"。');
    }
    const rawTurnProgressMode = (body as { turnProgressMode?: unknown }).turnProgressMode;
    if (
      rawTurnProgressMode !== undefined &&
      rawTurnProgressMode !== "off" &&
      rawTurnProgressMode !== "reaction" &&
      rawTurnProgressMode !== "live_edit"
    ) {
      throw badRequest('turnProgressMode 必须为 "off"、"reaction" 或 "live_edit"。');
    }

    const autoSession = optionalBoolean(body, "autoSession") ?? true;
    const retainHistory = optionalBoolean(body, "retainHistory") ?? false;
    const enabled = optionalBoolean(body, "enabled") ?? true;
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    const runDiagnostic = optionalBoolean(body, "runDiagnostic") ?? false;
    const liveProbe = optionalBoolean(body, "liveProbe");
    const topLiveTransport = optionalBoolean(body, "liveTransport");
    const topApiBaseUrl = optionalString(body, "apiBaseUrl", { maxLen: 500 })?.trim();
    const topGatewayUrl = optionalString(body, "gatewayUrl", { maxLen: 500 })?.trim();
    const topInstallationId = optionalString(body, "installationId", { maxLen: 100 })?.trim();
    const topRepos = parseReposList((body as { repos?: unknown }).repos);
    const existingAccount = deps.worldState
      .listAccounts()
      .find((a) => a.name === name || (a.platform === rawPlatform && a.botId === botId));
    const existingSafeConfig: Record<string, unknown> = existingAccount
      ? Object.fromEntries(
          Object.entries(existingAccount.config ?? {}).filter(([k]) => !/secret|token|password|key|pem/i.test(k)),
        )
      : {};
    // Never persist raw secret fields (`appSecret`, `token`, `botToken`, `privateKeyPem`, `privateKeyPath`)
    // via the World account metadata route. Non-secret metadata (`liveTransport`, `apiBaseUrl`, `gatewayUrl`,
    // `appId`, `installationId`, `repos`, `sessionGranularity`) is preserved safely and merged with existing config.
    const incomingSafeConfig: Record<string, unknown> = Object.fromEntries(
      Object.entries(config).filter(([k]) => !/secret|token|password|key|pem/i.test(k)),
    );
    const safeConfig: Record<string, unknown> = {
      ...existingSafeConfig,
      ...incomingSafeConfig,
    };
    if (topLiveTransport !== undefined) safeConfig.liveTransport = topLiveTransport;
    if (topApiBaseUrl) safeConfig.apiBaseUrl = topApiBaseUrl;
    if (topGatewayUrl) safeConfig.gatewayUrl = topGatewayUrl;
    if (rawGranularity !== undefined) safeConfig.sessionGranularity = rawGranularity;
    else if (typeof safeConfig.sessionGranularity === "string") {
      safeConfig.sessionGranularity = normalizeWorldSessionGranularity(safeConfig.sessionGranularity);
    }
    if (rawGroupJoinPolicy !== undefined) safeConfig.groupJoinPolicy = rawGroupJoinPolicy;
    else if (typeof safeConfig.groupJoinPolicy === "string") {
      safeConfig.groupJoinPolicy = normalizeWorldGroupJoinPolicy(safeConfig.groupJoinPolicy);
    }
    if (rawTurnProgressMode !== undefined) safeConfig.turnProgressMode = rawTurnProgressMode;
    else if (typeof safeConfig.turnProgressMode === "string") {
      safeConfig.turnProgressMode = normalizeWorldTurnProgressMode(safeConfig.turnProgressMode);
    }
    const effectiveAppId = credentials?.appId ?? topAppId;
    if (effectiveAppId) safeConfig.appId = effectiveAppId;
    const effectiveInstallationId = credentials?.installationId ?? topInstallationId;
    if (effectiveInstallationId) safeConfig.installationId = effectiveInstallationId;
    const effectiveRepos = credentials?.repos ?? topRepos ?? parseReposList(config.repos);
    if (effectiveRepos) safeConfig.repos = effectiveRepos;

    const key = `${rawPlatform}:${botId}`;
    const suppliedSecret = hasSecretCredential(credentials);
    if (suppliedSecret && credentials) {
      fallbackState.credentialPresence.set(key, true);
      deps.controller?.saveBotCredentials(rawPlatform, botId, credentials);
      persistLegacyCredentials(deps, rawPlatform, botId, sessionId, credentials);
    }

    const account = deps.worldState.upsertAccount({
      name,
      platform: rawPlatform,
      botId,
      botLabel,
      agentId,
      autoSession,
      defaultOn: defaultOnRaw ?? "mention",
      defaultBack: defaultBackRaw ?? "reply",
      retainHistory,
      enabled,
      config: safeConfig,
    });
    if (deps.controller) {
      await deps.controller.syncAsync();
    }

    const legacyHasCreds = (deps.messagingRepo?.listAll() ?? []).some(
      (row) =>
        row.channel === rawPlatform &&
        row.accountId === botId &&
        legacyRowHasCredentials(row.channel, row.config),
    );
    const hasCredentials = Boolean(
      deps.controller?.hasBotCredentials(rawPlatform, botId) ||
        fallbackState.credentialPresence.get(key) ||
        legacyHasCreds,
    );

    const effectiveApiBaseUrl =
      topApiBaseUrl ||
      (typeof safeConfig.apiBaseUrl === "string" ? safeConfig.apiBaseUrl : undefined);
    const effectiveGatewayUrl =
      topGatewayUrl ||
      (typeof safeConfig.gatewayUrl === "string" ? safeConfig.gatewayUrl : undefined);

    let diagnostic: WorldDiagnosticResult | undefined;
    if (credentials || runDiagnostic) {
      const testReq: WorldAccountTestRequest = {
        platform: rawPlatform,
        botId,
        botLabel,
        agentId,
        ...(credentials ? { credentials } : {}),
        ...(liveProbe !== undefined ? { liveProbe } : {}),
        ...(effectiveApiBaseUrl ? { apiBaseUrl: effectiveApiBaseUrl } : {}),
        ...(effectiveGatewayUrl ? { gatewayUrl: effectiveGatewayUrl } : {}),
      };
      if (deps.controller) {
        diagnostic = await deps.controller.testAccountConnectionLive(testReq);
      } else {
        diagnostic = diagnoseBotSetupFallback(testReq, {
          hasCredentials,
          receiverReady: enabled,
        });
        fallbackState.diagnostics.set(key, diagnostic);
      }
    }

    return c.json({ account, hasCredentials, ...(diagnostic ? { diagnostic } : {}) }, 201);
  });

  app.delete("/accounts/:name", async (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const removed = deps.worldState.deleteAccount(name);
    if (!removed) {
      throw new HttpError(404, "world_account_not_found", "未找到对应的机器人整号绑定规则。");
    }
    if (deps.controller) {
      await deps.controller.syncAsync();
    }
    return c.json({ ok: true, name });
  });

  // ---- Trusted Controllers (Human Owners / Revoke) ----

  app.get("/accounts/:name/controllers", (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const account = deps.worldState.findAccount(name);
    if (!account) {
      throw new HttpError(404, "world_account_not_found", `未找到机器人账号「${name}」。`);
    }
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
    return c.json({
      accountName: account.name,
      platform: account.platform,
      botId: account.botId,
      controllers,
      recentSpeakers,
    });
  });

  app.post("/accounts/:name/controllers", async (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const body = await readJson(c);
    const senderId = requireString(body, "senderId", { minLen: 1, maxLen: 200 }).trim();
    const label = optionalString(body, "label", { maxLen: 120 })?.trim();
    const sourceScopeKey = optionalString(body, "sourceScopeKey", { maxLen: 240 })?.trim();
    const sourceChatLabel = optionalString(body, "sourceChatLabel", { maxLen: 120 })?.trim();

    if (deps.controller) {
      try {
        const res = deps.controller.grantAccountController(name, {
          senderId,
          ...(label ? { label } : {}),
          ...(sourceScopeKey ? { sourceScopeKey } : {}),
          ...(sourceChatLabel ? { sourceChatLabel } : {}),
        });
        return c.json(
          {
            ok: true,
            accountName: res.account.name,
            controllers: res.controllers,
            recentSpeakers: deps.controller.listBotRecentSpeakers(
              res.account.platform,
              res.account.botId,
            ),
          },
          201,
        );
      } catch (err) {
        if (err instanceof WorldControllerError) {
          throw new HttpError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }

    const account = deps.worldState.findAccount(name);
    if (!account) {
      throw new HttpError(404, "world_account_not_found", `未找到机器人账号「${name}」。`);
    }
    const existing = normalizeWorldControllers(account.config.controllers);
    const nextControllers = [
      ...existing.filter((item) => item.senderId !== senderId),
      {
        senderId,
        ...(label ? { label } : {}),
        ...(sourceScopeKey ? { sourceScopeKey } : {}),
        ...(sourceChatLabel ? { sourceChatLabel } : {}),
        grantedAt: new Date().toISOString(),
      },
    ];
    deps.worldState.upsertAccount({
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
      config: { ...account.config, controllers: nextControllers },
    });
    const recentSpeakers = deps.worldState
      .listRecentSpeakers({ platform: account.platform, botId: account.botId })
      .map((sp) => ({
        ...sp,
        isTrusted: nextControllers.some((ctrl) => ctrl.senderId === sp.senderId),
      }));
    return c.json({ ok: true, accountName: account.name, controllers: nextControllers, recentSpeakers }, 201);
  });

  app.delete("/accounts/:name/controllers/:senderId", (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const senderId = safeDecodeParam(c.req.param("senderId")).trim();
    if (!senderId) throw badRequest("senderId 不能为空。");

    if (deps.controller) {
      try {
        const res = deps.controller.revokeAccountController(name, senderId);
        return c.json({
          ok: true,
          removed: res.removed,
          accountName: res.account.name,
          controllers: res.controllers,
          recentSpeakers: deps.controller.listBotRecentSpeakers(
            res.account.platform,
            res.account.botId,
          ),
        });
      } catch (err) {
        if (err instanceof WorldControllerError) {
          throw new HttpError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }

    const account = deps.worldState.findAccount(name);
    if (!account) {
      throw new HttpError(404, "world_account_not_found", `未找到机器人账号「${name}」。`);
    }
    const existing = normalizeWorldControllers(account.config.controllers);
    const nextControllers = existing.filter((item) => item.senderId !== senderId);
    const removed = nextControllers.length !== existing.length;
    deps.worldState.upsertAccount({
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
      config: { ...account.config, controllers: nextControllers },
    });
    const recentSpeakers = deps.worldState
      .listRecentSpeakers({ platform: account.platform, botId: account.botId })
      .map((sp) => ({
        ...sp,
        isTrusted: nextControllers.some((ctrl) => ctrl.senderId === sp.senderId),
      }));
    return c.json({ ok: true, removed, accountName: account.name, controllers: nextControllers, recentSpeakers });
  });

  app.patch("/accounts/:name/security", async (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const body = await readJson(c);
    const rawPolicy = (body as { memberToolPolicy?: unknown }).memberToolPolicy;
    const rawProgressMode = (body as { turnProgressMode?: unknown }).turnProgressMode;

    if (rawPolicy === undefined && rawProgressMode === undefined) {
      throw badRequest("请至少提供 memberToolPolicy 或 turnProgressMode 之一。");
    }

    let policy: WorldMemberToolPolicy | undefined;
    if (rawPolicy !== undefined) {
      if (
        rawPolicy !== "chat_only" &&
        rawPolicy !== "workspace_readonly" &&
        rawPolicy !== "inherit"
      ) {
        throw badRequest('memberToolPolicy 必须为 "chat_only"、"workspace_readonly" 或 "inherit"。');
      }
      policy = rawPolicy;
    }

    let turnProgressMode: WorldTurnProgressMode | undefined;
    if (rawProgressMode !== undefined) {
      if (
        rawProgressMode !== "off" &&
        rawProgressMode !== "reaction" &&
        rawProgressMode !== "live_edit"
      ) {
        throw badRequest('turnProgressMode 必须为 "off"、"reaction" 或 "live_edit"。');
      }
      turnProgressMode = rawProgressMode;
    }

    if (deps.controller) {
      try {
        const res = deps.controller.setAccountSecuritySettings(name, {
          ...(policy !== undefined ? { memberToolPolicy: policy } : {}),
          ...(turnProgressMode !== undefined ? { turnProgressMode } : {}),
        });
        return c.json({
          ok: true,
          accountName: res.account.name,
          memberToolPolicy: res.memberToolPolicy,
          turnProgressMode: res.turnProgressMode,
        });
      } catch (err) {
        if (err instanceof WorldControllerError) {
          throw new HttpError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }

    const account = deps.worldState.findAccount(name);
    if (!account) {
      throw new HttpError(404, "world_account_not_found", `未找到机器人账号「${name}」。`);
    }
    const nextPolicy = policy ?? normalizeWorldMemberToolPolicy(account.config.memberToolPolicy);
    const nextProgress =
      turnProgressMode ??
      normalizeWorldTurnProgressMode(account.turnProgressMode ?? account.config.turnProgressMode);
    deps.worldState.upsertAccount({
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
    return c.json({
      ok: true,
      accountName: account.name,
      memberToolPolicy: nextPolicy,
      turnProgressMode: nextProgress,
    });
  });

  app.patch("/accounts/:name/granularity", async (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const body = await readJson(c);
    const rawGranularity = (body as { sessionGranularity?: unknown }).sessionGranularity;
    if (rawGranularity !== "per_channel" && rawGranularity !== "per_account") {
      throw badRequest('sessionGranularity 必须为 "per_channel" 或 "per_account"。');
    }
    const granularity: WorldSessionGranularity = rawGranularity;

    if (deps.controller) {
      try {
        const res = deps.controller.setAccountSessionGranularity(name, granularity);
        return c.json({
          ok: true,
          accountName: res.account.name,
          sessionGranularity: res.sessionGranularity,
          ...(res.accountSessionId ? { accountSessionId: res.accountSessionId } : {}),
        });
      } catch (err) {
        rethrowControllerError(err);
      }
    }

    const account = deps.worldState.findAccount(name);
    if (!account) {
      throw new HttpError(404, "world_account_not_found", `未找到机器人账号「${name}」。`);
    }
    const updated = deps.worldState.upsertAccount({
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
      config: { ...account.config, sessionGranularity: granularity },
    });
    return c.json({
      ok: true,
      accountName: updated.name,
      sessionGranularity: updated.sessionGranularity ?? granularity,
      ...(updated.accountSessionId ? { accountSessionId: updated.accountSessionId } : {}),
    });
  });

  // ---- Local Visual Approvals ----

  app.get("/approvals", (c) => {
    const rawStatus = c.req.query("status");
    let status: WorldApprovalStatus | undefined;
    if (rawStatus !== undefined) {
      if (rawStatus !== "pending" && rawStatus !== "approved" && rawStatus !== "rejected") {
        throw badRequest("status 必须为 pending、approved 或 rejected。");
      }
      status = rawStatus;
    }
    const approvals = deps.worldState.listApprovals(status);
    return c.json({
      approvals,
      pendingCount: approvals.filter((a) => a.status === "pending").length,
    });
  });

  app.post("/approvals", async (c) => {
    const body = await readJson(c);
    const kindRaw = (body as { kind?: unknown }).kind;
    if (!isWorldApprovalKind(kindRaw)) {
      throw badRequest("kind 必须为 cross_group_share、group_reopen、file_send 或 github_pr_merge。");
    }
    const title = requireString(body, "title", { minLen: 1, maxLen: 200 }).trim();
    const summary = requireString(body, "summary", { minLen: 1, maxLen: 500 }).trim();
    const impact = requireString(body, "impact", { minLen: 1, maxLen: 500 }).trim();
    const sourceScopeKey = optionalString(body, "sourceScopeKey", { maxLen: 200 })?.trim();
    const targetScopeKey = optionalString(body, "targetScopeKey", { maxLen: 200 })?.trim();
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    const requestedBy = optionalString(body, "requestedBy", { maxLen: 120 })?.trim();
    const rawPayload = (body as { payload?: unknown }).payload;
    const payload =
      rawPayload !== null && typeof rawPayload === "object" && !Array.isArray(rawPayload)
        ? (rawPayload as Record<string, unknown>)
        : {};

    const approval = deps.worldState.createApproval({
      kind: kindRaw,
      title,
      summary,
      impact,
      ...(sourceScopeKey ? { sourceScopeKey } : {}),
      ...(targetScopeKey ? { targetScopeKey } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(requestedBy ? { requestedBy } : {}),
      payload,
    });
    return c.json({ approval }, 201);
  });

  app.post("/approvals/github-pr-merge", async (c) => {
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 240 }).trim();
    const rawMethod = optionalString(body, "mergeMethod", { maxLen: 20 })?.trim();
    if (
      rawMethod !== undefined &&
      rawMethod !== "merge" &&
      rawMethod !== "squash" &&
      rawMethod !== "rebase"
    ) {
      throw badRequest('mergeMethod 必须为 "merge"、"squash" 或 "rebase"。');
    }
    const mergeMethod: "merge" | "squash" | "rebase" | undefined = rawMethod;
    const commitTitle = optionalString(body, "commitTitle", { maxLen: 256 })?.trim();
    const commitMessage = optionalString(body, "commitMessage", { maxLen: 4_000 })?.trim();
    const sha = optionalString(body, "sha", { maxLen: 80 })?.trim();
    const reason = optionalString(body, "reason", { maxLen: 500 })?.trim();
    const requestedBy =
      optionalString(body, "requestedBy", { maxLen: 120 })?.trim() ??
      c.var.user?.userId ??
      "local_user";

    if (deps.controller) {
      try {
        const result = deps.controller.requestGitHubPrMerge(scopeKey, {
          ...(mergeMethod ? { mergeMethod } : {}),
          ...(commitTitle ? { commitTitle } : {}),
          ...(commitMessage ? { commitMessage } : {}),
          ...(sha ? { sha } : {}),
          ...(reason ? { reason } : {}),
          requestedBy,
        });
        return c.json(result, 201);
      } catch (err) {
        rethrowControllerError(err);
      }
    }

    const ghParsed = parseGitHubScopePath(scopeKey);
    if (!ghParsed || ghParsed.resourceKind === "discussion") {
      throw new HttpError(
        400,
        "invalid_github_pr_scope",
        "合并 GitHub PR 审批需要有效的 GitHub PR 空间路径（例如 github/<botId>/repo/<owner>/<repo>/pr/<num>）。",
      );
    }
    const effectiveMethod = mergeMethod ?? "merge";
    const prLabel = `${ghParsed.owner}/${ghParsed.repo} #${ghParsed.number}`;
    const approval = deps.worldState.createApproval({
      kind: "github_pr_merge",
      title: `合并 GitHub PR：${prLabel}`,
      summary: reason
        ? `请求使用 ${effectiveMethod} 方式合并 PR ${prLabel}：${reason}`
        : `请求使用 ${effectiveMethod} 方式合并 PR ${prLabel}。`,
      impact: `批准后将调用 GitHub API（${effectiveMethod}）将 ${prLabel} 合并至目标分支；若 GitHub App 未开通 Contents: Read & Write 权限，将返回明确权限提示。`,
      sourceScopeKey: scopeKey,
      targetScopeKey: scopeKey,
      requestedBy,
      payload: {
        platform: "github",
        botId: ghParsed.botId,
        owner: ghParsed.owner,
        repo: ghParsed.repo,
        prNumber: ghParsed.number,
        mergeMethod: effectiveMethod,
        ...(commitTitle ? { commitTitle } : {}),
        ...(commitMessage ? { commitMessage } : {}),
        ...(sha ? { sha } : {}),
        ...(reason ? { reason } : {}),
      },
    });
    return c.json({ approval }, 201);
  });

  app.post("/approvals/:id/card", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未启动。");
    }
    const id = safeDecodeParam(c.req.param("id")).trim();
    const approval = deps.worldState.findApproval(id);
    if (!approval) {
      throw new HttpError(404, "world_approval_not_found", "未找到对应的审批请求。");
    }
    const body = await readOptionalJson(c);
    const targetScopeKey = optionalString(body, "targetScopeKey", { maxLen: 200 })?.trim();
    const result = await deps.controller.dispatchNativeApprovalCard(approval, {
      ...(targetScopeKey ? { targetScopeKey } : {}),
    });
    return c.json(result, result.ok ? 200 : 400);
  });

  app.post("/approvals/:id/resolve", async (c) => {
    const id = safeDecodeParam(c.req.param("id")).trim();
    const body = await readJson(c);
    const rawDecision = (body as { decision?: unknown }).decision;
    const decision =
      rawDecision === "approve" || rawDecision === "approved"
        ? "approved"
        : rawDecision === "reject" || rawDecision === "rejected"
          ? "rejected"
          : null;
    if (!decision) {
      throw badRequest("decision 必须为 approve 或 reject。");
    }
    const note = optionalString(body, "note", { maxLen: 500 })?.trim();
    const interactionId = optionalString(body, "interactionId", { maxLen: 200 })?.trim();
    const vvRaw = (body as { viewVersion?: unknown }).viewVersion;
    if (vvRaw !== undefined && (typeof vvRaw !== "number" || !Number.isFinite(vvRaw))) {
      throw badRequest("viewVersion 必须为正整数。");
    }
    const viewVersion = vvRaw !== undefined ? Math.floor(vvRaw) : undefined;
    const resolvedBy = c.var.user?.userId ?? "local_user";

    if (deps.controller) {
      const outcome = await deps.controller.resolveApprovalWithGuard(id, {
        decision,
        resolvedBy,
        ...(note ? { note } : {}),
        ...(viewVersion !== undefined ? { viewVersion } : {}),
        ...(interactionId ? { interactionId } : {}),
      });
      if (outcome.status === "not_found") {
        throw new HttpError(404, "world_approval_not_found", "未找到对应的审批请求。");
      }
      if (outcome.status === "duplicate") {
        return c.json({
          approval: outcome.approval,
          ...(outcome.effect ? { effect: outcome.effect } : {}),
          duplicate: true,
          guardStatus: "duplicate",
        });
      }
      if (outcome.status === "stale_view") {
        return c.json(
          {
            error: {
              code: "stale_view",
              message: outcome.reason,
              details: {
                currentViewVersion: String(outcome.currentViewVersion),
                status: outcome.approval.status,
              },
            },
            approval: outcome.approval,
          },
          409,
        );
      }
      if (outcome.status === "already_resolved") {
        return c.json(
          {
            error: {
              code: "already_resolved",
              message: outcome.reason,
              details: {
                currentViewVersion: String(outcome.approval.viewVersion ?? 1),
                status: outcome.approval.status,
              },
            },
            approval: outcome.approval,
          },
          409,
        );
      }
      return c.json({
        approval: outcome.approval,
        effect: outcome.effect,
        duplicate: false,
        guardStatus: "accepted",
      });
    }

    // Fallback when routes run without a mounted WorldLiveController (still full guard!)
    const guarded = deps.worldState.resolveApprovalGuarded(id, {
      decision,
      resolvedBy,
      ...(note ? { note } : {}),
      ...(viewVersion !== undefined ? { viewVersion } : {}),
      ...(interactionId ? { interactionId } : {}),
    });
    if (guarded.status === "not_found") {
      throw new HttpError(404, "world_approval_not_found", "未找到对应的审批请求。");
    }
    if (guarded.status === "duplicate") {
      return c.json({
        approval: guarded.approval,
        ...(guarded.cachedEffect ? { effect: guarded.cachedEffect } : {}),
        duplicate: true,
        guardStatus: "duplicate",
      });
    }
    if (guarded.status === "stale_view") {
      return c.json(
        {
          error: {
            code: "stale_view",
            message: guarded.reason,
            details: {
              currentViewVersion: String(guarded.currentViewVersion),
              status: guarded.approval.status,
            },
          },
          approval: guarded.approval,
        },
        409,
      );
    }
    if (guarded.status === "already_resolved") {
      return c.json(
        {
          error: {
            code: "already_resolved",
            message: guarded.reason,
            details: {
              currentViewVersion: String(guarded.approval.viewVersion ?? 1),
              status: guarded.approval.status,
            },
          },
          approval: guarded.approval,
        },
        409,
      );
    }
    return c.json({
      approval: guarded.approval,
      duplicate: false,
      guardStatus: "accepted",
    });
  });

  return app;
}
