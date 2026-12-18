/**
 * Shared HTTP & domain vocabulary for the World Management API (`/api/world/...`)
 * and persistent local message history (Contract 2).
 */

export type WorldPlatform = "qq" | "feishu" | "telegram" | "discord" | "wechat";

export type WorldChatKind = "private" | "group";

/** Inbound wakeup mode: off (muted), mention (@ only), or all messages. */
export type WorldOnMode = "off" | "mention" | "all";

/** Outbound reply routing: off (manual/no auto send), reply (in-place reply), or send (proactive/standalone). */
export type WorldBackMode = "off" | "reply" | "send";

/** Outbound emit cadence: final reply only or each assistant message. */
export type WorldEmitMode = "final" | "each";

export type WorldApprovalKind = "cross_group_share" | "group_reopen" | "file_send";
export type WorldApprovalStatus = "pending" | "approved" | "rejected";

export interface WorldHistoryPolicy {
  scopeKey: string;
  retain: boolean;
  maxMessages: number;
  ttlMs: number;
  updatedAt?: string;
}

export interface WorldHistoryAttachment {
  kind: "voice" | "image" | "file" | "unsupported";
  label: string;
  text?: string;
}

export interface WorldHistoryMessage {
  id: number;
  scopeKey: string;
  eventId: string;
  platform: WorldPlatform;
  senderId: string;
  senderLabel?: string;
  direction: "inbound" | "outbound";
  body: string;
  attachments?: WorldHistoryAttachment[];
  createdAtMs: number;
}

export interface WorldScopeMessagesResponse {
  source: "local_db";
  coverage: "partial";
  complete: false;
  scopeKey: string;
  retained: boolean;
  count: number;
  messages: WorldHistoryMessage[];
}

export interface WorldScopeCapabilities {
  mentionOnly: boolean;
  observeAll: boolean;
  proactiveSend: boolean;
  localHistoryEnabled: boolean;
  localHistoryCount: number;
}

export interface WorldBotInfo {
  botId: string;
  platform: WorldPlatform;
  platformLabel: string;
  label: string;
  state: "connected" | "configured" | "disconnected" | "attention";
  statusLabel: string;
  hint: string;
  autoSession: boolean;
  agentId?: string;
  scopeCount: number;
}

export interface WorldScopeNode {
  scopeKey: string;
  botId: string;
  platform: WorldPlatform;
  platformLabel: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  statusLabel: string;
  hint: string;
  capabilities: WorldScopeCapabilities;
  boundSessionIds: string[];
  bindingNames: string[];
}

export interface WorldBindingRecord {
  name: string;
  scopeKey: string;
  sessionId: string;
  botId: string;
  platform: WorldPlatform;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  on: WorldOnMode;
  observe: boolean;
  back: WorldBackMode;
  emit: WorldEmitMode;
  split: boolean;
  markdown: boolean;
  retainHistory: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorldAccountRecord {
  name: string;
  platform: WorldPlatform;
  botId: string;
  botLabel: string;
  agentId: string;
  autoSession: boolean;
  defaultOn: WorldOnMode;
  defaultBack: WorldBackMode;
  retainHistory: boolean;
  enabled: boolean;
  config: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface WorldApprovalRecord {
  id: string;
  kind: WorldApprovalKind;
  kindLabel: string;
  status: WorldApprovalStatus;
  title: string;
  summary: string;
  impact: string;
  sourceScopeKey?: string;
  targetScopeKey?: string;
  sessionId?: string;
  requestedBy?: string;
  payload: Record<string, unknown>;
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  resolutionNote?: string;
}

export interface WorldRuntimeReceiverInfo {
  platform: WorldPlatform;
  botId: string;
  mode: string;
  connection: string;
  scopeCount: number;
  viaWorldRuntime: boolean;
}

export interface WorldRuntimeStatus {
  online: boolean;
  startedAt: string | null;
  uptimeMs: number;
  worldProtocolMajor: number | null;
  worldRuntimePath: string | null;
  worldFeatures: string[];
  activeReceivers: WorldRuntimeReceiverInfo[];
  bindingCount: number;
  accountCount: number;
  inboundCount: number;
  outboundCount: number;
  lastEventAt: string | null;
}

export interface WorldOutboxReceipt {
  id: string;
  scopeKey: string;
  platform: WorldPlatform;
  botId: string;
  chatId: string;
  threadId?: string;
  replyToMessageId?: string;
  sessionId: string;
  text: string;
  markdown: boolean;
  deliveredAt: string;
  viaWorldRuntime: boolean;
}

export interface WorldApprovalEffect {
  applied: boolean;
  kind: WorldApprovalKind;
  summary: string;
  newSessionId?: string;
  updatedBindings?: string[];
  receiptId?: string;
}

export interface WorldOverviewResponse {
  bots: WorldBotInfo[];
  scopes: WorldScopeNode[];
  bindings: WorldBindingRecord[];
  accounts: WorldAccountRecord[];
  approvals: WorldApprovalRecord[];
  runtime?: WorldRuntimeStatus;
}
