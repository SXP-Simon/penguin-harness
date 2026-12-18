import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { relative, isAbsolute, sep } from "node:path";

type Surface = {
  negotiate?: (request: { major: number; required: string[] }) => {
    major: number;
    features: string[];
  };
};
export function validateRuntime(api: Surface, required: string[]) {
  if (typeof api.negotiate !== "function") throw Error("missing_world_protocol");
  const answer = api.negotiate({ major: 1, required });
  if (
    answer?.major !== 1 ||
    !Array.isArray(answer.features) ||
    !required.every((f) => answer.features.includes(f))
  )
    throw Error("incompatible_world_protocol");
}

// Accept only the operator-installed sibling package. Never fall back to a
// package found in the project, user home or a higher node_modules directory.
export async function loadRuntime(required: string[], root = new URL("../", import.meta.url)) {
  const parent = new URL("runtime/", root);
  let url = new URL("local-world/runtime.mjs", root);
  if (existsSync(parent)) {
    const local = createRequire(new URL("package.json", parent));
    const file = local.resolve("world-im/runtime");
    const part = relative(fileURLToPath(new URL("node_modules/world-im/", parent)), file);
    if (isAbsolute(part) || part === ".." || part.startsWith(".." + sep))
      throw Error("untrusted_world_runtime");
    url = pathToFileURL(file);
  }
  const api = await import(url.href);
  validateRuntime(api, required);
  return api;
}
