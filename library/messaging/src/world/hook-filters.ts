/**
 * World Symmetric Inbound & Outbound Hook Filter Engine.
 *
 * Implements the v2 dual-ended scriptable hook protocol (stdin JSON -> stdout JSON):
 * - Zero secret leakage into child processes (`sanitizeFilterChildEnv`)
 * - Forced timeout enforcement (default 5000ms, clamped 500-30000ms)
 * - Wildcard/scope rules (`!rule.bindingName`) followed by Binding-attached rules
 *   (`rule.bindingName === primary.name || rule.name === primary.inboundFilter/outboundFilter`)
 * - Strict fail-closed `onError` defaults (`drop` on both directions; outbound ONLY sends
 *   on error when `onError === "send"` is explicitly configured, inbound ONLY dispatches on
 *   error when `onError === "dispatch"` is explicitly configured)
 * - Debounce coalescing filter & deferred scope buffer types
 *
 * ZERO imports from `../world-live-controller.js` or sibling `./world/*.ts` modules.
 */
import { spawn } from "node:child_process";
import type { UpsertWorldInboundFilterInput } from "../repos/world-state.js";
import {
  normalizeWorldHookFilterDirection,
  normalizeWorldHookFilterOnError,
  type WorldActivityEntry,
  type WorldActivityKind,
  type WorldBindingRecord,
  type WorldHookFilterDirection,
  type WorldHookFilterOnError,
  type WorldHookFilterRule,
  type WorldInboundFilterContext,
  type WorldInboundFilterDecision,
  type WorldInboundFilterFn,
  type WorldOutboundFilterContext,
  type WorldOutboundFilterDecision,
  type WorldPlatform,
  type WorldSenderTrustTier,
} from "../world-vocabulary.js";

export const PERSISTED_FILTER_PREFIX = "persisted:";
export const DEFAULT_COMMAND_FILTER_TIMEOUT_MS = 5_000;
export const MIN_COMMAND_FILTER_TIMEOUT_MS = 500;
export const MAX_COMMAND_FILTER_TIMEOUT_MS = 30_000;
export const MAX_COMMAND_FILTER_STDIO_BYTES = 256 * 1024;

/** Env key deny-pattern: strips ANY secret/credential/token/key/pem variable before spawning filter scripts. */
const SECRET_ENV_KEY_RE = /TOKEN|SECRET|KEY|PASSWORD|PASSWD|COOKIE|AUTH|CREDENTIAL|PEM/i;

export type WorldOutboundFilterFn = (
  ctx: WorldOutboundFilterContext,
) => Promise<WorldOutboundFilterDecision> | WorldOutboundFilterDecision;

export type {
  WorldHookFilterDirection,
  WorldHookFilterOnError,
  WorldHookFilterRule,
  WorldInboundFilterContext,
  WorldInboundFilterDecision,
  WorldInboundFilterFn,
  WorldOutboundFilterContext,
  WorldOutboundFilterDecision,
};

export interface DeferredScopeMessageItem {
  eventId: string;
  senderId: string;
  senderName?: string;
  text: string;
  timestampMs: number;
}

export interface DeferredScopeBuffer<TLatest = unknown> {
  timer: ReturnType<typeof setTimeout> | null;
  messages: DeferredScopeMessageItem[];
  latest: TLatest;
}

export interface HookFilterActivityReporter {
  (input: {
    kind: WorldActivityKind;
    status: WorldActivityEntry["status"];
    platform?: WorldPlatform;
    scopeKey?: string;
    chatLabel?: string;
    sessionId?: string;
    summary: string;
    detail?: string;
  }): void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asNonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * Builds a minimal, secret-free child process environment for external hook scripts.
 * Explicitly strips ANY env var whose key matches
 * `/TOKEN|SECRET|KEY|PASSWORD|PASSWD|COOKIE|AUTH|CREDENTIAL|PEM/i`.
 */
export function sanitizeFilterChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Record<string, string | undefined>,
): Record<string, string> {
  const safe: Record<string, string> = {};
  const copyFiltered = (src: Record<string, string | undefined>) => {
    for (const [key, val] of Object.entries(src)) {
      if (typeof val !== "string") continue;
      if (SECRET_ENV_KEY_RE.test(key)) continue;
      safe[key] = val;
    }
  };
  copyFiltered(baseEnv);
  if (extraEnv) {
    copyFiltered(extraEnv);
  }
  return safe;
}

export interface ExecuteExternalHookScriptArgs {
  command: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  payload: unknown;
  env?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string | undefined>;
  maxStdioBytes?: number;
}

export type ExecuteExternalHookScriptResult =
  | {
      ok: true;
      stdout: string;
      stderr: string;
      parsed: Record<string, unknown>;
    }
  | {
      ok: false;
      errorCode: "spawn_failed" | "timeout" | "process_error" | "non_zero_exit" | "invalid_json";
      detail: string;
      stdout?: string;
      stderr?: string;
    };

function parseJsonObjectFromStdout(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  const tryParse = (raw: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(trimmed);
  if (direct) return direct;

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length > 0) {
    return tryParse(lines[lines.length - 1]!);
  }
  return null;
}

/**
 * Spawns an external hook script with sanitized env, stdin JSON payload, forced timeout
 * (default 5000ms, clamped 500-30000ms), and stdout JSON object parser.
 */
export function executeExternalHookScript(
  args: ExecuteExternalHookScriptArgs,
): Promise<ExecuteExternalHookScriptResult> {
  const command = args.command.trim();
  const argv = (args.args ?? []).map((item) => String(item));
  const rawTimeout = Number(args.timeoutMs);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.max(
          MIN_COMMAND_FILTER_TIMEOUT_MS,
          Math.min(MAX_COMMAND_FILTER_TIMEOUT_MS, Math.floor(rawTimeout)),
        )
      : DEFAULT_COMMAND_FILTER_TIMEOUT_MS;
  const maxStdio = args.maxStdioBytes ?? MAX_COMMAND_FILTER_STDIO_BYTES;
  const cwd = asNonEmpty(args.cwd);
  const childEnv = sanitizeFilterChildEnv(args.env ?? process.env, args.extraEnv);

  return new Promise<ExecuteExternalHookScriptResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (res: ExecuteExternalHookScriptResult) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(res);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, argv, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: childEnv,
        ...(cwd ? { cwd } : {}),
      });
    } catch (err) {
      finish({
        ok: false,
        errorCode: "spawn_failed",
        detail: `spawn_failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
      finish({
        ok: false,
        errorCode: "timeout",
        detail: `timeout after ${timeoutMs}ms`,
        stdout,
        stderr,
      });
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < maxStdio) {
        stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < maxStdio) {
        stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    });

    child.stdin?.on("error", () => {
      // Ignore EPIPE when filter exits before reading stdin completely.
    });

    child.on("error", (err) => {
      finish({
        ok: false,
        errorCode: "process_error",
        detail: `process_error: ${err.message}`,
        stdout,
        stderr,
      });
    });

    child.on("close", (code, signal) => {
      if (timedOut) {
        finish({
          ok: false,
          errorCode: "timeout",
          detail: `timeout after ${timeoutMs}ms`,
          stdout,
          stderr,
        });
        return;
      }
      if (code !== 0) {
        const errSnippet = stderr.trim().slice(0, 180);
        finish({
          ok: false,
          errorCode: "non_zero_exit",
          detail: `exit_code=${code ?? "null"}${signal ? ` signal=${signal}` : ""}${errSnippet ? ` stderr=${errSnippet}` : ""}`,
          stdout,
          stderr,
        });
        return;
      }
      const parsed = parseJsonObjectFromStdout(stdout);
      if (!parsed) {
        finish({
          ok: false,
          errorCode: "invalid_json",
          detail: "invalid_json_decision",
          stdout,
          stderr,
        });
        return;
      }
      finish({ ok: true, stdout, stderr, parsed });
    });

    try {
      child.stdin?.end(JSON.stringify(args.payload));
    } catch {
      // Ignore stdin write errors; close/error handler will settle.
    }
  });
}

export function parseInboundDecisionObject(
  obj: Record<string, unknown>,
): WorldInboundFilterDecision | null {
  const action = obj.action;
  const reason = asNonEmpty(obj.reason);
  if (action === "drop") {
    return { action: "drop", ...(reason ? { reason } : {}) };
  }
  if (action === "defer") {
    const rawDelay = Number(obj.delayMs);
    const delayMs =
      Number.isFinite(rawDelay) && rawDelay > 0
        ? Math.max(1, Math.min(60_000, Math.floor(rawDelay)))
        : 1_000;
    return { action: "defer", delayMs, ...(reason ? { reason } : {}) };
  }
  if (action === "dispatch") {
    const textOverride = typeof obj.textOverride === "string" ? obj.textOverride : undefined;
    return {
      action: "dispatch",
      ...(textOverride !== undefined ? { textOverride } : {}),
      ...(reason ? { reason } : {}),
    };
  }
  return null;
}

export function parseOutboundDecisionObject(
  obj: Record<string, unknown>,
): WorldOutboundFilterDecision | null {
  const action = obj.action;
  const reason = asNonEmpty(obj.reason);
  if (action === "drop") {
    return { action: "drop", ...(reason ? { reason } : {}) };
  }
  if (action === "send") {
    const textOverride = typeof obj.textOverride === "string" ? obj.textOverride : undefined;
    const markdown = typeof obj.markdown === "boolean" ? obj.markdown : undefined;
    return {
      action: "send",
      ...(textOverride !== undefined ? { textOverride } : {}),
      ...(markdown !== undefined ? { markdown } : {}),
      ...(reason ? { reason } : {}),
    };
  }
  return null;
}

/**
 * Minimal, zero-business-assumption reference InboundFilter that coalesces rapid bursts
 * of messages on the same `scopeKey` within `windowMs` (capped at `maxWaitMs`), then
 * dispatches once with the combined newline-joined `textOverride`.
 */
export function createDebounceInboundFilter(opts?: {
  windowMs?: number;
  maxWaitMs?: number;
}): WorldInboundFilterFn {
  const windowMs = Math.max(0, Math.floor(opts?.windowMs ?? 1_500));
  const maxWaitMs = Math.max(windowMs, Math.floor(opts?.maxWaitMs ?? Math.max(windowMs * 4, 8_000)));
  const scopeWindows = new Map<string, { firstAt: number; lastAt: number; lastEventId: string }>();

  return (ctx: WorldInboundFilterContext): WorldInboundFilterDecision => {
    if (windowMs <= 0) {
      return { action: "dispatch" };
    }
    const now = Date.now();
    const state = scopeWindows.get(ctx.scopeKey);
    const isTimerWakeup = Boolean(
      ctx.deferredMessages &&
        ctx.deferredMessages.some((m) => m.eventId === ctx.eventId) &&
        state?.lastEventId === ctx.eventId,
    );

    if (isTimerWakeup) {
      scopeWindows.delete(ctx.scopeKey);
      const combined = (ctx.deferredMessages ?? [])
        .map((m) => m.text.trim())
        .filter((t) => t.length > 0)
        .join("\n");
      return {
        action: "dispatch",
        ...(combined ? { textOverride: combined } : {}),
        reason: "debounce_flushed",
      };
    }

    const firstAt = state ? state.firstAt : now;
    const waited = now - firstAt;
    if (state && waited >= maxWaitMs) {
      scopeWindows.delete(ctx.scopeKey);
      const seen = new Set<string>();
      const parts: string[] = [];
      for (const m of [...(ctx.deferredMessages ?? []), { eventId: ctx.eventId, text: ctx.text }]) {
        if (seen.has(m.eventId)) continue;
        seen.add(m.eventId);
        const t = m.text.trim();
        if (t) parts.push(t);
      }
      const combined = parts.join("\n");
      return {
        action: "dispatch",
        ...(combined ? { textOverride: combined } : {}),
        reason: "debounce_max_wait",
      };
    }

    scopeWindows.set(ctx.scopeKey, { firstAt, lastAt: now, lastEventId: ctx.eventId });
    const remaining = Math.max(1, Math.min(windowMs, maxWaitMs - waited));
    return {
      action: "defer",
      delayMs: remaining,
      reason: "debounce_wait",
    };
  };
}

/**
 * Matches a persisted HookFilter rule's `scopeKey` pattern against an event `scopeKey`.
 * Supports `"*"`, exact equality, or prefix wildcards ending with `"*"` (e.g. `"telegram/*"`).
 */
export function matchesFilterScope(ruleScopeKey: string, eventScopeKey: string): boolean {
  const rule = ruleScopeKey.trim();
  const event = eventScopeKey.trim();
  if (!rule || rule === "*") return true;
  if (rule === event) return true;
  if (rule.endsWith("*")) {
    const prefix = rule.slice(0, -1);
    return event.startsWith(prefix);
  }
  return false;
}

export interface CompiledPersistedInboundRule {
  rule: WorldHookFilterRule;
  fn: (
    ctx: WorldInboundFilterContext,
    meta?: { bindingName?: string; senderTrustTier?: WorldSenderTrustTier },
  ) => Promise<WorldInboundFilterDecision> | WorldInboundFilterDecision;
}

export interface CompiledPersistedOutboundRule {
  rule: WorldHookFilterRule;
  fn: WorldOutboundFilterFn;
}

export function validatePersistedFilterInput(
  input: UpsertWorldInboundFilterInput,
): {
  name: string;
  scopeKey: string;
  direction: WorldHookFilterDirection;
  bindingName?: string;
  kind: "debounce" | "command";
  config: Record<string, unknown>;
  onError?: WorldHookFilterOnError;
  enabled: boolean;
} {
  const name = input.name.trim();
  if (!name) {
    throw Object.assign(new Error("过滤器名称不能为空。"), {
      statusCode: 400,
      code: "invalid_filter_name",
    });
  }
  const direction = normalizeWorldHookFilterDirection(input.direction);
  if (input.kind !== "debounce" && input.kind !== "command") {
    throw Object.assign(new Error('过滤器类型必须为 "debounce" 或 "command"。'), {
      statusCode: 400,
      code: "invalid_filter_kind",
    });
  }
  if (direction === "outbound" && input.kind === "debounce") {
    throw Object.assign(new Error('出站过滤器仅支持 "command" 脚本类型。'), {
      statusCode: 400,
      code: "invalid_filter_kind",
    });
  }
  const config = isPlainObject(input.config) ? input.config : {};
  if (input.kind === "command") {
    const command = asNonEmpty(config.command);
    if (!command) {
      throw Object.assign(new Error('command 类型过滤器必须在 config 中提供非空 "command"。'), {
        statusCode: 400,
        code: "invalid_filter_config",
      });
    }
  }
  const bindingName = input.bindingName?.trim() || undefined;
  const onError =
    input.onError !== undefined
      ? normalizeWorldHookFilterOnError(input.onError, direction)
      : undefined;
  return {
    name,
    scopeKey: input.scopeKey.trim() || "*",
    direction,
    ...(bindingName ? { bindingName } : {}),
    kind: input.kind,
    config,
    ...(onError ? { onError } : {}),
    enabled: input.enabled ?? true,
  };
}

export function compilePersistedInboundRule(
  rule: WorldHookFilterRule,
  reportActivity?: HookFilterActivityReporter,
): CompiledPersistedInboundRule {
  if (rule.kind === "debounce") {
    const rawWindow = Number(rule.config.windowMs);
    const windowMs = Number.isFinite(rawWindow) && rawWindow > 0 ? Math.floor(rawWindow) : 4_000;
    const rawMaxWait = Number(rule.config.maxWaitMs);
    const maxWaitMs =
      Number.isFinite(rawMaxWait) && rawMaxWait > 0 ? Math.floor(rawMaxWait) : undefined;
    const debounceFn = createDebounceInboundFilter({
      windowMs,
      ...(maxWaitMs !== undefined ? { maxWaitMs } : {}),
    });
    return {
      rule,
      fn: (ctx) => debounceFn(ctx),
    };
  }

  const onError = normalizeWorldHookFilterOnError(rule.onError, "inbound");
  const fallbackAction: "drop" | "dispatch" = onError === "dispatch" ? "dispatch" : "drop";

  return {
    rule,
    fn: async (ctx, meta) => {
      const command = asNonEmpty(rule.config.command);
      if (!command) {
        return { action: fallbackAction, reason: `inbound_filter_missing_command:${rule.name}` };
      }
      const rawArgs = Array.isArray(rule.config.args) ? rule.config.args : [];
      const args = rawArgs.map((item) => String(item));
      const rawTimeout = Number(rule.config.timeoutMs);
      const cwd = asNonEmpty(rule.config.cwd);

      const stdinPayload = {
        ...ctx,
        direction: "inbound" as const,
        ...(meta?.bindingName ? { bindingName: meta.bindingName } : {}),
        ...(ctx.senderName ? { senderLabel: ctx.senderName } : {}),
        ...(meta?.senderTrustTier ? { senderTrustTier: meta.senderTrustTier } : {}),
        bufferedCount: ctx.deferredMessages?.length ?? 0,
        timestamp: ctx.timestampMs,
      };

      const res = await executeExternalHookScript({
        command,
        args,
        ...(cwd ? { cwd } : {}),
        ...(Number.isFinite(rawTimeout) && rawTimeout > 0 ? { timeoutMs: rawTimeout } : {}),
        payload: stdinPayload,
      });

      if (!res.ok) {
        reportActivity?.({
          kind: "skipped",
          status: "warning",
          platform: ctx.platform,
          scopeKey: ctx.scopeKey,
          chatLabel: ctx.chatLabel,
          summary:
            fallbackAction === "dispatch"
              ? `入站命令过滤器「${rule.name}」执行异常，按 onError=dispatch 安全放行`
              : `入站命令过滤器「${rule.name}」执行异常，按默认 fail-closed 策略丢弃`,
          detail: res.detail.slice(0, 300),
        });
        return {
          action: fallbackAction,
          reason:
            fallbackAction === "dispatch"
              ? `inbound_filter_error_fallback:${rule.name}`
              : `inbound_filter_error:${rule.name}:${res.errorCode}`,
        };
      }

      const decision = parseInboundDecisionObject(res.parsed);
      if (!decision) {
        reportActivity?.({
          kind: "skipped",
          status: "warning",
          platform: ctx.platform,
          scopeKey: ctx.scopeKey,
          chatLabel: ctx.chatLabel,
          summary:
            fallbackAction === "dispatch"
              ? `入站命令过滤器「${rule.name}」返回无效决策，按 onError=dispatch 放行`
              : `入站命令过滤器「${rule.name}」返回无效决策，按默认 fail-closed 策略丢弃`,
          detail: "invalid_inbound_decision_action",
        });
        return {
          action: fallbackAction,
          reason:
            fallbackAction === "dispatch"
              ? `inbound_filter_invalid_fallback:${rule.name}`
              : `inbound_filter_invalid_decision:${rule.name}`,
        };
      }
      return decision;
    },
  };
}

export function compilePersistedOutboundRule(
  rule: WorldHookFilterRule,
  reportActivity?: HookFilterActivityReporter,
): CompiledPersistedOutboundRule {
  // STRICT fail-closed: only sends on error if `onError === "send"` was explicitly opted in.
  const onError = normalizeWorldHookFilterOnError(rule.onError, "outbound");
  const fallbackAction: "drop" | "send" = onError === "send" ? "send" : "drop";

  return {
    rule,
    fn: async (ctx) => {
      const command = asNonEmpty(rule.config.command);
      if (!command) {
        return { action: fallbackAction, reason: `outbound_filter_missing_command:${rule.name}` };
      }
      const rawArgs = Array.isArray(rule.config.args) ? rule.config.args : [];
      const args = rawArgs.map((item) => String(item));
      const rawTimeout = Number(rule.config.timeoutMs);
      const cwd = asNonEmpty(rule.config.cwd);

      const res = await executeExternalHookScript({
        command,
        args,
        ...(cwd ? { cwd } : {}),
        ...(Number.isFinite(rawTimeout) && rawTimeout > 0 ? { timeoutMs: rawTimeout } : {}),
        payload: ctx,
      });

      if (!res.ok) {
        reportActivity?.({
          kind: "delivery",
          status: "warning",
          platform: ctx.platform,
          scopeKey: ctx.scopeKey,
          sessionId: ctx.sessionId,
          summary:
            fallbackAction === "send"
              ? `出站命令过滤器「${rule.name}」执行异常，按显式 onError=send 放行`
              : `出站命令过滤器「${rule.name}」执行异常，已按 fail-closed 严格拦截外发`,
          detail: res.detail.slice(0, 300),
        });
        return {
          action: fallbackAction,
          reason:
            fallbackAction === "send"
              ? `outbound_filter_error_fallback:${rule.name}`
              : `outbound_filter_error:${rule.name}:${res.errorCode}`,
        };
      }

      const decision = parseOutboundDecisionObject(res.parsed);
      if (!decision) {
        reportActivity?.({
          kind: "delivery",
          status: "warning",
          platform: ctx.platform,
          scopeKey: ctx.scopeKey,
          sessionId: ctx.sessionId,
          summary:
            fallbackAction === "send"
              ? `出站命令过滤器「${rule.name}」返回无效决策，按显式 onError=send 放行`
              : `出站命令过滤器「${rule.name}」返回无效决策，已按 fail-closed 严格拦截外发`,
          detail: "invalid_outbound_decision_action",
        });
        return {
          action: fallbackAction,
          reason:
            fallbackAction === "send"
              ? `outbound_filter_invalid_fallback:${rule.name}`
              : `outbound_filter_invalid_decision:${rule.name}`,
        };
      }
      return decision;
    },
  };
}

/**
 * Evaluates the full inbound filter chain for an inbound event:
 * 1. Programmatic inbound filters (in registration order);
 * 2. Matching persisted wildcard/scope inbound rules (`!rule.bindingName && rule.name !== primary.inboundFilter`);
 * 3. Matching persisted binding-specific inbound rules (`rule.bindingName === primary.name || rule.name === primary.inboundFilter`).
 *
 * Short-circuits immediately on `drop` or `defer`; chains `textOverride` across rules.
 */
export async function evaluateInboundFilterChain(args: {
  ctx: WorldInboundFilterContext;
  primary: Pick<WorldBindingRecord, "name" | "inboundFilter">;
  senderTrustTier?: WorldSenderTrustTier;
  programmaticFilters: ReadonlyMap<string, WorldInboundFilterFn>;
  persistedRules: readonly CompiledPersistedInboundRule[];
  reportActivity?: HookFilterActivityReporter;
}): Promise<WorldInboundFilterDecision> {
  const { ctx: baseCtx, primary, senderTrustTier, programmaticFilters, persistedRules, reportActivity } = args;
  let effectiveText = baseCtx.text;
  let hasOverride = false;
  let lastReason: string | undefined;

  // Partition persisted rules into wildcard/scope rules first, then binding-specific rules.
  const wildcardRules: CompiledPersistedInboundRule[] = [];
  const bindingRules: CompiledPersistedInboundRule[] = [];
  const seenNames = new Set<string>();

  for (const compiled of persistedRules) {
    const r = compiled.rule;
    if (!r.enabled || r.direction !== "inbound") continue;
    const isDirectBindingMatch =
      (Boolean(r.bindingName) && r.bindingName === primary.name) ||
      (Boolean(primary.inboundFilter) && r.name === primary.inboundFilter);
    if (isDirectBindingMatch) {
      if (!seenNames.has(r.name)) {
        seenNames.add(r.name);
        bindingRules.push(compiled);
      }
    } else if (!r.bindingName && matchesFilterScope(r.scopeKey, baseCtx.scopeKey)) {
      if (!seenNames.has(r.name)) {
        seenNames.add(r.name);
        wildcardRules.push(compiled);
      }
    }
  }

  const runStep = async (
    stepName: string,
    exec: (currentCtx: WorldInboundFilterContext) => Promise<WorldInboundFilterDecision> | WorldInboundFilterDecision,
  ): Promise<WorldInboundFilterDecision | null> => {
    const currentCtx: WorldInboundFilterContext = {
      ...baseCtx,
      text: effectiveText,
    };
    let decision: WorldInboundFilterDecision;
    try {
      decision = await exec(currentCtx);
    } catch (err) {
      reportActivity?.({
        kind: "skipped",
        status: "warning",
        platform: baseCtx.platform,
        scopeKey: baseCtx.scopeKey,
        chatLabel: baseCtx.chatLabel,
        summary: `入站过滤器「${stepName}」抛出异常，已按 fail-closed 丢弃`,
        detail: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      });
      return { action: "drop", reason: `inbound_filter_exception:${stepName}` };
    }

    if (decision.action === "drop") {
      return {
        action: "drop",
        reason: decision.reason ?? `dropped_by_inbound_filter:${stepName}`,
      };
    }
    if (decision.action === "defer") {
      const delayMs =
        typeof decision.delayMs === "number" && Number.isFinite(decision.delayMs)
          ? Math.max(1, Math.min(60_000, Math.floor(decision.delayMs)))
          : 50;
      return {
        action: "defer",
        delayMs,
        reason: decision.reason ?? `deferred_by_inbound_filter:${stepName}`,
      };
    }
    if (decision.textOverride !== undefined) {
      effectiveText = decision.textOverride;
      hasOverride = true;
    }
    if (decision.reason) {
      lastReason = decision.reason;
    }
    return null;
  };

  for (const [filterName, fn] of programmaticFilters.entries()) {
    const stop = await runStep(filterName, fn);
    if (stop) return stop;
  }

  for (const compiled of wildcardRules) {
    const stop = await runStep(`${PERSISTED_FILTER_PREFIX}${compiled.rule.name}`, (c) =>
      compiled.fn(c, { bindingName: primary.name, ...(senderTrustTier ? { senderTrustTier } : {}) }),
    );
    if (stop) return stop;
  }

  for (const compiled of bindingRules) {
    const stop = await runStep(`${PERSISTED_FILTER_PREFIX}${compiled.rule.name}`, (c) =>
      compiled.fn(c, { bindingName: primary.name, ...(senderTrustTier ? { senderTrustTier } : {}) }),
    );
    if (stop) return stop;
  }

  return {
    action: "dispatch",
    ...(hasOverride ? { textOverride: effectiveText } : {}),
    ...(lastReason ? { reason: lastReason } : {}),
  };
}

/**
 * Evaluates the full outbound filter chain for a passive outbound delivery (`inbound_reply` or `desktop_sync`):
 * 1. Programmatic outbound filters (in registration order);
 * 2. Matching persisted wildcard/scope outbound rules (`!rule.bindingName && rule.name !== primary?.outboundFilter`);
 * 3. Matching persisted binding-specific outbound rules (`rule.bindingName === ctx.bindingName || rule.name === primary?.outboundFilter`).
 *
 * Chains `textOverride` and `markdown` across rules; short-circuits immediately on `drop`;
 * STRICT fail-closed on exceptions/errors/timeouts (defaults to `drop`, never leaks raw text!).
 */
export async function evaluateOutboundFilterChain(args: {
  ctx: WorldOutboundFilterContext;
  primary?: Pick<WorldBindingRecord, "name" | "outboundFilter"> | null;
  programmaticFilters: ReadonlyMap<string, WorldOutboundFilterFn>;
  persistedRules: readonly CompiledPersistedOutboundRule[];
  reportActivity?: HookFilterActivityReporter;
}): Promise<WorldOutboundFilterDecision> {
  const { ctx: baseCtx, primary, programmaticFilters, persistedRules, reportActivity } = args;
  let effectiveText = baseCtx.text;
  let effectiveMarkdown = baseCtx.markdown;
  let hasTextOverride = false;
  let hasMarkdownOverride = false;
  let lastReason: string | undefined;

  const targetBindingName = primary?.name ?? baseCtx.bindingName;
  const attachedFilterName = primary?.outboundFilter;

  const wildcardRules: CompiledPersistedOutboundRule[] = [];
  const bindingRules: CompiledPersistedOutboundRule[] = [];
  const seenNames = new Set<string>();

  for (const compiled of persistedRules) {
    const r = compiled.rule;
    if (!r.enabled || r.direction !== "outbound") continue;
    const isDirectBindingMatch =
      (Boolean(r.bindingName) && Boolean(targetBindingName) && r.bindingName === targetBindingName) ||
      (Boolean(attachedFilterName) && r.name === attachedFilterName);
    if (isDirectBindingMatch) {
      if (!seenNames.has(r.name)) {
        seenNames.add(r.name);
        bindingRules.push(compiled);
      }
    } else if (!r.bindingName && matchesFilterScope(r.scopeKey, baseCtx.scopeKey)) {
      if (!seenNames.has(r.name)) {
        seenNames.add(r.name);
        wildcardRules.push(compiled);
      }
    }
  }

  const runStep = async (
    stepName: string,
    fn: WorldOutboundFilterFn,
  ): Promise<WorldOutboundFilterDecision | null> => {
    const currentCtx: WorldOutboundFilterContext = {
      ...baseCtx,
      text: effectiveText,
      markdown: effectiveMarkdown,
    };
    let decision: WorldOutboundFilterDecision;
    try {
      decision = await fn(currentCtx);
    } catch (err) {
      reportActivity?.({
        kind: "delivery",
        status: "warning",
        platform: baseCtx.platform,
        scopeKey: baseCtx.scopeKey,
        sessionId: baseCtx.sessionId,
        summary: `出站过滤器「${stepName}」抛出异常，已按 fail-closed 严格拦截外发`,
        detail: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      });
      return { action: "drop", reason: `outbound_filter_exception:${stepName}` };
    }

    if (decision.action === "drop") {
      return {
        action: "drop",
        reason: decision.reason ?? `dropped_by_outbound_filter:${stepName}`,
      };
    }
    if (decision.textOverride !== undefined) {
      effectiveText = decision.textOverride;
      hasTextOverride = true;
    }
    if (decision.markdown !== undefined) {
      effectiveMarkdown = decision.markdown;
      hasMarkdownOverride = true;
    }
    if (decision.reason) {
      lastReason = decision.reason;
    }
    return null;
  };

  for (const [filterName, fn] of programmaticFilters.entries()) {
    const stop = await runStep(filterName, fn);
    if (stop) return stop;
  }

  for (const compiled of wildcardRules) {
    const stop = await runStep(`${PERSISTED_FILTER_PREFIX}${compiled.rule.name}`, compiled.fn);
    if (stop) return stop;
  }

  for (const compiled of bindingRules) {
    const stop = await runStep(`${PERSISTED_FILTER_PREFIX}${compiled.rule.name}`, compiled.fn);
    if (stop) return stop;
  }

  return {
    action: "send",
    ...(hasTextOverride ? { textOverride: effectiveText } : {}),
    ...(hasMarkdownOverride ? { markdown: effectiveMarkdown } : {}),
    ...(lastReason ? { reason: lastReason } : {}),
  };
}
