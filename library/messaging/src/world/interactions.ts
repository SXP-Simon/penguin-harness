/**
 * World Interactions Barrel — thin re-export surface for backwards compatibility.
 *
 * Splits cleanly into:
 * - `./approvals.js`: 3-tier trusted identity, security settings, guarded approvals & native IM cards
 * - `./questions.js`: generic interactive questions (`world_ask_user`) & `wask:` callback flow
 *
 * ZERO imports from `../world-live-controller.js`.
 */
import type { ApprovalsPort } from "./approvals.js";
import type { QuestionsPort } from "./questions.js";

export * from "./approvals.js";
export * from "./questions.js";

/** Backwards-compatible union of narrow Approvals + Questions ports. */
export type InteractionsHost = ApprovalsPort & QuestionsPort;
