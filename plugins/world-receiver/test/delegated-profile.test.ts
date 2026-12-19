import { test, expect } from "vitest";
import { resolve } from "node:path";
import { hookPlan } from "../src/hook-host.js";

test("delegated tools require enrollment by both host and adapter, never a shared credential", () => {
  const env = {
    PENGUIN_WORLD_HOOK: JSON.stringify({
      projectId: "p",
      agentId: "a",
      db: resolve("d"),
      workspace: resolve("."),
    }),
    PENGUIN_HOME: resolve("."),
    PENGUIN_CLI_ENTRY: resolve("cli.js"),
    PORT: "7364",
    WORLD_TOKEN: "w".repeat(48),
    WORLD_HOOK_TOKEN: "h".repeat(48),
    WORLD_AGENT_TOKEN: "a".repeat(48),
    WORLD_AGENT_ENTRY: resolve("agent.mjs"),
    WORLD_AGENT_PROFILE: "delegated",
  };
  expect(() => hookPlan(env)).toThrow("invalid_agent_profile");
  const on = { ...env, PENGUIN_IM_DELEGATED: "1" };
  expect(hookPlan(on).env.PENGUIN_IM_DELEGATED).toBe("1");
  expect(() => hookPlan({ ...on, WORLD_AGENT_TOKEN: env.WORLD_HOOK_TOKEN })).toThrow(
    "agent_token_conflict",
  );
  expect(
    hookPlan({ ...on, WORLD_AGENT_PROFILE: "conversation" }).env.PENGUIN_IM_DELEGATED,
  ).toBeUndefined();
});
