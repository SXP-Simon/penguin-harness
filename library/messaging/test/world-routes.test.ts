/**
 * World Management HTTP API (`/api/world/...`) integration tests (Contract 2).
 */
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { wire } from "@prismshadow/penguin-core/kernel";
import type { AppEnv } from "@prismshadow/penguin-library-http/app-env";
import { handleError } from "@prismshadow/penguin-library-http/errors";
import { MessagingHistoryRepo } from "../src/repos/messaging-history.js";
import { WorldStateRepo } from "../src/repos/world-state.js";
import { worldRoutes } from "../src/world-routes.js";
import type {
  WorldAccountRecord,
  WorldApprovalRecord,
  WorldBindingRecord,
  WorldOverviewResponse,
  WorldScopeMessagesResponse,
} from "../src/world-vocabulary.js";
import { makeStores, stubBridge, testClient, TestIdentities } from "./routes-helpers.js";

const closers: (() => void)[] = [];
afterEach(() => {
  while (closers.length > 0) closers.pop()!();
});

function createWorldHarness() {
  const stores = makeStores();
  closers.push(stores.close);
  const messagingHistory = wire(MessagingHistoryRepo, { db: stores.db });
  const worldState = wire(WorldStateRepo, { db: stores.db });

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
    }),
  );

  return { app, client: testClient(app, user), messagingHistory, worldState };
}

describe("World Management HTTP API (/api/world/...)", () => {
  it("supports multi-to-many Scope<->Session bindings, overview tree, and opt-in local history query/purge", async () => {
    const { client, messagingHistory } = createWorldHarness();
    const scopeKey = "telegram/bot42/group/-10088/topic/12";

    // Create two bindings on the same scope -> different sessions (many-to-many).
    const r1 = await client.post("/api/world/bindings", {
      name: "tg-release-s1",
      scopeKey,
      sessionId: "session-1",
      botId: "bot42",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "核心研发群",
      topicLabel: "发布频道",
      on: "mention",
      observe: false,
      back: "reply",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: true,
    });
    expect(r1.status).toBe(201);
    const { binding: b1 } = (await r1.json()) as { binding: WorldBindingRecord };
    expect(b1.name).toBe("tg-release-s1");
    expect(b1.retainHistory).toBe(true);

    const r2 = await client.post("/api/world/bindings", {
      name: "tg-release-s2",
      scopeKey,
      sessionId: "session-2",
      botId: "bot42",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "核心研发群",
      topicLabel: "发布频道",
      on: "all",
      observe: true,
      back: "off",
      emit: "each",
      split: true,
      markdown: false,
      retainHistory: true,
    });
    expect(r2.status).toBe(201);

    // Patch binding flags.
    const patched = await client.patch("/api/world/bindings/tg-release-s1", {
      back: "send",
      split: true,
      emit: "each",
    });
    expect(patched.status).toBe(200);
    const { binding: b1Updated } = (await patched.json()) as { binding: WorldBindingRecord };
    expect(b1Updated.back).toBe("send");
    expect(b1Updated.split).toBe(true);
    expect(b1Updated.emit).toBe("each");

    // Append persisted local history for this opted-in scope.
    expect(
      messagingHistory.append({
        scopeKey,
        eventId: "ev-101",
        platform: "telegram",
        senderId: "u-alice",
        senderLabel: "成员 1",
        body: "v2 发布了",
        createdAtMs: Date.now() - 500,
      }),
    ).toBe(true);

    // Overview returns unified bots, scope tree node with both bound sessions, and friendly Chinese copy.
    const ovRes = await client.get("/api/world/overview");
    expect(ovRes.status).toBe(200);
    const overview = (await ovRes.json()) as WorldOverviewResponse;
    expect(overview.bots).toHaveLength(1);
    expect(overview.scopes).toHaveLength(1);
    expect(overview.scopes[0]!.boundSessionIds).toEqual(["session-1", "session-2"]);
    expect(overview.scopes[0]!.capabilities.localHistoryEnabled).toBe(true);
    expect(overview.scopes[0]!.capabilities.localHistoryCount).toBe(1);
    expect(overview.scopes[0]!.capabilities.observeAll).toBe(true);
    expect(overview.scopes[0]!.capabilities.proactiveSend).toBe(true);

    // Query persisted local history via URL-encoded scopeKey.
    const encoded = encodeURIComponent(scopeKey);
    const msgRes = await client.get(`/api/world/scopes/${encoded}/messages?limit=10`);
    expect(msgRes.status).toBe(200);
    const msgBody = (await msgRes.json()) as WorldScopeMessagesResponse;
    expect(msgBody.source).toBe("local_db");
    expect(msgBody.coverage).toBe("partial");
    expect(msgBody.complete).toBe(false);
    expect(msgBody.messages).toHaveLength(1);
    expect(msgBody.messages[0]!.body).toBe("v2 发布了");

    // Purge local history for scope.
    const delMsg = await client.delete(`/api/world/scopes/${encoded}/messages`);
    expect(delMsg.status).toBe(200);
    const afterPurge = (await (await client.get(`/api/world/scopes/${encoded}/messages`)).json()) as WorldScopeMessagesResponse;
    expect(afterPurge.messages).toHaveLength(0);

    // Delete bindings.
    expect((await client.delete("/api/world/bindings/tg-release-s1")).status).toBe(200);
    expect((await client.delete("/api/world/bindings/tg-release-s2")).status).toBe(200);
    expect((await client.delete("/api/world/bindings/missing")).status).toBe(404);
  });

  it("manages Agent-to-Bot account autoSession rules and strips secret fields", async () => {
    const { client } = createWorldHarness();
    const res = await client.post("/api/world/accounts", {
      name: "discord-ops",
      platform: "discord",
      botId: "app_9988",
      botLabel: "Ops 机器人",
      agentId: "agent-ops",
      autoSession: true,
      defaultOn: "mention",
      defaultBack: "reply",
      retainHistory: false,
      config: { guildId: "g-1", botToken: "SHOULD_BE_STRIPPED", appSecret: "NOPE" },
    });
    expect(res.status).toBe(201);
    const { account } = (await res.json()) as { account: WorldAccountRecord };
    expect(account.autoSession).toBe(true);
    expect(account.agentId).toBe("agent-ops");
    expect(account.config).toEqual({ guildId: "g-1" });

    const overview = (await (await client.get("/api/world/overview")).json()) as WorldOverviewResponse;
    expect(overview.accounts).toHaveLength(1);
    expect(overview.bots[0]!.autoSession).toBe(true);
    expect(overview.bots[0]!.agentId).toBe("agent-ops");

    expect((await client.delete("/api/world/accounts/discord-ops")).status).toBe(200);
    expect((await client.delete("/api/world/accounts/discord-ops")).status).toBe(404);
  });

  it("creates, lists, and resolves local visual approvals (approve/reject & conflict on double resolve)", async () => {
    const { client } = createWorldHarness();
    const created = await client.post("/api/world/approvals", {
      kind: "cross_group_share",
      title: "跨群同步发布摘要",
      summary: "请求将「研发群」的发布说明摘要发送到「测试群」",
      impact: "仅发送经过脱敏的 3 行变更要点，不会泄露群成员身份或原始聊天记录。",
      sourceScopeKey: "feishu/bot1/group/dev",
      targetScopeKey: "feishu/bot1/group/qa",
      sessionId: "session-1",
    });
    expect(created.status).toBe(201);
    const { approval } = (await created.json()) as { approval: WorldApprovalRecord };
    expect(approval.status).toBe("pending");
    expect(approval.kindLabel).toBe("跨群信息共享");

    const listRes = await client.get("/api/world/approvals?status=pending");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { approvals: WorldApprovalRecord[]; pendingCount: number };
    expect(listBody.pendingCount).toBe(1);

    const resolveRes = await client.post(`/api/world/approvals/${approval.id}/resolve`, {
      decision: "approve",
      note: "确认无敏感信息，同意发送",
    });
    expect(resolveRes.status).toBe(200);
    const { approval: resolved } = (await resolveRes.json()) as { approval: WorldApprovalRecord };
    expect(resolved.status).toBe("approved");
    expect(resolved.resolvedBy).toBe("owner-1");
    expect(resolved.resolutionNote).toBe("确认无敏感信息，同意发送");

    // Second resolve returns 409 conflict.
    const dup = await client.post(`/api/world/approvals/${approval.id}/resolve`, {
      decision: "reject",
    });
    expect(dup.status).toBe(409);
  });
});
