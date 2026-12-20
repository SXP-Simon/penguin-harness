/**
 * Background Worker Status Strip ("后台 Worker 运行状态"):
 * Displays concurrency badge ("并发运行 X / Y"), queue depth pill ("排队中 N"),
 * per-worker status/branch/PR link, "⏹ 停止当前轮", and "打开 Worker 对话 →".
 */
import { Badge, Button } from "@prismshadow/penguin-ui";
import type { WorldWorkerRunRecord, WorldWorkerRunStatus } from "../../world-vocabulary";

const WORKER_STATUS_META: Readonly<
  Record<WorldWorkerRunStatus, { label: string; tone: "info" | "success" | "attention" | "danger" }>
> = {
  running: { label: "运行中", tone: "info" },
  completed: { label: "已完成", tone: "success" },
  awaiting_human: { label: "等待人工确认", tone: "attention" },
  failed: { label: "失败", tone: "danger" },
};

export interface WorldWorkerStripProps {
  workers: readonly WorldWorkerRunRecord[];
  activeWorkerCount?: number;
  maxConcurrentWorkers?: number;
  queuedDispatchCount?: number;
  busy: boolean;
  stoppingKey: string | null;
  onStopTurn: (scopeKey: string, sessionId?: string) => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
}

export function WorldWorkerStrip({
  workers,
  activeWorkerCount,
  maxConcurrentWorkers = 3,
  queuedDispatchCount = 0,
  busy,
  stoppingKey,
  onStopTurn,
  onOpenSession,
}: WorldWorkerStripProps) {
  const runningWorkerCount = workers.filter((w) => w.status === "running").length;
  const resolvedActiveCount = activeWorkerCount ?? runningWorkerCount;

  if (workers.length === 0 && resolvedActiveCount <= 0 && queuedDispatchCount <= 0) {
    return null;
  }

  return (
    <div className="space-y-2 rounded-xl border border-line/80 bg-surface-subtle/40 p-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-fg">后台 Worker 运行状态</span>
          <Badge tone="info" size="sm">
            {workers.length} 个任务
          </Badge>
          <Badge
            tone={resolvedActiveCount >= maxConcurrentWorkers ? "attention" : "neutral"}
            size="sm"
          >
            并发运行 {resolvedActiveCount} / {maxConcurrentWorkers}
          </Badge>
          {queuedDispatchCount > 0 && (
            <Badge tone="attention" size="sm">
              排队中 {queuedDispatchCount}
            </Badge>
          )}
        </div>
        <span className="text-[11px] text-fg-muted">
          运行中 {runningWorkerCount} · 已完成{" "}
          {workers.filter((w) => w.status === "completed").length}
        </span>
      </div>
      {workers.length > 0 && (
        <div className="space-y-1.5">
          {workers.map((worker) => {
            const statusMeta = WORKER_STATUS_META[worker.status] ?? WORKER_STATUS_META.running;
            const summaryLine = worker.summary || worker.promptPreview;
            return (
              <div
                key={`${worker.sessionId}:${worker.scopeKey}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface px-2.5 py-2"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={statusMeta.tone} size="sm">
                      {statusMeta.label}
                    </Badge>
                    {worker.branch && (
                      <Badge tone="neutral" size="sm">
                        🌿 {worker.branch}
                      </Badge>
                    )}
                    <span className="truncate font-mono text-[11px] text-fg-muted">
                      {worker.scopeKey}
                    </span>
                  </div>
                  {summaryLine && (
                    <div className="truncate text-[11px] leading-relaxed text-fg-subtle">
                      {summaryLine}
                    </div>
                  )}
                  {worker.prUrl && (
                    <div className="truncate text-[11px]">
                      <a
                        href={worker.prUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="font-medium text-accent underline-offset-2 hover:underline"
                      >
                        {worker.prUrl}
                      </a>
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {worker.status === "running" && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={
                        busy || stoppingKey === `${worker.scopeKey}:${worker.sessionId ?? ""}`
                      }
                      onClick={() => void onStopTurn(worker.scopeKey, worker.sessionId)}
                    >
                      {stoppingKey === `${worker.scopeKey}:${worker.sessionId ?? ""}`
                        ? "停止中…"
                        : "⏹ 停止当前轮"}
                    </Button>
                  )}
                  {worker.sessionId && onOpenSession && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => onOpenSession(worker.sessionId)}
                    >
                      打开 Worker 对话 →
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
