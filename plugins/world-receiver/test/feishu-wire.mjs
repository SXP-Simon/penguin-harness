// Run only in a dedicated test process. Keep the installed SDK's dispatcher,
// token handling, URL builder and request serialization. Substitute its two
// network boundaries before the built server provider imports the SDK.
import { createRequire, registerHooks } from "node:module";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { host } from "./qq-host.mjs";
import { until } from "./hook-host.mjs";

const sdkName = "@larksuiteoapi/node-sdk";
const sdk = createRequire(new URL("../../../library/messaging/package.json", import.meta.url))(
  sdkName,
);
const appId = "cli_world_offline",
  tenantKey = "tenant_offline";
let dispatcher,
  closed = false;
const requests = [];
const history = { queries: [], response: undefined };
const httpInstance = {
  async post(url) {
    assert.match(url, /tenant_access_token/);
    return { code: 0, msg: "ok", tenant_access_token: "test-only", expire: 7200 };
  },
  async request({ url, data, params, method }) {
    if (url.includes("/bot/v3/info")) return { code: 0, bot: { open_id: "ou_self" } };
    assert.match(url, /\/im\/v1\/messages/);
    if (method?.toLowerCase() === "get") {
      history.queries.push({ path: new URL(url).pathname, params });
      assert.ok(history.response, "unexpected history read");
      return history.response;
    }
    requests.push({ path: new URL(url).pathname, data, params });
    if (new URL(url).pathname.endsWith("/reactions"))
      return { code: 0, msg: "ok", data: { reaction_id: "reaction_one" } };
    return { code: 0, msg: "ok", data: { message_id: "om_ack_" + requests.length } };
  },
};
export default {
  ...sdk,
  Client: class extends sdk.Client {
    constructor(options) {
      super({ ...options, httpInstance });
    }
  },
  WSClient: class {
    constructor(options) {
      this.options = options;
    }
    async start({ eventDispatcher }) {
      dispatcher = eventDispatcher;
      this.options.onReady();
    }
    close() {
      closed = true;
    }
  },
};
const digest = (p) => createHash("sha256").update(JSON.stringify(p)).digest("hex");
const bot = "fs-" + digest(["feishu", appId, tenantKey]).slice(0, 24);
const peer = digest([bot, "group", "oc_team"]);
function topic(n) {
  const threadId = "omt_" + n;
  const key = digest(["feishu", bot, "group", peer, null, "thread", digest([peer, threadId])]);
  return {
    name: "team",
    thread: String(n),
    chatId: "oc_team",
    threadId,
    receive: "all",
    autoSession: true,
    recent: 4,
    controllers: [digest([key, "ou_user"])],
    reply: { subscription: "fs" + n, consumer: "penguin" },
    ...(n === 42
      ? {
          history: true,
          reactions: { subscription: "fs42", consumer: "penguin", choices: ["THUMBSUP"] },
        }
      : {}),
  };
}
export const fs = {
  appId,
  tenantKey,
  alias: "fs1",
  channels: [
    topic(42),
    topic(43),
    { name: "report", chatId: "oc_report", send: true, receive: "none" },
  ],
};

async function inject(n, id, text, patch = {}) {
  await dispatcher.invoke(
    {
      schema: "2.0",
      header: {
        event_id: "event_" + id,
        event_type: "im.message.receive_v1",
        app_id: appId,
        tenant_key: tenantKey,
      },
      event: {
        sender: { sender_id: { open_id: "ou_user" }, sender_type: "user" },
        message: {
          chat_type: "group",
          chat_id: "oc_team",
          message_type: "text",
          message_id: id,
          thread_id: "omt_" + n,
          content: JSON.stringify({ text: "@_user_1 " + text }),
          mentions: [{ id: { open_id: "ou_self" }, key: "@_user_1", name: "bot" }],
          ...patch,
        },
      },
    },
    { needCheck: false },
  );
}

export async function feishuHost(world, run, qq) {
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === sdkName) return { url: import.meta.url, shortCircuit: true };
      return next(specifier, context);
    },
  });
  try {
    await host(
      world,
      qq,
      async ({ call, sdk, receiver }) => {
        const legacy = [];
        const connection = await sdk.connect(
          { appId, baseDomain: "https://feishu.invalid", appSecret: "offline-only" },
          { onMessage: (e) => legacy.push(e.messageId) },
        );
        try {
          await until(async () => {
            const status = await call("status");
            return (
              (status.adapters ?? [status]).find((s) => s.mode === "feishu")?.connection === "ready"
            );
          }, 8000);
          assert.ok(dispatcher);
          await run({ call, legacy, inject, requests, receiver, history });
        } finally {
          connection.close();
        }
        assert.equal(closed, true);
      },
      fs,
    );
  } finally {
    hook.deregister();
  }
}
