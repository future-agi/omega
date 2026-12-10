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

// Loopback fixtures for `omega runs feedback`. They speak the studio-run-feedback/1 route contract exactly:
// POST /studio/v1/runs/{runId}/feedback (201), GET the same path (200, newest first, nextCursor), and
// DELETE /studio/v1/runs/{runId}/feedback/{feedbackId} (200). Values are plain words.
const PROTOCOL = "studio-run-feedback/1";
const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-feedback-token-0123456789";
const wordyKey = "feedback-change-key-chosen-by-the-reader";
const item = (id: string, extra: Record<string, unknown> = {}) => ({
  protocol: PROTOCOL, id, runId: "run-1", key: "helpfulness", score: 1, value: null, comment: "The answer was clear and complete.", correction: null,
  source: "api", actor: "reviewer-ada", createdAt: "2026-01-01T00:00:00Z", ...extra
});
const created = (id: string, extra: Record<string, unknown> = {}) => ({ protocol: PROTOCOL, feedback: item(id, extra) });
const removed = (runId: string, id: string) => ({ protocol: PROTOCOL, id, runId, deleted: true });
const page = (ids: string[], nextCursor: string | null, extra: Record<string, unknown> = {}) =>
  ({ protocol: PROTOCOL, feedback: ids.map((id) => item(id, extra)), nextCursor });
const refusal = (code: string, message: string, details: Record<string, unknown> = {}) => ({ error: { code, message, details } });
/** A correction Studio stores (it bounds only the serialised size, 64 KiB): an array of 10001 zeros, about 20 KB. */
const wideCorrection = () => Array.from({ length: 10_001 }, () => 0);
const noRoutes = "or the server has no run-feedback routes.";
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
  const root = fileURLToPath(new URL("../../../.omega/runs-feedback/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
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
  const remote = (...args: string[]) => invoke(["feedback", ...args, "--server", url, "--token-file", tokenFile]);
  const profile = async () => {
    createProfile({ name: "active" }); setActiveProfile(process.env, "active");
    const file = join(profileHome(), "token"); await writeFile(file, token, { mode: 0o600 });
    setProfileConnection(process.env, "active", { studioServer: url, tokenFile: file }, captureProfileRequester());
  };
  return { dir, url, tokenFile, seen, invoke, remote, profile };
}
/** A usage refusal of this command: exit 2 with its own diagnostic on stderr, not another command's answer. */
const refused = (r: { code: number; text: string; err: string }, what?: RegExp): void => {
  expect(r.code).toBe(2); expect(r.text).not.toContain("unknown runs action"); expect(r.err).not.toContain("Remote runs support list"); expect(r.err).toMatch(/^error: \S/);
  if (what !== undefined) expect(r.err).toMatch(what);
};

describe("omega runs feedback add", () => {
  it("POSTs only the given fields, accepts the 201 answer and prints the new item", async () => {
    const f = await fixture((_req, res) => json(res, 201, created("fb-9", { key: "tone", score: 0.5, comment: null })));
    const r = await f.remote("add", "run-1", "--key", "tone", "--score", "0.5");
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toMatchObject({ method: "POST", path: "/studio/v1/runs/run-1/feedback" });
    expect(f.seen[0]!.headers.authorization).toBe(`Bearer ${token}`);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ key: "tone", score: 0.5 });
    expect(f.seen[0]!.headers["idempotency-key"]).toMatch(/^[\x21-\x7e]{1,255}$/);
    expect(f.seen[0]!.headers.prefer).toBeUndefined();
    expect(r.text).toBe("Feedback fb-9 added to run run-1: tone=0.5\n");
  });
  it("reads --score true and false as booleans and other text as a number", async () => {
    const f = await fixture((_req, res) => json(res, 201, created("fb-9")));
    await f.remote("add", "run-1", "--key", "a", "--score", "true");
    await f.remote("add", "run-1", "--key", "a", "--score", "false");
    await f.remote("add", "run-1", "--key", "a", "--score", "-3");
    expect(f.seen.map((s) => (JSON.parse(s.body) as { score: unknown }).score)).toEqual([true, false, -3]);
  });
  it("reads --value as JSON when it parses and as text otherwise", async () => {
    const f = await fixture((_req, res) => json(res, 201, created("fb-9", { score: null, value: "good" })));
    await f.remote("add", "run-1", "--key", "a", "--value", "good");
    await f.remote("add", "run-1", "--key", "a", "--value", "12");
    await f.remote("add", "run-1", "--key", "a", "--value", "true");
    await f.remote("add", "run-1", "--key", "a", "--value", '"quoted"');
    expect(f.seen.map((s) => (JSON.parse(s.body) as { value: unknown }).value)).toEqual(["good", 12, true, "quoted"]);
  });
  it("sends comment and correction, reading @file for both", async () => {
    const f = await fixture((_req, res) => json(res, 201, created("fb-9")));
    const comment = join(f.dir, "comment.txt"), correction = join(f.dir, "correction.json");
    await writeFile(comment, "A longer note written in a file."); await writeFile(correction, '{"answer":"The corrected reply."}');
    const r = await f.remote("add", "run-1", "--key", "a", "--comment", `@${comment}`, "--correction", `@${correction}`);
    expect(r.code).toBe(0);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ key: "a", comment: "A longer note written in a file.", correction: { answer: "The corrected reply." } });
    const inline = await f.remote("add", "run-1", "--key", "a", "--comment", "Inline words.", "--correction", '[1,2]');
    expect(inline.code).toBe(0);
    expect(JSON.parse(f.seen[1]!.body)).toEqual({ key: "a", comment: "Inline words.", correction: [1, 2] });
  });
  it("accepts an answer whose correction is a 10001-element array", async () => {
    const f = await fixture((_req, res, seen) => json(res, 201, created("fb-9", { correction: (JSON.parse(seen.body) as { correction: unknown }).correction })));
    const file = join(f.dir, "wide.json"); await writeFile(file, JSON.stringify(wideCorrection()));
    for (const extra of [[], ["--json"]]) {
      const r = await f.remote("add", "run-1", "--key", "a", "--correction", `@${file}`, ...extra);
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(r.text).toContain("fb-9");
    }
    expect((JSON.parse(f.seen[0]!.body) as { correction: unknown[] }).correction).toHaveLength(10_001);
    expect(f.seen).toHaveLength(2);
  });
  it("sends a --comment that starts with @@ as text starting with @", async () => {
    const f = await fixture((_req, res) => json(res, 201, created("fb-9")));
    const r = await f.remote("add", "run-1", "--key", "a", "--comment", "@@alice looks good");
    expect(r.code).toBe(0);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ key: "a", comment: "@alice looks good" });
    const at = await f.remote("add", "run-1", "--key", "a", "--comment", "@@");
    expect(at.code).toBe(0);
    expect(JSON.parse(f.seen[1]!.body)).toEqual({ key: "a", comment: "@" });
  });
  it("quotes a word that starts with = in the repeat command", async () => {
    const f = await fixture((req) => { req.socket.destroy(); });
    const r = await f.remote("add", "run-1", "--key", "a", "--comment", "=fine");
    expect(r.code).toBe(1);
    expect(r.err).toContain("omega runs feedback add run-1 --key a --comment '=fine'");
  });
  it("--json prints the feedback object as one line", async () => {
    const f = await fixture((_req, res) => json(res, 201, created("fb-9")));
    const r = await f.remote("add", "run-1", "--key", "a", "--score", "1", "--json");
    expect(r.code).toBe(0);
    expect(r.text.trimEnd().split("\n")).toHaveLength(1);
    expect((JSON.parse(r.text) as { id: string; key: string }).id).toBe("fb-9");
  });
  it("sends --idempotency-key as the Idempotency-Key header", async () => {
    const f = await fixture((_req, res) => json(res, 201, created("fb-9")));
    const r = await f.remote("add", "run-1", "--key", "a", "--score", "1", "--idempotency-key", wordyKey);
    expect(r.code).toBe(0);
    expect(f.seen[0]!.headers["idempotency-key"]).toBe(wordyKey);
  });
  it.each([
    ["no key", ["--score", "1"], /--key/],
    ["none of score, value, comment or correction", ["--key", "a"], /score|value|comment|correction/],
    ["a key starting with a dash character class", ["--key", "_bad", "--score", "1"], /--key/],
    ["a key over 128 characters", ["--key", "k".repeat(129), "--score", "1"], /--key/],
    ["a key with a space", ["--key", "has space", "--score", "1"], /--key/],
    ["a score that is not a number", ["--key", "a", "--score", "high"], /--score/],
    ["a score that is infinite", ["--key", "a", "--score", "Infinity"], /--score/],
    ["a value of null", ["--key", "a", "--value", "null"], /--value|score|comment|correction/],
    ["a value over 10000 characters", ["--key", "a", "--value", "x".repeat(10_001)], /--value/],
    ["an object value", ["--key", "a", "--value", '{"a":1}'], /--value/],
    ["an empty comment file", ["--key", "a", "--comment", "@/nonexistent-comment-file"], /--comment/],
    ["a comment over 10000 characters", ["--key", "a", "--comment", "x".repeat(10_001)], /--comment/],
    ["a correction that is not JSON", ["--key", "a", "--correction", "not json"], /--correction/],
    ["a correction over 64 KiB", ["--key", "a", "--correction", JSON.stringify("x".repeat(65_537))], /--correction/],
    ["an unknown option", ["--key", "a", "--score", "1", "--limit", "5"], /--limit/],
    ["a repeated option", ["--key", "a", "--key", "b", "--score", "1"], /--key/]
  ])("refuses %s with exit 2, before reading the token or sending a request", async (_name, extra, what) => {
    const f = await fixture((_req, res) => json(res, 201, created("fb-9")));
    const r = await f.invoke(["feedback", "add", "run-1", ...extra, "--server", f.url, "--token-file", join(f.dir, "missing-token")]);
    refused(r, what); expect(r.err).not.toMatch(/token file/i);
    expect(f.seen).toHaveLength(0);
  });
  it.each([
    ["a value outside the number range", ["--key", "a", "--value", "1e999"], /--value/],
    ["a correction outside the number range", ["--key", "a", "--correction", "1e999"], /--correction/],
    ["a nested correction number outside the range", ["--key", "a", "--correction", "[1,{\"n\":-1e999}]"], /--correction/]
  ])("refuses %s instead of sending it as null", async (_name, extra, what) => {
    const f = await fixture((_req, res) => json(res, 201, created("fb-9")));
    refused(await f.remote("add", "run-1", ...extra), what);
    expect(f.seen).toHaveLength(0);
  });
  it("accepts comment and value text that begins with two dashes", async () => {
    const f = await fixture((_req, res) => json(res, 201, created("fb-9")));
    const r = await f.remote("add", "run-1", "--key", "a", "--comment", "-- see the note above", "--value", "--force");
    expect(r.code).toBe(0);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ key: "a", comment: "-- see the note above", value: "--force" });
  });
  it("still reports a missing value when the next token is one of its options", async () => {
    const f = await fixture((_req, res) => json(res, 201, created("fb-9")));
    refused(await f.remote("add", "run-1", "--key", "--score", "1"), /Missing value for --key/);
    expect(f.seen).toHaveLength(0);
  });
  it("needs a run id and refuses an invalid one", async () => {
    const f = await fixture((_req, res) => json(res, 201, created("fb-9")));
    refused(await f.remote("add", "--key", "a", "--score", "1"), /runId/);
    refused(await f.remote("add", "..", "--key", "a", "--score", "1"), /run id/);
    expect(f.seen).toHaveLength(0);
  });
  it("encodes the run id as one path segment", async () => {
    const f = await fixture((_req, res) => json(res, 201, created("fb-9")));
    await f.remote("add", "run/../x", "--key", "a", "--score", "1");
    expect(f.seen[0]!.path).toBe("/studio/v1/runs/run%2F..%2Fx/feedback");
  });
  it("never uses the active profile to write", async () => {
    const f = await fixture((_req, res) => json(res, 201, created("fb-9")));
    await f.profile();
    const r = await f.invoke(["feedback", "add", "run-1", "--key", "a", "--score", "1"]);
    refused(r, /profile/);
    expect(f.seen).toHaveLength(0);
  });
  it("writes through the environment pair", async () => {
    const f = await fixture((_req, res) => json(res, 201, created("fb-9")));
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    const r = await f.invoke(["feedback", "add", "run-1", "--key", "a", "--score", "1"]);
    expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(1);
  });
  it("refuses an answer with another protocol as unknown: the change may have been applied", async () => {
    const f = await fixture((_req, res) => json(res, 201, { ...created("fb-9"), protocol: "studio-run-feedback/2" }));
    const r = await f.remote("add", "run-1", "--key", "a", "--score", "1");
    expect(r.code).toBe(1);
    expect(r.text).toBe("");
    expect(r.err).toContain("studio-run-feedback/1");
    expect(r.err).toContain("may have been applied");
  });
  it("refuses an answer whose feedback item has no own id", async () => {
    const f = await fixture((_req, res) => json(res, 201, { protocol: PROTOCOL, feedback: { key: "a" } }));
    const r = await f.remote("add", "run-1", "--key", "a", "--score", "1");
    expect(r.code).toBe(1);
    expect(r.text).toBe("");
  });
  it("sends once and, when the answer is lost, prints the key and the exact repeat command", async () => {
    const f = await fixture((req) => { req.socket.destroy(); });
    const r = await f.remote("add", "run-1", "--key", "tone", "--comment", "It's fine.");
    expect(r.code).toBe(1);
    expect(f.seen).toHaveLength(1);
    const sent = f.seen[0]!.headers["idempotency-key"];
    expect(r.err).toContain("may have been applied");
    expect(r.err).toContain("omega runs feedback list run-1");
    expect(r.err).toContain(`omega runs feedback add run-1 --key tone --comment 'It'\\''s fine.'`);
    expect(r.err).toContain(`--idempotency-key ${sent as string}`);
  });
  it("repeats a given --idempotency-key in the repeat command, once", async () => {
    const f = await fixture((req) => { req.socket.destroy(); });
    const r = await f.remote("add", "run-1", "--key", "a", "--score", "1", "--idempotency-key", wordyKey);
    expect(r.code).toBe(1);
    expect(r.err.split(`--idempotency-key ${wordyKey}`)).toHaveLength(2);
  });
  it("says the key is still in flight on a 409 idempotency_in_flight, with the repeat command", async () => {
    const f = await fixture((_req, res) => json(res, 409, refusal("idempotency_in_flight", "Still being handled")));
    const r = await f.remote("add", "run-1", "--key", "a", "--score", "1");
    expect(r.code).toBe(1);
    expect(r.err).toContain("still being handled");
    expect(r.err).toContain("next:");
  });
  it("names a 422 key reuse", async () => {
    const f = await fixture((_req, res) => json(res, 422, refusal("idempotency_conflict", "Different body")));
    const r = await f.remote("add", "run-1", "--key", "a", "--score", "1", "--idempotency-key", wordyKey);
    expect(r.code).toBe(1);
    expect(r.err).toContain("different");
    expect(r.err).toContain("422");
  });
  it.each([
    [404, refusal("not_found", "No such run"), `No run run-1 on the server, ${noRoutes}`],
    [403, refusal("actor_required", "Feedback on omega serve needs a signed-in caller this server can name. This request has none."),
      "This server did not accept your identity for run feedback (HTTP 403)."],
    [409, refusal("feedback_limit", "Too many items"), "Run run-1 already has the most feedback items the server keeps (1000)."],
    [400, refusal("invalid_request", "The comment is not allowed here."), "The comment is not allowed here."]
  ])("names a %i refusal in its own words and exits 1", async (status, body, message) => {
    const f = await fixture((_req, res) => json(res, status, body));
    const r = await f.remote("add", "run-1", "--key", "a", "--score", "1");
    expect(r.code).toBe(1);
    expect(r.err).toContain(message);
    expect(r.text).toBe("");
  });
  it("never prints the bearer token, even when the server repeats it", async () => {
    const f = await fixture((_req, res) => json(res, 201, created("fb-9", { comment: `note ${token} here` })));
    for (const extra of [[], ["--json"]]) {
      const r = await f.remote("add", "run-1", "--key", "a", "--score", "1", ...extra);
      expect(r.code).toBe(0);
      expect(r.text).toContain("fb-9");
      expect(r.text + r.err).not.toContain(token);
    }
  });
});

describe("omega runs feedback list", () => {
  it("reads GET /studio/v1/runs/{runId}/feedback and prints a table with a mark for my items", async () => {
    const f = await fixture((_req, res) => json(res, 200, { protocol: PROTOCOL, feedback: [item("fb-2", { mine: true, score: null, value: "good" }), item("fb-1")], nextCursor: null }));
    const r = await f.remote("list", "run-1");
    expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toMatchObject({ method: "GET", path: "/studio/v1/runs/run-1/feedback" });
    expect(f.seen[0]!.headers.authorization).toBe(`Bearer ${token}`);
    const lines = r.text.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("fb-2"); expect(lines[0]).toContain("good"); expect(lines[0]).toContain("reviewer-ada"); expect(lines[0]).toContain("2026-01-01T00:00:00Z");
    expect(lines[0]).toMatch(/\bmine\b|\*/);
    expect(lines[1]).toContain("fb-1"); expect(lines[1]).not.toMatch(/\bmine\b/);
  });
  it("sends --key and --limit as query parameters and nothing else by default", async () => {
    const f = await fixture((_req, res) => json(res, 200, page([], null)));
    await f.remote("list", "run-1");
    await f.remote("list", "run-1", "--key", "tone", "--limit", "200");
    expect(f.seen[0]!.path).toBe("/studio/v1/runs/run-1/feedback");
    expect(f.seen[1]!.path).toBe("/studio/v1/runs/run-1/feedback?key=tone&limit=200");
  });
  it("says when a run has no feedback", async () => {
    const f = await fixture((_req, res) => json(res, 200, page([], null)));
    const r = await f.remote("list", "run-1");
    expect(r.code).toBe(0);
    expect(r.text).toContain("no feedback");
  });
  it("--json prints { feedback, nextCursor } as one line", async () => {
    const f = await fixture((_req, res) => json(res, 200, page(["fb-1"], "cursor-two")));
    const r = await f.remote("list", "run-1", "--json");
    expect(r.code).toBe(0);
    expect(r.text.trimEnd().split("\n")).toHaveLength(1);
    const parsed = JSON.parse(r.text) as { feedback: { id: string }[]; nextCursor: string | null };
    expect(parsed.feedback.map((x) => x.id)).toEqual(["fb-1"]);
    expect(parsed.nextCursor).toBe("cursor-two");
  });
  it("tells the reader a next page exists and how to read it", async () => {
    const f = await fixture((_req, res) => json(res, 200, page(["fb-1"], "cursor-two")));
    const r = await f.remote("list", "run-1");
    expect(r.text).toContain("--all");
  });
  it("--all follows nextCursor until it is null", async () => {
    const f = await fixture((req, res) => {
      const cursor = new URL(req.url ?? "", "http://x").searchParams.get("cursor");
      json(res, 200, cursor === null ? page(["fb-3", "fb-2"], "c1") : cursor === "c1" ? page(["fb-1"], null) : refusal("invalid_request", "bad"));
    });
    const r = await f.remote("list", "run-1", "--all", "--json");
    expect(r.code).toBe(0);
    expect(f.seen.map((s) => s.path)).toEqual(["/studio/v1/runs/run-1/feedback", "/studio/v1/runs/run-1/feedback?cursor=c1"]);
    expect((JSON.parse(r.text) as { feedback: { id: string }[]; nextCursor: null }).feedback.map((x) => x.id)).toEqual(["fb-3", "fb-2", "fb-1"]);
    expect((JSON.parse(r.text) as { nextCursor: null }).nextCursor).toBeNull();
  });
  it("--all stops at 10000 items and names the limit", async () => {
    const ids = (n: number) => Array.from({ length: 200 }, (_, i) => `fb-${n}-${i}`);
    const f = await fixture((req, res) => {
      const cursor = new URL(req.url ?? "", "http://x").searchParams.get("cursor");
      json(res, 200, page(ids(cursor === null ? 0 : Number(cursor)), String((cursor === null ? 0 : Number(cursor)) + 1)));
    });
    const r = await f.remote("list", "run-1", "--all", "--limit", "200", "--json");
    expect(r.code).toBe(1);
    expect(r.err).toContain("10000");
    expect(f.seen).toHaveLength(50);
  });
  it("--all refuses --limit above the page maximum and a bad --limit with exit 2", async () => {
    const f = await fixture((_req, res) => json(res, 200, page([], null)));
    refused(await f.remote("list", "run-1", "--limit", "0"), /--limit/);
    refused(await f.remote("list", "run-1", "--limit", "201"), /--limit/);
    refused(await f.remote("list", "run-1", "--limit", "ten"), /--limit/);
    expect(f.seen).toHaveLength(0);
  });
  it("may use the active profile's connection", async () => {
    const f = await fixture((_req, res) => json(res, 200, page(["fb-1"], null)));
    await f.profile();
    const r = await f.invoke(["feedback", "list", "run-1"]);
    expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(1);
  });
  it("cuts a long comment and strips control characters", async () => {
    const f = await fixture((_req, res) => json(res, 200, page(["fb-1"], null, { comment: `line one\u001b[31m red\nline two‮ ${"word ".repeat(200)}` })));
    const r = await f.remote("list", "run-1");
    expect(r.code).toBe(0);
    expect(r.text).not.toMatch(/[\u001b‮]/);
    expect(r.text.trimEnd().split("\n")).toHaveLength(1);
    expect(r.text.length).toBeLessThan(600);
  });
  it("masks the bearer token wherever feedback repeats it, in text and in --json", async () => {
    const f = await fixture((_req, res) => json(res, 200, page(["fb-1"], null, { comment: `note ${token} here` })));
    for (const extra of [[], ["--json"]]) {
      const r = await f.remote("list", "run-1", ...extra);
      expect(r.code).toBe(0);
      expect(r.text).not.toContain(token);
      expect(r.text).toContain("[redacted]");
    }
  });
  it("refuses another protocol and an item without its own id, exit 1", async () => {
    const f = await fixture((_req, res) => json(res, 200, { ...page(["fb-1"], null), protocol: "other/1" }));
    const r = await f.remote("list", "run-1");
    expect(r.code).toBe(1);
    expect(r.err).toContain("studio-run-feedback/1");
    const g = await fixture((_req, res) => json(res, 200, { protocol: PROTOCOL, feedback: [{ key: "a" }], nextCursor: null }));
    expect((await g.remote("list", "run-1")).code).toBe(1);
  });
  it("names a protocol mismatch apart from a shape failure", async () => {
    const f = await fixture((_req, res) => json(res, 200, { ...page(["fb-1"], null), protocol: "other/1" }));
    const r = await f.remote("list", "run-1");
    expect(r.code).toBe(1);
    expect(r.err).toBe(`error: The server answered with another protocol, not ${PROTOCOL}.\n`);
    const g = await fixture((_req, res) => json(res, 200, [page(["fb-1"], null)]));
    const shape = await g.remote("list", "run-1");
    expect(shape.code).toBe(1);
    expect(shape.err).toBe("error: Invalid feedback response.\n");
    const h = await fixture((_req, res) => json(res, 200, { protocol: PROTOCOL, feedback: [{ key: "a" }], nextCursor: null }));
    expect((await h.remote("list", "run-1")).err).toBe("error: Invalid feedback response.\n");
  });
  it("accepts a page whose item holds a 10001-element correction", async () => {
    const f = await fixture((_req, res) => json(res, 200, page(["fb-1"], null, { correction: wideCorrection() })));
    for (const extra of [[], ["--json"]]) {
      const r = await f.remote("list", "run-1", ...extra);
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(r.text).toContain("fb-1");
    }
  });
  it("--all accepts pages whose items hold a 10001-element correction", async () => {
    const f = await fixture((req, res) => {
      const cursor = new URL(req.url ?? "", "http://x").searchParams.get("cursor");
      json(res, 200, cursor === null ? page(["fb-2"], "c1", { correction: wideCorrection() }) : page(["fb-1"], null, { correction: wideCorrection() }));
    });
    const r = await f.remote("list", "run-1", "--all", "--json");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect((JSON.parse(r.text) as { feedback: { id: string }[] }).feedback.map((x) => x.id)).toEqual(["fb-2", "fb-1"]);
  });
  it.each([
    [404, `No run run-1 on the server, ${noRoutes}`],
    [400, "The cursor is not valid."]
  ])("names a %i refusal", async (status, message) => {
    const f = await fixture((_req, res) => json(res, status, refusal(status === 404 ? "not_found" : "invalid_request", "The cursor is not valid.")));
    const r = await f.remote("list", "run-1");
    expect(r.code).toBe(1);
    expect(r.err).toContain(message);
  });
  it("takes no change-only options", async () => {
    const f = await fixture((_req, res) => json(res, 200, page([], null)));
    refused(await f.remote("list", "run-1", "--idempotency-key", wordyKey), /--idempotency-key/);
    refused(await f.remote("list", "run-1", "--score", "1"), /--score/);
    expect(f.seen).toHaveLength(0);
  });
});

describe("omega runs feedback rm", () => {
  it("DELETEs the item and prints the removal", async () => {
    const f = await fixture((_req, res) => json(res, 200, removed("run-1", "fb-1")));
    const r = await f.remote("rm", "run-1", "fb-1", "--yes");
    expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toMatchObject({ method: "DELETE", path: "/studio/v1/runs/run-1/feedback/fb-1" });
    expect(f.seen[0]!.headers["idempotency-key"]).toMatch(/^[\x21-\x7e]{1,255}$/);
    expect(r.text).toContain("fb-1");
    expect(r.text).toContain("run-1");
  });
  it("--json prints the server's answer", async () => {
    const f = await fixture((_req, res) => json(res, 200, removed("run-1", "fb-1")));
    const r = await f.remote("rm", "run-1", "fb-1", "--yes", "--json");
    expect(r.code).toBe(0);
    expect((JSON.parse(r.text) as { deleted: boolean }).deleted).toBe(true);
  });
  it("exits 2 without --yes and sends nothing", async () => {
    const f = await fixture((_req, res) => json(res, 200, removed("run-1", "fb-1")));
    refused(await f.remote("rm", "run-1", "fb-1"), /--yes/);
    refused(await f.remote("rm", "run-1", "--yes"), /feedbackId/);
    expect(f.seen).toHaveLength(0);
  });
  it("sends --idempotency-key and never uses a profile", async () => {
    const f = await fixture((_req, res) => json(res, 200, removed("run-1", "fb-1")));
    await f.remote("rm", "run-1", "fb-1", "--yes", "--idempotency-key", wordyKey);
    expect(f.seen[0]!.headers["idempotency-key"]).toBe(wordyKey);
    await f.profile();
    refused(await f.invoke(["feedback", "rm", "run-1", "fb-1", "--yes"]), /profile/);
    expect(f.seen).toHaveLength(1);
  });
  it.each([
    [404, refusal("not_found", "feedback fb-1 was not found on run run-1"), `No feedback fb-1 in run run-1, no such run, ${noRoutes}`]
  ])("names a %i refusal in its own words", async (status, body, message) => {
    const f = await fixture((_req, res) => json(res, status, body));
    const r = await f.remote("rm", "run-1", "fb-1", "--yes");
    expect(r.code).toBe(1);
    expect(r.err).toContain(message);
  });
  // Studio's remove (packages/studio/src/runs/feedback.ts) answers 403 actor_required for a caller omega serve cannot
  // name, before it looks at the item, and 403 feedback_not_owned when the item is another actor's.
  it.each([
    ["actor_required", "Feedback on omega serve needs a signed-in caller this server can name. This request has none.",
      "error: This server did not accept your identity for run feedback (HTTP 403).\n"],
    ["feedback_not_owned", "Only the person who left this feedback can delete it.", "error: Only the person who added feedback fb-1 can remove it (HTTP 403).\n"],
    ["forbidden", "A front refused the caller.", "error: The server refused to remove feedback fb-1 (HTTP 403, forbidden); nothing was changed.\n"]
  ])("names an rm 403 with code %s in its own words", async (code, message, line) => {
    const f = await fixture((_req, res) => json(res, 403, refusal(code, message)));
    const r = await f.remote("rm", "run-1", "fb-1", "--yes");
    expect(r.code).toBe(1);
    expect(r.err).toBe(line);
    expect(r.text).toBe("");
  });
  it.each([
    ["another feedback item", removed("run-1", "fb-2")],
    ["another run", removed("run-2", "fb-1")]
  ])("treats a removal answer naming %s as unknown", async (_name, answer) => {
    const f = await fixture((_req, res) => json(res, 200, answer));
    const r = await f.remote("rm", "run-1", "fb-1", "--yes");
    expect(r.code).toBe(1);
    expect(r.text).toBe("");
    expect(r.err).toContain("may have been applied");
    expect(r.err).toContain("omega runs feedback rm run-1 fb-1 --yes");
  });
  it("treats another protocol or deleted other than true as unknown, with the repeat command", async () => {
    const f = await fixture((_req, res) => json(res, 200, { protocol: PROTOCOL, id: "fb-1", runId: "run-1", deleted: false }));
    const r = await f.remote("rm", "run-1", "fb-1", "--yes");
    expect(r.code).toBe(1);
    expect(r.err).toContain("may have been applied");
    expect(r.err).toContain("omega runs feedback rm run-1 fb-1 --yes");
    const g = await fixture((_req, res) => json(res, 200, { ...removed("run-1", "fb-1"), protocol: "other/1" }));
    expect((await g.remote("rm", "run-1", "fb-1", "--yes")).code).toBe(1);
  });
  it("sends once and prints the key when the answer is lost", async () => {
    const f = await fixture((req) => { req.socket.destroy(); });
    const r = await f.remote("rm", "run-1", "fb-1", "--yes");
    expect(r.code).toBe(1);
    expect(f.seen).toHaveLength(1);
    expect(r.err).toContain(`--idempotency-key ${f.seen[0]!.headers["idempotency-key"] as string}`);
  });
});

describe("omega runs feedback dispatch and help", () => {
  it("needs one of add, list or rm", async () => {
    const f = await fixture((_req, res) => json(res, 200, page([], null)));
    refused(await f.invoke(["feedback"]), /add, list, rm|add, list or rm/);
    refused(await f.invoke(["feedback", "update", "run-1"]), /add, list, rm|add, list or rm/);
    expect(f.seen).toHaveLength(0);
  });
  it("lists the three verbs in the runs usage", () => {
    const text = RUNS_COMMAND_USAGE.join("\n");
    expect(text).toContain("omega runs feedback add <runId> --key <key>");
    expect(text).toContain("omega runs feedback list <runId>");
    expect(text).toContain("omega runs feedback rm <runId> <feedbackId> --yes");
  });
  it("describes feedback in the runs help paragraph", async () => {
    const f = await fixture((_req, res) => json(res, 200, page([], null)));
    const r = await f.invoke(["help"]);
    expect(r.text).toContain("feedback attaches");
  });
  it("gives every new option a help source for runs", () => {
    for (const option of ["--key", "--score", "--comment", "--correction", "--limit", "--all"]) {
      expect(sourcesOf("runs", option).length, option).toBeGreaterThan(0);
    }
    expect(sourcesOf("runs", "--value").map((s) => ("authored" in s ? s.authored : "")).join(" ")).toContain("feedback");
  });
  it("documents @@ for --comment in the runs help and the option row", async () => {
    const f = await fixture((_req, res) => json(res, 200, page([], null)));
    expect((await f.invoke(["help"])).text).toContain("--comment that starts with @@");
    expect(sourcesOf("runs", "--comment").map((s) => ("authored" in s ? s.authored : "")).join(" ")).toContain("@@");
  });
  it("never sends x-omega-feedback-source or a source field", async () => {
    const f = await fixture((_req, res, seen) => {
      const cursor = new URL(seen.path, "http://x").searchParams.get("cursor");
      if (seen.method === "POST") json(res, 201, created("fb-9"));
      else if (seen.method === "DELETE") json(res, 200, removed("run-1", "fb-1"));
      else json(res, 200, cursor === null ? page(["fb-2"], "c1") : page(["fb-1"], null));
    });
    const file = join(f.dir, "comment.txt"); await writeFile(file, "From a file.");
    const runs = [
      await f.remote("add", "run-1", "--key", "a", "--score", "1", "--value", "good", "--comment", "Words.", "--correction", '{"answer":"x"}'),
      await f.remote("add", "run-1", "--key", "a", "--comment", `@${file}`, "--idempotency-key", wordyKey),
      await f.remote("list", "run-1", "--key", "a", "--limit", "5"),
      await f.remote("list", "run-1", "--all"),
      await f.remote("rm", "run-1", "fb-1", "--yes")
    ];
    expect(runs.map((r) => r.code)).toEqual([0, 0, 0, 0, 0]);
    expect(f.seen.map((s) => s.method)).toEqual(["POST", "POST", "GET", "GET", "GET", "DELETE"]);
    for (const seen of f.seen) {
      expect(Object.keys(seen.headers)).not.toContain("x-omega-feedback-source");
      if (seen.body !== "") expect(Object.hasOwn(JSON.parse(seen.body) as object, "source")).toBe(false);
    }
  });
});
