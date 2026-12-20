/**
 * World Overview & Account Management HTTP routes:
 * - `GET /overview`
 * - `POST /accounts/test`, `POST /accounts`, `DELETE /accounts/:name`
 * - `GET/POST/DELETE /accounts/:name/controllers`
 * - `PATCH /accounts/:name/security`, `PATCH /accounts/:name/granularity`
 *
 * ZERO imports from `../world-routes.js`.
 */
import type { Hono } from "hono";
import type { AppEnv } from "@prismshadow/penguin-library-http";
import { HttpError } from "@prismshadow/penguin-library-http";
import { WorldControllerError } from "../world-live-controller.js";
import { diagnoseBotSetupFallback } from "../world-capabilities.js";
import {
  normalizeWorldControllers,
  normalizeWorldGroupJoinPolicy,
  normalizeWorldMemberToolPolicy,
  normalizeWorldSessionGranularity,
  normalizeWorldTurnProgressMode,
  type WorldAccountTestRequest,
  type WorldDiagnosticResult,
  type WorldMemberToolPolicy,
  type WorldSessionGranularity,
  type WorldTurnProgressMode,
} from "../world-vocabulary.js";
import {
  badRequest,
  buildOverview,
  deriveBotIdFromCredentials,
  hasSecretCredential,
  isWorldBackMode,
  isWorldOnMode,
  isWorldPlatform,
  legacyRowHasCredentials,
  optionalBoolean,
  optionalString,
  parseCredentialsInput,
  parseReposList,
  persistLegacyCredentials,
  PLATFORM_LABELS,
  readJson,
  requireString,
  rethrowControllerError,
  safeDecodeParam,
  sanitizeSlug,
  type RouteFallbackState,
  type WorldRouteDeps,
} from "./shared.js";

export function registerOverviewRoutes(
  app: Hono<AppEnv>,
  deps: WorldRouteDeps,
  fallbackState: RouteFallbackState,
): void {
  app.get("/overview", (c) => c.json(buildOverview(deps, fallbackState)));

  // ---- Agent-to-Bot Account autoSession rules & Staged Connection Test ----

  app.post("/accounts/test", async (c) => {
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const credentials = parseCredentialsInput((body as { credentials?: unknown }).credentials);
    const rawBotId = optionalString(body, "botId", { maxLen: 200 })?.trim() ?? "";
    const topAppId = optionalString(body, "appId", { maxLen: 200 })?.trim();
    const derivedBotId =
      rawBotId ||
      deriveBotIdFromCredentials(rawPlatform, credentials) ||
      (rawPlatform === "github" ? topAppId : undefined) ||
      "";
    const botId =
      derivedBotId ||
      (rawPlatform === "discord" && Boolean(credentials?.botToken || credentials?.token)
        ? "discord-pending"
        : "");
    if (!botId) {
      throw badRequest("缺少 botId（或可自动识别身份的机器人 Token / GitHub App ID）。");
    }
    const botLabel = optionalString(body, "botLabel", { maxLen: 120 })?.trim();
    const agentId = optionalString(body, "agentId", { maxLen: 200 })?.trim();
    const liveProbe = optionalBoolean(body, "liveProbe");
    const apiBaseUrl = optionalString(body, "apiBaseUrl", { maxLen: 500 })?.trim();
    const gatewayUrl = optionalString(body, "gatewayUrl", { maxLen: 500 })?.trim();

    const testReq: WorldAccountTestRequest = {
      platform: rawPlatform,
      botId,
      ...(botLabel ? { botLabel } : {}),
      ...(agentId ? { agentId } : {}),
      ...(credentials ? { credentials } : {}),
      ...(liveProbe !== undefined ? { liveProbe } : {}),
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
      ...(gatewayUrl ? { gatewayUrl } : {}),
    };

    const key = `${rawPlatform}:${botId}`;
    const legacyHasCreds = (deps.messagingRepo?.listAll() ?? []).some(
      (row) =>
        row.channel === rawPlatform &&
        row.accountId === botId &&
        legacyRowHasCredentials(row.channel, row.config),
    );

    if (deps.controller) {
      if (legacyHasCreds && !deps.controller.hasBotCredentials(rawPlatform, botId)) {
        deps.controller.markBotCredentialsSaved(rawPlatform, botId, true);
      }
      const result = await deps.controller.testAccountConnectionLive(testReq);
      return c.json(result, 200);
    }

    const hasCredentials = fallbackState.credentialPresence.get(key) === true || legacyHasCreds;
    const receiverReady = deps.worldState
      .listAccounts()
      .some((a) => a.enabled && a.platform === rawPlatform && a.botId === botId);
    const hasBindings = deps.worldState
      .listBindings()
      .some((b) => b.enabled && b.platform === rawPlatform && b.botId === botId);
    const discoveredCount = deps.worldState
      .listDiscoveredScopes()
      .filter((d) => d.platform === rawPlatform && d.botId === botId).length;
    const result = diagnoseBotSetupFallback(testReq, {
      hasCredentials,
      receiverReady,
      hasBindings,
      discoveredCount,
    });
    fallbackState.diagnostics.set(key, result);
    return c.json(result, 200);
  });

  app.post("/accounts", async (c) => {
    const body = await readJson(c);
    const rawPlatform = (body as { platform?: unknown }).platform;
    if (!isWorldPlatform(rawPlatform)) {
      throw badRequest("platform 必须为 qq、feishu、telegram、discord、wechat 或 github 之一。");
    }
    const credentials = parseCredentialsInput((body as { credentials?: unknown }).credentials);
    const rawBotId = optionalString(body, "botId", { maxLen: 200 })?.trim() ?? "";
    const rawConfig = (body as { config?: unknown }).config;
    const config =
      rawConfig !== null && typeof rawConfig === "object" && !Array.isArray(rawConfig)
        ? (rawConfig as Record<string, unknown>)
        : {};
    const cfgAppId = typeof config.appId === "string" && config.appId.trim() !== "" ? config.appId.trim() : undefined;
    const topAppId = optionalString(body, "appId", { maxLen: 200 })?.trim();
    const botId =
      rawBotId ||
      deriveBotIdFromCredentials(rawPlatform, credentials) ||
      (rawPlatform === "github" ? (topAppId ?? cfgAppId) : undefined) ||
      "";
    if (!botId) {
      throw badRequest("缺少 botId（对于 Discord/Telegram/GitHub，也可通过 Token 或 App ID 自动识别）。");
    }
    const agentId = requireString(body, "agentId", { minLen: 1, maxLen: 200 }).trim();
    const botLabel =
      optionalString(body, "botLabel", { maxLen: 120 })?.trim() ||
      `${PLATFORM_LABELS[rawPlatform]} 机器人 (${botId})`;
    const rawName = optionalString(body, "name", { maxLen: 120 })?.trim();
    const name = rawName ? sanitizeSlug(rawName) : sanitizeSlug(`${rawPlatform}-${botId}`);

    const defaultOnRaw = (body as { defaultOn?: unknown }).defaultOn;
    if (defaultOnRaw !== undefined && !isWorldOnMode(defaultOnRaw)) {
      throw badRequest("defaultOn 必须为 off、mention 或 all。");
    }
    const defaultBackRaw = (body as { defaultBack?: unknown }).defaultBack;
    if (defaultBackRaw !== undefined && !isWorldBackMode(defaultBackRaw)) {
      throw badRequest("defaultBack 必须为 off、reply 或 send。");
    }
    const rawGranularity = (body as { sessionGranularity?: unknown }).sessionGranularity;
    if (
      rawGranularity !== undefined &&
      rawGranularity !== "per_channel" &&
      rawGranularity !== "per_account"
    ) {
      throw badRequest('sessionGranularity 必须为 "per_channel" 或 "per_account"。');
    }
    const rawGroupJoinPolicy = (body as { groupJoinPolicy?: unknown }).groupJoinPolicy;
    if (
      rawGroupJoinPolicy !== undefined &&
      rawGroupJoinPolicy !== "discover_only" &&
      rawGroupJoinPolicy !== "auto_session"
    ) {
      throw badRequest('groupJoinPolicy 必须为 "discover_only" 或 "auto_session"。');
    }
    const rawTurnProgressMode = (body as { turnProgressMode?: unknown }).turnProgressMode;
    if (
      rawTurnProgressMode !== undefined &&
      rawTurnProgressMode !== "off" &&
      rawTurnProgressMode !== "reaction" &&
      rawTurnProgressMode !== "live_edit"
    ) {
      throw badRequest('turnProgressMode 必须为 "off"、"reaction" 或 "live_edit"。');
    }

    const autoSession = optionalBoolean(body, "autoSession") ?? true;
    const retainHistory = optionalBoolean(body, "retainHistory") ?? false;
    const enabled = optionalBoolean(body, "enabled") ?? true;
    const sessionId = optionalString(body, "sessionId", { maxLen: 200 })?.trim();
    const runDiagnostic = optionalBoolean(body, "runDiagnostic") ?? false;
    const liveProbe = optionalBoolean(body, "liveProbe");
    const topLiveTransport = optionalBoolean(body, "liveTransport");
    const topApiBaseUrl = optionalString(body, "apiBaseUrl", { maxLen: 500 })?.trim();
    const topGatewayUrl = optionalString(body, "gatewayUrl", { maxLen: 500 })?.trim();
    const topInstallationId = optionalString(body, "installationId", { maxLen: 100 })?.trim();
    const topRepos = parseReposList((body as { repos?: unknown }).repos);
    const existingAccount = deps.worldState
      .listAccounts()
      .find((a) => a.name === name || (a.platform === rawPlatform && a.botId === botId));
    const existingSafeConfig: Record<string, unknown> = existingAccount
      ? Object.fromEntries(
          Object.entries(existingAccount.config ?? {}).filter(([k]) => !/secret|token|password|key|pem/i.test(k)),
        )
      : {};
    // Never persist raw secret fields (`appSecret`, `token`, `botToken`, `privateKeyPem`, `privateKeyPath`)
    // via the World account metadata route. Non-secret metadata (`liveTransport`, `apiBaseUrl`, `gatewayUrl`,
    // `appId`, `installationId`, `repos`, `sessionGranularity`) is preserved safely and merged with existing config.
    const incomingSafeConfig: Record<string, unknown> = Object.fromEntries(
      Object.entries(config).filter(([k]) => !/secret|token|password|key|pem/i.test(k)),
    );
    const safeConfig: Record<string, unknown> = {
      ...existingSafeConfig,
      ...incomingSafeConfig,
    };
    if (topLiveTransport !== undefined) safeConfig.liveTransport = topLiveTransport;
    if (topApiBaseUrl) safeConfig.apiBaseUrl = topApiBaseUrl;
    if (topGatewayUrl) safeConfig.gatewayUrl = topGatewayUrl;
    if (rawGranularity !== undefined) safeConfig.sessionGranularity = rawGranularity;
    else if (typeof safeConfig.sessionGranularity === "string") {
      safeConfig.sessionGranularity = normalizeWorldSessionGranularity(safeConfig.sessionGranularity);
    }
    if (rawGroupJoinPolicy !== undefined) safeConfig.groupJoinPolicy = rawGroupJoinPolicy;
    else if (typeof safeConfig.groupJoinPolicy === "string") {
      safeConfig.groupJoinPolicy = normalizeWorldGroupJoinPolicy(safeConfig.groupJoinPolicy);
    }
    if (rawTurnProgressMode !== undefined) safeConfig.turnProgressMode = rawTurnProgressMode;
    else if (typeof safeConfig.turnProgressMode === "string") {
      safeConfig.turnProgressMode = normalizeWorldTurnProgressMode(safeConfig.turnProgressMode);
    }
    const effectiveAppId = credentials?.appId ?? topAppId;
    if (effectiveAppId) safeConfig.appId = effectiveAppId;
    const effectiveInstallationId = credentials?.installationId ?? topInstallationId;
    if (effectiveInstallationId) safeConfig.installationId = effectiveInstallationId;
    const effectiveRepos = credentials?.repos ?? topRepos ?? parseReposList(config.repos);
    if (effectiveRepos) safeConfig.repos = effectiveRepos;

    const key = `${rawPlatform}:${botId}`;
    const suppliedSecret = hasSecretCredential(credentials);
    if (suppliedSecret && credentials) {
      fallbackState.credentialPresence.set(key, true);
      deps.controller?.saveBotCredentials(rawPlatform, botId, credentials);
      persistLegacyCredentials(deps, rawPlatform, botId, sessionId, credentials);
    }

    const account = deps.worldState.upsertAccount({
      name,
      platform: rawPlatform,
      botId,
      botLabel,
      agentId,
      autoSession,
      defaultOn: defaultOnRaw ?? "mention",
      defaultBack: defaultBackRaw ?? "reply",
      retainHistory,
      enabled,
      config: safeConfig,
    });
    if (deps.controller) {
      await deps.controller.syncAsync();
    }

    const legacyHasCreds = (deps.messagingRepo?.listAll() ?? []).some(
      (row) =>
        row.channel === rawPlatform &&
        row.accountId === botId &&
        legacyRowHasCredentials(row.channel, row.config),
    );
    const hasCredentials = Boolean(
      deps.controller?.hasBotCredentials(rawPlatform, botId) ||
        fallbackState.credentialPresence.get(key) ||
        legacyHasCreds,
    );

    const effectiveApiBaseUrl =
      topApiBaseUrl ||
      (typeof safeConfig.apiBaseUrl === "string" ? safeConfig.apiBaseUrl : undefined);
    const effectiveGatewayUrl =
      topGatewayUrl ||
      (typeof safeConfig.gatewayUrl === "string" ? safeConfig.gatewayUrl : undefined);

    let diagnostic: WorldDiagnosticResult | undefined;
    if (credentials || runDiagnostic) {
      const testReq: WorldAccountTestRequest = {
        platform: rawPlatform,
        botId,
        botLabel,
        agentId,
        ...(credentials ? { credentials } : {}),
        ...(liveProbe !== undefined ? { liveProbe } : {}),
        ...(effectiveApiBaseUrl ? { apiBaseUrl: effectiveApiBaseUrl } : {}),
        ...(effectiveGatewayUrl ? { gatewayUrl: effectiveGatewayUrl } : {}),
      };
      if (deps.controller) {
        diagnostic = await deps.controller.testAccountConnectionLive(testReq);
      } else {
        diagnostic = diagnoseBotSetupFallback(testReq, {
          hasCredentials,
          receiverReady: enabled,
        });
        fallbackState.diagnostics.set(key, diagnostic);
      }
    }

    return c.json({ account, hasCredentials, ...(diagnostic ? { diagnostic } : {}) }, 201);
  });

  app.delete("/accounts/:name", async (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const removed = deps.worldState.deleteAccount(name);
    if (!removed) {
      throw new HttpError(404, "world_account_not_found", "未找到对应的机器人整号绑定规则。");
    }
    if (deps.controller) {
      await deps.controller.syncAsync();
    }
    return c.json({ ok: true, name });
  });

  // ---- Trusted Controllers (Human Owners / Revoke) ----

  app.get("/accounts/:name/controllers", (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const account = deps.worldState.findAccount(name);
    if (!account) {
      throw new HttpError(404, "world_account_not_found", `未找到机器人账号「${name}」。`);
    }
    const controllers = deps.controller
      ? deps.controller.listBotControllers(account.platform, account.botId)
      : normalizeWorldControllers(account.config.controllers);
    const recentSpeakers = deps.controller
      ? deps.controller.listBotRecentSpeakers(account.platform, account.botId)
      : deps.worldState
          .listRecentSpeakers({ platform: account.platform, botId: account.botId })
          .map((sp) => ({
            ...sp,
            isTrusted: controllers.some((ctrl) => ctrl.senderId === sp.senderId),
          }));
    return c.json({
      accountName: account.name,
      platform: account.platform,
      botId: account.botId,
      controllers,
      recentSpeakers,
    });
  });

  app.post("/accounts/:name/controllers", async (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const body = await readJson(c);
    const senderId = requireString(body, "senderId", { minLen: 1, maxLen: 200 }).trim();
    const label = optionalString(body, "label", { maxLen: 120 })?.trim();
    const sourceScopeKey = optionalString(body, "sourceScopeKey", { maxLen: 240 })?.trim();
    const sourceChatLabel = optionalString(body, "sourceChatLabel", { maxLen: 120 })?.trim();

    if (deps.controller) {
      try {
        const res = deps.controller.grantAccountController(name, {
          senderId,
          ...(label ? { label } : {}),
          ...(sourceScopeKey ? { sourceScopeKey } : {}),
          ...(sourceChatLabel ? { sourceChatLabel } : {}),
        });
        return c.json(
          {
            ok: true,
            accountName: res.account.name,
            controllers: res.controllers,
            recentSpeakers: deps.controller.listBotRecentSpeakers(
              res.account.platform,
              res.account.botId,
            ),
          },
          201,
        );
      } catch (err) {
        if (err instanceof WorldControllerError) {
          throw new HttpError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }

    const account = deps.worldState.findAccount(name);
    if (!account) {
      throw new HttpError(404, "world_account_not_found", `未找到机器人账号「${name}」。`);
    }
    const existing = normalizeWorldControllers(account.config.controllers);
    const nextControllers = [
      ...existing.filter((item) => item.senderId !== senderId),
      {
        senderId,
        ...(label ? { label } : {}),
        ...(sourceScopeKey ? { sourceScopeKey } : {}),
        ...(sourceChatLabel ? { sourceChatLabel } : {}),
        grantedAt: new Date().toISOString(),
      },
    ];
    deps.worldState.upsertAccount({
      name: account.name,
      platform: account.platform,
      botId: account.botId,
      botLabel: account.botLabel,
      agentId: account.agentId,
      autoSession: account.autoSession,
      defaultOn: account.defaultOn,
      defaultBack: account.defaultBack,
      retainHistory: account.retainHistory,
      enabled: account.enabled,
      config: { ...account.config, controllers: nextControllers },
    });
    const recentSpeakers = deps.worldState
      .listRecentSpeakers({ platform: account.platform, botId: account.botId })
      .map((sp) => ({
        ...sp,
        isTrusted: nextControllers.some((ctrl) => ctrl.senderId === sp.senderId),
      }));
    return c.json({ ok: true, accountName: account.name, controllers: nextControllers, recentSpeakers }, 201);
  });

  app.delete("/accounts/:name/controllers/:senderId", (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const senderId = safeDecodeParam(c.req.param("senderId")).trim();
    if (!senderId) throw badRequest("senderId 不能为空。");

    if (deps.controller) {
      try {
        const res = deps.controller.revokeAccountController(name, senderId);
        return c.json({
          ok: true,
          removed: res.removed,
          accountName: res.account.name,
          controllers: res.controllers,
          recentSpeakers: deps.controller.listBotRecentSpeakers(
            res.account.platform,
            res.account.botId,
          ),
        });
      } catch (err) {
        if (err instanceof WorldControllerError) {
          throw new HttpError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }

    const account = deps.worldState.findAccount(name);
    if (!account) {
      throw new HttpError(404, "world_account_not_found", `未找到机器人账号「${name}」。`);
    }
    const existing = normalizeWorldControllers(account.config.controllers);
    const nextControllers = existing.filter((item) => item.senderId !== senderId);
    const removed = nextControllers.length !== existing.length;
    deps.worldState.upsertAccount({
      name: account.name,
      platform: account.platform,
      botId: account.botId,
      botLabel: account.botLabel,
      agentId: account.agentId,
      autoSession: account.autoSession,
      defaultOn: account.defaultOn,
      defaultBack: account.defaultBack,
      retainHistory: account.retainHistory,
      enabled: account.enabled,
      config: { ...account.config, controllers: nextControllers },
    });
    const recentSpeakers = deps.worldState
      .listRecentSpeakers({ platform: account.platform, botId: account.botId })
      .map((sp) => ({
        ...sp,
        isTrusted: nextControllers.some((ctrl) => ctrl.senderId === sp.senderId),
      }));
    return c.json({ ok: true, removed, accountName: account.name, controllers: nextControllers, recentSpeakers });
  });

  app.patch("/accounts/:name/security", async (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const body = await readJson(c);
    const rawPolicy = (body as { memberToolPolicy?: unknown }).memberToolPolicy;
    const rawProgressMode = (body as { turnProgressMode?: unknown }).turnProgressMode;

    if (rawPolicy === undefined && rawProgressMode === undefined) {
      throw badRequest("请至少提供 memberToolPolicy 或 turnProgressMode 之一。");
    }

    let policy: WorldMemberToolPolicy | undefined;
    if (rawPolicy !== undefined) {
      if (
        rawPolicy !== "chat_only" &&
        rawPolicy !== "workspace_readonly" &&
        rawPolicy !== "inherit"
      ) {
        throw badRequest('memberToolPolicy 必须为 "chat_only"、"workspace_readonly" 或 "inherit"。');
      }
      policy = rawPolicy;
    }

    let turnProgressMode: WorldTurnProgressMode | undefined;
    if (rawProgressMode !== undefined) {
      if (
        rawProgressMode !== "off" &&
        rawProgressMode !== "reaction" &&
        rawProgressMode !== "live_edit"
      ) {
        throw badRequest('turnProgressMode 必须为 "off"、"reaction" 或 "live_edit"。');
      }
      turnProgressMode = rawProgressMode;
    }

    if (deps.controller) {
      try {
        const res = deps.controller.setAccountSecuritySettings(name, {
          ...(policy !== undefined ? { memberToolPolicy: policy } : {}),
          ...(turnProgressMode !== undefined ? { turnProgressMode } : {}),
        });
        return c.json({
          ok: true,
          accountName: res.account.name,
          memberToolPolicy: res.memberToolPolicy,
          turnProgressMode: res.turnProgressMode,
        });
      } catch (err) {
        if (err instanceof WorldControllerError) {
          throw new HttpError(err.statusCode, err.code, err.message);
        }
        throw err;
      }
    }

    const account = deps.worldState.findAccount(name);
    if (!account) {
      throw new HttpError(404, "world_account_not_found", `未找到机器人账号「${name}」。`);
    }
    const nextPolicy = policy ?? normalizeWorldMemberToolPolicy(account.config.memberToolPolicy);
    const nextProgress =
      turnProgressMode ??
      normalizeWorldTurnProgressMode(account.turnProgressMode ?? account.config.turnProgressMode);
    deps.worldState.upsertAccount({
      name: account.name,
      platform: account.platform,
      botId: account.botId,
      botLabel: account.botLabel,
      agentId: account.agentId,
      autoSession: account.autoSession,
      defaultOn: account.defaultOn,
      defaultBack: account.defaultBack,
      retainHistory: account.retainHistory,
      enabled: account.enabled,
      config: {
        ...account.config,
        memberToolPolicy: nextPolicy,
        turnProgressMode: nextProgress,
      },
    });
    return c.json({
      ok: true,
      accountName: account.name,
      memberToolPolicy: nextPolicy,
      turnProgressMode: nextProgress,
    });
  });

  app.patch("/accounts/:name/granularity", async (c) => {
    const name = safeDecodeParam(c.req.param("name")).trim();
    const body = await readJson(c);
    const rawGranularity = (body as { sessionGranularity?: unknown }).sessionGranularity;
    if (rawGranularity !== "per_channel" && rawGranularity !== "per_account") {
      throw badRequest('sessionGranularity 必须为 "per_channel" 或 "per_account"。');
    }
    const granularity: WorldSessionGranularity = rawGranularity;

    if (deps.controller) {
      try {
        const res = deps.controller.setAccountSessionGranularity(name, granularity);
        return c.json({
          ok: true,
          accountName: res.account.name,
          sessionGranularity: res.sessionGranularity,
          ...(res.accountSessionId ? { accountSessionId: res.accountSessionId } : {}),
        });
      } catch (err) {
        rethrowControllerError(err);
      }
    }

    const account = deps.worldState.findAccount(name);
    if (!account) {
      throw new HttpError(404, "world_account_not_found", `未找到机器人账号「${name}」。`);
    }
    const updated = deps.worldState.upsertAccount({
      name: account.name,
      platform: account.platform,
      botId: account.botId,
      botLabel: account.botLabel,
      agentId: account.agentId,
      autoSession: account.autoSession,
      defaultOn: account.defaultOn,
      defaultBack: account.defaultBack,
      retainHistory: account.retainHistory,
      enabled: account.enabled,
      config: { ...account.config, sessionGranularity: granularity },
    });
    return c.json({
      ok: true,
      accountName: updated.name,
      sessionGranularity: updated.sessionGranularity ?? granularity,
      ...(updated.accountSessionId ? { accountSessionId: updated.accountSessionId } : {}),
    });
  });
}
