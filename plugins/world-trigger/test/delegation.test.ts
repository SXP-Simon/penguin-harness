import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, vi, onTestFinished } from "vitest";
import { Hooks } from "../src/hooks.js";
import { Manager, type Input } from "../src/manager.js";
import { scopeIdentity, digest } from "../src/delivery.js";
import { Delegation, unapprovedReport } from "../src/delegation.js";

function fixture(text: string, now: () => number = Date.now) {
  const hooks = new Hooks(":memory:", "p");
  onTestFinished(() => hooks.close());
  const channel = { platform: "qq", bot: "bot", kind: "group" as const, peer: "a", topic: null };
  const key = scopeIdentity(channel).key;
  const h = hooks.set({
    key,
    scope: "qq/a",
    session: "s",
    kind: "group",
    name: "a",
    on: "mention",
    back: "origin",
    observe: false,
  });
  const call = vi.fn(async (op: string) => {
    if (op === "permissions")
      return { on: h.scope, scopeId: key, permissions: { proactive: "denied" } };
    throw Error("no upload");
  });
  const manager = new Manager(
    hooks,
    { projectId: "p", agentId: "a", workspace: ".", port: 1 },
    async () => {
      throw Error("no session");
    },
    call,
  );
  const d = new Delegation(manager, now, () => true, vi.fn());
  const sender = digest(["sender"]);
  const event = digest(["current"]);
  const input: Input = {
    text,
    sender,
    key,
    platform: "qq",
    kind: "group",
    eventId: event,
    deliveryId: digest(["pending"]),
    cursor: { epoch: "one", seq: 2 },
    subscription: "a",
    consumer: "host",
    replyAvailable: true,
    original: true,
    mentioned: true,
    self: false,
    canRotate: false,
    media: [],
  };
  let n = 0;
  const grant = () => {
    const { code, id } = hooks.identity.begin(manager.lease, {
      name: h.name,
      version: h.version,
      sender,
      role: "reporter",
    });
    expect(
      hooks.identity.accept(manager.lease, {
        ...input,
        cursor: { epoch: "one", seq: 1 },
        eventId: digest(["pair", ++n]),
        text: "",
        control: { op: "pair", proof: digest(["world.control.v1", "pair", code]) },
      }),
    ).toBe(true);
    return hooks.identity.confirm(manager.lease, id, sender);
  };
  const live = async () => true;
  expect(d.open(h, input, live)).toBeUndefined();
  const first = grant();
  const t = d.open(h, input, live);
  return { t, d, input, h, sender, event, call, first, grant, manager, live };
}
test("new approval does not renew an old live task, even on the same binding", async () => {
  const { t, d, event, grant } = fixture("请生成报告并发到本群");
  const action = { op: "report" as const, event, text: "short" };
  expect(await t!.approve(action)).toBe(true);
  grant();
  expect(t!.permitted()).toBe(false);
  await expect(d.consume(action)).rejects.toThrow("denied");
  t!.dispose();
});
test("a report-only request cannot authorize send even with the correct id", async () => {
  const { t, d, event, call } = fixture("请生成一份 PDF 报告");
  const create = { op: "report" as const, event, text: "测试报告" };
  await expect(d.consume(create)).rejects.toThrow("denied");
  expect(await t!.approve(create)).toBe(true);
  const { artifactId } = (await d.consume(create)) as { artifactId: string };
  expect(await t!.approve({ op: "send", event, artifactId })).toBe(false);
  expect(call).not.toHaveBeenCalled();
  t!.dispose();
});
test("a denied QQ permission never uploads, the response describes the failure", async () => {
  const { t, d, event, call } = fixture("请生成测试报告并发到本群");
  const create = { op: "report" as const, event, text: "测试报告" };
  expect(await t!.approve(create)).toBe(true);
  const { artifactId } = (await d.consume(create)) as { artifactId: string };
  const send = { op: "send" as const, event, artifactId };
  expect(await t!.approve(send)).toBe(true);
  await expect(d.consume(send)).rejects.toThrow("denied");
  expect(call.mock.calls.map(([op]) => op)).toEqual(["permissions"]);
  expect(t!.summary()).toContain("未提交发送");
  t!.dispose();
});
test("one live request can register one explicitly approved file, no path in model view", async () => {
  const { t, d, event, h, sender } = fixture("请把已批准的文件发到本群");
  const dir = mkdtempSync(join(tmpdir(), "owner-file-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "test.txt");
  writeFileSync(path, "approved");
  const p = { event, name: h.name, version: h.version, sender, path };
  expect(d.pending()).toMatchObject([{ event, name: "a", version: 1, sender }]);
  for (const row of [
    { ...p, event: "other" },
    { ...p, name: "b" },
    { ...p, version: 2 },
    { ...p, sender: "name" },
  ])
    await expect(d.approveFile(row)).rejects.toThrow("denied");
  const list = { op: "bindings" as const, event };
  expect(await t!.approve(list)).toBe(true);
  const result = d.consume(list);
  expect(await d.approveFile(p)).toEqual({ approved: true });
  const files = await result;
  expect(files).toMatchObject({ artifacts: [{ name: "test.txt", size: 8 }] });
  expect(JSON.stringify(files)).not.toContain(dir);
  expect(d.pending()).toEqual([]);
  t!.close();
  await expect(d.approveFile(p)).rejects.toThrow("denied");
  t!.dispose();
});
test("a reported instruction, a negation, and a request to send elsewhere do not open a task grant", () => {
  for (const x of ["请不要生成报告并发到本群", "帮他解释生成报告并发到本群", "生成报告并发给私聊"])
    expect(fixture(x).t).toBeUndefined();
});

test("the local approval deadline is shorter than the Task, even across a delayed eligibility check", async () => {
  let tick = 10;
  const { t, d, event, h, sender } = fixture("请把已批准的文件发到本群", () => tick);
  const p = { event, name: h.name, version: h.version, sender, path: "must-not-be-read" };
  expect(d.pending()[0]?.remainingMs).toBe(25000);
  tick += 24999;
  expect(d.pending()[0]?.remainingMs).toBe(1);
  const approval = d.approveFile(p);
  tick++;
  await expect(approval).rejects.toThrow("denied");
  expect(d.pending()).toEqual([]);
  await expect(d.approveFile(p)).rejects.toThrow("denied");
  const action = { op: "bindings" as const, event };
  expect(await t!.approve(action)).toBe(true);
  expect(await d.consume(action)).toMatchObject({ artifacts: [] });
  tick += 20000;
  expect(t!.permitted()).toBe(false);
  t!.dispose();
});
test("a local file selected just before the deadline cannot authorize another file", async () => {
  let tick = 1;
  const { t, d, event, h, sender } = fixture("请把已批准的文件发到本群", () => tick);
  const dir = mkdtempSync(join(tmpdir(), "selected-file-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "a.txt");
  writeFileSync(path, "only this file");
  const p = { event, name: h.name, version: h.version, sender, path };
  tick += 24900;
  expect(await d.approveFile(p)).toEqual({ approved: true });
  tick += 101;
  const action = { op: "bindings" as const, event };
  expect(await t!.approve(action)).toBe(true);
  expect(await d.consume(action)).toMatchObject({ artifacts: [{ name: "a.txt" }] });
  await expect(d.approveFile(p)).rejects.toThrow("denied");
  t!.dispose();
});

test("model claims never count as an authorized report or an owner selection", async () => {
  for (const text of ["请生成一份PDF报告并发到本群", "请把已批准的文件发到本群"]) {
    const { t, input, event } = fixture(text);
    expect(unapprovedReport(input)).toContain("未提交发送");
    expect(unapprovedReport({ ...input, original: false })).toBeUndefined();
    expect(unapprovedReport({ ...input, text: "请解释如何发送报告" })).toBeUndefined();
    expect(await t!.approve({ op: "send", event, artifactId: "missing".repeat(5) })).toBe(false);
    t!.close();
    expect(t!.summary() ?? "已发送").toContain("未提交发送");
    t!.dispose();
  }
});
test("an outstanding send gets an unconfirmed notice if the tool disconnects before the platform check", async () => {
  const { t, d, call, event } = fixture("请生成报告并发到本群");
  const action = { op: "report" as const, event, text: "例子" };
  expect(await t!.approve(action)).toBe(true);
  const { artifactId } = (await d.consume(action)) as { artifactId: string };
  const send = { op: "send" as const, event, artifactId };
  expect(await t!.approve(send)).toBe(true);
  let end!: () => void;
  const waiting = new Promise<void>((r) => {
    end = r;
  });
  call.mockImplementationOnce(async () => {
    await waiting;
    throw Error("lost");
  });
  const sending = d.consume(send);
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
  t!.close();
  expect(t!.summary()).toContain("投递未确认");
  end();
  await expect(sending).rejects.toThrow("denied");
  expect(t!.summary()).toContain("未提交发送");
  expect(t!.sent()).toBe(false);
  t!.dispose();
});
