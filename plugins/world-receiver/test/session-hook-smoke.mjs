// The two UI entry points use identical operations. Exercise both actual CLIs
// against an isolated Server, with no project settings, model or remote IM I/O.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { agentLab } from "./agent-lab.mjs";
import { feishuHost } from "./feishu-wire.mjs";
import { until } from "./hook-host.mjs";

const [world, trigger] = process.argv.slice(2);
await agentLab(
  world,
  trigger,
  async ({ chat, history }) => {
    await feishuHost(world, async ({ requests, inject }) => {
      const {
        PENGUIN_HOME,
        PENGUIN_WORLD_HOOK,
        WORLD_PORT,
        WORLD_TOKEN,
        WORLD_HOOK_PORT,
        WORLD_HOOK_TOKEN,
        PORT,
      } = process.env;
      const { projectId, agentId, workspace } = JSON.parse(PENGUIN_WORLD_HOOK);
      const exec = async (path, args, env) => {
        const { stdout } = await promisify(execFile)(process.execPath, [path, ...args, "--json"], {
          windowsHide: true,
          cwd: workspace,
          timeout: 18000,
          env: {
            SystemRoot: process.env.SystemRoot,
            PATH: process.env.PATH,
            TEMP: tmpdir(),
            TMP: tmpdir(),
            USERPROFILE: PENGUIN_HOME,
            HOME: PENGUIN_HOME,
            ...env,
          },
        });
        return JSON.parse(stdout);
      };
      const session = (...args) =>
        exec(
          resolve(trigger, "packages/cli/dist/penguin.js"),
          [
            "session",
            ...args,
            "--server",
            "http://localhost:" + PORT,
            "--project-id",
            projectId,
            "--agent-id",
            agentId,
          ],
          { PENGUIN_HOME },
        );
      const cli = (...args) =>
        exec(
          resolve(world, "src/cli.mjs"),
          args,
          ["binding", "hook"].includes(args[0])
            ? { WORLD_HOOK_PORT, WORLD_HOOK_TOKEN }
            : { WORLD_PORT, WORLD_TOKEN },
        );
      const binding = (...args) => cli("binding", ...args);
      const make = async () =>
        (await session("create", "--approve", "always-ask", "--workspace", workspace)).sessionId;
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
        "PASS: two CLIs, both entry points, existing + new session, stale edit and cross-context refused, /new once, 0 model tasks or sends",
      );
    });
  },
  { offline: true },
);
