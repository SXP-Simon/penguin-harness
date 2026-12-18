/**
 * Typed HTTP client for the World Management API (`/api/world/...`).
 * Uses Penguin's shared `apiFetch` transport so auth cookies, error wrapping,
 * and machine routing behave identically to every other panel.
 */
import type {
  WorldAccountRecord,
  WorldApprovalEffect,
  WorldApprovalRecord,
  WorldBackMode,
  WorldBindingRecord,
  WorldChatKind,
  WorldEmitMode,
  WorldHistoryPolicy,
  WorldOnMode,
  WorldOverviewResponse,
  WorldPlatform,
  WorldRuntimeStatus,
  WorldScopeMessagesResponse,
} from "../../world-vocabulary";
import { apiFetch } from "@prismshadow/penguin-web/internal";

export function getWorldOverview(): Promise<WorldOverviewResponse> {
  return apiFetch<WorldOverviewResponse>("/api/world/overview", { server: null });
}

export function getWorldRuntimeStatus(): Promise<WorldRuntimeStatus> {
  return apiFetch<WorldRuntimeStatus>("/api/world/runtime/status", { server: null });
}

export function getScopeMessages(
  scopeKey: string,
  opts: { limit?: number; since?: number } = {},
): Promise<WorldScopeMessagesResponse> {
  return apiFetch<WorldScopeMessagesResponse>(
    `/api/world/scopes/${encodeURIComponent(scopeKey)}/messages`,
    {
      query: {
        limit: opts.limit ?? 30,
        ...(opts.since !== undefined ? { since: opts.since } : {}),
      },
      server: null,
    },
  );
}

export function purgeScopeMessages(
  scopeKey: string,
): Promise<{ ok: true; scopeKey: string; deleted: number }> {
  return apiFetch(`/api/world/scopes/${encodeURIComponent(scopeKey)}/messages`, {
    method: "DELETE",
    server: null,
  });
}

export function setScopeHistoryPolicy(
  scopeKey: string,
  body: { retain: boolean; maxMessages?: number; ttlMs?: number; purgeOnDisable?: boolean },
): Promise<{ policy: WorldHistoryPolicy }> {
  return apiFetch(`/api/world/scopes/${encodeURIComponent(scopeKey)}/history-policy`, {
    method: "POST",
    body,
    server: null,
  });
}

export interface CreateWorldBindingPayload {
  name?: string;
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

export function createWorldBinding(
  body: CreateWorldBindingPayload,
): Promise<{ binding: WorldBindingRecord }> {
  return apiFetch("/api/world/bindings", { method: "POST", body, server: null });
}

export interface PatchWorldBindingPayload {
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

export function patchWorldBinding(
  name: string,
  body: PatchWorldBindingPayload,
): Promise<{ binding: WorldBindingRecord }> {
  return apiFetch(`/api/world/bindings/${encodeURIComponent(name)}`, {
    method: "PATCH",
    body,
    server: null,
  });
}

export function deleteWorldBinding(
  name: string,
  opts: { purgeHistory?: boolean } = {},
): Promise<{ ok: true; name: string }> {
  return apiFetch(`/api/world/bindings/${encodeURIComponent(name)}`, {
    method: "DELETE",
    query: opts.purgeHistory ? { purgeHistory: "true" } : undefined,
    server: null,
  });
}

export interface CreateWorldAccountPayload {
  name?: string;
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

export function createWorldAccount(
  body: CreateWorldAccountPayload,
): Promise<{ account: WorldAccountRecord }> {
  return apiFetch("/api/world/accounts", { method: "POST", body, server: null });
}

export function deleteWorldAccount(name: string): Promise<{ ok: true; name: string }> {
  return apiFetch(`/api/world/accounts/${encodeURIComponent(name)}`, {
    method: "DELETE",
    server: null,
  });
}

export function resolveWorldApproval(
  id: string,
  decision: "approve" | "reject",
  note?: string,
): Promise<{ approval: WorldApprovalRecord; effect?: WorldApprovalEffect }> {
  return apiFetch(`/api/world/approvals/${encodeURIComponent(id)}/resolve`, {
    method: "POST",
    body: { decision, ...(note ? { note } : {}) },
    server: null,
  });
}

/** Human-friendly Chinese fallback error message (never exposes raw technical codes). */
export function friendlyWorldError(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) {
    // Strip raw machine error code prefixes if any; keep readable Chinese explanation.
    if (/[\u4e00-\u9fff]/.test(err.message)) return err.message;
  }
  return fallback;
}
