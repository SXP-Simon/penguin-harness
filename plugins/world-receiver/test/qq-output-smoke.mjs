// Real Trigger store, output routing, World HTTP and plugin. No desktop or platform network.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { host } from "./qq-host.mjs";
import { withQQReceivers } from "../../../library/messaging/dist/qq-connector.js";

const [world, trigger] = process.argv.slice(2);
assert.ok(world && trigger, "Pass trusted World and Trigger checkouts");
const load = (...parts) => import(pathToFileURL(resolve(...parts)).href);
const moduleOf = (name) => load(trigger, "plugins/world-trigger/src/" + name + ".ts");
const { qqPeer } = await load(world, "src/qq-receiver.mjs");
const { Hooks } = await moduleOf("hooks");
const { Manager } = await moduleOf("manager");
const { Output } = await moduleOf("output");
const appId = "12345";
const channels = ["view", "room"].map((name) => ({
  name,
  kind: "group",
  targetOpenid: name,
  peer: qqPeer(appId, "group", name),
  permissions: true,
  send: name === "room",
}));
await host(world, { appId, channels }, async ({ receiver, call }) => {
  const hooks = new Hooks(":memory:", "project");
  const manager = new Manager(
    hooks,
    { projectId: "project", agentId: "test", workspace: ".", port: 1 },
    async (args) => {
      assert.equal(args.outputOnly, true);
      return { sessionId: args.sessionId };
    },
  );
  const out = new Output(manager, () => {});
  let wire,
    allow = true,
    reads = 0;
  const posts = [];
  const conn = await withQQReceivers(
    {
      async openGateway(_, handlers) {
        wire = handlers;
        return { close() {} };
      },
      createClient() {
        return {
          async permissions() {
            reads++;
            return { allow };
          },
          async sendProactive(kind, id, text, live) {
            assert.ok(live());
            posts.push([kind, id, text]);
          },
        };
      },
    },
    [receiver],
  ).openGateway(
    { appId, appSecret: "offline" },
    {
      onMessage() {
        assert.fail("unexpected message");
      },
    },
  );
  try {
    wire.onReady();
    const spec = {
      name: "daily",
      session: "s4",
      scope: "qq/room",
      on: "none",
      back: "scope",
      emit: "final",
    };
    await assert.rejects(manager.set({ ...spec, scope: "qq/view" }), /send_not_enabled/);
    const key = (await call("ls", { on: spec.scope })).key;
    const binding = await manager.set(spec, key);
    const route = (taskId, final = true) =>
      out.route(binding, { taskId, index: 1, text: taskId, final }, () => true);
    assert.equal(await route("partial", false), 0);
    assert.equal(await route("first"), 1);
    assert.equal(await route("first"), 0);
    wire.onPermission({ kind: "group", openid: "room", timestamp: 1, allow: false });
    await assert.rejects(route("revoked"), /send_not_enabled/);
    assert.equal(reads, 1);
    wire.onPermission({ kind: "group", openid: "room", timestamp: 2, allow: true });
    allow = false;
    await assert.rejects(route("stale"), /world_request_failed/);
    allow = true;
    await call("permissions", { on: spec.scope, scopeId: key });
    // The Trigger persists its reservation before asking World to send.
    // Replaying this task must fail even after an operator refresh.
    await assert.rejects(route("stale"), /output_unconfirmed/);
    assert.equal(await route("restored"), 1);
    hooks.remove(binding.name, binding.version);
    assert.equal(await route("detached"), 0);
    assert.deepEqual(posts, [
      ["group", "room", "first"],
      ["group", "room", "restored"],
    ]);
    console.log(
      "PASS: output-only QQ binding, read-only denial, revocation, fresh check, no retry after denial, detach",
    );
  } finally {
    conn.close();
    hooks.close();
  }
});
