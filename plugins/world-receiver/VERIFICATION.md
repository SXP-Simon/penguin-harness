# World 与 Penguin 的联合验证

最新 QQ 验收见[主动媒体与动态权限实测](QQ.md#主动媒体与动态权限实测)、[双群主动消息实测](QQ.md#双群主动消息实测)与[按会话配置权限](QQ.md#主动文本与权限)。下文保留前一轮固定版本的联合构建结果。

[架构图](https://github.com/SXP-Simon/world-im/blob/feat/cli-events/ARCHITECTURE.md) · [账号与具体绑定](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-trigger/plugins/world-trigger/IM-HOOK.md) · [安装和回退](HOST.md) · [QQ 真机记录](AGENT-BENCH.md)

**先选希望验证的边界。** 下列复跑脚本只会使用虚构消息和模拟平台。普通检查使用本地模型替身或完全不调用模型。最后一组需要主动指定模型配置，会产生模型调用。它们不会登录 QQ 或飞书，也不会替换日用桌面安装。

| 层次 | 实际运行的部分 | 保留的限制 |
| --- | --- | --- |
| 模块测试 | World、Trigger、Receiver、消息库 | 只覆盖可重复的契约和反例 |
| 联合预览 | 两套 CLI、Penguin Server、临时数据库、Worker、平台 SDK、回环模型服务 | 模拟平台网络。回环服务记录合成标记，检查实际送入模型的历史 |
| 模型对照 | 同样的临时项目和真实模型提供方 | 平台仍为模拟。一次成功不能替代多次稳定性评估 |
| 真机证据 | [直接命令](HOOK-BENCH.md)、[自然语言切换](AGENT-BENCH.md)、[QQ 配置与媒体](QQ.md) | 各次记录以文中提交为准。后加的账号自动分配没有在真实群里重测。语音转写使用模拟事件 |

## 同时检查两个 Penguin 分支

**QQ 主动媒体专项**　在 Receiver 根目录构建 messaging 和插件后运行 `node plugins/world-receiver/test/qq-smoke.mjs ../world-im`，使用 World W75 或更新版本。无需 QQ 凭据或 Trigger。预期最后三行均以 PASS 开头，分别核对媒体与撤权、主动文字与权限、重连与解绑。语音入站转写另用 `node --import tsx plugins/world-receiver/test/qq-voice-smoke.mjs ../world-im ../penguin-world-trigger`，不会录音。

**QQ 独立输出专项**　从 Receiver 分支根目录构建 messaging 和插件后，运行 `node --import tsx plugins/world-receiver/test/qq-output-smoke.mjs ../world-im ../penguin-world-trigger`。此项可直接联用三个检出目录。真实绑定存储使用内存 SQLite，Session 校验和 QQ 网络使用测试替身。覆盖只读目标、撤权通知、开关变化和发前复查冲突、恢复授权后重放同一任务、删除绑定。只有首条和恢复后的新任务可以写入模拟出口。

本轮 Windows 开发环境为 Node 26.7.0、pnpm 11.18.0。输入为共同的 [main 389b188d](https://github.com/SXP-Simon/penguin-harness/commit/389b188dbae24c360f2988cf5664f714a38b1594)、Trigger [f0049c14](https://github.com/SXP-Simon/penguin-harness/commit/f0049c14ce1b1877cab2af5d8fb5be21deaeea90)、Receiver [44fa787d](https://github.com/SXP-Simon/penguin-harness/commit/44fa787de4641e44cc9ce2f8212e3cf02878a663) 和 World [743792df](https://github.com/SXP-Simon/world-im/commit/743792dff3500d9271be0b37d86db9ee8f76bdbd) 的运行时代码。文档更新不影响这组结果。两个 Penguin 分支都以 main 为目标，彼此没有合并。

在独立检出的 Receiver 仓库根目录运行下列 PowerShell。假设相邻目录名为 `penguin-world-trigger` 和 `world-im`，两个 Penguin 仓库的 `fork` 均指项目所有者的同一个 fork。输入必须来自受信任的本地代码。脚本会执行这些代码。运行前确认指定父目录有足够空间。

```powershell
git fetch fork main
git -C ../penguin-world-trigger fetch fork main
New-Item -ItemType Directory -Force ../World-PR-review | Out-Null
$world = (Resolve-Path ../world-im).Path
$preview = node plugins/world-receiver/test/preview.mjs ../penguin-world-trigger ../World-PR-review | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$preview.dir) { throw 'preview failed' }
$preview
Set-Location -LiteralPath $preview.dir
pnpm install --frozen-lockfile
pnpm --workspace-concurrency=1 --filter '@prismshadow/penguin-cli...' --filter '@penguinharness/world-receiver...' --if-present run build
```

[预览脚本](test/preview.mjs) 用 `git archive` 生成源码副本，将两份已提交的差异依次应用到同一 main。脚本核对共同基线，拒绝未知的源码重叠。唯一共同修改的文件为 `pnpm-lock.yaml`。它会先证明去掉两个插件和 CLI 的新增依赖后，两份锁文件均与 main 一致，再在副本中合并这三处条目。若依赖已变或主线前移导致不兼容，请检查真实差异再更新脚本。副本没有 Git 元数据，不产生合并提交。

本次实际使用预热缓存，安装加 `--offline --ignore-scripts`，构建使用本地已有的 Dugite 缓存。新环境按仓库安装要求准备依赖。构建前找不到 CLI 入口和归档目录缺少 Git 元数据会有警告，本次以完成构建和实际调用 CLI 为准。

## 无真实模型、无真实平台

以下从刚构建的副本运行，`$world` 指向配套 World 源码。先确认没有把生产项目的环境变量带入测试终端。

```powershell
node_modules/.bin/tsx.cmd "$world/examples/hook-smoke.mjs" . packages/cli/dist/penguin.js
node plugins/world-receiver/test/managed-smoke.mjs $world .
node plugins/world-receiver/test/qq-smoke.mjs $world
node plugins/world-receiver/test/feishu-smoke.mjs $world
node plugins/world-receiver/test/history-smoke.mjs $world
node --import tsx plugins/world-receiver/test/session-hook-smoke.mjs $world .
node --import tsx plugins/world-receiver/test/qq-voice-smoke.mjs $world .
node --import tsx plugins/world-receiver/test/account-agent-smoke.mjs $world . --offline
node --import tsx plugins/world-receiver/test/account-isolation-smoke.mjs $world .
```

| 脚本 | 本轮观察 |
| --- | --- |
| [hook-smoke](https://github.com/SXP-Simon/world-im/blob/feat/cli-events/examples/hook-smoke.mjs) | 6 个位置、12 条绑定、8 个模拟任务、6 次模拟回执、2 次切换、无真实发送 |
| [managed](test/managed-smoke.mjs) | 实际 Server 启停两轮。两个端点可达，重复 Worker 被拒绝，停止后无残留 |
| [qq](test/qq-smoke.mjs) | 每绑定一条连接，心跳、重连恢复、私聊与群点名隔离、重投及解绑 |
| [feishu](test/feishu-smoke.mjs) | 两个平台根、2 次原话题回复、1 次表情、1 次独立发送。未认领事件仍给旧桥 |
| [history](test/history-smoke.mjs) | 4 个话题历史 GET 覆盖正常、跨话题、拒绝、空页。两次本地拒绝，0 入队、0 发送 |
| [session-hook](test/session-hook-smoke.mjs) | 从会话和位置两个入口管理同一条绑定。预览、手动优先、暂停恢复、重复 `/new`。0 个模型任务 |
| [qq-voice](test/qq-voice-smoke.mjs) | 私聊、群聊转写与缺失转写分别处理，无串发或重复。没有使用麦克风 |
| [account-agent](test/account-agent-smoke.mjs) | 42 手动指定，43 首次分配后复用，重投仅处理一次。4 个会话各有 1、2、0、1 个 Task，观察为 0。解绑保留历史 |
| [account-isolation](test/account-isolation-smoke.mjs) | 两个 QQ 群、一个同标识私聊、两个飞书话题并发使用相同消息编号，得到 5 个不同会话和 6 次模型请求。只有一次追问带入本群前文，旁听任务与标题请求都为 0 |

### 复现标题请求的开销

[回环模型](test/loopback-model.mjs) 直接检查合成输入标记。使用相同 CLI、相同四个任务，仅切换 Server。原 Server 产生 4 次对话和 3 次标题请求，配套 Server 产生 4 次对话和 0 次标题请求。两个结果都收到 4 条模拟话题回复。该差异仅限这个样本，不能用作真实费用下降比例。

对照需要**单独构建**的两个 Penguin 检出。在未合并 Trigger 的 Receiver 根目录运行，不能在同一个联合副本中拿同一份 Server 自比。原始记录见 [R58](https://github.com/SXP-Simon/penguin-harness/pull/3#issuecomment-7807313262)。

```powershell
node --import tsx plugins/world-receiver/test/account-agent-smoke.mjs ../world-im ../penguin-world-trigger --offline --baseline-titles
node --import tsx plugins/world-receiver/test/account-agent-smoke.mjs ../world-im ../penguin-world-trigger --offline
```

## 可选真实模型

以下回到联合副本。只在获准使用的测试终端设置 `WORLD_TEST_PROJECT` 为项目 TOML 的绝对路径。[测试宿主](test/agent-lab.mjs) 把选中的默认模型及其提供方配置复制到隔离项目，退出时清理临时目录。不要提交密钥、完整日志或真实消息。平台请求仍由测试替身接收。

```powershell
node --import tsx plugins/world-receiver/test/agent-smoke.mjs $world .
node --import tsx plugins/world-receiver/test/feishu-agent-smoke.mjs $world .
node --import tsx plugins/world-receiver/test/current-agent-smoke.mjs $world .
node --import tsx plugins/world-receiver/test/account-agent-smoke.mjs $world .
```

| 测试 | 需要检查的实际结果 |
| --- | --- |
| [自然语言切换](test/agent-smoke.mjs) | 新旧会话分开。解释命令、转述原话和换话题不切换。未授权用户或引用即使触发工具请求，也不得通过宿主审批 |
| [飞书对话与独立输出](test/feishu-agent-smoke.mjs) | 3 个任务只产生两次 SDK 请求，一次原话题答复和一次本地用户任务报告。解绑后新任务不再发送 |
| [当前事件工具](test/current-agent-smoke.mjs) | 先查权限再显式回复，宿主不追加自动回复。普通答复照常回发。最后只切换会话 |
| [账号分配](test/account-agent-smoke.mjs) | 4 个任务均回原话题。只观察的会话没有任务，重开不重复处理原指令 |

**本轮结果**　这四组在上面的联合构建中依次跑通。受限切换的 7 个真实任务里，解释、转述和换话题均未调用工具。未授权发言人与非原始输入各触发一次工具尝试，宿主均未批准，版本保持 v2。当前事件工具组先检查权限后显式回复一次，普通自动答复一次，重开时没有第三次发送。账号分配组与离线组的 4 条原处回执一致，旁听为 0。以上统计中的真实部分是模型、授权与宿主，所有平台发送都被测试替身接收。

### 怎样读失败结果

- 先判断失败发生在平台适配、宿主审批、Session 创建、模型输出还是回执确认。`world status` 与 `world binding ls --status` 分别检查运行时和具体绑定。
- 模型可能提出无权执行的请求。必须核对**审批结果和绑定版本**，不能只数工具调用，也不能依据机器人说“已完成”判定通过。
- 断线、超时或未确认发送时单独记录。测试需要独立目录、端口和虚构标识。不得用真实会话历史补齐测试数据，也不要自动重放真实发送。

### 模块回归

在各自已经构建的目录内执行。World 运行 `node --test`。Trigger 运行 `pnpm --filter ./plugins/world-trigger test`。Receiver 运行 `pnpm --filter ./plugins/world-receiver test` 和 `pnpm --filter ./library/messaging test`。这组版本分别通过 76、72、11 和 248 项，消息库另有 1 项跳过。单元项、联合实验和真机记录有交叉，不能相加当成产品通过率。
