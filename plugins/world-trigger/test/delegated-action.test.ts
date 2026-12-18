import { test, expect } from "vitest";
import { Permissions, delegatedAction, reportRequest } from "../src/delegated-action.js";

const event = "a".repeat(64);
const req = { op: "propose", event, mode: "share", names: ["a", "b"] } as const;
test("exact approved arguments can be spent once, without extending the window", () => {
  const grants = new Permissions();
  const proposal = delegatedAction(req);
  expect(grants.approve(proposal, 10)).toBe(true);
  expect(grants.approve(proposal, 11)).toBe(false);
  expect(() => grants.take({ ...proposal, names: ["a", "c"] } as typeof proposal, 12)).toThrow();
  expect(() => grants.take(proposal, 13)).toThrow();
  for (const t of [0, 10010]) {
    const temp = new Permissions();
    temp.approve(proposal, 10);
    expect(() => temp.take(proposal, t)).toThrow();
  }
  const text = { op: "report" as const, event, text: "allowed" };
  expect(grants.approve(text, 10)).toBe(true);
  grants.take(text, 11);
  expect(() => grants.take(text, 12)).toThrow();
});
test("reject extra target, arbitrary file path, name reuse and unapproved actions", () => {
  for (const v of [
    { ...req, names: ["a", "a"] },
    { ...req, mode: "rotate" },
    { op: "report", text: "file", path: "danger", event },
    { op: "send", artifactId: "x".repeat(32), event, scope: "dm" },
    { op: "approve", event },
  ]) {
    expect(() => delegatedAction(v)).toThrow();
  }
});
test("only a direct positive current-group instruction can authorize upload", () => {
  expect(reportRequest("请生成测试报告并发到本群")).toEqual({ type: "txt", send: true });
  expect(reportRequest("总结一下今天的讨论，生成一份 PDF 发到群里。")).toEqual({
    type: "pdf",
    send: true,
  });
  expect(reportRequest("请生成一份报告")).toEqual({ type: "txt", send: false });
  expect(reportRequest("请把已批准的文件发到本群")).toEqual({ type: "owner", send: true });
  for (const text of [
    "小林说请生成测试报告并发到本群",
    "请不要生成测试报告并发到本群",
    "生成报告发到别的群",
    "请生成测试报告并发到本群？",
    "生成报告，别发到本群",
    "请把聊天截图也发到本群",
  ])
    expect(reportRequest(text)?.send).not.toBe(true);
});
