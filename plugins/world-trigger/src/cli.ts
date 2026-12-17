import { Bind, Component } from "@prismshadow/penguin-core/plugin";
import type { CliCommandCode, CliModule } from "@prismshadow/penguin-core/cli";
import type { Command } from "commander";
import table from "../cli-ifaces.json" with { type: "json" };
import { registerTrigger } from "./commands.js";
import { registerIM } from "./im-commands.js";

@Component({
  contributes: {
    "ShippedCommandsModule.commands": [
      {
        id: "world-trigger.im",
        key: "im",
        summary: {
          en: "Manage World Scope and Session hooks",
          zh: "挂载消息范围、观察输入和切换会话",
        },
      },
      {
        id: "world-trigger.cli",
        key: "trigger",
        summary: {
          en: "Plan World IM routes or execute a single local text Task",
          zh: "预演 World 订阅路由，或执行一次真实文本任务并按配置回复",
        },
      },
    ],
  },
})
export class WorldTriggerCommand {
  @Bind("world-trigger.im") im!: CliCommandCode;
  @Bind("world-trigger.cli") command!: CliCommandCode;
  setup() {
    this.im = { register: (command, ctx) => registerIM(command as Command, ctx) };
    this.command = {
      register: (command, ctx) => {
        registerTrigger(
          command as Command,
          (text) => ctx.stdout.write(text),
          undefined,
          ctx.runTextTask,
        );
      },
    };
  }
}

export default {
  modules: [WorldTriggerCommand],
  ifaces: table,
} satisfies CliModule;
