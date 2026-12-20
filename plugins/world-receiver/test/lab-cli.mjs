// Pass only the credential for the command under test, never the operator's shell.
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { tmpdir } from "node:os";

export function labCLI(world, trigger) {
  const {
    PENGUIN_HOME,
    PENGUIN_WORLD_HOOK,
    WORLD_PORT,
    WORLD_TOKEN,
    WORLD_HOOK_PORT,
    WORLD_HOOK_TOKEN,
    PORT,
  } = process.env;
  const { projectId, agentId, workspace } = JSON.parse(PENGUIN_WORLD_HOOK);
  const exec = async (path, args, env) => {
    const { stdout } = await promisify(execFile)(process.execPath, [path, ...args, "--json"], {
      windowsHide: true,
      cwd: workspace,
      timeout: 18000,
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        TEMP: tmpdir(),
        TMP: tmpdir(),
        USERPROFILE: PENGUIN_HOME,
        HOME: PENGUIN_HOME,
        ...env,
      },
    });
    return JSON.parse(stdout);
  };
  const session = (...args) =>
    exec(
      resolve(trigger, "packages/cli/dist/penguin.js"),
      [
        "session",
        ...args,
        "--server",
        "http://localhost:" + PORT,
        "--project-id",
        projectId,
        "--agent-id",
        agentId,
      ],
      { PENGUIN_HOME },
    );
  const cli = (...args) =>
    exec(
      resolve(world, "src/cli.mjs"),
      args,
      ["binding", "hook"].includes(args[0])
        ? { WORLD_HOOK_PORT, WORLD_HOOK_TOKEN }
        : { WORLD_PORT, WORLD_TOKEN },
    );
  const binding = (...args) => cli("binding", ...args);
  const make = async () =>
    (await session("create", "--approve", "always-ask", "--workspace", workspace)).sessionId;

  return { agentId, make, session, cli, binding };
}
