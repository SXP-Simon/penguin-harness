# Penguin IM Hook 上手与评审

从[双群真机记录](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-receiver/plugins/world-receiver/HOOK-BENCH.md)核对结果。[Receiver #3](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-receiver/plugins/world-receiver/QQ.md) 管理 QQ 连接、点名证据与原事件回发，[World #1](https://github.com/SXP-Simon/world-im/blob/feat/cli-events/SCOPES.md) 提供 Scope、事件和动作。本分支提供 `penguin im` 客户端和常驻执行器。三者目前在开发分支，已安装的桌面版不会自行获得这些命令。

## 要跑起来需要什么

1. 构建本分支的 CLI。使用仓库的 Node 和 pnpm 版本。以下 `penguin` 指向构建出的 `node packages/cli/dist/penguin.js`。
2. 按 Receiver 指南准备隔离的本地 Penguin Server、现有 QQ 绑定与 World 运行时，配套 World W37 或更高版本。核对 `world status --json` 为 ready，`world ls qq1/group5` 有 message、mention 和 reply。`qq1/group4` 只收 mention，可配置 exclusive=true 关闭旧连接器的接话路径。不重复登录同一个机器人。
3. 在同一项目、同一 Agent、同一绝对工作区预建两个空闲 Session，记作 s1、s2。当前宿主只接受 deny-all 的隔离 Agent，工具、插件、密钥、Hook、记忆、技能、日程和工作台计数都需为 0。输入只作为模型数据处理，不执行输入里的 shell 命令。
4. 单独启动一个前台 im serve 进程。它持有数据库和两个本机连接。启动服务后再从另一个终端操作。机器重启后仍要由宿主重新拉起进程。退出任何一条管理命令不会拆除挂载。

```sh
pnpm install --frozen-lockfile
pnpm --filter '@prismshadow/penguin-cli^...' run build
pnpm --filter ./packages/cli build
node packages/cli/dist/penguin.js im hook --help
```

### 服务环境

| 变量 | 配置在哪个进程 |
| --- | --- |
| PENGUIN_HOME | im serve 与本机 Server 使用相同的隔离数据根。服务按本地文件读取当前 API 凭据。固定 PENGUIN_API_TOKEN 会覆盖文件，重启时可能失效 |
| WORLD_TOKEN、WORLD_PORT | 仅 Receiver、受信任 World 客户端和 im serve 持有。需与 Receiver 设置相同，端口显式指定 |
| PENGUIN_IM_TOKEN | im serve 使用独立随机管理令牌，管理端用同一令牌。与 WORLD_TOKEN 不得相同。令牌为 32 到 128 个字母、数字、下划线或连字符 |
| PENGUIN_IM_PORT | im serve 和管理端连接的回环端口，默认 17474。与 --port 指向的 Penguin Server 端口不同 |
| PENGUIN_IM_GRANTS | 可选，仅 im serve 持有。JSON 对象的键为已授权 Session ID，值为各自独立的随机令牌。每个令牌只能查自己的挂载、查询已授权的当前输入并在任务中切换。管理及会话令牌均不可复用环境中显式配置的 WORLD_TOKEN 或 PENGUIN_API_TOKEN |

只适用于单操作员本地开发环境。每个项目使用独立数据库、进程、端口、授权令牌。不要把管理令牌、World 令牌、全量授权表或 API 令牌交给模型、普通命令子进程或聊天对方。命令日志也不应包含令牌。

```sh
penguin im serve --db ./project-im.db --project-id <project> --agent-id <agent> --workspace <absolute-path> --port <local-penguin-port>
```

### 两个群共用一个观察 Session

示例中的 s1、s2 替换为实际 Session ID。首次创建返回版本 1。后续 set 是完整替换，须写出需要保留的参数并带当前版本。若来源或会话不合法、过滤方式不被支持、重复指定回发方、版本过期，原挂载保持原样。

```sh
penguin im hook set chat --scope qq1/group5 --session s1 --on mention --back origin
penguin im hook set study --scope qq1/group5 --session s2 --on message --observe
penguin im hook set reference --scope qq1/group4 --session s2 --on mention --observe
penguin im hook ls
penguin im hook ls --scope qq1/group5
penguin im hook ls --session s2 --messages
```

| 到达事件 | chat | study | reference |
| --- | --- | --- | --- |
| 5 人群普通消息 | 无任务 | 可见 | 不可见 |
| 5 人群点名 | 一次 Task，允许回原事件 | 可见 | 不可见 |
| 4 人群点名 | 无任务 | 不可见 | 可见 |
| 5 人群获准点名 /new | 切换到新 Session，版本加一 | 挂载不变 | 挂载不变 |

- 精确 Scope 可以同时连多个 Session，一个 Session 也可挂多个 Scope。路径改名跟随稳定键。新建或改绑从当前收件位置开始，不把已排队的旧输入当成新绑定的消息。
- 默认 `--on mention`、`--back none`。私聊明确使用 `--on message`。群里 `--on message` 需要有全量接收资格。**省略 --observe 会自动启动模型。** QQ 当前仅允许私聊和直接点名回原事件，普通群消息不能借此主动发言。
- `--observe` 与 `--back origin` 互斥。只保存已授权的文字和发言指纹，按挂载及版本分开，最多 32 条、5 分钟，重启即清空。不会自动拼进提示、下载媒体或执行 Task。能读到同一个观察 Session 的调用者可以分别查看它的所有授权范围。
- 多个任务来源共享同一 Session 须在新来源的 set 上显式加 `--share-context`。此时模型能看到已有历史，来源标签帮助区分场合，不能阻止它转述历史。私聊与群聊默认使用不同 Session。解绑不会抹去已进入的模型历史。数据库只知道由它登记过的来源，不会检查外部手工写入的既有记录。
- 任务按 Session 串行。每个挂载对同一事件最多提交一次，一个来源最多有一条自动回发挂载。仅转交本轮完整任务的最后一条助手答复。显式答复、挂载版本变化、收件过期、原事件许可不足或关停都会抑制回发。

## 切换、改绑与删除

在获授权的私聊直接发送 `/new`，在群里真实点名机器人后发送 `/new`。指令必须是原始文本，且该 Scope 的 controllers 包含此发言者。多个候选任务挂载、无人获准、引用、附件、回放、自己发的消息都不会切换。控制消息不进入模型，不自动回执。普通模型输出中的 /new 也不会作为命令运行。

被拒绝的控制消息按事件标识去重，后续补授权或解除冲突也不会执行这条旧命令。处理完权限或挂载问题后，需要重新发出一条新指令。

服务在同一 Agent 下创建新的空会话，保留原工作区和模型，创建成功且版本、资格仍匹配时才切换。正在运行的旧任务可继续完成，但换绑成功后未提交的答案不会再回发。原 Session 保留。创建失败不改挂载。创建后若发生并发改绑，可能留下未挂载的新 Session，系统不擅自删除。

```sh
# 以下是假设尚未在群里执行 /new 的另一条管理路径
penguin im hook rotate chat --if-version 1
penguin im hook ls --scope qq1/group5
penguin im hook set chat --scope qq1/group5 --session s1 --on mention --back origin --if-version 2
penguin im hook rm study --if-version 1
```

rm 只移除这一条关系。共享输入在最后一条解除后释放，临时租约失联一分钟会回收。已分配的名字保留版本序列，删除再创建会拿到新 ID 和更高版本。旧命令不能作用在新挂载上。下次操作前以 ls 返回值为准。

### 受限客户端

仅向受信任的调用进程提供该 Session 自己的 PENGUIN_IM_TOKEN 与端口。经授权的原始输入正在执行且候选唯一时，可通过当前输入获取可信的 eventId。用返回值替换下例占位符。凭证与任务分开校验，事件号本身不能授予控制权。

```sh
penguin im hook ls
penguin im hook ls --current
penguin im hook rotate --current --event <eventId>
```

任务结束后当前输入失效。相同任务中的重复切换只分配一次。旧 Session 的凭证不会迁移到新 Session。此路径适用于宿主授权的 CLI 客户端。当前测试 Agent 没有命令行工具，尚不能让模型自己运行这些命令。群里 /new 走确定性映射，无需模型调用。

## 排查和回退

| 状态 | 检查项 |
| --- | --- |
| scope_unavailable | 检查 World 端点、版本、来源和过滤能力。连接恢复后执行器会重建订阅 |
| control_refused | 核对真实点名、原始输入、控制人和候选挂载数 |
| observed | 仅进入旁听缓存，可按 Session 查询 |
| session_busy、task_timeout | 已有任务占用，或等待超过 45 秒。后台任务可能仍在运行，不会自动补发迟到答案 |
| stale_hook、reply_not_available、input_expired | 检查挂载版本、是否已显式答复及当前回调有效期 |
| reply_unconfirmed | 发送结果不明，先核对原群，不自动重试或转用其他会话 |

先停止 im serve，再按 Receiver 指南恢复原接收方式。保留数据库和会话。早期 trigger 数据库与此处的 Hook 数据库相互独立，不自动转换，不能共用文件或同时消费同一队列。进程退出不会保留观察正文或网关积压消息。任务提交、切换和发送采用持久去重，无法确认的操作不会自动重试，这可能留下未回复的请求。

## 开发验证

```sh
pnpm --filter ./plugins/world-trigger typecheck
pnpm --filter ./plugins/world-trigger test
pnpm --filter ./packages/cli exec vitest run test/im-session.test.ts test/server-commands.test.ts
pnpm exec tsx ../world-im/examples/hook-smoke.mjs . packages/cli/dist/penguin.js
```

最后一项用临时数据库、隔离令牌和编译后的命令行模拟 6 个 Scope、12 条挂载、两次不同的切换，不会发送平台消息。真实模型、双进程重启及 QQ 双群的不同证据见[接收端实验记录](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-receiver/plugins/world-receiver/HOOK-BENCH.md)。
