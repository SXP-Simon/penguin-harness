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
import { copyWorldText, parseGitHubScopeKey } from "./world-api";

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
    if (scope.platform === "github") {
      const parsed = parseGitHubScopeKey(scope.scopeKey);
      const repo = parsed?.repo || scope.chatLabel;
      if (scope.topicLabel) return `${repo} / ${scope.topicLabel}`;
      if (parsed?.itemKind && parsed.itemNumber) {
        return `${repo} / ${parsed.itemKind} #${parsed.itemNumber}`;
      }
      return repo;
    }
    return `${scope.chatLabel}${scope.topicLabel ? ` / ${scope.topicLabel}` : ""}`;
  }
  if (platform === "github") return "这个 GitHub 仓库 / PR";
  return platform ? `这个 ${PLATFORM_NAMES[platform]} 群` : "这个群";
}

function buildGitHubExamples(scope?: WorldScopeNode | null): WorldPromptExample[] {
  const targetLabel = resolveChatLabel(scope, "github");
  const parsed = parseGitHubScopeKey(scope?.scopeKey);
  const kind = parsed?.resourceKind;

  if (kind === "issue") {
    return [
      {
        id: "gh-issue-analyze",
        title: "分析这个 Issue 并给出排查思路",
        subtitle: "读取 Issue 详情与历史评论，梳理复现路径与修复建议",
        prompt: `请帮我查看「${targetLabel}」的 Issue 详情和最新讨论，整理核心问题、排查思路和修复建议。`,
        category: "history",
      },
      {
        id: "gh-issue-reply",
        title: "起草一条清晰的 Issue 回复",
        subtitle: "结合上下文生成专业回复，并建议合适的仓库标签",
        prompt: `请根据「${targetLabel}」的讨论进展，帮我起草一条清晰的回复，并建议可以打哪些标签。`,
        category: "send",
      },
      {
        id: "gh-capabilities",
        title: "看看当前代码仓能用哪些维护能力",
        subtitle: "检查 GitHub App 权限状态、PR 审查与合并审批能力",
        prompt: `请帮我查看「${targetLabel}」当前可用的 GitHub 维护能力、哪些权限未开通以及怎么开启。`,
        category: "capabilities",
      },
      {
        id: "gh-binding",
        title: "调整回复方式",
        subtitle: "改成只在有人 @ 时回复，并开启本机记录留存上下文",
        prompt: `请帮我把「${targetLabel}」改成只在有人 @ 我时才回复，并保存本机记录。`,
        category: "binding",
      },
    ];
  }

  if (kind === "discussion") {
    return [
      {
        id: "gh-discussion-summary",
        title: "总结这个讨论区的核心观点",
        subtitle: "提炼 Discussion 的主要诉求、争议点与可行结论",
        prompt: `请帮我总结「${targetLabel}」这个 Discussion 讨论区的核心观点和目前达成的结论。`,
        category: "history",
      },
      {
        id: "gh-discussion-reply",
        title: "起草一条讨论区回复",
        subtitle: "整理结构化观点，方便直接回复社区成员",
        prompt: `请根据「${targetLabel}」的讨论内容，帮我起草一条清晰友好的回复。`,
        category: "send",
      },
      {
        id: "gh-capabilities",
        title: "看看当前代码仓能用哪些维护能力",
        subtitle: "检查 Discussions 读写与仓库维护能力状态",
        prompt: `请帮我查看「${targetLabel}」当前可用的 GitHub 维护能力以及还缺哪些 App 权限。`,
        category: "capabilities",
      },
      {
        id: "gh-binding",
        title: "调整回复方式",
        subtitle: "改成只在有人 @ 时回复，并开启本机记录留存上下文",
        prompt: `请帮我把「${targetLabel}」改成只在有人 @ 我时才回复，并保存本机记录。`,
        category: "binding",
      },
    ];
  }

  // PR scope or generic GitHub repo scope: highlight Round 14 PR review / checks / merge workflow
  return [
    {
      id: "gh-pr-review",
      title: "审查这个 PR 的代码改动并给出建议",
      subtitle: "拉取 PR 改动文件与 diff，检查风险点、边界条件和可维护性",
      prompt: `请帮我查看「${targetLabel}」的 PR 代码改动文件，做一次细致的代码审查并给出具体的修改建议。`,
      category: "action",
    },
    {
      id: "gh-pr-checks",
      title: "检查这个 PR 的 CI 状态和可合并情况",
      subtitle: "核对 Checks / 状态检查、冲突情况与是否满足合并要求",
      prompt: `请帮我检查「${targetLabel}」的 CI 检查状态和当前可合并情况，告诉我是否还有失败项或阻塞条件。`,
      category: "capabilities",
    },
    {
      id: "gh-pr-merge-approval",
      title: "发起合并这个 PR 的本机审批",
      subtitle: "先核对 CI 与可合并状态，再提交本机确认（绝不擅自合并）",
      prompt: `请先确认「${targetLabel}」的 CI 检查与可合并状态；如果一切正常，请帮我发起合并这个 PR 的本机审批请求（等我点确认后再执行）。`,
      category: "action",
    },
    {
      id: "gh-pr-summary",
      title: "总结这个 PR 的讨论进展",
      subtitle: "快速梳理评审意见与待修复项，不错过关键反馈",
      prompt: `请帮我总结「${targetLabel}」最近的评审讨论进展，用 3 条要点列出当前结论和待处理问题。`,
      category: "history",
    },
    {
      id: "gh-capabilities",
      title: "看看当前代码仓能用哪些维护能力",
      subtitle: "检查 PR 审查、Checks 查询与 Contents 写入权限状态",
      prompt: `请帮我查看「${targetLabel}」当前可用的 GitHub 维护能力、哪些权限未开通以及怎么开启。`,
      category: "capabilities",
    },
    {
      id: "gh-binding",
      title: "调整回复方式",
      subtitle: "改成只在有人 @ 时回复，并开启本机记录留存上下文",
      prompt: `请帮我把「${targetLabel}」改成只在有人 @ 我时才回复，并保存本机记录。`,
      category: "binding",
    },
  ];
}

function buildRound15PlaybookExamples(
  chatLabel: string,
  isGitHub: boolean,
): WorldPromptExample[] {
  return [
    {
      id: "r15-router-worker",
      title: "用 Router-Worker 模式接管当前空间",
      subtitle: isGitHub
        ? "把当前 PR / Issue 移交给独立 Worker 会话（精确直通），完成后自动回落 Router"
        : "把当前群聊 / 频道移交给独立 Worker 会话（精确直通），完成后自动回落默认会话",
      prompt: isGitHub
        ? `请用 Router-Worker 模式接管「${chatLabel}」：为当前 PR / 讨论派生独立 Worker 会话并配置精确直通（Pass-Through）隔离处理，后续评论直接进 Worker，完成后再摘绑回落给 Router。`
        : `请用 Router-Worker 模式接管「${chatLabel}」：为当前空间派生独立 Worker 会话并配置精确直通（Pass-Through）隔离处理，完成后再摘绑回落给默认 Router。`,
      category: "binding",
    },
    {
      id: "r15-cursor-unread",
      title: "按游标查未读并自主决定是否回复",
      subtitle: "从已读游标增量拉取未读消息；需要才原路回复，无需打扰则输出 NO_REPLY 保持静默",
      prompt: `请按「${chatLabel}」的持久化已读游标增量拉取未读消息，判断是否需要回复：若需要就按原消息精准回复并推进游标，若无需打扰请输出 NO_REPLY 保持静默并推进游标。`,
      category: "history",
    },
  ];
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
  const effectivePlatform = platform ?? scope?.platform;
  if (effectivePlatform === "github") {
    const targetLabel = resolveChatLabel(scope, "github");
    return [
      ...buildGitHubExamples(scope),
      ...buildRound15PlaybookExamples(targetLabel, true),
    ];
  }
  const targetLabel = resolveChatLabel(scope, effectivePlatform);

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
    ...buildRound15PlaybookExamples(targetLabel, false),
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
    if (examples && examples.length > 0) return examples.slice(0, 8);
    const effectivePlatform = platform ?? scope?.platform;
    if (scope?.promptExamples && scope.promptExamples.length > 0) {
      const existing = scope.promptExamples.slice(0, 4);
      const chatLabel = resolveChatLabel(scope, effectivePlatform);
      const round15Cards = buildRound15PlaybookExamples(
        chatLabel,
        effectivePlatform === "github",
      ).filter((card) => !existing.some((item) => item.id === card.id || item.title === card.title));
      if (effectivePlatform === "github") {
        const extraGitHubCards = buildGitHubExamples(scope).filter(
          (card) => !existing.some((item) => item.id === card.id || item.title === card.title),
        );
        return [...existing, ...extraGitHubCards.slice(0, 4), ...round15Cards].slice(0, 8);
      }
      const round7Cards = buildRound7ToolExamples(chatLabel).filter(
        (card) => !existing.some((item) => item.category === card.category),
      );
      return [...existing, ...round7Cards, ...round15Cards].slice(0, 8);
    }
    return buildDefaultExamples(scope, effectivePlatform);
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
