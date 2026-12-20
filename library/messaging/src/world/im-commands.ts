/**
 * World IM Control Commands, External Envelope Builder, Session Relay & Scope Actions.
 *
 * Responsibilities:
 * - Unified cross-platform IM control commands (`/stop`, `/status`, `/sessions`, `/relay`,
 *   `/confirm`, `/approve`, `/reject`, `/new`, `/share`) + `wstop:` callback parsing & fast-path
 * - Discord Slash Commands (`INTERACTION_CREATE` type=2)
 * - Canonical `buildExternalInboundRecords` (with `senderTrustTier` / `senderTrustLabel`,
 *   100% compatible with `parseExternalMessage`, plus multimodal image/file records)
 * - `abortScopeTurn`, `relaySession`, `listActiveSessionsSummary`, `formatScopeStatusMessage`,
 *   `formatActiveSessionsMessage`
 * - Active Pull (`getScopeHistory`), Active Push (`sendProactiveMessage`, NEVER blocked by
 *   passive outbound filters!), `callScopeAction`, `manageScopeBinding`, `splitScopeToIndependentSession`
 *
 * ZERO imports from `../world-live-controller.js`.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { toFallbackMarkdown } from "@prismshadow/a2ui";
import {
  appendAttachmentLines,
  attachedFileLine,
  imageUrlMessage,
  modelVisiblePath,
  userText,
  type AmspRecord,
} from "@prismshadow/penguin-core";
import { splitReplyLines, type MessagingTaskRunnerShape } from "../bridge.js";
import type { MessagingHistory, WorldState } from "../messaging.js";
import {
  computeScopeIsolation,
  type BindingCompatibilityInput,
  type BuildScopeCapabilityMatrixInput,
} from "../world-capabilities.js";
import type {
  WorldTransportOutboundRequest,
  WorldTransportSupervisor,
} from "../world-transports/index.js";
import {
  normalizeWorldSessionGranularity,
  type WorldAccountRecord,
  type WorldActivityEntry,
  type WorldApprovalRecord,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldCompatibilityResult,
  type WorldDeliveryRecord,
  type WorldDeliveryState,
  type WorldOutboundButton,
  type WorldOutboxReceipt,
  type WorldPlatform,
  type WorldPlatformManifest,
  type WorldRelaySessionResult,
  type WorldScopeCapabilityItem,
  type WorldScopeMessagesResponse,
  type WorldSenderTrustTier,
  type WorldSessionTriggerOrigin,
  type WorldStopTurnResult,
  type WorldWorkerRunRecord,
} from "../world-vocabulary.js";
import {
  asNonEmptyString,
  DEFAULT_WHITELIST_HINT,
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
  validateOutboundAttachments,
  WorldControllerError,
  type ActiveSessionTurn,
  type ActivityRecordInput,
  type EnvelopeAttachment,
  type NormalizedFrame,
  type ObservedNativeUsage,
  type ParsedScopeKey,
  type WorldActiveSessionsSummary,
  type WorldActiveSessionSummaryItem,
  type WorldIngestRequest,
  type WorldIngestResult,
  type WorldManageBindingArgs,
  type WorldManageBindingResult,
  type WorldProactiveSendArgs,
  type WorldProactiveSendResult,
  type WorldReplyLease,
  type WorldScopeActionArgs,
  type WorldScopeActionResult,
  type WorldSplitIndependentResult,
} from "./runtime-bridge.js";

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

// ---- Host Interface ----

export interface ImCommandsHost {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  runner: MessagingTaskRunnerShape;
  transportSupervisor: WorldTransportSupervisor;
  activeTurnsBySession: Map<string, ActiveSessionTurn>;
  activeTriggerBySession: Map<string, WorldSessionTriggerOrigin>;
  stopCallbackSessionAliases: Map<string, string>;
  lastObservedUsageBySession: Map<string, ObservedNativeUsage>;
  scopePlatformPermissions: Map<
    string,
    {
      observeAll?: boolean;
      proactiveSend?: boolean;
      receiveScope?: string;
      adminPermissions?: Record<string, boolean>;
    }
  >;
  outbox: WorldOutboxReceipt[];
  maxConcurrentWorkers: number;
  getQueuedDispatchCount: () => number;
  now: () => number;
  log: (line: string) => void;
  sync: () => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  bumpInbound: (nowMs: number) => void;
  bumpOutbound: (deliveredAt: string) => void;
  getActiveTriggerOrigin: (sessionId?: string) => WorldSessionTriggerOrigin;
  isTrustedController: (platform: WorldPlatform, botId: string, senderId?: string) => boolean;
  listWorkerRuns: (filter?: { scopeKey?: string; status?: string }) => WorldWorkerRunRecord[];
  getManifest: (platform: string) => WorldPlatformManifest;
  checkCompatibility: (input: BindingCompatibilityInput) => WorldCompatibilityResult;
  buildScopeCapabilityMatrix: (
    input: Omit<BuildScopeCapabilityMatrixInput, "worldMod">,
  ) => WorldScopeCapabilityItem[];
  recordQQBotStatePermissions: (scopeKey: string, d: Record<string, unknown>) => void;
  computeAccountFingerprint: (binding: Pick<WorldBindingRecord, "platform" | "botId">) => string;
  createProactiveDeliveryRecord: (
    binding: Pick<
      WorldBindingRecord,
      "name" | "scopeKey" | "sessionId" | "platform" | "botId" | "chatLabel"
    >,
    eventId: string,
    accountFingerprint: string,
    scopeKey: string,
  ) => WorldDeliveryRecord;
  transitionDelivery: (
    record: WorldDeliveryRecord,
    state: WorldDeliveryState,
    reason: string,
    extra?: { receiptId?: string; chatLabel?: string },
  ) => void;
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
  createRotatedSession: (
    anchor: WorldBindingRecord,
    title: string,
    previousSessionId?: string,
  ) => Promise<{ sessionId: string }>;
  hasCreateSession: () => boolean;
  requestCrossGroupShare: (
    sourceScopeKey: string,
    opts?: { targetScopeKey?: string; requestedBy?: string },
  ) => { approval: WorldApprovalRecord };
  maybeAutoDispatchApprovalCard: (approval: WorldApprovalRecord) => Promise<void>;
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
    | { status: "duplicate"; approval: WorldApprovalRecord; effect?: import("../world-vocabulary.js").WorldApprovalEffect }
    | { status: "stale_view"; approval: WorldApprovalRecord; currentViewVersion: number; reason: string }
    | { status: "already_resolved"; approval: WorldApprovalRecord; reason: string }
    | { status: "accepted"; approval: WorldApprovalRecord; effect: import("../world-vocabulary.js").WorldApprovalEffect }
  >;
}

// ---- Command & Callback Parsers ----

export function isUnifiedControlCommand(trimmedText: string): boolean {
  return /^\/(stop|sessions|status|relay)(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(trimmedText);
}

export function extractStopCallback(req: WorldIngestRequest): ParsedStopCallback | null {
  const { platform, frame } = req;

  const directData =
    asNonEmptyString(frame.callbackData) ??
    asNonEmptyString(frame.custom_id) ??
    asNonEmptyString(frame.data);
  if (directData && directData.startsWith("wstop:")) {
    const rawSessionToken = directData.slice("wstop:".length).trim();
    if (!rawSessionToken) return null;
    const botId =
      req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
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
        callbackQueryId ?? asNonEmptyString(req.interactionId) ?? `tg_stop_${randomUUID().slice(0, 10)}`,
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
        asNonEmptyString(d.id) ?? asNonEmptyString(req.interactionId) ?? `dc_stop_${randomUUID().slice(0, 10)}`,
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
  const commandName = (
    asNonEmptyString(frame.commandName) ??
    asNonEmptyString(data.name) ??
    ""
  ).toLowerCase();
  if (!commandName) return null;

  const options: Record<string, unknown> = isRecord(frame.options) ? { ...frame.options } : {};
  if (Array.isArray(data.options)) {
    for (const opt of data.options) {
      if (!isRecord(opt) || typeof opt.name !== "string") continue;
      if (!(opt.name in options)) {
        options[opt.name] = opt.value;
      }
    }
  }

  const actor =
    isRecord(d.member) && isRecord(d.member.user)
      ? d.member.user
      : isRecord(d.user)
        ? d.user
        : {};
  const senderId =
    asNonEmptyString(frame.senderId) ??
    (actor.id !== undefined && actor.id !== null ? String(actor.id) : "dc_user");
  const senderLabel = asNonEmptyString(actor.global_name ?? actor.username);
  const interactionId =
    asNonEmptyString(d.id) ??
    asNonEmptyString(req.interactionId) ??
    `dc_cmd_${randomUUID().slice(0, 10)}`;
  const interactionToken = asNonEmptyString(frame.interactionToken ?? d.token);
  const applicationId = asNonEmptyString(frame.applicationId ?? d.application_id);
  const isGroup =
    (d.guild_id !== undefined && d.guild_id !== null) ||
    (frame.guildId !== undefined && frame.guildId !== null);
  const guildId =
    asNonEmptyString(frame.guildId) ??
    (d.guild_id !== undefined && d.guild_id !== null ? String(d.guild_id) : undefined);
  const chatKind: WorldChatKind = isGroup ? "group" : "private";
  const chatId =
    asNonEmptyString(frame.channelId) ??
    (d.channel_id !== undefined && d.channel_id !== null ? String(d.channel_id) : "dc_channel");
  const threadRaw = d.thread_id ?? d.threadId;
  const threadId = threadRaw !== undefined && threadRaw !== null ? String(threadRaw) : undefined;
  const botId =
    req.botId?.trim() || (req.scopeKey ? req.scopeKey.split("/")[1] : undefined) || "default";
  const scopeKey =
    req.scopeKey?.trim() ||
    (threadId
      ? `discord/${botId}/${chatKind}/${chatId}/thread/${threadId}`
      : `discord/${botId}/${chatKind}/${chatId}`);
  const rawChannelName = asNonEmptyString(d.channel_name);
  const chatLabel = rawChannelName
    ? isGroup && !rawChannelName.startsWith("#")
      ? `#${rawChannelName}`
      : rawChannelName
    : isGroup
      ? `Discord 频道 ${chatId.slice(-6)}`
      : "Discord 私聊";
  const topicLabel = threadId
    ? (asNonEmptyString(d.thread_name) ?? `子区 ${threadId.slice(-6)}`)
    : undefined;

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
  const envelopeAttachments: EnvelopeAttachment[] = frame.attachments
    .slice(0, 4)
    .map((a) => ({ ...a }));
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
          // Non-fatal: still expose [attached file: ...] line
        }
      }
    }
  }

  if (
    text === "" &&
    envelopeAttachments.length === 0 &&
    imageRecords.length === 0 &&
    fileLines.length === 0
  ) {
    return null;
  }

  const senderTrusted = isTrustedController(binding.platform, binding.botId, frame.senderId);
  const senderTrustTier: WorldSenderTrustTier = senderTrusted
    ? "trusted_controller"
    : "untrusted_member";
  const senderTrustLabel =
    senderTrustTier === "trusted_controller" ? "授权主人/维护者" : "普通群友/外部贡献者";

  const envelopePlatform = binding.platform === "wechat" ? "qq" : binding.platform;
  const envelope: Record<string, unknown> = {
    world: 1,
    origin: {
      platform: envelopePlatform,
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
  if (fileLines.length > 0) {
    records.push(...appendAttachmentLines([], fileLines));
  }
  return records;
}

// ---- Turn Abort, Relay, Status & Active Sessions Summary ----

export async function abortScopeTurnWithHost(
  host: ImCommandsHost,
  scopeKey: string,
  opts?: { sessionId?: string; actor?: string; reason?: string },
): Promise<WorldStopTurnResult> {
  const trimmedScope = scopeKey.trim();
  const allBindings = host.worldState.listBindings();
  const enabledForScope = prioritizeExactPassThroughBindings(
    host.worldState,
    allBindings.filter((b) => b.enabled && b.scopeKey === trimmedScope),
  );

  let targetSessionId = opts?.sessionId?.trim() || enabledForScope[0]?.sessionId;
  if (!targetSessionId && trimmedScope) {
    for (const turn of host.activeTurnsBySession.values()) {
      if (turn.scopeKey === trimmedScope) {
        targetSessionId = turn.sessionId;
        break;
      }
    }
  }
  if (!targetSessionId && trimmedScope) {
    const firstSeg = trimmedScope.split("/")[0];
    if (isWorldPlatform(firstSeg)) {
      const parsed = parseScopeKey(trimmedScope, firstSeg);
      const acc = host.worldState
        .listAccounts()
        .find((a) => a.enabled && a.platform === parsed.platform && a.botId === parsed.botId);
      const accSessionId = acc?.accountSessionId ?? asNonEmptyString(acc?.config?.accountSessionId);
      if (accSessionId) targetSessionId = accSessionId;
    }
  }
  if (!targetSessionId && trimmedScope) {
    targetSessionId = allBindings.find((b) => b.scopeKey === trimmedScope)?.sessionId;
  }

  if (!targetSessionId) {
    return {
      ok: true,
      scopeKey: trimmedScope,
      aborted: false,
      summary: "当前空间尚未绑定活跃会话，暂无可中止的任务。",
    };
  }

  const activeTurn = host.activeTurnsBySession.get(targetSessionId);
  let runnerAborted = false;
  try {
    runnerAborted = Boolean(host.runner.abortTask?.(targetSessionId));
  } catch (err) {
    host.log(
      `[world] runner.abortTask failed for session=${targetSessionId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const hadActiveTurn = Boolean(activeTurn && !activeTurn.aborted);
  if (activeTurn) {
    activeTurn.aborted = true;
    try {
      activeTurn.forceFinish();
    } catch {
      // ignore cleanup error
    }
  }

  const aborted = runnerAborted || hadActiveTurn;
  const effectiveScope = trimmedScope || activeTurn?.scopeKey || "";
  const firstSeg = effectiveScope.split("/")[0];
  const platform = isWorldPlatform(firstSeg) ? firstSeg : undefined;
  const summary = aborted
    ? `⏹ 已中止当前正在执行的任务（会话 ${targetSessionId}），会话上下文已完整保留，您可以直接发送下一条消息。`
    : `当前会话（${targetSessionId}）没有正在执行的任务。`;

  host.recordActivity({
    kind: "action",
    status: aborted ? "warning" : "info",
    ...(platform ? { platform } : {}),
    ...(effectiveScope ? { scopeKey: effectiveScope } : {}),
    sessionId: targetSessionId,
    summary: aborted
      ? `已中止会话 ${targetSessionId} 的进行中任务${opts?.actor ? `（操作人：${opts.actor}）` : ""}`
      : `收到中止指令，但会话 ${targetSessionId} 当前处于空闲状态`,
    ...(opts?.reason ? { detail: opts.reason } : {}),
  });

  return {
    ok: true,
    scopeKey: effectiveScope,
    sessionId: targetSessionId,
    aborted,
    summary,
  };
}

export async function relaySessionWithHost(
  host: ImCommandsHost,
  args: {
    fromScopeKey: string;
    toScopeKey: string;
    force?: boolean;
    actor?: string;
  },
): Promise<WorldRelaySessionResult> {
  const fromScopeKey = args.fromScopeKey.trim();
  const toScopeKey = args.toScopeKey.trim();

  const validateScopeKey = (sk: string, label: string): ParsedScopeKey => {
    if (!sk) {
      throw new WorldControllerError(400, "invalid_scope_key", `${label}不能为空。`);
    }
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
    throw new WorldControllerError(
      400,
      "same_scope_key",
      "源空间与目标空间完全相同，无需进行会话接力迁移。",
    );
  }

  const allBindings = host.worldState.listBindings();
  const sourceBindings = allBindings.filter((b) => b.enabled && b.scopeKey === fromScopeKey);
  if (sourceBindings.length === 0) {
    throw new WorldControllerError(
      404,
      "source_binding_not_found",
      `源空间「${fromScopeKey}」未找到已启用的会话绑定，无法发起接力迁移。`,
    );
  }

  const primarySource = prioritizeExactPassThroughBindings(host.worldState, sourceBindings)[0]!;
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
  if (conflictingTargets.length > 0 && args.force) {
    for (const conflict of conflictingTargets) {
      host.worldState.deleteBinding(conflict.name);
      removedBindingNames.push(conflict.name);
    }
  }

  for (const src of sourceBindings) {
    host.worldState.deleteBinding(src.name);
    removedBindingNames.push(src.name);
  }

  const existingTargetMeta =
    targetBindings[0] ?? allBindings.find((b) => b.scopeKey === toScopeKey);
  const discoveredTarget = host.worldState
    .listDiscoveredScopes()
    .find((d) => d.scopeKey === toScopeKey);
  const toChatLabel =
    existingTargetMeta?.chatLabel ??
    discoveredTarget?.chatLabel ??
    (parsedTo.platform === "github"
      ? parsedTo.chatId
      : parsedTo.chatKind === "private"
        ? `${PLATFORM_LABELS[parsedTo.platform]} 私聊`
        : `${PLATFORM_LABELS[parsedTo.platform]} 群聊 ${parsedTo.chatId}`);
  const toTopicLabel =
    existingTargetMeta?.topicLabel ?? discoveredTarget?.topicLabel ?? parsedTo.threadId;

  const existingSameSessionOnTarget = targetBindings.find((b) => b.sessionId === sessionId);
  const createdBindingName =
    existingSameSessionOnTarget?.name ??
    sanitizeSlug(
      `relay-${parsedTo.platform}-${parsedTo.botId}-${parsedTo.chatId}-${sessionId.slice(-6)}`,
    );

  const createdBinding = host.worldState.upsertBinding({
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
    ...(primarySource.allowProactiveTool !== undefined
      ? { allowProactiveTool: primarySource.allowProactiveTool }
      : {}),
    ...(primarySource.syncDesktopOutput !== undefined
      ? { syncDesktopOutput: primarySource.syncDesktopOutput }
      : {}),
    ...(primarySource.inboundFilter ? { inboundFilter: primarySource.inboundFilter } : {}),
    ...(primarySource.outboundFilter ? { outboundFilter: primarySource.outboundFilter } : {}),
    enabled: true,
  });
  host.worldState.deleteDiscoveredScope(toScopeKey);
  host.sync();

  const fromLabel = primarySource.chatLabel || fromScopeKey;
  const toLabel = createdBinding.chatLabel || toScopeKey;
  const notifiedScopes: Array<{ scopeKey: string; delivered: boolean; reason?: string }> = [];

  const notifyOne = async (
    targetScope: string,
    bindingForSend: WorldBindingRecord,
    parsedScope: ParsedScopeKey,
    text: string,
  ) => {
    const perms = host.scopePlatformPermissions.get(targetScope);
    if (perms?.proactiveSend === false) {
      notifiedScopes.push({
        scopeKey: targetScope,
        delivered: false,
        reason: "平台侧未开通主动发消息权限",
      });
      return;
    }
    try {
      const receipt = await host.deliverOutbound({
        binding: bindingForSend,
        chatId: parsedScope.chatId,
        ...(parsedScope.threadId ? { threadId: parsedScope.threadId } : {}),
        text,
        markdown: bindingForSend.markdown,
        lease: null,
        activitySummary: `已向 ${PLATFORM_LABELS[bindingForSend.platform]}「${bindingForSend.chatLabel}」发送会话接力通知`,
      });
      if (receipt.transportDelivered === false) {
        notifiedScopes.push({
          scopeKey: targetScope,
          delivered: false,
          reason: receipt.transportError ?? "transport_send_failed",
        });
      } else {
        notifiedScopes.push({ scopeKey: targetScope, delivered: true });
      }
    } catch (err) {
      notifiedScopes.push({
        scopeKey: targetScope,
        delivered: false,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  };

  await notifyOne(
    fromScopeKey,
    primarySource,
    parsedFrom,
    `📋 本会话已接力迁移至「${toLabel}」，后续对话将在目标空间继续。`,
  );
  await notifyOne(
    toScopeKey,
    createdBinding,
    parsedTo,
    `📋 已接力来自「${fromLabel}」的会话上下文（原聊天历史保留在源空间，AI 记忆已无缝衔接）。`,
  );

  const summary = `已将会话 ${sessionId} 从「${fromLabel}」（${fromScopeKey}）接力迁移至「${toLabel}」（${toScopeKey}）。`;
  host.recordActivity({
    kind: "isolation",
    status: "ok",
    platform: createdBinding.platform,
    scopeKey: toScopeKey,
    chatLabel: toLabel,
    sessionId,
    summary: `${summary}${args.actor ? `（操作人：${args.actor}）` : ""}`,
  });

  return {
    ok: true,
    fromScopeKey,
    toScopeKey,
    sessionId,
    removedBindingNames,
    createdBindingName,
    notifiedScopes,
    summary,
  };
}

export function listActiveSessionsSummaryWithHost(
  host: ImCommandsHost,
  filter?: {
    accountName?: string;
    platform?: WorldPlatform;
    botId?: string;
  },
): WorldActiveSessionsSummary {
  const accounts = host.worldState.listAccounts();
  const accountByBot = new Map<string, WorldAccountRecord>();
  for (const acc of accounts) {
    const k = `${acc.platform}:${acc.botId}`;
    if (!accountByBot.has(k) || acc.enabled) {
      accountByBot.set(k, acc);
    }
  }

  let filterPlatform = filter?.platform;
  let filterBotId = filter?.botId?.trim() || undefined;
  if (filter?.accountName?.trim()) {
    const acc = host.worldState.findAccount(filter.accountName.trim());
    if (acc) {
      filterPlatform = acc.platform;
      filterBotId = acc.botId;
    } else {
      return {
        sessions: [],
        activeWorkerCount: host.listWorkerRuns({ status: "running" }).length,
        maxConcurrentWorkers: host.maxConcurrentWorkers,
        queuedDispatchCount: host.getQueuedDispatchCount(),
      };
    }
  }

  const workers = host.listWorkerRuns();
  const workerBySession = new Map<string, WorldWorkerRunRecord>();
  const workerByScope = new Map<string, WorldWorkerRunRecord>();
  for (const w of workers) {
    if (!workerBySession.has(w.sessionId)) workerBySession.set(w.sessionId, w);
    if (!workerByScope.has(w.scopeKey) || w.status === "running") {
      workerByScope.set(w.scopeKey, w);
    }
  }

  const nowMs = host.now();
  const enabledBindings = host.worldState.listBindings().filter((b) => {
    if (!b.enabled) return false;
    if (filterPlatform && b.platform !== filterPlatform) return false;
    if (filterBotId && b.botId !== filterBotId) return false;
    return true;
  });

  const sessions: WorldActiveSessionSummaryItem[] = enabledBindings.map((b) => {
    const acc = accountByBot.get(`${b.platform}:${b.botId}`);
    const accGranularity = acc
      ? (acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity))
      : "per_channel";
    const accSessionId = acc
      ? (acc.accountSessionId ?? asNonEmptyString(acc.config.accountSessionId))
      : undefined;
    const isPassThrough = Boolean(
      acc && accGranularity === "per_account" && accSessionId && b.sessionId !== accSessionId,
    );
    const turn = host.activeTurnsBySession.get(b.sessionId);
    const running = Boolean(turn && !turn.aborted);
    const worker = workerBySession.get(b.sessionId) ?? workerByScope.get(b.scopeKey);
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
      isPassThrough,
      activeTurn: running,
      ...(running && turn
        ? {
            activeTurnElapsedMs: Math.max(0, nowMs - turn.startedAtMs),
            activeTurnStepCount: turn.stepCount,
            ...(turn.lastTool ? { activeTurnLastTool: turn.lastTool } : {}),
          }
        : {}),
      ...(worker
        ? {
            workerStatus: worker.status,
            ...(worker.branch ? { workerBranch: worker.branch } : {}),
            ...(worker.prUrl ? { prUrl: worker.prUrl } : {}),
          }
        : {}),
    };
  });

  const activeWorkerCount = workers.filter((w) => w.status === "running").length;
  return {
    sessions,
    activeWorkerCount,
    maxConcurrentWorkers: host.maxConcurrentWorkers,
    queuedDispatchCount: host.getQueuedDispatchCount(),
  };
}

export function formatScopeStatusMessage(
  host: ImCommandsHost,
  scopeKey: string,
  primary: WorldBindingRecord | undefined,
  fallbackChatLabel: string,
  fallbackTopicLabel?: string,
): string {
  const allBindings = host.worldState.listBindings();
  const accounts = host.worldState.listAccounts();
  const firstSeg = scopeKey.split("/")[0];
  const platform: WorldPlatform = primary?.platform ?? (isWorldPlatform(firstSeg) ? firstSeg : "qq");
  const botId = primary?.botId ?? (scopeKey.split("/")[1] || "default");
  const acc = accounts.find((a) => a.platform === platform && a.botId === botId);
  const accGranularity = acc
    ? (acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity))
    : "per_channel";
  const accSessionId = acc
    ? (acc.accountSessionId ?? asNonEmptyString(acc.config.accountSessionId))
    : undefined;
  const isPassThrough = Boolean(
    primary?.enabled &&
      acc &&
      accGranularity === "per_account" &&
      accSessionId &&
      primary.sessionId !== accSessionId,
  );

  const isolation = computeScopeIsolation(scopeKey, allBindings, []);
  const activeTurn = primary ? host.activeTurnsBySession.get(primary.sessionId) : undefined;
  const turnRunning = Boolean(activeTurn && !activeTurn.aborted);
  const elapsedMs = turnRunning && activeTurn ? Math.max(0, host.now() - activeTurn.startedAtMs) : 0;
  const workers = host.listWorkerRuns();
  const activeWorkers = workers.filter((w) => w.status === "running").length;
  const observedUsage = primary ? host.lastObservedUsageBySession.get(primary.sessionId) : undefined;

  const chatLabel = primary?.chatLabel ?? fallbackChatLabel;
  const topicLabel = primary?.topicLabel ?? fallbackTopicLabel;
  const lines = [
    `📊 空间状态：${chatLabel}${topicLabel ? ` / ${topicLabel}` : ""}`,
    `• 空间标识：${scopeKey}`,
    primary
      ? `• 绑定会话：${primary.sessionId}（${primary.enabled ? "已启用" : "已暂停"}，唤醒=${primary.on}，回发=${primary.back}）`
      : "• 绑定会话：未绑定",
    `• 隔离/路由：${isolation.label}${isPassThrough ? " · Pass-Through 直通模式" : ""}`,
    turnRunning && activeTurn
      ? `• 当前任务：运行中（已耗时 ${elapsedMs}ms / ${(elapsedMs / 1000).toFixed(1)}s${activeTurn.stepCount > 0 ? `，步骤 ${activeTurn.stepCount}` : ""}${activeTurn.lastTool ? `，最近工具 ${activeTurn.lastTool}` : ""}）`
      : "• 当前任务：空闲",
    `• 排队消息数：${host.getQueuedDispatchCount()}`,
    `• 活跃 Worker：${activeWorkers} / ${host.maxConcurrentWorkers}`,
  ];
  if (observedUsage) {
    const parts: string[] = [];
    if (observedUsage.inputTokens !== undefined) parts.push(`输入 ${observedUsage.inputTokens}`);
    if (observedUsage.outputTokens !== undefined) parts.push(`输出 ${observedUsage.outputTokens}`);
    if (observedUsage.totalTokens !== undefined) parts.push(`总计 ${observedUsage.totalTokens}`);
    if (parts.length > 0) {
      lines.push(`• 原生用量（实测）：${parts.join(" / ")} tokens`);
    }
  }
  return lines.join("\n");
}

export function formatActiveSessionsMessage(summary: WorldActiveSessionsSummary): string {
  const header = `📋 活跃绑定会话列表（共 ${summary.sessions.length} 项 · 活跃 Worker ${summary.activeWorkerCount} / ${summary.maxConcurrentWorkers} · 排队消息 ${summary.queuedDispatchCount}）`;
  if (summary.sessions.length === 0) {
    return `${header}\n当前该机器人暂无已启用的绑定会话。`;
  }
  const lines = summary.sessions.slice(0, 20).map((s, idx) => {
    const tags: string[] = [];
    if (s.isPassThrough) tags.push("Pass-Through直通");
    if (s.activeTurn) {
      const sec = ((s.activeTurnElapsedMs ?? 0) / 1000).toFixed(1);
      tags.push(`运行中 ${sec}s`);
    } else {
      tags.push("空闲");
    }
    if (s.workerStatus) {
      tags.push(`Worker:${s.workerStatus}${s.workerBranch ? `@${s.workerBranch}` : ""}`);
    }
    return `${idx + 1}. ${s.chatLabel}${s.topicLabel ? ` / ${s.topicLabel}` : ""} → 会话 ${s.sessionId} [${tags.join(" · ")}]\n   scope: ${s.scopeKey}${s.prUrl ? `\n   PR: ${s.prUrl}` : ""}`;
  });
  return [header, ...lines].join("\n");
}

// ---- Fast-Path Inbound Command Handlers ----

export async function handleStopCallbackFrame(
  host: ImCommandsHost,
  req: WorldIngestRequest,
  stopCb: ParsedStopCallback,
  nowMs: number,
): Promise<WorldIngestResult> {
  const targetSessionId =
    host.stopCallbackSessionAliases.get(stopCb.rawSessionToken) ?? stopCb.rawSessionToken;
  const activeTurn = host.activeTurnsBySession.get(targetSessionId);
  const triggerOrigin = host.activeTriggerBySession.get(targetSessionId);
  const bindingForSession = host.worldState
    .listBindings()
    .find((b) => b.enabled && b.sessionId === targetSessionId);
  const resolvedScope =
    stopCb.scopeKey ??
    activeTurn?.scopeKey ??
    bindingForSession?.scopeKey ??
    `${req.platform}/${stopCb.botId}`;
  const callerId = stopCb.senderId?.trim();
  const isTrusted = callerId ? host.isTrustedController(req.platform, stopCb.botId, callerId) : false;
  const isDm = stopCb.chatKind === "private";
  const isOriginatingSender = Boolean(
    callerId &&
      ((activeTurn?.senderId && activeTurn.senderId === callerId) ||
        (triggerOrigin?.senderId && triggerOrigin.senderId === callerId)),
  );

  const answerTelegramCb = async (toastText: string, showAlert = false) => {
    if (
      req.platform === "telegram" &&
      stopCb.callbackQueryId &&
      host.transportSupervisor.getTransport("telegram", stopCb.botId)
    ) {
      await host.transportSupervisor
        .callAction("telegram", stopCb.botId, {
          scopeKey: resolvedScope,
          chatId: stopCb.chatId ?? "0",
          chatKind: stopCb.chatKind ?? "group",
          ...(stopCb.threadId ? { threadId: stopCb.threadId } : {}),
          action: "telegram.callback.answer",
          args: {
            callbackQueryId: stopCb.callbackQueryId,
            text: toastText,
            showAlert,
          },
        })
        .catch(() => {});
    }
  };

  if (!isTrusted && !isDm && !isOriginatingSender) {
    const denyMsg =
      "权限不足：仅获授权的可信主人或当前任务的发起人可以点击停止按钮中止回复。";
    host.recordActivity({
      kind: "action",
      status: "warning",
      platform: req.platform,
      scopeKey: resolvedScope,
      sessionId: targetSessionId,
      summary: `已拦截未授权的停止按钮点击（${stopCb.senderLabel || stopCb.senderId || "unknown"}）`,
      detail: denyMsg,
    });
    await answerTelegramCb(denyMsg, true);
    return {
      outcome: "denied",
      reason: "stop_unauthorized",
      scopeKey: resolvedScope,
      eventId: stopCb.interactionId,
      sessionId: targetSessionId,
    };
  }

  const stopRes = await abortScopeTurnWithHost(host, resolvedScope, {
    sessionId: targetSessionId,
    ...(stopCb.senderLabel || stopCb.senderId ? { actor: stopCb.senderLabel || stopCb.senderId } : {}),
    reason: "button_stop",
  });
  await answerTelegramCb(stopRes.aborted ? "⏹ 已停止当前任务" : "当前无正在运行的任务", false);
  host.bumpInbound(nowMs);
  return {
    outcome: "observed",
    reason: stopRes.aborted ? "turn_aborted" : "turn_not_running",
    scopeKey: resolvedScope,
    eventId: stopCb.interactionId,
    ...(stopRes.sessionId ? { sessionId: stopRes.sessionId } : {}),
  };
}

export async function handleTextApprovalCommand(args: {
  host: ImCommandsHost;
  trimmedText: string;
  scopeKey: string;
  activePrimary: WorldBindingRecord;
  normalized: NormalizedFrame;
  lease: WorldReplyLease | null;
  viaWorldRuntime: boolean;
  req: WorldIngestRequest;
}): Promise<WorldIngestResult | null> {
  const { host, trimmedText, scopeKey, activePrimary, normalized, lease, viaWorldRuntime, req } = args;
  const textApprovalCmd =
    /^\/(confirm|approve|reject)(?:\s+(apr_[A-Za-z0-9_-]+))?(?:\s+v(\d+))?(?:\s+(.*))?$/i.exec(
      trimmedText,
    );
  if (!textApprovalCmd) return null;

  const senderIsTrusted = host.isTrustedController(
    activePrimary.platform,
    activePrimary.botId,
    normalized.senderId,
  );

  if (activePrimary.chatKind !== "private") {
    const denyMsg =
      "为防止群内越权，审批不能在群聊里直接通过 /confirm 确认。请由获授权的主人在电脑端「本机审批」弹窗点击，或私聊机器人发送 /confirm 确认。";
    host.recordActivity({
      kind: "approval",
      status: "warning",
      platform: activePrimary.platform,
      scopeKey,
      chatLabel: activePrimary.chatLabel,
      sessionId: activePrimary.sessionId,
      summary: `已拦截群内越权审批指令（${normalized.senderLabel || normalized.senderId}）`,
      detail: denyMsg,
    });
    const receipt = await host.deliverOutbound({
      binding: activePrimary,
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      replyToMessageId: normalized.eventId,
      text: denyMsg,
      markdown: activePrimary.markdown,
      lease,
    });
    return {
      outcome: "denied",
      reason: "approval_group_forbidden",
      scopeKey,
      eventId: normalized.eventId,
      viaWorldRuntime,
      receipts: [receipt],
    };
  }

  if (!senderIsTrusted) {
    const denyMsg =
      "权限不足：你当前不是获授权的可信主人，无法通过私聊确认审批。请在电脑端「本机审批」处理，或先在「我的机器人与群 → 谁可以指挥机器人」中授予可信主人权限。";
    host.recordActivity({
      kind: "approval",
      status: "warning",
      platform: activePrimary.platform,
      scopeKey,
      chatLabel: activePrimary.chatLabel,
      sessionId: activePrimary.sessionId,
      summary: `已拦截未授权私聊审批指令（${normalized.senderLabel || normalized.senderId}）`,
      detail: denyMsg,
    });
    const receipt = await host.deliverOutbound({
      binding: activePrimary,
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      replyToMessageId: normalized.eventId,
      text: denyMsg,
      markdown: activePrimary.markdown,
      lease,
    });
    return {
      outcome: "denied",
      reason: "approval_untrusted_sender",
      scopeKey,
      eventId: normalized.eventId,
      viaWorldRuntime,
      receipts: [receipt],
    };
  }

  const cmdVerb = textApprovalCmd[1]!.toLowerCase();
  const decision: "approved" | "rejected" = cmdVerb === "reject" ? "rejected" : "approved";
  const explicitId = textApprovalCmd[2];
  const explicitVersion = textApprovalCmd[3] ? Number(textApprovalCmd[3]) : undefined;
  const note = textApprovalCmd[4]?.trim() || undefined;
  const allApprovals = host.worldState.listApprovals();
  const botPrefix = `${activePrimary.platform}/${activePrimary.botId}/`;
  const targetApproval = explicitId
    ? host.worldState.findApproval(explicitId)
    : (allApprovals.find(
        (a) =>
          a.status === "pending" &&
          (a.sourceScopeKey === scopeKey ||
            a.targetScopeKey === scopeKey ||
            a.sourceScopeKey?.startsWith(botPrefix) ||
            a.targetScopeKey?.startsWith(botPrefix)),
      ) ??
      allApprovals.find(
        (a) =>
          a.sourceScopeKey === scopeKey ||
          a.targetScopeKey === scopeKey ||
          a.sourceScopeKey?.startsWith(botPrefix),
      ) ??
      null);

  if (!targetApproval) {
    return {
      outcome: "conflict",
      conflictCode: "not_found",
      reason: "当前空间未找到待处理的审批请求。",
      scopeKey,
      eventId: normalized.eventId,
      viaWorldRuntime,
    };
  }

  const guardOutcome = await host.resolveApprovalWithGuard(targetApproval.id, {
    decision,
    resolvedBy: normalized.senderLabel || normalized.senderId,
    ...(note ? { note } : {}),
    ...(explicitVersion !== undefined ? { viewVersion: explicitVersion } : {}),
    interactionId: req.interactionId ?? `txt_${normalized.eventId}`,
  });

  if (guardOutcome.status === "not_found") {
    return {
      outcome: "conflict",
      conflictCode: "not_found",
      reason: "未找到对应的审批请求。",
      scopeKey,
      eventId: normalized.eventId,
      viaWorldRuntime,
    };
  }
  if (guardOutcome.status === "duplicate") {
    return {
      outcome: "duplicate",
      duplicate: true,
      reason: "重复指令已幂等返回上次结果，未重复执行。",
      scopeKey,
      eventId: normalized.eventId,
      viaWorldRuntime,
      approval: guardOutcome.approval,
      ...(guardOutcome.effect ? { effect: guardOutcome.effect } : {}),
    };
  }
  if (guardOutcome.status === "stale_view" || guardOutcome.status === "already_resolved") {
    const receipt = await host.deliverOutbound({
      binding: activePrimary,
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      replyToMessageId: normalized.eventId,
      text: guardOutcome.reason,
      markdown: activePrimary.markdown,
      lease,
    });
    return {
      outcome: "conflict",
      conflictCode: guardOutcome.status,
      reason: guardOutcome.reason,
      scopeKey,
      eventId: normalized.eventId,
      viaWorldRuntime,
      approval: guardOutcome.approval,
      receipts: [receipt],
    };
  }
  const receipt = await host.deliverOutbound({
    binding: activePrimary,
    chatId: normalized.chatId,
    threadId: normalized.threadId,
    replyToMessageId: normalized.eventId,
    text: `已通过文本指令完成审批：${guardOutcome.effect.summary}`,
    markdown: activePrimary.markdown,
    lease,
  });
  return {
    outcome: "approval_resolved",
    scopeKey,
    eventId: normalized.eventId,
    viaWorldRuntime,
    approval: guardOutcome.approval,
    effect: guardOutcome.effect,
    receipts: [receipt],
  };
}

export async function handleUnifiedControlCommand(args: {
  host: ImCommandsHost;
  trimmedText: string;
  scopeKey: string;
  activePrimary: WorldBindingRecord;
  normalized: NormalizedFrame;
  lease: WorldReplyLease | null;
  viaWorldRuntime: boolean;
}): Promise<WorldIngestResult | null> {
  const { host, trimmedText, scopeKey, activePrimary, normalized, lease, viaWorldRuntime } = args;
  const unifiedCmdMatch = /^\/(stop|sessions|status|relay)(?:@[A-Za-z0-9_]+)?(?:\s+(.*))?$/i.exec(
    trimmedText,
  );
  if (!unifiedCmdMatch) return null;

  const cmdVerb = unifiedCmdMatch[1]!.toLowerCase();
  const cmdArgStr = (unifiedCmdMatch[2] ?? "").trim();
  const senderIsTrusted = host.isTrustedController(
    activePrimary.platform,
    activePrimary.botId,
    normalized.senderId,
  );

  if (cmdVerb === "stop") {
    const activeTurn = host.activeTurnsBySession.get(activePrimary.sessionId);
    const triggerOrigin = host.activeTriggerBySession.get(activePrimary.sessionId);
    const isOriginatingSender = Boolean(
      normalized.senderId &&
        ((activeTurn?.senderId && activeTurn.senderId === normalized.senderId) ||
          (triggerOrigin?.senderId && triggerOrigin.senderId === normalized.senderId)),
    );
    if (activePrimary.chatKind !== "private" && !senderIsTrusted && !isOriginatingSender) {
      const denyMsg =
        "权限不足：仅获授权的可信主人或当前任务的发起人可以在群聊中使用 /stop 中止回复。";
      const receipt = await host.deliverOutbound({
        binding: activePrimary,
        chatId: normalized.chatId,
        threadId: normalized.threadId,
        replyToMessageId: normalized.eventId,
        text: denyMsg,
        markdown: activePrimary.markdown,
        lease,
      });
      return {
        outcome: "denied",
        reason: "stop_unauthorized",
        scopeKey,
        eventId: normalized.eventId,
        sessionId: activePrimary.sessionId,
        viaWorldRuntime,
        receipts: [receipt],
      };
    }
    const stopRes = await abortScopeTurnWithHost(host, scopeKey, {
      sessionId: activePrimary.sessionId,
      actor: normalized.senderLabel || normalized.senderId,
      reason: "im_stop_command",
    });
    const receipt = await host.deliverOutbound({
      binding: activePrimary,
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      replyToMessageId: normalized.eventId,
      text: stopRes.summary,
      markdown: activePrimary.markdown,
      lease,
    });
    return {
      outcome: "observed",
      reason: stopRes.aborted ? "turn_aborted" : "turn_not_running",
      scopeKey,
      eventId: normalized.eventId,
      sessionId: stopRes.sessionId ?? activePrimary.sessionId,
      viaWorldRuntime,
      receipts: [receipt],
    };
  }

  if (cmdVerb === "sessions") {
    if (activePrimary.chatKind !== "private" && !senderIsTrusted) {
      const denyMsg =
        "权限不足：仅获授权的可信主人或私聊可使用 /sessions 查看活跃绑定会话列表。";
      const receipt = await host.deliverOutbound({
        binding: activePrimary,
        chatId: normalized.chatId,
        threadId: normalized.threadId,
        replyToMessageId: normalized.eventId,
        text: denyMsg,
        markdown: activePrimary.markdown,
        lease,
      });
      return {
        outcome: "denied",
        reason: "sessions_unauthorized",
        scopeKey,
        eventId: normalized.eventId,
        sessionId: activePrimary.sessionId,
        viaWorldRuntime,
        receipts: [receipt],
      };
    }
    const summary = listActiveSessionsSummaryWithHost(host, {
      platform: activePrimary.platform,
      botId: activePrimary.botId,
    });
    const receipt = await host.deliverOutbound({
      binding: activePrimary,
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      replyToMessageId: normalized.eventId,
      text: formatActiveSessionsMessage(summary),
      markdown: activePrimary.markdown,
      lease,
    });
    return {
      outcome: "observed",
      reason: "im_sessions_command",
      scopeKey,
      eventId: normalized.eventId,
      sessionId: activePrimary.sessionId,
      viaWorldRuntime,
      receipts: [receipt],
    };
  }

  if (cmdVerb === "status") {
    const statusText = formatScopeStatusMessage(
      host,
      scopeKey,
      activePrimary,
      normalized.chatLabel,
      normalized.topicLabel,
    );
    const receipt = await host.deliverOutbound({
      binding: activePrimary,
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      replyToMessageId: normalized.eventId,
      text: statusText,
      markdown: activePrimary.markdown,
      lease,
    });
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

  // `/relay <targetScopeKey> [--force]` — strictly trusted_controller only!
  if (!senderIsTrusted) {
    const denyMsg =
      "权限不足：/relay 会话接力迁移仅限获授权的可信主人执行。请先在电脑端「我的机器人与群 → 谁可以指挥机器人」中完成授权。";
    const receipt = await host.deliverOutbound({
      binding: activePrimary,
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      replyToMessageId: normalized.eventId,
      text: denyMsg,
      markdown: activePrimary.markdown,
      lease,
    });
    return {
      outcome: "denied",
      reason: "relay_unauthorized",
      scopeKey,
      eventId: normalized.eventId,
      sessionId: activePrimary.sessionId,
      viaWorldRuntime,
      receipts: [receipt],
    };
  }
  const tokens = cmdArgStr.split(/\s+/).filter(Boolean);
  const force = tokens.includes("--force") || tokens.includes("-f");
  const toScopeKey = tokens.find((t) => t !== "--force" && t !== "-f") ?? "";
  if (!toScopeKey) {
    const receipt = await host.deliverOutbound({
      binding: activePrimary,
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      replyToMessageId: normalized.eventId,
      text: "用法：/relay <目标 scopeKey> [--force]\n例如：/relay telegram/bot1/private/12345",
      markdown: activePrimary.markdown,
      lease,
    });
    return {
      outcome: "observed",
      reason: "relay_usage_hint",
      scopeKey,
      eventId: normalized.eventId,
      sessionId: activePrimary.sessionId,
      viaWorldRuntime,
      receipts: [receipt],
    };
  }
  try {
    const relayRes = await relaySessionWithHost(host, {
      fromScopeKey: scopeKey,
      toScopeKey,
      force,
      actor: normalized.senderLabel || normalized.senderId,
    });
    const receipt = await host.deliverOutbound({
      binding: activePrimary,
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      replyToMessageId: normalized.eventId,
      text: `✅ ${relayRes.summary}`,
      markdown: activePrimary.markdown,
      lease,
    });
    return {
      outcome: "observed",
      reason: "session_relayed",
      scopeKey,
      eventId: normalized.eventId,
      sessionId: relayRes.sessionId,
      viaWorldRuntime,
      receipts: [receipt],
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const receipt = await host.deliverOutbound({
      binding: activePrimary,
      chatId: normalized.chatId,
      threadId: normalized.threadId,
      replyToMessageId: normalized.eventId,
      text: `❌ 会话接力迁移失败：${errMsg}`,
      markdown: activePrimary.markdown,
      lease,
    });
    return {
      outcome: err instanceof WorldControllerError && err.statusCode === 409 ? "conflict" : "denied",
      reason: err instanceof WorldControllerError ? err.code : "relay_failed",
      scopeKey,
      eventId: normalized.eventId,
      sessionId: activePrimary.sessionId,
      viaWorldRuntime,
      receipts: [receipt],
    };
  }
}

export async function handleDiscordSlashCommandWithHost(
  host: ImCommandsHost,
  cmd: ParsedDiscordSlashCommand,
  req: WorldIngestRequest,
  nowMs: number,
): Promise<WorldIngestResult> {
  host.bumpInbound(nowMs);

  const allBindings = host.worldState.listBindings();
  const enabledBindings = allBindings.filter((b) => b.enabled && b.scopeKey === cmd.scopeKey);
  const primary = enabledBindings[0] ?? allBindings.find((b) => b.scopeKey === cmd.scopeKey);

  const sendSlashReply = async (text: string, sessionIdOverride?: string): Promise<WorldOutboxReceipt> => {
    const hasLiveTransport = Boolean(host.transportSupervisor.getTransport("discord", cmd.botId));
    if (hasLiveTransport && cmd.interactionToken) {
      const followup = await host.transportSupervisor.callAction("discord", cmd.botId, {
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
        deliveredAt: new Date(host.now()).toISOString(),
        viaWorldRuntime: false,
        transportDelivered: followup.ok,
        ...(followup.ok ? {} : { transportError: followup.errorMessage ?? followup.errorCode }),
      };
      host.outbox.push(receipt);
      while (host.outbox.length > MAX_OUTBOX_ENTRIES) host.outbox.shift();
      host.bumpOutbound(receipt.deliveredAt);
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
    return await host.deliverOutbound({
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
    const historyPolicy = host.messagingHistory.getPolicy(cmd.scopeKey);
    const localHistoryCount = host.messagingHistory.countScope(cmd.scopeKey);
    const matrix = host.buildScopeCapabilityMatrix({
      platform: "discord",
      chatKind: cmd.chatKind,
      ...(primary?.topicLabel ?? cmd.topicLabel
        ? { topicLabel: primary?.topicLabel ?? cmd.topicLabel }
        : {}),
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
    const statusText = formatScopeStatusMessage(
      host,
      cmd.scopeKey,
      primary,
      cmd.chatLabel,
      cmd.topicLabel,
    );
    const lines = [
      statusText,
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

  if (cmd.commandName === "stop") {
    const activeTurn = primary ? host.activeTurnsBySession.get(primary.sessionId) : undefined;
    const triggerOrigin = primary ? host.activeTriggerBySession.get(primary.sessionId) : undefined;
    const isTrusted = host.isTrustedController("discord", cmd.botId, cmd.senderId);
    const isOriginating = Boolean(
      cmd.senderId &&
        ((activeTurn?.senderId && activeTurn.senderId === cmd.senderId) ||
          (triggerOrigin?.senderId && triggerOrigin.senderId === cmd.senderId)),
    );
    if (cmd.chatKind !== "private" && !isTrusted && !isOriginating) {
      const denyMsg =
        "权限不足：仅获授权的可信主人或当前任务的发起人可以在频道中使用 /stop 中止回复。";
      const receipt = await sendSlashReply(denyMsg);
      return {
        outcome: "denied",
        reason: "stop_unauthorized",
        scopeKey: cmd.scopeKey,
        eventId: cmd.interactionId,
        ...(primary ? { sessionId: primary.sessionId } : {}),
        receipts: [receipt],
      };
    }
    const stopRes = await abortScopeTurnWithHost(host, cmd.scopeKey, {
      ...(primary ? { sessionId: primary.sessionId } : {}),
      actor: cmd.senderLabel || cmd.senderId,
      reason: "discord_slash_stop",
    });
    const receipt = await sendSlashReply(stopRes.summary, stopRes.sessionId);
    return {
      outcome: "observed",
      reason: stopRes.aborted ? "turn_aborted" : "turn_not_running",
      scopeKey: cmd.scopeKey,
      eventId: cmd.interactionId,
      ...(stopRes.sessionId ? { sessionId: stopRes.sessionId } : {}),
      receipts: [receipt],
    };
  }

  if (cmd.commandName === "sessions") {
    const isTrusted = host.isTrustedController("discord", cmd.botId, cmd.senderId);
    if (cmd.chatKind !== "private" && !isTrusted) {
      const receipt = await sendSlashReply(
        "权限不足：仅获授权的可信主人或私聊可使用 /sessions 查看活跃会话列表。",
      );
      return {
        outcome: "denied",
        reason: "sessions_unauthorized",
        scopeKey: cmd.scopeKey,
        eventId: cmd.interactionId,
        receipts: [receipt],
      };
    }
    const summary = listActiveSessionsSummaryWithHost(host, {
      platform: "discord",
      botId: cmd.botId,
    });
    const receipt = await sendSlashReply(formatActiveSessionsMessage(summary));
    return {
      outcome: "observed",
      reason: "discord_slash_sessions",
      scopeKey: cmd.scopeKey,
      eventId: cmd.interactionId,
      receipts: [receipt],
    };
  }

  if (cmd.commandName === "relay") {
    const isTrusted = host.isTrustedController("discord", cmd.botId, cmd.senderId);
    if (!isTrusted) {
      const receipt = await sendSlashReply("权限不足：/relay 会话接力迁移仅限获授权的可信主人执行。");
      return {
        outcome: "denied",
        reason: "relay_unauthorized",
        scopeKey: cmd.scopeKey,
        eventId: cmd.interactionId,
        receipts: [receipt],
      };
    }
    const targetScope = asNonEmptyString(cmd.options.target ?? cmd.options.to ?? cmd.options.scopeKey) ?? "";
    const force = cmd.options.force === true;
    if (!targetScope) {
      const receipt = await sendSlashReply("用法：/relay target:<目标 scopeKey>");
      return {
        outcome: "observed",
        reason: "relay_usage_hint",
        scopeKey: cmd.scopeKey,
        eventId: cmd.interactionId,
        receipts: [receipt],
      };
    }
    try {
      const relayRes = await relaySessionWithHost(host, {
        fromScopeKey: cmd.scopeKey,
        toScopeKey: targetScope,
        force,
        actor: cmd.senderLabel || cmd.senderId,
      });
      const receipt = await sendSlashReply(`✅ ${relayRes.summary}`, relayRes.sessionId);
      return {
        outcome: "observed",
        reason: "session_relayed",
        scopeKey: cmd.scopeKey,
        eventId: cmd.interactionId,
        sessionId: relayRes.sessionId,
        receipts: [receipt],
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const receipt = await sendSlashReply(`❌ 会话接力迁移失败：${errMsg}`);
      return {
        outcome: err instanceof WorldControllerError && err.statusCode === 409 ? "conflict" : "denied",
        reason: err instanceof WorldControllerError ? err.code : "relay_failed",
        scopeKey: cmd.scopeKey,
        eventId: cmd.interactionId,
        receipts: [receipt],
      };
    }
  }

  if (cmd.commandName === "new") {
    const isAuthorized =
      cmd.chatKind === "private" ||
      req.authorizedReopen === true ||
      host.isTrustedController("discord", cmd.botId, cmd.senderId);
    if (!isAuthorized) {
      const denyMsg =
        "权限不足：仅获授权的可信主人可在频道中使用 /new 重开 AI 对话。请由可信主人操作，或前往电脑端「本机审批」处理。";
      host.recordActivity({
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
      return {
        outcome: "denied",
        reason: "slash_new_untrusted_member",
        scopeKey: cmd.scopeKey,
        eventId: cmd.interactionId,
        ...(primary ? { sessionId: primary.sessionId } : {}),
        receipts: [receipt],
      };
    }

    if (!primary || enabledBindings.length === 0) {
      const receipt = await sendSlashReply(
        "当前频道尚未绑定已启用的 AI 对话，请先在「我的机器人与群」中关联对话后再使用 /new。",
      );
      return {
        outcome: "ignored",
        reason: "unbound",
        scopeKey: cmd.scopeKey,
        eventId: cmd.interactionId,
        receipts: [receipt],
      };
    }

    const oldSessionId = primary.sessionId;
    const created = await host.createRotatedSession(
      primary,
      `${PLATFORM_LABELS[primary.platform]} · ${primary.chatLabel}${primary.topicLabel ? ` / ${primary.topicLabel}` : ""}`,
    );
    for (const b of enabledBindings) {
      host.worldState.patchBinding(b.name, { sessionId: created.sessionId });
    }
    host.sync();
    const receipt = await sendSlashReply(
      `✅ 已开启全新 AI 对话（新会话：\`${created.sessionId}\`），后续消息将进入新会话继续对话。`,
      created.sessionId,
    );
    return {
      outcome: "rotated",
      scopeKey: cmd.scopeKey,
      eventId: cmd.interactionId,
      oldSessionId,
      newSessionId: created.sessionId,
      sessionId: created.sessionId,
      bindingNames: enabledBindings.map((b) => b.name),
      receipts: [receipt],
    };
  }

  // `/share`
  if (!primary) {
    const receipt = await sendSlashReply(
      "当前频道尚未绑定 AI 对话，无法发起跨群共享审批。请先在「我的机器人与群」中关联对话。",
    );
    return {
      outcome: "ignored",
      reason: "unbound",
      scopeKey: cmd.scopeKey,
      eventId: cmd.interactionId,
      receipts: [receipt],
    };
  }
  if (primary.chatKind !== "group") {
    const receipt = await sendSlashReply("私聊会话严格隔离，不允许参与跨群共享。");
    return {
      outcome: "denied",
      reason: "world_private_share_forbidden",
      scopeKey: cmd.scopeKey,
      eventId: cmd.interactionId,
      sessionId: primary.sessionId,
      receipts: [receipt],
    };
  }

  const rawTarget = asNonEmptyString(cmd.options.target);
  let resolvedTargetScopeKey: string | undefined;
  if (rawTarget) {
    const lowerTarget = rawTarget.toLowerCase();
    const otherGroups = allBindings.filter(
      (b) => b.enabled && b.chatKind === "group" && b.scopeKey !== cmd.scopeKey,
    );
    const matchedTarget =
      otherGroups.find((b) => b.scopeKey === rawTarget) ??
      otherGroups.find(
        (b) =>
          b.chatLabel.toLowerCase() === lowerTarget ||
          b.chatLabel.toLowerCase().includes(lowerTarget),
      );
    resolvedTargetScopeKey = matchedTarget?.scopeKey ?? rawTarget;
  }

  try {
    const { approval } = host.requestCrossGroupShare(cmd.scopeKey, {
      ...(resolvedTargetScopeKey ? { targetScopeKey: resolvedTargetScopeKey } : {}),
      requestedBy: cmd.senderLabel || cmd.senderId,
    });
    const receipt = await sendSlashReply(
      `🔐 已提交跨群共享本机审批（审批编号：\`${approval.id}\`，v${approval.viewVersion ?? 1}），绝不会自动跳过审批。请由获授权的主人在 Penguin「本机审批」或私聊审批卡片中确认。`,
    );
    return {
      outcome: "approval_requested",
      scopeKey: cmd.scopeKey,
      eventId: cmd.interactionId,
      sessionId: primary.sessionId,
      bindingNames: enabledBindings.map((b) => b.name),
      approval,
      receipts: [receipt],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const receipt = await sendSlashReply(`无法发起跨群共享审批：${msg}`);
    return {
      outcome: "denied",
      reason: err instanceof WorldControllerError ? err.code : "share_request_failed",
      scopeKey: cmd.scopeKey,
      eventId: cmd.interactionId,
      sessionId: primary.sessionId,
      receipts: [receipt],
    };
  }
}

// ---- Quadrant 1 (Active Pull) & Quadrant 2 (Active Push / Actions) + Binding Management ----

export async function getScopeHistoryWithHost(
  host: ImCommandsHost,
  scopeKey: string,
  opts: { limit?: number; sinceMs?: number; sinceSeq?: number; beforeSeq?: number } = {},
): Promise<WorldScopeMessagesResponse> {
  const trimmedKey = scopeKey.trim();
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 30)));
  const allBindings = host.worldState.listBindings();
  const binding =
    allBindings.find((b) => b.enabled && b.scopeKey === trimmedKey) ??
    allBindings.find((b) => b.scopeKey === trimmedKey);
  const discovered = host.worldState
    .listDiscoveredScopes()
    .find((d) => d.scopeKey === trimmedKey);

  const parsed = parseScopeKey(
    trimmedKey,
    binding?.platform ?? discovered?.platform ?? "qq",
    binding?.botId ?? discovered?.botId ?? "default",
    binding?.chatKind ?? discovered?.chatKind ?? "group",
  );
  const platform = binding?.platform ?? discovered?.platform ?? parsed.platform;
  const botId = binding?.botId ?? discovered?.botId ?? parsed.botId;
  const chatKind = binding?.chatKind ?? discovered?.chatKind ?? parsed.chatKind;

  const usesLocalCursorPagination = opts.sinceSeq !== undefined || opts.beforeSeq !== undefined;

  if (
    !usesLocalCursorPagination &&
    (platform === "feishu" || platform === "discord" || platform === "github") &&
    host.transportSupervisor.getTransport(platform, botId)
  ) {
    const remote = await host.transportSupervisor.fetchRemoteHistory(platform, botId, {
      scopeKey: trimmedKey,
      chatId: parsed.chatId,
      chatKind,
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      limit,
    });
    if (remote.ok && remote.supported && remote.source === "remote") {
      const filtered =
        opts.sinceMs !== undefined
          ? remote.messages.filter((m) => m.createdAtMs >= opts.sinceMs!)
          : remote.messages;
      return {
        source: "remote",
        sourceLabel: "平台远端历史",
        coverage: "remote_recent",
        complete: false,
        scopeKey: trimmedKey,
        retained: true,
        count: filtered.length,
        messages: filtered,
        notice: remote.notice ?? "已通过平台远端历史接口获取最近消息。",
      };
    }
  }

  const queried = host.messagingHistory.query(trimmedKey, {
    limit,
    ...(opts.sinceMs !== undefined ? { sinceMs: opts.sinceMs } : {}),
    ...(opts.sinceSeq !== undefined ? { sinceSeq: opts.sinceSeq } : {}),
    ...(opts.beforeSeq !== undefined ? { beforeSeq: opts.beforeSeq } : {}),
  });
  return {
    ...queried,
    source: "local_db",
    sourceLabel: queried.retained ? "本机局部记录" : "未开启记录",
    coverage: "partial",
    complete: false,
    ...(queried.retained
      ? {}
      : { notice: "当前空间未开启本机聊天记录，无法查看历史消息，请勿编造。" }),
  };
}

/**
 * Quadrant 2 — Active Push (`sendProactiveMessage`):
 * - Independent of binding absence when an enabled account or active transport exists;
 * - NEVER blocked by `binding.back === "reply"` when proactive tool is allowed;
 * - NEVER passes through passive `outbound` filters (explicit commands bypass passive outbound hooks!).
 */
export async function sendProactiveMessageWithHost(
  host: ImCommandsHost,
  args: WorldProactiveSendArgs,
): Promise<WorldProactiveSendResult> {
  const scopeKey = args.scopeKey.trim();
  const replyToMessageId = args.replyToMessageId?.trim() || undefined;
  const isExplicitReply = Boolean(replyToMessageId);
  const enabledForScope = host.worldState
    .listBindings()
    .filter((b) => b.enabled && b.scopeKey === scopeKey);

  const binding =
    (args.sessionId
      ? (enabledForScope.find((b) => b.sessionId === args.sessionId && b.back === "send") ??
        enabledForScope.find((b) => b.sessionId === args.sessionId))
      : undefined) ??
    enabledForScope.find((b) => b.back === "send") ??
    enabledForScope[0];

  const triggerOrigin = host.getActiveTriggerOrigin(args.sessionId);
  let effectiveTarget: WorldBindingRecord | undefined = binding;
  let isUnboundDirect = false;

  if (!effectiveTarget) {
    if (
      args.allowUnbound !== false &&
      (triggerOrigin.tier === "local_desktop" || triggerOrigin.tier === "trusted_controller")
    ) {
      const firstSeg = scopeKey.split("/")[0];
      if (isWorldPlatform(firstSeg)) {
        const parsedUnbound = parseScopeKey(scopeKey, firstSeg);
        const matchingAccount = host.worldState
          .listAccounts()
          .find(
            (a) =>
              a.enabled &&
              a.platform === parsedUnbound.platform &&
              a.botId === parsedUnbound.botId,
          );
        const activeTransport = host.transportSupervisor.getTransport(
          parsedUnbound.platform,
          parsedUnbound.botId,
        );
        if (matchingAccount || activeTransport) {
          const discovered = host.worldState
            .listDiscoveredScopes()
            .find((d) => d.scopeKey === scopeKey);
          const nowIso = new Date(host.now()).toISOString();
          effectiveTarget = {
            name: `unbound:${parsedUnbound.platform}:${parsedUnbound.botId}`,
            scopeKey,
            sessionId: args.sessionId?.trim() || "unbound_direct",
            botId: parsedUnbound.botId,
            platform: parsedUnbound.platform,
            chatKind: discovered?.chatKind ?? parsedUnbound.chatKind,
            chatLabel:
              discovered?.chatLabel ??
              (parsedUnbound.platform === "github"
                ? parsedUnbound.chatId
                : `${PLATFORM_LABELS[parsedUnbound.platform]} ${parsedUnbound.chatKind === "private" ? "私聊" : "群聊"} ${parsedUnbound.chatId}`),
            ...(discovered?.topicLabel
              ? { topicLabel: discovered.topicLabel }
              : parsedUnbound.threadId
                ? { topicLabel: parsedUnbound.threadId }
                : {}),
            on: "off",
            observe: false,
            back: isExplicitReply ? "reply" : "send",
            emit: "final",
            split: false,
            markdown: args.markdown ?? true,
            retainHistory: host.messagingHistory.getPolicy(scopeKey).retain,
            allowProactiveTool: true,
            syncDesktopOutput: false,
            enabled: true,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          isUnboundDirect = true;
        }
      }
    }
    if (!effectiveTarget) {
      return {
        ok: false,
        code: "binding_not_found",
        reason: "未找到该空间的已启用挂载规则，无法发送消息。",
      };
    }
  }

  if (!isUnboundDirect && !isExplicitReply && effectiveTarget.allowProactiveTool === false) {
    return {
      ok: false,
      code: "proactive_tool_disabled",
      reason: "本机规则已关闭「允许 AI 按指令主动发群消息」，请在「回复规则」中打开后再试。",
    };
  }

  const platformPerms = host.scopePlatformPermissions.get(effectiveTarget.scopeKey);
  if (!isExplicitReply && platformPerms?.proactiveSend === false) {
    return {
      ok: false,
      code: "platform_proactive_denied",
      reason: "平台侧未对该群开通主动发消息权限（allow_proactive_msg = false），请在群机器人设置中开启。",
    };
  }

  if (!isUnboundDirect && !isExplicitReply) {
    const canSendProactive =
      effectiveTarget.back === "send" ||
      platformPerms?.proactiveSend === true ||
      (effectiveTarget.platform !== "qq" &&
        effectiveTarget.platform !== "wechat" &&
        effectiveTarget.allowProactiveTool === true);

    if (!canSendProactive) {
      return {
        ok: false,
        code: "proactive_send_disabled",
        reason: "当前空间未确认平台主动发送权限且未开启独立发送模式，无法主动发消息。",
      };
    }
  }

  const validatedAtts = validateOutboundAttachments(args.attachments);
  if (!validatedAtts.ok) {
    return {
      ok: false,
      code: validatedAtts.code,
      reason: validatedAtts.reason,
    };
  }
  const outboundAttachments = validatedAtts.attachments;

  const body = toFallbackMarkdown(args.text ?? "").trim();
  if (!body && outboundAttachments.length === 0) {
    return {
      ok: false,
      code: "empty_text",
      reason: "发送内容不能为空。",
    };
  }

  const expectedFingerprint = host.computeAccountFingerprint(effectiveTarget);
  const deliveryRecord = host.createProactiveDeliveryRecord(
    effectiveTarget,
    `proactive_${randomUUID().slice(0, 10)}`,
    expectedFingerprint,
    effectiveTarget.scopeKey,
  );

  let fresh: WorldBindingRecord;
  if (isUnboundDirect) {
    fresh = effectiveTarget;
    const matchingAccount = host.worldState
      .listAccounts()
      .find((a) => a.platform === fresh.platform && a.botId === fresh.botId);
    const currentFingerprint = host.computeAccountFingerprint(fresh);
    if (
      args.simulateTargetDrift === "account" ||
      (matchingAccount && !matchingAccount.enabled) ||
      currentFingerprint !== deliveryRecord.accountFingerprint
    ) {
      const reason = "目标机器人账号指纹已变更或账号已停用，已拦截主动发送以防止错发到其他账号。";
      host.transitionDelivery(deliveryRecord, "blocked_target_changed", reason);
      return {
        ok: false,
        code: "blocked_target_changed",
        reason,
        delivery: { ...deliveryRecord },
      };
    }
    if (args.simulateTargetDrift === "scope" || fresh.scopeKey !== deliveryRecord.scopeKey) {
      const reason = "目标群聊或话题路径已漂移（scopeKey 不一致），已拦截本次主动发送。";
      host.transitionDelivery(deliveryRecord, "blocked_target_changed", reason);
      return {
        ok: false,
        code: "blocked_target_changed",
        reason,
        delivery: { ...deliveryRecord },
      };
    }
  } else {
    const found = host.worldState.findBinding(effectiveTarget.name);
    const freshPlatformPerms = found ? host.scopePlatformPermissions.get(found.scopeKey) : undefined;
    const freshCanSend =
      found != null &&
      found.enabled &&
      (isExplicitReply ||
        (found.allowProactiveTool !== false &&
          freshPlatformPerms?.proactiveSend !== false &&
          (found.back === "send" ||
            freshPlatformPerms?.proactiveSend === true ||
            (found.platform !== "qq" && found.platform !== "wechat"))));
    if (!found || !freshCanSend) {
      const reason = "目标挂载规则已停用或主动发送权限已关闭，已拦截本次主动发送。";
      host.transitionDelivery(deliveryRecord, "blocked_target_changed", reason);
      return {
        ok: false,
        code: "blocked_target_changed",
        reason,
        delivery: { ...deliveryRecord },
      };
    }
    fresh = found;

    const matchingAccount = host.worldState
      .listAccounts()
      .find((a) => a.platform === fresh.platform && a.botId === fresh.botId);
    const currentFingerprint = host.computeAccountFingerprint(fresh);
    if (
      args.simulateTargetDrift === "account" ||
      (matchingAccount && !matchingAccount.enabled) ||
      currentFingerprint !== deliveryRecord.accountFingerprint
    ) {
      const reason = "目标机器人账号指纹已变更或账号已停用，已拦截主动发送以防止错发到其他账号。";
      host.transitionDelivery(deliveryRecord, "blocked_target_changed", reason);
      return {
        ok: false,
        code: "blocked_target_changed",
        reason,
        delivery: { ...deliveryRecord },
      };
    }

    if (args.simulateTargetDrift === "scope" || fresh.scopeKey !== deliveryRecord.scopeKey) {
      const reason = "目标群聊或话题路径已漂移（scopeKey 不一致），已拦截本次主动发送。";
      host.transitionDelivery(deliveryRecord, "blocked_target_changed", reason);
      return {
        ok: false,
        code: "blocked_target_changed",
        reason,
        delivery: { ...deliveryRecord },
      };
    }
  }

  const parsed = parseScopeKey(fresh.scopeKey, fresh.platform, fresh.botId, fresh.chatKind);
  const markdown = args.markdown ?? fresh.markdown;
  const rawPieces = body ? (fresh.split ? splitReplyLines(body) : [body]) : [""];
  const pieces = rawPieces.length > 0 ? rawPieces : [""];
  let lastReceipt: WorldOutboxReceipt | undefined;

  for (let idx = 0; idx < pieces.length; idx += 1) {
    const piece = pieces[idx]!;
    const pieceAttachments = idx === 0 && outboundAttachments.length > 0 ? outboundAttachments : undefined;
    try {
      if (args.simulateUncertainError === true) {
        throw new Error("ETIMEDOUT: uncertain transport outcome");
      }
      lastReceipt = await host.deliverOutbound({
        binding: fresh,
        chatId: parsed.chatId,
        threadId: parsed.threadId,
        ...(replyToMessageId ? { replyToMessageId } : {}),
        text: piece,
        markdown,
        lease: null,
        ...(pieceAttachments ? { attachments: pieceAttachments } : {}),
        throwOnAmbiguousError: true,
        activitySummary: replyToMessageId
          ? `已向 ${PLATFORM_LABELS[fresh.platform]}「${fresh.chatLabel}」显式原路回复消息`
          : isUnboundDirect
            ? `已向 ${PLATFORM_LABELS[fresh.platform]}「${fresh.chatLabel}」直发消息（无需绑定对话）`
            : `已向 ${PLATFORM_LABELS[fresh.platform]}「${fresh.chatLabel}」主动发送消息`,
      });
    } catch (err) {
      const reason =
        "外发通道返回不确定结果（网络超时或状态未知），已暂停且绝不自动重发，请人工核实。";
      host.transitionDelivery(deliveryRecord, "uncertain", reason, {
        chatLabel: fresh.chatLabel,
      });
      host.log(
        `[world] uncertain proactive send paused (no auto-retry) for binding=${fresh.name}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return {
        ok: false,
        code: "uncertain",
        reason,
        delivery: { ...deliveryRecord },
      };
    }
  }

  const okReason = isUnboundDirect
    ? "消息已通过账号核验并直接投递（独立发送，未创建对话绑定）。"
    : "消息已通过发送前复核并成功投递。";
  host.transitionDelivery(deliveryRecord, "delivered", okReason, {
    ...(lastReceipt ? { receiptId: lastReceipt.id } : {}),
    chatLabel: fresh.chatLabel,
  });

  return {
    ok: true,
    reason: okReason,
    ...(lastReceipt ? { receipt: lastReceipt } : {}),
    delivery: { ...deliveryRecord },
  };
}

export async function splitScopeToIndependentSessionWithHost(
  host: ImCommandsHost,
  scopeKey: string,
): Promise<WorldSplitIndependentResult> {
  const scopeBindings = host.worldState.listBindings().filter((b) => b.scopeKey === scopeKey);
  if (scopeBindings.length === 0) {
    throw new WorldControllerError(
      404,
      "world_scope_not_bound",
      "未找到该聊天的挂载记录，请先为它关联对话。",
    );
  }
  const anchor = scopeBindings.find((b) => b.enabled) ?? scopeBindings[0]!;
  const previousSessionId = anchor.sessionId;
  const title = `${PLATFORM_LABELS[anchor.platform]} · ${anchor.chatLabel}${anchor.topicLabel ? ` / ${anchor.topicLabel}` : ""}`;

  let newSessionId: string;
  if (host.hasCreateSession()) {
    const created = await host.createRotatedSession(anchor, title, previousSessionId);
    newSessionId = created.sessionId;
  } else {
    newSessionId = `sess_indep_${randomUUID().slice(0, 10)}`;
  }

  let updatedPrimary: WorldBindingRecord = { ...anchor, sessionId: newSessionId };
  for (const b of scopeBindings) {
    const patched = host.worldState.patchBinding(b.name, { sessionId: newSessionId });
    if (patched && b.name === anchor.name) {
      updatedPrimary = patched;
    }
  }
  host.sync();

  const summary = `已为「${anchor.chatLabel}」创建全新独立对话，后续发言将与其它群完全隔离（原对话记录已完整保留）。`;
  host.recordActivity({
    kind: "isolation",
    status: "ok",
    platform: anchor.platform,
    scopeKey: anchor.scopeKey,
    chatLabel: anchor.chatLabel,
    sessionId: newSessionId,
    summary: `「${anchor.chatLabel}」已拆分为专属独立对话（不串群）`,
    detail: `新会话 ${newSessionId}（原会话 ${previousSessionId} 已保留）`,
  });

  return {
    binding: updatedPrimary,
    newSessionId,
    previousSessionId,
    summary,
  };
}

export function manageScopeBindingWithHost(
  host: ImCommandsHost,
  args: WorldManageBindingArgs,
): WorldManageBindingResult {
  const op = args.operation;
  const allBindings = host.worldState.listBindings();
  const explicitName = args.bindingName?.trim();
  const explicitScope = args.scopeKey?.trim();

  const existing =
    (explicitName ? allBindings.find((b) => b.name === explicitName) : undefined) ??
    (explicitScope
      ? (args.sessionId
          ? allBindings.find(
              (b) => b.scopeKey === explicitScope && b.sessionId === args.sessionId && b.enabled,
            ) ??
            allBindings.find((b) => b.scopeKey === explicitScope && b.sessionId === args.sessionId)
          : undefined) ??
        allBindings.find((b) => b.scopeKey === explicitScope && b.enabled) ??
        allBindings.find((b) => b.scopeKey === explicitScope)
      : undefined);

  const checkCrossGroupGuard = (
    targetScopeKey: string,
    targetSessionId: string,
    targetChatKind: WorldChatKind,
  ): WorldManageBindingResult | null => {
    const otherBound = allBindings.find(
      (b) => b.enabled && b.sessionId === targetSessionId && b.scopeKey !== targetScopeKey,
    );
    if (!otherBound) return null;

    if (otherBound.chatKind === "private" || targetChatKind === "private") {
      return {
        ok: false,
        operation: op,
        code: "private_session_isolated",
        reason: "私聊会话严格隔离，不允许与其他群聊共享同一 AI 会话上下文。",
      };
    }

    const targetAlreadyBound = allBindings.some((b) => b.scopeKey === targetScopeKey);
    let approval: WorldApprovalRecord;
    if (targetAlreadyBound) {
      ({ approval } = host.requestCrossGroupShare(otherBound.scopeKey, {
        targetScopeKey,
        requestedBy: args.requestedBy?.trim() || "agent",
      }));
    } else {
      const parsedTarget = parseScopeKey(
        targetScopeKey,
        otherBound.platform,
        otherBound.botId,
        targetChatKind,
      );
      const targetLabel = args.chatLabel?.trim() || parsedTarget.chatId;
      approval = host.worldState.createApproval({
        kind: "cross_group_share",
        title: `跨群共享会话授权：${otherBound.chatLabel} ↔ ${targetLabel}`,
        summary: `请求将「${targetLabel}」接入已绑定「${otherBound.chatLabel}」的 AI 会话，涉及跨群共享上下文。`,
        impact: `批准后将创建独立共享会话并同步相关群挂载，绝不触碰任何私聊会话。`,
        sourceScopeKey: otherBound.scopeKey,
        targetScopeKey,
        sessionId: otherBound.sessionId,
        requestedBy: args.requestedBy?.trim() || "agent",
        payload: {
          sourceBindingName: otherBound.name,
          platform: parsedTarget.platform,
          botId: parsedTarget.botId,
        },
      });
      host.recordActivity({
        kind: "approval",
        status: "warning",
        platform: otherBound.platform,
        scopeKey: otherBound.scopeKey,
        chatLabel: otherBound.chatLabel,
        sessionId: otherBound.sessionId,
        summary: `已自动拦截跨群绑定并发起本机审批：「${otherBound.chatLabel}」↔「${targetLabel}」`,
        detail: approval.summary,
      });
      void host.maybeAutoDispatchApprovalCard(approval);
    }

    return {
      ok: false,
      operation: op,
      requiresApproval: true,
      approval,
      code: "cross_group_approval_required",
      reason: "该操作涉及跨群共享上下文，已自动发起本机审批，请在「本机审批」中确认。",
    };
  };

  if (op === "pause" || op === "resume" || op === "remove") {
    if (!existing) {
      return {
        ok: false,
        operation: op,
        code: "binding_not_found",
        reason: "未找到对应的空间挂载规则，请先调用 world_list_scopes 确认绑定名称或空间标识。",
      };
    }

    if (op === "resume") {
      const blocked = checkCrossGroupGuard(existing.scopeKey, existing.sessionId, existing.chatKind);
      if (blocked) return blocked;
      const updated = host.worldState.patchBinding(existing.name, { enabled: true });
      host.sync();
      const summary = `已恢复「${existing.chatLabel}」的挂载规则（${existing.name}）。`;
      host.recordActivity({
        kind: "isolation",
        status: "ok",
        platform: existing.platform,
        scopeKey: existing.scopeKey,
        chatLabel: existing.chatLabel,
        sessionId: existing.sessionId,
        summary,
      });
      return { ok: true, operation: op, binding: updated, summary };
    }

    if (op === "pause") {
      const updated = host.worldState.patchBinding(existing.name, { enabled: false });
      host.sync();
      const summary = `已暂停「${existing.chatLabel}」的挂载规则（${existing.name}）。`;
      host.recordActivity({
        kind: "isolation",
        status: "info",
        platform: existing.platform,
        scopeKey: existing.scopeKey,
        chatLabel: existing.chatLabel,
        sessionId: existing.sessionId,
        summary,
      });
      return { ok: true, operation: op, binding: updated, summary };
    }

    const deleted = host.worldState.deleteBinding(existing.name);
    const remaining = host.worldState
      .listBindings()
      .filter((b) => b.scopeKey === existing.scopeKey);
    if (remaining.length === 0 && existing.retainHistory) {
      host.messagingHistory.setPolicy(existing.scopeKey, { retain: false });
    }
    host.sync();
    const summary = `已移除「${existing.chatLabel}」的挂载规则（${existing.name}）。`;
    host.recordActivity({
      kind: "isolation",
      status: "info",
      platform: existing.platform,
      scopeKey: existing.scopeKey,
      chatLabel: existing.chatLabel,
      sessionId: existing.sessionId,
      summary,
    });
    return { ok: true, operation: op, binding: deleted, summary };
  }

  if (op === "update" || (op === "upsert" && existing)) {
    if (!existing) {
      return {
        ok: false,
        operation: op,
        code: "binding_not_found",
        reason: "未找到要更新的挂载规则，请先确认 scopeKey 或 bindingName。",
      };
    }
    const nextSessionId = args.sessionId?.trim() || existing.sessionId;
    const blocked = checkCrossGroupGuard(existing.scopeKey, nextSessionId, existing.chatKind);
    if (blocked) return blocked;

    const nextOn = args.on ?? existing.on;
    const nextObserve = args.observe ?? existing.observe;
    const nextBack = args.back ?? existing.back;
    const compat = host.checkCompatibility({
      platform: existing.platform,
      scopeKey: existing.scopeKey,
      chatKind: existing.chatKind,
      topicLabel: args.topicLabel ?? existing.topicLabel,
      on: nextOn,
      observe: nextObserve,
      back: nextBack,
    });
    if (compat.status === "incompatible") {
      return {
        ok: false,
        operation: op,
        code: compat.code,
        reason: compat.reason,
      };
    }

    const updated = host.worldState.patchBinding(existing.name, {
      ...(args.sessionId?.trim() ? { sessionId: args.sessionId.trim() } : {}),
      ...(args.chatLabel?.trim() ? { chatLabel: args.chatLabel.trim() } : {}),
      ...(args.topicLabel !== undefined ? { topicLabel: args.topicLabel.trim() || null } : {}),
      ...(args.on !== undefined ? { on: args.on } : {}),
      ...(args.observe !== undefined ? { observe: args.observe } : {}),
      ...(args.back !== undefined ? { back: args.back } : {}),
      ...(args.emit !== undefined ? { emit: args.emit } : {}),
      ...(args.split !== undefined ? { split: args.split } : {}),
      ...(args.markdown !== undefined ? { markdown: args.markdown } : {}),
      ...(args.retainHistory !== undefined ? { retainHistory: args.retainHistory } : {}),
      ...(args.allowProactiveTool !== undefined ? { allowProactiveTool: args.allowProactiveTool } : {}),
      ...(args.syncDesktopOutput !== undefined ? { syncDesktopOutput: args.syncDesktopOutput } : {}),
      ...(args.inboundFilter !== undefined ? { inboundFilter: args.inboundFilter } : {}),
      ...(args.outboundFilter !== undefined ? { outboundFilter: args.outboundFilter } : {}),
    });
    if (args.retainHistory !== undefined) {
      host.messagingHistory.setPolicy(existing.scopeKey, { retain: args.retainHistory });
    }
    host.sync();
    const summary = `已更新「${updated?.chatLabel ?? existing.chatLabel}」的挂载规则（on=${updated?.on ?? nextOn}, back=${updated?.back ?? nextBack}, retainHistory=${String(updated?.retainHistory ?? existing.retainHistory)}）。`;
    host.recordActivity({
      kind: "isolation",
      status: "ok",
      platform: existing.platform,
      scopeKey: existing.scopeKey,
      chatLabel: updated?.chatLabel ?? existing.chatLabel,
      sessionId: updated?.sessionId ?? existing.sessionId,
      summary,
    });
    return { ok: true, operation: op, binding: updated, summary };
  }

  // upsert (create brand-new binding)
  if (!explicitScope) {
    return {
      ok: false,
      operation: "upsert",
      code: "missing_scope_key",
      reason: "新建挂载规则必须提供 scopeKey。",
    };
  }
  const targetSessionId = args.sessionId?.trim();
  if (!targetSessionId) {
    return {
      ok: false,
      operation: "upsert",
      code: "missing_session_id",
      reason: "新建挂载规则必须指定目标 sessionId。",
    };
  }

  const discovered = host.worldState
    .listDiscoveredScopes()
    .find((d) => d.scopeKey === explicitScope);
  const parsed = parseScopeKey(
    explicitScope,
    discovered?.platform ?? "qq",
    discovered?.botId ?? "default",
    discovered?.chatKind ?? "group",
  );
  const chatKind = discovered?.chatKind ?? parsed.chatKind;

  const blocked = checkCrossGroupGuard(explicitScope, targetSessionId, chatKind);
  if (blocked) return blocked;

  const onMode = args.on ?? "mention";
  const observe = args.observe ?? false;
  const backMode = args.back ?? "reply";
  const emitMode = args.emit ?? "final";
  const split = args.split ?? false;
  const markdown = args.markdown ?? true;
  const retainHistory = args.retainHistory ?? false;
  const chatLabel =
    args.chatLabel?.trim() ||
    discovered?.chatLabel ||
    `${PLATFORM_LABELS[parsed.platform]} ${chatKind === "private" ? "私聊" : "群聊"} ${parsed.chatId}`;
  const topicLabel = args.topicLabel?.trim() || discovered?.topicLabel;

  const compat = host.checkCompatibility({
    platform: parsed.platform,
    scopeKey: explicitScope,
    chatKind,
    ...(topicLabel ? { topicLabel } : {}),
    on: onMode,
    observe,
    back: backMode,
  });
  if (compat.status === "incompatible") {
    return {
      ok: false,
      operation: "upsert",
      code: compat.code,
      reason: compat.reason,
    };
  }

  const name = explicitName
    ? sanitizeSlug(explicitName)
    : sanitizeSlug(`${parsed.platform}-${parsed.chatId.slice(-8)}-${targetSessionId.slice(-6)}`);

  const created = host.worldState.upsertBinding({
    name,
    scopeKey: explicitScope,
    sessionId: targetSessionId,
    botId: discovered?.botId ?? parsed.botId,
    platform: discovered?.platform ?? parsed.platform,
    chatKind,
    chatLabel,
    ...(topicLabel ? { topicLabel } : {}),
    on: onMode,
    observe,
    back: backMode,
    emit: emitMode,
    split,
    markdown,
    retainHistory,
    ...(args.allowProactiveTool !== undefined ? { allowProactiveTool: args.allowProactiveTool } : {}),
    ...(args.syncDesktopOutput !== undefined ? { syncDesktopOutput: args.syncDesktopOutput } : {}),
    ...(args.inboundFilter ? { inboundFilter: args.inboundFilter } : {}),
    ...(args.outboundFilter ? { outboundFilter: args.outboundFilter } : {}),
    enabled: true,
  });
  host.worldState.deleteDiscoveredScope(explicitScope);
  host.messagingHistory.setPolicy(explicitScope, { retain: retainHistory });
  host.sync();

  const summary = `已为「${created.chatLabel}」创建独立挂载规则（${created.name}）。`;
  host.recordActivity({
    kind: "isolation",
    status: "ok",
    platform: created.platform,
    scopeKey: created.scopeKey,
    chatLabel: created.chatLabel,
    sessionId: created.sessionId,
    summary,
  });
  return { ok: true, operation: "upsert", binding: created, summary };
}

export async function callScopeActionWithHost(
  host: ImCommandsHost,
  args: WorldScopeActionArgs,
): Promise<WorldScopeActionResult> {
  const scopeKey = args.scopeKey.trim();
  const action = args.action.trim();
  const allBindings = host.worldState.listBindings();
  const scopeBindings = allBindings.filter((b) => b.scopeKey === scopeKey);
  const primaryBinding = scopeBindings.find((b) => b.enabled) ?? scopeBindings[0];
  const discovered = host.worldState
    .listDiscoveredScopes()
    .find((d) => d.scopeKey === scopeKey);

  const parsed = parseScopeKey(
    scopeKey,
    primaryBinding?.platform ?? discovered?.platform ?? "qq",
    primaryBinding?.botId ?? discovered?.botId ?? "default",
    primaryBinding?.chatKind ?? discovered?.chatKind ?? "group",
  );
  const platform = primaryBinding?.platform ?? discovered?.platform ?? parsed.platform;
  const botId = primaryBinding?.botId ?? discovered?.botId ?? parsed.botId;
  const chatKind = primaryBinding?.chatKind ?? discovered?.chatKind ?? parsed.chatKind;
  const chatLabel = primaryBinding?.chatLabel ?? discovered?.chatLabel ?? parsed.chatId;
  const topicLabel = primaryBinding?.topicLabel ?? discovered?.topicLabel;

  const historyPolicy = host.messagingHistory.getPolicy(scopeKey);
  const localHistoryCount = host.messagingHistory.countScope(scopeKey);
  const matrix = host.buildScopeCapabilityMatrix({
    platform,
    chatKind,
    ...(topicLabel ? { topicLabel } : {}),
    capabilities: {
      mentionOnly: primaryBinding ? primaryBinding.on === "mention" : true,
      observeAll: primaryBinding ? primaryBinding.on === "all" || primaryBinding.observe : false,
      proactiveSend: primaryBinding ? primaryBinding.enabled && primaryBinding.back === "send" : false,
      localHistoryEnabled: historyPolicy.retain || primaryBinding?.retainHistory === true,
      localHistoryCount,
    },
    ...(primaryBinding ? { binding: primaryBinding } : {}),
  });

  if (action === "github.pr.merge") {
    return {
      ok: false,
      status: "locked",
      action,
      scopeKey,
      errorCode: "approval_required",
      reason:
        "安全保护：合并 GitHub PR（github.pr.merge）必须经过本机审批确认，禁止直接调用。请通过 POST /api/world/approvals/github-pr-merge 或 world_request_action 提交审批。",
      unlockHint:
        '调用 world_request_action（action: "github_pr_merge"）或 POST /api/world/approvals/github-pr-merge 发起本机审批，由主人确认后再执行合并。',
    };
  }

  const manifest = host.getManifest(platform);
  const isBound = Boolean(primaryBinding && primaryBinding.enabled);
  const activeTransport = host.transportSupervisor.getTransport(platform, botId);
  const declared = new Set([
    ...manifest.requiredActions,
    ...manifest.optionalActions,
    ...manifest.platformSpecificActions,
    ...(platform === "discord" ? ["discord.commands.sync"] : []),
    ...(platform === "github"
      ? [
          "github.pr.files",
          "github.pr.checks",
          "github.pr.review",
          "github.pr.reviewers.request",
          "github.issue.create",
          "github.issue.state",
          "github.label.remove",
          "github.assignees.set",
          "github.discussion.answer",
        ]
      : []),
  ]);
  const matrixItem = matrix.find((item) => item.key === action);
  const canBypassUnboundViaTransport = !isBound && Boolean(activeTransport);

  if (matrixItem) {
    if (matrixItem.status === "unsupported") {
      return {
        ok: false,
        status: "unsupported",
        action,
        scopeKey,
        reason: matrixItem.reason,
        ...(matrixItem.unlockHint ? { unlockHint: matrixItem.unlockHint } : {}),
      };
    }
    if (matrixItem.status === "locked") {
      const allowViaLiveTransport =
        canBypassUnboundViaTransport &&
        (matrixItem.category === "platform" || declared.has(action)) &&
        !(action === "discord.thread.create" && chatKind !== "group") &&
        !(action === "telegram.topic.create" && chatKind !== "group");
      if (!allowViaLiveTransport) {
        return {
          ok: false,
          status: "locked",
          action,
          scopeKey,
          reason: matrixItem.reason,
          ...(matrixItem.unlockHint ? { unlockHint: matrixItem.unlockHint } : {}),
        };
      }
    }
  } else if (action === "telegram.topic.create") {
    if (platform !== "telegram" || chatKind !== "group") {
      return {
        ok: false,
        status: "unsupported",
        action,
        scopeKey,
        reason:
          platform !== "telegram"
            ? `平台「${PLATFORM_LABELS[platform]}」不支持创建 Telegram Forum 话题（telegram.topic.create）。`
            : "仅 Telegram 超级群聊支持创建 Forum 话题。",
      };
    }
    if (!isBound && !canBypassUnboundViaTransport) {
      return {
        ok: false,
        status: "locked",
        action,
        scopeKey,
        reason: "该 Telegram 群尚未关联启用的 AI 对话，暂无法创建话题。",
        unlockHint: "请先在「关联对话」中绑定并启用该 Telegram 群。",
      };
    }
  } else if (action === "discord.thread.create") {
    if (platform !== "discord" || chatKind !== "group") {
      return {
        ok: false,
        status: "unsupported",
        action,
        scopeKey,
        reason:
          platform !== "discord"
            ? `平台「${PLATFORM_LABELS[platform]}」不支持创建 Discord 子线程（discord.thread.create）。`
            : "仅 Discord 服务器频道支持创建子线程（Thread）。",
      };
    }
    if (!isBound && !canBypassUnboundViaTransport) {
      return {
        ok: false,
        status: "locked",
        action,
        scopeKey,
        reason: "该 Discord 频道尚未关联启用的 AI 对话，暂无法创建子线程。",
        unlockHint: "请先在「关联对话」中绑定并启用该 Discord 频道。",
      };
    }
  } else {
    if (!declared.has(action)) {
      return {
        ok: false,
        status: "unsupported",
        action,
        scopeKey,
        reason: `平台「${PLATFORM_LABELS[platform]}」未声明支持动作「${action}」。`,
        unlockHint: "请先调用 world_inspect_capabilities 查看该空间支持的能力列表。",
      };
    }
    if (!isBound && !canBypassUnboundViaTransport) {
      return {
        ok: false,
        status: "locked",
        action,
        scopeKey,
        reason: `当前空间尚未关联启用的 AI 对话，动作「${action}」暂未开通。`,
        unlockHint: "请先为该聊天关联并启用一个 AI 对话。",
      };
    }
  }

  if (activeTransport) {
    const res = await host.transportSupervisor.callAction(platform, botId, {
      scopeKey,
      chatId: parsed.chatId,
      chatKind,
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      action,
      ...(args.args ? { args: args.args } : {}),
      ...(args.eventId ? { eventId: args.eventId } : {}),
    });
    if (res.ok && res.result && platform === "qq" && action === "qq.group.state") {
      host.recordQQBotStatePermissions(scopeKey, res.result);
    }
    if (
      res.ok &&
      res.result &&
      (action === "telegram.topic.create" || action === "discord.thread.create")
    ) {
      const createdScopeKey = asNonEmptyString(res.result.scopeKey);
      if (createdScopeKey) {
        const createdTopicLabel =
          asNonEmptyString(res.result.name) ??
          asNonEmptyString(args.args?.name ?? args.args?.title);
        host.worldState.upsertDiscoveredScope({
          scopeKey: createdScopeKey,
          platform,
          botId,
          chatKind: "group",
          chatLabel,
          ...(createdTopicLabel ? { topicLabel: createdTopicLabel } : {}),
          whitelistHint: DEFAULT_WHITELIST_HINT,
          seenAt: new Date(host.now()).toISOString(),
        });
      }
    }
    host.recordActivity({
      kind: "action",
      status: res.ok ? "ok" : "error",
      platform,
      scopeKey,
      chatLabel,
      ...(primaryBinding ? { sessionId: primaryBinding.sessionId } : {}),
      summary: res.ok
        ? `已在 ${PLATFORM_LABELS[platform]}「${chatLabel}」执行平台动作：${action}`
        : `在 ${PLATFORM_LABELS[platform]}「${chatLabel}」执行动作 ${action} 失败`,
      ...(res.errorMessage ? { detail: res.errorMessage } : {}),
    });
    return {
      ok: res.ok,
      status: "allowed",
      action,
      scopeKey,
      viaTransport: true,
      ...(res.result ? { result: res.result } : {}),
      ...(res.errorCode ? { errorCode: res.errorCode } : {}),
      reason: res.ok
        ? `已通过实时平台通道执行动作「${action}」。`
        : (res.errorMessage ?? `平台动作「${action}」执行失败。`),
    };
  }

  let result: Record<string, unknown>;
  if (action === "qq.group.state") {
    result = {
      simulated: true,
      action,
      scopeKey,
      chatId: parsed.chatId,
      receiveMode: primaryBinding?.on ?? "off",
      proactiveSend: primaryBinding?.back === "send",
      observe: primaryBinding?.observe ?? false,
      enabled: Boolean(primaryBinding?.enabled),
    };
  } else {
    result = {
      simulated: true,
      action,
      scopeKey,
      ...(args.eventId ? { eventId: args.eventId } : {}),
      args: args.args ?? {},
    };
  }

  host.recordActivity({
    kind: "action",
    status: "ok",
    platform,
    scopeKey,
    chatLabel,
    ...(primaryBinding ? { sessionId: primaryBinding.sessionId } : {}),
    summary: `已在 ${PLATFORM_LABELS[platform]}「${chatLabel}」执行平台动作：${action}（演示模式）`,
  });

  return {
    ok: true,
    status: "allowed",
    action,
    scopeKey,
    viaTransport: false,
    result,
    reason: `已在演示模式下完成平台动作「${action}」。`,
  };
}
