/**
 * World Active Pull, Active Push, Scope Actions & Binding Management — Quadrant 1 & 2 service.
 *
 * Responsibilities:
 * - Narrow `ProactiveOpsPort` containing ONLY fields/callbacks required for Active Pull/Push & bindings
 * - Active Pull (`getScopeHistoryWithHost`): remote history (Feishu/Discord/GitHub) -> local DB fallback
 * - Active Push (`sendProactiveMessageWithHost`): independent of binding absence & bypasses passive outbound filters
 * - `callScopeActionWithHost`: capability-matrix guarded platform actions (`github.pr.merge` always requires approval)
 * - `manageScopeBindingWithHost` & `splitScopeToIndependentSessionWithHost`: binding lifecycle & cross-group guard
 *
 * ZERO imports from `../world-live-controller.js` or `./im-commands.js`.
 */
import { randomUUID } from "node:crypto";
import { toFallbackMarkdown } from "@prismshadow/a2ui";
import { splitReplyLines } from "../bridge.js";
import type { MessagingHistory, WorldState } from "../messaging.js";
import type {
  BindingCompatibilityInput,
  BuildScopeCapabilityMatrixInput,
} from "../world-capabilities.js";
import type { WorldTransportSupervisor } from "../world-transports/index.js";
import {
  normalizeWorldControllers,
  normalizeWorldMemberToolPolicy,
  normalizeWorldSessionGranularity,
  normalizeWorldTurnProgressMode,
  type WorldAccountRecord,
  type WorldActivityEntry,
  type WorldApprovalRecord,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldCompatibilityResult,
  type WorldDeliveryRecord,
  type WorldDeliveryState,
  type WorldMemberToolPolicy,
  type WorldOutboxReceipt,
  type WorldPlatform,
  type WorldPlatformManifest,
  type WorldRecentSpeakerRecord,
  type WorldScopeCapabilityItem,
  type WorldScopeMessagesResponse,
  type WorldSessionGranularity,
  type WorldSessionTriggerOrigin,
  type WorldTrustedControllerRecord,
  type WorldTurnProgressMode,
} from "../world-vocabulary.js";
import {
  asNonEmptyString,
  DEFAULT_WHITELIST_HINT,
  isWorldPlatform,
  parseScopeKey,
  PLATFORM_LABELS,
  sanitizeSlug,
  validateOutboundAttachments,
  WorldControllerError,
  type ActivityRecordInput,
  type DeliverOutboundArgs,
  type ScopePlatformPermissionState,
  type WorldManageBindingArgs,
  type WorldManageBindingResult,
  type WorldProactiveSendArgs,
  type WorldProactiveSendResult,
  type WorldScopeActionArgs,
  type WorldScopeActionResult,
  type WorldSplitIndependentResult,
} from "./runtime-bridge.js";

// ---- Narrow Port ----

export interface ProactiveOpsPort {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  transportSupervisor: WorldTransportSupervisor;
  scopePlatformPermissions: Map<string, ScopePlatformPermissionState>;
  now: () => number;
  log: (line: string) => void;
  sync: () => void;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
  getActiveTriggerOrigin: (sessionId?: string) => WorldSessionTriggerOrigin;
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
  deliverOutbound: (args: DeliverOutboundArgs) => Promise<WorldOutboxReceipt>;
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
}

// ---- Quadrant 1: Active Pull (`getScopeHistory`) ----

export async function getScopeHistoryWithHost(
  port: Pick<ProactiveOpsPort, "worldState" | "messagingHistory" | "transportSupervisor">,
  scopeKey: string,
  opts: { limit?: number; sinceMs?: number; sinceSeq?: number; beforeSeq?: number } = {},
): Promise<WorldScopeMessagesResponse> {
  const trimmedKey = scopeKey.trim();
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 30)));
  const allBindings = port.worldState.listBindings();
  const binding =
    allBindings.find((b) => b.enabled && b.scopeKey === trimmedKey) ??
    allBindings.find((b) => b.scopeKey === trimmedKey);
  const discovered = port.worldState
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
    port.transportSupervisor.getTransport(platform, botId)
  ) {
    const remote = await port.transportSupervisor.fetchRemoteHistory(platform, botId, {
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

  const queried = port.messagingHistory.query(trimmedKey, {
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

// ---- Quadrant 2: Active Push (`sendProactiveMessage`) ----

function verifyProactiveTargetDrift(
  port: ProactiveOpsPort,
  fresh: WorldBindingRecord,
  deliveryRecord: WorldDeliveryRecord,
  simulateTargetDrift?: "account" | "scope",
): WorldProactiveSendResult | null {
  const matchingAccount = port.worldState
    .listAccounts()
    .find((a) => a.platform === fresh.platform && a.botId === fresh.botId);
  const currentFingerprint = port.computeAccountFingerprint(fresh);
  if (
    simulateTargetDrift === "account" ||
    (matchingAccount && !matchingAccount.enabled) ||
    currentFingerprint !== deliveryRecord.accountFingerprint
  ) {
    const reason = "目标机器人账号指纹已变更或账号已停用，已拦截主动发送以防止错发到其他账号。";
    port.transitionDelivery(deliveryRecord, "blocked_target_changed", reason);
    return {
      ok: false,
      code: "blocked_target_changed",
      reason,
      delivery: { ...deliveryRecord },
    };
  }
  if (simulateTargetDrift === "scope" || fresh.scopeKey !== deliveryRecord.scopeKey) {
    const reason = "目标群聊或话题路径已漂移（scopeKey 不一致），已拦截本次主动发送。";
    port.transitionDelivery(deliveryRecord, "blocked_target_changed", reason);
    return {
      ok: false,
      code: "blocked_target_changed",
      reason,
      delivery: { ...deliveryRecord },
    };
  }
  return null;
}

/**
 * Quadrant 2 — Active Push (`sendProactiveMessage`):
 * - Independent of binding absence when an enabled account or active transport exists;
 * - NEVER blocked by `binding.back === "reply"` when proactive tool is allowed;
 * - NEVER passes through passive `outbound` filters (explicit commands bypass passive outbound hooks!).
 */
export async function sendProactiveMessageWithHost(
  port: ProactiveOpsPort,
  args: WorldProactiveSendArgs,
): Promise<WorldProactiveSendResult> {
  const scopeKey = args.scopeKey.trim();
  const replyToMessageId = args.replyToMessageId?.trim() || undefined;
  const isExplicitReply = Boolean(replyToMessageId);
  const enabledForScope = port.worldState
    .listBindings()
    .filter((b) => b.enabled && b.scopeKey === scopeKey);

  const binding =
    (args.sessionId
      ? (enabledForScope.find((b) => b.sessionId === args.sessionId && b.back === "send") ??
        enabledForScope.find((b) => b.sessionId === args.sessionId))
      : undefined) ??
    enabledForScope.find((b) => b.back === "send") ??
    enabledForScope[0];

  const triggerOrigin = port.getActiveTriggerOrigin(args.sessionId);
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
        const matchingAccount = port.worldState
          .listAccounts()
          .find(
            (a) =>
              a.enabled &&
              a.platform === parsedUnbound.platform &&
              a.botId === parsedUnbound.botId,
          );
        const activeTransport = port.transportSupervisor.getTransport(
          parsedUnbound.platform,
          parsedUnbound.botId,
        );
        if (matchingAccount || activeTransport) {
          const discovered = port.worldState
            .listDiscoveredScopes()
            .find((d) => d.scopeKey === scopeKey);
          const nowIso = new Date(port.now()).toISOString();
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
            retainHistory: port.messagingHistory.getPolicy(scopeKey).retain,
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

  const platformPerms = port.scopePlatformPermissions.get(effectiveTarget.scopeKey);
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
    return { ok: false, code: validatedAtts.code, reason: validatedAtts.reason };
  }
  const outboundAttachments = validatedAtts.attachments;

  const body = toFallbackMarkdown(args.text ?? "").trim();
  if (!body && outboundAttachments.length === 0) {
    return { ok: false, code: "empty_text", reason: "发送内容不能为空。" };
  }

  const expectedFingerprint = port.computeAccountFingerprint(effectiveTarget);
  const deliveryRecord = port.createProactiveDeliveryRecord(
    effectiveTarget,
    `proactive_${randomUUID().slice(0, 10)}`,
    expectedFingerprint,
    effectiveTarget.scopeKey,
  );

  let fresh: WorldBindingRecord;
  if (isUnboundDirect) {
    fresh = effectiveTarget;
  } else {
    const found = port.worldState.findBinding(effectiveTarget.name);
    const freshPlatformPerms = found ? port.scopePlatformPermissions.get(found.scopeKey) : undefined;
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
      port.transitionDelivery(deliveryRecord, "blocked_target_changed", reason);
      return {
        ok: false,
        code: "blocked_target_changed",
        reason,
        delivery: { ...deliveryRecord },
      };
    }
    fresh = found;
  }

  const driftBlocked = verifyProactiveTargetDrift(
    port,
    fresh,
    deliveryRecord,
    args.simulateTargetDrift,
  );
  if (driftBlocked) return driftBlocked;

  const parsed = parseScopeKey(fresh.scopeKey, fresh.platform, fresh.botId, fresh.chatKind);
  const markdown = args.markdown ?? fresh.markdown;
  const rawPieces = body ? (fresh.split ? splitReplyLines(body) : [body]) : [""];
  const pieces = rawPieces.length > 0 ? rawPieces : [""];
  let lastReceipt: WorldOutboxReceipt | undefined;

  for (let idx = 0; idx < pieces.length; idx += 1) {
    const piece = pieces[idx]!;
    const pieceAttachments =
      idx === 0 && outboundAttachments.length > 0 ? outboundAttachments : undefined;
    try {
      if (args.simulateUncertainError === true) {
        throw new Error("ETIMEDOUT: uncertain transport outcome");
      }
      lastReceipt = await port.deliverOutbound({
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
      port.transitionDelivery(deliveryRecord, "uncertain", reason, {
        chatLabel: fresh.chatLabel,
      });
      port.log(
        `[world] uncertain proactive send paused (no auto-retry) for binding=${fresh.name}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return { ok: false, code: "uncertain", reason, delivery: { ...deliveryRecord } };
    }
  }

  const okReason = isUnboundDirect
    ? "消息已通过账号核验并直接投递（独立发送，未创建对话绑定）。"
    : "消息已通过发送前复核并成功投递。";
  port.transitionDelivery(deliveryRecord, "delivered", okReason, {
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

// ---- Binding Split & CRUD Management ----

export async function splitScopeToIndependentSessionWithHost(
  port: Pick<
    ProactiveOpsPort,
    "worldState" | "hasCreateSession" | "createRotatedSession" | "sync" | "recordActivity"
  >,
  scopeKey: string,
): Promise<WorldSplitIndependentResult> {
  const scopeBindings = port.worldState.listBindings().filter((b) => b.scopeKey === scopeKey);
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

  const newSessionId = port.hasCreateSession()
    ? (await port.createRotatedSession(anchor, title, previousSessionId)).sessionId
    : `sess_indep_${randomUUID().slice(0, 10)}`;

  let updatedPrimary: WorldBindingRecord = { ...anchor, sessionId: newSessionId };
  for (const b of scopeBindings) {
    const patched = port.worldState.patchBinding(b.name, { sessionId: newSessionId });
    if (patched && b.name === anchor.name) {
      updatedPrimary = patched;
    }
  }
  port.sync();

  const summary = `已为「${anchor.chatLabel}」创建全新独立对话，后续发言将与其它群完全隔离（原对话记录已完整保留）。`;
  port.recordActivity({
    kind: "isolation",
    status: "ok",
    platform: anchor.platform,
    scopeKey: anchor.scopeKey,
    chatLabel: anchor.chatLabel,
    sessionId: newSessionId,
    summary: `「${anchor.chatLabel}」已拆分为专属独立对话（不串群）`,
    detail: `新会话 ${newSessionId}（原会话 ${previousSessionId} 已保留）`,
  });

  return { binding: updatedPrimary, newSessionId, previousSessionId, summary };
}

export function manageScopeBindingWithHost(
  port: ProactiveOpsPort,
  args: WorldManageBindingArgs,
): WorldManageBindingResult {
  const op = args.operation;
  const allBindings = port.worldState.listBindings();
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
      ({ approval } = port.requestCrossGroupShare(otherBound.scopeKey, {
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
      approval = port.worldState.createApproval({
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
      port.recordActivity({
        kind: "approval",
        status: "warning",
        platform: otherBound.platform,
        scopeKey: otherBound.scopeKey,
        chatLabel: otherBound.chatLabel,
        sessionId: otherBound.sessionId,
        summary: `已自动拦截跨群绑定并发起本机审批：「${otherBound.chatLabel}」↔「${targetLabel}」`,
        detail: approval.summary,
      });
      void port.maybeAutoDispatchApprovalCard(approval);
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
      const updated = port.worldState.patchBinding(existing.name, { enabled: true });
      port.sync();
      const summary = `已恢复「${existing.chatLabel}」的挂载规则（${existing.name}）。`;
      port.recordActivity({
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
      const updated = port.worldState.patchBinding(existing.name, { enabled: false });
      port.sync();
      const summary = `已暂停「${existing.chatLabel}」的挂载规则（${existing.name}）。`;
      port.recordActivity({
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

    const deleted = port.worldState.deleteBinding(existing.name);
    const remaining = port.worldState
      .listBindings()
      .filter((b) => b.scopeKey === existing.scopeKey);
    if (remaining.length === 0 && existing.retainHistory) {
      port.messagingHistory.setPolicy(existing.scopeKey, { retain: false });
    }
    port.sync();
    const summary = `已移除「${existing.chatLabel}」的挂载规则（${existing.name}）。`;
    port.recordActivity({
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
    const compat = port.checkCompatibility({
      platform: existing.platform,
      scopeKey: existing.scopeKey,
      chatKind: existing.chatKind,
      topicLabel: args.topicLabel ?? existing.topicLabel,
      on: nextOn,
      observe: nextObserve,
      back: nextBack,
    });
    if (compat.status === "incompatible") {
      return { ok: false, operation: op, code: compat.code, reason: compat.reason };
    }

    const updated = port.worldState.patchBinding(existing.name, {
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
      port.messagingHistory.setPolicy(existing.scopeKey, { retain: args.retainHistory });
    }
    port.sync();
    const summary = `已更新「${updated?.chatLabel ?? existing.chatLabel}」的挂载规则（on=${updated?.on ?? nextOn}, back=${updated?.back ?? nextBack}, retainHistory=${String(updated?.retainHistory ?? existing.retainHistory)}）。`;
    port.recordActivity({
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

  const discovered = port.worldState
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

  const compat = port.checkCompatibility({
    platform: parsed.platform,
    scopeKey: explicitScope,
    chatKind,
    ...(topicLabel ? { topicLabel } : {}),
    on: onMode,
    observe,
    back: backMode,
  });
  if (compat.status === "incompatible") {
    return { ok: false, operation: "upsert", code: compat.code, reason: compat.reason };
  }

  const name = explicitName
    ? sanitizeSlug(explicitName)
    : sanitizeSlug(`${parsed.platform}-${parsed.chatId.slice(-8)}-${targetSessionId.slice(-6)}`);

  const created = port.worldState.upsertBinding({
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
  port.worldState.deleteDiscoveredScope(explicitScope);
  port.messagingHistory.setPolicy(explicitScope, { retain: retainHistory });
  port.sync();

  const summary = `已为「${created.chatLabel}」创建独立挂载规则（${created.name}）。`;
  port.recordActivity({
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

// ---- Quadrant 2: Platform Scope Actions (`callScopeAction`) ----

const EXTRA_GITHUB_ACTIONS = [
  "github.pr.files",
  "github.pr.checks",
  "github.pr.review",
  "github.pr.reviewers.request",
  "github.issue.create",
  "github.issue.state",
  "github.label.remove",
  "github.assignees.set",
  "github.discussion.answer",
] as const;

export async function callScopeActionWithHost(
  port: ProactiveOpsPort,
  args: WorldScopeActionArgs,
): Promise<WorldScopeActionResult> {
  const scopeKey = args.scopeKey.trim();
  const action = args.action.trim();
  const allBindings = port.worldState.listBindings();
  const scopeBindings = allBindings.filter((b) => b.scopeKey === scopeKey);
  const primaryBinding = scopeBindings.find((b) => b.enabled) ?? scopeBindings[0];
  const discovered = port.worldState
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

  const historyPolicy = port.messagingHistory.getPolicy(scopeKey);
  const localHistoryCount = port.messagingHistory.countScope(scopeKey);
  const matrix = port.buildScopeCapabilityMatrix({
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

  const manifest = port.getManifest(platform);
  const isBound = Boolean(primaryBinding && primaryBinding.enabled);
  const activeTransport = port.transportSupervisor.getTransport(platform, botId);
  const declared = new Set<string>([
    ...manifest.requiredActions,
    ...manifest.optionalActions,
    ...manifest.platformSpecificActions,
    ...(platform === "discord" ? ["discord.commands.sync"] : []),
    ...(platform === "github" ? EXTRA_GITHUB_ACTIONS : []),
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
    const res = await port.transportSupervisor.callAction(platform, botId, {
      scopeKey,
      chatId: parsed.chatId,
      chatKind,
      ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
      action,
      ...(args.args ? { args: args.args } : {}),
      ...(args.eventId ? { eventId: args.eventId } : {}),
    });
    if (res.ok && res.result && platform === "qq" && action === "qq.group.state") {
      port.recordQQBotStatePermissions(scopeKey, res.result);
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
        port.worldState.upsertDiscoveredScope({
          scopeKey: createdScopeKey,
          platform,
          botId,
          chatKind: "group",
          chatLabel,
          ...(createdTopicLabel ? { topicLabel: createdTopicLabel } : {}),
          whitelistHint: DEFAULT_WHITELIST_HINT,
          seenAt: new Date(port.now()).toISOString(),
        });
      }
    }
    port.recordActivity({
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

  const result: Record<string, unknown> =
    action === "qq.group.state"
      ? {
          simulated: true,
          action,
          scopeKey,
          chatId: parsed.chatId,
          receiveMode: primaryBinding?.on ?? "off",
          proactiveSend: primaryBinding?.back === "send",
          observe: primaryBinding?.observe ?? false,
          enabled: Boolean(primaryBinding?.enabled),
        }
      : {
          simulated: true,
          action,
          scopeKey,
          ...(args.eventId ? { eventId: args.eventId } : {}),
          args: args.args ?? {},
        };

  port.recordActivity({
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

// ---- Account Trust, Controllers & Security Settings ----

export interface AccountSettingsPort {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  now: () => number;
  recordActivity: (input: ActivityRecordInput) => WorldActivityEntry;
}

function findAccountOrThrow(worldState: WorldState, accountName: string): WorldAccountRecord {
  const account = worldState.findAccount(accountName);
  if (!account) {
    throw new WorldControllerError(404, "world_account_not_found", `未找到机器人账号「${accountName}」。`);
  }
  return account;
}

function patchAccountConfig(
  worldState: WorldState,
  account: WorldAccountRecord,
  configPatch: Record<string, unknown>,
): WorldAccountRecord {
  return worldState.upsertAccount({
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
    config: { ...account.config, ...configPatch },
  });
}

export function listBotControllersFromState(
  worldState: WorldState,
  platform: WorldPlatform,
  botId: string,
): WorldTrustedControllerRecord[] {
  const seen = new Set<string>();
  const out: WorldTrustedControllerRecord[] = [];
  for (const acc of worldState.listAccounts().filter((a) => a.platform === platform && a.botId === botId)) {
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
  return Boolean(id) && listBotControllersFromState(worldState, platform, botId).some((c) => c.senderId === id);
}

export function getMemberToolPolicyFromState(
  worldState: WorldState,
  platform?: WorldPlatform,
  botId?: string,
): WorldMemberToolPolicy {
  if (!platform || !botId) return "chat_only";
  const acc = worldState.listAccounts().find((a) => a.platform === platform && a.botId === botId);
  return normalizeWorldMemberToolPolicy(acc?.config?.memberToolPolicy);
}

export function setAccountMemberToolPolicyWithHost(
  port: Pick<AccountSettingsPort, "worldState" | "recordActivity">,
  accountName: string,
  policy: WorldMemberToolPolicy,
): { account: WorldAccountRecord; memberToolPolicy: WorldMemberToolPolicy } {
  const account = findAccountOrThrow(port.worldState, accountName);
  const normalized = normalizeWorldMemberToolPolicy(policy);
  const updated = patchAccountConfig(port.worldState, account, { memberToolPolicy: normalized });
  const labelMap: Record<WorldMemberToolPolicy, string> = {
    chat_only: "纯聊天最安全（禁止本机文件与终端）",
    workspace_readonly: "仅允许只读查资料（禁止写入与终端）",
    inherit: "跟随电脑端权限",
  };
  port.recordActivity({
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
  const matching = worldState.listAccounts().filter((a) => a.platform === platform && a.botId === botId);
  const acc = matching.find((a) => a.enabled) ?? matching[0];
  return normalizeWorldTurnProgressMode(acc?.turnProgressMode ?? acc?.config?.turnProgressMode);
}

export function setAccountTurnProgressModeWithHost(
  port: Pick<AccountSettingsPort, "worldState" | "recordActivity">,
  accountName: string,
  mode: WorldTurnProgressMode,
): { account: WorldAccountRecord; turnProgressMode: WorldTurnProgressMode } {
  const account = findAccountOrThrow(port.worldState, accountName);
  const normalized = normalizeWorldTurnProgressMode(mode);
  const updated = patchAccountConfig(port.worldState, account, { turnProgressMode: normalized });
  const labelMap: Record<WorldTurnProgressMode, string> = {
    off: "关闭进度提示",
    reaction: "表情进度提示（👀 → ✅）",
    live_edit: "实时进度消息 + 停止按钮（Telegram/Discord）",
  };
  port.recordActivity({
    kind: "action",
    status: "ok",
    platform: account.platform,
    chatLabel: account.botLabel,
    summary: `已更新机器人进度反馈模式：「${labelMap[normalized]}」（${account.botLabel}）`,
  });
  return { account: updated, turnProgressMode: normalized };
}

export function setAccountSecuritySettingsWithHost(
  port: Pick<AccountSettingsPort, "worldState" | "recordActivity">,
  accountName: string,
  patch: { memberToolPolicy?: WorldMemberToolPolicy; turnProgressMode?: WorldTurnProgressMode },
): { account: WorldAccountRecord; memberToolPolicy: WorldMemberToolPolicy; turnProgressMode: WorldTurnProgressMode } {
  const account = findAccountOrThrow(port.worldState, accountName);
  const nextPolicy =
    patch.memberToolPolicy !== undefined
      ? normalizeWorldMemberToolPolicy(patch.memberToolPolicy)
      : normalizeWorldMemberToolPolicy(account.config.memberToolPolicy);
  const nextProgress =
    patch.turnProgressMode !== undefined
      ? normalizeWorldTurnProgressMode(patch.turnProgressMode)
      : normalizeWorldTurnProgressMode(account.turnProgressMode ?? account.config.turnProgressMode);
  const updated = patchAccountConfig(port.worldState, account, {
    memberToolPolicy: nextPolicy,
    turnProgressMode: nextProgress,
  });
  port.recordActivity({
    kind: "approval",
    status: nextPolicy === "inherit" ? "warning" : "ok",
    platform: account.platform,
    chatLabel: account.botLabel,
    summary: `已更新账号安全与反馈设置（权限=${nextPolicy}，进度反馈=${nextProgress}，${account.botLabel}）`,
  });
  return { account: updated, memberToolPolicy: nextPolicy, turnProgressMode: nextProgress };
}

export function setAccountSessionGranularityWithHost(
  port: Pick<AccountSettingsPort, "worldState" | "recordActivity">,
  accountName: string,
  granularity: WorldSessionGranularity,
): { account: WorldAccountRecord; sessionGranularity: WorldSessionGranularity; accountSessionId?: string } {
  const account = findAccountOrThrow(port.worldState, accountName);
  const normalized = normalizeWorldSessionGranularity(granularity);
  const updated = patchAccountConfig(port.worldState, account, { sessionGranularity: normalized });
  const labelMap: Record<WorldSessionGranularity, string> = {
    per_channel: "按群/频道独立建会话（默认隔离）",
    per_account: "整号共享单一对话（回复严格回原渠道）",
  };
  port.recordActivity({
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
  port: Pick<AccountSettingsPort, "worldState" | "messagingHistory">,
  platform: WorldPlatform,
  botId: string,
): WorldRecentSpeakerRecord[] {
  const trustedIds = new Set(listBotControllersFromState(port.worldState, platform, botId).map((c) => c.senderId));
  const merged = new Map<string, WorldRecentSpeakerRecord>();
  for (const sp of port.worldState.listRecentSpeakers({ platform, botId })) {
    merged.set(sp.senderId, { ...sp, isTrusted: trustedIds.has(sp.senderId) });
  }

  const seenScopes = new Set<string>();
  for (const b of port.worldState.listBindings().filter((b) => b.platform === platform && b.botId === botId)) {
    if (seenScopes.has(b.scopeKey)) continue;
    seenScopes.add(b.scopeKey);
    for (const msg of port.messagingHistory.query(b.scopeKey, { limit: 50 }).messages) {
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
        if (!existing.senderLabel && msg.senderLabel?.trim()) existing.senderLabel = msg.senderLabel.trim();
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
  port: Pick<AccountSettingsPort, "worldState" | "now" | "recordActivity">,
  accountName: string,
  input: { senderId: string; label?: string; sourceScopeKey?: string; sourceChatLabel?: string },
): { account: WorldAccountRecord; controllers: WorldTrustedControllerRecord[] } {
  const account = findAccountOrThrow(port.worldState, accountName);
  const senderId = input.senderId.trim();
  if (!senderId) {
    throw new WorldControllerError(400, "invalid_sender_id", "请提供有效的用户 ID（senderId）。");
  }
  const existing = normalizeWorldControllers(account.config.controllers);
  const prev = existing.find((c) => c.senderId === senderId);
  const label = input.label?.trim() || prev?.label;
  const sourceScopeKey = input.sourceScopeKey?.trim() || prev?.sourceScopeKey;
  const sourceChatLabel = input.sourceChatLabel?.trim() || prev?.sourceChatLabel;
  const nextRecord: WorldTrustedControllerRecord = {
    senderId,
    ...(label ? { label } : {}),
    ...(sourceScopeKey ? { sourceScopeKey } : {}),
    ...(sourceChatLabel ? { sourceChatLabel } : {}),
    grantedAt: prev?.grantedAt || new Date(port.now()).toISOString(),
  };
  const nextControllers = [...existing.filter((c) => c.senderId !== senderId), nextRecord];
  const updated = patchAccountConfig(port.worldState, account, { controllers: nextControllers });
  const displayName = label ? `${label} (${senderId.slice(0, 12)})` : senderId.slice(0, 16);
  port.recordActivity({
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
  port: Pick<AccountSettingsPort, "worldState" | "recordActivity">,
  accountName: string,
  senderId: string,
): { account: WorldAccountRecord; controllers: WorldTrustedControllerRecord[]; removed: boolean } {
  const account = findAccountOrThrow(port.worldState, accountName);
  const targetId = senderId.trim();
  const existing = normalizeWorldControllers(account.config.controllers);
  const removedEntry = existing.find((c) => c.senderId === targetId);
  const nextControllers = existing.filter((c) => c.senderId !== targetId);
  const removed = nextControllers.length !== existing.length;
  const updated = patchAccountConfig(port.worldState, account, { controllers: nextControllers });
  if (removed) {
    const displayName = removedEntry?.label
      ? `${removedEntry.label} (${targetId.slice(0, 12)})`
      : targetId.slice(0, 16);
    port.recordActivity({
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
