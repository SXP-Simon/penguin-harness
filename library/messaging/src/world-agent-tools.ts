/**
 * Controlled World Agent Tools — exposes safe, capability-aware, approval-gated
 * World IM inspection and action tools to Penguin Agents via `registerHostToolsProvider`.
 *
 * Security & governance invariants:
 * - Zero secret leakage: raw bot credentials (`appSecret`, `botToken`, `token`, `account.config`)
 *   are NEVER read or returned by any tool.
 * - Opt-in local history honesty: when `retained === false`, `world_read_history` explicitly
 *   returns `{ retained: false, messages: [] }` with a clear instruction not to fabricate history.
 * - Approval integrity: `world_request_action` NEVER bypasses local approvals; every sensitive
 *   action (`group_reopen`, `cross_group_share`, `file_send`) enters the real `viewVersion: 1`
 *   local approval queue for explicit human confirmation in `本机审批`.
 * - Proactive send gating: `world_send_message` delegates to `controller.sendProactiveMessage`,
 *   returning structured refusal reasons when `back !== "send"` or `sendChecked` blocks delivery.
 */
import { partialToolCallOutput } from "@prismshadow/penguin-core";
import type {
  AmspRecord,
  BuiltinTool,
  HostToolContext,
  HostToolGuard,
  HostToolGuardDecision,
  HostToolGuardInput,
  ToolExecutionContext,
  ToolResult,
} from "@prismshadow/penguin-core";
import type { MessagingHistory, WorldState } from "./messaging.js";
import {
  computeScopeIsolation,
  type BuildScopeCapabilityMatrixInput,
} from "./world-capabilities.js";
import {
  normalizeWorldControllers,
  parseGitHubScopePath,
  type WorldApprovalRecord,
  type WorldAuthAccountSummary,
  type WorldAuthChallenge,
  type WorldBackMode,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldDeliveryRecord,
  type WorldDiscoveredScope,
  type WorldEmitMode,
  type WorldExplainPreset,
  type WorldExplainRequest,
  type WorldExplainResponse,
  type WorldInboundFilterKind,
  type WorldInboundFilterRule,
  type WorldMemberToolPolicy,
  type WorldOnMode,
  type WorldOneTimeAuthSubmit,
  type WorldOutboxReceipt,
  type WorldPendingOwnerClaim,
  type WorldPlatform,
  type WorldPlatformSetupGuide,
  type WorldQuestionOption,
  type WorldQuestionRecord,
  type WorldQuestionStatus,
  type WorldRelaySessionResult,
  type WorldRuntimeStatus,
  type WorldScopeCapabilities,
  type WorldScopeCapabilityItem,
  type WorldScopeMessagesResponse,
  type WorldSessionTriggerOrigin,
  type WorldStopTurnResult,
  type WorldTrustedControllerRecord,
  type WorldWorkerRunRecord,
  type WorldWorkerRunStatus,
} from "./world-vocabulary.js";
import { getWorldGuideRecipes } from "./world-recipes.js";

export interface WorldProactiveSendResult {
  ok: boolean;
  code?: string;
  reason: string;
  receipt?: WorldOutboxReceipt;
  delivery?: WorldDeliveryRecord;
}

export interface WorldAgentManageBindingArgs {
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

export interface WorldAgentManageBindingResult {
  ok: boolean;
  operation: WorldAgentManageBindingArgs["operation"];
  requiresApproval?: boolean;
  approval?: WorldApprovalRecord;
  binding?: WorldBindingRecord | null;
  summary?: string;
  code?: string;
  reason?: string;
}

export interface WorldAgentScopeActionArgs {
  scopeKey: string;
  action: string;
  args?: Record<string, unknown>;
  eventId?: string;
}

export interface WorldAgentScopeActionResult {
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

export interface WorldAgentHandoverScopeArgs {
  action: "handover" | "release";
  release?: boolean;
  scopeKey: string;
  sessionId?: string;
  parentSessionId?: string;
  title?: string;
  prompt?: string;
  repoPath?: string;
  branch?: string;
  notifyScopeKey?: string;
  cleanupWorktree?: boolean;
  forceNew?: boolean;
  on?: WorldOnMode;
  back?: WorldBackMode;
  retainHistory?: boolean;
  requestedBy?: string;
}

export interface WorldAgentHandoverScopeResult {
  ok: boolean;
  action?: "handover" | "release";
  scopeKey?: string;
  binding?: WorldBindingRecord | null;
  workerRun?: WorldWorkerRunRecord | null;
  isPassThrough?: boolean;
  reusedExisting?: boolean;
  activeWorkerCount?: number;
  maxConcurrentWorkers?: number;
  activeWorkers?: WorldWorkerRunRecord[];
  removedBindingName?: string;
  fallbackSessionId?: string;
  summary?: string;
  code?: "worker_already_running" | "worker_concurrency_limit" | (string & {});
  reason?: string;
  [key: string]: unknown;
}

export interface WorldAgentAuthStatusResult {
  accounts: WorldAuthAccountSummary[];
  pendingOwnerClaims?: WorldPendingOwnerClaim[];
  supportedPlatforms?: WorldPlatform[];
  securityNotice?: string;
  [key: string]: unknown;
}

export interface WorldAgentClaimOwnerArgs {
  platform: WorldPlatform;
  botId: string;
  senderId: string;
  label?: string;
  bindPrivateChat?: boolean;
}

export interface WorldAgentClaimOwnerResult {
  ok?: boolean;
  accountName?: string;
  controller?: WorldTrustedControllerRecord;
  controllers?: WorldTrustedControllerRecord[];
  binding?: WorldBindingRecord | null;
  summary?: string;
  code?: string;
  reason?: string;
  [key: string]: unknown;
}

export interface WorldAskUserControllerResult {
  question: WorldQuestionRecord;
  delivery: {
    delivered: boolean;
    renderMode: "buttons" | "text";
    messageId?: string;
    reason?: string;
  };
}

export interface WorldControllerRound18Methods {
  abortScopeTurn?(
    scopeKey: string,
    opts?: { sessionId?: string; actor?: string; reason?: string },
  ): Promise<WorldStopTurnResult> | WorldStopTurnResult;
  relaySession?(args: {
    fromScopeKey: string;
    toScopeKey: string;
    force?: boolean;
    actor?: string;
  }): Promise<WorldRelaySessionResult> | WorldRelaySessionResult;
  askUser?(args: {
    scopeKey: string;
    sessionId?: string;
    question: string;
    options: WorldQuestionOption[];
    allowedSenderIds?: string[];
    timeoutSec?: number;
  }): Promise<WorldAskUserControllerResult> | WorldAskUserControllerResult;
  listQuestions?(filter?: {
    scopeKey?: string;
    status?: WorldQuestionStatus;
  }): WorldQuestionRecord[] | Promise<WorldQuestionRecord[]>;
  listActiveSessionsSummary?(filter?: { accountName?: string }): {
    sessions: Array<{
      scopeKey: string;
      platform: WorldPlatform;
      botId: string;
      chatLabel: string;
      sessionId: string;
      on: WorldOnMode;
      back: WorldBackMode;
      isPassThrough?: boolean;
      activeTurn?: boolean;
      workerStatus?: string;
      workerBranch?: string;
      prUrl?: string;
    }>;
    activeWorkerCount: number;
    maxConcurrentWorkers: number;
    queuedDispatchCount: number;
  };
}

export interface WorldAgentToolsController extends WorldControllerRound18Methods {
  status(): WorldRuntimeStatus;
  explainEvent(req: WorldExplainRequest): WorldExplainResponse;
  buildScopeCapabilityMatrix(
    input: Omit<BuildScopeCapabilityMatrixInput, "worldMod">,
  ): WorldScopeCapabilityItem[];
  getSetupGuides(): Partial<Record<WorldPlatform, WorldPlatformSetupGuide>>;
  requestCrossGroupShare(
    sourceScopeKey: string,
    opts?: { targetScopeKey?: string; requestedBy?: string },
  ): { approval: WorldApprovalRecord };
  requestGroupReopenApproval(
    scopeKey: string,
    opts?: { reason?: string; requestedBy?: string },
  ): { approval: WorldApprovalRecord };
  requestFileSendApproval(
    scopeKey: string,
    opts?: { summary?: string; reason?: string; requestedBy?: string },
  ): { approval: WorldApprovalRecord };
  requestGitHubPrMerge?(
    scopeKey: string,
    opts?: {
      mergeMethod?: "merge" | "squash" | "rebase";
      commitTitle?: string;
      commitMessage?: string;
      sha?: string;
      reason?: string;
      requestedBy?: string;
    },
  ): { approval: WorldApprovalRecord };
  sendProactiveMessage(args: {
    scopeKey: string;
    text: string;
    sessionId?: string;
    markdown?: boolean;
    replyToMessageId?: string;
  }): Promise<WorldProactiveSendResult>;
  getScopeHistory?(
    scopeKey: string,
    opts?: { limit?: number; sinceMs?: number; sinceSeq?: number; beforeSeq?: number },
  ): Promise<WorldScopeMessagesResponse>;
  readScopeHistory?(
    scopeKey: string,
    opts?: { limit?: number; sinceMs?: number; sinceSeq?: number; beforeSeq?: number },
  ): Promise<WorldScopeMessagesResponse>;
  getScopePlatformPermissions?(scopeKey: string): {
    observeAll?: boolean;
    proactiveSend?: boolean;
    receiveScope?: string;
    adminPermissions?: Record<string, boolean>;
  } | undefined;
  getActiveTriggerOrigin?(sessionId?: string): WorldSessionTriggerOrigin;
  getMemberToolPolicy?(platform?: WorldPlatform, botId?: string): WorldMemberToolPolicy;
  recordToolGuardBlock?(input: {
    platform?: WorldPlatform;
    scopeKey?: string;
    chatLabel?: string;
    sessionId?: string;
    toolName: string;
    policy: WorldMemberToolPolicy;
    senderLabel?: string;
    senderId?: string;
  }): void;
  manageScopeBinding(args: WorldAgentManageBindingArgs): WorldAgentManageBindingResult;
  callScopeAction(args: WorldAgentScopeActionArgs): Promise<WorldAgentScopeActionResult>;
  handoverScope?(
    args: WorldAgentHandoverScopeArgs,
  ): WorldAgentHandoverScopeResult | Promise<WorldAgentHandoverScopeResult>;
  getAuthStatus?():
    | WorldAuthAccountSummary[]
    | WorldAgentAuthStatusResult
    | Promise<WorldAuthAccountSummary[] | WorldAgentAuthStatusResult>;
  startAuthFlow?(platform: WorldPlatform): WorldAuthChallenge | Promise<WorldAuthChallenge>;
  createOneTimeAuthSubmit?(
    platform: WorldPlatform,
    opts?: { serverUrl?: string },
  ): WorldOneTimeAuthSubmit | Promise<WorldOneTimeAuthSubmit>;
  listPendingOwnerClaims?(): WorldPendingOwnerClaim[] | Promise<WorldPendingOwnerClaim[]>;
  claimFirstOwner?(
    args: WorldAgentClaimOwnerArgs,
  ): WorldAgentClaimOwnerResult | Promise<WorldAgentClaimOwnerResult>;
  listPersistedInboundFilters?(): WorldInboundFilterRule[] | Promise<WorldInboundFilterRule[]>;
  upsertPersistedInboundFilter?(input: {
    name: string;
    scopeKey: string;
    kind: WorldInboundFilterKind;
    config?: Record<string, unknown>;
    enabled?: boolean;
  }): WorldInboundFilterRule | Promise<WorldInboundFilterRule>;
  deletePersistedInboundFilter?(name: string): boolean | Promise<boolean>;
  listWorkerRuns?(filter?: {
    scopeKey?: string;
    status?: string;
  }): WorldWorkerRunRecord[] | Promise<WorldWorkerRunRecord[]>;
  getWorkerRun?(
    sessionId: string,
  ): WorldWorkerRunRecord | null | Promise<WorldWorkerRunRecord | null>;
}

export interface WorldAgentToolsDeps {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  controller: WorldAgentToolsController;
}

const UNRETAINED_HISTORY_NOTICE =
  "当前空间未开启本机聊天记录，无法查看历史消息，请勿编造。";

const ONBOARD_SECURITY_NOTICE =
  "安全红线：严禁在聊天框、大模型上下文或第三方 IM 中粘贴或发送任何明文 AppSecret、BotToken、Token 或 PEM 私钥！请仅通过 Penguin 桌面安全输入卡、一次性本机提交链接或本机终端 `penguin world --server <url> auth set <platform> ...` 完成凭据录入。";

const READ_ONLY_WORLD_ACTIONS = new Set([
  "qq.group.state",
  "qq.group.info",
  "discord.channel.info",
  "telegram.chat.info",
  "github.issue.info",
  "github.pr.files",
  "github.pr.checks",
]);

const READ_ONLY_WORLD_TOOLS = new Set([
  "world_list_scopes",
  "world_inspect_capabilities",
  "world_read_history",
  "world_explain_routing",
  "world_guide",
  "world_worker_status",
]);

const ALWAYS_DANGEROUS_UNTRUSTED_TOOLS = new Set([
  "bash",
  "shell",
  "exec",
  "run_command",
  "terminal",
  "spawn",
  "write",
  "write_file",
  "edit",
  "edit_file",
  "patch",
  "delete_file",
  "world_manage_binding",
  "world_send_message",
  "world_request_action",
  "world_onboard",
  "world_claim_owner",
  "world_handover_scope",
  "world_ask_user",
  "world_relay_session",
  "world_stop_turn",
]);

function resolveTriggerOrigin(
  controller: WorldAgentToolsController,
  sessionId?: string,
): WorldSessionTriggerOrigin {
  return controller.getActiveTriggerOrigin?.(sessionId) ?? {
    tier: "local_desktop",
    startedAtMs: 0,
  };
}

/**
 * Creates a `HostToolGuard` for `@prismshadow/penguin-core`'s `registerHostToolGuard` seam.
 * Enforces the 3-tier trust boundary across ALL builtin, custom, and MCP tools (bash, file I/O,
 * search, process, network) BEFORE execution so prompt-injected untrusted group members can
 * never touch the host machine under default `chat_only` or `workspace_readonly` policies.
 */
export function createWorldHostToolGuard(
  controller: Pick<
    WorldAgentToolsController,
    "getActiveTriggerOrigin" | "getMemberToolPolicy" | "recordToolGuardBlock"
  >,
): HostToolGuard {
  return (input: HostToolGuardInput): HostToolGuardDecision => {
    const trigger = controller.getActiveTriggerOrigin?.(input.context.sessionId);
    if (!trigger || trigger.tier === "local_desktop" || trigger.tier === "trusted_controller") {
      return { allow: true };
    }

    // Untrusted external group/DM member!
    const toolName = input.toolName;
    if (READ_ONLY_WORLD_TOOLS.has(toolName)) {
      return { allow: true };
    }
    if (toolName === "world_cursor") {
      const action = typeof input.args?.["action"] === "string" ? input.args["action"].trim() : "";
      if (action === "get" || action === "list") {
        return { allow: true };
      }
      controller.recordToolGuardBlock?.({
        platform: trigger.platform,
        scopeKey: trigger.scopeKey,
        chatLabel: trigger.chatLabel,
        sessionId: input.context.sessionId,
        toolName: `${toolName}:${action || "unknown"}`,
        policy: controller.getMemberToolPolicy?.(trigger.platform, trigger.botId) ?? "chat_only",
        senderLabel: trigger.senderLabel,
        senderId: trigger.senderId,
      });
      return {
        allow: false,
        code: "untrusted_member_tool_blocked",
        reason: `安全边界拦截：当前消息来自未授权的普通群成员，无权修改或删除消息游标（world_cursor:${action || "unknown"}）。仅允许只读查询（get / list），修改游标需由可信主人或电脑端操作。`,
      };
    }
    if (toolName === "world_filter") {
      const action = typeof input.args?.["action"] === "string" ? input.args["action"].trim() : "";
      if (action === "list") {
        return { allow: true };
      }
      controller.recordToolGuardBlock?.({
        platform: trigger.platform,
        scopeKey: trigger.scopeKey,
        chatLabel: trigger.chatLabel,
        sessionId: input.context.sessionId,
        toolName: `${toolName}:${action || "unknown"}`,
        policy: controller.getMemberToolPolicy?.(trigger.platform, trigger.botId) ?? "chat_only",
        senderLabel: trigger.senderLabel,
        senderId: trigger.senderId,
      });
      return {
        allow: false,
        code: "untrusted_member_tool_blocked",
        reason: `安全边界拦截：当前消息来自未授权的普通群成员，无权配置或删除入站前置过滤器（world_filter:${action || "unknown"}）。仅允许只读查询（list），修改或挂载本地命令过滤器需由可信主人或电脑端操作。`,
      };
    }
    if (toolName === "world_call_action") {
      const action = typeof input.args?.["action"] === "string" ? input.args["action"].trim() : "";
      if (READ_ONLY_WORLD_ACTIONS.has(action)) {
        return { allow: true };
      }
      controller.recordToolGuardBlock?.({
        platform: trigger.platform,
        scopeKey: trigger.scopeKey,
        chatLabel: trigger.chatLabel,
        sessionId: input.context.sessionId,
        toolName: `${toolName}:${action || "unknown"}`,
        policy: controller.getMemberToolPolicy?.(trigger.platform, trigger.botId) ?? "chat_only",
        senderLabel: trigger.senderLabel,
        senderId: trigger.senderId,
      });
      const isGitHubAction = trigger.platform === "github" || action.startsWith("github.");
      return {
        allow: false,
        code: "untrusted_member_tool_blocked",
        reason: isGitHubAction
          ? `安全边界拦截：当前消息来自未授权的公开 GitHub 评论者（非可信主人/维护者），无权执行维护者写类操作（${action || "unknown"}）。公开评论者仅允许只读查询（github.issue.info、github.pr.files、github.pr.checks）。`
          : `安全边界拦截：当前消息来自未授权的普通群成员，无权调用写类平台动作（${action || "unknown"}）。请仅正常聊天回答，或由可信主人在电脑端操作。`,
      };
    }

    const policy =
      controller.getMemberToolPolicy?.(trigger.platform, trigger.botId) ?? "chat_only";

    if (policy === "inherit") {
      // Even in `inherit`, World control/write tools still enforce their own `untrusted_member_denied` guard.
      return { allow: true };
    }

    const lower = toolName.toLowerCase();
    const isExplicitlyDangerous =
      ALWAYS_DANGEROUS_UNTRUSTED_TOOLS.has(lower) ||
      /(bash|shell|exec|command|terminal|write|edit|delete|remove|patch|spawn)/i.test(lower);

    if (policy === "workspace_readonly") {
      if (input.permission === "r" && !isExplicitlyDangerous) {
        return { allow: true };
      }
      controller.recordToolGuardBlock?.({
        platform: trigger.platform,
        scopeKey: trigger.scopeKey,
        chatLabel: trigger.chatLabel,
        sessionId: input.context.sessionId,
        toolName,
        policy,
        senderLabel: trigger.senderLabel,
        senderId: trigger.senderId,
      });
      return {
        allow: false,
        code: "untrusted_member_tool_blocked",
        reason: `安全边界拦截：当前消息来自未授权的普通群成员，当前群友安全档位为「仅允许只读查资料」，已禁止执行写入或命令行工具（${toolName}）。请礼貌告知需要获授权的可信主人或在电脑端操作。`,
      };
    }

    // Default: `chat_only` — block ALL local filesystem, shell, search, network, and MCP tools!
    controller.recordToolGuardBlock?.({
      platform: trigger.platform,
      scopeKey: trigger.scopeKey,
      chatLabel: trigger.chatLabel,
      sessionId: input.context.sessionId,
      toolName,
      policy,
      senderLabel: trigger.senderLabel,
      senderId: trigger.senderId,
    });
    return {
      allow: false,
      code: "untrusted_member_tool_blocked",
      reason: `安全边界拦截：当前消息来自未授权的普通群成员，当前群友安全档位为「纯聊天最安全」，已禁止访问本机文件、终端命令或外部工具（被拦截工具：${toolName}）。请仅基于对话上下文与已授权的群聊记录正常回答，并礼貌告知需要可信主人在电脑端操作。`,
    };
  };
}

const PLATFORM_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub",
};

const VALID_EXPLAIN_PRESETS = new Set<WorldExplainPreset>([
  "plain_group",
  "mention_group",
  "rich_parts",
  "channel_button",
  "topic_button",
  "board_event",
]);

function isWorldPlatform(value: unknown): value is WorldPlatform {
  return (
    value === "qq" ||
    value === "feishu" ||
    value === "telegram" ||
    value === "discord" ||
    value === "wechat" ||
    value === "github"
  );
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function extractErrorInfo(err: unknown): { code: string; reason: string } {
  if (err && typeof err === "object") {
    const rec = err as { code?: unknown; message?: unknown };
    const code = typeof rec.code === "string" && rec.code ? rec.code : "world_operation_failed";
    const reason =
      typeof rec.message === "string" && rec.message
        ? rec.message
        : err instanceof Error
          ? err.message
          : String(err);
    return { code, reason };
  }
  return { code: "world_operation_failed", reason: String(err) };
}

function parseScopeFallback(scopeKey: string): {
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
} {
  const parts = scopeKey.split("/");
  const platform: WorldPlatform = isWorldPlatform(parts[0]) ? parts[0] : "qq";
  const botId = parts[1] || "default";
  if (platform === "github") {
    const ghParsed = parseGitHubScopePath(scopeKey);
    if (ghParsed) {
      const repoLabel = `${ghParsed.owner}/${ghParsed.repo}`;
      const chatLabel =
        ghParsed.resourceKind === "pr"
          ? `${repoLabel} #${ghParsed.number} (PR)`
          : ghParsed.resourceKind === "discussion"
            ? `${repoLabel} Discussion #${ghParsed.number}`
            : repoLabel;
      const topicLabel =
        ghParsed.resourceKind === "discussion"
          ? `Discussion #${ghParsed.number}`
          : `#${ghParsed.number}`;
      return {
        platform: "github",
        botId: ghParsed.botId,
        chatKind: "group",
        chatLabel,
        topicLabel,
      };
    }
    if (parts[2] === "repo" && parts[3] && parts[4]) {
      const repoLabel = `${parts[3]}/${parts[4]}`;
      const num =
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
        botId,
        chatKind: "group",
        chatLabel: repoLabel,
        ...(num ? { topicLabel: num } : {}),
      };
    }
    if (parts[2] === "group" && parts[3] && parts[4] && (parts[5] === "thread" || parts[5] === "topic") && parts[6]) {
      return {
        platform: "github",
        botId,
        chatKind: "group",
        chatLabel: `${parts[3]}/${parts[4]}`,
        topicLabel: `#${parts[6]}`,
      };
    }
  }
  const chatKind: WorldChatKind =
    parts[2] === "private" || parts[2] === "dm" ? "private" : "group";
  const chatId = parts[3] || scopeKey;
  const topicLabel =
    (parts[4] === "topic" || parts[4] === "thread") && parts[5] ? parts[5] : undefined;
  return {
    platform,
    botId,
    chatKind,
    chatLabel: `${PLATFORM_LABELS[platform]} ${chatKind === "private" ? "私聊" : "群聊"} ${chatId}`,
    ...(topicLabel ? { topicLabel } : {}),
  };
}

interface ResolvedScopeTarget {
  scopeKey: string;
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  primaryBinding?: WorldBindingRecord;
  scopeBindings: WorldBindingRecord[];
  discovered?: WorldDiscoveredScope;
}

type ScopeResolution =
  | { ok: true; target: ResolvedScopeTarget }
  | {
      ok: false;
      code: string;
      reason: string;
      availableScopes: Array<{ scopeKey: string; chatLabel: string; platform: WorldPlatform }>;
    };

function buildAvailableScopesList(
  bindings: readonly WorldBindingRecord[],
  discovered: readonly WorldDiscoveredScope[],
): Array<{ scopeKey: string; chatLabel: string; platform: WorldPlatform }> {
  const seen = new Map<string, { scopeKey: string; chatLabel: string; platform: WorldPlatform }>();
  for (const b of bindings) {
    if (!seen.has(b.scopeKey)) {
      seen.set(b.scopeKey, { scopeKey: b.scopeKey, chatLabel: b.chatLabel, platform: b.platform });
    }
  }
  for (const d of discovered) {
    if (!seen.has(d.scopeKey)) {
      seen.set(d.scopeKey, { scopeKey: d.scopeKey, chatLabel: d.chatLabel, platform: d.platform });
    }
  }
  return [...seen.values()];
}

function materializeTarget(
  scopeKey: string,
  allBindings: readonly WorldBindingRecord[],
  discoveredList: readonly WorldDiscoveredScope[],
): ResolvedScopeTarget {
  const scopeBindings = allBindings.filter((b) => b.scopeKey === scopeKey);
  const primaryBinding = scopeBindings.find((b) => b.enabled) ?? scopeBindings[0];
  const discovered = discoveredList.find((d) => d.scopeKey === scopeKey);
  if (primaryBinding) {
    return {
      scopeKey,
      platform: primaryBinding.platform,
      botId: primaryBinding.botId,
      chatKind: primaryBinding.chatKind,
      chatLabel: primaryBinding.chatLabel,
      ...(primaryBinding.topicLabel ? { topicLabel: primaryBinding.topicLabel } : {}),
      primaryBinding,
      scopeBindings,
      ...(discovered ? { discovered } : {}),
    };
  }
  if (discovered) {
    return {
      scopeKey,
      platform: discovered.platform,
      botId: discovered.botId,
      chatKind: discovered.chatKind,
      chatLabel: discovered.chatLabel,
      ...(discovered.topicLabel ? { topicLabel: discovered.topicLabel } : {}),
      scopeBindings: [],
      discovered,
    };
  }
  const fallback = parseScopeFallback(scopeKey);
  return {
    scopeKey,
    platform: fallback.platform,
    botId: fallback.botId,
    chatKind: fallback.chatKind,
    chatLabel: fallback.chatLabel,
    ...(fallback.topicLabel ? { topicLabel: fallback.topicLabel } : {}),
    scopeBindings: [],
  };
}

function matchLabel(
  chatLabel: string,
  topicLabel: string | undefined,
  needle: string,
  exact: boolean,
): boolean {
  const base = chatLabel.trim().toLowerCase();
  const combined = topicLabel ? `${base} / ${topicLabel.trim().toLowerCase()}` : base;
  if (exact) {
    return base === needle || combined === needle || (topicLabel?.trim().toLowerCase() === needle);
  }
  return base.includes(needle) || combined.includes(needle);
}

function resolveScopeTarget(
  opts: { scopeKey?: string; chatLabel?: string },
  worldState: WorldState,
  sessionId?: string,
): ScopeResolution {
  const allBindings = worldState.listBindings();
  const discovered = worldState.listDiscoveredScopes();
  const availableScopes = buildAvailableScopesList(allBindings, discovered);

  if (opts.scopeKey) {
    return {
      ok: true,
      target: materializeTarget(opts.scopeKey, allBindings, discovered),
    };
  }

  if (opts.chatLabel) {
    const needle = opts.chatLabel.trim().toLowerCase();
    const orderedBindings = [
      ...allBindings.filter((b) => sessionId && b.sessionId === sessionId && b.enabled),
      ...allBindings.filter((b) => sessionId && b.sessionId === sessionId && !b.enabled),
      ...allBindings.filter((b) => b.enabled && (!sessionId || b.sessionId !== sessionId)),
      ...allBindings.filter((b) => !b.enabled && (!sessionId || b.sessionId !== sessionId)),
    ];

    for (const exact of [true, false]) {
      const bindingHit = orderedBindings.find((b) =>
        matchLabel(b.chatLabel, b.topicLabel, needle, exact),
      );
      if (bindingHit) {
        return {
          ok: true,
          target: materializeTarget(bindingHit.scopeKey, allBindings, discovered),
        };
      }
      const discoveredHit = discovered.find((d) =>
        matchLabel(d.chatLabel, d.topicLabel, needle, exact),
      );
      if (discoveredHit) {
        return {
          ok: true,
          target: materializeTarget(discoveredHit.scopeKey, allBindings, discovered),
        };
      }
    }

    return {
      ok: false,
      code: "scope_not_found",
      reason: `未找到名称匹配「${opts.chatLabel}」的聊天空间，请先调用 world_list_scopes 查看可用空间。`,
      availableScopes,
    };
  }

  // Auto-resolve: prefer a scope bound to the current session, then any configured/discovered scope.
  const autoBinding =
    (sessionId
      ? allBindings.find((b) => b.enabled && b.sessionId === sessionId) ??
        allBindings.find((b) => b.sessionId === sessionId)
      : undefined) ??
    allBindings.find((b) => b.enabled) ??
    allBindings[0];

  if (autoBinding) {
    return {
      ok: true,
      target: materializeTarget(autoBinding.scopeKey, allBindings, discovered),
    };
  }

  if (discovered.length > 0) {
    return {
      ok: true,
      target: materializeTarget(discovered[0]!.scopeKey, allBindings, discovered),
    };
  }

  return {
    ok: false,
    code: "no_scopes_available",
    reason: "当前还没有已关联或已发现的外部聊天空间，请先在 World 面板添加机器人并关联聊天。",
    availableScopes: [],
  };
}

function* emitJsonResult(
  execCtx: ToolExecutionContext,
  payload: Record<string, unknown>,
  status: ToolResult["status"] = "completed",
): Generator<AmspRecord, ToolResult> {
  yield partialToolCallOutput({
    eventType: "delta",
    output: JSON.stringify(payload, null, 2),
    toolCallId: execCtx.toolCallId,
  });
  return { status };
}

/**
 * Creates the 18 controlled World Agent tools bound to the current Session's `HostToolContext`.
 */
export function createWorldAgentTools(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): BuiltinTool[] {
  const { worldState, messagingHistory, controller } = deps;

  // 1. world_list_scopes (permission: "r")
  const listScopesTool: BuiltinTool = {
    name: "world_list_scopes",
    definition: {
      name: "world_list_scopes",
      permission: "r",
      description:
        "列出已配置的外部聊天机器人、已关联的群聊/私聊/话题空间（高亮绑定到当前会话的空间）、新发现的未绑定空间，以及每个空间的上下文隔离状态（独立/共享/未绑定）。绝不返回任何明文密钥。\n" +
        "List connected/configured World IM bots, bound chat scopes (highlighting scopes bound to the current session), newly discovered unbound scopes, and each scope's isolation status (independent/shared/unbound). Never returns raw secrets.",
      parameters: {
        type: "object",
        properties: {
          platform: {
            type: "string",
            enum: ["qq", "feishu", "telegram", "discord", "wechat", "github"],
            description: "Optional platform filter / 可选按平台筛选",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const platformFilter = isWorldPlatform(args["platform"]) ? args["platform"] : undefined;
      const runtime = controller.status();
      const allAccounts = worldState.listAccounts();
      const allBindings = worldState.listBindings();
      const allDiscovered = worldState.listDiscoveredScopes();

      const receiverByBot = new Map(
        runtime.activeReceivers.map((r) => [`${r.platform}:${r.botId}`, r]),
      );

      const botMap = new Map<string, Record<string, unknown>>();
      for (const acc of allAccounts) {
        if (platformFilter && acc.platform !== platformFilter) continue;
        const key = `${acc.platform}:${acc.botId}`;
        const receiver = receiverByBot.get(key);
        botMap.set(key, {
          name: acc.name,
          platform: acc.platform,
          platformLabel: PLATFORM_LABELS[acc.platform],
          botId: acc.botId,
          botLabel: acc.botLabel,
          agentId: acc.agentId,
          autoSession: acc.autoSession,
          defaultOn: acc.defaultOn,
          defaultBack: acc.defaultBack,
          retainHistory: acc.retainHistory,
          enabled: acc.enabled,
          online: Boolean(receiver),
          ...(receiver
            ? {
                mode: receiver.mode,
                connection: receiver.connection,
                scopeCount: receiver.scopeCount,
              }
            : {}),
        });
      }
      for (const receiver of runtime.activeReceivers) {
        if (platformFilter && receiver.platform !== platformFilter) continue;
        const key = `${receiver.platform}:${receiver.botId}`;
        if (!botMap.has(key)) {
          botMap.set(key, {
            platform: receiver.platform,
            platformLabel: PLATFORM_LABELS[receiver.platform],
            botId: receiver.botId,
            botLabel: `${PLATFORM_LABELS[receiver.platform]} Bot (${receiver.botId})`,
            enabled: true,
            online: true,
            mode: receiver.mode,
            connection: receiver.connection,
            scopeCount: receiver.scopeCount,
          });
        }
      }

      const bindingsByScope = new Map<string, WorldBindingRecord[]>();
      for (const b of allBindings) {
        if (platformFilter && b.platform !== platformFilter) continue;
        const list = bindingsByScope.get(b.scopeKey) ?? [];
        list.push(b);
        bindingsByScope.set(b.scopeKey, list);
      }

      const boundScopes = [...bindingsByScope.entries()].map(([scopeKey, scopeBindings]) => {
        const primary = scopeBindings.find((b) => b.enabled) ?? scopeBindings[0]!;
        const boundSessionIds = [...new Set(scopeBindings.map((b) => b.sessionId))];
        const boundToCurrentSession = Boolean(
          ctx.sessionId && boundSessionIds.includes(ctx.sessionId),
        );
        const policy = messagingHistory.getPolicy(scopeKey);
        const isolation = computeScopeIsolation(scopeKey, allBindings);
        return {
          scopeKey,
          platform: primary.platform,
          platformLabel: PLATFORM_LABELS[primary.platform],
          botId: primary.botId,
          chatKind: primary.chatKind,
          chatLabel: primary.chatLabel,
          ...(primary.topicLabel ? { topicLabel: primary.topicLabel } : {}),
          boundToCurrentSession,
          boundSessionIds,
          localHistoryEnabled: policy.retain || scopeBindings.some((b) => b.retainHistory),
          localHistoryCount: messagingHistory.countScope(scopeKey),
          isolation,
          bindings: scopeBindings.map((b) => ({
            name: b.name,
            sessionId: b.sessionId,
            enabled: b.enabled,
            on: b.on,
            observe: b.observe,
            back: b.back,
            emit: b.emit,
            split: b.split,
            markdown: b.markdown,
            retainHistory: b.retainHistory,
          })),
        };
      });

      // Surface scopes bound to the current session first for model clarity.
      boundScopes.sort((a, b) => Number(b.boundToCurrentSession) - Number(a.boundToCurrentSession));

      const discoveredScopes = allDiscovered
        .filter((d) => !bindingsByScope.has(d.scopeKey))
        .filter((d) => !platformFilter || d.platform === platformFilter)
        .map((d) => ({
          scopeKey: d.scopeKey,
          platform: d.platform,
          platformLabel: PLATFORM_LABELS[d.platform],
          botId: d.botId,
          chatKind: d.chatKind,
          chatLabel: d.chatLabel,
          ...(d.topicLabel ? { topicLabel: d.topicLabel } : {}),
          messageCount: d.messageCount,
          lastSeenAt: d.lastSeenAt,
          whitelistHint: d.whitelistHint,
          isolation: computeScopeIsolation(d.scopeKey, allBindings),
        }));

      const currentSessionScopes = boundScopes
        .filter((s) => s.boundToCurrentSession)
        .map((s) => s.scopeKey);

      return yield* emitJsonResult(execCtx, {
        ok: true,
        currentSessionId: ctx.sessionId ?? null,
        currentSessionScopes,
        runtime: {
          online: runtime.online,
          activeReceiverCount: runtime.activeReceivers.length,
          bindingCount: runtime.bindingCount,
          accountCount: runtime.accountCount,
        },
        bots: [...botMap.values()],
        boundScopes,
        discoveredScopes,
      });
    },
  };

  // 2. world_inspect_capabilities (permission: "r")
  const inspectCapabilitiesTool: BuiltinTool = {
    name: "world_inspect_capabilities",
    definition: {
      name: "world_inspect_capabilities",
      permission: "r",
      description:
        "检查指定聊天空间（或自动匹配当前会话关联空间）的实时能力矩阵（allowed 可用 / locked 未开通 / unsupported 平台不支持、白话原因、unlockHint 开通方式、回复时间窗 ttlMs）、隔离状态和平台提示。\n" +
        "Inspect the live dynamic capability matrix (allowed/locked/unsupported, plain-Chinese reasons, unlockHint, reply window ttlMs), isolation state, and platform hint for a scope (auto-resolving the current session's bound scope if omitted).",
      parameters: {
        type: "object",
        properties: {
          scopeKey: {
            type: "string",
            description: "Target scopeKey (optional; auto-resolves from current session if omitted)",
          },
          chatLabel: {
            type: "string",
            description: "Target chat/group name to match (optional)",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const resolved = resolveScopeTarget(
        {
          scopeKey: asNonEmptyString(args["scopeKey"]),
          chatLabel: asNonEmptyString(args["chatLabel"]),
        },
        worldState,
        ctx.sessionId,
      );
      if (!resolved.ok) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: resolved.code,
          reason: resolved.reason,
          availableScopes: resolved.availableScopes,
        });
      }

      const { target } = resolved;
      const allBindings = worldState.listBindings();
      const historyPolicy = messagingHistory.getPolicy(target.scopeKey);
      const localHistoryCount = messagingHistory.countScope(target.scopeKey);
      const binding = target.primaryBinding;

      const capabilities: WorldScopeCapabilities = {
        mentionOnly: binding ? binding.on === "mention" : true,
        observeAll: binding ? binding.on === "all" || binding.observe : false,
        proactiveSend: binding ? binding.enabled && binding.back === "send" : false,
        localHistoryEnabled: historyPolicy.retain || binding?.retainHistory === true,
        localHistoryCount,
      };

      const livePerms = controller.getScopePlatformPermissions?.(target.scopeKey);
      const capabilityMatrix = controller.buildScopeCapabilityMatrix({
        platform: target.platform,
        chatKind: target.chatKind,
        ...(target.topicLabel ? { topicLabel: target.topicLabel } : {}),
        capabilities,
        ...(binding ? { binding } : {}),
        ...(livePerms ? { platformPermissions: livePerms } : {}),
      });

      const localRules = binding
        ? {
            wakeupRule:
              binding.on === "all"
                ? "每句都回"
                : binding.on === "off" || binding.observe
                  ? "仅旁听（不插嘴）"
                  : "被 @ 才回复",
            inboundReplyRule:
              binding.back === "off"
                ? "不自动发回"
                : binding.back === "send"
                  ? "发新消息到群里"
                  : "引用原消息回复",
            allowProactiveTool: binding.allowProactiveTool !== false,
            syncDesktopOutput: binding.syncDesktopOutput === true,
            retainHistory: binding.retainHistory,
          }
        : null;

      const isolation = computeScopeIsolation(target.scopeKey, allBindings);
      const guides = controller.getSetupGuides();
      const guide = guides[target.platform];

      return yield* emitJsonResult(execCtx, {
        ok: true,
        scopeKey: target.scopeKey,
        platform: target.platform,
        platformLabel: PLATFORM_LABELS[target.platform],
        botId: target.botId,
        chatKind: target.chatKind,
        chatLabel: target.chatLabel,
        ...(target.topicLabel ? { topicLabel: target.topicLabel } : {}),
        boundToCurrentSession: Boolean(
          ctx.sessionId && target.scopeBindings.some((b) => b.sessionId === ctx.sessionId),
        ),
        binding: binding
          ? {
              name: binding.name,
              sessionId: binding.sessionId,
              enabled: binding.enabled,
              on: binding.on,
              observe: binding.observe,
              back: binding.back,
              emit: binding.emit,
              split: binding.split,
              markdown: binding.markdown,
              retainHistory: binding.retainHistory,
              allowProactiveTool: binding.allowProactiveTool !== false,
              syncDesktopOutput: binding.syncDesktopOutput === true,
            }
          : null,
        ...(livePerms ? { platformPermissions: livePerms } : {}),
        localRules,
        isolation,
        capabilities,
        capabilityMatrix,
        platformHint: guide
          ? {
              displayName: guide.displayName,
              friendlyHint: guide.friendlyHint,
              capabilitiesSummary: guide.capabilitiesSummary,
            }
          : {
              displayName: PLATFORM_LABELS[target.platform],
              friendlyHint: "",
              capabilitiesSummary: [],
            },
      });
    },
  };

  // 3. world_read_history (permission: "r")
  const readHistoryTool: BuiltinTool = {
    name: "world_read_history",
    definition: {
      name: "world_read_history",
      permission: "r",
      description:
        "读取指定聊天空间（或当前会话关联空间）已授权保存的本机聊天记录或平台远端历史，支持按单调 seq 增量拉取（sinceSeq / beforeSeq）并返回最新序号 latestSeq。如果该空间未开启本机聊天记录，会明确返回 retained: false，此时严禁编造历史内容。\n" +
        "Read authorized opt-in local or remote message history for a scope (default limit 20, max 100), supporting monotonic sequence cursor pagination (sinceSeq / beforeSeq) and returning latestSeq.",
      parameters: {
        type: "object",
        properties: {
          scopeKey: {
            type: "string",
            description: "Target scopeKey (optional; auto-resolves from current session if omitted)",
          },
          chatLabel: {
            type: "string",
            description: "Target chat/group name to match (optional)",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Maximum number of recent messages to return (default 20, max 100)",
          },
          sinceSeq: {
            type: "integer",
            minimum: 0,
            description: "Optional exclusive lower-bound local message sequence ID (returns messages with id > sinceSeq in ascending order) / 增量起始游标 seq（返回 id > sinceSeq 的消息）",
          },
          beforeSeq: {
            type: "integer",
            minimum: 1,
            description: "Optional exclusive upper-bound local message sequence ID (returns messages with id < beforeSeq) / 向上翻页截止游标 seq（返回 id < beforeSeq 的消息）",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const resolved = resolveScopeTarget(
        {
          scopeKey: asNonEmptyString(args["scopeKey"]),
          chatLabel: asNonEmptyString(args["chatLabel"]),
        },
        worldState,
        ctx.sessionId,
      );
      if (!resolved.ok) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: resolved.code,
          reason: resolved.reason,
          availableScopes: resolved.availableScopes,
        });
      }

      const rawLimit = args["limit"];
      const limit =
        typeof rawLimit === "number" && Number.isFinite(rawLimit)
          ? Math.max(1, Math.min(100, Math.floor(rawLimit)))
          : 20;
      const rawSinceSeq = args["sinceSeq"];
      const sinceSeq =
        typeof rawSinceSeq === "number" && Number.isFinite(rawSinceSeq)
          ? Math.max(0, Math.floor(rawSinceSeq))
          : undefined;
      const rawBeforeSeq = args["beforeSeq"];
      const beforeSeq =
        typeof rawBeforeSeq === "number" && Number.isFinite(rawBeforeSeq)
          ? Math.max(1, Math.floor(rawBeforeSeq))
          : undefined;

      const queryOpts = {
        limit,
        ...(sinceSeq !== undefined ? { sinceSeq } : {}),
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      };

      const { target } = resolved;
      const historyReader = controller.getScopeHistory ?? controller.readScopeHistory;
      if (historyReader) {
        const queried = await historyReader.call(controller, target.scopeKey, queryOpts);
        const latestSeq =
          typeof queried.latestSeq === "number" && Number.isFinite(queried.latestSeq)
            ? queried.latestSeq
            : queried.messages.reduce((max, m) => Math.max(max, m.id), 0);
        if (queried.source === "remote") {
          return yield* emitJsonResult(execCtx, {
            ok: true,
            source: "remote",
            sourceLabel: queried.sourceLabel ?? "平台远端历史",
            coverage: queried.coverage,
            complete: queried.complete,
            scopeKey: target.scopeKey,
            chatLabel: target.chatLabel,
            retained: true,
            count: queried.count,
            latestSeq,
            returned: queried.messages.length,
            messages: queried.messages,
            ...(queried.notice ? { notice: queried.notice } : {}),
          });
        }
        if (!queried.retained) {
          return yield* emitJsonResult(execCtx, {
            ok: true,
            source: "local_db",
            sourceLabel: queried.sourceLabel ?? "未开启记录",
            coverage: "partial",
            complete: false,
            scopeKey: target.scopeKey,
            chatLabel: target.chatLabel,
            retained: false,
            count: 0,
            latestSeq,
            messages: [],
            message: UNRETAINED_HISTORY_NOTICE,
            note: UNRETAINED_HISTORY_NOTICE,
          });
        }
        return yield* emitJsonResult(execCtx, {
          ok: true,
          source: "local_db",
          sourceLabel: queried.sourceLabel ?? "本机局部记录",
          coverage: "partial",
          complete: false,
          scopeKey: target.scopeKey,
          chatLabel: target.chatLabel,
          retained: true,
          count: queried.count,
          latestSeq,
          returned: queried.messages.length,
          messages: queried.messages,
        });
      }

      const queried = messagingHistory.query(target.scopeKey, queryOpts);
      const latestSeq =
        typeof queried.latestSeq === "number" && Number.isFinite(queried.latestSeq)
          ? queried.latestSeq
          : 0;
      if (!queried.retained) {
        return yield* emitJsonResult(execCtx, {
          ok: true,
          source: "local_db",
          coverage: "partial",
          complete: false,
          scopeKey: target.scopeKey,
          chatLabel: target.chatLabel,
          retained: false,
          count: 0,
          latestSeq,
          messages: [],
          message: UNRETAINED_HISTORY_NOTICE,
          note: UNRETAINED_HISTORY_NOTICE,
        });
      }

      return yield* emitJsonResult(execCtx, {
        ok: true,
        source: "local_db",
        coverage: "partial",
        complete: false,
        scopeKey: target.scopeKey,
        chatLabel: target.chatLabel,
        retained: true,
        count: queried.count,
        latestSeq,
        returned: queried.messages.length,
        messages: queried.messages,
      });
    },
  };

  // 4. world_explain_routing (permission: "r")
  const explainRoutingTool: BuiltinTool = {
    name: "world_explain_routing",
    definition: {
      name: "world_explain_routing",
      permission: "r",
      description:
        "零副作用模拟解释一条外部平台消息或预设场景将如何匹配当前挂载规则、兼容性检查与可用动作（不会触发真实回复或写入）。\n" +
        "Run a zero-side-effect routing and capability explain simulation for a preset or custom scope/platform/text/mention event.",
      parameters: {
        type: "object",
        properties: {
          preset: {
            type: "string",
            enum: [
              "plain_group",
              "mention_group",
              "rich_parts",
              "channel_button",
              "topic_button",
              "board_event",
            ],
            description: "Built-in simulation preset (optional)",
          },
          scopeKey: {
            type: "string",
            description: "Target scopeKey to simulate against (optional)",
          },
          chatLabel: {
            type: "string",
            description: "Target chat/group name to resolve scopeKey (optional)",
          },
          platform: {
            type: "string",
            enum: ["qq", "feishu", "telegram", "discord", "wechat", "github", "board"],
            description: "Platform to simulate (optional)",
          },
          text: {
            type: "string",
            description: "Simulated message text (optional)",
          },
          mentioned: {
            type: "boolean",
            description: "Whether the bot was @-mentioned (optional)",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const rawPreset = asNonEmptyString(args["preset"]);
      const preset =
        rawPreset && VALID_EXPLAIN_PRESETS.has(rawPreset as WorldExplainPreset)
          ? (rawPreset as WorldExplainPreset)
          : undefined;
      const explicitScopeKey = asNonEmptyString(args["scopeKey"]);
      const explicitChatLabel = asNonEmptyString(args["chatLabel"]);
      const rawPlatform = asNonEmptyString(args["platform"]);
      const platform: WorldPlatform | "board" | undefined =
        rawPlatform === "board" ? "board" : isWorldPlatform(rawPlatform) ? rawPlatform : undefined;
      const text = typeof args["text"] === "string" ? args["text"] : undefined;
      const mentioned = typeof args["mentioned"] === "boolean" ? args["mentioned"] : undefined;

      let scopeKey = explicitScopeKey;
      let resolvedPlatform: WorldPlatform | "board" | undefined = platform;
      if (!scopeKey && explicitChatLabel) {
        const res = resolveScopeTarget({ chatLabel: explicitChatLabel }, worldState, ctx.sessionId);
        if (!res.ok) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            code: res.code,
            reason: res.reason,
            availableScopes: res.availableScopes,
          });
        }
        scopeKey = res.target.scopeKey;
        resolvedPlatform = resolvedPlatform ?? res.target.platform;
      } else if (!scopeKey && !preset && !resolvedPlatform) {
        const res = resolveScopeTarget({}, worldState, ctx.sessionId);
        if (res.ok) {
          scopeKey = res.target.scopeKey;
          resolvedPlatform = res.target.platform;
        }
      }

      const req: WorldExplainRequest = {
        ...(preset ? { preset } : {}),
        ...(scopeKey ? { scopeKey } : {}),
        ...(resolvedPlatform ? { platform: resolvedPlatform } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(mentioned !== undefined ? { mentioned } : {}),
      };

      const explanation = controller.explainEvent(req);
      return yield* emitJsonResult(execCtx, {
        ok: true,
        ...explanation,
      });
    },
  };

  // 5. world_request_action (permission: "rw")
  const requestActionTool: BuiltinTool = {
    name: "world_request_action",
    definition: {
      name: "world_request_action",
      permission: "rw",
      description:
        "为敏感 World 操作（单群重开对话 group_reopen、跨群共享上下文 cross_group_share、外部文件发送 file_send、合并 GitHub PR github_pr_merge）发起一条真实的本机审批请求（viewVersion: 1）。绝不绕过审批，返回审批 ID 并提示用户在 Penguin「本机审批」中确认。\n" +
        "Submit a sensitive World action (group_reopen, cross_group_share, file_send, or github_pr_merge) into Penguin's local approval state machine (viewVersion: 1). Never bypasses approval; returns approval ID and instructs the user to confirm in local approvals.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["group_reopen", "cross_group_share", "file_send", "github_pr_merge"],
            description: "Sensitive operation type / 敏感操作类型",
          },
          scopeKey: {
            type: "string",
            description: "Source scopeKey (optional; auto-resolves from current session if omitted)",
          },
          chatLabel: {
            type: "string",
            description: "Source chat/group name (optional)",
          },
          targetScopeKey: {
            type: "string",
            description: "Target peer group scopeKey for cross_group_share (optional)",
          },
          targetChatLabel: {
            type: "string",
            description: "Target peer group name for cross_group_share (optional)",
          },
          summary: {
            type: "string",
            description: "Short description of file/attachment to send for file_send (optional)",
          },
          reason: {
            type: "string",
            description: "Reason for requesting this action (optional)",
          },
          mergeMethod: {
            type: "string",
            enum: ["merge", "squash", "rebase"],
            description: "GitHub PR merge method for github_pr_merge (merge/squash/rebase, optional)",
          },
          commitTitle: {
            type: "string",
            description: "Optional custom merge commit title for github_pr_merge",
          },
          commitMessage: {
            type: "string",
            description: "Optional custom merge commit message for github_pr_merge",
          },
          sha: {
            type: "string",
            description: "Optional expected head commit SHA for github_pr_merge safety check",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason:
            "权限不足：当前消息来自未授权的普通群成员或公开评论者，无权让 AI 发起重开会话、跨群共享、外发本地文件或合并 GitHub PR 等高危申请。请由获授权的可信主人或在电脑端操作。",
        });
      }

      const action = asNonEmptyString(args["action"]);
      if (
        action !== "group_reopen" &&
        action !== "cross_group_share" &&
        action !== "file_send" &&
        action !== "github_pr_merge"
      ) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_action",
            reason:
              '参数 action 必须为 "group_reopen"、"cross_group_share"、"file_send" 或 "github_pr_merge" 之一。',
          },
          "fatal",
        );
      }

      const resolved = resolveScopeTarget(
        {
          scopeKey: asNonEmptyString(args["scopeKey"]),
          chatLabel: asNonEmptyString(args["chatLabel"]),
        },
        worldState,
        ctx.sessionId,
      );
      if (!resolved.ok) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: resolved.code,
          reason: resolved.reason,
          availableScopes: resolved.availableScopes,
        });
      }

      const requestedBy = ctx.agentId
        ? `agent:${ctx.agentId}`
        : ctx.sessionId
          ? `session:${ctx.sessionId}`
          : "agent";
      const reason = asNonEmptyString(args["reason"]);
      const summary = asNonEmptyString(args["summary"]);

      let targetScopeKey = asNonEmptyString(args["targetScopeKey"]);
      const targetChatLabel = asNonEmptyString(args["targetChatLabel"]);
      if (!targetScopeKey && targetChatLabel) {
        const targetRes = resolveScopeTarget(
          { chatLabel: targetChatLabel },
          worldState,
          ctx.sessionId,
        );
        if (!targetRes.ok) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            code: "target_scope_not_found",
            reason: `未找到目标群聊「${targetChatLabel}」：${targetRes.reason}`,
            availableScopes: targetRes.availableScopes,
          });
        }
        targetScopeKey = targetRes.target.scopeKey;
      }

      try {
        let approval: WorldApprovalRecord;
        if (action === "cross_group_share") {
          ({ approval } = controller.requestCrossGroupShare(resolved.target.scopeKey, {
            ...(targetScopeKey ? { targetScopeKey } : {}),
            requestedBy,
          }));
        } else if (action === "group_reopen") {
          ({ approval } = controller.requestGroupReopenApproval(resolved.target.scopeKey, {
            ...(reason ? { reason } : {}),
            requestedBy,
          }));
        } else if (action === "github_pr_merge") {
          if (!controller.requestGitHubPrMerge) {
            return yield* emitJsonResult(execCtx, {
              ok: false,
              code: "unsupported_action",
              reason: "当前运行时未启用 GitHub PR 合并审批入口。",
            });
          }
          const rawMethod = asNonEmptyString(args["mergeMethod"]);
          const mergeMethod: "merge" | "squash" | "rebase" | undefined =
            rawMethod === "squash" || rawMethod === "rebase" || rawMethod === "merge"
              ? rawMethod
              : undefined;
          const commitTitle = asNonEmptyString(args["commitTitle"]);
          const commitMessage = asNonEmptyString(args["commitMessage"]);
          const sha = asNonEmptyString(args["sha"]);
          ({ approval } = controller.requestGitHubPrMerge(resolved.target.scopeKey, {
            ...(mergeMethod ? { mergeMethod } : {}),
            ...(commitTitle ? { commitTitle } : {}),
            ...(commitMessage ? { commitMessage } : {}),
            ...(sha ? { sha } : {}),
            ...(reason ? { reason } : {}),
            requestedBy,
          }));
        } else {
          ({ approval } = controller.requestFileSendApproval(resolved.target.scopeKey, {
            ...(summary ? { summary } : {}),
            ...(reason ? { reason } : {}),
            requestedBy,
          }));
        }

        const version = approval.viewVersion ?? 1;
        return yield* emitJsonResult(execCtx, {
          ok: true,
          status: approval.status,
          approvalId: approval.id,
          kind: approval.kind,
          kindLabel: approval.kindLabel,
          viewVersion: version,
          title: approval.title,
          summary: approval.summary,
          impact: approval.impact,
          sourceScopeKey: approval.sourceScopeKey ?? resolved.target.scopeKey,
          ...(approval.targetScopeKey ? { targetScopeKey: approval.targetScopeKey } : {}),
          instruction: `已提交本机审批请求（审批 ID: ${approval.id}，版本 v${version}），敏感操作绝不会自动跳过审批。请提示用户前往 Penguin「本机审批」面板核对后点击批准或拒绝。`,
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: info.code,
          reason: info.reason,
          scopeKey: resolved.target.scopeKey,
        });
      }
    },
  };

  // 6. world_send_message (permission: "rw")
  const sendMessageTool: BuiltinTool = {
    name: "world_send_message",
    definition: {
      name: "world_send_message",
      permission: "rw",
      description:
        "向已关联的外部群聊/私聊按用户指令主动发送一条指定消息（受「允许 AI 按指令主动发群消息」开关、平台主动消息权限及 sendChecked 目标指纹核验保护；与日常自动回复规则和电脑端同步播报相互独立）。\n" +
        "Send a single explicit proactive message to a bound World chat scope via controller.sendProactiveMessage (gated by allowProactiveTool, platform proactive permissions, and sendChecked; independent of auto-reply back mode and desktop output sync).",
      parameters: {
        type: "object",
        required: ["text"],
        properties: {
          text: {
            type: "string",
            description: "Message text to send / 要发送的文本内容",
          },
          scopeKey: {
            type: "string",
            description: "Target scopeKey (optional; auto-resolves from current session if omitted)",
          },
          chatLabel: {
            type: "string",
            description: "Target chat/group name (optional)",
          },
          markdown: {
            type: "boolean",
            description: "Whether to render Markdown when supported by the target platform (optional)",
          },
          replyToMessageId: {
            type: "string",
            description:
              "Optional target eventId/messageId to explicitly reply in-place even when back === 'off' / 可选：指定要原路引用回复的消息 eventId（即使 back=off 也可显式原路回复）",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason:
            "权限不足：当前消息来自未授权的普通群成员，无权指挥机器人主动向群聊或其他空间发送消息。需要获授权的可信主人或在电脑端操作。",
        });
      }

      const text = asNonEmptyString(args["text"]);
      if (!text) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_text",
            reason: "参数 text 必须为非空字符串。",
          },
          "fatal",
        );
      }

      const resolved = resolveScopeTarget(
        {
          scopeKey: asNonEmptyString(args["scopeKey"]),
          chatLabel: asNonEmptyString(args["chatLabel"]),
        },
        worldState,
        ctx.sessionId,
      );
      if (!resolved.ok) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: resolved.code,
          reason: resolved.reason,
          availableScopes: resolved.availableScopes,
        });
      }

      const markdown = typeof args["markdown"] === "boolean" ? args["markdown"] : undefined;
      const replyToMessageId = asNonEmptyString(args["replyToMessageId"]);

      try {
        const result = await controller.sendProactiveMessage({
          scopeKey: resolved.target.scopeKey,
          text,
          ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
          ...(markdown !== undefined ? { markdown } : {}),
          ...(replyToMessageId ? { replyToMessageId } : {}),
        });
        return yield* emitJsonResult(execCtx, {
          ok: result.ok,
          scopeKey: resolved.target.scopeKey,
          chatLabel: resolved.target.chatLabel,
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(result.code ? { code: result.code } : {}),
          reason: result.reason,
          ...(result.receipt ? { receipt: result.receipt } : {}),
          ...(result.delivery ? { delivery: result.delivery } : {}),
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey: resolved.target.scopeKey,
          chatLabel: resolved.target.chatLabel,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 7. world_manage_binding (permission: "rw")
  const manageBindingTool: BuiltinTool = {
    name: "world_manage_binding",
    definition: {
      name: "world_manage_binding",
      permission: "rw",
      description:
        "以受控方式调整单个聊天空间的回复/唤醒/本机历史规则（upsert/update/pause/resume/remove，如修改 on、observe、back、emit、split、markdown、retainHistory）。严禁绕过跨群隔离边界：若尝试把不同群绑到已绑定的会话，会自动触发真实本机审批（viewVersion: 1）而不是直接生效。绝不返回任何密钥。\n" +
        "Manage single-scope World binding settings (upsert, update, pause, resume, remove). Enforces cross-group isolation boundary by automatically raising a real v1 cross_group_share approval instead of sharing a session directly. Never exposes raw secrets.",
      parameters: {
        type: "object",
        required: ["operation"],
        properties: {
          operation: {
            type: "string",
            enum: ["upsert", "update", "pause", "resume", "remove"],
            description: "Binding management operation / 操作类型",
          },
          scopeKey: {
            type: "string",
            description: "Target scopeKey (optional; auto-resolves from current session if omitted)",
          },
          chatLabel: {
            type: "string",
            description: "Target chat/group name to resolve or set (optional)",
          },
          bindingName: {
            type: "string",
            description: "Existing binding name (optional)",
          },
          on: {
            type: "string",
            enum: ["off", "mention", "all"],
            description: "Inbound wakeup mode / 触发方式",
          },
          observe: {
            type: "boolean",
            description: "Observe-only mode / 是否仅观察",
          },
          back: {
            type: "string",
            enum: ["off", "reply", "send"],
            description: "Outbound mode / 发回方式",
          },
          emit: {
            type: "string",
            enum: ["final", "each"],
            description: "Emit cadence / 发送时机",
          },
          split: {
            type: "boolean",
            description: "Split reply by line / 是否按行拆分回复",
          },
          markdown: {
            type: "boolean",
            description: "Render Markdown / 是否启用 Markdown",
          },
          retainHistory: {
            type: "boolean",
            description: "Opt-in local history retention / 是否开启本机记录",
          },
          allowProactiveTool: {
            type: "boolean",
            description:
              "Allow explicit Agent proactive send via world_send_message (independent of auto-reply) / 是否允许 AI 按指令主动发群消息",
          },
          syncDesktopOutput: {
            type: "boolean",
            description:
              "Auto-broadcast desktop-initiated session replies to this chat (default false to prevent leaks) / 是否将电脑端对话自动同步进群（播报模式，默认关闭）",
          },
          sessionId: {
            type: "string",
            description: "Target sessionId (optional; defaults to current session for upsert)",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          operation: asNonEmptyString(args["operation"]) ?? "update",
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason:
            "权限不足：当前消息来自未授权的普通群成员，无权修改机器人的唤醒、回复、历史、播报或解绑规则。请由获授权的可信主人或在电脑端「回复规则」中修改。",
        });
      }

      const op = asNonEmptyString(args["operation"]);
      if (
        op !== "upsert" &&
        op !== "update" &&
        op !== "pause" &&
        op !== "resume" &&
        op !== "remove"
      ) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_operation",
            reason: '参数 operation 必须为 "upsert"、"update"、"pause"、"resume" 或 "remove" 之一。',
          },
          "fatal",
        );
      }

      const bindingName = asNonEmptyString(args["bindingName"]);
      let scopeKey = asNonEmptyString(args["scopeKey"]);
      const chatLabel = asNonEmptyString(args["chatLabel"]);

      if (!scopeKey && !bindingName) {
        const resolved = resolveScopeTarget(
          { ...(chatLabel ? { chatLabel } : {}) },
          worldState,
          ctx.sessionId,
        );
        if (!resolved.ok) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            code: resolved.code,
            reason: resolved.reason,
            availableScopes: resolved.availableScopes,
          });
        }
        scopeKey = resolved.target.scopeKey;
      }

      const rawOn = asNonEmptyString(args["on"]);
      const on: WorldOnMode | undefined =
        rawOn === "off" || rawOn === "mention" || rawOn === "all" ? rawOn : undefined;
      const rawBack = asNonEmptyString(args["back"]);
      const back: WorldBackMode | undefined =
        rawBack === "off" || rawBack === "reply" || rawBack === "send" ? rawBack : undefined;
      const rawEmit = asNonEmptyString(args["emit"]);
      const emit: WorldEmitMode | undefined =
        rawEmit === "final" || rawEmit === "each" ? rawEmit : undefined;
      const observe = typeof args["observe"] === "boolean" ? args["observe"] : undefined;
      const split = typeof args["split"] === "boolean" ? args["split"] : undefined;
      const markdown = typeof args["markdown"] === "boolean" ? args["markdown"] : undefined;
      const retainHistory =
        typeof args["retainHistory"] === "boolean" ? args["retainHistory"] : undefined;
      const allowProactiveTool =
        typeof args["allowProactiveTool"] === "boolean" ? args["allowProactiveTool"] : undefined;
      const syncDesktopOutput =
        typeof args["syncDesktopOutput"] === "boolean" ? args["syncDesktopOutput"] : undefined;
      const explicitSessionId = asNonEmptyString(args["sessionId"]);
      const effectiveSessionId =
        explicitSessionId ?? (op === "upsert" ? ctx.sessionId : undefined);
      const requestedBy = ctx.agentId
        ? `agent:${ctx.agentId}`
        : ctx.sessionId
          ? `session:${ctx.sessionId}`
          : "agent";

      try {
        const res = controller.manageScopeBinding({
          operation: op,
          ...(scopeKey ? { scopeKey } : {}),
          ...(bindingName ? { bindingName } : {}),
          ...(on !== undefined ? { on } : {}),
          ...(observe !== undefined ? { observe } : {}),
          ...(back !== undefined ? { back } : {}),
          ...(emit !== undefined ? { emit } : {}),
          ...(split !== undefined ? { split } : {}),
          ...(markdown !== undefined ? { markdown } : {}),
          ...(retainHistory !== undefined ? { retainHistory } : {}),
          ...(allowProactiveTool !== undefined ? { allowProactiveTool } : {}),
          ...(syncDesktopOutput !== undefined ? { syncDesktopOutput } : {}),
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          ...(chatLabel ? { chatLabel } : {}),
          requestedBy,
        });

        const safeBinding = res.binding
          ? {
              name: res.binding.name,
              scopeKey: res.binding.scopeKey,
              sessionId: res.binding.sessionId,
              platform: res.binding.platform,
              botId: res.binding.botId,
              chatKind: res.binding.chatKind,
              chatLabel: res.binding.chatLabel,
              ...(res.binding.topicLabel ? { topicLabel: res.binding.topicLabel } : {}),
              enabled: res.binding.enabled,
              on: res.binding.on,
              observe: res.binding.observe,
              back: res.binding.back,
              emit: res.binding.emit,
              split: res.binding.split,
              markdown: res.binding.markdown,
              retainHistory: res.binding.retainHistory,
            }
          : null;

        const safeApproval = res.approval
          ? {
              approvalId: res.approval.id,
              kind: res.approval.kind,
              kindLabel: res.approval.kindLabel,
              status: res.approval.status,
              viewVersion: res.approval.viewVersion ?? 1,
              title: res.approval.title,
              summary: res.approval.summary,
              ...(res.approval.sourceScopeKey ? { sourceScopeKey: res.approval.sourceScopeKey } : {}),
              ...(res.approval.targetScopeKey ? { targetScopeKey: res.approval.targetScopeKey } : {}),
            }
          : undefined;

        return yield* emitJsonResult(execCtx, {
          ok: res.ok,
          operation: res.operation,
          ...(res.requiresApproval ? { requiresApproval: true } : {}),
          ...(safeApproval ? { approval: safeApproval } : {}),
          ...(safeBinding ? { binding: safeBinding } : {}),
          ...(res.summary ? { summary: res.summary } : {}),
          ...(res.code ? { code: res.code } : {}),
          ...(res.reason ? { reason: res.reason } : {}),
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          operation: op,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 8. world_call_action (permission: "rw")
  const callActionTool: BuiltinTool = {
    name: "world_call_action",
    definition: {
      name: "world_call_action",
      permission: "rw",
      description:
        "动态调用目标平台在能力清单中声明的专有动作（如 qq.group.state、reaction.add、feishu.card.update、telegram.topic.create）。执行前会先核验实时能力矩阵，若能力为 locked 或 unsupported，直接返回结构化拒绝原因与 unlockHint。\n" +
        "Invoke a manifest-declared platform action (e.g. qq.group.state, reaction.add, feishu.card.update, telegram.topic.create) after checking the scope capability matrix. Returns structured refusal with unlockHint if locked or unsupported.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          scopeKey: {
            type: "string",
            description: "Target scopeKey (optional; auto-resolves from current session if omitted)",
          },
          chatLabel: {
            type: "string",
            description: "Target chat/group name to match (optional)",
          },
          action: {
            type: "string",
            description: "Manifest-declared action name (e.g. qq.group.state, reaction.add, feishu.card.update, telegram.topic.create)",
          },
          args: {
            type: "object",
            description: "Optional action-specific arguments object / 动作参数",
          },
          eventId: {
            type: "string",
            description: "Optional source message/event id for message-scoped actions like reaction.add",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const action = asNonEmptyString(args["action"]);
      if (!action) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_action",
            reason: "参数 action 必须为非空字符串。",
          },
          "fatal",
        );
      }

      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member" && !READ_ONLY_WORLD_ACTIONS.has(action)) {
        const isGitHubAction = trigger.platform === "github" || action.startsWith("github.");
        return yield* emitJsonResult(execCtx, {
          ok: false,
          status: "locked",
          action,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason: isGitHubAction
            ? `权限不足：当前消息来自未授权的公开 GitHub 评论者（非可信主人/维护者），无权执行维护者写类操作（${action}）。仅允许调用安全只读动作（github.issue.info、github.pr.files、github.pr.checks）。`
            : `权限不足：当前消息来自未授权的普通群成员，无权调用写类平台动作（${action}）。仅获授权的可信主人或电脑端可调用。`,
        });
      }

      if (action === "github.pr.merge") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          status: "locked",
          action,
          requiresApproval: true,
          code: "approval_required",
          reason:
            '安全保护：合并 GitHub PR（github.pr.merge）属于高危不可逆操作，禁止通过 world_call_action 直接执行。请改用 world_request_action（action: "github_pr_merge"）提交本机审批，由主人确认后再执行合并。',
        });
      }

      const resolved = resolveScopeTarget(
        {
          scopeKey: asNonEmptyString(args["scopeKey"]),
          chatLabel: asNonEmptyString(args["chatLabel"]),
        },
        worldState,
        ctx.sessionId,
      );
      if (!resolved.ok) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: resolved.code,
          reason: resolved.reason,
          availableScopes: resolved.availableScopes,
        });
      }

      const rawActionArgs = args["args"];
      const actionArgs =
        rawActionArgs !== null && typeof rawActionArgs === "object" && !Array.isArray(rawActionArgs)
          ? (rawActionArgs as Record<string, unknown>)
          : undefined;
      const eventId = asNonEmptyString(args["eventId"]);

      try {
        const res = await controller.callScopeAction({
          scopeKey: resolved.target.scopeKey,
          action,
          ...(actionArgs ? { args: actionArgs } : {}),
          ...(eventId ? { eventId } : {}),
        });
        return yield* emitJsonResult(execCtx, {
          ok: res.ok,
          status: res.status,
          action: res.action,
          scopeKey: res.scopeKey,
          chatLabel: resolved.target.chatLabel,
          ...(res.viaTransport !== undefined ? { viaTransport: res.viaTransport } : {}),
          ...(res.result ? { result: res.result } : {}),
          ...(res.errorCode ? { errorCode: res.errorCode } : {}),
          reason: res.reason,
          ...(res.unlockHint ? { unlockHint: res.unlockHint } : {}),
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          status: "unsupported",
          action,
          scopeKey: resolved.target.scopeKey,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 9. world_guide (permission: "r", read-only, safe for all tiers including untrusted_member)
  const guideTool: BuiltinTool = {
    name: "world_guide",
    definition: {
      name: "world_guide",
      permission: "r",
      description:
        "【Day 0 接入与多群/并发协作首选指南】当用户问「我想接一个 QQ/微信/Telegram/Discord/飞书/GitHub 机器人」「怎么把你接到手机上聊天」「怎么配置多群协同或 Router-Worker」「多人并发聊天会不会串群或越权」「怎么实现群聊沉默或条件回复」时，请第一时间调用本工具（并配合 world_onboard）查阅官方标准配方，切勿凭空猜测步骤！覆盖主题：Day 0 零 WebUI 接入与首消息认主（onboarding）、4 类高频多群协同与多人并发安全（multi_group）、群聊自定义有状态回复时机（group_timing）、DSH Super-Agent / Magpie 范式 Router-Worker 并发研发与上限护栏（router_worker）、长尾原子 CLI（cli_atoms）。只读安全，支持中英文模糊主题查询（如「多群」「多人并发」「concurrency」「queue」「认主」「沉默」「router」）。\n" +
        "FIRST-CALL Day 0 & World collaboration guide: whenever the user asks how to connect a QQ/WeChat/Telegram/Discord/Feishu/GitHub bot, chat with Penguin on their phone, configure multi-group workflows, multi-user concurrency/FIFO queue guarantees, stateful group timing, or Router-Worker automation, ALWAYS call this tool (and/or `world_onboard`) first instead of guessing. Strictly read-only and safe for all tiers.",
      parameters: {
        type: "object",
        properties: {
          topic: {
            type: "string",
            description:
              "Optional topic ID or keyword (e.g. 'onboarding', 'multi_group', 'group_timing', 'router_worker', 'cli_atoms', or Chinese keywords like '多群', '认主', '沉默', 'router') / 可选主题或中英文关键词",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const topic = asNonEmptyString(args["topic"]);
      const guide = getWorldGuideRecipes(topic);
      return yield* emitJsonResult(execCtx, {
        ok: true,
        ...guide,
      });
    },
  };

  // 10. world_cursor (permission: "rw"; get/list read-only for all tiers, set/rm hard-denied for untrusted_member)
  const cursorTool: BuiltinTool = {
    name: "world_cursor",
    definition: {
      name: "world_cursor",
      permission: "rw",
      description:
        "读取或维护消费端在某个聊天空间上的持久化消息进度游标（cursorSeq），用于按单调 seq 增量拉取消息（配合 world_read_history 的 sinceSeq）。get/list 为只读查询；set/rm 仅允许电脑端或可信主人执行，严禁未授权群友修改游标。\n" +
        "Get, list, set, or remove persisted per-(consumer, scopeKey) sequence cursors for incremental message polling. get/list are read-only; set/rm are hard-denied for untrusted_member.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["get", "set", "rm", "list"],
            description: "Cursor operation: get, set, rm, or list / 游标操作类型",
          },
          consumer: {
            type: "string",
            description:
              "Consumer identifier (required for get/set/rm; optional filter for list) / 消费者标识（如 daily-digest、unanswered-3m）",
          },
          scopeKey: {
            type: "string",
            description:
              "Target scopeKey (required for get/set/rm unless auto-resolvable; optional filter for list) / 目标空间 scopeKey",
          },
          cursorSeq: {
            type: "integer",
            minimum: 0,
            description: "Non-negative integer sequence cursor (required for set) / 单调递增游标序号（set 必填）",
          },
          metadata: {
            type: "object",
            description: "Optional JSON metadata object stored alongside the cursor (for set) / 可选附加元信息",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const action = asNonEmptyString(args["action"]);
      if (action !== "get" && action !== "set" && action !== "rm" && action !== "list") {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_action",
            reason: '参数 action 必须为 "get"、"set"、"rm" 或 "list" 之一。',
          },
          "fatal",
        );
      }

      if (action === "set" || action === "rm") {
        const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
        if (trigger.tier === "untrusted_member") {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            action,
            code: "untrusted_member_denied",
            triggerTier: trigger.tier,
            reason:
              "权限不足：当前消息来自未授权的普通群成员，无权写入或删除消息进度游标（world_cursor set/rm）。请由获授权的可信主人或在电脑端操作。",
          });
        }
      }

      const consumer = asNonEmptyString(args["consumer"]);
      let scopeKey = asNonEmptyString(args["scopeKey"]);

      if (action === "list") {
        const cursors = worldState.listCursors({
          ...(consumer ? { consumer } : {}),
          ...(scopeKey ? { scopeKey } : {}),
        });
        return yield* emitJsonResult(execCtx, {
          ok: true,
          action: "list",
          count: cursors.length,
          cursors,
        });
      }

      if (!consumer) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            action,
            code: "invalid_consumer",
            reason: `操作 ${action} 缺少必填参数 consumer。`,
          },
          "fatal",
        );
      }

      if (!scopeKey) {
        const resolved = resolveScopeTarget({}, worldState, ctx.sessionId);
        if (resolved.ok) {
          scopeKey = resolved.target.scopeKey;
        }
      }
      if (!scopeKey) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            action,
            code: "missing_scope_key",
            reason: `操作 ${action} 缺少参数 scopeKey，且当前会话未绑定默认空间。`,
          },
          "fatal",
        );
      }

      if (action === "get") {
        const cursor = worldState.getCursor(consumer, scopeKey);
        return yield* emitJsonResult(execCtx, {
          ok: true,
          action: "get",
          consumer,
          scopeKey,
          found: cursor !== null,
          cursor,
        });
      }

      if (action === "rm") {
        const removed = worldState.deleteCursor(consumer, scopeKey);
        return yield* emitJsonResult(execCtx, {
          ok: true,
          action: "rm",
          consumer,
          scopeKey,
          removed,
        });
      }

      // action === "set"
      const rawSeq = args["cursorSeq"];
      if (typeof rawSeq !== "number" || !Number.isFinite(rawSeq) || rawSeq < 0 || !Number.isInteger(rawSeq)) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            action: "set",
            code: "invalid_cursor_seq",
            reason: "参数 cursorSeq 必须为非负整数。",
          },
          "fatal",
        );
      }
      const rawMeta = args["metadata"];
      const metadata =
        rawMeta !== null && typeof rawMeta === "object" && !Array.isArray(rawMeta)
          ? (rawMeta as Record<string, unknown>)
          : undefined;
      const cursor = worldState.upsertCursor({
        consumer,
        scopeKey,
        cursorSeq: rawSeq,
        ...(metadata ? { metadata } : {}),
      });
      return yield* emitJsonResult(execCtx, {
        ok: true,
        action: "set",
        cursor,
      });
    },
  };

  // 11. world_onboard (permission: "rw"; local_desktop or trusted_controller only)
  const onboardTool: BuiltinTool = {
    name: "world_onboard",
    definition: {
      name: "world_onboard",
      permission: "rw",
      description:
        "【Day 0 机器人接入首选工具】当用户说「我想接一个 QQ/微信/Telegram/Discord/飞书/GitHub 机器人」「怎么把你接到手机上聊天」「帮我连上微信/QQ/飞书/TG/Discord」「看看机器人接入/在线状态」时，请立即调用本工具（先用 action='status' 查现状，或直接用 action='start' 生成聊天流内零跳转交互接入卡与 5 分钟一次性安全录入链接），切勿凭空猜测配置流程！支持：查看接入与在线状态（status）、发起标准接入引导流（start，返回 worldOnboardCard 结构化卡片、oneTimeUrl、扫码端点与 CLI 兜底命令）、单独签发 5 分钟单次有效本机安全提交短链（onetime）。仅允许本机电脑端或可信主人调用。严禁要求用户在聊天框或第三方 IM 中发送任何明文 Token、AppSecret 或 PEM 私钥。\n" +
        "FIRST-CALL Day 0 onboarding tool: whenever the user wants to connect a QQ/WeChat/Telegram/Discord/Feishu/GitHub bot or chat with Penguin on their phone, IMMEDIATELY call `world_onboard` (`status` or `start`) instead of guessing. `action='start'` returns a structured `worldOnboardCard: true` payload (with `challenge`, `oneTimeUrl`, `cliCommand`, `qrSupported`, `qrEndpoint`, `securityNotice`) for zero-redirect in-chat onboarding. Allowed ONLY for local_desktop and trusted_controller. NEVER asks users to paste raw secrets into chat.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["status", "start", "onetime"],
            description: "Onboarding action: status, start, or onetime / 操作类型",
          },
          platform: {
            type: "string",
            enum: ["qq", "feishu", "telegram", "discord", "wechat", "github"],
            description: "Target platform (required for start and onetime) / 目标平台（start 与 onetime 必填）",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason:
            "权限不足：当前消息来自未授权的普通群成员，无权查看机器人接入配置状态或发起平台接入流程。请由获授权的可信主人或在电脑端操作。",
        });
      }

      const action = asNonEmptyString(args["action"]);
      if (action !== "status" && action !== "start" && action !== "onetime") {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_action",
            reason: '参数 action 必须为 "status"、"start" 或 "onetime"。',
          },
          "fatal",
        );
      }

      if (action === "status") {
        try {
          if (controller.getAuthStatus) {
            const raw = await controller.getAuthStatus();
            const normalized = Array.isArray(raw) ? { accounts: raw } : raw;
            return yield* emitJsonResult(execCtx, {
              ok: true,
              action: "status",
              ...normalized,
              securityNotice: normalized.securityNotice ?? ONBOARD_SECURITY_NOTICE,
            });
          }

          const runtime = controller.status();
          const receiverByBot = new Map(
            runtime.activeReceivers.map((r) => [`${r.platform}:${r.botId}`, r]),
          );
          const accounts: WorldAuthAccountSummary[] = worldState.listAccounts().map((acc) => {
            const receiver = receiverByBot.get(`${acc.platform}:${acc.botId}`);
            const controllers = normalizeWorldControllers(acc.config.controllers);
            return {
              name: acc.name,
              platform: acc.platform,
              platformLabel: PLATFORM_LABELS[acc.platform],
              botId: acc.botId,
              botLabel: acc.botLabel,
              enabled: acc.enabled,
              hasCredentials: Boolean(receiver),
              connected: Boolean(receiver),
              transportState: receiver ? "connected" : "disconnected",
              controllerCount: controllers.length,
              sessionGranularity: acc.sessionGranularity ?? "per_channel",
            };
          });
          return yield* emitJsonResult(execCtx, {
            ok: true,
            action: "status",
            accounts,
            supportedPlatforms: ["wechat", "qq", "telegram", "discord", "feishu", "github"],
            securityNotice: ONBOARD_SECURITY_NOTICE,
          });
        } catch (err) {
          const info = extractErrorInfo(err);
          return yield* emitJsonResult(execCtx, {
            ok: false,
            action: "status",
            code: info.code,
            reason: info.reason,
            securityNotice: ONBOARD_SECURITY_NOTICE,
          });
        }
      }

      // action === "onetime"
      if (action === "onetime") {
        const rawPlatform = asNonEmptyString(args["platform"]);
        if (!isWorldPlatform(rawPlatform)) {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              action: "onetime",
              code: "invalid_platform",
              reason: "参数 platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。",
            },
            "fatal",
          );
        }
        try {
          if (!controller.createOneTimeAuthSubmit) {
            return yield* emitJsonResult(execCtx, {
              ok: false,
              action: "onetime",
              platform: rawPlatform,
              code: "onetime_auth_unavailable",
              reason:
                "当前运行时未启用一次性安全提交链接功能，请改用本机终端 `penguin world --server <url> auth set <platform> --prompt` 安全录入凭据。",
              securityNotice: ONBOARD_SECURITY_NOTICE,
            });
          }
          const submit = await controller.createOneTimeAuthSubmit(rawPlatform);
          const securityNotice = submit.securityNotice || ONBOARD_SECURITY_NOTICE;
          return yield* emitJsonResult(execCtx, {
            ok: true,
            action: "onetime",
            submit: {
              ...submit,
              securityNotice,
            },
            url: submit.url,
            code: submit.code,
            platform: submit.platform,
            platformLabel: submit.platformLabel,
            expiresAt: submit.expiresAt,
            securityNotice,
          });
        } catch (err) {
          const info = extractErrorInfo(err);
          return yield* emitJsonResult(execCtx, {
            ok: false,
            action: "onetime",
            platform: rawPlatform,
            code: info.code,
            reason: info.reason,
            securityNotice: ONBOARD_SECURITY_NOTICE,
          });
        }
      }

      // action === "start"
      const rawPlatform = asNonEmptyString(args["platform"]);
      if (!isWorldPlatform(rawPlatform)) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            action: "start",
            code: "invalid_platform",
            reason: "参数 platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。",
          },
          "fatal",
        );
      }

      try {
        if (controller.startAuthFlow) {
          const rawChallenge = await controller.startAuthFlow(rawPlatform);
          let oneTimeUrl = rawChallenge.oneTimeUrl;
          if (!oneTimeUrl && controller.createOneTimeAuthSubmit) {
            try {
              const submit = await controller.createOneTimeAuthSubmit(rawPlatform);
              if (submit?.url) {
                oneTimeUrl = submit.url;
              }
            } catch {
              // Non-fatal: continue returning challenge without oneTimeUrl
            }
          }
          const securityNotice = rawChallenge.securityNotice || ONBOARD_SECURITY_NOTICE;
          const challenge: WorldAuthChallenge = {
            ...rawChallenge,
            ...(oneTimeUrl ? { oneTimeUrl } : {}),
            securityNotice,
          };
          return yield* emitJsonResult(execCtx, {
            ok: true,
            action: "start",
            worldOnboardCard: true,
            platform: challenge.platform,
            platformLabel: challenge.platformLabel,
            challenge,
            ...(challenge.oneTimeUrl ? { oneTimeUrl: challenge.oneTimeUrl } : {}),
            cliCommand: challenge.cliCommand,
            qrSupported: challenge.qrSupported,
            ...(challenge.qrEndpoint ? { qrEndpoint: challenge.qrEndpoint } : {}),
            securityNotice,
          });
        }

        const guide = controller.getSetupGuides()[rawPlatform];
        const qrSupported = rawPlatform === "wechat" || rawPlatform === "qq";
        const qrEndpoint = qrSupported
          ? `/api/sessions/:sessionId/messaging/${rawPlatform}/scan`
          : undefined;
        const kind: WorldAuthChallenge["kind"] =
          qrSupported ? "qr_scan" : rawPlatform === "github" ? "app_key" : "credential_input";
        const cliCommand =
          rawPlatform === "github"
            ? "penguin world --server http://127.0.0.1:7369 auth set github --app-id <APP_ID> --installation-id <INSTALL_ID> --private-key-path <PEM_PATH> --repos <owner/repo>"
            : rawPlatform === "telegram" || rawPlatform === "discord"
              ? `penguin world --server http://127.0.0.1:7369 auth set ${rawPlatform} --token <BOT_TOKEN>`
              : `penguin world --server http://127.0.0.1:7369 auth set ${rawPlatform} --app-id <APP_ID> --app-secret <APP_SECRET>`;
        let oneTimeUrl: string | undefined;
        if (controller.createOneTimeAuthSubmit) {
          try {
            const submit = await controller.createOneTimeAuthSubmit(rawPlatform);
            if (submit?.url) {
              oneTimeUrl = submit.url;
            }
          } catch {
            // Non-fatal fallback
          }
        }
        const challenge: WorldAuthChallenge = {
          platform: rawPlatform,
          platformLabel: PLATFORM_LABELS[rawPlatform],
          kind,
          title: `接入 ${PLATFORM_LABELS[rawPlatform]} 机器人`,
          summary: guide?.tagline ?? `按标准安全流程接入 ${PLATFORM_LABELS[rawPlatform]}。`,
          steps: guide?.quickstartSteps ?? [
            `在本机桌面端安全输入卡或本机终端运行：${cliCommand}`,
            "探活上线后发送第一条私聊消息，随后在电脑端执行首消息认主。",
          ],
          cliCommand,
          ...(oneTimeUrl ? { oneTimeUrl } : {}),
          qrSupported,
          ...(qrEndpoint ? { qrEndpoint } : {}),
          fields: (guide?.fields ?? []).map((f) => ({
            key: f.key,
            label: f.label,
            required: f.required,
            ...(f.secret ? { secret: true } : {}),
            ...(f.hint ? { hint: f.hint } : {}),
          })),
          securityNotice: ONBOARD_SECURITY_NOTICE,
        };
        return yield* emitJsonResult(execCtx, {
          ok: true,
          action: "start",
          worldOnboardCard: true,
          platform: challenge.platform,
          platformLabel: challenge.platformLabel,
          challenge,
          ...(challenge.oneTimeUrl ? { oneTimeUrl: challenge.oneTimeUrl } : {}),
          cliCommand: challenge.cliCommand,
          qrSupported: challenge.qrSupported,
          ...(challenge.qrEndpoint ? { qrEndpoint: challenge.qrEndpoint } : {}),
          securityNotice: ONBOARD_SECURITY_NOTICE,
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          action: "start",
          platform: rawPlatform,
          code: info.code,
          reason: info.reason,
          securityNotice: ONBOARD_SECURITY_NOTICE,
        });
      }
    },
  };

  // 12. world_claim_owner (permission: "rw"; STRICTLY local_desktop ONLY!)
  const claimOwnerTool: BuiltinTool = {
    name: "world_claim_owner",
    definition: {
      name: "world_claim_owner",
      permission: "rw",
      description:
        "查看等待首消息认主的外部发送者列表（list），或将首个发消息的发送者确认为该机器人的本机可信主人并可选自动绑定私聊（claim）。安全硬边界：仅限本机电脑端（local_desktop）执行，严禁任何外部 IM 发送者（含私聊或可信主人）远程调用。\n" +
        "List pending first-message owner claims or claim the first owner for a bot (optionally auto-binding private chat). STRICTLY restricted to local_desktop — NEVER callable from external IM senders.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["list", "claim"],
            description: "Owner claim operation: list or claim / 操作类型",
          },
          platform: {
            type: "string",
            enum: ["qq", "feishu", "telegram", "discord", "wechat", "github"],
            description: "Target platform (required for claim) / 目标平台（claim 必填）",
          },
          botId: {
            type: "string",
            description: "Target botId (required for claim) / 机器人 ID（claim 必填）",
          },
          senderId: {
            type: "string",
            description: "Target senderId to grant as owner (required for claim) / 待设为可信主人的发送者 ID（claim 必填）",
          },
          label: {
            type: "string",
            description: "Optional human-friendly display label for the owner / 可选主人备注名称",
          },
          bindPrivateChat: {
            type: "boolean",
            description: "Whether to auto-bind the owner's private chat (default true) / 是否自动绑定私聊（默认 true）",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier !== "local_desktop") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "local_desktop_only",
          triggerTier: trigger.tier,
          reason:
            "安全边界拦截：首消息认主（world_claim_owner）严格限制为 Penguin 本机电脑端（local_desktop）执行，严禁任何外部 IM 发送者（包括私聊）远程自认或变更可信主人身份。请在电脑端桌面或本机终端执行 `penguin world auth owners / claim-owner`。",
        });
      }

      const action = asNonEmptyString(args["action"]);
      if (action !== "list" && action !== "claim") {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_action",
            reason: '参数 action 必须为 "list" 或 "claim"。',
          },
          "fatal",
        );
      }

      if (action === "list") {
        try {
          if (controller.listPendingOwnerClaims) {
            const claims = await controller.listPendingOwnerClaims();
            return yield* emitJsonResult(execCtx, {
              ok: true,
              action: "list",
              count: claims.length,
              pendingOwners: claims,
            });
          }

          const accounts = worldState.listAccounts();
          const ownerlessAccounts = accounts.filter(
            (acc) => normalizeWorldControllers(acc.config.controllers).length === 0,
          );
          const pendingOwners: WorldPendingOwnerClaim[] = [];
          for (const acc of ownerlessAccounts) {
            const speakers = worldState.listRecentSpeakers({
              platform: acc.platform,
              botId: acc.botId,
            });
            for (const sp of speakers) {
              pendingOwners.push({
                platform: acc.platform,
                platformLabel: PLATFORM_LABELS[acc.platform],
                botId: acc.botId,
                accountName: acc.name,
                botLabel: acc.botLabel,
                senderId: sp.senderId,
                ...(sp.senderLabel ? { senderLabel: sp.senderLabel } : {}),
                scopeKey: sp.scopeKey,
                chatKind: sp.scopeKey.includes("/private/") ? "private" : "group",
                chatLabel: sp.chatLabel,
                messageCount: sp.messageCount,
                lastSeenAt: sp.lastSeenAt,
              });
            }
          }
          return yield* emitJsonResult(execCtx, {
            ok: true,
            action: "list",
            count: pendingOwners.length,
            pendingOwners,
          });
        } catch (err) {
          const info = extractErrorInfo(err);
          return yield* emitJsonResult(execCtx, {
            ok: false,
            action: "list",
            code: info.code,
            reason: info.reason,
          });
        }
      }

      // action === "claim"
      const rawPlatform = asNonEmptyString(args["platform"]);
      if (!isWorldPlatform(rawPlatform)) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            action: "claim",
            code: "invalid_platform",
            reason: "参数 platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。",
          },
          "fatal",
        );
      }
      const botId = asNonEmptyString(args["botId"]);
      const senderId = asNonEmptyString(args["senderId"]);
      if (!botId || !senderId) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            action: "claim",
            code: "missing_required_fields",
            reason: "claim 操作缺少必填参数 botId 或 senderId。",
          },
          "fatal",
        );
      }
      const label = asNonEmptyString(args["label"]);
      const bindPrivateChat =
        typeof args["bindPrivateChat"] === "boolean" ? args["bindPrivateChat"] : true;

      try {
        if (controller.claimFirstOwner) {
          const result = await controller.claimFirstOwner({
            platform: rawPlatform,
            botId,
            senderId,
            ...(label ? { label } : {}),
            bindPrivateChat,
          });
          return yield* emitJsonResult(execCtx, {
            ok: result.ok ?? true,
            action: "claim",
            platform: rawPlatform,
            botId,
            senderId,
            ...result,
          });
        }

        const account = worldState
          .listAccounts()
          .find((a) => a.platform === rawPlatform && a.botId === botId);
        if (!account) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            action: "claim",
            code: "world_account_not_found",
            reason: `未找到机器人账号（${rawPlatform}/${botId}）。`,
          });
        }
        const existing = normalizeWorldControllers(account.config.controllers);
        const granted: WorldTrustedControllerRecord = {
          senderId,
          ...(label ? { label } : {}),
          grantedAt: new Date().toISOString(),
        };
        const nextControllers = [
          ...existing.filter((c) => c.senderId !== senderId),
          granted,
        ];
        worldState.upsertAccount({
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
        return yield* emitJsonResult(execCtx, {
          ok: true,
          action: "claim",
          accountName: account.name,
          platform: rawPlatform,
          botId,
          senderId,
          controller: granted,
          bindPrivateChat,
          summary: `已将 ${label ?? senderId} 设为 ${account.botLabel} 的可信主人。`,
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          action: "claim",
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 13. world_handover_scope (permission: "rw"; local_desktop or trusted_controller only)
  const handoverScopeTool: BuiltinTool = {
    name: "world_handover_scope",
    definition: {
      name: "world_handover_scope",
      permission: "rw",
      description:
        "在 Router-Worker 并发协作中将某个精确空间（如 GitHub PR / 话题 / 群聊）直通接管给指定 Worker Session（handover，精确绑定严格优先于 per_account Router），或摘除直通让该空间自动回落给 Router（release）。内置同 scopeKey 防重复派工互斥（默认复用运行中 Worker 并返回 reusedExisting: true / code: 'worker_already_running'，除非传 forceNew: true）与全局并发上限护栏（达到 maxConcurrentWorkers 时返回 code: 'worker_concurrency_limit' 与 activeWorkers 列表）。仅允许本机电脑端或可信主人调用，严禁未授权群友或公开评论者调用。\n" +
        "Hand over an exact scope (e.g. a GitHub PR or topic) to a dedicated Worker session (Pass-Through overriding per_account Router) or release it back to the Router. Built-in same-scopeKey deduplication (`worker_already_running`, override with `forceNew: true`) and global concurrency cap (`worker_concurrency_limit` with `activeWorkers`). Allowed ONLY for local_desktop and trusted_controller.",
      parameters: {
        type: "object",
        required: ["action", "scopeKey"],
        properties: {
          action: {
            type: "string",
            enum: ["handover", "release"],
            description: "handover (bind exact scope to Worker) or release (remove Pass-Through and fall back to Router)",
          },
          scopeKey: {
            type: "string",
            description: "Exact target scopeKey (e.g. github/12345/repo/octocat/penguin/pr/43) / 目标精确空间 scopeKey",
          },
          sessionId: {
            type: "string",
            description: "Target Worker sessionId for handover (optional; when prompt/repoPath/branch is given without sessionId, spawns a new Worker session; otherwise defaults to current session)",
          },
          title: {
            type: "string",
            description: "Optional Worker session/binding title for handover / 可选接管标题或备注",
          },
          prompt: {
            type: "string",
            description: "Optional initial task prompt to dispatch to the Worker session / 可选派发给 Worker 的任务提示词",
          },
          repoPath: {
            type: "string",
            description: "Optional local git repository path for isolated worktree creation / 可选本地 Git 仓库路径（用于派生隔离 worktree）",
          },
          branch: {
            type: "string",
            description: "Optional git branch name for the Worker worktree / 可选 Worker 工作分支名",
          },
          notifyScopeKey: {
            type: "string",
            description: "Optional scopeKey (e.g. owner private chat) to notify on Worker completion or failure / 可选完成后回报通知空间",
          },
          cleanupWorktree: {
            type: "boolean",
            description: "Optional flag on release to clean up the Worker's git worktree / release 时是否清理 Worker 的隔离 worktree",
          },
          forceNew: {
            type: "boolean",
            description:
              "Optional flag on handover to force spawning a brand-new Worker even if this scopeKey already has a running Worker (default false — reuses existing Worker with code 'worker_already_running') / 可选：强制新开 Worker（默认 false，已有运行中 Worker 时自动复用）",
          },
          on: {
            type: "string",
            enum: ["off", "mention", "all"],
            description: "Optional inbound wakeup mode for the Pass-Through binding / 可选触发方式",
          },
          back: {
            type: "string",
            enum: ["off", "reply", "send"],
            description: "Optional outbound reply mode for the Pass-Through binding / 可选发回方式",
          },
          retainHistory: {
            type: "boolean",
            description: "Optional opt-in local history retention flag / 可选是否开启本机历史留存",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason:
            "权限不足：当前消息来自未授权的普通群成员或公开评论者，无权执行空间直通接管（handover）或摘绑释放（release）。请由获授权的可信主人或在电脑端操作。",
        });
      }

      const action = asNonEmptyString(args["action"]);
      if (action !== "handover" && action !== "release") {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_action",
            reason: '参数 action 必须为 "handover" 或 "release"。',
          },
          "fatal",
        );
      }

      const scopeKey = asNonEmptyString(args["scopeKey"]);
      if (!scopeKey) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            action,
            code: "missing_scope_key",
            reason: "缺少必填参数 scopeKey。",
          },
          "fatal",
        );
      }

      const explicitSessionId = asNonEmptyString(args["sessionId"]);
      const title = asNonEmptyString(args["title"]);
      const prompt = asNonEmptyString(args["prompt"]);
      const repoPath = asNonEmptyString(args["repoPath"]);
      const branch = asNonEmptyString(args["branch"]);
      const notifyScopeKey = asNonEmptyString(args["notifyScopeKey"]);
      const cleanupWorktree =
        typeof args["cleanupWorktree"] === "boolean" ? args["cleanupWorktree"] : undefined;
      const forceNew =
        typeof args["forceNew"] === "boolean" ? args["forceNew"] : undefined;
      const isSpawningWorker = Boolean(prompt || repoPath || branch);
      const effectiveSessionId =
        explicitSessionId ?? (action === "handover" && !isSpawningWorker ? ctx.sessionId : undefined);
      const rawOn = asNonEmptyString(args["on"]);
      const on: WorldOnMode | undefined =
        rawOn === "off" || rawOn === "mention" || rawOn === "all" ? rawOn : undefined;
      const rawBack = asNonEmptyString(args["back"]);
      const back: WorldBackMode | undefined =
        rawBack === "off" || rawBack === "reply" || rawBack === "send" ? rawBack : undefined;
      const retainHistory =
        typeof args["retainHistory"] === "boolean" ? args["retainHistory"] : undefined;
      const requestedBy = ctx.agentId
        ? `agent:${ctx.agentId}`
        : ctx.sessionId
          ? `session:${ctx.sessionId}`
          : "agent";

      try {
        if (controller.handoverScope) {
          const res = await controller.handoverScope({
            action,
            release: action === "release",
            scopeKey,
            ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
            ...(ctx.sessionId ? { parentSessionId: ctx.sessionId } : {}),
            ...(title ? { title } : {}),
            ...(prompt ? { prompt } : {}),
            ...(repoPath ? { repoPath } : {}),
            ...(branch ? { branch } : {}),
            ...(notifyScopeKey ? { notifyScopeKey } : {}),
            ...(cleanupWorktree !== undefined ? { cleanupWorktree } : {}),
            ...(forceNew !== undefined ? { forceNew } : {}),
            ...(on !== undefined ? { on } : {}),
            ...(back !== undefined ? { back } : {}),
            ...(retainHistory !== undefined ? { retainHistory } : {}),
            requestedBy,
          });
          const summary =
            res.summary ??
            (res.code === "worker_concurrency_limit"
              ? res.reason ??
                `已达到全局并发 Worker 上限（${res.activeWorkerCount ?? "?"} / ${res.maxConcurrentWorkers ?? "?"}），请等待现有 Worker 完成或释放后再派工。`
              : res.reusedExisting || res.code === "worker_already_running"
                ? `目标空间已有运行中的 Worker（${res.workerRun?.sessionId ?? res.binding?.sessionId ?? scopeKey}），已自动复用避免重复派工。`
                : undefined);
          return yield* emitJsonResult(execCtx, {
            ...res,
            ok: res.ok,
            action: res.action ?? action,
            scopeKey: res.scopeKey ?? scopeKey,
            ...(res.reusedExisting !== undefined ? { reusedExisting: res.reusedExisting } : {}),
            ...(res.code ? { code: res.code } : {}),
            ...(res.activeWorkerCount !== undefined
              ? { activeWorkerCount: res.activeWorkerCount }
              : {}),
            ...(res.maxConcurrentWorkers !== undefined
              ? { maxConcurrentWorkers: res.maxConcurrentWorkers }
              : {}),
            ...(res.activeWorkers !== undefined ? { activeWorkers: res.activeWorkers } : {}),
            ...(summary ? { summary } : {}),
            ...(res.reason ? { reason: res.reason } : {}),
          });
        }

        // Graceful fallback when controller.handoverScope is not mounted
        if (action === "release") {
          const res = controller.manageScopeBinding({
            operation: "remove",
            scopeKey,
            requestedBy,
          });
          return yield* emitJsonResult(execCtx, {
            ok: res.ok,
            action: "release",
            scopeKey,
            ...(res.binding ? { removedBindingName: res.binding.name } : {}),
            ...(res.summary ? { summary: res.summary } : {}),
            ...(res.code ? { code: res.code } : {}),
            ...(res.reason ? { reason: res.reason } : {}),
          });
        }

        if (!effectiveSessionId) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            action: "handover",
            scopeKey,
            code: "missing_session_id",
            reason: "handover 需要提供目标 Worker 的 sessionId。",
          });
        }

        const res = controller.manageScopeBinding({
          operation: "upsert",
          scopeKey,
          sessionId: effectiveSessionId,
          ...(title ? { chatLabel: title } : {}),
          on: on ?? "all",
          back: back ?? "reply",
          ...(retainHistory !== undefined ? { retainHistory } : {}),
          requestedBy,
        });
        return yield* emitJsonResult(execCtx, {
          ok: res.ok,
          action: "handover",
          scopeKey,
          isPassThrough: res.ok,
          ...(res.binding ? { binding: res.binding } : {}),
          ...(res.summary ? { summary: res.summary } : {}),
          ...(res.code ? { code: res.code } : {}),
          ...(res.reason ? { reason: res.reason } : {}),
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        const rec = err && typeof err === "object" ? (err as Record<string, unknown>) : undefined;
        return yield* emitJsonResult(execCtx, {
          ok: false,
          action,
          scopeKey,
          code: info.code,
          reason: info.reason,
          ...(typeof rec?.summary === "string"
            ? { summary: rec.summary }
            : info.code === "worker_concurrency_limit"
              ? { summary: info.reason }
              : {}),
          ...(typeof rec?.activeWorkerCount === "number"
            ? { activeWorkerCount: rec.activeWorkerCount }
            : {}),
          ...(typeof rec?.maxConcurrentWorkers === "number"
            ? { maxConcurrentWorkers: rec.maxConcurrentWorkers }
            : {}),
          ...(Array.isArray(rec?.activeWorkers) ? { activeWorkers: rec.activeWorkers } : {}),
        });
      }
    },
  };

  // 14. world_filter (permission: "rw"; list read-only for all, set/rm strictly local_desktop & trusted_controller!)
  const filterTool: BuiltinTool = {
    name: "world_filter",
    definition: {
      name: "world_filter",
      permission: "rw",
      description:
        "查看（list）、配置（set）或移除（rm）持久化运行时入站前置过滤器（支持 debounce 防抖合批与 command 本地脚本过滤）。list 对所有角色只读可用；set/rm 严格限制为本机电脑端（local_desktop）或可信主人（trusted_controller），严禁未授权普通群友挂载任何本地命令钩子。\n" +
        "List, create/update, or remove persisted runtime inbound filters (debounce or local command hook). `list` is read-only for all tiers; `set` and `rm` are STRICTLY restricted to local_desktop and trusted_controller.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["list", "set", "rm"],
            description: "Filter operation: list, set, or rm / 操作类型",
          },
          name: {
            type: "string",
            description: "Unique filter name (required for set and rm) / 过滤器唯一名称（set 与 rm 必填）",
          },
          scopeKey: {
            type: "string",
            description: 'Target scopeKey or "*" wildcard (default "*" for set) / 生效空间（支持 "*" 或平台前缀，set 默认 "*"）',
          },
          kind: {
            type: "string",
            enum: ["debounce", "command"],
            description: "Filter kind (required for set): debounce or command / 过滤器类型（set 必填）",
          },
          config: {
            type: "object",
            description:
              "Kind-specific filter config (debounce: { windowMs, maxWaitMs }; command: { command, args, timeoutMs }) / 过滤器配置对象",
          },
          enabled: {
            type: "boolean",
            description: "Whether the filter is enabled (default true for set) / 是否启用（默认 true）",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const action = asNonEmptyString(args["action"]);
      if (action !== "list" && action !== "set" && action !== "rm") {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_action",
            reason: '参数 action 必须为 "list"、"set" 或 "rm" 之一。',
          },
          "fatal",
        );
      }

      if (action === "set" || action === "rm") {
        const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
        if (trigger.tier === "untrusted_member") {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            action,
            code: "untrusted_member_denied",
            triggerTier: trigger.tier,
            reason:
              "权限不足：当前消息来自未授权的普通群成员，严禁配置或删除入站前置过滤器（world_filter set/rm），防止挂载未授权本地命令钩子。请由获授权的可信主人或在电脑端操作。",
          });
        }
      }

      try {
        if (action === "list") {
          const filters = controller.listPersistedInboundFilters
            ? await controller.listPersistedInboundFilters()
            : worldState.listInboundFilters();
          return yield* emitJsonResult(execCtx, {
            ok: true,
            action: "list",
            count: filters.length,
            filters,
          });
        }

        const name = asNonEmptyString(args["name"]);
        if (!name) {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              action,
              code: "missing_filter_name",
              reason: `操作 ${action} 缺少必填参数 name。`,
            },
            "fatal",
          );
        }

        if (action === "rm") {
          const removed = controller.deletePersistedInboundFilter
            ? await controller.deletePersistedInboundFilter(name)
            : worldState.deleteInboundFilter(name);
          return yield* emitJsonResult(execCtx, {
            ok: true,
            action: "rm",
            name,
            removed,
          });
        }

        // action === "set"
        const rawKind = asNonEmptyString(args["kind"]);
        if (rawKind !== "debounce" && rawKind !== "command") {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              action: "set",
              code: "invalid_filter_kind",
              reason: '参数 kind 必须为 "debounce" 或 "command"。',
            },
            "fatal",
          );
        }
        const kind: WorldInboundFilterKind = rawKind;
        const scopeKey = asNonEmptyString(args["scopeKey"]) ?? "*";
        const rawConfig = args["config"];
        if (
          rawConfig !== undefined &&
          (rawConfig === null || typeof rawConfig !== "object" || Array.isArray(rawConfig))
        ) {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              action: "set",
              code: "invalid_filter_config",
              reason: "参数 config 必须为 JSON 对象。",
            },
            "fatal",
          );
        }
        const config = (rawConfig as Record<string, unknown> | undefined) ?? {};
        const enabled = typeof args["enabled"] === "boolean" ? args["enabled"] : true;

        const filter = controller.upsertPersistedInboundFilter
          ? await controller.upsertPersistedInboundFilter({
              name,
              scopeKey,
              kind,
              config,
              enabled,
            })
          : worldState.upsertInboundFilter({
              name,
              scopeKey,
              kind,
              config,
              enabled,
            });
        return yield* emitJsonResult(execCtx, {
          ok: true,
          action: "set",
          filter,
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          action,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 15. world_worker_status (permission: "r"; safe read-only lookup)
  const workerStatusTool: BuiltinTool = {
    name: "world_worker_status",
    definition: {
      name: "world_worker_status",
      permission: "r",
      description:
        "只读查询已派发的 Router-Worker 后台任务状态（running / completed / failed / awaiting_human）、隔离 Git Worktree 路径、分支名、执行摘要与 PR 链接。\n" +
        "Read-only status lookup of dispatched Workers (status, worktreePath, branch, summary, prUrl).",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["list", "get"],
            description: 'Lookup mode: "list" or "get" (defaults to "get" when sessionId is given, else "list") / 查询模式',
          },
          sessionId: {
            type: "string",
            description: "Target Worker sessionId (required for get) / 目标 Worker 会话 ID（get 必填）",
          },
          scopeKey: {
            type: "string",
            description: "Optional scopeKey filter for list / 可选按空间筛选",
          },
          status: {
            type: "string",
            enum: ["running", "completed", "failed", "awaiting_human"],
            description: "Optional status filter for list / 可选按状态筛选",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const sessionId = asNonEmptyString(args["sessionId"]);
      const rawAction = asNonEmptyString(args["action"]);
      const action = rawAction ?? (sessionId ? "get" : "list");
      if (action !== "list" && action !== "get") {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_action",
            reason: '参数 action 必须为 "list" 或 "get"。',
          },
          "fatal",
        );
      }

      try {
        if (action === "get") {
          if (!sessionId) {
            return yield* emitJsonResult(
              execCtx,
              {
                ok: false,
                action: "get",
                code: "missing_session_id",
                reason: "get 操作缺少必填参数 sessionId。",
              },
              "fatal",
            );
          }
          const worker = controller.getWorkerRun
            ? await controller.getWorkerRun(sessionId)
            : worldState.findWorkerRun(sessionId);
          return yield* emitJsonResult(execCtx, {
            ok: true,
            action: "get",
            sessionId,
            found: worker !== null,
            worker,
          });
        }

        const scopeKey = asNonEmptyString(args["scopeKey"]);
        const rawStatus = asNonEmptyString(args["status"]);
        const status: WorldWorkerRunStatus | undefined =
          rawStatus === "running" ||
          rawStatus === "completed" ||
          rawStatus === "failed" ||
          rawStatus === "awaiting_human"
            ? rawStatus
            : undefined;
        if (rawStatus !== undefined && !status) {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              action: "list",
              code: "invalid_status",
              reason: '参数 status 必须为 "running"、"completed"、"failed" 或 "awaiting_human"。',
            },
            "fatal",
          );
        }

        const filter = {
          ...(scopeKey ? { scopeKey } : {}),
          ...(status ? { status } : {}),
        };
        const workers = controller.listWorkerRuns
          ? await controller.listWorkerRuns(filter)
          : worldState.listWorkerRuns(filter);
        return yield* emitJsonResult(execCtx, {
          ok: true,
          action: "list",
          count: workers.length,
          workers,
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          action,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 16. world_ask_user (permission: "rw"; untrusted_member limited to own scopeKey)
  const askUserTool: BuiltinTool = {
    name: "world_ask_user",
    definition: {
      name: "world_ask_user",
      permission: "rw",
      description:
        "向指定外部聊天空间发送一张 2–4 选 1 的互动选择/提问卡（Telegram/Discord 自动渲染原生按钮卡片，QQ/飞书/微信/GitHub 优雅降级为编号文本回退，内置幂等防重）。未授权普通群友仅允许在其当前来源聊天空间内发起，严禁跨群提问。\n" +
        "Send a 2–4 option interactive choice card to a World chat scope (native buttons on Telegram/Discord, numbered text fallback on QQ/Feishu/WeChat/GitHub, with idempotent dedupe). Untrusted members may only ask within their own source scopeKey (cross-group asking is blocked).",
      parameters: {
        type: "object",
        required: ["scope_key", "question", "options"],
        properties: {
          scope_key: {
            type: "string",
            description: "Target World scopeKey / 目标聊天空间 scopeKey",
          },
          question: {
            type: "string",
            description: "Question prompt displayed on the card / 展示在提问卡上的问题正文",
          },
          options: {
            type: "array",
            minItems: 2,
            maxItems: 4,
            items: {
              oneOf: [
                { type: "string" },
                {
                  type: "object",
                  required: ["label"],
                  properties: {
                    id: { type: "string" },
                    label: { type: "string" },
                    description: { type: "string" },
                  },
                  additionalProperties: false,
                },
              ],
            },
            description:
              "2–4 selectable choices (strings or { id?, label, description? }) / 2 到 4 个选项（字符串或 { id?, label, description? } 对象）",
          },
          timeout_sec: {
            type: "integer",
            minimum: 10,
            maximum: 86400,
            description: "Optional expiry timeout in seconds (default 600) / 可选超时秒数（默认 600）",
          },
          allowed_sender_ids: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional allowlist of sender IDs permitted to answer this card / 可选允许作答的发送者 ID 白名单",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const scopeKey =
        asNonEmptyString(args["scope_key"]) ?? asNonEmptyString(args["scopeKey"]);
      const question = asNonEmptyString(args["question"]);
      if (!scopeKey) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "missing_scope_key",
            reason: "缺少必填参数 scope_key。",
          },
          "fatal",
        );
      }
      if (!question) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "missing_question",
            reason: "缺少必填参数 question。",
          },
          "fatal",
        );
      }

      const rawOptions = args["options"];
      if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > 4) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_options",
            reason: "参数 options 必须为包含 2 至 4 个选项的数组。",
          },
          "fatal",
        );
      }

      const normalizedOptions: WorldQuestionOption[] = [];
      const seenOptionIds = new Set<string>();
      for (let i = 0; i < rawOptions.length; i += 1) {
        const item = rawOptions[i];
        let id: string;
        let label: string | undefined;
        let description: string | undefined;
        if (typeof item === "string") {
          label = asNonEmptyString(item);
          id = `opt_${i + 1}`;
        } else if (item && typeof item === "object" && !Array.isArray(item)) {
          const obj = item as Record<string, unknown>;
          label = asNonEmptyString(obj["label"]);
          id = asNonEmptyString(obj["id"]) ?? `opt_${i + 1}`;
          description = asNonEmptyString(obj["description"]);
        } else {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              code: "invalid_option_item",
              reason: `第 ${i + 1} 个选项格式无效，必须为非空字符串或包含 label 的对象。`,
            },
            "fatal",
          );
        }
        if (!label) {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              code: "invalid_option_label",
              reason: `第 ${i + 1} 个选项缺少非空文本（label）。`,
            },
            "fatal",
          );
        }
        if (seenOptionIds.has(id)) {
          id = `${id}_${i + 1}`;
        }
        seenOptionIds.add(id);
        normalizedOptions.push({
          id,
          label,
          ...(description ? { description } : {}),
        });
      }

      const rawTimeout = args["timeout_sec"] ?? args["timeoutSec"];
      let timeoutSec = 600;
      if (rawTimeout !== undefined) {
        if (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout < 10) {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              code: "invalid_timeout_sec",
              reason: "参数 timeout_sec 必须为不小于 10 的数字。",
            },
            "fatal",
          );
        }
        timeoutSec = Math.min(86400, Math.floor(rawTimeout));
      }

      const rawAllowedSenders = args["allowed_sender_ids"] ?? args["allowedSenderIds"];
      let allowedSenderIds: string[] | undefined;
      if (rawAllowedSenders !== undefined) {
        if (!Array.isArray(rawAllowedSenders)) {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              code: "invalid_allowed_sender_ids",
              reason: "参数 allowed_sender_ids 必须为字符串数组。",
            },
            "fatal",
          );
        }
        const cleaned = rawAllowedSenders
          .map((s) => asNonEmptyString(s))
          .filter((s): s is string => Boolean(s));
        if (cleaned.length > 0) {
          allowedSenderIds = cleaned;
        }
      }

      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        if (!trigger.scopeKey || trigger.scopeKey !== scopeKey) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            code: "untrusted_member_cross_scope_denied",
            triggerTier: trigger.tier,
            scopeKey,
            reason:
              "权限不足：当前消息来自未授权的普通群成员，仅允许在当前来源聊天空间内发起互动提问卡，严禁跨群或向其他空间发送提问卡。",
          });
        }
      }

      if (!controller.askUser) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "world_ask_user_unavailable",
          scopeKey,
          reason: "当前运行时未挂载互动提问卡能力（askUser）。",
        });
      }

      try {
        const res = await controller.askUser({
          scopeKey,
          ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
          question,
          options: normalizedOptions,
          ...(allowedSenderIds ? { allowedSenderIds } : {}),
          timeoutSec,
        });
        const messageId = res.delivery.messageId ?? res.question.messageId;
        const summary = res.delivery.delivered
          ? `已向 ${scopeKey} 发送互动提问卡（${res.delivery.renderMode === "buttons" ? "原生按钮" : "编号文本"}，ID：${res.question.id}），等待用户作答。`
          : `已创建互动提问卡（ID：${res.question.id}），但未能自动送达目标空间${res.delivery.reason ? `：${res.delivery.reason}` : ""}。`;
        return yield* emitJsonResult(execCtx, {
          ok: true,
          questionId: res.question.id,
          status: res.question.status,
          renderMode: res.delivery.renderMode,
          delivered: res.delivery.delivered,
          ...(messageId ? { messageId } : {}),
          expiresAt: res.question.expiresAt,
          summary,
          ...(res.delivery.reason ? { reason: res.delivery.reason } : {}),
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 17. world_relay_session (permission: "rw"; strictly local_desktop or trusted_controller only)
  const relaySessionTool: BuiltinTool = {
    name: "world_relay_session",
    definition: {
      name: "world_relay_session",
      permission: "rw",
      description:
        "执行会话接力迁移：将来源聊天空间（例如主人私聊）当前绑定的完整 Session 无缝搬迁到目标聊天空间（例如团队工作群），自动解除旧绑定并向两端发送迁移提示；目标空间已有绑定时可传 force: true 覆盖。严格仅限本机电脑端（local_desktop）或获授权的可信主人（trusted_controller）调用，严禁未授权普通群友调用。\n" +
        "Relay/migrate a bound Session seamlessly from one scope (e.g. owner DM) to another scope (e.g. a team group), optionally overriding an existing target binding with `force: true`. Strictly restricted to local_desktop and trusted_controller.",
      parameters: {
        type: "object",
        required: ["from_scope_key", "to_scope_key"],
        properties: {
          from_scope_key: {
            type: "string",
            description: "Source scopeKey to migrate the session from / 来源聊天空间 scopeKey",
          },
          to_scope_key: {
            type: "string",
            description: "Destination scopeKey to migrate the session to / 目标聊天空间 scopeKey",
          },
          force: {
            type: "boolean",
            description:
              "Optional: replace an existing binding on to_scope_key if present (default false) / 可选：目标空间已有绑定时强制覆盖（默认 false）",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason:
            "权限不足：当前消息来自未授权的普通群成员，严禁执行会话接力迁移（world_relay_session）。该操作会跨空间切换会话绑定，仅允许本机电脑端或获授权的可信主人执行。",
        });
      }

      const fromScopeKey =
        asNonEmptyString(args["from_scope_key"]) ?? asNonEmptyString(args["fromScopeKey"]);
      const toScopeKey =
        asNonEmptyString(args["to_scope_key"]) ?? asNonEmptyString(args["toScopeKey"]);
      if (!fromScopeKey || !toScopeKey) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "missing_scope_key",
            reason: "缺少必填参数 from_scope_key 或 to_scope_key。",
          },
          "fatal",
        );
      }
      if (fromScopeKey === toScopeKey) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "same_scope_key",
            reason: "来源空间（from_scope_key）与目标空间（to_scope_key）相同，无需执行会话接力。",
          },
          "fatal",
        );
      }

      const force = typeof args["force"] === "boolean" ? args["force"] : undefined;
      const actor =
        trigger.senderLabel ||
        trigger.senderId ||
        (ctx.agentId ? `agent:${ctx.agentId}` : ctx.sessionId ? `session:${ctx.sessionId}` : "agent");

      if (!controller.relaySession) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          fromScopeKey,
          toScopeKey,
          code: "world_relay_session_unavailable",
          reason: "当前运行时未挂载会话接力能力（relaySession）。",
        });
      }

      try {
        const res = await controller.relaySession({
          fromScopeKey,
          toScopeKey,
          ...(force !== undefined ? { force } : {}),
          actor,
        });
        return yield* emitJsonResult(execCtx, {
          ...res,
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          fromScopeKey,
          toScopeKey,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 18. world_stop_turn (permission: "rw"; local_desktop/trusted_controller anywhere; untrusted_member only own DM)
  const stopTurnTool: BuiltinTool = {
    name: "world_stop_turn",
    definition: {
      name: "world_stop_turn",
      permission: "rw",
      description:
        "立即中止指定聊天空间当前正在执行的 AI 推理/工具轮次并清理多余排队，同时完整保留会话上下文方便紧接着纠偏（等价于 IM 中的 /stop）。本机电脑端与可信主人可中止任意空间；未授权普通成员严禁中止群聊或其他空间的运行中任务（仅允许在本人私聊中中止当前私聊轮次）。\n" +
        "Abort the active AI turn for a scope (clearing queued follow-ups while preserving session context, equivalent to `/stop`). Allowed anywhere for local_desktop and trusted_controller; untrusted_member is blocked from stopping group chats or other scopes (allowed only for their own private DM scope).",
      parameters: {
        type: "object",
        required: ["scope_key"],
        properties: {
          scope_key: {
            type: "string",
            description: "Target scopeKey whose active turn should be aborted / 目标空间 scopeKey",
          },
          session_id: {
            type: "string",
            description: "Optional explicit sessionId to abort / 可选指定要中止的 sessionId",
          },
          reason: {
            type: "string",
            description: "Optional human-readable abort reason / 可选中止原因说明",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const scopeKey =
        asNonEmptyString(args["scope_key"]) ?? asNonEmptyString(args["scopeKey"]);
      if (!scopeKey) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "missing_scope_key",
            reason: "缺少必填参数 scope_key。",
          },
          "fatal",
        );
      }

      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        const isSameScope = Boolean(trigger.scopeKey && trigger.scopeKey === scopeKey);
        const isDmScope =
          trigger.chatKind === "private" ||
          (trigger.chatKind === undefined && parseScopeFallback(scopeKey).chatKind === "private");
        if (!isSameScope || !isDmScope) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            code: "untrusted_member_denied",
            triggerTier: trigger.tier,
            scopeKey,
            reason: !isSameScope
              ? "权限不足：当前消息来自未授权的普通成员，严禁中止其他聊天空间正在执行的任务。仅本机电脑端或获授权的可信主人可跨空间中止任务。"
              : "权限不足：群聊中未授权的普通群成员无权中止正在执行的任务（仅可信主人、本机电脑端或本人私聊可中止当前轮次）。",
          });
        }
      }

      const sessionId =
        asNonEmptyString(args["session_id"]) ?? asNonEmptyString(args["sessionId"]);
      const reason = asNonEmptyString(args["reason"]);
      const actor =
        trigger.senderLabel ||
        trigger.senderId ||
        (ctx.agentId ? `agent:${ctx.agentId}` : ctx.sessionId ? `session:${ctx.sessionId}` : "agent");

      if (!controller.abortScopeTurn) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey,
          aborted: false,
          code: "world_stop_turn_unavailable",
          reason: "当前运行时未挂载中止轮次能力（abortScopeTurn）。",
        });
      }

      try {
        const res = await controller.abortScopeTurn(scopeKey, {
          ...(sessionId ? { sessionId } : {}),
          actor,
          ...(reason ? { reason } : {}),
        });
        return yield* emitJsonResult(execCtx, {
          ...res,
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey,
          aborted: false,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  return [
    listScopesTool,
    inspectCapabilitiesTool,
    readHistoryTool,
    explainRoutingTool,
    requestActionTool,
    sendMessageTool,
    manageBindingTool,
    callActionTool,
    guideTool,
    cursorTool,
    onboardTool,
    claimOwnerTool,
    handoverScopeTool,
    filterTool,
    workerStatusTool,
    askUserTool,
    relaySessionTool,
    stopTurnTool,
  ];
}
