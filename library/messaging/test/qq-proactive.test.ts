import { afterEach, expect, it, vi } from "vitest";
import { createQQTransport, QQ_API_BASE } from "../src/qq-api.js";

it.each([
  ["group", "image", 1],
  ["c2c", "image", 1],
  ["group", "voice", 3],
  ["c2c", "voice", 3],
  ["group", "file", 4],
  ["c2c", "file", 4],
] as const)("registers %s %s without posting, then sends once", async (kind, type, file_type) => {
  const { request, client } = setup(
    Response.json({ file_info: "bound" }),
    Response.json({ id: "msg" }),
  );
  const data = Buffer.from("offline");
  const commit = await client.prepareMedia!(
    kind,
    "peer",
    { kind: type, name: "sample", data },
    () => true,
  );
  const root = QQ_API_BASE + "/v2/" + (kind === "group" ? "groups" : "users") + "/peer";
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]![0]).toBe(root + "/files");
  expect(JSON.parse(String(request.mock.calls[1]![1].body))).toEqual({
    file_type,
    file_name: "sample",
    file_data: data.toString("base64"),
    srv_send_msg: false,
  });
  await commit(() => true);
  await expect(commit(() => true)).rejects.toThrow("send_denied");
  expect(request.mock.calls[2]![0]).toBe(root + "/messages");
  expect(JSON.parse(String(request.mock.calls[2]![1].body))).toEqual({
    msg_type: 7,
    media: { file_info: "bound" },
  });
  expect(request).toHaveBeenCalledTimes(3);
});
it("does not post after revocation or a missing file handle", async () => {
  const { request, client } = setup(Response.json({}), Response.json({ file_info: "bound" }));
  const prepare = () =>
    client.prepareMedia!(
      "group",
      "peer",
      { kind: "file", name: "sample", data: Buffer.from("offline") },
      () => true,
    );
  await expect(prepare()).rejects.toThrow("upload_failed");
  const post = await prepare();
  await expect(post(() => false)).rejects.toThrow("send_denied");
  expect(request).toHaveBeenCalledTimes(3);
});
it("uses guarded multipart registration for larger files", async () => {
  const { request, client } = setup(
    Response.json({
      upload_id: "abc",
      block_size: 4000000,
      parts: [{ index: 0, presigned_url: "https://storage.example/one" }],
    }),
    new Response(null, { status: 200 }),
    Response.json({}),
    Response.json({ file_info: "signed" }),
  );
  const commit = await client.prepareMedia!(
    "group",
    "peer",
    { kind: "file", name: "sample", data: Buffer.alloc(3600000) },
    () => true,
  );
  expect(typeof commit).toBe("function");
  expect(request.mock.calls.map((c) => c[0].split("/").at(-1))).toEqual([
    "getAppAccessToken",
    "upload_prepare",
    "one",
    "upload_part_finish",
    "files",
  ]);
  expect(request.mock.calls[2]![1].headers).not.toHaveProperty("authorization");
  expect(JSON.parse(String(request.mock.calls[4]![1].body))).toMatchObject({
    srv_send_msg: false,
    upload_id: "abc",
  });
});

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

const origin = {
  kind: "group" as const,
  openid: "a",
  content: "reply",
  msgId: "in",
  msgSeq: 1,
  replyValid: () => true,
};
it.each([
  [200, {}],
  [200, { id: " " }],
  [200, { id: "out", err_code: 1 }],
  [200, { id: "out", code: 1 }],
  [202, { id: "review" }],
  [401, {}],
] as const)(
  "requires a synchronous message receipt for a claimed origin (%s)",
  async (status, data) => {
    const { request, client } = setup(Response.json({ ...data, message: "private" }, { status }));
    await expect(client.sendMessage(origin)).rejects.toThrow("send_unconfirmed");
    expect(request).toHaveBeenCalledTimes(2);
  },
);
it("checks the claimed reply after loading the token and never serializes its guard", async () => {
  const { request, client } = setup(Response.json({ id: "accepted", code: 0 }));
  await expect(client.sendMessage({ ...origin, replyValid: () => false })).rejects.toThrow(
    "send_denied",
  );
  expect(request).toHaveBeenCalledTimes(1);
  await client.sendMessage(origin);
  expect(JSON.parse(String(request.mock.calls[1]![1].body))).toEqual({
    msg_type: 0,
    content: "reply",
    msg_id: "in",
    msg_seq: 1,
  });
});
it("a malformed successful body cannot confirm a claimed origin", async () => {
  const { request, client } = setup(new Response("not json"));
  await expect(client.sendMessage(origin)).rejects.toThrow("send_unconfirmed");
  expect(request).toHaveBeenCalledTimes(2);
});

it.each([{ err_code: 1 }, { code: 0, err_code: 1 }, { err_code: 0, code: 1 }])(
  "rejects contradictory proactive receipts and permissions (%j)",
  async (errors) => {
    const { request, client } = setup(
      Response.json({ ...errors, allow_proactive_msg: true }),
      Response.json({ ...errors, id: "ignored" }),
    );
    await expect(client.permissions!("group", "target")).rejects.toThrow("permission_unavailable");
    await expect(client.sendProactive!("group", "target", "hello", () => true)).rejects.toThrow(
      "send_unconfirmed",
    );
    expect(request).toHaveBeenCalledTimes(3);
  },
);
it.each([
  [401, {}],
  [200, { file_info: "ignored", err_code: 1 }],
  [200, { file_info: "ignored", code: 1 }],
  [202, { file_info: "ignored" }],
] as const)("does not retry or commit an unconfirmed registration (%s)", async (status, data) => {
  const { request, client } = setup(
    Response.json(data, { status }),
    Response.json({ access_token: "second", expires_in: 7200 }),
    Response.json({ file_info: "unexpected" }),
  );
  await expect(
    client.prepareMedia!(
      "group",
      "peer",
      { kind: "file", name: "report.txt", data: Buffer.from("fixture") },
      () => true,
    ),
  ).rejects.toThrow("upload_failed");
  expect(request).toHaveBeenCalledTimes(2);
});
