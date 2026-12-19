# World Receiver · Penguin Server 消息接收与绑定

[托管与回退](HOST.md) · [联合构建与验证](VERIFICATION.md) · [QQ 配置](QQ.md) · [飞书配置](FEISHU.md) · [架构与命令](https://github.com/SXP-Simon/world-im/blob/feat/cli-events/ARCHITECTURE.md)

从两个实际问题开始评审。看[同一句话在两个 QQ 群的结果](AGENT-BENCH.md)，再看[不调用模型的直接指令](HOOK-BENCH.md)。前者由模型申请受限操作，后者由宿主直接识别。两条路径都只修改当前有权操作的绑定，旧会话保留。

插件默认关闭、未预装。启用后由 Penguin Server 托管长连接与本地运行时，可同时接入 QQ 和飞书，或者独立使用模拟接收端。飞书目前完成 SDK 模拟网络验证，未在真实租户验收。

| 用户操作 | 负责组件 |
| --- | --- |
| 浏览消息位置、订阅、按原事件操作 | [World CLI 与适配器](https://github.com/SXP-Simon/world-im/blob/feat/cli-events/SCOPES.md) |
| 保持连接、退出和重启 | [Receiver](src/index.ts)、[Worker 生命周期](src/hook-host.ts)与 Penguin 平台提供方 |
| 创建用户会话、选择会话、设置收发方向 | [Penguin #2 消息绑定](https://github.com/SXP-Simon/penguin-harness/blob/feat/world-trigger/plugins/world-trigger/IM-HOOK.md) |
| 查看运行状态 | `world status --json` 查平台，`world binding ls --status` 查绑定，两者独立鉴权 |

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

以上脚本用于组件级检查。完整 Server、两套 CLI 和隔离模型的验收见[验证指南](VERIFICATION.md)。
