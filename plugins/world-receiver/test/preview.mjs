// Build inputs for the two separate Penguin drafts without merging either
// branch, editing a checkout or installing dependencies. Trusted local Git
// clones only. Stop on any unrecognized dependency or overlapping source edit.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const [triggerPath, parent = tmpdir(), base = "fork/main"] = process.argv.slice(2);
assert.ok(triggerPath, "Pass a trusted local checkout of World Trigger");
assert.match(base, /^[a-zA-Z0-9][a-zA-Z0-9._\/-]*$/);
const trigger = resolve(triggerPath);
const receiver = fileURLToPath(new URL("../../../", import.meta.url));
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
const rev = (cwd, ref) =>
  git(cwd, "rev-parse", "--verify", ref + "^{commit}")
    .toString()
    .trim();
const main = rev(receiver, base);
assert.equal(rev(trigger, base), main, "Fetch the same main in both clones");
const commits = [rev(trigger, "HEAD"), rev(receiver, "HEAD")];
const repos = [trigger, receiver];
const lock = (dir, sha) => git(dir, "show", sha + ":pnpm-lock.yaml").toString();
const mainLock = lock(receiver, main);
const [t, r] = repos.map((dir, i) => lock(dir, commits[i]));
const block = (raw, name) => {
  const prefix = "\n  plugins/world-" + name + ":\n";
  const start = raw.indexOf(prefix);
  assert.ok(start >= 0 && raw.lastIndexOf(prefix) === start);
  const end = raw.indexOf("\n\n", start + prefix.length);
  assert.ok(end > start);
  return raw.slice(start, end + 1);
};
const cli =
  "      '@penguinharness/world-trigger':\n        specifier: workspace:*\n        version: link:../../plugins/world-trigger\n";
const a = block(t, "trigger"),
  b = block(r, "receiver");
// Prove that removing just the three new workspace entries recovers the
// full main lock byte for byte. Preserve each plugin's own devDependencies.
assert.equal(
  t.replace(a, "").replace(cli, "") === mainLock,
  true,
  "Unexpected Trigger lockfile delta",
);
assert.equal(r.replace(b, "") === mainLock, true, "Unexpected Receiver lockfile delta");
const union = t.replace(a, b + a);
assert.ok(union.includes(cli) && union.includes(a) && union.includes(b));
const sources = new Set();
const patches = repos.map((dir, i) => {
  const ancestor = git(dir, "merge-base", main, commits[i]).toString().trim();
  const paths = [ancestor, commits[i], "--", ".", ":(exclude)pnpm-lock.yaml"];
  const names = git(dir, "diff", "--name-only", "-z", ...paths)
    .toString()
    .split("\0")
    .filter(Boolean);
  for (const file of names) {
    assert.ok(!sources.has(file), "Both drafts changed " + file);
    sources.add(file);
  }
  return git(dir, "diff", "--no-ext-diff", "--binary", ...paths);
});
const dir = mkdtempSync(join(resolve(parent), "penguin-preview-"));
const tar = join(dir, "source.tar");
git(receiver, "archive", "--format=tar", "--output=" + tar, main);
execFileSync("tar", ["-xf", "source.tar"], { cwd: dir, windowsHide: true });
unlinkSync(tar);
for (const patch of patches) {
  execFileSync("git", ["apply", "--no-index", "--whitespace=error", "-"], {
    cwd: dir,
    input: patch,
    windowsHide: true,
    env: { ...process.env, GIT_CEILING_DIRECTORIES: resolve(parent) },
  });
}
const path = join(dir, "pnpm-lock.yaml");
assert.equal(
  readFileSync(path, "utf8").replaceAll("\r\n", "\n") === mainLock,
  true,
  "Unexpected archive lockfile",
);
writeFileSync(path, union);
console.log(
  JSON.stringify({
    dir,
    main,
    trigger: commits[0],
    receiver: commits[1],
    changedSources: sources.size,
  }),
);
