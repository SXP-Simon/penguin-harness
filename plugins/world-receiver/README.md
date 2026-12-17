# World Receiver · Penguin Server 开发插件

先看[双群挂载实测与复现](HOOK-BENCH.md)。同一群可以分别挂到对话与旁听 Session，跨群观察时分开查询。

当接收端需要比命令进程活得久时，由 Penguin Server 加载此组件。客户端可以是脚本、其他 Agent 或 Penguin。插件默认关闭、未预装、未发布。支持本机演练和 [QQ 限定范围收件](QQ.md) 两种互斥模式。

```text
短命令 World CLI  ── ls / watch / call ──┐
                                        │  127.0.0.1
Penguin Server                          │
  WorldReceiver ── 启停与端口 ── World 运行时 ── QQ 网关或模拟输入
                                        │
                            独立订阅 → 投递 → Trigger
                                             预演或运行 Task → 原消息回复
```

| 责任 | 实现 |
| --- | --- |
| 谁启动、谁关闭 | 本组件通过内核的资源表协调，同一资源表内的重叠启动复用一个监听，最后一次释放时关闭连接 |
| 地址、消息来源、去重和动作限制 | World 运行时。交互式 watch 只看在线事件，需要确认进度时另建订阅 |
| 是否唤醒、交给谁、要不要回 | [Trigger #2](https://github.com/SXP-Simon/penguin-harness/pull/2) 等消费者负责会话和任务。QQ 默认只读，[开启独占回复](QQ.md)后由原网关执行一次受限回执 |

## 复跑

在仓库根目录使用 Node 24+ 和仓库指定的 pnpm。前六行只需要本仓库。最后两行分别增加一个已经检出的可信 World 目录和一个已经构建的 Trigger CLI。示例按相邻目录排列，运行前请核对路径。测试脚本会加载所提供的本地代码。

```powershell
pnpm install --frozen-lockfile
pnpm --filter '@penguinharness/world-receiver^...' run build
pnpm --filter @penguinharness/world-receiver build
pnpm --filter @penguinharness/world-receiver typecheck
pnpm --filter @penguinharness/world-receiver test
node plugins/world-receiver/test/host-smoke.mjs

node plugins/world-receiver/test/host-smoke.mjs ../world-im
node plugins/world-receiver/test/host-smoke.mjs ../world-im ../penguin-world-trigger/packages/cli/dist/penguin.js
```

脚本在临时目录里用生成的接口表和真实内核启动组件，自动选择端口并清理临时状态。基础版本使用 HTTP 测试替身，验证重复加载、卸载拒绝连接和原端口重启。传入 World 后会让独立的 CLI 进程监听、回放和确认事件。传入 Trigger 后再检查重复计划和换绑失效。没有启动完整桌面或登录平台。

## 由开发服务器托管

仅在隔离的单操作员测试环境启用。Penguin 读取各项目的插件声明后在同一进程装配，不能把项目名当作此插件的隔离边界。

1. 构建后，将可信 World 检出的 `src` 内容放入插件目录的 `local-world/`。该目录已忽略，入口为 `local-world/server.mjs`，需导出 `server(token)` 并返回尚未监听的 Node HTTP Server。运行时与 Penguin 同进程执行。升级时替换整个运行时并重启。
2. 在专用测试项目的 `.project_config.toml` 的 `[plugins]` 表加入一项，键是本机打包入口的绝对路径。例如 `"C:/dev/penguin/plugins/world-receiver/dist/index.js" = "*"`。不要在已有表后再建同名表。
3. 启动开发服务器前仅为该进程设置 `PENGUIN_WORLD_DEMO=1`、随机 `WORLD_TOKEN` 和 `WORLD_PORT`。令牌为 32–128 个字母、数字、下划线或连字符。端口默认 17473。客户端只需同一令牌和端口。不要在命令参数、配置文件或聊天中传递令牌。此时无需另起 `world serve`。
4. 从 World 目录执行 `node src/cli.mjs ls --json`。如果模块缺失、令牌无效或端口冲突，服务端会输出不含敏感参数的警告。修正后重新加载。禁用时移除启用变量并重启专用服务器。

**边界**　测试令牌只能区分持有者，无法区分不同项目或不同 Agent。联测脚本只把投递传给 Trigger，刻意不传令牌。QQ 连接沿用原驱动的重连逻辑，没有持久游标或跨进程账号锁。完整卸载或重启会清空内存，热更新中先卸载再启动也可能丢失事件。仅在隔离环境测试，避免其他进程同时使用同一账号。
