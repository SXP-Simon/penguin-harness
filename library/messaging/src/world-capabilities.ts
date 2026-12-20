/**
 * Declarative Platform & Consumer Manifests, Compatibility Evaluation,
 * 5-Stage Diagnostics, Live Scope Capability Matrix, and Side-Effect-Free
 * Routing & Capability Explain (Round 3 Contracts 1–3).
 *
 * Public facade barrel re-exporting all world capability APIs from modular submodules.
 */
export {
  type WorldImCapabilitiesHooks,
  WORLD_PLATFORMS,
  DELIVERY_STATE_LABELS,
  PLATFORM_SETUP_GUIDES,
  BUILTIN_PLATFORM_MANIFESTS,
  PENGUIN_IM_CONSUMER_MANIFEST,
  PENGUIN_TEXT_ONLY_CONSUMER_MANIFEST,
  BOARD_AUDIT_CONSUMER_MANIFEST,
  getConsumerManifest,
  getPlatformManifest,
  getSetupGuides,
  getScopePromptExamples,
} from "./world-capabilities/manifests.js";

export {
  DIAGNOSTIC_STAGES,
  DIAGNOSTIC_STAGE_LABELS,
  type DiagnoseBotSetupOptions,
  redactDiagnosticSecrets,
  extractKnownSecrets,
  sanitizeDiagnosticResult,
  diagnoseBotSetupFallback,
} from "./world-capabilities/diagnostics.js";

export {
  type BindingCompatibilityInput,
  type ExplainEvaluationContext,
  inferResourceKind,
  checkBindingCompatibility,
  evaluateExplain,
} from "./world-capabilities/compatibility.js";

export {
  type BuildScopeCapabilityMatrixInput,
  buildScopeCapabilityMatrix,
  computeScopeIsolation,
} from "./world-capabilities/capability-matrix.js";
