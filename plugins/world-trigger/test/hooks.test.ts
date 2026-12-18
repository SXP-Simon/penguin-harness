import { expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hooks, type HookInput } from "../src/hooks.js";
import { Routes } from "../src/routes.js";

const chat: HookInput = {
  name: "chat",
  scope: "fs1/team/thread/42",
  key: "a".repeat(64),
  kind: "group",
  session: "s1",
  on: "mention",
  back: "origin",
  observe: false,
};
const notes: HookInput = {
  ...chat,
  name: "notes",
  session: "s2",
  on: "message",
  back: "none",
  observe: true,
};
const qa: HookInput = { ...notes, name: "qa", key: "b".repeat(64), scope: "qq1/dev" };
test("output-only and input Task history stay separate after rm and restart; observers can share", async () => {
  const root = mkdtempSync(join(tmpdir(), "im-output-"));
  try {
    const path = join(root, "hooks.db");
    const db = new Hooks(path, "project");
    const daily: HookInput = {
      ...chat,
      name: "daily",
      on: "none",
      back: "scope",
      session: "s2",
      emit: "each",
      split: "line",
      markdown: true,
    };
    db.set(notes);
    const output = db.set(daily);
    expect(db.claim(output, "event")).toBe(false);
    expect(() => db.set({ ...daily, name: "duplicate" })).toThrow("duplicate_output");
    const next = await db.rotate("daily", 1, async () => "s3");
    expect(next).toMatchObject({
      version: 2,
      session: "s3",
      on: "none",
      emit: "each",
      split: "line",
      markdown: true,
    });
    db.remove("daily", 2);
    db.set({ ...chat, emit: "none" });
    const quiet = db.get(chat.name)!;
    expect(db.claim(quiet, "quiet")).toBe(true);
    expect(db.finish(quiet, "quiet", true)).toBe(false);
    db.remove(chat.name, 1);
    db.close();
    const restored = new Hooks(path, "project");
    expect(() => restored.set({ ...daily, session: "s1" }, undefined, true)).toThrow(
      "im_history_not_exportable",
    );
    for (const session of ["s2", "s3"])
      expect(() => restored.set({ ...chat, session }, undefined, true)).toThrow(
        "separate_output_session",
      );
    expect(restored.list()).toHaveLength(1);
    restored.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("fan out and fan in, reverse lookup, replace by version and reject competing replies", () => {
  const h = new Hooks(":memory:", "project");
  const a = h.set(chat);
  expect(a.version).toBe(1);
  h.set(notes);
  h.set(qa);
  expect(h.list({ scope: chat.scope }).map((x) => x.name)).toEqual(["chat", "notes"]);
  expect(h.list({ session: "s2" }).map((x) => x.name)).toEqual(["notes", "qa"]);
  expect(h.list({ scope: qa.scope, session: "s1" })).toEqual([]);
  expect(() => h.set({ ...notes, back: "origin" }, 1)).toThrow("invalid_observe");
  expect(() => h.set({ ...chat, name: "another", on: "message", session: "s4" })).toThrow(
    "ambiguous_reply",
  );
  expect(() => h.set(chat)).toThrow("stale_hook");
  expect(() => h.set({ ...chat, session: "s4" }, 2)).toThrow("stale_hook");
  expect(h.set({ ...chat, session: "s3" }, 1)).toMatchObject({
    id: a.id,
    version: 2,
    session: "s3",
  });
  expect(() => h.remove("chat", 1)).toThrow("stale_hook");
  h.remove("chat", 2);
  expect(h.list().length).toBe(2);
  const fresh = h.set(chat);
  expect(fresh.id).not.toBe(a.id);
  expect(fresh.version).toBe(3);
  h.close();
});
test("sharing Task context requires consent even after rm; scoped observations do not join it", () => {
  const h = new Hooks(":memory:", "p");
  h.set(chat);
  h.set({ ...qa, session: "s1" });
  h.remove("chat", 1);
  const task = { ...qa, session: "s1", observe: false };
  expect(() => h.set(task, 1)).toThrow("context_authorization_required");
  expect(h.get("qa")?.observe).toBe(true);
  expect(h.set(task, 1, true).version).toBe(2);
  expect(h.set(chat).session).toBe("s1");
  h.close();
});
test("separate files and project boundaries, compare-and-swap across handles, restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "im-hooks-"));
  try {
    const file = join(root, "hooks.db");
    const a = new Hooks(file, "p"),
      b = new Hooks(file, "p");
    a.set(chat);
    b.set({ ...chat, session: "s3" }, 1);
    expect(() => a.remove("chat", 1)).toThrow("stale_hook");
    a.refuseRotation("denied");
    a.close();
    b.close();
    expect(() => new Hooks(file, "elsewhere")).toThrow("wrong_project");
    const c = new Hooks(file, "p");
    try {
      expect(c.get("chat")?.session).toBe("s3");
      await expect(c.rotate("chat", 2, async () => "s4", "denied")).rejects.toThrow(
        "control_refused",
      );
      expect(c.get("chat")?.version).toBe(2);
    } finally {
      c.close();
    }
    const old = join(root, "legacy.db");
    new Routes(old).close();
    expect(() => new Hooks(old, "p")).toThrow("not_hook_database");
    new Routes(old).close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("output is reserved once, ordered, bounded and blocked after an ambiguous send and restart", () => {
  const root = mkdtempSync(join(tmpdir(), "im-receipts-"));
  try {
    const path = join(root, "h.db");
    const db = new Hooks(path, "p");
    const h = db.set({ ...chat, emit: "each" });
    expect(() => db.reserveOutput(h, "task", 1, 2)).toThrow("task_not_active");
    db.claim(h, "task");
    expect(db.reserveOutput(h, "task", 1, 2)).toBe(true);
    expect(() => db.reserveOutput(h, "task", 2, 2)).toThrow("output_unconfirmed");
    db.confirmOutput(h, "task", 1);
    expect(db.reserveOutput(h, "task", 1, 2)).toBe(false);
    expect(db.reserveOutput(h, "task", 2, 2)).toBe(true);
    db.confirmOutput(h, "task", 2);
    expect(() => db.reserveOutput(h, "task", 3, 2)).toThrow("output_limit");
    db.finish(h, "task", true, false);
    db.claim(h, "explicit");
    expect(db.reserveOutput(h, "explicit", 0, 2, true)).toBe(true);
    db.confirmOutput(h, "explicit", 0);
    expect(db.reserveOutput(h, "explicit", 1, 2)).toBe(false);
    const out = db.set({ ...chat, name: "daily", session: "s2", on: "none", back: "scope" });
    expect(db.reserveOutput(out, "desktop", 1, 2)).toBe(true);
    db.close();
    const next = new Hooks(path, "p");
    expect(() => next.reserveOutput(out, "desktop", 2, 2)).toThrow("output_unconfirmed");
    expect(next.reserveOutput(out, "another", 1, 2)).toBe(true);
    next.remove("daily", 1);
    expect(() => next.reserveOutput(out, "later", 1, 2)).toThrow("stale_hook");
    next.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("separate claims by hook, one reply and no stale completions after rotate", async () => {
  const h = new Hooks(":memory:", "p");
  const a = h.set(chat);
  const b = h.set({ ...notes, observe: false });
  expect(h.claim(a, "evt")).toBe(true);
  expect(h.claim(b, "evt")).toBe(true);
  expect(h.claim(a, "evt")).toBe(false);
  expect(h.finish(b, "evt", true)).toBe(false);
  const next = await h.rotate("chat", 1, async () => "s3", "control");
  expect(next).toMatchObject({ version: 2, session: "s3" });
  h.refuseRotation("control");
  expect(
    await h.rotate(
      "chat",
      1,
      async () => {
        throw Error("duplicate");
      },
      "control",
    ),
  ).toEqual(next);
  expect(h.get("notes")).toEqual(b);
  expect(h.finish(a, "evt", true)).toBe(false);
  expect(h.claim(next, "evt")).toBe(false);
  expect(h.claim(next, "fresh")).toBe(true);
  expect(h.finish(next, "fresh", true)).toBe(true);
  expect(h.finish(next, "fresh", true)).toBe(false);
  h.close();
});
test("a new holder of the same name cannot read a previous rotation", async () => {
  const h = new Hooks(":memory:", "p");
  h.set(chat);
  const next = await h.rotate("chat", 1, async () => "s3", "old");
  h.set({ ...chat, key: "b".repeat(64), scope: "qq1/other", session: "s4" }, next.version);
  await expect(h.rotate("chat", 3, async () => "forbidden", "old")).rejects.toThrow(
    "wrong_rotation",
  );
  h.remove("chat", 3);
  const other = h.set(chat);
  await expect(h.rotate("chat", other.version, async () => "forbidden", "old")).rejects.toThrow(
    "wrong_rotation",
  );
  expect(h.get("chat")).toEqual(other);
  h.close();
});

test("failed allocation and concurrent changes leave the current binding intact", async () => {
  const h = new Hooks(":memory:", "p");
  const a = h.set(chat);
  await expect(
    h.rotate(
      "chat",
      1,
      async () => {
        throw Error("offline");
      },
      "first",
    ),
  ).rejects.toThrow("offline");
  expect(h.get("chat")).toEqual(a);
  await expect(
    h.rotate(
      "chat",
      1,
      async () => "s3",
      "stale",
      () => false,
    ),
  ).rejects.toThrow("stale_hook");
  expect(h.get("chat")).toEqual(a);
  let resolve!: (value: string) => void;
  const promise = new Promise<string>((r) => {
    resolve = r;
  });
  const pending = h.rotate("chat", 1, () => promise, "other");
  await expect(h.rotate("chat", 1, async () => "dup", "other")).rejects.toThrow(
    "rotation_unconfirmed",
  );
  h.set({ ...chat, session: "s4" }, 1);
  resolve("s3");
  await expect(pending).rejects.toThrow("stale_hook");
  expect(h.get("chat")?.session).toBe("s4");
  h.close();
});
