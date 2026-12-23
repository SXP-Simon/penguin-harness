import { createServer } from "node:http";
import { once } from "node:events";
import { expect, test, vi } from "vitest";
import { ownDiscord, type DiscordReceiver } from "../src/discord.js";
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

test("ownDiscord strictly scopes history to configured receive=all + history=true targets and guards deferInteraction", async () => {
  const runtime = {
    server: createServer(),
    owns: vi.fn(() => true),
    accept: vi.fn(),
    state: vi.fn(),
  };
  const receiver = ownDiscord("123456789012345678", runtime, [
    { channelId: "2001", threadId: "3001", receive: "all", history: true },
    { channelId: "2002", receive: "mention", history: true },
    { channelId: "2003", receive: "all" },
    { channelId: "2004", receive: "all", history: true },
  ]);

  const history = vi.fn(async () => [{ id: "m1" }]);
  const deferInteraction = vi.fn(async () => {});
  const send = vi.fn(async () => {});
  const conn = await receiver.open("123456789012345678", async (observer) => {
    observer.onReady({
      selfId: "123456789012345678",
      messageContentIntent: true,
      send,
      deferInteraction,
      history,
    });
    return { close: vi.fn() };
  });

  const client = runtime.state.mock.lastCall![1];
  expect(client.messageContentIntent).toBe(true);

  // Thread 3001 and channel 2004 are allowed; parent 2001, mention-only 2002, and non-history 2003 are denied.
  for (const denied of ["2001", "2002", "2003", "9999"]) {
    await expect(client.history(denied, 10)).rejects.toThrow("history_denied");
  }
  await expect(client.history("3001", 51)).rejects.toThrow("history_denied");
  await expect(client.history("3001", 10)).resolves.toEqual([{ id: "m1" }]);
  await expect(client.history("2004", 5)).resolves.toEqual([{ id: "m1" }]);

  await client.deferInteraction("7001", "tok_1");
  expect(deferInteraction).toHaveBeenCalledExactlyOnceWith("7001", "tok_1");

  const pending = client.history("3001", 10);
  conn.close();
  await expect(pending).rejects.toThrow("receiver_stopped");
  await expect(client.deferInteraction("7002", "tok_2")).rejects.toThrow("receiver_stopped");
  await expect(client.send({ channelId: "2004", text: "late" })).rejects.toThrow(
    "receiver_stopped",
  );
  runtime.server.emit("world-stop");
});

test("ownDiscord isolates stale callbacks after rebind", async () => {
  const runtime = {
    server: createServer(),
    owns: vi.fn(() => true),
    accept: vi.fn(),
    state: vi.fn(),
  };
  const receiver = ownDiscord("123456789012345678", runtime);
  const send = vi.fn(async () => {});
  const close = vi.fn();
  const dial = vi.fn(async (_observer: Parameters<Parameters<DiscordReceiver["open"]>[1]>[0]) => ({
    close,
  }));
  const a = await receiver.open("123456789012345678", dial);
  const old = dial.mock.calls[0]![0];
  old.onReady({ selfId: "123456789012345678", send });
  const first = runtime.state.mock.lastCall![1];
  await first.send({ channelId: "2001", text: "ok" });
  a.close();
  await receiver.open("123456789012345678", dial);
  old.onReady({ selfId: "123456789012345678", send });
  old.onError();
  old.onMessage({ channelId: "2001", content: "stale" });
  await expect(first.send({ channelId: "2001", text: "late" })).rejects.toThrow("receiver_stopped");
  expect(runtime.accept).not.toHaveBeenCalled();
  expect(runtime.state).toHaveBeenLastCalledWith("connecting");
  runtime.server.emit("world-stop");
  expect(close).toHaveBeenCalledTimes(2);
});

test("enablePlatforms wires PENGUIN_WORLD_DISCORD + multi-platform hub and guards missing export", async () => {
  const token = "d".repeat(40);
  const dcConfig = {
    applicationId: "123456789012345678",
    guildId: "1001",
    alias: "dc1",
    channels: [
      {
        name: "dev",
        channelId: "2001",
        threadId: "3001",
        thread: "bug-42",
        kind: "group",
        receive: "all",
        history: true,
      },
    ],
  };
  const tgConfig = {
    botId: "777001",
    alias: "tg1",
    channels: [{ name: "ops", chatId: "-10042", kind: "group", receive: "all" }],
  };

  // Reject configs leaking botToken or malformed guildId.
  await expect(
    enablePlatforms(
      { resources: registry(), contributions: {}, effect: vi.fn() },
      {
        WORLD_PORT: await freePort(),
        WORLD_TOKEN: token,
        PENGUIN_WORLD_DISCORD: JSON.stringify({ ...dcConfig, botToken: "secret" }),
      },
    ),
  ).rejects.toThrow("invalid_config");

  await expect(
    enablePlatforms(
      { resources: registry(), contributions: {}, effect: vi.fn() },
      {
        WORLD_PORT: await freePort(),
        WORLD_TOKEN: token,
        PENGUIN_WORLD_DISCORD: JSON.stringify({ ...dcConfig, guildId: "bad-id" }),
      },
    ),
  ).rejects.toThrow("invalid_config");

  // Gracefully rejects when discordReceiver export is absent.
  await expect(
    enablePlatforms(
      { resources: registry(), contributions: {}, effect: vi.fn() },
      {
        WORLD_PORT: await freePort(),
        WORLD_TOKEN: token,
        PENGUIN_WORLD_DISCORD: JSON.stringify(dcConfig),
      },
      async () => ({}),
    ),
  ).rejects.toThrow("missing_world_feature");

  // Multi-platform hub: Telegram + Discord combined under one loopback server.
  const hubServer = createServer();
  const discordReceiver = vi.fn(() => ({
    server: createServer(),
    owns: vi.fn(() => true),
    accept: vi.fn(),
    state: vi.fn(),
  }));
  const telegramReceiver = vi.fn(() => ({
    server: createServer(),
    owns: vi.fn(() => true),
    accept: vi.fn(),
    state: vi.fn(),
  }));
  const hub = vi.fn(() => hubServer);
  const load = vi.fn(async (required: string[]) => {
    expect(required).toContain("telegram.receiver");
    expect(required).toContain("discord.receiver");
    expect(required).toContain("hub");
    return { telegramReceiver, discordReceiver, hub };
  });

  const active = await enablePlatforms(
    { resources: registry(), contributions: {}, effect: vi.fn() },
    {
      WORLD_PORT: await freePort(),
      WORLD_TOKEN: token,
      PENGUIN_WORLD_TELEGRAM: JSON.stringify(tgConfig),
      PENGUIN_WORLD_DISCORD: JSON.stringify(dcConfig),
    },
    load,
  );
  try {
    expect(active?.worldTelegram.accepts("777001")).toBe(true);
    expect(active?.worldDiscord.accepts("123456789012345678")).toBe(true);
    expect(hub).toHaveBeenCalledOnce();
    expect(discordReceiver).toHaveBeenCalledWith(token, dcConfig);
    expect(telegramReceiver).toHaveBeenCalledWith(token, tgConfig);
  } finally {
    active?.release();
  }
});
