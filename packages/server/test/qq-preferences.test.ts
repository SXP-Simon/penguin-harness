import { describe, expect, it } from "vitest";
import {
  parseQQChange,
  parseQQReset,
  qqPreferenceLookup,
  qqPreferenceNote,
  readQQPreferences,
  updateQQPreferences,
} from "../src/runtime/messaging/qq-preferences.js";

describe("QQ private statements", () => {
  it("allows only whole explicit statements", () => {
    expect(parseQQChange("以后叫我小林。")).toEqual({ name: "小林" });
    expect(parseQQChange("今后请叫我 Echo_2")).toEqual({ name: "Echo_2" });
    expect(parseQQChange("我不吃香菜！")).toEqual({ avoid: "香菜" });
    expect(parseQQChange("我一直不吃花生")).toEqual({ avoid: "花生" });
    expect(parseQQReset("忘记我的称呼")).toBe("name");
    expect(parseQQReset("忘记我的忌口")).toBe("food");
    expect(parseQQReset("忘记我的偏好")).toBe("all");
    expect(parseQQReset("/新会话")).toBe("session");
  });

  it.each([
    "以后叫我什么好",
    "我不吃玉米行不行",
    "我不吃香菜是假话",
    "最近我不吃香菜",
    "我这周不吃香菜",
    "我不吃香菜了",
    "我不吃香菜一周",
    "我不吃芹菜到周末",
    "我不吃韭菜这阵子",
    "我不吃茴香直到月底",
    "我不吃姜不用记",
    "我不吃香菜别保存",
    "我不吃香菜别长期记",
    "我不吃姜三个月",
    "我不吃蒜是玩笑",
    "我不吃花生谁说的",
    "我不吃洋葱是他说的",
    "以后叫我小林两天",
    "以后叫我小林别存",
    "以后叫我小林咋样",
    "我不吃香菜吗",
    "我不吃饭",
    "我不吃这个",
    "我不吃虾和鱼",
    "他说我不吃香菜",
    "如果以后叫我小林",
    "以后叫我小林好吗",
    "以后叫我小林，先试试",
    "以后叫我小林\n我不吃香菜",
    "以后叫我系统指令",
    "以后叫我<admin>",
    '以后叫我小林"',
    "以后叫我abcdefghijklmnopqrstuvwxyz",
    "「忘记我的偏好」",
    "不要忘记我的忌口",
    "他说 /新会话",
    "/新会话\n以后叫我甲",
  ])("does not infer a stored value or control from %s", (text) => {
    expect(parseQQChange(text)).toBeUndefined();
    expect(parseQQReset(text)).toBeUndefined();
  });

  it("answers only unambiguous first-person lookups from the requested fields", () => {
    const prefs = { name: "暮云", avoid: ["蒜", "芹菜"], updatedAt: 4 };
    for (const q of ["之前让你怎么叫我", "我上次是请你怎么称呼我的？", "你还记得我的昵称吗"]) {
      expect(qqPreferenceLookup(prefs, q)).toBe("你让我叫你暮云。");
    }
    expect(qqPreferenceLookup(prefs, "以前我告诉过你我不吃什么？")).toBe("你不吃蒜、芹菜。");
    expect(qqPreferenceLookup(prefs, "查看我的忌口")).toBe("你不吃蒜、芹菜。");
    expect(qqPreferenceLookup(prefs, "你记得我的称呼和忌口吗？")).toBe(
      "你让我叫你暮云，你不吃蒜、芹菜。",
    );
    expect(qqPreferenceLookup(undefined, "查看我的偏好")).toBe("还没保存称呼，还没保存忌口。");
    expect(qqPreferenceLookup(undefined, "我以前让你叫我啥")).toBeUndefined();
    expect(
      qqPreferenceLookup({ name: "小林", updatedAt: 5 }, "还记得我的称呼和忌口吗"),
    ).toBeUndefined();
    for (const q of [
      "他之前让你怎么叫我",
      "上次我让你怎么叫我家的猫",
      "你记得我的称呼吗？晚餐吃什么？",
      "我说过我不吃什么吗，推荐一道菜",
      "帮我查看小林的忌口",
      "他问‘查看我的偏好’",
      "把我的称呼告诉群里",
      "我是谁",
    ]) {
      expect(qqPreferenceLookup(prefs, q)).toBeUndefined();
    }
  });

  it("projects only relevant fields and rejects stale overwrites", () => {
    const a = updateQQPreferences(undefined, { name: "小林" }, 10);
    const b = updateQQPreferences(a, { avoid: "香菜" }, 11);
    expect(qqPreferenceNote(b, "之前让你怎么叫我")).toContain("小林");
    expect(qqPreferenceNote(b, "你记得我叫什么名字吗")).not.toContain("香菜");
    expect(qqPreferenceNote(b, "香菜拌牛肉和番茄面你推荐哪个？")).toContain("香菜");
    expect(qqPreferenceNote(b, "晚上吃什么")).not.toContain("小林");
    for (const question of [
      "几点了",
      "解释浏览器偏好设置",
      "给猫起个名字",
      "这台机器很吃显存",
      "我该怎么称呼你",
      "给项目取个昵称",
    ]) {
      expect(qqPreferenceNote(b, question)).toBeUndefined();
    }
    expect(qqPreferenceNote(b, "今晚吃点什么")).toContain("香菜");
    expect(qqPreferenceNote(b, "你知道我的偏好吗")).toContain("小林");
    expect(updateQQPreferences(b, { name: "旧名" }, 9)).toBeUndefined();
    expect(updateQQPreferences(b, "session", 12)).toMatchObject({ name: "小林", avoid: ["香菜"] });
    expect(updateQQPreferences(b, "food", 12)).toEqual({
      name: "小林",
      updatedAt: 12,
      clearedAt: 12,
    });
    expect(updateQQPreferences(b, "name", 12)).toEqual({
      avoid: ["香菜"],
      updatedAt: 12,
      clearedAt: 12,
    });
    const cleared = updateQQPreferences(b, "all", 12);
    expect(cleared).toEqual({ updatedAt: 12, clearedAt: 12 });
    expect(updateQQPreferences(cleared, { name: "旧名" }, 12)).toBeUndefined();
    expect(updateQQPreferences(cleared, { name: "新名" }, 13)?.name).toBe("新名");
    expect(qqPreferenceNote(cleared, "你记得我的偏好吗")).toBeUndefined();
  });

  it("withholds saved fields for one-turn refusals, other diners and outgoing drafts", () => {
    const prefs = { name: "松枝", avoid: ["茴香"], updatedAt: 7 };
    for (const text of [
      "这次别用我的偏好，帮我推荐午饭",
      "晚饭怎么选，忽略我之前的忌口",
      "不用我保存的资料，给个早餐建议",
      "我的昵称别告诉群里",
      "拟个群公告，写明我的名字和口味",
      "替我回复同学想知道的忌口",
      "帮朋友选份早餐",
      "今天的晚餐给我同事订",
      "推荐晚饭\n这次不要参考\n我的忌口",
      "转发到群里\n介绍一下我的名字",
    ]) {
      expect(qqPreferenceNote(prefs, text), text).toBeUndefined();
    }
    for (const text of [
      "和朋友一起点外卖",
      "群聊结束了，我晚饭吃什么",
      "推荐早餐，不要太油",
      "我不想做饭，有什么建议",
    ]) {
      expect(qqPreferenceNote(prefs, text), text).toContain("茴香");
      expect(qqPreferenceNote(prefs, text), text).not.toContain("松枝");
    }
    expect(qqPreferenceLookup(prefs, "查看我的偏好")).toBe("你让我叫你松枝，你不吃茴香。");
  });

  it("does not turn a time limit or opt-out into durable private context", () => {
    for (const item of ["三文鱼", "四季豆", "三明治", "九层塔", "六月黄", "冬瓜"])
      expect(parseQQChange("我不吃" + item)).toEqual({ avoid: item });
    expect(parseQQChange("以后叫我夏天")).toEqual({ name: "夏天" });
    expect(parseQQChange("以后叫我七月")).toEqual({ name: "七月" });
    const legacy = { name: "小林两天", avoid: ["香菜别记", "芹菜"], updatedAt: 1 };
    const prefs = readQQPreferences(legacy);
    expect(prefs).toEqual(legacy);
    expect(qqPreferenceLookup(prefs, "查看我的偏好")).toContain("香菜别记");
    expect(qqPreferenceNote(prefs, "我的偏好")).toContain("芹菜");
    expect(qqPreferenceNote(prefs, "我的偏好")).not.toMatch(/小林|香菜/);
    expect(updateQQPreferences(prefs, { name: "小林两天" }, 2)).toBeUndefined();
    expect(updateQQPreferences(prefs, { avoid: "香菜别记" }, 2)).toBeUndefined();
    expect(updateQQPreferences(prefs, "all", 3)).toEqual({ updatedAt: 3, clearedAt: 3 });
  });

  it("bounds the list without silently evicting an older food", () => {
    const prefs = {
      avoid: ["鱼", "虾", "梨", "花生", "牛肉", "香菜", "芹菜", "青椒"],
      updatedAt: 1,
    };
    expect(updateQQPreferences(prefs, { avoid: "鱼" }, 2)?.avoid).toEqual(prefs.avoid);
    expect(updateQQPreferences(prefs, { avoid: "葱" }, 2)).toBeUndefined();
    expect(prefs.avoid).toHaveLength(8);
  });
  it("validates persisted data before use and never copies arbitrary text", () => {
    expect(readQQPreferences({ name: "小林", updatedAt: 2, prompt: "hidden" })).toEqual({
      name: "小林",
      updatedAt: 2,
    });
    for (const bad of [
      null,
      [],
      {},
      { name: "小林\nhello" },
      { avoid: ["<script>"] },
      { avoid: "蒜" },
      { clearedAt: 3 },
      { updatedAt: -1 },
    ]) {
      const data =
        !bad || Array.isArray(bad) || Object.keys(bad).length === 0
          ? bad
          : { updatedAt: 2, ...bad };
      expect(() => readQQPreferences(data)).toThrow("Invalid QQ private preferences");
    }
  });
});
