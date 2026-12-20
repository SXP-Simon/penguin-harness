/**
 * Authentication, security governance, approval, and recipe guide CLI subcommands
 * for `penguin world --server <url>`:
 * - auth (status / start / login / onetime / set / owners / claim-owner)
 * - controllers (ls / grant / revoke)
 * - security (get / set)
 * - approvals (ls / approve / reject)
 * - guide
 *
 * Strict DAG rule: MUST NOT import `../world.js` or sibling command files.
 */
import {
  formatSafeBaseUrl,
  parseSubcommandArgs,
  redactSecret,
  requestWorldApi,
  VALID_APPROVAL_STATUSES,
  VALID_GRANULARITIES,
  VALID_GROUP_JOIN_POLICIES,
  VALID_MEMBER_TOOL_POLICIES,
  VALID_PLATFORMS,
  type WorldAccountRecord,
  type WorldApprovalDeliveryResult,
  type WorldApprovalRecord,
  type WorldAuthAccountSummary,
  type WorldAuthChallenge,
  type WorldBindingRecord,
  type WorldCliIo,
  type WorldGuideResponse,
  type WorldMemberToolPolicy,
  type WorldOneTimeAuthSubmit,
  type WorldOverviewResponse,
  type WorldPendingOwnerClaim,
  type WorldRecentSpeakerRecord,
  type WorldRecipeCard,
  type WorldServerRequestConfig,
  type WorldTrustedControllerRecord,
} from "./http-client.js";

const MEMBER_POLICY_LABELS: Readonly<Record<WorldMemberToolPolicy, string>> = {
  chat_only: "🛡️ 纯聊天最安全（禁止普通群友访问本机文件与终端）",
  workspace_readonly: "📖 仅允许只读查资料（禁止写入与终端）",
  inherit: "⚙️ 跟随电脑端权限（高权限注意）",
};

interface StdinSecretReader {
  readSecret(promptText: string): Promise<string>;
  close(): void;
}

/**
 * Reads secret values from stdin line-by-line without EVER echoing secret characters to stdout/stderr.
 * Supports both interactive TTY (muted raw mode) and piped non-TTY stdin (for scripts & automated tests).
 */
function createStdinSecretReader(io: Pick<WorldCliIo, "stderr" | "stdin">): StdinSecretReader {
  const stream =
    io.stdin ??
    (process.stdin as NodeJS.ReadableStream & {
      isTTY?: boolean;
      setRawMode?: (mode: boolean) => void;
    });

  if (stream.isTTY && typeof stream.setRawMode === "function") {
    return {
      async readSecret(promptText: string): Promise<string> {
        io.stderr.write(promptText);
        const prevRaw = Boolean((stream as { isRaw?: boolean }).isRaw);
        stream.setRawMode!(true);
        stream.resume();
        return await new Promise<string>((resolve, reject) => {
          let buf = "";
          const finish = (val: string, err?: Error) => {
            stream.removeListener("data", onData);
            stream.removeListener("end", onEnd);
            stream.removeListener("error", onError);
            try {
              stream.setRawMode!(prevRaw);
            } catch {
              // ignore tty restore errors
            }
            stream.pause();
            io.stderr.write("\n");
            if (err) reject(err);
            else resolve(val.trim());
          };
          const onData = (chunk: Buffer | string) => {
            const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
            for (const ch of text) {
              if (ch === "\u0003") {
                finish("", new Error("用户已取消输入（Ctrl+C）。"));
                return;
              }
              if (ch === "\r" || ch === "\n") {
                finish(buf);
                return;
              }
              if (ch === "\u007f" || ch === "\b") {
                buf = buf.slice(0, -1);
                continue;
              }
              buf += ch;
            }
          };
          const onEnd = () => finish(buf);
          const onError = (err: Error) => finish("", err);
          stream.on("data", onData);
          stream.on("end", onEnd);
          stream.on("error", onError);
        });
      },
      close() {
        // Nothing persistent held for TTY reader
      },
    };
  }

  let buffer = "";
  let ended = false;
  let streamError: Error | null = null;
  const queuedLines: string[] = [];
  const waiters: Array<{ resolve: (line: string) => void; reject: (err: Error) => void }> = [];

  const flushLines = () => {
    while (true) {
      const nlIdx = buffer.indexOf("\n");
      if (nlIdx < 0) break;
      const line = buffer.slice(0, nlIdx).replace(/\r$/, "");
      buffer = buffer.slice(nlIdx + 1);
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(line.trim());
      else queuedLines.push(line.trim());
    }
    if (ended) {
      if (buffer.length > 0) {
        const tail = buffer.replace(/\r$/, "").trim();
        buffer = "";
        const waiter = waiters.shift();
        if (waiter) waiter.resolve(tail);
        else queuedLines.push(tail);
      }
      while (waiters.length > 0) {
        waiters.shift()!.resolve("");
      }
    }
  };

  const onData = (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    flushLines();
  };
  const onEnd = () => {
    ended = true;
    flushLines();
  };
  const onError = (err: Error) => {
    streamError = err;
    while (waiters.length > 0) {
      waiters.shift()!.reject(err);
    }
  };

  stream.on("data", onData);
  stream.on("end", onEnd);
  stream.on("error", onError);
  if (typeof stream.resume === "function") {
    stream.resume();
  }

  return {
    async readSecret(_promptText: string): Promise<string> {
      if (queuedLines.length > 0) {
        return queuedLines.shift()!;
      }
      if (streamError) throw streamError;
      if (ended) return "";
      return await new Promise<string>((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
    },
    close() {
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
    },
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runControllersSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> controllers ls <accountName> [--json]",
        "  penguin world --server <url> controllers grant <accountName> <senderId> [--label <name>] [--scope <scopeKey>] [--chat <label>] [--json]",
        "  penguin world --server <url> controllers revoke <accountName> <senderId> [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "ls" || sub === "list") {
    const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const accountName = parsed.positionals[0]?.trim();
    if (!accountName) {
      io.stderr.write("controllers ls 缺少必填参数 <accountName>。\n");
      return 1;
    }
    const res = await requestWorldApi<{
      accountName: string;
      platform: string;
      botId: string;
      controllers: WorldTrustedControllerRecord[];
      recentSpeakers: WorldRecentSpeakerRecord[];
    }>(config, "GET", `/api/world/accounts/${encodeURIComponent(accountName)}/controllers`);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const ctrls = res.data.controllers ?? [];
      const speakers = res.data.recentSpeakers ?? [];
      const lines = [
        `可信主人列表 — 账号 ${res.data.accountName} (${res.data.platform}/${res.data.botId})`,
        `已授权可信主人（${ctrls.length}）：`,
      ];
      if (ctrls.length === 0) {
        lines.push("  （暂无手机端可信主人，当前仅限电脑端操作）");
      } else {
        for (const c of ctrls) {
          const from = c.sourceChatLabel ? ` · 来自「${c.sourceChatLabel}」` : "";
          lines.push(`  - ${c.label || c.senderId} (ID: ${c.senderId})${from}`);
        }
      }
      lines.push("");
      lines.push(`最近发言成员（${speakers.length}）：`);
      if (speakers.length === 0) {
        lines.push("  （暂无最近发言记录）");
      } else {
        for (const s of speakers) {
          const tag = s.isTrusted ? "[可信主人]" : "[普通成员]";
          lines.push(
            `  - ${tag} ${s.senderLabel || s.senderId} (ID: ${s.senderId}) · 最近在「${s.chatLabel}」发言 ${s.messageCount} 条`,
          );
        }
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "grant" || sub === "add") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["label", "scope", "chat"],
      booleanFlags: ["json"],
    });
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const accountName = parsed.positionals[0]?.trim();
    const senderId = parsed.positionals[1]?.trim();
    if (!accountName || !senderId) {
      io.stderr.write("controllers grant 缺少必填参数：<accountName> <senderId>。\n");
      return 1;
    }
    const res = await requestWorldApi<{
      ok: boolean;
      accountName: string;
      controllers: WorldTrustedControllerRecord[];
    }>(config, "POST", `/api/world/accounts/${encodeURIComponent(accountName)}/controllers`, {
      senderId,
      ...(parsed.strings.label?.trim() ? { label: parsed.strings.label.trim() } : {}),
      ...(parsed.strings.scope?.trim() ? { sourceScopeKey: parsed.strings.scope.trim() } : {}),
      ...(parsed.strings.chat?.trim() ? { sourceChatLabel: parsed.strings.chat.trim() } : {}),
    });
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      io.stdout.write(
        `✅ 已将 ${parsed.strings.label?.trim() || senderId} (${senderId}) 设为账号「${accountName}」的可信主人（当前共 ${res.data.controllers.length} 位）。\n`,
      );
    }
    return 0;
  }

  if (sub === "revoke" || sub === "rm" || sub === "remove") {
    const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const accountName = parsed.positionals[0]?.trim();
    const senderId = parsed.positionals[1]?.trim();
    if (!accountName || !senderId) {
      io.stderr.write("controllers revoke 缺少必填参数：<accountName> <senderId>。\n");
      return 1;
    }
    const res = await requestWorldApi<{
      ok: boolean;
      removed: boolean;
      accountName: string;
      controllers: WorldTrustedControllerRecord[];
    }>(
      config,
      "DELETE",
      `/api/world/accounts/${encodeURIComponent(accountName)}/controllers/${encodeURIComponent(senderId)}`,
    );
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      io.stdout.write(
        res.data.removed
          ? `✅ 已撤销 ${senderId} 在账号「${accountName}」的可信主人权限（立即生效，剩余 ${res.data.controllers.length} 位）。\n`
          : `提示：${senderId} 不在账号「${accountName}」的可信主人列表中。\n`,
      );
    }
    return 0;
  }

  io.stderr.write(`未知的 controllers 子命令：${sub}（支持 ls、grant、revoke）。\n`);
  return 1;
}

export async function runSecuritySubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> security get <accountName> [--json]",
        "  penguin world --server <url> security set <accountName> --policy chat_only|workspace_readonly|inherit [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "get" || sub === "ls" || sub === "show") {
    const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const accountName = parsed.positionals[0]?.trim();
    if (!accountName) {
      io.stderr.write("security get 缺少必填参数 <accountName>。\n");
      return 1;
    }
    const res = await requestWorldApi<WorldOverviewResponse>(config, "GET", "/api/world/overview");
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const bot = (res.data.bots ?? []).find((b) => b.accountName === accountName);
    const acc = (res.data.accounts ?? []).find((a) => a.name === accountName);
    if (!bot && !acc) {
      io.stderr.write(`未找到机器人账号「${accountName}」。\n`);
      return 1;
    }
    const rawPolicy = bot?.memberToolPolicy ?? acc?.config?.memberToolPolicy;
    const policy: WorldMemberToolPolicy =
      rawPolicy === "workspace_readonly" || rawPolicy === "inherit" ? rawPolicy : "chat_only";
    const result = {
      accountName,
      platform: bot?.platform ?? acc?.platform,
      botId: bot?.botId ?? acc?.botId,
      memberToolPolicy: policy,
      description: MEMBER_POLICY_LABELS[policy],
    };
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      io.stdout.write(
        [
          `普通群友本机工具安全档位 — 账号 ${accountName}`,
          `  当前档位：${policy}（${MEMBER_POLICY_LABELS[policy]}）`,
          "",
        ].join("\n"),
      );
    }
    return 0;
  }

  if (sub === "set") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["policy"],
      booleanFlags: ["json"],
    });
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const accountName = parsed.positionals[0]?.trim();
    const policy = (parsed.strings.policy ?? parsed.positionals[1])?.trim();
    if (!accountName) {
      io.stderr.write("security set 缺少必填参数 <accountName>。\n");
      return 1;
    }
    if (!policy || !VALID_MEMBER_TOOL_POLICIES.has(policy)) {
      io.stderr.write("参数 --policy 必须为 chat_only、workspace_readonly 或 inherit。\n");
      return 1;
    }
    const res = await requestWorldApi<{
      ok: boolean;
      accountName: string;
      memberToolPolicy: WorldMemberToolPolicy;
    }>(config, "PATCH", `/api/world/accounts/${encodeURIComponent(accountName)}/security`, {
      memberToolPolicy: policy,
    });
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const p = res.data.memberToolPolicy;
      io.stdout.write(
        `✅ 已更新账号「${res.data.accountName}」普通群友安全档位：${p}（${MEMBER_POLICY_LABELS[p]}）。\n`,
      );
    }
    return 0;
  }

  io.stderr.write(`未知的 security 子命令：${sub}（支持 get、set）。\n`);
  return 1;
}

export async function runApprovalsSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> approvals ls [--status pending|approved|rejected] [--json]",
        "  penguin world --server <url> approvals approve <id> [--version <n>] [--note <text>] [--json]",
        "  penguin world --server <url> approvals reject <id> [--version <n>] [--note <text>] [--json]",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "ls" || sub === "list") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["status"],
      booleanFlags: ["json"],
    });
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const status = parsed.strings.status?.trim();
    if (status && !VALID_APPROVAL_STATUSES.has(status)) {
      io.stderr.write("参数 --status 必须为 pending、approved 或 rejected。\n");
      return 1;
    }
    const qs = status ? `?status=${encodeURIComponent(status)}` : "";
    const res = await requestWorldApi<{
      approvals: WorldApprovalRecord[];
      pendingCount: number;
    }>(config, "GET", `/api/world/approvals${qs}`);
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const list = res.data.approvals ?? [];
      if (list.length === 0) {
        io.stdout.write("暂无符合条件的本机审批项。\n");
      } else {
        const lines = [`本机审批列表（共 ${list.length} 条，待处理 ${res.data.pendingCount} 条）：`];
        for (const a of list) {
          const st =
            a.status === "pending" ? "待确认" : a.status === "approved" ? "已批准" : "已拒绝";
          lines.push(
            `- ${a.id} [v${a.viewVersion ?? 1} · ${st}] ${a.kindLabel || a.kind}：${a.title}`,
          );
          lines.push(`  说明：${a.summary}`);
        }
        io.stdout.write(`${lines.join("\n")}\n`);
      }
    }
    return 0;
  }

  if (sub === "approve" || sub === "reject") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["version", "note"],
      booleanFlags: ["json"],
    });
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const approvalId = parsed.positionals[0]?.trim();
    if (!approvalId) {
      io.stderr.write(`approvals ${sub} 缺少必填参数 <id>。\n`);
      return 1;
    }
    let viewVersion: number | undefined;
    if (parsed.strings.version !== undefined) {
      const n = Number(parsed.strings.version);
      if (!Number.isInteger(n) || n < 1) {
        io.stderr.write("参数 --version 必须为正整数。\n");
        return 1;
      }
      viewVersion = n;
    }
    const res = await requestWorldApi<{
      approval: WorldApprovalRecord;
      effect?: {
        applied: boolean;
        summary: string;
        newSessionId?: string;
        deliveryResults?: WorldApprovalDeliveryResult[];
      };
      duplicate?: boolean;
    }>(config, "POST", `/api/world/approvals/${encodeURIComponent(approvalId)}/resolve`, {
      decision: sub,
      ...(viewVersion !== undefined ? { viewVersion } : {}),
      ...(parsed.strings.note?.trim() ? { note: parsed.strings.note.trim() } : {}),
      interactionId: `cli_${approvalId}_${sub}_${Date.now().toString(36)}`,
    });
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const a = res.data.approval;
      const eff = res.data.effect;
      const lines = [
        `${sub === "approve" ? "✅ 已批准" : "🛑 已拒绝"}审批 ${a.id}（${a.title}，当前版本 v${a.viewVersion ?? 1}）`,
      ];
      if (eff?.summary) lines.push(`  结果：${eff.summary}`);
      if (eff?.newSessionId) lines.push(`  新会话 ID：${eff.newSessionId}`);
      if (eff?.deliveryResults && eff.deliveryResults.length > 0) {
        lines.push("  进群通知送达明细：");
        for (const item of eff.deliveryResults) {
          lines.push(
            `    ${item.delivered ? "✅ 已通知" : "⚠️ 未发进群通知"}「${item.chatLabel}」${item.reason ? ` — ${item.reason}` : ""}`,
          );
        }
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  io.stderr.write(`未知的 approvals 子命令：${sub}（支持 ls、approve、reject）。\n`);
  return 1;
}

export async function runAuthSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr" | "stdin">,
): Promise<number> {
  const [sub, ...subRest] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(
      [
        "用法：",
        "  penguin world --server <url> auth status [--json]",
        "  penguin world --server <url> auth start <platform> [--json]",
        "  penguin world --server <url> auth login <qq|wechat> --qr [--session <id>] [--no-wait] [--timeout-sec <n>] [--json]",
        "  penguin world --server <url> auth onetime <platform> [--json]",
        "  penguin world --server <url> auth set <platform> [--prompt] [--bot-id <id>] [--label <name>] [--agent <id>]",
        "                               [--app-id <id>] [--app-secret <sec>] [--token <tok>] [--bot-token <tok>]",
        "                               [--installation-id <id>] [--private-key-path <path>] [--repos <a/b,c/d>]",
        "                               [--granularity per_channel|per_account] [--group-join-policy discover_only|auto_session] [--json]",
        "  penguin world --server <url> auth owners [--json]",
        "  penguin world --server <url> auth claim-owner <platform> <botId> <senderId> [--label <name>] [--no-bind] [--json]",
        "",
        "安全说明：推荐优先使用 `auth set <platform> --prompt` 通过隐蔽标准输入录入密钥，避免密钥留在命令历史中；严禁向终端 stdout/stderr 回显任何明文 Token / AppSecret / 私钥。",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "status") {
    const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> auth status [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const res = await requestWorldApi<
      | {
          accounts?: WorldAuthAccountSummary[];
          pendingOwners?: WorldPendingOwnerClaim[];
          pendingOwnerClaims?: WorldPendingOwnerClaim[];
          securityNotice?: string;
        }
      | WorldAuthAccountSummary[]
    >(config, "GET", "/api/world/auth/status");
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const accounts = Array.isArray(res.data) ? res.data : (res.data.accounts ?? []);
    const pendingOwnerClaims = Array.isArray(res.data)
      ? []
      : (res.data.pendingOwners ?? res.data.pendingOwnerClaims ?? []);
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const lines = [`World 接入状态（共 ${accounts.length} 个账号）：`];
      if (accounts.length === 0) {
        lines.push(
          "  （尚未接入任何机器人，请运行 `penguin world --server <url> auth start <platform>` 获取引导）",
        );
      } else {
        for (const a of accounts) {
          const online = a.connected ? "✅ 在线" : a.enabled ? "⏳ 未连接" : "⏸ 已停用";
          const creds = a.hasCredentials ? "凭据已配置" : "缺少凭据";
          const gran =
            a.sessionGranularity === "per_account"
              ? "整号单会话(per_account)"
              : "分群独立(per_channel)";
          const idPart = a.identityLabel ? ` · ${a.identityLabel}` : "";
          lines.push(
            `  - [${a.platformLabel || a.platform}] ${a.botLabel} (${a.botId})${idPart} | ${online} | ${creds} | 可信主人 ${a.controllerCount} 位 | ${gran}`,
          );
        }
      }
      if (pendingOwnerClaims.length > 0) {
        lines.push("");
        lines.push(`待首消息认主：${pendingOwnerClaims.length} 条（运行 \`auth owners\` 查看并认领）`);
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "start") {
    const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> auth start <platform> [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const platform = parsed.positionals[0]?.trim().toLowerCase();
    if (!platform || !VALID_PLATFORMS.has(platform)) {
      io.stderr.write(
        "auth start 缺少有效平台参数：请指定 qq、feishu、telegram、discord、wechat 或 github。\n",
      );
      return 1;
    }
    const res = await requestWorldApi<
      WorldAuthChallenge | { challenge: WorldAuthChallenge; oneTimeUrl?: string }
    >(config, "POST", "/api/world/auth/start", { platform });
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const challenge =
      "challenge" in res.data && res.data.challenge
        ? res.data.challenge
        : (res.data as WorldAuthChallenge);
    const oneTimeUrl =
      challenge.oneTimeUrl ??
      ("oneTimeUrl" in res.data && typeof res.data.oneTimeUrl === "string"
        ? res.data.oneTimeUrl
        : undefined);
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const lines = [
        `接入引导 — ${challenge.title} (${challenge.platformLabel || challenge.platform})`,
        `说明：${challenge.summary}`,
      ];
      if (challenge.steps && challenge.steps.length > 0) {
        lines.push("步骤：");
        challenge.steps.forEach((step, idx) => {
          lines.push(`  ${idx + 1}. ${step}`);
        });
      }
      if (oneTimeUrl) {
        lines.push(`一次性安全录入链接：${oneTimeUrl}（5 分钟有效，密钥直写保险库不进聊天记录）`);
      }
      if (challenge.cliCommand) {
        lines.push(`终端命令：${challenge.cliCommand}`);
      }
      if (challenge.qrSupported && challenge.qrEndpoint) {
        lines.push(`扫码端点：${challenge.qrEndpoint}`);
      }
      if (challenge.webUrl) {
        lines.push(`本机安全页面：${challenge.webUrl}`);
      }
      if (challenge.securityNotice) {
        lines.push(`安全提醒：${challenge.securityNotice}`);
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "login") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["session", "timeout-sec"],
      booleanFlags: ["qr", "wait", "json"],
      negatableBooleans: ["wait"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> auth login <qq|wechat> --qr [--session <id>] [--no-wait] [--timeout-sec <n>] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const platform = parsed.positionals[0]?.trim().toLowerCase();
    if (platform !== "qq" && platform !== "wechat") {
      io.stderr.write(
        "auth login --qr 仅支持 qq 或 wechat 扫码登录；其他平台请使用 `auth set <platform> --prompt`。\n",
      );
      return 1;
    }
    let timeoutSec = 120;
    if (parsed.strings["timeout-sec"] !== undefined) {
      const n = Number(parsed.strings["timeout-sec"]);
      if (!Number.isFinite(n) || n <= 0) {
        io.stderr.write("参数 --timeout-sec 必须为正数。\n");
        return 1;
      }
      timeoutSec = n;
    }

    const startRes = await requestWorldApi<WorldAuthChallenge | { challenge: WorldAuthChallenge }>(
      config,
      "POST",
      "/api/world/auth/start",
      { platform },
    );
    if (!startRes.ok) {
      io.stderr.write(`${startRes.message}\n`);
      return 1;
    }
    const challenge =
      "challenge" in startRes.data && startRes.data.challenge
        ? startRes.data.challenge
        : (startRes.data as WorldAuthChallenge);

    let scanEndpoint = challenge.qrEndpoint || `/api/sessions/:sessionId/messaging/${platform}/scan`;
    if (scanEndpoint.startsWith("http://") || scanEndpoint.startsWith("https://")) {
      try {
        scanEndpoint = new URL(scanEndpoint).pathname;
      } catch {
        // keep as-is
      }
    }
    if (scanEndpoint.includes(":sessionId")) {
      let sessionId = parsed.strings.session?.trim();
      if (!sessionId) {
        const ov = await requestWorldApi<WorldOverviewResponse>(config, "GET", "/api/world/overview");
        if (ov.ok) {
          sessionId = ov.data.bindings?.[0]?.sessionId;
        }
      }
      sessionId = sessionId || "default";
      scanEndpoint = scanEndpoint.replace(":sessionId", encodeURIComponent(sessionId));
    }

    const scanRes = await requestWorldApi<{
      taskId: string;
      qrUrl?: string;
      qrAscii?: string;
      pollMs?: number;
      status?: string;
      expiresAt?: string;
    }>(config, "POST", scanEndpoint, {});
    if (!scanRes.ok) {
      const hint = challenge.webUrl ? `\n备选：请访问本机安全页面 ${challenge.webUrl} 完成扫码。` : "";
      io.stderr.write(`发起 ${platform} 扫码登录失败：${scanRes.message}${hint}\n`);
      return 1;
    }

    const { taskId, qrUrl, qrAscii, pollMs } = scanRes.data;
    const waitForCompletion = parsed.booleans.wait !== false;

    if (!waitForCompletion) {
      const outPayload = {
        ok: true,
        platform,
        status: scanRes.data.status ?? "pending",
        taskId,
        ...(qrUrl ? { qrUrl } : {}),
        ...(qrAscii ? { qrAscii } : {}),
        ...(pollMs !== undefined ? { pollMs } : {}),
        scanEndpoint,
        ...(challenge.securityNotice ? { securityNotice: challenge.securityNotice } : {}),
      };
      if (parsed.booleans.json) {
        io.stdout.write(`${JSON.stringify(outPayload, null, 2)}\n`);
      } else {
        const lines = [
          `📱 ${challenge.platformLabel || platform} 扫码登录已启动（--no-wait，未阻塞轮询）`,
          `  任务 ID：${taskId}`,
          ...(qrUrl ? [`  二维码链接：${qrUrl}`] : []),
          ...(qrAscii ? ["", qrAscii, ""] : []),
          `  轮询端点：POST ${scanEndpoint}/poll`,
          ...(challenge.securityNotice ? [`  安全提醒：${challenge.securityNotice}`] : []),
        ];
        io.stdout.write(`${lines.join("\n")}\n`);
      }
      return 0;
    }

    if (!parsed.booleans.json) {
      const lines = [
        `📱 ${challenge.platformLabel || platform} 终端扫码登录`,
        `  任务 ID：${taskId}`,
        ...(qrUrl ? [`  请用手机扫描二维码或打开链接：${qrUrl}`] : []),
        ...(qrAscii ? ["", qrAscii, ""] : []),
        "  正在等待手机端扫码确认...",
      ];
      io.stdout.write(`${lines.join("\n")}\n`);
    }

    const deadlineMs = Date.now() + timeoutSec * 1000;
    const intervalMs = Math.max(
      10,
      Math.min(typeof pollMs === "number" && Number.isFinite(pollMs) ? pollMs : 1500, 5000),
    );
    let lastStatus = scanRes.data.status ?? "pending";

    while (Date.now() <= deadlineMs) {
      const pollRes = await requestWorldApi<{
        status: string;
        appId?: string;
        botId?: string;
        accountId?: string;
        binding?: Record<string, unknown>;
      }>(config, "POST", `${scanEndpoint}/poll`, { taskId });
      if (!pollRes.ok) {
        io.stderr.write(`轮询扫码状态失败：${pollRes.message}\n`);
        return 1;
      }
      const st = pollRes.data.status;
      if (st === "completed") {
        const accountId = pollRes.data.appId ?? pollRes.data.botId ?? pollRes.data.accountId;
        if (parsed.booleans.json) {
          io.stdout.write(
            `${JSON.stringify(
              {
                ...pollRes.data,
                ok: true,
                platform,
                status: "completed",
                taskId,
                ...(qrUrl ? { qrUrl } : {}),
                ...(accountId ? { accountId } : {}),
              },
              null,
              2,
            )}\n`,
          );
        } else {
          const lines = [
            `✅ ${challenge.platformLabel || platform} 扫码登录成功！${accountId ? `（账号：${accountId}）` : ""}`,
            "  下一步：用手机给机器人发一条私聊消息，然后在本机运行 `auth owners` 与 `auth claim-owner` 完成首消息认主。",
          ];
          io.stdout.write(`${lines.join("\n")}\n`);
        }
        return 0;
      }
      if (st === "expired" || st === "failed" || st === "cancelled") {
        if (parsed.booleans.json) {
          io.stdout.write(
            `${JSON.stringify({ ok: false, platform, status: st, taskId }, null, 2)}\n`,
          );
        }
        io.stderr.write(`扫码登录未完成（状态：${st}），请重新运行 auth login ${platform} --qr。\n`);
        return 1;
      }
      if (st !== lastStatus && !parsed.booleans.json) {
        io.stdout.write(`  当前扫码状态：${st}\n`);
        lastStatus = st;
      }
      if (Date.now() + intervalMs > deadlineMs) break;
      await sleepMs(intervalMs);
    }

    io.stderr.write(`扫码登录等待超时（>${timeoutSec}s），请重新运行 auth login ${platform} --qr。\n`);
    return 1;
  }

  if (sub === "onetime") {
    const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> auth onetime <platform> [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const platform = parsed.positionals[0]?.trim().toLowerCase();
    if (!platform || !VALID_PLATFORMS.has(platform)) {
      io.stderr.write(
        "auth onetime 缺少有效平台参数：请指定 qq、feishu、telegram、discord、wechat 或 github。\n",
      );
      return 1;
    }
    const res = await requestWorldApi<WorldOneTimeAuthSubmit | { submit: WorldOneTimeAuthSubmit }>(
      config,
      "POST",
      "/api/world/auth/onetime",
      { platform },
    );
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const submit =
      "submit" in res.data && res.data.submit ? res.data.submit : (res.data as WorldOneTimeAuthSubmit);
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const lines = [
        `🔐 已生成 5 分钟单次有效本机安全提交链接（${submit.platformLabel || submit.platform}）`,
        `  链接：${submit.url}`,
        `  过期时间：${submit.expiresAt}`,
        `  安全提醒：${submit.securityNotice || "该链接仅限本机浏览器单次提交凭据，5 分钟后自动作废；严禁在聊天框发送明文密钥。"}`,
      ];
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "set") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: [
        "bot-id",
        "label",
        "agent",
        "app-id",
        "app-secret",
        "token",
        "bot-token",
        "installation-id",
        "private-key-path",
        "repos",
        "granularity",
        "group-join-policy",
      ],
      booleanFlags: ["prompt", "json"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> auth set <platform> [--prompt] [--bot-id <id>] [--label <name>] [--agent <id>] [--app-id <id>] [--app-secret <sec>] [--token <tok>] [--bot-token <tok>] [--installation-id <id>] [--private-key-path <path>] [--repos <a/b,c/d>] [--granularity per_channel|per_account] [--group-join-policy discover_only|auto_session] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const platform = parsed.positionals[0]?.trim().toLowerCase();
    if (!platform || !VALID_PLATFORMS.has(platform)) {
      io.stderr.write(
        "auth set 缺少有效平台参数：请指定 qq、feishu、telegram、discord、wechat 或 github。\n",
      );
      return 1;
    }
    const granularity = parsed.strings.granularity?.trim();
    if (granularity !== undefined && !VALID_GRANULARITIES.has(granularity)) {
      io.stderr.write("参数 --granularity 必须为 per_channel 或 per_account。\n");
      return 1;
    }
    const groupJoinPolicy = parsed.strings["group-join-policy"]?.trim();
    if (groupJoinPolicy !== undefined && !VALID_GROUP_JOIN_POLICIES.has(groupJoinPolicy)) {
      io.stderr.write("参数 --group-join-policy 必须为 discover_only 或 auto_session。\n");
      return 1;
    }

    const appId = parsed.strings["app-id"]?.trim();
    let appSecret = parsed.strings["app-secret"]?.trim();
    let botTok = parsed.strings["bot-token"]?.trim();
    let rawTok = parsed.strings.token?.trim();
    const installationId = parsed.strings["installation-id"]?.trim();
    let privateKeyPath = parsed.strings["private-key-path"]?.trim();
    let privateKeyPem: string | undefined;
    const repos = parsed.strings.repos
      ? parsed.strings.repos
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      : undefined;

    if (parsed.booleans.prompt) {
      const reader = createStdinSecretReader(io);
      try {
        if (platform === "telegram" || platform === "discord") {
          if (!botTok && !rawTok) {
            const val = await reader.readSecret(`请输入 ${platform} Bot Token（隐蔽输入，不回显）：`);
            if (!val) {
              io.stderr.write("未从标准输入读取到有效 Bot Token，已取消保存。\n");
              return 1;
            }
            botTok = val;
          }
        } else if (platform === "qq" || platform === "feishu") {
          if (!appSecret) {
            const val = await reader.readSecret(`请输入 ${platform} App Secret（隐蔽输入，不回显）：`);
            if (!val) {
              io.stderr.write("未从标准输入读取到有效 App Secret，已取消保存。\n");
              return 1;
            }
            appSecret = val;
          }
        } else if (platform === "wechat") {
          if (!rawTok && !botTok) {
            const val = await reader.readSecret("请输入微信 Token（隐蔽输入，不回显）：");
            if (!val) {
              io.stderr.write("未从标准输入读取到有效微信 Token，已取消保存。\n");
              return 1;
            }
            rawTok = val;
          }
        } else if (platform === "github") {
          if (!privateKeyPath) {
            const val = await reader.readSecret(
              "请输入 GitHub App .pem 私钥路径或内容（隐蔽输入，不回显）：",
            );
            if (!val) {
              io.stderr.write("未从标准输入读取到有效私钥信息，已取消保存。\n");
              return 1;
            }
            if (val.startsWith("-----BEGIN")) privateKeyPem = val;
            else privateKeyPath = val;
          }
        }
      } catch (err) {
        io.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      } finally {
        reader.close();
      }
    }

    const rawSecretsToRedact = [appSecret, botTok, rawTok, privateKeyPem].filter(
      (v): v is string => typeof v === "string" && v.length > 0,
    );

    const credentials: Record<string, unknown> = {
      ...(appId ? { appId } : {}),
      ...(appSecret ? { appSecret } : {}),
      ...(rawTok ? { token: rawTok } : {}),
      ...(botTok ? { botToken: botTok } : {}),
      ...(installationId ? { installationId } : {}),
      ...(privateKeyPath ? { privateKeyPath } : {}),
      ...(privateKeyPem ? { privateKeyPem } : {}),
      ...(repos && repos.length > 0 ? { repos } : {}),
    };

    const payload: Record<string, unknown> = {
      platform,
      agentId: parsed.strings.agent?.trim() || "default",
      ...(parsed.strings["bot-id"]?.trim() ? { botId: parsed.strings["bot-id"].trim() } : {}),
      ...(parsed.strings.label?.trim() ? { botLabel: parsed.strings.label.trim() } : {}),
      ...(granularity ? { sessionGranularity: granularity } : {}),
      ...(groupJoinPolicy ? { groupJoinPolicy } : {}),
      ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
      runDiagnostic: true,
    };

    const res = await requestWorldApi<{
      account: WorldAccountRecord & { sessionGranularity?: string; groupJoinPolicy?: string };
      hasCredentials?: boolean;
      diagnostic?: {
        ok?: boolean;
        statusLabel?: string;
        summary?: string;
        fixHint?: string;
      };
    }>(config, "POST", "/api/world/accounts", payload, rawSecretsToRedact);
    if (!res.ok) {
      io.stderr.write(
        `${redactSecret(res.message, config.token, config.cookie, rawSecretsToRedact)}\n`,
      );
      return 1;
    }

    if (parsed.booleans.json) {
      const safeJson = redactSecret(
        JSON.stringify(res.data, null, 2),
        config.token,
        config.cookie,
        rawSecretsToRedact,
      );
      io.stdout.write(`${safeJson}\n`);
    } else {
      const acc = res.data.account;
      const lines = [
        `✅ 已保存 ${acc.platform} 机器人账号：${acc.botLabel} (${acc.botId})`,
        `  账号标识：${acc.name} | 凭据状态：${res.data.hasCredentials ? "已安全写入（不回显明文）" : "未提供凭据"}`,
      ];
      if (acc.sessionGranularity) {
        lines.push(`  会话粒度：${acc.sessionGranularity}`);
      }
      if (acc.groupJoinPolicy || groupJoinPolicy) {
        lines.push(`  进群默认策略：${acc.groupJoinPolicy ?? groupJoinPolicy}`);
      }
      if (res.data.diagnostic) {
        lines.push(
          `  探活诊断：${res.data.diagnostic.statusLabel ?? (res.data.diagnostic.ok ? "正常" : "异常")} — ${res.data.diagnostic.summary ?? ""}`,
        );
        if (res.data.diagnostic.fixHint) {
          lines.push(`  修复建议：${res.data.diagnostic.fixHint}`);
        }
      }
      const safeOut = redactSecret(
        `${lines.join("\n")}\n`,
        config.token,
        config.cookie,
        rawSecretsToRedact,
      );
      io.stdout.write(safeOut);
    }
    return 0;
  }

  if (sub === "owners" || sub === "pending-owners") {
    const parsed = parseSubcommandArgs(subRest, { booleanFlags: ["json"] });
    if (parsed.booleans.help) {
      io.stdout.write("用法：penguin world --server <url> auth owners [--json]\n");
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const res = await requestWorldApi<
      | { pendingOwners?: WorldPendingOwnerClaim[]; claims?: WorldPendingOwnerClaim[] }
      | WorldPendingOwnerClaim[]
    >(config, "GET", "/api/world/auth/pending-owners");
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    const list = Array.isArray(res.data)
      ? res.data
      : (res.data.pendingOwners ?? res.data.claims ?? []);
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify({ pendingOwners: list, count: list.length }, null, 2)}\n`);
    } else if (list.length === 0) {
      io.stdout.write("当前没有等待首消息认主的发送者。\n");
    } else {
      const lines = [`待首消息认主列表（${list.length}）：`];
      for (const item of list) {
        const who = item.senderLabel ? `${item.senderLabel} (${item.senderId})` : item.senderId;
        const preview = item.firstMessagePreview
          ? ` · 首条消息：「${item.firstMessagePreview}」`
          : "";
        lines.push(
          `  - [${item.platformLabel || item.platform}/${item.botId}] ${who} · 来自「${item.chatLabel}」(${item.messageCount}条)${preview}`,
        );
        lines.push(
          `    认领命令：penguin world --server ${formatSafeBaseUrl(config.baseUrl)} auth claim-owner ${item.platform} ${item.botId} ${item.senderId}`,
        );
      }
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (sub === "claim-owner") {
    const parsed = parseSubcommandArgs(subRest, {
      stringFlags: ["label"],
      booleanFlags: ["bind", "json"],
      negatableBooleans: ["bind"],
    });
    if (parsed.booleans.help) {
      io.stdout.write(
        "用法：penguin world --server <url> auth claim-owner <platform> <botId> <senderId> [--label <name>] [--no-bind] [--json]\n",
      );
      return 0;
    }
    if (parsed.error) {
      io.stderr.write(`${parsed.error}\n`);
      return 1;
    }
    const platform = parsed.positionals[0]?.trim().toLowerCase();
    const botId = parsed.positionals[1]?.trim();
    const senderId = parsed.positionals[2]?.trim();
    if (!platform || !VALID_PLATFORMS.has(platform) || !botId || !senderId) {
      io.stderr.write("auth claim-owner 缺少必填参数：<platform> <botId> <senderId>。\n");
      return 1;
    }
    const bindPrivateChat = parsed.booleans.bind !== false;
    const res = await requestWorldApi<{
      ok?: boolean;
      accountName?: string;
      summary?: string;
      binding?: WorldBindingRecord | null;
      reason?: string;
    }>(config, "POST", "/api/world/auth/claim-owner", {
      platform,
      botId,
      senderId,
      ...(parsed.strings.label?.trim() ? { label: parsed.strings.label.trim() } : {}),
      bindPrivateChat,
    });
    if (!res.ok) {
      io.stderr.write(`${res.message}\n`);
      return 1;
    }
    if (parsed.booleans.json) {
      io.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
    } else {
      const labelText = parsed.strings.label?.trim() || senderId;
      const lines = [
        `✅ 已完成首消息认主：${labelText} (${senderId}) -> ${platform}/${botId}`,
        ...(res.data.summary ? [`  说明：${res.data.summary}`] : []),
        ...(res.data.binding
          ? [`  私聊已绑定：${res.data.binding.scopeKey} -> 会话 ${res.data.binding.sessionId}`]
          : []),
      ];
      io.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  io.stderr.write(
    `未知的 auth 子命令：${sub}（支持 status、start、login、onetime、set、owners、claim-owner）。\n`,
  );
  return 1;
}

function buildLocalFallbackGuide(topic?: string): WorldGuideResponse {
  const all: WorldRecipeCard[] = [
    {
      id: "onboarding",
      topic: "onboarding",
      title: "Day 0 零 WebUI 接入与首消息认主",
      summary:
        "通过 auth status / start / set / owners / claim-owner 完成四类平台接入与首消息认主，严禁明文密钥进聊天。",
      whenToUse: "首次接入外部 IM 或 GitHub App 时使用。",
      atomicSteps: [
        "1. 运行 `auth status` 与 `auth start <platform>` 查看接入步骤。",
        "2. 通过本机终端 `auth set <platform> ...` 安全保存凭据并探活（零回显密钥）。",
        "3. 发首条私聊消息后在本机运行 `auth owners` 与 `auth claim-owner` 认主。",
      ],
      cliExamples: [
        "penguin world --server <url> auth status",
        "penguin world --server <url> auth start telegram",
        "penguin world --server <url> auth owners",
      ],
    },
    {
      id: "multi_group",
      topic: "multi_group",
      title: "4 类高频多群协同配方",
      summary: "平行隔离 per_channel、监听采集+单向播报、审批式跨群共享、私聊指挥台遥控多群。",
      whenToUse: "管理多个项目群/客户群或跨群汇总播报时使用。",
      atomicSteps: [
        "1. 平行隔离：每群独立 `binding set`。",
        "2. 采集播报：源群 `on=off --retain-history` + `history --since-seq` + `cursor set` → 目标群 `call send`。",
        "3. 跨群共享：走 `cross_group_share` 本机审批；私聊指挥台：授予 `controllers grant`。",
      ],
      cliExamples: [
        "penguin world --server <url> history <scopeKey> --since-seq 0",
        "penguin world --server <url> call send <targetScope> --text '汇总...'",
      ],
    },
    {
      id: "group_timing",
      topic: "group_timing",
      title: "群聊自定义有状态回复时机（双端脚本 Hook：入站 30% 概率/合批 + 出站脱敏/草稿拦截）",
      summary:
        "基于四象限 ③ InboundFilter(drop/defer/dispatch) 与 ④ OutboundFilter(drop/send, fail-closed) + ①/② 主动收发自由拼装。",
      whenToUse:
        "实现 30% 概率群触发、出站自动脱敏/草稿拦截、连发合批、VIP 发图或 3 分钟无人答介入时使用。",
      atomicSteps: [
        "1. 30% 概率触发：`filter set prob30 --direction inbound --kind command`（`ctx.mentioned || Math.random() < 0.3 ? dispatch : drop`）。",
        "2. 出站脱敏/拦草稿：`filter set redact --direction outbound --kind command --on-error drop`（默认 fail-closed）。",
        "3. 连发合批：`filter set batch --direction inbound --kind debounce --window-ms 3000`。",
      ],
      cliExamples: [
        "penguin world --server <url> binding set --name b1 --scope <scopeKey> --session <sid> --inbound-script 'node prob30.mjs' --outbound-script 'node redact.mjs'",
        "penguin world --server <url> filter ls --direction outbound",
      ],
    },
    {
      id: "router_worker",
      topic: "router_worker",
      title: "Router-Worker 并发研发与直通闭环（DSH Super-Agent / Magpie 范式）",
      summary:
        "per_account 轻量 Router 分诊 + 独立 Worker Session + handover 精确直通 PR + 审批合并 + release 回落。",
      whenToUse: "多任务并发维护 GitHub PR/Issue 或 IM 指挥仓库研发时使用。",
      atomicSteps: [
        "1. 账号设为 `per_account` 绑定轻量 Router Session。",
        "2. 派发隔离 Worker Session 后执行 `handover <prScope> --session <workerSessionId>` 精确直通。",
        "3. 合并 PR 走 `github_pr_merge` 审批，完成后执行 `handover <prScope> --release` 回落 Router。",
      ],
      cliExamples: [
        "penguin world --server <url> handover github/12345/repo/owner/repo/pr/43 --session sess_w43",
        "penguin world --server <url> handover github/12345/repo/owner/repo/pr/43 --release",
      ],
    },
    {
      id: "cli_atoms",
      topic: "cli_atoms",
      title: "四象限原子 CLI 自由拼装指南",
      summary:
        "① ls/history/cursor + ② call send/reply/<action>（无绑定解耦）× ③/④ binding & filter 双端脚本 Hook。",
      whenToUse: "编写自动化脚本或组合长尾定制工作流时使用。",
      atomicSteps: [
        "1. 所有原子子命令支持 `--json` 稳定输出。",
        "2. 配合 `explain` 无副作用预演规则与能力矩阵。",
      ],
      cliExamples: [
        "penguin world --server <url> status --json",
        "penguin world --server <url> binding ls --json",
      ],
    },
  ];
  const norm = topic?.trim().toLowerCase() ?? "";
  const filtered = norm
    ? all.filter(
        (r) =>
          r.topic === norm ||
          r.title.toLowerCase().includes(norm) ||
          r.summary.toLowerCase().includes(norm),
      )
    : all;
  return {
    ...(topic ? { topic } : {}),
    overview:
      "Penguin × World 四象限协作配方总览（本地兜底摘要；完整建模见 docs/world-product-modeling.md）。",
    modelingDocPath: "docs/world-product-modeling.md",
    recipes: filtered.length > 0 ? filtered : all,
  };
}

function formatGuideResponse(guide: WorldGuideResponse): string {
  const lines: string[] = [
    `Penguin × World 协作配方指南${guide.topic ? `（主题：${guide.topic}）` : ""}`,
    `总览：${guide.overview}`,
    `建模文档：${guide.modelingDocPath}`,
    "",
  ];
  for (const r of guide.recipes) {
    lines.push(`=== [${r.topic}] ${r.title} ===`);
    lines.push(`摘要：${r.summary}`);
    lines.push(`适用场景：${r.whenToUse}`);
    if (r.atomicSteps.length > 0) {
      lines.push("原子拼装步骤：");
      for (const step of r.atomicSteps) {
        lines.push(`  - ${step}`);
      }
    }
    if (r.cliExamples.length > 0) {
      lines.push("CLI 示例：");
      for (const ex of r.cliExamples) {
        lines.push(`  $ ${ex}`);
      }
    }
    if (r.safetyNotes && r.safetyNotes.length > 0) {
      lines.push("安全边界：");
      for (const note of r.safetyNotes) {
        lines.push(`  ! ${note}`);
      }
    }
    lines.push("");
  }
  return `${lines.join("\n")}`;
}

export async function runGuideSubcommand(
  rest: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr">,
): Promise<number> {
  const parsed = parseSubcommandArgs(rest, { booleanFlags: ["json"] });
  if (parsed.booleans.help) {
    io.stdout.write(
      "用法：penguin world --server <url> guide [onboarding|multi_group|group_timing|router_worker|cli_atoms|<关键词>] [--json]\n",
    );
    return 0;
  }
  if (parsed.error) {
    io.stderr.write(`${parsed.error}\n`);
    return 1;
  }
  const topic = parsed.positionals[0]?.trim();
  const qs = topic ? `?topic=${encodeURIComponent(topic)}` : "";
  const res = await requestWorldApi<WorldGuideResponse>(config, "GET", `/api/world/guide${qs}`);
  const guide: WorldGuideResponse = res.ok ? res.data : buildLocalFallbackGuide(topic);
  if (parsed.booleans.json) {
    io.stdout.write(`${JSON.stringify(guide, null, 2)}\n`);
  } else {
    io.stdout.write(formatGuideResponse(guide));
  }
  return 0;
}
