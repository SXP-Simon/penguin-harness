/**
 * Read-only & query World Agent Tools:
 * - world_list_scopes
 * - world_inspect_capabilities
 * - world_read_history
 * - world_explain_routing
 * - world_guide
 * - world_cursor (get/list read-only; set/rm gated by trust tier)
 * - world_worker_status
 *
 * Strict DAG rule: MUST NOT import `../world-agent-tools.js` or `./tool-defs-write.js`.
 */
import type { BuiltinTool, HostToolContext } from "@prismshadow/penguin-core";
import { computeScopeIsolation } from "../world-capabilities.js";
import { getWorldGuideRecipes } from "../world-recipes.js";
import type {
  WorldBindingRecord,
  WorldExplainPreset,
  WorldExplainRequest,
  WorldPlatform,
  WorldScopeCapabilities,
  WorldWorkerRunStatus,
} from "../world-vocabulary.js";
import {
  asNonEmptyString,
  emitJsonResult,
  extractErrorInfo,
  isWorldPlatform,
  PLATFORM_LABELS,
  resolveScopeTarget,
  resolveTriggerOrigin,
  UNRETAINED_HISTORY_NOTICE,
  VALID_EXPLAIN_PRESETS,
  type WorldAgentToolsDeps,
} from "./tool-guard.js";

export interface ReadWorldAgentTools {
  listScopesTool: BuiltinTool;
  inspectCapabilitiesTool: BuiltinTool;
  readHistoryTool: BuiltinTool;
  explainRoutingTool: BuiltinTool;
  guideTool: BuiltinTool;
  cursorTool: BuiltinTool;
  workerStatusTool: BuiltinTool;
}

export function createReadWorldAgentTools(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): ReadWorldAgentTools {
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
            ...(b.inboundFilter ? { inboundFilter: b.inboundFilter } : {}),
            ...(b.outboundFilter ? { outboundFilter: b.outboundFilter } : {}),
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
            ...(binding.inboundFilter ? { inboundFilter: binding.inboundFilter } : {}),
            ...(binding.outboundFilter ? { outboundFilter: binding.outboundFilter } : {}),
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
              ...(binding.inboundFilter ? { inboundFilter: binding.inboundFilter } : {}),
              ...(binding.outboundFilter ? { outboundFilter: binding.outboundFilter } : {}),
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
        "【① 主动接收 / Active Pull（与 Binding 解耦）】按需读取任意指定聊天空间（不要求该空间已建立 Session 绑定，且不受被动入站过滤脚本影响）的平台远端历史或已授权本机记录，支持按单调 seq 增量拉取（sinceSeq / beforeSeq）并返回最新序号 latestSeq。如果该空间未开启本机聊天记录且无远端接口，会明确返回 retained: false，此时严禁编造历史内容。\n" +
        "Active Pull (decoupled from Session Binding and unaffected by passive inbound filters): read authorized local or remote message history for any target scope (default limit 20, max 100) with monotonic sequence cursor pagination (sinceSeq / beforeSeq) and latestSeq.",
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
            description:
              "Optional exclusive lower-bound local message sequence ID (returns messages with id > sinceSeq in ascending order) / 增量起始游标 seq（返回 id > sinceSeq 的消息）",
          },
          beforeSeq: {
            type: "integer",
            minimum: 1,
            description:
              "Optional exclusive upper-bound local message sequence ID (returns messages with id < beforeSeq) / 向上翻页截止游标 seq（返回 id < beforeSeq 的消息）",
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

  // 9. world_guide (permission: "r", read-only, safe for all tiers including untrusted_member)
  const guideTool: BuiltinTool = {
    name: "world_guide",
    definition: {
      name: "world_guide",
      permission: "r",
      description:
        "【Day 0 接入与四象限/双端脚本协作首选指南】当用户问「我想接一个 QQ/微信/Telegram/Discord/飞书/GitHub 机器人」「怎么把你接到手机上聊天」「怎么配置多群协同或 Router-Worker」「多人并发聊天会不会串群或越权」「怎么配置 30% 概率群触发或出站自动脱敏/草稿拦截脚本」时，请第一时间调用本工具（并配合 world_onboard）查阅官方标准配方，切勿凭空猜测步骤！覆盖主题：Day 0 零 WebUI 接入与首消息认主（onboarding）、4 类高频多群协同与多人并发安全（multi_group）、双端脚本 Hook（入站 30% 概率/合批/VIP + 出站脱敏/草稿拦截，group_timing）、DSH Super-Agent / Magpie 范式 Router-Worker 并发研发与上限护栏（router_worker）、四象限原子 CLI（cli_atoms）。只读安全，支持中英文模糊主题查询（如「多群」「出站脚本」「30%」「脱敏」「四象限」「认主」「沉默」「router」）。\n" +
        "FIRST-CALL Day 0 & World v2 4-quadrant collaboration guide: whenever the user asks how to connect a bot, configure multi-group workflows, inbound/outbound hook scripts (30% probability sampling, outbound redaction/fail-closed draft blocking), concurrency/FIFO queues, or Router-Worker automation, ALWAYS call this tool first instead of guessing. Strictly read-only and safe for all tiers.",
      parameters: {
        type: "object",
        properties: {
          topic: {
            type: "string",
            description:
              "Optional topic ID or keyword (e.g. 'onboarding', 'multi_group', 'group_timing', 'router_worker', 'cli_atoms', or keywords like '出站脚本', '30%', '脱敏', '四象限', '多群', '认主', '沉默', 'router') / 可选主题或中英文关键词",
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
        "读取或维护消费端在某个聊天空间上的持久化消息进度游标（cursorSeq），用于按单调 seq 增量拉取消息（配合 world_read_history 的 sinceSeq，属于 ① 主动接收通道，与 Binding 解耦）。get/list 为只读查询；set/rm 仅允许电脑端或可信主人执行，严禁未授权群友修改游标。\n" +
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
      if (
        typeof rawSeq !== "number" ||
        !Number.isFinite(rawSeq) ||
        rawSeq < 0 ||
        !Number.isInteger(rawSeq)
      ) {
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
            description:
              'Lookup mode: "list" or "get" (defaults to "get" when sessionId is given, else "list") / 查询模式',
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
              reason:
                '参数 status 必须为 "running"、"completed"、"failed" 或 "awaiting_human"。',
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

  return {
    listScopesTool,
    inspectCapabilitiesTool,
    readHistoryTool,
    explainRoutingTool,
    guideTool,
    cursorTool,
    workerStatusTool,
  };
}
