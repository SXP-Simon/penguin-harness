import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename, isAbsolute, join, parse, sep } from "node:path";
import { check } from "./delivery.js";

export const maxFileBytes = 20_000_000;
export const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

function identity(s: BigIntStats) {
  check(s.isFile() && s.nlink === 1n && s.size > 0n && s.size <= maxFileBytes, "invalid_file");
  return [s.dev, s.ino, s.size, s.birthtimeNs, s.ctimeNs, s.mtimeNs].join(":");
}

// Only a local owner can supply this path. Refuse device names, alternate
// streams, traversal, links (including parent junctions) and special files.
async function inspect(path: string) {
  const { root } = parse(path);
  check(
    isAbsolute(path) &&
      !/^[\\/]{2}/.test(path) &&
      (sep === "\\" ? /^[a-z]:[\\/]$/i.test(root) : !path.includes("\\")),
    "invalid_path",
  );
  const parts = path.slice(root.length).split(/[\\/]/);
  let at = root;
  for (const [index, part] of parts.entries()) {
    check(
      part &&
        !/[. ]$/.test(part) &&
        !/[:\p{Cc}\p{Cf}]/u.test(part) &&
        !/^(?:con|aux|prn|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part),
      "invalid_path",
    );
    at = join(at, part);
    if (index < parts.length - 1) check((await lstat(at)).isDirectory(), "invalid_path");
  }
  return identity(await lstat(path, { bigint: true }));
}

async function read(path: string, expected?: string) {
  const before = await inspect(path);
  check(!expected || before === expected, "file_changed");
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(path, flags);
  try {
    const stat = await file.stat({ bigint: true });
    check(identity(stat) === before, "file_changed");
    const data = Buffer.alloc(Number(stat.size));
    for (let pos = 0; pos < data.length;) {
      const { bytesRead } = await file.read(data, pos, data.length - pos, pos);
      check(bytesRead, "file_changed");
      pos += bytesRead;
    }
    check(
      identity(await file.stat({ bigint: true })) === before && (await inspect(path)) === before,
      "file_changed",
    );
    return { data, stamp: before };
  } finally {
    await file.close();
  }
}

// Neither the path nor filesystem errors are exposed through the task API.
export async function approvedFile(path: string) {
  try {
    const name = basename(path);
    check(
      /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._()-]*$/u.test(name) && Buffer.byteLength(name) <= 180,
      "invalid_name",
    );
    const { data, stamp } = await read(path);
    return {
      name,
      size: data.length,
      hash: sha256(data),
      load: async () => {
        try {
          return (await read(path, stamp)).data;
        } catch {
          throw Error("artifact_changed");
        }
      },
    };
  } catch {
    throw Error("invalid_artifact_file");
  }
}
