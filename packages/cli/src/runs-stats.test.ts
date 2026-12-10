import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUNS_COMMAND_USAGE, runsCommand } from "./runs-command.js";
import { sourcesOf } from "./help-option-sources.js";
import { ownField } from "./own-fields.js";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { renderSubcommandHelpRows, resolveSubcommandHelp } from "./cli-subcommand-help.js";

// Loopback fixtures for `omega runs stats`. They speak the two Studio routes the command reads: GET /studio/v1/runs
// (newest first, answering { runs, total, nextOffset }) and GET /studio/v1/runs/{id}/totals (startedAt, endedAt, models,
// tokens). The clock is faked (Date only), so a window is exact; no test waits on a real timer.
const NOW = "2026-03-10T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const dirs: string[] = [], servers: Server[] = [];
const token = "SYNTHETICstatsToken0000TEST";

interface Row {
  id: string; entry: string | null; status: string; createdAt: string; durationS: number | null; models: string[]; input: number; output: number; reasoning: number;
  timing: boolean;
  /** The totals' wallMs in seconds (first recorded event to last), when it differs from endedAt minus startedAt. */
  wallS?: number;
}
let serial = 0;
/** One fixture run: created `minutesAgo` before NOW, lasting `durationS` seconds when it has ended. */
const run = (entry: string | null, status: string, durationS: number | null, minutesAgo = 30, more: Partial<Row> = {}): Row => {
  serial += 1;
  return { id: `run-fixture-${String(serial).padStart(4, "0")}`, entry, status, createdAt: new Date(NOW_MS - minutesAgo * 60_000).toISOString(), durationS,
    models: ["model-main"], input: 10, output: 5, reasoning: 0, timing: true, ...more };
};
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(NOW)); });
/** Finished runs of one entry, one per duration (seconds), all succeeded. */
const durations = (list: readonly number[], status = "succeeded", entry = "alpha"): Row[] => list.map((s, i) => run(entry, status, s, 10 + i));
const TEN = durations([70, 10, 100, 30, 50, 20, 90, 40, 80, 60]);

const listItem = (r: Row) => ({ id: r.id, workflowId: "workflow-main", traceId: `trace-${r.id}`, status: r.status, createdAt: r.createdAt,
  updatedAt: r.createdAt, lastCheckpointId: null, threadId: null, entryId: r.entry });
const live = (r: Row) => r.status === "running" || r.status === "queued" || r.status === "waiting";
const totalsOf = (r: Row) => ({
  runId: r.id, status: r.status, live: live(r), startedAt: r.timing ? r.createdAt : null,
  endedAt: r.timing && !live(r) && r.durationS !== null ? new Date(Date.parse(r.createdAt) + r.durationS * 1000).toISOString() : null,
  wallMs: (r.wallS ?? r.durationS ?? 0) * 1000, agentMs: (r.wallS ?? r.durationS ?? 0) * 1000, humanWaitMs: 0, idleMs: 0, waits: 0, modelCalls: 1, toolCalls: 0, models: r.models,
  tokens: { input: r.input, output: r.output, reasoning: r.reasoning, total: r.input + r.output + r.reasoning, reportedCalls: 1 },
  cost: { usd: 0.01, pricedCalls: 1, unpriced: [] }, steps: []
});
interface Seen { method: string; path: string; headers: Record<string, string | string[] | undefined> }
interface Options { pageSize?: number; failTotals?: (id: string) => number | undefined; dropAfterFirstList?: string }

afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body));
}
async function fixture(rows: readonly Row[], options: Options = {}) {
  const root = fileURLToPath(new URL("../../../.omega/runs-stats/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const seen: Seen[] = [];
  let listReads = 0;
  const newestFirst = [...rows].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(Object.hasOwn(req, "url") ? ownField(req, "url") ?? "/" : "/", "http://fixture.invalid");
    seen.push({ method: Object.hasOwn(req, "method") ? ownField(req, "method") ?? "" : "", path: `${url.pathname}${url.search}`, headers: { ...req.headers } });
    if (url.pathname === "/studio/v1/runs") {
      const status = url.searchParams.get("status"), limit = Number(url.searchParams.get("limit") ?? 1000), offset = Number(url.searchParams.get("offset") ?? 0);
      listReads += 1;
      const matching = newestFirst.filter((r) => (status === null || status.split(",").includes(r.status)) && !(listReads > 1 && r.id === options.dropAfterFirstList));
      const page = matching.slice(offset, offset + Math.min(limit, options.pageSize ?? limit)), next = offset + page.length;
      json(res, 200, { runs: page.map(listItem), total: matching.length, nextOffset: next < matching.length ? next : null });
      return;
    }
    const match = /^\/studio\/v1\/runs\/([^/]+)\/totals$/.exec(url.pathname);
    const found = match === null ? undefined : rows.find((r) => r.id === decodeURIComponent(match[1]!));
    if (found === undefined) { json(res, 404, { error: { code: "not_found", message: "No such run." } }); return; }
    const failure = options.failTotals?.(found.id);
    if (failure !== undefined) json(res, failure, { error: { code: "internal", message: "The totals could not be read." } });
    else json(res, 200, totalsOf(found));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const invoke = async (args: string[]) => {
    let text = "", err = "";
    const code = await runsCommand(args, { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; } });
    return { code, text, err };
  };
  const stats = (...args: string[]) => invoke(["stats", ...args, "--server", url, "--token-file", tokenFile]);
  const cost = (...args: string[]) => invoke(["cost", ...args, "--server", url, "--token-file", tokenFile]);
  return { url, tokenFile, seen, invoke, stats, cost };
}
interface Group {
  key?: string; runs: number; statuses: Record<string, number>; finished: number; failed: number; cancelled: number; errorRate: number | null;
  interrupted: number; timed: number; p50Ms: number | null; p95Ms: number | null; p99Ms: number | null; maxMs: number | null; tokensIn: number; tokensOut: number; tokensTotal: number;
}
const parse = (text: string) => JSON.parse(text) as { window: { since: string; until: string }; groups: Group[]; total: Group; truncated: boolean; unreadable: number;
  noTiming: { count: number; runs: string[] }; unconfirmed: boolean; gates: Array<{ gate: string; ok: boolean; value: number | null; limit: number; reason: string | null }> };
const refused = (r: { code: number; text: string; err: string }, what?: RegExp): void => {
  expect(r.code).toBe(2); expect(r.text).not.toContain("unknown runs action"); expect(r.err).not.toContain("Remote runs support list"); expect(r.err).toMatch(/^error: \S/);
  if (what !== undefined) expect(r.err).toMatch(what);
};

describe("omega runs stats percentiles", () => {
  it("reports exact nearest-rank p50, p95, p99 and max on a ten-run fixture", async () => {
    const f = await fixture(TEN);
    const r = await f.stats("--json");
    expect(r.code).toBe(0); expect(r.err).toBe("");
    const out = parse(r.text);
    // sorted 10 20 30 40 50 60 70 80 90 100: rank ceil(0.5*10)=5 -> 50, ceil(0.95*10)=10 -> 100, ceil(0.99*10)=10 -> 100
    expect(out.total).toMatchObject({ runs: 10, finished: 10, timed: 10, p50Ms: 50_000, p95Ms: 100_000, p99Ms: 100_000, maxMs: 100_000 });
    expect(out.groups).toHaveLength(1);
    expect(out.groups[0]).toMatchObject({ key: "alpha", p50Ms: 50_000 });
  });

  it("picks different ranks for p50, p95 and p99 on twenty runs", async () => {
    const f = await fixture(durations(Array.from({ length: 20 }, (_v, i) => i + 1)));
    const out = parse((await f.stats("--json")).text);
    // ceil(0.5*20)=10, ceil(0.95*20)=19, ceil(0.99*20)=20
    expect(out.total).toMatchObject({ p50Ms: 10_000, p95Ms: 19_000, p99Ms: 20_000, maxMs: 20_000 });
  });

  it("measures a run by its totals' wall time, counts an interrupted run as finished, and leaves runs still going out of the percentiles", async () => {
    const f = await fixture([...durations([2, 4]), run("alpha", "running", 999), run("alpha", "interrupted", 888)]);
    const out = parse((await f.stats("--json")).text);
    // sorted 2 4 888 (seconds): rank ceil(0.5*3)=2 -> 4
    expect(out.total).toMatchObject({ runs: 4, finished: 3, interrupted: 1, timed: 3, p50Ms: 4000, maxMs: 888_000 });
    expect(out.total.statuses).toEqual({ succeeded: 2, running: 1, interrupted: 1 });
  });

  it("takes a finished run's latency from its totals' wallMs, not endedAt minus startedAt, and gates on it", async () => {
    // startedAt to endedAt is 10, 20 and 30 s, but wallMs (first recorded event to last) is 4, 5 and 6 s.
    const f = await fixture([run("alpha", "succeeded", 10, 10, { wallS: 4 }), run("alpha", "failed", 20, 11, { wallS: 5 }), run("alpha", "interrupted", 30, 12, { wallS: 6 })]);
    const out = parse((await f.stats("--json")).text);
    // sorted 4 5 6 (seconds): rank ceil(0.5*3)=2 -> 5, ceil(0.95*3)=3 -> 6, ceil(0.99*3)=3 -> 6
    expect(out.total).toMatchObject({ finished: 3, timed: 3, p50Ms: 5000, p95Ms: 6000, p99Ms: 6000, maxMs: 6000 });
    expect(out.noTiming).toEqual({ count: 0, runs: [] });
    const gated = await f.stats("--max-p95", "7");
    expect(gated.code).toBe(0); expect(gated.err).not.toContain("Gate failed");
  });

  it("prints a table with the counts by status, a TOTAL row, tokens in, out and total, and the latency in readable units", async () => {
    const f = await fixture(TEN);
    const r = await f.stats();
    expect(r.code).toBe(0);
    expect(r.text).toMatch(/^GROUP\s+RUNS\s+FINISHED\s+SUCCEEDED\s+ERROR RATE\s+P50\s+P95\s+P99\s+MAX\s+TOKENS IN\s+TOKENS OUT\s+TOKENS TOTAL$/m);
    expect(r.text).toMatch(/^alpha\s+10\s+10\s+10\s+0\.0%\s+50\.0s\s+1m40s\s+1m40s\s+1m40s\s+100\s+50\s+150$/m);
    expect(r.text).toMatch(/^TOTAL\s+10\s+10\s+10\s+0\.0%\s+50\.0s\s+1m40s\s+1m40s\s+1m40s\s+100\s+50\s+150$/m);
    const mixed = await (await fixture([run("alpha", "succeeded", 1), run("alpha", "failed", 2), run("beta", "running", null), run("beta", "cancelled", 3)])).stats();
    // A column for each status in the window, in the order queued, running, paused, waiting, interrupted, succeeded, failed, cancelled.
    expect(mixed.text).toMatch(/^GROUP\s+RUNS\s+FINISHED\s+RUNNING\s+SUCCEEDED\s+FAILED\s+CANCELLED\s+ERROR RATE\s/m);
    expect(mixed.text).toMatch(/^alpha\s+2\s+2\s+0\s+1\s+1\s+0\s+50\.0%\s/m);
    expect(mixed.text).toMatch(/^beta\s+2\s+0\s+1\s+0\s+0\s+1\s+n\/a\s/m);
    expect(mixed.text).toMatch(/^TOTAL\s+4\s+2\s+1\s+1\s+1\s+1\s+50\.0%\s/m);
  });
});

describe("omega runs stats error rate", () => {
  it("divides failed by finished runs and leaves cancelled runs out of the denominator", async () => {
    const rows = [...durations([1, 2]), run("alpha", "failed", 3), run("alpha", "cancelled", 4), run("alpha", "cancelled", 5)];
    const f = await fixture(rows);
    const out = parse((await f.stats("--json")).text);
    expect(out.total).toMatchObject({ runs: 5, finished: 3, failed: 1, interrupted: 0, cancelled: 2 });
    expect(out.total.errorRate).toBeCloseTo(1 / 3, 10);
    const table = await f.stats();
    expect(table.text).toMatch(/^TOTAL\s+5\s+3\s+2\s+1\s+2\s+33\.3%\s/m);
  });

  it("has no error rate when the only stopped run was cancelled, and none when no run has finished", async () => {
    const f = await fixture([run("alpha", "cancelled", 1), run("alpha", "running", null)]);
    const out = parse((await f.stats("--json")).text);
    expect(out.total.errorRate).toBeNull();
    expect(out.total).toMatchObject({ finished: 0, cancelled: 1 });
    expect((await f.stats()).text).toMatch(/^TOTAL\s+2\s+0\s+1\s+1\s+n\/a\s/m);
  });

  it("counts an interrupted run as a failure in the error rate, toward --min-runs and in the latency, and a paused run as not finished", async () => {
    const f = await fixture([...durations([1, 2, 3]), run("alpha", "interrupted", 4), run("alpha", "paused", null)]);
    const out = parse((await f.stats("--json")).text);
    expect(out.total).toMatchObject({ runs: 5, finished: 4, failed: 0, interrupted: 1, cancelled: 0, errorRate: 0.25, timed: 4, maxMs: 4000 });
    expect(out.total.statuses).toEqual({ succeeded: 3, interrupted: 1, paused: 1 });
    const over = await f.stats("--max-error-rate", "0.24");
    expect(over.code).toBe(1);
    expect(over.err).toBe("Gate failed: error rate 0.25 is over --max-error-rate 0.24.\n");
    expect((await f.stats("--max-error-rate", "0.25")).code).toBe(0);
    expect((await f.stats("--min-runs", "4")).code).toBe(0);
    const few = await f.stats("--min-runs", "5");
    expect(few.code).toBe(1); expect(few.err).toBe("Gate failed: 4 finished runs, fewer than --min-runs 5.\n");
  });

  it("counts runs by status, including runs still in progress", async () => {
    const f = await fixture([run("alpha", "succeeded", 1), run("alpha", "failed", 2), run("alpha", "running", null), run("alpha", "waiting", null)]);
    const out = parse((await f.stats("--json")).text);
    expect(out.total.statuses).toEqual({ succeeded: 1, failed: 1, running: 1, waiting: 1 });
    expect(out.total.finished).toBe(2);
  });
});

describe("omega runs stats grouping and tokens", () => {
  const rows = (): Row[] => [
    run("alpha", "succeeded", 10, 30, { models: ["model-main"], input: 100, output: 20, reasoning: 5 }),
    run("alpha", "failed", 30, 60, { models: ["model-main", "model-aux"], input: 10, output: 2 }),
    run("beta", "succeeded", 20, 1500, { models: ["model-aux"], input: 1, output: 1 }),
    run(null, "cancelled", 40, 90, { models: [], input: 0, output: 0 })
  ];

  it("groups by entry by default, names a run with no entry, and counts tokens with reasoning as output", async () => {
    const f = await fixture(rows());
    const out = parse((await f.stats("--json")).text);
    expect(out.groups.map((g) => g.key).sort()).toEqual(["(none)", "alpha"]);
    expect(out.groups.find((g) => g.key === "alpha")).toMatchObject({ runs: 2, tokensIn: 110, tokensOut: 27, tokensTotal: 137 });
    expect(out.total).toMatchObject({ runs: 3, tokensIn: 110, tokensOut: 27, tokensTotal: 137 });
  });

  it("groups by day in UTC and by status", async () => {
    const f = await fixture(rows());
    const wide = ["--since", "3d"];
    const day = parse((await f.stats(...wide, "--by", "day", "--json")).text);
    expect(day.groups.map((g) => g.key).sort()).toEqual(["2026-03-09", "2026-03-10"]);
    const status = parse((await f.stats("--by", "status", "--json")).text);
    expect(status.groups.map((g) => g.key).sort()).toEqual(["cancelled", "failed", "succeeded"]);
    expect(status.groups.find((g) => g.key === "failed")).toMatchObject({ runs: 1, failed: 1, errorRate: 1 });
  });

  it("groups by model, counting a run once per model it used, and the total row once per run", async () => {
    const f = await fixture(rows());
    const out = parse((await f.stats("--since", "3d", "--by", "model", "--json")).text);
    expect(out.groups.map((g) => g.key).sort()).toEqual(["(none)", "model-aux", "model-main"]);
    expect(out.groups.find((g) => g.key === "model-main")).toMatchObject({ runs: 2, finished: 2 });
    expect(out.groups.find((g) => g.key === "model-aux")).toMatchObject({ runs: 2, tokensIn: 11 });
    expect(out.groups.find((g) => g.key === "(none)")).toMatchObject({ runs: 1 });
    expect(out.total.runs).toBe(4);
  });

  it("groups by two levels when --by is given twice", async () => {
    const f = await fixture(rows());
    const out = parse((await f.stats("--by", "entry", "--by", "status", "--json")).text);
    expect(out.groups.map((g) => g.key).sort()).toEqual(["(none) / cancelled", "alpha / failed", "alpha / succeeded"]);
  });

  it("puts an empty model name in (unnamed) and keeps the run's timing readable", async () => {
    const rows = [run("alpha", "succeeded", 2, 30, { models: ["", "model-main"] }), run("alpha", "succeeded", 4, 40, { models: [""] })];
    const f = await fixture(rows);
    const out = parse((await f.stats("--by", "model", "--json")).text);
    expect(out.unreadable).toBe(0);
    expect(out.noTiming).toEqual({ count: 0, runs: [] });
    expect(out.total).toMatchObject({ runs: 2, finished: 2, timed: 2, p50Ms: 2000, maxMs: 4000 });
    expect(out.groups.map((g) => g.key).sort()).toEqual(["(unnamed)", "model-main"]);
    expect(out.groups.find((g) => g.key === "(unnamed)")).toMatchObject({ runs: 2 });
    const gated = await f.stats("--max-p95", "10");
    expect(gated.code).toBe(0); expect(gated.err).toBe("");
  });

  it("applies --entry and --status, and cuts the window by --since and --until", async () => {
    const f = await fixture(rows());
    expect(parse((await f.stats("--entry", "alpha", "--json")).text).total.runs).toBe(2);
    expect(parse((await f.stats("--status", "failed", "--json")).text).total.runs).toBe(1);
    expect(f.seen.some((s) => /[?&]status=failed(&|$)/.test(s.path))).toBe(true);
    const wide = parse((await f.stats("--since", "3d", "--until", "2026-03-10T00:00:00Z", "--json")).text);
    expect(wide.window).toEqual({ since: "2026-03-07T12:00:00.000Z", until: "2026-03-10T00:00:00.000Z" });
    expect(wide.total.runs).toBe(1);
  });
});

describe("omega runs stats gates", () => {
  it("passes a latency gate at its limit and fails above it, with one line naming the value and the limit", async () => {
    const f = await fixture(TEN);
    const at = await f.stats("--max-p95", "100");
    expect(at.code).toBe(0); expect(at.err).toBe("");
    const over = await f.stats("--max-p95", "99.999");
    expect(over.code).toBe(1);
    expect(over.err).toBe("Gate failed: p95 latency 100s is over --max-p95 99.999s.\n");
  });

  it("gates p50 and p99 the same way", async () => {
    const f = await fixture(TEN);
    expect((await f.stats("--max-p50", "50")).code).toBe(0);
    const p50 = await f.stats("--max-p50", "49.9");
    expect(p50.code).toBe(1); expect(p50.err).toBe("Gate failed: p50 latency 50s is over --max-p50 49.9s.\n");
    expect((await f.stats("--max-p99", "100")).code).toBe(0);
    const p99 = await f.stats("--max-p99", "99");
    expect(p99.code).toBe(1); expect(p99.err).toBe("Gate failed: p99 latency 100s is over --max-p99 99s.\n");
  });

  it("passes an error-rate gate at its limit and fails above it", async () => {
    const f = await fixture([...durations([1, 2, 3]), run("alpha", "failed", 4)]);
    expect((await f.stats("--max-error-rate", "0.25")).code).toBe(0);
    const over = await f.stats("--max-error-rate", "0.24");
    expect(over.code).toBe(1);
    expect(over.err).toBe("Gate failed: error rate 0.25 is over --max-error-rate 0.24.\n");
    expect((await f.stats("--max-error-rate", "1")).code).toBe(0);
  });

  it("prints one line per breached gate and none for a gate that holds", async () => {
    const f = await fixture([...TEN, run("alpha", "failed", 5)]);
    const r = await f.stats("--max-p50", "1", "--max-p95", "1000", "--max-p99", "2", "--max-error-rate", "0.01");
    expect(r.code).toBe(1);
    const lines = r.err.trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines.filter((l) => l.startsWith("Gate failed: p50 latency"))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith("Gate failed: p99 latency"))).toHaveLength(1);
    expect(lines.filter((l) => l.startsWith("Gate failed: error rate"))).toHaveLength(1);
  });

  it("gates the whole window's total, not each group", async () => {
    const f = await fixture([...durations([1, 2, 3], "succeeded", "alpha"), ...durations([100], "succeeded", "beta")]);
    const r = await f.stats("--by", "entry", "--max-p50", "2");
    expect(r.code).toBe(0);
  });

  it("fails below --min-runs finished runs and passes at it", async () => {
    const f = await fixture([...durations([1, 2, 3]), run("alpha", "running", null)]);
    expect((await f.stats("--min-runs", "3")).code).toBe(0);
    const few = await f.stats("--min-runs", "4");
    expect(few.code).toBe(1); expect(few.err).toBe("Gate failed: 3 finished runs, fewer than --min-runs 4.\n");
  });

  it("defaults --min-runs to 1 when a gate is set, so an empty window fails the gate and passes without one", async () => {
    const f = await fixture([]);
    const gated = await f.stats("--max-p95", "10");
    expect(gated.code).toBe(1); expect(gated.err).toMatch(/^Gate failed: no finished runs in the window \(--min-runs defaults to 1\); --max-p95 was not evaluated\.$/m);
    const plain = await f.stats();
    expect(plain.code).toBe(0); expect(plain.err).toBe("");
  });

  it("names an empty window's gate failure once: no finished runs, the --min-runs default, and only the gates given, which were not evaluated", async () => {
    const f = await fixture([]);
    const both = await f.stats("--since", "1h", "--max-p95", "60", "--max-error-rate", "0.1");
    expect(both.code).toBe(1);
    expect(both.err).toBe("Gate failed: no finished runs in the window (--min-runs defaults to 1); --max-p95 and --max-error-rate were not evaluated.\n");
    const one = await f.stats("--max-p99", "5");
    expect(one.code).toBe(1);
    expect(one.err).toBe("Gate failed: no finished runs in the window (--min-runs defaults to 1); --max-p99 was not evaluated.\n");
    const three = await f.stats("--max-error-rate", "0.5", "--max-p95", "2", "--max-p50", "1");
    expect(three.err).toBe("Gate failed: no finished runs in the window (--min-runs defaults to 1); --max-p50, --max-p95 and --max-error-rate were not evaluated.\n");
    const explicit = await f.stats("--min-runs", "3");
    expect(explicit.code).toBe(1);
    expect(explicit.err).toBe("Gate failed: no finished runs in the window (--min-runs 3).\n");
    const json = parse((await f.stats("--json", "--max-p95", "60")).text);
    const line = "Gate failed: no finished runs in the window (--min-runs defaults to 1); --max-p95 was not evaluated.";
    expect(json.gates).toEqual([
      { gate: "min-runs", ok: false, value: 0, limit: 1, reason: line },
      { gate: "window", ok: true, value: 0, limit: 5000, reason: null },
      { gate: "max-p95", ok: false, value: null, limit: 60_000, reason: line }
    ]);
  });

  it("fails a gate run closed when --max-runs cut the window, and only names the cut without a gate", async () => {
    const f = await fixture(TEN);
    const gated = await f.stats("--max-runs", "5", "--max-p95", "1000");
    expect(gated.code).toBe(1);
    expect(gated.err).toBe("Gate failed: the window holds more runs than --max-runs 5, so the stats are partial.\n");
    const plain = await f.stats("--max-runs", "5");
    expect(plain.code).toBe(0);
    expect(plain.text).toMatch(/newest 5 runs/); expect(plain.text).toMatch(/--max-runs 5/);
    expect(parse((await f.stats("--max-runs", "5", "--json")).text).truncated).toBe(true);
  });

  it("fails a latency gate closed when a finished run's totals cannot be read, and names the run", async () => {
    const rows = durations([1, 2, 3]);
    const f = await fixture(rows, { failTotals: (id) => id === rows[1]!.id ? 500 : undefined });
    const gated = await f.stats("--max-p95", "1000");
    expect(gated.code).toBe(1);
    expect(gated.err).toContain("Gate failed: 1 finished run could not be read, so the latency gates cannot be confirmed.");
    expect(gated.err).toContain(rows[1]!.id);
    expect((await f.stats("--max-error-rate", "0.5")).code).toBe(0);
    expect((await f.stats()).code).toBe(0);
  });

  it("fails a latency gate closed when no finished run has timing, and fails a window the list shrank under", async () => {
    const f = await fixture([run("alpha", "succeeded", 1, 30, { timing: false })]);
    const gated = await f.stats("--max-p95", "1000");
    expect(gated.code).toBe(1);
    expect(gated.err).toContain("Gate failed: 1 finished run has no timing, so the latency gates cannot be confirmed.");
    const rows = [...durations([1, 2, 3, 4])];
    const shrunk = await (await fixture(rows, { pageSize: 2, dropAfterFirstList: rows[3]!.id })).stats("--max-error-rate", "1");
    expect(shrunk.code).toBe(1);
    expect(shrunk.err).toContain("Gate failed: runs left the run list while it was read, so the stats may be partial.");
  });

  it("fails a latency gate closed when an interrupted run's totals cannot be read", async () => {
    const rows = [...durations([1, 2]), run("alpha", "interrupted", 3)];
    const f = await fixture(rows, { failTotals: (id) => id === rows[2]!.id ? 500 : undefined });
    const gated = await f.stats("--max-p95", "1000");
    expect(gated.code).toBe(1);
    expect(gated.err).toContain("Gate failed: 1 finished run could not be read, so the latency gates cannot be confirmed.");
    expect(gated.err).toContain(rows[2]!.id);
  });

  it("leaves cancelled runs out of --min-runs and the latency, so a window of only cancelled runs fails a gate", async () => {
    const f = await fixture(durations([1, 2, 2], "cancelled"));
    const gated = await f.stats("--max-p95", "30");
    expect(gated.code).toBe(1);
    expect(gated.err).toBe("Gate failed: no finished runs in the window (--min-runs defaults to 1); --max-p95 was not evaluated.\n");
    const out = parse((await f.stats("--json")).text);
    expect(out.total).toMatchObject({ runs: 3, finished: 0, cancelled: 3, timed: 0, p50Ms: null, p95Ms: null, maxMs: null, errorRate: null });
    expect(out.total.statuses).toEqual({ cancelled: 3 });
    const mixed = parse((await (await fixture([...durations([1]), run("alpha", "cancelled", 100)])).stats("--json")).text);
    expect(mixed.total).toMatchObject({ runs: 2, finished: 1, cancelled: 1, timed: 1, p95Ms: 1000, maxMs: 1000 });
  });

  it("does not fail a latency gate for a cancelled run without timing or readable totals, and still names it", async () => {
    const rows = [...durations([1, 2]), run("alpha", "cancelled", 3), run("alpha", "cancelled", 4, 40, { timing: false })];
    const f = await fixture(rows, { failTotals: (id) => id === rows[2]!.id ? 500 : undefined });
    const gated = await f.stats("--max-p95", "1000");
    expect(gated.code).toBe(0);
    expect(gated.err).not.toContain("Gate failed");
    expect(gated.err).toContain(rows[2]!.id);
    const out = parse((await f.stats("--json")).text);
    expect(out.total).toMatchObject({ runs: 4, finished: 2, cancelled: 2, timed: 2 });
    expect(out.unreadable).toBe(1);
    expect(out.noTiming).toEqual({ count: 0, runs: [] });
  });

  it("lists in --json gates an entry for every check that can fail the step, so an exit 1 always has one not ok", async () => {
    const plain = await (await fixture(TEN)).stats("--json");
    expect(plain.code).toBe(0); expect(parse(plain.text).gates).toEqual([]);

    const f = await fixture(TEN);
    const cut = await f.stats("--json", "--max-p95", "1000", "--max-runs", "5");
    expect(cut.code).toBe(1);
    expect(parse(cut.text).gates).toEqual([
      { gate: "min-runs", ok: true, value: 5, limit: 1, reason: null },
      { gate: "window", ok: false, value: 5, limit: 5, reason: "Gate failed: the window holds more runs than --max-runs 5, so the stats are partial." },
      // The newest five of TEN last 70 10 100 30 50 seconds: p95 is rank ceil(0.95*5)=5, 100 s.
      { gate: "max-p95", ok: true, value: 100_000, limit: 1_000_000, reason: null }
    ]);
    const few = await f.stats("--json", "--min-runs", "11");
    expect(few.code).toBe(1);
    expect(parse(few.text).gates).toEqual([
      { gate: "min-runs", ok: false, value: 10, limit: 11, reason: "Gate failed: 10 finished runs, fewer than --min-runs 11." },
      { gate: "window", ok: true, value: 10, limit: 5000, reason: null }
    ]);

    const rows = durations([1, 2, 3]);
    const unread = await (await fixture(rows, { failTotals: (id) => id === rows[1]!.id ? 500 : undefined })).stats("--json", "--max-p95", "1000", "--max-error-rate", "0.5");
    expect(unread.code).toBe(1);
    expect(parse(unread.text).gates).toEqual([
      { gate: "min-runs", ok: true, value: 3, limit: 1, reason: null },
      { gate: "window", ok: true, value: 3, limit: 5000, reason: null },
      { gate: "max-p95", ok: false, value: 3000, limit: 1_000_000, reason: "Gate failed: 1 finished run could not be read, so the latency gates cannot be confirmed." },
      { gate: "max-error-rate", ok: true, value: 0, limit: 0.5, reason: null }
    ]);

    const empty = await (await fixture([])).stats("--json", "--max-p50", "10", "--max-error-rate", "0.1");
    expect(empty.code).toBe(1);
    const fewer = "Gate failed: no finished runs in the window (--min-runs defaults to 1); --max-p50 and --max-error-rate were not evaluated.";
    expect(parse(empty.text).gates).toEqual([
      { gate: "min-runs", ok: false, value: 0, limit: 1, reason: fewer },
      { gate: "window", ok: true, value: 0, limit: 5000, reason: null },
      { gate: "max-p50", ok: false, value: null, limit: 10_000, reason: fewer },
      { gate: "max-error-rate", ok: false, value: null, limit: 0.1, reason: fewer }
    ]);
    expect(empty.err).toBe(`${fewer}\n`);

    const shrinking = durations([1, 2, 3, 4]);
    const shrunk = await (await fixture(shrinking, { pageSize: 2, dropAfterFirstList: shrinking[3]!.id })).stats("--json", "--max-error-rate", "1");
    expect(shrunk.code).toBe(1);
    const windowGate = parse(shrunk.text).gates.find((g) => g.gate === "window");
    expect(windowGate).toMatchObject({ ok: false, reason: "Gate failed: runs left the run list while it was read, so the stats may be partial." });
  });
});

describe("omega runs stats runs without timing", () => {
  it("counts finished runs with no start or end as no timing, names them in --json and leaves them out of the percentiles", async () => {
    const rows = [...durations([2, 4]), run("alpha", "succeeded", 9, 40, { timing: false })];
    const f = await fixture(rows);
    const out = parse((await f.stats("--json")).text);
    expect(out.total).toMatchObject({ runs: 3, finished: 3, timed: 2, p50Ms: 2000, maxMs: 4000 });
    expect(out.noTiming).toEqual({ count: 1, runs: [rows[2]!.id] });
    expect(out.unreadable).toBe(0);
    const table = await f.stats();
    expect(table.err).toContain("1 finished run has no timing");
    expect(table.err).toContain(rows[2]!.id);
  });

  it("counts a finished run whose totals cannot be read as unreadable and as no timing, never drops it", async () => {
    const rows = durations([2, 4, 6]);
    const f = await fixture(rows, { failTotals: (id) => id === rows[0]!.id ? 500 : undefined });
    const out = parse((await f.stats("--json")).text);
    expect(out.total).toMatchObject({ runs: 3, finished: 3, timed: 2 });
    expect(out.unreadable).toBe(1);
    expect(out.noTiming.runs).toEqual([rows[0]!.id]);
  });
});

describe("omega runs stats output", () => {
  // The connection words of a next-step hint: bare when plain (letters, digits, / . : @ % + = , ~ _ -), else single-quoted.
  const word = (value: string): string => /^[A-Za-z0-9_/.:@%+=,~-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

  it("says an empty window has no runs and how to widen it, over the connection it used, instead of a table of zeros", async () => {
    const f = await fixture([]);
    const hour = await f.stats("--since", "1h");
    expect(hour.code).toBe(0); expect(hour.err).toBe("");
    expect(hour.text).toBe(`Run stats for 2026-03-10 11:00Z to 12:00Z (last 1h) on ${f.url}: no runs were visible to this caller in this window.\n`
      + `Widen it with --since 24h, or list runs as the same caller (GET /studio/v1/runs): omega runs list --server ${word(f.url)} --token-file ${word(f.tokenFile)}\n` + "If you expected runs here, check that both policy filters, runs:search and runs:read, match this caller's runs.\n");
    // The default window is already 24h, so the hint widens past it; a window that crosses a day names both dates.
    const day = await f.stats();
    expect(day.text).toBe(`Run stats for 2026-03-09 12:00Z to 2026-03-10 12:00Z (last 24h) on ${f.url}: no runs were visible to this caller in this window.\n`
      + `Widen it with --since 7d, or list runs as the same caller (GET /studio/v1/runs): omega runs list --server ${word(f.url)} --token-file ${word(f.tokenFile)}\n` + "If you expected runs here, check that both policy filters, runs:search and runs:read, match this caller's runs.\n");
    // A token file whose path needs quoting is quoted as one shell word.
    const spaced = join(f.tokenFile, "..", "studio token"); await writeFile(spaced, token, { mode: 0o600 });
    const quoted = await f.invoke(["stats", "--since", "1h", "--server", f.url, "--token-file", spaced]);
    expect(quoted.text).toBe(`Run stats for 2026-03-10 11:00Z to 12:00Z (last 1h) on ${f.url}: no runs were visible to this caller in this window.\n`
      + `Widen it with --since 24h, or list runs as the same caller (GET /studio/v1/runs): omega runs list --server ${word(f.url)} --token-file '${spaced}'\n` + "If you expected runs here, check that both policy filters, runs:search and runs:read, match this caller's runs.\n");
    // With a gate the same three lines print, and the gate line goes to stderr.
    const gated = await f.stats("--since", "1h", "--max-p95", "60", "--max-error-rate", "0.1");
    expect(gated.code).toBe(1);
    expect(gated.text).toBe(hour.text);
  });

  it("prints no flags for an environment or profile connection, with a (uses …) note instead", async () => {
    const f = await fixture([]);
    vi.stubEnv("OMEGA_RUNS_SERVER", f.url); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", f.tokenFile);
    const environment = await f.invoke(["stats", "--since", "1h"]);
    expect(environment.code).toBe(0);
    expect(environment.text).toBe(`Run stats for 2026-03-10 11:00Z to 12:00Z (last 1h) on ${f.url}: no runs were visible to this caller in this window.\n`
      + "Widen it with --since 24h, or list runs as the same caller (GET /studio/v1/runs): omega runs list (uses OMEGA_RUNS_SERVER / OMEGA_RUNS_TOKEN_FILE)\n" + "If you expected runs here, check that both policy filters, runs:search and runs:read, match this caller's runs.\n");
    vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
    createProfile({ name: "active" }); setActiveProfile(process.env, "active");
    const file = join(profileHome(), "token"); await writeFile(file, token, { mode: 0o600 });
    setProfileConnection(process.env, "active", { studioServer: f.url, tokenFile: file }, captureProfileRequester());
    const profile = await f.invoke(["stats", "--since", "1h"]);
    expect(profile.code).toBe(0);
    expect(profile.text).toBe(`Run stats for 2026-03-10 11:00Z to 12:00Z (last 1h) on ${f.url}: no runs were visible to this caller in this window.\n`
      + "Widen it with --since 24h, or list runs as the same caller (GET /studio/v1/runs): omega runs list (uses the active profile)\n" + "If you expected runs here, check that both policy filters, runs:search and runs:read, match this caller's runs.\n");
  });

  it("keeps the --json and --csv shape for an empty window", async () => {
    const f = await fixture([]);
    const json = parse((await f.stats("--json", "--since", "1h")).text);
    expect(json.groups).toEqual([]);
    expect(json.total).toMatchObject({ runs: 0, finished: 0, p50Ms: null, errorRate: null });
    const csv = (await f.stats("--csv", "--since", "1h")).text.split("\r\n");
    expect(csv).toHaveLength(3);
    expect(csv[0]).toMatch(/^group,runs,finished,/); expect(csv[1]).toMatch(/^TOTAL,0,0,/); expect(csv[2]).toBe("");
  });

  it("prints --json with the window, groups, total, truncation, gates and no extra keys", async () => {
    const f = await fixture(TEN);
    const r = await f.stats("--json", "--max-p95", "100", "--max-error-rate", "0.5");
    expect(r.code).toBe(0);
    const out = parse(r.text);
    expect(Object.keys(out).sort()).toEqual(["gates", "groups", "noTiming", "total", "truncated", "unconfirmed", "unreadable", "window"]);
    expect(Object.keys(out.total).sort()).toEqual(["cancelled", "errorRate", "failed", "finished", "interrupted", "maxMs", "p50Ms", "p95Ms", "p99Ms", "refused", "runs", "statuses", "timed", "tokensIn", "tokensOut", "tokensTotal"]);
    expect(out.gates).toEqual([
      { gate: "min-runs", ok: true, value: 10, limit: 1, reason: null },
      { gate: "window", ok: true, value: 10, limit: 5000, reason: null },
      { gate: "max-p95", ok: true, value: 100_000, limit: 100_000, reason: null },
      { gate: "max-error-rate", ok: true, value: 0, limit: 0.5, reason: null }
    ]);
    expect(out.window).toEqual({ since: "2026-03-09T12:00:00.000Z", until: NOW });
  });

  it("prints --csv with a header, the counts by status, tokens_total, one row per group, a TOTAL row and a guard against formulas", async () => {
    const f = await fixture([run("=SUM(A1:A9)", "succeeded", 2), run("tool, \"quoted\"", "failed", 4)]);
    const r = await f.stats("--csv");
    expect(r.code).toBe(0);
    const lines = r.text.trimEnd().split("\r\n");
    expect(lines[0]).toBe("group,runs,finished,queued,running,paused,waiting,interrupted,succeeded,failed,cancelled,error_rate,p50_ms,p95_ms,p99_ms,max_ms,tokens_in,tokens_out,tokens_total");
    expect(lines).toHaveLength(4);
    expect(lines).toContain("'=SUM(A1:A9),1,1,0,0,0,0,0,1,0,0,0,2000,2000,2000,2000,10,5,15");
    expect(lines).toContain("\"tool, \"\"quoted\"\"\",1,1,0,0,0,0,0,0,1,0,1,4000,4000,4000,4000,10,5,15");
    expect(lines[3]).toBe("TOTAL,2,2,0,0,0,0,0,1,1,0,0.5,2000,4000,4000,4000,20,10,30");
  });

  it("refuses --json together with --csv before any request", async () => {
    const f = await fixture(TEN);
    refused(await f.stats("--json", "--csv"), /--json|--csv/);
    expect(f.seen).toHaveLength(0);
  });

  it("never prints the bearer, even when the server echoes it in a value", async () => {
    const f = await fixture([run(`entry-${token}`, "succeeded", 2)]);
    for (const extra of [[], ["--json"], ["--csv"], ["--max-p95", "1"]]) {
      const r = await f.stats(...extra);
      expect(r.text).toContain("entry-");
      expect(`${r.text}${r.err}`).not.toContain(token);
    }
  });

  it("is read-only: every request is a GET with the bearer in the header", async () => {
    const f = await fixture(TEN);
    await f.stats("--json");
    expect(f.seen.every((s) => s.method === "GET")).toBe(true);
    expect(f.seen[0]!.headers.authorization).toBe(`Bearer ${token}`);
    expect(f.seen[0]!.path).toBe("/studio/v1/runs?limit=1000&offset=0");
  });
});

describe("omega runs stats usage", () => {
  it("validates every option before any request and exits 2", async () => {
    const f = await fixture(TEN);
    for (const bad of [["--since", "yesterday"], ["--since", "1h", "--until", "2h"], ["--by", "size"], ["--by", "entry", "--by", "entry"],
      ["--by", "entry", "--by", "day", "--by", "model"], ["--max-runs", "0"], ["--concurrency", "17"], ["--timeout", "0"], ["--status", "sleeping"],
      ["--max-p95", "-1"], ["--max-p95", "abc"], ["--max-p50", ""], ["--max-p99", "1e3"], ["--max-error-rate", "1.5"], ["--max-error-rate", "-0.1"],
      ["--max-error-rate", "x"], ["--min-runs", "0"], ["--min-runs", "x"], ["--max-p95", "1", "--max-p95", "2"], ["--bogus", "1"], ["extra"], ["--top", "3"], ["--budget", "1"]]) {
      refused(await f.stats(...bad));
    }
    expect(f.seen).toHaveLength(0);
  });

  it("exits 3 when the server cannot be reached", async () => {
    const f = await fixture(TEN);
    const dead = await f.invoke(["stats", "--server", "http://127.0.0.1:1", "--token-file", f.tokenFile]);
    expect(dead.code).toBe(3); expect(dead.err).toMatch(/^error: \S/); expect(dead.text).toBe("");
    const gated = await f.invoke(["stats", "--max-p95", "10", "--server", "http://127.0.0.1:1", "--token-file", f.tokenFile]);
    expect(gated.code).toBe(3);
  });
});

describe("omega runs cost regression guard", () => {
  it("still prints the same table and JSON for a fixed window", async () => {
    const f = await fixture([run("alpha", "succeeded", 2, 30, { input: 100, output: 20 }), run("beta", "failed", 4, 60, { input: 10, output: 2 })]);
    const r = await f.cost();
    expect(r.code).toBe(0); expect(r.err).toBe("");
    expect(r.text).toBe(
      "Run cost for 2026-03-09T12:00:00.000Z to 2026-03-10T12:00:00.000Z, by entry\n" +
      "GROUP  RUNS  TOKENS IN  TOKENS OUT  COST USD   P50   P95\n" +
      "alpha     1        100          20     $0.01  2.0s  2.0s\n" +
      "beta      1         10           2     $0.01  4.0s  4.0s\n" +
      "TOTAL     2        110          22     $0.02  2.0s  4.0s\n");
    const j = JSON.parse((await f.cost("--json")).text) as Record<string, unknown>;
    expect(Object.keys(j).sort()).toEqual(["groups", "incomplete", "total", "truncated", "unconfirmed", "unreadable", "window"]);
    const over = await f.cost("--budget", "0.01");
    expect(over.code).toBe(1); expect(over.err).toMatch(/^Spend \$0\.02 over the budget \$0\.01 for /);
    refused(await f.cost("--by", "model"), /entry, day or status/);
  });
});

describe("omega runs stats help", () => {
  const RUNS_STATS_LINE = RUNS_COMMAND_USAGE.find((l) => l.startsWith("omega runs stats")) ?? "omega runs stats";

  it("runs stats --help leads with one description line, keeps every usage line, and ends with one example", () => {
    const reference = ["Commands:", `  ${RUNS_STATS_LINE}`, "      [--max-error-rate <0..1>] [--min-runs <n>]", "  omega runs cost [--since <30m|24h|7d|ISO>]"].join("\n");
    const target = resolveSubcommandHelp(["runs", "stats", "--help"], reference);
    expect(target?.documented).toEqual(["runs", "stats"]);
    expect(renderSubcommandHelpRows(reference, target!)).toEqual([
      "omega runs stats",
      "",
      "Latency, error rate and token totals for a window of Studio runs; gates exit 1 for CI.",
      "",
      `  ${RUNS_STATS_LINE}`,
      "      [--max-error-rate <0..1>] [--min-runs <n>]",
      "",
      "Example: omega runs stats --since 1h --max-p95 30 --max-error-rate 0.05",
      "",
      "Every public command: omega help --all"
    ]);
    // Another sub-command's page is unchanged.
    expect(renderSubcommandHelpRows(reference, resolveSubcommandHelp(["runs", "cost", "--help"], reference)!)).toEqual([
      "omega runs cost", "", "  omega runs cost [--since <30m|24h|7d|ISO>]", "", "Every public command: omega help --all"
    ]);
  });

  it("is listed in the usage with every option", () => {
    const line = RUNS_COMMAND_USAGE.find((l) => l.startsWith("omega runs stats"));
    expect(line).toBeDefined();
    for (const flag of ["--since", "--until", "--by", "--entry", "--status", "--json", "--csv", "--max-runs", "--concurrency", "--timeout", "--server", "--token-file",
      "--max-p50", "--max-p95", "--max-p99", "--max-error-rate", "--min-runs"]) {
      expect(line).toContain(flag);
    }
    expect(line).toContain("entry|day|status|model");
  });

  it("documents the percentile rule, the error-rate rule, the gates and the exit codes", async () => {
    let text = "";
    expect(await runsCommand(["--help"], { stdout: (chunk) => { text += chunk; } })).toBe(0);
    expect(text).toMatch(/stats reports/);
    expect(text).toMatch(/nearest-rank/);
    expect(text).toMatch(/cancelled[^.]*(left out|excluded)[^.]*(denominator|error rate)/i);
    expect(text).toMatch(/counts once per model/i);
    expect(text).toMatch(/--max-p95/);
    expect(text).toMatch(/no timing/);
    expect(text).toMatch(/stats exits 0 ok, 1/);
  });

  it("says latency is wall time that includes time waiting for a person, and that interrupted runs count as failures", async () => {
    let text = "";
    expect(await runsCommand(["--help"], { stdout: (chunk) => { text += chunk; } })).toBe(0);
    const stats = text.split("\n").find((l) => l.startsWith("stats reports")) ?? "";
    expect(stats).toMatch(/wall time/);
    expect(stats).toMatch(/includes time waiting for a person/);
    expect(stats).toMatch(/interrupted runs count as failures/i);
    expect(stats).toMatch(/cancelled runs[^.]*left out of[^.]*--min-runs[^.]*latency/i);
    expect(stats).toMatch(/\(unnamed\)/); expect(stats).toMatch(/\(unknown\)/);
    for (const option of ["--max-error-rate", "--min-runs"]) {
      expect(sourcesOf("runs", option).map((s) => s.authored ?? "").join(" "), option).toMatch(/interrupted/);
    }
  });

  it("says latency is the wall time from the first recorded event to the last, and names how stats and list --filter treat cancelled runs", async () => {
    let text = "";
    expect(await runsCommand(["--help"], { stdout: (chunk) => { text += chunk; } })).toBe(0);
    const lines = text.split("\n");
    const stats = lines.find((l) => l.startsWith("stats reports")) ?? "";
    const filter = lines.find((l) => l.startsWith("list --filter")) ?? "";
    expect(stats).toContain("wall time from the run's first recorded event to its last (includes time waiting for a person)");
    expect(stats).not.toMatch(/endedAt minus startedAt/);
    expect(stats).toMatch(/cancelled runs are left out of latency percentiles/i);
    expect(filter).toMatch(/cancelled runs have a latency/i);
  });

  it("prints no literal backslash-n in the stats paragraph", async () => {
    let text = "";
    expect(await runsCommand(["--help"], { stdout: (chunk) => { text += chunk; } })).toBe(0);
    const stats = text.split("\n").find((l) => l.startsWith("stats reports")) ?? "";
    expect(stats).toMatch(/stats exits 0 ok/);
    expect(stats).not.toContain("\\n");
  });

  it("has a help-option-sources row naming runs stats for every shared and new option", () => {
    for (const option of ["--by", "--csv", "--max-runs", "--concurrency", "--since", "--until", "--entry", "--status", "--timeout"]) {
      expect(sourcesOf("runs", option).map((s) => s.authored ?? "").join(" "), option).toMatch(/runs stats/);
    }
    for (const option of ["--max-p50", "--max-p95", "--max-p99", "--max-error-rate", "--min-runs"]) expect(sourcesOf("runs", option), option).not.toHaveLength(0);
  });
});

describe("omega runs stats refused runs", () => {
  it("counts refused runs in their own bucket, outside the error rate, --min-runs and the latency", async () => {
    const f = await fixture([...durations([2, 4]), run("alpha", "failed", 6), run("alpha", "refused", 1), run("alpha", "refused", 1)]);
    const r = await f.stats("--json", "--max-error-rate", "0.34", "--min-runs", "3");
    expect(r.code).toBe(0);
    const out = parse(r.text) as ReturnType<typeof parse> & { total: { refused: number } };
    expect(out.total).toMatchObject({ runs: 5, finished: 3, failed: 1, refused: 2, timed: 3, maxMs: 6000 });
    expect(out.total.errorRate).toBeCloseTo(1 / 3, 10);
    expect(out.total.statuses).toEqual({ succeeded: 2, failed: 1, refused: 2 });
  });

  it("accepts --status refused and reads only refused runs", async () => {
    const f = await fixture([...durations([2]), run("alpha", "refused", 1)]);
    const r = await f.stats("--json", "--status", "refused");
    expect(r.err).not.toMatch(/--status must be/);
    expect(f.seen.some((seen) => seen.path.includes("status=refused"))).toBe(true);
    expect((parse(r.text) as ReturnType<typeof parse> & { total: { refused: number } }).total).toMatchObject({ runs: 1, refused: 1, finished: 0, errorRate: null });
  });
});
