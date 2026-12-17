import { createServer } from "node:http";
import { test, expect, vi } from "vitest";
import { ownFeishu, type FeishuReceiver } from "../src/feishu.js";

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
