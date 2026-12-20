/**
 * SQLite-backed MessagingHistoryRepo tests (Contract 2):
 * - Default OFF: zero writes when retention is not enabled for a scope.
 * - Opt-in retention per scope with strict scopeKey isolation.
 * - Bounded by maxMessages and ttlMs expiration.
 * - Query by limit & sinceMs returns `{ source: 'local_db', coverage: 'partial', complete: false }`.
 * - Purge clears only the target scope without affecting siblings.
 */
import { afterEach, describe, expect, it } from "vitest";
import { wire } from "@prismshadow/penguin-core/kernel";
import { openDatabase } from "@prismshadow/penguin-library-db";
import { MessagingHistoryRepo } from "../src/repos/messaging-history.js";

const closers: (() => void)[] = [];
afterEach(() => {
  while (closers.length > 0) closers.pop()!();
});

function createRepo() {
  const db = openDatabase(":memory:");
  closers.push(() => db.close());
  return wire(MessagingHistoryRepo, { db });
}

describe("MessagingHistoryRepo", () => {
  it("defaults to retention OFF and performs zero writes when disabled", () => {
    const repo = createRepo();
    const scopeKey = "qq/bot1/group/1001";
    expect(repo.getPolicy(scopeKey).retain).toBe(false);

    const wrote = repo.append({
      scopeKey,
      eventId: "ev-1",
      platform: "qq",
      senderId: "u-1",
      body: "不应该落盘",
      createdAtMs: 1_000,
    });
    expect(wrote).toBe(false);
    expect(repo.countScope(scopeKey)).toBe(0);

    const res = repo.query(scopeKey);
    expect(res).toEqual({
      source: "local_db",
      coverage: "partial",
      complete: false,
      scopeKey,
      retained: false,
      count: 0,
      latestSeq: 0,
      messages: [],
    });
  });

  it("enforces strict scopeKey isolation, maxMessages cap, ttlMs expiry, and since/limit queries", () => {
    const repo = createRepo();
    const scopeA = "telegram/botA/group/-1001/topic/7";
    const scopeB = "discord/botB/group/chan-99";
    repo.setPolicy(scopeA, { retain: true, maxMessages: 3, ttlMs: 10_000 });
    repo.setPolicy(scopeB, { retain: true, maxMessages: 10, ttlMs: 10_000 });

    // Append 4 messages in scopeA where the first is expired relative to now = 20_000.
    repo.append(
      { scopeKey: scopeA, eventId: "a1", platform: "telegram", senderId: "u1", body: "expired", createdAtMs: 5_000 },
      5_000,
    );
    repo.append(
      { scopeKey: scopeA, eventId: "a2", platform: "telegram", senderId: "u1", body: "msg 2", createdAtMs: 12_000 },
      12_000,
    );
    repo.append(
      { scopeKey: scopeA, eventId: "a3", platform: "telegram", senderId: "u2", body: "msg 3", createdAtMs: 15_000 },
      15_000,
    );
    repo.append(
      { scopeKey: scopeA, eventId: "a4", platform: "telegram", senderId: "u2", body: "msg 4", createdAtMs: 18_000 },
      18_000,
    );
    repo.append(
      { scopeKey: scopeA, eventId: "a5", platform: "telegram", senderId: "u3", body: "msg 5", createdAtMs: 20_000 },
      20_000,
    );

    // Append one message to scopeB to verify isolation.
    repo.append(
      { scopeKey: scopeB, eventId: "b1", platform: "discord", senderId: "u9", body: "other scope", createdAtMs: 20_000 },
      20_000,
    );

    // ScopeA keeps only newest 3 within TTL: a3, a4, a5 (oldest -> newest).
    const resA = repo.query(scopeA, { limit: 30, nowMs: 20_000 });
    expect(resA.source).toBe("local_db");
    expect(resA.coverage).toBe("partial");
    expect(resA.complete).toBe(false);
    expect(resA.retained).toBe(true);
    expect(resA.messages.map((m) => m.eventId)).toEqual(["a3", "a4", "a5"]);

    // sinceMs & limit filtering.
    const filtered = repo.query(scopeA, { sinceMs: 16_000, limit: 1, nowMs: 20_000 });
    expect(filtered.messages.map((m) => m.eventId)).toEqual(["a5"]);

    // sinceSeq / beforeSeq cursor pagination & latestSeq watermark.
    const [m3, m4, m5] = resA.messages;
    expect(resA.latestSeq).toBe(m5!.id);
    const afterM3 = repo.query(scopeA, { sinceSeq: m3!.id, limit: 10, nowMs: 20_000 });
    expect(afterM3.messages.map((m) => m.eventId)).toEqual(["a4", "a5"]);
    const beforeM5 = repo.query(scopeA, { beforeSeq: m5!.id, limit: 10, nowMs: 20_000 });
    expect(beforeM5.messages.map((m) => m.eventId)).toEqual(["a3", "a4"]);

    // Purging scopeA never touches scopeB.
    expect(repo.purgeScope(scopeA)).toBe(3);
    expect(repo.countScope(scopeA)).toBe(0);
    expect(repo.countScope(scopeB)).toBe(1);
    expect(repo.query(scopeB, { nowMs: 20_000 }).messages.map((m) => m.body)).toEqual(["other scope"]);
  });
});
