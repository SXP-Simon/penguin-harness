/**
 * SQLite-backed opt-in local message history store (Contract 2).
 *
 * Security & privacy invariants:
 * - Default OFF per scope (`retain = false`): `append()` performs ZERO writes when disabled.
 * - Strict `scopeKey` isolation: queries, pruning, and purges never read or touch other scopes.
 * - Bounded storage: every write prunes expired entries (`ttlMs`) and excess entries (`maxMessages`).
 * - Always reports `{ source: 'local_db', coverage: 'partial', complete: false }` so callers
 *   and users never mistake a local cache for full platform message history.
 */
import { Component, Use } from "@prismshadow/penguin-core/kernel";
import type { Db } from "@prismshadow/penguin-library-db";
import type { MessagingHistory } from "../messaging.js";
import type {
  WorldHistoryAttachment,
  WorldHistoryMessage,
  WorldHistoryPolicy,
  WorldPlatform,
  WorldScopeMessagesResponse,
} from "../world-vocabulary.js";

export const DEFAULT_HISTORY_MAX_MESSAGES = 200;
export const DEFAULT_HISTORY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface AppendHistoryMessageInput {
  scopeKey: string;
  eventId: string;
  platform: WorldPlatform;
  senderId: string;
  senderLabel?: string;
  direction?: "inbound" | "outbound";
  body: string;
  attachments?: WorldHistoryAttachment[];
  createdAtMs?: number;
}

export interface QueryHistoryOptions {
  limit?: number;
  sinceMs?: number;
  sinceSeq?: number;
  beforeSeq?: number;
  nowMs?: number;
}

function parseAttachments(raw: unknown): WorldHistoryAttachment[] | undefined {
  if (typeof raw !== "string" || raw === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    return parsed as WorldHistoryAttachment[];
  } catch {
    return undefined;
  }
}

function mapMessageRow(r: Record<string, unknown>): WorldHistoryMessage {
  const attachments = parseAttachments(r.attachments_json);
  const senderLabel = typeof r.sender_label === "string" && r.sender_label !== "" ? r.sender_label : undefined;
  return {
    id: Number(r.id),
    scopeKey: r.scope_key as string,
    eventId: r.event_id as string,
    platform: r.platform as WorldPlatform,
    senderId: r.sender_id as string,
    ...(senderLabel ? { senderLabel } : {}),
    direction: r.direction === "outbound" ? "outbound" : "inbound",
    body: r.body as string,
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    createdAtMs: Number(r.created_at_ms),
  };
}

@Component()
export class MessagingHistoryRepo implements MessagingHistory {
  @Use() private readonly db!: Db;
  private initialized = false;

  private ensureSchema(): void {
    if (this.initialized) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messaging_history_scopes (
        scope_key    TEXT PRIMARY KEY,
        retain       INTEGER NOT NULL DEFAULT 0,
        max_messages INTEGER NOT NULL DEFAULT 200,
        ttl_ms       INTEGER NOT NULL DEFAULT 604800000,
        updated_at   TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messaging_history_messages (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_key        TEXT NOT NULL,
        event_id         TEXT NOT NULL,
        platform         TEXT NOT NULL,
        sender_id        TEXT NOT NULL,
        sender_label     TEXT,
        direction        TEXT NOT NULL DEFAULT 'inbound',
        body             TEXT NOT NULL,
        attachments_json TEXT,
        created_at_ms    INTEGER NOT NULL,
        UNIQUE(scope_key, event_id)
      );
      CREATE INDEX IF NOT EXISTS idx_messaging_history_scope_time
        ON messaging_history_messages(scope_key, created_at_ms DESC, id DESC);
    `);
    this.initialized = true;
  }

  getPolicy(scopeKey: string): WorldHistoryPolicy {
    this.ensureSchema();
    const row = this.db
      .prepare("SELECT * FROM messaging_history_scopes WHERE scope_key = ?")
      .get(scopeKey) as Record<string, unknown> | undefined;
    if (!row) {
      return {
        scopeKey,
        retain: false,
        maxMessages: DEFAULT_HISTORY_MAX_MESSAGES,
        ttlMs: DEFAULT_HISTORY_TTL_MS,
      };
    }
    return {
      scopeKey: row.scope_key as string,
      retain: Number(row.retain) === 1,
      maxMessages: Math.max(1, Number(row.max_messages)),
      ttlMs: Math.max(1_000, Number(row.ttl_ms)),
      updatedAt: row.updated_at as string,
    };
  }

  listPolicies(): WorldHistoryPolicy[] {
    this.ensureSchema();
    const rows = this.db
      .prepare("SELECT * FROM messaging_history_scopes ORDER BY scope_key")
      .all() as Record<string, unknown>[];
    return rows.map((row) => ({
      scopeKey: row.scope_key as string,
      retain: Number(row.retain) === 1,
      maxMessages: Math.max(1, Number(row.max_messages)),
      ttlMs: Math.max(1_000, Number(row.ttl_ms)),
      updatedAt: row.updated_at as string,
    }));
  }

  setPolicy(
    scopeKey: string,
    patch: { retain: boolean; maxMessages?: number; ttlMs?: number; purgeOnDisable?: boolean },
  ): WorldHistoryPolicy {
    this.ensureSchema();
    const current = this.getPolicy(scopeKey);
    const retain = patch.retain;
    const maxMessages = Math.max(1, Math.min(5_000, Math.floor(patch.maxMessages ?? current.maxMessages)));
    const ttlMs = Math.max(1_000, Math.floor(patch.ttlMs ?? current.ttlMs));
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO messaging_history_scopes (scope_key, retain, max_messages, ttl_ms, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (scope_key)
         DO UPDATE SET retain = excluded.retain, max_messages = excluded.max_messages,
                       ttl_ms = excluded.ttl_ms, updated_at = excluded.updated_at`,
      )
      .run(scopeKey, retain ? 1 : 0, maxMessages, ttlMs, now);

    if (!retain && patch.purgeOnDisable) {
      this.purgeScope(scopeKey);
    } else if (retain) {
      this.pruneScope(scopeKey, maxMessages, ttlMs, Date.now());
    }

    return this.getPolicy(scopeKey);
  }

  /**
   * Appends a message to local history ONLY when the scope explicitly opted in (`retain: true`).
   * Performs zero writes when retention is OFF.
   */
  append(input: AppendHistoryMessageInput, nowMs = Date.now()): boolean {
    this.ensureSchema();
    const policy = this.getPolicy(input.scopeKey);
    if (!policy.retain) return false;

    const createdAtMs = input.createdAtMs ?? nowMs;
    const attachmentsJson =
      input.attachments && input.attachments.length > 0 ? JSON.stringify(input.attachments) : null;

    this.db
      .prepare(
        `INSERT OR IGNORE INTO messaging_history_messages
           (scope_key, event_id, platform, sender_id, sender_label, direction, body, attachments_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.scopeKey,
        input.eventId,
        input.platform,
        input.senderId,
        input.senderLabel ?? null,
        input.direction ?? "inbound",
        input.body,
        attachmentsJson,
        createdAtMs,
      );

    this.pruneScope(input.scopeKey, policy.maxMessages, policy.ttlMs, nowMs);
    return true;
  }

  /** Queries stored local messages for one scope (oldest -> newest within the selected window). */
  query(scopeKey: string, options: QueryHistoryOptions = {}): WorldScopeMessagesResponse {
    this.ensureSchema();
    const policy = this.getPolicy(scopeKey);
    const nowMs = options.nowMs ?? Date.now();
    if (policy.retain) {
      this.pruneScope(scopeKey, policy.maxMessages, policy.ttlMs, nowMs);
    }
    const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 30)));
    let rows: Record<string, unknown>[];
    let alreadyAscending = false;
    if (options.sinceSeq !== undefined && Number.isFinite(options.sinceSeq)) {
      const sinceSeq = Math.max(0, Math.floor(options.sinceSeq));
      rows = this.db
        .prepare(
          `SELECT * FROM messaging_history_messages
           WHERE scope_key = ? AND id > ?
           ORDER BY id ASC
           LIMIT ?`,
        )
        .all(scopeKey, sinceSeq, limit) as Record<string, unknown>[];
      alreadyAscending = true;
    } else if (options.beforeSeq !== undefined && Number.isFinite(options.beforeSeq)) {
      const beforeSeq = Math.max(1, Math.floor(options.beforeSeq));
      rows = this.db
        .prepare(
          `SELECT * FROM messaging_history_messages
           WHERE scope_key = ? AND id < ?
           ORDER BY id DESC
           LIMIT ?`,
        )
        .all(scopeKey, beforeSeq, limit) as Record<string, unknown>[];
    } else if (options.sinceMs !== undefined) {
      rows = this.db
        .prepare(
          `SELECT * FROM messaging_history_messages
           WHERE scope_key = ? AND created_at_ms >= ?
           ORDER BY created_at_ms DESC, id DESC
           LIMIT ?`,
        )
        .all(scopeKey, options.sinceMs, limit) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare(
          `SELECT * FROM messaging_history_messages
           WHERE scope_key = ?
           ORDER BY created_at_ms DESC, id DESC
           LIMIT ?`,
        )
        .all(scopeKey, limit) as Record<string, unknown>[];
    }

    const mapped = rows.map(mapMessageRow);
    const messages = alreadyAscending ? mapped : mapped.reverse();
    const maxRow = this.db
      .prepare("SELECT MAX(id) AS max_id FROM messaging_history_messages WHERE scope_key = ?")
      .get(scopeKey) as { max_id?: number | null } | undefined;
    const latestSeq =
      typeof maxRow?.max_id === "number" && Number.isFinite(maxRow.max_id) ? maxRow.max_id : 0;
    return {
      source: "local_db",
      coverage: "partial",
      complete: false,
      scopeKey,
      retained: policy.retain,
      count: this.countScope(scopeKey),
      latestSeq,
      messages,
    };
  }

  countScope(scopeKey: string): number {
    this.ensureSchema();
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM messaging_history_messages WHERE scope_key = ?")
      .get(scopeKey) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  purgeScope(scopeKey: string): number {
    this.ensureSchema();
    const res = this.db
      .prepare("DELETE FROM messaging_history_messages WHERE scope_key = ?")
      .run(scopeKey);
    return Number(res.changes ?? 0);
  }

  private pruneScope(scopeKey: string, maxMessages: number, ttlMs: number, nowMs: number): void {
    const cutoff = nowMs - ttlMs;
    this.db
      .prepare("DELETE FROM messaging_history_messages WHERE scope_key = ? AND created_at_ms < ?")
      .run(scopeKey, cutoff);

    // Keep strictly the newest `maxMessages` rows for this scope only.
    this.db
      .prepare(
        `DELETE FROM messaging_history_messages
         WHERE scope_key = ?
           AND id NOT IN (
             SELECT id FROM messaging_history_messages
             WHERE scope_key = ?
             ORDER BY created_at_ms DESC, id DESC
             LIMIT ?
           )`,
      )
      .run(scopeKey, scopeKey, maxMessages);
  }
}
