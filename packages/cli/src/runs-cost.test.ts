import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUNS_COMMAND_USAGE, runsCommand } from "./runs-command.js";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { sourcesOf } from "./help-option-sources.js";
import { ownField } from "./own-fields.js";

// Loopback fixtures for `omega runs cost`. They speak the two Studio routes the command reads: GET /studio/v1/runs
// (newest first, status, limit and offset, answering { runs, total, nextOffset }) and GET /studio/v1/runs/{id}/totals.
// The clock is faked (Date only), so a window is exact; no test waits on a real timer.
const NOW = "2026-03-10T12:00:00.000Z";
const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-cost-token-0123456789";

/** `unpriced` is how many calls had no price; by default one when `usd` is null (no call priced) and none otherwise. */
interface Row { reportedCalls?: number; id: string; entry: string | null; status: string; createdAt: string; usd: number | null; input: number; output: number; reasoning: number; wallMs: number; unpriced?: number }
const row = (id: string, entry: string | null, status: string, createdAt: string, usd: number | null, input: number, output: number, wallMs: number, reasoning = 0): Row =>
  ({ id, entry, status, createdAt, usd, input, output, reasoning, wallMs });
const RUNS: Row[] = [
  row("run-alpha-late-morning", "alpha", "running", "2026-03-10T11:30:00.000Z", 0.1, 10, 5, 60_000),
  row("run-alpha-morning", "alpha", "succeeded", "2026-03-10T10:00:00.000Z", 0.5, 1000, 200, 4000, 50),
  row("run-alpha-early-morning", "alpha", "succeeded", "2026-03-10T09:00:00.000Z", 0.25, 500, 100, 2000),
  row("run-beta-yesterday-evening", "beta", "failed", "2026-03-09T18:00:00.000Z", null, 0, 0, 1000),
  row("run-beta-yesterday-noon", "beta", "succeeded", "2026-03-09T13:00:00.000Z", 1, 2000, 400, 8000),
  row("run-alpha-two-days-ago", "alpha", "succeeded", "2026-03-08T12:00:00.000Z", 9, 90_000, 9000, 9000)
];
const listItem = (r: Row) => ({ id: r.id, workflowId: "workflow-main", traceId: `trace-${r.id}`, status: r.status, createdAt: r.createdAt,
  updatedAt: r.createdAt, lastCheckpointId: null, threadId: null, entryId: r.entry });
const unpricedOf = (r: Row): number => r.unpriced ?? (r.usd === null ? 1 : 0);
const totalsOf = (r: Row) => ({
  runId: r.id, status: r.status, live: r.status === "running", startedAt: r.createdAt, endedAt: r.status === "running" ? null : r.createdAt,
  wallMs: r.wallMs, agentMs: r.wallMs, humanWaitMs: 0, idleMs: 0, waits: 0, modelCalls: (r.usd === null ? 0 : 1) + unpricedOf(r), toolCalls: 0, models: ["model-main"],
  tokens: { input: r.input, output: r.output, reasoning: r.reasoning, total: r.input + r.output + r.reasoning, reportedCalls: r.reportedCalls ?? 1 },
  cost: { usd: r.usd, pricedCalls: r.usd === null ? 0 : 1, unpriced: unpricedOf(r) > 0 ? [{ model: "model-main", calls: unpricedOf(r), reason: "no-price", pricedNow: false }] : [] },
  steps: []
});
/** The fixture rows whose every call is priced. */
const PRICED = RUNS.filter((r) => unpricedOf(r) === 0);
interface Seen { method: string; path: string; headers: Record<string, string | string[] | undefined> }
// `dropAfterFirstList`: the run with this id leaves the list after the first list read (deleted, or no longer matching).
interface Options { rows?: Row[]; pageSize?: number; shiftSecondPage?: boolean; dropAfterFirstList?: string; failTotals?: (id: string) => number | undefined; hold?: number }

afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(NOW)); });
function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body));
}
async function fixture(options: Options = {}) {
  const rows = options.rows ?? RUNS;
  const root = fileURLToPath(new URL("../../../.omega/runs-cost/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const seen: Seen[] = [];
  let inFlight = 0, maxInFlight = 0, totalsSeen = 0, listReads = 0;
  const held: Array<() => void> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(Object.hasOwn(req, "url") ? ownField(req, "url") ?? "/" : "/", "http://fixture.invalid");
    seen.push({ method: Object.hasOwn(req, "method") ? ownField(req, "method") ?? "" : "", path: `${url.pathname}${url.search}`, headers: { ...req.headers } });
    if (url.pathname === "/studio/v1/runs") {
      const status = url.searchParams.get("status"), limit = Number(url.searchParams.get("limit") ?? 1000), offset = Number(url.searchParams.get("offset") ?? 0);
      listReads += 1;
      const matching = rows.filter((r) => (status === null || status.split(",").includes(r.status)) && !(listReads > 1 && r.id === options.dropAfterFirstList));
      const size = Math.min(limit, options.pageSize ?? limit);
      // A run created between two page reads pushes every later row down one place: the second page starts with the first page's last row.
      const from = options.shiftSecondPage === true && offset > 0 ? offset - 1 : offset;
      const page = matching.slice(from, from + size), next = offset + page.length;
      json(res, 200, { runs: page.map(listItem), total: matching.length, nextOffset: next < matching.length ? next : null });
      return;
    }
    const match = /^\/studio\/v1\/runs\/([^/]+)\/totals$/.exec(url.pathname);
    const found = match === null ? undefined : rows.find((r) => r.id === decodeURIComponent(match[1]!));
    if (found === undefined) { json(res, 404, { error: { code: "not_found", message: "No such run." } }); return; }
    totalsSeen += 1; inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
    const answer = () => {
      inFlight -= 1;
      const failure = options.failTotals?.(found.id);
      if (failure !== undefined) json(res, failure, { error: { code: "internal", message: "The totals could not be read." } });
      else json(res, 200, totalsOf(found));
    };
    if (options.hold === undefined) { answer(); return; }
    // Hold answers until `hold` requests are in flight at once (or no more can arrive), then release them together.
    held.push(answer);
    if (held.length >= options.hold || totalsSeen >= rows.length) for (const release of held.splice(0)) release();
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const invoke = async (args: string[]) => {
    let text = "", err = "";
    const code = await runsCommand(args, { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; } });
    return { code, text, err };
  };
  const cost = (...args: string[]) => invoke(["cost", ...args, "--server", url, "--token-file", tokenFile]);
  const profile = async () => {
    createProfile({ name: "active" }); setActiveProfile(process.env, "active");
    const file = join(profileHome(), "token"); await writeFile(file, token, { mode: 0o600 });
    setProfileConnection(process.env, "active", { studioServer: url, tokenFile: file }, captureProfileRequester());
  };
  const totalsPaths = () => seen.filter((s) => s.path.endsWith("/totals")).map((s) => s.path);
  return { dir, url, tokenFile, seen, invoke, cost, profile, totalsPaths, maxInFlight: () => maxInFlight };
}
const parse = (text: string) => JSON.parse(text) as { window: { since: string; until: string }; groups: Array<Record<string, unknown>>;
  total: Record<string, unknown>; top?: Array<Record<string, unknown>>; truncated: boolean; unreadable: number; incomplete?: number; unconfirmed?: boolean };
const keys = (groups: Array<Record<string, unknown>>) => groups.map((g) => g.key);
/** A usage refusal of this command: exit 2 with its own diagnostic, not another command's answer. */
const refused = (r: { code: number; text: string; err: string }, what?: RegExp): void => {
  expect(r.code).toBe(2); expect(r.text).not.toContain("unknown runs action"); expect(r.err).not.toContain("Remote runs support list"); expect(r.err).toMatch(/^error: \S/);
  if (what !== undefined) expect(r.err).toMatch(what);
};

describe("omega runs cost grouping", () => {
  it("groups the last 24 hours by entry by default and totals them", async () => {
    const f = await fixture();
    const r = await f.cost("--json");
    expect(r.code).toBe(0); expect(r.err).toBe("");
    const out = parse(r.text);
    expect(out.window).toEqual({ since: "2026-03-09T12:00:00.000Z", until: NOW });
    expect(keys(out.groups).sort()).toEqual(["alpha", "beta"]);
    const alpha = out.groups.find((g) => g.key === "alpha")!, beta = out.groups.find((g) => g.key === "beta")!;
    expect(alpha).toMatchObject({ runs: 3, tokensIn: 1510, tokensOut: 355, costUsd: 0.85 });
    expect(beta).toMatchObject({ runs: 2, tokensIn: 2000, tokensOut: 400, costUsd: 1 });
    expect(out.total).toMatchObject({ runs: 5, tokensIn: 3510, tokensOut: 755, costUsd: 1.85 });
    expect(out.truncated).toBe(false); expect(out.unreadable).toBe(0);
  });

  it("groups by day in UTC", async () => {
    const f = await fixture();
    const out = parse((await f.cost("--by", "day", "--json")).text);
    expect(keys(out.groups).sort()).toEqual(["2026-03-09", "2026-03-10"]);
    expect(out.groups.find((g) => g.key === "2026-03-10")).toMatchObject({ runs: 3, costUsd: 0.85 });
    expect(out.groups.find((g) => g.key === "2026-03-09")).toMatchObject({ runs: 2, costUsd: 1 });
  });

  it("groups by status", async () => {
    const f = await fixture();
    const out = parse((await f.cost("--by", "status", "--json")).text);
    expect(keys(out.groups).sort()).toEqual(["failed", "running", "succeeded"]);
    expect(out.groups.find((g) => g.key === "succeeded")).toMatchObject({ runs: 3, costUsd: 1.75 });
  });

  it("groups by entry and day when --by is given twice", async () => {
    const f = await fixture();
    const out = parse((await f.cost("--by", "entry", "--by", "day", "--json")).text);
    expect(keys(out.groups).sort()).toEqual(["alpha / 2026-03-10", "beta / 2026-03-09"]);
    expect(out.groups.find((g) => g.key === "alpha / 2026-03-10")).toMatchObject({ runs: 3, costUsd: 0.85 });
  });

  it("keeps unknown usage out of display totals but passes a zero budget for a fully priced free run", async () => {
    const missing = { ...row("run-missing-usage", "missing", "succeeded", "2026-03-10T10:00:00.000Z", 0, 0, 0, 400), reportedCalls: 0 };
    const free = row("run-free", "free", "succeeded", "2026-03-10T10:00:00.000Z", 0, 4, 1, 400);
    const f = await fixture({ rows: [missing, free] });
    const unknown = await f.cost("--entry", "missing", "--budget", "0");
    expect(unknown.code).toBe(0);
    expect(unknown.err).toBe("");
    expect(unknown.text).toContain("cost unknown (no call reported tokens)");
    expect(unknown.text).not.toContain("$0");
    const result = JSON.parse((await f.cost("--top", "2", "--json")).text);
    expect(result.groups).toEqual(expect.arrayContaining([expect.objectContaining({ key: "missing", costUsd: null }), expect.objectContaining({ key: "free", costUsd: 0 })]));
    expect(result.top).toEqual([expect.objectContaining({ id: "run-free" })]);
  });

  it("shows money unrounded, a lower bound naming unpriced calls, n/a for a group with no priced call, and a total row", async () => {
    const f = await fixture();
    const r = await f.cost("--entry", "beta", "--status", "failed");
    expect(r.code).toBe(0);
    expect(r.text).toMatch(/^GROUP\s+RUNS\s+TOKENS IN\s+TOKENS OUT\s+COST USD\s+P50\s+P95$/m);
    expect(r.text).toMatch(/^beta\s+1\s+0\s+0\s+n\/a \(1 unpriced call: model-main, no-price; set one with PUT \/studio\/v1\/prices\/model-main\)\s+1\.0s\s+1\.0s$/m);
    expect(r.text).toMatch(/^TOTAL\s+1\s+0\s+0\s+n\/a \(1 unpriced call: model-main, no-price; set one with PUT \/studio\/v1\/prices\/model-main\)\s/m);
    const all = await f.cost();
    expect(all.text).toMatch(/^alpha\s+3\s+1510\s+355\s+\$0\.85\s/m);
    expect(all.text).toMatch(/^TOTAL\s+5\s+3510\s+755\s+≥ \$1\.85 \(1 unpriced call: model-main, no-price; set one with PUT \/studio\/v1\/prices\/model-main\)\s/m);
    const idle = await fixture({ rows: [{ ...row("run-idle-one", "idle", "succeeded", "2026-03-10T10:00:00.000Z", null, 0, 0, 1000), unpriced: 0 }] });
    const none = await idle.cost();
    expect(none.code).toBe(0); expect(none.err).toBe("");
    expect(none.text).toMatch(/^idle\s+1\s+0\s+0\s+n\/a\s+1\.0s\s+1\.0s$/m);
    expect(none.text).toMatch(/^TOTAL\s+1\s+0\s+0\s+n\/a\s/m);
  });

  it("refuses --by model, because Studio's totals carry no per-model cost, before any request", async () => {
    const f = await fixture();
    refused(await f.cost("--by", "model"), /entry, day or status/);
    expect(f.seen).toHaveLength(0);
  });
});

describe("omega runs cost window and reads", () => {
  it("cuts the window by --since and reads totals only for the runs inside it", async () => {
    const f = await fixture();
    const out = parse((await f.cost("--since", "2h", "--json")).text);
    expect(out.window.since).toBe("2026-03-10T10:00:00.000Z");
    expect(out.total.runs).toBe(2);
    expect(f.totalsPaths().sort()).toEqual(["/studio/v1/runs/run-alpha-late-morning/totals", "/studio/v1/runs/run-alpha-morning/totals"]);
  });

  it("accepts ISO times and cuts --until exclusively", async () => {
    const f = await fixture();
    const out = parse((await f.cost("--since", "2026-03-09T00:00:00Z", "--until", "2026-03-10T10:00:00Z", "--json")).text);
    expect(out.window).toEqual({ since: "2026-03-09T00:00:00.000Z", until: "2026-03-10T10:00:00.000Z" });
    expect(out.total.runs).toBe(3);
  });

  it("stops paging at the first page that reaches past the window", async () => {
    const f = await fixture({ pageSize: 2 });
    const out = parse((await f.cost("--json")).text);
    expect(out.total.runs).toBe(5);
    const lists = f.seen.filter((s) => s.path.startsWith("/studio/v1/runs?"));
    expect(lists.map((s) => new URL(s.path, "http://x").searchParams.get("offset"))).toEqual(["0", "2", "4"]);
  });

  it("sends --status to the server and filters --entry on the client", async () => {
    const f = await fixture();
    const out = parse((await f.cost("--status", "succeeded", "--entry", "alpha", "--json")).text);
    expect(out.total.runs).toBe(2);
    expect(f.seen.some((s) => /[?&]status=succeeded(&|$)/.test(s.path))).toBe(true);
    expect(f.seen.every((s) => !s.path.includes("entry="))).toBe(true);
  });

  it("notes truncation when --max-runs ends the read early", async () => {
    const f = await fixture();
    const r = await f.cost("--max-runs", "2");
    expect(r.code).toBe(0);
    expect(r.text).toMatch(/--max-runs 2/);
    expect(r.text).toMatch(/newest 2 runs/);
    const out = parse((await f.cost("--max-runs", "2", "--json")).text);
    expect(out.truncated).toBe(true); expect(out.total.runs).toBe(2);
  });

  it("lists the n most expensive runs with --top and leaves out runs with no cost", async () => {
    const f = await fixture();
    const out = parse((await f.cost("--top", "2", "--json")).text);
    expect(out.top).toEqual([
      { id: "run-beta-yesterday-noon", entry: "beta", status: "succeeded", costUsd: 1, tokensIn: 2000, tokensOut: 400, durationMs: 8000 },
      { id: "run-alpha-morning", entry: "alpha", status: "succeeded", costUsd: 0.5, tokensIn: 1000, tokensOut: 250, durationMs: 4000 }
    ]);
    const table = await f.cost("--top", "1");
    expect(table.text).toMatch(/run-beta-yesterday-noon\s+beta\s+succeeded\s+\$1\.00\s+2000\s+400\s+8\.0s/);
  });

  it("counts a run still going as in progress, with its cost so far, and does not call it unreadable when its totals fail", async () => {
    const f = await fixture({ failTotals: (id) => id === "run-alpha-late-morning" ? 500 : undefined });
    const out = parse((await f.cost("--json")).text);
    expect(out.unreadable).toBe(0); expect(out.total.inProgress).toBe(1);
    const g = await fixture();
    const live = parse((await g.cost("--json")).text);
    expect(live.total).toMatchObject({ inProgress: 1, costUsd: 1.85 });
  });

  it("counts a run once when a page repeats a row the previous page ended with", async () => {
    const f = await fixture({ pageSize: 2, shiftSecondPage: true });
    const out = parse((await f.cost("--json", "--top", "5")).text);
    expect(out.total).toMatchObject({ runs: 5, costUsd: 1.85 });
    expect(new Set(out.top!.map((t) => t.id)).size).toBe(out.top!.length);
  });

  it("marks the window unconfirmed when the run list's total falls while it is paged", async () => {
    // The first page holds the newest run; it then leaves the list, every later row moves up one place, and the
    // second page starts past a run that was never read.
    const options = { rows: PRICED, pageSize: 2, dropAfterFirstList: "run-alpha-late-morning" };
    const gate = await (await fixture(options)).cost("--budget", "100");
    expect(gate.code).toBe(1);
    expect(gate.err).toBe("Runs left the run list while it was read, so some may have been skipped; the budget cannot be confirmed.\n");
    const plain = await (await fixture(options)).cost();
    expect(plain.code).toBe(0);
    expect(plain.err).toBe("The run list's total fell from 5 to 4 while it was read, so runs may be missing from these totals.\n");
    const out = parse((await (await fixture(options)).cost("--json")).text);
    expect(out.unconfirmed).toBe(true);
    expect(parse((await (await fixture({ rows: PRICED, pageSize: 2 })).cost("--json")).text).unconfirmed).toBe(false);
  });

  it("refuses a run id of '.', '..' or one holding '/' before any totals request and counts it as unreadable", async () => {
    const rows = [
      row(".", "alpha", "succeeded", "2026-03-10T10:00:00.000Z", 0.5, 10, 5, 1000),
      row("..", "alpha", "succeeded", "2026-03-10T09:00:00.000Z", 0.5, 10, 5, 1000),
      row("a/b", "alpha", "succeeded", "2026-03-10T08:00:00.000Z", 0.5, 10, 5, 1000),
      row("run-fine-one", "alpha", "succeeded", "2026-03-10T07:00:00.000Z", 0.25, 10, 5, 1000)
    ];
    const f = await fixture({ rows });
    const out = parse((await f.cost("--json")).text);
    expect(out.unreadable).toBe(3);
    expect(out.total).toMatchObject({ runs: 4, unreadable: 3, costUsd: 0.25 });
    expect(f.totalsPaths()).toEqual(["/studio/v1/runs/run-fine-one/totals"]);
    expect(f.seen.every((s) => s.path.startsWith("/studio/v1/runs?") || s.path === "/studio/v1/runs/run-fine-one/totals")).toBe(true);
  });

  it("prints p50 and p95 over the finished runs of a group", async () => {
    const f = await fixture();
    const out = parse((await f.cost("--json")).text);
    expect(out.groups.find((g) => g.key === "alpha")).toMatchObject({ p50Ms: 2000, p95Ms: 4000 });
    expect(out.groups.find((g) => g.key === "beta")).toMatchObject({ p50Ms: 1000, p95Ms: 8000 });
  });
});

describe("omega runs cost budget gate", () => {
  it("uses recorded spend for the budget even if no call reported tokens", async () => {
    const recorded = { ...row("run-recorded", "alpha", "succeeded", "2026-03-10T10:00:00.000Z", 0.25, 0, 0, 400), reportedCalls: 0 };
    const missing = { ...row("run-unpriced", "beta", "succeeded", "2026-03-10T10:00:00.000Z", null, 0, 0, 400), reportedCalls: 0 };
    const f = await fixture({ rows: [recorded, missing] });
    const over = await f.cost("--entry", "alpha", "--budget", "0");
    expect(over.code).toBe(1);
    // L4h prints the budget line with exactMoney; its own test "exits 1 over the budget and says so on one line" pins
    // `Spend $1.85 over the budget $1.50 for ...`.
    expect(over.err).toMatch(/^Spend \$0\.25 over the budget/);
    expect(over.text).toContain("cost unknown (no call reported tokens)");
    const unpriced = await f.cost("--entry", "beta", "--budget", "10");
    expect(unpriced.code).toBe(1);
    expect(unpriced.err).toContain("incomplete (unpriced model calls); the budget cannot be confirmed");
  });

  it("exits 1 over the budget and says so on one line", async () => {
    const f = await fixture();
    const r = await f.cost("--budget", "1.5");
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^Spend \$1\.85 over the budget \$1\.50 for 2026-03-09T12:00:00\.000Z to 2026-03-10T12:00:00\.000Z\.$/m);
  });

  it("fails closed when a run's totals carry unpriced calls, and exits 0 at the budget and below it when every call is priced", async () => {
    const f = await fixture();
    const r = await f.cost("--budget", "100");
    expect(r.code).toBe(1);
    expect(r.err).toBe("Cost of 1 runs is incomplete (unpriced model calls); the budget cannot be confirmed.\n");
    const priced = await fixture({ rows: PRICED });
    expect((await priced.cost("--budget", "1.85")).code).toBe(0);
    const below = await priced.cost("--budget", "100");
    expect(below.code).toBe(0); expect(below.err).toBe("");
  });

  it("fails closed on a partly priced run and shows its cost as a lower bound, while a run with no calls stays $0", async () => {
    const rows = [
      row("run-priced-one", "alpha", "succeeded", "2026-03-10T10:00:00.000Z", 0.25, 10, 5, 1000),
      { ...row("run-partly-one", "alpha", "succeeded", "2026-03-10T09:00:00.000Z", 0.5, 20, 10, 2000), unpriced: 2 },
      { ...row("run-nocalls-one", "beta", "succeeded", "2026-03-10T08:00:00.000Z", null, 0, 0, 500), unpriced: 0 }
    ];
    const f = await fixture({ rows });
    const gate = await f.cost("--budget", "100");
    expect(gate.code).toBe(1);
    expect(gate.err).toBe("Cost of 1 runs is incomplete (unpriced model calls); the budget cannot be confirmed.\n");
    const out = parse((await f.cost("--json")).text);
    expect(out.incomplete).toBe(1);
    expect(out.groups.find((g) => g.key === "alpha")).toMatchObject({ runs: 2, costUsd: 0.75, costIncomplete: 1 });
    expect(out.groups.find((g) => g.key === "beta")).toMatchObject({ runs: 1, costUsd: null, costIncomplete: 0 });
    expect(out.total).toMatchObject({ runs: 3, costUsd: 0.75, costIncomplete: 1 });
    const shown = await f.cost("--top", "2");
    expect(shown.code).toBe(0); expect(shown.err).toBe("");
    expect(shown.text).toMatch(/^alpha\s+2\s+30\s+15\s+≥ \$0\.75 \(2 unpriced calls: model-main, no-price; set one with PUT \/studio\/v1\/prices\/model-main\)\s/m);
    expect(shown.text).toMatch(/^beta\s+1\s+0\s+0\s+n\/a\s/m);
    expect(shown.text).toMatch(/run-partly-one\s+alpha\s+succeeded\s+≥ \$0\.50 \(2 unpriced calls: model-main, no-price; set one with PUT \/studio\/v1\/prices\/model-main\)\s/);
    expect(shown.text).toMatch(/run-priced-one\s+alpha\s+succeeded\s+\$0\.25\s/);
    const idle = await fixture({ rows: [rows[0]!, rows[2]!] });
    const within = await idle.cost("--budget", "1");
    expect(within.code).toBe(0); expect(within.err).toBe("");
  });

  it("fails closed when a run's cost cannot be read and a budget is set", async () => {
    const f = await fixture({ failTotals: (id) => id === "run-alpha-morning" ? 500 : undefined });
    const r = await f.cost("--budget", "100");
    expect(r.code).toBe(1);
    expect(r.err).toContain("Cost of 1 runs could not be read; the budget cannot be confirmed.");
  });

  it("fails closed when a run still going has no readable totals and a budget is set", async () => {
    const f = await fixture({ failTotals: (id) => id === "run-alpha-late-morning" ? 500 : undefined });
    const r = await f.cost("--budget", "100");
    expect(r.code).toBe(1);
    expect(r.err).toContain("Cost of 1 runs could not be read; the budget cannot be confirmed.");
    const plain = await f.cost();
    expect(plain.code).toBe(0);
    expect(plain.err.split("run-alpha-late-morning")).toHaveLength(2);
  });

  it("names an unreadable run once on stderr without a budget and still exits 0", async () => {
    const f = await fixture({ failTotals: (id) => id === "run-alpha-morning" ? 500 : undefined });
    const r = await f.cost();
    expect(r.code).toBe(0);
    expect(r.err.split("run-alpha-morning")).toHaveLength(2);
    expect(r.err).toMatch(/1 runs? could not be read/);
    const out = parse((await f.cost("--json")).text);
    expect(out.unreadable).toBe(1); expect(out.total).toMatchObject({ runs: 5, unreadable: 1 });
  });

  it("names a run whose usd cannot be converted as unreadable and still finishes", async () => {
    // 1e300 is finite JSON, but 1e300 dollars in picodollars is not a number a BigInt can hold.
    const rows = [row("run-usd-absurd", "alpha", "succeeded", "2026-03-10T10:00:00.000Z", 1e300, 10, 5, 1000),
      row("run-usd-plain", "alpha", "succeeded", "2026-03-10T09:00:00.000Z", 0.25, 10, 5, 2000)];
    const f = await fixture({ rows });
    const r = await f.cost();
    expect(r.code).toBe(0);
    expect(r.err).toBe("1 run could not be read: run-usd-absurd.\n");
    expect(r.text).toMatch(/^TOTAL\s+2 \(1 unreadable\)\s+10\s+5\s+≥ \$0\.25\s/m);
    const budget = await f.cost("--budget", "100");
    expect(budget.code).toBe(1);
    expect(budget.err).toContain("Cost of 1 runs could not be read; the budget cannot be confirmed.");
  });

  it("fails closed when --max-runs left runs out and the spend seen is within the budget", async () => {
    const f = await fixture();
    const r = await f.cost("--max-runs", "2", "--budget", "100");
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/budget cannot be confirmed/);
  });
});

describe("omega runs cost output", () => {
  it("writes csv with a header, one row per group, RFC 4180 quoting and a guard against formulas", async () => {
    const rows = [
      row("run-formula-one", "=SUM(A1:A9)", "succeeded", "2026-03-10T10:00:00.000Z", 0.5, 10, 5, 1000),
      row("run-comma-one", "tool, \"quoted\"", "succeeded", "2026-03-10T09:00:00.000Z", 0.25, 10, 5, 1000),
      row("run-plain-one", "+cmd", "succeeded", "2026-03-10T08:00:00.000Z", 0.125, 10, 5, 1000)
    ];
    const f = await fixture({ rows });
    const r = await f.cost("--csv");
    expect(r.code).toBe(0);
    const lines = r.text.trimEnd().split("\r\n");
    expect(lines[0]).toBe("group,runs,tokens_in,tokens_out,cost_usd,p50_ms,p95_ms");
    expect(lines).toHaveLength(4);
    expect(lines).toContain("'=SUM(A1:A9),1,10,5,0.5,1000,1000");
    expect(lines).toContain("\"tool, \"\"quoted\"\"\",1,10,5,0.25,1000,1000");
    expect(lines).toContain("'+cmd,1,10,5,0.125,1000,1000");
  });

  it("makes a formula inert in csv when a space or a tab comes before it", async () => {
    const rows = [
      row("run-space-one", " =SUM(1)", "succeeded", "2026-03-10T10:00:00.000Z", 0.5, 10, 5, 1000),
      row("run-tab-one", "\t=SUM(2)", "succeeded", "2026-03-10T09:00:00.000Z", 0.25, 10, 5, 1000)
    ];
    const f = await fixture({ rows });
    const r = await f.cost("--csv");
    expect(r.code).toBe(0);
    const lines = r.text.trimEnd().split("\r\n");
    expect(lines).toHaveLength(3);
    expect(lines).toContain("' =SUM(1),1,10,5,0.5,1000,1000");
    expect(lines).toContain("' =SUM(2),1,10,5,0.25,1000,1000");
  });

  it("refuses --json together with --csv", async () => {
    const f = await fixture();
    refused(await f.cost("--json", "--csv"), /--json|--csv/);
    expect(f.seen).toHaveLength(0);
  });

  it("never prints the bearer, even when the server echoes it in a value", async () => {
    const rows = [row("run-echo-one", `entry-${token}`, "succeeded", "2026-03-10T10:00:00.000Z", 0.5, 10, 5, 1000)];
    const f = await fixture({ rows });
    for (const extra of [[], ["--json"], ["--csv"], ["--top", "1"]]) {
      const r = await f.cost(...extra);
      expect(r.code).toBe(0); expect(r.text).toContain("entry-");
      expect(`${r.text}${r.err}`).not.toContain(token);
    }
    const key = "registered-credential-words-for-the-mask";
    const keyed = await fixture({ rows: [row("run-key-one", key, "succeeded", "2026-03-10T10:00:00.000Z", 0.5, 10, 5, 1000)] });
    vi.stubEnv("FIXTURE_API_KEY", key);
    const r = await keyed.cost();
    expect(r.code).toBe(0); expect(r.text).toContain("TOTAL");
    expect(r.text).not.toContain(key);
  });

  it("cuts a long server value and strips control characters before printing it", async () => {
    const entry = `entry-${"long".repeat(200)}\u001b[31m`;
    const f = await fixture({ rows: [row("run-long-one", entry, "succeeded", "2026-03-10T10:00:00.000Z", 0.5, 10, 5, 1000)] });
    const r = await f.cost();
    expect(r.code).toBe(0); expect(r.text).toContain("entry-longlong");
    expect(r.text).not.toContain("\u001b");
    expect(Math.max(...r.text.split("\n").map((l) => l.length))).toBeLessThan(400);
  });
});

describe("omega runs cost connection and usage", () => {
  it("validates every option before any request and exits 2", async () => {
    const f = await fixture();
    for (const bad of [["--since", "yesterday"], ["--since", "0h"], ["--since", "1h", "--until", "2h"], ["--by", "size"], ["--by", "entry", "--by", "entry"],
      ["--by", "entry", "--by", "day", "--by", "status"], ["--top", "0"], ["--top", "x"], ["--budget", "-1"], ["--budget", "abc"], ["--max-runs", "0"],
      ["--max-runs", "50001"], ["--concurrency", "0"], ["--concurrency", "17"], ["--timeout", "0"], ["--status", "sleeping"], ["--entry", ""], ["--bogus", "1"],
      ["extra"], ["--since"]]) {
      refused(await f.cost(...bad));
    }
    expect(f.seen).toHaveLength(0);
  });

  it("exits 3 when the server cannot be reached or answers an error for the list", async () => {
    const f = await fixture();
    const dead = await f.invoke(["cost", "--server", "http://127.0.0.1:1", "--token-file", f.tokenFile]);
    expect(dead.code).toBe(3); expect(dead.err).toMatch(/^error: \S/);
    expect(dead.text).toBe("");
  });

  it("reads over a profile connection and is read-only", async () => {
    const f = await fixture();
    await f.profile();
    const r = await f.invoke(["cost", "--json"]);
    expect(r.code).toBe(0);
    expect(f.seen.every((s) => s.method === "GET")).toBe(true);
    expect(f.seen[0]!.headers.authorization).toBe(`Bearer ${token}`);
  });

  it("asks for runs without a bearer in the URL, a status only when given, and the largest page", async () => {
    const f = await fixture();
    await f.cost("--json");
    expect(f.seen[0]!.path).toBe("/studio/v1/runs?limit=1000&offset=0");
  });

  it("reads at most --concurrency totals at once", async () => {
    const rows = Array.from({ length: 10 }, (_v, i) => row(`run-parallel-${String(i).padStart(2, "0")}`, "alpha", "succeeded", `2026-03-10T10:${String(10 + i)}:00.000Z`, 0.01, 1, 1, 100));
    const f = await fixture({ rows, hold: 3 });
    const r = await f.cost("--concurrency", "3", "--json");
    expect(r.code).toBe(0);
    expect(parse(r.text).total.runs).toBe(10);
    expect(f.maxInFlight()).toBe(3);
  });
});

describe("omega runs cost help", () => {
  it("is listed in the usage with the gate and the option set", () => {
    const line = RUNS_COMMAND_USAGE.find((l) => l.startsWith("omega runs cost"));
    expect(line).toBeDefined();
    for (const flag of ["--since", "--until", "--by", "--entry", "--status", "--top", "--budget", "--json", "--csv", "--max-runs", "--concurrency", "--timeout", "--server", "--token-file"]) {
      expect(line).toContain(flag);
    }
  });

  it("documents the options and the exit codes in the help", async () => {
    let text = "";
    expect(await runsCommand(["--help"], { stdout: (chunk) => { text += chunk; } })).toBe(0);
    expect(text).toMatch(/runs cost/i);
    expect(text).toMatch(/--budget/);
    expect(text).toMatch(/exits? 1[^.]*budget/i);
    expect(text).toMatch(/per-model/i);
  });

  it("names the unpriced, in-progress and shrinking-list cases where --budget fails closed", async () => {
    let text = "";
    expect(await runsCommand(["--help"], { stdout: (chunk) => { text += chunk; } })).toBe(0);
    expect(text).toMatch(/CI and cron gate[^\n]*fails closed[^\n]*unpriced model calls/);
    expect(text).toMatch(/CI and cron gate[^\n]*fails closed[^\n]*in progress had no readable totals/);
    expect(text).toMatch(/CI and cron gate[^\n]*fails closed[^\n]*run list shrank while it was read/);
    const authored = sourcesOf("runs", "--budget").map((source) => source.authored ?? "").join(" ");
    expect(authored).toMatch(/unpriced/);
    expect(authored).toMatch(/in progress/);
  });

  it("has a help-option-sources row for every new option", () => {
    for (const option of ["--by", "--top", "--budget", "--csv", "--max-runs", "--concurrency"]) {
      expect(sourcesOf("runs", option), option).not.toHaveLength(0);
    }
  });
});
