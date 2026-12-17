import type { CliCommandContext } from "@prismshadow/penguin-core/cli";
import { check, digest } from "./delivery.js";
import type { Hook } from "./hooks.js";
import { limits, parts, plan } from "./output-policy.js";
import type { Manager, Input, Feed } from "./manager.js";

export type Watch = NonNullable<CliCommandContext["watchIMOutput"]>;
type Message = Parameters<Parameters<Watch>[0]["onText"]>[0];
type Origin = { event: Input; feed: Feed; check(): Promise<boolean> };
type Audit = (status: string, name: string) => void;

export class Output {
  constructor(
    private manager: Manager,
    private audit: Audit,
  ) {}

  async route(h: Hook, msg: Message, live: () => boolean, origin?: Origin, explicit = false) {
    const { emit, split, markdown } = plan(h);
    if (!explicit && (emit === "none" || (emit === "final") !== msg.final)) return 0;
    check(h.back === (origin ? "origin" : "scope") && (origin || h.on === "none"), "wrong_output");
    check(
      !origin ||
        (msg.taskId === origin.event.eventId &&
          origin.event.key === h.key &&
          origin.feed.key === h.key),
      "wrong_event",
    );
    check(
      Number.isSafeInteger(msg.index) && msg.index > 0 && msg.index <= 100000,
      "invalid_message",
    );
    const pieces = parts(msg.text, explicit ? "message" : split);
    check(pieces.length > 0 && pieces.length <= 32, "invalid_output");
    const { hooks } = this.manager;
    let sent = 0;
    for (const [i, text] of pieces.entries()) {
      if (!live() || !hooks.matches(h)) break;
      const resource = await this.manager.binding(h);
      const cap = limits(resource, h);
      check(cap, "output_disabled");
      check(
        pieces.length <= cap.maxMessages && pieces.every((s) => s.length <= cap.maxChars),
        "output_limit",
      );
      if (origin) {
        const { feed } = origin;
        check(
          resource.reply?.subscription === feed.subscription &&
            resource.reply.consumer === feed.consumer &&
            resource.events.includes(feed.match) &&
            feed.match === h.on,
          "reply_changed",
        );
        if (!(await origin.check())) break;
      }
      const part = explicit ? 0 : (msg.index - 1) * 32 + i + 1;
      if (
        !live() ||
        !hooks.matches(h) ||
        !hooks.reserveOutput(h, msg.taskId, part, cap.maxMessages, explicit)
      )
        break;
      const id = digest([h.id, h.version, msg.taskId, part]);
      const body = { text, ...(markdown ? { markdown: true } : {}) };
      if (origin) {
        const { event, feed } = origin;
        const r = (await this.manager.call("reply", {
          ...body,
          consumer: feed.consumer,
          subscription: feed.subscription,
          deliveryId: event.deliveryId,
          eventId: event.eventId,
          ...(!explicit && cap.maxMessages > 1 ? { idempotencyKey: id } : {}),
        })) as { replied: string };
        check(r?.replied === event.eventId, "wrong_receipt");
      } else {
        const r = (await this.manager.call("send", {
          ...body,
          on: resource.on,
          scopeId: h.key,
          idempotencyKey: id,
        })) as { sent: string; scopeId: string };
        check(r?.sent === id && r.scopeId === h.key, "wrong_receipt");
      }
      hooks.confirmOutput(h, msg.taskId, part);
      sent++;
      this.audit(origin ? "replied" : "sent", h.name);
    }
    return sent;
  }
}
