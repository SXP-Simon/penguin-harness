/**
 * Compact Split-Pane Bot & Group Workbench ("我的机器人与群"):
 * - Collapsible tree / single-row dropdown switcher for tight bottom split-pane docks.
 * - Highlights auto-discovered unbound real groups ("刚发现 · 待绑定") with first message
 *   preview, whitelist safety hint, and one-click session bind buttons.
 * - 4-tab Selected Scope Inspector (概览与连接 | 关联对话 | 本机记录 | 投递状态) to eliminate
 *   cramped nested vertical scrolling.
 * - Integrates the dsh-im-style Staged Connection Diagnostic Card with one-click live test.
 */
import { useEffect, useMemo, useState } from "react";
import {
  Badge,
  Button,
  EmptyState,
  Notice,
  Segmented,
  Skeleton,
  Switch,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import {
  normalizeWorldHookFilterDirection,
  normalizeWorldTurnProgressMode,
  type WorldAccountRecord,
  type WorldBindingRecord,
  type WorldBotInfo,
  type WorldCursorRecord,
  type WorldDeliveryRecord,
  type WorldDiagnosticResult,
  type WorldHistoryAttachment,
  type WorldHookFilterDirection,
  type WorldHookFilterOnError,
  type WorldHookFilterRule,
  type WorldInboundFilterKind,
  type WorldOverviewResponse,
  type WorldPendingOwnerClaim,
  type WorldPlatform,
  type WorldQuestionOption,
  type WorldQuestionRecord,
  type WorldQuestionStatus,
  type WorldScopeCapabilityItem,
  type WorldScopeIsolationInfo,
  type WorldScopeMessagesResponse,
  type WorldScopeNode,
  type WorldSessionGranularity,
  type WorldTurnProgressMode,
  type WorldWorkerRunRecord,
  type WorldWorkerRunStatus,
} from "../../world-vocabulary";
import {
  answerWorldQuestion,
  claimWorldFirstOwner,
  COMPATIBILITY_BADGE_META,
  deleteWorldFilter,
  DELIVERY_BADGE_META,
  friendlyWorldError,
  getGitHubResourceBadgeMeta,
  getScopeMessages,
  getTransportBadgeMeta,
  HISTORY_SOURCE_BADGE_META,
  parseGitHubScopeKey,
  purgeScopeMessages,
  relayWorldSession,
  setScopeHistoryPolicy,
  stopWorldScopeTurn,
  testWorldAccountConnection,
  updateAccountProgressMode,
  upsertWorldFilter,
  WORLD_PLATFORM_META,
  type ClaimWorldFirstOwnerResponse,
  type CreateWorldAccountPayload,
  type CreateWorldBindingPayload,
  type GitHubResourceBadgeMeta,
  type UpsertWorldFilterInput,
} from "./world-api";
import { WorldDiagnosticCard } from "./world-diagnostic-card";
import { WorldPlaybookCards } from "./world-playbook-cards";
import { WorldTrustedControllersCard } from "./world-trusted-controllers-card";

interface ChatGroup {
  chatKey: string;
  chatLabel: string;
  chatKind: "private" | "group";
  platform: WorldPlatform;
  scopes: WorldScopeNode[];
}

function getPlatformBadgeMeta(
  platform: WorldPlatform,
  platformLabel?: string,
): { label: string; tone: "info" | "neutral" } {
  const meta = WORLD_PLATFORM_META[platform];
  if (platform === "github") {
    return { label: meta.badgeLabel, tone: "neutral" };
  }
  return { label: platformLabel || meta.badgeLabel, tone: meta.tone };
}

function formatGitHubScopeDisplay(scope: WorldScopeNode): {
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

function formatScopeHeaderTitle(scope: WorldScopeNode): string {
  if (scope.platform === "github") {
    const gh = formatGitHubScopeDisplay(scope);
    return gh.itemLabel ? `${gh.repoDisplay} → ${gh.itemLabel}` : gh.repoDisplay;
  }
  return `${scope.chatLabel}${scope.topicLabel ? ` / ${scope.topicLabel}` : ""}`;
}

function resolveBotGranularity(
  bot: WorldBotInfo,
  accounts: readonly WorldAccountRecord[],
): WorldSessionGranularity {
  if (bot.sessionGranularity === "per_account" || bot.sessionGranularity === "per_channel") {
    return bot.sessionGranularity;
  }
  const acc = accounts.find(
    (a) =>
      (bot.accountName && a.name === bot.accountName) ||
      (a.platform === bot.platform && a.botId === bot.botId),
  );
  if (acc?.sessionGranularity === "per_account") return "per_account";
  if (acc?.config?.sessionGranularity === "per_account") return "per_account";
  return "per_channel";
}

function resolveBotTurnProgressMode(
  bot: WorldBotInfo,
  accounts: readonly WorldAccountRecord[],
): WorldTurnProgressMode {
  if (
    bot.turnProgressMode === "off" ||
    bot.turnProgressMode === "reaction" ||
    bot.turnProgressMode === "live_edit"
  ) {
    return bot.turnProgressMode;
  }
  const acc = accounts.find(
    (a) =>
      (bot.accountName && a.name === bot.accountName) ||
      (a.platform === bot.platform && a.botId === bot.botId),
  );
  if (acc?.turnProgressMode) {
    return normalizeWorldTurnProgressMode(acc.turnProgressMode);
  }
  if (acc?.config?.turnProgressMode !== undefined) {
    return normalizeWorldTurnProgressMode(acc.config.turnProgressMode);
  }
  return "reaction";
}

const TURN_PROGRESS_MODE_OPTIONS: ReadonlyArray<{
  value: WorldTurnProgressMode;
  label: string;
  shortLabel: string;
  tone: "success" | "info" | "neutral";
}> = [
  {
    value: "reaction",
    label: "表情提示（👀 接单 → ✅ 完成）",
    shortLabel: "表情提示",
    tone: "success",
  },
  {
    value: "live_edit",
    label: "实时刷新进度与「停止」按钮（TG / Discord）",
    shortLabel: "实时进度",
    tone: "info",
  },
  {
    value: "off",
    label: "关闭过程提示（仅发最终回复）",
    shortLabel: "已关闭",
    tone: "neutral",
  },
];

const QUESTION_STATUS_META: Readonly<
  Record<WorldQuestionStatus, { label: string; tone: "attention" | "success" | "neutral" }>
> = {
  pending: { label: "待回答", tone: "attention" },
  answered: { label: "已回答", tone: "success" },
  expired: { label: "已超时", tone: "neutral" },
  cancelled: { label: "已取消", tone: "neutral" },
};

function formatQuestionAnsweredBy(answeredBy?: string): string | undefined {
  const trimmed = answeredBy?.trim();
  if (!trimmed) return undefined;
  if (trimmed === "local_desktop") return "电脑端主人";
  return trimmed;
}

type InspectorTab = "overview" | "sessions" | "history" | "deliveries";

const BOT_TONE = {
  connected: "success",
  configured: "info",
  disconnected: "neutral",
  attention: "attention",
} as const;

function resolveScopeIsolation(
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

function formatIsolationBadge(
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

function formatPendingOwnerSender(claim: WorldPendingOwnerClaim): string {
  const label = claim.senderLabel?.trim();
  if (label) {
    return label.startsWith("@") ? label : `@${label}`;
  }
  return claim.senderId;
}

function isScopePassThrough(
  scope: WorldScopeNode,
  bindings: readonly WorldBindingRecord[],
): boolean {
  if (scope.isPassThrough) return true;
  return bindings.some((b) => b.scopeKey === scope.scopeKey && b.isPassThrough === true);
}

const PASS_THROUGH_TOOLTIP = "精确绑定优先于账号级 Router 默认会话，摘绑后自动回落";

const WORKER_STATUS_META: Readonly<
  Record<WorldWorkerRunStatus, { label: string; tone: "info" | "success" | "attention" | "danger" }>
> = {
  running: { label: "运行中", tone: "info" },
  completed: { label: "已完成", tone: "success" },
  awaiting_human: { label: "等待人工确认", tone: "attention" },
  failed: { label: "失败", tone: "danger" },
};

function formatDebounceWindowLabel(config?: Record<string, unknown>): string | null {
  const ms = typeof config?.windowMs === "number" ? config.windowMs : undefined;
  if (!ms || ms <= 0) return null;
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}秒合批`;
  return `${ms}ms`;
}

export function WorldTreeView({
  overview,
  currentSessionId,
  availableSessions,
  busy,
  onBindSession,
  onCreateSessionAndBind,
  onUpdateAccount,
  onSplitIndependent,
  onRequestCrossGroupShare,
  onClaimFirstOwner,
  onUpsertFilter,
  onDeleteFilter,
  onSelectScopeKey,
  onOpenSession,
  onRefresh,
  onOpenWizard,
}: {
  overview: WorldOverviewResponse;
  currentSessionId: string;
  availableSessions: ReadonlyArray<{ sessionId: string; title?: string | null }>;
  busy: boolean;
  onBindSession: (payload: CreateWorldBindingPayload) => Promise<void>;
  onCreateSessionAndBind: (scope: WorldScopeNode) => Promise<void>;
  onUpdateAccount?: (payload: CreateWorldAccountPayload) => Promise<void>;
  onSplitIndependent?: (
    scope: WorldScopeNode,
  ) => Promise<{ newSessionId?: string; summary?: string } | void>;
  onRequestCrossGroupShare?: (scope: WorldScopeNode, targetScopeKey?: string) => Promise<void>;
  onClaimFirstOwner?: (
    claim: WorldPendingOwnerClaim,
  ) => Promise<ClaimWorldFirstOwnerResponse | void>;
  onUpsertFilter?: (input: UpsertWorldFilterInput) => Promise<void>;
  onDeleteFilter?: (name: string) => Promise<void>;
  onSelectScopeKey?: (scopeKey: string | null) => void;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
  onOpenWizard: () => void;
}) {
  const [treeCollapsed, setTreeCollapsed] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("overview");
  const [expandedBots, setExpandedBots] = useState<Record<string, boolean>>({});
  const [expandedChats, setExpandedChats] = useState<Record<string, boolean>>({});
  const [selectedScopeKey, setSelectedScopeKey] = useState<string | null>(
    overview.scopes[0]?.scopeKey ?? null,
  );
  const [selectedBotKey, setSelectedBotKey] = useState<string | null>(
    overview.bots[0] ? `${overview.bots[0].platform}:${overview.bots[0].botId}` : null,
  );
  const [targetSessionId, setTargetSessionId] = useState<string>(currentSessionId);
  const [historyData, setHistoryData] = useState<WorldScopeMessagesResponse | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [testingBotKey, setTestingBotKey] = useState<string | null>(null);
  const [localDiagnostics, setLocalDiagnostics] = useState<Record<string, WorldDiagnosticResult>>({});
  const [shareTargetKey, setShareTargetKey] = useState<string>("");
  const [splitFeedback, setSplitFeedback] = useState<{
    scopeKey: string;
    newSessionId?: string;
    summary: string;
  } | null>(null);
  const [claimingOwnerKey, setClaimingOwnerKey] = useState<string | null>(null);
  const [filterBusy, setFilterBusy] = useState(false);
  const [filterFormOpen, setFilterFormOpen] = useState(false);
  const [filterDirection, setFilterDirection] = useState<WorldHookFilterDirection>("inbound");
  const [filterName, setFilterName] = useState("");
  const [filterBindingName, setFilterBindingName] = useState("");
  const [filterScopeKey, setFilterScopeKey] = useState("");
  const [filterKind, setFilterKind] = useState<WorldInboundFilterKind>("command");
  const [filterCommand, setFilterCommand] = useState("");
  const [filterArgs, setFilterArgs] = useState("");
  const [filterTimeoutMs, setFilterTimeoutMs] = useState("5000");
  const [filterDebounceMs, setFilterDebounceMs] = useState("4000");
  const [filterOnError, setFilterOnError] = useState<WorldHookFilterOnError>("drop");
  const [claimSuccessBanner, setClaimSuccessBanner] = useState<{
    senderDisplay: string;
    botLabel: string;
    summary: string;
    sessionId?: string;
  } | null>(null);
  const [savingProgressBotKey, setSavingProgressBotKey] = useState<string | null>(null);
  const [stoppingKey, setStoppingKey] = useState<string | null>(null);
  const [stopFeedback, setStopFeedback] = useState<{ scopeKey: string; summary: string } | null>(
    null,
  );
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
  const [answeringQuestionId, setAnsweringQuestionId] = useState<string | null>(null);

  const pendingOwners = overview.pendingOwners ?? [];
  const workers: WorldWorkerRunRecord[] = overview.workers ?? [];
  const hookFilters: WorldHookFilterRule[] = overview.filters ?? [];
  const inboundHookFilters = useMemo(
    () =>
      hookFilters.filter((rule) => normalizeWorldHookFilterDirection(rule.direction) === "inbound"),
    [hookFilters],
  );
  const outboundHookFilters = useMemo(
    () =>
      hookFilters.filter((rule) => normalizeWorldHookFilterDirection(rule.direction) === "outbound"),
    [hookFilters],
  );
  const questions: WorldQuestionRecord[] = overview.questions ?? [];

  const selectedScope = useMemo(
    () => overview.scopes.find((s) => s.scopeKey === selectedScopeKey) ?? overview.scopes[0] ?? null,
    [overview.scopes, selectedScopeKey],
  );

  useEffect(() => {
    onSelectScopeKey?.(selectedScope?.scopeKey ?? null);
  }, [onSelectScopeKey, selectedScope?.scopeKey]);

  const activeBot: WorldBotInfo | null = useMemo(() => {
    if (selectedScope) {
      return (
        overview.bots.find(
          (b) => b.platform === selectedScope.platform && b.botId === selectedScope.botId,
        ) ?? null
      );
    }
    if (selectedBotKey) {
      return (
        overview.bots.find((b) => `${b.platform}:${b.botId}` === selectedBotKey) ??
        overview.bots[0] ??
        null
      );
    }
    return overview.bots[0] ?? null;
  }, [overview.bots, selectedBotKey, selectedScope]);

  const activeBotKey = activeBot ? `${activeBot.platform}:${activeBot.botId}` : null;
  const activeDiagnostic: WorldDiagnosticResult | null = activeBotKey
    ? (localDiagnostics[activeBotKey] ??
      overview.diagnosticsByBot?.[activeBotKey] ??
      activeBot?.lastDiagnostic ??
      null)
    : null;

  const sessionTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of availableSessions) {
      if (s.title) map.set(s.sessionId, s.title);
    }
    return map;
  }, [availableSessions]);

  const deliveriesByScope = useMemo(() => {
    const map = new Map<string, WorldDeliveryRecord[]>();
    for (const d of overview.deliveries ?? []) {
      const list = map.get(d.scopeKey) ?? [];
      list.push(d);
      map.set(d.scopeKey, list);
    }
    return map;
  }, [overview.deliveries]);

  const selectedDeliveries = selectedScope
    ? (deliveriesByScope.get(selectedScope.scopeKey) ?? [])
    : [];

  const peerScopes = useMemo(
    () =>
      selectedScope
        ? overview.scopes.filter((s) => s.scopeKey !== selectedScope.scopeKey)
        : [],
    [overview.scopes, selectedScope],
  );

  const relayCandidates = useMemo(() => {
    if (!selectedScope) return [] as Array<{ scopeKey: string; label: string }>;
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
  }, [overview.discoveredScopes, overview.scopes, selectedScope]);

  const scopeLabelByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of overview.scopes) {
      map.set(
        s.scopeKey,
        `[${s.platformLabel}] ${s.chatLabel}${s.topicLabel ? ` / ${s.topicLabel}` : ""}`,
      );
    }
    for (const d of overview.discoveredScopes ?? []) {
      if (!map.has(d.scopeKey)) {
        const platLabel = WORLD_PLATFORM_META[d.platform]?.badgeLabel ?? d.platform;
        map.set(
          d.scopeKey,
          `[${platLabel}] ${d.chatLabel}${d.topicLabel ? ` / ${d.topicLabel}` : ""}`,
        );
      }
    }
    return map;
  }, [overview.discoveredScopes, overview.scopes]);

  const selectedIsolation = useMemo(
    () =>
      selectedScope
        ? resolveScopeIsolation(selectedScope, overview.bindings, overview.scopes)
        : null,
    [overview.bindings, overview.scopes, selectedScope],
  );

  const selectedPassThrough = useMemo(
    () => (selectedScope ? isScopePassThrough(selectedScope, overview.bindings) : false),
    [overview.bindings, selectedScope],
  );

  const selectedScopeBindings = useMemo(
    () =>
      selectedScope
        ? overview.bindings.filter((b) => b.scopeKey === selectedScope.scopeKey)
        : [],
    [overview.bindings, selectedScope],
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
    if (!selectedScope) return [];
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
  }, [selectedScope?.scopeKey]);

  useEffect(() => {
    setTargetSessionId(currentSessionId);
  }, [currentSessionId]);

  useEffect(() => {
    if (!selectedScope) {
      setHistoryData(null);
      return;
    }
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
  }, [selectedScope?.scopeKey, selectedScope?.capabilities.localHistoryCount]);

  // Group scopes under (bot -> chat/repo -> optional topics/issues).
  const tree = useMemo(() => {
    return overview.bots.map((bot) => {
      const botScopes = overview.scopes.filter(
        (s) => s.platform === bot.platform && s.botId === bot.botId,
      );
      const chatMap = new Map<string, ChatGroup>();
      for (const s of botScopes) {
        const displayChatLabel =
          s.platform === "github" ? formatGitHubScopeDisplay(s).repoDisplay : s.chatLabel;
        const chatKey = `${bot.platform}:${bot.botId}:${s.chatKind}:${displayChatLabel}`;
        let group = chatMap.get(chatKey);
        if (!group) {
          group = {
            chatKey,
            chatLabel: displayChatLabel,
            chatKind: s.chatKind,
            platform: s.platform,
            scopes: [],
          };
          chatMap.set(chatKey, group);
        }
        group.scopes.push(s);
      }
      return { bot, chats: [...chatMap.values()] };
    });
  }, [overview.bots, overview.scopes]);

  const handleChangeBotGranularity = async (
    bot: WorldBotInfo,
    nextGranularity: WorldSessionGranularity,
  ) => {
    if (!onUpdateAccount) return;
    const acc = overview.accounts.find(
      (a) =>
        (bot.accountName && a.name === bot.accountName) ||
        (a.platform === bot.platform && a.botId === bot.botId),
    );
    const groupJoinPolicy = acc?.groupJoinPolicy ?? bot.groupJoinPolicy;
    await onUpdateAccount({
      ...(acc?.name ? { name: acc.name } : bot.accountName ? { name: bot.accountName } : {}),
      platform: bot.platform,
      botId: bot.botId,
      botLabel: acc?.botLabel ?? bot.label,
      agentId: acc?.agentId ?? bot.agentId ?? "default_agent",
      autoSession: acc?.autoSession ?? bot.autoSession,
      sessionGranularity: nextGranularity,
      ...(groupJoinPolicy ? { groupJoinPolicy } : {}),
      defaultOn: acc?.defaultOn ?? "mention",
      defaultBack: acc?.defaultBack ?? (bot.platform === "qq" ? "reply" : "send"),
      retainHistory: acc?.retainHistory ?? false,
      enabled: acc?.enabled ?? true,
      config: {
        ...(acc?.config ?? {}),
        sessionGranularity: nextGranularity,
      },
    });
  };

  const handleTestBot = async (bot: WorldBotInfo) => {
    const key = `${bot.platform}:${bot.botId}`;
    setTestingBotKey(key);
    try {
      const res = await testWorldAccountConnection({
        platform: bot.platform,
        botId: bot.botId,
        botLabel: bot.label,
        ...(bot.agentId ? { agentId: bot.agentId } : {}),
        ...(bot.hasCredentials ? { liveProbe: true } : {}),
      });
      setLocalDiagnostics((prev) => ({ ...prev, [key]: res }));
      if (res.ok) {
        toastSuccess("连接检测通过，机器人状态正常");
      } else {
        toastError(res.fixHint || res.summary);
      }
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "连接检测暂时不可用，请稍后重试。"));
    } finally {
      setTestingBotKey(null);
    }
  };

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

  const handleClaimOwner = async (claim: WorldPendingOwnerClaim) => {
    const key = `${claim.platform}:${claim.botId}:${claim.senderId}`;
    setClaimingOwnerKey(key);
    const senderDisplay = formatPendingOwnerSender(claim);
    try {
      const res = onClaimFirstOwner
        ? await onClaimFirstOwner(claim)
        : await claimWorldFirstOwner({
            platform: claim.platform,
            botId: claim.botId,
            senderId: claim.senderId,
            ...(claim.senderLabel ? { label: claim.senderLabel } : {}),
            bindPrivateChat: true,
          });
      const summary =
        res?.summary ||
        res?.message ||
        `已确认「${senderDisplay}」为「${claim.botLabel}」的本机可信主人并自动开启私聊`;
      setClaimSuccessBanner({
        senderDisplay,
        botLabel: claim.botLabel,
        summary,
        ...(res?.sessionId ? { sessionId: res.sessionId } : {}),
      });
      if (!onClaimFirstOwner) {
        toastSuccess(summary);
        await onRefresh();
      }
    } catch (err) {
      if (!onClaimFirstOwner) {
        toastError(friendlyWorldError(err, "确认认主失败，请稍后重试。"));
      }
    } finally {
      setClaimingOwnerKey(null);
    }
  };

  const handleEnableDefaultDebounce = async () => {
    const input: UpsertWorldFilterInput = {
      name: "default-debounce",
      scopeKey: selectedScope?.scopeKey || "*",
      kind: "debounce",
      config: { windowMs: 4000 },
    };
    setFilterBusy(true);
    try {
      if (onUpsertFilter) {
        await onUpsertFilter(input);
      } else {
        await upsertWorldFilter(input);
        toastSuccess("已开启防连发合批 (4秒)");
        await onRefresh();
      }
    } catch (err) {
      if (!onUpsertFilter) {
        toastError(friendlyWorldError(err, "开启防连发合批失败，请稍后重试。"));
      }
    } finally {
      setFilterBusy(false);
    }
  };

  const handleToggleFilterForm = () => {
    setFilterFormOpen((prev) => {
      const next = !prev;
      if (next && !filterScopeKey.trim()) {
        setFilterScopeKey(selectedScope?.scopeKey || "*");
      }
      return next;
    });
  };

  const handleFilterDirectionChange = (nextDirection: WorldHookFilterDirection) => {
    setFilterDirection(nextDirection);
    if (nextDirection === "outbound") {
      setFilterKind("command");
      if (filterOnError === "dispatch") {
        setFilterOnError("drop");
      }
    } else if (filterOnError === "send") {
      setFilterOnError("drop");
    }
  };

  const handleFilterBindingChange = (nextBindingName: string) => {
    setFilterBindingName(nextBindingName);
    if (nextBindingName) {
      const matched = overview.bindings.find((b) => b.name === nextBindingName);
      if (matched) {
        setFilterScopeKey(matched.scopeKey);
      }
    }
  };

  const handleSubmitFilterForm = async () => {
    const trimmedName = filterName.trim();
    if (!trimmedName) {
      toastError("请先填写过滤规则名称。");
      return;
    }
    const effectiveKind: WorldInboundFilterKind =
      filterDirection === "outbound" ? "command" : filterKind;
    let config: Record<string, unknown>;
    if (effectiveKind === "debounce") {
      const parsedWindow = Number(filterDebounceMs);
      const windowMs =
        Number.isFinite(parsedWindow) && parsedWindow >= 200 ? Math.round(parsedWindow) : 4000;
      config = { windowMs };
    } else {
      const trimmedCommand = filterCommand.trim();
      if (!trimmedCommand) {
        toastError("请先填写要执行的脚本命令。");
        return;
      }
      const args = filterArgs.trim() ? filterArgs.trim().split(/\s+/) : [];
      const parsedTimeout = Number(filterTimeoutMs);
      config = {
        command: trimmedCommand,
        ...(args.length > 0 ? { args } : {}),
        ...(Number.isFinite(parsedTimeout) && parsedTimeout > 0
          ? { timeoutMs: Math.round(parsedTimeout) }
          : {}),
      };
    }

    const input: UpsertWorldFilterInput = {
      name: trimmedName,
      scopeKey: filterScopeKey.trim() || selectedScope?.scopeKey || "*",
      direction: filterDirection,
      ...(filterBindingName.trim() ? { bindingName: filterBindingName.trim() } : {}),
      kind: effectiveKind,
      config,
      onError: filterOnError,
      enabled: true,
    };

    setFilterBusy(true);
    try {
      if (onUpsertFilter) {
        await onUpsertFilter(input);
      } else {
        await upsertWorldFilter(input);
        toastSuccess(
          filterDirection === "outbound"
            ? `已保存被动发送脚本「${trimmedName}」`
            : `已保存被动接收脚本「${trimmedName}」`,
        );
        await onRefresh();
      }
      setFilterName("");
      setFilterBindingName("");
      setFilterCommand("");
      setFilterArgs("");
      setFilterTimeoutMs("5000");
      setFilterDebounceMs("4000");
      setFilterOnError("drop");
      setFilterFormOpen(false);
    } catch (err) {
      if (!onUpsertFilter) {
        toastError(friendlyWorldError(err, "保存过滤规则失败，请稍后重试。"));
      }
    } finally {
      setFilterBusy(false);
    }
  };

  const handleDeleteFilter = async (name: string) => {
    setFilterBusy(true);
    try {
      if (onDeleteFilter) {
        await onDeleteFilter(name);
      } else {
        await deleteWorldFilter(name);
        toastSuccess(`已移除过滤规则「${name}」`);
        await onRefresh();
      }
    } catch (err) {
      if (!onDeleteFilter) {
        toastError(friendlyWorldError(err, "移除过滤规则失败，请稍后重试。"));
      }
    } finally {
      setFilterBusy(false);
    }
  };

  const handleChangeTurnProgressMode = async (
    bot: WorldBotInfo,
    nextMode: WorldTurnProgressMode,
  ) => {
    const accountName =
      bot.accountName ??
      overview.accounts.find((a) => a.platform === bot.platform && a.botId === bot.botId)?.name;
    if (!accountName) {
      toastError("请先在「添加机器人」保存该机器人账号，再调整任务过程反馈。");
      return;
    }
    const currentMode = resolveBotTurnProgressMode(bot, overview.accounts);
    if (nextMode === currentMode) return;
    const key = `${bot.platform}:${bot.botId}`;
    setSavingProgressBotKey(key);
    try {
      await updateAccountProgressMode(accountName, nextMode);
      const chosen = TURN_PROGRESS_MODE_OPTIONS.find((o) => o.value === nextMode);
      toastSuccess(`已切换任务过程反馈：${chosen?.label ?? nextMode}`);
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "更新任务过程反馈失败，请稍后重试。"));
    } finally {
      setSavingProgressBotKey(null);
    }
  };

  const handleStopTurn = async (scopeKey: string, sessionId?: string) => {
    const key = `${scopeKey}:${sessionId ?? ""}`;
    setStoppingKey(key);
    try {
      const res = await stopWorldScopeTurn(scopeKey, sessionId);
      const summary =
        res.summary || (res.aborted ? "已停止当前轮任务。" : "当前没有正在运行的任务。");
      setStopFeedback({ scopeKey, summary });
      toastSuccess(summary);
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "停止当前轮失败，请稍后重试。"));
    } finally {
      setStoppingKey(null);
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

  const handleAnswerQuestion = async (
    question: WorldQuestionRecord,
    opt: WorldQuestionOption,
  ) => {
    setAnsweringQuestionId(question.id);
    try {
      const res = await answerWorldQuestion(question.id, opt.id);
      if (res.duplicate) {
        toastSuccess("该提问已回答过，无需重复提交");
      } else {
        toastSuccess(res.summary || `已回答：${opt.label}`);
      }
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "提交回答失败，请稍后重试。"));
    } finally {
      setAnsweringQuestionId(null);
    }
  };

  const runningWorkerCount = workers.filter((w) => w.status === "running").length;
  const activeWorkerCount = overview.runtime?.activeWorkerCount ?? runningWorkerCount;
  const maxConcurrentWorkers = overview.runtime?.maxConcurrentWorkers ?? 3;
  const queuedDispatchCount = overview.runtime?.queuedDispatchCount ?? 0;

  const workersStripSection =
    workers.length > 0 || activeWorkerCount > 0 || queuedDispatchCount > 0 ? (
      <div className="space-y-2 rounded-xl border border-line/80 bg-surface-subtle/40 p-2.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-fg">后台 Worker 运行状态</span>
            <Badge tone="info" size="sm">
              {workers.length} 个任务
            </Badge>
            <Badge
              tone={activeWorkerCount >= maxConcurrentWorkers ? "attention" : "neutral"}
              size="sm"
            >
              并发运行 {activeWorkerCount} / {maxConcurrentWorkers}
            </Badge>
            {queuedDispatchCount > 0 && (
              <Badge tone="attention" size="sm">
                排队中 {queuedDispatchCount}
              </Badge>
            )}
          </div>
          <span className="text-[11px] text-fg-muted">
            运行中 {runningWorkerCount} · 已完成{" "}
            {workers.filter((w) => w.status === "completed").length}
          </span>
        </div>
        {workers.length > 0 && (
          <div className="space-y-1.5">
            {workers.map((worker) => {
              const statusMeta = WORKER_STATUS_META[worker.status] ?? WORKER_STATUS_META.running;
              const summaryLine = worker.summary || worker.promptPreview;
              return (
                <div
                  key={`${worker.sessionId}:${worker.scopeKey}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface px-2.5 py-2"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone={statusMeta.tone} size="sm">
                        {statusMeta.label}
                      </Badge>
                      {worker.branch && (
                        <Badge tone="neutral" size="sm">
                          🌿 {worker.branch}
                        </Badge>
                      )}
                      <span className="truncate font-mono text-[11px] text-fg-muted">
                        {worker.scopeKey}
                      </span>
                    </div>
                    {summaryLine && (
                      <div className="truncate text-[11px] leading-relaxed text-fg-subtle">
                        {summaryLine}
                      </div>
                    )}
                    {worker.prUrl && (
                      <div className="truncate text-[11px]">
                        <a
                          href={worker.prUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="font-medium text-accent underline-offset-2 hover:underline"
                        >
                          {worker.prUrl}
                        </a>
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {worker.status === "running" && (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={
                          busy || stoppingKey === `${worker.scopeKey}:${worker.sessionId ?? ""}`
                        }
                        onClick={() => void handleStopTurn(worker.scopeKey, worker.sessionId)}
                      >
                        {stoppingKey === `${worker.scopeKey}:${worker.sessionId ?? ""}`
                          ? "停止中…"
                          : "⏹ 停止当前轮"}
                      </Button>
                    )}
                    {worker.sessionId && onOpenSession && (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => onOpenSession(worker.sessionId)}
                      >
                        打开 Worker 对话 →
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    ) : null;

  const renderFilterRuleCard = (rule: WorldHookFilterRule) => {
    const direction = normalizeWorldHookFilterDirection(rule.direction);
    const windowLabel =
      rule.kind === "debounce" ? formatDebounceWindowLabel(rule.config) : null;
    const isFailClosed = rule.onError !== "dispatch" && rule.onError !== "send";
    const commandPreview =
      rule.kind === "command" && typeof rule.config?.command === "string"
        ? [
            rule.config.command,
            ...(Array.isArray(rule.config.args) ? rule.config.args.map(String) : []),
          ]
            .join(" ")
            .trim()
        : null;
    const timeoutMs =
      rule.kind === "command" && typeof rule.config?.timeoutMs === "number"
        ? rule.config.timeoutMs
        : null;

    return (
      <div
        key={rule.name}
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface px-2.5 py-1.5"
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={direction === "outbound" ? "attention" : "info"} size="sm">
              {direction === "outbound" ? "被动发送" : "被动接收"}
            </Badge>
            <span className="font-medium text-fg">{rule.name}</span>
            <Badge tone={rule.kind === "debounce" ? "info" : "neutral"} size="sm">
              {rule.kind === "debounce" ? "连发防抖" : "自定义脚本"}
            </Badge>
            {windowLabel && (
              <Badge tone="neutral" size="sm">
                {windowLabel}
              </Badge>
            )}
            <Badge tone={rule.bindingName ? "info" : "neutral"} size="sm">
              {rule.bindingName
                ? `绑定专属：${rule.bindingName}`
                : `空间/通配：${rule.scopeKey}`}
            </Badge>
            {isFailClosed ? (
              <Badge tone="success" size="sm">
                异常默认拦截
              </Badge>
            ) : (
              <Badge tone="attention" size="sm">
                {rule.onError === "send" ? "异常仍发出" : "异常仍放行"}
              </Badge>
            )}
            <Badge tone={rule.enabled ? "success" : "neutral"} size="sm">
              {rule.enabled ? "已启用" : "已暂停"}
            </Badge>
          </div>
          {(commandPreview || rule.bindingName) && (
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-muted">
              {commandPreview && (
                <span className="truncate font-mono">
                  脚本：{commandPreview}
                  {timeoutMs ? ` (${timeoutMs}ms)` : ""}
                </span>
              )}
              {rule.bindingName && (
                <span className="truncate font-mono">作用范围：{rule.scopeKey}</span>
              )}
            </div>
          )}
        </div>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy || filterBusy}
          onClick={() => void handleDeleteFilter(rule.name)}
        >
          移除
        </Button>
      </div>
    );
  };

  const hookFiltersSection = (
    <div className="space-y-2.5 rounded-xl border border-line/80 bg-surface-subtle/40 p-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-fg">双向过滤脚本（被动收 / 发）</span>
          {hookFilters.length > 0 && (
            <Badge tone="info" size="sm">
              {hookFilters.length} 条规则
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            disabled={busy || filterBusy}
            onClick={() => void handleEnableDefaultDebounce()}
          >
            开启防连发合批 (4秒)
          </Button>
          <Button
            variant={filterFormOpen ? "primary" : "secondary"}
            size="sm"
            aria-expanded={filterFormOpen}
            disabled={busy || filterBusy}
            onClick={handleToggleFilterForm}
          >
            {filterFormOpen ? "收起表单" : "+ 新增过滤规则"}
          </Button>
        </div>
      </div>

      {filterFormOpen && (
        <div className="space-y-2 rounded-lg border border-line bg-surface p-2.5">
          <div className="text-xs font-medium text-fg">新增过滤规则</div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-fg-subtle">过滤方向</span>
              <select
                aria-label="过滤方向"
                value={filterDirection}
                onChange={(e) =>
                  handleFilterDirectionChange(e.target.value as WorldHookFilterDirection)
                }
                className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                <option value="inbound">被动接收（进 AI 前）</option>
                <option value="outbound">被动发送（发出前）</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-fg-subtle">规则名称</span>
              <input
                type="text"
                aria-label="规则名称"
                value={filterName}
                onChange={(e) => setFilterName(e.target.value)}
                placeholder={
                  filterDirection === "outbound"
                    ? "例如：mask-internal-ip"
                    : "例如：sample-30pct"
                }
                className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg placeholder:text-fg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-fg-subtle">
                绑定专属（可选）
              </span>
              <select
                aria-label="挂载到绑定"
                value={filterBindingName}
                onChange={(e) => handleFilterBindingChange(e.target.value)}
                className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                <option value="">按空间/通配生效（不限单条绑定）</option>
                {overview.bindings.map((b) => (
                  <option key={b.name} value={b.name}>
                    绑定专属：{b.name}（{b.chatLabel}
                    {b.topicLabel ? ` / ${b.topicLabel}` : ""}）
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-fg-subtle">
                作用范围（scopeKey 或通配 *）
              </span>
              <input
                type="text"
                aria-label="作用范围"
                value={filterScopeKey}
                onChange={(e) => setFilterScopeKey(e.target.value)}
                placeholder="* 或 telegram/* 或具体 scopeKey"
                className="h-8 w-full rounded-control border border-line bg-surface px-2 font-mono text-xs text-fg placeholder:text-fg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-fg-subtle">规则类型</span>
              <select
                aria-label="规则类型"
                value={filterDirection === "outbound" ? "command" : filterKind}
                onChange={(e) => setFilterKind(e.target.value as WorldInboundFilterKind)}
                className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                <option value="command">自定义脚本</option>
                {filterDirection === "inbound" && <option value="debounce">连发防抖</option>}
              </select>
            </label>
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-fg-subtle">
                脚本异常兜底策略
              </span>
              <select
                aria-label="异常兜底策略"
                value={filterOnError}
                onChange={(e) => setFilterOnError(e.target.value as WorldHookFilterOnError)}
                className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                <option value="drop">异常安全拦截（推荐）</option>
                {filterDirection === "inbound" ? (
                  <option value="dispatch">异常时仍放行进 AI</option>
                ) : (
                  <option value="send">异常时照常发出（不推荐）</option>
                )}
              </select>
            </label>
          </div>

          {filterDirection === "inbound" && filterKind === "debounce" ? (
            <label className="block space-y-1">
              <span className="block text-[11px] font-medium text-fg-subtle">
                合批等待窗口（毫秒）
              </span>
              <input
                type="number"
                aria-label="合批等待窗口（毫秒）"
                min={200}
                step={500}
                value={filterDebounceMs}
                onChange={(e) => setFilterDebounceMs(e.target.value)}
                className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              />
            </label>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <label className="space-y-1 sm:col-span-2">
                <span className="block text-[11px] font-medium text-fg-subtle">脚本命令</span>
                <input
                  type="text"
                  aria-label="脚本命令"
                  value={filterCommand}
                  onChange={(e) => setFilterCommand(e.target.value)}
                  placeholder={
                    filterDirection === "outbound"
                      ? "例如：node ./scripts/mask-ip.mjs"
                      : "例如：node ./scripts/sample-30pct.mjs"
                  }
                  className="h-8 w-full rounded-control border border-line bg-surface px-2 font-mono text-xs text-fg placeholder:text-fg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                />
              </label>
              <label className="space-y-1">
                <span className="block text-[11px] font-medium text-fg-subtle">
                  超时（毫秒）
                </span>
                <input
                  type="number"
                  aria-label="超时时间（毫秒）"
                  min={200}
                  step={500}
                  value={filterTimeoutMs}
                  onChange={(e) => setFilterTimeoutMs(e.target.value)}
                  className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                />
              </label>
              <label className="space-y-1 sm:col-span-3">
                <span className="block text-[11px] font-medium text-fg-subtle">
                  命令参数（空格分隔，可选）
                </span>
                <input
                  type="text"
                  aria-label="命令参数"
                  value={filterArgs}
                  onChange={(e) => setFilterArgs(e.target.value)}
                  placeholder="例如：--strict --redact-ip"
                  className="h-8 w-full rounded-control border border-line bg-surface px-2 font-mono text-xs text-fg placeholder:text-fg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                />
              </label>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <span className="text-[11px] text-fg-muted">
              脚本在独立子进程执行，绝不传入任何平台密钥或 Token。
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                variant="secondary"
                size="sm"
                disabled={filterBusy}
                onClick={() => setFilterFormOpen(false)}
              >
                取消
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={
                  busy ||
                  filterBusy ||
                  !filterName.trim() ||
                  ((filterDirection === "outbound" || filterKind === "command") &&
                    !filterCommand.trim())
                }
                onClick={() => void handleSubmitFilterForm()}
              >
                {filterBusy ? "保存中…" : "保存过滤规则"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Subsection 1: Inbound Hook Filters */}
      <div className="space-y-1.5 rounded-lg border border-line/70 bg-surface/60 p-2">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-fg">被动接收脚本（进 AI 前）</span>
            {inboundHookFilters.length > 0 && (
              <Badge tone="info" size="sm">
                {inboundHookFilters.length} 条
              </Badge>
            )}
          </div>
        </div>
        <div className="text-[11px] leading-relaxed text-fg-muted">
          决定群消息是否唤醒 AI，可配防抖合批或自定义脚本（如 30% 概率触发）
        </div>
        {inboundHookFilters.length > 0 ? (
          <div className="space-y-1.5">{inboundHookFilters.map(renderFilterRuleCard)}</div>
        ) : (
          <div className="rounded-md border border-dashed border-line/70 px-2 py-1.5 text-[11px] text-fg-muted">
            暂未配置被动接收脚本；需要把连发消息自动合并后再唤醒 AI，点上方「开启防连发合批 (4秒)」或「+ 新增过滤规则」。
          </div>
        )}
      </div>

      {/* Subsection 2: Outbound Hook Filters */}
      <div className="space-y-1.5 rounded-lg border border-line/70 bg-surface/60 p-2">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-fg">被动发送脚本（发出前）</span>
            {outboundHookFilters.length > 0 && (
              <Badge tone="attention" size="sm">
                {outboundHookFilters.length} 条
              </Badge>
            )}
          </div>
        </div>
        <div className="text-[11px] leading-relaxed text-fg-muted">
          在自动回复发出前拦截或改写内容（如内网 IP 打码、屏蔽内部草稿；脚本异常默认安全拦截不发）
        </div>
        {outboundHookFilters.length > 0 ? (
          <div className="space-y-1.5">{outboundHookFilters.map(renderFilterRuleCard)}</div>
        ) : (
          <div className="rounded-md border border-dashed border-line/70 px-2 py-1.5 text-[11px] text-fg-muted">
            暂未配置被动发送脚本；如需发出前脱敏或拦截草稿，点上方「+ 新增过滤规则」并选择「被动发送（发出前）」。
          </div>
        )}
      </div>

      <div className="text-[11px] leading-relaxed text-fg-muted">
        提示：也可在终端执行{" "}
        <code className="rounded bg-surface px-1 font-mono text-fg">penguin world filter set</code>
        （支持 <code className="font-mono text-fg">--direction inbound|outbound</code> 与{" "}
        <code className="font-mono text-fg">--binding</code>）挂载自定义过滤脚本。
      </div>
    </div>
  );

  const pendingOwnersSection = (
    <>
      {claimSuccessBanner && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="font-semibold text-fg">✅ 已确认可信主人并开启私聊</div>
            <div className="text-[11px] leading-relaxed text-fg-subtle">
              {claimSuccessBanner.summary}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {claimSuccessBanner.sessionId && onOpenSession && (
              <Button
                variant="primary"
                size="sm"
                onClick={() => onOpenSession(claimSuccessBanner.sessionId!)}
              >
                打开私聊对话 →
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setClaimSuccessBanner(null)}
            >
              知道了
            </Button>
          </div>
        </div>
      )}

      {pendingOwners.length > 0 && (
        <div className="space-y-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-semibold text-fg">👋 收到首次打招呼，确认认主</span>
              <Badge tone="attention" size="sm">
                免抄 ID · 一键认主
              </Badge>
            </div>
            {pendingOwners.length > 1 && (
              <span className="text-[11px] text-fg-muted">待确认 {pendingOwners.length} 位</span>
            )}
          </div>
          <div className="space-y-2">
            {pendingOwners.map((claim) => {
              const claimKey = `${claim.platform}:${claim.botId}:${claim.senderId}`;
              const senderDisplay = formatPendingOwnerSender(claim);
              const isClaiming = claimingOwnerKey === claimKey;
              return (
                <div
                  key={claimKey}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface p-2.5"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="text-xs leading-relaxed text-fg">
                      「<span className="font-semibold">{senderDisplay}</span>」刚给「
                      <span className="font-semibold">{claim.botLabel}</span>」
                      <span className="text-fg-muted">（{claim.platformLabel}）</span>
                      发了消息，确认设为本机可信主人并自动开启私聊吗？
                    </div>
                    {claim.firstMessagePreview && (
                      <div className="truncate text-[11px] text-fg-muted">
                        打招呼内容：「{claim.firstMessagePreview}」
                      </div>
                    )}
                  </div>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={busy || isClaiming}
                    onClick={() => void handleClaimOwner(claim)}
                  >
                    {isClaiming ? "正在确认…" : "确认认主并开启私聊"}
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </>
  );

  const pendingQuestionCount = questions.filter((q) => q.status === "pending").length;
  const questionsStripSection =
    questions.length > 0 ? (
      <div className="space-y-2 rounded-xl border border-amber-500/35 bg-amber-500/5 p-2.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-fg">待确认提问</span>
            {pendingQuestionCount > 0 ? (
              <Badge tone="attention" size="sm">
                {pendingQuestionCount} 个待回答
              </Badge>
            ) : (
              <Badge tone="neutral" size="sm">
                {questions.length} 条记录
              </Badge>
            )}
          </div>
          <span className="text-[11px] text-fg-muted">
            电脑端可直接点选回答，群里与电脑端结果实时同步
          </span>
        </div>
        <div className="space-y-1.5">
          {questions.map((q) => {
            const statusMeta = QUESTION_STATUS_META[q.status] ?? QUESTION_STATUS_META.pending;
            const scopeDisplay = scopeLabelByKey.get(q.scopeKey) ?? q.scopeKey;
            const chosenOpt = q.options.find((o) => o.id === q.selectedOptionId);
            const chosenLabel =
              chosenOpt?.label || q.answerText || q.selectedOptionId || "已确认";
            const answeredByLabel = formatQuestionAnsweredBy(q.answeredBy);
            return (
              <div
                key={q.id}
                className="space-y-1.5 rounded-lg border border-line/70 bg-surface px-2.5 py-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <Badge tone={statusMeta.tone} size="sm">
                      {statusMeta.label}
                    </Badge>
                    <Badge tone="neutral" size="sm">
                      {scopeDisplay}
                    </Badge>
                    {q.renderMode && (
                      <Badge tone={q.renderMode === "buttons" ? "info" : "neutral"} size="sm">
                        {q.renderMode === "buttons" ? "原生按钮" : "编号文本"}
                      </Badge>
                    )}
                  </div>
                </div>
                <div className="text-xs font-medium leading-relaxed text-fg">{q.question}</div>
                {q.status === "pending" && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {q.options.map((opt) => (
                      <Button
                        key={opt.id}
                        variant="secondary"
                        size="sm"
                        disabled={busy || answeringQuestionId === q.id}
                        title={opt.description}
                        onClick={() => void handleAnswerQuestion(q, opt)}
                      >
                        {opt.label}
                      </Button>
                    ))}
                  </div>
                )}
                {q.status === "answered" && (
                  <div className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                    ✅ 已选择：{chosenLabel}
                    {answeredByLabel ? `（由 ${answeredByLabel} 回答）` : ""}
                  </div>
                )}
                {q.status === "expired" && (
                  <div className="text-[11px] text-fg-muted">该提问已超时，未收到回答。</div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    ) : null;

  if (overview.bots.length === 0) {
    return (
      <div className="space-y-3">
        {pendingOwnersSection}
        {questionsStripSection}
        {workersStripSection}
        <EmptyState
          title="还没有添加任何聊天机器人"
          description="点下方按钮，按 3 步引导接入 QQ、微信、飞书、Telegram、Discord 或 GitHub，完全不用敲命令。"
          action={
            <Button variant="primary" size="sm" onClick={onOpenWizard}>
              + 添加第一个机器人
            </Button>
          }
        />
        {hookFiltersSection}
        <WorldPlaybookCards />
      </div>
    );
  }

  const historyCount =
    historyData?.count ?? selectedScope?.capabilities.localHistoryCount ?? 0;

  return (
    <div className="space-y-2.5">
      {pendingOwnersSection}
      {questionsStripSection}
      {workersStripSection}
      {/* Compact switcher & fold bar for split-pane comfort */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/80 bg-surface-subtle/40 px-2.5 py-1.5">
        {treeCollapsed ? (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <span className="shrink-0 text-[11px] font-medium text-fg-subtle">当前查看：</span>
            {overview.scopes.length > 0 ? (
              <select
                aria-label="当前查看的群聊或私聊"
                value={selectedScope?.scopeKey ?? ""}
                onChange={(e) => setSelectedScopeKey(e.target.value)}
                className="h-7 min-w-[10rem] flex-1 rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                {overview.scopes.map((s) => {
                  const ghBadge = s.platform === "github" ? getGitHubResourceBadgeMeta(s.scopeKey) : null;
                  return (
                    <option key={s.scopeKey} value={s.scopeKey}>
                      [{getPlatformBadgeMeta(s.platform, s.platformLabel).label}]{" "}
                      {ghBadge ? `[${ghBadge.label}] ` : ""}
                      {formatScopeHeaderTitle(s)}
                      {s.discovered ? "（刚发现 · 待绑定）" : ""}
                    </option>
                  );
                })}
              </select>
            ) : (
              <select
                aria-label="当前查看的机器人"
                value={activeBotKey ?? ""}
                onChange={(e) => setSelectedBotKey(e.target.value)}
                className="h-7 min-w-[10rem] flex-1 rounded-control border border-line bg-surface px-2 text-xs text-fg"
              >
                {overview.bots.map((b) => (
                  <option key={`${b.platform}:${b.botId}`} value={`${b.platform}:${b.botId}`}>
                    [{b.platformLabel}] {b.label}
                  </option>
                ))}
              </select>
            )}
          </div>
        ) : (
          <span className="text-xs font-medium text-fg-subtle">
            全部机器人与群（{overview.bots.length} 个机器人 · {overview.scopes.length} 个对话空间）
          </span>
        )}

        <div className="flex items-center gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setTreeCollapsed((v) => !v)}
          >
            {treeCollapsed ? "展开全部机器人与群" : "收起列表，专心看详情"}
          </Button>
          <Button variant="secondary" size="sm" onClick={onOpenWizard}>
            + 添加机器人
          </Button>
        </div>
      </div>

      {/* Expandable 3-level Bot -> Group -> Topic tree */}
      {!treeCollapsed && (
        <div className="space-y-2">
          {tree.map(({ bot, chats }) => {
            const bKey = `${bot.platform}:${bot.botId}`;
            const botOpen = expandedBots[bKey] ?? true;
            const botDiag =
              localDiagnostics[bKey] ?? overview.diagnosticsByBot?.[bKey] ?? bot.lastDiagnostic;
            const transportBadge = getTransportBadgeMeta(bot);
            const platformBadge = getPlatformBadgeMeta(bot.platform, bot.platformLabel);
            const botGranularity = resolveBotGranularity(bot, overview.accounts);
            return (
              <div key={bKey} className="rounded-xl border border-line bg-surface-subtle/40">
                <button
                  type="button"
                  onClick={() => {
                    setSelectedBotKey(bKey);
                    setExpandedBots((p) => ({ ...p, [bKey]: !botOpen }));
                  }}
                  className="flex w-full flex-wrap items-center justify-between gap-1.5 px-3 py-2 text-left hover:bg-surface-subtle/80"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="shrink-0 text-xs text-fg-muted">{botOpen ? "▾" : "▸"}</span>
                    <Badge tone={platformBadge.tone} size="sm">
                      {platformBadge.label}
                    </Badge>
                    <span className="truncate text-xs font-medium text-fg">{bot.label}</span>
                    {bot.transportState === "connected" && bot.identityLabel && (
                      <span className="truncate text-[11px] text-fg-muted">
                        {bot.identityLabel}
                      </span>
                    )}
                    {bot.autoSession && (
                      <Badge tone="neutral" size="sm">
                        新群自动开对话
                      </Badge>
                    )}
                    <Badge
                      tone={botGranularity === "per_account" ? "info" : "neutral"}
                      size="sm"
                    >
                      {botGranularity === "per_account"
                        ? "🧭 整号单会话 · 原路回发"
                        : "🔒 按群独立会话"}
                    </Badge>
                    {botDiag && (
                      <Badge
                        tone={
                          botDiag.status === "healthy"
                            ? "success"
                            : botDiag.status === "warning"
                              ? "attention"
                              : "danger"
                        }
                        size="sm"
                      >
                        {botDiag.statusLabel}
                      </Badge>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    <Badge tone={transportBadge.tone} size="sm">
                      {transportBadge.label}
                    </Badge>
                    <Badge tone={BOT_TONE[bot.state]} size="sm">
                      {bot.statusLabel}
                    </Badge>
                  </div>
                </button>

                {botOpen && (
                  <div className="space-y-1.5 border-t border-line/70 px-2.5 py-2">
                    <div className="px-1 text-[11px] leading-relaxed text-fg-muted">{bot.hint}</div>
                    {bot.transportState === "error" && bot.lastTransportError && (
                      <div className="rounded-lg border border-red-500/30 bg-red-500/8 px-2 py-1 text-[11px] leading-relaxed text-red-700 break-words dark:text-red-300">
                        连接异常：{bot.lastTransportError}
                      </div>
                    )}

                    {chats.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-line px-2.5 py-2 text-xs text-fg-muted">
                        还没有收到群聊或私聊消息。把机器人拉进群发一句话，那个群就会自动出现在这里！
                      </div>
                    ) : (
                      chats.map((chat) => {
                        const hasTopics = chat.scopes.some((s) =>
                          s.platform === "github"
                            ? Boolean(formatGitHubScopeDisplay(s).itemLabel)
                            : Boolean(s.topicLabel),
                        );
                        const chatOpen = expandedChats[chat.chatKey] ?? true;

                        if (!hasTopics && chat.scopes.length === 1) {
                          const scope = chat.scopes[0]!;
                          return (
                            <ScopeTreeRow
                              key={scope.scopeKey}
                              scope={scope}
                              isolation={resolveScopeIsolation(scope, overview.bindings, overview.scopes)}
                              isPassThrough={isScopePassThrough(scope, overview.bindings)}
                              latestDelivery={deliveriesByScope.get(scope.scopeKey)?.[0]}
                              selected={selectedScope?.scopeKey === scope.scopeKey}
                              onSelect={() => setSelectedScopeKey(scope.scopeKey)}
                            />
                          );
                        }

                        return (
                          <div
                            key={chat.chatKey}
                            className="rounded-lg border border-line/70 bg-surface/60"
                          >
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedChats((p) => ({ ...p, [chat.chatKey]: !chatOpen }))
                              }
                              className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-surface-subtle/60"
                            >
                              <span className="flex min-w-0 items-center gap-1.5 font-medium text-fg">
                                <span className="text-fg-muted">{chatOpen ? "▾" : "▸"}</span>
                                {chat.platform !== "github" && (
                                  <span>{chat.chatKind === "private" ? "私聊" : "群/频道"}</span>
                                )}
                                <span className="truncate">{chat.chatLabel}</span>
                              </span>
                              <Badge tone="neutral" size="sm">
                                {chat.scopes.length} {chat.platform === "github" ? "个讨论" : "个话题"}
                              </Badge>
                            </button>

                            {chatOpen && (
                              <div className="space-y-1 border-t border-line/60 px-2 py-1.5">
                                {chat.scopes.map((scope) => (
                                  <ScopeTreeRow
                                    key={scope.scopeKey}
                                    scope={scope}
                                    isolation={resolveScopeIsolation(scope, overview.bindings, overview.scopes)}
                                    isPassThrough={isScopePassThrough(scope, overview.bindings)}
                                    latestDelivery={deliveriesByScope.get(scope.scopeKey)?.[0]}
                                    nestedTopic
                                    selected={selectedScope?.scopeKey === scope.scopeKey}
                                    onSelect={() => setSelectedScopeKey(scope.scopeKey)}
                                  />
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Fallback bot inspector when bots exist but no group/DM scope has arrived yet */}
      {!selectedScope && activeBot && (() => {
        const activeTransport = getTransportBadgeMeta(activeBot);
        const activePlatformBadge = getPlatformBadgeMeta(
          activeBot.platform,
          activeBot.platformLabel,
        );
        const activeGranularity = resolveBotGranularity(activeBot, overview.accounts);
        const activeTurnProgress = resolveBotTurnProgressMode(activeBot, overview.accounts);
        const activeAccountName =
          activeBot.accountName ??
          overview.accounts.find(
            (a) => a.platform === activeBot.platform && a.botId === activeBot.botId,
          )?.name;
        return (
          <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <Badge tone={activePlatformBadge.tone} size="sm">
                  {activePlatformBadge.label}
                </Badge>
                <span className="truncate text-sm font-medium text-fg">{activeBot.label}</span>
                {activeBot.transportState === "connected" && activeBot.identityLabel && (
                  <span className="truncate text-xs text-fg-muted">{activeBot.identityLabel}</span>
                )}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1">
                <Badge tone={activeTransport.tone} size="sm">
                  {activeTransport.label}
                </Badge>
                <Badge tone={BOT_TONE[activeBot.state]} size="sm">
                  {activeBot.statusLabel}
                </Badge>
              </div>
            </div>
            {onUpdateAccount && (
              <BotGranularityRow
                granularity={activeGranularity}
                accountSessionId={activeBot.accountSessionId}
                busy={busy}
                onChange={(next) => void handleChangeBotGranularity(activeBot, next)}
                onOpenSession={onOpenSession}
              />
            )}
            <BotTurnProgressRow
              mode={activeTurnProgress}
              disabled={!activeAccountName || busy || savingProgressBotKey === activeBotKey}
              onChange={(next) => void handleChangeTurnProgressMode(activeBot, next)}
            />
            {activeBot.transportState === "error" && activeBot.lastTransportError && (
              <Notice tone="danger">{activeBot.lastTransportError}</Notice>
            )}
            <Notice tone="info">
              把机器人拉进任意群聊发一句话，那个群就会自动出现在上方列表里，不用手填复杂的群 ID。
            </Notice>
            <WorldDiagnosticCard
              botLabel={activeBot.label}
              botStatusLabel={activeBot.statusLabel}
              diagnostic={activeDiagnostic}
              testing={testingBotKey === activeBotKey}
              onRunTest={() => void handleTestBot(activeBot)}
            />
          </div>
        );
      })()}

      {/* Selected Scope 4-Tab Inspector */}
      {selectedScope && (
        <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
          {/* Compact Inspector Title Header */}
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                {(() => {
                  const scopePlatformBadge = getPlatformBadgeMeta(
                    selectedScope.platform,
                    selectedScope.platformLabel,
                  );
                  const ghBadge =
                    selectedScope.platform === "github"
                      ? getGitHubResourceBadgeMeta(selectedScope.scopeKey)
                      : null;
                  return (
                    <>
                      <Badge tone={scopePlatformBadge.tone} size="sm">
                        {scopePlatformBadge.label}
                      </Badge>
                      {ghBadge && (
                        <Badge tone={ghBadge.tone} size="sm">
                          {ghBadge.label}
                        </Badge>
                      )}
                    </>
                  );
                })()}
                <span className="min-w-0 break-words text-sm font-medium text-fg">
                  {formatScopeHeaderTitle(selectedScope)}
                </span>
                {selectedScope.discovered && (
                  <Badge tone="attention" variant="solid" size="sm">
                    刚发现 · 待绑定
                  </Badge>
                )}
                {selectedIsolation &&
                  (() => {
                    const isoBadge = formatIsolationBadge(selectedIsolation);
                    return isoBadge ? (
                      <Badge tone={isoBadge.tone} size="sm">
                        {isoBadge.text}
                      </Badge>
                    ) : null;
                  })()}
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
                      void handleStopTurn(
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
                    onClick={() => setStopFeedback(null)}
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
              {/* Real transport supervision status strip + session granularity toggle */}
              {activeBot && (() => {
                const activeTransport = getTransportBadgeMeta(activeBot);
                const activeGranularity = resolveBotGranularity(activeBot, overview.accounts);
                const activeTurnProgress = resolveBotTurnProgressMode(
                  activeBot,
                  overview.accounts,
                );
                const activeAccountName =
                  activeBot.accountName ??
                  overview.accounts.find(
                    (a) => a.platform === activeBot.platform && a.botId === activeBot.botId,
                  )?.name;
                return (
                  <div className="space-y-2">
                    <div className="space-y-1 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="shrink-0 font-medium text-fg-subtle">连接通道</span>
                          <Badge tone={activeTransport.tone} size="sm">
                            {activeTransport.label}
                          </Badge>
                          {activeBot.transportState === "connected" && activeBot.identityLabel && (
                            <span className="truncate text-[11px] font-medium text-fg">
                              {activeBot.identityLabel}
                            </span>
                          )}
                        </div>
                        <span className="shrink-0 text-[11px] text-fg-muted">
                          {activeBot.label}
                        </span>
                      </div>
                      {activeBot.transportState === "error" && activeBot.lastTransportError && (
                        <div className="break-words text-[11px] leading-relaxed text-red-700 dark:text-red-300">
                          {activeBot.lastTransportError}
                        </div>
                      )}
                    </div>
                    {onUpdateAccount && (
                      <BotGranularityRow
                        granularity={activeGranularity}
                        accountSessionId={activeBot.accountSessionId}
                        busy={busy}
                        onChange={(next) => void handleChangeBotGranularity(activeBot, next)}
                        onOpenSession={onOpenSession}
                      />
                    )}
                    <BotTurnProgressRow
                      mode={activeTurnProgress}
                      disabled={!activeAccountName || busy || savingProgressBotKey === activeBotKey}
                      onChange={(next) => void handleChangeTurnProgressMode(activeBot, next)}
                    />
                  </div>
                );
              })()}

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
                <WorldTrustedControllersCard
                  bot={activeBot}
                  accountName={
                    activeBot.accountName ??
                    overview.accounts.find(
                      (a) => a.platform === activeBot.platform && a.botId === activeBot.botId,
                    )?.name
                  }
                  onRefresh={onRefresh}
                />
              )}

              {/* Staged Connection Diagnostic Card */}
              {activeBot && (
                <WorldDiagnosticCard
                  botLabel={activeBot.label}
                  botStatusLabel={activeBot.statusLabel}
                  diagnostic={activeDiagnostic}
                  testing={testingBotKey === activeBotKey}
                  onRunTest={() => void handleTestBot(activeBot)}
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
              {selectedIsolation && (
                <div className="space-y-2 rounded-xl border border-line/80 bg-surface-subtle/40 p-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="text-xs font-semibold text-fg">上下文隔离与跨群共享</span>
                    {(() => {
                      const isoBadge = formatIsolationBadge(selectedIsolation);
                      return isoBadge ? (
                        <Badge tone={isoBadge.tone} size="sm">
                          {isoBadge.text}
                        </Badge>
                      ) : (
                        <Badge tone="neutral" size="sm">
                          未绑定对话
                        </Badge>
                      );
                    })()}
                  </div>
                  <div className="text-[11px] leading-relaxed text-fg-subtle">
                    {selectedIsolation.mode === "shared"
                      ? `🔗 ${formatIsolationBadge(selectedIsolation)?.text.replace(/^🔗\s*/, "") ?? "共享上下文"}：共享后两边互相能看到聊过的内容。如果希望分开记忆，可以一键拆成独立对话。`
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
              )}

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
      )}

      {/* Dual-Direction Hook Filters Block */}
      {hookFiltersSection}

      {/* Hands-on Conversational Playbook Cards */}
      <WorldPlaybookCards
        scope={selectedScope}
        platform={selectedScope?.platform ?? activeBot?.platform}
      />
    </div>
  );
}

function BotTurnProgressRow({
  mode,
  disabled,
  onChange,
}: {
  mode: WorldTurnProgressMode;
  disabled: boolean;
  onChange: (next: WorldTurnProgressMode) => void;
}) {
  const activeMeta =
    TURN_PROGRESS_MODE_OPTIONS.find((o) => o.value === mode) ?? TURN_PROGRESS_MODE_OPTIONS[0]!;
  return (
    <div className="space-y-1.5 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="font-medium text-fg-subtle">任务过程反馈</span>
        <Badge tone={activeMeta.tone} size="sm">
          {activeMeta.shortLabel}
        </Badge>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {TURN_PROGRESS_MODE_OPTIONS.map((opt) => {
          const active = opt.value === mode;
          return (
            <Button
              key={opt.value}
              variant={active ? "primary" : "secondary"}
              size="sm"
              aria-pressed={active}
              disabled={disabled}
              onClick={() => onChange(opt.value)}
            >
              {opt.label}
            </Button>
          );
        })}
      </div>
    </div>
  );
}

function BotGranularityRow({
  granularity,
  accountSessionId,
  busy,
  onChange,
  onOpenSession,
}: {
  granularity: WorldSessionGranularity;
  accountSessionId?: string;
  busy: boolean;
  onChange: (next: WorldSessionGranularity) => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  return (
    <div className="space-y-1.5 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-fg-subtle">对话隔离粒度</span>
          <Badge tone={granularity === "per_account" ? "info" : "neutral"} size="sm">
            {granularity === "per_account" ? "🧭 整号单会话 · 原路回发" : "🔒 按群独立会话"}
          </Badge>
        </div>
        {granularity === "per_account" && accountSessionId && onOpenSession && (
          <Button variant="secondary" size="sm" onClick={() => onOpenSession(accountSessionId)}>
            打开整号共用对话 →
          </Button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          variant={granularity === "per_channel" ? "primary" : "secondary"}
          size="sm"
          disabled={busy || granularity === "per_channel"}
          onClick={() => onChange("per_channel")}
        >
          🔒 按群独立会话
        </Button>
        <Button
          variant={granularity === "per_account" ? "primary" : "secondary"}
          size="sm"
          disabled={busy || granularity === "per_account"}
          onClick={() => onChange("per_account")}
        >
          🧭 整号单会话 · 原路回发
        </Button>
      </div>
    </div>
  );
}

function ScopeTreeRow({
  scope,
  isolation,
  isPassThrough = false,
  latestDelivery,
  selected,
  nestedTopic = false,
  onSelect,
}: {
  scope: WorldScopeNode;
  isolation: WorldScopeIsolationInfo;
  isPassThrough?: boolean;
  latestDelivery?: WorldDeliveryRecord;
  selected: boolean;
  nestedTopic?: boolean;
  onSelect: () => void;
}) {
  const cap = scope.capabilities;
  const deliveryMeta = latestDelivery ? DELIVERY_BADGE_META[latestDelivery.state] : null;
  const compat = scope.compatibility;
  const isoBadge = formatIsolationBadge(isolation);
  const passThrough = Boolean(scope.isPassThrough || isPassThrough);
  const ghDisplay = scope.platform === "github" ? formatGitHubScopeDisplay(scope) : null;
  const ghBadge = ghDisplay?.resourceBadge ?? null;
  const rowTitle = (() => {
    if (ghDisplay) {
      if (nestedTopic) return ghDisplay.itemLabel || ghDisplay.repoDisplay;
      return ghDisplay.itemLabel
        ? `${ghDisplay.repoDisplay} → ${ghDisplay.itemLabel}`
        : ghDisplay.repoDisplay;
    }
    if (nestedTopic) return `# ${scope.topicLabel || "默认话题"}`;
    return `${scope.chatKind === "private" ? "私聊" : "群聊"} · ${scope.chatLabel}`;
  })();
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`w-full rounded-lg border px-2.5 py-2 text-left transition-colors ${
        selected
          ? "border-accent bg-accent/8"
          : scope.discovered
            ? "border-amber-500/40 bg-amber-500/5 hover:bg-amber-500/10"
            : "border-line/70 bg-surface hover:bg-surface-subtle/80"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {ghBadge && (
            <Badge tone={ghBadge.tone} size="sm">
              {ghBadge.label}
            </Badge>
          )}
          <span className="truncate text-xs font-medium text-fg">{rowTitle}</span>
        </div>
        {scope.discovered ? (
          <Badge tone="attention" variant="solid" size="sm">
            刚发现 · 待绑定
          </Badge>
        ) : (
          <span className="shrink-0 text-[11px] text-fg-muted">{scope.statusLabel}</span>
        )}
      </div>

      {scope.discovered && scope.firstMessagePreview && (
        <div className="mt-1 truncate text-[11px] text-fg-subtle">
          最新消息：「{scope.firstMessagePreview}」
        </div>
      )}

      <div className="mt-1.5 flex flex-wrap gap-1">
        {isoBadge && (
          <Badge tone={isoBadge.tone} size="sm">
            {isoBadge.text}
          </Badge>
        )}
        {passThrough && (
          <span title={PASS_THROUGH_TOOLTIP}>
            <Badge tone="info" size="sm">
              🎯 精确直通 (Pass-Through)
            </Badge>
          </span>
        )}
        <Badge tone={cap.observeAll ? "info" : "neutral"} size="sm">
          {cap.observeAll ? "每句都看" : "仅被 @"}
        </Badge>
        <Badge tone={cap.proactiveSend ? "success" : "neutral"} size="sm">
          {cap.proactiveSend ? "可主动发消息" : "回复原消息"}
        </Badge>
        {compat && compat.status !== "compatible" && (
          <Badge tone={COMPATIBILITY_BADGE_META[compat.status].tone} size="sm">
            {COMPATIBILITY_BADGE_META[compat.status].label}
          </Badge>
        )}
        {deliveryMeta && (
          <Badge tone={deliveryMeta.tone} size="sm">
            {deliveryMeta.label}
          </Badge>
        )}
      </div>
    </button>
  );
}
