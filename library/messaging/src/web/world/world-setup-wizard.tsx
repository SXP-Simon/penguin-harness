/**
 * Zero-CLI multi-platform onboarding wizard (QQ, Feishu, Telegram, Discord).
 * Guides users through permissions and platform quirks in plain Chinese with an
 * interactive checklist and one-click Bot/Account + optional initial Scope setup.
 */
import { useState } from "react";
import {
  Badge,
  Button,
  Checkbox,
  FieldLabel,
  Input,
  Notice,
  Segmented,
  Switch,
} from "@prismshadow/penguin-ui";
import type { WorldOnMode, WorldPlatform } from "../../world-vocabulary";
import type { CreateWorldAccountPayload, CreateWorldBindingPayload } from "./world-api";

type WizardPlatform = "qq" | "feishu" | "telegram" | "discord";

interface PlatformGuide {
  id: WizardPlatform;
  name: string;
  tagline: string;
  botIdLabel: string;
  botIdPlaceholder: string;
  scopeExampleLabel: string;
  scopePlaceholder: string;
  defaultOn: WorldOnMode;
  capabilities: string[];
  friendlyHint: string;
  checklist: { id: string; title: string; detail: string }[];
}

const PLATFORM_GUIDES: Readonly<Record<WizardPlatform, PlatformGuide>> = {
  qq: {
    id: "qq",
    name: "QQ",
    tagline: "支持私聊与群聊 @ 回复，适合日常中文群协同",
    botIdLabel: "QQ 机器人 App ID",
    botIdPlaceholder: "例如：102030405",
    scopeExampleLabel: "首个群聊名称（可选）",
    scopePlaceholder: "例如：产品讨论群",
    defaultOn: "mention",
    capabilities: ["仅 @ 唤醒", "被动回复窗口", "语音参考转写"],
    friendlyHint:
      "QQ 群聊默认仅在被 @ 时唤醒；回复需在平台被动回复有效时间内送达，建议开启「只发最终回复」以节省额度。",
    checklist: [
      {
        id: "qq-app",
        title: "已在 QQ 开放平台创建机器人并拿到 App ID",
        detail: "也可先在左侧「通道配置」使用扫码接入，免手工复制密钥。",
      },
      {
        id: "qq-group",
        title: "已将机器人拉入目标测试群或开启沙箱私聊",
        detail: "在群里 @ 机器人发一条消息即可自动激活对话窗口。",
      },
    ],
  },
  feishu: {
    id: "feishu",
    name: "飞书",
    tagline: "长连接免公网域名，支持群聊全量观察与富文本 Markdown 卡片",
    botIdLabel: "飞书应用 App ID",
    botIdPlaceholder: "例如：cli_a1b2c3d4e5",
    scopeExampleLabel: "首个飞书群名称（可选）",
    scopePlaceholder: "例如：研发同步群",
    defaultOn: "mention",
    capabilities: ["支持全量观察", "可主动发送", "Markdown 卡片"],
    friendlyHint:
      "飞书使用长连接方式接收事件，无需公网服务器或回调 URL；记得发布应用版本后权限才会生效。",
    checklist: [
      {
        id: "fs-bot",
        title: "已在飞书开放平台开启「机器人」能力",
        detail: "应用能力 → 添加机器人。",
      },
      {
        id: "fs-event",
        title: "已切换为「使用长连接接收事件」并订阅接收消息事件",
        detail: "事件与回调中勾选 im.message.receive_v1。",
      },
      {
        id: "fs-perm",
        title: "已开通读取群聊消息与发送消息权限并发布新版本",
        detail: "未发布版本时机器人无法收到群消息。",
      },
    ],
  },
  telegram: {
    id: "telegram",
    name: "Telegram",
    tagline: "支持私聊、超级群组与论坛话题（Forum Topics）分话题路由",
    botIdLabel: "Telegram Bot ID（令牌冒号前的数字）",
    botIdPlaceholder: "例如：7412345678",
    scopeExampleLabel: "首个群组或话题名称（可选）",
    scopePlaceholder: "例如：社区交流群",
    defaultOn: "mention",
    capabilities: ["支持话题分流", "可主动发送", "群内全量观察可选"],
    friendlyHint:
      "如果希望机器人在群里不被 @ 也能观察上下文，请务必在 @BotFather 中关闭群组隐私模式（发送 /setprivacy 选择 Disable）。",
    checklist: [
      {
        id: "tg-father",
        title: "已通过 @BotFather 创建机器人并获取 Bot Token",
        detail: "在「通道配置」填入 Token 后即可建立连接。",
      },
      {
        id: "tg-privacy",
        title: "如需群内全量观察，已在 @BotFather 关闭隐私模式（/setprivacy → Disable）",
        detail: "未关闭时机器人只能收到被 @ 或命令消息。",
      },
      {
        id: "tg-topic",
        title: "如需使用论坛话题，已确认群组开启 Topics 功能",
        detail: "World 资源树可按话题分别挂载到不同会话。",
      },
    ],
  },
  discord: {
    id: "discord",
    name: "Discord",
    tagline: "支持服务器频道与子线程（Thread）精确挂载，适合社区与研发频道",
    botIdLabel: "Discord Application ID",
    botIdPlaceholder: "例如：123456789012345678",
    scopeExampleLabel: "首个频道名称（可选）",
    scopePlaceholder: "例如：#general",
    defaultOn: "mention",
    capabilities: ["支持子线程", "可主动发送", "支持全量观察"],
    friendlyHint:
      "Discord 机器人必须开启 Message Content Intent 才能读取普通消息正文，否则收到的群消息内容将为空。",
    checklist: [
      {
        id: "dc-intent",
        title: "已在 Discord Developer Portal 开启 Message Content Intent",
        detail: "Bot → Privileged Gateway Intents → 勾选 Message Content Intent。",
      },
      {
        id: "dc-perm",
        title: "邀请链接已授予 View Channels、Send Messages 与 Read Message History 权限",
        detail: "如需在 Thread 回复，请同时勾选 Send Messages in Threads。",
      },
    ],
  },
};

export function WorldSetupWizard({
  sessionId,
  agents,
  defaultAgentId,
  busy,
  onCreateAccount,
  onCreateInitialBinding,
  onDone,
}: {
  sessionId: string;
  agents: ReadonlyArray<{ agentId: string; name?: string | null }>;
  defaultAgentId: string;
  busy: boolean;
  onCreateAccount: (payload: CreateWorldAccountPayload) => Promise<void>;
  onCreateInitialBinding: (payload: CreateWorldBindingPayload) => Promise<void>;
  onDone: () => void;
}) {
  const [platform, setPlatform] = useState<WizardPlatform>("qq");
  const [botId, setBotId] = useState("");
  const [botLabel, setBotLabel] = useState("");
  const [agentId, setAgentId] = useState(defaultAgentId || agents[0]?.agentId || "default_agent");
  const [autoSession, setAutoSession] = useState(true);
  const [retainHistory, setRetainHistory] = useState(false);
  const [initialChatLabel, setInitialChatLabel] = useState("");
  const [initialTopicLabel, setInitialTopicLabel] = useState("");
  const [checked, setChecked] = useState<Record<string, boolean>>({});

  const guide = PLATFORM_GUIDES[platform];
  const checkedCount = guide.checklist.filter((item) => checked[item.id]).length;
  const allChecked = checkedCount === guide.checklist.length;
  const canSubmit = botId.trim() !== "" && agentId.trim() !== "" && !busy;

  const handleSubmit = async () => {
    const cleanBotId = botId.trim();
    const cleanLabel = botLabel.trim() || `${guide.name} 机器人 (${cleanBotId})`;
    await onCreateAccount({
      platform,
      botId: cleanBotId,
      botLabel: cleanLabel,
      agentId: agentId.trim(),
      autoSession,
      defaultOn: guide.defaultOn,
      defaultBack: platform === "qq" ? "reply" : "send",
      retainHistory,
      enabled: true,
      config: {
        checklistCompleted: allChecked,
      },
    });
    if (initialChatLabel.trim() !== "") {
      const chatSlug = initialChatLabel.trim().replace(/\s+/g, "-");
      const topic = initialTopicLabel.trim();
      const scopeKey = topic
        ? `${platform}/${cleanBotId}/group/${chatSlug}/topic/${topic.replace(/\s+/g, "-")}`
        : `${platform}/${cleanBotId}/group/${chatSlug}`;
      await onCreateInitialBinding({
        scopeKey,
        sessionId,
        botId: cleanBotId,
        platform,
        chatKind: "group",
        chatLabel: initialChatLabel.trim(),
        ...(topic ? { topicLabel: topic } : {}),
        on: guide.defaultOn,
        observe: false,
        back: platform === "qq" ? "reply" : "send",
        emit: "final",
        split: false,
        markdown: true,
        retainHistory,
      });
    }
    setBotId("");
    setBotLabel("");
    setInitialChatLabel("");
    setInitialTopicLabel("");
    onDone();
  };

  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <div className="text-xs font-medium text-fg-subtle">第一步：选择要接入的即时通讯平台</div>
        <Segmented<WizardPlatform>
          cols={4}
          value={platform}
          onChange={setPlatform}
          options={[
            { value: "qq", label: "QQ" },
            { value: "feishu", label: "飞书" },
            { value: "telegram", label: "Telegram" },
            { value: "discord", label: "Discord" },
          ]}
        />
      </div>

      <div className="space-y-2 rounded-xl border border-line bg-surface-subtle/50 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm font-medium text-fg">{guide.name} 接入指南</div>
          <div className="flex flex-wrap gap-1">
            {guide.capabilities.map((cap) => (
              <Badge key={cap} tone="neutral" size="sm">
                {cap}
              </Badge>
            ))}
          </div>
        </div>
        <p className="text-xs text-fg-muted">{guide.tagline}</p>
        <Notice tone="info">{guide.friendlyHint}</Notice>
      </div>

      <div className="space-y-2 rounded-xl border border-line bg-surface p-3">
        <div className="flex items-center justify-between">
          <div className="text-xs font-medium text-fg">第二步：权限与能力核对清单</div>
          <Badge tone={allChecked ? "success" : "attention"} size="sm">
            已完成 {checkedCount} / {guide.checklist.length}
          </Badge>
        </div>
        <div className="space-y-2">
          {guide.checklist.map((item) => (
            <label
              key={item.id}
              className="flex cursor-pointer items-start gap-2 rounded-lg border border-line/60 bg-surface-subtle/40 px-2.5 py-2 text-xs hover:bg-surface-subtle"
            >
              <Checkbox
                checked={checked[item.id] === true}
                onChange={(next) =>
                  setChecked((prev) => ({ ...prev, [item.id]: next }))
                }
              />
              <div className="min-w-0">
                <div className="font-medium text-fg">{item.title}</div>
                <div className="mt-0.5 text-[11px] text-fg-muted">{item.detail}</div>
              </div>
            </label>
          ))}
        </div>
      </div>

      <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
        <div className="text-xs font-medium text-fg">第三步：填写机器人与默认挂载策略（无需命令行）</div>

        <div className="space-y-1">
          <FieldLabel required>{guide.botIdLabel}</FieldLabel>
          <Input
            value={botId}
            onChange={(e) => setBotId(e.target.value)}
            placeholder={guide.botIdPlaceholder}
          />
        </div>

        <div className="space-y-1">
          <FieldLabel>机器人显示名称</FieldLabel>
          <Input
            value={botLabel}
            onChange={(e) => setBotLabel(e.target.value)}
            placeholder={`例如：我的 ${guide.name} 助理`}
          />
        </div>

        <div className="space-y-1">
          <FieldLabel required>默认负责的智能体（Agent）</FieldLabel>
          {agents.length > 0 ? (
            <select
              value={agentId}
              onChange={(e) => setAgentId(e.target.value)}
              className="h-8 w-full rounded-control border border-line bg-surface px-2.5 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            >
              {agents.map((a) => (
                <option key={a.agentId} value={a.agentId}>
                  {a.name ? `${a.name} (${a.agentId})` : a.agentId}
                </option>
              ))}
            </select>
          ) : (
            <Input
              value={agentId}
              onChange={(e) => setAgentId(e.target.value)}
              placeholder="例如：default_agent"
            />
          )}
        </div>

        <div className="flex items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2">
          <div className="min-w-0">
            <div className="text-xs font-medium text-fg">自动按群新建独立会话</div>
            <div className="text-[11px] text-fg-muted">
              开启后，每当新群聊或私聊接入该机器人时，自动为该群创建隔离会话。
            </div>
          </div>
          <Switch checked={autoSession} onChange={setAutoSession} />
        </div>

        <div className="flex items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2">
          <div className="min-w-0">
            <div className="text-xs font-medium text-fg">默认开启本机消息历史</div>
            <div className="text-[11px] text-fg-muted">
              默认关闭以保护隐私；仅在你需要本机回顾局部聊天上下文时开启。
            </div>
          </div>
          <Switch checked={retainHistory} onChange={setRetainHistory} />
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <FieldLabel>{guide.scopeExampleLabel}</FieldLabel>
            <Input
              value={initialChatLabel}
              onChange={(e) => setInitialChatLabel(e.target.value)}
              placeholder={guide.scopePlaceholder}
            />
          </div>
          <div className="space-y-1">
            <FieldLabel>话题 / 子线程（可选）</FieldLabel>
            <Input
              value={initialTopicLabel}
              onChange={(e) => setInitialTopicLabel(e.target.value)}
              placeholder="例如：发布讨论"
            />
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button variant="primary" size="sm" disabled={!canSubmit} onClick={() => void handleSubmit()}>
            {busy ? "正在保存…" : "完成接入并启用"}
          </Button>
        </div>
      </div>
    </div>
  );
}
