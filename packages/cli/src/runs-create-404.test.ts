import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runsCommand } from "./runs-command.js";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { ownField, regExpTest } from "./own-fields.js";
import { redactWithKnownValues } from "./environment-variable-name.js";

// RC walk 3 (R7): `omega runs create --entry <unknown>` printed only "Run create failed: the server answered HTTP 404." Studio
// answers an unknown entry with 404 entry_not_found (packages/studio/src/threads/run-start.ts executionContext) and an
// unknown route with 404 not_found (packages/studio/src/http/server.ts); both as {"error": {"code", "message"}}.
// GET /studio/v1/entries answers {"entries": [{"id", "runnable", ...}]} (packages/studio/src/routes/entries.ts).
// Target text: the walk's independent grade, results/t12-rcwalk-3-grade.md (R7).

const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-create404-token-0123456789";
const created = { id: "run-new", workflowId: "workflow", status: "queued", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  traceId: "trace", startedAt: "2026-01-01T00:00:00Z", endedAt: null, output: null, supersteps: 0, steps: [], checkpoints: [], threadId: null, entryId: "workflow" };
const row = { id: "run-1", workflowId: "workflow", status: "succeeded", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", threadId: null, entryId: null };
const entries = { entries: [{ id: "draft", runnable: false }, { id: "workflow", runnable: true }, { id: "agent", runnable: true }] };
const studioError = (code: string, message: string) => ({ error: { code, message } });
interface Seen { method: string | undefined; url: string; authorization: string | undefined }
interface Answer { status: number; body?: unknown; raw?: string }
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
/** A Studio stand-in that answers the run start, the run list and GET /studio/v1/entries separately. */
async function fixture(tokenDir?: string) {
  const root = fileURLToPath(new URL("../../../.omega/runs-create-404/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenParent = tokenDir === undefined ? dir : join(dir, tokenDir); await mkdir(tokenParent, { recursive: true });
  const tokenFile = join(tokenParent, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const seen: Seen[] = [];
  let start: Answer = { status: 202, body: created }, list: Answer = { status: 200, body: entries };
  let page: Answer = { status: 200, body: { runs: [], total: 0, nextOffset: null } };
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const method = Object.hasOwn(req, "method") ? ownField(req, "method") : undefined;
      const url = Object.hasOwn(req, "url") ? ownField(req, "url") ?? "" : "";
      seen.push({ method, url, authorization: Object.hasOwn(req.headers, "authorization") ? ownField(req.headers, "authorization") : undefined });
      const answer = method === "GET" && url === "/studio/v1/entries" ? list
        : method === "GET" && url.startsWith("/studio/v1/runs?") ? page
        : method === "POST" ? start : { status: 404, body: studioError("not_found", "route not found") };
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(answer.raw ?? JSON.stringify(answer.body));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const invoke = async (...args: string[]) => {
    let text = "", err = "";
    const code = await runsCommand(args, { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; } });
    return { code, text, err };
  };
  const remote = (...args: string[]) => invoke(...args, "--server", url, "--token-file", tokenFile);
  return { dir, tokenFile, url, seen, invoke, remote,
    start: (answer: Answer) => { start = answer; }, list: (answer: Answer) => { list = answer; }, page: (answer: Answer) => { page = answer; },
    requests: () => seen.map((item) => `${item.method} ${item.url}`) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
/** The shell word a printed command uses for `value`: bare when plain, else single-quoted. */
function word(value: string): string {
  return regExpTest(/^[A-Za-z0-9_.\/:@%+=,-]+$/, value) ? value : `'${value.split("'").join("'\\''")}'`;
}
const flags = (f: Fixture) => ` --server ${word(f.url)} --token-file ${word(f.tokenFile)}`;
const unknownEntry = (id: string) => ({ status: 404, body: studioError("entry_not_found", `No entry has the id "${id}"`) });
const noEntry = (f: Fixture, id: string, answered = "404 entry_not_found") =>
  `error: no entry "${id}" on ${f.url} (the server answered ${answered}). Nothing was created.\n`;
const noRoute = (f: Fixture, answered: string) =>
  `error: this server does not serve runs (no route): POST /studio/v1/runs on ${f.url} answered ${answered}. Nothing was created.\n`;

describe("omega runs create: a 404 names an unknown entry and the server's entries (RC walk 3, R7)", () => {
  it.each(["helper", "no-such-entry"])("an unknown entry %s names it, lists the entries and prints the same command with a runnable one", async (id) => {
    const f = await fixture(); f.start(unknownEntry(id));
    const result = await f.remote("create", "--entry", id, "--input", '"walk question"');
    expect(result.code).toBe(1); expect(result.text).toBe("");
    expect(result.err).toBe(noEntry(f, id) + "This server has 3 entries: draft, workflow, agent.\n"
      + `Try: omega runs create --entry workflow --input '"walk question"'${flags(f)}\n`);
    expect(f.requests()).toEqual(["POST /studio/v1/runs", "GET /studio/v1/entries"]);
    expect(f.seen[1]!.authorization === `Bearer ${token}`).toBe(true);
    // The bin's stderr wrapper (cli-main.ts) passes every line through redactWithKnownValues: the text must survive it.
    expect(redactWithKnownValues(result.err)).toBe(result.err);
  });
  it("repeats --input-file, --after-seconds and --thread in the suggested command, never --idempotency-key", async () => {
    const f = await fixture(); f.start(unknownEntry("helper"));
    const input = join(f.dir, "input.json"); await writeFile(input, '{"q":"hi"}');
    const result = await f.remote("create", "--entry", "helper", "--input-file", input, "--after-seconds", "30", "--thread", "t1", "--idempotency-key", "k-1");
    expect(result.code).toBe(1);
    expect(result.err).toBe(noEntry(f, "helper") + "This server has 3 entries: draft, workflow, agent.\n"
      + `Try: omega runs create --entry workflow --input-file ${word(input)} --after-seconds 30 --thread t1${flags(f)}\n`);
    expect(f.requests()).toEqual(["POST /studio/v1/threads/t1/runs", "GET /studio/v1/entries"]);
  });
  it("leaves a long --input out of the suggested command and says so", async () => {
    const f = await fixture(); f.start(unknownEntry("helper"));
    const result = await f.remote("create", "--entry", "helper", "--input", JSON.stringify("x".repeat(400)));
    expect(result.code).toBe(1);
    expect(result.err).toBe(noEntry(f, "helper") + "This server has 3 entries: draft, workflow, agent.\n"
      + `Try: omega runs create --entry workflow${flags(f)} (with the same --input)\n`);
  });
  it("shell-quotes a token file path the suggested command echoes", async () => {
    const f = await fixture("my token's dir"); f.start(unknownEntry("helper"));
    const result = await f.remote("create", "--entry", "helper");
    expect(result.code).toBe(1);
    expect(result.err).toContain(`--token-file '${f.tokenFile.split("'").join("'\\''")}'\n`);
  });
  it.each(["environment", "profile"])("with a %s connection the suggested command adds no connection flags", async (source) => {
    const f = await fixture(); f.start(unknownEntry("helper"));
    if (source === "environment") { vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile); }
    else {
      createProfile({ name: "active" }); setActiveProfile(process.env, "active");
      const file = join(profileHome(), "token"); await writeFile(file, token, { mode: 0o600 });
      setProfileConnection(process.env, "active", { studioServer: f.url, tokenFile: file }, captureProfileRequester());
    }
    const result = await f.invoke("create", "--entry", "helper");
    expect(result.code).toBe(1); expect(result.text).toBe("");
    expect(result.err).toBe(noEntry(f, "helper") + "This server has 3 entries: draft, workflow, agent.\n"
      + "Try: omega runs create --entry workflow\n");
    expect(f.requests()).toEqual(["POST /studio/v1/runs", "GET /studio/v1/entries"]);
  });
  it("says so when the server has no entries", async () => {
    const f = await fixture(); f.start(unknownEntry("helper")); f.list({ status: 200, body: { entries: [] } });
    const result = await f.remote("create", "--entry", "helper");
    expect(result.code).toBe(1);
    expect(result.err).toBe(noEntry(f, "helper") + "This server has no entries.\n");
  });
  it("prints no command when no entry there can run", async () => {
    const f = await fixture(); f.start(unknownEntry("helper"));
    f.list({ status: 200, body: { entries: [{ id: "draft", runnable: false }] } });
    const one = await f.remote("create", "--entry", "helper");
    expect(one.code).toBe(1);
    expect(one.err).toBe(noEntry(f, "helper") + "This server has 1 entry: draft; it cannot run now.\n");
    f.list({ status: 200, body: { entries: [{ id: "draft", runnable: false }, { id: "old", runnable: false }] } });
    const two = await f.remote("create", "--entry", "helper");
    expect(two.err).toBe(noEntry(f, "helper") + "This server has 2 entries: draft, old; none of them can run now.\n");
  });
  it("shows only valid entry ids, at most 20, and counts the rest", async () => {
    const f = await fixture(); f.start(unknownEntry("helper"));
    const many = Array.from({ length: 25 }, (_, i) => ({ id: `e${i}`, runnable: true }));
    f.list({ status: 200, body: { entries: [{ id: "../x", runnable: true }, { id: "a\nb", runnable: true }, { id: 7, runnable: true }, ...many] } });
    const result = await f.remote("create", "--entry", "helper");
    expect(result.code).toBe(1);
    const shown = Array.from({ length: 20 }, (_, i) => `e${i}`).join(", ");
    expect(result.err).toBe(noEntry(f, "helper") + `This server has 25 entries: ${shown} and 5 more.\n`
      + `Try: omega runs create --entry e0${flags(f)}\n`);
  });
  it.each([
    ["a 500", { status: 500, body: studioError("run_failed", "boom") }],
    ["invalid JSON", { status: 200, raw: "{" }],
    ["an answer without an entries list", { status: 200, body: { items: [] } }],
  ])("when the entry list answers %s it names the entry and the command that lists them", async (_name, answer) => {
    const f = await fixture(); f.start(unknownEntry("helper")); f.list(answer);
    const result = await f.remote("create", "--entry", "helper");
    expect(result.code).toBe(1); expect(result.text).toBe("");
    expect(result.err).toBe(noEntry(f, "helper")
      + `List them with: curl -s --oauth2-bearer "$(cat ${word(f.tokenFile)})" ${word(`${f.url}/studio/v1/entries`)}\n`);
    expect(result.err.includes(token)).toBe(false);
    expect(redactWithKnownValues(result.err)).toBe(result.err);
    expect(f.requests()).toEqual(["POST /studio/v1/runs", "GET /studio/v1/entries"]);
  });
  it("with an environment connection the list command reads the token file through OMEGA_RUNS_TOKEN_FILE", async () => {
    const f = await fixture(); f.start(unknownEntry("helper")); f.list({ status: 500, body: studioError("run_failed", "boom") });
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    const result = await f.invoke("create", "--entry", "helper");
    expect(result.code).toBe(1); expect(result.text).toBe("");
    // The stderr wrapper masks a token-named variable's value (the path), so the command names the variable instead.
    expect(result.err).toBe(noEntry(f, "helper")
      + `List them with: curl -s --oauth2-bearer "$(cat "$OMEGA_RUNS_TOKEN_FILE")" ${word(`${f.url}/studio/v1/entries`)}\n`);
    expect(redactWithKnownValues(result.err)).toBe(result.err);
  });
  it("a 404 with no error code is an unknown entry when the entry list lacks it", async () => {
    const f = await fixture(); f.start({ status: 404, raw: "Not Found" });
    const result = await f.remote("create", "--entry", "helper");
    expect(result.code).toBe(1);
    expect(result.err).toBe(noEntry(f, "helper", "404") + "This server has 3 entries: draft, workflow, agent.\n"
      + `Try: omega runs create --entry workflow${flags(f)}\n`);
    expect(f.requests()).toEqual(["POST /studio/v1/runs", "GET /studio/v1/entries"]);
  });
  it("a 404 with no error code names the path when the entry list holds the entry", async () => {
    const f = await fixture(); f.start({ status: 404, raw: "Not Found" });
    const result = await f.remote("create", "--entry", "workflow");
    expect(result.code).toBe(1);
    expect(result.err).toBe("error: Run create failed: the server answered HTTP 404 for POST /studio/v1/runs. Nothing was created.\n");
    expect(f.requests()).toEqual(["POST /studio/v1/runs", "GET /studio/v1/entries"]);
  });
  it("a 404 with no error code is a missing route when the entry list cannot be read either", async () => {
    const f = await fixture(); f.start({ status: 404, raw: "Not Found" }); f.list({ status: 404, raw: "Not Found" });
    const result = await f.remote("create", "--entry", "helper");
    expect(result.code).toBe(1);
    expect(result.err).toBe(noRoute(f, "404") + `Check it: omega doctor${flags(f)}\n`);
  });
  it("a route 404 (not_found) says the server does not serve runs, names the path and reads no entries", async () => {
    const f = await fixture(); f.start({ status: 404, body: studioError("not_found", "route not found") });
    const result = await f.remote("create", "--entry", "helper");
    expect(result.code).toBe(1); expect(result.text).toBe("");
    expect(result.err).toBe(noRoute(f, "404 not_found") + `Check it: omega doctor${flags(f)}\n`);
    expect(f.requests()).toEqual(["POST /studio/v1/runs"]);
  });
  it("a route 404 from an environment connection checks the server without connection flags", async () => {
    const f = await fixture(); f.start({ status: 404, body: studioError("not_found", "route not found") });
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    const result = await f.invoke("create", "--entry", "helper");
    expect(result.err).toBe(noRoute(f, "404 not_found") + `Check it: omega doctor --server ${word(f.url)}\n`);
  });
  it("an unknown --thread (thread_not_found) names the thread and the path, and reads no entries", async () => {
    const f = await fixture(); f.start({ status: 404, body: studioError("thread_not_found", "No thread has the id \"t1\"") });
    const result = await f.remote("create", "--entry", "workflow", "--thread", "t1");
    expect(result.code).toBe(1);
    expect(result.err).toBe(`error: no thread "t1" on ${f.url} (POST /studio/v1/threads/t1/runs answered 404 thread_not_found). Nothing was created.\n`);
    expect(f.requests()).toEqual(["POST /studio/v1/threads/t1/runs"]);
  });
  it("--json keeps the error lines on stderr and adds one JSON line with the code and entries", async () => {
    const f = await fixture(); f.start(unknownEntry("helper"));
    const result = await f.remote("create", "--entry", "helper", "--json");
    expect(result.code).toBe(1); expect(result.text).toBe("");
    const lines = result.err.split("\n");
    expect(lines.length).toBe(5); expect(lines[4]).toBe("");
    expect(`${lines[0]}\n`).toBe(noEntry(f, "helper"));
    expect(lines[1]).toBe("This server has 3 entries: draft, workflow, agent.");
    expect(lines[2]!.startsWith("Try: omega runs create --entry workflow --server ")).toBe(true);
    expect(JSON.parse(lines[3]!)).toEqual({ error: { code: "entry_not_found", status: 404,
      message: `no entry "helper" on ${f.url} (the server answered 404 entry_not_found). Nothing was created.`, entries: ["draft", "workflow", "agent"] } });
  });
  it("--json on a route 404 adds the code without an entries list", async () => {
    const f = await fixture(); f.start({ status: 404, body: studioError("not_found", "route not found") });
    const result = await f.remote("create", "--entry", "helper", "--json");
    expect(result.code).toBe(1); expect(result.text).toBe("");
    const lines = result.err.split("\n");
    expect(lines.length).toBe(4);
    expect(JSON.parse(lines[2]!)).toEqual({ error: { code: "not_found", status: 404,
      message: `this server does not serve runs (no route): POST /studio/v1/runs on ${f.url} answered 404 not_found. Nothing was created.` } });
  });
  // Guards that hold before and after the fix: no extra read outside the 404 path, and the other messages unchanged.
  it("a 409 keeps its message and reads no entries", async () => {
    const f = await fixture(); f.start({ status: 409, body: studioError("idempotency_in_flight", "busy") });
    const result = await f.remote("create", "--entry", "workflow");
    expect(result.code).toBe(1);
    expect(result.err).toBe("error: Run create failed: the server answered HTTP 409.\n");
    expect(f.requests()).toEqual(["POST /studio/v1/runs"]);
  });
  it("a created run reads no entries", async () => {
    const f = await fixture();
    const result = await f.remote("create", "--entry", "workflow");
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(f.requests()).toEqual(["POST /studio/v1/runs"]);
  });
});

describe("omega runs list: an empty server says how to create the first run (RC walk 3, R7)", () => {
  // Team-lead round 2: the entry list is not cheap on this path, so the empty list reads nothing more and names a literal <entry>.
  it("names a literal <entry> in the create command, with the connection flags, and reads no entries", async () => {
    const f = await fixture();
    const result = await f.remote("list");
    expect(result).toMatchObject({ code: 0, err: "" });
    expect(result.text).toBe(`(no runs yet on ${f.url}; create one: omega runs create --entry <entry>${flags(f)})\n`);
    expect(f.requests()).toEqual(["GET /studio/v1/runs?limit=1000"]);
  });
  it("adds no connection flags for an environment connection and reads no entries", async () => {
    const f = await fixture();
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    const result = await f.invoke("list");
    expect(result.text).toBe(`(no runs yet on ${f.url}; create one: omega runs create --entry <entry>)\n`);
    expect(f.requests()).toEqual(["GET /studio/v1/runs?limit=1000"]);
  });
  // Guards: --status, --json and a non-empty page are unchanged and read no entries.
  it("keeps the message for an empty --status filter and reads no entries", async () => {
    const f = await fixture();
    const result = await f.remote("list", "--status", "failed");
    expect(result.text).toBe(`(no durable runs in ${f.url})\n`);
    expect(f.requests()).toEqual(["GET /studio/v1/runs?status=failed&limit=1000"]);
  });
  it("keeps --json for an empty list and reads no entries", async () => {
    const f = await fixture();
    const result = await f.remote("list", "--json");
    expect(JSON.parse(result.text)).toEqual({ store: f.url, runs: [], total: 0, nextOffset: null });
    expect(f.requests()).toEqual(["GET /studio/v1/runs?limit=1000"]);
  });
  it("reads no entries for a non-empty list", async () => {
    const f = await fixture(); f.page({ status: 200, body: { runs: [row], total: 1, nextOffset: null } });
    const result = await f.remote("list");
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts).
    expect(result.code).toBe(0); expect(result.text.split("\n")[1]!.startsWith("run-1  succeeded")).toBe(true);
    expect(f.requests()).toEqual(["GET /studio/v1/runs?limit=1000"]);
  });
});
