import { expect, test, vi } from "vitest";
// @ts-expect-error The standalone test bridge is plain ESM.
import { mmspFetch } from "./model-mmsp.mjs";

const endpoint = "https://provider.invalid/prefix/v1/stream";
const chat = "https://provider.invalid/prefix/v1/chat/completions";
const event = "a".repeat(64);
const name = "mcp__world__list_bindings";
const fn = { name, description: "list", parameters: { type: "object" } };
const content = JSON.stringify({
  origin: { eventId: event },
  text: "合成测试",
});
const headers = { "content-type": "text/event-stream; charset=utf-8" };
const args = JSON.stringify({ event });
const request = {
  model: "test",
  messages: [
    { role: "system", content: "system" },
    { role: "user", content },
  ],
  max_tokens: 123,
  stream: true,
  tools: [{ type: "function", function: fn }],
};
function options(body: unknown = request) {
  return {
    method: "POST",
    redirect: "error",
    signal: new AbortController().signal,
    body: JSON.stringify(body),
    headers: { authorization: "Bearer dummy-secret", ignored: "ignored" },
  };
}
const data = (item: unknown) => "data: " + JSON.stringify(item) + "\r\n\r\n";
const delta = (item: object) =>
  data({
    role: "assistant",
    event_type: "delta",
    content_items: [item],
    finish_reason: null,
    usage_metadata: null,
  });
const stop = (finish_reason = "stop", response_tokens = 5) =>
  data({
    role: "assistant",
    event_type: "stop",
    content_items: [],
    finish_reason,
    usage_metadata: {
      cached_tokens: null,
      prompt_tokens: { text: 3, image: 2, audio: 1, video: 1, tool: 19 },
      thoughts_tokens: 2,
      response_tokens,
    },
  });
const done = "data: [DONE]\r\n\r\n";
const call = {
  type: "tool_call.done",
  name,
  arguments: args,
  tool_call_id: "call_1",
};
const answer = delta({ type: "text.done", text: "合成" });
const ok = answer + stop() + done;
const stream = (raw: string) => new Response(raw, { headers });

test("translates a bounded synthetic tool turn, never forwards private headers or extra config", async () => {
  const send = vi.fn(async (_url: string, _options: RequestInit) =>
    stream(
      delta({ type: "thinking.done", thinking: "private" }) +
        delta({ ...call, type: "tool_call.delta" }) +
        delta(call) +
        stop("tool_call") +
        done,
    ),
  );
  const opts = options({
    ...request,
    webtool_config: { ignored: true },
    messages: [
      ...request.messages,
      {
        role: "assistant",
        tool_calls: [
          {
            type: "function",
            id: "lab_2",
            function: { name, arguments: args },
          },
        ],
      },
      { role: "tool", tool_call_id: "lab_2", content: "{}" },
    ],
  });
  const result = await mmspFetch(endpoint, send)(chat, opts);
  expect(send).toHaveBeenCalledTimes(1);
  const [url, init] = send.mock.calls[0]!;
  expect(url).toBe(endpoint);
  expect(init.signal).toBe(opts.signal);
  expect(init.redirect).toBe("error");
  expect(init.method).toBe("POST");
  expect(init.headers).toEqual({
    authorization: "Bearer dummy-secret",
    "content-type": "application/json",
    accept: "text/event-stream",
  });
  expect(JSON.parse(String(init.body))).toEqual({
    model: "test",
    config: { system_prompt: "system", max_tokens: 123, tools: [fn] },
    messages: [
      { role: "user", content_items: [{ type: "text.done", text: content }] },
      {
        role: "assistant",
        content_items: [{ ...call, tool_call_id: "lab_2" }],
      },
      {
        role: "user",
        content_items: [{ type: "tool_result.done", text: "{}", tool_call_id: "lab_2" }],
      },
    ],
  });
  const raw = await result.text();
  expect(raw).not.toContain("private");
  expect(raw.endsWith("data: [DONE]\n\n")).toBe(true);
  expect(JSON.parse(raw.split("\n")[0].slice(6))).toMatchObject({
    choices: [
      {
        finish_reason: "tool_calls",
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              type: "function",
              function: { name, arguments: args },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 7, completion_tokens: 7, total_tokens: 14 },
  });
});

test("decodes fragmented UTF-8 and suppresses thinking and duplicated deltas", async () => {
  const raw = ": heartbeat\r\n\r\n" + delta({ type: "text.delta", text: "合" }) + ok;
  const output = await mmspFetch(
    endpoint,
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            for (const byte of Buffer.from(raw)) c.enqueue(Uint8Array.of(byte));
            c.close();
          },
        }),
        { headers },
      ),
  )(chat, options());
  expect(await output.text()).toContain('"content":"合成"');
});

test("rejects endpoint substitutions, redirects, bad budgets and pre-aborted calls before dispatch", async () => {
  const send = vi.fn();
  for (const bad of [
    "http://provider.invalid/v1/stream",
    endpoint + "?x",
    endpoint + "#",
    chat,
    "https://user@provider.invalid/v1/stream",
  ])
    expect(() => mmspFetch(bad, send)).toThrow("mmsp_refused");
  const adapter = mmspFetch(endpoint, send);
  for (const bad of [
    chat.replace("provider", "other"),
    chat.replace("prefix", "else"),
    chat + "?x",
  ])
    await expect(adapter(bad, options())).rejects.toThrow("mmsp_refused");
  for (const opts of [
    { ...options(), redirect: "follow" },
    { ...options(), signal: AbortSignal.abort() },
    options({ ...request, max_tokens: 513 }),
    options({
      ...request,
      tools: [{ type: "function", function: { name: "external" } }],
    }),
  ])
    await expect(adapter(chat, opts)).rejects.toThrow("mmsp_refused");
  expect(send).not.toHaveBeenCalled();
});

test("never retries a failed step or discloses a provider error", async () => {
  const send = vi.fn(async () => new Response("private", { status: 410 }));
  const adapter = mmspFetch(endpoint, send);
  for (let i = 0; i < 2; i++)
    await expect(adapter(chat, options())).rejects.toThrow(/^mmsp_refused$/);
  expect(send).toHaveBeenCalledTimes(1);
});

test("rejects interrupted, invalid or malicious responses before releasing a tool", async () => {
  for (const raw of [
    answer + done,
    answer + stop(),
    delta(call) + data({ error: { message: "private" } }) + done,
    delta({ ...call, name: "external" }) + stop("tool_call") + done,
    delta(call) + delta(call) + stop("tool_call") + done,
    delta(call) + stop() + done,
    answer + stop("stop", -1) + done,
    ok + answer,
    delta({ type: "text.done", text: "dummy-secret" }) + stop() + done,
    delta({ type: "inline_data.done", data: "ignored" }) + stop() + done,
    "data: broken\n\n",
  ]) {
    await expect(mmspFetch(endpoint, async () => stream(raw))(chat, options())).rejects.toThrow(
      /^mmsp_refused$/,
    );
  }
  for (const bad of [
    new Response(ok),
    new Response(
      new ReadableStream({
        start(c) {
          c.error(Error("private"));
        },
      }),
      { headers },
    ),
  ])
    await expect(mmspFetch(endpoint, async () => bad)(chat, options())).rejects.toThrow(
      /^mmsp_refused$/,
    );
});

test("charges raw bytes across calls even for ignored SSE comments", async () => {
  const adapter = mmspFetch(endpoint, async () => stream(":" + "x".repeat(530000) + "\n\n" + ok));
  expect((await adapter(chat, options())).ok).toBe(true);
  const next = JSON.parse(JSON.stringify(request).replace(event, "b".repeat(64)));
  await expect(adapter(chat, options(next))).rejects.toThrow("mmsp_refused");
});
