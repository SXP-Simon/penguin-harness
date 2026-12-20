/**
 * Messaging & Interaction Write World Agent Tools:
 * - world_send_message
 * - world_call_action
 * - world_ask_user
 * - world_relay_session
 * - world_stop_turn
 *
 * Strict DAG rule: MUST NOT import `../world-agent-tools.js`, `./tool-defs-write.js`,
 * `./tool-defs-read.js`, or `./tool-defs-control.js`.
 */
import type { BuiltinTool, HostToolContext } from "@prismshadow/penguin-core";
import type { WorldQuestionOption } from "../world-vocabulary.js";
import {
  asNonEmptyString,
  emitJsonResult,
  extractErrorInfo,
  parseScopeFallback,
  READ_ONLY_WORLD_ACTIONS,
  resolveScopeTarget,
  resolveTriggerOrigin,
  type WorldAgentToolsDeps,
} from "./tool-guard.js";

export interface MessagingWorldAgentTools {
  sendMessageTool: BuiltinTool;
  callActionTool: BuiltinTool;
  askUserTool: BuiltinTool;
  relaySessionTool: BuiltinTool;
  stopTurnTool: BuiltinTool;
}

export function createMessagingWorldAgentTools(
  deps: WorldAgentToolsDeps,
  ctx: HostToolContext,
): MessagingWorldAgentTools {
  const { worldState, controller } = deps;

  // 6. world_send_message (permission: "rw")
  const sendMessageTool: BuiltinTool = {
    name: "world_send_message",
    definition: {
      name: "world_send_message",
      permission: "rw",
      description:
        "【② 主动发送 / Active Push（与 Binding 解耦）】按用户指令向指定外部群聊/私聊主动发送一条消息或显式原路回复（不要求目标空间先建立 Session 绑定，且不经过被动出站过滤脚本；受账号在线态、调用者信任层级、平台主动消息权限及 sendChecked 防漂移复核保护，与日常自动回复和桌面同步播报相互独立）。\n" +
        "Active Push (decoupled from Session Binding and bypassing passive outbound hook filters): send an explicit proactive message or targeted reply to any World scope via controller.sendProactiveMessage (gated by account online state, caller trust tier, platform permissions, and sendChecked).",
      parameters: {
        type: "object",
        required: ["text"],
        properties: {
          text: {
            type: "string",
            description: "Message text to send / 要发送的文本内容",
          },
          scopeKey: {
            type: "string",
            description: "Target scopeKey (optional; auto-resolves from current session if omitted)",
          },
          chatLabel: {
            type: "string",
            description: "Target chat/group name (optional)",
          },
          markdown: {
            type: "boolean",
            description:
              "Whether to render Markdown when supported by the target platform (optional)",
          },
          replyToMessageId: {
            type: "string",
            description:
              "Optional target eventId/messageId to explicitly reply in-place even when back === 'off' / 可选：指定要原路引用回复的消息 eventId（即使 back=off 也可显式原路回复）",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason:
            "权限不足：当前消息来自未授权的普通群成员，无权指挥机器人主动向群聊或其他空间发送消息。需要获授权的可信主人或在电脑端操作。",
        });
      }

      const text = asNonEmptyString(args["text"]);
      if (!text) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_text",
            reason: "参数 text 必须为非空字符串。",
          },
          "fatal",
        );
      }

      const resolved = resolveScopeTarget(
        {
          scopeKey: asNonEmptyString(args["scopeKey"]),
          chatLabel: asNonEmptyString(args["chatLabel"]),
        },
        worldState,
        ctx.sessionId,
      );
      if (!resolved.ok) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: resolved.code,
          reason: resolved.reason,
          availableScopes: resolved.availableScopes,
        });
      }

      const markdown = typeof args["markdown"] === "boolean" ? args["markdown"] : undefined;
      const replyToMessageId = asNonEmptyString(args["replyToMessageId"]);

      try {
        const result = await controller.sendProactiveMessage({
          scopeKey: resolved.target.scopeKey,
          text,
          ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
          ...(markdown !== undefined ? { markdown } : {}),
          ...(replyToMessageId ? { replyToMessageId } : {}),
        });
        return yield* emitJsonResult(execCtx, {
          ok: result.ok,
          scopeKey: resolved.target.scopeKey,
          chatLabel: resolved.target.chatLabel,
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(result.code ? { code: result.code } : {}),
          reason: result.reason,
          ...(result.receipt ? { receipt: result.receipt } : {}),
          ...(result.delivery ? { delivery: result.delivery } : {}),
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey: resolved.target.scopeKey,
          chatLabel: resolved.target.chatLabel,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 8. world_call_action (permission: "rw")
  const callActionTool: BuiltinTool = {
    name: "world_call_action",
    definition: {
      name: "world_call_action",
      permission: "rw",
      description:
        "动态调用目标平台在能力清单中声明的专有动作（如 qq.group.state、reaction.add、feishu.card.update、telegram.topic.create；属于 ② 主动发送与动作通道，与 Binding 解耦）。执行前会先核验实时能力矩阵，若能力为 locked 或 unsupported，直接返回结构化拒绝原因与 unlockHint。\n" +
        "Invoke a manifest-declared platform action (e.g. qq.group.state, reaction.add, feishu.card.update, telegram.topic.create) after checking the scope capability matrix. Returns structured refusal with unlockHint if locked or unsupported.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          scopeKey: {
            type: "string",
            description: "Target scopeKey (optional; auto-resolves from current session if omitted)",
          },
          chatLabel: {
            type: "string",
            description: "Target chat/group name to match (optional)",
          },
          action: {
            type: "string",
            description:
              "Manifest-declared action name (e.g. qq.group.state, reaction.add, feishu.card.update, telegram.topic.create)",
          },
          args: {
            type: "object",
            description: "Optional action-specific arguments object / 动作参数",
          },
          eventId: {
            type: "string",
            description:
              "Optional source message/event id for message-scoped actions like reaction.add",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const action = asNonEmptyString(args["action"]);
      if (!action) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_action",
            reason: "参数 action 必须为非空字符串。",
          },
          "fatal",
        );
      }

      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member" && !READ_ONLY_WORLD_ACTIONS.has(action)) {
        const isGitHubAction = trigger.platform === "github" || action.startsWith("github.");
        return yield* emitJsonResult(execCtx, {
          ok: false,
          status: "locked",
          action,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason: isGitHubAction
            ? `权限不足：当前消息来自未授权的公开 GitHub 评论者（非可信主人/维护者），无权执行维护者写类操作（${action}）。仅允许调用安全只读动作（github.issue.info、github.pr.files、github.pr.checks）。`
            : `权限不足：当前消息来自未授权的普通群成员，无权调用写类平台动作（${action}）。仅获授权的可信主人或电脑端可调用。`,
        });
      }

      if (action === "github.pr.merge") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          status: "locked",
          action,
          requiresApproval: true,
          code: "approval_required",
          reason:
            '安全保护：合并 GitHub PR（github.pr.merge）属于高危不可逆操作，禁止通过 world_call_action 直接执行。请改用 world_request_action（action: "github_pr_merge"）提交本机审批，由主人确认后再执行合并。',
        });
      }

      const resolved = resolveScopeTarget(
        {
          scopeKey: asNonEmptyString(args["scopeKey"]),
          chatLabel: asNonEmptyString(args["chatLabel"]),
        },
        worldState,
        ctx.sessionId,
      );
      if (!resolved.ok) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: resolved.code,
          reason: resolved.reason,
          availableScopes: resolved.availableScopes,
        });
      }

      const rawActionArgs = args["args"];
      const actionArgs =
        rawActionArgs !== null && typeof rawActionArgs === "object" && !Array.isArray(rawActionArgs)
          ? (rawActionArgs as Record<string, unknown>)
          : undefined;
      const eventId = asNonEmptyString(args["eventId"]);

      try {
        const res = await controller.callScopeAction({
          scopeKey: resolved.target.scopeKey,
          action,
          ...(actionArgs ? { args: actionArgs } : {}),
          ...(eventId ? { eventId } : {}),
        });
        return yield* emitJsonResult(execCtx, {
          ok: res.ok,
          status: res.status,
          action: res.action,
          scopeKey: res.scopeKey,
          chatLabel: resolved.target.chatLabel,
          ...(res.viaTransport !== undefined ? { viaTransport: res.viaTransport } : {}),
          ...(res.result ? { result: res.result } : {}),
          ...(res.errorCode ? { errorCode: res.errorCode } : {}),
          reason: res.reason,
          ...(res.unlockHint ? { unlockHint: res.unlockHint } : {}),
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          status: "unsupported",
          action,
          scopeKey: resolved.target.scopeKey,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 16. world_ask_user (permission: "rw"; untrusted_member limited to own scopeKey)
  const askUserTool: BuiltinTool = {
    name: "world_ask_user",
    definition: {
      name: "world_ask_user",
      permission: "rw",
      description:
        "向指定外部聊天空间发送一张 2–4 选 1 的互动选择/提问卡（Telegram/Discord 自动渲染原生按钮卡片，QQ/飞书/微信/GitHub 优雅降级为编号文本回退，内置幂等防重）。未授权普通群友仅允许在其当前来源聊天空间内发起，严禁跨群提问。\n" +
        "Send a 2–4 option interactive choice card to a World chat scope (native buttons on Telegram/Discord, numbered text fallback on QQ/Feishu/WeChat/GitHub, with idempotent dedupe). Untrusted members may only ask within their own source scopeKey (cross-group asking is blocked).",
      parameters: {
        type: "object",
        required: ["scope_key", "question", "options"],
        properties: {
          scope_key: {
            type: "string",
            description: "Target World scopeKey / 目标聊天空间 scopeKey",
          },
          question: {
            type: "string",
            description: "Question prompt displayed on the card / 展示在提问卡上的问题正文",
          },
          options: {
            type: "array",
            minItems: 2,
            maxItems: 4,
            items: {
              oneOf: [
                { type: "string" },
                {
                  type: "object",
                  required: ["label"],
                  properties: {
                    id: { type: "string" },
                    label: { type: "string" },
                    description: { type: "string" },
                  },
                  additionalProperties: false,
                },
              ],
            },
            description:
              "2–4 selectable choices (strings or { id?, label, description? }) / 2 到 4 个选项（字符串或 { id?, label, description? } 对象）",
          },
          timeout_sec: {
            type: "integer",
            minimum: 10,
            maximum: 86400,
            description: "Optional expiry timeout in seconds (default 600) / 可选超时秒数（默认 600）",
          },
          allowed_sender_ids: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional allowlist of sender IDs permitted to answer this card / 可选允许作答的发送者 ID 白名单",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const scopeKey = asNonEmptyString(args["scope_key"]) ?? asNonEmptyString(args["scopeKey"]);
      const question = asNonEmptyString(args["question"]);
      if (!scopeKey) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "missing_scope_key",
            reason: "缺少必填参数 scope_key。",
          },
          "fatal",
        );
      }
      if (!question) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "missing_question",
            reason: "缺少必填参数 question。",
          },
          "fatal",
        );
      }

      const rawOptions = args["options"];
      if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > 4) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "invalid_options",
            reason: "参数 options 必须为包含 2 至 4 个选项的数组。",
          },
          "fatal",
        );
      }

      const normalizedOptions: WorldQuestionOption[] = [];
      const seenOptionIds = new Set<string>();
      for (let i = 0; i < rawOptions.length; i += 1) {
        const item = rawOptions[i];
        let id: string;
        let label: string | undefined;
        let description: string | undefined;
        if (typeof item === "string") {
          label = asNonEmptyString(item);
          id = `opt_${i + 1}`;
        } else if (item && typeof item === "object" && !Array.isArray(item)) {
          const obj = item as Record<string, unknown>;
          label = asNonEmptyString(obj["label"]);
          id = asNonEmptyString(obj["id"]) ?? `opt_${i + 1}`;
          description = asNonEmptyString(obj["description"]);
        } else {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              code: "invalid_option_item",
              reason: `第 ${i + 1} 个选项格式无效，必须为非空字符串或包含 label 的对象。`,
            },
            "fatal",
          );
        }
        if (!label) {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              code: "invalid_option_label",
              reason: `第 ${i + 1} 个选项缺少非空文本（label）。`,
            },
            "fatal",
          );
        }
        if (seenOptionIds.has(id)) {
          id = `${id}_${i + 1}`;
        }
        seenOptionIds.add(id);
        normalizedOptions.push({
          id,
          label,
          ...(description ? { description } : {}),
        });
      }

      const rawTimeout = args["timeout_sec"] ?? args["timeoutSec"];
      let timeoutSec = 600;
      if (rawTimeout !== undefined) {
        if (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout < 10) {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              code: "invalid_timeout_sec",
              reason: "参数 timeout_sec 必须为不小于 10 的数字。",
            },
            "fatal",
          );
        }
        timeoutSec = Math.min(86400, Math.floor(rawTimeout));
      }

      const rawAllowedSenders = args["allowed_sender_ids"] ?? args["allowedSenderIds"];
      let allowedSenderIds: string[] | undefined;
      if (rawAllowedSenders !== undefined) {
        if (!Array.isArray(rawAllowedSenders)) {
          return yield* emitJsonResult(
            execCtx,
            {
              ok: false,
              code: "invalid_allowed_sender_ids",
              reason: "参数 allowed_sender_ids 必须为字符串数组。",
            },
            "fatal",
          );
        }
        const cleaned = rawAllowedSenders
          .map((s) => asNonEmptyString(s))
          .filter((s): s is string => Boolean(s));
        if (cleaned.length > 0) {
          allowedSenderIds = cleaned;
        }
      }

      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        if (!trigger.scopeKey || trigger.scopeKey !== scopeKey) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            code: "untrusted_member_cross_scope_denied",
            triggerTier: trigger.tier,
            scopeKey,
            reason:
              "权限不足：当前消息来自未授权的普通群成员，仅允许在当前来源聊天空间内发起互动提问卡，严禁跨群或向其他空间发送提问卡。",
          });
        }
      }

      if (!controller.askUser) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "world_ask_user_unavailable",
          scopeKey,
          reason: "当前运行时未挂载互动提问卡能力（askUser）。",
        });
      }

      try {
        const res = await controller.askUser({
          scopeKey,
          ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
          question,
          options: normalizedOptions,
          ...(allowedSenderIds ? { allowedSenderIds } : {}),
          timeoutSec,
        });
        const messageId = res.delivery.messageId ?? res.question.messageId;
        const summary = res.delivery.delivered
          ? `已向 ${scopeKey} 发送互动提问卡（${res.delivery.renderMode === "buttons" ? "原生按钮" : "编号文本"}，ID：${res.question.id}），等待用户作答。`
          : `已创建互动提问卡（ID：${res.question.id}），但未能自动送达目标空间${res.delivery.reason ? `：${res.delivery.reason}` : ""}。`;
        return yield* emitJsonResult(execCtx, {
          ok: true,
          questionId: res.question.id,
          status: res.question.status,
          renderMode: res.delivery.renderMode,
          delivered: res.delivery.delivered,
          ...(messageId ? { messageId } : {}),
          expiresAt: res.question.expiresAt,
          summary,
          ...(res.delivery.reason ? { reason: res.delivery.reason } : {}),
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 17. world_relay_session (permission: "rw"; strictly local_desktop or trusted_controller only)
  const relaySessionTool: BuiltinTool = {
    name: "world_relay_session",
    definition: {
      name: "world_relay_session",
      permission: "rw",
      description:
        "执行会话接力迁移：将来源聊天空间（例如主人私聊）当前绑定的完整 Session 无缝搬迁到目标聊天空间（例如团队工作群），自动解除旧绑定并向两端发送迁移提示；目标空间已有绑定时可传 force: true 覆盖。严格仅限本机电脑端（local_desktop）或获授权的可信主人（trusted_controller）调用，严禁未授权普通群友调用。\n" +
        "Relay/migrate a bound Session seamlessly from one scope (e.g. owner DM) to another scope (e.g. a team group), optionally overriding an existing target binding with `force: true`. Strictly restricted to local_desktop and trusted_controller.",
      parameters: {
        type: "object",
        required: ["from_scope_key", "to_scope_key"],
        properties: {
          from_scope_key: {
            type: "string",
            description: "Source scopeKey to migrate the session from / 来源聊天空间 scopeKey",
          },
          to_scope_key: {
            type: "string",
            description: "Destination scopeKey to migrate the session to / 目标聊天空间 scopeKey",
          },
          force: {
            type: "boolean",
            description:
              "Optional: replace an existing binding on to_scope_key if present (default false) / 可选：目标空间已有绑定时强制覆盖（默认 false）",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          code: "untrusted_member_denied",
          triggerTier: trigger.tier,
          reason:
            "权限不足：当前消息来自未授权的普通群成员，严禁执行会话接力迁移（world_relay_session）。该操作会跨空间切换会话绑定，仅允许本机电脑端或获授权的可信主人执行。",
        });
      }

      const fromScopeKey =
        asNonEmptyString(args["from_scope_key"]) ?? asNonEmptyString(args["fromScopeKey"]);
      const toScopeKey =
        asNonEmptyString(args["to_scope_key"]) ?? asNonEmptyString(args["toScopeKey"]);
      if (!fromScopeKey || !toScopeKey) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "missing_scope_key",
            reason: "缺少必填参数 from_scope_key 或 to_scope_key。",
          },
          "fatal",
        );
      }
      if (fromScopeKey === toScopeKey) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "same_scope_key",
            reason: "来源空间（from_scope_key）与目标空间（to_scope_key）相同，无需执行会话接力。",
          },
          "fatal",
        );
      }

      const force = typeof args["force"] === "boolean" ? args["force"] : undefined;
      const actor =
        trigger.senderLabel ||
        trigger.senderId ||
        (ctx.agentId ? `agent:${ctx.agentId}` : ctx.sessionId ? `session:${ctx.sessionId}` : "agent");

      if (!controller.relaySession) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          fromScopeKey,
          toScopeKey,
          code: "world_relay_session_unavailable",
          reason: "当前运行时未挂载会话接力能力（relaySession）。",
        });
      }

      try {
        const res = await controller.relaySession({
          fromScopeKey,
          toScopeKey,
          ...(force !== undefined ? { force } : {}),
          actor,
        });
        return yield* emitJsonResult(execCtx, {
          ...res,
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          fromScopeKey,
          toScopeKey,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  // 18. world_stop_turn (permission: "rw"; local_desktop/trusted_controller anywhere; untrusted_member only own DM)
  const stopTurnTool: BuiltinTool = {
    name: "world_stop_turn",
    definition: {
      name: "world_stop_turn",
      permission: "rw",
      description:
        "立即中止指定聊天空间当前正在执行的 AI 推理/工具轮次并清理多余排队，同时完整保留会话上下文方便紧接着纠偏（等价于 IM 中的 /stop）。本机电脑端与可信主人可中止任意空间；未授权普通成员严禁中止群聊或其他空间的运行中任务（仅允许在本人私聊中中止当前私聊轮次）。\n" +
        "Abort the active AI turn for a scope (clearing queued follow-ups while preserving session context, equivalent to `/stop`). Allowed anywhere for local_desktop and trusted_controller; untrusted_member is blocked from stopping group chats or other scopes (allowed only for their own private DM scope).",
      parameters: {
        type: "object",
        required: ["scope_key"],
        properties: {
          scope_key: {
            type: "string",
            description: "Target scopeKey whose active turn should be aborted / 目标空间 scopeKey",
          },
          session_id: {
            type: "string",
            description: "Optional explicit sessionId to abort / 可选指定要中止的 sessionId",
          },
          reason: {
            type: "string",
            description: "Optional human-readable abort reason / 可选中止原因说明",
          },
        },
        additionalProperties: false,
      },
    },
    async *execute(args, execCtx) {
      const scopeKey = asNonEmptyString(args["scope_key"]) ?? asNonEmptyString(args["scopeKey"]);
      if (!scopeKey) {
        return yield* emitJsonResult(
          execCtx,
          {
            ok: false,
            code: "missing_scope_key",
            reason: "缺少必填参数 scope_key。",
          },
          "fatal",
        );
      }

      const trigger = resolveTriggerOrigin(controller, ctx.sessionId);
      if (trigger.tier === "untrusted_member") {
        const isSameScope = Boolean(trigger.scopeKey && trigger.scopeKey === scopeKey);
        const isDmScope =
          trigger.chatKind === "private" ||
          (trigger.chatKind === undefined && parseScopeFallback(scopeKey).chatKind === "private");
        if (!isSameScope || !isDmScope) {
          return yield* emitJsonResult(execCtx, {
            ok: false,
            code: "untrusted_member_denied",
            triggerTier: trigger.tier,
            scopeKey,
            reason: !isSameScope
              ? "权限不足：当前消息来自未授权的普通成员，严禁中止其他聊天空间正在执行的任务。仅本机电脑端或获授权的可信主人可跨空间中止任务。"
              : "权限不足：群聊中未授权的普通群成员无权中止正在执行的任务（仅可信主人、本机电脑端或本人私聊可中止当前轮次）。",
          });
        }
      }

      const sessionId = asNonEmptyString(args["session_id"]) ?? asNonEmptyString(args["sessionId"]);
      const reason = asNonEmptyString(args["reason"]);
      const actor =
        trigger.senderLabel ||
        trigger.senderId ||
        (ctx.agentId ? `agent:${ctx.agentId}` : ctx.sessionId ? `session:${ctx.sessionId}` : "agent");

      if (!controller.abortScopeTurn) {
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey,
          aborted: false,
          code: "world_stop_turn_unavailable",
          reason: "当前运行时未挂载中止轮次能力（abortScopeTurn）。",
        });
      }

      try {
        const res = await controller.abortScopeTurn(scopeKey, {
          ...(sessionId ? { sessionId } : {}),
          actor,
          ...(reason ? { reason } : {}),
        });
        return yield* emitJsonResult(execCtx, {
          ...res,
        });
      } catch (err) {
        const info = extractErrorInfo(err);
        return yield* emitJsonResult(execCtx, {
          ok: false,
          scopeKey,
          aborted: false,
          code: info.code,
          reason: info.reason,
        });
      }
    },
  };

  return {
    sendMessageTool,
    callActionTool,
    askUserTool,
    relaySessionTool,
    stopTurnTool,
  };
}
