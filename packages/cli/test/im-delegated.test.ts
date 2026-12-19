import { resolve } from "node:path";
import { expect, test, vi } from "vitest";
import { currentAction, currentApproval, enrolledCurrentTool } from "../src/im-agent.js";

const event = "f".repeat(64);
const artifactId = "Ab-_".repeat(6);
const names = ["alpha", "beta"];
const actions = [
  ["list_bindings", {}, "bindings"],
  ["propose_bindings", { names, mode: "share" }, "propose"],
  ["create_report", { text: "第一行\n第二行" }, "report"],
  ["send_artifact", { artifactId }, "send"],
] as const;

function native(name: string, fields: object = {}, id = "call-" + name) {
  return {
    type: "model_msg",
    payload: {
      role: "assistant",
      type: "tool_call",
      name: "mcp__world__" + name,
      tool_call_id: id,
      arguments: JSON.stringify({ event, ...fields }),
    },
  } as Parameters<typeof currentAction>[0];
}

test("delegation requires both host opt-in and exact MCP enrollment", () => {
  const env = {
    WORLD_AGENT_ENTRY: resolve("agent.mjs"),
    WORLD_AGENT_TOKEN: "t".repeat(42),
    WORLD_AGENT_PROFILE: "delegated",
    PENGUIN_IM_DELEGATED: "1",
  };
  const agent = {
    WORLD_AGENT_TOKEN: env.WORLD_AGENT_TOKEN,
    WORLD_HOOK_PORT: "17474",
    WORLD_AGENT_PROFILE: "delegated",
  };
  const config = (params: object) => ({
    toolsBuiltin: [],
    mcpServers: [
      {
        name: "world",
        config: { command: process.execPath, args: [env.WORLD_AGENT_ENTRY], env: params },
      },
    ],
  });
  expect(enrolledCurrentTool(config(agent), env)).toBe(true);
  for (const change of [
    { PENGUIN_IM_DELEGATED: undefined },
    { PENGUIN_IM_DELEGATED: "true" },
    { WORLD_AGENT_PROFILE: "conversation" },
    { WORLD_AGENT_PROFILE: undefined },
    { WORLD_HOOK_TOKEN: env.WORLD_AGENT_TOKEN },
  ])
    expect(enrolledCurrentTool(config(agent), { ...env, ...change })).toBe(false);
  for (const change of [
    { WORLD_AGENT_PROFILE: "conversation" },
    { WORLD_AGENT_PROFILE: undefined },
    { PENGUIN_IM_DELEGATED: "1" },
  ])
    expect(enrolledCurrentTool(config({ ...agent, ...change }), env)).toBe(false);
});

test("only an active top-level call reaches the separate delegated authorization callback", async () => {
  const approveDelegatedAction = vi.fn(async () => true);
  const approveCurrentAction = vi.fn(async () => true);
  const callbacks = { approveDelegatedAction, approveCurrentAction };
  const active = () => true;
  const approve = currentApproval("delegated", callbacks, active);
  for (const [name, fields, op] of actions) {
    const call = native(name, fields);
    for (const profile of [undefined, "conversation"])
      expect(await currentApproval(profile, callbacks, active)(call, {})).toBe("deny");
    expect(await currentApproval("delegated", { approveCurrentAction }, active)(call, {})).toBe(
      "deny",
    );
    expect(await currentApproval("delegated", callbacks, () => false)(call, {})).toBe("deny");
    expect(await approve(call, { origin: ["child"] })).toBe("deny");
    expect(await approve(call, { reason: "policy" })).toBe("deny");
    expect(await approve(call, {})).toBe("allow");
    expect(approveDelegatedAction).toHaveBeenLastCalledWith({ op, event, ...fields });
    expect(await approve(native(name, fields, "another"), {})).toBe("deny");
  }
  expect(approveDelegatedAction).toHaveBeenCalledTimes(4);
  expect(approveCurrentAction).not.toHaveBeenCalled();
  expect(await approve(native("inspect_current"), {})).toBe("allow");
  expect(approveCurrentAction).toHaveBeenCalledWith({ op: "inspect", event });
});

test("reserves before awaiting the host and fails closed on replay, refusal or task end", async () => {
  let active = true;
  const approveDelegatedAction = vi.fn(async () => true);
  const approve = currentApproval("delegated", { approveDelegatedAction }, () => active);
  const pending = approve(native("create_report", { text: "report" }, "id"), {});
  expect(await approve(native("create_report", { text: "changed" }), {})).toBe("deny");
  expect(await approve(native("send_artifact", { artifactId }, "id"), {})).toBe("deny");
  expect(await pending).toBe("allow");
  expect(approveDelegatedAction).toHaveBeenCalledTimes(1);
  approveDelegatedAction.mockResolvedValueOnce(false).mockRejectedValueOnce(Error("expired"));
  expect(await approve(native("send_artifact", { artifactId }), {})).toBe("deny");
  expect(await approve(native("list_bindings"), {})).toBe("deny");
  const late = approve(native("propose_bindings", { mode: "split", names }), {});
  active = false;
  expect(await late).toBe("deny");
});

test("only exact names, opaque ids and bounded plain text can be delegated", () => {
  const parse = (name: string, fields: object) => currentAction(native(name, fields), {}, true);
  const eight = Array.from("abcdefgh");
  expect(parse("propose_bindings", { mode: "split", names: eight })).toEqual({
    op: "propose",
    event,
    mode: "split",
    names: eight,
  });
  expect(parse("create_report", { text: "字".repeat(4000) })?.op).toBe("report");
  for (const [name, fields] of actions) {
    for (const extras of [
      { event: "invalid" },
      { path: "file.txt" },
      { target: "A" },
      { confirm: true },
    ])
      expect(parse(name, { ...fields, ...extras })).toBeUndefined();
  }
  expect(parse("confirm_bindings", { proposalId: "a".repeat(24) })).toBeUndefined();
  expect(parse("propose_bindings", { mode: "confirm", names })).toBeUndefined();
  for (const names of [["a"], ["a", "a"], [...eight, "i"], ["a", "../b"], ["a", 2]])
    expect(parse("propose_bindings", { names, mode: "share" })).toBeUndefined();
  for (const text of ["", " ", "a\0", "a\x1b", "\ud800", "x".repeat(4001), 1])
    expect(parse("create_report", { text })).toBeUndefined();
  for (const artifactId of ["x".repeat(23), "x".repeat(129), "../" + "x".repeat(24), {}])
    expect(parse("send_artifact", { artifactId })).toBeUndefined();
});
