/**
 * High-Fidelity Local 5-Platform Mock Protocol Gateways (QQ, Feishu, Telegram, Discord, WeChat).
 *
 * Uses pure Node `node:http` + `node:crypto` RFC 6455 WebSocket server on ephemeral port `0`
 * (127.0.0.1) so production transports run their real `fetch` + `WebSocket` code with ZERO
 * mock branches or external test dependencies.
 */
import { createHash, createVerify } from "node:crypto";
import http from "node:http";
import type { Socket } from "node:net";
import type { WorldPlatform } from "../../src/world-vocabulary.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

class MockWsConnection {
  private buffer = Buffer.alloc(0);
  private closed = false;

  constructor(
    private readonly socket: Socket,
    private readonly onMessage: (text: string) => void,
    private readonly onClose: () => void,
  ) {
    socket.on("data", (chunk: Buffer) => this.handleChunk(chunk));
    socket.on("close", () => this.handleClosed());
    socket.on("error", () => this.handleClosed());
  }

  private handleClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
  }

  private handleChunk(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0]!;
      const b1 = this.buffer[1]!;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        payloadLen = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const frameLen = offset + maskLen + payloadLen;
      if (this.buffer.length < frameLen) return;

      const maskKey = masked ? this.buffer.subarray(offset, offset + 4) : null;
      const rawPayload = this.buffer.subarray(offset + maskLen, frameLen);
      this.buffer = this.buffer.subarray(frameLen);

      let payload: Buffer;
      if (maskKey) {
        payload = Buffer.alloc(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = rawPayload[i]! ^ maskKey[i % 4]!;
        }
      } else {
        payload = Buffer.from(rawPayload);
      }

      if (opcode === 0x08) {
        // Close frame
        this.close(1000, "client_close");
        return;
      }
      if (opcode === 0x09) {
        // Ping -> Pong
        if (!this.closed && !this.socket.destroyed) {
          this.socket.write(encodeWsFrame(0x0a, payload));
        }
        continue;
      }
      if (opcode === 0x01) {
        this.onMessage(payload.toString("utf8"));
      }
    }
  }

  sendJson(data: unknown): void {
    if (this.closed || this.socket.destroyed) return;
    const bytes = Buffer.from(JSON.stringify(data), "utf8");
    this.socket.write(encodeWsFrame(0x01, bytes));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    try {
      const reasonBuf = Buffer.from(reason, "utf8");
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      this.socket.write(encodeWsFrame(0x08, payload));
      this.socket.end();
    } catch {
      // ignore
    }
    this.onClose();
  }

  /** Abrupt TCP drop without close frame — simulates real network/NAT half-open drop. */
  destroy(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
    this.onClose();
  }
}

export interface RecordedOutboundSend {
  platform: WorldPlatform;
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  rawText: string;
  contentType: string;
}

export interface RecordedUploadedMedia {
  platform: WorldPlatform;
  path: string;
  fileName?: string;
  sizeBytes: number;
  bytes: Buffer;
}

export interface RecordedDiscordInteractionAck {
  interactionId: string;
  token: string;
  body: Record<string, unknown>;
  receivedAtMs: number;
}

export interface RecordedPlatformAction {
  platform: WorldPlatform;
  action: string;
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

export interface MockGatewayCredentials {
  qq: { appId: string; appSecret: string };
  feishu: { appId: string; appSecret: string };
  telegram: { botToken: string };
  discord: { botToken: string };
  wechat: { botToken: string };
  github: {
    appId: string;
    installationId: string;
    appSlug: string;
    installationToken: string;
  };
}

export const DEFAULT_MOCK_CREDENTIALS: MockGatewayCredentials = {
  qq: { appId: "102030405", appSecret: "qq_secret_super_sensitive_999" },
  feishu: { appId: "cli_a1b2c3d4e5", appSecret: "fs_secret_super_sensitive_888" },
  telegram: { botToken: "90001:TG_SECRET_SUPER_SENSITIVE_777" },
  discord: { botToken: "DC_SECRET_SUPER_SENSITIVE_666" },
  wechat: { botToken: "WX_SECRET_SUPER_SENSITIVE_555" },
  github: {
    appId: "246810",
    installationId: "998877",
    appSlug: "penguin-world-bot-simon",
    installationToken: "ghs_MOCK_GITHUB_INSTALL_TOKEN_SECRET_999999",
  },
};

export interface MockGitHubIssueRecord {
  id: number;
  number: number;
  title: string;
  body: string;
  state: string;
  isPullRequest: boolean;
  labels: string[];
  assignees: string[];
  authorLogin: string;
  authorId: number;
  authorType: "User" | "Bot";
  createdAt: string;
  updatedAt: string;
}

export interface MockGitHubCommentRecord {
  id: number;
  issueNumber: number;
  body: string;
  authorLogin: string;
  authorId: number;
  authorType: "User" | "Bot";
  createdAt: string;
  updatedAt: string;
}

function readRawBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

/** Extracts filename & binary payload from a multipart/form-data body for test assertions. */
function extractMultipartInfo(raw: Buffer, contentType: string): {
  fields: Record<string, string>;
  files: Array<{ fieldName: string; fileName: string; bytes: Buffer }>;
} {
  const boundaryMatch = /boundary=([^\s;]+)/i.exec(contentType);
  if (!boundaryMatch) return { fields: {}, files: [] };
  const boundary = boundaryMatch[1]!.replace(/^"|"$/g, "");
  const sep = Buffer.from(`--${boundary}`);
  const fields: Record<string, string> = {};
  const files: Array<{ fieldName: string; fileName: string; bytes: Buffer }> = [];

  let pos = raw.indexOf(sep);
  while (pos >= 0) {
    const partStart = pos + sep.length;
    if (raw.subarray(partStart, partStart + 2).toString("ascii") === "--") break;
    const nextPos = raw.indexOf(sep, partStart);
    if (nextPos < 0) break;
    // Strip leading \r\n and trailing \r\n
    let part = raw.subarray(partStart, nextPos);
    if (part.subarray(0, 2).toString("ascii") === "\r\n") part = part.subarray(2);
    if (part.subarray(part.length - 2).toString("ascii") === "\r\n") {
      part = part.subarray(0, part.length - 2);
    }
    const headerEnd = part.indexOf(Buffer.from("\r\n\r\n"));
    if (headerEnd >= 0) {
      const headerStr = part.subarray(0, headerEnd).toString("utf8");
      const contentBuf = part.subarray(headerEnd + 4);
      const nameMatch = /name="([^"]+)"/i.exec(headerStr);
      const fileMatch = /filename="([^"]+)"/i.exec(headerStr);
      if (nameMatch) {
        if (fileMatch) {
          files.push({
            fieldName: nameMatch[1]!,
            fileName: fileMatch[1]!,
            bytes: Buffer.from(contentBuf),
          });
        } else {
          fields[nameMatch[1]!] = contentBuf.toString("utf8");
        }
      }
    }
    pos = nextPos;
  }
  return { fields, files };
}

export class MockPlatformGateways {
  readonly creds: MockGatewayCredentials;
  private readonly server: http.Server;
  private port = 0;

  private readonly qqSockets = new Set<MockWsConnection>();
  private readonly feishuSockets = new Set<MockWsConnection>();
  private readonly discordSockets = new Set<MockWsConnection>();

  private readonly suppressHeartbeatAck = new Set<"qq" | "feishu" | "discord">();
  readonly wsConnectionCounts: Record<"qq" | "feishu" | "discord", number> = {
    qq: 0,
    feishu: 0,
    discord: 0,
  };

  private qqSeq = 1;
  private discordSeq = 1;
  private msgIdSeq = 100;
  private tgUpdateSeq = 1000;
  private wechatCursorSeq = 1;

  private readonly telegramQueue: Array<Record<string, unknown>> = [];
  private readonly wechatQueue: Array<Record<string, unknown>> = [];

  private readonly mediaFixtures = new Map<string, { bytes: Buffer; contentType: string }>();
  private readonly feishuHistoryByContainer = new Map<string, Array<Record<string, unknown>>>();
  private readonly discordHistoryByChannel = new Map<string, Array<Record<string, unknown>>>();

  // GitHub mock state
  private githubPublicKeyPem: string | null = null;
  private githubIdSeq = 50000;
  private readonly githubIssuesByRepo = new Map<string, Map<number, MockGitHubIssueRecord>>();
  private readonly githubCommentsByRepo = new Map<string, MockGitHubCommentRecord[]>();
  private readonly githubCommentVersionByRepo = new Map<string, number>();
  private readonly githubIssueVersionByRepo = new Map<string, number>();
  githubEtag304Count = 0;

  readonly outboundSends: RecordedOutboundSend[] = [];
  readonly uploadedMedia: RecordedUploadedMedia[] = [];
  readonly discordInteractionAcks: RecordedDiscordInteractionAck[] = [];
  readonly actions: RecordedPlatformAction[] = [];
  readonly telegramPollOffsets: Array<number | undefined> = [];
  readonly wechatPollCursors: string[] = [];

  private readonly qqValidToken = "qq_live_access_token_valid_1";
  private readonly feishuValidToken = "t-feishu_live_tenant_token_valid_1";

  constructor(creds: Partial<MockGatewayCredentials> = {}) {
    this.creds = {
      qq: creds.qq ?? DEFAULT_MOCK_CREDENTIALS.qq,
      feishu: creds.feishu ?? DEFAULT_MOCK_CREDENTIALS.feishu,
      telegram: creds.telegram ?? DEFAULT_MOCK_CREDENTIALS.telegram,
      discord: creds.discord ?? DEFAULT_MOCK_CREDENTIALS.discord,
      wechat: creds.wechat ?? DEFAULT_MOCK_CREDENTIALS.wechat,
      github: creds.github ?? DEFAULT_MOCK_CREDENTIALS.github,
    };

    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.server.on("upgrade", (req, socket) => {
      this.handleUpgrade(req, socket as Socket);
    });
  }

  async start(): Promise<void> {
    if (this.port !== 0) return;
    await new Promise<void>((resolve) => {
      this.server.listen(0, "127.0.0.1", () => {
        const addr = this.server.address();
        this.port = typeof addr === "object" && addr ? addr.port : 0;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const sock of [...this.qqSockets, ...this.feishuSockets, ...this.discordSockets]) {
      sock.destroy();
    }
    this.qqSockets.clear();
    this.feishuSockets.clear();
    this.discordSockets.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
    this.port = 0;
  }

  apiBaseUrl(platform: WorldPlatform): string {
    return `http://127.0.0.1:${this.port}/${platform}`;
  }

  gatewayUrl(platform: "qq" | "feishu" | "discord"): string {
    return `ws://127.0.0.1:${this.port}/${platform}/ws`;
  }

  mediaUrl(platform: "qq" | "discord" | "wechat", id: string): string {
    if (platform === "wechat") {
      return `http://127.0.0.1:${this.port}/wechat/cdn/download/${encodeURIComponent(id)}`;
    }
    return `http://127.0.0.1:${this.port}/${platform}/media/${encodeURIComponent(id)}`;
  }

  registerMedia(id: string, bytes: Buffer, contentType = "application/octet-stream"): void {
    this.mediaFixtures.set(id, { bytes, contentType });
  }

  seedFeishuHistory(containerId: string, items: Array<Record<string, unknown>>): void {
    this.feishuHistoryByContainer.set(containerId, items);
  }

  seedDiscordHistory(channelId: string, messages: Array<Record<string, unknown>>): void {
    this.discordHistoryByChannel.set(channelId, messages);
  }

  setSuppressHeartbeatAck(platform: "qq" | "feishu" | "discord", suppress: boolean): void {
    if (suppress) this.suppressHeartbeatAck.add(platform);
    else this.suppressHeartbeatAck.delete(platform);
  }

  dropAllWs(platform: "qq" | "feishu" | "discord", mode: "close" | "destroy" = "destroy"): void {
    const set =
      platform === "qq"
        ? this.qqSockets
        : platform === "feishu"
          ? this.feishuSockets
          : this.discordSockets;
    for (const sock of [...set]) {
      if (mode === "close") sock.close(4009, "simulated_drop");
      else sock.destroy();
    }
  }

  pushQQEvent(t: string, d: Record<string, unknown>): void {
    const frame = { op: 0, s: ++this.qqSeq, t, d };
    for (const sock of this.qqSockets) {
      sock.sendJson(frame);
    }
  }

  pushFeishuEvent(event: Record<string, unknown>, headerOverrides: Record<string, unknown> = {}): void {
    const frame = {
      header: {
        event_id: `ev_${++this.msgIdSeq}`,
        event_type: "im.message.receive_v1",
        app_id: this.creds.feishu.appId,
        tenant_key: "tenant_mock_1",
        ...headerOverrides,
      },
      event,
    };
    for (const sock of this.feishuSockets) {
      sock.sendJson(frame);
    }
  }

  enqueueTelegramUpdate(message: Record<string, unknown>): number {
    const updateId = ++this.tgUpdateSeq;
    this.telegramQueue.push({ update_id: updateId, message });
    return updateId;
  }

  pushDiscordEvent(t: string, d: Record<string, unknown>): void {
    const frame = { op: 0, s: ++this.discordSeq, t, d };
    for (const sock of this.discordSockets) {
      sock.sendJson(frame);
    }
  }

  enqueueWeChatMessage(msg: Record<string, unknown>): void {
    this.wechatQueue.push(msg);
  }

  setGitHubAppPublicKey(publicKeyPem: string | null): void {
    this.githubPublicKeyPem = publicKeyPem;
  }

  seedGitHubIssue(
    owner: string,
    repo: string,
    issue: {
      number: number;
      title: string;
      body?: string;
      state?: string;
      isPullRequest?: boolean;
      labels?: string[];
      assignees?: string[];
      authorLogin?: string;
      authorId?: number;
      authorType?: "User" | "Bot";
      createdAt?: string;
      updatedAt?: string;
    },
  ): MockGitHubIssueRecord {
    const repoKey = `${owner}/${repo}`;
    let map = this.githubIssuesByRepo.get(repoKey);
    if (!map) {
      map = new Map<number, MockGitHubIssueRecord>();
      this.githubIssuesByRepo.set(repoKey, map);
    }
    const nowIso = new Date().toISOString();
    const record: MockGitHubIssueRecord = {
      id: ++this.githubIdSeq,
      number: issue.number,
      title: issue.title,
      body: issue.body ?? "",
      state: issue.state ?? "open",
      isPullRequest: Boolean(issue.isPullRequest),
      labels: [...(issue.labels ?? [])],
      assignees: [...(issue.assignees ?? [])],
      authorLogin: issue.authorLogin ?? "simon",
      authorId: issue.authorId ?? 1001,
      authorType: issue.authorType ?? "User",
      createdAt: issue.createdAt ?? nowIso,
      updatedAt: issue.updatedAt ?? issue.createdAt ?? nowIso,
    };
    map.set(issue.number, record);
    this.githubIssueVersionByRepo.set(repoKey, (this.githubIssueVersionByRepo.get(repoKey) ?? 0) + 1);
    return record;
  }

  enqueueGitHubComment(
    owner: string,
    repo: string,
    issueNumber: number,
    comment: {
      id?: number;
      body: string;
      authorLogin?: string;
      authorId?: number;
      authorType?: "User" | "Bot";
      createdAt?: string;
      updatedAt?: string;
    },
  ): number {
    const repoKey = `${owner}/${repo}`;
    let list = this.githubCommentsByRepo.get(repoKey);
    if (!list) {
      list = [];
      this.githubCommentsByRepo.set(repoKey, list);
    }
    const nowIso = new Date().toISOString();
    const id = comment.id ?? ++this.githubIdSeq;
    list.push({
      id,
      issueNumber,
      body: comment.body,
      authorLogin: comment.authorLogin ?? "simon",
      authorId: comment.authorId ?? 1001,
      authorType: comment.authorType ?? "User",
      createdAt: comment.createdAt ?? nowIso,
      updatedAt: comment.updatedAt ?? comment.createdAt ?? nowIso,
    });
    this.githubCommentVersionByRepo.set(
      repoKey,
      (this.githubCommentVersionByRepo.get(repoKey) ?? 0) + 1,
    );
    return id;
  }

  // ---------------------------------------------------------------------------
  // WebSocket Upgrade Handling (QQ, Feishu, Discord)
  // ---------------------------------------------------------------------------

  private handleUpgrade(req: http.IncomingMessage, socket: Socket): void {
    const urlPath = new URL(req.url ?? "/", `http://127.0.0.1:${this.port}`).pathname;
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || !key) {
      socket.destroy();
      return;
    }

    const platform: "qq" | "feishu" | "discord" | null =
      urlPath === "/qq/ws"
        ? "qq"
        : urlPath === "/feishu/ws"
          ? "feishu"
          : urlPath === "/discord/ws"
            ? "discord"
            : null;
    if (!platform) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    this.wsConnectionCounts[platform]++;

    if (platform === "qq") {
      const conn = new MockWsConnection(
        socket,
        (text) => {
          const msg = JSON.parse(text) as { op?: number; d?: Record<string, unknown> };
          if (msg.op === 2) {
            // IDENTIFY
            if (msg.d?.token !== `QQBot ${this.qqValidToken}`) {
              conn.close(4004, "invalid_token");
              return;
            }
            conn.sendJson({
              op: 0,
              s: ++this.qqSeq,
              t: "READY",
              d: {
                session_id: `qq_sess_${this.wsConnectionCounts.qq}`,
                user: { id: this.creds.qq.appId, username: "PenguinQQBot" },
              },
            });
          } else if (msg.op === 6) {
            // RESUME
            conn.sendJson({ op: 0, s: ++this.qqSeq, t: "RESUMED", d: {} });
          } else if (msg.op === 1) {
            if (!this.suppressHeartbeatAck.has("qq")) {
              conn.sendJson({ op: 11 });
            }
          }
        },
        () => {
          this.qqSockets.delete(conn);
        },
      );
      this.qqSockets.add(conn);
      conn.sendJson({ op: 10, d: { heartbeat_interval: 150 } });
      return;
    }

    if (platform === "feishu") {
      const conn = new MockWsConnection(
        socket,
        (text) => {
          const msg = JSON.parse(text) as { type?: string };
          if (msg.type === "ping" && !this.suppressHeartbeatAck.has("feishu")) {
            conn.sendJson({ type: "pong", ts: Date.now() });
          }
        },
        () => {
          this.feishuSockets.delete(conn);
        },
      );
      this.feishuSockets.add(conn);
      return;
    }

    // Discord Gateway v10
    const conn = new MockWsConnection(
      socket,
      (text) => {
        const msg = JSON.parse(text) as { op?: number; d?: Record<string, unknown> };
        if (msg.op === 2) {
          if (msg.d?.token !== this.creds.discord.botToken) {
            conn.close(4004, "Authentication failed");
            return;
          }
          conn.sendJson({
            op: 0,
            s: ++this.discordSeq,
            t: "READY",
            d: {
              session_id: `dc_sess_${this.wsConnectionCounts.discord}`,
              user: { id: "1000000001", username: "PenguinDiscordBot", discriminator: "0" },
            },
          });
        } else if (msg.op === 6) {
          conn.sendJson({ op: 0, s: ++this.discordSeq, t: "RESUMED", d: {} });
        } else if (msg.op === 1) {
          if (!this.suppressHeartbeatAck.has("discord")) {
            conn.sendJson({ op: 11 });
          }
        }
      },
      () => {
        this.discordSockets.delete(conn);
      },
    );
    this.discordSockets.add(conn);
    conn.sendJson({ op: 10, d: { heartbeat_interval: 150 } });
  }

  // ---------------------------------------------------------------------------
  // REST HTTP Routing for All 5 Platforms
  // ---------------------------------------------------------------------------

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${this.port}`);
    const pathname = parsedUrl.pathname;
    const method = (req.method ?? "GET").toUpperCase();
    const rawBuf = await readRawBody(req);
    const rawText = rawBuf.toString("utf8");
    const contentType = String(req.headers["content-type"] ?? "");
    let jsonBody: Record<string, unknown> | null = null;
    if (contentType.includes("application/json") && rawText.trim() !== "") {
      try {
        jsonBody = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        jsonBody = null;
      }
    }

    if (pathname.startsWith("/qq/")) {
      return this.handleQQHttp(method, pathname.slice(3), req, res, jsonBody, rawText, contentType);
    }
    if (pathname.startsWith("/feishu/")) {
      return this.handleFeishuHttp(
        method,
        pathname.slice(7),
        parsedUrl,
        req,
        res,
        rawBuf,
        jsonBody,
        rawText,
        contentType,
      );
    }
    if (pathname.startsWith("/telegram/")) {
      return this.handleTelegramHttp(
        method,
        pathname.slice(9),
        res,
        rawBuf,
        jsonBody,
        rawText,
        contentType,
      );
    }
    if (pathname.startsWith("/discord/")) {
      return this.handleDiscordHttp(
        method,
        pathname.slice(8),
        parsedUrl,
        req,
        res,
        rawBuf,
        jsonBody,
        rawText,
        contentType,
      );
    }
    if (pathname.startsWith("/wechat/")) {
      return this.handleWeChatHttp(
        method,
        pathname.slice(7),
        parsedUrl,
        req,
        res,
        rawBuf,
        jsonBody,
        rawText,
        contentType,
      );
    }
    if (pathname.startsWith("/github/")) {
      return this.handleGitHubHttp(
        method,
        pathname.slice(7),
        parsedUrl,
        req,
        res,
        jsonBody,
        rawText,
        contentType,
      );
    }

    sendJson(res, 404, { error: "not_found", pathname });
  }

  private handleQQHttp(
    method: string,
    subpath: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: Record<string, unknown> | null,
    rawText: string,
    contentType: string,
  ): void {
    if (method === "POST" && subpath === "/app/getAppAccessToken") {
      if (
        body?.appId === this.creds.qq.appId &&
        body?.clientSecret === this.creds.qq.appSecret
      ) {
        sendJson(res, 200, { access_token: this.qqValidToken, expires_in: 7200 });
        return;
      }
      sendJson(res, 401, {
        code: 11244,
        message: `invalid credentials for clientSecret=${String(body?.clientSecret ?? "")}`,
      });
      return;
    }

    const mediaMatch = /^\/media\/(.+)$/.exec(subpath);
    if (method === "GET" && mediaMatch) {
      const fixture = this.mediaFixtures.get(decodeURIComponent(mediaMatch[1]!));
      if (!fixture) {
        sendJson(res, 404, { message: "media_not_found" });
        return;
      }
      res.writeHead(200, { "content-type": fixture.contentType });
      res.end(fixture.bytes);
      return;
    }

    if (req.headers.authorization !== `QQBot ${this.qqValidToken}`) {
      sendJson(res, 401, { err_code: 11244, message: "unauthorized" });
      return;
    }

    if (method === "GET" && subpath === "/gateway") {
      sendJson(res, 200, { url: this.gatewayUrl("qq") });
      return;
    }

    const infoMatch = /^\/v2\/groups\/([^/]+)\/info$/.exec(subpath);
    if (method === "GET" && infoMatch) {
      const groupId = decodeURIComponent(infoMatch[1]!);
      this.actions.push({ platform: "qq", action: "qq.group.info", method, path: subpath, body: null });
      if (groupId === "grp_no_perm") {
        sendJson(res, 403, { code: 11253, message: "应用无接口访问权限" });
        return;
      }
      sendJson(res, 200, {
        group_openid: groupId,
        group_name: groupId === "grp_alpha" ? "QQ 核心测试群" : `QQ 群 ${groupId}`,
        group_member_num: 12,
      });
      return;
    }

    const stateMatch = /^\/v2\/groups\/([^/]+)\/bot_state$/.exec(subpath);
    if (method === "GET" && stateMatch) {
      const groupId = decodeURIComponent(stateMatch[1]!);
      this.actions.push({ platform: "qq", action: "qq.group.state", method, path: subpath, body: null });
      if (groupId === "grp_full_perm") {
        sendJson(res, 200, {
          group_openid: groupId,
          member_openid: "MOCK_MEMBER_OPENID",
          member_role: "member",
          recv_msg_setting: "all",
          allow_proactive_msg: true,
          admin_permissions: {
            at_all_members: true,
            recall_others_message: true,
            remove_member: false,
          },
        });
        return;
      }
      if (groupId === "grp_denied_proactive") {
        sendJson(res, 200, {
          group_openid: groupId,
          recv_msg_setting: "at",
          allow_proactive_msg: false,
        });
        return;
      }
      sendJson(res, 200, {
        group_openid: groupId,
        push_enabled: true,
        receive_mode: "mention",
        active: true,
      });
      return;
    }

    const reactMatch = /^\/v2\/(?:groups|users)\/([^/]+)\/messages\/([^/]+)\/reactions\/([^/]+)\/([^/]+)$/.exec(subpath);
    if (method === "PUT" && reactMatch) {
      this.actions.push({
        platform: "qq",
        action: "reaction.add",
        method,
        path: subpath,
        body: { messageId: decodeURIComponent(reactMatch[2]!), emoji: decodeURIComponent(reactMatch[4]!) },
      });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && /^\/v2\/(?:groups|users)\/[^/]+\/files$/.test(subpath)) {
      const fileData = typeof body?.file_data === "string" ? Buffer.from(body.file_data, "base64") : Buffer.alloc(0);
      this.uploadedMedia.push({
        platform: "qq",
        path: subpath,
        fileName: typeof body?.file_name === "string" ? body.file_name : undefined,
        sizeBytes: fileData.length,
        bytes: fileData,
      });
      sendJson(res, 200, { file_info: `qq_file_info_${++this.msgIdSeq}` });
      return;
    }

    if (method === "POST" && /^\/v2\/(?:groups|users)\/[^/]+\/messages$/.test(subpath)) {
      this.outboundSends.push({
        platform: "qq",
        method,
        path: subpath,
        body,
        rawText,
        contentType,
      });
      if (subpath.includes("/groups/grp_proactive_disabled/") && !body?.msg_id) {
        sendJson(res, 400, {
          code: 11253,
          message: '消息发送失败，群聊主动消息需要群主在群机器人资料卡中打开"机器人主动在群聊内发言"开关',
        });
        return;
      }
      if (subpath.includes("/groups/grp_no_markdown/") && body?.msg_type === 2) {
        sendJson(res, 403, {
          code: 50056,
          message: "not allowed to send markdown message",
        });
        return;
      }
      sendJson(res, 200, { id: `qq_out_${++this.msgIdSeq}`, timestamp: Date.now() });
      return;
    }

    sendJson(res, 404, { message: `unknown qq path ${subpath}` });
  }

  private handleFeishuHttp(
    method: string,
    subpath: string,
    parsedUrl: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawBuf: Buffer,
    body: Record<string, unknown> | null,
    rawText: string,
    contentType: string,
  ): void {
    if (method === "POST" && subpath === "/open-apis/auth/v3/tenant_access_token/internal") {
      if (
        body?.app_id === this.creds.feishu.appId &&
        body?.app_secret === this.creds.feishu.appSecret
      ) {
        sendJson(res, 200, {
          code: 0,
          msg: "ok",
          tenant_access_token: this.feishuValidToken,
          expire: 7200,
        });
        return;
      }
      sendJson(res, 400, {
        code: 10003,
        msg: `invalid app_secret=${String(body?.app_secret ?? "")}`,
      });
      return;
    }

    if (method === "POST" && subpath === "/callback/ws/endpoint") {
      if (
        body?.AppID === this.creds.feishu.appId &&
        body?.AppSecret === this.creds.feishu.appSecret
      ) {
        sendJson(res, 200, { code: 0, data: { URL: this.gatewayUrl("feishu") } });
        return;
      }
      sendJson(res, 401, { code: 10003, msg: "invalid credentials" });
      return;
    }

    if (req.headers.authorization !== `Bearer ${this.feishuValidToken}`) {
      sendJson(res, 401, { code: 99991663, msg: "invalid access token" });
      return;
    }

    if (method === "GET" && subpath === "/open-apis/bot/v3/info") {
      sendJson(res, 200, {
        code: 0,
        msg: "ok",
        bot: { app_name: "Penguin 飞书助手", open_id: "ou_bot_feishu_01" },
      });
      return;
    }

    const resMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/.exec(subpath);
    if (method === "GET" && resMatch) {
      const key = decodeURIComponent(resMatch[2]!);
      const fixture = this.mediaFixtures.get(key);
      if (!fixture) {
        sendJson(res, 404, { code: 234001, msg: "resource not found" });
        return;
      }
      res.writeHead(200, { "content-type": fixture.contentType });
      res.end(fixture.bytes);
      return;
    }

    if (method === "GET" && subpath === "/open-apis/im/v1/messages") {
      const containerId = parsedUrl.searchParams.get("container_id") ?? "";
      const items = this.feishuHistoryByContainer.get(containerId) ?? [];
      sendJson(res, 200, { code: 0, msg: "ok", data: { items } });
      return;
    }

    if (method === "POST" && (subpath === "/open-apis/im/v1/images" || subpath === "/open-apis/im/v1/files")) {
      const multi = extractMultipartInfo(rawBuf, contentType);
      const uploaded = multi.files[0];
      const bytes = uploaded?.bytes ?? rawBuf;
      this.uploadedMedia.push({
        platform: "feishu",
        path: subpath,
        fileName: uploaded?.fileName ?? multi.fields.file_name,
        sizeBytes: bytes.length,
        bytes,
      });
      if (subpath.endsWith("/images")) {
        sendJson(res, 200, { code: 0, data: { image_key: `img_v3_${++this.msgIdSeq}` } });
      } else {
        sendJson(res, 200, { code: 0, data: { file_key: `file_v3_${++this.msgIdSeq}` } });
      }
      return;
    }

    const reactMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reactions$/.exec(subpath);
    if (method === "POST" && reactMatch) {
      this.actions.push({
        platform: "feishu",
        action: "reaction.add",
        method,
        path: subpath,
        body,
      });
      sendJson(res, 200, { code: 0, data: { reaction_id: `fs_rx_${++this.msgIdSeq}` } });
      return;
    }

    const patchMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(subpath);
    if (method === "PATCH" && patchMatch) {
      this.actions.push({
        platform: "feishu",
        action: "feishu.card.update",
        method,
        path: subpath,
        body,
      });
      sendJson(res, 200, {
        code: 0,
        data: { message_id: decodeURIComponent(patchMatch[1]!), updated: true },
      });
      return;
    }

    if (
      method === "POST" &&
      (subpath === "/open-apis/im/v1/messages" || /^\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/.test(subpath))
    ) {
      this.outboundSends.push({
        platform: "feishu",
        method,
        path: subpath,
        body,
        rawText,
        contentType,
      });
      sendJson(res, 200, { code: 0, data: { message_id: `om_out_${++this.msgIdSeq}` } });
      return;
    }

    sendJson(res, 404, { code: 404, msg: `unknown feishu path ${subpath}` });
  }

  private handleTelegramHttp(
    method: string,
    subpath: string,
    res: http.ServerResponse,
    rawBuf: Buffer,
    body: Record<string, unknown> | null,
    rawText: string,
    contentType: string,
  ): void {
    const fileMatch = /^\/file\/bot([^/]+)\/(.+)$/.exec(subpath);
    if (method === "GET" && fileMatch) {
      const token = fileMatch[1]!;
      if (token !== this.creds.telegram.botToken) {
        sendJson(res, 401, { ok: false, error_code: 401, description: `Unauthorized token=${token}` });
        return;
      }
      const key = fileMatch[2]!.replace(/^files\//, "");
      const fixture = this.mediaFixtures.get(key) ?? this.mediaFixtures.get(fileMatch[2]!);
      if (!fixture) {
        sendJson(res, 404, { ok: false, error_code: 404, description: "file not found" });
        return;
      }
      res.writeHead(200, { "content-type": fixture.contentType });
      res.end(fixture.bytes);
      return;
    }

    const botMatch = /^\/bot([^/]+)\/([^/]+)$/.exec(subpath);
    if (!botMatch) {
      sendJson(res, 404, { ok: false, error_code: 404, description: "Not Found" });
      return;
    }
    const token = botMatch[1]!;
    const apiMethod = botMatch[2]!;
    if (token !== this.creds.telegram.botToken) {
      sendJson(res, 401, {
        ok: false,
        error_code: 401,
        description: `Unauthorized for /bot${token}/${apiMethod}`,
      });
      return;
    }

    if (apiMethod === "getMe") {
      sendJson(res, 200, {
        ok: true,
        result: {
          id: 90001,
          is_bot: true,
          first_name: "Penguin TG",
          username: "penguin_tg_bot",
          can_read_all_group_messages: true,
        },
      });
      return;
    }

    if (apiMethod === "getUpdates") {
      const offset = typeof body?.offset === "number" ? body.offset : undefined;
      this.telegramPollOffsets.push(offset);
      const filtered = this.telegramQueue.filter((u) => {
        const uid = typeof u.update_id === "number" ? u.update_id : 0;
        return offset === undefined || uid >= offset;
      });
      // Confirm delivered updates below offset
      if (offset !== undefined) {
        for (let i = this.telegramQueue.length - 1; i >= 0; i--) {
          const uid = Number(this.telegramQueue[i]?.update_id ?? 0);
          if (uid < offset) this.telegramQueue.splice(i, 1);
        }
      }
      sendJson(res, 200, { ok: true, result: filtered });
      return;
    }

    if (apiMethod === "getFile") {
      const fileId = String(body?.file_id ?? "");
      sendJson(res, 200, {
        ok: true,
        result: { file_id: fileId, file_path: `files/${fileId}` },
      });
      return;
    }

    if (apiMethod === "sendMessage") {
      this.outboundSends.push({
        platform: "telegram",
        method,
        path: `/bot[REDACTED]/${apiMethod}`,
        body,
        rawText,
        contentType,
      });
      sendJson(res, 200, { ok: true, result: { message_id: ++this.msgIdSeq } });
      return;
    }

    if (apiMethod === "sendPhoto" || apiMethod === "sendDocument") {
      const multi = extractMultipartInfo(rawBuf, contentType);
      const file = multi.files[0];
      const bytes = file?.bytes ?? rawBuf;
      this.uploadedMedia.push({
        platform: "telegram",
        path: `/bot[REDACTED]/${apiMethod}`,
        fileName: file?.fileName,
        sizeBytes: bytes.length,
        bytes,
      });
      this.outboundSends.push({
        platform: "telegram",
        method,
        path: `/bot[REDACTED]/${apiMethod}`,
        body: multi.fields,
        rawText: JSON.stringify(multi.fields),
        contentType,
      });
      sendJson(res, 200, { ok: true, result: { message_id: ++this.msgIdSeq } });
      return;
    }

    if (apiMethod === "createForumTopic") {
      this.actions.push({
        platform: "telegram",
        action: "telegram.topic.create",
        method,
        path: `/bot[REDACTED]/${apiMethod}`,
        body,
      });
      sendJson(res, 200, {
        ok: true,
        result: { message_thread_id: 777, name: String(body?.name ?? "topic") },
      });
      return;
    }

    if (apiMethod === "setMessageReaction") {
      this.actions.push({
        platform: "telegram",
        action: "reaction.add",
        method,
        path: `/bot[REDACTED]/${apiMethod}`,
        body,
      });
      sendJson(res, 200, { ok: true, result: true });
      return;
    }

    if (apiMethod === "getChat") {
      this.actions.push({
        platform: "telegram",
        action: "telegram.chat.info",
        method,
        path: `/bot[REDACTED]/${apiMethod}`,
        body,
      });
      sendJson(res, 200, {
        ok: true,
        result: {
          id: body?.chat_id ?? -10012345,
          type: "supergroup",
          title: "Penguin World 测试群",
          is_forum: true,
        },
      });
      return;
    }

    if (apiMethod === "getChatMember") {
      sendJson(res, 200, {
        ok: true,
        result: {
          status: "administrator",
          can_manage_topics: true,
          can_delete_messages: true,
          can_manage_chat: true,
        },
      });
      return;
    }

    if (apiMethod === "sendChatAction") {
      this.actions.push({
        platform: "telegram",
        action: "telegram.typing",
        method,
        path: `/bot[REDACTED]/${apiMethod}`,
        body,
      });
      sendJson(res, 200, { ok: true, result: true });
      return;
    }

    if (apiMethod === "answerCallbackQuery") {
      this.actions.push({
        platform: "telegram",
        action: "telegram.callback.answer",
        method,
        path: `/bot[REDACTED]/${apiMethod}`,
        body,
      });
      sendJson(res, 200, { ok: true, result: true });
      return;
    }

    if (apiMethod === "editMessageText") {
      this.actions.push({
        platform: "telegram",
        action: "telegram.message.edit",
        method,
        path: `/bot[REDACTED]/${apiMethod}`,
        body,
      });
      sendJson(res, 200, {
        ok: true,
        result: { message_id: body?.message_id ?? 1, text: body?.text ?? "" },
      });
      return;
    }

    if (apiMethod === "deleteMessage") {
      this.actions.push({
        platform: "telegram",
        action: "telegram.message.delete",
        method,
        path: `/bot[REDACTED]/${apiMethod}`,
        body,
      });
      sendJson(res, 200, { ok: true, result: true });
      return;
    }

    sendJson(res, 404, { ok: false, error_code: 404, description: `Unknown method ${apiMethod}` });
  }

  private handleDiscordHttp(
    method: string,
    subpath: string,
    parsedUrl: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawBuf: Buffer,
    body: Record<string, unknown> | null,
    rawText: string,
    contentType: string,
  ): void {
    // Interaction callback does not require Bot Authorization header in Discord REST API!
    const interMatch = /^\/interactions\/([^/]+)\/([^/]+)\/callback$/.exec(subpath);
    if (method === "POST" && interMatch) {
      this.discordInteractionAcks.push({
        interactionId: decodeURIComponent(interMatch[1]!),
        token: decodeURIComponent(interMatch[2]!),
        body: body ?? {},
        receivedAtMs: Date.now(),
      });
      res.writeHead(204);
      res.end();
      return;
    }

    const mediaMatch = /^\/media\/(.+)$/.exec(subpath);
    if (method === "GET" && mediaMatch) {
      const fixture = this.mediaFixtures.get(decodeURIComponent(mediaMatch[1]!));
      if (!fixture) {
        sendJson(res, 404, { message: "Not Found" });
        return;
      }
      res.writeHead(200, { "content-type": fixture.contentType });
      res.end(fixture.bytes);
      return;
    }

    if (req.headers.authorization !== `Bot ${this.creds.discord.botToken}`) {
      sendJson(res, 401, {
        message: `401: Unauthorized (${String(req.headers.authorization ?? "")})`,
        code: 0,
      });
      return;
    }

    if (method === "GET" && subpath === "/users/@me") {
      sendJson(res, 200, {
        id: "1000000001",
        username: "PenguinDiscordBot",
        discriminator: "0",
      });
      return;
    }

    if (method === "GET" && subpath === "/gateway/bot") {
      sendJson(res, 200, { url: this.gatewayUrl("discord") });
      return;
    }

    const histMatch = /^\/channels\/([^/]+)\/messages$/.exec(subpath);
    if (method === "GET" && histMatch) {
      const channelId = decodeURIComponent(histMatch[1]!);
      const limit = Number(parsedUrl.searchParams.get("limit") ?? "20");
      const list = (this.discordHistoryByChannel.get(channelId) ?? []).slice(0, limit);
      sendJson(res, 200, list);
      return;
    }

    if (method === "POST" && histMatch) {
      if (contentType.includes("multipart/form-data")) {
        const multi = extractMultipartInfo(rawBuf, contentType);
        const payload = multi.fields.payload_json
          ? (JSON.parse(multi.fields.payload_json) as Record<string, unknown>)
          : null;
        for (const f of multi.files) {
          this.uploadedMedia.push({
            platform: "discord",
            path: subpath,
            fileName: f.fileName,
            sizeBytes: f.bytes.length,
            bytes: f.bytes,
          });
        }
        this.outboundSends.push({
          platform: "discord",
          method,
          path: subpath,
          body: payload,
          rawText: multi.fields.payload_json ?? "",
          contentType,
        });
      } else {
        this.outboundSends.push({
          platform: "discord",
          method,
          path: subpath,
          body,
          rawText,
          contentType,
        });
      }
      sendJson(res, 200, { id: String(8000000 + ++this.msgIdSeq) });
      return;
    }

    const reactMatch = /^\/channels\/([^/]+)\/messages\/([^/]+)\/reactions\/([^/]+)\/@me$/.exec(subpath);
    if (method === "PUT" && reactMatch) {
      this.actions.push({
        platform: "discord",
        action: "reaction.add",
        method,
        path: subpath,
        body: {
          channelId: decodeURIComponent(reactMatch[1]!),
          messageId: decodeURIComponent(reactMatch[2]!),
          emoji: decodeURIComponent(reactMatch[3]!),
        },
      });
      res.writeHead(204);
      res.end();
      return;
    }

    const typingMatch = /^\/channels\/([^/]+)\/typing$/.exec(subpath);
    if (method === "POST" && typingMatch) {
      this.actions.push({
        platform: "discord",
        action: "discord.typing",
        method,
        path: subpath,
        body: { channelId: decodeURIComponent(typingMatch[1]!) },
      });
      res.writeHead(204);
      res.end();
      return;
    }

    const chanInfoMatch = /^\/channels\/([^/]+)$/.exec(subpath);
    if (method === "GET" && chanInfoMatch) {
      const chId = decodeURIComponent(chanInfoMatch[1]!);
      this.actions.push({
        platform: "discord",
        action: "discord.channel.info",
        method,
        path: subpath,
        body: { channelId: chId },
      });
      sendJson(res, 200, {
        id: chId,
        name: "常规",
        type: 0,
        guild_id: "1380578081592442992",
        rate_limit_per_user: 0,
      });
      return;
    }

    const threadCreateMatch =
      /^\/channels\/([^/]+)(?:\/messages\/([^/]+))?\/threads$/.exec(subpath);
    if (method === "POST" && threadCreateMatch) {
      const parentId = decodeURIComponent(threadCreateMatch[1]!);
      const newThreadId = String(990000000000 + ++this.msgIdSeq);
      this.actions.push({
        platform: "discord",
        action: "discord.thread.create",
        method,
        path: subpath,
        body: { parentId, ...(body ?? {}) },
      });
      sendJson(res, 201, {
        id: newThreadId,
        parent_id: parentId,
        name: String(body?.name ?? "新子帖"),
        type: typeof body?.type === "number" ? body.type : 11,
      });
      return;
    }

    const msgItemMatch = /^\/channels\/([^/]+)\/messages\/([^/]+)$/.exec(subpath);
    if (method === "PATCH" && msgItemMatch) {
      this.actions.push({
        platform: "discord",
        action: "discord.message.edit",
        method,
        path: subpath,
        body: {
          channelId: decodeURIComponent(msgItemMatch[1]!),
          messageId: decodeURIComponent(msgItemMatch[2]!),
          ...(body ?? {}),
        },
      });
      sendJson(res, 200, {
        id: decodeURIComponent(msgItemMatch[2]!),
        content: String(body?.content ?? ""),
      });
      return;
    }
    if (method === "DELETE" && msgItemMatch) {
      this.actions.push({
        platform: "discord",
        action: "discord.message.delete",
        method,
        path: subpath,
        body: {
          channelId: decodeURIComponent(msgItemMatch[1]!),
          messageId: decodeURIComponent(msgItemMatch[2]!),
        },
      });
      res.writeHead(204);
      res.end();
      return;
    }

    sendJson(res, 404, { message: `unknown discord path ${subpath}` });
  }

  private handleWeChatHttp(
    method: string,
    subpath: string,
    parsedUrl: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawBuf: Buffer,
    body: Record<string, unknown> | null,
    rawText: string,
    contentType: string,
  ): void {
    const dlMatch = /^\/cdn\/download\/(.+)$/.exec(subpath);
    if (method === "GET" && dlMatch) {
      const fixture = this.mediaFixtures.get(decodeURIComponent(dlMatch[1]!));
      if (!fixture) {
        sendJson(res, 404, { ret: 404, errmsg: "media_not_found" });
        return;
      }
      res.writeHead(200, { "content-type": fixture.contentType });
      res.end(fixture.bytes);
      return;
    }

    if (method === "POST" && subpath === "/cdn/upload") {
      const filekey = parsedUrl.searchParams.get("filekey") ?? "wx_file";
      this.uploadedMedia.push({
        platform: "wechat",
        path: subpath,
        fileName: filekey,
        sizeBytes: rawBuf.length,
        bytes: rawBuf,
      });
      res.writeHead(200, {
        "x-encrypted-param": `wx_enc_param_${++this.msgIdSeq}`,
        "content-type": "application/octet-stream",
      });
      res.end();
      return;
    }

    if (req.headers.authorization !== `Bearer ${this.creds.wechat.botToken}`) {
      sendJson(res, 200, {
        ret: -14,
        errmsg: `session timeout for ${String(req.headers.authorization ?? "")}`,
      });
      return;
    }

    if (method === "POST" && subpath === "/ilink/bot/getconfig") {
      sendJson(res, 200, { ret: 0, typing_ticket: "wx_typing_ticket_1" });
      return;
    }

    if (method === "POST" && subpath === "/ilink/bot/getupdates") {
      const cursor = typeof body?.get_updates_buf === "string" ? body.get_updates_buf : "";
      this.wechatPollCursors.push(cursor);
      const batch = this.wechatQueue.splice(0, this.wechatQueue.length);
      const nextBuf = batch.length > 0 ? `wx_cursor_${++this.wechatCursorSeq}` : cursor || "wx_cursor_init";
      sendJson(res, 200, { ret: 0, msgs: batch, get_updates_buf: nextBuf });
      return;
    }

    if (method === "POST" && subpath === "/ilink/bot/getuploadurl") {
      const filekey = String(body?.filekey ?? "wx_upload");
      sendJson(res, 200, {
        ret: 0,
        upload_full_url: `http://127.0.0.1:${this.port}/wechat/cdn/upload?filekey=${encodeURIComponent(filekey)}`,
      });
      return;
    }

    if (method === "POST" && subpath === "/ilink/bot/sendmessage") {
      const msg = (body?.msg as Record<string, unknown> | undefined) ?? {};
      if (typeof msg.context_token !== "string" || msg.context_token.trim() === "") {
        sendJson(res, 200, { ret: -2, errmsg: "prepare failed: missing context_token" });
        return;
      }
      this.outboundSends.push({
        platform: "wechat",
        method,
        path: subpath,
        body,
        rawText,
        contentType,
      });
      sendJson(res, 200, { ret: 0 });
      return;
    }

    sendJson(res, 404, { ret: 404, errmsg: `unknown wechat path ${subpath}` });
  }

  private verifyGitHubAppJwt(authHeader: string | undefined): boolean {
    if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
    const token = authHeader.slice("Bearer ".length).trim();
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    try {
      const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as {
        alg?: string;
        typ?: string;
      };
      const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as {
        iss?: string;
        iat?: number;
        exp?: number;
      };
      if (header.alg !== "RS256") return false;
      if (String(payload.iss ?? "") !== this.creds.github.appId) return false;
      if (typeof payload.iat !== "number" || typeof payload.exp !== "number") return false;
      if (payload.exp <= payload.iat) return false;
      if (this.githubPublicKeyPem) {
        const verifier = createVerify("RSA-SHA256");
        verifier.update(`${parts[0]}.${parts[1]}`);
        verifier.end();
        return verifier.verify(this.githubPublicKeyPem, Buffer.from(parts[2]!, "base64url"));
      }
      return parts[2]!.length > 20;
    } catch {
      return false;
    }
  }

  private formatGitHubIssueJson(owner: string, repo: string, rec: MockGitHubIssueRecord): Record<string, unknown> {
    const repoKey = `${owner}/${repo}`;
    const commentCount = (this.githubCommentsByRepo.get(repoKey) ?? []).filter(
      (c) => c.issueNumber === rec.number,
    ).length;
    return {
      id: rec.id,
      number: rec.number,
      title: rec.title,
      body: rec.body,
      state: rec.state,
      user: { id: rec.authorId, login: rec.authorLogin, type: rec.authorType },
      labels: rec.labels.map((name) => ({ name })),
      assignees: rec.assignees.map((login) => ({ login })),
      comments: commentCount,
      html_url: `https://github.com/${owner}/${repo}/${rec.isPullRequest ? "pull" : "issues"}/${rec.number}`,
      created_at: rec.createdAt,
      updated_at: rec.updatedAt,
      ...(rec.isPullRequest
        ? { pull_request: { url: `https://api.github.com/repos/${owner}/${repo}/pulls/${rec.number}` } }
        : {}),
    };
  }

  private formatGitHubCommentJson(owner: string, repo: string, rec: MockGitHubCommentRecord): Record<string, unknown> {
    return {
      id: rec.id,
      body: rec.body,
      user: { id: rec.authorId, login: rec.authorLogin, type: rec.authorType },
      issue_url: `https://api.github.com/repos/${owner}/${repo}/issues/${rec.issueNumber}`,
      html_url: `https://github.com/${owner}/${repo}/issues/${rec.issueNumber}#issuecomment-${rec.id}`,
      created_at: rec.createdAt,
      updated_at: rec.updatedAt,
    };
  }

  private handleGitHubHttp(
    method: string,
    subpath: string,
    parsedUrl: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: Record<string, unknown> | null,
    rawText: string,
    contentType: string,
  ): void {
    const authHeader = req.headers.authorization;

    // 1. App-JWT authenticated routes
    if (method === "GET" && subpath === "/app") {
      if (!this.verifyGitHubAppJwt(authHeader)) {
        sendJson(res, 401, {
          message: `Bad credentials (${String(authHeader ?? "")})`,
        });
        return;
      }
      sendJson(res, 200, {
        id: Number(this.creds.github.appId) || 246810,
        slug: this.creds.github.appSlug,
        name: "Penguin World Bot",
      });
      return;
    }

    const tokenMatch = /^\/app\/installations\/([^/]+)\/access_tokens$/.exec(subpath);
    if (method === "POST" && tokenMatch) {
      const installId = decodeURIComponent(tokenMatch[1]!);
      if (!this.verifyGitHubAppJwt(authHeader)) {
        sendJson(res, 401, { message: `Bad credentials (${String(authHeader ?? "")})` });
        return;
      }
      if (installId !== this.creds.github.installationId) {
        sendJson(res, 404, { message: `Installation ${installId} not found` });
        return;
      }
      sendJson(res, 201, {
        token: this.creds.github.installationToken,
        expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
      });
      return;
    }

    // 2. Installation Access Token authenticated routes
    if (authHeader !== `Bearer ${this.creds.github.installationToken}`) {
      sendJson(res, 401, {
        message: `Unauthorized installation token (${String(authHeader ?? "")})`,
      });
      return;
    }

    if (method === "GET" && subpath === "/installation/repositories") {
      const repos = [...this.githubIssuesByRepo.keys()].map((fullName, idx) => {
        const [owner, name] = fullName.split("/");
        return { id: 7000 + idx, full_name: fullName, name, owner: { login: owner } };
      });
      sendJson(res, 200, { total_count: repos.length, repositories: repos });
      return;
    }

    const repoMatch = /^\/repos\/([^/]+)\/([^/]+)$/.exec(subpath);
    if (method === "GET" && repoMatch) {
      const owner = decodeURIComponent(repoMatch[1]!);
      const repo = decodeURIComponent(repoMatch[2]!);
      if (repo === "missing" || repo === "nonexistent") {
        sendJson(res, 404, { message: "Not Found" });
        return;
      }
      sendJson(res, 200, {
        id: 8001,
        full_name: `${owner}/${repo}`,
        name: repo,
        owner: { login: owner },
        private: false,
      });
      return;
    }

    const repoCommentsMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/comments$/.exec(subpath);
    if (method === "GET" && repoCommentsMatch) {
      const owner = decodeURIComponent(repoCommentsMatch[1]!);
      const repo = decodeURIComponent(repoCommentsMatch[2]!);
      const repoKey = `${owner}/${repo}`;
      const ver = this.githubCommentVersionByRepo.get(repoKey) ?? 0;
      const sinceParam = parsedUrl.searchParams.get("since") ?? "";
      const etag = `W/"gh-comments-${repoKey}-v${ver}"`;
      if (req.headers["if-none-match"] === etag) {
        this.githubEtag304Count++;
        res.writeHead(304, { etag });
        res.end();
        return;
      }
      const sinceMs = sinceParam ? Date.parse(sinceParam) : Number.NaN;
      const all = this.githubCommentsByRepo.get(repoKey) ?? [];
      const filtered = Number.isFinite(sinceMs)
        ? all.filter((c) => Date.parse(c.updatedAt) >= sinceMs)
        : [...all];
      const direction = parsedUrl.searchParams.get("direction") ?? "asc";
      filtered.sort((a, b) =>
        direction === "desc"
          ? Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
          : Date.parse(a.updatedAt) - Date.parse(b.updatedAt),
      );
      const perPage = Number(parsedUrl.searchParams.get("per_page") ?? "30");
      const sliced = filtered.slice(0, Math.max(1, perPage));
      sendJson(
        res,
        200,
        sliced.map((c) => this.formatGitHubCommentJson(owner, repo, c)),
        { etag },
      );
      return;
    }

    const repoIssuesMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues$/.exec(subpath);
    if (method === "GET" && repoIssuesMatch) {
      const owner = decodeURIComponent(repoIssuesMatch[1]!);
      const repo = decodeURIComponent(repoIssuesMatch[2]!);
      const repoKey = `${owner}/${repo}`;
      const ver = this.githubIssueVersionByRepo.get(repoKey) ?? 0;
      const etag = `W/"gh-issues-${repoKey}-v${ver}"`;
      if (req.headers["if-none-match"] === etag) {
        this.githubEtag304Count++;
        res.writeHead(304, { etag });
        res.end();
        return;
      }
      const map = this.githubIssuesByRepo.get(repoKey);
      const list = map ? [...map.values()] : [];
      sendJson(
        res,
        200,
        list.map((i) => this.formatGitHubIssueJson(owner, repo, i)),
        { etag },
      );
      return;
    }

    const issueMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(subpath);
    if (method === "GET" && issueMatch) {
      const owner = decodeURIComponent(issueMatch[1]!);
      const repo = decodeURIComponent(issueMatch[2]!);
      const num = Number(issueMatch[3]);
      const repoKey = `${owner}/${repo}`;
      const rec = this.githubIssuesByRepo.get(repoKey)?.get(num);
      if (!rec) {
        sendJson(res, 404, { message: "Not Found" });
        return;
      }
      this.actions.push({
        platform: "github",
        action: "github.issue.info",
        method,
        path: subpath,
        body: null,
      });
      sendJson(res, 200, this.formatGitHubIssueJson(owner, repo, rec));
      return;
    }

    const issueCommentsMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/.exec(subpath);
    if (method === "GET" && issueCommentsMatch) {
      const owner = decodeURIComponent(issueCommentsMatch[1]!);
      const repo = decodeURIComponent(issueCommentsMatch[2]!);
      const num = Number(issueCommentsMatch[3]);
      const repoKey = `${owner}/${repo}`;
      const perPage = Number(parsedUrl.searchParams.get("per_page") ?? "30");
      const comments = (this.githubCommentsByRepo.get(repoKey) ?? [])
        .filter((c) => c.issueNumber === num)
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
        .slice(0, Math.max(1, perPage));
      sendJson(
        res,
        200,
        comments.map((c) => this.formatGitHubCommentJson(owner, repo, c)),
      );
      return;
    }

    if (method === "POST" && issueCommentsMatch) {
      const owner = decodeURIComponent(issueCommentsMatch[1]!);
      const repo = decodeURIComponent(issueCommentsMatch[2]!);
      const num = Number(issueCommentsMatch[3]);
      const text = typeof body?.body === "string" ? body.body : "";
      this.outboundSends.push({
        platform: "github",
        method,
        path: subpath,
        body,
        rawText,
        contentType,
      });
      const commentId = this.enqueueGitHubComment(owner, repo, num, {
        body: text,
        authorLogin: `${this.creds.github.appSlug}[bot]`,
        authorId: 99001,
        authorType: "Bot",
      });
      const created = (this.githubCommentsByRepo.get(`${owner}/${repo}`) ?? []).find(
        (c) => c.id === commentId,
      )!;
      sendJson(res, 201, this.formatGitHubCommentJson(owner, repo, created));
      return;
    }

    const labelsMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/labels$/.exec(subpath);
    if (method === "POST" && labelsMatch) {
      const owner = decodeURIComponent(labelsMatch[1]!);
      const repo = decodeURIComponent(labelsMatch[2]!);
      const num = Number(labelsMatch[3]);
      const repoKey = `${owner}/${repo}`;
      const incoming = Array.isArray(body?.labels)
        ? body.labels.map((l) => String(l).trim()).filter(Boolean)
        : [];
      const rec = this.githubIssuesByRepo.get(repoKey)?.get(num);
      if (rec) {
        for (const label of incoming) {
          if (!rec.labels.includes(label)) rec.labels.push(label);
        }
      }
      this.actions.push({
        platform: "github",
        action: "github.label.add",
        method,
        path: subpath,
        body,
      });
      const resultingLabels = rec ? rec.labels : incoming;
      sendJson(
        res,
        200,
        resultingLabels.map((name) => ({ name })),
      );
      return;
    }

    const commentReactMatch =
      /^\/repos\/([^/]+)\/([^/]+)\/issues\/comments\/([^/]+)\/reactions$/.exec(subpath);
    if (method === "POST" && commentReactMatch) {
      this.actions.push({
        platform: "github",
        action: "reaction.add",
        method,
        path: subpath,
        body: {
          commentId: decodeURIComponent(commentReactMatch[3]!),
          ...(body ?? {}),
        },
      });
      sendJson(res, 201, {
        id: ++this.githubIdSeq,
        content: String(body?.content ?? "+1"),
      });
      return;
    }

    const issueReactMatch = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/reactions$/.exec(subpath);
    if (method === "POST" && issueReactMatch) {
      this.actions.push({
        platform: "github",
        action: "reaction.add",
        method,
        path: subpath,
        body: {
          issueNumber: Number(issueReactMatch[3]),
          ...(body ?? {}),
        },
      });
      sendJson(res, 201, {
        id: ++this.githubIdSeq,
        content: String(body?.content ?? "+1"),
      });
      return;
    }

    sendJson(res, 404, { message: `unknown github path ${subpath}` });
  }
}
