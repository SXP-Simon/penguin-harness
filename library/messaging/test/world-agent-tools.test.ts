/**
 * Unit & integration tests for the `packages/core` Host Tools seam (`registerHostToolsProvider` +
 * `Environment.listTools()` / `toolPermission()` / `executeTool()`) and the 6 controlled World
 * Agent tools (`world-agent-tools.ts`).
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  Environment,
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
  getSetupGuides,
} from "../src/world-capabilities.js";
import {
  createWorldAgentTools,
  type WorldAgentToolsController,
  type WorldProactiveSendResult,
} from "../src/world-agent-tools.js";
import type {
  WorldApprovalRecord,
  WorldDeliveryRecord,
  WorldOutboxReceipt,
  WorldPlatform,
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
} = {}) {
  const stores = makeStores();
  const worldState = wire(WorldStateRepo, { db: stores.db });
  const messagingHistory = wire(MessagingHistoryRepo, { db: stores.db });

  const proactiveCalls: Array<{
    scopeKey: string;
    text: string;
    sessionId?: string;
    markdown?: boolean;
  }> = [];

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
      if (binding.back !== "send") {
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

  return { worldState, messagingHistory, controller, env, unregister, proactiveCalls };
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
    ]);

    // Permissions match exact read/write governance
    expect(env.toolPermission("world_list_scopes")).toBe("r");
    expect(env.toolPermission("world_inspect_capabilities")).toBe("r");
    expect(env.toolPermission("world_read_history")).toBe("r");
    expect(env.toolPermission("world_explain_routing")).toBe("r");
    expect(env.toolPermission("world_request_action")).toBe("rw");
    expect(env.toolPermission("world_send_message")).toBe("rw");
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
    expect(matrix.find((m) => m.key === "send")?.status).toBe("locked");
    expect(matrix.find((m) => m.key === "send")?.unlockHint).toBeTruthy();
    expect(matrix.find((m) => m.key === "local_history")?.status).toBe("locked");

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
});
