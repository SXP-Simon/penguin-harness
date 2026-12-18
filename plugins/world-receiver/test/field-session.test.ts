import { expect, it, vi } from "vitest";
// @ts-expect-error The standalone lab has no declaration file.
import * as lab from "./field-session.mjs";
const {
  fieldTargets,
  fieldSession,
  fieldPreview,
  plainMatch,
  fieldStep,
  observePlain,
  checkRotation,
} = lab;

const a = { openid: "one", senderOpenid: "first" };
const b = { openid: "two", senderOpenid: "second" };
const dm = { openid: "one", senderOpenid: "one" };

it("does not dispatch early arrivals before posting or on a missing acknowledgement", async () => {
  const turn = fieldStep("live");
  const deliver = vi.fn();
  turn.offer(deliver);
  await turn.dispatch();
  expect(deliver).not.toHaveBeenCalled();
  for (const result of [undefined, {}, { posted: false }, { posted: 1 }])
    expect(() => turn.confirm(result)).toThrow();
  await turn.dispatch();
  expect(deliver).not.toHaveBeenCalled();
  turn.confirm({ posted: true });
  await turn.dispatch();
  await turn.dispatch();
  expect(deliver).toHaveBeenCalledOnce();
});

it("posting alone never substitutes for the matching inbound event", async () => {
  const turn = fieldStep("live");
  const deliver = vi.fn();
  turn.confirm({ posted: true });
  await turn.dispatch();
  expect(deliver).not.toHaveBeenCalled();
  turn.offer(deliver);
  turn.offer(() => {
    throw Error("unexpected second candidate");
  });
  await turn.dispatch();
  expect(deliver).toHaveBeenCalledOnce();
});

it.each([undefined, true, false])(
  "needs an explicit negative pending reply flag (%s)",
  async (replyAvailable) => {
    const actions: string[] = [];
    const call = async (name: string) => {
      actions.push(name);
      if (name === "inbox.pending")
        return [{ deliveryId: "one", event: { mentioned: false, text: "B00" }, replyAvailable }];
      if (name === "inbox.ack") return { acknowledged: "one" };
      return {};
    };
    const result = observePlain(call, () => actions.push("deliver"), "B00");
    if (replyAvailable === false) await result;
    else await expect(result).rejects.toThrow();
    expect(actions).toEqual([
      "subscriptions.create",
      "deliver",
      "inbox.pending",
      ...(replyAvailable === false ? ["inbox.ack"] : []),
      "subscriptions.release",
    ]);
  },
);

it("requires one new rotation and preserves both untouched bindings", () => {
  const first = { a: { session: "oldA" }, b: { session: "oldB" }, dm: { session: "chat" } };
  const shared = {
    a: { session: "joint", version: 2 },
    b: { session: "joint", version: 2 },
    dm: { session: "chat", version: 1 },
  };
  const changed = { session: "fresh", version: 3, activity: { counts: { rotated: 1 } } };
  const split = { ...shared, a: changed };
  checkRotation(first, shared, split, "study");
  for (const patch of [
    ...["chat", "oldA", "oldB", "joint", "study"].map((session) => ({
      a: { ...changed, session },
    })),
    { a: { ...changed, activity: { counts: { rotated: 2 } } } },
    { dm: { ...split.dm, version: 2 } },
    { b: { ...split.b, version: 3 } },
  ])
    expect(() => checkRotation(first, shared, { ...split, ...patch }, "study")).toThrow();
});

it("keeps the DM distinct from a group, even with identical openids", () => {
  const targets = fieldTargets({ a, b, dm });
  expect(targets.dm).toEqual({ kind: "c2c", ...dm });
  expect(targets.a).toEqual({ kind: "group", ...a });
  expect(() => fieldTargets({ a, b: a, dm })).toThrow();
  expect(() => fieldTargets({ a, b, dm: a })).toThrow();
});

it("never opens a gateway when the run lacks explicit mode or has been cancelled", async () => {
  const dial = vi.fn();
  const base = {
    targets: { a, b, dm },
    op: vi.fn(),
    dial,
    appId: "42",
    client: { permissions: vi.fn(), sendMessage: vi.fn(), prepareMedia: vi.fn() },
  };
  await expect(fieldSession(base)).rejects.toThrow("field_check_failed");
  await expect(
    fieldSession({ ...base, mode: "mock", signal: AbortSignal.abort() }),
  ).rejects.toThrow("field_check_failed");
  expect(dial).not.toHaveBeenCalled();
  expect(base.op).not.toHaveBeenCalled();
});

it("observes only a bare normalized control in the selected group", () => {
  const event = {
    ...b,
    kind: "group",
    full: true,
    mentioned: false,
    messageId: "m",
    content: "B00",
  };
  expect(plainMatch(event, b, "B00")).toBe(true);
  expect(plainMatch(event, a, "B00")).toBe(false);
  for (const patch of [
    { content: " B00" },
    { content: "B00!" },
    { senderOpenid: "other" },
    { messageId: "" },
    { quoted: "B00" },
    { attachments: [] },
    { original: true },
    { full: false },
    { mentioned: true },
  ])
    expect(plainMatch({ ...event, ...patch }, b, "B00")).toBe(false);
});

it("matches the whole proposal, with the same scope order and version as the host", () => {
  expect(
    fieldPreview({
      a: { name: "auto_2", scope: "qq1/a", version: 3 },
      b: { name: "auto_1", scope: "qq1/b", version: 1 },
    }),
  ).toBe(
    [
      "以下群将共用一个新会话，后续对话可跨群影响回答。",
      "auto_1（qq1/b，版本 1，当前会话 1）",
      "auto_2（qq1/a，版本 3，当前会话 2）",
      "只变更以上群。旧会话保留历史，历史不会转入新会话。",
      "请在 5 分钟内于本私聊直接发送 /confirm ",
    ].join("\n"),
  );
});

it("requires a one-shot credential-time check before a field reply can count", async () => {
  const live = vi.fn(() => true);
  await expect(lab.fieldReply({ sendMessage: async () => {} }, {}, live)).rejects.toThrow();
  await lab.fieldReply(
    {
      sendMessage: async ({ replyValid }: { replyValid: () => boolean }) => {
        expect(replyValid()).toBe(true);
        expect(replyValid()).toBe(false);
      },
    },
    {},
    live,
  );
  await expect(
    lab.fieldReply(
      {
        sendMessage: async ({ replyValid }: { replyValid: () => boolean }) => {
          live.mockReturnValue(false);
          expect(replyValid()).toBe(false);
        },
      },
      {},
      live,
    ),
  ).rejects.toThrow();
});

it("names only fixed failure counters, without surfacing conversation text", () => {
  expect(lab.workerFailure({ replied: 1, arbitrary: 1, task_failed: 0 })).toBeUndefined();
  expect(lab.workerFailure({ task_completed: 1, reply_unconfirmed: 1 })).toBe("reply_unconfirmed");
  expect(lab.workerFailure({ input_expired: 1 })).toBe("input_expired");
});
it("requires a separate opt-in for a provider replay", async () => {
  await expect(lab.providerReplay({})).rejects.toThrow("field_check_failed");
});
