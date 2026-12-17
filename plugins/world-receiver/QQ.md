# QQ 收件迁移与验证

## 连接由谁管理

已有 QQ 绑定按原来的启用、停用流程工作。管理员为本机配置一个 App ID 及允许的会话。对这个账号，`QQTransportProvider.receivers` 把一次性开连接的函数交给 WorldReceiver。插件管理连接的占用与释放，原 Transport 仍负责凭据、令牌刷新、心跳与恢复。未选择的账号走原路径。**不要再启动另一份登录同一机器人的服务器。**

一条网关连接上有两个去向。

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

## 2026-12-17 真机结果

在独立测试进程中装配实际内核、QQTransportProvider 与插件。使用已授权绑定，未运行桌面、模型和回复逻辑。没有修改绑定或持久化测试范围。测试结束均主动关连接。

| 验证 | 实际结果 |
| --- | --- |
| 真实网关 | READY 后 52 秒仍为 ready，未报告中断或错误。同账号第二次打开被拒，关闭后 idle |
| 范围确认 | 同一测试号依次发一条机器人私聊和两个不同群的点名。只匹配事先约定的测试文字，在内存中得到三个会话指纹 |
| 新连接 | 关闭第一条连接，仅用三项已确认范围重新启动。建立三个独立订阅，按相反顺序分别原样复发一次 |
| 收件结果 | 三条测试消息各到预期订阅，频道键各不相同，私聊与群点名标记均正确。逐项确认后再拉取均为空。中断和拒收计数均为零，最后回到 idle |

两轮合计六条人工触发的测试消息。真实重发产生新消息号，不能拿它证明断线重投去重。该项证据来自回环脚本。没有验证全群权限、跨进程独占、持久恢复或真实外发，亦未启用自动执行任务。
