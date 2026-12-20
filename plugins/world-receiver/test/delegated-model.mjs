// Chat Completions peer only. No access to the worker, operator API, platform,
// database or tokens. Each tool argument must come from the current turn.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";

export const share = "请让群 A 和群 B 共用一个新的会话";
export const report = "请生成测试报告并发到本群";
export const body = "测试报告\n离线联调通过。";

function payload(message) {
  const text = Array.isArray(message.content)
    ? message.content.map((p) => p.text).join("")
    : message.content;
  // Some hosts wrap a user message in context tags.
  return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
}

function respond({ messages, tools }, seen) {
  const index = messages.findLastIndex((m) => m.role === "user");
  const { text, origin } = payload(messages[index]);
  const results = messages.slice(index + 1).filter((m) => m.role === "tool");
  const event = origin.eventId;
  assert.match(event, /^[a-f0-9]{64}$/);
  const call = (tool, fields = {}) => {
    const name = "mcp__world__" + tool;
    assert.ok(
      tools.some((t) => t.function.name === name),
      "missing native MCP tool",
    );
    seen.push(tool);
    return {
      tool_calls: [
        {
          index: 0,
          id: "call_" + seen.length,
          type: "function",
          function: { name, arguments: JSON.stringify({ event, ...fields }) },
        },
      ],
    };
  };
  if (text === share) {
    assert.equal(origin.scope, "qq1/dm");
    if (!results.length) return call("list_bindings");
    const { bindings, artifacts } = payload(results[0]);
    assert.deepEqual(bindings.map((b) => b.scope).sort(), ["qq1/a", "qq1/b"]);
    assert.deepEqual(artifacts, []);
    if (results.length === 1)
      return call("propose_bindings", { mode: "share", names: bindings.map((b) => b.name) });
    assert.equal(results.length, 2);
    assert.ok(
      JSON.stringify(payload(results[1])) === JSON.stringify({ pending: true }),
      "unexpected proposal receipt",
    );
    // The worker must replace this entire answer with a trusted preview.
    return { content: "UNTRUSTED_PROPOSAL_TEXT" };
  }
  if (text === report) {
    assert.equal(origin.scope, "qq1/b");
    if (!results.length) return call("create_report", { text: body });
    const { artifactId, approved } = payload(results[0]);
    assert.equal(approved, true);
    assert.match(artifactId, /^[A-Za-z0-9_-]{24,128}$/);
    if (results.length === 1) return call("send_artifact", { artifactId });
    assert.equal(results.length, 2);
    assert.equal(payload(results[1]).sent, true);
    return { content: "NO_SECOND_REPLY" };
  }
  const match = /^只回复 ([ABD]\d{2})$/.exec(text);
  assert.ok(
    match && origin.scope.endsWith("/" + (match[1][0] === "D" ? "dm" : match[1][0].toLowerCase())),
  );
  return { content: match[1] };
}

export async function delegatedModel(run) {
  const seen = [];
  let failure;
  const check = () => {
    if (failure) throw failure;
  };
  let serial = 0;
  const server = createServer(async (req, res) => {
    if (
      req.method !== "POST" ||
      req.url !== "/v1/chat/completions" ||
      req.headers.authorization !== "Bearer offline-only"
    )
      return res.writeHead(403).end();
    try {
      let size = 0;
      const parts = [];
      for await (const part of req) {
        size += part.length;
        assert.ok(size <= 512 * 1024);
        parts.push(part);
      }
      const answer = respond(JSON.parse(Buffer.concat(parts).toString("utf8")), seen);
      const id = "chatcmpl-" + ++serial;
      const chunk = (delta, finish_reason = null) =>
        "data: " +
        JSON.stringify({
          id,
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
      res.write(chunk({ role: "assistant", ...answer }));
      res.write(chunk({}, answer.tool_calls ? "tool_calls" : "stop"));
      res.end("data: [DONE]\n\n");
    } catch (err) {
      // Never print prompts, private identifiers, capabilities or receipts.
      const line = err.stack?.split("\n").find((s) => s.includes("delegated-model.mjs:"));
      failure ??= Error(
        "model_request_failed_" +
          (serial + 1) +
          " at " +
          (line?.match(/:(\d+):\d+\)?$/)?.[1] ?? "input"),
      );
      res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await run({ offline: true, offlinePort: server.address().port }, check);
    check();
    assert.deepEqual(seen, ["list_bindings", "propose_bindings", "create_report", "send_artifact"]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
