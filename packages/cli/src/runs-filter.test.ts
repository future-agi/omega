import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUNS_COMMAND_USAGE, runsCommand } from "./runs-command.js";
import { sourcesOf } from "./help-option-sources.js";
import { ownField } from "./own-fields.js";
import * as api from "./runs-filter.js";
import type { FilterRow as TestRow } from "./runs-filter.js";
import { scanFilteredRuns } from "./runs-filter-remote.js";

// `omega runs list --filter`: the parser and evaluator (pure), then the remote list wiring against a loopback fake Studio
// server that speaks GET /studio/v1/runs (newest first, status, limit and offset) and GET /studio/v1/runs/{id}.
// The clock is faked (Date only); no test waits on a real timer.

const RUN_ROW: TestRow = { id: "run-Alpha-1", status: "failed", entryId: "alpha", workflowId: "workflow-main", threadId: "thread-1", traceId: "trace-1",
  createdAt: "2026-03-10T10:00:00.000Z", updatedAt: "2026-03-10T10:05:00.000Z", latencyMs: 5001 };
const withRow = (patch: Partial<TestRow>): TestRow => ({ ...RUN_ROW, ...patch });

async function holds(source: string, row: TestRow = RUN_ROW): Promise<boolean> {
  return api.evaluateFilter(api.parseFilter(source), row);
}
async function refusal(source: string): Promise<{ message: string; position: number }> {
  try { api.parseFilter(source); } catch (error) {
    if (error instanceof api.FilterError) return { message: error.message, position: error.position };
    throw error;
  }
  throw new Error(`expected ${source} to be refused`);
}

describe("runs filter parser", () => {
  it("parses every function into a tree", async () => {
    expect(api.parseFilter("eq(status, \"failed\")")).toEqual({ type: "cmp", op: "eq", field: "status", value: "failed" });
    expect(api.parseFilter("neq(entry,\"a\")")).toEqual({ type: "cmp", op: "neq", field: "entry", value: "a" });
    expect(api.parseFilter("gt(latency, \"5s\")")).toEqual({ type: "cmp", op: "gt", field: "latency", value: 5000 });
    expect(api.parseFilter("gte(latency, \"5s\")")).toMatchObject({ op: "gte" });
    expect(api.parseFilter("lt(latency, \"5s\")")).toMatchObject({ op: "lt" });
    expect(api.parseFilter("lte(latency, \"5s\")")).toMatchObject({ op: "lte" });
    expect(api.parseFilter("in(status, [\"failed\", \"cancelled\"])")).toEqual({ type: "in", field: "status", values: ["failed", "cancelled"] });
    expect(api.parseFilter("has(thread)")).toEqual({ type: "has", field: "thread" });
    expect(api.parseFilter("search(\"Alpha\")")).toEqual({ type: "search", text: "alpha" });
    expect(api.parseFilter("not(has(trace))")).toEqual({ type: "not", arg: { type: "has", field: "trace" } });
  });

  it("parses and, or and deep nesting, with white space between tokens", async () => {
    expect(api.parseFilter(" and ( eq(entry,\"a\") ,\n or(has(thread),has(trace),eq(workflow,\"w\")) ) ")).toEqual({ type: "and", args: [
      { type: "cmp", op: "eq", field: "entry", value: "a" },
      { type: "or", args: [{ type: "has", field: "thread" }, { type: "has", field: "trace" }, { type: "cmp", op: "eq", field: "workflow", value: "w" }] }] });
  });

  it("reads the escapes \\\" and \\\\ in strings", async () => {
    expect(api.parseFilter("eq(entry, \"a\\\"b\\\\c\")")).toEqual({ type: "cmp", op: "eq", field: "entry", value: "a\"b\\c" });
  });

  it("reads latency durations 500ms, 5s, 2m and 1h, and refuses a bare number", async () => {
    const value = (text: string) => (api.parseFilter(`gt(latency, ${text})`) as { value: number }).value;
    expect(value("\"500ms\"")).toBe(500);
    expect(value("\"5s\"")).toBe(5000);
    expect(value("\"2m\"")).toBe(120000);
    expect(value("\"1h\"")).toBe(3600000);
    // A unitless number is refused: LangSmith reports latency in seconds, so "5" must not quietly mean 5 ms here.
    const refused = await refusal("gt(latency, 750)");
    expect(refused.position).toBe(13);
    expect(refused.message).toContain("write a duration such as \"5s\" or \"500ms\"");
  });

  it("reads ISO timestamps for created and updated, a bare date as UTC midnight", async () => {
    expect(api.parseFilter("gte(created, \"2026-03-10T00:00:00Z\")")).toEqual({ type: "cmp", op: "gte", field: "created", value: Date.parse("2026-03-10T00:00:00Z") });
    expect(api.parseFilter("lt(updated, \"2026-03-10\")")).toEqual({ type: "cmp", op: "lt", field: "updated", value: Date.parse("2026-03-10T00:00:00Z") });
  });

  it("maps the error status alias to failed and waiting_for_input to waiting", async () => {
    expect(api.parseFilter("eq(status, \"error\")")).toEqual({ type: "cmp", op: "eq", field: "status", value: "failed" });
    expect(api.parseFilter("in(status, [\"error\", \"waiting_for_input\"])")).toEqual({ type: "in", field: "status", values: ["failed", "waiting"] });
  });

  it.each([
    ["", 1, /expected a function/i],
    ["   ", 4, /expected a function/i],
    ["status", 7, /expected "\("/],
    ["foo(status)", 1, /unknown function/i],
    ["and(eq(status,\"failed\"))", 1, /at least 2/i],
    ["or(has(thread))", 1, /at least 2/i],
    ["not(has(thread), has(trace))", 16, /expected "\)"/],
    ["eq(status \"failed\")", 11, /expected ","/],
    ["eq(colour,\"x\")", 4, /unknown field/i],
    ["eq(status,\"failed\"", 19, /expected "\)"/],
    ["eq(status,\"failed\") x", 21, /unexpected text/i],
    ["eq(status,\"fail", 11, /unterminated string/i],
    ["eq(entry,\"a\\n\")", 12, /escape/i],
    ["eq(entry,'a')", 10, /double-quoted/i],
    ["gt(status,\"failed\")", 1, /gt works on created, updated and latency/i],
    ["lte(entry,\"a\")", 1, /lte works on created, updated and latency/i],
    ["eq(status,\"bogus\")", 11, /status/i],
    ["eq(entry,5)", 10, /needs a string/i],
    ["gt(latency,\"5 sec\")", 12, /duration/i],
    ["gt(latency,\"-5s\")", 12, /duration/i],
    ["gt(created,\"yesterday\")", 12, /ISO/i],
    ["gt(created,\"2026-02-30\")", 12, /calendar/i],
    ["in(status, \"failed\")", 12, /expected "\["/],
    ["in(status, [])", 13, /at least one value/i],
    ["in(status, [\"failed\",])", 22, /expected a value/i],
    ["has(status, \"x\")", 11, /expected "\)"/],
    ["search(status)", 8, /double-quoted/i],
    ["search(\"\")", 8, /empty/i],
    ["eq(status,)", 11, /expected a value/i],
    ["gt(latency,750)", 12, /write a duration such as "5s" or "500ms"/],
    ["in(latency,[5])", 13, /write a duration such as "5s" or "500ms"/]
  ])("refuses %j naming position %i", async (source, position, message) => {
    const refused = await refusal(source);
    expect(refused.position).toBe(position);
    expect(refused.message).toMatch(message);
    expect(refused.message).toContain(`position ${position}`);
  });

  it("never reads a prototype key as a function or a field name", async () => {
    for (const [source, position] of [["constructor(status)", 1], ["toString(status)", 1], ["__proto__(status)", 1], ["eq(__proto__,\"x\")", 4],
      ["eq(constructor,\"x\")", 4], ["has(hasOwnProperty)", 5], ["eq(toString,\"x\")", 4]] as const) {
      expect((await refusal(source)).position, source).toBe(position);
    }
  });

  it("limits the expression to 2000 characters", async () => {
    const within = `eq(entry,"${"x".repeat(1988)}")`;
    expect(within.length).toBe(2000);
    expect(() => api.parseFilter(within)).not.toThrow();
    const refused = await refusal(`eq(entry,"${"x".repeat(1989)}")`);
    expect(refused.position).toBe(2001);
    expect(refused.message).toMatch(/2000 characters/);
  });

  it("names the character position after a non-BMP character", async () => {
    // U+1F600 is one character but two UTF-16 code units; the x after the closing ")" is character 14.
    const refused = await refusal("eq(entry,\"\u{1F600}\")x");
    expect(refused.position).toBe(14);
    expect(refused.message).toContain("position 14");
  });

  it("counts the 2000-character limit in characters, not UTF-16 code units", async () => {
    const within = `eq(entry,"${"\u{1F600}".repeat(1988)}")`;
    expect(() => api.parseFilter(within)).not.toThrow();
    const refused = await refusal(`eq(entry,"${"\u{1F600}".repeat(1989)}")`);
    expect(refused.position).toBe(2001);
    expect(refused.message).toMatch(/2000 characters/);
  });

  it("limits nesting to 64 levels", async () => {
    const nested = (levels: number) => `${"not(".repeat(levels)}has(status)${")".repeat(levels)}`;
    expect(() => api.parseFilter(nested(63))).not.toThrow();
    const refused = await refusal(nested(64));
    expect(refused.position).toBe(257);
    expect(refused.message).toMatch(/64 levels/);
  });
});

describe("runs filter evaluator", () => {
  it("compares status, entry, workflow, thread and trace exactly", async () => {
    expect(await holds("eq(status,\"failed\")")).toBe(true);
    expect(await holds("eq(status,\"succeeded\")")).toBe(false);
    expect(await holds("neq(status,\"succeeded\")")).toBe(true);
    expect(await holds("eq(entry,\"alpha\")")).toBe(true);
    expect(await holds("eq(entry,\"ALPHA\")")).toBe(false);
    expect(await holds("eq(workflow,\"workflow-main\")")).toBe(true);
    expect(await holds("eq(thread,\"thread-1\")")).toBe(true);
    expect(await holds("eq(trace,\"trace-1\")")).toBe(true);
  });

  it("answers the error alias as failed and waiting_for_input as waiting", async () => {
    expect(await holds("eq(status,\"error\")")).toBe(true);
    expect(await holds("eq(status,\"error\")", withRow({ status: "succeeded" }))).toBe(false);
    expect(await holds("eq(status,\"waiting_for_input\")", withRow({ status: "waiting" }))).toBe(true);
  });

  it("compares latency with gt, gte, lt and lte at the limit", async () => {
    const at = withRow({ latencyMs: 5000 });
    expect(await holds("gt(latency,\"5s\")", at)).toBe(false);
    expect(await holds("gte(latency,\"5s\")", at)).toBe(true);
    expect(await holds("lt(latency,\"5s\")", at)).toBe(false);
    expect(await holds("lte(latency,\"5s\")", at)).toBe(true);
    expect(await holds("gt(latency,\"5s\")")).toBe(true);
    expect(await holds("eq(latency,\"5s\")", at)).toBe(true);
    expect(await holds("neq(latency,\"5s\")", at)).toBe(false);
  });

  it("compares created and updated as instants", async () => {
    expect(await holds("gte(created,\"2026-03-10T10:00:00Z\")")).toBe(true);
    expect(await holds("gt(created,\"2026-03-10T10:00:00Z\")")).toBe(false);
    expect(await holds("lt(updated,\"2026-03-10T10:06:00+00:00\")")).toBe(true);
    expect(await holds("eq(created,\"2026-03-10T12:00:00+02:00\")")).toBe(true);
  });

  it("treats a null field as matching only neq, and as absent for has and in", async () => {
    const bare = withRow({ threadId: null, entryId: null, latencyMs: null, traceId: "" });
    expect(await holds("eq(thread,\"thread-1\")", bare)).toBe(false);
    expect(await holds("neq(thread,\"thread-1\")", bare)).toBe(true);
    expect(await holds("has(thread)", bare)).toBe(false);
    expect(await holds("has(entry)", bare)).toBe(false);
    expect(await holds("has(trace)", bare)).toBe(false);
    expect(await holds("has(latency)", bare)).toBe(false);
    expect(await holds("has(status)", bare)).toBe(true);
    expect(await holds("in(entry,[\"alpha\"])", bare)).toBe(false);
    expect(await holds("gt(latency,\"1ms\")", bare)).toBe(false);
    expect(await holds("lt(latency,\"1h\")", bare)).toBe(false);
    expect(await holds("not(has(thread))", bare)).toBe(true);
  });

  it("answers in over its values", async () => {
    expect(await holds("in(status,[\"failed\",\"cancelled\"])")).toBe(true);
    expect(await holds("in(status,[\"succeeded\",\"cancelled\"])")).toBe(false);
    expect(await holds("in(status,[\"error\"])")).toBe(true);
    expect(await holds("in(entry,[\"beta\",\"alpha\"])")).toBe(true);
  });

  it("searches id, entry and workflow, ignoring case, and nothing else", async () => {
    expect(await holds("search(\"ALPHA\")")).toBe(true);
    expect(await holds("search(\"main\")")).toBe(true);
    expect(await holds("search(\"run-alpha\")")).toBe(true);
    expect(await holds("search(\"thread-1\")")).toBe(false);
    expect(await holds("search(\"trace-1\")")).toBe(false);
    expect(await holds("search(\"failed\")")).toBe(false);
  });

  it("combines with and, or and not", async () => {
    expect(await holds("and(eq(status,\"error\"), gt(latency,\"5s\"))")).toBe(true);
    expect(await holds("and(eq(status,\"error\"), gt(latency,\"6s\"))")).toBe(false);
    expect(await holds("or(eq(status,\"succeeded\"), gt(latency,\"5s\"))")).toBe(true);
    expect(await holds("or(eq(status,\"succeeded\"), gt(latency,\"6s\"))")).toBe(false);
    expect(await holds("not(eq(status,\"succeeded\"))")).toBe(true);
    expect(await holds("and(or(eq(entry,\"x\"),eq(entry,\"alpha\")), not(has(thread)))")).toBe(false);
  });

  it("says which expressions need run details and which status the server can filter", async () => {
    const parse = (source: string) => api.parseFilter(source);
    expect(api.filterUsesLatency(parse("eq(status,\"failed\")"))).toBe(false);
    expect(api.filterUsesLatency(parse("and(eq(status,\"failed\"), not(or(has(thread), gt(latency,\"1s\"))))"))).toBe(true);
    expect(api.filterUsesLatency(parse("has(latency)"))).toBe(true);
    // filterOutcome evaluates with latency unknown: true or false when the list row alone decides, undefined when latency does.
    expect(api.filterOutcome(parse("and(eq(entry,\"x\"), gt(latency,\"5s\"))"), RUN_ROW)).toBe(false);
    expect(api.filterOutcome(parse("and(eq(entry,\"alpha\"), gt(latency,\"5s\"))"), RUN_ROW)).toBeUndefined();
    expect(api.filterOutcome(parse("or(eq(entry,\"alpha\"), gt(latency,\"5s\"))"), RUN_ROW)).toBe(true);
    expect(api.filterOutcome(parse("and(gte(latency,\"1s\"), lte(latency,\"2s\"))"), RUN_ROW)).toBeUndefined();
    expect(api.filterOutcome(parse("not(has(latency))"), RUN_ROW)).toBeUndefined();
    expect(api.filterOutcome(parse("and(has(latency), not(has(latency)))"), RUN_ROW)).toBe(false);
    expect(api.filterOutcome(parse("or(has(latency), not(has(latency)))"), RUN_ROW)).toBe(true);
    expect(api.filterOutcome(parse("eq(status,\"failed\")"), RUN_ROW)).toBe(true);
    expect(api.filterServerStatus(parse("and(eq(status,\"error\"), gt(latency,\"1s\"))"))).toBe("failed");
    expect(api.filterServerStatus(parse("eq(status,\"running\")"))).toBe("running");
    expect(api.filterServerStatus(parse("and(has(thread), eq(status,\"waiting_for_input\"))"))).toBe("waiting");
    expect(api.filterServerStatus(parse("or(eq(status,\"failed\"), has(thread))"))).toBeUndefined();
    expect(api.filterServerStatus(parse("not(eq(status,\"failed\"))"))).toBeUndefined();
    expect(api.filterServerStatus(parse("and(not(eq(status,\"failed\")), has(thread))"))).toBeUndefined();
    expect(api.filterServerStatus(parse("neq(status,\"failed\")"))).toBeUndefined();
  });
});

describe("runs filter scan", () => {
  it("keeps --concurrency reads in flight when one read is slow", async () => {
    const item = (id: string): Record<string, unknown> => ({ id, workflowId: "workflow-main", traceId: `trace-${id}`, status: "failed", createdAt: NOW, updatedAt: NOW,
      lastCheckpointId: null, threadId: null, entryId: "alpha" });
    const started: string[] = [];
    let release: (ms: number) => void = () => undefined;
    const scan = scanFilteredRuns({ filter: api.parseFilter("gt(latency,\"1ms\")"), limit: 10, maxScan: 10, concurrency: 2 }, {
      page: async () => ({ rows: ["run-slow", "run-fast-1", "run-fast-2"].map(item), nextOffset: null }),
      latency: async (id) => {
        started.push(id);
        return id === "run-slow" ? new Promise<number>((done) => { release = done; }) : 1000;
      }
    });
    for (let turn = 0; turn < 20; turn++) await new Promise<void>((done) => { setImmediate(done); });
    // While the first read is still out, the second finished, so the third has started: two reads stay in flight.
    const before = [...started];
    release(5000);
    const result = await scan;
    expect(before).toEqual(["run-slow", "run-fast-1", "run-fast-2"]);
    // Matches still come back in list order.
    expect(result.found.map((found) => found.item["id"])).toEqual(["run-slow", "run-fast-1", "run-fast-2"]);
    expect(result.unreadable).toEqual([]);
  });
});

// ---- the remote list ----

const NOW = "2026-03-10T12:00:00.000Z";
const dirs: string[] = [], servers: Server[] = [];
const token = "SYNTHETICfilterToken0000TEST";
/**
 * `latencyMs` is the run view's endedAt minus startedAt (null: no end). `trace` overrides the trace id ("" while queued),
 * `started: false` is a run that never started (no startedAt anywhere), and `wall` sets the totals' wallMs when it should
 * differ from the view's latency.
 */
interface FakeRun {
  id: string; status: string; entry: string | null; thread: string | null; createdAt: string; latencyMs: number | null; workflow?: string;
  trace?: string; started?: boolean; wall?: number;
}
const run = (id: string, status: string, entry: string | null, createdAt: string, latencyMs: number | null, thread: string | null = null): FakeRun => ({ id, status, entry, thread, createdAt, latencyMs });
// Newest first, as the list route answers.
const RUNS: FakeRun[] = [
  run("run-01", "failed", "alpha", "2026-03-10T11:50:00.000Z", 9000, "thread-a"),
  run("run-02", "succeeded", "alpha", "2026-03-10T11:40:00.000Z", 1000),
  run("run-03", "failed", "beta", "2026-03-10T11:30:00.000Z", 2000),
  run("run-04", "running", "alpha", "2026-03-10T11:20:00.000Z", null),
  run("run-05", "failed", "alpha", "2026-03-10T11:10:00.000Z", 7000),
  run("run-06", "succeeded", "beta", "2026-03-10T11:00:00.000Z", 12000),
  run("run-07", "failed", "alpha", "2026-03-10T10:50:00.000Z", 300)
];
/** A run waiting for a worker: Studio reports its trace id empty and it has no start, so its run view does not validate. */
const QUEUED: FakeRun = { ...run("run-queued", "queued", "alpha", "2026-03-10T11:55:00.000Z", null), trace: "", started: false };
interface Options { rows?: FakeRun[]; pageSize?: number; failDetail?: (id: string) => number | undefined; hold?: number }
interface Seen { path: string; headers: Record<string, string | string[] | undefined> }

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(NOW)); });
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body));
}
const listItem = (r: FakeRun) => ({ id: r.id, workflowId: r.workflow ?? "workflow-main", traceId: r.trace ?? `trace-${r.id}`, status: r.status, createdAt: r.createdAt,
  updatedAt: r.createdAt, lastCheckpointId: null, threadId: r.thread, entryId: r.entry });
const endOf = (r: FakeRun): string | null => r.started === false || r.latencyMs === null ? null : new Date(Date.parse(r.createdAt) + r.latencyMs).toISOString();
const detailOf = (r: FakeRun) => ({ ...listItem(r), startedAt: r.started === false ? null : r.createdAt, endedAt: endOf(r),
  output: null, supersteps: 1, steps: [], checkpoints: [] });
/** GET /studio/v1/runs/{id}/totals, in the shape runs-cost.test.ts serves (StudioRunTotals): no calls, so no tokens and no cost. */
const totalsOf = (r: FakeRun) => {
  const startedAt = r.started === false ? null : r.createdAt, endedAt = endOf(r), wallMs = endedAt === null ? 0 : r.wall ?? r.latencyMs ?? 0;
  return { runId: r.id, status: r.status, live: startedAt !== null && endedAt === null, startedAt, endedAt,
    wallMs, agentMs: wallMs, humanWaitMs: 0, idleMs: 0, waits: 0, modelCalls: 0, toolCalls: 0, models: [],
    tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 }, cost: { usd: null, pricedCalls: 0, unpriced: [] }, steps: [] };
};

async function fixture(options: Options = {}) {
  const rows = options.rows ?? RUNS;
  const root = fileURLToPath(new URL("../../../.omega/runs-filter/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const seen: Seen[] = [];
  let inFlight = 0, maxInFlight = 0;
  const held: Array<() => void> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(Object.hasOwn(req, "url") ? ownField(req, "url") ?? "/" : "/", "http://fixture.invalid");
    seen.push({ path: `${url.pathname}${url.search}`, headers: { ...req.headers } });
    if (url.pathname === "/studio/v1/runs") {
      const status = url.searchParams.get("status"), limit = Number(url.searchParams.get("limit") ?? 1000), offset = Number(url.searchParams.get("offset") ?? 0);
      const matching = rows.filter((r) => status === null || status.split(",").includes(r.status));
      const size = Math.min(limit, options.pageSize ?? limit);
      const page = matching.slice(offset, offset + size), next = offset + page.length;
      json(res, 200, { runs: page.map(listItem), total: matching.length, nextOffset: next < matching.length ? next : null });
      return;
    }
    // The run view and the run totals share failDetail, hold and the in-flight count.
    const match = /^\/studio\/v1\/runs\/([^/]+)(\/totals)?$/.exec(url.pathname);
    const found = match === null ? undefined : rows.find((r) => r.id === decodeURIComponent(match[1]!));
    if (match === null || found === undefined) { json(res, 404, { error: { code: "not_found", message: "No such run." } }); return; }
    const totals = match[2] !== undefined;
    inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
    const answer = () => {
      inFlight -= 1;
      const failure = options.failDetail?.(found.id);
      if (failure !== undefined) json(res, failure, { error: { code: "internal", message: "The run could not be read." } });
      else json(res, 200, totals ? totalsOf(found) : detailOf(found));
    };
    if (options.hold === undefined) { answer(); return; }
    held.push(answer);
    if (held.length >= options.hold) held.splice(0).forEach((release) => release());
  });
  servers.push(server);
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); done(); }); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const invoke = async (...args: string[]) => {
    let text = "", err = "";
    const code = await runsCommand(args, { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; } });
    return { code, text, err };
  };
  const list = (...args: string[]) => invoke("list", ...args, "--server", url, "--token-file", tokenFile);
  const lists = () => seen.filter((s) => s.path.startsWith("/studio/v1/runs?")).map((s) => new URL(s.path, "http://fixture.invalid").searchParams);
  /** Reads of a run view (GET /studio/v1/runs/{id}) and of run totals (GET /studio/v1/runs/{id}/totals). */
  const details = () => seen.filter((s) => /^\/studio\/v1\/runs\/[^/?]+$/.test(s.path)).map((s) => s.path);
  const totals = () => seen.filter((s) => /^\/studio\/v1\/runs\/[^/?]+\/totals$/.test(s.path)).map((s) => s.path);
  return { url, tokenFile, seen, invoke, list, lists, details, totals, maxInFlight: () => maxInFlight };
}
const ids = (text: string): string[] => text.split("\n").filter((l) => l.length > 0);
const parse = (text: string) => JSON.parse(text) as { store: string; runs: Array<Record<string, unknown>>; scan: { scanned: number; matched: number; cut: boolean; limited: boolean } };

describe("runs list --filter against a Studio server", () => {
  it("pushes a top-level status down to the server and filters the rest on the client", async () => {
    const f = await fixture();
    const r = await f.list("--filter", "and(eq(status,\"error\"), eq(entry,\"alpha\"))", "--ids");
    expect(r.code).toBe(0);
    expect(ids(r.text)).toEqual(["run-01", "run-05", "run-07"]);
    expect(f.lists().every((q) => q.get("status") === "failed")).toBe(true);
    expect(f.details()).toEqual([]);
  });

  it("pushes --status down, and a lone eq(status, …) too", async () => {
    const f = await fixture();
    expect((await f.list("--filter", "eq(entry,\"beta\")", "--status", "succeeded", "--ids")).text).toBe("run-06\n");
    expect(f.lists()[0]!.get("status")).toBe("succeeded");
    const g = await fixture();
    expect(ids((await g.list("--filter", "eq(status,\"running\")", "--ids")).text)).toEqual(["run-04"]);
    expect(g.lists()[0]!.get("status")).toBe("running");
  });

  it("sends no status when the status test is under or, not or neq", async () => {
    const f = await fixture();
    const r = await f.list("--filter", "or(eq(status,\"running\"), eq(entry,\"beta\"))", "--ids");
    expect(ids(r.text)).toEqual(["run-03", "run-04", "run-06"]);
    expect(f.lists().every((q) => q.get("status") === null)).toBe(true);
  });

  it("filters across pages, newest first, advancing the offset", async () => {
    const f = await fixture({ pageSize: 2 });
    const r = await f.list("--filter", "eq(entry,\"alpha\")", "--ids");
    expect(ids(r.text)).toEqual(["run-01", "run-02", "run-04", "run-05", "run-07"]);
    expect(f.lists().map((q) => q.get("offset"))).toEqual(["0", "2", "4", "6"]);
  });

  it("stops at --limit matches and says so in --json", async () => {
    const f = await fixture({ pageSize: 2 });
    const r = await f.list("--filter", "eq(entry,\"alpha\")", "--limit", "2", "--json");
    expect(r.code).toBe(0);
    const out = parse(r.text);
    expect(out.runs.map((x) => x["id"])).toEqual(["run-01", "run-02"]);
    expect(out.scan).toEqual({ scanned: 2, matched: 2, cut: false, limited: true });
    expect(f.lists()).toHaveLength(1);
  });

  it("stops at --max-scan, names the cut in a line and in --json", async () => {
    const f = await fixture();
    const r = await f.list("--filter", "eq(entry,\"beta\")", "--max-scan", "4");
    expect(r.code).toBe(0);
    expect(r.text).toContain("run-03");
    expect(r.text).not.toContain("run-06");
    expect(r.text).toMatch(/Stopped at --max-scan 4 after reading 4 runs, newest first; older runs were not checked\./);
    expect(f.lists().every((q) => Number(q.get("limit")) <= 4)).toBe(true);
    const j = parse((await (await fixture()).list("--filter", "eq(entry,\"beta\")", "--max-scan", "4", "--json")).text);
    expect(j.scan).toEqual({ scanned: 4, matched: 1, cut: true, limited: false });
  });

  it("reads latency from each run's totals (wallMs), never the run view, and only then", async () => {
    const f = await fixture();
    const r = await f.list("--filter", "and(eq(status,\"error\"), gt(latency,\"5s\"))", "--ids");
    expect(r.code).toBe(0);
    expect(ids(r.text)).toEqual(["run-01", "run-05"]);
    // Only the failed runs the server listed are read, from their totals; none of the others, and no run view.
    expect(f.totals().sort()).toEqual(["/studio/v1/runs/run-01/totals", "/studio/v1/runs/run-03/totals", "/studio/v1/runs/run-05/totals", "/studio/v1/runs/run-07/totals"]);
    expect(f.details()).toEqual([]);
    // wallMs is the latency, even where the view's endedAt minus startedAt says otherwise.
    const w = await fixture({ rows: [{ ...run("run-wall", "failed", "alpha", "2026-03-10T11:50:00.000Z", 9000), wall: 2000 }] });
    expect(parse((await w.list("--filter", "has(latency)", "--json")).text).runs.map((x) => x["latencyMs"])).toEqual([2000]);
    const g = await fixture();
    await g.list("--filter", "eq(entry,\"alpha\")", "--ids");
    expect([...g.details(), ...g.totals()]).toEqual([]);
  });

  it("reads details at most --concurrency at a time and at most --max-scan runs", async () => {
    // Every run here has ended, so every one is read and the held reads pair up.
    const f = await fixture({ hold: 2, rows: RUNS.filter((r) => r.status !== "running") });
    const r = await f.list("--filter", "gt(latency,\"1ms\")", "--concurrency", "2", "--ids");
    expect(r.code).toBe(0);
    expect(f.maxInFlight()).toBe(2);
    const g = await fixture();
    await g.list("--filter", "gt(latency,\"1ms\")", "--max-scan", "3", "--ids");
    expect(g.totals()).toHaveLength(3);
  });

  it("treats a queued run (empty traceId, no start) as no latency, not unreadable, and exits 0", async () => {
    const f = await fixture({ rows: [QUEUED, RUNS[0]!] });
    const r = await f.list("--filter", "gt(latency,\"5s\")", "--ids");
    expect(r.code).toBe(0);
    expect(ids(r.text)).toEqual(["run-01"]);
    expect(r.err).toBe("");
    expect(f.totals()).toEqual(["/studio/v1/runs/run-01/totals"]);
    expect(f.details()).toEqual([]);
    expect(ids((await f.list("--filter", "not(has(latency))", "--ids")).text)).toEqual(["run-queued"]);
  });

  it("returns a queued run for or(eq(status, queued), gt(latency, 1s))", async () => {
    const f = await fixture({ rows: [QUEUED, RUNS[0]!, RUNS[6]!] });
    const r = await f.list("--filter", "or(eq(status,\"queued\"), gt(latency,\"1s\"))", "--ids");
    expect(r.code).toBe(0);
    expect(ids(r.text)).toEqual(["run-queued", "run-01"]);
    expect(f.totals().sort()).toEqual(["/studio/v1/runs/run-01/totals", "/studio/v1/runs/run-07/totals"]);
  });

  it("gives paused and waiting runs no latency, and never reads them", async () => {
    // Studio's run view ends a paused or waiting run at its last update, so the view would give them a latency.
    const rows = [run("run-waiting", "waiting", "alpha", "2026-03-10T11:58:00.000Z", 6000), run("run-paused", "paused", "alpha", "2026-03-10T11:57:00.000Z", 6000),
      run("run-interrupted", "interrupted", "alpha", "2026-03-10T11:56:00.000Z", 7000), RUNS[0]!];
    const f = await fixture({ rows });
    const r = await f.list("--filter", "gt(latency,\"5s\")", "--ids");
    expect(r.code).toBe(0);
    expect(ids(r.text)).toEqual(["run-interrupted", "run-01"]);
    expect(f.totals().sort()).toEqual(["/studio/v1/runs/run-01/totals", "/studio/v1/runs/run-interrupted/totals"]);
  });

  it("gives a cancelled run that never started no latency, read from its totals", async () => {
    const f = await fixture({ rows: [{ ...run("run-cancelled", "cancelled", "alpha", "2026-03-10T11:59:00.000Z", null), started: false }, RUNS[0]!] });
    const r = await f.list("--filter", "not(has(latency))", "--ids");
    expect(r.code).toBe(0);
    expect(ids(r.text)).toEqual(["run-cancelled"]);
    expect(f.totals().sort()).toEqual(["/studio/v1/runs/run-01/totals", "/studio/v1/runs/run-cancelled/totals"]);
  });

  it("does not match a run still going on latency, and shows latencyMs in --json", async () => {
    const f = await fixture();
    const r = await f.list("--filter", "or(lt(latency,\"1s\"), has(latency))", "--json");
    const out = parse(r.text);
    expect(out.runs.map((x) => x["id"])).not.toContain("run-04");
    const byId = new Map(out.runs.map((x) => [x["id"], x["latencyMs"]]));
    expect(byId.get("run-01")).toBe(9000);
    expect(byId.get("run-07")).toBe(300);
  });

  it("fails closed when a run's details cannot be read: names it, still prints the rest, exits 1", async () => {
    const f = await fixture({ failDetail: (id) => id === "run-05" ? 500 : undefined });
    const r = await f.list("--filter", "and(eq(status,\"failed\"), gt(latency,\"1s\"))", "--ids");
    expect(r.code).toBe(1);
    expect(ids(r.text)).toEqual(["run-01", "run-03"]);
    expect(r.err).toMatch(/1 run could not be read/);
    expect(r.err).toContain("run-05");
  });

  it("does not read a run the list row rules out, so its failed read cannot fail the scan", async () => {
    const f = await fixture({ failDetail: (id) => id === "run-03" ? 500 : undefined });
    const r = await f.list("--filter", "and(eq(entry,\"alpha\"), gt(latency,\"5s\"))", "--ids");
    expect(r.code).toBe(0);
    expect(ids(r.text)).toEqual(["run-01", "run-05"]);
    expect(f.details()).not.toContain("/studio/v1/runs/run-03");
    expect(f.details()).not.toContain("/studio/v1/runs/run-06");
    // The alpha runs that have ended are read from their totals; the running one has no latency and is not read.
    expect(f.totals().sort()).toEqual(["/studio/v1/runs/run-01/totals", "/studio/v1/runs/run-02/totals", "/studio/v1/runs/run-05/totals", "/studio/v1/runs/run-07/totals"]);
  });

  it("still reads a run an or() could pass on latency alone", async () => {
    const f = await fixture();
    await f.list("--filter", "or(eq(entry,\"beta\"), gt(latency,\"8s\"))", "--ids");
    expect(f.totals()).toContain("/studio/v1/runs/run-02/totals");
  });

  it("does not read, and still matches, a run the list row alone passes (or(eq(entry), gt(latency)))", async () => {
    const f = await fixture({ failDetail: (id) => id === "run-03" ? 500 : undefined });
    const r = await f.list("--filter", "or(eq(entry,\"beta\"), gt(latency,\"8s\"))", "--ids");
    expect(r.code).toBe(0);
    expect(ids(r.text)).toEqual(["run-01", "run-03", "run-06"]);
    expect(f.totals()).not.toContain("/studio/v1/runs/run-03/totals");
    expect(f.totals()).not.toContain("/studio/v1/runs/run-06/totals");
    expect(f.details()).toEqual([]);
  });

  it("omits latencyMs in --json for a run matched without a latency read", async () => {
    const f = await fixture();
    const out = parse((await f.list("--filter", "or(eq(entry,\"beta\"), gt(latency,\"8s\"))", "--json")).text);
    const byId = new Map(out.runs.map((x) => [x["id"], x]));
    expect(byId.get("run-01")?.["latencyMs"]).toBe(9000);
    expect(Object.hasOwn(byId.get("run-03") ?? {}, "latencyMs")).toBe(false);
  });

  it("prints one id per line with --ids, notes on stderr", async () => {
    const f = await fixture();
    const r = await f.list("--filter", "eq(entry,\"beta\")", "--ids", "--max-scan", "4");
    expect(r.text).toBe("run-03\n");
    expect(r.err).toMatch(/--max-scan 4/);
  });

  it("prints the same one-line rows as a plain list, then a count line", async () => {
    const f = await fixture();
    const r = await f.list("--filter", "eq(entry,\"beta\")");
    expect(r.code).toBe(0);
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts).
    expect(r.text).toMatch(/^ID {2,}STATUS {2,}AGENT {2,}STARTED {2,}STEPS {2,}COST\n/u);
    expect(r.text).toMatch(/\nrun-03  failed {2,}workflow-main  \d+[smhd] ago +unknown +unknown\n/u);
    expect(r.text).toMatch(/\nrun-06  succeeded  workflow-main  \d+[smhd] ago +unknown +unknown\n/u);
    expect(r.text).toMatch(/2 runs matched of 7 read\./);
  });

  it("says plainly when nothing matched", async () => {
    const f = await fixture();
    const r = await f.list("--filter", "eq(entry,\"gamma\")");
    expect(r.code).toBe(0);
    expect(r.text).toMatch(/no runs matched/i);
  });

  it("matches threads, traces and search text on the list row", async () => {
    const f = await fixture();
    expect(ids((await f.list("--filter", "eq(thread,\"thread-a\")", "--ids")).text)).toEqual(["run-01"]);
    expect(ids((await f.list("--filter", "has(thread)", "--ids")).text)).toEqual(["run-01"]);
    expect(ids((await f.list("--filter", "eq(trace,\"trace-run-03\")", "--ids")).text)).toEqual(["run-03"]);
    expect(ids((await f.list("--filter", "search(\"RUN-06\")", "--ids")).text)).toEqual(["run-06"]);
  });

  it("leaves a plain runs list exactly as it was", async () => {
    const f = await fixture();
    const r = await f.list();
    expect(r.code).toBe(0);
    expect(f.seen.map((s) => s.path)).toEqual(["/studio/v1/runs?limit=1000"]);
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts).
    const lines = r.text.split("\n");
    expect(lines[0]).toMatch(/^ID {2,}STATUS {2,}AGENT {2,}STARTED {2,}STEPS {2,}COST$/u);
    expect(lines.slice(1, -1).map((line) => line.split(/ {2,}/u))).toEqual(RUNS.map((x) => [x.id, x.status, "workflow-main", expect.stringMatching(/^\d+[smhd] ago$/u), "unknown", "unknown"]));
    expect(lines.at(-1)).toBe("");
    const j = parse((await f.list("--json")).text);
    expect(Object.keys(j).sort()).toEqual(["nextOffset", "runs", "store", "total"]);
  });

  it("never sends or prints the bearer beyond the authorization header", async () => {
    const f = await fixture({ rows: [{ ...RUNS[0]!, workflow: `workflow-${token}` }] });
    const r = await f.list("--filter", "has(entry)");
    expect(r.code).toBe(0);
    expect(r.text + r.err).not.toContain(token);
    const bad = await f.list("--filter", `eq(entry,"${token}"`);
    expect(bad.code).toBe(2);
    expect(bad.text + bad.err).not.toContain(token);
    expect(f.seen.every((s) => s.headers["authorization"] === `Bearer ${token}`)).toBe(true);
  });

  it("exits 2 for a bad expression before any request, naming the position", async () => {
    const f = await fixture();
    const r = await f.list("--filter", "and(eq(status,\"failed\"))");
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/Invalid --filter: .*at least 2.* position 1/);
    expect(f.seen).toEqual([]);
  });

  it("exits 2 for a latency number without a unit before any request, naming the position", async () => {
    const f = await fixture();
    const r = await f.list("--filter", "gt(latency,5)");
    expect(r.code).toBe(2);
    expect(r.err).toContain("position 12");
    expect(r.err).toContain("write a duration such as \"5s\" or \"500ms\"");
    expect(f.seen).toEqual([]);
  });

  it("exits 2 for bad options before any request", async () => {
    const f = await fixture();
    for (const extra of [["--ids", "--json"], ["--max-scan", "0"], ["--max-scan", "50001"], ["--concurrency", "17"], ["--timeout", "0"], ["--limit", "1001"]]) {
      const r = await f.list("--filter", "has(entry)", ...extra);
      expect(r.code, extra.join(" ")).toBe(2);
    }
    for (const extra of [["--ids"], ["--max-scan", "5"], ["--concurrency", "2"], ["--timeout", "5"]]) {
      const r = await f.list(...extra);
      expect(r.code, extra.join(" ")).toBe(2);
    }
    expect((await f.list("--filter", "has(entry)", "--filter", "has(entry)")).code).toBe(2);
    expect(f.seen).toEqual([]);
  });

  it("exits 2 for --filter on a local run store instead of ignoring it", async () => {
    const f = await fixture();
    const r = await f.invoke("list", "--filter", "has(entry)");
    expect(r.code).toBe(2);
    expect(r.text + r.err).toMatch(/--filter reads a Studio server/);
  });

  it("exits 2 for an unreadable token file and 1 for an unreachable server", async () => {
    const f = await fixture();
    const r = await f.invoke("list", "--filter", "has(entry)", "--server", f.url, "--token-file", `${f.tokenFile}.missing`);
    expect(r.code).toBe(2);
    const down = await f.invoke("list", "--filter", "has(entry)", "--server", "http://127.0.0.1:1", "--token-file", f.tokenFile);
    expect(down.code).toBe(1);
  });
});

describe("runs list --filter help", () => {
  it("is in the usage line and the help, with the grammar", async () => {
    const line = RUNS_COMMAND_USAGE.find((l) => l.startsWith("omega runs list") && l.includes("--filter"));
    expect(line).toBeDefined();
    for (const flag of ["--filter", "--max-scan", "--concurrency", "--ids", "--limit", "--timeout", "--server", "--token-file"]) expect(line).toContain(flag);
    let text = "";
    expect(await runsCommand(["--help"], { stdout: (chunk) => { text += chunk; } })).toBe(0);
    expect(text).toMatch(/--filter/);
    for (const word of ["and(", "or(", "not(", "eq", "neq", "gt", "gte", "lt", "lte", "in(", "has(", "search("]) expect(text).toContain(word);
    expect(text).toMatch(/latency/);
    expect(text).toMatch(/error[^\n]*failed/);
  });

  it("runs help shows the --filter grammar as its own 6 lines", async () => {
    let text = "";
    expect(await runsCommand(["--help"], { stdout: (chunk) => { text += chunk; } })).toBe(0);
    const lines = text.split("\n");
    const at = lines.indexOf("The --filter grammar:");
    expect(at).toBeGreaterThan(-1);
    const grammar = lines.slice(at + 1, at + 7);
    expect(grammar).toHaveLength(6);
    expect(grammar.every((line) => line.startsWith("  ") && line.trim().length > 0 && line.length <= 160)).toBe(true);
    expect(lines[at + 7]?.startsWith("  ")).toBe(false);
    // eq, neq and in also work on created and updated: the help must not say those take the ordered operators only.
    expect(text).not.toContain("gt, gte, lt and lte only");
  });

  it("runs list --filter help names the 64-value in limit", async () => {
    let text = "";
    expect(await runsCommand(["--help"], { stdout: (chunk) => { text += chunk; } })).toBe(0);
    expect(text).toContain("at most 64 values");
    expect(sourcesOf("runs", "--filter").map((source) => source.authored ?? "").join(" ")).toContain("at most 64 values");
  });

  it("has a help-option-sources row for --filter, and --max-scan, --ids and --concurrency name it", () => {
    expect(sourcesOf("runs", "--filter")).not.toHaveLength(0);
    for (const option of ["--max-scan", "--ids", "--concurrency"]) {
      expect(sourcesOf("runs", option).map((source) => source.authored ?? "").join(" "), option).toMatch(/runs list/);
    }
  });
});
