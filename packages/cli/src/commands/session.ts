/**
 * `penguin session` — the group that works with the project's sessions.
 *
 *   penguin session ls [options]                    list them (ls.ts)
 *   penguin session create [options]                create an empty conversation
 *   penguin session log [session_id] [options]      render one's history (log.ts)
 *   penguin session input [session_id] [options]    message it or poll its reply (input.ts)
 *   penguin session rename [session_id] -t <title>
 *                          [--project-id <id>] [--agent-id <id>] [--json] [--server <url>]
 *
 * `rename` is the manual rename the Web App's "Rename chat" does (PATCH /api/sessions),
 * surfaced for the terminal and for agents running inside a Session. The target follows
 * the `input [session_id] -m` shape: an explicit session_id (full id or unique fragment)
 * always wins; omitted, it is the calling session (PENGUIN_SESSION_ID, the default
 * `penguin org … --session` carries too), and only when that is unset the agent's most
 * recent session (resolveSessionTarget's fallback, announced as a dim `[latest]` line on
 * stderr). The title is a required option, so a missing one is a usage error rather than
 * a rename of whichever session the default lands on.
 *
 * The title is checked client-side (checkSessionTitle, the server's own rule) so a bad
 * one fails before any request. A manual rename is a first-class value: the auto-title
 * generator never overwrites one.
 * Docs: /docs/cli § "penguin session".
 */
import type { Command } from "commander";
import {
  resolveAgentId,
  resolveApprovalMode,
  resolveConnection,
  resolveProjectId,
  ServerClient,
  shortSessionId,
} from "@prismshadow/penguin-server/cli";
import {
  checkSessionTitle,
  createServerSession,
  renameSession,
  resolveSessionTarget,
  resolveWorkspace,
} from "../server-session.js";
import { registerInputCommand } from "./input.js";
import { registerLogCommand } from "./log.js";
import { registerLsCommand } from "./ls.js";
import type { Messages } from "@prismshadow/penguin-server/cli";
import { Bind, Component } from "@prismshadow/penguin-core/kernel";
import type { CliCommandCode, CliCommandProgram } from "@prismshadow/penguin-core/cli";

/** The node the host located for a key, typed with this package's commander. */
const node = (command: CliCommandProgram): Command => command as Command;
export function registerSessionCommand(session: Command, t: Messages): void {
  registerLsCommand(session, t);
  // The same visible user conversation as a new chat. Creation does not
  // select a prior session, submit input, register a binding or attach tools.
  session
    .command("create")
    .description(t.session.createDesc)
    .option("--project-id <id>", t.common.projectId)
    .option("--agent-id <id>", t.common.agentId)
    .option("--workspace <path>", t.common.workspace)
    .option("--model-id <id>", t.common.modelId)
    .option("--provider <group>", t.common.provider)
    .option("--approve <mode>", t.session.createApprove, "deny-all")
    .option("--json", t.common.json)
    .option("--server <url>", t.common.server)
    .action(async (opts) => {
      if (Boolean(opts.modelId) !== Boolean(opts.provider)) {
        process.stderr.write(`${t.error(t.modelRefIncomplete())}\n`);
        process.exitCode = 1;
        return;
      }
      const approvalMode = resolveApprovalMode(opts.approve, t);
      const client = new ServerClient(await resolveConnection({ server: opts.server }, t), t);
      const { sessionId } = await createServerSession(client, {
        projectId: resolveProjectId(opts.projectId),
        agentId: resolveAgentId(opts.agentId),
        workspace: resolveWorkspace(opts.workspace),
        approvalMode,
        ...(opts.modelId ? { modelId: opts.modelId, provider: opts.provider } : {}),
      });
      process.stdout.write((opts.json ? JSON.stringify({ sessionId }) : sessionId) + "\n");
    });
  registerLogCommand(session, t);
  registerInputCommand(session, t);
  session
    .command("rename")
    .description(t.session.renameDesc)
    .argument("[sessionId]", t.session.renameSessionId)
    .requiredOption("-t, --title <title>", t.session.renameTitle)
    .option("--project-id <id>", t.common.projectId)
    .option("--agent-id <id>", t.common.latestAgentId)
    .option("--json", t.common.json)
    .option("--server <url>", t.common.server)
    .action(async (sessionIdArg: string | undefined, opts) => {
      const title = checkSessionTitle(String(opts.title), t);
      if (title === null) return;
      const client = new ServerClient(await resolveConnection({ server: opts.server }, t), t);
      // An explicit session_id always wins; the calling session (PENGUIN_SESSION_ID)
      // is the default, and only with neither set does the latest-session fallback
      // engage — the agent's most recent session may be a different, parallel one,
      // so it is a floor rather than a preference.
      const ref = sessionIdArg ?? (process.env.PENGUIN_SESSION_ID?.trim() || undefined);
      const sessionId = await resolveSessionTarget(
        client,
        { ref, projectId: resolveProjectId(opts.projectId), agentId: resolveAgentId(opts.agentId) },
        t,
      );
      if (sessionId === null) return; // no session to act on; the hint is already printed
      const stored = (await renameSession(client, sessionId, title)).title ?? title;
      process.stdout.write(
        opts.json === true
          ? `${JSON.stringify({ sessionId, title: stored })}\n`
          : `${t.session.renamed(shortSessionId(sessionId), stored)}\n`,
      );
    });
}

/** `penguin session`. */
@Component({
  contributes: {
    "CliCommandsModule.commands": [
      {
        id: "cli.session",
        key: "session",
        summary: {
          en: "Create, list, read, message or rename project sessions",
          zh: "新建、列出、读取、发送消息或重命名项目会话",
        },
      },
    ],
  },
})
export class SessionCommand {
  @Bind("cli.session") command!: CliCommandCode<Messages>;
  setup() {
    this.command = {
      register: (command, ctx) => {
        registerSessionCommand(node(command), ctx.messages);
      },
    };
  }
}
