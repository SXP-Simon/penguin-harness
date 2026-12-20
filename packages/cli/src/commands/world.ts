/**
 * `penguin world [args...]` — dual-mode World CLI.
 *
 * 1. **Standalone proxy mode** (default when neither `--server` nor `PENGUIN_SERVER_URL` is set):
 *    100% transparent thin proxy to the standalone `world-im/src/cli.mjs` entrypoint, forwarding
 *    all arguments verbatim (`--help`, `demo --json`, `ls`, `binding`, `hook`, etc.) without
 *    bundling or coupling `world-im`.
 *
 * 2. **Live Penguin Server sync mode** (when `--server <url>` or `PENGUIN_SERVER_URL` is set):
 *    Talks directly to the running Penguin Server's `/api/world/...` HTTP API so CLI queries and
 *    binding/filter changes synchronize immediately with the live Web UI and runtime.
 *
 * Modularized architecture (zero circular dependencies):
 * - `./world/http-client.ts`: shared types, option parsers, HTTP client, scope helpers, formatters
 * - `./world/filter-binding-cmds.ts`: `ls`, `history`, `cursor`, `binding`/`hook`, `filter`
 * - `./world/ops-cmds.ts`: `status`, `sessions`, `stop`, `relay`, `ask`, `handover`, `workers`, `call`, `explain`
 * - `./world/auth-security-cmds.ts`: `auth`, `controllers`, `security`, `approvals`, `guide`
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { Bind, Component } from "@prismshadow/penguin-core/kernel";
import type {
  CliCommandCode,
  CliCommandContext,
  CliCommandProgram,
} from "@prismshadow/penguin-core/cli";
import type { CliMessages } from "../messages/index.js";
import {
  extractGlobalServerFlags,
  normalizeServerBaseUrl,
  type ResolveWorldCliOptions,
  type WorldCliIo,
  type WorldServerRequestConfig,
} from "./world/http-client.js";
import {
  runBindingSubcommand,
  runCursorSubcommand,
  runFilterSubcommand,
  runHistorySubcommand,
  runLsSubcommand,
} from "./world/filter-binding-cmds.js";
import {
  runAskSubcommand,
  runCallSubcommand,
  runExplainSubcommand,
  runHandoverSubcommand,
  runRelaySubcommand,
  runSessionsSubcommand,
  runStatusSubcommand,
  runStopSubcommand,
  runWorkersSubcommand,
} from "./world/ops-cmds.js";
import {
  runApprovalsSubcommand,
  runAuthSubcommand,
  runControllersSubcommand,
  runGuideSubcommand,
  runSecuritySubcommand,
} from "./world/auth-security-cmds.js";

export {
  deriveScopeParts,
  type DerivedScopeParts,
  type ResolveWorldCliOptions,
  type WorldCliIo,
} from "./world/http-client.js";

/** The node the host located for a key, typed with this package's commander. */
const node = (command: CliCommandProgram): Command => command as Command;

/** Collects a directory and up to `depth` parent directories. */
function ancestorDirs(startDir: string, depth: number): string[] {
  const dirs: string[] = [];
  let cur = path.resolve(startDir);
  for (let i = 0; i <= depth; i += 1) {
    dirs.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

/**
 * Resolves the standalone `world-im/src/cli.mjs` entrypoint without bundling or coupling `world-im`.
 *
 * Search order:
 * 1. `WORLD_CLI_PATH` environment variable (if set and existing)
 * 2. Ancestor directories of `cwd` and this module (`world-im/src/cli.mjs`, `node_modules/world-im/src/cli.mjs`, `node_modules/world/src/cli.mjs`)
 * 3. Node module resolution for `world-im/src/cli.mjs`
 */
export function resolveWorldCliPath(options: ResolveWorldCliOptions = {}): string | null {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const moduleDir = options.moduleDir ?? path.dirname(fileURLToPath(import.meta.url));

  const seen = new Set<string>();
  const tryCandidate = (candidate: string): string | null => {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) return null;
    seen.add(resolved);
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) return resolved;
    } catch {
      // Ignore unreadable candidates and continue searching.
    }
    return null;
  };

  const envPath = env.WORLD_CLI_PATH?.trim();
  if (envPath) {
    const hit = tryCandidate(path.isAbsolute(envPath) ? envPath : path.resolve(cwd, envPath));
    if (hit) return hit;
  }

  const roots = [...ancestorDirs(cwd, 6), ...ancestorDirs(moduleDir, 6)];
  for (const dir of roots) {
    const sibling = tryCandidate(path.join(dir, "world-im", "src", "cli.mjs"));
    if (sibling) return sibling;
  }
  for (const dir of roots) {
    const pkgHit =
      tryCandidate(path.join(dir, "node_modules", "world-im", "src", "cli.mjs")) ??
      tryCandidate(path.join(dir, "node_modules", "world", "src", "cli.mjs"));
    if (pkgHit) return pkgHit;
  }

  try {
    const req = createRequire(import.meta.url);
    const resolved = req.resolve("world-im/src/cli.mjs");
    const hit = tryCandidate(resolved);
    if (hit) return hit;
  } catch {
    // Standalone world-im package is optional in node_modules.
  }

  return null;
}

function formatServerHelp(): string {
  return [
    "Penguin World 实时服务端同步模式（--server <url> 或 PENGUIN_SERVER_URL）",
    "",
    "用法：",
    "  penguin world --server <url> [--token <token>] [--cookie <cookie>] <子命令> [参数...]",
    "",
    "一、主动通道（Active Pull / Active Push，无绑定解耦，不走被动过滤脚本）：",
    "  ls [scopeKey] [--json]                           列出机器人与空间，或查看单个空间能力矩阵",
    "  history <scopeKey> [--limit N] [--since <ms>]    查看空间历史消息（支持 --since-seq / --before-seq 增量拉取与 latestSeq）",
    "          [--since-seq <n>] [--before-seq <n>] [--json]",
    "  cursor ls [--consumer <c>] [--scope <scopeKey>] [--json]  列出持久化消费进度游标",
    "  cursor get <consumer> <scopeKey> [--json]        查询单个消费进度游标",
    "  cursor set <consumer> <scopeKey> --seq <n> [--meta '<json>'] [--json]  更新消费进度游标",
    "  cursor rm <consumer> <scopeKey> [--json]         删除消费进度游标",
    "  call send <scopeKey> [--text <msg>]              向已授权或在线账号空间主动发送消息/图片/文件（走 sendChecked 复核）",
    "       [--image <path>] [--file <path>] [--markdown | --no-markdown] [--session <id>] [--json]",
    "  call reply <scopeKey> --to <eventId> --text <msg> [--markdown | --no-markdown] [--session <id>] [--json]  显式原路引用回复指定消息（back=off 也可用）",
    "  call <action> <scopeKey>                         调用平台动作（如 qq.group.state、github.pr.files、github.pr.checks、github.issue.create、discord.commands.sync）",
    "       [--args '<json>'] [--event <id>] [--json]",
    "",
    "二、被动绑定与双端过滤脚本（Binding + Inbound/Outbound Hook）：",
    "  binding ls [--json]                              列出空间挂载规则（含 [直通 Pass-Through] 与脚本 Hook，兼容别名：hook ls）",
    "  binding set --scope <scopeKey> --session <id>    新增或更新空间挂载规则（兼容别名：hook set）",
    "              [--name <name>] [--platform <p>] [--bot <id>] [--chat-kind group|private]",
    "              [--chat-label <label>] [--topic <t>] [--on off|mention|all]",
    "              [--back off|reply|send] [--emit final|each] [--observe] [--split]",
    "              [--markdown] [--retain-history] [--allow-proactive-tool] [--sync-desktop-output]",
    "              [--inbound-filter <name>] [--outbound-filter <name>]",
    "              [--inbound-script <cmd>] [--outbound-script <cmd>] [--json]",
    "  binding rm <name> [--purge-history] [--json]     删除空间挂载规则（兼容别名：hook rm）",
    "  filter ls [--direction inbound|outbound] [--binding <name>] [--scope <scopeKey>] [--json]  列出双端过滤脚本规则",
    "  filter set <name> --scope <scopeKey|*> --kind debounce|command  配置持久化入站/出站过滤脚本（兼容 --type）",
    "         [--direction inbound|outbound] [--binding <name>] [--on-error drop|dispatch|send]",
    "         [--window-ms <n>] [--max-wait-ms <n>] [--command <cmd>] [--args '<json>'] [--timeout-ms <n>] [--disabled] [--json]",
    "  filter rm <name> [--json]                        删除指定过滤脚本规则",
    "  explain [--preset <p>] [--scope <scopeKey>]      无副作用预演消息路由与可用动作",
    "          [--text <text>] [--mention] [--json]",
    "",
    "三、运行时、会话编排与控制面：",
    "  status [--json]                                  查看 World 实时运行时状态",
    "  sessions [--account <name>] [--json]             查看所有活跃绑定会话、运行状态、Worker 分支与并发负载",
    "  stop <scopeKey> [--session <id>] [--reason <text>] [--json]  中止指定空间当前运行中的轮次并保留会话上下文",
    "  relay <fromScopeKey> <toScopeKey> [--force] [--json]         会话接力迁移（如私聊调通后无缝搬进团队群）",
    "  ask <scopeKey> --question <text> --options <a,b,c>           发送 2–4 选 1 互动选择卡（原生按钮或编号文本回退）",
    "      [--session <id>] [--timeout-sec <n>] [--json]",
    "  handover <scopeKey> [--session <id>] [--title <t>] [--prompt <task>] [--repo <path>] [--branch <name>]  精确 Scope 直通接管 / 派发隔离 Worker 或 --release 摘绑回落 Router",
    "           [--notify <scopeKey>] [--force-new] [--cleanup-worktree] [--release] [--json]",
    "  workers ls [--scope <scopeKey>] [--status running|completed|failed|awaiting_human] [--json]  列出已派发 Worker 运行状态",
    "  workers status <sessionId> [--json]              查看单个 Worker 详情（worktree / 分支 / 摘要 / PR 链接）",
    "",
    "四、接入认证、安全治理与配方指南：",
    "  auth status [--json]                             查看所有外部平台机器人接入与在线状态",
    "  auth start <platform> [--json]                   获取指定平台标准接入引导流（扫码/安全录入/CLI，密钥不入聊天）",
    "  auth login <qq|wechat> --qr [--session <id>] [--no-wait] [--timeout-sec <n>] [--json]  终端扫码登录并轮询完成",
    "  auth onetime <platform> [--json]                 生成 5 分钟单次有效本机安全提交短链（纯 IM 降级用）",
    "  auth set <platform> [--prompt] [--bot-id <id>] [--label <name>] [--app-id <id>] [--app-secret <sec>]  保存账号凭据并探活（--prompt 隐蔽 stdin 读取，零回显明文密钥）",
    "       [--token <tok>] [--bot-token <tok>] [--installation-id <id>] [--private-key-path <path>] [--repos <a/b,c/d>]",
    "       [--granularity per_channel|per_account] [--group-join-policy discover_only|auto_session] [--json]",
    "  auth owners [--json]                             查看等待首消息认主的发送者列表",
    "  auth claim-owner <platform> <botId> <senderId> [--label <name>] [--no-bind] [--json]  首消息认主并可选自动绑定私聊",
    "  controllers ls <accountName> [--json]            查看机器人可信主人与最近发言成员",
    "  controllers grant <accountName> <senderId>       授予可信主人权限（立即生效并持久化）",
    "              [--label <name>] [--scope <scopeKey>] [--chat <label>] [--json]",
    "  controllers revoke <accountName> <senderId>      撤销可信主人权限（立即失效）",
    "  security get <accountName> [--json]              查看普通群友本机工具安全档位",
    "  security set <accountName> --policy <policy>     切换安全档位（chat_only|workspace_readonly|inherit）",
    "  approvals ls [--status pending|approved|rejected] [--json]  查看本机审批列表",
    "  approvals approve <id> [--version <n>] [--note <text>] [--json]  批准敏感操作并查看通知送达明细",
    "  approvals reject <id> [--version <n>] [--note <text>] [--json]   拒绝敏感操作",
    "  guide [topic] [--json]                           查阅内置协作配方（onboarding/multi_group/group_timing/router_worker/cli_atoms）",
    "",
    "鉴权：",
    "  --token <token> / PENGUIN_AUTH_TOKEN（Bearer Token 或含 '=' 的 Cookie）",
    "  --cookie <cookie> / PENGUIN_COOKIE（直接作为 Cookie 请求头发送）",
    "",
  ].join("\n");
}

async function runWorldServerCommand(
  args: readonly string[],
  config: WorldServerRequestConfig,
  io: Pick<WorldCliIo, "stdout" | "stderr" | "stdin" | "cwd">,
): Promise<number> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    io.stdout.write(formatServerHelp());
    return 0;
  }

  const [cmd, ...rest] = args;

  switch (cmd) {
    case "status":
      return await runStatusSubcommand(rest, config, io);
    case "ls":
      return await runLsSubcommand(rest, config, io);
    case "history":
      return await runHistorySubcommand(rest, config, io);
    case "binding":
    case "hook":
      return await runBindingSubcommand(cmd, rest, config, io, (subRest) =>
        runExplainSubcommand(subRest, config, io),
      );
    case "cursor":
    case "cursors":
      return await runCursorSubcommand(rest, config, io);
    case "auth":
      return await runAuthSubcommand(rest, config, io);
    case "filter":
    case "filters":
      return await runFilterSubcommand(rest, config, io);
    case "guide":
      return await runGuideSubcommand(rest, config, io);
    case "handover":
      return await runHandoverSubcommand(rest, config, io);
    case "workers":
    case "worker":
      return await runWorkersSubcommand(rest, config, io);
    case "stop":
      return await runStopSubcommand(rest, config, io);
    case "relay":
      return await runRelaySubcommand(rest, config, io);
    case "ask":
      return await runAskSubcommand(rest, config, io);
    case "sessions":
    case "session":
      return await runSessionsSubcommand(rest, config, io);
    case "explain":
      return await runExplainSubcommand(rest, config, io);
    case "call":
      return await runCallSubcommand(rest, config, io);
    case "controllers":
    case "controller":
      return await runControllersSubcommand(rest, config, io);
    case "security":
      return await runSecuritySubcommand(rest, config, io);
    case "approvals":
    case "approval":
      return await runApprovalsSubcommand(rest, config, io);
    default:
      io.stderr.write(
        `服务端同步模式下不支持子命令「${cmd}」（支持：status、ls、history、cursor、auth、filter、guide、handover、workers、stop、relay、ask、sessions、binding、hook、explain、call、controllers、security、approvals）。\n`,
      );
      return 1;
  }
}

/**
 * Runs `penguin world`:
 * - When `--server <url>` or `PENGUIN_SERVER_URL` is set, calls the live Penguin Server HTTP API.
 * - Otherwise, transparently spawns standalone `world-im/src/cli.mjs` via `process.execPath`.
 */
export async function runWorldCli(
  args: readonly string[],
  io: WorldCliIo = {
    stdout: { write: (text) => void process.stdout.write(text) },
    stderr: { write: (text) => void process.stderr.write(text) },
  },
): Promise<number> {
  const env = io.env ?? process.env;
  const extracted = extractGlobalServerFlags(args, env);

  if (extracted.error) {
    io.stderr.write(`${extracted.error}\n`);
    return 1;
  }

  if (extracted.serverUrl) {
    const normalized = normalizeServerBaseUrl(extracted.serverUrl);
    if ("error" in normalized) {
      io.stderr.write(`${normalized.error}\n`);
      return 1;
    }
    return await runWorldServerCommand(
      extracted.rest,
      {
        baseUrl: normalized.baseUrl,
        ...(extracted.token ? { token: extracted.token } : {}),
        ...(extracted.cookie ? { cookie: extracted.cookie } : {}),
        fetchImpl: io.fetchImpl ?? fetch,
      },
      io,
    );
  }

  // Standalone transparent proxy mode — 100% unchanged forwarding to `world-im/src/cli.mjs`.
  const cliPath =
    io.cliPath !== undefined ? io.cliPath : resolveWorldCliPath({ env, cwd: io.cwd });

  if (!cliPath) {
    io.stderr.write(
      "Could not locate world-im CLI (world-im/src/cli.mjs). Set WORLD_CLI_PATH or place world-im beside this repository.\n",
    );
    return 1;
  }

  return await new Promise<number>((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: io.cwd ?? process.cwd(),
      env,
      stdio: ["inherit", "pipe", "pipe"],
    });

    child.stdout.on("data", (chunk: Buffer | string) => {
      io.stdout.write(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      io.stderr.write(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
    child.on("error", (err: Error) => {
      io.stderr.write(`Failed to launch world-im CLI: ${err.message}\n`);
      resolve(1);
    });
    child.on("close", (code, signal) => {
      if (typeof code === "number") {
        resolve(code);
        return;
      }
      resolve(signal ? 1 : 0);
    });
  });
}

export function registerWorldCommand(
  world: Command,
  ctx: Pick<CliCommandContext<CliMessages>, "stdout" | "stderr" | "exit">,
): void {
  world
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .passThroughOptions(true)
    .argument("[args...]")
    .action(async (args: string[] = []) => {
      const code = await runWorldCli(args, {
        stdout: ctx.stdout,
        stderr: ctx.stderr,
      });
      ctx.exit(code);
    });
}

/** `penguin world`. */
@Component({
  contributes: {
    "CliCommandsModule.commands": [
      {
        id: "cli.world",
        key: "world",
        summary: {
          en: "Explore, watch, call and bind external World spaces",
          zh: "探索、监听、调用并挂载外部 World 空间（支持直连服务端或透传 world-im CLI）",
        },
      },
    ],
  },
})
export class WorldCommand {
  @Bind("cli.world") command!: CliCommandCode<CliMessages>;
  setup() {
    this.command = {
      register: (command, ctx) => {
        registerWorldCommand(node(command), ctx);
      },
    };
  }
}
