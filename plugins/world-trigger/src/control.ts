import type { PairRequest } from "./identity.js";
import { createServer } from "node:http";
import { check, identifier } from "./delivery.js";
import { positive, type SetHook } from "./manager.js";
import type { Worker } from "./worker.js";
import type { AccountEdit } from "./accounts.js";

export type Request =
  | { op: "artifact.ls" }
  | ({ op: "artifact.approve" } & import("./delegation.js").FileSelection)
  | { op: "binding.health" }
  | { op: "history.policy.get"; scopeKey: string }
  | {
      op: "history.policy.set";
      scopeKey: string;
      retain: boolean;
      maxMessages?: number;
      ttlMs?: number;
    }
  | { op: "history.query"; scopeKey: string; limit?: number; sinceMs?: number }
  | { op: "history.purge"; scopeKey: string; resetPolicy?: boolean }
  | ({ op: "identity.begin" } & PairRequest)
  | { op: "identity.ls" | "identity.pending" }
  | { op: "identity.confirm"; id: string; sender: string }
  | { op: "identity.revoke"; id: string }
  | { op: "account.ls"; account?: string }
  | ({ op: "account.set" } & AccountEdit)
  | { op: "account.pause" | "account.resume"; name: string; version: number; key: string }
  | {
      op: "ls";
      scope?: string;
      session?: string;
      messages?: boolean;
      current?: boolean;
      status?: boolean;
    }
  | ({ op: "set" } & Omit<SetHook, "scope"> & { scope?: string | { on: string; key: string } })
  | { op: "rm"; name: string; version: number }
  | { op: "rotate"; name?: string; version?: number; current?: boolean; event?: string };

export function secret(value: string | undefined) {
  check(value && /^[A-Za-z0-9_-]{32,128}$/.test(value), "missing_im_token");
  return value;
}

export function imPort(port = process.env.PENGUIN_IM_PORT ?? "17474") {
  check(/^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) <= 65535, "invalid_im_port");
  return Number(port);
}

// Session grants cannot name another Session, grant themselves access or
// reconfigure routes. They can rotate only from an authorized live input.
export function controls(
  worker: Worker,
  admin: string,
  grants: Record<string, string> = {},
  agent?: string,
  conversation = false,
  workerVersion?: string,
) {
  check(
    workerVersion === undefined || /^[0-9a-zA-Z._-]{1,120}$/.test(workerVersion),
    "invalid_worker_version",
  );
  secret(admin);
  const serviceTokens = new Set([process.env.WORLD_TOKEN, process.env.PENGUIN_API_TOKEN]);
  check(!serviceTokens.has(admin), "separate_service_tokens");
  if (agent !== undefined) {
    check(secret(agent) !== admin && !serviceTokens.has(agent), "separate_service_tokens");
    serviceTokens.add(agent);
  }
  check(grants && typeof grants === "object" && !Array.isArray(grants), "invalid_grant");
  const sessions = new Map<string, string>();
  for (const [session, token] of Object.entries(grants)) {
    check(
      typeof token === "string" &&
        secret(token) !== admin &&
        !serviceTokens.has(token) &&
        !sessions.has(token),
      "invalid_grant",
    );
    sessions.set(token, identifier(session));
  }
  async function handle(p: Request, session?: string) {
    const { manager } = worker;
    if (p.op === "ls") {
      if (p.status !== undefined)
        check(p.status === true && !p.messages && !p.current, "invalid_status");
      check(!session || !p.session || session === p.session, "denied");
      const filter = { session: session ?? p.session, scope: p.scope };
      if (p.current === true) {
        check(filter.session && !p.messages && p.scope === undefined, "current_session_required");
        return worker.context(identifier(filter.session));
      }
      let rows = manager.hooks.list({ session: filter.session });
      if (filter.scope !== undefined) {
        // An unassigned path must not let a Session query the World catalog
        // or distinguish an unknown scope from somebody else's private one.
        if (session && !rows.some((h) => h.scope === filter.scope)) return [];
        const row = await manager.resource(filter.scope);
        rows = manager.hooks
          .list({ session: filter.session })
          .filter((h) => h.key === row.key)
          .map((h) => ({ ...h, scope: row.on }));
      }
      if (!p.messages)
        return rows.map((h) => {
          const row = worker.watches?.describe(h) ?? h;
          // A grant may be gone while its shared Session is still mounted.
          // Expose only the fence on this already-authorized row. Aggregate
          // health cannot identify which window should offer a fresh Session.
          return p.status
            ? {
                ...row,
                activity: worker.activity.read(h),
                contextBlocked: manager.hooks.blocked(h.session),
              }
            : row;
        });
      check(filter.session, "session_required");
      return rows.map((h) =>
        h.observe ? { ...h, messages: worker.observations(h.name, h.session) } : h,
      );
    }
    if (p.op === "rotate" && p.current === true) {
      check(p.name === undefined && p.version === undefined, "current_only");
      check(session, "current_session_required");
      return worker.current(p.event === undefined ? undefined : identifier(p.event), session);
    }
    check(!session, "denied");
    const only = (...keys: string[]) =>
      check(
        Object.keys(p).every((k) => k === "op" || keys.includes(k)),
        "unexpected_option",
      );
    switch (p.op) {
      case "artifact.ls":
        only();
        check(worker.delegation, "delegation_disabled");
        return worker.delegation.pending();
      case "artifact.approve":
        only("event", "name", "version", "sender", "path");
        check(worker.delegation, "delegation_disabled");
        return worker.delegation.approveFile(p);
      case "binding.health":
        only();
        return workerVersion ? { ...(await worker.health()), workerVersion } : worker.health();
      case "history.policy.get":
        only("scopeKey");
        return manager.hooks.history.getPolicy(p.scopeKey);
      case "history.policy.set":
        only("scopeKey", "retain", "maxMessages", "ttlMs");
        return manager.hooks.history.setPolicy(p.scopeKey, {
          retain: p.retain,
          maxMessages: p.maxMessages,
          ttlMs: p.ttlMs,
        });
      case "history.query":
        only("scopeKey", "limit", "sinceMs");
        return manager.hooks.history.queryLocalHistory({
          scopeKey: p.scopeKey,
          limit: p.limit,
          sinceMs: p.sinceMs,
        });
      case "history.purge":
        only("scopeKey", "resetPolicy");
        check(
          p.resetPolicy === undefined || typeof p.resetPolicy === "boolean",
          "invalid_reset_policy",
        );
        return manager.hooks.history.purgeLocalHistory(p.scopeKey, {
          resetPolicy: p.resetPolicy === true,
        });
      case "identity.begin":
        only("name", "role", "targets", "version", "sender");
        return manager.beginPair(p);
      case "identity.confirm":
        only("id", "sender");
        return manager.confirmPair(identifier(p.id), p.sender);
      case "identity.ls":
        only();
        return manager.hooks.identity.list(manager.lease);
      case "identity.pending":
        only();
        return manager.hooks.identity.pending(manager.lease);
      case "identity.revoke":
        only("id");
        return { revoked: manager.hooks.identity.revoke(manager.lease, identifier(p.id)) };
      case "account.ls":
        only("account");
        return p.account === undefined
          ? manager.hooks.accounts.list()
          : manager.preview(identifier(p.account));
      case "account.set":
        only("account", "agent", "name", "selection", "version", "back");
        identifier(p.name);
        check(
          typeof p.selection === "string" && /^[a-f0-9]{64}$/.test(p.selection),
          "invalid_selection",
        );
        check(p.back === undefined || p.back === "none" || p.back === "origin", "invalid_return");
        return manager.enroll(p);
      case "account.pause":
      case "account.resume":
        only("name", "version", "key");
        check(typeof p.key === "string" && /^[a-f0-9]{64}$/.test(p.key), "invalid_scope_id");
        return manager.toggle(
          identifier(p.name),
          positive(p.version),
          p.key,
          p.op === "account.resume",
        );
      case "set": {
        if (p.scope === undefined) {
          check(
            Object.keys(p).every((k) => ["op", "name", "session", "version"].includes(k)),
            "session_change_only",
          );
          if (manager.hooks.get(p.name)?.on === "none")
            check(worker.watches, "output_host_required");
          const next = await manager.rebind(p.name, p.session, positive(p.version));
          return worker.watches?.refresh(next) ?? next;
        }
        if (p.on === "none") check(worker.watches, "output_host_required");
        // Old hosts reject a non-string path. Never let an optional top-level
        // field turn a checked selection into an unchecked name on downgrade.
        const selected = typeof p.scope === "string" ? undefined : p.scope;
        if (typeof p.scope !== "string")
          check(
            selected &&
              typeof selected.on === "string" &&
              typeof selected.key === "string" &&
              /^[a-f0-9]{64}$/.test(selected.key) &&
              Object.keys(selected).length === 2,
            "invalid_selection",
          );
        const h = await manager.set(
          { ...p, scope: typeof p.scope === "string" ? p.scope : p.scope.on },
          selected?.key,
        );
        return worker.watches?.refresh(h) ?? h;
      }
      case "rm": {
        const removed = manager.hooks.remove(identifier(p.name), positive(p.version));
        worker.watches?.sync();
        return removed;
      }
      case "rotate": {
        check(!p.current && p.event === undefined, "named_only");
        const h = await manager.rotate(identifier(p.name), positive(p.version));
        return worker.watches?.refresh(h) ?? h;
      }
      default:
        throw Error("unknown_operation");
    }
  }
  return createServer({ headersTimeout: 5000, requestTimeout: 5000 }, async (req, res) => {
    function send(code: number, data: unknown) {
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(data));
    }
    const key = /^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.authorization ?? "")?.[1];
    const session = key ? sessions.get(key) : undefined;
    const current =
      conversation && req.url === "/v1/current" && agent !== undefined && key === agent;
    const tool = agent !== undefined && key === agent && (req.url === "/v1/hook" || current);
    const owner = key === admin && req.url === "/v4/hook";
    const account = key === admin && req.url === "/v3/hook";
    if (
      req.method !== "POST" ||
      (!owner &&
        !account &&
        !current &&
        req.url !== "/v1/hook" &&
        req.url !== "/im/hook" &&
        req.url !== "/v2/hook") ||
      req.headers.origin ||
      req.headers["content-type"] !== "application/json" ||
      (key !== admin && !session && !tool)
    )
      return send(403, { error: "denied" });
    try {
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > 16384) return send(413, { error: "too_large" });
        parts.push(part);
      }
      const input = JSON.parse(Buffer.concat(parts).toString());
      if (!tool)
        check(
          (typeof input?.op === "string" &&
            (input.op.startsWith("identity.") ||
              input.op.startsWith("artifact.") ||
              input.op.startsWith("history.") ||
              input.op === "binding.health")) === owner,
          "unknown_operation",
        );
      if (!tool)
        check(
          (typeof input?.op === "string" && input.op.startsWith("account.")) === account,
          "unknown_operation",
        );
      if (req.url === "/v2/hook")
        check(
          input?.op === "set" || (input?.op === "ls" && input.status === true),
          "unknown_operation",
        );
      if (tool) {
        if (current) {
          try {
            return send(200, { result: await worker.agentAction(input) });
          } catch {
            return send(400, { error: "denied" });
          }
        }
        check(
          input?.op === "rotate" &&
            input.current === true &&
            typeof input.event === "string" &&
            /^[a-f0-9]{64}$/.test(input.event) &&
            Object.keys(input).length === 3,
          "denied",
        );
        return send(200, { result: await worker.agentRotate(input.event) });
      }
      const result = await handle(input, session);
      send(200, { result });
    } catch (err) {
      const reason = err instanceof Error ? err.message : "";
      send(400, { error: /^[a-z_]{1,48}$/.test(reason) ? reason : "hook_request_failed" });
    }
  });
}

export async function request(
  input: Request,
  port = imPort(),
  token = secret(process.env.PENGUIN_IM_TOKEN),
) {
  const v2 =
    (input.op === "ls" && input.status === true) ||
    (input.op === "set" &&
      (typeof input.scope !== "string" ||
        input.on === "none" ||
        input.back === "scope" ||
        input.emit !== undefined ||
        input.markdown !== undefined ||
        input.split !== undefined));
  const path =
    input.op.startsWith("identity.") ||
    input.op.startsWith("artifact.") ||
    input.op.startsWith("history.") ||
    input.op === "binding.health"
      ? "/v4/hook"
      : input.op.startsWith("account.")
        ? "/v3/hook"
        : v2
          ? "/v2/hook"
          : "/im/hook";
  const res = await fetch("http://127.0.0.1:" + port + path, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    redirect: "error",
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(30000),
  });
  const packet = (await res.json()) as { error?: string; result?: unknown };
  check(res.ok, packet.error ?? "im_unavailable");
  return packet.result;
}
