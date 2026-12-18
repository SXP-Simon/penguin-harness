import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { Hooks } from "../src/hooks.js";
import { lifetime, workerLock } from "../src/lifetime.js";

test("changing the port never allows a second worker to take the same database", () => {
  const root = mkdtempSync(join(tmpdir(), "hook-host-"));
  const file = join(root, "hooks.db");
  const hooks = new Hooks(file, "project");
  try {
    const release = workerLock(file);
    try {
      expect(() => workerLock(file)).toThrow("hook_worker_busy");
      expect(hooks.list()).toEqual([]);
    } finally {
      release();
    }
    workerLock(file)();
  } finally {
    hooks.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a managed worker follows its own host and removes listeners", () => {
  for (const reason of ["disconnect", "stop"]) {
    const parent = Object.assign(new EventEmitter(), {
      env: { PENGUIN_WORLD_MANAGED: "1" },
      connected: true,
      send: vi.fn(),
      disconnect: vi.fn(),
    });
    const live = lifetime(parent as unknown as NodeJS.Process);
    live.ready(8089);
    expect(parent.send.mock.calls[0]?.[0]).toEqual({ type: "world-hook-ready", port: 8089 });
    parent.emit("message", "other");
    expect(live.signal.aborted).toBe(false);
    if (reason === "stop") parent.emit("message", "world-hook-stop");
    else parent.emit("disconnect");
    expect(live.signal.aborted).toBe(true);
    live.dispose();
    expect(parent.eventNames()).toEqual([]);
  }
  expect(() =>
    lifetime({ env: { PENGUIN_WORLD_MANAGED: "1" } } as unknown as NodeJS.Process),
  ).toThrow("hook_parent_required");
});
