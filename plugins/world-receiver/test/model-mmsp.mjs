// Test only. Inject below modelGate, which owns the synthetic corpus, credential,
// task and token budgets and deadline. A fresh adapter is required for each run.
// Mirrors @prismshadow/mmsp 0.6's MmspClient wire protocol without its global
// fetch (which cannot disable redirects). Never forward an upstream diagnostic.
const names = new Set(
  ["list_bindings", "propose_bindings", "create_report", "send_artifact"].map(
    (s) => "mcp__world__" + s,
  ),
);
function check(ok) {
  if (!ok) throw Error("mmsp_refused");
}

function payload({ model, messages, tools, max_tokens, stream }) {
  check(stream === true && Number.isInteger(max_tokens) && max_tokens > 0 && max_tokens <= 512);
  check(typeof model === "string" && /^[\w./:-]{1,128}$/.test(model));
  const [system, user, ...history] = messages;
  check(system.role === "system" && typeof system.content === "string");
  check(user.role === "user" && typeof user.content === "string" && history.length % 2 === 0);
  const event = JSON.parse(user.content).origin.eventId;
  check(typeof event === "string" && /^[0-9a-f]{64}$/.test(event));
  const config = {
    max_tokens,
    system_prompt: system.content,
    tools: tools.map(({ type, function: fn }) => {
      check(type === "function" && names.has(fn.name));
      return {
        name: fn.name,
        description: fn.description,
        parameters: fn.parameters,
      };
    }),
  };
  const wire = [
    {
      role: "user",
      content_items: [{ type: "text.done", text: user.content }],
    },
  ];
  for (let i = 0; i < history.length; i += 2) {
    const assistant = history[i];
    const result = history[i + 1];
    check(assistant.role === "assistant" && assistant.tool_calls.length === 1);
    const { id, type, function: fn } = assistant.tool_calls[0];
    check(type === "function" && names.has(fn.name) && id === "lab_" + (i + 2));
    check(
      result.role === "tool" && result.tool_call_id === id && typeof result.content === "string",
    );
    wire.push(
      {
        role: "assistant",
        content_items: [
          {
            type: "tool_call.done",
            tool_call_id: id,
            name: fn.name,
            arguments: JSON.stringify({ event }),
          },
        ],
      },
      {
        role: "user",
        content_items: [{ type: "tool_result.done", tool_call_id: id, text: result.content }],
      },
    );
  }
  return {
    step: event + "/" + history.length,
    body: JSON.stringify({ model, messages: wire, config }),
  };
}

// As in sumModalityCounts, "tool" counts calls, never tokens. MMSP 0.5
// reported a single number per bucket. A null bucket has no billed tokens.
function tokens(bucket) {
  if (bucket === null) return 0;
  const counts =
    typeof bucket === "number" ? [bucket] : [bucket.text, bucket.image, bucket.video, bucket.audio];
  check(counts.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 1e9));
  return counts.reduce((sum, n) => sum + n, 0);
}

function chat(raw, key) {
  let stopped = false,
    done = false,
    usage,
    call;
  const text = [];
  for (const block of raw.replaceAll("\r\n", "\n").split("\n\n")) {
    const lines = block.split("\n").filter((s) => s && !s.startsWith(":"));
    if (!lines.length) continue;
    check(!done && lines.every((s) => s.startsWith("data:")));
    const data = lines.map((s) => s.slice(5).trimStart()).join("\n");
    if (data === "[DONE]") {
      done = true;
      continue;
    }
    const e = JSON.parse(data);
    const items = e.content_items;
    check(!stopped && !("error" in e) && e.role === "assistant" && Array.isArray(items));
    if (e.event_type === "stop") {
      check(items.length === 0 && e.finish_reason === (call ? "tool_call" : "stop"));
      const u = e.usage_metadata;
      const cached = tokens(u.cached_tokens);
      const thinking = tokens(u.thoughts_tokens);
      const prompt = cached + tokens(u.prompt_tokens);
      const completion = thinking + tokens(u.response_tokens);
      check(prompt <= 1e9 && completion <= 1e9);
      usage = {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
        prompt_tokens_details: { cached_tokens: cached },
        completion_tokens_details: { reasoning_tokens: thinking },
      };
      stopped = true;
      continue;
    }
    check(
      e.event_type === "delta" &&
        items.length === 1 &&
        e.finish_reason == null &&
        e.usage_metadata == null,
    );
    const item = items[0];
    // Each *.done item already contains all of the preceding *.delta fragments.
    if (["thinking.delta", "thinking.done", "text.delta", "tool_call.delta"].includes(item.type))
      continue;
    if (item.type === "text.done") {
      check(typeof item.text === "string");
      text.push(item.text);
    } else {
      const { name, arguments: args, tool_call_id: id } = item;
      check(item.type === "tool_call.done" && !call && names.has(name));
      check(typeof id === "string" && /^[\w.:-]{1,256}$/.test(id) && typeof args === "string");
      const parsed = JSON.parse(args);
      check(parsed && typeof parsed === "object" && !Array.isArray(parsed));
      call = {
        index: 0,
        id,
        type: "function",
        function: { name, arguments: args },
      };
    }
  }
  const content = text.join("");
  check(stopped && done && (call || content.trim()));
  const delta = { role: "assistant" };
  if (content) delta.content = content;
  if (call) delta.tool_calls = [call];
  const packet = JSON.stringify({
    choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }],
    usage,
  });
  check(key.length < 8 || !packet.includes(key));
  return new Response("data: " + packet + "\n\ndata: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

export function mmspFetch(endpoint, fetchImpl = fetch) {
  const url = typeof endpoint === "string" && URL.parse(endpoint);
  check(url && url.protocol === "https:" && !url.username && !url.password);
  check(url.pathname.endsWith("/v1/stream") && endpoint === url.origin + url.pathname);
  const expected = endpoint.slice(0, -"stream".length) + "chat/completions";
  const attempts = new Set();
  let remaining = 1_048_576; // Additional cumulative raw MMSP wire budget, before translation.
  return async (input, options) => {
    try {
      const { method, redirect, signal, headers } = options;
      check(input === expected && method === "POST" && redirect === "error");
      check(signal instanceof AbortSignal && !signal.aborted);
      const authorization = headers.authorization;
      check(typeof authorization === "string" && /^Bearer [!-~]{1,4096}$/.test(authorization));
      const { step, body } = payload(JSON.parse(options.body));
      // A runtime retry of the same synthetic event and tool step cannot spend twice.
      check(attempts.size < 16 && !attempts.has(step));
      remaining -= Buffer.byteLength(body);
      check(remaining > 0);
      attempts.add(step);
      const response = await fetchImpl(endpoint, {
        method,
        redirect,
        signal,
        body,
        headers: {
          authorization,
          "content-type": "application/json",
          accept: "text/event-stream",
        },
      });
      if (
        response.status !== 200 ||
        response.redirected ||
        !/^text\/event-stream(?:;|$)/i.test(response.headers.get("content-type"))
      ) {
        await response.body?.cancel();
        check(false);
      }
      // Do not expose even a complete tool call until the whole stream validates.
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const chunks = [];
      for await (const chunk of response.body) {
        remaining -= chunk.byteLength;
        check(remaining >= 0 && !signal.aborted);
        chunks.push(decoder.decode(chunk, { stream: true }));
      }
      check(!signal.aborted);
      return chat(chunks.join("") + decoder.decode(), authorization.slice(7));
    } catch {
      throw Error("mmsp_refused");
    }
  };
}
