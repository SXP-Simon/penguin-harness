// One disposable test run. Supply a trusted, normalized QQ gateway stream
// and a client with retries disabled. Nothing here dials or opens a client.
import { createHash, createHmac, randomBytes } from "node:crypto";

function requireAllowed(value) {
  if (!value) throw Error("field_denied");
}
const id = (s) => typeof s === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(s);
const fields = new Set([
  "original",
  "kind",
  "openid",
  "messageId",
  "senderOpenid",
  "content",
  "full",
  "mentioned",
]);

export function qqFieldWire({ observer, client, targets, media = [] }) {
  // Never keep a transcript, raw allowlist, or raw event journal.
  const secret = randomBytes(32);
  const key = (...parts) =>
    createHmac("sha256", secret).update(JSON.stringify(parts)).digest("hex");
  const peers = new Map(),
    rules = new Map(),
    seen = new Set(),
    uploads = new Set();
  let closed = false,
    ready = false,
    epoch = 0;
  const peer = (kind, openid) =>
    (kind === "group" || kind === "c2c") && id(openid) && peers.get(key(kind, openid));
  for (const { kind, openid, senders } of targets) {
    requireAllowed((kind === "group" || kind === "c2c") && id(openid) && !peer(kind, openid));
    requireAllowed(Array.isArray(senders) && senders.length > 0);
    const allowed = new Set();
    for (const sender of senders) {
      requireAllowed(id(sender) && (kind === "group" || sender === openid));
      allowed.add(key(sender));
    }
    peers.set(key(kind, openid), { allowed, revision: 0 });
  }
  for (const { kind, openid, type, name, sha256 } of media) {
    requireAllowed(peer(kind, openid) && ["image", "file", "voice"].includes(type));
    requireAllowed(typeof name === "string" && name.trim() && /^[a-f0-9]{64}$/.test(sha256));
    const grant = key(kind, openid, type, name, sha256);
    requireAllowed(!uploads.has(grant));
    uploads.add(grant);
  }

  function allow({ kind, openid, senderOpenid, text, reply }) {
    requireAllowed(
      !closed && id(senderOpenid) && peer(kind, openid)?.allowed.has(key(senderOpenid)),
    );
    requireAllowed(typeof text === "string" && text.trim() === text && text.length > 0);
    if (/^\/(?:pair|confirm)(?:\s|$)/i.test(text))
      requireAllowed(
        /^\/(?:pair|confirm) [a-f0-9]{24}$/.test(text) &&
          (kind === "c2c" || !text.startsWith("/confirm")),
      );
    const marker = key(kind, openid, senderOpenid, text);
    requireAllowed(!rules.has(marker));
    let grant;
    if (reply !== undefined) {
      if (typeof reply === "string") {
        requireAllowed(reply.trim() && reply.length <= 1500);
        grant = { expected: key(reply) };
      } else {
        const { confirmPrefix, onConfirm } = reply;
        requireAllowed(
          kind === "c2c" &&
            typeof confirmPrefix === "string" &&
            confirmPrefix.endsWith("请在 5 分钟内于本私聊直接发送 /confirm ") &&
            typeof onConfirm === "function",
        );
        grant = { expected: key(confirmPrefix), onConfirm };
      }
    }
    rules.set(marker, { grant });
  }

  // Capture only the return address for a permitted reply. Any attempt,
  // including a wrong body or a lost acknowledgement, consumes the grant.
  function replyOnce({ kind, openid, messageId }, grant, until) {
    const started = epoch;
    let address = grant && { kind, openid, msgId: messageId, msgSeq: 1 };
    return async (content) => {
      const target = address;
      address = undefined;
      requireAllowed(target && ready && epoch === started && Date.now() < until);
      requireAllowed(typeof content === "string" && content.length <= 1500);
      const code = grant.onConfirm ? content.slice(-24) : "";
      if (grant.onConfirm) requireAllowed(/^[a-f0-9]{24}$/.test(code));
      requireAllowed(key(content.slice(0, content.length - code.length)) === grant.expected);
      try {
        await client.sendMessage({ ...target, content });
      } catch {
        throw Error("send_unconfirmed");
      }
      if (grant.onConfirm && ready && epoch === started) await grant.onConfirm(code);
    };
  }

  // Remember a scoped ID on first sight, including outside an operator step.
  // A later allow() must not turn an earlier rejection into a fresh command.
  function firstDelivery(event) {
    if (closed || !event) return false;
    const { kind, openid, messageId } = event;
    if (
      !peer(kind, openid) ||
      typeof messageId !== "string" ||
      !messageId.trim() ||
      messageId.length > 1024
    )
      return false;
    const delivery = key(kind, openid, messageId);
    if (seen.has(delivery)) return false;
    seen.add(delivery);
    return true;
  }

  // Capture at arrival. Dispatch only after the operator confirms posting;
  // neither the connection generation nor the reply deadline can be renewed.
  function capture(event) {
    if (
      !firstDelivery(event) ||
      !ready ||
      event.original !== true ||
      Object.keys(event).some((k) => !fields.has(k))
    )
      return;
    const { kind, openid, senderOpenid, content } = event;
    if (
      !id(senderOpenid) ||
      !peer(kind, openid).allowed.has(key(senderOpenid)) ||
      typeof content !== "string"
    )
      return;
    if (
      (event.full !== undefined || event.mentioned !== undefined) &&
      (kind !== "group" || event.full !== true || event.mentioned !== true)
    )
      return;
    const marker = key(kind, openid, senderOpenid, content);
    const rule = rules.get(marker);
    if (!rule) return;
    const input = Object.freeze({ ...event });
    const started = epoch,
      until = Date.now() + 60000;
    return () => {
      if (!ready || epoch !== started || Date.now() >= until || rules.get(marker) !== rule) return;
      rules.set(marker, null);
      if (input.full && !handlers.receivesGroup(openid, true)) return;
      if (observer.owns(input)) observer.onOwned(input, replyOnce(input, rule.grant, until));
    };
  }

  function access(started) {
    const live = () => ready && started === epoch;
    return {
      async permissions(kind, openid) {
        requireAllowed(live() && peer(kind, openid));
        return client.permissions(kind, openid);
      },
      async sendProactive() {
        throw Error("send_denied");
      },
      async prepareMedia(kind, openid, media, current) {
        const p = peer(kind, openid);
        requireAllowed(p && live() && current() && Buffer.isBuffer(media.data));
        const { kind: type, name } = media;
        requireAllowed(typeof name === "string" && typeof type === "string");
        const data = Buffer.from(media.data);
        const sha256 = createHash("sha256").update(data).digest("hex");
        requireAllowed(uploads.delete(key(kind, openid, type, name, sha256)));
        const revision = p.revision;
        const valid = () => live() && revision === p.revision;
        const upload = () => valid() && current();
        const commit = await client.prepareMedia(kind, openid, { kind: type, name, data }, upload);
        requireAllowed(upload());
        // Receiver supplies a fresh permission guard after the upload.
        let used = false;
        return async (fresh) => {
          requireAllowed(!used);
          used = true;
          const allowed = () => valid() && fresh();
          requireAllowed(allowed());
          await commit(allowed);
        };
      },
    };
  }

  const handlers = {
    onReady() {
      if (closed) return;
      ready = true;
      epoch++;
      observer.onReady();
      observer.onAccess?.(access(epoch));
    },
    onError() {
      if (closed) return;
      ready = false;
      epoch++;
      observer.onError();
    },
    receivesGroup(openid, mentioned) {
      return !!(
        ready &&
        mentioned === true &&
        peer("group", openid) &&
        observer.receivesGroup(openid, true)
      );
    },
    onPermission(change) {
      const p = peer(change.kind, change.openid);
      if (!ready || !p) return;
      p.revision++;
      observer.onPermission?.(change);
    },
    onMessage(event) {
      capture(event)?.();
    },
  };
  return {
    handlers,
    allow,
    capture,
    firstDelivery,
    close() {
      closed = true;
      ready = false;
      epoch++;
      for (const table of [peers, rules, seen, uploads]) table.clear();
      secret.fill(0);
    },
  };
}
