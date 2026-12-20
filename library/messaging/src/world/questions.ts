/**
 * World Generic Interactive Questions (`world_ask_user`) Engine.
 *
 * Responsibilities:
 * - Narrow `QuestionsPort` containing ONLY fields/callbacks required by interactive questions
 * - `extractQuestionCallback` (`wask:<questionId>:<optionId>` parsing for Telegram/Discord/direct)
 * - `matchQuestionOption` (optionId, 1-based index, or label match)
 * - `listQuestionsFromState`, `askUserWithHost`, `answerQuestionWithHost`, `handleQuestionCallbackFrame`
 * - Native button card rendering & post-answer card freeze + original Session continuation
 *
 * ZERO imports from `../world-live-controller.js` or `./approvals.js`.
 */
import { randomUUID } from "node:crypto";
import { userText, type AmspRecord } from "@prismshadow/penguin-core";
import type { MessagingTaskRunnerShape } from "../bridge.js";
import type { MessagingHistory, WorldState } from "../messaging.js";
import type { WorldTransportSupervisor } from "../world-transports/index.js";
import type {
  WorldActivityEntry,
  WorldBindingRecord,
  WorldChatKind,
  WorldDeliveryRecord,
  WorldOutboundButton,
  WorldOutboxReceipt,
  WorldPlatform,
  WorldQuestionOption,
  WorldQuestionRecord,
  WorldQuestionStatus,
} from "../world-vocabulary.js";
import {
  asNonEmptyString,
  isRecord,
  isWorldPlatform,
  parseScopeKey,
  PLATFORM_LABELS,
  prioritizeExactPassThroughBindings,
  WorldControllerError,
  type ActivityRecordInput,
  type DeliverOutboundArgs,
  type NormalizedFrame,
  type WorldIngestRequest,
  type WorldIngestResult,
  type WorldReplyLease,
} from "./runtime-bridge.js";

// ---- Public Types ----

export interface WorldAskUserArgs {
  scopeKey: string;
  sessionId?: string;
  question: string;
  options: WorldQuestionOption[];
  allowedSenderIds?: string[];
  timeoutSec?: number;
}

export interface WorldAskUserResult {
  question: WorldQuestionRecord;
  delivery: {
    delivered: boolean;
    ok: boolean;
    renderMode: "buttons" | "text";
    messageId?: string;
    receipt?: WorldOutboxReceipt;
    reason?: string;
  };
}

export interface WorldAnswerQuestionArgs {
  optionId?: string;
  text?: string;
  answeredBy: string;
  senderId?: string;
  interactionId?: string;
}

export interface WorldAnswerQuestionResult {
  ok: boolean;
  duplicate?: boolean;
  status:
    | "answered"
    | "duplicate"
    | "not_found"
    | "expired"
    | "cancelled"
    | "unauthorized"
    | "invalid_option";
  question?: WorldQuestionRecord;
  continuedSession?: boolean;
  summary: string;
  reason?: string;
}

export interface ParsedQuestionCallback {
  interactionId: string;
  questionId: string;
  optionId: string;
  senderId?: string;
  senderLabel?: string;
  botId: string;
  chatKind?: WorldChatKind;
  chatId?: string;
  threadId?: string;
  scopeKey?: string;
  callbackQueryId?: string;
  messageId?: string;
}

// ---- Narrow Port ----

export interface QuestionsPort {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  runner: MessagingTaskRunnerShape;
  transportSupervisor: WorldTransportSupervisor;
  now: () => number;
  log: (line: string) => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  isTrustedController: (platform: WorldPlatform, botId: string, senderId?: string) => boolean;
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
  createDeliveryRecord: (
    binding: WorldBindingRecord,
    eventId: string,
    req: WorldIngestRequest,
  ) => WorldDeliveryRecord;
  dispatchToSession: (
    binding: WorldBindingRecord,
    frame: NormalizedFrame,
    inputRecords: AmspRecord[],
    lease: WorldReplyLease | null,
    deliveryRecord: WorldDeliveryRecord,
    req: WorldIngestRequest,
  ) => Promise<WorldOutboxReceipt[]>;
  bumpInbound: (nowMs: number) => void;
}

// ---- Pure Parsers & Option Matcher ----

const WASK_CALLBACK_RE = /^wask:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/;

export function extractQuestionCallback(req: WorldIngestRequest): ParsedQuestionCallback | null {
  const { platform, frame } = req;
  const botId =
    req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";

  const directData =
    asNonEmptyString(frame.callbackData) ??
    asNonEmptyString(frame.custom_id) ??
    asNonEmptyString(frame.data);
  if (directData) {
    const m = WASK_CALLBACK_RE.exec(directData.trim());
    if (m) {
      const senderId = asNonEmptyString(frame.senderId);
      const senderLabel = asNonEmptyString(frame.senderLabel ?? frame.answeredBy);
      const chatKind: WorldChatKind | undefined =
        frame.chatKind === "private" || frame.chatKind === "group" ? frame.chatKind : undefined;
      return {
        interactionId:
          asNonEmptyString(req.interactionId) ??
          asNonEmptyString(frame.interactionId) ??
          `ask_cb_${randomUUID().slice(0, 10)}`,
        questionId: m[1]!,
        optionId: m[2]!,
        ...(senderId ? { senderId } : {}),
        ...(senderLabel ? { senderLabel } : {}),
        botId,
        ...(chatKind ? { chatKind } : {}),
        ...(req.scopeKey ? { scopeKey: req.scopeKey } : {}),
      };
    }
  }

  if (platform === "telegram" && isRecord(frame.callback_query)) {
    const cq = frame.callback_query;
    const m = WASK_CALLBACK_RE.exec(asNonEmptyString(cq.data) ?? "");
    if (!m) return null;
    const from = isRecord(cq.from) ? cq.from : {};
    const msg = isRecord(cq.message) ? cq.message : {};
    const chat = isRecord(msg.chat) ? msg.chat : {};
    const senderId = from.id != null ? String(from.id) : undefined;
    const senderLabel = asNonEmptyString(from.first_name) ?? asNonEmptyString(from.username) ?? senderId;
    const chatKind: WorldChatKind = chat.type === "private" ? "private" : "group";
    const chatId = chat.id != null ? String(chat.id) : undefined;
    const threadId = msg.message_thread_id != null ? String(msg.message_thread_id) : undefined;
    const messageId = msg.message_id != null ? String(msg.message_id) : undefined;
    const callbackQueryId = cq.id != null ? String(cq.id) : undefined;
    const scopeKey =
      req.scopeKey ??
      (chatId
        ? threadId
          ? `telegram/${botId}/${chatKind}/${chatId}/topic/${threadId}`
          : `telegram/${botId}/${chatKind}/${chatId}`
        : undefined);
    return {
      interactionId:
        callbackQueryId ?? asNonEmptyString(req.interactionId) ?? `tg_ask_${randomUUID().slice(0, 10)}`,
      questionId: m[1]!,
      optionId: m[2]!,
      ...(senderId ? { senderId } : {}),
      ...(senderLabel ? { senderLabel } : {}),
      botId,
      chatKind,
      ...(chatId ? { chatId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      ...(callbackQueryId ? { callbackQueryId } : {}),
      ...(messageId ? { messageId } : {}),
    };
  }

  if (platform === "discord" && asNonEmptyString(frame.t) === "INTERACTION_CREATE") {
    const d = isRecord(frame.d) ? frame.d : frame;
    const data = isRecord(d.data) ? d.data : {};
    const m = WASK_CALLBACK_RE.exec(asNonEmptyString(data.custom_id) ?? "");
    if (!m) return null;
    const actor =
      isRecord(d.member) && isRecord(d.member.user)
        ? d.member.user
        : isRecord(d.user)
          ? d.user
          : {};
    const senderId = actor.id != null ? String(actor.id) : undefined;
    const senderLabel = asNonEmptyString(actor.global_name ?? actor.username) ?? senderId;
    const chatKind: WorldChatKind = d.guild_id != null ? "group" : "private";
    const chatId = d.channel_id != null ? String(d.channel_id) : undefined;
    const threadId = d.thread_id != null ? String(d.thread_id) : undefined;
    const msg = isRecord(d.message) ? d.message : null;
    const messageId = msg?.id != null ? String(msg.id) : undefined;
    const scopeKey =
      req.scopeKey ??
      (chatId
        ? threadId
          ? `discord/${botId}/${chatKind}/${chatId}/thread/${threadId}`
          : `discord/${botId}/${chatKind}/${chatId}`
        : undefined);
    return {
      interactionId:
        asNonEmptyString(d.id) ?? asNonEmptyString(req.interactionId) ?? `dc_ask_${randomUUID().slice(0, 10)}`,
      questionId: m[1]!,
      optionId: m[2]!,
      ...(senderId ? { senderId } : {}),
      ...(senderLabel ? { senderLabel } : {}),
      botId,
      chatKind,
      ...(chatId ? { chatId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      ...(messageId ? { messageId } : {}),
    };
  }

  return null;
}

export function matchQuestionOption(
  options: readonly WorldQuestionOption[],
  input: { optionId?: string; text?: string },
): WorldQuestionOption | null {
  const optId = input.optionId?.trim();
  if (optId) {
    const exact =
      options.find((o) => o.id === optId) ??
      options.find((o) => o.id.toLowerCase() === optId.toLowerCase());
    if (exact) return exact;
  }
  const rawText = input.text?.trim();
  if (!rawText) return null;
  const numMatch = /^(\d{1,2})(?:[.)、．])?$/.exec(rawText);
  if (numMatch) {
    const idx = Number(numMatch[1]) - 1;
    if (idx >= 0 && idx < options.length) return options[idx]!;
  }
  const lower = rawText.toLowerCase();
  return (
    options.find((o) => o.id.toLowerCase() === lower) ??
    options.find((o) => o.label.trim().toLowerCase() === lower) ??
    null
  );
}

// ---- Question Lifecycle & Handlers ----

export function listQuestionsFromState(
  worldState: WorldState,
  filter?: { scopeKey?: string; status?: WorldQuestionStatus },
): WorldQuestionRecord[] {
  return worldState.listQuestions(filter);
}

export async function askUserWithHost(
  port: Pick<QuestionsPort, "worldState" | "messagingHistory" | "now" | "deliverOutbound">,
  args: WorldAskUserArgs,
): Promise<WorldAskUserResult> {
  const scopeKey = args.scopeKey.trim();
  if (!scopeKey) {
    throw new WorldControllerError(400, "invalid_scope_key", "scopeKey 不能为空。");
  }
  const firstSeg = scopeKey.split("/")[0];
  if (!isWorldPlatform(firstSeg)) {
    throw new WorldControllerError(400, "invalid_scope_key", `无效的平台 scopeKey：${scopeKey}`);
  }
  const question = args.question.trim();
  if (!question) {
    throw new WorldControllerError(400, "invalid_question", "提问内容（question）不能为空。");
  }
  if (!Array.isArray(args.options) || args.options.length < 2 || args.options.length > 4) {
    throw new WorldControllerError(400, "invalid_question_options", "交互式提问必须提供 2 至 4 个选项。");
  }

  const usedIds = new Set<string>();
  const normalizedOptions: WorldQuestionOption[] = args.options.map((raw, idx) => {
    const label = typeof raw?.label === "string" ? raw.label.trim() : "";
    if (!label) {
      throw new WorldControllerError(
        400,
        "invalid_question_options",
        `第 ${idx + 1} 个选项缺少有效文本（label）。`,
      );
    }
    let id =
      typeof raw?.id === "string" && /^[A-Za-z0-9_-]{1,16}$/.test(raw.id.trim())
        ? raw.id.trim()
        : `opt${idx + 1}`;
    if (usedIds.has(id)) id = `opt${idx + 1}`;
    usedIds.add(id);
    const description =
      typeof raw?.description === "string" && raw.description.trim()
        ? raw.description.trim()
        : undefined;
    return { id, label, ...(description ? { description } : {}) };
  });

  const timeoutSec = Math.max(
    30,
    Math.min(
      3600,
      Math.floor(
        typeof args.timeoutSec === "number" && Number.isFinite(args.timeoutSec)
          ? args.timeoutSec
          : 600,
      ),
    ),
  );
  const nowMs = port.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + timeoutSec * 1000).toISOString();
  const id = `q_${randomUUID().slice(0, 8)}`;

  const parsed = parseScopeKey(scopeKey, firstSeg);
  const existingBinding = prioritizeExactPassThroughBindings(
    port.worldState,
    port.worldState.listBindings().filter((b) => b.enabled && b.scopeKey === scopeKey),
  )[0];
  const discovered = port.worldState.listDiscoveredScopes().find((d) => d.scopeKey === scopeKey);
  const sessionId = args.sessionId?.trim() || existingBinding?.sessionId;
  const allowedSenderIds = Array.isArray(args.allowedSenderIds)
    ? [...new Set(args.allowedSenderIds.map((s) => String(s ?? "").trim()).filter(Boolean))]
    : undefined;

  const renderMode: "buttons" | "text" =
    parsed.platform === "telegram" || parsed.platform === "discord" ? "buttons" : "text";

  const sendBinding: WorldBindingRecord = existingBinding ?? {
    name: `question:${parsed.platform}:${parsed.botId}`,
    scopeKey,
    sessionId: sessionId ?? "world_question",
    botId: parsed.botId,
    platform: parsed.platform,
    chatKind: discovered?.chatKind ?? parsed.chatKind,
    chatLabel:
      discovered?.chatLabel ??
      (parsed.platform === "github"
        ? parsed.chatId
        : parsed.chatKind === "private"
          ? `${PLATFORM_LABELS[parsed.platform]} 私聊`
          : `${PLATFORM_LABELS[parsed.platform]} 群聊 ${parsed.chatId}`),
    ...(discovered?.topicLabel
      ? { topicLabel: discovered.topicLabel }
      : parsed.threadId
        ? { topicLabel: parsed.threadId }
        : {}),
    on: "off",
    observe: false,
    back: "send",
    emit: "final",
    split: false,
    markdown: true,
    retainHistory: port.messagingHistory.getPolicy(scopeKey).retain,
    allowProactiveTool: true,
    syncDesktopOutput: false,
    enabled: true,
    createdAt,
    updatedAt: createdAt,
  };

  let buttons: WorldOutboundButton[][] | undefined;
  let promptText: string;
  if (renderMode === "buttons") {
    const flatButtons: WorldOutboundButton[] = normalizedOptions.map((opt) => ({
      label: opt.label,
      callbackData: `wask:${id}:${opt.id}`,
      style: "primary",
    }));
    buttons = [];
    for (let i = 0; i < flatButtons.length; i += 2) {
      buttons.push(flatButtons.slice(i, i + 2));
    }
    const descLines = normalizedOptions
      .filter((o) => o.description)
      .map((o) => `• ${o.label}：${o.description}`);
    promptText = [`❓ ${question}`, ...descLines].join("\n");
  } else {
    const optionLines = normalizedOptions.map(
      (o, idx) => `${idx + 1}. ${o.label}${o.description ? ` — ${o.description}` : ""}`,
    );
    promptText = [`❓ ${question}`, ...optionLines, "请直接回复编号或选项名称作答"].join("\n");
  }

  const receipt = await port.deliverOutbound({
    binding: sendBinding,
    chatId: parsed.chatId,
    ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
    text: promptText,
    markdown: true,
    lease: null,
    ...(buttons ? { buttons } : {}),
    activitySummary: `已向 ${PLATFORM_LABELS[parsed.platform]}「${sendBinding.chatLabel}」发起交互式提问（${id}）`,
  });

  const messageId = receipt.remoteMessageId ?? receipt.id;
  const saved = port.worldState.upsertQuestion({
    id,
    scopeKey,
    ...(sessionId ? { sessionId } : {}),
    question,
    options: normalizedOptions,
    ...(allowedSenderIds && allowedSenderIds.length > 0 ? { allowedSenderIds } : {}),
    status: "pending",
    messageId,
    renderMode,
    expiresAt,
    createdAt,
    updatedAt: createdAt,
  });

  return {
    question: saved,
    delivery: {
      delivered: receipt.transportDelivered !== false,
      ok: receipt.transportDelivered !== false,
      renderMode,
      ...(messageId ? { messageId } : {}),
      receipt,
      ...(receipt.transportError ? { reason: receipt.transportError } : {}),
    },
  };
}

export async function answerQuestionWithHost(
  port: QuestionsPort,
  questionId: string,
  args: WorldAnswerQuestionArgs,
): Promise<WorldAnswerQuestionResult> {
  const q = port.worldState.findQuestion(questionId.trim());
  if (!q) {
    const reason = `未找到编号为「${questionId}」的交互式提问。`;
    return { ok: false, status: "not_found", summary: reason, reason };
  }

  if (q.status === "answered") {
    return {
      ok: true,
      duplicate: true,
      status: "duplicate",
      question: q,
      summary: `该提问已由 ${q.answeredBy ?? "用户"} 作答（选择：${q.answerText ?? q.selectedOptionId ?? ""}），本次重复操作已幂等忽略。`,
    };
  }

  if (q.status === "expired" || q.status === "cancelled") {
    const reason = q.status === "expired" ? "该提问已过期，无法继续作答。" : "该提问已取消。";
    return { ok: false, status: q.status, question: q, summary: reason, reason };
  }

  const nowMs = port.now();
  const expiresMs = Date.parse(q.expiresAt);
  if (Number.isFinite(expiresMs) && nowMs > expiresMs) {
    const expired = port.worldState.upsertQuestion({
      ...q,
      status: "expired",
      updatedAt: new Date(nowMs).toISOString(),
    });
    const reason = "该提问已超过有效作答时间，已自动标记为过期。";
    return { ok: false, status: "expired", question: expired, summary: reason, reason };
  }

  const isLocalDesktop = args.answeredBy === "local_desktop";
  const firstSeg = q.scopeKey.split("/")[0];
  const parsedScope = isWorldPlatform(firstSeg) ? parseScopeKey(q.scopeKey, firstSeg) : null;
  if (!isLocalDesktop && q.allowedSenderIds && q.allowedSenderIds.length > 0) {
    const callerId = args.senderId?.trim() || args.answeredBy.trim();
    const isTrusted =
      parsedScope && callerId
        ? port.isTrustedController(parsedScope.platform, parsedScope.botId, callerId)
        : false;
    const isAllowedSender = callerId !== "" && q.allowedSenderIds.includes(callerId);
    if (!isTrusted && !isAllowedSender) {
      const reason = "权限不足：您不在该提问的允许作答名单中，仅指定用户或获授权的可信主人可以作答。";
      port.recordActivity({
        kind: "action",
        status: "warning",
        ...(parsedScope ? { platform: parsedScope.platform } : {}),
        scopeKey: q.scopeKey,
        ...(q.sessionId ? { sessionId: q.sessionId } : {}),
        summary: `已拦截未授权的交互式提问作答（${args.answeredBy}）`,
        detail: reason,
      });
      return { ok: false, status: "unauthorized", question: q, summary: reason, reason };
    }
  }

  const matched = matchQuestionOption(q.options, {
    ...(args.optionId !== undefined ? { optionId: args.optionId } : {}),
    ...(args.text !== undefined ? { text: args.text } : {}),
  });
  if (!matched) {
    const hint = q.options.map((o, i) => `${i + 1}. ${o.label}`).join(" / ");
    const reason = `无效选项，请选择有效编号或选项名称：${hint}`;
    return { ok: false, status: "invalid_option", question: q, summary: reason, reason };
  }

  const updated = port.worldState.upsertQuestion({
    ...q,
    status: "answered",
    selectedOptionId: matched.id,
    answerText: matched.label,
    answeredBy: args.answeredBy,
    updatedAt: new Date(nowMs).toISOString(),
  });

  if (
    updated.renderMode === "buttons" &&
    updated.messageId &&
    parsedScope &&
    (parsedScope.platform === "telegram" || parsedScope.platform === "discord") &&
    port.transportSupervisor.getTransport(parsedScope.platform, parsedScope.botId)
  ) {
    const editAction =
      parsedScope.platform === "telegram" ? "telegram.message.edit" : "discord.message.edit";
    try {
      await port.transportSupervisor.callAction(parsedScope.platform, parsedScope.botId, {
        scopeKey: updated.scopeKey,
        chatId: parsedScope.chatId,
        chatKind: parsedScope.chatKind,
        ...(parsedScope.threadId ? { threadId: parsedScope.threadId } : {}),
        action: editAction,
        args: {
          messageId: updated.messageId,
          text: `✅ 已选择：${matched.label}（由 ${args.answeredBy} 确认）\n原问题：${updated.question}`,
          clearButtons: true,
        },
        eventId: updated.messageId,
      });
    } catch (err) {
      port.log(
        `[world] failed to freeze question card (${updated.id}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  port.recordActivity({
    kind: "action",
    status: "ok",
    ...(parsedScope ? { platform: parsedScope.platform } : {}),
    scopeKey: updated.scopeKey,
    ...(updated.sessionId ? { sessionId: updated.sessionId } : {}),
    summary: `交互式提问 ${updated.id} 已作答：「${matched.label}」（${args.answeredBy}）`,
  });

  let continuedSession = false;
  if (updated.sessionId) {
    const answerRecords: AmspRecord[] = [
      userText(
        [
          `[交互式提问已作答 · ${updated.id}]`,
          `问题：${updated.question}`,
          `已选选项：${matched.label}（optionId=${matched.id}）`,
          `作答人：${args.answeredBy}`,
        ].join("\n"),
      ),
    ];
    const matchedBinding = port.worldState
      .listBindings()
      .find((b) => b.enabled && b.scopeKey === updated.scopeKey && b.sessionId === updated.sessionId);
    if (matchedBinding && parsedScope) {
      const eventId = args.interactionId ?? `qans_${updated.id}_${nowMs}`;
      const syntheticFrame: NormalizedFrame = {
        platform: matchedBinding.platform,
        botId: matchedBinding.botId,
        chatKind: matchedBinding.chatKind,
        chatId: parsedScope.chatId,
        ...(parsedScope.threadId ? { threadId: parsedScope.threadId } : {}),
        chatLabel: matchedBinding.chatLabel,
        ...(matchedBinding.topicLabel ? { topicLabel: matchedBinding.topicLabel } : {}),
        eventId,
        senderId: args.senderId?.trim() || args.answeredBy,
        senderLabel: args.answeredBy,
        mentioned: true,
        text: matched.label,
        attachments: [],
        historyAttachments: [],
        timestampMs: nowMs,
        rawFrame: { questionId: updated.id, optionId: matched.id },
      };
      const syntheticReq: WorldIngestRequest = {
        platform: matchedBinding.platform,
        botId: matchedBinding.botId,
        scopeKey: matchedBinding.scopeKey,
        frame: syntheticFrame.rawFrame,
        waitForReplyMs: 0,
      };
      const deliveryRec = port.createDeliveryRecord(matchedBinding, eventId, syntheticReq);
      continuedSession = true;
      void port
        .dispatchToSession(matchedBinding, syntheticFrame, answerRecords, null, deliveryRec, syntheticReq)
        .catch((err: unknown) => {
          port.log(
            `[world] question continuation dispatch failed (${updated.id}): ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    } else {
      try {
        await port.runner.startTask(updated.sessionId, answerRecords, { queueIfBusy: true });
        continuedSession = true;
      } catch (err) {
        port.log(
          `[world] question continuation startTask failed (${updated.id}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  return {
    ok: true,
    status: "answered",
    question: updated,
    continuedSession,
    summary: `已确认选择「${matched.label}」（${updated.id}）。`,
  };
}

export async function handleQuestionCallbackFrame(
  port: QuestionsPort,
  req: WorldIngestRequest,
  questionCb: ParsedQuestionCallback,
  nowMs: number,
): Promise<WorldIngestResult> {
  const existingQ = port.worldState.findQuestion(questionCb.questionId);
  const resolvedScope =
    questionCb.scopeKey ?? existingQ?.scopeKey ?? `${req.platform}/${questionCb.botId}`;
  const answerRes = await answerQuestionWithHost(port, questionCb.questionId, {
    optionId: questionCb.optionId,
    answeredBy: questionCb.senderLabel || questionCb.senderId || `${req.platform}_user`,
    ...(questionCb.senderId ? { senderId: questionCb.senderId } : {}),
    interactionId: questionCb.interactionId,
  });

  if (
    req.platform === "telegram" &&
    questionCb.callbackQueryId &&
    port.transportSupervisor.getTransport("telegram", questionCb.botId)
  ) {
    void port.transportSupervisor
      .callAction("telegram", questionCb.botId, {
        scopeKey: resolvedScope,
        chatId: questionCb.chatId ?? "0",
        chatKind: questionCb.chatKind ?? "group",
        ...(questionCb.threadId ? { threadId: questionCb.threadId } : {}),
        action: "telegram.callback.answer",
        args: {
          callbackQueryId: questionCb.callbackQueryId,
          text: answerRes.ok
            ? answerRes.duplicate
              ? "该提问已完成选择"
              : `✅ 已选择：${answerRes.question?.answerText ?? questionCb.optionId}`
            : (answerRes.reason ?? answerRes.summary),
          showAlert: !answerRes.ok,
        },
      })
      .catch(() => {});
  }

  if (answerRes.status === "unauthorized") {
    return {
      outcome: "denied",
      reason: answerRes.reason ?? "question_unauthorized",
      scopeKey: resolvedScope,
      eventId: questionCb.interactionId,
    };
  }
  if (answerRes.status === "duplicate") {
    return {
      outcome: "duplicate",
      duplicate: true,
      reason: answerRes.summary,
      scopeKey: resolvedScope,
      eventId: questionCb.interactionId,
      ...(answerRes.question?.sessionId ? { sessionId: answerRes.question.sessionId } : {}),
    };
  }
  if (!answerRes.ok) {
    return {
      outcome: "conflict",
      conflictCode: answerRes.status === "not_found" ? "not_found" : "already_resolved",
      reason: answerRes.reason ?? answerRes.summary,
      scopeKey: resolvedScope,
      eventId: questionCb.interactionId,
    };
  }
  port.bumpInbound(nowMs);
  return {
    outcome: "observed",
    reason: "question_answered",
    scopeKey: resolvedScope,
    eventId: questionCb.interactionId,
    ...(answerRes.question?.sessionId ? { sessionId: answerRes.question.sessionId } : {}),
  };
}
