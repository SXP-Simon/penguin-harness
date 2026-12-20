import { expect, it } from "vitest";
import { permissionChange } from "../src/qq-permission-events.js";
import { normalizeDispatch } from "../src/qq-api.js";
const d = {
  group_openid: "room",
  openid: "user",
  op_member_openid: "actor",
  timestamp: 123,
  id: "a",
  content: "/new",
};
it.each([
  "GROUP_MSG_RECEIVE",
  "GROUP_MSG_REJECT",
  "C2C_MSG_RECEIVE",
  "C2C_MSG_REJECT",
  "GROUP_DEL_ROBOT",
  "FRIEND_DEL",
])("separates %s from messages", (t) => {
  const group = t.startsWith("GROUP");
  const frame = { op: 0, t, d };
  expect(permissionChange(frame)).toEqual({
    kind: group ? "group" : "c2c",
    openid: group ? "room" : "user",
    timestamp: 123,
    allow: t.endsWith("RECEIVE"),
    ...(t.includes("DEL") ? { removed: true } : {}),
  });
  expect(normalizeDispatch(frame, () => true)).toBeNull();
});
it("keeps receive range and proactive permission separate and rejects malformed events", () => {
  const frame = {
    op: 0,
    t: "GROUP_BOT_PROACTIVE_MSG_CHANGE",
    d: { ...d, allow_proactive_msg: false, recv_msg_setting: "only_mention" },
  };
  const base = { kind: "group", openid: "room", timestamp: 123 };
  expect(permissionChange(frame)).toEqual({ ...base, allow: false });
  expect(permissionChange({ ...frame, t: "GROUP_BOT_RECV_SCOPE_CHANGE" })).toEqual({
    ...base,
    receive: "only_mention",
  });
  for (const changes of [{ timestamp: 0 }, { group_openid: null }, { allow_proactive_msg: "true" }])
    expect(permissionChange({ ...frame, d: { ...frame.d, ...changes } })).toBeUndefined();
  expect(permissionChange({ ...frame, t: "GROUP_AT_MESSAGE_CREATE" })).toBeUndefined();
});
