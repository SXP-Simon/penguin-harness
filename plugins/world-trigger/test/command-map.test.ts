import { test, expect } from "vitest";
import { commands } from "../src/command-map.js";

test("command mappings select a known operation, never a shell program or arguments", () => {
  const match = commands(JSON.stringify({ "/fresh": "hook.rotate.current" }));
  for (const text of ["/new", " /fresh ", "\n/new\n"])
    expect(match(text)).toBe("hook.rotate.current");
  for (const text of [
    "/fresh s2",
    "please /new",
    "/new\n/new",
    "/new;echo",
    "/NEW",
    "@other /new",
    "“/new”",
    "我们重新开个对话吧",
  ])
    expect(match(text)).toBeUndefined();
  for (const bad of [
    null,
    ["/new"],
    { "/new": "rm" },
    { "/exec": "shell" },
    { "/new s1": "hook.rotate.current" },
    { new: "hook.rotate.current" },
  ])
    expect(() => commands(JSON.stringify(bad))).toThrow("invalid_im_commands");
  expect(commands()("/fresh")).toBeUndefined();
});
