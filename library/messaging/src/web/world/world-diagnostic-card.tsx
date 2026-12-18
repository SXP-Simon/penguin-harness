/**
 * Shared Staged Connection Diagnostic Card (dsh-im inspired):
 * Shows health dot, bot status, last checked time, one-click test button,
 * 5 clear stages (验证密钥 -> 检查权限 -> 连接服务 -> 接收消息 -> 发送回复)
 * with plain-Chinese fix hints, and one-click "复制诊断信息".
 */
import { useState } from "react";
import { Badge, Button } from "@prismshadow/penguin-ui";
import type { WorldDiagnosticResult, WorldDiagnosticStep } from "../../world-vocabulary";

const HEALTH_STYLE = {
  healthy: { dot: "bg-emerald-500", tone: "success" as const },
  warning: { dot: "bg-amber-500", tone: "attention" as const },
  error: { dot: "bg-red-500", tone: "danger" as const },
} as const;

const STEP_STYLE: Readonly<
  Record<WorldDiagnosticStep["status"], { icon: string; color: string; label: string }>
> = {
  passed: { icon: "✓", color: "text-emerald-600 dark:text-emerald-400", label: "通过" },
  warning: { icon: "!", color: "text-amber-600 dark:text-amber-400", label: "注意" },
  failed: { icon: "✕", color: "text-red-600 dark:text-red-400", label: "未通过" },
  skipped: { icon: "○", color: "text-fg-muted", label: "跳过" },
};

async function copyTextSafely(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    if (typeof document !== "undefined") {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function WorldDiagnosticCard({
  botLabel,
  botStatusLabel,
  diagnostic,
  testing,
  testButtonLabel = "一键检测连接",
  onRunTest,
  defaultExpanded = true,
}: {
  botLabel?: string;
  botStatusLabel?: string;
  diagnostic: WorldDiagnosticResult | null;
  testing: boolean;
  testButtonLabel?: string;
  onRunTest?: () => void;
  defaultExpanded?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(defaultExpanded);

  const health = diagnostic ? HEALTH_STYLE[diagnostic.status] : null;

  const handleCopy = async () => {
    if (!diagnostic) return;
    const ok = await copyTextSafely(diagnostic.copyText);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2_000);
    }
  };

  return (
    <div className="space-y-2 rounded-xl border border-line/80 bg-surface-subtle/40 p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${
              health ? health.dot : "bg-fg-muted/40"
            }`}
            aria-hidden="true"
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-xs font-medium text-fg">
                {diagnostic?.title ?? (botLabel ? `${botLabel} · 连接体检` : "机器人连接体检")}
              </span>
              {diagnostic ? (
                <>
                  <Badge tone={health!.tone} size="sm">
                    {diagnostic.statusLabel}
                  </Badge>
                  <Badge
                    tone={diagnostic.probeMode === "live" ? "info" : "neutral"}
                    size="sm"
                  >
                    {diagnostic.probeMode === "live" ? "真网探活" : "本地检查"}
                  </Badge>
                </>
              ) : botStatusLabel ? (
                <Badge tone="neutral" size="sm">
                  {botStatusLabel}
                </Badge>
              ) : null}
            </div>
            {diagnostic && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-fg-muted">
                <span>
                  最近检测：{new Date(diagnostic.checkedAt).toLocaleTimeString()} · 编号{" "}
                  {diagnostic.referenceId}
                </span>
                {diagnostic.identityLabel && (
                  <span className="truncate font-medium text-fg-subtle">
                    已识别机器人：{diagnostic.identityLabel}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {diagnostic && (
            <Button variant="secondary" size="sm" onClick={() => void handleCopy()}>
              {copied ? "已复制" : "复制诊断信息"}
            </Button>
          )}
          {onRunTest && (
            <Button variant="primary" size="sm" disabled={testing} onClick={onRunTest}>
              {testing ? "检测中…" : testButtonLabel}
            </Button>
          )}
        </div>
      </div>

      {!diagnostic ? (
        <div className="text-[11px] leading-relaxed text-fg-muted">
          点击「{testButtonLabel}」，系统会依次检查密钥、平台权限、服务连接与收发能力，哪里卡住一眼就能看到。
        </div>
      ) : (
        <div className="space-y-2">
          <div className="text-xs leading-relaxed text-fg">{diagnostic.summary}</div>

          {diagnostic.fixHint && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/8 px-2.5 py-1.5 text-[11px] leading-relaxed text-fg">
              <span className="font-medium">建议这样处理：</span>
              {diagnostic.fixHint}
            </div>
          )}

          {diagnostic.steps.length > 0 && (
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="text-[11px] font-medium text-fg-subtle hover:text-fg"
              >
                {expanded ? "▾ 收起 5 步检查明细" : `▸ 查看 5 步检查明细（${diagnostic.steps.length} 项）`}
              </button>

              {expanded && (
                <div className="space-y-1 pt-0.5">
                  {diagnostic.steps.map((step) => {
                    const st = STEP_STYLE[step.status];
                    return (
                      <div
                        key={step.stage}
                        className="rounded-lg border border-line/60 bg-surface px-2.5 py-1.5 text-[11px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className={`font-bold ${st.color}`} aria-hidden="true">
                              {st.icon}
                            </span>
                            <span className="font-medium text-fg">{step.stageLabel}</span>
                          </div>
                          <span className={`shrink-0 ${st.color}`}>{st.label}</span>
                        </div>
                        <div className="mt-0.5 pl-4 leading-relaxed text-fg-muted">
                          {step.detail}
                        </div>
                        {step.fixHint && (
                          <div className="mt-0.5 pl-4 text-amber-700 dark:text-amber-400">
                            解决提示：{step.fixHint}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
