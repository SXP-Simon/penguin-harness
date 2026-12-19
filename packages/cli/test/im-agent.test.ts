import { resolve } from "node:path";
import { expect, test } from "vitest";
import { enrolledCurrentTool, currentAction } from "../src/im-agent.js";

test("IM opt-in pins the executable, file, port, credential and absence of other tools", () => {
  const entry = resolve("agent.mjs"),
    token = "a".repeat(42);
  const env = { WORLD_AGENT_ENTRY: entry, WORLD_AGENT_TOKEN: token, PENGUIN_IM_PORT: "17774" };
  const server = {
    name: "world",
    config: {
      command: process.execPath,
      args: [entry],
      env: { WORLD_HOOK_PORT: "17774", WORLD_AGENT_TOKEN: token },
    },
  };
  const config = { toolsBuiltin: [], mcpServers: [server] };
  expect(enrolledCurrentTool(config, env)).toBe(true);
  const extended = { ...env, WORLD_AGENT_PROFILE: "conversation" };
  expect(enrolledCurrentTool(config, extended)).toBe(false);
  const both = {
    ...config,
    mcpServers: [
      {
        ...server,
        config: {
          ...server.config,
          env: { ...server.config.env, WORLD_AGENT_PROFILE: "conversation" },
        },
      },
    ],
  };
  expect(enrolledCurrentTool(both, env)).toBe(false);
  expect(enrolledCurrentTool(both, extended)).toBe(true);
  expect(enrolledCurrentTool(both, { ...extended, WORLD_AGENT_PROFILE: "admin" })).toBe(false);
  expect(enrolledCurrentTool(config, { ...env, WORLD_TOKEN: token })).toBe(false);
  expect(enrolledCurrentTool(config, { ...env, WORLD_AGENT_ENTRY: "agent.mjs" })).toBe(false);
  expect(enrolledCurrentTool({ ...config, toolsBuiltin: ["shell"] }, env)).toBe(false);
  expect(enrolledCurrentTool({ ...config, mcpServers: [server, server] }, env)).toBe(false);
  for (const patch of [
    { command: "sh" },
    { args: [entry, "other"] },
    { env: { ...server.config.env, NODE_OPTIONS: "--inspect" } },
    { cwd: "." },
  ]) {
    expect(
      enrolledCurrentTool(
        { ...config, mcpServers: [{ ...server, config: { ...server.config, ...patch } }] },
        env,
      ),
    ).toBe(false);
  }
});
test("only a top-level native call with the single event parameter can request rotation", () => {
  const event = "d".repeat(64);
  const tc = {
    type: "model_msg",
    payload: {
      type: "tool_call",
      role: "assistant",
      tool_call_id: "one",
      name: "mcp__world__rotate_current",
      arguments: JSON.stringify({ event }),
    },
  };
  expect(currentAction(tc as never, {})).toEqual({ op: "rotate", event });
  expect(currentAction(tc as never, { origin: ["child"] })).toBeUndefined();
  expect(currentAction(tc as never, { reason: "policy" })).toBeUndefined();
  expect(currentAction({ ...tc, origin: ["child"] } as never, {})).toBeUndefined();
  for (const patch of [
    { name: "shell" },
    { type: "text" },
    { role: "user" },
    { arguments: JSON.stringify({ event, scope: "elsewhere" }) },
    { arguments: "bad" },
  ])
    expect(
      currentAction({ ...tc, payload: { ...tc.payload, ...patch } } as never, {}),
    ).toBeUndefined();
});
test("current action approval preserves the exact reply, excluding destinations and child calls", () => {
  const event = "c".repeat(64);
  const parse = (name: string, args: object, meta = {}) =>
    currentAction(
      {
        type: "model_msg",
        payload: {
          role: "assistant",
          type: "tool_call",
          name: "mcp__world__" + name,
          tool_call_id: "native",
          arguments: JSON.stringify(args),
        },
      } as never,
      meta,
    );
  expect(parse("inspect_current", { event })).toEqual({ op: "inspect", event });
  expect(parse("reply_current", { event, text: "第一行\n第二行" })).toEqual({
    op: "reply",
    event,
    text: "第一行\n第二行",
  });
  for (const text of ["", "  ", "x\0", 4, "x".repeat(1501)])
    expect(parse("reply_current", { event, text })).toBeUndefined();
  for (const tool of ["inspect_current", "reply_current", "send", "other"]) {
    expect(parse(tool, { event, text: "x", scope: "elsewhere" })).toBeUndefined();
    expect(parse(tool, { event, text: "x" }, { origin: ["child"] })).toBeUndefined();
  }
});
