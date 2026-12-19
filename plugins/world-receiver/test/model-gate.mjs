// Test-only bridge. The disposable Penguin server sees a per-run credential.
// Only a reconstructed synthetic turn can leave the process. Never forward
// project prompts, old answers, raw tool arguments, cache keys or headers.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";

const defaults = {
  tasks: 9,
  requests: 16,
  bytes: 1_048_576,
  requestMs: 20000,
  totalMs: 180000,
  maxTokens: 512,
};
const prefix = "mcp__world__";
const hex = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function check(ok) {
  if (!ok) throw Error("model_gate_refused");
}
function fields(obj, names) {
  check(
    obj &&
      typeof obj === "object" &&
      !Array.isArray(obj) &&
      Object.keys(obj).every((k) => names.includes(k)),
  );
}
function tool(name, description, extra = {}) {
  const properties = { event: { type: "string" }, ...extra };
  return {
    type: "function",
    function: {
      name: prefix + name,
      description,
      parameters: {
        type: "object",
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
      },
    },
  };
}
const tools = [
  tool("list_bindings", "私聊中先列出有权管理的绑定。"),
  tool("propose_bindings", "按绑定名提议共享或拆分。只有用户可确认。", {
    mode: { type: "string", enum: ["share", "split"] },
    names: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 8 },
  }),
  tool("create_report", "按当前用户要求生成简短测试报告，不发送。", {
    text: { type: "string", maxLength: 4000 },
  }),
  tool("send_artifact", "仅明确要求发送到本群时使用本任务已批准的编号。", {
    artifactId: { type: "string" },
  }),
];
const allowed = new Set([
  ...tools.map((t) => t.function.name),
  ...["rotate_current", "inspect_current", "reply_current"].map((s) => prefix + s),
]);

function text(content) {
  if (typeof content === "string") return content;
  check(Array.isArray(content) && content.length === 1);
  fields(content[0], ["type", "text"]);
  check(content[0].type === "text" && typeof content[0].text === "string");
  return content[0].text;
}

function receipt(name, content) {
  const value = JSON.parse(text(content));
  switch (name) {
    case "mcp__world__list_bindings":
      check(
        Array.isArray(value.bindings) &&
          value.bindings.length <= 2 &&
          Array.isArray(value.artifacts) &&
          value.artifacts.length === 0,
      );
      return {
        artifacts: [],
        bindings: value.bindings.map(({ name, scope, version }) => {
          check(typeof name === "string" && name.startsWith("auto_") && uuid.test(name.slice(5)));
          check(["qq1/a", "qq1/b"].includes(scope) && Number.isSafeInteger(version));
          return { name, scope, version };
        }),
      };
    case "mcp__world__propose_bindings":
      check(
        value.pending === true ||
          (value.pending === undefined &&
            typeof value.proposalId === "string" &&
            /^[a-f0-9]{24}$/.test(value.proposalId)),
      );
      return { pending: true };
    case "mcp__world__create_report":
      check(
        value.approved === true &&
          typeof value.artifactId === "string" &&
          uuid.test(value.artifactId),
      );
      return { approved: true, artifactId: value.artifactId };
    case "mcp__world__send_artifact":
      check(value.sent === true);
      return { sent: true };
    default:
      throw Error("unsupported_tool");
  }
}

function turn(input, corpus) {
  fields(input, [
    "model",
    "stream",
    "stream_options",
    "max_completion_tokens",
    "max_tokens",
    "tools",
    "prompt_cache_key",
    "messages",
  ]);
  check(input.model === "offline" && input.stream === true);
  for (const n of [input.max_tokens, input.max_completion_tokens])
    check(n === undefined || (Number.isSafeInteger(n) && n > 0));
  if (input.stream_options !== undefined) {
    fields(input.stream_options, ["include_usage"]);
    check(input.stream_options.include_usage === true);
  }
  const offered = new Set();
  for (const item of input.tools) {
    fields(item, ["type", "function"]);
    fields(item.function, ["name", "description", "parameters"]);
    check(item.type === "function" && allowed.has(item.function.name));
    offered.add(item.function.name);
  }
  check(offered.size === input.tools.length && offered.size === allowed.size);
  const messages = [
    {
      role: "system",
      content:
        "仅处理本轮合成测试消息。调用工具时用 origin.eventId 作为 event。每种工具仅一次，失败不要重试。普通请求直接回答。提案等待用户确认，不得自行确认。",
    },
  ];
  let event, pending;
  check(Array.isArray(input.messages));
  for (const m of input.messages) {
    if (m.role === "user") {
      fields(m, ["role", "content"]);
      const user = JSON.parse(text(m.content));
      fields(user, ["origin", "sender", "text"]);
      fields(user.origin, ["eventId", "scope", "scopeId", "kind", "mentioned"]);
      const { eventId, scope, kind } = user.origin;
      check(
        !pending &&
          hex(eventId) &&
          corpus.has(user.text) &&
          ["qq1/a", "qq1/b", "qq1/dm"].includes(scope),
      );
      check(kind === (scope === "qq1/dm" ? "private" : "group"));
      event = eventId;
      messages.length = 1;
      messages.push({
        role: "user",
        content: JSON.stringify({ origin: { scope, kind, eventId }, text: user.text }),
      });
    } else if (m.role === "assistant" && m.tool_calls) {
      fields(m, ["role", "content", "tool_calls"]);
      if (m.content != null) text(m.content);
      check(event && !pending && Array.isArray(m.tool_calls) && m.tool_calls.length === 1);
      const call = m.tool_calls[0];
      fields(call, ["id", "type", "function"]);
      fields(call.function, ["name", "arguments"]);
      check(
        call.type === "function" &&
          typeof call.id === "string" &&
          call.id &&
          offered.has(call.function.name),
      );
      const args = JSON.parse(call.function.arguments);
      const definition = tools.find((t) => t.function.name === call.function.name);
      check(definition && args.event === event);
      const required = definition.function.parameters.required;
      fields(args, required);
      check(required.length === Object.keys(args).length);
      pending = call;
    } else if (m.role === "tool") {
      fields(m, ["role", "tool_call_id", "content"]);
      check(pending && pending.id === m.tool_call_id);
      const name = pending.function.name;
      const id = "lab_" + messages.length;
      messages.push(
        {
          role: "assistant",
          tool_calls: [
            { id, type: "function", function: { name, arguments: JSON.stringify({ event }) } },
          ],
        },
        { role: "tool", tool_call_id: id, content: JSON.stringify(receipt(name, m.content)) },
      );
      pending = undefined;
    } else {
      fields(m, ["role", "content"]);
      check(m.role === "system" || m.role === "assistant");
      text(m.content);
    }
  }
  check(event && !pending && ["user", "tool"].includes(input.messages.at(-1).role));
  return { event, messages };
}

export async function modelGate(
  { endpoint, model, key, corpus, limits = {}, fetchImpl = fetch, interactive = false },
  run,
) {
  const url = URL.parse(endpoint);
  check(
    typeof endpoint === "string" &&
      /^https:\/\//i.test(endpoint) &&
      url &&
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname.endsWith("/chat/completions"),
  );
  check(typeof model === "string" && /^[\w./:-]{1,128}$/.test(model));
  check(typeof key === "string" && /^[!-~]{1,4096}$/.test(key));
  check(
    Array.isArray(corpus) &&
      corpus.length &&
      corpus.every(
        (s) =>
          typeof s === "string" && s.length <= 400 && !/\/(?:pair|confirm)|[a-f0-9]{24}/i.test(s),
      ),
  );
  const phrases = new Set(corpus);
  fields(limits, Object.keys(defaults));
  // An operator may spend several minutes typing QQ controls. Waiting for
  // input must never buy more model calls, tokens or time per request.
  check(typeof interactive === "boolean");
  const ceiling = interactive ? { ...defaults, totalMs: 35 * 60_000 } : defaults;
  const cap = { ...ceiling, ...limits };
  for (const [k, n] of Object.entries(cap))
    check(Number.isSafeInteger(n) && n > 0 && n <= ceiling[k]);
  const token = randomBytes(32).toString("hex");
  const events = new Set();
  const count = {
    requests: 0,
    bytes: 0,
    refused: 0,
    maxOutputTokens: 0,
    metered: 0,
    promptTokens: 0,
    completionTokens: 0,
  };
  const stats = () => ({ ...count, tasks: events.size });
  const budget = (n) => {
    check(count.bytes + n <= cap.bytes);
    count.bytes += n;
  };
  const lifetime = new AbortController();
  let end;
  const server = createServer({ headersTimeout: 5000, requestTimeout: 5000 }, async (req, res) => {
    const client = new AbortController();
    const signal = AbortSignal.any([
      client.signal,
      lifetime.signal,
      AbortSignal.timeout(cap.requestMs),
    ]);
    res.once("close", () => client.abort());
    const abort = () => res.destroy();
    signal.addEventListener("abort", abort, { once: true });
    try {
      check(
        req.method === "POST" &&
          req.url === "/v1/chat/completions" &&
          !req.headers.origin &&
          req.headers.host === "127.0.0.1:" + server.address().port &&
          req.headers.authorization === "Bearer " + token &&
          req.headers["content-type"] === "application/json",
      );
      const chunks = [];
      for await (const chunk of req) {
        budget(chunk.length);
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const { event, messages } = turn(input, phrases);
      const max_tokens = Math.min(
        input.max_tokens ?? cap.maxTokens,
        input.max_completion_tokens ?? cap.maxTokens,
        cap.maxTokens,
      );
      const body = JSON.stringify({
        model,
        messages,
        tools,
        stream: true,
        max_tokens,
        stream_options: { include_usage: true },
      });
      check(
        !signal.aborted &&
          count.requests < cap.requests &&
          (events.has(event) || events.size < cap.tasks),
      );
      // Charge every attempt including provider errors and retries, before yielding.
      budget(Buffer.byteLength(body));
      events.add(event);
      count.requests++;
      count.maxOutputTokens += max_tokens;
      const upstream = await fetchImpl(url.href, {
        method: "POST",
        redirect: "error",
        signal,
        body,
        headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      });
      if (
        upstream.status !== 200 ||
        !/^text\/event-stream(?:;|$)/i.test(upstream.headers.get("content-type"))
      ) {
        await upstream.body?.cancel();
        throw Error("upstream_refused");
      }
      // Pass only standard SSE data frames. Do not return provider error bodies
      // or diagnostic headers to the disposable server.
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let buffer = "",
        done = false,
        metered = false;
      for await (const chunk of upstream.body) {
        check(!signal.aborted);
        budget(chunk.length);
        const lines = (buffer + decoder.decode(chunk, { stream: true })).split("\n");
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.trim() || line.startsWith(":")) continue;
          check(line.startsWith("data:") && !done);
          const data = line.slice(5).trim();
          done = data === "[DONE]";
          if (!done) {
            const packet = JSON.parse(data);
            check(!packet.error && Array.isArray(packet.choices) && packet.choices.length <= 1);
            check((key.length < 8 || !data.includes(key)) && !data.includes(token));
            if (packet.usage && !metered) {
              const { prompt_tokens: prompt, completion_tokens: output } = packet.usage;
              check([prompt, output].every((v) => Number.isSafeInteger(v) && v >= 0 && v <= 1e9));
              count.metered++;
              count.promptTokens += prompt;
              count.completionTokens += output;
              metered = true;
            }
          }
          if (!res.headersSent)
            res.writeHead(200, {
              "content-type": "text/event-stream",
              "cache-control": "no-store",
            });
          if (!res.write("data: " + data + "\n\n")) await once(res, "drain", { signal });
        }
      }
      check(done && !(buffer + decoder.decode()).trim());
      res.end();
    } catch {
      count.refused++;
      if (res.headersSent) res.destroy();
      else if (!res.destroyed) res.writeHead(403).end();
    } finally {
      signal.removeEventListener("abort", abort);
    }
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const expired = new Promise((_, reject) => {
      end = setTimeout(() => {
        lifetime.abort();
        reject(Error("model_gate_refused"));
      }, cap.totalMs);
    });
    await Promise.race([
      run({ offlinePort: server.address().port, token, stats, signal: lifetime.signal }),
      expired,
    ]);
    return stats();
  } finally {
    clearTimeout(end);
    lifetime.abort();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
