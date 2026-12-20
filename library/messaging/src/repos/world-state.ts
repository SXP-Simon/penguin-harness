/**
 * SQLite-backed persistence for World multi-to-many bindings (`world_bindings`),
 * Agent-to-Bot account auto-session rules (`world_accounts`), and local visual
 * approvals (`world_approvals`).
 */
import { randomUUID } from "node:crypto";
import { Component, Use } from "@prismshadow/penguin-core/kernel";
import type { Db } from "@prismshadow/penguin-library-db";
import type { WorldState } from "../messaging.js";
import {
  normalizeWorldGroupJoinPolicy,
  normalizeWorldHookFilterDirection,
  normalizeWorldHookFilterOnError,
  normalizeWorldSessionGranularity,
  normalizeWorldTurnProgressMode,
  type WorldAccountRecord,
  type WorldApprovalEffect,
  WorldApprovalKind,
  WorldApprovalRecord,
  WorldApprovalStatus,
  WorldBackMode,
  WorldBindingRecord,
  WorldChatKind,
  WorldCursorRecord,
  WorldDiscoveredScope,
  WorldEmitMode,
  type WorldHookFilterDirection,
  type WorldHookFilterOnError,
  type WorldHookFilterRule,
  type WorldInboundFilterKind,
  type WorldInboundFilterRule,
  WorldOnMode,
  WorldPlatform,
  type WorldQuestionOption,
  type WorldQuestionRecord,
  type WorldQuestionStatus,
  WorldRecentSpeakerRecord,
  type WorldWorkerRunRecord,
  type WorldWorkerRunStatus,
} from "../world-vocabulary.js";

const APPROVAL_KIND_LABELS: Readonly<Record<WorldApprovalKind, string>> = {
  cross_group_share: "跨群信息共享",
  group_reopen: "单群重开授权",
  file_send: "外部文件发送",
  github_pr_merge: "合并 GitHub PR",
};

const APPROVAL_STATUS_LABELS: Readonly<Record<WorldApprovalStatus, string>> = {
  pending: "待确认",
  approved: "已批准",
  rejected: "已拒绝",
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
    allowProactiveTool: r.allow_proactive_tool === undefined ? true : Number(r.allow_proactive_tool) === 1,
    syncDesktopOutput: r.sync_desktop_output === undefined ? false : Number(r.sync_desktop_output) === 1,
    ...(typeof r.inbound_filter === "string" && r.inbound_filter.trim() !== ""
      ? { inboundFilter: r.inbound_filter.trim() }
      : {}),
    ...(typeof r.outbound_filter === "string" && r.outbound_filter.trim() !== ""
      ? { outboundFilter: r.outbound_filter.trim() }
      : {}),
    enabled: Number(r.enabled) === 1,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function mapAccountRow(r: Record<string, unknown>): WorldAccountRecord {
  const config = parseJsonObject(r.config_json);
  const sessionGranularity = normalizeWorldSessionGranularity(config.sessionGranularity);
  const groupJoinPolicy = normalizeWorldGroupJoinPolicy(config.groupJoinPolicy);
  const turnProgressMode = normalizeWorldTurnProgressMode(config.turnProgressMode);
  const accountSessionId =
    typeof config.accountSessionId === "string" && config.accountSessionId.trim() !== ""
      ? config.accountSessionId.trim()
      : undefined;
  return {
    name: r.name as string,
    platform: r.platform as WorldPlatform,
    botId: r.bot_id as string,
    botLabel: r.bot_label as string,
    agentId: r.agent_id as string,
    autoSession: Number(r.auto_session) === 1,
    sessionGranularity,
    groupJoinPolicy,
    turnProgressMode,
    ...(accountSessionId ? { accountSessionId } : {}),
    defaultOn: (r.default_on_mode === "off" || r.default_on_mode === "all"
      ? r.default_on_mode
      : "mention") as WorldOnMode,
    defaultBack: (r.default_back === "off" || r.default_back === "send"
      ? r.default_back
      : "reply") as WorldBackMode,
    retainHistory: Number(r.retain_history) === 1,
    enabled: Number(r.enabled) === 1,
    config,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function mapApprovalRow(r: Record<string, unknown>): WorldApprovalRecord {
  const kind = (
    r.kind === "group_reopen" ||
    r.kind === "file_send" ||
    r.kind === "github_pr_merge"
      ? r.kind
      : "cross_group_share"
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
    viewVersion:
      typeof r.view_version === "number" && Number.isFinite(r.view_version) && r.view_version >= 1
        ? Math.floor(r.view_version)
        : 1,
    createdAt: r.created_at as string,
    ...(typeof r.resolved_at === "string" && r.resolved_at !== "" ? { resolvedAt: r.resolved_at } : {}),
    ...(typeof r.resolved_by === "string" && r.resolved_by !== "" ? { resolvedBy: r.resolved_by } : {}),
    ...(typeof r.resolution_note === "string" && r.resolution_note !== ""
      ? { resolutionNote: r.resolution_note }
      : {}),
  };
}

function mapDiscoveredScopeRow(r: Record<string, unknown>): WorldDiscoveredScope {
  const topicLabel = typeof r.topic_label === "string" && r.topic_label !== "" ? r.topic_label : undefined;
  const senderId = typeof r.sender_id === "string" && r.sender_id !== "" ? r.sender_id : undefined;
  const firstMessagePreview =
    typeof r.first_message_preview === "string" && r.first_message_preview !== ""
      ? r.first_message_preview
      : undefined;
  const rawCount = Number(r.message_count);
  return {
    scopeKey: r.scope_key as string,
    platform: r.platform as WorldPlatform,
    botId: r.bot_id as string,
    chatKind: (r.chat_kind === "private" ? "private" : "group") as WorldChatKind,
    chatLabel: r.chat_label as string,
    ...(topicLabel ? { topicLabel } : {}),
    ...(senderId ? { senderId } : {}),
    ...(firstMessagePreview ? { firstMessagePreview } : {}),
    whitelistHint: r.whitelist_hint as string,
    messageCount: Number.isFinite(rawCount) && rawCount >= 1 ? Math.floor(rawCount) : 1,
    discoveredAt: r.discovered_at as string,
    lastSeenAt: r.last_seen_at as string,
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
  allowProactiveTool?: boolean;
  syncDesktopOutput?: boolean;
  inboundFilter?: string;
  outboundFilter?: string;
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
  allowProactiveTool?: boolean;
  syncDesktopOutput?: boolean;
  inboundFilter?: string | null;
  outboundFilter?: string | null;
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

export interface UpsertWorldDiscoveredScopeInput {
  scopeKey: string;
  platform: WorldPlatform;
  botId: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  senderId?: string;
  firstMessagePreview?: string;
  whitelistHint: string;
  seenAt?: string;
}

export interface UpsertWorldRecentSpeakerInput {
  platform: WorldPlatform;
  botId: string;
  senderId: string;
  senderLabel?: string;
  scopeKey: string;
  chatLabel: string;
  seenAt?: string;
}

export interface UpsertWorldCursorInput {
  consumer: string;
  scopeKey: string;
  cursorSeq: number;
  metadata?: Record<string, unknown>;
  updatedAt?: string;
}

export interface UpsertWorldInboundFilterInput {
  name: string;
  scopeKey: string;
  direction?: WorldHookFilterDirection;
  bindingName?: string;
  kind: WorldInboundFilterKind;
  config?: Record<string, unknown>;
  onError?: WorldHookFilterOnError;
  enabled?: boolean;
}

export interface UpsertWorldWorkerRunInput {
  sessionId: string;
  scopeKey: string;
  parentSessionId?: string;
  notifyScopeKey?: string;
  repoPath?: string;
  worktreePath?: string;
  branch?: string;
  promptPreview?: string;
  status?: WorldWorkerRunStatus;
  summary?: string;
  prUrl?: string;
  startedAt?: string;
  updatedAt?: string;
}

export interface UpsertWorldQuestionInput {
  id: string;
  scopeKey: string;
  sessionId?: string;
  question: string;
  options: WorldQuestionOption[];
  allowedSenderIds?: string[];
  status?: WorldQuestionStatus;
  selectedOptionId?: string;
  answerText?: string;
  answeredBy?: string;
  messageId?: string;
  renderMode?: "buttons" | "text";
  expiresAt: string;
  createdAt?: string;
  updatedAt?: string;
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

export interface ResolveApprovalGuardedInput {
  decision: "approved" | "rejected";
  resolvedBy: string;
  note?: string;
  viewVersion?: number;
  interactionId?: string;
}

export type ResolveApprovalGuardedResult =
  | { status: "not_found" }
  | {
      status: "duplicate";
      approval: WorldApprovalRecord;
      cachedEffect?: WorldApprovalEffect;
    }
  | {
      status: "stale_view";
      approval: WorldApprovalRecord;
      currentViewVersion: number;
      reason: string;
    }
  | {
      status: "already_resolved";
      approval: WorldApprovalRecord;
      reason: string;
    }
  | {
      status: "accepted";
      approval: WorldApprovalRecord;
    };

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
        allow_proactive_tool INTEGER NOT NULL DEFAULT 1,
        sync_desktop_output  INTEGER NOT NULL DEFAULT 0,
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
        view_version     INTEGER NOT NULL DEFAULT 1,
        created_at       TEXT NOT NULL,
        resolved_at      TEXT,
        resolved_by      TEXT,
        resolution_note  TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_world_approvals_status ON world_approvals(status, created_at DESC);

      CREATE TABLE IF NOT EXISTS world_interaction_receipts (
        interaction_id TEXT PRIMARY KEY,
        approval_id    TEXT NOT NULL,
        decision       TEXT NOT NULL,
        response_json  TEXT NOT NULL DEFAULT '{}',
        created_at     TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_world_interaction_approval ON world_interaction_receipts(approval_id);

      CREATE TABLE IF NOT EXISTS world_discovered_scopes (
        scope_key             TEXT PRIMARY KEY,
        platform              TEXT NOT NULL,
        bot_id                TEXT NOT NULL,
        chat_kind             TEXT NOT NULL,
        chat_label            TEXT NOT NULL,
        topic_label           TEXT,
        sender_id             TEXT,
        first_message_preview TEXT,
        whitelist_hint        TEXT NOT NULL,
        message_count         INTEGER NOT NULL DEFAULT 1,
        discovered_at         TEXT NOT NULL,
        last_seen_at          TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_world_discovered_scopes_seen ON world_discovered_scopes(last_seen_at DESC);

      CREATE TABLE IF NOT EXISTS world_recent_speakers (
        platform      TEXT NOT NULL,
        bot_id        TEXT NOT NULL,
        sender_id     TEXT NOT NULL,
        sender_label  TEXT,
        scope_key     TEXT NOT NULL,
        chat_label    TEXT NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 1,
        last_seen_at  TEXT NOT NULL,
        PRIMARY KEY (platform, bot_id, sender_id)
      );
      CREATE INDEX IF NOT EXISTS idx_world_recent_speakers_seen ON world_recent_speakers(platform, bot_id, last_seen_at DESC);

      CREATE TABLE IF NOT EXISTS world_cursors (
        consumer      TEXT NOT NULL,
        scope_key     TEXT NOT NULL,
        cursor_seq    INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        updated_at    TEXT NOT NULL,
        PRIMARY KEY (consumer, scope_key)
      );
      CREATE INDEX IF NOT EXISTS idx_world_cursors_scope ON world_cursors(scope_key);

      CREATE TABLE IF NOT EXISTS world_inbound_filters (
        name        TEXT PRIMARY KEY,
        scope_key   TEXT NOT NULL,
        kind        TEXT NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}',
        enabled     INTEGER NOT NULL DEFAULT 1,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_world_inbound_filters_scope ON world_inbound_filters(scope_key);

      CREATE TABLE IF NOT EXISTS world_worker_runs (
        session_id        TEXT PRIMARY KEY,
        scope_key         TEXT NOT NULL,
        parent_session_id TEXT,
        notify_scope_key  TEXT,
        repo_path         TEXT,
        worktree_path     TEXT,
        branch            TEXT,
        prompt_preview    TEXT,
        status            TEXT NOT NULL DEFAULT 'running',
        summary           TEXT,
        pr_url            TEXT,
        started_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_world_worker_runs_scope ON world_worker_runs(scope_key, updated_at DESC);

      CREATE TABLE IF NOT EXISTS world_questions (
        id                   TEXT PRIMARY KEY,
        scope_key            TEXT NOT NULL,
        session_id           TEXT,
        question             TEXT NOT NULL,
        options_json         TEXT NOT NULL DEFAULT '[]',
        allowed_senders_json TEXT,
        status               TEXT NOT NULL DEFAULT 'pending',
        selected_option_id   TEXT,
        answer_text          TEXT,
        answered_by          TEXT,
        message_id           TEXT,
        render_mode          TEXT,
        expires_at           TEXT NOT NULL,
        created_at           TEXT NOT NULL,
        updated_at           TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_world_questions_scope ON world_questions(scope_key, updated_at DESC);
    `);
    // Non-breaking additive migration for existing SQLite databases created before Round 3 / Round 7.1.
    try {
      const cols = this.db.prepare("PRAGMA table_info(world_approvals)").all() as Array<{ name?: string }>;
      if (!cols.some((c) => c.name === "view_version")) {
        this.db.exec("ALTER TABLE world_approvals ADD COLUMN view_version INTEGER NOT NULL DEFAULT 1");
      }
    } catch {
      // Ignore if column already exists or database engine does not require migration.
    }
    try {
      const bcols = this.db.prepare("PRAGMA table_info(world_bindings)").all() as Array<{ name?: string }>;
      if (!bcols.some((c) => c.name === "allow_proactive_tool")) {
        this.db.exec("ALTER TABLE world_bindings ADD COLUMN allow_proactive_tool INTEGER NOT NULL DEFAULT 1");
      }
      if (!bcols.some((c) => c.name === "sync_desktop_output")) {
        this.db.exec("ALTER TABLE world_bindings ADD COLUMN sync_desktop_output INTEGER NOT NULL DEFAULT 0");
      }
      if (!bcols.some((c) => c.name === "inbound_filter")) {
        this.db.exec("ALTER TABLE world_bindings ADD COLUMN inbound_filter TEXT");
      }
      if (!bcols.some((c) => c.name === "outbound_filter")) {
        this.db.exec("ALTER TABLE world_bindings ADD COLUMN outbound_filter TEXT");
      }
    } catch {
      // Ignore if columns already exist.
    }
    try {
      const fcols = this.db.prepare("PRAGMA table_info(world_inbound_filters)").all() as Array<{ name?: string }>;
      if (!fcols.some((c) => c.name === "direction")) {
        this.db.exec("ALTER TABLE world_inbound_filters ADD COLUMN direction TEXT NOT NULL DEFAULT 'inbound'");
      }
      if (!fcols.some((c) => c.name === "binding_name")) {
        this.db.exec("ALTER TABLE world_inbound_filters ADD COLUMN binding_name TEXT");
      }
      if (!fcols.some((c) => c.name === "on_error")) {
        this.db.exec("ALTER TABLE world_inbound_filters ADD COLUMN on_error TEXT");
      }
    } catch {
      // Ignore if columns already exist.
    }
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
      const resolvedOn = input.on ?? "mention";
      const resolvedObserve = input.observe === true;
      const resolvedBack = input.back ?? "reply";
      const resolvedAllowProactiveTool =
        input.allowProactiveTool !== undefined
          ? input.allowProactiveTool === true
            ? 1
            : 0
          : resolvedBack === "off"
            ? 0
            : 1;
      // Only pure-output broadcast bindings (`on: "off", back: "send"`) default syncDesktopOutput=true.
      // Normal interactive groups ALWAYS default syncDesktopOutput=false so private desktop chats never leak!
      const resolvedSyncDesktopOutput =
        input.syncDesktopOutput !== undefined
          ? input.syncDesktopOutput === true
            ? 1
            : 0
          : resolvedOn === "off" && !resolvedObserve && resolvedBack === "send"
            ? 1
            : 0;
      this.db
        .prepare(
          `INSERT INTO world_bindings
             (name, scope_key, session_id, bot_id, platform, chat_kind, chat_label, topic_label,
              on_mode, observe, back_mode, emit_mode, split_lines, render_markdown, retain_history,
              allow_proactive_tool, sync_desktop_output, inbound_filter, outbound_filter, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          resolvedOn,
          resolvedObserve ? 1 : 0,
          resolvedBack,
          input.emit ?? "final",
          input.split === true ? 1 : 0,
          input.markdown === false ? 0 : 1,
          input.retainHistory === true ? 1 : 0,
          resolvedAllowProactiveTool,
          resolvedSyncDesktopOutput,
          input.inboundFilter?.trim() || null,
          input.outboundFilter?.trim() || null,
          input.enabled === false ? 0 : 1,
          now,
          now,
        );
    } else {
      const nextAllowProactiveTool =
        input.allowProactiveTool !== undefined
          ? input.allowProactiveTool
          : (existing.allowProactiveTool ?? true);
      const nextSyncDesktopOutput =
        input.syncDesktopOutput !== undefined
          ? input.syncDesktopOutput
          : (existing.syncDesktopOutput ?? false);
      const nextInboundFilter =
        input.inboundFilter !== undefined
          ? (input.inboundFilter.trim() || null)
          : (existing.inboundFilter ?? null);
      const nextOutboundFilter =
        input.outboundFilter !== undefined
          ? (input.outboundFilter.trim() || null)
          : (existing.outboundFilter ?? null);
      this.db
        .prepare(
          `UPDATE world_bindings
             SET scope_key = ?, session_id = ?, bot_id = ?, platform = ?, chat_kind = ?,
                 chat_label = ?, topic_label = ?, on_mode = ?, observe = ?, back_mode = ?,
                 emit_mode = ?, split_lines = ?, render_markdown = ?, retain_history = ?,
                 allow_proactive_tool = ?, sync_desktop_output = ?, inbound_filter = ?, outbound_filter = ?, enabled = ?, updated_at = ?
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
          nextAllowProactiveTool ? 1 : 0,
          nextSyncDesktopOutput ? 1 : 0,
          nextInboundFilter,
          nextOutboundFilter,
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
    const nextAllowProactiveTool =
      patch.allowProactiveTool !== undefined
        ? patch.allowProactiveTool
        : (existing.allowProactiveTool ?? true);
    const nextSyncDesktopOutput =
      patch.syncDesktopOutput !== undefined
        ? patch.syncDesktopOutput
        : (existing.syncDesktopOutput ?? false);
    const nextInboundFilter =
      patch.inboundFilter === null
        ? null
        : patch.inboundFilter !== undefined
          ? (patch.inboundFilter.trim() || null)
          : (existing.inboundFilter ?? null);
    const nextOutboundFilter =
      patch.outboundFilter === null
        ? null
        : patch.outboundFilter !== undefined
          ? (patch.outboundFilter.trim() || null)
          : (existing.outboundFilter ?? null);
    this.db
      .prepare(
        `UPDATE world_bindings
           SET session_id = ?, chat_label = ?, topic_label = ?, on_mode = ?, observe = ?,
               back_mode = ?, emit_mode = ?, split_lines = ?, render_markdown = ?,
               retain_history = ?, allow_proactive_tool = ?, sync_desktop_output = ?,
               inbound_filter = ?, outbound_filter = ?,
               enabled = ?, updated_at = ?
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
        nextAllowProactiveTool ? 1 : 0,
        nextSyncDesktopOutput ? 1 : 0,
        nextInboundFilter,
        nextOutboundFilter,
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
           SET status = ?, view_version = view_version + 1, resolved_at = ?, resolved_by = ?, resolution_note = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(decision, now, resolvedBy, note ?? null, id);
    return this.findApproval(id);
  }

  resolveApprovalGuarded(
    id: string,
    input: ResolveApprovalGuardedInput,
  ): ResolveApprovalGuardedResult {
    this.ensureSchema();

    // 1. Idempotent replay check by interactionId (survives restarts; ZERO duplicate side effects).
    const interactionId = input.interactionId?.trim();
    if (interactionId) {
      const cached = this.db
        .prepare("SELECT approval_id, response_json FROM world_interaction_receipts WHERE interaction_id = ?")
        .get(interactionId) as { approval_id?: string; response_json?: string } | undefined;
      if (cached) {
        const current = this.findApproval(cached.approval_id ?? id);
        if (current) {
          const parsed = parseJsonObject(cached.response_json);
          const cachedEffect =
            parsed.effect && typeof parsed.effect === "object"
              ? (parsed.effect as WorldApprovalEffect)
              : undefined;
          return {
            status: "duplicate",
            approval: current,
            ...(cachedEffect ? { cachedEffect } : {}),
          };
        }
      }
    }

    const existing = this.findApproval(id);
    if (!existing) return { status: "not_found" };

    const currentVersion = existing.viewVersion ?? 1;

    // 2. View version optimistic concurrency check.
    if (input.viewVersion !== undefined && input.viewVersion !== currentVersion) {
      const extra =
        existing.status !== "pending"
          ? `（当前状态：${APPROVAL_STATUS_LABELS[existing.status]}，最新版本 v${currentVersion}）`
          : `（最新版本 v${currentVersion}）`;
      return {
        status: "stale_view",
        approval: existing,
        currentViewVersion: currentVersion,
        reason: `审批视图已过期，请刷新查看最新状态${extra}`,
      };
    }

    // 3. Concurrent already-resolved check.
    if (existing.status !== "pending") {
      return {
        status: "already_resolved",
        approval: existing,
        reason: `该审批请求已处理完成（当前状态：${APPROVAL_STATUS_LABELS[existing.status]}）。`,
      };
    }

    // 4. Atomic CAS update incrementing view_version.
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE world_approvals
           SET status = ?, view_version = view_version + 1, resolved_at = ?, resolved_by = ?, resolution_note = ?
         WHERE id = ? AND status = 'pending' AND view_version = ?`,
      )
      .run(input.decision, now, input.resolvedBy, input.note ?? null, id, currentVersion);

    if (Number(res.changes ?? 0) === 0) {
      const latest = this.findApproval(id)!;
      return {
        status: "already_resolved",
        approval: latest,
        reason: `该审批请求已由他人处理完成（当前状态：${APPROVAL_STATUS_LABELS[latest.status]}）。`,
      };
    }

    const updated = this.findApproval(id)!;
    if (interactionId) {
      this.recordInteractionReceipt(interactionId, updated.id, input.decision);
    }
    return { status: "accepted", approval: updated };
  }

  recordInteractionReceipt(
    interactionId: string,
    approvalId: string,
    decision: "approved" | "rejected",
    effect?: WorldApprovalEffect,
  ): void {
    this.ensureSchema();
    const trimmed = interactionId.trim();
    if (!trimmed) return;
    const now = new Date().toISOString();
    const responseJson = JSON.stringify(effect ? { effect } : {});
    this.db
      .prepare(
        `INSERT INTO world_interaction_receipts (interaction_id, approval_id, decision, response_json, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(interaction_id) DO UPDATE SET response_json = excluded.response_json`,
      )
      .run(trimmed, approvalId, decision, responseJson, now);
  }

  // ---- Auto-Discovered Unbound Scopes (Safe Default Whitelist) ----

  upsertDiscoveredScope(input: UpsertWorldDiscoveredScopeInput): WorldDiscoveredScope {
    this.ensureSchema();
    const now = input.seenAt ?? new Date().toISOString();
    const existing = this.db
      .prepare("SELECT * FROM world_discovered_scopes WHERE scope_key = ?")
      .get(input.scopeKey) as Record<string, unknown> | undefined;

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO world_discovered_scopes
             (scope_key, platform, bot_id, chat_kind, chat_label, topic_label, sender_id,
              first_message_preview, whitelist_hint, message_count, discovered_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          input.scopeKey,
          input.platform,
          input.botId,
          input.chatKind,
          input.chatLabel,
          input.topicLabel ?? null,
          input.senderId ?? null,
          input.firstMessagePreview ?? null,
          input.whitelistHint,
          now,
          now,
        );
    } else {
      const existingPreview =
        typeof existing.first_message_preview === "string" && existing.first_message_preview !== ""
          ? existing.first_message_preview
          : null;
      this.db
        .prepare(
          `UPDATE world_discovered_scopes
             SET platform = ?, bot_id = ?, chat_kind = ?, chat_label = ?,
                 topic_label = COALESCE(?, topic_label),
                 sender_id = COALESCE(?, sender_id),
                 first_message_preview = ?,
                 whitelist_hint = ?,
                 message_count = message_count + 1,
                 last_seen_at = ?
           WHERE scope_key = ?`,
        )
        .run(
          input.platform,
          input.botId,
          input.chatKind,
          input.chatLabel,
          input.topicLabel ?? null,
          input.senderId ?? null,
          existingPreview ?? input.firstMessagePreview ?? null,
          input.whitelistHint,
          now,
          input.scopeKey,
        );
    }

    const row = this.db
      .prepare("SELECT * FROM world_discovered_scopes WHERE scope_key = ?")
      .get(input.scopeKey) as Record<string, unknown>;
    return mapDiscoveredScopeRow(row);
  }

  listDiscoveredScopes(): WorldDiscoveredScope[] {
    this.ensureSchema();
    const rows = this.db
      .prepare("SELECT * FROM world_discovered_scopes ORDER BY last_seen_at DESC, scope_key ASC")
      .all() as Record<string, unknown>[];
    return rows.map(mapDiscoveredScopeRow);
  }

  deleteDiscoveredScope(scopeKey: string): boolean {
    this.ensureSchema();
    const res = this.db
      .prepare("DELETE FROM world_discovered_scopes WHERE scope_key = ?")
      .run(scopeKey);
    return Number(res.changes ?? 0) > 0;
  }

  // ---- Recent Observed Speakers (Sanitized, Zero Secrets) ----

  upsertRecentSpeaker(input: UpsertWorldRecentSpeakerInput): WorldRecentSpeakerRecord {
    this.ensureSchema();
    const senderId = input.senderId.trim();
    const senderLabel = input.senderLabel?.trim() || null;
    const now = input.seenAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO world_recent_speakers
           (platform, bot_id, sender_id, sender_label, scope_key, chat_label, message_count, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(platform, bot_id, sender_id) DO UPDATE SET
           sender_label = COALESCE(excluded.sender_label, world_recent_speakers.sender_label),
           scope_key = excluded.scope_key,
           chat_label = excluded.chat_label,
           message_count = world_recent_speakers.message_count + 1,
           last_seen_at = excluded.last_seen_at`,
      )
      .run(
        input.platform,
        input.botId,
        senderId,
        senderLabel,
        input.scopeKey,
        input.chatLabel,
        now,
      );
    const row = this.db
      .prepare(
        "SELECT * FROM world_recent_speakers WHERE platform = ? AND bot_id = ? AND sender_id = ?",
      )
      .get(input.platform, input.botId, senderId) as Record<string, unknown>;
    return {
      platform: row.platform as WorldPlatform,
      botId: row.bot_id as string,
      senderId: row.sender_id as string,
      ...(typeof row.sender_label === "string" && row.sender_label.trim()
        ? { senderLabel: row.sender_label.trim() }
        : {}),
      scopeKey: row.scope_key as string,
      chatLabel: row.chat_label as string,
      messageCount: Math.max(1, Number(row.message_count ?? 1)),
      lastSeenAt: row.last_seen_at as string,
    };
  }

  listRecentSpeakers(filter?: {
    platform?: WorldPlatform;
    botId?: string;
  }): WorldRecentSpeakerRecord[] {
    this.ensureSchema();
    const rows =
      filter?.platform && filter?.botId
        ? (this.db
            .prepare(
              "SELECT * FROM world_recent_speakers WHERE platform = ? AND bot_id = ? ORDER BY last_seen_at DESC LIMIT 50",
            )
            .all(filter.platform, filter.botId) as Record<string, unknown>[])
        : (this.db
            .prepare("SELECT * FROM world_recent_speakers ORDER BY last_seen_at DESC LIMIT 100")
            .all() as Record<string, unknown>[]);
    return rows.map((row) => ({
      platform: row.platform as WorldPlatform,
      botId: row.bot_id as string,
      senderId: row.sender_id as string,
      ...(typeof row.sender_label === "string" && row.sender_label.trim()
        ? { senderLabel: row.sender_label.trim() }
        : {}),
      scopeKey: row.scope_key as string,
      chatLabel: row.chat_label as string,
      messageCount: Math.max(1, Number(row.message_count ?? 1)),
      lastSeenAt: row.last_seen_at as string,
    }));
  }

  // ---- Generic Persisted Consumer Cursors (`world_cursors`) ----

  getCursor(consumer: string, scopeKey: string): WorldCursorRecord | null {
    this.ensureSchema();
    const c = consumer.trim();
    const s = scopeKey.trim();
    if (!c || !s) return null;
    const row = this.db
      .prepare("SELECT * FROM world_cursors WHERE consumer = ? AND scope_key = ?")
      .get(c, s) as Record<string, unknown> | undefined;
    if (!row) return null;
    const metadata = parseJsonObject(row.metadata_json);
    return {
      consumer: row.consumer as string,
      scopeKey: row.scope_key as string,
      cursorSeq: Math.max(0, Math.floor(Number(row.cursor_seq ?? 0))),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      updatedAt: row.updated_at as string,
    };
  }

  upsertCursor(input: UpsertWorldCursorInput): WorldCursorRecord {
    this.ensureSchema();
    const consumer = input.consumer.trim();
    const scopeKey = input.scopeKey.trim();
    const cursorSeq = Math.max(0, Math.floor(Number.isFinite(input.cursorSeq) ? input.cursorSeq : 0));
    const metadataJson = JSON.stringify(input.metadata ?? {});
    const updatedAt = input.updatedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO world_cursors (consumer, scope_key, cursor_seq, metadata_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(consumer, scope_key) DO UPDATE SET
           cursor_seq = excluded.cursor_seq,
           metadata_json = excluded.metadata_json,
           updated_at = excluded.updated_at`,
      )
      .run(consumer, scopeKey, cursorSeq, metadataJson, updatedAt);
    return this.getCursor(consumer, scopeKey)!;
  }

  listCursors(filter?: { consumer?: string; scopeKey?: string }): WorldCursorRecord[] {
    this.ensureSchema();
    const consumer = filter?.consumer?.trim();
    const scopeKey = filter?.scopeKey?.trim();
    let rows: Record<string, unknown>[];
    if (consumer && scopeKey) {
      rows = this.db
        .prepare("SELECT * FROM world_cursors WHERE consumer = ? AND scope_key = ? ORDER BY updated_at DESC")
        .all(consumer, scopeKey) as Record<string, unknown>[];
    } else if (consumer) {
      rows = this.db
        .prepare("SELECT * FROM world_cursors WHERE consumer = ? ORDER BY updated_at DESC LIMIT 200")
        .all(consumer) as Record<string, unknown>[];
    } else if (scopeKey) {
      rows = this.db
        .prepare("SELECT * FROM world_cursors WHERE scope_key = ? ORDER BY updated_at DESC LIMIT 200")
        .all(scopeKey) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare("SELECT * FROM world_cursors ORDER BY updated_at DESC LIMIT 200")
        .all() as Record<string, unknown>[];
    }
    return rows.map((row) => {
      const metadata = parseJsonObject(row.metadata_json);
      return {
        consumer: row.consumer as string,
        scopeKey: row.scope_key as string,
        cursorSeq: Math.max(0, Math.floor(Number(row.cursor_seq ?? 0))),
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        updatedAt: row.updated_at as string,
      };
    });
  }

  deleteCursor(consumer: string, scopeKey: string): boolean {
    this.ensureSchema();
    const res = this.db
      .prepare("DELETE FROM world_cursors WHERE consumer = ? AND scope_key = ?")
      .run(consumer.trim(), scopeKey.trim());
    return Number(res.changes ?? 0) > 0;
  }

  // ---- Persisted Runtime Hook Filters (`world_inbound_filters`, symmetric inbound + outbound) ----

  private mapHookFilterRow(row: Record<string, unknown>): WorldHookFilterRule {
    const direction = normalizeWorldHookFilterDirection(row.direction);
    const bindingName =
      typeof row.binding_name === "string" && row.binding_name.trim() !== ""
        ? row.binding_name.trim()
        : undefined;
    const onError =
      typeof row.on_error === "string" && row.on_error.trim() !== ""
        ? normalizeWorldHookFilterOnError(row.on_error.trim(), direction)
        : undefined;
    return {
      name: row.name as string,
      scopeKey: row.scope_key as string,
      direction,
      ...(bindingName ? { bindingName } : {}),
      kind: (row.kind === "command" ? "command" : "debounce") as WorldInboundFilterKind,
      config: parseJsonObject(row.config_json),
      ...(onError ? { onError } : {}),
      enabled: Number(row.enabled) === 1,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
  }

  listInboundFilters(): WorldInboundFilterRule[] {
    return this.listHookFilters();
  }

  listHookFilters(filter?: {
    direction?: WorldHookFilterDirection;
    scopeKey?: string;
    bindingName?: string;
  }): WorldHookFilterRule[] {
    this.ensureSchema();
    const rows = this.db
      .prepare("SELECT * FROM world_inbound_filters ORDER BY created_at ASC, name ASC")
      .all() as Record<string, unknown>[];
    const all = rows.map((row) => this.mapHookFilterRow(row));
    return all.filter((rule) => {
      if (filter?.direction && rule.direction !== filter.direction) return false;
      if (filter?.scopeKey?.trim() && rule.scopeKey !== filter.scopeKey.trim()) return false;
      if (filter?.bindingName?.trim() && rule.bindingName !== filter.bindingName.trim()) return false;
      return true;
    });
  }

  findInboundFilter(name: string): WorldInboundFilterRule | null {
    this.ensureSchema();
    const row = this.db
      .prepare("SELECT * FROM world_inbound_filters WHERE name = ?")
      .get(name.trim()) as Record<string, unknown> | undefined;
    return row ? this.mapHookFilterRow(row) : null;
  }

  upsertInboundFilter(input: UpsertWorldInboundFilterInput): WorldInboundFilterRule {
    this.ensureSchema();
    const name = input.name.trim();
    const scopeKey = input.scopeKey.trim() || "*";
    const direction = normalizeWorldHookFilterDirection(input.direction);
    const bindingName = input.bindingName?.trim() || null;
    const kind: WorldInboundFilterKind = input.kind === "command" ? "command" : "debounce";
    const configJson = JSON.stringify(input.config ?? {});
    const onError =
      input.onError !== undefined
        ? normalizeWorldHookFilterOnError(input.onError, direction)
        : null;
    const enabled = input.enabled === false ? 0 : 1;
    const now = new Date().toISOString();
    const existing = this.findInboundFilter(name);
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO world_inbound_filters
             (name, scope_key, direction, binding_name, kind, config_json, on_error, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(name, scopeKey, direction, bindingName, kind, configJson, onError, enabled, now, now);
    } else {
      const nextDirection =
        input.direction !== undefined ? direction : existing.direction;
      const nextBindingName =
        input.bindingName !== undefined ? bindingName : (existing.bindingName ?? null);
      const nextOnError =
        input.onError !== undefined
          ? normalizeWorldHookFilterOnError(input.onError, nextDirection)
          : (existing.onError ?? null);
      this.db
        .prepare(
          `UPDATE world_inbound_filters
             SET scope_key = ?, direction = ?, binding_name = ?, kind = ?, config_json = ?, on_error = ?, enabled = ?, updated_at = ?
           WHERE name = ?`,
        )
        .run(scopeKey, nextDirection, nextBindingName, kind, configJson, nextOnError, enabled, now, name);
    }
    return this.findInboundFilter(name)!;
  }

  deleteInboundFilter(name: string): boolean {
    this.ensureSchema();
    const res = this.db
      .prepare("DELETE FROM world_inbound_filters WHERE name = ?")
      .run(name.trim());
    return Number(res.changes ?? 0) > 0;
  }

  // ---- Persisted Worker Runs (`world_worker_runs`) ----

  private mapWorkerRunRow(row: Record<string, unknown>): WorldWorkerRunRecord {
    const rawStatus = row.status as string;
    const status: WorldWorkerRunStatus =
      rawStatus === "completed" || rawStatus === "failed" || rawStatus === "awaiting_human"
        ? rawStatus
        : "running";
    return {
      sessionId: row.session_id as string,
      scopeKey: row.scope_key as string,
      ...(typeof row.parent_session_id === "string" && row.parent_session_id.trim()
        ? { parentSessionId: row.parent_session_id.trim() }
        : {}),
      ...(typeof row.notify_scope_key === "string" && row.notify_scope_key.trim()
        ? { notifyScopeKey: row.notify_scope_key.trim() }
        : {}),
      ...(typeof row.repo_path === "string" && row.repo_path.trim()
        ? { repoPath: row.repo_path.trim() }
        : {}),
      ...(typeof row.worktree_path === "string" && row.worktree_path.trim()
        ? { worktreePath: row.worktree_path.trim() }
        : {}),
      ...(typeof row.branch === "string" && row.branch.trim()
        ? { branch: row.branch.trim() }
        : {}),
      ...(typeof row.prompt_preview === "string" && row.prompt_preview.trim()
        ? { promptPreview: row.prompt_preview.trim() }
        : {}),
      status,
      ...(typeof row.summary === "string" && row.summary.trim()
        ? { summary: row.summary.trim() }
        : {}),
      ...(typeof row.pr_url === "string" && row.pr_url.trim()
        ? { prUrl: row.pr_url.trim() }
        : {}),
      startedAt: row.started_at as string,
      updatedAt: row.updated_at as string,
    };
  }

  listWorkerRuns(filter?: { scopeKey?: string; status?: string }): WorldWorkerRunRecord[] {
    this.ensureSchema();
    const scopeKey = filter?.scopeKey?.trim();
    const status = filter?.status?.trim();
    let rows: Record<string, unknown>[];
    if (scopeKey && status) {
      rows = this.db
        .prepare("SELECT * FROM world_worker_runs WHERE scope_key = ? AND status = ? ORDER BY updated_at DESC LIMIT 100")
        .all(scopeKey, status) as Record<string, unknown>[];
    } else if (scopeKey) {
      rows = this.db
        .prepare("SELECT * FROM world_worker_runs WHERE scope_key = ? ORDER BY updated_at DESC LIMIT 100")
        .all(scopeKey) as Record<string, unknown>[];
    } else if (status) {
      rows = this.db
        .prepare("SELECT * FROM world_worker_runs WHERE status = ? ORDER BY updated_at DESC LIMIT 100")
        .all(status) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare("SELECT * FROM world_worker_runs ORDER BY updated_at DESC LIMIT 100")
        .all() as Record<string, unknown>[];
    }
    return rows.map((r) => this.mapWorkerRunRow(r));
  }

  findWorkerRun(sessionId: string): WorldWorkerRunRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare("SELECT * FROM world_worker_runs WHERE session_id = ?")
      .get(sessionId.trim()) as Record<string, unknown> | undefined;
    return row ? this.mapWorkerRunRow(row) : null;
  }

  upsertWorkerRun(input: UpsertWorldWorkerRunInput): WorldWorkerRunRecord {
    this.ensureSchema();
    const sessionId = input.sessionId.trim();
    const existing = this.findWorkerRun(sessionId);
    const now = input.updatedAt ?? new Date().toISOString();
    const startedAt = input.startedAt ?? existing?.startedAt ?? now;
    const scopeKey = input.scopeKey.trim() || existing?.scopeKey || "";
    const parentSessionId = input.parentSessionId ?? existing?.parentSessionId ?? null;
    const notifyScopeKey = input.notifyScopeKey ?? existing?.notifyScopeKey ?? null;
    const repoPath = input.repoPath ?? existing?.repoPath ?? null;
    const worktreePath = input.worktreePath ?? existing?.worktreePath ?? null;
    const branch = input.branch ?? existing?.branch ?? null;
    const promptPreview = input.promptPreview ?? existing?.promptPreview ?? null;
    const status: WorldWorkerRunStatus = input.status ?? existing?.status ?? "running";
    const summary = input.summary ?? existing?.summary ?? null;
    const prUrl = input.prUrl ?? existing?.prUrl ?? null;

    this.db
      .prepare(
        `INSERT INTO world_worker_runs
           (session_id, scope_key, parent_session_id, notify_scope_key, repo_path, worktree_path, branch, prompt_preview, status, summary, pr_url, started_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           scope_key = excluded.scope_key,
           parent_session_id = excluded.parent_session_id,
           notify_scope_key = excluded.notify_scope_key,
           repo_path = excluded.repo_path,
           worktree_path = excluded.worktree_path,
           branch = excluded.branch,
           prompt_preview = excluded.prompt_preview,
           status = excluded.status,
           summary = excluded.summary,
           pr_url = excluded.pr_url,
           updated_at = excluded.updated_at`,
      )
      .run(
        sessionId,
        scopeKey,
        parentSessionId,
        notifyScopeKey,
        repoPath,
        worktreePath,
        branch,
        promptPreview,
        status,
        summary,
        prUrl,
        startedAt,
        now,
      );
    return this.findWorkerRun(sessionId)!;
  }

  deleteWorkerRun(sessionId: string): boolean {
    this.ensureSchema();
    const res = this.db
      .prepare("DELETE FROM world_worker_runs WHERE session_id = ?")
      .run(sessionId.trim());
    return Number(res.changes ?? 0) > 0;
  }

  // ---- Interactive Questions (`world_ask_user`) ----

  private mapQuestionRow(r: Record<string, unknown>): WorldQuestionRecord {
    let options: WorldQuestionOption[] = [];
    try {
      const parsed = JSON.parse(typeof r.options_json === "string" ? r.options_json : "[]");
      if (Array.isArray(parsed)) {
        options = parsed
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
          .map((o) => ({
            id: typeof o.id === "string" ? o.id : "",
            label: typeof o.label === "string" ? o.label : "",
            ...(typeof o.description === "string" && o.description ? { description: o.description } : {}),
          }))
          .filter((o) => o.id && o.label);
      }
    } catch {
      options = [];
    }
    let allowedSenderIds: string[] | undefined;
    if (typeof r.allowed_senders_json === "string" && r.allowed_senders_json.trim()) {
      try {
        const parsed = JSON.parse(r.allowed_senders_json);
        if (Array.isArray(parsed)) {
          const clean = parsed.map((v) => String(v ?? "").trim()).filter(Boolean);
          if (clean.length > 0) allowedSenderIds = clean;
        }
      } catch {
        allowedSenderIds = undefined;
      }
    }
    const rawStatus = typeof r.status === "string" ? r.status : "pending";
    const status: WorldQuestionStatus =
      rawStatus === "answered" || rawStatus === "expired" || rawStatus === "cancelled"
        ? rawStatus
        : "pending";
    const rawRenderMode = typeof r.render_mode === "string" ? r.render_mode : undefined;
    const renderMode: "buttons" | "text" | undefined =
      rawRenderMode === "buttons" || rawRenderMode === "text" ? rawRenderMode : undefined;
    return {
      id: String(r.id ?? ""),
      scopeKey: String(r.scope_key ?? ""),
      ...(typeof r.session_id === "string" && r.session_id ? { sessionId: r.session_id } : {}),
      question: String(r.question ?? ""),
      options,
      ...(allowedSenderIds ? { allowedSenderIds } : {}),
      status,
      ...(typeof r.selected_option_id === "string" && r.selected_option_id
        ? { selectedOptionId: r.selected_option_id }
        : {}),
      ...(typeof r.answer_text === "string" && r.answer_text ? { answerText: r.answer_text } : {}),
      ...(typeof r.answered_by === "string" && r.answered_by ? { answeredBy: r.answered_by } : {}),
      ...(typeof r.message_id === "string" && r.message_id ? { messageId: r.message_id } : {}),
      ...(renderMode ? { renderMode } : {}),
      expiresAt: String(r.expires_at ?? ""),
      createdAt: String(r.created_at ?? ""),
      updatedAt: String(r.updated_at ?? ""),
    };
  }

  listQuestions(filter?: { scopeKey?: string; status?: WorldQuestionStatus }): WorldQuestionRecord[] {
    this.ensureSchema();
    const scopeKey = filter?.scopeKey?.trim();
    const status = filter?.status?.trim();
    let rows: Record<string, unknown>[];
    if (scopeKey && status) {
      rows = this.db
        .prepare("SELECT * FROM world_questions WHERE scope_key = ? AND status = ? ORDER BY updated_at DESC LIMIT 100")
        .all(scopeKey, status) as Record<string, unknown>[];
    } else if (scopeKey) {
      rows = this.db
        .prepare("SELECT * FROM world_questions WHERE scope_key = ? ORDER BY updated_at DESC LIMIT 100")
        .all(scopeKey) as Record<string, unknown>[];
    } else if (status) {
      rows = this.db
        .prepare("SELECT * FROM world_questions WHERE status = ? ORDER BY updated_at DESC LIMIT 100")
        .all(status) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare("SELECT * FROM world_questions ORDER BY updated_at DESC LIMIT 100")
        .all() as Record<string, unknown>[];
    }
    return rows.map((r) => this.mapQuestionRow(r));
  }

  findQuestion(id: string): WorldQuestionRecord | null {
    this.ensureSchema();
    const row = this.db
      .prepare("SELECT * FROM world_questions WHERE id = ?")
      .get(id.trim()) as Record<string, unknown> | undefined;
    return row ? this.mapQuestionRow(row) : null;
  }

  upsertQuestion(input: UpsertWorldQuestionInput): WorldQuestionRecord {
    this.ensureSchema();
    const id = input.id.trim();
    const existing = this.findQuestion(id);
    const now = input.updatedAt ?? new Date().toISOString();
    const createdAt = input.createdAt ?? existing?.createdAt ?? now;
    const scopeKey = input.scopeKey.trim() || existing?.scopeKey || "";
    const sessionId = input.sessionId ?? existing?.sessionId ?? null;
    const question = input.question || existing?.question || "";
    const options = input.options.length > 0 ? input.options : existing?.options ?? [];
    const allowedSenderIds = input.allowedSenderIds ?? existing?.allowedSenderIds;
    const status: WorldQuestionStatus = input.status ?? existing?.status ?? "pending";
    const selectedOptionId = input.selectedOptionId ?? existing?.selectedOptionId ?? null;
    const answerText = input.answerText ?? existing?.answerText ?? null;
    const answeredBy = input.answeredBy ?? existing?.answeredBy ?? null;
    const messageId = input.messageId ?? existing?.messageId ?? null;
    const renderMode = input.renderMode ?? existing?.renderMode ?? null;
    const expiresAt = input.expiresAt || existing?.expiresAt || now;

    this.db
      .prepare(
        `INSERT INTO world_questions
           (id, scope_key, session_id, question, options_json, allowed_senders_json, status, selected_option_id, answer_text, answered_by, message_id, render_mode, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           scope_key = excluded.scope_key,
           session_id = excluded.session_id,
           question = excluded.question,
           options_json = excluded.options_json,
           allowed_senders_json = excluded.allowed_senders_json,
           status = excluded.status,
           selected_option_id = excluded.selected_option_id,
           answer_text = excluded.answer_text,
           answered_by = excluded.answered_by,
           message_id = excluded.message_id,
           render_mode = excluded.render_mode,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        scopeKey,
        sessionId,
        question,
        JSON.stringify(options),
        allowedSenderIds && allowedSenderIds.length > 0 ? JSON.stringify(allowedSenderIds) : null,
        status,
        selectedOptionId,
        answerText,
        answeredBy,
        messageId,
        renderMode,
        expiresAt,
        createdAt,
        now,
      );
    return this.findQuestion(id)!;
  }

  deleteQuestion(id: string): boolean {
    this.ensureSchema();
    const res = this.db
      .prepare("DELETE FROM world_questions WHERE id = ?")
      .run(id.trim());
    return Number(res.changes ?? 0) > 0;
  }
}
