/**
 * Messaging panel — unified dock tab hosting:
 * 1. "聊天机器人" (primary World multi-bot / multi-group workspace — default tab)
 * 2. "旧版单会话通道" (legacy single-session channel binding & QQ/WeChat QR scan)
 *
 * Uses a pinned header + independently scrolling content region so it stays comfortable
 * inside compact bottom split-pane docks.
 */
import { useEffect, useState } from "react";
import {
  Badge,
  Button,
  Notice,
  Segmented,
  Skeleton,
  guardLeave,
  useUnsavedChanges,
} from "@prismshadow/penguin-ui";
import { S, setCloseGuard } from "@prismshadow/penguin-web/internal";
import { tabKey } from "@prismshadow/penguin-web/internal-hub";
import {
  MessagingBindingBody,
  MessagingBindingHelp,
  useMessagingBinding,
} from "./messaging-binding-editor";
import { WorldWorkspacePanel } from "./world/world-workspace-panel";

type MessagingPanelTab = "world" | "channels";

export function MessagingPanel({ sessionId, active }: { sessionId: string; active: boolean }) {
  const [panelTab, setPanelTab] = useState<MessagingPanelTab>("world");
  const [pendingApprovals, setPendingApprovals] = useState(0);
  const b = useMessagingBinding(sessionId, { poll: active && panelTab === "channels" });
  const scope = `messaging-panel:${sessionId}`;
  useUnsavedChanges(b.unsavedAny, { scope, discard: b.discard });
  const dirty = b.unsavedAny;
  useEffect(() => {
    if (!dirty) return;
    const key = tabKey({ kind: "panel", panel: "messaging" });
    setCloseGuard(key, () => guardLeave(() => {}, scope));
    return () => setCloseGuard(key, null);
  }, [dirty, scope]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-line/60 px-3 py-2">
        <Segmented<MessagingPanelTab>
          cols={2}
          value={panelTab}
          onChange={setPanelTab}
          options={[
            {
              value: "world",
              label: "聊天机器人",
              ...(pendingApprovals > 0
                ? {
                    badge: {
                      name: `${pendingApprovals} 项待审批`,
                      node: (
                        <Badge tone="attention" variant="solid" size="sm">
                          {pendingApprovals}
                        </Badge>
                      ),
                    },
                  }
                : {}),
            },
            { value: "channels", label: "旧版单会话通道" },
          ]}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {panelTab === "world" ? (
          <WorldWorkspacePanel
            sessionId={sessionId}
            active={active}
            onPendingApprovalsChange={setPendingApprovals}
            onSwitchToLegacyChannels={() => setPanelTab("channels")}
          />
        ) : (
          <div className="space-y-3">
            <Notice tone="info">
              推荐使用左侧「聊天机器人」一站式填密钥并管理多个群聊；如需使用 QQ / 微信扫码接入当前单个对话，仍可在此操作。
            </Notice>

            {b.form === null ? (
              b.access.reason !== null ? (
                <MessagingBindingBody b={b} />
              ) : (
                <div className="space-y-2">
                  <Skeleton className="h-5 w-40" />
                  <Skeleton className="h-24 w-full" />
                </div>
              )
            ) : (
              <div className="space-y-3">
                <MessagingBindingBody b={b} />
                {/* The dialog places Save in its footer; the panel keeps it under the form. */}
                <div className="flex items-center justify-end gap-2">
                  <Button
                    id={b.saveButtonId}
                    variant="primary"
                    size="sm"
                    disabled={b.busy || !b.dirty || !b.valid || !b.access.live}
                    onClick={() => void b.save()}
                  >
                    {b.busy ? S.common.saving : S.common.save}
                  </Button>
                </div>
                {/* Below the save area: the collapsed setup/what/troubleshooting folds. */}
                <MessagingBindingHelp
                  channel={b.form.channel}
                  machineAlias={b.location?.alias ?? null}
                />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
