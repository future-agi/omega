import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUNS_COMMAND_USAGE, runsCommand } from "./runs-command.js";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { sourcesOf } from "./help-option-sources.js";
import { ownField } from "./own-fields.js";

// Loopback fixtures for `omega runs memory`. The wire shapes follow packages/studio/src/routes/memory.ts and
// memory-write.ts: GET lists, POST creates (201), PATCH updates (200), DELETE removes (200). Values are plain words.
const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-memory-token-0123456789";
const record = (id: string, extra: Record<string, unknown> = {}) => ({
  id, scope: "session", content: "The customer prefers short replies in the morning.", tags: ["style"], createdAt: "2026-01-01T00:00:00Z", changeable: true, ...extra
});
/**
 * The add and update answer: packages/studio/src/runs/memory-write.ts:54 returns `{ record }` (id, scope, content, tags,
 * createdAt, optional metadata; no `changeable`, which only listed records carry), sent as is by routes/memory-write.ts:21,36.
 */
const written = (id: string, extra: Record<string, unknown> = {}) => ({ record: {
  id, scope: "session", content: "The customer prefers short replies in the morning.", tags: ["style"], createdAt: "2026-01-01T00:00:00Z", ...extra
} });
/** The rm answer: packages/studio/src/runs/memory-write.ts:43 returns `{ deleted: true }`, sent by routes/memory-write.ts:46. */
const deleted = { deleted: true };
/** A Studio refusal as protocolErrorBody serializes it: `{ error: { code, message, details } }`. */
const refusal = (code: string, message: string, details: Record<string, unknown> = {}) => ({ error: { code, message, details } });
const wordyKey = "memory-change-key-chosen-by-the-reader";
interface Seen { method: string; path: string; headers: Record<string, string | string[] | undefined>; body: string }
type Handler = (req: IncomingMessage, res: ServerResponse, seen: Seen) => void;

afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body));
}
async function fixture(handler: Handler) {
  const root = fileURLToPath(new URL("../../../.omega/runs-memory/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const entry: Seen = { method: Object.hasOwn(req, "method") ? ownField(req, "method") ?? "" : "",
        path: Object.hasOwn(req, "url") ? ownField(req, "url") ?? "" : "", headers: { ...req.headers }, body: Buffer.concat(chunks).toString("utf8") };
      seen.push(entry); handler(req, res, entry);
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const invoke = async (args: string[]) => {
    let text = "", err = "";
    const code = await runsCommand(args, { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; } });
    return { code, text, err };
  };
  const remote = (...args: string[]) => invoke(["memory", ...args, "--server", url, "--token-file", tokenFile]);
  const profile = async () => {
    createProfile({ name: "active" }); setActiveProfile(process.env, "active");
    const file = join(profileHome(), "token"); await writeFile(file, token, { mode: 0o600 });
    setProfileConnection(process.env, "active", { studioServer: url, tokenFile: file }, captureProfileRequester());
  };
  return { dir, url, tokenFile, seen, invoke, remote, profile };
}
/** A usage refusal of this command: exit 2 with its own diagnostic on stderr, not the "unknown runs action" answer. */
const refused = (r: { code: number; text: string; err: string }, what?: RegExp): void => {
  expect(r.code).toBe(2); expect(r.text).not.toContain("unknown runs action"); expect(r.err).not.toContain("Remote runs support list"); expect(r.err).toMatch(/^error: \S/);
  if (what !== undefined) expect(r.err).toMatch(what);
};
const listing = { available: true, records: [record("mem-1"), record("mem-2", { scope: "user", tags: [] })], writableScopes: ["session", "user"] };

describe("omega runs memory list", () => {
  it("reads GET /studio/v1/runs/{runId}/memory with the bearer and prints one line per record", async () => {
    const f = await fixture((_req, res) => json(res, 200, listing));
    const r = await f.remote("list", "run-1");
    expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toMatchObject({ method: "GET", path: "/studio/v1/runs/run-1/memory" });
    expect(f.seen[0]!.headers.authorization).toBe(`Bearer ${token}`);
    expect(r.text).toContain("mem-1");
    expect(r.text).toContain("The customer prefers short replies in the morning.");
    expect(r.text).toContain("user");
  });
  it("--json prints one JSON line holding the server's records", async () => {
    const f = await fixture((_req, res) => json(res, 200, listing));
    const r = await f.remote("list", "run-1", "--json");
    expect(r.code).toBe(0);
    expect(r.text.trimEnd().split("\n")).toHaveLength(1);
    const parsed = JSON.parse(r.text) as { records: { id: string }[]; writableScopes: string[] };
    expect(parsed.records.map((x) => x.id)).toEqual(["mem-1", "mem-2"]);
    expect(parsed.writableScopes).toEqual(["session", "user"]);
  });
  it("strips control characters from record text", async () => {
    const f = await fixture((_req, res) => json(res, 200, { available: true, records: [record("mem-1", { content: "line one\u001b[31m red\nline two‮" })] }));
    const r = await f.remote("list", "run-1");
    expect(r.code).toBe(0);
    expect(r.text).not.toMatch(/[\u001b‮]/);
    expect(r.text.trimEnd().split("\n")).toHaveLength(1);
  });
  it("says why memory is unavailable and exits 1", async () => {
    const f = await fixture((_req, res) => json(res, 200, { available: false, reason: "This entry keeps no memory." }));
    const r = await f.remote("list", "run-1");
    expect(r.code).toBe(1);
    expect(r.err + r.text).toContain("This entry keeps no memory.");
  });
  it("masks the bearer token wherever a record repeats it, in text and in --json", async () => {
    const f = await fixture((_req, res) => json(res, 200, { available: true, records: [record("mem-1", { content: `note ${token} here` })] }));
    for (const extra of [[], ["--json"]]) {
      const r = await f.remote("list", "run-1", ...extra);
      expect(r.code).toBe(0);
      expect(r.text).not.toContain(token);
      expect(r.text).toContain("[redacted]");
    }
  });
  it("may use the active profile's connection", async () => {
    const f = await fixture((_req, res) => json(res, 200, listing));
    await f.profile();
    const r = await f.invoke(["memory", "list", "run-1"]);
    expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(1);
  });
  it("encodes the run id as one path segment", async () => {
    const f = await fixture((_req, res) => json(res, 200, listing));
    await f.remote("list", "run/../x");
    expect(f.seen[0]!.path).toBe("/studio/v1/runs/run%2F..%2Fx/memory");
  });
});

describe("omega runs memory add", () => {
  it("POSTs the value object, accepts the server's 201 { record } answer and prints the new record id and scope", async () => {
    const f = await fixture((_req, res) => json(res, 201, written("mem-9", { scope: "user", content: "Remember the blue folder.", tags: ["desk"] })));
    const r = await f.remote("add", "run-1", "--value", '{"content":"Remember the blue folder.","tags":["desk"],"scope":"user"}');
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toMatchObject({ method: "POST", path: "/studio/v1/runs/run-1/memory" });
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ content: "Remember the blue folder.", tags: ["desk"], scope: "user" });
    // A fresh Idempotency-Key is sent when none is given (Studio keys this write: write-receipts.ts:38-66).
    expect(f.seen[0]!.headers["idempotency-key"]).toMatch(/^[\x21-\x7e]{1,255}$/);
    expect(f.seen[0]!.headers.prefer).toBeUndefined();
    expect(r.text).toMatch(/^created mem-9 +user\n$/);
  });
  it("--json prints the server's whole { record } answer as one line", async () => {
    const f = await fixture((_req, res) => json(res, 201, written("mem-9")));
    const r = await f.remote("add", "run-1", "--value", '{"content":"ok"}', "--json");
    expect(r.code).toBe(0);
    expect(r.text.trimEnd().split("\n")).toHaveLength(1);
    expect((JSON.parse(r.text) as { record: { id: string } }).record.id).toBe("mem-9");
  });
  it("treats an answer without its own record field as unknown: the change may have been applied", async () => {
    const f = await fixture((_req, res) => json(res, 201, { id: "mem-9", scope: "session", content: "ok", tags: [] }));
    const r = await f.remote("add", "run-1", "--value", '{"content":"ok"}');
    expect(r.code).toBe(1);
    expect(r.text).toBe("");
    expect(r.err).toContain("may have been applied");
  });
  it("reads --value @file", async () => {
    const f = await fixture((_req, res) => json(res, 201, written("mem-9")));
    const file = join(f.dir, "value.json"); await writeFile(file, '{"content":"From a file."}');
    const r = await f.remote("add", "run-1", "--value", `@${file}`);
    expect(r.code).toBe(0);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ content: "From a file." });
    expect(r.text).toContain("created mem-9");
  });
  it("refuses a file over 1 MiB before any request", async () => {
    const f = await fixture((_req, res) => json(res, 201, written("mem-9")));
    const file = join(f.dir, "big.json"); await writeFile(file, JSON.stringify({ content: "x".repeat(1_048_577) }));
    const r = await f.remote("add", "run-1", "--value", `@${file}`);
    refused(r, /1 MiB/);
    expect(f.seen).toHaveLength(0);
  });
  it.each([
    ["not JSON", "not json"],
    ["an array", "[]"],
    ["no content", '{"tags":["a"]}'],
    ["blank content", '{"content":"   "}'],
    ["content over 10000 characters", JSON.stringify({ content: "x".repeat(10_001) })],
    ["an unknown key", '{"content":"ok","extra":1}'],
    ["more than 20 tags", JSON.stringify({ content: "ok", tags: Array.from({ length: 21 }, (_, i) => `t${i}`) })],
    ["a tag over 64 characters", JSON.stringify({ content: "ok", tags: ["x".repeat(65)] })],
    ["a non-string tag", '{"content":"ok","tags":[1]}'],
    ["scope global", '{"content":"ok","scope":"global"}']
  ])("refuses %s with exit 2, before reading the token or sending a request", async (_name, value) => {
    const f = await fixture((_req, res) => json(res, 201, written("mem-9")));
    const r = await f.invoke(["memory", "add", "run-1", "--value", value, "--server", f.url, "--token-file", join(f.dir, "missing-token")]);
    refused(r, /--value/); expect(r.err).not.toMatch(/token/i);
    expect(f.seen).toHaveLength(0);
  });
  it("needs --value", async () => {
    const f = await fixture((_req, res) => json(res, 201, written("mem-9")));
    refused(await f.remote("add", "run-1"), /--value/);
    expect(f.seen).toHaveLength(0);
  });
  it("sends --idempotency-key as the Idempotency-Key header", async () => {
    const f = await fixture((_req, res) => json(res, 201, written("mem-9")));
    const r = await f.remote("add", "run-1", "--value", '{"content":"ok"}', "--idempotency-key", wordyKey);
    expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]!.headers["idempotency-key"]).toBe(wordyKey);
  });
  it.each([
    ["a space", "two words"],
    ["256 characters", "k".repeat(256)],
    ["a non-ASCII character", "café-key"],
    ["the reserved p.v1. prefix", "p.v1.reserved-for-serve"],
    ["the reserved batch item form", `batch-${"a".repeat(64)}-0`]
  ])("refuses an --idempotency-key with %s, with exit 2 before reading the token or sending a request", async (_name, key) => {
    const f = await fixture((_req, res) => json(res, 201, written("mem-9")));
    const r = await f.invoke(["memory", "add", "run-1", "--value", '{"content":"ok"}', "--idempotency-key", key,
      "--server", f.url, "--token-file", join(f.dir, "missing-token")]);
    refused(r, /visible ASCII/); expect(r.err).not.toMatch(/token/i);
    expect(f.seen).toHaveLength(0);
  });
  it("sends once and, when the answer is lost, prints the key and the exact repeat command", async () => {
    const f = await fixture((req) => { req.socket.destroy(); });
    const r = await f.remote("add", "run-1", "--value", '{"content":"ok"}');
    expect(r.code).toBe(1);
    expect(f.seen).toHaveLength(1);
    const sent = f.seen[0]!.headers["idempotency-key"];
    expect(typeof sent).toBe("string");
    expect(r.err).toContain("may have been applied");
    expect(r.err).toContain("omega runs memory list run-1");
    expect(r.err).toContain(`omega runs memory add run-1 --value '{"content":"ok"}'`);
    expect(r.err).toContain(`--idempotency-key ${sent as string}`);
  });
  it("repeats a given --idempotency-key in the repeat command, once", async () => {
    const f = await fixture((req) => { req.socket.destroy(); });
    const r = await f.remote("add", "run-1", "--value", '{"content":"ok"}', "--idempotency-key", wordyKey);
    expect(r.code).toBe(1);
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]!.headers["idempotency-key"]).toBe(wordyKey);
    expect(r.err).toContain("may have been applied");
    expect(r.err.split(`--idempotency-key ${wordyKey}`)).toHaveLength(2);
  });
  it("says the same after a 5xx, with the key, and never retries", async () => {
    const f = await fixture((_req, res) => json(res, 503, refusal("storage_unavailable", "Could not write memory", { retryable: true })));
    const r = await f.remote("add", "run-1", "--value", '{"content":"ok"}');
    expect(r.code).toBe(1);
    expect(f.seen).toHaveLength(1);
    expect(r.err).toContain("may have been applied");
    expect(r.err).toContain(`--idempotency-key ${f.seen[0]!.headers["idempotency-key"] as string}`);
  });
  it("after a 5xx says the server released the key, so a repeat is a new request (no at-most-once promise)", async () => {
    const f = await fixture((_req, res) => json(res, 503, refusal("storage_unavailable", "Could not write memory", { retryable: true })));
    const r = await f.remote("add", "run-1", "--value", '{"content":"ok"}');
    expect(r.code).toBe(1);
    expect(r.err).not.toContain("at most once");
    expect(r.err).toContain("released the key");
  });
  it("names a 409 memory_unavailable refusal", async () => {
    const f = await fixture((_req, res) => json(res, 409, refusal("memory_unavailable", "This entry does not expose its memory store here.")));
    const r = await f.remote("add", "run-1", "--value", '{"content":"ok"}');
    expect(r.code).toBe(1);
    expect(r.err).toContain("memory");
    expect(r.err).not.toContain("may have been applied");
  });
  it("on 409 idempotency_in_flight says the first request is still being handled and to repeat with the same key", async () => {
    const f = await fixture((_req, res) => json(res, 409, refusal("idempotency_in_flight",
      "A request with this Idempotency-Key is still being handled; retry shortly", { header: "idempotency-key", retryable: true })));
    const r = await f.remote("add", "run-1", "--value", '{"content":"ok"}', "--idempotency-key", wordyKey);
    expect(r.code).toBe(1);
    expect(f.seen).toHaveLength(1);
    expect(r.err).toContain("still being handled");
    expect(r.err).toContain(`--idempotency-key ${wordyKey}`);
    expect(r.err).not.toContain("nothing was changed");
  });
  it("on 422 idempotency_conflict says nothing was changed and to use a new key", async () => {
    const f = await fixture((_req, res) => json(res, 422, refusal("idempotency_conflict",
      "This Idempotency-Key was used for a different request; use a new key", { header: "idempotency-key" })));
    const r = await f.remote("add", "run-1", "--value", '{"content":"ok"}', "--idempotency-key", wordyKey);
    expect(r.code).toBe(1);
    expect(f.seen).toHaveLength(1);
    expect(r.err).toContain("nothing was changed");
    expect(r.err).toContain("use a new --idempotency-key");
    expect(r.err).not.toContain("may have been applied");
  });
  it("on 409 idempotency_conflict (the key's reservation changed after the write ran) says the change may have been applied", async () => {
    const f = await fixture((_req, res) => json(res, 409, refusal("idempotency_conflict", "Key reservation expired or changed")));
    const r = await f.remote("add", "run-1", "--value", '{"content":"ok"}');
    expect(r.code).toBe(1);
    expect(r.err).toContain("may have been applied");
    expect(r.err).not.toContain("nothing was changed");
  });
  it("on 400 invalid_request points at the run's writable scopes", async () => {
    const f = await fixture((_req, res) => json(res, 400, refusal("invalid_request",
      "Provide content (1–10000 characters), up to 20 tags (64 characters each), and a writable scope.")));
    const r = await f.remote("add", "run-1", "--value", '{"content":"ok"}');
    expect(r.code).toBe(1);
    expect(r.err).toContain("nothing was changed");
    expect(r.err).toContain("omega runs memory list run-1 --json");
    expect(r.err).toContain("writableScopes");
  });
  it("says an add was applied when its own output must be withheld", async () => {
    // U+0085 is 2 bytes on the wire and 6 once --json escapes it: a 400 KB answer becomes 1.2 MB of output, over 1 MiB.
    const f = await fixture((_req, res) => json(res, 201, written("mem-9", { content: "\u0085".repeat(200_000) })));
    const r = await f.remote("add", "run-1", "--value", '{"content":"ok"}', "--json");
    expect(r.code).toBe(1);
    expect(r.text).toBe("");
    expect(r.err).toContain("was applied");
    expect(r.err).toContain("withheld");
    expect(r.err).not.toContain("may have been applied");
  });
  it("never uses a profile for a change", async () => {
    const f = await fixture((_req, res) => json(res, 201, written("mem-9")));
    await f.profile();
    const r = await f.invoke(["memory", "add", "run-1", "--value", '{"content":"ok"}']);
    refused(r, /profile/);
    expect(f.seen).toHaveLength(0);
  });
});

describe("omega runs memory review fixes", () => {
  it("names memory, not a literal placeholder, when a change has no connection pair", async () => {
    const f = await fixture((_req, res) => json(res, 201, written("mem-9")));
    const r = await f.invoke(["memory", "add", "run-1", "--value", '{"content":"ok"}']);
    expect(r.err).not.toContain("${");
    expect(r.err).toContain("change memory");
  });
  it("still names a run for the other mutating verbs", async () => {
    const f = await fixture((_req, res) => json(res, 201, written("mem-9")));
    const r = await f.invoke(["rerun", "run-1", "--server", f.url]);
    expect(r.err).toContain("change a run");
  });
});

describe("omega runs memory update", () => {
  it("PATCHes content and tags to the record and prints the server's { record } answer", async () => {
    // The update answer names the saved record (memory-write.ts:48-54); it carries the record's scope.
    const f = await fixture((_req, res) => json(res, 200, written("mem-1", { content: "Changed.", tags: [], scope: "workspace" })));
    const r = await f.remote("update", "run-1", "mem-1", "--value", '{"content":"Changed.","tags":[]}');
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(f.seen[0]).toMatchObject({ method: "PATCH", path: "/studio/v1/runs/run-1/memory/mem-1" });
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ content: "Changed.", tags: [] });
    expect(f.seen[0]!.headers["idempotency-key"]).toMatch(/^[\x21-\x7e]{1,255}$/);
    expect(r.text).toMatch(/^updated mem-1 +workspace\n$/);
  });
  it("sends --idempotency-key as the Idempotency-Key header", async () => {
    const f = await fixture((_req, res) => json(res, 200, written("mem-1")));
    const r = await f.remote("update", "run-1", "mem-1", "--value", '{"content":"ok"}', "--idempotency-key", wordyKey);
    expect(r.code).toBe(0);
    expect(f.seen[0]!.headers["idempotency-key"]).toBe(wordyKey);
  });
  it.each([["an empty object", "{}"], ["a scope", '{"content":"ok","scope":"user"}'], ["empty content", '{"content":""}']])("refuses %s", async (_n, value) => {
    const f = await fixture((_req, res) => json(res, 200, written("mem-1")));
    refused(await f.remote("update", "run-1", "mem-1", "--value", value), /--value/);
    expect(f.seen).toHaveLength(0);
  });
  it("says a lost answer may have been applied, with the key and repeat command and no automatic retry", async () => {
    const f = await fixture((req) => { req.socket.destroy(); });
    const r = await f.remote("update", "run-1", "mem-1", "--value", '{"content":"ok"}');
    expect(r.code).toBe(1);
    expect(f.seen).toHaveLength(1);
    expect(r.err).toContain("may have been applied");
    expect(r.err).toContain(`omega runs memory update run-1 mem-1 --value '{"content":"ok"}'`);
    expect(r.err).toContain(`--idempotency-key ${f.seen[0]!.headers["idempotency-key"] as string}`);
  });
  it("names a missing record on 404", async () => {
    const f = await fixture((_req, res) => json(res, 404, refusal("not_found", "No memory with this id is available to this run.")));
    const r = await f.remote("update", "run-1", "mem-1", "--value", '{"content":"ok"}');
    expect(r.code).toBe(1);
    expect(r.err).toContain("mem-1");
  });
});

describe("omega runs memory rm", () => {
  it("needs --yes and sends nothing without it", async () => {
    const f = await fixture((_req, res) => json(res, 200, deleted));
    const r = await f.remote("rm", "run-1", "mem-1");
    refused(r, /--yes/);
    expect(f.seen).toHaveLength(0);
  });
  it("DELETEs the record with --yes and accepts the server's { deleted: true } answer", async () => {
    const f = await fixture((_req, res) => json(res, 200, deleted));
    const r = await f.remote("rm", "run-1", "mem-1", "--yes");
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(f.seen[0]).toMatchObject({ method: "DELETE", path: "/studio/v1/runs/run-1/memory/mem-1" });
    expect(f.seen[0]!.headers["idempotency-key"]).toMatch(/^[\x21-\x7e]{1,255}$/);
    expect(r.text).toBe("removed mem-1\n");
  });
  it("sends --idempotency-key as the Idempotency-Key header", async () => {
    const f = await fixture((_req, res) => json(res, 200, deleted));
    const r = await f.remote("rm", "run-1", "mem-1", "--yes", "--idempotency-key", wordyKey);
    expect(r.code).toBe(0);
    expect(f.seen[0]!.headers["idempotency-key"]).toBe(wordyKey);
  });
  it("treats an answer that is not { deleted: true } as unknown: the change may have been applied", async () => {
    const f = await fixture((_req, res) => json(res, 200, { id: "mem-1" }));
    const r = await f.remote("rm", "run-1", "mem-1", "--yes");
    expect(r.code).toBe(1);
    expect(r.text).not.toContain("removed");
    expect(r.err).toContain("may have been applied");
  });
  it("says a lost answer may have been applied, with the key and repeat command", async () => {
    const f = await fixture((req) => { req.socket.destroy(); });
    const r = await f.remote("rm", "run-1", "mem-1", "--yes");
    expect(r.code).toBe(1);
    expect(r.err).toContain("may have been applied");
    expect(r.err).toContain("omega runs memory rm run-1 mem-1 --yes");
    expect(r.err).toContain(`--idempotency-key ${f.seen[0]!.headers["idempotency-key"] as string}`);
  });
});

describe("omega runs memory arguments", () => {
  it.each([["list", ".", []], ["list", "..", []], ["update", "run-1", ["."]], ["update", "run-1", [".."]], ["rm", "run-1", ["."]]])(
    "refuses the id '.' or '..' (%s %s %j)", async (verb, run, rest) => {
      const f = await fixture((_req, res) => json(res, 200, listing));
      const extra = verb === "update" ? ["--value", '{"content":"ok"}'] : verb === "rm" ? ["--yes"] : [];
      const r = await f.remote(verb, run, ...(rest as string[]), ...extra);
      refused(r, /id/i);
      expect(f.seen).toHaveLength(0);
    });
  it("refuses a missing verb, an unknown verb, extra arguments and unknown options with exit 2", async () => {
    const f = await fixture((_req, res) => json(res, 200, listing));
    for (const args of [[], ["bogus", "run-1"], ["list"], ["list", "run-1", "extra"], ["list", "run-1", "--nope", "1"], ["update", "run-1"], ["rm", "run-1", "--yes"]]) {
      const r = await f.remote(...args);
      refused(r);
    }
    expect(f.seen).toHaveLength(0);
  });
  it("refuses without a connection", async () => {
    const f = await fixture((_req, res) => json(res, 200, listing));
    const r = await f.invoke(["memory", "list", "run-1"]);
    refused(r, /--server/);
    expect(f.seen).toHaveLength(0);
  });
  it("lists the four verbs in the runs usage", () => {
    const usage = RUNS_COMMAND_USAGE.join("\n");
    for (const verb of ["list <runId>", "add <runId> --value", "update <runId> <recordId> --value", "rm <runId> <recordId> --yes"]) {
      expect(usage).toContain(`omega runs memory ${verb}`);
    }
  });
  it("offers --idempotency-key on add, update and rm, and documents it in the runs option rows", () => {
    for (const verb of ["add", "update", "rm"]) {
      const line = RUNS_COMMAND_USAGE.find((entry) => entry.startsWith(`omega runs memory ${verb} `));
      expect(line, verb).toContain("[--idempotency-key <key>]");
    }
    expect(RUNS_COMMAND_USAGE.find((entry) => entry.startsWith("omega runs memory list "))).not.toContain("--idempotency-key");
    const keyRows = sourcesOf("runs", "--idempotency-key");
    expect(keyRows).toHaveLength(1);
    expect(keyRows[0]?.authored).toContain("memory");
    expect(sourcesOf("runs", "--json")[0]?.authored).toContain("memory");
  });
  it("refuses --idempotency-key on list", async () => {
    const f = await fixture((_req, res) => json(res, 200, listing));
    refused(await f.remote("list", "run-1", "--idempotency-key", wordyKey), /--idempotency-key/);
    expect(f.seen).toHaveLength(0);
  });
});
