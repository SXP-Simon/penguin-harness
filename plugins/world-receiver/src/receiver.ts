import type { ClassCtx } from "@prismshadow/penguin-core/plugin";
import { once } from "node:events";
import type { Server } from "node:http";

// Local development only. The operator places the trusted World runtime next
// to this plugin. It is not fetched from a Project, a URL or a chat event.
async function load() {
  const entry = new URL("../local-world/server.mjs", import.meta.url);
  return (await import(entry.href)).server as (token: string) => Server;
}

const key = "world-receiver:operator:v2";
type Lease = { port: number; token: string; profile: string; refs: number; ready: Promise<Server> };

async function listen(port: number, token: string, factory: typeof load) {
  const serve = await factory();
  const server = serve(token);
  try {
    server.listen({ host: "127.0.0.1", port, exclusive: true });
    await once(server, "listening");
    return server;
  } catch (error) {
    server.close();
    throw error;
  }
}

export async function acquire(
  resources: ClassCtx["resources"],
  env: NodeJS.ProcessEnv,
  factory = load,
  profile = "demo",
): Promise<(() => void) & { server: Server }> {
  const token = env.WORLD_TOKEN;
  const port = Number(env.WORLD_PORT ?? "17473");
  if (!token || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw Error("invalid_token");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("invalid_port");

  // Reserve before any await. Concurrent boots join one attempt. Registration
  // identity protects a later generation against a stale release.
  let active = resources.claim<Lease & { remove(): void }>(key);
  if (active && (active.port !== port || active.token !== token || active.profile !== profile))
    throw Error("receiver_conflict");
  if (!active) {
    let closed = false;
    let bound: Server | undefined;
    const close = (s: Server) => {
      s.emit("world-stop");
      s.close();
      s.closeAllConnections();
    };
    const ready = listen(port, token, factory).then((s) => {
      if (closed) {
        close(s);
        throw Error("receiver_stopped");
      }
      bound = s;
      return s;
    });
    const lease = { port, token, profile, refs: 0, ready, remove: () => {} };
    lease.remove = resources.register(key, lease, () => {
      closed = true;
      if (bound) close(bound);
    });
    active = lease;
  }
  const current = active;
  current.refs++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (--current.refs === 0) current.remove();
  };
  try {
    return Object.assign(release, { server: await current.ready });
  } catch (error) {
    release();
    throw error;
  }
}
