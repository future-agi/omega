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

// Loopback fixtures for `omega runs state | checkpoints | fork`. The wire shapes follow the Studio handlers:
// GET /runs/{id}/state (routes/state.ts, threads/history-view.ts runState), GET /runs/{id}/checkpoints/{checkpointId}
// (runCheckpoint), GET /runs/{id}/checkpoints?limit&before (historyPage), POST /runs/{id}/fork (fork/routes.ts).
// Values are plain words.
const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-state-token-0123456789abc";
const wordyKey = "fork-change-key-chosen-by-the-reader";
const checkpoint = (id: string, superstep: number, state: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  id, phase: "after_superstep", superstep, createdAt: `2026-01-01T00:00:0${superstep}Z`, completedNodeIds: ["draft"], scheduledNodeIds: [],
  matchedEdgeIds: [], nextNodeIds: ["review"], state, ...extra
});
const item = (cp: ReturnType<typeof checkpoint>) => ({ runId: "run-1", threadId: "thread-1", checkpoint: cp });
const runState = {
  runId: "run-1", threadId: "thread-1", status: "running", checkpointId: "cp-3", phase: "after_superstep", superstep: 3,
  values: { topic: "gardening tips", draft: "A long and wordy draft about tomatoes." }, next: ["review", "publish"], completed: ["draft"], output: null
};
const history = (rows: ReturnType<typeof checkpoint>[], before: string | null) => ({ order: "newest_first", items: rows.map(item), before });
const forked = { run: { id: "run-2", status: "running", threadId: "thread-1" }, plan: { kind: "fork", checkpointId: "cp-2", step: 2 } };
const refusal = (code: string, message: string, details: Record<string, unknown> = {}) => ({ error: { code, message, details } });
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
  const root = fileURLToPath(new URL("../../../.omega/runs-state/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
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
  const remote = (...args: string[]) => invoke([...args, "--server", url, "--token-file", tokenFile]);
  const profile = async () => {
    createProfile({ name: "active" }); setActiveProfile(process.env, "active");
    const file = join(profileHome(), "token"); await writeFile(file, token, { mode: 0o600 });
    setProfileConnection(process.env, "active", { studioServer: url, tokenFile: file }, captureProfileRequester());
  };
  return { dir, url, tokenFile, seen, invoke, remote, profile };
}
const refused = (r: { code: number; text: string; err: string }, what?: RegExp): void => {
  expect(r.code).toBe(2); expect(r.text).not.toContain("unknown runs action"); expect(r.err).not.toContain("Remote runs support list"); expect(r.err).toMatch(/^error: \S/);
  if (what !== undefined) expect(r.err).toMatch(what);
};

describe("omega runs state", () => {
  it("reads GET /studio/v1/runs/{runId}/state with the bearer and prints next, checkpoint and the values as indented JSON", async () => {
    const f = await fixture((_req, res) => json(res, 200, runState));
    const r = await f.remote("state", "run-1");
    expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toMatchObject({ method: "GET", path: "/studio/v1/runs/run-1/state" });
    expect(f.seen[0]!.headers.authorization).toBe(`Bearer ${token}`);
    expect(r.text).toMatch(/^checkpoint: cp-3$/m);
    expect(r.text).toMatch(/^next: review, publish$/m);
    expect(r.text).toContain(JSON.stringify(runState.values, null, 2));
  });
  it("with --checkpoint reads GET /runs/{runId}/checkpoints/{id} and prints that checkpoint's createdAt, next and values", async () => {
    const cp = checkpoint("cp-2", 2, { topic: "gardening tips" });
    const f = await fixture((_req, res) => json(res, 200, item(cp)));
    const r = await f.remote("state", "run-1", "--checkpoint", "cp-2");
    expect(r.code).toBe(0);
    expect(f.seen[0]).toMatchObject({ method: "GET", path: "/studio/v1/runs/run-1/checkpoints/cp-2" });
    expect(r.text).toMatch(/^checkpoint: cp-2$/m);
    expect(r.text).toMatch(/^createdAt: 2026-01-01T00:00:02Z$/m);
    expect(r.text).toMatch(/^next: review$/m);
    expect(r.text).toContain(JSON.stringify(cp.state, null, 2));
  });
  it("encodes a run id and a checkpoint id as single path segments", async () => {
    const f = await fixture((_req, res) => json(res, 200, item(checkpoint("a/b c", 1, {}))));
    const r = await f.remote("state", "run 1", "--checkpoint", "a/b c");
    expect(r.code).toBe(0);
    expect(f.seen[0]!.path).toBe("/studio/v1/runs/run%201/checkpoints/a%2Fb%20c");
  });
  it("--json prints the server's answer as one line, for the latest state and for a checkpoint", async () => {
    const cp = item(checkpoint("cp-2", 2, { topic: "gardening tips" }));
    const f = await fixture((req, res) => json(res, 200, (req.url ?? "").includes("/checkpoints/") ? cp : runState));
    const latest = await f.remote("state", "run-1", "--json");
    expect(latest.code).toBe(0);
    expect(latest.text.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(latest.text)).toEqual(runState);
    const named = await f.remote("state", "run-1", "--checkpoint", "cp-2", "--json");
    expect(JSON.parse(named.text)).toEqual(cp);
  });
  it("may use the active profile's connection", async () => {
    const f = await fixture((_req, res) => json(res, 200, runState));
    await f.profile();
    const r = await f.invoke(["state", "run-1"]);
    expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(1);
  });
  it("names a missing run on 404 not_found", async () => {
    const f = await fixture((_req, res) => json(res, 404, refusal("not_found", "Run run-1 not found")));
    const r = await f.remote("state", "run-1");
    expect(r.code).toBe(1);
    expect(r.err).toContain("No run run-1 on the server.");
  });
  it("names a missing checkpoint on 404 for --checkpoint", async () => {
    const f = await fixture((_req, res) => json(res, 404, refusal("not_found", "Run run-1 has no checkpoint cp-9", { runId: "run-1", checkpointId: "cp-9" })));
    const r = await f.remote("state", "run-1", "--checkpoint", "cp-9");
    expect(r.code).toBe(1);
    expect(r.err).toContain("No checkpoint cp-9 in run run-1");
  });
  it("maps another 4xx to one line and a 5xx to one line, never printing the bearer", async () => {
    const four = await fixture((_req, res) => json(res, 403, refusal("forbidden", "This token cannot read runs.")));
    const a = await four.remote("state", "run-1");
    expect(a.code).toBe(1); expect(a.err).toContain("403"); expect(a.err.trimEnd().split("\n")).toHaveLength(1);
    const five = await fixture((_req, res) => json(res, 503, refusal("storage_unavailable", `down ${token}`)));
    const b = await five.remote("state", "run-1");
    expect(b.code).toBe(1); expect(b.err.trimEnd().split("\n")).toHaveLength(1);
    expect(a.err + a.text + b.err + b.text).not.toContain(token);
  });
  it("masks the bearer token wherever the values repeat it, in text and in --json", async () => {
    const f = await fixture((_req, res) => json(res, 200, { ...runState, values: { note: `copied ${token} here` } }));
    for (const extra of [[], ["--json"]]) {
      const r = await f.remote("state", "run-1", ...extra);
      expect(r.code).toBe(0);
      expect(r.text).toContain("[redacted]");
      expect(r.text + r.err).not.toContain(token);
    }
  });
  it("strips control characters from the next lines", async () => {
    const f = await fixture((_req, res) => json(res, 200, { ...runState, next: ["review\u001b[31m", "ok‮"] }));
    const r = await f.remote("state", "run-1");
    expect(r.code).toBe(0);
    expect(r.text).not.toMatch(/[\u001b‮]/);
  });
  it("refuses an answer without a values field as invalid", async () => {
    const f = await fixture((_req, res) => json(res, 200, { runId: "run-1" }));
    const r = await f.remote("state", "run-1");
    expect(r.code).toBe(1);
    expect(r.err).toContain("Invalid state response.");
  });
  it("exits 2 for a missing run id, an extra argument, a repeated or empty --checkpoint, a bad --timeout and an unknown option", async () => {
    const f = await fixture((_req, res) => json(res, 200, runState));
    refused(await f.remote("state"), /needs <runId>/);
    refused(await f.remote("state", "run-1", "run-2"), /needs <runId>/);
    refused(await f.remote("state", "run-1", "--checkpoint", "a", "--checkpoint", "b"), /repeated/);
    refused(await f.remote("state", "run-1", "--checkpoint"), /Missing value for --checkpoint/);
    refused(await f.remote("state", "run-1", "--timeout", "0"), /--timeout/);
    refused(await f.remote("state", "run-1", "--limit", "5"), /Unknown or repeated option --limit/);
    expect(f.seen).toHaveLength(0);
  });
  it("sends --timeout to the request: a server that never answers ends with a one-line error", async () => {
    const f = await fixture(() => undefined);
    const r = await f.remote("state", "run-1", "--timeout", "1");
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^error: \S/);
  }, 10_000);
});

describe("omega runs checkpoints", () => {
  const rows = [checkpoint("cp-3", 3, { topic: "gardening tips", draft: "A long and wordy draft.", extra: 1 }, { nextNodeIds: ["publish"] }),
    checkpoint("cp-2", 2, { topic: "gardening tips", draft: "A long and wordy draft." }), checkpoint("cp-1", 1, { topic: "gardening tips" })];
  it("reads GET /runs/{runId}/checkpoints and prints one row per checkpoint, newest first, with step, createdAt, next and changed keys", async () => {
    const f = await fixture((_req, res) => json(res, 200, history(rows, null)));
    const r = await f.remote("checkpoints", "run-1");
    expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toMatchObject({ method: "GET", path: "/studio/v1/runs/run-1/checkpoints" });
    const lines = r.text.trimEnd().split("\n").filter((line) => line.includes("cp-"));
    expect(lines.map((line) => /cp-\d/.exec(line)![0])).toEqual(["cp-3", "cp-2", "cp-1"]);
    expect(lines[0]).toContain("2026-01-01T00:00:03Z");
    expect(lines[0]).toContain("publish");
    expect(lines[0]).toContain("extra");
    expect(lines[1]).toContain("draft");
    expect(lines[2]).toContain("topic");
  });
  it("sends --limit and --before as query parameters", async () => {
    const f = await fixture((_req, res) => json(res, 200, history(rows.slice(1), null)));
    const r = await f.remote("checkpoints", "run-1", "--limit", "2", "--before", "cp-3");
    expect(r.code).toBe(0);
    expect(f.seen[0]!.path).toBe("/studio/v1/runs/run-1/checkpoints?limit=2&before=cp-3");
  });
  it("says when more checkpoints exist, naming the --before to continue with", async () => {
    const f = await fixture((_req, res) => json(res, 200, history(rows.slice(0, 2), "cp-2")));
    const r = await f.remote("checkpoints", "run-1", "--limit", "2");
    expect(r.code).toBe(0);
    expect(r.text).toContain("--before cp-2");
  });
  it("--all follows the paging until it is exhausted", async () => {
    const f = await fixture((req, res) => {
      const before = new URL(req.url ?? "", "http://x").searchParams.get("before");
      json(res, 200, before === null ? history(rows.slice(0, 2), "cp-2") : history(rows.slice(2), null));
    });
    const r = await f.remote("checkpoints", "run-1", "--all", "--json");
    expect(r.code).toBe(0);
    expect(f.seen.map((s) => s.path)).toEqual(["/studio/v1/runs/run-1/checkpoints?limit=200", "/studio/v1/runs/run-1/checkpoints?limit=200&before=cp-2"]);
    const parsed = JSON.parse(r.text) as { items: { checkpoint: { id: string } }[]; before: string | null };
    expect(parsed.items.map((x) => x.checkpoint.id)).toEqual(["cp-3", "cp-2", "cp-1"]);
    expect(parsed.before).toBeNull();
  });
  it("--all with --limit uses it as the page size, so a run with large states can page smaller", async () => {
    const f = await fixture((_req, res) => json(res, 200, history(rows, null)));
    const r = await f.remote("checkpoints", "run-1", "--all", "--limit", "5");
    expect(r.code).toBe(0);
    expect(f.seen[0]!.path).toBe("/studio/v1/runs/run-1/checkpoints?limit=5");
  });
  it("--all may continue from a --before cursor", async () => {
    const f = await fixture((_req, res) => json(res, 200, history(rows.slice(2), null)));
    const r = await f.remote("checkpoints", "run-1", "--all", "--before", "cp-2");
    expect(r.code).toBe(0);
    expect(f.seen[0]!.path).toBe("/studio/v1/runs/run-1/checkpoints?limit=200&before=cp-2");
  });
  it("--all stops at 10000 rows, says so, and keeps the cursor", async () => {
    let n = 0;
    const f = await fixture((_req, res) => {
      const page = Array.from({ length: 200 }, () => { n += 1; return checkpoint(`cp-${n}`, n, { step: n }); });
      json(res, 200, history(page, `cp-${n}`));
    });
    const r = await f.remote("checkpoints", "run-1", "--all", "--json");
    expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(50);
    const parsed = JSON.parse(r.text) as { items: unknown[]; before: string | null };
    expect(parsed.items).toHaveLength(10_000);
    expect(parsed.before).toBe("cp-10000");
    expect(r.err).toContain("10000");
    const text = await f.remote("checkpoints", "run-1", "--all");
    expect(text.text + text.err).toContain("Stopped at 10000 checkpoints");
  }, 60_000);
  it("--json prints the server's page as one line", async () => {
    const page = history(rows, null);
    const f = await fixture((_req, res) => json(res, 200, page));
    const r = await f.remote("checkpoints", "run-1", "--json");
    expect(r.text.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(r.text)).toEqual(page);
  });
  it("says an empty history in words", async () => {
    const f = await fixture((_req, res) => json(res, 200, history([], null)));
    const r = await f.remote("checkpoints", "run-1");
    expect(r.code).toBe(0);
    expect(r.text).toContain("no checkpoints for run run-1");
  });
  it("cuts a long changed-key summary to one line", async () => {
    const wide = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`a_rather_long_channel_name_${i}`, i]));
    const f = await fixture((_req, res) => json(res, 200, history([checkpoint("cp-1", 1, wide)], null)));
    const r = await f.remote("checkpoints", "run-1");
    expect(r.code).toBe(0);
    expect(r.text.split("\n").find((line) => line.includes("cp-1"))!.length).toBeLessThan(600);
  });
  it("may use the active profile's connection", async () => {
    const f = await fixture((_req, res) => json(res, 200, history(rows, null)));
    await f.profile();
    expect((await f.invoke(["checkpoints", "run-1"])).code).toBe(0);
  });
  it("names a missing run on 404 and maps a 400 before to the server's message", async () => {
    const missing = await fixture((_req, res) => json(res, 404, refusal("not_found", "Run run-1 not found")));
    const a = await missing.remote("checkpoints", "run-1");
    expect(a.code).toBe(1); expect(a.err).toContain("No run run-1 on the server.");
    const bad = await fixture((_req, res) => json(res, 400, refusal("invalid_request", "before names no checkpoint in this history: cp-9")));
    const b = await bad.remote("checkpoints", "run-1", "--before", "cp-9");
    expect(b.code).toBe(1); expect(b.err).toContain("before names no checkpoint in this history: cp-9");
  });
  it("masks the bearer token in the table", async () => {
    const f = await fixture((_req, res) => json(res, 200, history([checkpoint("cp-1", 1, { [`k${token}`]: 1 })], null)));
    const r = await f.remote("checkpoints", "run-1");
    expect(r.code).toBe(0);
    expect(r.text).toContain("cp-1");
    expect(r.text + r.err).not.toContain(token);
  });
  it("exits 2 for a bad --limit and a missing run id", async () => {
    const f = await fixture((_req, res) => json(res, 200, history(rows, null)));
    for (const bad of ["0", "201", "abc", "1.5", "-1", ""]) refused(await f.remote("checkpoints", "run-1", "--limit", bad), /--limit/);
    refused(await f.remote("checkpoints"), /needs <runId>/);
    expect(f.seen).toHaveLength(0);
  });
});

describe("omega runs fork", () => {
  const url = "/studio/v1/runs/run-1/fork";
  it("POSTs {checkpointId} with Prefer: respond-async, an Idempotency-Key and the bearer, and prints the new run id and status", async () => {
    const f = await fixture((_req, res) => json(res, 202, forked));
    const r = await f.remote("fork", "run-1", "--checkpoint", "cp-2");
    expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toMatchObject({ method: "POST", path: url });
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ checkpointId: "cp-2" });
    expect(f.seen[0]!.headers.authorization).toBe(`Bearer ${token}`);
    expect(f.seen[0]!.headers.prefer).toBe("respond-async");
    expect(typeof f.seen[0]!.headers["idempotency-key"]).toBe("string");
    expect(r.text).toContain("forked run-2  running");
    expect(r.text).toContain("run-1");
    expect(r.text).toContain("cp-2");
  });
  it("with --input sends the JSON as the fork's patch (the handler's only edit field), inline or from @file", async () => {
    const patch = { state: [{ channel: "topic", update: "gardening tips" }] };
    const f = await fixture((_req, res) => json(res, 202, forked));
    const inline = await f.remote("fork", "run-1", "--checkpoint", "cp-2", "--input", JSON.stringify(patch));
    expect(inline.code).toBe(0);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ checkpointId: "cp-2", patch });
    const file = join(f.dir, "patch.json"); await writeFile(file, JSON.stringify(patch));
    const named = await f.remote("fork", "run-1", "--checkpoint", "cp-2", "--input", `@${file}`);
    expect(named.code).toBe(0);
    expect(JSON.parse(f.seen[1]!.body)).toEqual({ checkpointId: "cp-2", patch });
  });
  it("sends a given --idempotency-key as the header", async () => {
    const f = await fixture((_req, res) => json(res, 202, forked));
    await f.remote("fork", "run-1", "--checkpoint", "cp-2", "--idempotency-key", wordyKey);
    expect(f.seen[0]!.headers["idempotency-key"]).toBe(wordyKey);
  });
  it("accepts a 201 answer too", async () => {
    const f = await fixture((_req, res) => json(res, 201, forked));
    expect((await f.remote("fork", "run-1", "--checkpoint", "cp-2")).code).toBe(0);
  });
  it("--json prints the server's answer as one line", async () => {
    const f = await fixture((_req, res) => json(res, 202, forked));
    const r = await f.remote("fork", "run-1", "--checkpoint", "cp-2", "--json");
    expect(r.text.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(r.text)).toEqual(forked);
  });
  it("sends once and, when the answer is lost, prints the key and the exact repeat command", async () => {
    const f = await fixture((req) => { req.socket.destroy(); });
    const r = await f.remote("fork", "run-1", "--checkpoint", "cp-2");
    expect(r.code).toBe(1);
    expect(f.seen).toHaveLength(1);
    const sent = f.seen[0]!.headers["idempotency-key"] as string;
    expect(r.err).toContain("may have been applied");
    expect(r.err).toContain("omega runs list");
    expect(r.err).toContain("omega runs fork run-1 --checkpoint cp-2");
    expect(r.err).toContain(`--idempotency-key ${sent}`);
  });
  it("repeats a given --idempotency-key once in the repeat command", async () => {
    const f = await fixture((req) => { req.socket.destroy(); });
    const r = await f.remote("fork", "run-1", "--checkpoint", "cp-2", "--idempotency-key", wordyKey);
    expect(r.code).toBe(1);
    expect(r.err.split(`--idempotency-key ${wordyKey}`)).toHaveLength(2);
  });
  it("after a 5xx says the server released the key and never retries", async () => {
    const f = await fixture((_req, res) => json(res, 503, refusal("storage_unavailable", "Could not start the run", { retryable: true })));
    const r = await f.remote("fork", "run-1", "--checkpoint", "cp-2");
    expect(r.code).toBe(1);
    expect(f.seen).toHaveLength(1);
    expect(r.err).toContain("may have released the key");
    expect(r.err).not.toContain("so a repeat is a new request");
  });
  it("treats a 409 idempotency_conflict like any other refusal (the server answers 422)", async () => {
    const f = await fixture((_req, res) => json(res, 409, refusal("idempotency_conflict", "odd")));
    const r = await f.remote("fork", "run-1", "--checkpoint", "cp-2");
    expect(r.code).toBe(1);
    expect(r.err).not.toContain("could not record");
    expect(r.err).toContain("nothing was started");
  });
  it("prints no 'undefined' when the server omits the status", async () => {
    const f = await fixture((_req, res) => json(res, 200, { ...runState, status: undefined }));
    const r = await f.remote("state", "run-1");
    expect(r.text).not.toContain("undefined");
  });
  it("maps 404 to a missing run and a 422 checkpoint_not_found (the planner's answer) to a missing checkpoint", async () => {
    const run = await fixture((_req, res) => json(res, 404, refusal("not_found", "Run run-1 not found")));
    const a = await run.remote("fork", "run-1", "--checkpoint", "cp-2");
    expect(a.code).toBe(1); expect(a.err).toContain("No run run-1 on the server.");
    const cp = await fixture((_req, res) => json(res, 422, refusal("checkpoint_not_found", "The run has no such checkpoint", { checkpointId: "cp-2" })));
    const b = await cp.remote("fork", "run-1", "--checkpoint", "cp-2");
    expect(b.code).toBe(1); expect(b.err).toContain("No checkpoint cp-2 in run run-1");
  });
  it("maps 409 checkpoint_not_forkable to the server's message, and idempotency_in_flight to a wait-and-repeat", async () => {
    const no = await fixture((_req, res) => json(res, 409, refusal("checkpoint_not_forkable", "Can't fork from this checkpoint")));
    const a = await no.remote("fork", "run-1", "--checkpoint", "cp-2");
    expect(a.code).toBe(1); expect(a.err).toContain("Can't fork from this checkpoint"); expect(a.err).toContain("409");
    const busy = await fixture((_req, res) => json(res, 409, refusal("idempotency_in_flight", "still starting")));
    const b = await busy.remote("fork", "run-1", "--checkpoint", "cp-2");
    expect(b.code).toBe(1);
    expect(b.err).toContain("still being handled");
    expect(b.err).toContain("omega runs fork run-1 --checkpoint cp-2");
  });
  it("maps 422 idempotency_conflict to a new-key hint", async () => {
    const f = await fixture((_req, res) => json(res, 422, refusal("idempotency_conflict", "different request")));
    const r = await f.remote("fork", "run-1", "--checkpoint", "cp-2", "--idempotency-key", wordyKey);
    expect(r.code).toBe(1);
    expect(r.err).toContain("already used for a different request");
  });
  it("never prints the bearer, even when the server's answer repeats it", async () => {
    const f = await fixture((_req, res) => json(res, 202, { run: { id: "run-2", status: "running" }, plan: { note: token } }));
    const r = await f.remote("fork", "run-1", "--checkpoint", "cp-2", "--json");
    expect(r.code).toBe(0);
    expect(r.text).toContain("[redacted]");
    expect(r.text + r.err).not.toContain(token);
  });
  it("writes only with --server and --token-file or the environment pair, never with a profile", async () => {
    const f = await fixture((_req, res) => json(res, 202, forked));
    await f.profile();
    const r = await f.invoke(["fork", "run-1", "--checkpoint", "cp-2"]);
    refused(r, /profile/);
    expect(f.seen).toHaveLength(0);
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    const env = await f.invoke(["fork", "run-1", "--checkpoint", "cp-2"]);
    expect(env.code).toBe(0);
    expect(f.seen).toHaveLength(1);
  });
  it("exits 2 for a missing --checkpoint, a missing run id, a bad --input, a bad key and a repeated option", async () => {
    const f = await fixture((_req, res) => json(res, 202, forked));
    refused(await f.remote("fork", "run-1"), /--checkpoint/);
    refused(await f.remote("fork"), /needs <runId>/);
    refused(await f.remote("fork", "run-1", "--checkpoint", "cp-2", "--input", "not json"), /--input/);
    refused(await f.remote("fork", "run-1", "--checkpoint", "cp-2", "--input", "7"), /--input/);
    refused(await f.remote("fork", "run-1", "--checkpoint", "cp-2", "--input", '{"other":1}'), /--input/);
    refused(await f.remote("fork", "run-1", "--checkpoint", "cp-2", "--input", `@${join(f.dir, "missing.json")}`), /--input/);
    refused(await f.remote("fork", "run-1", "--checkpoint", "cp-2", "--idempotency-key", "bad key"), /idempotency/i);
    refused(await f.remote("fork", "run-1", "--checkpoint", "a", "--checkpoint", "b"), /repeated/);
    refused(await f.remote("fork", "run-1", "--checkpoint", "cp-2", "--limit", "5"), /Unknown or repeated option --limit/);
    expect(f.seen).toHaveLength(0);
  });
  it("refuses an answer with no new run id as invalid, saying the fork may have been applied", async () => {
    const f = await fixture((_req, res) => json(res, 202, { plan: {} }));
    const r = await f.remote("fork", "run-1", "--checkpoint", "cp-2");
    expect(r.code).toBe(1);
    expect(r.err).toContain("may have been applied");
  });
  it("--acknowledge-drift sends acknowledgeDrift: true in the fork body, and no switch sends none", async () => {
    const f = await fixture((_req, res) => json(res, 202, forked));
    const r = await f.remote("fork", "run-1", "--checkpoint", "cp-2", "--acknowledge-drift");
    expect(r.code).toBe(0);
    expect(f.seen).toHaveLength(1);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ checkpointId: "cp-2", acknowledgeDrift: true });
    await f.remote("fork", "run-1", "--checkpoint", "cp-2");
    expect(JSON.parse(f.seen[1]!.body)).toEqual({ checkpointId: "cp-2" });
  });
  it("on 409 drift_not_acknowledged prints the server's reason and a next line repeating the fork with --acknowledge-drift", async () => {
    const f = await fixture((_req, res) => json(res, 409, refusal("drift_not_acknowledged",
      "Node draft changed since this run: the new run would execute the current code. Confirm \"Run with the current code\" (acknowledgeDrift).", { checkpointId: "cp-2", nodeIds: ["draft"] })));
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    const r = await f.invoke(["fork", "run-1", "--checkpoint", "cp-2"]);
    expect(r.code).toBe(1);
    expect(f.seen).toHaveLength(1);
    const sent = f.seen[0]!.headers["idempotency-key"] as string;
    expect(r.err).toContain("HTTP 409, drift_not_acknowledged");
    expect(r.err).toContain("Node draft changed since this run");
    expect(r.err).toContain("nothing was started");
    expect(r.err.split("\n")).toContain(`next: to run the entry's current code, repeat it with --acknowledge-drift: omega runs fork run-1 --checkpoint cp-2 --acknowledge-drift --idempotency-key ${sent}`);
  });
  it("quotes a run id and a key that start with = in the repeat command (zsh expands a leading =)", async () => {
    const f = await fixture((req) => { req.socket.destroy(); });
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    const r = await f.invoke(["fork", "=run-1", "--checkpoint", "cp-2", "--idempotency-key", "=fork-key-1"]);
    expect(r.code).toBe(1);
    expect(f.seen).toHaveLength(1);
    expect(r.err.split("\n")).toContain("next: to apply it at most once, repeat it with the same key: omega runs fork '=run-1' --checkpoint cp-2 --idempotency-key '=fork-key-1'");
  });
  it("refuses --acknowledge-drift for state and checkpoints, sending nothing", async () => {
    const f = await fixture((_req, res) => json(res, 200, runState));
    refused(await f.remote("state", "run-1", "--acknowledge-drift"), /Unknown or repeated option --acknowledge-drift/);
    refused(await f.remote("checkpoints", "run-1", "--acknowledge-drift"), /Unknown or repeated option --acknowledge-drift/);
    expect(f.seen).toHaveLength(0);
  });
  it("quotes a run id, a checkpoint and an --input with a space or a ' in the exact repeat command after a lost answer", async () => {
    const f = await fixture((req) => { req.socket.destroy(); });
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    const r = await f.invoke(["fork", "run 1", "--checkpoint", "it's cp-2", "--input", '{"state":[]}']);
    expect(r.code).toBe(1);
    expect(f.seen).toHaveLength(1);
    const sent = f.seen[0]!.headers["idempotency-key"] as string;
    expect(r.err.split("\n")).toContain(`next: to apply it at most once, repeat it with the same key: omega runs fork 'run 1' --checkpoint 'it'\\''s cp-2' --input '{"state":[]}' --idempotency-key ${sent}`);
  });
  it("on 409 idempotency_in_flight prints the exact repeat command with the sent key", async () => {
    const f = await fixture((_req, res) => json(res, 409, refusal("idempotency_in_flight", "still starting")));
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    const r = await f.invoke(["fork", "run-1", "--checkpoint", "cp-2"]);
    expect(r.code).toBe(1);
    const sent = f.seen[0]!.headers["idempotency-key"] as string;
    expect(r.err.split("\n")).toContain(`next: wait a moment, then repeat it with the same key to get the first request's answer: omega runs fork run-1 --checkpoint cp-2 --idempotency-key ${sent}`);
  });
  it("after a 5xx prints the exact check-first repeat command with the sent key", async () => {
    const f = await fixture((_req, res) => json(res, 503, refusal("storage_unavailable", "Could not start the run", { retryable: true })));
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    const r = await f.invoke(["fork", "run-1", "--checkpoint", "cp-2"]);
    expect(r.code).toBe(1);
    expect(f.seen).toHaveLength(1);
    const sent = f.seen[0]!.headers["idempotency-key"] as string;
    expect(r.err.split("\n")).toContain("next: the server may have released the key with that error (it keeps it once the run has started), so check the run list first, "
      + `then repeat only if the fork is missing: omega runs fork run-1 --checkpoint cp-2 --idempotency-key ${sent}`);
  });
});

describe("omega runs state, checkpoints and fork: help and sources", () => {
  it("lists all three verbs in RUNS_COMMAND_USAGE", () => {
    const lines = RUNS_COMMAND_USAGE.join("\n");
    expect(lines).toContain("omega runs state <runId>");
    expect(lines).toContain("omega runs checkpoints <runId>");
    expect(lines).toContain("omega runs fork <runId> --checkpoint <id>");
  });
  it("documents every new option in the help option sources", () => {
    const wording: Record<string, RegExp> = { "--checkpoint": /runs state/, "--limit": /runs checkpoints/, "--before": /runs checkpoints/, "--all": /runs checkpoints/, "--input": /runs fork/ };
    for (const option of Object.keys(wording)) {
      const found = sourcesOf("runs", option);
      expect(found, option).toHaveLength(1);
      expect(found[0]!.authored ?? "", option).toMatch(wording[option]!);
    }
  });
  it("documents --acknowledge-drift in the fork usage line and the help option sources", () => {
    expect(RUNS_COMMAND_USAGE.join("\n")).toContain("omega runs fork <runId> --checkpoint <id> [--input <json|@file>] [--acknowledge-drift] [--idempotency-key <key>]");
    const found = sourcesOf("runs", "--acknowledge-drift");
    expect(found).toHaveLength(1);
    expect(found[0]!.authored ?? "").toMatch(/runs fork/);
    expect(found[0]!.authored ?? "").toMatch(/acknowledgeDrift/);
  });
  it("describes the verbs in the runs help paragraph", async () => {
    let text = "";
    await runsCommand(["--help"], { stdout: (chunk) => { text += chunk; } });
    expect(text).toMatch(/\nstate prints/);
    expect(text).toMatch(/\ncheckpoints lists/);
    expect(text).toMatch(/\nfork sends/);
  });
});
