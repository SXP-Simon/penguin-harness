import { Bind, Component } from "@prismshadow/penguin-core/plugin";
import type { CliCommandCode, CliModule } from "@prismshadow/penguin-core/cli";
import type { Command } from "commander";
import table from "../cli-ifaces.json" with { type: "json" };
import { registerTrigger } from "./commands.js";

@Component({
  contributes: {
    "ShippedCommandsModule.commands": [
      {
        id: "world-trigger.cli",
        key: "trigger",
        summary: {
          en: "Simulate World IM subscription routing and check original reply targets",
          zh: "预演 World IM 订阅路由和原处回复，不运行真实任务或发送消息",
        },
      },
    ],
  },
})
export class WorldTriggerCommand {
  @Bind("world-trigger.cli") command!: CliCommandCode;
  setup() {
    this.command = {
      register: (command, ctx) => {
        registerTrigger(command as Command, (text) => ctx.stdout.write(text));
      },
    };
  }
}

export default {
  modules: [WorldTriggerCommand],
  ifaces: table,
} satisfies CliModule;
