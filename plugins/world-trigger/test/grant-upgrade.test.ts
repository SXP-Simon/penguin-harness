import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { Hooks } from "../src/hooks.js";
import { digest } from "../src/delivery.js";
import type { Input } from "../src/manager.js";

test("v4 grants stay readable, a replacement upgrades atomically and persists across restart and sealing", () => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const dir = mkdtempSync(join(tmpdir(), "grant-checkpoint-"));
  const path = join(dir, "hooks.db");
  const open = () => new Hooks(path, "p");
  let store = open();
  const db = new DatabaseSync(path);
  const version = () => db.prepare("PRAGMA user_version").get()?.user_version;
  const lease = digest(["lease"]);
  const sender = digest(["sender"]);
  try {
    const key = digest(["group"]);
    const h = store.set({
      name: "a",
      key,
      kind: "group",
      scope: "qq/a",
      session: "shared",
      on: "mention",
      back: "none",
      observe: false,
    });
    const b = store.set({ ...h, key: digest(["b"]), name: "b", scope: "qq/b" }, undefined, true);
    store.close();
    db.exec("DROP TABLE identity_checkpoints; PRAGMA user_version=4");
    db.prepare("INSERT INTO identity_grants VALUES (?,?,?,?,?,?,?)").run(
      "legacy",
      lease,
      h.id,
      key,
      sender,
      "operator",
      JSON.stringify([{ id: h.id, key }]),
    );
    store = open();
    const e: Input = {
      sender,
      key,
      kind: "group",
      platform: "qq",
      mentioned: true,
      self: false,
      original: true,
      text: "/new",
      eventId: digest(["prior"]),
      media: [],
      cursor: { epoch: "one", seq: 10 },
      subscription: "sub",
      consumer: "worker",
      deliveryId: digest(["delivery"]),
      canRotate: false,
      replyAvailable: false,
    };
    expect(store.identity.token(lease, e, "rotate", [h])).toBe("legacy");
    expect(version()).toBe(4);
    const p = store.identity.begin(lease, { ...h, role: "operator", sender });
    expect(
      store.identity.accept(lease, {
        ...e,
        eventId: digest(["pair"]),
        text: "",
        cursor: { epoch: "one", seq: 9 },
        control: { op: "pair", proof: digest(["world.control.v1", "pair", p.code]) },
      }),
    ).toBe(true);
    db.exec(
      "CREATE TRIGGER fail BEFORE INSERT ON identity_checkpoints BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    );
    expect(() => store.identity.confirm(lease, p.id, sender, e.cursor)).toThrow("interrupted");
    expect(store.identity.token(lease, e, "rotate", [h])).toBe("legacy");
    expect(version()).toBe(4);
    db.exec("DROP TRIGGER fail");
    const grant = store.identity.confirm(lease, p.id, sender, e.cursor);
    expect(version()).toBe(6);
    store.close();
    store = open();
    expect(store.identity.token(lease, e, "rotate", [h])).toBeUndefined();
    const fresh = { ...e, eventId: digest(["new"]), cursor: { epoch: "one", seq: 11 } };
    expect(store.identity.token(lease, fresh, "rotate", [h])).toBe(grant.id);
    expect(
      store.identity.token(lease, { ...fresh, cursor: { epoch: "two", seq: 1 } }, "rotate", [h]),
    ).toBe(grant.id);
    store.remove(b.name, b.version);
    expect(store.blocked(h.session)).toBe(true);
    expect(version()).toBe(6);
  } finally {
    store.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
