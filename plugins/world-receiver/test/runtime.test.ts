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
    const install = async (path: string) => {
      const m = join(path, "node_modules", "world-im");
      await mkdir(m, { recursive: true });
      await writeFile(
        join(m, "package.json"),
        JSON.stringify({ name: "world-im", exports: { "./runtime": "./api.mjs" } }),
      );
      await writeFile(join(m, "api.mjs"), code + ";export const installed=true");
    };
    await install(d);
    await mkdir(join(d, "plugin", "runtime"));
    await expect(loadRuntime(["qq.receiver"], root)).rejects.toThrow("untrusted_world_runtime");
    const dir = join(d, "fresh");
    await install(join(dir, "runtime"));
    expect((await loadRuntime(["qq.receiver"], pathToFileURL(dir + "/"))).installed).toBe(true);
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});
