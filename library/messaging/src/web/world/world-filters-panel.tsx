/**
 * Dual-Direction Hook Filters Panel ("双向过滤脚本（被动收 / 发）"):
 * Renders "被动接收脚本（进 AI 前）" & "被动发送脚本（发出前）" subsections,
 * one-click "开启防连发合批 (4秒)", and the collapsible "新增过滤规则" form.
 */
import { useMemo, useState } from "react";
import { Badge, Button, toastError, toastSuccess } from "@prismshadow/penguin-ui";
import {
  normalizeWorldHookFilterDirection,
  type WorldBindingRecord,
  type WorldHookFilterDirection,
  type WorldHookFilterOnError,
  type WorldHookFilterRule,
  type WorldInboundFilterKind,
} from "../../world-vocabulary";
import {
  deleteWorldFilter,
  friendlyWorldError,
  upsertWorldFilter,
  type UpsertWorldFilterInput,
} from "./world-api";

function formatDebounceWindowLabel(config?: Record<string, unknown>): string | null {
  const ms = typeof config?.windowMs === "number" ? config.windowMs : undefined;
  if (!ms || ms <= 0) return null;
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}秒合批`;
  return `${ms}ms`;
}

export interface WorldFiltersPanelProps {
  filters: readonly WorldHookFilterRule[];
  bindings: readonly WorldBindingRecord[];
  selectedScopeKey: string | null;
  busy: boolean;
  onUpsertFilter?: (input: UpsertWorldFilterInput) => Promise<void>;
  onDeleteFilter?: (name: string) => Promise<void>;
  onRefresh: () => Promise<void>;
}

export function WorldFiltersPanel({
  filters,
  bindings,
  selectedScopeKey,
  busy,
  onUpsertFilter,
  onDeleteFilter,
  onRefresh,
}: WorldFiltersPanelProps) {
  const [filterBusy, setFilterBusy] = useState(false);
  const [filterFormOpen, setFilterFormOpen] = useState(false);
  const [filterDirection, setFilterDirection] = useState<WorldHookFilterDirection>("inbound");
  const [filterName, setFilterName] = useState("");
  const [filterBindingName, setFilterBindingName] = useState("");
  const [filterScopeKey, setFilterScopeKey] = useState("");
  const [filterKind, setFilterKind] = useState<WorldInboundFilterKind>("command");
  const [filterCommand, setFilterCommand] = useState("");
  const [filterArgs, setFilterArgs] = useState("");
  const [filterTimeoutMs, setFilterTimeoutMs] = useState("5000");
  const [filterDebounceMs, setFilterDebounceMs] = useState("4000");
  const [filterOnError, setFilterOnError] = useState<WorldHookFilterOnError>("drop");

  const inboundHookFilters = useMemo(
    () =>
      filters.filter((rule) => normalizeWorldHookFilterDirection(rule.direction) === "inbound"),
    [filters],
  );
  const outboundHookFilters = useMemo(
    () =>
      filters.filter((rule) => normalizeWorldHookFilterDirection(rule.direction) === "outbound"),
    [filters],
  );

  const handleEnableDefaultDebounce = async () => {
    const input: UpsertWorldFilterInput = {
      name: "default-debounce",
      scopeKey: selectedScopeKey || "*",
      kind: "debounce",
      config: { windowMs: 4000 },
    };
    setFilterBusy(true);
    try {
      if (onUpsertFilter) {
        await onUpsertFilter(input);
      } else {
        await upsertWorldFilter(input);
        toastSuccess("已开启防连发合批 (4秒)");
        await onRefresh();
      }
    } catch (err) {
      if (!onUpsertFilter) {
        toastError(friendlyWorldError(err, "开启防连发合批失败，请稍后重试。"));
      }
    } finally {
      setFilterBusy(false);
    }
  };

  const handleToggleFilterForm = () => {
    setFilterFormOpen((prev) => {
      const next = !prev;
      if (next && !filterScopeKey.trim()) {
        setFilterScopeKey(selectedScopeKey || "*");
      }
      return next;
    });
  };

  const handleFilterDirectionChange = (nextDirection: WorldHookFilterDirection) => {
    setFilterDirection(nextDirection);
    if (nextDirection === "outbound") {
      setFilterKind("command");
      if (filterOnError === "dispatch") {
        setFilterOnError("drop");
      }
    } else if (filterOnError === "send") {
      setFilterOnError("drop");
    }
  };

  const handleFilterBindingChange = (nextBindingName: string) => {
    setFilterBindingName(nextBindingName);
    if (nextBindingName) {
      const matched = bindings.find((b) => b.name === nextBindingName);
      if (matched) {
        setFilterScopeKey(matched.scopeKey);
      }
    }
  };

  const handleSubmitFilterForm = async () => {
    const trimmedName = filterName.trim();
    if (!trimmedName) {
      toastError("请先填写过滤规则名称。");
      return;
    }
    const effectiveKind: WorldInboundFilterKind =
      filterDirection === "outbound" ? "command" : filterKind;
    let config: Record<string, unknown>;
    if (effectiveKind === "debounce") {
      const parsedWindow = Number(filterDebounceMs);
      const windowMs =
        Number.isFinite(parsedWindow) && parsedWindow >= 200 ? Math.round(parsedWindow) : 4000;
      config = { windowMs };
    } else {
      const trimmedCommand = filterCommand.trim();
      if (!trimmedCommand) {
        toastError("请先填写要执行的脚本命令。");
        return;
      }
      const args = filterArgs.trim() ? filterArgs.trim().split(/\s+/) : [];
      const parsedTimeout = Number(filterTimeoutMs);
      config = {
        command: trimmedCommand,
        ...(args.length > 0 ? { args } : {}),
        ...(Number.isFinite(parsedTimeout) && parsedTimeout > 0
          ? { timeoutMs: Math.round(parsedTimeout) }
          : {}),
      };
    }

    const input: UpsertWorldFilterInput = {
      name: trimmedName,
      scopeKey: filterScopeKey.trim() || selectedScopeKey || "*",
      direction: filterDirection,
      ...(filterBindingName.trim() ? { bindingName: filterBindingName.trim() } : {}),
      kind: effectiveKind,
      config,
      onError: filterOnError,
      enabled: true,
    };

    setFilterBusy(true);
    try {
      if (onUpsertFilter) {
        await onUpsertFilter(input);
      } else {
        await upsertWorldFilter(input);
        toastSuccess(
          filterDirection === "outbound"
            ? `已保存被动发送脚本「${trimmedName}」`
            : `已保存被动接收脚本「${trimmedName}」`,
        );
        await onRefresh();
      }
      setFilterName("");
      setFilterBindingName("");
      setFilterCommand("");
      setFilterArgs("");
      setFilterTimeoutMs("5000");
      setFilterDebounceMs("4000");
      setFilterOnError("drop");
      setFilterFormOpen(false);
    } catch (err) {
      if (!onUpsertFilter) {
        toastError(friendlyWorldError(err, "保存过滤规则失败，请稍后重试。"));
      }
    } finally {
      setFilterBusy(false);
    }
  };

  const handleDeleteFilter = async (name: string) => {
    setFilterBusy(true);
    try {
      if (onDeleteFilter) {
        await onDeleteFilter(name);
      } else {
        await deleteWorldFilter(name);
        toastSuccess(`已移除过滤规则「${name}」`);
        await onRefresh();
      }
    } catch (err) {
      if (!onDeleteFilter) {
        toastError(friendlyWorldError(err, "移除过滤规则失败，请稍后重试。"));
      }
    } finally {
      setFilterBusy(false);
    }
  };

  const renderFilterRuleCard = (rule: WorldHookFilterRule) => {
    const direction = normalizeWorldHookFilterDirection(rule.direction);
    const windowLabel =
      rule.kind === "debounce" ? formatDebounceWindowLabel(rule.config) : null;
    const isFailClosed = rule.onError !== "dispatch" && rule.onError !== "send";
    const commandPreview =
      rule.kind === "command" && typeof rule.config?.command === "string"
        ? [
            rule.config.command,
            ...(Array.isArray(rule.config.args) ? rule.config.args.map(String) : []),
          ]
            .join(" ")
            .trim()
        : null;
    const timeoutMs =
      rule.kind === "command" && typeof rule.config?.timeoutMs === "number"
        ? rule.config.timeoutMs
        : null;

    return (
      <div
        key={rule.name}
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line/70 bg-surface px-2.5 py-1.5"
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={direction === "outbound" ? "attention" : "info"} size="sm">
              {direction === "outbound" ? "被动发送" : "被动接收"}
            </Badge>
            <span className="font-medium text-fg">{rule.name}</span>
            <Badge tone={rule.kind === "debounce" ? "info" : "neutral"} size="sm">
              {rule.kind === "debounce" ? "连发防抖" : "自定义脚本"}
            </Badge>
            {windowLabel && (
              <Badge tone="neutral" size="sm">
                {windowLabel}
              </Badge>
            )}
            <Badge tone={rule.bindingName ? "info" : "neutral"} size="sm">
              {rule.bindingName
                ? `绑定专属：${rule.bindingName}`
                : `空间/通配：${rule.scopeKey}`}
            </Badge>
            {isFailClosed ? (
              <Badge tone="success" size="sm">
                异常默认拦截
              </Badge>
            ) : (
              <Badge tone="attention" size="sm">
                {rule.onError === "send" ? "异常仍发出" : "异常仍放行"}
              </Badge>
            )}
            <Badge tone={rule.enabled ? "success" : "neutral"} size="sm">
              {rule.enabled ? "已启用" : "已暂停"}
            </Badge>
          </div>
          {(commandPreview || rule.bindingName) && (
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-muted">
              {commandPreview && (
                <span className="truncate font-mono">
                  脚本：{commandPreview}
                  {timeoutMs ? ` (${timeoutMs}ms)` : ""}
                </span>
              )}
              {rule.bindingName && (
                <span className="truncate font-mono">作用范围：{rule.scopeKey}</span>
              )}
            </div>
          )}
        </div>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy || filterBusy}
          onClick={() => void handleDeleteFilter(rule.name)}
        >
          移除
        </Button>
      </div>
    );
  };

  return (
    <div className="space-y-2.5 rounded-xl border border-line/80 bg-surface-subtle/40 p-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-fg">双向过滤脚本（被动收 / 发）</span>
          {filters.length > 0 && (
            <Badge tone="info" size="sm">
              {filters.length} 条规则
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            disabled={busy || filterBusy}
            onClick={() => void handleEnableDefaultDebounce()}
          >
            开启防连发合批 (4秒)
          </Button>
          <Button
            variant={filterFormOpen ? "primary" : "secondary"}
            size="sm"
            aria-expanded={filterFormOpen}
            disabled={busy || filterBusy}
            onClick={handleToggleFilterForm}
          >
            {filterFormOpen ? "收起表单" : "+ 新增过滤规则"}
          </Button>
        </div>
      </div>

      {filterFormOpen && (
        <div className="space-y-2 rounded-lg border border-line bg-surface p-2.5">
          <div className="text-xs font-medium text-fg">新增过滤规则</div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-fg-subtle">过滤方向</span>
              <select
                aria-label="过滤方向"
                value={filterDirection}
                onChange={(e) =>
                  handleFilterDirectionChange(e.target.value as WorldHookFilterDirection)
                }
                className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                <option value="inbound">被动接收（进 AI 前）</option>
                <option value="outbound">被动发送（发出前）</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-fg-subtle">规则名称</span>
              <input
                type="text"
                aria-label="规则名称"
                value={filterName}
                onChange={(e) => setFilterName(e.target.value)}
                placeholder={
                  filterDirection === "outbound"
                    ? "例如：mask-internal-ip"
                    : "例如：sample-30pct"
                }
                className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg placeholder:text-fg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-fg-subtle">
                绑定专属（可选）
              </span>
              <select
                aria-label="挂载到绑定"
                value={filterBindingName}
                onChange={(e) => handleFilterBindingChange(e.target.value)}
                className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                <option value="">按空间/通配生效（不限单条绑定）</option>
                {bindings.map((b) => (
                  <option key={b.name} value={b.name}>
                    绑定专属：{b.name}（{b.chatLabel}
                    {b.topicLabel ? ` / ${b.topicLabel}` : ""}）
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-fg-subtle">
                作用范围（scopeKey 或通配 *）
              </span>
              <input
                type="text"
                aria-label="作用范围"
                value={filterScopeKey}
                onChange={(e) => setFilterScopeKey(e.target.value)}
                placeholder="* 或 telegram/* 或具体 scopeKey"
                className="h-8 w-full rounded-control border border-line bg-surface px-2 font-mono text-xs text-fg placeholder:text-fg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-fg-subtle">规则类型</span>
              <select
                aria-label="规则类型"
                value={filterDirection === "outbound" ? "command" : filterKind}
                onChange={(e) => setFilterKind(e.target.value as WorldInboundFilterKind)}
                className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                <option value="command">自定义脚本</option>
                {filterDirection === "inbound" && <option value="debounce">连发防抖</option>}
              </select>
            </label>
            <label className="space-y-1">
              <span className="block text-[11px] font-medium text-fg-subtle">
                脚本异常兜底策略
              </span>
              <select
                aria-label="异常兜底策略"
                value={filterOnError}
                onChange={(e) => setFilterOnError(e.target.value as WorldHookFilterOnError)}
                className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              >
                <option value="drop">异常安全拦截（推荐）</option>
                {filterDirection === "inbound" ? (
                  <option value="dispatch">异常时仍放行进 AI</option>
                ) : (
                  <option value="send">异常时照常发出（不推荐）</option>
                )}
              </select>
            </label>
          </div>

          {filterDirection === "inbound" && filterKind === "debounce" ? (
            <label className="block space-y-1">
              <span className="block text-[11px] font-medium text-fg-subtle">
                合批等待窗口（毫秒）
              </span>
              <input
                type="number"
                aria-label="合批等待窗口（毫秒）"
                min={200}
                step={500}
                value={filterDebounceMs}
                onChange={(e) => setFilterDebounceMs(e.target.value)}
                className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              />
            </label>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <label className="space-y-1 sm:col-span-2">
                <span className="block text-[11px] font-medium text-fg-subtle">脚本命令</span>
                <input
                  type="text"
                  aria-label="脚本命令"
                  value={filterCommand}
                  onChange={(e) => setFilterCommand(e.target.value)}
                  placeholder={
                    filterDirection === "outbound"
                      ? "例如：node ./scripts/mask-ip.mjs"
                      : "例如：node ./scripts/sample-30pct.mjs"
                  }
                  className="h-8 w-full rounded-control border border-line bg-surface px-2 font-mono text-xs text-fg placeholder:text-fg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                />
              </label>
              <label className="space-y-1">
                <span className="block text-[11px] font-medium text-fg-subtle">
                  超时（毫秒）
                </span>
                <input
                  type="number"
                  aria-label="超时时间（毫秒）"
                  min={200}
                  step={500}
                  value={filterTimeoutMs}
                  onChange={(e) => setFilterTimeoutMs(e.target.value)}
                  className="h-8 w-full rounded-control border border-line bg-surface px-2 text-xs text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                />
              </label>
              <label className="space-y-1 sm:col-span-3">
                <span className="block text-[11px] font-medium text-fg-subtle">
                  命令参数（空格分隔，可选）
                </span>
                <input
                  type="text"
                  aria-label="命令参数"
                  value={filterArgs}
                  onChange={(e) => setFilterArgs(e.target.value)}
                  placeholder="例如：--strict --redact-ip"
                  className="h-8 w-full rounded-control border border-line bg-surface px-2 font-mono text-xs text-fg placeholder:text-fg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                />
              </label>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <span className="text-[11px] text-fg-muted">
              脚本在独立子进程执行，绝不传入任何平台密钥或 Token。
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                variant="secondary"
                size="sm"
                disabled={filterBusy}
                onClick={() => setFilterFormOpen(false)}
              >
                取消
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={
                  busy ||
                  filterBusy ||
                  !filterName.trim() ||
                  ((filterDirection === "outbound" || filterKind === "command") &&
                    !filterCommand.trim())
                }
                onClick={() => void handleSubmitFilterForm()}
              >
                {filterBusy ? "保存中…" : "保存过滤规则"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Subsection 1: Inbound Hook Filters */}
      <div className="space-y-1.5 rounded-lg border border-line/70 bg-surface/60 p-2">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-fg">被动接收脚本（进 AI 前）</span>
            {inboundHookFilters.length > 0 && (
              <Badge tone="info" size="sm">
                {inboundHookFilters.length} 条
              </Badge>
            )}
          </div>
        </div>
        <div className="text-[11px] leading-relaxed text-fg-muted">
          决定群消息是否唤醒 AI，可配防抖合批或自定义脚本（如 30% 概率触发）
        </div>
        {inboundHookFilters.length > 0 ? (
          <div className="space-y-1.5">{inboundHookFilters.map(renderFilterRuleCard)}</div>
        ) : (
          <div className="rounded-md border border-dashed border-line/70 px-2 py-1.5 text-[11px] text-fg-muted">
            暂未配置被动接收脚本；需要把连发消息自动合并后再唤醒 AI，点上方「开启防连发合批 (4秒)」或「+ 新增过滤规则」。
          </div>
        )}
      </div>

      {/* Subsection 2: Outbound Hook Filters */}
      <div className="space-y-1.5 rounded-lg border border-line/70 bg-surface/60 p-2">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-fg">被动发送脚本（发出前）</span>
            {outboundHookFilters.length > 0 && (
              <Badge tone="attention" size="sm">
                {outboundHookFilters.length} 条
              </Badge>
            )}
          </div>
        </div>
        <div className="text-[11px] leading-relaxed text-fg-muted">
          在自动回复发出前拦截或改写内容（如内网 IP 打码、屏蔽内部草稿；脚本异常默认安全拦截不发）
        </div>
        {outboundHookFilters.length > 0 ? (
          <div className="space-y-1.5">{outboundHookFilters.map(renderFilterRuleCard)}</div>
        ) : (
          <div className="rounded-md border border-dashed border-line/70 px-2 py-1.5 text-[11px] text-fg-muted">
            暂未配置被动发送脚本；如需发出前脱敏或拦截草稿，点上方「+ 新增过滤规则」并选择「被动发送（发出前）」。
          </div>
        )}
      </div>

      <div className="text-[11px] leading-relaxed text-fg-muted">
        提示：也可在终端执行{" "}
        <code className="rounded bg-surface px-1 font-mono text-fg">penguin world filter set</code>
        （支持 <code className="font-mono text-fg">--direction inbound|outbound</code> 与{" "}
        <code className="font-mono text-fg">--binding</code>）挂载自定义过滤脚本。
      </div>
    </div>
  );
}
