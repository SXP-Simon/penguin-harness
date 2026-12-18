/**
 * Session & Agent Binding View:
 * - Multi-to-many Scope <-> Session routing controls for the open Session:
 *   收消息策略（仅观察 / 被 @ 唤醒 / 全量）、回复投递（不自动发 / 回复原处 / 独立输出）、
 *   输出节奏（只发最终回复 / 逐条发送）、每行一条、渲染 Markdown、本机历史开关。
 * - Agent-to-Bot whole-account auto-session configuration cards (Agent 绑定整号，自动按群建会话).
 */
import { useState } from "react";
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
  WorldOnMode,
  WorldOverviewResponse,
  WorldPlatform,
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

function triggerChoiceOf(b: WorldBindingRecord): InboundTriggerChoice {
  if (b.observe && b.on === "off") return "observe";
  if (b.on === "all") return "all";
  return "mention";
}

export function WorldBindingsView({
  overview,
  sessionId,
  agents,
  defaultAgentId,
  busy,
  onCreateBinding,
  onPatchBinding,
  onDeleteBinding,
  onCreateAccount,
  onDeleteAccount,
}: {
  overview: WorldOverviewResponse;
  sessionId: string;
  agents: ReadonlyArray<{ agentId: string; name?: string | null }>;
  defaultAgentId: string;
  busy: boolean;
  onCreateBinding: (payload: CreateWorldBindingPayload) => Promise<void>;
  onPatchBinding: (name: string, patch: PatchWorldBindingPayload) => Promise<void>;
  onDeleteBinding: (name: string) => Promise<void>;
  onCreateAccount: (payload: CreateWorldAccountPayload) => Promise<void>;
  onDeleteAccount: (name: string) => Promise<void>;
}) {
  const sessionBindings = overview.bindings.filter((b) => b.sessionId === sessionId);
  const otherBindingsCount = overview.bindings.length - sessionBindings.length;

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
      {/* Section 1: Current Session Multi-to-Many Scope Bindings */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-xs font-medium text-fg">当前会话已挂载的外部空间</div>
            <div className="text-[11px] text-fg-muted">
              支持同一会话同时挂载多个群、私聊或话题，分别设置收发规则
              {otherBindingsCount > 0 ? `（其他会话另有 ${otherBindingsCount} 条挂载）` : ""}。
            </div>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setAddingScope((v) => !v)}
          >
            {addingScope ? "收起表单" : "挂载新空间"}
          </Button>
        </div>

        {addingScope && (
          <div className="space-y-2.5 rounded-xl border border-line bg-surface-subtle/50 p-3">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <FieldLabel>平台</FieldLabel>
                <select
                  value={newPlatform}
                  onChange={(e) => setNewPlatform(e.target.value as WorldPlatform)}
                  className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg"
                >
                  <option value="qq">QQ</option>
                  <option value="feishu">飞书</option>
                  <option value="telegram">Telegram</option>
                  <option value="discord">Discord</option>
                </select>
              </div>
              <div className="space-y-1">
                <FieldLabel>空间类型</FieldLabel>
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
                <FieldLabel>机器人账号标识</FieldLabel>
                <Input
                  value={newBotId}
                  onChange={(e) => setNewBotId(e.target.value)}
                  placeholder="例如：bot1 或 App ID"
                />
              </div>
              <div className="space-y-1">
                <FieldLabel required>群 / 频道 / 联系人名称</FieldLabel>
                <Input
                  value={newChatLabel}
                  onChange={(e) => setNewChatLabel(e.target.value)}
                  placeholder="例如：4 人群、#general"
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
                确认挂载
              </Button>
            </div>
          </div>
        )}

        {sessionBindings.length === 0 ? (
          <EmptyState
            title="当前会话尚未挂载外部空间"
            description="你可以从「World 资源树」一键关联，或点击右上角「挂载新空间」把群聊、频道接入此会话。"
          />
        ) : (
          <div className="space-y-2.5">
            {sessionBindings.map((b) => {
              const latestDelivery = (overview.deliveries ?? []).find(
                (d) => d.bindingName === b.name || d.scopeKey === b.scopeKey,
              );
              const deliveryMeta = latestDelivery
                ? DELIVERY_BADGE_META[latestDelivery.state]
                : null;
              const compat = b.compatibility;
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
                    <span className="truncate text-xs font-medium text-fg">
                      {b.chatLabel}
                      {b.topicLabel ? ` / ${b.topicLabel}` : ""}
                    </span>
                    <Badge tone="neutral" size="sm">
                      {b.chatKind === "private" ? "私聊" : "群聊"}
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
                  <div className="flex items-center gap-2">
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

                {compat && compat.status !== "compatible" && (
                  <Notice tone={compat.status === "incompatible" ? "danger" : "attention"}>
                    <span className="text-xs">{compat.reason}</span>
                  </Notice>
                )}

                {latestDelivery && deliveryMeta && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/60 bg-surface-subtle/40 px-2.5 py-1.5 text-[11px]">
                    <div className="flex flex-wrap items-center gap-1.5 text-fg-subtle">
                      <Badge tone={deliveryMeta.tone} size="sm">
                        {deliveryMeta.label}
                      </Badge>
                      <span>{latestDelivery.reason}</span>
                    </div>
                  </div>
                )}

                {/* Trigger / Receive Mode */}
                <div className="space-y-1">
                  <div className="text-[11px] font-medium text-fg-subtle">收消息与唤醒方式</div>
                  <Segmented<InboundTriggerChoice>
                    cols={3}
                    value={triggerChoiceOf(b)}
                    onChange={(v) => handleTriggerChange(b, v)}
                    options={[
                      { value: "observe", label: "仅观察" },
                      { value: "mention", label: "被 @ 唤醒" },
                      { value: "all", label: "全量接收" },
                    ]}
                  />
                </div>

                {/* Outbound Routing Mode */}
                <div className="space-y-1">
                  <div className="text-[11px] font-medium text-fg-subtle">回复投递方式</div>
                  <Segmented<WorldBackMode>
                    cols={3}
                    value={b.back}
                    onChange={(back) => void onPatchBinding(b.name, { back })}
                    options={[
                      { value: "off", label: "不自动发" },
                      { value: "reply", label: "回复原处" },
                      { value: "send", label: "独立输出" },
                    ]}
                  />
                </div>

                {/* Emit Mode */}
                <div className="space-y-1">
                  <div className="text-[11px] font-medium text-fg-subtle">消息发送节奏</div>
                  <Segmented<WorldEmitMode>
                    cols={2}
                    value={b.emit}
                    onChange={(emit) => void onPatchBinding(b.name, { emit })}
                    options={[
                      { value: "final", label: "只发最终回复" },
                      { value: "each", label: "逐条发送" },
                    ]}
                  />
                </div>

                {/* Delivery switches */}
                <div className="grid grid-cols-1 gap-1.5 pt-0.5 sm:grid-cols-3">
                  <MiniSwitchRow
                    label="每行一条"
                    checked={b.split}
                    disabled={busy}
                    onChange={(split) => void onPatchBinding(b.name, { split })}
                  />
                  <MiniSwitchRow
                    label="渲染 Markdown"
                    checked={b.markdown}
                    disabled={busy}
                    onChange={(markdown) => void onPatchBinding(b.name, { markdown })}
                  />
                  <MiniSwitchRow
                    label="保留本机历史"
                    checked={b.retainHistory}
                    disabled={busy}
                    onChange={(retainHistory) => void onPatchBinding(b.name, { retainHistory })}
                  />
                </div>
              </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Section 2: Agent Whole-Account Binding (autoSession) */}
      <div className="space-y-2.5 border-t border-line pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-xs font-medium text-fg">Agent 绑定整号（自动按群建会话）</div>
            <div className="text-[11px] text-fg-muted">
              把整个机器人账号交给指定 Agent：每加入一个新群或私聊，自动开辟独立会话并隔离上下文。
            </div>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setAddingAccount((v) => !v)}
          >
            {addingAccount ? "收起" : "新增整号绑定"}
          </Button>
        </div>

        {addingAccount && (
          <div className="space-y-2.5 rounded-xl border border-line bg-surface-subtle/50 p-3">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <FieldLabel>平台</FieldLabel>
                <select
                  value={accPlatform}
                  onChange={(e) => setAccPlatform(e.target.value as WorldPlatform)}
                  className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg"
                >
                  <option value="qq">QQ</option>
                  <option value="feishu">飞书</option>
                  <option value="telegram">Telegram</option>
                  <option value="discord">Discord</option>
                </select>
              </div>
              <div className="space-y-1">
                <FieldLabel required>目标 Agent</FieldLabel>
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
                <FieldLabel required>机器人账号 ID</FieldLabel>
                <Input
                  value={accBotId}
                  onChange={(e) => setAccBotId(e.target.value)}
                  placeholder="App ID / Bot ID"
                />
              </div>
              <div className="space-y-1">
                <FieldLabel>显示名称</FieldLabel>
                <Input
                  value={accBotLabel}
                  onChange={(e) => setAccBotLabel(e.target.value)}
                  placeholder="例如：客服总管机器人"
                />
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface px-2.5 py-2">
              <span className="text-xs text-fg">新群/私聊到来时自动新建独立会话</span>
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
            暂无整号自动建会话规则；如需按群自动分配给指定 Agent，可点击上方「新增整号绑定」或通过接入向导配置。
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
    <div className="flex items-center justify-between gap-2 rounded-lg border border-line/60 bg-surface-subtle/40 px-2.5 py-1.5">
      <span className="whitespace-nowrap text-[11px] text-fg">{label}</span>
      <Switch checked={checked} disabled={disabled} onChange={onChange} />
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
            Agent：{account.agentId}
          </Badge>
        </div>
        <div className="text-[11px] text-fg-muted">
          {account.autoSession
            ? "已启用自动按群建会话：新群消息会自动分配独立会话。"
            : "已暂停自动建会话：仅路由到已手动挂载的会话。"}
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
