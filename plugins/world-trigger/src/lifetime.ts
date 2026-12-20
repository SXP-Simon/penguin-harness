import { realpathSync } from "node:fs";
import { check } from "./delivery.js";

// The worker owns the service, not the Hook store. A second terminal choosing
// another HTTP port must not race it to consume the same project's inputs.
// A separate file keeps admin reads and short Hook transactions available.
// The OS releases the SQLite lock on process death, with no stale pid recovery.
export function workerLock(db: string) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const lock = new DatabaseSync(realpathSync(db) + ".worker", { timeout: 0 });
  try {
    lock.exec("BEGIN EXCLUSIVE");
  } catch {
    lock.close();
    throw Error("hook_worker_busy");
  }
  return () => lock.close();
}

export function lifetime(parent = process): {
  signal: AbortSignal;
  ready(port: number, protocol?: { major: number; mode: string }): void;
  dispose(): void;
} {
  const managed = parent.env.PENGUIN_WORLD_MANAGED === "1";
  if (managed) check(parent.connected && parent.send, "hook_parent_required");
  const controller = new AbortController();
  const stop = () => controller.abort();
  const message = (event: unknown) => {
    if (event === "world-hook-stop") stop();
  };
  parent.once("SIGINT", stop);
  parent.once("SIGTERM", stop);
  if (managed) {
    parent.once("disconnect", stop);
    parent.on("message", message);
  }
  return {
    signal: controller.signal,
    ready(port, protocol) {
      if (!managed || controller.signal.aborted) return;
      if (!parent.connected) return stop();
      parent.send?.(
        { type: "world-hook-ready", port, ...(protocol ? { protocol } : {}) },
        (err) => {
          if (err) stop();
        },
      );
    },
    dispose() {
      stop();
      parent.off("SIGINT", stop);
      parent.off("SIGTERM", stop);
      if (managed) {
        parent.off("disconnect", stop);
        parent.off("message", message);
        if (parent.connected) parent.disconnect?.();
      }
    },
  };
}
