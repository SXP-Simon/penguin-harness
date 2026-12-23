import { createServer } from "node:http";
import { once } from "node:events";
import { expect, test, vi } from "vitest";
import { acquire } from "../src/receiver.js";
import { WorldReceiver } from "../src/index.js";

function registry() {
  const entries = new Map<string, unknown>();
  return {
    claim: <T>(key: string) => entries.get(key) as T | undefined,
    register(key: string, value: unknown, dispose?: () => void) {
      entries.set(key, value);
      return () => {
        if (entries.get(key) === value) {
          entries.delete(key);
          dispose?.();
        }
      };
    },
    entries,
  };
}

const token = "example".repeat(6);
async function reserve() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("no_port");
  return { server, env: { WORLD_PORT: String(address.port), WORLD_TOKEN: token } };
}

test("default boot has no effect", async () => {
  vi.stubEnv("PENGUIN_WORLD_DEMO", undefined);
  try {
    const effect = vi.fn();
    await new WorldReceiver().setup({ resources: registry(), contributions: {}, effect });
    expect(effect).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

test("two overlapping boots share one loopback receiver until the final release", async () => {
  const { server, env } = await reserve();
  server.close();
  const resources = registry();
  const service = createServer((_, res) => res.end("up"));
  const factory = vi.fn(async () => () => service);
  const start = () => acquire(resources, env, factory);
  const [first, second] = await Promise.all([start(), start()]);
  try {
    expect(factory).toHaveBeenCalledTimes(1);
    first();
    first();
    expect(service.address()).toMatchObject({ address: "127.0.0.1" });
    const result = await fetch("http://127.0.0.1:" + env.WORLD_PORT);
    expect(await result.text()).toBe("up");
    await expect(acquire(resources, { ...env, WORLD_TOKEN: token + "2" }, factory)).rejects.toThrow(
      "receiver_conflict",
    );
  } finally {
    first();
    second();
  }
  expect(service.listening).toBe(false);
  expect(resources.entries.size).toBe(0);
});

test("bad configuration and an occupied port leave no lease; retry succeeds", async () => {
  const { server, env } = await reserve();
  const resources = registry();
  const factory = vi.fn(async () => () => createServer());
  try {
    await expect(acquire(resources, {}, factory)).rejects.toThrow("invalid_token");
    await expect(acquire(resources, { ...env, WORLD_PORT: "0" }, factory)).rejects.toThrow(
      "invalid_port",
    );
    expect(factory).not.toHaveBeenCalled();
    await expect(acquire(resources, env, factory)).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(resources.entries.size).toBe(0);
    expect(server.listening).toBe(true);
  } finally {
    server.close();
  }
  const release = await acquire(resources, env, factory);
  release();
  expect(resources.entries.size).toBe(0);
});
