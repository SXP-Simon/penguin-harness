import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MessagingInboundMessage } from "../src/connector.js";
import { QQInbox } from "../src/qq-inbox.js";

const hour = 3_600_000;
const advance = (ms = 500) => vi.advanceTimersByTimeAsync(ms);

function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { ready, open };
}

function setup() {
  const groupOpen = vi.fn(() => true);
  const reserve = vi.fn((_direct: boolean) => true);
  const resolve = vi.fn(async (chat: string) => "session-" + chat);
  const flush = vi
    .fn<(id: string, parts: MessagingInboundMessage[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const cancel = vi.fn<(id: string | undefined, ref: string) => void>();
  const onError = vi.fn();
  const inbox = new QQInbox({
    policy: { quietMs: 500, groupOpen, reserve, resolve },
    now: Date.now,
    flush,
    cancel,
    onError,
  });
  let sequence = 0;
  function send(text: string, overrides: Partial<MessagingInboundMessage> = {}) {
    const msg: MessagingInboundMessage = {
      chatKind: "group",
      chatId: "A",
      senderId: "甲",
      messageId: String(++sequence),
      text,
      ...overrides,
    };
    inbox.offer(msg);
    return msg.messageId;
  }
  const starts = () => flush.mock.calls.map(([id, parts]) => [id, parts.at(-1)!.messageId]);
  return { inbox, groupOpen, reserve, resolve, flush, cancel, onError, send, starts };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

it("can identify the author of a quoted question inside an explicit wait, with a different closing ref", async () => {
  const { send, flush, inbox } = setup();
  send("等我发完");
  send("what time?", { qqMessageIndex: "REFIDX_q" });
  send("how far?", { qqMessageIndex: "REFIDX_other" });
  const done = send("好了", { qqMessageIndex: "REFIDX_done" });
  await advance();
  expect(flush.mock.calls[0]![1].at(-1)!.messageId).toBe(done);
  send("等我发完", { senderId: "乙" });
  send("> what time?", { senderId: "乙", qqQuotedIndex: "REFIDX_q" });
  send("好了", { senderId: "乙" });
  await advance();
  expect(flush.mock.calls[1]![1].at(-1)?.qqQuotedSenderId).toBe("甲");
  send("foreign", { chatId: "B", senderId: "乙", qqQuotedIndex: "REFIDX_q" });
  await advance();
  expect(flush.mock.calls[2]![1].at(-1)?.qqQuotedSenderId).toBeUndefined();
  inbox.close();
});

it("does not infer authors after cancellation, on ambiguous matches or multiple quotes", async () => {
  const { send, flush, inbox } = setup();
  send("one", { qqMessageIndex: "REFIDX_a" });
  await advance();
  send("不用了");
  send("cancelled?", { senderId: "乙", qqQuotedIndex: "REFIDX_a" });
  await advance();
  expect(flush.mock.calls.at(-1)![1].at(-1)?.qqQuotedSenderId).toBeUndefined();
  send("two", { qqMessageIndex: "REFIDX_twice" });
  send("three", { senderId: "乙", qqMessageIndex: "REFIDX_twice" });
  await advance();
  send("ambiguous?", { senderId: "丙", qqQuotedIndex: "REFIDX_twice" });
  await advance();
  expect(flush.mock.calls.at(-1)![1].at(-1)?.qqQuotedSenderId).toBeUndefined();
  send("four", { qqMessageIndex: "REFIDX_four" });
  await advance();
  send("quote A", { senderId: "丙", qqQuotedIndex: "REFIDX_a" });
  send("quote B", { senderId: "丙", qqQuotedIndex: "REFIDX_four" });
  await advance();
  expect(flush.mock.calls.at(-1)![1].at(-1)?.qqQuotedSenderId).toBeUndefined();
  inbox.close();
});

it.each(["cancel", "fail", "replacement"])(
  "revalidates the quote after a source %s",
  async (mode) => {
    const { send, resolve, flush, inbox } = setup();
    const slow = gate();
    resolve.mockImplementationOnce(async () => {
      await slow.ready;
      if (mode === "fail") throw new Error("source failed");
      return mode === "replacement" ? "session-old" : "session-A";
    });
    send("original", { qqMessageIndex: "REFIDX_source" });
    await advance();
    send("reply", { senderId: "乙", qqQuotedIndex: "REFIDX_source" });
    await advance();
    if (mode === "cancel") send("不用了");
    slow.open();
    await advance(0);
    const last = flush.mock.calls.at(-1)![1].at(-1)!;
    expect(last.text).toBe("reply");
    expect(last.qqQuotedSenderId).toBeUndefined();
    inbox.close();
  },
);

it("declines to bind an indexed quote and an unindexed quote to one author", async () => {
  const { send, flush, inbox } = setup();
  send("原文", { qqMessageIndex: "REFIDX_q" });
  await advance();
  send("第一条", { senderId: "乙", qqQuotedIndex: "REFIDX_q" });
  send("第二条", { senderId: "乙", qqHasQuote: true });
  await advance();
  const last = flush.mock.calls.at(-1)![1].at(-1)!;
  expect(last.qqHasQuote).toBe(true);
  expect(last.qqQuotedSenderId).toBeUndefined();
  inbox.close();
});

it("releases a cancelled preparation immediately and ignores its late return", async () => {
  const { send, resolve, starts, inbox } = setup();
  const slow = gate();
  resolve.mockImplementationOnce(async () => {
    await slow.ready;
    return "session-A";
  });
  send("很慢");
  await advance();
  const next = send("下一位", { senderId: "乙" });
  await advance();
  send("不用了");
  await advance(0);
  expect(starts()).toEqual([["session-A", next]]);
  slow.open();
  await advance(0);
  expect(starts()).toEqual([["session-A", next]]);
  inbox.close();
});

it("unblocks a later request when a stalled preparation reaches its deadline", async () => {
  const { send, resolve, starts, inbox, onError } = setup();
  const slow = gate();
  resolve.mockImplementationOnce(async () => {
    await slow.ready;
    return "session-A";
  });
  send("很慢");
  await advance();
  await advance(1000);
  const next = send("下一位", { senderId: "乙" });
  await advance(hour - 1000);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(starts()).toEqual([["session-A", next]]);
  slow.open();
  await advance(0);
  expect(starts()).toEqual([["session-A", next]]);
  inbox.close();
});

it("treats only a stand-alone explicit correction as a replacement", async () => {
  const { send, cancel, inbox } = setup();
  const ref = send("今天的天气？");
  await advance();
  send("哦不，是明天");
  await advance();
  send("哦不，我忘了一个词");
  await advance();
  send("不用了", { qqHasQuote: true });
  await advance();
  expect(cancel.mock.calls).toEqual([["session-A", ref]]);
  inbox.close();
});
