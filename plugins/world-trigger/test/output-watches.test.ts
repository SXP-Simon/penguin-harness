import { expect, test } from "vitest";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { Worker } from "../src/worker.js";
import { Manager } from "../src/manager.js";
import { Hooks } from "../src/hooks.js";
import { controls, request } from "../src/control.js";
import type { Watch } from "../src/output.js";
import { scopeIdentity } from "../src/delivery.js";

test("output-only set/ls/rotate/rm controls the listener, with no input subscription or Task", async () => {
  const hooks = new Hooks(":memory:", "p");
  const target = { projectId: "p", agentId: "a", workspace: ".", port: 1 };
  const channel = {
    bot: "fs",
    platform: "lark",
    kind: "group",
    peer: "dev",
    topic: null,
    segments: ["thread", "42"],
  };
  const { key } = scopeIdentity(channel);
  const scope = "fs/dev/thread/42";
  const sent: string[] = [],
    seen: string[] = [];
  const mgr = new Manager(
    hooks,
    target,
    async (p) => {
      expect(p.outputOnly).toBe(true);
      return { sessionId: p.rotate ? "s3" : p.sessionId };
    },
    async (op, p: any) => {
      seen.push(op);
      if (op === "ls")
        return {
          channel,
          key,
          on: scope,
          events: [],
          actions: ["send"],
          output: { scope: { maxChars: 500, maxMessages: 3, markdown: false } },
        };
      if (op === "send") {
        sent.push(p.text);
        return { scopeId: key, sent: p.idempotencyKey };
      }
      throw Error("no inbound operation expected");
    },
  );
  const watches: Parameters<Watch>[0][] = [];
  const watch: Watch = async (args) => {
    watches.push(args);
    args.ready();
    await new Promise<void>((r) =>
      args.signal.addEventListener("abort", () => r(), { once: true }),
    );
  };
  const worker = new Worker(
    mgr,
    async () => {
      throw Error("no model expected");
    },
    undefined,
    Date.now,
    undefined,
    watch,
  );
  const admin = "z".repeat(40);
  const service = controls(worker, admin);
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  const port = (service.address() as AddressInfo).port;
  const invoke = (p: Parameters<typeof request>[0]) => request(p, port, admin);
  const spec = {
    op: "set",
    name: "daily",
    session: "s2",
    scope,
    on: "none",
    back: "scope",
    emit: "final",
  } as const;
  try {
    expect(await invoke(spec)).toMatchObject({ version: 1, listener: "watching" });
    await worker.tick();
    await worker.tick();
    expect(watches).toHaveLength(1);
    const msg = { taskId: "one", index: 1, final: false, text: "first" };
    await watches[0]!.onText(msg);
    expect(sent).toEqual([]);
    await watches[0]!.onText({ ...msg, final: true, text: "done" });
    expect(sent).toEqual(["done"]);
    expect(await invoke({ op: "ls", session: "s2" })).toMatchObject([
      { name: "daily", listener: "watching" },
    ]);
    expect(await invoke({ op: "rotate", name: "daily", version: 1 })).toMatchObject({
      version: 2,
      session: "s3",
    });
    expect(watches).toHaveLength(2);
    expect(watches[0]!.signal.aborted).toBe(true);
    await watches[0]!.onText({ ...msg, taskId: "late", final: true });
    expect(sent).toEqual(["done"]);
    await watches[1]!.onText({ ...msg, taskId: "newer", final: true, text: "fresh" });
    await invoke({ op: "rm", name: "daily", version: 2 });
    expect(watches[1]!.signal.aborted).toBe(true);
    expect(sent).toEqual(["done", "fresh"]);
    expect(seen.every((op) => op === "ls" || op === "send")).toBe(true);
  } finally {
    await worker.watches?.close();
    service.close();
    hooks.close();
  }
});
