import { Component, type ClassCtx, type Plugin } from "@prismshadow/penguin-core/plugin";
import { acquire } from "./receiver.js";

// A server component only. A Project installing the module cannot select arbitrary
// code, open a port or turn on collection through chat or Project configuration.
@Component({})
export class WorldReceiver {
  async setup(ctx: ClassCtx) {
    if (process.env.PENGUIN_WORLD_DEMO !== "1") return;
    try {
      ctx.effect(await acquire(ctx.resources, process.env));
    } catch {
      // The rest of the platform must boot even when this optional receiver cannot.
      console.warn("[world-receiver] demo unavailable; check local module, token and port");
    }
  }
}

const plugin: Plugin = { modules: [WorldReceiver] };
export default plugin;
