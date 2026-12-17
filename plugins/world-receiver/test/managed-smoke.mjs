// Start a real isolated Penguin Server and its opt-in WorldReceiver plugin.
// No installed profile or model credentials, no platform connections.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const [world, trigger] = process.argv.slice(2);
assert.ok(world && trigger, "Pass trusted World and Trigger checkouts");
const server = fileURLToPath(new URL("../../../packages/server/dist/index.js", import.meta.url));
const penguin = resolve(trigger, "packages/cli/dist/penguin.js");
const cli = resolve(world, "src/cli.mjs");
const root = await mkdtemp(join(tmpdir(), "world-host-"));
const home = join(root, "profile");
const plugin = join(root, "plugin");
const project = join(home, "projects", "default_project");
const workspace = join(root, "ws");
const secret = () => randomBytes(32).toString("hex");
const ports = [];
while (ports.length < 4) {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = String(probe.address().port);
  if (!ports.includes(port)) ports.push(port);
  await new Promise((done) => probe.close(done));
}
const [PORT, WORLD_PORT, WORLD_HOOK_PORT, spare] = ports;
const hook = {
  projectId: "default_project",
  agentId: "world_test",
  workspace,
  db: join(home, "test-hooks.db"),
};
const minimal = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  TEMP: tmpdir(),
  TMP: tmpdir(),
  HOME: home,
  USERPROFILE: home,
  PENGUIN_HOME: home,
};
const runtime = { WORLD_PORT, WORLD_TOKEN: secret() };
const auth = { WORLD_HOOK_PORT, WORLD_HOOK_TOKEN: secret() };
const env = {
  ...minimal,
  ...runtime,
  ...auth,
  PORT,
  HOST: "127.0.0.1",
  PENGUIN_WEB_DB: join(home, "web.db"),
  PENGUIN_SEED_ADMIN_PASSWORD: secret(),
  PENGUIN_WORLD_CLI: penguin,
  PENGUIN_WORLD_DEMO: "1",
  PENGUIN_WORLD_HOOK: JSON.stringify(hook),
};
const run = async (args, credentials) =>
  JSON.parse(
    (
      await promisify(execFile)(process.execPath, [cli, ...args, "--json"], {
        cwd: root,
        env: { ...minimal, ...credentials },
        windowsHide: true,
        timeout: 10000,
      })
    ).stdout,
  );
const responds = async (port) => {
  try {
    return (
      await fetch("http://127.0.0.1:" + port + "/v1/hook", {
        signal: AbortSignal.timeout(1000),
        headers: { connection: "close" },
      })
    ).status;
  } catch {
    return 0;
  }
};
let child, closed;
let events = [];
async function boot() {
  child = spawn(process.execPath, [server], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  closed = once(child, "close");
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      // Only log known diagnostics from our dedicated blank profile.
      const text = String(chunk);
      for (const line of text.split("\n"))
        if (/world-receiver|error|failed|invalid|unavailable|module not found/i.test(line)) {
          const safe = line.replace(/[\w-]{30,}/g, "<id>").slice(0, 250);
          events.push(safe);
        }
    });
  for (let i = 0; i < 240; i++) {
    if (child.exitCode !== null) break;
    if ((await responds(WORLD_HOOK_PORT)) === 403 && (await responds(WORLD_PORT))) return;
    await delay(200);
  }
  throw Error("managed startup failed: " + events.slice(-8).join("\n"));
}
async function stop() {
  if (child) {
    child.kill();
    await closed;
    child = undefined;
  }
  for (let i = 0; i < 65; i++) {
    if (!(await responds(WORLD_HOOK_PORT)) && !(await responds(WORLD_PORT))) return;
    await delay(150);
  }
  throw Error("orphaned listener");
}
try {
  await mkdir(project, { recursive: true });
  await mkdir(workspace);
  for (const name of ["dist", "package.json", "ifaces.json"])
    await cp(new URL("../" + name, import.meta.url), join(plugin, name), { recursive: true });
  await cp(resolve(world, "src"), join(plugin, "local-world"), { recursive: true });
  const entry = join(plugin, "dist", "index.js").replaceAll("\\", "/");
  await writeFile(
    join(project, ".project_config.toml"),
    "[plugins]\n" + JSON.stringify(entry) + ' = "*"\n',
  );
  await boot();
  assert.deepEqual(await run(["hook", "ls"], auth), []);
  assert.ok((await run(["ls"], runtime)).length);
  // A second manual Worker pointing at the same file but another port cannot consume.
  await assert.rejects(
    promisify(execFile)(
      process.execPath,
      [
        penguin,
        "im",
        "serve",
        "--db",
        hook.db,
        "--project-id",
        hook.projectId,
        "--agent-id",
        hook.agentId,
        "--workspace",
        hook.workspace,
        "--port",
        PORT,
      ],
      {
        env: { ...minimal, ...runtime, PENGUIN_IM_PORT: spare, PENGUIN_IM_TOKEN: secret() },
        windowsHide: true,
        cwd: root,
        timeout: 10000,
      },
    ),
    (e) => !e.killed && e.code === 1 && /hook_worker_busy/.test(e.stderr),
  );
  assert.deepEqual(await run(["hook", "ls"], auth), []);
  await stop();
  await boot();
  assert.deepEqual(await run(["hook", "ls"], auth), []);
  await stop();
  console.log(
    "PASS real server startup twice, both endpoints, duplicate Worker refused, no orphan, 0 sends",
  );
} finally {
  await stop();
  await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
}
