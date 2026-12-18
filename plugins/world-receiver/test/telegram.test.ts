import { createServer } from "node:http";
import { once } from "node:events";
import { expect, test, vi } from "vitest";
import { ownTelegram, type TelegramReceiver } from "../src/telegram.js";
import { enablePlatforms } from "../src/platforms.js";

function registry() {
  const entries = new Map<string, unknown>();
  return {
    claim: <T>(key: string) => entries.get(key) as T | undefined,
    register(key: string, value: unknown, dispose?: () => void) {
      entries.set(key, value);
      return () => {
        if (entries.get(key) === value) {
          entries.delete(key);
          dispose?.();
        }
      };
    },
  };
}

async function freePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const addr = probe.address();
  probe.close();
  if (!addr || typeof addr === "string") throw Error("no_port");
  return String(addr.port);
}

test("ownTelegram forwards selfId/selfUsername/send and blocks stale senders after rebind", async () => {
  const runtime = {
    server: createServer(),
    owns: vi.fn(() => true),
    accept: vi.fn(),
    state: vi.fn(),
  };
  const receiver = ownTelegram("777001", runtime);
  expect(receiver.accepts("999")).toBe(false);
  expect(receiver.accepts("777001")).toBe(true);

  const send = vi.fn(async () => {});
  const close = vi.fn();
  const dial = vi.fn(async (_observer: Parameters<Parameters<TelegramReceiver["open"]>[1]>[0]) => ({
    close,
  }));

  const first = await receiver.open("777001", dial);
  const old = dial.mock.calls[0]![0];
  old.onReady({ selfId: "777001", selfUsername: "world_tg", send });
  const client = runtime.state.mock.lastCall![1];
  expect(client.selfId).toBe("777001");
  expect(client.selfUsername).toBe("world_tg");

  await client.send({ chatId: "-10042", text: "ok", threadId: "9", parseMode: "HTML" });
  expect(send).toHaveBeenCalledWith({
    chatId: "-10042",
    text: "ok",
    threadId: "9",
    parseMode: "HTML",
  });

  const inbound = { chatId: "-10042", threadId: "9", messageId: "55", text: "hi" };
  expect(old.owns(inbound)).toBe(true);
  old.onMessage(inbound);
  expect(runtime.accept).toHaveBeenCalledExactlyOnceWith(inbound);

  first.close();
  await receiver.open("777001", dial);
  old.onReady({ selfId: "777001", send });
  old.onError();
  old.onMessage(inbound);
  await expect(client.send({ chatId: "-10042", text: "late" })).rejects.toThrow("receiver_stopped");
  expect(runtime.accept).toHaveBeenCalledOnce();
  expect(runtime.state).toHaveBeenLastCalledWith("connecting");

  runtime.server.emit("world-stop");
  expect(close).toHaveBeenCalledTimes(2);
});

test("enablePlatforms wires PENGUIN_WORLD_TELEGRAM and guards absent telegramReceiver export gracefully", async () => {
  const token = "t".repeat(40);
  const tgConfig = {
    botId: "777001",
    alias: "tg1",
    channels: [{ name: "ops", chatId: "-10042", kind: "group", topicId: "9", receive: "all" }],
  };

  // Reject configs leaking botToken.
  await expect(
    enablePlatforms(
      { resources: registry(), contributions: {}, effect: vi.fn() },
      {
        WORLD_PORT: await freePort(),
        WORLD_TOKEN: token,
        PENGUIN_WORLD_TELEGRAM: JSON.stringify({ ...tgConfig, botToken: "777001:secret" }),
      },
    ),
  ).rejects.toThrow("invalid_config");

  // Gracefully throw missing_world_feature when runtime omits telegramReceiver.
  const portMissing = await freePort();
  await expect(
    enablePlatforms(
      { resources: registry(), contributions: {}, effect: vi.fn() },
      {
        WORLD_PORT: portMissing,
        WORLD_TOKEN: token,
        PENGUIN_WORLD_TELEGRAM: JSON.stringify(tgConfig),
      },
      async () => ({ negotiate: () => ({ major: 1, features: ["telegram.receiver"] }) }),
    ),
  ).rejects.toThrow("missing_world_feature");

  // Succeeds when telegramReceiver is present.
  const portOk = await freePort();
  const effect = vi.fn();
  const runtimeServer = createServer();
  const telegramReceiver = vi.fn(() => ({
    server: runtimeServer,
    owns: vi.fn(() => true),
    accept: vi.fn(),
    state: vi.fn(),
  }));
  const load = vi.fn(async (required: string[]) => {
    expect(required).toContain("telegram.receiver");
    return { telegramReceiver };
  });
  const active = await enablePlatforms(
    { resources: registry(), contributions: {}, effect },
    {
      WORLD_PORT: portOk,
      WORLD_TOKEN: token,
      PENGUIN_WORLD_TELEGRAM: JSON.stringify(tgConfig),
    },
    load,
  );
  try {
    expect(active?.worldTelegram.accepts("777001")).toBe(true);
    expect(active?.worldQQ.accepts("777001")).toBe(false);
    expect(active?.worldDiscord.accepts("777001")).toBe(false);
    expect(telegramReceiver).toHaveBeenCalledWith(token, tgConfig);
  } finally {
    active?.release();
  }
});
