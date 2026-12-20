/**
 * World Management HTTP API (`/api/world/...`) integration tests (Contract 2).
 */
import { createHmac, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { wire } from "@prismshadow/penguin-core/kernel";
import type { AppEnv } from "@prismshadow/penguin-library-http/app-env";
import { handleError } from "@prismshadow/penguin-library-http/errors";
import { MessagingHistoryRepo } from "../src/repos/messaging-history.js";
import { WorldStateRepo } from "../src/repos/world-state.js";
import { WorldLiveController } from "../src/world-live-controller.js";
import { worldRoutes, worldWebhookRoutes } from "../src/world-routes.js";
import type {
  WorldAccountRecord,
  WorldApprovalRecord,
  WorldAuthChallenge,
  WorldBindingRecord,
  WorldCompatibilityResult,
  WorldCursorRecord,
  WorldDiagnosticResult,
  WorldExplainResponse,
  WorldHookFilterRule,
  WorldInboundFilterRule,
  WorldOneTimeAuthSubmit,
  WorldOverviewResponse,
  WorldPendingOwnerClaim,
  WorldResolveApprovalResponse,
  WorldScopeMessagesResponse,
  WorldWorkerRunRecord,
} from "../src/world-vocabulary.js";
import { DEFAULT_MOCK_CREDENTIALS, MockPlatformGateways } from "./helpers/mock-platform-gateways.js";
import { makeStores, stubBridge, testClient, TestIdentities } from "./routes-helpers.js";

const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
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

  it("populates capabilityMatrix (allowed/locked/unsupported + unlockHint + platform actions), promptExamples, and isolation (independent vs shared) in GET /overview", async () => {
    const { client } = createWorldHarness();

    // 1. QQ group with default mention/reply & retainHistory=false
    await client.post("/api/world/bindings", {
      name: "qq-dev",
      scopeKey: "qq/qq1/group/grp_dev",
      sessionId: "sess-shared-1",
      botId: "qq1",
      platform: "qq",
      chatKind: "group",
      chatLabel: "5 人测试群",
      on: "mention",
      back: "reply",
      retainHistory: false,
    });

    // 2. Feishu group sharing the SAME sessionId -> both should report isolation.mode === "shared"
    await client.post("/api/world/bindings", {
      name: "fs-ops",
      scopeKey: "feishu/fs1/group/oc_ops",
      sessionId: "sess-shared-1",
      botId: "fs1",
      platform: "feishu",
      chatKind: "group",
      chatLabel: "飞书运维群",
      on: "all",
      back: "send",
      retainHistory: true,
    });

    // 3. Discord channel on its own isolated session
    await client.post("/api/world/bindings", {
      name: "dc-indep",
      scopeKey: "discord/dc1/group/ch_indep",
      sessionId: "sess-discord-only",
      botId: "dc1",
      platform: "discord",
      chatKind: "group",
      chatLabel: "Discord 研发频道",
      on: "mention",
      back: "reply",
      retainHistory: false,
    });

    // 4. WeChat group (proactive window locked)
    await client.post("/api/world/bindings", {
      name: "wx-grp",
      scopeKey: "wechat/wx1/group/wx_room",
      sessionId: "sess-wx-only",
      botId: "wx1",
      platform: "wechat",
      chatKind: "group",
      chatLabel: "微信项目群",
      on: "mention",
      back: "reply",
      retainHistory: false,
    });

    // 5. Telegram topic scope
    await client.post("/api/world/bindings", {
      name: "tg-topic",
      scopeKey: "telegram/tg1/group/-10099/topic/7",
      sessionId: "sess-tg-topic",
      botId: "tg1",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "TG 超级群",
      topicLabel: "发布话题",
      on: "mention",
      back: "reply",
      retainHistory: false,
    });

    const ov = (await (await client.get("/api/world/overview")).json()) as WorldOverviewResponse;

    // Setup guides expose capabilityCatalog & promptExamples for all 5 platforms
    for (const p of ["qq", "feishu", "telegram", "discord", "wechat"] as const) {
      expect(ov.setupGuides?.[p]?.capabilityCatalog?.length).toBeGreaterThanOrEqual(4);
      expect(ov.setupGuides?.[p]?.promptExamples?.length).toBeGreaterThanOrEqual(4);
    }

    // QQ capabilityMatrix checks: allowed + locked + unsupported + unlockHint + ttlMs + qq.group.state
    const qqScope = ov.scopes.find((s) => s.scopeKey === "qq/qq1/group/grp_dev")!;
    const qqMatrix = qqScope.capabilityMatrix ?? [];
    const qqReply = qqMatrix.find((i) => i.key === "reply");
    expect(qqReply?.status).toBe("allowed");
    expect(qqReply?.statusLabel).toBe("可用");
    expect(qqReply?.ttlMs).toBeGreaterThan(0);

    const qqSend = qqMatrix.find((i) => i.key === "send");
    expect(qqSend?.status).toBe("locked");
    expect(qqSend?.statusLabel).toBe("未开通");
    expect(qqSend?.unlockHint).toBeTruthy();

    const qqHistory = qqMatrix.find((i) => i.key === "local_history");
    expect(qqHistory?.status).toBe("locked");
    expect(qqHistory?.unlockHint).toContain("在「本机记录」打开开关即可记录");

    const qqTopic = qqMatrix.find((i) => i.key === "topic");
    expect(qqTopic?.status).toBe("unsupported");
    expect(qqTopic?.statusLabel).toBe("平台不支持");

    const qqGroupState = qqMatrix.find((i) => i.key === "qq.group.state");
    expect(qqGroupState?.status).toBe("allowed");
    expect(qqGroupState?.category).toBe("platform");

    // Prompt examples customized with chatLabel
    expect(qqScope.promptExamples?.length).toBeGreaterThanOrEqual(4);
    expect(qqScope.promptExamples!.some((p) => p.prompt.includes("「5 人测试群」"))).toBe(true);

    // Feishu capabilityMatrix: send allowed, local_history allowed, reaction.add platform capability
    const fsScope = ov.scopes.find((s) => s.scopeKey === "feishu/fs1/group/oc_ops")!;
    expect(fsScope.capabilityMatrix?.find((i) => i.key === "send")?.status).toBe("allowed");
    expect(fsScope.capabilityMatrix?.find((i) => i.key === "local_history")?.status).toBe("allowed");
    expect(fsScope.capabilityMatrix?.find((i) => i.key === "reaction.add")?.status).toBe("allowed");

    // Discord capabilityMatrix: interaction.created + discord.defer (3000ms)
    const dcScope = ov.scopes.find((s) => s.scopeKey === "discord/dc1/group/ch_indep")!;
    expect(dcScope.capabilityMatrix?.find((i) => i.key === "interaction.created")?.status).toBe("allowed");
    const dcDefer = dcScope.capabilityMatrix?.find((i) => i.key === "discord.defer");
    expect(dcDefer?.status).toBe("allowed");
    expect(dcDefer?.ttlMs).toBe(3_000);

    // Telegram topic capability allowed & mentions topicLabel
    const tgScope = ov.scopes.find((s) => s.scopeKey === "telegram/tg1/group/-10099/topic/7")!;
    const tgTopic = tgScope.capabilityMatrix?.find((i) => i.key === "topic");
    expect(tgTopic?.status).toBe("allowed");
    expect(tgTopic?.reason).toContain("发布话题");

    // WeChat proactive window locked with ttlMs + wechat.window platform action
    const wxScope = ov.scopes.find((s) => s.scopeKey === "wechat/wx1/group/wx_room")!;
    expect(wxScope.capabilityMatrix?.find((i) => i.key === "send")?.status).toBe("locked");
    expect(wxScope.capabilityMatrix?.find((i) => i.key === "wechat.window")?.status).toBe("allowed");

    // Isolation checks: qq-dev & fs-ops share sess-shared-1 -> shared; dc-indep -> independent
    expect(qqScope.isolation?.mode).toBe("shared");
    expect(qqScope.isolation?.label).toBe("与 1 个群共享上下文");
    expect(qqScope.isolation?.sharedWith).toHaveLength(1);
    expect(qqScope.isolation?.sharedWith[0]!.scopeKey).toBe("feishu/fs1/group/oc_ops");
    expect(qqScope.isolation?.summary).toContain("飞书运维群");

    expect(fsScope.isolation?.mode).toBe("shared");
    expect(fsScope.isolation?.sharedWith[0]!.scopeKey).toBe("qq/qq1/group/grp_dev");

    expect(dcScope.isolation?.mode).toBe("independent");
    expect(dcScope.isolation?.label).toBe("独立对话（不串群）");
    expect(dcScope.isolation?.sharedWith).toEqual([]);

    // Bindings also carry isolation info
    const qqBinding = ov.bindings.find((b) => b.name === "qq-dev");
    const dcBinding = ov.bindings.find((b) => b.name === "dc-indep");
    expect(qqBinding?.isolation?.mode).toBe("shared");
    expect(dcBinding?.isolation?.mode).toBe("independent");
  });

  it("supports POST /scopes/:scopeKey/split-independent, POST /scopes/:scopeKey/request-share, and GET /runtime/activity fallback", async () => {
    const { client } = createWorldHarness();

    await client.post("/api/world/bindings", {
      name: "grp-a",
      scopeKey: "qq/bot1/group/g_a",
      sessionId: "sess-common",
      botId: "bot1",
      platform: "qq",
      chatKind: "group",
      chatLabel: "研发群 A",
    });
    await client.post("/api/world/bindings", {
      name: "grp-b",
      scopeKey: "qq/bot1/group/g_b",
      sessionId: "sess-common",
      botId: "bot1",
      platform: "qq",
      chatKind: "group",
      chatLabel: "测试群 B",
    });
    await client.post("/api/world/bindings", {
      name: "dm-owner",
      scopeKey: "qq/bot1/private/u_owner",
      sessionId: "sess-dm",
      botId: "bot1",
      platform: "qq",
      chatKind: "private",
      chatLabel: "主人私聊",
    });

    // Split grp-a into independent session -> flips both grp-a and grp-b from shared -> independent!
    const splitRes = await client.post(
      `/api/world/scopes/${encodeURIComponent("qq/bot1/group/g_a")}/split-independent`,
      {},
    );
    expect(splitRes.status).toBe(200);
    const splitBody = (await splitRes.json()) as {
      binding: WorldBindingRecord;
      newSessionId: string;
      previousSessionId: string;
      summary: string;
    };
    expect(splitBody.previousSessionId).toBe("sess-common");
    expect(splitBody.newSessionId).not.toBe("sess-common");
    expect(splitBody.binding.sessionId).toBe(splitBody.newSessionId);
    expect(splitBody.summary).toContain("研发群 A");

    const ovAfterSplit = (await (await client.get("/api/world/overview")).json()) as WorldOverviewResponse;
    expect(ovAfterSplit.scopes.find((s) => s.scopeKey === "qq/bot1/group/g_a")?.isolation?.mode).toBe("independent");
    expect(ovAfterSplit.scopes.find((s) => s.scopeKey === "qq/bot1/group/g_b")?.isolation?.mode).toBe("independent");

    // 404 when splitting an unbound scope
    const missingSplit = await client.post(
      `/api/world/scopes/${encodeURIComponent("qq/bot1/group/nope")}/split-independent`,
      {},
    );
    expect(missingSplit.status).toBe(404);

    // 400 when requesting cross-group share on a private DM
    const dmShare = await client.post(
      `/api/world/scopes/${encodeURIComponent("qq/bot1/private/u_owner")}/request-share`,
      {},
    );
    expect(dmShare.status).toBe(400);

    // 201 when requesting cross-group share between grp-a and grp-b
    const shareRes = await client.post(
      `/api/world/scopes/${encodeURIComponent("qq/bot1/group/g_a")}/request-share`,
      { targetScopeKey: "qq/bot1/group/g_b" },
    );
    expect(shareRes.status).toBe(201);
    const { approval } = (await shareRes.json()) as { approval: WorldApprovalRecord };
    expect(approval.kind).toBe("cross_group_share");
    expect(approval.status).toBe("pending");
    expect(approval.sourceScopeKey).toBe("qq/bot1/group/g_a");
    expect(approval.targetScopeKey).toBe("qq/bot1/group/g_b");
    expect(approval.payload.sourceBindingName).toBe("grp-a");
    expect(approval.payload.targetBindingName).toBe("grp-b");

    // GET /api/world/runtime/activity returns clean empty list in controller-less route mode
    const actRes = await client.get("/api/world/runtime/activity?limit=10");
    expect(actRes.status).toBe(200);
    const actBody = (await actRes.json()) as { activities: unknown[]; count: number };
    expect(actBody.activities).toEqual([]);
    expect(actBody.count).toBe(0);
  });

  it("supports liveProbe on POST /accounts/test, remote history on GET /scopes/:scopeKey/messages, POST /runtime/action, and zero secret leakage", async () => {
    const gateways = new MockPlatformGateways();
    await gateways.start();
    closers.push(() => gateways.stop());

    const stores = makeStores();
    const messagingHistory = wire(MessagingHistoryRepo, { db: stores.db });
    const worldState = wire(WorldStateRepo, { db: stores.db });
    const controller = new WorldLiveController({
      worldState,
      messagingHistory,
      runner: {
        statusOf: () => "idle",
        startTask: async (sessionId) => ({ sessionId, queued: false }),
        keepLoaded: () => {},
        preload: async () => {},
      },
      channels: {
        get: () => ({ subscribe: () => () => {} }),
      },
    });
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
    const client = testClient(app, user);

    // 1. POST /accounts/test with liveProbe=true (valid & invalid) — ZERO secret leak
    const liveOk = await client.post("/api/world/accounts/test", {
      platform: "telegram",
      botId: "90001",
      credentials: { botToken: DEFAULT_MOCK_CREDENTIALS.telegram.botToken },
      liveProbe: true,
      apiBaseUrl: gateways.apiBaseUrl("telegram"),
    });
    expect(liveOk.status).toBe(200);
    const liveOkRaw = await liveOk.text();
    expect(liveOkRaw).not.toContain(DEFAULT_MOCK_CREDENTIALS.telegram.botToken);
    const liveOkDiag = JSON.parse(liveOkRaw) as WorldDiagnosticResult;
    expect(liveOkDiag.ok).toBe(true);
    expect(liveOkDiag.probeMode).toBe("live");
    expect(liveOkDiag.identityLabel).toContain("penguin_tg_bot");

    const badSecret = "90001:WRONG_TG_SECRET_LEAK_CHECK";
    const liveBad = await client.post("/api/world/accounts/test", {
      platform: "telegram",
      botId: "90001",
      credentials: { botToken: badSecret },
      liveProbe: true,
      apiBaseUrl: gateways.apiBaseUrl("telegram"),
    });
    expect(liveBad.status).toBe(200);
    const liveBadRaw = await liveBad.text();
    expect(liveBadRaw).not.toContain(badSecret);
    const liveBadDiag = JSON.parse(liveBadRaw) as WorldDiagnosticResult;
    expect(liveBadDiag.ok).toBe(false);
    expect(liveBadDiag.probeMode).toBe("live");

    // 2. POST /accounts with liveTransport + credentials -> GET /overview exposes transport status with ZERO secret leak
    const fsBotId = DEFAULT_MOCK_CREDENTIALS.feishu.appId;
    const fsChatId = "oc_route_remote_1";
    const fsScope = `feishu/${fsBotId}/group/${fsChatId}`;
    gateways.seedFeishuHistory(fsChatId, [
      {
        message_id: "om_route_h1",
        create_time: String(Date.now() - 2_000),
        sender: { id: "ou_tester", sender_type: "user" },
        msg_type: "text",
        body: { content: JSON.stringify({ text: "HTTP 路由远端历史测试消息" }) },
      },
    ]);

    const saveRes = await client.post("/api/world/accounts", {
      name: "fs-route-live",
      platform: "feishu",
      botId: fsBotId,
      botLabel: "飞书路由实网助手",
      agentId: "agent-main",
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
      runDiagnostic: true,
    });
    expect(saveRes.status).toBe(201);
    const saveRaw = await saveRes.text();
    expect(saveRaw).not.toContain(DEFAULT_MOCK_CREDENTIALS.feishu.appSecret);

    // Wait briefly for Feishu WS handshake
    const deadline = Date.now() + 5_000;
    while (
      Date.now() < deadline &&
      controller.getTransportStatus("feishu", fsBotId).state !== "connected"
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(controller.getTransportStatus("feishu", fsBotId).state).toBe("connected");

    await client.post("/api/world/bindings", {
      name: "fs-route-bind",
      scopeKey: fsScope,
      sessionId: "sess-route-1",
      botId: fsBotId,
      platform: "feishu",
      chatKind: "group",
      chatLabel: "飞书路由群",
      retainHistory: false,
    });

    const ovRes = await client.get("/api/world/overview");
    expect(ovRes.status).toBe(200);
    const ovRaw = await ovRes.text();
    expect(ovRaw).not.toContain(DEFAULT_MOCK_CREDENTIALS.feishu.appSecret);
    const ov = JSON.parse(ovRaw) as WorldOverviewResponse;
    const fsBot = ov.bots.find((b) => b.platform === "feishu" && b.botId === fsBotId);
    expect(fsBot?.transportMode).toBe("live");
    expect(fsBot?.transportState).toBe("connected");
    expect(fsBot?.hasCredentials).toBe(true);

    // 3. GET /scopes/:scopeKey/messages returns remote Feishu history (source: "remote")
    const histRes = await client.get(`/api/world/scopes/${encodeURIComponent(fsScope)}/messages?limit=10`);
    expect(histRes.status).toBe(200);
    const hist = (await histRes.json()) as WorldScopeMessagesResponse;
    expect(hist.source).toBe("remote");
    expect(hist.sourceLabel).toBe("平台远端历史");
    expect(hist.coverage).toBe("remote_recent");
    expect(hist.messages).toHaveLength(1);
    expect(hist.messages[0]!.body).toContain("HTTP 路由远端历史测试消息");

    // 4. POST /runtime/action executes allowed live action, refuses unsupported action, and 400s on invalid input
    const actOk = await client.post("/api/world/runtime/action", {
      scopeKey: fsScope,
      action: "feishu.card.update",
      eventId: "om_route_h1",
      args: { markdown: "**已更新卡片**" },
    });
    expect(actOk.status).toBe(200);
    const actOkBody = (await actOk.json()) as { ok: boolean; status: string; viaTransport: boolean };
    expect(actOkBody.ok).toBe(true);
    expect(actOkBody.status).toBe("allowed");
    expect(actOkBody.viaTransport).toBe(true);

    const actUnsupported = await client.post("/api/world/runtime/action", {
      scopeKey: fsScope,
      action: "qq.group.state",
    });
    expect(actUnsupported.status).toBe(200);
    const actUnsupportedBody = (await actUnsupported.json()) as { ok: boolean; status: string; unlockHint?: string };
    expect(actUnsupportedBody.ok).toBe(false);
    expect(actUnsupportedBody.status).toBe("unsupported");

    const actBad = await client.post("/api/world/runtime/action", {
      scopeKey: fsScope,
      action: "reaction.add",
      args: ["not-an-object"],
    });
    expect(actBad.status).toBe(400);

    // 5. POST /runtime/send delegates to sendProactiveMessage (enforces allowProactiveTool & sendChecked!)
    const sendOk = await client.post("/api/world/runtime/send", {
      scopeKey: fsScope,
      text: "CLI 主动外发测试消息",
      markdown: true,
    });
    expect(sendOk.status).toBe(200);
    const sendOkRaw = await sendOk.text();
    expect(sendOkRaw).not.toContain(DEFAULT_MOCK_CREDENTIALS.feishu.appSecret);
    const sendOkBody = JSON.parse(sendOkRaw) as {
      ok: boolean;
      receipt?: { id: string; text: string };
      delivery?: { state: string };
    };
    expect(sendOkBody.ok).toBe(true);
    expect(sendOkBody.receipt?.text).toContain("CLI 主动外发测试消息");
    expect(sendOkBody.delivery?.state).toBe("delivered");

    // Target drift check via POST /runtime/send
    const sendDrift = await client.post("/api/world/runtime/send", {
      scopeKey: fsScope,
      text: "漂移拦截测试",
      simulateTargetDrift: "scope",
    });
    expect(sendDrift.status).toBe(200);
    const sendDriftBody = (await sendDrift.json()) as { ok: boolean; code?: string };
    expect(sendDriftBody.ok).toBe(false);
    expect(sendDriftBody.code).toBe("blocked_target_changed");

    // Turning off allowProactiveTool blocks POST /runtime/send with proactive_tool_disabled
    await client.patch("/api/world/bindings/fs-route-bind", { allowProactiveTool: false });
    const sendDisabled = await client.post("/api/world/runtime/send", {
      scopeKey: fsScope,
      text: "关闭主动开关后应被拦截",
    });
    expect(sendDisabled.status).toBe(200);
    const sendDisabledBody = (await sendDisabled.json()) as { ok: boolean; code?: string };
    expect(sendDisabledBody.ok).toBe(false);
    expect(sendDisabledBody.code).toBe("proactive_tool_disabled");

    // 6. Round 11: Discord POST /accounts/test & POST /accounts accept Bot Token WITHOUT optional botId/applicationId
    const fakeDiscordId = "1380578081592442992";
    const fakeDiscordToken = `${Buffer.from(fakeDiscordId, "utf8").toString("base64")}.X1y2Z3.fakeHmacSignature999`;
    const dcTestNoId = await client.post("/api/world/accounts/test", {
      platform: "discord",
      botLabel: "Lolouch · Vi · Britiania",
      credentials: { botToken: fakeDiscordToken },
      liveProbe: false,
    });
    expect(dcTestNoId.status).toBe(200);
    const dcTestNoIdBody = (await dcTestNoId.json()) as { botId: string; platform: string };
    expect(dcTestNoIdBody.platform).toBe("discord");
    expect(dcTestNoIdBody.botId).toBe(fakeDiscordId);

    const dcCreateNoId = await client.post("/api/world/accounts", {
      platform: "discord",
      agentId: "default_agent",
      botLabel: "Lolouch · Vi · Britiania",
      credentials: { botToken: fakeDiscordToken },
      config: { liveTransport: false },
    });
    expect(dcCreateNoId.status).toBe(201);
    const dcCreateNoIdBody = (await dcCreateNoId.json()) as {
      account: { botId: string; platform: string };
    };
    expect(dcCreateNoIdBody.account.platform).toBe("discord");
    expect(dcCreateNoIdBody.account.botId).toBe(fakeDiscordId);

    // 7. Round 13: GitHub account creation derives botId from appId, preserves non-secret metadata,
    //    NEVER persists/echoes privateKeyPem, and PATCH /accounts/:name/granularity updates overview!
    const fakePem = "-----BEGIN RSA PRIVATE KEY-----\nMIIE_FAKE_SECRET_PEM_LINE\n-----END RSA PRIVATE KEY-----";
    const ghCreateRes = await client.post("/api/world/accounts", {
      name: "gh-app-main",
      platform: "github",
      agentId: "agent-gh",
      botLabel: "GitHub 审查助手",
      sessionGranularity: "per_channel",
      credentials: {
        appId: "789012",
        installationId: "345678",
        privateKeyPem: fakePem,
        repos: ["octocat/penguin", "octocat/world-im"],
      },
      config: { liveTransport: false },
    });
    expect(ghCreateRes.status).toBe(201);
    const ghRaw = await ghCreateRes.text();
    expect(ghRaw).not.toContain("MIIE_FAKE_SECRET_PEM_LINE");
    expect(ghRaw).not.toContain("BEGIN RSA PRIVATE KEY");
    const ghBody = JSON.parse(ghRaw) as {
      account: { botId: string; platform: string; config: Record<string, unknown> };
      hasCredentials: boolean;
    };
    expect(ghBody.account.platform).toBe("github");
    expect(ghBody.account.botId).toBe("789012");
    expect(ghBody.hasCredentials).toBe(true);
    expect(ghBody.account.config.installationId).toBe("345678");
    expect(ghBody.account.config.repos).toEqual(["octocat/penguin", "octocat/world-im"]);
    expect(ghBody.account.config.privateKeyPem).toBeUndefined();

    const granPatch = await client.patch("/api/world/accounts/gh-app-main/granularity", {
      sessionGranularity: "per_account",
    });
    expect(granPatch.status).toBe(200);
    const granBody = (await granPatch.json()) as { ok: boolean; sessionGranularity: string };
    expect(granBody.ok).toBe(true);
    expect(granBody.sessionGranularity).toBe("per_account");

    const ovAfterGh = (await (await client.get("/api/world/overview")).json()) as WorldOverviewResponse;
    const ghBot = ovAfterGh.bots.find((b) => b.platform === "github" && b.botId === "789012");
    expect(ghBot?.sessionGranularity).toBe("per_account");
    expect(ghBot?.platformLabel).toBe("GitHub");

    // 8. Round 14: POST /api/world/approvals/github-pr-merge & POST /api/world/approvals (github_pr_merge)
    const prMergeRes = await client.post("/api/world/approvals/github-pr-merge", {
      scopeKey: "github/789012/repo/octocat/penguin/pr/55",
      mergeMethod: "squash",
      commitTitle: "feat: ship round 14",
      reason: "所有 CI 均通过",
    });
    expect(prMergeRes.status).toBe(201);
    const prMergeBody = (await prMergeRes.json()) as { approval: WorldApprovalRecord };
    expect(prMergeBody.approval.kind).toBe("github_pr_merge");
    expect(prMergeBody.approval.kindLabel).toBe("合并 GitHub PR");
    expect(prMergeBody.approval.status).toBe("pending");
    expect(prMergeBody.approval.payload.mergeMethod).toBe("squash");
    expect(prMergeBody.approval.payload.prNumber).toBe(55);

    const badScopeRes = await client.post("/api/world/approvals/github-pr-merge", {
      scopeKey: "github/789012/repo/octocat/penguin/discussion/9",
    });
    expect(badScopeRes.status).toBe(400);

    const badMethodRes = await client.post("/api/world/approvals/github-pr-merge", {
      scopeKey: "github/789012/repo/octocat/penguin/pr/55",
      mergeMethod: "fast-forward",
    });
    expect(badMethodRes.status).toBe(400);

    const genericPrApproval = await client.post("/api/world/approvals", {
      kind: "github_pr_merge",
      title: "合并 PR #56",
      summary: "合并测试 PR",
      impact: "合并到 main 分支",
      sourceScopeKey: "github/789012/repo/octocat/penguin/pr/56",
    });
    expect(genericPrApproval.status).toBe(201);
  });

  it("Round 15: supports cursor CRUD, sinceSeq/beforeSeq message pagination, auth/owner-claim routes, guide route, and overview cursors/pendingOwners/isPassThrough", async () => {
    const { client, messagingHistory, worldState } = createWorldHarness();
    const scopeKey = "github/6296498/repo/SXP-Simon/world-sandbox-test/pr/2";

    // Seed per_account Router account with accountSessionId + exact Worker binding (Pass-Through)
    worldState.upsertAccount({
      name: "gh-r15-acc",
      platform: "github",
      botId: "6296498",
      botLabel: "GitHub Router",
      agentId: "agent-gh",
      autoSession: true,
      defaultOn: "all",
      defaultBack: "reply",
      retainHistory: true,
      enabled: true,
      config: {
        sessionGranularity: "per_account",
        accountSessionId: "sess-router-main",
      },
    });
    worldState.upsertBinding({
      name: "worker-pr-2",
      scopeKey,
      sessionId: "sess-worker-pr2",
      botId: "6296498",
      platform: "github",
      chatKind: "group",
      chatLabel: "SXP-Simon/world-sandbox-test",
      topicLabel: "#2",
      on: "all",
      back: "reply",
      retainHistory: true,
      enabled: true,
    });
    messagingHistory.setPolicy(scopeKey, { retain: true });
    const baseMs = Date.now() - 5_000;
    messagingHistory.append({
      scopeKey,
      eventId: "ev-1",
      platform: "github",
      senderId: "alice",
      body: "first comment",
      createdAtMs: baseMs + 1_000,
    });
    messagingHistory.append({
      scopeKey,
      eventId: "ev-2",
      platform: "github",
      senderId: "bob",
      body: "second comment",
      createdAtMs: baseMs + 2_000,
    });
    messagingHistory.append({
      scopeKey,
      eventId: "ev-3",
      platform: "github",
      senderId: "carol",
      body: "third comment",
      createdAtMs: baseMs + 3_000,
    });

    // 1. Cursor pagination via both /messages?scopeKey=... and /scopes/:scopeKey/messages
    const encoded = encodeURIComponent(scopeKey);
    const allRes = await client.get(`/api/world/scopes/${encoded}/messages?sinceSeq=0&limit=10`);
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as WorldScopeMessagesResponse;
    expect(allBody.messages.map((m) => m.eventId)).toEqual(["ev-1", "ev-2", "ev-3"]);
    expect(allBody.latestSeq).toBe(allBody.messages[2]!.id);

    const sinceAliasRes = await client.get(
      `/api/world/messages?scopeKey=${encoded}&sinceId=${allBody.messages[0]!.id}&limit=10`,
    );
    expect(sinceAliasRes.status).toBe(200);
    const sinceAliasBody = (await sinceAliasRes.json()) as WorldScopeMessagesResponse;
    expect(sinceAliasBody.messages.map((m) => m.eventId)).toEqual(["ev-2", "ev-3"]);

    const beforeRes = await client.get(
      `/api/world/scopes/${encoded}/messages?beforeId=${allBody.messages[2]!.id}&limit=10`,
    );
    expect(beforeRes.status).toBe(200);
    const beforeBody = (await beforeRes.json()) as WorldScopeMessagesResponse;
    expect(beforeBody.messages.map((m) => m.eventId)).toEqual(["ev-1", "ev-2"]);

    // Invalid cursor params return 400
    expect((await client.get(`/api/world/scopes/${encoded}/messages?sinceSeq=-1`)).status).toBe(400);
    expect((await client.get(`/api/world/scopes/${encoded}/messages?beforeSeq=0`)).status).toBe(400);

    // 2. Cursor CRUD (/api/world/cursors)
    const putCur = await client.put("/api/world/cursors", {
      consumer: "pr-poller",
      scopeKey,
      cursorSeq: allBody.messages[1]!.id,
      metadata: { note: "checked" },
    });
    expect(putCur.status).toBe(200);
    const putCurBody = (await putCur.json()) as { cursor: WorldCursorRecord };
    expect(putCurBody.cursor.consumer).toBe("pr-poller");
    expect(putCurBody.cursor.cursorSeq).toBe(allBody.messages[1]!.id);

    const listCur = await client.get(`/api/world/cursors?consumer=pr-poller&scopeKey=${encoded}`);
    expect(listCur.status).toBe(200);
    const listCurBody = (await listCur.json()) as { cursors: WorldCursorRecord[] };
    expect(listCurBody.cursors).toHaveLength(1);
    expect(listCurBody.cursors[0]!.cursorSeq).toBe(allBody.messages[1]!.id);

    // 3. Seed an observed speaker on an ownerless account -> pending owner claim appears in overview & auth routes
    worldState.upsertRecentSpeaker({
      platform: "github",
      botId: "6296498",
      senderId: "SXP-Simon",
      senderLabel: "Simon",
      scopeKey: "github/6296498/private/SXP-Simon",
      chatLabel: "GitHub 私聊",
    });

    const ovRes = await client.get("/api/world/overview");
    expect(ovRes.status).toBe(200);
    const ov = (await ovRes.json()) as WorldOverviewResponse;
    expect(ov.cursors).toHaveLength(1);
    expect(ov.pendingOwners?.some((p) => p.senderId === "SXP-Simon")).toBe(true);
    const pr2Binding = ov.bindings.find((b) => b.name === "worker-pr-2");
    const pr2Node = ov.scopes.find((s) => s.scopeKey === scopeKey);
    expect(pr2Binding?.isPassThrough).toBe(true);
    expect(pr2Node?.isPassThrough).toBe(true);
    expect(pr2Node?.cursors).toHaveLength(1);

    // Delete cursor
    const delCur = await client.delete(`/api/world/cursors?consumer=pr-poller&scopeKey=${encoded}`);
    expect(delCur.status).toBe(200);
    const delCurBody = (await delCur.json()) as { deleted: boolean; consumer: string; scopeKey: string };
    expect(delCurBody.deleted).toBe(true);
    expect(((await (await client.get("/api/world/cursors")).json()) as { cursors: WorldCursorRecord[] }).cursors).toHaveLength(0);

    // 4. Auth status / start / pending-owners / claim-owner / guide
    const authStatusRes = await client.get("/api/world/auth/status");
    expect(authStatusRes.status).toBe(200);
    const authStatus = (await authStatusRes.json()) as {
      accounts: Array<{ name: string; controllerCount: number }>;
      pendingOwners: WorldPendingOwnerClaim[];
      platforms: Array<{ platform: string }>;
    };
    expect(authStatus.accounts.some((a) => a.name === "gh-r15-acc")).toBe(true);
    expect(authStatus.pendingOwners.some((p) => p.senderId === "SXP-Simon")).toBe(true);
    expect(authStatus.platforms).toHaveLength(6);

    const startGhRes = await client.post("/api/world/auth/start", {
      platform: "github",
      serverUrl: "http://127.0.0.1:4096",
    });
    expect(startGhRes.status).toBe(200);
    const startGh = (await startGhRes.json()) as { challenge: WorldAuthChallenge };
    expect(startGh.challenge.kind).toBe("app_key");
    expect(startGh.challenge.cliCommand).toContain("--private-key-path");

    const startQqRes = await client.post("/api/world/auth/start", { platform: "qq" });
    expect(startQqRes.status).toBe(200);
    const startQq = (await startQqRes.json()) as { challenge: WorldAuthChallenge };
    expect(startQq.challenge.kind).toBe("qr_scan");
    expect(startQq.challenge.qrSupported).toBe(true);

    const pendingRes = await client.get("/api/world/auth/pending-owners");
    expect(pendingRes.status).toBe(200);
    const pendingBody = (await pendingRes.json()) as { pendingOwners: WorldPendingOwnerClaim[]; count: number };
    expect(pendingBody.count).toBe(1);

    const claimRes = await client.post("/api/world/auth/claim-owner", {
      platform: "github",
      botId: "6296498",
      senderId: "SXP-Simon",
      label: "Simon",
    });
    expect(claimRes.status).toBe(200);
    const claimBody = (await claimRes.json()) as {
      ok: boolean;
      accountName: string;
      controller: { senderId: string };
      binding?: WorldBindingRecord;
      sessionId?: string;
    };
    expect(claimBody.ok).toBe(true);
    expect(claimBody.controller.senderId).toBe("SXP-Simon");
    expect(claimBody.binding?.chatKind).toBe("private");
    expect(claimBody.sessionId).toBeTruthy();

    // After claiming, pending-owners is empty
    const pendingAfter = (await (await client.get("/api/world/auth/pending-owners")).json()) as { count: number };
    expect(pendingAfter.count).toBe(0);

    // Guide route delegates to getWorldGuideRecipes
    const guideRes = await client.get("/api/world/guide?topic=group_timing");
    expect(guideRes.status).toBe(200);
    const guideBody = (await guideRes.json()) as { topic?: string; modelingDocPath: string; recipes: unknown[] };
    expect(guideBody.topic).toBe("group_timing");
    expect(guideBody.modelingDocPath).toBe("docs/world-product-modeling.md");
    expect(Array.isArray(guideBody.recipes)).toBe(true);
  });

  it("Round 15 runtime HTTP routes: POST /api/world/runtime/send (replyToMessageId) & POST /api/world/runtime/handover (handover + release)", async () => {
    const stores = makeStores();
    closers.push(stores.close);
    const messagingHistory = wire(MessagingHistoryRepo, { db: stores.db });
    const worldState = wire(WorldStateRepo, { db: stores.db });
    let seq = 1;
    const controller = new WorldLiveController({
      worldState,
      messagingHistory,
      runner: {
        statusOf: () => "idle",
        async startTask(sessionId) {
          return { sessionId, queued: false };
        },
        keepLoaded: () => {},
        preload: async () => {},
      },
      channels: {
        get: () => ({ subscribe: () => () => {} }),
      },
      createSession: async (args) => ({
        sessionId: `sess-worker-${seq++}`,
        projectId: args.projectId,
        agentId: args.agentId,
        title: args.title ?? null,
      }),
    });
    await controller.start();
    closers.push(() => controller.stopAsync());

    const identities = new TestIdentities();
    const user = identities.add("owner-r15", true);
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
    const client = testClient(app, user);

    worldState.upsertAccount({
      name: "dc-router",
      platform: "discord",
      botId: "dc-bot-1",
      botLabel: "Discord Router",
      agentId: "agent-main",
      autoSession: true,
      defaultOn: "all",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      config: {
        sessionGranularity: "per_account",
        accountSessionId: "sess-dc-router",
      },
    });
    const threadScope = "discord/dc-bot-1/group/1001/thread/2002";

    // 1. Handover thread to fresh isolated Worker via HTTP
    const handoverRes = await client.post("/api/world/runtime/handover", {
      scopeKey: threadScope,
      action: "handover",
      title: "Thread Worker",
      on: "off",
      back: "off",
    });
    expect(handoverRes.status).toBe(200);
    const handoverBody = (await handoverRes.json()) as {
      ok: boolean;
      action: string;
      sessionId: string;
      isPassThrough: boolean;
      binding: WorldBindingRecord;
    };
    expect(handoverBody.ok).toBe(true);
    expect(handoverBody.action).toBe("handover");
    expect(handoverBody.isPassThrough).toBe(true);
    expect(handoverBody.sessionId).toBe("sess-worker-1");
    expect(handoverBody.binding.back).toBe("off");

    // 2. Explicit origin reply via POST /api/world/runtime/send with replyToMessageId (succeeds even with back: "off")
    const sendRes = await client.post("/api/world/runtime/send", {
      scopeKey: threadScope,
      text: "原路精准回复这条消息",
      replyToMessageId: "dc_orig_msg_99",
    });
    expect(sendRes.status).toBe(200);
    const sendBody = (await sendRes.json()) as { ok: boolean; receipt?: { replyToMessageId?: string; text: string } };
    expect(sendBody.ok).toBe(true);
    expect(sendBody.receipt?.replyToMessageId).toBe("dc_orig_msg_99");
    expect(sendBody.receipt?.text).toContain("原路精准回复");

    // 3. Release handover via HTTP -> falls back to Router session
    const releaseRes = await client.post("/api/world/runtime/handover", {
      scopeKey: threadScope,
      action: "release",
    });
    expect(releaseRes.status).toBe(200);
    const releaseBody = (await releaseRes.json()) as {
      ok: boolean;
      action: string;
      isPassThrough: boolean;
      fallbackSessionId?: string;
      removedBindings?: string[];
    };
    expect(releaseBody.ok).toBe(true);
    expect(releaseBody.action).toBe("release");
    expect(releaseBody.isPassThrough).toBe(false);
    expect(releaseBody.fallbackSessionId).toBe("sess-dc-router");
    expect(releaseBody.removedBindings?.length).toBe(1);
  });

  it("Round 16 HTTP routes: /filters CRUD, /runtime/workers, groupJoinPolicy on /accounts & /overview, and /auth/onetime single-use secure flow", async () => {
    const stores = makeStores();
    closers.push(stores.close);
    const messagingHistory = wire(MessagingHistoryRepo, { db: stores.db });
    const worldState = wire(WorldStateRepo, { db: stores.db });
    const controller = new WorldLiveController({
      worldState,
      messagingHistory,
      runner: {
        statusOf: () => "idle",
        async startTask(sessionId) {
          return { sessionId, queued: false };
        },
        keepLoaded: () => {},
        preload: async () => {},
      },
      channels: {
        get: () => ({ subscribe: () => () => {} }),
      },
      createSession: async (args) => ({
        sessionId: "sess-r16-worker-1",
        projectId: args.projectId,
        agentId: args.agentId,
        title: args.title ?? null,
      }),
    });
    await controller.start();
    closers.push(() => controller.stopAsync());

    const identities = new TestIdentities();
    const user = identities.add("owner-r16", true);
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
    const client = testClient(app, user);

    // 1. Account creation with groupJoinPolicy: "discover_only" exposed on overview.bots
    const accRes = await client.post("/api/world/accounts", {
      platform: "telegram",
      botId: "tg-r16-bot",
      botLabel: "R16 机器人",
      agentId: "agent-main",
      autoSession: true,
      groupJoinPolicy: "discover_only",
    });
    expect(accRes.status).toBe(201);
    const accBody = (await accRes.json()) as { account: WorldAccountRecord };
    expect(accBody.account.groupJoinPolicy).toBe("discover_only");

    // 2. Persisted Inbound Filters CRUD (/api/world/filters)
    const createFilterRes = await client.post("/api/world/filters", {
      name: "tg-debounce-r16",
      scopeKey: "telegram/*",
      kind: "debounce",
      config: { windowMs: 2500 },
      enabled: true,
    });
    expect(createFilterRes.status).toBe(201);
    const { filter } = (await createFilterRes.json()) as { filter: WorldInboundFilterRule };
    expect(filter.name).toBe("tg-debounce-r16");
    expect(filter.scopeKey).toBe("telegram/*");
    expect(controller.listInboundFilters()).toContain("persisted:tg-debounce-r16");

    const listFiltersRes = await client.get("/api/world/filters");
    expect(listFiltersRes.status).toBe(200);
    const listFiltersBody = (await listFiltersRes.json()) as { filters: WorldInboundFilterRule[] };
    expect(listFiltersBody.filters).toHaveLength(1);

    // 3. Handover creates worker run visible on /api/world/runtime/workers, /:sessionId, and /overview
    const hoRes = await client.post("/api/world/runtime/handover", {
      scopeKey: "telegram/tg-r16-bot/group/-1001",
      action: "handover",
      title: "R16 Worker",
    });
    expect(hoRes.status).toBe(200);

    const workersRes = await client.get("/api/world/runtime/workers");
    expect(workersRes.status).toBe(200);
    const workersBody = (await workersRes.json()) as { workers: WorldWorkerRunRecord[] };
    expect(workersBody.workers.some((w) => w.sessionId === "sess-r16-worker-1")).toBe(true);

    const singleWorkerRes = await client.get("/api/world/runtime/workers/sess-r16-worker-1");
    expect(singleWorkerRes.status).toBe(200);
    const singleWorkerBody = (await singleWorkerRes.json()) as { worker: WorldWorkerRunRecord };
    expect(singleWorkerBody.worker.sessionId).toBe("sess-r16-worker-1");

    const ovRes = await client.get("/api/world/overview");
    expect(ovRes.status).toBe(200);
    const ov = (await ovRes.json()) as WorldOverviewResponse;
    expect(ov.bots.find((b) => b.botId === "tg-r16-bot")?.groupJoinPolicy).toBe("discover_only");
    expect(ov.filters?.some((f) => f.name === "tg-debounce-r16")).toBe(true);
    expect(ov.workers?.some((w) => w.sessionId === "sess-r16-worker-1")).toBe(true);

    // Delete filter
    const delFilterRes = await client.delete("/api/world/filters/tg-debounce-r16");
    expect(delFilterRes.status).toBe(200);
    const delFilterBody = (await delFilterRes.json()) as { deleted: boolean; name: string };
    expect(delFilterBody.deleted).toBe(true);
    expect(controller.listInboundFilters()).not.toContain("persisted:tg-debounce-r16");

    // 4. One-Time Local Secure Auth Submit Link (/api/world/auth/onetime)
    const createOneTimeRes = await client.post("/api/world/auth/onetime", {
      platform: "telegram",
      serverUrl: "http://127.0.0.1:4096",
    });
    expect(createOneTimeRes.status).toBe(201);
    const { submit } = (await createOneTimeRes.json()) as { submit: WorldOneTimeAuthSubmit };
    expect(submit.platform).toBe("telegram");
    expect(submit.code.length).toBeGreaterThanOrEqual(24);
    expect(submit.url).toBe(`http://127.0.0.1:4096/api/world/auth/onetime/${submit.code}`);
    expect(submit.securityNotice).toContain("保险库");

    const testUserHeader = JSON.stringify(user);
    // GET renders standalone HTML form with password-masked token field & zero secrets
    const formRes = await app.request(`/api/world/auth/onetime/${submit.code}`, {
      method: "GET",
      headers: { "x-test-user": testUserHeader },
    });
    expect(formRes.status).toBe(200);
    const formHtml = await formRes.text();
    expect(formHtml).toContain('type="password"');
    expect(formHtml).toContain('name="botToken"');
    expect(formHtml).toContain("本机凭证保险库");

    // POST submits form-urlencoded credentials once -> saves to vault, enables account, ZERO secret echo
    const secretToken = "55667788:SUPER_SECRET_ONETIME_TOKEN_ABC999";
    const submitRes = await app.request(`/api/world/auth/onetime/${submit.code}`, {
      method: "POST",
      headers: {
        "x-test-user": testUserHeader,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        botToken: secretToken,
        botLabel: "一次性安全接入 Bot",
      }).toString(),
    });
    expect(submitRes.status).toBe(200);
    const submitRawText = await submitRes.text();
    expect(submitRawText).not.toContain(secretToken);
    expect(submitRawText).not.toContain("SUPER_SECRET_ONETIME_TOKEN_ABC999");
    const submitJson = JSON.parse(submitRawText) as {
      ok: boolean;
      platform: string;
      botId: string;
      hasCredentials: boolean;
      diagnostic: WorldDiagnosticResult;
    };
    expect(submitJson.ok).toBe(true);
    expect(submitJson.platform).toBe("telegram");
    expect(submitJson.botId).toBe("55667788");
    expect(submitJson.hasCredentials).toBe(true);
    expect(controller.hasBotCredentials("telegram", "55667788")).toBe(true);

    // Second GET and second POST on the consumed code MUST return 410 Gone!
    const replayGet = await app.request(`/api/world/auth/onetime/${submit.code}`, {
      method: "GET",
      headers: { "x-test-user": testUserHeader },
    });
    expect(replayGet.status).toBe(410);

    const replayPost = await app.request(`/api/world/auth/onetime/${submit.code}`, {
      method: "POST",
      headers: {
        "x-test-user": testUserHeader,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ botToken: secretToken }),
    });
    expect(replayPost.status).toBe(410);
  });

  it("Round 17 HTTP routes: POST /runtime/handover returns 429 on worker_concurrency_limit, /runtime/status exposes queue & worker counters, and /auth/start returns oneTimeUrl", async () => {
    const stores = makeStores();
    const worldState = wire(WorldStateRepo, { db: stores.db });
    const messagingHistory = wire(MessagingHistoryRepo, { db: stores.db });
    const channels = {
      get: () => ({ subscribe: () => () => {} }),
    };
    const runner = {
      statusOf: () => "idle" as const,
      async startTask(sessionId: string) {
        return { sessionId, queued: false };
      },
      keepLoaded: () => {},
      preload: async () => {},
    };
    let seq = 1;
    const controller = new WorldLiveController({
      worldState,
      messagingHistory,
      runner,
      channels,
      maxConcurrentWorkers: 2,
      createSession: async () => ({
        sessionId: `sess-r17-worker-${seq++}`,
        projectId: "proj-r17",
        agentId: "agent-r17",
      }),
    });
    await controller.start();

    const identities = new TestIdentities();
    const user = identities.add("owner-r17", true);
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
    const client = testClient(app, user);

    // 1. GET /api/world/runtime/status exposes queuedDispatchCount, activeWorkerCount, maxConcurrentWorkers
    const status0Res = await client.get("/api/world/runtime/status");
    expect(status0Res.status).toBe(200);
    const status0 = (await status0Res.json()) as {
      queuedDispatchCount: number;
      activeWorkerCount: number;
      maxConcurrentWorkers: number;
    };
    expect(status0.queuedDispatchCount).toBe(0);
    expect(status0.activeWorkerCount).toBe(0);
    expect(status0.maxConcurrentWorkers).toBe(2);

    // 2. POST /api/world/auth/start immediately returns a usable 5-minute oneTimeUrl
    const authStartRes = await client.post("/api/world/auth/start", {
      platform: "discord",
      serverUrl: "http://127.0.0.1:4096",
    });
    expect(authStartRes.status).toBe(200);
    const authStartBody = (await authStartRes.json()) as { challenge: WorldAuthChallenge };
    expect(authStartBody.challenge.oneTimeUrl).toMatch(
      /^http:\/\/127\.0\.0\.1:4096\/api\/world\/auth\/onetime\/[A-Za-z0-9_-]+$/,
    );

    // 3. Fill maxConcurrentWorkers = 2 running workers via HTTP /runtime/handover
    const ho1 = await client.post("/api/world/runtime/handover", {
      scopeKey: "github/gh-r17/repo/acme/app/issue/101",
      action: "handover",
      prompt: "处理 Issue 101",
    });
    expect(ho1.status).toBe(200);
    const ho1Body = (await ho1.json()) as { ok: boolean; sessionId: string };
    expect(ho1Body.ok).toBe(true);

    // Same-scopeKey duplicate handover returns 200 with reusedExisting=true & code=worker_already_running
    const ho1Dup = await client.post("/api/world/runtime/handover", {
      scopeKey: "github/gh-r17/repo/acme/app/issue/101",
      action: "handover",
      prompt: "重复处理 Issue 101",
    });
    expect(ho1Dup.status).toBe(200);
    const ho1DupBody = (await ho1Dup.json()) as {
      ok: boolean;
      reusedExisting: boolean;
      code: string;
      sessionId: string;
    };
    expect(ho1DupBody.ok).toBe(true);
    expect(ho1DupBody.reusedExisting).toBe(true);
    expect(ho1DupBody.code).toBe("worker_already_running");
    expect(ho1DupBody.sessionId).toBe(ho1Body.sessionId);

    const ho2 = await client.post("/api/world/runtime/handover", {
      scopeKey: "github/gh-r17/repo/acme/app/issue/102",
      action: "handover",
      prompt: "处理 Issue 102",
    });
    expect(ho2.status).toBe(200);

    // Verify /runtime/status now reports activeWorkerCount = 2
    const status2 = (await (await client.get("/api/world/runtime/status")).json()) as {
      activeWorkerCount: number;
      maxConcurrentWorkers: number;
    };
    expect(status2.activeWorkerCount).toBe(2);
    expect(status2.maxConcurrentWorkers).toBe(2);

    // 4. 3rd concurrent handover hits global cap and returns HTTP 429 with structured payload!
    const ho3 = await client.post("/api/world/runtime/handover", {
      scopeKey: "github/gh-r17/repo/acme/app/issue/103",
      action: "handover",
      prompt: "处理 Issue 103",
    });
    expect(ho3.status).toBe(429);
    const ho3Body = (await ho3.json()) as {
      ok: boolean;
      code: string;
      activeWorkerCount: number;
      maxConcurrentWorkers: number;
      activeWorkers: WorldWorkerRunRecord[];
      summary: string;
    };
    expect(ho3Body.ok).toBe(false);
    expect(ho3Body.code).toBe("worker_concurrency_limit");
    expect(ho3Body.activeWorkerCount).toBe(2);
    expect(ho3Body.maxConcurrentWorkers).toBe(2);
    expect(ho3Body.activeWorkers).toHaveLength(2);
    expect(ho3Body.summary).toContain("2/2");

    await controller.stopAsync();
    stores.close();
  });

  it("Round 18 HTTP API: /runtime/stop, /runtime/relay, /runtime/ask, /runtime/questions, /runtime/questions/:id/answer, /runtime/sessions, PATCH /accounts/:name/security turnProgressMode, and overview fields", async () => {
    const stores = makeStores();
    const messagingHistory = wire(MessagingHistoryRepo, { db: stores.db });
    const worldState = wire(WorldStateRepo, { db: stores.db });
    const abortedSessions: string[] = [];

    const controller = new WorldLiveController({
      worldState,
      messagingHistory,
      runner: {
        statusOf: () => "idle",
        startTask: async (sessionId) => ({ sessionId, queued: false }),
        keepLoaded: () => {},
        preload: async () => {},
        abortTask: (sessionId) => {
          abortedSessions.push(sessionId);
          return true;
        },
      },
      channels: {
        get: () => ({ subscribe: () => () => {} }),
      },
    });
    await controller.start();

    const identities = new TestIdentities();
    const user = identities.add("owner-r18", true);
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
    const client = testClient(app, user);

    // 1. POST /accounts with turnProgressMode + PATCH /accounts/:name/security updating turnProgressMode
    const accRes = await client.post("/api/world/accounts", {
      name: "tg-r18-http",
      platform: "telegram",
      botId: "tg-r18-http",
      botLabel: "HTTP R18 Bot",
      agentId: "default_agent",
      turnProgressMode: "reaction",
    });
    expect(accRes.status).toBe(201);

    const secRes = await client.patch("/api/world/accounts/tg-r18-http/security", {
      memberToolPolicy: "workspace_readonly",
      turnProgressMode: "live_edit",
    });
    expect(secRes.status).toBe(200);
    const secBody = (await secRes.json()) as {
      ok: boolean;
      memberToolPolicy: string;
      turnProgressMode: string;
    };
    expect(secBody.ok).toBe(true);
    expect(secBody.memberToolPolicy).toBe("workspace_readonly");
    expect(secBody.turnProgressMode).toBe("live_edit");

    // Partial update with only turnProgressMode preserves memberToolPolicy
    const secRes2 = await client.patch("/api/world/accounts/tg-r18-http/security", {
      turnProgressMode: "off",
    });
    expect(secRes2.status).toBe(200);
    const secBody2 = (await secRes2.json()) as {
      memberToolPolicy: string;
      turnProgressMode: string;
    };
    expect(secBody2.memberToolPolicy).toBe("workspace_readonly");
    expect(secBody2.turnProgressMode).toBe("off");

    // 2. Bind two scopes and verify GET /runtime/sessions
    const scopeA = "telegram/tg-r18-http/private/8001";
    const scopeB = "discord/dc-r18-http/group/8002";
    const scopeOccupied = "discord/dc-r18-http/group/8003";
    worldState.upsertBinding({
      name: "r18-a",
      scopeKey: scopeA,
      sessionId: "sess-r18-1",
      botId: "tg-r18-http",
      platform: "telegram",
      chatKind: "private",
      chatLabel: "私聊 A",
      on: "all",
      back: "reply",
      enabled: true,
    });
    worldState.upsertBinding({
      name: "r18-occ",
      scopeKey: scopeOccupied,
      sessionId: "sess-r18-2",
      botId: "dc-r18-http",
      platform: "discord",
      chatKind: "group",
      chatLabel: "频道 C",
      on: "mention",
      back: "reply",
      enabled: true,
    });
    controller.sync();

    const sessRes = await client.get("/api/world/runtime/sessions?accountName=tg-r18-http");
    expect(sessRes.status).toBe(200);
    const sessBody = (await sessRes.json()) as {
      sessions: Array<{ scopeKey: string; sessionId: string; activeTurn: boolean }>;
      activeWorkerCount: number;
      maxConcurrentWorkers: number;
      queuedDispatchCount: number;
    };
    expect(sessBody.sessions).toHaveLength(1);
    expect(sessBody.sessions[0]!.scopeKey).toBe(scopeA);
    expect(sessBody.sessions[0]!.sessionId).toBe("sess-r18-1");
    expect(sessBody.sessions[0]!.activeTurn).toBe(false);

    // 3. POST /runtime/stop calls runner.abortTask
    const stopRes = await client.post("/api/world/runtime/stop", {
      scopeKey: scopeA,
      actor: "owner-r18",
    });
    expect(stopRes.status).toBe(200);
    const stopBody = (await stopRes.json()) as { ok: boolean; sessionId: string; aborted: boolean };
    expect(stopBody.ok).toBe(true);
    expect(stopBody.sessionId).toBe("sess-r18-1");
    expect(stopBody.aborted).toBe(true);
    expect(abortedSessions).toContain("sess-r18-1");

    // 4. POST /runtime/relay: 409 on occupied scope without force, 200 on clean target, 200 with force=true
    const relayConflict = await client.post("/api/world/runtime/relay", {
      fromScopeKey: scopeA,
      toScopeKey: scopeOccupied,
    });
    expect(relayConflict.status).toBe(409);

    const relayOk = await client.post("/api/world/runtime/relay", {
      fromScopeKey: scopeA,
      toScopeKey: scopeB,
      actor: "owner-r18",
    });
    expect(relayOk.status).toBe(200);
    const relayBody = (await relayOk.json()) as {
      ok: boolean;
      sessionId: string;
      notifiedScopes: Array<{ scopeKey: string; delivered: boolean }>;
    };
    expect(relayBody.ok).toBe(true);
    expect(relayBody.sessionId).toBe("sess-r18-1");
    expect(relayBody.notifiedScopes).toHaveLength(2);

    const relayForced = await client.post("/api/world/runtime/relay", {
      fromScopeKey: scopeB,
      toScopeKey: scopeOccupied,
      force: true,
    });
    expect(relayForced.status).toBe(200);

    // 5. POST /runtime/ask + GET /runtime/questions + POST /runtime/questions/:id/answer + GET /overview
    const askRes = await client.post("/api/world/runtime/ask", {
      scopeKey: scopeOccupied,
      sessionId: "sess-r18-1",
      question: "是否立即发布 v2.0？",
      options: [
        { id: "yes", label: "立即发布" },
        { id: "no", label: "暂缓发布" },
      ],
      allowedSenderIds: ["allowed-user"],
      timeoutSec: 300,
    });
    expect(askRes.status).toBe(201);
    const askBody = (await askRes.json()) as {
      question: { id: string; status: string; renderMode: string };
      delivery: { delivered: boolean; renderMode: string };
    };
    expect(askBody.question.status).toBe("pending");
    expect(askBody.question.renderMode).toBe("buttons");

    const listQRes = await client.get("/api/world/runtime/questions?status=pending");
    expect(listQRes.status).toBe(200);
    const listQBody = (await listQRes.json()) as { questions: Array<{ id: string }> };
    expect(listQBody.questions.some((q) => q.id === askBody.question.id)).toBe(true);

    // Unauthorized IM caller gets 403
    const unauthAns = await client.post(`/api/world/runtime/questions/${askBody.question.id}/answer`, {
      optionId: "yes",
      answeredBy: "stranger-user",
      senderId: "stranger-user",
    });
    expect(unauthAns.status).toBe(403);

    // Desktop (`local_desktop`) answer succeeds with 200
    const deskAns = await client.post(`/api/world/runtime/questions/${askBody.question.id}/answer`, {
      optionId: "yes",
      answeredBy: "local_desktop",
    });
    expect(deskAns.status).toBe(200);
    const deskAnsBody = (await deskAns.json()) as {
      ok: boolean;
      question: { status: string; selectedOptionId: string; answerText: string };
    };
    expect(deskAnsBody.ok).toBe(true);
    expect(deskAnsBody.question.status).toBe("answered");
    expect(deskAnsBody.question.selectedOptionId).toBe("yes");

    // Repeat answer is idempotent (200 with duplicate: true)
    const dupAns = await client.post(`/api/world/runtime/questions/${askBody.question.id}/answer`, {
      optionId: "no",
      answeredBy: "local_desktop",
    });
    expect(dupAns.status).toBe(200);
    const dupAnsBody = (await dupAns.json()) as { ok: boolean; duplicate: boolean };
    expect(dupAnsBody.ok).toBe(true);
    expect(dupAnsBody.duplicate).toBe(true);

    // GET /overview includes `bots[].turnProgressMode` and `questions`!
    const ovRes = await client.get("/api/world/overview");
    expect(ovRes.status).toBe(200);
    const ov = (await ovRes.json()) as WorldOverviewResponse;
    const bot = ov.bots.find((b) => b.accountName === "tg-r18-http");
    expect(bot?.turnProgressMode).toBe("off");
    expect(ov.questions?.some((q) => q.id === askBody.question.id && q.status === "answered")).toBe(
      true,
    );

    await controller.stopAsync();
    stores.close();
  });

  it("Round 19 HTTP API: v2 symmetric inbound/outbound /filters CRUD, validation, query filtering, and GET /overview visibility", async () => {
    const stores = makeStores();
    const messagingHistory = wire(MessagingHistoryRepo, { db: stores.db });
    const worldState = wire(WorldStateRepo, { db: stores.db });

    const controller = new WorldLiveController({
      worldState,
      messagingHistory,
      runner: {
        statusOf: () => "idle",
        startTask: async (sessionId) => ({ sessionId, queued: false }),
        keepLoaded: () => {},
        preload: async () => {},
      },
      channels: {
        get: () => ({ subscribe: () => () => {} }),
      },
    });
    await controller.start();
    closers.push(async () => {
      await controller.stopAsync();
      stores.close();
    });

    const identities = new TestIdentities();
    const user = identities.add("owner-r19", true);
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
    const client = testClient(app, user);

    // 1. Create outbound filter rule with bindingName & onError: "drop"
    const outRes = await client.post("/api/world/filters", {
      name: "redact-internal-ip",
      scopeKey: "telegram/bot19/group/-10019",
      direction: "outbound",
      bindingName: "tg-team-19",
      kind: "command",
      config: { command: "node", args: ["redact.mjs"], timeoutMs: 3000 },
      onError: "drop",
      enabled: true,
    });
    expect(outRes.status).toBe(201);
    const { filter: outRule } = (await outRes.json()) as { filter: WorldHookFilterRule };
    expect(outRule.name).toBe("redact-internal-ip");
    expect(outRule.direction).toBe("outbound");
    expect(outRule.bindingName).toBe("tg-team-19");
    expect(outRule.kind).toBe("command");
    expect(outRule.onError).toBe("drop");

    // 2. Create inbound filter rule (default direction -> "inbound") with onError: "dispatch"
    const inRes = await client.post("/api/world/filters", {
      name: "sample-30pct",
      scopeKey: "telegram/*",
      kind: "command",
      config: { command: "node", args: ["sample.mjs"] },
      onError: "dispatch",
      enabled: true,
    });
    expect(inRes.status).toBe(201);
    const { filter: inRule } = (await inRes.json()) as { filter: WorldHookFilterRule };
    expect(inRule.direction).toBe("inbound");
    expect(inRule.onError).toBe("dispatch");

    // 3. Reject direction="outbound" + kind="debounce" with 400
    const badOutDebounce = await client.post("/api/world/filters", {
      name: "bad-outbound-debounce",
      scopeKey: "*",
      direction: "outbound",
      kind: "debounce",
      config: { windowMs: 2000 },
    });
    expect(badOutDebounce.status).toBe(400);
    const badOutDebounceBody = (await badOutDebounce.json()) as { error: { message: string } };
    expect(badOutDebounceBody.error.message).toContain("debounce");

    // 4. Reject invalid direction and invalid direction+onError combos with 400
    expect(
      (
        await client.post("/api/world/filters", {
          name: "bad-dir",
          scopeKey: "*",
          direction: "sideways",
          kind: "command",
          config: { command: "node" },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await client.post("/api/world/filters", {
          name: "bad-in-onerror",
          scopeKey: "*",
          direction: "inbound",
          kind: "command",
          config: { command: "node" },
          onError: "send",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await client.post("/api/world/filters", {
          name: "bad-out-onerror",
          scopeKey: "*",
          direction: "outbound",
          kind: "command",
          config: { command: "node" },
          onError: "dispatch",
        })
      ).status,
    ).toBe(400);

    // 5. GET /filters supports ?direction=&scopeKey=&bindingName= filtering & rejects invalid direction
    const listAll = (await (await client.get("/api/world/filters")).json()) as {
      filters: WorldHookFilterRule[];
    };
    expect(listAll.filters).toHaveLength(2);

    const listOutbound = (await (
      await client.get("/api/world/filters?direction=outbound&bindingName=tg-team-19")
    ).json()) as { filters: WorldHookFilterRule[] };
    expect(listOutbound.filters).toHaveLength(1);
    expect(listOutbound.filters[0]!.name).toBe("redact-internal-ip");

    const listInbound = (await (
      await client.get(`/api/world/filters?direction=inbound&scopeKey=${encodeURIComponent("telegram/*")}`)
    ).json()) as { filters: WorldHookFilterRule[] };
    expect(listInbound.filters).toHaveLength(1);
    expect(listInbound.filters[0]!.name).toBe("sample-30pct");

    expect((await client.get("/api/world/filters?direction=bogus")).status).toBe(400);

    // 6. GET /overview includes both inbound & outbound persisted rules
    const ov = (await (await client.get("/api/world/overview")).json()) as WorldOverviewResponse;
    expect(ov.filters?.some((f) => f.name === "redact-internal-ip" && f.direction === "outbound")).toBe(true);
    expect(ov.filters?.some((f) => f.name === "sample-30pct" && f.direction === "inbound")).toBe(true);

    // 7. DELETE /filters/:name removes outbound filter cleanly
    const delOut = await client.delete("/api/world/filters/redact-internal-ip");
    expect(delOut.status).toBe(200);
    expect(((await delOut.json()) as { deleted: boolean }).deleted).toBe(true);
    const listOutboundAfter = (await (
      await client.get("/api/world/filters?direction=outbound")
    ).json()) as { filters: WorldHookFilterRule[] };
    expect(listOutboundAfter.filters).toHaveLength(0);
  });

  it("Round 19 HTTP API: POST /bindings & PATCH /bindings/:name attach/clear inboundFilter, outboundFilter, and inboundScript/outboundScript", async () => {
    const { client, worldState } = createWorldHarness();
    const scopeKey = "qq/bot19/group/grp_hooks";

    // 1. POST /bindings with explicit inboundFilter & outboundFilter
    const createRes = await client.post("/api/world/bindings", {
      name: "qq-hooks-bind",
      scopeKey,
      sessionId: "sess-r19-1",
      botId: "bot19",
      platform: "qq",
      chatKind: "group",
      chatLabel: "过滤测试群",
      on: "all",
      back: "reply",
      inboundFilter: "custom-in-rule",
      outboundFilter: "custom-out-rule",
    });
    expect(createRes.status).toBe(201);
    const { binding: created } = (await createRes.json()) as { binding: WorldBindingRecord };
    expect(created.inboundFilter).toBe("custom-in-rule");
    expect(created.outboundFilter).toBe("custom-out-rule");

    // Verify exposed on GET /overview
    const ov1 = (await (await client.get("/api/world/overview")).json()) as WorldOverviewResponse;
    const b1 = ov1.bindings.find((b) => b.name === "qq-hooks-bind");
    expect(b1?.inboundFilter).toBe("custom-in-rule");
    expect(b1?.outboundFilter).toBe("custom-out-rule");

    // 2. PATCH /bindings/:name updates inboundFilter & clears outboundFilter with null
    const patch1 = await client.patch("/api/world/bindings/qq-hooks-bind", {
      inboundFilter: "updated-in-rule",
      outboundFilter: null,
    });
    expect(patch1.status).toBe(200);
    const { binding: patched1 } = (await patch1.json()) as { binding: WorldBindingRecord };
    expect(patched1.inboundFilter).toBe("updated-in-rule");
    expect(patched1.outboundFilter).toBeUndefined();

    // 3. POST /bindings with inboundScript + outboundScript auto-upserts <bindingName>:inbound & <bindingName>:outbound
    const scriptBindRes = await client.post("/api/world/bindings", {
      name: "tg-script-bind",
      scopeKey: "telegram/bot19/group/-10099",
      sessionId: "sess-r19-2",
      botId: "bot19",
      platform: "telegram",
      chatKind: "group",
      chatLabel: "双端脚本群",
      inboundScript: {
        command: "node",
        args: ["in-filter.mjs"],
        timeoutMs: 4000,
        onError: "dispatch",
      },
      outboundScript: "/usr/local/bin/redact-out.sh",
    });
    expect(scriptBindRes.status).toBe(201);
    const { binding: scriptBinding } = (await scriptBindRes.json()) as { binding: WorldBindingRecord };
    expect(scriptBinding.inboundFilter).toBe("tg-script-bind:inbound");
    expect(scriptBinding.outboundFilter).toBe("tg-script-bind:outbound");

    // Auto-created rules appear in GET /filters?bindingName=tg-script-bind and GET /overview
    const attachedFilters = (await (
      await client.get("/api/world/filters?bindingName=tg-script-bind")
    ).json()) as { filters: WorldHookFilterRule[] };
    expect(attachedFilters.filters).toHaveLength(2);
    const autoIn = attachedFilters.filters.find((f) => f.name === "tg-script-bind:inbound");
    const autoOut = attachedFilters.filters.find((f) => f.name === "tg-script-bind:outbound");
    expect(autoIn?.direction).toBe("inbound");
    expect(autoIn?.config).toEqual({ command: "node", args: ["in-filter.mjs"], timeoutMs: 4000 });
    expect(autoIn?.onError).toBe("dispatch");
    expect(autoOut?.direction).toBe("outbound");
    expect(autoOut?.config).toEqual({ command: "/usr/local/bin/redact-out.sh" });

    // 4. PATCH /bindings/:name with outboundScript: null unlinks outboundFilter, and PATCH with object upserts it again
    const unlinkPatch = await client.patch("/api/world/bindings/tg-script-bind", {
      outboundScript: null,
    });
    expect(unlinkPatch.status).toBe(200);
    expect(((await unlinkPatch.json()) as { binding: WorldBindingRecord }).binding.outboundFilter).toBeUndefined();

    const relinkPatch = await client.patch("/api/world/bindings/tg-script-bind", {
      outboundScript: { command: "node", args: ["out-v2.mjs"], onError: "drop" },
    });
    expect(relinkPatch.status).toBe(200);
    expect(((await relinkPatch.json()) as { binding: WorldBindingRecord }).binding.outboundFilter).toBe(
      "tg-script-bind:outbound",
    );

    const ov2 = (await (await client.get("/api/world/overview")).json()) as WorldOverviewResponse;
    expect(ov2.bindings.find((b) => b.name === "tg-script-bind")?.outboundFilter).toBe(
      "tg-script-bind:outbound",
    );
    expect(ov2.filters?.some((f) => f.name === "tg-script-bind:outbound" && f.direction === "outbound")).toBe(
      true,
    );

    // 5. Incompatible binding (422) with outboundScript writes ZERO filter rules to DB
    const badBoard = await client.post("/api/world/bindings", {
      name: "board-no-filter-leak",
      scopeKey: "board/b1/board/kanban_99",
      sessionId: "sess-r19-bad",
      botId: "b1",
      platform: "board",
      resourceKind: "board",
      chatLabel: "非法看板",
      outboundScript: { command: "node", args: ["should-not-persist.mjs"] },
    });
    expect(badBoard.status).toBe(422);
    expect(worldState.findInboundFilter("board-no-filter-leak:outbound")).toBeNull();
  });

  it("Round 20 HTTP API: GitHub Webhook HMAC-SHA256 verification (401 invalid, 200 ping, 200 ingest, 200 duplicate), 0o600 vault persistence, and zero secret leak", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "world-r20-webhook-"));
    const credentialStorePath = path.join(tmpDir, "world-credentials.json");
    const stores = makeStores();
    const messagingHistory = wire(MessagingHistoryRepo, { db: stores.db });
    const worldState = wire(WorldStateRepo, { db: stores.db });

    const startedTasks: Array<{ sessionId: string; prompt: string }> = [];
    const controller = new WorldLiveController({
      worldState,
      messagingHistory,
      credentialStorePath,
      runner: {
        statusOf: () => "idle",
        startTask: async (sessionId, input) => {
          startedTasks.push({ sessionId, prompt: typeof input === "string" ? input : JSON.stringify(input) });
          return { sessionId, queued: false };
        },
        keepLoaded: () => {},
        preload: async () => {},
      },
      channels: {
        get: () => ({ subscribe: () => () => {} }),
      },
    });
    await controller.start();
    closers.push(async () => {
      await controller.stopAsync();
      stores.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const identities = new TestIdentities();
    const user = identities.add("owner-r20-wh", true);
    const routeDeps = {
      worldState,
      messagingHistory,
      messagingRepo: stores.messagingRepo,
      messaging: stubBridge(),
      controller,
      credentialStorePath,
    };

    const app = new Hono<AppEnv>();
    app.onError(handleError);
    // Unauthenticated webhook mount BEFORE auth middleware (mirrors server module order 282 < 283)
    app.route("/api/world/webhooks", worldWebhookRoutes(routeDeps));
    app.use("/api/world/*", identities.middleware());
    app.route("/api/world", worldRoutes(routeDeps));
    const client = testClient(app, user);

    const webhookSecret = ["whsec", "vault", "secret", "r20"].join("_");

    // 1. Register GitHub account with credentials.webhookSecret (must NOT persist in SQLite or echo)
    const createAccRes = await client.post("/api/world/accounts", {
      name: "gh-r20-hook",
      platform: "github",
      botId: "gh-hook-bot",
      botLabel: "GitHub Webhook Bot",
      agentId: "agent-dev",
      autoSession: false,
      credentials: {
        appId: "222333",
        installationId: "444555",
        webhookSecret,
        repos: ["acme/demo"],
      },
    });
    expect(createAccRes.status).toBe(201);
    const createAccText = await createAccRes.text();
    expect(createAccText).not.toContain(webhookSecret);
    const savedAcc = worldState.findAccount("gh-r20-hook")!;
    expect(JSON.stringify(savedAcc.config)).not.toContain(webhookSecret);
    expect(fs.existsSync(path.join(tmpDir, "world-webhook-secrets.json"))).toBe(true);

    // Bind PR scope so ingestFrame dispatches directly
    const prScopeKey = "github/gh-hook-bot/repo/acme/demo/pr/18";
    const bindRes = await client.post("/api/world/bindings", {
      name: "gh-pr-18-bind",
      scopeKey: prScopeKey,
      sessionId: "sess-gh-pr-18",
      botId: "gh-hook-bot",
      platform: "github",
      chatKind: "group",
      chatLabel: "acme/demo",
      topicLabel: "#18",
      on: "all",
      back: "reply",
    });
    expect(bindRes.status).toBe(201);

    const eventPayload = JSON.stringify({
      action: "created",
      repository: { full_name: "acme/demo" },
      issue: { number: 18, title: "Webhook feature", pull_request: { url: "https://api.github.com/pulls/18" } },
      comment: {
        id: 9101,
        body: "@penguin 请审查这个 PR",
        html_url: "https://github.com/acme/demo/pull/18#issuecomment-9101",
        created_at: "2026-12-20T11:00:00Z",
        user: { id: 101, login: "alice", type: "User" },
      },
    });
    const sign = (body: string, sec: string) =>
      `sha256=${createHmac("sha256", sec).update(body).digest("hex")}`;

    // 2. Missing signature -> 401
    const missingSigRes = await app.request("/api/world/webhooks/github/gh-r20-hook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": "deliv-r20-missing",
      },
      body: eventPayload,
    });
    expect(missingSigRes.status).toBe(401);
    const missingBody = (await missingSigRes.json()) as { ok: boolean; code: string };
    expect(missingBody.ok).toBe(false);
    expect(missingBody.code).toBe("invalid_webhook_signature");

    // 3. Tampered signature -> 401
    const tamperedRes = await app.request("/api/world/webhooks/github/gh-r20-hook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": "deliv-r20-tampered",
        "x-hub-signature-256": sign(`${eventPayload}tampered`, webhookSecret),
      },
      body: eventPayload,
    });
    expect(tamperedRes.status).toBe(401);

    // 4. Ping event with valid HMAC -> 200
    const pingPayload = JSON.stringify({ zen: "Responsive is better than fast." });
    const pingRes = await app.request("/api/world/webhooks/github/gh-r20-hook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "ping",
        "x-github-delivery": "deliv-r20-ping",
        "x-hub-signature-256": sign(pingPayload, webhookSecret),
      },
      body: pingPayload,
    });
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toMatchObject({
      ok: true,
      event: "ping",
      zen: "Responsive is better than fast.",
    });

    // 5. Valid HMAC-SHA256 issue_comment -> 200 + ingestFrame triggered!
    const validRes = await app.request("/api/world/webhooks/github/gh-r20-hook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": "deliv-r20-valid-1",
        "x-hub-signature-256": sign(eventPayload, webhookSecret),
      },
      body: eventPayload,
    });
    expect(validRes.status).toBe(200);
    const validBody = (await validRes.json()) as {
      ok: boolean;
      deliveryId: string;
      scopeKey: string;
      ingested: boolean;
    };
    expect(validBody.ok).toBe(true);
    expect(validBody.deliveryId).toBe("deliv-r20-valid-1");
    expect(validBody.scopeKey).toBe(prScopeKey);
    expect(validBody.ingested).toBe(true);
    expect(controller.status().inboundCount).toBeGreaterThanOrEqual(1);
    const countAfterFirst = controller.status().inboundCount;

    // 6. Duplicate X-GitHub-Delivery -> 200 { duplicate: true } without re-ingesting!
    const dupRes = await app.request("/api/world/webhooks/github/gh-r20-hook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": "deliv-r20-valid-1",
        "x-hub-signature-256": sign(eventPayload, webhookSecret),
      },
      body: eventPayload,
    });
    expect(dupRes.status).toBe(200);
    expect(await dupRes.json()).toEqual({
      ok: true,
      duplicate: true,
      deliveryId: "deliv-r20-valid-1",
    });
    expect(controller.status().inboundCount).toBe(countAfterFirst);

    // 7. Rotate webhookSecret via PATCH /accounts/:name/security (still never echoed or stored in SQLite)
    const rotatedSecret = ["whsec", "rotated", "r20"].join("_");
    const rotateRes = await client.patch("/api/world/accounts/gh-r20-hook/security", {
      webhookSecret: rotatedSecret,
    });
    expect(rotateRes.status).toBe(200);
    const rotateText = await rotateRes.text();
    expect(rotateText).not.toContain(rotatedSecret);
    expect(JSON.parse(rotateText)).toMatchObject({ ok: true, hasWebhookSecret: true });
    expect(JSON.stringify(worldState.findAccount("gh-r20-hook")?.config ?? {})).not.toContain(rotatedSecret);

    // Old secret now fails (401), new secret succeeds (200)
    const oldSecretRes = await app.request("/api/world/webhooks/github/gh-r20-hook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "ping",
        "x-hub-signature-256": sign(pingPayload, webhookSecret),
      },
      body: pingPayload,
    });
    expect(oldSecretRes.status).toBe(401);

    const newSecretRes = await app.request("/api/world/webhooks/github/gh-r20-hook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "ping",
        "x-hub-signature-256": sign(pingPayload, rotatedSecret),
      },
      body: pingPayload,
    });
    expect(newSecretRes.status).toBe(200);
  });

  it("Round 20 HTTP API: github_pr_merge approval hitting HTTP 409 conflict returns clear Chinese conflict summary and auto-dispatches Worker rebase", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const privatePem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

    // Local mock GitHub API returning 409 conflict on PUT .../merge
    const ghServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = (req.method ?? "GET").toUpperCase();
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (method === "GET" && url.pathname === "/app") {
        return json(200, { id: 555666, slug: "penguin-merge-bot", name: "Penguin Merge Bot" });
      }
      if (method === "POST" && url.pathname === "/app/installations/777888/access_tokens") {
        return json(201, {
          token: ["ghs", "ConflictTestToken12345678"].join("_"),
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        });
      }
      if (method === "PUT" && url.pathname === "/repos/acme/demo/pulls/44/merge") {
        return json(409, { message: "Head branch was modified. Review and try the merge again." });
      }
      if (method === "POST" && url.pathname === "/graphql") {
        return json(200, {
          data: { repository: { hasDiscussionsEnabled: false, discussions: { nodes: [] } } },
        });
      }
      return json(200, []);
    });
    await new Promise<void>((resolve) => ghServer.listen(0, "127.0.0.1", () => resolve()));
    const ghBaseUrl = `http://127.0.0.1:${(ghServer.address() as AddressInfo).port}`;

    const stores = makeStores();
    const messagingHistory = wire(MessagingHistoryRepo, { db: stores.db });
    const worldState = wire(WorldStateRepo, { db: stores.db });

    const dispatchedPrompts: Array<{ sessionId: string; prompt: string }> = [];
    const controller = new WorldLiveController({
      worldState,
      messagingHistory,
      runner: {
        statusOf: () => "idle",
        startTask: async (sessionId, input) => {
          dispatchedPrompts.push({
            sessionId,
            prompt: typeof input === "string" ? input : JSON.stringify(input),
          });
          return { sessionId, queued: false };
        },
        keepLoaded: () => {},
        preload: async () => {},
      },
      channels: {
        get: () => ({ subscribe: () => () => {} }),
      },
    });
    await controller.start();
    closers.push(async () => {
      await controller.stopAsync();
      stores.close();
      await new Promise<void>((resolve) => ghServer.close(() => resolve()));
    });

    const identities = new TestIdentities();
    const user = identities.add("owner-r20-merge", true);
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
    const client = testClient(app, user);

    // 1. Configure live GitHub account pointing to local mock server
    const accRes = await client.post("/api/world/accounts", {
      name: "gh-conflict-acc",
      platform: "github",
      botId: "gh-merge-1",
      agentId: "agent-dev",
      liveTransport: true,
      apiBaseUrl: ghBaseUrl,
      config: { pollIntervalMs: 60_000 },
      credentials: {
        appId: "555666",
        installationId: "777888",
        privateKeyPem: privatePem,
        repos: ["acme/demo"],
      },
    });
    expect(accRes.status).toBe(201);

    // 2. Seed PR binding + associated Worker Run for PR #44
    const prScopeKey = "github/gh-merge-1/repo/acme/demo/pr/44";
    const workerSessionId = "sess-worker-pr-44";
    worldState.upsertBinding({
      name: "worker-pr-44-bind",
      scopeKey: prScopeKey,
      sessionId: workerSessionId,
      botId: "gh-merge-1",
      platform: "github",
      chatKind: "group",
      chatLabel: "acme/demo",
      topicLabel: "#44",
      on: "all",
      observe: false,
      back: "reply",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: false,
      enabled: true,
    });
    worldState.upsertWorkerRun({
      sessionId: workerSessionId,
      scopeKey: prScopeKey,
      branch: "feat/fix-pr-44",
      prUrl: "https://github.com/acme/demo/pull/44",
      status: "completed",
      summary: "PR #44 ready for merge",
    });

    // 3. Create & approve github_pr_merge -> hits HTTP 409 conflict
    const mergeReqRes = await client.post("/api/world/approvals/github-pr-merge", {
      scopeKey: prScopeKey,
      mergeMethod: "squash",
      reason: "Ready to merge",
    });
    expect(mergeReqRes.status).toBe(201);
    const { approval } = (await mergeReqRes.json()) as { approval: WorldApprovalRecord };

    const resolveRes = await client.post(`/api/world/approvals/${approval.id}/resolve`, {
      decision: "approve",
    });
    expect(resolveRes.status).toBe(200);
    const resolvedBody = (await resolveRes.json()) as WorldResolveApprovalResponse;
    expect(resolvedBody.effect?.applied).toBe(false);
    expect(resolvedBody.effect?.conflict).toBe(true);
    expect(resolvedBody.effect?.suggestedAction).toBe("reopen_worker_rebase");
    expect(resolvedBody.effect?.reopenedWorkerSessionId).toBe(workerSessionId);
    expect(resolvedBody.effect?.summary).toContain("合并冲突");
    expect(resolvedBody.effect?.summary).toContain(workerSessionId);

    // Verify Worker Session automatically received rebase-fix instruction!
    expect(dispatchedPrompts.some((d) => d.sessionId === workerSessionId)).toBe(true);
    const rebaseTask = dispatchedPrompts.find((d) => d.sessionId === workerSessionId)!;
    expect(rebaseTask.prompt).toContain("rebase");
    expect(rebaseTask.prompt).toContain("acme/demo#44");
    expect(rebaseTask.prompt).toContain("feat/fix-pr-44");
  });
});
