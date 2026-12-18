// Run after build. No Penguin profile, platform credentials or public network.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { readPluginTable } from "@prismshadow/penguin-core";
import { bootModules, moduleDefOf } from "@prismshadow/penguin-core/kernel";
import { HotResources } from "../../../packages/hmr/src/resources.ts";

const root = await mkdtemp(join(tmpdir(), "world-receiver-"));
const resources = new HotResources();
const world = process.argv[2] && resolve(process.argv[2], "src");
let watcher;
try {
  for (const entry of ["dist", "ifaces.json", "package.json"]) {
    await cp(new URL("../" + entry, import.meta.url), join(root, entry), { recursive: true });
  }
  if (world) {
    await cp(world, join(root, "local-world"), { recursive: true });
  } else {
    await writeFile(
      join(root, "stub.mjs"),
      `import { createServer } from 'node:http'
      export function negotiate(q) { return {major:q.major,features:q.required} }
      export function server() { return createServer((_, r) => r.end("demo")) }`,
    );
    await cp(join(root, "stub.mjs"), join(root, "local-world/runtime.mjs"));
  }
  const portProbe = createServer();
  portProbe.listen(0, "127.0.0.1");
  await once(portProbe, "listening");
  const port = portProbe.address().port;
  portProbe.close();
  process.env.PENGUIN_WORLD_DEMO = "1";
  delete process.env.PENGUIN_WORLD_QQ;
  process.env.WORLD_TOKEN = randomBytes(32).toString("hex");
  process.env.WORLD_PORT = String(port);

  const table = readPluginTable(root);
  const { default: plugin } = await import(pathToFileURL(join(root, "dist/index.js")).href);
  assert.deepEqual(table.plugin.modules, ["WorldReceiver"]);
  const def = moduleDefOf(plugin.modules[0], { manifests: table.manifests });
  // This small test host publishes only the catalog slot used by the module.
  // Enforce opt-in on both new and existing projects in the generated table.
  const cards = {
    data: {
      title: "string",
      titleZh: "string",
      descriptionZh: "string",
      shortDescription: "string",
      shortDescriptionZh: "string",
      category: "string",
      preinstall: "false",
      preinstallExistingProjects: "false",
    },
  };
  const published = {
    ifaces: {
      PluginLibraryModule: { library: { methods: {}, slots: { cards } } },
      QQTransportProvider: {
        qqTransport: { methods: {}, slots: { receivers: { data: { version: "1" }, code: {} } } },
      },
      FeishuSdkProvider: {
        feishuSdk: { methods: {}, slots: { receivers: { data: { version: "1" }, code: {} } } },
      },
      TelegramTransportProvider: {
        telegramTransport: {
          methods: {},
          slots: { receivers: { data: { version: "1" }, code: {} } },
        },
      },
    },
    values: {},
  };
  const boot = () => bootModules(def, { resources, ifaces: table.ifaces, published });
  const first = await boot();
  const url = "http://127.0.0.1:" + port + "/v1";
  const get = () =>
    fetch(url, { headers: { connection: "close" }, signal: AbortSignal.timeout(2000) });
  assert.equal((await get()).status, world ? 403 : 200);
  const second = await boot();
  first.dispose();
  if (world) {
    const entry = join(world, "cli.mjs");
    const cli = async (...args) => {
      const { stdout } = await promisify(execFile)(process.execPath, [entry, ...args, "--json"], {
        windowsHide: true,
        timeout: 10000,
      });
      return JSON.parse(stdout);
    };
    const sub = await cli(
      "subscriptions",
      "create",
      "ask",
      "--on",
      "qq1/dev",
      "--event",
      "mention",
      "--consumer",
      "agent",
    );
    watcher = spawn(
      process.execPath,
      [entry, "watch", "qq1/dev", "--event", "mention", "--once", "--json"],
      { windowsHide: true },
    );
    const exit = once(watcher, "close", { signal: AbortSignal.timeout(15000) });
    let line = "";
    watcher.stdout.setEncoding("utf8").on("data", (chunk) => (line += chunk));
    const [ready] = await once(watcher.stderr, "data", { signal: AbortSignal.timeout(8000) });
    assert.equal(JSON.parse(ready).watching, "qq1/dev");
    const inject = (address) =>
      cli(
        "demo",
        "inject",
        address,
        "--mention",
        "--id",
        "same",
        "--sender",
        "demo",
        "--text",
        "hello",
      );
    assert.equal((await inject("qq1/me")).status, "no_new_delivery");
    assert.equal((await inject("qq1/dev")).count, 2);
    assert.equal((await exit)[0], 0);
    const event = JSON.parse(line);
    assert.equal(event.key, sub.key);
    assert.equal((await inject("qq1/dev")).status, "no_new_delivery");
    const packet = await cli("inbox", "pull", "ask", "--consumer", "agent");
    assert.deepEqual({ ...packet.event, scope: "qq1/dev", scopeId: sub.key }, event);
    assert.equal((await cli("ls", "--event", event.eventId)).reply, "allowed");
    assert.equal((await cli("call", "reply", "--event", event.eventId, "--dry-run")).on, "qq1/dev");
    assert.equal((await cli("call", "send", "qq1/dev", "--dry-run")).action, "blocked");
    if (process.argv[3]) {
      const env = { ...process.env, PENGUIN_HOME: join(root, "home") };
      delete env.WORLD_TOKEN;
      delete env.WORLD_PORT;
      delete env.PENGUIN_WORLD_DEMO;
      const script = resolve(process.argv[3]);
      const trigger = (...args) =>
        JSON.parse(
          execFileSync(
            process.execPath,
            [script, "trigger", ...args, "--db", join(root, "simulation.db")],
            {
              cwd: root,
              env,
              input: args[0] === "plan" ? JSON.stringify(packet) : "",
              encoding: "utf8",
              windowsHide: true,
              timeout: 15000,
            },
          ),
        );
      trigger(
        "set",
        "dev",
        "--on",
        sub.key,
        "--event",
        "mention",
        "--subscription",
        "ask",
        "--consumer",
        "agent",
        "--to",
        "s1",
        "--back",
        "origin",
      );
      assert.equal(trigger("plan", "dev").session, "s1");
      assert.equal(trigger("plan", "dev").reason, "duplicate");
      assert.equal(trigger("preview", packet.deliveryId).action, "check_world_reply");
      trigger("move", "dev", "--from", "s1", "--to", "s2", "--if-version", "1");
      assert.equal(trigger("preview", packet.deliveryId).reason, "stale_binding");
      console.log("Trigger passed: plan once and reject stale result after rebind");
    }
    await cli("inbox", "ack", "ask", packet.deliveryId, "--consumer", "agent");
    console.log("World CLI passed: watch + independent delivery, origin-only reply, blocked send");
  } else {
    assert.equal(await (await get()).text(), "demo");
  }
  second.dispose();
  await assert.rejects(get(), (e) => e.cause?.code === "ECONNREFUSED");
  const restarted = await boot();
  assert.equal((await get()).status, world ? 403 : 200);
  restarted.dispose();
  console.log("Kernel passed: two boots, final unload, same-port restart");
} finally {
  watcher?.kill();
  resources.disposeAll();
  await rm(root, { recursive: true, force: true });
}
