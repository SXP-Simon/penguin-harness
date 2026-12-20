/**
 * Controlled World Agent Tools — exposes safe, capability-aware, approval-gated
 * World IM inspection and action tools to Penguin Agents via `registerHostToolsProvider`.
 *
 * Modularized architecture (zero circular dependencies):
 * - `./world/tool-guard.ts`: `createWorldHostToolGuard`, controller interfaces, trust-tier & scope helpers
 * - `./world/tool-defs-read.ts`: read/query tools (`world_list_scopes`, `world_inspect_capabilities`,
 *   `world_read_history`, `world_explain_routing`, `world_guide`, `world_cursor`, `world_worker_status`)
 * - `./world/tool-defs-write.ts`: thin barrel combining:
 *   - `./world/tool-defs-messaging.ts`: messaging/interaction write tools (`world_send_message`,
 *     `world_call_action`, `world_ask_user`, `world_relay_session`, `world_stop_turn`)
 *   - `./world/tool-defs-control.ts`: control/governance write tools (`world_request_action`,
 *     `world_manage_binding`, `world_onboard`, `world_claim_owner`, `world_handover_scope`,
 *     `world_filter`)
 *
 * Security & governance invariants:
 * - Zero secret leakage: raw bot credentials (`appSecret`, `botToken`, `token`, `account.config`)
 *   are NEVER read or returned by any tool.
 * - Opt-in local history honesty: when `retained === false`, `world_read_history` explicitly
 *   returns `{ retained: false, messages: [] }` with a clear instruction not to fabricate history.
 * - Approval integrity: `world_request_action` NEVER bypasses local approvals; every sensitive
 *   action (`group_reopen`, `cross_group_share`, `file_send`, `github_pr_merge`) enters the real
 *   `viewVersion: 1` local approval queue for explicit human confirmation in `本机审批`.
 * - Active Pull / Active Push decoupling: `world_read_history` and `world_send_message` operate
 *   independently of Session Bindings and passive hook scripts.
 */
import type { BuiltinTool, HostToolContext } from "@prismshadow/penguin-core";
import { createReadWorldAgentTools } from "./world/tool-defs-read.js";
import { createWriteWorldAgentTools } from "./world/tool-defs-write.js";
import type { WorldAgentToolsDeps } from "./world/tool-guard.js";

export {
  ALWAYS_DANGEROUS_UNTRUSTED_TOOLS,
  createWorldHostToolGuard,
  READ_ONLY_WORLD_ACTIONS,
  READ_ONLY_WORLD_TOOLS,
  SAFE_READONLY_WORLD_TOOLS,
  type WorldAgentAuthStatusResult,
  type WorldAgentClaimOwnerArgs,
  type WorldAgentClaimOwnerResult,
  type WorldAgentHandoverScopeArgs,
  type WorldAgentHandoverScopeResult,
  type WorldAgentManageBindingArgs,
  type WorldAgentManageBindingResult,
  type WorldAgentScopeActionArgs,
  type WorldAgentScopeActionResult,
  type WorldAgentToolsController,
  type WorldAgentToolsDeps,
  type WorldAskUserControllerResult,
  type WorldControllerRound18Methods,
  type WorldProactiveSendResult,
} from "./world/tool-guard.js";

/**
 * Creates the 18 controlled World Agent tools bound to the current Session's `HostToolContext`,
 * preserving exact canonical tool order and 100% backwards-compatible public API.
 */
export function createWorldAgentTools(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): BuiltinTool[] {
  const read = createReadWorldAgentTools(deps, ctx);
  const write = createWriteWorldAgentTools(deps, ctx);

  return [
    read.listScopesTool,
    read.inspectCapabilitiesTool,
    read.readHistoryTool,
    read.explainRoutingTool,
    write.requestActionTool,
    write.sendMessageTool,
    write.manageBindingTool,
    write.callActionTool,
    read.guideTool,
    read.cursorTool,
    write.onboardTool,
    write.claimOwnerTool,
    write.handoverScopeTool,
    write.filterTool,
    read.workerStatusTool,
    write.askUserTool,
    write.relaySessionTool,
    write.stopTurnTool,
  ];
}
