# Penguin 消息绑定

[用户操作与架构图](https://github.com/SXP-Simon/world-im/blob/feat/cli-events/ARCHITECTURE.md) · [托管配置](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-receiver/plugins/world-receiver/HOST.md) · [真机自然语言切换](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-receiver/plugins/world-receiver/AGENT-BENCH.md) · [实测与复跑](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-receiver/plugins/world-receiver/VERIFICATION.md)

一条消息绑定（Binding）保存一个位置和一个会话的收发规则。消息位置由 World 提供，Session 及历史由 Penguin 保存。两个方向都可以列出绑定。关闭命令行不会解除关系。`world hook` 是兼容入口，Hook 也保留在执行器和配置字段名中。正式桌面安装不随开发分支更新。

## 选用哪个版本

| 使用目的 | 从哪里开始 |
| --- | --- |
| 单独评审核心接口、账号首次分配、多对多挂载和当前会话重开 | 本分支及下面的命令说明 |
| 让配对管理员通过私聊提议共享，或让 Agent 发送批准的报告 | [Connector 联合安装](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1) 与 [QQ 操作手册](https://github.com/Prism-Shadow/penguin-harness-im-connector/blob/feat/qq-integration/docs/QQ.md) |

Penguin 负责创建会话、运行任务和审批本次任务中的原生工具调用。[审批入口](../../packages/cli/src/im-agent.ts)要求任务归属、Agent 配置和启用项一致。单独运行这条分支时，未知或缺失的审批回调会拒绝操作。联合版装入 Connector 提供的执行器，才具备下面三种按来源授权的能力。

- 群内获准成员可以在本群重开当前会话。其他群的关联保持原样。
- 指定私聊的管理员可以向 Agent 提出共享或拆分请求。工具只返回待确认。相同发言者需要在该私聊直接确认宿主提供的预览。旧历史保留，新会话从空白开始。
- 群报告授权只允许使用当前任务的产物。模型没有本机文件选择器，实际发送还要经过平台和本群许可。

联合版的 `WORLD_AGENT_PROFILE=delegated` 与 `PENGUIN_IM_DELEGATED=1` 必须按手册同时配置。不要用已有的通用高权限工具替代。文末的 v1 至 v3 说明适用于本分支。联合版首次确认新授权会写入 v6，封存共享历史至少需要 v5。切换前停写并按版本备份。旧 Worker 不能直接打开新库。

## 先给 Agent 接一个账号

账号规则决定哪些**已经批准的位置**可以在首次提及时分配会话。具体绑定决定某一个位置由哪个 Session 接收，以及能否回发。管理员可以从账号开始，也可以跳过这一步，直接建立具体绑定。两种方式复用同一个平台连接。

### 确认范围并启用

1. 使用可信项目的 Penguin Server、CLI 和 Worker。一个 Worker 固定项目、Agent 和工作区。首次保存账号规则前，停写并备份绑定数据库。保存后数据库为 v3，删除规则也不降级。
2. 在 Receiver 配置的**具体群或话题**显式设置 `"autoSession": true`。QQ 群必须由新接收端独占。私聊、只发位置和未点名的普通消息不参与当前的自动分配。私聊可手动绑定并选择 `--on message`。
3. 管理员预览账号，核对 `agent`、每行 `scope` 和 `key`、原处回复资格 `reply`，以及将移除的 `removed`。管理员令牌与 Agent 的当前任务令牌分离。预览不创建会话。

```sh
world binding ls --accounts --json
world binding ls --account fs1 --json
world binding set team --scope fs1 --agent ema --selection <本次预览的selection> --on mention --back origin
world binding ls --scope fs1/team/thread/42 --status
```

- `--selection` 确认**整批预览**。不能用它选择预览中的任意子集。想先试一个话题，可以只让该话题声明 `autoSession`，或直接手动绑定。新增位置不会自行加入既有规则。
- 新规则只能指向当前宿主配置的 Agent。自动分配固定接收提及。默认 `--back none`，回原处需明确选择 `origin`，且每个将接管的位置都允许原处回复。已有具体手动绑定优先，独立旁听不参与抢答。
- 已有规则重新保存时重新预览，附上 `--if-version <rule.version>` 和完整设置。出现 `selection_changed` 或 `stale_hook` 时重新展示差异，不能静默替用户接受。删除整条规则只移除其仍管理的具体绑定，保留手动绑定、会话与历史。

### 一个话题的状态

| 预览的 state | 当前含义 | 下一步 |
| --- | --- | --- |
| `new` | 位置符合适配器声明，尚未纳入 | 预览确认后保存 |
| `pending` | 等候首个合格事件 | 收到新的、直接点名的原始非空文本后才分配。附件、引用、重放和首条 `/new` 不用于首次分配 |
| `allocating` | 已预留，创建尚未确认 | 暂不重试。若重启后仍滞留，先查空会话和请求结果。可手动关联确认过的会话 |
| `managed` | 已有 `managedBy` 指向该规则的具体绑定 | 后续沿用原会话。`/new` 更换会话后仍由原规则管理 |
| `fixed` | 用户已经指定具体会话 | 管理员按具体绑定的名称、版本更换，账号规则不覆盖 |
| `paused` | 该位置停止自动分配 | 明确恢复后从新的收件位置等待下一次提及 |

```sh
world binding set team --pause <话题key> --if-version <账号规则版本>
world binding set team --resume <话题key> --if-version <最新规则版本>
world binding set <具体绑定名> --session <用户指定的Session> --if-version <具体绑定版本>
world binding rm team --if-version <最新规则版本>
```

以上是独立的操作示例。暂停只移除当前自动关系，不删除旧会话，也不会中断相邻话题正在创建的会话。指定已有会话会把该位置变成手动管理。若要恢复账号默认，先移除手动绑定，再在账号预览中确认该位置已暂停并执行 `--resume`。未纳入的地点需要重新预览保存。自动绑定移除后也保持暂停，避免下一条提及立刻重建。

**模型调用边界。** 配套 CLI 给 IM 发起的直接任务附加本地初始标题 `IM · <会话散列前八位>`。配套 Server 仅在标题为空时采用它，以免再把首条正文交给标题模型。现有人工标题保留。旧 Server 可能忽略此字段。对照使用 4 个任务，标题请求从 3 降至 0，见[离线复现](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-receiver/plugins/world-receiver/VERIFICATION.md)。普通问答仍需模型，工具也可能发起额外轮次。

## 先选会话，也可以先选位置

在可信的本机环境使用已构建的 `node packages/cli/dist/penguin.js` 和 [World CLI](https://github.com/SXP-Simon/world-im/blob/feat/cli-events/README.md) 的 `node src/cli.mjs`。下文分别简写为 `penguin` 和 `world`。先按 [Receiver 配置](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-receiver/plugins/world-receiver/HOST.md) 启用同一项目的本地服务。不要用线上项目练习。以下名字、路径及会话都是占位示例。

```sh
penguin session ls --project-id default_project --agent-id ema --json
penguin session create --project-id default_project --agent-id ema --workspace <绝对路径> --json
world ls
world ls qq1/group5
world binding ls --scope qq1/group5
world binding ls --session <完整会话ID> --status
```

`create` 只创建一个常规空会话。普通模式输出完整 ID，JSON 模式只返回 `sessionId`。不提交 Task，不复制聊天历史。省略模型使用项目默认值，需要指定模型时同时传 `--model-id`、`--provider`。新会话工具审批默认 `deny-all`。已登记受限工具的 Agent 需加 `--approve always-ask`。不要用最短 ID、最近活跃会话或昵称推断目标。

- 使用相同项目、Agent 和绝对工作区。当前实验只允许隔离 Agent。插件、密钥库、内部 Hook、记忆、技能、日程和工作台计数都须为零。工具也为零时，审批模式必须为 `deny-all`。例外为配置完全匹配的一个 World 工具适配器，见下文。
- 交互选择时保存 `world ls` 返回的 `on` 和 `key`。带路径的 `set` 可同时传 `--scope-id <key>`。名称被另一位置占用时会返回 `scope_mismatch`。旧版脚本只传路径时无法检测选择期间的换人。
- 新建绑定从版本 1 开始。带路径的更新会完整替换策略，须带 `--if-version`。只换会话则省略 `--scope`，只提交新会话 ID 和当前版本，保留原策略、稳定键和连接 ID。拒绝混入 `--share-context` 等额外权限。版本冲突时先刷新，避免覆盖别人的编辑。

## 用两个群理解多对多绑定

```sh
world binding set chat --scope qq1/group5 --scope-id <群5的key> --session s1 --on mention --back origin
world binding set study --scope qq1/group5 --scope-id <群5的key> --session s2 --on message --observe
world binding set reference --scope qq1/group4 --scope-id <群4的key> --session s2 --on mention --observe
world binding ls --session s2 --messages
```

| 到达事件 | chat | study | reference |
| --- | --- | --- | --- |
| 5 人群普通消息 | 无任务 | 可见 | 不可见 |
| 5 人群点名 | 一次 Task，允许回原事件 | 可见 | 不可见 |
| 4 人群点名 | 无任务 | 不可见 | 可见 |
| 5 人群获准点名 /new | 切换到新 Session，版本加一 | 绑定不变 | 绑定不变 |

- 精确 Scope 可以同时连多个 Session，一个 Session 也可挂多个 Scope。路径改名跟随稳定键。新建或改绑从当前收件位置开始，不把已排队的旧输入当成新绑定的消息。
- 默认 `--on mention`、`--back none`。私聊明确使用 `--on message`。群里 `--on message` 需要有全量接收资格。**省略 --observe 会自动启动模型。** QQ 当前仅允许私聊和直接点名回原事件，普通群消息不能借此主动发言。
- `--observe` 与 `--back origin` 互斥。只保存已授权的文字和发言指纹，按绑定及版本分开，最多 32 条、5 分钟，重启即清空。不会自动拼进提示、下载媒体或执行 Task。能读到同一个观察 Session 的调用者可以分别查看它的所有授权范围。
- 多个任务来源共享同一 Session 须在新来源的 set 上显式加 `--share-context`。此时模型能看到已有历史，来源标签帮助区分场合，不能阻止它转述历史。私聊与群聊默认使用不同 Session。解绑不会抹去已进入的模型历史。数据库只知道由它登记过的来源，不会检查外部手工写入的既有记录。

- 一条连接对一个事件最多启动一次任务，同一个会话的任务串行。一个消息位置最多有一个原位回发方。主动回复、版本失效、关停、撤权和过期都能拦住尚未提交的自动答复。已提交给平台的消息不能撤回。
- 手动修改连接从新的收件位置开始，不把旧排队消息交给新绑定。直接命令和 Agent 重开会话由原事件定位，不全局切换其他连接。

## 独立输出

```sh
world binding set topic --scope fs1/team/thread/42 --session s3 --on mention --back origin --emit each --markdown
world binding set daily --scope fs1/report --session s4 --on none --back scope --emit final
world binding ls --session s4 --status
```

| 选择 | 约束 |
| --- | --- |
| `--back origin` | 仅回复当前事件。手动输入和其他会话的任务不会跟随原消息发出 |
| `--on none --back scope` | 只输出，不创建输入订阅。必须有目标发送能力。不会自动创建日报任务 |
| `--emit final` | 输出启用时的默认选项，成功结束后提交最终回答 |
| `--emit each` | 每条完整公开助手文字按顺序提交。已提交部分不会随任务失败回滚 |
| `--emit none` | 禁止自动输出。原处回发可留给受限工具，不允许用于独立输出 |
| `--split line`、`--markdown` | 按行拆分与富文本可分别选择。逐一校验目标支持、条数和长度 |

独立输出只跟随未归档的普通用户会话。会话不能属于组织，也不能已有旧消息绑定。同一项目、Agent、工作区与审批检查仍生效。该会话可同时旁听多个范围。旁听文字不自动进入提示。已登记 IM 任务历史的会话不能开启独立输出，曾经独立输出的会话也不能改成 IM 任务入口。解绑后仍保留这项隔离。需要转换用途时另开会话。

确认 `listener=watching` 后再启动本地用户任务。`pending`、`connecting`、`retrying` 期间不能保证接住任务。重连不补发历史或中途接入的任务，排除工具、子任务、思考和压缩记录。[飞书接入](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-receiver/plugins/world-receiver/FEISHU.md) 支持按目标授权。

### QQ 独立输出

仅发一次时直接用 [World 的发送命令](https://github.com/SXP-Simon/world-im/blob/feat/cli-events/SCOPES.md#qq-主动发送)。需要持续把指定 Session 的公开最终回答发往一个 QQ 会话时，先由操作员在 [Receiver](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-receiver/plugins/world-receiver/QQ.md#主动文本与权限) 对该会话开启 `send`。核对普通 `ls` 的 key 并设置 `KEY`，再显式查询权限。

```sh
world ls qq1/group5 --permissions --scope-id "$KEY" --json
```

仅当目标无误、`localSend=true` 且 `proactive=allowed` 时，再为一个专门对外输出的普通用户 Session 建立挂载。此后的任务结果会向群成员公开，不要绑定含有私聊资料的会话。

```sh
world binding set bulletin --scope qq1/group5 --scope-id "$KEY" --session s4 --on none --back scope --emit final
world binding ls --session s4 --status
```

QQ 每次仅允许一条纯文本。逐条、分行或 Markdown 会被拒绝。输出前重新读取目标，Receiver 随后再查平台开关。收到 `output_refused_or_unconfirmed` 时先核对原会话，不能直接重跑任务。停止持续外发用 `world binding rm bulletin --if-version <当前版本>`，再按需关闭 Receiver 的 `send` 权限。`--back origin` 的原事件回复不依赖主动开关。

## 新建并关联、选择已有会话、解除

```sh
penguin session create --agent-id ema --workspace <绝对路径> --json
world binding set chat --session s3 --if-version 1
world binding ls --scope qq1/group5
world binding set chat --session s1 --if-version 2
world binding rm study --if-version 1
```

在这个例子里 `s3` 是创建返回的 ID，`s1` 是已有会话。新建与关联分开执行。创建成功但改绑失败时保留新会话，先核对旧连接。不能用新版本静默重试。

rm 只移除这一条关系。共享输入在最后一条解除后释放，临时租约失联一分钟会回收。已分配的名字保留版本序列，删除再创建会拿到新 ID 和更高版本。旧命令不能作用在新绑定上。下次操作前以 ls 返回值为准。

## 从消息里重开当前会话

在获授权的私聊直接发送 `/new`，在群里真实点名机器人后发送 `/new`。指令必须是原始文本，且该 Scope 的 controllers 包含此发言者。多个候选任务绑定、无人获准、引用、附件、回放、自己发的消息都不会切换。控制消息不进入模型，不自动回执。普通模型输出中的 /new 也不会作为命令运行。

被拒绝的控制消息按事件标识去重，后续补授权或解除冲突也不会执行这条旧命令。处理完权限或绑定问题后，需要重新发出一条新指令。

服务在同一 Agent 下创建新的空会话，保留原工作区和模型，创建成功且版本、资格仍匹配时才切换。正在运行的旧任务可继续完成，但换绑成功后未提交的答案不会再回发。原 Session 保留。创建失败不改绑定。创建后若发生并发改绑，可能留下未绑定的新 Session，系统不擅自删除。

自然语言请求由本轮模型选择 `rotate_current`。适配器调用固定的 `world hook rotate --current --event <id>`，不拼接 shell。和直接命令共用创建与提交过程。命令行中的 `rotate` 仍兼容旧客户端，日常管理使用独立的 `session create` 和 `hook set` 即可。普通对话切换后新旧目标都留在默认会话列表，后台 CLI 任务的切换保留后台来源。

- 原生审批只对正在处理的主任务开放。授权仅限当前事件、连接、版本和操作，10 秒内仅消费一次。模型不能选任意目标或拿到管理令牌。未授权用户、引用和歧义输入即使模型发起调用也被宿主拒绝。
- 可选择 `WORLD_AGENT_PROFILE=conversation`，额外允许 `inspect_current` 和 `reply_current`。一次只读检查，随后最多批准一个变更，回复和切换二选一。回复须绑定已批准的正文和当前原事件，要求 `back=origin` 与 `emit=final/none`。明确回复已批准时不再补发自动答复，结果不明也不重复。
- 另一种方式是给受信进程单独的 Session 令牌。它可用 `world binding ls --current` 获取本轮有权操作的输入，再以同一会话令牌调用 `world hook rotate --current --event <id>`。任务结束失效，旧会话令牌不能操作新会话。不要把这种进程权限交给模型。

## 服务环境和回退

推荐由 [Receiver](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-receiver/plugins/world-receiver/HOST.md) 管理 Worker。管理客户端 `world binding` 使用独立的 `WORLD_HOOK_PORT` 和 `WORLD_HOOK_TOKEN`。兼容客户端 `penguin im hook` 用 `PENGUIN_IM_PORT` 和 `PENGUIN_IM_TOKEN` 指向同一端口和同一管理令牌。两者使用同一份数据库。手工调试时先关闭托管 Worker，再按下表单独运行。

| 变量 | 配置在哪个进程 |
| --- | --- |
| PENGUIN_HOME | im serve 与本机 Server 使用相同的隔离数据根。服务按本地文件读取当前 API 凭据。固定 PENGUIN_API_TOKEN 会覆盖文件，重启时可能失效 |
| WORLD_TOKEN、WORLD_PORT | 仅 Receiver、受信任 World 客户端和 im serve 持有。需与 Receiver 设置相同，端口显式指定 |
| PENGUIN_IM_TOKEN | im serve 使用独立随机管理令牌，管理端用同一令牌。与 WORLD_TOKEN 不得相同。令牌为 32 到 128 个字母、数字、下划线或连字符 |
| PENGUIN_IM_PORT | im serve 和管理端连接的回环端口，默认 17474。与 --port 指向的 Penguin Server 端口不同 |
| PENGUIN_IM_GRANTS | 可选，仅 im serve 持有。JSON 对象的键为已授权 Session ID，值为各自独立的随机令牌。每个令牌只能查自己的绑定、查询已授权的当前输入并在任务中切换。管理及会话令牌均不可复用环境中显式配置的 WORLD_TOKEN 或 PENGUIN_API_TOKEN |

只适用于单操作员本地开发环境。每个项目使用独立数据库、进程、端口、授权令牌。不要把管理令牌、World 令牌、全量授权表或 API 令牌交给模型、普通命令子进程或聊天对方。命令日志也不应包含令牌。

```sh
penguin im serve --db ./project-im.db --project-id <project> --agent-id <agent> --workspace <absolute-path> --port <local-penguin-port>
```

用 `world binding ls --status` 读取当前版本的 `activity.counts`、`last` 和 `at`。不与 `--messages`、`--current` 混用。无活动时只有空计数。切换、重绑和重启会重置统计。计数是操作结果，同一事件可产生多种状态，不能相加当作消息数。无法定位唯一连接的控制拒绝只出现在原始执行器日志。权限不足、消息从未送达和收件端中断不能单靠零次统计判断。

| 状态 | 检查项 |
| --- | --- |
| task_attempted、task_completed | 已尝试执行、模型任务已完成，不能据此认定用户收到消息 |
| replied、agent_replied、sent | 原处自动回复、受限工具明确回复、独立目标发送已得到运行时确认 |
| rotated、agent_rotated | 直接指令或受限工具切换成功，记录在新版本上 |
| output_unavailable、output_refused_or_unconfirmed | 核对监听状态、目标权限和平台结果，不要直接重发 |
| scope_unavailable | 检查 World 端点、版本、来源和过滤能力。连接恢复后执行器会重建订阅 |
| control_refused | 核对真实点名、原始输入、控制人和候选绑定数 |
| observed | 仅进入旁听缓存，可按 Session 查询 |
| session_busy、task_timeout | 已有任务占用，或等待超过 45 秒。后台任务可能仍在运行，不会自动补发迟到答案 |
| stale_hook、reply_not_available、input_expired | 检查绑定版本、是否已显式答复及当前回调有效期 |
| reply_unconfirmed | 发送结果不明，先核对原群，不自动重试或转用其他会话 |

**回退前先处理数据库。** 首次启用扩展输出或账号规则前停掉 Worker，备份数据库和相关文件。扩展策略从 v1 升到 v2，保存账号规则会将 `PRAGMA user_version` 升到 3，旧版拒绝打开。退回旧版本时恢复相应备份，不要手改版本号。备份之后的去重记录不会自动恢复，不要重放旧投递。

先停止 im serve，再按 Receiver 指南恢复原接收方式。保留数据库和会话。早期 trigger 数据库与此处的 Hook 数据库相互独立，不自动转换，不能共用文件或同时消费同一队列。进程退出不会保留观察正文或网关积压消息。任务提交、切换和发送采用持久去重，无法确认的操作不会自动重试，这可能留下未回复的请求。

## 开发验证

```sh
pnpm --filter ./plugins/world-trigger typecheck
pnpm --filter ./plugins/world-trigger test
pnpm --filter ./packages/cli exec vitest run test/session-commands.test.ts test/im-session.test.ts test/im-agent.test.ts test/im-output.test.ts
pnpm exec tsx ../world-im/examples/hook-smoke.mjs . packages/cli/dist/penguin.js
```

最后一项为 6 个 Scope、12 条连接、两次切换的离线回归。另见[双 CLI 创建与换绑](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-receiver/plugins/world-receiver/test/session-hook-smoke.mjs)、[原始 QQ 事件与直接指令](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-receiver/plugins/world-receiver/HOOK-BENCH.md)、[自然语言对照](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-receiver/plugins/world-receiver/AGENT-BENCH.md)。
