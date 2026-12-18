# Discord 接入与平台边界说明

**Gateway 与 REST 传输层解耦。** `library/messaging/src/discord-receiver.ts` 提供独立于具体 SDK 的 Gateway 观察与 REST 动作适配层，`plugins/world-receiver/src/discord.ts` 将其接入 World 范围治理模型。凭证（`botToken`）仅保留在传输层，绝不进入插件或 World 进程。

## 配置格式

先按 [HOST.md](HOST.md) 准备独立运行时，再由操作者设置 `PENGUIN_WORLD_DISCORD`（禁止携带 `botToken` / `token` / `appSecret`）。以下 Snowflake ID 均为合成值：

```json
{
  "applicationId": "123456789012345678",
  "guildId": "1001",
  "alias": "dc1",
  "channels": [
    {
      "name": "dev",
      "channelId": "2001",
      "threadId": "3001",
      "thread": "bug-42",
      "kind": "group",
      "receive": "all",
      "history": true,
      "recent": 10,
      "reply": { "subscription": "dc_bug42", "consumer": "penguin" }
    },
    {
      "name": "dm",
      "channelId": "8001",
      "kind": "private",
      "receive": "all",
      "reply": { "subscription": "dc_dm", "consumer": "penguin" }
    },
    {
      "name": "announce",
      "channelId": "2009",
      "kind": "group",
      "receive": "none",
      "send": true
    }
  ]
}
```

## Discord 独有边界（必须核对）

1. **Message Content Intent（特权意图 `1 << 15`）**：
   - Discord 服务器（Guild）频道中，如果未在 Discord Developer Portal 为该应用开启 **MESSAGE CONTENT INTENT**，Gateway 下发的普通非 `@` 群消息其 `content` 会为空字符串（`@Bot` 提及消息与私聊 DM 除外）。
   - 本适配器在 `onReady(client)` 与每条入站消息中**显式上报 `messageContentIntent: boolean`**；当无该权限且服务器消息正文为空、未提及机器人且无附件时，额外标记 `contentRestricted: true`，避免将权限缺失误判为用户发送空白消息。
2. **3 秒交互确认窗口（Interaction 3s Deadline）**：
   - Discord 对 Slash Command、按钮、下拉菜单等 `INTERACTION_CREATE` 事件要求在 **3 秒内**完成首次响应或 `deferInteraction`（延迟确认），超时后该 Interaction Token 会立即失效（`Unknown interaction`）。
   - 适配器内置 `deferInteraction(interactionId, token)` 辅助方法：按入站接收时间戳严格校验 3000ms 窗口（超时抛出 `interaction_deadline_exceeded`）、禁止重复确认（`interaction_already_deferred`），并在断线或重连后立即吊销旧句柄（`discord_disconnected`）。
3. **Guild → Channel → Thread 与 DM 范围模型**：
   - Discord 的子区（Public Thread / Private Thread / Forum Post）在 REST API 上拥有独立的 Channel Snowflake ID。
   - 入站事件显式区分 `guildId`、父频道 `channelId` 与子区 `threadId`（私聊 `chatKind = "private"` 且无 `guildId`）。
   - 出站发送与回复：当指定 `threadId` 时，REST 目标直接指向该子区 ID，**绝不会在子区失效时静默改发到父频道**。单条消息上限严格限制在 Discord 的 2000 字符以内。
4. **按范围显式授权频道历史（`history`）**：
   - 默认关闭。仅当某条范围配置同时声明 `"history": true` 与 `"receive": "all"` 时才允许读取对应目标的历史消息（单次上限 50 条）。
   - 若配置绑定到具体 `threadId`，历史查询许可仅授予该 `threadId`，**不授予其父频道 `channelId`**；断线时在途请求结果会被立即丢弃并抛出 `receiver_stopped` / `discord_disconnected`。
5. **安全共存与运行时降级**：
   - `owns(event)` 仅接管已声明的频道/子区/私聊范围，同一应用下未声明的其他频道继续交给旧处理器，不发生双回复。
   - 若 World 运行时未声明 `discord.receiver` 特性或缺少 `discordReceiver` 导出，启动以 `incompatible_world_protocol` / `missing_world_feature` 安全退出，不接管任何频道。
