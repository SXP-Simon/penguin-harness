/**
 * World Host Tool Guard, shared controller contracts, trust-tier helpers, and
 * scope resolution utilities for World Agent Tools.
 *
 * Strict DAG rule: this module MUST NOT import `../world-agent-tools.js` or
 * any sibling `./tool-defs-*.js` module.
 */
import { partialToolCallOutput } from "@prismshadow/penguin-core";
import type {
  AmspRecord,
  HostToolGuard,
  HostToolGuardDecision,
  HostToolGuardInput,
  ToolExecutionContext,
  ToolResult,
} from "@prismshadow/penguin-core";
import type { MessagingHistory, WorldState } from "../messaging.js";
import type { BuildScopeCapabilityMatrixInput } from "../world-capabilities.js";
import {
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
  type WorldHookFilterDirection,
  type WorldHookFilterOnError,
  type WorldHookFilterRule,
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
  type WorldScopeCapabilityItem,
  type WorldScopeMessagesResponse,
  type WorldSessionTriggerOrigin,
  type WorldStopTurnResult,
  type WorldTrustedControllerRecord,
  type WorldWorkerRunRecord,
} from "../world-vocabulary.js";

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
  inboundFilter?: string | null;
  outboundFilter?: string | null;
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
  listPersistedFilters?(filter?: {
    direction?: WorldHookFilterDirection;
    scopeKey?: string;
    bindingName?: string;
  }): WorldHookFilterRule[] | Promise<WorldHookFilterRule[]>;
  listPersistedInboundFilters?(): WorldInboundFilterRule[] | Promise<WorldInboundFilterRule[]>;
  upsertPersistedFilter?(input: {
    name: string;
    scopeKey: string;
    direction?: WorldHookFilterDirection;
    bindingName?: string;
    kind: WorldInboundFilterKind;
    config?: Record<string, unknown>;
    onError?: WorldHookFilterOnError;
    enabled?: boolean;
  }): WorldHookFilterRule | Promise<WorldHookFilterRule>;
  upsertPersistedInboundFilter?(input: {
    name: string;
    scopeKey: string;
    direction?: WorldHookFilterDirection;
    bindingName?: string;
    kind: WorldInboundFilterKind;
    config?: Record<string, unknown>;
    onError?: WorldHookFilterOnError;
    enabled?: boolean;
  }): WorldInboundFilterRule | Promise<WorldInboundFilterRule>;
  deletePersistedFilter?(name: string): boolean | Promise<boolean>;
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

export const UNRETAINED_HISTORY_NOTICE =
  "当前空间未开启本机聊天记录，无法查看历史消息，请勿编造。";

export const ONBOARD_SECURITY_NOTICE =
  "安全红线：严禁在聊天框、大模型上下文或第三方 IM 中粘贴或发送任何明文 AppSecret、BotToken、Token 或 PEM 私钥！请仅通过 Penguin 桌面安全输入卡、一次性本机提交链接或本机终端 `penguin world --server <url> auth set <platform> ...` 完成凭据录入。";

export const READ_ONLY_WORLD_ACTIONS = new Set([
  "qq.group.state",
  "qq.group.info",
  "discord.channel.info",
  "telegram.chat.info",
  "github.issue.info",
  "github.pr.files",
  "github.pr.checks",
]);

export const SAFE_READONLY_WORLD_TOOLS = new Set([
  "world_list_scopes",
  "world_inspect_capabilities",
  "world_read_history",
  "world_explain_routing",
  "world_guide",
  "world_worker_status",
]);

export const READ_ONLY_WORLD_TOOLS = SAFE_READONLY_WORLD_TOOLS;

export const ALWAYS_DANGEROUS_UNTRUSTED_TOOLS = new Set([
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

export function resolveTriggerOrigin(
  controller: WorldAgentToolsController,
  sessionId?: string,
): WorldSessionTriggerOrigin {
  return (
    controller.getActiveTriggerOrigin?.(sessionId) ?? {
      tier: "local_desktop",
      startedAtMs: 0,
    }
  );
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
    if (SAFE_READONLY_WORLD_TOOLS.has(toolName)) {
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
        reason: `安全边界拦截：当前消息来自未授权的普通群成员，无权配置或删除入站/出站过滤脚本（world_filter:${action || "unknown"}）。仅允许只读查询（list），修改或挂载本地命令过滤器需由可信主人或电脑端操作。`,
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

export const PLATFORM_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub",
};

export const VALID_EXPLAIN_PRESETS = new Set<WorldExplainPreset>([
  "plain_group",
  "mention_group",
  "rich_parts",
  "channel_button",
  "topic_button",
  "board_event",
]);

export function isWorldPlatform(value: unknown): value is WorldPlatform {
  return (
    value === "qq" ||
    value === "feishu" ||
    value === "telegram" ||
    value === "discord" ||
    value === "wechat" ||
    value === "github"
  );
}

export function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function extractErrorInfo(err: unknown): { code: string; reason: string } {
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

export function parseScopeFallback(scopeKey: string): {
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
    if (
      parts[2] === "group" &&
      parts[3] &&
      parts[4] &&
      (parts[5] === "thread" || parts[5] === "topic") &&
      parts[6]
    ) {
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

export interface ResolvedScopeTarget {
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

export type ScopeResolution =
  | { ok: true; target: ResolvedScopeTarget }
  | {
      ok: false;
      code: string;
      reason: string;
      availableScopes: Array<{ scopeKey: string; chatLabel: string; platform: WorldPlatform }>;
    };

export function buildAvailableScopesList(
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

export function materializeTarget(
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

export function matchLabel(
  chatLabel: string,
  topicLabel: string | undefined,
  needle: string,
  exact: boolean,
): boolean {
  const base = chatLabel.trim().toLowerCase();
  const combined = topicLabel ? `${base} / ${topicLabel.trim().toLowerCase()}` : base;
  if (exact) {
    return base === needle || combined === needle || topicLabel?.trim().toLowerCase() === needle;
  }
  return base.includes(needle) || combined.includes(needle);
}

export function resolveScopeTarget(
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

export function* emitJsonResult(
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
