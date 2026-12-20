/**
 * World Per-Session FIFO Turn Dispatcher, Desktop Sync Hook & Turn Progress Feedback.
 *
 * Responsibilities:
 * - Narrow `TurnDispatcherPort` containing ONLY fields/callbacks required for turn dispatch
 * - Per-Session FIFO serial queue (`dispatchToSession`, `executeSerializedSessionTurn`)
 * - Turn progress feedback (`fireTurnProgressReaction`, `createLiveEditPlaceholderController`)
 *   including clean placeholder deletion (with fallback edit) on `OutboundFilter` drop / `NO_REPLY`
 * - Persistent desktop output sync hook (`attachPersistentOutputHook`, `deliverDesktopSyncMessage`)
 * - Inbound deferred scope debounce flushing (`scheduleDeferredScope`, `flushDeferredScope`)
 * - Turn abort & active session telemetry (`abortScopeTurnWithHost`, `listActiveSessionsSummaryWithHost`,
 *   `formatScopeStatusMessage`, `formatActiveSessionsMessage`)
 *
 * ZERO imports from `../world-live-controller.js` or `./im-commands.js`.
 */
import { randomUUID } from "node:crypto";
import { toFallbackMarkdown } from "@prismshadow/a2ui";
import type { AmspRecord } from "@prismshadow/penguin-core";
import type { ChannelEvent } from "@prismshadow/penguin-library-session";
import { splitReplyLines, type MessagingTaskRunnerShape } from "../bridge.js";
import type { MessagingHistory, WorldState } from "../messaging.js";
import type { MessagingChannels } from "../ports.js";
import { computeScopeIsolation } from "../world-capabilities.js";
import type { WorldTransportSupervisor } from "../world-transports/index.js";
import {
  normalizeWorldSessionGranularity,
  type WorldAccountRecord,
  type WorldActivityEntry,
  type WorldBindingRecord,
  type WorldDeliveryRecord,
  type WorldDeliveryState,
  type WorldHistoryMessage,
  type WorldInboundFilterContext,
  type WorldInboundFilterDecision,
  type WorldInboundFilterFn,
  type WorldOutboundFilterContext,
  type WorldOutboundFilterDecision,
  type WorldOutboxReceipt,
  type WorldPlatform,
  type WorldSenderTrustTier,
  type WorldSessionTriggerOrigin,
  type WorldStopTurnResult,
  type WorldTurnProgressMode,
  type WorldWorkerRunRecord,
} from "../world-vocabulary.js";
import {
  evaluateInboundFilterChain,
  type CompiledPersistedInboundRule,
  type DeferredScopeBuffer,
  type DeferredScopeMessageItem,
} from "./hook-filters.js";
import {
  asNonEmptyString,
  createProactiveDeliveryRecord,
  isNoReplyText,
  isRecord,
  isWorldPlatform,
  MAX_OUTBOX_ENTRIES,
  parseScopeKey,
  PLATFORM_LABELS,
  prioritizeExactPassThroughBindings,
  safeActivityPreview,
  verifySendChecked,
  WATCHER_SAFETY_TTL_MS,
  type ActiveSessionTurn,
  type ActivityRecordInput,
  type DeliverOutboundArgs,
  type NormalizedFrame,
  type ObservedNativeUsage,
  type WorldActiveSessionsSummary,
  type WorldActiveSessionSummaryItem,
  type WorldIngestRequest,
  type WorldIngestResult,
  type WorldReplyLease,
} from "./runtime-bridge.js";

// ---- Shared Turn Dispatcher Types ----

export interface DeferredScopeLatest {
  req: WorldIngestRequest;
  normalized: NormalizedFrame;
  wakingBindings: WorldBindingRecord[];
  lease: WorldReplyLease | null;
  viaWorldRuntime: boolean;
  autoCreatedSession: boolean;
}

// ---- Narrow Port ----

export interface TurnDispatcherPort {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  runner: MessagingTaskRunnerShape;
  channels: MessagingChannels;
  transportSupervisor: WorldTransportSupervisor;
  outbox: WorldOutboxReceipt[];
  deliveries: WorldDeliveryRecord[];
  activeWatchers: Set<() => void>;
  activeInboundSessions: Map<string, number>;
  activeTriggerBySession: Map<string, WorldSessionTriggerOrigin>;
  activeTurnsBySession: Map<string, ActiveSessionTurn>;
  stopCallbackSessionAliases: Map<string, string>;
  lastObservedUsageBySession: Map<string, ObservedNativeUsage>;
  sessionDispatchChains: Map<string, Promise<void>>;
  dispatchedEventSessions: Set<string>;
  deferredScopes: Map<string, DeferredScopeBuffer<DeferredScopeLatest>>;
  programmaticInboundFilters: Map<string, WorldInboundFilterFn>;
  getPersistedInboundRules: () => CompiledPersistedInboundRule[];
  maxConcurrentWorkers: number;
  isOnline: () => boolean;
  now: () => number;
  log: (line: string) => void;
  getQueuedDispatchCount: () => number;
  adjustQueuedDispatchCount: (delta: number) => void;
  bumpOutbound: (deliveredAt: string) => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  isTrustedController: (platform: WorldPlatform, botId: string, senderId?: string) => boolean;
  getAccountTurnProgressMode: (platform?: WorldPlatform, botId?: string) => WorldTurnProgressMode;
  isDesktopOutputSyncEnabled: (binding: WorldBindingRecord) => boolean;
  computeAccountFingerprint: (binding: Pick<WorldBindingRecord, "platform" | "botId">) => string;
  createDeliveryRecord: (
    binding: WorldBindingRecord,
    eventId: string,
    req: WorldIngestRequest,
  ) => WorldDeliveryRecord;
  transitionDelivery: (
    record: WorldDeliveryRecord,
    state: WorldDeliveryState,
    reason: string,
    extra?: { receiptId?: string; chatLabel?: string },
  ) => void;
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
  evaluateOutboundFilters: (
    ctx: WorldOutboundFilterContext,
    primaryOverride?: Pick<WorldBindingRecord, "name" | "outboundFilter"> | null,
  ) => Promise<WorldOutboundFilterDecision>;
  buildExternalInboundRecords: (
    binding: WorldBindingRecord,
    frame: NormalizedFrame,
  ) => Promise<AmspRecord[] | null>;
  rememberDispatchedEventSession: (key: string) => void;
  listWorkerRuns: (filter?: { scopeKey?: string; status?: string }) => WorldWorkerRunRecord[];
}

// ---- Small Cohesive Helpers ----

export function deduplicateBindingsByScopeSession(
  bindings: WorldBindingRecord[],
): WorldBindingRecord[] {
  const seen = new Set<string>();
  const out: WorldBindingRecord[] = [];
  for (const b of bindings) {
    const key = `${b.scopeKey}::${b.sessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(b);
  }
  return out;
}

export function fireTurnProgressReaction(
  port: Pick<TurnDispatcherPort, "transportSupervisor" | "recordActivity">,
  binding: WorldBindingRecord,
  frame: NormalizedFrame,
  targetMessageId: string,
  emoji: string,
): void {
  const activeTransport = port.transportSupervisor.getTransport(binding.platform, binding.botId);
  if (activeTransport) {
    void port.transportSupervisor
      .callAction(binding.platform, binding.botId, {
        scopeKey: binding.scopeKey,
        chatId: frame.chatId,
        chatKind: binding.chatKind,
        ...(frame.threadId ? { threadId: frame.threadId } : {}),
        action: "reaction.add",
        args: { emoji, content: emoji, messageId: targetMessageId },
        eventId: targetMessageId,
      })
      .catch(() => {});
    return;
  }
  port.recordActivity({
    kind: "action",
    status: "info",
    platform: binding.platform,
    scopeKey: binding.scopeKey,
    chatLabel: binding.chatLabel,
    sessionId: binding.sessionId,
    summary: `已为 ${PLATFORM_LABELS[binding.platform]}「${binding.chatLabel}」标记进度表情 ${emoji}`,
    detail: `reaction.add(${emoji}) -> ${targetMessageId}`,
  });
}

export function buildStopCallbackData(
  aliases: Map<string, string>,
  sessionId: string,
): string {
  const direct = `wstop:${sessionId}`;
  if (Buffer.byteLength(direct, "utf8") <= 64) return direct;
  const shortToken = randomUUID().replace(/-/g, "").slice(0, 12);
  aliases.set(shortToken, sessionId);
  if (aliases.size > 1_000) {
    const oldest = aliases.keys().next().value;
    if (oldest !== undefined) aliases.delete(oldest);
  }
  return `wstop:${shortToken}`;
}

export function recordObservedUsage(
  usageMap: Map<string, ObservedNativeUsage>,
  now: () => number,
  sessionId: string,
  candidate: unknown,
): void {
  if (!isRecord(candidate)) return;
  const pickNum = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = candidate[k];
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.floor(v);
    }
    return undefined;
  };
  const inputTokens = pickNum("inputTokens", "input_tokens", "promptTokens", "prompt_tokens");
  const outputTokens = pickNum("outputTokens", "output_tokens", "completionTokens", "completion_tokens");
  const totalTokens = pickNum("totalTokens", "total_tokens");
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return;
  usageMap.set(sessionId, {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    observedAt: new Date(now()).toISOString(),
  });
}

// ---- `live_edit` Placeholder Controller (with Drop / NO_REPLY Delete + Fallback) ----

interface LiveEditPlaceholderController {
  sendInitial: () => Promise<void>;
  updateProgressStep: (stepCount: number, toolName: string, startedAtMs: number) => void;
  tryCompleteInPlace: (args: {
    singleText: string;
    fresh: WorldBindingRecord;
    deliveryRecord: WorldDeliveryRecord;
    replyIdForOrigin?: string;
    effectiveMarkdown: boolean;
    renamedDisplayOnly: boolean;
    delivered: WorldOutboxReceipt[];
  }) => Promise<boolean>;
  finalizeSuppressed: (reason: "outbound_drop" | "no_reply") => Promise<void>;
  finalizeAfterPieces: () => Promise<void>;
  finalizeOnCleanup: (aborted: boolean, finishMode: "completed" | "aborted" | "error" | "timeout") => void;
}

function recordInPlaceLiveEditReceipt(args: {
  port: TurnDispatcherPort;
  frame: NormalizedFrame;
  placeholderMsgId: string;
  singleText: string;
  fresh: WorldBindingRecord;
  deliveryRecord: WorldDeliveryRecord;
  replyIdForOrigin?: string;
  effectiveMarkdown: boolean;
  renamedDisplayOnly: boolean;
  delivered: WorldOutboxReceipt[];
}): void {
  const { port, frame, placeholderMsgId, singleText, fresh, deliveryRecord, replyIdForOrigin, effectiveMarkdown, renamedDisplayOnly, delivered } = args;
  const nowMs = port.now();
  const receiptId = `out_${randomUUID().slice(0, 12)}`;
  const receipt: WorldOutboxReceipt = {
    id: receiptId,
    scopeKey: fresh.scopeKey,
    platform: fresh.platform,
    botId: fresh.botId,
    chatId: frame.chatId,
    ...(frame.threadId ? { threadId: frame.threadId } : {}),
    ...(replyIdForOrigin ? { replyToMessageId: replyIdForOrigin } : {}),
    sessionId: fresh.sessionId,
    text: singleText,
    markdown: effectiveMarkdown,
    deliveredAt: new Date(nowMs).toISOString(),
    viaWorldRuntime: false,
    transportDelivered: true,
    remoteMessageId: placeholderMsgId,
  };
  port.outbox.push(receipt);
  while (port.outbox.length > MAX_OUTBOX_ENTRIES) port.outbox.shift();
  port.bumpOutbound(receipt.deliveredAt);
  port.recordActivity({
    kind: "outbound",
    status: "ok",
    platform: fresh.platform,
    scopeKey: fresh.scopeKey,
    chatLabel: fresh.chatLabel,
    sessionId: fresh.sessionId,
    summary: `已通过实时编辑向 ${PLATFORM_LABELS[fresh.platform]}「${fresh.chatLabel}」送达最终回复`,
    ...(safeActivityPreview(singleText) ? { detail: safeActivityPreview(singleText) } : {}),
    at: receipt.deliveredAt,
  });
  if (port.messagingHistory.getPolicy(fresh.scopeKey).retain) {
    port.messagingHistory.append(
      {
        scopeKey: fresh.scopeKey,
        eventId: receiptId,
        platform: fresh.platform,
        senderId: `bot:${fresh.botId}`,
        senderLabel: "机器人回复",
        direction: "outbound",
        body: singleText,
        createdAtMs: nowMs,
      },
      nowMs,
    );
  }
  delivered.push(receipt);
  port.transitionDelivery(
    deliveryRecord,
    "delivered",
    renamedDisplayOnly
      ? `群显示名已变更为「${fresh.chatLabel}」，已原地编辑更新最终回复。`
      : "已原地编辑进度消息为最终回复并移除停止按钮。",
    { receiptId: receipt.id, chatLabel: fresh.chatLabel },
  );
}

function createLiveEditPlaceholderController(
  port: TurnDispatcherPort,
  binding: WorldBindingRecord,
  frame: NormalizedFrame,
  runSessionId: string,
  enabled: boolean,
): LiveEditPlaceholderController {
  let placeholderMsgId: string | null = null;
  let placeholderFinalized = false;
  let lastProgressEditAtMs = 0;
  let editChain: Promise<void> = Promise.resolve();

  const editBestEffort = (text: string, clearButtons: boolean): Promise<boolean> => {
    if (!placeholderMsgId) return Promise.resolve(false);
    if (binding.platform !== "telegram" && binding.platform !== "discord") return Promise.resolve(false);
    const msgId = placeholderMsgId;
    const action = binding.platform === "telegram" ? "telegram.message.edit" : "discord.message.edit";
    const op = editChain
      .catch(() => {})
      .then(async () => {
        const res = await port.transportSupervisor.callAction(binding.platform, binding.botId, {
          scopeKey: binding.scopeKey,
          chatId: frame.chatId,
          chatKind: binding.chatKind,
          ...(frame.threadId ? { threadId: frame.threadId } : {}),
          action,
          args: { messageId: msgId, text, ...(clearButtons ? { clearButtons: true } : {}) },
          eventId: msgId,
        });
        return res.ok;
      })
      .catch(() => false);
    editChain = op.then(() => {});
    return op;
  };

  const deleteBestEffort = (): Promise<boolean> => {
    if (!placeholderMsgId) return Promise.resolve(false);
    if (binding.platform !== "telegram" && binding.platform !== "discord") return Promise.resolve(false);
    const msgId = placeholderMsgId;
    const action = binding.platform === "telegram" ? "telegram.message.delete" : "discord.message.delete";
    const op = editChain
      .catch(() => {})
      .then(async () => {
        const res = await port.transportSupervisor.callAction(binding.platform, binding.botId, {
          scopeKey: binding.scopeKey,
          chatId: frame.chatId,
          chatKind: binding.chatKind,
          ...(frame.threadId ? { threadId: frame.threadId } : {}),
          action,
          args: { messageId: msgId },
          eventId: msgId,
        });
        return res.ok;
      })
      .catch(() => false);
    editChain = op.then(() => {});
    return op;
  };

  return {
    sendInitial: async () => {
      if (!enabled) return;
      try {
        const replyId = binding.back === "reply" ? (frame.replyToMessageId ?? frame.eventId) : undefined;
        const stopBtnData = buildStopCallbackData(port.stopCallbackSessionAliases, runSessionId);
        const res = await port.transportSupervisor.sendMessage(binding.platform, binding.botId, {
          scopeKey: binding.scopeKey,
          chatKind: binding.chatKind,
          chatId: frame.chatId,
          ...(frame.threadId ? { threadId: frame.threadId } : {}),
          ...(replyId ? { replyToMessageId: replyId } : {}),
          text: "⏳ 正在处理中…",
          markdown: false,
          mode: replyId ? "reply" : "send",
          buttons: [[{ label: "⏹ 停止", callbackData: stopBtnData, style: "danger" }]],
        });
        if (res.ok && res.remoteMessageId) placeholderMsgId = res.remoteMessageId;
      } catch {
        // Best-effort placeholder; never block main turn execution.
      }
    },

    updateProgressStep: (stepCount, toolName, startedAtMs) => {
      if (!placeholderMsgId || placeholderFinalized) return;
      const now = port.now();
      if (lastProgressEditAtMs !== 0 && now - lastProgressEditAtMs < 1_500) return;
      lastProgressEditAtMs = now;
      const elapsedSec = Math.max(0, Math.round((now - startedAtMs) / 1000));
      void editBestEffort(`⏳ 正在处理中…（第 ${stepCount} 步 · ${toolName} · 已耗时 ${elapsedSec}s）`, false);
    },

    tryCompleteInPlace: async (completeArgs) => {
      if (!placeholderMsgId || placeholderFinalized) return false;
      const maxEditChars = completeArgs.fresh.platform === "discord" ? 2_000 : 4_000;
      if (completeArgs.singleText.length > maxEditChars) return false;
      const editedOk = await editBestEffort(completeArgs.singleText, true);
      if (!editedOk) return false;
      placeholderFinalized = true;
      recordInPlaceLiveEditReceipt({ port, frame, placeholderMsgId, ...completeArgs });
      return true;
    },

    finalizeSuppressed: async (reason) => {
      if (!placeholderMsgId || placeholderFinalized) return;
      placeholderFinalized = true;
      const deleted = await deleteBestEffort();
      if (!deleted) {
        const fallbackText =
          reason === "outbound_drop" ? "🔇 已由出站规则静默拦截" : "🔇 本轮无需回复";
        await editBestEffort(fallbackText, true);
      }
    },

    finalizeAfterPieces: async () => {
      if (!placeholderMsgId || placeholderFinalized) return;
      placeholderFinalized = true;
      await editBestEffort("✅ 已完成", true);
    },

    finalizeOnCleanup: (aborted, finishMode) => {
      if (!placeholderMsgId || placeholderFinalized) return;
      placeholderFinalized = true;
      if (aborted || finishMode === "aborted") {
        void editBestEffort("⏹ 已停止处理。", true);
      } else if (finishMode === "completed") {
        void editBestEffort("✅ 已完成", true);
      }
    },
  };
}

// ---- Quadrant 4a: Persistent Desktop Output Sync (`desktop_sync`) ----

async function deliverDesktopSyncMessage(
  port: TurnDispatcherPort,
  sessionId: string,
  bindingName: string,
  body: string,
  snapshot: { accountFingerprint: string; scopeKey: string; chatLabel: string },
): Promise<void> {
  const fresh = port.worldState.findBinding(bindingName);
  const fallbackParsed = parseScopeKey(snapshot.scopeKey, "qq");
  if (isNoReplyText(body)) {
    port.recordActivity({
      kind: "skipped",
      status: "info",
      platform: fresh?.platform ?? fallbackParsed.platform,
      scopeKey: snapshot.scopeKey,
      chatLabel: fresh?.chatLabel ?? snapshot.chatLabel,
      sessionId,
      summary: "助手输出 NO_REPLY，已静默抑制外发",
    });
    return;
  }

  const deliveryRecord = createProactiveDeliveryRecord({
    deliveries: port.deliveries,
    now: port.now,
    binding: fresh ?? {
      name: bindingName,
      scopeKey: snapshot.scopeKey,
      sessionId,
      platform: fallbackParsed.platform,
      botId: fallbackParsed.botId,
      chatLabel: snapshot.chatLabel,
    },
    eventId: `hook_${randomUUID().slice(0, 10)}`,
    accountFingerprint: snapshot.accountFingerprint,
    scopeKey: snapshot.scopeKey,
  });

  if (
    !fresh ||
    !fresh.enabled ||
    fresh.sessionId !== sessionId ||
    !port.isDesktopOutputSyncEnabled(fresh)
  ) {
    port.transitionDelivery(
      deliveryRecord,
      "blocked_target_changed",
      "挂载会话已切换、规则已停用或主动发送权限已关闭，已拦截桌面自动同步。",
    );
    return;
  }

  const parsed = parseScopeKey(fresh.scopeKey, fresh.platform, fresh.botId, fresh.chatKind);
  const outDecision = await port.evaluateOutboundFilters(
    {
      direction: "outbound",
      source: "desktop_sync",
      bindingName: fresh.name,
      scopeKey: fresh.scopeKey,
      platform: fresh.platform,
      sessionId,
      origin: {
        scopeKey: fresh.scopeKey,
        chatId: parsed.chatId,
        ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      },
      text: body,
      markdown: fresh.markdown,
    },
    fresh,
  );
  if (outDecision.action === "drop") {
    port.recordActivity({
      kind: "delivery",
      status: "info",
      platform: fresh.platform,
      scopeKey: fresh.scopeKey,
      chatLabel: fresh.chatLabel,
      sessionId,
      summary: `「${fresh.chatLabel}」桌面自动同步消息已被出站过滤器拦截`,
      ...(outDecision.reason ? { detail: outDecision.reason } : {}),
    });
    return;
  }

  const effectiveBody = outDecision.textOverride !== undefined ? outDecision.textOverride : body;
  const effectiveMarkdown = outDecision.markdown !== undefined ? outDecision.markdown : fresh.markdown;
  if (!effectiveBody.trim() || isNoReplyText(effectiveBody)) return;

  const checked = verifySendChecked({
    fresh,
    deliveryRecord,
    currentFingerprint: port.computeAccountFingerprint(fresh),
    nowMs: port.now(),
    contextLabel: "桌面自动同步",
  });
  if (!checked.ok) {
    port.transitionDelivery(deliveryRecord, checked.state, checked.reason);
    return;
  }

  const rawPieces = fresh.split ? splitReplyLines(effectiveBody) : [effectiveBody];
  const pieces = rawPieces.length > 0 ? rawPieces : [effectiveBody];
  const renamedDisplayOnly = fresh.chatLabel !== snapshot.chatLabel;

  for (const piece of pieces) {
    try {
      const receipt = await port.deliverOutbound({
        binding: fresh,
        chatId: parsed.chatId,
        threadId: parsed.threadId,
        text: piece,
        markdown: effectiveMarkdown,
        lease: null,
        throwOnAmbiguousError: true,
        activitySummary: `桌面回复已自动同步至「${fresh.chatLabel}」`,
      });
      port.transitionDelivery(
        deliveryRecord,
        "delivered",
        renamedDisplayOnly
          ? `群显示名已变更为「${fresh.chatLabel}」，桌面回复已完成账号指纹与目标路径复核并自动同步投递。`
          : "桌面回复已完成账号指纹与目标路径复核并自动同步投递。",
        { receiptId: receipt.id, chatLabel: fresh.chatLabel },
      );
    } catch (err) {
      port.transitionDelivery(
        deliveryRecord,
        "uncertain",
        "桌面自动同步外发通道返回不确定结果（网络超时或状态未知），已暂停且绝不自动重发，请人工核实。",
        { chatLabel: fresh.chatLabel },
      );
      port.log(
        `[world] uncertain desktop output hook delivery paused (no auto-retry) for binding=${fresh.name}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return;
    }
  }
}

export function attachPersistentOutputHook(
  port: TurnDispatcherPort,
  sessionId: string,
): () => void {
  let disposed = false;
  let inCompaction = false;
  let sawRunning = false;
  const heldByBinding = new Map<
    string,
    { text: string; accountFingerprint: string; scopeKey: string; chatLabel: string }
  >();
  let sendChain: Promise<void> = Promise.resolve();

  const enqueue = (
    bindingName: string,
    body: string,
    snapshot: { accountFingerprint: string; scopeKey: string; chatLabel: string },
  ) => {
    sendChain = sendChain.then(async () => {
      if (disposed || !port.isOnline()) return;
      await deliverDesktopSyncMessage(port, sessionId, bindingName, body, snapshot);
    });
  };

  const unsub = port.channels.get(sessionId).subscribe((evt: ChannelEvent) => {
    if (disposed || !port.isOnline()) return;
    if ((port.activeInboundSessions.get(sessionId) ?? 0) > 0) return;

    let data: unknown;
    try {
      data = JSON.parse(evt.data);
    } catch {
      return;
    }

    if (evt.event === "server_event") {
      const ev = data as { type?: string; state?: string };
      if (ev.type === "task_state" && typeof ev.state === "string") {
        if (ev.state === "running") {
          sawRunning = true;
          inCompaction = false;
          heldByBinding.clear();
        } else if (ev.state === "idle") {
          if (heldByBinding.size > 0) {
            const entries = [...heldByBinding.entries()];
            heldByBinding.clear();
            for (const [bindingName, held] of entries) enqueue(bindingName, held.text, held);
          }
          if (sawRunning) sawRunning = false;
        }
      }
      return;
    }

    const msg = data as AmspRecord;
    if (msg.origin !== undefined && msg.origin.length > 0) return;
    const payload = msg.payload as { type?: string; role?: string; text?: string } | undefined;
    if (!payload || typeof payload !== "object") return;

    if (msg.type === "event_msg") {
      if (payload.type === "compaction_begin") inCompaction = true;
      else if (payload.type === "compaction_end") inCompaction = false;
      return;
    }
    if (msg.type !== "model_msg" || inCompaction) return;
    if (payload.type !== "text" || payload.role !== "assistant" || typeof payload.text !== "string") return;

    const body = toFallbackMarkdown(payload.text).trim();
    if (!body) return;

    const targetBindings = port.worldState
      .listBindings()
      .filter((b) => b.enabled && b.sessionId === sessionId && port.isDesktopOutputSyncEnabled(b));
    for (const binding of targetBindings) {
      const snapshot = {
        accountFingerprint: port.computeAccountFingerprint(binding),
        scopeKey: binding.scopeKey,
        chatLabel: binding.chatLabel,
      };
      if (binding.emit === "final") {
        heldByBinding.set(binding.name, { text: body, ...snapshot });
      } else {
        enqueue(binding.name, body, snapshot);
      }
    }
  });

  return () => {
    disposed = true;
    heldByBinding.clear();
    unsub();
  };
}

// ---- Passive Inbound Filter Evaluation & Deferred Scope Buffer (Debounce / Defer) ----

export function hasActiveInboundFilters(port: TurnDispatcherPort): boolean {
  return port.programmaticInboundFilters.size > 0 || port.getPersistedInboundRules().length > 0;
}

export async function evaluateInboundFiltersWithPort(
  port: TurnDispatcherPort,
  args: {
    scopeKey: string;
    primary: WorldBindingRecord;
    normalized: NormalizedFrame;
    deferredMessages?: DeferredScopeMessageItem[];
  },
): Promise<WorldInboundFilterDecision> {
  const { scopeKey, primary, normalized, deferredMessages } = args;
  const recentMessages: readonly WorldHistoryMessage[] = port.messagingHistory.getPolicy(scopeKey).retain
    ? port.messagingHistory.query(scopeKey, { limit: 20 }).messages
    : [];
  const senderTrustTier: WorldSenderTrustTier = port.isTrustedController(
    primary.platform,
    primary.botId,
    normalized.senderId,
  )
    ? "trusted_controller"
    : "untrusted_member";
  const ctx: WorldInboundFilterContext = {
    platform: normalized.platform,
    botId: primary.botId,
    scopeKey,
    chatKind: primary.chatKind,
    chatLabel: primary.chatLabel,
    ...(primary.topicLabel ? { topicLabel: primary.topicLabel } : {}),
    eventId: normalized.eventId,
    senderId: normalized.senderId,
    ...(normalized.senderLabel ? { senderName: normalized.senderLabel } : {}),
    text: normalized.text,
    mentioned: normalized.mentioned,
    timestampMs: normalized.timestampMs,
    ...(normalized.historyAttachments.length > 0 ? { attachments: normalized.historyAttachments } : {}),
    ...(normalized.quotedMessage ? { quotedMessage: normalized.quotedMessage } : {}),
    recentMessages,
    ...(deferredMessages && deferredMessages.length > 0 ? { deferredMessages: [...deferredMessages] } : {}),
  };
  return await evaluateInboundFilterChain({
    ctx,
    primary,
    senderTrustTier,
    programmaticFilters: port.programmaticInboundFilters,
    persistedRules: port.getPersistedInboundRules(),
    reportActivity: (entry) => {
      port.recordActivity(entry);
    },
  });
}

export async function applyPassiveInboundFiltersWithPort(
  port: TurnDispatcherPort,
  args: {
    scopeKey: string;
    activePrimary: WorldBindingRecord;
    normalized: NormalizedFrame;
    wakingBindings: WorldBindingRecord[];
    lease: WorldReplyLease | null;
    viaWorldRuntime: boolean;
    autoCreatedSession: boolean;
    req: WorldIngestRequest;
  },
): Promise<{ earlyResult?: WorldIngestResult; effectiveNormalized: NormalizedFrame }> {
  const { scopeKey, activePrimary, normalized, wakingBindings, lease, viaWorldRuntime, autoCreatedSession, req } = args;
  if (!hasActiveInboundFilters(port)) return { effectiveNormalized: normalized };

  const existingBuf = port.deferredScopes.get(scopeKey);
  const filterDecision = await evaluateInboundFiltersWithPort(port, {
    scopeKey,
    primary: activePrimary,
    normalized,
    ...(existingBuf ? { deferredMessages: [...existingBuf.messages] } : {}),
  });

  if (filterDecision.action === "drop") {
    port.recordActivity({
      kind: "skipped",
      status: "info",
      platform: normalized.platform,
      scopeKey,
      chatLabel: activePrimary.chatLabel,
      sessionId: activePrimary.sessionId,
      summary: `「${activePrimary.chatLabel}」消息已被前置过滤器丢弃，未唤醒 AI`,
      ...(filterDecision.reason ? { detail: filterDecision.reason } : {}),
    });
    return {
      effectiveNormalized: normalized,
      earlyResult: {
        outcome: "ignored",
        reason: filterDecision.reason ?? "dropped_by_inbound_filter",
        scopeKey,
        eventId: normalized.eventId,
        viaWorldRuntime,
      },
    };
  }

  if (filterDecision.action === "defer") {
    scheduleDeferredScope(port, scopeKey, filterDecision.delayMs, {
      req,
      normalized,
      wakingBindings,
      lease,
      viaWorldRuntime,
      autoCreatedSession,
    });
    return {
      effectiveNormalized: normalized,
      earlyResult: {
        outcome: "ignored",
        reason: filterDecision.reason ?? "deferred_by_inbound_filter",
        scopeKey,
        eventId: normalized.eventId,
        viaWorldRuntime,
        pending: true,
      },
    };
  }

  if (existingBuf) {
    if (existingBuf.timer) clearTimeout(existingBuf.timer);
    port.deferredScopes.delete(scopeKey);
  }
  return {
    effectiveNormalized:
      filterDecision.textOverride !== undefined
        ? { ...normalized, text: filterDecision.textOverride }
        : normalized,
  };
}

export function scheduleDeferredScope(
  port: TurnDispatcherPort,
  scopeKey: string,
  delayMs: number,
  entry: DeferredScopeLatest,
): void {
  const existing = port.deferredScopes.get(scopeKey);
  const msgItem: DeferredScopeMessageItem = {
    eventId: entry.normalized.eventId,
    senderId: entry.normalized.senderId,
    ...(entry.normalized.senderLabel ? { senderName: entry.normalized.senderLabel } : {}),
    text: entry.normalized.text,
    timestampMs: entry.normalized.timestampMs,
  };

  const buffer: DeferredScopeBuffer<DeferredScopeLatest> = existing ?? {
    timer: null,
    messages: [],
    latest: entry,
  };
  if (buffer.timer) {
    clearTimeout(buffer.timer);
    buffer.timer = null;
  }
  if (!buffer.messages.some((m) => m.eventId === msgItem.eventId)) {
    buffer.messages.push(msgItem);
  }
  buffer.latest = entry;
  buffer.timer = setTimeout(() => {
    void flushDeferredScope(port, scopeKey);
  }, delayMs);
  port.deferredScopes.set(scopeKey, buffer);
}

export async function flushDeferredScope(
  port: TurnDispatcherPort,
  scopeKey: string,
): Promise<void> {
  if (!port.isOnline()) return;
  const buffer = port.deferredScopes.get(scopeKey);
  if (!buffer) return;
  buffer.timer = null;

  const latest = buffer.latest;
  const enabledCurrent = port.worldState
    .listBindings()
    .filter((b) => b.enabled && b.scopeKey === scopeKey && b.on !== "off");
  const effectiveBindings = deduplicateBindingsByScopeSession(
    enabledCurrent.length > 0
      ? prioritizeExactPassThroughBindings(port.worldState, enabledCurrent)
      : latest.wakingBindings.filter((b) => port.worldState.findBinding(b.name)?.enabled),
  );
  if (effectiveBindings.length === 0) {
    port.deferredScopes.delete(scopeKey);
    return;
  }

  const activePrimary = effectiveBindings[0]!;
  let effectiveNormalized = latest.normalized;

  if (hasActiveInboundFilters(port)) {
    const decision = await evaluateInboundFiltersWithPort(port, {
      scopeKey,
      primary: activePrimary,
      normalized: latest.normalized,
      deferredMessages: [...buffer.messages],
    });
    if (decision.action === "drop") {
      port.deferredScopes.delete(scopeKey);
      port.recordActivity({
        kind: "skipped",
        status: "info",
        platform: latest.normalized.platform,
        scopeKey,
        chatLabel: activePrimary.chatLabel,
        sessionId: activePrimary.sessionId,
        summary: `「${activePrimary.chatLabel}」暂缓消息已被前置过滤器丢弃，未唤醒 AI`,
        ...(decision.reason ? { detail: decision.reason } : {}),
      });
      return;
    }
    if (decision.action === "defer") {
      buffer.timer = setTimeout(() => {
        void flushDeferredScope(port, scopeKey);
      }, decision.delayMs);
      return;
    }
    if (decision.textOverride !== undefined) {
      effectiveNormalized = { ...latest.normalized, text: decision.textOverride };
    }
  }

  port.deferredScopes.delete(scopeKey);
  await dispatchInboundToBindings(port, {
    scopeKey,
    normalized: effectiveNormalized,
    wakingBindings: effectiveBindings,
    lease: latest.lease,
    viaWorldRuntime: latest.viaWorldRuntime,
    autoCreatedSession: latest.autoCreatedSession,
    req: { ...latest.req, waitForReplyMs: 0 },
  });
}

// ---- Per-Session FIFO Serial Dispatch & Quadrant 4b Inbound Reply ----

export async function dispatchInboundToBindings(
  port: TurnDispatcherPort,
  args: {
    scopeKey: string;
    normalized: NormalizedFrame;
    wakingBindings: WorldBindingRecord[];
    lease: WorldReplyLease | null;
    viaWorldRuntime: boolean;
    autoCreatedSession: boolean;
    req: WorldIngestRequest;
  },
): Promise<WorldIngestResult> {
  const { scopeKey, normalized, lease, viaWorldRuntime, autoCreatedSession, req } = args;
  const wakingBindings = deduplicateBindingsByScopeSession(args.wakingBindings);
  const activePrimary = wakingBindings[0]!;
  const inputRecords = await port.buildExternalInboundRecords(activePrimary, normalized);
  if (!inputRecords || inputRecords.length === 0) {
    port.recordActivity({
      kind: "skipped",
      status: "info",
      platform: normalized.platform,
      scopeKey,
      chatLabel: activePrimary.chatLabel,
      sessionId: activePrimary.sessionId,
      summary: `「${activePrimary.chatLabel}」收到空内容消息，已跳过`,
    });
    return { outcome: "ignored", reason: "empty_payload", scopeKey, eventId: normalized.eventId, viaWorldRuntime };
  }

  port.recordActivity({
    kind: "inbound",
    status: "ok",
    platform: normalized.platform,
    scopeKey,
    chatLabel: activePrimary.chatLabel,
    sessionId: activePrimary.sessionId,
    summary: `收到 ${PLATFORM_LABELS[normalized.platform]}「${activePrimary.chatLabel}」消息，已转交 AI 对话处理`,
    ...(safeActivityPreview(normalized.text) ? { detail: safeActivityPreview(normalized.text) } : {}),
  });

  const replyPromises: Array<Promise<WorldOutboxReceipt[]>> = [];
  const trackedDeliveries: WorldDeliveryRecord[] = [];
  for (const [idx, binding] of wakingBindings.entries()) {
    const dispatchKey = `${binding.scopeKey}::${normalized.eventId}::${binding.sessionId}`;
    if (port.dispatchedEventSessions.has(dispatchKey)) continue;
    port.rememberDispatchedEventSession(dispatchKey);
    const deliveryRec = port.createDeliveryRecord(binding, normalized.eventId, req);
    trackedDeliveries.push(deliveryRec);
    replyPromises.push(
      dispatchToSession(port, binding, normalized, inputRecords, idx === 0 ? lease : null, deliveryRec, req),
    );
  }

  const waitMs =
    typeof req.waitForReplyMs === "number" && Number.isFinite(req.waitForReplyMs)
      ? Math.max(0, Math.min(60_000, Math.floor(req.waitForReplyMs)))
      : 0;

  if (waitMs > 0) {
    const combined = Promise.all(replyPromises).then((lists) => lists.flat());
    const raced = await Promise.race([
      combined.then((receipts) => ({ done: true as const, receipts })),
      new Promise<{ done: false; receipts: WorldOutboxReceipt[] }>((resolve) =>
        setTimeout(() => resolve({ done: false, receipts: [] }), waitMs),
      ),
    ]);
    if (!raced.done) {
      for (const d of trackedDeliveries) {
        if (d.state === "waiting") {
          port.transitionDelivery(
            d,
            "running_deferred",
            "前台等待超时，后台任务继续运行，完成后将自动复核目标并延迟投递。",
          );
        }
      }
    }
    return {
      outcome: "dispatched",
      scopeKey,
      eventId: normalized.eventId,
      sessionId: activePrimary.sessionId,
      autoCreatedSession,
      viaWorldRuntime,
      bindingNames: wakingBindings.map((b) => b.name),
      receipts: raced.receipts,
      ...(trackedDeliveries[0] ? { delivery: { ...trackedDeliveries[0] } } : {}),
      pending: !raced.done,
    };
  }

  for (const d of trackedDeliveries) {
    if (d.state === "waiting") {
      port.transitionDelivery(
        d,
        "running_deferred",
        "已转入后台延迟投递模式，任务完成后将执行账号指纹、目标路径与回复窗口复核。",
      );
    }
  }
  void Promise.all(replyPromises).catch((err: unknown) => {
    port.log(`[world] background task delivery error: ${err instanceof Error ? err.message : String(err)}`);
  });

  return {
    outcome: "dispatched",
    scopeKey,
    eventId: normalized.eventId,
    sessionId: activePrimary.sessionId,
    autoCreatedSession,
    viaWorldRuntime,
    bindingNames: wakingBindings.map((b) => b.name),
    ...(trackedDeliveries[0] ? { delivery: { ...trackedDeliveries[0] } } : {}),
    pending: true,
  };
}

export async function dispatchToSession(
  port: TurnDispatcherPort,
  binding: WorldBindingRecord,
  frame: NormalizedFrame,
  inputRecords: AmspRecord[],
  lease: WorldReplyLease | null,
  deliveryRecord: WorldDeliveryRecord,
  req: WorldIngestRequest,
): Promise<WorldOutboxReceipt[]> {
  const runSessionId = binding.sessionId;
  const prevChain = port.sessionDispatchChains.get(runSessionId);
  let releaseSlot!: () => void;
  const currentSlot = new Promise<void>((resolve) => {
    releaseSlot = resolve;
  });
  port.sessionDispatchChains.set(runSessionId, currentSlot);

  if (prevChain) {
    port.adjustQueuedDispatchCount(1);
    try {
      await prevChain;
    } catch {
      // Swallow prior turn errors so a failed turn NEVER jams subsequent queued turns.
    } finally {
      port.adjustQueuedDispatchCount(-1);
    }
  }

  try {
    return await executeSerializedSessionTurn(
      port,
      binding,
      frame,
      inputRecords,
      lease,
      deliveryRecord,
      req,
    );
  } finally {
    releaseSlot();
    if (port.sessionDispatchChains.get(runSessionId) === currentSlot) {
      port.sessionDispatchChains.delete(runSessionId);
    }
  }
}

async function deliverInboundReply(ctx: {
  port: TurnDispatcherPort;
  binding: WorldBindingRecord;
  frame: NormalizedFrame;
  lease: WorldReplyLease | null;
  deliveryRecord: WorldDeliveryRecord;
  req: WorldIngestRequest;
  runSessionId: string;
  activeTurn: ActiveSessionTurn;
  placeholder: LiveEditPlaceholderController;
  delivered: WorldOutboxReceipt[];
  state: { finalDelivered: boolean };
  body: string;
}): Promise<void> {
  const { port, binding, frame, lease, deliveryRecord, req, runSessionId, activeTurn, placeholder, delivered, state, body } = ctx;
  if (activeTurn.aborted) return;

  if (isNoReplyText(body)) {
    port.recordActivity({
      kind: "skipped",
      status: "info",
      platform: binding.platform,
      scopeKey: binding.scopeKey,
      chatLabel: binding.chatLabel,
      sessionId: runSessionId,
      summary: "助手输出 NO_REPLY，已静默抑制外发",
    });
    await placeholder.finalizeSuppressed("no_reply");
    return;
  }

  if (typeof req.simulateDelayMs === "number" && Number.isFinite(req.simulateDelayMs) && req.simulateDelayMs > 0) {
    await new Promise((r) => setTimeout(r, Math.min(10_000, Math.floor(req.simulateDelayMs!))));
  }
  if (activeTurn.aborted) return;

  const fresh = port.worldState.findBinding(binding.name);
  if (!fresh || !fresh.enabled || fresh.sessionId !== runSessionId) {
    port.transitionDelivery(
      deliveryRecord,
      "blocked_target_changed",
      "挂载会话已切换或规则已停用，旧会话迟到回复已拦截。",
    );
    port.log(`[world] suppressed stale reply for binding=${binding.name} oldSession=${runSessionId}`);
    return;
  }
  if (fresh.back === "off") return;
  if (fresh.emit === "final" && state.finalDelivered) return;

  const replyIdForOrigin =
    fresh.back === "reply" || Boolean(frame.metadata?.reviewCommentId)
      ? (frame.replyToMessageId ?? frame.eventId)
      : undefined;

  // Passive Outbound Hook Filter BEFORE `sendChecked` & transport send
  const outDecision = await port.evaluateOutboundFilters(
    {
      direction: "outbound",
      source: "inbound_reply",
      bindingName: fresh.name,
      scopeKey: fresh.scopeKey,
      platform: fresh.platform,
      sessionId: runSessionId,
      origin: {
        scopeKey: fresh.scopeKey,
        chatId: frame.chatId,
        ...(frame.threadId ? { threadId: frame.threadId } : {}),
        ...(replyIdForOrigin ? { replyToMessageId: replyIdForOrigin } : {}),
        ...(frame.senderId ? { senderId: frame.senderId } : {}),
      },
      text: body,
      markdown: fresh.markdown,
    },
    fresh,
  );
  if (outDecision.action === "drop") {
    port.recordActivity({
      kind: "delivery",
      status: "info",
      platform: fresh.platform,
      scopeKey: fresh.scopeKey,
      chatLabel: fresh.chatLabel,
      sessionId: runSessionId,
      summary: `「${fresh.chatLabel}」被动出站回复已被出站过滤器拦截`,
      ...(outDecision.reason ? { detail: outDecision.reason } : {}),
    });
    await placeholder.finalizeSuppressed("outbound_drop");
    return;
  }

  const effectiveBody = outDecision.textOverride !== undefined ? outDecision.textOverride : body;
  const effectiveMarkdown = outDecision.markdown !== undefined ? outDecision.markdown : fresh.markdown;
  if (!effectiveBody.trim() || isNoReplyText(effectiveBody)) {
    await placeholder.finalizeSuppressed("no_reply");
    return;
  }

  const checked = verifySendChecked({
    fresh,
    deliveryRecord,
    currentFingerprint: port.computeAccountFingerprint(fresh),
    nowMs: port.now(),
    ...(req.simulateTargetDrift ? { simulateTargetDrift: req.simulateTargetDrift } : {}),
    checkReplyTtl: true,
  });
  if (!checked.ok) {
    port.transitionDelivery(deliveryRecord, checked.state, checked.reason, { chatLabel: fresh.chatLabel });
    return;
  }

  const renamedDisplayOnly = fresh.chatLabel !== binding.chatLabel;
  if (fresh.emit === "final") state.finalDelivered = true;
  const pieces = fresh.split ? splitReplyLines(effectiveBody) : [effectiveBody];

  if (pieces.length === 1 && req.simulateUncertainError !== true) {
    const completedInPlace = await placeholder.tryCompleteInPlace({
      singleText: pieces[0]!,
      fresh,
      deliveryRecord,
      ...(replyIdForOrigin ? { replyIdForOrigin } : {}),
      effectiveMarkdown,
      renamedDisplayOnly,
      delivered,
    });
    if (completedInPlace) return;
  }

  for (const piece of pieces) {
    try {
      if (req.simulateUncertainError === true) {
        throw new Error("ETIMEDOUT: uncertain transport outcome");
      }
      const r = await port.deliverOutbound({
        binding: fresh,
        chatId: frame.chatId,
        threadId: frame.threadId,
        ...(replyIdForOrigin ? { replyToMessageId: replyIdForOrigin } : {}),
        ...(frame.metadata ? { metadata: frame.metadata } : {}),
        text: piece,
        markdown: effectiveMarkdown,
        lease,
        throwOnAmbiguousError: true,
      });
      delivered.push(r);
      port.transitionDelivery(
        deliveryRecord,
        "delivered",
        renamedDisplayOnly
          ? `群显示名已变更为「${fresh.chatLabel}」，账号指纹与目标路径复核通过，已成功投递。`
          : "已完成账号指纹、目标路径与回复窗口复核并成功投递。",
        { receiptId: r.id, chatLabel: fresh.chatLabel },
      );
    } catch (err) {
      port.transitionDelivery(
        deliveryRecord,
        "uncertain",
        "外发通道返回不确定结果（网络超时或状态未知），已暂停且绝不自动重发，请人工核实。",
        { chatLabel: fresh.chatLabel },
      );
      port.log(
        `[world] uncertain delivery paused (no auto-retry) for binding=${fresh.name}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return;
    }
  }

  await placeholder.finalizeAfterPieces();
}

function subscribeTurnChannelEvents(args: {
  port: TurnDispatcherPort;
  binding: WorldBindingRecord;
  deliveryRecord: WorldDeliveryRecord;
  runSessionId: string;
  activeTurn: ActiveSessionTurn;
  delivered: WorldOutboxReceipt[];
  isSettled: () => boolean;
  onProgressStep: (toolName: string) => void;
  onEnqueueDelivery: (body: string) => void;
  onIdle: () => void;
}): () => void {
  const { port, binding, deliveryRecord, runSessionId, activeTurn, delivered, isSettled, onProgressStep, onEnqueueDelivery, onIdle } = args;
  let inCompaction = false;
  let sawRunning = false;
  let heldReply: string | null = null;

  return port.channels.get(runSessionId).subscribe((evt: ChannelEvent) => {
    if (isSettled()) return;
    let data: unknown;
    try {
      data = JSON.parse(evt.data);
    } catch {
      return;
    }

    if (evt.event === "server_event") {
      const ev = data as Record<string, unknown>;
      if (ev.usage !== undefined) recordObservedUsage(port.lastObservedUsageBySession, port.now, runSessionId, ev.usage);
      else if (ev.type === "usage") recordObservedUsage(port.lastObservedUsageBySession, port.now, runSessionId, ev);
      if (ev.type === "tool_call" || ev.type === "tool_start" || ev.type === "status") {
        const toolLabel = asNonEmptyString(ev.tool) ?? asNonEmptyString(ev.toolName) ?? asNonEmptyString(ev.name) ?? asNonEmptyString(ev.status);
        if (toolLabel) onProgressStep(toolLabel);
        return;
      }
      if (ev.type === "task_state" && typeof ev.state === "string") {
        if (ev.state === "running") {
          sawRunning = true;
        } else if (ev.state === "idle" && (sawRunning || heldReply !== null || delivered.length > 0)) {
          const finalText = heldReply;
          heldReply = null;
          if (finalText !== null && !activeTurn.aborted) onEnqueueDelivery(finalText);
          onIdle();
        }
      }
      return;
    }

    const msg = data as AmspRecord;
    if (msg.origin !== undefined && msg.origin.length > 0) return;
    const payload = (msg.payload as unknown as Record<string, unknown> | undefined) ?? {};
    if (payload.usage !== undefined) recordObservedUsage(port.lastObservedUsageBySession, port.now, runSessionId, payload.usage);
    else if (payload.type === "usage") recordObservedUsage(port.lastObservedUsageBySession, port.now, runSessionId, payload);

    if (msg.type === "event_msg") {
      if (payload.type === "compaction_begin") inCompaction = true;
      else if (payload.type === "compaction_end") inCompaction = false;
      else if (payload.type === "tool_call" || payload.type === "tool_start" || payload.type === "tool_use" || payload.type === "status") {
        const toolLabel = asNonEmptyString(payload.name) ?? asNonEmptyString(payload.tool) ?? asNonEmptyString(payload.toolName) ?? asNonEmptyString(payload.label);
        if (toolLabel) onProgressStep(toolLabel);
      }
      return;
    }
    if (msg.type !== "model_msg" || inCompaction) return;
    if (payload.type === "tool_call" || payload.type === "tool_use") {
      const toolLabel = asNonEmptyString(payload.name) ?? asNonEmptyString(payload.tool_name) ?? asNonEmptyString(payload.toolName);
      if (toolLabel) onProgressStep(toolLabel);
      return;
    }
    if (payload.type === "text" && payload.role === "assistant" && typeof payload.text === "string") {
      if (activeTurn.aborted) return;
      const body = toFallbackMarkdown(payload.text).trim();
      if (!body) return;
      const fresh = port.worldState.findBinding(binding.name);
      if (!fresh || !fresh.enabled || fresh.sessionId !== runSessionId) {
        port.transitionDelivery(deliveryRecord, "blocked_target_changed", "挂载会话在任务运行期间已切换，已拦截旧会话的迟到回复。");
        return;
      }
      if (fresh.emit === "final") heldReply = body;
      else onEnqueueDelivery(body);
    }
  });
}

export async function executeSerializedSessionTurn(
  port: TurnDispatcherPort,
  binding: WorldBindingRecord,
  frame: NormalizedFrame,
  inputRecords: AmspRecord[],
  lease: WorldReplyLease | null,
  deliveryRecord: WorldDeliveryRecord,
  req: WorldIngestRequest,
): Promise<WorldOutboxReceipt[]> {
  const runSessionId = binding.sessionId;
  const delivered: WorldOutboxReceipt[] = [];
  const turnProgressMode = port.getAccountTurnProgressMode(binding.platform, binding.botId);
  const reactionTargetId = (frame.replyToMessageId ?? frame.eventId)?.trim() || undefined;
  const supportsLiveEdit =
    turnProgressMode === "live_edit" &&
    (binding.platform === "telegram" || binding.platform === "discord") &&
    binding.back !== "off" &&
    Boolean(port.transportSupervisor.getTransport(binding.platform, binding.botId));

  const placeholder = createLiveEditPlaceholderController(
    port,
    binding,
    frame,
    runSessionId,
    supportsLiveEdit,
  );

  let resolveDone!: (receipts: WorldOutboxReceipt[]) => void;
  const donePromise = new Promise<WorldOutboxReceipt[]>((resolve) => {
    resolveDone = resolve;
  });

  let settled = false;
  let inboundTracked = false;
  let sendChain: Promise<void> = Promise.resolve();
  let unsubscribe: (() => void) | null = null;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;
  const deliveryState = { finalDelivered: false };
  const turnStartedAtMs = port.now();

  let activeTurn!: ActiveSessionTurn;

  const releaseInboundTracking = () => {
    if (!inboundTracked) return;
    inboundTracked = false;
    const remaining = (port.activeInboundSessions.get(runSessionId) ?? 1) - 1;
    if (remaining <= 0) port.activeInboundSessions.delete(runSessionId);
    else port.activeInboundSessions.set(runSessionId, remaining);
    if (port.activeTriggerBySession.get(runSessionId)?.eventId === frame.eventId) {
      port.activeTriggerBySession.delete(runSessionId);
    }
    if (port.activeTurnsBySession.get(runSessionId) === activeTurn) {
      port.activeTurnsBySession.delete(runSessionId);
    }
  };

  const cleanup = (finishMode: "completed" | "aborted" | "error" | "timeout" = "completed") => {
    releaseInboundTracking();
    if (safetyTimer) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
    if (unsubscribe) {
      const unsub = unsubscribe;
      unsubscribe = null;
      port.activeWatchers.delete(cleanupWatcher);
      try { unsub(); } catch { /* ignore */ }
    }
    if (!settled) {
      settled = true;
      placeholder.finalizeOnCleanup(activeTurn.aborted, finishMode);
      if (turnProgressMode === "reaction" && reactionTargetId && !activeTurn.aborted && finishMode === "completed") {
        fireTurnProgressReaction(port, binding, frame, reactionTargetId, "✅");
      }
      resolveDone(delivered);
    }
  };

  const cleanupWatcher = () => cleanup("aborted");

  activeTurn = {
    scopeKey: binding.scopeKey,
    sessionId: runSessionId,
    ...(frame.senderId ? { senderId: frame.senderId } : {}),
    ...(frame.senderLabel ? { senderLabel: frame.senderLabel } : {}),
    eventId: frame.eventId,
    aborted: false,
    forceFinish: () => { activeTurn.aborted = true; cleanup("aborted"); },
    startedAtMs: turnStartedAtMs,
    stepCount: 0,
  };

  const enqueueDelivery = (body: string) => {
    sendChain = sendChain.then(() =>
      deliverInboundReply({ port, binding, frame, lease, deliveryRecord, req, runSessionId, activeTurn, placeholder, delivered, state: deliveryState, body }),
    );
  };

  unsubscribe = subscribeTurnChannelEvents({
    port,
    binding,
    deliveryRecord,
    runSessionId,
    activeTurn,
    delivered,
    isSettled: () => settled,
    onProgressStep: (toolName) => {
      activeTurn.stepCount += 1;
      activeTurn.lastTool = toolName;
      if (!activeTurn.aborted) {
        placeholder.updateProgressStep(activeTurn.stepCount, toolName, activeTurn.startedAtMs);
      }
    },
    onEnqueueDelivery: enqueueDelivery,
    onIdle: () => {
      void sendChain.finally(() => cleanup(activeTurn.aborted ? "aborted" : "completed"));
    },
  });

  port.activeWatchers.add(cleanupWatcher);
  safetyTimer = setTimeout(() => cleanup("timeout"), WATCHER_SAFETY_TTL_MS);

  port.activeInboundSessions.set(runSessionId, (port.activeInboundSessions.get(runSessionId) ?? 0) + 1);
  const triggerTier: WorldSenderTrustTier = port.isTrustedController(binding.platform, binding.botId, frame.senderId)
    ? "trusted_controller"
    : "untrusted_member";
  port.activeTriggerBySession.set(runSessionId, {
    tier: triggerTier,
    platform: binding.platform,
    botId: binding.botId,
    scopeKey: binding.scopeKey,
    chatKind: binding.chatKind,
    chatLabel: binding.chatLabel,
    senderId: frame.senderId,
    ...(frame.senderLabel ? { senderLabel: frame.senderLabel } : {}),
    eventId: frame.eventId,
    startedAtMs: turnStartedAtMs,
  });
  port.activeTurnsBySession.set(runSessionId, activeTurn);
  inboundTracked = true;

  try {
    if (turnProgressMode === "reaction" && reactionTargetId) {
      fireTurnProgressReaction(port, binding, frame, reactionTargetId, "👀");
    } else if (supportsLiveEdit) {
      await placeholder.sendInitial();
    }
    void port.transportSupervisor.sendTyping(binding.platform, binding.botId, {
      scopeKey: binding.scopeKey,
      chatId: frame.chatId,
      chatKind: binding.chatKind,
      ...(frame.threadId ? { threadId: frame.threadId } : {}),
    });
    await port.runner.startTask(runSessionId, inputRecords, { queueIfBusy: true });
  } catch (err) {
    cleanup("error");
    throw err;
  }

  return donePromise;
}

// ---- Turn Abort & Active Session Telemetry ----

function isPassThroughBinding(
  acc: WorldAccountRecord | undefined,
  binding: Pick<WorldBindingRecord, "enabled" | "sessionId"> | undefined,
): boolean {
  if (!acc || !binding?.enabled) return false;
  const granularity = acc.sessionGranularity ?? normalizeWorldSessionGranularity(acc.config.sessionGranularity);
  const accSessionId = acc.accountSessionId ?? asNonEmptyString(acc.config.accountSessionId);
  return granularity === "per_account" && Boolean(accSessionId) && binding.sessionId !== accSessionId;
}

export async function abortScopeTurnWithHost(
  port: Pick<TurnDispatcherPort, "worldState" | "runner" | "activeTurnsBySession" | "log" | "recordActivity">,
  scopeKey: string,
  opts?: { sessionId?: string; actor?: string; reason?: string },
): Promise<WorldStopTurnResult> {
  const trimmedScope = scopeKey.trim();
  const allBindings = port.worldState.listBindings();
  const enabledForScope = prioritizeExactPassThroughBindings(
    port.worldState,
    allBindings.filter((b) => b.enabled && b.scopeKey === trimmedScope),
  );

  let targetSessionId = opts?.sessionId?.trim() || enabledForScope[0]?.sessionId;
  if (!targetSessionId && trimmedScope) {
    for (const turn of port.activeTurnsBySession.values()) {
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
      const acc = port.worldState
        .listAccounts()
        .find((a) => a.enabled && a.platform === parsed.platform && a.botId === parsed.botId);
      targetSessionId = acc?.accountSessionId ?? asNonEmptyString(acc?.config?.accountSessionId);
    }
  }
  if (!targetSessionId && trimmedScope) {
    targetSessionId = allBindings.find((b) => b.scopeKey === trimmedScope)?.sessionId;
  }

  if (!targetSessionId) {
    return { ok: true, scopeKey: trimmedScope, aborted: false, summary: "当前空间尚未绑定活跃会话，暂无可中止的任务。" };
  }

  const activeTurn = port.activeTurnsBySession.get(targetSessionId);
  let runnerAborted = false;
  try {
    runnerAborted = Boolean(port.runner.abortTask?.(targetSessionId));
  } catch (err) {
    port.log(`[world] runner.abortTask failed for session=${targetSessionId}: ${err instanceof Error ? err.message : String(err)}`);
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

  port.recordActivity({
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

  return { ok: true, scopeKey: effectiveScope, sessionId: targetSessionId, aborted, summary };
}

export function listActiveSessionsSummaryWithHost(
  port: Pick<
    TurnDispatcherPort,
    "worldState" | "activeTurnsBySession" | "listWorkerRuns" | "maxConcurrentWorkers" | "getQueuedDispatchCount" | "now"
  >,
  filter?: { accountName?: string; platform?: WorldPlatform; botId?: string },
): WorldActiveSessionsSummary {
  const accountByBot = new Map<string, WorldAccountRecord>();
  for (const acc of port.worldState.listAccounts()) {
    const k = `${acc.platform}:${acc.botId}`;
    if (!accountByBot.has(k) || acc.enabled) accountByBot.set(k, acc);
  }

  let filterPlatform = filter?.platform;
  let filterBotId = filter?.botId?.trim() || undefined;
  if (filter?.accountName?.trim()) {
    const acc = port.worldState.findAccount(filter.accountName.trim());
    if (!acc) {
      return {
        sessions: [],
        activeWorkerCount: port.listWorkerRuns({ status: "running" }).length,
        maxConcurrentWorkers: port.maxConcurrentWorkers,
        queuedDispatchCount: port.getQueuedDispatchCount(),
      };
    }
    filterPlatform = acc.platform;
    filterBotId = acc.botId;
  }

  const workers = port.listWorkerRuns();
  const workerBySession = new Map<string, WorldWorkerRunRecord>();
  const workerByScope = new Map<string, WorldWorkerRunRecord>();
  for (const w of workers) {
    if (!workerBySession.has(w.sessionId)) workerBySession.set(w.sessionId, w);
    if (!workerByScope.has(w.scopeKey) || w.status === "running") workerByScope.set(w.scopeKey, w);
  }

  const nowMs = port.now();
  const sessions: WorldActiveSessionSummaryItem[] = port.worldState
    .listBindings()
    .filter((b) => b.enabled && (!filterPlatform || b.platform === filterPlatform) && (!filterBotId || b.botId === filterBotId))
    .map((b) => {
      const turn = port.activeTurnsBySession.get(b.sessionId);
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
        isPassThrough: isPassThroughBinding(accountByBot.get(`${b.platform}:${b.botId}`), b),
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

  return {
    sessions,
    activeWorkerCount: workers.filter((w) => w.status === "running").length,
    maxConcurrentWorkers: port.maxConcurrentWorkers,
    queuedDispatchCount: port.getQueuedDispatchCount(),
  };
}

export function formatScopeStatusMessage(
  port: Pick<
    TurnDispatcherPort,
    "worldState" | "activeTurnsBySession" | "lastObservedUsageBySession" | "listWorkerRuns" | "maxConcurrentWorkers" | "getQueuedDispatchCount" | "now"
  >,
  scopeKey: string,
  primary: WorldBindingRecord | undefined,
  fallbackChatLabel: string,
  fallbackTopicLabel?: string,
): string {
  const allBindings = port.worldState.listBindings();
  const firstSeg = scopeKey.split("/")[0];
  const platform: WorldPlatform = primary?.platform ?? (isWorldPlatform(firstSeg) ? firstSeg : "qq");
  const botId = primary?.botId ?? (scopeKey.split("/")[1] || "default");
  const acc = port.worldState.listAccounts().find((a) => a.platform === platform && a.botId === botId);
  const isPassThrough = isPassThroughBinding(acc, primary);
  const isolation = computeScopeIsolation(scopeKey, allBindings, []);
  const activeTurn = primary ? port.activeTurnsBySession.get(primary.sessionId) : undefined;
  const turnRunning = Boolean(activeTurn && !activeTurn.aborted);
  const elapsedMs = turnRunning && activeTurn ? Math.max(0, port.now() - activeTurn.startedAtMs) : 0;
  const activeWorkers = port.listWorkerRuns().filter((w) => w.status === "running").length;
  const observedUsage = primary ? port.lastObservedUsageBySession.get(primary.sessionId) : undefined;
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
    `• 排队消息数：${port.getQueuedDispatchCount()}`,
    `• 活跃 Worker：${activeWorkers} / ${port.maxConcurrentWorkers}`,
  ];
  if (observedUsage) {
    const parts = [
      observedUsage.inputTokens !== undefined ? `输入 ${observedUsage.inputTokens}` : "",
      observedUsage.outputTokens !== undefined ? `输出 ${observedUsage.outputTokens}` : "",
      observedUsage.totalTokens !== undefined ? `总计 ${observedUsage.totalTokens}` : "",
    ].filter(Boolean);
    if (parts.length > 0) lines.push(`• 原生用量（实测）：${parts.join(" / ")} tokens`);
  }
  return lines.join("\n");
}

export function formatActiveSessionsMessage(summary: WorldActiveSessionsSummary): string {
  const header = `📋 活跃绑定会话列表（共 ${summary.sessions.length} 项 · 活跃 Worker ${summary.activeWorkerCount} / ${summary.maxConcurrentWorkers} · 排队消息 ${summary.queuedDispatchCount}）`;
  if (summary.sessions.length === 0) return `${header}\n当前该机器人暂无已启用的绑定会话。`;
  const lines = summary.sessions.slice(0, 20).map((s, idx) => {
    const tags = [
      ...(s.isPassThrough ? ["Pass-Through直通"] : []),
      s.activeTurn ? `运行中 ${((s.activeTurnElapsedMs ?? 0) / 1000).toFixed(1)}s` : "空闲",
      ...(s.workerStatus ? [`Worker:${s.workerStatus}${s.workerBranch ? `@${s.workerBranch}` : ""}`] : []),
    ];
    return `${idx + 1}. ${s.chatLabel}${s.topicLabel ? ` / ${s.topicLabel}` : ""} → 会话 ${s.sessionId} [${tags.join(" · ")}]\n   scope: ${s.scopeKey}${s.prUrl ? `\n   PR: ${s.prUrl}` : ""}`;
  });
  return [header, ...lines].join("\n");
}
