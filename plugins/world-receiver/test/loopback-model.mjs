// Local Chat Completions test peer. Emit a marker for the last synthetic
// message. No prompt logging, tools, platform network or provider key.
import { createServer } from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";

export async function loopbackModel(run) {
  const seen = { tasks: [], titles: [] };
  const server = createServer(async (req, res) => {
    try {
      if (
        req.method !== "POST" ||
        req.url !== "/v1/chat/completions" ||
        req.headers.authorization !== "Bearer offline-only"
      ) {
        res.writeHead(403);
        res.end();
        return;
      }
      const parts = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > 512 * 1024) throw Error("large request");
        parts.push(part);
      }
      const { messages } = JSON.parse(Buffer.concat(parts).toString("utf8"));
      const markers = messages
        .filter((m) => m.role === "user")
        .flatMap((m) =>
          Array.from(JSON.stringify(m.content).matchAll(/只回复 ([A-Z]\d{2})/gu), (m) => m[1]),
        );
      const title =
        messages.length === 1 &&
        messages[0]?.role === "user" &&
        JSON.stringify(messages[0].content).includes("You are a title generator.");
      seen[title ? "titles" : "tasks"].push(markers);
      const text = title ? "Synthetic title" : (markers.at(-1) ?? "unexpected_input");
      const data = (delta, finish_reason = null) =>
        "data: " +
        JSON.stringify({
          id: "chatcmpl-" + (seen.tasks.length + seen.titles.length),
          object: "chat.completion.chunk",
          model: "offline",
          created: 1,
          choices: [{ delta, index: 0, finish_reason }],
          ...(finish_reason
            ? { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }
            : {}),
        }) +
        "\n\n";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(data({ role: "assistant", content: text }));
      res.write(data({}, "stop"));
      res.end("data: [DONE]\n\n");
    } catch {
      res.writeHead(400);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address();
    assert.ok(port);
    await run({ offline: true, offlinePort: port }, seen);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
