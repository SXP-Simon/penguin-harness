/**
 * Interactive Pending Questions Strip ("待确认提问"):
 * Renders desktop click-to-answer cards for structured questions with status pills
 * (待回答 / 已回答 / 已超时), render mode badges (原生按钮 / 编号文本), and option buttons.
 */
import { useState } from "react";
import { Badge, Button, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import type {
  WorldQuestionOption,
  WorldQuestionRecord,
  WorldQuestionStatus,
} from "../../world-vocabulary";
import { answerWorldQuestion, friendlyWorldError } from "./world-api";

const QUESTION_STATUS_META: Readonly<
  Record<WorldQuestionStatus, { label: string; tone: "attention" | "success" | "neutral" }>
> = {
  pending: { label: "待回答", tone: "attention" },
  answered: { label: "已回答", tone: "success" },
  expired: { label: "已超时", tone: "neutral" },
  cancelled: { label: "已取消", tone: "neutral" },
};

function formatQuestionAnsweredBy(answeredBy?: string): string | undefined {
  const trimmed = answeredBy?.trim();
  if (!trimmed) return undefined;
  if (trimmed === "local_desktop") return "电脑端主人";
  return trimmed;
}

export interface WorldQuestionsStripProps {
  questions: readonly WorldQuestionRecord[];
  scopeLabelByKey: ReadonlyMap<string, string>;
  busy: boolean;
  onRefresh: () => Promise<void>;
}

export function WorldQuestionsStrip({
  questions,
  scopeLabelByKey,
  busy,
  onRefresh,
}: WorldQuestionsStripProps) {
  const [answeringQuestionId, setAnsweringQuestionId] = useState<string | null>(null);

  if (questions.length === 0) {
    return null;
  }

  const handleAnswerQuestion = async (
    question: WorldQuestionRecord,
    opt: WorldQuestionOption,
  ) => {
    setAnsweringQuestionId(question.id);
    try {
      const res = await answerWorldQuestion(question.id, opt.id);
      if (res.duplicate) {
        toastSuccess("该提问已回答过，无需重复提交");
      } else {
        toastSuccess(res.summary || `已回答：${opt.label}`);
      }
      await onRefresh();
    } catch (err) {
      toastError(friendlyWorldError(err, "提交回答失败，请稍后重试。"));
    } finally {
      setAnsweringQuestionId(null);
    }
  };

  const pendingQuestionCount = questions.filter((q) => q.status === "pending").length;

  return (
    <div className="space-y-2 rounded-xl border border-amber-500/35 bg-amber-500/5 p-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-fg">待确认提问</span>
          {pendingQuestionCount > 0 ? (
            <Badge tone="attention" size="sm">
              {pendingQuestionCount} 个待回答
            </Badge>
          ) : (
            <Badge tone="neutral" size="sm">
              {questions.length} 条记录
            </Badge>
          )}
        </div>
        <span className="text-[11px] text-fg-muted">
          电脑端可直接点选回答，群里与电脑端结果实时同步
        </span>
      </div>
      <div className="space-y-1.5">
        {questions.map((q) => {
          const statusMeta = QUESTION_STATUS_META[q.status] ?? QUESTION_STATUS_META.pending;
          const scopeDisplay = scopeLabelByKey.get(q.scopeKey) ?? q.scopeKey;
          const chosenOpt = q.options.find((o) => o.id === q.selectedOptionId);
          const chosenLabel =
            chosenOpt?.label || q.answerText || q.selectedOptionId || "已确认";
          const answeredByLabel = formatQuestionAnsweredBy(q.answeredBy);
          return (
            <div
              key={q.id}
              className="space-y-1.5 rounded-lg border border-line/70 bg-surface px-2.5 py-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <Badge tone={statusMeta.tone} size="sm">
                    {statusMeta.label}
                  </Badge>
                  <Badge tone="neutral" size="sm">
                    {scopeDisplay}
                  </Badge>
                  {q.renderMode && (
                    <Badge tone={q.renderMode === "buttons" ? "info" : "neutral"} size="sm">
                      {q.renderMode === "buttons" ? "原生按钮" : "编号文本"}
                    </Badge>
                  )}
                </div>
              </div>
              <div className="text-xs font-medium leading-relaxed text-fg">{q.question}</div>
              {q.status === "pending" && (
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  {q.options.map((opt) => (
                    <Button
                      key={opt.id}
                      variant="secondary"
                      size="sm"
                      disabled={busy || answeringQuestionId === q.id}
                      title={opt.description}
                      onClick={() => void handleAnswerQuestion(q, opt)}
                    >
                      {opt.label}
                    </Button>
                  ))}
                </div>
              )}
              {q.status === "answered" && (
                <div className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                  ✅ 已选择：{chosenLabel}
                  {answeredByLabel ? `（由 ${answeredByLabel} 回答）` : ""}
                </div>
              )}
              {q.status === "expired" && (
                <div className="text-[11px] text-fg-muted">该提问已超时，未收到回答。</div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
