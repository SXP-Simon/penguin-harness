import assert from "node:assert/strict";
import { cp, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { installedWorld } from "../src/runtime.ts";

// Only the temporary root belongs to the fixture. The immutable installation
// must be exercised in place so a missing file cannot be supplied by a checkout.
export async function pluginFixture(temp, world) {
  if (process.env.WORLD_TEST_PORTABLE) {
    assert.ok(!process.env.WORLD_TEST_RECEIVER, "ambiguous plugin fixture");
    const root = await realpath(resolve(process.env.WORLD_TEST_PORTABLE));
    const stamp = JSON.parse(await readFile(join(root, "connector.json"), "utf8"));
    const joint = resolve(world, "../../../..");
    const build = JSON.parse(await readFile(join(joint, "connector.json"), "utf8"));
    assert.deepEqual(stamp.build, build, "package from different installation");
    assert.equal(stamp.protocol, 1);
    return root;
  }
  if (process.env.WORLD_TEST_RECEIVER) {
    const installed = await realpath(resolve(process.env.WORLD_TEST_RECEIVER));
    const slot = installedWorld(join(installed, "runtime"));
    assert.equal(
      await realpath(join(installed, "runtime/node_modules", slot)),
      await realpath(resolve(world)),
      "Pass the CLI installed with this Receiver",
    );
    return installed;
  }
  for (const part of ["dist", "package.json", "ifaces.json"])
    await cp(new URL("../" + part, import.meta.url), join(temp, part), { recursive: true });
  await cp(resolve(world, "src"), join(temp, "local-world"), { recursive: true });
  return temp;
}
