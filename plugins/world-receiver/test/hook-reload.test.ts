import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { acquireHooks } from "../src/hook-host.js";

function harness() {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const env = {
    PENGUIN_WORLD_HOOK: JSON.stringify({
      projectId: "test",
      agentId: "test",
      workspace: resolve("."),
      db: resolve("test.db"),
    }),
    PENGUIN_HOME: resolve("."),
    PENGUIN_CLI_ENTRY: resolve("worker.mjs"),
    PORT: "7777",
    WORLD_TOKEN: "a".repeat(32),
    WORLD_HOOK_TOKEN: "b".repeat(32),
  };
  const entries = new Map<string, unknown>();
  const resources = {
    claim: <T>(key: string) => entries.get(key) as T | undefined,
    register(key: string, value: unknown, dispose?: () => void) {
      entries.set(key, value);
      return () => {
        if (entries.get(key) !== value) return;
        entries.delete(key);
        dispose?.();
      };
    },
  };
  const spawn = () =>
    Object.assign(new EventEmitter(), { connected: true, send: vi.fn(), kill: vi.fn() });
  const children: ReturnType<typeof spawn>[] = [];
  const acquire = () =>
    acquireHooks(resources, env, () => {
      const next = spawn();
      children.push(next);
      return next as unknown as ChildProcess;
    });
  const ready = (n: number) =>
    children[n]!.emit("message", {
      type: "world-hook-ready",
      port: 17474,
      protocol: { major: 1, mode: "live" },
    });
  return { acquire, children, ready, entries };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("does not hand a reloaded plugin a dead worker's old readiness", async () => {
  const { acquire, children, ready } = harness();
  const first = acquire();
  ready(0);
  const release = await first;
  children[0]!.emit("close", 1);
  const entered = vi.fn();
  const joining = acquire().then((drop) => {
    entered();
    return drop;
  });
  await vi.advanceTimersByTimeAsync(250);
  expect(children).toHaveLength(2);
  expect(entered).not.toHaveBeenCalled();
  ready(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(entered).not.toHaveBeenCalled();
  ready(1);
  const drop = await joining;
  release();
  expect(children[1]!.send).not.toHaveBeenCalled();
  drop();
  expect(children[1]!.send).toHaveBeenCalledTimes(1);
});

it("suspends after three failed retries and lets an explicit reload start one successor", async () => {
  const { acquire, children, ready, entries } = harness();
  const first = acquire();
  ready(0);
  const obsolete = await first;
  children[0]!.emit("close", 1);
  const waiting = acquire().then(
    () => "accepted",
    (e: Error) => e.message,
  );
  for (const ms of [250, 500, 1000]) {
    await vi.advanceTimersByTimeAsync(ms);
    children.at(-1)!.emit("close", 1);
  }
  await vi.advanceTimersByTimeAsync(120000);
  expect(children).toHaveLength(4);
  expect(await waiting).toBe("hook_worker_suspended");
  const second = acquire();
  const third = acquire();
  expect(children).toHaveLength(5);
  ready(4);
  const stop = await second;
  const last = await third;
  obsolete();
  stop();
  expect(entries.size).toBe(1);
  expect(children[4]!.send).not.toHaveBeenCalled();
  last();
  expect(entries.size).toBe(0);
  expect(children[4]!.send).toHaveBeenCalledTimes(1);
});

it("requires a fresh handshake if the child exits before setup resumes", async () => {
  const { acquire, children, ready } = harness();
  const entered = vi.fn();
  const first = acquire().then((drop) => {
    entered();
    return drop;
  });
  ready(0);
  children[0]!.emit("close", 1);
  await vi.advanceTimersByTimeAsync(250);
  expect(entered).not.toHaveBeenCalled();
  ready(1);
  const release = await first;
  expect(entered).toHaveBeenCalledOnce();
  children[1]!.send.mockImplementation(() => {
    throw Error("ipc_closed");
  });
  release();
  await vi.advanceTimersByTimeAsync(3000);
  expect(children[1]!.kill).toHaveBeenCalledOnce();
});

it("rejects delayed readiness from a timed out replacement even before its process closes", async () => {
  const { acquire, children, ready } = harness();
  const first = acquire();
  ready(0);
  const release = await first;
  children[0]!.emit("close", 1);
  const entered = vi.fn();
  const pending = acquire().then((drop) => {
    entered();
    return drop;
  });
  await vi.advanceTimersByTimeAsync(20250);
  expect(children[1]!.kill).toHaveBeenCalledOnce();
  ready(1);
  await vi.advanceTimersByTimeAsync(2);
  expect(entered).not.toHaveBeenCalled();
  children[1]!.emit("close", 1);
  await vi.advanceTimersByTimeAsync(500);
  ready(2);
  const last = await pending;
  release();
  last();
});
