import { check } from "./delivery.js";

export type Destination = "none" | "origin" | "scope";
export type Selection = "final" | "each" | "none";
export type Presentation = { emit?: Selection; split?: "message" | "line"; markdown?: boolean };
export type OutputPlan = Presentation & {
  on: "message" | "mention" | "none";
  back: Destination;
  observe: boolean;
};
export type Limits = { maxMessages: number; maxChars: number; markdown: boolean };
export type OutputResource = {
  channel: { kind: "group" | "private" };
  output?: { origin?: Limits & { on: string[] }; scope?: Limits };
  actions?: string[];
  reply?: unknown;
};

// v1 resources have one bounded plain-text reply. The absence of a field on
// an adapter that advertises output policies is an explicit denial.
export function originAllowed(row: OutputResource, match: string) {
  if (row.output === undefined) return row.channel.kind === "private" || match === "mention";
  const modes = row.output?.origin?.on;
  return Array.isArray(modes) && modes.includes(match);
}

export function plan(p: OutputPlan) {
  const { on, back, observe } = p;
  check(on === "mention" || on === "message" || on === "none", "invalid_match");
  check(back === "none" || back === "origin" || back === "scope", "invalid_return");
  check(typeof observe === "boolean" && !(observe && back !== "none"), "invalid_observe");
  check((on === "none") === (back === "scope"), "invalid_direction");
  const { emit = back === "none" ? "none" : "final", split = "message", markdown = false } = p;
  check(emit === "none" || emit === "each" || emit === "final", "invalid_emit");
  check(split === "line" || split === "message", "invalid_split");
  check(typeof markdown === "boolean", "invalid_markdown");
  check(
    !(back === "none" && emit !== "none") && !(back === "scope" && emit === "none"),
    "invalid_emit",
  );
  check(emit !== "none" || (!markdown && split === "message"), "invalid_format");
  return { emit, split, markdown };
}

export function limits(row: OutputResource, p: OutputPlan) {
  const { emit, split, markdown } = plan(p);
  if (p.back === "none") return;
  let value: Limits | undefined;
  if (p.back === "origin") {
    check(row.reply && originAllowed(row, p.on), "reply_not_enabled");
    value =
      row.output === undefined
        ? { maxMessages: 1, maxChars: 1500, markdown: false }
        : row.output?.origin;
  } else {
    check(
      Array.isArray(row.actions) && row.actions.includes("send") && row.output?.scope,
      "send_not_enabled",
    );
    value = row.output.scope;
  }
  check(
    value &&
      Number.isSafeInteger(value.maxMessages) &&
      value.maxMessages > 0 &&
      Number.isSafeInteger(value.maxChars) &&
      value.maxChars > 0 &&
      typeof value.markdown === "boolean",
    "invalid_output_capability",
  );
  check(!markdown || value.markdown, "markdown_not_enabled");
  check(value.maxMessages > 1 || (emit !== "each" && split !== "line"), "single_reply_only");
  // Bound the number of sends from a single Task even with a permissive adapter.
  return {
    maxMessages: Math.min(32, value.maxMessages),
    maxChars: Math.min(32000, value.maxChars),
  };
}
export function parts(body: string, split: "message" | "line") {
  return (split === "line" ? body.split(/\r?\n/) : [body]).map((s) => s.trim()).filter(Boolean);
}
