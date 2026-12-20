/**
 * Declarative Platform & Consumer Manifests, Setup Guides, Capability Catalogs,
 * and Prompt Examples (Round 3 Contracts 1–2).
 */
import type {
  WorldCapabilityCatalogItem,
  WorldConsumerManifest,
  WorldDeliveryState,
  WorldPlatform,
  WorldPlatformManifest,
  WorldPlatformSetupGuide,
  WorldPromptExample,
  WorldCompatibilityResult,
  WorldDiagnosticResult,
} from "../world-vocabulary.js";

export interface WorldImCapabilitiesHooks {
  manifests?: Record<string, WorldPlatformManifest>;
  getManifest?: (platform: string) => WorldPlatformManifest | null | undefined;
  getCapabilityCatalog?: (platform: string) => WorldCapabilityCatalogItem[] | null | undefined;
  getPromptExamples?: (platform: string) => WorldPromptExample[] | null | undefined;
  checkCompatibility?: (
    platformManifest: WorldPlatformManifest,
    consumerManifest: WorldConsumerManifest,
    bindingSpec: Record<string, unknown>,
  ) => WorldCompatibilityResult | null | undefined;
  diagnoseBotSetup?: (input: Record<string, unknown>) => WorldDiagnosticResult | null | undefined;
}

export const WORLD_PLATFORMS: readonly WorldPlatform[] = [
  "qq",
  "feishu",
  "telegram",
  "discord",
  "wechat",
  "github",
] as const;

export const PLATFORM_DISPLAY_LABELS: Readonly<Record<WorldPlatform, string>> = {
  qq: "QQ",
  feishu: "飞书",
  telegram: "Telegram",
  discord: "Discord",
  wechat: "微信",
  github: "GitHub",
};

export const DELIVERY_STATE_LABELS: Readonly<Record<WorldDeliveryState, string>> = {
  waiting: "等待投递",
  running_deferred: "后台运行·延迟投递",
  delivered: "已送达",
  reply_expired: "回复已过期",
  blocked_target_changed: "目标变更已拦截",
  uncertain: "结果待确认",
};

export const PLATFORM_SETUP_GUIDES: Readonly<Record<WorldPlatform, WorldPlatformSetupGuide>> = {
  qq: {
    displayName: "QQ 机器人",
    tagline: "填好 App ID 和 App Secret，把机器人拉进 QQ 群里 @ 它就能聊",
    helpUrl: "https://q.qq.com/",
    helpLabel: "打开 QQ 开放平台后台",
    supportsQrScan: true,
    quickstartSteps: [
      "打开 QQ 开放平台创建机器人，复制 App ID 和 App Secret（也可以在「旧版单会话通道」直接扫码登录）。",
      "在下方填入机器人编号和密钥，先点「测试连接」确认没填错，再点击保存。",
      "去 QQ 群里 @ 机器人发一句话，这个群就会自动出现在「我的机器人与群」列表里。",
    ],
    fields: [
      {
        key: "appId",
        label: "App ID（机器人编号）",
        placeholder: "例如 102030405",
        hint: "在 QQ 开放平台 → 开发管理 中可以看到这串数字编号。",
        required: true,
        secret: false,
      },
      {
        key: "appSecret",
        label: "App Secret（机器人密钥）",
        placeholder: "粘贴完整的 App Secret",
        hint: "只在安全通道校验和保存，绝不会明文展示或写入公开配置。",
        required: true,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "qq-group-at",
        title: "确认已开通群聊 @ 消息权限",
        detail: "在 QQ 开放平台检查机器人已开启群聊 @ 事件，否则群里 @ 它会收不到消息。",
      },
      {
        id: "qq-ip-or-ws",
        title: "确认连接方式或白名单已配置",
        detail: "如果平台提示 IP 白名单校验，请把本机出口 IP 加进后台白名单。",
      },
    ],
    troubleshooting: [
      {
        symptom: "在群里 @ 机器人没有反应",
        cause: "常见原因是群还没关联对话（出于安全默认不会自动回复），或机器人没拿到群聊 @ 权限。",
        fix: "先到「我的机器人与群」看群是否已出现并关联对话；若未出现，去 QQ 开放平台核对事件订阅。",
      },
      {
        symptom: "提示密钥验证失败",
        cause: "App ID 和 App Secret 填反，或复制时前后多带了空格。",
        fix: "重新在 QQ 开放平台复制 App Secret，确认没有多余空格后再点「测试连接」。",
      },
    ],
    friendlyHint: "真实 QQ 群不用手动填群号！保存机器人后，去群里 @ 它发一句话，群就会自动出现。",
    capabilitiesSummary: ["支持群聊 @ 回复", "支持私聊对话", "默认安全白名单，不乱插嘴"],
    capabilityCatalog: [
      {
        key: "receive",
        label: "接收群聊 @ 与私聊消息",
        category: "core",
        description: "在 QQ 群里 @ 机器人或直接私聊它时，消息会实时送入已关联的 AI 对话。",
        unlockSteps: "在 QQ 开放平台勾选群聊 @ 与私聊消息事件，并在本机为该群关联一个 AI 对话。",
      },
      {
        key: "reply",
        label: "原处快捷回复",
        category: "core",
        description: "AI 回复后会在原消息有效窗口内直接回复到 QQ 群或私聊，过期绝不静默群发。",
        unlockSteps: "确保回复规则中的发回方式为「回复原处」。",
      },
      {
        key: "send",
        label: "主动推送消息",
        category: "optional",
        description: "无需先收到消息即可向 QQ 群主动发送总结或提醒（受 QQ 平台主动消息额度与权限限制）。",
        unlockSteps: "在 QQ 开放平台确认已开通主动消息权限，并在「回复规则」中切换为「独立主动发送」。",
      },
      {
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        description: "按群自愿开启，只保存在你自己的电脑里，方便让 AI 回顾群里刚才聊了什么。",
        unlockSteps: "在「本机记录」打开开关即可记录。",
      },
      {
        key: "media.read",
        label: "读取图片与语音附件",
        category: "optional",
        description: "在原消息有效期内读取群友发来的图片、语音转写与文件附件。",
        unlockSteps: "关联 AI 对话后自动启用。",
      },
      {
        key: "qq.group.state",
        label: "QQ 群能力状态核验",
        category: "platform",
        description: "自动核验 QQ 群的接收范围与主动消息开关，提前提示哪些能力尚未开通。",
        unlockSteps: "保持 QQ 机器人在线并关联目标群后自动生效。",
      },
    ],
    promptExamples: [
      {
        id: "qq-history",
        title: "查群里刚才聊了什么",
        subtitle: "快速汇总本机记录中的近期群聊要点",
        prompt: "帮我查一下这个群刚才聊了什么，用 3 条要点总结一下。",
        category: "history",
      },
      {
        id: "qq-reopen",
        title: "帮这个群重开新对话",
        subtitle: "切换全新独立记忆，旧记录完整保留",
        prompt: "帮这个群重开一个全新的独立对话，以前的记录保留着别删。",
        category: "reopen",
      },
      {
        id: "qq-capabilities",
        title: "看看这个群能用哪些能力",
        subtitle: "盘点当前哪些能力已可用、哪些待开通",
        prompt: "帮我看看这个群现在能用哪些能力，还有哪些权限没开通？",
        category: "capabilities",
      },
      {
        id: "qq-share",
        title: "申请把两个群合并共享对话",
        subtitle: "发起本机审批，让两个群共享上下文记忆",
        prompt: "我想申请把这个群和另一个测试群合并共享同一个 AI 对话，请先帮我发起本机审批。",
        category: "share",
      },
      {
        id: "qq-send",
        title: "整理今日进展准备发到群里",
        subtitle: "先在对话里起草要点，确认后再发往 QQ 群",
        prompt: "请帮我把今天的工作进展整理成一段简洁的 QQ 群公告，先给我看一下再发送。",
        category: "send",
      },
    ],
  },
  feishu: {
    displayName: "飞书机器人",
    tagline: "填入飞书应用的 App ID 和 App Secret，长连接直连无需公网域名",
    helpUrl: "https://open.feishu.cn/app",
    helpLabel: "打开飞书开放平台",
    supportsQrScan: false,
    quickstartSteps: [
      "在飞书开放平台新建企业自建应用并开启「机器人」能力，复制 App ID（cli_ 开头）和 App Secret。",
      "在「事件与回调」里选「使用长连接接收事件」，并订阅接收消息事件（im.message.receive_v1）。",
      "在下方填入密钥并保存，把机器人拉进飞书群发一句话，群聊就会自动出现在列表里。",
    ],
    fields: [
      {
        key: "appId",
        label: "App ID",
        placeholder: "例如 cli_a1b2c3d4e5f6",
        hint: "在飞书开放平台 → 凭证与基础信息 中复制，通常以 cli_ 开头。",
        required: true,
        secret: false,
      },
      {
        key: "appSecret",
        label: "App Secret",
        placeholder: "粘贴飞书应用的 App Secret",
        hint: "妥善保管，系统不会把密钥明文写进公开元数据。",
        required: true,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "feishu-ws",
        title: "已切换为长连接接收事件",
        detail: "在飞书后台「事件与回调」选择长连接模式，本机即可直接收消息，无需公网服务器。",
      },
      {
        id: "feishu-publish",
        title: "已发布应用版本并授权群消息权限",
        detail: "修改权限后记得点一次「创建版本并发布」，群里才能正常收发消息。",
      },
    ],
    troubleshooting: [
      {
        symptom: "飞书群里发消息，这边看不到新群",
        cause: "未订阅 im.message.receive_v1 事件，或应用修改权限后还没发布版本。",
        fix: "到飞书开放平台确认事件订阅已保存，并发布一个新版本。",
      },
      {
        symptom: "机器人能收消息但发不出回复",
        cause: "缺少发送消息权限（im:message:send_as_bot）。",
        fix: "在飞书权限管理勾选发送消息权限后重新发布应用。",
      },
    ],
    friendlyHint: "支持飞书群聊、私聊与话题回复，保存后直接去群里给它发句话即可自动发现该群。",
    capabilitiesSummary: ["支持长连接免公网", "支持群聊与话题回复", "支持 Markdown 排版与审批卡片"],
    capabilityCatalog: [
      {
        key: "receive",
        label: "接收飞书群聊与话题消息",
        category: "core",
        description: "通过长连接免公网直接接收飞书私聊、群聊以及群内独立话题串消息。",
        unlockSteps: "在飞书后台选择长连接接收事件并订阅 im.message.receive_v1，然后发布应用版本。",
      },
      {
        key: "reply",
        label: "原处与话题内回复",
        category: "core",
        description: "将 AI 回复精准发回原群或对应话题串，支持 Markdown 清晰排版。",
        unlockSteps: "确认应用已开通发送消息权限（im:message:send_as_bot）并发布版本。",
      },
      {
        key: "send",
        label: "主动发消息到群",
        category: "optional",
        description: "允许 AI 主动向飞书根群聊发送日报、提醒或会议纪要（话题子串请使用原处回复）。",
        unlockSteps: "在「回复规则」中将发回方式切换为「独立主动发送」。",
      },
      {
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        description: "按群或按话题单独开启，只在本地保留近期聊天记录，便于 AI 随时回顾。",
        unlockSteps: "在「本机记录」打开开关即可记录。",
      },
      {
        key: "topic",
        label: "群内话题串（Thread）隔离",
        category: "optional",
        description: "把同一个飞书群里的不同话题串分别绑定到不同 AI 对话，互不干扰。",
        unlockSteps: "在飞书群话题内 @ 机器人即可自动识别为独立话题空间。",
      },
      {
        key: "reaction.add",
        label: "飞书表情回应",
        category: "platform",
        description: "对收到的群消息贴上表情回应（如已收到、处理完成），沟通更自然。",
        unlockSteps: "在飞书权限管理开启消息表情回应权限并关联对话即可使用。",
      },
      {
        key: "feishu.card.update",
        label: "飞书交互卡片与审批",
        category: "platform",
        description: "支持发送结构化 Markdown 卡片并接收按钮审批回调。",
        unlockSteps: "关联 AI 对话后自动启用。",
      },
    ],
    promptExamples: [
      {
        id: "feishu-history",
        title: "查飞书群刚才聊了什么",
        subtitle: "提取本机记录里的关键讨论与待办",
        prompt: "帮我查一下这个群刚才聊了什么，列出关键结论和待办事项。",
        category: "history",
      },
      {
        id: "feishu-reopen",
        title: "帮这个群重开新对话",
        subtitle: "开启新会话，旧讨论记录留在原会话",
        prompt: "帮这个群重开一个新对话，我们开始聊下一个需求评审。",
        category: "reopen",
      },
      {
        id: "feishu-capabilities",
        title: "看看这个群能用哪些能力",
        subtitle: "检查话题隔离、表情回应和主动发消息状态",
        prompt: "看看这个群现在开通了哪些飞书能力，表情回应和本机记录都开了吗？",
        category: "capabilities",
      },
      {
        id: "feishu-share",
        title: "申请把两个飞书群共享对话",
        subtitle: "走本机审批，安全同步两个项目群的上下文",
        prompt: "帮我申请把这个群和另一个研发群合并共享上下文，请先走本机审批。",
        category: "share",
      },
      {
        id: "feishu-send",
        title: "生成飞书群日报并发送",
        subtitle: "整理今日进展为清晰的分点播报",
        prompt: "把今天完成的事情整理成一份飞书群播报卡片内容，发到这个群里。",
        category: "send",
      },
    ],
  },
  telegram: {
    displayName: "Telegram 机器人",
    tagline: "找 @BotFather 领一串 Bot Token，粘贴进来就能和群里聊天",
    helpUrl: "https://t.me/BotFather",
    helpLabel: "打开 @BotFather",
    supportsQrScan: false,
    quickstartSteps: [
      "在 Telegram 里找 @BotFather 发送 /newbot，按提示起个名字就能拿到一串 Bot Token。",
      "把 Bot Token 粘贴到下方输入框，点「测试连接」检查格式，然后保存。",
      "把机器人拉进群或直接私聊它发一句话，聊天就会自动出现在「我的机器人与群」里。",
    ],
    fields: [
      {
        key: "botToken",
        label: "Bot Token",
        placeholder: "例如 123456789:AAHxxxxxxxxxxxxxxxxxxxxxxxx",
        hint: "格式为「一串数字:字母和符号」，中间带英文冒号。",
        required: true,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "tg-privacy",
        title: "如需全量看群消息，记得关闭隐私模式",
        detail: "给 @BotFather 发 /setprivacy 选择你的机器人并设为 Disable，群里不用 @ 也能看到消息。",
      },
      {
        id: "tg-network",
        title: "确认本机可以访问 Telegram API",
        detail: "如处于受限网络环境，请先配置好可用的代理。",
      },
    ],
    troubleshooting: [
      {
        symptom: "提示 Bot Token 格式不对",
        cause: "漏复制了前面的数字 ID 或中间的冒号，或者复制了多余换行。",
        fix: "回到 @BotFather 用 /mybots 重新复制完整的 Token（形如 123456789:AAH...）。",
      },
      {
        symptom: "群里不 @ 就看不到消息",
        cause: "Telegram 默认开启了群组隐私模式。",
        fix: "向 @BotFather 发送 /setprivacy → Disable，并把机器人重新拉入群即可。",
      },
    ],
    friendlyHint: "支持普通群、超级群和 Forum 话题，保存后发一句话就能自动识别，无需手填负号群 ID。",
    capabilitiesSummary: ["支持私聊、群聊与话题", "支持自由主动发送", "支持交互按钮与命令"],
    capabilityCatalog: [
      {
        key: "receive",
        label: "接收私聊、群聊与话题消息",
        category: "core",
        description: "自动识别 @ 提及、引用回复与 Forum 话题消息。",
        unlockSteps: "粘贴 @BotFather 给的 Bot Token 并为该聊天关联对话；若要看全群消息需关闭隐私模式。",
      },
      {
        key: "reply",
        label: "原处回复",
        category: "core",
        description: "AI 回复会准确落回对应的群聊或 Forum 话题内。",
        unlockSteps: "确保回复规则中的发回方式为「回复原处」。",
      },
      {
        key: "send",
        label: "主动发消息",
        category: "optional",
        description: "支持随时向私聊、群聊或指定 Forum 话题主动发送提醒与汇总。",
        unlockSteps: "在「回复规则」中将发回方式切换为「独立主动发送」。",
      },
      {
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        description: "自愿开启后在本地缓存近期消息，方便 AI 快速回看群聊上下文。",
        unlockSteps: "在「本机记录」打开开关即可记录。",
      },
      {
        key: "topic",
        label: "Forum 话题独立隔离",
        category: "optional",
        description: "把 Telegram 超级群中的每个话题分别绑定到独立 AI 对话，彻底不串题。",
        unlockSteps: "在目标话题里发一句 @机器人，系统会自动识别该话题。",
      },
      {
        key: "reaction.add",
        label: "表情回应",
        category: "platform",
        description: "给群友消息贴上轻量表情，提示机器人已收到。",
        unlockSteps: "关联 AI 对话后即可使用。",
      },
      {
        key: "telegram.callback.answer",
        label: "内联按钮回调应答",
        category: "platform",
        description: "响应群内审批或快捷操作按钮，及时反馈结果。",
        unlockSteps: "关联 AI 对话后自动启用。",
      },
      {
        key: "telegram.chat.info",
        label: "查询群聊与权限信息",
        category: "platform",
        description: "实时查询当前 Telegram 群名称、是否开启 Forum 话题模式以及机器人管理权限。",
        unlockSteps: "接入机器人并关联对话后即可随时查询。",
      },
      {
        key: "telegram.topic.create",
        label: "主动创建 Forum 话题",
        category: "platform",
        description: "在开启话题模式的 Telegram 超级群内新建独立话题并返回三层空间路径。",
        unlockSteps: "将机器人设为超级群管理员并勾选 Manage Topics 权限。",
      },
      {
        key: "telegram.message.edit",
        label: "编辑已发消息",
        category: "platform",
        description: "原地更新机器人发出的状态通知或回复内容，避免刷屏。",
        unlockSteps: "关联 AI 对话后即可对机器人消息调用。",
      },
      {
        key: "telegram.message.delete",
        label: "撤回消息",
        category: "platform",
        description: "删除机器人自己发出的消息（拥有删消息管理权限时也可清理指定消息）。",
        unlockSteps: "关联 AI 对话后即可调用。",
      },
    ],
    promptExamples: [
      {
        id: "tg-history",
        title: "查群里刚才聊了什么",
        subtitle: "总结本机记录里的近期群聊重点",
        prompt: "帮我查一下这个群刚才聊了什么，挑出最重要的 3 件事告诉我。",
        category: "history",
      },
      {
        id: "tg-reopen",
        title: "帮这个群重开新对话",
        subtitle: "开启干净的新上下文，保留旧记忆",
        prompt: "帮这个群重开一个新对话，之前的聊天记录留着以后查。",
        category: "reopen",
      },
      {
        id: "tg-capabilities",
        title: "看看这个群能用哪些能力",
        subtitle: "检查隐私模式、话题隔离与主动发送状态",
        prompt: "帮我检查一下这个群现在能用哪些能力，哪些还没打开？",
        category: "capabilities",
      },
      {
        id: "tg-share",
        title: "申请把两个群合并共享对话",
        subtitle: "发起本机审批，让两个群共享 AI 记忆",
        prompt: "申请把这个群和另一个群合并共享同一个 AI 对话，请帮我提交本机审批。",
        category: "share",
      },
      {
        id: "tg-send",
        title: "主动发一条总结到群里",
        subtitle: "草拟简洁公告并按规则发往当前群/话题",
        prompt: "请帮我写一段简短的版本更新说明，发到这个群里通知大家。",
        category: "send",
      },
    ],
  },
  discord: {
    displayName: "Discord 机器人",
    tagline: "在 Discord 开发者后台复制 Bot Token，并打开 Message Content Intent",
    helpUrl: "https://discord.com/developers/applications",
    helpLabel: "打开 Discord 开发者后台",
    supportsQrScan: false,
    quickstartSteps: [
      "打开 Discord 开发者后台创建应用，进入 Bot 页面复制 Bot Token，并开启 Message Content Intent。",
      "在 OAuth2 → URL Generator 勾选 bot 权限，把机器人邀请进你的服务器频道。",
      "把机器人 ID 和 Bot Token 填到下方保存，去频道里给它发一句话就会自动出现。",
    ],
    fields: [
      {
        key: "appId",
        label: "Application ID（可选）",
        placeholder: "例如 123456789012345678",
        hint: "可在 General Information 页面复制，不填也会自动使用上方的机器人编号。",
        required: false,
        secret: false,
      },
      {
        key: "botToken",
        label: "Bot Token",
        placeholder: "粘贴 Discord Bot Token",
        hint: "在 Bot 页面点 Reset Token 获取；绝不会明文写入公开配置。",
        required: true,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "dc-intent",
        title: "已开启 Message Content Intent",
        detail: "在 Discord 开发者后台 → Bot → Privileged Gateway Intents 中打开 Message Content Intent。",
      },
      {
        id: "dc-channel-perm",
        title: "机器人在目标频道有读取与发言权限",
        detail: "确认频道权限里允许机器人 View Channel 和 Send Messages。",
      },
    ],
    troubleshooting: [
      {
        symptom: "机器人能收到消息但内容是空的",
        cause: "没有开启 Message Content Intent。",
        fix: "进入 Discord Developer Portal → Bot 页面打开 Message Content Intent 并保存。",
      },
      {
        symptom: "点击交互按钮提示超时",
        cause: "Discord 交互回调有 15 分钟有效期限制。",
        fix: "超时后可直接在频道发送 /confirm 或回到本机面板点击审批。",
      },
    ],
    friendlyHint: "支持服务器频道与子区（Thread），保存后在频道里 @ 机器人发句话即可自动发现。",
    capabilitiesSummary: ["支持频道与子区对话", "支持按钮审批交互", "支持主动推送与回复"],
    capabilityCatalog: [
      {
        key: "receive",
        label: "接收频道与子区消息",
        category: "core",
        description: "接收服务器文字频道与子区（Thread）中的 @ 提及或全量消息。",
        unlockSteps: "在 Discord 开发者后台开启 Message Content Intent，并在本机为频道关联对话。",
      },
      {
        key: "reply",
        label: "原处频道回复",
        category: "core",
        description: "将 AI 回答直接发回原频道或子区，超长内容可自动分段避免 2000 字截断。",
        unlockSteps: "确保回复规则中发回方式为「回复原处」，需要时可勾选长消息分段。",
      },
      {
        key: "send",
        label: "主动推送到频道",
        category: "optional",
        description: "支持 AI 主动在频道播报构建结果、提醒或总结。",
        unlockSteps: "在「回复规则」中将发回方式切换为「独立主动发送」。",
      },
      {
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        description: "按频道自愿开启本地记录，帮助 AI 快速回顾最近讨论。",
        unlockSteps: "在「本机记录」打开开关即可记录。",
      },
      {
        key: "interaction.created",
        label: "原生按钮交互审批",
        category: "optional",
        description: "支持在 Discord 频道直接点击按钮批准或拒绝敏感操作，自带防重复点击保护。",
        unlockSteps: "关联 AI 对话后自动支持。",
      },
      {
        key: "discord.defer",
        label: "3 秒交互延迟确认 (Defer)",
        category: "platform",
        description: "当 AI 思考较慢时自动向 Discord 发送延迟确认，防止按钮点击超时失败。",
        unlockSteps: "关联 AI 对话后自动启用。",
      },
      {
        key: "reaction.add",
        label: "频道表情回应",
        category: "platform",
        description: "支持对频道消息添加表情回应，直观提示处理状态。",
        unlockSteps: "确认机器人在频道有 Add Reactions 权限并关联对话。",
      },
      {
        key: "discord.channel.info",
        label: "查询频道与子区状态",
        category: "platform",
        description: "实时查询当前频道或子线程的名称、父频道、慢速模式与归档状态。",
        unlockSteps: "接入机器人并关联对话后即可随时查询。",
      },
      {
        key: "discord.thread.create",
        label: "主动创建子线程 (Thread)",
        category: "platform",
        description: "在当前服务器频道或指定消息下新建独立子帖，自动分配三层空间路径。",
        unlockSteps: "确认机器人在频道具备 Create Public/Private Threads 权限。",
      },
      {
        key: "discord.message.edit",
        label: "编辑已发消息",
        category: "platform",
        description: "原地更新机器人发出的回复或长任务进度，不额外刷屏。",
        unlockSteps: "关联 AI 对话后即可对机器人消息调用。",
      },
      {
        key: "discord.message.delete",
        label: "撤回频道消息",
        category: "platform",
        description: "撤回机器人已发出的消息（拥有 Manage Messages 时也可按需清理）。",
        unlockSteps: "关联 AI 对话后即可调用。",
      },
      {
        key: "discord.commands.sync",
        label: "同步 Discord 原生斜杠命令",
        category: "platform",
        description: "将机器人支持的斜杠命令（Slash Commands）同步到服务器或全局，成员输入 / 即可呼出提示与快捷操作。",
        unlockSteps: "确认机器人在服务器拥有 applications.commands 权限并关联 AI 对话即可同步。",
      },
    ],
    promptExamples: [
      {
        id: "dc-history",
        title: "查频道里刚才聊了什么",
        subtitle: "快速梳理本机记录中的频道讨论要点",
        prompt: "帮我查一下这个群刚才聊了什么，把大家的结论和待处理问题整理一下。",
        category: "history",
      },
      {
        id: "dc-reopen",
        title: "帮这个频道重开新对话",
        subtitle: "切到全新独立记忆，旧对话完整保留",
        prompt: "帮这个群重开一个新对话，准备开始新一轮讨论。",
        category: "reopen",
      },
      {
        id: "dc-capabilities",
        title: "看看这个频道能用哪些能力",
        subtitle: "查看按钮交互、延迟确认与主动推送状态",
        prompt: "看看这个群现在能用哪些 Discord 能力，还有哪些开关没开？",
        category: "capabilities",
      },
      {
        id: "dc-share",
        title: "申请两个频道共享对话",
        subtitle: "发起本机审批，让两个频道共享上下文",
        prompt: "我想申请把这个群和另一个频道合并共享对话，请帮我发起本机审批。",
        category: "share",
      },
      {
        id: "dc-send",
        title: "发一条频道播报",
        subtitle: "整理要点并按 2000 字分段安全发送",
        prompt: "请把这次发布的变更摘要整理清楚，发到这个群里同步给大家。",
        category: "send",
      },
    ],
  },
  wechat: {
    displayName: "微信机器人",
    tagline: "扫码登录微信通道，在私聊或互动窗口内随时和助手对话",
    helpUrl: "https://open.weixin.qq.com/",
    helpLabel: "了解微信通道说明",
    supportsQrScan: true,
    quickstartSteps: [
      "点击切换至「旧版单会话通道」或使用微信扫码入口完成账号登录。",
      "回到这里确认机器人在线状态，设置好默认是否自动建会话。",
      "给微信机器人发一条消息，聊天就会自动出现在列表中，按需关联 AI 对话即可。",
    ],
    fields: [
      {
        key: "token",
        label: "登录凭证 / Token（扫码模式可留空）",
        placeholder: "若已通过扫码登录可留空",
        hint: "微信通道优先推荐直接扫码绑定，也可手动填入已有凭证。",
        required: false,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "wx-scan",
        title: "已完成微信扫码登录",
        detail: "若尚未扫码，请先通过「旧版单会话通道」的微信二维码完成登录授权。",
      },
    ],
    troubleshooting: [
      {
        symptom: "主动发消息被拦截或发送失败",
        cause: "微信对非互动窗口内的主动推送有时间限制。",
        fix: "建议在回复规则中使用「回复原处」，并在收到消息后及时回复。",
      },
    ],
    friendlyHint: "微信机器人默认推荐扫码登录，并优先使用原处回复模式以符合平台窗口限制。",
    capabilitiesSummary: ["支持微信扫码登录", "支持私聊与群聊回复", "默认安全白名单保护"],
    capabilityCatalog: [
      {
        key: "receive",
        label: "接收微信消息",
        category: "core",
        description: "扫码登录后自动接收微信私聊或群聊消息，新聊天默认进入安全白名单。",
        unlockSteps: "在「添加机器人」里扫码完成微信登录，再为聊天关联 AI 对话。",
      },
      {
        key: "reply",
        label: "互动窗口内原处回复",
        category: "core",
        description: "收到消息后在微信互动有效窗口内及时回复原处，符合平台规范。",
        unlockSteps: "保持回复规则中的发回方式为「回复原处」。",
      },
      {
        key: "send",
        label: "主动发消息（受窗口限制）",
        category: "optional",
        description: "微信对非互动窗口内的主动推送有严格限制，默认关闭以防触发拦截。",
        unlockSteps: "建议在收到消息后的互动窗口内通过「回复原处」及时回应。",
      },
      {
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        description: "按聊天单独开启本地缓存，方便回顾近期对话要点。",
        unlockSteps: "在「本机记录」打开开关即可记录。",
      },
      {
        key: "wechat.window",
        label: "微信互动窗口保护",
        category: "platform",
        description: "自动识别互动窗口状态，避免在窗口过期后盲目重试造成风控。",
        unlockSteps: "扫码登录并关联对话后自动生效。",
      },
    ],
    promptExamples: [
      {
        id: "wx-history",
        title: "查刚才聊了什么",
        subtitle: "整理本机记录里的近期对话要点",
        prompt: "帮我查一下这个群刚才聊了什么，整理成简短要点。",
        category: "history",
      },
      {
        id: "wx-reopen",
        title: "帮这个聊天重开新对话",
        subtitle: "切换到干净的新上下文，保留旧记录",
        prompt: "帮这个群重开一个新对话，以前的记录保留好。",
        category: "reopen",
      },
      {
        id: "wx-capabilities",
        title: "看看现在能用哪些能力",
        subtitle: "了解微信窗口限制与当前已开启的能力",
        prompt: "帮我看看这个群现在能用哪些能力，哪些受微信限制不能用？",
        category: "capabilities",
      },
      {
        id: "wx-share",
        title: "申请两个群共享对话",
        subtitle: "发起本机审批，安全合并两个群的上下文",
        prompt: "我想申请把这个群和另一个微信群合并共享对话，请帮我发起本机审批。",
        category: "share",
      },
    ],
  },
  github: {
    displayName: "GitHub 机器人",
    tagline: "填入 GitHub App ID、Installation ID 和 .pem 私钥路径，变身全能仓库协作者与维护者（Issue / PR 代码行评 / Discussions）",
    helpUrl: "https://github.com/settings/apps",
    helpLabel: "打开 GitHub Apps 设置页",
    supportsQrScan: false,
    quickstartSteps: [
      "打开 GitHub Settings → Developer settings → GitHub Apps 创建一个应用，记下顶部的 App ID，并点击「Generate a private key」下载 .pem 私钥文件到本地安全目录。",
      "在 Permissions & events 中将 Issues、Pull requests 设为 Read and write（如需合并 PR 请开启 Contents: Read and write；如需协作 Discussions 请开启 Discussions: Read and write），然后安装到目标仓库，地址栏末尾 .../installations/数字 就是 Installation ID。",
      "在下方填入 App ID、Installation ID、监听仓库（格式 owner/repo）和 .pem 私钥文件路径，先点「测试连接」验证，再点击保存。",
      "去目标仓库的任意 Issue、PR（包括代码行评）或 Discussion 下发表评论（例如 @机器人名 帮我审查这个 PR），该空间会自动出现在「我的机器人与群」里，独立隔离上下文。",
    ],
    fields: [
      {
        key: "appId",
        label: "App ID（应用编号）",
        placeholder: "例如 123456",
        hint: "在 GitHub App 设置页顶部 General → About 中可以看到这串数字编号。",
        required: true,
        secret: false,
      },
      {
        key: "installationId",
        label: "Installation ID（安装编号）",
        placeholder: "例如 98765432",
        hint: "把 App 安装到账号或组织后，查看安装页网址末尾 /installations/<数字> 即可找到。",
        required: true,
        secret: false,
      },
      {
        key: "repos",
        label: "监听仓库（owner/repo）",
        placeholder: "例如 octocat/hello-world（多个可用逗号分隔，留空自动发现已授权仓库）",
        hint: "格式为「用户名或组织名/仓库名」，只监听你指定的仓库，省配额更安全。",
        required: false,
        secret: false,
      },
      {
        key: "privateKeyPath",
        label: "私钥文件路径（.pem）",
        placeholder: "例如 C:\\keys\\penguin-world-bot.private-key.pem",
        hint: "填本机 .pem 私钥文件绝对路径，系统只在本机做 RS256 签名，绝不上传或明文回显私钥。",
        required: true,
        secret: false,
      },
      {
        key: "privateKeyPem",
        label: "或直接粘贴 PEM 私钥内容（可选）",
        placeholder: "-----BEGIN RSA PRIVATE KEY-----（与 .pem 路径二选一）",
        hint: "若不方便填路径，也可直接粘贴完整 PEM 内容，仅保存在本机 0600 隔离凭据库。",
        required: false,
        secret: true,
      },
    ],
    checklist: [
      {
        id: "gh-perms",
        title: "已开通 Issues、Pull requests 与可选维护者权限",
        detail: "在 GitHub App → Permissions & events 中，将 Issues 和 Pull requests 设为 Read and write；如需审批后合并 PR 请同时开启 Contents: Read and write，如需 Discussions 协作请开启 Discussions: Read and write。",
      },
      {
        id: "gh-install",
        title: "已把 App 安装到目标仓库",
        detail: "在 Install App 页面把应用安装到包含目标仓库的账号/组织，并勾选需要监听的仓库。",
      },
      {
        id: "gh-pem-safe",
        title: "已妥善保管 .pem 私钥文件（绝不提交到 Git）",
        detail: "确保 .pem 文件位于仓库外或已被 .gitignore 忽略，系统会自动在所有日志与状态中脱敏私钥和令牌。",
      },
    ],
    troubleshooting: [
      {
        symptom: "测试连接提示 GET /app 401 或签名失败",
        cause: "App ID 与 .pem 私钥不匹配、文件路径不存在，或本机系统时间偏差超过 1 分钟。",
        fix: "核对 App ID 与私钥是否来自同一个 GitHub App，确认 .pem 文件可读，并校准电脑系统时间。",
      },
      {
        symptom: "提示 Installation Token 换取失败或仓库 404/403",
        cause: "Installation ID 填错，或者该 GitHub App 还没有被授权访问指定的 owner/repo 仓库。",
        fix: "打开 GitHub Settings → Applications → Installed GitHub Apps 检查安装编号，并在 Repository access 中勾选目标仓库。",
      },
      {
        symptom: "在 Issue / PR 下评论后机器人没有反应",
        cause: "机器人刚启动时不会重放历史旧评论；或该空间尚未关联对话且默认规则为仅 @ 唤醒。",
        fix: "在 Issue / PR / Discussion 下发一条包含 @机器人slug 或 @penguin 的新评论，再到「我的机器人与群」确认已关联 AI 对话。",
      },
    ],
    friendlyHint: "使用 ETag 增量轮询（无新评论时 304 零配额消耗），支持 Issue、PR 代码行评与 Discussions 三类资源，并自动过滤机器人自回声！",
    capabilitiesSummary: [
      "监听 Issue、PR 评论、PR 代码行评与 Discussions",
      "支持读取 PR Diff、CI 检查与提交代码审查评审",
      "支持仓库维护治理：建单、开关状态、增删标签、指派与审批后合并 PR",
    ],
    capabilityCatalog: [
      {
        key: "receive",
        label: "监听 Issue / PR 代码行评 / Discussions",
        category: "core",
        description: "通过 ETag（304）增量轮询实时感知仓库 Issue、PR 评论、PR 代码行内评审以及 Discussions 新发言，自动过滤机器人自回声。",
        unlockSteps: "填好 GitHub App 凭据并配置监听仓库（owner/repo），再为目标空间关联 AI 对话。",
      },
      {
        key: "reply",
        label: "原处回复（含 PR 代码行内回复与 Discussion 回复）",
        category: "core",
        description: "AI 生成回复后精准发回原 Issue / PR 评论区、对应 PR 代码行评子串或 Discussion 讨论串，支持完整 Markdown。",
        unlockSteps: "确保 GitHub App 拥有对应读写权限，且回复规则为「回复原处」。",
      },
      {
        key: "send",
        label: "主动向指定 Issue / PR / Discussion 发送进展播报",
        category: "optional",
        description: "支持 AI 按你的指令主动发表排查总结、发布清单或代码评审进度。",
        unlockSteps: "在「回复规则」中开启允许 AI 按指令主动发送。",
      },
      {
        key: "history",
        label: "拉取远端完整讨论历史（含 PR 行评与 Discussions）",
        category: "optional",
        description: "直接从 GitHub REST/GraphQL API 按时间顺序读取主楼、评论、PR 代码行评或 Discussion 全量上下文。",
        unlockSteps: "接入 GitHub App 后自动支持，无需额外开启。",
      },
      {
        key: "local_history",
        label: "本机聊天记录",
        category: "optional",
        description: "按 Issue / PR / Discussion 自愿开启本机缓存，便于快速回溯讨论上下文。",
        unlockSteps: "在「本机记录」打开开关即可记录。",
      },
      {
        key: "github.issue.info",
        label: "查询 Issue / PR 详情与状态（只读）",
        category: "platform",
        description: "实时查询目标 Issue / PR 的标题、开关状态、是否 PR、标签列表、负责人与评论数。",
        unlockSteps: "关联 AI 对话后即可随时查询。",
      },
      {
        key: "github.pr.files",
        label: "读取 PR 代码改动与 Diff 补丁（只读）",
        category: "platform",
        description: "拉取 PR 改动文件清单、增删行数统计与安全截断后的 Diff 补丁，辅助深度代码审查。",
        unlockSteps: "确保 GitHub App 具备 Pull requests: Read 权限并关联对话即可调用。",
      },
      {
        key: "github.pr.checks",
        label: "查看 PR CI 检查与状态汇总（只读）",
        category: "platform",
        description: "汇总当前 PR 最新提交的 Check Runs 与 Commit Status，快速判断通过/失败/等待中的检查项。",
        unlockSteps: "确保 GitHub App 具备 Checks: Read 与 Commit statuses: Read 权限并关联对话。",
      },
      {
        key: "github.issue.create",
        label: "创建仓库新 Issue",
        category: "platform",
        description: "在目标仓库直接新建 Issue，支持指定标题、正文、初始标签与负责人，并返回标准空间路径。",
        unlockSteps: "确保 GitHub App 具备 Issues: Read and write 权限并关联对话即可调用。",
      },
      {
        key: "github.issue.state",
        label: "打开或关闭 Issue / PR",
        category: "platform",
        description: "修改 Issue 或 PR 的开关状态（open / closed），关闭 Issue 时支持标注 completed 或 not_planned。",
        unlockSteps: "确保 GitHub App 具备 Issues / Pull requests: Read and write 权限。",
      },
      {
        key: "github.label.add",
        label: "为 Issue / PR 添加标签",
        category: "platform",
        description: "自动给 Issue / PR 贴上分类标签（如 bug、enhancement、world-triaged），辅助团队分诊。",
        unlockSteps: "确保 GitHub App 具备 Issues: Read and write 权限并关联对话即可调用。",
      },
      {
        key: "github.label.remove",
        label: "移除 Issue / PR 标签",
        category: "platform",
        description: "按名称批量或单个移除过时标签，标签不存在时自动平滑跳过不报错。",
        unlockSteps: "确保 GitHub App 具备 Issues: Read and write 权限并关联对话即可调用。",
      },
      {
        key: "github.assignees.set",
        label: "设置或清空 Issue / PR 负责人",
        category: "platform",
        description: "为 Issue / PR 指派一位或多位仓库负责人，传空列表即可清空当前指派。",
        unlockSteps: "确保 GitHub App 具备 Issues: Read and write 权限并关联对话即可调用。",
      },
      {
        key: "github.pr.review",
        label: "提交 PR 代码审查评审",
        category: "platform",
        description: "以 COMMENT、APPROVE 或 REQUEST_CHANGES 正式提交 PR 代码评审意见，并支持附带行级评审建议。",
        unlockSteps: "确保 GitHub App 具备 Pull requests: Read and write 权限并关联对话。",
      },
      {
        key: "github.pr.reviewers.request",
        label: "邀请 PR 代码审查人",
        category: "platform",
        description: "为 PR 指派个人或团队代码审查人（reviewers / team_reviewers）。",
        unlockSteps: "确保 GitHub App 具备 Pull requests: Read and write 权限并关联对话。",
      },
      {
        key: "github.pr.merge",
        label: "合并 Pull Request（需审批 + Contents 写权限）",
        category: "platform",
        description: "支持以 squash / merge / rebase 方式合并 PR；属于高风险写操作，必须经过本机或 IM 审批确认，且自动识别权限缺失与分支冲突。",
        unlockSteps: "需先通过本机审批面板或 IM /confirm 确认，且 GitHub App 必须开通 Contents: Read and write 与 Pull requests: Read and write 权限。",
      },
      {
        key: "github.discussion.answer",
        label: "标记 Discussion 最佳答案",
        category: "platform",
        description: "在支持 Q&A 的 GitHub Discussion 中将指定评论标记为已采纳的最佳答案。",
        unlockSteps: "确认仓库已开启 Discussions 且 GitHub App 具备 Discussions: Read and write 权限。",
      },
      {
        key: "reaction.add",
        label: "GitHub 评论与 Issue 表情回应",
        category: "platform",
        description: "对普通评论、PR 代码行评或主楼贴上 👍(+1)、👀(eyes)、🚀(rocket)、❤️(heart) 等原生表情回应。",
        unlockSteps: "关联 AI 对话后即可自动或按指令贴表情回应。",
      },
    ],
    promptExamples: [
      {
        id: "gh-pr-review",
        title: "审查这个 PR 的代码改动并给出建议",
        subtitle: "读取 PR Diff 与 CI 检查状态，提出结构化评审意见",
        prompt: "帮我审查这个 PR 的代码改动并给出建议，顺便查一下 CI 检查项有没有失败。",
        category: "action",
      },
      {
        id: "gh-maintainer-governance",
        title: "仓库维护分诊与治理操作",
        subtitle: "新建/关闭 Issue、增删标签、指派负责人或申请审批合并 PR",
        prompt: "帮我处理这个仓库的维护分诊：给当前 Issue 移除待确认标签、指派负责人；如果 PR 检查全部通过，帮我发起本机审批准备合并。",
        category: "action",
      },
      {
        id: "gh-history",
        title: "总结这个 Issue / PR 的全部讨论",
        subtitle: "拉取远端主楼、评论与 PR 代码行评并提炼结论",
        prompt: "帮我拉取并总结这个群对应的 GitHub Issue/PR 到目前为止的所有讨论要点和待办项。",
        category: "history",
      },
      {
        id: "gh-info",
        title: "查看当前 Issue / PR 状态与标签",
        subtitle: "查询标题、负责人、是否 PR 以及现有标签",
        prompt: "帮我查一下这个群对应的 Issue/PR 详情，看看目前是什么状态、打了哪些标签、有没有负责人。",
        category: "capabilities",
      },
      {
        id: "gh-label",
        title: "给 Issue 贴标签并点个赞",
        subtitle: "添加分类标签并给评论贴上 👍(+1) 表情回应",
        prompt: "请给这个 Issue 加上 world-triaged 标签，并对最新评论点一个 👍 表情回应。",
        category: "send",
      },
      {
        id: "gh-reopen",
        title: "为这个空间重开新对话",
        subtitle: "切到全新独立上下文，保留历史记录",
        prompt: "帮这个群重开一个新的独立 AI 对话，之前的讨论记录留着别删。",
        category: "reopen",
      },
    ],
  },
};

export const BUILTIN_PLATFORM_MANIFESTS: Readonly<Record<string, WorldPlatformManifest>> = {
  qq: {
    platform: "qq",
    adapter: "qq-receiver",
    readOnly: false,
    supportedResources: [
      { kind: "private", maxDepth: 1 },
      { kind: "group", maxDepth: 1 },
    ],
    supportedEvents: [
      {
        type: "message.created",
        versions: [1],
        optionalFields: ["parts", "media"],
        matchFilters: ["mention", "message"],
      },
    ],
    requiredActions: ["reply"],
    optionalActions: ["media.read"],
    platformSpecificActions: ["qq.group.state"],
    dynamicConditions: {
      reply: "被动回复需在平台原消息时间窗口内完成",
      send: "QQ 群聊受平台主动推送窗口限制，默认需原处回复",
    },
    setupGuide: PLATFORM_SETUP_GUIDES.qq,
  },
  feishu: {
    platform: "feishu",
    adapter: "feishu-receiver",
    readOnly: false,
    supportedResources: [
      { kind: "private", maxDepth: 1 },
      { kind: "group", maxDepth: 2, segmentKinds: ["thread", "topic"] },
    ],
    supportedEvents: [
      {
        type: "message.created",
        versions: [1, 2],
        optionalFields: ["parts", "media"],
        matchFilters: ["mention", "message"],
      },
      {
        type: "interaction.created",
        versions: [2],
        optionalFields: ["viewVersion", "approvalId"],
        matchFilters: ["interaction"],
      },
    ],
    requiredActions: ["reply"],
    optionalActions: ["send", "history", "media.read"],
    platformSpecificActions: ["reaction.add", "feishu.card.update"],
    dynamicConditions: {
      reply: "支持原处话题回复与 Markdown 卡片",
      send: "支持群内与私聊主动发送",
    },
    setupGuide: PLATFORM_SETUP_GUIDES.feishu,
  },
  telegram: {
    platform: "telegram",
    adapter: "telegram-receiver",
    readOnly: false,
    supportedResources: [
      { kind: "private", maxDepth: 1 },
      { kind: "group", maxDepth: 2, segmentKinds: ["topic", "thread"] },
    ],
    supportedEvents: [
      {
        type: "message.created",
        versions: [1, 2],
        optionalFields: ["parts", "media"],
        matchFilters: ["mention", "message"],
      },
      {
        type: "interaction.created",
        versions: [2],
        optionalFields: ["viewVersion", "approvalId"],
        matchFilters: ["interaction"],
      },
    ],
    requiredActions: ["reply"],
    optionalActions: ["send", "history", "media.read"],
    platformSpecificActions: [
      "reaction.add",
      "telegram.callback.answer",
      "telegram.chat.info",
      "telegram.topic.create",
      "telegram.message.edit",
      "telegram.message.delete",
    ],
    dynamicConditions: {
      observe: "群聊全量观察需在 @BotFather 关闭隐私模式（/setprivacy → Disable）",
    },
    setupGuide: PLATFORM_SETUP_GUIDES.telegram,
  },
  discord: {
    platform: "discord",
    adapter: "discord-receiver",
    readOnly: false,
    supportedResources: [
      { kind: "private", maxDepth: 1 },
      { kind: "group", maxDepth: 2, segmentKinds: ["thread", "topic"] },
    ],
    supportedEvents: [
      {
        type: "message.created",
        versions: [1, 2],
        optionalFields: ["parts", "media"],
        matchFilters: ["mention", "message"],
      },
      {
        type: "interaction.created",
        versions: [2],
        optionalFields: ["viewVersion", "approvalId"],
        matchFilters: ["interaction"],
      },
    ],
    requiredActions: ["reply"],
    optionalActions: ["send", "history", "media.read"],
    platformSpecificActions: [
      "reaction.add",
      "discord.defer",
      "discord.channel.info",
      "discord.thread.create",
      "discord.message.edit",
      "discord.message.delete",
      "discord.commands.sync",
    ],
    dynamicConditions: {
      observe: "群聊全量观察需开启 Message Content Intent",
      "interaction.ack": "Discord 交互令牌需在 15 分钟内完成响应",
    },
    setupGuide: PLATFORM_SETUP_GUIDES.discord,
  },
  wechat: {
    platform: "wechat",
    adapter: "wechat-connector",
    readOnly: false,
    supportedResources: [
      { kind: "private", maxDepth: 1 },
      { kind: "group", maxDepth: 1 },
    ],
    supportedEvents: [
      {
        type: "message.created",
        versions: [1],
        optionalFields: ["media"],
        matchFilters: ["mention", "message"],
      },
    ],
    requiredActions: ["reply"],
    optionalActions: [],
    platformSpecificActions: [],
    dynamicConditions: {
      send: "微信受互动窗口限制，主动消息可能被拦截",
    },
    setupGuide: PLATFORM_SETUP_GUIDES.wechat,
  },
  github: {
    platform: "github",
    adapter: "github-app-poller",
    readOnly: false,
    supportedResources: [
      { kind: "repo", maxDepth: 2, segmentKinds: ["issue", "pr", "discussion"] },
    ],
    supportedEvents: [
      {
        type: "message.created",
        versions: [1, 2],
        optionalFields: ["parts", "media"],
        matchFilters: ["mention", "message"],
      },
    ],
    requiredActions: ["reply"],
    optionalActions: ["send", "history"],
    platformSpecificActions: [
      "github.issue.info",
      "github.pr.files",
      "github.pr.checks",
      "github.issue.create",
      "github.issue.state",
      "github.label.add",
      "github.label.remove",
      "github.assignees.set",
      "github.pr.review",
      "github.pr.reviewers.request",
      "github.pr.merge",
      "github.discussion.answer",
      "reaction.add",
    ],
    dynamicConditions: {
      reply: "支持 Issue / PR 评论、PR 代码行内回复与 Discussions GraphQL 评论，已内置防机器人自回声保护",
      send: "支持向目标 Issue / PR / Discussion 主动发表评论，并采用 ETag（304）增量轮询节省 API 配额",
      "github.pr.merge": "合并 PR 需经过本机或 IM 审批确认，且 GitHub App 须开通 Contents: Read and write + Pull requests: Read and write 权限",
    },
    setupGuide: PLATFORM_SETUP_GUIDES.github,
  },
  board: {
    platform: "board",
    adapter: "board-readonly",
    readOnly: true,
    supportedResources: [{ kind: "board", maxDepth: 2, segmentKinds: ["card", "column"] }],
    supportedEvents: [
      {
        type: "message.created",
        versions: [2],
        optionalFields: ["parts"],
        matchFilters: ["message"],
      },
    ],
    requiredActions: [],
    optionalActions: ["history"],
    platformSpecificActions: [],
    dynamicConditions: {
      reply: "只读看板适配器不包含任何写回动作",
    },
  },
};

export const PENGUIN_IM_CONSUMER_MANIFEST: WorldConsumerManifest = {
  consumer: "penguin-im",
  accepts: [
    {
      kind: "private",
      segments: null,
      eventType: "message.created",
      versions: [1],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "private",
      segments: ["topic", "*"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "group",
      segments: null,
      eventType: "message.created",
      versions: [1],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "group",
      segments: ["thread", "*"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "group",
      segments: ["topic", "*"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "private",
      segments: null,
      eventType: "interaction.created",
      versions: [2],
      fields: ["interactionId", "approvalId", "decision", "viewVersion", "action", "value", "sender"],
    },
    {
      kind: "group",
      segments: null,
      eventType: "interaction.created",
      versions: [2],
      fields: ["interactionId", "approvalId", "decision", "viewVersion", "action", "value", "sender"],
    },
    {
      kind: "group",
      segments: ["thread", "*"],
      eventType: "interaction.created",
      versions: [2],
      fields: ["interactionId", "approvalId", "decision", "viewVersion", "action", "value", "sender"],
    },
    {
      kind: "group",
      segments: ["topic", "*"],
      eventType: "interaction.created",
      versions: [2],
      fields: ["interactionId", "approvalId", "decision", "viewVersion", "action", "value", "sender"],
    },
    {
      kind: "repo",
      segments: null,
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "repo",
      segments: ["issue", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "repo",
      segments: ["pr", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
    {
      kind: "repo",
      segments: ["discussion", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender", "parts", "media"],
    },
  ],
  supportsInteractions: true,
  supportsParts: true,
};

export const PENGUIN_TEXT_ONLY_CONSUMER_MANIFEST: WorldConsumerManifest = {
  consumer: "penguin-im-text-only",
  accepts: [
    {
      kind: "private",
      segments: null,
      eventType: "message.created",
      versions: [1],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "group",
      segments: null,
      eventType: "message.created",
      versions: [1],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "group",
      segments: ["thread", "*"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "group",
      segments: ["topic", "*"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "repo",
      segments: null,
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "repo",
      segments: ["issue", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "repo",
      segments: ["pr", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender"],
    },
    {
      kind: "repo",
      segments: ["discussion", "*"],
      eventType: "message.created",
      versions: [1, 2],
      fields: ["text", "mentioned", "sender"],
    },
  ],
  supportsInteractions: false,
  supportsParts: false,
};

export const BOARD_AUDIT_CONSUMER_MANIFEST: WorldConsumerManifest = {
  consumer: "board-audit",
  accepts: [
    {
      kind: "board",
      segments: null,
      eventType: "message.created",
      versions: [2],
      fields: ["text", "sender", "parts"],
    },
    {
      kind: "board",
      segments: ["**"],
      eventType: "message.created",
      versions: [2],
      fields: ["text", "sender", "parts"],
    },
  ],
  supportsInteractions: false,
  supportsParts: true,
};

export function getConsumerManifest(name?: string): WorldConsumerManifest {
  if (name === "board-audit") return BOARD_AUDIT_CONSUMER_MANIFEST;
  if (name === "penguin-im-text-only") return PENGUIN_TEXT_ONLY_CONSUMER_MANIFEST;
  return PENGUIN_IM_CONSUMER_MANIFEST;
}

export function getPlatformManifest(
  platform: string,
  worldMod?: WorldImCapabilitiesHooks | null,
): WorldPlatformManifest {
  try {
    const fromGetter = worldMod?.getManifest?.(platform);
    if (fromGetter && typeof fromGetter === "object") return fromGetter;
    const fromMap = worldMod?.manifests?.[platform];
    if (fromMap && typeof fromMap === "object") return fromMap;
  } catch {
    // Fall back to built-in manifest table cleanly.
  }
  return (
    BUILTIN_PLATFORM_MANIFESTS[platform] ?? {
      platform,
      adapter: `${platform}-custom`,
      readOnly: false,
      supportedResources: [
        { kind: "private", maxDepth: 1 },
        { kind: "group", maxDepth: 1 },
      ],
      supportedEvents: [{ type: "message.created", versions: [1] }],
      requiredActions: ["reply"],
      optionalActions: [],
      platformSpecificActions: [],
    }
  );
}

function isValidSetupGuide(raw: unknown): raw is WorldPlatformSetupGuide {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const g = raw as Record<string, unknown>;
  return (
    typeof g.displayName === "string" &&
    g.displayName.trim() !== "" &&
    typeof g.tagline === "string" &&
    Array.isArray(g.quickstartSteps) &&
    Array.isArray(g.fields) &&
    Array.isArray(g.checklist) &&
    Array.isArray(g.troubleshooting) &&
    typeof g.friendlyHint === "string" &&
    Array.isArray(g.capabilitiesSummary)
  );
}

function isValidCapabilityCatalog(raw: unknown): raw is WorldCapabilityCatalogItem[] {
  if (!Array.isArray(raw) || raw.length === 0) return false;
  return raw.every(
    (item) =>
      item !== null &&
      typeof item === "object" &&
      typeof (item as Record<string, unknown>).key === "string" &&
      typeof (item as Record<string, unknown>).label === "string" &&
      typeof (item as Record<string, unknown>).description === "string" &&
      ((item as Record<string, unknown>).category === "core" ||
        (item as Record<string, unknown>).category === "optional" ||
        (item as Record<string, unknown>).category === "platform"),
  );
}

function isValidPromptExamples(raw: unknown): raw is WorldPromptExample[] {
  if (!Array.isArray(raw) || raw.length === 0) return false;
  return raw.every(
    (item) =>
      item !== null &&
      typeof item === "object" &&
      typeof (item as Record<string, unknown>).id === "string" &&
      typeof (item as Record<string, unknown>).title === "string" &&
      typeof (item as Record<string, unknown>).subtitle === "string" &&
      typeof (item as Record<string, unknown>).prompt === "string" &&
      ((item as Record<string, unknown>).category === "history" ||
        (item as Record<string, unknown>).category === "reopen" ||
        (item as Record<string, unknown>).category === "share" ||
        (item as Record<string, unknown>).category === "capabilities" ||
        (item as Record<string, unknown>).category === "send" ||
        (item as Record<string, unknown>).category === "binding" ||
        (item as Record<string, unknown>).category === "action"),
  );
}

/**
 * Returns plain-Chinese setup guides for all platforms, preferring loaded `world-im`
 * manifest `setupGuide` entries (including `capabilityCatalog` & `promptExamples`) when available
 * and falling back to built-in guides cleanly.
 */
export function getSetupGuides(
  worldMod?: WorldImCapabilitiesHooks | null,
): Record<WorldPlatform, WorldPlatformSetupGuide> {
  const result = {} as Record<WorldPlatform, WorldPlatformSetupGuide>;
  for (const platform of WORLD_PLATFORMS) {
    let fromManifest: WorldPlatformSetupGuide | undefined;
    let externalCatalog: WorldCapabilityCatalogItem[] | undefined;
    let externalPrompts: WorldPromptExample[] | undefined;
    try {
      const candidate =
        worldMod?.getManifest?.(platform)?.setupGuide ??
        worldMod?.manifests?.[platform]?.setupGuide;
      if (isValidSetupGuide(candidate)) {
        fromManifest = candidate;
      }
      const rawCat = candidate?.capabilityCatalog ?? worldMod?.getCapabilityCatalog?.(platform);
      if (isValidCapabilityCatalog(rawCat)) {
        externalCatalog = rawCat;
      }
      const rawPrompts = candidate?.promptExamples ?? worldMod?.getPromptExamples?.(platform);
      if (isValidPromptExamples(rawPrompts)) {
        externalPrompts = rawPrompts;
      }
    } catch {
      // Fall back to built-in setup guide.
    }
    const fallback = PLATFORM_SETUP_GUIDES[platform];
    const capabilityCatalog = externalCatalog ?? fallback.capabilityCatalog;
    const promptExamples = externalPrompts ?? fallback.promptExamples;
    result[platform] = fromManifest
      ? {
          ...fallback,
          ...fromManifest,
          quickstartSteps:
            fromManifest.quickstartSteps.length > 0
              ? fromManifest.quickstartSteps
              : fallback.quickstartSteps,
          fields: fromManifest.fields.length > 0 ? fromManifest.fields : fallback.fields,
          checklist:
            fromManifest.checklist.length > 0 ? fromManifest.checklist : fallback.checklist,
          troubleshooting:
            fromManifest.troubleshooting.length > 0
              ? fromManifest.troubleshooting
              : fallback.troubleshooting,
          capabilitiesSummary:
            fromManifest.capabilitiesSummary.length > 0
              ? fromManifest.capabilitiesSummary
              : fallback.capabilitiesSummary,
          ...(capabilityCatalog ? { capabilityCatalog } : {}),
          ...(promptExamples ? { promptExamples } : {}),
        }
      : {
          ...fallback,
          ...(capabilityCatalog ? { capabilityCatalog } : {}),
          ...(promptExamples ? { promptExamples } : {}),
        };
  }
  return result;
}

/**
 * Returns 4–6 natural-language prompt examples tailored to the platform and optional chatLabel.
 * Prefers loaded `world-im` manifest examples when available.
 */
export function getScopePromptExamples(
  platform: WorldPlatform,
  chatLabel?: string,
  worldMod?: WorldImCapabilitiesHooks | null,
): WorldPromptExample[] {
  const guide = getSetupGuides(worldMod)[platform];
  const base = guide.promptExamples ?? PLATFORM_SETUP_GUIDES[platform].promptExamples ?? [];
  const trimmed = chatLabel?.trim();
  const shouldPersonalize =
    Boolean(trimmed) &&
    trimmed !== "群聊" &&
    trimmed !== "私聊" &&
    trimmed !== "这个群";

  return base.map((item) => ({
    ...item,
    prompt: shouldPersonalize
      ? item.prompt.replace(/这个群/g, `「${trimmed}」`)
      : item.prompt,
  }));
}
