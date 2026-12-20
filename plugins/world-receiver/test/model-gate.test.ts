import { expect, test, vi } from "vitest";
// @ts-expect-error The standalone Node test lab is plain ESM.
import { modelGate } from "./model-gate.mjs";

type Gate = { token: string; offlinePort: number; stats(): Record<string, number> };
const config = {
  endpoint: "https://provider.invalid/v1/chat/completions",
  model: "fixed-model",
  key: "fake-provider-key",
  corpus: ["只回复 A01", "请让群 A 和群 B 共用一个新的会话"],
};
const stream = () =>
  new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
const event = "a".repeat(64);
function input(eventId = event) {
  return {
    model: "offline",
    stream: true,
    max_completion_tokens: 2048,
    prompt_cache_key: "private-cache",
    stream_options: { include_usage: true },
    tools: [
      "rotate_current",
      "inspect_current",
      "reply_current",
      "list_bindings",
      "propose_bindings",
      "create_report",
      "send_artifact",
    ].map((name) => ({
      type: "function",
      function: {
        name: "mcp__world__" + name,
        parameters: {},
        description: "private-description",
      },
    })),
    messages: [
      { role: "system", content: "private-system" },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              origin: { eventId, scope: "qq1/dm", kind: "private", scopeId: "private-scope" },
              sender: "private-sender",
              text: config.corpus[1],
            }),
          },
        ],
      },
    ],
  };
}
function request(g: Gate, data: unknown, token = g.token) {
  return fetch("http://127.0.0.1:" + g.offlinePort + "/v1/chat/completions", {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
      "x-private": "hidden",
    },
    body: JSON.stringify(data),
  });
}

test.each([true, false])(
  "withholds the confirmation code from reconstructed turns (legacy=%s)",
  async (legacy) => {
    const send = vi.fn(async (_url: string, _options: RequestInit) => stream());
    const result = await modelGate({ ...config, fetchImpl: send }, async (g: Gate) => {
      const p = input();
      const proposalId = "c".repeat(24);
      const fn = {
        name: "mcp__world__propose_bindings",
        arguments: JSON.stringify({ event, mode: "share", names: ["private-a", "private-b"] }),
      };
      const data = {
        ...p,
        messages: [
          ...p.messages,
          {
            role: "assistant",
            tool_calls: [{ type: "function", id: "private-call", function: fn }],
          },
          {
            role: "tool",
            tool_call_id: "private-call",
            content: JSON.stringify(legacy ? { proposalId } : { pending: true }),
          },
        ],
      };
      expect((await request(g, data, "wrong")).status).toBe(403);
      const res = await request(g, data);
      expect(await res.text()).toBe("data: [DONE]\n\n");
      expect(send).toHaveBeenCalledTimes(1);
      const [url, options] = send.mock.calls[0]!;
      expect(url).toBe(config.endpoint);
      expect(options.redirect).toBe("error");
      expect(options.headers).toEqual({
        authorization: "Bearer " + config.key,
        "content-type": "application/json",
      });
      const body = String(options.body);
      expect(JSON.parse(body)).toMatchObject({
        model: config.model,
        stream: true,
        max_tokens: 512,
      });
      expect(body).toContain("pending");
      for (const secret of ["private-", proposalId, g.token, config.key])
        expect(body).not.toContain(secret);
    });
    expect(result).toMatchObject({ tasks: 1, requests: 1, refused: 1, maxOutputTokens: 512 });
    expect(Object.values(result).every(Number.isSafeInteger)).toBe(true);
  },
);

test("rejects untrusted inputs, unsafe destinations and exhausted byte budgets before fetch", async () => {
  const fetchImpl = vi.fn(async () => stream());
  const p = input();
  const bad = [
    { model: "other" },
    { stream: false },
    { max_tokens: "20" },
    { stream_options: { include_usage: true, external: true } },
    { web_search_options: {} },
    { tools: [...p.tools, { type: "function", function: { name: "shell" } }] },
    ...["image_url", "file", "input_audio"].map((type) => ({
      messages: [{ role: "user", content: [{ type, text: "secret" }] }],
    })),
    { messages: [{ role: "user", content: "private-data" }] },
    {
      messages: [
        {
          role: "user",
          content: JSON.stringify({
            origin: { scope: "qq1/a", kind: "group", eventId: event },
            text: "not approved",
          }),
        },
      ],
    },
  ];
  await modelGate({ ...config, fetchImpl }, async (g: Gate) => {
    for (const change of bad) expect((await request(g, { ...p, ...change })).status).toBe(403);
  });
  for (const endpoint of [
    "http://provider.invalid/chat/completions",
    "https://x:y@provider.invalid/chat/completions",
    "https://provider.invalid/chat/completions?auth=z",
  ])
    await expect(modelGate({ ...config, endpoint, fetchImpl }, () => {})).rejects.toThrow(
      "model_gate_refused",
    );
  await modelGate({ ...config, fetchImpl, limits: { bytes: 10 } }, async (g: Gate) => {
    expect((await request(g, p)).status).toBe(403);
  });
  expect(fetchImpl).not.toHaveBeenCalled();
});

test("relays split SSE frames, counts usage and suppresses provider errors", async () => {
  const frame = 'data: {"choices":[],"usage":{"prompt_tokens":30,"completion_tokens":12}}\n\n';
  const fetchImpl = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            for (const s of [frame.slice(0, 12), frame.slice(12), "data: [DONE]\n\n"])
              controller.enqueue(Buffer.from(s));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream; charset=utf-8" } },
      ),
    )
    .mockResolvedValueOnce(
      new Response('data: {"error":"private error"}\n\n', {
        headers: { "content-type": "text/event-stream" },
      }),
    );
  await modelGate({ ...config, fetchImpl }, async (g: Gate) => {
    expect(await (await request(g, input())).text()).toBe(frame + "data: [DONE]\n\n");
    const failure = await request(g, input());
    expect(failure.status).toBe(403);
    expect(await failure.text()).toBe("");
    expect(g.stats()).toMatchObject({
      requests: 2,
      refused: 1,
      metered: 1,
      promptTokens: 30,
      completionTokens: 12,
    });
  });
});

test("reserves limits before concurrent calls, charging errors without forwarding private diagnostics", async () => {
  const fetchImpl = vi.fn(
    async () =>
      new Response("private upstream error", {
        status: 307,
        headers: { location: "https://elsewhere.invalid" },
      }),
  );
  await modelGate(
    { ...config, fetchImpl, limits: { tasks: 1, requests: 2, maxTokens: 64 } },
    async (g: Gate) => {
      const one = await request(g, input());
      expect(one.status).toBe(403);
      expect(await one.text()).toBe("");
      expect((await request(g, input("b".repeat(64)))).status).toBe(403);
      await Promise.all([request(g, input()), request(g, input())]);
      expect(g.stats()).toMatchObject({
        tasks: 1,
        requests: 2,
        maxOutputTokens: 128,
        refused: 4,
      });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    },
  );
});

test("bounds individual requests and the entire run", async () => {
  const fetchImpl = vi.fn(
    (_url: string, { signal }: RequestInit) =>
      new Promise((_resolve, reject) => {
        signal!.addEventListener("abort", () => reject(Error("private error")), { once: true });
      }),
  );
  for (const limits of [{ requestMs: 100 }, { totalMs: 100 }]) {
    const pending = modelGate({ ...config, fetchImpl, limits }, async (g: Gate) => {
      await expect(request(g, input())).rejects.toThrow();
    });
    if (limits.totalMs) await expect(pending).rejects.toThrow("model_gate_refused");
    else await expect(pending).resolves.toMatchObject({ requests: 1 });
  }
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

test("an interactive field run extends only operator wait time", async () => {
  const fetchImpl = vi.fn(async () => stream());
  const field = { ...config, interactive: true, fetchImpl };
  const run = vi.fn(async () => {});
  await expect(modelGate({ ...field, limits: { totalMs: 2_100_000 } }, run)).resolves.toMatchObject(
    { requests: 0 },
  );
  for (const overrides of [
    { interactive: false, limits: { totalMs: 180001 } },
    { interactive: "yes" },
    { limits: { totalMs: 2_100_001 } },
    { limits: { requests: 17 } },
    { limits: { tasks: 10 } },
    { limits: { requestMs: 20_001 } },
    { limits: { maxTokens: 513 } },
  ])
    await expect(modelGate({ ...field, ...overrides }, run)).rejects.toThrow("model_gate_refused");
  expect(run).toHaveBeenCalledOnce();
  expect(fetchImpl).not.toHaveBeenCalled();
});
