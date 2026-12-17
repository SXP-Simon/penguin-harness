// Use only with an isolated Penguin home, project, Agent and Sessions.
// The CLI owns a disposable database. No QQ credentials are needed here.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

export async function trace(port, session) {
  assert.match(String(port), /^[1-9][0-9]{0,4}$/);
  const res = await fetch(
    "http://localhost:" + port + "/api/sessions/" + encodeURIComponent(session) + "/messages",
    {
      redirect: "error",
      headers: { authorization: "Bearer " + process.env.PENGUIN_API_TOKEN },
      signal: AbortSignal.timeout(5000),
    },
  );
  assert.ok(res.ok, "history_unavailable");
  const { messages } = await res.json();
  return {
    tasks: messages.filter((x) => x.type === "event_msg" && x.payload.type === "task_begin").length,
    inputs: messages
      .filter((x) => x.type === "model_msg" && x.payload.role === "user")
      .map((x) => x.payload.text),
  };
}

export async function until(read, ms = 45000) {
  const end = Date.now() + ms;
  do {
    const value = await read();
    if (value) return value;
    await delay(150);
  } while (Date.now() < end);
  throw Error("hook_timeout");
}

export async function hookHost({ trigger, port, projectId, agentId, workspace, chat, study }, run) {
  assert.ok(chat && study && chat !== study);
  const cli = resolve(trigger, "packages/cli/dist/penguin.js");
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const local = String(probe.address().port);
  await new Promise((done) => probe.close(done));
  const root = await mkdtemp(join(tmpdir(), "im-smoke-"));
  const token = () => randomBytes(32).toString("hex");
  const observer = token();
  const env = {
    ...process.env,
    PENGUIN_IM_PORT: local,
    PENGUIN_IM_TOKEN: token(),
    PENGUIN_IM_GRANTS: JSON.stringify({ [study]: observer }),
  };
  delete env.PENGUIN_WORLD_QQ;
  // Local Penguin rotates its api-token on restart. A long-lived service
  // must let ServerClient read the file from this isolated data root.
  if (env.PENGUIN_HOME) delete env.PENGUIN_API_TOKEN;
  const args = [
    cli,
    "im",
    "serve",
    "--db",
    join(root, "hooks.db"),
    "--port",
    String(port),
    "--project-id",
    projectId,
    "--agent-id",
    agentId,
    "--workspace",
    resolve(workspace),
  ];
  const log = [];
  let child, closed;
  async function stop() {
    if (child) {
      child.kill();
      await closed;
      child = undefined;
    }
  }
  async function start() {
    await stop();
    child = spawn(process.execPath, args, {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    closed = once(child, "close");
    let ready = false;
    for (const [stream, receive] of [
      [
        child.stdout,
        (x) => {
          if (x.listening === Number(local)) ready = true;
        },
      ],
      [
        child.stderr,
        (x) => {
          if (x.status) log.push(x);
        },
      ],
    ]) {
      createInterface({ input: stream }).on("line", (line) => {
        try {
          receive(JSON.parse(line));
        } catch {
          /* Ignore runtime notices, never print configuration. */
        }
      });
    }
    await until(() => {
      if (child.exitCode !== null) throw Error("service_exited");
      return ready;
    }, 15000);
  }
  async function invoke(args, token = env.PENGUIN_IM_TOKEN) {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "im", "hook", ...args], {
      // A client only needs the address of the worker and its own grant.
      cwd: root,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: root,
        USERPROFILE: root,
        TEMP: root,
        TMP: root,
        PENGUIN_HOME: join(root, "client"),
        PENGUIN_IM_PORT: local,
        PENGUIN_IM_TOKEN: token,
      },
      windowsHide: true,
      timeout: 30000,
    }).catch(() => {
      throw Error("cli_failed_" + args[0] + "_" + (args[1] ?? ""));
    });
    return JSON.parse(stdout.trim().split("\n").at(-1));
  }
  async function list() {
    const res = await fetch("http://127.0.0.1:" + local + "/im/hook", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: {
        authorization: "Bearer " + env.PENGUIN_IM_TOKEN,
        "content-type": "application/json",
      },
      body: JSON.stringify({ op: "ls" }),
    });
    assert.ok(res.ok);
    return (await res.json()).result;
  }
  try {
    await start();
    await invoke([
      "set",
      "chat",
      "--scope",
      "qq1/group5",
      "--session",
      chat,
      "--on",
      "mention",
      "--back",
      "origin",
    ]);
    await invoke([
      "set",
      "study",
      "--scope",
      "qq1/group5",
      "--session",
      study,
      "--on",
      "message",
      "--observe",
    ]);
    await invoke([
      "set",
      "reference",
      "--scope",
      "qq1/group4",
      "--session",
      study,
      "--on",
      "mention",
      "--observe",
    ]);
    assert.equal((await invoke(["ls", "--scope", "qq1/group5"])).length, 2);
    const observations = () => invoke(["ls", "--messages"], observer);
    const rows = await observations();
    assert.ok(rows.length === 2 && rows.every((h) => h.observe && h.session === study));
    await assert.rejects(
      invoke(["rm", "reference", "--if-version", "1"], observer),
      /cli_failed_rm/,
    );
    const current = async () => (await list()).find((h) => h.name === "chat");
    assert.ok((await current()).session === chat);
    const restart = async () => {
      const expected = await list();
      await start();
      const actual = await list();
      assert.ok(JSON.stringify(actual) === JSON.stringify(expected));
      assert.equal(actual.length, 3);
      assert.ok(actual.every((h) => h.name === "chat" || (h.version === 1 && h.session === study)));
    };
    return await run({ invoke, observations, current, restart, log });
  } finally {
    await stop();
    await rm(root, { recursive: true, force: true });
  }
}
