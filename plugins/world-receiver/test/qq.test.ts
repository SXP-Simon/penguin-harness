import { createServer } from "node:http";
import { expect, test, vi } from "vitest";
import { ownGateway, type Receiver } from "../src/qq.js";

type Observer = Parameters<Parameters<Receiver["open"]>[1]>[0];
function fixture() {
  const runtime = { server: createServer(), accept: vi.fn(), state: vi.fn() };
  const owner = ownGateway("42", runtime);
  const close = vi.fn();
  const dial = vi.fn(async (_observer: Observer) => ({ close }));
  return { runtime, owner, close, dial };
}
const msg = { kind: "group" as const, openid: "chat", messageId: "one", content: "test" };
test("one binding per account, reconnect on same handle; reject stale callbacks after rebind", async () => {
  const { runtime, owner, close, dial } = fixture();
  expect(owner.accepts("41")).toBe(false);
  await expect(owner.open("41", dial)).rejects.toThrow("receiver_disabled");
  const first = await owner.open("42", dial);
  await expect(owner.open("42", dial)).rejects.toThrow("receiver_busy");
  const old = dial.mock.calls[0]![0];
  old.onReady();
  old.onError();
  old.onReady();
  old.onMessage(msg);
  expect(dial).toHaveBeenCalledOnce();
  expect(runtime.state.mock.calls.flat()).toEqual(["connecting", "ready", "interrupted", "ready"]);
  first.close();
  const next = await owner.open("42", dial);
  old.onMessage(msg);
  old.onError();
  old.onReady();
  first.close();
  expect(runtime.accept).toHaveBeenCalledOnce();
  expect(runtime.state).toHaveBeenLastCalledWith("connecting");
  expect(close).toHaveBeenCalledOnce();
  runtime.server.emit("world-stop");
  next.close();
  expect(close).toHaveBeenCalledTimes(2);
  expect(owner.accepts("42")).toBe(false);
});
test("failed open can retry; a late connection is closed after shutdown", async () => {
  const { runtime, owner, close, dial } = fixture();
  await expect(
    owner.open("42", async () => {
      throw Error("fail");
    }),
  ).rejects.toThrow("fail");
  const pending = owner.open("42", dial);
  runtime.server.emit("world-stop");
  await expect(pending).rejects.toThrow("receiver_stopped");
  expect(close).toHaveBeenCalledOnce();
  expect(runtime.state).toHaveBeenLastCalledWith("idle");
});
