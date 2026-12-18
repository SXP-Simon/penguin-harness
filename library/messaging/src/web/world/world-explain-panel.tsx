/**
 * Side-Effect-Free Routing & Capability Explain Panel ("路由预演", Round 3 Contract 3):
 * - Pick any existing World scope OR simulate a platform directly (QQ / Feishu / Telegram / Discord / Board).
 * - Click one of the 6 one-click scenario pills (普通群消息 / @ 机器人 / 带提及消息链 / 按钮点击交互 / 话题按钮交互 / 看板事件)
 *   or type custom text.
 * - Click "运行无副作用预演" -> calls `POST /api/world/runtime/explain` (ZERO DB writes, ZERO tasks, ZERO sends)
 *   and renders per-binding match decisions (`命中` / `跳过` / `不兼容`) + dynamic per-event available actions!
 */
import { useState } from "react";
import {
  Badge,
  Button,
  FieldLabel,
  Input,
  Notice,
  Switch,
} from "@prismshadow/penguin-ui";
import type {
  WorldExplainPreset,
  WorldExplainResponse,
  WorldOverviewResponse,
  WorldPlatform,
} from "../../world-vocabulary";
import {
  COMPATIBILITY_BADGE_META,
  explainWorldRouting,
  friendlyWorldError,
} from "./world-api";

interface ScenarioPill {
  preset: WorldExplainPreset;
  label: string;
  hint: string;
}

const SCENARIO_PILLS: readonly ScenarioPill[] = [
  { preset: "plain_group", label: "普通群消息", hint: "未 @ 机器人的群内普通发言" },
  { preset: "mention_group", label: "@ 机器人", hint: "群内显式 @ 机器人唤醒" },
  { preset: "rich_parts", label: "带提及消息链", hint: "包含 mention + text 结构化 parts" },
  { preset: "channel_button", label: "按钮点击交互", hint: "频道内交互按钮回调 (v2)" },
  { preset: "topic_button", label: "话题按钮交互", hint: "话题/子线程内交互按钮回调 (v2)" },
  { preset: "board_event", label: "看板事件", hint: "只读看板资源消息（验证不兼容拦截）" },
];

const DECISION_META = {
  matched: { label: "命中", tone: "success" },
  skipped: { label: "跳过", tone: "neutral" },
  incompatible: { label: "不兼容", tone: "danger" },
} as const;

function formatTtl(ttlMs?: number): string | null {
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) return null;
  const mins = Math.round(ttlMs / 60_000);
  if (mins >= 60) return `窗口 ${Math.round(mins / 60)} 小时`;
  if (mins >= 1) return `窗口 ${mins} 分钟`;
  return `窗口 ${Math.max(1, Math.round(ttlMs / 1000))} 秒`;
}

export function WorldExplainPanel({ overview }: { overview: WorldOverviewResponse }) {
  const [selectedScopeKey, setSelectedScopeKey] = useState<string>(
    overview.scopes[0]?.scopeKey ?? "",
  );
  const [platform, setPlatform] = useState<WorldPlatform | "board">(
    overview.scopes[0]?.platform ?? "discord",
  );
  const [preset, setPreset] = useState<WorldExplainPreset>("mention_group");
  const [customText, setCustomText] = useState("");
  const [overrideMention, setOverrideMention] = useState(false);
  const [mentioned, setMentioned] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<WorldExplainResponse | null>(null);

  const selectedScope = overview.scopes.find((s) => s.scopeKey === selectedScopeKey) ?? null;

  const runExplain = async (nextPreset?: WorldExplainPreset) => {
    const activePreset = nextPreset ?? preset;
    setRunning(true);
    setError(null);
    try {
      const effectivePlatform =
        activePreset === "board_event"
          ? "board"
          : (selectedScope?.platform ?? platform);
      const res = await explainWorldRouting({
        preset: activePreset,
        ...(selectedScope && activePreset !== "board_event"
          ? { scopeKey: selectedScope.scopeKey }
          : {}),
        platform: effectivePlatform,
        ...(customText.trim() !== "" ? { text: customText.trim() } : {}),
        ...(overrideMention ? { mentioned } : {}),
      });
      setResult(res);
    } catch (err) {
      setError(friendlyWorldError(err, "路由预演暂时不可用，请稍后重试。"));
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="space-y-3">
      <Notice tone="info">
        无副作用预演模式：仅模拟规则匹配与能力评估，<strong>绝不写入本地历史、不触发模型任务、不向外部平台发送消息</strong>。
      </Notice>

      {/* Target Scope / Platform Selector */}
      <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <FieldLabel>目标空间</FieldLabel>
            <select
              value={selectedScopeKey}
              onChange={(e) => {
                const next = e.target.value;
                setSelectedScopeKey(next);
                const found = overview.scopes.find((s) => s.scopeKey === next);
                if (found) setPlatform(found.platform);
              }}
              className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg"
            >
              <option value="">按平台全局预演（评估所有规则）</option>
              {overview.scopes.map((s) => (
                <option key={s.scopeKey} value={s.scopeKey}>
                  [{s.platformLabel}] {s.chatLabel}
                  {s.topicLabel ? ` / ${s.topicLabel}` : ""}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <FieldLabel>模拟来源平台</FieldLabel>
            <select
              value={preset === "board_event" ? "board" : platform}
              disabled={preset === "board_event" || Boolean(selectedScope)}
              onChange={(e) => setPlatform(e.target.value as WorldPlatform | "board")}
              className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg disabled:opacity-60"
            >
              <option value="qq">QQ</option>
              <option value="feishu">飞书</option>
              <option value="telegram">Telegram</option>
              <option value="discord">Discord</option>
              <option value="board">看板（只读示例适配器）</option>
            </select>
          </div>
        </div>

        {/* One-Click Scenario Pills */}
        <div className="space-y-1.5">
          <FieldLabel>一键预演场景</FieldLabel>
          <div className="flex flex-wrap gap-1.5">
            {SCENARIO_PILLS.map((pill) => {
              const active = preset === pill.preset;
              return (
                <button
                  key={pill.preset}
                  type="button"
                  title={pill.hint}
                  onClick={() => {
                    setPreset(pill.preset);
                    setOverrideMention(false);
                  }}
                  className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${
                    active
                      ? "border-accent bg-accent/12 font-medium text-fg"
                      : "border-line bg-surface-subtle/50 text-fg-subtle hover:bg-surface-subtle hover:text-fg"
                  }`}
                >
                  {pill.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Optional Custom Text & Mention Override */}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto]">
          <Input
            value={customText}
            onChange={(e) => setCustomText(e.target.value)}
            placeholder="可选：输入自定义测试正文（留空则使用场景默认样例）"
          />
          <div className="flex items-center gap-2 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-1">
            <span className="whitespace-nowrap text-[11px] text-fg-subtle">手动覆盖 @ 提及</span>
            <Switch
              checked={overrideMention ? mentioned : preset !== "plain_group" && preset !== "board_event"}
              onChange={(next) => {
                setOverrideMention(true);
                setMentioned(next);
              }}
            />
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <span className="text-[11px] text-fg-muted">
            {SCENARIO_PILLS.find((p) => p.preset === preset)?.hint}
          </span>
          <Button
            variant="primary"
            size="sm"
            disabled={running}
            onClick={() => void runExplain()}
          >
            {running ? "预演评估中…" : "运行无副作用预演"}
          </Button>
        </div>
      </div>

      {error && <Notice tone="danger">{error}</Notice>}

      {/* Explain Result */}
      {result && (
        <div className="space-y-3 rounded-xl border border-line bg-surface p-3">
          {/* Event Summary Header */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone="success" size="sm">
                无副作用 · 未写入未外发
              </Badge>
              <Badge tone="info" size="sm">
                {result.eventSummary.type} v{result.eventSummary.version}
              </Badge>
              <Badge tone="neutral" size="sm">
                资源：{result.eventSummary.kind}
              </Badge>
              {result.eventSummary.hasParts && (
                <Badge tone="info" size="sm">
                  消息链 {result.eventSummary.partsCount ?? 0} 段 parts
                </Badge>
              )}
            </div>
            <span className="text-[11px] text-fg-muted">
              平台：{result.eventSummary.platform}
            </span>
          </div>

          {/* Per-Binding Routing Match List */}
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-fg">
              挂载规则匹配评估（{result.matches.length}）
            </div>
            <div className="space-y-1.5">
              {result.matches.map((m, idx) => {
                const meta = DECISION_META[m.decision];
                const compatMeta = m.compatibility
                  ? COMPATIBILITY_BADGE_META[m.compatibility.status]
                  : null;
                return (
                  <div
                    key={`${m.bindingName}-${idx}`}
                    className="space-y-1 rounded-lg border border-line/70 bg-surface-subtle/40 px-2.5 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge tone={meta.tone} size="sm">
                          {meta.label}
                        </Badge>
                        <span className="font-medium text-fg">{m.bindingName}</span>
                        {m.sessionId && (
                          <span className="text-[11px] text-fg-muted">会话：{m.sessionId}</span>
                        )}
                      </div>
                      {compatMeta && m.compatibility?.status !== "compatible" && (
                        <Badge tone={compatMeta.tone} size="sm">
                          {compatMeta.label}
                        </Badge>
                      )}
                    </div>
                    <div className="leading-relaxed text-fg-subtle">{m.reason}</div>
                    {m.compatibility && m.compatibility.warnings.length > 0 && (
                      <div className="text-[11px] text-amber-600 dark:text-amber-400">
                        兼容性提示：{m.compatibility.warnings.join("；")}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Dynamic Per-Event Available Actions */}
          <div className="space-y-1.5 border-t border-line/70 pt-2.5">
            <div className="text-xs font-medium text-fg">当前事件动态可用动作清单</div>
            <div className="space-y-1.5">
              {result.actions.map((act) => {
                const ttl = formatTtl(act.ttlMs);
                return (
                  <div
                    key={act.name}
                    className={`flex flex-wrap items-start justify-between gap-2 rounded-lg border px-2.5 py-2 text-xs ${
                      act.available
                        ? "border-line/70 bg-surface"
                        : "border-line/50 bg-surface-subtle/30 opacity-80"
                    }`}
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge tone={act.available ? "success" : "neutral"} size="sm">
                          {act.available ? "可用" : "不可用"}
                        </Badge>
                        <span className="font-mono text-[11px] font-medium text-fg">
                          {act.name}
                        </span>
                        {ttl && (
                          <span className="text-[11px] text-fg-muted">({ttl})</span>
                        )}
                      </div>
                      <div className="text-[11px] leading-relaxed text-fg-muted">{act.reason}</div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
