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
  WorldOverviewResponse,
  WorldPlatform,
  WorldScopeIsolationInfo,
} from "../../world-vocabulary";
import {
  COMPATIBILITY_BADGE_META,
  DELIVERY_BADGE_META,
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
};

const TRIGGER_HELP: Readonly<Record<InboundTriggerChoice, string>> = {
  observe: "只看不插嘴，适合让 AI 默默记住群聊背景，等你手动来问。",
  mention: "推荐：有人在群里 @ 机器人才会说话，平时完全不打扰大家。",
  all: "群里每一句话 AI 都会接话，适合 1 对 1 私聊或专属小群。",
};

const BACK_HELP: Readonly<Record<WorldBackMode, string>> = {
  off: "只在你的电脑对话里生成答案，不自动发回群里。",
  reply: "引用对方的那条消息直接回复，大家一眼知道在回谁。",
  send: "作为一条新的独立消息直接发到群里。",
};

const EMIT_HELP: Readonly<Record<WorldEmitMode, string>> = {
  final: "等 AI 彻底想好、写完完整回答再一次发出去（最省心）。",
  each: "AI 每思考出一段就立刻发一条，适合长任务实时播报。",
};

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
  const [newPlatform, setNewPlatform] = useState<WorldPlatform>("qq");
  const [newBotId, setNewBotId] = useState(overview.bots[0]?.botId ?? "");
  const [newChatKind, setNewChatKind] = useState<WorldChatKind>("group");
  const [newChatLabel, setNewChatLabel] = useState("");
  const [newTopicLabel, setNewTopicLabel] = useState("");

  // Quick-add Agent account auto-session form
  const [addingAccount, setAddingAccount] = useState(false);
  const [accPlatform, setAccPlatform] = useState<WorldPlatform>("feishu");
  const [accBotId, setAccBotId] = useState("");
  const [accBotLabel, setAccBotLabel] = useState("");
  const [accAgentId, setAccAgentId] = useState(defaultAgentId || agents[0]?.agentId || "default_agent");
  const [accAutoSession, setAccAutoSession] = useState(true);

  const handleAddBinding = async () => {
    const label = newChatLabel.trim();
    const botId = newBotId.trim() || "default";
    if (!label) return;
    const topic = newTopicLabel.trim();
    const slug = label.replace(/\s+/g, "-");
    const scopeKey = topic
      ? `${newPlatform}/${botId}/${newChatKind}/${slug}/topic/${topic.replace(/\s+/g, "-")}`
      : `${newPlatform}/${botId}/${newChatKind}/${slug}`;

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
    setNewChatLabel("");
    setNewTopicLabel("");
    setAddingScope(false);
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
      defaultOn: "mention",
      defaultBack: accPlatform === "qq" ? "reply" : "send",
      retainHistory: false,
      enabled: true,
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
              决定机器人在每个群里「什么时候说话」「回复发到哪」「怎么发」。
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
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <FieldLabel>聊天软件</FieldLabel>
                <select
                  value={newPlatform}
                  onChange={(e) => setNewPlatform(e.target.value as WorldPlatform)}
                  className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg"
                >
                  <option value="qq">QQ</option>
                  <option value="feishu">飞书</option>
                  <option value="telegram">Telegram</option>
                  <option value="discord">Discord</option>
                  <option value="wechat">微信</option>
                </select>
              </div>
              <div className="space-y-1">
                <FieldLabel>聊天类型</FieldLabel>
                <select
                  value={newChatKind}
                  onChange={(e) => setNewChatKind(e.target.value as WorldChatKind)}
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
                  onChange={(e) => setNewBotId(e.target.value)}
                  placeholder="例如：bot1 或 App ID"
                />
              </div>
              <div className="space-y-1">
                <FieldLabel required>群名 / 频道名 / 联系人</FieldLabel>
                <Input
                  value={newChatLabel}
                  onChange={(e) => setNewChatLabel(e.target.value)}
                  placeholder="例如：4 人测试群、#general"
                />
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
                      <Badge tone="info" size="sm">
                        {PLATFORM_LABELS[b.platform]}
                      </Badge>
                      <span className="truncate text-xs font-semibold text-fg">
                        {b.chatLabel}
                        {b.topicLabel ? ` / ${b.topicLabel}` : ""}
                      </span>
                      <Badge tone="neutral" size="sm">
                        {b.chatKind === "private" ? "私聊" : "群聊"}
                      </Badge>
                      <Badge
                        tone={isolation.mode === "shared" ? "attention" : "success"}
                        size="sm"
                      >
                        {isolation.mode === "shared"
                          ? sharedBadgeText
                          : "🔒 独立对话（不串群）"}
                      </Badge>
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
                    <div className="text-[11px] font-medium text-fg">什么时候唤醒 AI</div>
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
                    <div className="text-[11px] font-medium text-fg">回复发到哪</div>
                    <Segmented<WorldBackMode>
                      cols={3}
                      value={b.back}
                      onChange={(back) => void onPatchBinding(b.name, { back })}
                      options={[
                        { value: "off", label: "不自动发" },
                        { value: "reply", label: "回复原消息" },
                        { value: "send", label: "直接发群里" },
                      ]}
                    />
                    <div className="text-[11px] text-fg-muted">{BACK_HELP[b.back]}</div>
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
            <div className="flex items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface px-2.5 py-2">
              <span className="text-xs text-fg">新群发来消息时自动新建独立对话</span>
              <Switch checked={accAutoSession} onChange={setAccAutoSession} />
            </div>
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
                onToggleAutoSession={(autoSession) =>
                  void onCreateAccount({
                    name: acc.name,
                    platform: acc.platform,
                    botId: acc.botId,
                    botLabel: acc.botLabel,
                    agentId: acc.agentId,
                    autoSession,
                    defaultOn: acc.defaultOn,
                    defaultBack: acc.defaultBack,
                    retainHistory: acc.retainHistory,
                    enabled: acc.enabled,
                  })
                }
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
  onDelete,
}: {
  account: WorldAccountRecord;
  busy: boolean;
  onToggleAutoSession: (next: boolean) => void;
  onDelete: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-surface p-3">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone="info" size="sm">
            {PLATFORM_LABELS[account.platform]}
          </Badge>
          <span className="truncate text-xs font-medium text-fg">{account.botLabel}</span>
          <Badge tone="neutral" size="sm">
            AI 助手：{account.agentId}
          </Badge>
        </div>
        <div className="text-[11px] text-fg-muted">
          {account.autoSession
            ? "已开启新群自动开对话：拉进新群后会自动分配专属对话。"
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
  );
}
