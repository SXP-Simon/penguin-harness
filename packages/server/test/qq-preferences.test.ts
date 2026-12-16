import { describe, expect, it } from "vitest";
import {
  parseQQChange,
  parseQQReset,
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
