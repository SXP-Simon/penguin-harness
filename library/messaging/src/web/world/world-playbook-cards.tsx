/**
 * Hands-On Conversational Playbook Cards ("试着这样跟 AI 说话"):
 * One-click clickable prompt cards that prefill the main chat composer via
 * `ChatSessionContext` (safely via `useContext`, falling back to clipboard copy
 * when mounted outside a chat session context).
 */
import { useContext, useMemo, useState } from "react";
import { Badge, toastSuccess } from "@prismshadow/penguin-ui";
import { ChatSessionContext } from "@prismshadow/penguin-web/internal";
import type {
  WorldPlatform,
  WorldPromptExample,
  WorldScopeNode,
} from "../../world-vocabulary";
import { copyWorldText } from "./world-api";

const CATEGORY_META: Readonly<
  Record<WorldPromptExample["category"], { icon: string; label: string }>
> = {
  history: { icon: "🕘", label: "查记录" },
  reopen: { icon: "✨", label: "开新对话" },
  share: { icon: "🔗", label: "跨群共享" },
  capabilities: { icon: "🧩", label: "看能力" },
  send: { icon: "✉️", label: "发消息" },
  binding: { icon: "🎛️", label: "调规则" },
  action: { icon: "⚡", label: "平台动作" },
};

const PLATFORM_NAMES: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub 代码仓",
};

function resolveChatLabel(
  scope?: WorldScopeNode | null,
  platform?: WorldPlatform,
): string {
  if (scope) {
    return `${scope.chatLabel}${scope.topicLabel ? ` / ${scope.topicLabel}` : ""}`;
  }
  if (platform === "github") return "这个 GitHub 仓库 / Issue";
  return platform ? `这个 ${PLATFORM_NAMES[platform]} 群` : "这个群";
}

function buildRound7ToolExamples(chatLabel: string): WorldPromptExample[] {
  return [
    {
      id: "default-binding",
      title: "调整回复方式",
      subtitle: "改成只在有人 @ 时回复，并开启本机聊天记录",
      prompt: `请帮我把「${chatLabel}」改成只在有人 @ 我时才回复，并保存本机记录。`,
      category: "binding",
    },
    {
      id: "default-action",
      title: "执行平台动作",
      subtitle: "查看当前支持的平台专属动作并直接查询状态",
      prompt: `帮我查看「${chatLabel}」当前支持哪些平台专属动作，如果有状态查询就帮我查一下。`,
      category: "action",
    },
  ];
}

function buildDefaultExamples(
  scope?: WorldScopeNode | null,
  platform?: WorldPlatform,
): WorldPromptExample[] {
  const targetLabel = resolveChatLabel(scope, platform);

  return [
    {
      id: "default-history",
      title: "查查这个群刚才聊了什么",
      subtitle: "总结本机保留的最近聊天要点，不错过关键信息",
      prompt: `帮我查查「${targetLabel}」刚才聊了什么，用 3 条要点总结给我。`,
      category: "history",
    },
    {
      id: "default-reopen",
      title: "帮我给这个群重开新对话",
      subtitle: "换一段干净的上下文，旧记录会安全留着不丢失",
      prompt: `请帮我给「${targetLabel}」重开一个全新的独立对话（先让我点一下确认）。`,
      category: "reopen",
    },
    {
      id: "default-capabilities",
      title: "看看我在这个群能用哪些能力",
      subtitle: "检查回复窗口、主动发消息和平台专属能力状态",
      prompt: `请帮我看看在「${targetLabel}」里现在能用哪些能力、还有哪些未开通以及怎么开启。`,
      category: "capabilities",
    },
    {
      id: "default-share",
      title: "申请把两个群合并共享对话",
      subtitle: "发起本机审批，批准后两个群就能共享同一份 AI 记忆",
      prompt: `我想让「${targetLabel}」和另一个群共享同一个 AI 对话记忆，请帮我发起跨群共享审批。`,
      category: "share",
    },
    ...buildRound7ToolExamples(targetLabel),
  ];
}

export function WorldPlaybookCards({
  scope,
  platform,
  examples,
  defaultCollapsed = false,
}: {
  scope?: WorldScopeNode | null;
  platform?: WorldPlatform;
  examples?: readonly WorldPromptExample[];
  defaultCollapsed?: boolean;
}) {
  // Read context safely — never throws when rendered outside ChatSessionContext (e.g. unit tests).
  const chatSession = useContext(ChatSessionContext);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [activeCardId, setActiveCardId] = useState<string | null>(null);

  const items = useMemo<readonly WorldPromptExample[]>(() => {
    if (examples && examples.length > 0) return examples.slice(0, 6);
    if (scope?.promptExamples && scope.promptExamples.length > 0) {
      const existing = scope.promptExamples.slice(0, 4);
      const chatLabel = resolveChatLabel(scope, platform ?? scope.platform);
      const round7Cards = buildRound7ToolExamples(chatLabel).filter(
        (card) => !existing.some((item) => item.category === card.category),
      );
      return [...existing, ...round7Cards].slice(0, 6);
    }
    return buildDefaultExamples(scope, platform ?? scope?.platform);
  }, [examples, platform, scope]);

  const handleCardClick = async (example: WorldPromptExample) => {
    setActiveCardId(example.id);
    window.setTimeout(() => {
      setActiveCardId((prev) => (prev === example.id ? null : prev));
    }, 2_000);

    if (chatSession?.prefillComposer) {
      chatSession.prefillComposer(example.prompt);
      toastSuccess("已填入聊天输入框，按回车就能让 AI 执行！");
      return;
    }

    await copyWorldText(example.prompt);
    toastSuccess("已复制这句话，粘贴到聊天输入框发送就能让 AI 执行！");
  };

  return (
    <div className="space-y-2 rounded-xl border border-line/80 bg-surface-subtle/40 p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="text-xs font-semibold text-fg">试着这样跟 AI 说话</span>
          <Badge tone="info" size="sm">
            点一下直接填入
          </Badge>
        </div>
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          className="rounded-md px-1.5 py-0.5 text-[11px] text-fg-muted hover:bg-surface hover:text-fg"
        >
          {collapsed ? `展开示例 (${items.length})` : "收起"}
        </button>
      </div>

      {!collapsed && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {items.map((item) => {
            const meta = CATEGORY_META[item.category] ?? { icon: "💬", label: "快捷指令" };
            const justClicked = activeCardId === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => void handleCardClick(item)}
                className="group flex min-w-0 w-full flex-col items-start gap-1 overflow-hidden rounded-lg border border-line/70 bg-surface p-2 text-left transition-colors hover:border-accent/60 hover:bg-accent/5 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                <div className="flex w-full min-w-0 items-center justify-between gap-1.5">
                  <span className="flex min-w-0 items-center gap-1 text-xs font-medium text-fg">
                    <span className="shrink-0" aria-hidden="true">
                      {meta.icon}
                    </span>
                    <span className="truncate">{item.title}</span>
                  </span>
                  <span className="shrink-0">
                    <Badge tone={justClicked ? "success" : "neutral"} size="sm">
                      {justClicked
                        ? chatSession?.prefillComposer
                          ? "已填入"
                          : "已复制"
                        : meta.label}
                    </Badge>
                  </span>
                </div>
                <div className="line-clamp-2 w-full break-words text-[11px] leading-relaxed text-fg-muted">
                  {item.subtitle}
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
