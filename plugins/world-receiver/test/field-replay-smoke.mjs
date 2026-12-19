// No account, operator input, network transport or provider options are accepted here.
import assert from "node:assert/strict";
import { mockFieldSession } from "./field-session.mjs";

const [world, trigger, mode] = process.argv.slice(2);
assert.ok(world && trigger && mode === "--offline" && process.argv.length === 5, "offline only");
const result = await mockFieldSession({
  world,
  trigger,
  signal: AbortSignal.timeout(180000),
});
assert.equal(result.mode, "mock");
assert.equal(result.model, "loopback");
assert.deepEqual(result.controls, { A00: "filtered", B00: "observed" });
assert.equal(result.steps, 16);
assert.equal(result.sessions, 5);
assert.equal(result.tasks, 9);
assert.equal(result.toolCalls, 4);
assert.equal(result.replies, 8);
assert.equal(result.uploads, 1);
assert.equal(result.files, 1);
assert.equal(result.sha256, "818aa0e7084d6ed1e97b8e7265b3ae1c1ca00096b48b44b9551c717e823a802d");
console.log(JSON.stringify({ suite: "field-replay", ...result }));
