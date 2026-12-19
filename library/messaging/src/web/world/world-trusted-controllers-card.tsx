/**
 * Plain-Chinese Trusted Controllers Card ("谁可以指挥机器人（可信主人）"):
 * - Explains the 3-tier trust boundary in one clear sentence anyone can understand.
 * - Lists authorized trusted owners with one-click "撤销权限".
 * - Lists auto-observed recent human speakers (with nickname & group) with one-click "设为可信主人".
 * - Provides a compact collapsible manual ID input for advanced users without cluttering split-pane height.
 */
import { useState } from "react";
import { Badge, Button, Input, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import type {
  WorldBotInfo,
  WorldRecentSpeakerRecord,
  WorldTrustedControllerRecord,
} from "../../world-vocabulary";
import {
  friendlyWorldError,
  grantWorldAccountController,
  revokeWorldAccountController,
} from "./world-api";

function shortId(id: string): string {
  if (id.length <= 16) return id;
  return `${id.slice(0, 8)}…${id.slice(-6)}`;
}

export function WorldTrustedControllersCard({
  bot,
  accountName,
  onRefresh,
}: {
  bot: WorldBotInfo;
  accountName?: string;
  onRefresh: () => Promise<void>;
}) {
  const [workingId, setWorkingId] = useState<string | null>(null);
  const [manualId, setManualId] = useState("");
  const [manualLabel, setManualLabel] = useState("");

  const controllers: WorldTrustedControllerRecord[] = bot.controllers ?? [];
  const recentSpeakers: WorldRecentSpeakerRecord[] = bot.recentSpeakers ?? [];
  const untrustedSpeakers = recentSpeakers.filter(
    (sp) => !sp.isTrusted && !controllers.some((c) => c.senderId === sp.senderId),
  );

  const handleGrant = async (input: {
    senderId: string;
    label?: string;
    sourceScopeKey?: string;
    sourceChatLabel?: string;
  }) => {
    if (!accountName) {
      toastError("请先在「添加机器人」保存该机器人账号，再设置可信主人。");
      return;
    }
    const trimmed = input.senderId.trim();
    if (!trimmed) {
      toastError("请输入有效的用户 ID。");
      return;
    }
    setWorkingId(trimmed);
    try {
      await grantWorldAccountController(accountName, {
        senderId: trimmed,
        ...(input.label?.trim() ? { label: input.label.trim() } : {}),
        ...(input.sourceScopeKey ? { sourceScopeKey: input.sourceScopeKey } : {}),
        ...(input.sourceChatLabel ? { sourceChatLabel: input.sourceChatLabel } : {}),
      });
      toastSuccess(`已将「${input.label?.trim() || shortId(trimmed)}」设为可信主人`);
      setManualId("");
      setManualLabel("");
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "更新可信主人权限失败，请稍后重试。"));
    } finally {
      setWorkingId(null);
    }
  };

  const handleRevoke = async (ctrl: WorldTrustedControllerRecord) => {
    if (!accountName) return;
    setWorkingId(ctrl.senderId);
    try {
      await revokeWorldAccountController(accountName, ctrl.senderId);
      toastSuccess(`已撤销「${ctrl.label || shortId(ctrl.senderId)}」的可信主人权限`);
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "更新可信主人权限失败，请稍后重试。"));
    } finally {
      setWorkingId(null);
    }
  };

  return (
    <div className="space-y-2 rounded-xl border border-line/80 bg-surface-subtle/40 p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="text-xs font-semibold text-fg">谁可以指挥机器人（可信主人）</span>
        <Badge tone={controllers.length > 0 ? "success" : "neutral"} size="sm">
          {controllers.length > 0 ? `${controllers.length} 位可信主人` : "仅电脑端可改"}
        </Badge>
      </div>

      <p className="text-[11px] leading-relaxed text-fg-muted">
        默认只有你在电脑前能改规则和批敏感操作；把自己的 {bot.platformLabel} 账号设为「可信主人」后，你在群里
        @ 它发 <code className="rounded bg-surface px-1">/new</code> 才会直接生效，也可私聊发{" "}
        <code className="rounded bg-surface px-1">/confirm</code> 确认审批，其他群友怎么 @ 都改不动设置。
      </p>

      {/* Current Trusted Controllers */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-medium text-fg-subtle">已授权的可信主人</div>
        {controllers.length === 0 ? (
          <div className="rounded-lg border border-dashed border-line/70 bg-surface/60 px-2.5 py-1.5 text-[11px] text-fg-muted">
            暂未设置手机端可信主人（当前仅限你在电脑端操作，最安全）。
          </div>
        ) : (
          <div className="space-y-1.5">
            {controllers.map((ctrl) => (
              <div
                key={ctrl.senderId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-2.5 py-1.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-fg">
                      {ctrl.label || shortId(ctrl.senderId)}
                    </span>
                    <Badge tone="success" size="sm">
                      可信主人
                    </Badge>
                    {ctrl.sourceChatLabel && (
                      <span className="text-[11px] text-fg-muted">
                        来自「{ctrl.sourceChatLabel}」
                      </span>
                    )}
                  </div>
                  <div className="font-mono text-[10px] text-fg-muted">
                    ID: {shortId(ctrl.senderId)}
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!accountName || workingId === ctrl.senderId}
                  onClick={() => void handleRevoke(ctrl)}
                >
                  {workingId === ctrl.senderId ? "撤销中…" : "撤销权限"}
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Auto-observed Recent Human Speakers */}
      {untrustedSpeakers.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-fg-subtle">
            最近发过言的成员（点一下即可授权）
          </div>
          <div className="space-y-1.5">
            {untrustedSpeakers.slice(0, 6).map((sp) => (
              <div
                key={sp.senderId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/60 bg-surface px-2.5 py-1.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-fg">
                      {sp.senderLabel || shortId(sp.senderId)}
                    </span>
                    <span className="text-[11px] text-fg-muted">
                      最近在「{sp.chatLabel}」发言 · {sp.messageCount} 条
                    </span>
                  </div>
                  <div className="font-mono text-[10px] text-fg-muted">
                    ID: {shortId(sp.senderId)}
                  </div>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!accountName || workingId === sp.senderId}
                  onClick={() =>
                    void handleGrant({
                      senderId: sp.senderId,
                      ...(sp.senderLabel ? { label: sp.senderLabel } : {}),
                      sourceScopeKey: sp.scopeKey,
                      sourceChatLabel: sp.chatLabel,
                    })
                  }
                >
                  {workingId === sp.senderId ? "授权中…" : "设为可信主人"}
                </Button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Collapsible Manual Sender ID Entry */}
      <details className="rounded-lg border border-line/60 bg-surface/50 px-2.5 py-1.5 text-[11px] text-fg-muted">
        <summary className="cursor-pointer select-none font-medium text-fg-subtle">
          手动输入用户 ID 添加可信主人
        </summary>
        <div className="mt-2 space-y-2">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Input
              value={manualId}
              onChange={(e) => setManualId(e.target.value)}
              placeholder="粘贴用户 ID（如 QQ OpenID / 飞书 open_id）"
            />
            <Input
              value={manualLabel}
              onChange={(e) => setManualLabel(e.target.value)}
              placeholder="备注名（可选，例如：我自己）"
            />
          </div>
          <div className="flex justify-end">
            <Button
              variant="secondary"
              size="sm"
              disabled={!accountName || !manualId.trim() || workingId !== null}
              onClick={() =>
                void handleGrant({
                  senderId: manualId,
                  ...(manualLabel.trim() ? { label: manualLabel.trim() } : {}),
                })
              }
            >
              添加为可信主人
            </Button>
          </div>
        </div>
      </details>
    </div>
  );
}
