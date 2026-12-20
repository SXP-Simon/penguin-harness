import { test, expect, vi, afterEach } from "vitest";
import { preflight, world } from "../src/dispatch.js";
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
test("preflight rejects wrong endpoint, protocol and missing feature before worker readiness", async () => {
  vi.stubEnv("WORLD_PORT", "1234");
  vi.stubEnv("WORLD_TOKEN", "x".repeat(48));
  let simulated = false,
    major = 1,
    missing = false,
    status = 200;
  const fetch = vi.fn(async (url: string, params: RequestInit) => {
    expect(url).toBe("http://127.0.0.1:1234/v1");
    expect(params.redirect).toBe("error");
    const { action, params: body } = JSON.parse(String(params.body));
    expect(action).toBe("protocol");
    if (body.major === 1) expect(body.required).toContain("inbox.controls");
    return Response.json(
      {
        simulated,
        data: {
          major,
          simulated,
          features: missing
            ? body.required.filter((f: string) => f !== "inbox.controls")
            : body.required,
        },
      },
      { status },
    );
  });
  vi.stubGlobal("fetch", fetch);
  expect(await preflight(undefined)).toBeUndefined();
  await expect(preflight("unrecognized")).rejects.toThrow("invalid_world_mode");
  expect(fetch).not.toHaveBeenCalled();
  expect(await preflight("live")).toEqual({ major: 1, mode: "live" });
  simulated = true;
  await expect(preflight("live")).rejects.toThrow("incompatible_world_protocol");
  expect(await preflight("demo")).toEqual({ major: 1, mode: "demo" });
  await expect(world("protocol", {})).rejects.toThrow("simulation_refused");
  simulated = false;
  major = 2;
  await expect(preflight("live")).rejects.toThrow("incompatible_world_protocol");
  major = 1;
  missing = true;
  await expect(preflight("live")).rejects.toThrow("incompatible_world_protocol");
  status = 400;
  await expect(preflight("live")).rejects.toThrow("world_protocol_unavailable");
});
