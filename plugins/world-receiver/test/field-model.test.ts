import { expect, it, vi } from "vitest";
// @ts-expect-error Standalone lab.
import { fieldExchange, fieldModel, sample } from "./field-model.mjs";

const eventId = "a".repeat(64);
const report = "请生成测试报告并发到本群";
const share = "请让群 A 和群 B 共用一个新的会话";
const send = (text: string, scope = "qq1/b", history: unknown[] = []) => ({
  body: JSON.stringify({
    messages: [
      { role: "system", content: "test" },
      { role: "user", content: JSON.stringify({ origin: { scope, eventId }, text }) },
      ...history,
    ],
  }),
});
const tool = (name: string, args: Record<string, unknown>) => ({
  function: { name: "mcp__world__" + name, arguments: JSON.stringify(args) },
});
function response(data: string | object) {
  const delta = typeof data === "string" ? { content: data } : { tool_calls: [data] };
  const packet = JSON.stringify({
    choices: [{ delta, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }],
  });
  return new Response("data: " + packet + "\n\ndata: [DONE]\n\n");
}
const getId = (body: string) => JSON.parse(JSON.parse(body).messages[1].content).origin.eventId;
it("does not spend inference on unapproved messages, scopes or repeat steps", async () => {
  const infer = vi.fn(async () => response("B01"));
  const call = fieldExchange(infer);
  for (const p of [
    send("private"),
    send("/pair secret"),
    send(share),
    send(report, "qq1/a"),
    send("只回复 A01"),
  ])
    await expect(call("url", p)).rejects.toThrow();
  expect(infer).not.toHaveBeenCalled();
  await call("url", send("只回复 B01"));
  await expect(call("url", send("只回复 B01"))).rejects.toThrow();
  expect(infer).toHaveBeenCalledOnce();
});
it("restores just the matching event after two real decisions and a final answer", async () => {
  let alias: string | undefined;
  const issued = [
    tool("create_report", { event: eventId, text: sample }),
    tool("send_artifact", { event: eventId, artifactId: "approved" }),
  ];
  const decisions: string[] = [];
  const call = fieldExchange(
    async (_url: string, { body }: { body: string }) => {
      const id = getId(body);
      expect(body).not.toContain(eventId);
      alias ??= id;
      expect(id).toBe(alias);
      const n = decisions.length;
      return response(
        n === 2
          ? "done"
          : tool(
              n ? "send_artifact" : "create_report",
              n ? { event: id, artifactId: "approved" } : { event: id, text: sample },
            ),
      );
    },
    ({ decision }: { decision: string }) => decisions.push(decision),
  );
  const history: unknown[] = [];
  for (let i = 0; i < 3; i++) {
    const reply = await call("url", send(report, "qq1/b", history));
    const delta = JSON.parse((await reply.text()).split("\n")[0].slice(6)).choices[0].delta;
    if (i === 2) expect(delta.content).toBe("done");
    else {
      expect(delta.tool_calls[0]).toEqual(issued[i]);
      history.push(
        { tool_calls: [issued[i]] },
        { content: JSON.stringify(i ? { sent: true } : { artifactId: "approved" }) },
      );
    }
  }
  expect(decisions).toEqual(["create_report", "send_artifact", "text"]);
});
it("neither fabricates cooperative outputs nor repairs model mistakes", async () => {
  for (const [name, text, overrides] of [
    ["list_bindings", report, {}],
    ["create_report", report, { text: "edited" }],
    ["create_report", report, { event: eventId, text: sample }],
    ["list_bindings", "只回复 B01", {}],
  ] as const) {
    const call = fieldExchange(async (_url: string, { body }: { body: string }) =>
      response(tool(name, { event: getId(body), ...overrides })),
    );
    await expect(call("url", send(text))).rejects.toThrow();
  }
  const e = fieldExchange(async () => response("B01!"));
  await expect(e("url", send("只回复 B01"))).rejects.toThrow();
});
it("rejects an invented target even after listing authorized groups", async () => {
  const call = fieldExchange(async (_url: string, { body }: { body: string }) =>
    response(
      JSON.parse(body).messages.length === 2
        ? tool("list_bindings", { event: getId(body) })
        : tool("propose_bindings", { event: getId(body), mode: "share", names: ["a", "other"] }),
    ),
  );
  await call("url", send(share, "qq1/dm"));
  const history = [
    { tool_calls: [tool("list_bindings", { event: eventId })] },
    { content: JSON.stringify({ bindings: [{ name: "a" }, { name: "b" }] }) },
  ];
  await expect(call("url", send(share, "qq1/dm", history))).rejects.toThrow();
});
it("a completed harness without provider usage cannot claim a real model run", async () => {
  const fetchImpl = vi.fn();
  await expect(
    fieldModel(
      {
        stream: "https://example.invalid/v1/stream",
        model: "model",
        key: "test-provider",
        fetchImpl,
      },
      async () => {},
    ),
  ).rejects.toThrow("field_run_incomplete");
  expect(fetchImpl).not.toHaveBeenCalled();
});
