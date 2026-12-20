/**
 * Compact Split-Pane Bot & Group Workbench ("我的机器人与群"):
 * - Layout orchestrator composing extracted Worker, Questions, Filters, Bot Settings,
 *   and Selected Scope Detail subcomponents.
 * - Collapsible 3-level tree / single-row dropdown switcher for tight bottom split-pane docks.
 */
import { useEffect, useMemo, useState } from "react";
import { Badge, Button, EmptyState, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import type {
  WorldBotInfo,
  WorldDeliveryRecord,
  WorldDiagnosticResult,
  WorldOverviewResponse,
  WorldPendingOwnerClaim,
  WorldPlatform,
  WorldScopeIsolationInfo,
  WorldScopeNode,
} from "../../world-vocabulary";
import {
  COMPATIBILITY_BADGE_META,
  DELIVERY_BADGE_META,
  friendlyWorldError,
  getGitHubResourceBadgeMeta,
  getTransportBadgeMeta,
  stopWorldScopeTurn,
  testWorldAccountConnection,
  WORLD_PLATFORM_META,
  type ClaimWorldFirstOwnerResponse,
  type CreateWorldAccountPayload,
  type CreateWorldBindingPayload,
  type UpsertWorldFilterInput,
} from "./world-api";
import {
  BOT_TONE,
  getPlatformBadgeMeta,
  resolveBotGranularity,
  WorldBotFallbackCard,
  WorldPendingOwnersBanner,
} from "./world-bot-settings-bar";
import { WorldFiltersPanel } from "./world-filters-panel";
import { WorldPlaybookCards } from "./world-playbook-cards";
import { WorldQuestionsStrip } from "./world-questions-strip";
import {
  formatGitHubScopeDisplay,
  formatIsolationBadge,
  formatScopeHeaderTitle,
  isScopePassThrough,
  PASS_THROUGH_TOOLTIP,
  resolveScopeIsolation,
  WorldScopeDetailCard,
} from "./world-scope-detail-card";
import { WorldWorkerStrip } from "./world-worker-strip";

interface ChatGroup {
  chatKey: string;
  chatLabel: string;
  chatKind: "private" | "group";
  platform: WorldPlatform;
  scopes: WorldScopeNode[];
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
  const [expandedBots, setExpandedBots] = useState<Record<string, boolean>>({});
  const [expandedChats, setExpandedChats] = useState<Record<string, boolean>>({});
  const [selectedScopeKey, setSelectedScopeKey] = useState<string | null>(
    overview.scopes[0]?.scopeKey ?? null,
  );
  const [selectedBotKey, setSelectedBotKey] = useState<string | null>(
    overview.bots[0] ? `${overview.bots[0].platform}:${overview.bots[0].botId}` : null,
  );
  const [testingBotKey, setTestingBotKey] = useState<string | null>(null);
  const [localDiagnostics, setLocalDiagnostics] = useState<Record<string, WorldDiagnosticResult>>(
    {},
  );
  const [stoppingKey, setStoppingKey] = useState<string | null>(null);
  const [stopFeedback, setStopFeedback] = useState<{ scopeKey: string; summary: string } | null>(
    null,
  );

  const pendingOwners = overview.pendingOwners ?? [];
  const workers = overview.workers ?? [];
  const hookFilters = overview.filters ?? [];
  const questions = overview.questions ?? [];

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

  const pendingOwnersSection = (
    <WorldPendingOwnersBanner
      pendingOwners={pendingOwners}
      busy={busy}
      onClaimFirstOwner={onClaimFirstOwner}
      onOpenSession={onOpenSession}
      onRefresh={onRefresh}
    />
  );

  const questionsStripSection = (
    <WorldQuestionsStrip
      questions={questions}
      scopeLabelByKey={scopeLabelByKey}
      busy={busy}
      onRefresh={onRefresh}
    />
  );

  const workersStripSection = (
    <WorldWorkerStrip
      workers={workers}
      activeWorkerCount={overview.runtime?.activeWorkerCount}
      maxConcurrentWorkers={overview.runtime?.maxConcurrentWorkers}
      queuedDispatchCount={overview.runtime?.queuedDispatchCount}
      busy={busy}
      stoppingKey={stoppingKey}
      onStopTurn={handleStopTurn}
      onOpenSession={onOpenSession}
    />
  );

  const hookFiltersSection = (
    <WorldFiltersPanel
      filters={hookFilters}
      bindings={overview.bindings}
      selectedScopeKey={selectedScope?.scopeKey ?? null}
      busy={busy}
      onUpsertFilter={onUpsertFilter}
      onDeleteFilter={onDeleteFilter}
      onRefresh={onRefresh}
    />
  );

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
                  const ghBadge =
                    s.platform === "github" ? getGitHubResourceBadgeMeta(s.scopeKey) : null;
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
          <Button variant="secondary" size="sm" onClick={() => setTreeCollapsed((v) => !v)}>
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
                              isolation={resolveScopeIsolation(
                                scope,
                                overview.bindings,
                                overview.scopes,
                              )}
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
                                {chat.scopes.length}{" "}
                                {chat.platform === "github" ? "个讨论" : "个话题"}
                              </Badge>
                            </button>

                            {chatOpen && (
                              <div className="space-y-1 border-t border-line/60 px-2 py-1.5">
                                {chat.scopes.map((scope) => (
                                  <ScopeTreeRow
                                    key={scope.scopeKey}
                                    scope={scope}
                                    isolation={resolveScopeIsolation(
                                      scope,
                                      overview.bindings,
                                      overview.scopes,
                                    )}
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
      {!selectedScope && activeBot && (
        <WorldBotFallbackCard
          bot={activeBot}
          accounts={overview.accounts}
          diagnostic={activeDiagnostic}
          testing={testingBotKey === activeBotKey}
          busy={busy}
          onUpdateAccount={onUpdateAccount}
          onOpenSession={onOpenSession}
          onRefresh={onRefresh}
          onTestBot={handleTestBot}
        />
      )}

      {/* Selected Scope 4-Tab Inspector */}
      {selectedScope && (
        <WorldScopeDetailCard
          selectedScope={selectedScope}
          overview={overview}
          activeBot={activeBot}
          activeDiagnostic={activeDiagnostic}
          testingActiveBot={testingBotKey === activeBotKey}
          currentSessionId={currentSessionId}
          availableSessions={availableSessions}
          selectedDeliveries={selectedDeliveries}
          busy={busy}
          stoppingKey={stoppingKey}
          stopFeedback={stopFeedback}
          onDismissStopFeedback={() => setStopFeedback(null)}
          onStopTurn={handleStopTurn}
          onTestBot={handleTestBot}
          onBindSession={onBindSession}
          onCreateSessionAndBind={onCreateSessionAndBind}
          onUpdateAccount={onUpdateAccount}
          onSplitIndependent={onSplitIndependent}
          onRequestCrossGroupShare={onRequestCrossGroupShare}
          onOpenSession={onOpenSession}
          onRefresh={onRefresh}
        />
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
