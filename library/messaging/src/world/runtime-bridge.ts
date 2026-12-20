/**
 * World Runtime Bridge — Layer 0 foundation module.
 *
 * Responsibilities:
 * - Shared core controller types, constants, `WorldControllerError`, text guards
 *   (`isSensitiveOrControlText`, `isNoReplyText`, `safeActivityPreview`)
 * - Dynamic `world-im` runtime discovery, protocol v1 negotiation, receiver mounting & routing
 * - Scope resolution (`resolveScopeAndBindings`)
 * - Backwards-compatible re-exports of `./frame-normalizers.js` and `./delivery-checked.js`
 *
 * ZERO imports from `../world-live-controller.js`; strict DAG (imports ONLY Layer 0a/0b).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { MessagingTaskRunnerShape } from "../bridge.js";
import type { MessagingHistory, WorldState } from "../messaging.js";
import type { MessagingChannels } from "../ports.js";
import { redactDiagnosticSecrets, type WorldImCapabilitiesHooks } from "../world-capabilities.js";
import type { WorldTransportCredentials } from "../world-transports/index.js";
import {
  buildGitHubScopeKey,
  type WorldAccountRecord,
  type WorldApprovalEffect,
  type WorldApprovalRecord,
  type WorldBackMode,
  type WorldBindingRecord,
  type WorldChatKind,
  type WorldDeliveryRecord,
  type WorldDeliveryState,
  type WorldDiagnosticStep,
  type WorldDiscoveredScope,
  type WorldEmitMode,
  type WorldGitHubResourceKind,
  type WorldOnMode,
  type WorldOutboxReceipt,
  type WorldPlatform,
  type WorldWorkerRunStatus,
} from "../world-vocabulary.js";
import {
  prioritizeExactPassThroughBindings,
  type MountedReceiverEntry,
  type WorldCreateSessionArgs,
  type WorldDefaultProjectAgent,
  type WorldImReceiver,
  type WorldReplyLease,
  type WorldSessionLookup,
  type WorldSessionRecord,
} from "./delivery-checked.js";
import {
  asNonEmptyString,
  parseScopeKey,
  toNumericId,
  toSnowflake,
  toWorldId,
  type NormalizedFrame,
} from "./frame-normalizers.js";

// ---- Backwards-Compatible Re-Exports ----
export * from "./delivery-checked.js";
export * from "./frame-normalizers.js";

// ---- Shared Constants ----

export const REQUIRED_WORLD_FEATURES = [
  "scopes",
  "origin.reply",
  "qq.receiver",
  "feishu.receiver",
  "telegram.receiver",
  "discord.receiver",
] as const;

export const WORLD_SUBSCRIPTION = "world-live";
export const WORLD_CONSUMER = "world-live";

export const STEP_STATUS_LABELS: Readonly<Record<WorldDiagnosticStep["status"], string>> = {
  passed: "通过",
  warning: "提示",
  failed: "失败",
  skipped: "跳过",
};

// ---- World-IM Runtime Protocol Shapes ----

export interface WorldImProtocol {
  major: number;
  features: readonly string[];
}

export interface WorldImModule extends WorldImCapabilitiesHooks {
  protocol?: WorldImProtocol;
  negotiate: (request: { major: number; required: readonly string[] }) => WorldImProtocol;
  qqReceiver: (token: string, config: Record<string, unknown>, now?: () => number) => WorldImReceiver;
  qqPeer: (appId: string, kind: "private" | "group", openid: string) => string;
  feishuReceiver: (token: string, config: Record<string, unknown>, now?: () => number) => WorldImReceiver;
  telegramReceiver: (token: string, config: Record<string, unknown>, now?: () => number) => WorldImReceiver;
  discordReceiver: (token: string, config: Record<string, unknown>, now?: () => number) => WorldImReceiver;
  sendChecked?: (
    target: Record<string, unknown>,
    expected: Record<string, unknown>,
    sendFn: () => Promise<unknown>,
    now?: () => number,
  ) => Promise<{ state: WorldDeliveryState; reason?: string; result?: unknown }>;
}

// ---- Core Public & Shared Controller Types ----

export interface WorldLiveControllerDeps {
  worldState: WorldState;
  messagingHistory: MessagingHistory;
  runner: MessagingTaskRunnerShape;
  channels: MessagingChannels;
  sessions?: WorldSessionLookup;
  createSession?: (args: WorldCreateSessionArgs) => Promise<WorldSessionRecord>;
  resolveDefaultProjectAgent?: (preferredAgentId?: string) => Promise<WorldDefaultProjectAgent | null>;
  runtimePath?: string;
  credentialStorePath?: string;
  mediaStagingDir?: string;
  legacyCredentialsProvider?: () => Map<string, WorldTransportCredentials>;
  maxConcurrentWorkers?: number;
  log?: (line: string) => void;
  now?: () => number;
}

export interface WorldIngestResult {
  outcome:
    | "dispatched"
    | "observed"
    | "duplicate"
    | "ignored"
    | "denied"
    | "discovered_unbound"
    | "rotated"
    | "approval_requested"
    | "approval_resolved"
    | "conflict";
  scopeKey: string;
  eventId: string;
  reason?: string;
  conflictCode?: "stale_view" | "already_resolved" | "not_found";
  duplicate?: boolean;
  sessionId?: string;
  oldSessionId?: string;
  newSessionId?: string;
  autoCreatedSession?: boolean;
  viaWorldRuntime?: boolean;
  bindingNames?: string[];
  approval?: WorldApprovalRecord;
  effect?: WorldApprovalEffect;
  receipts?: WorldOutboxReceipt[];
  delivery?: WorldDeliveryRecord;
  pending?: boolean;
  discoveredScope?: WorldDiscoveredScope;
  whitelistHint?: string;
}

export interface WorldOutboxFilter {
  scopeKey?: string;
  platform?: WorldPlatform;
  sessionId?: string;
  limit?: number;
}

export interface WorldDeliveryFilter {
  scopeKey?: string;
  bindingName?: string;
  state?: WorldDeliveryState;
  limit?: number;
}

export interface WorldActivityFilter {
  scopeKey?: string;
  limit?: number;
}

export interface WorldSplitIndependentResult {
  binding: WorldBindingRecord;
  newSessionId: string;
  previousSessionId: string;
  summary: string;
}

export interface WorldManageBindingArgs {
  operation: "upsert" | "update" | "pause" | "resume" | "remove";
  scopeKey?: string;
  bindingName?: string;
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
  sessionId?: string;
  chatLabel?: string;
  topicLabel?: string;
  requestedBy?: string;
}

export interface WorldManageBindingResult {
  ok: boolean;
  operation: WorldManageBindingArgs["operation"];
  requiresApproval?: boolean;
  approval?: WorldApprovalRecord;
  binding?: WorldBindingRecord | null;
  summary?: string;
  code?: string;
  reason?: string;
}

export interface WorldScopeActionArgs {
  scopeKey: string;
  action: string;
  args?: Record<string, unknown>;
  eventId?: string;
}

export interface WorldScopeActionResult {
  ok: boolean;
  status: "allowed" | "locked" | "unsupported";
  action: string;
  scopeKey: string;
  viaTransport?: boolean;
  result?: Record<string, unknown>;
  reason: string;
  unlockHint?: string;
  errorCode?: string;
}

export interface WorldActiveSessionSummaryItem {
  bindingName: string;
  scopeKey: string;
  sessionId: string;
  platform: WorldPlatform;
  platformLabel: string;
  botId: string;
  chatKind: WorldChatKind;
  chatLabel: string;
  topicLabel?: string;
  on: WorldOnMode;
  back: WorldBackMode;
  isPassThrough: boolean;
  activeTurn: boolean;
  activeTurnElapsedMs?: number;
  activeTurnStepCount?: number;
  activeTurnLastTool?: string;
  workerStatus?: WorldWorkerRunStatus;
  workerBranch?: string;
  prUrl?: string;
}

export interface WorldActiveSessionsSummary {
  sessions: WorldActiveSessionSummaryItem[];
  activeWorkerCount: number;
  maxConcurrentWorkers: number;
  queuedDispatchCount: number;
}

export interface ActiveSessionTurn {
  scopeKey: string;
  sessionId: string;
  senderId?: string;
  senderLabel?: string;
  eventId?: string;
  aborted: boolean;
  forceFinish: () => void;
  startedAtMs: number;
  stepCount: number;
  lastTool?: string;
}

export interface ObservedNativeUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  observedAt: string;
}

export class WorldControllerError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "WorldControllerError";
  }
}

// ---- Text Safety & Silent-Exit Guards ----

/** Reserved control commands and credential-bearing strings must never persist into local history. */
export function isSensitiveOrControlText(text: string): boolean {
  if (!text) return false;
  if (/^\s*\/(?:pair|confirm)(?:\s|$)/i.test(text)) return true;
  if (/\/(?:pair|confirm)\s+[a-f0-9]{16,}/i.test(text)) return true;
  if (/\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|xoxb-[A-Za-z0-9-]{16,})\b/.test(text)) {
    return true;
  }
  if (/(?:bot_?token|app_?secret|api_?key|access_?token)\s*[:=]\s*\S{8,}/i.test(text)) {
    return true;
  }
  return false;
}

/**
 * Recognizes the explicit silent-exit sentinel (`NO_REPLY` / `[NO_REPLY]`, ignoring
 * surrounding whitespace and inline/fenced backticks). When an assistant emits this sentinel,
 * World suppresses all external delivery cleanly with zero outbox receipts.
 */
export function isNoReplyText(text: string): boolean {
  if (!text) return false;
  const stripped = text.trim().replace(/^`+|`+$/g, "").trim();
  return /^\[?NO_REPLY\]?$/i.test(stripped);
}

export function safeActivityPreview(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (isSensitiveOrControlText(trimmed)) return "（已隐藏敏感或控制消息）";
  return redactDiagnosticSecrets(trimmed.slice(0, 100));
}

// ---- Dynamic `world-im` Runtime Loader & Receiver Mounting ----

export function candidateWorldRuntimePaths(explicitRuntimePath?: string): string[] {
  const out: string[] = [];
  const push = (p: string | undefined) => {
    if (!p) return;
    const resolved = path.resolve(p);
    if (!out.includes(resolved)) out.push(resolved);
  };

  push(explicitRuntimePath);
  push(process.env.PENGUIN_WORLD_RUNTIME_PATH);

  const bases: string[] = [process.cwd()];
  try {
    let cur = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 7; i += 1) {
      bases.push(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch {
    // ignore if import.meta.url cannot be resolved to file path
  }

  for (const base of bases) {
    push(path.join(base, "plugins", "world-receiver", "runtime", "node_modules", "world", "src", "runtime.mjs"));
    push(path.join(base, "..", "world-im", "src", "runtime.mjs"));
  }
  return out;
}

export async function loadWorldImRuntime(opts: {
  runtimePath?: string;
  log: (line: string) => void;
}): Promise<{
  worldMod: WorldImModule;
  worldRuntimePath: string;
  worldProtocolMajor: number;
  worldFeatures: string[];
} | null> {
  for (const candidate of candidateWorldRuntimePaths(opts.runtimePath)) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const mod = (await import(/* @vite-ignore */ pathToFileURL(candidate).href)) as WorldImModule;
      if (typeof mod.negotiate !== "function") continue;
      const negotiated = mod.negotiate({
        major: 1,
        required: REQUIRED_WORLD_FEATURES,
      });
      return {
        worldMod: mod,
        worldRuntimePath: candidate,
        worldProtocolMajor: negotiated.major,
        worldFeatures: [...negotiated.features],
      };
    } catch (err) {
      opts.log(
        `[world] failed to load world-im runtime at ${candidate}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  opts.log("[world] world-im runtime not found on disk; running in fallback mode");
  return null;
}

type ReceiverChannelItem = {
  scopeKey: string;
  subscription: string;
  channel: Record<string, unknown>;
};

export function subscribeReceiverRoutes(
  rec: WorldImReceiver,
  channelList: ReceiverChannelItem[],
  routeByScope: Map<string, { on: string; key: string; match: string; subscription: string }>,
): void {
  for (let i = 0; i < channelList.length; i += 1) {
    const route = rec.routes[i];
    const item = channelList[i];
    if (!route || !item) continue;
    const match = item.channel.kind === "group" ? "mention" : "message";
    try {
      rec.runtime.run("subscriptions.create", {
        on: route.on,
        subscription: item.subscription,
        consumer: WORLD_CONSUMER,
        match,
      });
    } catch {
      // Ignore if already subscribed.
    }
    routeByScope.set(item.scopeKey, {
      on: route.on,
      key: route.key,
      match,
      subscription: item.subscription,
    });
  }
}

function finalizeMountedReceiver(args: {
  platform: WorldPlatform;
  botId: string;
  scopes: WorldBindingRecord[];
  rec: WorldImReceiver;
  channelList: ReceiverChannelItem[];
  routeByScope: Map<string, { on: string; key: string; match: string; subscription: string }>;
  defaultMode: string;
  config: MountedReceiverEntry["config"];
  transportCalls: Array<Record<string, unknown>>;
}): MountedReceiverEntry {
  subscribeReceiverRoutes(args.rec, args.channelList, args.routeByScope);
  const st = args.rec.runtime.run("status") as { mode?: string; connection?: string };
  return {
    platform: args.platform,
    botId: args.botId,
    mode: st.mode ?? args.defaultMode,
    connection: st.connection ?? "ready",
    scopeCount: args.scopes.length,
    viaWorldRuntime: true,
    receiver: args.rec,
    routeByScope: args.routeByScope,
    config: args.config,
    transportCalls: args.transportCalls,
  };
}

export function mountWorldBotReceiver(args: {
  worldMod: WorldImModule | null;
  online: boolean;
  receiverToken: string;
  now: () => number;
  log: (line: string) => void;
  platform: WorldPlatform;
  botId: string;
  bindings: WorldBindingRecord[];
  account?: WorldAccountRecord;
}): MountedReceiverEntry {
  const { worldMod, online, receiverToken, now, log, platform, botId, bindings, account } = args;
  const scopeMap = new Map<string, WorldBindingRecord>();
  for (const b of bindings) {
    if (!scopeMap.has(b.scopeKey)) scopeMap.set(b.scopeKey, b);
  }
  const scopes = [...scopeMap.values()];
  const routeByScope = new Map<string, { on: string; key: string; match: string; subscription: string }>();
  const transportCalls: Array<Record<string, unknown>> = [];
  const accCfg = account?.config ?? {};

  if (!worldMod || scopes.length === 0 || platform === "wechat" || platform === "github") {
    return {
      platform,
      botId,
      mode:
        platform === "wechat"
          ? "wechat-fallback"
          : platform === "github"
            ? "github-app"
            : `${platform}-account-standby`,
      connection: online ? "ready" : "idle",
      scopeCount: scopes.length,
      viaWorldRuntime: Boolean(worldMod && platform !== "wechat" && platform !== "github"),
      receiver: null,
      routeByScope,
      config: {
        appId: asNonEmptyString(accCfg.appId) ?? botId,
        tenantKey: asNonEmptyString(accCfg.tenantKey) ?? "tenant_default",
        selfOpenId: asNonEmptyString(accCfg.selfOpenId),
        tgBotId: platform === "telegram" ? toNumericId(botId, false) : undefined,
        selfUsername: asNonEmptyString(accCfg.selfUsername),
        applicationId:
          platform === "discord"
            ? toSnowflake(asNonEmptyString(accCfg.applicationId) ?? botId)
            : undefined,
        guildId: asNonEmptyString(accCfg.guildId),
      },
      transportCalls,
    };
  }

  const transportSend = async (payload: Record<string, unknown>) => {
    transportCalls.push({ ...payload, sentAt: now() });
    return { ok: true };
  };

  try {
    if (platform === "qq") {
      const appId = toWorldId(asNonEmptyString(accCfg.appId) ?? botId, "qqapp");
      const seenKeys = new Set<string>();
      const channelList: ReceiverChannelItem[] = [];
      for (const [idx, b] of scopes.entries()) {
        const parsed = parseScopeKey(b.scopeKey, "qq", botId, b.chatKind);
        const peer = worldMod.qqPeer(appId, parsed.chatKind, parsed.chatId);
        const dedupe = `${parsed.chatKind}:${peer}`;
        if (seenKeys.has(dedupe)) continue;
        seenKeys.add(dedupe);
        const subName = toWorldId(`world_live_${idx}`, "wl");
        channelList.push({
          scopeKey: b.scopeKey,
          subscription: subName,
          channel: {
            name: toWorldId(`ch_${idx}_${parsed.chatId.slice(-8)}`, "ch"),
            kind: parsed.chatKind,
            peer,
            ...(parsed.chatKind === "group"
              ? { receive: b.on === "all" || b.observe ? "all" : "mention" }
              : {}),
            reply: { subscription: subName, consumer: WORLD_CONSUMER },
            exclusive: true,
          },
        });
      }
      const rec = worldMod.qqReceiver(
        receiverToken,
        { appId, alias: "qq", channels: channelList.map((c) => c.channel) },
        now,
      );
      rec.state("ready");
      return finalizeMountedReceiver({
        platform,
        botId,
        scopes,
        rec,
        channelList,
        routeByScope,
        defaultMode: "qq-origin-reply",
        config: { appId },
        transportCalls,
      });
    }

    if (platform === "feishu") {
      const appId = toWorldId(asNonEmptyString(accCfg.appId) ?? botId, "fsapp");
      const tenantKey = toWorldId(asNonEmptyString(accCfg.tenantKey) ?? "tenant_default", "fst");
      const selfOpenId = toWorldId(asNonEmptyString(accCfg.selfOpenId) ?? `ou_bot_${appId}`, "ou");
      const nameByChat = new Map<string, string>();
      const seenRoute = new Set<string>();
      const channelList: ReceiverChannelItem[] = [];
      for (const [idx, b] of scopes.entries()) {
        const parsed = parseScopeKey(b.scopeKey, "feishu", botId, b.chatKind);
        const chatId = toWorldId(parsed.chatId, "oc");
        const threadId = parsed.threadId ? toWorldId(parsed.threadId, "omt") : undefined;
        const rk = `${chatId}::${threadId ?? ""}`;
        if (seenRoute.has(rk)) continue;
        seenRoute.add(rk);
        let name = nameByChat.get(chatId);
        if (!name) {
          name = toWorldId(`fs_${idx}_${chatId.slice(-8)}`, "fs");
          nameByChat.set(chatId, name);
        }
        const isGroup = parsed.chatKind === "group";
        const subName = toWorldId(`world_live_${idx}`, "wl");
        channelList.push({
          scopeKey: b.scopeKey,
          subscription: subName,
          channel: {
            chatId,
            name,
            kind: parsed.chatKind,
            ...(threadId ? { threadId, thread: toWorldId(`th_${idx}_${threadId.slice(-8)}`, "th") } : {}),
            receive: isGroup ? (b.on === "all" || b.observe ? "all" : "mention") : "all",
            reply: { subscription: subName, consumer: WORLD_CONSUMER },
            send: isGroup && !threadId && b.back === "send",
          },
        });
      }
      const rec = worldMod.feishuReceiver(
        receiverToken,
        { appId, tenantKey, alias: "fs", channels: channelList.map((c) => c.channel) },
        now,
      );
      rec.state("ready", { selfOpenId, send: transportSend });
      return finalizeMountedReceiver({
        platform,
        botId,
        scopes,
        rec,
        channelList,
        routeByScope,
        defaultMode: "feishu",
        config: { appId, tenantKey, selfOpenId },
        transportCalls,
      });
    }

    if (platform === "telegram") {
      const tgBotId = toNumericId(botId, false);
      const selfUsername =
        asNonEmptyString(accCfg.selfUsername)?.replace(/^@/, "") ?? "penguin_world_bot";
      const nameByParent = new Map<string, string>();
      const seenRoute = new Set<string>();
      const channelList: ReceiverChannelItem[] = [];
      for (const [idx, b] of scopes.entries()) {
        const parsed = parseScopeKey(b.scopeKey, "telegram", botId, b.chatKind);
        const isGroup = parsed.chatKind === "group";
        const chatId = toNumericId(parsed.chatId, isGroup);
        const topicId = parsed.threadId ? toNumericId(parsed.threadId, false) : undefined;
        const rk = `${parsed.chatKind}:${chatId}:${topicId ?? ""}`;
        if (seenRoute.has(rk)) continue;
        seenRoute.add(rk);
        const pKey = `${parsed.chatKind}:${chatId}`;
        let name = nameByParent.get(pKey);
        if (!name) {
          name = toWorldId(`tg_${idx}_${Math.abs(Number(chatId.slice(-8)) || idx)}`, "tg");
          nameByParent.set(pKey, name);
        }
        const subName = toWorldId(`world_live_${idx}`, "wl");
        channelList.push({
          scopeKey: b.scopeKey,
          subscription: subName,
          channel: {
            name,
            chatId,
            kind: parsed.chatKind,
            ...(topicId ? { topicId, topic: toWorldId(`tp_${topicId}`, "tp") } : {}),
            receive: isGroup ? (b.on === "all" || b.observe ? "all" : "mention") : "all",
            reply: { subscription: subName, consumer: WORLD_CONSUMER },
            send: b.back === "send",
          },
        });
      }
      const rec = worldMod.telegramReceiver(
        receiverToken,
        { botId: tgBotId, alias: "tg", channels: channelList.map((c) => c.channel) },
        now,
      );
      rec.state("ready", { selfId: tgBotId, selfUsername, send: transportSend });
      return finalizeMountedReceiver({
        platform,
        botId,
        scopes,
        rec,
        channelList,
        routeByScope,
        defaultMode: "telegram",
        config: { tgBotId, selfUsername },
        transportCalls,
      });
    }

    if (platform === "discord") {
      const applicationId = toSnowflake(asNonEmptyString(accCfg.applicationId) ?? botId);
      const guildId = asNonEmptyString(accCfg.guildId)
        ? toSnowflake(asNonEmptyString(accCfg.guildId)!)
        : undefined;
      const nameByParent = new Map<string, string>();
      const seenRoute = new Set<string>();
      const channelList: ReceiverChannelItem[] = [];
      for (const [idx, b] of scopes.entries()) {
        const parsed = parseScopeKey(b.scopeKey, "discord", botId, b.chatKind);
        const isGroup = parsed.chatKind === "group";
        const channelId = toSnowflake(parsed.chatId);
        const threadId = parsed.threadId ? toSnowflake(parsed.threadId) : undefined;
        const rk = `${parsed.chatKind}:${channelId}:${threadId ?? ""}`;
        if (seenRoute.has(rk)) continue;
        seenRoute.add(rk);
        const pKey = `${parsed.chatKind}:${channelId}`;
        let name = nameByParent.get(pKey);
        if (!name) {
          name = toWorldId(`dc_${idx}_${channelId.slice(-8)}`, "dc");
          nameByParent.set(pKey, name);
        }
        const subName = toWorldId(`world_live_${idx}`, "wl");
        channelList.push({
          scopeKey: b.scopeKey,
          subscription: subName,
          channel: {
            name,
            channelId,
            kind: parsed.chatKind,
            ...(threadId ? { threadId, thread: toWorldId(`th_${threadId.slice(-8)}`, "th") } : {}),
            receive: isGroup ? (b.on === "all" || b.observe ? "all" : "mention") : "all",
            reply: { subscription: subName, consumer: WORLD_CONSUMER },
            send: b.back === "send",
          },
        });
      }
      const rec = worldMod.discordReceiver(
        receiverToken,
        {
          applicationId,
          ...(guildId ? { guildId } : {}),
          alias: "dc",
          messageContentIntent: true,
          channels: channelList.map((c) => c.channel),
        },
        now,
      );
      rec.state("ready", {
        selfId: applicationId,
        send: transportSend,
        deferInteraction: async () => {},
      });
      return finalizeMountedReceiver({
        platform,
        botId,
        scopes,
        rec,
        channelList,
        routeByScope,
        defaultMode: "discord",
        config: { applicationId, ...(guildId ? { guildId } : {}) },
        transportCalls,
      });
    }
  } catch (err) {
    log(
      `[world] failed to mount world-im ${platform} receiver (${botId}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return {
    platform,
    botId,
    mode: `${platform}-fallback`,
    connection: online ? "ready" : "idle",
    scopeCount: scopes.length,
    viaWorldRuntime: false,
    receiver: null,
    routeByScope,
    config: {},
    transportCalls,
  };
}

export function routeFrameThroughWorldReceiver(args: {
  mounted: Map<string, MountedReceiverEntry>;
  scopeKey: string;
  frame: NormalizedFrame;
  now: () => number;
  log: (line: string) => void;
}): { viaWorldRuntime: boolean; lease: WorldReplyLease | null } {
  const { mounted, scopeKey, frame, now, log } = args;
  const entry = mounted.get(`${frame.platform}:${frame.botId}`);
  if (!entry?.receiver) return { viaWorldRuntime: false, lease: null };

  const rec = entry.receiver;
  const route = entry.routeByScope.get(scopeKey);
  try {
    if (frame.platform === "qq") {
      const adapted = {
        kind: frame.chatKind === "private" ? "c2c" : "group",
        openid: frame.chatId,
        messageId: frame.eventId,
        senderOpenid: frame.senderId,
        content: frame.text,
        full: frame.chatKind === "group" && !frame.mentioned,
        mentioned: frame.mentioned,
        original: true,
      };
      if (!rec.owns(adapted)) return { viaWorldRuntime: false, lease: null };
      rec.accept(adapted, async (replyText: string) => {
        entry.transportCalls.push({ platform: "qq", chatId: frame.chatId, text: replyText, sentAt: now() });
        return { ok: true };
      });
    } else if (frame.platform === "feishu") {
      const selfOpenId = entry.config.selfOpenId ?? "ou_bot";
      const contentText =
        frame.mentioned && !frame.text.startsWith("@_user_1")
          ? `@_user_1 ${frame.text}`
          : frame.text;
      const adapted = {
        appId: entry.config.appId ?? frame.botId,
        tenantKey: entry.config.tenantKey ?? "tenant_default",
        chatId: toWorldId(frame.chatId, "oc"),
        chatType: frame.chatKind === "private" ? "p2p" : "group",
        ...(frame.threadId ? { threadId: toWorldId(frame.threadId, "omt") } : {}),
        messageType: "text",
        senderType: "user",
        senderId: toWorldId(frame.senderId, "ou"),
        messageId: toWorldId(frame.eventId, "om"),
        content: JSON.stringify({ text: contentText || " " }),
        mentions: frame.mentioned ? [{ openId: selfOpenId, key: "@_user_1" }] : [],
      };
      if (!rec.owns(adapted)) return { viaWorldRuntime: false, lease: null };
      rec.accept(adapted);
    } else if (frame.platform === "telegram") {
      const selfUsername = entry.config.selfUsername ?? "penguin_world_bot";
      const tgTopicId = frame.threadId ? toNumericId(frame.threadId, false) : undefined;
      const mentionPrefix = frame.mentioned && frame.chatKind === "group" ? `@${selfUsername} ` : "";
      const adapted = {
        message: {
          message_id: toNumericId(frame.eventId, false),
          chat: {
            id: toNumericId(frame.chatId, frame.chatKind === "group"),
            type: frame.chatKind === "private" ? "private" : "supergroup",
          },
          ...(tgTopicId ? { message_thread_id: tgTopicId } : {}),
          from: { id: toNumericId(frame.senderId, false), is_bot: false },
          text: `${mentionPrefix}${frame.text || " "}`,
          ...(mentionPrefix
            ? { entities: [{ type: "mention", offset: 0, length: mentionPrefix.trim().length }] }
            : {}),
        },
      };
      if (!rec.owns(adapted)) return { viaWorldRuntime: false, lease: null };
      rec.accept(adapted);
    } else if (frame.platform === "discord") {
      const selfId = entry.config.applicationId ?? toSnowflake(frame.botId);
      const threadId = frame.threadId ? toSnowflake(frame.threadId) : undefined;
      const mentionPrefix = frame.mentioned && frame.chatKind === "group" ? `<@${selfId}> ` : "";
      const adapted = {
        t: "MESSAGE_CREATE",
        d: {
          id: toSnowflake(frame.eventId),
          ...(frame.chatKind === "group"
            ? { guild_id: entry.config.guildId ?? "100000000000000001" }
            : {}),
          channel_id: toSnowflake(frame.chatId),
          ...(threadId ? { thread_id: threadId } : {}),
          author: { id: toSnowflake(frame.senderId), bot: false },
          content: `${mentionPrefix}${frame.text || " "}`,
          mentions: frame.mentioned ? [{ id: selfId }] : [],
        },
      };
      if (!rec.owns(adapted)) return { viaWorldRuntime: false, lease: null };
      rec.accept(adapted);
    } else {
      return { viaWorldRuntime: false, lease: null };
    }

    const subName = route?.subscription ?? WORLD_SUBSCRIPTION;
    const pulled = rec.runtime.run("inbox.pull", {
      subscription: subName,
      consumer: WORLD_CONSUMER,
    }) as { deliveryId?: string; event?: { eventId?: string } } | null;

    if (pulled?.deliveryId && pulled.event?.eventId && route) {
      return {
        viaWorldRuntime: true,
        lease: {
          receiver: rec,
          on: route.on,
          subscription: subName,
          consumer: WORLD_CONSUMER,
          deliveryId: pulled.deliveryId,
          worldEventId: pulled.event.eventId,
          used: false,
        },
      };
    }
    return { viaWorldRuntime: true, lease: null };
  } catch (err) {
    log(
      `[world] world-im receiver accept fallback (${frame.platform}): ${err instanceof Error ? err.message : String(err)}`,
    );
    return { viaWorldRuntime: false, lease: null };
  }
}

// ---- Scope Resolution ----

export function resolveScopeAndBindings(
  worldState: WorldState,
  explicitScopeKey: string | undefined,
  frame: NormalizedFrame,
): { scopeKey: string; matchedBindings: WorldBindingRecord[] } {
  const allBindings = worldState.listBindings().filter((b) => b.enabled);

  if (explicitScopeKey && explicitScopeKey.trim() !== "") {
    const key = explicitScopeKey.trim();
    return {
      scopeKey: key,
      matchedBindings: prioritizeExactPassThroughBindings(
        worldState,
        allBindings.filter((b) => b.scopeKey === key),
      ),
    };
  }

  const canonical =
    frame.platform === "github" && frame.threadId
      ? (() => {
          const num = Number(frame.threadId);
          const [owner, repo] = frame.chatId.split("/");
          const resourceKind: WorldGitHubResourceKind =
            frame.githubResourceKind ??
            (frame.rawFrame.resourceKind === "discussion"
              ? "discussion"
              : frame.rawFrame.resourceKind === "pr" || frame.rawFrame.isPullRequest === true
                ? "pr"
                : "issue");
          if (owner && repo && Number.isInteger(num) && num > 0) {
            return buildGitHubScopeKey({
              botId: frame.botId,
              owner,
              repo,
              resourceKind,
              number: num,
            });
          }
          return `${frame.platform}/${frame.botId}/repo/${frame.chatId}/${resourceKind}/${frame.threadId}`;
        })()
      : frame.threadId
        ? `${frame.platform}/${frame.botId}/${frame.chatKind}/${frame.chatId}/topic/${frame.threadId}`
        : `${frame.platform}/${frame.botId}/${frame.chatKind}/${frame.chatId}`;

  const exact = allBindings.filter((b) => b.scopeKey === canonical);
  if (exact.length > 0) {
    return {
      scopeKey: canonical,
      matchedBindings: prioritizeExactPassThroughBindings(worldState, exact),
    };
  }

  const structural = allBindings.filter((b) => {
    if (b.platform !== frame.platform) return false;
    if (frame.botId !== "default" && b.botId !== frame.botId) return false;
    const p = parseScopeKey(b.scopeKey, b.platform, b.botId, b.chatKind);
    return (
      p.chatKind === frame.chatKind &&
      p.chatId === frame.chatId &&
      (p.threadId ?? undefined) === (frame.threadId ?? undefined)
    );
  });
  if (structural.length > 0) {
    return {
      scopeKey: structural[0]!.scopeKey,
      matchedBindings: prioritizeExactPassThroughBindings(worldState, structural),
    };
  }

  return { scopeKey: canonical, matchedBindings: [] };
}
