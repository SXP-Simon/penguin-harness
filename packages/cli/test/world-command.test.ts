/**
 * `penguin world`: dual-mode tests.
 *
 * 1. Standalone transparent proxy fallback when `--server` / `PENGUIN_SERVER_URL` is absent.
 * 2. Live bidirectional Penguin Server sync (`/api/world/...`) when `--server` or
 *    `PENGUIN_SERVER_URL` is configured, backed by a real local `node:http` mock server.
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deriveScopeParts, resolveWorldCliPath, runWorldCli } from "../src/commands/world.js";
import { cli } from "../src/index.js";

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
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runWorldCli(args, {
    stdout: { write: (s) => void out.push(s) },
    stderr: { write: (s) => void err.push(s) },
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
  }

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
        sendJson(200, {
          source: "local_db",
          coverage: "partial",
          complete: false,
          scopeKey: decodedScope,
          retained: true,
          count: 2,
          messages: [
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
          ],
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
});
