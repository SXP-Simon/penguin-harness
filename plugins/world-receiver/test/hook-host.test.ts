import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { acquireHooks, hookPlan } from "../src/hook-host.js";

function setup() {
  const env = {
    PENGUIN_WORLD_HOOK: JSON.stringify({
      projectId: "p",
      agentId: "a",
      workspace: resolve("."),
      db: resolve("hooks.db"),
    }),
    PENGUIN_CLI_ENTRY: resolve("penguin.js"),
    PENGUIN_HOME: resolve("isolated"),
    PORT: "7364",
    WORLD_TOKEN: "w".repeat(48),
    WORLD_HOOK_TOKEN: "h".repeat(48),
    WORLD_HOOK_PORT: "17474",
    PENGUIN_API_TOKEN: "server",
    NODE_OPTIONS: "sentinel",
    PENGUIN_WORLD_QQ: "private",
  };
  const entries = new Map<string, unknown>();
  const resources = {
    claim: <T>(key: string) => entries.get(key) as T | undefined,
    register(key: string, value: unknown, dispose?: () => void) {
      entries.set(key, value);
      return () => {
        if (entries.get(key) === value) {
          entries.delete(key);
          dispose?.();
        }
      };
    },
  };
  const children: (EventEmitter & {
    send: ReturnType<typeof vi.fn>;
    kill: ReturnType<typeof vi.fn>;
  })[] = [];
  const start = vi.fn(() => {
    const c = Object.assign(new EventEmitter(), { connected: true, send: vi.fn(), kill: vi.fn() });
    children.push(c);
    return c as unknown as ChildProcess;
  });
  const ready = (i = 0) =>
    children[i]!.emit("message", {
      type: "world-hook-ready",
      port: 17474,
      protocol: { major: 1, mode: "live" },
    });
  return { resources, env, start, children, ready, entries };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
test("optional Agent tool enrollment requires both a trusted path and a separate credential", () => {
  const { env } = setup();
  expect(hookPlan(env).env.WORLD_AGENT_TOKEN).toBeUndefined();
  const token = "t".repeat(48),
    entry = resolve("agent.mjs");
  const options = { ...env, WORLD_AGENT_TOKEN: token, WORLD_AGENT_ENTRY: entry };
  const plan = hookPlan(options);
  expect(plan.env.WORLD_AGENT_ENTRY).toBe(entry);
  expect(plan.env.WORLD_AGENT_TOKEN).toBe(token);
  expect(plan.env.WORLD_AGENT_PROFILE).toBeUndefined();
  expect(
    hookPlan({ ...options, WORLD_AGENT_PROFILE: "conversation" }).env.WORLD_AGENT_PROFILE,
  ).toBe("conversation");
  expect(() => hookPlan({ ...env, WORLD_AGENT_PROFILE: "conversation" })).toThrow();
  expect(() => hookPlan({ ...options, WORLD_AGENT_PROFILE: "admin" })).toThrow();
  expect(plan.args).not.toContain(token);
  for (const override of [
    { WORLD_AGENT_TOKEN: undefined },
    { WORLD_AGENT_ENTRY: undefined },
    { WORLD_AGENT_ENTRY: "relative" },
    { WORLD_AGENT_TOKEN: env.WORLD_TOKEN },
    { WORLD_AGENT_TOKEN: env.WORLD_HOOK_TOKEN },
    { PENGUIN_API_TOKEN: token },
  ])
    expect(() => hookPlan({ ...options, ...override })).toThrow();
});
test("the worker only receives local connection data, not platform or API secrets", () => {
  const { env } = setup();
  const plan = hookPlan(env);
  expect(plan.args.slice(1, 3)).toEqual(["im", "serve"]);
  expect(plan.env.PENGUIN_IM_TOKEN).toBe(env.WORLD_HOOK_TOKEN);
  expect(plan.env.PENGUIN_WORLD_MANAGED).toBe("1");
  const mapping = JSON.stringify({ "/fresh": "hook.rotate.current" });
  expect(hookPlan({ ...env, PENGUIN_IM_COMMANDS: mapping }).env.PENGUIN_IM_COMMANDS).toBe(mapping);
  expect(plan.env.PENGUIN_IM_COMMANDS).toBeUndefined();
  for (const k of ["PENGUIN_API_TOKEN", "PENGUIN_WORLD_QQ", "NODE_OPTIONS"])
    expect(plan.env[k]).toBeUndefined();
  for (const override of [
    { WORLD_HOOK_TOKEN: env.WORLD_TOKEN },
    { PENGUIN_HOME: "relative" },
    { WORLD_HOOK_PORT: "17473" },
    { PORT: "0" },
    { PENGUIN_WORLD_HOOK: "{}" },
  ])
    expect(() => hookPlan({ ...env, ...override })).toThrow();
});
test("two boots share a managed child, restart it after an exit and release it once", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { resources, env, start, children, ready, entries } = setup();
  const both = Promise.all([
    acquireHooks(resources, env, start),
    acquireHooks(resources, env, start),
  ]);
  expect(children).toHaveLength(1);
  ready();
  const [a, b] = await both;
  await expect(
    acquireHooks(resources, { ...env, WORLD_HOOK_PORT: "17477" }, start),
  ).rejects.toThrow("hook_profile_conflict");
  a();
  a();
  expect(children[0]!.send).not.toHaveBeenCalled();
  children[0]!.emit("close", 1);
  await vi.advanceTimersByTimeAsync(250);
  expect(children).toHaveLength(2);
  ready(1);
  b();
  expect(children[1]!.send).toHaveBeenCalledWith("world-hook-stop", expect.any(Function));
  children[1]!.emit("close", 0);
  await vi.advanceTimersByTimeAsync(60000);
  expect(children).toHaveLength(2);
  expect(children[1]!.kill).not.toHaveBeenCalled();
  expect(entries.size).toBe(0);
});
test("pre-ready exits release the registration. Final release cancels scheduled restarts", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { resources, env, start, children, ready, entries } = setup();
  const first = acquireHooks(resources, env, start);
  children[0]!.emit("close", 1);
  await expect(first).rejects.toThrow("hook_start_failed");
  expect(entries.size).toBe(0);
  const second = acquireHooks(resources, env, start);
  ready(1);
  const release = await second;
  children[1]!.emit("close", 1);
  release();
  await vi.advanceTimersByTimeAsync(60000);
  expect(children).toHaveLength(2);
});

test("a listening socket is insufficient without acknowledgment of the matching World contract", async () => {
  for (const protocol of [undefined, { major: 1, mode: "demo" }, { major: 2, mode: "live" }]) {
    const { resources, env, start, children, entries } = setup();
    const boot = acquireHooks(resources, env, start);
    expect(hookPlan(env).env.PENGUIN_IM_HANDSHAKE).toBe("live");
    children[0]!.emit("message", { type: "world-hook-ready", port: 17474, protocol });
    await expect(boot).rejects.toThrow("incompatible_hook_worker");
    expect(children[0]!.kill).toHaveBeenCalledTimes(1);
    children[0]!.emit("close", 1);
    expect(entries.size).toBe(0);
  }
});
