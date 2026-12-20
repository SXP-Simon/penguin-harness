/**
 * Bot Account Settings Bar & Trust Controls:
 * - Session granularity toggle (对话隔离粒度: per_channel vs per_account)
 * - Turn progress mode selector (任务过程反馈: reaction / live_edit / off)
 * - Connection transport strip & fallback bot inspector card
 * - Trusted controllers & member sandbox policy wrapper (群友电脑安全档位 / 可信主人)
 * - First-message one-click owner claim banner (👋 收到首次打招呼，确认认主)
 */
import { useState } from "react";
import { Badge, Button, Notice, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import {
  normalizeWorldTurnProgressMode,
  type WorldAccountRecord,
  type WorldBotInfo,
  type WorldDiagnosticResult,
  type WorldPendingOwnerClaim,
  type WorldPlatform,
  type WorldSessionGranularity,
  type WorldTurnProgressMode,
} from "../../world-vocabulary";
import {
  claimWorldFirstOwner,
  friendlyWorldError,
  getTransportBadgeMeta,
  updateAccountProgressMode,
  WORLD_PLATFORM_META,
  type ClaimWorldFirstOwnerResponse,
  type CreateWorldAccountPayload,
} from "./world-api";
import { WorldDiagnosticCard } from "./world-diagnostic-card";
import { WorldTrustedControllersCard } from "./world-trusted-controllers-card";

export const BOT_TONE = {
  connected: "success",
  configured: "info",
  disconnected: "neutral",
  attention: "attention",
} as const;

export function getPlatformBadgeMeta(
  platform: WorldPlatform,
  platformLabel?: string,
): { label: string; tone: "info" | "neutral" } {
  const meta = WORLD_PLATFORM_META[platform];
  if (platform === "github") {
    return { label: meta.badgeLabel, tone: "neutral" };
  }
  return { label: platformLabel || meta.badgeLabel, tone: meta.tone };
}

export function resolveBotGranularity(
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

export function resolveBotTurnProgressMode(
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

export function resolveBotAccountName(
  bot: WorldBotInfo,
  accounts: readonly WorldAccountRecord[],
): string | undefined {
  return (
    bot.accountName ??
    accounts.find((a) => a.platform === bot.platform && a.botId === bot.botId)?.name
  );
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

function formatPendingOwnerSender(claim: WorldPendingOwnerClaim): string {
  const label = claim.senderLabel?.trim();
  if (label) {
    return label.startsWith("@") ? label : `@${label}`;
  }
  return claim.senderId;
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

export interface WorldBotSettingsBarProps {
  bot: WorldBotInfo;
  accounts: readonly WorldAccountRecord[];
  busy: boolean;
  showTransportStrip?: boolean;
  onUpdateAccount?: (payload: CreateWorldAccountPayload) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
}

export function WorldBotSettingsBar({
  bot,
  accounts,
  busy,
  showTransportStrip = false,
  onUpdateAccount,
  onOpenSession,
  onRefresh,
}: WorldBotSettingsBarProps) {
  const [savingProgressBotKey, setSavingProgressBotKey] = useState<string | null>(null);

  const botKey = `${bot.platform}:${bot.botId}`;
  const transport = getTransportBadgeMeta(bot);
  const granularity = resolveBotGranularity(bot, accounts);
  const turnProgress = resolveBotTurnProgressMode(bot, accounts);
  const accountName = resolveBotAccountName(bot, accounts);

  const handleChangeBotGranularity = async (nextGranularity: WorldSessionGranularity) => {
    if (!onUpdateAccount) return;
    const acc = accounts.find(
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

  const handleChangeTurnProgressMode = async (nextMode: WorldTurnProgressMode) => {
    if (!accountName) {
      toastError("请先在「添加机器人」保存该机器人账号，再调整任务过程反馈。");
      return;
    }
    if (nextMode === turnProgress) return;
    setSavingProgressBotKey(botKey);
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

  return (
    <div className="space-y-2">
      {showTransportStrip && (
        <div className="space-y-1 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="shrink-0 font-medium text-fg-subtle">连接通道</span>
              <Badge tone={transport.tone} size="sm">
                {transport.label}
              </Badge>
              {bot.transportState === "connected" && bot.identityLabel && (
                <span className="truncate text-[11px] font-medium text-fg">
                  {bot.identityLabel}
                </span>
              )}
            </div>
            <span className="shrink-0 text-[11px] text-fg-muted">{bot.label}</span>
          </div>
          {bot.transportState === "error" && bot.lastTransportError && (
            <div className="break-words text-[11px] leading-relaxed text-red-700 dark:text-red-300">
              {bot.lastTransportError}
            </div>
          )}
        </div>
      )}
      {onUpdateAccount && (
        <BotGranularityRow
          granularity={granularity}
          accountSessionId={bot.accountSessionId}
          busy={busy}
          onChange={(next) => void handleChangeBotGranularity(next)}
          onOpenSession={onOpenSession}
        />
      )}
      <BotTurnProgressRow
        mode={turnProgress}
        disabled={!accountName || busy || savingProgressBotKey === botKey}
        onChange={(next) => void handleChangeTurnProgressMode(next)}
      />
    </div>
  );
}

export function WorldBotTrustSection({
  bot,
  accounts,
  onRefresh,
}: {
  bot: WorldBotInfo;
  accounts: readonly WorldAccountRecord[];
  onRefresh: () => Promise<void>;
}) {
  return (
    <WorldTrustedControllersCard
      bot={bot}
      accountName={resolveBotAccountName(bot, accounts)}
      onRefresh={onRefresh}
    />
  );
}

export interface WorldBotFallbackCardProps {
  bot: WorldBotInfo;
  accounts: readonly WorldAccountRecord[];
  diagnostic: WorldDiagnosticResult | null;
  testing: boolean;
  busy: boolean;
  onUpdateAccount?: (payload: CreateWorldAccountPayload) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
  onTestBot: (bot: WorldBotInfo) => Promise<void>;
}

export function WorldBotFallbackCard({
  bot,
  accounts,
  diagnostic,
  testing,
  busy,
  onUpdateAccount,
  onOpenSession,
  onRefresh,
  onTestBot,
}: WorldBotFallbackCardProps) {
  const activeTransport = getTransportBadgeMeta(bot);
  const activePlatformBadge = getPlatformBadgeMeta(bot.platform, bot.platformLabel);

  return (
    <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Badge tone={activePlatformBadge.tone} size="sm">
            {activePlatformBadge.label}
          </Badge>
          <span className="truncate text-sm font-medium text-fg">{bot.label}</span>
          {bot.transportState === "connected" && bot.identityLabel && (
            <span className="truncate text-xs text-fg-muted">{bot.identityLabel}</span>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          <Badge tone={activeTransport.tone} size="sm">
            {activeTransport.label}
          </Badge>
          <Badge tone={BOT_TONE[bot.state]} size="sm">
            {bot.statusLabel}
          </Badge>
        </div>
      </div>
      <WorldBotSettingsBar
        bot={bot}
        accounts={accounts}
        busy={busy}
        showTransportStrip={false}
        onUpdateAccount={onUpdateAccount}
        onOpenSession={onOpenSession}
        onRefresh={onRefresh}
      />
      {bot.transportState === "error" && bot.lastTransportError && (
        <Notice tone="danger">{bot.lastTransportError}</Notice>
      )}
      <Notice tone="info">
        把机器人拉进任意群聊发一句话，那个群就会自动出现在上方列表里，不用手填复杂的群 ID。
      </Notice>
      <WorldDiagnosticCard
        botLabel={bot.label}
        botStatusLabel={bot.statusLabel}
        diagnostic={diagnostic}
        testing={testing}
        onRunTest={() => void onTestBot(bot)}
      />
    </div>
  );
}

export interface WorldPendingOwnersBannerProps {
  pendingOwners: readonly WorldPendingOwnerClaim[];
  busy: boolean;
  onClaimFirstOwner?: (
    claim: WorldPendingOwnerClaim,
  ) => Promise<ClaimWorldFirstOwnerResponse | void>;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
}

export function WorldPendingOwnersBanner({
  pendingOwners,
  busy,
  onClaimFirstOwner,
  onOpenSession,
  onRefresh,
}: WorldPendingOwnersBannerProps) {
  const [claimingOwnerKey, setClaimingOwnerKey] = useState<string | null>(null);
  const [claimSuccessBanner, setClaimSuccessBanner] = useState<{
    senderDisplay: string;
    botLabel: string;
    summary: string;
    sessionId?: string;
  } | null>(null);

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

  if (!claimSuccessBanner && pendingOwners.length === 0) {
    return null;
  }

  return (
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
}
