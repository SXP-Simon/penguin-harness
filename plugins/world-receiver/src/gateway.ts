import type { Server } from "node:http";
type Connection = { close(): void };
export type Gateway<Observer> = {
  accepts(id: string): boolean;
  open(id: string, dial: (observer: Observer) => Promise<Connection>): Promise<Connection>;
};
// The transport performs identify, heartbeat and resume. A binding may be
// replaced while its previous dial is pending. Ignore old callbacks even
// after a new binding starts using the same account.
export function gateway<Observer>(
  appId: string,
  runtime: { server: Server; state(value: "idle" | "connecting"): void },
  observe: (current: () => boolean) => Observer,
): Gateway<Observer> {
  let current: Connection | undefined;
  let stopped = false;
  runtime.server.once("world-stop", () => {
    stopped = true;
    current?.close();
  });
  return {
    accepts: (id) => !stopped && id === appId,
    async open(id, dial) {
      if (stopped || id !== appId) throw Error("receiver_disabled");
      if (current) throw Error("receiver_busy");
      let wire: Connection | undefined;
      const handle = {
        close() {
          if (current !== handle) return;
          current = undefined;
          runtime.state("idle");
          wire?.close();
        },
      };
      current = handle;
      runtime.state("connecting");
      try {
        wire = await dial(observe(() => current === handle));
        if (current !== handle) {
          wire.close();
          throw Error("receiver_stopped");
        }
        return handle;
      } catch (error) {
        handle.close();
        throw error;
      }
    },
  };
}
