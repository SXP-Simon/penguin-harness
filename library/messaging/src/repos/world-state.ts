/**
 * SQLite-backed persistence for World multi-to-many bindings (`world_bindings`),
 * Agent-to-Bot account auto-session rules (`world_accounts`), and local visual
 * approvals (`world_approvals`).
 */
import { randomUUID } from "node:crypto";
import { Component, Use } from "@prismshadow/penguin-core/kernel";
import type { Db } from "@prismshadow/penguin-library-db";
import type { WorldState } from "../messaging.js";
import type {
  WorldAccountRecord,
  WorldApprovalKind,
  WorldApprovalRecord,
  WorldApprovalStatus,
  WorldBackMode,
  WorldBindingRecord,
  WorldChatKind,
  WorldEmitMode,
  WorldOnMode,
  WorldPlatform,
} from "../world-vocabulary.js";

const APPROVAL_KIND_LABELS: Readonly<Record<WorldApprovalKind, string>> = {
  cross_group_share: "跨群信息共享",
  group_reopen: "单群重开授权",
  file_send: "外部文件发送",
};

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || raw === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function mapBindingRow(r: Record<string, unknown>): WorldBindingRecord {
  const topicLabel = typeof r.topic_label === "string" && r.topic_label !== "" ? r.topic_label : undefined;
  return {
    name: r.name as string,
    scopeKey: r.scope_key as string,
    sessionId: r.session_id as string,
    botId: r.bot_id as string,
    platform: r.platform as WorldPlatform,
    chatKind: (r.chat_kind === "private" ? "private" : "group") as WorldChatKind,
    chatLabel: r.chat_label as string,
    ...(topicLabel ? { topicLabel } : {}),
    on: (r.on_mode === "off" || r.on_mode === "all" ? r.on_mode : "mention") as WorldOnMode,
    observe: Number(r.observe) === 1,
    back: (r.back_mode === "off" || r.back_mode === "send" ? r.back_mode : "reply") as WorldBackMode,
    emit: (r.emit_mode === "each" ? "each" : "final") as WorldEmitMode,
    split: Number(r.split_lines) === 1,
    markdown: Number(r.render_markdown) === 1,
    retainHistory: Number(r.retain_history) === 1,
    enabled: Number(r.enabled) === 1,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function mapAccountRow(r: Record<string, unknown>): WorldAccountRecord {
  return {
    name: r.name as string,
    platform: r.platform as WorldPlatform,
    botId: r.bot_id as string,
    botLabel: r.bot_label as string,
    agentId: r.agent_id as string,
    autoSession: Number(r.auto_session) === 1,
    defaultOn: (r.default_on_mode === "off" || r.default_on_mode === "all"
      ? r.default_on_mode
      : "mention") as WorldOnMode,
    defaultBack: (r.default_back === "off" || r.default_back === "send"
      ? r.default_back
      : "reply") as WorldBackMode,
    retainHistory: Number(r.retain_history) === 1,
    enabled: Number(r.enabled) === 1,
    config: parseJsonObject(r.config_json),
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function mapApprovalRow(r: Record<string, unknown>): WorldApprovalRecord {
  const kind = (
    r.kind === "group_reopen" || r.kind === "file_send" ? r.kind : "cross_group_share"
  ) as WorldApprovalKind;
  const status = (
    r.status === "approved" || r.status === "rejected" ? r.status : "pending"
  ) as WorldApprovalStatus;
  return {
    id: r.id as string,
    kind,
    kindLabel: APPROVAL_KIND_LABELS[kind],
    status,
    title: r.title as string,
    summary: r.summary as string,
    impact: r.impact as string,
    ...(typeof r.source_scope_key === "string" && r.source_scope_key !== ""
      ? { sourceScopeKey: r.source_scope_key }
      : {}),
    ...(typeof r.target_scope_key === "string" && r.target_scope_key !== ""
      ? { targetScopeKey: r.target_scope_key }
      : {}),
    ...(typeof r.session_id === "string" && r.session_id !== "" ? { sessionId: r.session_id } : {}),
    ...(typeof r.requested_by === "string" && r.requested_by !== ""
      ? { requestedBy: r.requested_by }
      : {}),
    payload: parseJsonObject(r.payload_json),
    createdAt: r.created_at as string,
    ...(typeof r.resolved_at === "string" && r.resolved_at !== "" ? { resolvedAt: r.resolved_at } : {}),
    ...(typeof r.resolved_by === "string" && r.resolved_by !== "" ? { resolvedBy: r.resolved_by } : {}),
    ...(typeof r.resolution_note === "string" && r.resolution_note !== ""
      ? { resolutionNote: r.resolution_note }
      : {}),
  };
}

export interface UpsertWorldBindingInput {
  name: string;
  scopeKey: string;
  sessionId: string;
  botId: string;
  platform: WorldPlatform;
  chatKind?: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  on?: WorldOnMode;
  observe?: boolean;
  back?: WorldBackMode;
  emit?: WorldEmitMode;
  split?: boolean;
  markdown?: boolean;
  retainHistory?: boolean;
  enabled?: boolean;
}

export interface PatchWorldBindingInput {
  sessionId?: string;
  chatLabel?: string;
  topicLabel?: string | null;
  on?: WorldOnMode;
  observe?: boolean;
  back?: WorldBackMode;
  emit?: WorldEmitMode;
  split?: boolean;
  markdown?: boolean;
  retainHistory?: boolean;
  enabled?: boolean;
}

export interface UpsertWorldAccountInput {
  name: string;
  platform: WorldPlatform;
  botId: string;
  botLabel: string;
  agentId: string;
  autoSession?: boolean;
  defaultOn?: WorldOnMode;
  defaultBack?: WorldBackMode;
  retainHistory?: boolean;
  enabled?: boolean;
  config?: Record<string, unknown>;
}

export interface CreateWorldApprovalInput {
  id?: string;
  kind: WorldApprovalKind;
  title: string;
  summary: string;
  impact: string;
  sourceScopeKey?: string;
  targetScopeKey?: string;
  sessionId?: string;
  requestedBy?: string;
  payload?: Record<string, unknown>;
}

@Component()
export class WorldStateRepo implements WorldState {
  @Use() private readonly db!: Db;
  private initialized = false;

  private ensureSchema(): void {
    if (this.initialized) return;
    this.db.exec(`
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
    this.initialized = true;
  }

  // ---- Bindings ----

  listBindings(): WorldBindingRecord[] {
    this.ensureSchema();
    const rows = this.db
      .prepare("SELECT * FROM world_bindings ORDER BY updated_at DESC, name ASC")
      .all() as Record<string, unknown>[];
    return rows.map(mapBindingRow);
  }

  findBinding(name: string): WorldBindingRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare("SELECT * FROM world_bindings WHERE name = ?")
      .get(name) as Record<string, unknown> | undefined;
    return row ? mapBindingRow(row) : null;
  }

  upsertBinding(input: UpsertWorldBindingInput): WorldBindingRecord {
    this.ensureSchema();
    const now = new Date().toISOString();
    const existing = this.findBinding(input.name);
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO world_bindings
             (name, scope_key, session_id, bot_id, platform, chat_kind, chat_label, topic_label,
              on_mode, observe, back_mode, emit_mode, split_lines, render_markdown, retain_history,
              enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.name,
          input.scopeKey,
          input.sessionId,
          input.botId,
          input.platform,
          input.chatKind ?? "group",
          input.chatLabel,
          input.topicLabel ?? null,
          input.on ?? "mention",
          input.observe === true ? 1 : 0,
          input.back ?? "reply",
          input.emit ?? "final",
          input.split === true ? 1 : 0,
          input.markdown === false ? 0 : 1,
          input.retainHistory === true ? 1 : 0,
          input.enabled === false ? 0 : 1,
          now,
          now,
        );
    } else {
      this.db
        .prepare(
          `UPDATE world_bindings
             SET scope_key = ?, session_id = ?, bot_id = ?, platform = ?, chat_kind = ?,
                 chat_label = ?, topic_label = ?, on_mode = ?, observe = ?, back_mode = ?,
                 emit_mode = ?, split_lines = ?, render_markdown = ?, retain_history = ?,
                 enabled = ?, updated_at = ?
           WHERE name = ?`,
        )
        .run(
          input.scopeKey,
          input.sessionId,
          input.botId,
          input.platform,
          input.chatKind ?? existing.chatKind,
          input.chatLabel,
          input.topicLabel !== undefined ? input.topicLabel : (existing.topicLabel ?? null),
          input.on ?? existing.on,
          (input.observe ?? existing.observe) ? 1 : 0,
          input.back ?? existing.back,
          input.emit ?? existing.emit,
          (input.split ?? existing.split) ? 1 : 0,
          (input.markdown ?? existing.markdown) ? 1 : 0,
          (input.retainHistory ?? existing.retainHistory) ? 1 : 0,
          (input.enabled ?? existing.enabled) ? 1 : 0,
          now,
          input.name,
        );
    }
    return this.findBinding(input.name)!;
  }

  patchBinding(name: string, patch: PatchWorldBindingInput): WorldBindingRecord | null {
    this.ensureSchema();
    const existing = this.findBinding(name);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE world_bindings
           SET session_id = ?, chat_label = ?, topic_label = ?, on_mode = ?, observe = ?,
               back_mode = ?, emit_mode = ?, split_lines = ?, render_markdown = ?,
               retain_history = ?, enabled = ?, updated_at = ?
         WHERE name = ?`,
      )
      .run(
        patch.sessionId ?? existing.sessionId,
        patch.chatLabel ?? existing.chatLabel,
        patch.topicLabel === null ? null : (patch.topicLabel ?? existing.topicLabel ?? null),
        patch.on ?? existing.on,
        (patch.observe ?? existing.observe) ? 1 : 0,
        patch.back ?? existing.back,
        patch.emit ?? existing.emit,
        (patch.split ?? existing.split) ? 1 : 0,
        (patch.markdown ?? existing.markdown) ? 1 : 0,
        (patch.retainHistory ?? existing.retainHistory) ? 1 : 0,
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        now,
        name,
      );
    return this.findBinding(name);
  }

  deleteBinding(name: string): WorldBindingRecord | null {
    this.ensureSchema();
    const existing = this.findBinding(name);
    if (!existing) return null;
    this.db.prepare("DELETE FROM world_bindings WHERE name = ?").run(name);
    return existing;
  }

  // ---- Accounts (Agent-to-Bot autoSession rules) ----

  listAccounts(): WorldAccountRecord[] {
    this.ensureSchema();
    const rows = this.db
      .prepare("SELECT * FROM world_accounts ORDER BY updated_at DESC, name ASC")
      .all() as Record<string, unknown>[];
    return rows.map(mapAccountRow);
  }

  findAccount(name: string): WorldAccountRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare("SELECT * FROM world_accounts WHERE name = ?")
      .get(name) as Record<string, unknown> | undefined;
    return row ? mapAccountRow(row) : null;
  }

  upsertAccount(input: UpsertWorldAccountInput): WorldAccountRecord {
    this.ensureSchema();
    const now = new Date().toISOString();
    const existing = this.findAccount(input.name);
    const configJson = JSON.stringify(input.config ?? existing?.config ?? {});
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO world_accounts
             (name, platform, bot_id, bot_label, agent_id, auto_session, default_on_mode,
              default_back, retain_history, enabled, config_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.name,
          input.platform,
          input.botId,
          input.botLabel,
          input.agentId,
          input.autoSession === false ? 0 : 1,
          input.defaultOn ?? "mention",
          input.defaultBack ?? "reply",
          input.retainHistory === true ? 1 : 0,
          input.enabled === false ? 0 : 1,
          configJson,
          now,
          now,
        );
    } else {
      this.db
        .prepare(
          `UPDATE world_accounts
             SET platform = ?, bot_id = ?, bot_label = ?, agent_id = ?, auto_session = ?,
                 default_on_mode = ?, default_back = ?, retain_history = ?, enabled = ?,
                 config_json = ?, updated_at = ?
           WHERE name = ?`,
        )
        .run(
          input.platform,
          input.botId,
          input.botLabel,
          input.agentId,
          (input.autoSession ?? existing.autoSession) ? 1 : 0,
          input.defaultOn ?? existing.defaultOn,
          input.defaultBack ?? existing.defaultBack,
          (input.retainHistory ?? existing.retainHistory) ? 1 : 0,
          (input.enabled ?? existing.enabled) ? 1 : 0,
          configJson,
          now,
          input.name,
        );
    }
    return this.findAccount(input.name)!;
  }

  deleteAccount(name: string): boolean {
    this.ensureSchema();
    const res = this.db.prepare("DELETE FROM world_accounts WHERE name = ?").run(name);
    return Number(res.changes ?? 0) > 0;
  }

  // ---- Approvals ----

  listApprovals(status?: WorldApprovalStatus): WorldApprovalRecord[] {
    this.ensureSchema();
    const rows = status
      ? (this.db
          .prepare("SELECT * FROM world_approvals WHERE status = ? ORDER BY created_at DESC")
          .all(status) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT * FROM world_approvals
             ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC`,
          )
          .all() as Record<string, unknown>[]);
    return rows.map(mapApprovalRow);
  }

  findApproval(id: string): WorldApprovalRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare("SELECT * FROM world_approvals WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapApprovalRow(row) : null;
  }

  createApproval(input: CreateWorldApprovalInput): WorldApprovalRecord {
    this.ensureSchema();
    const id = input.id ?? `apr_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO world_approvals
           (id, kind, status, title, summary, impact, source_scope_key, target_scope_key,
            session_id, requested_by, payload_json, created_at)
         VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.kind,
        input.title,
        input.summary,
        input.impact,
        input.sourceScopeKey ?? null,
        input.targetScopeKey ?? null,
        input.sessionId ?? null,
        input.requestedBy ?? null,
        JSON.stringify(input.payload ?? {}),
        now,
      );
    return this.findApproval(id)!;
  }

  resolveApproval(
    id: string,
    decision: "approved" | "rejected",
    resolvedBy: string,
    note?: string,
  ): WorldApprovalRecord | null {
    this.ensureSchema();
    const existing = this.findApproval(id);
    if (!existing) return null;
    if (existing.status !== "pending") return existing;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE world_approvals
           SET status = ?, resolved_at = ?, resolved_by = ?, resolution_note = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(decision, now, resolvedBy, note ?? null, id);
    return this.findApproval(id);
  }
}
