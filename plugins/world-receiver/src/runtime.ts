import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { relative, isAbsolute, join, sep } from "node:path";

type Surface = {
  negotiate?: (request: { major: number; required: string[] }) => {
    major: number;
    features: string[];
  };
  [key: string]: unknown;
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

export type RuntimeFactoryName =
  | "qqReceiver"
  | "feishuReceiver"
  | "telegramReceiver"
  | "discordReceiver"
  | "hub";

/**
 * Gracefully guards optional platform receiver exports when a runtime advertises
 * protocol v1 but omits a newer platform factory.
 */
export function runtimeFactory<T extends (...args: any[]) => any>(
  api: Surface,
  name: RuntimeFactoryName,
): T {
  const fn = api[name];
  if (typeof fn !== "function") throw Error("missing_world_feature");
  return fn as T;
}

// R77 declared the old dependency key. A damaged new install must never
// select a leftover legacy package, even when both directories are present.
export function installedWorld(parent: string) {
  const { dependencies } = JSON.parse(readFileSync(join(parent, "package.json"), "utf8"));
  if (!dependencies) throw Error("untrusted_world_runtime");
  if (Object.hasOwn(dependencies, "world")) return "world";
  if (
    Object.hasOwn(dependencies, "world-im") &&
    !lstatSync(join(parent, "node_modules/world"), { throwIfNoEntry: false })
  )
    return "world-im";
  throw Error("untrusted_world_runtime");
}

// Accept only the operator-installed sibling package. Never fall back to a
// package found in the project, user home or a higher node_modules directory.
export async function loadRuntime(required: string[], root = new URL("../", import.meta.url)) {
  const parent = fileURLToPath(new URL("runtime", root));
  let url = new URL("local-world/runtime.mjs", root);
  const stat = lstatSync(parent, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isDirectory()) throw Error("untrusted_world_runtime");
    const slot = installedWorld(parent);
    const pkg = join(parent, "node_modules", slot);
    if (!lstatSync(join(pkg, "package.json"), { throwIfNoEntry: false })?.isFile())
      throw Error("untrusted_world_runtime");
    const local = createRequire(join(parent, "package.json"));
    const file = local.resolve(slot + "/runtime");
    const part = relative(pkg, file);
    if (isAbsolute(part) || part === ".." || part.startsWith(".." + sep))
      throw Error("untrusted_world_runtime");
    url = pathToFileURL(file);
  }
  const api = await import(url.href);
  validateRuntime(api, required);
  return api;
}
