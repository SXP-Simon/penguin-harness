/**
 * World Management HTTP API (`/api/world/...`) — Contract 2.
 *
 * Exposes:
 * - `GET /api/world/overview` — bots, scope tree with Chinese capability badges & plain-language hints,
 *   multi-to-many bindings, Agent-to-Bot account auto-session rules, and local approvals
 * - `GET /api/world/scopes/:scopeKey/messages` — persisted local history (`local_db`, partial)
 * - `DELETE /api/world/scopes/:scopeKey/messages` — purge persisted local history for one scope
 * - `POST /api/world/scopes/:scopeKey/history-policy` — toggle per-scope opt-in retention
 * - `POST /api/world/bindings`, `PATCH /api/world/bindings/:name`, `DELETE /api/world/bindings/:name`
 * - `POST /api/world/accounts`, `DELETE /api/world/accounts/:name`
 * - `GET /api/world/approvals`, `POST /api/world/approvals`, `POST /api/world/approvals/:id/resolve`
 */
import { Hono } from "hono";
import type { AppEnv } from "@prismshadow/penguin-library-http";
import { HttpError } from "@prismshadow/penguin-library-http";
import {
  badRequest,
  optionalBoolean,
  optionalString,
  readJson,
  requireString,
} from "@prismshadow/penguin-library-http/validate";
import type { MessagingBridge } from "./bridge.js";
import type { MessagingBindings, MessagingHistory, WorldState } from "./messaging.js";
import type { WorldLiveController } from "./world-live-controller.js";
import type {
  WorldApprovalKind,
  WorldApprovalStatus,
  WorldBackMode,
  WorldBotInfo,
  WorldChatKind,
  WorldEmitMode,
  WorldOnMode,
  WorldOverviewResponse,
  WorldPlatform,
  WorldRuntimeStatus,
  WorldScopeNode,
} from "./world-vocabulary.js";

export interface WorldRouteDeps {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  messagingRepo?: Pick<MessagingBindings, "listAll">;
  messaging?: Pick<MessagingBridge, "statusOf">;
  controller?: WorldLiveController;
}

const PLATFORM_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
};

const PLATFORM_HINTS: Readonly<Record<WorldPlatform, string>> = {
  qq: "群聊中通过 @ 机器人触发回复；单次被动回复需在平台时间窗口内完成。",
  feishu: "长连接就绪后可在私聊或群聊中直接对话，支持 Markdown 卡片排版。",
  telegram: "若需群内全量观察，请在 @BotFather 中关闭群组隐私模式（/setprivacy → Disable）。",
  discord: "请确保已在开发者后台开启 Message Content Intent 并授予频道读取与回复权限。",
  wechat: "微信机器人受平台主动消息窗口限制，建议通过互动触发及时回复。",
};

function isWorldPlatform(v: unknown): v is WorldPlatform {
  return v === "qq" || v === "feishu" || v === "telegram" || v === "discord" || v === "wechat";
}

function isWorldOnMode(v: unknown): v is WorldOnMode {
  return v === "off" || v === "mention" || v === "all";
}

function isWorldBackMode(v: unknown): v is WorldBackMode {
  return v === "off" || v === "reply" || v === "send";
}

function isWorldEmitMode(v: unknown): v is WorldEmitMode {
  return v === "final" || v === "each";
}

function isWorldChatKind(v: unknown): v is WorldChatKind {
  return v === "private" || v === "group";
}

function isWorldApprovalKind(v: unknown): v is WorldApprovalKind {
  return v === "cross_group_share" || v === "group_reopen" || v === "file_send";
}

function safeDecodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned || `item-${Date.now().toString(36)}`;
}

function friendlyBotState(
  state: string | undefined,
  enabled: boolean,
): { state: WorldBotInfo["state"]; statusLabel: string } {
  if (!enabled) return { state: "disconnected", statusLabel: "未开启" };
  if (state === "connected") return { state: "connected", statusLabel: "已连接" };
  if (state === "connecting") return { state: "configured", statusLabel: "连接中" };
  if (state === "error") return { state: "attention", statusLabel: "需要检查配置" };
  return { state: "configured", statusLabel: "已配置待激活" };
}

function buildOverview(deps: WorldRouteDeps): WorldOverviewResponse {
  const bindings = deps.worldState.listBindings();
  const accounts = deps.worldState.listAccounts();
  const approvals = deps.worldState.listApprovals();
  const policies = new Map(
    deps.messagingHistory.listPolicies().map((p) => [p.scopeKey, p]),
  );

  // Build unified bot catalog from World accounts, World bindings, and legacy messaging bindings.
  const botMap = new Map<string, WorldBotInfo>();
  const botKey = (platform: WorldPlatform, botId: string) => `${platform}:${botId}`;

  for (const acc of accounts) {
    const key = botKey(acc.platform, acc.botId);
    botMap.set(key, {
      botId: acc.botId,
      platform: acc.platform,
      platformLabel: PLATFORM_LABELS[acc.platform],
      label: acc.botLabel || `${PLATFORM_LABELS[acc.platform]} 机器人`,
      state: acc.enabled ? "connected" : "disconnected",
      statusLabel: acc.enabled ? "已就绪" : "已停用",
      hint: acc.autoSession
        ? `已开启自动按群建会话（目标助手：${acc.agentId}）。${PLATFORM_HINTS[acc.platform]}`
        : PLATFORM_HINTS[acc.platform],
      autoSession: acc.autoSession,
      agentId: acc.agentId,
      scopeCount: 0,
    });
  }

  for (const legacy of deps.messagingRepo?.listAll() ?? []) {
    if (!isWorldPlatform(legacy.channel)) continue;
    const key = botKey(legacy.channel, legacy.accountId);
    const runtime = deps.messaging?.statusOf(legacy.sessionId, legacy.channel);
    const mapped = friendlyBotState(runtime?.state, legacy.enabled);
    const existing = botMap.get(key);
    if (!existing) {
      botMap.set(key, {
        botId: legacy.accountId,
        platform: legacy.channel,
        platformLabel: PLATFORM_LABELS[legacy.channel],
        label: `${PLATFORM_LABELS[legacy.channel]} (${legacy.accountId})`,
        state: mapped.state,
        statusLabel: mapped.statusLabel,
        hint: PLATFORM_HINTS[legacy.channel],
        autoSession: false,
        scopeCount: 0,
      });
    } else if (runtime?.state === "connected") {
      existing.state = "connected";
      existing.statusLabel = "已连接";
    } else if (runtime?.state === "error") {
      existing.state = "attention";
      existing.statusLabel = "需要检查配置";
    }
  }

  // Group bindings by scopeKey to construct the World resource tree nodes.
  const scopeMap = new Map<string, WorldScopeNode>();

  for (const b of bindings) {
    const bKey = botKey(b.platform, b.botId);
    if (!botMap.has(bKey)) {
      botMap.set(bKey, {
        botId: b.botId,
        platform: b.platform,
        platformLabel: PLATFORM_LABELS[b.platform],
        label: `${PLATFORM_LABELS[b.platform]} (${b.botId})`,
        state: b.enabled ? "connected" : "configured",
        statusLabel: b.enabled ? "已就绪" : "已暂停",
        hint: PLATFORM_HINTS[b.platform],
        autoSession: false,
        scopeCount: 0,
      });
    }

    const policy = policies.get(b.scopeKey);
    const localHistoryEnabled = policy ? policy.retain : b.retainHistory;
    const localHistoryCount = deps.messagingHistory.countScope(b.scopeKey);

    let node = scopeMap.get(b.scopeKey);
    if (!node) {
      const proactiveSend = b.back === "send" || (b.platform !== "qq" && b.platform !== "wechat" && b.back !== "off");
      const observeAll = b.on === "all" || b.observe;
      const mentionOnly = b.on === "mention" && !b.observe;
      node = {
        scopeKey: b.scopeKey,
        botId: b.botId,
        platform: b.platform,
        platformLabel: PLATFORM_LABELS[b.platform],
        chatKind: b.chatKind,
        chatLabel: b.chatLabel,
        ...(b.topicLabel ? { topicLabel: b.topicLabel } : {}),
        statusLabel: b.enabled ? "已挂载" : "已暂停",
        hint: localHistoryEnabled
          ? `已开启本机局部历史（当前缓存 ${localHistoryCount} 条），仅保留本机收发记录。`
          : "本地历史默认关闭；如需在会话中回顾上下文，可手动开启本机记录。",
        capabilities: {
          mentionOnly,
          observeAll,
          proactiveSend,
          localHistoryEnabled,
          localHistoryCount,
        },
        boundSessionIds: [],
        bindingNames: [],
      };
      scopeMap.set(b.scopeKey, node);
    } else {
      if (b.on === "all" || b.observe) {
        node.capabilities.observeAll = true;
        node.capabilities.mentionOnly = false;
      }
      if (b.back === "send") node.capabilities.proactiveSend = true;
      if (localHistoryEnabled) node.capabilities.localHistoryEnabled = true;
    }

    if (!node.boundSessionIds.includes(b.sessionId)) {
      node.boundSessionIds.push(b.sessionId);
    }
    if (!node.bindingNames.includes(b.name)) {
      node.bindingNames.push(b.name);
    }
  }

  // Also include any scope that has an explicit history policy even if currently unbound.
  for (const [scopeKey, policy] of policies.entries()) {
    if (scopeMap.has(scopeKey)) continue;
    const parts = scopeKey.split("/");
    const rawPlatform = parts[0];
    const platform: WorldPlatform = isWorldPlatform(rawPlatform) ? rawPlatform : "qq";
    const botId = parts[1] || "default";
    const chatKind: WorldChatKind = parts[2] === "private" || parts[2] === "dm" ? "private" : "group";
    const chatLabel = parts[3] || (chatKind === "private" ? "私聊" : "群聊");
    const topicLabel = parts[4] === "topic" && parts[5] ? parts[5] : undefined;
    const count = deps.messagingHistory.countScope(scopeKey);
    const bKey = botKey(platform, botId);
    if (!botMap.has(bKey)) {
      botMap.set(bKey, {
        botId,
        platform,
        platformLabel: PLATFORM_LABELS[platform],
        label: `${PLATFORM_LABELS[platform]} (${botId})`,
        state: "configured",
        statusLabel: "已配置",
        hint: PLATFORM_HINTS[platform],
        autoSession: false,
        scopeCount: 0,
      });
    }
    scopeMap.set(scopeKey, {
      scopeKey,
      botId,
      platform,
      platformLabel: PLATFORM_LABELS[platform],
      chatKind,
      chatLabel,
      ...(topicLabel ? { topicLabel } : {}),
      statusLabel: "未挂载会话",
      hint: policy.retain
        ? `尚未关联会话，当前缓存 ${count} 条本机记录。`
        : "尚未关联会话，可点击一键关联或新建会话。",
      capabilities: {
        mentionOnly: platform === "qq",
        observeAll: false,
        proactiveSend: platform !== "qq" && platform !== "wechat",
        localHistoryEnabled: policy.retain,
        localHistoryCount: count,
      },
      boundSessionIds: [],
      bindingNames: [],
    });
  }

  for (const scope of scopeMap.values()) {
    const bot = botMap.get(botKey(scope.platform, scope.botId));
    if (bot) bot.scopeCount += 1;
  }

  const runtime = deps.controller?.status();
  if (runtime?.online) {
    for (const r of runtime.activeReceivers) {
      const bot = botMap.get(botKey(r.platform, r.botId));
      if (bot && r.connection === "ready") {
        bot.state = "connected";
        bot.statusLabel = r.viaWorldRuntime ? "运行时在线" : "已就绪";
      }
    }
  }

  return {
    bots: [...botMap.values()],
    scopes: [...scopeMap.values()],
    bindings,
    accounts,
    approvals,
    ...(runtime ? { runtime } : {}),
  };
}

/** Mounted at `/api/world`. */
export function worldRoutes(deps: WorldRouteDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/overview", (c) => c.json(buildOverview(deps)));

  // ---- Live World Runtime endpoints ----

  app.get("/runtime/status", (c) => {
    if (deps.controller) {
      return c.json(deps.controller.status());
    }
    const fallback: WorldRuntimeStatus = {
      online: false,
      startedAt: null,
      uptimeMs: 0,
      worldProtocolMajor: null,
      worldRuntimePath: null,
      worldFeatures: [],
      activeReceivers: [],
      bindingCount: deps.worldState.listBindings().length,
      accountCount: deps.worldState.listAccounts().length,
      inboundCount: 0,
      outboundCount: 0,
      lastEventAt: null,
    };
    return c.json(fallback);
  });

  app.post("/runtime/ingest", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未启动。");
    }
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord 或 wechat 之一。");
    }
    const rawFrame = (body as { frame?: unknown }).frame;
    if (rawFrame === null || typeof rawFrame !== "object" || Array.isArray(rawFrame)) {
      throw badRequest("frame 必须为平台原始协议帧对象。");
    }
    const botId = optionalString(body, "botId", { maxLen: 200 })?.trim();
    const scopeKey = optionalString(body, "scopeKey", { maxLen: 200 })?.trim();
    const waitRaw = (body as { waitForReplyMs?: unknown }).waitForReplyMs;
    const waitForReplyMs =
      typeof waitRaw === "number" && Number.isFinite(waitRaw) ? waitRaw : undefined;
    const authorizedReopen = optionalBoolean(body, "authorizedReopen") ?? false;

    const result = await deps.controller.ingestFrame({
      platform: rawPlatform,
      ...(botId ? { botId } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      frame: rawFrame as Record<string, unknown>,
      ...(waitForReplyMs !== undefined ? { waitForReplyMs } : {}),
      ...(authorizedReopen ? { authorizedReopen: true } : {}),
    });
    return c.json(result);
  });

  app.get("/runtime/outbox", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim();
    const rawPlatform = c.req.query("platform")?.trim();
    if (rawPlatform !== undefined && rawPlatform !== "" && !isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord 或 wechat 之一。");
    }
    const sessionId = c.req.query("sessionId")?.trim();
    const limitRaw = c.req.query("limit");
    const limit = limitRaw !== undefined ? Number(limitRaw) : 100;
    if (!Number.isFinite(limit) || limit < 1) {
      throw badRequest("limit 必须为正整数。");
    }
    const receipts =
      deps.controller?.getOutbox({
        ...(scopeKey ? { scopeKey } : {}),
        ...(rawPlatform && isWorldPlatform(rawPlatform) ? { platform: rawPlatform } : {}),
        ...(sessionId ? { sessionId } : {}),
        limit: Math.min(500, Math.floor(limit)),
      }) ?? [];
    return c.json({ receipts, count: receipts.length });
  });

  // ---- Local message history per scope ----

  app.get("/scopes/:scopeKey/messages", (c) => {
    const scopeKey = safeDecodeParam(c.req.param("scopeKey")).trim();
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    const limitRaw = c.req.query("limit");
    const sinceRaw = c.req.query("since");
    const limit = limitRaw !== undefined ? Number(limitRaw) : 30;
    const sinceMs = sinceRaw !== undefined ? Number(sinceRaw) : undefined;
    if (!Number.isFinite(limit) || limit < 1) {
      throw badRequest("limit 必须为正整数。");
    }
    if (sinceMs !== undefined && !Number.isFinite(sinceMs)) {
      throw badRequest("since 必须为毫秒时间戳。");
    }
    return c.json(
      deps.messagingHistory.query(scopeKey, {
        limit: Math.min(500, Math.floor(limit)),
        ...(sinceMs !== undefined ? { sinceMs: Math.floor(sinceMs) } : {}),
      }),
    );
  });

  app.delete("/scopes/:scopeKey/messages", (c) => {
    const scopeKey = safeDecodeParam(c.req.param("scopeKey")).trim();
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    const deleted = deps.messagingHistory.purgeScope(scopeKey);
    return c.json({ ok: true, scopeKey, deleted });
  });

  app.post("/scopes/:scopeKey/history-policy", async (c) => {
    const scopeKey = safeDecodeParam(c.req.param("scopeKey")).trim();
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    const body = await readJson(c);
    const retain = (body as { retain?: unknown }).retain;
    if (typeof retain !== "boolean") throw badRequest("retain 必须为布尔值。");
    const maxMessagesRaw = (body as { maxMessages?: unknown }).maxMessages;
    const ttlMsRaw = (body as { ttlMs?: unknown }).ttlMs;
    const purgeOnDisable = optionalBoolean(body, "purgeOnDisable") ?? false;
    const policy = deps.messagingHistory.setPolicy(scopeKey, {
      retain,
      ...(typeof maxMessagesRaw === "number" && Number.isFinite(maxMessagesRaw)
        ? { maxMessages: maxMessagesRaw }
        : {}),
      ...(typeof ttlMsRaw === "number" && Number.isFinite(ttlMsRaw) ? { ttlMs: ttlMsRaw } : {}),
      purgeOnDisable,
    });
    // Keep any matching bindings' retainHistory flag in sync with the scope policy.
    for (const b of deps.worldState.listBindings()) {
      if (b.scopeKey === scopeKey && b.retainHistory !== retain) {
        deps.worldState.patchBinding(b.name, { retainHistory: retain });
      }
    }
    deps.controller?.sync();
    return c.json({ policy });
  });

  // ---- Multi-to-many Scope <-> Session bindings ----

  app.post("/bindings", async (c) => {
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 200 }).trim();
    const sessionId = requireString(body, "sessionId", { minLen: 1, maxLen: 200 }).trim();
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord 或 wechat 之一。");
    }
    const botId =
      optionalString(body, "botId", { maxLen: 200 })?.trim() ||
      scopeKey.split("/")[1] ||
      "default";
    const chatKindRaw = (body as { chatKind?: unknown }).chatKind;
    const chatKind: WorldChatKind = isWorldChatKind(chatKindRaw) ? chatKindRaw : "group";
    const chatLabel =
      optionalString(body, "chatLabel", { maxLen: 120 })?.trim() ||
      (chatKind === "private" ? "私聊" : "群聊");
    const topicLabel = optionalString(body, "topicLabel", { maxLen: 120 })?.trim();
    const rawName = optionalString(body, "name", { maxLen: 120 })?.trim();
    const name = rawName ? sanitizeSlug(rawName) : sanitizeSlug(`${rawPlatform}-${chatLabel}-${sessionId.slice(-6)}`);

    const onRaw = (body as { on?: unknown }).on;
    if (onRaw !== undefined && !isWorldOnMode(onRaw)) {
      throw badRequest("on 必须为 off、mention 或 all。");
    }
    const backRaw = (body as { back?: unknown }).back;
    if (backRaw !== undefined && !isWorldBackMode(backRaw)) {
      throw badRequest("back 必须为 off、reply 或 send。");
    }
    const emitRaw = (body as { emit?: unknown }).emit;
    if (emitRaw !== undefined && !isWorldEmitMode(emitRaw)) {
      throw badRequest("emit 必须为 final 或 each。");
    }

    const observe = optionalBoolean(body, "observe") ?? false;
    const split = optionalBoolean(body, "split") ?? false;
    const markdown = optionalBoolean(body, "markdown") ?? true;
    const retainHistory = optionalBoolean(body, "retainHistory") ?? false;
    const enabled = optionalBoolean(body, "enabled") ?? true;

    const binding = deps.worldState.upsertBinding({
      name,
      scopeKey,
      sessionId,
      botId,
      platform: rawPlatform,
      chatKind,
      chatLabel,
      ...(topicLabel ? { topicLabel } : {}),
      on: onRaw ?? "mention",
      observe,
      back: backRaw ?? "reply",
      emit: emitRaw ?? "final",
      split,
      markdown,
      retainHistory,
      enabled,
    });

    // Explicitly synchronize opt-in history policy (default OFF).
    deps.messagingHistory.setPolicy(scopeKey, { retain: retainHistory });
    deps.controller?.sync();

    return c.json({ binding }, 201);
  });

  app.patch("/bindings/:name", async (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const existing = deps.worldState.findBinding(name);
    if (!existing) {
      throw new HttpError(404, "world_binding_not_found", "未找到对应的空间挂载规则。");
    }
    const body = await readJson(c);
    const onRaw = (body as { on?: unknown }).on;
    if (onRaw !== undefined && !isWorldOnMode(onRaw)) {
      throw badRequest("on 必须为 off、mention 或 all。");
    }
    const backRaw = (body as { back?: unknown }).back;
    if (backRaw !== undefined && !isWorldBackMode(backRaw)) {
      throw badRequest("back 必须为 off、reply 或 send。");
    }
    const emitRaw = (body as { emit?: unknown }).emit;
    if (emitRaw !== undefined && !isWorldEmitMode(emitRaw)) {
      throw badRequest("emit 必须为 final 或 each。");
    }

    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    const chatLabel = optionalString(body, "chatLabel", { maxLen: 120 })?.trim();
    const rawTopic = (body as { topicLabel?: unknown }).topicLabel;
    const topicLabel =
      rawTopic === null
        ? null
        : typeof rawTopic === "string"
          ? rawTopic.trim() || null
          : undefined;

    const observe = optionalBoolean(body, "observe");
    const split = optionalBoolean(body, "split");
    const markdown = optionalBoolean(body, "markdown");
    const retainHistory = optionalBoolean(body, "retainHistory");
    const enabled = optionalBoolean(body, "enabled");

    const binding = deps.worldState.patchBinding(name, {
      ...(sessionId ? { sessionId } : {}),
      ...(chatLabel ? { chatLabel } : {}),
      ...(topicLabel !== undefined ? { topicLabel } : {}),
      ...(onRaw !== undefined ? { on: onRaw } : {}),
      ...(observe !== undefined ? { observe } : {}),
      ...(backRaw !== undefined ? { back: backRaw } : {}),
      ...(emitRaw !== undefined ? { emit: emitRaw } : {}),
      ...(split !== undefined ? { split } : {}),
      ...(markdown !== undefined ? { markdown } : {}),
      ...(retainHistory !== undefined ? { retainHistory } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    });

    if (retainHistory !== undefined && binding) {
      deps.messagingHistory.setPolicy(binding.scopeKey, { retain: retainHistory });
    }
    deps.controller?.sync();

    return c.json({ binding });
  });

  app.delete("/bindings/:name", (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const deleted = deps.worldState.deleteBinding(name);
    if (!deleted) {
      throw new HttpError(404, "world_binding_not_found", "未找到对应的空间挂载规则。");
    }
    const purgeHistory = c.req.query("purgeHistory") === "true";
    const remaining = deps.worldState
      .listBindings()
      .filter((b) => b.scopeKey === deleted.scopeKey);
    if (purgeHistory || (remaining.length === 0 && deleted.retainHistory)) {
      deps.messagingHistory.setPolicy(deleted.scopeKey, {
        retain: false,
        purgeOnDisable: purgeHistory,
      });
    }
    deps.controller?.sync();
    return c.json({ ok: true, name });
  });

  // ---- Agent-to-Bot Account autoSession rules ----

  app.post("/accounts", async (c) => {
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord 或 wechat 之一。");
    }
    const botId = requireString(body, "botId", { minLen: 1, maxLen: 200 }).trim();
    const agentId = requireString(body, "agentId", { minLen: 1, maxLen: 200 }).trim();
    const botLabel =
      optionalString(body, "botLabel", { maxLen: 120 })?.trim() ||
      `${PLATFORM_LABELS[rawPlatform]} 机器人 (${botId})`;
    const rawName = optionalString(body, "name", { maxLen: 120 })?.trim();
    const name = rawName ? sanitizeSlug(rawName) : sanitizeSlug(`${rawPlatform}-${botId}`);

    const defaultOnRaw = (body as { defaultOn?: unknown }).defaultOn;
    if (defaultOnRaw !== undefined && !isWorldOnMode(defaultOnRaw)) {
      throw badRequest("defaultOn 必须为 off、mention 或 all。");
    }
    const defaultBackRaw = (body as { defaultBack?: unknown }).defaultBack;
    if (defaultBackRaw !== undefined && !isWorldBackMode(defaultBackRaw)) {
      throw badRequest("defaultBack 必须为 off、reply 或 send。");
    }

    const autoSession = optionalBoolean(body, "autoSession") ?? true;
    const retainHistory = optionalBoolean(body, "retainHistory") ?? false;
    const enabled = optionalBoolean(body, "enabled") ?? true;
    const rawConfig = (body as { config?: unknown }).config;
    const config =
      rawConfig !== null && typeof rawConfig === "object" && !Array.isArray(rawConfig)
        ? (rawConfig as Record<string, unknown>)
        : {};
    // Never persist raw secret fields via the World account metadata route.
    const safeConfig = Object.fromEntries(
      Object.entries(config).filter(([k]) => !/secret|token|password|key/i.test(k)),
    );

    const account = deps.worldState.upsertAccount({
      name,
      platform: rawPlatform,
      botId,
      botLabel,
      agentId,
      autoSession,
      defaultOn: defaultOnRaw ?? "mention",
      defaultBack: defaultBackRaw ?? "reply",
      retainHistory,
      enabled,
      config: safeConfig,
    });
    deps.controller?.sync();
    return c.json({ account }, 201);
  });

  app.delete("/accounts/:name", (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const removed = deps.worldState.deleteAccount(name);
    if (!removed) {
      throw new HttpError(404, "world_account_not_found", "未找到对应的机器人整号绑定规则。");
    }
    deps.controller?.sync();
    return c.json({ ok: true, name });
  });

  // ---- Local Visual Approvals ----

  app.get("/approvals", (c) => {
    const rawStatus = c.req.query("status");
    let status: WorldApprovalStatus | undefined;
    if (rawStatus !== undefined) {
      if (rawStatus !== "pending" && rawStatus !== "approved" && rawStatus !== "rejected") {
        throw badRequest("status 必须为 pending、approved 或 rejected。");
      }
      status = rawStatus;
    }
    const approvals = deps.worldState.listApprovals(status);
    return c.json({
      approvals,
      pendingCount: approvals.filter((a) => a.status === "pending").length,
    });
  });

  app.post("/approvals", async (c) => {
    const body = await readJson(c);
    const kindRaw = (body as { kind?: unknown }).kind;
    if (!isWorldApprovalKind(kindRaw)) {
      throw badRequest("kind 必须为 cross_group_share、group_reopen 或 file_send。");
    }
    const title = requireString(body, "title", { minLen: 1, maxLen: 200 }).trim();
    const summary = requireString(body, "summary", { minLen: 1, maxLen: 500 }).trim();
    const impact = requireString(body, "impact", { minLen: 1, maxLen: 500 }).trim();
    const sourceScopeKey = optionalString(body, "sourceScopeKey", { maxLen: 200 })?.trim();
    const targetScopeKey = optionalString(body, "targetScopeKey", { maxLen: 200 })?.trim();
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    const requestedBy = optionalString(body, "requestedBy", { maxLen: 120 })?.trim();
    const rawPayload = (body as { payload?: unknown }).payload;
    const payload =
      rawPayload !== null && typeof rawPayload === "object" && !Array.isArray(rawPayload)
        ? (rawPayload as Record<string, unknown>)
        : {};

    const approval = deps.worldState.createApproval({
      kind: kindRaw,
      title,
      summary,
      impact,
      ...(sourceScopeKey ? { sourceScopeKey } : {}),
      ...(targetScopeKey ? { targetScopeKey } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(requestedBy ? { requestedBy } : {}),
      payload,
    });
    return c.json({ approval }, 201);
  });

  app.post("/approvals/:id/resolve", async (c) => {
    const id = safeDecodeParam(c.req.param("id")).trim();
    const body = await readJson(c);
    const rawDecision = (body as { decision?: unknown }).decision;
    const decision =
      rawDecision === "approve" || rawDecision === "approved"
        ? "approved"
        : rawDecision === "reject" || rawDecision === "rejected"
          ? "rejected"
          : null;
    if (!decision) {
      throw badRequest("decision 必须为 approve 或 reject。");
    }
    const note = optionalString(body, "note", { maxLen: 500 })?.trim();
    const existing = deps.worldState.findApproval(id);
    if (!existing) {
      throw new HttpError(404, "world_approval_not_found", "未找到对应的审批请求。");
    }
    if (existing.status !== "pending") {
      throw new HttpError(409, "world_approval_already_resolved", "该审批请求已处理完成。");
    }
    const resolvedBy = c.var.user?.userId ?? "local_user";
    const approval = deps.worldState.resolveApproval(id, decision, resolvedBy, note);
    if (!approval) {
      throw new HttpError(404, "world_approval_not_found", "未找到对应的审批请求。");
    }
    const effect = deps.controller ? await deps.controller.executeApproval(approval) : undefined;
    return c.json({ approval, ...(effect ? { effect } : {}) });
  });

  return app;
}
