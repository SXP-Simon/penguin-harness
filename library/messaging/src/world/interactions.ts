/**
 * World Trusted Identity, Approvals, Native Approval Cards & Interactive Questions (`world_ask_user`).
 *
 * Responsibilities:
 * - 3-tier trusted identity resolution (`local_desktop` / `trusted_controller` / `untrusted_member`)
 * - Account controller grant/revoke, security/progress/granularity settings, recentSpeakers sanitization
 * - Approval creation (`cross_group_share`, `group_reopen`, `file_send`, `github_pr_merge`, natural intent)
 * - Guarded resolution (`resolveApprovalWithGuard`) & real side-effect executors (`executeApproval`)
 * - Native IM approval card delivery & post-resolution card freeze (Telegram/Discord)
 * - Generic interactive questions (`askUser`, `listQuestions`, `answerQuestion`, `wask:` callback & text matching)
 *
 * ZERO imports from `../world-live-controller.js`.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { userText, type AmspRecord } from "@prismshadow/penguin-core";
import type { MessagingTaskRunnerShape } from "../bridge.js";
import type { MessagingHistory, WorldState } from "../messaging.js";
import type { ResolveApprovalGuardedResult } from "../repos/world-state.js";
import type {
  WorldTransportOutboundRequest,
  WorldTransportSupervisor,
} from "../world-transports/index.js";
import {
  buildGitHubScopeKey,
  normalizeWorldControllers,
  normalizeWorldMemberToolPolicy,
  normalizeWorldSessionGranularity,
  normalizeWorldTurnProgressMode,
  parseGitHubScopePath,
  type WorldAccountRecord,
  type WorldActivityEntry,
  type WorldApprovalDeliveryResult,
  type WorldApprovalEffect,
  type WorldApprovalRecord,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldDeliveryRecord,
  type WorldMemberToolPolicy,
  type WorldOutboundButton,
  type WorldOutboxReceipt,
  type WorldPlatform,
  type WorldQuestionOption,
  type WorldQuestionRecord,
  type WorldQuestionStatus,
  type WorldRecentSpeakerRecord,
  type WorldSessionGranularity,
  type WorldSessionTriggerOrigin,
  type WorldTrustedControllerRecord,
  type WorldTurnProgressMode,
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
  type NormalizedFrame,
  type WorldIngestRequest,
  type WorldIngestResult,
  type WorldReplyLease,
} from "./runtime-bridge.js";

// ---- Public Types ----

export interface WorldRequestCrossGroupShareOptions {
  targetScopeKey?: string;
  requestedBy?: string;
}

export interface WorldRequestCrossGroupShareResult {
  approval: WorldApprovalRecord;
}

export interface WorldRequestGroupReopenOptions {
  reason?: string;
  requestedBy?: string;
}

export interface WorldRequestFileSendOptions {
  summary?: string;
  reason?: string;
  requestedBy?: string;
  filePath?: string;
  fileName?: string;
  mimeType?: string;
  fileKind?: "image" | "file" | "voice";
}

export interface WorldRequestGitHubPrMergeOptions {
  mergeMethod?: "merge" | "squash" | "rebase";
  commitTitle?: string;
  commitMessage?: string;
  sha?: string;
  reason?: string;
  requestedBy?: string;
}

export interface WorldApprovalRequestResult {
  approval: WorldApprovalRecord;
}

export interface WorldNativeApprovalCardResult {
  ok: boolean;
  dispatched: boolean;
  scopeKey?: string;
  platform?: WorldPlatform;
  messageId?: string;
  receipt?: WorldOutboxReceipt;
  reason: string;
}

export type WorldResolveGuardedOutcome =
  | { status: "not_found" }
  | {
      status: "duplicate";
      approval: WorldApprovalRecord;
      effect?: WorldApprovalEffect;
    }
  | {
      status: "stale_view";
      approval: WorldApprovalRecord;
      currentViewVersion: number;
      reason: string;
    }
  | {
      status: "already_resolved";
      approval: WorldApprovalRecord;
      reason: string;
    }
  | {
      status: "accepted";
      approval: WorldApprovalRecord;
      effect: WorldApprovalEffect;
    };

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
  status: "answered" | "duplicate" | "not_found" | "expired" | "cancelled" | "unauthorized" | "invalid_option";
  question?: WorldQuestionRecord;
  continuedSession?: boolean;
  summary: string;
  reason?: string;
}

export interface TrackedApprovalCard {
  platform: "telegram" | "discord";
  botId: string;
  scopeKey: string;
  chatKind: WorldChatKind;
  chatId: string;
  threadId?: string;
  messageId: string;
}

export interface ParsedApprovalInteraction {
  interactionId: string;
  approvalId: string;
  decision: "approved" | "rejected";
  viewVersion?: number;
  resolvedBy: string;
  note?: string;
  scopeKey?: string;
  senderId?: string;
  botId?: string;
  chatKind?: WorldChatKind;
  chatId?: string;
  threadId?: string;
  cardMessageId?: string;
  callbackQueryId?: string;
  isNativeButton?: boolean;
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

// ---- Host Interface ----

export interface InteractionsHost {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  runner: MessagingTaskRunnerShape;
  transportSupervisor: WorldTransportSupervisor;
  activeTriggerBySession: Map<string, WorldSessionTriggerOrigin>;
  approvalCardMessages: Map<string, TrackedApprovalCard[]>;
  now: () => number;
  log: (line: string) => void;
  sync: () => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  createRotatedSession: (
    anchor: WorldBindingRecord,
    title: string,
    previousSessionId?: string,
  ) => Promise<{ sessionId: string }>;
  deliverOutbound: (args: {
    binding: WorldBindingRecord;
    chatId: string;
    threadId?: string;
    replyToMessageId?: string;
    text: string;
    markdown: boolean;
    lease: WorldReplyLease | null;
    throwOnAmbiguousError?: boolean;
    activitySummary?: string;
    attachments?: WorldTransportOutboundRequest["attachments"];
    buttons?: WorldOutboundButton[][];
    metadata?: Record<string, unknown>;
  }) => Promise<WorldOutboxReceipt>;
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

// ---- Pure Parsers & Intent Detection ----

function parseDecisionValue(raw: unknown): "approved" | "rejected" | null {
  if (raw === "approve" || raw === "approved" || raw === "confirm") return "approved";
  if (raw === "reject" || raw === "rejected" || raw === "deny") return "rejected";
  return null;
}

export function extractApprovalInteraction(req: WorldIngestRequest): ParsedApprovalInteraction | null {
  const { frame, platform } = req;

  if (frame.type === "interaction.created") {
    const approvalId = asNonEmptyString(frame.approvalId);
    const decision = parseDecisionValue(frame.decision ?? frame.action);
    if (!approvalId || !decision) return null;
    const interactionId =
      asNonEmptyString(frame.interactionId) ??
      asNonEmptyString(req.interactionId) ??
      `int_${randomUUID().slice(0, 12)}`;
    const vvRaw = frame.viewVersion;
    const viewVersion =
      typeof vvRaw === "number" && Number.isFinite(vvRaw) ? Math.floor(vvRaw) : undefined;
    const senderId = asNonEmptyString(frame.senderId) ?? asNonEmptyString(frame.operatorId);
    const resolvedBy =
      asNonEmptyString(frame.senderLabel) ??
      asNonEmptyString(frame.sender) ??
      senderId ??
      "platform_user";
    const note = asNonEmptyString(frame.note);
    return {
      interactionId,
      approvalId,
      decision,
      ...(viewVersion !== undefined ? { viewVersion } : {}),
      resolvedBy,
      ...(note ? { note } : {}),
      ...(req.scopeKey ? { scopeKey: req.scopeKey } : {}),
      ...(senderId ? { senderId } : {}),
      ...(req.botId ? { botId: req.botId } : {}),
    };
  }

  if (platform === "telegram" && isRecord(frame.callback_query)) {
    const cq = frame.callback_query;
    const dataStr = asNonEmptyString(cq.data) ?? "";
    const cbMatch = /^(?:world_appr:)?(approve|reject|confirm):([A-Za-z0-9_-]+)(?::v(\d+))?$/i.exec(
      dataStr,
    );
    if (!cbMatch) return null;
    const decision = parseDecisionValue(cbMatch[1]!.toLowerCase());
    const approvalId = cbMatch[2]!;
    const viewVersion = cbMatch[3] ? Number(cbMatch[3]) : undefined;
    if (!approvalId || !decision) return null;

    const from = isRecord(cq.from) ? cq.from : {};
    const senderId = from.id !== undefined && from.id !== null ? String(from.id) : undefined;
    const resolvedBy =
      asNonEmptyString(from.first_name) ??
      asNonEmptyString(from.username) ??
      senderId ??
      "telegram_user";
    const msg = isRecord(cq.message) ? cq.message : {};
    const chat = isRecord(msg.chat) ? msg.chat : {};
    const chatKind: WorldChatKind = chat.type === "private" ? "private" : "group";
    const chatId = chat.id !== undefined && chat.id !== null ? String(chat.id) : undefined;
    const threadRaw = msg.message_thread_id;
    const threadId = threadRaw !== undefined && threadRaw !== null ? String(threadRaw) : undefined;
    const cardMessageId =
      msg.message_id !== undefined && msg.message_id !== null ? String(msg.message_id) : undefined;
    const callbackQueryId = cq.id !== undefined && cq.id !== null ? String(cq.id) : undefined;
    const interactionId =
      callbackQueryId ??
      asNonEmptyString(req.interactionId) ??
      `tg_cb_${randomUUID().slice(0, 10)}`;
    const botId =
      req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
    const scopeKey =
      req.scopeKey ??
      (chatId
        ? threadId
          ? `telegram/${botId}/${chatKind}/${chatId}/topic/${threadId}`
          : `telegram/${botId}/${chatKind}/${chatId}`
        : undefined);

    return {
      interactionId,
      approvalId,
      decision,
      ...(viewVersion !== undefined ? { viewVersion } : {}),
      resolvedBy,
      ...(scopeKey ? { scopeKey } : {}),
      ...(senderId ? { senderId } : {}),
      botId,
      chatKind,
      ...(chatId ? { chatId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(cardMessageId ? { cardMessageId } : {}),
      ...(callbackQueryId ? { callbackQueryId } : {}),
      isNativeButton: true,
    };
  }

  if (platform === "discord" && asNonEmptyString(frame.t) === "INTERACTION_CREATE") {
    const d = isRecord(frame.d) ? frame.d : frame;
    const data = isRecord(d.data) ? d.data : {};
    const customId = asNonEmptyString(data.custom_id) ?? "";
    let approvalId = asNonEmptyString(data.approvalId);
    let decision = parseDecisionValue(data.decision);
    let viewVersion =
      typeof data.viewVersion === "number" && Number.isFinite(data.viewVersion)
        ? Math.floor(data.viewVersion)
        : undefined;

    const cidMatch = /^(?:world_appr:)?(approve|reject|confirm):([A-Za-z0-9_-]+)(?::v(\d+))?$/i.exec(
      customId,
    );
    if (cidMatch) {
      decision = decision ?? parseDecisionValue(cidMatch[1]!.toLowerCase());
      approvalId = approvalId ?? cidMatch[2]!;
      if (viewVersion === undefined && cidMatch[3]) {
        viewVersion = Number(cidMatch[3]);
      }
    }
    if (!approvalId || !decision) return null;
    const actor =
      isRecord(d.member) && isRecord(d.member.user)
        ? d.member.user
        : isRecord(d.user)
          ? d.user
          : {};
    const senderId = actor.id !== undefined && actor.id !== null ? String(actor.id) : undefined;
    const resolvedBy = asNonEmptyString(actor.username) ?? senderId ?? "discord_user";
    const interactionId =
      asNonEmptyString(d.id) ??
      asNonEmptyString(req.interactionId) ??
      `dc_int_${randomUUID().slice(0, 10)}`;
    const isGroup = d.guild_id !== undefined && d.guild_id !== null;
    const chatKind: WorldChatKind = isGroup ? "group" : "private";
    const chatId =
      d.channel_id !== undefined && d.channel_id !== null ? String(d.channel_id) : undefined;
    const threadId =
      d.thread_id !== undefined && d.thread_id !== null ? String(d.thread_id) : undefined;
    const msg = isRecord(d.message) ? d.message : null;
    const cardMessageId =
      msg && msg.id !== undefined && msg.id !== null ? String(msg.id) : undefined;
    const botId =
      req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
    const scopeKey =
      req.scopeKey ??
      (chatId
        ? threadId
          ? `discord/${botId}/${chatKind}/${chatId}/thread/${threadId}`
          : `discord/${botId}/${chatKind}/${chatId}`
        : undefined);
    return {
      interactionId,
      approvalId,
      decision,
      ...(viewVersion !== undefined ? { viewVersion } : {}),
      resolvedBy,
      ...(scopeKey ? { scopeKey } : {}),
      ...(senderId ? { senderId } : {}),
      botId,
      chatKind,
      ...(chatId ? { chatId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(cardMessageId ? { cardMessageId } : {}),
      isNativeButton: /^world_appr:/i.test(customId),
    };
  }

  if (platform === "feishu") {
    const header = isRecord(frame.header) ? frame.header : {};
    const event = isRecord(frame.event) ? frame.event : frame;
    const actionObj = isRecord(event.action) ? event.action : null;
    const value = actionObj && isRecord(actionObj.value) ? actionObj.value : null;
    if (value && (header.event_type === "card.action.trigger" || value.approvalId)) {
      const approvalId = asNonEmptyString(value.approvalId);
      const decision = parseDecisionValue(value.decision ?? value.action);
      if (!approvalId || !decision) return null;
      const vvRaw = value.viewVersion;
      const viewVersion =
        typeof vvRaw === "number" && Number.isFinite(vvRaw) ? Math.floor(vvRaw) : undefined;
      const operator = isRecord(event.operator) ? event.operator : {};
      const resolvedBy =
        asNonEmptyString(operator.open_id) ?? asNonEmptyString(operator.user_id) ?? "feishu_user";
      const interactionId =
        asNonEmptyString(header.event_id) ??
        asNonEmptyString(event.token) ??
        asNonEmptyString(req.interactionId) ??
        `fs_int_${randomUUID().slice(0, 10)}`;
      return {
        interactionId,
        approvalId,
        decision,
        ...(viewVersion !== undefined ? { viewVersion } : {}),
        resolvedBy,
        ...(req.scopeKey ? { scopeKey: req.scopeKey } : {}),
      };
    }
  }

  return null;
}

export function extractQuestionCallback(req: WorldIngestRequest): ParsedQuestionCallback | null {
  const { platform, frame } = req;

  const directData =
    asNonEmptyString(frame.callbackData) ??
    asNonEmptyString(frame.custom_id) ??
    asNonEmptyString(frame.data);
  if (directData) {
    const m = /^wask:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/.exec(directData.trim());
    if (m) {
      const botId =
        req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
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
    const dataStr = asNonEmptyString(cq.data) ?? "";
    const m = /^wask:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/.exec(dataStr);
    if (!m) return null;
    const from = isRecord(cq.from) ? cq.from : {};
    const senderId = from.id !== undefined && from.id !== null ? String(from.id) : undefined;
    const senderLabel =
      asNonEmptyString(from.first_name) ?? asNonEmptyString(from.username) ?? senderId;
    const msg = isRecord(cq.message) ? cq.message : {};
    const chat = isRecord(msg.chat) ? msg.chat : {};
    const chatKind: WorldChatKind = chat.type === "private" ? "private" : "group";
    const chatId = chat.id !== undefined && chat.id !== null ? String(chat.id) : undefined;
    const threadRaw = msg.message_thread_id;
    const threadId = threadRaw !== undefined && threadRaw !== null ? String(threadRaw) : undefined;
    const messageId =
      msg.message_id !== undefined && msg.message_id !== null ? String(msg.message_id) : undefined;
    const callbackQueryId = cq.id !== undefined && cq.id !== null ? String(cq.id) : undefined;
    const botId =
      req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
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
    const customId = asNonEmptyString(data.custom_id) ?? "";
    const m = /^wask:([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)$/.exec(customId);
    if (!m) return null;
    const actor =
      isRecord(d.member) && isRecord(d.member.user)
        ? d.member.user
        : isRecord(d.user)
          ? d.user
          : {};
    const senderId = actor.id !== undefined && actor.id !== null ? String(actor.id) : undefined;
    const senderLabel = asNonEmptyString(actor.global_name ?? actor.username) ?? senderId;
    const isGroup = d.guild_id !== undefined && d.guild_id !== null;
    const chatKind: WorldChatKind = isGroup ? "group" : "private";
    const chatId =
      d.channel_id !== undefined && d.channel_id !== null ? String(d.channel_id) : undefined;
    const threadId =
      d.thread_id !== undefined && d.thread_id !== null ? String(d.thread_id) : undefined;
    const msg = isRecord(d.message) ? d.message : null;
    const messageId = msg && msg.id !== undefined && msg.id !== null ? String(msg.id) : undefined;
    const botId =
      req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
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
    if (idx >= 0 && idx < options.length) {
      return options[idx]!;
    }
  }
  const lower = rawText.toLowerCase();
  return (
    options.find((o) => o.id.toLowerCase() === lower) ??
    options.find((o) => o.label.trim().toLowerCase() === lower) ??
    null
  );
}

export function detectApprovalIntent(
  text: string,
  chatKind: WorldChatKind,
  isNewCommand: boolean,
  authorizedReopen: boolean,
): "group_reopen" | "cross_group_share" | "file_send" | null {
  if (isNewCommand && chatKind === "group" && !authorizedReopen) {
    return "group_reopen";
  }
  if (/申请共享|跨群共享|请让.*共享会话|一起共享会话|同步到.*群/.test(text)) {
    return "cross_group_share";
  }
  if (/申请发送文件|发送文件到|请把.*发到本群|把.*文件.*发到|发送附件/.test(text)) {
    return "file_send";
  }
  if (
    chatKind === "group" &&
    /请求重开授权|申请重开|重开会话|我们重新开个对话|重新开个对话|重新开一个会话|开启新会话/.test(
      text,
    )
  ) {
    return "group_reopen";
  }
  return null;
}

// ---- 3-Tier Trusted Identity & Account Security Settings ----

export function listBotControllersFromState(
  worldState: WorldState,
  platform: WorldPlatform,
  botId: string,
): WorldTrustedControllerRecord[] {
  const accounts = worldState
    .listAccounts()
    .filter((a) => a.platform === platform && a.botId === botId);
  const seen = new Set<string>();
  const out: WorldTrustedControllerRecord[] = [];
  for (const acc of accounts) {
    for (const rec of normalizeWorldControllers(acc.config.controllers)) {
      if (seen.has(rec.senderId)) continue;
      seen.add(rec.senderId);
      out.push(rec);
    }
  }
  return out;
}

export function isTrustedControllerInState(
  worldState: WorldState,
  platform: WorldPlatform,
  botId: string,
  senderId?: string,
): boolean {
  const id = senderId?.trim();
  if (!id) return false;
  return listBotControllersFromState(worldState, platform, botId).some((c) => c.senderId === id);
}

export function getMemberToolPolicyFromState(
  worldState: WorldState,
  platform?: WorldPlatform,
  botId?: string,
): WorldMemberToolPolicy {
  if (!platform || !botId) return "chat_only";
  const acc = worldState
    .listAccounts()
    .find((a) => a.platform === platform && a.botId === botId);
  return normalizeWorldMemberToolPolicy(acc?.config?.memberToolPolicy);
}

export function setAccountMemberToolPolicyWithHost(
  host: InteractionsHost,
  accountName: string,
  policy: WorldMemberToolPolicy,
): { account: WorldAccountRecord; memberToolPolicy: WorldMemberToolPolicy } {
  const account = host.worldState.findAccount(accountName);
  if (!account) {
    throw new WorldControllerError(404, "world_account_not_found", `未找到机器人账号「${accountName}」。`);
  }
  const normalized = normalizeWorldMemberToolPolicy(policy);
  const updated = host.worldState.upsertAccount({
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
    config: {
      ...account.config,
      memberToolPolicy: normalized,
    },
  });
  const labelMap: Record<WorldMemberToolPolicy, string> = {
    chat_only: "纯聊天最安全（禁止本机文件与终端）",
    workspace_readonly: "仅允许只读查资料（禁止写入与终端）",
    inherit: "跟随电脑端权限",
  };
  host.recordActivity({
    kind: "approval",
    status: normalized === "inherit" ? "warning" : "ok",
    platform: account.platform,
    chatLabel: account.botLabel,
    summary: `已更新普通群友电脑权限档位：「${labelMap[normalized]}」（${account.botLabel}）`,
  });
  return { account: updated, memberToolPolicy: normalized };
}

export function getAccountTurnProgressModeFromState(
  worldState: WorldState,
  platform?: WorldPlatform,
  botId?: string,
): WorldTurnProgressMode {
  if (!platform || !botId) return "reaction";
  const matching = worldState
    .listAccounts()
    .filter((a) => a.platform === platform && a.botId === botId);
  const acc = matching.find((a) => a.enabled) ?? matching[0];
  return normalizeWorldTurnProgressMode(acc?.turnProgressMode ?? acc?.config?.turnProgressMode);
}

export function setAccountTurnProgressModeWithHost(
  host: InteractionsHost,
  accountName: string,
  mode: WorldTurnProgressMode,
): { account: WorldAccountRecord; turnProgressMode: WorldTurnProgressMode } {
  const account = host.worldState.findAccount(accountName);
  if (!account) {
    throw new WorldControllerError(404, "world_account_not_found", `未找到机器人账号「${accountName}」。`);
  }
  const normalized = normalizeWorldTurnProgressMode(mode);
  const updated = host.worldState.upsertAccount({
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
    config: {
      ...account.config,
      turnProgressMode: normalized,
    },
  });
  const labelMap: Record<WorldTurnProgressMode, string> = {
    off: "关闭进度提示",
    reaction: "表情进度提示（👀 → ✅）",
    live_edit: "实时进度消息 + 停止按钮（Telegram/Discord）",
  };
  host.recordActivity({
    kind: "action",
    status: "ok",
    platform: account.platform,
    chatLabel: account.botLabel,
    summary: `已更新机器人进度反馈模式：「${labelMap[normalized]}」（${account.botLabel}）`,
  });
  return { account: updated, turnProgressMode: normalized };
}

export function setAccountSecuritySettingsWithHost(
  host: InteractionsHost,
  accountName: string,
  patch: {
    memberToolPolicy?: WorldMemberToolPolicy;
    turnProgressMode?: WorldTurnProgressMode;
  },
): {
  account: WorldAccountRecord;
  memberToolPolicy: WorldMemberToolPolicy;
  turnProgressMode: WorldTurnProgressMode;
} {
  const account = host.worldState.findAccount(accountName);
  if (!account) {
    throw new WorldControllerError(404, "world_account_not_found", `未找到机器人账号「${accountName}」。`);
  }
  const nextPolicy =
    patch.memberToolPolicy !== undefined
      ? normalizeWorldMemberToolPolicy(patch.memberToolPolicy)
      : normalizeWorldMemberToolPolicy(account.config.memberToolPolicy);
  const nextProgress =
    patch.turnProgressMode !== undefined
      ? normalizeWorldTurnProgressMode(patch.turnProgressMode)
      : normalizeWorldTurnProgressMode(account.turnProgressMode ?? account.config.turnProgressMode);
  const updated = host.worldState.upsertAccount({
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
    config: {
      ...account.config,
      memberToolPolicy: nextPolicy,
      turnProgressMode: nextProgress,
    },
  });
  host.recordActivity({
    kind: "approval",
    status: nextPolicy === "inherit" ? "warning" : "ok",
    platform: account.platform,
    chatLabel: account.botLabel,
    summary: `已更新账号安全与反馈设置（权限=${nextPolicy}，进度反馈=${nextProgress}，${account.botLabel}）`,
  });
  return {
    account: updated,
    memberToolPolicy: nextPolicy,
    turnProgressMode: nextProgress,
  };
}

export function setAccountSessionGranularityWithHost(
  host: InteractionsHost,
  accountName: string,
  granularity: WorldSessionGranularity,
): {
  account: WorldAccountRecord;
  sessionGranularity: WorldSessionGranularity;
  accountSessionId?: string;
} {
  const account = host.worldState.findAccount(accountName);
  if (!account) {
    throw new WorldControllerError(404, "world_account_not_found", `未找到机器人账号「${accountName}」。`);
  }
  const normalized = normalizeWorldSessionGranularity(granularity);
  const updated = host.worldState.upsertAccount({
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
    config: {
      ...account.config,
      sessionGranularity: normalized,
    },
  });
  const labelMap: Record<WorldSessionGranularity, string> = {
    per_channel: "按群/频道独立建会话（默认隔离）",
    per_account: "整号共享单一对话（回复严格回原渠道）",
  };
  host.recordActivity({
    kind: "isolation",
    status: "ok",
    platform: account.platform,
    chatLabel: account.botLabel,
    ...(updated.accountSessionId ? { sessionId: updated.accountSessionId } : {}),
    summary: `已切换账号对话粒度：「${labelMap[normalized]}」（${account.botLabel}）`,
  });
  return {
    account: updated,
    sessionGranularity: normalized,
    ...(updated.accountSessionId ? { accountSessionId: updated.accountSessionId } : {}),
  };
}

export function listBotRecentSpeakersWithHost(
  host: InteractionsHost,
  platform: WorldPlatform,
  botId: string,
): WorldRecentSpeakerRecord[] {
  const trustedIds = new Set(
    listBotControllersFromState(host.worldState, platform, botId).map((c) => c.senderId),
  );
  const merged = new Map<string, WorldRecentSpeakerRecord>();

  for (const sp of host.worldState.listRecentSpeakers({ platform, botId })) {
    merged.set(sp.senderId, { ...sp, isTrusted: trustedIds.has(sp.senderId) });
  }

  const scopeBindings = host.worldState
    .listBindings()
    .filter((b) => b.platform === platform && b.botId === botId);
  const seenScopes = new Set<string>();
  for (const b of scopeBindings) {
    if (seenScopes.has(b.scopeKey)) continue;
    seenScopes.add(b.scopeKey);
    const hist = host.messagingHistory.query(b.scopeKey, { limit: 50 });
    for (const msg of hist.messages) {
      if (msg.direction !== "inbound") continue;
      const sid = msg.senderId?.trim();
      if (!sid || sid.startsWith("bot:") || sid === "system") continue;
      const seenIso = new Date(msg.createdAtMs).toISOString();
      const existing = merged.get(sid);
      if (!existing) {
        merged.set(sid, {
          platform,
          botId,
          senderId: sid,
          ...(msg.senderLabel?.trim() ? { senderLabel: msg.senderLabel.trim() } : {}),
          scopeKey: b.scopeKey,
          chatLabel: b.chatLabel,
          messageCount: 1,
          lastSeenAt: seenIso,
          isTrusted: trustedIds.has(sid),
        });
      } else {
        if (!existing.senderLabel && msg.senderLabel?.trim()) {
          existing.senderLabel = msg.senderLabel.trim();
        }
        if (seenIso > existing.lastSeenAt) {
          existing.lastSeenAt = seenIso;
          existing.scopeKey = b.scopeKey;
          existing.chatLabel = b.chatLabel;
        }
      }
    }
  }

  return [...merged.values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt)).slice(0, 30);
}

export function grantAccountControllerWithHost(
  host: InteractionsHost,
  accountName: string,
  input: {
    senderId: string;
    label?: string;
    sourceScopeKey?: string;
    sourceChatLabel?: string;
  },
): { account: WorldAccountRecord; controllers: WorldTrustedControllerRecord[] } {
  const account = host.worldState.findAccount(accountName);
  if (!account) {
    throw new WorldControllerError(404, "world_account_not_found", `未找到机器人账号「${accountName}」。`);
  }
  const senderId = input.senderId.trim();
  if (!senderId) {
    throw new WorldControllerError(400, "invalid_sender_id", "请提供有效的用户 ID（senderId）。");
  }
  const existing = normalizeWorldControllers(account.config.controllers);
  const nowIso = new Date(host.now()).toISOString();
  const label = input.label?.trim() || existing.find((c) => c.senderId === senderId)?.label;
  const sourceScopeKey =
    input.sourceScopeKey?.trim() || existing.find((c) => c.senderId === senderId)?.sourceScopeKey;
  const sourceChatLabel =
    input.sourceChatLabel?.trim() || existing.find((c) => c.senderId === senderId)?.sourceChatLabel;

  const nextRecord: WorldTrustedControllerRecord = {
    senderId,
    ...(label ? { label } : {}),
    ...(sourceScopeKey ? { sourceScopeKey } : {}),
    ...(sourceChatLabel ? { sourceChatLabel } : {}),
    grantedAt: existing.find((c) => c.senderId === senderId)?.grantedAt || nowIso,
  };
  const nextControllers = [...existing.filter((c) => c.senderId !== senderId), nextRecord];

  const updated = host.worldState.upsertAccount({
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
    config: {
      ...account.config,
      controllers: nextControllers,
    },
  });

  const displayName = label ? `${label} (${senderId.slice(0, 12)})` : senderId.slice(0, 16);
  host.recordActivity({
    kind: "approval",
    status: "ok",
    platform: account.platform,
    chatLabel: account.botLabel,
    summary: `已授予「${displayName}」可信主人权限（${account.botLabel}）`,
    detail: "该账号现在可在群内 /new 重开对话、调整单群安全规则，并在私聊中 /confirm 确认审批。",
  });
  return { account: updated, controllers: nextControllers };
}

export function revokeAccountControllerWithHost(
  host: InteractionsHost,
  accountName: string,
  senderId: string,
): {
  account: WorldAccountRecord;
  controllers: WorldTrustedControllerRecord[];
  removed: boolean;
} {
  const account = host.worldState.findAccount(accountName);
  if (!account) {
    throw new WorldControllerError(404, "world_account_not_found", `未找到机器人账号「${accountName}」。`);
  }
  const targetId = senderId.trim();
  const existing = normalizeWorldControllers(account.config.controllers);
  const removedEntry = existing.find((c) => c.senderId === targetId);
  const nextControllers = existing.filter((c) => c.senderId !== targetId);
  const removed = nextControllers.length !== existing.length;

  const updated = host.worldState.upsertAccount({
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
    config: {
      ...account.config,
      controllers: nextControllers,
    },
  });

  if (removed) {
    const displayName = removedEntry?.label
      ? `${removedEntry.label} (${targetId.slice(0, 12)})`
      : targetId.slice(0, 16);
    host.recordActivity({
      kind: "approval",
      status: "warning",
      platform: account.platform,
      chatLabel: account.botLabel,
      summary: `已撤销「${displayName}」的可信主人权限（${account.botLabel}）`,
      detail: "撤权立即生效：该账号后续将按普通成员处理，无法再直接重开群会话或确认审批。",
    });
  }
  return { account: updated, controllers: nextControllers, removed };
}

// ---- Native IM Approval Card Delivery & Freeze ----

export function resolveAutoApprovalCardTargetScope(
  host: InteractionsHost,
  approval: WorldApprovalRecord,
): string | null {
  const payloadPlatform = isWorldPlatform(approval.payload.platform)
    ? approval.payload.platform
    : undefined;
  const payloadBotId = asNonEmptyString(approval.payload.botId);
  const sourceParsed = approval.sourceScopeKey
    ? parseScopeKey(approval.sourceScopeKey, payloadPlatform ?? "qq", payloadBotId ?? "default")
    : null;
  const preferredPlatform = payloadPlatform ?? sourceParsed?.platform;
  const preferredBotId = payloadBotId ?? sourceParsed?.botId;

  const allBindings = host.worldState.listBindings();
  const allAccounts = host.worldState.listAccounts().filter((a) => a.enabled);

  const candidateBots: Array<{ platform: "telegram" | "discord"; botId: string }> = [];
  if ((preferredPlatform === "telegram" || preferredPlatform === "discord") && preferredBotId) {
    candidateBots.push({ platform: preferredPlatform, botId: preferredBotId });
  }
  for (const acc of allAccounts) {
    if (acc.platform !== "telegram" && acc.platform !== "discord") continue;
    if (!candidateBots.some((b) => b.platform === acc.platform && b.botId === acc.botId)) {
      candidateBots.push({ platform: acc.platform, botId: acc.botId });
    }
  }

  for (const bot of candidateBots) {
    const controllers = listBotControllersFromState(host.worldState, bot.platform, bot.botId);
    if (controllers.length === 0) continue;

    for (const ctrl of controllers) {
      if (ctrl.sourceScopeKey) {
        const parsed = parseScopeKey(ctrl.sourceScopeKey, bot.platform, bot.botId);
        if (
          (parsed.platform === "telegram" || parsed.platform === "discord") &&
          parsed.chatKind === "private"
        ) {
          return ctrl.sourceScopeKey;
        }
      }
    }

    const dmBinding = allBindings.find((b) => {
      if (!b.enabled || b.platform !== bot.platform || b.botId !== bot.botId || b.chatKind !== "private") {
        return false;
      }
      const parsed = parseScopeKey(b.scopeKey, b.platform, b.botId, "private");
      return controllers.some((c) => c.senderId === parsed.chatId);
    });
    if (dmBinding) return dmBinding.scopeKey;

    if (bot.platform === "telegram" && host.transportSupervisor.getTransport("telegram", bot.botId)) {
      const numericCtrl = controllers.find((c) => /^-?\d+$/.test(c.senderId.trim()));
      if (numericCtrl) {
        return `telegram/${bot.botId}/private/${numericCtrl.senderId.trim()}`;
      }
    }
  }

  return null;
}

export async function dispatchNativeApprovalCardWithHost(
  host: InteractionsHost,
  approval: WorldApprovalRecord,
  opts?: { targetScopeKey?: string },
): Promise<WorldNativeApprovalCardResult> {
  const targetScopeKey =
    opts?.targetScopeKey?.trim() || resolveAutoApprovalCardTargetScope(host, approval);
  if (!targetScopeKey) {
    return {
      ok: false,
      dispatched: false,
      reason: "未找到可用的 Telegram 或 Discord 私聊/目标空间，无法发送原生交互审批卡片。",
    };
  }

  const firstSeg = targetScopeKey.split("/")[0];
  if (firstSeg !== "telegram" && firstSeg !== "discord") {
    return {
      ok: false,
      dispatched: false,
      scopeKey: targetScopeKey,
      reason: `原生交互审批按钮卡片仅支持 Telegram 或 Discord 空间（当前目标：${targetScopeKey}）。`,
    };
  }

  const parsed = parseScopeKey(targetScopeKey, firstSeg);
  const existingBinding = host.worldState
    .listBindings()
    .find((b) => b.enabled && b.scopeKey === targetScopeKey);
  const nowIso = new Date(host.now()).toISOString();
  const cardBinding: WorldBindingRecord = existingBinding ?? {
    name: `approval-card:${parsed.platform}:${parsed.botId}`,
    scopeKey: targetScopeKey,
    sessionId: approval.sessionId ?? "approval_card",
    botId: parsed.botId,
    platform: parsed.platform,
    chatKind: parsed.chatKind,
    chatLabel:
      parsed.chatKind === "private"
        ? `${PLATFORM_LABELS[parsed.platform]} 私聊`
        : `${PLATFORM_LABELS[parsed.platform]} 群聊 ${parsed.chatId}`,
    ...(parsed.threadId ? { topicLabel: parsed.threadId } : {}),
    on: "off",
    observe: false,
    back: "send",
    emit: "final",
    split: false,
    markdown: true,
    retainHistory: host.messagingHistory.getPolicy(targetScopeKey).retain,
    allowProactiveTool: true,
    syncDesktopOutput: false,
    enabled: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const version = approval.viewVersion ?? 1;
  const buttons: WorldOutboundButton[][] = [
    [
      {
        label: "✅ 批准",
        callbackData: `world_appr:approve:${approval.id}:v${version}`,
        style: "success",
      },
      {
        label: "❌ 拒绝",
        callbackData: `world_appr:reject:${approval.id}:v${version}`,
        style: "danger",
      },
    ],
  ];

  const cardText = [
    `🔐 本机审批确认（${approval.kindLabel} · v${version}）`,
    `标题：${approval.title}`,
    `摘要：${approval.summary}`,
    `影响：${approval.impact}`,
    `审批编号：${approval.id}`,
  ].join("\n");

  const receipt = await host.deliverOutbound({
    binding: cardBinding,
    chatId: parsed.chatId,
    ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
    text: cardText,
    markdown: true,
    lease: null,
    buttons,
    activitySummary: `已向 ${PLATFORM_LABELS[parsed.platform]}「${cardBinding.chatLabel}」推送原生审批按钮卡片`,
  });

  if (receipt.transportDelivered === false) {
    return {
      ok: false,
      dispatched: false,
      scopeKey: targetScopeKey,
      platform: parsed.platform,
      receipt,
      reason: receipt.transportError ?? "原生审批卡片发送失败。",
    };
  }

  if (receipt.remoteMessageId) {
    const list = host.approvalCardMessages.get(approval.id) ?? [];
    list.push({
      platform: firstSeg,
      botId: parsed.botId,
      scopeKey: targetScopeKey,
      chatKind: parsed.chatKind,
      chatId: parsed.chatId,
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      messageId: receipt.remoteMessageId,
    });
    host.approvalCardMessages.set(approval.id, list);
  }

  return {
    ok: true,
    dispatched: true,
    scopeKey: targetScopeKey,
    platform: parsed.platform,
    ...(receipt.remoteMessageId ? { messageId: receipt.remoteMessageId } : {}),
    receipt,
    reason: "已推送原生交互审批卡片。",
  };
}

export async function maybeAutoDispatchApprovalCardWithHost(
  host: InteractionsHost,
  approval: WorldApprovalRecord,
): Promise<void> {
  if (approval.status !== "pending") return;
  const targetScopeKey = resolveAutoApprovalCardTargetScope(host, approval);
  if (!targetScopeKey) return;
  const firstSeg = targetScopeKey.split("/")[0];
  if (firstSeg !== "telegram" && firstSeg !== "discord") return;
  const parsed = parseScopeKey(targetScopeKey, firstSeg);
  if (!host.transportSupervisor.getTransport(firstSeg, parsed.botId)) return;
  try {
    await dispatchNativeApprovalCardWithHost(host, approval, { targetScopeKey });
  } catch (err) {
    host.log(
      `[world] auto approval card dispatch failed for ${approval.id}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function updateDispatchedApprovalCardsWithHost(
  host: InteractionsHost,
  approval: WorldApprovalRecord,
  effect: WorldApprovalEffect | undefined,
  extraCard?: TrackedApprovalCard,
): Promise<void> {
  const tracked = [...(host.approvalCardMessages.get(approval.id) ?? [])];
  if (
    extraCard &&
    !tracked.some(
      (c) =>
        c.platform === extraCard.platform &&
        c.botId === extraCard.botId &&
        c.chatId === extraCard.chatId &&
        c.messageId === extraCard.messageId,
    )
  ) {
    tracked.push(extraCard);
  }
  if (tracked.length === 0) return;

  const statusLine =
    approval.status === "approved"
      ? `✅ 已批准：${approval.title}`
      : `❌ 已拒绝：${approval.title}`;
  const updatedText = [
    statusLine,
    ...(approval.resolvedBy ? [`处理人：${approval.resolvedBy}`] : []),
    ...(effect?.summary ? [`结果：${effect.summary}`] : []),
    `审批编号：${approval.id}（v${approval.viewVersion ?? 1}）`,
  ].join("\n");

  for (const card of tracked) {
    if (!host.transportSupervisor.getTransport(card.platform, card.botId)) continue;
    const action =
      card.platform === "telegram" ? "telegram.message.edit" : "discord.message.edit";
    try {
      await host.transportSupervisor.callAction(card.platform, card.botId, {
        scopeKey: card.scopeKey,
        chatId: card.chatId,
        chatKind: card.chatKind,
        ...(card.threadId ? { threadId: card.threadId } : {}),
        action,
        args: {
          messageId: card.messageId,
          text: updatedText,
          clearButtons: true,
        },
        eventId: card.messageId,
      });
    } catch (err) {
      host.log(
        `[world] failed to edit approval card (${card.platform}:${card.messageId}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  host.approvalCardMessages.delete(approval.id);
}

// ---- Approval Request Creators ----

export function requestCrossGroupShareWithHost(
  host: InteractionsHost,
  sourceScopeKey: string,
  opts: WorldRequestCrossGroupShareOptions = {},
): WorldRequestCrossGroupShareResult {
  const allBindings = host.worldState.listBindings();
  const sourceBinding =
    allBindings.find((b) => b.enabled && b.scopeKey === sourceScopeKey) ??
    allBindings.find((b) => b.scopeKey === sourceScopeKey);
  if (!sourceBinding) {
    throw new WorldControllerError(
      404,
      "world_scope_not_bound",
      "未找到该群聊的挂载记录，请先为它关联对话。",
    );
  }
  if (sourceBinding.chatKind !== "group") {
    throw new WorldControllerError(
      400,
      "world_private_share_forbidden",
      "私聊会话严格隔离，不允许参与跨群共享。",
    );
  }

  const explicitTargetKey = opts.targetScopeKey?.trim();
  let targetBinding: WorldBindingRecord | undefined;
  if (explicitTargetKey) {
    if (explicitTargetKey === sourceScopeKey) {
      throw new WorldControllerError(
        400,
        "world_same_scope_share",
        "源群与目标群不能是同一个群聊。",
      );
    }
    targetBinding =
      allBindings.find((b) => b.enabled && b.scopeKey === explicitTargetKey) ??
      allBindings.find((b) => b.scopeKey === explicitTargetKey);
    if (!targetBinding) {
      throw new WorldControllerError(
        404,
        "world_target_scope_not_found",
        "未找到目标群聊的挂载记录，请先为目标群关联对话。",
      );
    }
    if (targetBinding.chatKind !== "group") {
      throw new WorldControllerError(
        400,
        "world_private_share_forbidden",
        "目标聊天为私聊，私聊会话绝不参与跨群共享。",
      );
    }
  } else {
    const otherGroupBindings = allBindings.filter(
      (b) => b.enabled && b.chatKind === "group" && b.scopeKey !== sourceScopeKey,
    );
    targetBinding =
      otherGroupBindings.find(
        (b) => b.platform === sourceBinding.platform && b.botId === sourceBinding.botId,
      ) ?? otherGroupBindings[0];
  }

  const approval = host.worldState.createApproval({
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
    requestedBy: opts.requestedBy?.trim() || "local_user",
    payload: {
      sourceBindingName: sourceBinding.name,
      ...(targetBinding ? { targetBindingName: targetBinding.name } : {}),
      platform: sourceBinding.platform,
      botId: sourceBinding.botId,
    },
  });

  host.recordActivity({
    kind: "approval",
    status: "warning",
    platform: sourceBinding.platform,
    scopeKey: sourceBinding.scopeKey,
    chatLabel: sourceBinding.chatLabel,
    sessionId: sourceBinding.sessionId,
    summary: targetBinding
      ? `已发起跨群共享审批：「${sourceBinding.chatLabel}」↔「${targetBinding.chatLabel}」`
      : `已发起跨群共享审批：「${sourceBinding.chatLabel}」`,
    detail: approval.summary,
  });

  void maybeAutoDispatchApprovalCardWithHost(host, approval);
  return { approval };
}

export function requestGroupReopenApprovalWithHost(
  host: InteractionsHost,
  scopeKey: string,
  opts: WorldRequestGroupReopenOptions = {},
): WorldApprovalRequestResult {
  const allBindings = host.worldState.listBindings();
  const binding =
    allBindings.find((b) => b.enabled && b.scopeKey === scopeKey) ??
    allBindings.find((b) => b.scopeKey === scopeKey);
  if (!binding) {
    throw new WorldControllerError(
      404,
      "world_scope_not_bound",
      "未找到该群聊的挂载记录，请先为它关联对话。",
    );
  }
  if (binding.chatKind !== "group") {
    throw new WorldControllerError(
      400,
      "world_private_reopen_no_approval",
      "私聊会话无需群聊重开审批，可直接重开对话。",
    );
  }

  const parsed = parseScopeKey(binding.scopeKey, binding.platform, binding.botId, binding.chatKind);
  const reason = opts.reason?.trim();
  const approval = host.worldState.createApproval({
    kind: "group_reopen",
    title: `单群重开会话授权：${binding.chatLabel}`,
    summary: reason
      ? `「${binding.chatLabel}」请求重开新会话：${reason}`
      : `请求为「${binding.chatLabel}」创建全新会话并切换挂载。`,
    impact: `批准后将为「${binding.chatLabel}」创建全新 Penguin 会话并切换挂载，原有会话与历史记录将完整保留。`,
    sourceScopeKey: binding.scopeKey,
    sessionId: binding.sessionId,
    requestedBy: opts.requestedBy?.trim() || "local_user",
    payload: {
      bindingName: binding.name,
      platform: binding.platform,
      botId: binding.botId,
      chatId: parsed.chatId,
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      ...(reason ? { reason } : {}),
    },
  });

  host.recordActivity({
    kind: "approval",
    status: "warning",
    platform: binding.platform,
    scopeKey: binding.scopeKey,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    summary: `已发起单群重开审批：「${binding.chatLabel}」`,
    detail: approval.summary,
  });

  void maybeAutoDispatchApprovalCardWithHost(host, approval);
  return { approval };
}

export function requestFileSendApprovalWithHost(
  host: InteractionsHost,
  scopeKey: string,
  opts: WorldRequestFileSendOptions = {},
): WorldApprovalRequestResult {
  const allBindings = host.worldState.listBindings();
  const binding =
    allBindings.find((b) => b.enabled && b.scopeKey === scopeKey) ??
    allBindings.find((b) => b.scopeKey === scopeKey);
  if (!binding) {
    throw new WorldControllerError(
      404,
      "world_scope_not_bound",
      "未找到该空间的挂载记录，请先为它关联对话。",
    );
  }

  const parsed = parseScopeKey(binding.scopeKey, binding.platform, binding.botId, binding.chatKind);
  const summaryText = opts.summary?.trim();
  const reasonText = opts.reason?.trim();
  const detailText =
    summaryText && reasonText ? `${summaryText}（${reasonText}）` : summaryText || reasonText;
  const approval = host.worldState.createApproval({
    kind: "file_send",
    title: `外部文件发送确认：${binding.chatLabel}`,
    summary: detailText
      ? `请求向「${binding.chatLabel}」发送文件或资料：${detailText}`
      : `请求向「${binding.chatLabel}」发送文件或资料。`,
    impact: `批准后将向「${binding.chatLabel}」投递本次确认的文件或资料；拒绝则不会向外部发送任何内容。`,
    sourceScopeKey: binding.scopeKey,
    targetScopeKey: binding.scopeKey,
    sessionId: binding.sessionId,
    requestedBy: opts.requestedBy?.trim() || "local_user",
    payload: {
      bindingName: binding.name,
      platform: binding.platform,
      botId: binding.botId,
      chatId: parsed.chatId,
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      ...(summaryText
        ? { requestText: summaryText }
        : reasonText
          ? { requestText: reasonText }
          : {}),
      ...(reasonText ? { reason: reasonText } : {}),
      ...(opts.filePath?.trim() ? { filePath: opts.filePath.trim() } : {}),
      ...(opts.fileName?.trim() ? { fileName: opts.fileName.trim() } : {}),
      ...(opts.mimeType?.trim() ? { mimeType: opts.mimeType.trim() } : {}),
      ...(opts.fileKind ? { fileKind: opts.fileKind } : {}),
    },
  });

  host.recordActivity({
    kind: "approval",
    status: "warning",
    platform: binding.platform,
    scopeKey: binding.scopeKey,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    summary: `已发起文件发送审批：「${binding.chatLabel}」`,
    detail: approval.summary,
  });

  void maybeAutoDispatchApprovalCardWithHost(host, approval);
  return { approval };
}

export function requestGitHubPrMergeWithHost(
  host: InteractionsHost,
  scopeKey: string,
  opts: WorldRequestGitHubPrMergeOptions = {},
): WorldApprovalRequestResult {
  const trimmedScope = scopeKey.trim();
  const ghParsed = parseGitHubScopePath(trimmedScope);
  if (!ghParsed || ghParsed.resourceKind === "discussion") {
    throw new WorldControllerError(
      400,
      "invalid_github_pr_scope",
      "合并 GitHub PR 审批需要有效的 GitHub PR 空间路径（例如 github/<botId>/repo/<owner>/<repo>/pr/<num>）。",
    );
  }

  const allBindings = host.worldState.listBindings();
  const binding =
    allBindings.find((b) => b.enabled && b.scopeKey === trimmedScope) ??
    allBindings.find((b) => b.scopeKey === trimmedScope);

  const mergeMethod: "merge" | "squash" | "rebase" =
    opts.mergeMethod === "squash" || opts.mergeMethod === "rebase" ? opts.mergeMethod : "merge";
  const commitTitle = opts.commitTitle?.trim();
  const commitMessage = opts.commitMessage?.trim();
  const sha = opts.sha?.trim();
  const reason = opts.reason?.trim();
  const prLabel = `${ghParsed.owner}/${ghParsed.repo} #${ghParsed.number}`;

  const approval = host.worldState.createApproval({
    kind: "github_pr_merge",
    title: `合并 GitHub PR：${prLabel}`,
    summary: reason
      ? `请求使用 ${mergeMethod} 方式合并 PR ${prLabel}：${reason}`
      : `请求使用 ${mergeMethod} 方式合并 PR ${prLabel}。`,
    impact: `批准后将调用 GitHub API（${mergeMethod}）将 ${prLabel} 合并至目标分支；若 GitHub App 未开通 Contents: Read & Write 权限，将返回明确权限提示。`,
    sourceScopeKey: trimmedScope,
    targetScopeKey: trimmedScope,
    ...(binding?.sessionId ? { sessionId: binding.sessionId } : {}),
    requestedBy: opts.requestedBy?.trim() || "local_user",
    payload: {
      platform: "github",
      botId: ghParsed.botId,
      owner: ghParsed.owner,
      repo: ghParsed.repo,
      prNumber: ghParsed.number,
      mergeMethod,
      ...(commitTitle ? { commitTitle } : {}),
      ...(commitMessage ? { commitMessage } : {}),
      ...(sha ? { sha } : {}),
      ...(reason ? { reason } : {}),
      ...(binding ? { bindingName: binding.name } : {}),
    },
  });

  host.recordActivity({
    kind: "approval",
    status: "warning",
    platform: "github",
    scopeKey: trimmedScope,
    chatLabel: binding?.chatLabel ?? `${prLabel} (PR)`,
    ...(binding?.sessionId ? { sessionId: binding.sessionId } : {}),
    summary: `已发起 GitHub PR 合并审批：${prLabel}（${mergeMethod}）`,
    detail: approval.summary,
  });

  void maybeAutoDispatchApprovalCardWithHost(host, approval);
  return { approval };
}

export function createNaturalApprovalWithHost(
  host: InteractionsHost,
  kind: "group_reopen" | "cross_group_share" | "file_send",
  binding: WorldBindingRecord,
  frame: NormalizedFrame,
): WorldApprovalRecord {
  const preview = frame.text.slice(0, 140) || "（控制指令）";
  const requestedBy = frame.senderLabel || frame.senderId;

  let approval: WorldApprovalRecord;
  if (kind === "group_reopen") {
    approval = host.worldState.createApproval({
      kind: "group_reopen",
      title: "单群重开会话授权",
      summary: `「${binding.chatLabel}」收到重开新会话请求：${preview}`,
      impact: `批准后将为「${binding.chatLabel}」创建全新 Penguin 会话并切换挂载，原有会话与历史记录将完整保留。`,
      sourceScopeKey: binding.scopeKey,
      sessionId: binding.sessionId,
      requestedBy,
      payload: {
        bindingName: binding.name,
        platform: binding.platform,
        botId: binding.botId,
        chatId: frame.chatId,
        ...(frame.threadId ? { threadId: frame.threadId } : {}),
        eventId: frame.eventId,
      },
    });
  } else if (kind === "cross_group_share") {
    const otherGroupBindings = host.worldState
      .listBindings()
      .filter((b) => b.enabled && b.chatKind === "group" && b.scopeKey !== binding.scopeKey);
    const targetBinding =
      otherGroupBindings.find((b) => frame.text.includes(b.chatLabel)) ??
      otherGroupBindings.find((b) => b.platform === binding.platform && b.botId === binding.botId) ??
      otherGroupBindings[0];

    approval = host.worldState.createApproval({
      kind: "cross_group_share",
      title: "跨群共享会话授权",
      summary: `「${binding.chatLabel}」发起跨群共享请求：${preview}`,
      impact: targetBinding
        ? `批准后将创建全新共享会话，并将「${binding.chatLabel}」与「${targetBinding.chatLabel}」共同挂载至该会话，绝不触碰任何私聊会话。`
        : "批准后将创建独立跨群共享会话并完成群挂载，绝不触碰任何私聊会话。",
      sourceScopeKey: binding.scopeKey,
      ...(targetBinding ? { targetScopeKey: targetBinding.scopeKey } : {}),
      sessionId: binding.sessionId,
      requestedBy,
      payload: {
        sourceBindingName: binding.name,
        ...(targetBinding ? { targetBindingName: targetBinding.name } : {}),
        platform: binding.platform,
        botId: binding.botId,
        chatId: frame.chatId,
        ...(frame.threadId ? { threadId: frame.threadId } : {}),
        eventId: frame.eventId,
      },
    });
  } else {
    approval = host.worldState.createApproval({
      kind: "file_send",
      title: "外部群聊文件发送确认",
      summary: `「${binding.chatLabel}」请求向外部群聊发送文件或资料：${preview}`,
      impact: `批准后将向「${binding.chatLabel}」投递本次确认的文件或资料摘要；拒绝则不会向外部发送任何内容。`,
      sourceScopeKey: binding.scopeKey,
      targetScopeKey: binding.scopeKey,
      sessionId: binding.sessionId,
      requestedBy,
      payload: {
        bindingName: binding.name,
        platform: binding.platform,
        botId: binding.botId,
        chatId: frame.chatId,
        ...(frame.threadId ? { threadId: frame.threadId } : {}),
        eventId: frame.eventId,
        requestText: preview,
      },
    });
  }

  host.recordActivity({
    kind: "approval",
    status: "warning",
    platform: binding.platform,
    scopeKey: binding.scopeKey,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    summary: `触发本机审批：${approval.kindLabel}（${binding.chatLabel}）`,
    detail: approval.summary,
  });
  void maybeAutoDispatchApprovalCardWithHost(host, approval);
  return approval;
}

// ---- Approval Guarded Resolution & Side-Effect Executor ----

export async function executeApprovalWithHost(
  host: InteractionsHost,
  approval: WorldApprovalRecord,
): Promise<WorldApprovalEffect> {
  if (approval.status !== "approved") {
    return {
      applied: false,
      kind: approval.kind,
      summary: "已拒绝该请求，未执行外部操作。",
    };
  }

  const allBindings = host.worldState.listBindings();

  if (approval.kind === "group_reopen") {
    const bindingName = asNonEmptyString(approval.payload.bindingName);
    const targets = allBindings.filter(
      (b) =>
        (bindingName && b.name === bindingName) ||
        (approval.sourceScopeKey && b.scopeKey === approval.sourceScopeKey),
    );
    const anchor = targets[0];
    if (!anchor) {
      return {
        applied: false,
        kind: "group_reopen",
        summary: "已批准，但未找到对应的群挂载记录。",
      };
    }
    const created = await host.createRotatedSession(
      anchor,
      `${PLATFORM_LABELS[anchor.platform]} · ${anchor.chatLabel}${anchor.topicLabel ? ` / ${anchor.topicLabel}` : ""}`,
      approval.sessionId,
    );
    const updatedBindings: string[] = [];
    for (const b of targets) {
      host.worldState.patchBinding(b.name, { sessionId: created.sessionId });
      updatedBindings.push(b.name);
    }
    host.sync();
    const parsed = parseScopeKey(anchor.scopeKey, anchor.platform, anchor.botId, anchor.chatKind);
    const receipt = await host.deliverOutbound({
      binding: { ...anchor, sessionId: created.sessionId },
      chatId: parsed.chatId,
      threadId: parsed.threadId,
      text: "主人已批准单群重开授权，已自动切换至全新会话（原会话记录已保留）。",
      markdown: anchor.markdown,
      lease: null,
    });
    const deliveredOk = receipt.transportDelivered !== false;
    const failReason = !deliveredOk
      ? /主动消息|主动在群聊内发言|proactive/i.test(receipt.transportError ?? "")
        ? "该群未开启 QQ 群主动发言开关，未发送进群通知（新会话已生效，不影响在群里 @ 机器人正常聊天）"
        : (receipt.transportError ?? "群通知未能实时送达（新会话已生效）")
      : undefined;
    const deliveryResults: WorldApprovalDeliveryResult[] = [
      {
        scopeKey: anchor.scopeKey,
        chatLabel: anchor.chatLabel,
        delivered: deliveredOk,
        ...(failReason ? { reason: failReason } : {}),
        receiptId: receipt.id,
      },
    ];
    return {
      applied: true,
      kind: "group_reopen",
      summary: deliveredOk
        ? "已批准并自动切换至新会话（原会话已保留）。"
        : `已批准并切换至新会话（原会话已保留）；但「${anchor.chatLabel}」${failReason}。`,
      newSessionId: created.sessionId,
      updatedBindings,
      receiptId: receipt.id,
      deliveryResults,
    };
  }

  if (approval.kind === "cross_group_share") {
    const sourceBindings = allBindings.filter(
      (b) =>
        b.chatKind === "group" &&
        ((approval.sourceScopeKey && b.scopeKey === approval.sourceScopeKey) ||
          (typeof approval.payload.sourceBindingName === "string" &&
            b.name === approval.payload.sourceBindingName)),
    );
    const targetBindings = allBindings.filter(
      (b) =>
        b.chatKind === "group" &&
        ((approval.targetScopeKey && b.scopeKey === approval.targetScopeKey) ||
          (typeof approval.payload.targetBindingName === "string" &&
            b.name === approval.payload.targetBindingName)),
    );
    const combined = new Map<string, WorldBindingRecord>();
    for (const b of [...sourceBindings, ...targetBindings]) {
      if (b.chatKind === "group") combined.set(b.name, b);
    }
    const anchor = sourceBindings[0] ?? targetBindings[0];
    if (!anchor) {
      return {
        applied: false,
        kind: "cross_group_share",
        summary: "已批准，但未找到可参与共享的群挂载记录。",
      };
    }
    const srcLabel = sourceBindings[0]?.chatLabel ?? "源群";
    const tgtLabel = targetBindings[0]?.chatLabel ?? "目标群";
    const created = await host.createRotatedSession(
      anchor,
      `跨群共享 · ${srcLabel} ↔ ${tgtLabel}`,
      approval.sessionId,
    );
    const updatedBindings: string[] = [];
    for (const b of combined.values()) {
      host.worldState.patchBinding(b.name, { sessionId: created.sessionId });
      updatedBindings.push(b.name);
    }
    host.sync();

    let lastReceiptId: string | undefined;
    const deliveryResults: WorldApprovalDeliveryResult[] = [];
    for (const b of combined.values()) {
      const parsed = parseScopeKey(b.scopeKey, b.platform, b.botId, b.chatKind);
      const r = await host.deliverOutbound({
        binding: { ...b, sessionId: created.sessionId },
        chatId: parsed.chatId,
        threadId: parsed.threadId,
        text: `主人已批准跨群共享，本群已挂载至新的共享会话（${srcLabel} ↔ ${tgtLabel}）。`,
        markdown: b.markdown,
        lease: null,
      });
      lastReceiptId = r.id;
      const ok = r.transportDelivered !== false;
      const failReason = !ok
        ? /主动消息|主动在群聊内发言|proactive/i.test(r.transportError ?? "")
          ? "未开启 QQ 群主动发言开关，未发送进群通知（共享已生效，不影响在群里 @ 机器人正常聊天）"
          : (r.transportError ?? "未能实时送达进群通知（共享已生效）")
        : undefined;
      deliveryResults.push({
        scopeKey: b.scopeKey,
        chatLabel: b.chatLabel,
        delivered: ok,
        ...(failReason ? { reason: failReason } : {}),
        receiptId: r.id,
      });
    }
    const deliveredNames = deliveryResults
      .filter((d) => d.delivered)
      .map((d) => `「${d.chatLabel}」`);
    const failedItems = deliveryResults.filter((d) => !d.delivered);
    const summaryText =
      failedItems.length === 0
        ? "已批准并创建全新共享会话，相关群挂载已同步切换（未触碰任何私聊）。"
        : `跨群共享已生效（未触碰任何私聊）：${
            deliveredNames.length > 0 ? `已通知${deliveredNames.join("、")}；` : ""
          }${failedItems
            .map((f) => `「${f.chatLabel}」${f.reason ?? "未发送进群通知"}`)
            .join("；")}。`;

    host.recordActivity({
      kind: "isolation",
      status: failedItems.length > 0 ? "warning" : "ok",
      platform: anchor.platform,
      scopeKey: anchor.scopeKey,
      chatLabel: `${srcLabel} ↔ ${tgtLabel}`,
      sessionId: created.sessionId,
      summary: `已启用跨群共享上下文：「${srcLabel}」↔「${tgtLabel}」`,
      detail:
        failedItems.length > 0
          ? `${summaryText}（共享会话 ${created.sessionId}）`
          : `共享会话 ${created.sessionId}（绝不触碰任何私聊）`,
    });
    return {
      applied: true,
      kind: "cross_group_share",
      summary: summaryText,
      newSessionId: created.sessionId,
      updatedBindings,
      ...(lastReceiptId ? { receiptId: lastReceiptId } : {}),
      deliveryResults,
    };
  }

  if (approval.kind === "github_pr_merge") {
    const scopeKey = approval.sourceScopeKey ?? approval.targetScopeKey ?? "";
    const ghParsed = parseGitHubScopePath(scopeKey);
    const botId = asNonEmptyString(approval.payload.botId) ?? ghParsed?.botId ?? "default";
    const owner = asNonEmptyString(approval.payload.owner) ?? ghParsed?.owner ?? "";
    const repo = asNonEmptyString(approval.payload.repo) ?? ghParsed?.repo ?? "";
    const prNumberRaw = approval.payload.prNumber ?? approval.payload.number ?? ghParsed?.number;
    const prNumber =
      typeof prNumberRaw === "number" && Number.isInteger(prNumberRaw) && prNumberRaw > 0
        ? prNumberRaw
        : typeof prNumberRaw === "string" && /^\d+$/.test(prNumberRaw.trim())
          ? Number(prNumberRaw.trim())
          : null;
    if (!owner || !repo || !prNumber) {
      return {
        applied: false,
        kind: "github_pr_merge",
        summary: "已批准，但缺少有效的 GitHub 仓库或 PR 编号，未能执行合并。",
      };
    }
    const mergeMethodRaw = asNonEmptyString(approval.payload.mergeMethod ?? approval.payload.merge_method);
    const mergeMethod: "merge" | "squash" | "rebase" =
      mergeMethodRaw === "squash" || mergeMethodRaw === "rebase" ? mergeMethodRaw : "merge";
    const commitTitle = asNonEmptyString(approval.payload.commitTitle ?? approval.payload.commit_title);
    const commitMessage = asNonEmptyString(approval.payload.commitMessage ?? approval.payload.commit_message);
    const sha = asNonEmptyString(approval.payload.sha);

    const transport = host.transportSupervisor.getTransport("github", botId);
    if (!transport) {
      return {
        applied: false,
        kind: "github_pr_merge",
        summary: `未找到在线的 GitHub App 实时通道（botId=${botId}），无法执行 ${owner}/${repo} #${prNumber} 合并。请先确保 GitHub 机器人在线后再试。`,
      };
    }

    const mergeRes = await host.transportSupervisor.callAction("github", botId, {
      scopeKey: scopeKey || buildGitHubScopeKey({ botId, owner, repo, resourceKind: "pr", number: prNumber }),
      chatId: `${owner}/${repo}`,
      chatKind: "group",
      threadId: String(prNumber),
      action: "github.pr.merge",
      args: {
        owner,
        repo,
        pullNumber: prNumber,
        prNumber,
        number: prNumber,
        merge_method: mergeMethod,
        ...(commitTitle ? { commit_title: commitTitle } : {}),
        ...(commitMessage ? { commit_message: commitMessage } : {}),
        ...(sha ? { sha } : {}),
      },
    });

    if (!mergeRes.ok) {
      const rawErr = mergeRes.errorMessage || mergeRes.errorCode || "merge_failed";
      const isPermissionErr = /403|forbidden|resource not accessible|permission|contents/i.test(
        `${mergeRes.errorCode ?? ""} ${rawErr}`,
      );
      const failSummary = isPermissionErr
        ? `合并 GitHub PR ${owner}/${repo} #${prNumber} 失败（权限不足）：${rawErr}。请在 GitHub App 设置中确认已开通「Contents: Read & Write」与「Pull requests: Read & Write」权限。`
        : `合并 GitHub PR ${owner}/${repo} #${prNumber} 失败（${mergeRes.errorCode ?? "merge_failed"}）：${rawErr}。`;
      return {
        applied: false,
        kind: "github_pr_merge",
        summary: failSummary,
      };
    }

    const mergeSha = asNonEmptyString(mergeRes.result?.sha);
    const effectiveScopeKey =
      scopeKey || buildGitHubScopeKey({ botId, owner, repo, resourceKind: "pr", number: prNumber });
    const prBinding =
      allBindings.find((b) => b.scopeKey === effectiveScopeKey) ??
      allBindings.find((b) => b.name === approval.payload.bindingName);
    let receiptId: string | undefined;
    let deliveryResults: WorldApprovalDeliveryResult[] | undefined;
    if (prBinding) {
      try {
        const r = await host.deliverOutbound({
          binding: prBinding,
          chatId: `${owner}/${repo}`,
          threadId: String(prNumber),
          text: `主人已批准合并请求，已通过 ${mergeMethod} 方式完成 PR #${prNumber} 合并${mergeSha ? `（Commit SHA: \`${mergeSha.slice(0, 12)}\`）` : ""}。`,
          markdown: true,
          lease: null,
          activitySummary: `已批准并合并 GitHub PR ${owner}/${repo} #${prNumber}`,
        });
        receiptId = r.id;
        deliveryResults = [
          {
            scopeKey: prBinding.scopeKey,
            chatLabel: prBinding.chatLabel,
            delivered: r.transportDelivered !== false,
            ...(r.transportDelivered === false && r.transportError ? { reason: r.transportError } : {}),
            receiptId: r.id,
          },
        ];
      } catch {
        // Best-effort PR notification
      }
    }
    return {
      applied: true,
      kind: "github_pr_merge",
      summary: `已批准并成功合并 GitHub PR ${owner}/${repo} #${prNumber}（方式：${mergeMethod}${mergeSha ? `，SHA: ${mergeSha.slice(0, 12)}` : ""}）。`,
      ...(receiptId ? { receiptId } : {}),
      ...(deliveryResults ? { deliveryResults } : {}),
    };
  }

  // file_send
  const scopeKey = approval.targetScopeKey ?? approval.sourceScopeKey;
  const binding =
    allBindings.find((b) => b.scopeKey === scopeKey) ??
    allBindings.find((b) => b.name === approval.payload.bindingName);
  if (!binding && !scopeKey) {
    return {
      applied: false,
      kind: "file_send",
      summary: "已批准，但缺少目标群信息，未发送文件。",
    };
  }
  const effectiveScopeKey = binding?.scopeKey ?? scopeKey!;
  const parsed = parseScopeKey(
    effectiveScopeKey,
    binding?.platform ?? "qq",
    binding?.botId ?? "default",
    binding?.chatKind ?? "group",
  );
  const filePath = asNonEmptyString(approval.payload.filePath);
  const fileName =
    asNonEmptyString(approval.payload.fileName) ??
    (filePath ? path.basename(filePath) : undefined);
  const rawKind = asNonEmptyString(approval.payload.fileKind ?? approval.payload.kind);
  const fileKind: "image" | "file" | "voice" =
    rawKind === "image" || rawKind === "voice" || rawKind === "file"
      ? rawKind
      : /\.(png|jpe?g|gif|webp|bmp)$/i.test(fileName ?? filePath ?? "")
        ? "image"
        : /\.(ogg|opus|mp3|wav|amr|m4a)$/i.test(fileName ?? filePath ?? "")
          ? "voice"
          : "file";
  const mimeType = asNonEmptyString(approval.payload.mimeType);
  const outboundAttachments: WorldTransportOutboundRequest["attachments"] = filePath
    ? [
        {
          kind: fileKind,
          filePath,
          ...(fileName ? { fileName } : {}),
          ...(mimeType ? { mimeType } : {}),
        },
      ]
    : undefined;

  const fileNote =
    fileName ?? asNonEmptyString(approval.payload.requestText) ?? approval.title;
  const effectiveBinding: WorldBindingRecord = binding ?? {
    name: "approved-file-send",
    scopeKey: effectiveScopeKey,
    sessionId: approval.sessionId ?? "approved",
    botId: parsed.botId,
    platform: parsed.platform,
    chatKind: parsed.chatKind,
    chatLabel: parsed.chatId,
    on: "mention",
    observe: false,
    back: "send",
    emit: "final",
    split: false,
    markdown: true,
    retainHistory: host.messagingHistory.getPolicy(effectiveScopeKey).retain,
    enabled: true,
    createdAt: new Date(host.now()).toISOString(),
    updatedAt: new Date(host.now()).toISOString(),
  };
  const receipt = await host.deliverOutbound({
    binding: effectiveBinding,
    chatId: parsed.chatId,
    threadId: parsed.threadId,
    text: `主人已批准文件发送请求，已投递：${fileNote}`,
    markdown: binding?.markdown ?? true,
    lease: null,
    ...(outboundAttachments ? { attachments: outboundAttachments } : {}),
    ...(outboundAttachments
      ? {
          activitySummary: `已批准并上传文件至 ${PLATFORM_LABELS[effectiveBinding.platform]}「${effectiveBinding.chatLabel}」：${fileNote}`,
        }
      : {}),
  });
  return {
    applied: true,
    kind: "file_send",
    summary:
      receipt.transportDelivered && receipt.attachments && receipt.attachments.length > 0
        ? `已批准并完成外部群聊文件上传与投递（${fileNote}）。`
        : "已批准并完成外部群聊文件投递。",
    receiptId: receipt.id,
  };
}

export async function resolveApprovalWithGuardUsingHost(
  host: InteractionsHost,
  id: string,
  input: {
    decision: "approved" | "rejected";
    resolvedBy: string;
    note?: string;
    viewVersion?: number;
    interactionId?: string;
  },
): Promise<WorldResolveGuardedOutcome> {
  const guarded: ResolveApprovalGuardedResult = host.worldState.resolveApprovalGuarded(id, input);
  if (guarded.status === "not_found") return { status: "not_found" };
  if (guarded.status === "duplicate") {
    return {
      status: "duplicate",
      approval: guarded.approval,
      ...(guarded.cachedEffect ? { effect: guarded.cachedEffect } : {}),
    };
  }
  if (guarded.status === "stale_view") return guarded;
  if (guarded.status === "already_resolved") return guarded;

  const effect = await executeApprovalWithHost(host, guarded.approval);
  if (input.interactionId) {
    host.worldState.recordInteractionReceipt(
      input.interactionId,
      guarded.approval.id,
      input.decision,
      effect,
    );
  }
  host.recordActivity({
    kind: "approval",
    status: guarded.approval.status === "approved" ? "ok" : "info",
    ...(guarded.approval.sourceScopeKey ? { scopeKey: guarded.approval.sourceScopeKey } : {}),
    ...(effect.newSessionId ?? guarded.approval.sessionId
      ? { sessionId: effect.newSessionId ?? guarded.approval.sessionId }
      : {}),
    summary: `审批已${guarded.approval.status === "approved" ? "批准" : "拒绝"}：${guarded.approval.title}`,
    detail: effect.summary,
  });
  await updateDispatchedApprovalCardsWithHost(host, guarded.approval, effect);
  return {
    status: "accepted",
    approval: guarded.approval,
    effect,
  };
}

export async function handleApprovalInteractionFrame(
  host: InteractionsHost,
  req: WorldIngestRequest,
  interaction: ParsedApprovalInteraction,
  nowMs: number,
): Promise<WorldIngestResult> {
  const existingApproval = host.worldState.findApproval(interaction.approvalId);
  const fallbackScope =
    interaction.scopeKey ??
    existingApproval?.sourceScopeKey ??
    `${req.platform}/${req.botId ?? "default"}`;

  if (interaction.isNativeButton) {
    const checkBotId =
      interaction.botId ??
      req.botId ??
      asNonEmptyString(existingApproval?.payload.botId) ??
      (fallbackScope.split("/")[1] || "default");
    const senderId = interaction.senderId?.trim();
    const controllers = listBotControllersFromState(host.worldState, req.platform, checkBotId);
    const isTrusted = senderId
      ? isTrustedControllerInState(host.worldState, req.platform, checkBotId, senderId)
      : false;
    const isDmOwner =
      interaction.chatKind === "private" &&
      Boolean(senderId) &&
      controllers.length === 0 &&
      host.worldState.listBindings().some((b) => {
        if (!b.enabled || b.platform !== req.platform || b.botId !== checkBotId || b.chatKind !== "private") {
          return false;
        }
        const parsedDm = parseScopeKey(b.scopeKey, b.platform, b.botId, "private");
        return parsedDm.chatId === senderId;
      });

    if (!isTrusted && !isDmOwner) {
      const denyMsg =
        "权限不足：仅获授权的可信主人或私聊主人可点击审批按钮，该审批仍保持待确认状态。";
      host.recordActivity({
        kind: "approval",
        status: "warning",
        platform: req.platform,
        scopeKey: fallbackScope,
        summary: `已拦截未授权审批按钮点击（${interaction.resolvedBy}）`,
        detail: denyMsg,
      });
      if (
        req.platform === "telegram" &&
        interaction.callbackQueryId &&
        host.transportSupervisor.getTransport("telegram", checkBotId)
      ) {
        void host.transportSupervisor
          .callAction("telegram", checkBotId, {
            scopeKey: fallbackScope,
            chatId: interaction.chatId ?? "0",
            chatKind: interaction.chatKind ?? "group",
            ...(interaction.threadId ? { threadId: interaction.threadId } : {}),
            action: "telegram.callback.answer",
            args: {
              callbackQueryId: interaction.callbackQueryId,
              text: denyMsg,
              showAlert: true,
            },
          })
          .catch(() => {});
      }
      return {
        outcome: "denied",
        reason: denyMsg,
        scopeKey: fallbackScope,
        eventId: interaction.interactionId,
        ...(existingApproval ? { approval: existingApproval } : {}),
      };
    }
  }

  const extraCard: TrackedApprovalCard | undefined =
    (req.platform === "telegram" || req.platform === "discord") &&
    interaction.cardMessageId &&
    interaction.chatId
      ? {
          platform: req.platform,
          botId: interaction.botId ?? req.botId ?? "default",
          scopeKey: fallbackScope,
          chatKind: interaction.chatKind ?? "private",
          chatId: interaction.chatId,
          ...(interaction.threadId ? { threadId: interaction.threadId } : {}),
          messageId: interaction.cardMessageId,
        }
      : undefined;
  if (extraCard) {
    const list = host.approvalCardMessages.get(interaction.approvalId) ?? [];
    if (
      !list.some(
        (c) =>
          c.platform === extraCard.platform &&
          c.botId === extraCard.botId &&
          c.chatId === extraCard.chatId &&
          c.messageId === extraCard.messageId,
      )
    ) {
      list.push(extraCard);
      host.approvalCardMessages.set(interaction.approvalId, list);
    }
  }

  const outcome = await resolveApprovalWithGuardUsingHost(host, interaction.approvalId, {
    decision: interaction.decision,
    resolvedBy: interaction.resolvedBy,
    ...(interaction.note ? { note: interaction.note } : {}),
    ...(interaction.viewVersion !== undefined ? { viewVersion: interaction.viewVersion } : {}),
    interactionId: interaction.interactionId,
  });
  const resolvedFallbackScope =
    interaction.scopeKey ??
    (outcome.status !== "not_found" ? outcome.approval.sourceScopeKey : undefined) ??
    `${req.platform}/${req.botId ?? "default"}`;

  if (outcome.status === "not_found") {
    return {
      outcome: "conflict",
      conflictCode: "not_found",
      reason: "未找到对应的审批请求。",
      scopeKey: resolvedFallbackScope,
      eventId: interaction.interactionId,
    };
  }
  if (outcome.status === "duplicate") {
    return {
      outcome: "duplicate",
      duplicate: true,
      reason: "重复交互已幂等返回上次处理结果，未重复执行副作用。",
      scopeKey: resolvedFallbackScope,
      eventId: interaction.interactionId,
      approval: outcome.approval,
      ...(outcome.effect ? { effect: outcome.effect } : {}),
    };
  }
  if (outcome.status === "stale_view" || outcome.status === "already_resolved") {
    return {
      outcome: "conflict",
      conflictCode: outcome.status,
      reason: outcome.reason,
      scopeKey: resolvedFallbackScope,
      eventId: interaction.interactionId,
      approval: outcome.approval,
    };
  }
  host.bumpInbound(nowMs);
  return {
    outcome: "approval_resolved",
    scopeKey: resolvedFallbackScope,
    eventId: interaction.interactionId,
    approval: outcome.approval,
    effect: outcome.effect,
  };
}

// ---- Generic Interactive Questions (`world_ask_user`) ----

export function listQuestionsFromState(
  worldState: WorldState,
  filter?: { scopeKey?: string; status?: WorldQuestionStatus },
): WorldQuestionRecord[] {
  return worldState.listQuestions(filter);
}

export async function askUserWithHost(
  host: InteractionsHost,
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
    throw new WorldControllerError(
      400,
      "invalid_question_options",
      "交互式提问必须提供 2 至 4 个选项。",
    );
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
    if (usedIds.has(id)) {
      id = `opt${idx + 1}`;
    }
    usedIds.add(id);
    const description =
      typeof raw?.description === "string" && raw.description.trim()
        ? raw.description.trim()
        : undefined;
    return {
      id,
      label,
      ...(description ? { description } : {}),
    };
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
  const nowMs = host.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + timeoutSec * 1000).toISOString();
  const id = `q_${randomUUID().slice(0, 8)}`;

  const parsed = parseScopeKey(scopeKey, firstSeg);
  const existingBinding = prioritizeExactPassThroughBindings(
    host.worldState,
    host.worldState.listBindings().filter((b) => b.enabled && b.scopeKey === scopeKey),
  )[0];
  const discovered = host.worldState
    .listDiscoveredScopes()
    .find((d) => d.scopeKey === scopeKey);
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
    retainHistory: host.messagingHistory.getPolicy(scopeKey).retain,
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

  const receipt = await host.deliverOutbound({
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
  const saved = host.worldState.upsertQuestion({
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
  host: InteractionsHost,
  questionId: string,
  args: WorldAnswerQuestionArgs,
): Promise<WorldAnswerQuestionResult> {
  const q = host.worldState.findQuestion(questionId.trim());
  if (!q) {
    return {
      ok: false,
      status: "not_found",
      summary: `未找到编号为「${questionId}」的交互式提问。`,
      reason: `未找到编号为「${questionId}」的交互式提问。`,
    };
  }

  if (q.status === "answered") {
    const summary = `该提问已由 ${q.answeredBy ?? "用户"} 作答（选择：${q.answerText ?? q.selectedOptionId ?? ""}），本次重复操作已幂等忽略。`;
    return {
      ok: true,
      duplicate: true,
      status: "duplicate",
      question: q,
      summary,
    };
  }

  if (q.status === "expired" || q.status === "cancelled") {
    const reason = q.status === "expired" ? "该提问已过期，无法继续作答。" : "该提问已取消。";
    return {
      ok: false,
      status: q.status,
      question: q,
      summary: reason,
      reason,
    };
  }

  const nowMs = host.now();
  const expiresMs = Date.parse(q.expiresAt);
  if (Number.isFinite(expiresMs) && nowMs > expiresMs) {
    const expired = host.worldState.upsertQuestion({
      ...q,
      status: "expired",
      updatedAt: new Date(nowMs).toISOString(),
    });
    const reason = "该提问已超过有效作答时间，已自动标记为过期。";
    return {
      ok: false,
      status: "expired",
      question: expired,
      summary: reason,
      reason,
    };
  }

  const isLocalDesktop = args.answeredBy === "local_desktop";
  const firstSeg = q.scopeKey.split("/")[0];
  const parsedScope = isWorldPlatform(firstSeg) ? parseScopeKey(q.scopeKey, firstSeg) : null;
  if (!isLocalDesktop && q.allowedSenderIds && q.allowedSenderIds.length > 0) {
    const callerId = args.senderId?.trim() || args.answeredBy.trim();
    const isTrusted =
      parsedScope && callerId
        ? isTrustedControllerInState(host.worldState, parsedScope.platform, parsedScope.botId, callerId)
        : false;
    const isAllowedSender = callerId !== "" && q.allowedSenderIds.includes(callerId);
    if (!isTrusted && !isAllowedSender) {
      const reason =
        "权限不足：您不在该提问的允许作答名单中，仅指定用户或获授权的可信主人可以作答。";
      host.recordActivity({
        kind: "action",
        status: "warning",
        ...(parsedScope ? { platform: parsedScope.platform } : {}),
        scopeKey: q.scopeKey,
        ...(q.sessionId ? { sessionId: q.sessionId } : {}),
        summary: `已拦截未授权的交互式提问作答（${args.answeredBy}）`,
        detail: reason,
      });
      return {
        ok: false,
        status: "unauthorized",
        question: q,
        summary: reason,
        reason,
      };
    }
  }

  const matched = matchQuestionOption(q.options, {
    ...(args.optionId !== undefined ? { optionId: args.optionId } : {}),
    ...(args.text !== undefined ? { text: args.text } : {}),
  });
  if (!matched) {
    const hint = q.options.map((o, i) => `${i + 1}. ${o.label}`).join(" / ");
    const reason = `无效选项，请选择有效编号或选项名称：${hint}`;
    return {
      ok: false,
      status: "invalid_option",
      question: q,
      summary: reason,
      reason,
    };
  }

  const updated = host.worldState.upsertQuestion({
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
    host.transportSupervisor.getTransport(parsedScope.platform, parsedScope.botId)
  ) {
    const editAction =
      parsedScope.platform === "telegram" ? "telegram.message.edit" : "discord.message.edit";
    try {
      await host.transportSupervisor.callAction(parsedScope.platform, parsedScope.botId, {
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
      host.log(
        `[world] failed to freeze question card (${updated.id}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  host.recordActivity({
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
    const matchedBinding = host.worldState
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
      const deliveryRec = host.createDeliveryRecord(matchedBinding, eventId, syntheticReq);
      continuedSession = true;
      void host
        .dispatchToSession(
          matchedBinding,
          syntheticFrame,
          answerRecords,
          null,
          deliveryRec,
          syntheticReq,
        )
        .catch((err: unknown) => {
          host.log(
            `[world] question continuation dispatch failed (${updated.id}): ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    } else {
      try {
        await host.runner.startTask(updated.sessionId, answerRecords, { queueIfBusy: true });
        continuedSession = true;
      } catch (err) {
        host.log(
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
  host: InteractionsHost,
  req: WorldIngestRequest,
  questionCb: ParsedQuestionCallback,
  nowMs: number,
): Promise<WorldIngestResult> {
  const existingQ = host.worldState.findQuestion(questionCb.questionId);
  const resolvedScope =
    questionCb.scopeKey ?? existingQ?.scopeKey ?? `${req.platform}/${questionCb.botId}`;
  const answerRes = await answerQuestionWithHost(host, questionCb.questionId, {
    optionId: questionCb.optionId,
    answeredBy: questionCb.senderLabel || questionCb.senderId || `${req.platform}_user`,
    ...(questionCb.senderId ? { senderId: questionCb.senderId } : {}),
    interactionId: questionCb.interactionId,
  });

  if (
    req.platform === "telegram" &&
    questionCb.callbackQueryId &&
    host.transportSupervisor.getTransport("telegram", questionCb.botId)
  ) {
    void host.transportSupervisor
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
  host.bumpInbound(nowMs);
  return {
    outcome: "observed",
    reason: "question_answered",
    scopeKey: resolvedScope,
    eventId: questionCb.interactionId,
    ...(answerRes.question?.sessionId ? { sessionId: answerRes.question.sessionId } : {}),
  };
}
