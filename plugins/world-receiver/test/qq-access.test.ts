import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { accessPolicy, type Access } from "../src/qq-access.js";
function fixture(send: boolean, sendMedia = false) {
  let client!: Access,
    live = true;
  const commit = vi.fn(async (live: () => boolean) => {
    expect(live()).toBe(true);
  });
  const wire = {
    prepareMedia: vi.fn(async () => commit),
    permissions: vi.fn(async () => ({ allow: true })),
    sendProactive: vi.fn(async () => {}),
  };
  const peer = createHash("sha256")
    .update(JSON.stringify(["qq", "42", "group", "room"]))
    .digest("hex");
  const permission = vi.fn();
  const policy = accessPolicy(
    "42",
    [{ kind: "group", peer, permissions: true, send, sendMedia }],
    () => live,
    {
      access(v) {
        client = v;
      },
      permission,
    },
  );
  policy.onAccess!(wire);
  const post = () => client.sendProactive("group", "room", "hi", () => true);
  const query = () => client.permissions("group", "room");
  return {
    commit,
    upload: () =>
      client.prepareMedia!(
        "group",
        "room",
        { kind: "file", name: "x", data: Buffer.from("hi") },
        () => true,
      ),
    wire,
    query,
    post,
    permission,
    policy,
    client,
    stop() {
      live = false;
    },
  };
}
it("text authorization alone cannot register files; delivery needs a second grant", async () => {
  const text = fixture(true);
  await text.query();
  await expect(text.upload()).rejects.toThrow("media_not_enabled");
  expect(text.wire.prepareMedia).not.toHaveBeenCalled();
  const f = fixture(true, true);
  await f.query();
  const first = await f.upload();
  await expect(first(() => true)).rejects.toThrow("send_denied");
  await f.query();
  const second = await f.upload();
  await f.query();
  await second(() => true);
  await f.query();
  await expect(second(() => true)).rejects.toThrow("send_denied");
  expect(f.commit).toHaveBeenCalledOnce();
});
it("an upload cannot survive a revoke and regrant even if the bot reconnects", async () => {
  const f = fixture(true, true);
  await f.query();
  const post = await f.upload();
  for (const allow of [false, true])
    f.policy.onPermission!({ kind: "group", openid: "room", timestamp: 1, allow });
  await f.query();
  await expect(post(() => true)).rejects.toThrow("send_denied");
  const fresh = await f.upload();
  f.policy.reset();
  await expect(fresh(() => true)).rejects.toThrow("send_denied");
  expect(f.commit).not.toHaveBeenCalled();
});
it("keeps queries and a single live POST bound to the same authorized peer", async () => {
  const f = fixture(true);
  await expect(f.client.permissions("c2c", "room")).rejects.toThrow("permission_unavailable");
  await expect(f.client.permissions("group", "other")).rejects.toThrow("permission_unavailable");
  await expect(f.post()).rejects.toThrow("send_denied");
  await f.query();
  await f.post();
  await expect(f.post()).rejects.toThrow("send_denied");
  expect(f.wire.permissions).toHaveBeenCalledOnce();
  expect(f.wire.sendProactive).toHaveBeenCalledOnce();
  const view = fixture(false);
  await view.query();
  await expect(view.post()).rejects.toThrow("send_denied");
});
it("drops grants on permission changes, disconnects and binding replacement", async () => {
  const f = fixture(true);
  const pending = f.query();
  const event = { kind: "group" as const, openid: "room", timestamp: 1, allow: false };
  f.policy.onPermission!({ ...event, openid: "other" });
  f.policy.onPermission!(event);
  await expect(pending).rejects.toThrow("permission_changed");
  expect(f.permission).toHaveBeenCalledExactlyOnceWith(event);
  await expect(f.post()).rejects.toThrow("send_denied");
  await f.query();
  f.policy.reset();
  await expect(f.post()).rejects.toThrow("send_denied");
  const g = fixture(true);
  await g.query();
  g.stop();
  await expect(g.post()).rejects.toThrow("send_denied");
  expect(f.wire.sendProactive).not.toHaveBeenCalled();
});
