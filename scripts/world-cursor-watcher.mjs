#!/usr/bin/env node
/**
 * Penguin × World — Zero-Hardcoding Periodic Cursor Watcher Reference Script
 *
 * Pure atomic composition over `/api/world/...` with ZERO third-party dependencies:
 *   1. `GET /api/world/cursors`                        (read persisted consumer cursor)
 *   2. `GET /api/world/scopes/:scopeKey/messages`      (incremental pull via `sinceSeq`)
 *   3. Optional Case-1 idle reply:
 *      `POST /api/world/runtime/send` with `replyToMessageId` when the latest inbound message
 *      has waited >= `--idle-reply-sec` seconds with no subsequent outbound reply
 *   4. `PUT /api/world/cursors`                        (persist advanced cursorSeq)
 *
 * Usage:
 *   node scripts/world-cursor-watcher.mjs --server http://127.0.0.1:7369 --scope qq/bot1/group/10001 --once --json
 *   node scripts/world-cursor-watcher.mjs --server http://127.0.0.1:7369 --scope qq/bot1/group/10001 \
 *     --consumer unanswered-3m --interval-sec 30 --idle-reply-sec 180 \
 *     --reply-text "看到这个问题已等待 3 分钟，我先来协助查看一下。"
 */

import process from "node:process";

function printHelp() {
  process.stdout.write(
    [
      "Penguin × World Periodic Cursor Watcher (Zero-Dependency Reference Script)",
      "",
      "Usage:",
      "  node scripts/world-cursor-watcher.mjs --server <url> --scope <scopeKey> [options]",
      "",
      "Options:",
      "  --server <url>          Penguin Server base URL (or PENGUIN_SERVER_URL)",
      "  --scope <scopeKey>      Target World scopeKey (e.g. qq/bot1/group/10001)",
      "  --consumer <name>       Persisted cursor consumer name (default: cursor-watcher)",
      "  --cookie <cookie>       Optional auth Cookie header (or PENGUIN_COOKIE)",
      "  --token <token>         Optional Bearer token or k=v Cookie (or PENGUIN_AUTH_TOKEN)",
      "  --once                  Run a single sweep and exit 0",
      "  --interval-sec <n>      Polling interval in seconds when looping (default: 30)",
      "  --limit <n>             Max messages fetched per sweep (default: 50)",
      "  --idle-reply-sec <n>    Optional Case-1 threshold: reply if latest inbound msg waited >= N sec",
      "  --reply-text <text>     Reply body used with --idle-reply-sec",
      "  --json                  Emit structured JSON summary per sweep",
      "  -h, --help              Show this help message",
      "",
    ].join("\n"),
  );
}

function parseArgs(argv) {
  const opts = {
    server: process.env.PENGUIN_SERVER_URL?.trim() || "",
    scope: "",
    consumer: "cursor-watcher",
    cookie: process.env.PENGUIN_COOKIE?.trim() || "",
    token: process.env.PENGUIN_AUTH_TOKEN?.trim() || "",
    once: false,
    intervalSec: 30,
    limit: 50,
    idleReplySec: undefined,
    replyText: "你好！看到这个问题已等待了一段时间，我先来协助查看一下。",
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (arg === "--once") {
      opts.once = true;
      continue;
    }
    if (arg === "--json") {
      opts.json = true;
      continue;
    }

    const eqIdx = arg.indexOf("=");
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const nextVal = () => {
      if (eqIdx >= 0) return arg.slice(eqIdx + 1);
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for flag ${flag}`);
      }
      i += 1;
      return argv[i];
    };

    switch (flag) {
      case "--server":
        opts.server = nextVal().trim();
        break;
      case "--scope":
        opts.scope = nextVal().trim();
        break;
      case "--consumer":
        opts.consumer = nextVal().trim() || "cursor-watcher";
        break;
      case "--cookie":
        opts.cookie = nextVal().trim();
        break;
      case "--token":
        opts.token = nextVal().trim();
        break;
      case "--interval-sec": {
        const n = Number(nextVal());
        if (!Number.isFinite(n) || n <= 0) throw new Error("--interval-sec must be a positive number");
        opts.intervalSec = n;
        break;
      }
      case "--limit": {
        const n = Number(nextVal());
        if (!Number.isInteger(n) || n < 1) throw new Error("--limit must be a positive integer");
        opts.limit = Math.min(500, n);
        break;
      }
      case "--idle-reply-sec": {
        const n = Number(nextVal());
        if (!Number.isFinite(n) || n < 0) throw new Error("--idle-reply-sec must be a non-negative number");
        opts.idleReplySec = n;
        break;
      }
      case "--reply-text":
        opts.replyText = nextVal();
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function redactSecrets(text, secrets) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function buildAuthHeaders(token, cookie) {
  const headers = { Accept: "application/json" };
  if (cookie) {
    headers.Cookie = cookie;
  }
  if (token) {
    if (token.includes("=")) {
      headers.Cookie = headers.Cookie ? `${headers.Cookie}; ${token}` : token;
    } else {
      headers.Authorization = `Bearer ${token}`;
    }
  }
  return headers;
}

async function apiRequest(baseUrl, method, apiPath, body, opts) {
  const url = `${baseUrl}${apiPath}`;
  const headers = buildAuthHeaders(opts.token, opts.cookie);
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const resp = await fetch(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await resp.text();
  let data = null;
  if (text.trim().length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  if (!resp.ok) {
    const msg =
      data?.error?.message ||
      data?.message ||
      (typeof data?.error === "string" ? data.error : `HTTP ${resp.status}`);
    throw new Error(
      redactSecrets(`${method} ${apiPath} failed (${resp.status}): ${msg}`, [opts.token, opts.cookie]),
    );
  }
  return data;
}

async function runSweep(baseUrl, opts) {
  const nowMs = Date.now();

  // 1. Read persisted cursor
  const cursorQs = new URLSearchParams({
    consumer: opts.consumer,
    scopeKey: opts.scope,
  }).toString();
  const cursorResp = await apiRequest(baseUrl, "GET", `/api/world/cursors?${cursorQs}`, undefined, opts);
  const existingCursor =
    cursorResp?.cursor !== undefined
      ? cursorResp.cursor
      : Array.isArray(cursorResp?.cursors)
        ? cursorResp.cursors.find((c) => c.consumer === opts.consumer && c.scopeKey === opts.scope) ?? null
        : null;
  const prevSeq =
    typeof existingCursor?.cursorSeq === "number" && Number.isFinite(existingCursor.cursorSeq)
      ? existingCursor.cursorSeq
      : 0;

  // 2. Pull incremental messages after prevSeq
  const historyQs = new URLSearchParams({
    sinceSeq: String(prevSeq),
    limit: String(opts.limit),
  }).toString();
  const encodedScope = encodeURIComponent(opts.scope);
  const historyResp = await apiRequest(
    baseUrl,
    "GET",
    `/api/world/scopes/${encodedScope}/messages?${historyQs}`,
    undefined,
    opts,
  );
  const messages = Array.isArray(historyResp?.messages) ? historyResp.messages : [];
  const sortedMessages = [...messages].sort((a, b) => Number(a.id ?? 0) - Number(b.id ?? 0));
  const maxMsgId = sortedMessages.reduce((acc, m) => Math.max(acc, Number(m.id ?? 0)), prevSeq);
  const latestSeq =
    typeof historyResp?.latestSeq === "number" && Number.isFinite(historyResp.latestSeq)
      ? Math.max(historyResp.latestSeq, maxMsgId)
      : maxMsgId;

  let nextSeq = prevSeq;
  let cursorAdvanced = false;
  let idleReply = null;
  let pendingIdle = null;
  let cursorMeta = { lastSweepAt: new Date(nowMs).toISOString(), seenCount: sortedMessages.length };

  if (opts.idleReplySec === undefined) {
    // Pure incremental watcher: advance cursor to highest observed seq
    if (latestSeq > prevSeq) {
      nextSeq = latestSeq;
      cursorAdvanced = true;
    }
  } else if (sortedMessages.length > 0) {
    // Case 1: reply if latest message is inbound and older than idleReplySec with no subsequent outbound reply
    const lastMsg = sortedMessages[sortedMessages.length - 1];
    if (lastMsg.direction === "outbound") {
      nextSeq = Math.max(prevSeq, Number(lastMsg.id ?? prevSeq));
      cursorAdvanced = nextSeq > prevSeq;
    } else {
      const createdAtMs = Number(lastMsg.createdAtMs ?? nowMs);
      const ageSec = Math.max(0, (nowMs - createdAtMs) / 1000);
      if (ageSec >= opts.idleReplySec) {
        const sendResp = await apiRequest(
          baseUrl,
          "POST",
          "/api/world/runtime/send",
          {
            scopeKey: opts.scope,
            text: opts.replyText,
            replyToMessageId: lastMsg.eventId,
          },
          opts,
        );
        idleReply = {
          attempted: true,
          ok: Boolean(sendResp?.ok),
          targetEventId: lastMsg.eventId,
          targetSeq: Number(lastMsg.id ?? 0),
          ageSec: Math.round(ageSec),
          reason: sendResp?.reason ?? "",
          ...(sendResp?.receipt?.id ? { receiptId: sendResp.receipt.id } : {}),
        };
        if (sendResp?.ok) {
          nextSeq = Math.max(prevSeq, Number(lastMsg.id ?? prevSeq), latestSeq);
          cursorAdvanced = nextSeq > prevSeq;
          cursorMeta = {
            ...cursorMeta,
            lastRepliedEventId: lastMsg.eventId,
          };
        }
      } else {
        // Hold cursor before this unanswered inbound message until idle threshold elapses
        pendingIdle = {
          eventId: lastMsg.eventId,
          seq: Number(lastMsg.id ?? 0),
          ageSec: Math.round(ageSec),
          remainingSec: Math.ceil(opts.idleReplySec - ageSec),
        };
      }
    }
  }

  // 4. Persist advanced cursor
  if (cursorAdvanced) {
    await apiRequest(
      baseUrl,
      "PUT",
      "/api/world/cursors",
      {
        consumer: opts.consumer,
        scopeKey: opts.scope,
        cursorSeq: nextSeq,
        metadata: cursorMeta,
      },
      opts,
    );
  }

  return {
    ok: true,
    at: new Date(nowMs).toISOString(),
    consumer: opts.consumer,
    scopeKey: opts.scope,
    prevSeq,
    nextSeq,
    latestSeq,
    cursorAdvanced,
    fetchedCount: sortedMessages.length,
    ...(idleReply ? { idleReply } : {}),
    ...(pendingIdle ? { pendingIdle } : {}),
  };
}

function emitSummary(summary, opts) {
  const secrets = [opts.token, opts.cookie];
  if (opts.json) {
    process.stdout.write(`${redactSecrets(JSON.stringify(summary), secrets)}\n`);
    return;
  }
  const parts = [
    `[${summary.at}] [${summary.consumer}] ${summary.scopeKey}`,
    `fetched=${summary.fetchedCount}`,
    `cursor=${summary.prevSeq}->${summary.nextSeq} (latest=${summary.latestSeq})`,
  ];
  if (summary.idleReply) {
    parts.push(
      `idleReply=${summary.idleReply.ok ? "sent" : "failed"}(to=${summary.idleReply.targetEventId}, age=${summary.idleReply.ageSec}s)`,
    );
  }
  if (summary.pendingIdle) {
    parts.push(
      `pendingIdle(event=${summary.pendingIdle.eventId}, wait=${summary.pendingIdle.remainingSec}s)`,
    );
  }
  process.stdout.write(`${redactSecrets(parts.join(" | "), secrets)}\n`);
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
    return;
  }

  if (opts.help) {
    printHelp();
    return;
  }

  if (!opts.server) {
    process.stderr.write("Error: --server <url> (or PENGUIN_SERVER_URL) is required.\n");
    process.exitCode = 1;
    return;
  }
  if (!opts.scope) {
    process.stderr.write("Error: --scope <scopeKey> is required.\n");
    process.exitCode = 1;
    return;
  }

  let baseUrl;
  try {
    const parsed = new URL(opts.server);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Only http:// and https:// URLs are supported.");
    }
    baseUrl = opts.server.replace(/\/+$/, "");
  } catch (err) {
    process.stderr.write(`Error: invalid --server URL: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
    return;
  }

  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (!stopping) {
    try {
      const summary = await runSweep(baseUrl, opts);
      emitSummary(summary, opts);
    } catch (err) {
      const safeErr = redactSecrets(
        err instanceof Error ? err.message : String(err),
        [opts.token, opts.cookie],
      );
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ ok: false, error: safeErr })}\n`);
      } else {
        process.stderr.write(`Sweep error: ${safeErr}\n`);
      }
      if (opts.once) {
        process.exitCode = 1;
        return;
      }
    }

    if (opts.once || stopping) break;
    await new Promise((resolve) => setTimeout(resolve, Math.max(100, Math.floor(opts.intervalSec * 1000))));
  }
}

await main();
