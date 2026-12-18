/**
 * World Resource Tree View:
 * Expandable 3-level hierarchy: Bot Account -> Group / Channel / DM -> Topic (Thread).
 * Each node shows plain Chinese capability badges (仅 @ / 全量观察 / 可主动发送 / 本地历史开关).
 * Selecting a node opens its authorized local message history viewer, one-click purge,
 * and one-click "关联已有会话" or "新建会话并关联" actions.
 */
import { useEffect, useMemo, useState } from "react";
import {
  Badge,
  Button,
  EmptyState,
  Notice,
  Skeleton,
  Switch,
  toastError,
  toastSuccess,
} from "@prismshadow/penguin-ui";
import type {
  WorldBotInfo,
  WorldDeliveryRecord,
  WorldOverviewResponse,
  WorldScopeMessagesResponse,
  WorldScopeNode,
} from "../../world-vocabulary";
import {
  COMPATIBILITY_BADGE_META,
  DELIVERY_BADGE_META,
  friendlyWorldError,
  getScopeMessages,
  purgeScopeMessages,
  setScopeHistoryPolicy,
  type CreateWorldBindingPayload,
} from "./world-api";

interface ChatGroup {
  chatKey: string;
  chatLabel: string;
  chatKind: "private" | "group";
  scopes: WorldScopeNode[];
}

const BOT_TONE = {
  connected: "success",
  configured: "info",
  disconnected: "neutral",
  attention: "attention",
} as const;

export function WorldTreeView({
  overview,
  currentSessionId,
  availableSessions,
  busy,
  onBindSession,
  onCreateSessionAndBind,
  onRefresh,
  onOpenWizard,
}: {
  overview: WorldOverviewResponse;
  currentSessionId: string;
  availableSessions: ReadonlyArray<{ sessionId: string; title?: string | null }>;
  busy: boolean;
  onBindSession: (payload: CreateWorldBindingPayload) => Promise<void>;
  onCreateSessionAndBind: (scope: WorldScopeNode) => Promise<void>;
  onRefresh: () => Promise<void>;
  onOpenWizard: () => void;
}) {
  const [expandedBots, setExpandedBots] = useState<Record<string, boolean>>({});
  const [expandedChats, setExpandedChats] = useState<Record<string, boolean>>({});
  const [selectedScopeKey, setSelectedScopeKey] = useState<string | null>(
    overview.scopes[0]?.scopeKey ?? null,
  );
  const [targetSessionId, setTargetSessionId] = useState<string>(currentSessionId);
  const [historyData, setHistoryData] = useState<WorldScopeMessagesResponse | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyBusy, setHistoryBusy] = useState(false);

  const selectedScope = useMemo(
    () => overview.scopes.find((s) => s.scopeKey === selectedScopeKey) ?? overview.scopes[0] ?? null,
    [overview.scopes, selectedScopeKey],
  );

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

  // Group scopes under (bot -> chat -> optional topics).
  const tree = useMemo(() => {
    return overview.bots.map((bot) => {
      const botScopes = overview.scopes.filter(
        (s) => s.platform === bot.platform && s.botId === bot.botId,
      );
      const chatMap = new Map<string, ChatGroup>();
      for (const s of botScopes) {
        const chatKey = `${bot.platform}:${bot.botId}:${s.chatKind}:${s.chatLabel}`;
        let group = chatMap.get(chatKey);
        if (!group) {
          group = { chatKey, chatLabel: s.chatLabel, chatKind: s.chatKind, scopes: [] };
          chatMap.set(chatKey, group);
        }
        group.scopes.push(s);
      }
      return { bot, chats: [...chatMap.values()] };
    });
  }, [overview.bots, overview.scopes]);

  const toggleHistory = async (scope: WorldScopeNode, retain: boolean) => {
    setHistoryBusy(true);
    try {
      await setScopeHistoryPolicy(scope.scopeKey, { retain });
      toastSuccess(retain ? "已为该空间开启本机局部历史" : "已关闭该空间的本机历史记录");
      await onRefresh();
      const refreshed = await getScopeMessages(scope.scopeKey, { limit: 30 });
      setHistoryData(refreshed);
    } catch (err) {
      toastError(friendlyWorldError(err, "更新本机历史设置失败，请稍后重试。"));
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
      toastError(friendlyWorldError(err, "清空本机记录失败，请稍后重试。"));
    } finally {
      setHistoryBusy(false);
    }
  };

  const handleAttachExisting = async (scope: WorldScopeNode) => {
    const sid = targetSessionId || currentSessionId;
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

  if (overview.bots.length === 0) {
    return (
      <div className="space-y-3">
        <EmptyState
          title="还没有接入任何聊天机器人"
          description="点击下方按钮，按向导 1 分钟接入 QQ、飞书、Telegram 或 Discord，无需输入命令行。"
          action={
            <Button variant="primary" size="sm" onClick={onOpenWizard}>
              前往多平台接入向导
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* Level 1-3 Tree */}
      <div className="space-y-2">
        {tree.map(({ bot, chats }) => {
          const bKey = `${bot.platform}:${bot.botId}`;
          const botOpen = expandedBots[bKey] ?? true;
          return (
            <div key={bKey} className="rounded-xl border border-line bg-surface-subtle/40">
              <button
                type="button"
                onClick={() => setExpandedBots((p) => ({ ...p, [bKey]: !botOpen }))}
                className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-surface-subtle/80"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="text-xs text-fg-muted">{botOpen ? "▾" : "▸"}</span>
                  <Badge tone="info" size="sm">
                    {bot.platformLabel}
                  </Badge>
                  <span className="truncate text-xs font-medium text-fg">{bot.label}</span>
                  {bot.autoSession && (
                    <Badge tone="neutral" size="sm">
                      自动建会话
                    </Badge>
                  )}
                </div>
                <Badge tone={BOT_TONE[bot.state]} size="sm">
                  {bot.statusLabel}
                </Badge>
              </button>

              {botOpen && (
                <div className="space-y-1.5 border-t border-line/70 px-2.5 py-2">
                  <div className="px-1 text-[11px] leading-relaxed text-fg-muted">{bot.hint}</div>

                  {chats.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-line px-2.5 py-2 text-xs text-fg-muted">
                      暂未发现群聊或私聊空间；在对应平台向机器人发一条消息，或前往「会话与整号」手动挂载。
                    </div>
                  ) : (
                    chats.map((chat) => {
                      const hasTopics = chat.scopes.some((s) => Boolean(s.topicLabel));
                      const chatOpen = expandedChats[chat.chatKey] ?? true;

                      if (!hasTopics && chat.scopes.length === 1) {
                        const scope = chat.scopes[0]!;
                        return (
                          <ScopeTreeRow
                            key={scope.scopeKey}
                            scope={scope}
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
                              <span>{chat.chatKind === "private" ? "私聊" : "群/频道"}</span>
                              <span className="truncate">{chat.chatLabel}</span>
                            </span>
                            <Badge tone="neutral" size="sm">
                              {chat.scopes.length} 个话题
                            </Badge>
                          </button>

                          {chatOpen && (
                            <div className="space-y-1 border-t border-line/60 px-2 py-1.5">
                                {chat.scopes.map((scope) => (
                                  <ScopeTreeRow
                                    key={scope.scopeKey}
                                    scope={scope}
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

      {/* Selected Scope Inspector */}
      {selectedScope && (
        <div className="space-y-3 rounded-xl border border-line bg-surface p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge tone="info" size="sm">
                  {selectedScope.platformLabel}
                </Badge>
                <span className="text-sm font-medium text-fg">
                  {selectedScope.chatLabel}
                  {selectedScope.topicLabel ? ` / ${selectedScope.topicLabel}` : ""}
                </span>
              </div>
              <div className="mt-1 text-[11px] text-fg-muted">{selectedScope.hint}</div>
            </div>
            <Badge
              tone={selectedScope.boundSessionIds.length > 0 ? "success" : "neutral"}
              size="sm"
            >
              已关联 {selectedScope.boundSessionIds.length} 个会话
            </Badge>
          </div>

          {/* Compatibility Advisory (if degraded or incompatible) */}
          {selectedScope.compatibility && selectedScope.compatibility.status !== "compatible" && (
            <Notice
              tone={selectedScope.compatibility.status === "incompatible" ? "danger" : "attention"}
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

          {/* Recent Delivery State Machine & Pre-Send Check Status */}
          {selectedDeliveries.length > 0 && (
            <div className="space-y-1.5 rounded-lg border border-line/70 bg-surface-subtle/40 p-2.5">
              <div className="text-xs font-medium text-fg">最近投递状态与发送前复核</div>
              <div className="space-y-1.5">
                {selectedDeliveries.slice(0, 5).map((d) => {
                  const meta = DELIVERY_BADGE_META[d.state];
                  return (
                    <div
                      key={d.id}
                      className="rounded-md border border-line/60 bg-surface px-2 py-1.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <Badge tone={meta.tone} size="sm">
                          {meta.label}
                        </Badge>
                        <span className="text-[11px] text-fg-muted">
                          {new Date(d.updatedAt).toLocaleTimeString()}
                        </span>
                      </div>
                      <div className="mt-1 text-[11px] leading-relaxed text-fg-subtle">
                        {d.reason}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Session Mount Actions */}
          <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/40 p-2.5">
            <div className="text-xs font-medium text-fg">会话关联</div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={targetSessionId}
                onChange={(e) => setTargetSessionId(e.target.value)}
                className="h-8 min-w-[10rem] flex-1 rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                <option value={currentSessionId}>当前打开的会话</option>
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
                关联已有会话
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={busy}
                onClick={() => void onCreateSessionAndBind(selectedScope)}
              >
                新建会话并关联
              </Button>
            </div>
          </div>

          {/* Local History Section */}
          <div className="space-y-2 rounded-lg border border-line/70 bg-surface-subtle/40 p-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-medium text-fg">本机消息历史（按空间授权）</div>
                <div className="text-[11px] text-fg-muted">
                  仅保存在本机数据库，属于局部记录，并非平台全量历史。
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
                  disabled={historyBusy || (historyData?.messages.length ?? 0) === 0}
                  onClick={() => void handlePurge(selectedScope)}
                >
                  清空本地记录
                </Button>
              </div>
            </div>

            {historyLoading ? (
              <Skeleton className="h-16 w-full" />
            ) : !selectedScope.capabilities.localHistoryEnabled ? (
              <Notice tone="info">
                当前空间的本机历史已关闭，系统不会向磁盘写入任何聊天记录。打开右侧开关后才会记录后续消息。
              </Notice>
            ) : !historyData || historyData.messages.length === 0 ? (
              <div className="rounded-lg border border-dashed border-line bg-surface px-3 py-3 text-center text-xs text-fg-muted">
                已授权本机记录，暂未收到新消息。
              </div>
            ) : (
              <div className="max-h-48 space-y-1.5 overflow-y-auto rounded-lg border border-line/60 bg-surface p-2">
                {historyData.messages.map((m) => (
                  <div
                    key={m.id}
                    className="rounded-md bg-surface-subtle/60 px-2 py-1.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] text-fg-muted">
                      <span className="font-medium text-fg-subtle">
                        {m.direction === "outbound" ? "机器人回复" : (m.senderLabel || "成员")}
                      </span>
                      <span>{new Date(m.createdAtMs).toLocaleTimeString()}</span>
                    </div>
                    <div className="mt-0.5 whitespace-pre-wrap break-words text-fg">{m.body}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ScopeTreeRow({
  scope,
  latestDelivery,
  selected,
  nestedTopic = false,
  onSelect,
}: {
  scope: WorldScopeNode;
  latestDelivery?: WorldDeliveryRecord;
  selected: boolean;
  nestedTopic?: boolean;
  onSelect: () => void;
}) {
  const cap = scope.capabilities;
  const deliveryMeta = latestDelivery ? DELIVERY_BADGE_META[latestDelivery.state] : null;
  const compat = scope.compatibility;
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`w-full rounded-lg border px-2.5 py-2 text-left transition-colors ${
        selected
          ? "border-accent bg-accent/8"
          : "border-line/70 bg-surface hover:bg-surface-subtle/80"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="truncate text-xs font-medium text-fg">
          {nestedTopic
            ? `# ${scope.topicLabel || "默认话题"}`
            : `${scope.chatKind === "private" ? "私聊" : "群聊"} · ${scope.chatLabel}`}
        </span>
        <span className="text-[11px] text-fg-muted">{scope.statusLabel}</span>
      </div>
      <div className="mt-1.5 flex flex-wrap gap-1">
        <Badge tone={cap.observeAll ? "info" : "neutral"} size="sm">
          {cap.observeAll ? "全量观察" : "仅 @"}
        </Badge>
        <Badge tone={cap.proactiveSend ? "success" : "neutral"} size="sm">
          {cap.proactiveSend ? "可主动发送" : "被动回复"}
        </Badge>
        <Badge tone={cap.localHistoryEnabled ? "info" : "neutral"} size="sm">
          {cap.localHistoryEnabled
            ? `本地历史已开 (${cap.localHistoryCount})`
            : "本地历史未开"}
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
