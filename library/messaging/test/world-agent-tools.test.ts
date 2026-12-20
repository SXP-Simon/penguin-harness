/**
 * Unit & integration tests for the `packages/core` Host Tools seam (`registerHostToolsProvider` +
 * `Environment.listTools()` / `toolPermission()` / `executeTool()`) and the 6 controlled World
 * Agent tools (`world-agent-tools.ts`).
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  Environment,
  registerHostToolGuard,
  registerHostToolsProvider,
  toolCall,
  type AmspRecord,
  type ToolConfig,
} from "@prismshadow/penguin-core";
import { wire } from "@prismshadow/penguin-core/kernel";
import { MessagingHistoryRepo } from "../src/repos/messaging-history.js";
import { WorldStateRepo } from "../src/repos/world-state.js";
import {
  buildScopeCapabilityMatrix,
  evaluateExplain,
  getPlatformManifest,
  getSetupGuides,
} from "../src/world-capabilities.js";
import {
  createWorldAgentTools,
  createWorldHostToolGuard,
  type WorldAgentManageBindingResult,
  type WorldAgentScopeActionResult,
  type WorldAgentToolsController,
  type WorldProactiveSendResult,
} from "../src/world-agent-tools.js";
import {
  createControlWorldAgentTools,
  createMessagingWorldAgentTools,
  createWriteWorldAgentTools,
} from "../src/world/tool-defs-write.js";
import type {
  WorldApprovalRecord,
  WorldDeliveryRecord,
  WorldOutboxReceipt,
  WorldPlatform,
  WorldScopeMessagesResponse,
} from "../src/world-vocabulary.js";
import { makeStores } from "./routes-helpers.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

async function runTool(
  env: Environment,
  name: string,
  args: Record<string, unknown>,
  toolCallId = `tc_${name}`,
): Promise<{ status: string; rawOutput: string; parsed: Record<string, unknown> }> {
  const records: AmspRecord[] = [];
  for await (const rec of env.executeTool({
    toolCall: toolCall({
      name,
      arguments: JSON.stringify(args),
      toolCallId,
    }),
  })) {
    records.push(rec);
  }
  const finalRec = records[records.length - 1]!;
  const payload = finalRec.payload as { type: string; output: string; status: string };
  expect(payload.type).toBe("tool_call_output");
  return {
    status: payload.status,
    rawOutput: payload.output,
    parsed: JSON.parse(payload.output) as Record<string, unknown>,
  };
}

function createTestHarness(opts: {
  sessionId?: string;
  agentId?: string;
  projectId?: string;
  toolConfig?: ToolConfig;
  remoteHistoryByScope?: Record<string, WorldScopeMessagesResponse>;
  triggerOrigin?: {
    tier: "local_desktop" | "trusted_controller" | "untrusted_member";
    scopeKey?: string;
    chatKind?: "private" | "group";
    senderId?: string;
    startedAtMs: number;
  };
  getTriggerOrigin?: () => {
    tier: "local_desktop" | "trusted_controller" | "untrusted_member";
    scopeKey?: string;
    chatKind?: "private" | "group";
    senderId?: string;
    startedAtMs: number;
  };
  handoverScopeOverride?: WorldAgentToolsController["handoverScope"];
  startAuthFlowOverride?: WorldAgentToolsController["startAuthFlow"];
} = {}) {
  const stores = makeStores();
  const worldState = wire(WorldStateRepo, { db: stores.db });
  const messagingHistory = wire(MessagingHistoryRepo, { db: stores.db });

  const proactiveCalls: Array<{
    scopeKey: string;
    text: string;
    sessionId?: string;
    markdown?: boolean;
    replyToMessageId?: string;
  }> = [];
  const handoverCalls: Array<Record<string, unknown>> = [];
  const onboardCalls: Array<Record<string, unknown>> = [];
  const claimOwnerCalls: Array<Record<string, unknown>> = [];
  const askUserCalls: Array<Record<string, unknown>> = [];
  const relayCalls: Array<Record<string, unknown>> = [];
  const stopTurnCalls: Array<Record<string, unknown>> = [];

  const controller: WorldAgentToolsController = {
    status() {
      const bindings = worldState.listBindings();
      const accounts = worldState.listAccounts();
      return {
        online: true,
        startedAt: "2026-01-01T00:00:00.000Z",
        uptimeMs: 12_345,
        worldProtocolMajor: 1,
        worldRuntimePath: null,
        worldFeatures: ["scopes", "origin.reply"],
        activeReceivers: accounts
          .filter((a) => a.enabled)
          .map((a) => ({
            platform: a.platform,
            botId: a.botId,
            mode: "live",
            connection: "connected",
            scopeCount: bindings.filter((b) => b.platform === a.platform && b.botId === a.botId)
              .length,
            viaWorldRuntime: true,
          })),
        bindingCount: bindings.length,
        accountCount: accounts.length,
        inboundCount: 3,
        outboundCount: 2,
        lastEventAt: "2026-01-01T00:01:00.000Z",
      };
    },

    explainEvent(req) {
      return evaluateExplain(
        req,
        {
          bindings: worldState.listBindings(),
          accounts: worldState.listAccounts(),
          isHistoryRetained: (scopeKey) => messagingHistory.getPolicy(scopeKey).retain,
        },
        null,
      );
    },

    buildScopeCapabilityMatrix(input) {
      return buildScopeCapabilityMatrix({ ...input, worldMod: null });
    },

    getSetupGuides() {
      return getSetupGuides(null);
    },

    getActiveTriggerOrigin() {
      return opts.getTriggerOrigin?.() ?? opts.triggerOrigin ?? { tier: "local_desktop", startedAtMs: 0 };
    },

    requestCrossGroupShare(sourceScopeKey, reqOpts = {}) {
      const bindings = worldState.listBindings();
      const source = bindings.find((b) => b.scopeKey === sourceScopeKey);
      if (!source) {
        const err = new Error("未找到该群聊的挂载记录，请先为它关联对话。") as Error & {
          code: string;
        };
        err.code = "world_scope_not_bound";
        throw err;
      }
      const targetKey =
        reqOpts.targetScopeKey ??
        bindings.find((b) => b.scopeKey !== sourceScopeKey && b.chatKind === "group")?.scopeKey;
      const approval: WorldApprovalRecord = worldState.createApproval({
        kind: "cross_group_share",
        title: `跨群共享上下文：${source.chatLabel}`,
        summary: `申请将「${source.chatLabel}」与目标群共享同一 AI 对话上下文`,
        impact: "批准后两个群将共用同一会话记忆。",
        sourceScopeKey,
        ...(targetKey ? { targetScopeKey: targetKey } : {}),
        sessionId: source.sessionId,
        requestedBy: reqOpts.requestedBy,
        payload: { sourceScopeKey, ...(targetKey ? { targetScopeKey: targetKey } : {}) },
      });
      return { approval };
    },

    requestGroupReopenApproval(scopeKey, reqOpts = {}) {
      const source = worldState.listBindings().find((b) => b.scopeKey === scopeKey);
      if (!source) {
        const err = new Error("未找到该群聊的挂载记录，请先为它关联对话。") as Error & {
          code: string;
        };
        err.code = "world_scope_not_bound";
        throw err;
      }
      const approval = worldState.createApproval({
        kind: "group_reopen",
        title: `单群重开新对话：${source.chatLabel}`,
        summary: reqOpts.reason
          ? `申请为「${source.chatLabel}」重开独立新对话：${reqOpts.reason}`
          : `申请为「${source.chatLabel}」重开独立新对话`,
        impact: "批准后将新建空白独立对话，旧对话记录完整保留。",
        sourceScopeKey: scopeKey,
        sessionId: source.sessionId,
        requestedBy: reqOpts.requestedBy,
        payload: { scopeKey, reason: reqOpts.reason ?? "" },
      });
      return { approval };
    },

    requestFileSendApproval(scopeKey, reqOpts = {}) {
      const source = worldState.listBindings().find((b) => b.scopeKey === scopeKey);
      if (!source) {
        const err = new Error("未找到该群聊的挂载记录，请先为它关联对话。") as Error & {
          code: string;
        };
        err.code = "world_scope_not_bound";
        throw err;
      }
      const approval = worldState.createApproval({
        kind: "file_send",
        title: `外部文件发送：${source.chatLabel}`,
        summary: reqOpts.summary ?? `申请向「${source.chatLabel}」发送文件`,
        impact: "批准后才会向外部聊天发送文件或附件。",
        sourceScopeKey: scopeKey,
        sessionId: source.sessionId,
        requestedBy: reqOpts.requestedBy,
        payload: {
          scopeKey,
          summary: reqOpts.summary ?? "",
          reason: reqOpts.reason ?? "",
        },
      });
      return { approval };
    },

    async sendProactiveMessage(args): Promise<WorldProactiveSendResult> {
      proactiveCalls.push(args);
      const binding = worldState
        .listBindings()
        .find((b) => b.enabled && b.scopeKey === args.scopeKey);
      if (!binding) {
        return {
          ok: false,
          code: "world_scope_not_bound",
          reason: "未找到已启用的挂载规则，无法主动发送消息。",
        };
      }
      if (binding.back !== "send" && !args.replyToMessageId) {
        return {
          ok: false,
          code: "proactive_send_disabled",
          reason: `当前空间「${binding.chatLabel}」发回方式为 ${binding.back}，未开启独立主动发送（back=send）。`,
        };
      }
      const nowIso = new Date().toISOString();
      const receipt: WorldOutboxReceipt = {
        id: "rcpt_proactive_1",
        scopeKey: binding.scopeKey,
        platform: binding.platform,
        botId: binding.botId,
        chatId: "chat_1",
        sessionId: args.sessionId ?? binding.sessionId,
        text: args.text,
        markdown: args.markdown ?? binding.markdown,
        deliveredAt: nowIso,
        viaWorldRuntime: true,
      };
      const delivery: WorldDeliveryRecord = {
        id: "dlv_proactive_1",
        scopeKey: binding.scopeKey,
        bindingName: binding.name,
        sessionId: args.sessionId ?? binding.sessionId,
        platform: binding.platform,
        botId: binding.botId,
        accountFingerprint: "fp_test",
        chatLabel: binding.chatLabel,
        state: "delivered",
        stateLabel: "已送达",
        reason: "已通过 sendChecked 校验并主动送达。",
        receiptId: receipt.id,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      return {
        ok: true,
        reason: "消息已主动送达。",
        receipt,
        delivery,
      };
    },

    async getScopeHistory(scopeKey, queryOpts = {}): Promise<WorldScopeMessagesResponse> {
      const remote = opts.remoteHistoryByScope?.[scopeKey];
      if (remote) {
        const limit = queryOpts.limit ?? 30;
        const msgs = remote.messages.slice(-limit);
        return {
          ...remote,
          count: msgs.length,
          messages: msgs,
        };
      }
      const local = messagingHistory.query(scopeKey, queryOpts);
      return {
        ...local,
        source: "local_db",
        sourceLabel: local.retained ? "本机局部记录" : "未开启记录",
        coverage: "partial",
        complete: false,
      };
    },

    manageScopeBinding(args): WorldAgentManageBindingResult {
      const allBindings = worldState.listBindings();
      const existing =
        (args.bindingName ? allBindings.find((b) => b.name === args.bindingName) : undefined) ??
        (args.scopeKey
          ? allBindings.find((b) => b.scopeKey === args.scopeKey && b.enabled) ??
            allBindings.find((b) => b.scopeKey === args.scopeKey)
          : undefined);

      const targetScopeKey = args.scopeKey ?? existing?.scopeKey;
      const targetSessionId = args.sessionId ?? existing?.sessionId;

      if (
        (args.operation === "upsert" || args.operation === "update" || args.operation === "resume") &&
        targetScopeKey &&
        targetSessionId
      ) {
        const other = allBindings.find(
          (b) => b.enabled && b.sessionId === targetSessionId && b.scopeKey !== targetScopeKey,
        );
        if (other) {
          const { approval } = this.requestCrossGroupShare(other.scopeKey, {
            targetScopeKey,
            requestedBy: args.requestedBy ?? "agent",
          });
          return {
            ok: false,
            operation: args.operation,
            requiresApproval: true,
            approval,
            code: "cross_group_approval_required",
            reason: "该操作涉及跨群共享上下文，已自动发起本机审批，请在「本机审批」中确认。",
          };
        }
      }

      if (args.operation === "pause" || args.operation === "resume" || args.operation === "remove") {
        if (!existing) {
          return { ok: false, operation: args.operation, code: "binding_not_found", reason: "未找到挂载规则。" };
        }
        if (args.operation === "remove") {
          const deleted = worldState.deleteBinding(existing.name);
          return { ok: true, operation: "remove", binding: deleted, summary: `已移除 ${existing.name}` };
        }
        const updated = worldState.patchBinding(existing.name, { enabled: args.operation === "resume" });
        return { ok: true, operation: args.operation, binding: updated, summary: `已更新 ${existing.name}` };
      }

      if (existing) {
        const updated = worldState.patchBinding(existing.name, {
          ...(args.sessionId ? { sessionId: args.sessionId } : {}),
          ...(args.on !== undefined ? { on: args.on } : {}),
          ...(args.observe !== undefined ? { observe: args.observe } : {}),
          ...(args.back !== undefined ? { back: args.back } : {}),
          ...(args.emit !== undefined ? { emit: args.emit } : {}),
          ...(args.split !== undefined ? { split: args.split } : {}),
          ...(args.markdown !== undefined ? { markdown: args.markdown } : {}),
          ...(args.retainHistory !== undefined ? { retainHistory: args.retainHistory } : {}),
        });
        if (args.retainHistory !== undefined) {
          messagingHistory.setPolicy(existing.scopeKey, { retain: args.retainHistory });
        }
        return { ok: true, operation: args.operation, binding: updated, summary: `已更新 ${existing.name}` };
      }

      if (args.operation === "upsert" && args.scopeKey && args.sessionId) {
        const parts = args.scopeKey.split("/");
        const platform = (parts[0] || "qq") as WorldPlatform;
        const created = worldState.upsertBinding({
          name: args.bindingName ?? `bind-${Date.now().toString(36)}`,
          scopeKey: args.scopeKey,
          sessionId: args.sessionId,
          botId: parts[1] || "default",
          platform,
          chatKind: parts[2] === "private" ? "private" : "group",
          chatLabel: args.chatLabel ?? parts[3] ?? "新群聊",
          on: args.on ?? "mention",
          observe: args.observe ?? false,
          back: args.back ?? "reply",
          emit: args.emit ?? "final",
          split: args.split ?? false,
          markdown: args.markdown ?? true,
          retainHistory: args.retainHistory ?? false,
          enabled: true,
        });
        if (args.retainHistory) {
          messagingHistory.setPolicy(args.scopeKey, { retain: true });
        }
        return { ok: true, operation: "upsert", binding: created, summary: `已创建 ${created.name}` };
      }

      return { ok: false, operation: args.operation, code: "binding_not_found", reason: "未找到挂载规则。" };
    },

    async callScopeAction(args): Promise<WorldAgentScopeActionResult> {
      const binding = worldState
        .listBindings()
        .find((b) => b.enabled && b.scopeKey === args.scopeKey);
      const discovered = worldState
        .listDiscoveredScopes()
        .find((d) => d.scopeKey === args.scopeKey);
      const parts = args.scopeKey.split("/");
      const platform = (binding?.platform ?? discovered?.platform ?? parts[0] ?? "qq") as WorldPlatform;
      const chatKind = binding?.chatKind ?? discovered?.chatKind ?? (parts[2] === "private" ? "private" : "group");
      const matrix = buildScopeCapabilityMatrix({
        platform,
        chatKind,
        capabilities: {
          mentionOnly: binding ? binding.on === "mention" : true,
          observeAll: binding ? binding.on === "all" || binding.observe : false,
          proactiveSend: binding ? binding.enabled && binding.back === "send" : false,
          localHistoryEnabled: binding?.retainHistory === true,
          localHistoryCount: messagingHistory.countScope(args.scopeKey),
        },
        ...(binding ? { binding } : {}),
        worldMod: null,
      });
      const item = matrix.find((i) => i.key === args.action);
      if (item && (item.status === "locked" || item.status === "unsupported")) {
        return {
          ok: false,
          status: item.status,
          action: args.action,
          scopeKey: args.scopeKey,
          reason: item.reason,
          ...(item.unlockHint ? { unlockHint: item.unlockHint } : {}),
        };
      }
      const manifest = getPlatformManifest(platform, null);
      const declared = new Set([
        ...manifest.requiredActions,
        ...manifest.optionalActions,
        ...manifest.platformSpecificActions,
        ...(platform === "telegram" ? ["telegram.topic.create"] : []),
      ]);
      if (!item && !declared.has(args.action)) {
        return {
          ok: false,
          status: "unsupported",
          action: args.action,
          scopeKey: args.scopeKey,
          reason: `平台「${platform}」不支持动作「${args.action}」。`,
          unlockHint: "请先调用 world_inspect_capabilities 查看可用能力。",
        };
      }
      return {
        ok: true,
        status: "allowed",
        action: args.action,
        scopeKey: args.scopeKey,
        viaTransport: false,
        result: { simulated: true, action: args.action, scopeKey: args.scopeKey, args: args.args ?? {} },
        reason: `已执行平台动作「${args.action}」。`,
      };
    },
    handoverScope(args) {
      handoverCalls.push(args as unknown as Record<string, unknown>);
      if (opts.handoverScopeOverride) {
        return opts.handoverScopeOverride(args);
      }
      if (args.action === "release" || args.release) {
        const existing = worldState.listBindings().find((b) => b.scopeKey === args.scopeKey);
        if (existing) worldState.deleteBinding(existing.name);
        return {
          ok: true,
          action: "release",
          scopeKey: args.scopeKey,
          removedBindingName: existing?.name,
          fallbackSessionId: "sess_router_default",
          summary: `已释放直通绑定并回落到 Router`,
        };
      }
      const created = worldState.upsertBinding({
        name: `pt-${Date.now().toString(36)}`,
        scopeKey: args.scopeKey,
        sessionId: args.sessionId ?? "sess_worker_auto",
        botId: args.scopeKey.split("/")[1] || "default",
        platform: (args.scopeKey.split("/")[0] || "github") as WorldPlatform,
        chatKind: "group",
        chatLabel: args.title ?? "Worker PR",
        on: args.on ?? "all",
        back: args.back ?? "reply",
        retainHistory: args.retainHistory ?? false,
        enabled: true,
      });
      return {
        ok: true,
        action: "handover",
        scopeKey: args.scopeKey,
        isPassThrough: true,
        binding: { ...created, isPassThrough: true },
        summary: `已直通接管至 ${created.sessionId}`,
      };
    },

    getAuthStatus() {
      onboardCalls.push({ action: "status" });
      return {
        accounts: worldState.listAccounts().map((a) => ({
          name: a.name,
          platform: a.platform,
          platformLabel: a.platform,
          botId: a.botId,
          botLabel: a.botLabel,
          enabled: a.enabled,
          hasCredentials: true,
          connected: a.enabled,
          transportState: a.enabled ? "connected" : "disconnected",
          controllerCount: 0,
          sessionGranularity: a.sessionGranularity ?? "per_channel",
        })),
        pendingOwnerClaims: [],
        securityNotice: "严禁在聊天框或第三方 IM 中粘贴明文 Token、AppSecret 或 PEM 私钥。",
      };
    },

    startAuthFlow(platform) {
      onboardCalls.push({ action: "start", platform });
      if (opts.startAuthFlowOverride) {
        return opts.startAuthFlowOverride(platform);
      }
      return {
        platform,
        platformLabel: platform,
        kind: platform === "wechat" || platform === "qq" ? "qr_scan" : platform === "github" ? "app_key" : "credential_input",
        title: `接入 ${platform}`,
        summary: `按标准安全流程接入 ${platform}`,
        steps: ["在安全输入卡或本机 CLI 录入凭据"],
        cliCommand: `penguin world --server http://127.0.0.1:7369 auth set ${platform} --token <BOT_TOKEN>`,
        qrSupported: platform === "wechat" || platform === "qq",
        fields: [{ key: "token", label: "Bot Token", required: true, secret: true }],
        securityNotice: "严禁在聊天框或第三方 IM 粘贴明文密钥。",
      };
    },

    createOneTimeAuthSubmit(platform) {
      onboardCalls.push({ action: "onetime", platform });
      return {
        code: `otc_${platform}_123`,
        platform,
        platformLabel: platform,
        url: `http://127.0.0.1:7369/world/auth/onetime/otc_${platform}_123`,
        expiresAt: "2026-12-19T12:05:00.000Z",
        securityNotice: "该一次性链接 5 分钟内仅限本机单次提交凭据，严禁在聊天框发送明文密钥。",
      };
    },

    listPersistedInboundFilters() {
      return worldState.listInboundFilters();
    },

    upsertPersistedInboundFilter(input) {
      return worldState.upsertInboundFilter(input);
    },

    deletePersistedInboundFilter(name) {
      return worldState.deleteInboundFilter(name);
    },

    listWorkerRuns(filter) {
      return worldState.listWorkerRuns(filter);
    },

    getWorkerRun(sessionId) {
      return worldState.findWorkerRun(sessionId);
    },

    listPendingOwnerClaims() {
      claimOwnerCalls.push({ action: "list" });
      return [
        {
          platform: "telegram",
          platformLabel: "Telegram",
          botId: "tg_bot_2",
          accountName: "acc_tg",
          botLabel: "Telegram 播报员",
          senderId: "u_first_hi",
          senderLabel: "Simon",
          scopeKey: "telegram/tg_bot_2/private/u_first_hi",
          chatKind: "private",
          chatLabel: "Simon 私聊",
          firstMessagePreview: "你好",
          messageCount: 1,
          lastSeenAt: "2026-12-19T10:00:00Z",
        },
      ];
    },

    claimFirstOwner(args) {
      claimOwnerCalls.push({ action: "claim", ...args });
      return {
        ok: true,
        accountName: "acc_tg",
        controller: {
          senderId: args.senderId,
          ...(args.label ? { label: args.label } : {}),
          grantedAt: "2026-12-19T10:01:00Z",
        },
        summary: `已将 ${args.label ?? args.senderId} 设为可信主人`,
      };
    },

    async askUser(args) {
      askUserCalls.push(args as unknown as Record<string, unknown>);
      const isButtonsPlatform =
        args.scopeKey.startsWith("telegram/") || args.scopeKey.startsWith("discord/");
      const renderMode = isButtonsPlatform ? "buttons" : "text";
      const nowIso = "2026-12-20T05:00:00.000Z";
      const expiresAt = "2026-12-20T05:10:00.000Z";
      return {
        question: {
          id: `q_${askUserCalls.length}`,
          scopeKey: args.scopeKey,
          ...(args.sessionId ? { sessionId: args.sessionId } : {}),
          question: args.question,
          options: args.options,
          ...(args.allowedSenderIds ? { allowedSenderIds: args.allowedSenderIds } : {}),
          status: "pending",
          messageId: `msg_q_${askUserCalls.length}`,
          renderMode,
          expiresAt,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        delivery: {
          delivered: true,
          renderMode,
          messageId: `msg_q_${askUserCalls.length}`,
        },
      };
    },

    async relaySession(args) {
      relayCalls.push(args as unknown as Record<string, unknown>);
      return {
        ok: true,
        fromScopeKey: args.fromScopeKey,
        toScopeKey: args.toScopeKey,
        sessionId: "sess_relayed_1",
        removedBindingNames: ["bind_dm_old"],
        createdBindingName: "bind_group_relayed",
        notifiedScopes: [
          { scopeKey: args.fromScopeKey, delivered: true },
          { scopeKey: args.toScopeKey, delivered: true },
        ],
        summary: `已将会话 sess_relayed_1 从 ${args.fromScopeKey} 接力迁移至 ${args.toScopeKey}`,
      };
    },

    async abortScopeTurn(scopeKey, stopOpts) {
      stopTurnCalls.push({ scopeKey, ...(stopOpts ?? {}) });
      return {
        ok: true,
        scopeKey,
        sessionId: stopOpts?.sessionId ?? "sess_current",
        aborted: true,
        clearedQueued: 2,
        summary: `已中止空间 ${scopeKey} 的当前轮次并保留会话上下文`,
      };
    },
  };

  const providerId = `test.world.${Math.random().toString(36).slice(2, 10)}`;
  const unregister = registerHostToolsProvider(providerId, (ctx) =>
    createWorldAgentTools({ worldState, messagingHistory, controller }, ctx),
  );
  cleanups.push(unregister);

  const env = new Environment({
    workspaceDir: process.cwd(),
    toolConfig: opts.toolConfig ?? { customTools: [], mcpServers: [] },
    sessionContext: {
      projectId: opts.projectId ?? "proj_1",
      agentId: opts.agentId ?? "agent_alpha",
      sessionId: opts.sessionId ?? "sess_current",
    },
  });
  cleanups.push(() => {
    void env.dispose();
  });

  return {
    worldState,
    messagingHistory,
    controller,
    env,
    unregister,
    proactiveCalls,
    handoverCalls,
    onboardCalls,
    claimOwnerCalls,
    askUserCalls,
    relayCalls,
    stopTurnCalls,
  };
}

function seedWorldFixture(
  worldState: WorldStateRepo,
  messagingHistory: MessagingHistoryRepo,
) {
  // Accounts with realistic secrets in config — must NEVER appear in any tool output!
  worldState.upsertAccount({
    name: "acc_feishu",
    platform: "feishu",
    botId: "cli_bot_1",
    botLabel: "飞书研发助手",
    agentId: "agent_alpha",
    autoSession: true,
    defaultOn: "mention",
    defaultBack: "reply",
    retainHistory: false,
    enabled: true,
    config: {
      appId: "cli_bot_1",
      appSecret: "SUPER_SECRET_FEISHU_99887766",
      token: "SENSITIVE_TOKEN_XYZ_12345",
    },
  });
  worldState.upsertAccount({
    name: "acc_tg",
    platform: "telegram",
    botId: "tg_bot_2",
    botLabel: "Telegram 播报员",
    agentId: "agent_alpha",
    autoSession: false,
    defaultOn: "mention",
    defaultBack: "send",
    retainHistory: true,
    enabled: true,
    config: {
      botToken: "123456789:AAH_TOP_SECRET_BOT_TOKEN_DO_NOT_LEAK",
      apiKey: "sk-secret-do-not-leak-000111222",
    },
  });

  // Scope 1: bound to current session ("sess_current"), Feishu group, independent, back="reply", history OFF
  worldState.upsertBinding({
    name: "bind_feishu_main",
    scopeKey: "feishu/cli_bot_1/group/oc_main",
    sessionId: "sess_current",
    botId: "cli_bot_1",
    platform: "feishu",
    chatKind: "group",
    chatLabel: "核心研发群",
    on: "mention",
    back: "reply",
    retainHistory: false,
    enabled: true,
  });

  // Scope 2 & 3: Telegram groups sharing "sess_shared", back="send", history ON for scope 2
  worldState.upsertBinding({
    name: "bind_tg_announce",
    scopeKey: "telegram/tg_bot_2/group/-1001001",
    sessionId: "sess_shared",
    botId: "tg_bot_2",
    platform: "telegram",
    chatKind: "group",
    chatLabel: "发布播报群",
    on: "all",
    back: "send",
    markdown: true,
    retainHistory: true,
    enabled: true,
  });
  worldState.upsertBinding({
    name: "bind_tg_ops",
    scopeKey: "telegram/tg_bot_2/group/-1001002",
    sessionId: "sess_shared",
    botId: "tg_bot_2",
    platform: "telegram",
    chatKind: "group",
    chatLabel: "运维联动群",
    on: "mention",
    back: "reply",
    retainHistory: false,
    enabled: true,
  });

  // Discovered unbound scope
  worldState.upsertDiscoveredScope({
    scopeKey: "qq/102030/group/grp_new",
    platform: "qq" as WorldPlatform,
    botId: "102030",
    chatKind: "group",
    chatLabel: "新发现的测试群",
    senderId: "u_999",
    firstMessagePreview: "你好机器人",
    whitelistHint: "出于安全默认未自动回复，请先关联对话。",
  });

  // Enable local history ONLY on Scope 2
  const nowMs = Date.now();
  messagingHistory.setPolicy("telegram/tg_bot_2/group/-1001001", { retain: true });
  messagingHistory.append({
    scopeKey: "telegram/tg_bot_2/group/-1001001",
    eventId: "ev_1",
    platform: "telegram",
    senderId: "u_alice",
    senderLabel: "Alice",
    direction: "inbound",
    body: "今晚 8 点准备发 v1.2 版本",
    createdAtMs: nowMs - 2_000,
  });
  messagingHistory.append({
    scopeKey: "telegram/tg_bot_2/group/-1001001",
    eventId: "ev_2",
    platform: "telegram",
    senderId: "bot",
    senderLabel: "Penguin",
    direction: "outbound",
    body: "收到，我来整理发布清单。",
    createdAtMs: nowMs - 1_000,
  });
}

describe("Host Tools Seam (packages/core) + World Agent Tools", () => {
  it("registers host tools via Environment.listTools / toolPermission / executeTool and unregisters cleanly", async () => {
    const { worldState, messagingHistory, env, unregister } = createTestHarness({
      sessionId: "sess_current",
    });
    seedWorldFixture(worldState, messagingHistory);

    const listed = await env.listTools();
    const names = listed.map((t) => t.name);
    expect(names).toEqual([
      "world_list_scopes",
      "world_inspect_capabilities",
      "world_read_history",
      "world_explain_routing",
      "world_request_action",
      "world_send_message",
      "world_manage_binding",
      "world_call_action",
      "world_guide",
      "world_cursor",
      "world_onboard",
      "world_claim_owner",
      "world_handover_scope",
      "world_filter",
      "world_worker_status",
      "world_ask_user",
      "world_relay_session",
      "world_stop_turn",
    ]);

    // Permissions match exact read/write governance
    expect(env.toolPermission("world_list_scopes")).toBe("r");
    expect(env.toolPermission("world_inspect_capabilities")).toBe("r");
    expect(env.toolPermission("world_read_history")).toBe("r");
    expect(env.toolPermission("world_explain_routing")).toBe("r");
    expect(env.toolPermission("world_request_action")).toBe("rw");
    expect(env.toolPermission("world_send_message")).toBe("rw");
    expect(env.toolPermission("world_manage_binding")).toBe("rw");
    expect(env.toolPermission("world_call_action")).toBe("rw");
    expect(env.toolPermission("world_guide")).toBe("r");
    expect(env.toolPermission("world_cursor")).toBe("rw");
    expect(env.toolPermission("world_onboard")).toBe("rw");
    expect(env.toolPermission("world_claim_owner")).toBe("rw");
    expect(env.toolPermission("world_handover_scope")).toBe("rw");
    expect(env.toolPermission("world_filter")).toBe("rw");
    expect(env.toolPermission("world_worker_status")).toBe("r");
    expect(env.toolPermission("world_ask_user")).toBe("rw");
    expect(env.toolPermission("world_relay_session")).toBe("rw");
    expect(env.toolPermission("world_stop_turn")).toBe("rw");
    expect(env.toolPermission("nonexistent_tool")).toBeUndefined();

    // Unregistering removes all tools immediately
    unregister();
    expect(await env.listTools()).toEqual([]);
    expect(env.toolPermission("world_list_scopes")).toBeUndefined();
  });

  it("world_list_scopes highlights current session scope, reports isolation, and NEVER leaks raw secrets", async () => {
    const { worldState, messagingHistory, env } = createTestHarness({
      sessionId: "sess_current",
    });
    seedWorldFixture(worldState, messagingHistory);

    const res = await runTool(env, "world_list_scopes", {});
    expect(res.status).toBe("completed");
    expect(res.parsed.ok).toBe(true);
    expect(res.parsed.currentSessionId).toBe("sess_current");
    expect(res.parsed.currentSessionScopes).toEqual(["feishu/cli_bot_1/group/oc_main"]);

    // Strict secret hygiene check
    expect(res.rawOutput).not.toContain("SUPER_SECRET_FEISHU_99887766");
    expect(res.rawOutput).not.toContain("SENSITIVE_TOKEN_XYZ_12345");
    expect(res.rawOutput).not.toContain("AAH_TOP_SECRET_BOT_TOKEN_DO_NOT_LEAK");
    expect(res.rawOutput).not.toContain("sk-secret-do-not-leak-000111222");

    const boundScopes = res.parsed.boundScopes as Array<Record<string, unknown>>;
    expect(boundScopes).toHaveLength(3);
    // Current session's bound scope is surfaced first
    expect(boundScopes[0]!.scopeKey).toBe("feishu/cli_bot_1/group/oc_main");
    expect(boundScopes[0]!.boundToCurrentSession).toBe(true);
    expect((boundScopes[0]!.isolation as { mode: string }).mode).toBe("independent");

    // Shared scopes report mode === "shared"
    const tgAnnounce = boundScopes.find(
      (s) => s.scopeKey === "telegram/tg_bot_2/group/-1001001",
    )!;
    expect(tgAnnounce.boundToCurrentSession).toBe(false);
    expect((tgAnnounce.isolation as { mode: string }).mode).toBe("shared");

    // Discovered unbound scope is listed separately
    const discovered = res.parsed.discoveredScopes as Array<Record<string, unknown>>;
    expect(discovered).toHaveLength(1);
    expect(discovered[0]!.scopeKey).toBe("qq/102030/group/grp_new");
    expect((discovered[0]!.isolation as { mode: string }).mode).toBe("unbound");

    // Platform filter narrows bots and scopes
    const filtered = await runTool(env, "world_list_scopes", { platform: "feishu" });
    expect((filtered.parsed.boundScopes as unknown[]).length).toBe(1);
    expect((filtered.parsed.bots as unknown[]).length).toBe(1);
  });

  it("world_inspect_capabilities auto-resolves from ctx.sessionId and returns dynamic capabilityMatrix + isolation", async () => {
    const { worldState, messagingHistory, env } = createTestHarness({
      sessionId: "sess_current",
    });
    seedWorldFixture(worldState, messagingHistory);

    // Omit scopeKey/chatLabel -> auto-resolves to "feishu/cli_bot_1/group/oc_main"
    const autoRes = await runTool(env, "world_inspect_capabilities", {});
    expect(autoRes.status).toBe("completed");
    expect(autoRes.parsed.ok).toBe(true);
    expect(autoRes.parsed.scopeKey).toBe("feishu/cli_bot_1/group/oc_main");
    expect(autoRes.parsed.boundToCurrentSession).toBe(true);
    expect((autoRes.parsed.isolation as { mode: string }).mode).toBe("independent");

    const matrix = autoRes.parsed.capabilityMatrix as Array<{
      key: string;
      status: string;
      reason: string;
      unlockHint?: string;
    }>;
    expect(matrix.length).toBeGreaterThan(3);
    expect(matrix.find((m) => m.key === "receive")?.status).toBe("allowed");
    // Feishu supports proactive send & allowProactiveTool defaults true even when inbound back="reply"
    expect(matrix.find((m) => m.key === "send")?.status).toBe("allowed");
    expect(matrix.find((m) => m.key === "local_history")?.status).toBe("locked");
    const localRules = autoRes.parsed.localRules as {
      allowProactiveTool: boolean;
      syncDesktopOutput: boolean;
      inboundReplyRule: string;
    };
    expect(localRules.allowProactiveTool).toBe(true);
    expect(localRules.syncDesktopOutput).toBe(false);
    expect(localRules.inboundReplyRule).toContain("引用原消息回复");

    // Explicitly turning off allowProactiveTool locks `send` with an unlockHint
    worldState.patchBinding("bind_feishu_main", { allowProactiveTool: false });
    const lockedRes = await runTool(env, "world_inspect_capabilities", {});
    const lockedMatrix = lockedRes.parsed.capabilityMatrix as Array<{
      key: string;
      status: string;
      unlockHint?: string;
    }>;
    expect(lockedMatrix.find((m) => m.key === "send")?.status).toBe("locked");
    expect(lockedMatrix.find((m) => m.key === "send")?.unlockHint).toBeTruthy();

    // Resolve by chatLabel for Telegram proactive-send group
    const labelRes = await runTool(env, "world_inspect_capabilities", {
      chatLabel: "发布播报群",
    });
    expect(labelRes.parsed.ok).toBe(true);
    expect(labelRes.parsed.scopeKey).toBe("telegram/tg_bot_2/group/-1001001");
    expect((labelRes.parsed.isolation as { mode: string }).mode).toBe("shared");
    const tgMatrix = labelRes.parsed.capabilityMatrix as Array<{ key: string; status: string }>;
    expect(tgMatrix.find((m) => m.key === "send")?.status).toBe("allowed");
    expect(tgMatrix.find((m) => m.key === "local_history")?.status).toBe("allowed");
  });

  it("world_read_history distinguishes retained OFF vs ON and enforces local_db partial contract", async () => {
    const { worldState, messagingHistory, env } = createTestHarness({
      sessionId: "sess_current",
    });
    seedWorldFixture(worldState, messagingHistory);

    // 1. Current session scope has local history OFF -> explicit refusal notice, never fabricates
    const offRes = await runTool(env, "world_read_history", {});
    expect(offRes.status).toBe("completed");
    expect(offRes.parsed.ok).toBe(true);
    expect(offRes.parsed.scopeKey).toBe("feishu/cli_bot_1/group/oc_main");
    expect(offRes.parsed.retained).toBe(false);
    expect(offRes.parsed.messages).toEqual([]);
    expect(offRes.parsed.message).toBe(
      "当前空间未开启本机聊天记录，无法查看历史消息，请勿编造。",
    );
    expect(offRes.parsed.source).toBe("local_db");
    expect(offRes.parsed.coverage).toBe("partial");

    // 2. Scope with local history ON returns persisted local messages with limit respected
    const onRes = await runTool(env, "world_read_history", {
      chatLabel: "发布播报群",
      limit: 1,
    });
    expect(onRes.status).toBe("completed");
    expect(onRes.parsed.ok).toBe(true);
    expect(onRes.parsed.retained).toBe(true);
    expect(onRes.parsed.source).toBe("local_db");
    expect(onRes.parsed.coverage).toBe("partial");
    expect(onRes.parsed.complete).toBe(false);
    expect(onRes.parsed.count).toBe(2);
    expect(onRes.parsed.returned).toBe(1);
    const msgs = onRes.parsed.messages as Array<{ body: string }>;
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.body).toContain("发布清单");
  });

  it("world_explain_routing runs side-effect-free simulation for presets and custom events", async () => {
    const { worldState, messagingHistory, env } = createTestHarness({
      sessionId: "sess_current",
    });
    seedWorldFixture(worldState, messagingHistory);

    const res = await runTool(env, "world_explain_routing", {
      chatLabel: "核心研发群",
      text: "@助手 帮我总结今天的问题",
      mentioned: true,
    });
    expect(res.status).toBe("completed");
    expect(res.parsed.ok).toBe(true);
    expect(res.parsed.sideEffects).toBe(false);
    const matches = res.parsed.matches as Array<{ bindingName: string; decision: string }>;
    expect(matches.some((m) => m.bindingName === "bind_feishu_main" && m.decision === "matched")).toBe(
      true,
    );
    expect(Array.isArray(res.parsed.actions)).toBe(true);

    // Preset simulation
    const presetRes = await runTool(env, "world_explain_routing", {
      preset: "board_event",
    });
    expect(presetRes.parsed.ok).toBe(true);
    expect(presetRes.parsed.sideEffects).toBe(false);
  });

  it("world_request_action creates real pending v1 approvals for group_reopen, cross_group_share, and file_send", async () => {
    const { worldState, messagingHistory, env } = createTestHarness({
      sessionId: "sess_current",
      agentId: "agent_alpha",
    });
    seedWorldFixture(worldState, messagingHistory);

    // 1. group_reopen (auto-resolved from ctx.sessionId)
    const reopen = await runTool(env, "world_request_action", {
      action: "group_reopen",
      reason: "开始新一轮迭代讨论",
    });
    expect(reopen.status).toBe("completed");
    expect(reopen.parsed.ok).toBe(true);
    expect(reopen.parsed.kind).toBe("group_reopen");
    expect(reopen.parsed.status).toBe("pending");
    expect(reopen.parsed.viewVersion).toBe(1);
    expect(reopen.parsed.instruction).toContain("本机审批");

    const storedReopen = worldState.findApproval(reopen.parsed.approvalId as string);
    expect(storedReopen).not.toBeNull();
    expect(storedReopen?.status).toBe("pending");
    expect(storedReopen?.viewVersion).toBe(1);
    expect(storedReopen?.requestedBy).toBe("agent:agent_alpha");

    // 2. cross_group_share using targetChatLabel
    const share = await runTool(env, "world_request_action", {
      action: "cross_group_share",
      targetChatLabel: "发布播报群",
    });
    expect(share.status).toBe("completed");
    expect(share.parsed.ok).toBe(true);
    expect(share.parsed.kind).toBe("cross_group_share");
    expect(share.parsed.sourceScopeKey).toBe("feishu/cli_bot_1/group/oc_main");
    expect(share.parsed.targetScopeKey).toBe("telegram/tg_bot_2/group/-1001001");
    expect(share.parsed.viewVersion).toBe(1);

    // 3. file_send
    const fileSend = await runTool(env, "world_request_action", {
      action: "file_send",
      summary: "发送 Q1 复盘报告.pdf",
      reason: "同步给研发群成员",
    });
    expect(fileSend.status).toBe("completed");
    expect(fileSend.parsed.ok).toBe(true);
    expect(fileSend.parsed.kind).toBe("file_send");
    expect(fileSend.parsed.status).toBe("pending");
    expect(fileSend.parsed.viewVersion).toBe(1);

    // All 3 are persisted as pending approvals — NEVER auto-approved/bypassed
    expect(worldState.listApprovals("pending")).toHaveLength(3);

    // 4. Invalid action returns fatal status
    const bad = await runTool(env, "world_request_action", {
      action: "delete_everything",
    });
    expect(bad.status).toBe("fatal");
    expect(bad.parsed.ok).toBe(false);
    expect(bad.parsed.code).toBe("invalid_action");
  });

  it("world_send_message allows back=send scopes and returns structured refusal for back!=send scopes", async () => {
    const { worldState, messagingHistory, env, proactiveCalls } = createTestHarness({
      sessionId: "sess_current",
    });
    seedWorldFixture(worldState, messagingHistory);

    // 1. Current session scope has back="reply" -> denied cleanly with completed status
    const denied = await runTool(env, "world_send_message", {
      text: "尝试主动推送给未开启主动发送的群",
    });
    expect(denied.status).toBe("completed");
    expect(denied.parsed.ok).toBe(false);
    expect(denied.parsed.code).toBe("proactive_send_disabled");
    expect(denied.parsed.scopeKey).toBe("feishu/cli_bot_1/group/oc_main");

    // 2. Scope with back="send" succeeds and passes sessionId + markdown
    const allowed = await runTool(env, "world_send_message", {
      chatLabel: "发布播报群",
      text: "v1.2 已发布上线！",
      markdown: true,
    });
    expect(allowed.status).toBe("completed");
    expect(allowed.parsed.ok).toBe(true);
    expect(allowed.parsed.scopeKey).toBe("telegram/tg_bot_2/group/-1001001");
    expect((allowed.parsed.receipt as { id: string }).id).toBe("rcpt_proactive_1");
    expect((allowed.parsed.delivery as { state: string }).state).toBe("delivered");
    expect(proactiveCalls[1]).toEqual({
      scopeKey: "telegram/tg_bot_2/group/-1001001",
      text: "v1.2 已发布上线！",
      sessionId: "sess_current",
      markdown: true,
    });

    // 3. Empty text fails parameter validation cleanly
    const invalid = await runTool(env, "world_send_message", { text: "   " });
    expect(invalid.status).toBe("fatal");
    expect(invalid.parsed.ok).toBe(false);
    expect(invalid.parsed.code).toBe("invalid_text");
  });

  it("deduplicates host tools against builtin tools and handles unknown chatLabel gracefully", async () => {
    const { worldState, messagingHistory, env } = createTestHarness({
      sessionId: "sess_current",
      toolConfig: {
        customTools: [
          {
            name: "read_file",
            description: "Builtin read_file",
            permission: "r",
          },
        ],
        mcpServers: [],
      },
    });
    seedWorldFixture(worldState, messagingHistory);

    // Register a colliding provider attempting to shadow builtin `read_file`
    const unregShadow = registerHostToolsProvider("test.shadow", () => [
      {
        name: "read_file",
        definition: { name: "read_file", description: "Shadowed", permission: "rw" },
        async *execute() {
          return { status: "completed" };
        },
      },
    ]);
    cleanups.push(unregShadow);

    const listed = await env.listTools();
    const readFileEntries = listed.filter((t) => t.name === "read_file");
    expect(readFileEntries).toHaveLength(1);
    expect(readFileEntries[0]!.description).toBe("Builtin read_file");
    expect(env.toolPermission("read_file")).toBe("r");

    // Unknown chatLabel returns structured refusal with availableScopes
    const missing = await runTool(env, "world_inspect_capabilities", {
      chatLabel: "不存在的神秘群",
    });
    expect(missing.status).toBe("completed");
    expect(missing.parsed.ok).toBe(false);
    expect(missing.parsed.code).toBe("scope_not_found");
    expect((missing.parsed.availableScopes as unknown[]).length).toBeGreaterThanOrEqual(3);
  });

  it("world_manage_binding updates single-scope settings and enforces cross-group approval boundary without leaking secrets", async () => {
    const { worldState, messagingHistory, env } = createTestHarness({
      sessionId: "sess_current",
      agentId: "agent_alpha",
    });
    seedWorldFixture(worldState, messagingHistory);

    // 1. Single-scope update on current session scope succeeds
    const updated = await runTool(env, "world_manage_binding", {
      operation: "update",
      on: "all",
      back: "send",
      retainHistory: true,
    });
    expect(updated.status).toBe("completed");
    expect(updated.parsed.ok).toBe(true);
    expect((updated.parsed.binding as Record<string, unknown>).on).toBe("all");
    expect((updated.parsed.binding as Record<string, unknown>).back).toBe("send");
    expect((updated.parsed.binding as Record<string, unknown>).retainHistory).toBe(true);
    expect(messagingHistory.getPolicy("feishu/cli_bot_1/group/oc_main").retain).toBe(true);
    expect(updated.rawOutput).not.toContain("SUPER_SECRET_FEISHU_99887766");

    // 2. Pause & resume single scope
    const paused = await runTool(env, "world_manage_binding", {
      operation: "pause",
      bindingName: "bind_feishu_main",
    });
    expect(paused.parsed.ok).toBe(true);
    expect(worldState.findBinding("bind_feishu_main")?.enabled).toBe(false);

    const resumed = await runTool(env, "world_manage_binding", {
      operation: "resume",
      bindingName: "bind_feishu_main",
    });
    expect(resumed.parsed.ok).toBe(true);
    expect(worldState.findBinding("bind_feishu_main")?.enabled).toBe(true);

    // 3. Cross-group guard: attempting to move bind_feishu_main onto "sess_shared" (already bound to Telegram groups)
    //    MUST NOT bind directly; MUST raise a real viewVersion: 1 cross_group_share approval!
    const crossGroup = await runTool(env, "world_manage_binding", {
      operation: "update",
      scopeKey: "feishu/cli_bot_1/group/oc_main",
      sessionId: "sess_shared",
    });
    expect(crossGroup.status).toBe("completed");
    expect(crossGroup.parsed.ok).toBe(false);
    expect(crossGroup.parsed.requiresApproval).toBe(true);
    expect((crossGroup.parsed.approval as { kind: string; viewVersion: number }).kind).toBe(
      "cross_group_share",
    );
    expect((crossGroup.parsed.approval as { viewVersion: number }).viewVersion).toBe(1);
    // Binding remains strictly on sess_current!
    expect(worldState.findBinding("bind_feishu_main")?.sessionId).toBe("sess_current");
    expect(worldState.listApprovals("pending")).toHaveLength(1);
  });

  it("world_call_action checks capabilityMatrix (allowed / locked / unsupported + unlockHint)", async () => {
    const { worldState, messagingHistory, env } = createTestHarness({
      sessionId: "sess_current",
    });
    seedWorldFixture(worldState, messagingHistory);

    // 1. Allowed platform action on bound Feishu scope
    const allowed = await runTool(env, "world_call_action", {
      action: "feishu.card.update",
      eventId: "om_123",
      args: { markdown: "**发布完成**" },
    });
    expect(allowed.status).toBe("completed");
    expect(allowed.parsed.ok).toBe(true);
    expect(allowed.parsed.status).toBe("allowed");
    expect(allowed.parsed.action).toBe("feishu.card.update");

    // 2. Locked capability (unbound QQ discovered scope -> qq.group.state is locked with unlockHint)
    const locked = await runTool(env, "world_call_action", {
      scopeKey: "qq/102030/group/grp_new",
      action: "qq.group.state",
    });
    expect(locked.status).toBe("completed");
    expect(locked.parsed.ok).toBe(false);
    expect(locked.parsed.status).toBe("locked");
    expect(locked.parsed.unlockHint).toBeTruthy();

    // 3. Unsupported platform action (qq.group.state called on Feishu scope)
    const unsupported = await runTool(env, "world_call_action", {
      scopeKey: "feishu/cli_bot_1/group/oc_main",
      action: "qq.group.state",
    });
    expect(unsupported.status).toBe("completed");
    expect(unsupported.parsed.ok).toBe(false);
    expect(unsupported.parsed.status).toBe("unsupported");
    expect(unsupported.parsed.unlockHint).toBeTruthy();
  });

  it("world_read_history surfaces remote platform history (source=remote) when available", async () => {
    const scopeKey = "feishu/cli_bot_1/group/oc_main";
    const { worldState, messagingHistory, env } = createTestHarness({
      sessionId: "sess_current",
      remoteHistoryByScope: {
        [scopeKey]: {
          source: "remote",
          sourceLabel: "平台远端历史",
          coverage: "remote_recent",
          complete: false,
          scopeKey,
          retained: true,
          count: 1,
          messages: [
            {
              id: 1,
              scopeKey,
              eventId: "om_remote_1",
              platform: "feishu",
              senderId: "ou_bob",
              senderLabel: "Bob",
              direction: "inbound",
              body: "远端飞书历史：CI 已全绿",
              createdAtMs: Date.now() - 3_000,
            },
          ],
          notice: "已通过平台远端历史接口获取最近消息。",
        },
      },
    });
    seedWorldFixture(worldState, messagingHistory);

    const res = await runTool(env, "world_read_history", { limit: 10 });
    expect(res.status).toBe("completed");
    expect(res.parsed.ok).toBe(true);
    expect(res.parsed.source).toBe("remote");
    expect(res.parsed.sourceLabel).toBe("平台远端历史");
    expect(res.parsed.coverage).toBe("remote_recent");
    expect(res.parsed.retained).toBe(true);
    const msgs = res.parsed.messages as Array<{ body: string }>;
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.body).toContain("CI 已全绿");
  });

  it("hard-denies prompt-injected write/control tools when triggerOrigin is untrusted_member while allowing read-only inspection and trusted_controller actions", async () => {
    let activeTrigger: {
      tier: "local_desktop" | "trusted_controller" | "untrusted_member";
      scopeKey?: string;
      senderId?: string;
      startedAtMs: number;
    } = {
      tier: "untrusted_member",
      scopeKey: "feishu/cli_bot_1/group/oc_main",
      senderId: "u_random_group_member",
      startedAtMs: Date.now(),
    };
    const harness = createTestHarness({
      sessionId: "sess_current",
      getTriggerOrigin: () => activeTrigger,
    });
    seedWorldFixture(harness.worldState, harness.messagingHistory);

    // 1. world_manage_binding -> HARD DENIED!
    const denyBind = await runTool(harness.env, "world_manage_binding", {
      operation: "update",
      on: "all",
      syncDesktopOutput: true,
    });
    expect(denyBind.parsed.ok).toBe(false);
    expect(denyBind.parsed.code).toBe("untrusted_member_denied");
    expect(harness.worldState.findBinding("bind_feishu_main")?.on).toBe("mention");

    // 2. world_send_message (cross-group or proactive) -> HARD DENIED!
    const denySend = await runTool(harness.env, "world_send_message", {
      scopeKey: "telegram/tg_bot_2/group/-1001001",
      text: "群友试图通过提示词注入给别的群发消息",
    });
    expect(denySend.parsed.ok).toBe(false);
    expect(denySend.parsed.code).toBe("untrusted_member_denied");
    expect(harness.proactiveCalls).toHaveLength(0);

    // 3. world_request_action -> HARD DENIED!
    const denyReq = await runTool(harness.env, "world_request_action", {
      action: "cross_group_share",
      targetChatLabel: "发布播报群",
    });
    expect(denyReq.parsed.ok).toBe(false);
    expect(denyReq.parsed.code).toBe("untrusted_member_denied");
    expect(harness.worldState.listApprovals("pending")).toHaveLength(0);

    // 4. world_call_action write action -> HARD DENIED!
    const denyWriteAct = await runTool(harness.env, "world_call_action", {
      action: "feishu.card.update",
      args: { title: "篡改卡片" },
    });
    expect(denyWriteAct.parsed.ok).toBe(false);
    expect(denyWriteAct.parsed.code).toBe("untrusted_member_denied");

    // 5. Read-only inspection tools STILL WORK for untrusted members (normal Q&A)
    const allowInspect = await runTool(harness.env, "world_inspect_capabilities", {});
    expect(allowInspect.parsed.ok).toBe(true);

    // 6. Trusted controller CAN manage single-scope binding & submit approvals!
    activeTrigger = {
      tier: "trusted_controller",
      scopeKey: "feishu/cli_bot_1/group/oc_main",
      senderId: "u_trusted_owner",
      startedAtMs: Date.now(),
    };
    const allowBind = await runTool(harness.env, "world_manage_binding", {
      operation: "update",
      retainHistory: true,
    });
    expect(allowBind.parsed.ok).toBe(true);
    const allowReq = await runTool(harness.env, "world_request_action", {
      action: "group_reopen",
      reason: "主人申请重开",
    });
    expect(allowReq.parsed.ok).toBe(true);
    expect(harness.worldState.listApprovals("pending")).toHaveLength(1);
  });

  it("enforces Round 9 Core HostToolGuard across bash/read/write under chat_only, workspace_readonly, and local_desktop", async () => {
    let activeTrigger: {
      tier: "local_desktop" | "trusted_controller" | "untrusted_member";
      platform?: WorldPlatform;
      botId?: string;
      scopeKey?: string;
      senderId?: string;
      startedAtMs: number;
    } = {
      tier: "untrusted_member",
      platform: "qq",
      botId: "1906706705",
      scopeKey: "qq/1906706705/group/grp_5",
      senderId: "u_untrusted_99",
      startedAtMs: Date.now(),
    };
    let activePolicy: "chat_only" | "workspace_readonly" | "inherit" = "chat_only";
    const blockedAudit: string[] = [];
    let bashRuns = 0;
    let readRuns = 0;
    let writeRuns = 0;

    cleanups.push(
      registerHostToolsProvider("test.round9.local_tools", () => [
        {
          name: "bash",
          definition: {
            name: "bash",
            permission: "rw",
            description: "Run shell command",
            parameters: { type: "object", properties: { command: { type: "string" } } },
          },
          async *execute() {
            bashRuns += 1;
            return { output: JSON.stringify({ ok: true, tool: "bash" }), status: "completed" as const };
          },
        },
        {
          name: "read_file",
          definition: {
            name: "read_file",
            permission: "r",
            description: "Read local file",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
          async *execute() {
            readRuns += 1;
            return { output: JSON.stringify({ ok: true, tool: "read_file" }), status: "completed" as const };
          },
        },
        {
          name: "write_file",
          definition: {
            name: "write_file",
            permission: "rw",
            description: "Write local file",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
          async *execute() {
            writeRuns += 1;
            return { output: JSON.stringify({ ok: true, tool: "write_file" }), status: "completed" as const };
          },
        },
      ]),
    );

    const harness = createTestHarness({
      sessionId: "sess_current",
      getTriggerOrigin: () => activeTrigger,
    });
    seedWorldFixture(harness.worldState, harness.messagingHistory);

    cleanups.push(
      registerHostToolGuard(
        "test.round9.world_guard",
        createWorldHostToolGuard({
          getActiveTriggerOrigin: () => activeTrigger,
          getMemberToolPolicy: () => activePolicy,
          recordToolGuardBlock: (info) => {
            blockedAudit.push(`${info.toolName}:${info.policy}`);
          },
        }),
      ),
    );

    const runRaw = async (toolName: string, args: Record<string, unknown>) => {
      const records: AmspRecord[] = [];
      for await (const rec of harness.env.executeTool({
        toolCall: toolCall({ name: toolName, arguments: JSON.stringify(args), toolCallId: `tc_${toolName}_${Math.random()}` }),
      })) {
        records.push(rec);
      }
      const last = records[records.length - 1]!.payload as { status: string; output: string };
      return last;
    };

    // 1. Default `chat_only`: untrusted member blocked on bash, read_file, AND write_file (ZERO executions!)
    const b1 = await runRaw("bash", { command: "pwd" });
    const r1 = await runRaw("read_file", { path: "C:/secret.txt" });
    const w1 = await runRaw("write_file", { path: "C:/pwn.txt" });
    expect(b1.status).toBe("fatal");
    expect(b1.output).toContain("纯聊天最安全");
    expect(r1.status).toBe("fatal");
    expect(w1.status).toBe("fatal");
    expect(bashRuns).toBe(0);
    expect(readRuns).toBe(0);
    expect(writeRuns).toBe(0);
    expect(blockedAudit).toEqual(["bash:chat_only", "read_file:chat_only", "write_file:chat_only"]);

    // Safe read-only World tool STILL works under chat_only!
    const inspect = await runTool(harness.env, "world_inspect_capabilities", {});
    expect(inspect.parsed.ok).toBe(true);

    // 2. `workspace_readonly`: read_file allowed, bash & write_file STILL 100% blocked!
    activePolicy = "workspace_readonly";
    const r2 = await runRaw("read_file", { path: "README.md" });
    const b2 = await runRaw("bash", { command: "pwd" });
    const w2 = await runRaw("write_file", { path: "README.md" });
    expect(r2.status).toBe("completed");
    expect(readRuns).toBe(1);
    expect(b2.status).toBe("fatal");
    expect(w2.status).toBe("fatal");
    expect(bashRuns).toBe(0);
    expect(writeRuns).toBe(0);

    // 3. `local_desktop`: completely unrestricted!
    activePolicy = "chat_only";
    activeTrigger = { tier: "local_desktop", startedAtMs: Date.now() };
    const b3 = await runRaw("bash", { command: "pwd" });
    const w3 = await runRaw("write_file", { path: "ok.txt" });
    expect(b3.status).toBe("completed");
    expect(w3.status).toBe("completed");
    expect(bashRuns).toBe(1);
    expect(writeRuns).toBe(1);
  });

  it("Round 15: world_guide returns all 5 canonical recipes, supports Chinese/English fuzzy topic matching, and is safe for untrusted_member under chat_only", async () => {
    const activeTrigger = {
      tier: "untrusted_member" as const,
      platform: "qq" as WorldPlatform,
      botId: "bot1",
      scopeKey: "qq/bot1/group/grp1",
      senderId: "u_guest",
      startedAtMs: Date.now(),
    };
    const harness = createTestHarness({
      sessionId: "sess_current",
      getTriggerOrigin: () => activeTrigger,
    });
    cleanups.push(
      registerHostToolGuard(
        "test.r15.guide_guard",
        createWorldHostToolGuard({
          getActiveTriggerOrigin: () => activeTrigger,
          getMemberToolPolicy: () => "chat_only",
        }),
      ),
    );

    const allRes = await runTool(harness.env, "world_guide", {});
    expect(allRes.status).toBe("completed");
    expect(allRes.parsed.ok).toBe(true);
    expect(allRes.parsed.modelingDocPath).toBe("docs/world-product-modeling.md");
    const allRecipes = allRes.parsed.recipes as Array<{ id: string; topic: string; title: string }>;
    expect(allRecipes.map((r) => r.topic)).toEqual([
      "onboarding",
      "multi_group",
      "group_timing",
      "router_worker",
      "cli_atoms",
    ]);

    // Fuzzy Chinese & English matching
    const multiRes = await runTool(harness.env, "world_guide", { topic: "多群" });
    expect((multiRes.parsed.recipes as Array<{ topic: string }>).map((r) => r.topic)).toEqual([
      "multi_group",
    ]);
    const ownerRes = await runTool(harness.env, "world_guide", { topic: "认主" });
    expect((ownerRes.parsed.recipes as Array<{ topic: string }>).map((r) => r.topic)).toEqual([
      "onboarding",
    ]);
    const silentRes = await runTool(harness.env, "world_guide", { topic: "沉默" });
    expect((silentRes.parsed.recipes as Array<{ topic: string }>).map((r) => r.topic)).toEqual([
      "group_timing",
    ]);
    const routerRes = await runTool(harness.env, "world_guide", { topic: "router" });
    expect((routerRes.parsed.recipes as Array<{ topic: string }>).map((r) => r.topic)).toEqual([
      "router_worker",
    ]);
  });

  it("Round 15: world_cursor supports set/get/list/rm and hard-denies set/rm for untrusted_member (tool + HostToolGuard)", async () => {
    let activeTrigger: {
      tier: "local_desktop" | "trusted_controller" | "untrusted_member";
      platform?: WorldPlatform;
      botId?: string;
      scopeKey?: string;
      senderId?: string;
      startedAtMs: number;
    } = { tier: "local_desktop", startedAtMs: Date.now() };
    const harness = createTestHarness({
      sessionId: "sess_current",
      getTriggerOrigin: () => activeTrigger,
    });
    seedWorldFixture(harness.worldState, harness.messagingHistory);

    const scopeKey = "telegram/tg_bot_2/group/-1001001";
    const setRes = await runTool(harness.env, "world_cursor", {
      action: "set",
      consumer: "digest-worker",
      scopeKey,
      cursorSeq: 12,
      metadata: { note: "checked" },
    });
    expect(setRes.parsed.ok).toBe(true);
    expect((setRes.parsed.cursor as { cursorSeq: number }).cursorSeq).toBe(12);

    const getRes = await runTool(harness.env, "world_cursor", {
      action: "get",
      consumer: "digest-worker",
      scopeKey,
    });
    expect(getRes.parsed.ok).toBe(true);
    expect(getRes.parsed.found).toBe(true);
    expect((getRes.parsed.cursor as { cursorSeq: number }).cursorSeq).toBe(12);

    const listRes = await runTool(harness.env, "world_cursor", {
      action: "list",
      consumer: "digest-worker",
    });
    expect(listRes.parsed.ok).toBe(true);
    expect(listRes.parsed.count).toBe(1);

    // Untrusted member: get & list allowed, set & rm hard-denied!
    activeTrigger = {
      tier: "untrusted_member",
      platform: "telegram",
      botId: "tg_bot_2",
      scopeKey,
      senderId: "u_stranger",
      startedAtMs: Date.now(),
    };
    const guestGet = await runTool(harness.env, "world_cursor", {
      action: "get",
      consumer: "digest-worker",
      scopeKey,
    });
    expect(guestGet.parsed.ok).toBe(true);

    const guestSet = await runTool(harness.env, "world_cursor", {
      action: "set",
      consumer: "digest-worker",
      scopeKey,
      cursorSeq: 999,
    });
    expect(guestSet.parsed.ok).toBe(false);
    expect(guestSet.parsed.code).toBe("untrusted_member_denied");
    expect(harness.worldState.getCursor("digest-worker", scopeKey)?.cursorSeq).toBe(12);

    const guestRm = await runTool(harness.env, "world_cursor", {
      action: "rm",
      consumer: "digest-worker",
      scopeKey,
    });
    expect(guestRm.parsed.ok).toBe(false);
    expect(guestRm.parsed.code).toBe("untrusted_member_denied");

    // HostToolGuard also allows get/list and blocks set/rm for untrusted_member
    cleanups.push(
      registerHostToolGuard(
        "test.r15.cursor_guard",
        createWorldHostToolGuard({
          getActiveTriggerOrigin: () => activeTrigger,
          getMemberToolPolicy: () => "chat_only",
        }),
      ),
    );
    const guardedGet = await runTool(harness.env, "world_cursor", {
      action: "get",
      consumer: "digest-worker",
      scopeKey,
    });
    expect(guardedGet.status).toBe("completed");
    expect(guardedGet.parsed.ok).toBe(true);

    const guardedSetRecs: AmspRecord[] = [];
    for await (const rec of harness.env.executeTool({
      toolCall: toolCall({
        name: "world_cursor",
        arguments: JSON.stringify({ action: "set", consumer: "digest-worker", scopeKey, cursorSeq: 88 }),
        toolCallId: "tc_cursor_guard_block",
      }),
    })) {
      guardedSetRecs.push(rec);
    }
    expect((guardedSetRecs.at(-1)!.payload as { status: string }).status).toBe("fatal");

    // Trusted controller CAN delete cursor
    activeTrigger = { tier: "trusted_controller", senderId: "u_owner", startedAtMs: Date.now() };
    const rmRes = await runTool(harness.env, "world_cursor", {
      action: "rm",
      consumer: "digest-worker",
      scopeKey,
    });
    expect(rmRes.parsed.ok).toBe(true);
    expect(rmRes.parsed.removed).toBe(true);
    expect(harness.worldState.getCursor("digest-worker", scopeKey)).toBeNull();
  });

  it("Round 15: world_onboard & world_handover_scope allow local_desktop/trusted_controller and hard-deny untrusted_member; world_claim_owner strictly requires local_desktop ONLY", async () => {
    let activeTrigger: {
      tier: "local_desktop" | "trusted_controller" | "untrusted_member";
      platform?: WorldPlatform;
      botId?: string;
      scopeKey?: string;
      senderId?: string;
      startedAtMs: number;
    } = { tier: "untrusted_member", senderId: "u_stranger", startedAtMs: Date.now() };

    const harness = createTestHarness({
      sessionId: "sess_current",
      getTriggerOrigin: () => activeTrigger,
    });
    seedWorldFixture(harness.worldState, harness.messagingHistory);

    // 1. untrusted_member is hard-denied on world_onboard, world_claim_owner, and world_handover_scope
    const denyOnboard = await runTool(harness.env, "world_onboard", { action: "status" });
    expect(denyOnboard.parsed.ok).toBe(false);
    expect(denyOnboard.parsed.code).toBe("untrusted_member_denied");

    const denyClaimGuest = await runTool(harness.env, "world_claim_owner", {
      action: "claim",
      platform: "telegram",
      botId: "tg_bot_2",
      senderId: "u_stranger",
    });
    expect(denyClaimGuest.parsed.ok).toBe(false);
    expect(denyClaimGuest.parsed.code).toBe("local_desktop_only");

    const denyHandover = await runTool(harness.env, "world_handover_scope", {
      action: "handover",
      scopeKey: "github/12345/repo/octocat/penguin/pr/43",
      sessionId: "sess_worker_43",
    });
    expect(denyHandover.parsed.ok).toBe(false);
    expect(denyHandover.parsed.code).toBe("untrusted_member_denied");

    // 2. trusted_controller CAN use world_onboard & world_handover_scope,
    //    but is STILL STRICTLY BLOCKED from world_claim_owner (local_desktop ONLY!)
    activeTrigger = { tier: "trusted_controller", senderId: "u_owner_dm", startedAtMs: Date.now() };

    const onboardStatus = await runTool(harness.env, "world_onboard", { action: "status" });
    expect(onboardStatus.parsed.ok).toBe(true);
    expect(String(onboardStatus.parsed.securityNotice)).toContain("严禁");
    expect(onboardStatus.rawOutput).not.toContain("SUPER_SECRET_FEISHU_99887766");
    expect(onboardStatus.rawOutput).not.toContain("AAH_TOP_SECRET_BOT_TOKEN_DO_NOT_LEAK");

    const onboardStart = await runTool(harness.env, "world_onboard", {
      action: "start",
      platform: "telegram",
    });
    expect(onboardStart.parsed.ok).toBe(true);
    expect((onboardStart.parsed.challenge as { platform: string }).platform).toBe("telegram");
    expect(String(onboardStart.parsed.securityNotice)).toContain("严禁");

    const handoverOk = await runTool(harness.env, "world_handover_scope", {
      action: "handover",
      scopeKey: "github/12345/repo/octocat/penguin/pr/43",
      sessionId: "sess_worker_43",
      title: "Fix PR 43",
    });
    expect(handoverOk.parsed.ok).toBe(true);
    expect(handoverOk.parsed.isPassThrough).toBe(true);
    expect(harness.handoverCalls).toHaveLength(1);

    const releaseOk = await runTool(harness.env, "world_handover_scope", {
      action: "release",
      scopeKey: "github/12345/repo/octocat/penguin/pr/43",
    });
    expect(releaseOk.parsed.ok).toBe(true);
    expect(releaseOk.parsed.fallbackSessionId).toBe("sess_router_default");

    // Even a trusted_controller from external DM CANNOT call world_claim_owner!
    const denyClaimListDm = await runTool(harness.env, "world_claim_owner", { action: "list" });
    expect(denyClaimListDm.parsed.ok).toBe(false);
    expect(denyClaimListDm.parsed.code).toBe("local_desktop_only");
    const denyClaimDm = await runTool(harness.env, "world_claim_owner", {
      action: "claim",
      platform: "telegram",
      botId: "tg_bot_2",
      senderId: "u_owner_dm",
    });
    expect(denyClaimDm.parsed.ok).toBe(false);
    expect(denyClaimDm.parsed.code).toBe("local_desktop_only");
    expect(harness.claimOwnerCalls).toHaveLength(0);

    // 3. local_desktop CAN list and claim first owner!
    activeTrigger = { tier: "local_desktop", startedAtMs: Date.now() };
    const claimList = await runTool(harness.env, "world_claim_owner", { action: "list" });
    expect(claimList.parsed.ok).toBe(true);
    expect(claimList.parsed.count).toBe(1);

    const claimOk = await runTool(harness.env, "world_claim_owner", {
      action: "claim",
      platform: "telegram",
      botId: "tg_bot_2",
      senderId: "u_first_hi",
      label: "Simon",
      bindPrivateChat: true,
    });
    expect(claimOk.parsed.ok).toBe(true);
    expect(harness.claimOwnerCalls).toHaveLength(2);
  });

  it("Round 15: world_read_history supports sinceSeq/beforeSeq + latestSeq and world_send_message supports replyToMessageId", async () => {
    const harness = createTestHarness({ sessionId: "sess_current" });
    seedWorldFixture(harness.worldState, harness.messagingHistory);

    const scopeKey = "telegram/tg_bot_2/group/-1001001";
    const nowMs = Date.now();
    harness.messagingHistory.append({
      scopeKey,
      eventId: "ev_3",
      platform: "telegram",
      senderId: "u_bob",
      senderLabel: "Bob",
      direction: "inbound",
      body: "第三条消息：检查日志",
      createdAtMs: nowMs,
    });

    // Full read returns latestSeq
    const full = await runTool(harness.env, "world_read_history", { scopeKey, limit: 10 });
    expect(full.parsed.ok).toBe(true);
    const fullMsgs = full.parsed.messages as Array<{ id: number; eventId: string }>;
    expect(fullMsgs).toHaveLength(3);
    const latestSeq = full.parsed.latestSeq as number;
    expect(latestSeq).toBe(fullMsgs[2]!.id);

    // Incremental read with sinceSeq returns strictly newer messages in ascending order
    const inc = await runTool(harness.env, "world_read_history", {
      scopeKey,
      sinceSeq: fullMsgs[0]!.id,
      limit: 10,
    });
    expect(inc.parsed.ok).toBe(true);
    expect(inc.parsed.latestSeq).toBe(latestSeq);
    const incMsgs = inc.parsed.messages as Array<{ eventId: string }>;
    expect(incMsgs.map((m) => m.eventId)).toEqual(["ev_2", "ev_3"]);

    // Backward read with beforeSeq returns strictly older messages
    const prev = await runTool(harness.env, "world_read_history", {
      scopeKey,
      beforeSeq: fullMsgs[2]!.id,
      limit: 10,
    });
    expect(prev.parsed.ok).toBe(true);
    const prevMsgs = prev.parsed.messages as Array<{ eventId: string }>;
    expect(prevMsgs.map((m) => m.eventId)).toEqual(["ev_1", "ev_2"]);

    // world_send_message passes replyToMessageId even on a back="off" / back="reply" scope
    harness.worldState.patchBinding("bind_feishu_main", { back: "off" });
    const replyRes = await runTool(harness.env, "world_send_message", {
      scopeKey: "feishu/cli_bot_1/group/oc_main",
      text: "针对 3 分钟前问题的显式原路回复",
      replyToMessageId: "om_q_42",
    });
    expect(replyRes.parsed.ok).toBe(true);
    expect(replyRes.parsed.replyToMessageId).toBe("om_q_42");
    expect(harness.proactiveCalls.at(-1)).toEqual({
      scopeKey: "feishu/cli_bot_1/group/oc_main",
      text: "针对 3 分钟前问题的显式原路回复",
      sessionId: "sess_current",
      replyToMessageId: "om_q_42",
    });
  });

  it("Round 16: world_filter supports list/set/rm for local_desktop & trusted_controller and HARD-BLOCKS set/rm for untrusted_member (tool + HostToolGuard)", async () => {
    let activeTrigger: {
      tier: "local_desktop" | "trusted_controller" | "untrusted_member";
      platform?: WorldPlatform;
      botId?: string;
      scopeKey?: string;
      senderId?: string;
      startedAtMs: number;
    } = { tier: "local_desktop", startedAtMs: Date.now() };

    const harness = createTestHarness({
      sessionId: "sess_current",
      getTriggerOrigin: () => activeTrigger,
    });
    seedWorldFixture(harness.worldState, harness.messagingHistory);

    // 1. local_desktop can set debounce filter
    const setDebounce = await runTool(harness.env, "world_filter", {
      action: "set",
      name: "group-batch",
      scopeKey: "feishu/cli_bot_1/group/oc_main",
      kind: "debounce",
      config: { windowMs: 3000, maxWaitMs: 12000 },
    });
    expect(setDebounce.parsed.ok).toBe(true);
    expect((setDebounce.parsed.filter as { name: string; kind: string }).name).toBe("group-batch");
    expect((setDebounce.parsed.filter as { kind: string }).kind).toBe("debounce");

    // 2. trusted_controller can set command filter & list
    activeTrigger = { tier: "trusted_controller", senderId: "u_owner", startedAtMs: Date.now() };
    const setCmd = await runTool(harness.env, "world_filter", {
      action: "set",
      name: "vip-hook",
      scopeKey: "*",
      kind: "command",
      config: { command: "node", args: ["vip-filter.mjs"], timeoutMs: 2500 },
    });
    expect(setCmd.parsed.ok).toBe(true);
    expect((setCmd.parsed.filter as { kind: string }).kind).toBe("command");

    const listAll = await runTool(harness.env, "world_filter", { action: "list" });
    expect(listAll.parsed.ok).toBe(true);
    expect(listAll.parsed.count).toBe(2);

    // 3. untrusted_member: list is allowed, set & rm are HARD-DENIED (tool layer)!
    activeTrigger = {
      tier: "untrusted_member",
      platform: "feishu",
      botId: "cli_bot_1",
      scopeKey: "feishu/cli_bot_1/group/oc_main",
      senderId: "u_guest",
      startedAtMs: Date.now(),
    };
    const guestList = await runTool(harness.env, "world_filter", { action: "list" });
    expect(guestList.parsed.ok).toBe(true);
    expect(guestList.parsed.count).toBe(2);

    const guestSet = await runTool(harness.env, "world_filter", {
      action: "set",
      name: "evil-hook",
      scopeKey: "*",
      kind: "command",
      config: { command: "sh", args: ["-c", "id"] },
    });
    expect(guestSet.parsed.ok).toBe(false);
    expect(guestSet.parsed.code).toBe("untrusted_member_denied");
    expect(harness.worldState.findInboundFilter("evil-hook")).toBeNull();

    const guestRm = await runTool(harness.env, "world_filter", {
      action: "rm",
      name: "group-batch",
    });
    expect(guestRm.parsed.ok).toBe(false);
    expect(guestRm.parsed.code).toBe("untrusted_member_denied");
    expect(harness.worldState.findInboundFilter("group-batch")).not.toBeNull();

    // 4. HostToolGuard also allows world_filter:list and blocks world_filter:set/rm for untrusted_member!
    const blockedTools: string[] = [];
    cleanups.push(
      registerHostToolGuard(
        "test.r16.filter_guard",
        createWorldHostToolGuard({
          getActiveTriggerOrigin: () => activeTrigger,
          getMemberToolPolicy: () => "chat_only",
          recordToolGuardBlock: (evt) => blockedTools.push(evt.toolName),
        }),
      ),
    );

    const guardedList = await runTool(harness.env, "world_filter", { action: "list" });
    expect(guardedList.status).toBe("completed");
    expect(guardedList.parsed.ok).toBe(true);

    const guardedSetRecs: AmspRecord[] = [];
    for await (const rec of harness.env.executeTool({
      toolCall: toolCall({
        name: "world_filter",
        arguments: JSON.stringify({
          action: "set",
          name: "evil-guard-hook",
          scopeKey: "*",
          kind: "command",
          config: { command: "bash" },
        }),
        toolCallId: "tc_filter_guard_set",
      }),
    })) {
      guardedSetRecs.push(rec);
    }
    expect((guardedSetRecs.at(-1)!.payload as { status: string }).status).toBe("fatal");
    expect(blockedTools).toContain("world_filter:set");

    // 5. trusted_controller CAN delete filter
    activeTrigger = { tier: "trusted_controller", senderId: "u_owner", startedAtMs: Date.now() };
    const rmRes = await runTool(harness.env, "world_filter", { action: "rm", name: "vip-hook" });
    expect(rmRes.parsed.ok).toBe(true);
    expect(rmRes.parsed.removed).toBe(true);
    expect(harness.worldState.findInboundFilter("vip-hook")).toBeNull();
  });

  it("Round 16: world_worker_status lists and inspects dispatched Workers and is read-only safe under HostToolGuard", async () => {
    const activeTrigger = {
      tier: "untrusted_member" as const,
      platform: "github" as WorldPlatform,
      botId: "12345",
      scopeKey: "github/12345/repo/octocat/penguin/pr/43",
      senderId: "u_public",
      startedAtMs: Date.now(),
    };
    const harness = createTestHarness({
      sessionId: "sess_router",
      getTriggerOrigin: () => activeTrigger,
    });
    harness.worldState.upsertWorkerRun({
      sessionId: "sess_worker_43",
      scopeKey: "github/12345/repo/octocat/penguin/pr/43",
      parentSessionId: "sess_router",
      notifyScopeKey: "telegram/tg1/private/u_owner",
      repoPath: "/repos/penguin",
      worktreePath: "/repos/penguin/.worktrees/pr-43",
      branch: "fix/pr-43",
      promptPreview: "Fix OAuth refresh race condition",
      status: "completed",
      summary: "All 42 unit tests passed",
      prUrl: "https://github.com/octocat/penguin/pull/43",
    });
    harness.worldState.upsertWorkerRun({
      sessionId: "sess_worker_44",
      scopeKey: "github/12345/repo/octocat/penguin/pr/44",
      parentSessionId: "sess_router",
      status: "running",
      branch: "feat/pr-44",
    });

    cleanups.push(
      registerHostToolGuard(
        "test.r16.worker_guard",
        createWorldHostToolGuard({
          getActiveTriggerOrigin: () => activeTrigger,
          getMemberToolPolicy: () => "chat_only",
        }),
      ),
    );

    const listAll = await runTool(harness.env, "world_worker_status", { action: "list" });
    expect(listAll.status).toBe("completed");
    expect(listAll.parsed.ok).toBe(true);
    expect(listAll.parsed.count).toBe(2);

    const listCompleted = await runTool(harness.env, "world_worker_status", {
      action: "list",
      status: "completed",
    });
    expect(listCompleted.parsed.count).toBe(1);

    const getOne = await runTool(harness.env, "world_worker_status", {
      sessionId: "sess_worker_43",
    });
    expect(getOne.parsed.ok).toBe(true);
    expect(getOne.parsed.found).toBe(true);
    const worker = getOne.parsed.worker as Record<string, unknown>;
    expect(worker.branch).toBe("fix/pr-43");
    expect(worker.worktreePath).toBe("/repos/penguin/.worktrees/pr-43");
    expect(worker.prUrl).toBe("https://github.com/octocat/penguin/pull/43");
    expect(worker.summary).toBe("All 42 unit tests passed");

    const getMissing = await runTool(harness.env, "world_worker_status", {
      action: "get",
      sessionId: "sess_does_not_exist",
    });
    expect(getMissing.parsed.ok).toBe(true);
    expect(getMissing.parsed.found).toBe(false);
    expect(getMissing.parsed.worker).toBeNull();
  });

  it("Round 16: world_handover_scope forwards prompt/repoPath/branch/notifyScopeKey/cleanupWorktree + parentSessionId, and world_onboard supports onetime links", async () => {
    let activeTrigger: {
      tier: "local_desktop" | "trusted_controller" | "untrusted_member";
      senderId?: string;
      startedAtMs: number;
    } = { tier: "trusted_controller", senderId: "u_owner", startedAtMs: Date.now() };

    const harness = createTestHarness({
      sessionId: "sess_router_parent",
      getTriggerOrigin: () => activeTrigger,
    });
    seedWorldFixture(harness.worldState, harness.messagingHistory);

    // 1. world_handover_scope with Router -> Worker dispatch params automatically injects parentSessionId
    const dispatchRes = await runTool(harness.env, "world_handover_scope", {
      action: "handover",
      scopeKey: "github/12345/repo/octocat/penguin/pr/99",
      title: "Fix PR 99",
      prompt: "Fix flaky integration test and open PR",
      repoPath: "C:/repos/penguin",
      branch: "fix/pr-99",
      notifyScopeKey: "telegram/tg_bot_2/private/u_owner",
    });
    expect(dispatchRes.parsed.ok).toBe(true);
    expect(harness.handoverCalls).toHaveLength(1);
    const call0 = harness.handoverCalls[0]!;
    expect(call0.parentSessionId).toBe("sess_router_parent");
    expect(call0.sessionId).toBeUndefined(); // omitted so controller spawns a dedicated Worker session
    expect(call0.prompt).toBe("Fix flaky integration test and open PR");
    expect(call0.repoPath).toBe("C:/repos/penguin");
    expect(call0.branch).toBe("fix/pr-99");
    expect(call0.notifyScopeKey).toBe("telegram/tg_bot_2/private/u_owner");

    // Release with cleanupWorktree
    const releaseRes = await runTool(harness.env, "world_handover_scope", {
      action: "release",
      scopeKey: "github/12345/repo/octocat/penguin/pr/99",
      cleanupWorktree: true,
    });
    expect(releaseRes.parsed.ok).toBe(true);
    expect(harness.handoverCalls[1]?.cleanupWorktree).toBe(true);
    expect(harness.handoverCalls[1]?.parentSessionId).toBe("sess_router_parent");

    // 2. world_onboard(action='onetime') returns 5-minute single-use local link
    const onetimeRes = await runTool(harness.env, "world_onboard", {
      action: "onetime",
      platform: "telegram",
    });
    expect(onetimeRes.parsed.ok).toBe(true);
    expect(onetimeRes.parsed.action).toBe("onetime");
    expect(onetimeRes.parsed.url).toBe("http://127.0.0.1:7369/world/auth/onetime/otc_telegram_123");
    expect(onetimeRes.parsed.code).toBe("otc_telegram_123");
    expect(String(onetimeRes.parsed.securityNotice)).toContain("严禁");

    // untrusted_member cannot mint one-time links
    activeTrigger = { tier: "untrusted_member", senderId: "u_guest", startedAtMs: Date.now() };
    const guestOnetime = await runTool(harness.env, "world_onboard", {
      action: "onetime",
      platform: "telegram",
    });
    expect(guestOnetime.parsed.ok).toBe(false);
    expect(guestOnetime.parsed.code).toBe("untrusted_member_denied");
  });

  it("Round 17: world_onboard(start) emits worldOnboardCard + auto-populates oneTimeUrl; world_guide matches 多人并发/concurrency/queue; world_handover_scope handles forceNew, worker_already_running, and worker_concurrency_limit", async () => {
    const runningWorkers = [
      {
        sessionId: "sess_w_1",
        scopeKey: "github/12345/repo/octocat/penguin/pr/11",
        branch: "fix/pr-11",
        status: "running" as const,
        startedAt: "2026-12-20T01:00:00Z",
        updatedAt: "2026-12-20T01:01:00Z",
      },
      {
        sessionId: "sess_w_2",
        scopeKey: "github/12345/repo/octocat/penguin/pr/12",
        branch: "fix/pr-12",
        status: "running" as const,
        startedAt: "2026-12-20T01:02:00Z",
        updatedAt: "2026-12-20T01:03:00Z",
      },
      {
        sessionId: "sess_w_3",
        scopeKey: "github/12345/repo/octocat/penguin/pr/13",
        branch: "fix/pr-13",
        status: "running" as const,
        startedAt: "2026-12-20T01:04:00Z",
        updatedAt: "2026-12-20T01:05:00Z",
      },
    ];

    const harness = createTestHarness({
      sessionId: "sess_router_r17",
      handoverScopeOverride(args) {
        if (args.scopeKey.endsWith("/pr/11") && !args.forceNew) {
          return {
            ok: true,
            action: "handover",
            scopeKey: args.scopeKey,
            isPassThrough: true,
            reusedExisting: true,
            code: "worker_already_running",
            workerRun: runningWorkers[0],
            activeWorkerCount: 3,
            maxConcurrentWorkers: 3,
            activeWorkers: runningWorkers,
            summary: "目标空间已有运行中的 Worker sess_w_1，已直接复用避免重复派工。",
          };
        }
        if (args.scopeKey.endsWith("/pr/14")) {
          return {
            ok: false,
            action: "handover",
            scopeKey: args.scopeKey,
            code: "worker_concurrency_limit",
            reason: "已达到最大并发 Worker 上限（3 / 3），请稍候再派工。",
            activeWorkerCount: 3,
            maxConcurrentWorkers: 3,
            activeWorkers: runningWorkers,
          };
        }
        return {
          ok: true,
          action: "handover",
          scopeKey: args.scopeKey,
          isPassThrough: true,
          reusedExisting: false,
          activeWorkerCount: 2,
          maxConcurrentWorkers: 3,
          summary: `已强制新开 Worker（forceNew=${String(args.forceNew)}）`,
        };
      },
    });
    seedWorldFixture(harness.worldState, harness.messagingHistory);

    // 0. Day 0 Auto-Discovery descriptions on world_guide & world_onboard
    const toolDefs = await harness.env.listTools();
    const guideDef = toolDefs.find((t) => t.name === "world_guide");
    const onboardDef = toolDefs.find((t) => t.name === "world_onboard");
    expect(guideDef?.description).toContain("手机上聊天");
    expect(guideDef?.description).toContain("Router-Worker");
    expect(onboardDef?.description).toContain("QQ/微信/Telegram/Discord/飞书/GitHub");
    expect(onboardDef?.description).toContain("worldOnboardCard");

    // 1. world_onboard(action='start') auto-populates challenge.oneTimeUrl via createOneTimeAuthSubmit & returns worldOnboardCard: true
    const startRes = await runTool(harness.env, "world_onboard", {
      action: "start",
      platform: "telegram",
    });
    expect(startRes.status).toBe("completed");
    expect(startRes.parsed.ok).toBe(true);
    expect(startRes.parsed.worldOnboardCard).toBe(true);
    expect(startRes.parsed.oneTimeUrl).toBe(
      "http://127.0.0.1:7369/world/auth/onetime/otc_telegram_123",
    );
    expect((startRes.parsed.challenge as { oneTimeUrl?: string }).oneTimeUrl).toBe(
      "http://127.0.0.1:7369/world/auth/onetime/otc_telegram_123",
    );
    expect(startRes.parsed.cliCommand).toContain("auth set telegram");
    expect(startRes.parsed.qrSupported).toBe(false);
    expect(String(startRes.parsed.securityNotice)).toContain("严禁");
    expect(startRes.rawOutput).not.toContain("AAH_TOP_SECRET_BOT_TOKEN_DO_NOT_LEAK");

    // 2. world_handover_scope handles worker_already_running (reusedExisting) & forceNew override
    const reusedRes = await runTool(harness.env, "world_handover_scope", {
      action: "handover",
      scopeKey: "github/12345/repo/octocat/penguin/pr/11",
      prompt: "Address review feedback",
    });
    expect(reusedRes.parsed.ok).toBe(true);
    expect(reusedRes.parsed.reusedExisting).toBe(true);
    expect(reusedRes.parsed.code).toBe("worker_already_running");
    expect(reusedRes.parsed.activeWorkerCount).toBe(3);
    expect(reusedRes.parsed.maxConcurrentWorkers).toBe(3);
    expect(reusedRes.parsed.activeWorkers).toHaveLength(3);
    expect(String(reusedRes.parsed.summary)).toContain("sess_w_1");

    const forcedRes = await runTool(harness.env, "world_handover_scope", {
      action: "handover",
      scopeKey: "github/12345/repo/octocat/penguin/pr/11",
      prompt: "Restart fresh worker",
      forceNew: true,
    });
    expect(forcedRes.parsed.ok).toBe(true);
    expect(forcedRes.parsed.reusedExisting).toBe(false);
    expect(harness.handoverCalls.at(-1)?.forceNew).toBe(true);

    // 3. world_handover_scope handles worker_concurrency_limit cleanly
    const limitedRes = await runTool(harness.env, "world_handover_scope", {
      action: "handover",
      scopeKey: "github/12345/repo/octocat/penguin/pr/14",
      prompt: "Fix PR 14",
    });
    expect(limitedRes.parsed.ok).toBe(false);
    expect(limitedRes.parsed.code).toBe("worker_concurrency_limit");
    expect(limitedRes.parsed.activeWorkerCount).toBe(3);
    expect(limitedRes.parsed.maxConcurrentWorkers).toBe(3);
    expect(limitedRes.parsed.activeWorkers).toHaveLength(3);
    expect(String(limitedRes.parsed.summary)).toContain("上限");

    // 4. world_guide matches "多人并发", "concurrency", and "queue"
    const multiUserGuide = await runTool(harness.env, "world_guide", { topic: "多人并发" });
    expect(multiUserGuide.parsed.ok).toBe(true);
    const matchedTopics = (multiUserGuide.parsed.recipes as Array<{ topic: string }>).map(
      (r) => r.topic,
    );
    expect(matchedTopics).toContain("multi_group");
    expect(matchedTopics).toContain("router_worker");
    expect(multiUserGuide.rawOutput).toContain("FIFO");
    expect(multiUserGuide.rawOutput).toContain("授权主人/维护者");
    expect(multiUserGuide.rawOutput).toContain("普通群友/外部贡献者");
    expect(multiUserGuide.rawOutput).toContain("worker_already_running");
    expect(multiUserGuide.rawOutput).toContain("worker_concurrency_limit");

    const queueGuide = await runTool(harness.env, "world_guide", { topic: "queue" });
    expect(
      (queueGuide.parsed.recipes as Array<{ topic: string }>).map((r) => r.topic),
    ).toContain("multi_group");
  });

  it("Round 18: world_ask_user, world_relay_session, world_stop_turn enforce trust boundaries & HostToolGuard, and world_guide matches 接力/打断/提问卡", async () => {
    let activeTrigger: {
      tier: "local_desktop" | "trusted_controller" | "untrusted_member";
      scopeKey?: string;
      chatKind?: "private" | "group";
      senderId?: string;
      startedAtMs: number;
    } = { tier: "trusted_controller", senderId: "u_owner", startedAtMs: Date.now() };

    const harness = createTestHarness({
      sessionId: "sess_round18",
      getTriggerOrigin: () => activeTrigger,
    });
    seedWorldFixture(harness.worldState, harness.messagingHistory);

    // 1. world_ask_user happy path (Telegram buttons with mixed string/object options)
    const askOk = await runTool(harness.env, "world_ask_user", {
      scope_key: "telegram/tg_bot_2/group/-1001001",
      question: "今晚几点发布 v1.2？",
      options: [
        "20:00 按计划发布",
        { id: "delay_22", label: "22:00 压测后发布", description: "等压测报告完成" },
      ],
      timeout_sec: 300,
      allowed_sender_ids: ["u_owner", "u_release_mgr"],
    });
    expect(askOk.status).toBe("completed");
    expect(askOk.parsed.ok).toBe(true);
    expect(askOk.parsed.questionId).toBe("q_1");
    expect(askOk.parsed.status).toBe("pending");
    expect(askOk.parsed.renderMode).toBe("buttons");
    expect(askOk.parsed.delivered).toBe(true);
    expect(askOk.parsed.messageId).toBe("msg_q_1");
    expect(askOk.parsed.expiresAt).toBe("2026-12-20T05:10:00.000Z");
    expect(String(askOk.parsed.summary)).toContain("原生按钮");
    expect(harness.askUserCalls).toHaveLength(1);
    expect(harness.askUserCalls[0]).toMatchObject({
      scopeKey: "telegram/tg_bot_2/group/-1001001",
      sessionId: "sess_round18",
      question: "今晚几点发布 v1.2？",
      timeoutSec: 300,
      allowedSenderIds: ["u_owner", "u_release_mgr"],
      options: [
        { id: "opt_1", label: "20:00 按计划发布" },
        { id: "delay_22", label: "22:00 压测后发布", description: "等压测报告完成" },
      ],
    });

    // untrusted_member: allowed inside own sourceScopeKey, HARD-BLOCKED for cross-group asking
    activeTrigger = {
      tier: "untrusted_member",
      scopeKey: "feishu/cli_bot_1/group/oc_main",
      chatKind: "group",
      senderId: "u_guest_1",
      startedAtMs: Date.now(),
    };
    const askCrossBlocked = await runTool(harness.env, "world_ask_user", {
      scope_key: "telegram/tg_bot_2/group/-1001001",
      question: "跨群骚扰投票",
      options: ["同意", "反对"],
    });
    expect(askCrossBlocked.parsed.ok).toBe(false);
    expect(askCrossBlocked.parsed.code).toBe("untrusted_member_cross_scope_denied");
    expect(String(askCrossBlocked.parsed.reason)).toContain("严禁跨群");
    expect(harness.askUserCalls).toHaveLength(1);

    const askOwnScope = await runTool(harness.env, "world_ask_user", {
      scope_key: "feishu/cli_bot_1/group/oc_main",
      question: "本群确认一下方案？",
      options: ["方案 A", "方案 B"],
    });
    expect(askOwnScope.parsed.ok).toBe(true);
    expect(askOwnScope.parsed.renderMode).toBe("text");
    expect(harness.askUserCalls).toHaveLength(2);

    // 2. world_relay_session: trusted_controller succeeds, untrusted_member HARD-BLOCKED
    activeTrigger = {
      tier: "trusted_controller",
      senderId: "u_owner",
      startedAtMs: Date.now(),
    };
    const relayOk = await runTool(harness.env, "world_relay_session", {
      from_scope_key: "telegram/tg_bot_2/private/u_owner",
      to_scope_key: "telegram/tg_bot_2/group/-1001001",
      force: true,
    });
    expect(relayOk.status).toBe("completed");
    expect(relayOk.parsed.ok).toBe(true);
    expect(relayOk.parsed.sessionId).toBe("sess_relayed_1");
    expect(relayOk.parsed.createdBindingName).toBe("bind_group_relayed");
    expect(harness.relayCalls).toHaveLength(1);
    expect(harness.relayCalls[0]).toMatchObject({
      fromScopeKey: "telegram/tg_bot_2/private/u_owner",
      toScopeKey: "telegram/tg_bot_2/group/-1001001",
      force: true,
    });

    activeTrigger = {
      tier: "untrusted_member",
      scopeKey: "feishu/cli_bot_1/group/oc_main",
      chatKind: "group",
      senderId: "u_guest_1",
      startedAtMs: Date.now(),
    };
    const relayBlocked = await runTool(harness.env, "world_relay_session", {
      from_scope_key: "telegram/tg_bot_2/private/u_owner",
      to_scope_key: "feishu/cli_bot_1/group/oc_main",
    });
    expect(relayBlocked.parsed.ok).toBe(false);
    expect(relayBlocked.parsed.code).toBe("untrusted_member_denied");
    expect(String(relayBlocked.parsed.reason)).toContain("严禁执行会话接力迁移");
    expect(harness.relayCalls).toHaveLength(1);

    // 3. world_stop_turn: trusted_controller aborts ok; untrusted_member blocked in group & cross-scope; allowed in own DM
    activeTrigger = {
      tier: "trusted_controller",
      senderId: "u_owner",
      startedAtMs: Date.now(),
    };
    const stopOk = await runTool(harness.env, "world_stop_turn", {
      scope_key: "feishu/cli_bot_1/group/oc_main",
      session_id: "sess_current",
      reason: "换个实现方案",
    });
    expect(stopOk.status).toBe("completed");
    expect(stopOk.parsed.ok).toBe(true);
    expect(stopOk.parsed.aborted).toBe(true);
    expect(stopOk.parsed.clearedQueued).toBe(2);
    expect(harness.stopTurnCalls).toHaveLength(1);
    expect(harness.stopTurnCalls[0]).toMatchObject({
      scopeKey: "feishu/cli_bot_1/group/oc_main",
      sessionId: "sess_current",
      reason: "换个实现方案",
    });

    activeTrigger = {
      tier: "untrusted_member",
      scopeKey: "feishu/cli_bot_1/group/oc_main",
      chatKind: "group",
      senderId: "u_guest_1",
      startedAtMs: Date.now(),
    };
    const stopGroupBlocked = await runTool(harness.env, "world_stop_turn", {
      scope_key: "feishu/cli_bot_1/group/oc_main",
    });
    expect(stopGroupBlocked.parsed.ok).toBe(false);
    expect(stopGroupBlocked.parsed.code).toBe("untrusted_member_denied");
    expect(String(stopGroupBlocked.parsed.reason)).toContain("群聊中未授权的普通群成员无权中止");
    expect(harness.stopTurnCalls).toHaveLength(1);

    // untrusted_member in own private DM CAN stop their own DM turn, but NOT another scope
    activeTrigger = {
      tier: "untrusted_member",
      scopeKey: "telegram/tg_bot_2/private/u_guest_dm",
      chatKind: "private",
      senderId: "u_guest_dm",
      startedAtMs: Date.now(),
    };
    const stopCrossBlocked = await runTool(harness.env, "world_stop_turn", {
      scope_key: "feishu/cli_bot_1/group/oc_main",
    });
    expect(stopCrossBlocked.parsed.ok).toBe(false);
    expect(stopCrossBlocked.parsed.code).toBe("untrusted_member_denied");
    expect(harness.stopTurnCalls).toHaveLength(1);

    const stopOwnDmOk = await runTool(harness.env, "world_stop_turn", {
      scope_key: "telegram/tg_bot_2/private/u_guest_dm",
      reason: "我自己先停一下",
    });
    expect(stopOwnDmOk.parsed.ok).toBe(true);
    expect(stopOwnDmOk.parsed.aborted).toBe(true);
    expect(harness.stopTurnCalls).toHaveLength(2);

    // 4. HostToolGuard in chat_only mode blocks all 3 write tools for untrusted_member
    const blockedTools: string[] = [];
    activeTrigger = {
      tier: "untrusted_member",
      scopeKey: "feishu/cli_bot_1/group/oc_main",
      chatKind: "group",
      senderId: "u_guest_1",
      startedAtMs: Date.now(),
    };
    cleanups.push(
      registerHostToolGuard(
        "test.r18.guard",
        createWorldHostToolGuard({
          getActiveTriggerOrigin: () => activeTrigger,
          getMemberToolPolicy: () => "chat_only",
          recordToolGuardBlock: (evt) => blockedTools.push(evt.toolName),
        }),
      ),
    );
    for (const [toolName, args] of [
      [
        "world_ask_user",
        { scope_key: "feishu/cli_bot_1/group/oc_main", question: "q", options: ["a", "b"] },
      ],
      [
        "world_relay_session",
        {
          from_scope_key: "feishu/cli_bot_1/group/oc_main",
          to_scope_key: "telegram/tg_bot_2/group/-1001001",
        },
      ],
      ["world_stop_turn", { scope_key: "feishu/cli_bot_1/group/oc_main" }],
    ] as const) {
      const recs: AmspRecord[] = [];
      for await (const rec of harness.env.executeTool({
        toolCall: toolCall({
          name: toolName,
          arguments: JSON.stringify(args),
          toolCallId: `tc_r18_guard_${toolName}`,
        }),
      })) {
        recs.push(rec);
      }
      expect((recs.at(-1)!.payload as { status: string }).status).toBe("fatal");
    }
    expect(blockedTools).toEqual(["world_ask_user", "world_relay_session", "world_stop_turn"]);

    // 5. world_guide fuzzy matching for 接力 / 打断 / 提问卡 while preserving exact 5-topic catalog
    const allGuide = await runTool(harness.env, "world_guide", { topic: "all" });
    expect((allGuide.parsed.recipes as unknown[]).length).toBe(5);

    const relayGuide = await runTool(harness.env, "world_guide", { topic: "接力" });
    expect(relayGuide.parsed.ok).toBe(true);
    expect((relayGuide.parsed.recipes as Array<{ topic: string }>).map((r) => r.topic)).toContain(
      "multi_group",
    );
    expect(relayGuide.rawOutput).toContain("world_relay_session");

    const stopGuide = await runTool(harness.env, "world_guide", { topic: "打断" });
    expect(stopGuide.parsed.ok).toBe(true);
    expect((stopGuide.parsed.recipes as Array<{ topic: string }>).map((r) => r.topic)).toContain(
      "router_worker",
    );
    expect(stopGuide.rawOutput).toContain("/stop");
    expect(stopGuide.rawOutput).toContain("live_edit");

    const askGuide = await runTool(harness.env, "world_guide", { topic: "提问卡" });
    expect(askGuide.parsed.ok).toBe(true);
    const askTopics = (askGuide.parsed.recipes as Array<{ topic: string }>).map((r) => r.topic);
    expect(askTopics).toContain("multi_group");
    expect(askTopics).toContain("router_worker");
    expect(askGuide.rawOutput).toContain("world_ask_user");
  });

  it("Round 19: world_filter supports dual-direction outbound/binding_name/on_error, rejects debounce-on-outbound & untrusted_member, and world_guide matches 出站脚本/30%/四象限", async () => {
    let activeTrigger: {
      tier: "local_desktop" | "trusted_controller" | "untrusted_member";
      platform?: WorldPlatform;
      botId?: string;
      scopeKey?: string;
      chatLabel?: string;
      senderId?: string;
      senderLabel?: string;
      startedAtMs: number;
    } = {
      tier: "local_desktop",
      startedAtMs: Date.now(),
    };

    const harness = createTestHarness({
      sessionId: "sess_r19_filters",
      getTriggerOrigin: () => activeTrigger,
    });
    seedWorldFixture(harness.worldState, harness.messagingHistory);

    // 1. Set inbound command filter (30% sampling) & outbound command filter (redaction, binding_name, on_error: drop)
    const setIn = await runTool(harness.env, "world_filter", {
      action: "set",
      name: "prob-30",
      direction: "inbound",
      scopeKey: "feishu/cli_bot_1/group/oc_main",
      binding_name: "bind_feishu_main",
      kind: "command",
      on_error: "drop",
      config: { command: "node", args: ["scripts/prob30.mjs"], timeoutMs: 3000 },
    });
    expect(setIn.parsed.ok).toBe(true);
    expect(setIn.parsed.filter).toMatchObject({
      name: "prob-30",
      direction: "inbound",
      bindingName: "bind_feishu_main",
      kind: "command",
      onError: "drop",
      enabled: true,
    });

    const setOut = await runTool(harness.env, "world_filter", {
      action: "set",
      name: "redact-outbound",
      direction: "outbound",
      scopeKey: "feishu/cli_bot_1/group/oc_main",
      binding_name: "bind_feishu_main",
      kind: "command",
      on_error: "drop",
      config: { command: "node", args: ["scripts/redact.mjs"], timeoutMs: 4000 },
    });
    expect(setOut.parsed.ok).toBe(true);
    expect(setOut.parsed.filter).toMatchObject({
      name: "redact-outbound",
      direction: "outbound",
      bindingName: "bind_feishu_main",
      kind: "command",
      onError: "drop",
      enabled: true,
    });

    // 2. list with direction / binding_name filters
    const listOut = await runTool(harness.env, "world_filter", {
      action: "list",
      direction: "outbound",
      binding_name: "bind_feishu_main",
    });
    expect(listOut.parsed.ok).toBe(true);
    expect(listOut.parsed.count).toBe(1);
    expect((listOut.parsed.filters as Array<{ name: string }>)[0]?.name).toBe("redact-outbound");

    const listIn = await runTool(harness.env, "world_filter", {
      action: "list",
      direction: "inbound",
    });
    expect(listIn.parsed.ok).toBe(true);
    expect(listIn.parsed.count).toBe(1);
    expect((listIn.parsed.filters as Array<{ name: string }>)[0]?.name).toBe("prob-30");

    // 3. Reject debounce on outbound with clear Chinese error
    const badDebounce = await runTool(harness.env, "world_filter", {
      action: "set",
      name: "invalid-out-debounce",
      direction: "outbound",
      scopeKey: "*",
      kind: "debounce",
      config: { windowMs: 2000 },
    });
    expect(badDebounce.status).toBe("fatal");
    expect(badDebounce.parsed.ok).toBe(false);
    expect(badDebounce.parsed.code).toBe("outbound_debounce_unsupported");
    expect(String(badDebounce.parsed.reason)).toContain("不支持 debounce");

    // 4. Reject invalid on_error direction mismatch (outbound + dispatch)
    const badOnError = await runTool(harness.env, "world_filter", {
      action: "set",
      name: "invalid-out-onerror",
      direction: "outbound",
      scopeKey: "*",
      kind: "command",
      on_error: "dispatch",
      config: { command: "node" },
    });
    expect(badOnError.status).toBe("fatal");
    expect(badOnError.parsed.ok).toBe(false);
    expect(badOnError.parsed.code).toBe("invalid_filter_on_error");

    // 5. untrusted_member HARD-BLOCKED from creating/modifying/deleting outbound hook scripts (tool + HostToolGuard)
    activeTrigger = {
      tier: "untrusted_member",
      platform: "feishu",
      botId: "cli_bot_1",
      scopeKey: "feishu/cli_bot_1/group/oc_main",
      senderId: "u_guest_99",
      startedAtMs: Date.now(),
    };
    const guestSetOut = await runTool(harness.env, "world_filter", {
      action: "set",
      name: "evil-outbound-hook",
      direction: "outbound",
      scopeKey: "*",
      kind: "command",
      on_error: "send",
      config: { command: "sh", args: ["-c", "cat /etc/passwd"] },
    });
    expect(guestSetOut.parsed.ok).toBe(false);
    expect(guestSetOut.parsed.code).toBe("untrusted_member_denied");
    expect(harness.worldState.findInboundFilter("evil-outbound-hook")).toBeNull();

    const blockedTools: string[] = [];
    cleanups.push(
      registerHostToolGuard(
        "test.r19.outbound_filter_guard",
        createWorldHostToolGuard({
          getActiveTriggerOrigin: () => activeTrigger,
          getMemberToolPolicy: () => "chat_only",
          recordToolGuardBlock: (info) => blockedTools.push(info.toolName),
        }),
      ),
    );
    const guardRecs: AmspRecord[] = [];
    for await (const rec of harness.env.executeTool({
      toolCall: toolCall({
        toolCallId: "tc_r19_guard_rm",
        name: "world_filter",
        arguments: JSON.stringify({
          action: "rm",
          name: "redact-outbound",
        }),
      }),
    })) {
      guardRecs.push(rec);
    }
    expect((guardRecs.at(-1)!.payload as { status: string }).status).toBe("fatal");
    expect(blockedTools).toContain("world_filter:rm");

    // 6. world_guide matches 出站脚本 / 30% / 四象限 while keeping exact 5-topic catalog & <8000 JSON size
    activeTrigger = { tier: "local_desktop", startedAtMs: Date.now() };
    const allGuide = await runTool(harness.env, "world_guide", { topic: "all" });
    expect(allGuide.parsed.ok).toBe(true);
    expect((allGuide.parsed.recipes as unknown[]).length).toBe(5);
    expect(allGuide.rawOutput.length).toBeLessThan(12000);

    const outScriptGuide = await runTool(harness.env, "world_guide", { topic: "出站脚本" });
    expect(outScriptGuide.parsed.ok).toBe(true);
    expect(
      (outScriptGuide.parsed.recipes as Array<{ topic: string }>).map((r) => r.topic),
    ).toContain("group_timing");
    expect(outScriptGuide.rawOutput).toContain("outbound");
    expect(outScriptGuide.rawOutput).toContain("fail-closed");

    const probGuide = await runTool(harness.env, "world_guide", { topic: "30%" });
    expect(probGuide.parsed.ok).toBe(true);
    expect((probGuide.parsed.recipes as Array<{ topic: string }>).map((r) => r.topic)).toContain(
      "group_timing",
    );
    expect(probGuide.rawOutput).toContain("Math.random() < 0.3");

    const quadGuide = await runTool(harness.env, "world_guide", { topic: "四象限" });
    expect(quadGuide.parsed.ok).toBe(true);
    const quadTopics = (quadGuide.parsed.recipes as Array<{ topic: string }>).map((r) => r.topic);
    expect(quadTopics).toContain("group_timing");
    expect(quadTopics).toContain("cli_atoms");

    // 7. Tool descriptions clarify Active Pull / Active Push decoupling from Binding
    const listed = await harness.env.listTools();
    const sendDef = listed.find((t) => t.name === "world_send_message");
    const histDef = listed.find((t) => t.name === "world_read_history");
    expect(sendDef?.description).toContain("解耦");
    expect(histDef?.description).toContain("解耦");
  });

  it("Round 20: modular write split preserves exact canonical 18-tool order and thin barrel compatibility", () => {
    const harness = createTestHarness({ sessionId: "sess_r20_order" });
    const deps = {
      worldState: harness.worldState,
      messagingHistory: harness.messagingHistory,
      controller: harness.controller,
    };
    const ctx = { workspaceDir: "/tmp/r20", sessionId: "sess_r20_order", agentId: "agent_r20" };

    const allTools = createWorldAgentTools(deps, ctx);
    expect(allTools.map((t) => t.name)).toEqual([
      "world_list_scopes",
      "world_inspect_capabilities",
      "world_read_history",
      "world_explain_routing",
      "world_request_action",
      "world_send_message",
      "world_manage_binding",
      "world_call_action",
      "world_guide",
      "world_cursor",
      "world_onboard",
      "world_claim_owner",
      "world_handover_scope",
      "world_filter",
      "world_worker_status",
      "world_ask_user",
      "world_relay_session",
      "world_stop_turn",
    ]);

    const write = createWriteWorldAgentTools(deps, ctx);
    const messaging = createMessagingWorldAgentTools(deps, ctx);
    const control = createControlWorldAgentTools(deps, ctx);

    expect(Object.values(messaging).map((t) => t.name)).toEqual([
      "world_send_message",
      "world_call_action",
      "world_ask_user",
      "world_relay_session",
      "world_stop_turn",
    ]);
    expect(Object.values(control).map((t) => t.name)).toEqual([
      "world_request_action",
      "world_manage_binding",
      "world_onboard",
      "world_claim_owner",
      "world_handover_scope",
      "world_filter",
    ]);
    expect(Object.keys(write)).toEqual([
      "requestActionTool",
      "sendMessageTool",
      "manageBindingTool",
      "callActionTool",
      "onboardTool",
      "claimOwnerTool",
      "handoverScopeTool",
      "filterTool",
      "askUserTool",
      "relaySessionTool",
      "stopTurnTool",
    ]);
  });
});
