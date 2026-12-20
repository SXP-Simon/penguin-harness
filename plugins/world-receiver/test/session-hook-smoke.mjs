// The two UI entry points use identical operations. Exercise both actual CLIs
// against an isolated Server, with no project settings, model or remote IM I/O.
import assert from "node:assert/strict";
import { labCLI } from "./lab-cli.mjs";
import { agentLab } from "./agent-lab.mjs";
import { feishuHost } from "./feishu-wire.mjs";
import { until } from "./hook-host.mjs";

const [world, trigger] = process.argv.slice(2);
await agentLab(
  world,
  trigger,
  async ({ chat, history }) => {
    await feishuHost(world, async ({ requests, inject }) => {
      const { agentId, make, session, cli, binding } = labCLI(world, trigger);
      const scope = "fs1/team/thread/42";
      const find = async (name) => (await binding("ls")).find((h) => h.name === name);
      // Start with a session, then find the topic. One input, one observer.
      const owner = await make();
      assert.ok((await session("ls")).some((r) => r.sessionId === owner));
      const topic = await cli("ls", scope);
      const adjacent = await cli("ls", "fs1/team/thread/43");
      await assert.rejects(
        binding("set", "chat", "--session", owner, "--scope", scope, "--scope-id", adjacent.key),
        /scope_mismatch/,
      );
      assert.deepEqual(await binding("ls"), []);
      const first = await binding(
        "set",
        "chat",
        "--session",
        owner,
        "--scope",
        scope,
        "--scope-id",
        topic.key,
        "--on",
        "mention",
        "--back",
        "origin",
        "--emit",
        "each",
        "--markdown",
      );
      assert.equal(first.key, topic.key);
      assert.deepEqual(
        await cli("hook", "ls", "--session", owner),
        await binding("ls", "--session", owner),
      );
      // Start with a scope, then choose a second, user-initiated session.
      const destination = await cli("ls", "fs1/report");
      assert.ok(destination.actions.includes("send"));
      const reader = await make();
      await binding(
        "set",
        "study",
        "--session",
        reader,
        "--scope",
        scope,
        "--scope-id",
        topic.key,
        "--on",
        "message",
        "--observe",
      );
      await binding(
        "set",
        "daily",
        "--session",
        reader,
        "--scope",
        destination.on,
        "--scope-id",
        destination.key,
        "--on",
        "none",
        "--back",
        "scope",
      );
      assert.deepEqual(
        (await binding("ls", "--session", reader)).map((h) => h.name),
        ["daily", "study"],
      );
      assert.deepEqual(
        (await binding("ls", "--scope", scope)).map((h) => h.name),
        ["chat", "study"],
      );
      // A target used for independent output cannot be given IM Task history.
      const move = (id, v) => binding("set", "chat", "--session", id, "--if-version", String(v));
      await assert.rejects(move(reader, 1), /separate_output_session/);
      assert.equal((await find("chat")).session, owner);
      // Select an existing Session, then change to a new one. Reject stale UI state.
      const second = await move(chat, 1);
      await assert.rejects(move(owner, 1), /stale_hook/);
      const fresh = await make();
      const third = await move(fresh, 2);
      for (const key of [
        "id",
        "key",
        "scope",
        "on",
        "back",
        "observe",
        "emit",
        "markdown",
        "split",
      ]) {
        assert.equal(second[key], first[key]);
        assert.equal(third[key], first[key]);
      }
      assert.equal(third.version, 3);
      assert.equal(third.session, fresh);
      // /new is the event-bound composition, with durable replay protection.
      await inject(42, "om_new", "/new");
      const next = await until(async () => {
        const r = await find("chat");
        return r?.version === 4 && r.session;
      }, 10000);
      await inject(42, "om_new", "/new");
      assert.notEqual(next, fresh);
      assert.equal((await find("study")).session, reader);
      assert.equal((await find("daily")).session, reader);
      assert.equal((await find("chat")).version, 4);
      const preview = await binding("ls", "--account", "fs1");
      const automatic = preview.scopes.find((r) => r.scope === adjacent.on);
      assert.equal(preview.scopes.length, 2);
      assert.equal(automatic.state, "new");
      assert.equal(preview.scopes.find((r) => r.key === topic.key).state, "fixed");
      const rule = await binding(
        "set",
        "team",
        "--scope",
        "fs1",
        "--agent",
        agentId,
        "--selection",
        preview.selection,
        "--back",
        "origin",
      );
      assert.equal(rule.version, 1);
      const state = async () =>
        (await binding("ls", "--accounts"))[0].entries.find((e) => e.key === automatic.key).state;
      assert.equal(await state(), "pending");
      await binding("set", "team", "--pause", automatic.key, "--if-version", "1");
      assert.equal(await state(), "paused");
      await assert.rejects(
        binding("set", "team", "--resume", automatic.key, "--if-version", "1"),
        /stale_hook/,
      );
      await binding("set", "team", "--resume", automatic.key, "--if-version", "2");
      assert.equal(await state(), "pending");
      await binding("rm", "team", "--if-version", "3");
      assert.deepEqual(await binding("ls", "--accounts"), []);
      assert.equal((await find("chat")).session, next);
      const visible = new Set((await session("ls")).map((r) => r.sessionId));
      assert.ok(visible.has(fresh), "old user session must remain visible");
      assert.ok(visible.has(next), "the new target must be in the same session picker");
      assert.ok(!visible.has(chat), "an archived CLI run must stay out of the picker");
      await binding("rm", "chat", "--if-version", "4");
      assert.deepEqual(
        (await binding("ls")).map((h) => h.name),
        ["daily", "study"],
      );
      for (const id of [owner, reader, chat, fresh, next]) {
        assert.ok(!(await history(id)).some((r) => r.payload?.type === "task_begin"));
      }
      assert.equal(requests.length, 0);
      console.log(
        "PASS: two CLIs, both entry points, /new, account preview, fixed priority, pause + resume, 0 model tasks or sends",
      );
    });
  },
  { offline: true },
);
