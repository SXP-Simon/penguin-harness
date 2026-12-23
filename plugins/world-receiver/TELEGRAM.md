# Telegram 接入与范围隔离说明

**复用 Penguin 既有的 Telegram Bot 长轮询（`getUpdates`）连接。** 凭证（`botToken`）仅留在 Penguin 账号绑定层，不传递给 World 或插件。World 接收端仅接管配置中显式声明的会话与话题，未接管的私聊、群和相邻话题继续走原 Telegram 消息桥。

## 配置格式

先按 [HOST.md](HOST.md) 准备独立运行时，再由操作者设置 `PENGUIN_WORLD_TELEGRAM`（禁止携带 `botToken` / `token` / `appSecret`）。`botId` 取自 BotFather 令牌冒号前的纯数字机器人 ID。以下示例均为合成值：

```json
{
  "botId": "777001",
  "alias": "tg1",
  "channels": [
    {
      "name": "ops",
      "chatId": "-10042",
      "kind": "group",
      "topicId": "9",
      "topic": "deploy",
      "receive": "all",
      "recent": 10,
      "reply": { "subscription": "tg_ops_9", "consumer": "penguin" }
    },
    {
      "name": "dm",
      "chatId": "5001",
      "kind": "private",
      "topicId": "88",
      "topic": "inbox",
      "receive": "all",
      "reply": { "subscription": "tg_dm_88", "consumer": "penguin" }
    },
    {
      "name": "alerts",
      "chatId": "-10099",
      "kind": "group",
      "receive": "none",
      "send": true
    }
  ]
}
```

## 平台范围与边界

- **私聊 / 群 / 超级群 / 论坛话题 / 私聊话题**：
  - 超级群论坛话题仅在 `chat.is_forum === true` 且 `is_topic_message === true` 时提取 `message_thread_id`；非论坛群中的普通回复链不会误判为话题。
  - 论坛群的 General 话题不带 `is_topic_message`，不填 `topicId`。
  - 私聊话题（Telegram Bot API 私有话题模式）仅在 `chat.type === "private"` 且 `is_topic_message === true` 时提取 `threadId`，普通私聊回复链保持无话题状态。
- **话题严格隔离（绝不降级到 General）**：
  - 与旧消息桥不同，World 接收端在向已配置 `threadId` 外发消息时，若 Telegram 返回 `400 Bad Request: message thread not found`，会直接失败报错，**绝不会静默改发到父群的 General 话题**。
  - 若指定了 `parseMode`（`HTML` / `Markdown` / `MarkdownV2`）且 Telegram 返回 `400` 解析拒绝，会在保留原 `message_thread_id` 的前提下仅降级一次为纯文本重发；遇到 `429` 限流或网络异常绝不盲目重试。
- **单 Poller 与群隐私模式**：
  - 每个 Bot Token 在 Telegram 侧只能由一个 `getUpdates` 轮询者持有（冲突会返回 `409`），且与 Webhook 互斥。共享 Penguin 既有连接即可避免多进程争抢。
  - 群默认受 BotFather 隐私模式限制：关闭隐私模式（`can_read_all_group_messages = true`）或将机器人设为群管理员后，`receive = "all"` 才能收到非 `@` 消息。
- **运行时特性降级保护**：
  - 插件启动时通过 `negotiate` 协商 `telegram.receiver`（同时启用多平台时协商 `hub`），并校验 `telegramReceiver` 导出存在；若当前 World 运行时版本尚未提供该特性，启动安全失败并释放接管，原 Telegram 消息桥继续可用。
- **单条文本上限**：Telegram Bot API 单条消息正文上限为 4096 UTF-16 字符，超出或非法 `chatId` 会在发送前直接拒绝。
