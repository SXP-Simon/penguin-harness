# 飞书接入与模拟网络验收

**当前验证到 SDK 发出的请求。** 复用 Penguin 已启用的飞书账号绑定和 SDK 长连接，测试替换了网络。尚未核对真实租户的事件字段、应用权限、话题内回复显示、卡片渲染、表情或限额。以下数值是开发分支的本地限制。

## 选范围

先按 [HOST.md](HOST.md) 准备独立项目。由操作者设置 `PENGUIN_WORLD_FEISHU` 为下列结构的 JSON。替换应用、租户、会话和话题 ID，使用 Penguin 原有的账号设置，不向 World 传 App Secret。示例 ID 均为合成值。虚构的地址不能直接拿来操作实际群。

```json
{
  "appId": "cli_world_offline",
  "tenantKey": "tenant_offline",
  "alias": "fs1",
  "channels": [
    {
      "name": "team", "chatId": "oc_team", "thread": "42", "threadId": "omt_42",
      "receive": "all", "recent": 4, "controllers": [],
      "reply": {"subscription": "fs42", "consumer": "penguin"},
      "reactions": {"subscription": "fs42", "consumer": "penguin", "choices": ["THUMBSUP"]}
    },
    {
      "name": "team", "chatId": "oc_team", "thread": "43", "threadId": "omt_43",
      "receive": "all", "recent": 4
    },
    {"name": "report", "chatId": "oc_report", "receive": "none", "send": true}
  ]
}
```

- 42、43 必须各自完整匹配 `chatId` 和 `threadId`。父目录不继承子话题的权限，拿不到已配置话题的目标时不向父群改发。原始事件要匹配应用和租户。私聊用 `kind=private`、`receive=all`，不设话题。只接入用户文本。
- 群默认接收结构化点名。`all` 只接纳 SDK 实际交付的可见消息，无法打开租户权限。`recent` 为本地内存窗口，缺省关闭。最多 100 条、1 小时，不读取远端历史。
- 接管的入站位置由 World 独占处理，包括该位置内被过滤的事件。未接管的话题仍走原桥。`receive=none` 仅禁止本接收端接管入站。**独立输出群的原桥可能仍会接话**，实用前须核对旧绑定。
- `controllers` 默认没有人。只给已确认的操作者登记指纹，计算方式为 [World 的 digest](https://github.com/SXP-Simon/world-im/blob/feat/cli-events/src/event.mjs) 对 `[scopeKey, senderOpenId]` 取摘要。取值必须来自本范围受信事件，不能从昵称、引用和聊天声明推算。真实群内重开会话需要唯一的结构化本机器人点名位于开头，输入不能有引用或父消息。话题实际回调若带 `root_id` 或 `parent_id`，当前会拒绝切换，应实测后再收窄规则。
- 两种发信方式分别授权。`reply` 只能回复原消息，群限点名，私聊按消息。`send=true` 仅可在明确配置的普通群启用，不能拿来向子话题或私聊外发。两者上限均为每任务 4 条、每条 1500，支持 Markdown 转卡片。原消息许可 60 秒。按平台应答判断结果，不承诺必达。

## 操作者核验

```sh
world status --json
world ls fs1/team
world ls fs1/team/thread/42
world ls fs1/team/thread/42 --messages 4
world watch fs1/team/thread/42 --event mention --once --json
world binding ls --scope fs1/team/thread/42 --status
```

`world ls` 展示位置能力。`world ls fs1/team/thread/42 --event <事件ID>` 另查未过期事件的可用动作。`reaction.add` 要求明确授权的枚举值、消费者、订阅、有效投递和该原事件。成功一次后不消耗文字回执，重复操作不自动尝试。普通 `watch` 和最近消息不签发动作凭据。

下面是实际外发的命令格式。只由获得相应授权的操作者使用，避免与自动 Worker 抢同一投递。第一行的消息正文通过标准输入提供，稳定键从本次选中的位置获取，编号为调用方给本次发送分配的唯一值。

```sh
world call send fs1/report --scope-id <日报群key> --live --request-id <本次请求编号>
world call reaction.add fs1/team/thread/42 --scope-id <话题key> --live --event <原事件ID> --subscription fs42 --consumer penguin --delivery <有效回执> --value THUMBSUP
```

World 进程内最多保留 4096 个独立发送及多条回复的去重键，保留 5 分钟。绑定执行器另做持久登记。网络中断时先确认结果，不要换请求编号重发。

## 单独授权读取话题历史

默认关闭。若管理员有权查话题 42，可在该话题自己的配置中加入 `"history": true`，并明确选择 `"receive": "all"`。不需要开启 `recent` 或创建 Session。话题 43、父群、仅点名和只发送的位置不会自动获得查询权。实时接收与平台读取历史的实际授权还要分别核对。

```sh
world ls fs1/team/thread/42 --json
world ls fs1/team/thread/42 --messages 8 --source platform --scope-id <返回的key>
```

[飞书历史消息接口](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list) 使用 `container_id_type=thread` 和具体 `thread_id`，只取最近一页。SDK 发出 GET，World 再逐条核对 `chat_id`、`thread_id` 和撤回标记。任一记录的归属无法确认时整页拒绝。真实租户若省略话题字段，也会拒绝，不能扩大成群查询。完整错误语义与返回格式见 [World 查询指南](https://github.com/SXP-Simon/world-im/blob/feat/cli-events/SCOPES.md)。

[查询对照](test/history-smoke.mjs) 运行了 4 次 SDK 查询，包括正常文本、混入 43 的结果、权限拒绝、空页。另有两次请求在调用 SDK 前拒绝。收件队列和发送数均为零。网络使用模拟回包。

## 证据和下一次验收

| 实验 | 观测 |
| --- | --- |
| [SDK 传输](test/feishu-smoke.mjs) | 同一个 World 入口列出 QQ 和飞书。模拟 SDK 保留原调度器和请求序列化。42 原消息表情一次、两个话题各回复一次、日报群一次。相邻 44 只交旧桥 |
| [创建并关联](test/session-hook-smoke.mjs) | 真实 Penguin Server 与 CLI。错误话题键拒绝。选择已有或新建会话，收发配置保持。重复 `/new` 更新一次 |
| [旁听与日报](test/feishu-agent-smoke.mjs) | 真实模型。两个话题的观察与日报共用用户会话。旁听不进入任务，日报解除后无外发 |
| [当前事件操作](test/current-agent-smoke.mjs) | 可选工具查询、显式原位回复、正常自动回复与重开对话。只在模拟网络检查请求 |

真实租户验收优先核对两个同群话题、未配置话题和单独报告群。只读取已经授权的测试事件，区分 `thread_id`、`root_id` 和回复，对照服务器请求与实际客户端显示。未核验的项不能作为平台承诺。参考[飞书消息说明](https://open.feishu.cn/document/server-docs/im-v1/message/intro)和[添加消息表情](https://open.feishu.cn/document/server-docs/im-v1/message-reaction/create)。复跑命令见 [VERIFICATION.md](VERIFICATION.md)。
