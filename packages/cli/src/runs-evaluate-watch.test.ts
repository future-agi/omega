import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { ownField } from "./own-fields.js";
import { RUNS_COMMAND_USAGE, runsCommand } from "./runs-command.js";
import { runsEvaluateCommand, shouldSampleRun } from "./runs-evaluate.js";

// Synthetic loopback fixtures for `omega runs evaluate --watch` and `--backfill`.
// Matches Studio's wire contracts:
// - GET /studio/v1/runs?status=...&limit=...&offset=... -> { runs, total, nextOffset }
// - GET /studio/v1/runs/{runId}/evaluations -> { protocol: "studio-run-evaluations/1", evaluations }
// - POST /studio/v1/runs/{runId}/evaluations -> 201 StudioRunEvaluation
const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-eval-watch-token-0123456789";
const EVALUATIONS = "studio-run-evaluations/1";

interface RunSpec {
  readonly id: string;
  readonly status?: string;
  readonly entryId?: string;
}

interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

interface FixtureOptions {
  /** Initial runIds that already have an evaluation recorded on the server. */
  readonly preEvaluated?: readonly string[];
  /** Custom POST status/body per runId (for testing 409, 422, 403, bearer echo, etc.). */
  readonly postOverride?: (runId: string) => { readonly status: number; readonly body: unknown } | undefined;
  /** Custom GET /runs response per poll index (1-based). Return "fail-503" to simulate a transient outage. */
  readonly polls?: readonly (readonly RunSpec[] | "fail-503")[];
  /** Override HTTP status for GET /runs (e.g. 403 auth refusal). */
  readonly listStatus?: number;
}

const iso = (seconds: number) => new Date(Date.parse("2026-06-01T12:00:00.000Z") + seconds * 1000).toISOString();

function runRow(spec: RunSpec, index: number) {
  return {
    id: spec.id,
    workflowId: "workflow-main",
    traceId: `trace-${spec.id}`,
    status: spec.status ?? "succeeded",
    createdAt: iso(index),
    updatedAt: iso(index + 1),
    lastCheckpointId: null,
    threadId: null,
    entryId: spec.entryId ?? "entry-main"
  };
}

function makeEvaluation(runId: string, evalId: string, extra: { passed?: boolean; score?: number; reason?: string } = {}) {
  const passed = extra.passed ?? true;
  const score = extra.score ?? (passed ? 1 : 0);
  return {
    protocol: EVALUATIONS,
    id: evalId,
    runId,
    evaluators: [],
    score,
    passed,
    judges: [
      {
        id: "answer-quality",
        kind: "output.contains",
        score,
        passed,
        required: true,
        weight: 1,
        reason: extra.reason ?? "Output matched expectation."
      }
    ],
    createdAt: "2026-06-01T12:05:00.000Z"
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) {
    await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function createFixture(options: FixtureOptions = {}) {
  const root = fileURLToPath(new URL("../../../.omega/runs-evaluate-watch/fixtures/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-"));
  dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home"));
  vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined);
  vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token");
  await writeFile(tokenFile, token, { mode: 0o600 });

  const seen: SeenRequest[] = [];
  const stored = new Map<string, unknown[]>();
  for (const id of options.preEvaluated ?? []) {
    stored.set(id, [makeEvaluation(id, `pre-eval-${id}`)]);
  }
  const polls = options.polls ?? [[]];
  let listPolls = 0;
  let evalSeq = 0;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const method = Object.hasOwn(req, "method") ? ownField(req, "method") ?? "" : "";
      const rawUrl = Object.hasOwn(req, "url") ? ownField(req, "url") ?? "/" : "/";
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method, path: rawUrl, headers: { ...req.headers }, body });

      const parsed = new URL(rawUrl, "http://127.0.0.1");
      if (method === "GET" && parsed.pathname === "/studio/v1/runs") {
        if (options.listStatus !== undefined) {
          sendJson(res, options.listStatus, { error: { code: "forbidden", message: "Access denied." } });
          return;
        }
        const offset = Number(parsed.searchParams.get("offset") ?? "0");
        const limit = Number(parsed.searchParams.get("limit") ?? "1000");
        if (offset === 0) listPolls += 1;
        const snapshot = polls[Math.min(listPolls - 1, polls.length - 1)]!;
        if (snapshot === "fail-503") {
          sendJson(res, 503, { error: { code: "unavailable", message: "Temporary outage" } });
          return;
        }
        const all = snapshot.map((spec, index) => runRow(spec, index));
        const page = all.slice(offset, offset + limit);
        const nextOffset = offset + page.length < all.length ? offset + page.length : null;
        sendJson(res, 200, { runs: page, total: all.length, nextOffset });
        return;
      }

      const evalMatch = /^\/studio\/v1\/runs\/([^/]+)\/evaluations$/.exec(parsed.pathname);
      if (evalMatch !== null) {
        const runId = decodeURIComponent(evalMatch[1]!);
        if (method === "GET") {
          sendJson(res, 200, { protocol: EVALUATIONS, evaluations: stored.get(runId) ?? [] });
          return;
        }
        if (method === "POST") {
          const override = options.postOverride?.(runId);
          if (override !== undefined) {
            sendJson(res, override.status, override.body);
            return;
          }
          evalSeq += 1;
          const record = makeEvaluation(runId, `eval-${evalSeq}`);
          const list = stored.get(runId) ?? [];
          list.push(record);
          stored.set(runId, list);
          sendJson(res, 201, record);
          return;
        }
      }

      sendJson(res, 404, { error: { code: "not_found", message: "Not found" } });
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const runEval = async (
    args: readonly string[],
    extra: {
      readonly signal?: AbortSignal;
      readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
      readonly connect?: boolean;
    } = {}
  ) => {
    let out = "", err = "";
    const sleeps: number[] = [];
    const sleep = extra.sleep ?? (async (ms: number) => { sleeps.push(ms); });
    const fullArgs = ["evaluate", ...args, ...(extra.connect === false ? [] : ["--server", url, "--token-file", tokenFile])];
    const code = await runsEvaluateCommand(fullArgs, {
      stdout: (chunk) => { out += chunk; },
      stderr: (chunk) => { err += chunk; },
      sleep,
      ...(extra.signal === undefined ? {} : { signal: extra.signal })
    });
    return { code, out, err, sleeps };
  };

  const setupProfile = async () => {
    createProfile({ name: "active" });
    setActiveProfile(process.env, "active");
    const file = join(profileHome(), "token");
    await writeFile(file, token, { mode: 0o600 });
    setProfileConnection(process.env, "active", { studioServer: url, tokenFile: file }, captureProfileRequester());
  };

  return { dir, url, tokenFile, seen, stored, runEval, setupProfile };
}

describe("shouldSampleRun deterministic sampling", () => {
  it("skips all runs at rate 0 and keeps all runs at rate 1", () => {
    const ids = Array.from({ length: 200 }, (_, i) => `run-${i}`);
    expect(ids.every((id) => shouldSampleRun(id, 0, 0) === false)).toBe(true);
    expect(ids.every((id) => shouldSampleRun(id, 1, 0) === true)).toBe(true);
    expect(ids.every((id) => shouldSampleRun(id, Number.NaN, 0) === false)).toBe(true);
    expect(ids.every((id) => shouldSampleRun(id, -0.2, 0) === false)).toBe(true);
  });

  it("produces deterministic ~50% selection at rate 0.5 and changes selection across seeds", () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `run-${i}`);
    const first = ids.map((id) => shouldSampleRun(id, 0.5, 42));
    const second = ids.map((id) => shouldSampleRun(id, 0.5, 42));
    const otherSeed = ids.map((id) => shouldSampleRun(id, 0.5, 99));
    expect(first).toEqual(second);
    const kept = first.filter(Boolean).length;
    expect(kept).toBeGreaterThan(400);
    expect(kept).toBeLessThan(600);
    expect(otherSeed).not.toEqual(first);
  });

  it("is monotonic in sample rate for any fixed runId and seed", () => {
    for (let i = 0; i < 200; i++) {
      const id = `mono-run-${i}`;
      if (shouldSampleRun(id, 0.25, 7)) {
        expect(shouldSampleRun(id, 0.5, 7)).toBe(true);
        expect(shouldSampleRun(id, 0.75, 7)).toBe(true);
      }
    }
  });
});

describe("omega runs evaluate --watch", () => {
  it("polls completed runs, picks up newly completed runs after baseline, and exits 130 cleanly on AbortSignal", async () => {
    const f = await createFixture({
      polls: [
        [{ id: "run-baseline", status: "succeeded" }],
        [{ id: "run-new-1", status: "succeeded" }, { id: "run-baseline", status: "succeeded" }],
        [{ id: "run-new-2", status: "failed" }, { id: "run-new-1", status: "succeeded" }, { id: "run-baseline", status: "succeeded" }]
      ]
    });
    const controller = new AbortController();
    const sleeps: number[] = [];
    const r = await f.runEval(["--watch", "--interval-ms", "250", "--evaluator", "answer-quality"], {
      signal: controller.signal,
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length >= 3) controller.abort();
      }
    });

    expect(r.code).toBe(130);
    expect(r.err).toBe("");
    expect(sleeps).toEqual([250, 250, 250]);
    const listRequests = f.seen.filter((q) => q.method === "GET" && q.path.startsWith("/studio/v1/runs?"));
    expect(listRequests.length).toBeGreaterThanOrEqual(3);
    expect(listRequests[0]!.path).toContain("status=succeeded%2Cfailed%2Crefused%2Ccancelled");

    const posts = f.seen.filter((q) => q.method === "POST");
    expect(posts.map((q) => q.path)).toEqual([
      "/studio/v1/runs/run-new-1/evaluations",
      "/studio/v1/runs/run-new-2/evaluations"
    ]);
    expect(posts[0]!.headers["idempotency-key"]).not.toBe(posts[1]!.headers["idempotency-key"]);
    expect(r.out).toContain("evaluated run-new-1");
    expect(r.out).toContain("evaluated run-new-2");
    expect(r.out).not.toContain("run-baseline");
    expect(r.out).toContain("summary: evaluated 2 (2 passed, 0 failed)");
  });

  it("stops cleanly with exit 0 once --max-runs evaluations are completed and ignores non-terminal rows", async () => {
    const f = await createFixture({
      polls: [
        [],
        [
          { id: "run-live", status: "running" },
          { id: "run-2", status: "succeeded" },
          { id: "run-1", status: "succeeded" }
        ],
        [
          { id: "run-3", status: "succeeded" },
          { id: "run-2", status: "succeeded" },
          { id: "run-1", status: "succeeded" }
        ]
      ]
    });
    const sleeps: number[] = [];
    const r = await f.runEval(["--watch", "--interval-ms", "150", "--max-runs", "2", "--evaluator", "answer-quality", "--json"], {
      sleep: async (ms) => { sleeps.push(ms); }
    });

    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(sleeps).toEqual([150]);
    const events = r.out.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const evaluatedEvents = events.filter((e) => e.event === "evaluated");
    expect(evaluatedEvents.map((e) => e.runId)).toEqual(["run-1", "run-2"]);
    expect(events.at(-1)).toMatchObject({
      event: "summary",
      mode: "watch",
      evaluated: 2,
      passed: 2,
      failed: 0,
      stoppedReason: "max_runs"
    });
  });

  it("skips newly completed runs that already have evaluations on the server", async () => {
    const f = await createFixture({
      preEvaluated: ["run-already"],
      polls: [
        [],
        [{ id: "run-fresh", status: "succeeded" }, { id: "run-already", status: "succeeded" }]
      ]
    });
    const r = await f.runEval(["--watch", "--max-runs", "1", "--evaluator", "answer-quality", "--json"]);
    expect(r.code).toBe(0);
    const events = r.out.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.some((e) => e.event === "skipped" && e.runId === "run-already" && e.reason === "already_evaluated")).toBe(true);
    expect(events.filter((e) => e.event === "evaluated").map((e) => e.runId)).toEqual(["run-fresh"]);
    expect(events.at(-1)).toMatchObject({ event: "summary", evaluated: 1, skippedAlreadyEvaluated: 1 });
  });

  it("forwards AbortSignal cleanly through runsCommand", async () => {
    const f = await createFixture({ polls: [[]] });
    const controller = new AbortController();
    controller.abort();
    let out = "", err = "";
    const code = await runsCommand(
      ["evaluate", "--watch", "--evaluator", "answer-quality", "--server", f.url, "--token-file", f.tokenFile],
      { stdout: (c) => { out += c; }, stderr: (c) => { err += c; }, signal: controller.signal }
    );
    expect(code).toBe(130);
    expect(err).toBe("");
    expect(out).toContain("summary: evaluated 0");
  });

  it("retries transient 503 outages while watching and recovers on the next poll", async () => {
    const f = await createFixture({
      polls: [
        [],
        "fail-503",
        [{ id: "run-after-outage", status: "succeeded" }]
      ]
    });
    const r = await f.runEval(["--watch", "--max-runs", "1", "--interval-ms", "100", "--evaluator", "answer-quality"]);
    expect(r.code).toBe(0);
    expect(r.err).toContain("retrying");
    expect(r.err).toContain("reachable again");
    expect(r.out).toContain("evaluated run-after-outage");
  });
});

describe("omega runs evaluate --backfill and --sample", () => {
  it("skips already-evaluated runs and evaluates the latest N un-evaluated completed runs, then exits 0", async () => {
    const f = await createFixture({
      preEvaluated: ["run-5", "run-3"],
      polls: [[
        { id: "run-5", status: "succeeded" },
        { id: "run-4", status: "succeeded" },
        { id: "run-3", status: "succeeded" },
        { id: "run-2", status: "succeeded" },
        { id: "run-1", status: "succeeded" },
        { id: "run-0", status: "succeeded" }
      ]]
    });
    const r = await f.runEval(["--backfill", "3", "--evaluator", "answer-quality", "--json"]);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    const posts = f.seen.filter((q) => q.method === "POST").map((q) => q.path);
    expect(posts).toEqual([
      "/studio/v1/runs/run-4/evaluations",
      "/studio/v1/runs/run-2/evaluations",
      "/studio/v1/runs/run-1/evaluations"
    ]);
    // run-0 must not even be checked once 3 un-evaluated runs have been processed.
    expect(f.seen.some((q) => q.path.includes("run-0"))).toBe(false);
    const events = r.out.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.at(-1)).toMatchObject({
      event: "summary",
      mode: "backfill",
      evaluated: 3,
      skippedAlreadyEvaluated: 2,
      skippedSample: 0,
      stoppedReason: "completed"
    });
  });

  it("backfills latest N un-evaluated runs first, then watches only newly completed runs (not older historical runs)", async () => {
    const f = await createFixture({
      preEvaluated: ["run-3"],
      polls: [
        [
          { id: "run-3", status: "succeeded" },
          { id: "run-2", status: "succeeded" },
          { id: "run-1", status: "succeeded" },
          { id: "run-old-unpicked", status: "succeeded" }
        ],
        [
          { id: "run-4", status: "succeeded" },
          { id: "run-3", status: "succeeded" },
          { id: "run-2", status: "succeeded" },
          { id: "run-1", status: "succeeded" },
          { id: "run-old-unpicked", status: "succeeded" }
        ]
      ]
    });
    const r = await f.runEval(["--backfill", "2", "--watch", "--max-runs", "3", "--interval-ms", "100", "--evaluator", "answer-quality", "--json"]);
    expect(r.code).toBe(0);
    const events = r.out.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const evaluated = events.filter((e) => e.event === "evaluated").map((e) => ({ phase: e.phase, runId: e.runId }));
    expect(evaluated).toEqual([
      { phase: "backfill", runId: "run-2" },
      { phase: "backfill", runId: "run-1" },
      { phase: "watch", runId: "run-4" }
    ]);
    expect(events.some((e) => e.runId === "run-old-unpicked")).toBe(false);
    expect(events.at(-1)).toMatchObject({ event: "summary", mode: "backfill+watch", evaluated: 3, stoppedReason: "max_runs" });
  });

  it("respects --max-runs during --backfill and does not enter watch loop once limit is reached", async () => {
    const f = await createFixture({
      polls: [[
        { id: "run-3", status: "succeeded" },
        { id: "run-2", status: "succeeded" },
        { id: "run-1", status: "succeeded" }
      ]]
    });
    const sleeps: number[] = [];
    const r = await f.runEval(["--backfill", "3", "--watch", "--max-runs", "1", "--evaluator", "answer-quality", "--json"], {
      sleep: async (ms) => { sleeps.push(ms); }
    });
    expect(r.code).toBe(0);
    expect(sleeps).toEqual([]);
    const events = r.out.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.filter((e) => e.event === "evaluated").map((e) => e.runId)).toEqual(["run-3"]);
    expect(events.at(-1)).toMatchObject({ event: "summary", evaluated: 1, stoppedReason: "max_runs" });
  });

  it("applies --sample 0, 1, and 0.5 deterministically with --seed", async () => {
    const specs: RunSpec[] = Array.from({ length: 20 }, (_, i) => ({ id: `sample-run-${i}`, status: "succeeded" }));

    const fZero = await createFixture({ polls: [specs] });
    const rZero = await fZero.runEval(["--backfill", "20", "--sample", "0", "--evaluator", "answer-quality", "--json"]);
    expect(rZero.code).toBe(0);
    expect(fZero.seen.filter((q) => q.method === "POST")).toHaveLength(0);
    const zeroSummary = JSON.parse(rZero.out.trim().split("\n").at(-1)!) as Record<string, unknown>;
    expect(zeroSummary).toMatchObject({ event: "summary", evaluated: 0, skippedSample: 20, sampleRate: 0 });

    const fOne = await createFixture({ polls: [specs] });
    const rOne = await fOne.runEval(["--backfill", "20", "--sample", "1", "--evaluator", "answer-quality", "--json"]);
    expect(rOne.code).toBe(0);
    expect(fOne.seen.filter((q) => q.method === "POST")).toHaveLength(20);

    const fHalfA = await createFixture({ polls: [specs] });
    const fHalfB = await createFixture({ polls: [specs] });
    const rHalfA = await fHalfA.runEval(["--backfill", "20", "--sample", "0.5", "--seed", "7", "--evaluator", "answer-quality", "--json"]);
    const rHalfB = await fHalfB.runEval(["--backfill", "20", "--sample", "0.5", "--seed", "7", "--evaluator", "answer-quality", "--json"]);
    expect(rHalfA.code).toBe(0);
    expect(rHalfB.code).toBe(0);
    const expectedKept = specs.filter((s) => shouldSampleRun(s.id, 0.5, 7)).map((s) => `/studio/v1/runs/${s.id}/evaluations`);
    expect(fHalfA.seen.filter((q) => q.method === "POST").map((q) => q.path)).toEqual(expectedKept);
    expect(fHalfB.seen.filter((q) => q.method === "POST").map((q) => q.path)).toEqual(expectedKept);
  });

  it("redacts the bearer token in both human and --json output", async () => {
    const f = await createFixture({
      polls: [[{ id: "run-secret", status: "succeeded" }]],
      postOverride: (runId) => ({ status: 201, body: makeEvaluation(runId, "eval-secret", { reason: `Leaked ${token} here` }) })
    });
    const textRes = await f.runEval(["--backfill", "1", "--evaluator", "answer-quality"]);
    expect(textRes.code).toBe(0);
    expect(textRes.out + textRes.err).not.toContain(token);

    const fJson = await createFixture({
      polls: [[{ id: "run-secret", status: "succeeded" }]],
      postOverride: (runId) => ({ status: 201, body: makeEvaluation(runId, "eval-secret", { reason: `Leaked ${token} here` }) })
    });
    const jsonRes = await fJson.runEval(["--backfill", "1", "--evaluator", "answer-quality", "--json"]);
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.out + jsonRes.err).not.toContain(token);
  });

  it("continues after per-run 409 errors and stops on fatal 422/403 refusals", async () => {
    const fPerRun = await createFixture({
      polls: [[{ id: "run-bad", status: "succeeded" }, { id: "run-good", status: "succeeded" }]],
      postOverride: (runId) => runId === "run-bad"
        ? { status: 409, body: { error: { code: "run_not_scorable", message: "Output missing" } } }
        : undefined
    });
    const rPerRun = await fPerRun.runEval(["--backfill", "2", "--evaluator", "answer-quality", "--json"]);
    expect(rPerRun.code).toBe(1);
    const events = rPerRun.out.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.some((e) => e.event === "error" && e.runId === "run-bad")).toBe(true);
    expect(events.some((e) => e.event === "evaluated" && e.runId === "run-good")).toBe(true);
    expect(events.at(-1)).toMatchObject({ event: "summary", evaluated: 1, errors: 1 });

    const fFatal = await createFixture({
      polls: [[{ id: "run-1", status: "succeeded" }, { id: "run-2", status: "succeeded" }]],
      postOverride: () => ({ status: 422, body: { error: { code: "invalid_experiment", message: `Unknown evaluator (${token})` } } })
    });
    const rFatal = await fFatal.runEval(["--backfill", "2", "--evaluator", "answer-quality"]);
    expect(rFatal.code).toBe(1);
    expect(rFatal.err).toContain("HTTP 422");
    expect(rFatal.err).not.toContain(token);
    expect(fFatal.seen.filter((q) => q.method === "POST")).toHaveLength(1);
  });
});

describe("omega runs evaluate --watch / --backfill validation and help", () => {
  it("exits 2 with zero HTTP requests on invalid flag combinations and bad values", async () => {
    const f = await createFixture({ polls: [[{ id: "run-1", status: "succeeded" }]] });
    const badCases: readonly (readonly string[])[] = [
      ["run-1", "--watch", "--evaluator", "answer-quality"],
      ["run-1", "--backfill", "5", "--evaluator", "answer-quality"],
      ["--watch", "--idempotency-key", "abc", "--evaluator", "answer-quality"],
      ["--backfill", "5", "--idempotency-key", "abc", "--evaluator", "answer-quality"],
      ["run-1", "--sample", "0.5", "--evaluator", "answer-quality"],
      ["run-1", "--seed", "1", "--evaluator", "answer-quality"],
      ["run-1", "--interval-ms", "500", "--evaluator", "answer-quality"],
      ["run-1", "--max-runs", "5", "--evaluator", "answer-quality"],
      ["--watch", "--sample", "NaN", "--evaluator", "answer-quality"],
      ["--watch", "--sample", "-0.1", "--evaluator", "answer-quality"],
      ["--watch", "--sample", "1.5", "--evaluator", "answer-quality"],
      ["--watch", "--sample", "Infinity", "--evaluator", "answer-quality"],
      ["--backfill", "0", "--evaluator", "answer-quality"],
      ["--backfill", "-2", "--evaluator", "answer-quality"],
      ["--backfill", "1001", "--evaluator", "answer-quality"],
      ["--backfill", "1.5", "--evaluator", "answer-quality"],
      ["--watch", "--interval-ms", "49", "--evaluator", "answer-quality"],
      ["--watch", "--interval-ms", "60001", "--evaluator", "answer-quality"],
      ["--watch", "--max-runs", "0", "--evaluator", "answer-quality"],
      ["--watch", "--max-runs", "10001", "--evaluator", "answer-quality"],
      ["--watch", "--seed", "-1", "--evaluator", "answer-quality"],
      ["--watch"]
    ];
    for (const args of badCases) {
      const r = await f.runEval(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.err, args.join(" ")).toMatch(/^error: /);
    }
    expect(f.seen).toHaveLength(0);
  });

  it("refuses active profile connections in --watch and --backfill modes", async () => {
    const f = await createFixture({ polls: [[{ id: "run-1", status: "succeeded" }]] });
    await f.setupProfile();
    const r = await f.runEval(["--backfill", "1", "--evaluator", "answer-quality"], { connect: false });
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/profile is never used/);
    expect(f.seen).toHaveLength(0);
  });

  it("advertises watch/backfill/sample flags in usage and runs --help", async () => {
    const usage = RUNS_COMMAND_USAGE.join("\n");
    expect(usage).toContain("omega runs evaluate <runId> --evaluator <name[@version]>");
    expect(usage).toContain("--watch");
    expect(usage).toContain("--backfill <n>");
    expect(usage).toContain("--sample <rate>");

    let help = "";
    expect(await runsCommand(["--help"], { stdout: (chunk) => { help += chunk; } })).toBe(0);
    expect(help).toContain("--backfill");
    expect(help).toContain("--sample");
    expect(help).toContain("--interval-ms");
  });
});
