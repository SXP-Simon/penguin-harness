/**
 * World Bindings, Dual-Direction Hook Filters, Scope History, Cursors & Isolation HTTP routes:
 * - `GET/POST /filters`, `DELETE /filters/:name` (v2 symmetric inbound/outbound hook filters)
 * - `GET /messages`, `GET/DELETE /scopes/:scopeKey/messages`, `POST /scopes/:scopeKey/history-policy`
 * - `POST /scopes/:scopeKey/split-independent`, `POST /scopes/:scopeKey/request-share`
 * - `GET/PUT/DELETE /cursors`
 * - `POST /bindings`, `PATCH /bindings/:name`, `DELETE /bindings/:name`
 *
 * ZERO imports from `../world-routes.js`.
 */
import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import type { AppEnv } from "@prismshadow/penguin-library-http";
import { HttpError } from "@prismshadow/penguin-library-http";
import type { UpsertWorldInboundFilterInput } from "../repos/world-state.js";
import type {
  WorldBindingRecord,
  WorldChatKind,
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldHookFilterRule,
  WorldInboundFilterKind,
} from "../world-vocabulary.js";
import {
  badRequest,
  evaluateCompatibility,
  isWorldBackMode,
  isWorldChatKind,
  isWorldEmitMode,
  isWorldHookFilterDirection,
  isWorldOnMode,
  isWorldPlatform,
  optionalBoolean,
  optionalString,
  readJson,
  readOptionalJson,
  requireString,
  rethrowControllerError,
  safeDecodeParam,
  sanitizeSlug,
  validateFilterOnErrorForDirection,
  type WorldRouteDeps,
} from "./shared.js";

interface ParsedBindingScriptSpec {
  command: string;
  args?: string[];
  timeoutMs?: number;
  cwd?: string;
  onError?: WorldHookFilterOnError;
  enabled?: boolean;
}

function parseBindingScriptInput(
  raw: unknown,
  direction: WorldHookFilterDirection,
  allowNull: boolean,
): ParsedBindingScriptSpec | null | undefined {
  if (raw === undefined) return undefined;
  const fieldName = direction === "outbound" ? "outboundScript" : "inboundScript";
  if (raw === null) {
    if (allowNull) return null;
    throw badRequest(`${fieldName} 必须为命令字符串或脚本配置对象。`);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      if (allowNull) return null;
      throw badRequest(`${fieldName} 命令不能为空。`);
    }
    return { command: trimmed };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw badRequest(`${fieldName} 必须为命令字符串或脚本配置对象。`);
  }
  const obj = raw as Record<string, unknown>;
  const command = typeof obj.command === "string" ? obj.command.trim() : "";
  if (!command) {
    throw badRequest(`${fieldName}.command 必须为非空字符串。`);
  }
  let args: string[] | undefined;
  if (obj.args !== undefined) {
    if (!Array.isArray(obj.args) || !obj.args.every((item) => typeof item === "string")) {
      throw badRequest(`${fieldName}.args 必须为字符串数组。`);
    }
    args = obj.args;
  }
  let timeoutMs: number | undefined;
  if (obj.timeoutMs !== undefined) {
    if (typeof obj.timeoutMs !== "number" || !Number.isFinite(obj.timeoutMs) || obj.timeoutMs <= 0) {
      throw badRequest(`${fieldName}.timeoutMs 必须为正数。`);
    }
    timeoutMs = Math.floor(obj.timeoutMs);
  }
  let cwd: string | undefined;
  if (obj.cwd !== undefined) {
    if (typeof obj.cwd !== "string") {
      throw badRequest(`${fieldName}.cwd 必须为字符串。`);
    }
    cwd = obj.cwd.trim() || undefined;
  }
  const onError = validateFilterOnErrorForDirection(obj.onError, direction);
  let enabled: boolean | undefined;
  if (obj.enabled !== undefined) {
    if (typeof obj.enabled !== "boolean") {
      throw badRequest(`${fieldName}.enabled 必须为布尔值。`);
    }
    enabled = obj.enabled;
  }
  return {
    command,
    ...(args ? { args } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(cwd ? { cwd } : {}),
    ...(onError ? { onError } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
  };
}

function persistFilterRule(
  deps: WorldRouteDeps,
  input: UpsertWorldInboundFilterInput,
): WorldHookFilterRule {
  if (deps.controller) {
    try {
      return deps.controller.upsertPersistedFilter(input);
    } catch (err) {
      rethrowControllerError(err);
    }
  }
  if (
    input.kind === "command" &&
    (typeof input.config?.command !== "string" || input.config.command.trim() === "")
  ) {
    throw badRequest('command 类型过滤器必须在 config 中提供非空 "command"。');
  }
  return deps.worldState.upsertInboundFilter(input);
}

function upsertBindingAttachedScript(
  deps: WorldRouteDeps,
  params: {
    bindingName: string;
    scopeKey: string;
    direction: WorldHookFilterDirection;
    preferredName?: string;
    script: ParsedBindingScriptSpec;
  },
): WorldHookFilterRule {
  const ruleName = params.preferredName?.trim() || `${params.bindingName}:${params.direction}`;
  const config: Record<string, unknown> = {
    command: params.script.command,
    ...(params.script.args ? { args: params.script.args } : {}),
    ...(params.script.timeoutMs !== undefined ? { timeoutMs: params.script.timeoutMs } : {}),
    ...(params.script.cwd ? { cwd: params.script.cwd } : {}),
  };
  return persistFilterRule(deps, {
    name: ruleName,
    scopeKey: params.scopeKey,
    direction: params.direction,
    bindingName: params.bindingName,
    kind: "command",
    config,
    ...(params.script.onError ? { onError: params.script.onError } : {}),
    enabled: params.script.enabled ?? true,
  });
}

export function registerBindingFilterRoutes(app: Hono<AppEnv>, deps: WorldRouteDeps): void {
  // ---- Persisted Runtime Hook Filters (v2 symmetric `inbound` & `outbound`) ----

  app.get("/filters", (c) => {
    const rawDirection = c.req.query("direction")?.trim();
    let direction: WorldHookFilterDirection | undefined;
    if (rawDirection !== undefined && rawDirection !== "") {
      if (!isWorldHookFilterDirection(rawDirection)) {
        throw badRequest('direction 必须为 "inbound" 或 "outbound"。');
      }
      direction = rawDirection;
    }
    const scopeKey = c.req.query("scopeKey")?.trim() || undefined;
    const bindingName = c.req.query("bindingName")?.trim() || undefined;
    const filter = {
      ...(direction ? { direction } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      ...(bindingName ? { bindingName } : {}),
    };
    const filters = deps.controller
      ? deps.controller.listPersistedFilters(filter)
      : deps.worldState.listHookFilters(filter);
    return c.json({ filters });
  });

  app.post("/filters", async (c) => {
    const body = await readJson(c);
    const name = requireString(body, "name", { minLen: 1, maxLen: 120 }).trim();
    const scopeKey = optionalString(body, "scopeKey", { maxLen: 240 })?.trim() || "*";
    const rawDirection = (body as { direction?: unknown }).direction;
    if (rawDirection !== undefined && !isWorldHookFilterDirection(rawDirection)) {
      throw badRequest('direction 必须为 "inbound" 或 "outbound"。');
    }
    const direction: WorldHookFilterDirection = rawDirection ?? "inbound";
    const bindingName = optionalString(body, "bindingName", { maxLen: 120 })?.trim() || undefined;
    const rawKind = (body as { kind?: unknown }).kind;
    if (rawKind !== "debounce" && rawKind !== "command") {
      throw badRequest('kind 必须为 "debounce" 或 "command"。');
    }
    const kind: WorldInboundFilterKind = rawKind;
    if (direction === "outbound" && kind === "debounce") {
      throw badRequest('出站过滤器（direction="outbound"）不支持 debounce 类型，仅支持 "command" 脚本。');
    }
    const rawConfig = (body as { config?: unknown }).config;
    if (rawConfig !== undefined && (rawConfig === null || typeof rawConfig !== "object" || Array.isArray(rawConfig))) {
      throw badRequest("config 必须为 JSON 对象。");
    }
    const config = (rawConfig as Record<string, unknown> | undefined) ?? {};
    const onError = validateFilterOnErrorForDirection(
      (body as { onError?: unknown }).onError,
      direction,
    );
    const enabled = optionalBoolean(body, "enabled") ?? true;

    const filter = persistFilterRule(deps, {
      name,
      scopeKey,
      direction,
      ...(bindingName ? { bindingName } : {}),
      kind,
      config,
      ...(onError ? { onError } : {}),
      enabled,
    });
    return c.json({ filter }, 201);
  });

  app.delete("/filters/:name", (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    if (!name) throw badRequest("name 不能为空。");
    const deleted = deps.controller
      ? deps.controller.deletePersistedFilter(name)
      : deps.worldState.deleteInboundFilter(name);
    return c.json({ deleted, name }, 200);
  });

  // ---- Local / remote message history per scope (with monotonic seq cursor pagination) ----

  const queryScopeMessages = async (c: Context<AppEnv>, scopeKey: string) => {
    const limitRaw = c.req.query("limit");
    const sinceRaw = c.req.query("since");
    const sinceSeqRaw = c.req.query("sinceSeq") ?? c.req.query("sinceId");
    const beforeSeqRaw = c.req.query("beforeSeq") ?? c.req.query("beforeId");
    const limit = limitRaw !== undefined ? Number(limitRaw) : 30;
    const sinceMs = sinceRaw !== undefined ? Number(sinceRaw) : undefined;
    const sinceSeq = sinceSeqRaw !== undefined && sinceSeqRaw !== "" ? Number(sinceSeqRaw) : undefined;
    const beforeSeq = beforeSeqRaw !== undefined && beforeSeqRaw !== "" ? Number(beforeSeqRaw) : undefined;

    if (!Number.isFinite(limit) || limit < 1) {
      throw badRequest("limit 必须为正整数。");
    }
    if (sinceMs !== undefined && !Number.isFinite(sinceMs)) {
      throw badRequest("since 必须为毫秒时间戳。");
    }
    if (sinceSeq !== undefined && (!Number.isFinite(sinceSeq) || sinceSeq < 0)) {
      throw badRequest("sinceSeq / sinceId 必须为非负整数。");
    }
    if (beforeSeq !== undefined && (!Number.isFinite(beforeSeq) || beforeSeq < 1)) {
      throw badRequest("beforeSeq / beforeId 必须为正整数。");
    }
    const queryOpts = {
      limit: Math.min(500, Math.floor(limit)),
      ...(sinceMs !== undefined ? { sinceMs: Math.floor(sinceMs) } : {}),
      ...(sinceSeq !== undefined ? { sinceSeq: Math.floor(sinceSeq) } : {}),
      ...(beforeSeq !== undefined ? { beforeSeq: Math.floor(beforeSeq) } : {}),
    };
    if (deps.controller) {
      return c.json(await deps.controller.getScopeHistory(scopeKey, queryOpts));
    }
    return c.json(deps.messagingHistory.query(scopeKey, queryOpts));
  };

  app.get("/messages", async (c) => {
    const scopeKey = c.req.query("scopeKey")?.trim() ?? "";
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    return await queryScopeMessages(c, scopeKey);
  });

  app.get("/scopes/:scopeKey/messages", async (c) => {
    const scopeKey = safeDecodeParam(c.req.param("scopeKey")).trim();
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    return await queryScopeMessages(c, scopeKey);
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

  // ---- Persistent Consumer Cursors (`world_cursors`) ----

  app.get("/cursors", (c) => {
    const consumer = c.req.query("consumer")?.trim() || undefined;
    const scopeKey = c.req.query("scopeKey")?.trim() || undefined;
    const cursors = deps.worldState.listCursors({
      ...(consumer ? { consumer } : {}),
      ...(scopeKey ? { scopeKey } : {}),
    });
    return c.json({ cursors });
  });

  app.put("/cursors", async (c) => {
    const body = await readJson(c);
    const consumer = requireString(body, "consumer", { minLen: 1, maxLen: 160 }).trim();
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 240 }).trim();
    const rawSeq = (body as { cursorSeq?: unknown }).cursorSeq;
    if (typeof rawSeq !== "number" || !Number.isFinite(rawSeq) || rawSeq < 0) {
      throw badRequest("cursorSeq 必须为非负整数。");
    }
    const rawMeta = (body as { metadata?: unknown }).metadata;
    if (
      rawMeta !== undefined &&
      (rawMeta === null || typeof rawMeta !== "object" || Array.isArray(rawMeta))
    ) {
      throw badRequest("metadata 必须为 JSON 对象。");
    }
    const cursor = deps.worldState.upsertCursor({
      consumer,
      scopeKey,
      cursorSeq: Math.floor(rawSeq),
      ...(rawMeta ? { metadata: rawMeta as Record<string, unknown> } : {}),
    });
    return c.json({ cursor });
  });

  app.delete("/cursors", (c) => {
    const consumer = c.req.query("consumer")?.trim() ?? "";
    const scopeKey = c.req.query("scopeKey")?.trim() ?? "";
    if (consumer === "" || scopeKey === "") {
      throw badRequest("consumer 与 scopeKey 均不能为空。");
    }
    const deleted = deps.worldState.deleteCursor(consumer, scopeKey);
    return c.json({ deleted, consumer, scopeKey });
  });

  // ---- Scope context isolation actions (split independent / request cross-group share) ----

  app.post("/scopes/:scopeKey/split-independent", async (c) => {
    const scopeKey = safeDecodeParam(c.req.param("scopeKey")).trim();
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");

    if (deps.controller) {
      try {
        const result = await deps.controller.splitScopeToIndependentSession(scopeKey);
        return c.json(result, 200);
      } catch (err) {
        rethrowControllerError(err);
      }
    }

    const scopeBindings = deps.worldState.listBindings().filter((b) => b.scopeKey === scopeKey);
    if (scopeBindings.length === 0) {
      throw new HttpError(404, "world_scope_not_bound", "未找到该聊天的挂载记录，请先为它关联对话。");
    }
    const anchor = scopeBindings.find((b) => b.enabled) ?? scopeBindings[0]!;
    const previousSessionId = anchor.sessionId;
    const newSessionId = `sess_indep_${randomUUID().slice(0, 10)}`;
    let updatedPrimary: WorldBindingRecord = { ...anchor, sessionId: newSessionId };
    for (const b of scopeBindings) {
      const patched = deps.worldState.patchBinding(b.name, { sessionId: newSessionId });
      if (patched && b.name === anchor.name) {
        updatedPrimary = patched;
      }
    }
    const summary = `已为「${anchor.chatLabel}」创建全新独立对话，后续发言将与其它群完全隔离（原对话记录已完整保留）。`;
    return c.json({ binding: updatedPrimary, newSessionId, previousSessionId, summary }, 200);
  });

  app.post("/scopes/:scopeKey/request-share", async (c) => {
    const scopeKey = safeDecodeParam(c.req.param("scopeKey")).trim();
    if (scopeKey === "") throw badRequest("scopeKey 不能为空。");
    const body = await readOptionalJson(c);
    const targetScopeKey = optionalString(body, "targetScopeKey", { maxLen: 200 })?.trim();
    const requestedBy = c.var.user?.userId ?? "local_user";

    if (deps.controller) {
      try {
        const result = deps.controller.requestCrossGroupShare(scopeKey, {
          ...(targetScopeKey ? { targetScopeKey } : {}),
          requestedBy,
        });
        return c.json(result, 201);
      } catch (err) {
        rethrowControllerError(err);
      }
    }

    const allBindings = deps.worldState.listBindings();
    const sourceBinding =
      allBindings.find((b) => b.enabled && b.scopeKey === scopeKey) ??
      allBindings.find((b) => b.scopeKey === scopeKey);
    if (!sourceBinding) {
      throw new HttpError(404, "world_scope_not_bound", "未找到该群聊的挂载记录，请先为它关联对话。");
    }
    if (sourceBinding.chatKind !== "group") {
      throw new HttpError(400, "world_private_share_forbidden", "私聊会话严格隔离，不允许参与跨群共享。");
    }

    let targetBinding: WorldBindingRecord | undefined;
    if (targetScopeKey) {
      if (targetScopeKey === scopeKey) {
        throw new HttpError(400, "world_same_scope_share", "源群与目标群不能是同一个群聊。");
      }
      targetBinding =
        allBindings.find((b) => b.enabled && b.scopeKey === targetScopeKey) ??
        allBindings.find((b) => b.scopeKey === targetScopeKey);
      if (!targetBinding) {
        throw new HttpError(404, "world_target_scope_not_found", "未找到目标群聊的挂载记录，请先为目标群关联对话。");
      }
      if (targetBinding.chatKind !== "group") {
        throw new HttpError(400, "world_private_share_forbidden", "目标聊天为私聊，私聊会话绝不参与跨群共享。");
      }
    } else {
      const otherGroupBindings = allBindings.filter(
        (b) => b.enabled && b.chatKind === "group" && b.scopeKey !== scopeKey,
      );
      targetBinding =
        otherGroupBindings.find(
          (b) => b.platform === sourceBinding.platform && b.botId === sourceBinding.botId,
        ) ?? otherGroupBindings[0];
    }

    const approval = deps.worldState.createApproval({
      kind: "cross_group_share",
      title: targetBinding
        ? `跨群共享会话授权：${sourceBinding.chatLabel} ↔ ${targetBinding.chatLabel}`
        : "跨群共享会话授权",
      summary: targetBinding
        ? `请求创建全新共享会话，让「${sourceBinding.chatLabel}」与「${targetBinding.chatLabel}」共享同一 AI 对话上下文。`
        : `请求为「${sourceBinding.chatLabel}」创建独立跨群共享会话。`,
      impact: targetBinding
        ? `批准后将创建全新共享会话，并将「${sourceBinding.chatLabel}」与「${targetBinding.chatLabel}」共同挂载至该会话，绝不触碰任何私聊会话。`
        : "批准后将创建独立跨群共享会话并完成群挂载，绝不触碰任何私聊会话。",
      sourceScopeKey: sourceBinding.scopeKey,
      ...(targetBinding ? { targetScopeKey: targetBinding.scopeKey } : {}),
      sessionId: sourceBinding.sessionId,
      requestedBy,
      payload: {
        sourceBindingName: sourceBinding.name,
        ...(targetBinding ? { targetBindingName: targetBinding.name } : {}),
        platform: sourceBinding.platform,
        botId: sourceBinding.botId,
      },
    });
    return c.json({ approval }, 201);
  });

  // ---- Multi-to-many Scope <-> Session bindings ----

  app.post("/bindings", async (c) => {
    const body = await readJson(c);
    const scopeKey = requireString(body, "scopeKey", { minLen: 1, maxLen: 200 }).trim();
    const sessionId = requireString(body, "sessionId", { minLen: 1, maxLen: 200 }).trim();
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (rawPlatform !== "board" && !isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const botId =
      optionalString(body, "botId", { maxLen: 200 })?.trim() ||
      scopeKey.split("/")[1] ||
      "default";
    const chatKindRaw = (body as { chatKind?: unknown }).chatKind;
    const resourceKindRaw = optionalString(body, "resourceKind", { maxLen: 64 })?.trim();
    const eventTypeRaw = optionalString(body, "eventType", { maxLen: 64 })?.trim();
    const consumerRaw = optionalString(body, "consumer", { maxLen: 80 })?.trim();
    const rawReqFields = (body as { requiredFields?: unknown }).requiredFields;
    const requiredFields = Array.isArray(rawReqFields)
      ? rawReqFields.filter((f): f is string => typeof f === "string" && f.trim() !== "")
      : undefined;

    const chatKind: WorldChatKind = isWorldChatKind(chatKindRaw) ? chatKindRaw : "group";
    const explicitNonImKind =
      resourceKindRaw ??
      (typeof chatKindRaw === "string" && !isWorldChatKind(chatKindRaw) ? chatKindRaw.trim() : undefined);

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
    const allowProactiveTool = optionalBoolean(body, "allowProactiveTool");
    const syncDesktopOutput = optionalBoolean(body, "syncDesktopOutput");
    const enabled = optionalBoolean(body, "enabled") ?? true;

    let inboundFilter = optionalString(body, "inboundFilter", { maxLen: 120 })?.trim() || undefined;
    let outboundFilter = optionalString(body, "outboundFilter", { maxLen: 120 })?.trim() || undefined;
    const inboundScript = parseBindingScriptInput(
      (body as { inboundScript?: unknown }).inboundScript,
      "inbound",
      false,
    );
    const outboundScript = parseBindingScriptInput(
      (body as { outboundScript?: unknown }).outboundScript,
      "outbound",
      false,
    );

    // Platform / Consumer Manifest Compatibility Check (Contract 1 & 2)
    const compatibility = evaluateCompatibility(deps, {
      platform: rawPlatform,
      scopeKey,
      chatKind,
      ...(explicitNonImKind ? { resourceKind: explicitNonImKind } : {}),
      ...(topicLabel ? { topicLabel } : {}),
      on: onRaw ?? "mention",
      observe,
      back: backRaw ?? "reply",
      ...(eventTypeRaw ? { eventType: eventTypeRaw } : {}),
      ...(requiredFields ? { requiredFields } : {}),
      ...(consumerRaw ? { consumer: consumerRaw } : {}),
    });

    if (compatibility.status === "incompatible" || !isWorldPlatform(rawPlatform)) {
      return c.json(
        {
          error: {
            code: compatibility.code || "incompatible_binding",
            message: compatibility.reason || "当前平台或资源类型与 IM 消费者不兼容，无法创建挂载。",
          },
          compatibility,
        },
        422,
      );
    }

    if (inboundScript) {
      const rule = upsertBindingAttachedScript(deps, {
        bindingName: name,
        scopeKey,
        direction: "inbound",
        ...(inboundFilter ? { preferredName: inboundFilter } : {}),
        script: inboundScript,
      });
      inboundFilter = rule.name;
    }
    if (outboundScript) {
      const rule = upsertBindingAttachedScript(deps, {
        bindingName: name,
        scopeKey,
        direction: "outbound",
        ...(outboundFilter ? { preferredName: outboundFilter } : {}),
        script: outboundScript,
      });
      outboundFilter = rule.name;
    }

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
      ...(allowProactiveTool !== undefined ? { allowProactiveTool } : {}),
      ...(syncDesktopOutput !== undefined ? { syncDesktopOutput } : {}),
      ...(inboundFilter ? { inboundFilter } : {}),
      ...(outboundFilter ? { outboundFilter } : {}),
      enabled,
    });

    // Clear any auto-discovered unbound record so the scope transitions seamlessly to bound.
    deps.worldState.deleteDiscoveredScope(scopeKey);

    // Explicitly synchronize opt-in history policy (default OFF).
    deps.messagingHistory.setPolicy(scopeKey, { retain: retainHistory });
    deps.controller?.sync();

    return c.json({ binding: { ...binding, compatibility }, compatibility }, 201);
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

    const rawInboundFilter = (body as { inboundFilter?: unknown }).inboundFilter;
    if (rawInboundFilter !== undefined && rawInboundFilter !== null && typeof rawInboundFilter !== "string") {
      throw badRequest("inboundFilter 必须为字符串或 null。");
    }
    let inboundFilter: string | null | undefined =
      rawInboundFilter === null
        ? null
        : typeof rawInboundFilter === "string"
          ? rawInboundFilter.trim() || null
          : undefined;

    const rawOutboundFilter = (body as { outboundFilter?: unknown }).outboundFilter;
    if (rawOutboundFilter !== undefined && rawOutboundFilter !== null && typeof rawOutboundFilter !== "string") {
      throw badRequest("outboundFilter 必须为字符串或 null。");
    }
    let outboundFilter: string | null | undefined =
      rawOutboundFilter === null
        ? null
        : typeof rawOutboundFilter === "string"
          ? rawOutboundFilter.trim() || null
          : undefined;

    const inboundScript = parseBindingScriptInput(
      (body as { inboundScript?: unknown }).inboundScript,
      "inbound",
      true,
    );
    const outboundScript = parseBindingScriptInput(
      (body as { outboundScript?: unknown }).outboundScript,
      "outbound",
      true,
    );

    if (inboundScript === null && inboundFilter === undefined) {
      inboundFilter = null;
    } else if (inboundScript) {
      const rule = upsertBindingAttachedScript(deps, {
        bindingName: name,
        scopeKey: existing.scopeKey,
        direction: "inbound",
        ...(typeof inboundFilter === "string" && inboundFilter ? { preferredName: inboundFilter } : {}),
        script: inboundScript,
      });
      inboundFilter = rule.name;
    }

    if (outboundScript === null && outboundFilter === undefined) {
      outboundFilter = null;
    } else if (outboundScript) {
      const rule = upsertBindingAttachedScript(deps, {
        bindingName: name,
        scopeKey: existing.scopeKey,
        direction: "outbound",
        ...(typeof outboundFilter === "string" && outboundFilter ? { preferredName: outboundFilter } : {}),
        script: outboundScript,
      });
      outboundFilter = rule.name;
    }

    const observe = optionalBoolean(body, "observe");
    const split = optionalBoolean(body, "split");
    const markdown = optionalBoolean(body, "markdown");
    const retainHistory = optionalBoolean(body, "retainHistory");
    const allowProactiveTool = optionalBoolean(body, "allowProactiveTool");
    const syncDesktopOutput = optionalBoolean(body, "syncDesktopOutput");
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
      ...(allowProactiveTool !== undefined ? { allowProactiveTool } : {}),
      ...(syncDesktopOutput !== undefined ? { syncDesktopOutput } : {}),
      ...(inboundFilter !== undefined ? { inboundFilter } : {}),
      ...(outboundFilter !== undefined ? { outboundFilter } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    });

    if (retainHistory !== undefined && binding) {
      deps.messagingHistory.setPolicy(binding.scopeKey, { retain: retainHistory });
    }
    deps.controller?.sync();

    const compatibility = binding
      ? evaluateCompatibility(deps, {
          platform: binding.platform,
          scopeKey: binding.scopeKey,
          chatKind: binding.chatKind,
          topicLabel: binding.topicLabel,
          on: binding.on,
          observe: binding.observe,
          back: binding.back,
        })
      : undefined;

    return c.json({
      binding: binding && compatibility ? { ...binding, compatibility } : binding,
      ...(compatibility ? { compatibility } : {}),
    });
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
}
