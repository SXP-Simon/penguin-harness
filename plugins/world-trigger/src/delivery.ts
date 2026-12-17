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

// Treat the World transport as the trusted publisher. Hashes disambiguate addresses;
// they do not authenticate a caller. Never retain message text in routing state.
export function delivery(raw: unknown) {
  const d = record(raw);
  const e = record(d.event);
  check(e.version === 1 && e.type === "message.created", "unsupported_event");
  const c = record(e.channel);
  check(
    typeof c.platform === "string" && ["qq", "telegram", "lark", "discord"].includes(c.platform),
    "invalid_platform",
  );
  check(c.kind === "private" || c.kind === "group", "invalid_kind");
  if (c.topic !== null) {
    check(c.platform === "telegram" && c.kind === "group", "invalid_topic");
    identifier(c.topic);
  }
  const key = digest([c.platform, identifier(c.bot), c.kind, identifier(c.peer), c.topic]);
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
    kind: c.kind,
    sender: identifier(e.sender),
    media: media as string[],
    self: e.self,
    mentioned: e.mentioned,
  };
}
export type Delivery = ReturnType<typeof delivery>;
