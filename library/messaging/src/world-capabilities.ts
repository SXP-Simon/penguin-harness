/**
 * Declarative Platform & Consumer Manifests, Compatibility Evaluation, and
 * Side-Effect-Free Routing & Capability Explain (Round 3 Contracts 1–3).
 *
 * Uses `world-im`'s exported `manifests` / `getManifest` / `checkCompatibility` when loaded,
 * with a complete built-in fallback mirroring Contracts 1 & 2 so server routes and unit tests
 * run deterministically even without the sibling `world-im` package on disk.
 */
import type {
  WorldAccountRecord,
  WorldBackMode,
  WorldBindingRecord,
  WorldCompatibilityResult,
  WorldConsumerManifest,
  WorldDeliveryState,
  WorldExplainAction,
  WorldExplainMatch,
  WorldExplainPreset,
  WorldExplainRequest,
  WorldExplainResponse,
  WorldMessagePart,
  WorldOnMode,
  WorldPlatform,
  WorldPlatformManifest,
} from "./world-vocabulary.js";

export interface WorldImCapabilitiesHooks {
  manifests?: Record<string, WorldPlatformManifest>;
  getManifest?: (platform: string) => WorldPlatformManifest | null | undefined;
  checkCompatibility?: (
    platformManifest: WorldPlatformManifest,
    consumerManifest: WorldConsumerManifest,
    bindingSpec: Record<string, unknown>,
  ) => WorldCompatibilityResult | null | undefined;
}

export const DELIVERY_STATE_LABELS: Readonly<Record<WorldDeliveryState, string>> = {
  waiting: "等待投递",
  running_deferred: "后台运行·延迟投递",
  delivered: "已送达",
  reply_expired: "回复已过期",
  blocked_target_changed: "目标变更已拦截",
  uncertain: "结果待确认",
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
    platformSpecificActions: ["reaction.add", "telegram.callback.answer"],
    dynamicConditions: {
      observe: "群聊全量观察需在 @BotFather 关闭隐私模式（/setprivacy → Disable）",
    },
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
    platformSpecificActions: ["reaction.add", "discord.defer"],
    dynamicConditions: {
      observe: "群聊全量观察需开启 Message Content Intent",
      "interaction.ack": "Discord 交互令牌需在 15 分钟内完成响应",
    },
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

export interface BindingCompatibilityInput {
  platform: string;
  scopeKey?: string;
  chatKind?: string;
  resourceKind?: string;
  topicLabel?: string;
  on?: WorldOnMode;
  observe?: boolean;
  back?: WorldBackMode;
  eventType?: string;
  eventVersion?: number;
  requiredFields?: string[];
  hasParts?: boolean;
  consumer?: string;
}

/** Infers the resource kind from explicit fields or scopeKey segments (e.g. `board/b1/board/k1`). */
export function inferResourceKind(input: {
  resourceKind?: string;
  chatKind?: string;
  scopeKey?: string;
  platform?: string;
}): string {
  if (input.resourceKind && input.resourceKind.trim() !== "") {
    return input.resourceKind.trim().toLowerCase();
  }
  if (input.scopeKey) {
    const seg = input.scopeKey.split("/")[2]?.trim().toLowerCase();
    if (seg === "board" || seg === "video" || seg === "post" || seg === "resource") {
      return seg;
    }
    if (seg === "private" || seg === "dm") return "private";
    if (seg === "group") return "group";
  }
  if (input.platform === "board") return "board";
  if (input.chatKind && input.chatKind.trim() !== "") {
    return input.chatKind.trim().toLowerCase();
  }
  return "group";
}

function defaultReplyTtlMs(platform: string, eventType: string): number {
  if (eventType === "interaction.created") {
    return platform === "discord" ? 15 * 60_000 : 5 * 60_000;
  }
  if (platform === "qq") return 5 * 60_000;
  if (platform === "wechat") return 10 * 60_000;
  return 60 * 60_000;
}

/**
 * Evaluates Platform & Consumer compatibility for a binding or simulated event.
 * Integrates `world-im.checkCompatibility` when loaded and layers Penguin IM binding semantics.
 */
export function checkBindingCompatibility(
  input: BindingCompatibilityInput,
  worldMod?: WorldImCapabilitiesHooks | null,
): WorldCompatibilityResult {
  const platformManifest = getPlatformManifest(input.platform, worldMod);
  const consumerManifest = getConsumerManifest(input.consumer);
  const kind = inferResourceKind(input);
  const eventType = input.eventType ?? "message.created";
  const hasTopic = Boolean(
    input.topicLabel ||
      (input.scopeKey && (input.scopeKey.includes("/topic/") || input.scopeKey.includes("/thread/"))),
  );
  const segments: string[] | null = (() => {
    if (!hasTopic) return null;
    const scopeParts = input.scopeKey?.split("/") ?? [];
    const segKind =
      scopeParts[4] === "thread" || scopeParts[4] === "topic"
        ? scopeParts[4]
        : input.platform === "telegram"
          ? "topic"
          : "thread";
    const segId = scopeParts[5] || "1";
    // Use platform-declared segment kind when available (e.g. discord/feishu use 'thread', telegram uses 'topic').
    const pKindRule = platformManifest.supportedResources.find((r) => r.kind === kind);
    const preferredKind =
      pKindRule?.segmentKinds && pKindRule.segmentKinds.length > 0 && !pKindRule.segmentKinds.includes(segKind)
        ? pKindRule.segmentKinds[0]!
        : segKind;
    return [preferredKind, segId];
  })();
  const eventVersion =
    input.eventVersion ?? (eventType === "interaction.created" || hasTopic || kind === "board" ? 2 : 1);
  const requiredFields = Array.isArray(input.requiredFields)
    ? input.requiredFields.filter((f): f is string => typeof f === "string" && f.trim() !== "")
    : [];

  const warnings: string[] = [];
  const missingFields: string[] = [];

  // 1. Optional delegation to loaded `world-im` checkCompatibility if exported.
  if (typeof worldMod?.checkCompatibility === "function") {
    try {
      const external = worldMod.checkCompatibility(platformManifest, consumerManifest, {
        kind,
        ...(segments ? { segments } : {}),
        eventType,
        version: eventVersion,
        requiredFields,
        hasParts: Boolean(input.hasParts),
        back: input.back ?? "reply",
        on: input.on ?? "mention",
      });
      if (external && typeof external === "object" && external.status === "incompatible") {
        // Allow flat-only platform topic degradation (warning) rather than hard failure when user sets topicLabel on flat platform
        const isSoftTopicFlatten =
          external.code === "platform_unsupported_segments" &&
          hasTopic &&
          kind === "group";
        if (!isSoftTopicFlatten) {
          return {
            status: "incompatible",
            code: external.code || "incompatible",
            reason: external.reason || "平台与消费者契约不兼容。",
            warnings: Array.isArray(external.warnings) ? external.warnings : [],
            ...(Array.isArray(external.missingFields) && external.missingFields.length > 0
              ? { missingFields: external.missingFields }
              : {}),
          };
        }
      }
      if (external?.warnings?.length) {
        for (const w of external.warnings) {
          if (!warnings.includes(w)) warnings.push(w);
        }
      }
    } catch {
      // Fall through cleanly to built-in compatibility engine.
    }
  }

  // 2. Validate resource kind against both consumer and platform manifests.
  const consumerKindRules = consumerManifest.accepts.filter(
    (r) => r.kind === "*" || r.kind === kind,
  );
  if (consumerKindRules.length === 0) {
    return {
      status: "incompatible",
      code: "invalid_kind",
      reason: `消费者「${consumerManifest.consumer}」不支持资源类型「${kind}」（仅支持私聊/群聊消息空间），无法挂载。`,
      warnings,
      missingFields,
    };
  }

  const platformKindRule = platformManifest.supportedResources.find((r) => r.kind === kind);
  if (!platformKindRule) {
    return {
      status: "incompatible",
      code: "invalid_kind",
      reason: `平台适配器「${platformManifest.platform}」未声明支持资源类型「${kind}」。`,
      warnings,
      missingFields,
    };
  }

  // 3. Validate event type & version support on platform and consumer.
  const platformEvent = platformManifest.supportedEvents.find((e) => e.type === eventType);
  if (!platformEvent) {
    return {
      status: "incompatible",
      code: "unsupported_event",
      reason: `平台「${platformManifest.platform}」不支持事件类型「${eventType}」。`,
      warnings,
      missingFields,
    };
  }

  const consumerEventRule =
    consumerKindRules.find(
      (r) =>
        r.eventType === eventType &&
        (Array.isArray(r.versions) ? r.versions.includes(eventVersion) : true),
    ) ?? consumerKindRules.find((r) => r.eventType === eventType);
  if (!consumerEventRule || (eventType === "interaction.created" && consumerManifest.supportsInteractions === false)) {
    return {
      status: "incompatible",
      code: "unsupported_event",
      reason: `消费者「${consumerManifest.consumer}」不支持事件类型「${eventType}」。`,
      warnings,
      missingFields,
    };
  }

  if (!consumerEventRule.versions.includes(eventVersion)) {
    return {
      status: "incompatible",
      code: "unsupported_version",
      reason: `消费者「${consumerManifest.consumer}」不支持事件「${eventType}」v${eventVersion}。`,
      warnings,
      missingFields,
    };
  }

  // 4. Read-only platform cannot accept write/reply back modes.
  const backMode = input.back ?? "reply";
  if (platformManifest.readOnly && backMode !== "off") {
    return {
      status: "incompatible",
      code: "readonly_platform",
      reason: `平台「${platformManifest.platform}」为只读适配器（无写动作），仅支持「不自动发 (back=off)」。`,
      warnings,
      missingFields,
    };
  }

  // 5. Required fields contract check (hard reject when binding requires a field consumer/platform lacks).
  const consumerFields = new Set(consumerEventRule.fields ?? ["text", "mentioned", "sender"]);
  const platformProvidedFields = new Set<string>([
    "text",
    "mentioned",
    "sender",
    ...(eventType === "interaction.created" ? ["interactionId", "approvalId", "decision", "viewVersion"] : []),
    ...(platformEvent.optionalFields ?? []),
  ]);
  for (const field of requiredFields) {
    if (!consumerFields.has(field) || !platformProvidedFields.has(field)) {
      missingFields.push(field);
    }
  }
  if (missingFields.length > 0) {
    return {
      status: "incompatible",
      code: "missing_required_field",
      reason: `绑定规则依赖必填字段（${missingFields.join("、")}），但当前平台或消费者无法提供。`,
      warnings,
      missingFields,
    };
  }

  // 6. Soft degradation checks (allowed with visible Chinese warnings!).
  let degradedCode = "ok";

  if (input.hasParts && consumerManifest.supportsParts === false) {
    degradedCode = "parts_dropped";
    warnings.push("消费者仅解析纯文本正文，消息链中的结构化分段（parts）将被降级忽略。");
  }

  if (hasTopic && platformKindRule.maxDepth < 2) {
    degradedCode = degradedCode === "ok" ? "topic_flattened" : degradedCode;
    warnings.push(`平台「${platformManifest.platform}」资源层级为扁平结构，子话题信息将按普通群聊兼容处理。`);
  }

  if (input.platform === "qq" && kind === "group" && backMode === "send") {
    degradedCode = degradedCode === "ok" ? "qq_proactive_limited" : degradedCode;
    warnings.push("QQ 群聊受平台主动推送窗口限制，建议优先使用「回复原处 (reply)」并在时间窗口内响应。");
  }

  if (input.platform === "wechat" && backMode === "send") {
    degradedCode = degradedCode === "ok" ? "wechat_proactive_limited" : degradedCode;
    warnings.push("微信受互动窗口限制，独立主动发送可能被平台拦截，建议优先使用回复模式。");
  }

  if (kind === "group" && (input.on === "all" || input.observe)) {
    if (input.platform === "qq") {
      degradedCode = degradedCode === "ok" ? "qq_mention_only" : degradedCode;
      warnings.push("QQ 群聊默认仅推送 @ 消息，全量观察需确认平台已开通对应权限。");
    } else if (input.platform === "telegram") {
      degradedCode = degradedCode === "ok" ? "telegram_privacy_hint" : degradedCode;
      warnings.push("Telegram 群聊全量接收需在 @BotFather 关闭群组隐私模式（/setprivacy → Disable）。");
    } else if (input.platform === "discord") {
      degradedCode = degradedCode === "ok" ? "discord_intent_hint" : degradedCode;
      warnings.push("Discord 频道全量接收需确保已在开发者后台开启 Message Content Intent。");
    }
  }

  if (warnings.length > 0) {
    return {
      status: "degraded",
      code: degradedCode,
      reason: warnings[0]!,
      warnings,
      missingFields: [],
    };
  }

  return {
    status: "compatible",
    code: "ok",
    reason: "平台能力与消费者契约完全兼容。",
    warnings: [],
    missingFields: [],
  };
}

interface ResolvedScenario {
  platform: string;
  kind: string;
  eventType: "message.created" | "interaction.created";
  version: number;
  mentioned: boolean;
  text: string;
  parts: WorldMessagePart[];
  topicLabel?: string;
  interactionId?: string;
  action?: string;
}

function resolveExplainScenario(
  req: WorldExplainRequest,
  targetBinding?: WorldBindingRecord,
): ResolvedScenario {
  const preset: WorldExplainPreset | undefined = req.preset;
  const fallbackPlatform = req.platform ?? targetBinding?.platform ?? "discord";
  const fallbackKind = req.chatKind ?? targetBinding?.chatKind ?? "group";
  const fallbackTopic = req.topicLabel ?? targetBinding?.topicLabel;

  if (preset === "plain_group") {
    return {
      platform: fallbackPlatform,
      kind: "group",
      eventType: "message.created",
      version: fallbackTopic ? 2 : 1,
      mentioned: req.mentioned ?? false,
      text: req.text?.trim() || "大家好，今天版本准备得怎么样？",
      parts: req.parts ?? [],
      ...(fallbackTopic ? { topicLabel: fallbackTopic } : {}),
    };
  }
  if (preset === "mention_group") {
    return {
      platform: fallbackPlatform,
      kind: "group",
      eventType: "message.created",
      version: fallbackTopic ? 2 : 1,
      mentioned: req.mentioned ?? true,
      text: req.text?.trim() || "请帮我汇总今天的发布进展",
      parts: req.parts ?? [],
      ...(fallbackTopic ? { topicLabel: fallbackTopic } : {}),
    };
  }
  if (preset === "rich_parts") {
    const text = req.text?.trim() || "请核对发版清单并通知测试群";
    const parts: WorldMessagePart[] =
      req.parts && req.parts.length > 0
        ? req.parts
        : [
            { type: "mention", target: "bot" },
            { type: "text", text },
          ];
    return {
      platform: fallbackPlatform,
      kind: "group",
      eventType: "message.created",
      version: fallbackTopic ? 2 : 1,
      mentioned: req.mentioned ?? true,
      text,
      parts,
      ...(fallbackTopic ? { topicLabel: fallbackTopic } : {}),
    };
  }
  if (preset === "channel_button") {
    return {
      platform: fallbackPlatform,
      kind: "group",
      eventType: "interaction.created",
      version: 2,
      mentioned: true,
      text: req.text?.trim() || "点击交互按钮：批准执行",
      parts: req.parts ?? [],
      interactionId: req.interactionId ?? "int_preview_channel_btn",
      action: req.action ?? "button.confirm",
    };
  }
  if (preset === "topic_button") {
    return {
      platform: fallbackPlatform,
      kind: "group",
      eventType: "interaction.created",
      version: 2,
      mentioned: true,
      text: req.text?.trim() || "话题内点击交互按钮：批准执行",
      parts: req.parts ?? [],
      topicLabel: fallbackTopic || "发布话题",
      interactionId: req.interactionId ?? "int_preview_topic_btn",
      action: req.action ?? "button.confirm",
    };
  }
  if (preset === "board_event") {
    return {
      platform: "board",
      kind: "board",
      eventType: "message.created",
      version: 2,
      mentioned: false,
      text: req.text?.trim() || "看板卡片 #42 状态变更为已发布",
      parts: req.parts ?? [],
    };
  }

  const eventType = req.eventType ?? "message.created";
  const parts = Array.isArray(req.parts) ? req.parts : [];
  const kind = inferResourceKind({
    chatKind: fallbackKind,
    scopeKey: req.scopeKey,
    platform: fallbackPlatform,
  });
  const version =
    req.eventVersion ?? (eventType === "interaction.created" || fallbackTopic || kind === "board" ? 2 : 1);

  return {
    platform: fallbackPlatform,
    kind,
    eventType,
    version,
    mentioned: req.mentioned ?? (kind === "private" || eventType === "interaction.created"),
    text: req.text?.trim() || "测试预演消息",
    parts,
    ...(fallbackTopic ? { topicLabel: fallbackTopic } : {}),
    ...(req.interactionId ? { interactionId: req.interactionId } : {}),
    ...(req.action ? { action: req.action } : {}),
  };
}

export interface ExplainEvaluationContext {
  bindings: readonly WorldBindingRecord[];
  accounts: readonly WorldAccountRecord[];
  isHistoryRetained: (scopeKey: string) => boolean;
}

/**
 * Side-Effect-Free Routing & Capability Explain (Contract 3).
 * Pure evaluation: ZERO DB writes, ZERO inbox writes, ZERO tasks, ZERO outbound sends.
 */
export function evaluateExplain(
  req: WorldExplainRequest,
  ctx: ExplainEvaluationContext,
  worldMod?: WorldImCapabilitiesHooks | null,
): WorldExplainResponse {
  const targetScopeKey = req.scopeKey?.trim() || undefined;
  const targetBinding = targetScopeKey
    ? ctx.bindings.find((b) => b.scopeKey === targetScopeKey)
    : undefined;
  const scenario = resolveExplainScenario(req, targetBinding);
  const platformManifest = getPlatformManifest(scenario.platform, worldMod);
  const consumerManifest = getConsumerManifest(req.consumer);
  const hasParts = scenario.parts.length > 0;

  const matches: WorldExplainMatch[] = [];
  let anyMatchedBinding = false;
  let anyMatchedAllowsReply = false;
  let anyMatchedAllowsSend = false;

  for (const b of ctx.bindings) {
    // Check compatibility of the simulated event against this binding + platform + consumer.
    const compat = checkBindingCompatibility(
      {
        platform: scenario.platform,
        scopeKey: targetScopeKey ?? b.scopeKey,
        resourceKind: scenario.kind,
        topicLabel: scenario.topicLabel ?? b.topicLabel,
        on: b.on,
        observe: b.observe,
        back: b.back,
        eventType: scenario.eventType,
        eventVersion: scenario.version,
        hasParts,
        consumer: req.consumer,
      },
      worldMod,
    );

    // Scope/platform filter
    if (targetScopeKey && b.scopeKey !== targetScopeKey) {
      matches.push({
        bindingName: b.name,
        sessionId: b.sessionId,
        decision: "skipped",
        code: "scope_mismatch",
        reason: `该挂载属于「${b.chatLabel}」，与本次预演选定的目标空间不一致。`,
        compatibility: compat,
      });
      continue;
    }

    if (!targetScopeKey && scenario.platform !== "board" && b.platform !== scenario.platform) {
      matches.push({
        bindingName: b.name,
        sessionId: b.sessionId,
        decision: "skipped",
        code: "platform_mismatch",
        reason: `该挂载属于 ${b.platform} 平台，与本次预演平台（${scenario.platform}）不同。`,
        compatibility: compat,
      });
      continue;
    }

    if (compat.status === "incompatible") {
      matches.push({
        bindingName: b.name,
        sessionId: b.sessionId,
        decision: "incompatible",
        code: compat.code,
        reason: compat.reason,
        compatibility: compat,
      });
      continue;
    }

    if (!b.enabled) {
      matches.push({
        bindingName: b.name,
        sessionId: b.sessionId,
        decision: "skipped",
        code: "binding_disabled",
        reason: "该挂载规则已暂停（开关未启用），不会接收消息。",
        compatibility: compat,
      });
      continue;
    }

    if (b.on === "off") {
      matches.push({
        bindingName: b.name,
        sessionId: b.sessionId,
        decision: "skipped",
        code: b.observe ? "observe_only" : "inbound_off",
        reason: b.observe
          ? "规则设为「仅观察」模式：只静默记录上下文（若开启历史），不唤醒会话。"
          : "规则已关闭入站接收（on=off），跳过处理。",
        compatibility: compat,
      });
      continue;
    }

    if (
      scenario.kind === "group" &&
      b.on === "mention" &&
      !scenario.mentioned &&
      scenario.eventType !== "interaction.created"
    ) {
      matches.push({
        bindingName: b.name,
        sessionId: b.sessionId,
        decision: "skipped",
        code: "not_mentioned",
        reason: "当前规则为「被 @ 唤醒」，而本次模拟消息未提及机器人，因此跳过唤醒。",
        compatibility: compat,
      });
      continue;
    }

    anyMatchedBinding = true;
    if (b.back !== "off") anyMatchedAllowsReply = true;
    if (b.back === "send") anyMatchedAllowsSend = true;

    const matchReason =
      scenario.eventType === "interaction.created"
        ? `交互事件命中「${b.chatLabel}」，将通过幂等与视图版本校验后执行审批或交互逻辑。`
        : hasParts
          ? `带 ${scenario.parts.length} 段结构化消息链（parts）命中「${b.chatLabel}」，将保留分段并唤醒会话。`
          : b.on === "all"
            ? `命中「${b.chatLabel}」的全量接收规则，将立即唤醒关联会话。`
            : `命中「${b.chatLabel}」的 @ 唤醒规则，将立即唤醒关联会话。`;

    matches.push({
      bindingName: b.name,
      sessionId: b.sessionId,
      decision: "matched",
      code: "ok",
      reason: matchReason,
      compatibility: compat,
    });
  }

  // Evaluate enabled autoSession accounts (especially when no existing binding matched).
  const eventCompat = checkBindingCompatibility(
    {
      platform: scenario.platform,
      scopeKey: targetScopeKey,
      resourceKind: scenario.kind,
      topicLabel: scenario.topicLabel,
      back: platformManifest.readOnly ? "off" : "reply",
      eventType: scenario.eventType,
      eventVersion: scenario.version,
      hasParts,
      consumer: req.consumer,
    },
    worldMod,
  );

  for (const acc of ctx.accounts) {
    if (!acc.enabled || !acc.autoSession) continue;
    if (scenario.platform !== "board" && acc.platform !== scenario.platform) continue;
    if (anyMatchedBinding) continue;

    if (eventCompat.status === "incompatible") {
      matches.push({
        bindingName: `整号自动建会话 · ${acc.name}`,
        decision: "incompatible",
        code: eventCompat.code,
        reason: eventCompat.reason,
        compatibility: eventCompat,
      });
      continue;
    }

    const qualifies =
      scenario.kind === "private" ||
      scenario.mentioned ||
      acc.defaultOn === "all" ||
      scenario.eventType === "interaction.created";
    if (!qualifies) {
      matches.push({
        bindingName: `整号自动建会话 · ${acc.name}`,
        decision: "skipped",
        code: "not_mentioned",
        reason: `整号规则（Agent：${acc.agentId}）默认仅在私聊或被 @ 时自动建会话，本次未提及机器人。`,
        compatibility: eventCompat,
      });
    } else {
      anyMatchedAllowsReply = acc.defaultBack !== "off";
      anyMatchedAllowsSend = acc.defaultBack === "send";
      matches.push({
        bindingName: `整号自动建会话 · ${acc.name}`,
        decision: "matched",
        code: "auto_session",
        reason: `命中整号自动建会话规则（Agent：${acc.agentId}），真实消息到达时将自动创建独立会话并绑定。`,
        compatibility: eventCompat,
      });
    }
  }

  // If no bindings or accounts exist at all, provide a clear compatibility evaluation row.
  if (matches.length === 0) {
    if (eventCompat.status === "incompatible") {
      matches.push({
        bindingName: "默认 IM 消费者校验",
        decision: "incompatible",
        code: eventCompat.code,
        reason: eventCompat.reason,
        compatibility: eventCompat,
      });
    } else {
      matches.push({
        bindingName: "当前空间暂无挂载",
        decision: "skipped",
        code: "unbound",
        reason: "当前没有匹配的空间挂载或整号自动建会话规则，真实事件到达时会被安全忽略。",
        compatibility: eventCompat,
      });
    }
  }

  // Build dynamic per-event available Actions list (LangBot-inspired).
  const actions: WorldExplainAction[] = [];
  const ttlMs = defaultReplyTtlMs(scenario.platform, scenario.eventType);
  const canReplyPlatform =
    !platformManifest.readOnly &&
    (platformManifest.requiredActions.includes("reply") ||
      platformManifest.optionalActions.includes("reply")) &&
    scenario.kind !== "board";

  if (!canReplyPlatform) {
    actions.push({
      name: "reply",
      available: false,
      reason: platformManifest.readOnly
        ? `平台「${platformManifest.platform}」为只读适配器，不包含原处回复动作。`
        : "当前资源类型不支持原处回复动作。",
    });
  } else if (anyMatchedBinding && !anyMatchedAllowsReply) {
    actions.push({
      name: "reply",
      available: false,
      reason: "命中的挂载规则均设置为「不自动发 (back=off)」，已关闭原处回复。",
      ttlMs,
    });
  } else {
    actions.push({
      name: "reply",
      available: true,
      reason: `可在原消息窗口内直接回复（过期后绝不静默降级为主动发送）。`,
      ttlMs,
    });
  }

  const platformSupportsSend =
    !platformManifest.readOnly &&
    (platformManifest.optionalActions.includes("send") || platformManifest.requiredActions.includes("send"));
  if (!platformSupportsSend) {
    actions.push({
      name: "send",
      available: false,
      reason:
        scenario.platform === "qq"
          ? "QQ 群聊受主动推送窗口限制，默认不可无授权主动发送，请使用原处回复。"
          : scenario.platform === "board"
            ? "只读看板适配器不支持主动发送。"
            : `平台「${scenario.platform}」未声明独立主动发送能力。`,
    });
  } else {
    actions.push({
      name: "send",
      available: true,
      reason: anyMatchedAllowsSend
        ? "平台与当前挂载均允许独立主动发送（需在发送前通过目标与账号指纹核对）。"
        : "平台支持主动发送（若原处回复过期，仍需独立授权或切换至独立输出模式）。",
    });
  }

  const platformSupportsInteraction = platformManifest.supportedEvents.some(
    (e) => e.type === "interaction.created",
  );
  if (scenario.eventType === "interaction.created") {
    actions.push({
      name: "interaction.ack",
      available: platformSupportsInteraction && consumerManifest.supportsInteractions !== false,
      reason: platformSupportsInteraction
        ? "当前为交互事件，可使用幂等交互编号与视图版本号安全确认审批或回执。"
        : `平台「${scenario.platform}」不支持原生交互按钮回调，请使用文本回退指令（/confirm 或 /approve）。`,
      ...(platformSupportsInteraction ? { ttlMs } : {}),
    });
  } else {
    actions.push({
      name: "interaction.ack",
      available: false,
      reason: "仅在按钮点击等交互事件（interaction.created）中可用；普通文本消息可使用 /confirm 回退。",
    });
  }

  const supportsReaction = platformManifest.platformSpecificActions.includes("reaction.add");
  actions.push({
    name: "reaction.add",
    available: supportsReaction && scenario.eventType === "message.created",
    reason: !supportsReaction
      ? `平台「${scenario.platform}」未声明表情回应（reaction.add）专有能力。`
      : scenario.eventType !== "message.created"
        ? "表情回应仅适用于消息事件（message.created）。"
        : "平台支持对原消息添加表情回应（如已读/完成标记）。",
  });

  const scopeRetained = targetScopeKey ? ctx.isHistoryRetained(targetScopeKey) : false;
  actions.push({
    name: "history.read",
    available: scopeRetained,
    reason: scopeRetained
      ? "目标空间已授权开启本机局部历史，可安全查询最近本地记录。"
      : targetScopeKey
        ? "目标空间未开启本机局部历史授权（默认关闭），无法读取本地历史。"
        : "未指定具体空间或目标空间未开启本机局部历史授权。",
  });

  if (hasParts) {
    actions.push({
      name: "parts.preserve",
      available: consumerManifest.supportsParts !== false,
      reason:
        consumerManifest.supportsParts !== false
          ? `消息链包含 ${scenario.parts.length} 个分段，消费者将完整保留提及与分段顺序。`
          : "当前消费者不支持结构化 parts，消息链将降级为纯文本。",
    });
  }

  return {
    sideEffects: false,
    eventSummary: {
      type: scenario.eventType,
      version: scenario.version,
      kind: scenario.kind,
      mentioned: scenario.mentioned,
      hasParts,
      ...(hasParts ? { partsCount: scenario.parts.length } : {}),
      ...(scenario.interactionId ? { interactionId: scenario.interactionId } : {}),
      platform: scenario.platform,
      ...(targetScopeKey ? { scopeKey: targetScopeKey } : {}),
      textPreview: scenario.text.slice(0, 120),
    },
    matches,
    actions,
  };
}
