import { createServer } from "node:http";
import { test, expect, vi } from "vitest";
import { ownFeishu, type FeishuReceiver } from "../src/feishu.js";

test("allows one configured thread, never grants history by receive or history alone", async () => {
  const runtime = {
    server: createServer(),
    owns: vi.fn(() => true),
    accept: vi.fn(),
    state: vi.fn(),
  };
  const receiver = ownFeishu("app", runtime, [
    { threadId: "omt_42", receive: "all", history: true },
    { threadId: "omt_43", receive: "mention", history: true },
    { threadId: "omt_44", receive: "all" },
  ]);
  const history = vi.fn(async () => ({ items: [] }));
  const conn = await receiver.open("app", async (observer) => {
    observer.onReady({ selfOpenId: "bot", send: vi.fn(), history });
    return { close: vi.fn() };
  });
  const read = runtime.state.mock.lastCall![1].history;
  for (const id of ["omt_43", "omt_44", "omt_other"])
    await expect(read(id, 20)).rejects.toThrow("history_denied");
  await expect(read("omt_42", 51)).rejects.toThrow("history_denied");
  await expect(read("omt_42", 20)).resolves.toEqual({ items: [] });
  const pending = read("omt_42", 20);
  conn.close();
  await expect(pending).rejects.toThrow("receiver_stopped");
  await expect(read("omt_42", 20)).rejects.toThrow("receiver_stopped");
  expect(history).toHaveBeenCalledTimes(2);
  runtime.server.emit("world-stop");
});

test("a late frame or old Feishu sender cannot reach the next connection", async () => {
  const runtime = {
    server: createServer(),
    owns: vi.fn(() => true),
    accept: vi.fn(),
    state: vi.fn(),
  };
  const open = ownFeishu("app", runtime);
  const send = vi.fn(),
    close = vi.fn();
  const dial = vi.fn(async (_observer: Parameters<Parameters<FeishuReceiver["open"]>[1]>[0]) => ({
    close,
  }));
  const a = await open.open("app", dial);
  const old = dial.mock.calls[0]![0];
  old.onReady({ selfOpenId: "bot", send });
  const first = runtime.state.mock.lastCall![1];
  await first.send({ text: "ok" });
  a.close();
  await open.open("app", dial);
  old.onReady({ selfOpenId: "bot", send });
  old.onError();
  old.onMessage({});
  await expect(first.send({ text: "late" })).rejects.toThrow("stopped");
  expect(runtime.accept).not.toHaveBeenCalled();
  expect(runtime.state).toHaveBeenLastCalledWith("connecting");
  expect(send).toHaveBeenCalledOnce();
  runtime.server.emit("world-stop");
  expect(close).toHaveBeenCalledTimes(2);
});

test("ownFeishu preserves rootId/parentId and tolerates malformed or throwing events", async () => {
  const diagnostics: unknown[] = [];
  const runtime = {
    server: createServer(),
    owns: vi.fn(() => true),
    accept: vi.fn(),
    state: vi.fn(),
  };
  const receiver = ownFeishu("app", runtime, [], (d) => diagnostics.push(d));
  const dial = vi.fn(async (_observer: Parameters<Parameters<FeishuReceiver["open"]>[1]>[0]) => ({
    close: vi.fn(),
  }));
  const conn = await receiver.open("app", dial);
  const observer = dial.mock.calls[0]![0];

  const topicEvent = {
    chatId: "oc_team",
    threadId: "omt_42",
    rootId: "om_root",
    parentId: "om_parent",
    messageType: "text",
    content: JSON.stringify({ text: "hello" }),
  };
  expect(observer.owns(topicEvent)).toBe(true);
  observer.onMessage(topicEvent);
  expect(runtime.accept).toHaveBeenCalledWith(topicEvent);

  // Non-object payloads never crash or claim ownership.
  expect(observer.owns(null)).toBe(false);
  expect(() => observer.onMessage(null)).not.toThrow();

  // Throwing runtime.accept is contained with a diagnostic rather than crashing.
  runtime.accept.mockImplementationOnce(() => {
    throw new Error("unexpected_non_text");
  });
  expect(() =>
    observer.onMessage({ chatId: "oc_team", messageType: "image", content: "{}" }),
  ).not.toThrow();
  expect(diagnostics).toHaveLength(1);

  conn.close();
  runtime.server.emit("world-stop");
});
