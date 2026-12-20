/**
 * Plain-Chinese Reply Rules View ("回复规则"):
 * - Everyday explanations & examples for every wakeup / delivery / cadence option.
 * - One-click "打开对话 →" jump button on each binding card.
 * - Raw `scopeKey` tucked cleanly inside a collapsed "技术详情" disclosure.
 * - Whole-account auto-session rule cards for assigning an entire bot to an Agent.
 */
import { useMemo, useState } from "react";
import {
  Badge,
  Button,
  EmptyState,
  FieldLabel,
  Input,
  Notice,
  Segmented,
  Switch,
} from "@prismshadow/penguin-ui";
import type {
  WorldAccountRecord,
  WorldBackMode,
  WorldBindingRecord,
  WorldChatKind,
  WorldEmitMode,
  WorldGroupJoinPolicy,
  WorldOverviewResponse,
  WorldPlatform,
  WorldScopeIsolationInfo,
  WorldSessionGranularity,
} from "../../world-vocabulary";
import {
  COMPATIBILITY_BADGE_META,
  DELIVERY_BADGE_META,
  getGitHubResourceBadgeMeta,
  type CreateWorldAccountPayload,
  type CreateWorldBindingPayload,
  type PatchWorldBindingPayload,
} from "./world-api";

type InboundTriggerChoice = "observe" | "mention" | "all";

const PLATFORM_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub 代码仓",
};

const TRIGGER_HELP: Readonly<Record<InboundTriggerChoice, string>> = {
  observe: "群里消息只看不插嘴；开启「保存本机记录」后会静默留存群聊背景，等你随时来问。",
  mention: "推荐：群里有人 @ 机器人才自动回复；若平台开通了全量消息且开启本机记录，普通群消息仍会静默留存。",
  all: "群里每一句话都会自动唤醒 AI 回复，适合 1 对 1 私聊或专属小群。",
};

const BACK_HELP: Readonly<Record<WorldBackMode, string>> = {
  off: "群消息触发的回答只留在电脑对话里，不自动发回群里。",
  reply: "推荐：引用群友原消息回复，仅针对群里发来的消息，不影响你在电脑里自己和 AI 聊天。",
  send: "把群消息触发的回答作为一条新消息发到群里（不会自动发你电脑端私聊，除非下方开启「播报模式」）。",
};

const EMIT_HELP: Readonly<Record<WorldEmitMode, string>> = {
  final: "等 AI 彻底想好、写完完整回答再一次发出去（最省心）。",
  each: "AI 每思考出一段就立刻发一条，适合长任务实时播报。",
};

const PLATFORM_CHAT_ID_PLACEHOLDERS: Readonly<Record<WorldPlatform, string>> = {
  qq: "例如：3E5D8A1F...（group_openid / user_openid，留空仅限本地模拟）",
  feishu: "例如：oc_a1b2c3d4...（飞书群 chat_id，留空仅限本地模拟）",
  telegram: "例如：-1001234567890（Telegram chat_id，留空仅限本地模拟）",
  discord: "例如：123456789012345678（频道 ID，留空仅限本地模拟）",
  wechat: "例如：微信号/对端标识（留空仅限本地模拟）",
  github: "例如：SXP-Simon/world-sandbox-test（owner/repo 代码仓标识）",
};

function extractChatIdFromScopeKey(scopeKey: string): string {
  const parts = scopeKey.split("/");
  if (parts[0] === "github" && parts[2] === "repo" && parts[3] && parts[4]) {
    return `${parts[3]}/${parts[4]}`;
  }
  return parts[3] ?? "";
}

function triggerChoiceOf(b: WorldBindingRecord): InboundTriggerChoice {
  if (b.observe && b.on === "off") return "observe";
  if (b.on === "all") return "all";
  return "mention";
}

function resolveBindingIsolation(
  b: WorldBindingRecord,
  allBindings: readonly WorldBindingRecord[],
): WorldScopeIsolationInfo {
  if (b.isolation) return b.isolation;
  const peers = allBindings.filter(
    (other) => other.scopeKey !== b.scopeKey && other.sessionId === b.sessionId,
  );
  if (peers.length > 0) {
    const seen = new Set<string>();
    const sharedWith: WorldScopeIsolationInfo["sharedWith"] = [];
    for (const p of peers) {
      if (seen.has(p.scopeKey)) continue;
      seen.add(p.scopeKey);
      sharedWith.push({
        scopeKey: p.scopeKey,
        chatLabel: p.chatLabel,
        ...(p.topicLabel ? { topicLabel: p.topicLabel } : {}),
        platformLabel: PLATFORM_LABELS[p.platform] ?? p.platform,
      });
    }
    return {
      mode: "shared",
      label: `与 ${sharedWith.length} 个群共享上下文`,
      summary: "共享后两边互相能看到聊过的内容，如需分开记忆可一键拆成独立对话。",
      sharedWith,
    };
  }
  return {
    mode: "independent",
    label: "独立对话（不串群）",
    summary: "这个群拥有独立 AI 记忆，不与其他群串台。",
    sharedWith: [],
  };
}

export function WorldBindingsView({
  overview,
  sessionId,
  availableSessions = [],
  agents,
  defaultAgentId,
  busy,
  onCreateBinding,
  onPatchBinding,
  onDeleteBinding,
  onCreateAccount,
  onDeleteAccount,
  onSplitIndependent,
  onOpenSession,
}: {
  overview: WorldOverviewResponse;
  sessionId: string;
  availableSessions?: ReadonlyArray<{ sessionId: string; title?: string | null }>;
  agents: ReadonlyArray<{ agentId: string; name?: string | null }>;
  defaultAgentId: string;
  busy: boolean;
  onCreateBinding: (payload: CreateWorldBindingPayload) => Promise<void>;
  onPatchBinding: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
  onDeleteBinding: (name: string) => Promise<void>;
  onCreateAccount: (payload: CreateWorldAccountPayload) => Promise<void>;
  onDeleteAccount: (name: string) => Promise<void>;
  onSplitIndependent?: (scopeKey: string) => Promise<unknown>;
  onOpenSession?: (sessionId: string) => void;
}) {
  const [showAllSessions, setShowAllSessions] = useState(false);
  const sessionBindings = overview.bindings.filter((b) => b.sessionId === sessionId);
  const otherBindingsCount = overview.bindings.length - sessionBindings.length;
  const visibleBindings = showAllSessions ? overview.bindings : sessionBindings;

  const sessionTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of availableSessions) {
      if (s.title) map.set(s.sessionId, s.title);
    }
    return map;
  }, [availableSessions]);

  // Quick-add Scope binding form
  const [addingScope, setAddingScope] = useState(false);
  const [selectedDiscoveredKey, setSelectedDiscoveredKey] = useState("");
  const [newPlatform, setNewPlatform] = useState<WorldPlatform>("qq");
  const [newBotId, setNewBotId] = useState(overview.bots[0]?.botId ?? "");
  const [newChatKind, setNewChatKind] = useState<WorldChatKind>("group");
  const [newChatLabel, setNewChatLabel] = useState("");
  const [newChatId, setNewChatId] = useState("");
  const [newTopicLabel, setNewTopicLabel] = useState("");

  // Inline friendly display-name rename (never mutates underlying platform scopeKey / openid)
  const [renamingName, setRenamingName] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const pickableScopes = useMemo(() => {
    const map = new Map<
      string,
      {
        scopeKey: string;
        platform: WorldPlatform;
        botId: string;
        chatKind: WorldChatKind;
        chatLabel: string;
        topicLabel?: string;
        discovered: boolean;
      }
    >();
    for (const d of overview.discoveredScopes ?? []) {
      map.set(d.scopeKey, {
        scopeKey: d.scopeKey,
        platform: d.platform,
        botId: d.botId,
        chatKind: d.chatKind,
        chatLabel: d.chatLabel,
        ...(d.topicLabel ? { topicLabel: d.topicLabel } : {}),
        discovered: true,
      });
    }
    for (const s of overview.scopes) {
      if (!map.has(s.scopeKey)) {
        map.set(s.scopeKey, {
          scopeKey: s.scopeKey,
          platform: s.platform,
          botId: s.botId,
          chatKind: s.chatKind,
          chatLabel: s.chatLabel,
          ...(s.topicLabel ? { topicLabel: s.topicLabel } : {}),
          discovered: Boolean(s.discovered),
        });
      }
    }
    return [...map.values()];
  }, [overview.discoveredScopes, overview.scopes]);

  const handleSelectPickableScope = (scopeKey: string) => {
    setSelectedDiscoveredKey(scopeKey);
    const chosen = pickableScopes.find((s) => s.scopeKey === scopeKey);
    if (!chosen) return;
    setNewPlatform(chosen.platform);
    setNewBotId(chosen.botId);
    setNewChatKind(chosen.chatKind);
    setNewChatLabel(chosen.chatLabel);
    setNewChatId(extractChatIdFromScopeKey(chosen.scopeKey));
    setNewTopicLabel(chosen.topicLabel ?? "");
  };

  // Quick-add Agent account auto-session form
  const [addingAccount, setAddingAccount] = useState(false);
  const [accPlatform, setAccPlatform] = useState<WorldPlatform>("feishu");
  const [accBotId, setAccBotId] = useState("");
  const [accBotLabel, setAccBotLabel] = useState("");
  const [accAgentId, setAccAgentId] = useState(defaultAgentId || agents[0]?.agentId || "default_agent");
  const [accAutoSession, setAccAutoSession] = useState(true);
  const [accGroupJoinPolicy, setAccGroupJoinPolicy] =
    useState<WorldGroupJoinPolicy>("discover_only");
  const [accGranularity, setAccGranularity] = useState<WorldSessionGranularity>("per_channel");

  const handleAddBinding = async () => {
    const label = newChatLabel.trim();
    const botId = newBotId.trim() || "default";
    if (!label) return;
    const topic = newTopicLabel.trim();
    const explicitChatId = newChatId.trim();
    const chatSegment = explicitChatId || label.replace(/\s+/g, "-");
    const chosenExisting = pickableScopes.find((s) => s.scopeKey === selectedDiscoveredKey);
    const scopeKey =
      chosenExisting &&
      chosenExisting.platform === newPlatform &&
      chosenExisting.botId === botId &&
      chosenExisting.chatKind === newChatKind &&
      (explicitChatId === "" || explicitChatId === extractChatIdFromScopeKey(chosenExisting.scopeKey)) &&
      topic === (chosenExisting.topicLabel ?? "")
        ? chosenExisting.scopeKey
        : newPlatform === "github"
          ? topic
            ? /^\d+$/.test(topic.replace(/^#/, ""))
              ? `github/${botId}/repo/${chatSegment}/issue/${topic.replace(/^#/, "")}`
              : `github/${botId}/repo/${chatSegment}/topic/${topic.replace(/\s+/g, "-")}`
            : `github/${botId}/repo/${chatSegment}`
          : topic
            ? `${newPlatform}/${botId}/${newChatKind}/${chatSegment}/topic/${topic.replace(/\s+/g, "-")}`
            : `${newPlatform}/${botId}/${newChatKind}/${chatSegment}`;

    await onCreateBinding({
      scopeKey,
      sessionId,
      botId,
      platform: newPlatform,
      chatKind: newChatKind,
      chatLabel: label,
      ...(topic ? { topicLabel: topic } : {}),
      on: "mention",
      observe: false,
      back: newPlatform === "qq" ? "reply" : "send",
      emit: "final",
      split: false,
      markdown: true,
      retainHistory: false,
    });
    setSelectedDiscoveredKey("");
    setNewChatLabel("");
    setNewChatId("");
    setNewTopicLabel("");
    setAddingScope(false);
  };

  const handleSaveRename = async (bindingName: string) => {
    const nextLabel = renameDraft.trim();
    if (!nextLabel) {
      setRenamingName(null);
      return;
    }
    await onPatchBinding(bindingName, { chatLabel: nextLabel });
    setRenamingName(null);
    setRenameDraft("");
  };

  const handleAddAccount = async () => {
    const botId = accBotId.trim();
    const agentId = accAgentId.trim();
    if (!botId || !agentId) return;
    await onCreateAccount({
      platform: accPlatform,
      botId,
      botLabel: accBotLabel.trim() || `${PLATFORM_LABELS[accPlatform]} 机器人 (${botId})`,
      agentId,
      autoSession: accAutoSession,
      sessionGranularity: accGranularity,
      groupJoinPolicy: accGroupJoinPolicy,
      defaultOn: "mention",
      defaultBack: accPlatform === "qq" ? "reply" : "send",
      retainHistory: false,
      enabled: true,
      config: { sessionGranularity: accGranularity, groupJoinPolicy: accGroupJoinPolicy },
    });
    setAccBotId("");
    setAccBotLabel("");
    setAddingAccount(false);
  };

  const handleTriggerChange = (b: WorldBindingRecord, choice: InboundTriggerChoice) => {
    if (choice === "observe") {
      void onPatchBinding(b.name, { on: "off", observe: true });
    } else if (choice === "mention") {
      void onPatchBinding(b.name, { on: "mention", observe: false });
    } else {
      void onPatchBinding(b.name, { on: "all", observe: true });
    }
  };

  return (
    <div className="space-y-4">
      {/* Section 1: Per-group reply rules */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-xs font-semibold text-fg">群聊与私聊的回复规则</div>
            <div className="text-[11px] text-fg-muted">
              决定被动收/发（通过绑定挂在对话两端，可挂脚本）；主动看/发（无需绑定，随时按需操作）不受此限制。
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {otherBindingsCount > 0 && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setShowAllSessions((v) => !v)}
              >
                {showAllSessions
                  ? "只看当前对话"
                  : `查看全部规则（含其他对话 ${otherBindingsCount} 条）`}
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setAddingScope((v) => !v)}
            >
              {addingScope ? "收起表单" : "+ 手动加一条规则"}
            </Button>
          </div>
        </div>

        {addingScope && (
          <div className="space-y-2.5 rounded-xl border border-line bg-surface-subtle/50 p-3">
            <Notice tone="info">
              <span className="font-medium">不用手动查群 ID / openid：</span>
              先在手机里私聊机器人或在群里 @ 它发一句话，这个群就会自动出现在下方列表里供你点选（QQ 机器人还会自动尝试读取真实群名）。
            </Notice>

            {pickableScopes.length > 0 && (
              <div className="space-y-1">
                <FieldLabel>从已发现的群 / 私聊一键选择（推荐）</FieldLabel>
                <select
                  aria-label="从已发现的群或私聊一键选择"
                  value={selectedDiscoveredKey}
                  onChange={(e) => handleSelectPickableScope(e.target.value)}
                  className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg"
                >
                  <option value="">-- 选择一个已有或刚发现的聊天（自动填好真实 ID）--</option>
                  {pickableScopes.map((s) => {
                    const shortId = extractChatIdFromScopeKey(s.scopeKey);
                    return (
                      <option key={s.scopeKey} value={s.scopeKey}>
                        {s.discovered ? "✨ 新发现 · " : ""}
                        [{PLATFORM_LABELS[s.platform]}] {s.chatLabel}
                        {s.topicLabel ? ` / ${s.topicLabel}` : ""}
                        {shortId ? ` (${shortId.length > 14 ? `${shortId.slice(0, 6)}…${shortId.slice(-4)}` : shortId})` : ""}
                      </option>
                    );
                  })}
                </select>
              </div>
            )}

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <FieldLabel>聊天软件</FieldLabel>
                <select
                  value={newPlatform}
                  onChange={(e) => {
                    setNewPlatform(e.target.value as WorldPlatform);
                    setSelectedDiscoveredKey("");
                  }}
                  className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg"
                >
                  <option value="qq">QQ</option>
                  <option value="feishu">飞书</option>
                  <option value="telegram">Telegram</option>
                  <option value="discord">Discord</option>
                  <option value="wechat">微信</option>
                  <option value="github">GitHub（代码仓）</option>
                </select>
              </div>
              <div className="space-y-1">
                <FieldLabel>聊天类型</FieldLabel>
                <select
                  value={newChatKind}
                  onChange={(e) => {
                    setNewChatKind(e.target.value as WorldChatKind);
                    setSelectedDiscoveredKey("");
                  }}
                  className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg"
                >
                  <option value="group">群聊 / 频道</option>
                  <option value="private">私聊</option>
                </select>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <FieldLabel>机器人 ID</FieldLabel>
                <Input
                  value={newBotId}
                  onChange={(e) => {
                    setNewBotId(e.target.value);
                    setSelectedDiscoveredKey("");
                  }}
                  placeholder="例如：1906706705（App ID）"
                />
              </div>
              <div className="space-y-1">
                <FieldLabel required>显示名称（备注名，方便自己认）</FieldLabel>
                <Input
                  value={newChatLabel}
                  onChange={(e) => setNewChatLabel(e.target.value)}
                  placeholder="例如：4 人测试群、工作沟通群"
                />
              </div>
            </div>
            <div className="space-y-1">
              <FieldLabel>平台真实群 ID / openid（选填；留空仅用于本地模拟）</FieldLabel>
              <Input
                value={newChatId}
                onChange={(e) => {
                  setNewChatId(e.target.value);
                  setSelectedDiscoveredKey("");
                }}
                placeholder={PLATFORM_CHAT_ID_PLACEHOLDERS[newPlatform]}
              />
              <div className="text-[11px] text-fg-muted">
                填真实群聊请优先用上方自动发现选择；只有在离线模拟或已拿到真实群 ID（如 QQ group_openid）时才需要手动填。
              </div>
            </div>
            <div className="space-y-1">
              <FieldLabel>话题 / 子线程（可选）</FieldLabel>
              <Input
                value={newTopicLabel}
                onChange={(e) => setNewTopicLabel(e.target.value)}
                placeholder="例如：发布讨论"
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={() => setAddingScope(false)}>
                取消
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={busy || newChatLabel.trim() === ""}
                onClick={() => void handleAddBinding()}
              >
                保存规则
              </Button>
            </div>
          </div>
        )}

        {visibleBindings.length === 0 ? (
          <EmptyState
            title="当前对话还没有绑定任何群聊"
            description="去「我的机器人与群」里点一下群聊即可一键绑定，或者点右上角手动加一条规则。"
          />
        ) : (
          <div className="space-y-2.5">
            {visibleBindings.map((b) => {
              const triggerChoice = triggerChoiceOf(b);
              const latestDelivery = (overview.deliveries ?? []).find(
                (d) => d.bindingName === b.name || d.scopeKey === b.scopeKey,
              );
              const deliveryMeta = latestDelivery
                ? DELIVERY_BADGE_META[latestDelivery.state]
                : null;
              const compat = b.compatibility;
              const isolation = resolveBindingIsolation(b, overview.bindings);
              const sharedNames = isolation.sharedWith
                .slice(0, 2)
                .map((p) => p.chatLabel)
                .join("、");
              const sharedBadgeText =
                isolation.sharedWith.length > 0
                  ? `🔗 与「${sharedNames}${isolation.sharedWith.length > 2 ? ` 等 ${isolation.sharedWith.length} 个群` : ""}」共享上下文`
                  : "🔗 共享上下文";
              const boundTitle =
                sessionTitleById.get(b.sessionId) ??
                (b.sessionId === sessionId ? "当前对话" : `对话 ${b.sessionId.slice(0, 12)}`);

              return (
                <div
                  key={b.name}
                  className="space-y-2.5 rounded-xl border border-line bg-surface p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <Badge tone={b.platform === "github" ? "neutral" : "info"} size="sm">
                        {PLATFORM_LABELS[b.platform]}
                      </Badge>
                      {renamingName === b.name ? (
                        <div className="flex items-center gap-1">
                          <Input
                            aria-label="修改显示备注名"
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void handleSaveRename(b.name);
                              if (e.key === "Escape") setRenamingName(null);
                            }}
                            className="h-6 w-32 text-xs"
                          />
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={busy || renameDraft.trim() === ""}
                            onClick={() => void handleSaveRename(b.name)}
                          >
                            保存
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => setRenamingName(null)}
                          >
                            取消
                          </Button>
                        </div>
                      ) : (
                        <>
                          <span className="truncate text-xs font-semibold text-fg">
                            {b.chatLabel}
                            {b.topicLabel ? ` / ${b.topicLabel}` : ""}
                          </span>
                          <button
                            type="button"
                            className="text-[11px] text-fg-muted underline-offset-2 hover:text-fg hover:underline"
                            onClick={() => {
                              setRenamingName(b.name);
                              setRenameDraft(b.chatLabel);
                            }}
                          >
                            改备注
                          </button>
                        </>
                      )}
                      {(() => {
                        const ghBadge =
                          b.platform === "github" ? getGitHubResourceBadgeMeta(b.scopeKey) : null;
                        if (ghBadge) {
                          return (
                            <Badge tone={ghBadge.tone} size="sm">
                              {ghBadge.label}
                            </Badge>
                          );
                        }
                        return (
                          <Badge tone="neutral" size="sm">
                            {b.chatKind === "private" ? "私聊" : "群聊"}
                          </Badge>
                        );
                      })()}
                      <Badge
                        tone={isolation.mode === "shared" ? "attention" : "success"}
                        size="sm"
                      >
                        {isolation.mode === "shared"
                          ? sharedBadgeText
                          : "🔒 独立对话（不串群）"}
                      </Badge>
                      {b.isPassThrough && (
                        <span title="精确绑定优先于账号级 Router 默认会话，摘绑后自动回落">
                          <Badge tone="info" size="sm">
                            🎯 精确直通 (Pass-Through)
                          </Badge>
                        </span>
                      )}
                      {b.inboundFilter && (
                        <Badge tone="info" size="sm">
                          被动接收脚本：{b.inboundFilter}
                        </Badge>
                      )}
                      {b.outboundFilter && (
                        <Badge tone="attention" size="sm">
                          被动发送脚本：{b.outboundFilter}
                        </Badge>
                      )}
                      {compat && (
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
                    <div className="flex items-center gap-1.5">
                      {onOpenSession && (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => onOpenSession(b.sessionId)}
                        >
                          打开对话 →
                        </Button>
                      )}
                      <Switch
                        checked={b.enabled}
                        disabled={busy}
                        onChange={(enabled) => void onPatchBinding(b.name, { enabled })}
                      />
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void onDeleteBinding(b.name)}
                      >
                        移除
                      </Button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-fg-muted">
                    <span>
                      绑定对话：<span className="font-medium text-fg-subtle">{boundTitle}</span>
                    </span>
                    {isolation.mode === "shared" && onSplitIndependent && (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void onSplitIndependent(b.scopeKey)}
                      >
                        拆成独立对话
                      </Button>
                    )}
                  </div>

                  {isolation.mode === "shared" && (
                    <div className="rounded-lg border border-amber-500/30 bg-amber-500/8 px-2.5 py-1.5 text-[11px] leading-relaxed text-fg-subtle">
                      {isolation.summary || "共享后这些群互相能看到聊过的内容，如需分开记忆可一键拆成独立对话。"}
                    </div>
                  )}

                  {b.isPassThrough && (
                    <div className="rounded-lg border border-accent/30 bg-accent/6 px-2.5 py-1.5 text-[11px] leading-relaxed text-fg-subtle">
                      🎯 精确直通：精确绑定优先于账号级 Router 默认会话，摘绑后自动回落。
                    </div>
                  )}

                  {compat && compat.status !== "compatible" && (
                    <Notice tone={compat.status === "incompatible" ? "danger" : "attention"}>
                      <span className="text-xs">{compat.reason}</span>
                    </Notice>
                  )}

                  {latestDelivery && deliveryMeta && (
                    <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-line/60 bg-surface-subtle/40 px-2.5 py-1.5 text-[11px] text-fg-subtle">
                      <Badge tone={deliveryMeta.tone} size="sm">
                        {deliveryMeta.label}
                      </Badge>
                      <span>{latestDelivery.reason || deliveryMeta.hint}</span>
                    </div>
                  )}

                  {/* Wakeup mode */}
                  <div className="space-y-1">
                    <div className="text-[11px] font-medium text-fg">群里来消息时，何时唤醒 AI</div>
                    <Segmented<InboundTriggerChoice>
                      cols={3}
                      value={triggerChoice}
                      onChange={(v) => handleTriggerChange(b, v)}
                      options={[
                        { value: "observe", label: "仅旁听" },
                        { value: "mention", label: "被 @ 才回复" },
                        { value: "all", label: "每句都回复" },
                      ]}
                    />
                    <div className="text-[11px] text-fg-muted">{TRIGGER_HELP[triggerChoice]}</div>
                  </div>

                  {/* Outbound destination */}
                  <div className="space-y-1">
                    <div className="text-[11px] font-medium text-fg">群友找它时，回复怎么发回群里</div>
                    <Segmented<WorldBackMode>
                      cols={3}
                      value={b.back}
                      onChange={(back) => void onPatchBinding(b.name, { back })}
                      options={[
                        { value: "off", label: "不自动发" },
                        { value: "reply", label: "回复原消息" },
                        { value: "send", label: "发新消息到群里" },
                      ]}
                    />
                    <div className="text-[11px] text-fg-muted">{BACK_HELP[b.back]}</div>
                  </div>

                  {/* Decoupled proactive tool vs desktop broadcast controls */}
                  <div className="space-y-2 rounded-lg border border-line/60 bg-surface-subtle/35 p-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[11px] font-medium text-fg">
                          允许 AI 按你的指令主动发群消息
                        </div>
                        <div className="text-[10.5px] leading-snug text-fg-muted">
                          你在电脑里明确说「帮我往群里发一句…」时才发送，平时私聊 AI 绝不发进群。
                        </div>
                      </div>
                      <Switch
                        checked={b.allowProactiveTool !== false}
                        disabled={busy}
                        onChange={(allowProactiveTool) =>
                          void onPatchBinding(b.name, { allowProactiveTool })
                        }
                      />
                    </div>
                    <div className="flex items-center justify-between gap-2 border-t border-line/50 pt-2">
                      <div className="min-w-0">
                        <div className="text-[11px] font-medium text-fg">
                          电脑端对话自动同步进群（播报模式）
                        </div>
                        <div className="text-[10.5px] leading-snug text-fg-muted">
                          默认关闭防误发；开启后，你在左侧电脑直接跟 AI 聊的每一句回复都会自动发到该群。
                        </div>
                      </div>
                      <Switch
                        checked={b.syncDesktopOutput === true}
                        disabled={busy}
                        onChange={(syncDesktopOutput) =>
                          void onPatchBinding(b.name, { syncDesktopOutput })
                        }
                      />
                    </div>
                    {b.syncDesktopOutput === true && (
                      <Notice tone="attention">
                        <span className="text-[11px]">
                          播报模式已开启：你在电脑主聊天窗里直接与 AI 的对话回复也会自动发进「{b.chatLabel}」。
                        </span>
                      </Notice>
                    )}
                  </div>

                  {/* Cadence */}
                  <div className="space-y-1">
                    <div className="text-[11px] font-medium text-fg">发送节奏</div>
                    <Segmented<WorldEmitMode>
                      cols={2}
                      value={b.emit}
                      onChange={(emit) => void onPatchBinding(b.name, { emit })}
                      options={[
                        { value: "final", label: "想好再一次发" },
                        { value: "each", label: "边想边发" },
                      ]}
                    />
                    <div className="text-[11px] text-fg-muted">{EMIT_HELP[b.emit]}</div>
                  </div>

                  {/* Extra toggles */}
                  <div className="flex flex-wrap gap-2 pt-0.5">
                    <MiniSwitchRow
                      label="每行拆成一条"
                      checked={b.split}
                      disabled={busy}
                      onChange={(split) => void onPatchBinding(b.name, { split })}
                    />
                    <MiniSwitchRow
                      label="漂亮排版 (Markdown)"
                      checked={b.markdown}
                      disabled={busy}
                      onChange={(markdown) => void onPatchBinding(b.name, { markdown })}
                    />
                    <MiniSwitchRow
                      label="保存本机记录"
                      checked={b.retainHistory}
                      disabled={busy}
                      onChange={(retainHistory) => void onPatchBinding(b.name, { retainHistory })}
                    />
                  </div>

                  <details className="rounded-lg border border-line/50 bg-surface-subtle/30 px-2.5 py-1 text-[11px] text-fg-muted">
                    <summary className="cursor-pointer select-none">技术详情</summary>
                    <div className="mt-1 space-y-0.5 font-mono">
                      <div>binding: {b.name}</div>
                      <div>scopeKey: {b.scopeKey}</div>
                      <div>sessionId: {b.sessionId}</div>
                    </div>
                  </details>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Section 2: Whole-account auto-session rules */}
      <div className="space-y-2.5 border-t border-line pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-xs font-semibold text-fg">机器人整号规则（新群自动分配）</div>
            <div className="text-[11px] text-fg-muted">
              把整个机器人交给某位 AI 助手：开启自动开对话后，机器人每加一个新群就会自动分配独立对话，互不串话。
            </div>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setAddingAccount((v) => !v)}
          >
            {addingAccount ? "收起" : "+ 新增整号规则"}
          </Button>
        </div>

        {addingAccount && (
          <div className="space-y-2.5 rounded-xl border border-line bg-surface-subtle/50 p-3">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <FieldLabel>聊天软件</FieldLabel>
                <select
                  value={accPlatform}
                  onChange={(e) => setAccPlatform(e.target.value as WorldPlatform)}
                  className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg"
                >
                  <option value="qq">QQ</option>
                  <option value="feishu">飞书</option>
                  <option value="telegram">Telegram</option>
                  <option value="discord">Discord</option>
                  <option value="wechat">微信</option>
                  <option value="github">GitHub（代码仓）</option>
                </select>
              </div>
              <div className="space-y-1">
                <FieldLabel required>负责的 AI 助手（Agent）</FieldLabel>
                {agents.length > 0 ? (
                  <select
                    value={accAgentId}
                    onChange={(e) => setAccAgentId(e.target.value)}
                    className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg"
                  >
                    {agents.map((a) => (
                      <option key={a.agentId} value={a.agentId}>
                        {a.name ? `${a.name} (${a.agentId})` : a.agentId}
                      </option>
                    ))}
                  </select>
                ) : (
                  <Input
                    value={accAgentId}
                    onChange={(e) => setAccAgentId(e.target.value)}
                    placeholder="default_agent"
                  />
                )}
              </div>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <FieldLabel required>机器人 ID</FieldLabel>
                <Input
                  value={accBotId}
                  onChange={(e) => setAccBotId(e.target.value)}
                  placeholder="App ID / Bot ID"
                />
              </div>
              <div className="space-y-1">
                <FieldLabel>机器人名称</FieldLabel>
                <Input
                  value={accBotLabel}
                  onChange={(e) => setAccBotLabel(e.target.value)}
                  placeholder="例如：客服总管机器人"
                />
              </div>
            </div>
            <div className="space-y-1">
              <FieldLabel>新拉进陌生群时的行为</FieldLabel>
              <Segmented<WorldGroupJoinPolicy>
                cols={2}
                value={accGroupJoinPolicy}
                onChange={setAccGroupJoinPolicy}
                options={[
                  { value: "discover_only", label: "先静默发现再通知我（防社死推荐）" },
                  { value: "auto_session", label: "自动建对话并按规则回复" },
                ]}
              />
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface px-2.5 py-2">
              <span className="text-xs text-fg">新群发来消息时自动新建对话</span>
              <Switch checked={accAutoSession} onChange={setAccAutoSession} />
            </div>
            {accAutoSession && (
              <div className="space-y-1">
                <FieldLabel>对话隔离粒度</FieldLabel>
                <Segmented<WorldSessionGranularity>
                  cols={2}
                  value={accGranularity}
                  onChange={setAccGranularity}
                  options={[
                    { value: "per_channel", label: "🔒 按群独立会话" },
                    { value: "per_account", label: "🧭 整号单会话 · 原路回发" },
                  ]}
                />
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={() => setAddingAccount(false)}>
                取消
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={busy || accBotId.trim() === "" || accAgentId.trim() === ""}
                onClick={() => void handleAddAccount()}
              >
                保存整号规则
              </Button>
            </div>
          </div>
        )}

        {overview.accounts.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line px-3 py-3 text-center text-xs text-fg-muted">
            还没有整号规则；在「添加机器人」里添加机器人后会自动出现在这里。
          </div>
        ) : (
          <div className="space-y-2">
            {overview.accounts.map((acc) => (
              <AccountRuleCard
                key={acc.name}
                account={acc}
                busy={busy}
                onToggleAutoSession={(autoSession) => {
                  const granularity: WorldSessionGranularity =
                    acc.sessionGranularity ??
                    (acc.config?.sessionGranularity === "per_account"
                      ? "per_account"
                      : "per_channel");
                  const groupJoinPolicy: WorldGroupJoinPolicy =
                    acc.groupJoinPolicy ??
                    (acc.config?.groupJoinPolicy === "auto_session"
                      ? "auto_session"
                      : "discover_only");
                  void onCreateAccount({
                    name: acc.name,
                    platform: acc.platform,
                    botId: acc.botId,
                    botLabel: acc.botLabel,
                    agentId: acc.agentId,
                    autoSession,
                    sessionGranularity: granularity,
                    groupJoinPolicy,
                    defaultOn: acc.defaultOn,
                    defaultBack: acc.defaultBack,
                    retainHistory: acc.retainHistory,
                    enabled: acc.enabled,
                    config: {
                      ...acc.config,
                      sessionGranularity: granularity,
                      groupJoinPolicy,
                    },
                  });
                }}
                onChangeGranularity={(sessionGranularity) => {
                  const groupJoinPolicy: WorldGroupJoinPolicy =
                    acc.groupJoinPolicy ??
                    (acc.config?.groupJoinPolicy === "auto_session"
                      ? "auto_session"
                      : "discover_only");
                  void onCreateAccount({
                    name: acc.name,
                    platform: acc.platform,
                    botId: acc.botId,
                    botLabel: acc.botLabel,
                    agentId: acc.agentId,
                    autoSession: acc.autoSession,
                    sessionGranularity,
                    groupJoinPolicy,
                    defaultOn: acc.defaultOn,
                    defaultBack: acc.defaultBack,
                    retainHistory: acc.retainHistory,
                    enabled: acc.enabled,
                    config: {
                      ...acc.config,
                      sessionGranularity,
                      groupJoinPolicy,
                    },
                  });
                }}
                onChangeGroupJoinPolicy={(groupJoinPolicy) => {
                  const granularity: WorldSessionGranularity =
                    acc.sessionGranularity ??
                    (acc.config?.sessionGranularity === "per_account"
                      ? "per_account"
                      : "per_channel");
                  void onCreateAccount({
                    name: acc.name,
                    platform: acc.platform,
                    botId: acc.botId,
                    botLabel: acc.botLabel,
                    agentId: acc.agentId,
                    autoSession: acc.autoSession,
                    sessionGranularity: granularity,
                    groupJoinPolicy,
                    defaultOn: acc.defaultOn,
                    defaultBack: acc.defaultBack,
                    retainHistory: acc.retainHistory,
                    enabled: acc.enabled,
                    config: {
                      ...acc.config,
                      sessionGranularity: granularity,
                      groupJoinPolicy,
                    },
                  });
                }}
                onDelete={() => void onDeleteAccount(acc.name)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function MiniSwitchRow({
  label,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="flex min-w-[180px] flex-1 items-center justify-between gap-3 rounded-lg border border-line/60 bg-surface-subtle/40 px-3 py-2">
      <span className="min-w-0 text-[11px] leading-snug text-fg">{label}</span>
      <div className="shrink-0">
        <Switch checked={checked} disabled={disabled} onChange={onChange} />
      </div>
    </div>
  );
}

function AccountRuleCard({
  account,
  busy,
  onToggleAutoSession,
  onChangeGranularity,
  onChangeGroupJoinPolicy,
  onDelete,
}: {
  account: WorldAccountRecord;
  busy: boolean;
  onToggleAutoSession: (next: boolean) => void;
  onChangeGranularity: (next: WorldSessionGranularity) => void;
  onChangeGroupJoinPolicy: (next: WorldGroupJoinPolicy) => void;
  onDelete: () => void;
}) {
  const granularity: WorldSessionGranularity =
    account.sessionGranularity ??
    (account.config?.sessionGranularity === "per_account" ? "per_account" : "per_channel");
  const groupJoinPolicy: WorldGroupJoinPolicy =
    account.groupJoinPolicy ??
    (account.config?.groupJoinPolicy === "auto_session" ? "auto_session" : "discover_only");
  return (
    <div className="space-y-2 rounded-xl border border-line bg-surface p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={account.platform === "github" ? "neutral" : "info"} size="sm">
              {PLATFORM_LABELS[account.platform]}
            </Badge>
            <span className="truncate text-xs font-medium text-fg">{account.botLabel}</span>
            <Badge tone="neutral" size="sm">
              AI 助手：{account.agentId}
            </Badge>
            <Badge tone={granularity === "per_account" ? "info" : "neutral"} size="sm">
              {granularity === "per_account"
                ? "🧭 整号单会话 · 原路回发"
                : "🔒 按群独立会话"}
            </Badge>
          </div>
          <div className="text-[11px] text-fg-muted">
            {account.autoSession
              ? granularity === "per_account"
                ? "已开启整号单会话：这个机器人收到的消息汇总到同一个 AI 对话，回复时原路发回原群或话题。"
                : "已开启新群自动开对话：拉进新群后会自动分配专属独立对话，互不串话。"
              : "安全白名单模式：新群会先出现在列表里，等你手动绑定才会回复。"}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Switch
            checked={account.autoSession}
            disabled={busy}
            onChange={onToggleAutoSession}
          />
          <Button variant="secondary" size="sm" disabled={busy} onClick={onDelete}>
            移除
          </Button>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/60 pt-2">
        <span className="text-[11px] font-medium text-fg-subtle">新拉进陌生群时的行为</span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant={groupJoinPolicy === "discover_only" ? "primary" : "secondary"}
            size="sm"
            disabled={busy}
            onClick={() => onChangeGroupJoinPolicy("discover_only")}
          >
            先静默发现再通知我（防社死推荐）
          </Button>
          <Button
            variant={groupJoinPolicy === "auto_session" ? "primary" : "secondary"}
            size="sm"
            disabled={busy}
            onClick={() => onChangeGroupJoinPolicy("auto_session")}
          >
            自动建对话并按规则回复
          </Button>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/60 pt-2">
        <span className="text-[11px] font-medium text-fg-subtle">对话隔离粒度</span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant={granularity === "per_channel" ? "primary" : "secondary"}
            size="sm"
            disabled={busy}
            onClick={() => onChangeGranularity("per_channel")}
          >
            🔒 按群独立会话
          </Button>
          <Button
            variant={granularity === "per_account" ? "primary" : "secondary"}
            size="sm"
            disabled={busy}
            onClick={() => onChangeGranularity("per_account")}
          >
            🧭 整号单会话 · 原路回发
          </Button>
        </div>
      </div>
    </div>
  );
}
