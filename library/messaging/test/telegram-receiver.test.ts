import { describe, expect, it, vi } from "vitest";
import { TelegramConnector } from "../src/telegram-connector.js";
import {
  publishTelegram,
  telegramInboundEventOf,
  telegramTopicIdOf,
  withTelegramReceivers,
  withTelegramReceiverStream,
  type TelegramGatewayReceiver,
  type TelegramObserver,
  type TelegramStreamHandlers,
  type TelegramStreamSource,
} from "../src/telegram-receiver.js";
import {
  TelegramApiError,
  type TelegramBotClient,
  type TelegramBotUser,
  type TelegramMessage,
  type TelegramTransport,
  type TelegramUpdate,
} from "../src/telegram-api.js";

const creds = { botToken: "777001:secret_token_never_for_plugins" };
const me: TelegramBotUser = {
  id: 777001,
  username: "world_tg_bot",
  can_read_all_group_messages: true,
};

function makeBotClient(): TelegramBotClient {
  return {
    getMe: vi.fn(async () => me),
    getWebhookInfo: vi.fn(async () => ({ url: "" })),
    sendMessage: vi.fn(async () => {}),
    getUpdates: vi.fn(async () => []),
    getFileBytes: vi.fn(async () => ({ data: Buffer.alloc(0), filePath: "file.bin" })),
    sendPhoto: vi.fn(async () => {}),
    sendDocument: vi.fn(async () => {}),
  };
}

function streamFixture() {
  const bot = makeBotClient();
  const close = vi.fn();
  const legacy = {
    onReady: vi.fn(),
    onError: vi.fn(),
    onUpdate: vi.fn(),
  };
  let handlers!: TelegramStreamHandlers;
  const source: TelegramStreamSource = {
    connect: vi.fn(async (_creds, cb) => {
      handlers = cb;
      return { close };
    }),
  };
  const observer: TelegramObserver = {
    owns: (e) => e.chatId === "-10042" && e.threadId === "9",
    onMessage: vi.fn(),
    onReady: vi.fn(),
    onError: vi.fn(),
  };
  const owner: TelegramGatewayReceiver = {
    accepts: (botId) => botId === "777001",
    open: vi.fn((_, dial) => dial(observer)),
  };
  return { bot, close, legacy, source, observer, owner, events: () => handlers };
}

describe("Telegram receiver transport", () => {
  it("forwards unclaimed bots and rejects conflicting owners before dialing", async () => {
    const { source, legacy, owner } = streamFixture();
    expect(withTelegramReceiverStream(source, [])).toBe(source);

    await withTelegramReceiverStream(source, [owner]).connect(
      { botToken: "999999:other_secret" },
      legacy,
    );
    expect(source.connect).toHaveBeenCalledTimes(1);

    await expect(
      withTelegramReceiverStream(source, [owner, owner]).connect(creds, legacy),
    ).rejects.toThrow("ambiguous_telegram_receiver");
    expect(source.connect).toHaveBeenCalledTimes(1);
  });

  it("handles private chats, groups, forum topics, non-forum reply chains, and private topics cleanly", () => {
    const privateMsg: TelegramMessage = {
      message_id: 10,
      chat: { id: 5001, type: "private" },
      text: "hello dm",
      from: { id: 5001, first_name: "Alice", username: "alice" },
    };
    const privateTopicMsg: TelegramMessage = {
      message_id: 11,
      chat: { id: 5001, type: "private" },
      message_thread_id: 88,
      is_topic_message: true,
      text: "private topic msg",
      from: { id: 5001, first_name: "Alice" },
    };
    const privatePlainReply: TelegramMessage = {
      message_id: 12,
      chat: { id: 5001, type: "private" },
      message_thread_id: 10,
      reply_to_message: { message_id: 10 },
      text: "plain reply in dm",
    };
    const forumTopicMsg: TelegramMessage = {
      message_id: 20,
      chat: { id: -10042, type: "supergroup", is_forum: true },
      message_thread_id: 9,
      is_topic_message: true,
      text: "@WORLD_TG_BOT check build",
      entities: [{ type: "mention", offset: 0, length: 13 }],
      from: { id: 901, first_name: "Bob" },
    };
    const nonForumReplyMsg: TelegramMessage = {
      message_id: 21,
      chat: { id: -10042, type: "supergroup", is_forum: false },
      message_thread_id: 15,
      reply_to_message: { message_id: 15 },
      text: "ordinary reply chain",
    };

    expect(telegramTopicIdOf(privateMsg)).toBeUndefined();
    expect(telegramTopicIdOf(privateTopicMsg)).toBe(88);
    expect(telegramTopicIdOf(privatePlainReply)).toBeUndefined();
    expect(telegramTopicIdOf(forumTopicMsg)).toBe(9);
    expect(telegramTopicIdOf(nonForumReplyMsg)).toBeUndefined();

    expect(
      telegramInboundEventOf("777001", { update_id: 1, message: privateMsg }, me),
    ).toMatchObject({
      botId: "777001",
      chatId: "5001",
      chatKind: "private",
      messageId: "10",
      text: "hello dm",
      senderId: "5001",
      senderUsername: "alice",
    });

    expect(
      telegramInboundEventOf("777001", { update_id: 2, message: privateTopicMsg }, me),
    ).toMatchObject({
      chatId: "5001",
      chatKind: "private",
      threadId: "88",
      isTopicMessage: true,
    });

    expect(
      telegramInboundEventOf("777001", { update_id: 3, message: forumTopicMsg }, me),
    ).toMatchObject({
      chatId: "-10042",
      chatKind: "group",
      isForum: true,
      threadId: "9",
      mentionsBot: true,
      leadingMentionBot: true,
    });

    expect(
      telegramInboundEventOf("777001", { update_id: 4, message: nonForumReplyMsg }, me),
    ).toMatchObject({
      chatId: "-10042",
      chatKind: "group",
      replyToMessageId: "15",
    });
    expect(
      telegramInboundEventOf("777001", { update_id: 4, message: nonForumReplyMsg }, me)?.threadId,
    ).toBeUndefined();
  });

  it("selectively intercepts owned topics, exposes selfId/selfUsername/send, and revokes on error or close", async () => {
    const { bot, close, legacy, source, observer, owner, events } = streamFixture();
    const conn = await withTelegramReceiverStream(source, [owner]).connect(creds, legacy);
    expect(owner.open).toHaveBeenCalledWith("777001", expect.any(Function));

    // Reject a second dial on the same receiver open.
    const dial = vi.mocked(owner.open).mock.calls[0]![1];
    await expect(dial(observer)).rejects.toThrow("telegram_already_dialed");

    events().onReady?.(me, bot);
    expect(observer.onReady).toHaveBeenCalledOnce();
    expect(legacy.onReady).toHaveBeenCalledOnce();
    const client = vi.mocked(observer.onReady).mock.calls[0]![0];
    expect(client.selfId).toBe("777001");
    expect(client.selfUsername).toBe("world_tg_bot");

    const ownedUpdate: TelegramUpdate = {
      update_id: 100,
      message: {
        message_id: 55,
        chat: { id: -10042, type: "supergroup", is_forum: true },
        message_thread_id: 9,
        is_topic_message: true,
        text: "owned message",
      },
    };
    const unmanagedUpdate: TelegramUpdate = {
      update_id: 101,
      message: {
        message_id: 56,
        chat: { id: -10042, type: "supergroup", is_forum: true },
        message_thread_id: 10,
        is_topic_message: true,
        text: "legacy topic message",
      },
    };

    await events().onUpdate(ownedUpdate, bot, me);
    await events().onUpdate(unmanagedUpdate, bot, me);
    expect(observer.onMessage).toHaveBeenCalledOnce();
    expect(legacy.onUpdate).toHaveBeenCalledExactlyOnceWith(unmanagedUpdate, bot, me);

    await client.send({
      chatId: "-10042",
      text: "<b>done</b>",
      replyToMessageId: "55",
      threadId: "9",
      parseMode: "HTML",
    });
    expect(bot.sendMessage).toHaveBeenCalledWith({
      chatId: "-10042",
      text: "<b>done</b>",
      replyToMessageId: 55,
      messageThreadId: 9,
      parseMode: "HTML",
    });

    // Outage revokes previous client without leaking error details to observer.
    events().onError?.(new Error("sensitive_token_error"));
    expect(observer.onError).toHaveBeenCalledWith();
    expect(legacy.onError).toHaveBeenCalledOnce();
    await expect(client.send({ chatId: "-10042", text: "late" })).rejects.toThrow(
      "telegram_disconnected",
    );

    conn.close();
    conn.close();
    expect(close).toHaveBeenCalledOnce();
    await events().onUpdate(ownedUpdate, bot, me);
    expect(observer.onMessage).toHaveBeenCalledOnce();
  });

  it("degrades HTML parse refusal to plain text while preserving threadId, and rejects bad inputs", async () => {
    const bot = makeBotClient();
    vi.mocked(bot.sendMessage).mockRejectedValueOnce(
      new TelegramApiError("Bad Request: can't parse entities", 400),
    );
    await publishTelegram(bot, {
      chatId: "-10042",
      text: "<bad>",
      threadId: "9",
      parseMode: "HTML",
    });
    expect(bot.sendMessage).toHaveBeenNthCalledWith(1, {
      chatId: "-10042",
      text: "<bad>",
      messageThreadId: 9,
      parseMode: "HTML",
    });
    expect(bot.sendMessage).toHaveBeenNthCalledWith(2, {
      chatId: "-10042",
      text: "<bad>",
      messageThreadId: 9,
    });

    await expect(publishTelegram(bot, { chatId: "@channel", text: "nope" })).rejects.toThrow(
      "invalid_telegram_part",
    );
    await expect(publishTelegram(bot, { chatId: "123", text: "   " })).rejects.toThrow(
      "invalid_telegram_part",
    );
    await expect(
      publishTelegram(bot, { chatId: "123", text: "ok", parseMode: "RTF" }),
    ).rejects.toThrow("invalid_telegram_parse_mode");
    await expect(
      publishTelegram(bot, { chatId: "123", text: "ok", threadId: "abc" }),
    ).rejects.toThrow("invalid_telegram_thread_id");
  });

  it("shares TelegramConnector's live polling loop via withTelegramReceivers without interfering with legacy chats", async () => {
    const bot = makeBotClient();
    let pollStep = 0;
    let releaseWait!: () => void;
    const parked = new Promise<TelegramUpdate[]>((resolve) => {
      releaseWait = () => resolve([]);
    });
    vi.mocked(bot.getUpdates).mockImplementation(async ({ offset, signal }) => {
      pollStep++;
      if (offset === -1) return [];
      if (pollStep === 2) {
        return [
          {
            update_id: 500,
            message: {
              message_id: 1,
              chat: { id: 5001, type: "private" },
              message_thread_id: 77,
              is_topic_message: true,
              text: "world private topic",
            },
          },
          {
            update_id: 501,
            message: {
              message_id: 2,
              chat: { id: 5002, type: "private" },
              text: "legacy dm",
            },
          },
        ];
      }
      signal.addEventListener("abort", () => releaseWait(), { once: true });
      return parked;
    });

    const baseTransport: TelegramTransport = { createClient: () => bot };
    const observer: TelegramObserver = {
      owns: (e) => e.chatId === "5001" && e.threadId === "77",
      onMessage: vi.fn(),
      onReady: vi.fn(),
      onError: vi.fn(),
    };
    const receiver: TelegramGatewayReceiver = {
      accepts: (id) => id === "777001",
      open: vi.fn((_, dial) => dial(observer)),
    };

    const connector = new TelegramConnector(withTelegramReceivers(baseTransport, [receiver]), {
      retryDelayMs: () => 5,
    });
    const legacyOnMessage = vi.fn();
    const conn = await connector.connect(
      { botToken: creds.botToken },
      { onMessage: legacyOnMessage },
    );
    try {
      await vi.waitFor(() => {
        expect(observer.onReady).toHaveBeenCalledOnce();
        expect(observer.onMessage).toHaveBeenCalledOnce();
        expect(legacyOnMessage).toHaveBeenCalledOnce();
      });
      expect(observer.onMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: "5001",
          chatKind: "private",
          threadId: "77",
          text: "world private topic",
        }),
      );
      expect(legacyOnMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: "5002",
          chatKind: "direct",
          text: "legacy dm",
        }),
      );
    } finally {
      conn.close();
    }
  });
});
