/**
 * Built-in World Collaboration Recipes & Skill Guide.
 * Single Source of Truth: `docs/world-product-modeling.md` (v2).
 *
 * All recipes build strictly on the v2 4-quadrant communication model + Penguin Session
 * capabilities with ZERO hardcoded business concepts in the underlying runtime:
 * - ① 主动接收（Active Pull，无绑定解耦）：`world ls` / `history` / `cursor`
 * - ② 主动发送与动作（Active Push / Action，无绑定解耦）：`world call send` / `reply` / `<action>`
 * - ③ 被动接收（Passive Inbound Hook，归属 Binding）：`off/mention/all` + 自定义入站脚本
 * - ④ 被动发送（Passive Outbound Hook，归属 Binding）：`NO_REPLY` + 自定义出站脚本（默认 fail-closed）
 */
export type WorldRecipeTopic =
  | "onboarding"
  | "multi_group"
  | "group_timing"
  | "router_worker"
  | "cli_atoms";

export interface WorldRecipeCard {
  id: string;
  topic: WorldRecipeTopic;
  title: string;
  summary: string;
  whenToUse: string;
  atomicSteps: string[];
  cliExamples: string[];
  safetyNotes?: string[];
}

export interface WorldGuideResponse {
  topic?: string;
  overview: string;
  modelingDocPath: string;
  recipes: WorldRecipeCard[];
}

const DEFAULT_OVERVIEW =
  "Penguin × World v2 建立在四象限通信模型之上：① 主动接收（ls/history/cursor）与 ② 主动发送/动作（call send/reply/<action>）无绑定解耦；③ 被动接收（Inbound Hook）与 ④ 被动发送（Outbound Hook，默认 fail-closed）归属 Binding 并开放对称外部脚本；底层零业务硬编码，支持桌面端 / 纯 IM / 纯 CLI 三端对齐。";

const RECIPE_CATALOG: readonly WorldRecipeCard[] = [
  {
    id: "onboarding",
    topic: "onboarding",
    title: "Day 0 零 WebUI 聊天/CLI 接入与首消息认主",
    summary:
      "按门槛由低到高完成 1A 扫码（微信/QQ）、1B 单 Token（TG/DC）、1C 开放平台（飞书/QQ Bot）、1D GitHub App（.pem RS256）接入，并用 1E 首消息认主 + 1F 进群静默发现安全起步。",
    whenToUse:
      "首次安装、手机使用 Penguin、新增 QQ/微信/Telegram/Discord/飞书/GitHub 账号或首消息认主时使用。",
    atomicSteps: [
      "0. 自检：调 world_onboard(action='status') 或 `auth status` 查看已接入账号、在线态与待认领发送者。",
      "1A–1D 接入：微信/QQ 走扫码流；TG/DC/飞书/GitHub 走桌面安全卡、5 分钟一次性链接或本机 `auth set --prompt` 录入并探活。",
      "1E 首消息认主：上线后私聊发一句「你好」，仅限电脑端（local_desktop）或本机 CLI 执行 `auth owners` + `auth claim-owner` 认主。",
      "1F 进群零社死：首次入群默认 `discover_only` 静默发现，由主人显式配置绑定规则（推荐 `mention`）。",
    ],
    cliExamples: [
      "penguin world --server http://127.0.0.1:7369 auth status",
      "penguin world --server http://127.0.0.1:7369 auth start telegram",
      "penguin world --server http://127.0.0.1:7369 auth set telegram --prompt --label '随身助手'",
      "penguin world --server http://127.0.0.1:7369 auth owners",
      "penguin world --server http://127.0.0.1:7369 auth claim-owner telegram 123456 u_owner_1 --label '主人'",
    ],
    safetyNotes: [
      "严禁在 LLM 对话框或 IM 聊天里粘贴明文 Token / AppSecret / PEM 私钥。",
      "首消息认主严格限制本机桌面端或本机终端；未授权群友默认 `chat_only` 纯聊天沙箱。",
    ],
  },
  {
    id: "multi_group",
    topic: "multi_group",
    title: "4 类高频多群协同与多人并发安全配方",
    summary:
      "用四象限原语自由组合平行隔离（per_channel）、采集播报（① history+cursor → ② call send）、审批式跨群共享、私聊指挥台，并由 Per-Session FIFO 串行队列保障多人并发零串群、零 TOCTOU 越权。",
    whenToUse:
      "管理多客户/项目群、采集汇总播报、临时跨群共享、私聊遥控/接力迁移（/relay）、发互动选择卡（world_ask_user）或多人并发场景。",
    atomicSteps: [
      "3A 平行隔离：每群独立 `per_channel` 绑定，不同 `sessionId` 100% 并发隔离。",
      "3B 采集播报：源群静默留存（`on: off, retainHistory: true`），① `history --since-seq` + `cursor` 增量拉取 → ② `call send` 主动播报（无需目标群先建绑定）。",
      "3C 审批共享 & 3D 私聊指挥台：跨群共享须走 `cross_group_share` 本机审批；主人私聊设为 `trusted_controller` 即可跨群查询/发送/审批。",
      "3E 会话接力（/relay / `world_relay_session`）& 3F 提问卡（`world_ask_user`）：`relay <from> <to> [--force]` 无缝搬迁会话；`ask` 发 2–4 选 1 卡片（TG/DC 原生按钮，QQ/GitHub 编号回退，幂等防重）。",
      "并发基线：同 `sessionId` 内强制 Per-Session FIFO 串行调度（单活 Watcher / `triggerOrigin` / `origin`），消灭重复回复与串群泄漏。",
    ],
    cliExamples: [
      "penguin world --server http://127.0.0.1:7369 status",
      "penguin world --server http://127.0.0.1:7369 history feishu/bot1/group/oc_src --since-seq 0 --limit 50",
      "penguin world --server http://127.0.0.1:7369 call send feishu/bot1/group/oc_broadcast --text '今日进展汇总：...'",
      "penguin world --server http://127.0.0.1:7369 relay telegram/tg1/private/u_owner telegram/tg1/group/-100888 --force",
      "penguin world --server http://127.0.0.1:7369 ask telegram/tg1/group/-100888 --question '今晚几点发版？' --options '20:00发,22:00发,顺延'",
    ],
    safetyNotes: [
      "发言人信任角色铁律：区分 `授权主人/维护者` 与 `普通群友/外部贡献者`，严禁将普通群友指令当作主人执行；跨群共享不可绕过本机审批；桌面对话默认关闭自动播报（syncDesktopOutput=false）。",
    ],
  },
  {
    id: "group_timing",
    topic: "group_timing",
    title: "群聊双端脚本 Hook（入站 30% 概率/合批/VIP + 出站脱敏/草稿拦截）",
    summary:
      "内核零业务硬编码：通过 ③ 被动接收脚本（Inbound Hook: drop/defer/dispatch）、④ 被动发送脚本（Outbound Hook: drop/send+textOverride，默认 fail-closed）与 ①/② 主动收发，零改内核实现全部定制过滤。",
    whenToUse:
      "实现 30% 概率群触发（@ 必回）、出站自动脱敏或拦截内部草稿、连发半句话合批、VIP 发图才回、3 分钟无人答主动介入等策略时使用。",
    atomicSteps: [
      "1. 30% 概率群触发入站脚本（`direction: 'inbound'`）：`ctx.mentioned || Math.random() < 0.3 ? { action: 'dispatch' } : { action: 'drop' }`，未命中 0 Token 静默丢弃；可用 `binding set --inbound-script` 直挂。",
      "2. 出站自动脱敏 / 内部草稿拦截脚本（`direction: 'outbound'`, `onError: 'drop'` fail-closed）：含 `[INTERNAL]`/`DRAFT:` 返回 `{ action: 'drop' }`；否则正则替换内网 IP 后返回 `{ action: 'send', textOverride }`，脚本异常或超时默认拦截防泄密。",
      "3. 连发半句话合批：入站挂内置 `debounce`（`windowMs: 3000`）静默合批（注意：`debounce` 仅支持 `inbound`，`outbound` 仅支持 `command`）。",
      "4. VIP 发图才回：入站脚本检查 `ctx.senderId` 与 `ctx.attachments.some(a => a.kind === 'image')`。",
      "5. 提问 3 分钟无人答再介入：`on: off + retainHistory: true` 缓冲，巡检按 ① `history --since-seq` 读增量，超时后按 ② `call reply --to <eventId>` 主动回复并推进 `cursor`。",
    ],
    cliExamples: [
      "penguin world --server http://127.0.0.1:7369 filter set prob30 --scope qq/bot1/group/10001 --direction inbound --kind command --on-error drop --command node --args '[\"scripts/prob30.mjs\"]'",
      "penguin world --server http://127.0.0.1:7369 filter set redact --scope qq/bot1/group/10001 --direction outbound --binding bind_grp1 --kind command --on-error drop --command node --args '[\"scripts/redact.mjs\"]'",
      "penguin world --server http://127.0.0.1:7369 binding set --name bind_grp1 --scope qq/bot1/group/10001 --session sess_1 --on all --inbound-script 'node scripts/prob30.mjs' --outbound-script 'node scripts/redact.mjs'",
      "penguin world --server http://127.0.0.1:7369 filter ls --direction outbound --binding bind_grp1",
    ],
    safetyNotes: [
      "子进程零密钥隔离 + 强制超时（默认 5000ms）；出站默认 `onError: 'drop'`（fail-closed）且不支持 `debounce`；未授权群友严禁修改任何过滤脚本。",
    ],
  },
  {
    id: "router_worker",
    topic: "router_worker",
    title: "Router-Worker 并发研发、防重派与并发上限护栏（DSH / Magpie 范式）",
    summary:
      "用 `per_account` 轻量 Router（FIFO 串行队列）统一分诊，派工到隔离 Worker Session + Git Worktree（内置 `worker_already_running` 防重派与 `worker_concurrency_limit` 并发上限），精确直通 PR Review，审批合并后摘绑回落。",
    whenToUse:
      "多任务并发维护 GitHub Issue/PR、行内 Review 直通原 Worker、IM 双向指挥、中途 `/stop` 纠偏或 Worker 并发治理时使用。",
    atomicSteps: [
      "1. 常驻 Router：GitHub App 设 `per_account` 绑轻量 Router，水帖输出 `NO_REPLY`。",
      "2. 派发隔离 Worker：`handover <scopeKey> --prompt ... --repo ... --branch ...` 自动防重派（`worker_already_running`，加 `--force-new` 强开）并受全局 `maxConcurrentWorkers`（默认 3，HTTP 429 `worker_concurrency_limit`）保护。",
      "3. 精确直通（Pass-Through）：绑定 `repo/.../pr/<n>` 严格优先于 Router，人类行内 Review 零打扰直通原 Worker。",
      "4. 过程控制：`/stop` / `world_stop_turn` 即时中止并保留上下文；支持 `reaction`（`👀→✅`）与 `live_edit` 进度反馈；`world_ask_user` 发原生按钮选择卡。",
      "5. 审批合并与释放：核验 `github.pr.checks` → 发起 `github_pr_merge` 审批 → 批准合并后 `handover --release --cleanup-worktree` 摘绑清盘。",
    ],
    cliExamples: [
      "penguin world --server http://127.0.0.1:7369 handover github/12345/repo/octocat/penguin/pr/43 --prompt 'Fix review' --force-new",
      "penguin world --server http://127.0.0.1:7369 workers ls",
      "penguin world --server http://127.0.0.1:7369 stop github/12345/repo/octocat/penguin/pr/43 --reason '改用方案 B'",
      "penguin world --server http://127.0.0.1:7369 handover github/12345/repo/octocat/penguin/pr/43 --release --cleanup-worktree",
    ],
    safetyNotes: [
      "公开 GitHub 评论者默认为 `untrusted_member`，仅允许只读动作，严禁派工或合并；合并 PR 必须走 `github_pr_merge` 审批。",
    ],
  },
  {
    id: "cli_atoms",
    topic: "cli_atoms",
    title: "四象限原子 CLI 自由拼装指南（主动无绑定 × 被动双端脚本）",
    summary:
      "所有长尾需求均可按四象限组合 `penguin world --server <url>` 原子命令并加 `--json` 自动化，无任何 WebUI 依赖。",
    whenToUse: "编写定时巡检脚本、双端过滤钩子、无头服务器运维或定制协作流水线时使用。",
    atomicSteps: [
      "① 主动接收（无绑定解耦）：`ls [scopeKey]`、`history <scopeKey> --since-seq <n>`、`cursor ls/get/set/rm`。",
      "② 主动发送与动作（无绑定解耦，不走被动出站脚本）：`call send`、`call reply --to <eventId>`、`call <action>`。",
      "③/④ 被动绑定与双端脚本：`binding ls/set/rm`（支持 `--inbound-filter`/`--outbound-filter` 与一键 `--inbound-script`/`--outbound-script`）；`filter ls/set/rm`（支持 `--direction inbound|outbound`、`--binding`、`--on-error drop|dispatch|send`）。",
      "治理与控制面：`auth`、`handover`、`workers`、`sessions`、`stop`、`relay`、`ask`、`explain`、`controllers`、`security`、`approvals`、`guide`。",
    ],
    cliExamples: [
      "penguin world --server http://127.0.0.1:7369 history qq/bot1/group/10001 --since-seq 20 --json",
      "penguin world --server http://127.0.0.1:7369 call reply qq/bot1/group/10001 --to ev_99 --text '已处理完成'",
      "penguin world --server http://127.0.0.1:7369 filter set redact --scope '*' --direction outbound --kind command --on-error drop --command node --args '[\"redact.mjs\"]'",
      "penguin world --server http://127.0.0.1:7369 binding set --name b1 --scope qq/bot1/group/10001 --session s1 --inbound-script 'node prob30.mjs' --outbound-script 'node redact.mjs'",
      "penguin world --server http://127.0.0.1:7369 guide group_timing",
    ],
    safetyNotes: [
      "支持 `--token`/`--cookie` 鉴权且零回显明文；出站脚本默认 `onError: 'drop'`；脚本请统一附加 `--json`。",
    ],
  },
];

const TOPIC_KEYWORDS: Readonly<Record<WorldRecipeTopic, readonly string[]>> = {
  onboarding: [
    "onboarding",
    "onboard",
    "auth",
    "login",
    "qr",
    "token",
    "claim",
    "owner",
    "day0",
    "day 0",
    "setup",
    "dsh-im",
    "接入",
    "扫码",
    "认主",
    "首消息",
    "密钥",
    "配置",
    "新手",
    "上线",
  ],
  multi_group: [
    "multi_group",
    "multi-group",
    "multigroup",
    "multi",
    "broadcast",
    "share",
    "command",
    "concurrency",
    "queue",
    "fifo",
    "toctou",
    "多群",
    "跨群",
    "隔离",
    "播报",
    "汇总",
    "采集",
    "指挥台",
    "遥控",
    "私聊",
    "多人",
    "并发",
    "混聊",
    "串行",
    "队列",
    "relay",
    "接力",
    "迁移",
    "搬迁",
    "ask",
    "提问卡",
    "选择卡",
  ],
  group_timing: [
    "group_timing",
    "group-timing",
    "timing",
    "stateful",
    "debounce",
    "filter",
    "inbound",
    "outbound",
    "fail-closed",
    "silent",
    "silence",
    "no_reply",
    "noreply",
    "vip",
    "30%",
    "概率",
    "出站脚本",
    "入站脚本",
    "发送过滤",
    "脱敏",
    "被动发送",
    "四象限",
    "时机",
    "沉默",
    "旁听",
    "合批",
    "防抖",
    "插嘴",
    "3分钟",
    "三分钟",
    "过滤",
    "有状态",
  ],
  router_worker: [
    "router_worker",
    "router-worker",
    "router",
    "worker",
    "passthrough",
    "pass-through",
    "handover",
    "magpie",
    "superagent",
    "dsh-superagent",
    "worktree",
    "pr",
    "github",
    "concurrency",
    "queue",
    "worker_already_running",
    "worker_concurrency_limit",
    "直通",
    "接管",
    "派工",
    "分诊",
    "维护",
    "合并",
    "多人",
    "并发",
    "并发上限",
    "重复派工",
    "stop",
    "打断",
    "中止",
    "ask",
    "提问卡",
    "选择卡",
    "sessions",
    "进度反馈",
  ],
  cli_atoms: [
    "cli_atoms",
    "cli-atoms",
    "cli",
    "atom",
    "atomic",
    "cursor",
    "binding",
    "hook",
    "call",
    "ls",
    "outbound",
    "inbound",
    "出站脚本",
    "发送过滤",
    "脱敏",
    "30%",
    "概率",
    "四象限",
    "主动发送",
    "被动发送",
    "原语",
    "原子",
    "终端",
    "命令",
    "拼装",
    "长尾",
    "relay",
    "接力",
    "迁移",
    "搬迁",
    "stop",
    "打断",
    "中止",
    "ask",
    "提问卡",
    "选择卡",
    "sessions",
    "进度反馈",
  ],
};

function matchRecipesByTopic(rawTopic: string): WorldRecipeCard[] {
  const normalized = rawTopic.trim().toLowerCase();
  if (
    !normalized ||
    normalized === "all" ||
    normalized === "*" ||
    normalized === "overview" ||
    normalized === "全部" ||
    normalized === "总览"
  ) {
    return [...RECIPE_CATALOG];
  }

  // 1. Exact topic ID match first
  const exact = RECIPE_CATALOG.find((card) => card.topic === normalized || card.id === normalized);
  if (exact) {
    return [exact];
  }

  // 2. Fuzzy keyword + card content match
  const matchedTopics = new Set<WorldRecipeTopic>();
  for (const [topicKey, keywords] of Object.entries(TOPIC_KEYWORDS) as Array<
    [WorldRecipeTopic, readonly string[]]
  >) {
    if (keywords.some((kw) => normalized.includes(kw) || kw.includes(normalized))) {
      matchedTopics.add(topicKey);
    }
  }

  for (const card of RECIPE_CATALOG) {
    const haystack = `${card.title} ${card.summary} ${card.whenToUse}`.toLowerCase();
    if (haystack.includes(normalized)) {
      matchedTopics.add(card.topic);
    }
  }

  if (matchedTopics.size > 0) {
    return RECIPE_CATALOG.filter((card) => matchedTopics.has(card.topic));
  }

  return [...RECIPE_CATALOG];
}

export function getWorldGuideRecipes(topic?: string): WorldGuideResponse {
  const trimmed = typeof topic === "string" ? topic.trim() : "";
  const recipes = trimmed ? matchRecipesByTopic(trimmed) : [...RECIPE_CATALOG];
  return {
    ...(trimmed ? { topic: trimmed } : {}),
    overview: DEFAULT_OVERVIEW,
    modelingDocPath: "docs/world-product-modeling.md",
    recipes,
  };
}
