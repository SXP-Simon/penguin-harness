import { describe, expect, it, vi } from "vitest";
import {
  DISCORD_INTENT_MESSAGE_CONTENT,
  DISCORD_INTERACTION_DEADLINE_MS,
  hasMessageContentIntent,
  normalizeDiscordInteractionEvent,
  normalizeDiscordMessageEvent,
  publishDiscord,
  withDiscordReceivers,
  type DiscordApiClient,
  type DiscordGatewayHandlers,
  type DiscordGatewayReceiver,
  type DiscordInboundEvent,
  type DiscordObserver,
  type DiscordTransport,
} from "../src/discord-receiver.js";

const creds = {
  applicationId: "123456789012345678",
  botToken: "discord-secret-never-for-plugins",
  intents: DISCORD_INTENT_MESSAGE_CONTENT,
};

function fixture(opts: { intents?: number; now?: () => number } = {}) {
  const api: DiscordApiClient = {
    botIdentity: vi.fn(async () => ({
      selfId: "123456789012345678",
      selfUsername: "world_discord",
      ...(opts.intents !== undefined
        ? { messageContentIntent: hasMessageContentIntent(opts.intents) }
        : {}),
    })),
    sendMessage: vi.fn(async () => {}),
    deferInteraction: vi.fn(async () => {}),
    channelHistory: vi.fn(async () => [{ id: "1" }]),
  };
  const close = vi.fn();
  const legacy = {
    onMessage: vi.fn(),
    onReady: vi.fn(),
    onError: vi.fn(),
  };
  let handlers!: DiscordGatewayHandlers;
  const transport: DiscordTransport = {
    createClient: vi.fn(async () => api),
    connect: vi.fn(async (_creds, cb) => {
      handlers = cb;
      return { close };
    }),
  };
  const observer: DiscordObserver = {
    owns: (e) => e.channelId === "2001" && e.threadId === "3001",
    onMessage: vi.fn(),
    onReady: vi.fn(),
    onError: vi.fn(),
  };
  const owner: DiscordGatewayReceiver = {
    accepts: (id) => id === creds.applicationId,
    open: vi.fn((_, dial) => dial(observer)),
  };
  return { api, close, legacy, transport, observer, owner, events: () => handlers };
}

describe("Discord receiver transport", () => {
  it("forwards unclaimed applications and rejects ambiguous owners before connect", async () => {
    const { transport, legacy, owner } = fixture();
    expect(withDiscordReceivers(transport, [])).toBe(transport);

    await withDiscordReceivers(transport, [owner]).connect(
      { ...creds, applicationId: "999999999999999999" },
      legacy,
    );
    expect(transport.connect).toHaveBeenCalledTimes(1);

    await expect(
      withDiscordReceivers(transport, [owner, owner]).connect(creds, legacy),
    ).rejects.toThrow("ambiguous_discord_receiver");
    expect(transport.connect).toHaveBeenCalledTimes(1);
  });

  it("normalizes Guild -> Channel -> Thread & DM events and reports Message Content Intent capability", () => {
    const threadMsg = normalizeDiscordMessageEvent(
      creds.applicationId,
      {
        guildId: "1001",
        channelId: "3001",
        parentChannelId: "2001",
        isThread: true,
        messageId: "4001",
        content: "<@123456789012345678> status",
        authorId: "5001",
        authorName: "Alice",
        mentionIds: ["123456789012345678"],
        replyToMessageId: "4000",
      },
      { selfId: creds.applicationId, messageContentIntent: true },
    );
    expect(threadMsg).toMatchObject({
      kind: "message",
      guildId: "1001",
      channelId: "2001",
      threadId: "3001",
      chatKind: "group",
      messageId: "4001",
      messageContentIntent: true,
      mentionsBot: true,
      replyToMessageId: "4000",
    });
    expect(threadMsg?.contentRestricted).toBeUndefined();

    // Without Message Content Intent, empty non-mention guild text is explicitly flagged as contentRestricted.
    const restrictedMsg = normalizeDiscordMessageEvent(
      creds.applicationId,
      {
        guildId: "1001",
        channelId: "2001",
        messageId: "4002",
        content: "",
        authorId: "5002",
      },
      { selfId: creds.applicationId, messageContentIntent: false },
    );
    expect(restrictedMsg).toMatchObject({
      chatKind: "group",
      messageContentIntent: false,
      contentRestricted: true,
    });

    // DM without guildId maps to private chat and is never marked contentRestricted.
    const dmMsg = normalizeDiscordMessageEvent(
      creds.applicationId,
      {
        channelId: "8001",
        messageId: "4003",
        content: "hi dm",
        authorId: "5003",
      },
      { selfId: creds.applicationId, messageContentIntent: false },
    );
    expect(dmMsg).toMatchObject({
      chatKind: "private",
      channelId: "8001",
      messageContentIntent: false,
    });
    expect(dmMsg?.contentRestricted).toBeUndefined();

    const interaction = normalizeDiscordInteractionEvent(
      creds.applicationId,
      {
        guildId: "1001",
        channelId: "3001",
        parentChannelId: "2001",
        isThread: true,
        interactionId: "7001",
        interactionToken: "tok_abc123",
        interactionType: 3,
        action: "approve",
        value: "yes",
        targetMessageId: "4001",
        authorId: "5001",
      },
      10_000,
    );
    expect(interaction).toMatchObject({
      kind: "interaction",
      guildId: "1001",
      channelId: "2001",
      threadId: "3001",
      interactionId: "7001",
      action: "approve",
      value: "yes",
      targetMessageId: "4001",
      receivedAtMs: 10_000,
    });
  });

  it("selectively intercepts owned thread scopes, routes replies/proactive sends, and isolates legacy scopes", async () => {
    const { api, close, legacy, transport, observer, owner, events } = fixture();
    const conn = await withDiscordReceivers(transport, [owner]).connect(creds, legacy);
    events().onReady?.();
    await vi.waitFor(() => expect(observer.onReady).toHaveBeenCalledOnce());

    const client = vi.mocked(observer.onReady).mock.calls[0]![0];
    expect(client.selfId).toBe(creds.applicationId);
    expect(client.messageContentIntent).toBe(true);

    const ownedEvent: DiscordInboundEvent = {
      kind: "message",
      applicationId: creds.applicationId,
      guildId: "1001",
      channelId: "2001",
      threadId: "3001",
      chatKind: "group",
      messageId: "4001",
      content: "hello thread",
      messageContentIntent: true,
    };
    const siblingEvent: DiscordInboundEvent = {
      ...ownedEvent,
      threadId: "3002",
      messageId: "4002",
    };

    await events().onMessage(ownedEvent);
    await events().onMessage(siblingEvent);
    expect(observer.onMessage).toHaveBeenCalledExactlyOnceWith(ownedEvent);
    expect(legacy.onMessage).toHaveBeenCalledExactlyOnceWith(siblingEvent);

    // Reply inside a thread targets threadId (Discord threads are channels), never parent channelId.
    await client.send({
      channelId: "2001",
      threadId: "3001",
      replyToMessageId: "4001",
      text: "replying in thread",
    });
    expect(api.sendMessage).toHaveBeenCalledWith({
      channelId: "3001",
      replyToMessageId: "4001",
      text: "replying in thread",
    });

    // Proactive send to a normal channel without threadId targets channelId directly.
    await client.send({
      channelId: "2009",
      text: "daily summary",
    });
    expect(api.sendMessage).toHaveBeenCalledWith({
      channelId: "2009",
      text: "daily summary",
    });

    // Outage revokes old client and suppresses sensitive error details.
    events().onError?.(new Error("token-leaked"));
    expect(observer.onError).toHaveBeenCalledWith();
    await expect(client.send({ channelId: "2009", text: "stale" })).rejects.toThrow(
      "discord_disconnected",
    );

    conn.close();
    conn.close();
    expect(close).toHaveBeenCalledOnce();
  });

  it("enforces Discord's 3-second interaction defer deadline and single-defer semantics", async () => {
    let clock = 50_000;
    const { api, legacy, transport, observer, owner, events } = fixture({ now: () => clock });
    const conn = await withDiscordReceivers(transport, [owner], { now: () => clock }).connect(
      creds,
      legacy,
    );
    events().onReady?.();
    await vi.waitFor(() => expect(observer.onReady).toHaveBeenCalledOnce());
    const client = vi.mocked(observer.onReady).mock.calls[0]![0];

    const fastInteraction: DiscordInboundEvent = {
      kind: "interaction",
      applicationId: creds.applicationId,
      guildId: "1001",
      channelId: "2001",
      threadId: "3001",
      chatKind: "group",
      interactionId: "7001",
      interactionToken: "tok_fast",
      interactionType: 3,
      action: "confirm",
      receivedAtMs: clock,
    };
    await events().onMessage(fastInteraction);

    clock += 1_500;
    await client.deferInteraction!("7001", "tok_fast");
    expect(api.deferInteraction).toHaveBeenCalledExactlyOnceWith("7001", "tok_fast");
    await expect(client.deferInteraction!("7001", "tok_fast")).rejects.toThrow(
      "interaction_already_deferred",
    );

    const slowInteraction: DiscordInboundEvent = {
      ...fastInteraction,
      interactionId: "7002",
      interactionToken: "tok_slow",
      receivedAtMs: clock,
    };
    await events().onMessage(slowInteraction);
    clock += DISCORD_INTERACTION_DEADLINE_MS + 1;
    await expect(client.deferInteraction!("7002", "tok_slow")).rejects.toThrow(
      "interaction_deadline_exceeded",
    );

    conn.close();
  });

  it("discards in-flight history reads on disconnect and validates send bounds", async () => {
    const { api, legacy, transport, observer, owner, events } = fixture();
    let finishHistory!: (v: unknown) => void;
    api.channelHistory = vi.fn(
      () =>
        new Promise((resolve) => {
          finishHistory = resolve;
        }),
    );
    const conn = await withDiscordReceivers(transport, [owner]).connect(creds, legacy);
    events().onReady?.();
    await vi.waitFor(() => expect(observer.onReady).toHaveBeenCalledOnce());
    const client = vi.mocked(observer.onReady).mock.calls[0]![0];

    await expect(client.history!("3001", 51)).rejects.toThrow("invalid_history");
    const pending = client.history!("3001", 10);
    events().onError?.(new Error("gateway_closed"));
    finishHistory([{ id: "m1" }]);
    await expect(pending).rejects.toThrow("discord_disconnected");

    await expect(
      publishDiscord(api, { channelId: "2001", text: "a".repeat(2001) }),
    ).rejects.toThrow("invalid_discord_part");
    await expect(
      publishDiscord(api, { channelId: "not-snowflake", text: "hi" }),
    ).rejects.toThrow("invalid_discord_part");

    conn.close();
  });
});
