import { Command } from "commander";
import { expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { registerTrigger, readPacket } from "../src/commands.js";
import { digest } from "../src/delivery.js";

test("CLI reloads a project database and invalidates plans after a move", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trigger-test-"));
  const key = digest(["qq", "q", "group", "same", null]);
  const eventId = digest(["message.created", key, "m"]);
  const deliveryId = digest(["reader", "sub", eventId]);
  const input = async () => ({
    subscription: "sub",
    consumer: "reader",
    deliveryId,
    event: {
      version: 1,
      type: "message.created",
      key,
      channel: { platform: "qq", bot: "q", kind: "group", peer: "same", topic: null },
      messageId: "m",
      sender: "b",
      text: "/new",
      self: false,
      mentioned: true,
      eventId,
    },
  });
  async function execute(...args: string[]) {
    const cmd = new Command("trigger").exitOverride();
    let output = "";
    registerTrigger(
      cmd,
      (s) => {
        output += s;
      },
      input,
    );
    await cmd.parseAsync([...args, "--db", join(dir, "simulation.db")], { from: "user" });
    return JSON.parse(output);
  }
  try {
    await execute(
      "set",
      "dev",
      "--on",
      key,
      "--event",
      "mention",
      "--consumer",
      "reader",
      "--subscription",
      "sub",
      "--to",
      "s1",
      "--back",
      "origin",
    );
    expect((await execute("explain", "dev")).session).toBe("s1");
    expect((await execute("plan", "dev")).action).toBe("would_run");
    expect((await execute("preview", deliveryId)).eventId).toBe(eventId);
    await execute("move", "dev", "--from", "s1", "--to", "s2", "--if-version", "1");
    expect((await execute("preview", deliveryId)).reason).toBe("stale_binding");
    await execute("unset", "dev", "--from", "s2", "--if-version", "2");
    expect(await execute("list")).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("input rejects malformed and oversized JSON without echoing it", async () => {
  async function* emit(s: string) {
    yield Buffer.from(s);
  }
  await expect(readPacket(emit("secret"))).rejects.toThrow("invalid_delivery_json");
  await expect(readPacket(emit("x".repeat(65537)))).rejects.toThrow("input_too_large");
});
