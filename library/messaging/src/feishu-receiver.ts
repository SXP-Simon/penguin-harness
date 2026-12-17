import { feishuCardOf } from "./feishu-card.js";
import type {
  FeishuApiClient,
  FeishuConnection,
  FeishuInboundEvent,
  FeishuSdk,
} from "./feishu-sdk.js";

type Part =
  | { messageId: string; reaction: string }
  | ({ text: string; markdown: boolean; idempotencyKey: string } & (
      | { chatId: string; messageId?: never; thread?: never }
      | { messageId: string; thread: boolean; chatId?: never }
    ));
export type FeishuObserver = {
  owns(event: FeishuInboundEvent): boolean;
  onMessage(event: FeishuInboundEvent): void;
  onReady(client: {
    selfOpenId: string;
    send(part: Part): Promise<void>;
    history?(threadId: string, limit: number): Promise<unknown>;
  }): void;
  onError(): void;
};
export interface FeishuGatewayReceiver {
  accepts(appId: string): boolean;
  open(
    appId: string,
    dial: (observer: FeishuObserver) => Promise<FeishuConnection>,
  ): Promise<FeishuConnection>;
}

async function publish(api: FeishuApiClient, part: Part) {
  if ("reaction" in part) {
    if (
      !api.addReaction ||
      Object.keys(part).length !== 2 ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(part.messageId) ||
      !/^[A-Z][A-Z0-9_]{0,31}$/.test(part.reaction)
    )
      throw Error("invalid_reaction");
    return api.addReaction(part.messageId, part.reaction);
  }
  if (!/^[a-f0-9]{64}$/.test(part.idempotencyKey) || !part.text.trim() || part.text.length > 1500)
    throw Error("invalid_feishu_part");
  const uuid = part.idempotencyKey.slice(0, 32);
  if (part.messageId && part.chatId === undefined) {
    const options = { uuid, ...(part.thread ? { reply_in_thread: true } : {}) };
    return part.markdown
      ? api.replyCard(part.messageId, feishuCardOf(part.text), options)
      : api.replyText(part.messageId, part.text, options);
  }
  if (!part.chatId || part.messageId !== undefined || part.thread !== undefined)
    throw Error("invalid_feishu_target");
  return part.markdown
    ? api.sendCard(part.chatId, feishuCardOf(part.text), uuid)
    : api.sendText(part.chatId, part.text, uuid);
}

// One existing SDK stream per binding. The selected receiver gets normalized
// events and revocable operations, never credentials or the SDK client.
export function withFeishuReceivers(sdk: FeishuSdk, receivers: FeishuGatewayReceiver[]): FeishuSdk {
  if (!receivers.length) return sdk;
  return {
    createClient: (creds) => sdk.createClient(creds),
    async connect(creds, legacy) {
      const owners = receivers.filter((r) => r.accepts(creds.appId));
      if (!owners.length) return sdk.connect(creds, legacy);
      if (owners.length !== 1) throw Error("ambiguous_feishu_receiver");
      let dialed = false;
      return owners[0]!.open(creds.appId, async (observer) => {
        if (dialed) throw Error("feishu_already_dialed");
        dialed = true;
        let generation = 0,
          stopped = false;
        let api: FeishuApiClient | undefined;
        const identify = async (current: number) => {
          try {
            const client = (api ??= await sdk.createClient(creds));
            const selfOpenId = await client.botOpenId();
            if (!selfOpenId) throw Error("missing_bot_identity");
            if (stopped || current !== generation) return;
            observer.onReady({
              selfOpenId,
              ...(client.threadHistory
                ? {
                    async history(threadId: string, limit: number) {
                      if (stopped || current !== generation) throw Error("feishu_disconnected");
                      const data = await client.threadHistory!(threadId, limit);
                      if (stopped || current !== generation) throw Error("feishu_disconnected");
                      return data;
                    },
                  }
                : {}),
              async send(part) {
                if (stopped || current !== generation) throw Error("feishu_disconnected");
                await publish(client, part);
              },
            });
          } catch {
            if (!stopped && current === generation) observer.onError();
          }
        };
        try {
          const conn = await sdk.connect(creds, {
            onReady() {
              if (stopped) return;
              void identify(++generation);
              legacy.onReady?.();
            },
            onError(error) {
              if (stopped) return;
              generation++;
              observer.onError();
              legacy.onError?.(error);
            },
            onMessage(event) {
              if (stopped) return;
              if (observer.owns(event)) return observer.onMessage(event);
              return legacy.onMessage(event);
            },
          });
          return {
            close() {
              if (stopped) return;
              stopped = true;
              conn.close();
            },
          };
        } catch (error) {
          stopped = true;
          throw error;
        }
      });
    },
  };
}
