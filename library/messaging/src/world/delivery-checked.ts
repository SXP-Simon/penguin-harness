/**
 * World `sendChecked` Delivery Verification, Outbound Delivery & Auto-Session Helpers — Layer 0b.
 *
 * Responsibilities:
 * - Pre-send `sendChecked` invariant verifier (`verifySendChecked`, `computeAccountFingerprint`)
 * - Delivery state machine (`createInboundDeliveryRecord`, `createProactiveDeliveryRecord`, `transitionDeliveryRecord`)
 * - Narrow `DeliveryPort` & `deliverOutboundWithHost` (live transport + world-im lease/send + outbox + history)
 * - Outbound attachment validation (`validateOutboundAttachments`)
 * - Transport status / QQ permission refresh, scope discovery, and concurrency-safe auto-session creation
 *
 * ZERO imports from `../world-live-controller.js` or `./runtime-bridge.js`.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { MessagingHistory, WorldState } from "../messaging.js";
import { DELIVERY_STATE_LABELS } from "../world-capabilities.js";
import type {
  WorldTransportOutboundRequest,
  WorldTransportSupervisor,
} from "../world-transports/index.js";
import {
  normalizeWorldGroupJoinPolicy,
  normalizeWorldSessionGranularity,
  type WorldAccountRecord,
  type WorldActivityEntry,
  type WorldActivityKind,
  type WorldBindingRecord,
  type WorldDeliveryRecord,
  type WorldDeliveryState,
  type WorldDiscoveredScope,
  type WorldHistoryAttachment,
  type WorldOutboundButton,
  type WorldOutboxReceipt,
  type WorldPlatform,
  type WorldTransportStatusInfo,
  type WorldTrustedControllerRecord,
} from "../world-vocabulary.js";
import {
  asNonEmptyString,
  isRecord,
  parseScopeKey,
  PLATFORM_LABELS,
  sanitizeSlug,
  sha256Hex,
  type NormalizedFrame,
} from "./frame-normalizers.js";

// ---- Delivery & Runtime Constants ----

export const MAX_OUTBOX_ENTRIES = 500;
export const MAX_ACTIVITY_ENTRIES = 100;
export const MAX_DEDUPE_ENTRIES = 5_000;
export const WATCHER_SAFETY_TTL_MS = 10 * 60_000;
export const DEFAULT_WHITELIST_HINT =
  "已收到来自该聊天的新消息，出于安全默认未自动回复。请在「我的机器人与群」中为它关联对话后再开始回复。";

// ---- Shared Delivery & Session Port Types ----

export interface WorldImReceiverRuntime {
  run(action: string, params?: Record<string, unknown>): unknown;
  sweep?(): void;
}

export interface WorldImReceiver {
  runtime: WorldImReceiverRuntime;
  routes: ReadonlyArray<{ on: string; key: string; bot: string }>;
  owns(event: unknown): boolean;
  state(next: string, transport?: Record<string, unknown>): void;
  accept(event: unknown, send?: unknown, read?: unknown): void;
}

export interface MountedReceiverEntry {
  platform: WorldPlatform;
  botId: string;
  mode: string;
  connection: string;
  scopeCount: number;
  viaWorldRuntime: boolean;
  receiver: WorldImReceiver | null;
  routeByScope: Map<string, { on: string; key: string; match: string; subscription: string }>;
  config: {
    appId?: string;
    tenantKey?: string;
    selfOpenId?: string;
    tgBotId?: string;
    selfUsername?: string;
    applicationId?: string;
    guildId?: string;
  };
  transportCalls: Array<Record<string, unknown>>;
}

export interface WorldReplyLease {
  receiver: WorldImReceiver;
  on: string;
  subscription: string;
  consumer: string;
  deliveryId: string;
  worldEventId: string;
  used: boolean;
}

export interface ActivityRecordInput {
  kind: WorldActivityKind;
  status: WorldActivityEntry["status"];
  platform?: WorldPlatform;
  scopeKey?: string;
  chatLabel?: string;
  sessionId?: string;
  summary: string;
  detail?: string;
  at?: string;
}

export interface WorldSessionRecord {
  sessionId: string;
  projectId: string;
  agentId: string;
  provider?: string;
  modelId?: string;
  workspace?: string;
  title?: string | null;
}

export interface WorldSessionLookup {
  findById(sessionId: string): WorldSessionRecord | null;
  listByProject?(projectId: string): WorldSessionRecord[];
  updateTitle?(sessionId: string, title: string): void;
}

export interface WorldCreateSessionArgs {
  projectId: string;
  agentId: string;
  provider?: string;
  modelId?: string;
  workspace?: string;
  title?: string;
}

export interface WorldDefaultProjectAgent {
  projectId: string;
  agentId: string;
  provider?: string;
  modelId?: string;
  workspace?: string;
}

export interface WorldProactiveSendAttachment {
  kind: "image" | "file" | "voice";
  filePath: string;
  fileName?: string;
  mimeType?: string;
}

export interface WorldProactiveSendArgs {
  scopeKey: string;
  text: string;
  sessionId?: string;
  markdown?: boolean;
  /** Optional explicit origin message/event ID for in-place reply (`mode: "reply"`, even when `back: "off"`). */
  replyToMessageId?: string;
  /** Allows desktop/CLI sends to an unbound scope when an enabled account or active live transport exists (default true). */
  allowUnbound?: boolean;
  /** Optional local image/file/voice attachments to send alongside or instead of text. */
  attachments?: WorldProactiveSendAttachment[];
  /** Deterministic pre-send check simulation: target account or scope drift. */
  simulateTargetDrift?: "account" | "scope";
  /** Deterministic pre-send check simulation: ambiguous transport timeout -> `uncertain` (no auto-retry). */
  simulateUncertainError?: boolean;
}

export interface WorldProactiveSendResult {
  ok: boolean;
  code?: string;
  reason: string;
  receipt?: WorldOutboxReceipt;
  delivery?: WorldDeliveryRecord;
}

export interface ScopePlatformPermissionState {
  observeAll?: boolean;
  proactiveSend?: boolean;
  receiveScope?: string;
  adminPermissions?: Record<string, boolean>;
}

// ---- Narrow Ports ----

export interface DeliveryPort {
  messagingHistory: MessagingHistory;
  transportSupervisor: WorldTransportSupervisor;
  mounted: Map<string, MountedReceiverEntry>;
  outbox: WorldOutboxReceipt[];
  wechatContextTokens: Map<string, string>;
  now: () => number;
  log: (line: string) => void;
  bumpOutbound: (deliveredAt: string) => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  formatActivityPreview?: (text: string) => string | undefined;
}

export interface TransportStatusPort {
  worldState: WorldState;
  transportSupervisor: WorldTransportSupervisor;
  scopePlatformPermissions: Map<string, ScopePlatformPermissionState>;
  lastTransportStatusSig: Map<string, string>;
  liveTransportSeenBots: Set<string>;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
}

export interface DiscoveryPort {
  worldState: WorldState;
  mounted: Map<string, MountedReceiverEntry>;
  listBotControllers: (platform: WorldPlatform, botId: string) => WorldTrustedControllerRecord[];
  sendProactiveMessage: (args: WorldProactiveSendArgs) => Promise<WorldProactiveSendResult>;
  isSensitiveOrControlText?: (text: string) => boolean;
}

export interface AutoSessionPort {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  inFlightAutoSessions: Map<string, Promise<WorldBindingRecord | null>>;
  inFlightAccountSessions: Map<string, Promise<string | null>>;
  sessions?: WorldSessionLookup;
  createSession?: (args: WorldCreateSessionArgs) => Promise<WorldSessionRecord>;
  resolveDefaultProjectAgent?: (preferredAgentId?: string) => Promise<WorldDefaultProjectAgent | null>;
  sync: () => void;
}

/** Backwards-compatible union of narrow delivery/bridge ports. */
export type RuntimeBridgeHost = DeliveryPort & TransportStatusPort & DiscoveryPort & AutoSessionPort;

export interface DeliverOutboundArgs {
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
}

export type SendCheckedOutcome =
  | { ok: true }
  | { ok: false; state: "blocked_target_changed" | "reply_expired"; reason: string };

// ---- Pure Delivery & Attachment Helpers ----

export function defaultPlatformReplyTtlMs(platform: WorldPlatform): number {
  if (platform === "qq") return 5 * 60_000;
  if (platform === "wechat") return 10 * 60_000;
  return 60 * 60_000;
}

export function isAmbiguousTransportError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /ETIMEDOUT|ECONNRESET|EPIPE|EAI_AGAIN|timeout|timed out|uncertain|ambiguous|network/i.test(
    msg,
  );
}

export function validateOutboundAttachments(
  attachments: readonly WorldProactiveSendAttachment[] | undefined,
):
  | { ok: true; attachments: NonNullable<WorldTransportOutboundRequest["attachments"]> }
  | { ok: false; code: "attachment_not_found"; reason: string } {
  const outboundAttachments: NonNullable<WorldTransportOutboundRequest["attachments"]> = [];
  if (!attachments || attachments.length === 0) {
    return { ok: true, attachments: outboundAttachments };
  }
  for (const att of attachments) {
    const filePath = att.filePath.trim();
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return {
        ok: false,
        code: "attachment_not_found",
        reason: `附件路径不存在或不是有效文件：${att.filePath}`,
      };
    }
    outboundAttachments.push({
      kind: att.kind,
      filePath,
      ...(att.fileName?.trim() ? { fileName: att.fileName.trim() } : {}),
      ...(att.mimeType?.trim() ? { mimeType: att.mimeType.trim() } : {}),
    });
  }
  return { ok: true, attachments: outboundAttachments };
}

export function prioritizeExactPassThroughBindings(
  worldState: WorldState,
  bindings: WorldBindingRecord[],
): WorldBindingRecord[] {
  if (bindings.length <= 1) return bindings;
  const accounts = worldState.listAccounts();
  const passThrough = bindings.filter((b) => {
    const acc = accounts.find((a) => a.platform === b.platform && a.botId === b.botId);
    if (!acc) return false;
    const granularity = normalizeWorldSessionGranularity(
      acc.sessionGranularity ?? acc.config.sessionGranularity,
    );
    const accSessionId = acc.accountSessionId ?? asNonEmptyString(acc.config.accountSessionId);
    return granularity === "per_account" && Boolean(accSessionId) && b.sessionId !== accSessionId;
  });
  if (passThrough.length > 0 && passThrough.length < bindings.length) {
    return passThrough;
  }
  return bindings;
}

// ---- `sendChecked` Pre-Send Verification & Delivery State Machine ----

export function computeAccountFingerprint(
  worldState: WorldState,
  mounted: Map<string, MountedReceiverEntry>,
  binding: Pick<WorldBindingRecord, "platform" | "botId">,
): string {
  const acc = worldState
    .listAccounts()
    .find((a) => a.platform === binding.platform && a.botId === binding.botId);
  const entry = mounted.get(`${binding.platform}:${binding.botId}`);
  const identityToken =
    entry?.config.appId ??
    entry?.config.tgBotId ??
    entry?.config.applicationId ??
    binding.botId;
  // Notice: chatLabel (display name) is intentionally EXCLUDED so display renames pass!
  return sha256Hex([
    binding.platform,
    binding.botId,
    identityToken,
    acc?.agentId ?? "",
    acc?.enabled ?? true,
  ]).slice(0, 16);
}

export function createInboundDeliveryRecord(args: {
  deliveries: WorldDeliveryRecord[];
  now: () => number;
  binding: WorldBindingRecord;
  eventId: string;
  accountFingerprint: string;
  replyTtlMs?: number;
}): WorldDeliveryRecord {
  const nowMs = args.now();
  const nowIso = new Date(nowMs).toISOString();
  const ttlMs =
    typeof args.replyTtlMs === "number" && Number.isFinite(args.replyTtlMs)
      ? args.replyTtlMs
      : args.binding.back === "reply"
        ? defaultPlatformReplyTtlMs(args.binding.platform)
        : undefined;
  const record: WorldDeliveryRecord = {
    id: `dlv_${randomUUID().slice(0, 12)}`,
    scopeKey: args.binding.scopeKey,
    bindingName: args.binding.name,
    sessionId: args.binding.sessionId,
    platform: args.binding.platform,
    botId: args.binding.botId,
    accountFingerprint: args.accountFingerprint,
    chatLabel: args.binding.chatLabel,
    eventId: args.eventId,
    state: "waiting",
    stateLabel: DELIVERY_STATE_LABELS.waiting,
    reason: "任务已入队，等待助手生成回复。",
    ...(ttlMs !== undefined ? { replyExpiresAtMs: nowMs + ttlMs } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  args.deliveries.push(record);
  while (args.deliveries.length > MAX_OUTBOX_ENTRIES) {
    args.deliveries.shift();
  }
  return record;
}

export function createProactiveDeliveryRecord(args: {
  deliveries: WorldDeliveryRecord[];
  now: () => number;
  binding: Pick<
    WorldBindingRecord,
    "name" | "scopeKey" | "sessionId" | "platform" | "botId" | "chatLabel"
  >;
  eventId: string;
  accountFingerprint: string;
  scopeKey: string;
}): WorldDeliveryRecord {
  const nowMs = args.now();
  const nowIso = new Date(nowMs).toISOString();
  const record: WorldDeliveryRecord = {
    id: `dlv_${randomUUID().slice(0, 12)}`,
    scopeKey: args.scopeKey,
    bindingName: args.binding.name,
    sessionId: args.binding.sessionId,
    platform: args.binding.platform,
    botId: args.binding.botId,
    accountFingerprint: args.accountFingerprint,
    chatLabel: args.binding.chatLabel,
    eventId: args.eventId,
    state: "waiting",
    stateLabel: DELIVERY_STATE_LABELS.waiting,
    reason: "正在执行发送前复核（账号指纹与目标路径校验）。",
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  args.deliveries.push(record);
  while (args.deliveries.length > MAX_OUTBOX_ENTRIES) {
    args.deliveries.shift();
  }
  return record;
}

export function transitionDeliveryRecord(args: {
  record: WorldDeliveryRecord;
  state: WorldDeliveryState;
  reason: string;
  now: () => number;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  extra?: { receiptId?: string; chatLabel?: string };
}): void {
  const { record, state, reason, now, recordActivity, extra } = args;
  record.state = state;
  record.stateLabel = DELIVERY_STATE_LABELS[state];
  record.reason = reason;
  record.updatedAt = new Date(now()).toISOString();
  if (extra?.receiptId) record.receiptId = extra.receiptId;
  if (extra?.chatLabel) record.chatLabel = extra.chatLabel;

  if (
    state === "blocked_target_changed" ||
    state === "reply_expired" ||
    state === "uncertain"
  ) {
    recordActivity({
      kind: "delivery",
      status: state === "uncertain" ? "error" : "warning",
      platform: record.platform,
      scopeKey: record.scopeKey,
      chatLabel: record.chatLabel,
      sessionId: record.sessionId,
      summary: `「${record.chatLabel}」投递状态：${DELIVERY_STATE_LABELS[state]}`,
      detail: reason,
    });
  }
}

/**
 * Pure pre-send `sendChecked` invariant verifier:
 * 1. Account fingerprint stability (blocks bot switch / drift);
 * 2. Stable `scopeKey` (display chatLabel renames allowed, scope/topic drift blocked);
 * 3. Reply window TTL when `back === "reply"` (never silently downgrades to proactive send).
 */
export function verifySendChecked(args: {
  fresh: WorldBindingRecord;
  deliveryRecord: WorldDeliveryRecord;
  currentFingerprint: string;
  nowMs: number;
  simulateTargetDrift?: "account" | "scope";
  checkReplyTtl?: boolean;
  contextLabel?: string;
}): SendCheckedOutcome {
  const label = args.contextLabel ?? "本次投递";
  if (
    args.simulateTargetDrift === "account" ||
    args.currentFingerprint !== args.deliveryRecord.accountFingerprint
  ) {
    return {
      ok: false,
      state: "blocked_target_changed",
      reason: `目标机器人账号指纹已变更，已拦截${label}以防止错发到其他账号。`,
    };
  }
  if (
    args.simulateTargetDrift === "scope" ||
    args.fresh.scopeKey !== args.deliveryRecord.scopeKey
  ) {
    return {
      ok: false,
      state: "blocked_target_changed",
      reason: `目标群聊或话题路径已漂移（scopeKey 不一致），已拦截${label}。`,
    };
  }
  if (
    args.checkReplyTtl &&
    args.fresh.back === "reply" &&
    args.deliveryRecord.replyExpiresAtMs !== undefined &&
    args.nowMs > args.deliveryRecord.replyExpiresAtMs
  ) {
    return {
      ok: false,
      state: "reply_expired",
      reason: "原消息回复窗口已过期，已停止投递（绝不静默降级为主动发送）。",
    };
  }
  return { ok: true };
}

// ---- Low-Level Outbound Delivery ----

export async function deliverOutboundWithHost(
  port: DeliveryPort,
  args: DeliverOutboundArgs,
): Promise<WorldOutboxReceipt> {
  const {
    binding,
    chatId,
    threadId,
    replyToMessageId,
    text,
    markdown,
    lease,
    throwOnAmbiguousError,
    activitySummary,
    attachments,
    buttons,
    metadata,
  } = args;
  const nowMs = port.now();
  const id = `out_${randomUUID().slice(0, 12)}`;
  let viaWorldRuntime = false;
  let transportDelivered: boolean | undefined;
  let transportError: string | undefined;
  let remoteMessageId: string | undefined;
  let uploadedAttachments: WorldHistoryAttachment[] | undefined;

  const activeTransport = port.transportSupervisor.getTransport(binding.platform, binding.botId);
  if (activeTransport) {
    const contextToken = port.wechatContextTokens.get(binding.scopeKey);
    const sendRes = await port.transportSupervisor.sendMessage(binding.platform, binding.botId, {
      scopeKey: binding.scopeKey,
      chatKind: binding.chatKind,
      chatId,
      ...(threadId ? { threadId } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      text,
      markdown,
      mode: replyToMessageId ? "reply" : "send",
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(buttons && buttons.length > 0 ? { buttons } : {}),
      ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
      ...(contextToken ? { contextToken } : {}),
    });
    if (sendRes.uncertain) {
      throw new Error(sendRes.errorMessage || "ETIMEDOUT: uncertain transport outcome");
    }
    if (!sendRes.ok) {
      transportDelivered = false;
      transportError = sendRes.errorMessage || sendRes.errorCode || "send_failed";
      port.recordActivity({
        kind: "delivery",
        status: "error",
        platform: binding.platform,
        scopeKey: binding.scopeKey,
        chatLabel: binding.chatLabel,
        sessionId: binding.sessionId,
        summary: `「${binding.chatLabel}」实时通道发送失败（${sendRes.errorCode ?? "send_failed"}）`,
        ...(sendRes.errorMessage ? { detail: sendRes.errorMessage } : {}),
      });
      port.log(
        `[world] live transport send failed (${binding.platform}:${binding.botId}): ${sendRes.errorCode ?? "unknown"} ${sendRes.errorMessage ?? ""}`,
      );
    } else {
      transportDelivered = true;
      remoteMessageId = sendRes.remoteMessageId;
      if (sendRes.attachments && sendRes.attachments.length > 0) {
        uploadedAttachments = sendRes.attachments;
      }
    }
  }

  if (lease && !lease.used) {
    try {
      const useIdempotency = binding.platform !== "qq";
      await Promise.resolve(
        lease.receiver.runtime.run("reply", {
          subscription: lease.subscription,
          consumer: lease.consumer,
          deliveryId: lease.deliveryId,
          eventId: lease.worldEventId,
          text: text.slice(0, 1_500),
          ...(markdown && binding.platform !== "qq" ? { markdown: true } : {}),
          ...(useIdempotency ? { idempotencyKey: sha256Hex(["reply", id]) } : {}),
        }),
      );
      lease.used = true;
      try {
        lease.receiver.runtime.run("inbox.ack", {
          subscription: lease.subscription,
          consumer: lease.consumer,
          deliveryId: lease.deliveryId,
        });
      } catch {
        // ignore ack error
      }
      viaWorldRuntime = true;
    } catch (err) {
      if (throwOnAmbiguousError && isAmbiguousTransportError(err)) {
        throw err;
      }
    }
  }

  if (!viaWorldRuntime) {
    const entry = port.mounted.get(`${binding.platform}:${binding.botId}`);
    const route = entry?.routeByScope.get(binding.scopeKey);
    if (entry?.receiver && route && binding.back === "send") {
      try {
        await Promise.resolve(
          entry.receiver.runtime.run("send", {
            on: route.on,
            scopeId: route.key,
            text: text.slice(0, 1_500),
            ...(markdown && binding.platform !== "qq" ? { markdown: true } : {}),
            idempotencyKey: sha256Hex(["send", id]),
          }),
        );
        viaWorldRuntime = true;
      } catch (err) {
        if (throwOnAmbiguousError && isAmbiguousTransportError(err)) {
          throw err;
        }
      }
    }
  }

  const receipt: WorldOutboxReceipt = {
    id,
    scopeKey: binding.scopeKey,
    platform: binding.platform,
    botId: binding.botId,
    chatId,
    ...(threadId ? { threadId } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    sessionId: binding.sessionId,
    text,
    markdown,
    deliveredAt: new Date(nowMs).toISOString(),
    viaWorldRuntime,
    ...(transportDelivered !== undefined ? { transportDelivered } : {}),
    ...(transportError ? { transportError } : {}),
    ...(remoteMessageId ? { remoteMessageId } : {}),
    ...(uploadedAttachments ? { attachments: uploadedAttachments } : {}),
  };

  port.outbox.push(receipt);
  while (port.outbox.length > MAX_OUTBOX_ENTRIES) {
    port.outbox.shift();
  }
  port.bumpOutbound(receipt.deliveredAt);

  const preview = port.formatActivityPreview ? port.formatActivityPreview(text) : undefined;
  port.recordActivity({
    kind: "outbound",
    status: transportDelivered === false ? "error" : "ok",
    platform: binding.platform,
    scopeKey: binding.scopeKey,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    summary:
      activitySummary ?? `已向 ${PLATFORM_LABELS[binding.platform]}「${binding.chatLabel}」送达回复`,
    ...(preview ? { detail: preview } : {}),
    at: receipt.deliveredAt,
  });

  if (port.messagingHistory.getPolicy(binding.scopeKey).retain) {
    port.messagingHistory.append(
      {
        scopeKey: binding.scopeKey,
        eventId: id,
        platform: binding.platform,
        senderId: `bot:${binding.botId}`,
        senderLabel: "机器人回复",
        direction: "outbound",
        body: text,
        ...(uploadedAttachments ? { attachments: uploadedAttachments } : {}),
        createdAtMs: nowMs,
      },
      nowMs,
    );
  }

  return receipt;
}

// ---- Transport Status, QQ Permissions, History, Discovery & Auto-Session Helpers ----

export function recordQQBotStatePermissionsInMap(
  scopePlatformPermissions: Map<string, ScopePlatformPermissionState>,
  scopeKey: string,
  d: Record<string, unknown>,
): void {
  const receiveScope =
    typeof d.recv_msg_setting === "string"
      ? d.recv_msg_setting
      : typeof d.receive_mode === "string"
        ? d.receive_mode
        : typeof d.recv_scope === "string"
          ? d.recv_scope
          : typeof d.receive_scope === "string"
            ? d.receive_scope
            : undefined;
  const observeAll =
    receiveScope === "all" ||
    receiveScope === "mention_and_context" ||
    d.receive_all === true ||
    d.all_messages === true
      ? true
      : receiveScope === "only_mention" || receiveScope === "mention"
        ? false
        : undefined;
  const proactiveSend =
    d.allow_proactive_msg === true ||
    d.allow_proactive_msg === 1 ||
    d.push_enabled === true ||
    d.proactive_msg === true ||
    d.proactive_enabled === true ||
    d.active_msg_enabled === true
      ? true
      : d.allow_proactive_msg === false ||
          d.allow_proactive_msg === 0 ||
          d.push_enabled === false ||
          d.proactive_msg === false
        ? false
        : undefined;
  const rawAdmin = isRecord(d.admin_permissions) ? d.admin_permissions : null;
  const adminPermissions = rawAdmin
    ? Object.fromEntries(
        Object.entries(rawAdmin).filter(([, v]) => typeof v === "boolean") as Array<
          [string, boolean]
        >,
      )
    : undefined;
  if (
    observeAll === undefined &&
    proactiveSend === undefined &&
    !receiveScope &&
    (!adminPermissions || Object.keys(adminPermissions).length === 0)
  ) {
    return;
  }
  const prev = scopePlatformPermissions.get(scopeKey) ?? {};
  scopePlatformPermissions.set(scopeKey, {
    ...prev,
    ...(observeAll !== undefined ? { observeAll } : {}),
    ...(proactiveSend !== undefined ? { proactiveSend } : {}),
    ...(receiveScope ? { receiveScope } : {}),
    ...(adminPermissions && Object.keys(adminPermissions).length > 0 ? { adminPermissions } : {}),
  });
}

export async function refreshLiveQQGroupPermissionsWithHost(
  port: TransportStatusPort,
  botId: string,
): Promise<void> {
  const groupScopes = new Set<string>();
  for (const b of port.worldState.listBindings()) {
    if (b.platform === "qq" && b.botId === botId && b.chatKind === "group") {
      groupScopes.add(b.scopeKey);
    }
  }
  for (const d of port.worldState.listDiscoveredScopes()) {
    if (d.platform === "qq" && d.botId === botId && d.chatKind === "group") {
      groupScopes.add(d.scopeKey);
    }
  }
  for (const scopeKey of groupScopes) {
    const chatId = scopeKey.split("/")[3]?.trim();
    if (!chatId) continue;
    try {
      const res = await port.transportSupervisor.callAction("qq", botId, {
        scopeKey,
        chatId,
        chatKind: "group",
        action: "qq.group.state",
      });
      if (res.ok && res.result) {
        recordQQBotStatePermissionsInMap(port.scopePlatformPermissions, scopeKey, res.result);
      }
    } catch {
      // Best-effort background refresh
    }
  }
}

export function handleTransportStatusChangeWithHost(
  port: TransportStatusPort,
  status: WorldTransportStatusInfo,
): void {
  const key = `${status.platform}:${status.botId}`;
  if (status.mode === "live") {
    port.liveTransportSeenBots.add(key);
    if (status.platform === "qq" && status.state === "connected") {
      void refreshLiveQQGroupPermissionsWithHost(port, status.botId);
    }
  } else if (!port.liveTransportSeenBots.has(key)) {
    return;
  }

  const sig = `${status.mode}|${status.state}|${status.reconnectAttempts}|${status.lastError ?? ""}`;
  if (port.lastTransportStatusSig.get(key) === sig) return;
  port.lastTransportStatusSig.set(key, sig);

  const botLabel = status.identityLabel || status.botId;
  const platformLabel = PLATFORM_LABELS[status.platform];
  let entryStatus: WorldActivityEntry["status"] = "info";
  let summary: string;
  switch (status.state) {
    case "connected":
      entryStatus = "ok";
      summary = `${platformLabel} 机器人（${botLabel}）实时连接已就绪`;
      break;
    case "connecting":
      summary = `${platformLabel} 机器人（${botLabel}）正在建立实时连接`;
      break;
    case "reconnecting":
      entryStatus = "warning";
      summary = `${platformLabel} 机器人（${botLabel}）正在自动重连（第 ${status.reconnectAttempts} 次）`;
      break;
    case "error":
      entryStatus = "error";
      summary = `${platformLabel} 机器人（${botLabel}）实时连接异常`;
      break;
    case "disconnected":
      summary = `${platformLabel} 机器人（${botLabel}）实时连接已断开`;
      break;
    default:
      summary = `${platformLabel} 机器人（${botLabel}）已切换为演示/离线模式`;
      break;
  }

  port.recordActivity({
    kind: "transport",
    status: entryStatus,
    platform: status.platform,
    summary,
    ...(status.lastError ? { detail: status.lastError } : {}),
  });
}

export function recordInboundHistoryWithHost(
  messagingHistory: MessagingHistory,
  scopeKey: string,
  frame: NormalizedFrame,
  binding: WorldBindingRecord,
  isSensitive?: (text: string) => boolean,
): void {
  if (isSensitive?.(frame.text)) return;
  const policy = messagingHistory.getPolicy(scopeKey);
  if (!policy.retain) return;
  const body =
    frame.text || frame.historyAttachments.map((a) => `[${a.label}]`).join(" ") || "";
  if (!body && frame.historyAttachments.length === 0) return;
  messagingHistory.append(
    {
      scopeKey,
      eventId: frame.eventId,
      platform: binding.platform,
      senderId: frame.senderId,
      ...(frame.senderLabel ? { senderLabel: frame.senderLabel } : {}),
      direction: "inbound",
      body,
      ...(frame.historyAttachments.length > 0 ? { attachments: frame.historyAttachments } : {}),
      createdAtMs: frame.timestampMs,
    },
    frame.timestampMs,
  );
}

export function tryRecordDiscoveredScopeWithHost(
  port: DiscoveryPort,
  scopeKey: string,
  frame: NormalizedFrame,
  nowMs: number,
): WorldDiscoveredScope | null {
  const accounts = port.worldState.listAccounts();
  const matchingAccount = accounts.find(
    (a) =>
      a.enabled &&
      a.platform === frame.platform &&
      (a.botId === frame.botId || frame.botId === "default"),
  );
  const hasExistingBotBinding = port.worldState
    .listBindings()
    .some((b) => b.platform === frame.platform && b.botId === frame.botId);
  const hasMountedReceiver = port.mounted.has(`${frame.platform}:${frame.botId}`);

  if (!matchingAccount && !hasExistingBotBinding && !hasMountedReceiver) {
    return null;
  }

  const effectiveBotId = matchingAccount?.botId ?? frame.botId;
  const rawPreview = frame.text.trim();
  const safePreview =
    rawPreview !== ""
      ? port.isSensitiveOrControlText?.(rawPreview)
        ? "（已隐藏敏感或控制消息）"
        : rawPreview.slice(0, 120)
      : frame.historyAttachments[0]
        ? `[${frame.historyAttachments[0].label}]`
        : undefined;

  return port.worldState.upsertDiscoveredScope({
    scopeKey,
    platform: frame.platform,
    botId: effectiveBotId,
    chatKind: frame.chatKind,
    chatLabel: frame.chatLabel,
    ...(frame.topicLabel ? { topicLabel: frame.topicLabel } : {}),
    senderId: frame.senderLabel || frame.senderId,
    ...(safePreview ? { firstMessagePreview: safePreview } : {}),
    whitelistHint: DEFAULT_WHITELIST_HINT,
    seenAt: new Date(nowMs).toISOString(),
  });
}

export async function notifyTrustedOwnerOfNewGroupWithHost(
  port: DiscoveryPort,
  discovered: WorldDiscoveredScope,
  frame: NormalizedFrame,
): Promise<void> {
  const accounts = port.worldState.listAccounts();
  const account =
    accounts.find(
      (a) =>
        a.enabled &&
        a.platform === frame.platform &&
        (a.botId === frame.botId || frame.botId === "default"),
    ) ??
    accounts.find(
      (a) => a.platform === frame.platform && (a.botId === frame.botId || frame.botId === "default"),
    );
  if (!account) return;
  const groupJoinPolicy = normalizeWorldGroupJoinPolicy(
    account.groupJoinPolicy ?? account.config.groupJoinPolicy,
  );
  if (groupJoinPolicy !== "discover_only") return;

  const controllers = port.listBotControllers(account.platform, account.botId);
  if (controllers.length === 0) return;

  const owner = controllers[0]!;
  let ownerPrivateScopeKey: string | undefined;
  if (owner.sourceScopeKey) {
    const parsedSource = parseScopeKey(owner.sourceScopeKey, account.platform, account.botId);
    if (parsedSource.chatKind === "private") {
      ownerPrivateScopeKey = owner.sourceScopeKey;
    }
  }
  if (!ownerPrivateScopeKey) {
    const existingPrivate = port.worldState
      .listBindings()
      .find(
        (b) =>
          b.enabled &&
          b.platform === account.platform &&
          b.botId === account.botId &&
          b.chatKind === "private" &&
          b.scopeKey.endsWith(`/${owner.senderId}`),
      );
    if (existingPrivate) {
      ownerPrivateScopeKey = existingPrivate.scopeKey;
    }
  }
  if (!ownerPrivateScopeKey && owner.senderId.trim()) {
    ownerPrivateScopeKey = `${account.platform}/${account.botId}/private/${owner.senderId.trim()}`;
  }
  if (!ownerPrivateScopeKey) return;

  const text = `👋 机器人刚被拉进新群「${discovered.chatLabel}」（目前静默保护中，不会乱插嘴）。想让我在这个群怎么配合，直接回复一句即可设定规则。`;
  try {
    await port.sendProactiveMessage({
      scopeKey: ownerPrivateScopeKey,
      text,
      allowUnbound: true,
    });
  } catch {
    // Best-effort owner private notification
  }
}

async function resolveOrCreateSharedAccountSessionWithHost(
  port: AutoSessionPort,
  account: WorldAccountRecord,
  frame: NormalizedFrame,
  defaults: WorldDefaultProjectAgent | null | undefined,
  projectId: string,
  agentId: string,
): Promise<string | null> {
  const accountKey = `${account.platform}:${account.botId}`;
  const existingInFlight = port.inFlightAccountSessions.get(accountKey);
  if (existingInFlight) return existingInFlight;

  const freshAccount =
    port.worldState.listAccounts().find((a) => a.name === account.name) ?? account;
  const savedAccountSessionId =
    freshAccount.accountSessionId ?? asNonEmptyString(freshAccount.config.accountSessionId);
  const existingValid =
    savedAccountSessionId &&
    (!port.sessions || port.sessions.findById(savedAccountSessionId) !== null);
  if (existingValid) return savedAccountSessionId;

  if (!port.createSession) return null;
  const createSession = port.createSession;
  const work = (async (): Promise<string | null> => {
    const sharedTitle = `${PLATFORM_LABELS[frame.platform]} · ${freshAccount.botLabel}（整号共享对话）`;
    const created = await createSession({
      projectId,
      agentId,
      ...(defaults?.provider && defaults?.modelId
        ? { provider: defaults.provider, modelId: defaults.modelId }
        : {}),
      ...(defaults?.workspace ? { workspace: defaults.workspace } : {}),
      title: sharedTitle,
    });
    if (port.sessions?.updateTitle) {
      try {
        port.sessions.updateTitle(created.sessionId, sharedTitle);
      } catch {
        // non-blocking
      }
    }
    port.worldState.upsertAccount({
      name: freshAccount.name,
      platform: freshAccount.platform,
      botId: freshAccount.botId,
      botLabel: freshAccount.botLabel,
      agentId: freshAccount.agentId,
      autoSession: freshAccount.autoSession,
      defaultOn: freshAccount.defaultOn,
      defaultBack: freshAccount.defaultBack,
      retainHistory: freshAccount.retainHistory,
      enabled: freshAccount.enabled,
      config: {
        ...freshAccount.config,
        sessionGranularity: "per_account",
        accountSessionId: created.sessionId,
      },
    });
    return created.sessionId;
  })();

  port.inFlightAccountSessions.set(accountKey, work);
  try {
    return await work;
  } finally {
    if (port.inFlightAccountSessions.get(accountKey) === work) {
      port.inFlightAccountSessions.delete(accountKey);
    }
  }
}

async function createAutoSessionBindingWithHost(
  port: AutoSessionPort,
  scopeKey: string,
  frame: NormalizedFrame,
  account: WorldAccountRecord,
): Promise<WorldBindingRecord | null> {
  const defaults = await port.resolveDefaultProjectAgent?.(account.agentId);
  const projectId = defaults?.projectId ?? "default_project";
  const agentId = account.agentId || defaults?.agentId || "default_agent";
  const granularity = normalizeWorldSessionGranularity(
    account.sessionGranularity ?? account.config.sessionGranularity,
  );

  const alreadyBound = port.worldState
    .listBindings()
    .filter((b) => b.enabled && b.scopeKey === scopeKey);
  if (alreadyBound.length > 0) {
    return prioritizeExactPassThroughBindings(port.worldState, alreadyBound)[0]!;
  }

  let targetSessionId: string;
  if (granularity === "per_account") {
    const sharedId = await resolveOrCreateSharedAccountSessionWithHost(
      port,
      account,
      frame,
      defaults,
      projectId,
      agentId,
    );
    if (!sharedId) return null;
    targetSessionId = sharedId;
  } else {
    if (!port.createSession) return null;
    const title = `${PLATFORM_LABELS[frame.platform]} · ${frame.chatLabel}${frame.topicLabel ? ` / ${frame.topicLabel}` : ""}`;
    const created = await port.createSession({
      projectId,
      agentId,
      ...(defaults?.provider && defaults?.modelId
        ? { provider: defaults.provider, modelId: defaults.modelId }
        : {}),
      ...(defaults?.workspace ? { workspace: defaults.workspace } : {}),
      title,
    });
    if (port.sessions?.updateTitle) {
      try {
        port.sessions.updateTitle(created.sessionId, title);
      } catch {
        // non-blocking
      }
    }
    targetSessionId = created.sessionId;
  }

  const scopeDisambiguator =
    granularity === "per_account" || frame.threadId
      ? `-${sha256Hex(scopeKey).slice(0, 6)}`
      : "";
  const name = sanitizeSlug(
    `auto-${frame.platform}-${frame.chatId.slice(-8)}${scopeDisambiguator}-${targetSessionId.slice(-6)}`,
  );
  const binding = port.worldState.upsertBinding({
    name,
    scopeKey,
    sessionId: targetSessionId,
    botId: account.botId,
    platform: frame.platform,
    chatKind: frame.chatKind,
    chatLabel: frame.chatLabel,
    ...(frame.topicLabel ? { topicLabel: frame.topicLabel } : {}),
    on: account.defaultOn,
    observe: false,
    back: account.defaultBack,
    emit: "final",
    split: false,
    markdown: true,
    retainHistory: account.retainHistory,
    enabled: true,
  });
  if (account.retainHistory) {
    port.messagingHistory.setPolicy(scopeKey, { retain: true });
  }
  port.sync();
  return binding;
}

export async function tryAutoSessionWithHost(
  port: AutoSessionPort,
  scopeKey: string,
  frame: NormalizedFrame,
): Promise<WorldBindingRecord | null> {
  const existingInFlight = port.inFlightAutoSessions.get(scopeKey);
  if (existingInFlight) return existingInFlight;

  const alreadyBound = port.worldState
    .listBindings()
    .filter((b) => b.enabled && b.scopeKey === scopeKey);
  if (alreadyBound.length > 0) {
    return prioritizeExactPassThroughBindings(port.worldState, alreadyBound)[0]!;
  }

  const account = port.worldState
    .listAccounts()
    .find(
      (a) =>
        a.enabled &&
        a.autoSession &&
        a.platform === frame.platform &&
        (a.botId === frame.botId || frame.botId === "default"),
    );
  if (!account) return null;

  const groupJoinPolicy = normalizeWorldGroupJoinPolicy(
    account.groupJoinPolicy ?? account.config.groupJoinPolicy,
  );
  if (frame.chatKind === "group" && groupJoinPolicy === "discover_only") {
    return null;
  }

  const qualifies = frame.chatKind === "private" || frame.mentioned || account.defaultOn === "all";
  if (!qualifies) return null;

  const work = createAutoSessionBindingWithHost(port, scopeKey, frame, account);
  port.inFlightAutoSessions.set(scopeKey, work);
  try {
    return await work;
  } finally {
    if (port.inFlightAutoSessions.get(scopeKey) === work) {
      port.inFlightAutoSessions.delete(scopeKey);
    }
  }
}

export async function createRotatedSessionWithHost(
  port: Pick<AutoSessionPort, "sessions" | "createSession" | "resolveDefaultProjectAgent">,
  binding: WorldBindingRecord,
  title: string,
  explicitBaseSessionId?: string,
): Promise<WorldSessionRecord> {
  if (!port.createSession) {
    throw new Error("WorldLiveController 未配置 createSession 能力，无法创建新会话。");
  }
  const baseId = explicitBaseSessionId ?? binding.sessionId;
  const existing = port.sessions?.findById(baseId) ?? null;
  const defaults = existing ? null : await port.resolveDefaultProjectAgent?.();
  const projectId = existing?.projectId ?? defaults?.projectId ?? "default_project";
  const agentId = existing?.agentId ?? defaults?.agentId ?? "default_agent";
  const provider = existing?.provider ?? defaults?.provider;
  const modelId = existing?.modelId ?? defaults?.modelId;
  const workspace = existing?.workspace ?? defaults?.workspace;

  const created = await port.createSession({
    projectId,
    agentId,
    ...(provider && modelId ? { provider, modelId } : {}),
    ...(workspace ? { workspace } : {}),
    title,
  });
  if (port.sessions?.updateTitle) {
    try {
      port.sessions.updateTitle(created.sessionId, title);
    } catch {
      // non-blocking
    }
  }
  return created;
}
