/**
 * Typed HTTP client for the World Management API (`/api/world/...`).
 * Uses Penguin's shared `apiFetch` transport so auth cookies, error wrapping,
 * and machine routing behave identically to every other panel.
 */
import {
  parseGitHubScopePath,
  type WorldAccountCredentialsInput,
  type WorldAccountRecord,
  type WorldAccountTestRequest,
  type WorldActivityEntry,
  type WorldApprovalRecord,
  type WorldBackMode,
  type WorldBindingRecord,
  type WorldBotInfo,
  type WorldChatKind,
  type WorldCompatibilityResult,
  type WorldCompatibilityStatus,
  type WorldCursorRecord,
  type WorldDeliveryRecord,
  type WorldDeliveryState,
  type WorldDiagnosticResult,
  type WorldEmitMode,
  type WorldExplainRequest,
  type WorldExplainResponse,
  type WorldGitHubResourceKind,
  type WorldGroupJoinPolicy,
  type WorldHistoryPolicy,
  type WorldHistorySource,
  type WorldHookFilterDirection,
  type WorldHookFilterOnError,
  type WorldHookFilterRule,
  type WorldInboundFilterKind,
  type WorldInboundFilterRule,
  type WorldMemberToolPolicy,
  type WorldOnMode,
  type WorldOverviewResponse,
  type WorldPendingOwnerClaim,
  type WorldPlatform,
  type WorldQuestionOption,
  type WorldQuestionRecord,
  type WorldQuestionStatus,
  type WorldRecentSpeakerRecord,
  type WorldRelaySessionResult,
  type WorldResolveApprovalResponse,
  type WorldRuntimeStatus,
  type WorldScopeMessagesResponse,
  type WorldSessionGranularity,
  type WorldStopTurnResult,
  type WorldTrustedControllerRecord,
  type WorldTurnProgressMode,
  type WorldWorkerRunRecord,
  type WorldWorkerRunStatus,
} from "../../world-vocabulary";
import { apiFetch } from "@prismshadow/penguin-web/internal";

export type {
  WorldAccountCredentialsInput,
  WorldGroupJoinPolicy,
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldHookFilterRule,
  WorldInboundFilterKind,
  WorldInboundFilterRule,
  WorldQuestionOption,
  WorldQuestionRecord,
  WorldQuestionStatus,
  WorldRelaySessionResult,
  WorldSessionGranularity,
  WorldStopTurnResult,
  WorldTurnProgressMode,
  WorldWorkerRunRecord,
  WorldWorkerRunStatus,
};

export const WORLD_PLATFORM_META: Readonly<
  Record<
    WorldPlatform,
    {
      label: string;
      badgeLabel: string;
      tone: "info" | "neutral";
      nonIm?: boolean;
    }
  >
> = {
  qq: { label: "QQ", badgeLabel: "QQ", tone: "info" },
  feishu: { label: "飞书", badgeLabel: "飞书", tone: "info" },
  telegram: { label: "Telegram", badgeLabel: "Telegram", tone: "info" },
  discord: { label: "Discord", badgeLabel: "Discord", tone: "info" },
  wechat: { label: "微信", badgeLabel: "微信", tone: "info" },
  github: {
    label: "GitHub",
    badgeLabel: "GitHub 代码仓",
    tone: "neutral",
    nonIm: true,
  },
};

export interface ParsedGitHubScope {
  botId?: string;
  owner?: string;
  repoName?: string;
  repo: string;
  resourceKind?: WorldGitHubResourceKind;
  itemKind?: "Issue" | "PR" | "Discussion";
  itemNumber?: string;
}

export interface GitHubResourceBadgeMeta {
  resourceKind: WorldGitHubResourceKind;
  label: string;
  shortLabel: "Issue" | "PR" | "Discussion";
  tone: "success" | "info" | "attention";
}

/**
 * Extracts structured repository + optional Issue / PR / Discussion info from a
 * GitHub World scopeKey such as:
 * - `github/6296498/repo/SXP-Simon/world-sandbox-test/issue/1`
 * - `github/6296498/repo/SXP-Simon/world-sandbox-test/pr/2`
 * - `github/6296498/repo/SXP-Simon/world-sandbox-test/discussion/3`
 */
export function parseGitHubScopeKey(scopeKey?: string): ParsedGitHubScope | null {
  if (!scopeKey) return null;
  const canonical = parseGitHubScopePath(scopeKey);
  if (canonical) {
    const itemKind =
      canonical.resourceKind === "pr"
        ? "PR"
        : canonical.resourceKind === "discussion"
          ? "Discussion"
          : "Issue";
    return {
      botId: canonical.botId,
      owner: canonical.owner,
      repoName: canonical.repo,
      repo: `${canonical.owner}/${canonical.repo}`,
      resourceKind: canonical.resourceKind,
      itemKind,
      itemNumber: String(canonical.number),
    };
  }
  const parts = scopeKey.split("/").filter(Boolean);
  if (parts[0] !== "github" || parts[2] !== "repo" || parts.length < 5) return null;
  const botId = parts[1];
  const owner = parts[3]!;
  const repoName = parts[4]!;
  const repo = `${owner}/${repoName}`;
  const kindRaw = parts[5]?.toLowerCase();
  const num = parts[6];
  if ((kindRaw === "issue" || kindRaw === "issues") && num) {
    return { botId, owner, repoName, repo, resourceKind: "issue", itemKind: "Issue", itemNumber: num };
  }
  if ((kindRaw === "pr" || kindRaw === "pull" || kindRaw === "pulls") && num) {
    return { botId, owner, repoName, repo, resourceKind: "pr", itemKind: "PR", itemNumber: num };
  }
  if ((kindRaw === "discussion" || kindRaw === "discussions") && num) {
    return {
      botId,
      owner,
      repoName,
      repo,
      resourceKind: "discussion",
      itemKind: "Discussion",
      itemNumber: num,
    };
  }
  return { botId, owner, repoName, repo };
}

/**
 * Returns distinct, plain-Chinese visual badge metadata for GitHub 3-resource scopes
 * (`Issue #N`, `PR #N · 代码审查`, `Discussion #N · 讨论区`).
 */
export function getGitHubResourceBadgeMeta(scopeKey?: string): GitHubResourceBadgeMeta | null {
  const parsed = parseGitHubScopeKey(scopeKey);
  if (!parsed?.resourceKind || !parsed.itemNumber) return null;
  if (parsed.resourceKind === "pr") {
    return {
      resourceKind: "pr",
      label: `PR #${parsed.itemNumber} · 代码审查`,
      shortLabel: "PR",
      tone: "info",
    };
  }
  if (parsed.resourceKind === "discussion") {
    return {
      resourceKind: "discussion",
      label: `Discussion #${parsed.itemNumber} · 讨论区`,
      shortLabel: "Discussion",
      tone: "attention",
    };
  }
  return {
    resourceKind: "issue",
    label: `Issue #${parsed.itemNumber}`,
    shortLabel: "Issue",
    tone: "success",
  };
}

export const DELIVERY_BADGE_META: Readonly<
  Record<
    WorldDeliveryState,
    { label: string; hint: string; tone: "success" | "info" | "neutral" | "attention" | "danger" }
  >
> = {
  waiting: {
    label: "等待发送",
    hint: "消息正在排队，马上就会发出。",
    tone: "neutral",
  },
  running_deferred: {
    label: "后台处理中",
    hint: "AI 正在后台继续思考，完成后会再次核对目标再发回群里。",
    tone: "info",
  },
  delivered: {
    label: "已送达",
    hint: "回复已经成功发送到聊天窗口。",
    tone: "success",
  },
  reply_expired: {
    label: "回复已过期",
    hint: "超过了平台允许回复原消息的时间，已自动停止发送，避免误发。",
    tone: "attention",
  },
  blocked_target_changed: {
    label: "目标变更已拦截",
    hint: "目标群聊或绑定对话发生了变化，为防发错群已自动拦截。",
    tone: "danger",
  },
  uncertain: {
    label: "结果不明",
    hint: "网络波动导致无法确认对方是否收到，请到群里看一眼。",
    tone: "attention",
  },
};

export const COMPATIBILITY_BADGE_META: Readonly<
  Record<
    WorldCompatibilityStatus,
    { label: string; hint: string; tone: "success" | "attention" | "danger" }
  >
> = {
  compatible: {
    label: "完全支持",
    hint: "当前平台和回复规则完全匹配，可以放心使用。",
    tone: "success",
  },
  degraded: {
    label: "部分受限",
    hint: "可以正常聊天，但有少量平台限制需要注意。",
    tone: "attention",
  },
  incompatible: {
    label: "暂不支持",
    hint: "该类型暂不支持自动聊天，已自动拦下。",
    tone: "danger",
  },
};

export interface TransportBadgeMeta {
  label: string;
  tone: "success" | "attention" | "danger" | "neutral";
  detail?: string;
}

export function getTransportBadgeMeta(
  bot: Pick<
    WorldBotInfo,
    "transportMode" | "transportState" | "reconnectAttempts" | "identityLabel" | "lastTransportError"
  >,
): TransportBadgeMeta {
  const state = bot.transportState;
  if (state === "connected") {
    return {
      label: "在线长连接",
      tone: "success",
      ...(bot.identityLabel ? { detail: bot.identityLabel } : {}),
    };
  }
  if (state === "reconnecting" || state === "connecting") {
    const attempts = bot.reconnectAttempts ?? 0;
    return {
      label: attempts > 0 ? `断线重连中 · 第 ${attempts} 次` : "断线重连中",
      tone: "attention",
      ...(bot.lastTransportError ? { detail: bot.lastTransportError } : {}),
    };
  }
  if (state === "error") {
    return {
      label: "连接异常",
      tone: "danger",
      ...(bot.lastTransportError ? { detail: bot.lastTransportError } : {}),
    };
  }
  return {
    label: "本地演示",
    tone: "neutral",
  };
}

export const HISTORY_SOURCE_BADGE_META: Readonly<
  Record<WorldHistorySource, { label: string; tone: "info" | "neutral" | "attention" }>
> = {
  remote: { label: "平台远端历史", tone: "info" },
  local_db: { label: "本机局部记录", tone: "neutral" },
  none: { label: "未开启记录", tone: "attention" },
};

export async function getWorldOverview(): Promise<WorldOverviewResponse> {
  const raw = await apiFetch<Partial<WorldOverviewResponse> | null>("/api/world/overview", {
    server: null,
  });
  return {
    ...(raw ?? {}),
    bots: Array.isArray(raw?.bots) ? raw.bots : [],
    scopes: Array.isArray(raw?.scopes) ? raw.scopes : [],
    bindings: Array.isArray(raw?.bindings) ? raw.bindings : [],
    accounts: Array.isArray(raw?.accounts) ? raw.accounts : [],
    approvals: Array.isArray(raw?.approvals) ? raw.approvals : [],
    ...(Array.isArray(raw?.deliveries) ? { deliveries: raw.deliveries } : {}),
    ...(Array.isArray(raw?.discoveredScopes) ? { discoveredScopes: raw.discoveredScopes } : {}),
    ...(Array.isArray(raw?.cursors) ? { cursors: raw.cursors } : {}),
    ...(Array.isArray(raw?.pendingOwners) ? { pendingOwners: raw.pendingOwners } : {}),
    ...(Array.isArray(raw?.filters) ? { filters: raw.filters } : {}),
    ...(Array.isArray(raw?.workers) ? { workers: raw.workers } : {}),
    ...(Array.isArray(raw?.questions) ? { questions: raw.questions } : {}),
    recentActivity: Array.isArray(raw?.recentActivity) ? raw.recentActivity : [],
  };
}

export interface ListWorldFiltersQuery {
  direction?: WorldHookFilterDirection;
  scopeKey?: string;
  bindingName?: string;
}

export function listWorldFilters(
  filter: ListWorldFiltersQuery = {},
): Promise<{ filters: WorldHookFilterRule[]; count?: number }> {
  return apiFetch("/api/world/filters", {
    query: {
      ...(filter.direction ? { direction: filter.direction } : {}),
      ...(filter.scopeKey ? { scopeKey: filter.scopeKey } : {}),
      ...(filter.bindingName ? { bindingName: filter.bindingName } : {}),
    },
    server: null,
  });
}

export interface UpsertWorldFilterInput {
  name: string;
  scopeKey: string;
  direction?: WorldHookFilterDirection;
  bindingName?: string;
  kind: WorldInboundFilterKind;
  config?: Record<string, unknown>;
  onError?: WorldHookFilterOnError;
  enabled?: boolean;
}

export type UpsertWorldInboundFilterInput = UpsertWorldFilterInput;

export function upsertWorldFilter(
  input: UpsertWorldFilterInput,
): Promise<{ filter: WorldHookFilterRule; filters?: WorldHookFilterRule[] }> {
  return apiFetch("/api/world/filters", {
    method: "POST",
    body: {
      name: input.name,
      scopeKey: input.scopeKey,
      ...(input.direction !== undefined ? { direction: input.direction } : {}),
      ...(input.bindingName ? { bindingName: input.bindingName } : {}),
      kind: input.kind,
      ...(input.config !== undefined ? { config: input.config } : {}),
      ...(input.onError !== undefined ? { onError: input.onError } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    },
    server: null,
  });
}

export const upsertWorldInboundFilter = upsertWorldFilter;

export function deleteWorldFilter(
  name: string,
): Promise<{ ok: true; name: string; removed?: boolean }> {
  return apiFetch(`/api/world/filters/${encodeURIComponent(name)}`, {
    method: "DELETE",
    server: null,
  });
}

export const deleteWorldInboundFilter = deleteWorldFilter;

export function getWorldWorkers(): Promise<{ workers: WorldWorkerRunRecord[]; count?: number }> {
  return apiFetch("/api/world/runtime/workers", { server: null });
}

export function getWorldActivity(
  opts: { scopeKey?: string; limit?: number } = {},
): Promise<{ activities: WorldActivityEntry[]; count: number }> {
  return apiFetch("/api/world/runtime/activity", {
    query: {
      ...(opts.scopeKey ? { scopeKey: opts.scopeKey } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    },
    server: null,
  });
}

export function splitScopeIndependent(scopeKey: string): Promise<{
  binding: WorldBindingRecord;
  newSessionId: string;
  previousSessionId?: string;
  summary: string;
}> {
  return apiFetch(`/api/world/scopes/${encodeURIComponent(scopeKey)}/split-independent`, {
    method: "POST",
    server: null,
  });
}

export function requestCrossGroupShare(
  scopeKey: string,
  targetScopeKey?: string,
): Promise<{ approval: WorldApprovalRecord }> {
  return apiFetch(`/api/world/scopes/${encodeURIComponent(scopeKey)}/request-share`, {
    method: "POST",
    body: targetScopeKey ? { targetScopeKey } : {},
    server: null,
  });
}

export function getWorldRuntimeStatus(): Promise<WorldRuntimeStatus> {
  return apiFetch<WorldRuntimeStatus>("/api/world/runtime/status", { server: null });
}

export function explainWorldRouting(body: WorldExplainRequest): Promise<WorldExplainResponse> {
  return apiFetch<WorldExplainResponse>("/api/world/runtime/explain", {
    method: "POST",
    body,
    server: null,
  });
}

export interface TestWorldAccountPayload extends WorldAccountTestRequest {
  liveProbe?: boolean;
  apiBaseUrl?: string;
  gatewayUrl?: string;
}

export function testWorldAccountConnection(
  payload: TestWorldAccountPayload,
): Promise<WorldDiagnosticResult> {
  return apiFetch<WorldDiagnosticResult>("/api/world/accounts/test", {
    method: "POST",
    body: {
      ...payload,
      ...(payload.liveProbe !== undefined ? { liveProbe: payload.liveProbe } : {}),
      ...(payload.apiBaseUrl ? { apiBaseUrl: payload.apiBaseUrl } : {}),
      ...(payload.gatewayUrl ? { gatewayUrl: payload.gatewayUrl } : {}),
    },
    server: null,
  });
}

export function getWorldDeliveries(
  opts: { scopeKey?: string; bindingName?: string; state?: WorldDeliveryState; limit?: number } = {},
): Promise<{
  deliveries: WorldDeliveryRecord[];
  count: number;
  summary: Record<WorldDeliveryState, number>;
}> {
  return apiFetch("/api/world/runtime/deliveries", {
    query: {
      ...(opts.scopeKey ? { scopeKey: opts.scopeKey } : {}),
      ...(opts.bindingName ? { bindingName: opts.bindingName } : {}),
      ...(opts.state ? { state: opts.state } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    },
    server: null,
  });
}

export function getScopeMessages(
  scopeKey: string,
  opts: { limit?: number; since?: number } = {},
): Promise<WorldScopeMessagesResponse> {
  return apiFetch<WorldScopeMessagesResponse>(
    `/api/world/scopes/${encodeURIComponent(scopeKey)}/messages`,
    {
      query: {
        limit: opts.limit ?? 30,
        ...(opts.since !== undefined ? { since: opts.since } : {}),
      },
      server: null,
    },
  );
}

export function purgeScopeMessages(
  scopeKey: string,
): Promise<{ ok: true; scopeKey: string; deleted: number }> {
  return apiFetch(`/api/world/scopes/${encodeURIComponent(scopeKey)}/messages`, {
    method: "DELETE",
    server: null,
  });
}

export function setScopeHistoryPolicy(
  scopeKey: string,
  body: { retain: boolean; maxMessages?: number; ttlMs?: number; purgeOnDisable?: boolean },
): Promise<{ policy: WorldHistoryPolicy }> {
  return apiFetch(`/api/world/scopes/${encodeURIComponent(scopeKey)}/history-policy`, {
    method: "POST",
    body,
    server: null,
  });
}

export interface CreateWorldBindingPayload {
  name?: string;
  scopeKey: string;
  sessionId: string;
  botId: string;
  platform: WorldPlatform;
  chatKind?: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  on?: WorldOnMode;
  observe?: boolean;
  back?: WorldBackMode;
  emit?: WorldEmitMode;
  split?: boolean;
  markdown?: boolean;
  retainHistory?: boolean;
  allowProactiveTool?: boolean;
  syncDesktopOutput?: boolean;
  inboundFilter?: string;
  outboundFilter?: string;
  enabled?: boolean;
}

export function createWorldBinding(
  body: CreateWorldBindingPayload,
): Promise<{ binding: WorldBindingRecord; compatibility?: WorldCompatibilityResult }> {
  return apiFetch("/api/world/bindings", { method: "POST", body, server: null });
}

export interface PatchWorldBindingPayload {
  sessionId?: string;
  chatLabel?: string;
  topicLabel?: string | null;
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
  enabled?: boolean;
}

export function patchWorldBinding(
  name: string,
  body: PatchWorldBindingPayload,
): Promise<{ binding: WorldBindingRecord; compatibility?: WorldCompatibilityResult }> {
  return apiFetch(`/api/world/bindings/${encodeURIComponent(name)}`, {
    method: "PATCH",
    body,
    server: null,
  });
}

export function deleteWorldBinding(
  name: string,
  opts: { purgeHistory?: boolean } = {},
): Promise<{ ok: true; name: string }> {
  return apiFetch(`/api/world/bindings/${encodeURIComponent(name)}`, {
    method: "DELETE",
    query: opts.purgeHistory ? { purgeHistory: "true" } : undefined,
    server: null,
  });
}

export interface WorldAccountTransportConfig {
  liveTransport?: boolean;
  apiBaseUrl?: string;
  gatewayUrl?: string;
  sessionGranularity?: WorldSessionGranularity;
  groupJoinPolicy?: WorldGroupJoinPolicy;
  installationId?: string;
  repos?: string[];
}

export interface CreateWorldAccountPayload {
  name?: string;
  platform: WorldPlatform;
  botId: string;
  botLabel: string;
  agentId: string;
  autoSession?: boolean;
  sessionGranularity?: WorldSessionGranularity;
  groupJoinPolicy?: WorldGroupJoinPolicy;
  defaultOn?: WorldOnMode;
  defaultBack?: WorldBackMode;
  retainHistory?: boolean;
  enabled?: boolean;
  config?: (WorldAccountTransportConfig & Record<string, unknown>) | Record<string, unknown>;
  credentials?: WorldAccountCredentialsInput;
  sessionId?: string;
}

export function createWorldAccount(
  body: CreateWorldAccountPayload,
): Promise<{ account: WorldAccountRecord }> {
  return apiFetch("/api/world/accounts", { method: "POST", body, server: null });
}

export const saveWorldAccount = createWorldAccount;

export interface WorldAccountControllersResponse {
  ok?: boolean;
  removed?: boolean;
  accountName: string;
  controllers: WorldTrustedControllerRecord[];
  recentSpeakers: WorldRecentSpeakerRecord[];
}

export function grantWorldAccountController(
  accountName: string,
  body: {
    senderId: string;
    label?: string;
    sourceScopeKey?: string;
    sourceChatLabel?: string;
  },
): Promise<WorldAccountControllersResponse> {
  return apiFetch(`/api/world/accounts/${encodeURIComponent(accountName)}/controllers`, {
    method: "POST",
    body,
    server: null,
  });
}

export function revokeWorldAccountController(
  accountName: string,
  senderId: string,
): Promise<WorldAccountControllersResponse> {
  return apiFetch(
    `/api/world/accounts/${encodeURIComponent(accountName)}/controllers/${encodeURIComponent(senderId)}`,
    {
      method: "DELETE",
      server: null,
    },
  );
}

export interface UpdateWorldAccountSecurityPayload {
  memberToolPolicy?: WorldMemberToolPolicy;
  turnProgressMode?: WorldTurnProgressMode;
}

export interface UpdateWorldAccountSecurityResponse {
  ok: true;
  accountName: string;
  memberToolPolicy?: WorldMemberToolPolicy;
  turnProgressMode?: WorldTurnProgressMode;
}

export function updateWorldAccountSecurity(
  accountName: string,
  body: UpdateWorldAccountSecurityPayload,
): Promise<UpdateWorldAccountSecurityResponse> {
  return apiFetch(`/api/world/accounts/${encodeURIComponent(accountName)}/security`, {
    method: "PATCH",
    body,
    server: null,
  });
}

export const updateAccountSecurity = updateWorldAccountSecurity;

export function updateAccountProgressMode(
  accountName: string,
  turnProgressMode: WorldTurnProgressMode,
): Promise<UpdateWorldAccountSecurityResponse> {
  return updateWorldAccountSecurity(accountName, { turnProgressMode });
}

export function stopWorldScopeTurn(
  scopeKey: string,
  sessionId?: string,
  reason?: string,
): Promise<WorldStopTurnResult> {
  return apiFetch<WorldStopTurnResult>("/api/world/runtime/stop", {
    method: "POST",
    body: {
      scopeKey,
      ...(sessionId ? { sessionId } : {}),
      ...(reason ? { reason } : {}),
    },
    server: null,
  });
}

export function relayWorldSession(
  fromScopeKey: string,
  toScopeKey: string,
  force?: boolean,
): Promise<WorldRelaySessionResult> {
  return apiFetch<WorldRelaySessionResult>("/api/world/runtime/relay", {
    method: "POST",
    body: {
      fromScopeKey,
      toScopeKey,
      ...(force !== undefined ? { force } : {}),
    },
    server: null,
  });
}

export interface AnswerWorldQuestionResponse {
  ok: boolean;
  duplicate?: boolean;
  question: WorldQuestionRecord;
  summary: string;
}

export function answerWorldQuestion(
  questionId: string,
  optionId: string,
): Promise<AnswerWorldQuestionResponse> {
  return apiFetch<AnswerWorldQuestionResponse>(
    `/api/world/runtime/questions/${encodeURIComponent(questionId)}/answer`,
    {
      method: "POST",
      body: {
        optionId,
        answeredBy: "local_desktop",
      },
      server: null,
    },
  );
}

export interface ClaimWorldFirstOwnerPayload {
  platform: WorldPlatform;
  botId: string;
  senderId: string;
  label?: string;
  bindPrivateChat?: boolean;
}

export interface ClaimWorldFirstOwnerResponse {
  ok: boolean;
  accountName?: string;
  senderId?: string;
  label?: string;
  boundPrivateChat?: boolean;
  binding?: WorldBindingRecord;
  sessionId?: string;
  summary?: string;
  message?: string;
}

export function claimWorldFirstOwner(
  input: ClaimWorldFirstOwnerPayload,
): Promise<ClaimWorldFirstOwnerResponse> {
  return apiFetch<ClaimWorldFirstOwnerResponse>("/api/world/auth/claim-owner", {
    method: "POST",
    body: {
      platform: input.platform,
      botId: input.botId,
      senderId: input.senderId,
      ...(input.label ? { label: input.label } : {}),
      ...(input.bindPrivateChat !== undefined ? { bindPrivateChat: input.bindPrivateChat } : {}),
    },
    server: null,
  });
}

export type { WorldCursorRecord, WorldPendingOwnerClaim };

export function deleteWorldAccount(name: string): Promise<{ ok: true; name: string }> {
  return apiFetch(`/api/world/accounts/${encodeURIComponent(name)}`, {
    method: "DELETE",
    server: null,
  });
}

export interface ResolveWorldApprovalOptions {
  note?: string;
  viewVersion?: number;
  interactionId?: string;
}

export function resolveWorldApproval(
  id: string,
  decision: "approve" | "reject",
  noteOrOpts?: string | ResolveWorldApprovalOptions,
): Promise<WorldResolveApprovalResponse> {
  const opts: ResolveWorldApprovalOptions =
    typeof noteOrOpts === "string" ? { note: noteOrOpts } : (noteOrOpts ?? {});
  return apiFetch(`/api/world/approvals/${encodeURIComponent(id)}/resolve`, {
    method: "POST",
    body: {
      decision,
      ...(opts.note ? { note: opts.note } : {}),
      ...(opts.viewVersion !== undefined ? { viewVersion: opts.viewVersion } : {}),
      ...(opts.interactionId ? { interactionId: opts.interactionId } : {}),
    },
    server: null,
  });
}

export interface SendWorldApprovalCardResponse {
  ok: boolean;
  approvalId?: string;
  targetScopeKey?: string;
  delivered?: boolean;
  receiptId?: string;
  reason?: string;
}

export function sendApprovalCardToIm(
  approvalId: string,
  targetScopeKey?: string,
): Promise<SendWorldApprovalCardResponse> {
  return apiFetch<SendWorldApprovalCardResponse>(
    `/api/world/approvals/${encodeURIComponent(approvalId)}/card`,
    {
      method: "POST",
      body: targetScopeKey ? { targetScopeKey } : {},
      server: null,
    },
  );
}

/** Human-friendly Chinese fallback error message (never exposes raw technical codes). */
export function friendlyWorldError(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) {
    if (/[\u4e00-\u9fff]/.test(err.message)) return err.message;
  }
  return fallback;
}

/** Safe plain-text clipboard copy helper (works in HTTPS, localhost, plain HTTP, and jsdom). */
export async function copyWorldText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    if (typeof document !== "undefined") {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const copied = typeof document.execCommand === "function" ? document.execCommand("copy") : false;
      document.body.removeChild(ta);
      return copied || true;
    }
  } catch {
    return false;
  }
  return false;
}
