// Opt-in, receive-only field probe. Run in an isolated process without another gateway.
// No platform identifiers, reply capabilities, message bodies or credentials in results.
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { host } from "./qq-host.mjs";
import { createQQTransport } from "../../../library/messaging/dist/qq-api.js";
import { withQQReceivers } from "../../../library/messaging/dist/qq-connector.js";
const { WebSocket } = createRequire(
  new URL("../../../library/messaging/package.json", import.meta.url),
)("undici");

export async function groupProbe(
  world,
  credentials,
  pairs,
  { stop = () => false, log = console.log } = {},
) {
  const { qqPeer } = await import(pathToFileURL(resolve(world, "src/qq-receiver.mjs")).href);
  const { appId } = credentials;
  const names = ["control", "experiment"];
  const labels = new Map();
  for (const [i, name] of names.entries()) {
    for (const [j, step] of ["plain", "close"].entries()) {
      const marker = pairs[i]?.[j];
      if (
        typeof marker !== "string" ||
        !marker.trim() ||
        [...labels.keys()].some((x) => x.endsWith(marker.trim()) || marker.trim().endsWith(x))
      )
        throw Error("invalid markers");
      labels.set(marker.trim(), { name, step, marker: marker.trim() });
    }
  }

  const scopes = new Map(),
    events = [],
    allowed = new Set();
  const classify = (text) =>
    typeof text === "string"
      ? [...labels].find(([marker]) => text.trim().endsWith(marker))?.[1]
      : undefined;
  let errors = 0;
  const transport = createQQTransport({
    createSocket(url) {
      const ws = new WebSocket(url);
      ws.addEventListener("message", (event) => {
        let f;
        try {
          f = JSON.parse(event.data);
        } catch {
          return;
        }
        if (f?.op !== 0) return;
        if (!["GROUP_AT_MESSAGE_CREATE", "GROUP_MESSAGE_CREATE"].includes(f.t)) return;
        const tag = classify(f.d?.content);
        if (!tag) return;
        const id = f.d.group_openid;
        const type = f.t;
        const mention = Array.isArray(f.d.mentions) && f.d.mentions.some((m) => m?.is_you === true);
        const exact = f.d.content.trim() === tag.marker;
        if (!exact && (tag.step === "plain" || !mention)) return;
        log("gateway", tag.name, tag.step, type, mention, exact ? "exact" : "prefixed");
        if (!id || typeof id !== "string" || !f.d.id || allowed.size >= 32) return;
        const peer = qqPeer(appId, "group", id);
        for (const scope of scopes.values())
          if ((scope.name === tag.name) !== (scope.peer === peer)) {
            log("scope mismatch");
            return;
          }
        scopes.set(tag.name, { name: tag.name, kind: "group", peer, receive: "all" });
        allowed.add(f.d.id);
      });
      return ws;
    },
  });
  const connection = await transport.openGateway(credentials, {
    onReady() {
      log("ready");
    },
    onError() {
      errors++;
      log("interruption");
    },
    receivesGroup: (id) => [...scopes.values()].some((s) => s.peer === qqPeer(appId, "group", id)),
    onMessage(e) {
      if (e.kind !== "group" || !allowed.delete(e.messageId)) return;
      const tag = classify(e.content);
      if (!tag || scopes.get(tag.name)?.peer !== qqPeer(appId, "group", e.openid)) return;
      log("normalized", tag.name, tag.step, e.full ? e.mentioned : true);
      const { attachments, quoted, ...safe } = e;
      if (events.length < 32) events.push({ ...safe, content: tag.marker });
    },
  });
  try {
    const deadline = Date.now() + 1800000;
    while (!stop() && Date.now() < deadline) await delay(250);
  } finally {
    connection.close();
  }
  log("closed", { errors, unmatched: allowed.size });
  if (!scopes.size) return;
  // Replay only the matched normalized events through the real host after disconnect.
  await host(world, { appId, channels: [...scopes.values()] }, async ({ receiver, call }) => {
    let h;
    const relay = withQQReceivers(
      {
        ...transport,
        openGateway: async (_, handlers) => {
          h = handlers;
          return { close() {} };
        },
      },
      [receiver],
    );
    const handle = await relay.openGateway(credentials, { onMessage() {} });
    try {
      h.onReady();
      const specs = [...scopes.keys()].map((name) => ({
        on: "qq/" + name,
        match: "message",
        subscription: name,
        consumer: "probe",
      }));
      for (const spec of specs) await call("subscriptions.create", spec);
      for (const e of events) await h.onMessage(e);
      for (const spec of specs) {
        let item;
        while ((item = await call("inbox.pull", spec))) {
          const tag = classify(item.event.text);
          if (tag?.name !== spec.subscription) throw Error("scope mismatch");
          log("world", tag.name, tag.step, item.event.mentioned);
          await call("inbox.ack", { ...spec, deliveryId: item.deliveryId });
        }
        log(
          "full observed",
          spec.subscription,
          (await call("ls", { on: spec.on })).fullEventObserved,
        );
      }
      const { rejected, queued } = await call("status");
      log("end", { rejected, queued });
    } finally {
      handle.close();
    }
  });
}
