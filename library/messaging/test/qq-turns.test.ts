import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessagingInboundMessage } from "../src/connector.js";
import { QQTurns } from "../src/qq-turns.js";

function setup(quietMs = 500) {
  const flush = vi
    .fn<(parts: MessagingInboundMessage[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const cancel = vi.fn();
  const onError = vi.fn();
  const turns = new QQTurns({ quietMs, now: Date.now, flush, cancel, onError });
  let id = 0;
  function send(text: string | null, fields: Partial<MessagingInboundMessage> = {}) {
    const msg: MessagingInboundMessage = {
      chatKind: "group",
      chatId: "group:A",
      senderId: "甲",
      messageId: String(++id),
      text,
      ...fields,
    };
    turns.offer(msg);
    return msg;
  }
  const batches = () => flush.mock.calls.map(([parts]) => parts);
  return { send, turns, flush, batches, cancel, onError };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("QQTurns", () => {
  it("ignores earlier controls without discarding delayed ordinary text or lowering the clock", () => {
    const { send, batches, cancel } = setup();
    const first = send("第一条", { qqSentAtMs: 4_000 });
    const delayed = send("迟到的补充", { qqSentAtMs: 1_000 });
    send("等我发完", { qqSentAtMs: 2_000 });
    send("不用了", { qqSentAtMs: 3_000 });
    vi.advanceTimersByTime(500);
    expect(batches()).toEqual([[first, delayed]]);
    send("说错了，明天", { qqSentAtMs: 3_999 });
    send("停止回复", { qqSentAtMs: 3_500 });
    expect(cancel).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("compares only the same sender and chat, using arrival order within a second or without time", () => {
    const { send, batches, cancel } = setup();
    send("等我发完", { qqSentAtMs: 5_000 });
    const first = send("第一段", { qqSentAtMs: 6_900 });
    send("好了", { qqSentAtMs: 5_999 });
    expect(batches()).toEqual([]);
    const done = send("好了", { qqSentAtMs: 6_100 });
    expect(batches()).toEqual([[first, { ...done, text: null }]]);
    send("不用了", { qqSentAtMs: 1_000, senderId: "乙" });
    send("不用了", { qqSentAtMs: 1_000, chatId: "group:B" });
    send("不用了");
    expect(cancel.mock.calls).toEqual([
      ["group:A", "乙"],
      ["group:B", "甲"],
      ["group:A", "甲"],
    ]);
  });

  it("preserves arrival order, media handles and transcripts and resets the quiet window", () => {
    const { send, batches } = setup();
    const first = send("帮我看看");
    const photos = [{ fetch: vi.fn() }, { fetch: vi.fn() }];
    vi.advanceTimersByTime(300);
    const second = send(null, { images: photos });
    vi.advanceTimersByTime(300);
    const third = send("最下面那行", { qqHasAttachments: true });
    vi.advanceTimersByTime(499);
    expect(batches()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(batches()).toEqual([[first, second, third]]);
    expect(photos[0]!.fetch).not.toHaveBeenCalled();
  });

  it("holds a direct chat until 好了, without delaying another person", () => {
    const { send, batches } = setup();
    const dm = { chatId: "c2c:A", chatKind: "direct", senderId: undefined } as const;
    send("等我发完", dm);
    vi.advanceTimersByTime(3_000);
    const day = send("周日", dm);
    const other = send("在吗", { ...dm, chatId: "c2c:B" });
    vi.advanceTimersByTime(3_000);
    const place = send("改在西门", dm);
    vi.advanceTimersByTime(3_000);
    expect(batches()).toEqual([[other]]);
    const done = send("好了！", dm);
    expect(batches()).toEqual([[other], [day, place, { ...done, text: null }]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("can hold a burst already in progress, and ignores empty waits", () => {
    const { send, batches } = setup();
    send("等我发完");
    send("好了");
    const start = send("先看这个");
    send("等我发完");
    vi.advanceTimersByTime(10_000);
    expect(batches()).toEqual([]);
    const end = send("好了");
    const next = send("好了");
    vi.runAllTimers();
    expect(batches()).toEqual([[start, { ...end, text: null }], [next]]);
  });

  it("does not let another member release or cancel a wait, even with the same name", () => {
    const { send, batches, cancel } = setup();
    send("等我发完", { senderName: "小林" });
    const one = send("甲的内容");
    const other = { senderId: "乙", senderName: "小林" };
    send("好了", other);
    send("上一条发错了，忽略吧", other);
    expect(cancel).not.toHaveBeenCalled();
    send("不用了", other);
    const two = send("另一个群", { chatId: "group:B" });
    vi.advanceTimersByTime(1_000);
    expect(cancel.mock.calls).toEqual([["group:A", "乙"]]);
    expect(batches()).toEqual([[two]]);
    const end = send("好了");
    expect(batches()).toEqual([[two], [one, { ...end, text: null }]]);
  });

  it("never joins or runs controls for unidentified group senders", () => {
    const { send, batches, cancel } = setup();
    const first = send("等我发完", { senderId: undefined });
    const second = send("不用了", { senderId: "  " });
    expect(batches()).toEqual([[first], [second]]);
    expect(cancel).not.toHaveBeenCalled();
  });

  it("coalesces a quick correction and suppresses an already dispatched answer synchronously", () => {
    const { send, batches, cancel } = setup();
    const original = send("测试城今天下雨吗");
    vi.advanceTimersByTime(200);
    const correction = send("说错了，明天");
    vi.advanceTimersByTime(500);
    expect(batches()).toEqual([[original, correction]]);
    expect(cancel).not.toHaveBeenCalled();
    const late = send("我说错了，后天");
    expect(cancel.mock.calls).toEqual([["group:A", "甲"]]);
    vi.runAllTimers();
    expect(batches()).toEqual([[original, correction], [late]]);
  });

  it("drops pending and held messages and also signals a stop after dispatch", () => {
    const { send, batches, cancel } = setup();
    send("先查天气");
    send(" 不用了。 ");
    send("等我发完");
    send("再查一下");
    send("上一条发错了，忽略吧");
    expect(cancel).not.toHaveBeenCalled();
    const next = send("独立的新任务");
    vi.advanceTimersByTime(500);
    send("不用了");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(batches()).toEqual([[next]]);
  });

  it("treats quotes, captions, ASR, reminder and ambiguous text as ordinary content", () => {
    const { send, batches, cancel } = setup();
    const parts = [
      send("> 不用了\n\n这是谁说的"),
      send("> 有人说\n\n说错了，明天"),
      send("不用了", { images: [{ fetch: vi.fn() }] }),
      send("不用了", { files: [{ fileName: "a", fetch: vi.fn() }] }),
      send("不用了", { qqHasAttachments: true }),
      send("等我发完", { omitted: ["voice"] }),
      send("取消吧"),
      send("不用了？"),
      send("“不用了”是什么意思"),
    ];
    vi.advanceTimersByTime(500);
    expect(batches()).toEqual([parts]);
    expect(cancel).not.toHaveBeenCalled();
  });

  it("expires an unfinished wait from the first wait marker, without answering", () => {
    const { send, batches } = setup();
    send("等我发完");
    send("过期的内容");
    vi.advanceTimersByTime(119_000);
    send("等我发完");
    vi.advanceTimersByTime(1_000);
    expect(vi.getTimerCount()).toBe(0);
    const next = send("新消息");
    vi.runAllTimers();
    expect(batches()).toEqual([[next]]);
  });

  it("does not resurrect expired parts when a new event arrives before the delayed timer", () => {
    const { send, batches } = setup();
    send("等我发完");
    send("旧内容");
    vi.setSystemTime(180_000);
    const next = send("新问题");
    vi.advanceTimersByTime(500);
    expect(batches()).toEqual([[next]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not block a second sender behind an unfinished flush", async () => {
    const { send, flush, batches, cancel } = setup();
    let resolve!: () => void;
    const busy = new Promise<void>((done) => {
      resolve = done;
    });
    flush.mockReturnValueOnce(busy);
    const first = send("耗时请求");
    vi.advanceTimersByTime(500);
    const next = send("另一个请求", { senderId: "乙" });
    send("不用了");
    vi.advanceTimersByTime(500);
    expect(cancel.mock.calls).toEqual([["group:A", "甲"]]);
    expect(batches()).toEqual([[first], [next]]);
    resolve();
    await busy;
  });

  it("caps the lifetime of a continuous burst and the number of parts per batch", () => {
    const { send, batches } = setup(1_500);
    for (let i = 0; i < 15; i++) {
      send(String(i));
      vi.advanceTimersByTime(1_000);
    }
    expect(batches().map((parts) => parts.length)).toEqual([15]);
    for (let i = 0; i < 65; i++) send(String(i));
    vi.runAllTimers();
    expect(batches().map((parts) => parts.length)).toEqual([15, 64, 1]);
  });

  it("never replies to a partial or truncated explicit wait", () => {
    const { send, batches, onError } = setup();
    send("等我发完");
    for (let i = 0; i < 100; i++) send(String(i));
    send("好了");
    const next = send("新问题");
    vi.runAllTimers();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(batches()).toEqual([[next]]);
  });

  it("bounds simultaneous timers, still allowing cancellation and recovery at capacity", () => {
    const { send, onError, batches } = setup();
    for (let i = 0; i < 257; i++) send("等我发完", { senderId: String(i) });
    expect(vi.getTimerCount()).toBe(256);
    expect(onError).toHaveBeenCalledTimes(1);
    send("不用了", { senderId: "0" });
    const next = send("新问题");
    vi.runAllTimers();
    expect(batches()).toEqual([[next]]);
  });

  it("reports failed callbacks without blocking other users or retrying", async () => {
    const { send, flush, cancel, batches, onError } = setup();
    cancel.mockImplementationOnce(() => {
      throw new Error("cancel failed");
    });
    flush.mockRejectedValueOnce(new Error("flush failed"));
    send("不用了");
    const one = send("甲");
    const two = send("乙", { senderId: "乙" });
    await vi.runAllTimersAsync();
    expect(onError).toHaveBeenCalledTimes(2);
    expect(batches()).toEqual([[one], [two]]);
  });

  it("clears both timers and ignores late events after close", () => {
    const { send, turns, batches, cancel } = setup();
    send("等我发完");
    send("等一下", { senderId: "乙" });
    turns.close();
    turns.close();
    send("不用了");
    send("还有");
    expect(vi.getTimerCount()).toBe(0);
    expect(cancel).not.toHaveBeenCalled();
    expect(batches()).toEqual([]);
  });
});
