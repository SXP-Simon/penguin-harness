import { test, expect } from "vitest";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Routes } from "../src/routes.js";

test("selecting an unrelated SQLite database never creates routing tables", () => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const dir = mkdtempSync(join(tmpdir(), "trigger-schema-"));
  const file = join(dir, "other.db");
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE unrelated (name TEXT)");
    expect(() => new Routes(file)).toThrow("not_a_trigger_database");
    expect(
      db
        .prepare("SELECT name FROM sqlite_schema")
        .all()
        .map((r) => r.name),
    ).toEqual(["unrelated"]);
    expect(db.prepare("PRAGMA application_id").get()?.application_id).toBe(0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
