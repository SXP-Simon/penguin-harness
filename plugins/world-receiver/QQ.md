# QQ 收件、原消息回复、主动发送与验证

[媒体发送配置](#主动媒体配置) · [手机开关和客户端记录](#主动媒体与动态权限实测) · [文字与查询](#主动文本与权限)

## 当前接入与历史实测

配对、私聊确认共享和受托文件发送使用 [Connector 联合版本](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1)。下文已有的 QQ 现场记录分别对应当时的构建和操作员身份。要验证一次新发布，请在该版本下重新记录以下三项。

1. **平台受理**　接管的原消息回复要求 200、非空消息 ID 和正常业务状态。审核中或结果未知时不自动重试。旧连接的回调在重连或关闭后失效。权限查询、媒体登记及主动消息分步判断。
2. **客户端可见**　从触发消息的原私聊或群查看结果。收到平台 ID 仍需核对显示位置、条数和消息类型。
3. **内容可用**　文件下载后比较摘要，语音需要验听，图片需要打开核对。未做的项目单独标明。登记成功但消息未确认时，媒体字节可能已交给 QQ。

## 在 Penguin 配置三条消息绑定

从[自然语言切换](AGENT-BENCH.md)和[双群直接命令](HOOK-BENCH.md)看实际结果。按[宿主管理](HOST.md)启停执行器，使用 `world binding` 管理绑定。从 [IM Hook 指南](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-trigger/plugins/world-trigger/IM-HOOK.md) 看服务启动、命令、版本检查及回滚。这里使用 World W37 以后的接口。两个分支的角色不同，#3 提供服务端和原有 QQ Transport，#2 提供 CLI 和 Hook 进程，使用同一个本机 World 端口。不能同时为同一个机器人启动两条网关连接。

按下文“开发服启用与回退”准备现有 QQ 绑定、插件和 World 运行时。下面的 PENGUIN_WORLD_QQ 为示例，替换 appId、群指纹和获准控制人的指纹。配置里不含 QQ 密钥。

```json
{
  "appId": "12345",
  "alias": "qq1",
  "channels": [
    {
      "name": "group4",
      "kind": "group",
      "peer": "<对照群的 64 位小写十六进制指纹>",
      "receive": "mention",
      "exclusive": true
    },
    {
      "name": "group5",
      "kind": "group",
      "peer": "<全量群的 64 位小写十六进制指纹>",
      "receive": "all",
      "reply": { "subscription": "chat", "consumer": "agent" },
      "controllers": ["<该群授权成员的 64 位小写十六进制指纹>"]
    }
  ]
}
```

| 配置 | 只影响本范围的行为 |
| --- | --- |
| receive | 群默认 mention。all 接纳已由平台投递的普通消息，不能代替群主开通权限。私聊省略此项 |
| exclusive | 开启后占用指定会话的点名与私聊输入。未配 reply 时不回复该事件，旧 QQ 处理器不会再答。无 Hook 时该范围也可能保持静默 |
| permissions | 布尔值。单独设为 true 只查询和感知，不能主动发言 |
| send | 布尔值。默认关闭。true 同时开启权限查询，不能和 permissions 为 false 同用 |
| sendMedia | 布尔值。默认关闭，仅与 send 为 true 搭配。允许本机操作员主动发图片、语音和文件，与收件配置 media 分开 |
| targetOpenid | 可选，仅本机配置。用于重启后尚无入站事件时解析目标，必须能复算出同一个 peer |
| reply | 自动开启独占。只把有效原事件的一次回复许可交给指定订阅。取消 Hook 时不会自动归还给旧处理器 |
| controllers | 默认空。仅原始私聊或直接点名的发言者有机会执行控制命令。引用、附件、回放和正文自报身份都不能授权 |
| recent | 可选的 World 最近消息缓存，0 或缺省关闭。1 到 100 为条数，最长一小时，解绑时清除。它和每条 observe 挂载的短期缓存相互独立 |

**配置控制人**　用可信绑定中的 openid 计算 peer。首次可先省略 controllers，用受信任的本机操作员运行 `world watch qq1/group5 --event mention --json`，在另一个渠道和实际管理员核对约定的测试消息、时间及发言人后，取该条的 sender。不能按昵称、第一位说话人或自称管理员自动授权。指纹的算法是 World 的 `digest([row.key, senderOpenid])`，row.key 可从 `world ls qq1/group5 --json` 取得。另一个群或同一人的私聊要分别核对。不要把指纹、令牌或消息日志贴到公开 PR。

**上线前核对**　用 `world status --json` 确认 ready。上述组合应为 qq-origin-reply。逐群检查 `world ls <scope> --json` 的 exclusive、events、actions 和可用的 reply 描述。先检查 4 人群没有 reply，再用专用测试会话建立挂载。共享只读模式下旧连接器仍可能回复，单独设置 --observe 不能关闭旧连接器。

**回退**　先停止托管的 Worker 或手动 im serve，再调整或移除本机专用范围配置并重启 Receiver。恢复旧路径前先核对其是否会处理真实消息。不要删除旧 Session 和历史。下文保留了按开发阶段记录的实测结果。

## 主动文本与权限

需要 World W69 及以上、当前插件和同分支的 messaging 一起运行。已有配置不会自动增加外发权限。先为对照群设置 `"permissions":true`，只在需要发送的目标增加 `"send":true`。这两个选项均放在对应的 channels 项中，不改变 `receive`、`reply` 或 `exclusive`。私聊同理，使用 `kind: "private"`。开启了主动出口时，单 QQ 服务的 `world status` 模式为 `qq-proactive`。

1. 用 `world ls qq1/group5 --json` 核对目标和 key。只配置指纹时，接收端要先见到一次对应的可信入站或权限事件。原始目标仅驻留内存。需要冷启动就发送时，可单独配置本地目标，勿把该值提交到仓库。
2. 用 `world ls qq1/group5 --permissions --scope-id <key> --json` 主动刷新。`localSend` 表示本地许可，`proactive` 表示平台允许、拒绝或未知。`receive` 是平台群收件范围，不能扩大本地设置。群和私聊的详情分别见腾讯[群内状态](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_bot_state.get.html)和[用户信息](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_info.get.html)。这里不返回用户资料或群管理权。
3. 一次性正文走 [World CLI 标准输入](https://github.com/SXP-Simon/world-im/blob/feat/cli-events/SCOPES.md#qq-主动发送)。持续推送仅在确有需要时按 [Trigger 独立输出](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-trigger/plugins/world-trigger/IM-HOOK.md#qq-独立输出) 绑定专用 Session。两种方式都不能绕过逐次平台复查。原事件回复继续走单独的 reply 许可。
4. 关闭时先移除独立输出挂载，再删除该目标的 `sendMedia` 和 `send`，保留 `permissions: true` 可继续只读观察。移除两个开关时一并移除 `targetOpenid`。重新加载后再核对 `actions`。

**动态变化**　网关[主动开关](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_bot_proactive_msg_change.html)与[接收范围](https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_bot_recv_scope_change.html)分别更新。兼容群和私聊的 RECEIVE、REJECT 与移除通知。连接失效、解绑或权限变更会使未使用的发送资格失效。撤回通知无法取消已交给平台的请求。断线可能漏事件，普通 ls 是快照，发送时另查。已知拒绝后如错过恢复通知，先显式刷新。

**发送边界**　每次提交一条文字或一份媒体，不携带 msg_id、event_id 或回复序号。取得成功状态和非空消息标识才确认。对最终消息的拒绝、限流、审核中、失联都不自动重试。查询本地上限为每实例群每分钟 30 次、私聊每秒 10 次。主动外发按群聊和私聊分别计数，每类每分钟 30 条，私聊另限每秒 5 条，每目标每分钟 20 条、滚动 24 小时 1000 条。媒体每次需要两次查询。内存计数不跨实例或重启合并，平台可能更早拒绝。

**离线复核**　在仓库根目录编译 messaging 和插件后，运行 `node plugins/world-receiver/test/qq-smoke.mjs ../world-im`。回环使用真实插件、内核和 WebSocket 协议，QQ HTTPS 为模拟响应。覆盖同标识群私聊、重连、撤权、接收范围和查询拒绝后的零额外发送。

### 主动媒体配置

需要 [World W75](https://github.com/SXP-Simon/world-im/commit/b60a071f61b7ca0284b5850c2b872b8eb0972c9e)、[Receiver R74](https://github.com/SXP-Simon/penguin-harness/commit/b40f17e74c3d7297ea6998f01e605e96dddabe3a) 或更新版本。以下示例仅展示目标配置，替换 `channels` 内获准的条目，保留原来需要的收件和回复设置。不要为同一目标加第二条。

```json
{
  "name": "group5",
  "kind": "group",
  "peer": "<已核对的本群指纹>",
  "send": true,
  "sendMedia": true
}
```

私聊改用 `kind: "private"` 并换成独立名称和私聊指纹。重载后在 `world ls <scope> --json` 中核对 `key` 和 `output.scope.media`，再按 [World 媒体命令](https://github.com/SXP-Simon/world-im/blob/feat/cli-events/SCOPES.md#qq-主动发送媒体) 选择一种格式。只移除 `sendMedia` 并重载即可恢复文字出口。此处没有给 Agent 增加文件读取权限，Trigger 的独立输出仍只传文字。

1. 按会话查询 QQ 主动发言许可。CLI 读取本地文件，WAV 在 CLI 端转换。每次上限 20,000,000 字节。传输层依文件大小选择直传或分片，超过 3,500,000 字节走分片。
2. 在[群聊](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_files.post.html)或[私聊](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_files.post.html)对应的目标登记，固定 `srv_send_msg=false`。文件内容此时已交给 QQ。`file_info` 仅保留在该目标的一次性提交函数内。
3. 再查同一目标，检查连接、权限变化、调用方和时限，最后提交 `msg_type=7`。新的允许通知不能复活旧请求。已交给 QQ 的字节和已提交的消息无法由这道复查撤回。

### 主动媒体与动态权限实测

2026 年 12 月 17 日，使用上面的运行时代码。独立临时进程接真实 QQ 网关，将三个获准的定位事件和权限通知交给 Penguin 插件。实际运行 World CLI、本机服务、Receiver 和 QQ Transport。未调用模型、未启用自动回复，未修改日用安装。群主通过手机只切换实验群主动发言。

| 测试阶段 | 五人实验群 | 四人对照群 | 已建立关系的私聊 |
| --- | --- | --- | --- |
| 初始查询 | 允许，收件 all | 禁止，收件 only_mention | 允许 |
| 关闭主动发言 | 查询前已见 `denied`，`proactiveSource=gateway`，文字和媒体入口消失。两次查询均为禁止，仍是 all | 仍禁止，仅点名 | 仍允许 |
| 重新开启 | 查询前已见 `allowed`，来源 gateway，两种入口恢复。两次查询均为允许，仍是 all | 仍禁止，仅点名 | 仍允许 |
| 主动媒体 | 恢复后登记 3 次，消息提交 3 次 | 未登记，未提交 | 登记 3 次，消息提交 3 次 |

两处的三类样本均返回登记 HTTP 200 和媒体句柄，最终消息 HTTP 200 和非空消息标识。桌面 QQ 在两个目标各看到项目图标、标为 3 秒的原生语音气泡（约 3.5 秒合成 WAV 转 SILK）、`F10.txt` 文件卡片（16 字节）。没有播放验听、下载复核、验证大文件真机分片或切换私聊开关。未主动向对照群或被撤权的目标尝试发消息。测试连接已关闭。

**可重复的反例**　[回环脚本](test/qq-smoke.mjs) 使用同标识的群和私聊，分别核对六次媒体发送的两个查权点、目标、类型、请求体和去重。另将登记请求挂起并注入撤权事件，确认不提交消息，恢复后也不补发。这个精确时序采用模拟网络，手机实测在发送前完成开关切换。

### 双群主动消息实测

2026 年 12 月 17 日晚。使用 [World W69](https://github.com/SXP-Simon/world-im/commit/9bb78718db961d81731c43d62e286eba6c2249a9) 的发送实现和 [Receiver R66](https://github.com/SXP-Simon/penguin-harness/commit/099f51fee8ccc1f70db39f4579c7b8e8ef025f53) 的插件实现。两个群各由同一个测试号点名一次。用同一条真实网关识别两条约定的测试事件，向临时宿主转交匹配的归一化事件。宿主采用原有连接的就绪状态，没有打开第二条 QQ 连接。World CLI 通过本地操作员端口执行显式权限查询和独立发送。QQ 查询和发包走真实 HTTPS，未启用自动回复或模型。

| 位置 | 腾讯群状态 HTTP | 群接收范围 | QQ 允许主动 | 本地允许发 | 实际结果 |
| --- | --- | --- | --- | --- | --- |
| 4 人对照群 | 200 | only_mention | 否 | 否 | 仅查，0 次消息 POST |
| 5 人实验群 | 200 | all | 是 | 是 | 发送前再次确认，1 次 POST，HTTP 200，有消息标识，客户端在对应群看到机器人发出的 S52 |

两次点名仅用于定位，并未给主动发送接口传入入站消息编号或事件编号。此轮不修改群设置。对照群没有发起消息请求，不能据此声称压测过平台拒绝。没有测试高频配额、长时间无互动、其他应用或定时任务。

### 私聊主动消息实测

2026 年 12 月 17 日晚，使用 [World W72](https://github.com/SXP-Simon/world-im/commit/e828e1480e44695b7ecda94d2fa3753e8078f43f) 和 [Receiver R71](https://github.com/SXP-Simon/penguin-harness/commit/120c868108cc8f32ef6be90783e52d0b0a765768)。结束双群探测后，使用独立的私聊探针。只接受指定的私聊识别消息，网关与宿主间的转交方式同上。

| 测试位置 | 实际证据 | 结论 |
| --- | --- | --- |
| 先前用来点名的普通测试号 | QQ 客户端发送识别消息时出现红色提示，显示暂不支持添加，网关没有对应入站 | 没有向该号主动发信，不能确定其主动开关或具体 API 错误码 |
| 已有私聊的群主测试号 | 真实网关收到 Q63，World 查询用户信息 HTTP 200、允许，发送前再次确认。一次主动消息 POST 返回 HTTP 200 和非空消息标识。私聊中确认阿卡林酱发出的 S63 | 这个账号可以接收主动纯文本。消息只发到这条私聊 |
| 同一个 5 人群的第二个客户端 | 群主账号也能看到先前的 S52，没有为复核再次发送 | 两账号均能看到同一次群消息 |

两次主动消息的目标都从已核对的入站事件解析。没有使用被动消息编号，没有调用模型。验证在近期互动后进行，不涵盖长期无互动、连续多日或互动召回。这两轮文字测试没有修改 QQ 设置。后续[主动媒体与动态权限实测](#主动媒体与动态权限实测)单独切换了群开关。临时网关均已关闭，未在桌面安装或持久开启主动发送。

## 兼容的路径设置

使用 World W27 或更高版本时，可以在 PENGUIN_WORLD_QQ 的 appId 同级设置 `"alias":"qq1"`，用 `world ls qq1` 查子级。未配置时沿用 qq。改名只改变可读路径，账号和会话标识保持稳定。插件仍按单个 appId 绑定网关。

## 群权限实测 · 12 月 17 日

群主在手机 QQ 确认对照群仅点名、实验群全量。两轮共 12 条测试消息，无自动回复。切换前后交界的第一轮只作基线，两群的普通消息均未命中。第二轮重新连接，原探针精确匹配点名正文时只认出了对照群，不能据此判定另一个群掉线。换用同一条新连接核对余下四条，结果如下。

| 群设置 | 普通消息 | 点名消息 |
| --- | --- | --- |
| 仅点名 | 未观察到对应网关帧 | GROUP_AT_MESSAGE_CREATE，正文无前缀 |
| 获取群内全部消息 | GROUP_MESSAGE_CREATE，未点名 | GROUP_MESSAGE_CREATE，有前缀且 mentions 中存在 is_you |

网关在归一化前比对测试标记，98 秒内无连接错误，命中的 3 条都通过归一化。断开后把这三条事件在内存中交给真实插件和 World，两群的本地策略均为 all。实验群普通、点名各一条，对照群仅点名一条，拒收为零，fullEventObserved 分别为真、假。这个机器人在现有 WebSocket 意图下能收到全量事件。单次阴性样本不能用于推断其他群的权限。

### 复测

构建 messaging 和插件后，在独立进程中引入 [groupProbe](test/qq-group-probe.mjs)。暂停同绑定的其他接收进程。传入可信 World 目录、内存中的凭据、两组不重复且互不为后缀的测试正文和可选停止条件。等 ready 后，在每群依次发送普通消息和真实点名消息。点名正文不含 QQ 自动生成的标签。只在专用测试群使用，标记不能作为生产授权。

```js
await groupProbe(world, credentials, [
  ["对照普通 91", "对照点名 92"],
  ["实验普通 93", "实验点名 94"],
], { stop: () => signal.aborted })
```

探针只读，最长 30 分钟。日志仅含阶段、组别、标记类别与计数。仅对匹配的事件回放，去掉前缀、引用和附件。先查 gateway，再查 normalized，最后查 world。没有收到任何标记的群不能建立范围，必须重测，不能算作仅点名通过。

## 全群观察和媒体（早期基线）

12 月 17 日在独立测试宿主和真实 QQ 网关上追加了以下对照。均未启用自动回复。

| 测试 | 结果 |
| --- | --- |
| 两个群分别点名 G41、G52 | 两路都收到，用来确定范围 |
| 重连后订阅两个群的 message，再各发一句不点名消息 | 两路都没有观察到全量事件。期间私聊两次投递成功，断线和拒收均为 0。未更改平台授权，无法据此区分平台配置和事件是否下发 |
| 私聊发 16 字节 UTF-8 文本文件 | 文件正文逐字匹配，确认后移出队列 |
| 私聊项目公开图标 | 初次只有类型，下载被拦截。补上 QQ NT 域名后，将新收到的网关事件在本机交给修复版 Receiver，media.read 取回的 PNG 与原件逐字节一致 |
| 语音 | 仅回环事件和合成转写。没有真实录音、离线语音识别或语音发送验收 |

### 按群设置

平台开全量、本地仅点名时，搭配 World W25 及之后的版本，Receiver 先验证 mentions 中的 is_you 与非空标识，再按绑定群判断。只有明确点名可以进入仅点名订阅，正文写出机器人名字不算。此模式下原桥不处理全量帧，需要启用对应的 World 回复订阅才会由 Trigger 回复。

在下面的 channels 配置中，选定的群可采用下例。仅收点名时移除 receive。只观察时移除 reply。开启全量收件不表示平台已经投递全量消息，也不授予主动发言权限。

```json
{
  "name":"dev", "kind":"group",
  "peer":"0000000000000000000000000000000000000000000000000000000000000000",
  "receive":"all",
  "reply":{"subscription":"ask","consumer":"agent"},
  "media":{"subscription":"ask","consumer":"agent"}
}
```

本实现使用 WebSocket，仍沿用原群与单聊意图。参考 [AstrBot 官方 QQ 接入说明](https://docs.astrbot.app/platform/qqofficial/webhook.html) 核对手机 QQ 群内机器人的消息获取范围。Webhook 还需单独配置回调事件。不要把频道、普通群或主动发言权限混用。用 `world ls qq/dev --json` 看 fullEventObserved。只有当前接收端实例在所选群实际收到过 GROUP_MESSAGE_CREATE 才会变为 true，解绑清空。

普通群消息仅供观察，不交给原桥回复。通过 `world watch qq/dev --event message` 临时观察，或另建观察订阅。回复和媒体消费者只能使用 mention。全量帧按 [AstrBot 的结构化点名判定](https://github.com/AstrBotDevs/AstrBot/blob/a3f2be5fc81fd75d316166a5110af7ee8ba8f800/astrbot/core/platform/sources/qqofficial/qqofficial_platform_adapter.py#L1065-L1099) 参考实现，正文写账号名不算点名。

### 语音转写验证

从本仓库根目录执行，需先构建 messaging 和 Receiver，并提供配套 World、Trigger 的可信检出目录。

```powershell
node --import tsx plugins/world-receiver/test/qq-voice-smoke.mjs ../world-im ../penguin-world-trigger
```

这个测试串起真实归一化、Receiver 插件、World 本地 API 和 Trigger 路由。网关、模型和回信出口用替身。私聊和群聊故意复用相同标识与消息号，检查两轮合成语音不串会话，重复投递只处理一次，非点名被挡在仅点名群之外。没有向 QQ 发送消息或请求模型。

QQ 语音附件的 asr_refer_text 可通过 media.read 读取。模拟测试覆盖 voice 与 audio/silk、没有录音链接、纯空白、无关文件伪装成转写、多段顺序和每段最多 8000 个 UTF-16 码元。空白或缺失保留空位，供 Trigger 提示用户补文字。回环用例同时验证其他消费者和确认后的原消费者都不能读取。未进行真机录音，不能据此判断账号的转写可用率或准确率。

### 接收范围与模型验证

- 附件最多取前四项。图片按文件头识别 PNG、JPEG、GIF、WebP，每张最多 2 MiB。文本文件只读 UTF-8，最大 32 KiB，支持 text/*、txt、md、csv、json。下载只允许指定 HTTPS 域名，不跟随重定向。
- 语音使用 QQ 的 asr_refer_text，存在误识别风险，参考[腾讯 QQBot 转写策略](https://github.com/tencent-connect/openclaw-qqbot/blob/main/CHANGELOG.md)。无转写、无法下载、超限或不支持的类型以缺失项表示。收件端未实现音视频解码和二进制文档解析。默认不会把签名 URL、文件路径或原名交给消费者。主动外发使用[独立的媒体配置](#主动媒体配置)。
- 仅启用 media 不会关闭原桥。若原桥原本已启用，仍按旧逻辑收发。经过授权的附件会进入 Penguin 会话和所选模型，勿将不相关私聊或群接入。
- 下方 task-smoke 脚本额外设置 `$env:WORLD_MEDIA_SMOKE='1'` 可运行混合输入版。实际两次运行使用仓库公开图标、合成语音转写和文件文本，模型正确回答鸟嘴方向和两组数字，复用同一会话。依赖支持图片输入的模型。

## 独占回复与真机验收

保持默认只读配置可继续使用下方原桥流程。希望交给 [Trigger #2](https://github.com/SXP-Simon/penguin-harness/pull/2) 的单个会话，在 channels 对应项内增加 `"reply":{"subscription":"ask","consumer":"agent"}`，配合支持原消息回复的 World W18 或后续版本，重启专用服务后检查 status 的 mode 为 qq-origin-reply，以及 ls 对应资源的 reply。按下面的示例准备指纹。

独占会话即使无人拉取也不回退到旧桥。先启动消费者，只有收到的群点名和私聊文本进入此路径。每个消息回调仅在原连接内有效，绑定原始消息与目标，最多一次，60 秒后过期。移除 reply 并重启恢复原桥。若插件初始化失败或根本没启用，原桥仍可能工作。

12 月 17 日第二阶段使用一个测试号。一个已登录测试号，私聊 D41、两个群点名 E52 和 F63。QQ 客户端逐项看到对应回执。三条真实 Task 使用三个不同的 Session，三次确认后收件箱为空，接收端中断与拒收计数均为 0，最后回到 idle。 首次漏建 Trigger 绑定，第一条五人群请求未执行，增加绑定检查后复测成功。使用独立内核宿主和本机 Penguin 服务，没有替换已安装客户端。此轮用户侧共发十条，包括两次范围识别各三条和四次测试问题，机器人共回三条。未验证多账号并发。

### 合成网关接真实模型

按下方步骤构建，另准备构建好的 Trigger CLI、可访问的本地 Penguin 端口和专用无工具 Agent。下面脚本会调用两次模型，创建一个 Session，保留本地路由库和服务记录。它不会登录 QQ 或发到真实聊天。最后可按需追加 provider 和 model 两个参数。

```powershell
$env:WORLD_MODEL_SMOKE = '1'
node plugins/world-receiver/test/task-smoke.mjs ../world-im ../penguin-world-trigger/packages/cli/dist/penguin.js 7364 default_project text_only
```

## 连接由谁管理

已有 QQ 绑定按原来的启用、停用流程工作。管理员为本机配置一个 App ID 及允许的会话。对这个账号，`QQTransportProvider.receivers` 把一次性开连接的函数交给 WorldReceiver。插件管理连接的占用与释放，原 Transport 仍负责凭据、令牌刷新、心跳与恢复。未选择的账号走原路径。**不要再启动另一份登录同一机器人的服务器。**

在默认只读模式下，一条网关连接上有两个去向。

- 原 QQConnector 收到原始的标准化消息，保持原有回复、附件和额度处理。正常服务器里原机器人可能继续回复。
- World 只订阅管理员指定的私聊和群点名。它只收到精简字段，输出按频道处理的标识和文字。没有 AppSecret、签名下载地址、引用、附件或者发信接口。未授权会话不进入收件箱。媒体专用消息可能只有空文字。

同一资源表拒绝同账号的第二次打开。停用绑定后不接受旧回调，清掉该运行时的队列并断开临时监听。网络中断时中止临时流，短期订阅保留到过期。连接恢复不证明断线期间全部消息均已送达。

## 本地复跑

从仓库根目录构建。需要 Node 24+、对应版本 pnpm 和本地可信 World 源码。基础测试无需 World 目录。

```powershell
pnpm install --frozen-lockfile
pnpm --filter '@prismshadow/penguin-server^...' run build
pnpm --filter @penguinharness/world-receiver build
pnpm --filter ./packages/server gen:ifaces
pnpm --filter ./library/messaging exec vitest run test/qq-receiver.test.ts test/messaging-qq-transport.test.ts
pnpm --filter ./packages/server exec vitest run test/messaging-qq.test.ts
pnpm --filter @penguinharness/world-receiver test
node plugins/world-receiver/test/qq-smoke.mjs ../world-im
```

最后一行只连接本机。脚本用实际 Server 接口表、消息库、打包插件和 World 完成连接。鉴权与网关发现使用测试响应。回环 WebSocket 推送私聊、普通群消息、群点名及重复消息。脚本检查心跳、普通群消息被忽略、按原序号恢复、已确认消息不重投、未确认私聊仍可取、解绑清空。

## 开发服启用与回退

仅适合隔离的单操作员开发服。宿主必须含 R05 的接口，单独把新插件放到旧版桌面不够。

1. 按 [README](README.md) 的本地装配步骤放置插件和受信任的 World 源码，核对 `local-world/qq-receiver.mjs` 存在。保留现有企鹅机器人绑定。不要把密钥填到下面的配置中。
2. 保持 `PENGUIN_WORLD_DEMO` 未设置。将 `PENGUIN_WORLD_QQ` 设置为 JSON 字符串，示例结构见下。另为本机设置临时 `WORLD_TOKEN` 和 `WORLD_PORT`。令牌只给受信任本机操作者。不要让不可信子进程继承服务器环境。
3. 指纹来自可信的既有绑定数据。用 World 导出的 `qqPeer(appId, kind, openid)` 在本地计算。私聊取 user_openid，群取 group_openid。别名不可冲突，不能用昵称、群号或群成员标识代替群 openid。示例中的摘要是占位值。
4. 用 `world status --json` 确认模式为 `qq-read-only`、状态为 `ready`。验证失败时先排查模块、配置、端口和原绑定。插件未启用或初始化失败时，原连接器仍可独立运行。仅看到机器人在线不能证明 World 已接入。
5. 恢复时移除专用开发服务器的 `PENGUIN_WORLD_QQ` 后重启，必要时移除插件声明。无需删除原绑定。不要把此操作当成静默取消旧回复的手段。

```json
{"appId":"12345","channels":[{"name":"dev","kind":"group","peer":"0000000000000000000000000000000000000000000000000000000000000000"}]}
```

## 2026-12-17 第一阶段只读结果

在独立测试进程中装配实际内核、QQTransportProvider 与插件。使用已授权绑定，未运行桌面、模型和回复逻辑。没有修改绑定或持久化测试范围。测试结束均主动关连接。

| 验证 | 实际结果 |
| --- | --- |
| 真实网关 | READY 后 52 秒仍为 ready，未报告中断或错误。同账号第二次打开被拒，关闭后 idle |
| 范围确认 | 同一测试号依次发一条机器人私聊和两个不同群的点名。只匹配事先约定的测试文字，在内存中得到三个会话指纹 |
| 新连接 | 关闭第一条连接，仅用三项已确认范围重新启动。建立三个独立订阅，按相反顺序分别原样复发一次 |
| 收件结果 | 三条测试消息各到预期订阅，频道键各不相同，私聊与群点名标记均正确。逐项确认后再拉取均为空。中断和拒收计数均为零，最后回到 idle |

两轮合计六条人工触发的测试消息。真实重发产生新消息号，不能拿它证明断线重投去重。该项证据来自回环脚本。没有验证全群权限、跨进程独占、持久恢复或真实外发，亦未启用自动执行任务。
