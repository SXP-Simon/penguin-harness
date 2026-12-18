import { test, expect } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { validateRuntime, loadRuntime } from "../src/runtime.js";

test("missing protocol and wrong declared features cannot own a gateway", () => {
  for (const target of [
    {},
    { negotiate: () => ({ major: 2, features: ["qq.receiver"] }) },
    { negotiate: () => ({ major: 1, features: [] }) },
  ])
    expect(() => validateRuntime(target, ["qq.receiver"])).toThrow();
});
test("a broken installed runtime cannot silently use a development copy or parent package", async () => {
  const d = await mkdtemp(join(tmpdir(), "runtime-check-"));
  const root = pathToFileURL(join(d, "plugin") + "/");
  const code = "export const negotiate=()=>({major:1,features:['qq.receiver']})";
  try {
    const dev = join(d, "plugin", "local-world");
    await mkdir(dev, { recursive: true });
    await writeFile(join(dev, "runtime.mjs"), code);
    expect((await loadRuntime(["qq.receiver"], root)).negotiate).toBeTypeOf("function");
    const install = async (path: string, slot: string, name: string) => {
      const m = join(path, "node_modules", slot);
      await mkdir(m, { recursive: true });
      await writeFile(
        join(m, "package.json"),
        JSON.stringify({ name, exports: { "./runtime": "./api.mjs" } }),
      );
      await writeFile(join(m, "api.mjs"), code + ";export const installed=" + JSON.stringify(name));
    };
    await install(d, "world", "parent");
    const runtime = join(d, "plugin", "runtime");
    const declare = (slot: string) =>
      writeFile(
        join(runtime, "package.json"),
        JSON.stringify({ dependencies: { [slot]: "file:package.tgz" } }),
      );
    await install(runtime, "world-im", "world-im");
    await declare("world");
    await expect(loadRuntime(["qq.receiver"], root)).rejects.toThrow("untrusted_world_runtime");
    await declare("world-im");
    expect((await loadRuntime(["qq.receiver"], root)).installed).toBe("world-im");
    await install(runtime, "world", "@example/renamed");
    await expect(loadRuntime(["qq.receiver"], root)).rejects.toThrow("untrusted_world_runtime");
    await declare("world");
    expect((await loadRuntime(["qq.receiver"], root)).installed).toBe("@example/renamed");
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});
