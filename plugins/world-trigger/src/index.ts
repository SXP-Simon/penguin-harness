import { Component } from "@prismshadow/penguin-core/plugin";
import type { Plugin } from "@prismshadow/penguin-core/plugin";

// Directory metadata only. No server handlers or account connections.
@Component({
  contributes: {
    "PluginLibraryModule.cards": [
      {
        id: "world-trigger.card",
        title: "World Trigger",
        titleZh: "World 消息路由演练",
        descriptionZh:
          "用合成的 World IM 投递检查会话隔离、重复消息和换绑后的回复目标。不会运行真实任务或发送消息。",
        shortDescription: "Preview subscription routing offline from the CLI.",
        shortDescriptionZh: "在命令行离线预演订阅路由。",
        category: "office-productivity",
        preinstall: false,
      },
    ],
  },
})
export class WorldTriggerCard {}

export default { modules: [WorldTriggerCard] } satisfies Plugin;
