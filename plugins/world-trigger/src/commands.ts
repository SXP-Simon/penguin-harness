import type { Command } from "commander";
import { Routes } from "./routes.js";
import { dispatch, type Runner } from "./dispatch.js";

export async function readPacket(input: AsyncIterable<Uint8Array>) {
  const parts: Uint8Array[] = [];
  let bytes = 0;
  for await (const part of input) {
    bytes += part.byteLength;
    if (bytes > 65536) throw new Error("input_too_large");
    parts.push(part);
  }
  try {
    return JSON.parse(
      Buffer.concat(parts)
        .toString("utf8")
        .replace(/^\uFEFF/, ""),
    );
  } catch {
    throw new Error("invalid_delivery_json");
  }
}

// The operator selects a project-local simulation file. No chat command can mutate it.
export function registerTrigger(
  root: Command,
  write: (out: string) => void,
  read = () => readPacket(process.stdin),
  runner?: Runner,
) {
  const run = (file: string, action: (routes: Routes) => unknown) => {
    const r = new Routes(file);
    try {
      write(JSON.stringify(action(r)) + "\n");
    } finally {
      r.close();
    }
  };
  const sub = (key: string, description: string) =>
    root
      .command(key)
      .description(description)
      .requiredOption("--db <path>", "Local routing database for one project");
  sub("once <name>", "Run one real text Task from a trusted local World subscription")
    .requiredOption("--on <resource>", "World resource name")
    .requiredOption("--port <number>", "Penguin server port on localhost")
    .requiredOption("--project-id <id>", "Project")
    .requiredOption("--agent-id <id>", "Isolated text-only agent")
    .requiredOption("--workspace <path>", "Dedicated workspace")
    .option("--provider <id>")
    .option("--model-id <id>")
    .option("--wait <seconds>", "Maximum wait for an event", "0")
    .option("--expect-input <text>", "Bench guard before Task")
    .option("--expect-reply <text>", "Bench guard before reply")
    .action(async (name, o) => {
      if (!runner) throw Error("task_host_required");
      const r = new Routes(o.db);
      try {
        write(JSON.stringify(await dispatch(r, name, o, runner)) + "\n");
      } finally {
        r.close();
      }
    });
  sub("list", "List simulated bindings").action((opts) => run(opts.db, (r) => r.list()));
  sub("set <name>", "Bind a channel key to a session alias")
    .requiredOption("--on <key>", "Stable World channel key")
    .requiredOption("--event <match>", "mention or message")
    .requiredOption("--consumer <id>", "World consumer")
    .requiredOption("--subscription <id>", "World subscription")
    .requiredOption("--to <alias>", "Session alias")
    .option("--back <mode>", "none or origin", "none")
    .action((name, o) =>
      run(o.db, (r) =>
        r.set({
          name,
          key: o.on,
          consumer: o.consumer,
          subscription: o.subscription,
          session: o.to,
          match: o.event,
          back: o.back,
        }),
      ),
    );
  for (const op of ["move", "unset"]) {
    const cmd = sub(op + " <name>", "Replace or remove a binding with a version check")
      .requiredOption("--from <alias>", "Current session alias")
      .requiredOption("--if-version <revision>", "Expected revision");
    if (op === "move") cmd.requiredOption("--to <alias>", "New session alias");
    cmd.action((name, o) => run(o.db, (r) => r.replace(name, o.from, Number(o.ifVersion), o.to)));
  }
  for (const op of ["explain", "plan"] as const) {
    sub(op + " <name>", "Read one delivery from stdin. Only plan records a simulated task").action(
      async (name, o) => {
        const input = await read();
        run(o.db, (r) => r[op](name, input));
      },
    );
  }
  sub("preview <deliveryId>", "Recheck the original route before a simulated reply").action(
    (deliveryId, o) => run(o.db, (r) => r.preview(deliveryId)),
  );
}
