/**
 * Selected Scope 4-Tab Detail Inspector Card:
 * - Compact title header with platform/GitHub/isolation/pass-through badges.
 * - Quick actions for bound scopes: attached inbound/outbound script badges,
 *   "⏹ 停止当前轮", and "↗ 接力到其他群" inline relay mini-form.
 * - Auto-discovered unbound group action card ("发现新的真实群聊，等你分配 AI 对话").
 * - 4 Sub-Tabs: 概览与连接 | 关联对话 | 本机记录 | 投递状态.
 */
import { useEffect, useMemo, useState } from "react";
import {
  Badge,
  Button,
  Notice,
  Segmented,
  Skeleton,
  Switch,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import {
  normalizeWorldHookFilterDirection,
  type WorldBindingRecord,
  type WorldBotInfo,
  type WorldCursorRecord,
  type WorldDeliveryRecord,
  type WorldDiagnosticResult,
  type WorldHistoryAttachment,
  type WorldHookFilterRule,
  type WorldOverviewResponse,
  type WorldScopeCapabilityItem,
  type WorldScopeIsolationInfo,
  type WorldScopeMessagesResponse,
  type WorldScopeNode,
} from "../../world-vocabulary";
import {
  COMPATIBILITY_BADGE_META,
  DELIVERY_BADGE_META,
  friendlyWorldError,
  getGitHubResourceBadgeMeta,
  getScopeMessages,
  HISTORY_SOURCE_BADGE_META,
  parseGitHubScopeKey,
  purgeScopeMessages,
  relayWorldSession,
  setScopeHistoryPolicy,
  WORLD_PLATFORM_META,
  type CreateWorldAccountPayload,
  type CreateWorldBindingPayload,
  type GitHubResourceBadgeMeta,
} from "./world-api";
import {
  getPlatformBadgeMeta,
  WorldBotSettingsBar,
  WorldBotTrustSection,
} from "./world-bot-settings-bar";
import { WorldDiagnosticCard } from "./world-diagnostic-card";

type InspectorTab = "overview" | "sessions" | "history" | "deliveries";

export const PASS_THROUGH_TOOLTIP = "精确绑定优先于账号级 Router 默认会话，摘绑后自动回落";

export function formatGitHubScopeDisplay(scope: WorldScopeNode): {
  repoName: string;
  repoDisplay: string;
  itemLabel?: string;
  resourceBadge: GitHubResourceBadgeMeta | null;
} {
  const parsed = parseGitHubScopeKey(scope.scopeKey);
  const resourceBadge = getGitHubResourceBadgeMeta(scope.scopeKey);
  const rawChat = scope.chatLabel.replace(/^仓库\s+/, "").trim();
  const repoName = parsed?.repo || rawChat || scope.chatLabel;
  const repoDisplay = `仓库 ${repoName}`;
  const rawTopic = scope.topicLabel?.trim();
  let itemLabel: string | undefined;
  if (rawTopic) {
    if (rawTopic.startsWith("#")) {
      itemLabel = rawTopic;
    } else if (parsed?.itemNumber) {
      itemLabel = `#${parsed.itemNumber} ${rawTopic}`;
    } else {
      itemLabel = rawTopic;
    }
  } else if (parsed?.itemNumber) {
    itemLabel =
      parsed.resourceKind === "pr"
        ? `PR #${parsed.itemNumber}`
        : parsed.resourceKind === "discussion"
          ? `Discussion #${parsed.itemNumber}`
          : `Issue #${parsed.itemNumber}`;
  }
  return {
    repoName,
    repoDisplay,
    ...(itemLabel ? { itemLabel } : {}),
    resourceBadge,
  };
}

export function formatScopeHeaderTitle(scope: WorldScopeNode): string {
  if (scope.platform === "github") {
    const gh = formatGitHubScopeDisplay(scope);
    return gh.itemLabel ? `${gh.repoDisplay} → ${gh.itemLabel}` : gh.repoDisplay;
  }
  return `${scope.chatLabel}${scope.topicLabel ? ` / ${scope.topicLabel}` : ""}`;
}

export function resolveScopeIsolation(
  scope: WorldScopeNode,
  allBindings: readonly WorldBindingRecord[],
  allScopes: readonly WorldScopeNode[],
): WorldScopeIsolationInfo {
  if (scope.isolation) return scope.isolation;
  if (scope.boundSessionIds.length === 0) {
    return {
      mode: "unbound",
      label: "未绑定对话",
      summary: "暂未绑定 AI 对话，不会与其他群共享上下文。",
      sharedWith: [],
    };
  }
  const sessionSet = new Set(scope.boundSessionIds);
  const scopeMap = new Map(allScopes.map((s) => [s.scopeKey, s]));
  const seenPeers = new Set<string>();
  const sharedWith: WorldScopeIsolationInfo["sharedWith"] = [];
  for (const b of allBindings) {
    if (b.scopeKey === scope.scopeKey || !sessionSet.has(b.sessionId)) continue;
    if (seenPeers.has(b.scopeKey)) continue;
    seenPeers.add(b.scopeKey);
    const peerScope = scopeMap.get(b.scopeKey);
    sharedWith.push({
      scopeKey: b.scopeKey,
      chatLabel: peerScope?.chatLabel ?? b.chatLabel,
      ...(peerScope?.topicLabel ?? b.topicLabel
        ? { topicLabel: peerScope?.topicLabel ?? b.topicLabel }
        : {}),
      platformLabel: peerScope?.platformLabel ?? b.platform,
    });
  }
  if (sharedWith.length > 0) {
    return {
      mode: "shared",
      label: `与 ${sharedWith.length} 个群共享上下文`,
      summary: "共享后两边互相能看到聊过的内容。",
      sharedWith,
    };
  }
  return {
    mode: "independent",
    label: "独立对话（不串群）",
    summary: "这个群拥有独立 AI 记忆，不会与其他群互相串话。",
    sharedWith: [],
  };
}

export function formatIsolationBadge(
  iso: WorldScopeIsolationInfo,
): { text: string; tone: "success" | "attention" } | null {
  if (iso.mode === "independent") {
    return { text: "🔒 独立对话（不串群）", tone: "success" };
  }
  if (iso.mode === "shared") {
    if (iso.sharedWith.length > 0) {
      const names = iso.sharedWith
        .slice(0, 2)
        .map((p) => p.chatLabel)
        .join("、");
      const suffix = iso.sharedWith.length > 2 ? ` 等 ${iso.sharedWith.length} 个群` : "";
      return { text: `🔗 与「${names}${suffix}」共享上下文`, tone: "attention" };
    }
    return { text: "🔗 共享上下文", tone: "attention" };
  }
  return null;
}

export function isScopePassThrough(
  scope: WorldScopeNode,
  bindings: readonly WorldBindingRecord[],
): boolean {
  if (scope.isPassThrough) return true;
  return bindings.some((b) => b.scopeKey === scope.scopeKey && b.isPassThrough === true);
}

function formatCapabilityTtl(ttlMs?: number): string | null {
  if (!ttlMs || ttlMs <= 0) return null;
  if (ttlMs >= 3_600_000) {
    const hours = Math.round((ttlMs / 3_600_000) * 10) / 10;
    return `回复窗口 ${hours} 小时`;
  }
  if (ttlMs >= 60_000) {
    const mins = Math.round(ttlMs / 60_000);
    return `回复窗口 ${mins} 分钟`;
  }
  const secs = Math.max(1, Math.round(ttlMs / 1000));
  return `回复窗口 ${secs} 秒`;
}

const CAPABILITY_STATUS_META: Readonly<
  Record<
    WorldScopeCapabilityItem["status"],
    { badge: string; tone: "success" | "attention" | "neutral" }
  >
> = {
  allowed: { badge: "✅ 可用", tone: "success" },
  locked: { badge: "🔒 未开通", tone: "attention" },
  unsupported: { badge: "⛔ 平台不支持", tone: "neutral" },
};

function formatAttachmentPill(att: WorldHistoryAttachment): string {
  if (att.kind === "image") {
    return att.fileName ? `🖼️ 图片 · ${att.fileName}` : "🖼️ 图片";
  }
  if (att.kind === "file") {
    return att.fileName ? `📎 文件 · ${att.fileName}` : "📎 文件";
  }
  if (att.kind === "voice") {
    return att.text ? `🎤 语音 · ${att.text}` : "🎤 语音";
  }
  return `📎 ${att.label || att.fileName || "附件"}`;
}

export interface WorldScopeDetailCardProps {
  selectedScope: WorldScopeNode;
  overview: WorldOverviewResponse;
  activeBot: WorldBotInfo | null;
  activeDiagnostic: WorldDiagnosticResult | null;
  testingActiveBot: boolean;
  currentSessionId: string;
  availableSessions: ReadonlyArray<{ sessionId: string; title?: string | null }>;
  selectedDeliveries: readonly WorldDeliveryRecord[];
  busy: boolean;
  stoppingKey: string | null;
  stopFeedback: { scopeKey: string; summary: string } | null;
  onDismissStopFeedback: () => void;
  onStopTurn: (scopeKey: string, sessionId?: string) => Promise<void>;
  onTestBot: (bot: WorldBotInfo) => Promise<void>;
  onBindSession: (payload: CreateWorldBindingPayload) => Promise<void>;
  onCreateSessionAndBind: (scope: WorldScopeNode) => Promise<void>;
  onUpdateAccount?: (payload: CreateWorldAccountPayload) => Promise<void>;
  onSplitIndependent?: (
    scope: WorldScopeNode,
  ) => Promise<{ newSessionId?: string; summary?: string } | void>;
  onRequestCrossGroupShare?: (scope: WorldScopeNode, targetScopeKey?: string) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
}

export function WorldScopeDetailCard({
  selectedScope,
  overview,
  activeBot,
  activeDiagnostic,
  testingActiveBot,
  currentSessionId,
  availableSessions,
  selectedDeliveries,
  busy,
  stoppingKey,
  stopFeedback,
  onDismissStopFeedback,
  onStopTurn,
  onTestBot,
  onBindSession,
  onCreateSessionAndBind,
  onUpdateAccount,
  onSplitIndependent,
  onRequestCrossGroupShare,
  onOpenSession,
  onRefresh,
}: WorldScopeDetailCardProps) {
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("overview");
  const [targetSessionId, setTargetSessionId] = useState<string>(currentSessionId);
  const [historyData, setHistoryData] = useState<WorldScopeMessagesResponse | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [shareTargetKey, setShareTargetKey] = useState<string>("");
  const [splitFeedback, setSplitFeedback] = useState<{
    scopeKey: string;
    newSessionId?: string;
    summary: string;
  } | null>(null);
  const [relayOpen, setRelayOpen] = useState(false);
  const [relayTargetKey, setRelayTargetKey] = useState("");
  const [relayCustomKey, setRelayCustomKey] = useState("");
  const [relayBusy, setRelayBusy] = useState(false);
  const [relayFeedback, setRelayFeedback] = useState<{
    fromScopeKey: string;
    toScopeKey: string;
    sessionId?: string;
    summary: string;
  } | null>(null);

  const hookFilters: WorldHookFilterRule[] = overview.filters ?? [];

  const sessionTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of availableSessions) {
      if (s.title) map.set(s.sessionId, s.title);
    }
    return map;
  }, [availableSessions]);

  const peerScopes = useMemo(
    () => overview.scopes.filter((s) => s.scopeKey !== selectedScope.scopeKey),
    [overview.scopes, selectedScope.scopeKey],
  );

  const relayCandidates = useMemo(() => {
    const seen = new Set<string>([selectedScope.scopeKey]);
    const out: Array<{ scopeKey: string; label: string }> = [];
    for (const peer of overview.scopes) {
      if (seen.has(peer.scopeKey)) continue;
      seen.add(peer.scopeKey);
      out.push({
        scopeKey: peer.scopeKey,
        label: `[${peer.platformLabel}] ${peer.chatLabel}${peer.topicLabel ? ` / ${peer.topicLabel}` : ""}`,
      });
    }
    for (const disc of overview.discoveredScopes ?? []) {
      if (seen.has(disc.scopeKey)) continue;
      seen.add(disc.scopeKey);
      const platLabel = WORLD_PLATFORM_META[disc.platform]?.badgeLabel ?? disc.platform;
      out.push({
        scopeKey: disc.scopeKey,
        label: `[${platLabel}] ${disc.chatLabel}${disc.topicLabel ? ` / ${disc.topicLabel}` : ""}（刚发现）`,
      });
    }
    return out;
  }, [overview.discoveredScopes, overview.scopes, selectedScope.scopeKey]);

  const selectedIsolation = useMemo(
    () => resolveScopeIsolation(selectedScope, overview.bindings, overview.scopes),
    [overview.bindings, overview.scopes, selectedScope],
  );

  const selectedPassThrough = useMemo(
    () => isScopePassThrough(selectedScope, overview.bindings),
    [overview.bindings, selectedScope],
  );

  const selectedScopeBindings = useMemo(
    () => overview.bindings.filter((b) => b.scopeKey === selectedScope.scopeKey),
    [overview.bindings, selectedScope.scopeKey],
  );

  const attachedScopeFilters = useMemo(() => {
    const inbound = new Set<string>();
    const outbound = new Set<string>();
    const bindingNames = new Set<string>();
    for (const b of selectedScopeBindings) {
      bindingNames.add(b.name);
      if (b.inboundFilter?.trim()) inbound.add(b.inboundFilter.trim());
      if (b.outboundFilter?.trim()) outbound.add(b.outboundFilter.trim());
    }
    for (const rule of hookFilters) {
      if (rule.bindingName && bindingNames.has(rule.bindingName)) {
        if (normalizeWorldHookFilterDirection(rule.direction) === "outbound") {
          outbound.add(rule.name);
        } else {
          inbound.add(rule.name);
        }
      }
    }
    return { inbound: [...inbound], outbound: [...outbound] };
  }, [hookFilters, selectedScopeBindings]);

  const selectedCursors = useMemo<WorldCursorRecord[]>(() => {
    if (selectedScope.cursors && selectedScope.cursors.length > 0) {
      return selectedScope.cursors;
    }
    return (overview.cursors ?? []).filter((c) => c.scopeKey === selectedScope.scopeKey);
  }, [overview.cursors, selectedScope]);

  useEffect(() => {
    if (peerScopes.length === 0) {
      setShareTargetKey("");
      return;
    }
    if (!peerScopes.some((p) => p.scopeKey === shareTargetKey)) {
      setShareTargetKey(peerScopes[0]!.scopeKey);
    }
  }, [peerScopes, shareTargetKey]);

  useEffect(() => {
    if (relayCandidates.length === 0) {
      setRelayTargetKey("");
      return;
    }
    if (!relayCandidates.some((c) => c.scopeKey === relayTargetKey)) {
      setRelayTargetKey(relayCandidates[0]!.scopeKey);
    }
  }, [relayCandidates, relayTargetKey]);

  useEffect(() => {
    setRelayOpen(false);
    setRelayCustomKey("");
  }, [selectedScope.scopeKey]);

  useEffect(() => {
    setTargetSessionId(currentSessionId);
  }, [currentSessionId]);

  useEffect(() => {
    let cancelled = false;
    setHistoryLoading(true);
    void getScopeMessages(selectedScope.scopeKey, { limit: 30 })
      .then((res) => {
        if (!cancelled) setHistoryData(res);
      })
      .catch(() => {
        if (!cancelled) setHistoryData(null);
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedScope.scopeKey, selectedScope.capabilities.localHistoryCount]);

  const toggleHistory = async (scope: WorldScopeNode, retain: boolean) => {
    setHistoryBusy(true);
    try {
      await setScopeHistoryPolicy(scope.scopeKey, { retain });
      toastSuccess(retain ? "已开启本机聊天记录" : "已关闭本机聊天记录");
      await onRefresh();
      const refreshed = await getScopeMessages(scope.scopeKey, { limit: 30 });
      setHistoryData(refreshed);
    } catch (err) {
      toastError(friendlyWorldError(err, "更新本机记录开关失败，请稍后重试。"));
    } finally {
      setHistoryBusy(false);
    }
  };

  const handlePurge = async (scope: WorldScopeNode) => {
    setHistoryBusy(true);
    try {
      const res = await purgeScopeMessages(scope.scopeKey);
      toastSuccess(`已清空本机记录（共清理 ${res.deleted} 条）`);
      await onRefresh();
      const refreshed = await getScopeMessages(scope.scopeKey, { limit: 30 });
      setHistoryData(refreshed);
    } catch (err) {
      toastError(friendlyWorldError(err, "清空记录失败，请稍后重试。"));
    } finally {
      setHistoryBusy(false);
    }
  };

  const handleAttachExisting = async (scope: WorldScopeNode, explicitSessionId?: string) => {
    const sid = explicitSessionId || targetSessionId || currentSessionId;
    await onBindSession({
      scopeKey: scope.scopeKey,
      sessionId: sid,
      botId: scope.botId,
      platform: scope.platform,
      chatKind: scope.chatKind,
      chatLabel: scope.chatLabel,
      ...(scope.topicLabel ? { topicLabel: scope.topicLabel } : {}),
      on: scope.capabilities.observeAll ? "all" : "mention",
      observe: false,
      back: scope.capabilities.proactiveSend ? "send" : "reply",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: scope.capabilities.localHistoryEnabled,
    });
  };

  const handleSplitSelected = async (scope: WorldScopeNode) => {
    if (!onSplitIndependent) return;
    const res = await onSplitIndependent(scope);
    if (res && (res.newSessionId || res.summary)) {
      setSplitFeedback({
        scopeKey: scope.scopeKey,
        ...(res.newSessionId ? { newSessionId: res.newSessionId } : {}),
        summary: res.summary || "已为该群拆出独立对话，不再与其他群共享上下文。",
      });
    }
  };

  const handleConfirmRelay = async (fromScope: WorldScopeNode) => {
    const toScopeKey = (relayCustomKey.trim() || relayTargetKey.trim()).trim();
    if (!toScopeKey) {
      toastError("请先选择或输入要接力的目标群。");
      return;
    }
    setRelayBusy(true);
    try {
      const res = await relayWorldSession(fromScope.scopeKey, toScopeKey);
      if (!res.ok) {
        toastError(res.summary || "接力到其他群失败，请稍后重试。");
        return;
      }
      const noticeText = res.summary?.includes("原聊天记录留在源群")
        ? res.summary
        : `原聊天记录留在源群，AI 记忆已无缝衔接。${res.summary ? ` ${res.summary}` : ""}`;
      setRelayFeedback({
        fromScopeKey: fromScope.scopeKey,
        toScopeKey,
        ...(res.sessionId ? { sessionId: res.sessionId } : {}),
        summary: noticeText,
      });
      setRelayOpen(false);
      setRelayCustomKey("");
      toastSuccess("原聊天记录留在源群，AI 记忆已无缝衔接");
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "接力到其他群失败，请稍后重试。"));
    } finally {
      setRelayBusy(false);
    }
  };

  const historyCount = historyData?.count ?? selectedScope.capabilities.localHistoryCount ?? 0;
  const scopePlatformBadge = getPlatformBadgeMeta(
    selectedScope.platform,
    selectedScope.platformLabel,
  );
  const ghBadge =
    selectedScope.platform === "github"
      ? getGitHubResourceBadgeMeta(selectedScope.scopeKey)
      : null;
  const isoBadge = formatIsolationBadge(selectedIsolation);

  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
      {/* Compact Inspector Title Header */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={scopePlatformBadge.tone} size="sm">
              {scopePlatformBadge.label}
            </Badge>
            {ghBadge && (
              <Badge tone={ghBadge.tone} size="sm">
                {ghBadge.label}
              </Badge>
            )}
            <span className="min-w-0 break-words text-sm font-medium text-fg">
              {formatScopeHeaderTitle(selectedScope)}
            </span>
            {selectedScope.discovered && (
              <Badge tone="attention" variant="solid" size="sm">
                刚发现 · 待绑定
              </Badge>
            )}
            {isoBadge && (
              <Badge tone={isoBadge.tone} size="sm">
                {isoBadge.text}
              </Badge>
            )}
            {selectedPassThrough && (
              <span title={PASS_THROUGH_TOOLTIP}>
                <Badge tone="info" size="sm">
                  🎯 精确直通 (Pass-Through)
                </Badge>
              </span>
            )}
          </div>
          <div className="mt-0.5 text-[11px] text-fg-muted">{selectedScope.hint}</div>
        </div>
        <Badge
          tone={selectedScope.boundSessionIds.length > 0 ? "success" : "attention"}
          size="sm"
        >
          {selectedScope.boundSessionIds.length > 0
            ? `已绑定 ${selectedScope.boundSessionIds.length} 个对话`
            : "暂未绑定对话"}
        </Badge>
      </div>

      {/* Quick Actions for Bound Scope: Stop Current Turn & Relay to Another Scope */}
      {selectedScope.boundSessionIds.length > 0 && (
        <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/35 px-2.5 py-2 text-xs">
          {(attachedScopeFilters.inbound.length > 0 ||
            attachedScopeFilters.outbound.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5 border-b border-line/50 pb-1.5">
              <span className="text-[11px] font-medium text-fg-subtle">已挂脚本：</span>
              {attachedScopeFilters.inbound.map((name) => (
                <Badge key={`in:${name}`} tone="info" size="sm">
                  被动接收脚本：{name}
                </Badge>
              ))}
              {attachedScopeFilters.outbound.map((name) => (
                <Badge key={`out:${name}`} tone="attention" size="sm">
                  被动发送脚本：{name}
                </Badge>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="text-[11px] font-medium text-fg-subtle">快捷控制</span>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                variant="secondary"
                size="sm"
                disabled={
                  busy ||
                  stoppingKey ===
                    `${selectedScope.scopeKey}:${selectedScope.boundSessionIds[0] ?? ""}`
                }
                onClick={() =>
                  void onStopTurn(
                    selectedScope.scopeKey,
                    selectedScope.boundSessionIds[0],
                  )
                }
              >
                {stoppingKey ===
                `${selectedScope.scopeKey}:${selectedScope.boundSessionIds[0] ?? ""}`
                  ? "停止中…"
                  : "⏹ 停止当前轮"}
              </Button>
              <Button
                variant={relayOpen ? "primary" : "secondary"}
                size="sm"
                aria-expanded={relayOpen}
                disabled={busy || relayBusy}
                onClick={() => setRelayOpen((v) => !v)}
              >
                ↗ 接力到其他群
              </Button>
            </div>
          </div>

          {stopFeedback && stopFeedback.scopeKey === selectedScope.scopeKey && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface px-2.5 py-1.5 text-[11px] text-fg">
              <span>{stopFeedback.summary}</span>
              <button
                type="button"
                onClick={onDismissStopFeedback}
                className="rounded px-1.5 py-0.5 text-[10px] text-fg-muted hover:bg-surface-subtle hover:text-fg"
              >
                知道了
              </button>
            </div>
          )}

          {relayFeedback &&
            (relayFeedback.fromScopeKey === selectedScope.scopeKey ||
              relayFeedback.toScopeKey === selectedScope.scopeKey) && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-fg">
                <span className="min-w-0 flex-1">{relayFeedback.summary}</span>
                <div className="flex shrink-0 items-center gap-1.5">
                  {relayFeedback.sessionId && onOpenSession && (
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => onOpenSession(relayFeedback.sessionId!)}
                    >
                      打开对话 →
                    </Button>
                  )}
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setRelayFeedback(null)}
                  >
                    知道了
                  </Button>
                </div>
              </div>
            )}

          {relayOpen && (
            <div className="space-y-2 rounded-lg border border-line/70 bg-surface p-2">
              <div className="text-[11px] leading-relaxed text-fg-muted">
                把当前 AI 对话无缝交接给另一个群：原聊天记录留在源群，AI 记忆已无缝衔接。
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {relayCandidates.length > 0 && (
                  <select
                    aria-label="选择接力目标群"
                    value={relayTargetKey}
                    onChange={(e) => {
                      setRelayTargetKey(e.target.value);
                      setRelayCustomKey("");
                    }}
                    className="h-8 min-w-[10rem] flex-1 rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                  >
                    {relayCandidates.map((cand) => (
                      <option key={cand.scopeKey} value={cand.scopeKey}>
                        {cand.label}
                      </option>
                    ))}
                  </select>
                )}
                <input
                  type="text"
                  aria-label="手动输入接力目标"
                  value={relayCustomKey}
                  onChange={(e) => setRelayCustomKey(e.target.value)}
                  placeholder={
                    relayCandidates.length > 0
                      ? "或手动输入目标 scopeKey"
                      : "输入目标群 scopeKey"
                  }
                  className="h-8 min-w-[10rem] flex-1 rounded-control border border-line bg-surface px-2 text-xs text-fg placeholder:text-fg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                />
              </div>
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={relayBusy}
                  onClick={() => {
                    setRelayOpen(false);
                    setRelayCustomKey("");
                  }}
                >
                  取消
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={
                    busy ||
                    relayBusy ||
                    !(relayCustomKey.trim() || relayTargetKey.trim())
                  }
                  onClick={() => void handleConfirmRelay(selectedScope)}
                >
                  {relayBusy ? "接力中…" : "确认接力"}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Highlighted Auto-Discovered Unbound Group Action Card */}
      {selectedScope.discovered && (
        <div className="space-y-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="font-semibold text-fg">发现新的真实群聊，等你分配 AI 对话</span>
            {selectedScope.lastSeenAt && (
              <span className="text-[11px] text-fg-muted">
                最近发言：{new Date(selectedScope.lastSeenAt).toLocaleTimeString()}
              </span>
            )}
          </div>
          {selectedScope.firstMessagePreview && (
            <div className="rounded-lg border border-line/60 bg-surface px-2.5 py-1.5 text-xs text-fg">
              <span className="text-fg-muted">收到的消息：</span>「{selectedScope.firstMessagePreview}」
            </div>
          )}
          <div className="text-[11px] leading-relaxed text-fg-subtle">
            {selectedScope.whitelistHint ||
              "出于安全默认未自动回复，绑定对话后就会开始工作。"}
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Button
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() => void onCreateSessionAndBind(selectedScope)}
            >
              给这个群新建专属对话
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void handleAttachExisting(selectedScope, currentSessionId)}
            >
              绑定到当前对话
            </Button>
          </div>
        </div>
      )}

      {/* 4 Compact Inspector Sub-Tabs */}
      <div className="min-w-0 overflow-x-auto">
        <Segmented<InspectorTab>
          cols={4}
          value={inspectorTab}
          onChange={setInspectorTab}
          options={[
            { value: "overview", label: "概览与连接", shortLabel: "概览" },
            {
              value: "sessions",
              label: `关联对话 (${selectedScope.boundSessionIds.length})`,
              shortLabel: `对话(${selectedScope.boundSessionIds.length})`,
            },
            {
              value: "history",
              label: `本机记录 (${historyCount})`,
              shortLabel: `记录(${historyCount})`,
            },
            {
              value: "deliveries",
              label: `投递状态 (${selectedDeliveries.length})`,
              shortLabel: `投递(${selectedDeliveries.length})`,
            },
          ]}
        />
      </div>

      {/* Tab 1: 概览与连接 */}
      {inspectorTab === "overview" && (
        <div className="space-y-2.5">
          {/* Real transport supervision status strip + session granularity toggle + turn progress */}
          {activeBot && (
            <WorldBotSettingsBar
              bot={activeBot}
              accounts={overview.accounts}
              busy={busy}
              showTransportStrip
              onUpdateAccount={onUpdateAccount}
              onOpenSession={onOpenSession}
              onRefresh={onRefresh}
            />
          )}

          {/* Plain-Chinese capability summary pills */}
          <div className="flex flex-wrap gap-1.5">
            <Badge tone={selectedScope.capabilities.observeAll ? "info" : "neutral"} size="sm">
              {selectedScope.capabilities.observeAll ? "群里每句都会看" : "仅被 @ 时回复"}
            </Badge>
            <Badge
              tone={selectedScope.capabilities.proactiveSend ? "success" : "neutral"}
              size="sm"
            >
              {selectedScope.capabilities.proactiveSend ? "支持主动发消息" : "支持回复原消息"}
            </Badge>
            <Badge
              tone={selectedScope.capabilities.localHistoryEnabled ? "info" : "neutral"}
              size="sm"
            >
              {selectedScope.capabilities.localHistoryEnabled
                ? `本机记录已开（${historyCount} 条）`
                : "本机记录未开（保护隐私）"}
            </Badge>
            {selectedScope.compatibility && (
              <Badge
                tone={COMPATIBILITY_BADGE_META[selectedScope.compatibility.status].tone}
                size="sm"
              >
                {COMPATIBILITY_BADGE_META[selectedScope.compatibility.status].label}
              </Badge>
            )}
          </div>

          {/* Plain-Chinese distinction: Active Pull/Push vs Passive Inbound/Outbound Hooks */}
          <div className="space-y-1 rounded-lg border border-line/60 bg-surface-subtle/35 px-2.5 py-2 text-[11px] leading-relaxed text-fg-subtle">
            <div>
              <span className="font-medium text-fg">主动看/发（无需绑定，随时按需操作）：</span>
              随时直接读取历史、发消息或执行平台动作，不受绑定规则和收发脚本拦截。
            </div>
            <div>
              <span className="font-medium text-fg">被动收/发（通过绑定挂在对话两端，可挂脚本）：</span>
              按绑定规则自动接收消息进 AI、自动把回复原路发回，可在进 AI 前和发出前分别挂过滤脚本。
            </div>
          </div>

          {/* Lightweight Pass-Through route hint */}
          {selectedPassThrough && (
            <div className="rounded-lg border border-accent/30 bg-accent/6 px-2.5 py-1.5 text-[11px] leading-relaxed text-fg-subtle">
              🎯 精确直通 (Pass-Through)：{PASS_THROUGH_TOOLTIP}。
            </div>
          )}

          {/* Compact persisted cursor watermark line */}
          {selectedCursors.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-line/60 bg-surface-subtle/35 px-2.5 py-1.5 text-[11px] text-fg-muted">
              <span className="font-medium text-fg-subtle">已读游标：</span>
              {selectedCursors.map((cursor) => (
                <span
                  key={`${cursor.consumer}:${cursor.scopeKey}`}
                  className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px] text-fg"
                  title={`最近更新：${cursor.updatedAt}`}
                >
                  {cursor.consumer} #{cursor.cursorSeq}
                </span>
              ))}
            </div>
          )}

          {/* Compatibility Notice if degraded / incompatible */}
          {selectedScope.compatibility &&
            selectedScope.compatibility.status !== "compatible" && (
              <Notice
                tone={
                  selectedScope.compatibility.status === "incompatible"
                    ? "danger"
                    : "attention"
                }
              >
                <div className="space-y-0.5 text-xs">
                  <div className="font-medium">
                    {COMPATIBILITY_BADGE_META[selectedScope.compatibility.status].label}：
                    {selectedScope.compatibility.reason}
                  </div>
                  {selectedScope.compatibility.warnings.length > 1 && (
                    <div className="text-[11px] opacity-90">
                      {selectedScope.compatibility.warnings.slice(1).join("；")}
                    </div>
                  )}
                </div>
              </Notice>
            )}

          {/* Capability Discovery Matrix: 这个群现在能做什么 / 不能做什么 */}
          {selectedScope.capabilityMatrix && selectedScope.capabilityMatrix.length > 0 && (
            <div className="space-y-2 overflow-hidden rounded-xl border border-line/80 bg-surface-subtle/40 p-2.5">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="text-xs font-semibold text-fg">
                  {selectedScope.platform === "github"
                    ? "当前代码仓讨论能做什么 / 不能做什么"
                    : "这个群现在能做什么 / 不能做什么"}
                </span>
                <span className="text-[11px] text-fg-muted">
                  {
                    selectedScope.capabilityMatrix.filter((c) => c.status === "allowed")
                      .length
                  }{" "}
                  项可用 ·{" "}
                  {
                    selectedScope.capabilityMatrix.filter((c) => c.status === "locked")
                      .length
                  }{" "}
                  项未开通
                </span>
              </div>
              <div className="space-y-1.5">
                {selectedScope.capabilityMatrix.map((item) => {
                  const meta = CAPABILITY_STATUS_META[item.status];
                  const ttlLabel = formatCapabilityTtl(item.ttlMs);
                  const isApprovalGatedMerge = item.key === "github.pr.merge";
                  return (
                    <div
                      key={item.key}
                      className="min-w-0 overflow-hidden rounded-lg border border-line/60 bg-surface px-2.5 py-2 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="break-words font-medium text-fg">{item.label}</span>
                          {item.category === "platform" && (
                            <Badge tone="info" size="sm">
                              平台专属
                            </Badge>
                          )}
                          {isApprovalGatedMerge && (
                            <Badge tone="attention" size="sm">
                              需本机审批
                            </Badge>
                          )}
                          {ttlLabel && (
                            <Badge tone="neutral" size="sm">
                              {ttlLabel}
                            </Badge>
                          )}
                        </div>
                        <span className="shrink-0">
                          <Badge tone={meta.tone} size="sm">
                            {item.statusLabel
                              ? /^[✅🔒⛔]/.test(item.statusLabel)
                                ? item.statusLabel
                                : item.status === "allowed"
                                  ? `✅ ${item.statusLabel}`
                                  : item.status === "locked"
                                    ? `🔒 ${item.statusLabel}`
                                    : `⛔ ${item.statusLabel}`
                              : meta.badge}
                          </Badge>
                        </span>
                      </div>
                      {item.reason && (
                        <div className="mt-1 break-words text-[11px] leading-relaxed text-fg-muted">
                          {item.reason}
                        </div>
                      )}
                      {item.unlockHint &&
                        (item.status === "locked" || item.status === "unsupported") && (
                          <div className="mt-1 break-words text-[11px] leading-relaxed text-accent">
                            {item.status === "locked" ? "怎么开启：" : "提示："}
                            {item.unlockHint}
                          </div>
                        )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Trusted Controllers Management Card (谁可以指挥机器人) */}
          {activeBot && (
            <WorldBotTrustSection
              bot={activeBot}
              accounts={overview.accounts}
              onRefresh={onRefresh}
            />
          )}

          {/* Staged Connection Diagnostic Card */}
          {activeBot && (
            <WorldDiagnosticCard
              botLabel={activeBot.label}
              botStatusLabel={activeBot.statusLabel}
              diagnostic={activeDiagnostic}
              testing={testingActiveBot}
              onRunTest={() => void onTestBot(activeBot)}
            />
          )}

          {/* Collapsible Developer Details */}
          <details className="rounded-lg border border-line/60 bg-surface-subtle/30 px-2.5 py-1.5 text-[11px] text-fg-muted">
            <summary className="cursor-pointer select-none font-medium text-fg-subtle">
              开发者详情
            </summary>
            <div className="mt-1.5 space-y-0.5 font-mono">
              <div>scopeKey: {selectedScope.scopeKey}</div>
              <div>botId: {selectedScope.botId}</div>
              <div>platform: {selectedScope.platform}</div>
            </div>
          </details>
        </div>
      )}

      {/* Tab 2: 关联对话 */}
      {inspectorTab === "sessions" && (
        <div className="space-y-2.5">
          {selectedScope.boundSessionIds.length > 0 ? (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-fg">已绑定的 AI 对话</div>
              <div className="space-y-1.5">
                {selectedScope.boundSessionIds.map((sid) => {
                  const isCurrent = sid === currentSessionId;
                  const label =
                    sessionTitleById.get(sid) ??
                    (isCurrent ? "当前正在查看的对话" : `对话 ${sid.slice(0, 12)}`);
                  return (
                    <div
                      key={sid}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-1.5 text-xs"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate font-medium text-fg">{label}</span>
                        {isCurrent && (
                          <Badge tone="success" size="sm">
                            当前对话
                          </Badge>
                        )}
                      </div>
                      {onOpenSession && (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => onOpenSession(sid)}
                        >
                          打开对话 →
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <Notice tone="info">
              这个群还没有绑定 AI 对话。你可以直接给它新建一个专属对话（互不串话），或者绑定到已有对话。
            </Notice>
          )}

          {/* Context Isolation & Cross-Group Sharing Card */}
          <div className="space-y-2 rounded-xl border border-line/80 bg-surface-subtle/40 p-2.5">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-xs font-semibold text-fg">上下文隔离与跨群共享</span>
              {isoBadge ? (
                <Badge tone={isoBadge.tone} size="sm">
                  {isoBadge.text}
                </Badge>
              ) : (
                <Badge tone="neutral" size="sm">
                  未绑定对话
                </Badge>
              )}
            </div>
            <div className="text-[11px] leading-relaxed text-fg-subtle">
              {selectedIsolation.mode === "shared"
                ? `🔗 ${isoBadge?.text.replace(/^🔗\s*/, "") ?? "共享上下文"}：共享后两边互相能看到聊过的内容。如果希望分开记忆，可以一键拆成独立对话。`
                : selectedIsolation.mode === "independent"
                  ? "🔒 独立对话（不串群）：这个群拥有独立 AI 记忆，不会和其他群的内容混在一起。"
                  : "这个群还没有绑定对话，先绑定对话后即可按需拆分或发起跨群共享。"}
            </div>

            {splitFeedback && splitFeedback.scopeKey === selectedScope.scopeKey && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5 text-xs">
                <span className="text-fg">{splitFeedback.summary}</span>
                {splitFeedback.newSessionId && onOpenSession && (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => onOpenSession(splitFeedback.newSessionId!)}
                  >
                    打开对话 →
                  </Button>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              {onSplitIndependent && selectedScope.boundSessionIds.length > 0 && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() => void handleSplitSelected(selectedScope)}
                >
                  拆成独立对话
                </Button>
              )}

              {onRequestCrossGroupShare && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {peerScopes.length > 0 && (
                    <select
                      aria-label="选择要共享上下文的目标群"
                      value={shareTargetKey}
                      onChange={(e) => setShareTargetKey(e.target.value)}
                      className="h-8 max-w-[14rem] rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                    >
                      {peerScopes.map((peer) => (
                        <option key={peer.scopeKey} value={peer.scopeKey}>
                          [{peer.platformLabel}] {peer.chatLabel}
                          {peer.topicLabel ? ` / ${peer.topicLabel}` : ""}
                        </option>
                      ))}
                    </select>
                  )}
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void onRequestCrossGroupShare(
                        selectedScope,
                        shareTargetKey || undefined,
                      )
                    }
                  >
                    发起跨群共享审批
                  </Button>
                </div>
              )}
            </div>
          </div>

          <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/40 p-2.5">
            <div className="text-xs font-medium text-fg">添加或切换关联对话</div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="选择要关联的对话"
                value={targetSessionId}
                onChange={(e) => setTargetSessionId(e.target.value)}
                className="h-8 min-w-[10rem] flex-1 rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                <option value={currentSessionId}>当前打开的对话</option>
                {availableSessions
                  .filter((s) => s.sessionId !== currentSessionId)
                  .map((s) => (
                    <option key={s.sessionId} value={s.sessionId}>
                      {s.title || s.sessionId}
                    </option>
                  ))}
              </select>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => void handleAttachExisting(selectedScope)}
              >
                关联已有对话
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={busy}
                onClick={() => void onCreateSessionAndBind(selectedScope)}
              >
                新建专属对话并关联
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Tab 3: 本机记录 */}
      {inspectorTab === "history" && (() => {
        const effectiveSource =
          historyData?.source ??
          (selectedScope.capabilities.localHistoryEnabled ? "local_db" : "none");
        const sourceMeta = HISTORY_SOURCE_BADGE_META[effectiveSource];
        const hasMessages = Boolean(historyData && historyData.messages.length > 0);
        const isDisabledLocalOnly =
          !hasMessages &&
          (effectiveSource === "none" ||
            (!selectedScope.capabilities.localHistoryEnabled && effectiveSource !== "remote"));
        return (
          <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/40 p-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs font-medium text-fg">保存本机聊天记录</span>
                  <Badge tone={sourceMeta.tone} size="sm">
                    {sourceMeta.label}
                  </Badge>
                </div>
                <div className="text-[11px] text-fg-muted">
                  默认关闭以保护隐私；开启后仅保存在你的电脑本地，方便回看，绝不上传。
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Switch
                  checked={selectedScope.capabilities.localHistoryEnabled}
                  disabled={historyBusy}
                  onChange={(next) => void toggleHistory(selectedScope, next)}
                />
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={
                    historyBusy ||
                    (historyData?.messages.length ?? 0) === 0 ||
                    (effectiveSource === "remote" && !selectedScope.capabilities.localHistoryEnabled)
                  }
                  onClick={() => void handlePurge(selectedScope)}
                >
                  清空记录
                </Button>
              </div>
            </div>

            {historyData?.notice && (
              <div className="rounded-lg border border-line/60 bg-surface px-2.5 py-1.5 text-[11px] leading-relaxed text-fg-subtle break-words">
                {historyData.notice}
              </div>
            )}

            {historyLoading ? (
              <Skeleton className="h-16 w-full" />
            ) : hasMessages ? (
              <div className="max-h-52 space-y-1.5 overflow-y-auto rounded-lg border border-line/60 bg-surface p-2">
                {historyData!.messages.map((m) => (
                  <div
                    key={m.id}
                    className="rounded-md bg-surface-subtle/60 px-2 py-1.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] text-fg-muted">
                      <span className="font-medium text-fg-subtle">
                        {m.direction === "outbound" ? "机器人回复" : m.senderLabel || "群成员"}
                      </span>
                      <span>{new Date(m.createdAtMs).toLocaleTimeString()}</span>
                    </div>
                    {m.body && (
                      <div className="mt-0.5 whitespace-pre-wrap break-words text-fg">
                        {m.body}
                      </div>
                    )}
                    {m.attachments && m.attachments.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {m.attachments.map((att, idx) => (
                          <Badge
                            key={`${m.id}-att-${idx}`}
                            tone="neutral"
                            size="sm"
                          >
                            {formatAttachmentPill(att)}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ) : isDisabledLocalOnly ? (
              <Notice tone="info">
                当前未保存本机聊天记录。打开上方开关后，之后收到的消息会在这里显示。
              </Notice>
            ) : (
              <div className="rounded-lg border border-dashed border-line bg-surface px-3 py-3 text-center text-xs text-fg-muted">
                {effectiveSource === "remote"
                  ? "平台远端暂无最近消息。"
                  : "已开启本机记录，暂未收到新消息。"}
              </div>
            )}
          </div>
        );
      })()}

      {/* Tab 4: 投递状态 */}
      {inspectorTab === "deliveries" && (
        <div className="space-y-2">
          {selectedDeliveries.length === 0 ? (
            <div className="rounded-lg border border-dashed border-line bg-surface-subtle/30 px-3 py-4 text-center text-xs text-fg-muted">
              最近还没有发出过回复。机器人回复群消息后，每一条是否送达、有没有被安全拦截都会记在这里。
            </div>
          ) : (
            <div className="space-y-1.5">
              {selectedDeliveries.slice(0, 10).map((d) => {
                const meta = DELIVERY_BADGE_META[d.state];
                return (
                  <div
                    key={d.id}
                    className="rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <Badge tone={meta.tone} size="sm">
                        {meta.label}
                      </Badge>
                      <span className="text-[11px] text-fg-muted">
                        {new Date(d.updatedAt).toLocaleTimeString()}
                      </span>
                    </div>
                    <div className="mt-1 text-[11px] leading-relaxed text-fg">
                      {d.reason || meta.hint}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
