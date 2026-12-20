import { check, scopeIdentity } from "./delivery.js";
import type { Call } from "./dispatch.js";
import type { ArtifactGrant } from "./artifacts.js";

export type ArtifactResult = {
  status: "confirmed" | "unconfirmed" | "rejected";
  mayHaveUploaded: boolean;
};

// Refresh QQ permissions first: ls alone can describe a cached or unknown
// grant. World independently enforces these rights at registration and commit.
export async function verifyTarget(call: Call, a: ArtifactGrant, size: number) {
  const target = { on: a.scope, scopeId: a.key };
  const current = (await call("permissions", target)) as {
    on: string;
    scopeId: string;
    permissions?: { proactive?: string; localSend?: boolean; targetKnown?: boolean };
  };
  check(
    current?.on === a.scope &&
      current.scopeId === a.key &&
      current.permissions?.proactive === "allowed" &&
      current.permissions.localSend === true &&
      current.permissions.targetKnown === true,
    "artifact_send_denied",
  );
  const row = (await call("ls", target)) as {
    on: string;
    key: string;
    channel: { platform: string; kind: string };
    dryRunOnly?: boolean;
    actions: string[];
    output?: { scope?: { media?: { kinds: string[]; maxBytes: number } } };
  };
  const media = row?.output?.scope?.media;
  check(
    row?.on === a.scope &&
      row.key === a.key &&
      row.channel?.kind === a.kind &&
      row.channel.platform === "qq" &&
      scopeIdentity(row.channel).key === a.key &&
      !row.dryRunOnly &&
      Array.isArray(row.actions) &&
      row.actions.includes("send") &&
      Array.isArray(media?.kinds) &&
      media.kinds.includes("file") &&
      Number.isSafeInteger(media.maxBytes) &&
      size <= media.maxBytes,
    "artifact_media_disabled",
  );
}

export function prepareUpload(a: ArtifactGrant, name: string, idempotencyKey: string) {
  const { WORLD_TOKEN: token, WORLD_PORT: port } = process.env;
  check(
    token &&
      /^[a-zA-Z0-9_-]{32,128}$/.test(token) &&
      port &&
      /^[1-9]\d{0,4}$/.test(port) &&
      Number(port) <= 65535,
    "missing_world_endpoint",
  );
  const meta = { on: a.scope, scopeId: a.key, idempotencyKey, kind: "file", name };
  const header = Buffer.from(JSON.stringify(meta)).toString("base64url");
  check(header.length <= 4096, "invalid_media_header");
  return async (bytes: Buffer, signal: AbortSignal, remaining: number): Promise<ArtifactResult> => {
    // Losing the connection can stop World before commit. It cannot undo a
    // registration or prove which phase the platform had already reached.
    const unknown = { status: "unconfirmed", mayHaveUploaded: true } as const;
    try {
      const res = await fetch("http://127.0.0.1:" + port + "/v1/media", {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/octet-stream",
          "x-world-media": header,
        },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(150000, remaining))]),
        body: bytes,
      });
      const packet = (await res.json()) as {
        simulated?: boolean;
        data?: { sent?: string; scopeId?: string };
        error?: string;
      };
      if (
        res.status === 200 &&
        packet?.simulated === false &&
        packet.data?.sent === idempotencyKey &&
        packet.data.scopeId === a.key
      )
        return { status: "confirmed", mayHaveUploaded: true };
      if ([403, 413, 429].includes(res.status))
        return { status: "rejected", mayHaveUploaded: false };
      if (res.status === 400 && packet?.error) {
        if (
          [
            "scope_mismatch",
            "send_not_enabled",
            "media_not_enabled",
            "not_ready",
            "read_only",
            "invalid_media_header",
            "invalid_media_size",
            "invalid_media_name",
          ].includes(packet.error)
        )
          return { status: "rejected", mayHaveUploaded: false };
        if (
          [
            "send_denied",
            "permission_changed",
            "permission_unavailable",
            "upload_failed",
            "permission_api_denied",
            "permission_rate_limited",
            "target_unknown",
          ].includes(packet.error)
        )
          return { status: "rejected", mayHaveUploaded: true };
      }
    } catch {
      // No retry, including aborts, timeouts and malformed responses.
    }
    return unknown;
  };
}
