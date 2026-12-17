type Kind = "c2c" | "group";
export type QQPermission = {
  allow: boolean;
  receive?: "all" | "only_mention" | "mention_and_context";
};
export interface QQAccess {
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
): QQAccess {
  async function request(
    kind: Kind,
    openid: string,
    send?: { text: string; current: () => boolean },
  ) {
    if (
      (kind !== "group" && kind !== "c2c") ||
      typeof openid !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(openid)
    )
      throw Error("invalid_target");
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
        ...(send ? { body: JSON.stringify({ msg_type: 0, content: send.text }) } : {}),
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
    if (response.status !== 200 || !data || (data.code !== undefined && data.code !== 0))
      throw Error(unknown);
    return data;
  }
  return {
    async permissions(kind, openid) {
      const data = await request(kind, openid);
      if (typeof data.allow_proactive_msg !== "boolean") throw Error("permission_unavailable");
      const receive = kind === "group" ? receiveScope(data.recv_msg_setting) : undefined;
      return { allow: data.allow_proactive_msg, ...(receive ? { receive } : {}) };
    },
    async sendProactive(kind, openid, text, current) {
      if (typeof text !== "string" || !text.trim() || text.length > 1500)
        throw Error("invalid_text");
      const data = await request(kind, openid, { text, current });
      if (typeof data.id !== "string" || !data.id.trim()) throw Error("send_unconfirmed");
    },
  };
}
