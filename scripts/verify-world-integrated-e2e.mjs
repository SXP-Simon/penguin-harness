#!/usr/bin/env node
/**
 * Zero-seed end-to-end verification of `feat/world-integrated`:
 * - Boots a real integrated Penguin Server process with real Penguin Go model config
 * - Exercises real `world-im` runtime across QQ, Feishu topic, Telegram topic, Discord thread
 * - Verifies native external IM envelope -> real Penguin Go model reply -> platform outbox
 * - Verifies deduplication, opt-in Server local history, and natural approval creation + execution
 * - Kills the Penguin Server process and restarts it to verify 100% restart self-healing!
 */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const port = Number(process.env.WORLD_E2E_PORT || "7389");
const baseUrl = `http://localhost:${port}`;
const homeDir = join(tmpdir(), `penguin-world-integrated-e2e-${Date.now()}`);
const sourceModelsDir = join(process.env.USERPROFILE || process.env.HOME || "", ".penguin", "data");

mkdirSync(homeDir, { recursive: true });

function startServer(seedPassword = "e2e-password-1234") {
  const args = [
    join(root, "scripts", "start-world-integrated.mjs"),
    "--port",
    String(port),
    "--home",
    homeDir,
    "--seed-password",
    seedPassword,
  ];
  if (existsSync(sourceModelsDir)) {
    args.push("--copy-models-from", sourceModelsDir);
  }
  const child = spawn(process.execPath, args, {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let logs = "";
  let claimUrl = "";
  const ready = new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      rejectReady(new Error(`Server boot timeout on port ${port}.\nLogs:\n${logs}`));
    }, 30_000);
    const onData = (chunk) => {
      const text = chunk.toString("utf8");
      logs += text;
      const m = text.match(/http:\/\/localhost:\d+\/api\/auth\/claim\?token=\S+/);
      if (m) claimUrl = m[0];
      if (text.includes("penguin-server started:")) {
        clearTimeout(timer);
        (async () => {
          for (let i = 0; i < 60; i++) {
            try {
              const r = await fetch(`${baseUrl}/api/install`);
              if (r.status !== 503) return resolveReady({ claimUrl });
            } catch {}
            await new Promise((r) => setTimeout(r, 250));
          }
          rejectReady(new Error(`Server /api/install readiness timeout.\nLogs:\n${logs}`));
        })();
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Server exited early (${code}).\nLogs:\n${logs}`));
    });
  });
  return { child, ready, getLogs: () => logs };
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((res) => child.once("exit", res));
  child.kill("SIGTERM");
  await Promise.race([exited, new Promise((res) => setTimeout(res, 5000))]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

function createClient() {
  let cookie = "";
  async function request(path, init = {}) {
    const headers = {
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
      ...(init.headers || {}),
    };
    const res = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers,
      redirect: "manual",
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const setCookies = typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")] : []);
    if (setCookies.length) {
      cookie = setCookies.map((c) => c.split(";")[0]).join("; ");
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, json, headers: res.headers };
  }
  async function signIn(claimUrl, password = "e2e-password-1234") {
    if (claimUrl) {
      await request(new URL(claimUrl).pathname + new URL(claimUrl).search);
    }
    const login = await request("/api/auth/login", {
      method: "POST",
      body: { userId: "admin", password },
    });
    assert.ok(login.status === 200 || login.status === 204, `login failed: ${login.status} ${JSON.stringify(login.json)}`);
  }
  return { request, signIn, getCookie: () => cookie };
}

let server1, server2, mockProtoServer;
try {
  console.log("=== 1. Booting integrated Penguin Server #1 ===");
  server1 = startServer();
  const { claimUrl } = await server1.ready;
  const api = createClient();
  await api.signIn(claimUrl);

  // Verify live world-im runtime loaded cleanly
  const statusRes = await api.request("/api/world/runtime/status");
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.json.online, true, "World runtime must be online");
  assert.equal(statusRes.json.worldProtocolMajor, 1, "world-im protocol v1 must be loaded");
  for (const feat of [
    "qq.receiver",
    "feishu.receiver",
    "telegram.receiver",
    "discord.receiver",
    "cli.adapter",
    "interactions",
    "message.chain",
    "manifests",
    "compatibility",
    "explain",
    "interaction.guard",
    "delivery.checked",
    "setup.guide",
    "diagnostics",
    "capability.catalog",
    "prompt.examples",
  ]) {
    assert.ok(statusRes.json.worldFeatures.includes(feat), `missing world feature: ${feat}`);
  }
  console.log("PASS runtime/status:", {
    online: statusRes.json.online,
    major: statusRes.json.worldProtocolMajor,
    features: statusRes.json.worldFeatures.length,
  });

  // Check default model available from Penguin Go config
  const modelsRes = await api.request("/api/projects/default_project/models");
  assert.equal(modelsRes.status, 200);
  const defaultModel = modelsRes.json.defaultModel;
  console.log("Default model:", defaultModel);
  assert.ok(defaultModel?.provider && defaultModel?.modelId, "Expected Penguin Go default model in isolated home");

  // Create 4 real sessions via normal HTTP API (one per platform)
  async function makeSession(title) {
    const r = await api.request("/api/projects/default_project/agents/default_agent/sessions", {
      method: "POST",
      body: { provider: defaultModel.provider, modelId: defaultModel.modelId },
    });
    assert.equal(r.status, 201, `createSession failed: ${JSON.stringify(r.json)}`);
    const sid = r.json.session.sessionId;
    await api.request(`/api/sessions/${encodeURIComponent(sid)}`, { method: "PATCH", body: { title } });
    return sid;
  }

  const qqSession = await makeSession("E2E QQ 群");
  const fsSession = await makeSession("E2E 飞书话题");
  const tgSession = await makeSession("E2E Telegram 话题");
  const dcSession = await makeSession("E2E Discord 线程");

  // Configure accounts & bindings across all 4 platforms through /api/world API (ZERO DB seeding!)
  for (const acc of [
    { platform: "qq", botId: "10088001", botLabel: "QQ 测试机器人", agentId: "default_agent", autoSession: true },
    { platform: "feishu", botId: "cli_e2e_fs", botLabel: "飞书测试机器人", agentId: "default_agent", autoSession: true, config: { selfOpenId: "ou_bot_self", tenantKey: "tenant_e2e" } },
    { platform: "telegram", botId: "77001122", botLabel: "Telegram 测试机器人", agentId: "default_agent", autoSession: true, config: { selfUsername: "tg_test_bot" } },
    { platform: "discord", botId: "990011223344556677", botLabel: "Discord 测试机器人", agentId: "default_agent", autoSession: true, config: { guildId: "880000000000000001" } },
  ]) {
    const r = await api.request("/api/world/accounts", { method: "POST", body: acc });
    assert.equal(r.status, 201, `account create failed: ${JSON.stringify(r.json)}`);
  }

  const qqScope = "qq/10088001/group/qq_grp_alpha";
  const qqScopeBeta = "qq/10088001/group/qq_grp_beta";
  const fsScope = "feishu/cli_e2e_fs/group/oc_dev_group/topic/omt_release_42";
  const tgScope = "telegram/77001122/group/-100200300/topic/42";
  const dcScope = "discord/990011223344556677/group/8800112233/topic/8800991122";

  for (const b of [
    { name: "b-qq-alpha", scopeKey: qqScope, sessionId: qqSession, botId: "10088001", platform: "qq", chatKind: "group", chatLabel: "4 人测试群", on: "mention", back: "reply", emit: "final", retainHistory: true },
    { name: "b-qq-beta", scopeKey: qqScopeBeta, sessionId: qqSession, botId: "10088001", platform: "qq", chatKind: "group", chatLabel: "5 人测试群", on: "mention", back: "reply", emit: "final", retainHistory: false },
    { name: "b-feishu", scopeKey: fsScope, sessionId: fsSession, botId: "cli_e2e_fs", platform: "feishu", chatKind: "group", chatLabel: "研发群", topicLabel: "发布话题42", on: "mention", back: "reply", emit: "final", retainHistory: true },
    { name: "b-telegram", scopeKey: tgScope, sessionId: tgSession, botId: "77001122", platform: "telegram", chatKind: "group", chatLabel: "TG 超级群", topicLabel: "Topic 42", on: "mention", back: "reply", emit: "final", retainHistory: true },
    { name: "b-discord", scopeKey: dcScope, sessionId: dcSession, botId: "990011223344556677", platform: "discord", chatKind: "group", chatLabel: "#general", topicLabel: "发布讨论", on: "mention", back: "reply", emit: "final", retainHistory: true },
  ]) {
    const r = await api.request("/api/world/bindings", { method: "POST", body: b });
    assert.equal(r.status, 201, `binding create failed: ${JSON.stringify(r.json)}`);
  }

  console.log("=== 2. Ingesting REAL protocol frames across all 4 platforms (with REAL Penguin Go model!) ===");

  // 2a. QQ group @ with voice ASR attachment
  const qqFrame = {
    t: "GROUP_AT_MESSAGE_CREATE",
    d: {
      id: "qq_msg_e2e_001",
      group_openid: "qq_grp_alpha",
      content: "请只回复：QQ收到7319",
      author: { member_openid: "qq_user_alice" },
      attachments: [
        { content_type: "voice", asr_refer_text: "补充暗号是七三一九" },
      ],
    },
  };
  const qqRes = await api.request("/api/world/runtime/ingest", {
    method: "POST",
    body: { platform: "qq", botId: "10088001", scopeKey: qqScope, frame: qqFrame, waitForReplyMs: 45_000 },
  });
  assert.equal(qqRes.status, 200, `QQ ingest failed: ${JSON.stringify(qqRes.json)}`);
  assert.equal(qqRes.json.outcome, "dispatched");
  assert.ok(qqRes.json.receipts?.length >= 1, `Expected real model QQ reply receipt: ${JSON.stringify(qqRes.json)}`);
  console.log("PASS QQ real-model reply:", qqRes.json.receipts[0].text.slice(0, 120));

  // Verify deduplication on exact same QQ frame
  const qqDup = await api.request("/api/world/runtime/ingest", {
    method: "POST",
    body: { platform: "qq", botId: "10088001", scopeKey: qqScope, frame: qqFrame, waitForReplyMs: 5000 },
  });
  assert.equal(qqDup.status, 200);
  assert.equal(qqDup.json.outcome, "duplicate", `Expected duplicate suppression, got: ${JSON.stringify(qqDup.json)}`);
  console.log("PASS QQ deduplication");

  // Verify Server persisted local history captured BOTH inbound + outbound for qqScope
  const qqHist = await api.request(`/api/world/scopes/${encodeURIComponent(qqScope)}/messages?limit=10`);
  assert.equal(qqHist.status, 200);
  assert.ok(qqHist.json.messages.length >= 2, `Expected >=2 local history messages (in+out), got ${qqHist.json.messages.length}`);
  console.log("PASS Server local history (in+out):", qqHist.json.messages.length);

  // 2b. Feishu topic @ with memorable secret code for post-restart recall test!
  const fsRes = await api.request("/api/world/runtime/ingest", {
    method: "POST",
    body: {
      platform: "feishu",
      botId: "cli_e2e_fs",
      scopeKey: fsScope,
      frame: {
        schema: "2.0",
        header: { event_type: "im.message.receive_v1", app_id: "cli_e2e_fs", tenant_key: "tenant_e2e" },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: "ou_bob" } },
          message: {
            message_id: "om_fs_e2e_001",
            chat_id: "oc_dev_group",
            chat_type: "group",
            thread_id: "omt_release_42",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 请记住飞书发布暗号是 8426，只回复：已记住8426" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_self" }, name: "飞书测试机器人" }],
          },
        },
      },
      waitForReplyMs: 45_000,
    },
  });
  assert.equal(fsRes.status, 200, `Feishu ingest failed: ${JSON.stringify(fsRes.json)}`);
  assert.equal(fsRes.json.outcome, "dispatched");
  assert.ok(fsRes.json.receipts?.length >= 1, `Expected Feishu real-model reply: ${JSON.stringify(fsRes.json)}`);
  console.log("PASS Feishu topic real-model reply:", fsRes.json.receipts[0].text.slice(0, 120));

  // 2c. Telegram forum topic @
  const tgRes = await api.request("/api/world/runtime/ingest", {
    method: "POST",
    body: {
      platform: "telegram",
      botId: "77001122",
      scopeKey: tgScope,
      frame: {
        update_id: 9001,
        message: {
          message_id: 501,
          chat: { id: -100200300, type: "supergroup", title: "TG 超级群" },
          message_thread_id: 42,
          from: { id: 123456, username: "tg_carol", first_name: "Carol", is_bot: false },
          text: "@tg_test_bot 只回复：TG话题收到",
          entities: [{ type: "mention", offset: 0, length: 12 }],
        },
      },
      waitForReplyMs: 45_000,
    },
  });
  assert.equal(tgRes.status, 200, `Telegram ingest failed: ${JSON.stringify(tgRes.json)}`);
  assert.equal(tgRes.json.outcome, "dispatched");
  assert.ok(tgRes.json.receipts?.length >= 1, `Expected Telegram real-model reply: ${JSON.stringify(tgRes.json)}`);
  console.log("PASS Telegram topic real-model reply:", tgRes.json.receipts[0].text.slice(0, 120));

  // 2d. Discord thread @
  const dcRes = await api.request("/api/world/runtime/ingest", {
    method: "POST",
    body: {
      platform: "discord",
      botId: "990011223344556677",
      scopeKey: dcScope,
      frame: {
        t: "MESSAGE_CREATE",
        d: {
          id: "130000000000000001",
          guild_id: "880000000000000001",
          channel_id: "8800112233",
          thread_id: "8800991122",
          author: { id: "770000000000000001", username: "dc_dave", bot: false },
          mentions: [{ id: "990011223344556677", username: "DiscordBot" }],
          content: "<@990011223344556677> 只回复：Discord线程收到",
        },
      },
      waitForReplyMs: 45_000,
    },
  });
  assert.equal(dcRes.status, 200, `Discord ingest failed: ${JSON.stringify(dcRes.json)}`);
  assert.equal(dcRes.json.outcome, "dispatched");
  assert.ok(dcRes.json.receipts?.length >= 1, `Expected Discord real-model reply: ${JSON.stringify(dcRes.json)}`);
  console.log("PASS Discord thread real-model reply:", dcRes.json.receipts[0].text.slice(0, 120));

  console.log("=== 3. Natural approval trigger (ZERO DB seeding!) + live execution ===");
  const apprTrigger = await api.request("/api/world/runtime/ingest", {
    method: "POST",
    body: {
      platform: "qq",
      botId: "10088001",
      scopeKey: qqScope,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "qq_msg_e2e_reopen_002",
          group_openid: "qq_grp_alpha",
          content: "/new",
          author: { member_openid: "qq_user_visitor" },
        },
      },
    },
  });
  assert.equal(apprTrigger.status, 200);
  assert.equal(apprTrigger.json.outcome, "approval_requested", `Expected natural approval_requested: ${JSON.stringify(apprTrigger.json)}`);
  const approvalId = apprTrigger.json.approval.id;
  assert.ok(approvalId);

  const resolved = await api.request(`/api/world/approvals/${encodeURIComponent(approvalId)}/resolve`, {
    method: "POST",
    body: { decision: "approve", note: "E2E 本机批准重开", viewVersion: 1, interactionId: "ix_e2e_reopen_001" },
  });
  assert.equal(resolved.status, 200, `Approval resolve failed: ${JSON.stringify(resolved.json)}`);
  assert.equal(resolved.json.duplicate, false);
  assert.equal(resolved.json.effect?.applied, true, `Expected live approval side effect: ${JSON.stringify(resolved.json)}`);
  assert.ok(resolved.json.effect?.newSessionId && resolved.json.effect.newSessionId !== qqSession, "Expected new rotated Session");
  console.log("PASS natural approval -> real session rotation:", qqSession, "->", resolved.json.effect.newSessionId);

  // 3a. Round 3 Interaction Guard: duplicate click (same interactionId) -> 200 duplicate:true; stale viewVersion -> 409 stale_view; second actor -> 409 already_resolved
  const dupResolve = await api.request(`/api/world/approvals/${encodeURIComponent(approvalId)}/resolve`, {
    method: "POST",
    body: { decision: "approve", viewVersion: 1, interactionId: "ix_e2e_reopen_001" },
  });
  assert.equal(dupResolve.status, 200, `Expected idempotent 200 on duplicate click: ${JSON.stringify(dupResolve.json)}`);
  assert.equal(dupResolve.json.duplicate, true);
  assert.equal(dupResolve.json.guardStatus, "duplicate");

  const staleResolve = await api.request(`/api/world/approvals/${encodeURIComponent(approvalId)}/resolve`, {
    method: "POST",
    body: { decision: "reject", viewVersion: 1, interactionId: "ix_e2e_reopen_stale_002" },
  });
  assert.equal(staleResolve.status, 409, `Expected 409 on stale viewVersion: ${JSON.stringify(staleResolve.json)}`);
  assert.equal(staleResolve.json.error?.code, "stale_view");

  const conflictResolve = await api.request(`/api/world/approvals/${encodeURIComponent(approvalId)}/resolve`, {
    method: "POST",
    body: { decision: "reject", viewVersion: 2, interactionId: "ix_e2e_reopen_conflict_003" },
  });
  assert.equal(conflictResolve.status, 409, `Expected 409 on already_resolved: ${JSON.stringify(conflictResolve.json)}`);
  assert.equal(conflictResolve.json.error?.code, "already_resolved");
  console.log("PASS Round 3 interaction guard: duplicate / stale_view / already_resolved");

  // 3b. Round 3 Bind-time Compatibility Guard (422 for board resource) + Side-Effect-Free Explain across all 6 presets
  const boardBind = await api.request("/api/world/bindings", {
    method: "POST",
    body: {
      name: "b-board-invalid",
      scopeKey: "board/demo/board/sprint-1",
      sessionId: qqSession,
      platform: "board",
      chatKind: "board",
      chatLabel: "Sprint 看板",
    },
  });
  assert.equal(boardBind.status, 422, `Expected 422 incompatible for board binding: ${JSON.stringify(boardBind.json)}`);
  assert.equal(boardBind.json.compatibility?.status, "incompatible");

  const beforeExplainStatus = await api.request("/api/world/runtime/status");
  const beforeExplainHist = await api.request(`/api/world/scopes/${encodeURIComponent(qqScope)}/messages?limit=50`);
  const beforeExplainOutbox = await api.request("/api/world/runtime/outbox?limit=200");
  for (const preset of ["plain_group", "mention_group", "rich_parts", "channel_button", "topic_button", "board_event"]) {
    const exp = await api.request("/api/world/runtime/explain", {
      method: "POST",
      body: {
        preset,
        ...(preset === "board_event" ? { platform: "board" } : { scopeKey: qqScope, platform: "qq" }),
      },
    });
    assert.equal(exp.status, 200, `explain ${preset} failed: ${JSON.stringify(exp.json)}`);
    assert.equal(exp.json.sideEffects, false);
    assert.ok(Array.isArray(exp.json.matches) && exp.json.matches.length >= 1, `explain ${preset} missing matches`);
    assert.ok(Array.isArray(exp.json.actions) && exp.json.actions.length >= 1, `explain ${preset} missing actions`);
    if (preset === "board_event") {
      assert.ok(exp.json.matches.some((m) => m.decision === "incompatible"), "board_event must report incompatible");
    }
    if (preset === "rich_parts") {
      assert.equal(exp.json.eventSummary.hasParts, true);
    }
  }
  const afterExplainStatus = await api.request("/api/world/runtime/status");
  const afterExplainHist = await api.request(`/api/world/scopes/${encodeURIComponent(qqScope)}/messages?limit=50`);
  const afterExplainOutbox = await api.request("/api/world/runtime/outbox?limit=200");
  assert.equal(afterExplainStatus.json.inboundCount, beforeExplainStatus.json.inboundCount, "explain must NOT increment inboundCount");
  assert.equal(afterExplainHist.json.messages.length, beforeExplainHist.json.messages.length, "explain must NOT write local history");
  assert.equal(afterExplainOutbox.json.count, beforeExplainOutbox.json.count, "explain must NOT write outbox");
  console.log("PASS Round 3 compatibility (422) + side-effect-free explain (6/6 presets, 0 side effects)");

  // 3c. Round 3 Deferred Delivery & sendChecked pre-send guards (reply_expired / blocked_target_changed / uncertain)
  const expIngest = await api.request("/api/world/runtime/ingest", {
    method: "POST",
    body: {
      platform: "qq",
      botId: "10088001",
      scopeKey: qqScope,
      replyTtlMs: -1000,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "qq_msg_e2e_ttl_expired",
          group_openid: "qq_grp_alpha",
          content: "只回复：TTL测试",
          author: { member_openid: "qq_user_alice" },
        },
      },
      waitForReplyMs: 45_000,
    },
  });
  assert.equal(expIngest.status, 200);
  assert.equal(expIngest.json.delivery?.state, "reply_expired", `Expected reply_expired: ${JSON.stringify(expIngest.json)}`);

  const driftIngest = await api.request("/api/world/runtime/ingest", {
    method: "POST",
    body: {
      platform: "qq",
      botId: "10088001",
      scopeKey: qqScope,
      simulateTargetDrift: "account",
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "qq_msg_e2e_target_drift",
          group_openid: "qq_grp_alpha",
          content: "只回复：切号复核测试",
          author: { member_openid: "qq_user_alice" },
        },
      },
      waitForReplyMs: 45_000,
    },
  });
  assert.equal(driftIngest.status, 200);
  assert.equal(driftIngest.json.delivery?.state, "blocked_target_changed", `Expected blocked_target_changed: ${JSON.stringify(driftIngest.json)}`);

  const uncIngest = await api.request("/api/world/runtime/ingest", {
    method: "POST",
    body: {
      platform: "qq",
      botId: "10088001",
      scopeKey: qqScope,
      simulateUncertainError: true,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "qq_msg_e2e_uncertain",
          group_openid: "qq_grp_alpha",
          content: "只回复：结果不明测试",
          author: { member_openid: "qq_user_alice" },
        },
      },
      waitForReplyMs: 45_000,
    },
  });
  assert.equal(uncIngest.status, 200);
  assert.equal(uncIngest.json.delivery?.state, "uncertain", `Expected uncertain: ${JSON.stringify(uncIngest.json)}`);

  const deliveriesRes = await api.request("/api/world/runtime/deliveries?limit=50");
  assert.equal(deliveriesRes.status, 200);
  assert.ok(deliveriesRes.json.summary.delivered >= 4, `Expected >=4 delivered: ${JSON.stringify(deliveriesRes.json.summary)}`);
  assert.ok(deliveriesRes.json.summary.reply_expired >= 1, `Expected >=1 reply_expired: ${JSON.stringify(deliveriesRes.json.summary)}`);
  assert.ok(deliveriesRes.json.summary.blocked_target_changed >= 1, `Expected >=1 blocked_target_changed: ${JSON.stringify(deliveriesRes.json.summary)}`);
  assert.ok(deliveriesRes.json.summary.uncertain >= 1, `Expected >=1 uncertain: ${JSON.stringify(deliveriesRes.json.summary)}`);
  console.log("PASS Round 3 sendChecked & deferred delivery summary:", deliveriesRes.json.summary);

  // 3d. Round 4: Declarative setupGuides + Staged Connection Diagnostics (zero secret leak) + First-Message Auto-Discovery
  const ovR4 = await api.request("/api/world/overview");
  assert.equal(ovR4.status, 200);
  for (const p of ["qq", "feishu", "telegram", "discord"]) {
    assert.ok(ovR4.json.setupGuides?.[p]?.quickstartSteps?.length >= 3, `missing setupGuide for ${p}`);
  }
  const fakeSecret = "r4_super_secret_should_never_leak_9981";
  const diagRes = await api.request("/api/world/accounts/test", {
    method: "POST",
    body: {
      platform: "qq",
      botId: "10088001",
      credentials: { appId: "10088001", appSecret: fakeSecret },
    },
  });
  assert.equal(diagRes.status, 200, `accounts/test failed: ${JSON.stringify(diagRes.json)}`);
  assert.equal(diagRes.json.steps?.length, 5, `expected 5 diagnostic stages: ${JSON.stringify(diagRes.json)}`);
  assert.ok(!JSON.stringify(diagRes.json).includes(fakeSecret), "Diagnostic response MUST redact raw secret");

  // Register a safe whitelist-only bot (autoSession: false) and verify first-message auto-discovery without calling AI
  const wlAcc = await api.request("/api/world/accounts", {
    method: "POST",
    body: {
      platform: "qq",
      botId: "10088099",
      botLabel: "白名单发现测试机器人",
      agentId: "default_agent",
      autoSession: false,
      credentials: { appId: "10088099", appSecret: fakeSecret },
    },
  });
  assert.equal(wlAcc.status, 201, `whitelist account create failed: ${JSON.stringify(wlAcc.json)}`);
  assert.ok(!JSON.stringify(wlAcc.json).includes(fakeSecret), "Account response MUST NOT echo secret");

  const discoveredScopeKey = "qq/10088099/group/qq_real_new_group_99";
  const discRes = await api.request("/api/world/runtime/ingest", {
    method: "POST",
    body: {
      platform: "qq",
      botId: "10088099",
      scopeKey: discoveredScopeKey,
      frame: {
        t: "GROUP_AT_MESSAGE_CREATE",
        d: {
          id: "qq_msg_e2e_discover_001",
          group_openid: "qq_real_new_group_99",
          content: "你好，我是刚拉机器人进来的新群",
          author: { member_openid: "qq_user_newcomer" },
        },
      },
    },
  });
  assert.equal(discRes.status, 200);
  assert.equal(discRes.json.outcome, "discovered_unbound", `Expected discovered_unbound: ${JSON.stringify(discRes.json)}`);
  assert.ok(discRes.json.whitelistHint, "Expected plain-Chinese whitelistHint");

  const ovAfterDisc = await api.request("/api/world/overview");
  assert.equal(ovAfterDisc.status, 200);
  const discNode = ovAfterDisc.json.scopes.find((s) => s.scopeKey === discoveredScopeKey);
  assert.ok(discNode?.discovered === true, `Expected discovered:true scope node in overview`);
  assert.ok(!JSON.stringify(ovAfterDisc.json).includes(fakeSecret), "Overview MUST NOT leak secret");

  // Binding the newly discovered group clears its discovered state cleanly
  const bindDisc = await api.request("/api/world/bindings", {
    method: "POST",
    body: {
      name: "b-qq-discovered-99",
      scopeKey: discoveredScopeKey,
      sessionId: qqSession,
      botId: "10088099",
      platform: "qq",
      chatKind: "group",
      chatLabel: "新发现测试群",
      on: "mention",
      back: "reply",
      emit: "final",
      retainHistory: false,
    },
  });
  assert.equal(bindDisc.status, 201);
  const ovAfterBind = await api.request("/api/world/overview");
  const boundNode = ovAfterBind.json.scopes.find((s) => s.scopeKey === discoveredScopeKey);
  assert.ok(boundNode && !boundNode.discovered, "Discovered group must transition to bound after POST /bindings");
  console.log("PASS Round 4 setupGuides + 5-stage diagnostic (redacted) + first-message auto-discovery");

  // 3e. Round 5: Capability Discovery matrix + Live Activity Feed + One-Click Cross-Group Share Approval & Split Independent
  const ovR5 = await api.request("/api/world/overview");
  assert.equal(ovR5.status, 200);
  const qqAlphaNode = ovR5.json.scopes.find((s) => s.scopeKey === qqScope);
  assert.ok(qqAlphaNode?.capabilityMatrix?.length >= 4, "Expected dynamic capabilityMatrix on QQ scope");
  assert.ok(qqAlphaNode?.promptExamples?.length >= 4, "Expected natural-language promptExamples on QQ scope");
  assert.ok(qqAlphaNode?.isolation?.mode, "Expected isolation metadata on QQ scope");

  // Request cross-group share between qqScope and qqScopeBeta via one-click API -> approve -> verify both are shared!
  const reqShare = await api.request(`/api/world/scopes/${encodeURIComponent(qqScope)}/request-share`, {
    method: "POST",
    body: { targetScopeKey: qqScopeBeta },
  });
  assert.equal(reqShare.status, 201, `request-share failed: ${JSON.stringify(reqShare.json)}`);
  assert.equal(reqShare.json.approval?.kind, "cross_group_share");

  const shareResolved = await api.request(
    `/api/world/approvals/${encodeURIComponent(reqShare.json.approval.id)}/resolve`,
    {
      method: "POST",
      body: { decision: "approve", viewVersion: 1, interactionId: "ix_r5_share_001" },
    },
  );
  assert.equal(shareResolved.status, 200, `share approve failed: ${JSON.stringify(shareResolved.json)}`);
  assert.ok(shareResolved.json.effect?.newSessionId, "Expected new shared session on approve");

  const ovShared = await api.request("/api/world/overview");
  const alphaShared = ovShared.json.scopes.find((s) => s.scopeKey === qqScope);
  const betaShared = ovShared.json.scopes.find((s) => s.scopeKey === qqScopeBeta);
  assert.equal(alphaShared?.isolation?.mode, "shared", `Expected alpha shared: ${JSON.stringify(alphaShared?.isolation)}`);
  assert.equal(betaShared?.isolation?.mode, "shared", `Expected beta shared: ${JSON.stringify(betaShared?.isolation)}`);

  // Split qqScope back to an independent isolated session via one-click API!
  const splitRes = await api.request(`/api/world/scopes/${encodeURIComponent(qqScope)}/split-independent`, {
    method: "POST",
    body: {},
  });
  assert.equal(splitRes.status, 200, `split-independent failed: ${JSON.stringify(splitRes.json)}`);
  assert.ok(
    splitRes.json.newSessionId && splitRes.json.newSessionId !== shareResolved.json.effect.newSessionId,
    "Expected fresh independent sessionId after split",
  );
  const ovSplit = await api.request("/api/world/overview");
  const alphaSplit = ovSplit.json.scopes.find((s) => s.scopeKey === qqScope);
  assert.equal(alphaSplit?.isolation?.mode, "independent", `Expected alpha independent after split: ${JSON.stringify(alphaSplit?.isolation)}`);

  // Verify live activity feed captured real events with zero secret leakage
  const actRes = await api.request("/api/world/runtime/activity?limit=30");
  assert.equal(actRes.status, 200);
  assert.ok(actRes.json.count >= 5, `Expected >=5 live activity entries, got ${actRes.json.count}`);
  assert.ok(!JSON.stringify(actRes.json).includes(fakeSecret), "Activity feed MUST NOT leak secret");
  console.log("PASS Round 5 capabilityMatrix + cross-group share -> split-independent + activity feed:", actRes.json.count, "events");

  // 3f. Round 6: Real Penguin Go Agent calling native World tools + Persistent Pure-Output Hook + `penguin world` CLI
  async function parseTraceRecords(sid) {
    const hRes = await api.request(`/api/sessions/${encodeURIComponent(sid)}/history`);
    assert.equal(hRes.status, 200);
    const sseText = typeof hRes.json === "string" ? hRes.json : JSON.stringify(hRes.json);
    const records = [];
    for (const line of sseText.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      try {
        const evt = JSON.parse(line.slice(6));
        if (typeof evt.text === "string") {
          for (const row of evt.text.split("\n").filter(Boolean)) {
            try { records.push(JSON.parse(row)); } catch {}
          }
        }
      } catch {}
    }
    return records;
  }

  async function waitForSessionIdle(sid, timeoutMs = 45_000) {
    const deadline = Date.now() + timeoutMs;
    let sawRunning = false;
    while (Date.now() < deadline) {
      const s = await api.request(`/api/sessions/${encodeURIComponent(sid)}`);
      if (s.status === 200) {
        const st = s.json?.session?.status;
        if (st === "running") sawRunning = true;
        if (st === "idle" && sawRunning) return;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  // 3f-1. Real Penguin Go model calling native World tools (`world_inspect_capabilities`) from desktop chat!
  const toolSessionId = splitRes.json.newSessionId;
  const toolTask = await api.request(`/api/sessions/${encodeURIComponent(toolSessionId)}/tasks`, {
    method: "POST",
    body: {
      input: [
        {
          type: "text",
          text: "请调用 world_inspect_capabilities 工具查看当前会话所绑定 QQ 群的能力清单，然后用一句中文回答有哪些可用能力和未开通能力。",
        },
      ],
    },
  });
  assert.equal(toolTask.status, 202, `tool task start failed: ${JSON.stringify(toolTask.json)}`);
  await waitForSessionIdle(toolSessionId, 45_000);
  // Wait briefly for trace flush
  await new Promise((r) => setTimeout(r, 800));
  const toolTrace = await parseTraceRecords(toolSessionId);
  const worldToolCall = toolTrace.find(
    (r) => r?.payload?.type === "tool_call" && typeof r?.payload?.name === "string" && r.payload.name.startsWith("world_"),
  );
  const worldToolOut = toolTrace.find(
    (r) =>
      r?.payload?.type === "tool_call_output" &&
      worldToolCall &&
      r?.payload?.tool_call_id === worldToolCall.payload.tool_call_id,
  );
  assert.ok(
    worldToolCall,
    `Expected real Penguin Go model to call a world_* tool (${toolTrace.length} records)`,
  );
  assert.equal(worldToolOut?.payload?.status, "completed", `Expected world tool completed: ${JSON.stringify(worldToolOut)}`);
  console.log("PASS Round 6 real-model native World tool call:", worldToolCall.payload.name, "->", worldToolOut.payload.status);

  // 3f-2. Persistent Pure-Output Hook (`on: "off", back: "send"`) forwarding desktop-initiated chat automatically!
  const broadcastSession = await makeSession("E2E 桌面纯输出播报");
  const broadcastScope = "qq/10088001/group/qq_pure_broadcast";
  const bindBroadcast = await api.request("/api/world/bindings", {
    method: "POST",
    body: {
      name: "b-qq-pure-broadcast",
      scopeKey: broadcastScope,
      sessionId: broadcastSession,
      botId: "10088001",
      platform: "qq",
      chatKind: "group",
      chatLabel: "桌面日报播报群",
      on: "off",
      observe: false,
      back: "send",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: true,
    },
  });
  assert.equal(bindBroadcast.status, 201, `pure-output bind failed: ${JSON.stringify(bindBroadcast.json)}`);

  const desktopTask = await api.request(`/api/sessions/${encodeURIComponent(broadcastSession)}/tasks`, {
    method: "POST",
    body: {
      input: [{ type: "text", text: "不要调用任何工具，请只回复：桌面日报同步成功9527" }],
    },
  });
  assert.equal(desktopTask.status, 202, `desktop broadcast task failed: ${JSON.stringify(desktopTask.json)}`);

  let broadcastReceipt = null;
  const broadcastDeadline = Date.now() + 45_000;
  while (Date.now() < broadcastDeadline) {
    const ob = await api.request(`/api/world/runtime/outbox?scopeKey=${encodeURIComponent(broadcastScope)}&limit=10`);
    if (ob.status === 200 && ob.json.receipts?.length > 0) {
      broadcastReceipt = ob.json.receipts[0];
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.ok(broadcastReceipt, "Expected persistent pure-output hook to auto-deliver desktop reply to outbox");
  assert.ok(
    broadcastReceipt.text.includes("9527"),
    `Expected pure-output reply to contain 9527, got: ${broadcastReceipt.text}`,
  );
  const broadcastHist = await api.request(`/api/world/scopes/${encodeURIComponent(broadcastScope)}/messages?limit=10`);
  assert.ok(broadcastHist.json.messages?.length >= 1, "Expected pure-output reply saved to opt-in local history");
  console.log("PASS Round 6 persistent pure-output hook (desktop -> outbox):", broadcastReceipt.text.trim());

  // 3f-3. Unified `penguin world` CLI thin proxy
  const cliDist = join(root, "packages", "cli", "dist", "penguin.js");
  if (existsSync(cliDist)) {
    const demoOut = execFileSync(process.execPath, [cliDist, "world", "demo", "--json"], {
      cwd: root,
      encoding: "utf8",
      timeout: 15_000,
    });
    const parsedDemo = JSON.parse(demoOut);
    assert.ok(parsedDemo && typeof parsedDemo === "object", "Expected valid JSON from `penguin world demo --json`");
    console.log("PASS Round 6 `penguin world demo --json` thin CLI proxy");
  }

  // 3g. Round 7: Local High-Fidelity Mock Protocol Gateway (Live Probe + Remote History) + Real-Model `world_manage_binding` & `world_call_action` + `penguin world --server` Live Sync
  const mockFeishuOutbound = [];
  mockProtoServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const jsonBody = (() => {
        try {
          return rawBody ? JSON.parse(rawBody) : {};
        } catch {
          return {};
        }
      })();
      const sendJson = (status, payload) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      // Feishu OpenAPI endpoints
      if (reqUrl.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        if (jsonBody.app_secret === "r7_feishu_live_secret_xyz") {
          return sendJson(200, { code: 0, msg: "ok", tenant_access_token: "t-r7-mock-token", expire: 7200 });
        }
        return sendJson(401, { code: 10003, msg: "invalid app_secret" });
      }
      if (reqUrl.pathname === "/open-apis/bot/v3/info") {
        return sendJson(200, { code: 0, msg: "ok", bot: { app_name: "飞书实测助手", open_id: "ou_r7_feishu_bot" } });
      }
      if (reqUrl.pathname === "/open-apis/im/v1/messages" && req.method === "GET") {
        return sendJson(200, {
          code: 0,
          msg: "ok",
          data: {
            items: [
              {
                message_id: "om_remote_fs_001",
                create_time: String(Date.now() - 60_000),
                sender: { id: "ou_alice", sender_type: "user" },
                msg_type: "text",
                body: { content: JSON.stringify({ text: "远端飞书历史消息：今晚九点发版" }) },
              },
            ],
            has_more: false,
          },
        });
      }
      if (reqUrl.pathname === "/open-apis/im/v1/messages" && req.method === "POST") {
        mockFeishuOutbound.push(jsonBody);
        return sendJson(200, { code: 0, msg: "ok", data: { message_id: `om_out_${mockFeishuOutbound.length}` } });
      }
      if (reqUrl.pathname === "/callback/ws/endpoint") {
        return sendJson(200, { code: 0, msg: "ok", data: { URL: "" } });
      }

      // Telegram Bot API endpoints
      if (reqUrl.pathname.endsWith("/getMe")) {
        if (reqUrl.pathname.includes("123456:R7_TG_LIVE_TOKEN")) {
          return sendJson(200, { ok: true, result: { id: 123456, is_bot: true, username: "r7_tg_live_bot", first_name: "R7TG" } });
        }
        return sendJson(401, { ok: false, error_code: 401, description: "Unauthorized" });
      }
      if (reqUrl.pathname.endsWith("/getUpdates")) {
        return sendJson(200, { ok: true, result: [] });
      }
      if (reqUrl.pathname.endsWith("/sendMessage")) {
        return sendJson(200, { ok: true, result: { message_id: 9001 } });
      }
      return sendJson(404, { ok: false, error: "not_found" });
    });
  });
  await new Promise((r) => mockProtoServer.listen(0, "127.0.0.1", r));
  const mockAddr = mockProtoServer.address();
  const mockApiBase = `http://127.0.0.1:${mockAddr.port}`;

  // 3g-1. Real protocol live probe (`liveProbe: true`) for Feishu & Telegram + zero secret leak
  const liveProbeFs = await api.request("/api/world/accounts/test", {
    method: "POST",
    body: {
      platform: "feishu",
      botId: "cli_r7_live_fs",
      liveProbe: true,
      apiBaseUrl: mockApiBase,
      credentials: { appId: "cli_r7_live_fs", appSecret: "r7_feishu_live_secret_xyz" },
    },
  });
  assert.equal(liveProbeFs.status, 200, `live probe feishu failed: ${JSON.stringify(liveProbeFs.json)}`);
  assert.equal(liveProbeFs.json.ok, true);
  assert.equal(liveProbeFs.json.probeMode, "live");
  assert.ok(String(liveProbeFs.json.identityLabel || "").includes("飞书实测助手"), `Expected bot identity, got: ${JSON.stringify(liveProbeFs.json)}`);
  assert.ok(!JSON.stringify(liveProbeFs.json).includes("r7_feishu_live_secret_xyz"), "Live probe MUST NOT leak secret");

  const liveProbeTg = await api.request("/api/world/accounts/test", {
    method: "POST",
    body: {
      platform: "telegram",
      botId: "tg_r7_live",
      liveProbe: true,
      apiBaseUrl: mockApiBase,
      credentials: { botToken: "123456:R7_TG_LIVE_TOKEN" },
    },
  });
  assert.equal(liveProbeTg.status, 200);
  assert.equal(liveProbeTg.json.ok, true);
  assert.equal(liveProbeTg.json.probeMode, "live");
  assert.ok(String(liveProbeTg.json.identityLabel || "").includes("r7_tg_live_bot"));
  assert.ok(!JSON.stringify(liveProbeTg.json).includes("123456:R7_TG_LIVE_TOKEN"), "TG live probe MUST NOT leak token");
  console.log("PASS Round 7 live protocol probes:", liveProbeFs.json.identityLabel, "&", liveProbeTg.json.identityLabel);

  // 3g-2. Register live Feishu account (`liveTransport: true`) + verify remote history (`source: "remote"`)
  const liveFsAcc = await api.request("/api/world/accounts", {
    method: "POST",
    body: {
      name: "acc-feishu-r7-live",
      platform: "feishu",
      botId: "cli_r7_live_fs",
      botLabel: "飞书实测长连接机器人",
      agentId: "default_agent",
      autoSession: true,
      defaultOn: "mention",
      defaultBack: "reply",
      retainHistory: false,
      enabled: true,
      credentials: { appId: "cli_r7_live_fs", appSecret: "r7_feishu_live_secret_xyz" },
      config: { liveTransport: true, apiBaseUrl: mockApiBase },
    },
  });
  assert.equal(liveFsAcc.status, 201, `live feishu account save failed: ${JSON.stringify(liveFsAcc.json)}`);
  assert.ok(!JSON.stringify(liveFsAcc.json).includes("r7_feishu_live_secret_xyz"), "Account response MUST NOT leak secret");

  const r7RemoteScope = "feishu/cli_r7_live_fs/group/oc_r7_remote_room";
  const remoteHist = await api.request(`/api/world/scopes/${encodeURIComponent(r7RemoteScope)}/messages?limit=10`);
  assert.equal(remoteHist.status, 200, `remote history failed: ${JSON.stringify(remoteHist.json)}`);
  assert.equal(remoteHist.json.source, "remote", `Expected remote history source: ${JSON.stringify(remoteHist.json)}`);
  assert.ok(
    remoteHist.json.messages?.some((m) => String(m.body).includes("今晚九点发版")),
    `Expected remote message content: ${JSON.stringify(remoteHist.json)}`,
  );
  console.log("PASS Round 7 Feishu remote history (source: remote):", remoteHist.json.messages[0].body);

  // 3g-3. Real Penguin Go model calling BOTH Round 7 tools: `world_manage_binding` & `world_call_action`
  const r7ToolsSession = toolSessionId;
  const manageTask = await api.request(`/api/sessions/${encodeURIComponent(r7ToolsSession)}/tasks`, {
    method: "POST",
    body: {
      input: [
        {
          type: "text",
          text: `请立即调用 world_manage_binding 工具，把空间 ${qqScope} 的接收模式改为 on: "all" 且 retainHistory: true，然后调用 world_call_action 工具对 ${qqScope} 执行 qq.group.state 动作，最后用一句中文总结结果。`,
        },
      ],
    },
  });
  assert.equal(manageTask.status, 202, `R7 agent tools task failed: ${JSON.stringify(manageTask.json)}`);
  await waitForSessionIdle(r7ToolsSession, 60_000);
  await new Promise((r) => setTimeout(r, 800));
  const r7Trace = await parseTraceRecords(r7ToolsSession);
  const manageCall = r7Trace.find(
    (r) => r?.payload?.type === "tool_call" && r?.payload?.name === "world_manage_binding",
  );
  const actionCall = r7Trace.find(
    (r) => r?.payload?.type === "tool_call" && r?.payload?.name === "world_call_action",
  );
  assert.ok(manageCall, `Expected real Penguin Go model to call world_manage_binding (${r7Trace.length} trace records)`);
  assert.ok(actionCall, `Expected real Penguin Go model to call world_call_action (${r7Trace.length} trace records)`);
  const manageOut = r7Trace.find(
    (r) => r?.payload?.type === "tool_call_output" && r?.payload?.tool_call_id === manageCall.payload.tool_call_id,
  );
  const actionOut = r7Trace.find(
    (r) => r?.payload?.type === "tool_call_output" && r?.payload?.tool_call_id === actionCall.payload.tool_call_id,
  );
  assert.equal(manageOut?.payload?.status, "completed", `world_manage_binding failed: ${JSON.stringify(manageOut)}`);
  assert.equal(actionOut?.payload?.status, "completed", `world_call_action failed: ${JSON.stringify(actionOut)}`);
  const ovAfterAgentManage = await api.request("/api/world/overview");
  const updatedQqBinding = ovAfterAgentManage.json.bindings.find((b) => b.scopeKey === qqScope);
  assert.equal(updatedQqBinding?.on, "all", `Expected world_manage_binding to update on="all": ${JSON.stringify(updatedQqBinding)}`);
  console.log("PASS Round 7 real-model native tools: world_manage_binding & world_call_action -> completed");

  // 3g-4. Live Bidirectional `penguin world --server` CLI Sync
  if (existsSync(cliDist)) {
    const authCookie = api.getCookie();
    const runCliServer = async (cliArgs) => {
      const { stdout } = await execFileAsync(
        process.execPath,
        [cliDist, "world", "--server", baseUrl, "--token", authCookie, ...cliArgs, "--json"],
        {
          cwd: root,
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      return JSON.parse(stdout);
    };

    const cliLs = await runCliServer(["ls"]);
    assert.ok(Array.isArray(cliLs.bots) && cliLs.bots.length >= 4, "Expected CLI ls to return live bots");

    const cliRemoteHist = await runCliServer(["history", r7RemoteScope, "--limit", "5"]);
    assert.equal(cliRemoteHist.source, "remote", "Expected CLI history to receive source=remote from live Server");

    const cliBindName = "b-cli-sync-r7";
    const cliBindRes = await runCliServer([
      "binding",
      "set",
      "--name",
      cliBindName,
      "--scope",
      "qq/10088001/group/qq_cli_sync_room",
      "--session",
      broadcastSession,
      "--on",
      "mention",
      "--back",
      "reply",
    ]);
    assert.equal(cliBindRes.binding?.name, cliBindName, `CLI binding set failed: ${JSON.stringify(cliBindRes)}`);

    const ovAfterCliSet = await api.request("/api/world/overview");
    assert.ok(
      ovAfterCliSet.json.bindings.some((b) => b.name === cliBindName),
      "Expected CLI binding set to appear immediately in Server overview",
    );

    await runCliServer(["binding", "rm", cliBindName]);
    const ovAfterCliRm = await api.request("/api/world/overview");
    assert.ok(
      !ovAfterCliRm.json.bindings.some((b) => b.name === cliBindName),
      "Expected CLI binding rm to disappear immediately from Server overview",
    );
    console.log("PASS Round 7 `penguin world --server` live bidirectional CLI sync (ls / history / binding set & rm)");
  }

  // Verify the Session trace stored on disk is parseable as a native External IM Envelope!
  const qqHistSession = await api.request(`/api/sessions/${encodeURIComponent(qqSession)}/history`);
  assert.equal(qqHistSession.status, 200);
  const sseText = typeof qqHistSession.json === "string" ? qqHistSession.json : JSON.stringify(qqHistSession.json);
  const traceRecords = [];
  for (const line of sseText.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    try {
      const evt = JSON.parse(line.slice(6));
      if (typeof evt.text === "string") {
        for (const row of evt.text.split("\n").filter(Boolean)) {
          try { traceRecords.push(JSON.parse(row)); } catch {}
        }
      }
    } catch {}
  }
  const userRec = traceRecords.find((r) => r?.payload?.role === "user" && typeof r?.payload?.text === "string");
  assert.ok(userRec, `Expected user record in session SSE history (${traceRecords.length} trace records parsed)`);
  const envObj = JSON.parse(userRec.payload.text);
  assert.equal(envObj.origin?.platform, "qq");
  assert.equal(envObj.attachments?.[0]?.kind, "voice");
  assert.equal(envObj.attachments?.[0]?.transcript, "platform_asr");
  console.log("PASS canonical external IM envelope stored in Session trace:", envObj.origin.platform, envObj.attachments[0].transcript);

  console.log("=== 4. KILL Penguin Server process and RESTART for true process-level self-healing ===");
  await stopServer(server1.child);
  server1 = null;

  server2 = startServer();
  const { claimUrl: claimUrl2 } = await server2.ready;
  const api2 = createClient();
  await api2.signIn(claimUrl2);

  // Check rehydrated status & local history WITHOUT re-configuring anything!
  const status2 = await api2.request("/api/world/runtime/status");
  assert.equal(status2.status, 200);
  assert.equal(status2.json.online, true);
  assert.ok(status2.json.bindingCount >= 5, `Expected persisted bindings restored, got ${status2.json.bindingCount}`);
  assert.ok(status2.json.accountCount >= 4, `Expected persisted accounts restored, got ${status2.json.accountCount}`);

  const fsHistAfterRestart = await api2.request(`/api/world/scopes/${encodeURIComponent(fsScope)}/messages?limit=10`);
  assert.equal(fsHistAfterRestart.status, 200);
  assert.ok(fsHistAfterRestart.json.messages.length >= 2, "Expected persisted Feishu local history to survive process restart");

  // Send follow-up Feishu message asking real Penguin Go model to recall the pre-restart secret code 8426!
  const fsRecall = await api2.request("/api/world/runtime/ingest", {
    method: "POST",
    body: {
      platform: "feishu",
      botId: "cli_e2e_fs",
      scopeKey: fsScope,
      frame: {
        schema: "2.0",
        header: { event_type: "im.message.receive_v1", app_id: "cli_e2e_fs", tenant_key: "tenant_e2e" },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: "ou_bob" } },
          message: {
            message_id: "om_fs_e2e_002_post_restart",
            chat_id: "oc_dev_group",
            chat_type: "group",
            thread_id: "omt_release_42",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 刚才记住的飞书发布暗号是什么数字？只回答四位数字" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_self" }, name: "飞书测试机器人" }],
          },
        },
      },
      waitForReplyMs: 45_000,
    },
  });
  assert.equal(fsRecall.status, 200, `Post-restart Feishu ingest failed: ${JSON.stringify(fsRecall.json)}`);
  assert.equal(fsRecall.json.outcome, "dispatched");
  assert.equal(fsRecall.json.sessionId, fsSession, "Must route to exact same persisted Feishu Session after restart");
  assert.ok(fsRecall.json.receipts?.length >= 1, `Expected post-restart reply receipt: ${JSON.stringify(fsRecall.json)}`);
  assert.ok(
    fsRecall.json.receipts[0].text.includes("8426"),
    `Expected Penguin Go model to recall pre-restart secret 8426, got: ${fsRecall.json.receipts[0].text}`,
  );
  console.log("PASS PROCESS-RESTART SELF-HEALING + CONTEXT RECALL:", fsRecall.json.receipts[0].text.trim());

  console.log("\n=== ALL ZERO-SEED INTEGRATED E2E + REAL MODEL + PROCESS-RESTART CHECKS PASSED! ===");
} finally {
  if (mockProtoServer) {
    await new Promise((r) => mockProtoServer.close(r));
  }
  await stopServer(server1?.child);
  await stopServer(server2?.child);
  try {
    rmSync(homeDir, { recursive: true, force: true });
  } catch {}
}
