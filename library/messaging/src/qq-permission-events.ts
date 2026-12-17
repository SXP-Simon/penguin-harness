import { receiveScope, type QQPermission } from "./qq-proactive.js";
import type { QQGatewayFrame } from "./qq-api.js";

export type QQPermissionChange = Partial<QQPermission> & {
  kind: "group" | "c2c";
  openid: string;
  timestamp: number;
  removed?: true;
};

// A separate control stream. Do not retain actor, bot or previous values.
export function permissionChange({ op, t, d }: QQGatewayFrame): QQPermissionChange | undefined {
  if (op !== 0 || !t || !d || typeof d !== "object") return;
  const data = d as Record<string, unknown>;
  const kind = t.startsWith("GROUP_") ? "group" : "c2c";
  const openid = kind === "group" ? data.group_openid : data.openid;
  const timestamp = data.timestamp;
  if (
    typeof openid !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(openid) ||
    typeof timestamp !== "number" ||
    !Number.isSafeInteger(timestamp) ||
    timestamp <= 0
  )
    return;
  const base: QQPermissionChange = { kind, openid, timestamp };
  switch (t) {
    case "GROUP_BOT_PROACTIVE_MSG_CHANGE":
      return typeof data.allow_proactive_msg === "boolean"
        ? { ...base, allow: data.allow_proactive_msg }
        : undefined;
    case "GROUP_BOT_RECV_SCOPE_CHANGE": {
      const receive = receiveScope(data.recv_msg_setting);
      return receive ? { ...base, receive } : undefined;
    }
    case "GROUP_MSG_REJECT":
    case "C2C_MSG_REJECT":
      return { ...base, allow: false };
    case "GROUP_MSG_RECEIVE":
    case "C2C_MSG_RECEIVE":
      return { ...base, allow: true };
    case "GROUP_DEL_ROBOT":
    case "FRIEND_DEL":
      return { ...base, removed: true, allow: false };
    default:
      return;
  }
}
