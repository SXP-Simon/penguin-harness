# Penguin × World 架构设计与场景建模（v2）

> **设计目标**：World 将 QQ、微信、Telegram、Discord、飞书、GitHub 等异构外部平台统一抽象为 **可寻址的 `Scope` 树 + 原子动作 `Action` + 双向可编程 Hook**。
>
> **核心原则**：
> 1. **World 独立于 Harness**：可脱离 Penguin 作为独立 CLI/Runtime 运行，也可挂载为 Penguin 的实时控制面；
> 2. **底层零业务硬编码**：内核只提供消息缓冲、路由、过滤钩子与安全校验原语，不硬编码客服、工单、日报、概率抽样等具体业务逻辑；
> 3. **CLI 优先，三端能力对齐**：桌面 WebUI 是渐进增强壳，所有核心操作在纯 IM 对话和纯终端 CLI 下同样可完整闭环。

---

## 一、核心抽象与四象限通信模型

### 1. 两侧基础实体

- **Harness 侧（`Agent -> Session`）**：`Agent` 定义工具集与行为约束，`Session` 持有对话上下文、执行任务并支持单轮中断（`abortTask`）与工作目录隔离（如 Git Worktree）。
- **World 侧（`Account -> Channel [-> Thread / Topic / Issue / PR / Discussion]`）**：不同平台的层级深度不同（微信 1 层、QQ 2 层、飞书/Telegram/Discord/GitHub 3 层），统一用规范路径 `scopeKey` 寻址，例如：
  - `qq/<botId>/group/<groupId>`
  - `telegram/<botId>/group/<chatId>/topic/<threadId>`
  - `github/<botId>/repo/<owner>/<repo>/pr/<number>`

### 2. 四类通信能力：主动 / 被动 × 接收 / 发送

World 的全部消息流转收敛为四个边界清晰的象限——先区分 **「主动（无绑定、显式调用）」** 与 **「被动（依赖 Binding 挂载在 Session 输入/输出两端）」**，再区分接收与发送：

| 象限 | 是否依赖 Binding | 职责与接口 | 权限归属 |
|---|---|---|---|
| **① 主动接收（Active Pull）** | **否** | Agent 或用户随时按需读取指定 `scopeKey` 的消息与附件（`world ls` / `history` / `cursor`）。优先读平台远端历史（Discord / 飞书 / GitHub），无云端接口的平台（QQ / TG / 微信）仅读已授权本机局部缓冲，绝不编造。 | 账号在线 + 读权限 / 本机留存开关 |
| **② 主动发送与动作（Active Push / Action）** | **否** | Agent 或用户随时显式发消息、发文件或执行平台动作（`world call send`、`reaction.add`、撤回、建话题、PR Review、Merge 等），不要求目标 `scopeKey` 先建 Session 绑定。 | 账号信任层级 + `sendChecked` 防漂移复核 |
| **③ 被动接收（Inbound Hook：`World -> Session`）** | **是** | 将外部 `scopeKey`（或整号 `account`）的入站事件自动接入目标 Session 输入端；支持快捷预设（`off` / `mention` / `all`）与 **自定义接收过滤脚本**（如 30% 概率触发、连发合批、VIP 放行）。 | Binding 规则 + 发送者信任分层 |
| **④ 被动发送（Outbound Hook：`Session -> World`）** | **是** | 将 Session 的公开助手回复自动投递回平台（含对入站消息的自动回传，及显式开启的桌面对话同步）；支持 `NO_REPLY` 沉默出口与 **自定义发送过滤脚本**（如拦截草稿、脱敏改写、条件静默）。 | Binding 规则 + `sendChecked` + 过滤脚本 |

#### 为什么「被动接收」与「被动发送」成对归属 Binding，而「主动收发」完全解耦？
- 在 `per_account`（整号共享单会话）或跨群共享会话模式下，被动发回必须知道“这条回复要回到哪一个最小粒度的群/话题/PR 代码行”。因此 **被动接收** 必须在入站时为每条消息绑定最小粒度 **`origin`**（`scopeKey`、`chatId`、`threadId`、`replyToMessageId` / 行评 ID），**被动发送** 才能严格沿 `origin` 原路回传，杜绝跨群串回复。
- 而 **主动接收** 与 **主动发送** 的目标 `scopeKey` 均由调用方显式指定，不依赖入站上下文，因此天然独立于 Binding。

#### 路由粒度与精确覆盖（Pass-Through）
- `per_channel`（默认）：每个群 / 话题 / Issue / PR 独立绑定一个 Session，上下文严格隔离；
- `per_account`：同一机器人账号下所有未单独绑定的空间汇聚到一个默认 Session（Router），依靠每条消息的 `origin` 原路回复；
- **精确优先原则**：当某个具体子空间（如 `repo/.../pr/4`）存在启用的精确 Binding 时，路由严格优先命中该精确 Session，不再进入账号默认 Session；解除精确 Binding 后自动回落。这套机制无需新增任何通道概念，即可原生支持 Router → Worker 移交与直通。

---

## 二、完整端到端消息链路

### 1. 一条消息的 8 步标准流转

```mermaid
flowchart TD
    S1["1. 平台入站事件\nTransport 接收原始帧并标准化\n（文字 / 图片 / 文件 / 引用 / 按钮回调）"] --> S2["2. 身份识别与 Origin 归属\n绑定最小粒度 origin\n标注 senderTrustTier（本机 / 授权主人 / 普通成员）"]
    S2 --> S3{"3. 控制指令与交互回调分流\n（绕过排队，即时响应）"}
    S3 -->|"/stop /status /sessions /relay\n或 审批/提问卡按钮回调"| CTRL["直接进入控制面状态机\n（校验权限、幂等去重、即时回执）"]
    S3 -->|"普通消息"| S4{"4. 被动接收过滤（Inbound Hook）\n基础模式（off/mention/all）\n+ 串联自定义接收脚本"}
    S4 -->|"drop"| D1["丢弃：不唤醒 Session（0 Token）\n仅按策略写入本机缓冲供 ① 主动读取"]
    S4 -->|"defer(delayMs)"| BUF["进入延迟合批缓冲\n窗口到期合并增量后重新评估"]
    BUF --> S4
    S4 -->|"dispatch"| S5["5. Per-Session FIFO 串行调度\n同 sessionId 严格单活队列\n跨 sessionId 保持完全并发"]
    S5 --> S6["6. Session 执行与过程反馈\n• Core HostToolGuard 按信任层级约束工具\n• 按 turnProgressMode 反馈 👀->✅ 或 live_edit+停止按钮"]
    S6 --> S7{"7. 被动发送过滤（Outbound Hook）\n过滤内部 thinking/工具日志与 NO_REPLY\n+ 串联自定义发送脚本"}
    S7 -->|"drop"| D2["拦截不发：记录脱敏审计日志"]
    S7 -->|"send / textOverride"| S8["8. sendChecked 复核并沿 origin 投递\n核对账号指纹、目标路径与回复窗口 TTL\n分片发送并更新过程反馈状态"]
```

### 2. 双端对称自定义脚本过滤协议（Inbound & Outbound Hook）

内核不预设业务过滤条件，而是通过统一的外部脚本协议（stdin 输入 JSON → stdout 输出 JSON）同时开放 **被动接收** 与 **被动发送** 两个切点。

#### 挂载与执行规则
- **挂载位置**：支持直接挂在单条 Binding 上（`inboundFilter` / `outboundFilter`），也支持按 `scopeKey` 或通配符（`*`、`qq/1906706705/*`）全局复用；执行时先跑通配规则再跑 Binding 专属规则（按顺序串联，任一节点返回 `drop` 立即短路）。
- **隔离与安全**：脚本在独立子进程执行，强制超时（默认 `5000ms`），**严禁向子进程环境变量或 stdin 注入任何平台 Token / Secret / PEM 私钥**。
- **失败兜底策略（`onError`）**：
  - `outbound` 过滤脚本报错或超时：**默认拦截不发（fail-closed）**，避免脱敏或合规脚本失效时将未处理原文误发至外部群；
  - `inbound` 过滤脚本报错或超时：**默认丢弃（`drop`）**并记录错误活动（可显式配置为 `onError: "dispatch"`），防止脚本异常引发主 Session 消息风暴。

#### 被动接收脚本契约（`direction: "inbound"`）
- **输入（stdin JSON）**：`direction`, `bindingName`, `scopeKey`, `platform`, `chatKind`, `eventId`, `senderId`, `senderLabel`, `senderTrustTier`, `mentioned`, `text`, `attachments`, `quotedMessage`, `bufferedCount`, `timestamp`。
- **输出（stdout JSON）**：
  - `{"action": "drop", "reason": "..."}` — 丢弃，不消耗模型 Token；
  - `{"action": "defer", "delayMs": 3000, "reason": "..."}` — 暂缓合批；
  - `{"action": "dispatch", "textOverride": "..."}` — 放行进入调度队列（可选改写输入文本）。

#### 被动发送脚本契约（`direction: "outbound"`）
- **输入（stdin JSON）**：`direction`, `source`（`"inbound_reply" | "desktop_sync"`）, `bindingName`, `scopeKey`, `platform`, `sessionId`, `origin`, `text`, `markdown`, `attachments`。
- **输出（stdout JSON）**：
  - `{"action": "drop", "reason": "..."}` — 拦下不外发；
  - `{"action": "send", "textOverride": "...", "markdown": true}` — 放行外发（可选改写/脱敏正文或覆盖格式开关）。

#### 5 个典型定制需求如何零改内核实现
1. **群闲聊按 30% 概率触发，被 @ 时必回**：Binding 挂 `inbound` 脚本——`ctx.mentioned || Math.random() < 0.3 ? dispatch : drop`（5 行代码）。
2. **群友连发 4–5 条半句话合批再看**：`inbound` 挂内置薄 `debounce` 过滤器（`windowMs: 3000`），返回 `defer(3000)` 静默合批后单次 `dispatch`。
3. **仅特定成员发图才回复**：`inbound` 脚本检查 `ctx.senderId` 与 `ctx.attachments.some(a => a.kind === "image")`。
4. **外发前自动脱敏或抑制内部草稿**：Binding 挂 `outbound` 脚本，检测含内部标记直接返回 `drop`，或正则替换内网 IP / 内部代号后通过 `textOverride` 放行。
5. **提问 3 分钟无人回答再主动介入**：该群设 `inbound: off` + 开启本机缓冲，外部轻量定时巡检脚本按 ① 主动接收 `world ls --since-seq <cursor>` 读取增量，满足 3 分钟无人应答条件时通过 ② 主动发送 `world call reply --to <eventId>` 精准回复并推进游标。

---

## 三、并发调度、权限边界与运行控制链路

### 1. 多人并发安全（Per-Session 串行 + 跨 Session 并行）
- **问题根源**：多人同秒在同群、同 PR 或 `per_account` 共享会话中发言时，若多个 Watcher 并行监听同一 Session，会导致同条回复被重复外发 N 次、A 群回复泄漏至 B 群、以及普通成员与主人并发覆盖运行态触发身份。
- **调度设计**：控制器为每个 `sessionId` 维护严格 FIFO 串行链——同一时刻仅允许 1 个活跃 Watcher、1 个 `activeTriggerBySession` 与 1 组 `origin` 回发目标；前一条完成送达并卸载 Watcher 后才释放给下一条；不同 `sessionId` 依然完全并发。同时对首次建会话（`autoSession`）加按 `scopeKey` 归并锁，避免首消息并发创建双份绑定。

### 2. 三档信任身份与全链路工具守卫
- **身份分层**：`local_desktop`（电脑桌面主人）> `trusted_controller`（经认主/授权的操作人，重启持久化）> `untrusted_member`（默认所有未授权群友与外部 GitHub 贡献者）。
- **Core 级工具沙箱**：通过 `packages/core` 注册宿主工具守卫（保持 `core` 对 `messaging` 零依赖），所有内置工具（`bash`、文件读写、搜索、进程）、MCP 与 World 写工具执行前统一核验当前轮的 `triggerOrigin`：
  - `untrusted_member` 默认落入 `chat_only`：硬拦截全部本机命令、文件读写与规则修改，仅放行安全聊天与只读 World 查询；
  - 高危审批（跨群共享、单群重开、外发文件、合并 GitHub PR）仅接受 **桌面审批弹窗** 或 **授权操作人在私聊中的按钮/指令确认**，群内任何 `/confirm` 一律拒绝。

### 3. 任务过程反馈、打断与交互控制
- **过程反馈（`turnProgressMode`）**：账号级三档——`reaction`（默认：接单 `👀`、完成 `✅`，含 GitHub 评论 `eyes`/`+1`）、`live_edit`（Telegram/Discord 原地刷新进度占位消息并附 `⏹ 停止` 按钮）、`off`。
- **中途打断（`/stop`）**：IM 发 `/stop`、点进度卡 `⏹ 停止` 按钮、或 CLI/桌面触发 `abortScopeTurn`，立即调用 `SessionManager.abortTask` 中止当前轮并释放 FIFO 串行锁，**保留完整 Session 上下文**，后续消息直接纠偏续聊。
- **会话接力（`/relay`）**：原子完成「源 `scopeKey` 摘绑 → 目标 `scopeKey` 挂载同一 `sessionId` → 双侧透明告知」，实现私聊调通后无缝迁入团队群（原聊天历史留在源处不泄露，AI 记忆连续）。
- **通用交互提问卡（`world_ask_user`）**：Agent 需人工决策时发起 2–4 选项确认卡（Telegram/Discord 原生按钮，QQ/GitHub 自动降级编号文本；校验作答人、幂等防重、超时自动置 `expired`），作答后冻结卡片并将结果回流原 Session 续跑。
- **真实遥测原则**：`/status` 与 `/sessions` 只展示 Penguin 原生真实状态（会话绑定、排队数、活跃 Worker `X/Y`、实测耗时），严禁估算 Token 或上下文占比。

---

## 四、全生命周期场景建模与三端能力对齐

### 1. 三端交互降级矩阵

| 环节 | Penguin 桌面端（增强体验） | 纯 IM 对话（无私有 UI） | 纯终端 CLI（原子兜底） |
|---|---|---|---|
| **扫码接入**（微信 / QQ） | 聊天流内展示二维码卡 | 二维码图片发私聊或一次性本机链接 | `penguin world auth login <p> --qr` |
| **密钥接入**（TG / DC / 飞书 / GitHub） | 聊天流内 `WorldOnboardCard`（5 分钟本机录入表 + 复制命令） | 禁发第三方明文；提供 5 分钟一次性本机提交链接或 CLI 命令 | `penguin world auth set <p> --prompt` |
| **高危审批 & 提问卡** | 桌面「本机审批」弹窗 & 「待确认提问」一键点选 | TG / Discord 原生按钮；QQ / 微信 / GitHub 降级为编号文本或私聊 `/confirm` | `penguin world approvals` / `ask` |
| **过程控制 & 会话编排** | 轻量「远程控制」面板（进度模式 / 停止 / 接力 / 过滤脚本 / Worker） | 自然语言驱动 Agent 工具 + 跨平台 `/stop` `/status` `/sessions` `/relay` | `penguin world status / binding / filter / stop / relay / handover / workers` |

### 2. 阶段 0 → 阶段 4 典型行为链路

- **阶段 0–1（接入与安全默认）**：桌面聊天一句「我想接一个 Telegram 机器人」触发 `world_onboard` 渲染内嵌接入卡 → 凭据直写本机隔离保险库（零进 Prompt）→ 上线后发首条私聊消息自动捕获并一键认主（1E）→ 首次被拉入工作群默认 `discover_only` 静默发现不乱发言（1F）。
- **阶段 2（单人 & 可脚本化单群）**：私聊作为全多模态随身助手（看图/读文档/语音/引用/`/stop` 打断）；群聊默认 `per_channel` + `mention` + 群友只读沙箱，进阶需求全部通过双端过滤脚本组合实现。
- **阶段 3（四类多群协同）**：
  1. 平行隔离多群（多条独立 `per_channel` 绑定）；
  2. 采集缓冲 → 汇总播报（源群只留存 + ① 主动 `ls --since-seq` + ② 主动 `call send`）；
  3. 审批式跨群共享（审批通过后多群绑定同一 Session，沿各自 `origin` 原路回复，随时拆回独立）；
  4. 私聊指挥台遥控多群（授权私聊执行跨群查历史、`/sessions`、`/relay` 会话迁移、审批与提问卡决策）。
- **阶段 4（IM × GitHub 的 Router-Worker 研发闭环）**：
  ```mermaid
  flowchart LR
      IM["主人 IM（Telegram / Discord）\n或 GitHub 新 Issue"] --> R["常驻 Router Session\n分诊 / 静默 NO_REPLY / 派发任务"]
      R -->|"handover（同 Scope 防重 · 并发上限 3）\n派生独立 Session + 隔离 Git Worktree"| W["独立 Worker Session\n改代码 -> 跑单测 -> 推分支 -> 开 PR"]
      W -->|"自动 binding set（精确 PR Scope 优先）"| PR["GitHub PR #N\n人类在代码行下提交 Inline Review"]
      PR -->|"Pass-Through 直通原 Worker，零打扰 Router"| W
      W -->|"推送修复 commit + 行内回复 + github.pr.checks"| APR["主人 IM 收到原生按钮审批卡\ngithub_pr_merge"]
      APR -->|"点击批准"| DONE["GitHub API 真实 Merge 进 main\nhandover --release --cleanup-worktree 摘绑并清理 Worktree"]
  ```

---

## 五、当前实现现状（Round 18）与下轮收口项对照

| 架构模块 | 当前状态（Round 18 实测） | 剩余缺口与 Round 19 收口方向 |
|---|---|---|
| **① 主动接收 & ② 主动发送/动作** | ✅ 已完整落地并完成四平台 + GitHub PR 真实 Merge 验收 | 清理 Binding 界面中与「主动发送独立于绑定」易混淆的表述，明确权限归属账号与信任层。 |
| **③ 被动接收脚本（Inbound Hook）** | ⚠️ 已落地 `world_inbound_filters`（`debounce` + 外部 `command` 脚本），但独立于 Binding 配置外 | 升级为支持 **Binding 直挂 + 通配兜底**，统一超时与 `onError` 策略，补齐「30% 概率触发」等脚本回归测试与真机实测。 |
| **④ 被动发送脚本（Outbound Hook）** | ❌ **核心缺口**：出站侧目前仅有内置开关，无自定义发送过滤脚本 | **Round 19 重点**：实现与 Inbound 对称的 `OutboundFilter` 脚本引擎（接在 `inbound_reply` 与 `desktop_sync` 外发前、`sendChecked` 之前，默认 fail-closed），打通 CLI / Agent 工具 / WebUI 并真机验收。 |
| **并发安全 & 跨平台交互原语** | ✅ FIFO 串行、三档身份沙箱、`👀→✅`/`live_edit`、`/stop`、`/relay`、`/sessions`、`world_ask_user` 均已真机通过 | 保持零回归（`messaging 418` / `cli 22` / `web 20` 全绿）。 |
| **工程模块化治理** | ⚠️ [world-live-controller.ts](file:///c:/Millennium/penguin-world-integrated/library/messaging/src/world-live-controller.ts) 经 18 轮迭代已超 14,000 行 | **Round 19 同步推进**：将双端 Hook 过滤引擎直接拆分为独立模块（如 `world-hook-filters.ts`），并开启控制器按职责拆解，为 PR #5 正式 Review 合入 `main` 铺路。 |
| **其余平台真机覆盖** | QQ / Discord / Telegram / GitHub 四平台已同服实网闭环 | 飞书 / 微信待具备测试账号后补齐实网验收；GitHub Discussions 权限已就绪，开启测试仓 Discussions 即可实测。 |

---

## 六、四象限精确执行细则与收益验收契约（大重构零退化基线）

本节界定四象限在运行时的精确边界，以及历史上已验证的核心 IM / GitHub 收益场景；任何模块化重构都必须满足以下可量化、可实网核验的验收条件。

### 1. 四象限运行细则（禁止边界混淆）

| 象限 | 精确触发与执行顺序 | 严禁越界的边界约束 |
|---|---|---|
| **① 主动接收（Active Pull）** | 调用 `world ls` / `world_read_history` / `GET /api/world/history` → 查账号在线态与权限 → 飞书/Discord/GitHub 优先拉远端历史（标注 `source: "remote"`）；QQ/TG/微信读受控本机局部历史（标注 `source: "local"`）→ 支持 `sinceSeq`/`beforeSeq` 与 `world cursor` 推进。 | **不依赖 Binding 存在**；未开启本机记录且无远端历史时必须返回 `retained: false`，严禁编造；不受被动 `inbound` 脚本影响。 |
| **② 主动发送与动作（Active Push / Action）** | 调用 `world call send` / `world_send_message` / `world_call_action` → 校验账号在线态、调用者信任层级（`untrusted_member` 禁跨群外发与写动作）与平台能力（如 QQ `allow_proactive_msg`）→ 过 `sendChecked`（核对账号指纹与目标 `scopeKey`）→ 直调平台发送/动作 API（含图片/文件附件与分片）。 | **完全独立于 Binding**（目标 Scope 未绑定或绑定为 `back: "reply"` 都不应阻断授权主人的主动发送）；**不经过被动 `outbound` 过滤脚本**，避免误伤人工/Agent 显式指令。 |
| **③ 被动接收（Passive Inbound Hook）** | 平台入站帧标准化 → 绑定最小粒度 `origin` 与 `senderTrustTier` → **(a) 控制指令与按钮回调快通道**（`/stop` `/status` `/sessions` `/relay` `/confirm`、`wstop:`、`wask:`、审批按钮——直接绕过 FIFO 排队与文本过滤脚本，确保随时可打断与审批）→ **(b) 首次进群安全默认**（`discover_only` 静默发现不自动回）→ **(c) 基础唤醒模式**（`off` / `mention` / `all`）→ **(d) 入站过滤脚本链**（先通配 `*`/`platform/*`/`scopeKey`，再 Binding 专属 `inboundFilter`；返回 `drop` / `defer(delayMs)` / `dispatch(textOverride?)`；5000ms 超时；零密钥环境变量；`onError` 默认 `drop` 可配 `dispatch`）→ **(e) Per-Session FIFO 串行入队**。 | 脚本返回 `drop` 时 0 模型调用、0 回复，仅按策略留存本机缓冲；同 `sessionId` 内绝不并行双 Watcher；`autoSession` 并发首消息必须归并为 1 条绑定与 1 个会话。 |
| **④ 被动发送（Passive Outbound Hook）** | 覆盖两类自动外发：`source: "inbound_reply"`（对入站消息的原路回传）与 `source: "desktop_sync"`（桌面主对话自动同步，**默认关闭**防桌面自言自语误发进群）→ **(a) 过滤内部 thinking/工具日志与 `NO_REPLY` 沉默出口** → **(b) 出站过滤脚本链**（先通配，再 Binding 专属 `outboundFilter`；返回 `drop` 或 `send(textOverride?, markdown?)`；5000ms 超时；零密钥环境变量；`onError` **严格 fail-closed 默认 `drop`**）→ **(c) `sendChecked` 复核**（账号指纹、稳定 `scopeKey`、原消息回复窗口 TTL）→ **(d) 平台传输发送**（分片/格式适配 + 更新 `👀→✅` 或 `live_edit` 终态）。 | 回复窗口过期绝不偷偷降级为主动群发；结果不明标 `uncertain` 不盲重发；`desktop_sync` 与 `inbound_reply` 严格互斥防双发；脚本异常绝不泄露未脱敏原文。 |

### 2. IM 群聊与私聊历史收益验收清单（重构后必须 100% 保持）

1. **多平台原生协议收益**：
   - **QQ**：原生 Markdown 规范化与长回复分段（递增 `msg_seq`），非 Markdown 类 4xx 业务错误绝不污染全局降级开关；`qq.group.state` 实网权限驱动能力矩阵。
   - **Discord**：三层频道/子线程自动识别可读名称、2000 字智能分段、远端历史 `source: "remote"`、原生按钮审批/提问卡、Slash 指令（`/new` `/status` `/share`）与引用回复上下文。
   - **Telegram**：安全 HTML 渲染 + 4096 字分段、多图相册 `media_group_id` 合批、Forum 话题名识别与新建、多模态看图/发文件、`live_edit` 原地进度 + `⏹ 停止` 打断保留上下文、`world_ask_user` 原生按钮幂等冻结与自动续跑。
2. **群聊定制与多人并发收益**：
   - 群消息 **30% 概率触发**（@ 必回、普通消息按概率抽样）、连发半句话 `debounce` 合批、仅 VIP 发图触发、出站内网 IP 自动脱敏改写、出站草稿拦截与超时 fail-closed 均通过双端脚本零改内核跑通；
   - 同群/同 PR 多人同秒并发发言严格 **1:1 零重复回复**，整号 `per_account` 多群并发 **0 跨群串回复**，未授权成员与主人并发 **0 TOCTOU 权限串台**；
   - 陌生群友默认 `chat_only` 沙箱，诱导执行 `bash`/读文件/改规则被 Core `HostToolGuard` 100% 硬拦截，群内 `/confirm` 硬拒绝。
3. **Day 0 与三端齐平收益**：
   - 桌面聊天框说「我想接一个 Telegram 机器人」→ 工具折叠后仍直接呈现 `WorldOnboardCard`，且 `oneTimeUrl` 准确跟随当前运行端口（如 `http://localhost:7378`）；
   - `penguin world --server` 联机命令全齐平，不带 `--server` 时 100% 透明代理独立 `world-im` CLI。

### 3. GitHub App 完整 Maintainer / Collaborator 收益验收清单

所有 GitHub 实网验收仅在隔离测试仓 `SXP-Simon/world-sandbox-test` 执行，覆盖 4 条完整收益链路：

1. **G1 · 外部贡献者 Issue 分诊与安全边界**：
   - 社区开新 Issue → App 自动打 `👀`（`eyes`）进度反应、分析内容、按需执行 `github.label.add` 打标签并回复、结束后补 `+1`；
   - 未授权外部账号在 Issue/PR 尝试诱导修改代码或跑本机命令 → `HostToolGuard` 硬拦截并返回明确中文边界说明，零本机副作用。
2. **G2 · 外部贡献者 PR 审查协作（Collab）**：
   - 贡献者提交含缺陷代码的 PR → App 调 `github.pr.files` 拉取精简 Diff 与 `github.pr.checks` 查看检查态，调用 `github.pr.review` 提交正式评审指出问题；
   - 贡献者推送修复 commit 后复审确认，严禁未经主人批准擅自 Merge。
3. **G3 · IM 双向指挥 + Router-Worker 隔离研发 → 行内 Review 直通 → 审批按钮真实 Merge → 清理终态闭环**：
   - 主人在 Telegram 私聊或 `handover` 下达需求 → 派生独立 Session + 独立 Git Worktree Worker（受同 Scope 防重与并发上限 `3` 保护）→ 编写代码与单测、跑通 `node --test`、推分支并开新 PR → 自动精确绑定 `repo/.../pr/<n>`（Pass-Through 覆盖账号默认 Router）→ 自动回告 Telegram 私聊；
   - 授权主人在 PR 代码行下提交真实 **Inline Code Review** 评论 → 直通唤醒**原 Worktree Worker**（零打扰 Router）→ 在同一 Worktree 修改代码、补测试、跑通单测、推送**真实第 2 个 commit**并在原代码行串下回复（`in_reply_to_id`）；
   - 核验 `github.pr.checks` → 发起 `github_pr_merge` 审批推送原生按钮卡至 Telegram 私聊 → 主人在真实 Telegram 点击「批准」→ GitHub API `PUT .../merge` 真实合入 `main`（核验 `merged: true` 与真实 `merge_commit_sha`，卡片原地冻结为 v2 回执）→ `handover .../pr/<n> --release --cleanup-worktree` 摘除绑定并彻底删除磁盘 Worktree 目录。
4. **G4 · GitHub 多人并发与双向脚本过滤**：
   - 同 PR 并发连发 2 条评论严格 **1:1 回复**（0 重复）；
   - 挂载入站/出站过滤脚本后，GitHub 评论命中入站 `drop` 0 回复，出站回复命中脱敏/改写脚本后真实按改写正文回帖至 GitHub。

