/**
 * World Live Controller — thin live runtime orchestrator.
 *
 * Delegates cohesive subsystems via narrow ports to `library/messaging/src/world/`:
 * - `world/frame-normalizers.ts`: Per-platform inbound frame normalizers + attachment/scope utilities.
 * - `world/delivery-checked.ts`: `DeliveryPort`, `verifySendChecked`, delivery state machine, outbound delivery.
 * - `world/runtime-bridge.ts`: `world-im` dynamic loader, protocol negotiation, receiver mounting & text guards.
 * - `world/hook-filters.ts`: Symmetric Inbound + Outbound scriptable hook filter engine.
 * - `world/auth-vault.ts`: Credential vault, CLI-first auth challenges, one-time links, owner claim & diagnostics.
 * - `world/worktree-workers.ts`: Isolated Git Worktree Workers (`handoverScope` / `release`).
 * - `world/approvals.ts` + `world/questions.ts` (re-exported by `world/interactions.ts`):
 *   guarded approvals, native IM cards, and `world_ask_user` interactive questions.
 * - `world/proactive-ops.ts`: Active Pull, Active Push, scope actions, binding management & account trust settings.
 * - `world/im-commands.ts`: Cross-platform IM control commands, Discord slash commands, relay & external envelope.
 * - `world/turn-dispatcher.ts`: Per-Session FIFO serial queue, desktop output sync, deferred scope & live_edit progress.
 */
import { randomUUID } from "node:crypto";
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
} from "./world-transports/index.js";
import type {
  WorldAccountRecord,
  WorldAccountTestRequest,
  WorldActivityEntry,
  WorldApprovalEffect,
  WorldApprovalRecord,
  WorldBindingRecord,
  WorldCompatibilityResult,
  WorldDeliveryRecord,
  WorldDeliveryState,
  WorldDiagnosticResult,
  WorldExplainRequest,
  WorldExplainResponse,
  WorldHookFilterDirection,
  WorldHookFilterRule,
  WorldInboundFilterFn,
  WorldInboundFilterRule,
  WorldMemberToolPolicy,
  WorldOneTimeAuthSubmit,
  WorldOutboundFilterContext,
  WorldOutboundFilterDecision,
  WorldOutboxReceipt,
  WorldPlatform,
  WorldPlatformManifest,
  WorldPlatformSetupGuide,
  WorldPendingOwnerClaim,
  WorldPromptExample,
  WorldQuestionRecord,
  WorldQuestionStatus,
  WorldRecentSpeakerRecord,
  WorldRelaySessionResult,
  WorldRuntimeReceiverInfo,
  WorldRuntimeStatus,
  WorldScopeCapabilityItem,
  WorldScopeMessagesResponse,
  WorldSessionGranularity,
  WorldSessionTriggerOrigin,
  WorldStopTurnResult,
  WorldTransportStatusInfo,
  WorldTrustedControllerRecord,
  WorldTurnProgressMode,
} from "./world-vocabulary.js";

// ---- Subsystem Modules (strict DAG, zero circular imports) ----
import {
  createNaturalApprovalWithHost,
  detectApprovalIntent,
  dispatchNativeApprovalCardWithHost,
  executeApprovalWithHost,
  extractApprovalInteraction,
  handleApprovalInteractionFrame,
  maybeAutoDispatchApprovalCardWithHost,
  requestCrossGroupShareWithHost,
  requestFileSendApprovalWithHost,
  requestGitHubPrMergeWithHost,
  requestGroupReopenApprovalWithHost,
  resolveApprovalWithGuardUsingHost,
  type ApprovalsPort,
  type TrackedApprovalCard,
  type WorldApprovalRequestResult,
  type WorldNativeApprovalCardResult,
  type WorldRequestCrossGroupShareOptions,
  type WorldRequestCrossGroupShareResult,
  type WorldRequestFileSendOptions,
  type WorldRequestGitHubPrMergeOptions,
  type WorldRequestGroupReopenOptions,
  type WorldResolveGuardedOutcome,
} from "./world/approvals.js";
import {
  claimFirstOwnerWithHost,
  getAuthStatusFromHost,
  listPendingOwnerClaimsFromHost,
  OneTimeAuthTokenManager,
  startAuthFlowFromHost,
  testAccountConnectionLiveWithHost,
  testAccountConnectionWithHost,
  type AuthVaultHost,
  type WorldAuthStatusResponse,
  type WorldClaimFirstOwnerInput,
  type WorldClaimFirstOwnerResult,
  type WorldStartAuthFlowResult,
} from "./world/auth-vault.js";
import {
  compilePersistedInboundRule,
  compilePersistedOutboundRule,
  evaluateOutboundFilterChain,
  PERSISTED_FILTER_PREFIX,
  validatePersistedFilterInput,
  type CompiledPersistedInboundRule,
  type CompiledPersistedOutboundRule,
  type DeferredScopeBuffer,
  type WorldOutboundFilterFn,
} from "./world/hook-filters.js";
import {
  buildExternalInboundRecords,
  extractDiscordSlashCommand,
  extractStopCallback,
  handleDiscordSlashCommandWithHost,
  handleStopCallbackFrame,
  handleTextApprovalCommand,
  handleUnifiedControlCommand,
  isUnifiedControlCommand,
  relaySessionWithHost,
  type ImCommandsPort,
} from "./world/im-commands.js";
import {
  callScopeActionWithHost,
  getAccountTurnProgressModeFromState,
  getMemberToolPolicyFromState,
  getScopeHistoryWithHost,
  grantAccountControllerWithHost,
  isTrustedControllerInState,
  listBotControllersFromState,
  listBotRecentSpeakersWithHost,
  manageScopeBindingWithHost,
  revokeAccountControllerWithHost,
  sendProactiveMessageWithHost,
  setAccountMemberToolPolicyWithHost,
  setAccountSecuritySettingsWithHost,
  setAccountSessionGranularityWithHost,
  setAccountTurnProgressModeWithHost,
  splitScopeToIndependentSessionWithHost,
  type AccountSettingsPort,
  type ProactiveOpsPort,
} from "./world/proactive-ops.js";
import {
  answerQuestionWithHost,
  askUserWithHost,
  extractQuestionCallback,
  handleQuestionCallbackFrame,
  listQuestionsFromState,
  matchQuestionOption,
  type QuestionsPort,
  type WorldAnswerQuestionArgs,
  type WorldAnswerQuestionResult,
  type WorldAskUserArgs,
  type WorldAskUserResult,
} from "./world/questions.js";
import {
  asNonEmptyString,
  computeAccountFingerprint,
  createInboundDeliveryRecord,
  createProactiveDeliveryRecord,
  createRotatedSessionWithHost,
  deliverOutboundWithHost,
  handleTransportStatusChangeWithHost,
  isNoReplyText,
  isSensitiveOrControlText,
  loadWorldImRuntime,
  MAX_ACTIVITY_ENTRIES,
  MAX_DEDUPE_ENTRIES,
  mergeStagedAttachments,
  mountWorldBotReceiver,
  normalizePlatformFrame,
  notifyTrustedOwnerOfNewGroupWithHost,
  PLATFORM_LABELS,
  recordInboundHistoryWithHost,
  recordQQBotStatePermissionsInMap,
  resolveScopeAndBindings,
  routeFrameThroughWorldReceiver,
  safeActivityPreview,
  transitionDeliveryRecord,
  tryAutoSessionWithHost,
  tryRecordDiscoveredScopeWithHost,
  WorldControllerError,
  type ActiveSessionTurn,
  type ActivityRecordInput,
  type AutoSessionPort,
  type DeliverOutboundArgs,
  type DeliveryPort,
  type DiscoveryPort,
  type MountedReceiverEntry,
  type NormalizedFrame,
  type ObservedNativeUsage,
  type ScopePlatformPermissionState,
  type TransportStatusPort,
  type WorldActiveSessionsSummary,
  type WorldActivityFilter,
  type WorldDeliveryFilter,
  type WorldImModule,
  type WorldIngestRequest,
  type WorldIngestResult,
  type WorldLiveControllerDeps,
  type WorldManageBindingArgs,
  type WorldManageBindingResult,
  type WorldOutboxFilter,
  type WorldProactiveSendArgs,
  type WorldProactiveSendResult,
  type WorldReplyLease,
  type WorldScopeActionArgs,
  type WorldScopeActionResult,
  type WorldSessionRecord,
  type WorldSplitIndependentResult,
} from "./world/runtime-bridge.js";
import {
  abortScopeTurnWithHost,
  applyPassiveInboundFiltersWithPort,
  attachPersistentOutputHook,
  deduplicateBindingsByScopeSession,
  dispatchInboundToBindings,
  dispatchToSession,
  listActiveSessionsSummaryWithHost,
  type DeferredScopeLatest,
  type TurnDispatcherPort,
} from "./world/turn-dispatcher.js";
import {
  getWorkerRunFromHost,
  handoverScopeWithHost,
  listWorkerRunsFromHost,
  type WorktreeWorkersHost,
  type WorldHandoverScopeArgs,
  type WorldHandoverScopeResult,
  type WorldWorkerRunView,
} from "./world/worktree-workers.js";

// ---- 100% Backwards-Compatible Re-Exports ----
export { buildWorldAuthChallenge, getWorldAuthChallengeKind, type WorldAuthPlatformSummary, type WorldAuthStatusResponse, type WorldClaimFirstOwnerInput, type WorldClaimFirstOwnerResult, type WorldStartAuthFlowResult } from "./world/auth-vault.js";
export { createDebounceInboundFilter, evaluateInboundFilterChain, evaluateOutboundFilterChain, executeExternalHookScript, matchesFilterScope, sanitizeFilterChildEnv, type WorldOutboundFilterFn } from "./world/hook-filters.js";
export { extractPrUrlFromText, type WorldHandoverScopeArgs, type WorldHandoverScopeResult, type WorldWorkerRunView } from "./world/worktree-workers.js";
export { isNoReplyText, isSensitiveOrControlText, WorldControllerError };
export type {
  WorldApprovalRequestResult,
  WorldNativeApprovalCardResult,
  WorldRequestCrossGroupShareOptions,
  WorldRequestCrossGroupShareResult,
  WorldRequestFileSendOptions,
  WorldRequestGitHubPrMergeOptions,
  WorldRequestGroupReopenOptions,
  WorldResolveGuardedOutcome,
};
export type { WorldAnswerQuestionArgs, WorldAnswerQuestionResult, WorldAskUserArgs, WorldAskUserResult };
export type { WorldOutboundFilterContext, WorldOutboundFilterDecision };
export type {
  WorldActiveSessionsSummary,
  WorldActiveSessionSummaryItem,
  WorldActivityFilter,
  WorldCreateSessionArgs,
  WorldDefaultProjectAgent,
  WorldDeliveryFilter,
  WorldIngestRequest,
  WorldIngestResult,
  WorldLiveControllerDeps,
  WorldManageBindingArgs,
  WorldManageBindingResult,
  WorldOutboxFilter,
  WorldProactiveSendArgs,
  WorldProactiveSendAttachment,
  WorldProactiveSendResult,
  WorldScopeActionArgs,
  WorldScopeActionResult,
  WorldSessionLookup,
  WorldSessionRecord,
  WorldSplitIndependentResult,
} from "./world/runtime-bridge.js";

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
  private readonly scopePlatformPermissions = new Map<string, ScopePlatformPermissionState>();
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

  // ---- Narrow Port Builders ----

  private readonly bumpInbound = (nowMs: number): void => {
    this.inboundCount += 1;
    this.lastEventAt = new Date(nowMs).toISOString();
  };

  private readonly bumpOutbound = (deliveredAt: string): void => {
    this.outboundCount += 1;
    this.lastEventAt = deliveredAt;
  };

  private readonly syncRef = (): void => this.sync();
  private readonly recordActivityRef = (input: ActivityRecordInput): WorldActivityEntry =>
    this.recordActivity(input);
  private readonly deliverOutboundRef = (args: DeliverOutboundArgs): Promise<WorldOutboxReceipt> =>
    this.deliverOutbound(args);
  private readonly createRotatedSessionRef = (
    anchor: WorldBindingRecord,
    title: string,
    prevId?: string,
  ): Promise<WorldSessionRecord> => this.createRotatedSession(anchor, title, prevId);
  private readonly isTrustedRef = (p: WorldPlatform, b: string, s?: string): boolean =>
    this.isTrustedController(p, b, s);

  private getDeliveryPort(): DeliveryPort {
    return {
      messagingHistory: this.deps.messagingHistory,
      transportSupervisor: this.transportSupervisor,
      mounted: this.mounted,
      outbox: this.outbox,
      wechatContextTokens: this.wechatContextTokens,
      now: this.now,
      log: this.log,
      bumpOutbound: this.bumpOutbound,
      recordActivity: this.recordActivityRef,
      formatActivityPreview: safeActivityPreview,
    };
  }

  private getTransportStatusPort(): TransportStatusPort {
    return {
      worldState: this.deps.worldState,
      transportSupervisor: this.transportSupervisor,
      scopePlatformPermissions: this.scopePlatformPermissions,
      lastTransportStatusSig: this.lastTransportStatusSig,
      liveTransportSeenBots: this.liveTransportSeenBots,
      recordActivity: this.recordActivityRef,
    };
  }

  private getDiscoveryPort(): DiscoveryPort {
    return {
      worldState: this.deps.worldState,
      mounted: this.mounted,
      listBotControllers: (p, b) => this.listBotControllers(p, b),
      sendProactiveMessage: (args) => this.sendProactiveMessage(args),
      isSensitiveOrControlText,
    };
  }

  private getAutoSessionPort(): AutoSessionPort {
    return {
      worldState: this.deps.worldState,
      messagingHistory: this.deps.messagingHistory,
      inFlightAutoSessions: this.inFlightAutoSessions,
      inFlightAccountSessions: this.inFlightAccountSessions,
      ...(this.deps.sessions ? { sessions: this.deps.sessions } : {}),
      ...(this.deps.createSession ? { createSession: this.deps.createSession } : {}),
      ...(this.deps.resolveDefaultProjectAgent ? { resolveDefaultProjectAgent: this.deps.resolveDefaultProjectAgent } : {}),
      sync: this.syncRef,
    };
  }

  private getAccountSettingsPort(): AccountSettingsPort {
    return { worldState: this.deps.worldState, messagingHistory: this.deps.messagingHistory, now: this.now, recordActivity: this.recordActivityRef };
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
      ...(this.deps.resolveDefaultProjectAgent ? { resolveDefaultProjectAgent: this.deps.resolveDefaultProjectAgent } : {}),
      sync: this.syncRef,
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
      ...(this.deps.resolveDefaultProjectAgent ? { resolveDefaultProjectAgent: this.deps.resolveDefaultProjectAgent } : {}),
      activeWatchers: this.activeWatchers,
      maxConcurrentWorkers: this.maxConcurrentWorkers,
      sync: this.syncRef,
      recordActivity: this.recordActivityRef,
      sendProactiveMessage: (args) => this.sendProactiveMessage(args),
    };
  }

  private getApprovalsPort(): ApprovalsPort {
    return {
      worldState: this.deps.worldState,
      messagingHistory: this.deps.messagingHistory,
      transportSupervisor: this.transportSupervisor,
      approvalCardMessages: this.approvalCardMessages,
      now: this.now,
      log: this.log,
      sync: this.syncRef,
      recordActivity: this.recordActivityRef,
      createRotatedSession: this.createRotatedSessionRef,
      deliverOutbound: this.deliverOutboundRef,
      bumpInbound: this.bumpInbound,
    };
  }

  private getQuestionsPort(): QuestionsPort {
    return {
      worldState: this.deps.worldState,
      messagingHistory: this.deps.messagingHistory,
      runner: this.deps.runner,
      transportSupervisor: this.transportSupervisor,
      now: this.now,
      log: this.log,
      recordActivity: this.recordActivityRef,
      isTrustedController: this.isTrustedRef,
      deliverOutbound: this.deliverOutboundRef,
      createDeliveryRecord: (b, eid, req) => this.createDeliveryRecord(b, eid, req),
      dispatchToSession: (b, f, recs, lease, dlv, req) =>
        dispatchToSession(this.getTurnDispatcherPort(), b, f, recs, lease, dlv, req),
      bumpInbound: this.bumpInbound,
    };
  }

  private getProactiveOpsPort(): ProactiveOpsPort {
    return {
      worldState: this.deps.worldState,
      messagingHistory: this.deps.messagingHistory,
      transportSupervisor: this.transportSupervisor,
      scopePlatformPermissions: this.scopePlatformPermissions,
      now: this.now,
      log: this.log,
      sync: this.syncRef,
      recordActivity: this.recordActivityRef,
      getActiveTriggerOrigin: (sid) => this.getActiveTriggerOrigin(sid),
      getManifest: (platform) => this.getManifest(platform),
      checkCompatibility: (input) => this.checkCompatibility(input),
      buildScopeCapabilityMatrix: (input) => this.buildScopeCapabilityMatrix(input),
      recordQQBotStatePermissions: (sk, d) => recordQQBotStatePermissionsInMap(this.scopePlatformPermissions, sk, d),
      computeAccountFingerprint: (b) => this.computeAccountFingerprint(b),
      createProactiveDeliveryRecord: (b, eid, fp, sk) =>
        createProactiveDeliveryRecord({ deliveries: this.deliveries, now: this.now, binding: b, eventId: eid, accountFingerprint: fp, scopeKey: sk }),
      transitionDelivery: (rec, st, reason, extra) => this.transitionDelivery(rec, st, reason, extra),
      deliverOutbound: this.deliverOutboundRef,
      createRotatedSession: this.createRotatedSessionRef,
      hasCreateSession: () => Boolean(this.deps.createSession),
      requestCrossGroupShare: (src, opts) => this.requestCrossGroupShare(src, opts),
      maybeAutoDispatchApprovalCard: (approval) => maybeAutoDispatchApprovalCardWithHost(this.getApprovalsPort(), approval),
    };
  }

  private getImCommandsPort(): ImCommandsPort {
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
      sync: this.syncRef,
      recordActivity: this.recordActivityRef,
      bumpInbound: this.bumpInbound,
      bumpOutbound: this.bumpOutbound,
      isTrustedController: this.isTrustedRef,
      listWorkerRuns: (filter) => this.listWorkerRuns(filter),
      buildScopeCapabilityMatrix: (input) => this.buildScopeCapabilityMatrix(input),
      deliverOutbound: this.deliverOutboundRef,
      createRotatedSession: this.createRotatedSessionRef,
      requestCrossGroupShare: (src, opts) => this.requestCrossGroupShare(src, opts),
      resolveApprovalWithGuard: (id, input) => this.resolveApprovalWithGuard(id, input),
    };
  }

  private getTurnDispatcherPort(): TurnDispatcherPort {
    return {
      worldState: this.deps.worldState,
      messagingHistory: this.deps.messagingHistory,
      runner: this.deps.runner,
      channels: this.deps.channels,
      transportSupervisor: this.transportSupervisor,
      outbox: this.outbox,
      deliveries: this.deliveries,
      activeWatchers: this.activeWatchers,
      activeInboundSessions: this.activeInboundSessions,
      activeTriggerBySession: this.activeTriggerBySession,
      activeTurnsBySession: this.activeTurnsBySession,
      stopCallbackSessionAliases: this.stopCallbackSessionAliases,
      lastObservedUsageBySession: this.lastObservedUsageBySession,
      sessionDispatchChains: this.sessionDispatchChains,
      dispatchedEventSessions: this.dispatchedEventSessions,
      deferredScopes: this.deferredScopes,
      programmaticInboundFilters: this.programmaticInboundFilters,
      getPersistedInboundRules: () => this.persistedInboundRules,
      maxConcurrentWorkers: this.maxConcurrentWorkers,
      isOnline: () => this.online,
      now: this.now,
      log: this.log,
      getQueuedDispatchCount: () => this.queuedDispatchCount,
      adjustQueuedDispatchCount: (delta) => {
        this.queuedDispatchCount = Math.max(0, this.queuedDispatchCount + delta);
      },
      bumpOutbound: this.bumpOutbound,
      recordActivity: this.recordActivityRef,
      isTrustedController: this.isTrustedRef,
      getAccountTurnProgressMode: (p, b) => this.getAccountTurnProgressMode(p, b),
      isDesktopOutputSyncEnabled: (b) => this.isDesktopOutputSyncEnabled(b),
      computeAccountFingerprint: (b) => this.computeAccountFingerprint(b),
      createDeliveryRecord: (b, eid, req) => this.createDeliveryRecord(b, eid, req),
      transitionDelivery: (rec, st, reason, extra) => this.transitionDelivery(rec, st, reason, extra),
      deliverOutbound: this.deliverOutboundRef,
      evaluateOutboundFilters: (ctx, primary) => this.evaluateOutboundFilters(ctx, primary),
      buildExternalInboundRecords: (binding, frame) =>
        buildExternalInboundRecords({ binding, frame, isTrustedController: this.isTrustedRef }),
      rememberDispatchedEventSession: (key) => this.rememberDispatchedEventSession(key),
      listWorkerRuns: (filter) => this.listWorkerRuns(filter),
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

    const accountByBot = new Map<string, WorldAccountRecord>();
    for (const acc of this.deps.worldState.listAccounts()) {
      if (acc.enabled) accountByBot.set(`${acc.platform}:${acc.botId}`, acc);
    }

    const bindingsByBot = new Map<string, WorldBindingRecord[]>();
    for (const b of this.deps.worldState.listBindings()) {
      if (!b.enabled) continue;
      const key = `${b.platform}:${b.botId}`;
      const list = bindingsByBot.get(key) ?? [];
      list.push(b);
      bindingsByBot.set(key, list);
    }

    for (const key of new Set<string>([...accountByBot.keys(), ...bindingsByBot.keys()])) {
      const botBindings = bindingsByBot.get(key) ?? [];
      const account = accountByBot.get(key);
      const platform = (botBindings[0]?.platform ?? account!.platform) as WorldPlatform;
      const botId = botBindings[0]?.botId ?? account!.botId;
      this.mounted.set(
        key,
        mountWorldBotReceiver({
          worldMod: this.worldMod,
          online: this.online,
          receiverToken: this.receiverToken,
          now: this.now,
          log: this.log,
          platform,
          botId,
          bindings: botBindings,
          ...(account ? { account } : {}),
        }),
      );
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
      this.outputHookUnsubs.set(sessionId, attachPersistentOutputHook(this.getTurnDispatcherPort(), sessionId));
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
      uptimeMs: this.online && this.startedAtMs !== null ? Math.max(0, this.now() - this.startedAtMs) : 0,
      worldProtocolMajor: this.worldProtocolMajor,
      worldRuntimePath: this.worldRuntimePath,
      worldFeatures: [...this.worldFeatures],
      activeReceivers,
      bindingCount: this.deps.worldState.listBindings().length,
      accountCount: this.deps.worldState.listAccounts().length,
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
  buildScopeCapabilityMatrix(input: Omit<BuildScopeCapabilityMatrixInput, "worldMod">): WorldScopeCapabilityItem[] {
    const scopeKey = input.binding?.scopeKey;
    const livePerms = scopeKey ? this.scopePlatformPermissions.get(scopeKey) : undefined;
    return buildScopeCapabilityMatrix({
      ...input,
      ...(input.platformPermissions ?? livePerms ? { platformPermissions: { ...livePerms, ...input.platformPermissions } } : {}),
      worldMod: this.worldMod,
    });
  }
  getScopePlatformPermissions(scopeKey: string): ScopePlatformPermissionState | undefined {
    return this.scopePlatformPermissions.get(scopeKey);
  }
  getScopePromptExamples(platform: WorldPlatform, chatLabel?: string): WorldPromptExample[] {
    return getScopePromptExamples(platform, chatLabel, this.worldMod);
  }
  getRecentActivity(opts: WorldActivityFilter = {}): WorldActivityEntry[] {
    const items = opts.scopeKey ? this.activityLog.filter((a) => a.scopeKey === opts.scopeKey) : this.activityLog;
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

  // ---- Symmetric Inbound & Outbound Hook Filter Engine ----

  registerInboundFilter(name: string, fn: WorldInboundFilterFn): () => void {
    const key = name.trim();
    if (!key) throw new WorldControllerError(400, "invalid_filter_name", "前置过滤器名称不能为空。");
    this.programmaticInboundFilters.set(key, fn);
    return () => {
      if (this.programmaticInboundFilters.get(key) === fn) this.programmaticInboundFilters.delete(key);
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
    if (!key) throw new WorldControllerError(400, "invalid_filter_name", "出站过滤器名称不能为空。");
    this.programmaticOutboundFilters.set(key, fn);
    return () => {
      if (this.programmaticOutboundFilters.get(key) === fn) this.programmaticOutboundFilters.delete(key);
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
  hydratePersistedFilters(): void {
    const nextInbound: CompiledPersistedInboundRule[] = [];
    const nextOutbound: CompiledPersistedOutboundRule[] = [];
    for (const rule of this.deps.worldState.listHookFilters()) {
      if (!rule.enabled) continue;
      if (rule.direction === "outbound") nextOutbound.push(compilePersistedOutboundRule(rule, this.recordActivityRef));
      else nextInbound.push(compilePersistedInboundRule(rule, this.recordActivityRef));
    }
    this.persistedInboundRules = nextInbound;
    this.persistedOutboundRules = nextOutbound;
  }
  hydratePersistedInboundFilters(): void {
    this.hydratePersistedFilters();
  }
  listPersistedFilters(filter?: { direction?: WorldHookFilterDirection; scopeKey?: string; bindingName?: string }): WorldHookFilterRule[] {
    return this.deps.worldState.listHookFilters(filter);
  }
  listPersistedInboundFilters(): WorldInboundFilterRule[] {
    return this.deps.worldState.listInboundFilters();
  }
  upsertPersistedFilter(input: UpsertWorldInboundFilterInput): WorldHookFilterRule {
    let validated: ReturnType<typeof validatePersistedFilterInput>;
    try {
      validated = validatePersistedFilterInput(input);
    } catch (err) {
      const e = err as Error & { statusCode?: number; code?: string };
      throw new WorldControllerError(e.statusCode ?? 400, e.code ?? "invalid_filter_config", e.message);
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
  upsertPersistedInboundFilter(input: UpsertWorldInboundFilterInput): WorldInboundFilterRule {
    return this.upsertPersistedFilter(input);
  }
  deletePersistedFilter(name: string): boolean {
    const trimmed = name.trim();
    if (!trimmed) return false;
    const deleted = this.deps.worldState.deleteInboundFilter(trimmed);
    this.hydratePersistedFilters();
    if (deleted) this.recordActivity({ kind: "action", status: "ok", summary: `已移除持久化过滤器「${trimmed}」` });
    return deleted;
  }
  deletePersistedInboundFilter(name: string): boolean {
    return this.deletePersistedFilter(name);
  }
  async evaluateOutboundFilters(
    ctx: WorldOutboundFilterContext,
    primaryOverride?: Pick<WorldBindingRecord, "name" | "outboundFilter"> | null,
  ): Promise<WorldOutboundFilterDecision> {
    if (this.programmaticOutboundFilters.size === 0 && this.persistedOutboundRules.length === 0) {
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
      reportActivity: this.recordActivityRef,
    });
  }

  // ---- 3-Tier Trusted Identity, Security Settings, Approvals & Questions ----

  getActiveTriggerOrigin(sessionId?: string): WorldSessionTriggerOrigin {
    const active = sessionId ? this.activeTriggerBySession.get(sessionId) : undefined;
    return active ? { ...active } : { tier: "local_desktop", startedAtMs: this.now() };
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
  setAccountMemberToolPolicy(accountName: string, policy: WorldMemberToolPolicy) {
    return setAccountMemberToolPolicyWithHost(this.getAccountSettingsPort(), accountName, policy);
  }
  getAccountTurnProgressMode(platform?: WorldPlatform, botId?: string): WorldTurnProgressMode {
    return getAccountTurnProgressModeFromState(this.deps.worldState, platform, botId);
  }
  setAccountTurnProgressMode(accountName: string, mode: WorldTurnProgressMode) {
    return setAccountTurnProgressModeWithHost(this.getAccountSettingsPort(), accountName, mode);
  }
  setAccountSecuritySettings(accountName: string, patch: { memberToolPolicy?: WorldMemberToolPolicy; turnProgressMode?: WorldTurnProgressMode }) {
    return setAccountSecuritySettingsWithHost(this.getAccountSettingsPort(), accountName, patch);
  }
  setAccountSessionGranularity(accountName: string, granularity: WorldSessionGranularity) {
    return setAccountSessionGranularityWithHost(this.getAccountSettingsPort(), accountName, granularity);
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
    return listBotRecentSpeakersWithHost(this.getAccountSettingsPort(), platform, botId);
  }
  grantAccountController(accountName: string, input: { senderId: string; label?: string; sourceScopeKey?: string; sourceChatLabel?: string }) {
    return grantAccountControllerWithHost(this.getAccountSettingsPort(), accountName, input);
  }
  revokeAccountController(accountName: string, senderId: string) {
    return revokeAccountControllerWithHost(this.getAccountSettingsPort(), accountName, senderId);
  }
  requestCrossGroupShare(sourceScopeKey: string, opts: WorldRequestCrossGroupShareOptions = {}): WorldRequestCrossGroupShareResult {
    return requestCrossGroupShareWithHost(this.getApprovalsPort(), sourceScopeKey, opts);
  }
  requestGroupReopenApproval(scopeKey: string, opts: WorldRequestGroupReopenOptions = {}): WorldApprovalRequestResult {
    return requestGroupReopenApprovalWithHost(this.getApprovalsPort(), scopeKey, opts);
  }
  requestFileSendApproval(scopeKey: string, opts: WorldRequestFileSendOptions = {}): WorldApprovalRequestResult {
    return requestFileSendApprovalWithHost(this.getApprovalsPort(), scopeKey, opts);
  }
  requestGitHubPrMerge(scopeKey: string, opts: WorldRequestGitHubPrMergeOptions = {}): WorldApprovalRequestResult {
    return requestGitHubPrMergeWithHost(this.getApprovalsPort(), scopeKey, opts);
  }
  dispatchNativeApprovalCard(approval: WorldApprovalRecord, opts?: { targetScopeKey?: string }): Promise<WorldNativeApprovalCardResult> {
    return dispatchNativeApprovalCardWithHost(this.getApprovalsPort(), approval, opts);
  }
  resolveApprovalWithGuard(
    id: string,
    input: { decision: "approved" | "rejected"; resolvedBy: string; note?: string; viewVersion?: number; interactionId?: string },
  ): Promise<WorldResolveGuardedOutcome> {
    return resolveApprovalWithGuardUsingHost(this.getApprovalsPort(), id, input);
  }
  executeApproval(approval: WorldApprovalRecord): Promise<WorldApprovalEffect> {
    return executeApprovalWithHost(this.getApprovalsPort(), approval);
  }
  listQuestions(filter?: { scopeKey?: string; status?: WorldQuestionStatus }): WorldQuestionRecord[] {
    return listQuestionsFromState(this.deps.worldState, filter);
  }
  askUser(args: WorldAskUserArgs): Promise<WorldAskUserResult> {
    return askUserWithHost(this.getQuestionsPort(), args);
  }
  answerQuestion(questionId: string, args: WorldAnswerQuestionArgs): Promise<WorldAnswerQuestionResult> {
    return answerQuestionWithHost(this.getQuestionsPort(), questionId, args);
  }

  // ---- Isolated Git Worktree Workers ----

  listWorkerRuns(filter?: { scopeKey?: string; status?: string }): WorldWorkerRunView[] {
    return listWorkerRunsFromHost(this.deps.worldState, filter);
  }
  getWorkerRun(sessionId: string): WorldWorkerRunView | null {
    return getWorkerRunFromHost(this.deps.worldState, sessionId);
  }
  handoverScope(args: WorldHandoverScopeArgs): Promise<WorldHandoverScopeResult> {
    return handoverScopeWithHost(this.getWorkersHost(), args);
  }

  // ---- Auth Vault, One-Time Tokens, First-Owner Claim & Diagnostics ----

  createOneTimeAuthSubmit(platform: WorldPlatform, opts?: { serverUrl?: string }): WorldOneTimeAuthSubmit {
    return this.oneTimeAuthManager.create(platform, {
      ...(opts?.serverUrl ? { serverUrl: opts.serverUrl } : {}),
      ...(this.observedServerOrigin ? { observedServerOrigin: this.observedServerOrigin } : {}),
    });
  }
  peekOneTimeAuthToken(code: string) {
    return this.oneTimeAuthManager.peek(code);
  }
  consumeOneTimeAuthToken(code: string) {
    return this.oneTimeAuthManager.consume(code);
  }
  getAuthStatus(): WorldAuthStatusResponse {
    return getAuthStatusFromHost(this.getAuthVaultHost());
  }
  startAuthFlow(platform: WorldPlatform, opts?: { serverUrl?: string }): WorldStartAuthFlowResult {
    return startAuthFlowFromHost(this.getAuthVaultHost(), platform, opts);
  }
  listPendingOwnerClaims(): WorldPendingOwnerClaim[] {
    return listPendingOwnerClaimsFromHost(this.getAuthVaultHost());
  }
  claimFirstOwner(input: WorldClaimFirstOwnerInput): Promise<WorldClaimFirstOwnerResult> {
    return claimFirstOwnerWithHost(this.getAuthVaultHost(), input);
  }
  saveBotCredentials(platform: WorldPlatform, botId: string, credentials: WorldTransportCredentials): void {
    this.transportSupervisor.setCredentials(platform, botId, credentials);
    if (this.transportSupervisor.hasCredentials(platform, botId)) this.markBotCredentialsSaved(platform, botId, true);
  }
  markBotCredentialsSaved(platform: WorldPlatform, botId: string, hasCredentials: boolean): void {
    const key = `${platform}:${botId}`;
    if (hasCredentials) this.botCredentialPresence.set(key, true);
    else this.botCredentialPresence.delete(key);
  }
  hasBotCredentials(platform: WorldPlatform, botId: string): boolean {
    return this.botCredentialPresence.get(`${platform}:${botId}`) === true || this.transportSupervisor.hasCredentials(platform, botId);
  }
  getTransportStatus(platform: WorldPlatform, botId: string): WorldTransportStatusInfo {
    return this.transportSupervisor.getStatus(platform, botId);
  }
  listTransportStatuses(): WorldTransportStatusInfo[] {
    return this.transportSupervisor.listStatuses();
  }
  shouldRetainScopeMedia(scopeKey: string): boolean {
    return this.deps.messagingHistory.getPolicy(scopeKey).retain ||
      this.deps.worldState.listBindings().some((b) => b.enabled && b.scopeKey === scopeKey && b.retainHistory);
  }
  getDiagnosticsByBot(): Record<string, WorldDiagnosticResult> {
    const out: Record<string, WorldDiagnosticResult> = {};
    for (const [k, v] of this.botDiagnostics.entries()) out[k] = { ...v, steps: v.steps.map((s) => ({ ...s })) };
    return out;
  }
  testAccountConnection(req: WorldAccountTestRequest): WorldDiagnosticResult {
    return testAccountConnectionWithHost(this.getAuthVaultHost(), req);
  }
  testAccountConnectionLive(req: WorldAccountTestRequest): Promise<WorldDiagnosticResult> {
    return testAccountConnectionLiveWithHost(this.getAuthVaultHost(), req);
  }

  // ---- Active Pull, Active Push, Scope Actions, Binding Mgmt & IM Controls ----

  getScopeHistory(scopeKey: string, opts: { limit?: number; sinceMs?: number; sinceSeq?: number; beforeSeq?: number } = {}): Promise<WorldScopeMessagesResponse> {
    return getScopeHistoryWithHost(this.getProactiveOpsPort(), scopeKey, opts);
  }
  sendProactiveMessage(args: WorldProactiveSendArgs): Promise<WorldProactiveSendResult> {
    return sendProactiveMessageWithHost(this.getProactiveOpsPort(), args);
  }
  splitScopeToIndependentSession(scopeKey: string): Promise<WorldSplitIndependentResult> {
    return splitScopeToIndependentSessionWithHost(this.getProactiveOpsPort(), scopeKey);
  }
  manageScopeBinding(args: WorldManageBindingArgs): WorldManageBindingResult {
    return manageScopeBindingWithHost(this.getProactiveOpsPort(), args);
  }
  callScopeAction(args: WorldScopeActionArgs): Promise<WorldScopeActionResult> {
    return callScopeActionWithHost(this.getProactiveOpsPort(), args);
  }
  abortScopeTurn(scopeKey: string, opts?: { sessionId?: string; actor?: string; reason?: string }): Promise<WorldStopTurnResult> {
    return abortScopeTurnWithHost(this.getTurnDispatcherPort(), scopeKey, opts);
  }
  relaySession(args: { fromScopeKey: string; toScopeKey: string; force?: boolean; actor?: string }): Promise<WorldRelaySessionResult> {
    return relaySessionWithHost(this.getImCommandsPort(), args);
  }
  listActiveSessionsSummary(filter?: { accountName?: string; platform?: WorldPlatform; botId?: string }): WorldActiveSessionsSummary {
    return listActiveSessionsSummaryWithHost(this.getTurnDispatcherPort(), filter);
  }

  // ---- Transport Inbound & Status Callbacks ----

  private async handleTransportInbound(payload: WorldTransportInboundPayload): Promise<void> {
    if (payload.contextToken && payload.scopeKey) {
      this.wechatContextTokens.set(payload.scopeKey, payload.contextToken);
    }
    if (payload.platformPermissions && payload.scopeKey) {
      const prev = this.scopePlatformPermissions.get(payload.scopeKey) ?? {};
      this.scopePlatformPermissions.set(payload.scopeKey, { ...prev, ...payload.platformPermissions });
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
        ...(payload.attachments && payload.attachments.length > 0 ? { stagedAttachments: payload.attachments } : {}),
        ...(payload.contextToken ? { contextToken: payload.contextToken } : {}),
      });
      resolvedScopeKey = result.scopeKey || resolvedScopeKey;
      if (payload.contextToken && resolvedScopeKey) {
        this.wechatContextTokens.set(resolvedScopeKey, payload.contextToken);
      }
      if (payload.platformPermissions && resolvedScopeKey) {
        const prev = this.scopePlatformPermissions.get(resolvedScopeKey) ?? {};
        this.scopePlatformPermissions.set(resolvedScopeKey, { ...prev, ...payload.platformPermissions });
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

  private handleTransportStatusChange(status: WorldTransportStatusInfo): void {
    handleTransportStatusChangeWithHost(this.getTransportStatusPort(), status);
  }

  // ---- Quadrant 3: Passive Inbound Pipeline (`ingestFrame` decomposed into <= 100-line helpers) ----

  private async tryHandleFastPathCallbacks(
    req: WorldIngestRequest,
    nowMs: number,
  ): Promise<WorldIngestResult | null> {
    const interaction = extractApprovalInteraction(req);
    if (interaction) {
      return await handleApprovalInteractionFrame(this.getApprovalsPort(), req, interaction, nowMs);
    }
    const stopCb = extractStopCallback(req);
    if (stopCb) {
      return await handleStopCallbackFrame(this.getImCommandsPort(), req, stopCb, nowMs);
    }
    const questionCb = extractQuestionCallback(req);
    if (questionCb) {
      return await handleQuestionCallbackFrame(this.getQuestionsPort(), req, questionCb, nowMs);
    }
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
      return await handleDiscordSlashCommandWithHost(this.getImCommandsPort(), slashCmd, req, nowMs);
    }
    return null;
  }

  private normalizeInboundFrameWithSelfIdentity(
    req: WorldIngestRequest,
    nowMs: number,
  ): NormalizedFrame | null {
    const preEntry = req.botId ? this.mounted.get(`${req.platform}:${req.botId}`) : undefined;
    const preAccount = req.botId
      ? this.deps.worldState.listAccounts().find((a) => a.platform === req.platform && a.botId === req.botId)
      : undefined;
    const liveIdLabel = req.botId ? (this.transportSupervisor.getStatus(req.platform, req.botId).identityLabel ?? "") : "";
    const resolvedSelfOpenId =
      req.platform === "feishu"
        ? (/\((ou_[A-Za-z0-9_-]+)\)/.exec(liveIdLabel)?.[1] ?? asNonEmptyString(preAccount?.config?.selfOpenId))
        : preEntry?.config.selfOpenId;
    const resolvedSelfId =
      req.platform === "discord"
        ? (/\((\d{6,22})\)/.exec(liveIdLabel)?.[1] ?? asNonEmptyString(preAccount?.config?.applicationId) ?? preEntry?.config.applicationId)
        : (preEntry?.config.tgBotId ?? preEntry?.config.applicationId);
    const resolvedSelfUsername =
      req.platform === "telegram"
        ? (/@([A-Za-z0-9_]+)/.exec(liveIdLabel)?.[1] ?? asNonEmptyString(preAccount?.config?.selfUsername) ?? preEntry?.config.selfUsername)
        : preEntry?.config.selfUsername;

    const raw = normalizePlatformFrame(req, nowMs, {
      ...(resolvedSelfOpenId ? { selfOpenId: resolvedSelfOpenId } : {}),
      ...(resolvedSelfId ? { selfId: resolvedSelfId } : {}),
      ...(resolvedSelfUsername ? { selfUsername: resolvedSelfUsername } : {}),
    });
    return raw ? mergeStagedAttachments(raw, req.stagedAttachments) : null;
  }

  private async handleUnboundInboundFrame(
    scopeKey: string,
    normalized: NormalizedFrame,
    req: WorldIngestRequest,
    nowMs: number,
  ): Promise<WorldIngestResult> {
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
      const answerRes = await this.answerQuestion(unboundPendingQs[0]!.id, {
        text: normalized.text.trim(),
        answeredBy: normalized.senderLabel || normalized.senderId,
        senderId: normalized.senderId,
        interactionId: req.interactionId ?? `txt_${normalized.eventId}`,
      });
      if (answerRes.status === "unauthorized") {
        return { outcome: "denied", reason: "question_unauthorized", scopeKey, eventId: normalized.eventId };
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

    const discoveryPort = this.getDiscoveryPort();
    const discovered = tryRecordDiscoveredScopeWithHost(discoveryPort, scopeKey, normalized, nowMs);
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
        await notifyTrustedOwnerOfNewGroupWithHost(discoveryPort, discovered, normalized);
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

  private async tryHandleBindingControlFastPaths(args: {
    trimmedText: string;
    scopeKey: string;
    activePrimary: WorldBindingRecord;
    wakingBindings: WorldBindingRecord[];
    singlePendingQuestion: WorldQuestionRecord | null;
    matchesPendingQuestionOption: boolean;
    normalized: NormalizedFrame;
    lease: WorldReplyLease | null;
    viaWorldRuntime: boolean;
    autoCreatedSession: boolean;
    req: WorldIngestRequest;
  }): Promise<WorldIngestResult | null> {
    const { trimmedText, scopeKey, activePrimary, wakingBindings, singlePendingQuestion, matchesPendingQuestionOption, normalized, lease, viaWorldRuntime, autoCreatedSession, req } = args;
    const imPort = this.getImCommandsPort();

    const textApprovalRes = await handleTextApprovalCommand({
      host: imPort,
      trimmedText,
      scopeKey,
      activePrimary,
      normalized,
      lease,
      viaWorldRuntime,
      req,
    });
    if (textApprovalRes) return textApprovalRes;

    const unifiedCmdRes = await handleUnifiedControlCommand({
      host: imPort,
      trimmedText,
      scopeKey,
      activePrimary,
      normalized,
      lease,
      viaWorldRuntime,
    });
    if (unifiedCmdRes) return unifiedCmdRes;

    if (singlePendingQuestion && matchesPendingQuestionOption) {
      const answerRes = await this.answerQuestion(singlePendingQuestion.id, {
        text: trimmedText,
        answeredBy: normalized.senderLabel || normalized.senderId,
        senderId: normalized.senderId,
        interactionId: req.interactionId ?? `txt_${normalized.eventId}`,
      });
      if (answerRes.status === "unauthorized" || answerRes.ok) {
        const receipt = await this.deliverOutbound({
          binding: activePrimary,
          chatId: normalized.chatId,
          threadId: normalized.threadId,
          replyToMessageId: normalized.eventId,
          text:
            answerRes.status === "unauthorized"
              ? (answerRes.reason ?? answerRes.summary)
              : `✅ 已收到选择：${answerRes.question?.answerText ?? trimmedText}`,
          markdown: activePrimary.markdown,
          lease,
        });
        return {
          outcome: answerRes.status === "unauthorized" ? "denied" : "observed",
          reason: answerRes.status === "unauthorized" ? "question_unauthorized" : "question_answered",
          scopeKey,
          eventId: normalized.eventId,
          ...(answerRes.ok && answerRes.question?.sessionId ? { sessionId: answerRes.question.sessionId } : {}),
          viaWorldRuntime,
          receipts: [receipt],
        };
      }
    }

    const isNewCmd = /^\/new(?:\s|$)/i.test(trimmedText);
    const isAuthorizedReopen =
      activePrimary.chatKind === "private" ||
      req.authorizedReopen === true ||
      this.isTrustedController(activePrimary.platform, activePrimary.botId, normalized.senderId);
    if (isNewCmd && isAuthorizedReopen) {
      const oldSessionId = activePrimary.sessionId;
      const created = await this.createRotatedSession(
        activePrimary,
        `${PLATFORM_LABELS[activePrimary.platform]} · ${activePrimary.chatLabel}${activePrimary.topicLabel ? ` / ${activePrimary.topicLabel}` : ""}`,
      );
      for (const b of wakingBindings) this.deps.worldState.patchBinding(b.name, { sessionId: created.sessionId });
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

    const approvalKind = detectApprovalIntent(trimmedText, activePrimary.chatKind, isNewCmd, isAuthorizedReopen);
    if (approvalKind !== null) {
      const existingPending = this.deps.worldState
        .listApprovals("pending")
        .find((a) => a.kind === approvalKind && a.sourceScopeKey === scopeKey);
      const approval =
        existingPending ??
        createNaturalApprovalWithHost(this.getApprovalsPort(), approvalKind, activePrimary, normalized);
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

    return null;
  }

  async ingestFrame(req: WorldIngestRequest): Promise<WorldIngestResult> {
    const nowMs = this.now();

    const fastCallbackRes = await this.tryHandleFastPathCallbacks(req, nowMs);
    if (fastCallbackRes) return fastCallbackRes;

    const normalized = this.normalizeInboundFrameWithSelfIdentity(req, nowMs);
    if (!normalized) {
      return {
        outcome: "ignored",
        reason: "non_user_or_empty_frame",
        scopeKey: req.scopeKey ?? `${req.platform}/${req.botId ?? "default"}`,
        eventId: `ignored_${nowMs}`,
      };
    }

    const { scopeKey, matchedBindings: initialBindings } = resolveScopeAndBindings(
      this.deps.worldState,
      req.scopeKey,
      normalized,
    );
    if (req.platform === "qq" && asNonEmptyString(req.frame.t) === "GROUP_MESSAGE_CREATE") {
      const prev = this.scopePlatformPermissions.get(scopeKey) ?? {};
      this.scopePlatformPermissions.set(scopeKey, { ...prev, observeAll: true });
    }

    if (this.isDuplicateEvent(scopeKey, normalized.eventId)) {
      return { outcome: "duplicate", scopeKey, eventId: normalized.eventId };
    }
    this.rememberEvent(scopeKey, normalized.eventId);
    this.bumpInbound(nowMs);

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
          seenAt: this.lastEventAt!,
        });
      } catch {
        // Non-blocking
      }
    }

    let bindings = initialBindings;
    let autoCreatedSession = false;
    if (bindings.length === 0) {
      const created = await tryAutoSessionWithHost(this.getAutoSessionPort(), scopeKey, normalized);
      if (created) {
        this.deps.worldState.deleteDiscoveredScope(scopeKey);
        bindings = [created];
        autoCreatedSession = true;
      } else {
        return await this.handleUnboundInboundFrame(scopeKey, normalized, req, nowMs);
      }
    }

    const { viaWorldRuntime, lease } = routeFrameThroughWorldReceiver({
      mounted: this.mounted,
      scopeKey,
      frame: normalized,
      now: this.now,
      log: this.log,
    });

    const primary = bindings[0]!;
    recordInboundHistoryWithHost(this.deps.messagingHistory, scopeKey, normalized, primary, isSensitiveOrControlText);

    const trimmedText = normalized.text.trim();
    const wakingBindings = deduplicateBindingsByScopeSession(
      bindings.filter(
        (b) => b.enabled && b.on !== "off" && !(b.chatKind === "group" && b.on === "mention" && !normalized.mentioned),
      ),
    );
    const enabledNonOffBindings = deduplicateBindingsByScopeSession(
      bindings.filter((b) => b.enabled && b.on !== "off"),
    );
    const pendingQuestions = this.deps.worldState
      .listQuestions({ scopeKey, status: "pending" })
      .filter((q) => {
        const exp = Date.parse(q.expiresAt);
        return !Number.isFinite(exp) || nowMs <= exp;
      });
    const singlePendingQuestion = pendingQuestions.length === 1 ? pendingQuestions[0]! : null;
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
        ...(safeActivityPreview(normalized.text) ? { detail: safeActivityPreview(normalized.text) } : {}),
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
    const controlRes = await this.tryHandleBindingControlFastPaths({
      trimmedText,
      scopeKey,
      activePrimary,
      wakingBindings,
      singlePendingQuestion,
      matchesPendingQuestionOption,
      normalized,
      lease,
      viaWorldRuntime,
      autoCreatedSession,
      req,
    });
    if (controlRes) return controlRes;

    const turnPort = this.getTurnDispatcherPort();
    const filterOutcome = await applyPassiveInboundFiltersWithPort(turnPort, {
      scopeKey,
      activePrimary,
      normalized,
      wakingBindings,
      lease,
      viaWorldRuntime,
      autoCreatedSession,
      req,
    });
    if (filterOutcome.earlyResult) return filterOutcome.earlyResult;

    return await dispatchInboundToBindings(turnPort, {
      scopeKey,
      normalized: filterOutcome.effectiveNormalized,
      wakingBindings,
      lease,
      viaWorldRuntime,
      autoCreatedSession,
      req,
    });
  }

  // ---- Dedupe, Session Rotation & Delivery Helpers ----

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
    this.dedupeKeys.add(`${scopeKey}::${eventId}`);
    while (this.dedupeKeys.size > MAX_DEDUPE_ENTRIES) {
      const oldest = this.dedupeKeys.values().next();
      if (oldest.done) break;
      this.dedupeKeys.delete(oldest.value);
    }
  }

  private rememberDispatchedEventSession(key: string): void {
    this.dispatchedEventSessions.add(key);
    while (this.dispatchedEventSessions.size > MAX_DEDUPE_ENTRIES) {
      const oldest = this.dispatchedEventSessions.values().next();
      if (oldest.done) break;
      this.dispatchedEventSessions.delete(oldest.value);
    }
  }

  private createRotatedSession(binding: WorldBindingRecord, title: string, explicitBaseSessionId?: string): Promise<WorldSessionRecord> {
    return createRotatedSessionWithHost(this.getAutoSessionPort(), binding, title, explicitBaseSessionId);
  }
  private computeAccountFingerprint(binding: Pick<WorldBindingRecord, "platform" | "botId">): string {
    return computeAccountFingerprint(this.deps.worldState, this.mounted, binding);
  }
  private createDeliveryRecord(binding: WorldBindingRecord, eventId: string, req: WorldIngestRequest): WorldDeliveryRecord {
    return createInboundDeliveryRecord({
      deliveries: this.deliveries,
      now: this.now,
      binding,
      eventId,
      accountFingerprint: this.computeAccountFingerprint(binding),
      ...(req.replyTtlMs !== undefined ? { replyTtlMs: req.replyTtlMs } : {}),
    });
  }
  private transitionDelivery(record: WorldDeliveryRecord, state: WorldDeliveryState, reason: string, extra?: { receiptId?: string; chatLabel?: string }): void {
    transitionDeliveryRecord({ record, state, reason, now: this.now, recordActivity: this.recordActivityRef, ...(extra ? { extra } : {}) });
  }
  private recordActivity(input: ActivityRecordInput, knownSecrets: readonly string[] = []): WorldActivityEntry {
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
    if (this.activityLog.length > MAX_ACTIVITY_ENTRIES) this.activityLog.length = MAX_ACTIVITY_ENTRIES;
    return entry;
  }
  private deliverOutbound(args: DeliverOutboundArgs): Promise<WorldOutboxReceipt> {
    return deliverOutboundWithHost(this.getDeliveryPort(), args);
  }
}
