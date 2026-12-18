# 两个 QQ 群、三条 Hook 和一次 /new

2026-12-17 在同一条 QQ 官方网关连接上完成。使用开发宿主、隔离的 Penguin 服务、同一 Agent 和新建 Session。没有改群权限或修改桌面应用。以下只记录测试代号和计数，不含群标识、用户标识、令牌和聊天原文。

| 参与部分 | 实测版本 |
| --- | --- |
| World，接收范围、订阅与原事件资格 | W28 · `701c04d3` |
| [Penguin Hook](https://github.com/SXP-Simon/penguin-harness/pull/2)，多对多挂载、Session 和 Task | T27 · `5d1c5668` |
| [Penguin Receiver](https://github.com/SXP-Simon/penguin-harness/pull/3)，QQ 网关、点名和回发 | R22 · `c3de4439` |

## 配置与隔离

先用两条点名 A41、A52 确认两个独立来源。只在隔离试验中把 5 人群这位测试发言者按该群的指纹加入 controllers。生产环境应从可信管理配置指定控制人，不能让任意首位发言人获得控制权。原始网关只按本轮标记做计数，进入 Hook 前核对群、作者、文字、是否点名。发送前再匹配原群、原消息和允许的回执，每个回执最多发一次。两条确认消息不进模型。

| 名称 | 范围 | 过滤 | 初始 | /new 后 | 回发 |
| --- | --- | --- | --- | --- | --- |
| chat | qq1/group5 | mention | s1 v1 | s3 v2 | 仅原事件 |
| study | qq1/group5 | message | s2 v1 | s2 v1 | 只观察 |
| reference | qq1/group4 | mention | s2 v1 | s2 v1 | 只观察 |

## 实际观察

| 输入 | 网关与处理结果 |
| --- | --- |
| 5 人群普通 B52 | GROUP_MESSAGE_CREATE，未点名，仅进入 study |
| 4 人群普通 C41 | 两次点名之间没见该标记的网关帧。只说明本轮窗口内没收到 |
| 4 人群点名 B41 | GROUP_AT_MESSAGE_CREATE，仅进入 reference |
| 5 人群点名 D52 | GROUP_MESSAGE_CREATE，自身点名，study 可见。s1 执行一次，约 30 秒后 QQ 接受回执 |
| 5 人群点名 /new | 原始正文、无引用、发言者匹配。约 2 秒后 chat 已到 v2。无模型任务，无自动回发 |
| 5 人群点名 E52 | 同一群同一人，study 可见。s3 执行一次，约 7 秒后 QQ 接受回执 |

两条回执均在 QQ 客户端原群可见。Session 历史接口中 s1、s2、s3 的 task_begin 数依次为 1、0、1，用户输入分别只有 D52、空、E52。s2 的观察记录按挂载分别为 B52/D52/E52 和 B41。重启 **im serve 进程** 后，三条挂载逐项一致。观察正文只在内存保存，未测试断电重放。测试完成后关闭了网关，销毁本轮临时挂载库。

本轮已等到前一条回执才切换，迟到任务抑制由 Hook 的并发测试验证。QQ 真实网关不会用于常规回归。上述时间来自单次运行，不能当作延迟承诺。

## 不发送 QQ 消息的复现

从 Receiver 仓库根目录运行。先构建本分支的 messaging、world-receiver 和 Trigger 分支的 CLI。使用隔离的本地 Penguin 服务，配置单独的 PENGUIN_HOME 和 PENGUIN_API_TOKEN。下例中的两个 Session 必须是同项目、同 Agent、同工作区、deny-all 的空会话，替换尖括号。会消耗两次模型任务并创建第三个 Session，模型返回偏离预期时测试会失败。

```powershell
$env:IM_SMOKE = @{
  port = 17753
  projectId = '<project>'
  agentId = '<agent>'
  workspace = '<absolute workspace>'
  chat = '<empty session 1>'
  study = '<empty session 2>'
} | ConvertTo-Json -Compress
node plugins/world-receiver/test/im-hooks-smoke.mjs ../world-im ../penguin-world-trigger
```

[回归入口](test/im-hooks-smoke.mjs) 模拟 QQ 入站帧和出站回执，用真实插件、控制端、命令行、Session 和模型。额外验证未授权、引用和重复 /new。该脚本不读取 QQ 密钥，也不访问真实群。

### 挂载前的旧指令重投

用 [World W39](https://github.com/SXP-Simon/world-im/commit/50b1ec6603a813d4ca5b82c245fe621a4e589179) 和 [Penguin T39](https://github.com/SXP-Simon/penguin-harness/commit/a35eaf016578c57217dcce515f8e2ce58eed0407) 重跑。在创建挂载前让模拟网关投递一条已授权的点名 /new，创建完成后用同一消息标识再次投递。两路订阅均未接受这次切换，chat 仍是 v1，回执为零。随后发送新的合法指令，整个流程只切换一次。两个真实模型任务分别在旧、新 Session 完成，观察记录为四条，重启 Hook 后三条挂载一致。不会向 QQ 发送消息。

这项检查依赖同一接收进程的去重窗口。曾被 Hook 拒绝的命令另由 SQLite 持久化拒绝结果。清除歧义或补授权后，必须发送新指令才会生效。

## 重启两种进程

本地 Penguin 每次重新启动都会更新数据目录中的 api-token。im serve 使用相同的独立 PENGUIN_HOME，交给 ServerClient 读取文件。避免在常驻进程中固定旧的 PENGUIN_API_TOKEN。重启后的客户端需要重新加载新的文件，不能因一次鉴权失败改用其他项目或其他账号。

复用以上 IM_SMOKE 的两个测试 Session，可以已有测试历史。单独启动下面的[重启验证](test/im-restart-smoke.mjs)。它创建三个新 Session，既不调用模型也不发 QQ 消息。出现重启提示后，在五分钟内按原方式重启专用 Penguin Server，端口和数据目录不变。脚本不会代为停止任何用户服务。

```powershell
node plugins/world-receiver/test/im-restart-smoke.mjs ../world-im ../penguin-world-trigger
```

重启 Penguin 前先切到 v2。令牌轮换后，原来的 im serve 进程仍要能切到 v3。接着重启 im serve，确认三条挂载完全恢复并切到 v4，所有旧历史保持一致，最后再通过一次旁听。模拟 Receiver 在整个检查中保持运行，因此没有检验网关离线补投。

## 延迟与失败

另一次模型回归的第二条请求花了 66.6 秒，超过 CLI 等待的 45 秒，以及本实现为 QQ 回调保留的 60 秒。服务端任务后来正常完成。Worker 现在区分 task_timeout、session_busy、reply_unconfirmed 等状态，不会在原回调失效后转主动发送。用新版重跑的同组请求耗时分别约 5.3 秒与 5.2 秒。这些数字只是单次样本。
