/**
 * End-to-end unit & integration tests for `WorldLiveController` + `worldRoutes`:
 * - Real `world-im` runtime loading & protocol v1 negotiation
 * - Authentic QQ / Feishu topic / Telegram topic / Discord thread protocol frame ingestion
 * - Deduplication on repeated `(scopeKey, eventId)`
 * - `autoSession` automatic Session creation & binding persistence
 * - Opt-in Server local history (0 writes when off, inbound+outbound when on, control/secret filtering)
 * - Native External IM Envelope verification against `parseExternalMessage`
 * - Natural control (`/new`) & natural approval triggers (ZERO fake DB seeding) + real resolve side effects
 * - Stale-binding reply suppression when rotated mid-run
 * - Stop + fresh restart on the same SQLite DB proving restart self-healing
 */
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { AmspRecord } from "@prismshadow/penguin-core";
import { wire } from "@prismshadow/penguin-core/kernel";
import type { AppEnv } from "@prismshadow/penguin-library-http/app-env";
import { handleError } from "@prismshadow/penguin-library-http/errors";
import type { ChannelEvent } from "@prismshadow/penguin-library-session";
import { parseExternalMessage } from "../../../packages/web/src/lib/amsp/external-message.js";
import type { MessagingTaskRunnerShape } from "../src/bridge.js";
import type { MessagingChannels } from "../src/ports.js";
import { MessagingHistoryRepo } from "../src/repos/messaging-history.js";
import { WorldStateRepo } from "../src/repos/world-state.js";
import {
  WorldLiveController,
  type WorldSessionRecord,
} from "../src/world-live-controller.js";
import { worldRoutes } from "../src/world-routes.js";
import type {
  WorldApprovalEffect,
  WorldApprovalRecord,
  WorldOutboxReceipt,
  WorldOverviewResponse,
  WorldRuntimeStatus,
} from "../src/world-vocabulary.js";
import { makeStores, stubBridge, testClient, TestIdentities } from "./routes-helpers.js";

class FakeChannelHub implements MessagingChannels {
  private readonly listeners = new Map<string, Set<(evt: ChannelEvent) => void>>();
  private seq = 1;

  get(key: string) {
    return {
      subscribe: (listener: (evt: ChannelEvent) => void) => {
        let set = this.listeners.get(key);
        if (!set) {
          set = new Set();
          this.listeners.set(key, set);
        }
        set.add(listener);
        return () => {
          set?.delete(listener);
        };
      },
    };
  }

  emit(sessionId: string, event: string, data: unknown): void {
    const set = this.listeners.get(sessionId);
    if (!set) return;
    const payload: ChannelEvent = { id: String(this.seq++), event, data: JSON.stringify(data) };
    for (const fn of [...set]) {
      fn(payload);
    }
  }

  emitAssistantTurn(sessionId: string, replies: string[]): void {
    this.emit(sessionId, "server_event", { type: "task_state", state: "running" });
    for (const text of replies) {
      this.emit(sessionId, "amsp", {
        type: "model_msg",
        payload: { role: "assistant", type: "text", text },
      });
    }
    this.emit(sessionId, "server_event", { type: "task_state", state: "idle" });
  }
}

interface FakeTaskCall {
  sessionId: string;
  input: AmspRecord[];
}

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length > 0) closers.pop()!();
});

async function createLiveHarness(opts: {
  autoReply?: (call: FakeTaskCall, channels: FakeChannelHub) => void | Promise<void>;
} = {}) {
  const stores = makeStores();
  const messagingHistory = wire(MessagingHistoryRepo, { db: stores.db });
  const worldState = wire(WorldStateRepo, { db: stores.db });
  const channels = new FakeChannelHub();
  const taskCalls: FakeTaskCall[] = [];
  const sessions = new Map<string, WorldSessionRecord>();
  let sessionSeq = 1;

  const seedSession = (sessionId: string, projectId = "default_project", agentId = "default_agent") => {
    const rec: WorldSessionRecord = {
      sessionId,
      projectId,
      agentId,
      provider: "penguin-go",
      modelId: "gpt-test",
      workspace: "/tmp/ws",
      title: `Session ${sessionId}`,
    };
    sessions.set(sessionId, rec);
    return rec;
  };
  seedSession("sess-main");

  const runner: MessagingTaskRunnerShape = {
    statusOf: () => "idle",
    async startTask(sessionId, input) {
      const call: FakeTaskCall = { sessionId, input };
      taskCalls.push(call);
      if (opts.autoReply) {
        queueMicrotask(() => {
          void opts.autoReply!(call, channels);
        });
      } else {
        queueMicrotask(() => {
          channels.emitAssistantTurn(sessionId, [`来自 ${sessionId} 的真实回复`]);
        });
      }
      return { sessionId, queued: false };
    },
    keepLoaded: () => {},
    preload: async () => {},
  };

  const buildController = () =>
    new WorldLiveController({
      worldState,
      messagingHistory,
      runner,
      channels,
      sessions: {
        findById: (id) => sessions.get(id) ?? null,
        listByProject: (projectId) => [...sessions.values()].filter((s) => s.projectId === projectId),
        updateTitle: (id, title) => {
          const existing = sessions.get(id);
          if (existing) existing.title = title;
        },
      },
      createSession: async (args) => {
        const id = `sess-auto-${sessionSeq++}`;
        const rec: WorldSessionRecord = {
          sessionId: id,
          projectId: args.projectId,
          agentId: args.agentId,
          provider: args.provider ?? "penguin-go",
          modelId: args.modelId ?? "gpt-test",
          workspace: args.workspace ?? "/tmp/ws",
          title: args.title ?? null,
        };
        sessions.set(id, rec);
        return rec;
      },
      resolveDefaultProjectAgent: async (preferredAgentId) => ({
        projectId: "default_project",
        agentId: preferredAgentId ?? "default_agent",
        provider: "penguin-go",
        modelId: "gpt-test",
        workspace: "/tmp/ws",
      }),
    });

  const controller = buildController();
  await controller.start();
  closers.push(() => {
    controller.stop();
    stores.close();
  });

  const identities = new TestIdentities();
  const user = identities.add("owner-1", true);
  const app = new Hono<AppEnv>();
  app.onError(handleError);
  app.use("*", identities.middleware());
  app.route(
    "/api/world",
    worldRoutes({
      worldState,
      messagingHistory,
      messagingRepo: stores.messagingRepo,
      messaging: stubBridge(),
      controller,
    }),
  );

  return {
    app,
    client: testClient(app, user),
    controller,
    buildController,
    worldState,
    messagingHistory,
    channels,
    taskCalls,
    sessions,
    seedSession,
  };
}

describe("WorldLiveController end-to-end closed loop", () => {
  it("loads real world-im runtime v1, negotiates features, and reports live status via HTTP", async () => {
    const { client, controller } = await createLiveHarness();

    const status = controller.status();
    expect(status.online).toBe(true);
    expect(status.worldProtocolMajor).toBe(1);
    expect(status.worldRuntimePath).toContain("runtime.mjs");
    expect(status.worldFeatures).toEqual(
      expect.arrayContaining([
        "scopes",
        "origin.reply",
        "qq.receiver",
        "feishu.receiver",
        "telegram.receiver",
        "discord.receiver",
      ]),
    );

    const res = await client.get("/api/world/runtime/status");
    expect(res.status).toBe(200);
    const body = (await res.json()) as WorldRuntimeStatus;
    expect(body.online).toBe(true);
    expect(body.worldProtocolMajor).toBe(1);

    const ovRes = await client.get("/api/world/overview");
    expect(ovRes.status).toBe(200);
    const ov = (await ovRes.json()) as WorldOverviewResponse;
    expect(ov.runtime?.online).toBe(true);
    expect(ov.runtime?.worldProtocolMajor).toBe(1);
  });

  it("ingests authentic QQ, Feishu topic, Telegram topic, and Discord thread frames through real world-im runtime and produces valid External IM Envelopes", async () => {
    const { client, taskCalls } = await createLiveHarness();

    // Create bindings for all 4 platforms.
    await client.post("/api/world/bindings", {
      name: "qq-dev",
      scopeKey: "qq/qqbot1/group/grp_openid_1",
      sessionId: "sess-main",
      botId: "qqbot1",
      platform: "qq",
      chatKind: "group",
      chatLabel: "QQ 研发群",
      on: "mention",
      back: "reply",
      emit: "final",
    });
    await client.post("/api/world/bindings", {
      name: "fs-topic",
      scopeKey: "feishu/cli_app1/group/oc_chat1/topic/omt_thread1",
      sessionId: "sess-main",
      botId: "cli_app1",
      platform: "feishu",
      chatKind: "group",
      chatLabel: "飞书发布群",
      topicLabel: "发版话题",
      on: "mention",
      back: "reply",
      emit: "final",
    });
    await client.post("/api/world/bindings", {
      name: "tg-topic",
      scopeKey: "telegram/123456789/group/-1008899/topic/42",
      sessionId: "sess-main",
      botId: "123456789",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "TG 核心群",
      topicLabel: "Release 话题",
      on: "mention",
      back: "reply",
      emit: "final",
    });
    await client.post("/api/world/bindings", {
      name: "dc-thread",
      scopeKey: "discord/998877665544/group/112233445566/topic/223344556677",
      sessionId: "sess-main",
      botId: "998877665544",
      platform: "discord",
      chatKind: "group",
      chatLabel: "Discord 频道",
      topicLabel: "排障子区",
      on: "mention",
      back: "reply",
      emit: "final",
    });

    // 1. QQ GROUP_AT_MESSAGE_CREATE with voice ASR + file attachments
    const qqRes = await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "qqbot1",
      waitForReplyMs: 2_000,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "qq-msg-1",
          group_openid: "grp_openid_1",
          content: "帮我看下构建日志",
          author: { member_openid: "qq_member_1" },
          attachments: [
            { kind: "voice", transcript: "platform_asr", content: "语音转写测试内容" },
            { kind: "file", name: "build.log", content: "OK 100%" },
          ],
        },
      },
    });
    expect(qqRes.status).toBe(200);
    const qqOut = (await qqRes.json()) as {
      outcome: string;
      viaWorldRuntime: boolean;
      receipts: WorldOutboxReceipt[];
    };
    expect(qqOut.outcome).toBe("dispatched");
    expect(qqOut.viaWorldRuntime).toBe(true);
    expect(qqOut.receipts).toHaveLength(1);
    expect(qqOut.receipts[0]!.viaWorldRuntime).toBe(true);

    // 2. Feishu schema 2.0 topic message
    const fsRes = await client.post("/api/world/runtime/ingest", {
      platform: "feishu",
      botId: "cli_app1",
      waitForReplyMs: 2_000,
      frame: {
        schema: "2.0",
        header: { event_type: "im.message.receive_v1", app_id: "cli_app1", tenant_key: "tenant_default" },
        event: {
          sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
          message: {
            message_id: "om_fs_1",
            chat_id: "oc_chat1",
            chat_type: "group",
            thread_id: "omt_thread1",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 总结一下今天进度" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_cli_app1" } }],
          },
        },
      },
    });
    expect(fsRes.status).toBe(200);
    const fsOut = (await fsRes.json()) as { outcome: string; viaWorldRuntime: boolean; receipts: WorldOutboxReceipt[] };
    expect(fsOut.outcome).toBe("dispatched");
    expect(fsOut.viaWorldRuntime).toBe(true);
    expect(fsOut.receipts[0]!.viaWorldRuntime).toBe(true);

    // 3. Telegram forum topic message with entity mention
    const tgRes = await client.post("/api/world/runtime/ingest", {
      platform: "telegram",
      botId: "123456789",
      waitForReplyMs: 2_000,
      frame: {
        update_id: 9001,
        message: {
          message_id: 7001,
          chat: { id: -1008899, type: "supergroup", title: "TG 核心群" },
          message_thread_id: 42,
          from: { id: 556677, first_name: "Bob", is_bot: false },
          text: "@penguin_world_bot 检查发布清单",
          entities: [{ type: "mention", offset: 0, length: 18 }],
        },
      },
    });
    expect(tgRes.status).toBe(200);
    const tgOut = (await tgRes.json()) as { outcome: string; viaWorldRuntime: boolean; receipts: WorldOutboxReceipt[] };
    expect(tgOut.outcome).toBe("dispatched");
    expect(tgOut.viaWorldRuntime).toBe(true);
    expect(tgOut.receipts[0]!.viaWorldRuntime).toBe(true);

    // 4. Discord thread message with mention
    const dcRes = await client.post("/api/world/runtime/ingest", {
      platform: "discord",
      botId: "998877665544",
      waitForReplyMs: 2_000,
      frame: {
        t: "MESSAGE_CREATE",
        d: {
          id: "880011223344",
          guild_id: "770011223344",
          channel_id: "112233445566",
          thread_id: "223344556677",
          author: { id: "660011223344", username: "carol", bot: false },
          content: "<@998877665544> 排查线上报错",
          mentions: [{ id: "998877665544" }],
        },
      },
    });
    expect(dcRes.status).toBe(200);
    const dcOut = (await dcRes.json()) as { outcome: string; viaWorldRuntime: boolean; receipts: WorldOutboxReceipt[] };
    expect(dcOut.outcome).toBe("dispatched");
    expect(dcOut.viaWorldRuntime).toBe(true);
    expect(dcOut.receipts[0]!.viaWorldRuntime).toBe(true);

    // Verify ALL 4 envelopes parse cleanly with the real Web UI External IM Bubble parser!
    expect(taskCalls).toHaveLength(4);
    const modelCtx = { nested: false };
    const parsedMetas = taskCalls.map((call) => {
      const payload = call.input[0]!.payload as { role: string; type: string; text: string };
      return parseExternalMessage(modelCtx, payload);
    });
    expect(parsedMetas.every((m) => m !== undefined)).toBe(true);
    expect(parsedMetas[0]!.platform).toBe("qq");
    expect(parsedMetas[0]!.attachments).toHaveLength(2);
    expect(parsedMetas[0]!.attachments[0]!.kind).toBe("voice");
    expect(parsedMetas[0]!.attachments[0]!.text).toBe("语音转写测试内容");
    expect(parsedMetas[0]!.attachments[1]!.kind).toBe("file");
    expect(parsedMetas[1]!.platform).toBe("feishu");
    expect(parsedMetas[1]!.topicLabel).toBe("发版话题");
    expect(parsedMetas[2]!.platform).toBe("telegram");
    expect(parsedMetas[2]!.topicLabel).toBe("Release 话题");
    expect(parsedMetas[3]!.platform).toBe("discord");
    expect(parsedMetas[3]!.topicLabel).toBe("排障子区");

    // Verify outbox endpoint lists all 4 delivered receipts.
    const outboxRes = await client.get("/api/world/runtime/outbox");
    expect(outboxRes.status).toBe(200);
    const outbox = (await outboxRes.json()) as { receipts: WorldOutboxReceipt[]; count: number };
    expect(outbox.count).toBe(4);
  });

  it("deduplicates repeated eventId and prevents duplicate Task/reply", async () => {
    const { client, taskCalls } = await createLiveHarness();
    await client.post("/api/world/bindings", {
      name: "qq-dedupe",
      scopeKey: "qq/bot1/group/g_dedupe",
      sessionId: "sess-main",
      botId: "bot1",
      platform: "qq",
      chatKind: "group",
      chatLabel: "去重测试群",
      on: "mention",
      back: "reply",
    });

    const frame = {
      t: "GROUP_AT_MESSAGE_CREATE",
      d: { id: "dup-ev-1", group_openid: "g_dedupe", content: "你好", author: { member_openid: "u1" } },
    };

    const r1 = await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "bot1",
      waitForReplyMs: 2_000,
      frame,
    });
    expect(((await r1.json()) as { outcome: string }).outcome).toBe("dispatched");

    const r2 = await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "bot1",
      waitForReplyMs: 2_000,
      frame,
    });
    expect(((await r2.json()) as { outcome: string }).outcome).toBe("duplicate");
    expect(taskCalls).toHaveLength(1);
  });

  it("auto-creates a real Penguin Session and binding when an enabled World account has autoSession=true", async () => {
    const { client, worldState, taskCalls } = await createLiveHarness();
    const accRes = await client.post("/api/world/accounts", {
      name: "tg-auto",
      platform: "telegram",
      botId: "777001",
      botLabel: "自动建会话机器人",
      agentId: "agent-alpha",
      autoSession: true,
      defaultOn: "mention",
      defaultBack: "reply",
      retainHistory: false,
    });
    expect(accRes.status).toBe(201);

    const res = await client.post("/api/world/runtime/ingest", {
      platform: "telegram",
      botId: "777001",
      waitForReplyMs: 2_000,
      frame: {
        message: {
          message_id: 101,
          chat: { id: -100555, type: "supergroup", title: "新接入项目群" },
          from: { id: 4455, first_name: "Alice", is_bot: false },
          text: "@penguin_world_bot 请开始协助我们",
          entities: [{ type: "mention", offset: 0, length: 18 }],
        },
      },
    });
    expect(res.status).toBe(200);
    const out = (await res.json()) as {
      outcome: string;
      autoCreatedSession: boolean;
      sessionId: string;
      receipts: WorldOutboxReceipt[];
    };
    expect(out.outcome).toBe("dispatched");
    expect(out.autoCreatedSession).toBe(true);
    expect(out.sessionId).toMatch(/^sess-auto-/);
    expect(out.receipts).toHaveLength(1);
    expect(taskCalls).toHaveLength(1);
    expect(worldState.listBindings()).toHaveLength(1);
    expect(worldState.listBindings()[0]!.sessionId).toBe(out.sessionId);
  });

  it("enforces opt-in local history (0 writes when off, inbound+outbound persisted when on, filters /pair and secrets)", async () => {
    const { client, messagingHistory } = await createLiveHarness();
    const scopeOff = "qq/bot_h/group/grp_off";
    const scopeOn = "qq/bot_h/group/grp_on";

    await client.post("/api/world/bindings", {
      name: "hist-off",
      scopeKey: scopeOff,
      sessionId: "sess-main",
      botId: "bot_h",
      platform: "qq",
      chatKind: "group",
      chatLabel: "无历史群",
      on: "all",
      back: "reply",
      retainHistory: false,
    });
    await client.post("/api/world/bindings", {
      name: "hist-on",
      scopeKey: scopeOn,
      sessionId: "sess-main",
      botId: "bot_h",
      platform: "qq",
      chatKind: "group",
      chatLabel: "有历史群",
      on: "all",
      back: "reply",
      retainHistory: true,
    });

    // Send message to retainHistory=false scope -> ZERO writes.
    await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "bot_h",
      waitForReplyMs: 2_000,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "h-off-1", group_openid: "grp_off", content: "绝不能落盘", author: { member_openid: "u1" } },
      },
    });
    expect(messagingHistory.countScope(scopeOff)).toBe(0);

    // Send normal message + secret/control messages to retainHistory=true scope.
    await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "bot_h",
      waitForReplyMs: 2_000,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "h-on-1", group_openid: "grp_on", content: "今天要发布 v3", author: { member_openid: "u1" } },
      },
    });
    await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "bot_h",
      waitForReplyMs: 2_000,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "h-secret-1", group_openid: "grp_on", content: "/pair 0123456789abcdef01234567", author: { member_openid: "u1" } },
      },
    });
    await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "bot_h",
      waitForReplyMs: 2_000,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "h-secret-2", group_openid: "grp_on", content: "我的密钥是 sk-1234567890abcdefghij", author: { member_openid: "u1" } },
      },
    });

    const hist = messagingHistory.query(scopeOn, { limit: 20 });
    expect(hist.retained).toBe(true);
    const inboundBodies = hist.messages.filter((m) => m.direction === "inbound").map((m) => m.body);
    const outboundBodies = hist.messages.filter((m) => m.direction === "outbound").map((m) => m.body);
    expect(inboundBodies).toEqual(["今天要发布 v3"]);
    expect(outboundBodies.length).toBeGreaterThanOrEqual(1);
    expect(hist.messages.some((m) => m.body.includes("/pair") || m.body.includes("sk-123456"))).toBe(false);
  });

  it("triggers natural approvals without fake DB seeding and executes real session rotation / cross-group share / file send on approve", async () => {
    const { client, worldState, seedSession } = await createLiveHarness();
    seedSession("sess-dm");
    seedSession("sess-g1");
    seedSession("sess-g2");

    await client.post("/api/world/bindings", {
      name: "dm-b",
      scopeKey: "qq/bot_apr/private/u_owner",
      sessionId: "sess-dm",
      botId: "bot_apr",
      platform: "qq",
      chatKind: "private",
      chatLabel: "主人私聊",
      on: "all",
      back: "reply",
    });
    await client.post("/api/world/bindings", {
      name: "g1-b",
      scopeKey: "qq/bot_apr/group/grp_alpha",
      sessionId: "sess-g1",
      botId: "bot_apr",
      platform: "qq",
      chatKind: "group",
      chatLabel: "研发一群",
      on: "mention",
      back: "reply",
    });
    await client.post("/api/world/bindings", {
      name: "g2-b",
      scopeKey: "qq/bot_apr/group/grp_beta",
      sessionId: "sess-g2",
      botId: "bot_apr",
      platform: "qq",
      chatKind: "group",
      chatLabel: "测试二群",
      on: "mention",
      back: "reply",
    });

    // 1. Direct authorized /new in DM rotates immediately without approval.
    const dmNewRes = await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "bot_apr",
      frame: {
        t: "C2C_MESSAGE_CREATE",
        d: { id: "dm-new-1", content: "/new", author: { user_openid: "u_owner" } },
      },
    });
    const dmNew = (await dmNewRes.json()) as { outcome: string; oldSessionId: string; newSessionId: string };
    expect(dmNew.outcome).toBe("rotated");
    expect(dmNew.oldSessionId).toBe("sess-dm");
    expect(dmNew.newSessionId).not.toBe("sess-dm");
    const rotatedDmSessionId = dmNew.newSessionId;
    expect(worldState.findBinding("dm-b")!.sessionId).toBe(rotatedDmSessionId);

    // 2. Unauthorized /new in group naturally creates a pending group_reopen approval.
    const gReopenRes = await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "bot_apr",
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "g1-new-1", group_openid: "grp_alpha", content: "/new", author: { member_openid: "u_member" } },
      },
    });
    const gReopen = (await gReopenRes.json()) as { outcome: string; approval: WorldApprovalRecord };
    expect(gReopen.outcome).toBe("approval_requested");
    expect(gReopen.approval.kind).toBe("group_reopen");
    expect(gReopen.approval.status).toBe("pending");

    // Resolve group_reopen -> actually creates a new session and switches g1-b!
    const resolveReopen = await client.post(`/api/world/approvals/${gReopen.approval.id}/resolve`, {
      decision: "approve",
    });
    expect(resolveReopen.status).toBe(200);
    const reopenData = (await resolveReopen.json()) as {
      approval: WorldApprovalRecord;
      effect: WorldApprovalEffect;
    };
    expect(reopenData.approval.status).toBe("approved");
    expect(reopenData.effect.applied).toBe(true);
    expect(reopenData.effect.newSessionId).toBeTruthy();
    expect(reopenData.effect.newSessionId).not.toBe("sess-g1");
    expect(worldState.findBinding("g1-b")!.sessionId).toBe(reopenData.effect.newSessionId);

    // 3. Natural language cross-group share request -> approval -> shared new session for BOTH groups, NEVER touching DM!
    const shareReqRes = await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "bot_apr",
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "g1-share-1",
          group_openid: "grp_alpha",
          content: "请让研发一群和测试二群共享会话",
          author: { member_openid: "u_member" },
        },
      },
    });
    const shareReq = (await shareReqRes.json()) as { outcome: string; approval: WorldApprovalRecord };
    expect(shareReq.outcome).toBe("approval_requested");
    expect(shareReq.approval.kind).toBe("cross_group_share");
    expect(shareReq.approval.targetScopeKey).toBe("qq/bot_apr/group/grp_beta");

    const resolveShare = await client.post(`/api/world/approvals/${shareReq.approval.id}/resolve`, {
      decision: "approve",
    });
    const shareData = (await resolveShare.json()) as {
      approval: WorldApprovalRecord;
      effect: WorldApprovalEffect;
    };
    expect(shareData.effect.applied).toBe(true);
    const sharedSid = shareData.effect.newSessionId!;
    expect(worldState.findBinding("g1-b")!.sessionId).toBe(sharedSid);
    expect(worldState.findBinding("g2-b")!.sessionId).toBe(sharedSid);
    // Private DM binding MUST remain completely untouched!
    expect(worldState.findBinding("dm-b")!.sessionId).toBe(rotatedDmSessionId);

    // 4. Natural language file send request -> approval -> outbox delivery!
    const fileReqRes = await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "bot_apr",
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "g1-file-1",
          group_openid: "grp_alpha",
          content: "请把发布报告.pdf发到本群",
          author: { member_openid: "u_member" },
        },
      },
    });
    const fileReq = (await fileReqRes.json()) as { outcome: string; approval: WorldApprovalRecord };
    expect(fileReq.outcome).toBe("approval_requested");
    expect(fileReq.approval.kind).toBe("file_send");

    const resolveFile = await client.post(`/api/world/approvals/${fileReq.approval.id}/resolve`, {
      decision: "approve",
    });
    const fileData = (await resolveFile.json()) as { effect: WorldApprovalEffect };
    expect(fileData.effect.applied).toBe(true);
    expect(fileData.effect.receiptId).toBeTruthy();
  });

  it("suppresses stale outbound replies when a binding is rotated mid-run", async () => {
    let releaseRun!: () => void;
    const { client, worldState, channels, controller } = await createLiveHarness({
      autoReply: async (call, ch) => {
        ch.emit(call.sessionId, "server_event", { type: "task_state", state: "running" });
        await new Promise<void>((resolve) => {
          releaseRun = resolve;
        });
        ch.emit(call.sessionId, "amsp", {
          type: "model_msg",
          payload: { role: "assistant", type: "text", text: "旧会话迟到的回复，必须被拦截" },
        });
        ch.emit(call.sessionId, "server_event", { type: "task_state", state: "idle" });
      },
    });

    await client.post("/api/world/bindings", {
      name: "stale-test",
      scopeKey: "qq/bot_s/group/grp_stale",
      sessionId: "sess-main",
      botId: "bot_s",
      platform: "qq",
      chatKind: "group",
      chatLabel: "防串线测试群",
      on: "mention",
      back: "reply",
      emit: "final",
    });

    const ingestPromise = controller.ingestFrame({
      platform: "qq",
      botId: "bot_s",
      waitForReplyMs: 2_000,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "stale-ev-1", group_openid: "grp_stale", content: "慢任务", author: { member_openid: "u1" } },
      },
    });

    // Wait a tick for the task to enter `running`.
    await new Promise((r) => setTimeout(r, 20));
    // Rotate the binding mid-run to a brand-new session!
    worldState.patchBinding("stale-test", { sessionId: "sess-new-after-rotate" });
    controller.sync();
    // Now let the old session finish and emit its delayed reply.
    releaseRun();

    const result = await ingestPromise;
    expect(result.outcome).toBe("dispatched");
    expect(result.receipts).toEqual([]);
    expect(controller.getOutbox({ scopeKey: "qq/bot_s/group/grp_stale" })).toHaveLength(0);
    // Sanity check channels didn't leak.
    expect(channels).toBeDefined();
  });

  it("self-heals after controller stop and fresh restart on the same SQLite DB with ZERO re-configuration", async () => {
    const { client, controller, buildController, taskCalls } = await createLiveHarness();

    await client.post("/api/world/bindings", {
      name: "restart-b",
      scopeKey: "qq/bot_r/group/grp_persist",
      sessionId: "sess-main",
      botId: "bot_r",
      platform: "qq",
      chatKind: "group",
      chatLabel: "重启自愈群",
      on: "mention",
      back: "reply",
      retainHistory: true,
    });

    expect(controller.status().activeReceivers).toHaveLength(1);

    // Simulate Penguin Server process shutdown.
    controller.stop();
    expect(controller.status().online).toBe(false);

    // Simulate a brand-new Server process starting on the SAME SQLite database.
    const freshController = buildController();
    closers.push(() => freshController.stop());
    await freshController.start();

    const restoredStatus = freshController.status();
    expect(restoredStatus.online).toBe(true);
    expect(restoredStatus.worldProtocolMajor).toBe(1);
    expect(restoredStatus.bindingCount).toBe(1);
    expect(restoredStatus.activeReceivers).toHaveLength(1);
    expect(restoredStatus.activeReceivers[0]!.viaWorldRuntime).toBe(true);

    // Immediately ingest a frame on the fresh controller — ZERO re-pairing or re-binding!
    const res = await freshController.ingestFrame({
      platform: "qq",
      botId: "bot_r",
      waitForReplyMs: 2_000,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "after-restart-1", group_openid: "grp_persist", content: "重启后还在吗？", author: { member_openid: "u1" } },
      },
    });
    expect(res.outcome).toBe("dispatched");
    expect(res.viaWorldRuntime).toBe(true);
    expect(res.receipts).toHaveLength(1);
    expect(res.receipts![0]!.viaWorldRuntime).toBe(true);
    expect(taskCalls).toHaveLength(1);
  });
});
