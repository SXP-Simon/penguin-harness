import type { Migration } from "../migration.js";

export const worldMessaging: Migration = {
  name: "2026-12-18-world-messaging",
  // Additive: five new tables for opt-in local message history and World multi-to-many
  // Scope<->Session bindings, Agent account auto-session rules, and local approvals.
  swapSafe: true,
  up(db) {
    db.exec(`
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

      CREATE TABLE IF NOT EXISTS world_bindings (
        name            TEXT PRIMARY KEY,
        scope_key       TEXT NOT NULL,
        session_id      TEXT NOT NULL,
        bot_id          TEXT NOT NULL,
        platform        TEXT NOT NULL,
        chat_kind       TEXT NOT NULL DEFAULT 'group',
        chat_label      TEXT NOT NULL,
        topic_label     TEXT,
        on_mode         TEXT NOT NULL DEFAULT 'mention',
        observe         INTEGER NOT NULL DEFAULT 0,
        back_mode       TEXT NOT NULL DEFAULT 'reply',
        emit_mode       TEXT NOT NULL DEFAULT 'final',
        split_lines     INTEGER NOT NULL DEFAULT 0,
        render_markdown INTEGER NOT NULL DEFAULT 1,
        retain_history  INTEGER NOT NULL DEFAULT 0,
        enabled         INTEGER NOT NULL DEFAULT 1,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_world_bindings_session ON world_bindings(session_id);
      CREATE INDEX IF NOT EXISTS idx_world_bindings_scope ON world_bindings(scope_key);

      CREATE TABLE IF NOT EXISTS world_accounts (
        name            TEXT PRIMARY KEY,
        platform        TEXT NOT NULL,
        bot_id          TEXT NOT NULL,
        bot_label       TEXT NOT NULL,
        agent_id        TEXT NOT NULL,
        auto_session    INTEGER NOT NULL DEFAULT 1,
        default_on_mode TEXT NOT NULL DEFAULT 'mention',
        default_back    TEXT NOT NULL DEFAULT 'reply',
        retain_history  INTEGER NOT NULL DEFAULT 0,
        enabled         INTEGER NOT NULL DEFAULT 1,
        config_json     TEXT NOT NULL DEFAULT '{}',
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_world_accounts_bot ON world_accounts(platform, bot_id);

      CREATE TABLE IF NOT EXISTS world_approvals (
        id               TEXT PRIMARY KEY,
        kind             TEXT NOT NULL,
        status           TEXT NOT NULL DEFAULT 'pending',
        title            TEXT NOT NULL,
        summary          TEXT NOT NULL,
        impact           TEXT NOT NULL,
        source_scope_key TEXT,
        target_scope_key TEXT,
        session_id       TEXT,
        requested_by     TEXT,
        payload_json     TEXT NOT NULL DEFAULT '{}',
        created_at       TEXT NOT NULL,
        resolved_at      TEXT,
        resolved_by      TEXT,
        resolution_note  TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_world_approvals_status ON world_approvals(status, created_at DESC);
    `);
  },
  down(db) {
    db.exec(`
      DROP TABLE IF EXISTS world_approvals;
      DROP TABLE IF EXISTS world_accounts;
      DROP TABLE IF EXISTS world_bindings;
      DROP TABLE IF EXISTS messaging_history_messages;
      DROP TABLE IF EXISTS messaging_history_scopes;
    `);
  },
};
