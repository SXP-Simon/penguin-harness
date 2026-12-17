import { Command } from "commander";
import { once } from "node:events";
import { expect, test, vi } from "vitest";
import { controls, request } from "../src/control.js";
import { registerIM } from "../src/im-commands.js";
import { Manager } from "../src/manager.js";
import { Hooks } from "../src/hooks.js";
import { Worker } from "../src/worker.js";
import { scopeIdentity } from "../src/delivery.js";

test("explicit World and Penguin credentials cannot double as Session grants", () => {
  const admin = "a".repeat(48);
  const world = "w".repeat(48);
  const api = "p".repeat(48);
  const worker = {} as Worker;
  vi.stubEnv("WORLD_TOKEN", world);
  vi.stubEnv("PENGUIN_API_TOKEN", api);
  try {
    for (const token of [world, api]) {
      expect(() => controls(worker, token)).toThrow("separate_service_tokens");
      expect(() => controls(worker, admin, { s1: token })).toThrow("invalid_grant");
    }
    expect(() => controls(worker, admin, { s1: admin })).toThrow("invalid_grant");
    expect(() => controls(worker, admin, { s1: "s".repeat(48), s2: "s".repeat(48) })).toThrow(
      "invalid_grant",
    );
    expect(() => controls(worker, admin, ["s".repeat(48)] as never)).toThrow("invalid_grant");
  } finally {
    vi.unstubAllEnvs();
  }
});

test("real CLI parser + protected operator service, reverse lookup, versioned change, remove, rotate", async () => {
  const hooks = new Hooks(":memory:", "p");
  const target = { port: 7364, agentId: "a", projectId: "p", workspace: "." };
  const lookedUp: string[] = [];
  const m = new Manager(
    hooks,
    target,
    async (p) => ({ sessionId: p.rotate ? "s3" : p.sessionId }),
    async (action, p) => {
      const on = (p as { on?: string }).on ?? "fs1/team/thread/42";
      if (action === "ls") lookedUp.push(on);
      const channel = {
        bot: "b",
        platform: "lark",
        kind: "group",
        peer: "p",
        topic: null,
        segments: [on.endsWith("42") ? "42" : "43"],
      };
      const { key } = scopeIdentity(channel);
      return action === "ls"
        ? {
            key,
            on,
            channel,
            events: ["message", "mention"],
            reply: { subscription: "sub", consumer: "reader" },
          }
        : { ...p, key, cursor: { epoch: "one", seq: 0 } };
    },
  );
  const worker = new Worker(m, async () => {
    throw Error("no task");
  });
  const token = "a".repeat(48),
    grant = "t".repeat(48);
  const server = controls(worker, token, { s1: grant });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  async function cli(args: string, key = token) {
    const output: string[] = [];
    const cmd = new Command().exitOverride();
    registerIM(cmd, { stdout: { write: (s: string) => output.push(s) } } as never, (p) =>
      request(p, port, key),
    );
    await cmd.parseAsync(["node", "im", "hook", ...args.split(" ")]);
    return JSON.parse(output.join(""));
  }
  try {
    const scope = "fs1/team/thread/42";
    const set = "set chat --scope " + scope + " --session s1";
    await expect(cli(set + " --scope-id bad")).rejects.toThrow("invalid_selection");
    await expect(cli(set + " --scope-id " + "a".repeat(64))).rejects.toThrow("scope_mismatch");
    expect(await cli("ls")).toEqual([]);
    expect(await cli(set + " --back origin")).toMatchObject({
      version: 1,
      on: "mention",
      back: "origin",
    });
    expect(
      await cli("set notes --scope " + scope + " --session s2 --on message --observe"),
    ).toMatchObject({ observe: true, back: "none" });
    expect((await cli("ls --scope " + scope)).length).toBe(2);
    expect((await cli("ls --session s2")).length).toBe(1);
    expect((await cli("ls", grant)).map((x: { name: string }) => x.name)).toEqual(["chat"]);
    expect((await cli("ls --scope " + scope, grant)).length).toBe(1);
    lookedUp.length = 0;
    expect(await cli("ls --scope fs1/team/thread/43", grant)).toEqual([]);
    expect(lookedUp).toEqual([]);
    await expect(cli("ls --session s2", grant)).rejects.toThrow("denied");
    await expect(cli("ls", "x".repeat(48))).rejects.toThrow("denied");
    await expect(cli("rotate chat --if-version 1", grant)).rejects.toThrow("denied");
    await expect(cli("rotate --current --event fake", grant)).rejects.toThrow("no_current_input");
    await expect(cli(set)).rejects.toThrow("stale_hook");
    expect(await cli(set + " --if-version 1")).toMatchObject({ version: 2 });
    expect(await cli("rotate chat --if-version 2")).toMatchObject({ version: 3, session: "s3" });
    const update = "set notes --session s4 --if-version 1";
    await expect(cli(update, grant)).rejects.toThrow("denied");
    await expect(cli("set notes --session s4")).rejects.toThrow("version_required");
    await expect(cli(update + " --on mention")).rejects.toThrow("session_change_only");
    await expect(
      request({ op: "set", name: "notes", session: "s4", version: 1, back: "none" }, port, token),
    ).rejects.toThrow("session_change_only");
    expect(await cli(update)).toMatchObject({
      version: 2,
      session: "s4",
      scope,
      observe: true,
      on: "message",
      back: "none",
    });
    await expect(cli(update)).rejects.toThrow("stale_hook");
    expect(await cli("ls --session s2")).toHaveLength(0);
    await expect(cli("rm chat --if-version 1")).rejects.toThrow("stale_hook");
    expect(await cli("rm notes --if-version 2")).toEqual({ removed: "notes", version: 2 });
    expect((await cli("ls")).length).toBe(1);
  } finally {
    server.close();
    hooks.close();
  }
});
