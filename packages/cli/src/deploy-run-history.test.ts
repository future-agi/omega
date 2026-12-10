import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPLETION_SPEC } from "./completions-templates.js";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { parseDeployDataArgs } from "./deploy-data.js";
import { OPTION_SOURCES } from "./help-option-sources-data.js";

// `omega deploy run-history`: a deployment's indexed run history from its control plane (listWorkspaceDeploymentRuns,
// cursor pages: limit 1..200, opaque cursor up to 512 characters), read with the workspace bearer like `deploy events`.
// `omega deploy runs` (the deployment's own runtime, with its saved access token) is a different command and stays as
// it is. Loopback control-plane fetch fixture only: no daemon, Docker or external network; every value is synthetic.
const BASE = "http://127.0.0.1:43123/omega";
const ID = "dep-0123456789abcdef";
const RUNS_PATH = `/omega/workspace/deployments/${ID}/runs`;
const USAGE = "omega deploy run-history --control-plane <url> --token-file <path> --name <name> [--limit <n>] [--cursor <cursor>] [--all] [--json] [--region <name>]";
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function indexedRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: "run_0002", threadId: "thread_a", replica: 0, status: "succeeded",
    createdAt: "2026-11-18T10:04:00Z", updatedAt: "2026-11-18T10:05:30Z", ...overrides
  };
}
function page(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: "omega-workspace-deployments/v1", request_id: `req_${"0".repeat(32)}`,
    runs: [indexedRun(), indexedRun({ runId: "run_0001", threadId: null, replica: 1, status: "failed", createdAt: "2026-11-18T09:00:00Z", updatedAt: "2026-11-18T09:01:00Z" })],
    nextCursor: "opaque+cursor/with=chars",
    ...overrides
  };
}
function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
async function remote(extra: readonly string[] = []) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-run-history-"));
  directories.push(dir);
  const file = path.join(dir, "token"), token = randomUUID();
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  return { token, file, args: ["run-history", "--control-plane", BASE, "--token-file", file, "--name", "sample", ...extra] };
}
/** One runs answer: its body and HTTP code (200 when left out). */
interface Answer { readonly body: unknown; readonly code?: number }
type Pager = (cursor: string | null, index: number) => Answer;
/** `answer` is one body for every runs request, or a function of the request's cursor (null on the first page). */
function stub(answer: Record<string, unknown> | Pager = page(), status = 200) {
  const requests: { url: URL; init: RequestInit | undefined }[] = [];
  let runsCalls = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input)); requests.push({ url, init });
    if (url.origin !== new URL(BASE).origin) throw new Error("Unexpected fixture origin");
    const reply = (value: unknown, code = 200) => new Response(JSON.stringify(value), { status: code, headers: { "content-type": "application/json" } });
    if (url.pathname === "/omega/workspace/deployments") return reply({ deployments: [
      { id: ID, name: "sample", revision: 2, status: "live", url: null, studioUrl: null, message: null, liveRevision: 2 }
    ] });
    if (url.pathname === RUNS_PATH) {
      const index = runsCalls++;
      if (typeof answer === "function") {
        const next = answer(url.searchParams.get("cursor"), index);
        return reply(next.body, Object.hasOwn(next, "code") ? next.code : 200);
      }
      return reply(answer, status);
    }
    throw new Error("Unexpected fixture path");
  });
  return requests;
}
const runsRequests = (requests: readonly { url: URL }[]) => requests.filter((request) => request.url.pathname === RUNS_PATH);

describe("omega deploy run-history", () => {
  it("documents the action, its options and what the list is and is not", () => {
    const help = deployHelp();
    expect(help).toContain(USAGE);
    expect(help).toMatch(/--cursor <cursor>\s+run-history:/);
    expect(help).toMatch(/--all\s+run-history:/);
    expect(help).toContain("10000");
    expect(help).toContain("ended");
    expect(help).toContain("omega deploy runs");
    // The --json shape as printed: the deployment beside the page, and with --all beside the pages.
    expect(help).toContain("--json prints {deployment, ...page}: the masked page (schemaVersion, runs, nextCursor)");
    expect(help).toContain("--all: {deployment, pages}");
    expect(help).not.toContain('{"pages": [...]}');
    const deploy = COMPLETION_SPEC.commands.find((command) => command.name === "deploy");
    expect(deploy?.subcommands?.some((sub) => sub.name === "run-history")).toBe(true);
  });

  it("has one deploy option-source row for each of --limit, --cursor and --all, naming run-history", () => {
    for (const option of ["--limit", "--cursor", "--all"]) {
      const rows = OPTION_SOURCES.filter((row) => row.options.includes(option) && (row.families ?? []).includes("deploy"));
      expect(rows, option).toHaveLength(1);
      expect(rows[0]!.authored ?? rows[0]!.gate ?? "", option).toContain("run-history");
    }
    const limit = OPTION_SOURCES.find((row) => row.options.includes("--limit") && (row.families ?? []).includes("deploy"))!;
    expect(limit.authored).toContain("events");
    expect(limit.authored).toContain("threads");
  });

  it("parses --limit, --cursor and --all for run-history, needs a name on a control plane and takes --local-docker", () => {
    const parsed = parseDeployArgs(["run-history", "--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample", "--limit", "200", "--cursor", "abc", "--all"]);
    expect(parsed.action).toBe("run-history");
    expect(parsed.limit).toBe(200);
    expect((parsed as unknown as Record<string, unknown>).cursor).toBe("abc");
    expect((parsed as unknown as Record<string, unknown>).all).toBe(true);
    expect(() => parseDeployArgs(["run-history", "--control-plane", BASE, "--token-file", "/fixed/token"])).toThrow("--name <name>");
    expect(parseDeployArgs(["run-history", "--local-docker"]).target).toBe("local-docker"); // was refused locally; now read from the runtime
    // events keeps its own --limit meaning and message.
    expect(parseDeployArgs(["events", "--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample", "--limit", "500"]).limit).toBe(500);
    expect(() => parseDeployArgs(["list", "--control-plane", BASE, "--token-file", "/fixed/token", "--limit", "5"])).toThrow("--limit is for omega deploy events");
    expect(() => parseDeployArgs(["list", "--control-plane", BASE, "--token-file", "/fixed/token", "--cursor", "abc"])).toThrow("--cursor is for omega deploy run-history");
    expect(() => parseDeployArgs(["events", "--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample", "--all"])).toThrow("--all is for omega deploy run-history");
  });

  it("takes a cursor that starts with dashes when given as --cursor=<value>", () => {
    const parsed = parseDeployArgs(["run-history", "--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample", "--cursor=--x"]);
    expect((parsed as unknown as Record<string, unknown>).cursor).toBe("--x");
  });

  it("resolves the name, then sends one authenticated GET to the runs route with limit and the cursor untouched", async () => {
    const cursor = "eyJ1IjoiMjAyNi0xMS0xOCJ9+/=";
    const requests = stub(), run = capture(), input = await remote(["--limit", "20", "--cursor", cursor]);
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(requests.map((request) => request.url.pathname)).toEqual(["/omega/workspace/deployments", RUNS_PATH]);
    const sent = requests[1]!.url;
    expect(sent.searchParams.get("limit")).toBe("20");
    expect(sent.searchParams.get("cursor")).toBe(cursor);
    for (const request of requests) {
      expect(request.init?.method).toBe("GET");
      expect(new Headers(request.init?.headers).get("idempotency-key")).toBeNull();
      expect(new Headers(request.init?.headers).get("authorization")).toBe(`Bearer ${input.token}`);
    }
    expect(run.err).toEqual([]);
  });

  it("sends no query without --limit or --cursor (the control plane's default page of 50)", async () => {
    const requests = stub(), run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(0);
    expect(runsRequests(requests)).toHaveLength(1);
    expect(runsRequests(requests)[0]!.url.search).toBe("");
  });

  it("prints a table newest first: ended and created times (UTC), status, replica, run id and thread", async () => {
    stub(); const run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(0);
    expect(run.out[0]).toBe("sample: 2 runs, newest first.");
    const header = run.out.findIndex((line) => /^\s+ended \(UTC\)\s+created \(UTC\)\s+status\s+replica\s+run id\s+thread$/.test(line));
    expect(header).toBeGreaterThan(0);
    expect(run.out[header + 1]).toMatch(/^\s+2026-11-18T10:05\s+2026-11-18T10:04\s+succeeded\s+0\s+run_0002\s+thread_a$/);
    expect(run.out[header + 2]).toMatch(/^\s+2026-11-18T09:01\s+2026-11-18T09:00\s+failed\s+1\s+run_0001\s+-$/);
  });

  it("shows the next page's cursor, uncut, when there is one, and nothing when there is none", async () => {
    const long = "c".repeat(512);
    stub(page({ nextCursor: long })); const more = capture();
    expect(await deployCommand((await remote()).args, more.io)).toBe(0);
    expect(more.out.at(-1)).toBe(`More runs: --cursor ${long}`);
    vi.restoreAllMocks();
    stub(page({ nextCursor: null })); const last = capture();
    expect(await deployCommand((await remote()).args, last.io)).toBe(0);
    expect(last.out.some((line) => line.includes("More runs"))).toBe(false);
  });

  it("says when no runs are indexed", async () => {
    stub(page({ runs: [], nextCursor: null })); const run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(0);
    expect(run.out[0]).toBe("sample: 0 runs, newest first.");
    expect(run.out.join("\n")).toContain("No indexed runs");
  });

  it("--all follows nextCursor page by page with limit 200 until the last page", async () => {
    const requests = stub((cursor) => {
      if (cursor === null) return { body: page({ runs: [indexedRun({ runId: "run_3" })], nextCursor: "p2" }) };
      if (cursor === "p2") return { body: page({ runs: [indexedRun({ runId: "run_2" })], nextCursor: "p3" }) };
      return { body: page({ runs: [indexedRun({ runId: "run_1" })], nextCursor: null }) };
    });
    const run = capture();
    expect(await deployCommand((await remote(["--all"])).args, run.io)).toBe(0);
    const sent = runsRequests(requests);
    expect(sent.map((request) => request.url.searchParams.get("cursor"))).toEqual([null, "p2", "p3"]);
    expect(sent.every((request) => request.url.searchParams.get("limit") === "200")).toBe(true);
    expect(run.out[0]).toBe("sample: 3 runs from 3 pages, newest first.");
    const ids = run.out.filter((line) => /run_[123]\s/.test(`${line} `)).map((line) => /run_[123]/.exec(line)![0]);
    expect(ids).toEqual(["run_3", "run_2", "run_1"]);
    expect(run.out.some((line) => line.includes("More runs"))).toBe(false);
  });

  it("--all keeps --limit as the page size and starts from --cursor", async () => {
    const requests = stub((cursor) => ({ body: page({ runs: [indexedRun()], nextCursor: cursor === "start" ? "next" : null }) }));
    expect(await deployCommand((await remote(["--all", "--limit", "5", "--cursor", "start"])).args, capture().io)).toBe(0);
    const sent = runsRequests(requests);
    expect(sent.map((request) => request.url.searchParams.get("cursor"))).toEqual(["start", "next"]);
    expect(sent.every((request) => request.url.searchParams.get("limit") === "5")).toBe(true);
  });

  it("--all stops after 50 pages and prints the cursor to continue from", async () => {
    const requests = stub((_cursor, index) => ({ body: page({ runs: [indexedRun({ runId: `run_${index}` })], nextCursor: `p${index + 1}` }) }));
    const run = capture();
    expect(await deployCommand((await remote(["--all"])).args, run.io)).toBe(0);
    expect(runsRequests(requests)).toHaveLength(50);
    const text = run.out.join("\n");
    expect(text).toContain("50 pages");
    expect(run.out.at(-1)).toBe("More runs: --cursor p50");
  });

  it("--all fails whole when a later page fails: exit 1, nothing on stdout", async () => {
    const requests = stub((cursor) => cursor === null
      ? { body: page({ nextCursor: "p2" }) }
      : { body: { error: { code: "unavailable", message: "down" } }, code: 503 });
    const run = capture();
    expect(await deployCommand((await remote(["--all"])).args, run.io)).toBe(1);
    expect(runsRequests(requests)).toHaveLength(2);
    expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toContain("503");
  });

  it("--json prints the masked page: contract fields only, the token never", async () => {
    const input = await remote(["--json"]);
    const leaky = page({ extra: input.token, runs: [indexedRun({ threadId: `thread ${input.token}`, [input.token]: true })] });
    stub(leaky); const run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect([...run.out, ...run.err].some((line) => line.includes(input.token))).toBe(false);
    const printed = JSON.parse(run.out.join("\n")) as Record<string, unknown>;
    expect(Object.keys(printed).sort()).toEqual(["deployment", "nextCursor", "runs", "schemaVersion"]);
    expect(printed.nextCursor).toBe("opaque+cursor/with=chars");
    const runs = printed.runs as Record<string, unknown>[];
    expect(runs).toHaveLength(1);
    expect(String(runs[0]!.threadId)).toContain("thread ");
    expect(Object.keys(runs[0]!).sort()).toEqual(["createdAt", "replica", "runId", "status", "threadId", "updatedAt"]);
  });

  it("--all --json prints every page it read, in order, as one document", async () => {
    stub((cursor) => ({ body: page({ runs: [indexedRun({ runId: cursor ?? "first" })], nextCursor: cursor === null ? "p2" : null }) }));
    const run = capture();
    expect(await deployCommand((await remote(["--all", "--json"])).args, run.io)).toBe(0);
    const printed = JSON.parse(run.out.join("\n")) as { pages: { runs: { runId: string }[]; nextCursor: string | null }[] };
    expect(printed.pages.map((item) => item.runs[0]!.runId)).toEqual(["first", "p2"]);
    expect(printed.pages.map((item) => item.nextCursor)).toEqual(["p2", null]);
  });

  it("masks credentials and cuts long ids for display, stripping terminal controls", async () => {
    const input = await remote();
    stub(page({ runs: [indexedRun({ runId: `${"x".repeat(100)}\u001b[31m`, threadId: `${input.token}` })], nextCursor: null })); const run = capture();
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const text = run.out.join("\n");
    expect(text).not.toContain(input.token);
    expect(text).not.toContain("x".repeat(60));
    expect(text).toContain("…");
    expect(text).not.toContain("\u001b");
  });

  it.each([["0"], ["201"], ["-1"], ["1.5"], ["ten"]].map(([value]) => ({ value })))("refuses --limit $value before any request (exit 2)", async ({ value }) => {
    const requests = stub(), run = capture();
    expect(await deployCommand((await remote(["--limit", value!])).args, run.io)).toBe(2);
    expect(requests).toHaveLength(0); expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toContain("--limit");
    expect(run.err.join("\n")).toContain("200");
  });

  it.each([["an empty cursor", "--cursor="], ["a cursor over 512 characters", `--cursor=${"c".repeat(513)}`]].map(([label, arg]) => ({ label, arg })))("refuses $label before any request (exit 2)", async ({ arg }) => {
    const requests = stub(), run = capture();
    expect(await deployCommand((await remote([arg!])).args, run.io)).toBe(2);
    expect(requests).toHaveLength(0); expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toContain("--cursor");
  });

  it.each([
    ["a status outside the contract", () => page({ runs: [indexedRun({ status: "running" })] })],
    ["a run without threadId", () => { const item = indexedRun(); delete item.threadId; return page({ runs: [item] }); }],
    ["runs that are not a list", () => page({ runs: "none" })],
    ["a missing nextCursor", () => { const body = page(); delete body.nextCursor; return body; }],
    ["another schema version", () => page({ schemaVersion: "v0" })]
  ] as const)("exits 1 with an invalid response for %s, after one runs request", async (_label, body) => {
    const requests = stub(body()); const run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(1);
    expect(runsRequests(requests)).toHaveLength(1);
    expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toContain("invalid response");
  });

  it.each([
    [400, "validation_error"], [401, "unauthorized"], [403, "forbidden"], [404, "not_found"],
    [409, "run_events_required"], [429, "rate_limited"], [503, "unavailable"]
  ].map(([status, code]) => ({ status: status as number, code: code as string })))("renders HTTP $status ($code) once, exit 1, without credentials or controls", async ({ status, code }) => {
    const input = await remote();
    const requests = stub({ error: { code, message: `bad ${input.token}\u001b[31m\n` } }, status);
    const run = capture(); expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(runsRequests(requests)).toHaveLength(1);
    const err = run.err.join("\n");
    expect(run.out).toEqual([]);
    expect(err).toContain(`HTTP ${status}`);
    expect(err).toContain(code);
    expect(err).not.toContain(input.token); expect(err).not.toContain("\u001b");
    if (code === "run_events_required") expect(err).toContain("no run index");
  });

  it("leaves omega deploy runs (the deployment's own runtime, its saved access token) as it was", () => {
    expect(parseDeployDataArgs(["runs", "list", "--url", "http://127.0.0.1:9", "--token-file", "fixture"], "/work", {}).route).toBe("/studio/v1/runs");
    expect(parseDeployDataArgs(["runs", "get", "run_1", "--url", "http://127.0.0.1:9", "--token-file", "fixture"], "/work", {}).route).toBe("/studio/v1/runs/run_1");
    expect(() => parseDeployDataArgs(["run-history", "list"], "/work", {})).toThrow("runs list|get|export");
    const help = deployHelp();
    expect(help).toContain("omega deploy runs list ");
    expect(help).toContain("Read the deployment with its saved access token under --project, never the control plane's bearer.");
  });
});
