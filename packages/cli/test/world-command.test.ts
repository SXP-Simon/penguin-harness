/**
 * `penguin world`: dual-mode tests.
 *
 * 1. Standalone transparent proxy fallback when `--server` / `PENGUIN_SERVER_URL` is absent.
 * 2. Live bidirectional Penguin Server sync (`/api/world/...`) when `--server` or
 *    `PENGUIN_SERVER_URL` is configured, backed by a real local `node:http` mock server.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deriveScopeParts, resolveWorldCliPath, runWorldCli } from "../src/commands/world.js";
import { cli } from "../src/index.js";

const execFileAsync = promisify(execFile);

/** Captures stdout and stderr written during an async CLI invocation. */
async function captureIo<T>(
  body: () => Promise<T>,
): Promise<{ out: string; err: string; result: T }> {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);

  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;

  try {
    const result = await body();
    return {
      out: stdoutChunks.join(""),
      err: stderrChunks.join(""),
      result,
    };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

async function runBuffered(
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
  stdinText?: string,
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runWorldCli(args, {
    stdout: { write: (s) => void out.push(s) },
    stderr: { write: (s) => void err.push(s) },
    ...(stdinText !== undefined ? { stdin: Readable.from([stdinText]) } : {}),
    env: env ?? {},
  });
  return { code, out: out.join(""), err: err.join("") };
}

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body?: unknown;
}

interface MockBinding {
  name: string;
  scopeKey: string;
  sessionId: string;
  botId: string;
  platform: string;
  chatKind: string;
  chatLabel: string;
  topicLabel?: string;
  on: string;
  observe: boolean;
  back: string;
  emit: string;
  split: boolean;
  markdown: boolean;
  retainHistory: boolean;
  allowProactiveTool?: boolean;
  syncDesktopOutput?: boolean;
  inboundFilter?: string;
  outboundFilter?: string;
  isPassThrough?: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

describe("penguin world — standalone proxy fallback", () => {
  const savedServerUrl = process.env.PENGUIN_SERVER_URL;
  const savedAuthToken = process.env.PENGUIN_AUTH_TOKEN;

  beforeEach(() => {
    delete process.env.PENGUIN_SERVER_URL;
    delete process.env.PENGUIN_AUTH_TOKEN;
  });

  afterAll(() => {
    if (savedServerUrl === undefined) delete process.env.PENGUIN_SERVER_URL;
    else process.env.PENGUIN_SERVER_URL = savedServerUrl;
    if (savedAuthToken === undefined) delete process.env.PENGUIN_AUTH_TOKEN;
    else process.env.PENGUIN_AUTH_TOKEN = savedAuthToken;
  });

  it("resolves standalone world-im/src/cli.mjs", () => {
    const cliPath = resolveWorldCliPath();
    expect(cliPath).not.toBeNull();
    expect(path.normalize(cliPath!)).toMatch(/world-im[\\/]src[\\/]cli\.mjs$/);
  });

  it("forwards `penguin world --help` to world-im CLI and exits 0", async () => {
    const { out, err, result } = await captureIo(() => cli(["world", "--help"]));
    expect(result).toBe(0);
    expect(err).toBe("");
    expect(out).toContain("ls / watch / call / binding");
  });

  it("forwards `penguin world demo --json` and outputs valid JSON from world-im", async () => {
    const { out, err, result } = await captureIo(() => cli(["world", "demo", "--json"]));
    expect(result).toBe(0);
    expect(err).toBe("");
    const parsed = JSON.parse(out) as Record<string, unknown>;
    expect(parsed).toBeTypeOf("object");
    expect(parsed).not.toBeNull();
    expect(parsed.privateChat).toBeDefined();
    expect(parsed.reply).toBeDefined();
    expect(parsed.send).toBeDefined();
  });

  it("forwards `penguin world binding --help` cleanly and exits 0", async () => {
    const { out, err, result } = await captureIo(() => cli(["world", "binding", "--help"]));
    expect(result).toBe(0);
    expect(err).toBe("");
    expect(out).toContain("binding");
  });

  it("forwards backward-compatible `penguin world hook --help` cleanly and exits 0", async () => {
    const { out, err, result } = await captureIo(() => cli(["world", "hook", "--help"]));
    expect(result).toBe(0);
    expect(err).toBe("");
    expect(out.trim().length).toBeGreaterThan(0);
  });

  it("returns exit code 1 with a helpful error when world-im CLI cannot be located", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runWorldCli(["--help"], {
      cliPath: null,
      env: {},
      stdout: { write: (s) => void out.push(s) },
      stderr: { write: (s) => void err.push(s) },
    });
    expect(code).toBe(1);
    expect(out.join("")).toBe("");
    expect(err.join("")).toContain("WORLD_CLI_PATH");
  });
});

describe("deriveScopeParts", () => {
  it("auto-derives platform, botId, chatKind, chatLabel and topicLabel from scopeKey", () => {
    expect(deriveScopeParts("qq/bot-qq/group/987654")).toEqual({
      platform: "qq",
      botId: "bot-qq",
      chatKind: "group",
      chatLabel: "987654",
    });
    expect(deriveScopeParts("feishu/fs1/private/ou_abc")).toEqual({
      platform: "feishu",
      botId: "fs1",
      chatKind: "private",
      chatLabel: "ou_abc",
    });
    expect(deriveScopeParts("telegram/tg1/group/-100123/topic/42")).toEqual({
      platform: "telegram",
      botId: "tg1",
      chatKind: "group",
      chatLabel: "-100123",
      topicLabel: "42",
    });
    expect(deriveScopeParts("discord/dc1/dm/u_1")).toEqual({
      platform: "discord",
      botId: "dc1",
      chatKind: "private",
      chatLabel: "u_1",
    });
  });
});

describe("penguin world — live Penguin Server sync mode", () => {
  let server: http.Server;
  let baseUrl: string;
  let requests: RecordedRequest[] = [];
  let bindings: MockBinding[] = [];
  let nextErrorStatus: { status: number; body: unknown } | null = null;

  function resetServerState() {
    requests = [];
    nextErrorStatus = null;
    bindings = [
      {
        name: "qq-dev-group",
        scopeKey: "qq/bot-qq/group/10001",
        sessionId: "sess_alpha",
        botId: "bot-qq",
        platform: "qq",
        chatKind: "group",
        chatLabel: "研发群",
        on: "mention",
        observe: false,
        back: "reply",
        emit: "final",
        split: false,
        markdown: true,
        retainHistory: true,
        allowProactiveTool: true,
        syncDesktopOutput: false,
        enabled: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    controllers = [];
    memberToolPolicy = "chat_only";
    approvals = [
      {
        id: "apr_cli_1",
        kind: "cross_group_share",
        kindLabel: "跨群信息共享",
        status: "pending",
        title: "跨群共享：5人 ↔ 4人",
        summary: "将 5 人群与 4 人群共享同一对话",
        viewVersion: 1,
      },
    ];
    cursors = [];
    filters = [];
    workers = [];
    scanPollCounts = new Map();
    guideDisabled = false;
  }

  let cursors: Array<{
    consumer: string;
    scopeKey: string;
    cursorSeq: number;
    metadata?: Record<string, unknown>;
    updatedAt: string;
  }> = [];
  let filters: Array<{
    name: string;
    scopeKey: string;
    direction?: "inbound" | "outbound";
    bindingName?: string;
    kind: "debounce" | "command";
    config: Record<string, unknown>;
    onError?: "drop" | "dispatch" | "send";
    enabled: boolean;
    createdAt: string;
    updatedAt: string;
  }> = [];
  let workers: Array<{
    sessionId: string;
    scopeKey: string;
    parentSessionId?: string;
    notifyScopeKey?: string;
    repoPath?: string;
    worktreePath?: string;
    branch?: string;
    promptPreview?: string;
    status: "running" | "completed" | "failed" | "awaiting_human";
    summary?: string;
    prUrl?: string;
    startedAt: string;
    updatedAt: string;
  }> = [];
  let scanPollCounts = new Map<string, number>();
  let guideDisabled = false;

  let controllers: Array<{
    senderId: string;
    label?: string;
    sourceScopeKey?: string;
    sourceChatLabel?: string;
    grantedAt: string;
  }> = [];
  let memberToolPolicy: "chat_only" | "workspace_readonly" | "inherit" = "chat_only";
  let approvals: Array<{
    id: string;
    kind: string;
    kindLabel: string;
    status: "pending" | "approved" | "rejected";
    title: string;
    summary: string;
    viewVersion: number;
  }> = [];

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let parsedBody: unknown;
      if (rawBody.trim().length > 0) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = rawBody;
        }
      }

      const method = req.method ?? "GET";
      const reqUrl = req.url ?? "/";
      requests.push({ method, url: reqUrl, headers: req.headers, body: parsedBody });

      const sendJson = (status: number, data: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(data));
      };

      if (nextErrorStatus) {
        const errResp = nextErrorStatus;
        nextErrorStatus = null;
        sendJson(errResp.status, errResp.body);
        return;
      }

      const urlObj = new URL(reqUrl, "http://127.0.0.1");
      const pathname = urlObj.pathname;

      if (method === "GET" && pathname === "/api/world/runtime/status") {
        sendJson(200, {
          online: true,
          startedAt: "2026-01-01T00:00:00.000Z",
          uptimeMs: 65_000,
          worldProtocolMajor: 2,
          worldRuntimePath: "/mock/world-im",
          worldFeatures: ["scopes", "live-transport"],
          activeReceivers: [
            {
              platform: "qq",
              botId: "bot-qq",
              mode: "live",
              connection: "ready",
              scopeCount: 1,
              viaWorldRuntime: true,
              transportMode: "live",
              transportState: "connected",
              identityLabel: "PenguinQQBot",
            },
          ],
          bindingCount: bindings.length,
          accountCount: 1,
          inboundCount: 12,
          outboundCount: 8,
          queuedDispatchCount: 2,
          activeWorkerCount: workers.filter((w) => w.status === "running").length,
          maxConcurrentWorkers: 3,
          lastEventAt: "2026-01-01T00:01:00.000Z",
        });
        return;
      }

      if (method === "GET" && pathname === "/api/world/overview") {
        sendJson(200, {
          bots: [
            {
              botId: "bot-qq",
              accountName: "qq-main",
              platform: "qq",
              platformLabel: "QQ",
              label: "QQ 助手",
              state: "connected",
              statusLabel: "已连接",
              transportMode: "live",
              transportState: "connected",
              transportLabel: "实时长连接在线",
              identityLabel: "PenguinQQBot",
              hint: "群聊中通过 @ 触发",
              autoSession: true,
              agentId: "agent_main",
              scopeCount: 2,
              memberToolPolicy,
              controllers,
            },
          ],
          scopes: [
            {
              scopeKey: "qq/bot-qq/group/10001",
              botId: "bot-qq",
              platform: "qq",
              platformLabel: "QQ",
              chatKind: "group",
              chatLabel: "研发群",
              statusLabel: "已挂载",
              hint: "已开启本机局部历史",
              capabilities: {
                mentionOnly: true,
                observeAll: false,
                proactiveSend: false,
                localHistoryEnabled: true,
                localHistoryCount: 2,
              },
              boundSessionIds: ["sess_alpha"],
              bindingNames: ["qq-dev-group"],
              isolation: {
                mode: "independent",
                label: "独立会话",
                summary: "仅当前群聊独享上下文",
              },
              compatibility: {
                status: "compatible",
                code: "ok",
                reason: "完全兼容",
                warnings: [],
              },
              capabilityMatrix: [
                {
                  key: "reply",
                  label: "被动回复消息",
                  category: "core",
                  status: "allowed",
                  statusLabel: "可用",
                  reason: "支持被动回复窗口内消息",
                },
                {
                  key: "observe_all",
                  label: "全量群聊观察",
                  category: "optional",
                  status: "locked",
                  statusLabel: "未开通",
                  reason: "当前仅开启 @ 触发",
                  unlockHint: "在挂载规则中开启 --observe",
                },
                {
                  key: "proactive_send",
                  label: "群内主动发言",
                  category: "platform",
                  status: "unsupported",
                  statusLabel: "平台不支持",
                  reason: "QQ 群机器人受平台主动消息限制",
                },
              ],
            },
            {
              scopeKey: "telegram/tg1/group/-100123/topic/42",
              botId: "tg1",
              platform: "telegram",
              platformLabel: "Telegram",
              chatKind: "group",
              chatLabel: "产品讨论",
              topicLabel: "发布清单",
              statusLabel: "已挂载",
              hint: "支持主动发送与远端拉取",
              capabilities: {
                mentionOnly: false,
                observeAll: true,
                proactiveSend: true,
                localHistoryEnabled: false,
                localHistoryCount: 0,
              },
              boundSessionIds: ["sess_tg"],
              bindingNames: ["tg-release"],
            },
          ],
          bindings,
          accounts: [],
          approvals: [],
        });
        return;
      }

      const historyMatch = /^\/api\/world\/scopes\/([^/]+)\/messages$/.exec(pathname);
      if (method === "GET" && historyMatch) {
        const decodedScope = decodeURIComponent(historyMatch[1]!);
        const limit = Number(urlObj.searchParams.get("limit") ?? "30");
        if (decodedScope.startsWith("telegram/")) {
          sendJson(200, {
            source: "remote",
            sourceLabel: "平台远端",
            coverage: "remote_recent",
            complete: false,
            scopeKey: decodedScope,
            retained: false,
            count: 1,
            notice: `按 limit=${limit} 拉取最近远端消息`,
            messages: [
              {
                id: 101,
                scopeKey: decodedScope,
                eventId: "ev_tg_1",
                platform: "telegram",
                senderId: "u_alice",
                senderLabel: "Alice",
                direction: "inbound",
                body: "请问今晚几点发布？",
                createdAtMs: 1767225600000,
              },
            ],
          });
          return;
        }
        const localMessages = [
          {
            id: 1,
            scopeKey: decodedScope,
            eventId: "ev_1",
            platform: "qq",
            senderId: "u_bob",
            senderLabel: "Bob",
            direction: "inbound",
            body: "@机器人 看下构建状态",
            createdAtMs: 1767225600000,
          },
          {
            id: 2,
            scopeKey: decodedScope,
            eventId: "ev_2",
            platform: "qq",
            senderId: "bot-qq",
            senderLabel: "Penguin",
            direction: "outbound",
            body: "构建已通过。",
            attachments: [{ kind: "file", fileName: "report.log", label: "日志" }],
            createdAtMs: 1767225660000,
          },
          {
            id: 3,
            scopeKey: decodedScope,
            eventId: "ev_3",
            platform: "qq",
            senderId: "u_alice",
            senderLabel: "Alice",
            direction: "inbound",
            body: "最新增量消息",
            createdAtMs: 1767225720000,
          },
        ];
        const sinceSeqParam = urlObj.searchParams.get("sinceSeq");
        const beforeSeqParam = urlObj.searchParams.get("beforeSeq");
        let filteredMessages = localMessages.slice(0, 2);
        let count = 2;
        let latestSeq = 2;
        if (sinceSeqParam !== null) {
          const s = Number(sinceSeqParam);
          filteredMessages = localMessages.filter((m) => m.id > s);
          count = localMessages.length;
          latestSeq = 3;
        } else if (beforeSeqParam !== null) {
          const b = Number(beforeSeqParam);
          filteredMessages = localMessages.filter((m) => m.id < b);
          count = localMessages.length;
          latestSeq = 3;
        }
        sendJson(200, {
          source: "local_db",
          coverage: "partial",
          complete: false,
          scopeKey: decodedScope,
          retained: true,
          count,
          latestSeq,
          messages: filteredMessages,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/world/bindings") {
        const body = (parsedBody ?? {}) as Record<string, unknown>;
        if (body.platform === "board") {
          sendJson(422, {
            error: {
              code: "incompatible_binding",
              message: "board 资源类型与当前 IM 消费者不兼容。",
            },
            compatibility: {
              status: "incompatible",
              code: "incompatible_binding",
              reason: "board 资源类型与当前 IM 消费者不兼容。",
              warnings: [],
            },
          });
          return;
        }
        const created: MockBinding = {
          name:
            typeof body.name === "string" && body.name.trim()
              ? body.name.trim()
              : `${String(body.platform)}-${String(body.chatLabel ?? "chat")}-${String(body.sessionId).slice(-4)}`,
          scopeKey: String(body.scopeKey),
          sessionId: String(body.sessionId),
          botId: String(body.botId ?? "default"),
          platform: String(body.platform),
          chatKind: String(body.chatKind ?? "group"),
          chatLabel: String(body.chatLabel ?? "群聊"),
          ...(typeof body.topicLabel === "string" ? { topicLabel: body.topicLabel } : {}),
          on: String(body.on ?? "mention"),
          observe: Boolean(body.observe ?? false),
          back: String(body.back ?? "reply"),
          emit: String(body.emit ?? "final"),
          split: Boolean(body.split ?? false),
          markdown: body.markdown === undefined ? true : Boolean(body.markdown),
          retainHistory: Boolean(body.retainHistory ?? false),
          ...(typeof body.inboundFilter === "string" ? { inboundFilter: body.inboundFilter } : {}),
          ...(typeof body.outboundFilter === "string" ? { outboundFilter: body.outboundFilter } : {}),
          enabled: true,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        };
        const idx = bindings.findIndex((b) => b.name === created.name);
        if (idx >= 0) bindings[idx] = created;
        else bindings.push(created);
        sendJson(201, {
          binding: created,
          compatibility: {
            status: "compatible",
            code: "ok",
            reason: "兼容",
            warnings: [],
          },
        });
        return;
      }

      const deleteBindingMatch = /^\/api\/world\/bindings\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && deleteBindingMatch) {
        const name = decodeURIComponent(deleteBindingMatch[1]!);
        const idx = bindings.findIndex((b) => b.name === name);
        if (idx < 0) {
          sendJson(404, {
            error: { code: "world_binding_not_found", message: "未找到对应的空间挂载规则。" },
          });
          return;
        }
        bindings.splice(idx, 1);
        sendJson(200, { ok: true, name });
        return;
      }

      if (method === "POST" && pathname === "/api/world/runtime/explain") {
        const body = (parsedBody ?? {}) as Record<string, unknown>;
        sendJson(200, {
          sideEffects: false,
          eventSummary: {
            type: "message.created",
            version: 1,
            kind: "group",
            mentioned: Boolean(body.mentioned),
            hasParts: false,
            platform: typeof body.platform === "string" ? body.platform : "qq",
            ...(typeof body.scopeKey === "string" ? { scopeKey: body.scopeKey } : {}),
            ...(typeof body.text === "string" ? { textPreview: body.text } : {}),
          },
          matches: [
            {
              bindingName: "qq-dev-group",
              sessionId: "sess_alpha",
              decision: body.mentioned ? "matched" : "skipped",
              code: body.mentioned ? "mention_matched" : "mention_required",
              reason: body.mentioned ? "命中 @ 提及规则，触发会话回复" : "未 @ 机器人，已忽略",
            },
          ],
          actions: [
            { name: "reply", available: true, reason: "被动回复窗口内可用" },
            { name: "send", available: false, reason: "QQ 群不支持主动外发" },
          ],
        });
        return;
      }

      if (method === "POST" && pathname === "/api/world/runtime/send") {
        const body = (parsedBody ?? {}) as Record<string, unknown>;
        if (body.scopeKey === "qq/bot-qq/group/blocked") {
          sendJson(200, {
            ok: false,
            code: "proactive_tool_disabled",
            reason: "本机规则已关闭主动发送开关。",
          });
          return;
        }
        sendJson(200, {
          ok: true,
          reason: "消息已通过发送前复核并成功投递。",
          receipt: { id: "out_cli_1", scopeKey: body.scopeKey, remoteMessageId: "ROBOT1.0_cli_msg" },
          delivery: { state: "delivered", stateLabel: "已送达" },
        });
        return;
      }

      if (method === "POST" && pathname === "/api/world/runtime/action") {
        const body = (parsedBody ?? {}) as Record<string, unknown>;
        if (body.action === "qq.group.state") {
          sendJson(200, {
            ok: true,
            status: "allowed",
            action: "qq.group.state",
            scopeKey: body.scopeKey,
            viaTransport: true,
            reason: "已通过实时通道查询 QQ 群状态。",
            result: { recv_msg_setting: "all", allow_proactive_msg: true },
          });
          return;
        }
        if (body.action === "github.pr.files") {
          sendJson(200, {
            ok: true,
            status: "allowed",
            action: "github.pr.files",
            scopeKey: body.scopeKey,
            viaTransport: true,
            reason: "已拉取 PR 变更文件列表。",
            result: {
              files: [
                { filename: "src/auth.ts", status: "modified", additions: 24, deletions: 6 },
                { filename: "test/auth.test.ts", status: "added", additions: 80, deletions: 0 },
              ],
            },
          });
          return;
        }
        if (body.action === "github.pr.checks") {
          sendJson(200, {
            ok: true,
            status: "allowed",
            action: "github.pr.checks",
            scopeKey: body.scopeKey,
            viaTransport: true,
            reason: "已拉取 PR CI 检查结果。",
            result: {
              state: "success",
              checkRuns: [
                { name: "vitest", status: "completed", conclusion: "success" },
                { name: "typecheck", status: "completed", conclusion: "success" },
              ],
            },
          });
          return;
        }
        if (body.action === "github.issue.create") {
          sendJson(200, {
            ok: true,
            status: "allowed",
            action: "github.issue.create",
            scopeKey: body.scopeKey,
            viaTransport: true,
            reason: "已创建新 GitHub Issue。",
            result: {
              number: 108,
              htmlUrl: "https://github.com/octocat/penguin/issues/108",
              scopeKey: "github/12345/repo/octocat/penguin/issue/108",
            },
          });
          return;
        }
        if (body.action === "discord.commands.sync") {
          sendJson(200, {
            ok: true,
            status: "allowed",
            action: "discord.commands.sync",
            scopeKey: body.scopeKey,
            viaTransport: true,
            reason: "已同步 Discord 斜杠命令。",
            result: {
              scope: "guild",
              guildId: "700099",
              commands: ["new", "status", "share"],
              count: 3,
            },
          });
          return;
        }
        sendJson(200, {
          ok: false,
          status: "unsupported",
          action: body.action,
          scopeKey: body.scopeKey,
          reason: "平台不支持该动作。",
          unlockHint: "请先查看能力矩阵。",
        });
        return;
      }

      if (method === "GET" && pathname === "/api/world/accounts/qq-main/controllers") {
        sendJson(200, {
          accountName: "qq-main",
          platform: "qq",
          botId: "bot-qq",
          controllers,
          recentSpeakers: [
            {
              senderId: "u_owner_1",
              senderLabel: "Helian Nuits",
              platform: "qq",
              botId: "bot-qq",
              scopeKey: "qq/bot-qq/group/10001",
              chatLabel: "研发群",
              messageCount: 3,
              lastSeenAt: "2026-12-19T08:00:00Z",
              isTrusted: controllers.some((c) => c.senderId === "u_owner_1"),
            },
          ],
        });
        return;
      }

      if (method === "POST" && pathname === "/api/world/accounts/qq-main/controllers") {
        const body = (parsedBody ?? {}) as Record<string, unknown>;
        const sid = String(body.senderId ?? "");
        controllers = [
          ...controllers.filter((c) => c.senderId !== sid),
          {
            senderId: sid,
            ...(typeof body.label === "string" ? { label: body.label } : {}),
            ...(typeof body.sourceScopeKey === "string" ? { sourceScopeKey: body.sourceScopeKey } : {}),
            ...(typeof body.sourceChatLabel === "string" ? { sourceChatLabel: body.sourceChatLabel } : {}),
            grantedAt: "2026-12-19T09:00:00Z",
          },
        ];
        sendJson(201, { ok: true, accountName: "qq-main", controllers });
        return;
      }

      const delCtrlMatch = /^\/api\/world\/accounts\/qq-main\/controllers\/(.+)$/.exec(pathname);
      if (method === "DELETE" && delCtrlMatch) {
        const sid = decodeURIComponent(delCtrlMatch[1]!);
        const before = controllers.length;
        controllers = controllers.filter((c) => c.senderId !== sid);
        sendJson(200, {
          ok: true,
          removed: controllers.length !== before,
          accountName: "qq-main",
          controllers,
        });
        return;
      }

      if (method === "PATCH" && pathname === "/api/world/accounts/qq-main/security") {
        const body = (parsedBody ?? {}) as { memberToolPolicy?: "chat_only" | "workspace_readonly" | "inherit" };
        if (body.memberToolPolicy) memberToolPolicy = body.memberToolPolicy;
        sendJson(200, { ok: true, accountName: "qq-main", memberToolPolicy });
        return;
      }

      if (method === "GET" && pathname === "/api/world/approvals") {
        const st = urlObj.searchParams.get("status");
        const filtered = st ? approvals.filter((a) => a.status === st) : approvals;
        sendJson(200, {
          approvals: filtered,
          pendingCount: approvals.filter((a) => a.status === "pending").length,
        });
        return;
      }

      const resolveAprMatch = /^\/api\/world\/approvals\/([^/]+)\/resolve$/.exec(pathname);
      if (method === "POST" && resolveAprMatch) {
        const aprId = decodeURIComponent(resolveAprMatch[1]!);
        const body = (parsedBody ?? {}) as { decision?: "approve" | "reject"; viewVersion?: number };
        const apr = approvals.find((a) => a.id === aprId);
        if (!apr) {
          sendJson(404, { error: { code: "not_found", message: "未找到审批" } });
          return;
        }
        apr.status = body.decision === "reject" ? "rejected" : "approved";
        apr.viewVersion += 1;
        sendJson(200, {
          approval: apr,
          effect: {
            applied: apr.status === "approved",
            summary:
              apr.status === "approved"
                ? "跨群共享已生效：已通知「5人」；「4人」未开启 QQ 群主动发言开关。"
                : "已拒绝该操作。",
            ...(apr.status === "approved"
              ? {
                  newSessionId: "sess_shared_cli_99",
                  deliveryResults: [
                    { scopeKey: "qq/bot-qq/group/5", chatLabel: "5人", delivered: true },
                    {
                      scopeKey: "qq/bot-qq/group/4",
                      chatLabel: "4人",
                      delivered: false,
                      reason: "未开启 QQ 群主动发言开关",
                    },
                  ],
                }
              : {}),
          },
        });
        return;
      }

      // ---- Round 15 endpoints: cursors, auth, guide, handover, accounts ----
      if (pathname === "/api/world/cursors") {
        if (method === "GET") {
          const consumer = urlObj.searchParams.get("consumer");
          const scopeKey = urlObj.searchParams.get("scopeKey");
          const filtered = cursors.filter(
            (c) => (!consumer || c.consumer === consumer) && (!scopeKey || c.scopeKey === scopeKey),
          );
          sendJson(200, {
            cursors: filtered,
            count: filtered.length,
            ...(consumer && scopeKey ? { cursor: filtered[0] ?? null } : {}),
          });
          return;
        }
        if (method === "PUT" || method === "POST") {
          const body = (parsedBody ?? {}) as {
            consumer: string;
            scopeKey: string;
            cursorSeq: number;
            metadata?: Record<string, unknown>;
          };
          const rec = {
            consumer: body.consumer,
            scopeKey: body.scopeKey,
            cursorSeq: body.cursorSeq,
            ...(body.metadata ? { metadata: body.metadata } : {}),
            updatedAt: "2026-12-19T12:00:00Z",
          };
          cursors = [
            ...cursors.filter((c) => !(c.consumer === rec.consumer && c.scopeKey === rec.scopeKey)),
            rec,
          ];
          sendJson(200, { cursor: rec });
          return;
        }
        if (method === "DELETE") {
          const consumer = urlObj.searchParams.get("consumer");
          const scopeKey = urlObj.searchParams.get("scopeKey");
          const before = cursors.length;
          cursors = cursors.filter(
            (c) => !(c.consumer === consumer && c.scopeKey === scopeKey),
          );
          sendJson(200, {
            deleted: cursors.length !== before,
            consumer,
            scopeKey,
          });
          return;
        }
      }

      if (method === "GET" && pathname === "/api/world/auth/status") {
        sendJson(200, {
          accounts: [
            {
              name: "qq-main",
              platform: "qq",
              platformLabel: "QQ",
              botId: "bot-qq",
              botLabel: "QQ 助手",
              enabled: true,
              hasCredentials: true,
              connected: true,
              transportState: "connected",
              identityLabel: "PenguinQQBot",
              controllerCount: 1,
              sessionGranularity: "per_channel",
            },
          ],
          pendingOwners: [
            {
              platform: "telegram",
              platformLabel: "Telegram",
              botId: "tg1",
              accountName: "tg-main",
              botLabel: "TG 助手",
              senderId: "u_first_1",
              senderLabel: "Simon",
              scopeKey: "telegram/tg1/private/u_first_1",
              chatKind: "private",
              chatLabel: "Simon 私聊",
              firstMessagePreview: "你好",
              messageCount: 1,
              lastSeenAt: "2026-12-19T12:00:00Z",
            },
          ],
        });
        return;
      }

      if (method === "POST" && pathname === "/api/world/auth/start") {
        const body = (parsedBody ?? {}) as { platform?: string };
        const platform = body.platform ?? "telegram";
        const qrSupported = platform === "qq" || platform === "wechat";
        sendJson(200, {
          platform,
          platformLabel:
            platform === "github"
              ? "GitHub"
              : platform === "qq"
                ? "QQ"
                : platform === "wechat"
                  ? "微信"
                  : "Telegram",
          kind: qrSupported ? "qr_scan" : "credential_input",
          title: `接入 ${platform} 机器人`,
          summary: "通过本机终端安全录入凭据，密钥不入聊天。",
          steps: ["获取凭据", "在本机终端执行 auth set"],
          cliCommand: `penguin world --server ${baseUrl} auth set ${platform} --prompt`,
          oneTimeUrl: `${baseUrl}/world/auth/onetime/ot_start_${platform}`,
          qrSupported,
          ...(qrSupported ? { qrEndpoint: `/api/sessions/:sessionId/messaging/${platform}/scan` } : {}),
          securityNotice: "严禁在聊天框或第三方 IM 中发送明文 Token。",
        });
        return;
      }

      if (method === "POST" && pathname === "/api/world/auth/onetime") {
        const body = (parsedBody ?? {}) as { platform?: string };
        const platform = body.platform ?? "telegram";
        sendJson(200, {
          code: `ot_${platform}_999`,
          platform,
          platformLabel: platform === "telegram" ? "Telegram" : platform,
          url: `${baseUrl}/world/auth/onetime/ot_${platform}_999`,
          expiresAt: "2026-12-19T12:05:00Z",
          securityNotice: "该一次性本机提交短链 5 分钟内仅可使用一次，严禁在聊天框发送明文密钥。",
        });
        return;
      }

      const scanStartMatch = /^\/api\/sessions\/([^/]+)\/messaging\/(qq|wechat)\/scan$/.exec(pathname);
      if (method === "POST" && scanStartMatch) {
        const channel = scanStartMatch[2]!;
        const taskId = `scan_${channel}_1`;
        scanPollCounts.set(taskId, 0);
        sendJson(200, {
          taskId,
          qrUrl: `https://qr.example.test/${channel}/${taskId}`,
          pollMs: 10,
        });
        return;
      }

      const scanPollMatch = /^\/api\/sessions\/([^/]+)\/messaging\/(qq|wechat)\/scan\/poll$/.exec(pathname);
      if (method === "POST" && scanPollMatch) {
        const channel = scanPollMatch[2]!;
        const body = (parsedBody ?? {}) as { taskId?: string };
        const taskId = body.taskId ?? "";
        const count = (scanPollCounts.get(taskId) ?? 0) + 1;
        scanPollCounts.set(taskId, count);
        if (count < 2) {
          sendJson(200, { status: "pending" });
          return;
        }
        sendJson(200, {
          status: "completed",
          ...(channel === "qq" ? { appId: "qq_scanned_888" } : { botId: "wx_scanned_777" }),
          binding: { channel, enabled: true },
        });
        return;
      }

      if (method === "POST" && pathname === "/api/world/accounts") {
        const body = (parsedBody ?? {}) as {
          platform: string;
          botId?: string;
          botLabel?: string;
          agentId?: string;
          sessionGranularity?: string;
          groupJoinPolicy?: string;
          credentials?: Record<string, unknown>;
        };
        const botId = body.botId ?? "derived_bot_1";
        // Intentionally test zero-secret-echo even if server mistakenly includes secret text in diagnostic!
        const leakedEcho =
          typeof body.credentials?.appSecret === "string"
            ? body.credentials.appSecret
            : typeof body.credentials?.botToken === "string"
              ? body.credentials.botToken
              : typeof body.credentials?.token === "string"
                ? body.credentials.token
                : "";
        sendJson(201, {
          account: {
            name: `${body.platform}-${botId}`,
            platform: body.platform,
            botId,
            botLabel: body.botLabel ?? `${body.platform} Bot`,
            agentId: body.agentId ?? "default",
            enabled: true,
            ...(body.sessionGranularity ? { sessionGranularity: body.sessionGranularity } : {}),
            ...(body.groupJoinPolicy ? { groupJoinPolicy: body.groupJoinPolicy } : {}),
          },
          hasCredentials: Boolean(body.credentials && Object.keys(body.credentials).length > 0),
          diagnostic: {
            ok: true,
            statusLabel: "已连通",
            summary: leakedEcho ? `探活成功 (${leakedEcho})` : "探活成功",
          },
        });
        return;
      }

      if (method === "GET" && pathname === "/api/world/auth/pending-owners") {
        sendJson(200, {
          pendingOwners: [
            {
              platform: "telegram",
              platformLabel: "Telegram",
              botId: "tg1",
              accountName: "tg-main",
              botLabel: "TG 助手",
              senderId: "u_first_1",
              senderLabel: "Simon",
              scopeKey: "telegram/tg1/private/u_first_1",
              chatKind: "private",
              chatLabel: "Simon 私聊",
              firstMessagePreview: "你好",
              messageCount: 1,
              lastSeenAt: "2026-12-19T12:00:00Z",
            },
          ],
        });
        return;
      }

      if (method === "POST" && pathname === "/api/world/auth/claim-owner") {
        const body = (parsedBody ?? {}) as {
          platform: string;
          botId: string;
          senderId: string;
          label?: string;
          bindPrivateChat?: boolean;
        };
        sendJson(200, {
          ok: true,
          accountName: `${body.platform}-${body.botId}`,
          summary: `已将 ${body.label ?? body.senderId} 设为可信主人`,
          ...(body.bindPrivateChat !== false
            ? {
                binding: {
                  name: `dm-${body.senderId}`,
                  scopeKey: `${body.platform}/${body.botId}/private/${body.senderId}`,
                  sessionId: "sess_owner_dm",
                },
              }
            : {}),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/world/guide") {
        if (guideDisabled) {
          sendJson(404, { error: { code: "not_found", message: "旧服务端未实现 guide" } });
          return;
        }
        const topic = urlObj.searchParams.get("topic") ?? undefined;
        sendJson(200, {
          ...(topic ? { topic } : {}),
          overview: "Penguin × World 最小原子模型指南",
          modelingDocPath: "docs/world-product-modeling.md",
          recipes: [
            {
              id: topic ?? "router_worker",
              topic: topic ?? "router_worker",
              title: "Router-Worker 直通接管闭环",
              summary: "per_account Router 分诊 + handover 精确直通 Worker Session",
              whenToUse: "并发研发维护仓库时",
              atomicSteps: ["1. 派发 Worker", "2. handover 直通 PR", "3. 审批合并并 release"],
              cliExamples: ["penguin world handover github/1/repo/a/b/pr/43 --session sess_w43"],
            },
          ],
        });
        return;
      }

      // ---- Round 16 / Round 19 endpoints: dual-direction filters & runtime workers ----
      if (pathname === "/api/world/filters") {
        if (method === "GET") {
          const dirFilter = urlObj.searchParams.get("direction");
          const bindFilter = urlObj.searchParams.get("bindingName");
          const scopeFilter = urlObj.searchParams.get("scopeKey");
          const matched = filters.filter(
            (f) =>
              (!dirFilter || (f.direction ?? "inbound") === dirFilter) &&
              (!bindFilter || f.bindingName === bindFilter) &&
              (!scopeFilter || f.scopeKey === scopeFilter),
          );
          sendJson(200, { filters: matched, count: matched.length });
          return;
        }
        if (method === "POST") {
          const body = (parsedBody ?? {}) as {
            name: string;
            scopeKey?: string;
            direction?: "inbound" | "outbound";
            bindingName?: string;
            kind?: "debounce" | "command";
            config?: Record<string, unknown>;
            onError?: "drop" | "dispatch" | "send";
            enabled?: boolean;
          };
          const rec = {
            name: body.name,
            scopeKey: body.scopeKey ?? "*",
            direction: (body.direction === "outbound" ? "outbound" : "inbound") as
              | "inbound"
              | "outbound",
            ...(typeof body.bindingName === "string" && body.bindingName.trim()
              ? { bindingName: body.bindingName.trim() }
              : {}),
            kind: (body.kind === "command" ? "command" : "debounce") as "debounce" | "command",
            config: body.config ?? {},
            ...(body.onError ? { onError: body.onError } : {}),
            enabled: body.enabled !== false,
            createdAt: "2026-12-19T12:00:00Z",
            updatedAt: "2026-12-19T12:00:00Z",
          };
          filters = [...filters.filter((f) => f.name !== rec.name), rec];
          sendJson(201, { filter: rec });
          return;
        }
      }

      const delFilterMatch = /^\/api\/world\/filters\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && delFilterMatch) {
        const name = decodeURIComponent(delFilterMatch[1]!);
        const before = filters.length;
        filters = filters.filter((f) => f.name !== name);
        sendJson(200, { ok: true, deleted: filters.length !== before, name });
        return;
      }

      if (method === "GET" && pathname === "/api/world/runtime/workers") {
        const scopeFilter = urlObj.searchParams.get("scopeKey");
        const statusFilter = urlObj.searchParams.get("status");
        const filtered = workers.filter(
          (w) =>
            (!scopeFilter || w.scopeKey === scopeFilter) &&
            (!statusFilter || w.status === statusFilter),
        );
        sendJson(200, {
          workers: filtered,
          count: filtered.length,
          activeWorkerCount: workers.filter((w) => w.status === "running").length,
          maxConcurrentWorkers: 3,
        });
        return;
      }

      const getWorkerMatch = /^\/api\/world\/runtime\/workers\/([^/]+)$/.exec(pathname);
      if (method === "GET" && getWorkerMatch) {
        const sid = decodeURIComponent(getWorkerMatch[1]!);
        const found = workers.find((w) => w.sessionId === sid) ?? null;
        if (!found) {
          sendJson(404, { error: { code: "world_worker_not_found", message: `未找到 Worker：${sid}` } });
          return;
        }
        sendJson(200, { worker: found });
        return;
      }

      // ---- Round 18 endpoints: stop, relay, ask, sessions ----
      if (method === "POST" && pathname === "/api/world/runtime/stop") {
        const body = (parsedBody ?? {}) as {
          scopeKey: string;
          sessionId?: string;
          reason?: string;
        };
        sendJson(200, {
          ok: true,
          scopeKey: body.scopeKey,
          sessionId: body.sessionId ?? "sess_alpha",
          aborted: true,
          clearedQueued: 2,
          summary: body.reason
            ? `已中止当前轮次（原因：${body.reason}），上下文已完整保留。`
            : "已中止当前轮次，上下文已完整保留。",
        });
        return;
      }

      if (method === "POST" && pathname === "/api/world/runtime/relay") {
        const body = (parsedBody ?? {}) as {
          fromScopeKey: string;
          toScopeKey: string;
          force?: boolean;
        };
        sendJson(200, {
          ok: true,
          fromScopeKey: body.fromScopeKey,
          toScopeKey: body.toScopeKey,
          sessionId: "sess_dm_relayed",
          removedBindingNames: body.force ? ["bind_dm_src", "bind_grp_prev"] : ["bind_dm_src"],
          createdBindingName: "bind_grp_relayed",
          notifiedScopes: [
            { scopeKey: body.fromScopeKey, delivered: true },
            { scopeKey: body.toScopeKey, delivered: true },
          ],
          summary: `已将会话 sess_dm_relayed 从 ${body.fromScopeKey} 接力搬迁至 ${body.toScopeKey}${body.force ? "（已强制覆盖旧绑定）" : ""}`,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/world/runtime/ask") {
        const body = (parsedBody ?? {}) as {
          scopeKey: string;
          sessionId?: string;
          question: string;
          options: Array<{ id: string; label: string; description?: string }>;
          timeoutSec?: number;
        };
        const isButtons =
          body.scopeKey.startsWith("telegram/") || body.scopeKey.startsWith("discord/");
        const renderMode = isButtons ? "buttons" : "text";
        sendJson(200, {
          question: {
            id: "q_cli_1",
            scopeKey: body.scopeKey,
            ...(body.sessionId ? { sessionId: body.sessionId } : {}),
            question: body.question,
            options: body.options,
            status: "pending",
            messageId: "msg_ask_1",
            renderMode,
            expiresAt: "2026-12-20T06:00:00.000Z",
            createdAt: "2026-12-20T05:50:00.000Z",
            updatedAt: "2026-12-20T05:50:00.000Z",
          },
          delivery: {
            delivered: true,
            renderMode,
            messageId: "msg_ask_1",
          },
        });
        return;
      }

      if (method === "GET" && pathname === "/api/world/runtime/sessions") {
        const account = urlObj.searchParams.get("account");
        const allSessions = [
          {
            scopeKey: "qq/bot-qq/group/10001",
            platform: "qq",
            botId: "bot-qq",
            chatLabel: "研发群",
            sessionId: "sess_alpha",
            on: "mention",
            back: "reply",
            activeTurn: true,
          },
          {
            scopeKey: "github/12345/repo/octocat/penguin/pr/43",
            platform: "github",
            botId: "12345",
            chatLabel: "octocat/penguin #43 (PR)",
            sessionId: "sess_worker_43",
            on: "all",
            back: "reply",
            isPassThrough: true,
            activeTurn: true,
            workerStatus: "running",
            workerBranch: "fix/pr-43",
            prUrl: "https://github.com/octocat/penguin/pull/43",
          },
        ];
        const filtered = account
          ? allSessions.filter((s) => account.includes(s.platform) || s.botId === account)
          : allSessions;
        sendJson(200, {
          sessions: filtered,
          activeWorkerCount: 1,
          maxConcurrentWorkers: 3,
          queuedDispatchCount: 2,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/world/runtime/handover") {
        const body = (parsedBody ?? {}) as {
          action?: string;
          release?: boolean;
          scopeKey: string;
          sessionId?: string;
          title?: string;
          prompt?: string;
          repoPath?: string;
          branch?: string;
          notifyScopeKey?: string;
          cleanupWorktree?: boolean;
          forceNew?: boolean;
        };
        if (body.release || body.action === "release") {
          const existing = bindings.find((b) => b.scopeKey === body.scopeKey);
          bindings = bindings.filter((b) => b.scopeKey !== body.scopeKey);
          workers = workers.map((w) =>
            w.scopeKey === body.scopeKey && w.status === "running"
              ? { ...w, status: "completed" as const }
              : w,
          );
          sendJson(200, {
            ok: true,
            action: "release",
            scopeKey: body.scopeKey,
            removedBindingName: existing?.name ?? "pt-pr-43",
            fallbackSessionId: "sess_router_1",
            summary: body.cleanupWorktree
              ? "已释放精确直通并清理 Worktree，自动回落至账号默认 Router"
              : "已释放精确直通，自动回落至账号默认 Router",
          });
          return;
        }
        const activeWorkers = workers.filter((w) => w.status === "running");
        const existingRunning = activeWorkers.find((w) => w.scopeKey === body.scopeKey);
        if (existingRunning && !body.forceNew) {
          sendJson(200, {
            ok: true,
            action: "handover",
            scopeKey: body.scopeKey,
            isPassThrough: true,
            reusedExisting: true,
            code: "worker_already_running",
            binding: bindings.find((b) => b.scopeKey === body.scopeKey) ?? null,
            workerRun: existingRunning,
            activeWorkerCount: activeWorkers.length,
            maxConcurrentWorkers: 3,
            activeWorkers,
            summary: `目标空间已有运行中 Worker（${existingRunning.sessionId}），已复用现有任务。`,
          });
          return;
        }
        if (body.scopeKey.endsWith("/pr/429") || activeWorkers.length >= 3) {
          const mockActive =
            activeWorkers.length > 0
              ? activeWorkers
              : [
                  {
                    sessionId: "sess_worker_cap_1",
                    scopeKey: "github/12345/repo/octocat/penguin/pr/101",
                    branch: "fix/pr-101",
                    status: "running" as const,
                    startedAt: "2026-12-20T00:00:00Z",
                    updatedAt: "2026-12-20T00:01:00Z",
                  },
                  {
                    sessionId: "sess_worker_cap_2",
                    scopeKey: "github/12345/repo/octocat/penguin/pr/102",
                    branch: "fix/pr-102",
                    status: "running" as const,
                    startedAt: "2026-12-20T00:02:00Z",
                    updatedAt: "2026-12-20T00:03:00Z",
                  },
                  {
                    sessionId: "sess_worker_cap_3",
                    scopeKey: "github/12345/repo/octocat/penguin/pr/103",
                    branch: "fix/pr-103",
                    status: "running" as const,
                    startedAt: "2026-12-20T00:04:00Z",
                    updatedAt: "2026-12-20T00:05:00Z",
                  },
                ];
          sendJson(429, {
            ok: false,
            action: "handover",
            scopeKey: body.scopeKey,
            code: "worker_concurrency_limit",
            reason: "并发 Worker 数量已达上限（3 / 3），请等待现有任务完成或释放。",
            activeWorkerCount: mockActive.length,
            maxConcurrentWorkers: 3,
            activeWorkers: mockActive,
          });
          return;
        }
        const workerSessionId =
          body.sessionId ?? (body.forceNew ? "sess_worker_43_new" : "sess_worker_43");
        const ptBinding: MockBinding = {
          name: "pt-pr-43",
          scopeKey: body.scopeKey,
          sessionId: workerSessionId,
          botId: "12345",
          platform: "github",
          chatKind: "group",
          chatLabel: body.title ?? "PR #43",
          on: "all",
          observe: false,
          back: "reply",
          emit: "final",
          split: false,
          markdown: true,
          retainHistory: false,
          isPassThrough: true,
          enabled: true,
          createdAt: "2026-12-19T12:00:00Z",
          updatedAt: "2026-12-19T12:00:00Z",
        };
        bindings.push(ptBinding);
        const workerRun = {
          sessionId: workerSessionId,
          scopeKey: body.scopeKey,
          ...(body.notifyScopeKey ? { notifyScopeKey: body.notifyScopeKey } : {}),
          ...(body.repoPath ? { repoPath: body.repoPath, worktreePath: `${body.repoPath}/.worktrees/${body.branch ?? "worker"}` } : {}),
          ...(body.branch ? { branch: body.branch } : {}),
          ...(body.prompt ? { promptPreview: body.prompt.slice(0, 120) } : {}),
          status: "running" as const,
          summary: "Worker 已启动并接管目标空间",
          prUrl: "https://github.com/octocat/penguin/pull/43",
          startedAt: "2026-12-19T12:00:00Z",
          updatedAt: "2026-12-19T12:01:00Z",
        };
        workers = [...workers.filter((w) => w.sessionId !== workerRun.sessionId), workerRun];
        sendJson(200, {
          ok: true,
          action: "handover",
          scopeKey: body.scopeKey,
          isPassThrough: true,
          binding: ptBinding,
          workerRun,
          summary: "已将精确 Scope 直通接管给 Worker Session",
        });
        return;
      }

      sendJson(404, { error: { code: "not_found", message: "未找到接口" } });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  beforeEach(() => {
    resetServerState();
  });

  it("executes `status` and `status --json` against GET /api/world/runtime/status", async () => {
    const human = await runBuffered(["--server", baseUrl, "status"]);
    expect(human.code).toBe(0);
    expect(human.err).toBe("");
    expect(human.out).toContain("在线");
    expect(human.out).toContain("qq/bot-qq");
    expect(human.out).toContain("PenguinQQBot");

    const jsonRes = await runBuffered(["--server", baseUrl, "status", "--json"]);
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.err).toBe("");
    const parsed = JSON.parse(jsonRes.out) as { online: boolean; inboundCount: number };
    expect(parsed.online).toBe(true);
    expect(parsed.inboundCount).toBe(12);
    expect(requests[0]?.method).toBe("GET");
    expect(requests[0]?.url).toBe("/api/world/runtime/status");
  });

  it("executes `ls`, `ls --json`, `ls <scopeKey>`, and `ls <scopeKey> --json` with capabilityMatrix", async () => {
    const listHuman = await runBuffered(["--server", baseUrl, "ls"]);
    expect(listHuman.code).toBe(0);
    expect(listHuman.err).toBe("");
    expect(listHuman.out).toContain("QQ 助手");
    expect(listHuman.out).toContain("qq/bot-qq/group/10001");
    expect(listHuman.out).toContain("telegram/tg1/group/-100123/topic/42");

    const listJson = await runBuffered(["--server", baseUrl, "ls", "--json"]);
    expect(listJson.code).toBe(0);
    const overview = JSON.parse(listJson.out) as { bots: unknown[]; scopes: unknown[] };
    expect(overview.bots).toHaveLength(1);
    expect(overview.scopes).toHaveLength(2);

    const detailHuman = await runBuffered(["--server", baseUrl, "ls", "qq/bot-qq/group/10001"]);
    expect(detailHuman.code).toBe(0);
    expect(detailHuman.err).toBe("");
    expect(detailHuman.out).toContain("研发群");
    expect(detailHuman.out).toContain("能力矩阵");
    expect(detailHuman.out).toContain("✅ 被动回复消息");
    expect(detailHuman.out).toContain("🔒 全量群聊观察");
    expect(detailHuman.out).toContain("⛔ 群内主动发言");
    expect(detailHuman.out).toContain("--observe");

    const detailJson = await runBuffered([
      "--server",
      baseUrl,
      "ls",
      "qq/bot-qq/group/10001",
      "--json",
    ]);
    expect(detailJson.code).toBe(0);
    const scope = JSON.parse(detailJson.out) as {
      scopeKey: string;
      capabilityMatrix: Array<{ key: string }>;
    };
    expect(scope.scopeKey).toBe("qq/bot-qq/group/10001");
    expect(scope.capabilityMatrix).toHaveLength(3);

    const missing = await runBuffered(["--server", baseUrl, "ls", "qq/bot-qq/group/not-found"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("未找到");
  });

  it("executes `history <scopeKey> --limit N` for both remote (`平台远端`) and local (`本机记录`) sources", async () => {
    const remoteRes = await runBuffered([
      "--server",
      baseUrl,
      "history",
      "telegram/tg1/group/-100123/topic/42",
      "--limit",
      "15",
    ]);
    expect(remoteRes.code).toBe(0);
    expect(remoteRes.err).toBe("");
    expect(remoteRes.out).toContain("平台远端");
    expect(remoteRes.out).toContain("请问今晚几点发布？");
    expect(requests[0]?.url).toBe(
      `/api/world/scopes/${encodeURIComponent("telegram/tg1/group/-100123/topic/42")}/messages?limit=15`,
    );

    const localRes = await runBuffered([
      "--server",
      baseUrl,
      "history",
      "qq/bot-qq/group/10001",
      "--limit",
      "10",
    ]);
    expect(localRes.code).toBe(0);
    expect(localRes.out).toContain("本机记录");
    expect(localRes.out).toContain("@机器人 看下构建状态");
    expect(localRes.out).toContain("report.log");

    const jsonRes = await runBuffered([
      "--server",
      baseUrl,
      "history",
      "qq/bot-qq/group/10001",
      "--json",
    ]);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.out) as { source: string; count: number };
    expect(parsed.source).toBe("local_db");
    expect(parsed.count).toBe(2);
  });

  it("supports live bidirectional `binding ls`, `binding set`, `binding rm` and `hook` aliases", async () => {
    // 1. Initial `binding ls` & `hook ls`
    const ls1 = await runBuffered(["--server", baseUrl, "binding", "ls"]);
    expect(ls1.code).toBe(0);
    expect(ls1.out).toContain("qq-dev-group");
    expect(ls1.out).toContain("sess_alpha");

    const hookLsJson = await runBuffered(["--server", baseUrl, "hook", "ls", "--json"]);
    expect(hookLsJson.code).toBe(0);
    const parsedLs1 = JSON.parse(hookLsJson.out) as { bindings: MockBinding[]; count: number };
    expect(parsedLs1.count).toBe(1);
    expect(parsedLs1.bindings[0]?.name).toBe("qq-dev-group");

    // 2. `binding set` with auto-derived platform/botId/chatKind/topic from scopeKey
    const setAuto = await runBuffered([
      "--server",
      baseUrl,
      "binding",
      "set",
      "--scope",
      "telegram/tg-bot/group/-100999/topic/7",
      "--session",
      "sess_ops",
      "--name",
      "tg-ops",
      "--on",
      "all",
      "--back",
      "send",
      "--emit",
      "each",
      "--observe",
      "--split",
      "--markdown",
      "--retain-history",
      "--json",
    ]);
    expect(setAuto.code).toBe(0);
    expect(setAuto.err).toBe("");
    const postReq = requests.find((r) => r.method === "POST" && r.url === "/api/world/bindings");
    expect(postReq?.body).toEqual({
      scopeKey: "telegram/tg-bot/group/-100999/topic/7",
      sessionId: "sess_ops",
      name: "tg-ops",
      platform: "telegram",
      botId: "tg-bot",
      chatKind: "group",
      chatLabel: "-100999",
      topicLabel: "7",
      on: "all",
      back: "send",
      emit: "each",
      observe: true,
      split: true,
      markdown: true,
      retainHistory: true,
    });

    // 3. `hook set` with explicit platform/bot/chat-kind/chat-label overrides
    const setExplicit = await runBuffered([
      "--server",
      baseUrl,
      "hook",
      "set",
      "--scope",
      "custom/scope/1",
      "--session",
      "sess_dm",
      "--name",
      "feishu-dm",
      "--platform",
      "feishu",
      "--bot",
      "fs-main",
      "--chat-kind",
      "private",
      "--chat-label",
      "老板私聊",
      "--topic",
      "日报",
      "--on",
      "mention",
      "--back",
      "reply",
    ]);
    expect(setExplicit.code).toBe(0);
    expect(setExplicit.out).toContain("已保存空间挂载规则：feishu-dm");
    expect(setExplicit.out).toContain("私聊");
    expect(setExplicit.out).toContain("老板私聊");

    // 4. Verify live reflection in `binding ls --json`
    const ls2 = await runBuffered(["--server", baseUrl, "binding", "ls", "--json"]);
    expect(ls2.code).toBe(0);
    const parsedLs2 = JSON.parse(ls2.out) as { bindings: MockBinding[]; count: number };
    expect(parsedLs2.count).toBe(3);
    expect(parsedLs2.bindings.map((b) => b.name)).toEqual(["qq-dev-group", "tg-ops", "feishu-dm"]);

    // 5. `binding rm` and `hook rm`
    const rm1 = await runBuffered(["--server", baseUrl, "binding", "rm", "tg-ops", "--json"]);
    expect(rm1.code).toBe(0);
    expect(JSON.parse(rm1.out)).toEqual({ ok: true, name: "tg-ops" });

    const rm2 = await runBuffered(["--server", baseUrl, "hook", "rm", "feishu-dm"]);
    expect(rm2.code).toBe(0);
    expect(rm2.out).toContain("已删除空间挂载规则：feishu-dm");

    // 6. Verify deleted bindings are gone
    const ls3 = await runBuffered(["--server", baseUrl, "binding", "ls", "--json"]);
    expect(ls3.code).toBe(0);
    expect((JSON.parse(ls3.out) as { count: number }).count).toBe(1);
  });

  it("executes `explain` and `explain --json` against POST /api/world/runtime/explain", async () => {
    const res = await runBuffered([
      "--server",
      baseUrl,
      "explain",
      "--preset",
      "mention_group",
      "--scope",
      "qq/bot-qq/group/10001",
      "--text",
      "@机器人 帮我总结今天进度",
      "--mention",
    ]);
    expect(res.code).toBe(0);
    expect(res.err).toBe("");
    expect(res.out).toContain("路由预演结果（无副作用）");
    expect(res.out).toContain("[匹配] qq-dev-group");
    expect(res.out).toContain("✅ reply");
    expect(res.out).toContain("⛔ send");

    const explainReq = requests.find((r) => r.url === "/api/world/runtime/explain");
    expect(explainReq?.method).toBe("POST");
    expect(explainReq?.body).toEqual({
      preset: "mention_group",
      scopeKey: "qq/bot-qq/group/10001",
      text: "@机器人 帮我总结今天进度",
      mentioned: true,
    });

    const jsonRes = await runBuffered([
      "--server",
      baseUrl,
      "explain",
      "--preset",
      "plain_group",
      "--json",
    ]);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.out) as {
      sideEffects: boolean;
      matches: Array<{ decision: string }>;
    };
    expect(parsed.sideEffects).toBe(false);
    expect(parsed.matches[0]?.decision).toBe("skipped");
  });

  it("sends Bearer Authorization or Cookie headers from --token / PENGUIN_AUTH_TOKEN and works via PENGUIN_SERVER_URL", async () => {
    const bearerSecret = "super_secret_bearer_token_999";
    const r1 = await runBuffered([
      "--server",
      baseUrl,
      "--token",
      bearerSecret,
      "status",
      "--json",
    ]);
    expect(r1.code).toBe(0);
    expect(requests[0]?.headers.authorization).toBe(`Bearer ${bearerSecret}`);
    expect(requests[0]?.headers.cookie).toBeUndefined();
    expect(r1.out).not.toContain(bearerSecret);
    expect(r1.err).not.toContain(bearerSecret);

    const cookieSecret = "penguin_session=secret_cookie_val_888";
    const r2 = await runBuffered(["status", "--json"], {
      PENGUIN_SERVER_URL: `${baseUrl}/`,
      PENGUIN_AUTH_TOKEN: cookieSecret,
    });
    expect(r2.code).toBe(0);
    expect(requests[1]?.headers.cookie).toBe(cookieSecret);
    expect(requests[1]?.headers.authorization).toBeUndefined();
    expect(r2.out).not.toContain(cookieSecret);
    expect(r2.err).not.toContain(cookieSecret);
  });

  it("works end-to-end via top-level `cli(['world', '--server', url, ...])`", async () => {
    const { out, err, result } = await captureIo(() =>
      cli(["world", "--server", baseUrl, "status", "--json"]),
    );
    expect(result).toBe(0);
    expect(err).toBe("");
    const parsed = JSON.parse(out) as { online: boolean };
    expect(parsed.online).toBe(true);
  });

  it("handles HTTP errors cleanly in Chinese without leaking tokens or secrets", async () => {
    const leakedToken = "tok_never_print_this_secret_12345";

    // 401 auth error (even if mock server echoes the token!)
    nextErrorStatus = {
      status: 401,
      body: { error: { code: "unauthorized", message: `令牌无效: ${leakedToken}` } },
    };
    const r401 = await runBuffered(["--server", baseUrl, "--token", leakedToken, "status"]);
    expect(r401.code).toBe(1);
    expect(r401.out).toBe("");
    expect(r401.err).toContain("鉴权失败");
    expect(r401.err).toContain("HTTP 401");
    expect(r401.err).not.toContain(leakedToken);

    // 404 deleting nonexistent binding
    const r404 = await runBuffered(["--server", baseUrl, "binding", "rm", "does-not-exist"]);
    expect(r404.code).toBe(1);
    expect(r404.err).toContain("资源不存在");
    expect(r404.err).toContain("HTTP 404");

    // 422 incompatible binding
    const r422 = await runBuffered([
      "--server",
      baseUrl,
      "binding",
      "set",
      "--scope",
      "board/b1/group/g1",
      "--session",
      "sess_1",
    ]);
    expect(r422.code).toBe(1);
    expect(r422.err).toContain("规则不兼容");
    expect(r422.err).toContain("HTTP 422");

    // Invalid URL & missing required arguments
    const rBadUrl = await runBuffered(["--server", "ftp://invalid", "status"]);
    expect(rBadUrl.code).toBe(1);
    expect(rBadUrl.err).toContain("协议不支持");

    const rMissingScope = await runBuffered(["--server", baseUrl, "binding", "set", "--session", "s1"]);
    expect(rMissingScope.code).toBe(1);
    expect(rMissingScope.err).toContain("--scope");

    const rBadLimit = await runBuffered([
      "--server",
      baseUrl,
      "history",
      "qq/bot-qq/group/10001",
      "--limit",
      "0",
    ]);
    expect(rBadLimit.code).toBe(1);
    expect(rBadLimit.err).toContain("--limit");

    const rUnknown = await runBuffered(["--server", baseUrl, "nonexistent-subcmd"]);
    expect(rUnknown.code).toBe(1);
    expect(rUnknown.err).toContain("不支持子命令");
  });

  it("supports Round 10 live commands: call send/action, controllers ls/grant/revoke, security get/set, approvals ls/approve/reject, binding proactive/broadcast flags, and --cookie auth", async () => {
    // 1. `call send` (allowed + blocked) with --cookie auth
    const sendOk = await runBuffered([
      "--server",
      baseUrl,
      "--cookie",
      "penguin_session=secret_cookie_xyz",
      "call",
      "send",
      "qq/bot-qq/group/10001",
      "--text",
      "终端主动发送测试",
      "--markdown",
    ]);
    expect(sendOk.code).toBe(0);
    expect(sendOk.out).toContain("已发送消息");
    expect(sendOk.out).toContain("out_cli_1");
    expect(requests.at(-1)?.headers.cookie).toBe("penguin_session=secret_cookie_xyz");

    const sendDenied = await runBuffered([
      "--server",
      baseUrl,
      "call",
      "send",
      "qq/bot-qq/group/blocked",
      "--text",
      "被拦截",
    ]);
    expect(sendDenied.code).toBe(1);
    expect(sendDenied.err).toContain("proactive_tool_disabled");

    // 2. `call qq.group.state`
    const actOk = await runBuffered([
      "--server",
      baseUrl,
      "call",
      "qq.group.state",
      "qq/bot-qq/group/10001",
    ]);
    expect(actOk.code).toBe(0);
    expect(actOk.out).toContain("qq.group.state");
    expect(actOk.out).toContain("allow_proactive_msg");

    // 3. `controllers ls` -> `grant` -> `revoke`
    const ctrlBefore = await runBuffered(["--server", baseUrl, "controllers", "ls", "qq-main"]);
    expect(ctrlBefore.code).toBe(0);
    expect(ctrlBefore.out).toContain("Helian Nuits");

    const ctrlGrant = await runBuffered([
      "--server",
      baseUrl,
      "controllers",
      "grant",
      "qq-main",
      "u_owner_1",
      "--label",
      "Helian Nuits",
      "--chat",
      "研发群",
    ]);
    expect(ctrlGrant.code).toBe(0);
    expect(ctrlGrant.out).toContain("可信主人");

    const ctrlRevoke = await runBuffered([
      "--server",
      baseUrl,
      "controllers",
      "revoke",
      "qq-main",
      "u_owner_1",
    ]);
    expect(ctrlRevoke.code).toBe(0);
    expect(ctrlRevoke.out).toContain("已撤销");

    // 4. `security get` & `security set`
    const secGet = await runBuffered(["--server", baseUrl, "security", "get", "qq-main"]);
    expect(secGet.code).toBe(0);
    expect(secGet.out).toContain("chat_only");

    const secSet = await runBuffered([
      "--server",
      baseUrl,
      "security",
      "set",
      "qq-main",
      "--policy",
      "workspace_readonly",
    ]);
    expect(secSet.code).toBe(0);
    expect(secSet.out).toContain("workspace_readonly");

    // 5. `approvals ls` & `approvals approve` (with per-group deliveryResults!)
    const aprLs = await runBuffered(["--server", baseUrl, "approvals", "ls", "--status", "pending"]);
    expect(aprLs.code).toBe(0);
    expect(aprLs.out).toContain("apr_cli_1");

    const aprApprove = await runBuffered([
      "--server",
      baseUrl,
      "approvals",
      "approve",
      "apr_cli_1",
      "--version",
      "1",
      "--note",
      "CLI 确认",
    ]);
    expect(aprApprove.code).toBe(0);
    expect(aprApprove.out).toContain("sess_shared_cli_99");
    expect(aprApprove.out).toContain("✅ 已通知「5人」");
    expect(aprApprove.out).toContain("⚠️ 未发进群通知「4人」");

    // 6. `binding set` supports `--no-allow-proactive-tool` & `--sync-desktop-output`
    const bindRes = await runBuffered([
      "--server",
      baseUrl,
      "binding",
      "set",
      "--name",
      "qq-flags-test",
      "--scope",
      "qq/bot-qq/group/20002",
      "--session",
      "sess_flags",
      "--no-allow-proactive-tool",
      "--sync-desktop-output",
      "--json",
    ]);
    expect(bindRes.code).toBe(0);
    const lastBindBody = requests.at(-1)?.body as Record<string, unknown>;
    expect(lastBindBody.allowProactiveTool).toBe(false);
    expect(lastBindBody.syncDesktopOutput).toBe(true);
  });

  it("supports Round 13 GitHub scope derivation and `call send --image / --file` with optional --text & path validation", async () => {
    expect(deriveScopeParts("github/12345/repo/octocat/penguin/pr/42")).toEqual({
      platform: "github",
      botId: "12345",
      chatKind: "group",
      chatLabel: "octocat/penguin",
      topicLabel: "#42",
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "world-cli-r13-"));
    try {
      const imgFile = path.join(tmpDir, "shot.png");
      const docFile = path.join(tmpDir, "spec.md");
      fs.writeFileSync(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      fs.writeFileSync(docFile, "# Spec", "utf8");

      // 1. Send image + file WITHOUT --text (optional text when attachments present)
      const sendMedia = await runBuffered([
        "--server",
        baseUrl,
        "call",
        "send",
        "qq/bot-qq/group/10001",
        "--image",
        imgFile,
        "--file",
        docFile,
      ]);
      expect(sendMedia.code).toBe(0);
      expect(sendMedia.out).toContain("已发送消息");
      const sentBody = requests.at(-1)?.body as {
        scopeKey: string;
        text: string;
        attachments?: Array<{ kind: string; filePath: string; fileName: string }>;
      };
      expect(sentBody.scopeKey).toBe("qq/bot-qq/group/10001");
      expect(sentBody.text).toBe("");
      expect(sentBody.attachments).toEqual([
        { kind: "image", filePath: imgFile, fileName: "shot.png" },
        { kind: "file", filePath: docFile, fileName: "spec.md" },
      ]);

      // 2. Non-existent local file path is rejected cleanly before HTTP call
      const missingRes = await runBuffered([
        "--server",
        baseUrl,
        "call",
        "send",
        "qq/bot-qq/group/10001",
        "--image",
        path.join(tmpDir, "does-not-exist.png"),
      ]);
      expect(missingRes.code).toBe(1);
      expect(missingRes.err).toContain("图片路径不存在");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports Round 14 GitHub/Discord actions in `call`, repo-level issue creation, discussion scope derivation, and updated --help examples", async () => {
    expect(deriveScopeParts("github/12345/repo/octocat/penguin/discussion/9")).toEqual({
      platform: "github",
      botId: "12345",
      chatKind: "group",
      chatLabel: "octocat/penguin",
      topicLabel: "Discussion #9",
    });

    const helpRes = await runBuffered(["--server", baseUrl, "--help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.out).toContain("github.pr.files");
    expect(helpRes.out).toContain("github.pr.checks");
    expect(helpRes.out).toContain("discord.commands.sync");

    const callHelp = await runBuffered(["--server", baseUrl, "call", "--help"]);
    expect(callHelp.code).toBe(0);
    expect(callHelp.out).toContain("github.pr.files");
    expect(callHelp.out).toContain("github.pr.checks");
    expect(callHelp.out).toContain("github.issue.create");
    expect(callHelp.out).toContain("discord.commands.sync");

    const filesRes = await runBuffered([
      "--server",
      baseUrl,
      "call",
      "github.pr.files",
      "github/12345/repo/octocat/penguin/pr/42",
    ]);
    expect(filesRes.code).toBe(0);
    expect(filesRes.out).toContain("变更文件（2 个）");
    expect(filesRes.out).toContain("src/auth.ts [modified] (+24/-6)");

    const checksRes = await runBuffered([
      "--server",
      baseUrl,
      "call",
      "github.pr.checks",
      "github/12345/repo/octocat/penguin/pr/42",
    ]);
    expect(checksRes.code).toBe(0);
    expect(checksRes.out).toContain("总体检查状态：success");
    expect(checksRes.out).toContain("vitest: success");

    const issueRes = await runBuffered([
      "--server",
      baseUrl,
      "call",
      "github.issue.create",
      "github/12345/repo/octocat/penguin",
      "--args",
      '{"title":"Fix bug","body":"Details"}',
    ]);
    expect(issueRes.code).toBe(0);
    expect(issueRes.out).toContain("新 Issue 编号：#108");
    expect(issueRes.out).toContain("github/12345/repo/octocat/penguin/issue/108");

    const syncRes = await runBuffered([
      "--server",
      baseUrl,
      "call",
      "discord.commands.sync",
      "discord/dc1/group/800099",
    ]);
    expect(syncRes.code).toBe(0);
    expect(syncRes.out).toContain("注册范围：guild (Guild: 700099)");
    expect(syncRes.out).toContain("/new、/status、/share");
  });

  it("supports Round 15 CLI commands: cursor ls/get/set/rm, auth status/start/set/owners/claim-owner (zero secret echo), guide, handover, call reply --to, history --since-seq, and Pass-Through binding marker", async () => {
    // 0. --help lists all new Round 15 commands
    const helpRes = await runBuffered(["--server", baseUrl, "--help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.out).toContain("auth status");
    expect(helpRes.out).toContain("cursor ls");
    expect(helpRes.out).toContain("guide [topic]");
    expect(helpRes.out).toContain("handover <scopeKey>");
    expect(helpRes.out).toContain("call reply <scopeKey> --to");

    // 1. cursor set / get / ls / rm
    const curSet = await runBuffered([
      "--server",
      baseUrl,
      "cursor",
      "set",
      "watcher-3m",
      "qq/bot-qq/group/10001",
      "--seq",
      "2",
      "--meta",
      '{"note":"ok"}',
    ]);
    expect(curSet.code).toBe(0);
    expect(curSet.out).toContain("已更新游标");
    expect(curSet.out).toContain("seq=2");
    expect(requests.at(-1)?.method).toBe("PUT");
    expect(requests.at(-1)?.url).toBe("/api/world/cursors");

    const curGet = await runBuffered([
      "--server",
      baseUrl,
      "cursor",
      "get",
      "watcher-3m",
      "qq/bot-qq/group/10001",
    ]);
    expect(curGet.code).toBe(0);
    expect(curGet.out).toContain("当前 seq：2");

    const curLs = await runBuffered([
      "--server",
      baseUrl,
      "cursor",
      "ls",
      "--consumer",
      "watcher-3m",
      "--json",
    ]);
    expect(curLs.code).toBe(0);
    const curLsParsed = JSON.parse(curLs.out) as { count: number; cursors: Array<{ cursorSeq: number }> };
    expect(curLsParsed.count).toBe(1);
    expect(curLsParsed.cursors[0]?.cursorSeq).toBe(2);

    const curRm = await runBuffered([
      "--server",
      baseUrl,
      "cursor",
      "rm",
      "watcher-3m",
      "qq/bot-qq/group/10001",
    ]);
    expect(curRm.code).toBe(0);
    expect(curRm.out).toContain("已删除游标");

    // 2. auth status / start / set (ZERO secret echo!) / owners / claim-owner
    const authStatus = await runBuffered(["--server", baseUrl, "auth", "status"]);
    expect(authStatus.code).toBe(0);
    expect(authStatus.out).toContain("PenguinQQBot");
    expect(authStatus.out).toContain("待首消息认主：1");

    const authStart = await runBuffered(["--server", baseUrl, "auth", "start", "telegram"]);
    expect(authStart.code).toBe(0);
    expect(authStart.out).toContain("接入 telegram 机器人");
    expect(authStart.out).toContain("严禁");

    // Verify global --token AND bot --token both work cleanly AND NEVER leak either secret to stdout/stderr!
    const serverSecret = "SERVER_BEARER_SUPER_SECRET_111";
    const tgBotToken = "999888:AAH_TELEGRAM_BOT_SECRET_NEVER_ECHO";
    const authSetTg = await runBuffered([
      "--server",
      baseUrl,
      "--token",
      serverSecret,
      "auth",
      "set",
      "telegram",
      "--token",
      tgBotToken,
      "--label",
      "随身助手",
      "--granularity",
      "per_account",
    ]);
    expect(authSetTg.code).toBe(0);
    expect(authSetTg.out).toContain("已保存 telegram 机器人账号");
    expect(authSetTg.out).toContain("per_account");
    expect(authSetTg.out).not.toContain(serverSecret);
    expect(authSetTg.out).not.toContain(tgBotToken);
    expect(authSetTg.err).not.toContain(serverSecret);
    expect(authSetTg.err).not.toContain(tgBotToken);
    const tgReq = requests.at(-1)!;
    expect(tgReq.headers.authorization).toBe(`Bearer ${serverSecret}`);
    expect((tgReq.body as { credentials?: { token?: string } }).credentials?.token).toBe(tgBotToken);

    const feishuSecret = "FEISHU_APP_SECRET_NEVER_ECHO_777";
    const authSetFeishuJson = await runBuffered([
      "--server",
      baseUrl,
      "auth",
      "set",
      "feishu",
      "--app-id",
      "cli_fs_1",
      "--app-secret",
      feishuSecret,
      "--json",
    ]);
    expect(authSetFeishuJson.code).toBe(0);
    expect(authSetFeishuJson.out).not.toContain(feishuSecret);
    expect(authSetFeishuJson.err).not.toContain(feishuSecret);

    const authOwners = await runBuffered(["--server", baseUrl, "auth", "owners"]);
    expect(authOwners.code).toBe(0);
    expect(authOwners.out).toContain("u_first_1");
    expect(authOwners.out).toContain("claim-owner telegram tg1 u_first_1");

    const authClaim = await runBuffered([
      "--server",
      baseUrl,
      "auth",
      "claim-owner",
      "telegram",
      "tg1",
      "u_first_1",
      "--label",
      "Simon",
    ]);
    expect(authClaim.code).toBe(0);
    expect(authClaim.out).toContain("已完成首消息认主");
    expect(authClaim.out).toContain("sess_owner_dm");

    const authClaimNoBind = await runBuffered([
      "--server",
      baseUrl,
      "auth",
      "claim-owner",
      "telegram",
      "tg1",
      "u_first_1",
      "--no-bind",
      "--json",
    ]);
    expect(authClaimNoBind.code).toBe(0);
    expect((requests.at(-1)?.body as { bindPrivateChat?: boolean }).bindPrivateChat).toBe(false);

    // 3. guide (live + 404 local fallback)
    const guideLive = await runBuffered(["--server", baseUrl, "guide", "router_worker"]);
    expect(guideLive.code).toBe(0);
    expect(guideLive.out).toContain("Router-Worker");

    guideDisabled = true;
    const guideFallback = await runBuffered(["--server", baseUrl, "guide", "group_timing"]);
    expect(guideFallback.code).toBe(0);
    expect(guideFallback.out).toContain("群聊自定义有状态回复时机");
    guideDisabled = false;

    // 4. handover + binding ls Pass-Through marker + handover --release
    const hoRes = await runBuffered([
      "--server",
      baseUrl,
      "handover",
      "github/12345/repo/octocat/penguin/pr/43",
      "--session",
      "sess_worker_43",
      "--title",
      "PR #43",
    ]);
    expect(hoRes.code).toBe(0);
    expect(hoRes.out).toContain("精确直通接管");
    expect(hoRes.out).toContain("sess_worker_43");

    const bindLs = await runBuffered(["--server", baseUrl, "binding", "ls"]);
    expect(bindLs.code).toBe(0);
    expect(bindLs.out).toContain("[直通 Pass-Through]");

    const relRes = await runBuffered([
      "--server",
      baseUrl,
      "handover",
      "github/12345/repo/octocat/penguin/pr/43",
      "--release",
    ]);
    expect(relRes.code).toBe(0);
    expect(relRes.out).toContain("已释放精确直通绑定");
    expect(relRes.out).toContain("sess_router_1");

    // 5. call reply --to <eventId>
    const replyRes = await runBuffered([
      "--server",
      baseUrl,
      "call",
      "reply",
      "qq/bot-qq/group/10001",
      "--to",
      "ev_question_12",
      "--text",
      "显式原路回复测试",
      "--no-markdown",
    ]);
    expect(replyRes.code).toBe(0);
    expect(replyRes.out).toContain("已原路引用回复");
    expect(replyRes.out).toContain("ev_question_12");
    expect(requests.at(-1)?.body).toEqual({
      scopeKey: "qq/bot-qq/group/10001",
      text: "显式原路回复测试",
      replyToMessageId: "ev_question_12",
      markdown: false,
    });

    // 6. history --since-seq / --before-seq + latestSeq display
    const histInc = await runBuffered([
      "--server",
      baseUrl,
      "history",
      "qq/bot-qq/group/10001",
      "--since-seq",
      "2",
    ]);
    expect(histInc.code).toBe(0);
    expect(histInc.out).toContain("最新 seq：3");
    expect(histInc.out).toContain("#3");
    expect(histInc.out).toContain("最新增量消息");
    expect(requests.at(-1)?.url).toContain("sinceSeq=2");
  });

  it("supports Round 16 CLI commands: auth set --prompt (zero secret echo) & --group-join-policy, auth onetime, auth login qq --qr, filter ls/set/rm, handover --prompt/--repo/--branch/--notify, workers ls/status, and world-cursor-watcher.mjs", async () => {
    // 0. --help lists all Round 16 commands & flags
    const helpRes = await runBuffered(["--server", baseUrl, "--help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.out).toContain("auth set <platform> [--prompt]");
    expect(helpRes.out).toContain("auth login <qq|wechat> --qr");
    expect(helpRes.out).toContain("auth onetime <platform>");
    expect(helpRes.out).toContain("filter ls");
    expect(helpRes.out).toContain("filter set");
    expect(helpRes.out).toContain("workers ls");
    expect(helpRes.out).toContain("workers status");
    expect(helpRes.out).toContain("--prompt <task>");

    // 1. auth set telegram --prompt (piped stdin, ZERO secret echo!) + --group-join-policy
    const secretTgToken = "99887766:AAH_PIPED_STDIN_SECRET_NEVER_ECHO";
    const promptTgRes = await runBuffered(
      [
        "--server",
        baseUrl,
        "auth",
        "set",
        "telegram",
        "--prompt",
        "--label",
        "安全终端助手",
        "--group-join-policy",
        "discover_only",
      ],
      {},
      `${secretTgToken}\n`,
    );
    expect(promptTgRes.code).toBe(0);
    expect(promptTgRes.out).toContain("已保存 telegram 机器人账号");
    expect(promptTgRes.out).toContain("discover_only");
    expect(promptTgRes.out).not.toContain(secretTgToken);
    expect(promptTgRes.err).not.toContain(secretTgToken);
    const tgReqBody = requests.at(-1)?.body as {
      groupJoinPolicy?: string;
      credentials?: { botToken?: string };
    };
    expect(tgReqBody.groupJoinPolicy).toBe("discover_only");
    expect(tgReqBody.credentials?.botToken).toBe(secretTgToken);

    // auth set feishu --app-id cli_f1 --prompt (reads appSecret from piped stdin with ZERO echo!)
    const secretFeishu = "FEISHU_PIPED_APP_SECRET_999";
    const promptFeishuRes = await runBuffered(
      [
        "--server",
        baseUrl,
        "auth",
        "set",
        "feishu",
        "--app-id",
        "cli_f1",
        "--prompt",
        "--json",
      ],
      {},
      `${secretFeishu}\r\n`,
    );
    expect(promptFeishuRes.code).toBe(0);
    expect(promptFeishuRes.out).not.toContain(secretFeishu);
    expect(promptFeishuRes.err).not.toContain(secretFeishu);
    const fsReqBody = requests.at(-1)?.body as { credentials?: { appId?: string; appSecret?: string } };
    expect(fsReqBody.credentials?.appId).toBe("cli_f1");
    expect(fsReqBody.credentials?.appSecret).toBe(secretFeishu);

    // 2. auth onetime <platform>
    const onetimeRes = await runBuffered(["--server", baseUrl, "auth", "onetime", "telegram"]);
    expect(onetimeRes.code).toBe(0);
    expect(onetimeRes.out).toContain("/world/auth/onetime/ot_telegram_999");
    expect(onetimeRes.out).toContain("5 分钟");

    // 3. auth login qq --qr --no-wait AND polling until completed
    const qrNoWait = await runBuffered([
      "--server",
      baseUrl,
      "auth",
      "login",
      "qq",
      "--qr",
      "--no-wait",
      "--json",
    ]);
    expect(qrNoWait.code).toBe(0);
    const qrNoWaitJson = JSON.parse(qrNoWait.out) as { ok: boolean; taskId: string; qrUrl: string };
    expect(qrNoWaitJson.ok).toBe(true);
    expect(qrNoWaitJson.taskId).toBe("scan_qq_1");
    expect(qrNoWaitJson.qrUrl).toContain("https://qr.example.test/qq/");

    const qrWait = await runBuffered(["--server", baseUrl, "auth", "login", "qq", "--qr"]);
    expect(qrWait.code).toBe(0);
    expect(qrWait.out).toContain("https://qr.example.test/qq/scan_qq_1");
    expect(qrWait.out).toContain("扫码登录成功");
    expect(qrWait.out).toContain("qq_scanned_888");

    // 4. filter set (debounce + command) -> filter ls -> filter rm
    const filterDebounce = await runBuffered([
      "--server",
      baseUrl,
      "filter",
      "set",
      "batch-3s",
      "--scope",
      "qq/bot-qq/group/10001",
      "--type",
      "debounce",
      "--window-ms",
      "3000",
      "--max-wait-ms",
      "12000",
    ]);
    expect(filterDebounce.code).toBe(0);
    expect(filterDebounce.out).toContain("batch-3s");
    expect((requests.at(-1)?.body as { kind: string; config: Record<string, unknown> })).toMatchObject({
      kind: "debounce",
      config: { windowMs: 3000, maxWaitMs: 12000 },
    });

    const filterCmd = await runBuffered([
      "--server",
      baseUrl,
      "filter",
      "set",
      "vip-check",
      "--scope",
      "*",
      "--type",
      "command",
      "--command",
      "node",
      "--args",
      '["scripts/vip.mjs","--strict"]',
      "--timeout-ms",
      "2500",
      "--disabled",
    ]);
    expect(filterCmd.code).toBe(0);
    expect(filterCmd.out).toContain("已禁用");
    expect((requests.at(-1)?.body as Record<string, unknown>)).toMatchObject({
      name: "vip-check",
      kind: "command",
      enabled: false,
      config: { command: "node", args: ["scripts/vip.mjs", "--strict"], timeoutMs: 2500 },
    });

    const filterLs = await runBuffered(["--server", baseUrl, "filter", "ls", "--json"]);
    expect(filterLs.code).toBe(0);
    const filterLsJson = JSON.parse(filterLs.out) as { count: number; filters: Array<{ name: string }> };
    expect(filterLsJson.count).toBe(2);

    const filterRm = await runBuffered(["--server", baseUrl, "filter", "rm", "vip-check"]);
    expect(filterRm.code).toBe(0);
    expect(filterRm.out).toContain("已删除入站前置过滤器：vip-check");

    // 5. handover --prompt --repo --branch --notify + workers ls/status + --release --cleanup-worktree
    const hoDispatch = await runBuffered([
      "--server",
      baseUrl,
      "handover",
      "github/12345/repo/octocat/penguin/pr/43",
      "--title",
      "PR #43 Auth Fix",
      "--prompt",
      "Fix auth refresh race and run tests",
      "--repo",
      "C:/repos/penguin",
      "--branch",
      "fix/auth-43",
      "--notify",
      "telegram/tg1/private/u_owner",
    ]);
    expect(hoDispatch.code).toBe(0);
    expect(hoDispatch.out).toContain("fix/auth-43");
    expect(hoDispatch.out).toContain("telegram/tg1/private/u_owner");
    expect(requests.at(-1)?.body).toMatchObject({
      scopeKey: "github/12345/repo/octocat/penguin/pr/43",
      prompt: "Fix auth refresh race and run tests",
      repoPath: "C:/repos/penguin",
      branch: "fix/auth-43",
      notifyScopeKey: "telegram/tg1/private/u_owner",
    });

    const workersLs = await runBuffered([
      "--server",
      baseUrl,
      "workers",
      "ls",
      "--status",
      "running",
    ]);
    expect(workersLs.code).toBe(0);
    expect(workersLs.out).toContain("sess_worker_43");
    expect(workersLs.out).toContain("fix/auth-43");

    const workerStatus = await runBuffered([
      "--server",
      baseUrl,
      "workers",
      "status",
      "sess_worker_43",
    ]);
    expect(workerStatus.code).toBe(0);
    expect(workerStatus.out).toContain("Worker 状态详情：sess_worker_43");
    expect(workerStatus.out).toContain("https://github.com/octocat/penguin/pull/43");

    const hoRelease = await runBuffered([
      "--server",
      baseUrl,
      "handover",
      "github/12345/repo/octocat/penguin/pr/43",
      "--release",
      "--cleanup-worktree",
    ]);
    expect(hoRelease.code).toBe(0);
    expect(hoRelease.out).toContain("清理 Worktree");
    expect((requests.at(-1)?.body as { cleanupWorktree?: boolean }).cleanupWorktree).toBe(true);

    // 6. Zero-hardcoding reference script `scripts/world-cursor-watcher.mjs --once --json`
    const watcherScript = path.resolve(process.cwd(), "../../scripts/world-cursor-watcher.mjs");
    const watcherToken = "WATCHER_SECRET_TOKEN_NEVER_PRINT";
    const { stdout: watchOut, stderr: watchErr } = await execFileAsync(process.execPath, [
      watcherScript,
      "--server",
      baseUrl,
      "--scope",
      "qq/bot-qq/group/10001",
      "--consumer",
      "idle-demo",
      "--token",
      watcherToken,
      "--idle-reply-sec",
      "60",
      "--reply-text",
      "3分钟无人回复自动协助",
      "--once",
      "--json",
    ]);
    expect(watchErr).toBe("");
    expect(watchOut).not.toContain(watcherToken);
    const watchSummary = JSON.parse(watchOut.trim()) as {
      ok: boolean;
      prevSeq: number;
      nextSeq: number;
      cursorAdvanced: boolean;
      idleReply?: { ok: boolean; targetEventId: string };
    };
    expect(watchSummary.ok).toBe(true);
    expect(watchSummary.prevSeq).toBe(0);
    expect(watchSummary.nextSeq).toBe(3);
    expect(watchSummary.cursorAdvanced).toBe(true);
    expect(watchSummary.idleReply?.ok).toBe(true);
    expect(watchSummary.idleReply?.targetEventId).toBe("ev_3");
  });

  it("supports Round 17 CLI concurrency visibility, oneTimeUrl in auth start, handover --force-new / worker_already_running / HTTP 429 worker_concurrency_limit, and workers ls concurrency header", async () => {
    // 1. status shows 活跃 Worker：X / Y and 排队任务：N
    const statusRes = await runBuffered(["--server", baseUrl, "status"]);
    expect(statusRes.code).toBe(0);
    expect(statusRes.out).toContain("活跃 Worker：0 / 3");
    expect(statusRes.out).toContain("排队任务：2");

    // 2. auth start prints 一次性安全录入链接：<oneTimeUrl>（5 分钟有效，密钥直写保险库不进聊天记录）
    const authStartRes = await runBuffered(["--server", baseUrl, "auth", "start", "telegram"]);
    expect(authStartRes.code).toBe(0);
    expect(authStartRes.out).toContain(
      `一次性安全录入链接：${baseUrl}/world/auth/onetime/ot_start_telegram（5 分钟有效，密钥直写保险库不进聊天记录）`,
    );

    // 3. First handover spawns Worker, workers ls shows active / max header, status updates activeWorkerCount
    const hoFirst = await runBuffered([
      "--server",
      baseUrl,
      "handover",
      "github/12345/repo/octocat/penguin/pr/43",
      "--prompt",
      "Fix PR 43",
      "--branch",
      "fix/pr-43",
    ]);
    expect(hoFirst.code).toBe(0);
    expect(hoFirst.out).toContain("已建立精确直通接管");

    const workersLs = await runBuffered(["--server", baseUrl, "workers", "ls"]);
    expect(workersLs.code).toBe(0);
    expect(workersLs.out).toContain("活跃 Worker：1 / 3");

    const statusWithWorker = await runBuffered(["--server", baseUrl, "status"]);
    expect(statusWithWorker.code).toBe(0);
    expect(statusWithWorker.out).toContain("活跃 Worker：1 / 3");
    expect(statusWithWorker.out).toContain("排队任务：2");

    // 4. Duplicate handover on same scopeKey cleanly formats reusedExisting (worker_already_running)
    const hoReused = await runBuffered([
      "--server",
      baseUrl,
      "handover",
      "github/12345/repo/octocat/penguin/pr/43",
      "--prompt",
      "Duplicate trigger",
    ]);
    expect(hoReused.code).toBe(0);
    expect(hoReused.out).toContain("worker_already_running");
    expect(hoReused.out).toContain("sess_worker_43");
    expect(hoReused.out).toContain("--force-new");

    // 5. handover --force-new sends forceNew: true to bypass deduplication
    const hoForced = await runBuffered([
      "--server",
      baseUrl,
      "handover",
      "github/12345/repo/octocat/penguin/pr/43",
      "--prompt",
      "Restart fresh worker",
      "--force-new",
    ]);
    expect(hoForced.code).toBe(0);
    expect(hoForced.out).toContain("sess_worker_43_new");
    expect((requests.at(-1)?.body as { forceNew?: boolean }).forceNew).toBe(true);

    // 6. HTTP 429 worker_concurrency_limit prints active workers cleanly instead of raw HTTP error
    const ho429 = await runBuffered([
      "--server",
      baseUrl,
      "handover",
      "github/12345/repo/octocat/penguin/pr/429",
      "--prompt",
      "Should hit concurrency cap",
    ]);
    expect(ho429.code).toBe(1);
    expect(ho429.err).toContain("worker_concurrency_limit");
    expect(ho429.err).toContain("当前活跃 Worker");
    expect(ho429.err).toContain("sess_worker_43");
    expect(ho429.err).not.toContain("服务端返回错误（HTTP 429）");

    // HTTP 429 with --json emits structured JSON cleanly
    const ho429Json = await runBuffered([
      "--server",
      baseUrl,
      "handover",
      "github/12345/repo/octocat/penguin/pr/429",
      "--prompt",
      "Should hit concurrency cap json",
      "--json",
    ]);
    expect(ho429Json.code).toBe(1);
    const parsed429 = JSON.parse(ho429Json.out) as {
      ok: boolean;
      code: string;
      maxConcurrentWorkers: number;
      activeWorkers: unknown[];
    };
    expect(parsed429.ok).toBe(false);
    expect(parsed429.code).toBe("worker_concurrency_limit");
    expect(parsed429.maxConcurrentWorkers).toBe(3);
    expect(parsed429.activeWorkers.length).toBeGreaterThanOrEqual(1);
  });

  it("supports Round 18 CLI commands: stop, relay (--force), ask (--options), and sessions in both human-readable and --json modes", async () => {
    // 0. --help documents all 4 Round 18 subcommands
    const helpRes = await runBuffered(["--server", baseUrl, "--help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.out).toContain("stop <scopeKey>");
    expect(helpRes.out).toContain("relay <fromScopeKey> <toScopeKey>");
    expect(helpRes.out).toContain("ask <scopeKey> --question <text> --options <a,b,c>");
    expect(helpRes.out).toContain("sessions [--account <name>]");

    // 1. stop (human-readable + --json)
    const stopRes = await runBuffered([
      "--server",
      baseUrl,
      "stop",
      "qq/bot-qq/group/10001",
      "--session",
      "sess_alpha",
      "--reason",
      "方向跑偏，改用方案 B",
    ]);
    expect(stopRes.code).toBe(0);
    expect(stopRes.out).toContain("已中止当前轮次");
    expect(stopRes.out).toContain("sess_alpha");
    expect(stopRes.out).toContain("清理排队消息：2 条");
    expect(requests.at(-1)?.method).toBe("POST");
    expect(requests.at(-1)?.url).toBe("/api/world/runtime/stop");
    expect(requests.at(-1)?.body).toEqual({
      scopeKey: "qq/bot-qq/group/10001",
      sessionId: "sess_alpha",
      reason: "方向跑偏，改用方案 B",
    });

    const stopJson = await runBuffered([
      "--server",
      baseUrl,
      "stop",
      "qq/bot-qq/group/10001",
      "--json",
    ]);
    expect(stopJson.code).toBe(0);
    const stopParsed = JSON.parse(stopJson.out) as { ok: boolean; aborted: boolean; clearedQueued: number };
    expect(stopParsed.ok).toBe(true);
    expect(stopParsed.aborted).toBe(true);
    expect(stopParsed.clearedQueued).toBe(2);

    // 2. relay with --force (human-readable + --json)
    const relayRes = await runBuffered([
      "--server",
      baseUrl,
      "relay",
      "telegram/tg1/private/u_owner",
      "telegram/tg1/group/-100123",
      "--force",
    ]);
    expect(relayRes.code).toBe(0);
    expect(relayRes.out).toContain("已完成会话接力迁移");
    expect(relayRes.out).toContain("sess_dm_relayed");
    expect(relayRes.out).toContain("bind_grp_relayed");
    expect(requests.at(-1)?.method).toBe("POST");
    expect(requests.at(-1)?.url).toBe("/api/world/runtime/relay");
    expect(requests.at(-1)?.body).toEqual({
      fromScopeKey: "telegram/tg1/private/u_owner",
      toScopeKey: "telegram/tg1/group/-100123",
      force: true,
    });

    const relayJson = await runBuffered([
      "--server",
      baseUrl,
      "relay",
      "telegram/tg1/private/u_owner",
      "telegram/tg1/group/-100123",
      "--json",
    ]);
    expect(relayJson.code).toBe(0);
    const relayParsed = JSON.parse(relayJson.out) as {
      ok: boolean;
      sessionId: string;
      createdBindingName: string;
    };
    expect(relayParsed.ok).toBe(true);
    expect(relayParsed.sessionId).toBe("sess_dm_relayed");
    expect(relayParsed.createdBindingName).toBe("bind_grp_relayed");

    // 3. ask with --options (human-readable + --json + invalid options guard)
    const askRes = await runBuffered([
      "--server",
      baseUrl,
      "ask",
      "telegram/tg1/group/-100123",
      "--question",
      "今晚几点发版？",
      "--options",
      "20:00 立即发,22:00 压测后发,明天上午",
      "--session",
      "sess_tg",
      "--timeout-sec",
      "300",
    ]);
    expect(askRes.code).toBe(0);
    expect(askRes.out).toContain("已发送互动提问卡：q_cli_1");
    expect(askRes.out).toContain("原生按钮卡片 (buttons)");
    expect(askRes.out).toContain("20:00 立即发");
    expect(requests.at(-1)?.method).toBe("POST");
    expect(requests.at(-1)?.url).toBe("/api/world/runtime/ask");
    expect(requests.at(-1)?.body).toEqual({
      scopeKey: "telegram/tg1/group/-100123",
      sessionId: "sess_tg",
      question: "今晚几点发版？",
      options: [
        { id: "opt_1", label: "20:00 立即发" },
        { id: "opt_2", label: "22:00 压测后发" },
        { id: "opt_3", label: "明天上午" },
      ],
      timeoutSec: 300,
    });

    const askJson = await runBuffered([
      "--server",
      baseUrl,
      "ask",
      "qq/bot-qq/group/10001",
      "--question",
      "继续还是回滚？",
      "--options",
      "继续,回滚",
      "--json",
    ]);
    expect(askJson.code).toBe(0);
    const askParsed = JSON.parse(askJson.out) as {
      question: { id: string; status: string };
      delivery: { delivered: boolean; renderMode: string };
    };
    expect(askParsed.question.id).toBe("q_cli_1");
    expect(askParsed.delivery.delivered).toBe(true);
    expect(askParsed.delivery.renderMode).toBe("text");

    const askBadOpts = await runBuffered([
      "--server",
      baseUrl,
      "ask",
      "qq/bot-qq/group/10001",
      "--question",
      "只有一个选项？",
      "--options",
      "唯一选项",
    ]);
    expect(askBadOpts.code).toBe(1);
    expect(askBadOpts.err).toContain("2 至 4 个");

    // 4. sessions (human-readable + --account filter + --json)
    const sessionsRes = await runBuffered(["--server", baseUrl, "sessions"]);
    expect(sessionsRes.code).toBe(0);
    expect(sessionsRes.out).toContain("活跃 World 会话总览（2 个会话 | 活跃 Worker：1 / 3 | 排队任务：2）");
    expect(sessionsRes.out).toContain("sess_alpha");
    expect(sessionsRes.out).toContain("sess_worker_43");
    expect(sessionsRes.out).toContain("[直通 Pass-Through]");
    expect(sessionsRes.out).toContain("fix/pr-43");
    expect(sessionsRes.out).toContain("https://github.com/octocat/penguin/pull/43");
    expect(requests.at(-1)?.method).toBe("GET");
    expect(requests.at(-1)?.url).toBe("/api/world/runtime/sessions");

    const sessionsJson = await runBuffered([
      "--server",
      baseUrl,
      "sessions",
      "--account",
      "qq-main",
      "--json",
    ]);
    expect(sessionsJson.code).toBe(0);
    expect(requests.at(-1)?.url).toBe("/api/world/runtime/sessions?account=qq-main");
    const sessionsParsed = JSON.parse(sessionsJson.out) as {
      sessions: Array<{ sessionId: string }>;
      activeWorkerCount: number;
      maxConcurrentWorkers: number;
      queuedDispatchCount: number;
    };
    expect(sessionsParsed.sessions).toHaveLength(1);
    expect(sessionsParsed.sessions[0]?.sessionId).toBe("sess_alpha");
    expect(sessionsParsed.activeWorkerCount).toBe(1);
    expect(sessionsParsed.maxConcurrentWorkers).toBe(3);
    expect(sessionsParsed.queuedDispatchCount).toBe(2);
  });

  it("supports Round 19 CLI dual-direction filters, binding --inbound-script/--outbound-script auto-upsert, and 4-quadrant --help", async () => {
    // 1. --help clearly distinguishes Active Pull/Push vs Passive Binding & Dual-Direction Filters
    const helpRes = await runBuffered(["--server", baseUrl, "--help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.out).toContain("主动通道");
    expect(helpRes.out).toContain("被动绑定与双端过滤脚本");
    expect(helpRes.out).toContain("--direction inbound|outbound");
    expect(helpRes.out).toContain("--inbound-script <cmd>");
    expect(helpRes.out).toContain("--outbound-script <cmd>");
    expect(helpRes.out).toContain("--on-error drop|dispatch|send");

    // 2. filter set with --direction outbound --binding --kind command --on-error drop
    const setOutRes = await runBuffered([
      "--server",
      baseUrl,
      "filter",
      "set",
      "redact-out",
      "--scope",
      "qq/bot-qq/group/10001",
      "--direction",
      "outbound",
      "--binding",
      "qq-dev-group",
      "--kind",
      "command",
      "--on-error",
      "drop",
      "--command",
      "node",
      "--args",
      '["scripts/redact.mjs"]',
      "--timeout-ms",
      "4000",
    ]);
    expect(setOutRes.code).toBe(0);
    expect(setOutRes.out).toContain("redact-out");
    expect(setOutRes.out).toContain("outbound");
    expect(setOutRes.out).toContain("binding=qq-dev-group");
    expect(setOutRes.out).toContain("onError=drop");
    expect(requests.at(-1)?.method).toBe("POST");
    expect(requests.at(-1)?.url).toBe("/api/world/filters");
    expect(requests.at(-1)?.body).toMatchObject({
      name: "redact-out",
      scopeKey: "qq/bot-qq/group/10001",
      direction: "outbound",
      bindingName: "qq-dev-group",
      kind: "command",
      onError: "drop",
      config: { command: "node", args: ["scripts/redact.mjs"], timeoutMs: 4000 },
      enabled: true,
    });

    // 3. Reject debounce on outbound locally with exit code 1 & clear Chinese error
    const badDebounceRes = await runBuffered([
      "--server",
      baseUrl,
      "filter",
      "set",
      "bad-out-debounce",
      "--scope",
      "*",
      "--direction",
      "outbound",
      "--kind",
      "debounce",
    ]);
    expect(badDebounceRes.code).toBe(1);
    expect(badDebounceRes.err).toContain("不支持 debounce");

    // 4. Add an inbound filter too, then verify filter ls --direction outbound --binding ...
    const setInRes = await runBuffered([
      "--server",
      baseUrl,
      "filter",
      "set",
      "prob30-in",
      "--scope",
      "qq/bot-qq/group/10001",
      "--direction",
      "inbound",
      "--binding",
      "qq-dev-group",
      "--kind",
      "command",
      "--on-error",
      "drop",
      "--command",
      "node",
      "--args",
      '["scripts/prob30.mjs"]',
    ]);
    expect(setInRes.code).toBe(0);

    const lsOutRes = await runBuffered([
      "--server",
      baseUrl,
      "filter",
      "ls",
      "--direction",
      "outbound",
      "--binding",
      "qq-dev-group",
      "--json",
    ]);
    expect(lsOutRes.code).toBe(0);
    expect(requests.at(-1)?.url).toBe("/api/world/filters?direction=outbound&bindingName=qq-dev-group");
    const lsOutJson = JSON.parse(lsOutRes.out) as {
      count: number;
      filters: Array<{ name: string; direction: string; bindingName: string }>;
    };
    expect(lsOutJson.count).toBe(1);
    expect(lsOutJson.filters[0]).toMatchObject({
      name: "redact-out",
      direction: "outbound",
      bindingName: "qq-dev-group",
    });

    // 5. binding set with --inbound-script & --outbound-script auto-upserts <name>:inbound & <name>:outbound (onError: drop) and links onto binding!
    const reqCountBefore = requests.length;
    const bindScriptRes = await runBuffered([
      "--server",
      baseUrl,
      "binding",
      "set",
      "--name",
      "bind-scripted",
      "--scope",
      "qq/bot-qq/group/20002",
      "--session",
      "sess_scripted",
      "--on",
      "all",
      "--inbound-script",
      "node scripts/prob30.mjs --rate 0.3",
      "--outbound-script",
      "node scripts/redact.mjs",
    ]);
    expect(bindScriptRes.code).toBe(0);
    expect(bindScriptRes.err).toBe("");
    expect(bindScriptRes.out).toContain("bind-scripted:inbound");
    expect(bindScriptRes.out).toContain("bind-scripted:outbound");

    const newReqs = requests.slice(reqCountBefore);
    const inFilterReq = newReqs.find(
      (r) =>
        r.method === "POST" &&
        r.url === "/api/world/filters" &&
        (r.body as { name?: string })?.name === "bind-scripted:inbound",
    );
    const outFilterReq = newReqs.find(
      (r) =>
        r.method === "POST" &&
        r.url === "/api/world/filters" &&
        (r.body as { name?: string })?.name === "bind-scripted:outbound",
    );
    const bindingPostReq = newReqs.find(
      (r) => r.method === "POST" && r.url === "/api/world/bindings",
    );

    expect(inFilterReq?.body).toEqual({
      name: "bind-scripted:inbound",
      scopeKey: "qq/bot-qq/group/20002",
      direction: "inbound",
      bindingName: "bind-scripted",
      kind: "command",
      config: { command: "node", args: ["scripts/prob30.mjs", "--rate", "0.3"] },
      onError: "drop",
      enabled: true,
    });
    expect(outFilterReq?.body).toEqual({
      name: "bind-scripted:outbound",
      scopeKey: "qq/bot-qq/group/20002",
      direction: "outbound",
      bindingName: "bind-scripted",
      kind: "command",
      config: { command: "node", args: ["scripts/redact.mjs"] },
      onError: "drop",
      enabled: true,
    });
    expect(bindingPostReq?.body).toMatchObject({
      name: "bind-scripted",
      scopeKey: "qq/bot-qq/group/20002",
      sessionId: "sess_scripted",
      inboundFilter: "bind-scripted:inbound",
      outboundFilter: "bind-scripted:outbound",
    });

    // 6. binding set with explicit --inbound-filter & --outbound-filter
    const bindExplicitRes = await runBuffered([
      "--server",
      baseUrl,
      "binding",
      "set",
      "--name",
      "bind-explicit-filters",
      "--scope",
      "qq/bot-qq/group/30003",
      "--session",
      "sess_explicit",
      "--inbound-filter",
      "prob30-in",
      "--outbound-filter",
      "redact-out",
    ]);
    expect(bindExplicitRes.code).toBe(0);
    expect(requests.at(-1)?.body).toMatchObject({
      name: "bind-explicit-filters",
      inboundFilter: "prob30-in",
      outboundFilter: "redact-out",
    });
  });
});
