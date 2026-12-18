// Development host. Load a built transport and plugin with the actual host tables.
// Call from a dedicated process; no desktop profile is needed.
import { bootModules, moduleDefOf } from "@prismshadow/penguin-core/kernel";
import { readPluginTable } from "@prismshadow/penguin-core";
import { HotResources } from "../../../packages/hmr/src/resources.ts";
import { FeishuSdkProvider } from "../../../library/messaging/dist/feishu-connector.js";
import { QQTransportProvider } from "../../../library/messaging/dist/qq-connector.js";
import { TelegramTransportProvider } from "../../../library/messaging/dist/telegram-connector.js";
import { randomBytes } from "node:crypto";
import { pluginFixture } from "./plugin-fixture.mjs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { createServer } from "node:net";
import assert from "node:assert/strict";

export async function host(world, config, run, feishuConfig) {
  const root = await mkdtemp(join(tmpdir(), "receiver-qq-"));
  const resources = new HotResources();
  let tree;
  const saved = { ...process.env };
  try {
    const pluginRoot = await pluginFixture(root, world);
    const probe = createServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const port = probe.address().port;
    probe.close();
    delete process.env.PENGUIN_WORLD_DEMO;
    process.env.WORLD_PORT = String(port);
    process.env.WORLD_TOKEN = randomBytes(32).toString("hex");
    for (const [k, v] of [
      ["PENGUIN_WORLD_QQ", config],
      ["PENGUIN_WORLD_FEISHU", feishuConfig],
    ]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = JSON.stringify(v);
    }
    const table = readPluginTable(pluginRoot);
    const platform = JSON.parse(
      await readFile(new URL("../../../packages/server/src/ifaces.json", import.meta.url), "utf8"),
    );
    const plugin = (await import(pathToFileURL(join(pluginRoot, "dist/index.js")).href)).default;
    const manifests = { ...platform.modules, ...table.manifests };
    const ifaces = {
      ifaces: { ...platform.ifaces, ...table.ifaces.ifaces },
      types: { ...platform.types, ...table.ifaces.types },
    };
    const published = {
      ifaces: {
        PluginLibraryModule: {
          library: platform.ifaces["@prismshadow/penguin-server#PluginLibrary"],
        },
      },
      values: {},
    };
    tree = await bootModules(
      {
        manifest: {
          name: "QQHost",
          requires: {},
          provides: {},
          contributes: {},
          children: [
            "QQTransportProvider",
            "FeishuSdkProvider",
            "TelegramTransportProvider",
            "WorldReceiver",
          ],
        },
        create: () => ({ api: {} }),
        children: [
          QQTransportProvider,
          FeishuSdkProvider,
          TelegramTransportProvider,
          plugin.modules[0],
        ].map((c) => moduleDefOf(c, { manifests })),
      },
      { resources, ifaces, published },
    );
    const receiver = tree.api("WorldReceiver", "WorldReceiver").receiver;
    const feishu = tree.api("WorldReceiver", "WorldReceiver").feishu;
    if (config) assert.ok(receiver.accepts(config.appId), "receiver disabled");
    if (feishuConfig) assert.ok(feishu.accepts(feishuConfig.appId), "feishu disabled");
    const { transport } = tree.api("QQTransportProvider", "qqTransport");
    const call = async (action, params = {}) => {
      const r = await fetch("http://127.0.0.1:" + port + "/v1", {
        method: "POST",
        headers: {
          authorization: "Bearer " + process.env.WORLD_TOKEN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ action, params }),
        signal: AbortSignal.timeout(5000),
      });
      const packet = await r.json();
      if (!r.ok) throw Error(packet.error);
      assert.equal(packet.simulated, false);
      return packet.data;
    };
    const { sdk } = tree.api("FeishuSdkProvider", "feishuSdk");
    await run({ receiver, transport, call, feishu, sdk });
  } finally {
    tree?.dispose();
    resources.disposeAll();
    for (const key of [
      "PENGUIN_WORLD_DEMO",
      "PENGUIN_WORLD_QQ",
      "PENGUIN_WORLD_FEISHU",
      "WORLD_PORT",
      "WORLD_TOKEN",
    ]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await rm(root, { recursive: true, force: true });
  }
}
