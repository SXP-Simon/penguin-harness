import { createCipheriv, createVerify, generateKeyPairSync, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILTIN_PLATFORM_MANIFESTS,
  PLATFORM_SETUP_GUIDES,
  WORLD_PLATFORMS,
  buildScopeCapabilityMatrix,
  checkBindingCompatibility,
  diagnoseBotSetupFallback,
} from "../src/world-capabilities.js";
import type { WorldAccountRecord } from "../src/world-vocabulary.js";
import {
  DiscordWorldTransport,
  TelegramWorldTransport,
  WeChatWorldTransport,
  WorldTransportSupervisor,
  normalizeDiscordEmojiForUrl,
  normalizeGitHubReaction,
  normalizeQQNativeMarkdown,
  signGitHubAppJwt,
  splitDiscordMessage,
  splitQQMessageChunks,
  splitTelegramMessage,
  type WorldTransportInboundPayload,
} from "../src/world-transports/index.js";
import {
  DEFAULT_MOCK_CREDENTIALS,
  MockPlatformGateways,
} from "./helpers/mock-platform-gateways.js";

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeAccount(
  platform: WorldAccountRecord["platform"],
  botId: string,
  config: Record<string, unknown>,
  enabled = true,
): WorldAccountRecord {
  const now = new Date().toISOString();
  return {
    name: `acc-${platform}-${botId}`,
    platform,
    botId,
    botLabel: `${platform} bot`,
    agentId: "agent-default",
    autoSession: false,
    defaultOn: "mention",
    defaultBack: "reply",
    retainHistory: false,
    enabled,
    config,
    createdAt: now,
    updatedAt: now,
  };
}

describe("World 5-Platform Live Transports & Supervisor", () => {
  let mock: MockPlatformGateways;
  let tmpDir: string;
  let supervisor: WorldTransportSupervisor;
  let inboundEvents: WorldTransportInboundPayload[];

  beforeEach(async () => {
    mock = new MockPlatformGateways();
    await mock.start();
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "penguin-world-transports-"));
    inboundEvents = [];
    supervisor = new WorldTransportSupervisor({
      credentialStorePath: path.join(tmpDir, "vault.json"),
      mediaStagingDir: path.join(tmpDir, "media"),
      onInbound: (payload) => {
        inboundEvents.push(payload);
      },
    });
  });

  afterEach(async () => {
    await supervisor.stopAll();
    await mock.stop();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("1. Live credential probe succeeds with sanitized bot identity AND rejects invalid secrets cleanly with ZERO secret leakage across all 5 platforms", async () => {
    // Valid probes
    const qqOk = await supervisor.probeAccount({
      platform: "qq",
      botId: mock.creds.qq.appId,
      credentials: { appId: mock.creds.qq.appId, appSecret: mock.creds.qq.appSecret },
      apiBaseUrl: mock.apiBaseUrl("qq"),
      liveProbe: true,
    });
    expect(qqOk.ok).toBe(true);
    expect(qqOk.identityLabel).toContain(mock.creds.qq.appId);
    expect(JSON.stringify(qqOk)).not.toContain(mock.creds.qq.appSecret);

    const fsOk = await supervisor.probeAccount({
      platform: "feishu",
      botId: mock.creds.feishu.appId,
      credentials: { appId: mock.creds.feishu.appId, appSecret: mock.creds.feishu.appSecret },
      apiBaseUrl: mock.apiBaseUrl("feishu"),
      liveProbe: true,
    });
    expect(fsOk.ok).toBe(true);
    expect(fsOk.identityLabel).toContain("Penguin 飞书助手");
    expect(fsOk.identityLabel).toContain("ou_bot_feishu_01");
    expect(JSON.stringify(fsOk)).not.toContain(mock.creds.feishu.appSecret);

    const tgOk = await supervisor.probeAccount({
      platform: "telegram",
      botId: "tg-bot",
      credentials: { botToken: mock.creds.telegram.botToken },
      apiBaseUrl: mock.apiBaseUrl("telegram"),
      liveProbe: true,
    });
    expect(tgOk.ok).toBe(true);
    expect(tgOk.identityLabel).toBe("@penguin_tg_bot");
    expect(JSON.stringify(tgOk)).not.toContain(mock.creds.telegram.botToken);

    const dcOk = await supervisor.probeAccount({
      platform: "discord",
      botId: "dc-bot",
      credentials: { botToken: mock.creds.discord.botToken },
      apiBaseUrl: mock.apiBaseUrl("discord"),
      liveProbe: true,
    });
    expect(dcOk.ok).toBe(true);
    expect(dcOk.identityLabel).toContain("PenguinDiscordBot");
    expect(JSON.stringify(dcOk)).not.toContain(mock.creds.discord.botToken);

    const wxOk = await supervisor.probeAccount({
      platform: "wechat",
      botId: "wx-bot",
      credentials: { botToken: mock.creds.wechat.botToken },
      apiBaseUrl: mock.apiBaseUrl("wechat"),
      liveProbe: true,
    });
    expect(wxOk.ok).toBe(true);
    expect(wxOk.identityLabel).toContain("wx-bot");
    expect(JSON.stringify(wxOk)).not.toContain(mock.creds.wechat.botToken);

    // Invalid credential probes — mock server deliberately echoes secret in error body to verify strict redaction!
    const badSecrets = {
      qq: "BAD_QQ_SECRET_SHOULD_NOT_LEAK_111",
      feishu: "BAD_FS_SECRET_SHOULD_NOT_LEAK_222",
      telegram: "99999:BAD_TG_SECRET_SHOULD_NOT_LEAK_333",
      discord: "BAD_DC_SECRET_SHOULD_NOT_LEAK_444",
      wechat: "BAD_WX_SECRET_SHOULD_NOT_LEAK_555",
    };

    const qqBad = await supervisor.probeAccount({
      platform: "qq",
      botId: mock.creds.qq.appId,
      credentials: { appId: mock.creds.qq.appId, appSecret: badSecrets.qq },
      apiBaseUrl: mock.apiBaseUrl("qq"),
      liveProbe: true,
    });
    expect(qqBad.ok).toBe(false);
    expect(qqBad.stage).toBe("credential.verify");
    expect(qqBad.detail).toMatch(/凭证|校验失败/);
    expect(JSON.stringify(qqBad)).not.toContain(badSecrets.qq);

    const fsBad = await supervisor.probeAccount({
      platform: "feishu",
      botId: mock.creds.feishu.appId,
      credentials: { appId: mock.creds.feishu.appId, appSecret: badSecrets.feishu },
      apiBaseUrl: mock.apiBaseUrl("feishu"),
      liveProbe: true,
    });
    expect(fsBad.ok).toBe(false);
    expect(fsBad.stage).toBe("credential.verify");
    expect(fsBad.detail).toMatch(/飞书|凭证/);
    expect(JSON.stringify(fsBad)).not.toContain(badSecrets.feishu);

    const tgBad = await supervisor.probeAccount({
      platform: "telegram",
      botId: "tg-bot",
      credentials: { botToken: badSecrets.telegram },
      apiBaseUrl: mock.apiBaseUrl("telegram"),
      liveProbe: true,
    });
    expect(tgBad.ok).toBe(false);
    expect(tgBad.stage).toBe("credential.verify");
    expect(tgBad.detail).toMatch(/Telegram|校验失败/);
    expect(JSON.stringify(tgBad)).not.toContain(badSecrets.telegram);

    const dcBad = await supervisor.probeAccount({
      platform: "discord",
      botId: "dc-bot",
      credentials: { botToken: badSecrets.discord },
      apiBaseUrl: mock.apiBaseUrl("discord"),
      liveProbe: true,
    });
    expect(dcBad.ok).toBe(false);
    expect(dcBad.stage).toBe("credential.verify");
    expect(dcBad.detail).toMatch(/Discord|校验失败/);
    expect(JSON.stringify(dcBad)).not.toContain(badSecrets.discord);

    const wxBad = await supervisor.probeAccount({
      platform: "wechat",
      botId: "wx-bot",
      credentials: { botToken: badSecrets.wechat },
      apiBaseUrl: mock.apiBaseUrl("wechat"),
      liveProbe: true,
    });
    expect(wxBad.ok).toBe(false);
    expect(wxBad.stage).toBe("credential.verify");
    expect(wxBad.detail).toMatch(/微信|过期|失败/);
    expect(JSON.stringify(wxBad)).not.toContain(badSecrets.wechat);
  });

  it("2. Real WS & Long-Polling inbound reception + automatic reconnect after sudden WS drop (QQ, Feishu, Discord) + offset/context_token preservation (Telegram, WeChat)", async () => {
    // Start all 5 live transports against real local HTTP+WS mock gateways
    await supervisor.startTransport("qq", mock.creds.qq.appId, {
      credentials: mock.creds.qq,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("qq"), reconnectBaseMs: 40, heartbeatMs: 120 },
    });
    await supervisor.startTransport("feishu", mock.creds.feishu.appId, {
      credentials: mock.creds.feishu,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("feishu"), reconnectBaseMs: 40, heartbeatMs: 120 },
    });
    await supervisor.startTransport("discord", "dc-bot", {
      credentials: mock.creds.discord,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("discord"), reconnectBaseMs: 40, heartbeatMs: 120 },
    });
    await supervisor.startTransport("telegram", "tg-bot", {
      credentials: mock.creds.telegram,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("telegram"), pollIntervalMs: 30 },
    });
    await supervisor.startTransport("wechat", "wx-bot", {
      credentials: mock.creds.wechat,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("wechat"), pollIntervalMs: 30 },
    });

    await waitFor(
      () =>
        supervisor.getStatus("qq", mock.creds.qq.appId).state === "connected" &&
        supervisor.getStatus("feishu", mock.creds.feishu.appId).state === "connected" &&
        supervisor.getStatus("discord", "dc-bot").state === "connected",
    );

    // Push inbound frames over real WS & long-poll
    mock.pushQQEvent("GROUP_AT_MESSAGE_CREATE", {
      id: "qq_in_1",
      group_openid: "grp_alpha",
      content: "<@!102030405> 你好 QQ",
      author: { member_openid: "u_qq_1" },
    });
    mock.pushFeishuEvent({
      sender: { sender_type: "user", sender_id: { open_id: "ou_user_1" } },
      message: {
        message_id: "om_in_1",
        chat_id: "oc_chat_1",
        chat_type: "group",
        thread_id: "omt_thread_9",
        root_id: "om_root_1",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 飞书话题测试" }),
        mentions: [{ key: "@_user_1", name: "Penguin", id: { open_id: "ou_bot_feishu_01" } }],
      },
    });
    mock.pushDiscordEvent("MESSAGE_CREATE", {
      id: "dc_in_1",
      guild_id: "5001",
      channel_id: "6001",
      content: "Hello Discord",
      author: { id: "7001", username: "Alice" },
    });

    const tgUpdateId1 = mock.enqueueTelegramUpdate({
      message_id: 201,
      chat: { id: -10012345, type: "supergroup", is_forum: true, title: "TG Forum" },
      message_thread_id: 42,
      is_topic_message: true,
      from: { id: 301, first_name: "Bob" },
      text: "Hello TG Topic",
    });

    mock.enqueueWeChatMessage({
      message_id: "wx_in_1",
      from_user_id: "wx_peer_alice",
      message_type: 1,
      context_token: "ctx_tok_alice_v1",
      item_list: [{ type: 1, text_item: { text: "你好微信" } }],
    });

    await waitFor(() => inboundEvents.length >= 5);

    const qqIn = inboundEvents.find((e) => e.platform === "qq" && e.scopeKey?.includes("grp_alpha"));
    expect(qqIn).toBeDefined();
    expect(qqIn?.chatLabel).toBe("QQ 核心测试群");
    expect((qqIn?.frame?.d as Record<string, unknown> | undefined)?.group_name).toBe("QQ 核心测试群");
    const qqInfoAction = await supervisor.callAction("qq", mock.creds.qq.appId, {
      scopeKey: `qq/${mock.creds.qq.appId}/group/grp_alpha`,
      chatId: "grp_alpha",
      chatKind: "group",
      action: "qq.group.info",
    });
    expect(qqInfoAction.ok).toBe(true);
    expect(qqInfoAction.result?.group_name).toBe("QQ 核心测试群");
    // 11253 whitelist restriction gracefully returns null without crashing inbound handling
    const qqNoPerm = await supervisor.callAction("qq", mock.creds.qq.appId, {
      scopeKey: `qq/${mock.creds.qq.appId}/group/grp_no_perm`,
      chatId: "grp_no_perm",
      chatKind: "group",
      action: "qq.group.info",
    });
    expect(qqNoPerm.ok).toBe(false);
    expect(qqNoPerm.errorMessage).toContain("11253");
    const fsIn = inboundEvents.find((e) => e.platform === "feishu");
    expect(fsIn?.scopeKey).toContain("omt_thread_9");
    expect(inboundEvents.some((e) => e.platform === "discord" && e.scopeKey?.includes("6001"))).toBe(true);

    const tgIn = inboundEvents.find((e) => e.platform === "telegram");
    expect(tgIn?.scopeKey).toContain("topic/42");
    await waitFor(() => mock.telegramPollOffsets.includes(tgUpdateId1 + 1));

    const wxIn = inboundEvents.find((e) => e.platform === "wechat");
    expect(wxIn?.contextToken).toBe("ctx_tok_alice_v1");
    const wxTransport = supervisor.getTransport("wechat", "wx-bot") as WeChatWorldTransport;
    expect(wxTransport.getContextToken("wx_peer_alice")).toBe("ctx_tok_alice_v1");

    // Deliberately drop all 3 WS connections (abrupt TCP destroy) and verify exponential auto-reconnect!
    const beforeQQ = mock.wsConnectionCounts.qq;
    const beforeFS = mock.wsConnectionCounts.feishu;
    const beforeDC = mock.wsConnectionCounts.discord;
    mock.dropAllWs("qq", "destroy");
    mock.dropAllWs("feishu", "destroy");
    mock.dropAllWs("discord", "destroy");

    await waitFor(
      () =>
        mock.wsConnectionCounts.qq > beforeQQ &&
        mock.wsConnectionCounts.feishu > beforeFS &&
        mock.wsConnectionCounts.discord > beforeDC &&
        supervisor.getStatus("qq", mock.creds.qq.appId).state === "connected" &&
        supervisor.getStatus("feishu", mock.creds.feishu.appId).state === "connected" &&
        supervisor.getStatus("discord", "dc-bot").state === "connected",
    );

    // Confirm post-reconnect message delivery still works
    mock.pushQQEvent("C2C_MESSAGE_CREATE", {
      id: "qq_in_after_reconnect",
      content: "重连后消息",
      author: { user_openid: "u_qq_reconnect" },
    });
    await waitFor(() =>
      inboundEvents.some(
        (e) =>
          e.platform === "qq" &&
          (e.frame.d as { id?: string } | undefined)?.id === "qq_in_after_reconnect",
      ),
    );
  });

  it("3. Discord automatic <3s immediate Interaction ACK (type: 5) verified on mock gateway", async () => {
    await supervisor.startTransport("discord", "dc-bot", {
      credentials: mock.creds.discord,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("discord"), reconnectBaseMs: 50 },
    });
    await waitFor(() => supervisor.getStatus("discord", "dc-bot").state === "connected");

    const pushedAt = Date.now();
    mock.pushDiscordEvent("INTERACTION_CREATE", {
      id: "9988776655",
      token: "interaction_ephemeral_tok_abc",
      type: 3,
      guild_id: "5001",
      channel_id: "6001",
      data: { custom_id: "approve_share" },
      member: { user: { id: "7001", username: "Alice" } },
    });

    await waitFor(() => mock.discordInteractionAcks.length === 1);
    const ack = mock.discordInteractionAcks[0]!;
    expect(ack.interactionId).toBe("9988776655");
    expect(ack.token).toBe("interaction_ephemeral_tok_abc");
    expect(ack.body).toEqual({ type: 5 });
    expect(ack.receivedAtMs - pushedAt).toBeLessThan(3_000);

    await waitFor(() =>
      inboundEvents.some((e) => e.platform === "discord" && e.interactionId === "9988776655"),
    );
  });

  it("4. Outbound reply/proactive send + binary image/file download & upload across platforms + ephemeral media cleanup when retain=false", async () => {
    // Configure scope media retention policy: scope ending with "/ephemeral" has retain=false!
    await supervisor.stopAll();
    supervisor = new WorldTransportSupervisor({
      credentialStorePath: path.join(tmpDir, "vault.json"),
      mediaStagingDir: path.join(tmpDir, "media"),
      shouldRetainScopeMedia: (scopeKey) => !scopeKey.includes("ephemeral"),
      onInbound: (payload) => {
        inboundEvents.push(payload);
      },
    });

    // Register binary fixtures on mock gateway
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const pdfBytes = Buffer.from("%PDF-1.7 mock report bytes");
    mock.registerMedia("qq_img_1", pngBytes, "image/png");
    mock.registerMedia("img_key_fs_1", pngBytes, "image/png");
    mock.registerMedia("tg_doc_1", pdfBytes, "application/pdf");
    mock.registerMedia("dc_att_1", pngBytes, "image/png");

    // Encrypt WeChat inbound media with AES-128-ECB to verify real decryption!
    const wxAesKey = randomBytes(16);
    const cipher = createCipheriv("aes-128-ecb", wxAesKey, null);
    const wxEncrypted = Buffer.concat([cipher.update(pngBytes), cipher.final()]);
    mock.registerMedia("wx_enc_img_1", wxEncrypted, "application/octet-stream");

    // Local test file for outbound uploads
    const uploadImgPath = path.join(tmpDir, "outbound.png");
    const uploadDocPath = path.join(tmpDir, "notes.txt");
    await fsp.writeFile(uploadImgPath, pngBytes);
    await fsp.writeFile(uploadDocPath, Buffer.from("hello attachment file"));

    // Start all 5 transports
    await supervisor.startTransport("qq", mock.creds.qq.appId, {
      credentials: mock.creds.qq,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("qq") },
    });
    await supervisor.startTransport("feishu", mock.creds.feishu.appId, {
      credentials: mock.creds.feishu,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("feishu") },
    });
    await supervisor.startTransport("telegram", "tg-bot", {
      credentials: mock.creds.telegram,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("telegram"), pollIntervalMs: 25 },
    });
    await supervisor.startTransport("discord", "dc-bot", {
      credentials: mock.creds.discord,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("discord") },
    });
    await supervisor.startTransport("wechat", "wx-bot", {
      credentials: mock.creds.wechat,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("wechat"), pollIntervalMs: 25 },
    });

    await waitFor(
      () =>
        supervisor.getStatus("qq", mock.creds.qq.appId).state === "connected" &&
        supervisor.getStatus("feishu", mock.creds.feishu.appId).state === "connected" &&
        supervisor.getStatus("discord", "dc-bot").state === "connected",
    );

    // A) Inbound attachment download + ephemeral cleanup when retain=false (QQ ephemeral group)
    mock.pushQQEvent("GROUP_AT_MESSAGE_CREATE", {
      id: "qq_media_msg",
      group_openid: "ephemeral_grp",
      content: "看图",
      author: { member_openid: "u1" },
      attachments: [
        {
          url: mock.mediaUrl("qq", "qq_img_1"),
          filename: "pic.png",
          content_type: "image/png",
        },
      ],
    });
    // Feishu inbound image download
    mock.pushFeishuEvent({
      sender: { sender_type: "user", sender_id: { open_id: "ou_u1" } },
      message: {
        message_id: "om_img_1",
        chat_id: "oc_fs_1",
        chat_type: "group",
        message_type: "image",
        content: JSON.stringify({ image_key: "img_key_fs_1" }),
      },
    });
    // Telegram inbound document download
    mock.enqueueTelegramUpdate({
      message_id: 501,
      chat: { id: -100999, type: "supergroup" },
      from: { id: 888, first_name: "Carol" },
      document: { file_id: "tg_doc_1", file_name: "report.pdf" },
    });
    // Discord inbound image download
    mock.pushDiscordEvent("MESSAGE_CREATE", {
      id: "dc_img_1",
      guild_id: "5001",
      channel_id: "6001",
      content: "chart",
      author: { id: "7001", username: "Alice" },
      attachments: [
        {
          id: "dc_att_1",
          url: mock.mediaUrl("discord", "dc_att_1"),
          filename: "chart.png",
          content_type: "image/png",
        },
      ],
    });
    // WeChat inbound encrypted image download + context_token capture
    mock.enqueueWeChatMessage({
      message_id: "wx_img_1",
      from_user_id: "wx_peer_media",
      message_type: 1,
      context_token: "ctx_tok_media_1",
      item_list: [
        {
          type: 2,
          image_item: {
            aeskey: wxAesKey.toString("hex"),
            media: { full_url: mock.mediaUrl("wechat", "wx_enc_img_1") },
          },
        },
      ],
    });

    await waitFor(() => inboundEvents.length >= 5);

    const qqMediaEvt = inboundEvents.find((e) => e.platform === "qq");
    expect(qqMediaEvt?.attachments?.[0]?.localPath).toBeTruthy();
    const ephemeralPath = qqMediaEvt!.attachments![0]!.localPath!;
    expect(fs.existsSync(ephemeralPath)).toBe(true);
    expect(await fsp.readFile(ephemeralPath)).toEqual(pngBytes);

    // Ephemeral cleanup deletes the file when retainHistory === false!
    const deletedCount = await supervisor.cleanupEphemeralMedia(qqMediaEvt!.scopeKey!);
    expect(deletedCount).toBe(1);
    expect(fs.existsSync(ephemeralPath)).toBe(false);

    // Verify Feishu, Telegram, Discord, and AES-decrypted WeChat attachments
    const fsMediaEvt = inboundEvents.find((e) => e.platform === "feishu");
    expect(await fsp.readFile(fsMediaEvt!.attachments![0]!.localPath!)).toEqual(pngBytes);

    const tgMediaEvt = inboundEvents.find((e) => e.platform === "telegram");
    expect(await fsp.readFile(tgMediaEvt!.attachments![0]!.localPath!)).toEqual(pdfBytes);

    const dcMediaEvt = inboundEvents.find((e) => e.platform === "discord");
    expect(await fsp.readFile(dcMediaEvt!.attachments![0]!.localPath!)).toEqual(pngBytes);

    const wxMediaEvt = inboundEvents.find((e) => e.platform === "wechat");
    expect(await fsp.readFile(wxMediaEvt!.attachments![0]!.localPath!)).toEqual(pngBytes);

    // B) Outbound sends & media uploads across all 5 platforms
    const qqSend = await supervisor.sendMessage("qq", mock.creds.qq.appId, {
      scopeKey: "qq/bot/group/grp_1",
      chatKind: "group",
      chatId: "grp_1",
      replyToMessageId: "qq_in_1",
      text: "QQ 收到",
      mode: "reply",
      attachments: [{ kind: "image", filePath: uploadImgPath, fileName: "outbound.png" }],
    });
    expect(qqSend.ok).toBe(true);
    expect(mock.uploadedMedia.some((u) => u.platform === "qq" && u.bytes.equals(pngBytes))).toBe(true);

    const fsSend = await supervisor.sendMessage("feishu", mock.creds.feishu.appId, {
      scopeKey: "feishu/bot/group/oc_1/thread/omt_1",
      chatKind: "group",
      chatId: "oc_1",
      threadId: "omt_1",
      replyToMessageId: "om_in_1",
      text: "**飞书回复**",
      markdown: true,
      mode: "reply",
      attachments: [{ kind: "file", filePath: uploadDocPath, fileName: "notes.txt" }],
    });
    expect(fsSend.ok).toBe(true);
    expect(mock.uploadedMedia.some((u) => u.platform === "feishu" && u.fileName === "notes.txt")).toBe(true);

    const tgSend = await supervisor.sendMessage("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-10012345/topic/42",
      chatKind: "group",
      chatId: "-10012345",
      threadId: "42",
      replyToMessageId: "201",
      text: "TG 回复",
      mode: "reply",
      attachments: [{ kind: "image", filePath: uploadImgPath, fileName: "outbound.png" }],
    });
    expect(tgSend.ok).toBe(true);
    const tgTextRecord = mock.outboundSends.find(
      (s) => s.platform === "telegram" && s.path.endsWith("/sendMessage"),
    );
    expect(tgTextRecord?.body?.message_thread_id).toBe(42);
    expect(tgTextRecord?.body?.reply_to_message_id).toBe(201);
    expect(mock.uploadedMedia.some((u) => u.platform === "telegram" && u.bytes.equals(pngBytes))).toBe(true);

    const dcSend = await supervisor.sendMessage("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/6001",
      chatKind: "group",
      chatId: "6001",
      text: "Discord 主动发送",
      mode: "send",
      attachments: [{ kind: "image", filePath: uploadImgPath, fileName: "outbound.png" }],
    });
    expect(dcSend.ok).toBe(true);
    expect(mock.uploadedMedia.some((u) => u.platform === "discord" && u.bytes.equals(pngBytes))).toBe(true);

    // WeChat graceful refusal when context_token is missing for an unknown peer
    const wxNoCtx = await supervisor.sendMessage("wechat", "wx-bot", {
      scopeKey: "wechat/wx-bot/private/wx_unknown_peer",
      chatKind: "private",
      chatId: "wx_unknown_peer",
      text: "不应发出",
      mode: "send",
    });
    expect(wxNoCtx.ok).toBe(false);
    expect(wxNoCtx.errorCode).toBe("wechat_context_token_missing");

    // WeChat send succeeds using automatically tracked context_token + uploads AES-encrypted media!
    const wxOkSend = await supervisor.sendMessage("wechat", "wx-bot", {
      scopeKey: "wechat/wx-bot/private/wx_peer_media",
      chatKind: "private",
      chatId: "wx_peer_media",
      text: "微信自动携带 context_token 回复",
      mode: "reply",
      attachments: [{ kind: "image", filePath: uploadImgPath, fileName: "outbound.png" }],
    });
    expect(wxOkSend.ok).toBe(true);
    expect(mock.uploadedMedia.some((u) => u.platform === "wechat" && u.sizeBytes >= pngBytes.length)).toBe(true);
    const wxSentRecord = mock.outboundSends.find((s) => s.platform === "wechat");
    expect((wxSentRecord?.body?.msg as { context_token?: string } | undefined)?.context_token).toBe(
      "ctx_tok_media_1",
    );
  });

  it("5. Remote history fetch for Feishu & Discord returns source='remote'; QQ/Telegram/WeChat return supported=false", async () => {
    mock.seedFeishuHistory("oc_hist_chat", [
      {
        message_id: "om_h2",
        create_time: String(Date.now() - 1000),
        sender: { id: "ou_u2", sender_type: "user" },
        body: { content: JSON.stringify({ text: "第二条飞书历史" }) },
      },
      {
        message_id: "om_h1",
        create_time: String(Date.now() - 5000),
        sender: { id: "ou_u1", sender_type: "user" },
        body: { content: JSON.stringify({ text: "第一条飞书历史" }) },
      },
    ]);
    mock.seedDiscordHistory("6009", [
      {
        id: "dc_h2",
        channel_id: "6009",
        content: "Second Discord msg",
        timestamp: new Date(Date.now() - 1000).toISOString(),
        author: { id: "7002", username: "Bob" },
      },
      {
        id: "dc_h1",
        channel_id: "6009",
        content: "First Discord msg",
        timestamp: new Date(Date.now() - 5000).toISOString(),
        author: { id: "7001", username: "Alice" },
      },
    ]);

    await supervisor.startTransport("feishu", mock.creds.feishu.appId, {
      credentials: mock.creds.feishu,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("feishu") },
    });
    await supervisor.startTransport("discord", "dc-bot", {
      credentials: mock.creds.discord,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("discord") },
    });
    await supervisor.startTransport("qq", mock.creds.qq.appId, {
      credentials: mock.creds.qq,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("qq") },
    });
    await supervisor.startTransport("telegram", "tg-bot", {
      credentials: mock.creds.telegram,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("telegram"), pollIntervalMs: 50 },
    });
    await supervisor.startTransport("wechat", "wx-bot", {
      credentials: mock.creds.wechat,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("wechat"), pollIntervalMs: 50 },
    });

    const fsHist = await supervisor.fetchRemoteHistory("feishu", mock.creds.feishu.appId, {
      scopeKey: "feishu/bot/group/oc_hist_chat",
      chatId: "oc_hist_chat",
      chatKind: "group",
      limit: 10,
    });
    expect(fsHist.ok).toBe(true);
    expect(fsHist.supported).toBe(true);
    expect(fsHist.source).toBe("remote");
    expect(fsHist.messages.map((m) => m.body)).toEqual(["第一条飞书历史", "第二条飞书历史"]);

    const dcHist = await supervisor.fetchRemoteHistory("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/6009",
      chatId: "6009",
      chatKind: "group",
      limit: 10,
    });
    expect(dcHist.ok).toBe(true);
    expect(dcHist.supported).toBe(true);
    expect(dcHist.source).toBe("remote");
    expect(dcHist.messages.map((m) => m.body)).toEqual(["First Discord msg", "Second Discord msg"]);

    for (const [platform, botId] of [
      ["qq", mock.creds.qq.appId],
      ["telegram", "tg-bot"],
      ["wechat", "wx-bot"],
    ] as const) {
      const h = await supervisor.fetchRemoteHistory(platform, botId, {
        scopeKey: `${platform}/${botId}/group/c1`,
        chatId: "c1",
        chatKind: "group",
        limit: 10,
      });
      expect(h.ok).toBe(true);
      expect(h.supported).toBe(false);
      expect(h.source).toBe("none");
    }
  });

  it("6. Platform-specific callAction executes real endpoints (qq.group.state, feishu.card.update, telegram.topic.create, reaction.add)", async () => {
    await supervisor.startTransport("qq", mock.creds.qq.appId, {
      credentials: mock.creds.qq,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("qq") },
    });
    await supervisor.startTransport("feishu", mock.creds.feishu.appId, {
      credentials: mock.creds.feishu,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("feishu") },
    });
    await supervisor.startTransport("telegram", "tg-bot", {
      credentials: mock.creds.telegram,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("telegram"), pollIntervalMs: 50 },
    });
    await supervisor.startTransport("discord", "dc-bot", {
      credentials: mock.creds.discord,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("discord") },
    });

    const qqState = await supervisor.callAction("qq", mock.creds.qq.appId, {
      scopeKey: "qq/bot/group/grp_state_1",
      chatId: "grp_state_1",
      chatKind: "group",
      action: "qq.group.state",
    });
    expect(qqState.ok).toBe(true);
    expect(qqState.result?.push_enabled).toBe(true);

    const fsCard = await supervisor.callAction("feishu", mock.creds.feishu.appId, {
      scopeKey: "feishu/bot/group/oc_1",
      chatId: "oc_1",
      chatKind: "group",
      action: "feishu.card.update",
      eventId: "om_card_99",
      args: { markdown: "## 更新后的卡片" },
    });
    expect(fsCard.ok).toBe(true);
    expect(fsCard.result?.updated).toBe(true);

    const fsReact = await supervisor.callAction("feishu", mock.creds.feishu.appId, {
      scopeKey: "feishu/bot/group/oc_1",
      chatId: "oc_1",
      chatKind: "group",
      action: "reaction.add",
      eventId: "om_card_99",
      args: { emojiType: "DONE" },
    });
    expect(fsReact.ok).toBe(true);

    const tgTopic = await supervisor.callAction("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-10012345",
      chatId: "-10012345",
      chatKind: "group",
      action: "telegram.topic.create",
      args: { name: "发布评审" },
    });
    expect(tgTopic.ok).toBe(true);
    expect(tgTopic.result?.message_thread_id).toBe(777);

    const tgReact = await supervisor.callAction("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-10012345",
      chatId: "-10012345",
      chatKind: "group",
      action: "reaction.add",
      eventId: "201",
      args: { emoji: "🔥" },
    });
    expect(tgReact.ok).toBe(true);

    const dcReact = await supervisor.callAction("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/6001",
      chatId: "6001",
      chatKind: "group",
      action: "reaction.add",
      eventId: "dc_msg_42",
      args: { emoji: "✅" },
    });
    expect(dcReact.ok).toBe(true);
    expect(mock.actions.map((a) => `${a.platform}:${a.action}`)).toEqual(
      expect.arrayContaining([
        "qq:qq.group.state",
        "feishu:feishu.card.update",
        "feishu:reaction.add",
        "telegram:telegram.topic.create",
        "telegram:reaction.add",
        "discord:reaction.add",
      ]),
    );
  });

  it("7. Supervisor credential vault persists across supervisor restart and NEVER leaks secrets in status or probe", async () => {
    const vaultPath = path.join(tmpDir, "persisted-vault.json");
    const sup1 = new WorldTransportSupervisor({ credentialStorePath: vaultPath });
    sup1.setCredentials("qq", DEFAULT_MOCK_CREDENTIALS.qq.appId, DEFAULT_MOCK_CREDENTIALS.qq);
    sup1.setCredentials("telegram", "tg-bot", DEFAULT_MOCK_CREDENTIALS.telegram);
    await sup1.stopAll();

    // New supervisor instance reloads persisted vault from disk
    const sup2 = new WorldTransportSupervisor({ credentialStorePath: vaultPath });
    try {
      expect(sup2.hasCredentials("qq", DEFAULT_MOCK_CREDENTIALS.qq.appId)).toBe(true);
      expect(sup2.hasCredentials("telegram", "tg-bot")).toBe(true);

      // Sync account with config.liveTransport=true without passing credentials again!
      await sup2.syncAccounts([
        makeAccount("qq", DEFAULT_MOCK_CREDENTIALS.qq.appId, {
          liveTransport: true,
          apiBaseUrl: mock.apiBaseUrl("qq"),
        }),
        makeAccount("telegram", "tg-bot", {
          liveTransport: true,
          apiBaseUrl: mock.apiBaseUrl("telegram"),
          pollIntervalMs: 40,
        }),
      ]);

      await waitFor(
        () => sup2.getStatus("qq", DEFAULT_MOCK_CREDENTIALS.qq.appId).state === "connected",
      );

      // Probe using vaulted credentials (omitting credentials from request!)
      const probeRes = await sup2.probeAccount({
        platform: "telegram",
        botId: "tg-bot",
        apiBaseUrl: mock.apiBaseUrl("telegram"),
        liveProbe: true,
      });
      expect(probeRes.ok).toBe(true);
      expect(probeRes.identityLabel).toBe("@penguin_tg_bot");

      // Inspect every status snapshot — ZERO secrets may appear anywhere!
      const serialized = JSON.stringify({
        statuses: sup2.listStatuses(),
        probeRes,
      });
      expect(serialized).not.toContain(DEFAULT_MOCK_CREDENTIALS.qq.appSecret);
      expect(serialized).not.toContain(DEFAULT_MOCK_CREDENTIALS.telegram.botToken);
    } finally {
      await sup2.stopAll();
    }
  });

  it("8. Half-open drop detection (missed HEARTBEAT_ACK / pong) automatically closes stalled socket and reconnects", async () => {
    await supervisor.startTransport("qq", mock.creds.qq.appId, {
      credentials: mock.creds.qq,
      endpoints: {
        apiBaseUrl: mock.apiBaseUrl("qq"),
        heartbeatMs: 60,
        reconnectBaseMs: 30,
      },
    });
    await waitFor(() => supervisor.getStatus("qq", mock.creds.qq.appId).state === "connected");

    const beforeCount = mock.wsConnectionCounts.qq;
    // Silence HEARTBEAT_ACK without closing the TCP socket (half-open drop)
    mock.setSuppressHeartbeatAck("qq", true);
    await waitFor(() => mock.wsConnectionCounts.qq > beforeCount, 3_000);

    // Restore HEARTBEAT_ACK and confirm transport stabilizes back to connected
    mock.setSuppressHeartbeatAck("qq", false);
    await waitFor(() => supervisor.getStatus("qq", mock.creds.qq.appId).state === "connected", 3_000);
  });

  it("9. QQ business 400 (proactive disabled on group A) NEVER poisons global Markdown msg_type=2 for group B/replies, while true markdown 403 falls back to plain text cleanly", async () => {
    await supervisor.startTransport("qq", mock.creds.qq.appId, {
      credentials: mock.creds.qq,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("qq") },
    });
    await waitFor(() => supervisor.getStatus("qq", mock.creds.qq.appId).state === "connected");

    // 1. Group A proactive send fails with Tencent's real HTTP 400 proactive-disabled error
    const failProactive = await supervisor.sendMessage("qq", mock.creds.qq.appId, {
      scopeKey: `qq/${mock.creds.qq.appId}/group/grp_proactive_disabled`,
      chatId: "grp_proactive_disabled",
      chatKind: "group",
      text: "**跨群通知**",
      markdown: true,
      mode: "send",
    });
    expect(failProactive.ok).toBe(false);
    expect(failProactive.errorCode).toBe("qq_send_400");

    // 2. Group B reply MUST STILL use native Markdown (msg_type: 2) — NOT poisoned!
    const okMarkdown = await supervisor.sendMessage("qq", mock.creds.qq.appId, {
      scopeKey: `qq/${mock.creds.qq.appId}/group/grp_alpha`,
      chatId: "grp_alpha",
      chatKind: "group",
      text: "**应该正常渲染加粗**",
      markdown: true,
      mode: "reply",
      replyToMessageId: "qq_msg_reply_1",
    });
    expect(okMarkdown.ok).toBe(true);
    const groupBSend = mock.outboundSends.find(
      (s) => s.platform === "qq" && s.path.includes("grp_alpha"),
    );
    expect(groupBSend?.body?.msg_type).toBe(2);
    expect((groupBSend?.body?.markdown as { content?: string } | undefined)?.content).toBe(
      "**应该正常渲染加粗**",
    );

    // 3. True markdown permission denial (403 on msg_type=2, 200 on msg_type=0) falls back seamlessly and caches!
    const fallbackOk = await supervisor.sendMessage("qq", mock.creds.qq.appId, {
      scopeKey: `qq/${mock.creds.qq.appId}/group/grp_no_markdown`,
      chatId: "grp_no_markdown",
      chatKind: "group",
      text: "**降级纯文本测试**",
      markdown: true,
      mode: "reply",
      replyToMessageId: "qq_msg_reply_2",
    });
    expect(fallbackOk.ok).toBe(true);
    const noMdSends = mock.outboundSends.filter(
      (s) => s.platform === "qq" && s.path.includes("grp_no_markdown"),
    );
    expect(noMdSends.map((s) => s.body?.msg_type)).toEqual([2, 0]);

    // Subsequent send uses cached plain text directly without wasting a msg_type=2 roundtrip
    const cachedPlain = await supervisor.sendMessage("qq", mock.creds.qq.appId, {
      scopeKey: `qq/${mock.creds.qq.appId}/group/grp_no_markdown`,
      chatId: "grp_no_markdown",
      chatKind: "group",
      text: "第二次直接纯文本",
      markdown: true,
      mode: "reply",
      replyToMessageId: "qq_msg_reply_3",
    });
    expect(cachedPlain.ok).toBe(true);
    const noMdSendsAfter = mock.outboundSends.filter(
      (s) => s.platform === "qq" && s.path.includes("grp_no_markdown"),
    );
    expect(noMdSendsAfter.map((s) => s.body?.msg_type)).toEqual([2, 0, 0]);
  });

  it("10. QQ native Markdown normalizes pipe tables & unclosed code fences and chunks long replies with strictly incrementing msg_seq", async () => {
    const mdSample = [
      "## 每日汇总",
      "| 群聊 | 状态 |",
      "| --- | --- |",
      "| 5人 | 正常 |",
      "| 4人 | 未开主动发言 |",
      "---",
      "```ts",
      "const ok = true;",
    ].join("\n");
    const norm = normalizeQQNativeMarkdown(mdSample);
    expect(norm).toContain("## 每日汇总");
    expect(norm).toContain("- **群聊**：5人 · **状态**：正常");
    expect(norm).toContain("- **群聊**：4人 · **状态**：未开主动发言");
    expect(norm).toContain("***");
    expect(norm.trimEnd().endsWith("```")).toBe(true);

    // Chunking preserves balanced fences
    const longCode = ["```ts", ...Array.from({ length: 80 }, (_, idx) => `const line_${idx} = "${"x".repeat(40)}";`), "```"].join("\n");
    const chunks = splitQQMessageChunks(longCode, 1600);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const ch of chunks) {
      expect(ch.length).toBeLessThanOrEqual(1620);
      expect((ch.match(/```/g) ?? []).length % 2).toBe(0);
    }

    // End-to-end send through QQPlatformTransport -> MockPlatformGateways increments msg_seq per chunk!
    await supervisor.startTransport("qq", mock.creds.qq.appId, {
      credentials: mock.creds.qq,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("qq") },
    });
    await waitFor(() => supervisor.getStatus("qq", mock.creds.qq.appId).state === "connected");

    const longReply = `${mdSample}\n\n${"这是一段很长的总结内容，用于验证自动分段不会截断或报错。".repeat(90)}`;
    const sendRes = await supervisor.sendMessage("qq", mock.creds.qq.appId, {
      scopeKey: `qq/${mock.creds.qq.appId}/group/grp_alpha`,
      chatId: "grp_alpha",
      chatKind: "group",
      text: longReply,
      markdown: true,
      mode: "reply",
      replyToMessageId: "qq_long_reply_msg_1",
    });
    expect(sendRes.ok).toBe(true);

    const sentChunks = mock.outboundSends.filter(
      (s) => s.platform === "qq" && s.path.includes("grp_alpha") && s.body?.msg_id === "qq_long_reply_msg_1",
    );
    expect(sentChunks.length).toBeGreaterThanOrEqual(2);
    expect(sentChunks.map((s) => s.body?.msg_seq)).toEqual(
      sentChunks.map((_, idx) => idx + 1),
    );
    expect(sentChunks.every((s) => s.body?.msg_type === 2)).toBe(true);
    expect(
      (sentChunks[0]?.body?.markdown as { content?: string } | undefined)?.content,
    ).toContain("- **群聊**：5人 · **状态**：正常");
  });

  it("11. Round 11: Discord Gateway v10 resolves 3-layer threads & readable channel names, filters bot self-echo, chunks >2000 chars, and normalizes custom emoji", async () => {
    // A) Unit checks for 2000-char smart chunking (preserving code fences) and emoji normalization
    const longDiscordCode = [
      "## Discord 长回复测试",
      "```ts",
      ...Array.from({ length: 90 }, (_, idx) => `const entry_${idx} = "${"z".repeat(36)}";`),
      "```",
    ].join("\n");
    const chunks = splitDiscordMessage(longDiscordCode, 1950);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const ch of chunks) {
      expect(ch.length).toBeLessThanOrEqual(2000);
      expect((ch.match(/```/g) ?? []).length % 2).toBe(0);
    }
    expect(normalizeDiscordEmojiForUrl("🎉")).toBe(encodeURIComponent("🎉"));
    expect(normalizeDiscordEmojiForUrl("<:shipit:9988776655>")).toBe(
      encodeURIComponent("shipit:9988776655"),
    );
    expect(normalizeDiscordEmojiForUrl("<a:party:1122334455>")).toBe(
      encodeURIComponent("party:1122334455"),
    );

    // B) Gateway v10 GUILD_CREATE + THREAD_CREATE cache -> real thread MESSAGE_CREATE (no thread_id field!)
    await supervisor.startTransport("discord", "dc-bot", {
      credentials: mock.creds.discord,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("discord") },
    });
    await waitFor(() => supervisor.getStatus("discord", "dc-bot").state === "connected");

    mock.pushDiscordEvent("GUILD_CREATE", {
      id: "1380578081592442992",
      name: "测试服务器",
      channels: [
        { id: "1380578082913521758", name: "常规", type: 0 },
      ],
      threads: [],
    });
    mock.pushDiscordEvent("THREAD_CREATE", {
      id: "1380579999000000001",
      name: "发布评审子帖",
      type: 11,
      parent_id: "1380578082913521758",
      guild_id: "1380578081592442992",
    });

    // Self / bot messages must be dropped cleanly before hitting onInbound
    mock.pushDiscordEvent("MESSAGE_CREATE", {
      id: "dc_self_echo_1",
      guild_id: "1380578081592442992",
      channel_id: "1380578082913521758",
      content: "bot own echo",
      author: { id: "dc_bot_user_1", username: "MockDiscordBot", bot: true },
    });

    // Human message inside real Discord thread (channel_id IS the thread ID, NO thread_id property!)
    mock.pushDiscordEvent("MESSAGE_CREATE", {
      id: "dc_thread_human_1",
      guild_id: "1380578081592442992",
      channel_id: "1380579999000000001",
      content: "子帖里讨论发布方案",
      author: { id: "7001", username: "Helian Nuits" },
    });

    await waitFor(() =>
      inboundEvents.some(
        (e) =>
          e.platform === "discord" &&
          e.scopeKey === "discord/dc-bot/group/1380578082913521758/thread/1380579999000000001",
      ),
    );
    // Ensure bot echo was never emitted
    expect(
      inboundEvents.some(
        (e) =>
          e.platform === "discord" &&
          ((e.frame as { d?: { id?: string } }).d?.id === "dc_self_echo_1"),
      ),
    ).toBe(false);

    const threadEvt = inboundEvents.find(
      (e) =>
        e.platform === "discord" &&
        e.scopeKey === "discord/dc-bot/group/1380578082913521758/thread/1380579999000000001",
    );
    const enrichedD = (threadEvt?.frame as { d?: Record<string, unknown> } | undefined)?.d;
    expect(enrichedD?.channel_id).toBe("1380578082913521758");
    expect(enrichedD?.thread_id).toBe("1380579999000000001");
    expect(enrichedD?.channel_name).toBe("常规");
    expect(enrichedD?.thread_name).toBe("发布评审子帖");

    // C) Outbound send > 2000 chars splits into multiple chunks; only chunk 0 carries message_reference
    const sendLong = await supervisor.sendMessage("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/1380578082913521758/thread/1380579999000000001",
      chatId: "1380578082913521758",
      threadId: "1380579999000000001",
      chatKind: "group",
      text: longDiscordCode,
      mode: "reply",
      replyToMessageId: "dc_thread_human_1",
    });
    expect(sendLong.ok).toBe(true);
    const dcThreadSends = mock.outboundSends.filter(
      (s) => s.platform === "discord" && s.path.includes("1380579999000000001"),
    );
    expect(dcThreadSends.length).toBeGreaterThanOrEqual(2);
    expect(dcThreadSends.every((s) => String(s.body?.content ?? "").length <= 2000)).toBe(true);
    expect(
      (dcThreadSends[0]?.body?.message_reference as { message_id?: string } | undefined)?.message_id,
    ).toBe("dc_thread_human_1");
    expect(dcThreadSends[1]?.body?.message_reference).toBeUndefined();

    // D) Custom emoji reaction.add strips `<:...:...>` wrapper properly
    const customReact = await supervisor.callAction("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/1380578082913521758/thread/1380579999000000001",
      chatId: "1380578082913521758",
      threadId: "1380579999000000001",
      chatKind: "group",
      action: "reaction.add",
      eventId: "dc_thread_human_1",
      args: { emoji: "<:shipit:9988776655>" },
    });
    expect(customReact.ok).toBe(true);
  });

  it("12. Round 12: Discord channel.info/thread.create/message.edit/delete + typing AND Telegram HTML+4096 chunking, Forum topic name cache, chat.info/topic.create/callback.answer/edit/delete", async () => {
    // A) Telegram 4096-char smart chunking preserves balanced code fences
    const longTgText = [
      "## Telegram 长回复测试",
      "包含下划线标识符 `chat_only` 和 `world_live_controller`。",
      "```ts",
      ...Array.from({ length: 120 }, (_, i) => `const tg_item_${i} = "${"a".repeat(38)}";`),
      "```",
    ].join("\n");
    const tgChunks = splitTelegramMessage(longTgText, 3800);
    expect(tgChunks.length).toBeGreaterThanOrEqual(2);
    for (const ch of tgChunks) {
      expect(ch.length).toBeLessThanOrEqual(4096);
      expect((ch.match(/```/g) ?? []).length % 2).toBe(0);
    }

    // Start both Discord & Telegram live transports against mock gateways
    await supervisor.startTransport("discord", "dc-bot", {
      credentials: mock.creds.discord,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("discord") },
    });
    await supervisor.startTransport("telegram", "tg-bot", {
      credentials: mock.creds.telegram,
      endpoints: { apiBaseUrl: mock.apiBaseUrl("telegram"), pollIntervalMs: 40 },
    });
    await waitFor(() => supervisor.getStatus("discord", "dc-bot").state === "connected");
    await waitFor(() => supervisor.getStatus("telegram", "tg-bot").state === "connected");

    // B) Discord typing + channel.info + thread.create + message.edit + message.delete
    await supervisor.sendTyping("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/1380578082913521758",
      chatId: "1380578082913521758",
      chatKind: "group",
    });
    const dcInfo = await supervisor.callAction("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/1380578082913521758",
      chatId: "1380578082913521758",
      chatKind: "group",
      action: "discord.channel.info",
    });
    expect(dcInfo.ok).toBe(true);
    expect(dcInfo.result?.name).toBe("常规");

    const dcThread = await supervisor.callAction("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/1380578082913521758",
      chatId: "1380578082913521758",
      chatKind: "group",
      action: "discord.thread.create",
      args: { name: "Round12主动建帖" },
    });
    expect(dcThread.ok).toBe(true);
    expect(String(dcThread.result?.scopeKey ?? "")).toContain("discord/dc-bot/group/1380578082913521758/thread/");

    const dcEdit = await supervisor.callAction("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/1380578082913521758",
      chatId: "1380578082913521758",
      chatKind: "group",
      action: "discord.message.edit",
      eventId: "8000099",
      args: { text: "更新后的 Discord 进度" },
    });
    expect(dcEdit.ok).toBe(true);
    expect(dcEdit.result?.edited).toBe(true);

    const dcDel = await supervisor.callAction("discord", "dc-bot", {
      scopeKey: "discord/dc-bot/group/1380578082913521758",
      chatId: "1380578082913521758",
      chatKind: "group",
      action: "discord.message.delete",
      eventId: "8000099",
    });
    expect(dcDel.ok).toBe(true);
    expect(dcDel.result?.deleted).toBe(true);

    // C) Telegram HTML rendering (NOT legacy Markdown!) + 4096 chunking + typing
    await supervisor.sendTyping("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-1005758544220",
      chatId: "-1005758544220",
      chatKind: "group",
    });
    const tgSend = await supervisor.sendMessage("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-1005758544220",
      chatId: "-1005758544220",
      chatKind: "group",
      text: "你好 **世界**，标识符 `chat_only` & `a < b`！",
      markdown: true,
      mode: "send",
    });
    expect(tgSend.ok).toBe(true);
    const tgSentHtml = mock.outboundSends.find(
      (s) => s.platform === "telegram" && s.path.endsWith("/sendMessage") && String(s.body?.text ?? "").includes("<b>世界</b>"),
    );
    expect(tgSentHtml?.body?.parse_mode).toBe("HTML");
    expect(String(tgSentHtml?.body?.text ?? "")).toContain("<code>chat_only</code>");
    expect(String(tgSentHtml?.body?.text ?? "")).toContain("a &lt; b");

    // D) Telegram Forum topic title caching via forum_topic_created
    mock.enqueueTelegramUpdate({
      message_id: 901,
      message_thread_id: 777,
      chat: { id: -1005758544220, type: "supergroup", title: "Penguin World 测试群", is_forum: true },
      from: { id: 444, username: "helian_nuits", is_bot: false },
      reply_to_message: { forum_topic_created: { name: "Round12话题验证" } },
      text: "@heliannuits_bot 你好话题",
    });
    await waitFor(() =>
      inboundEvents.some(
        (e) =>
          e.platform === "telegram" &&
          e.scopeKey === "telegram/tg-bot/group/-1005758544220/topic/777",
      ),
    );
    const tgTopicEvt = inboundEvents.find(
      (e) =>
        e.platform === "telegram" &&
        e.scopeKey === "telegram/tg-bot/group/-1005758544220/topic/777",
    );
    expect(
      ((tgTopicEvt?.frame as { message?: { _world_topic_name?: string } })?.message?._world_topic_name),
    ).toBe("Round12话题验证");

    // E) Telegram chat.info + topic.create (with scopeKey!) + callback.answer + message.edit + message.delete
    const tgInfo = await supervisor.callAction("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-1005758544220",
      chatId: "-1005758544220",
      chatKind: "group",
      action: "telegram.chat.info",
    });
    expect(tgInfo.ok).toBe(true);
    expect(tgInfo.result?.isForum).toBe(true);
    expect(tgInfo.result?.canManageTopics).toBe(true);

    const tgTopic = await supervisor.callAction("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-1005758544220",
      chatId: "-1005758544220",
      chatKind: "group",
      action: "telegram.topic.create",
      args: { name: "Round12话题验证" },
    });
    expect(tgTopic.ok).toBe(true);
    expect(tgTopic.result?.scopeKey).toBe("telegram/tg-bot/group/-1005758544220/topic/777");

    const tgCb = await supervisor.callAction("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-1005758544220",
      chatId: "-1005758544220",
      chatKind: "group",
      action: "telegram.callback.answer",
      eventId: "cbq_12345",
      args: { text: "已确认" },
    });
    expect(tgCb.ok).toBe(true);

    const tgEdit = await supervisor.callAction("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-1005758544220",
      chatId: "-1005758544220",
      chatKind: "group",
      action: "telegram.message.edit",
      eventId: "901",
      args: { text: "编辑后的 **Telegram** 消息" },
    });
    expect(tgEdit.ok).toBe(true);

    const tgDel = await supervisor.callAction("telegram", "tg-bot", {
      scopeKey: "telegram/tg-bot/group/-1005758544220",
      chatId: "-1005758544220",
      chatKind: "group",
      action: "telegram.message.delete",
      eventId: "901",
    });
    expect(tgDel.ok).toBe(true);
  });

  it("13. Round 13: GitHub App RS256 JWT, live probe, ETag 304 polling, bot self-echo filter, sendMessage, fetchHistory, issue.info/label.add/reaction.add, vault persistence, and ZERO secret/PEM leakage", async () => {
    // Generate a real ephemeral RSA-2048 keypair in memory for authentic RS256 JWT verification
    const { privateKey: privateKeyPem, publicKey: publicKeyPem } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const pemFilePath = path.join(tmpDir, "github-app-test.private-key.pem");
    await fsp.writeFile(pemFilePath, privateKeyPem, { encoding: "utf8", mode: 0o600 });

    mock.setGitHubAppPublicKey(publicKeyPem);

    // A) Unit verify signGitHubAppJwt RS256 claims & real cryptographic signature
    const fixedNow = 1_750_000_000;
    const jwt = signGitHubAppJwt(mock.creds.github.appId, privateKeyPem, fixedNow);
    const jwtParts = jwt.split(".");
    expect(jwtParts).toHaveLength(3);
    const decodedHeader = JSON.parse(Buffer.from(jwtParts[0]!, "base64url").toString("utf8")) as {
      alg: string;
      typ: string;
    };
    const decodedPayload = JSON.parse(Buffer.from(jwtParts[1]!, "base64url").toString("utf8")) as {
      iat: number;
      exp: number;
      iss: string;
    };
    expect(decodedHeader).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decodedPayload).toEqual({
      iat: fixedNow - 60,
      exp: fixedNow + 540,
      iss: mock.creds.github.appId,
    });
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${jwtParts[0]}.${jwtParts[1]}`);
    verifier.end();
    expect(verifier.verify(publicKeyPem, Buffer.from(jwtParts[2]!, "base64url"))).toBe(true);
    expect(normalizeGitHubReaction("👍")).toBe("+1");
    expect(normalizeGitHubReaction("👀")).toBe("eyes");
    expect(normalizeGitHubReaction("🚀")).toBe("rocket");
    expect(normalizeGitHubReaction("❤️")).toBe("heart");

    // Seed an existing issue + historical comment BEFORE transport starts (must NOT replay on startup!)
    const owner = "simon-org";
    const repo = "penguin-repo";
    const oldTime = new Date(Date.now() - 60_000).toISOString();
    mock.seedGitHubIssue(owner, repo, {
      number: 42,
      title: "Fix ETag polling loop",
      body: "Original issue description for #42.",
      labels: ["bug"],
      assignees: ["simon"],
      authorLogin: "simon",
      createdAt: oldTime,
    });
    const historicalCommentId = mock.enqueueGitHubComment(owner, repo, 42, {
      body: "Historical comment before startup — must never replay",
      authorLogin: "simon",
      authorId: 1001,
      authorType: "User",
      createdAt: oldTime,
    });

    // B) Live probe with valid credentials (via privateKeyPath) + invalid credentials with ZERO PEM/token leak!
    const ghProbeOk = await supervisor.probeAccount({
      platform: "github",
      botId: "gh-bot",
      credentials: {
        appId: mock.creds.github.appId,
        installationId: mock.creds.github.installationId,
        privateKeyPath: pemFilePath,
        repos: [`${owner}/${repo}`],
      },
      apiBaseUrl: mock.apiBaseUrl("github"),
      liveProbe: true,
    });
    expect(ghProbeOk.ok).toBe(true);
    expect(ghProbeOk.identityLabel).toBe(
      `${mock.creds.github.appSlug}[bot] (${mock.creds.github.appId})`,
    );
    const probeOkJson = JSON.stringify(ghProbeOk);
    expect(probeOkJson).not.toContain("BEGIN PRIVATE KEY");
    expect(probeOkJson).not.toContain(privateKeyPem.slice(28, 60));
    expect(probeOkJson).not.toContain(mock.creds.github.installationToken);

    // Invalid probe (wrong App ID -> mock rejects JWT with 401 echoing Authorization header)
    const ghProbeBad = await supervisor.probeAccount({
      platform: "github",
      botId: "gh-bot",
      credentials: {
        appId: "999999",
        installationId: mock.creds.github.installationId,
        privateKeyPem,
        repos: [`${owner}/${repo}`],
      },
      apiBaseUrl: mock.apiBaseUrl("github"),
      liveProbe: true,
    });
    expect(ghProbeBad.ok).toBe(false);
    expect(ghProbeBad.stage).toBe("credential.verify");
    const probeBadJson = JSON.stringify(ghProbeBad);
    expect(probeBadJson).not.toContain("BEGIN PRIVATE KEY");
    expect(probeBadJson).not.toContain(privateKeyPem.slice(28, 60));
    expect(probeBadJson).not.toContain(jwtParts[2]!);

    // C) Start live GitHub polling transport -> verify ETag 304 + baseline seed (no historical replay)
    await supervisor.startTransport("github", "gh-bot", {
      credentials: {
        appId: mock.creds.github.appId,
        installationId: mock.creds.github.installationId,
        privateKeyPath: pemFilePath,
        repos: [`${owner}/${repo}`],
      },
      endpoints: { apiBaseUrl: mock.apiBaseUrl("github"), pollIntervalMs: 30 },
    });
    await waitFor(() => supervisor.getStatus("github", "gh-bot").state === "connected");
    // Wait for at least one ETag 304 Not Modified response during idle polling
    await waitFor(() => mock.githubEtag304Count >= 1);

    // Verify historical comment was NEVER emitted as inbound
    expect(
      inboundEvents.some(
        (e) => e.platform === "github" && e.frame.commentId === String(historicalCommentId),
      ),
    ).toBe(false);

    // D) Enqueue a Bot comment (must be filtered out) AND a human comment mentioning @penguin
    const botEchoCommentId = mock.enqueueGitHubComment(owner, repo, 42, {
      body: "Automated bot noise that must be ignored",
      authorLogin: `${mock.creds.github.appSlug}[bot]`,
      authorId: 99001,
      authorType: "Bot",
    });
    const humanCommentId = mock.enqueueGitHubComment(owner, repo, 42, {
      body: `@${mock.creds.github.appSlug} 请帮我排查一下 #42 的 ETag 问题`,
      authorLogin: "alice",
      authorId: 2002,
      authorType: "User",
    });

    await waitFor(() =>
      inboundEvents.some(
        (e) => e.platform === "github" && e.frame.commentId === String(humanCommentId),
      ),
    );
    expect(
      inboundEvents.some(
        (e) => e.platform === "github" && e.frame.commentId === String(botEchoCommentId),
      ),
    ).toBe(false);

    const ghInbound = inboundEvents.find(
      (e) => e.platform === "github" && e.frame.commentId === String(humanCommentId),
    )!;
    expect(ghInbound.scopeKey).toBe(`github/gh-bot/repo/${owner}/${repo}/issue/42`);
    expect(ghInbound.chatLabel).toBe(`${owner}/${repo}`);
    expect(ghInbound.frame.owner).toBe(owner);
    expect(ghInbound.frame.repo).toBe(repo);
    expect(ghInbound.frame.number).toBe(42);
    expect(ghInbound.frame.isPullRequest).toBe(false);
    expect(ghInbound.frame.issueTitle).toBe("Fix ETag polling loop");
    expect(ghInbound.frame.authorLogin).toBe("alice");
    expect(ghInbound.frame.mentioned).toBe(true);

    // E) Outbound sendMessage posts comment & records returned ID so poller NEVER self-echoes it
    const ghScopeKey = `github/gh-bot/repo/${owner}/${repo}/issue/42`;
    const ghSend = await supervisor.sendMessage("github", "gh-bot", {
      scopeKey: ghScopeKey,
      chatKind: "group",
      chatId: `${owner}/${repo}`,
      threadId: "42",
      text: "已完成排查：ETag 304 增量轮询已正常工作！",
      markdown: true,
      mode: "reply",
    });
    expect(ghSend.ok).toBe(true);
    expect(ghSend.remoteMessageId).toBeTruthy();
    const ghOutboundRecord = mock.outboundSends.find(
      (s) => s.platform === "github" && s.path === `/repos/${owner}/${repo}/issues/42/comments`,
    );
    expect(ghOutboundRecord?.body?.body).toBe("已完成排查：ETag 304 增量轮询已正常工作！");

    // Let several poll ticks run after outbound send and verify ZERO self-echo
    const before304 = mock.githubEtag304Count;
    await waitFor(() => mock.githubEtag304Count > before304);
    expect(
      inboundEvents.some(
        (e) => e.platform === "github" && e.frame.commentId === ghSend.remoteMessageId,
      ),
    ).toBe(false);

    // F) Remote history fetch returns source="remote" chronologically with OP + inbound/outbound directions
    const ghHistory = await supervisor.fetchRemoteHistory("github", "gh-bot", {
      scopeKey: ghScopeKey,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      threadId: "42",
      limit: 20,
    });
    expect(ghHistory.ok).toBe(true);
    expect(ghHistory.supported).toBe(true);
    expect(ghHistory.source).toBe("remote");
    expect(ghHistory.messages.length).toBeGreaterThanOrEqual(4);
    expect(ghHistory.messages[0]?.eventId).toBe("issue_42");
    expect(ghHistory.messages[0]?.body).toContain("Original issue description for #42.");
    expect(
      ghHistory.messages.some(
        (m) => m.eventId === String(humanCommentId) && m.direction === "inbound",
      ),
    ).toBe(true);
    expect(
      ghHistory.messages.some(
        (m) => m.eventId === ghSend.remoteMessageId && m.direction === "outbound",
      ),
    ).toBe(true);

    // G) Platform-specific callAction: github.issue.info, github.label.add, reaction.add (👍 -> +1)
    const issueInfo = await supervisor.callAction("github", "gh-bot", {
      scopeKey: ghScopeKey,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      threadId: "42",
      action: "github.issue.info",
    });
    expect(issueInfo.ok).toBe(true);
    expect(issueInfo.result?.title).toBe("Fix ETag polling loop");
    expect(issueInfo.result?.state).toBe("open");
    expect(issueInfo.result?.isPullRequest).toBe(false);
    expect(issueInfo.result?.labels).toEqual(["bug"]);
    expect(issueInfo.result?.assignees).toEqual(["simon"]);
    expect(issueInfo.result?.author).toBe("simon");

    const labelAdd = await supervisor.callAction("github", "gh-bot", {
      scopeKey: ghScopeKey,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      threadId: "42",
      action: "github.label.add",
      args: { labels: ["world-triaged", "round-13"] },
    });
    expect(labelAdd.ok).toBe(true);
    expect(labelAdd.result?.labels).toEqual(expect.arrayContaining(["bug", "world-triaged", "round-13"]));

    const reactComment = await supervisor.callAction("github", "gh-bot", {
      scopeKey: ghScopeKey,
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      threadId: "42",
      action: "reaction.add",
      eventId: String(humanCommentId),
      args: { emoji: "👍" },
    });
    expect(reactComment.ok).toBe(true);
    expect(reactComment.result?.content).toBe("+1");
    expect(
      mock.actions.some(
        (a) =>
          a.platform === "github" &&
          a.action === "reaction.add" &&
          a.path === `/repos/${owner}/${repo}/issues/comments/${humanCommentId}/reactions` &&
          a.body?.content === "+1",
      ),
    ).toBe(true);

    // H) Credential vault persists GitHub fields across supervisor restart & NEVER leaks PEM/tokens
    const ghVaultPath = path.join(tmpDir, "gh-vault.json");
    const ghSup1 = new WorldTransportSupervisor({ credentialStorePath: ghVaultPath });
    ghSup1.setCredentials("github", "gh-vault-bot", {
      appId: mock.creds.github.appId,
      installationId: mock.creds.github.installationId,
      privateKeyPem,
      repos: [`${owner}/${repo}`],
    });
    await ghSup1.stopAll();

    const ghSup2 = new WorldTransportSupervisor({ credentialStorePath: ghVaultPath });
    try {
      expect(ghSup2.hasCredentials("github", "gh-vault-bot")).toBe(true);
      const vaultedProbe = await ghSup2.probeAccount({
        platform: "github",
        botId: "gh-vault-bot",
        apiBaseUrl: mock.apiBaseUrl("github"),
        liveProbe: true,
      });
      expect(vaultedProbe.ok).toBe(true);
      expect(vaultedProbe.identityLabel).toBe(
        `${mock.creds.github.appSlug}[bot] (${mock.creds.github.appId})`,
      );
      const serialized = JSON.stringify({
        statuses: ghSup2.listStatuses(),
        vaultedProbe,
      });
      expect(serialized).not.toContain("BEGIN PRIVATE KEY");
      expect(serialized).not.toContain(privateKeyPem.slice(28, 60));
      expect(serialized).not.toContain(mock.creds.github.installationToken);
    } finally {
      await ghSup2.stopAll();
    }

    // I) Capabilities, setup guide, compatibility, and diagnostics for GitHub
    expect(WORLD_PLATFORMS).toContain("github");
    expect(PLATFORM_SETUP_GUIDES.github.displayName).toBe("GitHub 机器人");
    expect(PLATFORM_SETUP_GUIDES.github.capabilityCatalog?.length).toBeGreaterThanOrEqual(6);
    expect(PLATFORM_SETUP_GUIDES.github.promptExamples?.length).toBeGreaterThanOrEqual(4);
    expect(BUILTIN_PLATFORM_MANIFESTS.github?.supportedResources).toEqual([
      { kind: "repo", maxDepth: 2, segmentKinds: ["issue", "pr", "discussion"] },
    ]);
    expect(BUILTIN_PLATFORM_MANIFESTS.github?.platformSpecificActions).toEqual(
      expect.arrayContaining(["github.issue.info", "github.label.add", "reaction.add"]),
    );

    const compat = checkBindingCompatibility({
      platform: "github",
      scopeKey: ghScopeKey,
      chatKind: "group",
      on: "mention",
      back: "reply",
    });
    expect(compat.status).toBe("compatible");

    const matrix = buildScopeCapabilityMatrix({
      platform: "github",
      chatKind: "group",
      capabilities: {
        mentionOnly: true,
        observeAll: false,
        proactiveSend: true,
        localHistoryEnabled: false,
        localHistoryCount: 0,
      },
    });
    expect(matrix.map((m) => m.key)).toEqual(
      expect.arrayContaining(["github.issue.info", "github.label.add", "reaction.add"]),
    );

    const diagMissing = diagnoseBotSetupFallback({
      platform: "github",
      botId: "gh-bot",
      credentials: { appId: mock.creds.github.appId },
    });
    expect(diagMissing.ok).toBe(false);
    expect(diagMissing.stage).toBe("credential.verify");

    const diagOk = diagnoseBotSetupFallback({
      platform: "github",
      botId: "gh-bot",
      credentials: {
        appId: mock.creds.github.appId,
        installationId: mock.creds.github.installationId,
        privateKeyPem,
      },
    });
    expect(diagOk.ok).toBe(true);
    expect(JSON.stringify(diagOk)).not.toContain("BEGIN PRIVATE KEY");
    expect(JSON.stringify(diagOk)).not.toContain(privateKeyPem.slice(28, 60));
  });

  it("14. Round 14: Telegram reply-quote & media_group_id album aggregation + Discord reply-quote, channel.info permissions, commands.sync & APPLICATION_COMMAND <3s ACK", async () => {
    // A) Telegram reply-quote pass-through + media_group_id album aggregation
    const tgEvents: WorldTransportInboundPayload[] = [];
    const tgTransport = new TelegramWorldTransport({
      botId: "tg-r14",
      credentials: { botToken: mock.creds.telegram.botToken },
      endpoints: {
        apiBaseUrl: mock.apiBaseUrl("telegram"),
        pollIntervalMs: 30,
        // Configurable album debounce override for deterministic fast tests
        ...({ mediaGroupDebounceMs: 80 } as Record<string, unknown>),
      },
      callbacks: {
        onInbound: (payload) => {
          tgEvents.push(payload);
        },
      },
    });

    await tgTransport.start();
    try {
      // 1. Reply-quote message with >400 chars gets capped and attached to both payload & frame
      const longOrig = "原始需求说明：".repeat(80);
      mock.enqueueTelegramUpdate({
        message_id: 5001,
        chat: { id: -100555, type: "supergroup", title: "测试群" },
        from: { id: 42001, is_bot: false, first_name: "Alice" },
        text: "我同意这个方案",
        reply_to_message: {
          message_id: 4999,
          from: { id: 42002, is_bot: false, first_name: "Bob" },
          text: longOrig,
        },
      });
      await waitFor(() => tgEvents.length >= 1);
      expect(tgEvents[0]?.quotedMessage?.id).toBe("4999");
      expect(tgEvents[0]?.quotedMessage?.senderName).toBe("Bob");
      expect(tgEvents[0]?.quotedMessage?.text.length).toBeLessThanOrEqual(401);
      expect(tgEvents[0]?.frame.quotedMessage).toEqual(tgEvents[0]?.quotedMessage);

      // 2. Non-text reply falls back to "[附件]"
      mock.enqueueTelegramUpdate({
        message_id: 5002,
        chat: { id: -100555, type: "supergroup", title: "测试群" },
        from: { id: 42001, is_bot: false, first_name: "Alice" },
        text: "看这张图",
        reply_to_message: {
          message_id: 4998,
          from: { id: 42002, is_bot: false, username: "bob_dev" },
          photo: [{ file_id: "img_orig_1", width: 800, height: 600 }],
        },
      });
      await waitFor(() => tgEvents.length >= 2);
      expect(tgEvents[1]?.quotedMessage).toEqual({
        id: "4998",
        senderName: "bob_dev",
        text: "[附件]",
      });

      // 3. Multi-photo album sharing media_group_id aggregates into ONE inbound payload with all 3 attachments
      const photoBytes1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]);
      const photoBytes2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x02]);
      const photoBytes3 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x03]);
      mock.registerMedia("tg_album_1", photoBytes1, "image/jpeg");
      mock.registerMedia("tg_album_2", photoBytes2, "image/jpeg");
      mock.registerMedia("tg_album_3", photoBytes3, "image/jpeg");

      const beforeAlbumCount = tgEvents.length;
      mock.enqueueTelegramUpdate({
        message_id: 6001,
        media_group_id: "album_xyz_99",
        chat: { id: -100555, type: "supergroup", title: "测试群" },
        from: { id: 42001, is_bot: false, first_name: "Alice" },
        caption: "这三张截图请一起帮我分析",
        photo: [{ file_id: "tg_album_1", file_size: 1200, width: 640, height: 480 }],
      });
      mock.enqueueTelegramUpdate({
        message_id: 6002,
        media_group_id: "album_xyz_99",
        chat: { id: -100555, type: "supergroup", title: "测试群" },
        from: { id: 42001, is_bot: false, first_name: "Alice" },
        photo: [{ file_id: "tg_album_2", file_size: 1300, width: 640, height: 480 }],
      });
      mock.enqueueTelegramUpdate({
        message_id: 6003,
        media_group_id: "album_xyz_99",
        chat: { id: -100555, type: "supergroup", title: "测试群" },
        from: { id: 42001, is_bot: false, first_name: "Alice" },
        photo: [{ file_id: "tg_album_3", file_size: 1400, width: 640, height: 480 }],
      });

      await waitFor(() => tgEvents.length >= beforeAlbumCount + 1);
      // Wait briefly to confirm no duplicate extra frames fire
      await new Promise((r) => setTimeout(r, 120));
      expect(tgEvents.length).toBe(beforeAlbumCount + 1);
      const albumPayload = tgEvents[beforeAlbumCount]!;
      expect(albumPayload.attachments?.length).toBe(3);
      expect((albumPayload.frame.message as Record<string, unknown>).caption).toBe(
        "这三张截图请一起帮我分析",
      );
    } finally {
      await tgTransport.stop();
    }

    // B) Discord reply-quote pass-through + APPLICATION_COMMAND <3s ACK via MockPlatformGateways
    const dcEvents: WorldTransportInboundPayload[] = [];
    const dcLive = new DiscordWorldTransport({
      botId: "990011223344556677",
      credentials: { botToken: mock.creds.discord.botToken },
      endpoints: {
        apiBaseUrl: mock.apiBaseUrl("discord"),
        gatewayUrl: mock.gatewayUrl("discord"),
        heartbeatMs: 5_000,
      },
      callbacks: {
        onInbound: (payload) => {
          dcEvents.push(payload);
        },
      },
    });
    await dcLive.start();
    try {
      await waitFor(() => dcLive.getStatus().state === "connected");
      mock.pushDiscordEvent("MESSAGE_CREATE", {
        id: "dc_msg_reply_1",
        guild_id: "700001",
        channel_id: "800001",
        author: { id: "u_dc_1", username: "carol", bot: false },
        content: "按这个配置来",
        mentions: [],
        referenced_message: {
          id: "dc_msg_orig_1",
          author: { id: "u_dc_2", global_name: "Dave", username: "dave" },
          content: "上次我们讨论的缓存策略",
        },
      });
      await waitFor(() => dcEvents.some((e) => (e.frame.d as Record<string, unknown>)?.id === "dc_msg_reply_1"));
      const replyEv = dcEvents.find((e) => (e.frame.d as Record<string, unknown>)?.id === "dc_msg_reply_1")!;
      expect(replyEv.quotedMessage).toEqual({
        id: "dc_msg_orig_1",
        senderName: "Dave",
        text: "上次我们讨论的缓存策略",
      });
      expect(replyEv.frame.quotedMessage).toEqual(replyEv.quotedMessage);

      // Push APPLICATION_COMMAND (`type: 2`) -> must ACK <3s with type:5 AND emit commandName/options
      const ackCountBefore = mock.discordInteractionAcks.length;
      mock.pushDiscordEvent("INTERACTION_CREATE", {
        id: "int_slash_101",
        type: 2,
        application_id: "990011223344556677",
        token: "tok_slash_101",
        guild_id: "700001",
        channel_id: "800001",
        member: { user: { id: "u_dc_owner", username: "owner" } },
        data: {
          name: "share",
          options: [{ name: "target", type: 3, value: "研发群" }],
        },
      });
      await waitFor(() => mock.discordInteractionAcks.length > ackCountBefore);
      const ack = mock.discordInteractionAcks[mock.discordInteractionAcks.length - 1]!;
      expect(ack.interactionId).toBe("int_slash_101");
      expect(ack.body.type).toBe(5);
      await waitFor(() => dcEvents.some((e) => e.interactionId === "int_slash_101"));
      const slashEv = dcEvents.find((e) => e.interactionId === "int_slash_101")!;
      expect(slashEv.frame.commandName).toBe("share");
      expect(slashEv.frame.options).toEqual({ target: "研发群" });
      expect(slashEv.frame.interactionToken).toBe("tok_slash_101");
      expect(slashEv.frame.applicationId).toBe("990011223344556677");
      expect(slashEv.frame.senderId).toBe("u_dc_owner");
      expect(slashEv.frame.guildId).toBe("700001");
    } finally {
      await dcLive.stop();
    }

    // C) Discord channel.info permissions computation + discord.commands.sync + interaction followup against real local HTTP server
    const recordedRest: Array<{ method: string; path: string; body: unknown }> = [];
    const customServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: unknown = null;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        parsed = raw;
      }
      const reqPath = (req.url ?? "/").split("?")[0]!;
      recordedRest.push({ method: req.method ?? "GET", path: reqPath, body: parsed });

      if (req.method === "GET" && reqPath === "/users/@me") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "990011223344556677", username: "PenguinBot" }));
        return;
      }
      if (req.method === "GET" && reqPath === "/channels/800099") {
        // Deny SEND_MESSAGES (1<<11 = 2048) and CREATE_PUBLIC_THREADS (1<<35 = 34359738368) for bot member overwrite
        const denyBits = String((1n << 11n) | (1n << 35n));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "800099",
            name: "readonly-announcements",
            type: 0,
            guild_id: "700099",
            permission_overwrites: [
              { id: "990011223344556677", type: 1, allow: "0", deny: denyBits },
            ],
          }),
        );
        return;
      }
      if (req.method === "PUT" && reqPath === "/applications/990011223344556677/guilds/700099/commands") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(parsed));
        return;
      }
      if (req.method === "PUT" && reqPath === "/applications/990011223344556677/commands") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(parsed));
        return;
      }
      if (req.method === "PATCH" && reqPath === "/webhooks/990011223344556677/tok_followup/messages/@original") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "msg_followup_1", content: (parsed as Record<string, unknown>)?.content }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Not found" }));
    });
    await new Promise<void>((resolve) => customServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (customServer.address() as AddressInfo).port;
    const customBase = `http://127.0.0.1:${port}`;
    try {
      const dcRest = new DiscordWorldTransport({
        botId: "990011223344556677",
        credentials: { botToken: mock.creds.discord.botToken },
        endpoints: { apiBaseUrl: customBase },
        callbacks: { onInbound: () => {} },
      });

      // 1. channel.info computes permissions accurately from permission_overwrites even when guild cache is partial
      const chInfo = await dcRest.callAction({
        scopeKey: "discord/990011223344556677/group/800099",
        chatId: "800099",
        chatKind: "group",
        action: "discord.channel.info",
      });
      expect(chInfo.ok).toBe(true);
      const perms = chInfo.result?.permissions as Record<string, unknown>;
      expect(perms.sendMessages).toBe(false);
      expect(perms.createPublicThreads).toBe(false);
      expect(perms.addReactions).toBe(true);
      expect(perms.readMessageHistory).toBe(true);
      expect(perms.embedLinks).toBe(true);
      expect(perms.attachFiles).toBe(true);
      expect(perms.source).toBe("channel_overwrites_partial");

      // 2. discord.commands.sync registers /new, /status, /share to the resolved guild endpoint
      const syncGuild = await dcRest.callAction({
        scopeKey: "discord/990011223344556677/group/800099",
        chatId: "800099",
        chatKind: "group",
        action: "discord.commands.sync",
      });
      expect(syncGuild.ok).toBe(true);
      expect(syncGuild.result?.scope).toBe("guild");
      expect(syncGuild.result?.guildId).toBe("700099");
      expect(syncGuild.result?.commands).toEqual(["new", "status", "share"]);
      expect(syncGuild.result?.count).toBe(3);

      // 3. discord.commands.sync with global:true hits global endpoint
      const syncGlobal = await dcRest.callAction({
        scopeKey: "discord/990011223344556677/group/800099",
        chatId: "800099",
        chatKind: "group",
        action: "discord.commands.sync",
        args: { global: true },
      });
      expect(syncGlobal.ok).toBe(true);
      expect(syncGlobal.result?.scope).toBe("global");

      // 4. discord.interaction.followup edits @original response cleanly
      const followup = await dcRest.callAction({
        scopeKey: "discord/990011223344556677/group/800099",
        chatId: "800099",
        chatKind: "group",
        action: "discord.interaction.followup",
        args: {
          applicationId: "990011223344556677",
          interactionToken: "tok_followup",
          content: "频道状态正常",
        },
      });
      expect(followup.ok).toBe(true);
      expect(
        recordedRest.some(
          (r) =>
            r.method === "PATCH" &&
            r.path === "/webhooks/990011223344556677/tok_followup/messages/@original",
        ),
      ).toBe(true);
    } finally {
      await new Promise<void>((resolve) => customServer.close(() => resolve()));
    }
  });
});
