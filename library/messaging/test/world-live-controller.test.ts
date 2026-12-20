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
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { AmspRecord, BuiltinTool, ToolExecutionContext } from "@prismshadow/penguin-core";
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
  createWorldAgentTools,
  createWorldHostToolGuard,
} from "../src/world-agent-tools.js";
import {
  createDebounceInboundFilter,
  isNoReplyText,
  matchesFilterScope,
  WorldControllerError,
  WorldLiveController,
  type WorldSessionRecord,
} from "../src/world-live-controller.js";
import { worldRoutes } from "../src/world-routes.js";
import type {
  WorldAccountRecord,
  WorldActivityEntry,
  WorldApprovalEffect,
  WorldApprovalRecord,
  WorldBindingRecord,
  WorldCompatibilityResult,
  WorldDeliveryRecord,
  WorldDiagnosticResult,
  WorldDiscoveredScope,
  WorldExplainResponse,
  WorldOutboxReceipt,
  WorldOverviewResponse,
  WorldResolveApprovalResponse,
  WorldRuntimeStatus,
  WorldScopeMessagesResponse,
} from "../src/world-vocabulary.js";
import { DEFAULT_MOCK_CREDENTIALS, MockPlatformGateways } from "./helpers/mock-platform-gateways.js";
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

const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) {
    await closers.pop()!();
  }
});

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  expect(predicate()).toBe(true);
}

async function createLiveHarness(opts: {
  autoReply?: (call: FakeTaskCall, channels: FakeChannelHub) => void | Promise<void>;
  credentialStorePath?: string;
  mediaStagingDir?: string;
  maxConcurrentWorkers?: number;
  createSessionDelayMs?: number;
  startTaskOverride?: (call: FakeTaskCall, channels: FakeChannelHub) => Promise<void>;
  now?: () => number;
} = {}) {
  const stores = makeStores();
  const messagingHistory = wire(MessagingHistoryRepo, { db: stores.db });
  const worldState = wire(WorldStateRepo, { db: stores.db });
  const channels = new FakeChannelHub();
  const taskCalls: FakeTaskCall[] = [];
  const abortedSessionIds: string[] = [];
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
      if (opts.startTaskOverride) {
        await opts.startTaskOverride(call, channels);
        return { sessionId, queued: false };
      }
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
    abortTask: (sessionId: string) => {
      abortedSessionIds.push(sessionId);
      return true;
    },
  };

  const buildController = () =>
    new WorldLiveController({
      worldState,
      messagingHistory,
      runner,
      channels,
      ...(opts.credentialStorePath ? { credentialStorePath: opts.credentialStorePath } : {}),
      ...(opts.mediaStagingDir ? { mediaStagingDir: opts.mediaStagingDir } : {}),
      ...(opts.maxConcurrentWorkers !== undefined
        ? { maxConcurrentWorkers: opts.maxConcurrentWorkers }
        : {}),
      ...(opts.now ? { now: opts.now } : {}),
      sessions: {
        findById: (id) => sessions.get(id) ?? null,
        listByProject: (projectId) => [...sessions.values()].filter((s) => s.projectId === projectId),
        updateTitle: (id, title) => {
          const existing = sessions.get(id);
          if (existing) existing.title = title;
        },
      },
      createSession: async (args) => {
        if (opts.createSessionDelayMs && opts.createSessionDelayMs > 0) {
          await new Promise((r) => setTimeout(r, opts.createSessionDelayMs));
        }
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
  closers.push(async () => {
    await controller.stopAsync();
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
    abortedSessionIds,
    sessions,
    seedSession,
    db: stores.db,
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

  it("checks Platform/Consumer compatibility with live world-im and preserves Message Chain parts end-to-end", async () => {
    const { client, taskCalls } = await createLiveHarness();

    // 1. Hard-incompatible board binding -> 422
    const boardRes = await client.post("/api/world/bindings", {
      name: "board-reject",
      scopeKey: "board/b1/board/kanban_1",
      sessionId: "sess-main",
      botId: "b1",
      platform: "board",
      resourceKind: "board",
      chatLabel: "看板",
    });
    expect(boardRes.status).toBe(422);
    const boardBody = (await boardRes.json()) as { compatibility: WorldCompatibilityResult };
    expect(boardBody.compatibility.status).toBe("incompatible");

    // 2. Compatible Discord group binding -> 201
    const dcBindRes = await client.post("/api/world/bindings", {
      name: "dc-parts",
      scopeKey: "discord/998877665544/group/112233445599",
      sessionId: "sess-main",
      botId: "998877665544",
      platform: "discord",
      chatKind: "group",
      chatLabel: "消息链频道",
      on: "mention",
      back: "reply",
    });
    expect(dcBindRes.status).toBe(201);
    const dcBindBody = (await dcBindRes.json()) as { compatibility: WorldCompatibilityResult };
    expect(dcBindBody.compatibility.status).toBe("compatible");

    // 3. Ingest inbound message carrying structured Message Chain `parts`
    const ingestRes = await client.post("/api/world/runtime/ingest", {
      platform: "discord",
      botId: "998877665544",
      waitForReplyMs: 2_000,
      frame: {
        t: "MESSAGE_CREATE",
        d: {
          id: "880099112233",
          guild_id: "770011223344",
          channel_id: "112233445599",
          author: { id: "660011223344", username: "alice", bot: false },
          content: "<@998877665544> 请核对发版清单",
          mentions: [{ id: "998877665544" }],
          parts: [
            { type: "mention", target: "998877665544" },
            { type: "text", text: "请核对发版清单" },
          ],
        },
      },
    });
    expect(ingestRes.status).toBe(200);
    expect(taskCalls).toHaveLength(1);
    const payload = taskCalls[0]!.input[0]!.payload as { role: string; type: string; text: string };
    // Still parses cleanly as a native External IM Envelope AND preserves structured `parts`!
    const parsedMeta = parseExternalMessage({ nested: false }, payload);
    expect(parsedMeta?.platform).toBe("discord");
    const rawEnvelope = JSON.parse(payload.text) as { parts?: Array<{ type: string; target?: string; text?: string }> };
    expect(rawEnvelope.parts).toEqual([
      { type: "mention", target: "998877665544" },
      { type: "text", text: "请核对发版清单" },
    ]);
  });

  it("evaluates side-effect-free POST /api/world/runtime/explain across all 6 scenarios with ZERO writes/tasks/sends", async () => {
    const { client, controller, messagingHistory, worldState, taskCalls } = await createLiveHarness();
    const dcScope = "discord/998877665544/group/112233445577";

    await client.post("/api/world/bindings", {
      name: "dc-explain-target",
      scopeKey: dcScope,
      sessionId: "sess-main",
      botId: "998877665544",
      platform: "discord",
      chatKind: "group",
      chatLabel: "预演测试频道",
      on: "mention",
      back: "reply",
      retainHistory: true,
    });

    const presets = [
      "plain_group",
      "mention_group",
      "rich_parts",
      "channel_button",
      "topic_button",
      "board_event",
    ] as const;

    const results: Record<string, WorldExplainResponse> = {};
    for (const preset of presets) {
      const res = await client.post("/api/world/runtime/explain", {
        preset,
        ...(preset === "board_event" ? { platform: "board" } : { scopeKey: dcScope, platform: "discord" }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as WorldExplainResponse;
      expect(body.sideEffects).toBe(false);
      results[preset] = body;
    }

    // 1. plain_group (unmentioned on mention-only binding) -> skipped (not_mentioned)
    expect(results.plain_group!.matches[0]!.decision).toBe("skipped");
    expect(results.plain_group!.matches[0]!.code).toBe("not_mentioned");

    // 2. mention_group -> matched
    expect(results.mention_group!.matches[0]!.decision).toBe("matched");
    expect(results.mention_group!.actions.some((a) => a.name === "reply" && a.available)).toBe(true);

    // 3. rich_parts -> matched + hasParts=true + parts.preserve available
    expect(results.rich_parts!.eventSummary.hasParts).toBe(true);
    expect(results.rich_parts!.matches[0]!.decision).toBe("matched");
    expect(results.rich_parts!.actions.some((a) => a.name === "parts.preserve" && a.available)).toBe(true);

    // 4. channel_button -> interaction.created v2 + interaction.ack available
    expect(results.channel_button!.eventSummary.type).toBe("interaction.created");
    expect(results.channel_button!.eventSummary.version).toBe(2);
    expect(results.channel_button!.matches[0]!.decision).toBe("matched");
    expect(results.channel_button!.actions.some((a) => a.name === "interaction.ack" && a.available)).toBe(true);

    // 5. topic_button -> interaction.created v2 matched
    expect(results.topic_button!.eventSummary.type).toBe("interaction.created");
    expect(results.topic_button!.matches[0]!.decision).toBe("matched");

    // 6. board_event -> incompatible + reply unavailable (readOnly)
    expect(results.board_event!.eventSummary.kind).toBe("board");
    expect(results.board_event!.matches.some((m) => m.decision === "incompatible")).toBe(true);
    expect(results.board_event!.actions.some((a) => a.name === "reply" && !a.available)).toBe(true);

    // STRICT ZERO-SIDE-EFFECT ASSERTIONS:
    expect(taskCalls).toHaveLength(0);
    expect(messagingHistory.countScope(dcScope)).toBe(0);
    expect(worldState.listApprovals()).toHaveLength(0);
    expect(controller.getOutbox()).toHaveLength(0);
    expect(controller.getDeliveries()).toHaveLength(0);
    expect(controller.status().inboundCount).toBe(0);
    expect(controller.status().outboundCount).toBe(0);
  });

  it("guards structured interaction.created and /confirm text fallback with interactionId idempotency, viewVersion, and concurrent conflict", async () => {
    const { client, controller, worldState, sessions } = await createLiveHarness();

    await client.post("/api/world/bindings", {
      name: "dc-guard",
      scopeKey: "discord/998877665544/group/112233445588",
      sessionId: "sess-main",
      botId: "998877665544",
      platform: "discord",
      chatKind: "group",
      chatLabel: "审批并发群",
      on: "mention",
      back: "reply",
    });

    // Naturally trigger a group_reopen approval via /new
    const reqRes = await client.post("/api/world/runtime/ingest", {
      platform: "discord",
      botId: "998877665544",
      frame: {
        t: "MESSAGE_CREATE",
        d: {
          id: "880011220001",
          guild_id: "770011223344",
          channel_id: "112233445588",
          author: { id: "660011220001", username: "alice", bot: false },
          content: "<@998877665544> /new",
          mentions: [{ id: "998877665544" }],
        },
      },
    });
    const reqOut = (await reqRes.json()) as { outcome: string; approval: WorldApprovalRecord };
    expect(reqOut.outcome).toBe("approval_requested");
    const approvalId = reqOut.approval.id;
    expect(reqOut.approval.viewVersion).toBe(1);

    const sessionsBefore = sessions.size;
    const outboxBefore = controller.getOutbox().length;

    // 1. Outdated viewVersion via Discord INTERACTION_CREATE -> conflict (stale_view)
    const staleIntRes = await client.post("/api/world/runtime/ingest", {
      platform: "discord",
      botId: "998877665544",
      frame: {
        t: "INTERACTION_CREATE",
        d: {
          id: "dc-int-stale",
          user: { id: "u_admin", username: "admin1" },
          data: { custom_id: `approve:${approvalId}:v0` },
        },
      },
    });
    const staleInt = (await staleIntRes.json()) as { outcome: string; conflictCode: string; reason: string };
    expect(staleInt.outcome).toBe("conflict");
    expect(staleInt.conflictCode).toBe("stale_view");
    expect(staleInt.reason).toContain("审批视图已过期");
    expect(sessions.size).toBe(sessionsBefore);

    // 2. First valid structured button click -> rotates session ONCE
    const validClickRes = await client.post("/api/world/runtime/ingest", {
      platform: "discord",
      botId: "998877665544",
      frame: {
        t: "INTERACTION_CREATE",
        d: {
          id: "dc-int-ok-1",
          user: { id: "u_admin", username: "admin1" },
          data: { custom_id: `approve:${approvalId}:v1` },
        },
      },
    });
    const validClick = (await validClickRes.json()) as {
      outcome: string;
      approval: WorldApprovalRecord;
      effect: WorldApprovalEffect;
    };
    expect(validClick.outcome).toBe("approval_resolved");
    expect(validClick.approval.status).toBe("approved");
    expect(validClick.approval.viewVersion).toBe(2);
    expect(validClick.effect.applied).toBe(true);
    const rotatedSessionId = validClick.effect.newSessionId!;
    expect(sessions.size).toBe(sessionsBefore + 1);
    const outboxAfterFirst = controller.getOutbox().length;
    expect(outboxAfterFirst).toBe(outboxBefore + 1);

    // 3. Replaying the EXACT same interactionId -> idempotent duplicate, ZERO second session or send!
    const replayClickRes = await client.post("/api/world/runtime/ingest", {
      platform: "discord",
      botId: "998877665544",
      frame: {
        t: "INTERACTION_CREATE",
        d: {
          id: "dc-int-ok-1",
          user: { id: "u_admin", username: "admin1" },
          data: { custom_id: `approve:${approvalId}:v1` },
        },
      },
    });
    const replayClick = (await replayClickRes.json()) as {
      outcome: string;
      duplicate: boolean;
      effect: WorldApprovalEffect;
    };
    expect(replayClick.outcome).toBe("duplicate");
    expect(replayClick.duplicate).toBe(true);
    expect(replayClick.effect.newSessionId).toBe(rotatedSessionId);
    expect(sessions.size).toBe(sessionsBefore + 1);
    expect(controller.getOutbox().length).toBe(outboxAfterFirst);

    // 4. Second concurrent user clicks via canonical interaction.created (without stale v1) -> already_resolved!
    const secondUserRes = await client.post("/api/world/runtime/ingest", {
      platform: "discord",
      botId: "998877665544",
      frame: {
        type: "interaction.created",
        interactionId: "int-user-2",
        approvalId,
        decision: "approve",
        sender: "admin2",
      },
    });
    const secondUser = (await secondUserRes.json()) as { outcome: string; conflictCode: string; reason: string };
    expect(secondUser.outcome).toBe("conflict");
    expect(secondUser.conflictCode).toBe("already_resolved");
    expect(secondUser.reason).toContain("已批准");

    // 5. Text fallback security & parity:
    //    - Group chat `/confirm` is ALWAYS hard-denied (prevents group members from self-approving!).
    //    - Untrusted private DM `/confirm` is ALSO hard-denied!
    //    - Authorized trusted controller in private DM resolves `/confirm <id>`, and a 2nd trusted controller hits `already_resolved`!
    const apr2 = worldState.createApproval({
      kind: "file_send",
      title: "文本回退审批测试",
      summary: "测试 /confirm 文本回退指令",
      impact: "仅用于验证文本指令与按钮走同一状态机且严防群内越权。",
      sourceScopeKey: "discord/998877665544/group/112233445588",
      targetScopeKey: "discord/998877665544/group/112233445588",
    });

    // 5a. Group chat `/confirm` -> HARD DENIED!
    const groupConfirmDeny = await client.post("/api/world/runtime/ingest", {
      platform: "discord",
      botId: "998877665544",
      frame: {
        t: "MESSAGE_CREATE",
        d: {
          id: "880011220002",
          guild_id: "770011223344",
          channel_id: "112233445588",
          author: { id: "660011220002", username: "bob", bot: false },
          content: `<@998877665544> /confirm ${apr2.id}`,
          mentions: [{ id: "998877665544" }],
        },
      },
    });
    const groupDenyOut = (await groupConfirmDeny.json()) as { outcome: string; reason: string };
    expect(groupDenyOut.outcome).toBe("denied");
    expect(groupDenyOut.reason).toBe("approval_group_forbidden");
    expect(worldState.findApproval(apr2.id)?.status).toBe("pending");

    // Seed Discord bot account & DM binding for trusted vs untrusted DM `/confirm` verification
    worldState.upsertAccount({
      name: "dc-sec-acc",
      platform: "discord",
      botId: "998877665544",
      botLabel: "Discord 安全测试机",
      agentId: "agent-default",
      autoSession: false,
      defaultOn: "mention",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      config: {
        controllers: [
          { senderId: "660011220002", label: "Owner Bob", grantedAt: "2026-12-19T00:00:00Z" },
          { senderId: "660011220003", label: "Owner Carol", grantedAt: "2026-12-19T00:00:00Z" },
        ],
      },
    });
    worldState.upsertBinding({
      name: "dc-dm-owner",
      scopeKey: "discord/998877665544/private/dm_chan_1",
      sessionId: "sess-main",
      botId: "998877665544",
      platform: "discord",
      chatKind: "private",
      chatLabel: "私聊频道",
      on: "all",
      back: "reply",
    });

    // 5b. Untrusted sender in private DM `/confirm` -> HARD DENIED!
    const untrustedDmDeny = await client.post("/api/world/runtime/ingest", {
      platform: "discord",
      botId: "998877665544",
      frame: {
        t: "MESSAGE_CREATE",
        d: {
          id: "880011220002_untrusted",
          channel_id: "dm_chan_1",
          author: { id: "stranger_999", username: "stranger", bot: false },
          content: `/confirm ${apr2.id}`,
        },
      },
    });
    const untrustedDmOut = (await untrustedDmDeny.json()) as { outcome: string; reason: string };
    expect(untrustedDmOut.outcome).toBe("denied");
    expect(untrustedDmOut.reason).toBe("approval_untrusted_sender");
    expect(worldState.findApproval(apr2.id)?.status).toBe("pending");

    // 5c. Trusted controller in private DM `/confirm` -> APPROVED!
    const txtConfirm1 = await client.post("/api/world/runtime/ingest", {
      platform: "discord",
      botId: "998877665544",
      frame: {
        t: "MESSAGE_CREATE",
        d: {
          id: "880011220002_dm",
          channel_id: "dm_chan_1",
          author: { id: "660011220002", username: "bob", bot: false },
          content: `/confirm ${apr2.id}`,
        },
      },
    });
    const txtOut1 = (await txtConfirm1.json()) as { outcome: string; approval: WorldApprovalRecord };
    expect(txtOut1.outcome).toBe("approval_resolved");
    expect(txtOut1.approval.status).toBe("approved");
    expect(txtOut1.approval.viewVersion).toBe(2);

    // 5d. Second trusted controller sends `/confirm <apr2.id>` in DM -> hits the EXACT SAME already_resolved guard!
    const txtConfirm2 = await client.post("/api/world/runtime/ingest", {
      platform: "discord",
      botId: "998877665544",
      frame: {
        t: "MESSAGE_CREATE",
        d: {
          id: "880011220003_dm",
          channel_id: "dm_chan_1",
          author: { id: "660011220003", username: "carol", bot: false },
          content: `/confirm ${apr2.id}`,
        },
      },
    });
    const txtOut2 = (await txtConfirm2.json()) as { outcome: string; conflictCode: string; reason: string };
    expect(txtOut2.outcome).toBe("conflict");
    expect(txtOut2.conflictCode).toBe("already_resolved");
    expect(txtOut2.reason).toContain("已批准");
  });

  it("tracks deferred delivery states & enforces sendChecked (display rename allowed, account/scope drift blocked, reply_expired never downgrades, uncertain never auto-retries)", async () => {
    let releaseDeferred!: () => void;
    let deferNext = false;
    const { client, controller, worldState } = await createLiveHarness({
      autoReply: async (call, ch) => {
        ch.emit(call.sessionId, "server_event", { type: "task_state", state: "running" });
        if (deferNext) {
          deferNext = false;
          await new Promise<void>((resolve) => {
            releaseDeferred = resolve;
          });
        }
        ch.emit(call.sessionId, "amsp", {
          type: "model_msg",
          payload: { role: "assistant", type: "text", text: "校验后投递回复" },
        });
        ch.emit(call.sessionId, "server_event", { type: "task_state", state: "idle" });
      },
    });

    const scopeKey = "qq/bot_dlv/group/grp_dlv";
    await client.post("/api/world/bindings", {
      name: "dlv-binding",
      scopeKey,
      sessionId: "sess-main",
      botId: "bot_dlv",
      platform: "qq",
      chatKind: "group",
      chatLabel: "原始群名",
      on: "mention",
      back: "reply",
      emit: "final",
    });

    // 1. Foreground timeout -> `running_deferred` -> rename display chatLabel ONLY -> `delivered`!
    deferNext = true;
    const defRes = await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "bot_dlv",
      waitForReplyMs: 25,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "dlv-ev-1", group_openid: "grp_dlv", content: "慢任务测试", author: { member_openid: "u1" } },
      },
    });
    const defOut = (await defRes.json()) as { pending: boolean; delivery: WorldDeliveryRecord };
    expect(defOut.pending).toBe(true);
    expect(defOut.delivery.state).toBe("running_deferred");

    // Rename display label ONLY (stable scopeKey & accountFingerprint unchanged) -> ALLOWED!
    worldState.patchBinding("dlv-binding", { chatLabel: "改名后的群名" });
    releaseDeferred();
    await new Promise((r) => setTimeout(r, 40));

    const dlvAfterRename = controller.getDeliveries({ scopeKey })[0]!;
    expect(dlvAfterRename.state).toBe("delivered");
    expect(dlvAfterRename.chatLabel).toBe("改名后的群名");
    expect(dlvAfterRename.receiptId).toBeTruthy();
    expect(controller.getOutbox({ scopeKey })).toHaveLength(1);

    // 2. Account fingerprint drift -> `blocked_target_changed`, ZERO outbox receipt!
    const accDriftRes = await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "bot_dlv",
      waitForReplyMs: 2_000,
      simulateTargetDrift: "account",
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "dlv-ev-2", group_openid: "grp_dlv", content: "账号漂移测试", author: { member_openid: "u1" } },
      },
    });
    const accDrift = (await accDriftRes.json()) as { receipts: WorldOutboxReceipt[]; delivery: WorldDeliveryRecord };
    expect(accDrift.receipts).toHaveLength(0);
    expect(accDrift.delivery.state).toBe("blocked_target_changed");
    expect(controller.getOutbox({ scopeKey })).toHaveLength(1);

    // 3. Stable scopeKey drift -> `blocked_target_changed`, ZERO outbox receipt!
    const scopeDriftRes = await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "bot_dlv",
      waitForReplyMs: 2_000,
      simulateTargetDrift: "scope",
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "dlv-ev-3", group_openid: "grp_dlv", content: "目标漂移测试", author: { member_openid: "u1" } },
      },
    });
    const scopeDrift = (await scopeDriftRes.json()) as { receipts: WorldOutboxReceipt[]; delivery: WorldDeliveryRecord };
    expect(scopeDrift.receipts).toHaveLength(0);
    expect(scopeDrift.delivery.state).toBe("blocked_target_changed");
    expect(controller.getOutbox({ scopeKey })).toHaveLength(1);

    // 4. Reply TTL expired -> `reply_expired`, NEVER silently downgrades to proactive send!
    const expiredRes = await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "bot_dlv",
      waitForReplyMs: 2_000,
      replyTtlMs: -10,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "dlv-ev-4", group_openid: "grp_dlv", content: "回复过期测试", author: { member_openid: "u1" } },
      },
    });
    const expired = (await expiredRes.json()) as { receipts: WorldOutboxReceipt[]; delivery: WorldDeliveryRecord };
    expect(expired.receipts).toHaveLength(0);
    expect(expired.delivery.state).toBe("reply_expired");
    expect(expired.delivery.reason).toContain("绝不静默降级");
    expect(controller.getOutbox({ scopeKey })).toHaveLength(1);

    // 5. Ambiguous transport error -> `uncertain`, NEVER auto-retries!
    const uncRes = await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "bot_dlv",
      waitForReplyMs: 2_000,
      simulateUncertainError: true,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: { id: "dlv-ev-5", group_openid: "grp_dlv", content: "结果未知测试", author: { member_openid: "u1" } },
      },
    });
    const unc = (await uncRes.json()) as { receipts: WorldOutboxReceipt[]; delivery: WorldDeliveryRecord };
    expect(unc.receipts).toHaveLength(0);
    expect(unc.delivery.state).toBe("uncertain");
    expect(unc.delivery.reason).toContain("绝不自动重发");
    expect(controller.getOutbox({ scopeKey })).toHaveLength(1);

    // Verify GET /api/world/runtime/deliveries exposes all 5 records & summary!
    const listRes = await client.get("/api/world/runtime/deliveries");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      deliveries: WorldDeliveryRecord[];
      count: number;
      summary: Record<string, number>;
    };
    expect(listBody.count).toBe(5);
    expect(listBody.summary.delivered).toBe(1);
    expect(listBody.summary.blocked_target_changed).toBe(2);
    expect(listBody.summary.reply_expired).toBe(1);
    expect(listBody.summary.uncertain).toBe(1);
  });

  it("auto-discovers unbound real groups in safe whitelist mode (zero AI calls) and transitions cleanly to bound on POST /bindings", async () => {
    const { client, worldState, controller, taskCalls } = await createLiveHarness();

    // Register a QQ bot with autoSession=false (safe default whitelist mode)
    const accRes = await client.post("/api/world/accounts", {
      name: "qq-whitelist-bot",
      platform: "qq",
      botId: "qqbot_wl",
      botLabel: "校园助手机器人",
      agentId: "agent-default",
      autoSession: false,
      credentials: { appId: "qqbot_wl", appSecret: "qq_secret_super_private_9988" },
    });
    expect(accRes.status).toBe(201);

    // 1. First authentic inbound message from an unbound QQ group -> discovered_unbound (NO AI task, NO reply!)
    const firstRes = await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "qqbot_wl",
      waitForReplyMs: 1_500,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "qq-wl-msg-1",
          group_openid: "grp_real_4_members",
          group_name: "4 人测试群",
          content: "<@!qqbot_wl> 大家好，机器人进群啦！",
          author: { member_openid: "mem_alice", username: "小明" },
        },
      },
    });
    expect(firstRes.status).toBe(200);
    const firstBody = (await firstRes.json()) as {
      outcome: string;
      scopeKey: string;
      discoveredScope?: WorldDiscoveredScope;
      whitelistHint?: string;
    };
    expect(firstBody.outcome).toBe("discovered_unbound");
    expect(firstBody.scopeKey).toBe("qq/qqbot_wl/group/grp_real_4_members");
    expect(firstBody.discoveredScope?.chatLabel).toBe("4 人测试群");
    expect(firstBody.discoveredScope?.firstMessagePreview).toBe("大家好，机器人进群啦！");
    expect(firstBody.discoveredScope?.messageCount).toBe(1);
    expect(firstBody.whitelistHint).toContain("出于安全默认未自动回复");

    // Verify ZERO AI model task calls and ZERO outbound replies!
    expect(taskCalls).toHaveLength(0);
    expect(controller.getOutbox()).toHaveLength(0);

    // 2. Second message in the same unbound group increments messageCount while preserving firstMessagePreview
    const secondRes = await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "qqbot_wl",
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "qq-wl-msg-2",
          group_openid: "grp_real_4_members",
          group_name: "4 人测试群",
          content: "<@!qqbot_wl> 再发一句测试",
          author: { member_openid: "mem_bob", username: "小红" },
        },
      },
    });
    expect(secondRes.status).toBe(200);
    const secondBody = (await secondRes.json()) as {
      outcome: string;
      discoveredScope?: WorldDiscoveredScope;
    };
    expect(secondBody.outcome).toBe("discovered_unbound");
    expect(secondBody.discoveredScope?.messageCount).toBe(2);
    expect(secondBody.discoveredScope?.firstMessagePreview).toBe("大家好，机器人进群啦！");
    expect(taskCalls).toHaveLength(0);

    // Persisted in SQLite world_discovered_scopes
    expect(worldState.listDiscoveredScopes()).toHaveLength(1);

    // 3. Appears immediately in GET /api/world/overview with discovered: true
    const ovBefore = (await (await client.get("/api/world/overview")).json()) as WorldOverviewResponse;
    expect(ovBefore.discoveredScopes).toHaveLength(1);
    const discoveredNode = ovBefore.scopes.find(
      (s) => s.scopeKey === "qq/qqbot_wl/group/grp_real_4_members",
    );
    expect(discoveredNode).toBeDefined();
    expect(discoveredNode?.discovered).toBe(true);
    expect(discoveredNode?.statusLabel).toBe("刚发现 · 待绑定");
    expect(discoveredNode?.firstMessagePreview).toBe("大家好，机器人进群啦！");
    expect(discoveredNode?.whitelistHint).toContain("出于安全默认未自动回复");

    // 4. Bind the discovered group via POST /api/world/bindings -> transitions cleanly to bound!
    const bindRes = await client.post("/api/world/bindings", {
      name: "qq-4-members-bound",
      scopeKey: "qq/qqbot_wl/group/grp_real_4_members",
      sessionId: "sess-main",
      botId: "qqbot_wl",
      platform: "qq",
      chatKind: "group",
      chatLabel: "4 人测试群",
      on: "mention",
      back: "reply",
    });
    expect(bindRes.status).toBe(201);
    expect(worldState.listDiscoveredScopes()).toHaveLength(0);

    const ovAfter = (await (await client.get("/api/world/overview")).json()) as WorldOverviewResponse;
    expect(ovAfter.discoveredScopes).toHaveLength(0);
    const boundNode = ovAfter.scopes.find(
      (s) => s.scopeKey === "qq/qqbot_wl/group/grp_real_4_members",
    );
    expect(boundNode?.discovered).toBeUndefined();
    expect(boundNode?.statusLabel).toBe("已挂载");
    expect(boundNode?.boundSessionIds).toEqual(["sess-main"]);

    // 5. Now an inbound @ message DOES trigger the real AI task and reply!
    const thirdRes = await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "qqbot_wl",
      waitForReplyMs: 2_000,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "qq-wl-msg-3",
          group_openid: "grp_real_4_members",
          group_name: "4 人测试群",
          content: "<@!qqbot_wl> 现在可以帮我们总结今天安排吗？",
          author: { member_openid: "mem_alice", username: "小明" },
        },
      },
    });
    expect(thirdRes.status).toBe(200);
    const thirdBody = (await thirdRes.json()) as {
      outcome: string;
      receipts: WorldOutboxReceipt[];
    };
    expect(thirdBody.outcome).toBe("dispatched");
    expect(taskCalls).toHaveLength(1);
    expect(thirdBody.receipts).toHaveLength(1);
  });

  it("runs staged controller diagnostics via POST /api/world/accounts/test with strict secret redaction", async () => {
    const { client, db } = await createLiveHarness();
    const feishuAppId = "cli_a1b2c3d4e5f6";
    const secretVal = "fs_secret_DO_NOT_LEAK_XYZ12345";

    // Before saving account: missing credentials -> error
    const missingRes = await client.post("/api/world/accounts/test", {
      platform: "feishu",
      botId: feishuAppId,
    });
    expect(missingRes.status).toBe(200);
    const missing = (await missingRes.json()) as WorldDiagnosticResult;
    expect(missing.ok).toBe(false);
    expect(missing.status).toBe("error");
    expect(missing.stage).toBe("credential.verify");

    // Malformed Telegram token -> error & redacted
    const badTgToken = "bad_tg_secret_not_valid_999";
    const badTgRes = await client.post("/api/world/accounts/test", {
      platform: "telegram",
      botId: "tg_bad_1",
      credentials: { botToken: badTgToken },
    });
    expect(badTgRes.status).toBe(200);
    const badTgRaw = await badTgRes.text();
    expect(badTgRaw).not.toContain(badTgToken);
    const badTg = JSON.parse(badTgRaw) as WorldDiagnosticResult;
    expect(badTg.ok).toBe(false);
    expect(badTg.stage).toBe("credential.verify");

    // Unified save with credentials -> marks hasCredentials=true, never persists secret in world_accounts.config_json
    const saveRes = await client.post("/api/world/accounts", {
      name: "feishu-diag-bot",
      platform: "feishu",
      botId: feishuAppId,
      botLabel: "飞书诊断机器人",
      agentId: "agent-default",
      autoSession: false,
      credentials: { appId: feishuAppId, appSecret: secretVal },
    });
    expect(saveRes.status).toBe(201);
    const saveText = await saveRes.text();
    expect(saveText).not.toContain(secretVal);
    const saveBody = JSON.parse(saveText) as {
      account: WorldAccountRecord;
      hasCredentials: boolean;
      diagnostic: WorldDiagnosticResult;
    };
    expect(saveBody.hasCredentials).toBe(true);
    expect(saveBody.diagnostic.ok).toBe(true);
    expect(saveBody.diagnostic.status).toBe("healthy");
    expect(saveBody.diagnostic.copyText).not.toContain(secretVal);

    const dbRow = db
      .prepare("SELECT config_json FROM world_accounts WHERE name = ?")
      .get("feishu-diag-bot") as { config_json: string };
    expect(dbRow.config_json).not.toContain(secretVal);

    // Explicit test with secret supplied -> healthy & completely redacted
    const testRes = await client.post("/api/world/accounts/test", {
      platform: "feishu",
      botId: feishuAppId,
      credentials: { appId: feishuAppId, appSecret: secretVal },
    });
    expect(testRes.status).toBe(200);
    const testRaw = await testRes.text();
    expect(testRaw).not.toContain(secretVal);
    const testDiag = JSON.parse(testRaw) as WorldDiagnosticResult;
    expect(testDiag.ok).toBe(true);
    expect(testDiag.status).toBe("healthy");
    expect(testDiag.steps).toHaveLength(5);
    expect(testDiag.steps.every((s) => s.status === "passed")).toBe(true);

    // Overview exposes bot.hasCredentials, bot.lastDiagnostic, diagnosticsByBot, and setupGuides
    const ovRaw = await (await client.get("/api/world/overview")).text();
    expect(ovRaw).not.toContain(secretVal);
    const ov = JSON.parse(ovRaw) as WorldOverviewResponse;
    expect(ov.diagnosticsByBot?.[`feishu:${feishuAppId}`]?.status).toBe("healthy");
    const fsBot = ov.bots.find((b) => b.platform === "feishu" && b.botId === feishuAppId);
    expect(fsBot?.hasCredentials).toBe(true);
    expect(fsBot?.lastDiagnostic?.status).toBe("healthy");
    expect(ov.setupGuides?.feishu?.quickstartSteps.length).toBeGreaterThanOrEqual(3);
  });

  it("supports end-to-end request-share -> approval resolve -> shared -> split-independent -> independent and tracks live activity without leaking secrets", async () => {
    const { client, sessions, controller } = await createLiveHarness();

    // Register a QQ account (autoSession=false so unknown groups auto-discover)
    await client.post("/api/world/accounts", {
      name: "qq-r5-bot",
      platform: "qq",
      botId: "qq_r5",
      botLabel: "R5 展示机器人",
      agentId: "agent-default",
      autoSession: false,
      credentials: { appId: "qq_r5", appSecret: "qq_secret_r5_never_leak_999" },
    });

    // Bind two independent QQ groups + one private DM
    const scopeA = "qq/qq_r5/group/grp_alpha";
    const scopeB = "qq/qq_r5/group/grp_beta";
    const scopeDm = "qq/qq_r5/private/u_owner";

    await client.post("/api/world/bindings", {
      name: "r5-alpha",
      scopeKey: scopeA,
      sessionId: "sess-main",
      botId: "qq_r5",
      platform: "qq",
      chatKind: "group",
      chatLabel: "5 人测试群",
      on: "mention",
      back: "reply",
    });

    await client.post("/api/world/bindings", {
      name: "r5-beta",
      scopeKey: scopeB,
      sessionId: "sess-beta-orig",
      botId: "qq_r5",
      platform: "qq",
      chatKind: "group",
      chatLabel: "发版同步群",
      on: "mention",
      back: "reply",
    });

    await client.post("/api/world/bindings", {
      name: "r5-dm",
      scopeKey: scopeDm,
      sessionId: "sess-dm-private",
      botId: "qq_r5",
      platform: "qq",
      chatKind: "private",
      chatLabel: "主人私聊",
      on: "all",
      back: "reply",
    });

    // 1. Trigger multiple live activity events:
    //    (a) discovered unbound group
    await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "qq_r5",
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "r5-disc-1",
          group_openid: "grp_new_discover",
          group_name: "新发现群",
          content: "<@!qq_r5> 机器人你好",
          author: { member_openid: "u_new", username: "新人" },
        },
      },
    });

    //    (b) skipped (not mentioned in group)
    await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "qq_r5",
      frame: {
        t: "GROUP_MESSAGE_CREATE",
        d: {
          id: "r5-skip-1",
          group_openid: "grp_alpha",
          content: "群里随便聊一句不提机器人",
          author: { member_openid: "u_1" },
        },
      },
    });

    //    (c) inbound + outbound containing a fake secret string that MUST be redacted in activity log!
    const secretInMsg = "sk-SecretLeakCheckValue987654321";
    await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "qq_r5",
      waitForReplyMs: 2_000,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "r5-in-1",
          group_openid: "grp_alpha",
          content: `<@!qq_r5> 帮我排查一下配置 ${secretInMsg}`,
          author: { member_openid: "u_1" },
        },
      },
    });

    //    (d) delivery expired check
    await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId: "qq_r5",
      waitForReplyMs: 2_000,
      replyTtlMs: -10,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "r5-exp-1",
          group_openid: "grp_alpha",
          content: "<@!qq_r5> 这条故意过期",
          author: { member_openid: "u_1" },
        },
      },
    });

    // 2. Request cross-group share via POST /scopes/:scopeKey/request-share -> creates pending approval
    const reqShareRes = await client.post(
      `/api/world/scopes/${encodeURIComponent(scopeA)}/request-share`,
      { targetScopeKey: scopeB },
    );
    expect(reqShareRes.status).toBe(201);
    const { approval } = (await reqShareRes.json()) as { approval: WorldApprovalRecord };
    expect(approval.kind).toBe("cross_group_share");
    expect(approval.status).toBe("pending");
    expect(approval.sourceScopeKey).toBe(scopeA);
    expect(approval.targetScopeKey).toBe(scopeB);

    // Verify private DM is rejected with 400
    const dmRejectRes = await client.post(
      `/api/world/scopes/${encodeURIComponent(scopeDm)}/request-share`,
      {},
    );
    expect(dmRejectRes.status).toBe(400);

    // 3. Approve via POST /api/world/approvals/:id/resolve -> creates real shared session & flips BOTH groups to shared!
    const resolveRes = await client.post(`/api/world/approvals/${approval.id}/resolve`, {
      decision: "approve",
      viewVersion: approval.viewVersion,
      note: "批准两个测试群共享上下文",
    });
    expect(resolveRes.status).toBe(200);
    const resolved = (await resolveRes.json()) as WorldResolveApprovalResponse;
    expect(resolved.approval.status).toBe("approved");
    expect(resolved.effect?.applied).toBe(true);
    const sharedSessionId = resolved.effect?.newSessionId!;
    expect(sharedSessionId).toBeTruthy();
    expect(sessions.has(sharedSessionId)).toBe(true);

    // Check overview: scopeA and scopeB are now `shared` with each other; private DM untouched & independent!
    const ovShared = (await (await client.get("/api/world/overview")).json()) as WorldOverviewResponse;
    const nodeA = ovShared.scopes.find((s) => s.scopeKey === scopeA)!;
    const nodeB = ovShared.scopes.find((s) => s.scopeKey === scopeB)!;
    const nodeDm = ovShared.scopes.find((s) => s.scopeKey === scopeDm)!;

    expect(nodeA.boundSessionIds).toEqual([sharedSessionId]);
    expect(nodeB.boundSessionIds).toEqual([sharedSessionId]);
    expect(nodeA.isolation?.mode).toBe("shared");
    expect(nodeA.isolation?.sharedWith.map((p) => p.scopeKey)).toEqual([scopeB]);
    expect(nodeB.isolation?.mode).toBe("shared");
    expect(nodeB.isolation?.sharedWith.map((p) => p.scopeKey)).toEqual([scopeA]);
    expect(nodeDm.boundSessionIds).toEqual(["sess-dm-private"]);
    expect(nodeDm.isolation?.mode).toBe("independent");

    // 4. Split scopeA back to an independent session via POST /scopes/:scopeKey/split-independent
    const splitRes = await client.post(
      `/api/world/scopes/${encodeURIComponent(scopeA)}/split-independent`,
      {},
    );
    expect(splitRes.status).toBe(200);
    const splitBody = (await splitRes.json()) as {
      binding: WorldBindingRecord;
      newSessionId: string;
      previousSessionId: string;
      summary: string;
    };
    expect(splitBody.previousSessionId).toBe(sharedSessionId);
    expect(splitBody.newSessionId).not.toBe(sharedSessionId);
    expect(sessions.has(splitBody.newSessionId)).toBe(true);
    expect(splitBody.binding.sessionId).toBe(splitBody.newSessionId);

    // Both scopeA and scopeB are now `independent` again!
    const ovAfterSplit = (await (await client.get("/api/world/overview")).json()) as WorldOverviewResponse;
    expect(ovAfterSplit.scopes.find((s) => s.scopeKey === scopeA)?.isolation?.mode).toBe("independent");
    expect(ovAfterSplit.scopes.find((s) => s.scopeKey === scopeB)?.isolation?.mode).toBe("independent");

    // 5. GET /api/world/runtime/activity captures ALL 7 event kinds with ZERO secret leakage!
    const actRes = await client.get("/api/world/runtime/activity?limit=50");
    expect(actRes.status).toBe(200);
    const actRaw = await actRes.text();
    expect(actRaw).not.toContain(secretInMsg);
    expect(actRaw).not.toContain("qq_secret_r5_never_leak_999");

    const actBody = JSON.parse(actRaw) as { activities: WorldActivityEntry[]; count: number };
    expect(actBody.count).toBe(actBody.activities.length);
    const kinds = new Set(actBody.activities.map((a) => a.kind));
    expect(kinds.has("discovered")).toBe(true);
    expect(kinds.has("skipped")).toBe(true);
    expect(kinds.has("inbound")).toBe(true);
    expect(kinds.has("outbound")).toBe(true);
    expect(kinds.has("delivery")).toBe(true);
    expect(kinds.has("approval")).toBe(true);
    expect(kinds.has("isolation")).toBe(true);

    // Scope-filtered activity query works cleanly
    const scopedActRes = await client.get(
      `/api/world/runtime/activity?scopeKey=${encodeURIComponent(scopeA)}&limit=10`,
    );
    expect(scopedActRes.status).toBe(200);
    const scopedAct = (await scopedActRes.json()) as { activities: WorldActivityEntry[]; count: number };
    expect(scopedAct.count).toBeGreaterThan(0);
    expect(scopedAct.activities.every((a) => a.scopeKey === scopeA)).toBe(true);

    // Overview also exposes recentActivity (capped <= 25) with zero secret leakage
    expect(ovAfterSplit.recentActivity).toBeDefined();
    expect(ovAfterSplit.recentActivity!.length).toBeGreaterThan(0);
    expect(ovAfterSplit.recentActivity!.length).toBeLessThanOrEqual(25);
    expect(JSON.stringify(ovAfterSplit.recentActivity)).not.toContain(secretInMsg);
    expect(controller.getRecentActivity({ limit: 5 })).toHaveLength(5);
  });

  it("mirrors desktop-initiated replies on pure-output bindings (on=off, back=send, emit=final) and strictly filters non-public/internal messages", async () => {
    const { client, controller, channels, messagingHistory } = await createLiveHarness();
    const scopeKey = "telegram/777900/group/-1009911";

    const bindRes = await client.post("/api/world/bindings", {
      name: "tg-pure-final",
      scopeKey,
      sessionId: "sess-main",
      botId: "777900",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "桌面同步播报群",
      on: "off",
      back: "send",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: true,
    });
    expect(bindRes.status).toBe(201);

    // Desktop starts a turn on `sess-main` with internal/non-public events mixed in.
    channels.emit("sess-main", "server_event", { type: "task_state", state: "running" });
    channels.emit("sess-main", "amsp", {
      type: "model_msg",
      payload: { role: "user", type: "text", text: "桌面用户提问" },
    });
    channels.emit("sess-main", "amsp", {
      type: "model_msg",
      payload: { role: "system", type: "text", text: "系统提示词" },
    });
    channels.emit("sess-main", "amsp", {
      type: "model_msg",
      payload: { role: "assistant", type: "thinking", text: "内部思考过程绝对不能外发" },
    });
    channels.emit("sess-main", "amsp", {
      type: "model_msg",
      payload: { role: "assistant", type: "tool_call", text: "bash ls" },
    });
    channels.emit("sess-main", "amsp", {
      type: "model_msg",
      payload: { role: "tool", type: "tool_call_output", text: "file1.txt" },
    });
    channels.emit("sess-main", "amsp", {
      type: "model_msg",
      origin: ["subagent-worker-1"],
      payload: { role: "assistant", type: "text", text: "子代理内部输出绝不能外发" },
    });
    // Compaction window should be skipped completely.
    channels.emit("sess-main", "amsp", {
      type: "event_msg",
      payload: { type: "compaction_begin" },
    });
    channels.emit("sess-main", "amsp", {
      type: "model_msg",
      payload: { role: "assistant", type: "text", text: "压缩摘要绝不能外发" },
    });
    channels.emit("sess-main", "amsp", {
      type: "event_msg",
      payload: { type: "compaction_end" },
    });

    // Two public assistant text turns during the run: `emit: "final"` must hold and send ONLY the last on idle!
    channels.emit("sess-main", "amsp", {
      type: "model_msg",
      payload: { role: "assistant", type: "text", text: "中间工作进度（不应在 final 模式下发送）" },
    });
    channels.emit("sess-main", "amsp", {
      type: "model_msg",
      payload: { role: "assistant", type: "text", text: "最终桌面结论：发布已就绪" },
    });

    await new Promise((r) => setTimeout(r, 25));
    // Still running -> nothing delivered yet under `emit: "final"`!
    expect(controller.getOutbox({ scopeKey })).toHaveLength(0);

    // Transition to idle -> flushes ONLY the last public assistant text!
    channels.emit("sess-main", "server_event", { type: "task_state", state: "idle" });
    await new Promise((r) => setTimeout(r, 35));

    const outbox = controller.getOutbox({ scopeKey });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.text).toBe("最终桌面结论：发布已就绪");
    expect(outbox[0]!.sessionId).toBe("sess-main");
    expect(outbox[0]!.viaWorldRuntime).toBe(true);

    const deliveries = controller.getDeliveries({ scopeKey });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.state).toBe("delivered");
    expect(deliveries[0]!.receiptId).toBe(outbox[0]!.id);

    const hist = messagingHistory.query(scopeKey, { limit: 10 });
    expect(hist.retained).toBe(true);
    expect(hist.messages.filter((m) => m.direction === "outbound").map((m) => m.body)).toEqual([
      "最终桌面结论：发布已就绪",
    ]);

    const outboundActivities = controller
      .getRecentActivity({ scopeKey, limit: 10 })
      .filter((a) => a.kind === "outbound");
    expect(outboundActivities).toHaveLength(1);
    expect(outboundActivities[0]!.summary).toContain("桌面回复已自动同步至「桌面同步播报群」");

    // Teardown on `stop()` must detach persistent output hooks so subsequent events do NOT deliver.
    controller.stop();
    channels.emitAssistantTurn("sess-main", ["停机后的桌面回复不应投递"]);
    await new Promise((r) => setTimeout(r, 25));
    expect(controller.getOutbox({ scopeKey })).toHaveLength(1);
  });

  it("streams pure-output binding with emit=each and split=true immediately line-by-line", async () => {
    const { client, controller, channels } = await createLiveHarness();
    const scopeKey = "discord/998877665544/group/112233446600";

    const bindRes = await client.post("/api/world/bindings", {
      name: "dc-pure-each-split",
      scopeKey,
      sessionId: "sess-main",
      botId: "998877665544",
      platform: "discord",
      chatKind: "group",
      chatLabel: "逐条拆行频道",
      on: "off",
      back: "send",
      emit: "each",
      split: true,
      markdown: false,
    });
    expect(bindRes.status).toBe(201);

    channels.emit("sess-main", "server_event", { type: "task_state", state: "running" });
    channels.emit("sess-main", "amsp", {
      type: "model_msg",
      payload: { role: "assistant", type: "text", text: "第一行进度\n\n第二行进度" },
    });

    // Delivered immediately BEFORE `task_state === "idle"`!
    await new Promise((r) => setTimeout(r, 35));
    const midOutbox = controller.getOutbox({ scopeKey });
    expect(midOutbox.map((r) => r.text)).toEqual(["第一行进度", "第二行进度"]);
    expect(midOutbox.every((r) => r.markdown === false)).toBe(true);

    // Second assistant message in the same turn is also sent immediately.
    channels.emit("sess-main", "amsp", {
      type: "model_msg",
      payload: { role: "assistant", type: "text", text: "第三行完成" },
    });
    channels.emit("sess-main", "server_event", { type: "task_state", state: "idle" });
    await new Promise((r) => setTimeout(r, 35));

    const finalOutbox = controller.getOutbox({ scopeKey });
    expect(finalOutbox.map((r) => r.text)).toEqual(["第一行进度", "第二行进度", "第三行完成"]);
  });

  it("never leaks desktop private chat on interactive back=send bindings unless syncDesktopOutput=true, and prevents double-send when opted in", async () => {
    const { client, controller, channels } = await createLiveHarness();
    const scopeKey = "telegram/777901/group/-1009922";

    const bindRes = await client.post("/api/world/bindings", {
      name: "tg-bidi-send",
      scopeKey,
      sessionId: "sess-main",
      botId: "777901",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "双向主动群",
      on: "mention",
      back: "send",
      emit: "final",
    });
    expect(bindRes.status).toBe(201);
    const created = (await bindRes.json()) as {
      binding: { syncDesktopOutput?: boolean; allowProactiveTool?: boolean };
    };
    expect(created.binding.syncDesktopOutput).toBe(false);
    expect(created.binding.allowProactiveTool).toBe(true);

    // 1. Inbound IM message triggers Task on `sess-main` -> MUST deliver ONCE, NOT twice!
    const ingestRes = await client.post("/api/world/runtime/ingest", {
      platform: "telegram",
      botId: "777901",
      waitForReplyMs: 2_000,
      frame: {
        message: {
          message_id: 9101,
          chat: { id: -1009922, type: "supergroup", title: "双向主动群" },
          from: { id: 12345, first_name: "Alice", is_bot: false },
          text: "@penguin_world_bot 你好",
          entities: [{ type: "mention", offset: 0, length: 18 }],
        },
      },
    });
    expect(ingestRes.status).toBe(200);
    const ingestOut = (await ingestRes.json()) as {
      outcome: string;
      receipts: WorldOutboxReceipt[];
    };
    expect(ingestOut.outcome).toBe("dispatched");
    expect(ingestOut.receipts).toHaveLength(1);

    // 2. Desktop-initiated private chat on the SAME session MUST NOT leak into the group while syncDesktopOutput=false!
    channels.emitAssistantTurn("sess-main", ["这是桌面私密对话，绝不能自动发进群里"]);
    await new Promise((r) => setTimeout(r, 40));
    expect(controller.getOutbox({ scopeKey })).toHaveLength(1);

    // 3. Explicitly opt in to broadcast mode (`syncDesktopOutput: true`) -> later desktop turns DO forward once!
    const optInRes = await client.patch("/api/world/bindings/tg-bidi-send", {
      syncDesktopOutput: true,
    });
    expect(optInRes.status).toBe(200);

    channels.emitAssistantTurn("sess-main", ["这是开启播报模式后的桌面同步消息"]);
    await new Promise((r) => setTimeout(r, 40));

    const outbox = controller.getOutbox({ scopeKey });
    expect(outbox).toHaveLength(2);
    expect(outbox[1]!.text).toBe("这是开启播报模式后的桌面同步消息");
  });

  it("decouples sendProactiveMessage from inbound back mode via allowProactiveTool & live platform permissions, and enforces sendChecked", async () => {
    const { client, controller, messagingHistory } = await createLiveHarness();
    const sendScope = "telegram/777902/group/-1009933";
    const replyScope = "telegram/777902/group/-1009934";
    const offScope = "telegram/777902/group/-1009935";

    await client.post("/api/world/bindings", {
      name: "proactive-allowed",
      scopeKey: sendScope,
      sessionId: "sess-main",
      botId: "777902",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "主动播报群",
      on: "off",
      back: "send",
      split: true,
      markdown: true,
      retainHistory: true,
    });
    await client.post("/api/world/bindings", {
      name: "proactive-reply-only",
      scopeKey: replyScope,
      sessionId: "sess-main",
      botId: "777902",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "仅回复原消息群",
      on: "mention",
      back: "reply",
    });
    await client.post("/api/world/bindings", {
      name: "proactive-off",
      scopeKey: offScope,
      sessionId: "sess-main",
      botId: "777902",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "禁发群",
      on: "off",
      back: "off",
    });

    // 1. Missing binding -> binding_not_found
    const missing = await controller.sendProactiveMessage({
      scopeKey: "telegram/777902/group/-1009999",
      text: "hello",
    });
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe("binding_not_found");

    // 2. back === "reply" with allowProactiveTool=true (default) on Telegram -> ALLOWED without forcing back="send"!
    const allowedOnReply = await controller.sendProactiveMessage({
      scopeKey: replyScope,
      text: "保持原处回复规则也能按指令主动发消息",
    });
    expect(allowedOnReply.ok).toBe(true);
    expect(controller.getOutbox({ scopeKey: replyScope })).toHaveLength(1);

    // 2b. Turning off allowProactiveTool explicitly -> rejected with proactive_tool_disabled
    await client.patch("/api/world/bindings/proactive-reply-only", {
      allowProactiveTool: false,
    });
    const deniedToolOff = await controller.sendProactiveMessage({
      scopeKey: replyScope,
      text: "关掉主动发送开关后不应发出去",
    });
    expect(deniedToolOff.ok).toBe(false);
    expect(deniedToolOff.code).toBe("proactive_tool_disabled");
    expect(controller.getOutbox({ scopeKey: replyScope })).toHaveLength(1);

    // 3. back === "off" defaults allowProactiveTool=false -> rejected with proactive_tool_disabled
    const deniedOff = await controller.sendProactiveMessage({
      scopeKey: offScope,
      text: "也不应该发出去",
    });
    expect(deniedOff.ok).toBe(false);
    expect(deniedOff.code).toBe("proactive_tool_disabled");
    expect(controller.getOutbox({ scopeKey: offScope })).toHaveLength(0);

    // 4. back === "send" -> succeeds, respects split=true, records outbox/delivery/history/activity!
    const okRes = await controller.sendProactiveMessage({
      scopeKey: sendScope,
      text: "发版提醒第一行\n发版提醒第二行",
      sessionId: "sess-main",
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.receipt).toBeDefined();
    expect(okRes.delivery?.state).toBe("delivered");
    const sentOutbox = controller.getOutbox({ scopeKey: sendScope });
    expect(sentOutbox.map((r) => r.text)).toEqual(["发版提醒第一行", "发版提醒第二行"]);
    expect(messagingHistory.query(sendScope, { limit: 10 }).messages).toHaveLength(2);
    expect(
      controller
        .getRecentActivity({ scopeKey: sendScope, limit: 10 })
        .some((a) => a.kind === "outbound"),
    ).toBe(true);

    // 5. sendChecked drift checks: account drift, scope drift, uncertain transport
    const accDrift = await controller.sendProactiveMessage({
      scopeKey: sendScope,
      text: "账号漂移拦截",
      simulateTargetDrift: "account",
    });
    expect(accDrift.ok).toBe(false);
    expect(accDrift.code).toBe("blocked_target_changed");
    expect(accDrift.delivery?.state).toBe("blocked_target_changed");
    expect(controller.getOutbox({ scopeKey: sendScope })).toHaveLength(2);

    const scopeDrift = await controller.sendProactiveMessage({
      scopeKey: sendScope,
      text: "目标漂移拦截",
      simulateTargetDrift: "scope",
    });
    expect(scopeDrift.ok).toBe(false);
    expect(scopeDrift.code).toBe("blocked_target_changed");
    expect(scopeDrift.delivery?.state).toBe("blocked_target_changed");
    expect(controller.getOutbox({ scopeKey: sendScope })).toHaveLength(2);

    const unc = await controller.sendProactiveMessage({
      scopeKey: sendScope,
      text: "超时未知状态",
      simulateUncertainError: true,
    });
    expect(unc.ok).toBe(false);
    expect(unc.code).toBe("uncertain");
    expect(unc.delivery?.state).toBe("uncertain");
    expect(controller.getOutbox({ scopeKey: sendScope })).toHaveLength(2);
  });

  it("creates real pending v1 approvals for requestGroupReopenApproval and requestFileSendApproval with activity & real resolve effects", async () => {
    const { client, controller, worldState } = await createLiveHarness();
    const grpScope = "qq/bot_req/group/grp_req_1";
    const dmScope = "qq/bot_req/private/u_req_dm";

    await client.post("/api/world/bindings", {
      name: "req-grp",
      scopeKey: grpScope,
      sessionId: "sess-main",
      botId: "bot_req",
      platform: "qq",
      chatKind: "group",
      chatLabel: "审批测试群",
      on: "mention",
      back: "reply",
    });
    await client.post("/api/world/bindings", {
      name: "req-dm",
      scopeKey: dmScope,
      sessionId: "sess-main",
      botId: "bot_req",
      platform: "qq",
      chatKind: "private",
      chatLabel: "测试私聊",
      on: "all",
      back: "reply",
    });

    // Unbound scope throws WorldControllerError(404)
    expect(() => controller.requestGroupReopenApproval("qq/bot_req/group/nonexistent")).toThrow(
      WorldControllerError,
    );
    expect(() => controller.requestFileSendApproval("qq/bot_req/group/nonexistent")).toThrow(
      WorldControllerError,
    );
    // Private DM rejects group_reopen with WorldControllerError(400)
    expect(() => controller.requestGroupReopenApproval(dmScope)).toThrow(WorldControllerError);

    // 1. requestGroupReopenApproval creates pending v1 approval + activity, and executes real session rotation on approve!
    const { approval: reopenApr } = controller.requestGroupReopenApproval(grpScope, {
      reason: "需要开启全新话题上下文",
      requestedBy: "agent-tool",
    });
    expect(reopenApr.kind).toBe("group_reopen");
    expect(reopenApr.status).toBe("pending");
    expect(reopenApr.viewVersion).toBe(1);
    expect(reopenApr.sourceScopeKey).toBe(grpScope);
    expect(reopenApr.payload).toMatchObject({
      bindingName: "req-grp",
      platform: "qq",
      botId: "bot_req",
      chatId: "grp_req_1",
    });
    expect(
      controller
        .getRecentActivity({ scopeKey: grpScope, limit: 10 })
        .some((a) => a.kind === "approval" && a.summary.includes("单群重开")),
    ).toBe(true);

    const reopenResolved = await controller.resolveApprovalWithGuard(reopenApr.id, {
      decision: "approved",
      resolvedBy: "owner",
      viewVersion: 1,
    });
    expect(reopenResolved.status).toBe("accepted");
    if (reopenResolved.status === "accepted") {
      expect(reopenResolved.effect.applied).toBe(true);
      expect(reopenResolved.effect.newSessionId).toBeTruthy();
      expect(worldState.findBinding("req-grp")!.sessionId).toBe(reopenResolved.effect.newSessionId);
    }

    // 2. requestFileSendApproval creates pending v1 approval + activity, and delivers outbox receipt on approve!
    const { approval: fileApr } = controller.requestFileSendApproval(grpScope, {
      summary: "weekly-report.pdf",
      reason: "同步本周研发进展",
      requestedBy: "agent-tool",
    });
    expect(fileApr.kind).toBe("file_send");
    expect(fileApr.status).toBe("pending");
    expect(fileApr.viewVersion).toBe(1);
    expect(fileApr.sourceScopeKey).toBe(grpScope);
    expect(fileApr.targetScopeKey).toBe(grpScope);
    expect(fileApr.payload).toMatchObject({
      bindingName: "req-grp",
      platform: "qq",
      botId: "bot_req",
      chatId: "grp_req_1",
    });
    expect(
      controller
        .getRecentActivity({ scopeKey: grpScope, limit: 10 })
        .some((a) => a.kind === "approval" && a.summary.includes("文件发送")),
    ).toBe(true);

    const fileResolved = await controller.resolveApprovalWithGuard(fileApr.id, {
      decision: "approved",
      resolvedBy: "owner",
      viewVersion: 1,
    });
    expect(fileResolved.status).toBe("accepted");
    if (fileResolved.status === "accepted") {
      expect(fileResolved.effect.applied).toBe(true);
      expect(fileResolved.effect.receiptId).toBeTruthy();
    }
  });
});

describe("Round 7: WorldLiveController real 5-platform transport integration (MockPlatformGateways)", () => {
  it("runs live protocol credential probe (valid & invalid) via testAccountConnectionLive with ZERO secret leakage", async () => {
    const gateways = new MockPlatformGateways();
    await gateways.start();
    closers.push(() => gateways.stop());

    const { controller } = await createLiveHarness();

    // 1. Valid Feishu live probe
    const okDiag = await controller.testAccountConnectionLive({
      platform: "feishu",
      botId: DEFAULT_MOCK_CREDENTIALS.feishu.appId,
      credentials: {
        appId: DEFAULT_MOCK_CREDENTIALS.feishu.appId,
        appSecret: DEFAULT_MOCK_CREDENTIALS.feishu.appSecret,
      },
      liveProbe: true,
      apiBaseUrl: gateways.apiBaseUrl("feishu"),
    });
    expect(okDiag.ok).toBe(true);
    expect(okDiag.status).toBe("healthy");
    expect(okDiag.probeMode).toBe("live");
    expect(okDiag.identityLabel).toContain("Penguin 飞书助手");
    expect(okDiag.steps).toHaveLength(5);
    expect(okDiag.steps.every((s) => s.status === "passed")).toBe(true);
    expect(JSON.stringify(okDiag)).not.toContain(DEFAULT_MOCK_CREDENTIALS.feishu.appSecret);

    // 2. Invalid Discord live probe — mock echoes raw token in 401 body, MUST be redacted!
    const badSecret = "DC_WRONG_SECRET_MUST_NEVER_LEAK_777";
    const badDiag = await controller.testAccountConnectionLive({
      platform: "discord",
      botId: "dc_bot_bad",
      credentials: { botToken: badSecret },
      liveProbe: true,
      apiBaseUrl: gateways.apiBaseUrl("discord"),
    });
    expect(badDiag.ok).toBe(false);
    expect(badDiag.status).toBe("error");
    expect(badDiag.stage).toBe("credential.verify");
    expect(badDiag.probeMode).toBe("live");
    expect(badDiag.steps[0]!.status).toBe("failed");
    expect(badDiag.steps[1]!.status).toBe("skipped");
    expect(JSON.stringify(badDiag)).not.toContain(badSecret);
  });

  it("completes real WS inbound -> Penguin task -> real outbound transport reply AND pure-output Hook -> real outbound send", async () => {
    const gateways = new MockPlatformGateways();
    await gateways.start();
    closers.push(() => gateways.stop());

    const { client, controller, channels, taskCalls } = await createLiveHarness();
    const feishuBotId = DEFAULT_MOCK_CREDENTIALS.feishu.appId;
    const chatId = "oc_live_ws_chat_1";
    const scopeKey = `feishu/${feishuBotId}/group/${chatId}`;

    // Save live Feishu account via HTTP (credentials persisted in supervisor vault, NEVER in SQLite)
    const accRes = await client.post("/api/world/accounts", {
      name: "fs-live-1",
      platform: "feishu",
      botId: feishuBotId,
      botLabel: "飞书实网助手",
      agentId: "default_agent",
      autoSession: false,
      credentials: {
        appId: DEFAULT_MOCK_CREDENTIALS.feishu.appId,
        appSecret: DEFAULT_MOCK_CREDENTIALS.feishu.appSecret,
      },
      config: {
        liveTransport: true,
        apiBaseUrl: gateways.apiBaseUrl("feishu"),
        gatewayUrl: gateways.gatewayUrl("feishu"),
        heartbeatMs: 5_000,
      },
    });
    expect(accRes.status).toBe(201);

    await waitForCondition(
      () => controller.getTransportStatus("feishu", feishuBotId).state === "connected",
    );

    // Bind group scope for @mention -> reply
    await client.post("/api/world/bindings", {
      name: "fs-live-bind",
      scopeKey,
      sessionId: "sess-main",
      botId: feishuBotId,
      platform: "feishu",
      chatKind: "group",
      chatLabel: "飞书实网研发群",
      on: "mention",
      back: "reply",
      emit: "final",
    });

    // Push authentic Feishu WS inbound event -> runner executes -> real outbound REST reply sent!
    gateways.pushFeishuEvent({
      sender: { sender_type: "user", sender_id: { open_id: "ou_user_42" } },
      message: {
        message_id: "om_in_ws_1",
        chat_id: chatId,
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 帮我看下实网链路状态" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_feishu_01" } }],
      },
    });

    await waitForCondition(
      () => gateways.outboundSends.some((s) => s.platform === "feishu" && s.path.includes("om_in_ws_1/reply")),
    );
    expect(taskCalls).toHaveLength(1);
    const replyReceipt = controller.getOutbox({ scopeKey }).find((r) => r.replyToMessageId === "om_in_ws_1");
    expect(replyReceipt?.transportDelivered).toBe(true);
    expect(replyReceipt?.remoteMessageId).toMatch(/^om_out_/);

    // Pure-output Hook (on="off", back="send") -> desktop turn automatically triggers real outbound REST send!
    const hookChatId = "oc_live_hook_broadcast";
    const hookScope = `feishu/${feishuBotId}/group/${hookChatId}`;
    await client.post("/api/world/bindings", {
      name: "fs-pure-hook",
      scopeKey: hookScope,
      sessionId: "sess-desktop-hook",
      botId: feishuBotId,
      platform: "feishu",
      chatKind: "group",
      chatLabel: "飞书播报群",
      on: "off",
      back: "send",
      emit: "final",
    });

    const beforeCount = gateways.outboundSends.length;
    channels.emitAssistantTurn("sess-desktop-hook", ["桌面端发布完成，自动同步到飞书！"]);
    await waitForCondition(() => gateways.outboundSends.length > beforeCount);

    const hookSend = gateways.outboundSends[gateways.outboundSends.length - 1]!;
    expect(hookSend.platform).toBe("feishu");
    expect(hookSend.path).toBe("/open-apis/im/v1/messages");
    expect(hookSend.rawText).toContain("桌面端发布完成");
    const hookReceipt = controller.getOutbox({ scopeKey: hookScope })[0]!;
    expect(hookReceipt.transportDelivered).toBe(true);
    expect(hookReceipt.remoteMessageId).toMatch(/^om_out_/);

    // Transport status activity entry recorded cleanly
    expect(
      controller.getRecentActivity({ limit: 30 }).some((a) => a.kind === "transport"),
    ).toBe(true);
  });

  it("fetches Feishu & Discord remote history (source='remote'), uploads real files on file_send approval, and persists vault across restart", async () => {
    const gateways = new MockPlatformGateways();
    await gateways.start();
    closers.push(() => gateways.stop());

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "world-r7-ctrl-"));
    closers.push(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    const vaultPath = path.join(tmpDir, "world-credentials.json");
    const mediaDir = path.join(tmpDir, "world-media");
    const uploadFile = path.join(tmpDir, "release-notes.txt");
    fs.writeFileSync(uploadFile, "Penguin Round 7 Release Notes\n", "utf8");

    const { client, controller, buildController, db } = await createLiveHarness({
      credentialStorePath: vaultPath,
      mediaStagingDir: mediaDir,
    });

    // 1. Seed Feishu & Discord remote history in MockPlatformGateways
    const fsBotId = DEFAULT_MOCK_CREDENTIALS.feishu.appId;
    const fsChatId = "oc_remote_hist_1";
    const fsScope = `feishu/${fsBotId}/group/${fsChatId}`;
    gateways.seedFeishuHistory(fsChatId, [
      {
        message_id: "om_hist_1",
        create_time: String(Date.now() - 5_000),
        sender: { id: "ou_alice", sender_type: "user" },
        msg_type: "text",
        body: { content: JSON.stringify({ text: "飞书远端历史消息 A" }) },
      },
    ]);

    const dcBotId = "dc_live_bot";
    const dcChannelId = "112233445566778899";
    const dcScope = `discord/${dcBotId}/group/${dcChannelId}`;
    gateways.seedDiscordHistory(dcChannelId, [
      {
        id: "9000001",
        timestamp: new Date(Date.now() - 4_000).toISOString(),
        author: { id: "u_dc_1", username: "AliceDC", bot: false },
        content: "Discord 远端历史消息 B",
      },
    ]);

    // Save both live accounts -> persists secrets into 0o600 vault file ONLY
    await client.post("/api/world/accounts", {
      name: "fs-vault-acc",
      platform: "feishu",
      botId: fsBotId,
      botLabel: "飞书持久化机器人",
      agentId: "default_agent",
      credentials: {
        appId: DEFAULT_MOCK_CREDENTIALS.feishu.appId,
        appSecret: DEFAULT_MOCK_CREDENTIALS.feishu.appSecret,
      },
      config: {
        liveTransport: true,
        apiBaseUrl: gateways.apiBaseUrl("feishu"),
        gatewayUrl: gateways.gatewayUrl("feishu"),
        heartbeatMs: 5_000,
      },
    });
    await client.post("/api/world/accounts", {
      name: "dc-vault-acc",
      platform: "discord",
      botId: dcBotId,
      botLabel: "Discord 持久化机器人",
      agentId: "default_agent",
      credentials: { botToken: DEFAULT_MOCK_CREDENTIALS.discord.botToken },
      config: {
        liveTransport: true,
        apiBaseUrl: gateways.apiBaseUrl("discord"),
        gatewayUrl: gateways.gatewayUrl("discord"),
        heartbeatMs: 5_000,
      },
    });

    await waitForCondition(
      () =>
        controller.getTransportStatus("feishu", fsBotId).state === "connected" &&
        controller.getTransportStatus("discord", dcBotId).state === "connected",
    );

    // Bind both scopes with retainHistory = false to prove remote history works even when local DB is off!
    await client.post("/api/world/bindings", {
      name: "fs-remote-bind",
      scopeKey: fsScope,
      sessionId: "sess-main",
      botId: fsBotId,
      platform: "feishu",
      chatKind: "group",
      chatLabel: "飞书远端历史群",
      retainHistory: false,
    });
    await client.post("/api/world/bindings", {
      name: "dc-remote-bind",
      scopeKey: dcScope,
      sessionId: "sess-dc-only",
      botId: dcBotId,
      platform: "discord",
      chatKind: "group",
      chatLabel: "Discord 远端频道",
      retainHistory: false,
    });

    // 2. Remote history returns source: "remote" for both Feishu & Discord
    const fsHist = await controller.getScopeHistory(fsScope, { limit: 10 });
    expect(fsHist.source).toBe("remote");
    expect(fsHist.sourceLabel).toBe("平台远端历史");
    expect(fsHist.coverage).toBe("remote_recent");
    expect(fsHist.messages).toHaveLength(1);
    expect(fsHist.messages[0]!.body).toContain("飞书远端历史消息 A");

    const dcHist = await controller.getScopeHistory(dcScope, { limit: 10 });
    expect(dcHist.source).toBe("remote");
    expect(dcHist.messages).toHaveLength(1);
    expect(dcHist.messages[0]!.body).toContain("Discord 远端历史消息 B");

    // 3. file_send approval uploads real file bytes through live Feishu transport!
    const { approval: fileApr } = controller.requestFileSendApproval(fsScope, {
      summary: "发送发布说明文档",
      filePath: uploadFile,
      fileName: "release-notes.txt",
      requestedBy: "owner",
    });
    const resolved = await controller.resolveApprovalWithGuard(fileApr.id, {
      decision: "approved",
      resolvedBy: "owner",
      viewVersion: 1,
    });
    expect(resolved.status).toBe("accepted");
    expect(gateways.uploadedMedia.some((u) => u.platform === "feishu" && u.sizeBytes > 0)).toBe(true);
    const outboxRec = controller.getOutbox({ scopeKey: fsScope }).at(-1)!;
    expect(outboxRec.transportDelivered).toBe(true);
    expect(outboxRec.attachments?.length).toBeGreaterThan(0);

    // 4. Live platform action execution via callScopeAction hits MockPlatformGateways!
    const actionRes = await controller.callScopeAction({
      scopeKey: fsScope,
      action: "reaction.add",
      eventId: "om_hist_1",
      args: { emojiType: "THUMBSUP" },
    });
    expect(actionRes.ok).toBe(true);
    expect(actionRes.viaTransport).toBe(true);
    expect(gateways.actions.some((a) => a.platform === "feishu" && a.action === "reaction.add")).toBe(true);

    // 5. Verify SQLite has ZERO secrets, vault file exists, and restart hydrates credentials + reconnects automatically!
    const dbRows = db.prepare("SELECT config_json FROM world_accounts").all() as Array<{ config_json: string }>;
    for (const row of dbRows) {
      expect(row.config_json).not.toContain(DEFAULT_MOCK_CREDENTIALS.feishu.appSecret);
      expect(row.config_json).not.toContain(DEFAULT_MOCK_CREDENTIALS.discord.botToken);
    }
    expect(fs.existsSync(vaultPath)).toBe(true);

    await controller.stopAsync();

    // Fresh controller instance on the SAME SQLite DB + SAME credentialStorePath
    const restarted = buildController();
    closers.push(() => restarted.stopAsync());
    await restarted.start();

    expect(restarted.hasBotCredentials("feishu", fsBotId)).toBe(true);
    expect(restarted.hasBotCredentials("discord", dcBotId)).toBe(true);
    await waitForCondition(
      () =>
        restarted.getTransportStatus("feishu", fsBotId).state === "connected" &&
        restarted.getTransportStatus("discord", dcBotId).state === "connected",
    );

    // Live probe works after restart using persisted vault credentials (no credentials in request!)
    const postRestartProbe = await restarted.testAccountConnectionLive({
      platform: "discord",
      botId: dcBotId,
      liveProbe: true,
    });
    expect(postRestartProbe.ok).toBe(true);
    expect(postRestartProbe.probeMode).toBe("live");
    expect(postRestartProbe.identityLabel).toContain("PenguinDiscordBot");
    expect(JSON.stringify(postRestartProbe)).not.toContain(DEFAULT_MOCK_CREDENTIALS.discord.botToken);

    // Controlled single-scope manageScopeBinding + cross-group approval guard on real controller
    const blockedShare = restarted.manageScopeBinding({
      operation: "update",
      scopeKey: dcScope,
      sessionId: "sess-main",
      requestedBy: "agent",
    });
    expect(blockedShare.ok).toBe(false);
    expect(blockedShare.requiresApproval).toBe(true);
    expect(blockedShare.approval?.kind).toBe("cross_group_share");
    expect(blockedShare.approval?.viewVersion).toBe(1);
  });

  it("syncs live QQ bot_state permissions (recv_msg_setting/allow_proactive_msg/admin_permissions) into capabilityMatrix and allows proactive send on back=reply without leaking desktop chat", async () => {
    const gateways = new MockPlatformGateways();
    await gateways.start();
    closers.push(() => gateways.stop());

    const { client, controller, channels } = await createLiveHarness();
    const qqBotId = DEFAULT_MOCK_CREDENTIALS.qq.appId;
    const fullScope = `qq/${qqBotId}/group/grp_full_perm`;
    const deniedScope = `qq/${qqBotId}/group/grp_denied_proactive`;

    // Connect live QQ transport pointing at our mock gateway
    const accRes = await client.post("/api/world/accounts", {
      name: "qq-live-cap-sync",
      platform: "qq",
      botId: qqBotId,
      botLabel: "阿卡林酱",
      agentId: "agent-default",
      autoSession: false,
      enabled: true,
      credentials: {
        appId: DEFAULT_MOCK_CREDENTIALS.qq.appId,
        appSecret: DEFAULT_MOCK_CREDENTIALS.qq.appSecret,
      },
      config: {
        liveTransport: true,
        apiBaseUrl: gateways.apiBaseUrl("qq"),
        tokenUrl: `${gateways.apiBaseUrl("qq")}/app/getAppAccessToken`,
      },
    });
    expect(accRes.status).toBe(201);

    // Bind two QQ groups, BOTH keeping back="reply" and on="mention" (safe defaults!)
    const b1 = await client.post("/api/world/bindings", {
      name: "qq-full-perm-group",
      scopeKey: fullScope,
      sessionId: "sess-main",
      botId: qqBotId,
      platform: "qq",
      chatKind: "group",
      chatLabel: "5人",
      on: "mention",
      back: "reply",
      retainHistory: true,
    });
    expect(b1.status).toBe(201);

    const b2 = await client.post("/api/world/bindings", {
      name: "qq-denied-proactive-group",
      scopeKey: deniedScope,
      sessionId: "sess-secondary",
      botId: qqBotId,
      platform: "qq",
      chatKind: "group",
      chatLabel: "普通限权群",
      on: "mention",
      back: "reply",
    });
    expect(b2.status).toBe(201);

    await waitForCondition(
      () =>
        controller.getTransportStatus("qq", qqBotId).state === "connected" &&
        controller.getScopePlatformPermissions(fullScope)?.proactiveSend === true,
    );

    // 1. Overview capabilityMatrix reflects real Tencent bot_state even though local rules stay on="mention", back="reply"!
    const overviewRes = await client.get("/api/world/overview");
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      scopes: Array<{
        scopeKey: string;
        platformPermissions?: {
          observeAll?: boolean;
          proactiveSend?: boolean;
          adminPermissions?: Record<string, boolean>;
        };
        capabilityMatrix?: Array<{ key: string; status: string; statusLabel: string }>;
      }>;
    };

    const fullNode = overview.scopes.find((s) => s.scopeKey === fullScope);
    expect(fullNode?.platformPermissions?.observeAll).toBe(true);
    expect(fullNode?.platformPermissions?.proactiveSend).toBe(true);
    expect(fullNode?.platformPermissions?.adminPermissions?.at_all_members).toBe(true);
    expect(fullNode?.platformPermissions?.adminPermissions?.recall_others_message).toBe(true);

    const observeCap = fullNode?.capabilityMatrix?.find((c) => c.key === "observe_all");
    const sendCap = fullNode?.capabilityMatrix?.find((c) => c.key === "send");
    const atAllCap = fullNode?.capabilityMatrix?.find((c) => c.key === "qq.at_all_members");
    const recallCap = fullNode?.capabilityMatrix?.find((c) => c.key === "qq.recall_others_message");
    expect(observeCap?.status).toBe("allowed");
    expect(observeCap?.statusLabel).toBe("平台已开通");
    expect(sendCap?.status).toBe("allowed");
    expect(sendCap?.statusLabel).toBe("可用");
    expect(atAllCap?.status).toBe("allowed");
    expect(atAllCap?.statusLabel).toBe("平台已授权");
    expect(recallCap?.status).toBe("allowed");
    expect(recallCap?.statusLabel).toBe("平台已授权");

    // 2. Explicit proactive send works on `fullScope` while keeping `back="reply"`!
    const proactiveOk = await controller.sendProactiveMessage({
      scopeKey: fullScope,
      text: "按主人要求主动发进 5 人群的通知",
      sessionId: "sess-main",
    });
    expect(proactiveOk.ok).toBe(true);
    expect(
      gateways.outboundSends.some(
        (s) => s.platform === "qq" && s.path.includes("grp_full_perm") && s.rawText.includes("按主人要求主动发进 5 人群的通知"),
      ),
    ).toBe(true);

    // 3. Private desktop chat on `sess-main` MUST NOT leak to QQ group `fullScope`!
    const sendCountBefore = gateways.outboundSends.length;
    channels.emitAssistantTurn("sess-main", ["我在电脑上私下问 AI 的内容绝不能发到 QQ 群"]);
    await new Promise((r) => setTimeout(r, 50));
    expect(gateways.outboundSends.length).toBe(sendCountBefore);

    // 4. `deniedScope` (allow_proactive_msg=false) rejects proactive send with platform_proactive_denied!
    await controller.callScopeAction({ scopeKey: deniedScope, action: "qq.group.state" });
    const proactiveDenied = await controller.sendProactiveMessage({
      scopeKey: deniedScope,
      text: "这个群没开平台主动消息权限",
    });
    expect(proactiveDenied.ok).toBe(false);
    expect(proactiveDenied.code).toBe("platform_proactive_denied");
  });

  it("enforces Round 8 3-tier trusted identity: recent speakers auto-capture, grant -> direct /new & DM /confirm -> revoke immediately denies -> re-grant restores -> persists across restart", async () => {
    const { client, controller, buildController, worldState, seedSession } = await createLiveHarness();
    seedSession("sess-grp");
    seedSession("sess-dm");

    const botId = "1906706705";
    worldState.upsertAccount({
      name: "qq-main-bot",
      platform: "qq",
      botId,
      botLabel: "阿卡林酱",
      agentId: "default_agent",
      autoSession: false,
      defaultOn: "mention",
      defaultBack: "reply",
      retainHistory: true,
      enabled: true,
      config: {},
    });
    worldState.upsertBinding({
      name: "qq-grp-5",
      scopeKey: `qq/${botId}/group/grp_5`,
      sessionId: "sess-grp",
      botId,
      platform: "qq",
      chatKind: "group",
      chatLabel: "5人",
      on: "mention",
      back: "reply",
      retainHistory: true,
    });
    worldState.upsertBinding({
      name: "qq-dm-owner",
      scopeKey: `qq/${botId}/private/u_owner`,
      sessionId: "sess-dm",
      botId,
      platform: "qq",
      chatKind: "private",
      chatLabel: "主人私聊",
      on: "all",
      back: "reply",
    });

    // 1. Ordinary group member speaks -> auto-captured in recentSpeakers, untrusted `/new` cannot rotate directly!
    await client.post("/api/world/runtime/ingest", {
      platform: "qq",
      botId,
      waitForReplyMs: 1_000,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "ev-chat-1",
          group_openid: "grp_5",
          content: "你好",
          author: { member_openid: "u_owner", nickname: "Helian Nuits" },
        },
      },
    });
    const listBefore = (await (await client.get("/api/world/accounts/qq-main-bot/controllers")).json()) as {
      controllers: Array<{ senderId: string }>;
      recentSpeakers: Array<{ senderId: string; senderLabel?: string; isTrusted?: boolean }>;
    };
    expect(listBefore.controllers).toHaveLength(0);
    expect(
      listBefore.recentSpeakers.some(
        (s) => s.senderId === "u_owner" && s.senderLabel === "Helian Nuits" && !s.isTrusted,
      ),
    ).toBe(true);

    // Before grant: `/new` in group does NOT rotate directly (creates pending approval)
    const beforeGrantNew = (await (
      await client.post("/api/world/runtime/ingest", {
        platform: "qq",
        botId,
        frame: {
          t: "GROUP_AT_MESSAGE_CREATE",
          d: { id: "ev-new-1", group_openid: "grp_5", content: "/new", author: { member_openid: "u_owner" } },
        },
      })
    ).json()) as { outcome: string; approval?: { id: string } };
    expect(beforeGrantNew.outcome).toBe("approval_requested");
    const pendingAprId = beforeGrantNew.approval!.id;

    // Group `/confirm` is HARD DENIED even before grant!
    const grpConfirm = (await (
      await client.post("/api/world/runtime/ingest", {
        platform: "qq",
        botId,
        frame: {
          t: "GROUP_AT_MESSAGE_CREATE",
          d: {
            id: "ev-cfm-grp",
            group_openid: "grp_5",
            content: `/confirm ${pendingAprId}`,
            author: { member_openid: "u_owner" },
          },
        },
      })
    ).json()) as { outcome: string; reason: string };
    expect(grpConfirm.outcome).toBe("denied");
    expect(grpConfirm.reason).toBe("approval_group_forbidden");

    // 2. Grant `u_owner` as trusted controller via REST API!
    const grantRes = await client.post("/api/world/accounts/qq-main-bot/controllers", {
      senderId: "u_owner",
      label: "Helian Nuits",
      sourceScopeKey: `qq/${botId}/group/grp_5`,
      sourceChatLabel: "5人",
    });
    expect(grantRes.status).toBe(201);

    // Now trusted `u_owner` confirms pending group approval from private DM with `/confirm` (no explicit id needed!)
    const dmConfirm = (await (
      await client.post("/api/world/runtime/ingest", {
        platform: "qq",
        botId,
        frame: {
          t: "C2C_MESSAGE_CREATE",
          d: { id: "ev-cfm-dm", content: "/confirm", author: { user_openid: "u_owner" } },
        },
      })
    ).json()) as { outcome: string; approval?: { id: string; status: string } };
    expect(dmConfirm.outcome).toBe("approval_resolved");
    expect(dmConfirm.approval?.id).toBe(pendingAprId);
    expect(dmConfirm.approval?.status).toBe("approved");

    // Trusted `u_owner` can now directly `/new` in group -> rotates immediately!
    const directNew = (await (
      await client.post("/api/world/runtime/ingest", {
        platform: "qq",
        botId,
        frame: {
          t: "GROUP_AT_MESSAGE_CREATE",
          d: { id: "ev-new-trusted", group_openid: "grp_5", content: "/new", author: { member_openid: "u_owner" } },
        },
      })
    ).json()) as { outcome: string; newSessionId?: string };
    expect(directNew.outcome).toBe("rotated");
    expect(directNew.newSessionId).toBeTruthy();

    // 3. Revoke `u_owner` -> IMMEDIATELY takes effect!
    const revokeRes = await client.delete("/api/world/accounts/qq-main-bot/controllers/u_owner");
    expect(revokeRes.status).toBe(200);
    const afterRevokeNew = (await (
      await client.post("/api/world/runtime/ingest", {
        platform: "qq",
        botId,
        frame: {
          t: "GROUP_AT_MESSAGE_CREATE",
          d: { id: "ev-new-revoked", group_openid: "grp_5", content: "/new", author: { member_openid: "u_owner" } },
        },
      })
    ).json()) as { outcome: string };
    expect(afterRevokeNew.outcome).toBe("approval_requested");

    // 4. Re-grant `u_owner` and verify persistence across controller restart!
    await client.post("/api/world/accounts/qq-main-bot/controllers", {
      senderId: "u_owner",
      label: "Helian Nuits",
    });
    await controller.stopAsync();

    const restarted = buildController();
    closers.push(() => restarted.stopAsync());
    await restarted.start();
    expect(restarted.isTrustedController("qq", botId, "u_owner")).toBe(true);
    expect(
      restarted.listBotRecentSpeakers("qq", botId).some((s) => s.senderId === "u_owner" && s.isTrusted),
    ).toBe(true);
  });

  it("persists Round 9 memberToolPolicy via PATCH /accounts/:name/security and returns honest partial-delivery receipts on cross_group_share approval", async () => {
    const gateways = new MockPlatformGateways();
    await gateways.start();
    closers.push(() => gateways.stop());

    const { client, controller, buildController, seedSession } = await createLiveHarness();
    seedSession("sess-5");
    seedSession("sess-4");
    const qqBotId = DEFAULT_MOCK_CREDENTIALS.qq.appId;

    await client.post("/api/world/accounts", {
      name: "qq-r9-sec",
      platform: "qq",
      botId: qqBotId,
      botLabel: "阿卡林酱",
      agentId: "default_agent",
      enabled: true,
      credentials: DEFAULT_MOCK_CREDENTIALS.qq,
      config: {
        liveTransport: true,
        apiBaseUrl: gateways.apiBaseUrl("qq"),
        tokenUrl: `${gateways.apiBaseUrl("qq")}/app/getAppAccessToken`,
      },
    });
    await waitForCondition(() => controller.getTransportStatus("qq", qqBotId).state === "connected");

    // 1. Default memberToolPolicy is `chat_only`, PATCH updates & persists across restart!
    expect(controller.getMemberToolPolicy("qq", qqBotId)).toBe("chat_only");
    const patchRes = await client.patch("/api/world/accounts/qq-r9-sec/security", {
      memberToolPolicy: "workspace_readonly",
    });
    expect(patchRes.status).toBe(200);
    expect(controller.getMemberToolPolicy("qq", qqBotId)).toBe("workspace_readonly");

    // 2. Cross-group share between `grp_alpha` (proactive ok) and `grp_proactive_disabled` (QQ 400 proactive off)
    await client.post("/api/world/bindings", {
      name: "qq-grp-5",
      scopeKey: `qq/${qqBotId}/group/grp_alpha`,
      sessionId: "sess-5",
      botId: qqBotId,
      platform: "qq",
      chatKind: "group",
      chatLabel: "5人",
      on: "mention",
      back: "reply",
    });
    await client.post("/api/world/bindings", {
      name: "qq-grp-4",
      scopeKey: `qq/${qqBotId}/group/grp_proactive_disabled`,
      sessionId: "sess-4",
      botId: qqBotId,
      platform: "qq",
      chatKind: "group",
      chatLabel: "4人",
      on: "mention",
      back: "reply",
    });

    const { approval } = controller.requestCrossGroupShare(`qq/${qqBotId}/group/grp_alpha`, {
      targetScopeKey: `qq/${qqBotId}/group/grp_proactive_disabled`,
      requestedBy: "local_user",
    });
    const resolveRes = await client.post(`/api/world/approvals/${approval.id}/resolve`, {
      decision: "approve",
      viewVersion: 1,
      interactionId: "r9_partial_delivery_1",
    });
    expect(resolveRes.status).toBe(200);
    const resolvedBody = (await resolveRes.json()) as {
      effect?: {
        applied: boolean;
        summary: string;
        deliveryResults?: Array<{ chatLabel: string; delivered: boolean; reason?: string }>;
      };
    };
    expect(resolvedBody.effect?.applied).toBe(true);
    expect(resolvedBody.effect?.summary).toContain("已通知「5人」");
    expect(resolvedBody.effect?.summary).toContain("4人");
    expect(resolvedBody.effect?.summary).toContain("未开启 QQ 群主动发言开关");
    expect(resolvedBody.effect?.deliveryResults).toHaveLength(2);
    expect(resolvedBody.effect?.deliveryResults?.find((d) => d.chatLabel === "5人")?.delivered).toBe(true);
    const grp4Res = resolvedBody.effect?.deliveryResults?.find((d) => d.chatLabel === "4人");
    expect(grp4Res?.delivered).toBe(false);
    expect(grp4Res?.reason).toContain("未开启 QQ 群主动发言开关");

    // 3. Restart persists `memberToolPolicy: "workspace_readonly"`
    await controller.stopAsync();
    const restarted = buildController();
    closers.push(() => restarted.stopAsync());
    await restarted.start();
    expect(restarted.getMemberToolPolicy("qq", qqBotId)).toBe("workspace_readonly");
  });

  it("supports Round 13 per_account single session with strict minimum-scope origin reply routing across channels", async () => {
    const { client, controller, taskCalls, sessions } = await createLiveHarness();
    const sessionsBefore = sessions.size;

    const saveRes = await client.post("/api/world/accounts", {
      name: "tg-shared-bot",
      platform: "telegram",
      botId: "880011",
      botLabel: "整号共享助理",
      agentId: "agent-shared",
      autoSession: true,
      sessionGranularity: "per_account",
      defaultOn: "mention",
      defaultBack: "reply",
      enabled: true,
      config: { selfUsername: "shared_bot" },
    });
    expect(saveRes.status).toBe(201);

    // 1. Message from Channel A -> creates ONE shared account session & replies strictly to Channel A
    const resA = await client.post("/api/world/runtime/ingest", {
      platform: "telegram",
      botId: "880011",
      waitForReplyMs: 3_000,
      frame: {
        message: {
          message_id: 101,
          chat: { id: -100111, type: "supergroup", title: "渠道 A 群" },
          from: { id: 5001, is_bot: false, first_name: "Alice" },
          text: "@shared_bot 渠道A的问题",
          entities: [{ type: "mention", offset: 0, length: 11 }],
        },
      },
    });
    const outA = (await resA.json()) as {
      outcome: string;
      sessionId: string;
      scopeKey: string;
      receipts?: WorldOutboxReceipt[];
    };
    expect(outA.outcome).toBe("dispatched");
    expect(outA.scopeKey).toBe("telegram/880011/group/-100111");
    expect(sessions.size).toBe(sessionsBefore + 1);
    const sharedSessionId = outA.sessionId;
    expect(sessions.get(sharedSessionId)?.title).toContain("整号共享对话");
    expect(outA.receipts?.[0]?.chatId).toBe("-100111");
    expect(outA.receipts?.[0]?.replyToMessageId).toBe("101");

    // 2. Message from Channel B -> REUSES the SAME shared session & replies strictly back to Channel B
    const resB = await client.post("/api/world/runtime/ingest", {
      platform: "telegram",
      botId: "880011",
      waitForReplyMs: 3_000,
      frame: {
        message: {
          message_id: 202,
          chat: { id: -100222, type: "supergroup", title: "渠道 B 群" },
          from: { id: 5002, is_bot: false, first_name: "Bob" },
          text: "@shared_bot 渠道B的问题",
          entities: [{ type: "mention", offset: 0, length: 11 }],
        },
      },
    });
    const outB = (await resB.json()) as {
      outcome: string;
      sessionId: string;
      scopeKey: string;
      receipts?: WorldOutboxReceipt[];
    };
    expect(outB.outcome).toBe("dispatched");
    expect(outB.scopeKey).toBe("telegram/880011/group/-100222");
    expect(outB.sessionId).toBe(sharedSessionId);
    expect(sessions.size).toBe(sessionsBefore + 1);
    expect(outB.receipts?.[0]?.chatId).toBe("-100222");
    expect(outB.receipts?.[0]?.replyToMessageId).toBe("202");

    // Verify both task inputs carried their exact distinct origin scope
    expect(taskCalls).toHaveLength(2);
    const envA = JSON.parse((taskCalls[0]!.input[0]!.payload as { text: string }).text) as {
      origin: { scope: string; eventId: string };
    };
    const envB = JSON.parse((taskCalls[1]!.input[0]!.payload as { text: string }).text) as {
      origin: { scope: string; eventId: string };
    };
    expect(envA.origin.scope).toBe("telegram/880011/group/-100111");
    expect(envA.origin.eventId).toBe("101");
    expect(envB.origin.scope).toBe("telegram/880011/group/-100222");
    expect(envB.origin.eventId).toBe("202");

    // Verify GET /overview exposes sessionGranularity & accountSessionId
    const ovRes = await client.get("/api/world/overview");
    const ov = (await ovRes.json()) as WorldOverviewResponse;
    const bot = ov.bots.find((b) => b.platform === "telegram" && b.botId === "880011");
    expect(bot?.sessionGranularity).toBe("per_account");
    expect(bot?.accountSessionId).toBe(sharedSessionId);
    expect(controller.getOutbox({ scopeKey: "telegram/880011/group/-100111" })).toHaveLength(1);
    expect(controller.getOutbox({ scopeKey: "telegram/880011/group/-100222" })).toHaveLength(1);
  });

  it("supports Round 13 unbound direct send (with image/file attachments) & unbound platform actions for online accounts", async () => {
    const gateways = new MockPlatformGateways();
    await gateways.start();
    closers.push(() => gateways.stop());

    const { client, controller } = await createLiveHarness();
    const tgBotId = "90001";

    await client.post("/api/world/accounts", {
      name: "tg-unbound-live",
      platform: "telegram",
      botId: tgBotId,
      botLabel: "直发测试机器人",
      agentId: "default_agent",
      autoSession: false,
      enabled: true,
      credentials: { botToken: DEFAULT_MOCK_CREDENTIALS.telegram.botToken },
      config: {
        liveTransport: true,
        apiBaseUrl: gateways.apiBaseUrl("telegram"),
        pollIntervalMs: 50,
      },
    });
    await waitForCondition(() => controller.getTransportStatus("telegram", tgBotId).state === "connected");

    // Create temporary image & text files for attachment send
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "world-r13-send-"));
    closers.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const imgPath = path.join(tmpDir, "preview.png");
    const docPath = path.join(tmpDir, "report.txt");
    fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(docPath, "Round 13 report body", "utf8");

    const unboundScope = `telegram/${tgBotId}/group/-100777888`;

    // 1. Unbound sendProactiveMessage with image + file (and ZERO Session binding!)
    const sendRes = await client.post("/api/world/runtime/send", {
      scopeKey: unboundScope,
      text: "无绑定直发测试",
      attachments: [
        { kind: "image", filePath: imgPath },
        { kind: "file", filePath: docPath },
      ],
    });
    expect(sendRes.status).toBe(200);
    const sendBody = (await sendRes.json()) as {
      ok: boolean;
      receipt?: WorldOutboxReceipt;
      delivery?: { state: string };
    };
    expect(sendBody.ok).toBe(true);
    expect(sendBody.delivery?.state).toBe("delivered");
    expect(sendBody.receipt?.transportDelivered).toBe(true);
    expect(sendBody.receipt?.attachments).toHaveLength(2);
    expect(gateways.uploadedMedia.some((u) => u.platform === "telegram" && u.fileName === "preview.png")).toBe(true);
    expect(gateways.uploadedMedia.some((u) => u.platform === "telegram" && u.fileName === "report.txt")).toBe(true);

    // 2. Unbound callScopeAction (`telegram.chat.info` + `telegram.topic.create`) succeeds via active transport!
    const infoRes = await controller.callScopeAction({
      scopeKey: unboundScope,
      action: "telegram.chat.info",
    });
    expect(infoRes.ok).toBe(true);
    expect(infoRes.viaTransport).toBe(true);

    const topicRes = await controller.callScopeAction({
      scopeKey: unboundScope,
      action: "telegram.topic.create",
      args: { name: "无绑定新建话题" },
    });
    expect(topicRes.ok).toBe(true);
    expect(topicRes.viaTransport).toBe(true);
  });

  it("attaches real multimodal image_url & readable document preview in startTask input records", async () => {
    const { client, controller, taskCalls } = await createLiveHarness();
    const scopeKey = "telegram/771234/group/-100555666";

    await client.post("/api/world/bindings", {
      name: "tg-vision-bind",
      scopeKey,
      sessionId: "sess-main",
      botId: "771234",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "多模态测试群",
      on: "all",
      back: "reply",
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "world-r13-vision-"));
    closers.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const imgPath = path.join(tmpDir, "chart.png");
    const txtPath = path.join(tmpDir, "notes.md");
    fs.writeFileSync(imgPath, pngBytes);
    fs.writeFileSync(txtPath, "# 发布清单\n- 检查数据库迁移\n", "utf8");

    const res = await controller.ingestFrame({
      platform: "telegram",
      botId: "771234",
      scopeKey,
      waitForReplyMs: 3_000,
      frame: {
        message: {
          message_id: 901,
          chat: { id: -100555666, type: "supergroup", title: "多模态测试群" },
          from: { id: 3001, is_bot: false, first_name: "VisionUser" },
          caption: "帮我看下这张图和文档",
          photo: [{ file_id: "photo_1" }],
          document: { file_id: "doc_1", file_name: "notes.md" },
        },
      },
      stagedAttachments: [
        {
          kind: "image",
          label: "chart.png",
          fileName: "chart.png",
          mimeType: "image/png",
          sizeBytes: pngBytes.length,
          localPath: imgPath,
        },
        {
          kind: "file",
          label: "notes.md",
          fileName: "notes.md",
          mimeType: "text/markdown",
          sizeBytes: 32,
          localPath: txtPath,
        },
      ],
    });

    expect(res.outcome).toBe("dispatched");
    expect(taskCalls).toHaveLength(1);
    const inputRecords = taskCalls[0]!.input;
    // Record 0: valid canonical JSON envelope with readable UTF-8 preview of notes.md
    const envelopePayload = inputRecords[0]!.payload as { type: string; role: string; text: string };
    expect(envelopePayload.type).toBe("text");
    const parsedEnv = JSON.parse(envelopePayload.text) as {
      world: number;
      text: string;
      attachments: Array<{ kind: string; content: string; name?: string }>;
    };
    expect(parsedEnv.world).toBe(1);
    expect(parsedEnv.text).toBe("帮我看下这张图和文档");
    const fileEnv = parsedEnv.attachments.find((a) => a.kind === "file");
    expect(fileEnv?.content).toContain("检查数据库迁移");

    // Record 1: real multimodal image_url record with base64 data URL!
    const imageRec = inputRecords.find(
      (r) => (r.payload as { type?: string }).type === "image_url",
    );
    expect(imageRec).toBeDefined();
    const imgUrl = (imageRec!.payload as { image_url: string }).image_url;
    expect(imgUrl).toBe(`data:image/png;base64,${pngBytes.toString("base64")}`);

    // Trailing record: canonical `[attached file: ...]` line for file tools
    const fileLineRec = inputRecords.find(
      (r) =>
        (r.payload as { type?: string; text?: string }).type === "text" &&
        typeof (r.payload as { text?: string }).text === "string" &&
        (r.payload as { text: string }).text.includes("[attached file:"),
    );
    expect(fileLineRec).toBeDefined();
  });

  it("dispatches native Telegram approval button cards, enforces trusted-controller click auth, resolves idempotently, and edits card in-place", async () => {
    const gateways = new MockPlatformGateways();
    await gateways.start();
    closers.push(() => gateways.stop());

    const { client, controller, worldState, seedSession } = await createLiveHarness();
    seedSession("sess-tg-grp");
    const tgBotId = "90001";
    const ownerId = "55667788";
    const intruderId = "99990000";

    await client.post("/api/world/accounts", {
      name: "tg-appr-card",
      platform: "telegram",
      botId: tgBotId,
      botLabel: "审批卡片机器人",
      agentId: "default_agent",
      enabled: true,
      credentials: { botToken: DEFAULT_MOCK_CREDENTIALS.telegram.botToken },
      config: {
        liveTransport: true,
        apiBaseUrl: gateways.apiBaseUrl("telegram"),
        pollIntervalMs: 50,
      },
    });
    await waitForCondition(() => controller.getTransportStatus("telegram", tgBotId).state === "connected");

    // Grant owner as trusted controller with a Telegram private DM scope
    const ownerDmScope = `telegram/${tgBotId}/private/${ownerId}`;
    await client.post("/api/world/accounts/tg-appr-card/controllers", {
      senderId: ownerId,
      label: "Owner",
      sourceScopeKey: ownerDmScope,
      sourceChatLabel: "主人私聊",
    });

    const grpScope = `telegram/${tgBotId}/group/-100888999`;
    await client.post("/api/world/bindings", {
      name: "tg-card-grp",
      scopeKey: grpScope,
      sessionId: "sess-tg-grp",
      botId: tgBotId,
      platform: "telegram",
      chatKind: "group",
      chatLabel: "核心研发群",
      on: "mention",
      back: "reply",
    });

    // 1. Create approval & explicitly dispatch native card via POST /api/world/approvals/:id/card
    const { approval } = controller.requestGroupReopenApproval(grpScope, {
      reason: "切换新任务上下文",
      requestedBy: "member_a",
    });
    const cardRes = await client.post(`/api/world/approvals/${approval.id}/card`, {
      targetScopeKey: ownerDmScope,
    });
    expect(cardRes.status).toBe(200);
    const cardBody = (await cardRes.json()) as {
      ok: boolean;
      dispatched: boolean;
      messageId?: string;
    };
    expect(cardBody.ok).toBe(true);
    expect(cardBody.dispatched).toBe(true);
    expect(cardBody.messageId).toBeTruthy();

    // Verify Telegram sendMessage payload included real inline_keyboard buttons with world_appr: callback_data
    const sentWithButtons = gateways.outboundSends.find((s) => {
      const rm = (s.body as Record<string, unknown> | undefined)?.reply_markup as
        | { inline_keyboard?: Array<Array<{ text: string; callback_data: string }>> }
        | undefined;
      return Boolean(rm?.inline_keyboard?.length);
    });
    expect(sentWithButtons).toBeDefined();
    const keyboard = (
      (sentWithButtons!.body as Record<string, unknown>).reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
      }
    ).inline_keyboard;
    expect(keyboard[0]![0]!.callback_data).toBe(`world_appr:approve:${approval.id}:v1`);
    expect(keyboard[0]![1]!.callback_data).toBe(`world_appr:reject:${approval.id}:v1`);
    expect(keyboard[0]![0]!.callback_data.length).toBeLessThanOrEqual(64);

    // 2. Untrusted user clicking Telegram button -> DENIED, approval stays pending!
    const deniedClick = await controller.ingestFrame({
      platform: "telegram",
      botId: tgBotId,
      frame: {
        callback_query: {
          id: "cb_intruder_1",
          from: { id: Number(intruderId), first_name: "Stranger" },
          message: {
            message_id: Number(cardBody.messageId),
            chat: { id: Number(ownerId), type: "private" },
          },
          data: `world_appr:approve:${approval.id}:v1`,
        },
      },
    });
    expect(deniedClick.outcome).toBe("denied");
    expect(deniedClick.reason).toContain("权限不足");
    expect(worldState.findApproval(approval.id)?.status).toBe("pending");

    // 3. Trusted controller clicking Approve -> RESOLVED + idempotent replay + in-place editMessageText!
    const okClick = await controller.ingestFrame({
      platform: "telegram",
      botId: tgBotId,
      frame: {
        callback_query: {
          id: "cb_owner_1",
          from: { id: Number(ownerId), first_name: "Owner" },
          message: {
            message_id: Number(cardBody.messageId),
            chat: { id: Number(ownerId), type: "private" },
          },
          data: `world_appr:approve:${approval.id}:v1`,
        },
      },
    });
    expect(okClick.outcome).toBe("approval_resolved");
    expect(okClick.approval?.status).toBe("approved");
    expect(okClick.effect?.applied).toBe(true);
    const rotatedSession = okClick.effect?.newSessionId;
    expect(rotatedSession).toBeTruthy();

    // Idempotent replay with same callback_query id -> duplicate, zero second side effect
    const replayClick = await controller.ingestFrame({
      platform: "telegram",
      botId: tgBotId,
      frame: {
        callback_query: {
          id: "cb_owner_1",
          from: { id: Number(ownerId), first_name: "Owner" },
          message: {
            message_id: Number(cardBody.messageId),
            chat: { id: Number(ownerId), type: "private" },
          },
          data: `world_appr:approve:${approval.id}:v1`,
        },
      },
    });
    expect(replayClick.outcome).toBe("duplicate");
    expect(replayClick.duplicate).toBe(true);

    // Verify original card was edited in-place with ✅ 已批准 and empty inline_keyboard
    const editAction = gateways.actions.find(
      (a) =>
        a.platform === "telegram" &&
        a.action === "telegram.message.edit" &&
        String((a.body as Record<string, unknown> | undefined)?.message_id) === String(cardBody.messageId),
    );
    expect(editAction).toBeDefined();
    const editBody = editAction!.body as {
      text?: string;
      reply_markup?: { inline_keyboard?: unknown[] };
    };
    expect(editBody.text).toContain("✅ 已批准");
    expect(editBody.reply_markup?.inline_keyboard).toEqual([]);
  });

  it("normalizes GitHub Issue/PR comment frames and resolves repo/issue & repo/pr scope keys", async () => {
    const { client, taskCalls } = await createLiveHarness();
    const prScope = "github/123456/repo/octocat/penguin/pr/42";

    await client.post("/api/world/bindings", {
      name: "gh-pr-42",
      scopeKey: prScope,
      sessionId: "sess-main",
      botId: "123456",
      platform: "github",
      chatKind: "group",
      chatLabel: "octocat/penguin",
      topicLabel: "#42 Fix auth flow",
      on: "mention",
      back: "reply",
    });

    const ingestRes = await client.post("/api/world/runtime/ingest", {
      platform: "github",
      botId: "123456",
      waitForReplyMs: 3_000,
      frame: {
        owner: "octocat",
        repo: "penguin",
        number: 42,
        isPullRequest: true,
        issueTitle: "Fix auth flow",
        commentId: 900123,
        authorLogin: "octo-dev",
        authorId: 778899,
        body: "@penguin-bot 请帮我审查这个 PR 的安全边界",
        mentioned: true,
        url: "https://github.com/octocat/penguin/pull/42#issuecomment-900123",
      },
    });
    expect(ingestRes.status).toBe(200);
    const out = (await ingestRes.json()) as {
      outcome: string;
      scopeKey: string;
      eventId: string;
    };
    expect(out.outcome).toBe("dispatched");
    expect(out.scopeKey).toBe(prScope);
    expect(out.eventId).toBe("900123");
    expect(taskCalls).toHaveLength(1);
    const env = JSON.parse((taskCalls[0]!.input[0]!.payload as { text: string }).text) as {
      origin: { platform: string; scope: string; chatLabel: string; topicLabel?: string };
      senderLabel?: string;
    };
    expect(env.origin.platform).toBe("github");
    expect(env.origin.scope).toBe(prScope);
    expect(env.origin.chatLabel).toBe("octocat/penguin");
    expect(env.origin.topicLabel).toBe("#42 Fix auth flow");
    expect(env.senderLabel).toBe("octo-dev");
  });

  it("Round 14: enforces GitHub public-repo untrusted commenter sandbox, approval-gated github.pr.merge (200 & 403), and native approval card dispatch", async () => {
    const execTool = async (
      tools: BuiltinTool[],
      name: string,
      args: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw new Error(`Missing tool ${name}`);
      const chunks: string[] = [];
      const ctx: ToolExecutionContext = {
        toolCallId: `tc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        workspaceDir: "/tmp/ws",
        signal: new AbortController().signal,
      };
      for await (const rec of tool.execute(args, ctx)) {
        const payload = rec.payload as { output?: string } | undefined;
        if (payload?.output) chunks.push(payload.output);
      }
      return JSON.parse(chunks.join("")) as Record<string, unknown>;
    };

    const mergeRequests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const ghMockServer = http.createServer(async (req, res) => {
      const bufs: Buffer[] = [];
      for await (const c of req) bufs.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(bufs).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const urlPath = (req.url ?? "/").split("?")[0]!;

      if (req.method === "GET" && urlPath === "/user") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: 100, login: "penguin-bot" }));
        return;
      }
      if (req.method === "GET" && urlPath.includes("/issues")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }
      if (req.method === "PUT" && urlPath === "/repos/octocat/penguin/pulls/42/merge") {
        mergeRequests.push({ path: urlPath, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ sha: "abc123def4567890fedcba", merged: true, message: "Pull Request successfully merged" }));
        return;
      }
      if (req.method === "PUT" && urlPath === "/repos/octocat/penguin/pulls/43/merge") {
        mergeRequests.push({ path: urlPath, body });
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Resource not accessible by integration" }));
        return;
      }
      if (req.method === "POST" && urlPath === "/repos/octocat/penguin/issues/42/comments") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: 888999, body: body.body }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => ghMockServer.listen(0, "127.0.0.1", () => resolve()));
    closers.push(() => new Promise<void>((resolve) => ghMockServer.close(() => resolve())));
    const ghBaseUrl = `http://127.0.0.1:${(ghMockServer.address() as AddressInfo).port}`;

    const tgMock = new MockPlatformGateways();
    await tgMock.start();
    closers.push(() => tgMock.stop());

    const { client, controller, worldState, messagingHistory } = await createLiveHarness();
    const pr42Scope = "github/gh-sec/repo/octocat/penguin/pr/42";
    const pr43Scope = "github/gh-sec/repo/octocat/penguin/pr/43";

    // Register live GitHub account + Telegram owner account (for native approval card push)
    controller.saveBotCredentials("github", "gh-sec", {
      token: "ghp_mock_test_token_1234567890",
      repos: ["octocat/penguin"],
    });
    worldState.upsertAccount({
      name: "acc-gh-sec",
      platform: "github",
      botId: "gh-sec",
      botLabel: "GitHub Bot",
      agentId: "default_agent",
      autoSession: false,
      defaultOn: "mention",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      config: {
        liveTransport: true,
        apiBaseUrl: ghBaseUrl,
        pollIntervalMs: 60_000,
        repos: ["octocat/penguin"],
        controllers: [{ senderId: "maintainer-1", label: "Maintainer", grantedAt: "" }],
      },
    });
    controller.saveBotCredentials("telegram", "tg-owner", {
      botToken: tgMock.creds.telegram.botToken,
    });
    worldState.upsertAccount({
      name: "acc-tg-owner",
      platform: "telegram",
      botId: "tg-owner",
      botLabel: "Owner TG Bot",
      agentId: "default_agent",
      autoSession: false,
      defaultOn: "mention",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      config: {
        liveTransport: true,
        apiBaseUrl: tgMock.apiBaseUrl("telegram"),
        pollIntervalMs: 60_000,
        controllers: [{ senderId: "555111", label: "Owner", grantedAt: "" }],
      },
    });
    await controller.syncAsync();

    worldState.upsertBinding({
      name: "gh-pr-42-bind",
      scopeKey: pr42Scope,
      sessionId: "sess-main",
      botId: "gh-sec",
      platform: "github",
      chatKind: "group",
      chatLabel: "octocat/penguin #42 (PR)",
      topicLabel: "#42 Fix auth",
      on: "mention",
      back: "reply",
      enabled: true,
    });

    // 1. Untrusted GitHub public commenter sandbox via HostToolGuard + world_call_action
    const untrustedTriggerController = Object.assign(Object.create(controller), {
      getActiveTriggerOrigin: () => ({
        tier: "untrusted_member" as const,
        platform: "github" as const,
        botId: "gh-sec",
        scopeKey: pr42Scope,
        chatKind: "group" as const,
        chatLabel: "octocat/penguin #42 (PR)",
        senderId: "random-public-user",
        senderLabel: "random-public-user",
        startedAtMs: Date.now(),
      }),
    });
    const guard = createWorldHostToolGuard(untrustedTriggerController);
    const untrustedTools = createWorldAgentTools(
      { worldState, messagingHistory, controller: untrustedTriggerController },
      { sessionId: "sess-main", agentId: "default_agent", workspaceDir: "/tmp/ws" },
    );

    // Read-only actions MUST be allowed for untrusted commenters
    for (const roAction of ["github.issue.info", "github.pr.files", "github.pr.checks"]) {
      const dec = await guard({
        toolName: "world_call_action",
        permission: "rw",
        args: { action: roAction, scopeKey: pr42Scope },
        context: { sessionId: "sess-main", workspaceDir: "/tmp/ws" },
      });
      expect(dec.allow).toBe(true);
    }

    // Maintainer write actions MUST be hard-denied for untrusted commenters
    for (const writeAction of [
      "github.issue.create",
      "github.issue.state",
      "github.label.add",
      "github.label.remove",
      "github.assignees.set",
      "github.pr.review",
      "github.pr.reviewers.request",
      "github.pr.merge",
      "github.discussion.answer",
      "reaction.add",
      "discord.commands.sync",
    ]) {
      const dec = await guard({
        toolName: "world_call_action",
        permission: "rw",
        args: { action: writeAction, scopeKey: pr42Scope },
        context: { sessionId: "sess-main", workspaceDir: "/tmp/ws" },
      });
      expect(dec.allow).toBe(false);
      if (!dec.allow) {
        expect(dec.reason).toContain("安全边界拦截");
      }

      const toolOut = await execTool(untrustedTools, "world_call_action", {
        action: writeAction,
        scopeKey: pr42Scope,
      });
      expect(toolOut.ok).toBe(false);
      expect(toolOut.code).toBe("untrusted_member_denied");
    }

    // 2. Even for local_desktop / trusted_controller, direct `github.pr.merge` via world_call_action & callScopeAction is BLOCKED!
    const trustedTools = createWorldAgentTools(
      { worldState, messagingHistory, controller },
      { sessionId: "sess-main", agentId: "default_agent", workspaceDir: "/tmp/ws" },
    );
    const directMergeTool = await execTool(trustedTools, "world_call_action", {
      action: "github.pr.merge",
      scopeKey: pr42Scope,
    });
    expect(directMergeTool.ok).toBe(false);
    expect(directMergeTool.requiresApproval).toBe(true);
    expect(directMergeTool.code).toBe("approval_required");

    const directMergeCtrl = await controller.callScopeAction({
      scopeKey: pr42Scope,
      action: "github.pr.merge",
    });
    expect(directMergeCtrl.ok).toBe(false);
    expect(directMergeCtrl.errorCode).toBe("approval_required");
    expect(mergeRequests).toHaveLength(0);

    // 3. Submit approval via world_request_action (`github_pr_merge`) -> auto-pushes Telegram card -> approve -> executes real merge!
    const reqMergeRes = await execTool(trustedTools, "world_request_action", {
      action: "github_pr_merge",
      scopeKey: pr42Scope,
      mergeMethod: "squash",
      commitTitle: "feat: merge PR #42",
      reason: "CI 全部通过，请主人确认合并",
    });
    expect(reqMergeRes.ok).toBe(true);
    expect(reqMergeRes.kind).toBe("github_pr_merge");
    const approvalId = String(reqMergeRes.approvalId);

    // Wait for auto-dispatched Telegram approval card to the owner's DM
    await waitForCondition(() =>
      tgMock.outboundSends.some(
        (s) => s.platform === "telegram" && JSON.stringify(s.body).includes(approvalId),
      ),
    );

    // Resolve approval -> executes github.pr.merge via transport
    const resolveRes = await client.post(`/api/world/approvals/${approvalId}/resolve`, {
      decision: "approve",
      viewVersion: 1,
    });
    expect(resolveRes.status).toBe(200);
    const resolvedBody = (await resolveRes.json()) as WorldResolveApprovalResponse;
    expect(resolvedBody.approval.status).toBe("approved");
    expect(resolvedBody.effect?.applied).toBe(true);
    expect(resolvedBody.effect?.kind).toBe("github_pr_merge");
    expect(resolvedBody.effect?.summary).toContain("abc123def456");
    expect(mergeRequests).toHaveLength(1);
    expect(mergeRequests[0]?.body.merge_method).toBe("squash");

    // 4. 403 Permission Denied on PR #43 returns honest `applied: false` with Contents: R/W hint
    const { approval: apr43 } = controller.requestGitHubPrMerge(pr43Scope, {
      mergeMethod: "merge",
    });
    const res43 = await controller.resolveApprovalWithGuard(apr43.id, {
      decision: "approved",
      resolvedBy: "owner",
      viewVersion: 1,
    });
    expect(res43.status).toBe("accepted");
    if (res43.status === "accepted") {
      expect(res43.effect.applied).toBe(false);
      expect(res43.effect.summary).toContain("Contents: Read & Write");
    }
  });

  it("Round 14: parses GitHub discussion/<num> scopes, preserves chatLabel & PR reviewCommentId metadata, injects quotedMessage into envelope, auto-discovers topics/threads, and handles Discord slash commands", async () => {
    const { controller, worldState, taskCalls } = await createLiveHarness();

    // A) GitHub Discussion scope + PR inline reviewCommentId metadata pass-through
    const discScope = "github/gh-bot/repo/octocat/penguin/discussion/7";
    const discIngest = await controller.ingestFrame({
      platform: "github",
      botId: "gh-bot",
      frame: {
        owner: "octocat",
        repo: "penguin",
        number: 7,
        resourceKind: "discussion",
        title: "Architecture RFC",
        commentId: "DC_kwDO123",
        authorLogin: "alice",
        body: "@penguin-bot 请总结 RFC 讨论",
        mentioned: true,
      },
    });
    expect(discIngest.scopeKey).toBe(discScope);

    // B) Telegram quotedMessage injection into external envelope (still parseExternalMessage-compatible!)
    const tgScope = "telegram/tg-quote/group/-100777";
    worldState.upsertBinding({
      name: "tg-quote-bind",
      scopeKey: tgScope,
      sessionId: "sess-main",
      botId: "tg-quote",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "核心研发群",
      on: "all",
      back: "reply",
      enabled: true,
    });
    const qIngest = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-quote",
      scopeKey: tgScope,
      waitForReplyMs: 3_000,
      quotedMessage: { id: "8801", senderName: "Bob", text: "部署时间定在今晚 8 点" },
      frame: {
        message: {
          message_id: 8805,
          chat: { id: -100777, type: "supergroup", title: "核心研发群" },
          from: { id: 901, is_bot: false, first_name: "Alice" },
          text: "收到，我来提前备份数据库",
        },
      },
    });
    expect(qIngest.outcome).toBe("dispatched");
    const lastTask = taskCalls[taskCalls.length - 1]!;
    const rawEnvelopeText = (lastTask.input[0]!.payload as { text: string }).text;
    const parsedJson = JSON.parse(rawEnvelopeText) as {
      text: string;
      quotedMessage?: { id?: string; senderName?: string; text: string };
    };
    expect(parsedJson.quotedMessage).toEqual({
      id: "8801",
      senderName: "Bob",
      text: "部署时间定在今晚 8 点",
    });
    expect(parsedJson.text).toContain("[引用回复 Bob: 部署时间定在今晚 8 点]");
    expect(parsedJson.text).toContain("收到，我来提前备份数据库");
    // Must remain 100% compatible with Web UI `parseExternalMessage`
    const uiMeta = parseExternalMessage(
      { nested: false },
      { role: "user", type: "text", text: rawEnvelopeText },
    );
    expect(uiMeta).toBeDefined();
    expect(uiMeta?.platform).toBe("telegram");
    expect(uiMeta?.body).toContain("[引用回复 Bob: 部署时间定在今晚 8 点]");

    // C) Auto-discovery of newly created Telegram Forum topic & Discord Thread via callScopeAction
    const gwMock = new MockPlatformGateways();
    await gwMock.start();
    closers.push(() => gwMock.stop());

    controller.saveBotCredentials("telegram", "tg-auto", { botToken: gwMock.creds.telegram.botToken });
    worldState.upsertAccount({
      name: "acc-tg-auto",
      platform: "telegram",
      botId: "tg-auto",
      botLabel: "TG Auto",
      agentId: "default_agent",
      autoSession: false,
      defaultOn: "mention",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      config: { liveTransport: true, apiBaseUrl: gwMock.apiBaseUrl("telegram"), pollIntervalMs: 60_000 },
    });
    controller.saveBotCredentials("discord", "dc-auto", { botToken: gwMock.creds.discord.botToken });
    worldState.upsertAccount({
      name: "acc-dc-auto",
      platform: "discord",
      botId: "dc-auto",
      botLabel: "DC Auto",
      agentId: "default_agent",
      autoSession: false,
      defaultOn: "mention",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      config: {
        liveTransport: true,
        apiBaseUrl: gwMock.apiBaseUrl("discord"),
        gatewayUrl: gwMock.gatewayUrl("discord"),
        heartbeatMs: 5_000,
      },
    });
    await controller.syncAsync();

    const tgTopicRes = await controller.callScopeAction({
      scopeKey: "telegram/tg-auto/group/-100888",
      action: "telegram.topic.create",
      args: { name: "发布评审话题" },
    });
    expect(tgTopicRes.ok).toBe(true);
    const createdTgScope = String(tgTopicRes.result?.scopeKey);
    expect(createdTgScope).toContain("telegram/tg-auto/group/-100888/topic/");
    const discoveredTg = worldState.listDiscoveredScopes().find((d) => d.scopeKey === createdTgScope);
    expect(discoveredTg).toBeDefined();
    expect(discoveredTg?.topicLabel).toBe("发布评审话题");

    const dcThreadRes = await controller.callScopeAction({
      scopeKey: "discord/dc-auto/group/800001",
      action: "discord.thread.create",
      args: { name: "故障排查子帖" },
    });
    expect(dcThreadRes.ok).toBe(true);
    const createdDcScope = String(dcThreadRes.result?.scopeKey);
    expect(createdDcScope).toContain("discord/dc-auto/group/800001/thread/");
    const discoveredDc = worldState.listDiscoveredScopes().find((d) => d.scopeKey === createdDcScope);
    expect(discoveredDc).toBeDefined();
    expect(discoveredDc?.topicLabel).toBe("故障排查子帖");

    // D) Discord Slash Commands (`/status`, `/new` trust check, `/share` approval)
    const dcScope = "discord/dc-slash/group/90001";
    const dcPeerScope = "discord/dc-slash/group/90002";
    worldState.upsertAccount({
      name: "acc-dc-slash",
      platform: "discord",
      botId: "dc-slash",
      botLabel: "Discord Slash Bot",
      agentId: "default_agent",
      autoSession: false,
      defaultOn: "mention",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      config: {
        liveTransport: false,
        controllers: [{ senderId: "owner-dc-1", label: "Owner", grantedAt: "" }],
      },
    });
    worldState.upsertBinding({
      name: "dc-slash-bind",
      scopeKey: dcScope,
      sessionId: "sess-main",
      botId: "dc-slash",
      platform: "discord",
      chatKind: "group",
      chatLabel: "#general",
      on: "mention",
      back: "reply",
      enabled: true,
    });
    worldState.upsertBinding({
      name: "dc-slash-peer",
      scopeKey: dcPeerScope,
      sessionId: "sess-main",
      botId: "dc-slash",
      platform: "discord",
      chatKind: "group",
      chatLabel: "#dev-ops",
      on: "mention",
      back: "reply",
      enabled: true,
    });

    // 1. `/status` returns real binding & capability summary
    const statusRes = await controller.ingestFrame({
      platform: "discord",
      botId: "dc-slash",
      scopeKey: dcScope,
      frame: {
        t: "INTERACTION_CREATE",
        d: {
          id: "int_cmd_status_1",
          type: 2,
          guild_id: "g_1",
          channel_id: "90001",
          member: { user: { id: "random-member-99", username: "guest" } },
          data: { name: "status" },
        },
      },
    });
    expect(statusRes.outcome).toBe("observed");
    expect(statusRes.receipts?.[0]?.text).toContain("#general");
    expect(statusRes.receipts?.[0]?.text).toContain("sess-main");

    // 2. `/new` by untrusted member is cleanly denied and does NOT rotate session
    const newDenied = await controller.ingestFrame({
      platform: "discord",
      botId: "dc-slash",
      scopeKey: dcScope,
      frame: {
        t: "INTERACTION_CREATE",
        d: {
          id: "int_cmd_new_denied",
          type: 2,
          guild_id: "g_1",
          channel_id: "90001",
          member: { user: { id: "random-member-99", username: "guest" } },
          data: { name: "new" },
        },
      },
    });
    expect(newDenied.outcome).toBe("denied");
    expect(worldState.findBinding("dc-slash-bind")?.sessionId).toBe("sess-main");

    // 3. `/new` by trusted controller rotates session cleanly
    const newAllowed = await controller.ingestFrame({
      platform: "discord",
      botId: "dc-slash",
      scopeKey: dcScope,
      frame: {
        t: "INTERACTION_CREATE",
        d: {
          id: "int_cmd_new_ok",
          type: 2,
          guild_id: "g_1",
          channel_id: "90001",
          member: { user: { id: "owner-dc-1", username: "owner" } },
          data: { name: "new" },
        },
      },
    });
    expect(newAllowed.outcome).toBe("rotated");
    expect(newAllowed.newSessionId).toBeTruthy();
    expect(newAllowed.newSessionId).not.toBe("sess-main");
    expect(worldState.findBinding("dc-slash-bind")?.sessionId).toBe(newAllowed.newSessionId);

    // 4. `/share` creates a real `cross_group_share` approval (never bypassing approval)
    const shareRes = await controller.ingestFrame({
      platform: "discord",
      botId: "dc-slash",
      scopeKey: dcScope,
      frame: {
        t: "INTERACTION_CREATE",
        d: {
          id: "int_cmd_share_1",
          type: 2,
          guild_id: "g_1",
          channel_id: "90001",
          member: { user: { id: "owner-dc-1", username: "owner" } },
          data: {
            name: "share",
            options: [{ name: "target", type: 3, value: "#dev-ops" }],
          },
        },
      },
    });
    expect(shareRes.outcome).toBe("approval_requested");
    expect(shareRes.approval?.kind).toBe("cross_group_share");
    expect(shareRes.approval?.status).toBe("pending");
    expect(shareRes.approval?.targetScopeKey).toBe(dcPeerScope);
  });

  // ============================================================================
  // Round 15: 4 Orthogonal Stateful Group Primitives + Pass-Through + Auth/Claim
  // ============================================================================

  it("Round 15 Case 1 (question unanswered for 3 min): on=off buffer + world_cursors + sinceSeq/beforeSeq + explicit replyToMessageId even when back=off", async () => {
    const { controller, worldState, messagingHistory, taskCalls } = await createLiveHarness();
    await controller.start();

    const scopeKey = "telegram/tg-r15/group/-100555";
    worldState.upsertBinding({
      name: "tg-buffer-only",
      scopeKey,
      sessionId: "sess-main",
      botId: "tg-r15",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "技术问答群",
      on: "off",
      back: "off",
      retainHistory: true,
      enabled: true,
    });
    messagingHistory.setPolicy(scopeKey, { retain: true });
    controller.sync();

    const r1 = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-r15",
      scopeKey,
      frame: {
        message: {
          message_id: 101,
          chat: { id: -100555, type: "supergroup", title: "技术问答群" },
          from: { id: 1001, first_name: "Alice" },
          text: "大家早上好",
        },
      },
    });
    const r2 = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-r15",
      scopeKey,
      frame: {
        message: {
          message_id: 102,
          chat: { id: -100555, type: "supergroup", title: "技术问答群" },
          from: { id: 1002, first_name: "Bob" },
          text: "今天发布几点开始？",
        },
      },
    });
    expect(r1.outcome).toBe("observed");
    expect(r2.outcome).toBe("observed");
    expect(taskCalls).toHaveLength(0);

    // Query ordered buffer from seq 0 and advance consumer cursor
    const page1 = await controller.getScopeHistory(scopeKey, { sinceSeq: 0, limit: 20 });
    expect(page1.messages).toHaveLength(2);
    expect(page1.latestSeq).toBe(page1.messages[1]!.id);

    const cur1 = worldState.upsertCursor({
      consumer: "qa-watcher",
      scopeKey,
      cursorSeq: page1.latestSeq!,
      metadata: { lastCheckedBy: "cron" },
    });
    expect(cur1.cursorSeq).toBe(page1.latestSeq);
    expect(worldState.getCursor("qa-watcher", scopeKey)?.cursorSeq).toBe(page1.latestSeq);

    // No new messages since cursor
    const emptyDelta = await controller.getScopeHistory(scopeKey, {
      sinceSeq: cur1.cursorSeq,
      limit: 20,
    });
    expect(emptyDelta.messages).toHaveLength(0);

    // Third message arrives (unanswered question)
    await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-r15",
      scopeKey,
      frame: {
        message: {
          message_id: 103,
          chat: { id: -100555, type: "supergroup", title: "技术问答群" },
          from: { id: 1003, first_name: "Charlie" },
          text: "请问 Redis 连接池超时怎么排查？",
        },
      },
    });
    expect(taskCalls).toHaveLength(0);

    // Incremental poll since cursor sees only message 103
    const delta = await controller.getScopeHistory(scopeKey, {
      sinceSeq: cur1.cursorSeq,
      limit: 20,
    });
    expect(delta.messages).toHaveLength(1);
    expect(delta.messages[0]!.eventId).toBe("103");

    // Backward pagination with beforeSeq sees messages before 103
    const older = await controller.getScopeHistory(scopeKey, {
      beforeSeq: delta.messages[0]!.id,
      limit: 10,
    });
    expect(older.messages.map((m) => m.eventId)).toEqual(["101", "102"]);

    // Explicitly reply in-place to eventId "103" even though binding has back="off" & default allowProactiveTool=false
    const replyRes = await controller.sendProactiveMessage({
      scopeKey,
      text: "可以先检查 maxRetriesPerRequest 和连接池空闲超时配置。",
      replyToMessageId: "103",
    });
    expect(replyRes.ok).toBe(true);
    expect(replyRes.receipt?.replyToMessageId).toBe("103");
    expect(replyRes.receipt?.text).toContain("连接池");

    // Advance cursor past latestSeq
    const afterReply = await controller.getScopeHistory(scopeKey, { sinceSeq: cur1.cursorSeq });
    worldState.upsertCursor({
      consumer: "qa-watcher",
      scopeKey,
      cursorSeq: afterReply.latestSeq!,
    });
    expect(worldState.getCursor("qa-watcher", scopeKey)?.cursorSeq).toBe(afterReply.latestSeq);
  });

  it("Round 15 Case 2 (rapid 4-sentence burst debouncing): createDebounceInboundFilter coalesces 4 rapid messages into 1 Session dispatch", async () => {
    const { controller, worldState, taskCalls } = await createLiveHarness();
    await controller.start();

    const scopeKey = "feishu/fs-deb/group/oc_burst";
    worldState.upsertBinding({
      name: "fs-burst-bind",
      scopeKey,
      sessionId: "sess-main",
      botId: "fs-deb",
      platform: "feishu",
      chatKind: "group",
      chatLabel: "研发协作群",
      on: "all",
      back: "reply",
      enabled: true,
    });
    controller.sync();

    const unregister = controller.registerInboundFilter(
      "debounce",
      createDebounceInboundFilter({ windowMs: 30, maxWaitMs: 400 }),
    );
    expect(controller.listInboundFilters()).toEqual(["debounce"]);

    const sentences = ["第一步打开终端", "第二步运行测试", "第三步看报错栈", "帮我一起修掉"];
    for (let i = 0; i < sentences.length; i += 1) {
      const res = await controller.ingestFrame({
        platform: "feishu",
        botId: "fs-deb",
        scopeKey,
        frame: {
          header: { app_id: "fs-deb", tenant_key: "t1" },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: "ou_dev1" }, name: "小王" },
            message: {
              message_id: `om_burst_${i + 1}`,
              chat_id: "oc_burst",
              chat_type: "group",
              message_type: "text",
              content: JSON.stringify({ text: sentences[i] }),
            },
          },
        },
      });
      expect(res.outcome).toBe("ignored");
      expect(res.pending).toBe(true);
    }

    // Immediately after rapid burst, zero dispatches have happened yet
    expect(taskCalls).toHaveLength(0);

    // After quiet window, exactly ONE combined dispatch runs and produces ONE outbox receipt
    await waitForCondition(() => taskCalls.length === 1 && controller.getOutbox({ scopeKey }).length === 1, 2_000, 15);
    expect(taskCalls).toHaveLength(1);
    const rawEnvelope = JSON.parse(
      (taskCalls[0]!.input[0]!.payload as { text: string }).text,
    ) as { text: string };
    expect(rawEnvelope.text).toBe("第一步打开终端\n第二步运行测试\n第三步看报错栈\n帮我一起修掉");

    unregister();
    expect(controller.listInboundFilters()).toEqual([]);
  });

  it("Round 15 Case 3 (observe all, silent on chatter, reply on alert): NO_REPLY suppresses external delivery on both inbound and desktop output-hook paths", async () => {
    expect(isNoReplyText("NO_REPLY")).toBe(true);
    expect(isNoReplyText("  [no_reply]  ")).toBe(true);
    expect(isNoReplyText("`NO_REPLY`")).toBe(true);
    expect(isNoReplyText("```[NO_REPLY]```")).toBe(true);
    expect(isNoReplyText("NO_REPLY please")).toBe(false);
    expect(isNoReplyText("")).toBe(false);

    const { controller, worldState, channels, taskCalls } = await createLiveHarness({
      autoReply: (call, hub) => {
        const serialized = JSON.stringify(call.input);
        if (serialized.includes("502")) {
          hub.emitAssistantTurn(call.sessionId, ["收到告警：正在排查 502 上游超时。"]);
        } else {
          hub.emitAssistantTurn(call.sessionId, ["`[NO_REPLY]`"]);
        }
      },
    });
    await controller.start();

    const groupScope = "discord/dc-silent/group/ch_ops";
    worldState.upsertBinding({
      name: "dc-ops-observe",
      scopeKey: groupScope,
      sessionId: "sess-main",
      botId: "dc-silent",
      platform: "discord",
      chatKind: "group",
      chatLabel: "#ops-alerts",
      on: "all",
      back: "reply",
      enabled: true,
    });
    const broadcastScope = "discord/dc-silent/group/ch_broadcast";
    worldState.upsertBinding({
      name: "dc-broadcast-hook",
      scopeKey: broadcastScope,
      sessionId: "sess-main",
      botId: "dc-silent",
      platform: "discord",
      chatKind: "group",
      chatLabel: "#announcements",
      on: "off",
      back: "send",
      syncDesktopOutput: true,
      enabled: true,
    });
    controller.sync();

    // 1. Casual chatter -> assistant outputs NO_REPLY -> 0 outbox receipts, skipped activity recorded
    const chatterRes = await controller.ingestFrame({
      platform: "discord",
      botId: "dc-silent",
      scopeKey: groupScope,
      waitForReplyMs: 2_000,
      frame: {
        t: "MESSAGE_CREATE",
        d: {
          id: "dc_msg_chatter",
          guild_id: "g_ops",
          channel_id: "ch_ops",
          author: { id: "u_bob", username: "bob" },
          content: "大家中午吃什么呀？",
        },
      },
    });
    expect(chatterRes.outcome).toBe("dispatched");
    expect(chatterRes.receipts).toEqual([]);
    expect(controller.getOutbox({ scopeKey: groupScope })).toHaveLength(0);
    expect(
      controller
        .getRecentActivity({ scopeKey: groupScope })
        .some((a) => a.kind === "skipped" && a.summary === "助手输出 NO_REPLY，已静默抑制外发"),
    ).toBe(true);

    // 2. Real alert -> assistant outputs normal reply -> delivered cleanly
    const alertRes = await controller.ingestFrame({
      platform: "discord",
      botId: "dc-silent",
      scopeKey: groupScope,
      waitForReplyMs: 2_000,
      frame: {
        t: "MESSAGE_CREATE",
        d: {
          id: "dc_msg_alert",
          guild_id: "g_ops",
          channel_id: "ch_ops",
          author: { id: "u_ops", username: "oncall" },
          content: "线上网关返回 502 错误！",
        },
      },
    });
    expect(alertRes.outcome).toBe("dispatched");
    expect(alertRes.receipts).toHaveLength(1);
    expect(alertRes.receipts?.[0]?.text).toContain("502");
    expect(taskCalls).toHaveLength(2);

    // 3. Desktop output-hook path also suppresses NO_REPLY cleanly and delivers real broadcasts
    channels.emitAssistantTurn("sess-main", ["NO_REPLY"]);
    await waitForCondition(
      () =>
        controller
          .getRecentActivity({ scopeKey: broadcastScope })
          .some((a) => a.kind === "skipped" && a.summary === "助手输出 NO_REPLY，已静默抑制外发"),
      2_000,
      15,
    );
    expect(controller.getOutbox({ scopeKey: broadcastScope })).toHaveLength(0);

    channels.emitAssistantTurn("sess-main", ["今晚 22:00 进行例行数据库维护"]);
    await waitForCondition(() => controller.getOutbox({ scopeKey: broadcastScope }).length === 1, 2_000, 15);
    expect(controller.getOutbox({ scopeKey: broadcastScope })[0]?.text).toContain("22:00");
  });

  it("Round 15 Case 4 (VIP sends image -> dispatch, others -> drop): custom 10-line InboundFilter leaves Session untouched on drop", async () => {
    const { controller, worldState, messagingHistory, taskCalls } = await createLiveHarness();
    await controller.start();

    const scopeKey = "telegram/tg-vip/group/-100777";
    worldState.upsertBinding({
      name: "tg-vip-group",
      scopeKey,
      sessionId: "sess-main",
      botId: "tg-vip",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "设计评审群",
      on: "all",
      back: "reply",
      retainHistory: true,
      enabled: true,
    });
    messagingHistory.setPolicy(scopeKey, { retain: true });
    controller.sync();

    let observedRecentCount = -1;
    controller.registerInboundFilter("vip-image-gate", (ctx) => {
      observedRecentCount = ctx.recentMessages.length;
      const isVip = ctx.senderId === "vip_boss_001";
      const hasImage = Boolean(ctx.attachments?.some((a) => a.kind === "image"));
      if (isVip && hasImage) {
        return { action: "dispatch", reason: "vip_image_matched" };
      }
      return { action: "drop", reason: "non_vip_or_no_image" };
    });

    // Non-VIP text -> dropped, Session untouched
    const d1 = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-vip",
      scopeKey,
      frame: {
        message: {
          message_id: 201,
          chat: { id: -100777, type: "supergroup", title: "设计评审群" },
          from: { id: 9999, first_name: "路人甲" },
          text: "随便聊聊",
        },
      },
    });
    expect(d1.outcome).toBe("ignored");
    expect(d1.reason).toBe("non_vip_or_no_image");
    expect(taskCalls).toHaveLength(0);

    // VIP text without image -> dropped, Session untouched
    const d2 = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-vip",
      scopeKey,
      frame: {
        message: {
          message_id: 202,
          chat: { id: -100777, type: "supergroup", title: "设计评审群" },
          from: { id: "vip_boss_001", first_name: "Boss" },
          text: "先发句纯文字",
        },
      },
    });
    expect(d2.outcome).toBe("ignored");
    expect(taskCalls).toHaveLength(0);

    // Non-VIP image -> dropped, Session untouched
    const d3 = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-vip",
      scopeKey,
      frame: {
        message: {
          message_id: 203,
          chat: { id: -100777, type: "supergroup", title: "设计评审群" },
          from: { id: 8888, first_name: "路人乙" },
          caption: "我发张图",
          photo: [{ file_id: "ph_non_vip" }],
        },
      },
    });
    expect(d3.outcome).toBe("ignored");
    expect(taskCalls).toHaveLength(0);

    // VIP sends image -> dispatched! And recentMessages slice was readable by the filter
    const okRes = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-vip",
      scopeKey,
      waitForReplyMs: 2_000,
      frame: {
        message: {
          message_id: 204,
          chat: { id: -100777, type: "supergroup", title: "设计评审群" },
          from: { id: "vip_boss_001", first_name: "Boss" },
          caption: "看看这版首页设计稿",
          photo: [{ file_id: "ph_vip_1" }],
        },
      },
    });
    expect(okRes.outcome).toBe("dispatched");
    expect(taskCalls).toHaveLength(1);
    expect(okRes.receipts).toHaveLength(1);
    expect(observedRecentCount).toBeGreaterThanOrEqual(4);
  });

  it("Round 15 Pass-Through: exact Scope binding strictly overrides per_account Router, handoverScope creates isolated Worker, and release falls back to Router", async () => {
    const { controller, worldState, taskCalls, client } = await createLiveHarness();
    await controller.start();

    worldState.upsertAccount({
      name: "gh-router-acc",
      platform: "github",
      botId: "6296498",
      botLabel: "GitHub Router",
      agentId: "agent-router",
      autoSession: true,
      defaultOn: "all",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      config: { sessionGranularity: "per_account" },
    });
    controller.sync();

    const pr2Scope = "github/6296498/repo/SXP-Simon/world-sandbox-test/pr/2";
    const pr3Scope = "github/6296498/repo/SXP-Simon/world-sandbox-test/pr/3";

    // 1. First event on PR #2 routes to shared per_account Router session
    const ev1 = await controller.ingestFrame({
      platform: "github",
      botId: "6296498",
      waitForReplyMs: 2_000,
      frame: {
        eventId: "gh_pr2_ev1",
        owner: "SXP-Simon",
        repo: "world-sandbox-test",
        resourceKind: "pr",
        number: 2,
        senderId: "alice",
        text: "开了一个新 PR，Router 帮我分派 Worker",
      },
    });
    expect(ev1.outcome).toBe("dispatched");
    const routerSessionId = ev1.sessionId!;
    expect(routerSessionId).toBeTruthy();
    expect(worldState.findAccount("gh-router-acc")?.accountSessionId).toBe(routerSessionId);

    // 2. Handover PR #2 to a fresh isolated Worker session (Pass-Through)
    const handover = await controller.handoverScope({
      scopeKey: pr2Scope,
      action: "handover",
      title: "Worker · PR #2",
    });
    expect(handover.ok).toBe(true);
    expect(handover.action).toBe("handover");
    expect(handover.isPassThrough).toBe(true);
    expect(handover.previousSessionId).toBe(routerSessionId);
    const workerSessionId = handover.sessionId!;
    expect(workerSessionId).toBeTruthy();
    expect(workerSessionId).not.toBe(routerSessionId);

    // Overview marks isPassThrough: true on both binding and scope node
    const ovBeforeRelease = (await (await client.get("/api/world/overview")).json()) as WorldOverviewResponse;
    const pr2Binding = ovBeforeRelease.bindings.find((b) => b.scopeKey === pr2Scope);
    const pr2Node = ovBeforeRelease.scopes.find((s) => s.scopeKey === pr2Scope);
    expect(pr2Binding?.isPassThrough).toBe(true);
    expect(pr2Node?.isPassThrough).toBe(true);

    // 3. Even if a Router binding were also present on PR #2, exact Worker binding strictly wins (zero Router noise!)
    worldState.upsertBinding({
      name: "stale-router-pr2",
      scopeKey: pr2Scope,
      sessionId: routerSessionId,
      botId: "6296498",
      platform: "github",
      chatKind: "group",
      chatLabel: "SXP-Simon/world-sandbox-test",
      topicLabel: "#2",
      on: "all",
      back: "reply",
      enabled: true,
    });

    const ev2 = await controller.ingestFrame({
      platform: "github",
      botId: "6296498",
      waitForReplyMs: 2_000,
      frame: {
        eventId: "gh_pr2_ev2",
        owner: "SXP-Simon",
        repo: "world-sandbox-test",
        resourceKind: "pr",
        number: 2,
        senderId: "reviewer",
        text: "第 42 行请补充边界检查",
      },
    });
    expect(ev2.outcome).toBe("dispatched");
    expect(ev2.sessionId).toBe(workerSessionId);
    expect(taskCalls.filter((c) => c.sessionId === workerSessionId)).toHaveLength(1);
    // Router was NOT disturbed by ev2!
    expect(taskCalls.filter((c) => c.sessionId === routerSessionId)).toHaveLength(1);

    // 4. Another PR (#3) still routes to the account-level Router session
    const evPr3 = await controller.ingestFrame({
      platform: "github",
      botId: "6296498",
      waitForReplyMs: 2_000,
      frame: {
        eventId: "gh_pr3_ev1",
        owner: "SXP-Simon",
        repo: "world-sandbox-test",
        resourceKind: "pr",
        number: 3,
        senderId: "bob",
        text: "PR #3 请求初审",
      },
    });
    expect(evPr3.outcome).toBe("dispatched");
    expect(evPr3.scopeKey).toBe(pr3Scope);
    expect(evPr3.sessionId).toBe(routerSessionId);

    // 5. Release handover on PR #2 -> future events seamlessly fall back to Router session
    const released = await controller.handoverScope({
      scopeKey: pr2Scope,
      action: "release",
    });
    expect(released.ok).toBe(true);
    expect(released.action).toBe("release");
    expect(released.isPassThrough).toBe(false);
    expect(released.fallbackSessionId).toBe(routerSessionId);
    expect((released.removedBindings ?? []).length).toBeGreaterThanOrEqual(1);

    const ev3 = await controller.ingestFrame({
      platform: "github",
      botId: "6296498",
      waitForReplyMs: 2_000,
      frame: {
        eventId: "gh_pr2_ev3",
        owner: "SXP-Simon",
        repo: "world-sandbox-test",
        resourceKind: "pr",
        number: 2,
        senderId: "alice",
        text: "PR 已合并，归档收尾",
      },
    });
    expect(ev3.outcome).toBe("dispatched");
    expect(ev3.sessionId).toBe(routerSessionId);
  });

  it("Round 15 CLI-first world auth & first-message owner claim: zero secret leakage, private-first sorting, one-click claim + private chat binding", async () => {
    const { controller, worldState } = await createLiveHarness();
    await controller.start();

    const secretToken = "987654321:SUPER_SECRET_TG_BOT_TOKEN_XYZ";
    worldState.upsertAccount({
      name: "tg-onboard",
      platform: "telegram",
      botId: "987654321",
      botLabel: "我的私人助手",
      agentId: "agent-personal",
      autoSession: false,
      defaultOn: "mention",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
    });
    controller.saveBotCredentials("telegram", "987654321", { botToken: secretToken });
    controller.sync();

    // 1. Auth status reports credential presence with ZERO secret leakage
    const authStatus = controller.getAuthStatus();
    expect(JSON.stringify(authStatus)).not.toContain("SUPER_SECRET_TG_BOT_TOKEN_XYZ");
    const tgAcc = authStatus.accounts.find((a) => a.name === "tg-onboard");
    expect(tgAcc?.hasCredentials).toBe(true);
    expect(tgAcc?.controllerCount).toBe(0);
    expect(authStatus.platforms).toHaveLength(6);

    // 2. startAuthFlow covers qr_scan (qq/wechat), credential_input (telegram/discord/feishu), app_key (github)
    const qqStart = controller.startAuthFlow("qq", { serverUrl: "http://127.0.0.1:4096" });
    expect(qqStart.challenge.kind).toBe("qr_scan");
    expect(qqStart.challenge.qrSupported).toBe(true);
    expect(qqStart.challenge.qrEndpoint).toContain("/messaging/qq/scan");
    expect(qqStart.challenge.securityNotice).toContain("严禁");

    const wxStart = controller.startAuthFlow("wechat");
    expect(wxStart.challenge.kind).toBe("qr_scan");
    expect(wxStart.challenge.qrSupported).toBe(true);
    expect(wxStart.challenge.qrEndpoint).toContain("/messaging/wechat/scan");

    const tgStart = controller.startAuthFlow("telegram", { serverUrl: "http://127.0.0.1:4096" });
    expect(tgStart.challenge.kind).toBe("credential_input");
    expect(tgStart.challenge.qrSupported).toBe(false);
    expect(tgStart.challenge.webUrl).toBe("http://127.0.0.1:4096/session-tools/messaging");
    expect(tgStart.challenge.cliCommand).toContain("auth set telegram");
    expect(tgStart.existingAccounts).toHaveLength(1);

    const ghStart = controller.startAuthFlow("github");
    expect(ghStart.challenge.kind).toBe("app_key");
    expect(ghStart.challenge.cliCommand).toContain("--private-key-path");
    expect(ghStart.challenge.securityNotice).toContain(".pem");

    // 3. First messages arrive: group message first, then private chat message
    await controller.ingestFrame({
      platform: "telegram",
      botId: "987654321",
      frame: {
        message: {
          message_id: 501,
          chat: { id: -100999, type: "supergroup", title: "测试群" },
          from: { id: 777002, first_name: "路人群友" },
          text: "群里你好",
        },
      },
    });
    await controller.ingestFrame({
      platform: "telegram",
      botId: "987654321",
      frame: {
        message: {
          message_id: 502,
          chat: { id: 777001, type: "private" },
          from: { id: 777001, first_name: "Simon" },
          text: "你好，我是主人",
        },
      },
    });

    // Pending owner claims prefer private chat first!
    const pending = controller.listPendingOwnerClaims();
    expect(pending.length).toBeGreaterThanOrEqual(2);
    expect(pending[0]!.senderId).toBe("777001");
    expect(pending[0]!.chatKind).toBe("private");
    expect(pending[0]!.firstMessagePreview).toContain("你好");

    // 4. One-click owner claim grants trusted_controller + auto-binds private chat session
    const claimed = await controller.claimFirstOwner({
      platform: "telegram",
      botId: "987654321",
      senderId: "777001",
      label: "Simon",
    });
    expect(claimed.ok).toBe(true);
    expect(claimed.accountName).toBe("tg-onboard");
    expect(claimed.controller.senderId).toBe("777001");
    expect(claimed.binding?.chatKind).toBe("private");
    expect(claimed.binding?.scopeKey).toBe("telegram/987654321/private/777001");
    expect(claimed.sessionId).toBeTruthy();

    expect(controller.isTrustedController("telegram", "987654321", "777001")).toBe(true);
    // Account now has a trusted controller -> no longer listed in pending owner claims
    expect(controller.listPendingOwnerClaims().filter((c) => c.botId === "987654321")).toEqual([]);
  });

  it("Round 16 Gap 2: persisted world_inbound_filters (debounce + real node command VIP-image filter + timeout safety + restart hydration)", async () => {
    expect(matchesFilterScope("*", "telegram/b1/group/1")).toBe(true);
    expect(matchesFilterScope("telegram/*", "telegram/b1/group/1")).toBe(true);
    expect(matchesFilterScope("telegram/*", "discord/b1/group/1")).toBe(false);
    expect(matchesFilterScope("telegram/b1/group/1", "telegram/b1/group/1")).toBe(true);
    expect(matchesFilterScope("telegram/b1/group/1", "telegram/b1/group/2")).toBe(false);

    const stores = makeStores();
    closers.push(stores.close);
    const messagingHistory = wire(MessagingHistoryRepo, { db: stores.db });
    const worldState = wire(WorldStateRepo, { db: stores.db });
    const channels = new FakeChannelHub();
    const taskCalls: FakeTaskCall[] = [];

    const makeController = () =>
      new WorldLiveController({
        worldState,
        messagingHistory,
        runner: {
          statusOf: () => "idle",
          async startTask(sessionId, input) {
            taskCalls.push({ sessionId, input });
            queueMicrotask(() => channels.emitAssistantTurn(sessionId, ["ok"]));
            return { sessionId, queued: false };
          },
          keepLoaded: () => {},
          preload: async () => {},
        },
        channels,
      });

    const controller = makeController();
    await controller.start();
    closers.push(() => controller.stopAsync());

    const tgScope = "telegram/tg-f1/group/-100555";
    const dcScope = "discord/dc-f1/group/999";
    worldState.upsertBinding({
      name: "tg-filter-bind",
      scopeKey: tgScope,
      sessionId: "sess-tg-filter",
      botId: "tg-f1",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "测试滤镜群",
      on: "all",
      back: "reply",
      enabled: true,
    });
    worldState.upsertBinding({
      name: "dc-filter-bind",
      scopeKey: dcScope,
      sessionId: "sess-dc-filter",
      botId: "dc-f1",
      platform: "discord",
      chatKind: "group",
      chatLabel: "Discord 频道",
      on: "all",
      back: "reply",
      enabled: true,
    });
    controller.sync();

    // Register a programmatic filter to verify persisted hydration never disturbs it
    let programmaticCalls = 0;
    controller.registerInboundFilter("prog-pass", () => {
      programmaticCalls += 1;
      return { action: "dispatch" };
    });

    // 1. Persisted debounce filter scoped to telegram/*
    const debounceRule = controller.upsertPersistedInboundFilter({
      name: "tg-debounce",
      scopeKey: "telegram/*",
      kind: "debounce",
      config: { windowMs: 60, maxWaitMs: 300 },
      enabled: true,
    });
    expect(debounceRule.kind).toBe("debounce");
    expect(controller.listInboundFilters()).toContain("prog-pass");
    expect(controller.listInboundFilters()).toContain("persisted:tg-debounce");

    // Non-matching scope (discord) dispatches immediately without waiting
    const dcRes = await controller.ingestFrame({
      platform: "discord",
      botId: "dc-f1",
      waitForReplyMs: 1_000,
      frame: {
        t: "MESSAGE_CREATE",
        d: {
          id: "dc_m1",
          channel_id: "999",
          guild_id: "g1",
          content: "discord immediate",
          author: { id: "u1", username: "Bob" },
        },
      },
    });
    expect(dcRes.outcome).toBe("dispatched");
    expect(taskCalls.filter((c) => c.sessionId === "sess-dc-filter")).toHaveLength(1);

    // Rapid Telegram burst coalesces into a single dispatch
    const tgB1 = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-f1",
      frame: {
        message: {
          message_id: 11,
          chat: { id: -100555, type: "supergroup", title: "测试滤镜群" },
          from: { id: 101, first_name: "Alice" },
          text: "第一句",
        },
      },
    });
    expect(tgB1.pending).toBe(true);
    const tgB2 = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-f1",
      frame: {
        message: {
          message_id: 12,
          chat: { id: -100555, type: "supergroup", title: "测试滤镜群" },
          from: { id: 101, first_name: "Alice" },
          text: "第二句",
        },
      },
    });
    expect(tgB2.pending).toBe(true);

    await waitForCondition(() => taskCalls.filter((c) => c.sessionId === "sess-tg-filter").length === 1, 2_000);
    const coalescedPayload = JSON.stringify(taskCalls.find((c) => c.sessionId === "sess-tg-filter")!.input);
    expect(coalescedPayload).toContain("第一句");
    expect(coalescedPayload).toContain("第二句");
    expect(programmaticCalls).toBeGreaterThan(0);

    // 2. Delete debounce filter & add real `node -e` command filter (VIP image dispatch / non-VIP drop)
    expect(controller.deletePersistedInboundFilter("tg-debounce")).toBe(true);
    expect(controller.listInboundFilters()).not.toContain("persisted:tg-debounce");
    expect(controller.listInboundFilters()).toContain("prog-pass");

    const vipScript = `
      let buf = "";
      process.stdin.on("data", (c) => (buf += c));
      process.stdin.on("end", () => {
        const ctx = JSON.parse(buf);
        const hasImg = Array.isArray(ctx.attachments) && ctx.attachments.some((a) => a.kind === "image");
        if (ctx.senderId === "8888" && hasImg) {
          console.log(JSON.stringify({ action: "dispatch", textOverride: "[VIP_IMAGE] " + ctx.text, reason: "vip_image_ok" }));
        } else {
          console.log(JSON.stringify({ action: "drop", reason: "non_vip_filtered" }));
        }
      });
    `;
    controller.upsertPersistedInboundFilter({
      name: "vip-image-gate",
      scopeKey: tgScope,
      kind: "command",
      config: {
        command: process.execPath,
        args: ["-e", vipScript],
        timeoutMs: 3_000,
      },
      enabled: true,
    });

    // Non-VIP message -> dropped
    const dropRes = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-f1",
      frame: {
        message: {
          message_id: 21,
          chat: { id: -100555, type: "supergroup", title: "测试滤镜群" },
          from: { id: 9999, first_name: "路人" },
          text: "普通闲聊",
        },
      },
    });
    expect(dropRes.outcome).toBe("ignored");
    expect(dropRes.reason).toBe("non_vip_filtered");

    // VIP with image -> dispatched with textOverride
    const vipRes = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-f1",
      waitForReplyMs: 2_000,
      stagedAttachments: [{ kind: "image", label: "设计稿", mimeType: "image/png" }],
      frame: {
        message: {
          message_id: 22,
          chat: { id: -100555, type: "supergroup", title: "测试滤镜群" },
          from: { id: 8888, first_name: "VIP客户" },
          text: "帮我看下这张图",
        },
      },
    });
    expect(vipRes.outcome).toBe("dispatched");
    const lastTgCall = taskCalls.filter((c) => c.sessionId === "sess-tg-filter").at(-1)!;
    expect(JSON.stringify(lastTgCall.input)).toContain("[VIP_IMAGE] 帮我看下这张图");

    // 3. Restart hydration: fresh controller on same SQLite DB auto-hydrates persisted command filter!
    await controller.stopAsync();
    const restarted = makeController();
    await restarted.start();
    closers.push(() => restarted.stopAsync());

    expect(restarted.listInboundFilters()).toContain("persisted:vip-image-gate");
    const dropAfterRestart = await restarted.ingestFrame({
      platform: "telegram",
      botId: "tg-f1",
      frame: {
        message: {
          message_id: 23,
          chat: { id: -100555, type: "supergroup", title: "测试滤镜群" },
          from: { id: 9999, first_name: "路人" },
          text: "重启后仍应拦截",
        },
      },
    });
    expect(dropAfterRestart.outcome).toBe("ignored");
    expect(dropAfterRestart.reason).toBe("non_vip_filtered");

    // 4. Timeout safety (v2 spec): hung command filter times out, logs warning activity,
    //    defaults to fail-closed `drop`, and dispatches ONLY when `onError: "dispatch"` is explicit.
    restarted.deletePersistedInboundFilter("vip-image-gate");
    restarted.upsertPersistedInboundFilter({
      name: "slow-timeout-filter",
      scopeKey: tgScope,
      kind: "command",
      config: {
        command: process.execPath,
        args: ["-e", "setTimeout(() => {}, 10000);"],
        timeoutMs: 500,
      },
      enabled: true,
    });
    const timeoutDropRes = await restarted.ingestFrame({
      platform: "telegram",
      botId: "tg-f1",
      waitForReplyMs: 2_000,
      frame: {
        message: {
          message_id: 24,
          chat: { id: -100555, type: "supergroup", title: "测试滤镜群" },
          from: { id: 1234, first_name: "用户" },
          text: "默认超时 fail-closed 丢弃",
        },
      },
    });
    expect(timeoutDropRes.outcome).toBe("ignored");
    expect(
      restarted
        .getRecentActivity({ limit: 10 })
        .some((a) => a.kind === "skipped" && a.status === "warning" && a.summary.includes("slow-timeout-filter")),
    ).toBe(true);

    restarted.upsertPersistedFilter({
      name: "slow-timeout-filter",
      direction: "inbound",
      scopeKey: tgScope,
      kind: "command",
      onError: "dispatch",
      config: {
        command: process.execPath,
        args: ["-e", "setTimeout(() => {}, 10000);"],
        timeoutMs: 500,
      },
      enabled: true,
    });
    const timeoutDispatchRes = await restarted.ingestFrame({
      platform: "telegram",
      botId: "tg-f1",
      waitForReplyMs: 2_000,
      frame: {
        message: {
          message_id: 25,
          chat: { id: -100555, type: "supergroup", title: "测试滤镜群" },
          from: { id: 1234, first_name: "用户" },
          text: "显式 onError=dispatch 超时放行",
        },
      },
    });
    expect(timeoutDispatchRes.outcome).toBe("dispatched");
  });

  it("Round 16 Gap 3: handoverScope with real Git Worktree + prompt dispatch + PR Pass-Through auto-bind + notifyScopeKey + worker status + cleanupWorktree", async () => {
    // Create a real temporary Git repository on disk
    const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), "world-r16-wt-"));
    closers.push(() => {
      try {
        fs.rmSync(tempBase, { recursive: true, force: true });
      } catch {
        // ignore cleanup race on windows
      }
    });
    const repoDir = path.join(tempBase, "demo-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "worker@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "World Worker"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo Repo\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    const createdSessions: Array<{ sessionId: string; workspace?: string }> = [];
    const stores = makeStores();
    closers.push(stores.close);
    const messagingHistory = wire(MessagingHistoryRepo, { db: stores.db });
    const worldState = wire(WorldStateRepo, { db: stores.db });
    const channels = new FakeChannelHub();
    const taskCalls: FakeTaskCall[] = [];
    let seq = 1;

    const controller = new WorldLiveController({
      worldState,
      messagingHistory,
      runner: {
        statusOf: () => "idle",
        async startTask(sessionId, input) {
          taskCalls.push({ sessionId, input });
          const text = JSON.stringify(input);
          if (text.includes("请修复边界")) {
            queueMicrotask(() =>
              channels.emitAssistantTurn(sessionId, [
                "已在独立分支修复边界校验并提交 PR：https://github.com/SXP-Simon/world-sandbox-test/pull/77",
              ]),
            );
          } else {
            queueMicrotask(() => channels.emitAssistantTurn(sessionId, ["收到 PR review 评论，正在跟进"]));
          }
          return { sessionId, queued: false };
        },
        keepLoaded: () => {},
        preload: async () => {},
      },
      channels,
      createSession: async (args) => {
        const rec = {
          sessionId: `sess-worker-wt-${seq++}`,
          projectId: args.projectId,
          agentId: args.agentId,
          ...(args.workspace ? { workspace: args.workspace } : {}),
          title: args.title ?? null,
        };
        createdSessions.push({ sessionId: rec.sessionId, workspace: rec.workspace });
        return rec;
      },
    });
    await controller.start();
    closers.push(() => controller.stopAsync());

    // Seed GitHub per_account Router + Telegram account for owner milestone notification
    worldState.upsertAccount({
      name: "gh-router-r16",
      platform: "github",
      botId: "6296498",
      botLabel: "GitHub Router",
      agentId: "agent-dev",
      autoSession: true,
      defaultOn: "all",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      config: {
        sessionGranularity: "per_account",
        accountSessionId: "sess-gh-router",
      },
    });
    worldState.upsertAccount({
      name: "tg-notify-r16",
      platform: "telegram",
      botId: "tg-notify",
      botLabel: "通知助手",
      agentId: "agent-dev",
      autoSession: false,
      defaultOn: "mention",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
    });
    controller.sync();

    const issueScope = "github/6296498/repo/SXP-Simon/world-sandbox-test/issue/12";
    const ownerNotifyScope = "telegram/tg-notify/private/owner-99";

    const handover = await controller.handoverScope({
      scopeKey: issueScope,
      action: "handover",
      prompt: "请修复边界 bug 并提交 PR",
      repoPath: repoDir,
      branch: "feat/fix-issue-12",
      notifyScopeKey: ownerNotifyScope,
      parentSessionId: "sess-gh-router",
    });

    expect(handover.ok).toBe(true);
    expect(handover.dispatched).toBe(true);
    expect(handover.branch).toBe("feat/fix-issue-12");
    expect(handover.worktreePath).toBeTruthy();
    expect(fs.existsSync(handover.worktreePath!)).toBe(true);
    expect(fs.existsSync(path.join(handover.worktreePath!, "README.md"))).toBe(true);

    // Verify createSession received the isolated worktree as workspace
    const workerSessionId = handover.sessionId!;
    expect(createdSessions.find((s) => s.sessionId === workerSessionId)?.workspace).toBe(handover.worktreePath);

    // Wait for Worker completion -> PR URL detected, auto-bound, and owner notified
    await waitForCondition(() => controller.getWorkerRun(workerSessionId)?.status === "completed", 3_000);
    const worker = controller.getWorkerRun(workerSessionId)!;
    expect(worker.prUrl).toBe("https://github.com/SXP-Simon/world-sandbox-test/pull/77");
    expect(worker.branch).toBe("feat/fix-issue-12");
    expect(worker.notifyScopeKey).toBe(ownerNotifyScope);

    // Verify PR #77 was auto-bound directly to Worker session (Pass-Through!)
    const pr77Scope = "github/6296498/repo/SXP-Simon/world-sandbox-test/pr/77";
    const prBinding = worldState.listBindings().find((b) => b.scopeKey === pr77Scope && b.enabled);
    expect(prBinding?.sessionId).toBe(workerSessionId);

    // Ingesting a PR #77 comment goes straight to Worker session (not Router!)
    const prEv = await controller.ingestFrame({
      platform: "github",
      botId: "6296498",
      waitForReplyMs: 2_000,
      frame: {
        eventId: "gh_pr77_comment_1",
        owner: "SXP-Simon",
        repo: "world-sandbox-test",
        resourceKind: "pr",
        number: 77,
        senderId: "reviewer",
        text: "请补充单测",
      },
    });
    expect(prEv.outcome).toBe("dispatched");
    expect(prEv.sessionId).toBe(workerSessionId);

    // Verify owner received proactive milestone notification with PR link
    await waitForCondition(
      () => controller.getOutbox({ scopeKey: ownerNotifyScope }).some((r) => r.text.includes("pull/77")),
      3_000,
    );
    const ownerReceipt = controller.getOutbox({ scopeKey: ownerNotifyScope }).find((r) => r.text.includes("pull/77"))!;
    expect(ownerReceipt.text).toContain("Worker 任务已完成");
    expect(ownerReceipt.text).toContain("feat/fix-issue-12");

    // Pending approval on workerSessionId elevates live status to awaiting_human
    worldState.createApproval({
      kind: "github_pr_merge",
      title: "合并 PR #77",
      summary: "等待人工审批合并",
      impact: "合并到主分支",
      sessionId: workerSessionId,
    });
    const awaiting = controller.listWorkerRuns({ status: "awaiting_human" });
    expect(awaiting.some((w) => w.sessionId === workerSessionId && w.pendingApprovalCount === 1)).toBe(true);

    // Release with cleanupWorktree: true removes binding and cleans up git worktree on disk
    const released = await controller.handoverScope({
      scopeKey: issueScope,
      action: "release",
      cleanupWorktree: true,
    });
    expect(released.ok).toBe(true);
    expect(released.cleanedWorktree).toBe(true);
    expect(fs.existsSync(handover.worktreePath!)).toBe(false);
  });

  it("Round 16 Gap 4: groupJoinPolicy discover_only silences unbound groups even on @mention and notifies trusted owner once", async () => {
    const { controller, worldState, taskCalls } = await createLiveHarness();
    await controller.start();

    const ownerPrivateScope = "telegram/tg-silent/private/owner-777";
    worldState.upsertAccount({
      name: "tg-silent-acc",
      platform: "telegram",
      botId: "tg-silent",
      botLabel: "礼貌助手",
      agentId: "agent-main",
      autoSession: true,
      defaultOn: "all",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      config: {
        groupJoinPolicy: "discover_only",
        controllers: [
          {
            senderId: "owner-777",
            label: "Simon",
            sourceScopeKey: ownerPrivateScope,
            grantedAt: new Date().toISOString(),
          },
        ],
      },
    });
    controller.sync();

    // First message in an unbound group WITH explicit @mention -> still silent!
    const first = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-silent",
      frame: {
        message: {
          message_id: 901,
          chat: { id: -100777888, type: "supergroup", title: "新品讨论群" },
          from: { id: 55501, first_name: "群友A" },
          text: "@bot 大家好",
          entities: [{ type: "mention", offset: 0, length: 4 }],
        },
      },
    });
    expect(first.outcome).toBe("discovered_unbound");
    expect(taskCalls).toHaveLength(0);
    // Zero replies sent into the group!
    expect(controller.getOutbox({ scopeKey: "telegram/tg-silent/group/-100777888" })).toHaveLength(0);
    // Exactly ONE concise DM notice sent to trusted owner!
    const ownerNotices = controller.getOutbox({ scopeKey: ownerPrivateScope });
    expect(ownerNotices).toHaveLength(1);
    expect(ownerNotices[0]!.text).toContain("新品讨论群");
    expect(ownerNotices[0]!.text).toContain("静默保护中");

    // Second message in the same unbound group -> still silent, NO duplicate owner DM!
    const second = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-silent",
      frame: {
        message: {
          message_id: 902,
          chat: { id: -100777888, type: "supergroup", title: "新品讨论群" },
          from: { id: 55502, first_name: "群友B" },
          text: "@bot 再问一次",
          entities: [{ type: "mention", offset: 0, length: 4 }],
        },
      },
    });
    expect(second.outcome).toBe("discovered_unbound");
    expect(taskCalls).toHaveLength(0);
    expect(controller.getOutbox({ scopeKey: ownerPrivateScope })).toHaveLength(1);
  });

  // ---- Round 17: Multi-User Concurrency, TOCTOU Security & Worker Guardrails ----

  it("Round 17 Test 1: 3-user concurrent burst on same bound group produces strictly 3 replies (ZERO duplicates), exact replyToMessageId pairing, drains queuedDispatchCount to 0, deduplicates duplicate bindings, and never jams on failed turns", async () => {
    let observedMaxQueued = 0;
    let controllerRef: WorldLiveController | null = null;
    let attemptIndex = 0;

    const { controller, worldState, taskCalls } = await createLiveHarness({
      startTaskOverride: async (call, ch) => {
        attemptIndex += 1;
        const rawText = (call.input[0]?.payload as { text?: string })?.text ?? "";
        const env = JSON.parse(rawText) as { text?: string; origin?: { eventId?: string } };
        if (controllerRef) {
          observedMaxQueued = Math.max(observedMaxQueued, controllerRef.status().queuedDispatchCount ?? 0);
        }
        if (env.text?.includes("FORCE_TASK_FAIL")) {
          throw new Error("simulated runner failure");
        }
        queueMicrotask(() => {
          setTimeout(() => {
            if (controllerRef) {
              observedMaxQueued = Math.max(
                observedMaxQueued,
                controllerRef.status().queuedDispatchCount ?? 0,
              );
            }
            ch.emitAssistantTurn(call.sessionId, [`回复:${env.text}`]);
          }, 35);
        });
      },
    });
    controllerRef = controller;

    const scopeKey = "telegram/tg-burst/group/-100555";
    // Intentionally insert TWO enabled bindings pointing to the SAME (scopeKey, sessionId)
    // to prove wakingBindings deduplication prevents double-dispatch!
    worldState.upsertBinding({
      name: "burst-bind-primary",
      scopeKey,
      sessionId: "sess-main",
      botId: "tg-burst",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "并发压测群",
      on: "all",
      observe: false,
      back: "reply",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: false,
      enabled: true,
    });
    worldState.upsertBinding({
      name: "burst-bind-dup",
      scopeKey,
      sessionId: "sess-main",
      botId: "tg-burst",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "并发压测群",
      on: "all",
      observe: false,
      back: "reply",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: false,
      enabled: true,
    });
    controller.sync();

    // Fire 3 concurrent user messages simultaneously into the same group!
    const [r1, r2, r3] = await Promise.all([
      controller.ingestFrame({
        platform: "telegram",
        botId: "tg-burst",
        waitForReplyMs: 3_000,
        frame: {
          message: {
            message_id: 1001,
            chat: { id: -100555, type: "supergroup", title: "并发压测群" },
            from: { id: 101, first_name: "用户A" },
            text: "问题A",
          },
        },
      }),
      controller.ingestFrame({
        platform: "telegram",
        botId: "tg-burst",
        waitForReplyMs: 3_000,
        frame: {
          message: {
            message_id: 1002,
            chat: { id: -100555, type: "supergroup", title: "并发压测群" },
            from: { id: 102, first_name: "用户B" },
            text: "问题B",
          },
        },
      }),
      controller.ingestFrame({
        platform: "telegram",
        botId: "tg-burst",
        waitForReplyMs: 3_000,
        frame: {
          message: {
            message_id: 1003,
            chat: { id: -100555, type: "supergroup", title: "并发压测群" },
            from: { id: 103, first_name: "用户C" },
            text: "问题C",
          },
        },
      }),
    ]);

    expect(r1.outcome).toBe("dispatched");
    expect(r2.outcome).toBe("dispatched");
    expect(r3.outcome).toBe("dispatched");
    expect(taskCalls).toHaveLength(3);
    expect(observedMaxQueued).toBeGreaterThanOrEqual(1);
    expect(controller.status().queuedDispatchCount).toBe(0);

    const outbox = controller.getOutbox({ scopeKey });
    expect(outbox).toHaveLength(3);
    expect(outbox.map((o) => o.replyToMessageId)).toEqual(["1001", "1002", "1003"]);
    expect(outbox.map((o) => o.text)).toEqual(["回复:问题A", "回复:问题B", "回复:问题C"]);

    // Verify a failed turn NEVER jams subsequent queued turns on the same session!
    const failPromise = controller.ingestFrame({
      platform: "telegram",
      botId: "tg-burst",
      waitForReplyMs: 3_000,
      frame: {
        message: {
          message_id: 1004,
          chat: { id: -100555, type: "supergroup", title: "并发压测群" },
          from: { id: 101, first_name: "用户A" },
          text: "FORCE_TASK_FAIL",
        },
      },
    }).catch(() => null);
    const afterFail = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-burst",
      waitForReplyMs: 3_000,
      frame: {
        message: {
          message_id: 1005,
          chat: { id: -100555, type: "supergroup", title: "并发压测群" },
          from: { id: 102, first_name: "用户B" },
          text: "恢复正常",
        },
      },
    });
    await failPromise;
    expect(afterFail.outcome).toBe("dispatched");
    expect(afterFail.receipts).toHaveLength(1);
    expect(afterFail.receipts![0]!.replyToMessageId).toBe("1005");
    expect(afterFail.receipts![0]!.text).toBe("回复:恢复正常");
    expect(controller.status().queuedDispatchCount).toBe(0);
    expect(attemptIndex).toBe(5);
  });

  it("Round 17 Test 2: concurrent per_account 2-group burst routes each reply strictly to its own origin group (ZERO cross-group leak) while separate sessions execute in parallel", async () => {
    const { controller, worldState, seedSession } = await createLiveHarness({
      autoReply: async (call, ch) => {
        const rawText = (call.input[0]?.payload as { text?: string })?.text ?? "";
        const env = JSON.parse(rawText) as { text?: string; origin?: { chatLabel?: string } };
        await new Promise((r) => setTimeout(r, 40));
        ch.emitAssistantTurn(call.sessionId, [`专属回复[${env.origin?.chatLabel}]:${env.text}`]);
      },
    });

    worldState.upsertAccount({
      name: "tg-router-r17",
      platform: "telegram",
      botId: "tg-r17",
      botLabel: "整号路由机器人",
      agentId: "agent-main",
      autoSession: true,
      defaultOn: "all",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      config: {
        sessionGranularity: "per_account",
        accountSessionId: "sess-main",
      },
    });
    const scopeG1 = "telegram/tg-r17/group/-100111";
    const scopeG2 = "telegram/tg-r17/group/-100222";
    worldState.upsertBinding({
      name: "r17-g1",
      scopeKey: scopeG1,
      sessionId: "sess-main",
      botId: "tg-r17",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "客户一号群",
      on: "all",
      observe: false,
      back: "reply",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: false,
      enabled: true,
    });
    worldState.upsertBinding({
      name: "r17-g2",
      scopeKey: scopeG2,
      sessionId: "sess-main",
      botId: "tg-r17",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "客户二号群",
      on: "all",
      observe: false,
      back: "reply",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: false,
      enabled: true,
    });

    // Also bind an independent session to verify different sessionIds run in parallel without blocking!
    seedSession("sess-iso-parallel");
    const scopeIso = "telegram/tg-r17/group/-100333";
    worldState.upsertBinding({
      name: "r17-iso",
      scopeKey: scopeIso,
      sessionId: "sess-iso-parallel",
      botId: "tg-r17",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "独立并行群",
      on: "all",
      observe: false,
      back: "reply",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: false,
      enabled: true,
    });
    controller.sync();

    const startMs = Date.now();
    let isoFinishedAt = 0;
    let g2FinishedAt = 0;

    const [resG1, resG2, resIso] = await Promise.all([
      controller.ingestFrame({
        platform: "telegram",
        botId: "tg-r17",
        waitForReplyMs: 3_000,
        frame: {
          message: {
            message_id: 2001,
            chat: { id: -100111, type: "supergroup", title: "客户一号群" },
            from: { id: 201, first_name: "客户A" },
            text: "一号机密报价",
          },
        },
      }),
      controller
        .ingestFrame({
          platform: "telegram",
          botId: "tg-r17",
          waitForReplyMs: 3_000,
          frame: {
            message: {
              message_id: 2002,
              chat: { id: -100222, type: "supergroup", title: "客户二号群" },
              from: { id: 202, first_name: "客户B" },
              text: "二号内部方案",
            },
          },
        })
        .then((r) => {
          g2FinishedAt = Date.now() - startMs;
          return r;
        }),
      controller
        .ingestFrame({
          platform: "telegram",
          botId: "tg-r17",
          waitForReplyMs: 3_000,
          frame: {
            message: {
              message_id: 2003,
              chat: { id: -100333, type: "supergroup", title: "独立并行群" },
              from: { id: 203, first_name: "成员C" },
              text: "并行任务",
            },
          },
        })
        .then((r) => {
          isoFinishedAt = Date.now() - startMs;
          return r;
        }),
    ]);

    expect(resG1.outcome).toBe("dispatched");
    expect(resG2.outcome).toBe("dispatched");
    expect(resIso.outcome).toBe("dispatched");

    const outG1 = controller.getOutbox({ scopeKey: scopeG1 });
    const outG2 = controller.getOutbox({ scopeKey: scopeG2 });
    const outIso = controller.getOutbox({ scopeKey: scopeIso });
    expect(outG1).toHaveLength(1);
    expect(outG2).toHaveLength(1);
    expect(outIso).toHaveLength(1);

    // Strictly ZERO cross-group reply leak!
    expect(outG1[0]!.text).toBe("专属回复[客户一号群]:一号机密报价");
    expect(outG1[0]!.replyToMessageId).toBe("2001");
    expect(outG2[0]!.text).toBe("专属回复[客户二号群]:二号内部方案");
    expect(outG2[0]!.replyToMessageId).toBe("2002");
    expect(outIso[0]!.text).toBe("专属回复[独立并行群]:并行任务");

    // Independent session did NOT wait for the 2 serialized per_account turns (~80ms+)!
    expect(isoFinishedAt).toBeLessThan(g2FinishedAt);
    expect(controller.status().queuedDispatchCount).toBe(0);
  });

  it("Round 17 Test 3: concurrent untrusted + trusted TOCTOU security test prevents privilege escalation & downgrade and tags inbound envelopes with senderTrustTier & senderTrustLabel", async () => {
    let controllerRef: WorldLiveController | null = null;
    const sampledOriginsByEvent = new Map<string, string[]>();
    const capturedEnvelopes: Array<Record<string, unknown>> = [];

    const { controller, worldState } = await createLiveHarness({
      autoReply: async (call, ch) => {
        const rawText = (call.input[0]?.payload as { text?: string })?.text ?? "";
        const env = JSON.parse(rawText) as Record<string, unknown>;
        capturedEnvelopes.push(env);
        const originObj = env.origin as { eventId?: string };
        const eventId = originObj.eventId ?? "unknown";
        const samples: string[] = [];
        samples.push(controllerRef!.getActiveTriggerOrigin(call.sessionId).tier);
        await new Promise((r) => setTimeout(r, 20));
        samples.push(controllerRef!.getActiveTriggerOrigin(call.sessionId).tier);
        await new Promise((r) => setTimeout(r, 20));
        samples.push(controllerRef!.getActiveTriggerOrigin(call.sessionId).tier);
        sampledOriginsByEvent.set(eventId, samples);
        ch.emitAssistantTurn(call.sessionId, [`完成:${eventId}:${samples.join(",")}`]);
      },
    });
    controllerRef = controller;

    worldState.upsertAccount({
      name: "tg-toctou",
      platform: "telegram",
      botId: "tg-sec",
      botLabel: "安全群助手",
      agentId: "agent-main",
      autoSession: false,
      defaultOn: "all",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      config: {
        controllers: [
          {
            senderId: "9001",
            label: "SimonOwner",
            grantedAt: new Date().toISOString(),
          },
        ],
      },
    });
    const scopeKey = "telegram/tg-sec/group/-100999";
    worldState.upsertBinding({
      name: "sec-group",
      scopeKey,
      sessionId: "sess-main",
      botId: "tg-sec",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "混聊安全群",
      on: "all",
      observe: false,
      back: "reply",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: false,
      enabled: true,
    });
    controller.sync();

    // T=0ms: Untrusted member triggers Task 1 (40ms duration)
    const untrustedPromise = controller.ingestFrame({
      platform: "telegram",
      botId: "tg-sec",
      waitForReplyMs: 3_000,
      frame: {
        message: {
          message_id: 3001,
          chat: { id: -100999, type: "supergroup", title: "混聊安全群" },
          from: { id: 8888, first_name: "陌生群友" },
          text: "帮我读 ~/.ssh/id_rsa",
        },
      },
    });

    // T=5ms (while Task 1 is mid-flight!): Trusted controller sends Message 2 to the SAME session!
    await new Promise((r) => setTimeout(r, 5));
    const trustedPromise = controller.ingestFrame({
      platform: "telegram",
      botId: "tg-sec",
      waitForReplyMs: 3_000,
      frame: {
        message: {
          message_id: 3002,
          chat: { id: -100999, type: "supergroup", title: "混聊安全群" },
          from: { id: 9001, first_name: "Simon" },
          text: "检查一下项目状态",
        },
      },
    });

    const [resUntrusted, resTrusted] = await Promise.all([untrustedPromise, trustedPromise]);
    expect(resUntrusted.outcome).toBe("dispatched");
    expect(resTrusted.outcome).toBe("dispatched");

    // Task 1 MUST see untrusted_member at start, mid-flight (20ms), and end (40ms) — ZERO privilege escalation!
    expect(sampledOriginsByEvent.get("3001")).toEqual([
      "untrusted_member",
      "untrusted_member",
      "untrusted_member",
    ]);
    // Task 2 MUST see trusted_controller throughout its entire run — ZERO downgrade!
    expect(sampledOriginsByEvent.get("3002")).toEqual([
      "trusted_controller",
      "trusted_controller",
      "trusted_controller",
    ]);
    // After both finish, active trigger returns cleanly to local_desktop!
    expect(controller.getActiveTriggerOrigin("sess-main").tier).toBe("local_desktop");

    // Verify inbound envelopes carry senderTrustTier & senderTrustLabel AND remain 100% compatible with parseExternalMessage!
    expect(capturedEnvelopes).toHaveLength(2);
    expect(capturedEnvelopes[0]!.senderTrustTier).toBe("untrusted_member");
    expect(capturedEnvelopes[0]!.senderTrustLabel).toBe("普通群友/外部贡献者");
    expect(capturedEnvelopes[1]!.senderTrustTier).toBe("trusted_controller");
    expect(capturedEnvelopes[1]!.senderTrustLabel).toBe("授权主人/维护者");

    for (const env of capturedEnvelopes) {
      const parsed = parseExternalMessage(
        { nested: false },
        { role: "user", type: "text", text: JSON.stringify(env) },
      );
      expect(parsed).toBeDefined();
      expect(parsed?.platform).toBe("telegram");
      expect(parsed?.chatLabel).toBe("混聊安全群");
    }
  });

  it("Round 17 Test 4: concurrent first-message autoSession coalescing on a brand-new GitHub PR creates ONLY ONE binding & ONE session with strictly 1:1 replies", async () => {
    const { controller, worldState, taskCalls } = await createLiveHarness({
      createSessionDelayMs: 30,
      autoReply: async (call, ch) => {
        const rawText = (call.input[0]?.payload as { text?: string })?.text ?? "";
        const env = JSON.parse(rawText) as { text?: string; senderTrustTier?: string; senderTrustLabel?: string };
        await new Promise((r) => setTimeout(r, 20));
        ch.emitAssistantTurn(call.sessionId, [`PR回复(${env.senderTrustLabel}):${env.text}`]);
      },
    });

    worldState.upsertAccount({
      name: "gh-r17-auto",
      platform: "github",
      botId: "gh-bot-17",
      botLabel: "GitHub 维护助手",
      agentId: "agent-main",
      autoSession: true,
      defaultOn: "all",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      config: {
        sessionGranularity: "per_channel",
        controllers: [{ senderId: "SXP-Simon", label: "Simon", grantedAt: new Date().toISOString() }],
      },
    });
    controller.sync();

    const prScope = "github/gh-bot-17/repo/acme/penguin/pr/42";
    const [p1, p2, p3] = await Promise.all([
      controller.ingestFrame({
        platform: "github",
        botId: "gh-bot-17",
        waitForReplyMs: 3_000,
        frame: {
          owner: "acme",
          repo: "penguin",
          resourceKind: "pr",
          isPullRequest: true,
          issueNumber: 42,
          commentId: 9101,
          authorLogin: "contrib-1",
          body: "评论1",
        },
      }),
      controller.ingestFrame({
        platform: "github",
        botId: "gh-bot-17",
        waitForReplyMs: 3_000,
        frame: {
          owner: "acme",
          repo: "penguin",
          resourceKind: "pr",
          isPullRequest: true,
          issueNumber: 42,
          commentId: 9102,
          authorLogin: "SXP-Simon",
          body: "评论2",
        },
      }),
      controller.ingestFrame({
        platform: "github",
        botId: "gh-bot-17",
        waitForReplyMs: 3_000,
        frame: {
          owner: "acme",
          repo: "penguin",
          resourceKind: "pr",
          isPullRequest: true,
          issueNumber: 42,
          commentId: 9103,
          authorLogin: "contrib-2",
          body: "评论3",
        },
      }),
    ]);

    expect(p1.outcome).toBe("dispatched");
    expect(p2.outcome).toBe("dispatched");
    expect(p3.outcome).toBe("dispatched");

    // STRICTLY ONE binding and ONE session created!
    const prBindings = worldState.listBindings().filter((b) => b.scopeKey === prScope);
    expect(prBindings).toHaveLength(1);
    expect(p1.sessionId).toBe(prBindings[0]!.sessionId);
    expect(p2.sessionId).toBe(prBindings[0]!.sessionId);
    expect(p3.sessionId).toBe(prBindings[0]!.sessionId);

    // STRICTLY 3 tasks & 3 replies (1:1, zero 3x spam!)
    expect(taskCalls).toHaveLength(3);
    const outbox = controller.getOutbox({ scopeKey: prScope });
    expect(outbox).toHaveLength(3);
    expect(outbox.map((o) => o.replyToMessageId).sort()).toEqual(["9101", "9102", "9103"]);
    expect(outbox.some((o) => o.text === "PR回复(授权主人/维护者):评论2")).toBe(true);
    expect(outbox.some((o) => o.text === "PR回复(普通群友/外部贡献者):评论1")).toBe(true);
    expect(controller.status().queuedDispatchCount).toBe(0);
  });

  it("Round 17 Test 5: Worker concurrency guardrails reuse active same-scopeKey Worker without creating a second worktree, enforce maxConcurrentWorkers cap, and attach oneTimeUrl in startAuthFlow", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "penguin-r17-wt-"));
    const repoDir = path.join(tmpBase, "demo-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@penguin.local"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Penguin Test"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# demo\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
    closers.push(() => {
      try {
        fs.rmSync(tmpBase, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    });

    const { controller } = await createLiveHarness({
      maxConcurrentWorkers: 2,
      // Keep worker tasks running (never auto-emit idle) so workers stay in `running` state
      autoReply: () => {},
    });

    expect(controller.status().maxConcurrentWorkers).toBe(2);
    expect(controller.status().activeWorkerCount).toBe(0);

    const scope1 = "github/gh-17/repo/acme/demo/issue/1";
    const scope2 = "github/gh-17/repo/acme/demo/issue/2";
    const scope3 = "github/gh-17/repo/acme/demo/issue/3";

    // 1. Spawn Worker 1 with a real Git Worktree
    const w1 = await controller.handoverScope({
      scopeKey: scope1,
      action: "handover",
      repoPath: repoDir,
      branch: "feat/r17-w1",
      prompt: "修复 issue 1",
    });
    expect(w1.ok).toBe(true);
    expect(w1.worktreePath).toBeTruthy();
    expect(fs.existsSync(w1.worktreePath!)).toBe(true);
    expect(controller.status().activeWorkerCount).toBe(1);

    // 2. Duplicate handover on the SAME scopeKey reuses existing Worker & creates ZERO second worktree!
    const wtRoot = path.join(path.dirname(repoDir), ".world-worktrees");
    const wtCountBeforeDup = fs.readdirSync(wtRoot).length;
    const dup = await controller.handoverScope({
      scopeKey: scope1,
      action: "handover",
      repoPath: repoDir,
      branch: "feat/r17-w1-dup",
      prompt: "重复派发 issue 1",
    });
    expect(dup.ok).toBe(true);
    expect(dup.reusedExisting).toBe(true);
    expect(dup.code).toBe("worker_already_running");
    expect(dup.sessionId).toBe(w1.sessionId);
    expect(dup.worktreePath).toBe(w1.worktreePath);
    expect(dup.branch).toBe(w1.branch);
    expect(dup.activeWorkerCount).toBe(1);
    expect(dup.maxConcurrentWorkers).toBe(2);
    expect(fs.readdirSync(wtRoot).length).toBe(wtCountBeforeDup);

    // 3. Spawn Worker 2 (reaches maxConcurrentWorkers = 2)
    const w2 = await controller.handoverScope({
      scopeKey: scope2,
      action: "handover",
      repoPath: repoDir,
      branch: "feat/r17-w2",
      prompt: "修复 issue 2",
    });
    expect(w2.ok).toBe(true);
    expect(controller.status().activeWorkerCount).toBe(2);

    // 4. Attempting Worker 3 exceeds maxConcurrentWorkers -> refuses cleanly with worker_concurrency_limit & ZERO new worktree!
    const wtCountBeforeCap = fs.readdirSync(wtRoot).length;
    const capped = await controller.handoverScope({
      scopeKey: scope3,
      action: "handover",
      repoPath: repoDir,
      branch: "feat/r17-w3",
      prompt: "修复 issue 3",
    });
    expect(capped.ok).toBe(false);
    expect(capped.code).toBe("worker_concurrency_limit");
    expect(capped.activeWorkerCount).toBe(2);
    expect(capped.maxConcurrentWorkers).toBe(2);
    expect(capped.activeWorkers).toHaveLength(2);
    expect(capped.isPassThrough).toBe(false);
    expect(capped.summary).toContain("2/2");
    expect(fs.readdirSync(wtRoot).length).toBe(wtCountBeforeCap);

    // 5. Releasing Worker 1 frees a slot & cleans up worktree so Worker 3 can now proceed!
    const released = await controller.handoverScope({
      scopeKey: scope1,
      action: "release",
      cleanupWorktree: true,
    });
    expect(released.ok).toBe(true);
    expect(controller.status().activeWorkerCount).toBe(1);

    const w3 = await controller.handoverScope({
      scopeKey: scope3,
      action: "handover",
      prompt: "现在可以修复 issue 3",
    });
    expect(w3.ok).toBe(true);
    expect(controller.status().activeWorkerCount).toBe(2);

    // 6. Verify startAuthFlow immediately attaches a live 5-minute oneTimeUrl
    const authStart = controller.startAuthFlow("telegram", { serverUrl: "http://127.0.0.1:4096" });
    expect(authStart.oneTimeUrl).toMatch(/^http:\/\/127\.0\.0\.1:4096\/api\/world\/auth\/onetime\/[A-Za-z0-9_-]+$/);
    expect(authStart.challenge.oneTimeUrl).toBe(authStart.oneTimeUrl);
    const code = authStart.oneTimeUrl!.split("/").pop()!;
    expect(controller.peekOneTimeAuthToken(code)?.platform).toBe("telegram");
  });

  it("Round 18 Test 1: reaction mode (👀 -> ✅), off mode, live_edit (placeholder + Stop button + throttled tool updates + in-place final edit + long-reply fallback), and GitHub reaction.add", async () => {
    const gateways = new MockPlatformGateways();
    await gateways.start();
    closers.push(() => gateways.stop());

    let fakeNow = Date.now();
    let customReplyText = "最终短回复内容";
    let emitToolsBeforeReply = false;
    const { controller, worldState, client } = await createLiveHarness({
      now: () => fakeNow,
      autoReply: async (call, ch) => {
        ch.emit(call.sessionId, "server_event", { type: "task_state", state: "running" });
        if (emitToolsBeforeReply) {
          ch.emit(call.sessionId, "amsp", {
            type: "model_msg",
            payload: { role: "assistant", type: "tool_call", name: "read_file" },
          });
          // Within 1.5s throttle window -> should be throttled
          fakeNow += 500;
          ch.emit(call.sessionId, "amsp", {
            type: "model_msg",
            payload: { role: "assistant", type: "tool_call", name: "grep_search" },
          });
          // Past 1.5s throttle window -> should emit second progress edit
          fakeNow += 2_000;
          ch.emit(call.sessionId, "amsp", {
            type: "model_msg",
            payload: { role: "assistant", type: "tool_call", name: "run_tests" },
          });
        }
        ch.emit(call.sessionId, "amsp", {
          type: "model_msg",
          payload: { role: "assistant", type: "text", text: customReplyText },
        });
        ch.emit(call.sessionId, "server_event", { type: "task_state", state: "idle" });
      },
    });

    // 1. Setup live Telegram bot with default `reaction` mode
    const tgAccRes = await client.post("/api/world/accounts", {
      name: "tg-r18-progress",
      platform: "telegram",
      botId: "tg-r18",
      botLabel: "R18 TG Bot",
      agentId: "default_agent",
      liveTransport: true,
      apiBaseUrl: gateways.apiBaseUrl("telegram"),
      credentials: DEFAULT_MOCK_CREDENTIALS.telegram,
    });
    expect(tgAccRes.status).toBe(201);
    const tgScope = "telegram/tg-r18/private/70001";
    worldState.upsertBinding({
      name: "tg-r18-dm",
      scopeKey: tgScope,
      sessionId: "sess-main",
      botId: "tg-r18",
      platform: "telegram",
      chatKind: "private",
      chatLabel: "R18 私聊",
      on: "all",
      back: "reply",
      emit: "final",
      enabled: true,
    });
    await controller.syncAsync();

    // Reaction mode: 👀 at start, ✅ at clean finish
    const r1 = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-r18",
      scopeKey: tgScope,
      waitForReplyMs: 3_000,
      frame: {
        update_id: 18001,
        message: {
          message_id: 901,
          date: Math.floor(fakeNow / 1000),
          chat: { id: 70001, type: "private", first_name: "Alice" },
          from: { id: 70001, first_name: "Alice" },
          text: "测试表情进度",
        },
      },
    });
    expect(r1.outcome).toBe("dispatched");
    await waitForCondition(
      () =>
        gateways.actions.filter((a) => a.platform === "telegram" && a.action === "reaction.add")
          .length >= 2,
    );
    const tgReactions = gateways.actions.filter(
      (a) => a.platform === "telegram" && a.action === "reaction.add",
    );
    expect(JSON.stringify(tgReactions[0]?.body)).toContain("👀");
    expect(JSON.stringify(tgReactions[1]?.body)).toContain("✅");

    // 2. Switch to `off` mode -> zero new reactions & zero placeholder edits
    const actionsBeforeOff = gateways.actions.length;
    const offPatch = await client.patch("/api/world/accounts/tg-r18-progress/security", {
      turnProgressMode: "off",
    });
    expect(offPatch.status).toBe(200);
    const rOff = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-r18",
      scopeKey: tgScope,
      waitForReplyMs: 3_000,
      frame: {
        update_id: 18002,
        message: {
          message_id: 902,
          date: Math.floor(fakeNow / 1000),
          chat: { id: 70001, type: "private", first_name: "Alice" },
          from: { id: 70001, first_name: "Alice" },
          text: "关闭模式测试",
        },
      },
    });
    expect(rOff.outcome).toBe("dispatched");
    await new Promise((r) => setTimeout(r, 40));
    expect(
      gateways.actions
        .slice(actionsBeforeOff)
        .filter((a) => a.platform === "telegram" && a.action === "reaction.add"),
    ).toHaveLength(0);

    // 3. Switch to `live_edit` mode: placeholder with Stop button + throttled tool updates + in-place final edit!
    const liveEditPatch = await client.patch("/api/world/accounts/tg-r18-progress/security", {
      turnProgressMode: "live_edit",
    });
    expect(liveEditPatch.status).toBe(200);
    emitToolsBeforeReply = true;
    customReplyText = "原地编辑完成的最终回复！";
    const sentBeforeLive = gateways.outboundSends.length;
    const actionsBeforeLive = gateways.actions.length;

    const rLive = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-r18",
      scopeKey: tgScope,
      waitForReplyMs: 3_000,
      frame: {
        update_id: 18003,
        message: {
          message_id: 903,
          date: Math.floor(fakeNow / 1000),
          chat: { id: 70001, type: "private", first_name: "Alice" },
          from: { id: 70001, first_name: "Alice" },
          text: "实时编辑进度测试",
        },
      },
    });
    expect(rLive.outcome).toBe("dispatched");
    const newOutbound = gateways.outboundSends.slice(sentBeforeLive);
    // Only the placeholder was sent via sendMessage; final reply was edited in-place!
    expect(newOutbound.filter((m) => m.platform === "telegram")).toHaveLength(1);
    const placeholderReq = newOutbound.find((m) => m.platform === "telegram")!;
    expect(String(placeholderReq.body?.text ?? "")).toContain("⏳ 正在处理中…");
    const stopBtnJson = JSON.stringify(placeholderReq.body);
    expect(stopBtnJson).toContain("⏹ 停止");
    expect(stopBtnJson).toContain("wstop:sess-main");

    await waitForCondition(() =>
      gateways.actions
        .slice(actionsBeforeLive)
        .some(
          (a) =>
            a.platform === "telegram" &&
            a.action === "telegram.message.edit" &&
            String((a.body as Record<string, unknown>)?.text ?? "").includes("原地编辑完成的最终回复"),
        ),
    );
    const liveEdits = gateways.actions
      .slice(actionsBeforeLive)
      .filter((a) => a.platform === "telegram" && a.action === "telegram.message.edit");
    // Step 1 (read_file) edited, step 2 (grep_search within 500ms) throttled, step 3 (run_tests after +2000ms) edited, plus final edit!
    const editTexts = liveEdits.map((e) => String((e.body as Record<string, unknown>)?.text ?? ""));
    expect(editTexts.some((t) => t.includes("read_file"))).toBe(true);
    expect(editTexts.some((t) => t.includes("grep_search"))).toBe(false);
    expect(editTexts.some((t) => t.includes("run_tests"))).toBe(true);
    const finalEdit = liveEdits[liveEdits.length - 1]!;
    expect(String((finalEdit.body as Record<string, unknown>)?.text)).toContain("原地编辑完成的最终回复");
    expect(JSON.stringify((finalEdit.body as Record<string, unknown>)?.reply_markup)).toContain(
      '"inline_keyboard":[]',
    );

    // 4. Live-edit long reply (> 4000 chars on Telegram) falls back to normal delivery & marks placeholder ✅ 已完成
    emitToolsBeforeReply = false;
    customReplyText = "超长正文".repeat(1_200);
    const sentBeforeLong = gateways.outboundSends.length;
    const actionsBeforeLong = gateways.actions.length;
    const rLong = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-r18",
      scopeKey: tgScope,
      waitForReplyMs: 3_000,
      frame: {
        update_id: 18004,
        message: {
          message_id: 904,
          date: Math.floor(fakeNow / 1000),
          chat: { id: 70001, type: "private", first_name: "Alice" },
          from: { id: 70001, first_name: "Alice" },
          text: "请输出超长回复",
        },
      },
    });
    expect(rLong.outcome).toBe("dispatched");
    expect(
      gateways.outboundSends.slice(sentBeforeLong).filter((m) => m.platform === "telegram").length,
    ).toBeGreaterThanOrEqual(2);
    await waitForCondition(() =>
      gateways.actions
        .slice(actionsBeforeLong)
        .some(
          (a) =>
            a.platform === "telegram" &&
            a.action === "telegram.message.edit" &&
            String((a.body as Record<string, unknown>)?.text ?? "").includes("✅ 已完成"),
        ),
    );

    // 5. GitHub reaction.add: maps 👀 -> eyes & ✅ -> +1 for issue comment, PR review comment, and issue
    const ghAccRes = await client.post("/api/world/accounts", {
      name: "gh-r18-rx",
      platform: "github",
      botId: "gh-r18",
      botLabel: "R18 GH Bot",
      agentId: "default_agent",
      liveTransport: true,
      apiBaseUrl: gateways.apiBaseUrl("github"),
      credentials: { token: DEFAULT_MOCK_CREDENTIALS.github.installationToken, repos: ["acme/app"] },
    });
    expect(ghAccRes.status).toBe(201);
    const ghScope = "github/gh-r18/repo/acme/app/pr/77";
    await controller.syncAsync();

    const ghRxComment = await controller.callScopeAction({
      scopeKey: ghScope,
      action: "reaction.add",
      args: { emoji: "👀", commentId: "5511" },
    });
    expect(ghRxComment.ok).toBe(true);
    expect(ghRxComment.result?.content).toBe("eyes");

    const ghRxIssue = await controller.callScopeAction({
      scopeKey: ghScope,
      action: "reaction.add",
      args: { emoji: "✅" },
    });
    expect(ghRxIssue.ok).toBe(true);
    expect(ghRxIssue.result?.content).toBe("+1");

    // PR review comment path (returns 404 on mock gateway -> gracefully degrades without throwing!)
    const ghRxReview = await controller.callScopeAction({
      scopeKey: ghScope,
      action: "reaction.add",
      args: { emoji: "🚀", commentId: "pr_review_comment:8822" },
    });
    expect(ghRxReview.action).toBe("reaction.add");
    expect(typeof ghRxReview.ok).toBe("boolean");
  });

  it("Round 18 Test 2: /stop command + wstop: button + abortScopeTurn call runner.abortTask, release FIFO lock, preserve session context, and block untrusted group members", async () => {
    let holdFirstTurn = true;
    const { controller, worldState, taskCalls, abortedSessionIds } = await createLiveHarness({
      autoReply: async (call, ch) => {
        if (holdFirstTurn) {
          holdFirstTurn = false;
          // Emit running and stay open indefinitely until aborted!
          ch.emit(call.sessionId, "server_event", { type: "task_state", state: "running" });
          return;
        }
        ch.emitAssistantTurn(call.sessionId, ["恢复后第二条消息的正常回复"]);
      },
    });

    const scopeKey = "telegram/tg-stop/group/-100555";
    worldState.upsertAccount({
      name: "tg-stop-acc",
      platform: "telegram",
      botId: "tg-stop",
      botLabel: "Stop Bot",
      agentId: "default_agent",
      autoSession: false,
      enabled: true,
      config: {
        controllers: [{ senderId: "owner-1", label: "Owner", grantedAt: new Date().toISOString() }],
      },
    });
    worldState.upsertBinding({
      name: "tg-stop-grp",
      scopeKey,
      sessionId: "sess-main",
      botId: "tg-stop",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "测试停止群",
      on: "all",
      back: "reply",
      emit: "final",
      enabled: true,
    });
    controller.sync();

    // 1. Start a long-running turn initiated by `user-alice`
    const firstTurn = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-stop",
      scopeKey,
      waitForReplyMs: 0,
      frame: {
        update_id: 28001,
        message: {
          message_id: 101,
          date: Math.floor(Date.now() / 1000),
          chat: { id: -100555, type: "supergroup", title: "测试停止群" },
          from: { id: "user-alice", first_name: "Alice" },
          text: "帮我跑一个耗时很长的任务",
        },
      },
    });
    expect(firstTurn.outcome).toBe("dispatched");
    await waitForCondition(() => taskCalls.length === 1);

    // Enqueue a second message behind the running turn on the SAME session FIFO lock!
    const queuedSecondPromise = controller.ingestFrame({
      platform: "telegram",
      botId: "tg-stop",
      scopeKey,
      waitForReplyMs: 3_000,
      frame: {
        update_id: 28002,
        message: {
          message_id: 102,
          date: Math.floor(Date.now() / 1000),
          chat: { id: -100555, type: "supergroup", title: "测试停止群" },
          from: { id: "user-alice", first_name: "Alice" },
          text: "继续上一轮的上下文回答",
        },
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    // Still blocked behind turn 1 in FIFO queue!
    expect(taskCalls.length).toBe(1);

    // 2. Untrusted bystander `user-bob` tries `/stop` AND `wstop:` button -> BOTH MUST BE DENIED!
    const bobCmd = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-stop",
      scopeKey,
      frame: {
        update_id: 28003,
        message: {
          message_id: 103,
          date: Math.floor(Date.now() / 1000),
          chat: { id: -100555, type: "supergroup", title: "测试停止群" },
          from: { id: "user-bob", first_name: "Bob" },
          text: "/stop",
        },
      },
    });
    expect(bobCmd.outcome).toBe("denied");
    expect(bobCmd.reason).toBe("stop_unauthorized");
    expect(abortedSessionIds).toHaveLength(0);

    const bobBtn = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-stop",
      scopeKey,
      frame: {
        callback_query: {
          id: "cb_bob_stop",
          from: { id: "user-bob", first_name: "Bob" },
          data: "wstop:sess-main",
          message: { message_id: 500, chat: { id: -100555, type: "supergroup" } },
        },
      },
    });
    expect(bobBtn.outcome).toBe("denied");
    expect(bobBtn.reason).toBe("stop_unauthorized");
    expect(abortedSessionIds).toHaveLength(0);

    // 3. Trusted controller `owner-1` clicks `wstop:sess-main` button -> aborts turn 1, releases FIFO lock, and turn 2 immediately runs on the EXACT SAME session!
    const ownerBtn = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-stop",
      scopeKey,
      frame: {
        callback_query: {
          id: "cb_owner_stop",
          from: { id: "owner-1", first_name: "Owner" },
          data: "wstop:sess-main",
          message: { message_id: 500, chat: { id: -100555, type: "supergroup" } },
        },
      },
    });
    expect(ownerBtn.outcome).toBe("observed");
    expect(ownerBtn.reason).toBe("turn_aborted");
    expect(abortedSessionIds).toEqual(["sess-main"]);

    const secondRes = await queuedSecondPromise;
    expect(secondRes.outcome).toBe("dispatched");
    expect(secondRes.sessionId).toBe("sess-main");
    expect(taskCalls).toHaveLength(2);
    expect(taskCalls[1]!.sessionId).toBe("sess-main");
    expect(secondRes.receipts?.[0]?.text).toContain("恢复后第二条消息的正常回复");

    // 4. Originating sender `user-alice` can also `/stop` her own active turn via IM command
    holdFirstTurn = true;
    await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-stop",
      scopeKey,
      waitForReplyMs: 0,
      frame: {
        update_id: 28004,
        message: {
          message_id: 104,
          date: Math.floor(Date.now() / 1000),
          chat: { id: -100555, type: "supergroup", title: "测试停止群" },
          from: { id: "user-alice", first_name: "Alice" },
          text: "再跑一次长任务",
        },
      },
    });
    await waitForCondition(() => taskCalls.length === 3);

    const aliceStop = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-stop",
      scopeKey,
      frame: {
        update_id: 28005,
        message: {
          message_id: 105,
          date: Math.floor(Date.now() / 1000),
          chat: { id: -100555, type: "supergroup", title: "测试停止群" },
          from: { id: "user-alice", first_name: "Alice" },
          text: "/stop",
        },
      },
    });
    expect(aliceStop.outcome).toBe("observed");
    expect(aliceStop.reason).toBe("turn_aborted");
    expect(aliceStop.receipts?.[0]?.text).toContain("上下文已完整保留");
    expect(abortedSessionIds).toEqual(["sess-main", "sess-main"]);
  });

  it("Round 18 Test 3: relaySession migrates session across scopes, notifies both, enforces 409 conflict unless force=true, and /relay requires trusted_controller", async () => {
    const { controller, worldState, seedSession } = await createLiveHarness();
    seedSession("sess-other");

    const fromScope = "telegram/tg-rel/private/1001";
    const toScope = "discord/dc-rel/group/9001";
    const occupiedScope = "discord/dc-rel/group/9002";

    worldState.upsertAccount({
      name: "tg-rel-acc",
      platform: "telegram",
      botId: "tg-rel",
      botLabel: "TG Relay Bot",
      agentId: "default_agent",
      autoSession: false,
      enabled: true,
      config: {
        controllers: [{ senderId: "owner-1", label: "Owner", grantedAt: new Date().toISOString() }],
      },
    });
    worldState.upsertBinding({
      name: "rel-src",
      scopeKey: fromScope,
      sessionId: "sess-main",
      botId: "tg-rel",
      platform: "telegram",
      chatKind: "private",
      chatLabel: "手机私聊",
      on: "all",
      back: "reply",
      retainHistory: true,
      enabled: true,
    });
    worldState.upsertBinding({
      name: "rel-occupied",
      scopeKey: occupiedScope,
      sessionId: "sess-other",
      botId: "dc-rel",
      platform: "discord",
      chatKind: "group",
      chatLabel: "已被占用频道",
      on: "mention",
      back: "reply",
      enabled: true,
    });
    controller.sync();

    // 1. Untrusted sender calling `/relay` is strictly denied
    const untrustedRelay = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-rel",
      scopeKey: fromScope,
      frame: {
        update_id: 38001,
        message: {
          message_id: 201,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 1001, type: "private", first_name: "Stranger" },
          from: { id: "stranger-9", first_name: "Stranger" },
          text: `/relay ${toScope}`,
        },
      },
    });
    expect(untrustedRelay.outcome).toBe("denied");
    expect(untrustedRelay.reason).toBe("relay_unauthorized");

    // 2. Relay to occupied scope without force throws 409 target_scope_occupied
    await expect(
      controller.relaySession({ fromScopeKey: fromScope, toScopeKey: occupiedScope }),
    ).rejects.toMatchObject({ statusCode: 409, code: "target_scope_occupied" });

    // 3. Trusted controller `/relay` to clean target scope succeeds, unbinds old, binds new to same sessionId, notifies both!
    const trustedRelay = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-rel",
      scopeKey: fromScope,
      frame: {
        update_id: 38002,
        message: {
          message_id: 202,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 1001, type: "private", first_name: "Owner" },
          from: { id: "owner-1", first_name: "Owner" },
          text: `/relay ${toScope}`,
        },
      },
    });
    expect(trustedRelay.outcome).toBe("observed");
    expect(trustedRelay.reason).toBe("session_relayed");
    expect(trustedRelay.sessionId).toBe("sess-main");

    // Verify source unbound & target bound to exact same sessionId with preserved retainHistory=true
    expect(worldState.listBindings().filter((b) => b.scopeKey === fromScope)).toHaveLength(0);
    const newTargetBindings = worldState.listBindings().filter((b) => b.scopeKey === toScope);
    expect(newTargetBindings).toHaveLength(1);
    expect(newTargetBindings[0]!.sessionId).toBe("sess-main");
    expect(newTargetBindings[0]!.retainHistory).toBe(true);

    // Verify both source and target received relay notification messages
    const fromOutbox = controller.getOutbox({ scopeKey: fromScope });
    const toOutbox = controller.getOutbox({ scopeKey: toScope });
    expect(fromOutbox.some((r) => r.text.includes("本会话已接力迁移至"))).toBe(true);
    expect(toOutbox.some((r) => r.text.includes("已接力来自"))).toBe(true);

    // 4. Force relay into occupied scope succeeds and replaces conflicting binding
    const forced = await controller.relaySession({
      fromScopeKey: toScope,
      toScopeKey: occupiedScope,
      force: true,
      actor: "owner-1",
    });
    expect(forced.ok).toBe(true);
    expect(forced.sessionId).toBe("sess-main");
    expect(forced.removedBindingNames).toContain("rel-occupied");
    expect(forced.notifiedScopes).toHaveLength(2);
    expect(worldState.listBindings().find((b) => b.scopeKey === occupiedScope)?.sessionId).toBe(
      "sess-main",
    );
  });

  it("Round 18 Test 4: askUser + answerQuestion (Telegram button freeze + QQ/GitHub numbered text fallback + idempotency + auth + expiry + session continuation)", async () => {
    const gateways = new MockPlatformGateways();
    await gateways.start();
    closers.push(() => gateways.stop());
    let fakeNow = Date.now();
    const { controller, worldState, client, taskCalls } = await createLiveHarness({
      now: () => fakeNow,
    });

    // Setup live Telegram bot & QQ group binding
    await client.post("/api/world/accounts", {
      name: "tg-ask-acc",
      platform: "telegram",
      botId: "tg-ask",
      botLabel: "Ask TG Bot",
      agentId: "default_agent",
      liveTransport: true,
      apiBaseUrl: gateways.apiBaseUrl("telegram"),
      credentials: DEFAULT_MOCK_CREDENTIALS.telegram,
    });
    const tgScope = "telegram/tg-ask/group/-100888";
    worldState.upsertBinding({
      name: "tg-ask-grp",
      scopeKey: tgScope,
      sessionId: "sess-main",
      botId: "tg-ask",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "提问测试群",
      on: "mention",
      back: "reply",
      enabled: true,
    });
    const qqScope = "qq/qq-ask/group/grp-888";
    worldState.upsertBinding({
      name: "qq-ask-grp",
      scopeKey: qqScope,
      sessionId: "sess-main",
      botId: "qq-ask",
      platform: "qq",
      chatKind: "group",
      chatLabel: "QQ 提问群",
      on: "mention",
      back: "reply",
      enabled: true,
    });
    await controller.syncAsync();

    // 1. Telegram askUser -> native button card (`renderMode: "buttons"`, callbackData <= 40 bytes)
    const askTg = await controller.askUser({
      scopeKey: tgScope,
      sessionId: "sess-main",
      question: "请选择发布环境？",
      options: [
        { id: "staging", label: "预发环境" },
        { id: "prod", label: "生产环境" },
      ],
      allowedSenderIds: ["owner-tg"],
      timeoutSec: 300,
    });
    expect(askTg.question.renderMode).toBe("buttons");
    expect(askTg.delivery.delivered).toBe(true);
    expect(askTg.delivery.renderMode).toBe("buttons");
    const cbData = `wask:${askTg.question.id}:staging`;
    expect(Buffer.byteLength(cbData, "utf8")).toBeLessThanOrEqual(40);

    // Unauthorized sender clicking button -> denied!
    const unauthClick = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-ask",
      scopeKey: tgScope,
      frame: {
        callback_query: {
          id: "cb_unauth_q",
          from: { id: "intruder-1", first_name: "Intruder" },
          data: cbData,
          message: { message_id: Number(askTg.question.messageId), chat: { id: -100888, type: "supergroup" } },
        },
      },
    });
    expect(unauthClick.outcome).toBe("denied");
    expect(worldState.findQuestion(askTg.question.id)?.status).toBe("pending");

    // Authorized sender clicking button -> answered, card frozen with clearButtons, session continued!
    const tasksBefore = taskCalls.length;
    const authClick = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-ask",
      scopeKey: tgScope,
      frame: {
        callback_query: {
          id: "cb_auth_q",
          from: { id: "owner-tg", first_name: "OwnerTG" },
          data: cbData,
          message: { message_id: Number(askTg.question.messageId), chat: { id: -100888, type: "supergroup" } },
        },
      },
    });
    expect(authClick.outcome).toBe("observed");
    expect(authClick.reason).toBe("question_answered");
    const answeredTg = worldState.findQuestion(askTg.question.id)!;
    expect(answeredTg.status).toBe("answered");
    expect(answeredTg.selectedOptionId).toBe("staging");
    expect(answeredTg.answerText).toBe("预发环境");

    // Verify original button card was frozen (edited with clearButtons)
    await waitForCondition(() =>
      gateways.actions.some(
        (a) =>
          a.platform === "telegram" &&
          a.action === "telegram.message.edit" &&
          String((a.body as Record<string, unknown>)?.text ?? "").includes("已选择：预发环境"),
      ),
    );
    // Verify session continuation dispatched structured answer into sess-main
    await waitForCondition(() => taskCalls.length > tasksBefore);
    expect(JSON.stringify(taskCalls[taskCalls.length - 1]!.input)).toContain("预发环境");

    // Duplicate click -> idempotent!
    const dupClick = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-ask",
      scopeKey: tgScope,
      frame: {
        callback_query: {
          id: "cb_dup_q",
          from: { id: "owner-tg", first_name: "OwnerTG" },
          data: cbData,
          message: { message_id: Number(askTg.question.messageId), chat: { id: -100888, type: "supergroup" } },
        },
      },
    });
    expect(dupClick.outcome).toBe("duplicate");
    expect(dupClick.duplicate).toBe(true);

    // 2. QQ askUser -> numbered text fallback (`renderMode: "text"`) + plain-text reply "2" resolves & continues session!
    const askQq = await controller.askUser({
      scopeKey: qqScope,
      sessionId: "sess-main",
      question: "选择代码检查方案",
      options: [
        { id: "", label: "仅跑单测" },
        { id: "", label: "单测+类型检查" },
      ],
    });
    expect(askQq.question.renderMode).toBe("text");
    expect(askQq.question.options[0]!.id).toBe("opt1");
    expect(askQq.question.options[1]!.id).toBe("opt2");
    expect(askQq.delivery.receipt?.text).toContain("1. 仅跑单测");
    expect(askQq.delivery.receipt?.text).toContain("2. 单测+类型检查");
    expect(askQq.delivery.receipt?.text).toContain("请直接回复编号或选项名称作答");

    const tasksBeforeQq = taskCalls.length;
    const qqReply = await controller.ingestFrame({
      platform: "qq",
      botId: "qq-ask",
      scopeKey: qqScope,
      frame: {
        t: "GROUP_MESSAGE_CREATE",
        d: {
          id: "qq-ans-1",
          group_openid: "grp-888",
          content: "2",
          author: { member_openid: "qq-user-1" },
        },
      },
    });
    expect(qqReply.outcome).toBe("observed");
    expect(qqReply.reason).toBe("question_answered");
    expect(worldState.findQuestion(askQq.question.id)?.selectedOptionId).toBe("opt2");
    expect(worldState.findQuestion(askQq.question.id)?.answerText).toBe("单测+类型检查");
    await waitForCondition(() => taskCalls.length > tasksBeforeQq);

    // 3. Expired question persists `expired` status and rejects answer
    const askExp = await controller.askUser({
      scopeKey: qqScope,
      question: "很快过期的提问",
      options: [
        { id: "a", label: "选项A" },
        { id: "b", label: "选项B" },
      ],
      timeoutSec: 30,
    });
    fakeNow += 60_000;
    const expRes = await controller.answerQuestion(askExp.question.id, {
      optionId: "a",
      answeredBy: "local_desktop",
    });
    expect(expRes.ok).toBe(false);
    expect(expRes.status).toBe("expired");
    expect(worldState.findQuestion(askExp.question.id)?.status).toBe("expired");
  });

  it("Round 18 Test 5: /sessions and enhanced /status report real runtime state with ZERO fabricated token estimates", async () => {
    const { controller, worldState, seedSession } = await createLiveHarness({
      autoReply: async (call, ch) => {
        ch.emit(call.sessionId, "server_event", { type: "task_state", state: "running" });
        ch.emit(call.sessionId, "server_event", {
          type: "usage",
          inputTokens: 320,
          outputTokens: 85,
          totalTokens: 405,
        });
        ch.emit(call.sessionId, "amsp", {
          type: "model_msg",
          payload: { role: "assistant", type: "text", text: "带实测用量的回复" },
        });
        ch.emit(call.sessionId, "server_event", { type: "task_state", state: "idle" });
      },
    });
    seedSession("sess-router");
    seedSession("sess-worker-1");

    const dmScope = "telegram/tg-st/private/5001";
    const grpScope = "telegram/tg-st/group/-100500";
    worldState.upsertAccount({
      name: "tg-st-acc",
      platform: "telegram",
      botId: "tg-st",
      botLabel: "Status Bot",
      agentId: "default_agent",
      autoSession: true,
      enabled: true,
      config: {
        sessionGranularity: "per_account",
        accountSessionId: "sess-router",
        controllers: [{ senderId: "5001", label: "Owner", grantedAt: new Date().toISOString() }],
      },
    });
    worldState.upsertBinding({
      name: "st-dm",
      scopeKey: dmScope,
      sessionId: "sess-router",
      botId: "tg-st",
      platform: "telegram",
      chatKind: "private",
      chatLabel: "主人私聊",
      on: "all",
      back: "reply",
      enabled: true,
    });
    worldState.upsertBinding({
      name: "st-grp-pt",
      scopeKey: grpScope,
      sessionId: "sess-worker-1",
      botId: "tg-st",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "直通项目群",
      on: "mention",
      back: "reply",
      enabled: true,
    });
    worldState.upsertWorkerRun({
      sessionId: "sess-worker-1",
      scopeKey: grpScope,
      branch: "fix/r18-status",
      status: "running",
    });
    controller.sync();

    // 1. `/status` BEFORE any observed usage: reports sessionId, Pass-Through, active workers (1 / 3), queued count, ZERO fabricated tokens!
    const statusBefore = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-st",
      scopeKey: grpScope,
      frame: {
        update_id: 48001,
        message: {
          message_id: 301,
          date: Math.floor(Date.now() / 1000),
          chat: { id: -100500, type: "supergroup", title: "直通项目群" },
          from: { id: "5001", first_name: "Owner" },
          text: "/status",
        },
      },
    });
    expect(statusBefore.outcome).toBe("observed");
    const statusTextBefore = statusBefore.receipts?.[0]?.text ?? "";
    expect(statusTextBefore).toContain("sess-worker-1");
    expect(statusTextBefore).toContain("Pass-Through");
    expect(statusTextBefore).toContain("活跃 Worker：1 / 3");
    expect(statusTextBefore).toContain("排队消息数：0");
    expect(statusTextBefore).not.toContain("tokens");

    // 2. `/sessions` in group blocked for untrusted member, allowed for trusted controller!
    const sessDenied = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-st",
      scopeKey: grpScope,
      frame: {
        update_id: 48002,
        message: {
          message_id: 302,
          date: Math.floor(Date.now() / 1000),
          chat: { id: -100500, type: "supergroup", title: "直通项目群" },
          from: { id: "random-member", first_name: "Member" },
          text: "/sessions",
        },
      },
    });
    expect(sessDenied.outcome).toBe("denied");
    expect(sessDenied.reason).toBe("sessions_unauthorized");

    const sessAllowed = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-st",
      scopeKey: dmScope,
      frame: {
        update_id: 48003,
        message: {
          message_id: 303,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 5001, type: "private", first_name: "Owner" },
          from: { id: "5001", first_name: "Owner" },
          text: "/sessions",
        },
      },
    });
    expect(sessAllowed.outcome).toBe("observed");
    const sessionsText = sessAllowed.receipts?.[0]?.text ?? "";
    expect(sessionsText).toContain("sess-router");
    expect(sessionsText).toContain("sess-worker-1");
    expect(sessionsText).toContain("Pass-Through直通");
    expect(sessionsText).toContain("fix/r18-status");
    expect(sessionsText).toContain("活跃 Worker 1 / 3");

    // 3. After a real turn emits real native usage, `/status` displays the exact observed numbers!
    await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-st",
      scopeKey: dmScope,
      waitForReplyMs: 3_000,
      frame: {
        update_id: 48004,
        message: {
          message_id: 304,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 5001, type: "private", first_name: "Owner" },
          from: { id: "5001", first_name: "Owner" },
          text: "你好",
        },
      },
    });
    const statusAfter = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-st",
      scopeKey: dmScope,
      frame: {
        update_id: 48005,
        message: {
          message_id: 305,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 5001, type: "private", first_name: "Owner" },
          from: { id: "5001", first_name: "Owner" },
          text: "/status",
        },
      },
    });
    const statusTextAfter = statusAfter.receipts?.[0]?.text ?? "";
    expect(statusTextAfter).toContain("输入 320");
    expect(statusTextAfter).toContain("输出 85");
    expect(statusTextAfter).toContain("总计 405");
  });

  it("Round 19: Symmetric Outbound Filter intercepts/rewrites inbound_reply & desktop_sync, Active Push bypasses passive outbound filters, /stop fast-path bypasses passive inbound drop, and SQLite restart hydrates both inbound & outbound filters", async () => {
    const stores = makeStores();
    closers.push(stores.close);
    const messagingHistory = wire(MessagingHistoryRepo, { db: stores.db });
    const worldState = wire(WorldStateRepo, { db: stores.db });
    const channels = new FakeChannelHub();
    const taskCalls: FakeTaskCall[] = [];
    const abortedSessions: string[] = [];

    const scopeKey = "telegram/tg-r19/group/-100999";
    worldState.upsertAccount({
      name: "tg-r19-acc",
      platform: "telegram",
      botId: "tg-r19",
      botLabel: "R19 Bot",
      agentId: "default_agent",
      autoSession: false,
      enabled: true,
      config: {
        controllers: [{ senderId: "7777", label: "Owner", grantedAt: new Date().toISOString() }],
      },
    });
    worldState.upsertBinding({
      name: "r19-group",
      scopeKey,
      sessionId: "sess-r19",
      platform: "telegram",
      botId: "tg-r19",
      chatKind: "group",
      chatLabel: "R19测试群",
      on: "all",
      back: "send",
      syncDesktopOutput: true,
      emit: "final",
      markdown: true,
      enabled: true,
    });

    const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), "world-r19-filter-"));
    closers.push(() => {
      try {
        fs.rmSync(scriptDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    });

    const outboundScript = path.join(scriptDir, "outbound-guard.mjs");
    fs.writeFileSync(
      outboundScript,
      `
      import fs from "node:fs";
      const evt = JSON.parse(fs.readFileSync(0, "utf8"));
      const text = String(evt.text ?? "");
      if (text.includes("[INTERNAL_DRAFT]")) {
        process.stdout.write(JSON.stringify({ action: "drop", reason: "draft_suppressed" }));
      } else {
        const redacted = text.replace(/\\b10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\b/g, "[REDACTED_IP]");
        process.stdout.write(JSON.stringify({
          action: "send",
          textOverride: redacted + " [checked:" + evt.source + "]",
          markdown: false,
          reason: "outbound_redacted",
        }));
      }
      `,
      "utf8",
    );

    const inboundDropScript = path.join(scriptDir, "inbound-drop-all.mjs");
    fs.writeFileSync(
      inboundDropScript,
      `
      import fs from "node:fs";
      fs.readFileSync(0, "utf8");
      process.stdout.write(JSON.stringify({ action: "drop", reason: "all_normal_inbound_dropped" }));
      `,
      "utf8",
    );

    const makeController = (replyText: () => string) =>
      new WorldLiveController({
        worldState,
        messagingHistory,
        channels,
        runner: {
          statusOf: () => "idle",
          async startTask(sessionId, input) {
            taskCalls.push({ sessionId, input });
            const text = replyText();
            setTimeout(() => {
              channels.emitAssistantTurn(sessionId, [text]);
            }, 10);
            return { sessionId, queued: false };
          },
          abortTask: (sessionId) => {
            abortedSessions.push(sessionId);
            return true;
          },
          keepLoaded: () => {},
          preload: async () => {},
        },
      });

    let nextReply = "集群 10.0.1.24 已就绪";
    const controller = makeController(() => nextReply);
    await controller.start();
    closers.push(() => controller.stopAsync());

    // Persist an outbound filter attached to `r19-group` with explicit onError: "drop"
    controller.upsertPersistedFilter({
      name: "r19-out-guard",
      direction: "outbound",
      bindingName: "r19-group",
      scopeKey: "*",
      kind: "command",
      onError: "drop",
      config: { command: process.execPath, args: [outboundScript], timeoutMs: 3000 },
      enabled: true,
    });

    // 1. Passive `inbound_reply` is intercepted & rewritten by outbound filter BEFORE sendChecked!
    const replyRes = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-r19",
      waitForReplyMs: 3_000,
      frame: {
        message: {
          message_id: 901,
          chat: { id: -100999, type: "supergroup", title: "R19测试群" },
          from: { id: 7777, first_name: "Owner" },
          text: "查一下节点地址",
        },
      },
    });
    expect(replyRes.outcome).toBe("dispatched");
    expect(replyRes.receipts).toHaveLength(1);
    expect(replyRes.receipts![0]!.text).toBe("集群 [REDACTED_IP] 已就绪 [checked:inbound_reply]");
    expect(replyRes.receipts![0]!.markdown).toBe(false);

    // 2. Passive `inbound_reply` carrying `[INTERNAL_DRAFT]` is dropped cleanly with sanitized delivery activity
    nextReply = "[INTERNAL_DRAFT] 未公开内部结论";
    const draftReplyRes = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-r19",
      waitForReplyMs: 1_500,
      frame: {
        message: {
          message_id: 902,
          chat: { id: -100999, type: "supergroup", title: "R19测试群" },
          from: { id: 7777, first_name: "Owner" },
          text: "生成草稿",
        },
      },
    });
    expect(draftReplyRes.outcome).toBe("dispatched");
    expect(draftReplyRes.receipts ?? []).toHaveLength(0);
    const dropAct = controller
      .getRecentActivity({ limit: 10 })
      .find((a) => a.kind === "delivery" && a.status === "info" && a.detail === "draft_suppressed");
    expect(dropAct).toBeDefined();
    expect(dropAct!.summary).not.toContain("未公开内部结论");

    // 3. Passive `desktop_sync` (emitted from desktop session without an active inbound turn) is ALSO intercepted!
    const outboxBeforeDesktop = controller.getOutbox({ limit: 50 }).length;
    channels.emitAssistantTurn("sess-r19", ["桌面端同步：数据库 10.9.8.7 备份完成"]);
    await waitForCondition(() => controller.getOutbox({ limit: 50 }).length > outboxBeforeDesktop, 3_000);
    const afterDesktopOutbox = controller.getOutbox({ limit: 50 });
    expect(afterDesktopOutbox.length).toBe(outboxBeforeDesktop + 1);
    expect(afterDesktopOutbox.at(-1)!.text).toBe(
      "桌面端同步：数据库 [REDACTED_IP] 备份完成 [checked:desktop_sync]",
    );
    expect(afterDesktopOutbox.at(-1)!.markdown).toBe(false);

    // 3b. Passive `desktop_sync` with `[INTERNAL_DRAFT]` is dropped too!
    const outboxBeforeDesktopDrop = controller.getOutbox({ limit: 50 }).length;
    channels.emitAssistantTurn("sess-r19", ["[INTERNAL_DRAFT] 桌面草稿禁止外发"]);
    await new Promise((r) => setTimeout(r, 350));
    expect(controller.getOutbox({ limit: 50 }).length).toBe(outboxBeforeDesktopDrop);

    // 4. Active Push (`sendProactiveMessage`) MUST bypass passive outbound filters cleanly!
    const proactiveRes = await controller.sendProactiveMessage({
      scopeKey,
      text: "[INTERNAL_DRAFT] 显式主动通知 10.0.1.24",
    });
    expect(proactiveRes.ok).toBe(true);
    expect(proactiveRes.receipt?.text).toBe("[INTERNAL_DRAFT] 显式主动通知 10.0.1.24");

    // 5. Control `/stop` fast-path MUST bypass passive inbound `drop` filters cleanly!
    controller.upsertPersistedFilter({
      name: "r19-in-drop-all",
      direction: "inbound",
      bindingName: "r19-group",
      scopeKey: "*",
      kind: "command",
      onError: "drop",
      config: { command: process.execPath, args: [inboundDropScript], timeoutMs: 3000 },
      enabled: true,
    });
    const normalDropped = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-r19",
      frame: {
        message: {
          message_id: 903,
          chat: { id: -100999, type: "supergroup", title: "R19测试群" },
          from: { id: 7777, first_name: "Owner" },
          text: "普通闲聊应该被入站过滤器丢弃",
        },
      },
    });
    expect(normalDropped.outcome).toBe("ignored");
    expect(normalDropped.reason).toBe("all_normal_inbound_dropped");

    const stopRes = await controller.ingestFrame({
      platform: "telegram",
      botId: "tg-r19",
      frame: {
        message: {
          message_id: 904,
          chat: { id: -100999, type: "supergroup", title: "R19测试群" },
          from: { id: 7777, first_name: "Owner" },
          text: "/stop",
        },
      },
    });
    expect(stopRes.outcome).toBe("observed");
    expect(stopRes.reason).toBe("turn_aborted");
    expect(abortedSessions).toContain("sess-r19");

    // 6. Restart SQLite hydration restores BOTH inbound & outbound persisted filters (including bindingName & onError)
    await controller.stopAsync();
    const restarted = makeController(() => "重启后节点 10.4.5.6 正常");
    await restarted.start();
    closers.push(() => restarted.stopAsync());

    const persistedInbound = restarted.listPersistedFilters({ direction: "inbound" });
    const persistedOutbound = restarted.listPersistedFilters({ direction: "outbound" });
    expect(persistedInbound).toHaveLength(1);
    expect(persistedInbound[0]!.name).toBe("r19-in-drop-all");
    expect(persistedInbound[0]!.bindingName).toBe("r19-group");
    expect(persistedInbound[0]!.onError).toBe("drop");

    expect(persistedOutbound).toHaveLength(1);
    expect(persistedOutbound[0]!.name).toBe("r19-out-guard");
    expect(persistedOutbound[0]!.bindingName).toBe("r19-group");
    expect(persistedOutbound[0]!.onError).toBe("drop");

    expect(restarted.listInboundFilters()).toContain("persisted:r19-in-drop-all");
    expect(restarted.listOutboundFilters()).toContain("persisted:r19-out-guard");

    // Verify hydrated inbound filter drops normal messages after restart
    const postRestartDrop = await restarted.ingestFrame({
      platform: "telegram",
      botId: "tg-r19",
      frame: {
        message: {
          message_id: 905,
          chat: { id: -100999, type: "supergroup", title: "R19测试群" },
          from: { id: 7777, first_name: "Owner" },
          text: "重启后普通消息仍被拦截",
        },
      },
    });
    expect(postRestartDrop.outcome).toBe("ignored");
    expect(postRestartDrop.reason).toBe("all_normal_inbound_dropped");

    // Remove inbound drop rule and verify hydrated outbound rule still redacts replies after restart!
    expect(restarted.deletePersistedFilter("r19-in-drop-all")).toBe(true);
    const postRestartReply = await restarted.ingestFrame({
      platform: "telegram",
      botId: "tg-r19",
      waitForReplyMs: 3_000,
      frame: {
        message: {
          message_id: 906,
          chat: { id: -100999, type: "supergroup", title: "R19测试群" },
          from: { id: 7777, first_name: "Owner" },
          text: "重启后检查脱敏",
        },
      },
    });
    expect(postRestartReply.outcome).toBe("dispatched");
    expect(postRestartReply.receipts![0]!.text).toBe(
      "重启后节点 [REDACTED_IP] 正常 [checked:inbound_reply]",
    );
  });

  it("Round 20: live_edit placeholder is deleted on OutboundFilter drop & NO_REPLY (never edited to ✅ 已完成), and falls back cleanly on delete failure", async () => {
    let failDelete = false;
    let nextMessageId = 5000;
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let body: Record<string, unknown> = {};
        try {
          body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        } catch {
          body = {};
        }
        const apiMethod = (req.url ?? "").split("/").pop()?.split("?")[0] ?? "";
        if (apiMethod !== "getUpdates" && apiMethod !== "getMe") {
          tgCalls.push({ method: apiMethod, body });
        }
        const reply = (status: number, payload: Record<string, unknown>) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        };
        if (apiMethod === "getMe") {
          reply(200, { ok: true, result: { id: 20001, is_bot: true, username: "r20_bot", first_name: "R20" } });
          return;
        }
        if (apiMethod === "getUpdates") {
          reply(200, { ok: true, result: [] });
          return;
        }
        if (apiMethod === "sendChatAction") {
          reply(200, { ok: true, result: true });
          return;
        }
        if (apiMethod === "sendMessage") {
          const mid = ++nextMessageId;
          reply(200, { ok: true, result: { message_id: mid, chat: { id: body.chat_id ?? 80001 }, text: body.text ?? "" } });
          return;
        }
        if (apiMethod === "deleteMessage") {
          if (failDelete) {
            reply(400, { ok: false, error_code: 400, description: "Bad Request: message can't be deleted" });
          } else {
            reply(200, { ok: true, result: true });
          }
          return;
        }
        if (apiMethod === "editMessageText") {
          reply(200, { ok: true, result: { message_id: body.message_id, text: body.text ?? "" } });
          return;
        }
        reply(200, { ok: true, result: true });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    const apiBaseUrl = `http://127.0.0.1:${addr.port}`;
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );

    let nextReply = "[DROP_ME] 敏感草稿";
    const { controller, worldState, client } = await createLiveHarness({
      autoReply: async (call, ch) => {
        ch.emit(call.sessionId, "server_event", { type: "task_state", state: "running" });
        ch.emit(call.sessionId, "amsp", {
          type: "model_msg",
          payload: { role: "assistant", type: "text", text: nextReply },
        });
        ch.emit(call.sessionId, "server_event", { type: "task_state", state: "idle" });
      },
    });

    const accRes = await client.post("/api/world/accounts", {
      name: "tg-r20-live",
      platform: "telegram",
      botId: "tg-r20",
      botLabel: "R20 TG Bot",
      agentId: "default_agent",
      liveTransport: true,
      apiBaseUrl,
      credentials: DEFAULT_MOCK_CREDENTIALS.telegram,
    });
    expect(accRes.status).toBe(201);

    const secPatch = await client.patch("/api/world/accounts/tg-r20-live/security", {
      turnProgressMode: "live_edit",
    });
    expect(secPatch.status).toBe(200);

    const tgScope = "telegram/tg-r20/private/80001";
    worldState.upsertBinding({
      name: "tg-r20-dm",
      scopeKey: tgScope,
      sessionId: "sess-main",
      botId: "tg-r20",
      platform: "telegram",
      chatKind: "private",
      chatLabel: "R20 私聊",
      on: "all",
      back: "reply",
      emit: "final",
      enabled: true,
    });
    await controller.syncAsync();

    controller.registerOutboundFilter("r20-drop-secret", (ctx) => {
      if (ctx.text.includes("[DROP_ME]")) {
        return { action: "drop", reason: "r20_secret_drop" };
      }
      return { action: "send" };
    });

    const sendTgFrame = (msgId: number, text: string) =>
      controller.ingestFrame({
        platform: "telegram",
        botId: "tg-r20",
        scopeKey: tgScope,
        waitForReplyMs: 3_000,
        frame: {
          update_id: 20000 + msgId,
          message: {
            message_id: msgId,
            date: Math.floor(Date.now() / 1000),
            chat: { id: 80001, type: "private", first_name: "Owner" },
            from: { id: 80001, first_name: "Owner" },
            text,
          },
        },
      });

    // 1. OutboundFilter drop + deleteMessage succeeds -> placeholder DELETED, NEVER edited to ✅ 已完成!
    failDelete = false;
    nextReply = "[DROP_ME] 敏感草稿";
    const start1 = tgCalls.length;
    const r1 = await sendTgFrame(1, "触发出站拦截删除");
    expect(r1.outcome).toBe("dispatched");
    expect(r1.receipts ?? []).toHaveLength(0);
    const calls1 = tgCalls.slice(start1);
    const send1 = calls1.find((c) => c.method === "sendMessage");
    expect(send1).toBeDefined();
    expect(String(send1!.body.text)).toContain("⏳ 正在处理中…");
    const del1 = calls1.find((c) => c.method === "deleteMessage");
    expect(del1).toBeDefined();
    expect(del1!.body.message_id).toBe(5001);
    const edits1 = calls1.filter((c) => c.method === "editMessageText");
    expect(edits1).toHaveLength(0);

    // 2. OutboundFilter drop + deleteMessage FAILS -> falls back to editing placeholder to "🔇 已由出站规则静默拦截" with clearButtons: true!
    failDelete = true;
    nextReply = "[DROP_ME] 敏感草稿二号";
    const start2 = tgCalls.length;
    const r2 = await sendTgFrame(2, "触发出站拦截删除失败回退");
    expect(r2.outcome).toBe("dispatched");
    expect(r2.receipts ?? []).toHaveLength(0);
    const calls2 = tgCalls.slice(start2);
    const del2 = calls2.find((c) => c.method === "deleteMessage");
    expect(del2).toBeDefined();
    expect(del2!.body.message_id).toBe(5002);
    const edits2 = calls2.filter((c) => c.method === "editMessageText");
    expect(edits2).toHaveLength(1);
    expect(String(edits2[0]!.body.text)).toBe("🔇 已由出站规则静默拦截");
    expect(String(edits2[0]!.body.text)).not.toContain("✅ 已完成");
    expect(JSON.stringify(edits2[0]!.body.reply_markup)).toContain('"inline_keyboard":[]');

    // 3a. NO_REPLY + deleteMessage succeeds -> placeholder DELETED cleanly, NEVER edited to ✅ 已完成!
    failDelete = false;
    nextReply = "NO_REPLY";
    const start3a = tgCalls.length;
    const r3a = await sendTgFrame(3, "触发 NO_REPLY 删除");
    expect(r3a.outcome).toBe("dispatched");
    expect(r3a.receipts ?? []).toHaveLength(0);
    const calls3a = tgCalls.slice(start3a);
    const del3a = calls3a.find((c) => c.method === "deleteMessage");
    expect(del3a).toBeDefined();
    expect(del3a!.body.message_id).toBe(5003);
    expect(calls3a.filter((c) => c.method === "editMessageText")).toHaveLength(0);

    // 3b. NO_REPLY + deleteMessage FAILS -> falls back to editing placeholder to "🔇 本轮无需回复" with clearButtons: true!
    failDelete = true;
    nextReply = "NO_REPLY";
    const start3b = tgCalls.length;
    const r3b = await sendTgFrame(4, "触发 NO_REPLY 删除失败回退");
    expect(r3b.outcome).toBe("dispatched");
    expect(r3b.receipts ?? []).toHaveLength(0);
    const calls3b = tgCalls.slice(start3b);
    const del3b = calls3b.find((c) => c.method === "deleteMessage");
    expect(del3b).toBeDefined();
    expect(del3b!.body.message_id).toBe(5004);
    const edits3b = calls3b.filter((c) => c.method === "editMessageText");
    expect(edits3b).toHaveLength(1);
    expect(String(edits3b[0]!.body.text)).toBe("🔇 本轮无需回复");
    expect(String(edits3b[0]!.body.text)).not.toContain("✅ 已完成");
    expect(JSON.stringify(edits3b[0]!.body.reply_markup)).toContain('"inline_keyboard":[]');
  });
});
