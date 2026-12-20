/**
 * The messaging mechanisms: what a node may require, declared apart from what implements it.
 */
import { Interface } from "@prismshadow/penguin-core/kernel";
import type { MessagingBindingRow } from "./repos/messaging-bindings.js";
import type {
  AppendHistoryMessageInput,
  QueryHistoryOptions,
} from "./repos/messaging-history.js";
import type {
  CreateWorldApprovalInput,
  PatchWorldBindingInput,
  ResolveApprovalGuardedInput,
  ResolveApprovalGuardedResult,
  UpsertWorldAccountInput,
  UpsertWorldBindingInput,
  UpsertWorldCursorInput,
  UpsertWorldDiscoveredScopeInput,
  UpsertWorldInboundFilterInput,
  UpsertWorldQuestionInput,
  UpsertWorldRecentSpeakerInput,
  UpsertWorldWorkerRunInput,
} from "./repos/world-state.js";
import type {
  WorldAccountRecord,
  WorldApprovalEffect,
  WorldApprovalRecord,
  WorldApprovalStatus,
  WorldBindingRecord,
  WorldCursorRecord,
  WorldDiscoveredScope,
  WorldHistoryPolicy,
  WorldHookFilterDirection,
  WorldHookFilterRule,
  WorldInboundFilterRule,
  WorldPlatform,
  WorldQuestionRecord,
  WorldQuestionStatus,
  WorldRecentSpeakerRecord,
  WorldScopeMessagesResponse,
  WorldWorkerRunRecord,
} from "./world-vocabulary.js";

/** MessagingBindings: the mechanism MessagingBindingsRepo implements. */
@Interface()
export abstract class MessagingBindings {
  abstract find(sessionId: string, channel: string): MessagingBindingRow | null;
  abstract findEnabled(sessionId: string): MessagingBindingRow | null;
  abstract listForSession(sessionId: string): MessagingBindingRow[];
  abstract findEnabledByAccount(channel: string, accountId: string): MessagingBindingRow | null;
  abstract listAll(): MessagingBindingRow[];
  abstract upsert(args: {
    sessionId: string;
    channel: string;
    accountId: string;
    config: Record<string, unknown>;
    linePerMessage?: boolean;
    finalReplyOnly?: boolean;
    renderMarkdown?: boolean;
  }): MessagingBindingRow;
  abstract setEnabled(sessionId: string, channel: string, enabled: boolean): void;
  abstract recordChat(sessionId: string, channel: string, chatId: string, isDirect: boolean): void;
  abstract recordInboundWatermark(
    sessionId: string,
    channel: string,
    messageId: string | null,
  ): void;
  abstract delete(sessionId: string, channel: string): void;
  abstract deleteSession(sessionId: string): void;
}

/**
 * MessagingConversations: the mechanism MessagingConversationsRepo implements — per-(bot, chat)
 * delivery state a connector owns as an opaque document (WeChat's context token and held
 * replies), kept for as long as a binding references the bot.
 */
@Interface()
export abstract class MessagingConversations {
  abstract get(channel: string, accountId: string, chatId: string): Record<string, unknown> | null;
  abstract list(
    channel: string,
    accountId: string,
  ): { chatId: string; state: Record<string, unknown> }[];
  abstract put(
    channel: string,
    accountId: string,
    chatId: string,
    state: Record<string, unknown>,
  ): void;
}

/**
 * MessagingHistory: opt-in per-scope local message history persistence (default OFF,
 * strictly isolated by scopeKey, bounded by maxMessages and ttlMs).
 */
@Interface()
export abstract class MessagingHistory {
  abstract getPolicy(scopeKey: string): WorldHistoryPolicy;
  abstract listPolicies(): WorldHistoryPolicy[];
  abstract setPolicy(
    scopeKey: string,
    patch: { retain: boolean; maxMessages?: number; ttlMs?: number; purgeOnDisable?: boolean },
  ): WorldHistoryPolicy;
  abstract append(input: AppendHistoryMessageInput, nowMs?: number): boolean;
  abstract query(scopeKey: string, options?: QueryHistoryOptions): WorldScopeMessagesResponse;
  abstract countScope(scopeKey: string): number;
  abstract purgeScope(scopeKey: string): number;
}

/**
 * WorldState: persisted World multi-to-many Scope <-> Session bindings, Agent-to-Bot account
 * auto-session rules, and local visual approval items.
 */
@Interface()
export abstract class WorldState {
  abstract listBindings(): WorldBindingRecord[];
  abstract findBinding(name: string): WorldBindingRecord | null;
  abstract upsertBinding(input: UpsertWorldBindingInput): WorldBindingRecord;
  abstract patchBinding(name: string, patch: PatchWorldBindingInput): WorldBindingRecord | null;
  abstract deleteBinding(name: string): WorldBindingRecord | null;
  abstract listAccounts(): WorldAccountRecord[];
  abstract findAccount(name: string): WorldAccountRecord | null;
  abstract upsertAccount(input: UpsertWorldAccountInput): WorldAccountRecord;
  abstract deleteAccount(name: string): boolean;
  abstract listApprovals(status?: WorldApprovalStatus): WorldApprovalRecord[];
  abstract findApproval(id: string): WorldApprovalRecord | null;
  abstract createApproval(input: CreateWorldApprovalInput): WorldApprovalRecord;
  abstract resolveApproval(
    id: string,
    decision: "approved" | "rejected",
    resolvedBy: string,
    note?: string,
  ): WorldApprovalRecord | null;
  abstract resolveApprovalGuarded(
    id: string,
    input: ResolveApprovalGuardedInput,
  ): ResolveApprovalGuardedResult;
  abstract recordInteractionReceipt(
    interactionId: string,
    approvalId: string,
    decision: "approved" | "rejected",
    effect?: WorldApprovalEffect,
  ): void;
  abstract upsertDiscoveredScope(input: UpsertWorldDiscoveredScopeInput): WorldDiscoveredScope;
  abstract listDiscoveredScopes(): WorldDiscoveredScope[];
  abstract deleteDiscoveredScope(scopeKey: string): boolean;
  abstract upsertRecentSpeaker(input: UpsertWorldRecentSpeakerInput): WorldRecentSpeakerRecord;
  abstract listRecentSpeakers(filter?: { platform?: WorldPlatform; botId?: string }): WorldRecentSpeakerRecord[];
  abstract getCursor(consumer: string, scopeKey: string): WorldCursorRecord | null;
  abstract upsertCursor(input: UpsertWorldCursorInput): WorldCursorRecord;
  abstract listCursors(filter?: { consumer?: string; scopeKey?: string }): WorldCursorRecord[];
  abstract deleteCursor(consumer: string, scopeKey: string): boolean;
  abstract listInboundFilters(): WorldInboundFilterRule[];
  abstract listHookFilters(filter?: {
    direction?: WorldHookFilterDirection;
    scopeKey?: string;
    bindingName?: string;
  }): WorldHookFilterRule[];
  abstract findInboundFilter(name: string): WorldInboundFilterRule | null;
  abstract upsertInboundFilter(input: UpsertWorldInboundFilterInput): WorldInboundFilterRule;
  abstract deleteInboundFilter(name: string): boolean;
  abstract listWorkerRuns(filter?: { scopeKey?: string; status?: string }): WorldWorkerRunRecord[];
  abstract findWorkerRun(sessionId: string): WorldWorkerRunRecord | null;
  abstract upsertWorkerRun(input: UpsertWorldWorkerRunInput): WorldWorkerRunRecord;
  abstract deleteWorkerRun(sessionId: string): boolean;
  abstract listQuestions(filter?: { scopeKey?: string; status?: WorldQuestionStatus }): WorldQuestionRecord[];
  abstract findQuestion(id: string): WorldQuestionRecord | null;
  abstract upsertQuestion(input: UpsertWorldQuestionInput): WorldQuestionRecord;
  abstract deleteQuestion(id: string): boolean;
}
