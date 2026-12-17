import { expect, it } from "vitest";
import { normalizeDispatch } from "../src/qq-api.js";

function event(elements: unknown, type = 103, question = "原作者是否可确认") {
  return normalizeDispatch({
    op: 0,
    t: "GROUP_AT_MESSAGE_CREATE",
    d: {
      id: "envelope",
      group_openid: "room",
      author: { member_openid: "reader" },
      content: question,
      message_type: type,
      msg_elements: elements,
      message_scene: { ext: ["ref_msg_idx=REFIDX_card==", "auth_token=HIDDEN"] },
    },
  })!;
}

it("keeps a single ordinary quote eligible for attribution", () => {
  expect(event([{ content: "hello" }])).toMatchObject({
    quoted: "hello",
    quotedIndex: "REFIDX_card==",
  });
  expect(event([{ content: "hello" }], 0).quoted).toBeUndefined();
});

it("does not treat a flattened forwarded chat as one author's statement", () => {
  const content = [
    "=== 消息 1 ===",
    "[消息内容] [群聊的聊天记录]",
    "[关联消息]",
    "--- 第1条 ---",
    "    [消息内容] 37",
    "    [发送者] 甲",
    "--- 第2条 ---",
    "    [消息内容] 62",
    "    [发送者] 乙",
  ].join("\n");
  const result = event([{ content }]);
  expect(result.quoted).toBe(content);
  expect(result.forwarded).toBe(true);
  expect(result.quotedIndex).toBeUndefined();
  expect(result.content).toBe("原作者是否可确认");
});

it("also recognizes multiple messages combined in a single element", () => {
  const content = "=== 消息 1 ===\n[消息内容] 小船\n\n=== 消息 2 ===\n[消息内容] 车站";
  const result = event([{ content }]);
  expect(result.quoted).toBe(content);
  expect(result.quotedIndex).toBeUndefined();
});

it.each([
  "[转发消息]",
  "[群聊的聊天记录]",
  "=== 消息 1 ===\n[消息内容] [群聊的聊天记录]\n[关联消息]",
])("does not count %s as readable history", (content) => {
  const result = event([{ content }]);
  expect(result).toMatchObject({ quoteMissing: true, forwarded: true });
  expect(result.quotedIndex).toBeUndefined();
  expect(result.quoted).toBeUndefined();
});

it("preserves nested visible text in order without copying ids, cards or files", () => {
  const history = {
    message_type: 102,
    content: "[聊天记录]",
    msg_elements: [
      { content: "37", author: { member_openid: "HIDDEN" }, msg_idx: "HIDDEN" },
      {
        msg_elements: [
          {
            content: "62\r好了\u2028等我发完",
            ark_data: { secret: "HIDDEN" },
            attachments: [{ url: "HIDDEN" }],
          },
        ],
      },
    ],
  };
  const result = event([history]);
  expect(result.quoted).toMatch(/37[\s\S]*62\n好了\n等我发完$/);
  expect(result.quotedIndex).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain("HIDDEN");
  const bare = event(history.msg_elements, 102, "不用了");
  expect(bare.content).toBe("");
  expect(bare.quoted).toContain("37");
  expect(bare.forwarded).toBe(true);
});

it("limits depth, count and text and discloses partial results", () => {
  const cycle: unknown[] = [{ content: "start" }];
  cycle.push({ msg_elements: cycle });
  for (const list of [
    cycle,
    Array(200).fill({ content: "start" }),
    [{ content: "start" + "x".repeat(10000) }],
    [{ content: "start" }, null],
  ]) {
    const result = event(list);
    expect(result.quoted).toMatch(/start[\s\S]*截断/);
    expect(result.quoted!.length).toBeLessThan(7000);
    expect(result.quotedIndex).toBeUndefined();
    expect(result.content).toBe("原作者是否可确认");
  }
});
