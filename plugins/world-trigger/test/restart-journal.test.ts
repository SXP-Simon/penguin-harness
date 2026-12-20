import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { workerLock } from "../src/lifetime.js";
import type { Worker } from "../src/worker.js";

type Stage = "received" | "creating" | "running" | "sending" | "resume";
type Report = {
  checkpoint: Stage;
  calls: { creates: number; tasks: number; replies: number; acks: number };
  status: ReturnType<Worker["recovery"]>;
  recovered?: ReturnType<Worker["recovery"]>;
};

async function run(file: string, stage: Stage) {
  const script = fileURLToPath(new URL("./interrupted-child.mjs", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", script, file, stage], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: {
      SystemRoot: process.env.SystemRoot,
      TMP: process.env.TMP,
      TEMP: process.env.TEMP,
      TMPDIR: process.env.TMPDIR,
    },
  });
  let errors = "";
  child.stderr!.setEncoding("utf8").on("data", (data) => {
    errors += data;
  });
  const closed = new Promise<number | null>((done) => child.once("close", done));
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null && !child.killed)
      child.kill("SIGKILL");
  }, 15_000);
  try {
    const report = await new Promise<Report>((resolve, reject) => {
      child.once("error", reject);
      child.once("message", resolve);
      void closed.then(() => reject(Error("premature_exit " + errors)));
    });
    expect(report.checkpoint).toBe(stage);
    if (stage !== "resume") {
      expect(() => workerLock(file)()).toThrow("hook_worker_busy");
      expect(child.kill("SIGKILL")).toBe(true);
      expect(await closed).not.toBe(0);
    } else {
      expect(await closed, errors).toBe(0);
    }
    return report;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null && !child.killed)
      child.kill("SIGKILL");
    await closed;
  }
}

test.each(["received", "creating", "running", "sending"] as const)(
  "Q11: terminate a Worker at %s, reacquire its lock and redeliver twice",
  async (stage) => {
    const dir = mkdtempSync(join(tmpdir(), "world-interrupt-"));
    const file = join(dir, "hooks.db");
    try {
      const interrupted = await run(file, stage);
      const db = readFileSync(file);
      expect(db.includes("test input")).toBe(false);
      expect(db.includes("test output")).toBe(false);
      const allocating = Number(stage === "creating");
      const claimed = Number(stage === "running" || stage === "sending");
      const sending = Number(stage === "sending");
      const recoverable = Number(stage === "received");
      expect(interrupted.calls).toEqual({
        creates: allocating,
        tasks: claimed,
        replies: sending,
        acks: 0,
      });
      expect(interrupted.status).toMatchObject({
        receipts: { received: 1, interrupted: 0 },
        tasks: { inFlight: claimed, interrupted: 0 },
        sessions: { unconfirmed: allocating },
        output: { reserved: sending, sent: 0 },
      });
      const next = await run(file, "resume");
      expect(next.recovered).toMatchObject({
        exclusive: true,
        receipts: { received: 0, interrupted: 1 },
        tasks: { inFlight: 0, interrupted: claimed },
        sessions: { pending: 0, unconfirmed: allocating },
        output: { reserved: 0, originUnconfirmed: sending, sent: 0 },
      });
      expect(next.calls).toEqual({
        creates: 0,
        tasks: recoverable,
        replies: recoverable,
        acks: allocating ? 0 : 2,
      });
      expect(next.status).toMatchObject({
        state: allocating ? "allocation_unconfirmed" : "subscribed",
        receipts: { interrupted: allocating, acknowledged: 1 - allocating },
        tasks: { completed: recoverable, interrupted: claimed, failed: 0 },
        output: { sent: recoverable, originUnconfirmed: sending },
        sessions: { pending: 0, unconfirmed: allocating },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  35_000,
);
