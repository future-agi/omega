import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUNS_COMMAND_USAGE, runsCommand } from "./runs-command.js";
import { runsWatchCommand } from "./runs-watch.js";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { ownField } from "./own-fields.js";

// Synthetic fixtures only: a fake Studio server whose run list changes between polls, and an injected clock and sleep.
const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-runs-token-0123456789";
const T0 = Date.parse("2026-11-02T10:00:00Z");

interface Spec { readonly id: string; readonly entry?: string; readonly status: string; readonly n?: number; readonly updatedAt?: string }
/** One poll's answer: a run list, or `fail` for a dropped connection. */
type Poll = readonly Spec[] | "fail";
const iso = (n: number) => new Date(Date.parse("2026-11-02T09:00:00Z") + n * 1000).toISOString();
function rowOf(spec: Spec) {
  const n = spec.n ?? 0;
  return { id: spec.id, workflowId: "workflow", traceId: "trace", status: spec.status, createdAt: iso(n), updatedAt: spec.updatedAt ?? iso(n),
    lastCheckpointId: null, threadId: null, entryId: spec.entry ?? `entry-${spec.id.slice(-1)}` };
}
const A = (status: string, extra: Partial<Spec> = {}): Spec => ({ id: "run-a", status, n: 1, ...extra });
const B = (status: string, extra: Partial<Spec> = {}): Spec => ({ id: "run-b", status, n: 2, ...extra });
const C = (status: string, extra: Partial<Spec> = {}): Spec => ({ id: "run-c", status, n: 3, ...extra });

afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

interface FixtureOptions {
  readonly totals?: Record<string, { wallMs: number; tokens: number; usd: number | null }>;
  /** A failed run's error as the server sends it: on the run's last failed step; the run itself has no `error`. */
  readonly errors?: Record<string, string>;
  /** A thread-state failure's error as the server sends it: the run's own `error` object { code, message }, and no failed step. */
  readonly stateErrors?: Record<string, string>;
  /** A run's `output` as the server sends it (default null): a workflow-level failure's reason is its `{ error: <string> }`. */
  readonly outputs?: Record<string, unknown>;
  /** What GET /studio/v1/runs/<id> answers: the run in this state, or this HTTP error code (default: the run, failed). */
  readonly detail?: (id: string) => string | number;
  /** Sees every request path first; returning true leaves that request unanswered. */
  readonly onRequest?: (path: string) => boolean;
}
const stepOf = (nodeId: string, state: string, error?: string) => ({ nodeId, kind: "agent", status: state, superstep: 1, startedAt: iso(0), endedAt: iso(1),
  input: null, ...(error === undefined ? {} : { error }) });

async function fixture(polls: readonly Poll[], options: FixtureOptions = {}) {
  const root = fileURLToPath(new URL("../../../.omega/runs-watch/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const seen: { method: string; url: string }[] = [];
  let listCalls = 0;
  const totalsOf = (id: string) => options.totals !== undefined && Object.hasOwn(options.totals, id) ? ownField(options.totals, id)!
    : { wallMs: 12300, tokens: 1204, usd: 0.0031 };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    seen.push({ method: req.method ?? "", url: `${url.pathname}${url.search}` });
    if (options.onRequest !== undefined && options.onRequest(url.pathname)) return;
    const send = (body: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    const totals = /^\/studio\/v1\/runs\/([^/]+)\/totals$/.exec(url.pathname), one = /^\/studio\/v1\/runs\/([^/]+)$/.exec(url.pathname);
    if (url.pathname === "/studio/v1/runs") {
      const offset = Number(url.searchParams.get("offset") ?? 0), limit = Number(url.searchParams.get("limit") ?? 1000);
      if (offset === 0) listCalls += 1;
      const poll = polls[Math.min(listCalls - 1, polls.length - 1)]!;
      if (poll === "fail") { req.socket.destroy(); return; }
      const all = poll.map(rowOf), runs = all.slice(offset, offset + limit);
      const statuses = url.searchParams.get("status")?.split(",");
      void statuses;
      send({ runs, total: all.length, nextOffset: offset + runs.length < all.length ? offset + runs.length : null });
    } else if (totals !== null) {
      const id = decodeURIComponent(totals[1]!), t = totalsOf(id);
      send({ runId: id, status: "succeeded", live: false, startedAt: iso(0), endedAt: iso(1), wallMs: t.wallMs, agentMs: 1, humanWaitMs: 0, idleMs: 0, waits: 0,
        modelCalls: 1, toolCalls: 0, models: ["m"], tokens: { input: 1, output: 1, reasoning: 0, total: t.tokens, reportedCalls: 1 },
        cost: { usd: t.usd, pricedCalls: 1, unpriced: [] }, steps: [] });
    } else if (one !== null) {
      const id = decodeURIComponent(one[1]!), answer = options.detail === undefined ? "failed" : options.detail(id);
      if (typeof answer === "number") {
        res.writeHead(answer, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: answer === 404 ? "not_found" : "internal_error", message: `run ${id}` } })); return;
      }
      const message = options.errors !== undefined && Object.hasOwn(options.errors, id) ? ownField(options.errors, id)! : undefined;
      const stateError = options.stateErrors !== undefined && Object.hasOwn(options.stateErrors, id) ? ownField(options.stateErrors, id)! : undefined;
      const steps = message === undefined ? [] : [stepOf("plan", "succeeded"), stepOf("write", "failed", message)];
      const output = options.outputs !== undefined && Object.hasOwn(options.outputs, id) ? ownField(options.outputs, id) : null;
      send({ ...rowOf({ id, status: answer }), startedAt: iso(0), endedAt: iso(1), output, supersteps: steps.length, steps, checkpoints: [],
        ...(stateError === undefined ? {} : { error: { code: "thread_state_unavailable", message: stateError } }) });
    } else { res.writeHead(404); res.end("{}"); }
  });
  servers.push(server);
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); done(); }); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { dir, tokenFile, url, seen, listCalls: () => listCalls };
}

/** Runs the command under a fake clock: sleeping only advances it. */
async function watch(f: Awaited<ReturnType<typeof fixture>>, args: readonly string[], extra: { signal?: AbortSignal; maxRuns?: number; onSleep?: (count: number) => void; connect?: boolean } = {}) {
  let out = "", err = "", now = T0; const sleeps: number[] = [];
  const io = { stdout: (text: string) => { out += text; }, stderr: (text: string) => { err += text; }, ...(extra.signal === undefined ? {} : { signal: extra.signal }) };
  const code = await runsWatchCommand([...args, ...(extra.connect === false ? [] : ["--server", f.url, "--token-file", f.tokenFile])], io, {
    now: () => now,
    sleep: async (ms) => { sleeps.push(ms); now += ms; extra.onSleep?.(sleeps.length); },
    ...(extra.maxRuns === undefined ? {} : { maxRuns: extra.maxRuns })
  });
  const lines = out.split("\n").filter(Boolean);
  return { code, out, err, lines, sleeps, requests: f.seen };
}
const lists = (r: { requests: { url: string }[] }) => r.requests.filter((q) => /^\/studio\/v1\/runs(\?|$)/.test(q.url));
const totalsFor = (r: { requests: { url: string }[] }, id: string) => r.requests.filter((q) => q.url === `/studio/v1/runs/${id}/totals`).length;
/** GET /studio/v1/runs/<id> reads: of one run, or of every run. */
const details = (r: { requests: { url: string }[] }, id?: string) => r.requests.filter((q) => q.url.startsWith("/studio/v1/runs/") && !q.url.endsWith("/totals")
  && (id === undefined || q.url === `/studio/v1/runs/${id}`)).length;

describe("runs watch: change events", () => {
  it("prints one line for a new run", async () => {
    const f = await fixture([[A("queued")]]);
    const r = await watch(f, ["--until", "4"]);
    expect(r.lines).toContain("+ 10:00:00 run-a entry-a queued");
    expect(r.lines.filter((l) => l.startsWith("+ "))).toHaveLength(1);
    expect(r.code).toBe(0);
  });

  it("prints a status change with duration, tokens and cost from the run's totals", async () => {
    const f = await fixture([[A("running")], [A("running")], [A("succeeded")]]);
    const r = await watch(f, ["--until", "6"]);
    expect(r.lines).toContain("+ 10:00:00 run-a entry-a running");
    expect(r.lines).toContain("~ 10:00:04 run-a entry-a running → succeeded (12.3 s, 1,204 tok, $0.0031)");
  });

  it("prints a failure with the run's error, cut by the display helper", async () => {
    const f = await fixture([[B("running")], [B("failed")]], { errors: { "run-b": "boom: bad input" } });
    const r = await watch(f, ["--until", "4"]);
    expect(r.lines).toContain("! 10:00:02 run-b entry-b failed: boom: bad input");
    const long = await fixture([[B("running")], [B("failed")]], { errors: { "run-b": "x".repeat(5000) } });
    const cut = await watch(long, ["--until", "4"]);
    const failed = cut.lines.find((l) => l.startsWith("! "))!;
    expect(failed.length).toBeLessThan(600);
  });

  it("prints a stall once when updatedAt does not advance for --stall-after seconds", async () => {
    const f = await fixture([[C("running", { updatedAt: iso(0) })]]);
    const r = await watch(f, ["--stall-after", "5", "--until", "12"]);
    expect(r.lines.filter((l) => l.startsWith("? "))).toEqual(["? 10:00:06 run-c entry-c stalled: running for 6 s with no progress"]);
    const none = await watch(await fixture([[C("running", { updatedAt: iso(0) })]]), ["--until", "12"]);
    expect(none.lines.some((l) => l.startsWith("? "))).toBe(false);
  });

  it("does not call a run stalled while its updatedAt advances", async () => {
    const f = await fixture([[C("running", { updatedAt: iso(0) })], [C("running", { updatedAt: iso(3) })], [C("running", { updatedAt: iso(5) })], [C("running", { updatedAt: iso(8) })]]);
    const r = await watch(f, ["--stall-after", "5", "--until", "6"]);
    expect(r.lines).toContain("+ 10:00:00 run-c entry-c running");
    expect(r.lines.some((l) => l.startsWith("? "))).toBe(false);
  });

  it("reads totals once per run that finished, not per poll", async () => {
    const f = await fixture([[A("running"), B("running")], [A("succeeded"), B("running")], [A("succeeded"), B("running")], [A("succeeded"), B("running")]]);
    const r = await watch(f, ["--until", "8"]);
    expect(totalsFor(r, "run-a")).toBe(1);
    expect(totalsFor(r, "run-b")).toBe(0);
  });

  it("filters by --agent on the entry id, client side", async () => {
    const f = await fixture([[A("running", { entry: "alpha" }), B("running", { entry: "beta" })]]);
    const r = await watch(f, ["--agent", "beta", "--once"]);
    expect(r.out).toContain("run-b");
    expect(r.out).not.toContain("run-a");
    expect(lists(r).every((q) => !q.url.includes("agent"))).toBe(true);
  });

  it("sends --status values as the server's comma list", async () => {
    const f = await fixture([[A("running")]]);
    const r = await watch(f, ["--status", "running", "--status", "failed,cancelled", "--once"]);
    expect(lists(r)[0]!.url).toContain("status=running%2Cfailed%2Ccancelled");
  });

  it("reads every page of the list, 1000 rows at a time", async () => {
    const rows = Array.from({ length: 1200 }, (_, i) => ({ id: `run-${i}`, status: "running", n: i, entry: "e" }));
    const f = await fixture([rows]);
    const r = await watch(f, ["--once"]);
    expect(r.lines.filter((l) => l.startsWith("+ "))).toHaveLength(1200);
    expect(lists(r).map((q) => q.url).join(" ")).toContain("offset=1000");
  });

  it("only reads: every request is a GET", async () => {
    const f = await fixture([[A("running")], [A("succeeded")]]);
    const r = await watch(f, ["--until", "4"]);
    expect(r.requests.length).toBeGreaterThan(1);
    expect(r.requests.every((q) => q.method === "GET")).toBe(true);
  });
});

describe("runs watch: ending", () => {
  const scenario = [[A("running"), B("running"), C("running", { updatedAt: iso(0) })], [A("succeeded"), B("failed"), C("running", { updatedAt: iso(0) })]] as const;
  const totals = { "run-a": { wallMs: 12300, tokens: 1204, usd: 0.0031 }, "run-b": { wallMs: 500, tokens: 10, usd: 0.001 } };

  it("--once prints the current set, polls once and exits 0", async () => {
    const f = await fixture([[A("running"), B("failed")]]);
    const r = await watch(f, ["--once"]);
    expect(r.code).toBe(0);
    expect(lists(r)).toHaveLength(1);
    expect(r.sleeps).toEqual([]);
    expect(r.lines.filter((l) => l.startsWith("+ "))).toHaveLength(2);
  });

  it("--until watches that long, then prints a summary of counts and total cost", async () => {
    const f = await fixture([...scenario], { totals });
    const r = await watch(f, ["--until", "6"]);
    expect(r.code).toBe(0);
    expect(r.lines.at(-1)).toBe("summary: 3 runs: 1 failed, 1 running, 1 succeeded; total cost $0.0041");
    expect(r.sleeps.reduce((a, b) => a + b, 0)).toBe(6000);
  });

  it("--fail-on is the CI gate: exit 1 when a watched run ended in a named state", async () => {
    const failed = await watch(await fixture([...scenario], { totals }), ["--until", "6", "--fail-on", "failed"]);
    expect(failed.code).toBe(1);
    const other = await watch(await fixture([...scenario], { totals }), ["--until", "6", "--fail-on", "cancelled"]);
    expect(other.code).toBe(0);
    const stalled = await watch(await fixture([[C("running", { updatedAt: iso(0) })]]), ["--until", "10", "--stall-after", "5", "--fail-on", "stalled"]);
    expect(stalled.code).toBe(1);
    const plain = await watch(await fixture([...scenario], { totals }), ["--until", "6"]);
    expect(plain.code).toBe(0);
  });

  it("--fail-on ignores runs that had already finished when the watch began, except with --once", async () => {
    const old = [[A("failed"), B("running")], [A("failed"), B("running")]] as const;
    const watching = await watch(await fixture([...old]), ["--until", "4", "--fail-on", "failed"]);
    expect(watching.code).toBe(0);
    const once = await watch(await fixture([...old]), ["--once", "--fail-on", "failed"]);
    expect(once.code).toBe(1);
  });

  it("--json prints one object per change event, then a summary", async () => {
    const f = await fixture([...scenario], { totals, errors: { "run-b": "boom" } });
    const r = await watch(f, ["--until", "4", "--json", "--stall-after", "3"]);
    const events = r.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events.map((e) => e.event)).toEqual(["new", "new", "new", "status", "failed", "stalled", "summary"]);
    const status = events.find((e) => e.event === "status")!;
    expect(status).toMatchObject({ runId: "run-a", entry: "entry-a", status: "succeeded", durationMs: 12300, tokens: 1204, costUsd: 0.0031 });
    expect(typeof status.at).toBe("string");
    expect(events.find((e) => e.event === "failed")).toMatchObject({ runId: "run-b", status: "failed", error: "boom" });
    expect(events.find((e) => e.event === "stalled")).toMatchObject({ runId: "run-c", status: "running" });
    expect(events.at(-1)).toMatchObject({ event: "summary", runs: 3, counts: { failed: 1, running: 1, succeeded: 1 }, costUsd: 0.0041 });
  });

  it("Ctrl-C (an abort signal) prints the summary and exits 130", async () => {
    const controller = new AbortController();
    const f = await fixture([[A("running")]]);
    const r = await watch(f, [], { signal: controller.signal, onSleep: (count) => { if (count === 2) controller.abort(); } });
    expect(r.code).toBe(130);
    expect(r.lines.at(-1)).toMatch(/^summary: 1 run: 1 running; total cost \$0\.0000$/);
  });
});

describe("runs watch: outages", () => {
  it("backs off 2, 4, 8 s up to 30, with one outage line and one recovery line", async () => {
    const f = await fixture([[A("running")], "fail", "fail", "fail", "fail", "fail", "fail", "fail", [A("running")]]);
    const r = await watch(f, ["--until", "400", "--timeout", "600"]);
    expect(r.sleeps.slice(0, 9)).toEqual([2000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 2000]);
    expect(r.err.split("\n").filter((l) => /unreachable/.test(l))).toHaveLength(1);
    expect(r.err.split("\n").filter((l) => /reachable again/.test(l))).toHaveLength(1);
    expect(r.code).toBe(0);
  });

  it("exits 1 once the server has been unreachable for --timeout", async () => {
    const f = await fixture([[A("running")], "fail"]);
    const r = await watch(f, ["--until", "400", "--timeout", "10"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/unreachable for \d+ s/);
    expect(r.err.split("\n").filter((l) => /^outage|unreachable; retrying/.test(l))).toHaveLength(1);
    expect(r.lines.at(-1)).toMatch(/^summary: 1 run: 1 running/);
  });

  it("does not retry an answer the server gave on purpose (HTTP 4xx)", async () => {
    const f = await fixture([[A("running")]]);
    f.seen.length = 0;
    const r = await watch({ ...f, url: `${f.url}/nowhere` }, ["--until", "10"]);
    expect(r.code).toBe(1);
    expect(r.sleeps).toEqual([]);
  });
});

describe("runs watch: bound and secrets", () => {
  it("holds at most maxRuns runs, dropping the oldest finished first, and names it once", async () => {
    const mk = (n: number): Spec => ({ id: `run-${n}`, status: "succeeded", n, entry: "e" });
    const f = await fixture([[mk(3), mk(2), mk(1)], [mk(4), mk(3), mk(2)], [mk(5), mk(4), mk(3)]]);
    const r = await watch(f, ["--until", "4"], { maxRuns: 3 });
    expect(r.err.split("\n").filter((l) => /holds at most 3 runs/.test(l))).toHaveLength(1);
    expect(r.lines.filter((l) => l.startsWith("+ "))).toHaveLength(5);
    expect(r.lines.at(-1)).toMatch(/^summary: 5 runs: 5 succeeded;/);
  });

  it("never prints the bearer, in text or JSON, whatever the server echoes", async () => {
    const entry = `x-${token}`;
    const f = await fixture([[B("running", { entry })], [B("failed", { entry })]], { errors: { "run-b": `denied ${token}` } });
    for (const extra of [[], ["--json"]]) {
      const r = await watch(f, ["--until", "4", ...extra]);
      expect(r.out + r.err).not.toContain(token);
      expect(r.out).toContain("[redacted]");
    }
  });

  it("works from the active profile's connection", async () => {
    const f = await fixture([[A("running")]]);
    createProfile({ name: "active" }); setActiveProfile(process.env, "active");
    const file = join(profileHome(), "token"); await writeFile(file, token, { mode: 0o600 });
    setProfileConnection(process.env, "active", { studioServer: f.url, tokenFile: file }, captureProfileRequester());
    const r = await watch(f, ["--once"], { connect: false });
    expect(r.code).toBe(0);
    expect(r.out).toContain("run-a");
  });
});

describe("runs watch: usage errors exit 2", () => {
  it.each([
    [["--interval", "0"], /--interval/],
    [["--interval", "61"], /--interval/],
    [["--interval", "abc"], /--interval/],
    [["--interval", "1.5"], /--interval/],
    [["--once", "--until", "5"], /--once.*--until|--until.*--once/],
    [["--until", "0"], /--until/],
    [["--fail-on", "bogus"], /--fail-on/],
    [["--status", "nope"], /--status/],
    [["--stall-after", "0"], /--stall-after/],
    [["--timeout", "0"], /--timeout/],
    [["--bogus"], /--bogus/],
    [["--interval"], /--interval/]
  ])("%j", async (args, message) => {
    const f = await fixture([[A("running")]]);
    const r = await watch(f, args);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(message);
    expect(r.requests).toEqual([]);
  });

  it("refuses --project: the server's run list has no such filter", async () => {
    const f = await fixture([[A("running")]]);
    const r = await watch(f, ["--project", "p1"]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--project.*no project filter/);
    expect(r.requests).toEqual([]);
  });

  it("needs a complete connection", async () => {
    const f = await fixture([[A("running")]]);
    const r = await watch(f, ["--once"], { connect: false });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--server and --token-file/);
  });
});

describe("runs watch through omega runs", () => {
  it("is listed in the runs usage and dispatches from runsCommand", async () => {
    expect(RUNS_COMMAND_USAGE.some((l) => l.startsWith("omega runs watch "))).toBe(true);
    const f = await fixture([[A("running")]]);
    let out = "";
    const code = await runsCommand(["watch", "--once", "--server", f.url, "--token-file", f.tokenFile], { stdout: (t) => { out += t; }, stderr: () => undefined });
    expect(code).toBe(0);
    expect(out).toContain("+ ");
    expect(out).toContain("run-a");
  });

  it("help describes the CI gate", async () => {
    let out = "";
    expect(await runsCommand(["watch", "--help"], { stdout: (t) => { out += t; } })).toBe(0);
    expect(out).toMatch(/--fail-on/);
  });
});

describe("runs watch: review repairs", () => {
  it("redacts the bearer before cutting a long error, so no prefix of it survives the cut", async () => {
    const f = await fixture([[B("running")], [B("failed")]], { errors: { "run-b": `${"x".repeat(190)}${token}` } });
    const r = await watch(f, ["--until", "4"]);
    expect(r.out).toContain("! 10:00:02 run-b entry-b failed:");
    expect(r.out).not.toContain("fixture-r");
  });

  it("follows a run that left a --status filtered list, instead of keeping it running and stalled forever", async () => {
    const f = await fixture([[C("running", { updatedAt: iso(0) })], [C("running", { updatedAt: iso(0) })], [C("running", { updatedAt: iso(0) })], []]);
    const r = await watch(f, ["--status", "running", "--stall-after", "3", "--until", "10", "--fail-on", "stalled"]);
    expect(r.lines.some((l) => l.startsWith("? "))).toBe(true);
    expect(r.lines.some((l) => l.startsWith("! ") && l.includes("run-c"))).toBe(true);
    expect(r.lines.at(-1)).toMatch(/^summary: 1 run: 1 failed;/);
    expect(r.code).toBe(0);
  });

  it("does not announce or count a run again once it was dropped from the view", async () => {
    const mk = (n: number): Spec => ({ id: `run-${n}`, status: "succeeded", n, entry: "e" });
    const same = [mk(3), mk(2), mk(1)];
    const f = await fixture([same, same, same]);
    const r = await watch(f, ["--until", "4"], { maxRuns: 2 });
    expect(r.lines.filter((l) => l.startsWith("+ "))).toHaveLength(3);
    expect(r.lines.at(-1)).toMatch(/^summary: 3 runs: 3 succeeded;/);
  });

  it("names the 10000-run list cap once, not on every poll", async () => {
    const rows = Array.from({ length: 10001 }, (_, i) => ({ id: `run-${i}`, status: "running", n: i, entry: "e" }));
    const f = await fixture([rows]);
    const r = await watch(f, ["--until", "4"], { maxRuns: 20000 });
    expect(r.err.split("\n").filter((l) => /more than 10000 runs/.test(l))).toHaveLength(1);
  }, 60000);

  it("does not treat a bug in its own output path as an outage", async () => {
    const f = await fixture([[A("running")]]);
    const sleeps: number[] = []; let err = "";
    const code = await runsWatchCommand(["--until", "20", "--server", f.url, "--token-file", f.tokenFile], {
      stdout: () => { throw new TypeError("sink broke"); }, stderr: (t) => { err += t; }
    }, { now: () => T0, sleep: async (ms) => { sleeps.push(ms); } });
    expect(code).toBe(1);
    expect(sleeps).toEqual([]);
    expect(err).not.toMatch(/unreachable/);
  });
});

describe("runs watch: finished, failed, gone and unfollowed runs", () => {
  it("costs and counts a run first seen already finished after the first poll", async () => {
    const f = await fixture([[A("running")], [A("running"), B("failed")]], { errors: { "run-b": "boom" } });
    const r = await watch(f, ["--fail-on", "failed", "--until", "4"]);
    expect(r.code).toBe(1);
    expect(totalsFor(r, "run-b")).toBe(1);
    expect(r.lines).toContain("! 10:00:02 run-b entry-b failed: boom");
    expect(r.lines.at(-1)).toBe("summary: 2 runs: 1 failed, 1 running; total cost $0.0031");
  });

  it("puts a run first seen already failed's totals on its failed event alone, so a sum over events counts them once", async () => {
    const totals = { "run-b": { wallMs: 500, tokens: 10, usd: 0.001 } };
    const f = await fixture([[A("running")], [A("running"), B("failed")]], { totals, errors: { "run-b": "boom" } });
    const r = await watch(f, ["--until", "4", "--json"]);
    const events = r.lines.map((l) => JSON.parse(l) as Record<string, unknown>), changes = events.filter((e) => e.event !== "summary");
    const sum = changes.reduce((total, e) => total + (typeof e.costUsd === "number" ? e.costUsd : 0), 0);
    expect(sum).toBe(0.001);
    const created = changes.filter((e) => e.event === "new" && e.runId === "run-b"), failed = changes.filter((e) => e.event === "failed" && e.runId === "run-b");
    expect(created).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(Object.hasOwn(created[0]!, "costUsd")).toBe(false);
    expect(Object.hasOwn(created[0]!, "tokens")).toBe(false);
    expect(Object.hasOwn(created[0]!, "durationMs")).toBe(false);
    expect(failed[0]).toMatchObject({ runId: "run-b", status: "failed", durationMs: 500, tokens: 10, costUsd: 0.001, error: "boom" });
    expect(events.at(-1)).toMatchObject({ event: "summary", runs: 2, costUsd: 0.001 });
    const text = await watch(await fixture([[A("running")], [A("running"), B("failed")]], { totals, errors: { "run-b": "boom" } }), ["--until", "4"]);
    expect(text.lines).toContain("+ 10:00:02 run-b entry-b failed");
    expect(text.lines).toContain("! 10:00:02 run-b entry-b failed: boom");
    expect(text.lines.at(-1)).toBe("summary: 2 runs: 1 failed, 1 running; total cost $0.0010");
  });

  it("takes the first list it read, not the first attempt, as the runs already finished", async () => {
    const f = await fixture(["fail", [B("failed")]]);
    const r = await watch(f, ["--fail-on", "failed", "--until", "6"]);
    expect(r.code).toBe(0);
    expect(totalsFor(r, "run-b")).toBe(0);
  });

  it("reads a failed run's error from its last failed step, as the server sends it", async () => {
    const f = await fixture([[B("running")], [B("failed")]], { errors: { "run-b": "write: bad input" } });
    const r = await watch(f, ["--until", "4"]);
    expect(r.lines).toContain("! 10:00:02 run-b entry-b failed: write: bad input");
    const json = await watch(await fixture([[B("running")], [B("failed")]], { errors: { "run-b": "write: bad input" } }), ["--until", "4", "--json"]);
    const events = json.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events.find((e) => e.event === "failed")).toMatchObject({ runId: "run-b", error: "write: bad input" });
  });

  it("falls back to the run's own error object on a thread-state failure, and names no error when there is none", async () => {
    const f = await fixture([[B("running")], [B("failed")]], { stateErrors: { "run-b": "thread state could not be read" } });
    const r = await watch(f, ["--until", "4"]);
    expect(r.lines).toContain("! 10:00:02 run-b entry-b failed: thread state could not be read");
    const none = await watch(await fixture([[B("running")], [B("failed")]]), ["--until", "4"]);
    expect(none.lines).toContain("! 10:00:02 run-b entry-b failed");
  });

  // A workflow-level failure, thrown outside any step, has neither: its reason is the run's `output: { error: <string> }`.
  const workflowFailure = "synthetic workflow failure text: the pretend graph stopped between its steps without a node to blame";
  it("reads a workflow-level failure's reason from the run's output.error, on its failed line and its failed event", async () => {
    const f = await fixture([[B("running")], [B("failed")]], { outputs: { "run-b": { error: workflowFailure } } });
    const r = await watch(f, ["--until", "4"]);
    expect(r.lines).toContain(`! 10:00:02 run-b entry-b failed: ${workflowFailure}`);
    const json = await watch(await fixture([[B("running")], [B("failed")]], { outputs: { "run-b": { error: workflowFailure } } }), ["--until", "4", "--json"]);
    const events = json.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events.find((e) => e.event === "failed")).toMatchObject({ runId: "run-b", status: "failed", error: workflowFailure });
    const long = await watch(await fixture([[B("running")], [B("failed")]], { outputs: { "run-b": { error: `${"x".repeat(190)}${token}` } } }), ["--until", "4"]);
    const failed = long.lines.find((l) => l.startsWith("! "))!;
    expect(failed.startsWith("! 10:00:02 run-b entry-b failed: xxxx")).toBe(true);
    expect(failed.length).toBeLessThan(600); expect(long.out).not.toContain("fixture-r");
  });

  it("keeps a failed step's error, then the run's own error, ahead of output.error, and ignores one that is not a string", async () => {
    const step = "write: synthetic step failure text that outranks every other reason", state = "synthetic thread state could not be read back";
    const all = await watch(await fixture([[B("running")], [B("failed")]],
      { errors: { "run-b": step }, stateErrors: { "run-b": state }, outputs: { "run-b": { error: workflowFailure } } }), ["--until", "4"]);
    expect(all.lines).toContain(`! 10:00:02 run-b entry-b failed: ${step}`);
    const noStep = await watch(await fixture([[B("running")], [B("failed")]],
      { stateErrors: { "run-b": state }, outputs: { "run-b": { error: workflowFailure } } }), ["--until", "4"]);
    expect(noStep.lines).toContain(`! 10:00:02 run-b entry-b failed: ${state}`);
    const only = await watch(await fixture([[B("running")], [B("failed")]], { outputs: { "run-b": { error: workflowFailure } } }), ["--until", "4"]);
    expect(only.lines).toContain(`! 10:00:02 run-b entry-b failed: ${workflowFailure}`);
    for (const odd of [{ message: "a synthetic nested workflow failure object, not a reason string" }, 42]) {
      const r = await watch(await fixture([[B("running")], [B("failed")]], { outputs: { "run-b": { error: odd } } }), ["--until", "4"]);
      expect(r.lines).toContain("! 10:00:02 run-b entry-b failed"); expect(r.code).toBe(0);
    }
    const done = await watch(await fixture([[B("running")], [B("succeeded")]], { outputs: { "run-b": { error: workflowFailure } }, detail: () => "succeeded" }), ["--until", "4"]);
    expect(done.lines.some((l) => l.startsWith("! "))).toBe(false); expect(done.out).not.toContain(workflowFailure);
  });

  it("reports a followed run that answers 404 as gone, and counts it as cancelled", async () => {
    const f = await fixture([[A("running")], []], { detail: () => 404 });
    const r = await watch(f, ["--until", "4", "--fail-on", "cancelled"]);
    expect(r.lines).toContain("! 10:00:02 run-a gone from the server (rolled back or deleted)");
    expect(r.lines.at(-1)).toBe("summary: 1 run: 1 cancelled; total cost $0.0000");
    expect(r.code).toBe(1);
    expect(details(r, "run-a")).toBe(1);
    const json = await watch(await fixture([[A("running")], []], { detail: () => 404 }), ["--until", "4", "--json"]);
    const events = json.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events.find((e) => e.event === "status")).toMatchObject({ runId: "run-a", entry: "entry-a", status: "cancelled", gone: true });
    expect(events.at(-1)).toMatchObject({ event: "summary", runs: 1, counts: { cancelled: 1 } });
  });

  it("reads at most 20 runs missing from the list per poll, the least recently read first", async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ id: `run-${i}`, status: "running", n: i, entry: "e" }));
    const two = await watch(await fixture([many, []], { detail: () => "paused" }), ["--until", "2"]);
    expect(details(two)).toBe(20);
    const four = await watch(await fixture([many, []], { detail: () => "paused" }), ["--until", "6"]);
    expect(details(four)).toBe(25);
    expect(many.every((run) => details(four, run.id) === 1)).toBe(true);
  });

  it("stops following a run seen outside the list in an unfinished state, and names it once", async () => {
    const f = await fixture([[A("running")], []], { detail: () => "paused" });
    const r = await watch(f, ["--status", "running", "--until", "8"]);
    expect(details(r, "run-a")).toBe(1);
    expect(r.lines).toContain("~ 10:00:02 run-a entry-a running → paused");
    expect(r.err.split("\n").filter((l) => l.includes("run-a") && l.includes("no longer followed"))).toHaveLength(1);
    expect(r.lines.at(-1)).toBe("summary: 1 run: 1 paused; total cost $0.0000");
  });

  it("stops reading a run whose GET keeps failing without a 404, and names it once", async () => {
    const f = await fixture([[A("running")], []], { detail: () => 500 });
    const r = await watch(f, ["--until", "20"]);
    expect(details(r, "run-a")).toBe(3);
    expect(r.err.split("\n").filter((l) => l.includes("run-a") && l.includes("no longer followed"))).toHaveLength(1);
    expect(r.code).toBe(0);
  });

  it("follows a run again once the list shows it again", async () => {
    let reads = 0;
    const f = await fixture([[A("running")], [], [A("running")], []], { detail: () => (reads += 1) === 1 ? "paused" : "failed" });
    const r = await watch(f, ["--fail-on", "failed", "--until", "8"]);
    expect(r.lines).toContain("! 10:00:06 run-a entry-a failed");
    expect(r.code).toBe(1);
  });

  it.each([
    ["totals", "/studio/v1/runs/run-b/totals"],
    ["error", "/studio/v1/runs/run-b"],
    ["settle", "/studio/v1/runs/run-c"]
  ])("Ctrl-C during a %s fetch still prints the summary and exits 130", async (_name, path) => {
    const controller = new AbortController();
    const f = await fixture([[B("running"), C("running")], [B("failed")]], { onRequest: (p) => { if (p !== path) return false; controller.abort(); return true; } });
    const r = await watch(f, [], { signal: controller.signal });
    expect(r.code).toBe(130);
    expect(r.lines.at(-1)).toMatch(/^summary: 2 runs: 1 failed, 1 running; total cost \$/);
  });

  it("treats interrupted as unfinished: no totals until the run really ends", async () => {
    const f = await fixture([[A("running")], [A("interrupted")], [A("running")], [A("succeeded")]]);
    const r = await watch(f, ["--until", "6"]);
    expect(r.lines).toContain("~ 10:00:02 run-a entry-a running → interrupted");
    expect(r.lines).toContain("~ 10:00:06 run-a entry-a running → succeeded (12.3 s, 1,204 tok, $0.0031)");
    expect(totalsFor(r, "run-a")).toBe(1);
  });

  it("refuses --fail-on stalled with --once", async () => {
    for (const args of [["--once", "--fail-on", "stalled"], ["--once", "--fail-on", "failed,stalled"]]) {
      const f = await fixture([[C("running", { updatedAt: iso(0) })]]);
      const r = await watch(f, args);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/--fail-on stalled.*--once/);
      expect(r.requests).toEqual([]);
    }
  });
});
