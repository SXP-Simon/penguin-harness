/**
 * World Live Runtime, Auth & Guide HTTP routes:
 * - `/runtime/status`, `/runtime/ingest`, `/runtime/explain`, `/runtime/deliveries`,
 *   `/runtime/outbox`, `/runtime/activity`, `/runtime/action`, `/runtime/send`,
 *   `/runtime/handover`, `/runtime/workers`, `/runtime/workers/:sessionId`,
 *   `/runtime/stop`, `/runtime/relay`, `/runtime/ask`, `/runtime/questions`,
 *   `/runtime/questions/:id/answer`, `/runtime/sessions`
 * - `/auth/status`, `/auth/start`, `/auth/onetime`, `GET/POST /auth/onetime/:code`,
 *   `/auth/pending-owners`, `/auth/claim-owner`
 * - `/guide`
 *
 * ZERO imports from `../world-routes.js`.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type { Hono } from "hono";
import type { AppEnv } from "@prismshadow/penguin-library-http";
import { HttpError } from "@prismshadow/penguin-library-http";
import {
  buildWorldAuthChallenge,
  getWorldAuthChallengeKind,
  type WorldProactiveSendAttachment,
} from "../world-live-controller.js";
import { getWorldGuideRecipes } from "../world-recipes.js";
import {
  diagnoseBotSetupFallback,
  evaluateExplain,
} from "../world-capabilities.js";
import {
  normalizeWorldControllers,
  normalizeWorldSessionGranularity,
  type WorldAccountTestRequest,
  type WorldAuthAccountSummary,
  type WorldBindingRecord,
  type WorldDeliveryState,
  type WorldExplainRequest,
  type WorldMessagePart,
  type WorldOneTimeAuthSubmit,
  type WorldPlatform,
  type WorldQuestionOption,
  type WorldQuestionStatus,
  type WorldRuntimeStatus,
} from "../world-vocabulary.js";
import {
  AUTH_PLATFORMS_ORDER,
  badRequest,
  computeFallbackPendingOwnerClaims,
  deriveBotIdFromCredentials,
  FALLBACK_ONETIME_AUTH_TTL_MS,
  hasSecretCredential,
  isWorldBackMode,
  isWorldDeliveryState,
  isWorldExplainPreset,
  isWorldOnMode,
  isWorldPlatform,
  legacyRowHasCredentials,
  optionalBoolean,
  optionalString,
  parseCredentialsInput,
  PLATFORM_LABELS,
  readJson,
  renderOneTimeAuthFormHtml,
  renderOneTimeAuthGoneHtml,
  renderOneTimeAuthResultHtml,
  requireString,
  rethrowControllerError,
  safeDecodeParam,
  sanitizeSlug,
  type RouteFallbackState,
  type WorldRouteDeps,
} from "./shared.js";

export function registerRuntimeRoutes(
  app: Hono<AppEnv>,
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
): void {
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
      queuedDispatchCount: 0,
      activeWorkerCount: deps.worldState.listWorkerRuns({ status: "running" }).length,
      maxConcurrentWorkers: 3,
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
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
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
    const interactionId = optionalString(body, "interactionId", { maxLen: 200 })?.trim();
    const replyTtlRaw = (body as { replyTtlMs?: unknown }).replyTtlMs;
    const replyTtlMs =
      typeof replyTtlRaw === "number" && Number.isFinite(replyTtlRaw) ? replyTtlRaw : undefined;
    const driftRaw = (body as { simulateTargetDrift?: unknown }).simulateTargetDrift;
    const simulateTargetDrift =
      driftRaw === "account" || driftRaw === "scope" ? driftRaw : undefined;
    const simulateUncertainError = optionalBoolean(body, "simulateUncertainError") ?? false;
    const delayRaw = (body as { simulateDelayMs?: unknown }).simulateDelayMs;
    const simulateDelayMs =
      typeof delayRaw === "number" && Number.isFinite(delayRaw) ? delayRaw : undefined;

    const result = await deps.controller.ingestFrame({
      platform: rawPlatform,
      ...(botId ? { botId } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      frame: rawFrame as Record<string, unknown>,
      ...(waitForReplyMs !== undefined ? { waitForReplyMs } : {}),
      ...(authorizedReopen ? { authorizedReopen: true } : {}),
      ...(interactionId ? { interactionId } : {}),
      ...(replyTtlMs !== undefined ? { replyTtlMs } : {}),
      ...(simulateTargetDrift ? { simulateTargetDrift } : {}),
      ...(simulateUncertainError ? { simulateUncertainError: true } : {}),
      ...(simulateDelayMs !== undefined ? { simulateDelayMs } : {}),
    });
    return c.json(result);
  });

  app.post("/runtime/explain", async (c) => {
    const body = await readJson(c);
    const rawPreset = (body as { preset?: unknown }).preset;
    if (rawPreset !== undefined && !isWorldExplainPreset(rawPreset)) {
      throw badRequest(
        "preset 必须为 plain_group、mention_group、rich_parts、channel_button、topic_button 或 board_event 之一。",
      );
    }
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (rawPlatform !== undefined && rawPlatform !== "board" && !isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat、github 或 board 之一。");
    }
    const rawEventType = (body as { eventType?: unknown }).eventType;
    if (
      rawEventType !== undefined &&
      rawEventType !== "message.created" &&
      rawEventType !== "interaction.created"
    ) {
      throw badRequest("eventType 必须为 message.created 或 interaction.created。");
    }
    const rawParts = (body as { parts?: unknown }).parts;
    const parts = Array.isArray(rawParts)
      ? (rawParts.filter((p) => p !== null && typeof p === "object" && !Array.isArray(p)) as WorldMessagePart[])
      : undefined;
    const versionRaw = (body as { eventVersion?: unknown }).eventVersion;
    const eventVersion =
      typeof versionRaw === "number" && Number.isFinite(versionRaw) ? Math.floor(versionRaw) : undefined;

    const explainInput: WorldExplainRequest = {
      ...(rawPreset ? { preset: rawPreset } : {}),
      ...(optionalString(body, "scopeKey", { maxLen: 200 })?.trim()
        ? { scopeKey: optionalString(body, "scopeKey", { maxLen: 200 })!.trim() }
        : {}),
      ...(rawPlatform ? { platform: rawPlatform } : {}),
      ...(optionalString(body, "chatKind", { maxLen: 40 })?.trim()
        ? { chatKind: optionalString(body, "chatKind", { maxLen: 40 })!.trim() }
        : {}),
      ...(optionalString(body, "topicLabel", { maxLen: 120 })?.trim()
        ? { topicLabel: optionalString(body, "topicLabel", { maxLen: 120 })!.trim() }
        : {}),
      ...(optionalString(body, "text", { maxLen: 2_000 }) !== undefined
        ? { text: optionalString(body, "text", { maxLen: 2_000 }) }
        : {}),
      ...(optionalBoolean(body, "mentioned") !== undefined
        ? { mentioned: optionalBoolean(body, "mentioned") }
        : {}),
      ...(rawEventType ? { eventType: rawEventType } : {}),
      ...(eventVersion !== undefined ? { eventVersion } : {}),
      ...(parts ? { parts } : {}),
      ...(optionalString(body, "interactionId", { maxLen: 160 })?.trim()
        ? { interactionId: optionalString(body, "interactionId", { maxLen: 160 })!.trim() }
        : {}),
      ...(optionalString(body, "action", { maxLen: 120 })?.trim()
        ? { action: optionalString(body, "action", { maxLen: 120 })!.trim() }
        : {}),
      ...(optionalString(body, "senderId", { maxLen: 160 })?.trim()
        ? { senderId: optionalString(body, "senderId", { maxLen: 160 })!.trim() }
        : {}),
      ...(optionalString(body, "consumer", { maxLen: 80 })?.trim()
        ? { consumer: optionalString(body, "consumer", { maxLen: 80 })!.trim() }
        : {}),
    };

    const result = deps.controller
      ? deps.controller.explainEvent(explainInput)
      : evaluateExplain(explainInput, {
          bindings: deps.worldState.listBindings(),
          accounts: deps.worldState.listAccounts(),
          isHistoryRetained: (key) => deps.messagingHistory.getPolicy(key).retain,
        });
    return c.json(result);
  });

  app.get("/runtime/deliveries", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim();
    const bindingName = c.req.query("bindingName")?.trim();
    const rawState = c.req.query("state")?.trim();
    if (rawState !== undefined && rawState !== "" && !isWorldDeliveryState(rawState)) {
      throw badRequest(
        "state 必须为 waiting、running_deferred、delivered、reply_expired、blocked_target_changed 或 uncertain。",
      );
    }
    const limitRaw = c.req.query("limit");
    const limit = limitRaw !== undefined ? Number(limitRaw) : 100;
    if (!Number.isFinite(limit) || limit < 1) {
      throw badRequest("limit 必须为正整数。");
    }
    const deliveries =
      deps.controller?.getDeliveries({
        ...(scopeKey ? { scopeKey } : {}),
        ...(bindingName ? { bindingName } : {}),
        ...(rawState && isWorldDeliveryState(rawState) ? { state: rawState } : {}),
        limit: Math.min(500, Math.floor(limit)),
      }) ?? [];
    const summary: Record<WorldDeliveryState, number> = {
      waiting: 0,
      running_deferred: 0,
      delivered: 0,
      reply_expired: 0,
      blocked_target_changed: 0,
      uncertain: 0,
    };
    for (const d of deliveries) {
      summary[d.state] += 1;
    }
    return c.json({ deliveries, count: deliveries.length, summary });
  });

  app.get("/runtime/outbox", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim();
    const rawPlatform = c.req.query("platform")?.trim();
    if (rawPlatform !== undefined && rawPlatform !== "" && !isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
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

  app.get("/runtime/activity", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim();
    const limitRaw = c.req.query("limit");
    const limit = limitRaw !== undefined ? Number(limitRaw) : 50;
    if (!Number.isFinite(limit) || limit < 1) {
      throw badRequest("limit 必须为正整数。");
    }
    const activities =
      deps.controller?.getRecentActivity({
        ...(scopeKey ? { scopeKey } : {}),
        limit: Math.min(100, Math.floor(limit)),
      }) ?? [];
    return c.json({ activities, count: activities.length });
  });

  app.post("/runtime/action", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未启动。");
    }
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 200 }).trim();
    const action = requireString(body, "action", { minLen: 1, maxLen: 120 }).trim();
    const rawArgs = (body as { args?: unknown }).args;
    if (
      rawArgs !== undefined &&
      (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))
    ) {
      throw badRequest("args 必须为 JSON 对象。");
    }
    const eventId = optionalString(body, "eventId", { maxLen: 200 })?.trim();
    const result = await deps.controller.callScopeAction({
      scopeKey,
      action,
      ...(rawArgs ? { args: rawArgs as Record<string, unknown> } : {}),
      ...(eventId ? { eventId } : {}),
    });
    return c.json(result, 200);
  });

  app.post("/runtime/send", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未启动。");
    }
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 200 }).trim();
    const rawText = optionalString(body, "text", { maxLen: 16_000 }) ?? "";
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    const replyToMessageId = optionalString(body, "replyToMessageId", { maxLen: 200 })?.trim();
    const markdown = optionalBoolean(body, "markdown");
    const allowUnbound = optionalBoolean(body, "allowUnbound");
    const simulateTargetDriftRaw = optionalString(body, "simulateTargetDrift", { maxLen: 32 });
    const simulateTargetDrift =
      simulateTargetDriftRaw === "account" || simulateTargetDriftRaw === "scope"
        ? simulateTargetDriftRaw
        : undefined;

    const attachments: WorldProactiveSendAttachment[] = [];
    const pushAttachment = (kind: "image" | "file" | "voice", rawPath: unknown, fileName?: string, mimeType?: string) => {
      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw badRequest("附件路径 filePath 必须为非空字符串。");
      }
      const filePath = rawPath.trim();
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        throw badRequest(`本地附件不存在或不是有效文件：${filePath}`);
      }
      attachments.push({
        kind,
        filePath,
        ...(fileName?.trim() ? { fileName: fileName.trim() } : {}),
        ...(mimeType?.trim() ? { mimeType: mimeType.trim() } : {}),
      });
    };

    const rawImages = (body as { images?: unknown }).images;
    if (rawImages !== undefined) {
      if (!Array.isArray(rawImages)) throw badRequest("images 必须为文件路径数组。");
      for (const p of rawImages) pushAttachment("image", p);
    }
    const rawFiles = (body as { files?: unknown }).files;
    if (rawFiles !== undefined) {
      if (!Array.isArray(rawFiles)) throw badRequest("files 必须为文件路径数组。");
      for (const p of rawFiles) pushAttachment("file", p);
    }
    const rawAttachments = (body as { attachments?: unknown }).attachments;
    if (rawAttachments !== undefined) {
      if (!Array.isArray(rawAttachments)) throw badRequest("attachments 必须为附件对象数组。");
      for (const item of rawAttachments) {
        if (item === null || typeof item !== "object" || Array.isArray(item)) {
          throw badRequest("attachments 中每一项必须为对象。");
        }
        const rec = item as Record<string, unknown>;
        const kindRaw = rec.kind;
        const kind: "image" | "file" | "voice" =
          kindRaw === "image" || kindRaw === "voice" ? kindRaw : "file";
        pushAttachment(
          kind,
          rec.filePath,
          typeof rec.fileName === "string" ? rec.fileName : undefined,
          typeof rec.mimeType === "string" ? rec.mimeType : undefined,
        );
      }
    }

    if (rawText.trim() === "" && attachments.length === 0) {
      throw badRequest("text 与附件（images/files/attachments）不能同时为空。");
    }

    const result = await deps.controller.sendProactiveMessage({
      scopeKey,
      text: rawText,
      ...(sessionId ? { sessionId } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(markdown !== undefined ? { markdown } : {}),
      ...(allowUnbound !== undefined ? { allowUnbound } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(simulateTargetDrift ? { simulateTargetDrift } : {}),
    });
    return c.json(result, 200);
  });

  app.post("/runtime/handover", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未启动。");
    }
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 240 }).trim();
    const rawAction = optionalString(body, "action", { maxLen: 24 })?.trim();
    if (rawAction !== undefined && rawAction !== "handover" && rawAction !== "release") {
      throw badRequest('action 必须为 "handover" 或 "release"。');
    }
    const action: "handover" | "release" | undefined = rawAction;
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    const title = optionalString(body, "title", { maxLen: 200 })?.trim();
    const chatLabel = optionalString(body, "chatLabel", { maxLen: 120 })?.trim();
    const topicLabel = optionalString(body, "topicLabel", { maxLen: 120 })?.trim();
    const onRaw = (body as { on?: unknown }).on;
    if (onRaw !== undefined && !isWorldOnMode(onRaw)) {
      throw badRequest("on 必须为 off、mention 或 all。");
    }
    const backRaw = (body as { back?: unknown }).back;
    if (backRaw !== undefined && !isWorldBackMode(backRaw)) {
      throw badRequest("back 必须为 off、reply 或 send。");
    }
    const retainHistory = optionalBoolean(body, "retainHistory");
    const prompt = optionalString(body, "prompt", { maxLen: 20_000 })?.trim();
    const repoPath = optionalString(body, "repoPath", { maxLen: 1_000 })?.trim();
    const branch = optionalString(body, "branch", { maxLen: 160 })?.trim();
    const notifyScopeKey = optionalString(body, "notifyScopeKey", { maxLen: 240 })?.trim();
    const parentSessionId = optionalString(body, "parentSessionId", { maxLen: 200 })?.trim();
    const cleanupWorktree = optionalBoolean(body, "cleanupWorktree");
    const forceNew = optionalBoolean(body, "forceNew");
    try {
      const result = await deps.controller.handoverScope({
        scopeKey,
        ...(action ? { action } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(title ? { title } : {}),
        ...(chatLabel ? { chatLabel } : {}),
        ...(topicLabel ? { topicLabel } : {}),
        ...(onRaw !== undefined ? { on: onRaw } : {}),
        ...(backRaw !== undefined ? { back: backRaw } : {}),
        ...(retainHistory !== undefined ? { retainHistory } : {}),
        ...(prompt ? { prompt } : {}),
        ...(repoPath ? { repoPath } : {}),
        ...(branch ? { branch } : {}),
        ...(notifyScopeKey ? { notifyScopeKey } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(cleanupWorktree !== undefined ? { cleanupWorktree } : {}),
        ...(forceNew !== undefined ? { forceNew } : {}),
      });
      const status = result.ok === false && result.code === "worker_concurrency_limit" ? 429 : 200;
      return c.json(result, status);
    } catch (err) {
      rethrowControllerError(err);
    }
  });

  app.get("/runtime/workers", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim() || undefined;
    const status = c.req.query("status")?.trim() || undefined;
    const filter = {
      ...(scopeKey ? { scopeKey } : {}),
      ...(status ? { status } : {}),
    };
    const workers = deps.controller
      ? deps.controller.listWorkerRuns(filter)
      : deps.worldState.listWorkerRuns(filter);
    return c.json({ workers });
  });

  app.get("/runtime/workers/:sessionId", (c) => {
    const sessionId = safeDecodeParam(c.req.param("sessionId")).trim();
    if (!sessionId) throw badRequest("sessionId 不能为空。");
    const worker = deps.controller
      ? deps.controller.getWorkerRun(sessionId)
      : deps.worldState.findWorkerRun(sessionId);
    if (!worker) {
      throw new HttpError(404, "world_worker_not_found", "未找到对应的 Worker 运行记录。");
    }
    return c.json({ worker });
  });

  app.post("/runtime/stop", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未挂载，无法中止会话任务。");
    }
    const body = await readJson(c);
    const scopeKey = optionalString(body, "scopeKey", { maxLen: 400 })?.trim() ?? "";
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    if (!scopeKey && !sessionId) {
      throw badRequest("scopeKey 与 sessionId 至少需提供一项。");
    }
    const actor = optionalString(body, "actor", { maxLen: 120 })?.trim();
    const reason = optionalString(body, "reason", { maxLen: 300 })?.trim();
    try {
      const result = await deps.controller.abortScopeTurn(scopeKey, {
        ...(sessionId ? { sessionId } : {}),
        ...(actor ? { actor } : {}),
        ...(reason ? { reason } : {}),
      });
      return c.json(result);
    } catch (err) {
      rethrowControllerError(err);
    }
  });

  app.post("/runtime/relay", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未挂载，无法执行会话接力迁移。");
    }
    const body = await readJson(c);
    const fromScopeKey = requireString(body, "fromScopeKey", { minLen: 1, maxLen: 400 }).trim();
    const toScopeKey = requireString(body, "toScopeKey", { minLen: 1, maxLen: 400 }).trim();
    const force = optionalBoolean(body, "force") ?? false;
    const actor = optionalString(body, "actor", { maxLen: 120 })?.trim();
    try {
      const result = await deps.controller.relaySession({
        fromScopeKey,
        toScopeKey,
        force,
        ...(actor ? { actor } : {}),
      });
      return c.json(result);
    } catch (err) {
      rethrowControllerError(err);
    }
  });

  app.post("/runtime/ask", async (c) => {
    if (!deps.controller) {
      throw new HttpError(503, "world_runtime_unavailable", "World 实时运行时未挂载，无法发送交互式提问。");
    }
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 400 }).trim();
    const question = requireString(body, "question", { minLen: 1, maxLen: 2000 }).trim();
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    const rawOptions = (body as { options?: unknown }).options;
    if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > 4) {
      throw badRequest("options 必须为包含 2 至 4 个选项的数组。");
    }
    const options: WorldQuestionOption[] = rawOptions.map((item, idx) => {
      if (typeof item === "string") {
        return { id: `opt${idx + 1}`, label: item.trim() };
      }
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw badRequest(`第 ${idx + 1} 个选项格式无效。`);
      }
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `opt${idx + 1}`;
      const label = typeof rec.label === "string" ? rec.label.trim() : "";
      const description =
        typeof rec.description === "string" && rec.description.trim()
          ? rec.description.trim()
          : undefined;
      return { id, label, ...(description ? { description } : {}) };
    });
    const rawAllowed = (body as { allowedSenderIds?: unknown }).allowedSenderIds;
    const allowedSenderIds = Array.isArray(rawAllowed)
      ? rawAllowed.map((v) => String(v ?? "").trim()).filter(Boolean)
      : undefined;
    const rawTimeout = (body as { timeoutSec?: unknown }).timeoutSec;
    const timeoutSec =
      typeof rawTimeout === "number" && Number.isFinite(rawTimeout) ? rawTimeout : undefined;
    try {
      const result = await deps.controller.askUser({
        scopeKey,
        ...(sessionId ? { sessionId } : {}),
        question,
        options,
        ...(allowedSenderIds && allowedSenderIds.length > 0 ? { allowedSenderIds } : {}),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}),
      });
      return c.json(result, 201);
    } catch (err) {
      rethrowControllerError(err);
    }
  });

  app.get("/runtime/questions", (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim() || undefined;
    const rawStatus = c.req.query("status")?.trim();
    let status: WorldQuestionStatus | undefined;
    if (rawStatus) {
      if (
        rawStatus !== "pending" &&
        rawStatus !== "answered" &&
        rawStatus !== "expired" &&
        rawStatus !== "cancelled"
      ) {
        throw badRequest('status 必须为 "pending"、"answered"、"expired" 或 "cancelled"。');
      }
      status = rawStatus;
    }
    const filter = {
      ...(scopeKey ? { scopeKey } : {}),
      ...(status ? { status } : {}),
    };
    const questions = deps.controller
      ? deps.controller.listQuestions(filter)
      : deps.worldState.listQuestions(filter);
    return c.json({ questions });
  });

  app.post("/runtime/questions/:id/answer", async (c) => {
    const id = safeDecodeParam(c.req.param("id")).trim();
    if (!id) throw badRequest("questionId 不能为空。");
    const body = await readJson(c);
    const optionId = optionalString(body, "optionId", { maxLen: 100 })?.trim();
    const text = optionalString(body, "text", { maxLen: 500 })?.trim();
    const answeredBy =
      optionalString(body, "answeredBy", { maxLen: 120 })?.trim() || "local_desktop";
    const senderId = optionalString(body, "senderId", { maxLen: 160 })?.trim();
    const interactionId = optionalString(body, "interactionId", { maxLen: 160 })?.trim();

    if (!optionId && !text) {
      throw badRequest("optionId 与 text 至少需提供一项。");
    }

    if (deps.controller) {
      const result = await deps.controller.answerQuestion(id, {
        ...(optionId ? { optionId } : {}),
        ...(text ? { text } : {}),
        answeredBy,
        ...(senderId ? { senderId } : {}),
        ...(interactionId ? { interactionId } : {}),
      });
      if (result.status === "not_found") {
        throw new HttpError(404, "question_not_found", result.reason ?? result.summary);
      }
      if (result.status === "unauthorized") {
        throw new HttpError(403, "question_unauthorized", result.reason ?? result.summary);
      }
      if (result.status === "expired" || result.status === "cancelled") {
        throw new HttpError(409, `question_${result.status}`, result.reason ?? result.summary);
      }
      if (result.status === "invalid_option") {
        throw badRequest(result.reason ?? result.summary);
      }
      return c.json(result);
    }

    // Fallback without live controller (direct worldState update)
    const q = deps.worldState.findQuestion(id);
    if (!q) {
      throw new HttpError(404, "question_not_found", `未找到编号为「${id}」的交互式提问。`);
    }
    if (q.status === "answered") {
      return c.json({
        ok: true,
        duplicate: true,
        status: "duplicate",
        question: q,
        summary: `该提问已完成作答（${q.answerText ?? q.selectedOptionId ?? ""}）。`,
      });
    }
    if (q.status === "expired" || q.status === "cancelled") {
      throw new HttpError(409, `question_${q.status}`, "该提问已失效，无法作答。");
    }
    const expMs = Date.parse(q.expiresAt);
    if (Number.isFinite(expMs) && Date.now() > expMs) {
      deps.worldState.upsertQuestion({ ...q, status: "expired" });
      throw new HttpError(409, "question_expired", "该提问已过期，无法继续作答。");
    }
    const matched =
      (optionId
        ? q.options.find((o) => o.id === optionId || o.id.toLowerCase() === optionId.toLowerCase())
        : undefined) ??
      (text
        ? (() => {
            const num = /^(\d{1,2})$/.exec(text);
            if (num) {
              const idx = Number(num[1]) - 1;
              if (idx >= 0 && idx < q.options.length) return q.options[idx];
            }
            const lower = text.toLowerCase();
            return q.options.find(
              (o) => o.id.toLowerCase() === lower || o.label.trim().toLowerCase() === lower,
            );
          })()
        : undefined);
    if (!matched) {
      throw badRequest("未匹配到有效选项。");
    }
    const updated = deps.worldState.upsertQuestion({
      ...q,
      status: "answered",
      selectedOptionId: matched.id,
      answerText: matched.label,
      answeredBy,
    });
    return c.json({
      ok: true,
      status: "answered",
      question: updated,
      summary: `已确认选择「${matched.label}」。`,
    });
  });

  app.get("/runtime/sessions", (c) => {
    const accountName = c.req.query("accountName")?.trim() || undefined;
    if (deps.controller) {
      return c.json(
        deps.controller.listActiveSessionsSummary({
          ...(accountName ? { accountName } : {}),
        }),
      );
    }
    const accounts = deps.worldState.listAccounts();
    const accountByBot = new Map(accounts.map((a) => [`${a.platform}:${a.botId}`, a]));
    const targetAccount = accountName ? deps.worldState.findAccount(accountName) : undefined;
    const workers = deps.worldState.listWorkerRuns();
    const enabled = deps.worldState.listBindings().filter((b) => {
      if (!b.enabled) return false;
      if (accountName) {
        if (!targetAccount) return false;
        return b.platform === targetAccount.platform && b.botId === targetAccount.botId;
      }
      return true;
    });
    const sessions = enabled.map((b) => {
      const acc = accountByBot.get(`${b.platform}:${b.botId}`);
      const gran = acc
        ? (acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity))
        : "per_channel";
      const accSessionId = acc
        ? (acc.accountSessionId ??
            (typeof acc.config.accountSessionId === "string" ? acc.config.accountSessionId : undefined))
        : undefined;
      const worker = workers.find((w) => w.sessionId === b.sessionId || w.scopeKey === b.scopeKey);
      return {
        bindingName: b.name,
        scopeKey: b.scopeKey,
        sessionId: b.sessionId,
        platform: b.platform,
        platformLabel: PLATFORM_LABELS[b.platform],
        botId: b.botId,
        chatKind: b.chatKind,
        chatLabel: b.chatLabel,
        ...(b.topicLabel ? { topicLabel: b.topicLabel } : {}),
        on: b.on,
        back: b.back,
        isPassThrough: Boolean(acc && gran === "per_account" && accSessionId && b.sessionId !== accSessionId),
        activeTurn: false,
        ...(worker
          ? {
              workerStatus: worker.status,
              ...(worker.branch ? { workerBranch: worker.branch } : {}),
              ...(worker.prUrl ? { prUrl: worker.prUrl } : {}),
            }
          : {}),
      };
    });
    return c.json({
      sessions,
      activeWorkerCount: workers.filter((w) => w.status === "running").length,
      maxConcurrentWorkers: 3,
      queuedDispatchCount: 0,
    });
  });

  // ---- CLI-First Unified `world auth`, First-Message Owner Claim & Built-in Guide Recipes ----

  const buildFallbackAuthAccounts = (): WorldAuthAccountSummary[] =>
    deps.worldState.listAccounts().map((acc) => {
      const key = `${acc.platform}:${acc.botId}`;
      const legacyHasCreds = (deps.messagingRepo?.listAll() ?? []).some(
        (row) =>
          row.channel === acc.platform &&
          row.accountId === acc.botId &&
          legacyRowHasCredentials(row.channel, row.config),
      );
      const hasCredentials = Boolean(fallbackState.credentialPresence.get(key) || legacyHasCreds);
      const controllers = normalizeWorldControllers(acc.config.controllers);
      const sessionGranularity =
        acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity);
      return {
        name: acc.name,
        platform: acc.platform,
        platformLabel: PLATFORM_LABELS[acc.platform],
        botId: acc.botId,
        botLabel: acc.botLabel,
        enabled: acc.enabled,
        hasCredentials,
        connected: false,
        transportState: acc.enabled ? "disconnected" : "disconnected",
        controllerCount: controllers.length,
        sessionGranularity,
      };
    });

  app.get("/auth/status", (c) => {
    if (deps.controller) {
      return c.json(deps.controller.getAuthStatus());
    }
    const accounts = buildFallbackAuthAccounts();
    const pendingOwners = computeFallbackPendingOwnerClaims(deps.worldState);
    const platforms = AUTH_PLATFORMS_ORDER.map((platform) => {
      const matching = accounts.filter((a) => a.platform === platform);
      return {
        platform,
        platformLabel: PLATFORM_LABELS[platform],
        kind: getWorldAuthChallengeKind(platform),
        qrSupported: platform === "qq" || platform === "wechat",
        accountCount: matching.length,
        connectedCount: matching.filter((a) => a.connected).length,
      };
    });
    return c.json({ accounts, pendingOwners, platforms });
  });

  const purgeFallbackOneTimeTokens = () => {
    const now = Date.now();
    for (const [k, v] of fallbackState.oneTimeAuthTokens.entries()) {
      if (now >= v.expiresAtMs) fallbackState.oneTimeAuthTokens.delete(k);
    }
  };

  app.post("/auth/start", async (c) => {
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const explicitServerUrl = optionalString(body, "serverUrl", { maxLen: 400 })?.trim();
    let defaultOrigin = "http://127.0.0.1:4096";
    try {
      defaultOrigin = new URL(c.req.url).origin;
    } catch {
      // fallback defaultOrigin
    }
    const serverUrl = explicitServerUrl || defaultOrigin;

    if (deps.controller) {
      const started = deps.controller.startAuthFlow(rawPlatform, { serverUrl });
      return c.json({
        challenge: started.challenge,
        existingAccounts: started.existingAccounts,
      });
    }
    const baseChallenge = buildWorldAuthChallenge(rawPlatform, { serverUrl });
    purgeFallbackOneTimeTokens();
    const now = Date.now();
    const code = randomBytes(24).toString("base64url");
    fallbackState.oneTimeAuthTokens.set(code, {
      platform: rawPlatform,
      createdAtMs: now,
      expiresAtMs: now + FALLBACK_ONETIME_AUTH_TTL_MS,
    });
    const challenge = {
      ...baseChallenge,
      oneTimeUrl: `${serverUrl.replace(/\/+$/, "")}/api/world/auth/onetime/${code}`,
    };
    const existingAccounts = buildFallbackAuthAccounts().filter((a) => a.platform === rawPlatform);
    return c.json({ challenge, existingAccounts });
  });

  // ---- One-Time Local Secure Auth Submit Links (5-minute TTL, single-use, ZERO secret echo) ----

  app.post("/auth/onetime", async (c) => {
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const explicitServerUrl = optionalString(body, "serverUrl", { maxLen: 400 })?.trim();
    let defaultOrigin = "http://127.0.0.1:4096";
    try {
      defaultOrigin = new URL(c.req.url).origin;
    } catch {
      // fallback defaultOrigin
    }
    const serverUrl = (explicitServerUrl || defaultOrigin).replace(/\/+$/, "");

    if (deps.controller) {
      try {
        const submit = deps.controller.createOneTimeAuthSubmit(rawPlatform, { serverUrl });
        return c.json({ submit }, 201);
      } catch (err) {
        rethrowControllerError(err);
      }
    }

    purgeFallbackOneTimeTokens();
    const code = randomBytes(24).toString("base64url");
    const createdAtMs = Date.now();
    const expiresAtMs = createdAtMs + FALLBACK_ONETIME_AUTH_TTL_MS;
    fallbackState.oneTimeAuthTokens.set(code, { platform: rawPlatform, createdAtMs, expiresAtMs });
    const submit: WorldOneTimeAuthSubmit = {
      code,
      platform: rawPlatform,
      platformLabel: PLATFORM_LABELS[rawPlatform],
      url: `${serverUrl}/api/world/auth/onetime/${code}`,
      expiresAt: new Date(expiresAtMs).toISOString(),
      securityNotice:
        "一次性本机安全提交链接（5 分钟内有效，提交一次后立即失效）。凭证将直接写入本机保险库，绝不经过聊天记录或大模型上下文。",
    };
    return c.json({ submit }, 201);
  });

  app.get("/auth/onetime/:code", (c) => {
    const code = safeDecodeParam(c.req.param("code")).trim();
    let entry: { platform: WorldPlatform; expiresAtMs: number } | null = null;
    if (deps.controller) {
      entry = deps.controller.peekOneTimeAuthToken(code);
    } else {
      purgeFallbackOneTimeTokens();
      const found = fallbackState.oneTimeAuthTokens.get(code);
      entry = found && Date.now() < found.expiresAtMs ? found : null;
    }
    c.header("Cache-Control", "no-store");
    if (!entry) {
      return c.html(renderOneTimeAuthGoneHtml(), 410);
    }
    return c.html(
      renderOneTimeAuthFormHtml(code, entry.platform, new Date(entry.expiresAtMs).toISOString()),
      200,
    );
  });

  app.post("/auth/onetime/:code", async (c) => {
    const code = safeDecodeParam(c.req.param("code")).trim();
    const accept = (c.req.header("accept") ?? "").toLowerCase();
    const wantsHtml = accept.includes("text/html") && !accept.includes("application/json");
    c.header("Cache-Control", "no-store");

    // Immediately consume & delete code (strict single-use!).
    let entry: { platform: WorldPlatform; expiresAtMs: number } | null = null;
    if (deps.controller) {
      entry = deps.controller.consumeOneTimeAuthToken(code);
    } else {
      purgeFallbackOneTimeTokens();
      const found = fallbackState.oneTimeAuthTokens.get(code);
      if (found) {
        fallbackState.oneTimeAuthTokens.delete(code);
        if (Date.now() < found.expiresAtMs) {
          entry = found;
        }
      }
    }

    if (!entry) {
      if (wantsHtml) {
        return c.html(renderOneTimeAuthGoneHtml(), 410);
      }
      return c.json(
        {
          error: {
            code: "onetime_token_expired",
            message: "该一次性安全提交链接已过期或已被使用，请重新生成。",
          },
        },
        410,
      );
    }

    const platform = entry.platform;
    const contentType = (c.req.header("content-type") ?? "").toLowerCase();
    let body: Record<string, unknown> = {};
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const rawText = await c.req.text();
      const params = new URLSearchParams(rawText);
      const parsed: Record<string, unknown> = {};
      for (const [k, v] of params.entries()) {
        if (v !== "") parsed[k] = v;
      }
      body = parsed;
    } else {
      const rawText = await c.req.text();
      if (rawText.trim() !== "") {
        try {
          const parsed: unknown = JSON.parse(rawText);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>;
          } else {
            throw new Error("not an object");
          }
        } catch {
          const params = new URLSearchParams(rawText);
          const parsed: Record<string, unknown> = {};
          for (const [k, v] of params.entries()) {
            if (v !== "") parsed[k] = v;
          }
          body = parsed;
        }
      }
    }

    const credentials =
      parseCredentialsInput((body as { credentials?: unknown }).credentials) ??
      parseCredentialsInput(body);
    const rawBotId = typeof body.botId === "string" ? body.botId.trim() : "";
    const topAppId = typeof body.appId === "string" ? body.appId.trim() : undefined;
    const botId =
      rawBotId ||
      deriveBotIdFromCredentials(platform, credentials) ||
      (platform === "github" ? topAppId : undefined) ||
      (platform === "wechat" && hasSecretCredential(credentials)
        ? `wechat-${Date.now().toString(36)}`
        : "");

    if (!botId || !credentials || !hasSecretCredential(credentials)) {
      const errMsg = "缺少必要凭证或机器人标识（botId / Token / Secret / 私钥路径），请重新生成一次性链接并完整填写。";
      if (wantsHtml) {
        return c.html(
          renderOneTimeAuthResultHtml({
            ok: false,
            platformLabel: PLATFORM_LABELS[platform],
            title: "凭证提交未完成",
            summary: errMsg,
          }),
          400,
        );
      }
      return c.json({ error: { code: "invalid_credentials", message: errMsg } }, 400);
    }

    const existingAccount = deps.worldState
      .listAccounts()
      .find((a) => a.platform === platform && a.botId === botId);
    const name = existingAccount?.name ?? sanitizeSlug(`${platform}-${botId}`);
    const agentId =
      (typeof body.agentId === "string" && body.agentId.trim()) ||
      existingAccount?.agentId ||
      "default";
    const botLabel =
      (typeof body.botLabel === "string" && body.botLabel.trim()) ||
      existingAccount?.botLabel ||
      `${PLATFORM_LABELS[platform]} 机器人 (${botId})`;
    const apiBaseUrl =
      typeof body.apiBaseUrl === "string" && body.apiBaseUrl.trim() ? body.apiBaseUrl.trim() : undefined;
    const gatewayUrl =
      typeof body.gatewayUrl === "string" && body.gatewayUrl.trim() ? body.gatewayUrl.trim() : undefined;
    const liveProbe =
      typeof body.liveProbe === "boolean"
        ? body.liveProbe
        : body.liveProbe === "true"
          ? true
          : body.liveProbe === "false"
            ? false
            : undefined;

    const existingSafeConfig: Record<string, unknown> = existingAccount
      ? Object.fromEntries(
          Object.entries(existingAccount.config ?? {}).filter(
            ([k]) => !/secret|token|password|key|pem/i.test(k),
          ),
        )
      : {};
    const safeConfig: Record<string, unknown> = { ...existingSafeConfig };
    if (credentials.appId) safeConfig.appId = credentials.appId;
    if (credentials.installationId) safeConfig.installationId = credentials.installationId;
    if (credentials.repos) safeConfig.repos = credentials.repos;
    if (apiBaseUrl) safeConfig.apiBaseUrl = apiBaseUrl;
    if (gatewayUrl) safeConfig.gatewayUrl = gatewayUrl;

    const key = `${platform}:${botId}`;
    fallbackState.credentialPresence.set(key, true);
    deps.controller?.saveBotCredentials(platform, botId, credentials);

    const account = deps.worldState.upsertAccount({
      name,
      platform,
      botId,
      botLabel,
      agentId,
      autoSession: existingAccount?.autoSession ?? true,
      defaultOn: existingAccount?.defaultOn ?? "mention",
      defaultBack: existingAccount?.defaultBack ?? "reply",
      retainHistory: existingAccount?.retainHistory ?? false,
      enabled: true,
      config: safeConfig,
    });
    if (deps.controller) {
      await deps.controller.syncAsync();
    }

    const testReq: WorldAccountTestRequest = {
      platform,
      botId,
      botLabel,
      agentId,
      credentials,
      ...(liveProbe !== undefined ? { liveProbe } : {}),
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
      ...(gatewayUrl ? { gatewayUrl } : {}),
    };
    const diagnostic = deps.controller
      ? await deps.controller.testAccountConnectionLive(testReq)
      : diagnoseBotSetupFallback(testReq, { hasCredentials: true, receiverReady: true });
    if (!deps.controller) {
      fallbackState.diagnostics.set(key, diagnostic);
    }

    if (wantsHtml) {
      return c.html(
        renderOneTimeAuthResultHtml({
          ok: true,
          platformLabel: PLATFORM_LABELS[platform],
          botId,
          title: "凭证已安全写入本机保险库",
          summary: `${diagnostic.title}：${diagnostic.summary}`,
        }),
        200,
      );
    }

    return c.json(
      {
        ok: true,
        platform,
        botId,
        account,
        hasCredentials: true,
        diagnostic,
      },
      200,
    );
  });

  app.get("/auth/pending-owners", (c) => {
    const pendingOwners = deps.controller
      ? deps.controller.listPendingOwnerClaims()
      : computeFallbackPendingOwnerClaims(deps.worldState);
    return c.json({ pendingOwners, count: pendingOwners.length });
  });

  app.post("/auth/claim-owner", async (c) => {
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const botId = requireString(body, "botId", { minLen: 1, maxLen: 200 }).trim();
    const senderId = requireString(body, "senderId", { minLen: 1, maxLen: 200 }).trim();
    const label = optionalString(body, "label", { maxLen: 120 })?.trim();
    const bindPrivateChat = optionalBoolean(body, "bindPrivateChat");

    if (deps.controller) {
      try {
        const res = await deps.controller.claimFirstOwner({
          platform: rawPlatform,
          botId,
          senderId,
          ...(label ? { label } : {}),
          ...(bindPrivateChat !== undefined ? { bindPrivateChat } : {}),
        });
        return c.json(res, 200);
      } catch (err) {
        rethrowControllerError(err);
      }
    }

    const matchingAccounts = deps.worldState
      .listAccounts()
      .filter((a) => a.platform === rawPlatform && a.botId === botId);
    const account = matchingAccounts.find((a) => a.enabled) ?? matchingAccounts[0];
    if (!account) {
      throw new HttpError(404, "world_account_not_found", `未找到机器人账号（${rawPlatform}:${botId}）。`);
    }
    const recentSpeaker = deps.worldState
      .listRecentSpeakers({ platform: rawPlatform, botId })
      .find((sp) => sp.senderId === senderId);
    const effectiveLabel = label || recentSpeaker?.senderLabel;
    const existingControllers = normalizeWorldControllers(account.config.controllers);
    const controller = {
      senderId,
      ...(effectiveLabel ? { label: effectiveLabel } : {}),
      ...(recentSpeaker?.scopeKey ? { sourceScopeKey: recentSpeaker.scopeKey } : {}),
      ...(recentSpeaker?.chatLabel ? { sourceChatLabel: recentSpeaker.chatLabel } : {}),
      grantedAt: new Date().toISOString(),
    };
    const nextControllers = [
      ...existingControllers.filter((item) => item.senderId !== senderId),
      controller,
    ];
    deps.worldState.upsertAccount({
      name: account.name,
      platform: account.platform,
      botId: account.botId,
      botLabel: account.botLabel,
      agentId: account.agentId,
      autoSession: account.autoSession,
      defaultOn: account.defaultOn,
      defaultBack: account.defaultBack,
      retainHistory: account.retainHistory,
      enabled: account.enabled,
      config: { ...account.config, controllers: nextControllers },
    });

    let binding: WorldBindingRecord | undefined;
    let sessionId: string | undefined;
    if (bindPrivateChat !== false) {
      const privateScopeKey = `${rawPlatform}/${botId}/private/${senderId}`;
      const existingPrivate = deps.worldState
        .listBindings()
        .find((b) => b.enabled && b.scopeKey === privateScopeKey);
      if (existingPrivate) {
        binding = existingPrivate;
        sessionId = existingPrivate.sessionId;
      } else {
        sessionId = `sess_owner_${sanitizeSlug(`${rawPlatform}-${botId}`)}`;
        binding = deps.worldState.upsertBinding({
          name: sanitizeSlug(`owner-${rawPlatform}-${botId.slice(-8)}-${senderId.slice(-6)}`),
          scopeKey: privateScopeKey,
          sessionId,
          botId,
          platform: rawPlatform,
          chatKind: "private",
          chatLabel: effectiveLabel ? `${effectiveLabel}（主人私聊）` : `${PLATFORM_LABELS[rawPlatform]} 主人私聊`,
          on: "all",
          observe: false,
          back: "reply",
          emit: "final",
          split: false,
          markdown: true,
          retainHistory: account.retainHistory,
          allowProactiveTool: true,
          enabled: true,
        });
        deps.worldState.deleteDiscoveredScope(privateScopeKey);
      }
    }
    return c.json({
      ok: true,
      accountName: account.name,
      controller,
      ...(binding ? { binding } : {}),
      ...(sessionId ? { sessionId } : {}),
      summary: binding
        ? `已将「${effectiveLabel || senderId}」设为可信主人并自动绑定私聊会话（${sessionId}）。`
        : `已将「${effectiveLabel || senderId}」设为可信主人。`,
    });
  });

  app.get("/guide", (c) => {
    const topic = c.req.query("topic")?.trim() || undefined;
    return c.json(getWorldGuideRecipes(topic));
  });
}
