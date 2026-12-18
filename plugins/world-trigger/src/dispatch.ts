import type { CliCommandContext } from "@prismshadow/penguin-core/cli";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { check, delivery, digest, identifier } from "./delivery.js";
import type { Routes } from "./routes.js";

export type Runner = NonNullable<CliCommandContext["runTextTask"]>;
type Options = {
  on: string;
  port: string;
  workspace: string;
  projectId: string;
  agentId: string;
  modelId?: string;
  provider?: string;
  wait: string;
  expectInput?: string;
  expectReply?: string;
};
export type Call = (action: string, params: object) => Promise<unknown>;

async function contact(action: string, params: object) {
  const { WORLD_TOKEN: token, WORLD_PORT: port } = process.env;
  check(
    token && /^[a-zA-Z0-9_-]{32,128}$/.test(token) && port && /^\d{1,5}$/.test(port),
    "missing_world_endpoint",
  );
  const res = await fetch("http://127.0.0.1:" + port + "/v1", {
    method: "POST",
    redirect: "error",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ action, params }),
    // Proactive output may need token renewal, a permission read and the POST.
    // Match World CLI's send deadline without extending ordinary inbox calls.
    signal: AbortSignal.timeout(action === "send" ? 30000 : 10000),
  });
  check(res.ok, action === "protocol" ? "world_protocol_unavailable" : "world_request_failed");
  return (await res.json()) as { simulated: boolean; data: unknown };
}

// A managed host can require a verified World endpoint before claiming a
// platform. A simulation can exercise lifecycle, never take live deliveries.
export async function preflight(mode: string | undefined) {
  if (mode === undefined) return;
  check(mode === "live" || mode === "demo", "invalid_world_mode");
  const required = [
    "scopes",
    "inbox.lease",
    "inbox.controls",
    "origin.reply",
    "accounts.autoSession",
  ];
  const packet = await contact("protocol", { major: 1, required });
  const data = packet.data as { major?: number; simulated?: boolean; features?: string[] };
  check(
    data?.major === 1 &&
      packet.simulated === (mode === "demo") &&
      data.simulated === packet.simulated &&
      Array.isArray(data.features) &&
      required.every((f) => data.features!.includes(f)),
    "incompatible_world_protocol",
  );
  return { major: 1, mode };
}

export async function world(action: string, params: object) {
  const packet = await contact(action, params);
  check(packet.simulated === false, "simulation_refused");
  return packet.data;
}

export async function dispatch(
  r: Routes,
  name: string,
  o: Options,
  run: Runner,
  call: Call = world,
) {
  const rule = r.list().find((b) => b.name === name);
  check(rule, "unbound");
  const { subscription, consumer, match } = rule;
  const source = { subscription, consumer };
  const port = Number(o.port),
    wait = Number(o.wait);
  check(
    Number.isInteger(port) &&
      port > 0 &&
      port <= 65535 &&
      Number.isInteger(wait) &&
      wait >= 0 &&
      wait <= 3600,
    "invalid_options",
  );
  check(Boolean(o.provider) === Boolean(o.modelId), "model_pair_required");
  const config = {
    port,
    projectId: identifier(o.projectId),
    agentId: identifier(o.agentId),
    workspace: resolve(o.workspace),
    ...(o.provider && o.modelId ? { provider: o.provider, modelId: o.modelId } : {}),
  };
  const scope = digest([config]);
  const row = (await call("ls", { on: o.on })) as {
    key: string;
    reply?: typeof source;
    media?: typeof source;
  };
  check(row.key === rule.key, "wrong_resource");
  if (rule.back === "origin")
    check(
      row.reply?.subscription === subscription && row.reply.consumer === consumer,
      "reply_not_enabled",
    );
  await call("subscriptions.create", { ...source, on: o.on, match });
  const end = Date.now() + wait * 1000;
  let packet = await call("inbox.pull", source);
  while (packet === null && Date.now() < end) {
    await delay(500);
    packet = await call("inbox.pull", source);
  }
  if (packet === null) return { action: "empty" };
  const e = delivery(packet);
  const text = (packet as { event: { text: string } }).event.text;
  check(
    e.key === rule.key && e.consumer === consumer && e.subscription === subscription,
    "wrong_source",
  );
  if (e.kind === "group" && !e.mentioned) return { action: "skip", reason: "observation_only" };
  if (e.self) return { action: "skip", reason: "self" };
  check(
    (text.trim() || e.media.length) && (o.expectInput === undefined || o.expectInput === text),
    "unexpected_input",
  );
  const input = await taskInput(
    e,
    text,
    call,
    row.media?.subscription === subscription && row.media.consumer === consumer,
  );
  const claim = r.claim(name, packet, scope, rule.revision);
  const receipt = { ...source, deliveryId: e.deliveryId };
  if (claim.action === "skip") {
    if (claim.reason === "consumed") await call("inbox.ack", receipt);
    return claim;
  }
  const result = await run({
    ...config,
    ...(claim.sessionId ? { sessionId: claim.sessionId } : {}),
    ...input,
  });
  const send = r.complete(name, e.eventId, claim.revision, scope, result.sessionId);
  if (send) {
    check(
      result.text.trim() && (o.expectReply === undefined || o.expectReply === result.text),
      "unexpected_reply",
    );
    const response = (await call("reply", {
      ...receipt,
      eventId: e.eventId,
      text: result.text,
    })) as { replied: string };
    check(response.replied === e.eventId, "wrong_receipt");
  }
  await call("inbox.ack", receipt);
  return {
    action: send ? "replied" : "completed_without_reply",
    sessionId: result.sessionId,
    eventId: e.eventId,
  };
}

export async function taskInput(
  e: ReturnType<typeof delivery>,
  text: string,
  call: Call,
  canRead: boolean,
  scope?: string,
) {
  const source = { subscription: e.subscription, consumer: e.consumer };
  const images: string[] = [];
  const attachments: {
    kind: string;
    content: string;
    transcript?: "platform_asr" | "unavailable";
    note?: string;
  }[] = [];
  if (e.media.length) {
    check(canRead, "media_not_enabled");
    const data = (await call("media.read", {
      ...source,
      deliveryId: e.deliveryId,
      eventId: e.eventId,
    })) as { eventId: string; deliveryId: string; parts: unknown[] };
    check(
      data.eventId === e.eventId &&
        data.deliveryId === e.deliveryId &&
        Array.isArray(data.parts) &&
        data.parts.length === e.media.length,
      "media_mismatch",
    );
    for (const [i, kind] of e.media.entries()) {
      const part = data.parts[i];
      check(typeof part === "string", "invalid_part");
      let content = "内容不可用，请勿猜测";
      if (part && kind === "image") {
        check(
          part.length <= 2800000 &&
            /^data:image\/(png|jpeg|webp|gif);base64,[a-zA-Z0-9+/]+={0,2}$/.test(part),
          "invalid_image",
        );
        content = "附图 " + images.push(part);
      } else if (part && (kind === "file" || kind === "voice")) {
        check(part.length <= (kind === "file" ? 32768 : 8000), "oversized_text");
        content = part;
      }
      if (kind === "voice") {
        const transcript = part.trim();
        attachments.push(
          transcript
            ? {
                kind,
                content: transcript,
                transcript: "platform_asr",
                note: "平台参考转写，可能有误。人名、时间或数字有歧义时先确认。",
              }
            : {
                kind,
                content: "内容不可用，请勿猜测",
                transcript: "unavailable",
                note: "没有可读转写，请对方补充文字。",
              },
        );
      } else {
        attachments.push({ kind, content });
      }
    }
  }

  return {
    ...(images.length ? { images } : {}),
    text:
      scope || e.kind === "group" || attachments.length
        ? JSON.stringify({
            // Display information only. Control authorization is resolved
            // from the pending event, never from a JSON field in a prompt.
            ...(scope
              ? {
                  origin: {
                    scope,
                    scopeId: e.key,
                    eventId: e.eventId,
                    kind: e.kind,
                    mentioned: e.mentioned,
                  },
                }
              : {}),
            ...(scope || e.kind === "group" ? { sender: e.sender } : {}),
            text,
            ...(attachments.length ? { attachments } : {}),
          })
        : text,
  };
}
