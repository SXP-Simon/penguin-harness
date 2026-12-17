import { afterEach, expect, test, vi } from "vitest";
import { world } from "../src/dispatch.js";
import { limits } from "../src/output-policy.js";
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
test("allow time for send preflight without retrying uncertain output or extending ordinary requests", async () => {
  vi.stubEnv("WORLD_PORT", "1234");
  vi.stubEnv("WORLD_TOKEN", "k".repeat(40));
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation(() => new AbortController().signal);
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ simulated: false, data: {} }))
    .mockResolvedValueOnce(Response.json({ error: "send_unconfirmed" }, { status: 400 }));
  vi.stubGlobal("fetch", request);
  await world("ls", { on: "qq/group" });
  await expect(world("send", { on: "qq/group" })).rejects.toThrow("world_request_failed");
  expect(timeout.mock.calls).toEqual([[10000], [30000]]);
  expect(request).toHaveBeenCalledTimes(2);
});
test("a QQ target exposing one plain send cannot turn it into origin, split or markdown output", () => {
  const row = {
    channel: { kind: "group" as const },
    actions: ["send"],
    output: { scope: { maxMessages: 1, maxChars: 1500, markdown: false } },
  };
  const p = { on: "none" as const, back: "scope" as const, observe: false };
  expect(limits(row, p)).toEqual({ maxMessages: 1, maxChars: 1500 });
  expect(() => limits(row, { ...p, split: "line" })).toThrow("single_reply_only");
  expect(() => limits(row, { ...p, emit: "each" })).toThrow("single_reply_only");
  expect(() => limits(row, { ...p, markdown: true })).toThrow("markdown_not_enabled");
  expect(() => limits(row, { ...p, on: "mention", back: "origin" })).toThrow("reply_not_enabled");
  expect(() => limits({ ...row, actions: [] }, p)).toThrow("send_not_enabled");
});
