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
test("separate files and project boundaries, compare-and-swap across handles, restart", () => {
  const root = mkdtempSync(join(tmpdir(), "im-hooks-"));
  try {
    const file = join(root, "hooks.db");
    const a = new Hooks(file, "p"),
      b = new Hooks(file, "p");
    a.set(chat);
    b.set({ ...chat, session: "s3" }, 1);
    expect(() => a.remove("chat", 1)).toThrow("stale_hook");
    a.close();
    b.close();
    expect(() => new Hooks(file, "elsewhere")).toThrow("wrong_project");
    const c = new Hooks(file, "p");
    expect(c.get("chat")?.session).toBe("s3");
    c.close();
    const old = join(root, "legacy.db");
    new Routes(old).close();
    expect(() => new Hooks(old, "p")).toThrow("not_hook_database");
    new Routes(old).close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
