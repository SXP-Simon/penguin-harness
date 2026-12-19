import type { QQUploadArgs } from "./qq-upload.js";
type Kind = "c2c" | "group";
type Guard = () => boolean;
export type QQMedia = { kind: "image" | "voice" | "file"; name: string; data: Buffer };
export type QQMediaCommit = (current: Guard) => Promise<void>;
export type QQPermission = {
  allow: boolean;
  receive?: "all" | "only_mention" | "mention_and_context";
};
export interface QQAccess {
  prepareMedia?(kind: Kind, openid: string, media: QQMedia, current: Guard): Promise<QQMediaCommit>;
  permissions(kind: Kind, openid: string): Promise<QQPermission>;
  sendProactive(kind: Kind, openid: string, text: string, current: () => boolean): Promise<void>;
}

export function receiveScope(value: unknown): QQPermission["receive"] {
  if (value === "all" || value === "only_mention" || value === "mention_and_context") return value;
  return undefined;
}

// Never re-use the passive POST helper here. A lost acknowledgement is
// ambiguous, including when a token expires between preflight and POST.
export function qqAccess(
  base: string,
  tokens: { get(): Promise<string>; invalidate(): void },
  agent: () => string,
  register: (args: QQUploadArgs, current: Guard) => Promise<string>,
): QQAccess {
  function target(kind: Kind, openid: string) {
    if (
      (kind !== "group" && kind !== "c2c") ||
      typeof openid !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(openid)
    )
      throw Error("invalid_target");
  }
  async function request(kind: Kind, openid: string, send?: { body: object; current: Guard }) {
    target(kind, openid);
    const group = kind === "group";
    const path =
      "/v2/" +
      (group ? "groups" : "users") +
      "/" +
      openid +
      "/" +
      (send ? "messages" : group ? "bot_state" : "info");
    const token = await tokens.get().catch(() => {
      throw Error("permission_unavailable");
    });
    if (send && !send.current()) throw Error("send_denied");
    const unknown = send ? "send_unconfirmed" : "permission_unavailable";
    let response: Response;
    try {
      response = await fetch(base + path, {
        method: send ? "POST" : "GET",
        headers: {
          authorization: "QQBot " + token,
          "user-agent": agent(),
          "content-type": "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        ...(send ? { body: JSON.stringify(send.body) } : {}),
      });
    } catch {
      throw Error(unknown);
    }
    if (response.status === 401) tokens.invalidate();
    if (response.status === 429) {
      await response.body?.cancel().catch(() => {});
      throw Error("send_rate_limited");
    }
    const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (data?.code === 40034100) throw Error("send_rate_limited");
    // A bot without the lookup entitlement cannot infer the group switch.
    if (!send && data?.code === 11253) throw Error("permission_api_denied");
    if (kind === "c2c" && data?.code === 40184001) throw Error("relationship_missing");
    if (send && (data?.code === 40034105 || data?.code === 40034101 || response.status === 403))
      throw Error("send_denied");
    if (
      response.status !== 200 ||
      !data ||
      (data.code !== undefined && data.code !== 0) ||
      (data.err_code !== undefined && data.err_code !== 0)
    )
      throw Error(unknown);
    return data;
  }
  async function deliver(kind: Kind, openid: string, body: object, current: Guard) {
    const data = await request(kind, openid, { body, current });
    if (typeof data.id !== "string" || !data.id.trim()) throw Error("send_unconfirmed");
  }
  return {
    async prepareMedia(kind, openid, media, current) {
      target(kind, openid);
      const { kind: type, name, data } = media;
      if (
        !["image", "voice", "file"].includes(type) ||
        !Buffer.isBuffer(data) ||
        !data.length ||
        data.length > 20_000_000 ||
        typeof name !== "string" ||
        !name.trim() ||
        name === "." ||
        name === ".." ||
        Buffer.byteLength(name) > 180 ||
        /[\\/:\x00-\x1f\x7f]/.test(name)
      )
        throw Error("invalid_media");
      if (!current()) throw Error("send_denied");
      let info: string;
      try {
        info = await register(
          {
            kind,
            openid,
            fileType: type === "image" ? 1 : type === "voice" ? 3 : 4,
            fileName: name,
            data,
          },
          current,
        );
      } catch {
        throw Error(current() ? "upload_failed" : "send_denied");
      }
      if (!current()) throw Error("send_denied");
      if (!info?.trim()) throw Error("upload_failed");
      // file_info never crosses the transport boundary. Bind it to the exact
      // conversation used at registration, with a single irreversible POST.
      let spent = false;
      return async (live) => {
        if (spent) throw Error("send_denied");
        spent = true;
        await deliver(kind, openid, { msg_type: 7, media: { file_info: info } }, live);
      };
    },
    async permissions(kind, openid) {
      const data = await request(kind, openid);
      if (typeof data.allow_proactive_msg !== "boolean") throw Error("permission_unavailable");
      const receive = kind === "group" ? receiveScope(data.recv_msg_setting) : undefined;
      return { allow: data.allow_proactive_msg, ...(receive ? { receive } : {}) };
    },
    async sendProactive(kind, openid, text, current) {
      if (typeof text !== "string" || !text.trim() || text.length > 1500)
        throw Error("invalid_text");
      await deliver(kind, openid, { msg_type: 0, content: text }, current);
    },
  };
}
