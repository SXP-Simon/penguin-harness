import type { QQAttachment, QQTransport } from "./qq-api.js";
import { sniffImageMime } from "./media.js";

// A reader is tied to these gateway attachments. The caller cannot supply a
// URL or path. A missing part is represented by an empty string at its index.
export function receiverMedia(transport: QQTransport, input: QQAttachment[]) {
  const items = input.slice(0, 4);
  const kinds = items.map((a) => {
    const mime = a.contentType?.split(";")[0]?.trim().toLowerCase();
    if (mime === "voice" || mime?.startsWith("audio/")) return "voice";
    if (mime?.startsWith("image/")) return "image";
    if (mime?.startsWith("text/") || /\.(txt|md|csv|json)$/i.test(a.filename ?? "")) return "file";
    return "unsupported";
  });
  async function read() {
    const parts: string[] = [];
    for (const [i, a] of items.entries()) {
      const kind = kinds[i];
      try {
        if (kind === "unsupported") {
          parts.push("");
          continue;
        }
        if (kind === "voice") {
          parts.push(a.asrText?.trim().slice(0, 8000) ?? "");
          continue;
        }
        const url = new URL(a.url);
        if (
          url.protocol !== "https:" ||
          url.username ||
          url.password ||
          url.port ||
          !/(^|\.)(qq\.com|nt\.qq\.com\.cn|qpic\.cn|gtimg\.cn|qlogo\.cn)$/.test(url.hostname)
        )
          throw Error("untrusted_host");
        const limit = kind === "image" ? 2 * 1024 * 1024 : 32768;
        if ((a.size ?? 0) > limit) throw Error("oversized");
        const bytes = await transport.fetchAttachment(url.href, limit, "QQ media", true);
        if (!bytes.length || bytes.length > limit) throw Error("invalid_size");
        if (kind === "image") {
          const mime = sniffImageMime(bytes);
          if (!mime || !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mime))
            throw Error("unknown_image");
          parts.push("data:" + mime + ";base64," + bytes.toString("base64"));
        } else {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          parts.push(text.includes("\0") ? "" : text);
        }
      } catch {
        parts.push("");
      }
    }
    return parts;
  }
  return { kinds, read };
}
