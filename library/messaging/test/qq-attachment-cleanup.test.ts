import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pendingAttachmentCleanup } from "../src/task-attachments.js";

describe("pending QQ attachments", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-recall-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("only discards untouched scratch files of an unstarted QQ message once", async () => {
    const own = path.join(dir, "pending.txt");
    const changed = path.join(dir, "changed.txt");
    const replaced = path.join(dir, "replaced.txt");
    await Promise.all([own, changed, replaced].map((f) => fs.writeFile(f, "pending")));
    const discard = await pendingAttachmentCleanup([own, changed, replaced]);
    await fs.writeFile(changed, "new value");
    await fs.rename(replaced, path.join(dir, "old.txt"));
    await fs.writeFile(replaced, "updated");
    discard();
    await expect
      .poll(async () =>
        fs.access(own).then(
          () => true,
          () => false,
        ),
      )
      .toBe(false);
    await fs.writeFile(own, "later");
    discard();
    expect(await fs.readFile(changed, "utf8")).toBe("new value");
    expect(await fs.readFile(replaced, "utf8")).toBe("updated");
    expect(await fs.readFile(own, "utf8")).toBe("later");
  });
});
