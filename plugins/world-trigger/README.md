# Penguin Trigger · World IM 投递演练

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
- 实际任务创建、订阅确认、定时运行和平台发信尚未接入。计划不证明已送达。接管前还需验证投递方身份、权限变化、超时恢复、模型数据授权和手动回复与自动回传互斥。

## 开发检查

```powershell
pnpm --filter @penguinharness/world-trigger typecheck
pnpm --filter @penguinharness/world-trigger test
```
