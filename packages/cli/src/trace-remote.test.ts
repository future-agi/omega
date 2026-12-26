import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
// Loaded here, so that the first tests do not spend their time limit on loading it.
import "@omega/core";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { ownField } from "./own-fields.js";

// Loaded per test, so a broken module fails each test by its own name.
async function traceCommand(args: readonly string[], io: { stdout: { write(chunk: string): unknown }; stderr: { write(chunk: string): unknown } }): Promise<number> {
  const module = await import("./trace-command.js");
  return module.traceCommand(args, io);
}

const directories: string[] = [], servers: Server[] = [];
let suiteRoot: string;
beforeAll(async () => {
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  suiteRoot = await mkdtemp(join(root, "trace-remote-suite-"));
});
afterAll(async () => { await rm(suiteRoot, { recursive: true, force: true }); });
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

const profileToken = "profile-fixture-token-0123456789", envToken = "env-fixture-token-01234567890123", flagToken = "flag-fixture-token-0123456789012";
const RUN = "run/1"; // a slash, so the path encoding shows
const RUN_PATH = "/studio/v1/runs/run%2F1";
const row = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  id, workflowId: "support", status, createdAt: "2026-11-18T10:00:00.000Z", updatedAt: "2026-11-18T10:00:02.000Z",
  lastCheckpointId: null, threadId: null, entryId: "support", ...extra
});
const PAGE = { runs: [row(RUN, "succeeded", { traceId: "trace-abc" }), row("run-2", "failed")], total: 3, nextOffset: 2 };
const RUN_VIEW = { ...row(RUN, "succeeded"), traceId: "trace-abc", startedAt: "2026-11-18T10:00:00.000Z", endedAt: "2026-11-18T10:00:02.000Z",
  output: null, supersteps: 1, steps: [], checkpoints: [] };
const span = (id: string, kind: string, name: string, parentId: string | null, startedAt: string, endedAt: string | null, status: string, detail: string | null) =>
  ({ id, kind, name, nodeId: kind === "run" ? null : "agent", parentId, startedAt, endedAt, status, detail });
const SPANS = [
  span(`run:${RUN}`, "run", RUN, null, "2026-11-18T10:00:00.000Z", "2026-11-18T10:00:02.000Z", "succeeded", null),
  span("step:agent:1", "step", "agent", `run:${RUN}`, "2026-11-18T10:00:00.100Z", "2026-11-18T10:00:01.600Z", "failed", "boom"),
  span("call-1", "model", "gpt-fixture", "step:agent:1", "2026-11-18T10:00:00.200Z", "2026-11-18T10:00:00.600Z", "succeeded", "30 tokens")
];
const TRACE = { runId: RUN, traceId: "trace-abc", events: 7, spans: SPANS };
// One trace's page: GET /studio/v1/runs?traceId=… answers the runs with that trace id (normally one).
const byTrace = (traceId: string, ids: string[], total = ids.length) =>
  ({ body: { runs: ids.map((id) => row(id, "succeeded", { traceId })), total, nextOffset: ids.length < total ? ids.length : null } });
// The events a local trace file would hold for SPANS: one per span, at its start, under the run's trace id.
const LOCAL_EVENTS = [
  { id: `run:${RUN}`, traceId: "trace-abc", runId: RUN, kind: "run", timestamp: "2026-11-18T10:00:00.000Z",
    data: { name: RUN, status: "succeeded", endedAt: "2026-11-18T10:00:02.000Z" } },
  { id: "step:agent:1", traceId: "trace-abc", runId: RUN, kind: "step", timestamp: "2026-11-18T10:00:00.100Z",
    data: { name: "agent", status: "failed", nodeId: "agent", parentId: `run:${RUN}`, endedAt: "2026-11-18T10:00:01.600Z", detail: "boom" } },
  { id: "call-1", traceId: "trace-abc", runId: RUN, kind: "model", timestamp: "2026-11-18T10:00:00.200Z",
    data: { name: "gpt-fixture", status: "succeeded", nodeId: "agent", parentId: "step:agent:1", endedAt: "2026-11-18T10:00:00.600Z", detail: "30 tokens" } }
];
const tokens = (input: number, output: number) => ({ input, output, reasoning: 0, total: input + output, reportedCalls: 1 });
const priced = (usd: number | null) => ({ usd, pricedCalls: usd === null ? 0 : 1, unpriced: [] });
const node = (id: string, kind: string, parentId: string | null, extra: Record<string, unknown>) => ({
  id, kind, parentId, nodeId: "agent", occurrence: 1, status: "succeeded", startedAt: "2026-11-18T10:00:00.100Z",
  endedAt: "2026-11-18T10:00:01.600Z", offsetMs: 100, durationMs: 1500, ...extra
});
const TREE = {
  runId: RUN, status: "succeeded", live: false, contentLane: "local", throughSeq: 9, startedAt: "2026-11-18T10:00:00.000Z",
  endedAt: "2026-11-18T10:00:02.000Z", wallMs: 2000, agentMs: 1800, humanWaitMs: 200, idleMs: 0, modelCalls: 1, toolCalls: 1,
  tokens: tokens(10, 20), cost: priced(0.000125),
  nodes: [
    node("step:agent:1", "step", null, { nodeKind: "agent", input: { question: "SECRET-INPUT" }, output: "SECRET-OUTPUT", error: null,
      agentMs: 1300, humanWaitMs: 200, modelCalls: 1, toolCalls: 1, tokens: tokens(10, 20), cost: priced(0.000125) }),
    node("call-1", "model", "step:agent:1", { durationMs: 400, tokens: tokens(10, 20), cost: priced(0.000125), call: {
      callId: "call-1", model: "gpt-fixture", turn: 0, startedAt: "2026-11-18T10:00:00.200Z", durationMs: 400,
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 }, costUsd: 0.000125, toolCalls: [],
      content: { promptSource: "messages", prompt: [{ role: "user", content: "SECRET-PROMPT" }], response: "SECRET-REPLY" } } }),
    node("tool:t1", "tool", "step:agent:1", { durationMs: 50, call: { callId: "t1", toolName: "search", source: "model", tag: null, status: "succeeded",
      startedAt: "2026-11-18T10:00:00.700Z", durationMs: 50, progress: [], error: null, arguments: { q: "SECRET-ARGS" }, result: "SECRET-RESULT" } }),
    node("wait:i1", "wait", null, { status: "waited", durationMs: 200, waitKind: "approval", label: "SECRET-LABEL", decision: "approve", withdrawn: false })
  ]
};
const CONTENT = ["SECRET-INPUT", "SECRET-OUTPUT", "SECRET-PROMPT", "SECRET-REPLY", "SECRET-ARGS", "SECRET-RESULT", "SECRET-LABEL"];
interface Reply { status?: number; body?: unknown; raw?: string; location?: string }

async function fixture(routes: Record<string, Reply> = {}) {
  const dir = await mkdtemp(join(suiteRoot, "case-")); directories.push(dir);
  vi.stubEnv("HOME", dir); vi.stubEnv("USERPROFILE", dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_TRACES_SERVER", undefined); vi.stubEnv("OMEGA_TRACES_TOKEN_FILE", undefined);
  createProfile({ name: "active" }); setActiveProfile(process.env, "active");
  const tokenFile = join(profileHome(), "token"), envFile = join(dir, "env-token"), flagFile = join(dir, "flag-token");
  await writeFile(tokenFile, profileToken, { mode: 0o600 });
  await writeFile(envFile, envToken, { mode: 0o644 }); await writeFile(flagFile, flagToken, { mode: 0o644 });
  const seen: { method: string; url: string; authorization: string | undefined }[] = [];
  const defaults: Record<string, Reply> = {
    "/studio/v1/runs": { body: PAGE }, [RUN_PATH]: { body: RUN_VIEW }, [`${RUN_PATH}/trace`]: { body: TRACE }, [`${RUN_PATH}/trace-tree`]: { body: TREE }
  };
  const server = createServer((req, res) => {
    const method = ownField(req, "method") ?? "", url = ownField(req, "url") ?? "";
    const authorization = Object.hasOwn(req.headers, "authorization") ? ownField(req.headers, "authorization") : undefined;
    seen.push({ method, url, authorization });
    const path = url.split("?")[0]!;
    const reply = Object.hasOwn(routes, path) ? routes[path]! : Object.hasOwn(defaults, path) ? defaults[path]! : { status: 404, body: { error: "not_found" } };
    const location = Object.hasOwn(reply, "location") ? reply.location : undefined;
    res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...(location ? { location } : {}) });
    res.end(reply.raw ?? JSON.stringify(reply.body));
  });
  servers.push(server); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requester = captureProfileRequester();
  const profile = (connection: { studioServer?: string; tokenFile?: string } | undefined = { studioServer: url, tokenFile }) =>
    setProfileConnection(process.env, "active", connection, requester);
  const run = async (...args: string[]) => {
    let stdout = "", stderr = "";
    const code = await traceCommand(args, { stdout: { write: (text) => { stdout += text; } }, stderr: { write: (text) => { stderr += text; } } });
    return { code, stdout, stderr };
  };
  const flags = ["--server", url, "--token-file", flagFile];
  return { dir, url, seen, run, profile, flags, envFile, flagFile, tokenFile };
}

describe("omega trace list|get|export against a Studio server", () => {
  it("selects local with --trace-file, remote with a connection, and keeps today's error with neither", async () => {
    const { run, seen, flags, url, envFile, profile, dir } = await fixture();
    // Neither: today's local error, and no request.
    expect(await run("list")).toEqual({ code: 2, stdout: "error: --trace-file needs a <path>\n", stderr: "" });
    // --trace-file with any connection flag: refused before any read.
    const local = join(dir, "traces.json"); await writeFile(local, JSON.stringify({ events: LOCAL_EVENTS }));
    expect((await run("list", "--trace-file", local, "--server", url)).code).toBe(2);
    expect((await run("export", "--trace-file", local, "--token-file", envFile)).code).toBe(2);
    expect(seen).toHaveLength(0);
    // --trace-file alone stays local, even with a profile server.
    profile();
    const listed = await run("list", "--trace-file", local, "--json");
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout).traces[0].traceId).toBe("trace-abc");
    expect(seen).toHaveLength(0);
    // Flags, the environment pair, and the active profile's Studio pair are each remote.
    expect((await run("list", ...flags)).code).toBe(0);
    vi.stubEnv("OMEGA_TRACES_SERVER", url); vi.stubEnv("OMEGA_TRACES_TOKEN_FILE", envFile);
    expect((await run("list")).code).toBe(0);
    vi.stubEnv("OMEGA_TRACES_SERVER", undefined); vi.stubEnv("OMEGA_TRACES_TOKEN_FILE", undefined);
    expect((await run("list")).code).toBe(0);
    expect(seen.map((request) => request.authorization)).toEqual([`Bearer ${flagToken}`, `Bearer ${envToken}`, `Bearer ${profileToken}`]);
  });

  it("refuses a lone or mixed connection pair with exit 2 before any request", async () => {
    const { run, seen, url, flagFile, envFile } = await fixture();
    for (const args of [["--server", url], ["--token-file", flagFile]]) {
      const result = await run("list", ...args);
      expect(result.code).toBe(2);
      expect(result.stderr).toMatch(/^error: invalid_request: Use matched pairs/u);
    }
    vi.stubEnv("OMEGA_TRACES_SERVER", url);
    expect((await run("list")).code).toBe(2);
    // A flag half never borrows the environment's other half.
    vi.stubEnv("OMEGA_TRACES_TOKEN_FILE", envFile);
    expect((await run("get", "--run", RUN, "--server", url)).code).toBe(2);
    expect(seen).toHaveLength(0);
  });

  it("lists one page of runs with their trace ids and entries, forwarding status, limit and offset", async () => {
    // A queued run has not started, so Studio serves its traceId as "": shown as "-", never refused.
    const page = { runs: [...PAGE.runs, row("run-3", "queued", { traceId: "" })], total: 4, nextOffset: 3 };
    const { run, seen, flags } = await fixture({ "/studio/v1/runs": { body: page } });
    const human = await run("list", "--status", "waiting_for_input", "--limit", "3", "--offset", "0", ...flags);
    expect(human.code).toBe(0);
    expect(human.stdout).toBe([
      "TRACE  RUN  ENTRY  AGENT  STATUS  STARTED", "trace-abc  run/1  support  -  succeeded  2026-11-18T10:00:00.000Z", "-  run-2  support  -  failed  2026-11-18T10:00:00.000Z",
      "-  run-3  support  -  queued  2026-11-18T10:00:00.000Z", "More runs: use --offset 3.", ""
    ].join("\n"));
    expect(seen[0]!.url).toBe("/studio/v1/runs?limit=3&offset=0&status=waiting");
    const json = await run("list", "--json", ...flags);
    expect(JSON.parse(json.stdout)).toEqual({ runs: [
      { traceId: "trace-abc", runId: RUN, status: "succeeded", startedAt: "2026-11-18T10:00:00.000Z", workflowId: "support", entryId: "support" },
      { traceId: null, runId: "run-2", status: "failed", startedAt: "2026-11-18T10:00:00.000Z", workflowId: "support", entryId: "support" },
      { traceId: null, runId: "run-3", status: "queued", startedAt: "2026-11-18T10:00:00.000Z", workflowId: "support", entryId: "support" }
    ], total: 4, nextOffset: 3 });
    expect(seen).toHaveLength(2);
    for (const bad of [["--limit", "0"], ["--limit", "1001"], ["--offset", "-1"], ["--status", "done"], ["--run", RUN]]) {
      expect((await run("list", ...bad, ...flags)).code, bad.join(" ")).toBe(2);
    }
    expect(seen).toHaveLength(2);
  });

  it("gets a run's spans as a compact tree, path-encoding the run id and refusing . and ..", async () => {
    const { run, seen, flags } = await fixture();
    const human = await run("get", "--run", RUN, ...flags);
    expect(human.code).toBe(0);
    expect(human.stdout).toBe([
      "run run/1  trace trace-abc  7 events  3 spans",
      "run/1  run  succeeded  2000ms",
      "  agent  step  failed  1500ms  boom",
      "    gpt-fixture  model  succeeded  400ms  30 tokens", ""
    ].join("\n"));
    expect(seen[0]!.url).toBe(`${RUN_PATH}/trace`);
    expect(JSON.parse((await run("get", "--run", RUN, "--json", ...flags)).stdout)).toEqual(TRACE);
    for (const id of [".", ".."]) expect((await run("get", "--run", id, ...flags)).code).toBe(2);
    expect((await run("get", ...flags)).code).toBe(2);
    expect((await run("get", "trace-abc", "--run", RUN, ...flags)).code).toBe(2); // one key: a trace id or --run, not both
    expect((await run("get", "trace-abc", "trace-def", ...flags)).code).toBe(2);
    expect(seen).toHaveLength(2);
  });

  it("gets and exports by trace id: one filtered runs read finds the run, then its trace is read by run id", async () => {
    const { run, seen, flags, dir } = await fixture({ "/studio/v1/runs": byTrace("trace-abc", [RUN]) });
    const human = await run("get", "trace-abc", ...flags);
    expect(human.code).toBe(0);
    expect(human.stdout.split("\n")[0]).toBe("run run/1  trace trace-abc  7 events  3 spans");
    expect(seen.map((request) => request.url)).toEqual(["/studio/v1/runs?traceId=trace-abc&limit=20", `${RUN_PATH}/trace`]);
    expect((await run("get", "trace-abc", "--tree", ...flags)).code).toBe(0);
    expect(seen.at(-1)!.url).toBe(`${RUN_PATH}/trace-tree`);
    const local = join(dir, "traces.json"); await writeFile(local, JSON.stringify({ events: LOCAL_EVENTS }));
    const remote = await run("export", "--trace-id", "trace-abc", "--format", "otlp", ...flags);
    expect(remote.code).toBe(0);
    expect(remote.stdout).toBe((await run("export", "--trace-file", local, "--format", "otlp")).stdout);
    expect(seen.slice(-2).map((request) => request.url)).toEqual(["/studio/v1/runs?traceId=trace-abc&limit=20", `${RUN_PATH}/trace`]);
    // Usage: one key, a bounded trace id, and no trace id on list; all refused before any request.
    const before = seen.length;
    for (const args of [["export", ...flags], ["export", "--run", RUN, "--trace-id", "trace-abc", ...flags], ["get", "x".repeat(257), ...flags],
      ["export", "--trace-id", "x".repeat(257), ...flags], ["list", "--trace-id", "trace-abc", ...flags]]) {
      expect((await run(...args)).code, args.slice(0, 3).join(" ")).toBe(2);
    }
    expect(seen).toHaveLength(before);
  });

  it("exits 1 when no run, or more than one run, has the trace id, naming the runs to pick from", async () => {
    const none = await fixture({ "/studio/v1/runs": byTrace("trace-zzz", []) });
    const missing = await none.run("get", "trace-zzz", ...none.flags);
    expect(missing).toEqual({ code: 1, stdout: "",
      stderr: "error: request_failed: No run has trace trace-zzz (a run id goes in --run <runId>); see omega trace list.\n" });
    expect(none.seen).toHaveLength(1);
    const many = await fixture({ "/studio/v1/runs": byTrace("trace-dup", [RUN, "run-2"], 3) });
    const ambiguous = await many.run("export", "--trace-id", "trace-dup", ...many.flags);
    expect(ambiguous).toEqual({ code: 1, stdout: "",
      stderr: "error: request_failed: Trace trace-dup belongs to 3 runs: run/1, run-2 and 1 more; pick one with --run <runId>.\n" });
    expect(many.seen).toHaveLength(1);
    // At most 5 run ids are named, so the line keeps its hint within the 320-character display cut.
    const ids = Array.from({ length: 20 }, (_, i) => `run-${String(i).padStart(2, "0")}-0123456789abcdef0123456789ab`);
    const wide = await fixture({ "/studio/v1/runs": byTrace("trace-dup", ids, 42) });
    const named = await wide.run("get", "trace-dup", ...wide.flags);
    expect(named.code).toBe(1);
    expect(named.stderr).toBe(`error: request_failed: Trace trace-dup belongs to 42 runs: ${ids.slice(0, 5).join(", ")} and 37 more; pick one with --run <runId>.\n`);
    // A server without the traceId filter refuses the query (400): say so, and point at --run.
    const old = await fixture({ "/studio/v1/runs": { status: 400, body: { error: "invalid_request" } } });
    expect(await old.run("get", "trace-abc", ...old.flags)).toEqual({ code: 1, stdout: "",
      stderr: "error: request_failed: This Studio server does not look runs up by trace id (HTTP 400); use --run <runId>.\n" });
  });

  it("gets the trace tree with model, tokens, latency and cost, and never prints content for a person", async () => {
    const { run, seen, flags } = await fixture();
    const human = await run("get", "--run", RUN, "--tree", ...flags);
    expect(human.code).toBe(0);
    expect(seen[0]!.url).toBe(`${RUN_PATH}/trace-tree`);
    expect(human.stdout).toBe([
      "run run/1  succeeded  wall 2000ms  model calls 1  tool calls 1  tokens 30  cost $0.000125",
      "step agent#1  succeeded  1500ms  tokens 30  cost $0.000125",
      "  model gpt-fixture  succeeded  400ms  tokens 10/20/30  cost $0.000125",
      "  tool search  succeeded  50ms",
      "wait approval  waited  200ms  decision approve", ""
    ].join("\n"));
    for (const content of CONTENT) expect(human.stdout).not.toContain(content);
    // --json prints the tree as served (its content included), as one line.
    const json = await run("get", "--run", RUN, "--tree", "--json", ...flags);
    expect(JSON.parse(json.stdout)).toEqual(TREE);
  });

  it("exports jsonl and otlp byte for byte as the local export of the same spans, and tree as the served JSON", async () => {
    const { run, seen, flags, dir } = await fixture();
    const local = join(dir, "traces.json"); await writeFile(local, JSON.stringify({ events: LOCAL_EVENTS }));
    for (const format of ["jsonl", "otlp"]) {
      const remote = await run("export", "--run", RUN, "--format", format, ...flags);
      const expected = await run("export", "--trace-file", local, "--format", format);
      expect(remote.code).toBe(0); expect(expected.code).toBe(0);
      expect(remote.stdout).toBe(expected.stdout);
    }
    expect((await run("export", "--run", RUN, ...flags)).stdout).toBe(`${LOCAL_EVENTS.map((event) => JSON.stringify(event)).join("\n")}\n`);
    const otlp = JSON.parse((await run("export", "--run", RUN, "--format", "otlp", ...flags)).stdout);
    expect(otlp.resourceSpans[0].scopeSpans[0].spans.map((item: { status?: unknown }) => item.status ?? null)).toEqual([null, { code: 2 }, null]);
    const tree = await run("export", "--run", RUN, "--format", "tree", ...flags);
    expect(tree.code).toBe(0);
    expect(JSON.parse(tree.stdout)).toEqual(TREE);
    // The trace carries its trace id, so an export reads only the trace: no GET of the run.
    expect(seen.map((request) => request.url)).toEqual([`${RUN_PATH}/trace`, `${RUN_PATH}/trace`, `${RUN_PATH}/trace`, `${RUN_PATH}/trace`,
      `${RUN_PATH}/trace-tree`]);
    for (const bad of [["--format", "csv"], ["--json"]]) expect((await run("export", "--run", RUN, ...bad, ...flags)).code, bad.join(" ")).toBe(2);
  });

  it("exports from a server whose trace has no traceId field by reading the run's trace id once", async () => {
    const { runId, events, spans } = TRACE;
    const { run, seen, flags } = await fixture({ [`${RUN_PATH}/trace`]: { body: { runId, events, spans } } });
    const result = await run("export", "--run", RUN, ...flags);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`${LOCAL_EVENTS.map((event) => JSON.stringify(event)).join("\n")}\n`);
    expect(seen.map((request) => request.url)).toEqual([`${RUN_PATH}/trace`, RUN_PATH]);
  });

  it("writes --out as a new 0600 file and refuses an existing path or link before any request", async () => {
    const { run, seen, flags, dir } = await fixture();
    const out = join(dir, "trace.jsonl");
    const written = await run("export", "--run", RUN, "--out", out, ...flags);
    expect(written).toEqual({ code: 0, stdout: "", stderr: "" });
    expect((await lstat(out)).mode & 0o777).toBe(0o600);
    expect(await readFile(out, "utf8")).toBe(`${LOCAL_EVENTS.map((event) => JSON.stringify(event)).join("\n")}\n`);
    const requests = seen.length;
    const again = await run("export", "--run", RUN, "--format", "tree", "--out", out, ...flags);
    expect(again.code).toBe(2);
    expect(again.stderr).toContain("existing path is refused");
    const link = join(dir, "link.json"); await symlink(join(dir, "missing-target.json"), link);
    expect((await run("export", "--run", RUN, "--out", link, ...flags)).code).toBe(2);
    expect(seen).toHaveLength(requests);
    expect(await readFile(out, "utf8")).toBe(`${LOCAL_EVENTS.map((event) => JSON.stringify(event)).join("\n")}\n`);
  });

  it("masks the bearer in every output, including exports and --out files", async () => {
    const echoed = { ...TRACE, spans: SPANS.map((item) => ({ ...item, detail: `token ${flagToken}` })) };
    const treeEcho = { ...TREE, nodes: TREE.nodes.map((item) => item.kind === "step" ? { ...item, nodeId: flagToken } : item) };
    const pageEcho = { ...PAGE, runs: [row(RUN, "succeeded", { traceId: flagToken })], total: 1, nextOffset: null };
    const { run, flags, dir } = await fixture({ [`${RUN_PATH}/trace`]: { body: echoed }, [`${RUN_PATH}/trace-tree`]: { body: treeEcho }, "/studio/v1/runs": { body: pageEcho } });
    const outputs = [
      await run("list", ...flags), await run("list", "--json", ...flags),
      await run("get", "--run", RUN, ...flags), await run("get", "--run", RUN, "--json", ...flags),
      await run("get", "--run", RUN, "--tree", ...flags), await run("get", "--run", RUN, "--tree", "--json", ...flags),
      await run("export", "--run", RUN, ...flags), await run("export", "--run", RUN, "--format", "otlp", ...flags),
      await run("export", "--run", RUN, "--format", "tree", ...flags)
    ];
    for (const result of outputs) {
      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain(flagToken);
      expect(result.stdout).toContain("[redacted]");
    }
    const out = join(dir, "masked.jsonl");
    expect((await run("export", "--run", RUN, "--out", out, ...flags)).code).toBe(0);
    const file = await readFile(out, "utf8");
    expect(file).not.toContain(flagToken); expect(file).toContain("[redacted]");
  });

  it("validates every response shape, refuses redirects, and exits 1 without output", async () => {
    const cases: Array<[string[], Record<string, Reply>]> = [
      [["list"], { "/studio/v1/runs": { body: { runs: [{ id: RUN }], total: 1, nextOffset: null } } }],
      [["list"], { "/studio/v1/runs": { body: { ...PAGE, nextOffset: 5 } } }],
      [["list"], { "/studio/v1/runs": { body: { crons: [] } } }],
      [["get", "--run", RUN], { [`${RUN_PATH}/trace`]: { body: { ...TRACE, runId: "other" } } }],
      [["get", "--run", RUN], { [`${RUN_PATH}/trace`]: { body: { ...TRACE, spans: [{ ...SPANS[0], kind: "bogus" }] } } }],
      [["get", "--run", RUN, "--tree"], { [`${RUN_PATH}/trace-tree`]: { body: { ...TREE, nodes: [{ id: "x", kind: "step" }] } } }],
      [["get", "--run", RUN, "--tree"], { [`${RUN_PATH}/trace-tree`]: { body: { ...TREE, runId: "other" } } }],
      [["export", "--run", RUN], { [`${RUN_PATH}/trace`]: { body: { ...TRACE, traceId: "" } } }],
      [["get", "--run", RUN], { [`${RUN_PATH}/trace`]: { body: { ...TRACE, traceId: 5 } } }],
      [["list"], { "/studio/v1/runs": { body: { runs: [row(RUN, "succeeded", { traceId: 5 })], total: 1, nextOffset: null } } }],
      // A server that ignores the traceId filter answers other traces' runs: refused, never taken as the match.
      [["get", "trace-abc"], { "/studio/v1/runs": { body: { runs: [row(RUN, "succeeded", { traceId: "trace-other" })], total: 1, nextOffset: null } } }],
      [["export", "--run", RUN], { [`${RUN_PATH}/trace`]: { body: { runId: RUN, events: 7, spans: SPANS } }, [RUN_PATH]: { body: { ...RUN_VIEW, traceId: "" } } }],
      [["export", "--run", RUN, "--format", "otlp"], { [`${RUN_PATH}/trace`]: { body: { ...TRACE, spans: [{ ...SPANS[0], startedAt: "yesterday" }] } } }],
      [["get", "--run", RUN], { [`${RUN_PATH}/trace`]: { raw: "not json" } }],
      [["get", "--run", RUN], { [`${RUN_PATH}/trace`]: { status: 302, location: "https://example.invalid/", body: TRACE } }],
      [["list"], { "/studio/v1/runs": { status: 500, body: { error: "boom" } } }]
    ];
    for (const [args, routes] of cases) {
      const { run, flags } = await fixture(routes);
      const result = await run(...args, ...flags);
      expect(result.code, `${args.join(" ")} ${JSON.stringify(routes).slice(0, 120)}`).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/^error: (invalid_response|request_failed): /u);
    }
  });
});

const ask = (status: string, agentId: string, extra: Record<string, unknown> = {}) => ({
  status, code: null, agentId, agentName: agentId === "payroll" ? "Payroll" : "Travel Desk", sent: null, limit: null, runId: null, open: false, ...extra
});
const askNode = (callId: string, toolName: string, durationMs: number, extra: Record<string, unknown>) => node(`tool:${callId}`, "tool", "step:agent:1", {
  durationMs, call: { callId, toolName, source: "model", tag: toolName === "ask_agent" ? "writes" : "read-only", status: "succeeded",
    startedAt: "2026-11-18T10:00:00.700Z", durationMs, progress: [], error: null, arguments: { agent: "SECRET-ASK-ARGS" }, ...extra }
});
describe("omega trace get --tree: an ask_agent call's line says how the ask went", () => {
  const ASK_TREE = {
    ...TREE, toolCalls: 7,
    nodes: [
      TREE.nodes[0],
      askNode("a1", "ask_agent", 6, { ask: ask("refused", "payroll", { code: "ask_refused_by_target" }) }),
      askNode("a2", "ask_agent", 1200, { ask: ask("done", "travel-desk", { runId: "run_travel_1", sent: 1, limit: 2 }) }),
      askNode("a3", "ask_agent", 3013, { ask: ask("timed_out", "travel-desk", { code: "ask_timeout", open: true, sent: 2, limit: 2 }) }),
      askNode("a4", "ask_agent", 7, { ask: ask("not_sent", "travel-desk", { code: "ask_run_limit", sent: 2, limit: 2 }) }),
      askNode("a5", "ask_agent_result", 5000, { ask: ask("done", "travel-desk", { runId: "run_travel_2" }) }),
      askNode("a6", "ask_agent", 40, { ask: ask("failed", "travel-desk", { code: "ask_target_failed" }) }),
      askNode("a7", "ask_agent", 2, { ask: ask("open", "travel-desk", { open: true }) })
    ]
  };

  it("refused, answered, timed out open, not sent, collected, failed and open, each with its code and time", async () => {
    const { run, flags } = await fixture({ [`${RUN_PATH}/trace-tree`]: { body: ASK_TREE } });
    const human = await run("get", "--run", RUN, "--tree", ...flags);
    expect(human.code).toBe(0);
    expect(human.stdout.split("\n").filter((line) => line.startsWith("  tool "))).toEqual([
      "  tool ask_agent → payroll  refused (ask_refused_by_target)  6ms",
      "  tool ask_agent → travel-desk  answered  1200ms",
      "  tool ask_agent → travel-desk  stopped waiting; answer can be collected later (ask_timeout)  3013ms",
      "  tool ask_agent → travel-desk  not sent (ask_run_limit)  7ms",
      "  tool ask_agent_result → travel-desk  answered  5000ms",
      "  tool ask_agent → travel-desk  failed (ask_target_failed)  40ms",
      "  tool ask_agent → travel-desk  open  2ms"
    ]);
    expect(human.stdout).not.toContain("succeeded  6ms");
    expect(human.stdout).not.toContain("SECRET-ASK-ARGS");
  });

  it("a tree from a server that stamps no ask reads the outcome from the kept result; without either the line is as before", async () => {
    const result = { askId: "ask_1", status: "refused", agent: { id: "payroll", name: "Payroll" }, code: "ask_refused_by_target", message: "SECRET-ASK-MESSAGE" };
    const { run, flags } = await fixture({ [`${RUN_PATH}/trace-tree`]: { body: { ...TREE, toolCalls: 2, nodes: [
      TREE.nodes[0], askNode("a1", "ask_agent", 6, { result }), askNode("a2", "ask_agent", 9, {})
    ] } } });
    const human = await run("get", "--run", RUN, "--tree", ...flags);
    expect(human.stdout.split("\n").filter((line) => line.startsWith("  tool "))).toEqual([
      "  tool ask_agent → payroll  refused (ask_refused_by_target)  6ms",
      "  tool ask_agent  succeeded  9ms"
    ]);
    expect(human.stdout).not.toContain("SECRET-ASK-MESSAGE");
  });

  it("a timed-out ask a later call collected says when it timed out and which call collected it", async () => {
    // The ask waited 3.0 s and timed out; a5 collected it 5.6 s after the ask (afterMs runs to the collection).
    const collected = { code: "ask_timeout", open: false, runId: "run_travel_2", collectedBy: { callId: "a5", afterMs: 5600 } };
    const handle = { open: false, collectedBy: { callId: "a5", afterMs: 4200 } };
    const { run, flags } = await fixture({ [`${RUN_PATH}/trace-tree`]: { body: { ...TREE, toolCalls: 4, nodes: [
      TREE.nodes[0],
      askNode("a3", "ask_agent", 3013, { askWait: { timeoutMs: 3000, limit: 2 }, ask: ask("timed_out", "travel-desk", collected) }),
      askNode("a4", "ask_agent", 3013, { ask: ask("timed_out", "travel-desk", { code: "ask_timeout", open: true }) }),
      askNode("a6", "ask_agent", 4, { ask: ask("open", "travel-desk", handle) }),
      askNode("a5", "ask_agent_result", 2500, { ask: ask("done", "travel-desk", { runId: "run_travel_2" }) })
    ] } } });
    const human = await run("get", "--run", RUN, "--tree", ...flags);
    expect(human.code).toBe(0);
    expect(human.stdout.split("\n").filter((line) => line.startsWith("  tool "))).toEqual([
      "  tool ask_agent → travel-desk  timed out after 3.0 s (ask_timeout) · collected by a5, 5.6 s after the ask  3013ms",
      "  tool ask_agent → travel-desk  stopped waiting; answer can be collected later (ask_timeout)  3013ms",
      "  tool ask_agent → travel-desk  collected by a5, 4.2 s after the ask  4ms",
      "  tool ask_agent_result → travel-desk  answered  2500ms"
    ]);
  });

  it("a running poll says which call collected the ask, while an uncollected poll says open", async () => {
    const collected = { open: false, collectedBy: { callId: "a4", afterMs: 3400 } };
    const { run, flags } = await fixture({ [`${RUN_PATH}/trace-tree`]: { body: { ...TREE, toolCalls: 4, nodes: [
      TREE.nodes[0],
      askNode("a1", "ask_agent_result", 6, { ask: ask("open", "travel-desk", { open: true }) }),
      askNode("a2", "ask_agent_result", 7, { ask: ask("open", "travel-desk", collected) }),
      askNode("a3", "ask_agent_result", 8, { ask: ask("running", "travel-desk", collected) }),
      askNode("a4", "ask_agent_result", 400, { ask: ask("done", "travel-desk", { runId: "run_travel_2" }) })
    ] } } });
    const human = await run("get", "--run", RUN, "--tree", ...flags);
    expect(human.code).toBe(0);
    expect(human.stdout.split("\n").filter((line) => line.startsWith("  tool "))).toEqual([
      "  tool ask_agent_result → travel-desk  open  6ms",
      "  tool ask_agent_result → travel-desk  running · collected by a4, 3.4 s after the ask  7ms",
      "  tool ask_agent_result → travel-desk  running · collected by a4, 3.4 s after the ask  8ms",
      "  tool ask_agent_result → travel-desk  answered  400ms"
    ]);
  });

  it("a limit stop reads not sent, from a not_sent result or an older refused one with a limit code; a policy refusal reads refused", async () => {
    const result = (status: string, code: string) => ({ askId: `ask_${code}`, status, agent: { id: "travel-desk", name: "Travel Desk" }, code, asks: { sent: 2, limit: 2 } });
    const { run, flags } = await fixture({ [`${RUN_PATH}/trace-tree`]: { body: { ...TREE, toolCalls: 3, nodes: [
      TREE.nodes[0],
      askNode("a1", "ask_agent", 7, { result: result("not_sent", "ask_run_limit") }),
      askNode("a2", "ask_agent", 8, { result: result("refused", "ask_depth_limit") }),
      askNode("a3", "ask_agent", 9, { result: result("refused", "ask_refused_by_target") })
    ] } } });
    const human = await run("get", "--run", RUN, "--tree", ...flags);
    expect(human.code).toBe(0);
    expect(human.stdout.split("\n").filter((line) => line.startsWith("  tool "))).toEqual([
      "  tool ask_agent → travel-desk  not sent (ask_run_limit)  7ms",
      "  tool ask_agent → travel-desk  not sent (ask_depth_limit)  8ms",
      "  tool ask_agent → travel-desk  refused (ask_refused_by_target)  9ms"
    ]);
  });
});

describe("omega trace get: an asked agent's run, and a run this server does not keep", () => {
  const WORKFLOW_RUN = "workflow_run_0b1fc3d7";
  const asked = (callId: string, agentId: string, agentName: string, runId: string | null, status: string) =>
    ({ callId, toolName: callId === "collect-fixture-4" ? "ask_agent_result" : "ask_agent", agentId, agentName, runId, status });
  const ASKED_TREE = { ...TREE, runId: WORKFLOW_RUN, askedRuns: [asked("a2", "travel-desk", "Travel Desk", "run_travel_1", "done"), asked("collect-fixture-4", "travel-desk", "Travel Desk", "run_travel_2", "done")] };
  const WORKFLOW_PATH = `/studio/v1/runs/${WORKFLOW_RUN}`;
  const RECENT = { runs: [row(WORKFLOW_RUN, "succeeded", { traceId: "trace-wf" }), row("run-2", "failed")], total: 2, nextOffset: null };

  it("the tree lists one line per asked agent's run, and the JSON keeps askedRuns", async () => {
    const { run, flags } = await fixture({ [`${RUN_PATH}/trace-tree`]: { body: { ...ASKED_TREE, runId: RUN } } });
    const human = await run("get", "--run", RUN, "--tree", ...flags);
    expect(human.code).toBe(0);
    expect(human.stdout.split("\n").filter((line) => line.startsWith("asked run "))).toEqual([
      "asked run run_travel_1  Travel Desk  answered  ask call a2",
      "asked run run_travel_2  Travel Desk  answered  collect call collect-fixture-4"
    ]);
    const json = await run("get", "--run", RUN, "--tree", "--json", ...flags);
    expect(JSON.parse(json.stdout).askedRuns).toEqual(ASKED_TREE.askedRuns);
  });

  it.each([
    ["pending", { open: true }, "timed_out", "stopped waiting; answer can be collected later"],
    ["collected", { open: false, collectedBy: { callId: "collect-1", afterMs: 5000 } }, "done", "timed out, collected by collect-1"],
    ["failed", { open: false, collectedBy: { callId: "collect-1", afterMs: 5000, status: "failed" } }, "failed",
      "collect failed in collect-1 (ask wait timed out) · check ask_agent_result's code with --tree --json"],
    ["collect timeout", { open: false, collectedBy: { callId: "collect-1", afterMs: 5000, status: "timed_out" } }, "timed_out",
      "collect timed out in collect-1 (ask wait timed out) · check ask_agent_result's code with --tree --json"]
  ])("the tree's %s asked run link describes the sending call", async (phase, outcome, linkStatus, words) => {
    const link = { ...asked("ask-1", "travel-desk", "Travel Desk", "run_travel", linkStatus), askCallId: "ask-1", toRunId: "run_travel" };
    const tree = { ...TREE, toolCalls: 1, askedRuns: [link], nodes: [
      TREE.nodes[0], askNode("ask-1", "ask_agent", 3013, { askWait: { timeoutMs: 3000, limit: 2 }, ask: ask("timed_out", "travel-desk", { code: "ask_timeout", ...outcome }) })
    ] };
    const { run, flags, seen } = await fixture({ [`${RUN_PATH}/trace-tree`]: { body: tree } });
    const human = await run("get", "--run", RUN, "--tree", ...flags);
    expect(human).toMatchObject({ code: 0, stderr: "" });
    expect.soft(human.stdout.split("\n").filter((line) => line.startsWith("asked run "))).toEqual([
      `asked run run_travel  Travel Desk  ${words}  ask call ask-1`
    ]);
    if (phase === "failed" || phase === "collect timeout") {
      const collect = phase === "failed" ? "collect failed" : "collect timed out";
      expect(human.stdout).toContain(`tool ask_agent → travel-desk  ${collect} in collect-1, 5.0 s after the ask · stopped waiting at 3.0 s · check ask_agent_result's code with --tree --json  3013ms`);
      expect(human.stdout).not.toContain("collected by collect-1");
    }
    expect(seen.map(({ url }) => url)).toEqual([`${RUN_PATH}/trace-tree`]);
  });

  // askedRun keeps only an entry whose status is ASK_WORDS' own key, and the line reads the words through field(), an own
  // read: an inherited value can neither replace them nor name a status of its own. The filter already kept the old
  // ASK_WORDS[status] read own, so no polluted input changed this line before the field() read either; this pins it.
  it("an asked run line's words are ASK_WORDS' own: Object.prototype cannot rename a status or add one", async () => {
    const tree = { ...ASKED_TREE, runId: RUN, askedRuns: [asked("a2", "payroll", "Payroll", "run_payroll_1", "refused"), asked("a3", "travel-desk", "Travel Desk", "run_travel_3", "pending")] };
    const { run, flags } = await fixture({ [`${RUN_PATH}/trace-tree`]: { body: tree } });
    const saved = ["refused", "pending"].map((key) => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)] as const);
    let human: Awaited<ReturnType<typeof run>>;
    try {
      Object.defineProperty(Object.prototype, "refused", { configurable: true, value: "POLLUTED-WORDS" });
      Object.defineProperty(Object.prototype, "pending", { configurable: true, value: "answered" });
      human = await run("get", "--run", RUN, "--tree", ...flags);
    } finally {
      for (const [key, descriptor] of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, key);
        else Object.defineProperty(Object.prototype, key, descriptor);
      }
    }
    expect(human.code).toBe(0);
    expect(human.stdout.split("\n").filter((line) => line.startsWith("asked run "))).toEqual(["asked run run_payroll_1  Payroll  refused  ask call a2"]);
    expect(human.stdout).not.toContain("POLLUTED-WORDS");
  });

  it("direct child trace reads show its own tool and the asking call, with one request per read", async () => {
    const id = "run_travel_1", child = `/studio/v1/runs/${id}`;
    const askedBy = { runId: WORKFLOW_RUN, callId: "a2", agentId: "trip-planner", agentName: "Trip Planner" };
    const tool = node("tool:notes", "tool", null, { call: { toolName: "traveller_notes" } });
    const { run, flags, seen } = await fixture({
      [`${child}/trace`]: { body: { ...TRACE, runId: id, askedBy, spans: [{ ...SPANS[0], kind: "tool", name: "traveller_notes" }] } },
      [`${child}/trace-tree`]: { body: { ...TREE, runId: id, askedBy, nodes: [tool] } }
    });
    for (const options of [[], ["--tree"]]) {
      const result = await run("get", "--run", id, ...options, ...flags);
      expect(result).toMatchObject({ code: 0, stderr: "" });
      expect(result.stdout).toContain(`asked by Trip Planner (workflow run ${WORKFLOW_RUN}, ask call a2)\n`);
      expect(result.stdout).toContain("traveller_notes");
      expect(result.stdout).not.toContain("ask_agent");
    }
    const json = await run("get", "--run", id, "--json", ...flags);
    expect(JSON.parse(json.stdout).askedBy).toEqual(askedBy);
    expect(seen.map(({ url }) => url)).toEqual([`${child}/trace`, `${child}/trace-tree`, `${child}/trace`]);
  });

  it("a span read prints the forward link when the trace includes it", async () => {
    const { run, flags, seen } = await fixture({
      [`${WORKFLOW_PATH}/trace`]: { body: { ...TRACE, runId: WORKFLOW_RUN, askedRuns: ASKED_TREE.askedRuns } }
    });
    expect((await run("get", "--run", WORKFLOW_RUN, ...flags)).stdout).toContain("asked run run_travel_1  Travel Desk  answered  ask call a2\n");
    expect(seen.map(({ url }) => url)).toEqual([`${WORKFLOW_PATH}/trace`]);
  });

  it("tree usage distinguishes unreported counts, reported zero and a run without model calls", async () => {
    const paths = ["run_missing_usage", "run_reported_zero", "run_without_models"];
    const routes = Object.fromEntries(paths.map((runId, i) => {
      const counts = { ...tokens(0, 0), reportedCalls: i === 1 ? 1 : 0 };
      const modelCalls = i === 2 ? 0 : 1;
      const nodes = TREE.nodes.filter((item) => modelCalls > 0 || item.kind !== "model").map((item) => ({
        ...item, ...(item.kind === "step" ? { modelCalls, tokens: counts } : item.kind === "model" ? { tokens: counts } : {})
      }));
      return [`/studio/v1/runs/${runId}/trace-tree`, { body: { ...TREE, runId, nodes, modelCalls, tokens: counts } }];
    }));
    const { run, flags } = await fixture(routes);
    const read = async (id: string) => {
      const result = await run("get", "--run", id, "--tree", ...flags);
      expect(result).toMatchObject({ code: 0, stderr: "" });
      return result.stdout;
    };
    expect((await read(paths[0]!)).split("\n").filter((line) => line.includes("no token counts reported")).map((line) => line.trimStart().split(" ")[0]))
      .toEqual(["run", "step", "model"]);
    const reported = await read(paths[1]!);
    expect(reported.match(/  tokens 0/g)).toHaveLength(3);
    expect(await read(paths[2]!)).not.toContain("token");
  });

  it.each([{ options: [] }, { options: ["--tree"] }, { options: ["--json"] }])("a missing run reports recovery without scanning parent traces ($options)", async ({ options }) => {
    const id = "run_travel_1";
    const { run, flags, seen } = await fixture({
      "/studio/v1/runs": { body: RECENT }, [`${WORKFLOW_PATH}/trace-tree`]: { body: ASKED_TREE }
    });
    expect(await run("get", "--run", id, ...options, ...flags)).toEqual({ code: 1, stdout: "", stderr:
      `error: request_failed: Run ${id} was not found on this server (HTTP 404). `
      + "If you copied an internal agent run ID from a trace file, use the enclosing workflow run ID instead. "
      + "On the same server and token, omega runs list --json lists workflow run IDs in runs[].id. To list a workflow's recorded agent run IDs, run omega runs get <workflow-run-id> --json and check run.agentRuns.\n" });
    expect(seen.map(({ url }) => url)).toEqual([`/studio/v1/runs/${id}/${options.includes("--tree") ? "trace-tree" : "trace"}`]);
  });
});

it.each([
  ["running", { callId: "ask-1", agentName: "Travel Desk" }, "Travel Desk (ask-1)  waiting for answer"],
  ["succeeded", { callId: "ask-1", agentName: "Travel Desk", afterMs: 14300 }, "Travel Desk (ask-1)  answered ask-1, 14.3 s after the ask"],
  ["running", undefined, "unknown ask  waiting for answer"],
] as const)("shows a %s collect in context", async (status, collection, expected) => {
  const collect = askNode("collect-1", "ask_agent_result", 2992, {
    status, arguments: { askId: "opaque-not-for-human-output" },
    ...(status === "succeeded" ? { ask: ask("done", "travel-desk") } : {})
  });
  const { run, flags } = await fixture({ [`${RUN_PATH}/trace-tree`]: { body: { ...TREE, nodes: [
    TREE.nodes[0], { ...collect, status, ...(collection === undefined ? {} : { collection }) }
  ] } } });
  const shown = await run("get", "--run", RUN, "--tree", ...flags);
  expect(shown.code).toBe(0);
  expect(shown.stdout).toContain(`tool ask_agent_result collect-1 -> ${expected}\n`);
  expect(shown.stdout).not.toContain("opaque-not-for-human-output");
});

it.each([0, 1])("prints zero cost in the header and model rows only with reported tokens (%i calls reported)", async (reportedCalls) => {
  const evidence = { tokens: { ...tokens(0, 0), reportedCalls }, cost: priced(0) };
  const { run, flags } = await fixture({ [`${RUN_PATH}/trace-tree`]: { body: { ...TREE, ...evidence,
    nodes: TREE.nodes.slice(0, 2).map((item) => ({ ...item, ...evidence })) } } });
  const shown = await run("get", "--run", RUN, "--tree", ...flags);
  expect(shown.code).toBe(0);
  if (reportedCalls === 0) {
    expect(shown.stdout.match(/cost unknown \(no call reported tokens\)/g)).toHaveLength(3);
    expect(shown.stdout).not.toContain("cost $0");
  } else expect(shown.stdout.match(/cost \$0/g)).toHaveLength(3);
});
