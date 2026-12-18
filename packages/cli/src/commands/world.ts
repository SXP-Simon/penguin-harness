/**
 * `penguin world [args...]` — thin transparent proxy to the standalone `world-im` CLI.
 *
 * Keeps `world-im` 100% standalone and decoupled: this command only locates `world-im/src/cli.mjs`
 * (via `WORLD_CLI_PATH`, ancestor sibling lookup, or `node_modules`) and spawns Node with all
 * arguments forwarded verbatim, including `--help`, `binding --help`, `hook --help`, and
 * `demo --json`.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { Bind, Component } from "@prismshadow/penguin-core/kernel";
import type {
  CliCommandCode,
  CliCommandContext,
  CliCommandProgram,
  CliCommandStream,
} from "@prismshadow/penguin-core/cli";
import type { CliMessages } from "../messages/index.js";

/** The node the host located for a key, typed with this package's commander. */
const node = (command: CliCommandProgram): Command => command as Command;

export interface ResolveWorldCliOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  moduleDir?: string;
}

export interface WorldCliIo {
  stdout: Pick<CliCommandStream, "write">;
  stderr: Pick<CliCommandStream, "write">;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  cliPath?: string | null;
}

/** Collects a directory and up to `depth` parent directories. */
function ancestorDirs(startDir: string, depth: number): string[] {
  const dirs: string[] = [];
  let cur = path.resolve(startDir);
  for (let i = 0; i <= depth; i += 1) {
    dirs.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

/**
 * Resolves the standalone `world-im/src/cli.mjs` entrypoint without bundling or coupling `world-im`.
 *
 * Search order:
 * 1. `WORLD_CLI_PATH` environment variable (if set and existing)
 * 2. Ancestor directories of `cwd` and this module (`world-im/src/cli.mjs`, `node_modules/world-im/src/cli.mjs`, `node_modules/world/src/cli.mjs`)
 * 3. Node module resolution for `world-im/src/cli.mjs`
 */
export function resolveWorldCliPath(options: ResolveWorldCliOptions = {}): string | null {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const moduleDir = options.moduleDir ?? path.dirname(fileURLToPath(import.meta.url));

  const seen = new Set<string>();
  const tryCandidate = (candidate: string): string | null => {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) return null;
    seen.add(resolved);
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) return resolved;
    } catch {
      // Ignore unreadable candidates and continue searching.
    }
    return null;
  };

  const envPath = env.WORLD_CLI_PATH?.trim();
  if (envPath) {
    const hit = tryCandidate(path.isAbsolute(envPath) ? envPath : path.resolve(cwd, envPath));
    if (hit) return hit;
  }

  const roots = [...ancestorDirs(cwd, 6), ...ancestorDirs(moduleDir, 6)];
  for (const dir of roots) {
    const sibling = tryCandidate(path.join(dir, "world-im", "src", "cli.mjs"));
    if (sibling) return sibling;
  }
  for (const dir of roots) {
    const pkgHit =
      tryCandidate(path.join(dir, "node_modules", "world-im", "src", "cli.mjs")) ??
      tryCandidate(path.join(dir, "node_modules", "world", "src", "cli.mjs"));
    if (pkgHit) return pkgHit;
  }

  try {
    const req = createRequire(import.meta.url);
    const resolved = req.resolve("world-im/src/cli.mjs");
    const hit = tryCandidate(resolved);
    if (hit) return hit;
  } catch {
    // Standalone world-im package is optional in node_modules.
  }

  return null;
}

/**
 * Spawns `world-im` CLI via `process.execPath`, forwarding stdout/stderr and returning the exit code.
 */
export async function runWorldCli(
  args: readonly string[],
  io: WorldCliIo = {
    stdout: { write: (text) => void process.stdout.write(text) },
    stderr: { write: (text) => void process.stderr.write(text) },
  },
): Promise<number> {
  const cliPath =
    io.cliPath !== undefined
      ? io.cliPath
      : resolveWorldCliPath({ env: io.env, cwd: io.cwd });

  if (!cliPath) {
    io.stderr.write(
      "Could not locate world-im CLI (world-im/src/cli.mjs). Set WORLD_CLI_PATH or place world-im beside this repository.\n",
    );
    return 1;
  }

  return await new Promise<number>((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: io.cwd ?? process.cwd(),
      env: io.env ?? process.env,
      stdio: ["inherit", "pipe", "pipe"],
    });

    child.stdout.on("data", (chunk: Buffer | string) => {
      io.stdout.write(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      io.stderr.write(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
    child.on("error", (err: Error) => {
      io.stderr.write(`Failed to launch world-im CLI: ${err.message}\n`);
      resolve(1);
    });
    child.on("close", (code, signal) => {
      if (typeof code === "number") {
        resolve(code);
        return;
      }
      resolve(signal ? 1 : 0);
    });
  });
}

export function registerWorldCommand(
  world: Command,
  ctx: Pick<CliCommandContext<CliMessages>, "stdout" | "stderr" | "exit">,
): void {
  world
    .helpOption(false)
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .passThroughOptions(true)
    .argument("[args...]")
    .action(async (args: string[] = []) => {
      const code = await runWorldCli(args, {
        stdout: ctx.stdout,
        stderr: ctx.stderr,
      });
      ctx.exit(code);
    });
}

/** `penguin world`. */
@Component({
  contributes: {
    "CliCommandsModule.commands": [
      {
        id: "cli.world",
        key: "world",
        summary: {
          en: "Explore, watch, call and bind external World spaces",
          zh: "探索、监听、调用并挂载外部 World 空间（透传 world-im CLI）",
        },
      },
    ],
  },
})
export class WorldCommand {
  @Bind("cli.world") command!: CliCommandCode<CliMessages>;
  setup() {
    this.command = {
      register: (command, ctx) => {
        registerWorldCommand(node(command), ctx);
      },
    };
  }
}
