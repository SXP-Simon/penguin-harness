# Penguin × World 产品需求与用户行为建模总设计（收口版）

> **核心结论**：不推翻、不污染 World 原本的原子设想。一切产品形态（聊天内零门槛接入、群聊条件插嘴与主动沉默、4 类多群协同、DSH Super-Agent / yetone Magpie 式 Router-Worker 仓库维护）全部建立在 **①②③ 最小原子模型 + Penguin Session 能力** 之上，底层零业务硬编码，上层由 Agent + Skill 编排。

---

## 一、最小原子模型与架构红线

### 1. 两侧 Scope 定义
- **Harness 侧**：`agent -> session`
- **外部世界（World）侧**：`account -> channel`（自然向下扩展至 `thread / topic / pr / discussion` 最小粒度 Scope）

### 2. 三个核心原子操作（加上标准接入 `auth` 与状态管理 `status / binding`）
1. **① 绑定（Input + Origin-tracked Reply）**：把外部输入绑到 Harness，设定会话粒度（`per_channel` 独立会话 / `per_account` 整号单会话），并决定是否把输出原路返回。每条入站消息必带最小粒度 `origin`，保证“从哪个频道/话题/行评来，就精准回哪里去”。
2. **② 独立单向发送 / 操作（Output / `world call`）**：将 Session 内容或原子动作（发消息、发图/文件、撤回、加表情、PR Review、关 Issue 等）单向投递给外部软件，**完全独立于 ① 的绑定**。
3. **③ 独立单向读取（Pull / `world ls`）**：Session 按需拉取指定 channel 的最近消息、远端/本机局部历史与多模态附件，**不强依赖把每条消息都实时推给 Agent**。
4. **贯穿全链路**：多模态收发（图片/语音/文件/引用回复）、`status / binding` 增删改查、`auth` 标准接入流。

### 3. 四条不可违背的边界
- **不污染底层**：`world-im` 与平台 Adapter 只认 `Resource / Event / Action / AuthFlow`，绝不硬编码 Router、Worker、Ticket、日报、客服等业务概念。
- **CLI 优先，UI 为渐进增强壳**：任何核心流程都不能强依赖 Penguin 自定义 WebUI；在纯 IM 对话和纯终端里也必须能完整闭环。
- **安全边界不可由 Agent 越权替代**：密钥/Token 与手机扫码本体绝不进大模型上下文与第三方聊天记录；授权新可信主人、跨群共享、合并 PR、外发文件等高危操作强制走主人确认/审批。
- **双轨交付**：高频场景通过 Agent 内置 Skill 稳稳交付，长尾定制需求永远可直接退回原子 CLI 自由组合。

---

## 二、三端交互与 UI 能力降级边界

| 能力环节 | Penguin 桌面端（增强体验） | 纯 IM 对话（无自定义 UI） | 纯终端 / CLI（原子兜底） |
| --- | --- | --- | --- |
| **扫码接入**（微信/QQ） | 聊天流内直接展示二维码卡 | 将二维码作为普通图片发给主人私聊（或一次性本机链接） | `penguin world auth login <platform> --qr` |
| **密钥接入**（TG/DC/飞书/GitHub） | 聊天流内安全输入卡（直写保险库，不入 Prompt） | **禁发第三方明文**；给一次性本机提交短链或可复制 CLI 命令 | `penguin world auth set <platform> --prompt`（隐式输入/本地 `.pem` 路径） |
| **敏感审批** | 桌面「本机审批」弹窗一键批 | TG/Discord 原生按钮卡片；QQ/微信/GitHub 降级为私聊 `/confirm <id>` | `penguin world approvals ls / approve <id>` |
| **查看与运维** | 可选轻量化总控台（在线态/规则/审批/排障） | 主人自然语言驱动 Agent 调原子工具 | `penguin world status / binding / ls / call` |

---

## 三、全生命周期用户行为与场景建模（阶段 0 → 阶段 4）

### 阶段 0：零配置启动与意图发现
- **0.1 聊天内意图唤醒**：用户装完 Penguin 随口说“我想在手机上用你”，Agent 按门槛从低到高引导接入，不丢术语与复杂配置页。
- **0.2 上线自检**：一句话查所有机器人在线状态、权限缺口与修复建议。

### 阶段 1：四类标准接入场景（统一走 `world auth` 原子流）
- **1A 扫码即用型**（微信 / QQ 扫码）：弹二维码 → 手机一扫 → 自动保存并上线。
- **1B 单 Token 型**（Telegram / Discord）：2 步指引 + 安全提交 Token → 自动解析 Bot ID、实网探活、自动排查常见权限坑（如 Discord Message Content Intent）。
- **1C 开放平台应用型**（飞书 / QQ 开放平台正式 Bot）：填 `App ID + Secret` → 换令牌探活 + 自动汇报真实群消息/主动发送等平台权限现状。
- **1D 非 IM 协作平台型**（GitHub App）：填 App 信息与本地 `.pem` 路径 → RS256 验签探活 + 列出授权仓库与权限矩阵。

### 阶段 1.5：连上后的第一次互动与安全默认
- **1E 首消息自动认主**：上线后用户发一句“你好” → 自动捕捉发送者，弹出一次性确认卡设为本机可信主人并自动绑定私聊，彻底告别手抄 OpenID / User ID。
- **1F 首次进群零社死默认**：拉进真实工作群后默认**静默发现、绝不乱插嘴**，由 Agent 轻提示让用户一句话决定群行为模式。

### 阶段 2：初期单人 & 单群日常场景
- **2A 手机私聊 = 随身远程助手**：`①`（`reply=on`）+ 多模态看图/读文件/语音/引用追问/自然语言重开会话。
- **2B 群聊常规助手**：`①`（`per_channel` + `mention`）+ 陌生群友默认 `chat_only` 只读沙箱，防提示词注入越权。
- **2C 全量订阅 + 条件触发 + 主动沉默（有状态群监听）**：见下文第四节。

### 阶段 3：四类高频多群协同场景（Agent 内置 Skill 稳交付 + 原子 CLI 兜底）
1. **3A 平行隔离多群**：多条 `per_channel` 独立 `①`，客户/项目群严格不串群。
2. **3B 监听采集 → 汇总播报**：源群静默缓冲供 **③ `ls`** 读取（不回复）+ 目标群走 **② `call send`** 单向播报。
3. **3C 审批式跨群共享**：经主人审批把两群的 `①` 绑到同一 Session（按各自 `origin` 原路回发），随时一键拆回独立。
4. **3D 私聊指挥台遥控多群**：主人私聊作为 `trusted_controller`，一句话跨群调 **③ `ls`** 查记录、调 **② `call`** 发通知、调 **`binding`** 改规则、点按钮批审批。

### 阶段 4：进阶多 Agent 协同（IM × GitHub 的 Router-Worker 闭环）
- **4A 单仓轻量 Maintainer**：自动看 Issue / PR Diff / CI、代码行内评审回复、打标签与治理；合并 PR 走审批卡片。
- **4B Router + Worker 并发研发（DSH Super-Agent / yetone Magpie 范式）**：
  - **Router** = 挂在仓库 + 主人 IM 上的轻量常驻 Agent（不写重代码、水帖静默 `NO_REPLY`）；
  - **派 Worker** = 收到有效 Issue 或主人 IM 一句话指令 → 派生独立 Session + 独立 Git Worktree 的 Worker 修代码、跑测试、开 PR；
  - **Pass-Through 直通** = Worker 开完 PR 后调原子 **`binding set`** 将该 PR 精确绑到自己 Session（精确 Scope 绑定优先于账号级 Router）；后续人类在 PR 下的行内 Review 直接进原 Worker，零打扰 Router；
  - **审批闭环** = CI 绿后推精简卡片到主人 IM → 点「批准合并」→ 合并 PR + `binding rm` 摘直通 + 清理 Worktree。

---

## 四、群聊有状态回复时机：基础模式 + 4 个正交原子接口（严禁业务硬编码）

内核不预设“什么该回、什么该静默”，不在 `world_bindings` 上强行堆业务配置字段，而是只提供 **3 档极简基础输入模式（`off / mention / all`）+ 4 个零业务假设的原子能力接口**，把自定义有状态策略交给用户、脚本或 Agent 自由组合：

```mermaid
flowchart LR
    M["群全量消息流"] -->|"0 Token · 单调 seq"| B["① 有序缓冲 + 游标原语\nworld ls --since-seq / --before-seq\nworld cursor get/set/rm"]
    B --> F["② 可插拔前置 Filter / Hook 扩展口\n(drop / defer / dispatch)\n零业务假设，可挂自定义脚本或 debounce"]
    F -->|"drop"| D1["忽略 · 主 Session 零污染"]
    F -->|"defer(ms)"| D2["暂缓合批（防连发半句话）"]
    F -->|"dispatch"| S["③ 唤醒目标 Session / Router\n(按需自调 world ls 补上下文)"]
    S -->|"④ 沉默出口"| R1["输出 NO_REPLY 或 back=off\n不外发 · 仅推进 cursor"]
    S -->|"④ 显式原路回复"| R2["按 ① origin 自动回复\n或显式 world call reply --to <eventId>"]
```

- **基础开箱稳**：`off`（纯缓冲/单向发）、`mention`（群聊稳默认）、`all`（私聊或交给自定义门控/Router）。
- **自定义不封顶（4 个参考验证用例，零改内核代码）**：
  1. **提问 3 分钟没人答再出手**：`on: off + retainHistory: true` 静默缓冲 + 定时巡检 `world ls --since-seq <cursor>` → 满足条件后唤醒 Agent 调 `world call reply --to <eventId>` 并推进 `cursor`；
  2. **群友连发 4–5 条半句话合批再看**：前置 `InboundFilter` 挂通用薄 `debounce` 返回 `defer(ms)`，静默窗口后合并增量 `dispatch` 一次；
  3. **全量旁听但闲聊沉默、遇到线上故障才插嘴**：轻量方式用 `on: all + back: off`（或 `NO_REPLY`）自主决定是否 `call reply`；省 Token 方式在前置 `InboundFilter` 挂用户/Agent 自定义脚本或轻分诊，命中才 `dispatch` 主 Session；
  4. **VIP 发图才回复、其余忽略**：前置 `InboundFilter` 检查 `senderId` 与 `attachments` 返回 `dispatch` 或 `drop`。

### 参考实践对齐
- **`deepseek-ai/dsh-superagent-prototype`（DSH Super-Agent）**：轻量常驻 Router + 隔离 Worker（独立 Session / Worktree）+ 后续 PR 评论直通原 Worker（通过原子 `binding set` 精确 Scope 优先于账号默认路由实现，零造新通道概念）。
- **yetone 维护 `magpie` 实践**：IM 双向指挥 + 仓库巡检（通过 `cursor + ls` 增量巡检 + `NO_REPLY` 静默 + Router 派工 + 原生审批卡片闭环实现）。
- **`xmanrui/dsh-im`**：全平台扫码/密钥自检诊断、首消息发现与延迟投递复核（CLI 优先、三端渐进降级）。

### 多人并发与跨端混聊安全约束（开箱即用基线）
当多个群友在同一个 IM 群、多位外部贡献者在同一个 GitHub PR/Issue、或多个群在同一 `per_account` Router 会话中**毫秒级并发发言**时，调度原语层必须原生保障以下 4 条零业务硬编码不变量：
1. **Per-Session 严格 FIFO 串行调度（单活 Watcher + 单活 `triggerOrigin`）**：
   - 同一个 `sessionId` 内任意时刻仅允许 1 个活跃 Watcher、1 个 `activeTriggerBySession` 与 1 组 `origin` 回发目标；前一条消息任务彻底完成并卸下 Watcher 后，才轮到下一条设置自身身份与 `origin` 并启动；
   - 不同 `sessionId`（如多个隔离群或不同 Issue/PR）保持 100% 并发执行互不阻塞；
   - 从根源消灭：**同秒 N 倍重复回发**、**`per_account` 并发跨群串回复泄漏**、以及**陌生人与主人并发覆盖 `activeTriggerBySession` 造成的 TOCTOU 越权/误降级**。
2. **发言人信任角色显式标注**：外部入站信封明确携带 `senderTrustTier` 与中文角色标签（`授权主人/维护者` vs `普通群友/外部贡献者`），保证多人混聊或 IM+GitHub 跨端共享会话中模型绝不混淆权限来源，且每次回复严格绑定各自原消息/原代码行 `origin`。
3. **同 Scope 防重复派工互斥锁**：`handover` 若发现目标 `scopeKey` 已有 `running` 状态的活跃 Worker（未显式传 `forceNew: true`），直接返回现有 Worker 信息而不重复拉起两套冲突 Worktree。
4. **全局并发 Worker 上限护栏（`maxConcurrentWorkers`，默认 3）**：防止大量社区 Issue/PR 并发涌入瞬间耗尽本机 CPU/内存/磁盘；达到上限时返回结构化 `worker_concurrency_limit` 与当前活跃 Worker 列表，由 Router 自然排队调度。

---

## 五、需求面收敛：基于 Round 14 现状的 4 项精简原子增量

Round 1–14 已完成 **6 平台传输层 + GitHub Maintainer 动作集 + 三档安全沙箱 + 原生按钮审批 + `per_channel`/`per_account` + 联机 CLI 齐平 + 正式 WebUI 基础**。后续真正要补的增量极度收敛：

| 模块 | 核心原子交付物 | 所属层级 |
| --- | --- | --- |
| **增量 1 · 游标与沉默/显式原路回复原语** | 消息单调 `seq` + `world ls --since-seq/--before-seq` + 持久化 `world cursor get/set/rm` + `NO_REPLY` 沉默出口 + 显式 `world call reply --to <eventId>` | Trigger / History / CLI 原子层 |
| **增量 2 · 可插拔前置 Filter/Hook 扩展口** | `InboundFilter` 接口（`drop \| defer \| dispatch`）+ 可选外部钩子与最薄通用 `debounce` 参考实现（零业务硬编码） | Trigger 扩展层 |
| **增量 3 · 精确 Scope 优先路由（Pass-Through）** | 精确 Scope 绑定（如 `pr/43`）严格优先于 `per_account` / Router 默认会话，摘绑自动回落 + `handover` 薄组合原语 | Trigger 路由层 |
| **增量 4 · CLI 优先 `world auth` + 首消息认主 + 协作 Skill 配方** | `world auth status/start/set/owners/claim-owner`（三端渐进降级，密钥零进 Prompt）+ 内置 `world_guide` 配方（Day 0 引导、4 类多群、Router-Worker、自定义群触发示例） | Auth 原语 + Agent Skill 层 |
