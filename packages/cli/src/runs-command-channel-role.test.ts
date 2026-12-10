import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileDurableRunStore,
  summarizeDurableRun,
  type AgentSpec,
  type DurableRunRecord,
  type DurableRunStatus,
  type JsonObject
} from "@omega/core";
import { runsCommand } from "./runs-command.js";
import { shortRunId } from "./runs-list-table.js";

/**
 * `omega runs list` (local and --server, plain and --filter) prints a channel run's role words on an indented
 * `    Channel: <words>` line under its row, and `omega runs get <id>` prints `Channel: <words>` directly under
 * the run's first line, before reason/detail lines. On `--server`, list rows follow `StudioRunListItem` (with no
 * `metadata`), so `list` reads each shown channel run's view (`GET /studio/v1/runs/{id}`) with bounded concurrency.
 */

const agent: AgentSpec = { id: "desk", name: "Desk", instructions: "Answer.", model: "echo" };
const TOKEN = "fixture-channel-role-token-0123456789";
const TIMESTAMP = "2026-11-29T12:07:30.000Z";
const STARTED_AT = "2026-11-29T12:07:04.000Z";
const SLACK_STARTER: Readonly<Record<string, unknown>> = { kind: "api", name: "U1", channel: "Slack" };
const HELD: JsonObject = {
  admittedAt: "2026-11-29T12:03:00.000Z",
  heldAt: "2026-11-29T12:03:01.000Z",
  releasedAt: "2026-11-29T12:07:04.000Z"
};

interface ChannelSeed {
  readonly name: string;
  readonly metadata?: JsonObject;
  readonly status?: DurableRunStatus;
  readonly error?: string;
}

interface RemoteSeed {
  readonly name: string;
  readonly metadata?: JsonObject;
  readonly status?: string;
  readonly workflowId?: string;
  readonly startedBy?: Readonly<Record<string, unknown>>;
  readonly policy?: Readonly<Record<string, unknown>>;
  readonly runRecord?: Readonly<Record<string, unknown>>;
  readonly totals?: Readonly<Record<string, unknown>>;
  readonly output?: unknown;
}

const SEEDS: readonly ChannelSeed[] = [
  { name: "plain", metadata: { channelStartedBy: { channel: "Slack", userId: "U1" } } },
  { name: "retry", metadata: { channelDelivery: { slackRetry: 1 } } },
  { name: "dupes", metadata: { channelDelivery: { duplicatesDropped: 1 } } },
  { name: "held", metadata: { channelHeldByStop: HELD } },
  { name: "combined", metadata: { channelDelivery: { slackRetry: 2, duplicatesDropped: 3 }, channelHeldByStop: HELD } }
];

const REMOTE_SEEDS: readonly RemoteSeed[] = SEEDS.map((seed) => ({
  name: seed.name,
  ...(seed.metadata === undefined ? {} : { metadata: seed.metadata }),
  startedBy: SLACK_STARTER
}));

const EXPECTED_ROLE: Readonly<Record<string, string | null>> = {
  plain: null,
  retry: "Slack retry 1 · ran once",
  dupes: "1 duplicate delivery dropped",
  held: "Held while the deployment was stopped · ran after resume",
  combined: "Slack retry 2 · ran once · 3 duplicate deliveries dropped · Held while the deployment was stopped · ran after resume"
};

let dir: string;
let file: string;
const servers: Server[] = [];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-runs-channel-role-"));
  file = path.join(dir, "runs.json");
  vi.stubEnv("OMEGA_HOME", path.join(dir, "home"));
  vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined);
  vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) {
    await new Promise<void>((done) => {
      server.close(() => done());
      server.closeAllConnections();
    });
  }
  await rm(dir, { recursive: true, force: true });
});

function capture() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (chunk: string) => { stdout += chunk; },
      stderr: (chunk: string) => { stderr += chunk; }
    },
    out: () => stdout,
    err: () => stderr
  };
}

async function seedLocal(seeds: readonly ChannelSeed[]): Promise<Map<string, DurableRunRecord>> {
  const store = new FileDurableRunStore(file);
  const records = new Map<string, DurableRunRecord>();
  for (const { name, metadata, status, error } of seeds) {
    let record = await store.create({
      agent,
      input: { input: name },
      status: status ?? "succeeded",
      ...(metadata === undefined ? {} : { metadata })
    });
    if (error !== undefined) {
      record = await store.update(record.id, { status: status ?? "failed", error });
    }
    records.set(name, record);
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  return records;
}

interface RemoteFixtureOptions {
  readonly failView?: (id: string) => number | "invalid-json" | undefined;
  readonly viewDelayMs?: number;
}

interface RemoteFixture {
  readonly url: string;
  readonly tokenFile: string;
  readonly seen: string[];
  readonly maxInFlight: () => number;
  readonly invoke: (...args: string[]) => Promise<{ code: number; out: string; err: string }>;
}

async function seedRemote(seeds: readonly RemoteSeed[], options: RemoteFixtureOptions = {}): Promise<RemoteFixture> {
  const tokenFile = path.join(dir, "studio.token");
  await writeFile(tokenFile, TOKEN, { mode: 0o600 });
  // Real StudioRunListItem shape (packages/studio-protocol/src/thread.ts): no `metadata` on list rows.
  const rows = seeds.map((seed) => ({
    id: `run_${seed.name}`,
    workflowId: seed.workflowId ?? "workflow",
    traceId: `trace_${seed.name}`,
    status: seed.status ?? "succeeded",
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    lastCheckpointId: null,
    threadId: "thread-1",
    entryId: "desk",
    project: null,
    ...(seed.startedBy === undefined ? {} : { startedBy: seed.startedBy }),
    ...(seed.runRecord === undefined ? {} : { runRecord: seed.runRecord })
  }));
  const views = new Map<string, Record<string, unknown>>();
  for (let index = 0; index < seeds.length; index++) {
    const seed = seeds[index]!;
    const row = rows[index]!;
    views.set(row.id, {
      ...row,
      startedAt: STARTED_AT,
      endedAt: TIMESTAMP,
      output: seed.output === undefined ? null : seed.output,
      supersteps: 1,
      steps: [],
      checkpoints: [],
      ...(seed.policy === undefined ? {} : { policy: seed.policy }),
      ...(seed.metadata === undefined ? {} : { metadata: seed.metadata })
    });
  }
  const totalsById = new Map<string, Readonly<Record<string, unknown>>>();
  for (const seed of seeds) {
    if (seed.totals !== undefined) totalsById.set(`run_${seed.name}`, seed.totals);
  }
  expect(rows.every((row) => !Object.hasOwn(row, "metadata"))).toBe(true);
  const seen: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const server = createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsed.pathname;
    seen.push(pathname);
    if (pathname === "/studio/v1/runs") {
      const statusParam = parsed.searchParams.get("status");
      const limitParam = Number(parsed.searchParams.get("limit") ?? rows.length);
      const offsetParam = Number(parsed.searchParams.get("offset") ?? 0);
      const matching = rows.filter((row) => statusParam === null || statusParam.split(",").includes(row.status));
      const page = matching.slice(offsetParam, offsetParam + limitParam);
      const next = offsetParam + page.length;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ runs: page, total: matching.length, nextOffset: next < matching.length ? next : null }));
      return;
    }
    const prefix = "/studio/v1/runs/";
    if (pathname.startsWith(prefix) && pathname.endsWith("/totals")) {
      const id = decodeURIComponent(pathname.slice(prefix.length, -"/totals".length));
      const totals = totalsById.get(id);
      if (totals !== undefined) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(totals));
        return;
      }
    } else if (pathname.startsWith(prefix)) {
      const id = decodeURIComponent(pathname.slice(prefix.length));
      const view = views.get(id);
      if (view !== undefined) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const respond = () => {
          inFlight -= 1;
          const failure = options.failView?.(id);
          if (failure === "invalid-json") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{");
            return;
          }
          if (failure !== undefined) {
            res.writeHead(failure, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { code: "internal", message: "View unavailable." } }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(view));
        };
        if (options.viewDelayMs !== undefined && options.viewDelayMs > 0) {
          setTimeout(respond, options.viewDelayMs);
        } else {
          respond();
        }
        return;
      }
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "No run." } }));
  });
  servers.push(server);
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      done();
    });
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const invoke = async (...args: string[]) => {
    const stream = capture();
    const code = await runsCommand([...args, "--server", url, "--token-file", tokenFile], stream.io);
    return { code, out: stream.out(), err: stream.err() };
  };
  return { url, tokenFile, seen, maxInFlight: () => maxInFlight, invoke };
}

/** The table row of a run (runs-list-table.ts prints each id in its short form). */
function rowIndex(lines: readonly string[], id: string): number {
  return lines.findIndex((entry) => entry.startsWith(`${shortRunId(id)} `));
}
/** The id, status and agent cells of a table row. */
function leadingCells(row: string | undefined): string[] {
  return (row ?? "").split(/\s+/u).slice(0, 3);
}
/**
 * All six cells of a table row (ID, STATUS, AGENT, STARTED, STEPS, COST). Columns are padded and joined by two spaces, and no
 * cell holds two spaces in a row ("3h ago" has one), so a run of 2+ spaces is a column break.
 */
function rowCells(row: string | undefined): string[] {
  return (row ?? "").trim().split(/ {2,}/u);
}
/** The header line is the table's first line, and names the columns the row cells are read against. */
function expectHeader(lines: readonly string[]): void {
  expect(rowCells(lines[0])).toEqual(["ID", "STATUS", "AGENT", "STARTED", "STEPS", "COST"]);
}
/** The runs table ages `started` against Date.now(); freeze only Date (the fixture server and store need real timers). */
function setNow(iso: string): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
}
/** The fixtures' rows carry no run record, so their steps and cost read `unknown`; local rows have no createdAt but the store's. */
const NO_RECORD_CELLS = ["unknown", "unknown"];
/** Remote list rows start at their createdAt (TIMESTAMP, 2026-11-29T12:07:30Z); at this time that is 3h02m30s ago. */
const REMOTE_NOW = "2026-11-29T15:10:00.000Z";
const REMOTE_AGE = "3h ago";

describe("omega runs list and get show each channel run's role (local store)", () => {
  it("prints an indented Channel: line under retry, dropped-duplicates, held, combined and failed rows, and none for a plain run", async () => {
    const records = await seedLocal([
      ...SEEDS,
      { name: "failed_retry", status: "failed", error: "boom", metadata: { channelDelivery: { slackRetry: 1 } } }
    ]);
    const listed = capture();
    // Two hours and a half after the newest record, so every row (created within a few ms of each other) started "2h ago".
    setNow(new Date(Math.max(...[...records.values()].map((record) => Date.parse(record.createdAt))) + 9_000_000).toISOString());
    expect(await runsCommand(["list", "--run-store", file], listed.io)).toBe(0);
    expect(listed.err()).toBe("");
    const lines = listed.out().trimEnd().split("\n");
    expectHeader(lines);
    for (const [name, role] of Object.entries(EXPECTED_ROLE)) {
      const record = records.get(name)!;
      const index = rowIndex(lines, record.id);
      expect(index, name).toBeGreaterThanOrEqual(0);
      expect(leadingCells(lines[index]), name).toEqual([shortRunId(record.id), "succeeded", "desk"]);
      // started (age of createdAt: a run store record has no startedAt), steps and cost (a store record has neither).
      expect(rowCells(lines[index]), name).toEqual([shortRunId(record.id), "succeeded", "desk", "2h ago", ...NO_RECORD_CELLS]);
      expect(lines[index]!, name).not.toMatch(/retry|duplicate|Held| · /u);
      const next = lines[index + 1];
      if (role === null) {
        expect(next?.startsWith("    Channel:") ?? false, name).toBe(false);
      } else {
        expect(next, name).toBe(`    Channel: ${role}`);
      }
    }
    const failed = records.get("failed_retry")!;
    const failedIndex = rowIndex(lines, failed.id);
    expect(failedIndex).toBeGreaterThanOrEqual(0);
    expect(leadingCells(lines[failedIndex])).toEqual([shortRunId(failed.id), "failed", "desk"]);
    expect(rowCells(lines[failedIndex])).toEqual([shortRunId(failed.id), "failed", "desk", "2h ago", ...NO_RECORD_CELLS]);
    expect(lines[failedIndex + 1]).toBe("  reason RUN_ERROR");
    expect(lines[failedIndex + 2]).toBe("    Channel: Slack retry 1 · ran once");
  });

  it("prints Channel: directly under the run's first line on local get, before reason and detail lines, and omits it for a plain run", async () => {
    const records = await seedLocal([
      ...SEEDS,
      { name: "failed_retry", status: "failed", error: "boom", metadata: { channelDelivery: { slackRetry: 1 } } }
    ]);
    for (const [name, role] of Object.entries(EXPECTED_ROLE)) {
      const record = records.get(name)!;
      const got = capture();
      expect(await runsCommand(["get", record.id, "--run-store", file], got.io), name).toBe(0);
      expect(got.err(), name).toBe("");
      const lines = got.out().trimEnd().split("\n");
      expect(lines[0], name).toBe(`${record.id}  succeeded          desk  updated ${record.updatedAt}`);
      const channelLines = lines.filter((entry) => entry.startsWith("Channel:"));
      if (role === null) {
        expect(channelLines, name).toEqual([]);
        expect(lines[1], name).toBe("retry policy: none");
      } else {
        expect(channelLines, name).toEqual([`Channel: ${role}`]);
        expect(lines[1], name).toBe(`Channel: ${role}`);
        expect(lines[2], name).toBe("retry policy: none");
      }
    }
    const failed = records.get("failed_retry")!;
    const gotFailed = capture();
    expect(await runsCommand(["get", failed.id, "--run-store", file], gotFailed.io)).toBe(0);
    const failedLines = gotFailed.out().trimEnd().split("\n");
    expect(failedLines[0]).toBe(`${failed.id}  failed             desk  updated ${failed.updatedAt}`);
    expect(failedLines[1]).toBe("Channel: Slack retry 1 · ran once");
    expect(failedLines[2]).toBe("reason: RUN_ERROR");
    expect(failedLines[3]).toBe("error: boom");
  });

  it("keeps local --json list and get output to the summary shape with metadata intact", async () => {
    const records = await seedLocal(SEEDS);
    const ordered = [...records.values()].sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
    const listed = capture();
    expect(await runsCommand(["list", "--run-store", file, "--json"], listed.io)).toBe(0);
    expect(JSON.parse(listed.out())).toEqual({ store: file, runs: ordered.map(summarizeDurableRun) });

    const retry = records.get("retry")!;
    const got = capture();
    expect(await runsCommand(["get", retry.id, "--run-store", file, "--json"], got.io)).toBe(0);
    expect(JSON.parse(got.out())).toEqual({ store: file, run: summarizeDurableRun(retry) });
  });

  it("matches Studio held-date parsing and ignores malformed delivery counts and invalid held dates on local list and get", async () => {
    const records = await seedLocal([
      { name: "zero", metadata: { channelDelivery: { slackRetry: 0, duplicatesDropped: -1 } } },
      { name: "text", metadata: { channelDelivery: { slackRetry: "2" }, channelHeldByStop: { releasedAt: "later" } } },
      { name: "numeric-date", metadata: { channelHeldByStop: { releasedAt: 5 } } },
      { name: "array-shape", metadata: { channelDelivery: [], channelHeldByStop: [] } }
    ]);
    const listed = capture();
    expect(await runsCommand(["list", "--run-store", file], listed.io)).toBe(0);
    const lines = listed.out().trimEnd().split("\n");
    for (const name of ["zero", "text", "array-shape"]) {
      const record = records.get(name)!;
      const index = rowIndex(lines, record.id);
      expect(index, name).toBeGreaterThanOrEqual(0);
      expect(lines[index + 1]?.startsWith("    Channel:") ?? false, name).toBe(false);
      const got = capture();
      expect(await runsCommand(["get", record.id, "--run-store", file], got.io), name).toBe(0);
      expect(got.out(), name).not.toContain("Channel:");
    }
    const numeric = records.get("numeric-date")!;
    const numIndex = rowIndex(lines, numeric.id);
    expect(lines[numIndex + 1]).toBe(`    Channel: ${EXPECTED_ROLE.held}`);
    const gotNum = capture();
    expect(await runsCommand(["get", numeric.id, "--run-store", file], gotNum.io)).toBe(0);
    expect(gotNum.out().trimEnd().split("\n")[1]).toBe(`Channel: ${EXPECTED_ROLE.held}`);
  });
});

describe("omega runs list and get show each channel run's role (--server)", () => {
  it("reads each shown channel run's view from real StudioRunListItem rows and prints an indented Channel: line under its row", async () => {
    const remote = await seedRemote([
      ...REMOTE_SEEDS,
      { name: "api_plain", startedBy: { kind: "api", name: "ci-key" } }
    ]);
    setNow(REMOTE_NOW);
    const listed = await remote.invoke("list");
    expect(listed.code, listed.err).toBe(0);
    expect(listed.err).toBe("");
    expect(remote.seen[0]).toBe("/studio/v1/runs");
    expect(remote.seen.slice(1).sort()).toEqual(
      REMOTE_SEEDS.map((seed) => `/studio/v1/runs/run_${seed.name}`).sort()
    );
    const lines = listed.out.trimEnd().split("\n");
    expectHeader(lines);
    for (const [name, role] of Object.entries(EXPECTED_ROLE)) {
      const id = `run_${name}`;
      const index = rowIndex(lines, id);
      expect(index, name).toBeGreaterThanOrEqual(0);
      expect(leadingCells(lines[index]), name).toEqual([shortRunId(id), "succeeded", "workflow"]);
      // started is the list row's createdAt (the list item has no startedAt, the view's STARTED_AT is not read for the table).
      expect(rowCells(lines[index]), name).toEqual([shortRunId(id), "succeeded", "workflow", REMOTE_AGE, ...NO_RECORD_CELLS]);
      expect(lines[index]!.slice(shortRunId(id).length), name).not.toMatch(/retry|duplicate|Held| · /u);
      const next = lines[index + 1];
      if (role === null) {
        expect(next?.startsWith("    Channel:") ?? false, name).toBe(false);
      } else {
        expect(next, name).toBe(`    Channel: ${role}`);
      }
    }
    const apiIndex = rowIndex(lines, "run_api_plain");
    expect(apiIndex).toBeGreaterThanOrEqual(0);
    expect(lines[apiIndex + 1]?.startsWith("    Channel:") ?? false).toBe(false);
  });

  it("keeps the indented Channel: line uncut even when the run row itself hits the 320-character display cut", async () => {
    const remote = await seedRemote([
      {
        name: "long",
        workflowId: "w".repeat(350),
        startedBy: SLACK_STARTER,
        metadata: { channelDelivery: { slackRetry: 2, duplicatesDropped: 3 }, channelHeldByStop: HELD }
      }
    ]);
    setNow(REMOTE_NOW);
    const listed = await remote.invoke("list");
    expect(listed.code, listed.err).toBe(0);
    const lines = listed.out.trimEnd().split("\n");
    expect(lines).toHaveLength(3); // the table header, the run's row, the Channel: line
    expect(lines[1]!.length).toBeLessThanOrEqual(80);
    // The long agent column is cut with "…"; the cells after it (started, steps, cost) stay whole at the row's end.
    const longCells = rowCells(lines[1]);
    expect(longCells.slice(0, 2)).toEqual(["run_long", "succeeded"]);
    expect(longCells[2]).toMatch(/^w+…$/u);
    expect(longCells.slice(3)).toEqual([REMOTE_AGE, ...NO_RECORD_CELLS]);
    expect(lines[2]).toBe(`    Channel: ${EXPECTED_ROLE.combined}`);
  });

  it("bounds view-read concurrency to at most 6 in flight and reads views only for the rows printed", async () => {
    const twelve: RemoteSeed[] = Array.from({ length: 12 }, (_, index) => ({
      name: `c${index}`,
      startedBy: SLACK_STARTER,
      metadata: { channelDelivery: { slackRetry: index + 1 } }
    }));
    const concurrent = await seedRemote(twelve, { viewDelayMs: 25 });
    const listedAll = await concurrent.invoke("list");
    expect(listedAll.code, listedAll.err).toBe(0);
    expect(concurrent.seen.filter((p) => p !== "/studio/v1/runs")).toHaveLength(12);
    expect(concurrent.maxInFlight()).toBeGreaterThanOrEqual(2);
    expect(concurrent.maxInFlight()).toBeLessThanOrEqual(6);
    expect(listedAll.out).toContain("    Channel: Slack retry 12 · ran once");

    const limited = await seedRemote(REMOTE_SEEDS);
    const listedTwo = await limited.invoke("list", "--limit", "2");
    expect(listedTwo.code, listedTwo.err).toBe(0);
    expect(limited.seen[0]).toBe("/studio/v1/runs");
    expect(limited.seen.slice(1).sort()).toEqual(["/studio/v1/runs/run_plain", "/studio/v1/runs/run_retry"]);

    const fiftyFive: RemoteSeed[] = Array.from({ length: 55 }, (_, index) => ({
      name: `p${String(index).padStart(2, "0")}`,
      startedBy: SLACK_STARTER,
      metadata: { channelDelivery: { slackRetry: 1 } }
    }));
    const paged = await seedRemote(fiftyFive);
    const listedPage = await paged.invoke("list");
    expect(listedPage.code, listedPage.err).toBe(0);
    expect(listedPage.out).toContain("5 more rows; use --json.");
    const viewReads = paged.seen.filter((p) => p !== "/studio/v1/runs");
    expect(viewReads).toHaveLength(50);
    for (let index = 50; index < 55; index++) {
      expect(viewReads).not.toContain(`/studio/v1/runs/run_p${String(index).padStart(2, "0")}`);
    }
  });

  it("prints no words for a row whose view read fails without failing the list", async () => {
    const remote = await seedRemote(REMOTE_SEEDS, {
      failView: (id) => (id === "run_retry" ? 500 : id === "run_dupes" ? "invalid-json" : undefined)
    });
    const listed = await remote.invoke("list");
    expect(listed.code, listed.err).toBe(0);
    expect(listed.err).toBe("");
    const lines = listed.out.trimEnd().split("\n");
    for (const name of ["retry", "dupes"]) {
      const index = lines.findIndex((entry) => entry.startsWith(`run_${name}`));
      expect(index, name).toBeGreaterThanOrEqual(0);
      expect(lines[index + 1]?.startsWith("    Channel:") ?? false, name).toBe(false);
    }
    const heldIndex = lines.findIndex((entry) => entry.startsWith("run_held"));
    expect(lines[heldIndex + 1]).toBe(`    Channel: ${EXPECTED_ROLE.held}`);
    const combinedIndex = lines.findIndex((entry) => entry.startsWith("run_combined"));
    expect(lines[combinedIndex + 1]).toBe(`    Channel: ${EXPECTED_ROLE.combined}`);
  });

  it("returns 130 and prints nothing when the signal fires while the view reads are in flight, on plain list and on list --filter", async () => {
    for (const filter of [[], ["--filter", 'eq(status, "succeeded")']]) {
      const controller = new AbortController();
      // The first view answer comes after the list read, so the abort lands during the view reads.
      const remote = await seedRemote(REMOTE_SEEDS, { viewDelayMs: 200, failView: () => { controller.abort(); return undefined; } });
      const stream = capture();
      const code = await runsCommand(["list", ...filter, "--server", remote.url, "--token-file", remote.tokenFile], { ...stream.io, signal: controller.signal });
      expect(controller.signal.aborted, filter.join(" ")).toBe(true);
      expect(code, filter.join(" ")).toBe(130);
      expect(stream.out(), filter.join(" ")).toBe("");
    }
  });

  it("gives each view read the list timeout on plain list and on list --filter", async () => {
    const timeouts: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeouts.push(ms);
      return realTimeout(ms);
    });
    try {
      // Plain list takes no --timeout, so its list timeout is the 30 s default; both the list read and every view read use it.
      const plain = await seedRemote(REMOTE_SEEDS);
      expect((await plain.invoke("list", "--timeout", "5")).code).not.toBe(0);
      timeouts.length = 0;
      const listed = await plain.invoke("list");
      expect(listed.code, listed.err).toBe(0);
      expect(plain.seen.filter((p) => p !== "/studio/v1/runs")).toHaveLength(REMOTE_SEEDS.length);
      expect(timeouts).toEqual(Array.from({ length: 1 + REMOTE_SEEDS.length }, () => 30_000));

      // list --filter --timeout 7: the scan read and every view read take 7 s.
      const filtered = await seedRemote(REMOTE_SEEDS);
      timeouts.length = 0;
      const scanned = await filtered.invoke("list", "--filter", 'eq(status, "succeeded")', "--timeout", "7");
      expect(scanned.code, scanned.err).toBe(0);
      expect(filtered.seen.filter((p) => p !== "/studio/v1/runs")).toHaveLength(REMOTE_SEEDS.length);
      expect(timeouts).toEqual(Array.from({ length: 1 + REMOTE_SEEDS.length }, () => 7_000));
    } finally {
      spy.mockRestore();
    }

    // A view slower than --timeout 1 is cut off: its row prints without words and the list succeeds.
    const slow = await seedRemote(REMOTE_SEEDS, { viewDelayMs: 3_000 });
    const started = performance.now();
    const cut = await slow.invoke("list", "--filter", 'eq(status, "succeeded")', "--timeout", "1");
    expect(performance.now() - started).toBeLessThan(2_900);
    expect(cut.code, cut.err).toBe(0);
    expect(cut.out).not.toContain("Channel:");
  });

  it("reads views for printed matching channel rows on list --filter, tolerates view failures and skips views on --json and --ids", async () => {
    const seeds: RemoteSeed[] = [
      ...REMOTE_SEEDS,
      { name: "failed_ch", status: "failed", startedBy: SLACK_STARTER, metadata: { channelDelivery: { slackRetry: 1 } } },
      { name: "other_wf", status: "succeeded", workflowId: "other-workflow", startedBy: SLACK_STARTER, metadata: { channelDelivery: { slackRetry: 4 } } },
      { name: "api_ok", status: "succeeded", startedBy: { kind: "api", name: "ci-key" } }
    ];
    const remote = await seedRemote(seeds);
    setNow(REMOTE_NOW);
    const filtered = await remote.invoke("list", "--filter", 'and(eq(status, "succeeded"), eq(workflow, "workflow"))');
    expect(filtered.code, filtered.err).toBe(0);
    expect(remote.seen[0]).toBe("/studio/v1/runs");
    expect(remote.seen.slice(1).sort()).toEqual(
      REMOTE_SEEDS.map((seed) => `/studio/v1/runs/run_${seed.name}`).sort()
    );
    const lines = filtered.out.trimEnd().split("\n");
    expectHeader(lines);
    for (const [name, role] of Object.entries(EXPECTED_ROLE)) {
      const id = `run_${name}`;
      const index = rowIndex(lines, id);
      expect(index, name).toBeGreaterThanOrEqual(0);
      expect(leadingCells(lines[index]), name).toEqual([shortRunId(id), "succeeded", "workflow"]);
      expect(rowCells(lines[index]), name).toEqual([shortRunId(id), "succeeded", "workflow", REMOTE_AGE, ...NO_RECORD_CELLS]);
      expect(lines[index]!.slice(shortRunId(id).length), name).not.toMatch(/retry|duplicate|Held| · /u);
      const next = lines[index + 1];
      if (role === null) {
        expect(next?.startsWith("    Channel:") ?? false, name).toBe(false);
      } else {
        expect(next, name).toBe(`    Channel: ${role}`);
      }
    }

    const asJson = await seedRemote(seeds);
    const filteredJson = await asJson.invoke("list", "--filter", 'eq(status, "succeeded")', "--json");
    expect(filteredJson.code, filteredJson.err).toBe(0);
    expect(asJson.seen).toEqual(["/studio/v1/runs"]);
    const parsedJson = JSON.parse(filteredJson.out) as { runs: Record<string, unknown>[] };
    expect(parsedJson.runs.every((item) => !Object.hasOwn(item, "metadata"))).toBe(true);

    const asIds = await seedRemote(seeds);
    const filteredIds = await asIds.invoke("list", "--filter", 'eq(status, "succeeded")', "--ids");
    expect(filteredIds.code, filteredIds.err).toBe(0);
    expect(asIds.seen).toEqual(["/studio/v1/runs"]);

    const failing = await seedRemote(REMOTE_SEEDS, {
      failView: (id) => (id === "run_retry" ? 500 : undefined)
    });
    const filteredFail = await failing.invoke("list", "--filter", 'eq(status, "succeeded")');
    expect(filteredFail.code, filteredFail.err).toBe(0);
    expect(filteredFail.err).toBe("");
    const failLines = filteredFail.out.trimEnd().split("\n");
    const retryIdx = failLines.findIndex((entry) => entry.startsWith("run_retry"));
    expect(failLines[retryIdx + 1]?.startsWith("    Channel:") ?? false).toBe(false);
    const heldIdx = failLines.findIndex((entry) => entry.startsWith("run_held"));
    expect(failLines[heldIdx + 1]).toBe(`    Channel: ${EXPECTED_ROLE.held}`);
  });

  it("prints Channel: directly under the run's first line on remote get, before cancellation, record, totals and answer lines", async () => {
    const remote = await seedRemote(REMOTE_SEEDS);
    for (const [name, role] of Object.entries(EXPECTED_ROLE)) {
      const id = `run_${name}`;
      const got = await remote.invoke("get", id);
      expect(got.code, got.err).toBe(0);
      expect(got.err, name).toBe("");
      const lines = got.out.trimEnd().split("\n");
      expect(lines[0], name).toBe(`${id}  succeeded          workflow  updated ${TIMESTAMP}`);
      const channelLines = lines.filter((entry) => entry.startsWith("Channel:"));
      if (role === null) {
        expect(channelLines, name).toEqual([]);
      } else {
        expect(channelLines, name).toEqual([`Channel: ${role}`]);
        expect(lines[1], name).toBe(`Channel: ${role}`);
      }
    }

    const rich = await seedRemote([
      {
        name: "rich",
        status: "cancelled",
        startedBy: SLACK_STARTER,
        metadata: { channelDelivery: { slackRetry: 1 } },
        policy: {
          multitaskStrategy: null,
          onDisconnect: "continue",
          afterSeconds: null,
          durability: "sync",
          startAfter: null,
          rerunOf: null,
          cancellationReason: "interrupted"
        },
        runRecord: {
          schema: "omega.run-record/v1",
          runId: "run_rich",
          status: "stopped",
          steps: { total: 1, finished: 1, failed: 0, running: 0, waitingApproval: 0, timedOut: 0 },
          tokens: { input: 100, output: 20, total: 120 },
          cost: { scope: "run", basis: "live_meter", amount: "0.0010", currency: "USD" }
        },
        totals: {
          runId: "run_rich",
          status: "cancelled",
          live: false,
          startedAt: STARTED_AT,
          endedAt: TIMESTAMP,
          wallMs: 26000,
          agentMs: 26000,
          humanWaitMs: 0,
          idleMs: 0,
          waits: 0,
          modelCalls: 1,
          toolCalls: 0,
          models: ["m"],
          tokens: { input: 100, output: 20, reasoning: 0, total: 120, reportedCalls: 1 },
          cost: { usd: 0.001, pricedCalls: 1, unpriced: [] },
          steps: []
        }
      },
      {
        name: "answered",
        status: "succeeded",
        startedBy: SLACK_STARTER,
        metadata: { channelHeldByStop: HELD },
        output: "all set",
        totals: {
          runId: "run_answered",
          status: "succeeded",
          live: false,
          startedAt: STARTED_AT,
          endedAt: TIMESTAMP,
          wallMs: 26000,
          agentMs: 26000,
          humanWaitMs: 0,
          idleMs: 0,
          waits: 0,
          modelCalls: 1,
          toolCalls: 0,
          models: ["m"],
          tokens: { input: 100, output: 20, reasoning: 0, total: 120, reportedCalls: 1 },
          cost: { usd: 0.001, pricedCalls: 1, unpriced: [] },
          steps: []
        }
      }
    ]);

    const gotRich = await rich.invoke("get", "run_rich");
    expect(gotRich.code, gotRich.err).toBe(0);
    const richLines = gotRich.out.trimEnd().split("\n");
    expect(richLines[0]?.startsWith("run_rich  stopped ")).toBe(true);
    expect(richLines[1]).toBe("Channel: Slack retry 1 · ran once");
    expect(richLines[2]).toBe("cancelled: interrupted");
    expect(richLines[3]?.startsWith("record: stopped ")).toBe(true);
    expect(richLines[4]?.startsWith("totals: ")).toBe(true);

    const gotAnswered = await rich.invoke("get", "run_answered");
    expect(gotAnswered.code, gotAnswered.err).toBe(0);
    const ansLines = gotAnswered.out.trimEnd().split("\n");
    expect(ansLines[0]).toBe(`run_answered  succeeded          workflow  updated ${TIMESTAMP}`);
    expect(ansLines[1]).toBe(`Channel: ${EXPECTED_ROLE.held}`);
    expect(ansLines[2]?.startsWith("totals: ")).toBe(true);
    expect(ansLines[3]).toBe("answer: all set");
  });

  it("keeps remote --json list byte-identical with zero view reads and keeps get --json with metadata intact", async () => {
    const remote = await seedRemote(REMOTE_SEEDS);
    const listed = await remote.invoke("list", "--json");
    expect(listed.code, listed.err).toBe(0);
    expect(remote.seen).toEqual(["/studio/v1/runs"]);
    const listBody = JSON.parse(listed.out) as {
      store: string;
      runs: Record<string, unknown>[];
      total: number;
      nextOffset: number | null;
    };
    expect(listBody).toEqual({
      store: remote.url,
      runs: REMOTE_SEEDS.map((seed) => ({
        id: `run_${seed.name}`,
        status: "succeeded",
        traceId: `trace_${seed.name}`,
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
        workflowId: "workflow",
        threadId: "thread-1",
        entryId: "desk"
      })),
      total: REMOTE_SEEDS.length,
      nextOffset: null
    });

    const got = await remote.invoke("get", "run_held", "--json");
    expect(got.code, got.err).toBe(0);
    expect(JSON.parse(got.out)).toEqual({
      store: remote.url,
      run: {
        id: "run_held",
        status: "succeeded",
        traceId: "trace_held",
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
        startedAt: STARTED_AT,
        endedAt: TIMESTAMP,
        output: null,
        checkpoints: [],
        metadata: { channelHeldByStop: HELD },
        workflowId: "workflow",
        threadId: "thread-1",
        entryId: "desk"
      }
    });
  });

  it("matches Studio held-date parsing and ignores malformed remote channel metadata on list and get", async () => {
    const remote = await seedRemote([
      { name: "zero", startedBy: SLACK_STARTER, metadata: { channelDelivery: { slackRetry: 0, duplicatesDropped: -2 } } },
      { name: "bad-date", startedBy: SLACK_STARTER, metadata: { channelHeldByStop: { releasedAt: "not-a-date" } } },
      { name: "num-date", startedBy: SLACK_STARTER, metadata: { channelHeldByStop: { releasedAt: 5 } } }
    ]);
    const listed = await remote.invoke("list");
    expect(listed.code, listed.err).toBe(0);
    const lines = listed.out.trimEnd().split("\n");
    for (const name of ["zero", "bad-date"]) {
      const index = lines.findIndex((entry) => entry.startsWith(`run_${name}`));
      expect(index, name).toBeGreaterThanOrEqual(0);
      expect(lines[index + 1]?.startsWith("    Channel:") ?? false, name).toBe(false);
      const got = await remote.invoke("get", `run_${name}`);
      expect(got.code, got.err).toBe(0);
      expect(got.out, name).not.toContain("Channel:");
    }
    const numIndex = lines.findIndex((entry) => entry.startsWith("run_num-date"));
    expect(lines[numIndex + 1]).toBe(`    Channel: ${EXPECTED_ROLE.held}`);
    const gotNum = await remote.invoke("get", "run_num-date");
    expect(gotNum.code, gotNum.err).toBe(0);
    expect(gotNum.out.trimEnd().split("\n")[1]).toBe(`Channel: ${EXPECTED_ROLE.held}`);
  });
});
