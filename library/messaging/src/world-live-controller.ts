/**
 * World Live Controller — thin live runtime orchestrator.
 *
 * Delegates cohesive subsystems to `library/messaging/src/world/`:
 * - `world/runtime-bridge.ts`: `world-im` runtime loading, protocol negotiation, receiver mounting,
 *   platform frame normalization, `sendChecked` verification, delivery state machine, media staging.
 * - `world/hook-filters.ts`: Symmetric Inbound + Outbound scriptable hook filter engine
 *   (zero-secret child env, forced timeout, wildcard -> binding chaining, strict fail-closed outbound).
 * - `world/auth-vault.ts`: Credential vault helpers, CLI-first auth challenges, 5-min single-use
 *   one-time auth links, first-message owner claim, and staged 5-step diagnostics.
 * - `world/worktree-workers.ts`: Isolated Git Worktree Workers (`handoverScope` / `release`),
 *   same-scope dedupe, `maxConcurrentWorkers` guardrail, PR Pass-Through auto-binding.
 * - `world/interactions.ts`: 3-tier trusted identity, recent speakers, guarded approvals & executors,
 *   native IM approval cards, and `world_ask_user` interactive questions.
 * - `world/im-commands.ts`: Cross-platform IM control commands (`/stop`, `/status`, `/sessions`,
 *   `/relay`, `/confirm`, `/new`, `/share`), Discord slash commands, canonical External IM Envelope,
 *   Active Pull (`getScopeHistory`), Active Push (`sendProactiveMessage`), and `callScopeAction`.
 *
 * Core orchestration owned directly here:
 * - Lifecycle (`start`, `stop`, `stopAsync`, `sync`, `syncAsync`, `syncOutputHooks`)
 * - 4-Quadrant runtime wiring (`ingestFrame`, passive inbound/outbound hooks, Per-Session FIFO
 *   serial dispatch queue, turn progress feedback `reaction` / `live_edit`, `deliverOutbound`).
 */
import { randomUUID } from "node:crypto";
import { toFallbackMarkdown } from "@prismshadow/a2ui";
import type { AmspRecord } from "@prismshadow/penguin-core";
import type { ChannelEvent } from "@prismshadow/penguin-library-session";
import { splitReplyLines } from "./bridge.js";
import type { UpsertWorldInboundFilterInput } from "./repos/world-state.js";
import {
  buildScopeCapabilityMatrix,
  checkBindingCompatibility,
  evaluateExplain,
  getPlatformManifest,
  getScopePromptExamples,
  getSetupGuides,
  redactDiagnosticSecrets,
  type BindingCompatibilityInput,
  type BuildScopeCapabilityMatrixInput,
} from "./world-capabilities.js";
import {
  WorldTransportSupervisor,
  type WorldTransportCredentials,
  type WorldTransportInboundPayload,
  type WorldTransportOutboundRequest,
} from "./world-transports/index.js";
import {
  normalizeWorldGroupJoinPolicy,
  normalizeWorldSessionGranularity,
  type WorldAccountRecord,
  type WorldAccountTestRequest,
  type WorldActivityEntry,
  type WorldApprovalEffect,
  type WorldApprovalRecord,
  type WorldBindingRecord,
  type WorldCompatibilityResult,
  type WorldDeliveryRecord,
  type WorldDeliveryState,
  type WorldDiagnosticResult,
  type WorldDiscoveredScope,
  type WorldExplainRequest,
  type WorldExplainResponse,
  type WorldHistoryAttachment,
  type WorldHistoryMessage,
  type WorldHookFilterDirection,
  type WorldHookFilterRule,
  type WorldInboundFilterContext,
  type WorldInboundFilterDecision,
  type WorldInboundFilterFn,
  type WorldInboundFilterRule,
  type WorldMemberToolPolicy,
  type WorldOneTimeAuthSubmit,
  type WorldOutboundButton,
  type WorldOutboundFilterContext,
  type WorldOutboundFilterDecision,
  type WorldOutboxReceipt,
  type WorldPlatform,
  type WorldPlatformManifest,
  type WorldPlatformSetupGuide,
  type WorldPendingOwnerClaim,
  type WorldPromptExample,
  type WorldQuestionRecord,
  type WorldQuestionStatus,
  type WorldRecentSpeakerRecord,
  type WorldRelaySessionResult,
  type WorldRuntimeReceiverInfo,
  type WorldRuntimeStatus,
  type WorldScopeCapabilityItem,
  type WorldScopeMessagesResponse,
  type WorldSenderTrustTier,
  type WorldSessionGranularity,
  type WorldSessionTriggerOrigin,
  type WorldStopTurnResult,
  type WorldTransportStatusInfo,
  type WorldTrustedControllerRecord,
  type WorldTurnProgressMode,
} from "./world-vocabulary.js";

// ---- Subsystem Modules (strict DAG, zero circular imports) ----
import {
  buildWorldAuthChallenge,
  claimFirstOwnerWithHost,
  getAuthStatusFromHost,
  getWorldAuthChallengeKind,
  listPendingOwnerClaimsFromHost,
  OneTimeAuthTokenManager,
  startAuthFlowFromHost,
  testAccountConnectionLiveWithHost,
  testAccountConnectionWithHost,
  type AuthVaultHost,
  type WorldAuthPlatformSummary,
  type WorldAuthStatusResponse,
  type WorldClaimFirstOwnerInput,
  type WorldClaimFirstOwnerResult,
  type WorldStartAuthFlowResult,
} from "./world/auth-vault.js";
import {
  compilePersistedInboundRule,
  compilePersistedOutboundRule,
  createDebounceInboundFilter,
  evaluateInboundFilterChain,
  evaluateOutboundFilterChain,
  executeExternalHookScript,
  matchesFilterScope,
  PERSISTED_FILTER_PREFIX,
  sanitizeFilterChildEnv,
  validatePersistedFilterInput,
  type CompiledPersistedInboundRule,
  type CompiledPersistedOutboundRule,
  type DeferredScopeBuffer,
  type DeferredScopeMessageItem,
  type WorldOutboundFilterFn,
} from "./world/hook-filters.js";
import {
  abortScopeTurnWithHost,
  buildExternalInboundRecords,
  callScopeActionWithHost,
  extractDiscordSlashCommand,
  extractStopCallback,
  getScopeHistoryWithHost,
  handleDiscordSlashCommandWithHost,
  handleStopCallbackFrame,
  handleTextApprovalCommand,
  handleUnifiedControlCommand,
  isUnifiedControlCommand,
  listActiveSessionsSummaryWithHost,
  manageScopeBindingWithHost,
  relaySessionWithHost,
  sendProactiveMessageWithHost,
  splitScopeToIndependentSessionWithHost,
  type ImCommandsHost,
} from "./world/im-commands.js";
import {
  answerQuestionWithHost,
  askUserWithHost,
  createNaturalApprovalWithHost,
  detectApprovalIntent,
  dispatchNativeApprovalCardWithHost,
  executeApprovalWithHost,
  extractApprovalInteraction,
  extractQuestionCallback,
  getAccountTurnProgressModeFromState,
  getMemberToolPolicyFromState,
  grantAccountControllerWithHost,
  handleApprovalInteractionFrame,
  handleQuestionCallbackFrame,
  isTrustedControllerInState,
  listBotControllersFromState,
  listBotRecentSpeakersWithHost,
  listQuestionsFromState,
  matchQuestionOption,
  maybeAutoDispatchApprovalCardWithHost,
  requestCrossGroupShareWithHost,
  requestFileSendApprovalWithHost,
  requestGitHubPrMergeWithHost,
  requestGroupReopenApprovalWithHost,
  resolveApprovalWithGuardUsingHost,
  revokeAccountControllerWithHost,
  setAccountMemberToolPolicyWithHost,
  setAccountSecuritySettingsWithHost,
  setAccountSessionGranularityWithHost,
  setAccountTurnProgressModeWithHost,
  type InteractionsHost,
  type TrackedApprovalCard,
  type WorldAnswerQuestionArgs,
  type WorldAnswerQuestionResult,
  type WorldApprovalRequestResult,
  type WorldAskUserArgs,
  type WorldAskUserResult,
  type WorldNativeApprovalCardResult,
  type WorldRequestCrossGroupShareOptions,
  type WorldRequestCrossGroupShareResult,
  type WorldRequestFileSendOptions,
  type WorldRequestGitHubPrMergeOptions,
  type WorldRequestGroupReopenOptions,
  type WorldResolveGuardedOutcome,
} from "./world/interactions.js";
import {
  asNonEmptyString,
  computeAccountFingerprint,
  createInboundDeliveryRecord,
  createProactiveDeliveryRecord,
  createRotatedSessionWithHost,
  deliverOutboundWithHost,
  fireTurnProgressReactionWithHost,
  handleTransportStatusChangeWithHost,
  isNoReplyText,
  isRecord,
  isSensitiveOrControlText,
  loadWorldImRuntime,
  MAX_ACTIVITY_ENTRIES,
  MAX_DEDUPE_ENTRIES,
  MAX_OUTBOX_ENTRIES,
  mergeStagedAttachments,
  mountWorldBotReceiver,
  normalizePlatformFrame,
  notifyTrustedOwnerOfNewGroupWithHost,
  parseScopeKey,
  PLATFORM_LABELS,
  prioritizeExactPassThroughBindings,
  recordInboundHistoryWithHost,
  recordQQBotStatePermissionsInMap,
  resolveScopeAndBindings,
  routeFrameThroughWorldReceiver,
  safeActivityPreview,
  transitionDeliveryRecord,
  tryAutoSessionWithHost,
  tryRecordDiscoveredScopeWithHost,
  verifySendChecked,
  WATCHER_SAFETY_TTL_MS,
  WorldControllerError,
  type ActiveSessionTurn,
  type ActivityRecordInput,
  type DeliverOutboundArgs,
  type MountedReceiverEntry,
  type NormalizedFrame,
  type ObservedNativeUsage,
  type RuntimeBridgeHost,
  type WorldActiveSessionsSummary,
  type WorldActiveSessionSummaryItem,
  type WorldActivityFilter,
  type WorldCreateSessionArgs,
  type WorldDefaultProjectAgent,
  type WorldDeliveryFilter,
  type WorldImModule,
  type WorldIngestRequest,
  type WorldIngestResult,
  type WorldLiveControllerDeps,
  type WorldManageBindingArgs,
  type WorldManageBindingResult,
  type WorldOutboxFilter,
  type WorldProactiveSendArgs,
  type WorldProactiveSendAttachment,
  type WorldProactiveSendResult,
  type WorldReplyLease,
  type WorldScopeActionArgs,
  type WorldScopeActionResult,
  type WorldSessionLookup,
  type WorldSessionRecord,
  type WorldSplitIndependentResult,
} from "./world/runtime-bridge.js";
import {
  extractPrUrlFromText,
  getWorkerRunFromHost,
  handoverScopeWithHost,
  listWorkerRunsFromHost,
  type WorktreeWorkersHost,
  type WorldHandoverScopeArgs,
  type WorldHandoverScopeResult,
  type WorldWorkerRunView,
} from "./world/worktree-workers.js";

// ---- 100% Backwards-Compatible Re-Exports ----
export {
  buildWorldAuthChallenge,
  createDebounceInboundFilter,
  evaluateInboundFilterChain,
  evaluateOutboundFilterChain,
  executeExternalHookScript,
  extractPrUrlFromText,
  getWorldAuthChallengeKind,
  isNoReplyText,
  isSensitiveOrControlText,
  matchesFilterScope,
  sanitizeFilterChildEnv,
  WorldControllerError,
};
export type {
  WorldActiveSessionsSummary,
  WorldActiveSessionSummaryItem,
  WorldActivityFilter,
  WorldAnswerQuestionArgs,
  WorldAnswerQuestionResult,
  WorldApprovalRequestResult,
  WorldAskUserArgs,
  WorldAskUserResult,
  WorldAuthPlatformSummary,
  WorldAuthStatusResponse,
  WorldClaimFirstOwnerInput,
  WorldClaimFirstOwnerResult,
  WorldCreateSessionArgs,
  WorldDefaultProjectAgent,
  WorldDeliveryFilter,
  WorldHandoverScopeArgs,
  WorldHandoverScopeResult,
  WorldIngestRequest,
  WorldIngestResult,
  WorldLiveControllerDeps,
  WorldManageBindingArgs,
  WorldManageBindingResult,
  WorldNativeApprovalCardResult,
  WorldOutboundFilterContext,
  WorldOutboundFilterDecision,
  WorldOutboundFilterFn,
  WorldOutboxFilter,
  WorldProactiveSendArgs,
  WorldProactiveSendAttachment,
  WorldProactiveSendResult,
  WorldRequestCrossGroupShareOptions,
  WorldRequestCrossGroupShareResult,
  WorldRequestFileSendOptions,
  WorldRequestGitHubPrMergeOptions,
  WorldRequestGroupReopenOptions,
  WorldResolveGuardedOutcome,
  WorldScopeActionArgs,
  WorldScopeActionResult,
  WorldSessionLookup,
  WorldSessionRecord,
  WorldSplitIndependentResult,
  WorldStartAuthFlowResult,
  WorldWorkerRunView,
};

interface DeferredScopeLatest {
  req: WorldIngestRequest;
  normalized: NormalizedFrame;
  wakingBindings: WorldBindingRecord[];
  lease: WorldReplyLease | null;
  viaWorldRuntime: boolean;
  autoCreatedSession: boolean;
}

export class WorldLiveController {
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly receiverToken = randomUUID().replace(/-/g, "");
  private readonly transportSupervisor: WorldTransportSupervisor;
  private readonly oneTimeAuthManager: OneTimeAuthTokenManager;
  private worldMod: WorldImModule | null = null;
  private worldRuntimePath: string | null = null;
  private worldProtocolMajor: number | null = null;
  private worldFeatures: string[] = [];

  private online = false;
  private startedAtMs: number | null = null;
  private startedAtIso: string | null = null;
  private inboundCount = 0;
  private outboundCount = 0;
  private lastEventAt: string | null = null;

  private readonly mounted = new Map<string, MountedReceiverEntry>();
  private readonly dedupeKeys = new Set<string>();
  private readonly outbox: WorldOutboxReceipt[] = [];
  private readonly deliveries: WorldDeliveryRecord[] = [];
  private readonly activityLog: WorldActivityEntry[] = [];
  private readonly activeWatchers = new Set<() => void>();
  private readonly outputHookUnsubs = new Map<string, () => void>();
  private readonly activeInboundSessions = new Map<string, number>();
  private readonly activeTriggerBySession = new Map<string, WorldSessionTriggerOrigin>();
  private readonly activeTurnsBySession = new Map<string, ActiveSessionTurn>();
  private readonly stopCallbackSessionAliases = new Map<string, string>();
  private readonly lastObservedUsageBySession = new Map<string, ObservedNativeUsage>();
  private readonly sessionDispatchChains = new Map<string, Promise<void>>();
  private readonly inFlightAutoSessions = new Map<string, Promise<WorldBindingRecord | null>>();
  private readonly inFlightAccountSessions = new Map<string, Promise<string | null>>();
  private readonly dispatchedEventSessions = new Set<string>();
  private queuedDispatchCount = 0;
  private readonly maxConcurrentWorkers: number;
  private readonly botCredentialPresence = new Map<string, boolean>();
  private readonly botDiagnostics = new Map<string, WorldDiagnosticResult>();
  private readonly scopePlatformPermissions = new Map<
    string,
    {
      observeAll?: boolean;
      proactiveSend?: boolean;
      receiveScope?: string;
      adminPermissions?: Record<string, boolean>;
    }
  >();
  private readonly lastTransportStatusSig = new Map<string, string>();
  private readonly liveTransportSeenBots = new Set<string>();
  private readonly wechatContextTokens = new Map<string, string>();
  private readonly approvalCardMessages = new Map<string, TrackedApprovalCard[]>();
  private readonly programmaticInboundFilters = new Map<string, WorldInboundFilterFn>();
  private readonly programmaticOutboundFilters = new Map<string, WorldOutboundFilterFn>();
  private persistedInboundRules: CompiledPersistedInboundRule[] = [];
  private persistedOutboundRules: CompiledPersistedOutboundRule[] = [];
  private readonly deferredScopes = new Map<string, DeferredScopeBuffer<DeferredScopeLatest>>();
  private observedServerOrigin?: string;

  observeServerOrigin(origin: string): void {
    const trimmed = origin.trim().replace(/\/+$/, "");
    if (/^https?:\/\//i.test(trimmed)) {
      this.observedServerOrigin = trimmed;
    }
  }

  constructor(private readonly deps: WorldLiveControllerDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.log = deps.log ?? (() => {});
    this.oneTimeAuthManager = new OneTimeAuthTokenManager(this.now);
    this.maxConcurrentWorkers =
      typeof deps.maxConcurrentWorkers === "number" &&
      Number.isFinite(deps.maxConcurrentWorkers) &&
      deps.maxConcurrentWorkers >= 1
        ? Math.floor(deps.maxConcurrentWorkers)
        : 3;
    this.transportSupervisor = new WorldTransportSupervisor({
      ...(deps.credentialStorePath ? { credentialStorePath: deps.credentialStorePath } : {}),
      ...(deps.mediaStagingDir ? { mediaStagingDir: deps.mediaStagingDir } : {}),
      shouldRetainScopeMedia: (scopeKey) => this.shouldRetainScopeMedia(scopeKey),
      onInbound: async (payload) => {
        await this.handleTransportInbound(payload);
      },
      onStatusChange: (status) => {
        this.handleTransportStatusChange(status);
      },
      log: this.log,
    });
  }

  // ---- Host Adapters for Extracted Modules ----

  private getRuntimeBridgeHost(): RuntimeBridgeHost {
    return {
      worldState: this.deps.worldState,
      messagingHistory: this.deps.messagingHistory,
      transportSupervisor: this.transportSupervisor,
      mounted: this.mounted,
      outbox: this.outbox,
      wechatContextTokens: this.wechatContextTokens,
      scopePlatformPermissions: this.scopePlatformPermissions,
      lastTransportStatusSig: this.lastTransportStatusSig,
      liveTransportSeenBots: this.liveTransportSeenBots,
      inFlightAutoSessions: this.inFlightAutoSessions,
      inFlightAccountSessions: this.inFlightAccountSessions,
      ...(this.deps.sessions ? { sessions: this.deps.sessions } : {}),
      ...(this.deps.createSession ? { createSession: this.deps.createSession } : {}),
      ...(this.deps.resolveDefaultProjectAgent
        ? { resolveDefaultProjectAgent: this.deps.resolveDefaultProjectAgent }
        : {}),
      now: this.now,
      log: this.log,
      sync: () => this.sync(),
      bumpOutbound: (deliveredAt) => {
        this.outboundCount += 1;
        this.lastEventAt = deliveredAt;
      },
      recordActivity: (input) => this.recordActivity(input),
      listBotControllers: (p, b) => this.listBotControllers(p, b),
      sendProactiveMessage: (args) => this.sendProactiveMessage(args),
    };
  }

  private getAuthVaultHost(): AuthVaultHost {
    return {
      worldState: this.deps.worldState,
      transportSupervisor: this.transportSupervisor,
      mounted: this.mounted,
      botDiagnostics: this.botDiagnostics,
      getWorldMod: () => this.worldMod,
      isOnline: () => this.online,
      now: this.now,
      getObservedServerOrigin: () => this.observedServerOrigin,
      hasBotCredentials: (p, b) => this.hasBotCredentials(p, b),
      getTransportStatus: (p, b) => this.getTransportStatus(p, b),
      listBotControllers: (p, b) => this.listBotControllers(p, b),
      grantAccountController: (name, input) => this.grantAccountController(name, input),
      createOneTimeAuthSubmit: (p, opts) => this.createOneTimeAuthSubmit(p, opts),
      ...(this.deps.createSession ? { createSession: this.deps.createSession } : {}),
      ...(this.deps.resolveDefaultProjectAgent
        ? { resolveDefaultProjectAgent: this.deps.resolveDefaultProjectAgent }
        : {}),
      sync: () => this.sync(),
    };
  }

  private getWorkersHost(): WorktreeWorkersHost {
    return {
      worldState: this.deps.worldState,
      messagingHistory: this.deps.messagingHistory,
      runner: this.deps.runner,
      channels: this.deps.channels,
      ...(this.deps.sessions ? { sessions: this.deps.sessions } : {}),
      ...(this.deps.createSession ? { createSession: this.deps.createSession } : {}),
      ...(this.deps.resolveDefaultProjectAgent
        ? { resolveDefaultProjectAgent: this.deps.resolveDefaultProjectAgent }
        : {}),
      activeWatchers: this.activeWatchers,
      maxConcurrentWorkers: this.maxConcurrentWorkers,
      sync: () => this.sync(),
      recordActivity: (input) => this.recordActivity(input),
      sendProactiveMessage: (args) => this.sendProactiveMessage(args),
    };
  }

  private getInteractionsHost(): InteractionsHost {
    return {
      worldState: this.deps.worldState,
      messagingHistory: this.deps.messagingHistory,
      runner: this.deps.runner,
      transportSupervisor: this.transportSupervisor,
      activeTriggerBySession: this.activeTriggerBySession,
      approvalCardMessages: this.approvalCardMessages,
      now: this.now,
      log: this.log,
      sync: () => this.sync(),
      recordActivity: (input) => this.recordActivity(input),
      createRotatedSession: (anchor, title, prevId) =>
        this.createRotatedSession(anchor, title, prevId),
      deliverOutbound: (args) => this.deliverOutbound(args),
      createDeliveryRecord: (b, eid, req) => this.createDeliveryRecord(b, eid, req),
      dispatchToSession: (b, f, recs, lease, dlv, req) =>
        this.dispatchToSession(b, f, recs, lease, dlv, req),
      bumpInbound: (nowMs) => {
        this.inboundCount += 1;
        this.lastEventAt = new Date(nowMs).toISOString();
      },
    };
  }

  private getImCommandsHost(): ImCommandsHost {
    return {
      worldState: this.deps.worldState,
      messagingHistory: this.deps.messagingHistory,
      runner: this.deps.runner,
      transportSupervisor: this.transportSupervisor,
      activeTurnsBySession: this.activeTurnsBySession,
      activeTriggerBySession: this.activeTriggerBySession,
      stopCallbackSessionAliases: this.stopCallbackSessionAliases,
      lastObservedUsageBySession: this.lastObservedUsageBySession,
      scopePlatformPermissions: this.scopePlatformPermissions,
      outbox: this.outbox,
      maxConcurrentWorkers: this.maxConcurrentWorkers,
      getQueuedDispatchCount: () => this.queuedDispatchCount,
      now: this.now,
      log: this.log,
      sync: () => this.sync(),
      recordActivity: (input) => this.recordActivity(input),
      bumpInbound: (nowMs) => {
        this.inboundCount += 1;
        this.lastEventAt = new Date(nowMs).toISOString();
      },
      bumpOutbound: (deliveredAt) => {
        this.outboundCount += 1;
        this.lastEventAt = deliveredAt;
      },
      getActiveTriggerOrigin: (sid) => this.getActiveTriggerOrigin(sid),
      isTrustedController: (p, b, s) => this.isTrustedController(p, b, s),
      listWorkerRuns: (filter) => this.listWorkerRuns(filter),
      getManifest: (platform) => this.getManifest(platform),
      checkCompatibility: (input) => this.checkCompatibility(input),
      buildScopeCapabilityMatrix: (input) => this.buildScopeCapabilityMatrix(input),
      recordQQBotStatePermissions: (sk, d) => this.recordQQBotStatePermissions(sk, d),
      computeAccountFingerprint: (b) => this.computeAccountFingerprint(b),
      createProactiveDeliveryRecord: (b, eid, fp, sk) =>
        createProactiveDeliveryRecord({
          deliveries: this.deliveries,
          now: this.now,
          binding: b,
          eventId: eid,
          accountFingerprint: fp,
          scopeKey: sk,
        }),
      transitionDelivery: (rec, st, reason, extra) => this.transitionDelivery(rec, st, reason, extra),
      deliverOutbound: (args) => this.deliverOutbound(args),
      createRotatedSession: (anchor, title, prevId) =>
        this.createRotatedSession(anchor, title, prevId),
      hasCreateSession: () => Boolean(this.deps.createSession),
      requestCrossGroupShare: (src, opts) => this.requestCrossGroupShare(src, opts),
      maybeAutoDispatchApprovalCard: (approval) =>
        maybeAutoDispatchApprovalCardWithHost(this.getInteractionsHost(), approval),
      resolveApprovalWithGuard: (id, input) => this.resolveApprovalWithGuard(id, input),
    };
  }

  // ---- Lifecycle: Start, Sync, Output Hooks, Stop ----

  async start(): Promise<void> {
    if (!this.worldMod) {
      const loaded = await loadWorldImRuntime({
        ...(this.deps.runtimePath ? { runtimePath: this.deps.runtimePath } : {}),
        log: this.log,
      });
      if (loaded) {
        this.worldMod = loaded.worldMod;
        this.worldRuntimePath = loaded.worldRuntimePath;
        this.worldProtocolMajor = loaded.worldProtocolMajor;
        this.worldFeatures = loaded.worldFeatures;
      }
    }
    this.online = true;
    this.startedAtMs = this.now();
    this.startedAtIso = new Date(this.startedAtMs).toISOString();
    this.hydratePersistedFilters();
    await this.syncAsync();
    this.syncOutputHooks();
    this.log(
      `[world] live controller started (protocol=${this.worldProtocolMajor ?? "fallback"}, receivers=${this.mounted.size}, outputHooks=${this.outputHookUnsubs.size}, inFilters=${this.persistedInboundRules.length}, outFilters=${this.persistedOutboundRules.length})`,
    );
  }

  async syncAsync(): Promise<void> {
    this.sync();
    await this.transportSupervisor.syncAccounts(
      this.deps.worldState.listAccounts(),
      this.deps.legacyCredentialsProvider?.(),
    );
  }

  sync(): void {
    for (const entry of this.mounted.values()) {
      try {
        entry.receiver?.state("idle");
      } catch {
        // Ignore teardown errors on stale receivers.
      }
    }
    this.mounted.clear();

    const bindings = this.deps.worldState.listBindings();
    const accounts = this.deps.worldState.listAccounts();

    const accountByBot = new Map<string, WorldAccountRecord>();
    for (const acc of accounts) {
      if (!acc.enabled) continue;
      accountByBot.set(`${acc.platform}:${acc.botId}`, acc);
    }

    const bindingsByBot = new Map<string, WorldBindingRecord[]>();
    for (const b of bindings) {
      if (!b.enabled) continue;
      const key = `${b.platform}:${b.botId}`;
      const list = bindingsByBot.get(key) ?? [];
      list.push(b);
      bindingsByBot.set(key, list);
    }

    const botKeys = new Set<string>([...accountByBot.keys(), ...bindingsByBot.keys()]);
    for (const key of botKeys) {
      const botBindings = bindingsByBot.get(key) ?? [];
      const account = accountByBot.get(key);
      const platform = (botBindings[0]?.platform ?? account!.platform) as WorldPlatform;
      const botId = botBindings[0]?.botId ?? account!.botId;

      const entry = mountWorldBotReceiver({
        worldMod: this.worldMod,
        online: this.online,
        receiverToken: this.receiverToken,
        now: this.now,
        log: this.log,
        platform,
        botId,
        bindings: botBindings,
        ...(account ? { account } : {}),
      });
      this.mounted.set(key, entry);
    }

    this.syncOutputHooks();
  }

  private isDesktopOutputSyncEnabled(b: WorldBindingRecord): boolean {
    if (typeof b.syncDesktopOutput === "boolean") return b.syncDesktopOutput;
    return b.on === "off" && !b.observe && b.back === "send";
  }

  syncOutputHooks(): void {
    const desiredSessions = new Set<string>();
    if (this.online) {
      for (const b of this.deps.worldState.listBindings()) {
        if (b.enabled && this.isDesktopOutputSyncEnabled(b) && b.sessionId) {
          desiredSessions.add(b.sessionId);
        }
      }
    }

    for (const [sessionId, unsub] of [...this.outputHookUnsubs.entries()]) {
      if (!desiredSessions.has(sessionId)) {
        this.outputHookUnsubs.delete(sessionId);
        try {
          unsub();
        } catch {
          // ignore
        }
      }
    }

    for (const sessionId of desiredSessions) {
      if (this.outputHookUnsubs.has(sessionId)) continue;
      const unsub = this.attachPersistentOutputHook(sessionId);
      this.outputHookUnsubs.set(sessionId, unsub);
    }
  }

  private clearDeferredScopes(): void {
    for (const buf of this.deferredScopes.values()) {
      if (buf.timer) {
        clearTimeout(buf.timer);
        buf.timer = null;
      }
    }
    this.deferredScopes.clear();
  }

  private disposeRuntimeResources(): void {
    this.online = false;
    this.clearDeferredScopes();
    for (const dispose of [...this.activeWatchers]) {
      try {
        dispose();
      } catch {
        // ignore
      }
    }
    this.activeWatchers.clear();
    for (const unsub of [...this.outputHookUnsubs.values()]) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
    this.outputHookUnsubs.clear();
    this.activeInboundSessions.clear();
    this.activeTriggerBySession.clear();
    this.activeTurnsBySession.clear();
    this.inFlightAutoSessions.clear();
    this.inFlightAccountSessions.clear();
    for (const entry of this.mounted.values()) {
      try {
        entry.receiver?.state("idle");
      } catch {
        // ignore
      }
    }
    this.mounted.clear();
  }

  stop(): void {
    this.disposeRuntimeResources();
    void this.transportSupervisor.stopAll();
    this.log("[world] live controller stopped");
  }

  async stopAsync(): Promise<void> {
    this.disposeRuntimeResources();
    await this.transportSupervisor.stopAll();
    this.log("[world] live controller stopped (async)");
  }

  // ---- Runtime Telemetry, Capabilities & Query Surface ----

  status(): WorldRuntimeStatus {
    const bindings = this.deps.worldState.listBindings();
    const accounts = this.deps.worldState.listAccounts();
    const activeReceivers: WorldRuntimeReceiverInfo[] = [...this.mounted.values()].map((m) => {
      const ts = this.transportSupervisor.getStatus(m.platform, m.botId);
      return {
        platform: m.platform,
        botId: m.botId,
        mode: m.mode,
        connection: m.connection,
        scopeCount: m.scopeCount,
        viaWorldRuntime: m.viaWorldRuntime,
        transportMode: ts.mode,
        transportState: ts.state,
        reconnectAttempts: ts.reconnectAttempts,
        ...(ts.identityLabel ? { identityLabel: ts.identityLabel } : {}),
        ...(ts.lastError ? { lastError: ts.lastError } : {}),
      };
    });
    return {
      online: this.online,
      startedAt: this.startedAtIso,
      uptimeMs:
        this.online && this.startedAtMs !== null ? Math.max(0, this.now() - this.startedAtMs) : 0,
      worldProtocolMajor: this.worldProtocolMajor,
      worldRuntimePath: this.worldRuntimePath,
      worldFeatures: [...this.worldFeatures],
      activeReceivers,
      bindingCount: bindings.length,
      accountCount: accounts.length,
      inboundCount: this.inboundCount,
      outboundCount: this.outboundCount,
      lastEventAt: this.lastEventAt,
      queuedDispatchCount: this.queuedDispatchCount,
      activeWorkerCount: this.listWorkerRuns({ status: "running" }).length,
      maxConcurrentWorkers: this.maxConcurrentWorkers,
    };
  }

  getOutbox(filter: WorldOutboxFilter = {}): WorldOutboxReceipt[] {
    let items = this.outbox;
    if (filter.scopeKey) items = items.filter((r) => r.scopeKey === filter.scopeKey);
    if (filter.platform) items = items.filter((r) => r.platform === filter.platform);
    if (filter.sessionId) items = items.filter((r) => r.sessionId === filter.sessionId);
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)));
    return items.slice(-limit);
  }

  getDeliveries(filter: WorldDeliveryFilter = {}): WorldDeliveryRecord[] {
    let items = this.deliveries;
    if (filter.scopeKey) items = items.filter((d) => d.scopeKey === filter.scopeKey);
    if (filter.bindingName) items = items.filter((d) => d.bindingName === filter.bindingName);
    if (filter.state) items = items.filter((d) => d.state === filter.state);
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 100)));
    return items.slice(-limit).reverse().map((d) => ({ ...d }));
  }

  getManifest(platform: string): WorldPlatformManifest {
    return getPlatformManifest(platform, this.worldMod);
  }

  getSetupGuides(): Record<WorldPlatform, WorldPlatformSetupGuide> {
    return getSetupGuides(this.worldMod);
  }

  buildScopeCapabilityMatrix(
    input: Omit<BuildScopeCapabilityMatrixInput, "worldMod">,
  ): WorldScopeCapabilityItem[] {
    const scopeKey = input.binding?.scopeKey;
    const livePerms = scopeKey ? this.scopePlatformPermissions.get(scopeKey) : undefined;
    return buildScopeCapabilityMatrix({
      ...input,
      ...(input.platformPermissions ?? livePerms
        ? { platformPermissions: { ...livePerms, ...input.platformPermissions } }
        : {}),
      worldMod: this.worldMod,
    });
  }

  getScopePlatformPermissions(scopeKey: string): {
    observeAll?: boolean;
    proactiveSend?: boolean;
    receiveScope?: string;
    adminPermissions?: Record<string, boolean>;
  } | undefined {
    return this.scopePlatformPermissions.get(scopeKey);
  }

  getScopePromptExamples(platform: WorldPlatform, chatLabel?: string): WorldPromptExample[] {
    return getScopePromptExamples(platform, chatLabel, this.worldMod);
  }

  getRecentActivity(opts: WorldActivityFilter = {}): WorldActivityEntry[] {
    let items = this.activityLog;
    if (opts.scopeKey) {
      items = items.filter((a) => a.scopeKey === opts.scopeKey);
    }
    const limit = Math.max(1, Math.min(MAX_ACTIVITY_ENTRIES, Math.floor(opts.limit ?? 50)));
    return items.slice(0, limit).map((a) => ({ ...a }));
  }

  checkCompatibility(input: BindingCompatibilityInput): WorldCompatibilityResult {
    return checkBindingCompatibility(input, this.worldMod);
  }

  explainEvent(input: WorldExplainRequest): WorldExplainResponse {
    return evaluateExplain(
      input,
      {
        bindings: this.deps.worldState.listBindings(),
        accounts: this.deps.worldState.listAccounts(),
        isHistoryRetained: (scopeKey) => this.deps.messagingHistory.getPolicy(scopeKey).retain,
      },
      this.worldMod,
    );
  }

  // ---- Symmetric Inbound & Outbound Hook Filter Engine (delegates to `world/hook-filters.ts`) ----

  registerInboundFilter(name: string, fn: WorldInboundFilterFn): () => void {
    const key = name.trim();
    if (!key) {
      throw new WorldControllerError(400, "invalid_filter_name", "前置过滤器名称不能为空。");
    }
    this.programmaticInboundFilters.set(key, fn);
    return () => {
      if (this.programmaticInboundFilters.get(key) === fn) {
        this.programmaticInboundFilters.delete(key);
      }
    };
  }

  unregisterInboundFilter(name: string): boolean {
    return this.programmaticInboundFilters.delete(name.trim());
  }

  listInboundFilters(): string[] {
    return [
      ...this.programmaticInboundFilters.keys(),
      ...this.persistedInboundRules.map((c) => `${PERSISTED_FILTER_PREFIX}${c.rule.name}`),
    ];
  }

  registerOutboundFilter(name: string, fn: WorldOutboundFilterFn): () => void {
    const key = name.trim();
    if (!key) {
      throw new WorldControllerError(400, "invalid_filter_name", "出站过滤器名称不能为空。");
    }
    this.programmaticOutboundFilters.set(key, fn);
    return () => {
      if (this.programmaticOutboundFilters.get(key) === fn) {
        this.programmaticOutboundFilters.delete(key);
      }
    };
  }

  unregisterOutboundFilter(name: string): boolean {
    return this.programmaticOutboundFilters.delete(name.trim());
  }

  listOutboundFilters(): string[] {
    return [
      ...this.programmaticOutboundFilters.keys(),
      ...this.persistedOutboundRules.map((c) => `${PERSISTED_FILTER_PREFIX}${c.rule.name}`),
    ];
  }

  /** Hydrates ALL enabled persisted `inbound` and `outbound` rules from SQLite into live runtime maps. */
  hydratePersistedFilters(): void {
    const rules = this.deps.worldState.listHookFilters();
    const reportActivity = (entry: Parameters<typeof this.recordActivity>[0]) => {
      this.recordActivity(entry);
    };
    const nextInbound: CompiledPersistedInboundRule[] = [];
    const nextOutbound: CompiledPersistedOutboundRule[] = [];
    for (const rule of rules) {
      if (!rule.enabled) continue;
      if (rule.direction === "outbound") {
        nextOutbound.push(compilePersistedOutboundRule(rule, reportActivity));
      } else {
        nextInbound.push(compilePersistedInboundRule(rule, reportActivity));
      }
    }
    this.persistedInboundRules = nextInbound;
    this.persistedOutboundRules = nextOutbound;
  }

  /** Backwards-compatible alias for `hydratePersistedFilters()`. */
  hydratePersistedInboundFilters(): void {
    this.hydratePersistedFilters();
  }

  listPersistedFilters(filter?: {
    direction?: WorldHookFilterDirection;
    scopeKey?: string;
    bindingName?: string;
  }): WorldHookFilterRule[] {
    return this.deps.worldState.listHookFilters(filter);
  }

  /** Backwards-compatible alias listing persisted filter rules. */
  listPersistedInboundFilters(): WorldInboundFilterRule[] {
    return this.deps.worldState.listInboundFilters();
  }

  /** Persists an `inbound` or `outbound` filter rule to SQLite and immediately re-hydrates both maps. */
  upsertPersistedFilter(input: UpsertWorldInboundFilterInput): WorldHookFilterRule {
    let validated: ReturnType<typeof validatePersistedFilterInput>;
    try {
      validated = validatePersistedFilterInput(input);
    } catch (err) {
      const e = err as Error & { statusCode?: number; code?: string };
      throw new WorldControllerError(
        e.statusCode ?? 400,
        e.code ?? "invalid_filter_config",
        e.message,
      );
    }
    const rule = this.deps.worldState.upsertInboundFilter(validated);
    this.hydratePersistedFilters();
    const dirLabel = rule.direction === "outbound" ? "出站" : "入站";
    this.recordActivity({
      kind: "action",
      status: "ok",
      ...(rule.scopeKey !== "*" ? { scopeKey: rule.scopeKey } : {}),
      summary: `已更新持久化${dirLabel}过滤器「${rule.name}」（${rule.kind}，范围 ${rule.scopeKey}${rule.bindingName ? `，绑定 ${rule.bindingName}` : ""}，${rule.enabled ? "已启用" : "已停用"}）`,
    });
    return rule;
  }

  /** Backwards-compatible alias for `upsertPersistedFilter`. */
  upsertPersistedInboundFilter(input: UpsertWorldInboundFilterInput): WorldInboundFilterRule {
    return this.upsertPersistedFilter(input);
  }

  /** Deletes a persisted inbound/outbound filter rule from SQLite and immediately unmounts it. */
  deletePersistedFilter(name: string): boolean {
    const trimmed = name.trim();
    if (!trimmed) return false;
    const deleted = this.deps.worldState.deleteInboundFilter(trimmed);
    this.hydratePersistedFilters();
    if (deleted) {
      this.recordActivity({
        kind: "action",
        status: "ok",
        summary: `已移除持久化过滤器「${trimmed}」`,
      });
    }
    return deleted;
  }

  /** Backwards-compatible alias for `deletePersistedFilter`. */
  deletePersistedInboundFilter(name: string): boolean {
    return this.deletePersistedFilter(name);
  }

  /**
   * Evaluates the symmetric passive Outbound Filter chain (`inbound_reply` & `desktop_sync`):
   * programmatic filters -> wildcard/scope outbound rules -> binding-attached outbound rules.
   * Strictly fail-closed on errors/timeouts.
   */
  async evaluateOutboundFilters(
    ctx: WorldOutboundFilterContext,
    primaryOverride?: Pick<WorldBindingRecord, "name" | "outboundFilter"> | null,
  ): Promise<WorldOutboundFilterDecision> {
    if (
      this.programmaticOutboundFilters.size === 0 &&
      this.persistedOutboundRules.length === 0
    ) {
      return { action: "send" };
    }
    const primary =
      primaryOverride !== undefined
        ? primaryOverride
        : ctx.bindingName
          ? this.deps.worldState.findBinding(ctx.bindingName)
          : null;
    return await evaluateOutboundFilterChain({
      ctx,
      primary,
      programmaticFilters: this.programmaticOutboundFilters,
      persistedRules: this.persistedOutboundRules,
      reportActivity: (entry) => {
        this.recordActivity(entry);
      },
    });
  }

  // ---- 3-Tier Trusted Identity, Security Settings, Approvals & Questions (delegates to `world/interactions.ts`) ----

  getActiveTriggerOrigin(sessionId?: string): WorldSessionTriggerOrigin {
    if (sessionId) {
      const active = this.activeTriggerBySession.get(sessionId);
      if (active) return { ...active };
    }
    return { tier: "local_desktop", startedAtMs: this.now() };
  }

  listBotControllers(platform: WorldPlatform, botId: string): WorldTrustedControllerRecord[] {
    return listBotControllersFromState(this.deps.worldState, platform, botId);
  }

  isTrustedController(platform: WorldPlatform, botId: string, senderId?: string): boolean {
    return isTrustedControllerInState(this.deps.worldState, platform, botId, senderId);
  }

  getMemberToolPolicy(platform?: WorldPlatform, botId?: string): WorldMemberToolPolicy {
    return getMemberToolPolicyFromState(this.deps.worldState, platform, botId);
  }

  setAccountMemberToolPolicy(
    accountName: string,
    policy: WorldMemberToolPolicy,
  ): { account: WorldAccountRecord; memberToolPolicy: WorldMemberToolPolicy } {
    return setAccountMemberToolPolicyWithHost(this.getInteractionsHost(), accountName, policy);
  }

  getAccountTurnProgressMode(platform?: WorldPlatform, botId?: string): WorldTurnProgressMode {
    return getAccountTurnProgressModeFromState(this.deps.worldState, platform, botId);
  }

  setAccountTurnProgressMode(
    accountName: string,
    mode: WorldTurnProgressMode,
  ): { account: WorldAccountRecord; turnProgressMode: WorldTurnProgressMode } {
    return setAccountTurnProgressModeWithHost(this.getInteractionsHost(), accountName, mode);
  }

  setAccountSecuritySettings(
    accountName: string,
    patch: {
      memberToolPolicy?: WorldMemberToolPolicy;
      turnProgressMode?: WorldTurnProgressMode;
    },
  ): {
    account: WorldAccountRecord;
    memberToolPolicy: WorldMemberToolPolicy;
    turnProgressMode: WorldTurnProgressMode;
  } {
    return setAccountSecuritySettingsWithHost(this.getInteractionsHost(), accountName, patch);
  }

  setAccountSessionGranularity(
    accountName: string,
    granularity: WorldSessionGranularity,
  ): {
    account: WorldAccountRecord;
    sessionGranularity: WorldSessionGranularity;
    accountSessionId?: string;
  } {
    return setAccountSessionGranularityWithHost(
      this.getInteractionsHost(),
      accountName,
      granularity,
    );
  }

  recordToolGuardBlock(input: {
    platform?: WorldPlatform;
    scopeKey?: string;
    chatLabel?: string;
    sessionId?: string;
    toolName: string;
    policy: WorldMemberToolPolicy;
    senderLabel?: string;
    senderId?: string;
  }): void {
    const who = input.senderLabel || input.senderId || "未授权群成员";
    this.recordActivity({
      kind: "approval",
      status: "warning",
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.scopeKey ? { scopeKey: input.scopeKey } : {}),
      ...(input.chatLabel ? { chatLabel: input.chatLabel } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      summary: `安全沙箱拦截普通群友调用本机工具「${input.toolName}」（${who}）`,
      detail: `当前群友安全档位为 ${input.policy}，已阻止执行以防提示词注入。`,
    });
  }

  listBotRecentSpeakers(platform: WorldPlatform, botId: string): WorldRecentSpeakerRecord[] {
    return listBotRecentSpeakersWithHost(this.getInteractionsHost(), platform, botId);
  }

  grantAccountController(
    accountName: string,
    input: {
      senderId: string;
      label?: string;
      sourceScopeKey?: string;
      sourceChatLabel?: string;
    },
  ): { account: WorldAccountRecord; controllers: WorldTrustedControllerRecord[] } {
    return grantAccountControllerWithHost(this.getInteractionsHost(), accountName, input);
  }

  revokeAccountController(
    accountName: string,
    senderId: string,
  ): {
    account: WorldAccountRecord;
    controllers: WorldTrustedControllerRecord[];
    removed: boolean;
  } {
    return revokeAccountControllerWithHost(this.getInteractionsHost(), accountName, senderId);
  }

  requestCrossGroupShare(
    sourceScopeKey: string,
    opts: WorldRequestCrossGroupShareOptions = {},
  ): WorldRequestCrossGroupShareResult {
    return requestCrossGroupShareWithHost(this.getInteractionsHost(), sourceScopeKey, opts);
  }

  requestGroupReopenApproval(
    scopeKey: string,
    opts: WorldRequestGroupReopenOptions = {},
  ): WorldApprovalRequestResult {
    return requestGroupReopenApprovalWithHost(this.getInteractionsHost(), scopeKey, opts);
  }

  requestFileSendApproval(
    scopeKey: string,
    opts: WorldRequestFileSendOptions = {},
  ): WorldApprovalRequestResult {
    return requestFileSendApprovalWithHost(this.getInteractionsHost(), scopeKey, opts);
  }

  requestGitHubPrMerge(
    scopeKey: string,
    opts: WorldRequestGitHubPrMergeOptions = {},
  ): WorldApprovalRequestResult {
    return requestGitHubPrMergeWithHost(this.getInteractionsHost(), scopeKey, opts);
  }

  dispatchNativeApprovalCard(
    approval: WorldApprovalRecord,
    opts?: { targetScopeKey?: string },
  ): Promise<WorldNativeApprovalCardResult> {
    return dispatchNativeApprovalCardWithHost(this.getInteractionsHost(), approval, opts);
  }

  resolveApprovalWithGuard(
    id: string,
    input: {
      decision: "approved" | "rejected";
      resolvedBy: string;
      note?: string;
      viewVersion?: number;
      interactionId?: string;
    },
  ): Promise<WorldResolveGuardedOutcome> {
    return resolveApprovalWithGuardUsingHost(this.getInteractionsHost(), id, input);
  }

  executeApproval(approval: WorldApprovalRecord): Promise<WorldApprovalEffect> {
    return executeApprovalWithHost(this.getInteractionsHost(), approval);
  }

  listQuestions(filter?: {
    scopeKey?: string;
    status?: WorldQuestionStatus;
  }): WorldQuestionRecord[] {
    return listQuestionsFromState(this.deps.worldState, filter);
  }

  askUser(args: WorldAskUserArgs): Promise<WorldAskUserResult> {
    return askUserWithHost(this.getInteractionsHost(), args);
  }

  answerQuestion(
    questionId: string,
    args: WorldAnswerQuestionArgs,
  ): Promise<WorldAnswerQuestionResult> {
    return answerQuestionWithHost(this.getInteractionsHost(), questionId, args);
  }

  // ---- Isolated Git Worktree Workers (delegates to `world/worktree-workers.ts`) ----

  listWorkerRuns(filter?: { scopeKey?: string; status?: string }): WorldWorkerRunView[] {
    return listWorkerRunsFromHost(this.deps.worldState, filter);
  }

  getWorkerRun(sessionId: string): WorldWorkerRunView | null {
    return getWorkerRunFromHost(this.deps.worldState, sessionId);
  }

  handoverScope(args: WorldHandoverScopeArgs): Promise<WorldHandoverScopeResult> {
    return handoverScopeWithHost(this.getWorkersHost(), args);
  }

  // ---- Auth Vault, One-Time Tokens, First-Owner Claim & Diagnostics (delegates to `world/auth-vault.ts`) ----

  createOneTimeAuthSubmit(
    platform: WorldPlatform,
    opts?: { serverUrl?: string },
  ): WorldOneTimeAuthSubmit {
    return this.oneTimeAuthManager.create(platform, {
      ...(opts?.serverUrl ? { serverUrl: opts.serverUrl } : {}),
      ...(this.observedServerOrigin ? { observedServerOrigin: this.observedServerOrigin } : {}),
    });
  }

  peekOneTimeAuthToken(
    code: string,
  ): { platform: WorldPlatform; createdAtMs: number; expiresAtMs: number } | null {
    return this.oneTimeAuthManager.peek(code);
  }

  consumeOneTimeAuthToken(
    code: string,
  ): { platform: WorldPlatform; createdAtMs: number; expiresAtMs: number } | null {
    return this.oneTimeAuthManager.consume(code);
  }

  getAuthStatus(): WorldAuthStatusResponse {
    return getAuthStatusFromHost(this.getAuthVaultHost());
  }

  startAuthFlow(
    platform: WorldPlatform,
    opts?: { serverUrl?: string },
  ): WorldStartAuthFlowResult {
    return startAuthFlowFromHost(this.getAuthVaultHost(), platform, opts);
  }

  listPendingOwnerClaims(): WorldPendingOwnerClaim[] {
    return listPendingOwnerClaimsFromHost(this.getAuthVaultHost());
  }

  claimFirstOwner(input: WorldClaimFirstOwnerInput): Promise<WorldClaimFirstOwnerResult> {
    return claimFirstOwnerWithHost(this.getAuthVaultHost(), input);
  }

  saveBotCredentials(
    platform: WorldPlatform,
    botId: string,
    credentials: WorldTransportCredentials,
  ): void {
    this.transportSupervisor.setCredentials(platform, botId, credentials);
    if (this.transportSupervisor.hasCredentials(platform, botId)) {
      this.markBotCredentialsSaved(platform, botId, true);
    }
  }

  markBotCredentialsSaved(platform: WorldPlatform, botId: string, hasCredentials: boolean): void {
    const key = `${platform}:${botId}`;
    if (hasCredentials) {
      this.botCredentialPresence.set(key, true);
    } else {
      this.botCredentialPresence.delete(key);
    }
  }

  hasBotCredentials(platform: WorldPlatform, botId: string): boolean {
    return (
      this.botCredentialPresence.get(`${platform}:${botId}`) === true ||
      this.transportSupervisor.hasCredentials(platform, botId)
    );
  }

  getTransportStatus(platform: WorldPlatform, botId: string): WorldTransportStatusInfo {
    return this.transportSupervisor.getStatus(platform, botId);
  }

  listTransportStatuses(): WorldTransportStatusInfo[] {
    return this.transportSupervisor.listStatuses();
  }

  shouldRetainScopeMedia(scopeKey: string): boolean {
    if (this.deps.messagingHistory.getPolicy(scopeKey).retain) return true;
    return this.deps.worldState
      .listBindings()
      .some((b) => b.enabled && b.scopeKey === scopeKey && b.retainHistory);
  }

  getDiagnosticsByBot(): Record<string, WorldDiagnosticResult> {
    const out: Record<string, WorldDiagnosticResult> = {};
    for (const [k, v] of this.botDiagnostics.entries()) {
      out[k] = { ...v, steps: v.steps.map((s) => ({ ...s })) };
    }
    return out;
  }

  testAccountConnection(req: WorldAccountTestRequest): WorldDiagnosticResult {
    return testAccountConnectionWithHost(this.getAuthVaultHost(), req);
  }

  testAccountConnectionLive(req: WorldAccountTestRequest): Promise<WorldDiagnosticResult> {
    return testAccountConnectionLiveWithHost(this.getAuthVaultHost(), req);
  }

  // ---- Active Pull, Active Push, Scope Actions, Binding Mgmt & IM Controls (delegates to `world/im-commands.ts`) ----

  getScopeHistory(
    scopeKey: string,
    opts: { limit?: number; sinceMs?: number; sinceSeq?: number; beforeSeq?: number } = {},
  ): Promise<WorldScopeMessagesResponse> {
    return getScopeHistoryWithHost(this.getImCommandsHost(), scopeKey, opts);
  }

  sendProactiveMessage(args: WorldProactiveSendArgs): Promise<WorldProactiveSendResult> {
    return sendProactiveMessageWithHost(this.getImCommandsHost(), args);
  }

  splitScopeToIndependentSession(scopeKey: string): Promise<WorldSplitIndependentResult> {
    return splitScopeToIndependentSessionWithHost(this.getImCommandsHost(), scopeKey);
  }

  manageScopeBinding(args: WorldManageBindingArgs): WorldManageBindingResult {
    return manageScopeBindingWithHost(this.getImCommandsHost(), args);
  }

  callScopeAction(args: WorldScopeActionArgs): Promise<WorldScopeActionResult> {
    return callScopeActionWithHost(this.getImCommandsHost(), args);
  }

  abortScopeTurn(
    scopeKey: string,
    opts?: { sessionId?: string; actor?: string; reason?: string },
  ): Promise<WorldStopTurnResult> {
    return abortScopeTurnWithHost(this.getImCommandsHost(), scopeKey, opts);
  }

  relaySession(args: {
    fromScopeKey: string;
    toScopeKey: string;
    force?: boolean;
    actor?: string;
  }): Promise<WorldRelaySessionResult> {
    return relaySessionWithHost(this.getImCommandsHost(), args);
  }

  listActiveSessionsSummary(filter?: {
    accountName?: string;
    platform?: WorldPlatform;
    botId?: string;
  }): WorldActiveSessionsSummary {
    return listActiveSessionsSummaryWithHost(this.getImCommandsHost(), filter);
  }

  // ---- Transport Inbound & Status Callbacks ----

  private async handleTransportInbound(payload: WorldTransportInboundPayload): Promise<void> {
    if (payload.contextToken && payload.scopeKey) {
      this.wechatContextTokens.set(payload.scopeKey, payload.contextToken);
    }
    if (payload.platformPermissions && payload.scopeKey) {
      const prev = this.scopePlatformPermissions.get(payload.scopeKey) ?? {};
      this.scopePlatformPermissions.set(payload.scopeKey, {
        ...prev,
        ...payload.platformPermissions,
      });
    }
    let resolvedScopeKey = payload.scopeKey;
    try {
      const result = await this.ingestFrame({
        platform: payload.platform,
        botId: payload.botId,
        ...(payload.scopeKey ? { scopeKey: payload.scopeKey } : {}),
        ...(payload.chatLabel ? { chatLabel: payload.chatLabel } : {}),
        ...(payload.quotedMessage ? { quotedMessage: payload.quotedMessage } : {}),
        frame: payload.frame,
        ...(payload.interactionId ? { interactionId: payload.interactionId } : {}),
        ...(payload.attachments && payload.attachments.length > 0
          ? { stagedAttachments: payload.attachments }
          : {}),
        ...(payload.contextToken ? { contextToken: payload.contextToken } : {}),
      });
      resolvedScopeKey = result.scopeKey || resolvedScopeKey;
      if (payload.contextToken && resolvedScopeKey) {
        this.wechatContextTokens.set(resolvedScopeKey, payload.contextToken);
      }
      if (payload.platformPermissions && resolvedScopeKey) {
        const prev = this.scopePlatformPermissions.get(resolvedScopeKey) ?? {};
        this.scopePlatformPermissions.set(resolvedScopeKey, {
          ...prev,
          ...payload.platformPermissions,
        });
      }
    } finally {
      const scopeToCheck = resolvedScopeKey ?? payload.scopeKey;
      if (scopeToCheck && !this.shouldRetainScopeMedia(scopeToCheck)) {
        await this.transportSupervisor.cleanupEphemeralMedia(scopeToCheck);
        if (payload.scopeKey && payload.scopeKey !== scopeToCheck) {
          await this.transportSupervisor.cleanupEphemeralMedia(payload.scopeKey);
        }
      }
    }
  }

  private recordQQBotStatePermissions(scopeKey: string, d: Record<string, unknown>): void {
    recordQQBotStatePermissionsInMap(this.scopePlatformPermissions, scopeKey, d);
  }

  private handleTransportStatusChange(status: WorldTransportStatusInfo): void {
    handleTransportStatusChangeWithHost(this.getRuntimeBridgeHost(), status);
  }

  // ---- Quadrant 3: Passive Inbound Pipeline (`ingestFrame`) ----

  async ingestFrame(req: WorldIngestRequest): Promise<WorldIngestResult> {
    const nowMs = this.now();

    // Fast-path 0a: Approval button callbacks (bypasses FIFO queue & inbound text filters)
    const interaction = extractApprovalInteraction(req);
    if (interaction) {
      return await handleApprovalInteractionFrame(
        this.getInteractionsHost(),
        req,
        interaction,
        nowMs,
      );
    }

    // Fast-path 0a2: `wstop:` stop-turn button callbacks
    const stopCb = extractStopCallback(req);
    if (stopCb) {
      return await handleStopCallbackFrame(this.getImCommandsHost(), req, stopCb, nowMs);
    }

    // Fast-path 0a3: `wask:` interactive question button callbacks
    const questionCb = extractQuestionCallback(req);
    if (questionCb) {
      return await handleQuestionCallbackFrame(
        this.getInteractionsHost(),
        req,
        questionCb,
        nowMs,
      );
    }

    // Fast-path 0b: Discord Slash Commands (`/status`, `/new`, `/share`, `/stop`, `/sessions`, `/relay`)
    const slashCmd = extractDiscordSlashCommand(req);
    if (
      slashCmd &&
      (slashCmd.commandName === "status" ||
        slashCmd.commandName === "new" ||
        slashCmd.commandName === "share" ||
        slashCmd.commandName === "stop" ||
        slashCmd.commandName === "sessions" ||
        slashCmd.commandName === "relay")
    ) {
      return await handleDiscordSlashCommandWithHost(this.getImCommandsHost(), slashCmd, req, nowMs);
    }

    // Normalize authentic platform frame with known bot self identity
    const preEntry = req.botId ? this.mounted.get(`${req.platform}:${req.botId}`) : undefined;
    const preAccount = req.botId
      ? this.deps.worldState
          .listAccounts()
          .find((a) => a.platform === req.platform && a.botId === req.botId)
      : undefined;
    const liveStatus = req.botId
      ? this.transportSupervisor.getStatus(req.platform, req.botId)
      : undefined;
    const liveIdLabel = liveStatus?.identityLabel ?? "";
    const liveFeishuOpenId = /\((ou_[A-Za-z0-9_-]+)\)/.exec(liveIdLabel)?.[1];
    const liveDiscordSelfId = /\((\d{6,22})\)/.exec(liveIdLabel)?.[1];
    const liveTelegramUsername = /@([A-Za-z0-9_]+)/.exec(liveIdLabel)?.[1];

    const resolvedSelfOpenId =
      req.platform === "feishu"
        ? (liveFeishuOpenId ?? asNonEmptyString(preAccount?.config?.selfOpenId))
        : preEntry?.config.selfOpenId;
    const resolvedSelfId =
      req.platform === "discord"
        ? (liveDiscordSelfId ?? asNonEmptyString(preAccount?.config?.applicationId) ?? preEntry?.config.applicationId)
        : (preEntry?.config.tgBotId ?? preEntry?.config.applicationId);
    const resolvedSelfUsername =
      req.platform === "telegram"
        ? (liveTelegramUsername ?? asNonEmptyString(preAccount?.config?.selfUsername) ?? preEntry?.config.selfUsername)
        : preEntry?.config.selfUsername;

    const rawNormalized = normalizePlatformFrame(req, nowMs, {
      ...(resolvedSelfOpenId ? { selfOpenId: resolvedSelfOpenId } : {}),
      ...(resolvedSelfId ? { selfId: resolvedSelfId } : {}),
      ...(resolvedSelfUsername ? { selfUsername: resolvedSelfUsername } : {}),
    });
    if (!rawNormalized) {
      return {
        outcome: "ignored",
        reason: "non_user_or_empty_frame",
        scopeKey: req.scopeKey ?? `${req.platform}/${req.botId ?? "default"}`,
        eventId: `ignored_${nowMs}`,
      };
    }
    const normalized = mergeStagedAttachments(rawNormalized, req.stagedAttachments);

    const { scopeKey, matchedBindings: initialBindings } = resolveScopeAndBindings(
      this.deps.worldState,
      req.scopeKey,
      normalized,
    );
    if (req.platform === "qq" && asNonEmptyString(req.frame.t) === "GROUP_MESSAGE_CREATE") {
      const prev = this.scopePlatformPermissions.get(scopeKey) ?? {};
      this.scopePlatformPermissions.set(scopeKey, { ...prev, observeAll: true });
    }

    // 1. Deduplication by (scopeKey, eventId)
    if (this.isDuplicateEvent(scopeKey, normalized.eventId)) {
      return { outcome: "duplicate", scopeKey, eventId: normalized.eventId };
    }
    this.rememberEvent(scopeKey, normalized.eventId);

    this.inboundCount += 1;
    this.lastEventAt = new Date(nowMs).toISOString();

    // Record real human speaker cleanly for one-click owner claim / controller granting
    const trimmedSender = normalized.senderId.trim();
    if (trimmedSender && !trimmedSender.startsWith("bot:") && trimmedSender !== "system") {
      try {
        this.deps.worldState.upsertRecentSpeaker({
          platform: normalized.platform,
          botId: initialBindings[0]?.botId ?? normalized.botId,
          senderId: trimmedSender,
          ...(normalized.senderLabel?.trim() ? { senderLabel: normalized.senderLabel.trim() } : {}),
          scopeKey,
          chatLabel: initialBindings[0]?.chatLabel ?? normalized.chatLabel,
          seenAt: this.lastEventAt,
        });
      } catch {
        // Non-blocking
      }
    }

    // 2. Match bindings OR `discover_only` / `autoSession`
    let bindings = initialBindings;
    let autoCreatedSession = false;

    if (bindings.length === 0) {
      const created = await this.tryAutoSession(scopeKey, normalized);
      if (created) {
        this.deps.worldState.deleteDiscoveredScope(scopeKey);
        bindings = [created];
        autoCreatedSession = true;
      } else {
        // Allow single active pending interactive question answer on unbound scopes
        const unboundPendingQs = this.deps.worldState
          .listQuestions({ scopeKey, status: "pending" })
          .filter((q) => {
            const exp = Date.parse(q.expiresAt);
            return !Number.isFinite(exp) || nowMs <= exp;
          });
        if (
          unboundPendingQs.length === 1 &&
          matchQuestionOption(unboundPendingQs[0]!.options, { text: normalized.text.trim() })
        ) {
          const targetQ = unboundPendingQs[0]!;
          const answerRes = await this.answerQuestion(targetQ.id, {
            text: normalized.text.trim(),
            answeredBy: normalized.senderLabel || normalized.senderId,
            senderId: normalized.senderId,
            interactionId: req.interactionId ?? `txt_${normalized.eventId}`,
          });
          if (answerRes.status === "unauthorized") {
            return {
              outcome: "denied",
              reason: "question_unauthorized",
              scopeKey,
              eventId: normalized.eventId,
            };
          }
          if (answerRes.ok) {
            return {
              outcome: "observed",
              reason: "question_answered",
              scopeKey,
              eventId: normalized.eventId,
              ...(answerRes.question?.sessionId ? { sessionId: answerRes.question.sessionId } : {}),
            };
          }
        }
        const discovered = this.tryRecordDiscoveredScope(scopeKey, normalized, nowMs);
        if (discovered) {
          this.recordActivity({
            kind: "discovered",
            status: "info",
            platform: normalized.platform,
            scopeKey,
            chatLabel: discovered.chatLabel,
            summary: `发现新聊天待绑定：${PLATFORM_LABELS[normalized.platform]}「${discovered.chatLabel}」`,
            ...(discovered.firstMessagePreview ? { detail: discovered.firstMessagePreview } : {}),
          });
          if (normalized.chatKind === "group" && discovered.messageCount === 1) {
            await this.notifyTrustedOwnerOfNewGroup(discovered, normalized);
          }
          return {
            outcome: "discovered_unbound",
            reason: "unbound_whitelist_default",
            scopeKey,
            eventId: normalized.eventId,
            discoveredScope: discovered,
            whitelistHint: discovered.whitelistHint,
          };
        }
        this.recordActivity({
          kind: "skipped",
          status: "info",
          platform: normalized.platform,
          scopeKey,
          chatLabel: normalized.chatLabel,
          summary: `收到未绑定来源消息（${PLATFORM_LABELS[normalized.platform]}），已安全忽略`,
        });
        return { outcome: "ignored", reason: "unbound", scopeKey, eventId: normalized.eventId };
      }
    }

    // 3. Route through mounted real `world-im` receiver
    const { viaWorldRuntime, lease } = routeFrameThroughWorldReceiver({
      mounted: this.mounted,
      scopeKey,
      frame: normalized,
      now: this.now,
      log: this.log,
    });

    // 4. Opt-in local message history
    const primary = bindings[0]!;
    this.recordInboundHistory(scopeKey, normalized, primary);

    // 5. Base `on` preset (`off` / `mention` / `all`) + control-command/question fast-path bypass
    const trimmedText = normalized.text.trim();
    const wakingBindings = this.deduplicateBindingsByScopeSession(
      bindings.filter((b) => {
        if (!b.enabled) return false;
        if (b.on === "off") return false;
        if (b.chatKind === "group" && b.on === "mention" && !normalized.mentioned) return false;
        return true;
      }),
    );

    const enabledNonOffBindings = this.deduplicateBindingsByScopeSession(
      bindings.filter((b) => b.enabled && b.on !== "off"),
    );
    const pendingQuestionsForScope = this.deps.worldState
      .listQuestions({ scopeKey, status: "pending" })
      .filter((q) => {
        const exp = Date.parse(q.expiresAt);
        return !Number.isFinite(exp) || nowMs <= exp;
      });
    const singlePendingQuestion =
      pendingQuestionsForScope.length === 1 ? pendingQuestionsForScope[0]! : null;
    const matchesPendingQuestionOption = Boolean(
      singlePendingQuestion && matchQuestionOption(singlePendingQuestion.options, { text: trimmedText }),
    );
    const isDirectControlOrQuestionReply =
      enabledNonOffBindings.length > 0 &&
      (isUnifiedControlCommand(trimmedText) || matchesPendingQuestionOption);

    if (wakingBindings.length === 0 && !isDirectControlOrQuestionReply) {
      const anyObserve = bindings.some((b) => b.on === "off" || b.observe);
      this.recordActivity({
        kind: "skipped",
        status: "info",
        platform: normalized.platform,
        scopeKey,
        chatLabel: primary.chatLabel,
        sessionId: primary.sessionId,
        summary: anyObserve
          ? `「${primary.chatLabel}」收到消息（仅观察模式，未唤醒 AI）`
          : `「${primary.chatLabel}」收到未 @ 消息，按规则已跳过`,
        ...(safeActivityPreview(normalized.text)
          ? { detail: safeActivityPreview(normalized.text) }
          : {}),
      });
      return {
        outcome: anyObserve ? "observed" : "ignored",
        reason: anyObserve ? "observe_only" : "not_mentioned",
        scopeKey,
        eventId: normalized.eventId,
        viaWorldRuntime,
      };
    }

    const activePrimary = wakingBindings[0] ?? enabledNonOffBindings[0]!;
    const imHost = this.getImCommandsHost();

    // Fast-path 5b: Text approval commands (`/confirm`, `/approve`, `/reject`) — BEFORE inbound filters & FIFO queue
    const textApprovalRes = await handleTextApprovalCommand({
      host: imHost,
      trimmedText,
      scopeKey,
      activePrimary,
      normalized,
      lease,
      viaWorldRuntime,
      req,
    });
    if (textApprovalRes) return textApprovalRes;

    // Fast-path 5c: Unified control commands (`/stop`, `/sessions`, `/status`, `/relay`) — BEFORE inbound filters & FIFO queue
    const unifiedCmdRes = await handleUnifiedControlCommand({
      host: imHost,
      trimmedText,
      scopeKey,
      activePrimary,
      normalized,
      lease,
      viaWorldRuntime,
    });
    if (unifiedCmdRes) return unifiedCmdRes;

    // Fast-path 5d: Single pending interactive question text answer
    if (singlePendingQuestion && matchesPendingQuestionOption) {
      const answerRes = await this.answerQuestion(singlePendingQuestion.id, {
        text: trimmedText,
        answeredBy: normalized.senderLabel || normalized.senderId,
        senderId: normalized.senderId,
        interactionId: req.interactionId ?? `txt_${normalized.eventId}`,
      });
      if (answerRes.status === "unauthorized") {
        const receipt = await this.deliverOutbound({
          binding: activePrimary,
          chatId: normalized.chatId,
          threadId: normalized.threadId,
          replyToMessageId: normalized.eventId,
          text: answerRes.reason ?? answerRes.summary,
          markdown: activePrimary.markdown,
          lease,
        });
        return {
          outcome: "denied",
          reason: "question_unauthorized",
          scopeKey,
          eventId: normalized.eventId,
          viaWorldRuntime,
          receipts: [receipt],
        };
      }
      if (answerRes.ok) {
        const receipt = await this.deliverOutbound({
          binding: activePrimary,
          chatId: normalized.chatId,
          threadId: normalized.threadId,
          replyToMessageId: normalized.eventId,
          text: `✅ 已收到选择：${answerRes.question?.answerText ?? trimmedText}`,
          markdown: activePrimary.markdown,
          lease,
        });
        return {
          outcome: "observed",
          reason: "question_answered",
          scopeKey,
          eventId: normalized.eventId,
          ...(answerRes.question?.sessionId ? { sessionId: answerRes.question.sessionId } : {}),
          viaWorldRuntime,
          receipts: [receipt],
        };
      }
    }

    // Fast-path 6: Direct authorized `/new`
    const isNewCmd = /^\/new(?:\s|$)/i.test(trimmedText);
    const isAuthorizedReopen = this.isAuthorizedForDirectReopen(
      activePrimary,
      normalized,
      req.authorizedReopen === true,
    );
    if (isNewCmd && isAuthorizedReopen) {
      const oldSessionId = activePrimary.sessionId;
      const created = await this.createRotatedSession(
        activePrimary,
        `${PLATFORM_LABELS[activePrimary.platform]} · ${activePrimary.chatLabel}${activePrimary.topicLabel ? ` / ${activePrimary.topicLabel}` : ""}`,
      );
      for (const b of wakingBindings) {
        this.deps.worldState.patchBinding(b.name, { sessionId: created.sessionId });
      }
      this.sync();
      const receipt = await this.deliverOutbound({
        binding: { ...activePrimary, sessionId: created.sessionId },
        chatId: normalized.chatId,
        threadId: normalized.threadId,
        replyToMessageId: normalized.eventId,
        text: "已开启全新会话，后续消息将进入新会话继续对话。",
        markdown: activePrimary.markdown,
        lease,
      });
      return {
        outcome: "rotated",
        scopeKey,
        eventId: normalized.eventId,
        oldSessionId,
        newSessionId: created.sessionId,
        sessionId: created.sessionId,
        autoCreatedSession,
        viaWorldRuntime,
        bindingNames: wakingBindings.map((b) => b.name),
        receipts: [receipt],
      };
    }

    // Fast-path 7: Natural approval triggers
    const approvalKind = detectApprovalIntent(
      trimmedText,
      activePrimary.chatKind,
      isNewCmd,
      isAuthorizedReopen,
    );
    if (approvalKind !== null) {
      const existingPending = this.deps.worldState
        .listApprovals("pending")
        .find((a) => a.kind === approvalKind && a.sourceScopeKey === scopeKey);
      const approval =
        existingPending ??
        createNaturalApprovalWithHost(
          this.getInteractionsHost(),
          approvalKind,
          activePrimary,
          normalized,
        );
      const replyText =
        approvalKind === "group_reopen" && !isAuthorizedReopen
          ? existingPending
            ? "权限不足：普通群成员无法直接重开群会话。当前已有待确认的单群重开申请，请等待获授权的主人在电脑端「本机审批」或私聊确认。"
            : "权限不足：你当前不是获授权的可信主人，无法直接重开群会话。该请求已提交至电脑端「本机审批」，需由获授权的主人确认后才会生效。"
          : `该操作（${approval.kindLabel}）需要获授权的主人确认，已提交至 Penguin「本机审批」等待处理（也可由可信主人私聊机器人回复 /confirm 确认）。`;
      const receipt = await this.deliverOutbound({
        binding: activePrimary,
        chatId: normalized.chatId,
        threadId: normalized.threadId,
        replyToMessageId: normalized.eventId,
        text: replyText,
        markdown: activePrimary.markdown,
        lease,
      });
      return {
        outcome: "approval_requested",
        scopeKey,
        eventId: normalized.eventId,
        sessionId: activePrimary.sessionId,
        autoCreatedSession,
        viaWorldRuntime,
        bindingNames: wakingBindings.map((b) => b.name),
        approval,
        receipts: [receipt],
      };
    }

    // 7.5 Passive Inbound Filter Chain (programmatic -> wildcard/scope -> binding-attached)
    let effectiveNormalized = normalized;
    if (this.hasActiveInboundFilters()) {
      const existingBuf = this.deferredScopes.get(scopeKey);
      const filterDecision = await this.evaluateInboundFilters({
        scopeKey,
        primary: activePrimary,
        normalized,
        ...(existingBuf ? { deferredMessages: [...existingBuf.messages] } : {}),
      });

      if (filterDecision.action === "drop") {
        this.recordActivity({
          kind: "skipped",
          status: "info",
          platform: normalized.platform,
          scopeKey,
          chatLabel: activePrimary.chatLabel,
          sessionId: activePrimary.sessionId,
          summary: `「${activePrimary.chatLabel}」消息已被前置过滤器丢弃，未唤醒 AI`,
          ...(filterDecision.reason ? { detail: filterDecision.reason } : {}),
        });
        return {
          outcome: "ignored",
          reason: filterDecision.reason ?? "dropped_by_inbound_filter",
          scopeKey,
          eventId: normalized.eventId,
          viaWorldRuntime,
        };
      }

      if (filterDecision.action === "defer") {
        this.scheduleDeferredScope(scopeKey, filterDecision.delayMs, {
          req,
          normalized,
          wakingBindings,
          lease,
          viaWorldRuntime,
          autoCreatedSession,
        });
        return {
          outcome: "ignored",
          reason: filterDecision.reason ?? "deferred_by_inbound_filter",
          scopeKey,
          eventId: normalized.eventId,
          viaWorldRuntime,
          pending: true,
        };
      }

      if (existingBuf) {
        if (existingBuf.timer) clearTimeout(existingBuf.timer);
        this.deferredScopes.delete(scopeKey);
      }
      if (filterDecision.textOverride !== undefined) {
        effectiveNormalized = { ...normalized, text: filterDecision.textOverride };
      }
    }

    // 8. Dispatch into Per-Session FIFO serial queue
    return await this.dispatchInboundToBindings({
      scopeKey,
      normalized: effectiveNormalized,
      wakingBindings,
      lease,
      viaWorldRuntime,
      autoCreatedSession,
      req,
    });
  }

  private hasActiveInboundFilters(): boolean {
    return this.programmaticInboundFilters.size > 0 || this.persistedInboundRules.length > 0;
  }

  private async evaluateInboundFilters(args: {
    scopeKey: string;
    primary: WorldBindingRecord;
    normalized: NormalizedFrame;
    deferredMessages?: DeferredScopeMessageItem[];
  }): Promise<WorldInboundFilterDecision> {
    const { scopeKey, primary, normalized, deferredMessages } = args;
    const recentMessages: readonly WorldHistoryMessage[] = this.deps.messagingHistory.getPolicy(scopeKey)
      .retain
      ? this.deps.messagingHistory.query(scopeKey, { limit: 20 }).messages
      : [];

    const senderTrusted = this.isTrustedController(primary.platform, primary.botId, normalized.senderId);
    const senderTrustTier: WorldSenderTrustTier = senderTrusted
      ? "trusted_controller"
      : "untrusted_member";

    const ctx: WorldInboundFilterContext = {
      platform: normalized.platform,
      botId: primary.botId,
      scopeKey,
      chatKind: primary.chatKind,
      chatLabel: primary.chatLabel,
      ...(primary.topicLabel ? { topicLabel: primary.topicLabel } : {}),
      eventId: normalized.eventId,
      senderId: normalized.senderId,
      ...(normalized.senderLabel ? { senderName: normalized.senderLabel } : {}),
      text: normalized.text,
      mentioned: normalized.mentioned,
      timestampMs: normalized.timestampMs,
      ...(normalized.historyAttachments.length > 0
        ? { attachments: normalized.historyAttachments }
        : {}),
      ...(normalized.quotedMessage ? { quotedMessage: normalized.quotedMessage } : {}),
      recentMessages,
      ...(deferredMessages && deferredMessages.length > 0
        ? { deferredMessages: [...deferredMessages] }
        : {}),
    };

    return await evaluateInboundFilterChain({
      ctx,
      primary,
      senderTrustTier,
      programmaticFilters: this.programmaticInboundFilters,
      persistedRules: this.persistedInboundRules,
      reportActivity: (entry) => {
        this.recordActivity(entry);
      },
    });
  }

  private scheduleDeferredScope(
    scopeKey: string,
    delayMs: number,
    entry: DeferredScopeLatest,
  ): void {
    const existing = this.deferredScopes.get(scopeKey);
    const msgItem: DeferredScopeMessageItem = {
      eventId: entry.normalized.eventId,
      senderId: entry.normalized.senderId,
      ...(entry.normalized.senderLabel ? { senderName: entry.normalized.senderLabel } : {}),
      text: entry.normalized.text,
      timestampMs: entry.normalized.timestampMs,
    };

    const buffer: DeferredScopeBuffer<DeferredScopeLatest> = existing ?? {
      timer: null,
      messages: [],
      latest: entry,
    };
    if (buffer.timer) {
      clearTimeout(buffer.timer);
      buffer.timer = null;
    }
    if (!buffer.messages.some((m) => m.eventId === msgItem.eventId)) {
      buffer.messages.push(msgItem);
    }
    buffer.latest = entry;
    buffer.timer = setTimeout(() => {
      void this.flushDeferredScope(scopeKey);
    }, delayMs);
    this.deferredScopes.set(scopeKey, buffer);
  }

  private async flushDeferredScope(scopeKey: string): Promise<void> {
    if (!this.online) return;
    const buffer = this.deferredScopes.get(scopeKey);
    if (!buffer) return;
    buffer.timer = null;

    const latest = buffer.latest;
    const enabledCurrent = this.deps.worldState
      .listBindings()
      .filter((b) => b.enabled && b.scopeKey === scopeKey && b.on !== "off");
    const effectiveBindings = this.deduplicateBindingsByScopeSession(
      enabledCurrent.length > 0
        ? prioritizeExactPassThroughBindings(this.deps.worldState, enabledCurrent)
        : latest.wakingBindings.filter((b) => this.deps.worldState.findBinding(b.name)?.enabled),
    );
    if (effectiveBindings.length === 0) {
      this.deferredScopes.delete(scopeKey);
      return;
    }

    const activePrimary = effectiveBindings[0]!;
    let effectiveNormalized = latest.normalized;

    if (this.hasActiveInboundFilters()) {
      const decision = await this.evaluateInboundFilters({
        scopeKey,
        primary: activePrimary,
        normalized: latest.normalized,
        deferredMessages: [...buffer.messages],
      });
      if (decision.action === "drop") {
        this.deferredScopes.delete(scopeKey);
        this.recordActivity({
          kind: "skipped",
          status: "info",
          platform: latest.normalized.platform,
          scopeKey,
          chatLabel: activePrimary.chatLabel,
          sessionId: activePrimary.sessionId,
          summary: `「${activePrimary.chatLabel}」暂缓消息已被前置过滤器丢弃，未唤醒 AI`,
          ...(decision.reason ? { detail: decision.reason } : {}),
        });
        return;
      }
      if (decision.action === "defer") {
        buffer.timer = setTimeout(() => {
          void this.flushDeferredScope(scopeKey);
        }, decision.delayMs);
        return;
      }
      if (decision.textOverride !== undefined) {
        effectiveNormalized = { ...latest.normalized, text: decision.textOverride };
      }
    }

    this.deferredScopes.delete(scopeKey);
    await this.dispatchInboundToBindings({
      scopeKey,
      normalized: effectiveNormalized,
      wakingBindings: effectiveBindings,
      lease: latest.lease,
      viaWorldRuntime: latest.viaWorldRuntime,
      autoCreatedSession: latest.autoCreatedSession,
      req: { ...latest.req, waitForReplyMs: 0 },
    });
  }

  private async dispatchInboundToBindings(args: {
    scopeKey: string;
    normalized: NormalizedFrame;
    wakingBindings: WorldBindingRecord[];
    lease: WorldReplyLease | null;
    viaWorldRuntime: boolean;
    autoCreatedSession: boolean;
    req: WorldIngestRequest;
  }): Promise<WorldIngestResult> {
    const { scopeKey, normalized, lease, viaWorldRuntime, autoCreatedSession, req } = args;
    const wakingBindings = this.deduplicateBindingsByScopeSession(args.wakingBindings);
    const activePrimary = wakingBindings[0]!;
    const inputRecords = await buildExternalInboundRecords({
      binding: activePrimary,
      frame: normalized,
      isTrustedController: (p, b, s) => this.isTrustedController(p, b, s),
    });
    if (!inputRecords || inputRecords.length === 0) {
      this.recordActivity({
        kind: "skipped",
        status: "info",
        platform: normalized.platform,
        scopeKey,
        chatLabel: activePrimary.chatLabel,
        sessionId: activePrimary.sessionId,
        summary: `「${activePrimary.chatLabel}」收到空内容消息，已跳过`,
      });
      return {
        outcome: "ignored",
        reason: "empty_payload",
        scopeKey,
        eventId: normalized.eventId,
        viaWorldRuntime,
      };
    }

    this.recordActivity({
      kind: "inbound",
      status: "ok",
      platform: normalized.platform,
      scopeKey,
      chatLabel: activePrimary.chatLabel,
      sessionId: activePrimary.sessionId,
      summary: `收到 ${PLATFORM_LABELS[normalized.platform]}「${activePrimary.chatLabel}」消息，已转交 AI 对话处理`,
      ...(safeActivityPreview(normalized.text)
        ? { detail: safeActivityPreview(normalized.text) }
        : {}),
    });

    const replyPromises: Array<Promise<WorldOutboxReceipt[]>> = [];
    const trackedDeliveries: WorldDeliveryRecord[] = [];
    for (const [idx, binding] of wakingBindings.entries()) {
      const dispatchKey = `${binding.scopeKey}::${normalized.eventId}::${binding.sessionId}`;
      if (this.dispatchedEventSessions.has(dispatchKey)) {
        continue;
      }
      this.rememberDispatchedEventSession(dispatchKey);
      const bindingLease = idx === 0 ? lease : null;
      const deliveryRec = this.createDeliveryRecord(binding, normalized.eventId, req);
      trackedDeliveries.push(deliveryRec);
      const replyPromise = this.dispatchToSession(
        binding,
        normalized,
        inputRecords,
        bindingLease,
        deliveryRec,
        req,
      );
      replyPromises.push(replyPromise);
    }

    const waitMs =
      typeof req.waitForReplyMs === "number" && Number.isFinite(req.waitForReplyMs)
        ? Math.max(0, Math.min(60_000, Math.floor(req.waitForReplyMs)))
        : 0;

    if (waitMs > 0) {
      const combined = Promise.all(replyPromises).then((lists) => lists.flat());
      const raced = await Promise.race([
        combined.then((receipts) => ({ done: true as const, receipts })),
        new Promise<{ done: false; receipts: WorldOutboxReceipt[] }>((resolve) =>
          setTimeout(() => resolve({ done: false, receipts: [] }), waitMs),
        ),
      ]);
      if (!raced.done) {
        for (const d of trackedDeliveries) {
          if (d.state === "waiting") {
            this.transitionDelivery(
              d,
              "running_deferred",
              "前台等待超时，后台任务继续运行，完成后将自动复核目标并延迟投递。",
            );
          }
        }
      }
      return {
        outcome: "dispatched",
        scopeKey,
        eventId: normalized.eventId,
        sessionId: activePrimary.sessionId,
        autoCreatedSession,
        viaWorldRuntime,
        bindingNames: wakingBindings.map((b) => b.name),
        receipts: raced.receipts,
        ...(trackedDeliveries[0] ? { delivery: { ...trackedDeliveries[0] } } : {}),
        pending: !raced.done,
      };
    }

    for (const d of trackedDeliveries) {
      if (d.state === "waiting") {
        this.transitionDelivery(
          d,
          "running_deferred",
          "已转入后台延迟投递模式，任务完成后将执行账号指纹、目标路径与回复窗口复核。",
        );
      }
    }
    void Promise.all(replyPromises).catch((err: unknown) => {
      this.log(
        `[world] background task delivery error: ${err instanceof Error ? err.message : String(err)}`,
      );
    });

    return {
      outcome: "dispatched",
      scopeKey,
      eventId: normalized.eventId,
      sessionId: activePrimary.sessionId,
      autoCreatedSession,
      viaWorldRuntime,
      bindingNames: wakingBindings.map((b) => b.name),
      ...(trackedDeliveries[0] ? { delivery: { ...trackedDeliveries[0] } } : {}),
      pending: true,
    };
  }

  // ---- Dedupe, History, Discovery & Auto-Session Helpers ----

  private isDuplicateEvent(scopeKey: string, eventId: string): boolean {
    const key = `${scopeKey}::${eventId}`;
    if (this.dedupeKeys.has(key)) return true;
    try {
      const recent = this.deps.messagingHistory.query(scopeKey, { limit: 100 });
      if (recent.messages.some((m) => m.eventId === eventId)) {
        this.rememberEvent(scopeKey, eventId);
        return true;
      }
    } catch {
      // ignore read errors
    }
    return false;
  }

  private rememberEvent(scopeKey: string, eventId: string): void {
    const key = `${scopeKey}::${eventId}`;
    this.dedupeKeys.add(key);
    while (this.dedupeKeys.size > MAX_DEDUPE_ENTRIES) {
      const oldest = this.dedupeKeys.values().next();
      if (oldest.done) break;
      this.dedupeKeys.delete(oldest.value);
    }
  }

  private recordInboundHistory(
    scopeKey: string,
    frame: NormalizedFrame,
    binding: WorldBindingRecord,
  ): void {
    recordInboundHistoryWithHost(this.deps.messagingHistory, scopeKey, frame, binding);
  }

  private tryRecordDiscoveredScope(
    scopeKey: string,
    frame: NormalizedFrame,
    nowMs: number,
  ): WorldDiscoveredScope | null {
    return tryRecordDiscoveredScopeWithHost(this.getRuntimeBridgeHost(), scopeKey, frame, nowMs);
  }

  private async notifyTrustedOwnerOfNewGroup(
    discovered: WorldDiscoveredScope,
    frame: NormalizedFrame,
  ): Promise<void> {
    await notifyTrustedOwnerOfNewGroupWithHost(this.getRuntimeBridgeHost(), discovered, frame);
  }

  private deduplicateBindingsByScopeSession(bindings: WorldBindingRecord[]): WorldBindingRecord[] {
    const seen = new Set<string>();
    const out: WorldBindingRecord[] = [];
    for (const b of bindings) {
      const key = `${b.scopeKey}::${b.sessionId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(b);
    }
    return out;
  }

  private rememberDispatchedEventSession(key: string): void {
    this.dispatchedEventSessions.add(key);
    while (this.dispatchedEventSessions.size > MAX_DEDUPE_ENTRIES) {
      const oldest = this.dispatchedEventSessions.values().next();
      if (oldest.done) break;
      this.dispatchedEventSessions.delete(oldest.value);
    }
  }

  private tryAutoSession(
    scopeKey: string,
    frame: NormalizedFrame,
  ): Promise<WorldBindingRecord | null> {
    return tryAutoSessionWithHost(this.getRuntimeBridgeHost(), scopeKey, frame);
  }

  private isAuthorizedForDirectReopen(
    binding: WorldBindingRecord,
    frame: NormalizedFrame,
    explicitAuthorized: boolean,
  ): boolean {
    if (binding.chatKind === "private") return true;
    if (explicitAuthorized) return true;
    return this.isTrustedController(binding.platform, binding.botId, frame.senderId);
  }

  private createRotatedSession(
    binding: WorldBindingRecord,
    title: string,
    explicitBaseSessionId?: string,
  ): Promise<WorldSessionRecord> {
    return createRotatedSessionWithHost(
      this.getRuntimeBridgeHost(),
      binding,
      title,
      explicitBaseSessionId,
    );
  }

  // ---- Delivery Record, Activity & Progress Helpers ----

  private computeAccountFingerprint(
    binding: Pick<WorldBindingRecord, "platform" | "botId">,
  ): string {
    return computeAccountFingerprint(this.deps.worldState, this.mounted, binding);
  }

  private createDeliveryRecord(
    binding: WorldBindingRecord,
    eventId: string,
    req: WorldIngestRequest,
  ): WorldDeliveryRecord {
    return createInboundDeliveryRecord({
      deliveries: this.deliveries,
      now: this.now,
      binding,
      eventId,
      accountFingerprint: this.computeAccountFingerprint(binding),
      ...(req.replyTtlMs !== undefined ? { replyTtlMs: req.replyTtlMs } : {}),
    });
  }

  private transitionDelivery(
    record: WorldDeliveryRecord,
    state: WorldDeliveryState,
    reason: string,
    extra?: { receiptId?: string; chatLabel?: string },
  ): void {
    transitionDeliveryRecord({
      record,
      state,
      reason,
      now: this.now,
      recordActivity: (input) => this.recordActivity(input),
      ...(extra ? { extra } : {}),
    });
  }

  private recordActivity(
    input: ActivityRecordInput,
    knownSecrets: readonly string[] = [],
  ): WorldActivityEntry {
    const entry: WorldActivityEntry = {
      id: `act_${this.now().toString(36)}_${randomUUID().slice(0, 6)}`,
      kind: input.kind,
      status: input.status,
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.scopeKey ? { scopeKey: input.scopeKey } : {}),
      ...(input.chatLabel ? { chatLabel: redactDiagnosticSecrets(input.chatLabel, knownSecrets) } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      summary: redactDiagnosticSecrets(input.summary, knownSecrets),
      ...(input.detail ? { detail: redactDiagnosticSecrets(input.detail, knownSecrets) } : {}),
      at: input.at ?? new Date(this.now()).toISOString(),
    };
    this.activityLog.unshift(entry);
    if (this.activityLog.length > MAX_ACTIVITY_ENTRIES) {
      this.activityLog.length = MAX_ACTIVITY_ENTRIES;
    }
    return entry;
  }

  private isBindingStillOnSession(bindingName: string, sessionId: string): WorldBindingRecord | null {
    const current = this.deps.worldState.findBinding(bindingName);
    if (!current || !current.enabled || current.sessionId !== sessionId) return null;
    return current;
  }

  private fireTurnProgressReaction(
    binding: WorldBindingRecord,
    frame: NormalizedFrame,
    targetMessageId: string,
    emoji: string,
  ): void {
    fireTurnProgressReactionWithHost(
      this.getRuntimeBridgeHost(),
      binding,
      frame,
      targetMessageId,
      emoji,
    );
  }

  private buildStopCallbackData(sessionId: string): string {
    const direct = `wstop:${sessionId}`;
    if (Buffer.byteLength(direct, "utf8") <= 64) {
      return direct;
    }
    const shortToken = randomUUID().replace(/-/g, "").slice(0, 12);
    this.stopCallbackSessionAliases.set(shortToken, sessionId);
    if (this.stopCallbackSessionAliases.size > 1_000) {
      const oldest = this.stopCallbackSessionAliases.keys().next().value;
      if (oldest !== undefined) this.stopCallbackSessionAliases.delete(oldest);
    }
    return `wstop:${shortToken}`;
  }

  // ---- Quadrant 4a: Passive Outbound Desktop Sync (`desktop_sync`) ----

  private attachPersistentOutputHook(sessionId: string): () => void {
    let disposed = false;
    let inCompaction = false;
    let sawRunning = false;
    const heldByBinding = new Map<
      string,
      { text: string; accountFingerprint: string; scopeKey: string; chatLabel: string }
    >();
    let sendChain: Promise<void> = Promise.resolve();

    const enqueueHookDelivery = (
      bindingName: string,
      body: string,
      snapshot: { accountFingerprint: string; scopeKey: string; chatLabel: string },
    ) => {
      sendChain = sendChain.then(async () => {
        if (disposed || !this.online) return;
        const fresh = this.deps.worldState.findBinding(bindingName);
        const fallbackParsed = parseScopeKey(snapshot.scopeKey, "qq");
        if (isNoReplyText(body)) {
          this.recordActivity({
            kind: "skipped",
            status: "info",
            platform: fresh?.platform ?? fallbackParsed.platform,
            scopeKey: snapshot.scopeKey,
            chatLabel: fresh?.chatLabel ?? snapshot.chatLabel,
            sessionId,
            summary: "助手输出 NO_REPLY，已静默抑制外发",
          });
          return;
        }
        const deliveryRecord = createProactiveDeliveryRecord({
          deliveries: this.deliveries,
          now: this.now,
          binding: fresh ?? {
            name: bindingName,
            scopeKey: snapshot.scopeKey,
            sessionId,
            platform: fallbackParsed.platform,
            botId: fallbackParsed.botId,
            chatLabel: snapshot.chatLabel,
          },
          eventId: `hook_${randomUUID().slice(0, 10)}`,
          accountFingerprint: snapshot.accountFingerprint,
          scopeKey: snapshot.scopeKey,
        });

        if (
          !fresh ||
          !fresh.enabled ||
          fresh.sessionId !== sessionId ||
          !this.isDesktopOutputSyncEnabled(fresh)
        ) {
          this.transitionDelivery(
            deliveryRecord,
            "blocked_target_changed",
            "挂载会话已切换、规则已停用或主动发送权限已关闭，已拦截桌面自动同步。",
          );
          return;
        }

        const parsed = parseScopeKey(fresh.scopeKey, fresh.platform, fresh.botId, fresh.chatKind);

        // Passive Outbound Hook Filter BEFORE `sendChecked` & transport send!
        const outDecision = await this.evaluateOutboundFilters(
          {
            direction: "outbound",
            source: "desktop_sync",
            bindingName: fresh.name,
            scopeKey: fresh.scopeKey,
            platform: fresh.platform,
            sessionId,
            origin: {
              scopeKey: fresh.scopeKey,
              chatId: parsed.chatId,
              ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
            },
            text: body,
            markdown: fresh.markdown,
          },
          fresh,
        );
        if (outDecision.action === "drop") {
          this.recordActivity({
            kind: "delivery",
            status: "info",
            platform: fresh.platform,
            scopeKey: fresh.scopeKey,
            chatLabel: fresh.chatLabel,
            sessionId,
            summary: `「${fresh.chatLabel}」桌面自动同步消息已被出站过滤器拦截`,
            ...(outDecision.reason ? { detail: outDecision.reason } : {}),
          });
          return;
        }
        const effectiveBody = outDecision.textOverride !== undefined ? outDecision.textOverride : body;
        const effectiveMarkdown =
          outDecision.markdown !== undefined ? outDecision.markdown : fresh.markdown;
        if (!effectiveBody.trim() || isNoReplyText(effectiveBody)) {
          return;
        }

        // `sendChecked` Pre-Send Verification
        const checked = verifySendChecked({
          fresh,
          deliveryRecord,
          currentFingerprint: this.computeAccountFingerprint(fresh),
          nowMs: this.now(),
          contextLabel: "桌面自动同步",
        });
        if (!checked.ok) {
          this.transitionDelivery(deliveryRecord, checked.state, checked.reason);
          return;
        }

        const rawPieces = fresh.split ? splitReplyLines(effectiveBody) : [effectiveBody];
        const pieces = rawPieces.length > 0 ? rawPieces : [effectiveBody];
        const renamedDisplayOnly = fresh.chatLabel !== snapshot.chatLabel;

        for (const piece of pieces) {
          try {
            const receipt = await this.deliverOutbound({
              binding: fresh,
              chatId: parsed.chatId,
              threadId: parsed.threadId,
              text: piece,
              markdown: effectiveMarkdown,
              lease: null,
              throwOnAmbiguousError: true,
              activitySummary: `桌面回复已自动同步至「${fresh.chatLabel}」`,
            });
            this.transitionDelivery(
              deliveryRecord,
              "delivered",
              renamedDisplayOnly
                ? `群显示名已变更为「${fresh.chatLabel}」，桌面回复已完成账号指纹与目标路径复核并自动同步投递。`
                : "桌面回复已完成账号指纹与目标路径复核并自动同步投递。",
              { receiptId: receipt.id, chatLabel: fresh.chatLabel },
            );
          } catch (err) {
            this.transitionDelivery(
              deliveryRecord,
              "uncertain",
              "桌面自动同步外发通道返回不确定结果（网络超时或状态未知），已暂停且绝不自动重发，请人工核实。",
              { chatLabel: fresh.chatLabel },
            );
            this.log(
              `[world] uncertain desktop output hook delivery paused (no auto-retry) for binding=${fresh.name}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            return;
          }
        }
      });
    };

    const channel = this.deps.channels.get(sessionId);
    const unsub = channel.subscribe((evt: ChannelEvent) => {
      if (disposed || !this.online) return;
      if ((this.activeInboundSessions.get(sessionId) ?? 0) > 0) return;

      let data: unknown;
      try {
        data = JSON.parse(evt.data);
      } catch {
        return;
      }

      if (evt.event === "server_event") {
        const ev = data as { type?: string; state?: string };
        if (ev.type === "task_state" && typeof ev.state === "string") {
          if (ev.state === "running") {
            sawRunning = true;
            inCompaction = false;
            heldByBinding.clear();
          } else if (ev.state === "idle") {
            if (heldByBinding.size > 0) {
              const entries = [...heldByBinding.entries()];
              heldByBinding.clear();
              for (const [bindingName, held] of entries) {
                enqueueHookDelivery(bindingName, held.text, held);
              }
            }
            if (sawRunning) sawRunning = false;
          }
        }
        return;
      }

      const msg = data as AmspRecord;
      if (msg.origin !== undefined && msg.origin.length > 0) return;
      const payload = msg.payload as { type?: string; role?: string; text?: string } | undefined;
      if (!payload || typeof payload !== "object") return;

      if (msg.type === "event_msg") {
        if (payload.type === "compaction_begin") inCompaction = true;
        else if (payload.type === "compaction_end") inCompaction = false;
        return;
      }

      if (msg.type !== "model_msg" || inCompaction) return;
      if (payload.type !== "text" || payload.role !== "assistant" || typeof payload.text !== "string") {
        return;
      }

      const body = toFallbackMarkdown(payload.text).trim();
      if (!body) return;

      const targetBindings = this.deps.worldState
        .listBindings()
        .filter((b) => b.enabled && b.sessionId === sessionId && this.isDesktopOutputSyncEnabled(b));
      if (targetBindings.length === 0) return;

      for (const binding of targetBindings) {
        const snapshot = {
          accountFingerprint: this.computeAccountFingerprint(binding),
          scopeKey: binding.scopeKey,
          chatLabel: binding.chatLabel,
        };
        if (binding.emit === "final") {
          heldByBinding.set(binding.name, { text: body, ...snapshot });
        } else {
          enqueueHookDelivery(binding.name, body, snapshot);
        }
      }
    });

    return () => {
      disposed = true;
      heldByBinding.clear();
      unsub();
    };
  }

  // ---- Per-Session FIFO Serial Queue & Quadrant 4b: Passive Outbound (`inbound_reply`) ----

  private async dispatchToSession(
    binding: WorldBindingRecord,
    frame: NormalizedFrame,
    inputRecords: AmspRecord[],
    lease: WorldReplyLease | null,
    deliveryRecord: WorldDeliveryRecord,
    req: WorldIngestRequest,
  ): Promise<WorldOutboxReceipt[]> {
    const runSessionId = binding.sessionId;
    const prevChain = this.sessionDispatchChains.get(runSessionId);
    let releaseSlot!: () => void;
    const currentSlot = new Promise<void>((resolve) => {
      releaseSlot = resolve;
    });
    this.sessionDispatchChains.set(runSessionId, currentSlot);

    if (prevChain) {
      this.queuedDispatchCount += 1;
      try {
        await prevChain;
      } catch {
        // Swallow prior turn errors so a failed turn NEVER jams subsequent queued turns.
      } finally {
        this.queuedDispatchCount = Math.max(0, this.queuedDispatchCount - 1);
      }
    }

    try {
      return await this.executeSerializedSessionTurn(
        binding,
        frame,
        inputRecords,
        lease,
        deliveryRecord,
        req,
      );
    } finally {
      releaseSlot();
      if (this.sessionDispatchChains.get(runSessionId) === currentSlot) {
        this.sessionDispatchChains.delete(runSessionId);
      }
    }
  }

  private async executeSerializedSessionTurn(
    binding: WorldBindingRecord,
    frame: NormalizedFrame,
    inputRecords: AmspRecord[],
    lease: WorldReplyLease | null,
    deliveryRecord: WorldDeliveryRecord,
    req: WorldIngestRequest,
  ): Promise<WorldOutboxReceipt[]> {
    const runSessionId = binding.sessionId;
    const delivered: WorldOutboxReceipt[] = [];
    const turnProgressMode = this.getAccountTurnProgressMode(binding.platform, binding.botId);
    const reactionTargetId = (frame.replyToMessageId ?? frame.eventId)?.trim() || undefined;
    const supportsLiveEdit =
      turnProgressMode === "live_edit" &&
      (binding.platform === "telegram" || binding.platform === "discord") &&
      binding.back !== "off" &&
      Boolean(this.transportSupervisor.getTransport(binding.platform, binding.botId));

    let resolveDone!: (receipts: WorldOutboxReceipt[]) => void;
    const donePromise = new Promise<WorldOutboxReceipt[]>((resolve) => {
      resolveDone = resolve;
    });

    let settled = false;
    let inboundTracked = false;
    let inCompaction = false;
    let sawRunning = false;
    let finalDelivered = false;
    let heldReply: string | null = null;
    let sendChain: Promise<void> = Promise.resolve();
    let progressEditChain: Promise<void> = Promise.resolve();
    let unsubscribe: (() => void) | null = null;
    let safetyTimer: ReturnType<typeof setTimeout> | null = null;
    let placeholderMsgId: string | null = null;
    let placeholderFinalized = false;
    let lastProgressEditAtMs = 0;
    const turnStartedAtMs = this.now();

    const editPlaceholderBestEffort = (text: string, clearButtons: boolean): Promise<boolean> => {
      if (!placeholderMsgId) return Promise.resolve(false);
      if (binding.platform !== "telegram" && binding.platform !== "discord") {
        return Promise.resolve(false);
      }
      const msgId = placeholderMsgId;
      const editAction =
        binding.platform === "telegram" ? "telegram.message.edit" : "discord.message.edit";
      const op = progressEditChain
        .catch(() => {})
        .then(async () => {
          const res = await this.transportSupervisor.callAction(binding.platform, binding.botId, {
            scopeKey: binding.scopeKey,
            chatId: frame.chatId,
            chatKind: binding.chatKind,
            ...(frame.threadId ? { threadId: frame.threadId } : {}),
            action: editAction,
            args: {
              messageId: msgId,
              text,
              ...(clearButtons ? { clearButtons: true } : {}),
            },
            eventId: msgId,
          });
          return res.ok;
        })
        .catch(() => false);
      progressEditChain = op.then(() => {});
      return op;
    };

    const recordObservedUsage = (candidate: unknown): void => {
      if (!isRecord(candidate)) return;
      const pickNum = (...keys: string[]): number | undefined => {
        for (const k of keys) {
          const v = candidate[k];
          if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.floor(v);
        }
        return undefined;
      };
      const inputTokens = pickNum("inputTokens", "input_tokens", "promptTokens", "prompt_tokens");
      const outputTokens = pickNum(
        "outputTokens",
        "output_tokens",
        "completionTokens",
        "completion_tokens",
      );
      const totalTokens = pickNum("totalTokens", "total_tokens");
      if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
        return;
      }
      this.lastObservedUsageBySession.set(runSessionId, {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
        observedAt: new Date(this.now()).toISOString(),
      });
    };

    let activeTurn!: ActiveSessionTurn;

    const releaseInboundTracking = () => {
      if (!inboundTracked) return;
      inboundTracked = false;
      const remaining = (this.activeInboundSessions.get(runSessionId) ?? 1) - 1;
      if (remaining <= 0) {
        this.activeInboundSessions.delete(runSessionId);
      } else {
        this.activeInboundSessions.set(runSessionId, remaining);
      }
      if (this.activeTriggerBySession.get(runSessionId)?.eventId === frame.eventId) {
        this.activeTriggerBySession.delete(runSessionId);
      }
      if (this.activeTurnsBySession.get(runSessionId) === activeTurn) {
        this.activeTurnsBySession.delete(runSessionId);
      }
    };

    const cleanup = (finishMode: "completed" | "aborted" | "error" | "timeout" = "completed") => {
      releaseInboundTracking();
      if (safetyTimer) {
        clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      if (unsubscribe) {
        const unsub = unsubscribe;
        unsubscribe = null;
        this.activeWatchers.delete(cleanupWatcher);
        try {
          unsub();
        } catch {
          // ignore
        }
      }
      if (!settled) {
        settled = true;
        if (placeholderMsgId && !placeholderFinalized) {
          placeholderFinalized = true;
          if (activeTurn.aborted || finishMode === "aborted") {
            void editPlaceholderBestEffort("⏹ 已停止处理。", true);
          } else if (finishMode === "completed") {
            void editPlaceholderBestEffort("✅ 已完成", true);
          }
        }
        if (
          turnProgressMode === "reaction" &&
          reactionTargetId &&
          !activeTurn.aborted &&
          finishMode === "completed"
        ) {
          this.fireTurnProgressReaction(binding, frame, reactionTargetId, "✅");
        }
        resolveDone(delivered);
      }
    };

    const cleanupWatcher = () => cleanup("aborted");

    activeTurn = {
      scopeKey: binding.scopeKey,
      sessionId: runSessionId,
      ...(frame.senderId ? { senderId: frame.senderId } : {}),
      ...(frame.senderLabel ? { senderLabel: frame.senderLabel } : {}),
      eventId: frame.eventId,
      aborted: false,
      forceFinish: () => {
        activeTurn.aborted = true;
        cleanup("aborted");
      },
      startedAtMs: turnStartedAtMs,
      stepCount: 0,
    };

    const enqueueDelivery = (body: string) => {
      sendChain = sendChain.then(async () => {
        if (activeTurn.aborted) return;
        if (isNoReplyText(body)) {
          this.recordActivity({
            kind: "skipped",
            status: "info",
            platform: binding.platform,
            scopeKey: binding.scopeKey,
            chatLabel: binding.chatLabel,
            sessionId: runSessionId,
            summary: "助手输出 NO_REPLY，已静默抑制外发",
          });
          return;
        }

        if (
          typeof req.simulateDelayMs === "number" &&
          Number.isFinite(req.simulateDelayMs) &&
          req.simulateDelayMs > 0
        ) {
          await new Promise((r) => setTimeout(r, Math.min(10_000, Math.floor(req.simulateDelayMs!))));
        }

        if (activeTurn.aborted) return;

        const fresh = this.deps.worldState.findBinding(binding.name);
        if (!fresh || !fresh.enabled || fresh.sessionId !== runSessionId) {
          this.transitionDelivery(
            deliveryRecord,
            "blocked_target_changed",
            "挂载会话已切换或规则已停用，旧会话迟到回复已拦截。",
          );
          this.log(
            `[world] suppressed stale reply for binding=${binding.name} oldSession=${runSessionId}`,
          );
          return;
        }
        if (fresh.back === "off") return;
        if (fresh.emit === "final" && finalDelivered) return;

        const replyIdForOrigin =
          fresh.back === "reply" || Boolean(frame.metadata?.reviewCommentId)
            ? (frame.replyToMessageId ?? frame.eventId)
            : undefined;

        // Passive Outbound Hook Filter BEFORE `sendChecked` & transport send!
        const outDecision = await this.evaluateOutboundFilters(
          {
            direction: "outbound",
            source: "inbound_reply",
            bindingName: fresh.name,
            scopeKey: fresh.scopeKey,
            platform: fresh.platform,
            sessionId: runSessionId,
            origin: {
              scopeKey: fresh.scopeKey,
              chatId: frame.chatId,
              ...(frame.threadId ? { threadId: frame.threadId } : {}),
              ...(replyIdForOrigin ? { replyToMessageId: replyIdForOrigin } : {}),
              ...(frame.senderId ? { senderId: frame.senderId } : {}),
            },
            text: body,
            markdown: fresh.markdown,
          },
          fresh,
        );
        if (outDecision.action === "drop") {
          this.recordActivity({
            kind: "delivery",
            status: "info",
            platform: fresh.platform,
            scopeKey: fresh.scopeKey,
            chatLabel: fresh.chatLabel,
            sessionId: runSessionId,
            summary: `「${fresh.chatLabel}」被动出站回复已被出站过滤器拦截`,
            ...(outDecision.reason ? { detail: outDecision.reason } : {}),
          });
          return;
        }

        const effectiveBody = outDecision.textOverride !== undefined ? outDecision.textOverride : body;
        const effectiveMarkdown =
          outDecision.markdown !== undefined ? outDecision.markdown : fresh.markdown;
        if (!effectiveBody.trim() || isNoReplyText(effectiveBody)) {
          return;
        }

        // `sendChecked` Pre-Send Verification (fingerprint, stable scopeKey, reply TTL)
        const checked = verifySendChecked({
          fresh,
          deliveryRecord,
          currentFingerprint: this.computeAccountFingerprint(fresh),
          nowMs: this.now(),
          ...(req.simulateTargetDrift ? { simulateTargetDrift: req.simulateTargetDrift } : {}),
          checkReplyTtl: true,
        });
        if (!checked.ok) {
          this.transitionDelivery(deliveryRecord, checked.state, checked.reason, {
            chatLabel: fresh.chatLabel,
          });
          return;
        }

        const renamedDisplayOnly = fresh.chatLabel !== binding.chatLabel;

        if (fresh.emit === "final") {
          finalDelivered = true;
        }
        const pieces = fresh.split ? splitReplyLines(effectiveBody) : [effectiveBody];

        // Live-edit in-place completion when a single message fits within platform edit cap
        if (
          placeholderMsgId &&
          !placeholderFinalized &&
          pieces.length === 1 &&
          req.simulateUncertainError !== true
        ) {
          const singleText = pieces[0]!;
          const maxEditChars = fresh.platform === "discord" ? 2_000 : 4_000;
          if (singleText.length <= maxEditChars) {
            const editedOk = await editPlaceholderBestEffort(singleText, true);
            if (editedOk) {
              placeholderFinalized = true;
              const nowMs = this.now();
              const receiptId = `out_${randomUUID().slice(0, 12)}`;
              const receipt: WorldOutboxReceipt = {
                id: receiptId,
                scopeKey: fresh.scopeKey,
                platform: fresh.platform,
                botId: fresh.botId,
                chatId: frame.chatId,
                ...(frame.threadId ? { threadId: frame.threadId } : {}),
                ...(replyIdForOrigin ? { replyToMessageId: replyIdForOrigin } : {}),
                sessionId: fresh.sessionId,
                text: singleText,
                markdown: effectiveMarkdown,
                deliveredAt: new Date(nowMs).toISOString(),
                viaWorldRuntime: false,
                transportDelivered: true,
                remoteMessageId: placeholderMsgId,
              };
              this.outbox.push(receipt);
              while (this.outbox.length > MAX_OUTBOX_ENTRIES) this.outbox.shift();
              this.outboundCount += 1;
              this.lastEventAt = receipt.deliveredAt;
              this.recordActivity({
                kind: "outbound",
                status: "ok",
                platform: fresh.platform,
                scopeKey: fresh.scopeKey,
                chatLabel: fresh.chatLabel,
                sessionId: fresh.sessionId,
                summary: `已通过实时编辑向 ${PLATFORM_LABELS[fresh.platform]}「${fresh.chatLabel}」送达最终回复`,
                ...(safeActivityPreview(singleText)
                  ? { detail: safeActivityPreview(singleText) }
                  : {}),
                at: receipt.deliveredAt,
              });
              if (this.deps.messagingHistory.getPolicy(fresh.scopeKey).retain) {
                this.deps.messagingHistory.append(
                  {
                    scopeKey: fresh.scopeKey,
                    eventId: receiptId,
                    platform: fresh.platform,
                    senderId: `bot:${fresh.botId}`,
                    senderLabel: "机器人回复",
                    direction: "outbound",
                    body: singleText,
                    createdAtMs: nowMs,
                  },
                  nowMs,
                );
              }
              delivered.push(receipt);
              this.transitionDelivery(
                deliveryRecord,
                "delivered",
                renamedDisplayOnly
                  ? `群显示名已变更为「${fresh.chatLabel}」，已原地编辑更新最终回复。`
                  : "已原地编辑进度消息为最终回复并移除停止按钮。",
                { receiptId: receipt.id, chatLabel: fresh.chatLabel },
              );
              return;
            }
          }
        }

        for (const piece of pieces) {
          try {
            if (req.simulateUncertainError === true) {
              throw new Error("ETIMEDOUT: uncertain transport outcome");
            }
            const r = await this.deliverOutbound({
              binding: fresh,
              chatId: frame.chatId,
              threadId: frame.threadId,
              ...(replyIdForOrigin ? { replyToMessageId: replyIdForOrigin } : {}),
              ...(frame.metadata ? { metadata: frame.metadata } : {}),
              text: piece,
              markdown: effectiveMarkdown,
              lease,
              throwOnAmbiguousError: true,
            });
            delivered.push(r);
            this.transitionDelivery(
              deliveryRecord,
              "delivered",
              renamedDisplayOnly
                ? `群显示名已变更为「${fresh.chatLabel}」，账号指纹与目标路径复核通过，已成功投递。`
                : "已完成账号指纹、目标路径与回复窗口复核并成功投递。",
              { receiptId: r.id, chatLabel: fresh.chatLabel },
            );
          } catch (err) {
            this.transitionDelivery(
              deliveryRecord,
              "uncertain",
              "外发通道返回不确定结果（网络超时或状态未知），已暂停且绝不自动重发，请人工核实。",
              { chatLabel: fresh.chatLabel },
            );
            this.log(
              `[world] uncertain delivery paused (no auto-retry) for binding=${fresh.name}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            return;
          }
        }

        if (placeholderMsgId && !placeholderFinalized) {
          placeholderFinalized = true;
          await editPlaceholderBestEffort("✅ 已完成", true);
        }
      });
    };

    const handleProgressStep = (toolName: string) => {
      activeTurn.stepCount += 1;
      activeTurn.lastTool = toolName;
      if (!placeholderMsgId || placeholderFinalized || activeTurn.aborted) return;
      const now = this.now();
      if (lastProgressEditAtMs !== 0 && now - lastProgressEditAtMs < 1_500) return;
      lastProgressEditAtMs = now;
      const elapsedSec = Math.max(0, Math.round((now - activeTurn.startedAtMs) / 1000));
      const text = `⏳ 正在处理中…（第 ${activeTurn.stepCount} 步 · ${toolName} · 已耗时 ${elapsedSec}s）`;
      void editPlaceholderBestEffort(text, false);
    };

    const channel = this.deps.channels.get(runSessionId);
    unsubscribe = channel.subscribe((evt: ChannelEvent) => {
      if (settled) return;
      let data: unknown;
      try {
        data = JSON.parse(evt.data);
      } catch {
        return;
      }

      if (evt.event === "server_event") {
        const ev = data as Record<string, unknown>;
        if (ev.usage !== undefined) {
          recordObservedUsage(ev.usage);
        } else if (ev.type === "usage") {
          recordObservedUsage(ev);
        }
        if (ev.type === "tool_call" || ev.type === "tool_start" || ev.type === "status") {
          const toolLabel =
            asNonEmptyString(ev.tool) ??
            asNonEmptyString(ev.toolName) ??
            asNonEmptyString(ev.name) ??
            asNonEmptyString(ev.status);
          if (toolLabel) handleProgressStep(toolLabel);
          return;
        }
        if (ev.type === "task_state" && typeof ev.state === "string") {
          if (ev.state === "running") {
            sawRunning = true;
          } else if (ev.state === "idle" && (sawRunning || heldReply !== null || delivered.length > 0)) {
            const finalText = heldReply;
            heldReply = null;
            if (finalText !== null && !activeTurn.aborted) {
              enqueueDelivery(finalText);
            }
            void sendChain.finally(() => cleanup(activeTurn.aborted ? "aborted" : "completed"));
          }
        }
        return;
      }

      const msg = data as AmspRecord;
      if (msg.origin !== undefined && msg.origin.length > 0) return;
      const payload = (msg.payload as unknown as Record<string, unknown> | undefined) ?? {};
      if (payload.usage !== undefined) {
        recordObservedUsage(payload.usage);
      } else if (payload.type === "usage") {
        recordObservedUsage(payload);
      }
      if (msg.type === "event_msg") {
        if (payload.type === "compaction_begin") inCompaction = true;
        else if (payload.type === "compaction_end") inCompaction = false;
        else if (
          payload.type === "tool_call" ||
          payload.type === "tool_start" ||
          payload.type === "tool_use" ||
          payload.type === "status"
        ) {
          const toolLabel =
            asNonEmptyString(payload.name) ??
            asNonEmptyString(payload.tool) ??
            asNonEmptyString(payload.toolName) ??
            asNonEmptyString(payload.label);
          if (toolLabel) handleProgressStep(toolLabel);
        }
        return;
      }
      if (msg.type !== "model_msg" || inCompaction) return;
      if (payload.type === "tool_call" || payload.type === "tool_use") {
        const toolLabel =
          asNonEmptyString(payload.name) ??
          asNonEmptyString(payload.tool_name) ??
          asNonEmptyString(payload.toolName);
        if (toolLabel) handleProgressStep(toolLabel);
        return;
      }
      if (payload.type === "text" && payload.role === "assistant" && typeof payload.text === "string") {
        if (activeTurn.aborted) return;
        const body = toFallbackMarkdown(payload.text).trim();
        if (!body) return;
        const fresh = this.isBindingStillOnSession(binding.name, runSessionId);
        if (!fresh) {
          this.transitionDelivery(
            deliveryRecord,
            "blocked_target_changed",
            "挂载会话在任务运行期间已切换，已拦截旧会话的迟到回复。",
          );
          return;
        }
        if (fresh.emit === "final") {
          heldReply = body;
        } else {
          enqueueDelivery(body);
        }
      }
    });

    this.activeWatchers.add(cleanupWatcher);
    safetyTimer = setTimeout(() => cleanup("timeout"), WATCHER_SAFETY_TTL_MS);

    this.activeInboundSessions.set(
      runSessionId,
      (this.activeInboundSessions.get(runSessionId) ?? 0) + 1,
    );
    const senderTrusted = this.isTrustedController(
      binding.platform,
      binding.botId,
      frame.senderId,
    );
    const triggerTier: WorldSenderTrustTier = senderTrusted
      ? "trusted_controller"
      : "untrusted_member";
    this.activeTriggerBySession.set(runSessionId, {
      tier: triggerTier,
      platform: binding.platform,
      botId: binding.botId,
      scopeKey: binding.scopeKey,
      chatKind: binding.chatKind,
      chatLabel: binding.chatLabel,
      senderId: frame.senderId,
      ...(frame.senderLabel ? { senderLabel: frame.senderLabel } : {}),
      eventId: frame.eventId,
      startedAtMs: turnStartedAtMs,
    });
    this.activeTurnsBySession.set(runSessionId, activeTurn);
    inboundTracked = true;

    try {
      if (turnProgressMode === "reaction" && reactionTargetId) {
        this.fireTurnProgressReaction(binding, frame, reactionTargetId, "👀");
      } else if (supportsLiveEdit) {
        try {
          const replyId =
            binding.back === "reply" ? (frame.replyToMessageId ?? frame.eventId) : undefined;
          const stopBtnData = this.buildStopCallbackData(runSessionId);
          const placeholderRes = await this.transportSupervisor.sendMessage(
            binding.platform,
            binding.botId,
            {
              scopeKey: binding.scopeKey,
              chatKind: binding.chatKind,
              chatId: frame.chatId,
              ...(frame.threadId ? { threadId: frame.threadId } : {}),
              ...(replyId ? { replyToMessageId: replyId } : {}),
              text: "⏳ 正在处理中…",
              markdown: false,
              mode: replyId ? "reply" : "send",
              buttons: [
                [
                  {
                    label: "⏹ 停止",
                    callbackData: stopBtnData,
                    style: "danger",
                  },
                ],
              ],
            },
          );
          if (placeholderRes.ok && placeholderRes.remoteMessageId) {
            placeholderMsgId = placeholderRes.remoteMessageId;
          }
        } catch {
          // Best-effort placeholder; never block main turn execution.
        }
      }

      void this.transportSupervisor.sendTyping(binding.platform, binding.botId, {
        scopeKey: binding.scopeKey,
        chatId: frame.chatId,
        chatKind: binding.chatKind,
        ...(frame.threadId ? { threadId: frame.threadId } : {}),
      });
      await this.deps.runner.startTask(runSessionId, inputRecords, { queueIfBusy: true });
    } catch (err) {
      cleanup("error");
      throw err;
    }

    return donePromise;
  }

  // ---- Low-Level Transport & `world-im` Outbound Delivery ----

  private deliverOutbound(args: DeliverOutboundArgs): Promise<WorldOutboxReceipt> {
    return deliverOutboundWithHost(this.getRuntimeBridgeHost(), args);
  }
}
