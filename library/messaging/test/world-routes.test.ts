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
  WorldCompatibilityResult,
  WorldDiagnosticResult,
  WorldExplainResponse,
  WorldOverviewResponse,
  WorldResolveApprovalResponse,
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

  return {
    app,
    client: testClient(app, user),
    messagingHistory,
    worldState,
    messagingRepo: stores.messagingRepo,
    db: stores.db,
  };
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

  it("evaluates Platform/Consumer compatibility on POST /bindings & GET /overview (compatible / degraded / 422 incompatible)", async () => {
    const { client, worldState } = createWorldHarness();

    // 1. Compatible binding (Feishu group mention/reply) -> 201 + compatible
    const okRes = await client.post("/api/world/bindings", {
      name: "fs-compat",
      scopeKey: "feishu/fsbot1/group/oc_compat",
      sessionId: "sess-1",
      botId: "fsbot1",
      platform: "feishu",
      chatKind: "group",
      chatLabel: "飞书兼容群",
      on: "mention",
      back: "reply",
    });
    expect(okRes.status).toBe(201);
    const okBody = (await okRes.json()) as {
      binding: WorldBindingRecord;
      compatibility: WorldCompatibilityResult;
    };
    expect(okBody.compatibility.status).toBe("compatible");
    expect(okBody.binding.compatibility?.status).toBe("compatible");

    // 2. Degraded binding (QQ group proactive send) -> 201 + degraded warning
    const degRes = await client.post("/api/world/bindings", {
      name: "qq-degraded",
      scopeKey: "qq/qqbot1/group/grp_deg",
      sessionId: "sess-1",
      botId: "qqbot1",
      platform: "qq",
      chatKind: "group",
      chatLabel: "QQ 主动提醒群",
      on: "mention",
      back: "send",
    });
    expect(degRes.status).toBe(201);
    const degBody = (await degRes.json()) as {
      binding: WorldBindingRecord;
      compatibility: WorldCompatibilityResult;
    };
    expect(degBody.compatibility.status).toBe("degraded");
    expect(degBody.compatibility.warnings.length).toBeGreaterThan(0);

    // 3. Hard-incompatible binding (board resource kind for penguin-im) -> 422 + ZERO DB write
    const badBoard = await client.post("/api/world/bindings", {
      name: "board-bad",
      scopeKey: "board/b1/board/kanban_42",
      sessionId: "sess-1",
      botId: "b1",
      platform: "board",
      resourceKind: "board",
      chatLabel: "研发看板",
    });
    expect(badBoard.status).toBe(422);
    const badBoardBody = (await badBoard.json()) as {
      error: { code: string; message: string };
      compatibility: WorldCompatibilityResult;
    };
    expect(badBoardBody.compatibility.status).toBe("incompatible");
    expect(badBoardBody.error.code).toBe("invalid_kind");
    expect(badBoardBody.error.message).toMatch(/不支持/);

    // 4. Hard-incompatible required field missing -> 422
    const badField = await client.post("/api/world/bindings", {
      name: "missing-field-bad",
      scopeKey: "qq/qqbot1/group/grp_bad_field",
      sessionId: "sess-1",
      botId: "qqbot1",
      platform: "qq",
      chatKind: "group",
      chatLabel: "缺少必填字段群",
      requiredFields: ["unsupported_custom_meta"],
    });
    expect(badField.status).toBe(422);
    const badFieldBody = (await badField.json()) as {
      error: { code: string; message: string };
      compatibility: WorldCompatibilityResult;
    };
    expect(badFieldBody.compatibility.status).toBe("incompatible");
    expect(badFieldBody.error.code).toBe("missing_required_field");

    // Verify rejected bindings were NOT persisted & overview attaches compatibility to scopes/bindings
    expect(worldState.findBinding("board-bad")).toBeNull();
    expect(worldState.findBinding("missing-field-bad")).toBeNull();
    const ov = (await (await client.get("/api/world/overview")).json()) as WorldOverviewResponse;
    const qqScope = ov.scopes.find((s) => s.scopeKey === "qq/qqbot1/group/grp_deg");
    expect(qqScope?.compatibility?.status).toBe("degraded");
  });

  it("enforces interactionId idempotency, stale_view (409), and already_resolved (409) on /approvals/:id/resolve", async () => {
    const { client } = createWorldHarness();
    const created = await client.post("/api/world/approvals", {
      kind: "file_send",
      title: "发送版本报告",
      summary: "请求发送版本报告到外部群",
      impact: "仅发送当前报告摘要。",
      sourceScopeKey: "feishu/bot1/group/dev",
    });
    expect(created.status).toBe(201);
    const { approval } = (await created.json()) as { approval: WorldApprovalRecord };
    expect(approval.viewVersion).toBe(1);

    // Outdated viewVersion while pending -> 409 stale_view
    const staleWhilePending = await client.post(`/api/world/approvals/${approval.id}/resolve`, {
      decision: "approve",
      viewVersion: 0,
      interactionId: "int-stale-0",
    });
    expect(staleWhilePending.status).toBe(409);
    const staleBody = (await staleWhilePending.json()) as { error: { code: string; message: string } };
    expect(staleBody.error.code).toBe("stale_view");
    expect(staleBody.error.message).toContain("审批视图已过期");

    // First valid resolve with viewVersion=1 & interactionId="int-ok-1" -> 200 accepted (viewVersion bumps to 2)
    const first = await client.post(`/api/world/approvals/${approval.id}/resolve`, {
      decision: "approve",
      viewVersion: 1,
      interactionId: "int-ok-1",
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as WorldResolveApprovalResponse;
    expect(firstBody.duplicate).toBe(false);
    expect(firstBody.approval.status).toBe("approved");
    expect(firstBody.approval.viewVersion).toBe(2);

    // Replay exact same interactionId -> 200 duplicate: true (idempotent!)
    const replay = await client.post(`/api/world/approvals/${approval.id}/resolve`, {
      decision: "approve",
      viewVersion: 1,
      interactionId: "int-ok-1",
    });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as WorldResolveApprovalResponse;
    expect(replayBody.duplicate).toBe(true);
    expect(replayBody.guardStatus).toBe("duplicate");
    expect(replayBody.approval.status).toBe("approved");

    // Outdated viewVersion=1 with a DIFFERENT interactionId -> 409 stale_view
    const staleAfter = await client.post(`/api/world/approvals/${approval.id}/resolve`, {
      decision: "reject",
      viewVersion: 1,
      interactionId: "int-user-2-stale",
    });
    expect(staleAfter.status).toBe(409);
    const staleAfterBody = (await staleAfter.json()) as { error: { code: string; message: string } };
    expect(staleAfterBody.error.code).toBe("stale_view");
    expect(staleAfterBody.error.message).toContain("已批准");

    // Concurrent second user without outdated viewVersion -> 409 already_resolved naming current status
    const concurrent = await client.post(`/api/world/approvals/${approval.id}/resolve`, {
      decision: "reject",
      interactionId: "int-user-2",
    });
    expect(concurrent.status).toBe(409);
    const concurrentBody = (await concurrent.json()) as { error: { code: string; message: string } };
    expect(concurrentBody.error.code).toBe("already_resolved");
    expect(concurrentBody.error.message).toContain("已批准");
  });

  it("supports side-effect-free POST /api/world/runtime/explain even without a mounted controller", async () => {
    const { client } = createWorldHarness();
    await client.post("/api/world/bindings", {
      name: "dc-mention",
      scopeKey: "discord/bot1/group/chan_1",
      sessionId: "sess-1",
      botId: "bot1",
      platform: "discord",
      chatKind: "group",
      chatLabel: "研发频道",
      on: "mention",
      back: "reply",
    });

    const explainRes = await client.post("/api/world/runtime/explain", {
      preset: "plain_group",
      scopeKey: "discord/bot1/group/chan_1",
    });
    expect(explainRes.status).toBe(200);
    const explained = (await explainRes.json()) as WorldExplainResponse;
    expect(explained.sideEffects).toBe(false);
    expect(explained.matches[0]!.decision).toBe("skipped");
    expect(explained.matches[0]!.code).toBe("not_mentioned");
    expect(explained.actions.some((a) => a.name === "reply" && a.available)).toBe(true);
  });

  it("supports staged POST /api/world/accounts/test (missing, malformed Telegram token, healthy) and never leaks secrets", async () => {
    const { client, db } = createWorldHarness();

    // 1. Missing credentials -> error at credential.verify
    const missingRes = await client.post("/api/world/accounts/test", {
      platform: "qq",
      botId: "102030405",
    });
    expect(missingRes.status).toBe(200);
    const missingDiag = (await missingRes.json()) as WorldDiagnosticResult;
    expect(missingDiag.ok).toBe(false);
    expect(missingDiag.status).toBe("error");
    expect(missingDiag.stage).toBe("credential.verify");
    expect(missingDiag.steps).toHaveLength(5);
    expect(missingDiag.steps[0]!.status).toBe("failed");
    expect(missingDiag.steps[1]!.status).toBe("skipped");
    expect(missingDiag.fixHint).toBeTruthy();

    // 2. Malformed Telegram token -> error at credential.verify AND raw secret strictly redacted
    const badTgSecret = "bad_token_secret_987654321";
    const badTgRes = await client.post("/api/world/accounts/test", {
      platform: "telegram",
      botId: "tg-bot-1",
      credentials: { botToken: badTgSecret },
    });
    expect(badTgRes.status).toBe(200);
    const badTgRaw = await badTgRes.text();
    expect(badTgRaw).not.toContain(badTgSecret);
    const badTgDiag = JSON.parse(badTgRaw) as WorldDiagnosticResult;
    expect(badTgDiag.ok).toBe(false);
    expect(badTgDiag.status).toBe("error");
    expect(badTgDiag.stage).toBe("credential.verify");
    expect(badTgDiag.summary).toContain("格式不正确");
    expect(badTgDiag.copyText).not.toContain(badTgSecret);

    // 3. Unified POST /api/world/accounts with credentials + sessionId:
    //    NEVER leaks secret into SQLite world_accounts.config_json or overview, while setting hasCredentials: true
    const realTgToken = "123456789:AAH_SuperSecretTelegramTokenValue_XYZ999";
    const saveRes = await client.post("/api/world/accounts", {
      name: "tg-prod",
      platform: "telegram",
      botId: "123456789",
      botLabel: "生产 TG 机器人",
      agentId: "agent-main",
      autoSession: false,
      sessionId: "sess-1",
      credentials: { botToken: realTgToken },
      config: { selfUsername: "my_prod_bot", botToken: realTgToken },
    });
    expect(saveRes.status).toBe(201);
    const saveRaw = await saveRes.text();
    expect(saveRaw).not.toContain(realTgToken);
    const saveBody = JSON.parse(saveRaw) as {
      account: WorldAccountRecord;
      hasCredentials: boolean;
      diagnostic?: WorldDiagnosticResult;
    };
    expect(saveBody.hasCredentials).toBe(true);
    expect(saveBody.account.config).toEqual({ selfUsername: "my_prod_bot" });
    expect(saveBody.diagnostic?.ok).toBe(true);
    expect(saveBody.diagnostic?.status).toBe("healthy");

    // Verify raw SQLite world_accounts.config_json has ZERO trace of secret
    const dbRow = db
      .prepare("SELECT config_json FROM world_accounts WHERE name = ?")
      .get("tg-prod") as { config_json: string };
    expect(dbRow.config_json).not.toContain(realTgToken);
    expect(JSON.parse(dbRow.config_json)).toEqual({ selfUsername: "my_prod_bot" });

    // 4. Subsequent testAccountConnection with saved credentials -> healthy
    const healthyRes = await client.post("/api/world/accounts/test", {
      platform: "telegram",
      botId: "123456789",
    });
    expect(healthyRes.status).toBe(200);
    const healthyDiag = (await healthyRes.json()) as WorldDiagnosticResult;
    expect(healthyDiag.ok).toBe(true);
    expect(healthyDiag.status).toBe("healthy");
    expect(healthyDiag.steps.every((s) => s.status === "passed")).toBe(true);

    // 5. GET /api/world/overview populates setupGuides, diagnosticsByBot, bot.hasCredentials & bot.lastDiagnostic without leaking secret
    const ovRes = await client.get("/api/world/overview");
    expect(ovRes.status).toBe(200);
    const ovRaw = await ovRes.text();
    expect(ovRaw).not.toContain(realTgToken);
    const ov = JSON.parse(ovRaw) as WorldOverviewResponse;
    expect(ov.setupGuides?.qq?.displayName).toBe("QQ 机器人");
    expect(ov.setupGuides?.feishu?.displayName).toBe("飞书机器人");
    expect(ov.setupGuides?.telegram?.displayName).toBe("Telegram 机器人");
    expect(ov.setupGuides?.discord?.displayName).toBe("Discord 机器人");
    expect(ov.setupGuides?.wechat?.displayName).toBe("微信机器人");
    expect(ov.diagnosticsByBot?.["telegram:123456789"]?.status).toBe("healthy");
    const tgBot = ov.bots.find((b) => b.platform === "telegram" && b.botId === "123456789");
    expect(tgBot?.hasCredentials).toBe(true);
    expect(tgBot?.lastDiagnostic?.status).toBe("healthy");
  });
});
