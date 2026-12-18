/**
 * `penguin world`: thin pass-through proxy to the standalone `world-im` CLI.
 *
 * Verifies that `penguin world` locates `world-im/src/cli.mjs` cleanly and forwards
 * arguments and flags verbatim (`--help`, `demo --json`, `binding --help`, `hook --help`)
 * without Commander swallowing `--help` or coupling `world-im` into Penguin's bundle.
 */
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveWorldCliPath, runWorldCli } from "../src/commands/world.js";
import { cli } from "../src/index.js";

/** Captures stdout and stderr written during an async CLI invocation. */
async function captureIo<T>(
  body: () => Promise<T>,
): Promise<{ out: string; err: string; result: T }> {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);

  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdoutChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;

  try {
    const result = await body();
    return {
      out: stdoutChunks.join(""),
      err: stderrChunks.join(""),
      result,
    };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

describe("penguin world", () => {
  it("resolves standalone world-im/src/cli.mjs", () => {
    const cliPath = resolveWorldCliPath();
    expect(cliPath).not.toBeNull();
    expect(path.normalize(cliPath!)).toMatch(/world-im[\\/]src[\\/]cli\.mjs$/);
  });

  it("forwards `penguin world --help` to world-im CLI and exits 0", async () => {
    const { out, err, result } = await captureIo(() => cli(["world", "--help"]));
    expect(result).toBe(0);
    expect(err).toBe("");
    expect(out).toContain("ls / watch / call / binding");
  });

  it("forwards `penguin world demo --json` and outputs valid JSON from world-im", async () => {
    const { out, err, result } = await captureIo(() => cli(["world", "demo", "--json"]));
    expect(result).toBe(0);
    expect(err).toBe("");
    const parsed = JSON.parse(out) as Record<string, unknown>;
    expect(parsed).toBeTypeOf("object");
    expect(parsed).not.toBeNull();
    expect(parsed.privateChat).toBeDefined();
    expect(parsed.reply).toBeDefined();
    expect(parsed.send).toBeDefined();
  });

  it("forwards `penguin world binding --help` cleanly and exits 0", async () => {
    const { out, err, result } = await captureIo(() => cli(["world", "binding", "--help"]));
    expect(result).toBe(0);
    expect(err).toBe("");
    expect(out).toContain("binding");
  });

  it("forwards backward-compatible `penguin world hook --help` cleanly and exits 0", async () => {
    const { out, err, result } = await captureIo(() => cli(["world", "hook", "--help"]));
    expect(result).toBe(0);
    expect(err).toBe("");
    expect(out.trim().length).toBeGreaterThan(0);
  });

  it("returns exit code 1 with a helpful error when world-im CLI cannot be located", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runWorldCli(["--help"], {
      cliPath: null,
      stdout: { write: (s) => void out.push(s) },
      stderr: { write: (s) => void err.push(s) },
    });
    expect(code).toBe(1);
    expect(out.join("")).toBe("");
    expect(err.join("")).toContain("WORLD_CLI_PATH");
  });
});
