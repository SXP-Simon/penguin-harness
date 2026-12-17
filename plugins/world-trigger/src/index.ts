import { Component } from "@prismshadow/penguin-core/plugin";
import type { Plugin } from "@prismshadow/penguin-core/plugin";

// Directory metadata only. No server handlers or account connections.
@Component({
  contributes: {
    "PluginLibraryModule.cards": [
      {
        id: "world-trigger.card",
        title: "World Trigger",
        titleZh: "World 消息路由",
        descriptionZh:
          "用 plan 预演投递。显式运行 once 会触发真实模型任务，按原处回复配置向对应会话发出文本。",
        shortDescription: "Preview routes or run a real text Task with opt-in replies.",
        shortDescriptionZh: "预演消息路由，或执行一次任务并按配置回传。",
        category: "office-productivity",
        preinstall: false,
      },
    ],
  },
})
export class WorldTriggerCard {}

export default { modules: [WorldTriggerCard] } satisfies Plugin;
