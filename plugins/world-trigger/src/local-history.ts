import type { DatabaseSync } from "node:sqlite";
import { check } from "./delivery.js";

export const DEFAULT_MAX_MESSAGES = 200;
export const MAX_MESSAGES_LIMIT = 2000;
export const DEFAULT_TTL_MS = 7 * 24 * 3600_000;
export const MIN_TTL_MS = 60_000;
export const MAX_TTL_MS = 90 * 24 * 3600_000;
const MAX_BODY_CHARS = 8000;

const SCOPE_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const FIELD_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const ALLOWED_MEDIA = new Set(["image", "voice", "file", "unsupported"]);

// Defense-in-depth filters: raw control commands and credential/secret strings
// must never be written to the local persistent message store.
const CONTROL_COMMAND_RE =
  /(?:^\s*\/(?:pair|confirm|link)\b|\b\/(?:pair|confirm)\s+[a-f0-9]{16,64}\b|联接码\s+[a-f0-9]{24}\b)/i;
const RAW_SECRET_RE = new RegExp(
  [
    "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----",
    "\\bBearer\\s+[A-Za-z0-9._~+/-]{24,}=*",
    "\\bsk-[A-Za-z0-9_-]{20,}\\b",
    "\\bgh[pousr]_[A-Za-z0-9]{20,}\\b",
    "\\b(?:WORLD_TOKEN|WORLD_HOOK_TOKEN|WORLD_AGENT_TOKEN|PENGUIN_API_TOKEN|PENGUIN_IM_TOKEN|appSecret)\\s*[:=]\\s*[\"']?[A-Za-z0-9._~+/-]{12,}",
  ].join("|"),
  "i",
);

export type LocalHistoryPolicy = {
  scopeKey: string;
  retain: boolean;
  maxMessages: number;
  ttlMs: number;
  updatedAt: number;
};

export type LocalHistoryPolicyInput = {
  retain: boolean;
  maxMessages?: number;
  ttlMs?: number;
};

export type LocalHistoryEntryInput = {
  scopeKey: string;
  eventId: string;
  platform: string;
  kind: "group" | "private";
  sender: string;
  text: string;
  media?: readonly string[];
  mentioned?: boolean;
  receivedAt?: number;
  control?: unknown;
};

export type LocalHistoryMessage = {
  eventId: string;
  platform: string;
  kind: "group" | "private";
  sender: string;
  text: string;
  media: string[];
  mentioned: boolean;
  receivedAt: number;
};

export type LocalHistoryQuery = {
  scopeKey: string;
  limit?: number;
  sinceMs?: number;
};

export type LocalHistoryResult = {
  source: "local_db";
  coverage: "partial";
  complete: false;
  messages: LocalHistoryMessage[];
};

type Access = {
  transaction: <T>(fn: () => T) => T;
  now?: () => number;
};

export function validateScopeKey(value: unknown): string {
  check(typeof value === "string" && SCOPE_KEY_RE.test(value), "invalid_scope_key");
  return value;
}

export function isForbiddenHistoryContent(text: string): boolean {
  return CONTROL_COMMAND_RE.test(text) || RAW_SECRET_RE.test(text);
}

function validateMaxMessages(value: unknown): number {
  if (value === undefined) return DEFAULT_MAX_MESSAGES;
  check(
    typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= 1 &&
      value <= MAX_MESSAGES_LIMIT,
    "invalid_max_messages",
  );
  return value;
}

function validateTtlMs(value: unknown): number {
  if (value === undefined) return DEFAULT_TTL_MS;
  check(
    typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= MIN_TTL_MS &&
      value <= MAX_TTL_MS,
    "invalid_ttl_ms",
  );
  return value;
}

function validateFieldId(value: unknown, code: string): string {
  check(typeof value === "string" && FIELD_ID_RE.test(value), code);
  return value;
}

function validateLimit(value: unknown): number {
  if (value === undefined) return 50;
  check(
    typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= 1 &&
      value <= MAX_MESSAGES_LIMIT,
    "invalid_limit",
  );
  return value;
}

function validateSinceMs(value: unknown): number | null {
  if (value === undefined) return null;
  check(
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
    "invalid_since_ms",
  );
  return value;
}

// Opt-in, per-scope SQLite message history for platforms without remote
// history APIs (QQ, Telegram, WeChat). Default is OFF with zero writes.
export class LocalHistoryStore {
  private readonly now: () => number;

  constructor(
    private readonly db: DatabaseSync,
    private readonly access: Access = {
      transaction(fn) {
        db.exec("BEGIN IMMEDIATE");
        try {
          const result = fn();
          db.exec("COMMIT");
          return result;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },
    },
  ) {
    this.now = access.now ?? Date.now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS local_history_policy (
        scope_key TEXT PRIMARY KEY,
        retain INTEGER NOT NULL DEFAULT 0,
        max_messages INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_MESSAGES},
        ttl_ms INTEGER NOT NULL DEFAULT ${DEFAULT_TTL_MS},
        updated_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS local_history_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_key TEXT NOT NULL,
        event_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        kind TEXT NOT NULL,
        sender TEXT NOT NULL,
        text TEXT NOT NULL,
        media_json TEXT NOT NULL DEFAULT '[]',
        mentioned INTEGER NOT NULL DEFAULT 0,
        received_at INTEGER NOT NULL,
        UNIQUE(scope_key, event_id)
      );
      CREATE INDEX IF NOT EXISTS idx_local_history_scope_time
        ON local_history_messages(scope_key, received_at DESC, id DESC);
    `);
  }

  private tx<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    return this.access.transaction(fn);
  }

  getPolicy(scopeKey: string): LocalHistoryPolicy {
    const key = validateScopeKey(scopeKey);
    const row = this.db
      .prepare(
        "SELECT retain, max_messages, ttl_ms, updated_at FROM local_history_policy WHERE scope_key=?",
      )
      .get(key) as
      | { retain: number; max_messages: number; ttl_ms: number; updated_at: number }
      | undefined;
    if (!row) {
      return {
        scopeKey: key,
        retain: false,
        maxMessages: DEFAULT_MAX_MESSAGES,
        ttlMs: DEFAULT_TTL_MS,
        updatedAt: 0,
      };
    }
    return {
      scopeKey: key,
      retain: Number(row.retain) === 1,
      maxMessages: Number(row.max_messages),
      ttlMs: Number(row.ttl_ms),
      updatedAt: Number(row.updated_at),
    };
  }

  setPolicy(scopeKey: string, input: LocalHistoryPolicyInput): LocalHistoryPolicy {
    const key = validateScopeKey(scopeKey);
    check(
      input && typeof input === "object" && !Array.isArray(input) && typeof input.retain === "boolean",
      "invalid_history_policy",
    );
    const current = this.getPolicy(key);
    const maxMessages =
      input.maxMessages === undefined ? current.maxMessages : validateMaxMessages(input.maxMessages);
    const ttlMs = input.ttlMs === undefined ? current.ttlMs : validateTtlMs(input.ttlMs);
    const updatedAt = this.now();
    return this.tx(() => {
      this.db
        .prepare(
          `INSERT INTO local_history_policy(scope_key, retain, max_messages, ttl_ms, updated_at)
           VALUES (?,?,?,?,?)
           ON CONFLICT(scope_key) DO UPDATE SET
             retain=excluded.retain,
             max_messages=excluded.max_messages,
             ttl_ms=excluded.ttl_ms,
             updated_at=excluded.updated_at`,
        )
        .run(key, input.retain ? 1 : 0, maxMessages, ttlMs, updatedAt);
      if (input.retain) this.pruneUnlocked(key, maxMessages, ttlMs, updatedAt);
      return {
        scopeKey: key,
        retain: input.retain,
        maxMessages,
        ttlMs,
        updatedAt,
      };
    });
  }

  record(entry: LocalHistoryEntryInput): boolean {
    const key = validateScopeKey(entry.scopeKey);
    // Strict default-off guard: return immediately with zero writes when disabled.
    const policy = this.getPolicy(key);
    if (!policy.retain) return false;
    if (entry.control !== undefined && entry.control !== null) return false;
    check(typeof entry.text === "string" && entry.text.length <= MAX_BODY_CHARS, "invalid_text");
    if (isForbiddenHistoryContent(entry.text)) return false;

    const eventId = validateFieldId(entry.eventId, "invalid_event_id");
    const platform = validateFieldId(entry.platform, "invalid_platform");
    check(entry.kind === "group" || entry.kind === "private", "invalid_kind");
    const sender = validateFieldId(entry.sender, "invalid_sender");
    const media = entry.media ?? [];
    check(
      Array.isArray(media) &&
        media.length <= 4 &&
        media.every((item) => typeof item === "string" && ALLOWED_MEDIA.has(item)),
      "invalid_media",
    );
    const receivedAt = entry.receivedAt ?? this.now();
    check(
      typeof receivedAt === "number" && Number.isSafeInteger(receivedAt) && receivedAt >= 0,
      "invalid_timestamp",
    );
    const mentioned = entry.mentioned === true ? 1 : 0;

    return this.tx(() => {
      // Re-check inside write lock so a concurrent disable/purge cannot race.
      const latest = this.getPolicy(key);
      if (!latest.retain) return false;
      const now = Math.max(this.now(), receivedAt);
      if (receivedAt < now - latest.ttlMs) return false;
      const inserted =
        this.db
          .prepare(
            `INSERT OR IGNORE INTO local_history_messages
             (scope_key, event_id, platform, kind, sender, text, media_json, mentioned, received_at)
             VALUES (?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            key,
            eventId,
            platform,
            entry.kind,
            sender,
            entry.text,
            JSON.stringify([...media]),
            mentioned,
            receivedAt,
          ).changes === 1;
      this.pruneUnlocked(key, latest.maxMessages, latest.ttlMs, now);
      return inserted;
    });
  }

  private pruneUnlocked(scopeKey: string, maxMessages: number, ttlMs: number, now: number): number {
    const cutoff = now - ttlMs;
    const expired = this.db
      .prepare("DELETE FROM local_history_messages WHERE scope_key=? AND received_at < ?")
      .run(scopeKey, cutoff).changes;
    const overflow = this.db
      .prepare(
        `DELETE FROM local_history_messages
         WHERE scope_key=? AND id NOT IN (
           SELECT id FROM local_history_messages
           WHERE scope_key=?
           ORDER BY received_at DESC, id DESC
           LIMIT ?
         )`,
      )
      .run(scopeKey, scopeKey, maxMessages).changes;
    return Number(expired) + Number(overflow);
  }

  prune(scopeKey: string, now = this.now()): number {
    const key = validateScopeKey(scopeKey);
    const policy = this.getPolicy(key);
    return this.tx(() => this.pruneUnlocked(key, policy.maxMessages, policy.ttlMs, now));
  }

  queryLocalHistory(query: LocalHistoryQuery): LocalHistoryResult {
    const key = validateScopeKey(query.scopeKey);
    const limit = validateLimit(query.limit);
    const sinceMs = validateSinceMs(query.sinceMs);
    const policy = this.getPolicy(key);
    const cutoff = this.now() - policy.ttlMs;

    // Prune expired records when retention is active so stale items never surface.
    if (policy.retain) {
      this.tx(() => this.pruneUnlocked(key, policy.maxMessages, policy.ttlMs, this.now()));
    }

    const floor = sinceMs === null ? cutoff : Math.max(sinceMs, cutoff);
    const rows = this.db
      .prepare(
        `SELECT event_id, platform, kind, sender, text, media_json, mentioned, received_at
         FROM local_history_messages
         WHERE scope_key=? AND received_at >= ?
         ORDER BY received_at DESC, id DESC
         LIMIT ?`,
      )
      .all(key, floor, limit) as Array<{
      event_id: string;
      platform: string;
      kind: "group" | "private";
      sender: string;
      text: string;
      media_json: string;
      mentioned: number;
      received_at: number;
    }>;

    const messages: LocalHistoryMessage[] = rows.reverse().map((row) => ({
      eventId: String(row.event_id),
      platform: String(row.platform),
      kind: row.kind === "private" ? "private" : "group",
      sender: String(row.sender),
      text: String(row.text),
      media: JSON.parse(String(row.media_json)) as string[],
      mentioned: Number(row.mentioned) === 1,
      receivedAt: Number(row.received_at),
    }));

    return {
      source: "local_db",
      coverage: "partial",
      complete: false,
      messages,
    };
  }

  purgeLocalHistory(
    scopeKey: string,
    { resetPolicy = false }: { resetPolicy?: boolean } = {},
  ): { purged: number } {
    const key = validateScopeKey(scopeKey);
    return this.tx(() => {
      const purged = Number(
        this.db.prepare("DELETE FROM local_history_messages WHERE scope_key=?").run(key).changes,
      );
      if (resetPolicy) {
        this.db.prepare("DELETE FROM local_history_policy WHERE scope_key=?").run(key);
      }
      return { purged };
    });
  }

  count(scopeKey?: string): number {
    if (scopeKey === undefined) {
      return Number(
        this.db.prepare("SELECT COUNT(*) AS n FROM local_history_messages").get()?.n ?? 0,
      );
    }
    const key = validateScopeKey(scopeKey);
    return Number(
      this.db
        .prepare("SELECT COUNT(*) AS n FROM local_history_messages WHERE scope_key=?")
        .get(key)?.n ?? 0,
    );
  }
}

export function queryLocalHistory(
  store: LocalHistoryStore,
  query: LocalHistoryQuery,
): LocalHistoryResult {
  return store.queryLocalHistory(query);
}

export function purgeLocalHistory(
  store: LocalHistoryStore,
  scopeKey: string,
  options?: { resetPolicy?: boolean },
): { purged: number } {
  return store.purgeLocalHistory(scopeKey, options);
}
