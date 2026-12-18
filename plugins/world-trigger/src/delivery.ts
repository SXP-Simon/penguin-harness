import { createHash } from "node:crypto";

export function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error(code);
}

export function identifier(value: unknown): string {
  check(typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value), "invalid_id");
  return value;
}

export function digest(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function record(value: unknown): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value), "invalid_record");
  return value as Record<string, unknown>;
}

export function scopeIdentity(channel: unknown) {
  const c = record(channel);
  const platform = identifier(c.platform);
  check(c.kind === "private" || c.kind === "group", "invalid_kind");
  check(!("thread" in c || "thread_id" in c), "invalid_segments");
  if (c.topic !== null) {
    check(
      platform === "telegram" && c.kind === "group" && c.segments === undefined,
      "invalid_topic",
    );
    identifier(c.topic);
  }
  const segments = c.segments ?? [];
  check(
    c.segments === undefined ||
      (Array.isArray(c.segments) && c.segments.length > 0 && c.segments.length <= 32),
    "invalid_segments",
  );
  const ids = Array.from(segments as unknown[], identifier);
  const key = digest([platform, identifier(c.bot), c.kind, identifier(c.peer), c.topic, ...ids]);
  return { key, kind: c.kind, version: ids.length ? 2 : 1 };
}

// Trust only the authenticated local publisher. Validate identifiers again at
// receipt so neither a renamed alias nor an adjacent topic can redirect a turn.
export function delivery(raw: unknown) {
  const d = record(raw);
  const e = record(d.event);
  const { key, kind, version } = scopeIdentity(e.channel);
  check(e.version === version && e.type === "message.created", "unsupported_event");
  const eventId = digest([e.type, key, identifier(e.messageId)]);
  check(key === e.key && eventId === e.eventId, "source_mismatch");
  check(typeof e.self === "boolean" && typeof e.mentioned === "boolean", "missing_evidence");
  check(typeof e.text === "string" && e.text.length <= 8000, "invalid_text");
  const media = e.media ?? [];
  check(
    Array.isArray(media) &&
      media.length <= 4 &&
      media.every((k) => ["image", "voice", "file", "unsupported"].includes(k)),
    "invalid_media",
  );
  const subscription = identifier(d.subscription);
  const consumer = identifier(d.consumer);
  const deliveryId = digest([consumer, subscription, eventId]);
  check(deliveryId === d.deliveryId, "delivery_mismatch");
  return {
    subscription,
    consumer,
    deliveryId,
    eventId,
    key,
    kind,
    sender: identifier(e.sender),
    media: media as string[],
    self: e.self,
    mentioned: e.mentioned,
  };
}
export type Delivery = ReturnType<typeof delivery>;
