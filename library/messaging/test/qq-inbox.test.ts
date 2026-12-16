import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessagingInboundMessage } from "../src/connector.js";
import { QQInbox, type QQChatPolicy } from "../src/qq-inbox.js";

const hour = 3_600_000;
const advance = (ms = 500) => vi.advanceTimersByTimeAsync(ms);

function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { ready, open };
}

function setup(
  replay?: { has(ref: string): boolean; record(refs: string[]): void },
  privateContext?: QQChatPolicy["privateContext"],
  privateCommand?: QQChatPolicy["privateCommand"],
  isErase?: QQChatPolicy["isErase"],
  privateBatchContext?: QQChatPolicy["privateBatchContext"],
) {
  const groupOpen = vi.fn(() => true);
  const reserve = vi.fn((_direct: boolean) => true);
  const resolve = vi.fn(async (chat: string) => "session-" + chat);
  const flush = vi
    .fn<(id: string, parts: MessagingInboundMessage[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const cancel = vi.fn<(id: string | undefined, ref: string) => void>();
  const onError = vi.fn();
  const inbox = new QQInbox({
    policy: {
      quietMs: 500,
      groupOpen,
      reserve,
      resolve,
      ...(replay && { replay }),
      ...(privateContext && { privateContext }),
      ...(privateCommand && { privateCommand }),
      ...(isErase && { isErase }),
      ...(privateBatchContext && { privateBatchContext }),
    },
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

it.each(["direct", "group"] as const)(
  "keeps forwarded context on a %s follow-up without assigning the envelope sender",
  async (chatKind) => {
    const { send, flush, cancel } = setup();
    send("outer", { senderId: "乙", chatKind, qqMessageIndex: "REFIDX_outer" });
    await advance();
    send("等我发完", { chatKind });
    send("> 不用了", {
      chatKind,
      qqHasQuote: true,
      qqForwarded: true,
      qqQuotedIndex: "REFIDX_outer",
    });
    send("谁写的？", { chatKind });
    send("好了", { chatKind });
    await advance();
    expect(flush).toHaveBeenCalledTimes(2);
    const last = flush.mock.calls[1]![1].at(-1)!;
    expect(last).toMatchObject({ qqForwarded: true, qqHasQuote: true, senderId: "甲" });
    expect(last.qqQuotedSenderId).toBeUndefined();
    expect(cancel).not.toHaveBeenCalled();
  },
);

describe("opt-in private context", () => {
  const direct = { chatKind: "direct" as const, chatId: "c2c:甲", senderId: "甲", qqSentAtMs: 0 };
  it("checks every batch part again after a private reset ahead of it", async () => {
    let since = 0;
    const delayed = gate();
    const flush = vi.fn(async () => {});
    const inbox = new QQInbox({
      policy: {
        quietMs: 500,
        groupOpen: () => true,
        reserve: () => true,
        resolve: async () => "child",
        privateOpen: (_id, at) => at !== undefined && at >= since,
        privateCommand: async (_id, s) => {
          if (s !== "/new") return;
          await delayed.ready;
          since = 200;
          return { sessionId: "next", rotated: true, notice: "ok" };
        },
      },
      now: Date.now,
      flush,
      cancel: vi.fn(),
      onError: vi.fn(),
    });
    inbox.offer({ ...direct, text: "/new", messageId: "1", qqSentAtMs: 100 });
    await advance();
    inbox.offer({ ...direct, text: "old", messageId: "2", qqSentAtMs: 150 });
    inbox.offer({ ...direct, text: "new", messageId: "3", qqSentAtMs: 210 });
    await advance();
    delayed.open();
    await advance();
    expect(flush).toHaveBeenCalledOnce();
    expect(inbox.allows("3", "child")).toBe(false);
    expect(inbox.allows("1", "next")).toBe(true);
  });
  it("accesses only plain, active input on its admitted child", async () => {
    const access = vi.fn(() => "private note");
    const { send, flush, inbox } = setup(undefined, access);
    send("statement", direct);
    await advance();
    const [id, parts] = flush.mock.calls[0]!;
    expect(access).not.toHaveBeenCalled();
    expect(inbox.privateContext("wrong", parts)).toBeUndefined();
    expect(inbox.privateContext(id, parts)).toBe("private note");
    expect(access).toHaveBeenCalledWith(direct.chatId, id, "statement", 0);
    send("不用了", direct);
    expect(inbox.privateContext(id, parts)).toBeUndefined();
    expect(access).toHaveBeenCalledTimes(1);
  });

  it("keeps a local receipt distinct from a read-only prompt", async () => {
    const { send, flush, inbox } = setup(undefined, () => ({ notice: "saved" }));
    send("update", direct);
    await advance();
    const [id, parts] = flush.mock.calls[0]!;
    expect(inbox.privateContext(id, parts)).toEqual({ notice: "saved" });
    send("不用了", direct);
    expect(inbox.privateContext(id, parts)).toBeUndefined();
  });

  it("does not admit mismatched identities, including a group posing as a DM", async () => {
    const { send, flush, reserve } = setup(undefined, vi.fn());
    send("a", { ...direct, senderId: "乙" });
    send("b", { ...direct, senderId: undefined });
    send("c", { ...direct, chatKind: "group" });
    send("d", { ...direct, chatId: "group:甲" });
    await advance();
    expect(reserve).not.toHaveBeenCalled();
    expect(flush).not.toHaveBeenCalled();
  });

  it("never opens the private store for groups, quotes, attachments or ambiguous batches", async () => {
    const access = vi.fn();
    const { send, flush, inbox } = setup(undefined, access);
    send("question", { chatId: "group:群" });
    for (const more of [
      { qqHasQuote: true },
      { qqHasAttachments: true },
      { qqForwarded: true },
      { qqQuotedIndex: "x" },
    ]) {
      send("question", { ...direct, ...more });
      await advance();
    }
    send("statement", direct);
    send("说错了，撤回", direct);
    await advance();
    expect(flush.mock.calls).toHaveLength(6);
    for (const [id, parts] of flush.mock.calls)
      expect(inbox.privateContext(id, parts)).toBeUndefined();
    expect(access).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "projects only the admitted plain DM batch (explicit wait: %s)",
    async (wait) => {
      const write = vi.fn();
      const read = vi.fn(() => "food only");
      const { send, flush, inbox } = setup(undefined, write, undefined, undefined, read);
      if (wait) send("等我发完", direct);
      send("帮我选晚饭", direct);
      send("要热的", direct);
      if (wait) send("好了", direct);
      await advance();
      expect(flush).toHaveBeenCalledOnce();
      const [id, parts] = flush.mock.calls[0]!;
      expect(inbox.privateContext("another child", parts)).toBeUndefined();
      expect(inbox.privateContext(id, [{ ...parts.at(-1)!, text: "以后叫我乙" }])).toBeUndefined();
      for (const patch of [
        { senderId: "乙" },
        { chatKind: "group" as const },
        { chatId: "c2c:乙" },
        { messageId: "foreign" },
        { qqHasQuote: true },
        { qqForwarded: true },
        { qqHasAttachments: true },
        { text: "说错了，取消" },
        { text: null },
      ])
        expect(
          inbox.privateContext(id, [{ ...parts[0]!, ...patch }, ...parts.slice(1)]),
        ).toBeUndefined();
      expect(inbox.privateContext(id, parts)).toBe("food only");
      expect(read).toHaveBeenCalledWith("c2c:甲", id, ["帮我选晚饭", "要热的"]);
      send("不用了", direct);
      expect(inbox.privateContext(id, parts)).toBeUndefined();
      expect(read).toHaveBeenCalledOnce();
      expect(write).not.toHaveBeenCalled();
    },
  );

  it("does not let a failing lookup report success, include private data or stall a queue", async () => {
    const { send, flush, inbox, onError } = setup(undefined, () => {
      throw Error("sensitive detail");
    });
    send("question", direct);
    await advance();
    const [id, parts] = flush.mock.calls[0]!;
    expect(inbox.privateContext(id, parts)).toEqual({
      notice: "本次无法读写私聊偏好，请稍后再试。",
    });
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]![0].message).not.toContain("sensitive");
  });
});

describe("private commands", () => {
  const dm = { chatKind: "direct" as const, chatId: "c2c:甲", senderId: "甲", qqSentAtMs: 0 };
  const command = async (_chat: string, text: string) =>
    text !== "/new"
      ? undefined
      : {
          sessionId: "new-child",
          notice: "done",
          rotated: true,
        };
  it("never turns a declined or malformed over-budget command into an ordinary task", async () => {
    const local = vi.fn(async (_chat: string, text: string) =>
      text === "none" ? undefined : { sessionId: "cleared", notice: " ", rotated: false },
    );
    const { reserve, resolve, flush, send } = setup(undefined, undefined, local, () => true);
    reserve.mockReturnValue(false);
    send("none", dm);
    await advance();
    send("empty", dm);
    await advance();
    send("quoted", { ...dm, qqHasQuote: true });
    send("group", { chatId: "group:甲" });
    await advance();
    expect(local).toHaveBeenCalledTimes(2);
    expect(resolve).not.toHaveBeenCalled();
    expect(flush).not.toHaveBeenCalled();
  });

  it("revokes only earlier requests in the same DM and acknowledges locally", async () => {
    const { send, inbox, cancel, starts } = setup(undefined, undefined, command);
    const a = send("old", dm);
    const b = send("other", { ...dm, senderId: "乙", chatId: "c2c:乙" });
    const g = send("group", { chatId: "group:甲" });
    await advance();
    const c = send("/new", dm);
    await advance();
    expect(inbox.notice(c)).toBe("done");
    expect(inbox.allows(a, "session-c2c:甲")).toBe(false);
    expect(inbox.allows(b, "session-c2c:乙")).toBe(true);
    expect(inbox.allows(g, "session-group:甲")).toBe(true);
    expect(cancel.mock.calls).toEqual([["session-c2c:甲", a]]);
    expect(starts().at(-1)).toEqual(["new-child", c]);
  });
  it("cannot trigger from a quote, a group or the last line of a batch", async () => {
    const hook = vi.fn(command);
    const { send } = setup(undefined, undefined, hook);
    send("/new", { chatId: "group:a" });
    send("/new", { ...dm, qqHasQuote: true });
    await advance();
    send("first", dm);
    send("/new", dm);
    await advance();
    expect(hook).not.toHaveBeenCalled();
  });
  it("remembers a committed switch even if the notice fails", async () => {
    const seen = new Set<string>();
    const { send, inbox, flush, onError } = setup(
      { has: (id) => seen.has(id), record: (ids) => ids.forEach((id) => seen.add(id)) },
      undefined,
      command,
    );
    flush.mockRejectedValueOnce(Error("send failed"));
    const ref = send("/new", dm);
    await advance();
    expect(inbox.handled(ref)).toBe(true);
    expect(onError).toHaveBeenCalledOnce();
  });
});

describe("QQ replay persistence", () => {
  function recorder() {
    const refs = new Set<string>();
    return {
      ...setup({ has: (id) => refs.has(id), record: (ids) => ids.forEach((id) => refs.add(id)) }),
      refs,
    };
  }

  it("includes the initial control and the whole admitted batch, never an unfinished draft", async () => {
    const { send, refs, inbox, flush } = recorder();
    const wait = send("等我发完");
    const text = send("here");
    const repeat = send("等我发完");
    expect(inbox.handled(repeat)).toBe(true);
    expect(inbox.handled(wait)).toBe(false);
    const end = send("好了");
    await advance();
    expect(refs).toEqual(new Set([wait, text, repeat, end]));
    expect(flush).toHaveBeenCalledTimes(1);
    const pending = send("not processed");
    inbox.close();
    expect(refs.has(pending)).toBe(false);
  });
  it("remembers explicit cancellations, expired drafts and a dropped in-flight request", async () => {
    const { send, refs, flush } = recorder();
    const ids = [send("等我发完"), send("sensitive"), send("不用了")];
    expect(refs).toEqual(new Set(ids));
    ids.push(send("等我发完"), send("timed out"));
    await advance(121000);
    expect(refs).toEqual(new Set(ids));
    const busy = gate();
    flush.mockReturnValueOnce(busy.ready);
    ids.push(send("in flight"));
    await advance();
    ids.push(send("停止回复"));
    expect(refs).toEqual(new Set(ids));
    busy.open();
    await advance();
    expect(flush).toHaveBeenCalledTimes(1);
  });
  it("does not durably discard failed preparations or failed dispatch", async () => {
    const { send, refs, resolve, flush, onError } = recorder();
    resolve.mockRejectedValueOnce(Error("setup"));
    flush.mockRejectedValueOnce(Error("rejected"));
    send("a");
    await advance();
    send("b");
    await advance();
    expect(refs.size).toBe(0);
    expect(onError).toHaveBeenCalledTimes(2);
  });
  it("makes a recalled batch unavailable to late replies, quotes and reconnect retries", async () => {
    const { inbox, send, flush, refs } = recorder();
    flush.mockImplementation(async (_id, parts) => inbox.queued(parts.at(-1)!.messageId));
    const wait = send("等我发完");
    const first = send("private draft", { qqMessageIndex: "q1" });
    const end = send("好了");
    await advance();
    const query = send("quote", { senderId: "乙", qqQuotedIndex: "q1", qqHasQuote: true });
    await advance();
    expect(inbox.quoteStillValid(query)).toBe(true);
    inbox.recalled(end);
    expect(refs).toEqual(new Set([wait, first, end]));
    expect(inbox.allows(end, "session-A")).toBe(false);
    expect(inbox.quoteStillValid(query)).toBe(false);
    expect(inbox.close()).toEqual([query]);
  });

  it("defers every member of a queued batch until its actual launch, once", async () => {
    const record = vi.fn();
    const { inbox, send, flush } = setup({ has: () => false, record });
    flush.mockImplementation(async (_id, parts) => {
      inbox.queued(parts.at(-1)!.messageId);
    });
    const first = send("first");
    const last = send("last");
    await advance();
    expect(record).not.toHaveBeenCalled();
    expect(inbox.queuedStart(last)).toBe(true);
    expect(inbox.queuedStart(last)).toBe(false);
    expect(record.mock.calls).toEqual([[[first, last]]]);
    const cancelled = send("withdraw");
    await advance();
    send("不用了");
    expect(inbox.queuedStart(cancelled)).toBe(false);
    expect(record.mock.calls.flat(2)).toContain(cancelled);
    inbox.close();
  });

  it("only releases a queued, live, unstarted batch once on close", async () => {
    const { inbox, send, flush } = setup();
    flush.mockImplementation(async (_id, parts) => {
      inbox.queued(parts.at(-1)!.messageId);
    });
    const ran = send("ran");
    await advance();
    expect(inbox.queuedStart(ran)).toBe(true);
    send("cancelled");
    await advance();
    send("不用了");
    send("expired", { qqSentAtMs: Date.now() - hour + 900 });
    await advance();
    const wait = send("等我发完");
    const first = send("first");
    const second = send("second");
    const done = send("好了");
    await advance();
    expect(inbox.close()).toEqual([wait, first, second, done]);
    expect(inbox.queuedStart(done)).toBe(false);
    expect(inbox.close()).toEqual([]);
  });

  it("reports persistence failure without revoking the admitted reply", async () => {
    const { send, inbox, onError } = setup({
      has: () => false,
      record() {
        throw Error("disk");
      },
    });
    const id = send("done");
    await advance();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(inbox.allows(id, "session-A")).toBe(true);
  });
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

it("drops a cancelled source after both questions queued and never substitutes a later sender", async () => {
  const { inbox, send, flush } = setup();
  send("original", { qqMessageIndex: "REFIDX_original" });
  await advance();
  const quote = send("what about this?", { senderId: "乙", qqQuotedIndex: "REFIDX_original" });
  await advance();
  expect(flush.mock.calls.at(-1)![1].at(-1)?.qqQuotedSenderId).toBe("甲");
  expect(inbox.quoteStillValid(quote)).toBe(true);
  send("不用了");
  send("another source", { senderId: "丙", qqMessageIndex: "REFIDX_original" });
  await advance();
  expect(inbox.quoteStillValid(quote)).toBe(false);
  expect(inbox.allows(quote, "session-A")).toBe(true);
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

describe("QQInbox", () => {
  it("rejects a gateway anchor expiring during quiet time before reserving a turn", async () => {
    const { send, reserve, resolve, starts, inbox } = setup();
    send("迟到的问题", { qqSentAtMs: 500 - hour });
    await advance();
    expect(reserve).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    send("等我发完", { qqSentAtMs: 0 });
    send("新问题", { qqSentAtMs: 100 });
    const done = send("好了", { qqSentAtMs: 300 });
    await advance(0);
    expect(starts()).toEqual([["session-A", done]]);
    await advance(hour - 201);
    expect(inbox.allows(done, "session-A")).toBe(true);
    await advance(1);
    expect(inbox.allows(done, "session-A")).toBe(false);
  });

  it("expires a delayed preparation on gateway time without reviving stale controls on replay", async () => {
    const seen = new Set<string>();
    const { send, inbox, resolve, starts, onError } = setup({
      has: (id) => seen.has(id),
      record: (ids) => ids.forEach((id) => seen.add(id)),
    });
    const slow = gate();
    resolve.mockImplementationOnce(async () => {
      await slow.ready;
      return "session-A";
    });
    send("慢任务", { qqSentAtMs: 2_000 - hour });
    await advance();
    const next = send("下一条", { qqSentAtMs: 0 });
    const stop = send("不用了", { qqSentAtMs: -1_000 });
    expect(inbox.handled(stop)).toBe(true);
    await advance(1_499);
    expect(starts()).toEqual([]);
    await advance(1);
    expect(starts()).toEqual([["session-A", next]]);
    expect(onError).toHaveBeenCalledTimes(1);
    slow.open();
    await advance(0);
    expect(starts()).toEqual([["session-A", next]]);
  });

  it("serializes preparation per chat, while another chat passes a slow download", async () => {
    const { send, resolve, flush, starts } = setup();
    const slow = gate();
    flush.mockReturnValueOnce(slow.ready);
    const one = send("慢图");
    await advance();
    const two = send("同群下一条", { senderId: "乙" });
    const three = send("其他群", { chatId: "B" });
    await advance();
    expect(resolve.mock.calls).toEqual([["A"], ["B"]]);
    expect(starts()).toEqual([
      ["session-A", one],
      ["session-B", three],
    ]);
    slow.open();
    await advance(0);
    expect(starts()).toEqual([
      ["session-A", one],
      ["session-B", three],
      ["session-A", two],
    ]);
  });

  it("cancels only the sender's latest request in that chat during resolution", async () => {
    const { inbox, send, resolve, cancel, starts } = setup();
    const slow = gate();
    resolve.mockImplementationOnce(async () => {
      await slow.ready;
      return "session-A";
    });
    const ref = send("查询");
    await advance();
    send("不用了", { senderId: "乙" });
    send("不用了", { chatId: "B" });
    expect(cancel).not.toHaveBeenCalled();
    send("不用了");
    expect(cancel.mock.calls).toEqual([[undefined, ref]]);
    const next = send("新任务");
    await advance();
    slow.open();
    await advance(0);
    expect(starts()).toEqual([["session-A", next]]);
    expect(inbox.allows(ref, "session-A")).toBe(false);
  });

  it("skips a withdrawn request queued behind another member before allocating a session", async () => {
    const { inbox, send, resolve, flush, starts } = setup();
    const slow = gate();
    flush.mockReturnValueOnce(slow.ready);
    const first = send("先处理", { senderId: "乙" });
    await advance();
    send("撤回这一条");
    await advance();
    send("上一条发错了，忽略吧");
    slow.open();
    await advance(0);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(starts()).toEqual([["session-A", first]]);
    expect(inbox.allows(first, "session-A")).toBe(true);
  });

  it("revokes the ref mid-download and checks the task queue again after a delayed start", async () => {
    const { inbox, send, flush, cancel } = setup();
    const slow = gate();
    const queued = new Set<string>();
    flush.mockImplementationOnce(async (_id, parts) => {
      await slow.ready;
      queued.add(parts.at(-1)!.messageId);
    });
    cancel.mockImplementation((_id, ref) => {
      queued.delete(ref);
    });
    const ref = send("下载", { images: [{ fetch: vi.fn() }] });
    await advance();
    expect(inbox.allows(ref, "session-A")).toBe(true);
    send("不用了");
    expect(inbox.allows(ref, "session-A")).toBe(false);
    expect(cancel.mock.calls).toEqual([["session-A", ref]]);
    slow.open();
    await advance(0);
    expect(queued.size).toBe(0);
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it("cancels the new draft alone and keeps the previous dispatched answer eligible", async () => {
    const { inbox, send, cancel, flush } = setup();
    const old = send("较早的任务");
    await advance();
    send("草稿");
    send("不用了");
    send("等我发完");
    send("还没发完");
    send("不用了");
    await advance();
    expect(cancel).not.toHaveBeenCalled();
    expect(flush).toHaveBeenCalledTimes(1);
    expect(inbox.allows(old, "session-A")).toBe(true);
  });

  it("admits only the newest anchor, once per batch, and enforces session and TTL", async () => {
    const { inbox, send, reserve, cancel } = setup();
    const first = send("连续");
    const last = send("消息");
    await advance();
    send("重复", { messageId: last });
    send("无标识", { messageId: "" });
    await advance();
    expect(reserve.mock.calls).toEqual([[false, "A"]]);
    expect(inbox.allows(first, "session-A")).toBe(false);
    expect(inbox.allows(undefined, "session-A")).toBe(false);
    expect(inbox.allows(last, "session-B")).toBe(false);
    await advance(hour - 501);
    expect(inbox.allows(last, "session-A")).toBe(true);
    await advance(1);
    send("不用了");
    expect(cancel).not.toHaveBeenCalled();
    expect(inbox.allows(last, "session-A")).toBe(false);
  });

  it("checks group hours on receipt and again at admission, never replaying outside traffic", async () => {
    const { groupOpen, send, flush, reserve } = setup();
    groupOpen.mockReturnValue(false);
    send("窗外送达");
    groupOpen.mockReturnValue(true);
    send("窗内送达");
    await advance();
    send("即将关闭");
    groupOpen.mockReturnValue(false);
    await advance();
    expect(reserve.mock.calls).toEqual([[false, "A"]]);
    expect(flush.mock.calls[0]![1].map((m) => m.text)).toEqual(["窗内送达"]);
  });

  it("keeps exact stops available outside group hours, without opening new turns", async () => {
    const { groupOpen, send, cancel, reserve } = setup();
    const ref = send("查询");
    await advance();
    groupOpen.mockReturnValue(false);
    send("说错了，明天");
    send("不用了", { qqHasAttachments: true });
    send("不用了", { senderId: undefined });
    expect(cancel).not.toHaveBeenCalled();
    send("不用了");
    expect(cancel.mock.calls).toEqual([["session-A", ref]]);
    expect(vi.getTimerCount()).toBe(0);
    expect(reserve).toHaveBeenCalledTimes(1);
  });

  it("reserves a direct turn outside group hours and refuses over-quota work before resolution", async () => {
    const { groupOpen, send, reserve, resolve, cancel } = setup();
    groupOpen.mockReturnValue(false);
    const dm = { chatKind: "direct", chatId: "DM", senderId: undefined } as const;
    const ref = send("你好", dm);
    await advance();
    reserve.mockReturnValue(false);
    send("不用了", dm);
    send("额度不足", dm);
    await advance();
    expect(cancel.mock.calls).toEqual([["session-DM", ref]]);
    expect(groupOpen).not.toHaveBeenCalled();
    expect(reserve.mock.calls).toEqual([
      [true, "DM"],
      [true, "DM"],
    ]);
    expect(resolve.mock.calls).toEqual([["DM"]]);
  });

  it("expires both a pending resolution and its queued successor before either starts", async () => {
    const { send, resolve, flush } = setup();
    const slow = gate();
    resolve.mockImplementationOnce(async () => {
      await slow.ready;
      return "session-A";
    });
    send("超时解析");
    send("超时排队", { senderId: "乙" });
    await advance();
    await advance(hour);
    slow.open();
    await advance(0);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(flush).not.toHaveBeenCalled();
  });

  it("revokes failed requests and recovers the same chat's chain", async () => {
    const { send, inbox, resolve, flush, onError } = setup();
    resolve.mockRejectedValueOnce(new Error("resolve"));
    flush.mockRejectedValueOnce(new Error("flush"));
    send("解析失败");
    const failed = send("准备失败", { senderId: "乙" });
    const next = send("恢复", { senderId: "丙" });
    await advance();
    expect(onError).toHaveBeenCalledTimes(2);
    expect(inbox.allows(failed, "session-A")).toBe(false);
    expect(inbox.allows(next, "session-A")).toBe(true);
  });

  it("closes during preparation, resolution and buffering without resurrecting any ref", async () => {
    const { inbox, send, flush, resolve, cancel, starts } = setup();
    const slow = gate();
    flush.mockReturnValueOnce(slow.ready);
    const first = send("慢图");
    await advance();
    resolve.mockImplementationOnce(async () => {
      await slow.ready;
      return "session-B";
    });
    send("解析中", { chatId: "B" });
    send("排队中");
    await advance();
    send("合批中");
    inbox.close();
    send("不用了");
    send("已断开");
    expect(vi.getTimerCount()).toBe(0);
    expect(inbox.allows(first, "session-A")).toBe(false);
    slow.open();
    await advance(0);
    expect(starts()).toEqual([["session-A", first]]);
    expect(cancel.mock.calls).toEqual([["session-A", first]]);
  });
});
