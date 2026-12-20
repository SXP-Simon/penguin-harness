/**
 * Write & Control World Agent Tools — thin compatibility barrel combining:
 * - `./tool-defs-messaging.ts`: `world_send_message`, `world_call_action`,
 *   `world_ask_user`, `world_relay_session`, `world_stop_turn`
 * - `./tool-defs-control.ts`: `world_request_action`, `world_manage_binding`,
 *   `world_onboard`, `world_claim_owner`, `world_handover_scope`, `world_filter`
 *
 * Strict DAG rule: MUST NOT import `../world-agent-tools.js` or `./tool-defs-read.js`.
 */
import type { HostToolContext } from "@prismshadow/penguin-core";
import {
  createControlWorldAgentTools,
  type ControlWorldAgentTools,
} from "./tool-defs-control.js";
import {
  createMessagingWorldAgentTools,
  type MessagingWorldAgentTools,
} from "./tool-defs-messaging.js";
import type { WorldAgentToolsDeps } from "./tool-guard.js";

export {
  createControlWorldAgentTools,
  type ControlWorldAgentTools,
} from "./tool-defs-control.js";
export {
  createMessagingWorldAgentTools,
  type MessagingWorldAgentTools,
} from "./tool-defs-messaging.js";

export interface WriteWorldAgentTools
  extends ControlWorldAgentTools,
    MessagingWorldAgentTools {}

export function createWriteWorldAgentTools(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): WriteWorldAgentTools {
  const control = createControlWorldAgentTools(deps, ctx);
  const messaging = createMessagingWorldAgentTools(deps, ctx);

  return {
    requestActionTool: control.requestActionTool,
    sendMessageTool: messaging.sendMessageTool,
    manageBindingTool: control.manageBindingTool,
    callActionTool: messaging.callActionTool,
    onboardTool: control.onboardTool,
    claimOwnerTool: control.claimOwnerTool,
    handoverScopeTool: control.handoverScopeTool,
    filterTool: control.filterTool,
    askUserTool: messaging.askUserTool,
    relaySessionTool: messaging.relaySessionTool,
    stopTurnTool: messaging.stopTurnTool,
  };
}
