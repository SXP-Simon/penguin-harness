---
title: Remote control
description: Connect a conversation to a Feishu, Telegram, QQ or WeChat bot, and talk to its agent from that app.
---

Remote control connects a conversation to a bot on Feishu, Telegram, QQ or WeChat. You can ask the agent questions and receive replies in your chat app. PenguinHarness opens the connection to the messaging platform itself, so you need no public address or callback URL.

- To connect a bot, follow the section for your app: [Connect Feishu](#connect-feishu), [Connect Telegram](#connect-telegram), [Connect QQ](#connect-qq) or [Connect WeChat](#connect-wechat).
- To learn what arrives where once a bot is connected, see [After you connect](#after-you-connect).
- Before you connect a bot that other people can message, read [Security](#security).

## Before you begin

- **The conversation has started.** Remote control belongs to a conversation, and a conversation exists only after its first message. In a new, unsent chat, the panel shows "Available once the conversation starts".
- **You are the Project owner.** Only the owner can save credentials, scan a QR code, and turn a connection on or off. Other members can open the settings, see the status, and run the tests.
- **PenguinHarness is running.** The connection lives in the PenguinHarness server or desktop app. While it is stopped, the bot does not answer.

## Open remote control

Remote control is available from the conversation's menu in the sidebar and as a side panel next to the chat. The dialog and the panel hold the same settings.

### Open the dialog

1. In the sidebar, right-click the conversation. You can also hover over it and select **More** (the "…" button), press Shift+F10, or press and hold the row on a touch screen.
2. Select **Remote control**. The **Remote control** dialog opens.

In company mode, a desk conversation's menu offers **Remote control** too.

### Open the side panel

Use any of these:

- In the top-right corner of the chat, select **Right sidebar**, then pick **Remote control**.
- In the side panel, select **Add panel** (+), then pick **Remote control**.
- Open the floating **Shortcuts** button and select the paper-plane entry, **Remote control**.

## Remote control settings

The settings run from top to bottom in this order:

| Setting | What it does |
| --- | --- |
| Channel tabs | **Feishu**, **Telegram**, **QQ** and **WeChat**, along the top of the dialog. Each channel keeps its own saved settings for this conversation. |
| **Enable connection** | Turns the connection on or off. Turning it on binds the bot to this conversation; turning it off releases the bot. Saved credentials stay either way. |
| **Connection status** | **Not connected**, **Connecting**, **Connected** or **Connection error**, plus when the last message arrived and the last connection or delivery problem. On WeChat it also says when replies are waiting to be sent. The status refreshes on its own. |
| **Test connection** | Checks that the saved or typed credentials sign in, and reports the response time. |
| **Send test message** | Sends a short message to the most recent chat. The bot must be connected and have received a message. QQ also needs an open reply window and a reply left to send. |
| Channel fields | The credentials for the selected channel. See the section for your channel: [Feishu](#connect-feishu), [Telegram](#connect-telegram), [QQ](#connect-qq) or [WeChat](#connect-wechat). |
| **Final reply only** | Off by default. See [Delivery options](#delivery-options). |
| **One message per line** | Off by default. See [Delivery options](#delivery-options). |
| **Render Markdown** | On by default. See [Delivery options](#delivery-options). |
| **Save** | Saves the credentials and the delivery options. Saving does not turn the connection on or off. |

Below the form, three collapsed sections explain the selected channel: **Set up the bot** (the setup steps and an **Open tutorial** link), **What binding does**, and **Troubleshooting**.

When the **Enable connection** switch is greyed out, a line under the test buttons says why: the credentials are not saved yet, the form has unsaved changes, or another channel of this conversation is already enabled. Selecting the greyed-out switch also says what is missing (a scan, the credentials, a save, or another channel to turn off first) and, for the first three, moves the focus to where you do it.

A saved secret is never shown again. Leave its field empty to keep it. To delete it, turn off the connection, select the clear option under the field, such as **Clear stored App Secret** or **Clear stored Bot Token**, and select **Save**.

## Connect Feishu

**Before you begin**

- A Feishu or Lark account that can create a self-built app in the developer console.

1. In the [Feishu developer console](https://open.feishu.cn/app), create a self-built app.
2. Enable the bot capability for the app.
3. Subscribe to the message-receive event, and set the subscription mode to long connection.
4. In PenguinHarness, open **Remote control** for the conversation and select the **Feishu** tab.
5. From the app's credentials page, copy the App ID and App Secret into **App ID** and **App Secret**.
6. If you use Lark, change **API domain** to `https://open.larksuite.com`. The default, `https://open.feishu.cn`, is for Feishu.
7. Select **Save**.
8. In the developer console, publish an app version and get it approved.
9. Turn on **Enable connection**, and wait for **Connected**.
10. In Feishu, send the bot a message.

The bot works in direct chats and in groups. When a message starts by mentioning the bot, the mention is removed before the text reaches the agent.

To receive images and files, the Feishu app needs the permission to read message resources in addition to receiving messages. If the permission is missing, the bot replies with the permissions to grant and a link to the developer console.

## Connect Telegram

**Before you begin**

- A Telegram account.

1. In Telegram, open [@BotFather](https://t.me/BotFather) and send `/newbot` to create a bot.
2. Name the bot as prompted, and copy the Bot Token that @BotFather returns.
3. In PenguinHarness, open **Remote control** for the conversation and select the **Telegram** tab.
4. Paste the token into **Bot Token**. A Bot Token looks like `<digits>:<secret>`.
5. Select **Save**.
6. Turn on **Enable connection**, and wait for **Connected**.
7. In Telegram, find the bot and send it a message.

**Test connection** names the bot the token signs in as. If the bot's Group Privacy setting is on, the result also warns that the bot receives no ordinary messages in groups where it is not an administrator. See [Troubleshooting](#troubleshooting).

In a forum group, replies stay in the topic the message came from. Telegram channel posts are not supported; the bot handles groups and direct chats.

A Bot Token can serve only one program at a time. Do not use the same token in another PenguinHarness server or bot script while the connection is on.

## Connect QQ

**Before you begin**

- A bot on the [QQ open platform](https://q.qq.com/qqbot/dashboard/). Register as a developer there to create one.
- In the bot's development settings, the event subscription mode is set to WebSocket, with the callback URL left empty.
- For sandbox testing, add your QQ account or test group to the sandbox allowlist.

> [!WARNING]
> By default, direct chats and groups share the bound conversation's history. If several people use the bot, set up separate conversations as described below before you enable the connection.

You can give PenguinHarness the bot's credentials by scanning a QR code or by entering them by hand.

### Connect with a QR code

1. In PenguinHarness, open **Remote control** for the conversation and select the **QQ** tab.
2. Select **Connect by QR**.
3. Scan the code with QQ on your phone.
4. On the page that opens, pick the bot to authorize, and confirm. PenguinHarness saves the credentials and shows "Saved the credentials for bot {appId} — the connection can be enabled now".
5. Turn on **Enable connection**, and wait for **Connected**.
6. Send the bot a direct message or @mention it in a QQ group.

### Enter the credentials by hand

1. On the QQ open platform, copy the App ID and App Secret from the bot's development settings page.
2. In PenguinHarness, open **Remote control**, select the **QQ** tab, and under **Or enter them by hand**, fill in **App ID** and **App Secret**.
3. Select **Save**.
4. Turn on **Enable connection**, and wait for **Connected**.
5. Send the bot a direct message or @mention it in a QQ group.

### Messaging on QQ

- Send a direct message or @mention the bot in a group. Set the group to send the bot mentions only. This connection handles `GROUP_AT_MESSAGE_CREATE` and ignores `GROUP_MESSAGE_CREATE`, including mentions delivered only through that event.
- A Task started in QQ replies to the original message in its own chat, even if another group writes while the Task is queued. Replies stop if the connection is no longer valid. This connection sends no proactive messages and does not mirror Tasks started in the Web App.
- The connection filters recent redeliveries by message ID. Identical text with a new ID counts as a new message. After a restart or once an ID leaves the cache, an old message may be processed again.
- The **60-minute** reply window starts when the original message is sent. Queue time counts. With **Final reply only** on, the final reply cannot be sent if the window closes before the run finishes. Each new message has its own window.
- This connection allows up to 4 replies per direct message or 5 per group message. Files and plain-text retries count too. The last reply may combine or shorten the remaining text. Once the replies run out, even a notice about a failed file may not reach the chat.
- Text, images and files travel in both directions. The agent can read voice messages only when QQ supplies a transcript. Quoted text, when available, reaches the agent as a blockquote.

### Separate conversations for QQ chats (optional)

Create a dedicated agent in the same Project and turn off **Enable memory** (`memory.enabled = false`) to prevent User memory from being shared across chats. The server checks this setting for each turn. Each direct chat and each group gets a separate Session and Workspace. Members of the same group share its history. New isolated Sessions use the `deny-all` approval mode.

Create `qqbot.json` in the server's [data root](/configuration) (`PENGUIN_HOME`). Replace the three IDs below with those of the Project, the original Session bound to the bot and the dedicated agent. Add one entry per binding, save the file and re-enable the connection.

```json
[
  {
    "projectId": "my-project",
    "sessionId": "bound-session-id",
    "agentId": "qq-agent",
    "quietMs": 800,
    "privatePreferences": false,
    "groupHours": [[9, 12], [18, 21]],
    "allowMentionsOutsideHours": false,
    "restHours": [23, 7],
    "groupRules": {
      "a1b2c3d4e5": {
        "groupHours": [9, 18],
        "restHours": [12, 14],
        "dailyTurns": 15
      }
    },
    "dailyTurns": 100
  }
]
```

- `quietMs` sets how long to wait between consecutive messages from one sender in the same chat, from 0 to 5000 milliseconds. Send `等我发完` on its own to hold a turn for up to two minutes. The same sender can finish with `好了`. Unfinished turns are discarded when the wait expires.
- `groupHours` uses whole hours in Beijing time (UTC+8), inclusive of the start and exclusive of the end. Use `[9, 18]` for one interval or the example above for several. `[22, 7]` runs overnight and `[0, 24]` covers the whole day. Direct chats are unaffected.
- `allowMentionsOutsideHours` defaults to `false`. Set it to `true` to accept group mentions outside these hours. The rest schedule still applies.
- `dailyTurns` caps turns across all direct chats and groups on this binding, from 0 to 10000. It resets at midnight in Beijing. A batch counts as one turn. Failed attempts may also count.

Optional `restHours` uses the same format as `groupHours`. Rest takes priority over mentions and stop commands. The platform may still deliver events. The local connector discards resting group events before recording a contact or a reply anchor. When the original timestamp is available, reopening the window also ignores delayed events sent during rest. Earlier tasks may still finish. Direct chats stay open.

Optional `groupRules` uses the last ten characters of the original group session title (for example, `QQ 群聊 · a1b2c3d4e5`). Replace the example key or remove the entire field. This short label selects local settings only. It cannot verify a member's identity. Check it again after changing the binding or the dedicated Agent.

- Group values for `groupHours` and `allowMentionsOutsideHours` override the corresponding defaults independently. Per-group rest adds to the binding-wide rest periods.
- A group's `dailyTurns` is an additional cap. Zero blocks new tasks for that group. Counts begin when the cap is enabled, survive reconnects and reset at Beijing midnight. Refused group turns do not reduce the remaining total. In the example, the group may use at most 15 of the 100 turns. A turn can involve multiple model requests and variable fees.

#### Keeping a name and food preferences in one direct chat

`privatePreferences` is off by default. Set it to `true` in the example and reconnect to carry a person's stated name and foods to avoid into a new direct Session. Keep shared User Memory disabled. Tell participants what you store and how they can clear it.

| Send separately in a direct chat | Effect |
| --- | --- |
| `以后叫我小林` | Save or replace one short name |
| `我不吃香菜` | Add a food to avoid, up to eight. To correct a list, clear it and add each item separately |
| `查看我的偏好`, `查看我的称呼`, `查看我的忌口` | Inspect both saved fields, just the name, or just the foods. Empty fields are indicated. Queries count toward the daily limit |
| `/新会话` | Start with an empty conversation and keep both preferences |
| `忘记我的称呼`, `忘记我的忌口`, `忘记我的偏好` | Clear the name, the list or both and start a new Session |

Only a limited set of complete Chinese sentences is recognized. Names can contain one to six Han characters or up to sixteen ASCII letters, digits, hyphens and underscores starting with a letter. A food can contain one to eight Han characters. Quotes, forwards, transcripts, attachments and batched messages cannot change preferences. Wait for one reply before sending the next statement. The server handles explicit lookups, saves, switches and erasures directly without running the model. They normally count toward the daily limit. At that limit the sender can still clear an existing field or revoke pending input in their own direct chat. This does not grant additional turns for conversation, writes, switching or repeated erasures of an empty profile. The per-minute limit for creating Sessions still applies. If the server says the operation did not complete, try again later. Messages that reached QQ cannot be recalled. After opting in, direct messages without a source timestamp and those sent at or before the last switch command stay out of the new conversation.

Messages such as “我不吃香菜别记” (do not save it), “我不吃芹菜到周末” (until the weekend) and “以后叫我小林两天” (for two days) stay in the current conversation without adding or replacing a preference. The checks cover common time limits, opt-outs, reported speech and questions. If an older release stored such values, you can inspect them with `查看我的偏好` and clear them using the table above. Flagged older values are excluded from preference context sent to the model.

A one-turn request such as “这次别用我的偏好，晚饭吃什么？” skips both saved fields for that answer. The same precaution applies to common requests to choose food for someone else or draft a group announcement. This check uses a limited set of Chinese phrases. It cannot remove information already in the chat or supplied in the question. The profile remains available on the next personal request. A draft stays in the direct chat.

If the same person sends a question in several plain text messages in one direct chat, the server selects relevant preferences when the answer starts. A dinner request followed by “something light” can include the food list alone. After “等我发完”, the server waits for “好了”. A batch containing a quote, forward, attachment, explicit correction or recognized save, switch or erase command gets no preference context. Send a change on its own and wait for confirmation.

A short question about an existing record, such as “上次我让你怎么称呼我”, can receive a direct answer. Recommendations, compound requests and questions needing chat history still go to the model. Direct receipts do not enter the model history.

The local database holds these fields alongside the route. They are specific to the binding, dedicated Agent and direct chat. Groups, other direct chats and new bindings cannot look up these fields. Relevant turns can send the corresponding fields to the model. Keep these child Sessions separate from other channels. Clearing a preference leaves old Sessions, logs, backups and text previously sent to the model intact.

**Erasure remains available while paused.** If a binding previously had preferences enabled, turning the setting off uses a separate direct Session. Ordinary chats stop saving or attaching preferences. The switch alone retains the earlier fields. The owner can still send one of the three erase commands above on its own in the original direct chat. After confirmation, both the current chat and a later reactivation use fresh Sessions. Erasing just the name preserves foods to avoid on reactivation. At the daily cap, only an existing field can be cleared while paused. If the operation reports that it did not finish, the field may already be gone but the Session switch may have failed. Try the same command again later.

#### Replays, stopping and quotes

Isolated bindings keep digests of the last 512 handled message identifiers to filter replays across restarts. They contain no message text and cannot grant permission to reply. A new ID with the same text still counts as a new question. Older replays, crashes and delivery outcomes remain outside this guarantee.

Send `不用了` or `停止回复` on its own in the same chat to block unsent replies to your latest turn. In a group, @mention the bot as usual. You can cancel outside normal group hours except during rest. Cancellation cannot recall sent messages and does not guarantee deletion of records or interruption of work already in progress.

In an isolated group chat, the first text reply can show a quote when a valid message index is available. The agent gets a group-specific alias for a quoted author only if recent records in this group identify a single source. Those temporary records can be lost on disconnect or restart.

A forwarded chat is readable only to the extent that the platform includes its contents. Visible names may distinguish statements but cannot verify group membership. If only a title survives, supply the relevant lines. Parsing checks up to 64 elements, five child levels and 6000 UTF-16 code units. Incomplete records are marked. Attachments nested inside the chat are never fetched.

The server reads the policy when it connects. If the file or entry for a previously isolated binding goes missing, the next connection attempt stops with an error. Restore the rule and re-enable the connection.

## Connect WeChat

WeChat connects through its official bot channel. There is no console and nothing to register: you scan a QR code, and the credential is saved for you.

1. In PenguinHarness, open **Remote control** for the conversation and select the **WeChat** tab.
2. Select **Connect by scanning** to generate a QR code.
3. Scan the code with WeChat on your phone.
4. If your phone shows a number, type it into **Pairing code** and select **Confirm**.
5. Confirm the authorization on your phone. PenguinHarness saves the credential and shows "Saved the credential for bot {botId} — the connection can be enabled now".
6. Turn on **Enable connection**, and wait for **Connected**.
7. Find the bot in WeChat and send it a message.

> [!NOTE]
> When the connection comes up, it skips messages sent more than 5 minutes earlier. A message sent within those 5 minutes, such as right after you turned the connection on or while the server restarted, is answered. This happens each time the connection is turned on or the server restarts.

If a code expires before you scan it, a new one appears automatically. To bind a different WeChat account later, turn off the connection, then select **Scan again**.

WeChat differs from the other channels:

- The bot receives direct chats only. Mentioning it in a group does nothing.
- Text, images and files travel in both directions.
- A voice message arrives as WeChat's own transcription. A recording WeChat could not transcribe cannot be read. A video arrives as a file.

### How replies reach WeChat

WeChat takes the bot's messages only for a while after your last message to it, and only about 10 for each message you send. The bot works within these limits:

- For each message you send, the first 9 replies go out as they are written. The rest are combined into the 10th.
- A text reply that WeChat will not take yet is held, not dropped. This happens once the time window has passed or the 10 messages are used up, for example late in a long run, or when you start a turn in the Web App long after your last WeChat message. The next time you message the bot in WeChat, the held replies are sent first, and then your message is answered.
- While replies are held, **Connection status** shows a line starting "Replies waiting since" with the time, in place of a delivery failure. The line goes away once they are sent.
- Images and files are not held. One that WeChat will not take is reported as a delivery failure.
- **Send test message** also needs a recent message from you. If WeChat will not take it, PenguinHarness asks you to message the bot in WeChat first.

## After you connect

A connected conversation shows a paper-plane icon on its row in the sidebar. Point at the icon to see which channel is enabled, for example "Telegram connection enabled".

### Messages you send to the bot

- A message usually starts a Task. QQ group messages also include a group-specific sender alias to help distinguish members with the same name.
- If the agent is busy, the message waits in the queue and runs next.
- The server normally keeps the conversation loaded while the connection is on. Separate QQ conversations load on demand.
- On Feishu, Telegram, QQ and WeChat, images and files you send are attached to the message. Each image can be up to 20 MB, and one connection accepts up to 40 MB of images per 10 minutes. Files follow the upload limits in [Settings](/settings); Telegram also caps bot downloads at 20 MB.
- A picture with words, a file with a note, or several pictures sent together can reach the agent as one message. This covers a Feishu rich-text message, a Telegram album, and text sent right after an image or file. Text sent before its picture usually arrives separately. Isolated QQ conversations can group both within the configured wait.
- If part of a message cannot be delivered, such as a video, an image over the limit or a file that fails to download, the rest is sent anyway, and the bot replies naming what was left out. If none of its attachments can be delivered, nothing is sent, not even the text.
- Stickers are not supported, and neither are voice and video messages on Feishu and Telegram. The bot replies that only text, images and files are supported. On QQ, voice arrives as a transcript.
- On Feishu, Telegram and WeChat, messages sent while the connection is off are not delivered later. On WeChat, a message sent within 5 minutes before the connection comes up is the exception and is answered.

### Replies the bot sends

- Each assistant message is sent as soon as it is complete, unless **Final reply only** is on. QQ sends Task replies to the original chat. Other channels use the chat that last messaged the bot.
- Turns you start in the Web App are sent to the chat too, except on QQ.
- In a group, the first reply can quote the message that started the run. A visible quote on QQ requires an isolated conversation and a valid message index.
- A long reply is split into several messages of up to 4000 characters.
- When a reply mentions a file that the run created or changed in the Workspace, the file follows the reply into the chat. A run sends at most 5 files, with images up to 10 MB and other files up to 30 MB. Check the Cost Center's error records for failed sends. QQ may also show a note in the chat if a reply is still available.

### Approvals

Tool approvals cannot be answered from the chat. When a tool call needs approval, the bot sends "A tool call is waiting for your approval in the PenguinHarness web UI." Approve or deny it in the Web App.

Whether a tool call needs approval depends on the conversation’s [approval mode](/tools#approval). Ordinary new conversations start in **Approve everything**, so read [Security](#security) before you bind a bot to one.

Text such as `/stop` goes to the agent as an ordinary message. Isolated QQ conversations recognize the Chinese phrases listed above to control replies.

### Delivery options

| Option | Default | Effect |
| --- | --- | --- |
| **Final reply only** | Off | Sends only the last thing the assistant says when the run ends. Notes between tool calls stay in the Web App. The bot still tries to send approval reminders immediately. |
| **One message per line** | Off | Sends each non-blank line of a reply as its own message, one second apart. A reply becomes at most 20 messages (on QQ, its reply limit); the remaining lines are combined into the last one. |
| **Render Markdown** | On | Shows headings, bold text, lists, code and tables as far as the chat app supports them. If the app refuses the formatting, the bot may retry in plain text. |

Change an option, then select **Save**. Options do not apply to the test message or to notices such as the approval reminder.

How each app shows Markdown:

| Channel | What renders |
| --- | --- |
| Feishu | A card with headings, bold, italic, strikethrough, code, code blocks, lists, quotes, rules, links and tables. A table longer than five rows arrives as a code block. |
| Telegram | Bold, italic, strikethrough, links, inline code and code blocks. A heading becomes a bold line, list markers stay as text, and a table arrives as a code block. |
| QQ | Headings, bold, italic, strikethrough, lists, quotes, rules and links. Code blocks arrive as plain lines and tables as their rows. A plain-text retry uses one more of the replies QQ allows. |
| WeChat | Headings, bold, strikethrough, lists, quotes, rules, links, inline code, code blocks and tables. Headings past the fourth level, italics around Chinese text and inline images lose their formatting; images become links. |

## Limits

- **One channel per conversation.** A conversation can keep saved settings for all four channels, but only one of them can be enabled at a time.
- **One conversation per bot.** The same bot can be saved in several conversations, but its connection can be enabled in only one. To move a bot, turn its connection off in the old conversation and turn it on in the new one; you do not need to delete the credentials.
- **The QQ connection sends replies only.** See [Connect QQ](#connect-qq).
- **WeChat direct chats only.** See [Connect WeChat](#connect-wechat).
- Deleting a conversation deletes its remote control settings.

## Security

> [!WARNING]
> Remote control has no sender allow-list. Anyone who can message the bot may be able to start Tasks. The agent runs tools under the target conversation's approval mode. Separating QQ chats does not restrict access between members of the same group.

Keep the bot private. Do not add it to groups with people you do not trust, and use an approval mode that asks before risky tool calls.

Credentials are stored on the server and never sent back to the browser in full. QR scanning keeps the secret on the server as well.

## Troubleshooting

**Send test message is unavailable.** The bot must receive a message first, so it knows which chat to send to. Send it a message in the chat app, then try again.

**The status shows Connection error.** Check the credentials. For Feishu, also check **API domain** and that the event subscription uses long connection.

**Only one channel can be enabled per conversation.** Turn off the other channel's connection in this conversation first.

**This bot's connection is enabled on another conversation.** Turn off the connection in that conversation, then enable it here.

**Telegram: the bot ignores messages in a group.** Telegram's Group Privacy is on by default. Under it, a bot that is not a group administrator receives only commands addressed to it and replies to its own messages. Either make the bot an administrator of the group, or turn Group Privacy off with `/setprivacy` in @BotFather and then remove the bot from the group and add it back. A group the bot is already in does not pick up the privacy change until you do.

**Telegram: another program is polling.** A Bot Token serves one program at a time. Close the other PenguinHarness server or script that uses the token, or give this conversation its own bot. A `getUpdates` call you run by hand counts as another program too, so turn off the connection before running one.

**Telegram: the panel says no message has arrived.** That line covers only the current connection. Turning the connection off and on, or saving the credentials, starts a new one. Send a fresh message. If nothing arrives, check that the bot is still in the group and that nothing else is polling the token.

**QQ: replies stop arriving.** Check the connection and @mention the bot in groups. For isolated conversations, also check `qqbot.json`, the dedicated agent’s memory setting, group hours and the daily turn limit. If the original message is over 60 minutes old or has used all its replies, ask again in QQ.

**WeChat: the bot does not answer in a group.** The WeChat channel receives direct chats only. Message the bot directly.

**WeChat: replies stop arriving, or arrive combined.** WeChat takes about 10 messages from the bot for each message you send, and only for a while after it. Send the bot a message in WeChat; any replies it was holding are sent first. See [How replies reach WeChat](#how-replies-reach-wechat).

**WeChat: a message sent while the connection was off gets no reply.** When the connection comes up, it skips messages sent more than 5 minutes earlier. Send the message again.
