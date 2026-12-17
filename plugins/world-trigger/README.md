# Penguin Trigger · World IM 投递与任务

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
