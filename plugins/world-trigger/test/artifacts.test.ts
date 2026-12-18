import { once } from "node:events";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { Artifacts, type ArtifactGrant } from "../src/artifacts.js";
import { digest, scopeIdentity } from "../src/delivery.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const token = "t".repeat(32);
const channel = { platform: "qq", bot: "bot", kind: "group", peer: "peer", topic: null };
const a: ArtifactGrant = {
  taskId: "task",
  eventId: digest(["event"]),
  hookId: "hook",
  version: 1,
  session: "session",
  sender: "sender",
  grantId: digest(["grant"]),
  kind: "group",
  scope: "account/team",
  key: scopeIdentity(channel).key,
  expiresAt: 100000,
};

function fixture() {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  const host = { now: () => 1, current: () => true, check: async () => true };
  return { db, host, artifacts: new Artifacts(db, host) };
}

function localFile() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "artifact-test-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "报告.txt");
  writeFileSync(file, "original");
  return { dir, file };
}

type Header = { idempotencyKey: string; on: string; scopeId: string; name: string; kind: string };

// Real loopback transport, synthetic World responses. No credentials, SDK or QQ client.
async function endpoint() {
  const data = fixture();
  const requests: string[] = [];
  const uploads: { header: Header; bytes: Buffer }[] = [];
  const permissions = { proactive: "allowed", localSend: true, targetKnown: true };
  const media = { kinds: ["file"], maxBytes: 20_000_000 };
  const row = {
    on: a.scope,
    key: a.key,
    channel: { ...channel },
    actions: ["send"],
    output: { scope: { media } },
  };
  const service = {
    reply(res: ServerResponse, h: Header) {
      res.end(
        JSON.stringify({ simulated: false, data: { sent: h.idempotencyKey, scopeId: a.key } }),
      );
    },
  };
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.headers.authorization !== "Bearer " + token) {
      res.writeHead(403).end("{}");
      return;
    }
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(chunk);
    const bytes = Buffer.concat(parts);
    if (req.url === "/v1" && req.headers["content-type"] === "application/json") {
      const { action, params } = JSON.parse(bytes.toString());
      requests.push(action);
      if (params.on !== a.scope || params.scopeId !== a.key) return res.writeHead(400).end("{}");
      const value = action === "permissions" ? { ...params, permissions } : row;
      return res.end(JSON.stringify({ simulated: false, data: value }));
    }
    if (req.url !== "/v1/media" || req.headers["content-type"] !== "application/octet-stream")
      return res.writeHead(400).end("{}");
    const header = JSON.parse(
      Buffer.from(String(req.headers["x-world-media"]), "base64url").toString(),
    );
    requests.push("media");
    uploads.push({ header, bytes });
    service.reply(res, header);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("missing_fixture_port");
  vi.stubEnv("WORLD_TOKEN", token);
  vi.stubEnv("WORLD_PORT", String(address.port));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    server.close();
    server.closeAllConnections();
  });
  return { ...data, requests, uploads, permissions, row, media, service };
}

test("report keeps exact bounded UTF-8 text, rejects controls and needs a real PDF renderer", async () => {
  const { artifacts, host, db } = fixture();
  for (const text of ["", " \n", "a\0b", "字".repeat(22000)])
    await expect(artifacts.report(a, text)).rejects.toThrow("invalid_artifact_report");
  await expect(artifacts.report(a, "text", "pdf")).rejects.toThrow("pdf_renderer_unavailable");
  const item = await artifacts.report(a, "x".repeat(65536));
  expect(item).toEqual({ artifactId: expect.any(String), name: "report.txt", size: 65536 });
  await expect(artifacts.report(a, "more")).rejects.toThrow("artifact_limit");
  const bad = new Artifacts(db, { ...host, renderPdf: async () => Buffer.from("plain") });
  await expect(bad.report(a, "text", "pdf")).rejects.toThrow("invalid_pdf");
});

test("a capability cannot be stretched, retargeted, reused by another task or listed after expiry", async () => {
  const { artifacts, host } = fixture();
  const { artifactId } = await artifacts.report(a, "report");
  for (const change of [
    { eventId: digest(["other"]) },
    { taskId: "other" },
    { version: 2 },
    { hookId: "h2" },
    { session: "another" },
    { sender: "other" },
    { grantId: digest(["other"]) },
    { key: digest(["private"]) },
    { scope: "account/private" },
    { kind: "private" as const },
    { expiresAt: a.expiresAt + 1 },
  ])
    await expect(artifacts.send({ ...a, ...change }, artifactId)).rejects.toThrow();
  await expect(artifacts.send(a, "/tmp/file")).rejects.toThrow("unknown_artifact");
  host.now = () => a.expiresAt;
  expect(() => artifacts.list(a)).toThrow("artifact_denied");
  host.now = () => 1;
  artifacts.release(a.taskId);
  expect(artifacts.list(a)).toEqual([]);
  host.current = () => false;
  await expect(artifacts.report(a, "x")).rejects.toThrow("artifact_denied");
});

test("owner approval rejects traversal, device paths, unsafe names and hard links without echoing paths", async () => {
  const { artifacts } = fixture();
  const { dir, file } = localFile();
  const bad = join(dir, "hide\u202Etxt.pdf");
  writeFileSync(bad, "hidden");
  linkSync(file, join(dir, "link.txt"));
  for (const path of [
    file,
    bad,
    dir,
    "file.txt",
    "\\\\server\\share\\file",
    file + ":hidden",
    join(dir, "secret.txt"),
    dir + "/../" + "file.txt",
  ])
    await expect(artifacts.approveFile(a, path)).rejects.toThrow(/^invalid_artifact_file$/);
  expect(artifacts.list(a)).toEqual([]);
});

test("owner files use original bytes and only a basename, with task-local discovery", async () => {
  const { artifacts, uploads } = await endpoint();
  const { file } = localFile();
  const item = await artifacts.approveFile(a, file);
  expect(artifacts.list(a)).toEqual([{ name: "报告.txt", size: 8, artifactId: item.artifactId }]);
  expect(artifacts.list({ ...a, taskId: "other" })).toEqual([]);
  await artifacts.send(a, item.artifactId);
  expect(uploads[0]?.header.name).toBe("报告.txt");
  expect(uploads[0]?.bytes.toString()).toBe("original");
});

test("empty and oversized files and symlinked parent directories are refused", async () => {
  const { artifacts } = fixture();
  const { dir, file } = localFile();
  truncateSync(file, 0);
  await expect(artifacts.approveFile(a, file)).rejects.toThrow("invalid_artifact_file");
  truncateSync(file, 20_000_001);
  await expect(artifacts.approveFile(a, file)).rejects.toThrow("invalid_artifact_file");
  const target = join(dir, "real");
  const alias = join(dir, "alias");
  mkdirSync(target);
  writeFileSync(join(target, "safe.txt"), "sample");
  symlinkSync(target, alias, "junction");
  await expect(artifacts.approveFile(a, join(alias, "safe.txt"))).rejects.toThrow(
    "invalid_artifact_file",
  );
});

test.each(["rewrite", "replace"])(
  "rejects same-size %s even during last live check",
  async (mode) => {
    const { artifacts, host, uploads } = await endpoint();
    const { file } = localFile();
    const item = await artifacts.approveFile(a, file);
    host.check = async () => {
      if (mode === "replace") renameSync(file, file + ".old");
      writeFileSync(file, mode === "replace" ? "original" : "modified");
      return true;
    };
    await expect(artifacts.send(a, item.artifactId)).rejects.toThrow("artifact_changed");
    expect(uploads).toEqual([]);
    expect(artifacts.status(a.eventId)).toBeUndefined();
  },
);

test("QQ proactive permission, local media policy, channel identity, input lease and live grant all gate upload", async () => {
  const { artifacts, permissions, row, media, host, uploads } = await endpoint();
  const { artifactId } = await artifacts.report(a, "text");
  const blocked = () => expect(artifacts.send(a, artifactId)).rejects.toThrow();
  permissions.proactive = "denied";
  await blocked();
  permissions.proactive = "allowed";
  row.actions = ["reply"];
  await blocked();
  row.actions = ["send"];
  media.maxBytes = 3;
  await blocked();
  media.maxBytes = 100;
  row.channel.kind = "private";
  await blocked();
  row.channel.kind = "group";
  row.channel.peer = "other";
  await blocked();
  row.channel.peer = channel.peer;
  host.check = async () => false;
  await blocked();
  host.check = async () => {
    host.current = () => false;
    return true;
  };
  await blocked();
  expect(uploads).toEqual([]);
});

test("only one of two racing uploads wins, confirms the exact receipt and stores no task content", async () => {
  const { db, artifacts, uploads, requests } = await endpoint();
  const text = "测试\nreport";
  const { artifactId } = await artifacts.report(a, text);
  const sent = await Promise.allSettled([
    artifacts.send(a, artifactId),
    artifacts.send(a, artifactId),
  ]);
  expect(sent.filter((r) => r.status === "fulfilled")).toEqual([
    { status: "fulfilled", value: { status: "confirmed", mayHaveUploaded: true } },
  ]);
  expect(uploads).toHaveLength(1);
  expect(requests.at(-1)).toBe("media");
  expect(uploads[0]?.bytes).toEqual(Buffer.from(text));
  expect(uploads[0]?.header).toEqual({
    name: "report.txt",
    on: a.scope,
    scopeId: a.key,
    idempotencyKey: expect.stringMatching(/^[a-f0-9]{64}$/),
    kind: "file",
  });
  expect(db.prepare("SELECT * FROM artifact_sends").all()).toEqual([
    { attempt: uploads[0]?.header.idempotencyKey, state: "confirmed", possible: 1 },
  ]);
});

test.each(["disconnect", "redirect", "mismatch", "simulation", "revoke", "release", "expire"])(
  "%s after registration stays unknown across a new worker, with no retry",
  async (mode) => {
    const { artifacts, host, service, uploads, db } = await endpoint();
    service.reply = (res, h) => {
      if (mode === "revoke") host.current = () => false;
      else if (mode === "expire") host.now = () => a.expiresAt;
      else if (mode === "redirect") res.writeHead(307, { location: "/v1/media" }).end();
      else if (mode === "release") artifacts.release(a.taskId);
      else if (mode === "disconnect") res.destroy();
      else
        res.end(
          JSON.stringify({
            simulated: mode === "simulation",
            data: {
              sent: h.idempotencyKey,
              scopeId: mode === "mismatch" ? "other" : a.key,
            },
          }),
        );
    };
    const { artifactId } = await artifacts.report(a, "text");
    const result = await artifacts.send(a, artifactId);
    expect(result).toEqual({ status: "unconfirmed", mayHaveUploaded: true });
    host.current = () => true;
    host.now = () => 1;
    const reopened = new Artifacts(db, host);
    expect(reopened.status(a.eventId)).toEqual(result);
    const retry = { ...a, taskId: "retry", version: 2 };
    const item = await reopened.report(retry, "new bytes");
    await expect(reopened.send(retry, item.artifactId)).rejects.toThrow(
      "artifact_already_attempted",
    );
    expect(uploads).toHaveLength(1);
  },
);

test.each([
  ["send_denied", true],
  ["media_not_enabled", false],
] as const)(
  "World rejection %s preserves whether registration could have occurred",
  async (error, mayHaveUploaded) => {
    const { artifacts, service } = await endpoint();
    service.reply = (res) => {
      res.writeHead(400).end(JSON.stringify({ error }));
    };
    const { artifactId } = await artifacts.report(a, "text");
    expect(await artifacts.send(a, artifactId)).toEqual({ status: "rejected", mayHaveUploaded });
  },
);

test("reservation survives closing SQLite after an ambiguous send and excludes an enclosing transaction", async () => {
  const { host, uploads, service } = await endpoint();
  const { dir } = localFile();
  const path = join(dir, "ledger.sqlite");
  const db = new DatabaseSync(path);
  try {
    const first = new Artifacts(db, host);
    const item = await first.report(a, "text");
    db.exec("BEGIN");
    await expect(first.send(a, item.artifactId)).rejects.toThrow("artifact_transaction_open");
    db.exec("ROLLBACK");
    expect(uploads).toHaveLength(0);
    service.reply = (res) => res.destroy();
    await first.send(a, item.artifactId);
  } finally {
    db.close();
  }
  const reopened = new DatabaseSync(path);
  try {
    const second = new Artifacts(reopened, host);
    expect(second.status(a.eventId)).toEqual({ status: "unconfirmed", mayHaveUploaded: true });
    expect(second.list(a)).toEqual([]);
    const again = await second.report(a, "different");
    await expect(second.send(a, again.artifactId)).rejects.toThrow("artifact_already_attempted");
    expect(uploads).toHaveLength(1);
  } finally {
    reopened.close();
  }
});
