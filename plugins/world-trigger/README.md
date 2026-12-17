# Penguin Trigger · World IM 投递与任务

**先看 [Penguin 消息绑定](IM-HOOK.md)。** 会话用 `penguin session create / ls`，绑定用 `world binding ls / set / rm`。可以先选会话，也可以先选消息位置。由 [Receiver 插件](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-receiver/plugins/world-receiver/HOST.md) 启停服务。切换会话、双群观察、独立输出和受限 Agent 操作共用同一组连接。

下文保留旧版 `trigger` 一次性执行器的用法与历史记录。它和常驻 Hook 使用不同数据库，不应同时消费同一队列。

## 群消息和媒体的使用范围

配合 [Receiver 的 QQ 配置](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-receiver/plugins/world-receiver/QQ.md)，保留群规则的 `--event mention`。若需要观察普通群消息，在 Receiver 逐群开启 receive=all，用另外的 World 订阅或 watch 查看。一次性执行器遇到未点名的群消息返回 observation_only，不下载、不启动模型、不确认。请勿让这个执行器充当普通消息订阅的消费者。

按下例使用 ask 和 agent 时，在对应频道加 `"media":{"subscription":"ask","consumer":"agent"}`。若还需要原处回复，则 reply 与 media 两项使用相同的订阅和消费者。媒体仅在原投递有效时按需读取，CLI 不接受用户自填媒体 URL。

- 图片以原生 image_url 内联输入进入 Task。需要模型有视觉能力。群里的发言人和正文仍分别保留。
- 语音只读取平台提供的转写。交给 Task 的 voice 附件用 transcript 标明来源。platform_asr 表示参考转写，附带人名、时间和数字有歧义时先确认的提示。unavailable 表示没有可读转写，请用户补文字。提示不保证模型一定遵循。不会下载录音或另调语音识别服务。
- 文件支持有限大小的 UTF-8 文本。不支持或不可读的附件有明确占位，不能用占位推断内容。
- 路由库不保存附件正文。Penguin 自身会记录会话，模型也会收到已授权的内容。缺少配置或读取过期时不应自动改用其他会话。当前仍只支持文本回执。

### 12 月 17 日群权限复核

群主在手机 QQ 核对了一群全量、另一群仅点名。重连后，同一个网关观察到实验群的普通消息和点名都走 GROUP_MESSAGE_CREATE。对照群只收到点名。详见[两群对照记录](https://github.com/SXP-Simon/penguin-harness/pull/3#issuecomment-7797970736)。

全量群里未点名的纯语音可能同时没有正文和可读附件。Trigger 先检查来源，再返回 observation_only，避免误报空输入。配套[语音路由测试](https://github.com/SXP-Simon/penguin-harness/pull/3#issuecomment-7798104303)覆盖私聊与群聊同标识、重复投递和空白转写。网关、Task 和发送出口均为模拟。

### 12 月 17 日早期基线

一个测试号，两个群的 @ 对照均收到，普通消息均未观察到。私聊文本文件逐字匹配。初次图片下载被本地域名规则拦截，补齐 QQ NT 域名后，用新私聊图片的真实事件在本机交给 Receiver 和 World，下载 PNG 与原图逐字节一致。未开群权限，未录音或自动回复。

合成入站接真实模型。隔离 Penguin 连续两次识别图标方向、转写数字和文件数字，返回「右-37-62」「右-48-73」，沿用同一 Session。未验证真实音频转写质量。 复跑入口为 Receiver 分支的 `plugins/world-receiver/test/task-smoke.mjs`，设置 WORLD_MODEL_SMOKE=1 和 WORLD_MEDIA_SMOKE=1。

## 真实收件与原处回复

一个操作员、一个可信的本地 World 实例、每个项目一份本地路由库。构建步骤见下方。使用 [Receiver #3](https://github.com/SXP-Simon/penguin-harness/pull/3) 配合 World 的原消息回程。在独立服务中准备无工具、插件、记忆、密钥、技能、钩子、工作台或日程的文本 Agent，指定可用默认模型。执行真实 Task 会调用模型并在 Penguin 产生会话记录。只接入已获处理授权的聊天。

假设资源为 qq/dev，Receiver 的 reply 字段指定订阅 ask 和消费者 agent。在同一可信终端配置 WORLD_PORT、WORLD_TOKEN 和对应的 PENGUIN_HOME，确认 World 为 qq-origin-reply 且 ready。下例在已构建的仓库根目录执行，按实际值替换端口、Agent 和专属空目录。

```powershell
$cli = 'packages/cli/dist/penguin.js'
$key = (world ls qq/dev --json | ConvertFrom-Json).key
node $cli trigger set dev --db live.db --on $key --subscription ask --consumer agent --event mention --to dev1 --back origin
node $cli trigger once dev --db live.db --on qq/dev --project-id default_project --agent-id text_only --workspace ./empty --port 7364 --wait 90
```

set 只执行一次。once 会建立或复用订阅，最多取一条，等待时间单位为秒。下一轮重复 once。可指定成对的 --provider 与 --model-id。私聊使用独立资源、订阅和别名以及 --event message。--expect-input 和 --expect-reply 可限制合成验收文字，注意这些参数会进入进程列表，只使用公开测试串。

认领后有三种情况。

- 完成且原绑定有效时，只向原事件请求一次回复，随后确认投递。换绑或禁止自动回复时只确认。模拟数据无法启动任务。
- 回复结果不明时不自动补发。再取到相同事件只清理队首。World 目前仅在内存保留 60 秒，请先启动消费者。
- 执行异常或 45 秒内未完成时，任务可能还在服务端运行。保留占用，先检查 Penguin 任务，再用 move 换新别名并人工确认滞留投递。不要删除路由库来重试。专属 Session 不与手动输入共用。

## 12 月 17 日联调

一个已登录测试号，私聊 D41、两个群点名 E52 和 F63。QQ 客户端逐项看到对应回执。三条真实 Task 使用三个不同的 Session，三次确认后收件箱为空，接收端中断与拒收计数均为 0，最后回到 idle。 使用 T11、R09、W18。第一轮工具脚本漏执行 set，首条 F63 未启动 Task，补齐绑定并检查列表后按授权重试。另用模拟群入站重复两轮，真实模型两次复用同一 Session。没有验证三账号并发、跨重启恢复或长期记忆。网关由独立插件测试宿主运行，未切换已安装客户端。

`penguin trigger` 是通过 `./cli` 注册的 CLI 插件。只在构建了本分支的命令行内可见。现有聊天连接、桌面应用和 QQ 路由都不需要切换。

## 先看一次换绑

目标是让开发群的点名触发一次处理，移到另一个会话后拦住旧结果。下列 PowerShell 命令从仓库根目录运行，只依赖本分支的[合成样例](example.json)。首次构建需要仓库指定的 pnpm 与 Node 版本。无需账号或外部消息服务。

```powershell
pnpm install --frozen-lockfile
pnpm --filter '@prismshadow/penguin-cli^...' run build
pnpm --filter @prismshadow/penguin-cli gen:ifaces
pnpm --filter @prismshadow/penguin-cli exec tsup

$cli = 'packages/cli/dist/penguin.js'
$db = Join-Path ([IO.Path]::GetTempPath()) ("world-" + [guid]::NewGuid() + ".db")
$raw = Get-Content -Raw -Encoding utf8 plugins/world-trigger/example.json
$d = $raw | ConvertFrom-Json

node $cli trigger set dev --db $db --on $d.event.key --event mention --consumer agent --subscription ask --to s1 --back origin
$raw | node $cli trigger explain dev --db $db
$raw | node $cli trigger plan dev --db $db
node $cli trigger preview $d.deliveryId --db $db
node $cli trigger move dev --db $db --from s1 --to s2 --if-version 1
node $cli trigger preview $d.deliveryId --db $db
node $cli trigger unset dev --db $db --from s2 --if-version 2
node $cli trigger list --db $db
```

第一次预演回传应为 `check_world_reply`，仍须拿事件 ID 交给 World 核权。第二次为 `stale_binding`。最后列表为空。再次运行请选择新库，旧库有意保留投递去重记录、曾用会话归属和版本。

## 如何接入

- 在可信的本地环境接收 v1 投递。把 `world inbox pull ask --consumer agent --json` 的单个对象经标准输入交给 `explain` 或 `plan`。空收件箱返回 null，此时不调用 Trigger。不要把未验证的公共请求直接接到命令。
- `--on` 使用订阅创建时返回的稳定频道摘要。按平台、账号、聊天类型、原始目标及话题区分，摘要不授予权限。每项目使用独立的专用模拟库，一个频道限一条活动规则。不同频道不能复用同一会话别名。
- `--event mention` 需要明确点名，`message` 接收可见消息。自发事件跳过。未给 `--back origin` 时，允许预演内部任务，禁止自动回传。聊天里的 `/new` 只作文本，变更规则必须由操作员显式执行。
- `explain` 不消费投递。只有 `plan` 保存投递和事件标识、规则名与版本。不会把聊天正文写入库。演练结束后，若无须保留结果可移除本次临时库。请勿传入 Penguin 自身数据库。
- 以上预演命令不创建真实任务或发送消息。真实执行只由操作员调用 once。

## 开发检查

```powershell
pnpm --filter @penguinharness/world-trigger typecheck
pnpm --filter @penguinharness/world-trigger test
```
