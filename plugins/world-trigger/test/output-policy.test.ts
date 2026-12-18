import { expect, test } from "vitest";
import { plan, limits, parts, type OutputPlan } from "../src/output-policy.js";

const chat: OutputPlan = { on: "mention", back: "origin", observe: false };
const send: OutputPlan = { on: "none", back: "scope", observe: false };
const base = { channel: { kind: "group" as const }, reply: {} };
const one = { maxMessages: 1, maxChars: 1500, markdown: false };
const many = { maxMessages: 8, maxChars: 1000, markdown: true };
const qq = { ...base, output: { origin: { on: ["mention"], ...one } } };
const thread = {
  ...base,
  actions: ["send", "reply"],
  output: { origin: { on: ["message"], ...many }, scope: many },
};

test("input, delivery and presentation are separate choices", () => {
  expect(plan(chat)).toEqual({ emit: "final", split: "message", markdown: false });
  expect(plan({ ...chat, observe: true, back: "none" }).emit).toBe("none");
  expect(plan({ ...chat, emit: "none" }).emit).toBe("none");
  for (const override of [
    { observe: true },
    { on: "none" },
    { back: "scope" },
    { back: "none", emit: "each" },
    { emit: "none", split: "line" },
    { markdown: "true" },
    { split: null },
    { emit: "delta" },
  ])
    expect(() => plan({ ...chat, ...override } as OutputPlan)).toThrow();
  expect(() => plan({ ...send, emit: "none" })).toThrow();
  expect(parts(" 一行\r\n \n 二行 ", "line")).toEqual(["一行", "二行"]);
  expect(parts(" 一行\n二行 ", "message")).toEqual(["一行\n二行"]);
});
test("legacy and single-use scopes cannot be promoted to active or multi-message senders", () => {
  for (const row of [base, qq]) {
    expect(limits(row, chat)?.maxMessages).toBe(1);
    expect(() => limits(row, send)).toThrow("send_not_enabled");
    expect(() => limits(row, { ...chat, on: "message" })).toThrow("reply_not_enabled");
    expect(() => limits(row, { ...chat, emit: "each" })).toThrow("single_reply_only");
    expect(() => limits(row, { ...chat, split: "line" })).toThrow("single_reply_only");
    expect(() => limits(row, { ...chat, markdown: true })).toThrow("markdown_not_enabled");
  }
  expect(() => limits({ ...base, output: {} }, chat)).toThrow("reply_not_enabled");
  expect(() => limits({ ...thread, actions: ["reply"] }, send)).toThrow("send_not_enabled");
  expect(() => limits({ ...thread, output: { scope: { ...many, maxChars: 0 } } }, send)).toThrow(
    "invalid_output_capability",
  );
  expect(
    limits(thread, { ...chat, on: "message", emit: "each", split: "line", markdown: true }),
  ).toEqual({ maxMessages: 8, maxChars: 1000 });
  expect(limits(thread, send)?.maxMessages).toBe(8);
  expect(() => limits(thread, chat)).toThrow("reply_not_enabled");
});
