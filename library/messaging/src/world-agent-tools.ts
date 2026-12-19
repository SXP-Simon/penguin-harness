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
  parseGitHubScopePath,
  type WorldApprovalRecord,
  type WorldBackMode,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldDeliveryRecord,
  type WorldDiscoveredScope,
  type WorldEmitMode,
  type WorldExplainPreset,
  type WorldExplainRequest,
  type WorldExplainResponse,
  type WorldMemberToolPolicy,
  type WorldOnMode,
  type WorldOutboxReceipt,
  type WorldPlatform,
  type WorldPlatformSetupGuide,
  type WorldRuntimeStatus,
  type WorldScopeCapabilities,
  type WorldScopeCapabilityItem,
  type WorldScopeMessagesResponse,
  type WorldSessionTriggerOrigin,
} from "./world-vocabulary.js";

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

export interface WorldAgentToolsController {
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
  }): Promise<WorldProactiveSendResult>;
  getScopeHistory?(
    scopeKey: string,
    opts?: { limit?: number; sinceMs?: number },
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
}

export interface WorldAgentToolsDeps {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  controller: WorldAgentToolsController;
}

const UNRETAINED_HISTORY_NOTICE =
  "当前空间未开启本机聊天记录，无法查看历史消息，请勿编造。";

const READ_ONLY_WORLD_ACTIONS = new Set([
  "qq.group.state",
  "qq.group.info",
  "discord.channel.info",
  "telegram.chat.info",
  "github.issue.info",
  "github.pr.files",
  "github.pr.checks",
]);

const SAFE_UNTRUSTED_WORLD_TOOLS = new Set([
  "world_list_scopes",
  "world_inspect_capabilities",
  "world_read_history",
  "world_explain_routing",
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
    if (SAFE_UNTRUSTED_WORLD_TOOLS.has(toolName)) {
      return { allow: true };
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
 * Creates the 8 controlled World Agent tools bound to the current Session's `HostToolContext`.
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
        "读取指定聊天空间（或当前会话关联空间）已授权保存的本机聊天记录（仅本地缓存，非平台全量历史）。如果该空间未开启本机聊天记录，会明确返回 retained: false，此时严禁编造历史内容。\n" +
        "Read authorized opt-in local message history for a scope (default limit 20, max 100; source=local_db, coverage=partial). When retained is false, explicitly instructs not to fabricate history.",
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

      const { target } = resolved;
      if (controller.getScopeHistory) {
        const queried = await controller.getScopeHistory(target.scopeKey, { limit });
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
          returned: queried.messages.length,
          messages: queried.messages,
        });
      }

      const queried = messagingHistory.query(target.scopeKey, { limit });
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

      try {
        const result = await controller.sendProactiveMessage({
          scopeKey: resolved.target.scopeKey,
          text,
          ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
          ...(markdown !== undefined ? { markdown } : {}),
        });
        return yield* emitJsonResult(execCtx, {
          ok: result.ok,
          scopeKey: resolved.target.scopeKey,
          chatLabel: resolved.target.chatLabel,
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

  return [
    listScopesTool,
    inspectCapabilitiesTool,
    readHistoryTool,
    explainRoutingTool,
    requestActionTool,
    sendMessageTool,
    manageBindingTool,
    callActionTool,
  ];
}
