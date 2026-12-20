import { once } from "node:events";
import { resolve } from "node:path";
import type { Command } from "commander";
import type { CliCommandContext } from "@prismshadow/penguin-core/cli";
import { Hooks } from "./hooks.js";
import { preflight } from "./dispatch.js";
import { Manager } from "./manager.js";
import { Worker } from "./worker.js";
import { commands } from "./command-map.js";
import { lifetime, workerLock } from "./lifetime.js";
import { check, identifier } from "./delivery.js";
import { controls, imPort, request, secret, type Request } from "./control.js";

export function registerIM(
  command: Command,
  ctx: CliCommandContext & { readonly workerVersion?: string },
  call: (x: Request) => Promise<unknown> = request,
) {
  const write = (x: unknown) => ctx.stdout.write(JSON.stringify(x) + "\n");
  const invoke = async (p: Request) => {
    write(await call(p));
  };
  const hook = command.command("hook").description("Manage persistent Scope to Session bindings");
  const version = (x: string) => {
    check(/^[1-9][0-9]*$/.test(x) && Number.isSafeInteger(Number(x)), "invalid_version");
    return Number(x);
  };
  hook
    .command("ls")
    .option("--scope <path>")
    .option("--session <id>")
    .option("--messages", "Show recent authorized observations for this session")
    .option("--status", "Show in-memory activity counters for current Hook versions")
    .option("--current", "Inspect this Session's unique authorized input during its Task")
    .action((o) =>
      invoke({
        op: "ls",
        scope: o.scope,
        session: o.session,
        messages: o.messages,
        status: o.status,
        current: o.current,
      }),
    );
  hook
    .command("set <name>")
    .description("Configure a binding, or change only its session with --session and --if-version")
    .option("--scope <path>")
    .option("--scope-id <key>", "Require the same destination returned by world ls")
    .requiredOption("--session <id>")
    .option("--on <event>", "mention (default), message or none")
    .option("--back <target>", "none (default), origin or scope")
    .option("--emit <selection>", "final, each or none")
    .option("--split <mode>", "message or line")
    .option("--markdown", "Require a Markdown-capable destination")
    .option("--observe", "Observe without submitting Tasks")
    .option("--share-context", "Authorize an additional Task source for this session")
    .option("--if-version <n>", "Required to modify an existing hook", version)
    .action((name, o) => {
      if (o.scope === undefined) {
        check(o.ifVersion !== undefined, "version_required");
        check(
          Object.keys(o).every((k) => k === "session" || k === "ifVersion"),
          "session_change_only",
        );
        return invoke({ op: "set", name, session: o.session, version: o.ifVersion });
      }
      return invoke({
        op: "set",
        name,
        scope: o.scopeId === undefined ? o.scope : { on: o.scope, key: o.scopeId },
        session: o.session,
        on: o.on ?? "mention",
        back: o.back ?? "none",
        emit: o.emit,
        split: o.split,
        markdown: o.markdown,
        observe: o.observe,
        shareContext: o.shareContext,
        version: o.ifVersion,
      });
    });
  hook
    .command("rm <name>")
    .requiredOption("--if-version <n>", "Current version", version)
    .action((name, o) => invoke({ op: "rm", name, version: o.ifVersion }));
  hook
    .command("rotate [name]")
    .option("--if-version <n>", "Current version", version)
    .option("--current")
    .option("--event <id>")
    .action((name, o) =>
      invoke({ op: "rotate", name, version: o.ifVersion, current: o.current, event: o.event }),
    );
  command
    .command("serve")
    .description("Run the project's IM Hook worker and local control service")
    .requiredOption("--db <file>")
    .requiredOption("--project-id <project>")
    .requiredOption("--agent-id <agent>")
    .requiredOption("--workspace <path>")
    .requiredOption("--port <penguinPort>")
    .action(async (o) => {
      check(ctx.runTextTask && ctx.imSession, "im_host_required");
      const admin = secret(process.env.PENGUIN_IM_TOKEN);
      const port = imPort();
      const grants = JSON.parse(process.env.PENGUIN_IM_GRANTS ?? "{}");
      const resolveCommand = commands(process.env.PENGUIN_IM_COMMANDS);
      const target = {
        projectId: identifier(o.projectId),
        agentId: identifier(o.agentId),
        port: imPort(o.port),
        workspace: resolve(o.workspace),
      };
      const delegated =
        process.env.WORLD_AGENT_PROFILE === "delegated" && process.env.PENGUIN_IM_DELEGATED === "1";
      const protocol = await preflight(
        process.env.PENGUIN_IM_HANDSHAKE ?? (delegated ? "live" : undefined),
      );
      const hooks = new Hooks(resolve(o.db), target.projectId);
      const worker = new Worker(
        new Manager(hooks, target, ctx.imSession, undefined, ctx.createIMSession),
        ctx.runTextTask,
        (status, hook) => ctx.stderr.write(JSON.stringify({ status, hook }) + "\n"),
        Date.now,
        resolveCommand,
        ctx.watchIMOutput,
        delegated,
      );
      let life: ReturnType<typeof lifetime> | undefined;
      let unlock: (() => void) | undefined;
      let server: ReturnType<typeof controls> | undefined;
      try {
        unlock = workerLock(resolve(o.db));
        hooks.recover();
        life = lifetime();
        server = controls(
          worker,
          admin,
          grants,
          process.env.WORLD_AGENT_TOKEN,
          process.env.WORLD_AGENT_PROFILE === "conversation" || delegated,
          ctx.workerVersion,
        );
        server.listen(port, "127.0.0.1");
        await once(server, "listening");
        life.ready(port, protocol);
        write({ listening: port, projectId: target.projectId, hooks: hooks.list().length });
        await worker.serve(life.signal);
      } finally {
        life?.dispose();
        if (server?.listening) await new Promise<void>((done) => server!.close(() => done()));
        hooks.close();
        unlock?.();
      }
    });
}
