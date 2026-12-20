/**
 * Active-pull (`ls`, `history`, `cursor`) and Passive-binding/dual-hook (`binding`/`hook`, `filter`)
 * CLI subcommand handlers for `penguin world --server <url>`.
 *
 * Strict DAG rule: MUST NOT import `../world.js`.
 */
import {
  deriveScopeParts,
  formatBindingsList,
  formatHistoryResponse,
  formatOverviewList,
  formatScopeDetail,
  parseCommandScriptString,
  parseSubcommandArgs,
  requestWorldApi,
  VALID_BACK_MODES,
  VALID_CHAT_KINDS,
  VALID_EMIT_MODES,
  VALID_FILTER_DIRECTIONS,
  VALID_FILTER_KINDS,
  VALID_FILTER_ON_ERRORS,
  VALID_ON_MODES,
  VALID_PLATFORMS,
  type WorldBackMode,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldCliIo,
  type WorldCompatibilityResult,
  type WorldCursorRecord,
  type WorldEmitMode,
  type WorldHookFilterDirection,
  type WorldHookFilterOnError,
  type WorldHookFilterRule,
  type WorldOnMode,
  type WorldOverviewResponse,
  type WorldScopeMessagesResponse,
  type WorldServerRequestConfig,
} from "./http-client.js";

function deriveAutoBindingName(scopeKey: string): string {
  const slug = scopeKey
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 72);
  return `bind_${slug || "scope"}`;
}

export async function runLsSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, { booleanFlags: ["json"] });
  if (parsed.booleans.help) {
    io.stdout.write("用法：penguin world --server <url> ls [scopeKey] [--json]\n");
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  if (parsed.positionals.length > 1) {
    io.stderr.write("ls 最多接受一个 scopeKey 参数。\n");
    return 1;
  }
  const targetScope = parsed.positionals[0]?.trim();
  const res = await requestWorldApi<WorldOverviewResponse>(config, "GET", "/api/world/overview");
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (!targetScope) {
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      io.stdout.write(formatOverviewList(res.data));
    }
    return 0;
  }
  const scope = (res.data.scopes ?? []).find((s) => s.scopeKey === targetScope);
  if (!scope) {
    io.stderr.write(`未找到对应的 World 空间：${targetScope}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(scope, null, 2)}\n`);
  } else {
    io.stdout.write(formatScopeDetail(scope));
  }
  return 0;
}

export async function runHistorySubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, {
    stringFlags: ["limit", "since", "since-seq", "before-seq", "scope"],
    booleanFlags: ["json"],
  });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> history <scopeKey> [--limit N] [--since <ms>] [--since-seq <n>] [--before-seq <n>] [--json]\n",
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
      "history 缺少必填参数 <scopeKey>，例如：penguin world --server <url> history qq/bot1/group/123\n",
    );
    return 1;
  }
  const query = new URLSearchParams();
  if (parsed.strings.limit !== undefined) {
    const limit = Number(parsed.strings.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      io.stderr.write("参数 --limit 必须为正整数。\n");
      return 1;
    }
    query.set("limit", String(limit));
  } else {
    query.set("limit", "30");
  }
  if (parsed.strings.since !== undefined) {
    const since = Number(parsed.strings.since);
    if (!Number.isFinite(since)) {
      io.stderr.write("参数 --since 必须为毫秒时间戳数字。\n");
      return 1;
    }
    query.set("since", String(Math.floor(since)));
  }
  if (parsed.strings["since-seq"] !== undefined) {
    const sinceSeq = Number(parsed.strings["since-seq"]);
    if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
      io.stderr.write("参数 --since-seq 必须为非负整数。\n");
      return 1;
    }
    query.set("sinceSeq", String(sinceSeq));
  }
  if (parsed.strings["before-seq"] !== undefined) {
    const beforeSeq = Number(parsed.strings["before-seq"]);
    if (!Number.isInteger(beforeSeq) || beforeSeq < 1) {
      io.stderr.write("参数 --before-seq 必须为正整数。\n");
      return 1;
    }
    query.set("beforeSeq", String(beforeSeq));
  }

  const encodedScope = encodeURIComponent(scopeKey);
  const res = await requestWorldApi<WorldScopeMessagesResponse>(
    config,
    "GET",
    `/api/world/scopes/${encodedScope}/messages?${query.toString()}`,
  );
  if (!res.ok) {
    io.stderr.write(`${res.message}\n`);
    return 1;
  }
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    io.stdout.write(formatHistoryResponse(res.data));
  }
  return 0;
}

export async function runBindingSubcommand(
  cmd: string,
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
  onExplain?: (subRest: readonly string[]) => Promise<number>,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(
      [
        `用法：penguin world --server <url> ${cmd} <ls|set|rm|explain> [参数...]`,
        `  ${cmd} ls [--json]`,
        `  ${cmd} set --scope <scopeKey> --session <sessionId> [--name <name>] [--platform <p>] [--bot <id>] [--chat-kind group|private] [--chat-label <label>] [--topic <t>] [--on off|mention|all] [--back off|reply|send] [--emit final|each] [--observe] [--split] [--markdown] [--retain-history] [--inbound-filter <name>] [--outbound-filter <name>] [--inbound-script <cmd>] [--outbound-script <cmd>] [--json]`,
        `  ${cmd} rm <name> [--purge-history] [--json]`,
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "ls" || sub === "list") {
    const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
    if (parsed.booleans.help) {
      io.stdout.write(`用法：penguin world --server <url> ${cmd} ls [--json]\n`);
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const res = await requestWorldApi<WorldOverviewResponse>(config, "GET", "/api/world/overview");
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const bindings = res.data.bindings ?? [];
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify({ bindings, count: bindings.length }, null, 2)}\n`);
    } else {
      io.stdout.write(formatBindingsList(bindings));
    }
    return 0;
  }

  if (sub === "set") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: [
        "scope",
        "session",
        "name",
        "platform",
        "bot",
        "bot-id",
        "chat-kind",
        "chat-label",
        "topic",
        "on",
        "back",
        "emit",
        "inbound-filter",
        "outbound-filter",
        "inbound-script",
        "outbound-script",
      ],
      booleanFlags: [
        "observe",
        "split",
        "markdown",
        "retain-history",
        "allow-proactive-tool",
        "sync-desktop-output",
        "json",
      ],
      negatableBooleans: [
        "observe",
        "split",
        "markdown",
        "retain-history",
        "allow-proactive-tool",
        "sync-desktop-output",
      ],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        `用法：penguin world --server <url> ${cmd} set --scope <scopeKey> --session <sessionId> [--name <name>] [--platform <p>] [--bot <id>] [--chat-kind group|private] [--chat-label <label>] [--topic <t>] [--on off|mention|all] [--back off|reply|send] [--emit final|each] [--observe] [--split] [--markdown] [--retain-history] [--allow-proactive-tool|--no-allow-proactive-tool] [--sync-desktop-output|--no-sync-desktop-output] [--inbound-filter <name>] [--outbound-filter <name>] [--inbound-script <cmd>] [--outbound-script <cmd>] [--json]\n`,
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const scopeKey = parsed.strings.scope?.trim();
    const sessionId = parsed.strings.session?.trim();
    if (!scopeKey) {
      io.stderr.write("binding set 缺少必填参数 --scope <scopeKey>。\n");
      return 1;
    }
    if (!sessionId) {
      io.stderr.write("binding set 缺少必填参数 --session <sessionId>。\n");
      return 1;
    }

    const derived = deriveScopeParts(scopeKey);
    const platform = parsed.strings.platform?.trim().toLowerCase() || derived.platform;
    if (!platform || (!VALID_PLATFORMS.has(platform) && platform !== "board")) {
      io.stderr.write(
        "无法识别平台类型：请通过 --platform 指定 qq/feishu/telegram/discord/wechat/github，或使用 <platform>/<botId>/<group|private|repo>/<id> 格式的 --scope。\n",
      );
      return 1;
    }

    const botId =
      parsed.strings.bot?.trim() ||
      parsed.strings["bot-id"]?.trim() ||
      derived.botId ||
      "default";

    const rawChatKind = parsed.strings["chat-kind"]?.trim().toLowerCase();
    if (rawChatKind !== undefined && !VALID_CHAT_KINDS.has(rawChatKind)) {
      io.stderr.write("参数 --chat-kind 必须为 group 或 private。\n");
      return 1;
    }
    const chatKind: WorldChatKind =
      (rawChatKind as WorldChatKind | undefined) ?? derived.chatKind ?? "group";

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
    const rawEmit = parsed.strings.emit?.trim().toLowerCase();
    if (rawEmit !== undefined && !VALID_EMIT_MODES.has(rawEmit)) {
      io.stderr.write("参数 --emit 必须为 final 或 each。\n");
      return 1;
    }

    const explicitName = parsed.strings.name?.trim() || parsed.positionals[0]?.trim();
    const chatLabel = parsed.strings["chat-label"]?.trim() || derived.chatLabel;
    const topicLabel = parsed.strings.topic?.trim() || derived.topicLabel;

    const rawInboundScript = parsed.strings["inbound-script"]?.trim();
    const rawOutboundScript = parsed.strings["outbound-script"]?.trim();
    const hasScriptFlags = Boolean(rawInboundScript || rawOutboundScript);

    let inboundFilterName = parsed.strings["inbound-filter"]?.trim();
    let outboundFilterName = parsed.strings["outbound-filter"]?.trim();

    const effectiveBindingName =
      explicitName || (hasScriptFlags ? deriveAutoBindingName(scopeKey) : undefined);

    if (rawInboundScript) {
      const parsedCmd = parseCommandScriptString(rawInboundScript);
      if (!parsedCmd) {
        io.stderr.write("参数 --inbound-script 不能为空。\n");
        return 1;
      }
      const filterName = `${effectiveBindingName!}:inbound`;
      const fRes = await requestWorldApi<{ filter?: WorldHookFilterRule }>(
        config,
        "POST",
        "/api/world/filters",
        {
          name: filterName,
          scopeKey,
          direction: "inbound",
          bindingName: effectiveBindingName!,
          kind: "command",
          config: {
            command: parsedCmd.command,
            ...(parsedCmd.args.length > 0 ? { args: parsedCmd.args } : {}),
          },
          onError: "drop",
          enabled: true,
        },
      );
      if (!fRes.ok) {
        io.stderr.write(`创建入站绑定脚本过滤规则失败：${fRes.message}\n`);
        return 1;
      }
      inboundFilterName = filterName;
    }

    if (rawOutboundScript) {
      const parsedCmd = parseCommandScriptString(rawOutboundScript);
      if (!parsedCmd) {
        io.stderr.write("参数 --outbound-script 不能为空。\n");
        return 1;
      }
      const filterName = `${effectiveBindingName!}:outbound`;
      const fRes = await requestWorldApi<{ filter?: WorldHookFilterRule }>(
        config,
        "POST",
        "/api/world/filters",
        {
          name: filterName,
          scopeKey,
          direction: "outbound",
          bindingName: effectiveBindingName!,
          kind: "command",
          config: {
            command: parsedCmd.command,
            ...(parsedCmd.args.length > 0 ? { args: parsedCmd.args } : {}),
          },
          onError: "drop",
          enabled: true,
        },
      );
      if (!fRes.ok) {
        io.stderr.write(`创建出站绑定脚本过滤规则失败：${fRes.message}\n`);
        return 1;
      }
      outboundFilterName = filterName;
    }

    const payload: Record<string, unknown> = {
      scopeKey,
      sessionId,
      platform,
      botId,
      chatKind,
      ...(effectiveBindingName ? { name: effectiveBindingName } : {}),
      ...(chatLabel ? { chatLabel } : {}),
      ...(topicLabel ? { topicLabel } : {}),
      ...(rawOn ? { on: rawOn as WorldOnMode } : {}),
      ...(rawBack ? { back: rawBack as WorldBackMode } : {}),
      ...(rawEmit ? { emit: rawEmit as WorldEmitMode } : {}),
      ...(parsed.booleans.observe !== undefined ? { observe: parsed.booleans.observe } : {}),
      ...(parsed.booleans.split !== undefined ? { split: parsed.booleans.split } : {}),
      ...(parsed.booleans.markdown !== undefined ? { markdown: parsed.booleans.markdown } : {}),
      ...(parsed.booleans["retain-history"] !== undefined
        ? { retainHistory: parsed.booleans["retain-history"] }
        : {}),
      ...(parsed.booleans["allow-proactive-tool"] !== undefined
        ? { allowProactiveTool: parsed.booleans["allow-proactive-tool"] }
        : {}),
      ...(parsed.booleans["sync-desktop-output"] !== undefined
        ? { syncDesktopOutput: parsed.booleans["sync-desktop-output"] }
        : {}),
      ...(inboundFilterName ? { inboundFilter: inboundFilterName } : {}),
      ...(outboundFilterName ? { outboundFilter: outboundFilterName } : {}),
    };

    const res = await requestWorldApi<{
      binding?: WorldBindingRecord;
      compatibility?: WorldCompatibilityResult;
    }>(config, "POST", "/api/world/bindings", payload);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const b = res.data.binding;
      if (b) {
        const kind = b.chatKind === "private" ? "私聊" : "群聊";
        const filterParts: string[] = [];
        const inF = b.inboundFilter ?? inboundFilterName;
        const outF = b.outboundFilter ?? outboundFilterName;
        if (inF) filterParts.push(`入站脚本=${inF}`);
        if (outF) filterParts.push(`出站脚本=${outF}`);
        const lines = [
          `已保存空间挂载规则：${b.name}`,
          `  空间：${b.scopeKey} (${b.platform}/${b.botId} · ${kind} · ${b.chatLabel}${b.topicLabel ? ` / ${b.topicLabel}` : ""})`,
          `  会话：${b.sessionId}`,
          `  策略：on=${b.on}${b.observe ? " (全量观察)" : ""} | back=${b.back} | emit=${b.emit} | split=${b.split ? "开" : "关"} | markdown=${b.markdown ? "开" : "关"} | 历史留存=${b.retainHistory ? "开" : "关"} | 主动工具=${b.allowProactiveTool === false ? "关" : "开"} | 桌面播报=${b.syncDesktopOutput ? "开" : "关"}`,
          ...(filterParts.length > 0 ? [`  脚本 Hook：${filterParts.join(" | ")}`] : []),
        ];
        const warnings = res.data.compatibility?.warnings ?? b.compatibility?.warnings ?? [];
        for (const w of warnings) {
          lines.push(`  注意：${w}`);
        }
        io.stdout.write(`${lines.join("\n")}\n`);
      } else {
        io.stdout.write("已保存空间挂载规则。\n");
      }
    }
    return 0;
  }

  if (sub === "rm" || sub === "remove" || sub === "delete") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["name"],
      booleanFlags: ["purge-history", "json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        `用法：penguin world --server <url> ${cmd} rm <name> [--purge-history] [--json]\n`,
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
    if (!name) {
      io.stderr.write(`${cmd} rm 缺少必填参数 <name>。\n`);
      return 1;
    }
    const suffix = parsed.booleans["purge-history"] ? "?purgeHistory=true" : "";
    const res = await requestWorldApi<{ ok?: boolean; name?: string }>(
      config,
      "DELETE",
      `/api/world/bindings/${encodeURIComponent(name)}${suffix}`,
    );
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      io.stdout.write(`已删除空间挂载规则：${res.data.name ?? name}\n`);
    }
    return 0;
  }

  if (sub === "explain" && onExplain) {
    return await onExplain(subRest);
  }

  io.stderr.write(`未知的 ${cmd} 子命令：${sub}（支持 ls、set、rm、explain）。\n`);
  return 1;
}

export async function runFilterSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> filter ls [--direction inbound|outbound] [--binding <name>] [--scope <scopeKey>] [--json]",
        "  penguin world --server <url> filter set <name> --scope <scopeKey|*> --kind debounce|command",
        "                               [--direction inbound|outbound] [--binding <name>] [--on-error drop|dispatch|send]",
        "                               [--window-ms <n>] [--max-wait-ms <n>]",
        "                               [--command <cmd>] [--args '<json>'] [--timeout-ms <n>]",
        "                               [--disabled] [--json]",
        "  penguin world --server <url> filter rm <name> [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "ls" || sub === "list") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["direction", "binding", "scope"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> filter ls [--direction inbound|outbound] [--binding <name>] [--scope <scopeKey>] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const rawDir = parsed.strings.direction?.trim().toLowerCase();
    if (rawDir !== undefined && !VALID_FILTER_DIRECTIONS.has(rawDir)) {
      io.stderr.write("参数 --direction 必须为 inbound 或 outbound。\n");
      return 1;
    }
    const bindingName = parsed.strings.binding?.trim();
    const scopeKey = parsed.strings.scope?.trim();
    const query = new URLSearchParams();
    if (rawDir) query.set("direction", rawDir);
    if (bindingName) query.set("bindingName", bindingName);
    if (scopeKey) query.set("scopeKey", scopeKey);
    const qs = query.toString() ? `?${query.toString()}` : "";

    const res = await requestWorldApi<
      { filters?: WorldHookFilterRule[]; count?: number } | WorldHookFilterRule[]
    >(config, "GET", `/api/world/filters${qs}`);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const filters = Array.isArray(res.data) ? res.data : (res.data.filters ?? []);
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify({ filters, count: filters.length }, null, 2)}\n`);
    } else if (filters.length === 0) {
      io.stdout.write("暂无持久化双端过滤规则。\n");
    } else {
      const lines = [`持久化双端过滤规则（${filters.length}）：`];
      for (const f of filters) {
        const dir = f.direction ?? "inbound";
        const st = f.enabled ? "已启用" : "已禁用";
        const bindPart = f.bindingName ? ` binding=${f.bindingName}` : "";
        const errPart = f.onError ? ` onError=${f.onError}` : "";
        lines.push(`- ${f.name} [${dir} · ${f.kind} · ${st}] scope=${f.scopeKey}${bindPart}${errPart}`);
        lines.push(`  配置：${JSON.stringify(f.config ?? {})}`);
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "set") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: [
        "name",
        "scope",
        "kind",
        "type",
        "direction",
        "binding",
        "on-error",
        "window-ms",
        "max-wait-ms",
        "command",
        "args",
        "timeout-ms",
      ],
      booleanFlags: ["disabled", "enabled", "json"],
      negatableBooleans: ["enabled"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> filter set <name> --scope <scopeKey|*> --kind debounce|command [--direction inbound|outbound] [--binding <name>] [--on-error drop|dispatch|send] [--window-ms <n>] [--max-wait-ms <n>] [--command <cmd>] [--args '<json>'] [--timeout-ms <n>] [--disabled] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
    if (!name) {
      io.stderr.write("filter set 缺少必填参数 <name>。\n");
      return 1;
    }
    const rawDir = parsed.strings.direction?.trim().toLowerCase();
    if (rawDir !== undefined && !VALID_FILTER_DIRECTIONS.has(rawDir)) {
      io.stderr.write("参数 --direction 必须为 inbound 或 outbound。\n");
      return 1;
    }
    const direction: WorldHookFilterDirection =
      rawDir === "outbound" ? "outbound" : "inbound";

    const kind = (parsed.strings.kind ?? parsed.strings.type)?.trim().toLowerCase();
    if (!kind || !VALID_FILTER_KINDS.has(kind)) {
      io.stderr.write(
        "filter set 缺少或无效的参数 --kind / --type（必须为 debounce 或 command）。\n",
      );
      return 1;
    }

    if (direction === "outbound" && kind === "debounce") {
      io.stderr.write(
        '出站过滤（--direction outbound）不支持 debounce 防抖模式，仅支持 command 外部脚本过滤。\n',
      );
      return 1;
    }

    const rawOnError = parsed.strings["on-error"]?.trim().toLowerCase();
    let onError: WorldHookFilterOnError | undefined;
    if (rawOnError !== undefined) {
      if (!VALID_FILTER_ON_ERRORS.has(rawOnError)) {
        io.stderr.write("参数 --on-error 必须为 drop、dispatch 或 send。\n");
        return 1;
      }
      if (direction === "outbound" && rawOnError === "dispatch") {
        io.stderr.write("出站过滤（--direction outbound）的 --on-error 仅支持 drop 或 send。\n");
        return 1;
      }
      if (direction === "inbound" && rawOnError === "send") {
        io.stderr.write("入站过滤（--direction inbound）的 --on-error 仅支持 drop 或 dispatch。\n");
        return 1;
      }
      onError = rawOnError as WorldHookFilterOnError;
    }

    const scopeKey = parsed.strings.scope?.trim() || "*";
    const bindingName = parsed.strings.binding?.trim();
    const enabled =
      parsed.booleans.disabled === true
        ? false
        : parsed.booleans.enabled !== undefined
          ? parsed.booleans.enabled
          : true;

    const filterConfig: Record<string, unknown> = {};
    if (kind === "debounce") {
      if (parsed.strings["window-ms"] !== undefined) {
        const n = Number(parsed.strings["window-ms"]);
        if (!Number.isFinite(n) || n <= 0) {
          io.stderr.write("参数 --window-ms 必须为正整数（毫秒）。\n");
          return 1;
        }
        filterConfig.windowMs = Math.floor(n);
      }
      if (parsed.strings["max-wait-ms"] !== undefined) {
        const n = Number(parsed.strings["max-wait-ms"]);
        if (!Number.isFinite(n) || n <= 0) {
          io.stderr.write("参数 --max-wait-ms 必须为正整数（毫秒）。\n");
          return 1;
        }
        filterConfig.maxWaitMs = Math.floor(n);
      }
    } else {
      const command = parsed.strings.command?.trim();
      if (!command) {
        io.stderr.write("command 类型过滤器缺少必填参数 --command <cmd>。\n");
        return 1;
      }
      filterConfig.command = command;
      if (parsed.strings.args !== undefined) {
        try {
          const parsedArgs = JSON.parse(parsed.strings.args) as unknown;
          if (!Array.isArray(parsedArgs) || parsedArgs.some((item) => typeof item !== "string")) {
            io.stderr.write(
              '参数 --args 必须是 JSON 字符串数组，例如：--args \'["script.mjs","--strict"]\'\n',
            );
            return 1;
          }
          filterConfig.args = parsedArgs;
        } catch (err) {
          io.stderr.write(
            `参数 --args JSON 解析失败：${err instanceof Error ? err.message : String(err)}\n`,
          );
          return 1;
        }
      }
      if (parsed.strings["timeout-ms"] !== undefined) {
        const n = Number(parsed.strings["timeout-ms"]);
        if (!Number.isFinite(n) || n <= 0) {
          io.stderr.write("参数 --timeout-ms 必须为正整数（毫秒）。\n");
          return 1;
        }
        filterConfig.timeoutMs = Math.floor(n);
      }
    }

    const res = await requestWorldApi<
      { filter?: WorldHookFilterRule } & Partial<WorldHookFilterRule>
    >(config, "POST", "/api/world/filters", {
      name,
      scopeKey,
      direction,
      ...(bindingName ? { bindingName } : {}),
      kind,
      config: filterConfig,
      ...(onError !== undefined ? { onError } : {}),
      enabled,
    });
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const saved = res.data.filter ?? (res.data as WorldHookFilterRule);
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const savedDir = saved.direction ?? direction;
      const dirLabel = savedDir === "outbound" ? "出站" : "入站";
      const bindPart = (saved.bindingName ?? bindingName)
        ? ` binding=${saved.bindingName ?? bindingName}`
        : "";
      const errPart = (saved.onError ?? onError) ? ` onError=${saved.onError ?? onError}` : "";
      io.stdout.write(
        `✅ 已保存${dirLabel}前置过滤器：${saved.name ?? name} [${savedDir} · ${saved.kind ?? kind} · ${(saved.enabled ?? enabled) ? "已启用" : "已禁用"}] scope=${saved.scopeKey ?? scopeKey}${bindPart}${errPart}\n`,
      );
    }
    return 0;
  }

  if (sub === "rm" || sub === "remove" || sub === "delete") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["name"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> filter rm <name> [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const name = parsed.positionals[0]?.trim() || parsed.strings.name?.trim();
    if (!name) {
      io.stderr.write("filter rm 缺少必填参数 <name>。\n");
      return 1;
    }
    const res = await requestWorldApi<{
      ok?: boolean;
      deleted?: boolean;
      removed?: boolean;
      name?: string;
    }>(config, "DELETE", `/api/world/filters/${encodeURIComponent(name)}`);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const wasRemoved = res.data.deleted ?? res.data.removed ?? true;
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      io.stdout.write(
        !wasRemoved
          ? `提示：未找到过滤器 ${name}。\n`
          : `✅ 已删除入站前置过滤器：${res.data.name ?? name}\n`,
      );
    }
    return 0;
  }

  io.stderr.write(`未知的 filter 子命令：${sub}（支持 ls、set、rm）。\n`);
  return 1;
}

export async function runCursorSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> cursor ls [--consumer <c>] [--scope <scopeKey>] [--json]",
        "  penguin world --server <url> cursor get <consumer> <scopeKey> [--json]",
        "  penguin world --server <url> cursor set <consumer> <scopeKey> --seq <n> [--meta '<json>'] [--json]",
        "  penguin world --server <url> cursor rm <consumer> <scopeKey> [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "ls" || sub === "list") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["consumer", "scope"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> cursor ls [--consumer <c>] [--scope <scopeKey>] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const query = new URLSearchParams();
    if (parsed.strings.consumer?.trim()) query.set("consumer", parsed.strings.consumer.trim());
    if (parsed.strings.scope?.trim()) query.set("scopeKey", parsed.strings.scope.trim());
    const qs = query.toString() ? `?${query.toString()}` : "";
    const res = await requestWorldApi<
      { cursors?: WorldCursorRecord[]; count?: number } | WorldCursorRecord[]
    >(config, "GET", `/api/world/cursors${qs}`);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const cursors = Array.isArray(res.data) ? res.data : (res.data.cursors ?? []);
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify({ cursors, count: cursors.length }, null, 2)}\n`);
    } else if (cursors.length === 0) {
      io.stdout.write("暂无持久化消息游标。\n");
    } else {
      const lines = [`消息进度游标（${cursors.length}）：`];
      for (const cur of cursors) {
        lines.push(`- [${cur.consumer}] ${cur.scopeKey} -> seq=${cur.cursorSeq} (更新于 ${cur.updatedAt})`);
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "get") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["consumer", "scope"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> cursor get <consumer> <scopeKey> [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const consumer = parsed.positionals[0]?.trim() || parsed.strings.consumer?.trim();
    const scopeKey = parsed.positionals[1]?.trim() || parsed.strings.scope?.trim();
    if (!consumer || !scopeKey) {
      io.stderr.write("cursor get 缺少必填参数：<consumer> <scopeKey>。\n");
      return 1;
    }
    const qs = new URLSearchParams({ consumer, scopeKey }).toString();
    const res = await requestWorldApi<{
      cursor?: WorldCursorRecord | null;
      cursors?: WorldCursorRecord[];
    }>(config, "GET", `/api/world/cursors?${qs}`);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const cursor =
      res.data.cursor !== undefined
        ? res.data.cursor
        : (res.data.cursors ?? []).find((c) => c.consumer === consumer && c.scopeKey === scopeKey) ??
          null;
    if (parsed.booleans.json) {
      io.stdout.write(
        `${JSON.stringify({ consumer, scopeKey, found: cursor !== null, cursor }, null, 2)}\n`,
      );
    } else if (!cursor) {
      io.stdout.write(`未找到游标：[${consumer}] ${scopeKey}（尚未记录进度，可视为 seq=0）。\n`);
    } else {
      const lines = [
        `游标详情：[${cursor.consumer}] ${cursor.scopeKey}`,
        `  当前 seq：${cursor.cursorSeq}`,
        `  更新时间：${cursor.updatedAt}`,
      ];
      if (cursor.metadata && Object.keys(cursor.metadata).length > 0) {
        lines.push(`  元信息：${JSON.stringify(cursor.metadata)}`);
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "set") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["consumer", "scope", "seq", "meta"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> cursor set <consumer> <scopeKey> --seq <n> [--meta '<json>'] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const consumer = parsed.positionals[0]?.trim() || parsed.strings.consumer?.trim();
    const scopeKey = parsed.positionals[1]?.trim() || parsed.strings.scope?.trim();
    if (!consumer || !scopeKey) {
      io.stderr.write("cursor set 缺少必填参数：<consumer> <scopeKey>。\n");
      return 1;
    }
    if (parsed.strings.seq === undefined) {
      io.stderr.write("cursor set 缺少必填参数 --seq <n>。\n");
      return 1;
    }
    const cursorSeq = Number(parsed.strings.seq);
    if (!Number.isInteger(cursorSeq) || cursorSeq < 0) {
      io.stderr.write("参数 --seq 必须为非负整数。\n");
      return 1;
    }
    let metadata: Record<string, unknown> | undefined;
    if (parsed.strings.meta !== undefined) {
      try {
        const parsedMeta = JSON.parse(parsed.strings.meta) as unknown;
        if (!parsedMeta || typeof parsedMeta !== "object" || Array.isArray(parsedMeta)) {
          io.stderr.write('参数 --meta 必须是 JSON 对象，例如：--meta \'{"note":"ok"}\'\n');
          return 1;
        }
        metadata = parsedMeta as Record<string, unknown>;
      } catch (err) {
        io.stderr.write(
          `参数 --meta JSON 解析失败：${err instanceof Error ? err.message : String(err)}\n`,
        );
        return 1;
      }
    }
    const res = await requestWorldApi<{ ok?: boolean; cursor: WorldCursorRecord }>(
      config,
      "PUT",
      "/api/world/cursors",
      {
        consumer,
        scopeKey,
        cursorSeq,
        ...(metadata ? { metadata } : {}),
      },
    );
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const cur = res.data.cursor;
      io.stdout.write(`✅ 已更新游标 [${cur.consumer}] ${cur.scopeKey} -> seq=${cur.cursorSeq}\n`);
    }
    return 0;
  }

  if (sub === "rm" || sub === "remove" || sub === "delete") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["consumer", "scope"],
      booleanFlags: ["json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> cursor rm <consumer> <scopeKey> [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const consumer = parsed.positionals[0]?.trim() || parsed.strings.consumer?.trim();
    const scopeKey = parsed.positionals[1]?.trim() || parsed.strings.scope?.trim();
    if (!consumer || !scopeKey) {
      io.stderr.write("cursor rm 缺少必填参数：<consumer> <scopeKey>。\n");
      return 1;
    }
    const qs = new URLSearchParams({ consumer, scopeKey }).toString();
    const res = await requestWorldApi<{
      ok?: boolean;
      deleted?: boolean;
      removed?: boolean;
      consumer?: string;
      scopeKey?: string;
    }>(config, "DELETE", `/api/world/cursors?${qs}`);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const wasRemoved = res.data.deleted ?? res.data.removed ?? true;
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      io.stdout.write(
        !wasRemoved
          ? `提示：未找到游标 [${consumer}] ${scopeKey}。\n`
          : `✅ 已删除游标 [${consumer}] ${scopeKey}\n`,
      );
    }
    return 0;
  }

  io.stderr.write(`未知的 cursor 子命令：${sub}（支持 ls、get、set、rm）。\n`);
  return 1;
}
