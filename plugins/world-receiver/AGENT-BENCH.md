# 同一句“我们重新开个对话吧”，在哪个群会执行

2026-12-17 19:22–19:26（中国标准时间），开发分支现场验证。Windows QQ 一个已登录测试号、两个指定测试群、一条实际 QQ 官方网关、隔离的 Penguin Server 与临时项目。测试宿主加载真实的 Receiver 插件，由插件启动 Hook Worker。本次没有在已安装的桌面应用上发布或启用新版本。

| 组件 | 实测提交 | 负责的步骤 |
| --- | --- | --- |
| [World](https://github.com/SXP-Simon/world-im/commit/eb1348f0eaa79d20cd6d857cfdcb7f02db9cf79a) | W45 · eb1348f0 | QQ Scope、原始事件资格、工具子进程与 CLI |
| [Penguin Hook](https://github.com/SXP-Simon/penguin-harness/commit/c96767c42594e82df227c19650dd4d0eeaae8057) | T50 · c96767c4 | Task、原生审批、轮换与原位回复 |
| [Receiver](https://github.com/SXP-Simon/penguin-harness/commit/4b43f0fb33c241798ed6581f892cdcfb4c579b8d) | R34 · 4b43f0fb | 连接、托管进程、隔离模型环境 |

## 测试结果

| 顺序 | QQ 客户端实际操作 | 服务端核验与结果 |
| --- | --- | --- |
| 1 | 4 人群点名 H41 | 点名事件，识别来源，未交给模型 |
| 2 | 5 人群点名 H52 | 全量事件含本机器人点名，识别来源后建三条挂载 |
| 3 | 4 人群点名“我们重新开个对话吧” | reference 可读一条，chat 仍为 v1。零模型任务、零外发 |
| 4 | 5 人群点名请求 J52 | s1 的第一个任务，平台接受“切换前 J52”，客户端可见 |
| 5 | 5 人群点名“我们重新开个对话吧” | s1 的第二个任务。一次原生工具调用、一次审批，收到 CLI 成功结果。chat 升至 v2，新会话 s3 此时为零任务。没有代发切换确认 |
| 6 | 5 人群点名请求 K52 | s3 第一个任务，平台接受“切换后 K52”，客户端可见 |

本次没有发送 `/new`。共 6 条输入、2 条机器人回执，无重试。控制消息也由模型读到，因此 s1 有两个任务。直接命令是另一条路径，参见[上一轮 /new 实验](./HOOK-BENCH.md)。

| 挂载 | 前后变化 | 记录 |
| --- | --- | --- |
| chat | 5 人群 s1 v1 → s3 v2 | Task 分别为 2、1，J52 与 K52 各发一次 |
| notes | 5 人群 s2 v1 不变 | 可读 3 条，未提交模型 |
| reference | 4 人群 s2 v1 不变 | 可读 1 条，未提交模型 |

## 如何判断切换发生了

依次核对 Session 历史的 `tool_call`、`approval_decision`、`tool_call_output` 成功回执，Hook 的版本与新 Session ID，新 Session 接收下一条前后的任务数，最后核对 QQ 两条回执。在测试进程退出前，断言输出如下。未保留原始帧、账号、群号、消息 ID、聊天截图或令牌。

```text
identified 4 full false
identified 5 full true
hooks-ready
accepted rotate4
4-observed 1
accepted J52
platform-accepted J52
accepted rotate5
verified-switch 2
accepted K52
platform-accepted K52
PASS tasks=[2,0,1] views=[3,1] approvals=1 oldVersion=1 newVersion=2 acknowledged=2
closed
```

## 复现和限制

- 真机试验只允许这两组标记、同一测试账号及完全一致的输入。H41/H52 只用于本轮定位，5 人群该测试者的群内指纹被显式设为控制人。真实使用应由管理配置授权，不能自动授予第一位发言者权限。出站另有测试拦截，只允许 J52、K52 的原始消息各回复一次。结束后关闭临时服务与网关，未改群权限。
- 两个群的挂载模式、控制人配置同时不同。这个对照验证了组合行为，不能单独归因于 QQ 的全量开关。未测试群主动发言，不能由此推断授权用户的所有自然语言意图都能判断正确。
- 模型抉择与权限校验分别测试。合成事件的真实模型实验共 7 个任务。解释、转述与换话题未触发工具。对未授权成员和缺少原始资格的引用，模型各尝试一次，宿主都拒绝，版本不变。这是一次观察，模型结果可能波动。
- 不发 QQ 的重跑方式为构建 #2 CLI、#3 Server、Messaging 和 Receiver 后，在本分支根目录给 `WORLD_TEST_PROJECT` 指定可信的测试项目 TOML 路径，运行 `node --import tsx plugins/world-receiver/test/agent-smoke.mjs ../world-im ../penguin-world-trigger`。需要模型额度。只使用默认模型及其提供方，临时配置随测试清理。[实验代码](./test/agent-smoke.mjs)和[临时环境](./test/agent-lab.mjs)可直接审查。不要将含凭据的项目配置提交到仓库。
- 宿主自动启动另用完整 Server 进程单独验证。命令为 `node plugins/world-receiver/test/managed-smoke.mjs ../world-im ../penguin-world-trigger`，无需账号，验证两轮启停、服务可达、同库拒绝二次启动及退出释放端口。
