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
  ToolExecutionContext,
  ToolResult,
} from "@prismshadow/penguin-core";
import type { MessagingHistory, WorldState } from "./messaging.js";
import {
  computeScopeIsolation,
  type BuildScopeCapabilityMatrixInput,
} from "./world-capabilities.js";
import type {
  WorldApprovalRecord,
  WorldBindingRecord,
  WorldChatKind,
  WorldDeliveryRecord,
  WorldDiscoveredScope,
  WorldExplainPreset,
  WorldExplainRequest,
  WorldExplainResponse,
  WorldOutboxReceipt,
  WorldPlatform,
  WorldPlatformSetupGuide,
  WorldRuntimeStatus,
  WorldScopeCapabilities,
  WorldScopeCapabilityItem,
} from "./world-vocabulary.js";

export interface WorldProactiveSendResult {
  ok: boolean;
  code?: string;
  reason: string;
  receipt?: WorldOutboxReceipt;
  delivery?: WorldDeliveryRecord;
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
  sendProactiveMessage(args: {
    scopeKey: string;
    text: string;
    sessionId?: string;
    markdown?: boolean;
  }): Promise<WorldProactiveSendResult>;
}

export interface WorldAgentToolsDeps {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  controller: WorldAgentToolsController;
}

const UNRETAINED_HISTORY_NOTICE =
  "当前空间未开启本机聊天记录，无法查看历史消息，请勿编造。";

const PLATFORM_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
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
    value === "wechat"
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
 * Creates the 6 controlled World Agent tools bound to the current Session's `HostToolContext`.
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
            enum: ["qq", "feishu", "telegram", "discord", "wechat"],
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

      const capabilityMatrix = controller.buildScopeCapabilityMatrix({
        platform: target.platform,
        chatKind: target.chatKind,
        ...(target.topicLabel ? { topicLabel: target.topicLabel } : {}),
        capabilities,
        ...(binding ? { binding } : {}),
      });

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
            }
          : null,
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
            enum: ["qq", "feishu", "telegram", "discord", "wechat", "board"],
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
        "为敏感 World 操作（单群重开对话 group_reopen、跨群共享上下文 cross_group_share、外部文件发送 file_send）发起一条真实的本机审批请求（viewVersion: 1）。绝不绕过审批，返回审批 ID 并提示用户在 Penguin「本机审批」中确认。\n" +
        "Submit a sensitive World action (group_reopen, cross_group_share, or file_send) into Penguin's local approval state machine (viewVersion: 1). Never bypasses approval; returns approval ID and instructs the user to confirm in local approvals.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["group_reopen", "cross_group_share", "file_send"],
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
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const action = asNonEmptyString(args["action"]);
      if (
        action !== "group_reopen" &&
        action !== "cross_group_share" &&
        action !== "file_send"
      ) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_action",
            reason:
              '参数 action 必须为 "group_reopen"、"cross_group_share" 或 "file_send" 之一。',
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
        "向已关联的外部群聊/私聊主动发送一条消息（受规则 back=send 及 sendChecked 目标指纹核验保护）。若该空间未开启主动发送，将返回结构化拒绝原因而不会静默发送。\n" +
        "Send a proactive message to a bound World chat scope via controller.sendProactiveMessage (gated by back === 'send' and sendChecked). Returns structured refusal without sending if disabled or blocked.",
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

  return [
    listScopesTool,
    inspectCapabilitiesTool,
    readHistoryTool,
    explainRoutingTool,
    requestActionTool,
    sendMessageTool,
  ];
}
