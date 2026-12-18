# 用 Penguin Server 托管消息绑定

适用于单机、单操作员、隔离的开发项目。插件未预装，默认关闭。[复跑入口](VERIFICATION.md) 有不读取用户配置的完整实验。只想评审时先运行实验，不必修改日用配置。

## 启动关系

1. [Penguin Server 插件](src/index.ts) 随宿主加载，按设置装配模拟接收端，或者使用现有 QQ 和飞书连接。真实平台可以共存，模拟模式必须单独运行。
2. [平台运行时](src/platforms.ts) 只在本机监听，受信的 World CLI 通过它发现、监听和调用动作。账号登录和长连接仍归 Penguin 的平台提供方。没有授权的来源不自动获得接收资格。
3. 只有服务进程提供了 `PENGUIN_WORLD_HOOK` 时，[进程管理](src/hook-host.ts) 才启动 `penguin im serve` 子进程。后者只管理指定项目、Agent、工作区的绑定。`world binding` 是管理入口，`world hook` 和 `penguin im hook` 是兼容入口。
4. 相同配置的重叠加载共享一个实例，最后一个使用者释放时关闭。子进程必须在 20 秒内报告就绪，启动失败不会无限重试。曾就绪后异常退出，短时最多尝试重启 3 次，持续运行 60 秒清除连续失败计数。父进程断开也会触发退出。正常停止后若超过 3 秒仍未退出，宿主终止该子进程。
5. 同一数据库有独立的 `.worker` 文件锁。换端口不能重复启动同一份 Worker。此锁不阻止另一个数据库或外部进程同时使用同一平台账号。

## 选择安装方式

| 场景 | 入口与检查 |
| --- | --- |
| 验收两群、一条私聊、配对与受托操作 | 使用 [Connector 联合安装](https://github.com/Prism-Shadow/penguin-harness-im-connector/pull/1)。从同一目录加载 `receiver/dist/index.js`、`penguin/packages/cli/dist/penguin.js` 和 `receiver/runtime/node_modules/world/src/cli.mjs`。先执行随构建提供的验收步骤 |
| 单独开发接收端 | 下面的分支构建方式仍然适用。仅源码开发时使用 `local-world` |

[运行时加载器](src/runtime.ts)会识别已安装的包。联合安装缺文件时应重新构建，不能将旧源码复制进去补齐。包名变化不改变执行入口。专用项目下的服务器、绑定执行器和平台只能使用与本次安装匹配的配置。配对与角色管理参考 [QQ 操作指南](https://github.com/Prism-Shadow/penguin-harness-im-connector/blob/feat/qq-integration/docs/QQ.md)。

## 安装与环境

先按[联合构建](VERIFICATION.md)准备本地来源。两个 Penguin 分支也可以分别构建，Server 从 Receiver 目录运行，CLI 指向 Trigger 的产物。Node 24 或更新版本。服务端加载的代码具有本机权限，只使用可信检出。

- 仅采用源码开发方式时，在开发插件目录放置 `dist`、`package.json` 和 `ifaces.json`。将配套 World 的整个 `src` 复制到同级 `local-world`，例如 `local-world/server.mjs`。此目录已忽略，更新时整套替换。勿在聊天中接受模块路径。
- 在独立项目的 `.project_config.toml` 的 `[plugins]` 表中加入 `"C:/dev/penguin/plugins/world-receiver/dist/index.js" = "*"`。沿用已有表，不要重复声明。插件由 Server 进程装配，项目名本身无法隔离共享进程里的不同用户。
- 只为开发服务进程配置下表的实际值。三个端口互不相同。令牌分别随机生成，使用 32 到 128 个字母、数字、下划线或连字符。例如 PowerShell 7 可用 `[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))`。不要把真实凭据提交到仓库或放入命令参数。

| 设置 | 示例或用途 |
| --- | --- |
| `PENGUIN_HOME`、`PORT` | 本机隔离数据根的绝对路径和 Penguin 服务端口。Worker 从该数据根读取当前本地 API 凭据 |
| `PENGUIN_WORLD_DEMO=1` | 仅演练。不配真实平台。不为测试输入授予实际操作资格 |
| `PENGUIN_WORLD_QQ`、`PENGUIN_WORLD_FEISHU` | 实接时至少选一种，分别使用 [QQ](QQ.md) 或 [飞书](FEISHU.md) 的 JSON 配置。不要填写应用密钥 |
| `WORLD_TOKEN`、`WORLD_PORT` | 平台运行时凭据与端口，默认 17473。受信任的 `world ls / watch / call` 操作者使用 |
| `PENGUIN_WORLD_CLI` | 绝对路径，例如 `C:/dev/penguin/packages/cli/dist/penguin.js`。缺省时使用 `PENGUIN_CLI_ENTRY`，指向含绑定命令的版本 |
| `PENGUIN_WORLD_HOOK` | 单个 JSON 对象，见下例。省略时不启动绑定执行器。文件路径和工作区必须为绝对路径 |
| `WORLD_HOOK_TOKEN`、`WORLD_HOOK_PORT` | 与运行时令牌独立。服务默认端口 17474，`world binding` 客户端显式设置这两项。宿主自动映射到子进程的 `PENGUIN_IM_TOKEN`、`PENGUIN_IM_PORT` |
| `PENGUIN_IM_COMMANDS` | 选配。例如 `{"/fresh":"hook.rotate.current"}`。只接受已实现的操作，不执行自定义脚本 |
| `PENGUIN_IM_GRANTS` | 选配。键为授权会话 ID，值为独立随机令牌。仅供受信进程按会话反查及处理本轮获准操作 |

```json
{
  "projectId": "default_project",
  "agentId": "ema",
  "workspace": "C:/dev/isolated-workspace",
  "db": "C:/dev/isolated-penguin/ema-bindings.db"
}
```

服务启动后，分别用 `world status --json`、`world ls`、`world binding ls --status` 核对平台和管理服务。安装插件、机器人在线、绑定服务就绪、原事件可以回复是四项独立检查。绑定配置无效时接收端可能仍然运行，接收端装配失败时原连接器可能继续处理消息。不要启动第二条网关来排障。

## 让账号自动分配不同会话

真实接收模式只在管理员批准的具体群或话题配置中增加 `"autoSession": true`。QQ 群还需 `"exclusive": true`，不要让旧桥同时作答。飞书话题要逐项明确。首次提及自动分配不包含普通群消息、附件、私聊或控制命令。账号的连接可以保持在线，是否按账号分配 Session 由管理员另外选择。

使用 `world binding ls --account fs1 --json` 核对范围，提交前确认 `selection` 对应的位置和 Agent。新增位置不会自动加入。配置、暂停、手动指定和恢复见 [Trigger 账号指南](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-trigger/plugins/world-trigger/IM-HOOK.md)。管理员配置不授予模型账号管理权。

## 选配受限 Agent

普通无工具 Agent 使用 `deny-all`。自然语言重开对话需要独立登记一个 World stdio 服务并使用 `always-ask`。配置示例见[临时项目构造](test/agent-lab.mjs)。宿主核对完全一致的配置，只读一个真实任务的工具审批，不能靠消息文本授予管理权限。

- 服务端设 `WORLD_AGENT_ENTRY` 为可信的 `src/agent.mjs` 绝对路径，`WORLD_AGENT_TOKEN` 为新的独立随机值。Agent 配置的 `tools.builtin` 为空，`tools.mcpServers` 仅有名为 `world` 的一项。其 `command` 必须与执行器的 `process.execPath` 一致，`args` 只有该入口绝对路径，`env` 只含 `WORLD_HOOK_PORT` 与 `WORLD_AGENT_TOKEN`。凭据不可复用其他服务令牌。
- 默认只登记 `rotate_current`。若确实需要让模型检查本轮能力和明确回复，在 Server 和该 MCP 配置的 `env` 同时设置 `WORLD_AGENT_PROFILE=conversation`。多一个配置、其他工具或不符的审批模式均拒绝。
- 任务的用户输入仍是不可信文本。宿主另验原始投递、唯一候选、控制人、版本与本轮工具审批。不能让模型自由执行 Shell、选择另一个群、列其他会话或任意更改绑定。详细条件见[绑定指南](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-trigger/plugins/world-trigger/IM-HOOK.md)。

## 停止与回退

停止独立测试服务并确认两个端口关闭。若只关闭绑定执行器，移除 `PENGUIN_WORLD_HOOK` 后重启，平台收件可能继续。完全卸载时移除插件声明和本次启用的模式，恢复原设置后检查旧桥。勿删除会话和历史。启用扩展输出或账号自动分配前先停写并备份数据库和相关文件。扩展输出从 v1 升为 v2，保存账号规则进入 v3，移除规则也不会降级。恢复旧程序要配合兼容的数据库备份，不要手调版本号或重新投递。重启不补发积压消息，不能据此推断每条消息都已收到。

[操作路径](https://github.com/SXP-Simon/world-im/blob/feat/cli-events/ARCHITECTURE.md) · [真实 QQ 记录](AGENT-BENCH.md) · [代码验证](VERIFICATION.md)
