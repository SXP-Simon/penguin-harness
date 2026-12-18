import assert from "node:assert/strict";
import { cp, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { installedWorld } from "../src/runtime.ts";

// Only the temporary root belongs to the fixture. The immutable installation
// must be exercised in place so a missing file cannot be supplied by a checkout.
export async function pluginFixture(temp, world) {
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
