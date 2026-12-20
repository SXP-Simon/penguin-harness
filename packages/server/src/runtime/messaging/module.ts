/**
 * The messaging domain's assembly nodes, bound to the server's own mechanisms
 * (services+http+cli restack S8): the bridge module, its tuning node, and the bot-accounts
 * module. The engine, the connectors and the route factories live in
 * @prismshadow/penguin-library-messaging — this file only binds ports and declares the
 * HTTP route contributions.
 */
import path from "node:path";
import { Bind, Component, Module, Provide, Use } from "@prismshadow/penguin-core/kernel";
import type { Slot, ClassCtx } from "@prismshadow/penguin-core/kernel";
import { registerHostToolGuard, registerHostToolsProvider } from "@prismshadow/penguin-core";
import { Hono } from "hono";
import type { Channels, Clock, Log, Paths } from "../../hmr/capabilities.js";
import type { Machines } from "../../machines/service.js";
import type { AppEnv } from "@prismshadow/penguin-library-auth/middleware";
import {
  Messaging,
  MessagingBridge,
  MessagingSlots,
  MessagingTaskRunner,
  MessagingTuning,
} from "@prismshadow/penguin-library-messaging/bridge";
import type { MessagingChannelConnector } from "@prismshadow/penguin-library-messaging/connector";
import { sessionMessagingRoutes } from "@prismshadow/penguin-library-messaging/routes";
import type { ScanFlow } from "@prismshadow/penguin-library-messaging/scan-flow";
import type { MessagingScanFlow } from "@prismshadow/penguin-library-messaging/scan-routes";
import { QqScanFlow } from "@prismshadow/penguin-library-messaging/qq-scan";
import { WechatScanFlow } from "@prismshadow/penguin-library-messaging/wechat-scan";
import { FeishuMessaging } from "@prismshadow/penguin-library-messaging/feishu-connector";
import { TelegramMessaging } from "@prismshadow/penguin-library-messaging/telegram-connector";
import { QqMessaging } from "@prismshadow/penguin-library-messaging/qq-connector";
import { WechatMessaging } from "@prismshadow/penguin-library-messaging/wechat-connector";
import {
  messagingAccountsRoutes,
  messagingAccountHoldersRoutes,
} from "@prismshadow/penguin-library-messaging/account-routes";
import { worldRoutes, worldWebhookRoutes } from "@prismshadow/penguin-library-messaging/world-routes";
import { WorldLiveController } from "@prismshadow/penguin-library-messaging/world-live-controller";
import {
  createWorldAgentTools,
  createWorldHostToolGuard,
  type WorldAgentToolsController,
} from "@prismshadow/penguin-library-messaging/world-agent-tools";
import type { WorldTransportCredentials } from "@prismshadow/penguin-library-messaging/world-transports";
import type {
  MessagingBindings,
  MessagingHistory,
  WorldState,
} from "@prismshadow/penguin-library-messaging";
import type { SessionIndex } from "@prismshadow/penguin-library-session";
import type { SessionServiceIface } from "@prismshadow/penguin-library-platform/session-manager";
import type { WorkspaceFiles } from "@prismshadow/penguin-library-workspace";
import type { Settings } from "@prismshadow/penguin-library-setting";
import type { Errors } from "@prismshadow/penguin-library-observability";
import type {
  Access,
  AgentIndex,
  ProjectConfigStore,
  Projects,
} from "@prismshadow/penguin-library-project";
import { toAttachmentLimits } from "@prismshadow/penguin-library-setting/attachment-limits";

export type { Messaging, MessagingSlots };

@Module({
  contributes: {
    "HttpModule.routes": [
      {
        id: "messaging.session-routes",
        prefix: "/api/sessions",
        auth: "user",
        order: 280,
      },
    ],
  },
  children: [
    FeishuMessaging,
    TelegramMessaging,
    QqMessaging,
    WechatMessaging,
    QqScanFlow,
    WechatScanFlow,
  ],
})
export class MessagingModule {
  @Use() private readonly paths!: Paths;
  @Use() private readonly channels!: Channels;
  @Use() private readonly clock!: Clock;
  @Use() private readonly tuning!: MessagingTuning;
  @Use() private readonly log!: Log;
  @Use() private readonly messagingRepo!: MessagingBindings;
  @Use() private readonly sessionsRepo!: SessionIndex;
  @Use() private readonly workspaceFiles!: WorkspaceFiles;
  @Use() private readonly settings!: Settings;
  @Use() private readonly runner!: MessagingTaskRunner;
  @Use() private readonly errors!: Errors;
  @Use() private readonly access!: Access;
  @Provide() messaging!: Messaging;
  @Bind("messaging.session-routes") sessionRoutesRoutes!: Hono<AppEnv>;
  async setup({ contributions, effect }: ClassCtx) {
    const { lineDelayMs, inboundImageBudgetBytes, inboundQuietMs } = this.tuning;
    const now = () => this.clock.now().getTime();
    const messagingRepo = this.messagingRepo;
    const sessionsRepo = this.sessionsRepo;
    const messaging = new MessagingBridge({
      repo: messagingRepo,
      sessions: sessionsRepo,
      files: this.workspaceFiles,
      root: this.paths.root,
      attachmentLimits: () => toAttachmentLimits(this.settings.getAttachmentLimitsMb()),
      channels: this.channels,
      runner: this.runner,
      // Every connector arrives as a contribution — the built-in three from the child
      // modules, and any other through the same slot.
      connectors: (contributions.connectors ?? []).map((c) => c.code as MessagingChannelConnector),
      errors: this.errors,
      log: (line) => this.log.line(line),
      now,
      ...(lineDelayMs !== undefined ? { lineDelayMs } : {}),
      ...(inboundImageBudgetBytes !== undefined ? { inboundImageBudgetBytes } : {}),
      ...(inboundQuietMs !== undefined ? { inboundQuietMs } : {}),
    });
    // Every scan flow arrives the same way — QQ's and WeChat's from their child nodes, any
    // other through the same slot — and each gets the same scan routes.
    const scanFlows: MessagingScanFlow[] = (contributions.scanFlows ?? []).map((c) => {
      const { channel, accountIdField } = c.data as Pick<
        MessagingScanFlow,
        "channel" | "accountIdField"
      >;
      return { channel, accountIdField, flow: c.code as ScanFlow };
    });
    // Connect every enabled binding; only active while this App is.
    await messaging.start();
    effect(() => messaging.stop());
    this.messaging = messaging;
    this.sessionRoutesRoutes = sessionMessagingRoutes({
      messaging,
      messagingRepo,
      access: this.access,
      scanFlows,
      sessionsRepo,
    });
  }
}

@Component()
export class DefaultMessagingTuning implements MessagingTuning {}

/** The bot-account routes as a node of their own, beside the messaging bridge rather than in it:
 * they read the stored bindings and ask the Project's machines, and never touch a connection.
 * A machine-free server serves them the same way, answering for itself alone. */
@Module({
  contributes: {
    "HttpModule.routes": [
      {
        id: "messaging.accounts",
        prefix: "/api/messaging",
        auth: "user",
        order: 281,
      },
      {
        id: "messaging.account-holders",
        prefix: "/api/projects/:projectId/messaging",
        auth: "user",
        order: 282,
      },
    ],
  },
})
export class MessagingAccountsModule {
  @Use() private readonly messagingRepo!: MessagingBindings;
  @Use() private readonly sessionsRepo!: SessionIndex;
  @Use() private readonly machines!: Machines;
  @Use() private readonly access!: Access;
  @Bind("messaging.accounts") accountsRoutes!: Hono<AppEnv>;
  @Bind("messaging.account-holders") accountHoldersRoutes!: Hono<AppEnv>;
  setup() {
    const deps = {
      messagingRepo: this.messagingRepo,
      sessionsRepo: this.sessionsRepo,
      machines: this.machines,
      access: this.access,
    };
    this.accountsRoutes = messagingAccountsRoutes(deps);
    this.accountHoldersRoutes = messagingAccountHoldersRoutes(deps);
  }
}

/**
 * World management HTTP surface (`/api/world/...`): overview tree, opt-in per-scope local
 * history query & purge, multi-to-many Scope<->Session bindings, Agent-to-Bot account
 * auto-session rules, and local visual approval resolution.
 */
@Module({
  contributes: {
    "HttpModule.routes": [
      {
        id: "messaging.world.webhooks",
        prefix: "/api/world/webhooks",
        auth: "none",
        order: 282,
      },
      {
        id: "messaging.world",
        prefix: "/api/world",
        auth: "user",
        order: 283,
      },
    ],
  },
})
export class WorldMessagingModule {
  @Use() private readonly paths!: Paths;
  @Use() private readonly worldState!: WorldState;
  @Use() private readonly messagingHistory!: MessagingHistory;
  @Use() private readonly messagingRepo!: MessagingBindings;
  @Use() private readonly messaging!: Messaging;
  @Use() private readonly runner!: MessagingTaskRunner;
  @Use() private readonly channels!: Channels;
  @Use() private readonly sessionsRepo!: SessionIndex;
  @Use() private readonly sessionService!: SessionServiceIface;
  @Use() private readonly projects!: Projects;
  @Use() private readonly agents!: AgentIndex;
  @Use() private readonly projectConfig!: ProjectConfigStore;
  @Use() private readonly log!: Log;
  @Bind("messaging.world.webhooks") worldWebhooksRoutesGroup!: Hono<AppEnv>;
  @Bind("messaging.world") worldRoutesGroup!: Hono<AppEnv>;

  async setup({ effect }: ClassCtx) {
    const credentialStorePath = path.join(this.paths.root, "world-credentials.json");
    const controller = new WorldLiveController({
      worldState: this.worldState,
      messagingHistory: this.messagingHistory,
      runner: this.runner,
      channels: this.channels,
      credentialStorePath,
      mediaStagingDir: path.join(this.paths.root, "world-media"),
      legacyCredentialsProvider: () => {
        const credsMap = new Map<string, WorldTransportCredentials>();
        for (const row of this.messagingRepo.listAll()) {
          if (
            row.channel !== "qq" &&
            row.channel !== "feishu" &&
            row.channel !== "telegram" &&
            row.channel !== "discord" &&
            row.channel !== "wechat"
          ) {
            continue;
          }
          const cfg = row.config;
          const creds: WorldTransportCredentials = {};
          if (typeof cfg.appId === "string" && cfg.appId.trim() !== "") creds.appId = cfg.appId.trim();
          if (typeof cfg.appSecret === "string" && cfg.appSecret.trim() !== "") {
            creds.appSecret = cfg.appSecret.trim();
          }
          if (typeof cfg.botToken === "string" && cfg.botToken.trim() !== "") {
            creds.botToken = cfg.botToken.trim();
          }
          if (typeof cfg.token === "string" && cfg.token.trim() !== "") {
            creds.token = cfg.token.trim();
          }
          if (creds.appSecret || creds.botToken || creds.token) {
            credsMap.set(`${row.channel}:${row.accountId}`, creds);
          }
        }
        return credsMap;
      },
      sessions: {
        findById: (sessionId) => this.sessionsRepo.findById(sessionId),
        listByProject: (projectId) => this.sessionsRepo.listByProject(projectId),
        updateTitle: (sessionId, title) => this.sessionsRepo.updateTitle(sessionId, title),
      },
      createSession: async (args) => {
        let provider = args.provider;
        let modelId = args.modelId;
        if (!provider || !modelId) {
          const def = await this.projectConfig.getDefaultModelRef(args.projectId).catch(() => undefined);
          if (def) {
            provider = def.provider;
            modelId = def.model_id;
          } else {
            const existing = this.sessionsRepo.listByProject(args.projectId);
            const fallback =
              existing.find((s) => s.agentId === args.agentId && s.provider && s.modelId) ??
              existing.find((s) => s.provider && s.modelId);
            if (fallback) {
              provider = fallback.provider;
              modelId = fallback.modelId;
            }
          }
        }
        const created = await this.sessionService.createSession({
          projectId: args.projectId,
          agentId: args.agentId,
          ...(provider && modelId ? { provider, modelId } : {}),
          ...(args.workspace ? { workspace: args.workspace } : {}),
          approvalMode: "allow-all",
          isAdmin: true,
        });
        if (args.title) {
          this.sessionsRepo.updateTitle(created.sessionId, args.title);
        }
        return {
          sessionId: created.sessionId,
          projectId: created.projectId,
          agentId: created.agentId,
          provider: created.provider,
          modelId: created.modelId,
          workspace: created.workspace,
          title: args.title ?? created.title ?? null,
        };
      },
      resolveDefaultProjectAgent: async (preferredAgentId) => {
        const allProjects = this.projects.listAll();
        let chosenProjectId = allProjects[0]?.projectId;
        let chosenAgentId = preferredAgentId;

        if (preferredAgentId) {
          for (const p of allProjects) {
            if (this.agents.exists(p.projectId, preferredAgentId)) {
              chosenProjectId = p.projectId;
              chosenAgentId = preferredAgentId;
              break;
            }
          }
        }
        if (!chosenProjectId) return null;
        if (!chosenAgentId || !this.agents.exists(chosenProjectId, chosenAgentId)) {
          const agentList = this.agents.list(chosenProjectId);
          chosenAgentId = agentList[0]?.agentId ?? preferredAgentId ?? "default_agent";
        }
        const def = await this.projectConfig.getDefaultModelRef(chosenProjectId).catch(() => undefined);
        let provider = def?.provider;
        let modelId = def?.model_id;
        if (!provider || !modelId) {
          const existing = this.sessionsRepo.listByProject(chosenProjectId);
          const fallback =
            existing.find((s) => s.agentId === chosenAgentId && s.provider && s.modelId) ??
            existing.find((s) => s.provider && s.modelId);
          if (fallback) {
            provider = fallback.provider;
            modelId = fallback.modelId;
          }
        }
        return {
          projectId: chosenProjectId,
          agentId: chosenAgentId,
          ...(provider && modelId ? { provider, modelId } : {}),
        };
      },
      log: (line) => this.log.line(line),
    });

    await controller.start();
    const unregisterTools = registerHostToolsProvider("messaging.world", (ctx) =>
      createWorldAgentTools(
        {
          worldState: this.worldState,
          messagingHistory: this.messagingHistory,
          controller: controller as unknown as WorldAgentToolsController,
        },
        ctx,
      ),
    );
    const unregisterGuard = registerHostToolGuard(
      "messaging.world.security",
      createWorldHostToolGuard(controller as unknown as WorldAgentToolsController),
    );
    effect(() => {
      unregisterGuard();
      unregisterTools();
      controller.stop();
    });

    const routeDeps = {
      worldState: this.worldState,
      messagingHistory: this.messagingHistory,
      messagingRepo: this.messagingRepo,
      messaging: this.messaging,
      controller,
      credentialStorePath,
    };
    this.worldWebhooksRoutesGroup = worldWebhookRoutes(routeDeps);
    this.worldRoutesGroup = worldRoutes(routeDeps);
  }
}
