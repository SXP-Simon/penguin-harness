import { afterEach, expect, it, vi } from "vitest";
import { createQQTransport, QQ_API_BASE } from "../src/qq-api.js";

it.each([
  ["group", 11253, "permission_api_denied"],
  ["c2c", 40184001, "relationship_missing"],
] as const)(
  "reports %s lookup eligibility separately from a disabled switch",
  async (kind, code, reason) => {
    const { request, client } = setup(Response.json({ code, message: "hidden" }, { status: 403 }));
    await expect(client.permissions!(kind, "target")).rejects.toThrow(reason);
    expect(request).toHaveBeenCalledTimes(2);
  },
);

afterEach(() => {
  vi.unstubAllGlobals();
});
function setup(...responses: Response[]) {
  const request = vi.fn(async (_url: string, _opts: RequestInit) => responses.shift()!);
  responses.unshift(Response.json({ access_token: "token", expires_in: 7200 }));
  vi.stubGlobal("fetch", request);
  const client = createQQTransport().createClient({ appId: "100", appSecret: "test" });
  return { request, client };
}
it.each([
  ["group", "groups", "bot_state"],
  ["c2c", "users", "info"],
] as const)(
  "projects %s permissions and sends without a reply anchor",
  async (kind, plural, endpoint) => {
    const { request, client } = setup(
      Response.json({
        allow_proactive_msg: true,
        recv_msg_setting: "all",
        username: "secret",
        member_openid: "not-for-cli",
      }),
      Response.json({ id: "ok" }),
    );
    expect(await client.permissions!(kind, "target")).toEqual({
      allow: true,
      ...(kind === "group" ? { receive: "all" } : {}),
    });
    await client.sendProactive!(kind, "target", "hello", () => true);
    const base = QQ_API_BASE + "/v2/" + plural + "/target/";
    expect(request.mock.calls[1]).toEqual([
      base + endpoint,
      expect.objectContaining({ method: "GET", redirect: "error" }),
    ]);
    expect(request.mock.calls[2]).toEqual([
      base + "messages",
      expect.objectContaining({ method: "POST", redirect: "error" }),
    ]);
    expect(JSON.parse(String(request.mock.calls[2]![1].body))).toEqual({
      msg_type: 0,
      content: "hello",
    });
  },
);
it("requires a real boolean and a live guard", async () => {
  const { request, client } = setup(
    Response.json({ allow_proactive_msg: "true" }),
    Response.json({ allow_proactive_msg: false }),
  );
  await expect(client.permissions!("group", "../foo")).rejects.toThrow("invalid_target");
  await expect(client.permissions!("c2c", "foo")).rejects.toThrow("permission_unavailable");
  expect(await client.permissions!("c2c", "foo")).toEqual({ allow: false });
  await expect(client.sendProactive!("group", "foo", "hello", () => false)).rejects.toThrow(
    "send_denied",
  );
  expect(request).toHaveBeenCalledTimes(3);
});
it.each([
  [401, {}, "send_unconfirmed"],
  [202, { id: "audit" }, "send_unconfirmed"],
  [200, {}, "send_unconfirmed"],
  [429, {}, "send_rate_limited"],
  [400, { code: 40034105 }, "send_denied"],
] as const)("does not retry a %s POST or expose errors", async (status, data, reason) => {
  const { request, client } = setup(Response.json({ ...data, message: "secret" }, { status }));
  await expect(client.sendProactive!("group", "foo", "hi", () => true)).rejects.toThrow(reason);
  expect(request).toHaveBeenCalledTimes(2);
});
