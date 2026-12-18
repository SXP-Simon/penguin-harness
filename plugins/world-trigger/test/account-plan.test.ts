import { expect, test } from "vitest";
import { accountCatalog, preview } from "../src/account-plan.js";
import { scopeIdentity } from "../src/delivery.js";
import type { Hook } from "../src/hooks.js";
const root = { on: "fs", platform: "feishu", bot: "b" };
function row(n: string) {
  const channel = {
    platform: root.platform,
    bot: root.bot,
    kind: "group",
    topic: null,
    peer: "chat",
    segments: ["thread", n],
  };
  return {
    on: "fs/team/thread/" + n,
    key: scopeIdentity(channel).key,
    channel,
    events: ["mention"],
    autoSession: true,
  };
}
const a = row("42"),
  b = row("43");
const load = (rows: unknown[], roots = [root]) =>
  accountCatalog(async (_, p) => ("on" in p ? rows : roots), "fs");
test("an account preview uses exact bot, type and stable identities, not prefixes", async () => {
  const selected = await load([a, { ...b, autoSession: undefined }]);
  expect(selected.scopes).toEqual([{ key: a.key, scope: a.on, reply: false }]);
  for (const r of [
    { ...a, key: b.key },
    { ...a, channel: { ...a.channel, bot: "other" } },
    { ...a, channel: { ...a.channel, kind: "private" } },
    { ...a, on: "fs2/chat" },
    { ...a, events: [] },
    { ...a, dryRunOnly: true },
  ]) {
    await expect(load([r])).rejects.toThrow("invalid_account_scope");
  }
  await expect(load([a, a])).rejects.toThrow("invalid_account_scope");
  await expect(load([a], [root, root])).rejects.toThrow("unknown_account");
});
test("preview survives catalog reorder but not alias reuse, changed rights, changed agent or a manual assignment", async () => {
  const look = (rows: unknown[]) => load(rows).then((cat) => preview(cat, "ema", undefined, []));
  const first = await look([a, b]);
  expect((await look([b, a])).selection).toEqual(first.selection);
  for (const r of [[a], [a, { ...b, on: "fs/renamed" }], [a, { ...b, reply: {} }]]) {
    expect((await look(r)).selection).not.toEqual(first.selection);
  }
  const cat = await load([a, b]);
  const h = { id: "h", name: "daily", version: 1, key: a.key, on: "mention" } as Hook;
  expect(preview(cat, "other", undefined, []).selection).not.toBe(first.selection);
  const pin = preview(cat, "ema", undefined, [h]);
  expect(pin.selection).not.toBe(first.selection);
  expect(pin.scopes.find((r) => r.key === a.key)).toMatchObject({
    state: "fixed",
    fixed: ["daily"],
  });
  expect(preview(cat, "ema", undefined, [{ ...h, observe: true }]).selection).toBe(first.selection);
});
