/**
 * Runtime operations & control-plane CLI subcommands for `penguin world --server <url>`:
 * - status
 * - sessions
 * - stop
 * - relay
 * - ask
 * - handover
 * - workers
 * - call (send / reply / <action>)
 * - explain
 *
 * Strict DAG rule: MUST NOT import `../world.js` or sibling command files.
 */
import fs from "node:fs";
import path from "node:path";
import {
  formatExplainResult,
  formatRuntimeStatus,
  parseSubcommandArgs,
  requestWorldApi,
  VALID_BACK_MODES,
  VALID_ON_MODES,
  VALID_WORKER_STATUSES,
  type WorldActiveSessionsResponse,
  type WorldAskResponse,
  type WorldBindingRecord,
  type WorldCliIo,
  type WorldExplainResponse,
  type WorldQuestionOption,
  type WorldRelaySessionResult,
  type WorldRuntimeStatus,
  type WorldServerRequestConfig,
  type WorldStopTurnResult,
  type WorldWorkerRunRecord,
} from "./http-client.js";

export async function runStatusSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, { booleanFlags: ["json"] });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world --server <url> status [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  if (parsed.positionals.length > 0) {
    io.stderr.write(`status 不接受额外位置参数：${parsed.positionals.join(" ")}\n`);
    return 1;
  }
  const res = await requestWorldApi<WorldRuntimeStatus>(config, "GET", "/api/world/runtime/status");
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    io.stdout.write(formatRuntimeStatus(res.data));
  }
  return 0;
}

function formatCallActionResultLines(action: string, result: Record<string, unknown>): string[] {
  if (action === "github.pr.files" && Array.isArray(result.files)) {
    const files = result.files.filter(
      (f): f is Record<string, unknown> => f !== null && typeof f === "object" && !Array.isArray(f),
    );
    const out = [`  变更文件（${files.length} 个）：`];
    for (const f of files.slice(0, 30)) {
      const name = typeof f.filename === "string" ? f.filename : "(unknown)";
      const status = typeof f.status === "string" ? f.status : "modified";
      const add = typeof f.additions === "number" ? f.additions : 0;
      const del = typeof f.deletions === "number" ? f.deletions : 0;
      out.push(`    - ${name} [${status}] (+${add}/-${del})`);
    }
    if (files.length > 30) {
      out.push(`    ... 其余 ${files.length - 30} 个文件已省略（加 --json 查看完整输出）`);
    }
    return out;
  }

  if (action === "github.pr.checks") {
    const out: string[] = [];
    const summaryState =
      typeof result.state === "string"
        ? result.state
        : typeof result.conclusion === "string"
          ? result.conclusion
          : undefined;
    if (summaryState) {
      out.push(`  总体检查状态：${summaryState}`);
    }
    const checks = Array.isArray(result.checkRuns)
      ? result.checkRuns
      : Array.isArray(result.checks)
        ? result.checks
        : [];
    const validChecks = checks.filter(
      (c): c is Record<string, unknown> => c !== null && typeof c === "object" && !Array.isArray(c),
    );
    if (validChecks.length > 0) {
      out.push(`  检查项（${validChecks.length} 个）：`);
      for (const c of validChecks.slice(0, 20)) {
        const name = typeof c.name === "string" ? c.name : "(check)";
        const status = typeof c.status === "string" ? c.status : "";
        const conclusion = typeof c.conclusion === "string" ? c.conclusion : "";
        out.push(`    - ${name}: ${conclusion || status || "unknown"}`);
      }
      return out;
    }
  }

  if (action === "discord.commands.sync") {
    const scope = typeof result.scope === "string" ? result.scope : "global";
    const guildPart = typeof result.guildId === "string" ? ` (Guild: ${result.guildId})` : "";
    const cmds = Array.isArray(result.commands)
      ? result.commands.filter((c): c is string => typeof c === "string")
      : [];
    return [
      `  注册范围：${scope}${guildPart}`,
      `  已同步斜杠命令（${cmds.length}）：${cmds.map((c) => `/${c}`).join("、") || "无"}`,
    ];
  }

  if (action === "github.issue.create") {
    const out: string[] = [];
    if (result.number !== undefined) out.push(`  新 Issue 编号：#${String(result.number)}`);
    if (typeof result.htmlUrl === "string" || typeof result.url === "string") {
      out.push(`  链接：${String(result.htmlUrl ?? result.url)}`);
    }
    if (typeof result.scopeKey === "string") out.push(`  空间标识：${result.scopeKey}`);
    if (out.length > 0) return out;
  }

  return [`  返回结果：${JSON.stringify(result, null, 2)}`];
}

export async function runCallSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr" | "cwd">,
): Promise<number> {
  if (rest.length === 0 || rest[0] === "--help" || rest[0] === "-h") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> call send <scopeKey> [--text <msg>] [--image <path>] [--file <path>] [--markdown|--no-markdown] [--session <id>] [--json]",
        "  penguin world --server <url> call reply <scopeKey> --to <eventId> --text <msg> [--markdown|--no-markdown] [--session <id>] [--json]",
        "  penguin world --server <url> call <action> <scopeKey> [--args '<json>'] [--event <id>] [--json]",
        "",
        "示例：",
        "  penguin world --server <url> call reply qq/bot1/group/10001 --to ev_12 --text '补充回答...'",
        "  penguin world --server <url> call github.pr.files github/<botId>/repo/<owner>/<repo>/pr/12",
        "  penguin world --server <url> call github.pr.checks github/<botId>/repo/<owner>/<repo>/pr/12",
        '  penguin world --server <url> call github.issue.create github/<botId>/repo/<owner>/<repo> --args \'{"title":"Bug","body":"..."}\'',
        "  penguin world --server <url> call discord.commands.sync discord/<botId>/group/<channelId>",
        "",
      ].join("\n"),
    );
    return 0;
  }

  const [actionName, ...subRest] = rest;
  if (!actionName) {
    io.stderr.write(
      "call 缺少动作名，例如：call send <scopeKey> --text ...、call reply <scopeKey> --to <eventId> --text ... 或 call qq.group.state <scopeKey>。\n",
    );
    return 1;
  }

  if (actionName === "reply") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["scope", "to", "text", "session"],
      booleanFlags: ["markdown", "json"],
      negatableBooleans: ["markdown"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> call reply <scopeKey> --to <eventId> --text <msg> [--markdown|--no-markdown] [--session <id>] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
    const replyToMessageId = parsed.strings.to?.trim();
    const text = parsed.strings.text ?? "";
    if (!scopeKey) {
      io.stderr.write("call reply 缺少目标空间 <scopeKey>。\n");
      return 1;
    }
    if (!replyToMessageId) {
      io.stderr.write("call reply 缺少必填参数 --to <eventId>。\n");
      return 1;
    }
    if (!text.trim()) {
      io.stderr.write("call reply 缺少必填参数 --text <msg>。\n");
      return 1;
    }

    const payload: Record<string, unknown> = {
      scopeKey,
      text,
      replyToMessageId,
      ...(parsed.strings.session?.trim() ? { sessionId: parsed.strings.session.trim() } : {}),
      ...(parsed.booleans.markdown !== undefined ? { markdown: parsed.booleans.markdown } : {}),
    };
    const res = await requestWorldApi<{
      ok: boolean;
      code?: string;
      reason: string;
      receipt?: { id: string; scopeKey: string; remoteMessageId?: string };
      delivery?: { state: string; stateLabel?: string };
    }>(config, "POST", "/api/world/runtime/send", payload);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else if (res.data.ok) {
      const rec = res.data.receipt;
      const dlv = res.data.delivery;
      io.stdout.write(
        [
          `✅ 已原路引用回复至 ${scopeKey}（目标消息：${replyToMessageId}）`,
          `  投递状态：${dlv?.stateLabel ?? dlv?.state ?? "已送达"}`,
          ...(rec?.id
            ? [
                `  回执 ID：${rec.id}${rec.remoteMessageId ? ` (平台消息 ID: ${rec.remoteMessageId})` : ""}`,
              ]
            : []),
          `  说明：${res.data.reason}`,
          "",
        ].join("\n"),
      );
    } else {
      io.stderr.write(`原路回复被拦截（${res.data.code ?? "denied"}）：${res.data.reason}\n`);
    }
    return res.data.ok ? 0 : 1;
  }

  if (actionName === "send") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["scope", "text", "session"],
      repeatableStringFlags: ["image", "file"],
      booleanFlags: ["markdown", "json"],
      negatableBooleans: ["markdown"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> call send <scopeKey> [--text <msg>] [--image <path>] [--file <path>] [--markdown|--no-markdown] [--session <id>] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
    const text = parsed.strings.text ?? "";
    const rawImages = parsed.stringLists.image ?? [];
    const rawFiles = parsed.stringLists.file ?? [];
    if (!scopeKey) {
      io.stderr.write("call send 缺少目标空间 <scopeKey>。\n");
      return 1;
    }
    if (!text.trim() && rawImages.length === 0 && rawFiles.length === 0) {
      io.stderr.write("call send 需要至少提供 --text <msg>、--image <path> 或 --file <path> 之一。\n");
      return 1;
    }

    const baseCwd = io.cwd ?? process.cwd();
    const attachments: Array<{ kind: "image" | "file"; filePath: string; fileName: string }> = [];
    for (const imgPath of rawImages) {
      const resolved = path.isAbsolute(imgPath) ? imgPath : path.resolve(baseCwd, imgPath);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        io.stderr.write(`图片路径不存在或不是有效文件：${imgPath}\n`);
        return 1;
      }
      attachments.push({ kind: "image", filePath: resolved, fileName: path.basename(resolved) });
    }
    for (const filePath of rawFiles) {
      const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(baseCwd, filePath);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        io.stderr.write(`文件路径不存在或不是有效文件：${filePath}\n`);
        return 1;
      }
      attachments.push({ kind: "file", filePath: resolved, fileName: path.basename(resolved) });
    }

    const payload: Record<string, unknown> = {
      scopeKey,
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(parsed.strings.session?.trim() ? { sessionId: parsed.strings.session.trim() } : {}),
      ...(parsed.booleans.markdown !== undefined ? { markdown: parsed.booleans.markdown } : {}),
    };
    const res = await requestWorldApi<{
      ok: boolean;
      code?: string;
      reason: string;
      receipt?: { id: string; scopeKey: string; remoteMessageId?: string };
      delivery?: { state: string; stateLabel?: string };
    }>(config, "POST", "/api/world/runtime/send", payload);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else if (res.data.ok) {
      const rec = res.data.receipt;
      const dlv = res.data.delivery;
      io.stdout.write(
        [
          `✅ 已发送消息至 ${scopeKey}`,
          `  投递状态：${dlv?.stateLabel ?? dlv?.state ?? "已送达"}`,
          ...(rec?.id
            ? [
                `  回执 ID：${rec.id}${rec.remoteMessageId ? ` (平台消息 ID: ${rec.remoteMessageId})` : ""}`,
              ]
            : []),
          `  说明：${res.data.reason}`,
          "",
        ].join("\n"),
      );
    } else {
      io.stderr.write(`发送被拦截（${res.data.code ?? "denied"}）：${res.data.reason}\n`);
    }
    return res.data.ok ? 0 : 1;
  }

  // Generic platform action (`call <action> <scopeKey> [--args '<json>'] [--event <id>]`)
  const parsed = parseSubcommandArgs(subRest, {
    stringFlags: ["scope", "args", "event"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      `用法：penguin world --server <url> call ${actionName} <scopeKey> [--args '<json>'] [--event <id>] [--json]\n`,
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
  if (!scopeKey) {
    io.stderr.write(`call ${actionName} 缺少目标空间 <scopeKey>。\n`);
    return 1;
  }
  let actionArgs: Record<string, unknown> | undefined;
  if (parsed.strings.args !== undefined) {
    try {
      const parsedJson = JSON.parse(parsed.strings.args) as unknown;
      if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
        io.stderr.write('参数 --args 必须是 JSON 对象，例如：--args \'{"emoji":"1"}\'\n');
        return 1;
      }
      actionArgs = parsedJson as Record<string, unknown>;
    } catch (err) {
      io.stderr.write(
        `参数 --args JSON 解析失败：${err instanceof Error ? err.message : String(err)}\n`,
      );
      return 1;
    }
  }

  const res = await requestWorldApi<{
    ok: boolean;
    status: string;
    action: string;
    scopeKey: string;
    viaTransport?: boolean;
    result?: Record<string, unknown>;
    reason: string;
    unlockHint?: string;
    errorCode?: string;
  }>(config, "POST", "/api/world/runtime/action", {
    scopeKey,
    action: actionName,
    ...(actionArgs ? { args: actionArgs } : {}),
    ...(parsed.strings.event?.trim() ? { eventId: parsed.strings.event.trim() } : {}),
  });
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else if (res.data.ok) {
    const lines = [
      `✅ 已执行动作 ${res.data.action}（${res.data.scopeKey}）${res.data.viaTransport ? " [实网通道]" : ""}`,
      `  说明：${res.data.reason}`,
    ];
    if (res.data.result && Object.keys(res.data.result).length > 0) {
      lines.push(...formatCallActionResultLines(res.data.action, res.data.result));
    }
    io.stdout.write(`${lines.join("\n")}\n`);
  } else {
    const lines = [
      `动作 ${res.data.action} 未执行（${res.data.errorCode ?? res.data.status}）：${res.data.reason}`,
    ];
    if (res.data.unlockHint) {
      lines.push(`解锁提示：${res.data.unlockHint}`);
    }
    io.stderr.write(`${lines.join("\n")}\n`);
  }
  return res.data.ok ? 0 : 1;
}

interface HandoverLimitInfo {
  code?: string;
  reason?: string;
  summary?: string;
  activeWorkerCount?: number;
  maxConcurrentWorkers?: number;
  activeWorkers?: WorldWorkerRunRecord[];
}

function extractHandoverLimitInfo(data: unknown): HandoverLimitInfo | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const obj = data as Record<string, unknown>;
  const errObj =
    obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)
      ? (obj.error as Record<string, unknown>)
      : undefined;
  const code =
    typeof obj.code === "string"
      ? obj.code
      : typeof errObj?.code === "string"
        ? errObj.code
        : undefined;
  const reason =
    typeof obj.reason === "string"
      ? obj.reason
      : typeof errObj?.message === "string"
        ? errObj.message
        : typeof obj.message === "string"
          ? obj.message
          : undefined;
  const summary = typeof obj.summary === "string" ? obj.summary : undefined;
  const activeWorkerCount =
    typeof obj.activeWorkerCount === "number" ? obj.activeWorkerCount : undefined;
  const maxConcurrentWorkers =
    typeof obj.maxConcurrentWorkers === "number" ? obj.maxConcurrentWorkers : undefined;
  const activeWorkers = Array.isArray(obj.activeWorkers)
    ? (obj.activeWorkers as WorldWorkerRunRecord[])
    : undefined;
  if (
    code !== "worker_concurrency_limit" &&
    activeWorkerCount === undefined &&
    maxConcurrentWorkers === undefined &&
    activeWorkers === undefined
  ) {
    return null;
  }
  return {
    ...(code ? { code } : {}),
    ...(reason ? { reason } : {}),
    ...(summary ? { summary } : {}),
    ...(activeWorkerCount !== undefined ? { activeWorkerCount } : {}),
    ...(maxConcurrentWorkers !== undefined ? { maxConcurrentWorkers } : {}),
    ...(activeWorkers ? { activeWorkers } : {}),
  };
}

function formatWorkerConcurrencyLimit(info: HandoverLimitInfo): string {
  const active =
    info.activeWorkerCount ??
    (Array.isArray(info.activeWorkers) ? info.activeWorkers.length : undefined);
  const max = info.maxConcurrentWorkers;
  const capText =
    active !== undefined && max !== undefined
      ? `（活跃 Worker：${active} / ${max}）`
      : max !== undefined
        ? `（上限：${max}）`
        : "";
  const lines = [`⚠️ 已达到全局并发 Worker 上限（worker_concurrency_limit）${capText}`];
  const detail = info.summary || info.reason;
  if (detail) {
    lines.push(`  原因：${detail}`);
  }
  const list = info.activeWorkers ?? [];
  if (list.length > 0) {
    lines.push(`  当前活跃 Worker（${list.length}）：`);
    for (const w of list) {
      const branchPart = w.branch ? ` | 分支: ${w.branch}` : "";
      const wtPart = w.worktreePath ? ` | worktree: ${w.worktreePath}` : "";
      lines.push(`    - [${w.status}] ${w.sessionId} -> ${w.scopeKey}${branchPart}${wtPart}`);
    }
  }
  lines.push("  建议：等待现有 Worker 完成，或执行 `handover <scopeKey> --release` 释放名额后再派工。");
  return `${lines.join("\n")}\n`;
}

export async function runHandoverSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["scope", "session", "title", "prompt", "repo", "branch", "notify", "on", "back"],
    booleanFlags: ["release", "retain-history", "cleanup-worktree", "force-new", "json"],
    negatableBooleans: ["retain-history", "cleanup-worktree"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> handover <scopeKey> [--session <id>] [--title <t>]",
        "                                        [--prompt <task>] [--repo <path>] [--branch <name>]",
        "                                        [--notify <scopeKey>] [--on off|mention|all] [--back off|reply|send]",
        "                                        [--retain-history] [--force-new] [--cleanup-worktree] [--release] [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
  if (!scopeKey) {
    io.stderr.write("handover 缺少必填参数 <scopeKey>。\n");
    return 1;
  }
  const isRelease = parsed.booleans.release === true;
  const rawOn = parsed.strings.on?.trim().toLowerCase();
  if (rawOn !== undefined && !VALID_ON_MODES.has(rawOn)) {
    io.stderr.write("参数 --on 必须为 off、mention 或 all。\n");
    return 1;
  }
  const rawBack = parsed.strings.back?.trim().toLowerCase();
  if (rawBack !== undefined && !VALID_BACK_MODES.has(rawBack)) {
    io.stderr.write("参数 --back 必须为 off、reply 或 send。\n");
    return 1;
  }

  const payload: Record<string, unknown> = {
    action: isRelease ? "release" : "handover",
    release: isRelease,
    scopeKey,
    ...(parsed.strings.session?.trim() ? { sessionId: parsed.strings.session.trim() } : {}),
    ...(parsed.strings.title?.trim() ? { title: parsed.strings.title.trim() } : {}),
    ...(parsed.strings.prompt?.trim() ? { prompt: parsed.strings.prompt.trim() } : {}),
    ...(parsed.strings.repo?.trim() ? { repoPath: parsed.strings.repo.trim() } : {}),
    ...(parsed.strings.branch?.trim() ? { branch: parsed.strings.branch.trim() } : {}),
    ...(parsed.strings.notify?.trim() ? { notifyScopeKey: parsed.strings.notify.trim() } : {}),
    ...(parsed.booleans["cleanup-worktree"] !== undefined
      ? { cleanupWorktree: parsed.booleans["cleanup-worktree"] }
      : {}),
    ...(parsed.booleans["force-new"] ? { forceNew: true } : {}),
    ...(rawOn ? { on: rawOn } : {}),
    ...(rawBack ? { back: rawBack } : {}),
    ...(parsed.booleans["retain-history"] !== undefined
      ? { retainHistory: parsed.booleans["retain-history"] }
      : {}),
  };

  const res = await requestWorldApi<{
    ok: boolean;
    action?: "handover" | "release";
    scopeKey?: string;
    isPassThrough?: boolean;
    reusedExisting?: boolean;
    activeWorkerCount?: number;
    maxConcurrentWorkers?: number;
    activeWorkers?: WorldWorkerRunRecord[];
    binding?: WorldBindingRecord | null;
    workerRun?: WorldWorkerRunRecord | null;
    removedBindingName?: string;
    fallbackSessionId?: string;
    summary?: string;
    code?: string;
    reason?: string;
  }>(config, "POST", "/api/world/runtime/handover", payload);
  if (!res.ok) {
    const limitInfo = extractHandoverLimitInfo(res.data);
    if (res.status === 429 || limitInfo?.code === "worker_concurrency_limit") {
      if (parsed.booleans.json) {
        io.stdout.write(
          `${JSON.stringify(
            res.data ?? {
              ok: false,
              code: "worker_concurrency_limit",
              reason: res.message,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        io.stderr.write(
          formatWorkerConcurrencyLimit(
            limitInfo ?? { code: "worker_concurrency_limit", reason: res.message },
          ),
        );
      }
      return 1;
    }
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else if (res.data.ok) {
    if (isRelease) {
      const lines = [
        `✅ 已释放精确直通绑定：${res.data.scopeKey ?? scopeKey}`,
        ...(res.data.removedBindingName ? [`  移除规则：${res.data.removedBindingName}`] : []),
        ...(res.data.fallbackSessionId
          ? [`  回落默认 Router 会话：${res.data.fallbackSessionId}`]
          : []),
        ...(res.data.summary ? [`  说明：${res.data.summary}`] : []),
      ];
      io.stdout.write(`${lines.join("\n")}\n`);
    } else if (res.data.reusedExisting || res.data.code === "worker_already_running") {
      const b = res.data.binding;
      const w = res.data.workerRun;
      const capLine =
        typeof res.data.activeWorkerCount === "number" &&
        typeof res.data.maxConcurrentWorkers === "number"
          ? `  活跃 Worker：${res.data.activeWorkerCount} / ${res.data.maxConcurrentWorkers}`
          : undefined;
      const lines = [
        `♻️ 目标空间已有运行中的 Worker，已复用现有任务（worker_already_running）：${res.data.scopeKey ?? scopeKey}`,
        ...(w
          ? [`  现有 Worker 会话：${w.sessionId} [${w.status}]`]
          : b
            ? [`  现有挂载规则：${b.name} -> Worker 会话 ${b.sessionId}`]
            : []),
        ...(w?.branch
          ? [`  工作分支：${w.branch}${w.worktreePath ? ` (${w.worktreePath})` : ""}`]
          : []),
        ...(capLine ? [capLine] : []),
        ...(res.data.summary ? [`  说明：${res.data.summary}`] : []),
        "  提示：如需强制新开 Worker，请附加 `--force-new`。",
      ];
      io.stdout.write(`${lines.join("\n")}\n`);
    } else {
      const b = res.data.binding;
      const w = res.data.workerRun;
      const capLine =
        typeof res.data.activeWorkerCount === "number" &&
        typeof res.data.maxConcurrentWorkers === "number"
          ? `  活跃 Worker：${res.data.activeWorkerCount} / ${res.data.maxConcurrentWorkers}`
          : undefined;
      const lines = [
        `✅ 已建立精确直通接管（Pass-Through）：${res.data.scopeKey ?? scopeKey}`,
        ...(b ? [`  挂载规则：${b.name} -> Worker 会话 ${b.sessionId}`] : []),
        ...(w?.branch
          ? [`  工作分支：${w.branch}${w.worktreePath ? ` (${w.worktreePath})` : ""}`]
          : []),
        ...(w?.notifyScopeKey ? [`  完成通知：${w.notifyScopeKey}`] : []),
        ...(w?.status ? [`  Worker 状态：${w.status}`] : []),
        ...(capLine ? [capLine] : []),
        ...(res.data.summary ? [`  说明：${res.data.summary}`] : []),
      ];
      io.stdout.write(`${lines.join("\n")}\n`);
    }
  } else if (res.data.code === "worker_concurrency_limit") {
    io.stderr.write(
      formatWorkerConcurrencyLimit({
        code: res.data.code,
        reason: res.data.reason,
        summary: res.data.summary,
        activeWorkerCount: res.data.activeWorkerCount,
        maxConcurrentWorkers: res.data.maxConcurrentWorkers,
        activeWorkers: res.data.activeWorkers,
      }),
    );
  } else {
    io.stderr.write(
      `handover 操作未成功（${res.data.code ?? "failed"}）：${res.data.reason ?? "未知错误"}\n`,
    );
  }
  return res.data.ok ? 0 : 1;
}

export async function runWorkersSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> workers ls [--scope <scopeKey>] [--status running|completed|failed|awaiting_human] [--json]",
        "  penguin world --server <url> workers status <sessionId> [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "ls" || sub === "list") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["scope", "status"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> workers ls [--scope <scopeKey>] [--status running|completed|failed|awaiting_human] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const status = parsed.strings.status?.trim();
    if (status !== undefined && !VALID_WORKER_STATUSES.has(status)) {
      io.stderr.write("参数 --status 必须为 running、completed、failed 或 awaiting_human。\n");
      return 1;
    }
    const query = new URLSearchParams();
    if (parsed.strings.scope?.trim()) query.set("scopeKey", parsed.strings.scope.trim());
    if (status) query.set("status", status);
    const qs = query.toString() ? `?${query.toString()}` : "";
    const res = await requestWorldApi<
      | {
          workers?: WorldWorkerRunRecord[];
          count?: number;
          activeWorkerCount?: number;
          maxConcurrentWorkers?: number;
        }
      | WorldWorkerRunRecord[]
    >(config, "GET", `/api/world/runtime/workers${qs}`);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const workers = Array.isArray(res.data) ? res.data : (res.data.workers ?? []);
    const activeWorkerCount =
      !Array.isArray(res.data) && typeof res.data.activeWorkerCount === "number"
        ? res.data.activeWorkerCount
        : workers.filter((w) => w.status === "running").length;
    const maxConcurrentWorkers =
      !Array.isArray(res.data) && typeof res.data.maxConcurrentWorkers === "number"
        ? res.data.maxConcurrentWorkers
        : undefined;
    if (parsed.booleans.json) {
      io.stdout.write(
        `${JSON.stringify(
          {
            workers,
            count: workers.length,
            ...(activeWorkerCount !== undefined ? { activeWorkerCount } : {}),
            ...(maxConcurrentWorkers !== undefined ? { maxConcurrentWorkers } : {}),
          },
          null,
          2,
        )}\n`,
      );
    } else if (workers.length === 0) {
      const capSuffix =
        maxConcurrentWorkers !== undefined
          ? `（活跃 Worker：${activeWorkerCount} / ${maxConcurrentWorkers}）`
          : "";
      io.stdout.write(`暂无已派发的 Worker 任务记录${capSuffix}。\n`);
    } else {
      const capPart =
        maxConcurrentWorkers !== undefined
          ? ` | 活跃 Worker：${activeWorkerCount} / ${maxConcurrentWorkers}`
          : ` | 活跃 Worker：${activeWorkerCount}`;
      const lines = [`Worker 任务列表（${workers.length}${capPart}）：`];
      for (const w of workers) {
        const branchPart = w.branch ? ` | 分支: ${w.branch}` : "";
        const wtPart = w.worktreePath ? ` | worktree: ${w.worktreePath}` : "";
        lines.push(`- [${w.status}] ${w.sessionId} -> ${w.scopeKey}${branchPart}${wtPart}`);
        if (w.summary) lines.push(`  摘要：${w.summary}`);
        if (w.prUrl) lines.push(`  PR：${w.prUrl}`);
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "status" || sub === "get" || sub === "show") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["session"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> workers status <sessionId> [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const sessionId = parsed.positionals[0]?.trim() || parsed.strings.session?.trim();
    if (!sessionId) {
      io.stderr.write(`workers ${sub} 缺少必填参数 <sessionId>。\n`);
      return 1;
    }
    const res = await requestWorldApi<
      { worker?: WorldWorkerRunRecord | null } & Partial<WorldWorkerRunRecord>
    >(config, "GET", `/api/world/runtime/workers/${encodeURIComponent(sessionId)}`);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const worker =
      "worker" in res.data
        ? res.data.worker ?? null
        : res.data.sessionId
          ? (res.data as WorldWorkerRunRecord)
          : null;
    if (!worker) {
      if (parsed.booleans.json) {
        io.stdout.write(`${JSON.stringify({ found: false, sessionId, worker: null }, null, 2)}\n`);
      } else {
        io.stderr.write(`未找到 Worker 会话：${sessionId}\n`);
      }
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const lines = [
        `Worker 状态详情：${worker.sessionId}`,
        `  状态：${worker.status}`,
        `  空间：${worker.scopeKey}`,
        ...(worker.parentSessionId ? [`  父 Router 会话：${worker.parentSessionId}`] : []),
        ...(worker.notifyScopeKey ? [`  完成通知空间：${worker.notifyScopeKey}`] : []),
        ...(worker.repoPath ? [`  仓库路径：${worker.repoPath}`] : []),
        ...(worker.worktreePath ? [`  Worktree：${worker.worktreePath}`] : []),
        ...(worker.branch ? [`  分支：${worker.branch}`] : []),
        ...(worker.promptPreview ? [`  任务预览：${worker.promptPreview}`] : []),
        ...(worker.summary ? [`  摘要：${worker.summary}`] : []),
        ...(worker.prUrl ? [`  PR 链接：${worker.prUrl}`] : []),
        `  开始时间：${worker.startedAt} | 更新时间：${worker.updatedAt}`,
      ];
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  io.stderr.write(`未知的 workers 子命令：${sub}（支持 ls、status）。\n`);
  return 1;
}

export async function runStopSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["scope", "session", "reason"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> stop <scopeKey> [--session <id>] [--reason <text>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
  if (!scopeKey) {
    io.stderr.write(
      "stop 缺少必填参数 <scopeKey>，例如：penguin world --server <url> stop qq/bot1/group/10001\n",
    );
    return 1;
  }
  const sessionId = parsed.strings.session?.trim();
  const reason = parsed.strings.reason?.trim();

  const payload: Record<string, unknown> = {
    scopeKey,
    ...(sessionId ? { sessionId } : {}),
    ...(reason ? { reason } : {}),
  };

  const res = await requestWorldApi<WorldStopTurnResult>(
    config,
    "POST",
    "/api/world/runtime/stop",
    payload,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else if (res.data.ok) {
    const header = res.data.aborted
      ? `⏹️ 已中止当前轮次：${res.data.scopeKey}`
      : `ℹ️ 当前空间无运行中轮次：${res.data.scopeKey}`;
    const lines = [
      header,
      ...(res.data.sessionId ? [`  会话：${res.data.sessionId}`] : []),
      ...(typeof res.data.clearedQueued === "number"
        ? [`  清理排队消息：${res.data.clearedQueued} 条`]
        : []),
      ...(res.data.summary ? [`  说明：${res.data.summary}`] : []),
    ];
    io.stdout.write(`${lines.join("\n")}\n`);
  } else {
    io.stderr.write(
      `stop 操作未成功（${res.data.code ?? "failed"}）：${res.data.reason ?? res.data.summary ?? "未知错误"}\n`,
    );
  }
  return res.data.ok ? 0 : 1;
}

export async function runRelaySubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["from", "to"],
    booleanFlags: ["force", "json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> relay <fromScopeKey> <toScopeKey> [--force] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const fromScopeKey = parsed.positionals[0]?.trim() || parsed.strings.from?.trim();
  const toScopeKey = parsed.positionals[1]?.trim() || parsed.strings.to?.trim();
  if (!fromScopeKey || !toScopeKey) {
    io.stderr.write(
      "relay 缺少必填参数 <fromScopeKey> <toScopeKey>，例如：penguin world --server <url> relay telegram/tg1/private/u_1 telegram/tg1/group/-1001\n",
    );
    return 1;
  }
  if (fromScopeKey === toScopeKey) {
    io.stderr.write("来源空间与目标空间相同，无需执行会话接力。\n");
    return 1;
  }

  const payload: Record<string, unknown> = {
    fromScopeKey,
    toScopeKey,
    ...(parsed.booleans.force ? { force: true } : {}),
  };

  const res = await requestWorldApi<WorldRelaySessionResult>(
    config,
    "POST",
    "/api/world/runtime/relay",
    payload,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else if (res.data.ok) {
    const lines = [
      `🔀 已完成会话接力迁移：${res.data.fromScopeKey} -> ${res.data.toScopeKey}`,
      `  迁移会话：${res.data.sessionId}`,
      ...(res.data.createdBindingName ? [`  新建规则：${res.data.createdBindingName}`] : []),
      ...(res.data.removedBindingNames?.length
        ? [`  移除旧规则：${res.data.removedBindingNames.join(", ")}`]
        : []),
    ];
    if (res.data.notifiedScopes?.length) {
      lines.push("  空间通知：");
      for (const n of res.data.notifiedScopes) {
        const icon = n.delivered ? "✅" : "⚠️";
        const detail = n.reason ? ` (${n.reason})` : "";
        lines.push(`    ${icon} ${n.scopeKey}${detail}`);
      }
    }
    if (res.data.summary) {
      lines.push(`  说明：${res.data.summary}`);
    }
    io.stdout.write(`${lines.join("\n")}\n`);
  } else {
    io.stderr.write(
      `relay 操作未成功（${res.data.code ?? "failed"}）：${res.data.reason ?? res.data.summary ?? "未知错误"}\n`,
    );
  }
  return res.data.ok ? 0 : 1;
}

export async function runAskSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["scope", "question", "options", "session", "timeout-sec"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> ask <scopeKey> --question <text> --options <a,b,c> [--session <id>] [--timeout-sec <n>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const scopeKey = parsed.positionals[0]?.trim() || parsed.strings.scope?.trim();
  const question = parsed.strings.question?.trim();
  const rawOptions = parsed.strings.options?.trim();
  if (!scopeKey) {
    io.stderr.write("ask 缺少必填参数 <scopeKey>。\n");
    return 1;
  }
  if (!question) {
    io.stderr.write("ask 缺少必填参数 --question <text>。\n");
    return 1;
  }
  if (!rawOptions) {
    io.stderr.write("ask 缺少必填参数 --options <a,b,c>（需提供 2 至 4 个逗号分隔的选项）。\n");
    return 1;
  }

  const labels = rawOptions
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (labels.length < 2 || labels.length > 4) {
    io.stderr.write("参数 --options 必须提供 2 至 4 个非空选项（以逗号分隔）。\n");
    return 1;
  }
  const options: WorldQuestionOption[] = labels.map((label, idx) => ({
    id: `opt_${idx + 1}`,
    label,
  }));

  let timeoutSec: number | undefined;
  if (parsed.strings["timeout-sec"] !== undefined) {
    const n = Number(parsed.strings["timeout-sec"]);
    if (!Number.isInteger(n) || n < 10) {
      io.stderr.write("参数 --timeout-sec 必须为不小于 10 的整数。\n");
      return 1;
    }
    timeoutSec = n;
  }

  const sessionId = parsed.strings.session?.trim();
  const payload: Record<string, unknown> = {
    scopeKey,
    ...(sessionId ? { sessionId } : {}),
    question,
    options,
    ...(timeoutSec !== undefined ? { timeoutSec } : {}),
  };

  const res = await requestWorldApi<WorldAskResponse>(
    config,
    "POST",
    "/api/world/runtime/ask",
    payload,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    const { question: q, delivery } = res.data;
    const renderLabel =
      delivery.renderMode === "buttons" ? "原生按钮卡片 (buttons)" : "编号文本回退 (text)";
    const optList = q.options.map((o, idx) => `${idx + 1}. ${o.label} (${o.id})`).join(" | ");
    const header = delivery.delivered
      ? `❓ 已发送互动提问卡：${q.id}`
      : `⚠️ 已创建互动提问卡（未自动送达）：${q.id}`;
    const lines = [
      header,
      `  空间：${q.scopeKey}`,
      `  问题：${q.question}`,
      `  选项：${optList}`,
      `  渲染方式：${renderLabel} | 送达：${delivery.delivered ? "已送达" : "未送达"}${delivery.messageId ? ` | 消息ID：${delivery.messageId}` : ""}`,
      `  状态：${q.status} | 过期时间：${q.expiresAt}`,
      ...(delivery.reason ? [`  提示：${delivery.reason}`] : []),
    ];
    io.stdout.write(`${lines.join("\n")}\n`);
  }
  return 0;
}

export async function runSessionsSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["account"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world --server <url> sessions [--account <name>] [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const account = parsed.strings.account?.trim();
  const qs = account ? `?account=${encodeURIComponent(account)}` : "";
  const res = await requestWorldApi<WorldActiveSessionsResponse>(
    config,
    "GET",
    `/api/world/runtime/sessions${qs}`,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    const {
      sessions = [],
      activeWorkerCount = 0,
      maxConcurrentWorkers = 3,
      queuedDispatchCount = 0,
    } = res.data;
    const lines = [
      `活跃 World 会话总览（${sessions.length} 个会话 | 活跃 Worker：${activeWorkerCount} / ${maxConcurrentWorkers} | 排队任务：${queuedDispatchCount}）：`,
    ];
    if (sessions.length === 0) {
      lines.push("  （暂无活跃绑定会话）");
    } else {
      for (const s of sessions) {
        const tags = [
          s.activeTurn ? "[运行中]" : "",
          s.isPassThrough ? "[直通 Pass-Through]" : "",
          s.workerStatus ? `[Worker:${s.workerStatus}]` : "",
        ]
          .filter(Boolean)
          .join(" ");
        const tagPart = tags ? ` ${tags}` : "";
        const branchPart = s.workerBranch ? ` | 分支：${s.workerBranch}` : "";
        lines.push(`- ${s.sessionId} <- ${s.scopeKey} (${s.chatLabel})${tagPart}`);
        lines.push(
          `  平台：${s.platform}/${s.botId} | 触发：on=${s.on} | 发回：back=${s.back}${branchPart}`,
        );
        if (s.prUrl) {
          lines.push(`  PR：${s.prUrl}`);
        }
      }
    }
    io.stdout.write(`${lines.join("\n")}\n`);
  }
  return 0;
}

export async function runExplainSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: [
      "preset",
      "scope",
      "text",
      "platform",
      "chat-kind",
      "topic",
      "consumer",
      "event-type",
      "sender",
      "action",
    ],
    booleanFlags: ["mention", "mentioned", "json"],
    negatableBooleans: ["mention", "mentioned"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> explain [--preset <p>] [--scope <scopeKey>] [--text <text>] [--mention] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }

  const mentioned =
    parsed.booleans.mention !== undefined ? parsed.booleans.mention : parsed.booleans.mentioned;

  const payload: Record<string, unknown> = {
    ...(parsed.strings.preset?.trim() ? { preset: parsed.strings.preset.trim() } : {}),
    ...(parsed.strings.scope?.trim() ? { scopeKey: parsed.strings.scope.trim() } : {}),
    ...(parsed.strings.text !== undefined ? { text: parsed.strings.text } : {}),
    ...(mentioned !== undefined ? { mentioned } : {}),
    ...(parsed.strings.platform?.trim() ? { platform: parsed.strings.platform.trim() } : {}),
    ...(parsed.strings["chat-kind"]?.trim() ? { chatKind: parsed.strings["chat-kind"].trim() } : {}),
    ...(parsed.strings.topic?.trim() ? { topicLabel: parsed.strings.topic.trim() } : {}),
    ...(parsed.strings.consumer?.trim() ? { consumer: parsed.strings.consumer.trim() } : {}),
    ...(parsed.strings["event-type"]?.trim()
      ? { eventType: parsed.strings["event-type"].trim() }
      : {}),
    ...(parsed.strings.sender?.trim() ? { senderId: parsed.strings.sender.trim() } : {}),
    ...(parsed.strings.action?.trim() ? { action: parsed.strings.action.trim() } : {}),
  };

  const res = await requestWorldApi<WorldExplainResponse>(
    config,
    "POST",
    "/api/world/runtime/explain",
    payload,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    io.stdout.write(formatExplainResult(res.data));
  }
  return 0;
}
