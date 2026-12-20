/**
 * World IM Control Commands, External Envelope Builder & Session Relay.
 *
 * Responsibilities:
 * - Unified cross-platform IM control commands (`/stop`, `/status`, `/sessions`, `/relay`,
 *   `/confirm`, `/approve`, `/reject`) + `wstop:` callback parsing & fast-path
 * - Discord Slash Commands (`INTERACTION_CREATE` type=2: `/status`, `/stop`, `/sessions`,
 *   `/relay`, `/new`, `/share`)
 * - Canonical `buildExternalInboundRecords` (with `senderTrustTier` / `senderTrustLabel`,
 *   100% compatible with `parseExternalMessage`, plus multimodal image/file records)
 * - `abortScopeTurn`, `relaySession`, `listActiveSessionsSummary`, `formatScopeStatusMessage`,
 *   `formatActiveSessionsMessage`
 * - Backwards-compatible re-exports of `./proactive-ops.js`
 *
 * ZERO imports from `../world-live-controller.js`.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  appendAttachmentLines,
  attachedFileLine,
  imageUrlMessage,
  modelVisiblePath,
  userText,
  type AmspRecord,
} from "@prismshadow/penguin-core";
import type { MessagingTaskRunnerShape } from "../bridge.js";
import type { MessagingHistory, WorldState } from "../messaging.js";
import type { BuildScopeCapabilityMatrixInput } from "../world-capabilities.js";
import type { WorldTransportSupervisor } from "../world-transports/index.js";
import type {
  WorldActivityEntry,
  WorldApprovalEffect,
  WorldApprovalRecord,
  WorldBindingRecord,
  WorldChatKind,
  WorldOutboxReceipt,
  WorldPlatform,
  WorldRelaySessionResult,
  WorldScopeCapabilityItem,
  WorldSenderTrustTier,
  WorldSessionTriggerOrigin,
  WorldWorkerRunRecord,
} from "../world-vocabulary.js";
import type { ProactiveOpsPort } from "./proactive-ops.js";
import {
  asNonEmptyString,
  inferInboundMimeType,
  isReadableTextFile,
  isRecord,
  isWorldPlatform,
  MAX_INBOUND_TEXT_PREVIEW_BYTES,
  MAX_INBOUND_VISION_IMAGE_BYTES,
  MAX_OUTBOX_ENTRIES,
  parseScopeKey,
  PLATFORM_LABELS,
  prioritizeExactPassThroughBindings,
  sanitizeSlug,
  toSafeOpaqueId,
  WorldControllerError,
  type ActiveSessionTurn,
  type ActivityRecordInput,
  type DeliverOutboundArgs,
  type EnvelopeAttachment,
  type NormalizedFrame,
  type ObservedNativeUsage,
  type ParsedScopeKey,
  type ScopePlatformPermissionState,
  type WorldIngestRequest,
  type WorldIngestResult,
  type WorldReplyLease,
} from "./runtime-bridge.js";
import {
  abortScopeTurnWithHost,
  formatActiveSessionsMessage,
  formatScopeStatusMessage,
  listActiveSessionsSummaryWithHost,
} from "./turn-dispatcher.js";

// ---- Backwards-Compatible Re-Exports ----
export {
  callScopeActionWithHost,
  getScopeHistoryWithHost,
  manageScopeBindingWithHost,
  sendProactiveMessageWithHost,
  splitScopeToIndependentSessionWithHost,
  type ProactiveOpsPort,
} from "./proactive-ops.js";
export {
  abortScopeTurnWithHost,
  formatActiveSessionsMessage,
  formatScopeStatusMessage,
  listActiveSessionsSummaryWithHost,
};

// ---- Parsed Command Types ----

export interface ParsedStopCallback {
  interactionId: string;
  rawSessionToken: string;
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

export interface ParsedDiscordSlashCommand {
  interactionId: string;
  interactionToken?: string;
  applicationId?: string;
  commandName: string;
  options: Record<string, unknown>;
  senderId: string;
  senderLabel?: string;
  botId: string;
  chatKind: WorldChatKind;
  chatId: string;
  threadId?: string;
  guildId?: string;
  scopeKey: string;
  chatLabel: string;
  topicLabel?: string;
}

// ---- Narrow Port ----

export interface ImCommandsPort {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  runner: MessagingTaskRunnerShape;
  transportSupervisor: WorldTransportSupervisor;
  activeTurnsBySession: Map<string, ActiveSessionTurn>;
  activeTriggerBySession: Map<string, WorldSessionTriggerOrigin>;
  stopCallbackSessionAliases: Map<string, string>;
  lastObservedUsageBySession: Map<string, ObservedNativeUsage>;
  scopePlatformPermissions: Map<string, ScopePlatformPermissionState>;
  outbox: WorldOutboxReceipt[];
  maxConcurrentWorkers: number;
  getQueuedDispatchCount: () => number;
  now: () => number;
  log: (line: string) => void;
  sync: () => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  bumpInbound: (nowMs: number) => void;
  bumpOutbound: (deliveredAt: string) => void;
  isTrustedController: (platform: WorldPlatform, botId: string, senderId?: string) => boolean;
  listWorkerRuns: (filter?: { scopeKey?: string; status?: string }) => WorldWorkerRunRecord[];
  buildScopeCapabilityMatrix: (
    input: Omit<BuildScopeCapabilityMatrixInput, "worldMod">,
  ) => WorldScopeCapabilityItem[];
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
  createRotatedSession: (
    anchor: WorldBindingRecord,
    title: string,
    previousSessionId?: string,
  ) => Promise<{ sessionId: string }>;
  requestCrossGroupShare: (
    sourceScopeKey: string,
    opts?: { targetScopeKey?: string; requestedBy?: string },
  ) => { approval: WorldApprovalRecord };
  resolveApprovalWithGuard: (
    id: string,
    input: {
      decision: "approved" | "rejected";
      resolvedBy: string;
      note?: string;
      viewVersion?: number;
      interactionId?: string;
    },
  ) => Promise<
    | { status: "not_found" }
    | { status: "duplicate"; approval: WorldApprovalRecord; effect?: WorldApprovalEffect }
    | { status: "stale_view"; approval: WorldApprovalRecord; currentViewVersion: number; reason: string }
    | { status: "already_resolved"; approval: WorldApprovalRecord; reason: string }
    | { status: "accepted"; approval: WorldApprovalRecord; effect: WorldApprovalEffect }
  >;
}

/** Backwards-compatible alias combining IM Commands + Proactive Ops ports. */
export type ImCommandsHost = ImCommandsPort & ProactiveOpsPort;

// ---- Command & Callback Parsers ----

export function isUnifiedControlCommand(trimmedText: string): boolean {
  return /^\/(stop|sessions|status|relay)(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(trimmedText);
}

function buildPlatformScopeKey(
  platform: "telegram" | "discord",
  botId: string,
  chatKind: WorldChatKind,
  chatId?: string,
  threadId?: string,
): string | undefined {
  if (!chatId) return undefined;
  const sub = platform === "telegram" ? "topic" : "thread";
  return threadId
    ? `${platform}/${botId}/${chatKind}/${chatId}/${sub}/${threadId}`
    : `${platform}/${botId}/${chatKind}/${chatId}`;
}

export function extractStopCallback(req: WorldIngestRequest): ParsedStopCallback | null {
  const { platform, frame } = req;
  const botId =
    req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";

  const directData =
    asNonEmptyString(frame.callbackData) ??
    asNonEmptyString(frame.custom_id) ??
    asNonEmptyString(frame.data);
  if (directData?.startsWith("wstop:")) {
    const rawSessionToken = directData.slice("wstop:".length).trim();
    if (!rawSessionToken) return null;
    const senderId = asNonEmptyString(frame.senderId);
    const senderLabel = asNonEmptyString(frame.senderLabel ?? frame.resolvedBy);
    const chatKind: WorldChatKind | undefined =
      frame.chatKind === "private" || frame.chatKind === "group" ? frame.chatKind : undefined;
    return {
      interactionId:
        asNonEmptyString(req.interactionId) ??
        asNonEmptyString(frame.interactionId) ??
        `stop_cb_${randomUUID().slice(0, 10)}`,
      rawSessionToken,
      ...(senderId ? { senderId } : {}),
      ...(senderLabel ? { senderLabel } : {}),
      botId,
      ...(chatKind ? { chatKind } : {}),
      ...(req.scopeKey ? { scopeKey: req.scopeKey } : {}),
    };
  }

  if (platform === "telegram" && isRecord(frame.callback_query)) {
    const cq = frame.callback_query;
    const dataStr = asNonEmptyString(cq.data) ?? "";
    if (!dataStr.startsWith("wstop:")) return null;
    const rawSessionToken = dataStr.slice("wstop:".length).trim();
    if (!rawSessionToken) return null;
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
    const scopeKey = req.scopeKey ?? buildPlatformScopeKey("telegram", botId, chatKind, chatId, threadId);
    return {
      interactionId: callbackQueryId ?? asNonEmptyString(req.interactionId) ?? `tg_stop_${randomUUID().slice(0, 10)}`,
      rawSessionToken,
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
    if (!customId.startsWith("wstop:")) return null;
    const rawSessionToken = customId.slice("wstop:".length).trim();
    if (!rawSessionToken) return null;
    const actor = isRecord(d.member) && isRecord(d.member.user) ? d.member.user : isRecord(d.user) ? d.user : {};
    const senderId = actor.id != null ? String(actor.id) : undefined;
    const senderLabel = asNonEmptyString(actor.global_name ?? actor.username) ?? senderId;
    const chatKind: WorldChatKind = d.guild_id != null ? "group" : "private";
    const chatId = d.channel_id != null ? String(d.channel_id) : undefined;
    const threadId = d.thread_id != null ? String(d.thread_id) : undefined;
    const msg = isRecord(d.message) ? d.message : null;
    const messageId = msg?.id != null ? String(msg.id) : undefined;
    const scopeKey = req.scopeKey ?? buildPlatformScopeKey("discord", botId, chatKind, chatId, threadId);
    return {
      interactionId: asNonEmptyString(d.id) ?? asNonEmptyString(req.interactionId) ?? `dc_stop_${randomUUID().slice(0, 10)}`,
      rawSessionToken,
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

export function extractDiscordSlashCommand(
  req: WorldIngestRequest,
): ParsedDiscordSlashCommand | null {
  if (req.platform !== "discord") return null;
  const { frame } = req;
  if (asNonEmptyString(frame.t) !== "INTERACTION_CREATE") return null;
  const d = isRecord(frame.d) ? frame.d : frame;
  if (d.type !== 2 && !asNonEmptyString(frame.commandName)) return null;
  const data = isRecord(d.data) ? d.data : {};
  const commandName = (asNonEmptyString(frame.commandName) ?? asNonEmptyString(data.name) ?? "").toLowerCase();
  if (!commandName) return null;

  const options: Record<string, unknown> = isRecord(frame.options) ? { ...frame.options } : {};
  if (Array.isArray(data.options)) {
    for (const opt of data.options) {
      if (isRecord(opt) && typeof opt.name === "string" && !(opt.name in options)) {
        options[opt.name] = opt.value;
      }
    }
  }

  const actor = isRecord(d.member) && isRecord(d.member.user) ? d.member.user : isRecord(d.user) ? d.user : {};
  const senderId = asNonEmptyString(frame.senderId) ?? (actor.id != null ? String(actor.id) : "dc_user");
  const senderLabel = asNonEmptyString(actor.global_name ?? actor.username);
  const interactionId = asNonEmptyString(d.id) ?? asNonEmptyString(req.interactionId) ?? `dc_cmd_${randomUUID().slice(0, 10)}`;
  const interactionToken = asNonEmptyString(frame.interactionToken ?? d.token);
  const applicationId = asNonEmptyString(frame.applicationId ?? d.application_id);
  const isGroup = d.guild_id != null || frame.guildId != null;
  const guildId = asNonEmptyString(frame.guildId) ?? (d.guild_id != null ? String(d.guild_id) : undefined);
  const chatKind: WorldChatKind = isGroup ? "group" : "private";
  const chatId = asNonEmptyString(frame.channelId) ?? (d.channel_id != null ? String(d.channel_id) : "dc_channel");
  const threadRaw = d.thread_id ?? d.threadId;
  const threadId = threadRaw != null ? String(threadRaw) : undefined;
  const botId = req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
  const scopeKey = req.scopeKey?.trim() || buildPlatformScopeKey("discord", botId, chatKind, chatId, threadId)!;
  const rawChannelName = asNonEmptyString(d.channel_name);
  const chatLabel = rawChannelName
    ? isGroup && !rawChannelName.startsWith("#") ? `#${rawChannelName}` : rawChannelName
    : isGroup ? `Discord 频道 ${chatId.slice(-6)}` : "Discord 私聊";
  const topicLabel = threadId ? (asNonEmptyString(d.thread_name) ?? `子区 ${threadId.slice(-6)}`) : undefined;

  return {
    interactionId,
    ...(interactionToken ? { interactionToken } : {}),
    ...(applicationId ? { applicationId } : {}),
    commandName,
    options,
    senderId,
    ...(senderLabel ? { senderLabel } : {}),
    botId,
    chatKind,
    chatId,
    ...(threadId ? { threadId } : {}),
    ...(guildId ? { guildId } : {}),
    scopeKey,
    chatLabel,
    ...(topicLabel ? { topicLabel } : {}),
  };
}

// ---- Canonical External IM Envelope Builder ----

export async function buildExternalInboundRecords(args: {
  binding: WorldBindingRecord;
  frame: NormalizedFrame;
  isTrustedController: (platform: WorldPlatform, botId: string, senderId?: string) => boolean;
}): Promise<AmspRecord[] | null> {
  const { binding, frame, isTrustedController } = args;
  const rawText = frame.text.slice(0, 4_000);
  const quotePrefix = frame.quotedMessage
    ? `[引用回复 ${frame.quotedMessage.senderName || "原消息"}: ${frame.quotedMessage.text}]`
    : "";
  const text = quotePrefix
    ? (rawText ? `${quotePrefix}\n${rawText}` : quotePrefix).slice(0, 4_000)
    : rawText;
  const envelopeAttachments: EnvelopeAttachment[] = frame.attachments.slice(0, 4).map((a) => ({ ...a }));
  const imageRecords: AmspRecord[] = [];
  const fileLines: string[] = [];

  for (let idx = 0; idx < Math.min(frame.historyAttachments.length, 4); idx += 1) {
    const att = frame.historyAttachments[idx]!;
    const localPath = att.localPath?.trim();
    if (!localPath) continue;
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(localPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size <= 0) continue;

    if (att.kind === "image" && stat.size <= MAX_INBOUND_VISION_IMAGE_BYTES) {
      try {
        const bytes = await fs.promises.readFile(localPath);
        const mimeType = inferInboundMimeType(localPath, att.mimeType);
        imageRecords.push(imageUrlMessage(`data:${mimeType};base64,${bytes.toString("base64")}`));
      } catch {
        // Non-fatal: keep metadata envelope even if file read fails
      }
    } else if (att.kind === "file") {
      fileLines.push(attachedFileLine(modelVisiblePath(localPath)));
      if (
        stat.size <= MAX_INBOUND_TEXT_PREVIEW_BYTES &&
        isReadableTextFile(att.fileName ?? localPath, att.mimeType)
      ) {
        try {
          const bytes = await fs.promises.readFile(localPath);
          if (!bytes.includes(0)) {
            const preview = bytes.toString("utf8").slice(0, MAX_INBOUND_TEXT_PREVIEW_BYTES);
            if (preview.trim() !== "") {
              const targetEnv = envelopeAttachments[idx];
              if (targetEnv && targetEnv.kind === "file") {
                targetEnv.content = preview;
              } else {
                envelopeAttachments.push({
                  kind: "file",
                  ...(att.fileName ? { name: att.fileName.slice(0, 120) } : {}),
                  content: preview,
                });
              }
            }
          }
        } catch {
          // Non-fatal
        }
      }
    }
  }

  if (text === "" && envelopeAttachments.length === 0 && imageRecords.length === 0 && fileLines.length === 0) {
    return null;
  }

  const senderTrustTier: WorldSenderTrustTier = isTrustedController(
    binding.platform,
    binding.botId,
    frame.senderId,
  )
    ? "trusted_controller"
    : "untrusted_member";
  const senderTrustLabel =
    senderTrustTier === "trusted_controller" ? "授权主人/维护者" : "普通群友/外部贡献者";

  const envelope: Record<string, unknown> = {
    world: 1,
    origin: {
      platform: binding.platform === "wechat" ? "qq" : binding.platform,
      scope: binding.scopeKey,
      scopeId: toSafeOpaqueId(binding.scopeKey),
      eventId: toSafeOpaqueId(frame.eventId),
      kind: binding.chatKind,
      chatLabel: binding.chatLabel,
      ...(binding.topicLabel ? { topicLabel: binding.topicLabel } : {}),
      mentioned: frame.mentioned,
    },
    sender: toSafeOpaqueId(frame.senderId),
    ...(frame.senderLabel ? { senderLabel: frame.senderLabel } : {}),
    senderTrustTier,
    senderTrustLabel,
    text,
    ...(frame.quotedMessage ? { quotedMessage: frame.quotedMessage } : {}),
    ...(frame.parts && frame.parts.length > 0 ? { parts: frame.parts } : {}),
    ...(envelopeAttachments.length > 0 ? { attachments: envelopeAttachments.slice(0, 4) } : {}),
  };

  const records: AmspRecord[] = [userText(JSON.stringify(envelope)), ...imageRecords];
  if (fileLines.length > 0) records.push(...appendAttachmentLines([], fileLines));
  return records;
}

// ---- Session Relay ----

export async function relaySessionWithHost(
  port: Pick<ImCommandsPort, "worldState" | "scopePlatformPermissions" | "sync" | "deliverOutbound" | "recordActivity">,
  args: { fromScopeKey: string; toScopeKey: string; force?: boolean; actor?: string },
): Promise<WorldRelaySessionResult> {
  const fromScopeKey = args.fromScopeKey.trim();
  const toScopeKey = args.toScopeKey.trim();

  const validateScopeKey = (sk: string, label: string): ParsedScopeKey => {
    if (!sk) throw new WorldControllerError(400, "invalid_scope_key", `${label}不能为空。`);
    const parts = sk.split("/").filter(Boolean);
    const prefix = parts[0];
    if (!isWorldPlatform(prefix) || parts.length < 3) {
      throw new WorldControllerError(
        400,
        "invalid_scope_key",
        `${label}格式无效（${sk}），必须以有效平台前缀开头（如 telegram/bot/private/123）。`,
      );
    }
    return parseScopeKey(sk, prefix);
  };

  const parsedFrom = validateScopeKey(fromScopeKey, "源空间 scopeKey");
  const parsedTo = validateScopeKey(toScopeKey, "目标空间 scopeKey");
  if (fromScopeKey === toScopeKey) {
    throw new WorldControllerError(400, "same_scope_key", "源空间与目标空间完全相同，无需进行会话接力迁移。");
  }

  const allBindings = port.worldState.listBindings();
  const sourceBindings = allBindings.filter((b) => b.enabled && b.scopeKey === fromScopeKey);
  if (sourceBindings.length === 0) {
    throw new WorldControllerError(
      404,
      "source_binding_not_found",
      `源空间「${fromScopeKey}」未找到已启用的会话绑定，无法发起接力迁移。`,
    );
  }

  const primarySource = prioritizeExactPassThroughBindings(port.worldState, sourceBindings)[0]!;
  const sessionId = primarySource.sessionId;
  const targetBindings = allBindings.filter((b) => b.enabled && b.scopeKey === toScopeKey);
  const conflictingTargets = targetBindings.filter((b) => b.sessionId !== sessionId);
  if (conflictingTargets.length > 0 && !args.force) {
    throw new WorldControllerError(
      409,
      "target_scope_occupied",
      `目标空间「${toScopeKey}」已绑定到其他会话（${conflictingTargets[0]!.sessionId}）。如需强制接管，请指定 force: true。`,
    );
  }

  const removedBindingNames: string[] = [];
  for (const b of [...(args.force ? conflictingTargets : []), ...sourceBindings]) {
    port.worldState.deleteBinding(b.name);
    removedBindingNames.push(b.name);
  }

  const existingTargetMeta = targetBindings[0] ?? allBindings.find((b) => b.scopeKey === toScopeKey);
  const discoveredTarget = port.worldState.listDiscoveredScopes().find((d) => d.scopeKey === toScopeKey);
  const toChatLabel =
    existingTargetMeta?.chatLabel ??
    discoveredTarget?.chatLabel ??
    (parsedTo.platform === "github"
      ? parsedTo.chatId
      : parsedTo.chatKind === "private"
        ? `${PLATFORM_LABELS[parsedTo.platform]} 私聊`
        : `${PLATFORM_LABELS[parsedTo.platform]} 群聊 ${parsedTo.chatId}`);
  const toTopicLabel = existingTargetMeta?.topicLabel ?? discoveredTarget?.topicLabel ?? parsedTo.threadId;

  const createdBindingName =
    targetBindings.find((b) => b.sessionId === sessionId)?.name ??
    sanitizeSlug(`relay-${parsedTo.platform}-${parsedTo.botId}-${parsedTo.chatId}-${sessionId.slice(-6)}`);

  const createdBinding = port.worldState.upsertBinding({
    name: createdBindingName,
    scopeKey: toScopeKey,
    sessionId,
    botId: parsedTo.botId,
    platform: parsedTo.platform,
    chatKind: existingTargetMeta?.chatKind ?? discoveredTarget?.chatKind ?? parsedTo.chatKind,
    chatLabel: toChatLabel,
    ...(toTopicLabel ? { topicLabel: toTopicLabel } : {}),
    on: primarySource.on,
    observe: primarySource.observe,
    back: primarySource.back,
    emit: primarySource.emit,
    split: primarySource.split,
    markdown: primarySource.markdown,
    retainHistory: primarySource.retainHistory,
    ...(primarySource.allowProactiveTool !== undefined ? { allowProactiveTool: primarySource.allowProactiveTool } : {}),
    ...(primarySource.syncDesktopOutput !== undefined ? { syncDesktopOutput: primarySource.syncDesktopOutput } : {}),
    ...(primarySource.inboundFilter ? { inboundFilter: primarySource.inboundFilter } : {}),
    ...(primarySource.outboundFilter ? { outboundFilter: primarySource.outboundFilter } : {}),
    enabled: true,
  });
  port.worldState.deleteDiscoveredScope(toScopeKey);
  port.sync();

  const fromLabel = primarySource.chatLabel || fromScopeKey;
  const toLabel = createdBinding.chatLabel || toScopeKey;
  const notifiedScopes: Array<{ scopeKey: string; delivered: boolean; reason?: string }> = [];

  const notifyOne = async (
    targetScope: string,
    bindingForSend: WorldBindingRecord,
    parsedScope: ParsedScopeKey,
    text: string,
  ) => {
    if (port.scopePlatformPermissions.get(targetScope)?.proactiveSend === false) {
      notifiedScopes.push({ scopeKey: targetScope, delivered: false, reason: "平台侧未开通主动发消息权限" });
      return;
    }
    try {
      const receipt = await port.deliverOutbound({
        binding: bindingForSend,
        chatId: parsedScope.chatId,
        ...(parsedScope.threadId ? { threadId: parsedScope.threadId } : {}),
        text,
        markdown: bindingForSend.markdown,
        lease: null,
        activitySummary: `已向 ${PLATFORM_LABELS[bindingForSend.platform]}「${bindingForSend.chatLabel}」发送会话接力通知`,
      });
      notifiedScopes.push(
        receipt.transportDelivered === false
          ? { scopeKey: targetScope, delivered: false, reason: receipt.transportError ?? "transport_send_failed" }
          : { scopeKey: targetScope, delivered: true },
      );
    } catch (err) {
      notifiedScopes.push({
        scopeKey: targetScope,
        delivered: false,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  };

  await notifyOne(fromScopeKey, primarySource, parsedFrom, `📋 本会话已接力迁移至「${toLabel}」，后续对话将在目标空间继续。`);
  await notifyOne(toScopeKey, createdBinding, parsedTo, `📋 已接力来自「${fromLabel}」的会话上下文（原聊天历史保留在源空间，AI 记忆已无缝衔接）。`);

  const summary = `已将会话 ${sessionId} 从「${fromLabel}」（${fromScopeKey}）接力迁移至「${toLabel}」（${toScopeKey}）。`;
  port.recordActivity({
    kind: "isolation",
    status: "ok",
    platform: createdBinding.platform,
    scopeKey: toScopeKey,
    chatLabel: toLabel,
    sessionId,
    summary: `${summary}${args.actor ? `（操作人：${args.actor}）` : ""}`,
  });

  return { ok: true, fromScopeKey, toScopeKey, sessionId, removedBindingNames, createdBindingName, notifiedScopes, summary };
}

// ---- Fast-Path Inbound Command Handlers ----

function isOriginatingTurnSender(
  port: Pick<ImCommandsPort, "activeTurnsBySession" | "activeTriggerBySession">,
  sessionId: string | undefined,
  senderId: string | undefined,
): boolean {
  if (!sessionId || !senderId) return false;
  return (
    port.activeTurnsBySession.get(sessionId)?.senderId === senderId ||
    port.activeTriggerBySession.get(sessionId)?.senderId === senderId
  );
}

/** Shared executor for `/stop`, `/sessions`, `/relay` across text commands and Discord Slash commands. */
async function executeSharedControlVerb(args: {
  port: ImCommandsPort;
  verb: "stop" | "sessions" | "relay";
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  scopeKey: string;
  eventId: string;
  senderId: string;
  senderLabel?: string;
  sessionId?: string;
  viaWorldRuntime?: boolean;
  stopReason: string;
  sessionsReason: string;
  stopDenyMsg: string;
  sessionsDenyMsg: string;
  relayTargetScope: string;
  relayForce: boolean;
  relayUsageMsg: string;
  sendReply: (text: string, sessionIdOverride?: string) => Promise<WorldOutboxReceipt>;
}): Promise<WorldIngestResult> {
  const { port, verb, platform, botId, chatKind, scopeKey, eventId, senderId, senderLabel, sessionId, viaWorldRuntime, sendReply } = args;
  const isTrusted = port.isTrustedController(platform, botId, senderId);
  const base = { scopeKey, eventId, ...(viaWorldRuntime !== undefined ? { viaWorldRuntime } : {}) };

  if (verb === "stop") {
    const isOriginating = isOriginatingTurnSender(port, sessionId, senderId);
    if (chatKind !== "private" && !isTrusted && !isOriginating) {
      const receipt = await sendReply(args.stopDenyMsg);
      return { ...base, outcome: "denied", reason: "stop_unauthorized", ...(sessionId ? { sessionId } : {}), receipts: [receipt] };
    }
    const stopRes = await abortScopeTurnWithHost(port, scopeKey, {
      ...(sessionId ? { sessionId } : {}),
      actor: senderLabel || senderId,
      reason: args.stopReason,
    });
    const receipt = await sendReply(stopRes.summary, stopRes.sessionId);
    const resolvedSessionId = stopRes.sessionId ?? sessionId;
    return {
      ...base,
      outcome: "observed",
      reason: stopRes.aborted ? "turn_aborted" : "turn_not_running",
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      receipts: [receipt],
    };
  }

  if (verb === "sessions") {
    if (chatKind !== "private" && !isTrusted) {
      const receipt = await sendReply(args.sessionsDenyMsg);
      return { ...base, outcome: "denied", reason: "sessions_unauthorized", ...(sessionId ? { sessionId } : {}), receipts: [receipt] };
    }
    const summary = listActiveSessionsSummaryWithHost(port, { platform, botId });
    const receipt = await sendReply(formatActiveSessionsMessage(summary));
    return { ...base, outcome: "observed", reason: args.sessionsReason, ...(sessionId ? { sessionId } : {}), receipts: [receipt] };
  }

  // `/relay` — strictly trusted_controller only
  if (!isTrusted) {
    const receipt = await sendReply(
      "权限不足：/relay 会话接力迁移仅限获授权的可信主人执行。请先在电脑端「我的机器人与群 → 谁可以指挥机器人」中完成授权。",
    );
    return { ...base, outcome: "denied", reason: "relay_unauthorized", ...(sessionId ? { sessionId } : {}), receipts: [receipt] };
  }
  if (!args.relayTargetScope) {
    const receipt = await sendReply(args.relayUsageMsg);
    return { ...base, outcome: "observed", reason: "relay_usage_hint", ...(sessionId ? { sessionId } : {}), receipts: [receipt] };
  }
  try {
    const relayRes = await relaySessionWithHost(port, {
      fromScopeKey: scopeKey,
      toScopeKey: args.relayTargetScope,
      force: args.relayForce,
      actor: senderLabel || senderId,
    });
    const receipt = await sendReply(`✅ ${relayRes.summary}`, relayRes.sessionId);
    return { ...base, outcome: "observed", reason: "session_relayed", sessionId: relayRes.sessionId, receipts: [receipt] };
  } catch (err) {
    const receipt = await sendReply(`❌ 会话接力迁移失败：${err instanceof Error ? err.message : String(err)}`);
    return {
      ...base,
      outcome: err instanceof WorldControllerError && err.statusCode === 409 ? "conflict" : "denied",
      reason: err instanceof WorldControllerError ? err.code : "relay_failed",
      ...(sessionId ? { sessionId } : {}),
      receipts: [receipt],
    };
  }
}

export async function handleStopCallbackFrame(
  port: ImCommandsPort,
  req: WorldIngestRequest,
  stopCb: ParsedStopCallback,
  nowMs: number,
): Promise<WorldIngestResult> {
  const targetSessionId =
    port.stopCallbackSessionAliases.get(stopCb.rawSessionToken) ?? stopCb.rawSessionToken;
  const activeTurn = port.activeTurnsBySession.get(targetSessionId);
  const bindingForSession = port.worldState.listBindings().find((b) => b.enabled && b.sessionId === targetSessionId);
  const resolvedScope = stopCb.scopeKey ?? activeTurn?.scopeKey ?? bindingForSession?.scopeKey ?? `${req.platform}/${stopCb.botId}`;
  const callerId = stopCb.senderId?.trim();
  const isTrusted = callerId ? port.isTrustedController(req.platform, stopCb.botId, callerId) : false;
  const isOriginating = isOriginatingTurnSender(port, targetSessionId, callerId);

  const answerTelegramCb = async (toastText: string, showAlert = false) => {
    if (req.platform === "telegram" && stopCb.callbackQueryId && port.transportSupervisor.getTransport("telegram", stopCb.botId)) {
      await port.transportSupervisor
        .callAction("telegram", stopCb.botId, {
          scopeKey: resolvedScope,
          chatId: stopCb.chatId ?? "0",
          chatKind: stopCb.chatKind ?? "group",
          ...(stopCb.threadId ? { threadId: stopCb.threadId } : {}),
          action: "telegram.callback.answer",
          args: { callbackQueryId: stopCb.callbackQueryId, text: toastText, showAlert },
        })
        .catch(() => {});
    }
  };

  if (!isTrusted && stopCb.chatKind !== "private" && !isOriginating) {
    const denyMsg = "权限不足：仅获授权的可信主人或当前任务的发起人可以点击停止按钮中止回复。";
    port.recordActivity({
      kind: "action",
      status: "warning",
      platform: req.platform,
      scopeKey: resolvedScope,
      sessionId: targetSessionId,
      summary: `已拦截未授权的停止按钮点击（${stopCb.senderLabel || stopCb.senderId || "unknown"}）`,
      detail: denyMsg,
    });
    await answerTelegramCb(denyMsg, true);
    return { outcome: "denied", reason: "stop_unauthorized", scopeKey: resolvedScope, eventId: stopCb.interactionId, sessionId: targetSessionId };
  }

  const stopRes = await abortScopeTurnWithHost(port, resolvedScope, {
    sessionId: targetSessionId,
    ...(stopCb.senderLabel || stopCb.senderId ? { actor: stopCb.senderLabel || stopCb.senderId } : {}),
    reason: "button_stop",
  });
  await answerTelegramCb(stopRes.aborted ? "⏹ 已停止当前任务" : "当前无正在运行的任务", false);
  port.bumpInbound(nowMs);
  return {
    outcome: "observed",
    reason: stopRes.aborted ? "turn_aborted" : "turn_not_running",
    scopeKey: resolvedScope,
    eventId: stopCb.interactionId,
    ...(stopRes.sessionId ? { sessionId: stopRes.sessionId } : {}),
  };
}

export async function handleTextApprovalCommand(args: {
  host: ImCommandsPort;
  trimmedText: string;
  scopeKey: string;
  activePrimary: WorldBindingRecord;
  normalized: NormalizedFrame;
  lease: WorldReplyLease | null;
  viaWorldRuntime: boolean;
  req: WorldIngestRequest;
}): Promise<WorldIngestResult | null> {
  const { host: port, trimmedText, scopeKey, activePrimary, normalized, lease, viaWorldRuntime, req } = args;
  const cmdMatch = /^\/(confirm|approve|reject)(?:\s+(apr_[A-Za-z0-9_-]+))?(?:\s+v(\d+))?(?:\s+(.*))?$/i.exec(trimmedText);
  if (!cmdMatch) return null;

  const reply = (text: string) =>
    port.deliverOutbound({
      binding: activePrimary,
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      replyToMessageId: normalized.eventId,
      text,
      markdown: activePrimary.markdown,
      lease,
    });

  const senderIsTrusted = port.isTrustedController(activePrimary.platform, activePrimary.botId, normalized.senderId);
  if (activePrimary.chatKind !== "private" || !senderIsTrusted) {
    const isGroup = activePrimary.chatKind !== "private";
    const denyMsg = isGroup
      ? "为防止群内越权，审批不能在群聊里直接通过 /confirm 确认。请由获授权的主人在电脑端「本机审批」弹窗点击，或私聊机器人发送 /confirm 确认。"
      : "权限不足：你当前不是获授权的可信主人，无法通过私聊确认审批。请在电脑端「本机审批」处理，或先在「我的机器人与群 → 谁可以指挥机器人」中授予可信主人权限。";
    port.recordActivity({
      kind: "approval",
      status: "warning",
      platform: activePrimary.platform,
      scopeKey,
      chatLabel: activePrimary.chatLabel,
      sessionId: activePrimary.sessionId,
      summary: isGroup
        ? `已拦截群内越权审批指令（${normalized.senderLabel || normalized.senderId}）`
        : `已拦截未授权私聊审批指令（${normalized.senderLabel || normalized.senderId}）`,
      detail: denyMsg,
    });
    const receipt = await reply(denyMsg);
    return {
      outcome: "denied",
      reason: isGroup ? "approval_group_forbidden" : "approval_untrusted_sender",
      scopeKey,
      eventId: normalized.eventId,
      viaWorldRuntime,
      receipts: [receipt],
    };
  }

  const decision: "approved" | "rejected" = cmdMatch[1]!.toLowerCase() === "reject" ? "rejected" : "approved";
  const explicitId = cmdMatch[2];
  const explicitVersion = cmdMatch[3] ? Number(cmdMatch[3]) : undefined;
  const note = cmdMatch[4]?.trim() || undefined;
  const allApprovals = port.worldState.listApprovals();
  const botPrefix = `${activePrimary.platform}/${activePrimary.botId}/`;
  const matchesScopeOrBot = (a: WorldApprovalRecord) =>
    a.sourceScopeKey === scopeKey ||
    a.targetScopeKey === scopeKey ||
    a.sourceScopeKey?.startsWith(botPrefix) ||
    a.targetScopeKey?.startsWith(botPrefix);
  const targetApproval = explicitId
    ? port.worldState.findApproval(explicitId)
    : (allApprovals.find((a) => a.status === "pending" && matchesScopeOrBot(a)) ??
      allApprovals.find((a) => a.sourceScopeKey === scopeKey || a.targetScopeKey === scopeKey || a.sourceScopeKey?.startsWith(botPrefix)) ??
      null);

  if (!targetApproval) {
    return { outcome: "conflict", conflictCode: "not_found", reason: "当前空间未找到待处理的审批请求。", scopeKey, eventId: normalized.eventId, viaWorldRuntime };
  }

  const guardOutcome = await port.resolveApprovalWithGuard(targetApproval.id, {
    decision,
    resolvedBy: normalized.senderLabel || normalized.senderId,
    ...(note ? { note } : {}),
    ...(explicitVersion !== undefined ? { viewVersion: explicitVersion } : {}),
    interactionId: req.interactionId ?? `txt_${normalized.eventId}`,
  });

  if (guardOutcome.status === "not_found") {
    return { outcome: "conflict", conflictCode: "not_found", reason: "未找到对应的审批请求。", scopeKey, eventId: normalized.eventId, viaWorldRuntime };
  }
  if (guardOutcome.status === "duplicate") {
    return { outcome: "duplicate", duplicate: true, reason: "重复指令已幂等返回上次结果，未重复执行。", scopeKey, eventId: normalized.eventId, viaWorldRuntime, approval: guardOutcome.approval, ...(guardOutcome.effect ? { effect: guardOutcome.effect } : {}) };
  }
  if (guardOutcome.status === "stale_view" || guardOutcome.status === "already_resolved") {
    const receipt = await reply(guardOutcome.reason);
    return { outcome: "conflict", conflictCode: guardOutcome.status, reason: guardOutcome.reason, scopeKey, eventId: normalized.eventId, viaWorldRuntime, approval: guardOutcome.approval, receipts: [receipt] };
  }
  const receipt = await reply(`已通过文本指令完成审批：${guardOutcome.effect.summary}`);
  return { outcome: "approval_resolved", scopeKey, eventId: normalized.eventId, viaWorldRuntime, approval: guardOutcome.approval, effect: guardOutcome.effect, receipts: [receipt] };
}

export async function handleUnifiedControlCommand(args: {
  host: ImCommandsPort;
  trimmedText: string;
  scopeKey: string;
  activePrimary: WorldBindingRecord;
  normalized: NormalizedFrame;
  lease: WorldReplyLease | null;
  viaWorldRuntime: boolean;
}): Promise<WorldIngestResult | null> {
  const { host: port, trimmedText, scopeKey, activePrimary, normalized, lease, viaWorldRuntime } = args;
  const cmdMatch = /^\/(stop|sessions|status|relay)(?:@[A-Za-z0-9_]+)?(?:\s+(.*))?$/i.exec(trimmedText);
  if (!cmdMatch) return null;

  const cmdVerb = cmdMatch[1]!.toLowerCase();
  const sendReply = (text: string) =>
    port.deliverOutbound({
      binding: activePrimary,
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      replyToMessageId: normalized.eventId,
      text,
      markdown: activePrimary.markdown,
      lease,
    });

  if (cmdVerb === "status") {
    const statusText = formatScopeStatusMessage(port, scopeKey, activePrimary, normalized.chatLabel, normalized.topicLabel);
    const receipt = await sendReply(statusText);
    return {
      outcome: "observed",
      reason: "im_status_command",
      scopeKey,
      eventId: normalized.eventId,
      sessionId: activePrimary.sessionId,
      viaWorldRuntime,
      receipts: [receipt],
    };
  }

  const tokens = (cmdMatch[2] ?? "").trim().split(/\s+/).filter(Boolean);
  return executeSharedControlVerb({
    port,
    verb: cmdVerb as "stop" | "sessions" | "relay",
    platform: activePrimary.platform,
    botId: activePrimary.botId,
    chatKind: activePrimary.chatKind,
    scopeKey,
    eventId: normalized.eventId,
    senderId: normalized.senderId,
    ...(normalized.senderLabel ? { senderLabel: normalized.senderLabel } : {}),
    sessionId: activePrimary.sessionId,
    viaWorldRuntime,
    stopReason: "im_stop_command",
    sessionsReason: "im_sessions_command",
    stopDenyMsg: "权限不足：仅获授权的可信主人或当前任务的发起人可以在群聊中使用 /stop 中止回复。",
    sessionsDenyMsg: "权限不足：仅获授权的可信主人或私聊可使用 /sessions 查看活跃绑定会话列表。",
    relayTargetScope: tokens.find((t) => t !== "--force" && t !== "-f") ?? "",
    relayForce: tokens.includes("--force") || tokens.includes("-f"),
    relayUsageMsg: "用法：/relay <目标 scopeKey> [--force]\n例如：/relay telegram/bot1/private/12345",
    sendReply,
  });
}

export async function handleDiscordSlashCommandWithHost(
  port: ImCommandsPort,
  cmd: ParsedDiscordSlashCommand,
  req: WorldIngestRequest,
  nowMs: number,
): Promise<WorldIngestResult> {
  port.bumpInbound(nowMs);
  const allBindings = port.worldState.listBindings();
  const enabledBindings = allBindings.filter((b) => b.enabled && b.scopeKey === cmd.scopeKey);
  const primary = enabledBindings[0] ?? allBindings.find((b) => b.scopeKey === cmd.scopeKey);

  const sendSlashReply = async (text: string, sessionIdOverride?: string): Promise<WorldOutboxReceipt> => {
    if (port.transportSupervisor.getTransport("discord", cmd.botId) && cmd.interactionToken) {
      const followup = await port.transportSupervisor.callAction("discord", cmd.botId, {
        scopeKey: cmd.scopeKey,
        chatId: cmd.chatId,
        chatKind: cmd.chatKind,
        ...(cmd.threadId ? { threadId: cmd.threadId } : {}),
        action: "discord.interaction.followup",
        args: {
          ...(cmd.applicationId ? { applicationId: cmd.applicationId } : {}),
          interactionToken: cmd.interactionToken,
          content: text,
        },
        eventId: cmd.interactionId,
      });
      const receipt: WorldOutboxReceipt = {
        id: `out_${randomUUID().slice(0, 12)}`,
        scopeKey: cmd.scopeKey,
        platform: "discord",
        botId: cmd.botId,
        chatId: cmd.chatId,
        ...(cmd.threadId ? { threadId: cmd.threadId } : {}),
        replyToMessageId: cmd.interactionId,
        sessionId: sessionIdOverride ?? primary?.sessionId ?? "discord_slash",
        text,
        markdown: true,
        deliveredAt: new Date(port.now()).toISOString(),
        viaWorldRuntime: false,
        transportDelivered: followup.ok,
        ...(followup.ok ? {} : { transportError: followup.errorMessage ?? followup.errorCode }),
      };
      port.outbox.push(receipt);
      while (port.outbox.length > MAX_OUTBOX_ENTRIES) port.outbox.shift();
      port.bumpOutbound(receipt.deliveredAt);
      return receipt;
    }

    const nowIso = new Date(nowMs).toISOString();
    const syntheticBinding: WorldBindingRecord = primary ?? {
      name: `discord-slash:${cmd.botId}`,
      scopeKey: cmd.scopeKey,
      sessionId: sessionIdOverride ?? "discord_slash",
      botId: cmd.botId,
      platform: "discord",
      chatKind: cmd.chatKind,
      chatLabel: cmd.chatLabel,
      ...(cmd.topicLabel ? { topicLabel: cmd.topicLabel } : {}),
      on: "mention",
      observe: false,
      back: "reply",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: false,
      enabled: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    return await port.deliverOutbound({
      binding: sessionIdOverride ? { ...syntheticBinding, sessionId: sessionIdOverride } : syntheticBinding,
      chatId: cmd.chatId,
      ...(cmd.threadId ? { threadId: cmd.threadId } : {}),
      replyToMessageId: cmd.interactionId,
      text,
      markdown: true,
      lease: null,
      activitySummary: `已响应 Discord 斜杠命令 /${cmd.commandName}（${syntheticBinding.chatLabel}）`,
    });
  };

  if (cmd.commandName === "status") {
    const historyPolicy = port.messagingHistory.getPolicy(cmd.scopeKey);
    const localHistoryCount = port.messagingHistory.countScope(cmd.scopeKey);
    const matrix = port.buildScopeCapabilityMatrix({
      platform: "discord",
      chatKind: cmd.chatKind,
      ...(primary?.topicLabel ?? cmd.topicLabel ? { topicLabel: primary?.topicLabel ?? cmd.topicLabel } : {}),
      capabilities: {
        mentionOnly: primary ? primary.on === "mention" : true,
        observeAll: primary ? primary.on === "all" || primary.observe : false,
        proactiveSend: primary ? primary.enabled && primary.back === "send" : false,
        localHistoryEnabled: historyPolicy.retain || primary?.retainHistory === true,
        localHistoryCount,
      },
      ...(primary ? { binding: primary } : {}),
    });
    const allowedCaps = matrix.filter((c) => c.status === "allowed").map((c) => c.label).slice(0, 6);
    const lockedCaps = matrix.filter((c) => c.status === "locked").map((c) => c.label).slice(0, 4);
    const lines = [
      formatScopeStatusMessage(port, cmd.scopeKey, primary, cmd.chatLabel, cmd.topicLabel),
      `• 本机记录：${historyPolicy.retain || primary?.retainHistory ? `已开启（${localHistoryCount} 条）` : "未开启"}`,
      ...(allowedCaps.length > 0 ? [`• 可用能力：${allowedCaps.join("、")}`] : []),
      ...(lockedCaps.length > 0 ? [`• 未开通能力：${lockedCaps.join("、")}`] : []),
    ];
    const receipt = await sendSlashReply(lines.join("\n"));
    return {
      outcome: "observed",
      reason: "discord_slash_status",
      scopeKey: cmd.scopeKey,
      eventId: cmd.interactionId,
      ...(primary ? { sessionId: primary.sessionId, bindingNames: enabledBindings.map((b) => b.name) } : {}),
      receipts: [receipt],
    };
  }

  if (cmd.commandName === "stop" || cmd.commandName === "sessions" || cmd.commandName === "relay") {
    return executeSharedControlVerb({
      port,
      verb: cmd.commandName,
      platform: "discord",
      botId: cmd.botId,
      chatKind: cmd.chatKind,
      scopeKey: cmd.scopeKey,
      eventId: cmd.interactionId,
      senderId: cmd.senderId,
      ...(cmd.senderLabel ? { senderLabel: cmd.senderLabel } : {}),
      ...(primary ? { sessionId: primary.sessionId } : {}),
      stopReason: "discord_slash_stop",
      sessionsReason: "discord_slash_sessions",
      stopDenyMsg: "权限不足：仅获授权的可信主人或当前任务的发起人可以在频道中使用 /stop 中止回复。",
      sessionsDenyMsg: "权限不足：仅获授权的可信主人或私聊可使用 /sessions 查看活跃会话列表。",
      relayTargetScope: asNonEmptyString(cmd.options.target ?? cmd.options.to ?? cmd.options.scopeKey) ?? "",
      relayForce: cmd.options.force === true,
      relayUsageMsg: "用法：/relay target:<目标 scopeKey>",
      sendReply: sendSlashReply,
    });
  }

  if (cmd.commandName === "new") {
    const isAuthorized =
      cmd.chatKind === "private" ||
      req.authorizedReopen === true ||
      port.isTrustedController("discord", cmd.botId, cmd.senderId);
    if (!isAuthorized) {
      const denyMsg =
        "权限不足：仅获授权的可信主人可在频道中使用 /new 重开 AI 对话。请由可信主人操作，或前往电脑端「本机审批」处理。";
      port.recordActivity({
        kind: "approval",
        status: "warning",
        platform: "discord",
        scopeKey: cmd.scopeKey,
        chatLabel: primary?.chatLabel ?? cmd.chatLabel,
        ...(primary ? { sessionId: primary.sessionId } : {}),
        summary: `已拦截未授权的 Discord /new 指令（${cmd.senderLabel || cmd.senderId}）`,
        detail: denyMsg,
      });
      const receipt = await sendSlashReply(denyMsg);
      return { outcome: "denied", reason: "slash_new_untrusted_member", scopeKey: cmd.scopeKey, eventId: cmd.interactionId, ...(primary ? { sessionId: primary.sessionId } : {}), receipts: [receipt] };
    }
    if (!primary || enabledBindings.length === 0) {
      const receipt = await sendSlashReply("当前频道尚未绑定已启用的 AI 对话，请先在「我的机器人与群」中关联对话后再使用 /new。");
      return { outcome: "ignored", reason: "unbound", scopeKey: cmd.scopeKey, eventId: cmd.interactionId, receipts: [receipt] };
    }
    const oldSessionId = primary.sessionId;
    const created = await port.createRotatedSession(
      primary,
      `${PLATFORM_LABELS[primary.platform]} · ${primary.chatLabel}${primary.topicLabel ? ` / ${primary.topicLabel}` : ""}`,
    );
    for (const b of enabledBindings) port.worldState.patchBinding(b.name, { sessionId: created.sessionId });
    port.sync();
    const receipt = await sendSlashReply(
      `✅ 已开启全新 AI 对话（新会话：\`${created.sessionId}\`），后续消息将进入新会话继续对话。`,
      created.sessionId,
    );
    return { outcome: "rotated", scopeKey: cmd.scopeKey, eventId: cmd.interactionId, oldSessionId, newSessionId: created.sessionId, sessionId: created.sessionId, bindingNames: enabledBindings.map((b) => b.name), receipts: [receipt] };
  }

  // `/share`
  if (!primary) {
    const receipt = await sendSlashReply("当前频道尚未绑定 AI 对话，无法发起跨群共享审批。请先在「我的机器人与群」中关联对话。");
    return { outcome: "ignored", reason: "unbound", scopeKey: cmd.scopeKey, eventId: cmd.interactionId, receipts: [receipt] };
  }
  if (primary.chatKind !== "group") {
    const receipt = await sendSlashReply("私聊会话严格隔离，不允许参与跨群共享。");
    return { outcome: "denied", reason: "world_private_share_forbidden", scopeKey: cmd.scopeKey, eventId: cmd.interactionId, sessionId: primary.sessionId, receipts: [receipt] };
  }

  const rawTarget = asNonEmptyString(cmd.options.target);
  let resolvedTargetScopeKey: string | undefined;
  if (rawTarget) {
    const lowerTarget = rawTarget.toLowerCase();
    const otherGroups = allBindings.filter((b) => b.enabled && b.chatKind === "group" && b.scopeKey !== cmd.scopeKey);
    const matchedTarget =
      otherGroups.find((b) => b.scopeKey === rawTarget) ??
      otherGroups.find((b) => b.chatLabel.toLowerCase() === lowerTarget || b.chatLabel.toLowerCase().includes(lowerTarget));
    resolvedTargetScopeKey = matchedTarget?.scopeKey ?? rawTarget;
  }

  try {
    const { approval } = port.requestCrossGroupShare(cmd.scopeKey, {
      ...(resolvedTargetScopeKey ? { targetScopeKey: resolvedTargetScopeKey } : {}),
      requestedBy: cmd.senderLabel || cmd.senderId,
    });
    const receipt = await sendSlashReply(
      `🔐 已提交跨群共享本机审批（审批编号：\`${approval.id}\`，v${approval.viewVersion ?? 1}），绝不会自动跳过审批。请由获授权的主人在 Penguin「本机审批」或私聊审批卡片中确认。`,
    );
    return { outcome: "approval_requested", scopeKey: cmd.scopeKey, eventId: cmd.interactionId, sessionId: primary.sessionId, bindingNames: enabledBindings.map((b) => b.name), approval, receipts: [receipt] };
  } catch (err) {
    const receipt = await sendSlashReply(`无法发起跨群共享审批：${err instanceof Error ? err.message : String(err)}`);
    return { outcome: "denied", reason: err instanceof WorldControllerError ? err.code : "share_request_failed", scopeKey: cmd.scopeKey, eventId: cmd.interactionId, sessionId: primary.sessionId, receipts: [receipt] };
  }
}
