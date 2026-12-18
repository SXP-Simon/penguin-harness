import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import type { ClassCtx } from "@prismshadow/penguin-core/plugin";

function required(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) throw Error("invalid_hook_config");
  return value;
}
function port(value: unknown) {
  const n = required(value, /^[1-9][0-9]{0,4}$/);
  if (Number(n) > 65535) throw Error("invalid_hook_port");
  return n;
}
function path(value: unknown) {
  if (typeof value !== "string" || !isAbsolute(value)) throw Error("absolute_path_required");
  return resolve(value);
}

// Only server-side configuration can select the trusted program and database.
// The agent never receives these arguments, any platform secret or the admin key.
export function hookPlan(env: NodeJS.ProcessEnv) {
  const config = JSON.parse(env.PENGUIN_WORLD_HOOK ?? "{}");
  const id = /^[a-zA-Z0-9_-]{1,128}$/;
  const secret = /^[a-zA-Z0-9_-]{32,128}$/;
  const home = path(env.PENGUIN_HOME);
  const cli = path(env.PENGUIN_WORLD_CLI ?? env.PENGUIN_CLI_ENTRY);
  const host = port(env.PORT);
  const runtime = port(env.WORLD_PORT ?? "17473");
  const control = port(env.WORLD_HOOK_PORT ?? "17474");
  const token = required(env.WORLD_HOOK_TOKEN, secret);
  const world = required(env.WORLD_TOKEN, secret);
  let agentEnv: NodeJS.ProcessEnv = {};
  const profile = env.WORLD_AGENT_PROFILE;
  const delegated = profile === "delegated" && env.PENGUIN_IM_DELEGATED === "1";
  if (profile !== undefined && profile !== "conversation" && !delegated)
    throw Error("invalid_agent_profile");
  if (profile || env.WORLD_AGENT_ENTRY !== undefined || env.WORLD_AGENT_TOKEN !== undefined) {
    const tool = required(env.WORLD_AGENT_TOKEN, secret);
    if ([token, world, env.PENGUIN_API_TOKEN].includes(tool)) throw Error("agent_token_conflict");
    agentEnv = {
      ...(delegated ? { PENGUIN_IM_DELEGATED: "1" } : {}),
      WORLD_AGENT_ENTRY: path(env.WORLD_AGENT_ENTRY),
      WORLD_AGENT_TOKEN: tool,
      ...(profile ? { WORLD_AGENT_PROFILE: profile } : {}),
    };
  }
  if (
    new Set([host, runtime, control]).size !== 3 ||
    token === world ||
    [token, world].includes(env.PENGUIN_API_TOKEN ?? "")
  )
    throw Error("hook_endpoint_conflict");
  const args = [
    cli,
    "im",
    "serve",
    "--db",
    path(config.db),
    "--project-id",
    required(config.projectId, id),
    "--agent-id",
    required(config.agentId, id),
    "--workspace",
    path(config.workspace),
    "--port",
    host,
  ];
  const childEnv: NodeJS.ProcessEnv = {
    PATH: env.PATH,
    SystemRoot: env.SystemRoot,
    TEMP: env.TEMP,
    TMP: env.TMP,
    HOME: env.HOME,
    USERPROFILE: env.USERPROFILE,
    LANG: env.LANG,
    PENGUIN_HOME: home,
    PENGUIN_WORLD_MANAGED: "1",
    PENGUIN_IM_HANDSHAKE: env.PENGUIN_WORLD_DEMO === "1" ? "demo" : "live",
    ELECTRON_RUN_AS_NODE: "1",
    WORLD_PORT: runtime,
    WORLD_TOKEN: world,
    PENGUIN_IM_PORT: control,
    PENGUIN_IM_TOKEN: token,
    ...agentEnv,
    ...(env.PENGUIN_IM_COMMANDS !== undefined
      ? { PENGUIN_IM_COMMANDS: env.PENGUIN_IM_COMMANDS }
      : {}),
    ...(env.PENGUIN_IM_GRANTS ? { PENGUIN_IM_GRANTS: env.PENGUIN_IM_GRANTS } : {}),
  };
  return { args, env: childEnv, port: Number(control) };
}

type Plan = ReturnType<typeof hookPlan>;
type Launch = (plan: Plan) => ChildProcess;
const launch: Launch = (plan) =>
  spawn(process.execPath, plan.args, {
    env: plan.env,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
    shell: false,
  });

// Startup and a bounded restart loop are separate. A configuration error
// never holds up the rest of Penguin indefinitely. A final release cannot
// restart the child or close the process of a newer registration.
function supervise(plan: Plan, start: Launch) {
  let child: ChildProcess | undefined;
  let retry: NodeJS.Timeout | undefined;
  let stopped = false;
  let failures = 0;
  let online = false;
  // 'online' records whether startup ever succeeded. Only the current
  // child's handshake can satisfy a new or overlapping plugin setup.
  let acknowledged: ChildProcess | undefined;
  let terminal: Error | undefined;
  const waiters = new Set<(error?: Error) => void>();
  const settle = (error?: Error) => {
    terminal = error;
    for (const complete of waiters) complete(error);
    waiters.clear();
  };
  const connected = () => !stopped && !!child && child === acknowledged;
  const waitReady = () =>
    new Promise<void>((resolve, reject) => {
      if (terminal) return reject(terminal);
      if (connected()) return resolve();
      waiters.add((error) => (error ? reject(error) : resolve()));
    });
  const run = () => {
    if (stopped) return;
    let current: ChildProcess;
    try {
      current = start(plan);
    } catch {
      return failed();
    }
    child = current;
    let startedAt = 0;
    let retired = false;
    const retire = () => {
      retired = true;
      if (acknowledged === current) acknowledged = undefined;
    };
    current.once("exit", retire);
    current.once("disconnect", retire);
    const timer = setTimeout(() => {
      if (child !== current || startedAt || stopped) return;
      retire();
      if (!online) settle(Error("hook_start_failed"));
      current.kill();
    }, 20000);
    timer.unref();
    current.on(
      "message",
      (
        m: { type?: string; port?: number; protocol?: { major?: number; mode?: string } } | null,
      ) => {
        if (
          child !== current ||
          retired ||
          stopped ||
          terminal ||
          m?.type !== "world-hook-ready" ||
          m.port !== plan.port
        )
          return;
        if (startedAt) return;
        if (m.protocol?.major !== 1 || m.protocol.mode !== plan.env.PENGUIN_IM_HANDSHAKE) {
          clearTimeout(timer);
          retire();
          if (!online) settle(Error("incompatible_hook_worker"));
          current.kill();
          return;
        }
        clearTimeout(timer);
        startedAt = Date.now();
        online = true;
        acknowledged = current;
        settle();
      },
    );
    const ended = () => {
      clearTimeout(timer);
      if (child !== current) return;
      child = undefined;
      acknowledged = undefined;
      if (startedAt && Date.now() - startedAt >= 60000) failures = 0;
      failed();
    };
    current.once("close", ended);
    current.on("error", () => {
      if (!current.pid) ended();
    });
  };
  const failed = () => {
    if (stopped) return;
    if (terminal) return;
    if (!online) return settle(Error("hook_start_failed"));
    if (++failures > 3) {
      settle(Error("hook_worker_suspended"));
      console.warn("[world-receiver] hook worker suspended after repeated exits");
      return;
    }
    console.warn("[world-receiver] hook worker exited, retry scheduled");
    retry = setTimeout(run, 250 * 2 ** (failures - 1));
    retry.unref();
  };
  run();
  return {
    waitReady,
    connected,
    suspended: () => terminal?.message === "hook_worker_suspended",
    stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(retry);
      settle(Error("hook_stopped"));
      const last = child;
      if (last) {
        try {
          if (last.connected) last.send("world-hook-stop", () => {});
        } catch {
          // The IPC channel may close between the connected check and send.
        }
        const timer = setTimeout(() => {
          if (child === last) last.kill();
        }, 3000);
        timer.unref();
        last.once("close", () => clearTimeout(timer));
      }
    },
  };
}

const key = "world-receiver:hooks:v1";
type Lease = {
  fingerprint: string;
  refs: number;
  readonly ready: Promise<void>;
  connected?(): boolean;
  suspended?(): boolean;
  remove(): void;
};

export async function acquireHooks(
  resources: ClassCtx["resources"],
  env: NodeJS.ProcessEnv,
  start: Launch = launch,
) {
  const plan = hookPlan(env);
  const fingerprint = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
  let owned = resources.claim<Lease>(key);
  if (owned && owned.fingerprint !== fingerprint) throw Error("hook_profile_conflict");
  if (owned?.suspended?.()) {
    // Retire a failed registration only on an explicit new setup. HotResources
    // ties removal to registration identity, including late releases.
    owned.remove();
    owned = undefined;
  }
  if (!owned) {
    const service = supervise(plan, start);
    const lease: Lease = {
      fingerprint,
      refs: 0,
      get ready() {
        return service.waitReady();
      },
      connected: service.connected,
      suspended: service.suspended,
      remove: () => {},
    };
    lease.remove = resources.register(key, lease, service.stop);
    owned = lease;
  }
  const active = owned;
  active.refs++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (--active.refs === 0) active.remove();
  };
  try {
    // Recheck after awaiting: a child can exit after IPC but before the
    // setup continuation runs. Older v1 leases only exposed ready.
    do {
      await active.ready;
    } while (active.connected?.() === false);
    return release;
  } catch (error) {
    release();
    throw error;
  }
}
