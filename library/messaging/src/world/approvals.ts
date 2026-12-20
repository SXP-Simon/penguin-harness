/**
 * World 3-Tier Trusted Identity, Security Settings, Approvals & Native IM Approval Cards.
 *
 * Responsibilities:
 * - Narrow `ApprovalsPort` containing ONLY fields/callbacks required by approvals & trust settings
 * - 3-tier trusted identity resolution, controller grant/revoke, security/progress/granularity settings,
 *   and recent speaker listing
 * - Approval creation (`cross_group_share`, `group_reopen`, `file_send`, `github_pr_merge`, natural intent)
 * - Guarded resolution (`resolveApprovalWithGuardUsingHost`) & side-effect executors (`executeApprovalWithHost`)
 * - Native IM approval card delivery & post-resolution card freeze (Telegram/Discord)
 *
 * ZERO imports from `../world-live-controller.js` or `./questions.js`.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { MessagingHistory, WorldState } from "../messaging.js";
import type { ResolveApprovalGuardedResult } from "../repos/world-state.js";
import type {
  WorldTransportOutboundRequest,
  WorldTransportSupervisor,
} from "../world-transports/index.js";
import {
  buildGitHubScopeKey,
  parseGitHubScopePath,
  type WorldActivityEntry,
  type WorldApprovalDeliveryResult,
  type WorldApprovalEffect,
  type WorldApprovalRecord,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldOutboundButton,
  type WorldOutboxReceipt,
  type WorldPlatform,
} from "../world-vocabulary.js";
import {
  buildGitHubMergeConflictRebasePrompt,
  executeGitHubPrMerge,
} from "./approval-github-merge.js";
import {
  getAccountTurnProgressModeFromState,
  getMemberToolPolicyFromState,
  grantAccountControllerWithHost,
  isTrustedControllerInState,
  listBotControllersFromState,
  listBotRecentSpeakersWithHost,
  revokeAccountControllerWithHost,
  setAccountMemberToolPolicyWithHost,
  setAccountSecuritySettingsWithHost,
  setAccountSessionGranularityWithHost,
  setAccountTurnProgressModeWithHost,
  type AccountSettingsPort,
} from "./proactive-ops.js";
import {
  asNonEmptyString,
  isRecord,
  isWorldPlatform,
  parseScopeKey,
  PLATFORM_LABELS,
  WorldControllerError,
  type ActivityRecordInput,
  type DeliverOutboundArgs,
  type NormalizedFrame,
  type WorldIngestRequest,
  type WorldIngestResult,
} from "./runtime-bridge.js";

export {
  getAccountTurnProgressModeFromState,
  getMemberToolPolicyFromState,
  grantAccountControllerWithHost,
  isTrustedControllerInState,
  listBotControllersFromState,
  listBotRecentSpeakersWithHost,
  revokeAccountControllerWithHost,
  setAccountMemberToolPolicyWithHost,
  setAccountSecuritySettingsWithHost,
  setAccountSessionGranularityWithHost,
  setAccountTurnProgressModeWithHost,
  type AccountSettingsPort,
};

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
  | { status: "duplicate"; approval: WorldApprovalRecord; effect?: WorldApprovalEffect }
  | { status: "stale_view"; approval: WorldApprovalRecord; currentViewVersion: number; reason: string }
  | { status: "already_resolved"; approval: WorldApprovalRecord; reason: string }
  | { status: "accepted"; approval: WorldApprovalRecord; effect: WorldApprovalEffect };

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

// ---- Narrow Port ----

export interface ApprovalsPort {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  transportSupervisor: WorldTransportSupervisor;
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
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
  bumpInbound: (nowMs: number) => void;
  /** Optional best-effort hook to auto-dispatch a rebase prompt to an associated Worker Session on 405/409 merge conflict. */
  dispatchWorkerRebase?: (args: {
    sessionId: string;
    scopeKey: string;
    prompt: string;
    owner: string;
    repo: string;
    prNumber: number;
    branch?: string;
  }) => Promise<boolean> | boolean;
}

export { buildGitHubMergeConflictRebasePrompt };

// ---- Internal Shared Helpers ----

const APPROVAL_CALLBACK_RE = /^(?:world_appr:)?(approve|reject|confirm):([A-Za-z0-9_-]+)(?::v(\d+))?$/i;

function parseDecisionValue(raw: unknown): "approved" | "rejected" | null {
  if (raw === "approve" || raw === "approved" || raw === "confirm") return "approved";
  if (raw === "reject" || raw === "rejected" || raw === "deny") return "rejected";
  return null;
}

function findPreferredScopeBinding(
  allBindings: readonly WorldBindingRecord[],
  scopeKey: string,
): WorldBindingRecord | undefined {
  return (
    allBindings.find((b) => b.enabled && b.scopeKey === scopeKey) ??
    allBindings.find((b) => b.scopeKey === scopeKey)
  );
}

function trackApprovalCardMessage(
  map: Map<string, TrackedApprovalCard[]>,
  approvalId: string,
  card: TrackedApprovalCard,
): void {
  const list = map.get(approvalId) ?? [];
  const exists = list.some(
    (c) =>
      c.platform === card.platform &&
      c.botId === card.botId &&
      c.chatId === card.chatId &&
      c.messageId === card.messageId,
  );
  if (!exists) {
    list.push(card);
    map.set(approvalId, list);
  }
}

function formatGroupNotifyFailure(transportError: string | undefined, kind: "reopen" | "share"): string {
  if (/主动消息|主动在群聊内发言|proactive/i.test(transportError ?? "")) {
    return kind === "reopen"
      ? "该群未开启 QQ 群主动发言开关，未发送进群通知（新会话已生效，不影响在群里 @ 机器人正常聊天）"
      : "未开启 QQ 群主动发言开关，未发送进群通知（共享已生效，不影响在群里 @ 机器人正常聊天）";
  }
  return transportError ?? (kind === "reopen" ? "群通知未能实时送达（新会话已生效）" : "未能实时送达进群通知（共享已生效）");
}

// ---- Pure Parsers & Intent Detection ----

export function extractApprovalInteraction(req: WorldIngestRequest): ParsedApprovalInteraction | null {
  const { frame, platform } = req;

  if (frame.type === "interaction.created") {
    const approvalId = asNonEmptyString(frame.approvalId);
    const decision = parseDecisionValue(frame.decision ?? frame.action);
    if (!approvalId || !decision) return null;
    const vvRaw = frame.viewVersion;
    const viewVersion = typeof vvRaw === "number" && Number.isFinite(vvRaw) ? Math.floor(vvRaw) : undefined;
    const senderId = asNonEmptyString(frame.senderId) ?? asNonEmptyString(frame.operatorId);
    const resolvedBy = asNonEmptyString(frame.senderLabel) ?? asNonEmptyString(frame.sender) ?? senderId ?? "platform_user";
    const note = asNonEmptyString(frame.note);
    return {
      interactionId: asNonEmptyString(frame.interactionId) ?? asNonEmptyString(req.interactionId) ?? `int_${randomUUID().slice(0, 12)}`,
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
    const cbMatch = APPROVAL_CALLBACK_RE.exec(asNonEmptyString(cq.data) ?? "");
    if (!cbMatch) return null;
    const decision = parseDecisionValue(cbMatch[1]!.toLowerCase());
    const approvalId = cbMatch[2]!;
    const viewVersion = cbMatch[3] ? Number(cbMatch[3]) : undefined;
    if (!approvalId || !decision) return null;

    const from = isRecord(cq.from) ? cq.from : {};
    const senderId = from.id != null ? String(from.id) : undefined;
    const resolvedBy = asNonEmptyString(from.first_name) ?? asNonEmptyString(from.username) ?? senderId ?? "telegram_user";
    const msg = isRecord(cq.message) ? cq.message : {};
    const chat = isRecord(msg.chat) ? msg.chat : {};
    const chatKind: WorldChatKind = chat.type === "private" ? "private" : "group";
    const chatId = chat.id != null ? String(chat.id) : undefined;
    const threadId = msg.message_thread_id != null ? String(msg.message_thread_id) : undefined;
    const cardMessageId = msg.message_id != null ? String(msg.message_id) : undefined;
    const callbackQueryId = cq.id != null ? String(cq.id) : undefined;
    const botId = req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
    const scopeKey =
      req.scopeKey ??
      (chatId
        ? threadId
          ? `telegram/${botId}/${chatKind}/${chatId}/topic/${threadId}`
          : `telegram/${botId}/${chatKind}/${chatId}`
        : undefined);
    return {
      interactionId: callbackQueryId ?? asNonEmptyString(req.interactionId) ?? `tg_cb_${randomUUID().slice(0, 10)}`,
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
    const cidMatch = APPROVAL_CALLBACK_RE.exec(customId);
    if (cidMatch) {
      decision = decision ?? parseDecisionValue(cidMatch[1]!.toLowerCase());
      approvalId = approvalId ?? cidMatch[2]!;
      if (viewVersion === undefined && cidMatch[3]) viewVersion = Number(cidMatch[3]);
    }
    if (!approvalId || !decision) return null;
    const actor = isRecord(d.member) && isRecord(d.member.user) ? d.member.user : isRecord(d.user) ? d.user : {};
    const senderId = actor.id != null ? String(actor.id) : undefined;
    const resolvedBy = asNonEmptyString(actor.username) ?? senderId ?? "discord_user";
    const chatKind: WorldChatKind = d.guild_id != null ? "group" : "private";
    const chatId = d.channel_id != null ? String(d.channel_id) : undefined;
    const threadId = d.thread_id != null ? String(d.thread_id) : undefined;
    const msg = isRecord(d.message) ? d.message : null;
    const cardMessageId = msg?.id != null ? String(msg.id) : undefined;
    const botId = req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
    const scopeKey =
      req.scopeKey ??
      (chatId
        ? threadId
          ? `discord/${botId}/${chatKind}/${chatId}/thread/${threadId}`
          : `discord/${botId}/${chatKind}/${chatId}`
        : undefined);
    return {
      interactionId: asNonEmptyString(d.id) ?? asNonEmptyString(req.interactionId) ?? `dc_int_${randomUUID().slice(0, 10)}`,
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
    const value = isRecord(event.action) && isRecord(event.action.value) ? event.action.value : null;
    if (value && (header.event_type === "card.action.trigger" || value.approvalId)) {
      const approvalId = asNonEmptyString(value.approvalId);
      const decision = parseDecisionValue(value.decision ?? value.action);
      if (!approvalId || !decision) return null;
      const vvRaw = value.viewVersion;
      const viewVersion = typeof vvRaw === "number" && Number.isFinite(vvRaw) ? Math.floor(vvRaw) : undefined;
      const operator = isRecord(event.operator) ? event.operator : {};
      const resolvedBy = asNonEmptyString(operator.open_id) ?? asNonEmptyString(operator.user_id) ?? "feishu_user";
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

export function detectApprovalIntent(
  text: string,
  chatKind: WorldChatKind,
  isNewCommand: boolean,
  authorizedReopen: boolean,
): "group_reopen" | "cross_group_share" | "file_send" | null {
  if (isNewCommand && chatKind === "group" && !authorizedReopen) return "group_reopen";
  if (/申请共享|跨群共享|请让.*共享会话|一起共享会话|同步到.*群/.test(text)) return "cross_group_share";
  if (/申请发送文件|发送文件到|请把.*发到本群|把.*文件.*发到|发送附件/.test(text)) return "file_send";
  if (
    chatKind === "group" &&
    /请求重开授权|申请重开|重开会话|我们重新开个对话|重新开个对话|重新开一个会话|开启新会话/.test(text)
  ) {
    return "group_reopen";
  }
  return null;
}

// ---- Native IM Approval Card Delivery & Freeze ----

export function resolveAutoApprovalCardTargetScope(
  port: Pick<ApprovalsPort, "worldState" | "transportSupervisor">,
  approval: WorldApprovalRecord,
): string | null {
  const payloadPlatform = isWorldPlatform(approval.payload.platform) ? approval.payload.platform : undefined;
  const payloadBotId = asNonEmptyString(approval.payload.botId);
  const sourceParsed = approval.sourceScopeKey
    ? parseScopeKey(approval.sourceScopeKey, payloadPlatform ?? "qq", payloadBotId ?? "default")
    : null;
  const preferredPlatform = payloadPlatform ?? sourceParsed?.platform;
  const preferredBotId = payloadBotId ?? sourceParsed?.botId;

  const allBindings = port.worldState.listBindings();
  const candidateBots: Array<{ platform: "telegram" | "discord"; botId: string }> = [];
  if ((preferredPlatform === "telegram" || preferredPlatform === "discord") && preferredBotId) {
    candidateBots.push({ platform: preferredPlatform, botId: preferredBotId });
  }
  for (const acc of port.worldState.listAccounts().filter((a) => a.enabled)) {
    if (acc.platform !== "telegram" && acc.platform !== "discord") continue;
    if (!candidateBots.some((b) => b.platform === acc.platform && b.botId === acc.botId)) {
      candidateBots.push({ platform: acc.platform, botId: acc.botId });
    }
  }

  for (const bot of candidateBots) {
    const controllers = listBotControllersFromState(port.worldState, bot.platform, bot.botId);
    if (controllers.length === 0) continue;

    for (const ctrl of controllers) {
      if (ctrl.sourceScopeKey) {
        const parsed = parseScopeKey(ctrl.sourceScopeKey, bot.platform, bot.botId);
        if ((parsed.platform === "telegram" || parsed.platform === "discord") && parsed.chatKind === "private") {
          return ctrl.sourceScopeKey;
        }
      }
    }

    const dmBinding = allBindings.find((b) => {
      if (!b.enabled || b.platform !== bot.platform || b.botId !== bot.botId || b.chatKind !== "private") return false;
      const parsed = parseScopeKey(b.scopeKey, b.platform, b.botId, "private");
      return controllers.some((c) => c.senderId === parsed.chatId);
    });
    if (dmBinding) return dmBinding.scopeKey;

    if (bot.platform === "telegram" && port.transportSupervisor.getTransport("telegram", bot.botId)) {
      const numericCtrl = controllers.find((c) => /^-?\d+$/.test(c.senderId.trim()));
      if (numericCtrl) return `telegram/${bot.botId}/private/${numericCtrl.senderId.trim()}`;
    }
  }
  return null;
}

export async function dispatchNativeApprovalCardWithHost(
  port: Pick<
    ApprovalsPort,
    "worldState" | "messagingHistory" | "transportSupervisor" | "approvalCardMessages" | "now" | "deliverOutbound"
  >,
  approval: WorldApprovalRecord,
  opts?: { targetScopeKey?: string },
): Promise<WorldNativeApprovalCardResult> {
  const targetScopeKey = opts?.targetScopeKey?.trim() || resolveAutoApprovalCardTargetScope(port, approval);
  if (!targetScopeKey) {
    return { ok: false, dispatched: false, reason: "未找到可用的 Telegram 或 Discord 私聊/目标空间，无法发送原生交互审批卡片。" };
  }
  const firstSeg = targetScopeKey.split("/")[0];
  if (firstSeg !== "telegram" && firstSeg !== "discord") {
    return { ok: false, dispatched: false, scopeKey: targetScopeKey, reason: `原生交互审批按钮卡片仅支持 Telegram 或 Discord 空间（当前目标：${targetScopeKey}）。` };
  }

  const parsed = parseScopeKey(targetScopeKey, firstSeg);
  const existingBinding = port.worldState.listBindings().find((b) => b.enabled && b.scopeKey === targetScopeKey);
  const nowIso = new Date(port.now()).toISOString();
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
    retainHistory: port.messagingHistory.getPolicy(targetScopeKey).retain,
    allowProactiveTool: true,
    syncDesktopOutput: false,
    enabled: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const version = approval.viewVersion ?? 1;
  const buttons: WorldOutboundButton[][] = [
    [
      { label: "✅ 批准", callbackData: `world_appr:approve:${approval.id}:v${version}`, style: "success" },
      { label: "❌ 拒绝", callbackData: `world_appr:reject:${approval.id}:v${version}`, style: "danger" },
    ],
  ];
  const cardText = [
    `🔐 本机审批确认（${approval.kindLabel} · v${version}）`,
    `标题：${approval.title}`,
    `摘要：${approval.summary}`,
    `影响：${approval.impact}`,
    `审批编号：${approval.id}`,
  ].join("\n");

  const receipt = await port.deliverOutbound({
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
    trackApprovalCardMessage(port.approvalCardMessages, approval.id, {
      platform: firstSeg,
      botId: parsed.botId,
      scopeKey: targetScopeKey,
      chatKind: parsed.chatKind,
      chatId: parsed.chatId,
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      messageId: receipt.remoteMessageId,
    });
  }
  return { ok: true, dispatched: true, scopeKey: targetScopeKey, platform: parsed.platform, ...(receipt.remoteMessageId ? { messageId: receipt.remoteMessageId } : {}), receipt, reason: "已推送原生交互审批卡片。" };
}

export async function maybeAutoDispatchApprovalCardWithHost(
  port: Pick<
    ApprovalsPort,
    "worldState" | "messagingHistory" | "transportSupervisor" | "approvalCardMessages" | "now" | "log" | "deliverOutbound"
  >,
  approval: WorldApprovalRecord,
): Promise<void> {
  if (approval.status !== "pending") return;
  const targetScopeKey = resolveAutoApprovalCardTargetScope(port, approval);
  if (!targetScopeKey) return;
  const firstSeg = targetScopeKey.split("/")[0];
  if (firstSeg !== "telegram" && firstSeg !== "discord") return;
  const parsed = parseScopeKey(targetScopeKey, firstSeg);
  if (!port.transportSupervisor.getTransport(firstSeg, parsed.botId)) return;
  try {
    await dispatchNativeApprovalCardWithHost(port, approval, { targetScopeKey });
  } catch (err) {
    port.log(
      `[world] auto approval card dispatch failed for ${approval.id}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function updateDispatchedApprovalCardsWithHost(
  port: Pick<ApprovalsPort, "transportSupervisor" | "approvalCardMessages" | "log">,
  approval: WorldApprovalRecord,
  effect: WorldApprovalEffect | undefined,
  extraCard?: TrackedApprovalCard,
): Promise<void> {
  if (extraCard) trackApprovalCardMessage(port.approvalCardMessages, approval.id, extraCard);
  const tracked = [...(port.approvalCardMessages.get(approval.id) ?? [])];
  if (tracked.length === 0) return;

  const updatedText = [
    approval.status === "approved" ? `✅ 已批准：${approval.title}` : `❌ 已拒绝：${approval.title}`,
    ...(approval.resolvedBy ? [`处理人：${approval.resolvedBy}`] : []),
    ...(effect?.summary ? [`结果：${effect.summary}`] : []),
    `审批编号：${approval.id}（v${approval.viewVersion ?? 1}）`,
  ].join("\n");

  for (const card of tracked) {
    if (!port.transportSupervisor.getTransport(card.platform, card.botId)) continue;
    try {
      await port.transportSupervisor.callAction(card.platform, card.botId, {
        scopeKey: card.scopeKey,
        chatId: card.chatId,
        chatKind: card.chatKind,
        ...(card.threadId ? { threadId: card.threadId } : {}),
        action: card.platform === "telegram" ? "telegram.message.edit" : "discord.message.edit",
        args: { messageId: card.messageId, text: updatedText, clearButtons: true },
        eventId: card.messageId,
      });
    } catch (err) {
      port.log(
        `[world] failed to edit approval card (${card.platform}:${card.messageId}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  port.approvalCardMessages.delete(approval.id);
}

// ---- Approval Request Creators ----

function recordAndNotifyApproval(
  port: ApprovalsPort,
  approval: WorldApprovalRecord,
  activity: Omit<ActivityRecordInput, "kind" | "status" | "detail">,
): WorldApprovalRecord {
  port.recordActivity({ kind: "approval", status: "warning", ...activity, detail: approval.summary });
  void maybeAutoDispatchApprovalCardWithHost(port, approval);
  return approval;
}

export function requestCrossGroupShareWithHost(
  port: ApprovalsPort,
  sourceScopeKey: string,
  opts: WorldRequestCrossGroupShareOptions = {},
): WorldRequestCrossGroupShareResult {
  const allBindings = port.worldState.listBindings();
  const sourceBinding = findPreferredScopeBinding(allBindings, sourceScopeKey);
  if (!sourceBinding) {
    throw new WorldControllerError(404, "world_scope_not_bound", "未找到该群聊的挂载记录，请先为它关联对话。");
  }
  if (sourceBinding.chatKind !== "group") {
    throw new WorldControllerError(400, "world_private_share_forbidden", "私聊会话严格隔离，不允许参与跨群共享。");
  }

  const explicitTargetKey = opts.targetScopeKey?.trim();
  let targetBinding: WorldBindingRecord | undefined;
  if (explicitTargetKey) {
    if (explicitTargetKey === sourceScopeKey) {
      throw new WorldControllerError(400, "world_same_scope_share", "源群与目标群不能是同一个群聊。");
    }
    targetBinding = findPreferredScopeBinding(allBindings, explicitTargetKey);
    if (!targetBinding) {
      throw new WorldControllerError(404, "world_target_scope_not_found", "未找到目标群聊的挂载记录，请先为目标群关联对话。");
    }
    if (targetBinding.chatKind !== "group") {
      throw new WorldControllerError(400, "world_private_share_forbidden", "目标聊天为私聊，私聊会话绝不参与跨群共享。");
    }
  } else {
    const otherGroups = allBindings.filter((b) => b.enabled && b.chatKind === "group" && b.scopeKey !== sourceScopeKey);
    targetBinding =
      otherGroups.find((b) => b.platform === sourceBinding.platform && b.botId === sourceBinding.botId) ?? otherGroups[0];
  }

  const approval = port.worldState.createApproval({
    kind: "cross_group_share",
    title: targetBinding ? `跨群共享会话授权：${sourceBinding.chatLabel} ↔ ${targetBinding.chatLabel}` : "跨群共享会话授权",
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
  recordAndNotifyApproval(port, approval, {
    platform: sourceBinding.platform,
    scopeKey: sourceBinding.scopeKey,
    chatLabel: sourceBinding.chatLabel,
    sessionId: sourceBinding.sessionId,
    summary: targetBinding
      ? `已发起跨群共享审批：「${sourceBinding.chatLabel}」↔「${targetBinding.chatLabel}」`
      : `已发起跨群共享审批：「${sourceBinding.chatLabel}」`,
  });
  return { approval };
}

export function requestGroupReopenApprovalWithHost(
  port: ApprovalsPort,
  scopeKey: string,
  opts: WorldRequestGroupReopenOptions = {},
): WorldApprovalRequestResult {
  const binding = findPreferredScopeBinding(port.worldState.listBindings(), scopeKey);
  if (!binding) {
    throw new WorldControllerError(404, "world_scope_not_bound", "未找到该群聊的挂载记录，请先为它关联对话。");
  }
  if (binding.chatKind !== "group") {
    throw new WorldControllerError(400, "world_private_reopen_no_approval", "私聊会话无需群聊重开审批，可直接重开对话。");
  }

  const parsed = parseScopeKey(binding.scopeKey, binding.platform, binding.botId, binding.chatKind);
  const reason = opts.reason?.trim();
  const approval = port.worldState.createApproval({
    kind: "group_reopen",
    title: `单群重开会话授权：${binding.chatLabel}`,
    summary: reason ? `「${binding.chatLabel}」请求重开新会话：${reason}` : `请求为「${binding.chatLabel}」创建全新会话并切换挂载。`,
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
  recordAndNotifyApproval(port, approval, {
    platform: binding.platform,
    scopeKey: binding.scopeKey,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    summary: `已发起单群重开审批：「${binding.chatLabel}」`,
  });
  return { approval };
}

export function requestFileSendApprovalWithHost(
  port: ApprovalsPort,
  scopeKey: string,
  opts: WorldRequestFileSendOptions = {},
): WorldApprovalRequestResult {
  const binding = findPreferredScopeBinding(port.worldState.listBindings(), scopeKey);
  if (!binding) {
    throw new WorldControllerError(404, "world_scope_not_bound", "未找到该空间的挂载记录，请先为它关联对话。");
  }

  const parsed = parseScopeKey(binding.scopeKey, binding.platform, binding.botId, binding.chatKind);
  const summaryText = opts.summary?.trim();
  const reasonText = opts.reason?.trim();
  const detailText = summaryText && reasonText ? `${summaryText}（${reasonText}）` : summaryText || reasonText;
  const approval = port.worldState.createApproval({
    kind: "file_send",
    title: `外部文件发送确认：${binding.chatLabel}`,
    summary: detailText ? `请求向「${binding.chatLabel}」发送文件或资料：${detailText}` : `请求向「${binding.chatLabel}」发送文件或资料。`,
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
      ...(summaryText ? { requestText: summaryText } : reasonText ? { requestText: reasonText } : {}),
      ...(reasonText ? { reason: reasonText } : {}),
      ...(opts.filePath?.trim() ? { filePath: opts.filePath.trim() } : {}),
      ...(opts.fileName?.trim() ? { fileName: opts.fileName.trim() } : {}),
      ...(opts.mimeType?.trim() ? { mimeType: opts.mimeType.trim() } : {}),
      ...(opts.fileKind ? { fileKind: opts.fileKind } : {}),
    },
  });
  recordAndNotifyApproval(port, approval, {
    platform: binding.platform,
    scopeKey: binding.scopeKey,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    summary: `已发起文件发送审批：「${binding.chatLabel}」`,
  });
  return { approval };
}

export function requestGitHubPrMergeWithHost(
  port: ApprovalsPort,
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
  const binding = findPreferredScopeBinding(port.worldState.listBindings(), trimmedScope);
  const mergeMethod: "merge" | "squash" | "rebase" =
    opts.mergeMethod === "squash" || opts.mergeMethod === "rebase" ? opts.mergeMethod : "merge";
  const commitTitle = opts.commitTitle?.trim();
  const commitMessage = opts.commitMessage?.trim();
  const sha = opts.sha?.trim();
  const reason = opts.reason?.trim();
  const prLabel = `${ghParsed.owner}/${ghParsed.repo} #${ghParsed.number}`;

  const approval = port.worldState.createApproval({
    kind: "github_pr_merge",
    title: `合并 GitHub PR：${prLabel}`,
    summary: reason ? `请求使用 ${mergeMethod} 方式合并 PR ${prLabel}：${reason}` : `请求使用 ${mergeMethod} 方式合并 PR ${prLabel}。`,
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
  recordAndNotifyApproval(port, approval, {
    platform: "github",
    scopeKey: trimmedScope,
    chatLabel: binding?.chatLabel ?? `${prLabel} (PR)`,
    ...(binding?.sessionId ? { sessionId: binding.sessionId } : {}),
    summary: `已发起 GitHub PR 合并审批：${prLabel}（${mergeMethod}）`,
  });
  return { approval };
}

export function createNaturalApprovalWithHost(
  port: ApprovalsPort,
  kind: "group_reopen" | "cross_group_share" | "file_send",
  binding: WorldBindingRecord,
  frame: NormalizedFrame,
): WorldApprovalRecord {
  const preview = frame.text.slice(0, 140) || "（控制指令）";
  const requestedBy = frame.senderLabel || frame.senderId;
  const commonPayload = {
    platform: binding.platform,
    botId: binding.botId,
    chatId: frame.chatId,
    ...(frame.threadId ? { threadId: frame.threadId } : {}),
    eventId: frame.eventId,
  };

  let approval: WorldApprovalRecord;
  if (kind === "group_reopen") {
    approval = port.worldState.createApproval({
      kind: "group_reopen",
      title: "单群重开会话授权",
      summary: `「${binding.chatLabel}」收到重开新会话请求：${preview}`,
      impact: `批准后将为「${binding.chatLabel}」创建全新 Penguin 会话并切换挂载，原有会话与历史记录将完整保留。`,
      sourceScopeKey: binding.scopeKey,
      sessionId: binding.sessionId,
      requestedBy,
      payload: { bindingName: binding.name, ...commonPayload },
    });
  } else if (kind === "cross_group_share") {
    const otherGroups = port.worldState
      .listBindings()
      .filter((b) => b.enabled && b.chatKind === "group" && b.scopeKey !== binding.scopeKey);
    const targetBinding =
      otherGroups.find((b) => frame.text.includes(b.chatLabel)) ??
      otherGroups.find((b) => b.platform === binding.platform && b.botId === binding.botId) ??
      otherGroups[0];
    approval = port.worldState.createApproval({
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
        ...commonPayload,
      },
    });
  } else {
    approval = port.worldState.createApproval({
      kind: "file_send",
      title: "外部群聊文件发送确认",
      summary: `「${binding.chatLabel}」请求向外部群聊发送文件或资料：${preview}`,
      impact: `批准后将向「${binding.chatLabel}」投递本次确认的文件或资料摘要；拒绝则不会向外部发送任何内容。`,
      sourceScopeKey: binding.scopeKey,
      targetScopeKey: binding.scopeKey,
      sessionId: binding.sessionId,
      requestedBy,
      payload: { bindingName: binding.name, ...commonPayload, requestText: preview },
    });
  }

  return recordAndNotifyApproval(port, approval, {
    platform: binding.platform,
    scopeKey: binding.scopeKey,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    summary: `触发本机审批：${approval.kindLabel}（${binding.chatLabel}）`,
  });
}

// ---- Approval Guarded Resolution & Side-Effect Executors ----

async function executeGroupReopen(
  port: ApprovalsPort,
  approval: WorldApprovalRecord,
  allBindings: WorldBindingRecord[],
): Promise<WorldApprovalEffect> {
  const bindingName = asNonEmptyString(approval.payload.bindingName);
  const targets = allBindings.filter(
    (b) => (bindingName && b.name === bindingName) || (approval.sourceScopeKey && b.scopeKey === approval.sourceScopeKey),
  );
  const anchor = targets[0];
  if (!anchor) {
    return { applied: false, kind: "group_reopen", summary: "已批准，但未找到对应的群挂载记录。" };
  }
  const created = await port.createRotatedSession(
    anchor,
    `${PLATFORM_LABELS[anchor.platform]} · ${anchor.chatLabel}${anchor.topicLabel ? ` / ${anchor.topicLabel}` : ""}`,
    approval.sessionId,
  );
  const updatedBindings: string[] = [];
  for (const b of targets) {
    port.worldState.patchBinding(b.name, { sessionId: created.sessionId });
    updatedBindings.push(b.name);
  }
  port.sync();
  const parsed = parseScopeKey(anchor.scopeKey, anchor.platform, anchor.botId, anchor.chatKind);
  const receipt = await port.deliverOutbound({
    binding: { ...anchor, sessionId: created.sessionId },
    chatId: parsed.chatId,
    threadId: parsed.threadId,
    text: "主人已批准单群重开授权，已自动切换至全新会话（原会话记录已保留）。",
    markdown: anchor.markdown,
    lease: null,
  });
  const deliveredOk = receipt.transportDelivered !== false;
  const failReason = !deliveredOk ? formatGroupNotifyFailure(receipt.transportError, "reopen") : undefined;
  return {
    applied: true,
    kind: "group_reopen",
    summary: deliveredOk
      ? "已批准并自动切换至新会话（原会话已保留）。"
      : `已批准并切换至新会话（原会话已保留）；但「${anchor.chatLabel}」${failReason}。`,
    newSessionId: created.sessionId,
    updatedBindings,
    receiptId: receipt.id,
    deliveryResults: [
      {
        scopeKey: anchor.scopeKey,
        chatLabel: anchor.chatLabel,
        delivered: deliveredOk,
        ...(failReason ? { reason: failReason } : {}),
        receiptId: receipt.id,
      },
    ],
  };
}

async function executeCrossGroupShare(
  port: ApprovalsPort,
  approval: WorldApprovalRecord,
  allBindings: WorldBindingRecord[],
): Promise<WorldApprovalEffect> {
  const sourceBindings = allBindings.filter(
    (b) =>
      b.chatKind === "group" &&
      ((approval.sourceScopeKey && b.scopeKey === approval.sourceScopeKey) ||
        (typeof approval.payload.sourceBindingName === "string" && b.name === approval.payload.sourceBindingName)),
  );
  const targetBindings = allBindings.filter(
    (b) =>
      b.chatKind === "group" &&
      ((approval.targetScopeKey && b.scopeKey === approval.targetScopeKey) ||
        (typeof approval.payload.targetBindingName === "string" && b.name === approval.payload.targetBindingName)),
  );
  const combined = new Map<string, WorldBindingRecord>();
  for (const b of [...sourceBindings, ...targetBindings]) {
    if (b.chatKind === "group") combined.set(b.name, b);
  }
  const anchor = sourceBindings[0] ?? targetBindings[0];
  if (!anchor) {
    return { applied: false, kind: "cross_group_share", summary: "已批准，但未找到可参与共享的群挂载记录。" };
  }
  const srcLabel = sourceBindings[0]?.chatLabel ?? "源群";
  const tgtLabel = targetBindings[0]?.chatLabel ?? "目标群";
  const created = await port.createRotatedSession(anchor, `跨群共享 · ${srcLabel} ↔ ${tgtLabel}`, approval.sessionId);
  const updatedBindings: string[] = [];
  for (const b of combined.values()) {
    port.worldState.patchBinding(b.name, { sessionId: created.sessionId });
    updatedBindings.push(b.name);
  }
  port.sync();

  let lastReceiptId: string | undefined;
  const deliveryResults: WorldApprovalDeliveryResult[] = [];
  for (const b of combined.values()) {
    const parsed = parseScopeKey(b.scopeKey, b.platform, b.botId, b.chatKind);
    const r = await port.deliverOutbound({
      binding: { ...b, sessionId: created.sessionId },
      chatId: parsed.chatId,
      threadId: parsed.threadId,
      text: `主人已批准跨群共享，本群已挂载至新的共享会话（${srcLabel} ↔ ${tgtLabel}）。`,
      markdown: b.markdown,
      lease: null,
    });
    lastReceiptId = r.id;
    const ok = r.transportDelivered !== false;
    const failReason = !ok ? formatGroupNotifyFailure(r.transportError, "share") : undefined;
    deliveryResults.push({
      scopeKey: b.scopeKey,
      chatLabel: b.chatLabel,
      delivered: ok,
      ...(failReason ? { reason: failReason } : {}),
      receiptId: r.id,
    });
  }
  const deliveredNames = deliveryResults.filter((d) => d.delivered).map((d) => `「${d.chatLabel}」`);
  const failedItems = deliveryResults.filter((d) => !d.delivered);
  const summaryText =
    failedItems.length === 0
      ? "已批准并创建全新共享会话，相关群挂载已同步切换（未触碰任何私聊）。"
      : `跨群共享已生效（未触碰任何私聊）：${deliveredNames.length > 0 ? `已通知${deliveredNames.join("、")}；` : ""}${failedItems
          .map((f) => `「${f.chatLabel}」${f.reason ?? "未发送进群通知"}`)
          .join("；")}。`;

  port.recordActivity({
    kind: "isolation",
    status: failedItems.length > 0 ? "warning" : "ok",
    platform: anchor.platform,
    scopeKey: anchor.scopeKey,
    chatLabel: `${srcLabel} ↔ ${tgtLabel}`,
    sessionId: created.sessionId,
    summary: `已启用跨群共享上下文：「${srcLabel}」↔「${tgtLabel}」`,
    detail: failedItems.length > 0 ? `${summaryText}（共享会话 ${created.sessionId}）` : `共享会话 ${created.sessionId}（绝不触碰任何私聊）`,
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

export async function executeApprovalWithHost(
  port: ApprovalsPort,
  approval: WorldApprovalRecord,
): Promise<WorldApprovalEffect> {
  if (approval.status !== "approved") {
    return { applied: false, kind: approval.kind, summary: "已拒绝该请求，未执行外部操作。" };
  }
  const allBindings = port.worldState.listBindings();
  if (approval.kind === "group_reopen") return executeGroupReopen(port, approval, allBindings);
  if (approval.kind === "cross_group_share") return executeCrossGroupShare(port, approval, allBindings);
  if (approval.kind === "github_pr_merge") return executeGitHubPrMerge(port, approval, allBindings);

  // file_send
  const scopeKey = approval.targetScopeKey ?? approval.sourceScopeKey;
  const binding =
    allBindings.find((b) => b.scopeKey === scopeKey) ??
    allBindings.find((b) => b.name === approval.payload.bindingName);
  if (!binding && !scopeKey) {
    return { applied: false, kind: "file_send", summary: "已批准，但缺少目标群信息，未发送文件。" };
  }
  const effectiveScopeKey = binding?.scopeKey ?? scopeKey!;
  const parsed = parseScopeKey(
    effectiveScopeKey,
    binding?.platform ?? "qq",
    binding?.botId ?? "default",
    binding?.chatKind ?? "group",
  );
  const filePath = asNonEmptyString(approval.payload.filePath);
  const fileName = asNonEmptyString(approval.payload.fileName) ?? (filePath ? path.basename(filePath) : undefined);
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
    ? [{ kind: fileKind, filePath, ...(fileName ? { fileName } : {}), ...(mimeType ? { mimeType } : {}) }]
    : undefined;
  const fileNote = fileName ?? asNonEmptyString(approval.payload.requestText) ?? approval.title;
  const nowIso = new Date(port.now()).toISOString();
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
    retainHistory: port.messagingHistory.getPolicy(effectiveScopeKey).retain,
    enabled: true,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const receipt = await port.deliverOutbound({
    binding: effectiveBinding,
    chatId: parsed.chatId,
    threadId: parsed.threadId,
    text: `主人已批准文件发送请求，已投递：${fileNote}`,
    markdown: binding?.markdown ?? true,
    lease: null,
    ...(outboundAttachments ? { attachments: outboundAttachments } : {}),
    ...(outboundAttachments
      ? { activitySummary: `已批准并上传文件至 ${PLATFORM_LABELS[effectiveBinding.platform]}「${effectiveBinding.chatLabel}」：${fileNote}` }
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
  port: ApprovalsPort,
  id: string,
  input: { decision: "approved" | "rejected"; resolvedBy: string; note?: string; viewVersion?: number; interactionId?: string },
): Promise<WorldResolveGuardedOutcome> {
  const guarded: ResolveApprovalGuardedResult = port.worldState.resolveApprovalGuarded(id, input);
  if (guarded.status === "not_found") return { status: "not_found" };
  if (guarded.status === "duplicate") {
    return { status: "duplicate", approval: guarded.approval, ...(guarded.cachedEffect ? { effect: guarded.cachedEffect } : {}) };
  }
  if (guarded.status === "stale_view" || guarded.status === "already_resolved") return guarded;

  const effect = await executeApprovalWithHost(port, guarded.approval);
  if (input.interactionId) {
    port.worldState.recordInteractionReceipt(input.interactionId, guarded.approval.id, input.decision, effect);
  }
  port.recordActivity({
    kind: "approval",
    status: guarded.approval.status === "approved" ? "ok" : "info",
    ...(guarded.approval.sourceScopeKey ? { scopeKey: guarded.approval.sourceScopeKey } : {}),
    ...(effect.newSessionId ?? guarded.approval.sessionId ? { sessionId: effect.newSessionId ?? guarded.approval.sessionId } : {}),
    summary: `审批已${guarded.approval.status === "approved" ? "批准" : "拒绝"}：${guarded.approval.title}`,
    detail: effect.summary,
  });
  await updateDispatchedApprovalCardsWithHost(port, guarded.approval, effect);
  return { status: "accepted", approval: guarded.approval, effect };
}

export async function handleApprovalInteractionFrame(
  port: ApprovalsPort,
  req: WorldIngestRequest,
  interaction: ParsedApprovalInteraction,
  nowMs: number,
): Promise<WorldIngestResult> {
  const existingApproval = port.worldState.findApproval(interaction.approvalId);
  const fallbackScope =
    interaction.scopeKey ?? existingApproval?.sourceScopeKey ?? `${req.platform}/${req.botId ?? "default"}`;

  if (interaction.isNativeButton) {
    const checkBotId =
      interaction.botId ?? req.botId ?? asNonEmptyString(existingApproval?.payload.botId) ?? (fallbackScope.split("/")[1] || "default");
    const senderId = interaction.senderId?.trim();
    const controllers = listBotControllersFromState(port.worldState, req.platform, checkBotId);
    const isTrusted = senderId ? isTrustedControllerInState(port.worldState, req.platform, checkBotId, senderId) : false;
    const isDmOwner =
      interaction.chatKind === "private" &&
      Boolean(senderId) &&
      controllers.length === 0 &&
      port.worldState.listBindings().some((b) => {
        if (!b.enabled || b.platform !== req.platform || b.botId !== checkBotId || b.chatKind !== "private") return false;
        return parseScopeKey(b.scopeKey, b.platform, b.botId, "private").chatId === senderId;
      });

    if (!isTrusted && !isDmOwner) {
      const denyMsg = "权限不足：仅获授权的可信主人或私聊主人可点击审批按钮，该审批仍保持待确认状态。";
      port.recordActivity({
        kind: "approval",
        status: "warning",
        platform: req.platform,
        scopeKey: fallbackScope,
        summary: `已拦截未授权审批按钮点击（${interaction.resolvedBy}）`,
        detail: denyMsg,
      });
      if (req.platform === "telegram" && interaction.callbackQueryId && port.transportSupervisor.getTransport("telegram", checkBotId)) {
        void port.transportSupervisor
          .callAction("telegram", checkBotId, {
            scopeKey: fallbackScope,
            chatId: interaction.chatId ?? "0",
            chatKind: interaction.chatKind ?? "group",
            ...(interaction.threadId ? { threadId: interaction.threadId } : {}),
            action: "telegram.callback.answer",
            args: { callbackQueryId: interaction.callbackQueryId, text: denyMsg, showAlert: true },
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

  if ((req.platform === "telegram" || req.platform === "discord") && interaction.cardMessageId && interaction.chatId) {
    trackApprovalCardMessage(port.approvalCardMessages, interaction.approvalId, {
      platform: req.platform,
      botId: interaction.botId ?? req.botId ?? "default",
      scopeKey: fallbackScope,
      chatKind: interaction.chatKind ?? "private",
      chatId: interaction.chatId,
      ...(interaction.threadId ? { threadId: interaction.threadId } : {}),
      messageId: interaction.cardMessageId,
    });
  }

  const outcome = await resolveApprovalWithGuardUsingHost(port, interaction.approvalId, {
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
    return { outcome: "conflict", conflictCode: "not_found", reason: "未找到对应的审批请求。", scopeKey: resolvedFallbackScope, eventId: interaction.interactionId };
  }
  if (outcome.status === "duplicate") {
    return { outcome: "duplicate", duplicate: true, reason: "重复交互已幂等返回上次处理结果，未重复执行副作用。", scopeKey: resolvedFallbackScope, eventId: interaction.interactionId, approval: outcome.approval, ...(outcome.effect ? { effect: outcome.effect } : {}) };
  }
  if (outcome.status === "stale_view" || outcome.status === "already_resolved") {
    return { outcome: "conflict", conflictCode: outcome.status, reason: outcome.reason, scopeKey: resolvedFallbackScope, eventId: interaction.interactionId, approval: outcome.approval };
  }
  port.bumpInbound(nowMs);
  return { outcome: "approval_resolved", scopeKey: resolvedFallbackScope, eventId: interaction.interactionId, approval: outcome.approval, effect: outcome.effect };
}
