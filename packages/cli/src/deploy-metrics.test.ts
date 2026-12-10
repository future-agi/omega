import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DeploymentClient, type DeploymentControlPlane } from "@omega/agent-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { createDeployOutputRedactor } from "./deploy-connection-output.js";
import { deployMetricsCommand } from "./deploy-metrics.js";

// Loopback control-plane fetch fixture: no daemon, Docker, or external network.
const BASE = "http://127.0.0.1:43123/omega";
const ID = "dep-0123456789abcdef";
const START = "2026-11-16T10:00:00Z", END = "2026-11-16T11:00:00Z";
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
function body() {
  return { deploymentId: ID, step: 30, start: START, end: END, series: [
    { metric: "cpu_usage", unit: "cores", points: [[START, 0.125], [END, 1.5]] },
    { metric: "memory_usage", unit: "bytes", points: [[START, 1048576], [END, 1073741824]] },
    { metric: "replica_count", unit: "count", points: [[START, 1], [END, 3]] },
    { metric: "in_flight", unit: "count", points: [] }
  ] };
}
function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env } };
}
async function remote(extra: readonly string[] = [], base = BASE) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-metrics-"));
  directories.push(dir);
  const file = path.join(dir, "token"), token = randomUUID();
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  return { token, file, args: ["metrics", "--control-plane", base, "--token-file", file, "--name", "sample", ...extra] };
}
// The list entry (`listed` overrides it) and the deployment detail, GET /workspace/deployments/{id}, which is the list entry
// plus `detail` overrides unless `detail` is a number (an HTTP error status for that request).
function stub(answer: unknown = body(), status = 200, base = BASE, listed: Record<string, unknown> = {}, detail: Record<string, unknown> | number = {}) {
  const requests: { url: URL; init: RequestInit | undefined }[] = [];
  const entry = { id: ID, name: "sample", revision: 1, status: "live", url: null, studioUrl: null, message: null, liveRevision: 1, ...listed };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input)); requests.push({ url, init });
    if (url.origin !== new URL(base).origin) throw new Error("Unexpected fixture origin");
    const reply = (value: unknown, code = 200) => new Response(JSON.stringify(value), { status: code, headers: { "content-type": "application/json" } });
    if (url.pathname === `${new URL(base).pathname}/workspace/deployments`) return reply({ deployments: [entry] });
    if (url.pathname === `${new URL(base).pathname}/workspace/deployments/${ID}`) {
      return typeof detail === "number" ? reply({ error: { code: "unavailable", message: "try later" } }, detail) : reply({ ...entry, revisions: [], ...detail });
    }
    if (url.pathname === `${new URL(base).pathname}/workspace/deployments/${ID}/metrics`) return reply(answer, status);
    throw new Error("Unexpected fixture path");
  });
  return requests;
}

describe("omega deploy metrics", () => {
  it("documents the action and requires a name and remote target", () => {
    expect(deployHelp()).toContain("omega deploy metrics --control-plane <url> --token-file <path> --name <name>");
    expect(deployHelp()).toContain("--start <RFC3339>");
    expect(deployHelp()).toContain("--end <RFC3339>");
    expect(deployHelp()).toContain("--metrics <csv>");
    expect(() => parseDeployArgs(["metrics", "--control-plane", BASE, "--token-file", "/fixed/token"])).toThrow("--name <name>");
    // --local-docker is a target of its own now (docker stats of the recorded container); see deploy-local-metrics.test.ts.
    expect(parseDeployArgs(["metrics", "--local-docker"])).toMatchObject({ action: "metrics", target: "local-docker" });
    // Replaces the old refusal: a local deployment keeps the readings its metrics commands took (METRICS-LOCAL-HISTORY-RANGE).
    expect(parseDeployArgs(["metrics", "--local-docker", "--start", START])).toMatchObject({ action: "metrics", target: "local-docker" });
    expect(() => parseDeployArgs(["list", "--control-plane", BASE, "--token-file", "/fixed/token", "--start", START])).toThrow("metrics");
  });

  it.each([
    [], ["--start", START], ["--end", END], ["--metrics", "cpu_usage,memory_usage"],
    ["--start", START, "--end", END, "--metrics", "cpu_usage,in_flight"]
  ].map((extra) => ({ extra })))("requests only supplied query fields: $extra", async ({ extra }) => {
    const requests = stub(), run = capture(), input = await remote(extra);
    expect(await deployCommand(input.args, run.io)).toBe(0);
    // No state echo in the answer: the list entry's status decides, with no status request.
    expect(requests).toHaveLength(2);
    expect(requests[0]!.url.pathname).toBe("/omega/workspace/deployments");
    const metrics = requests[1]!;
    expect(metrics.url.pathname).toBe(`/omega/workspace/deployments/${ID}/metrics`);
    const expected: Record<string, string> = {};
    for (let i = 0; i < extra.length; i += 2) expected[extra[i]!.slice(2)] = extra[i + 1]!;
    expect(Object.fromEntries(metrics.url.searchParams)).toEqual(expected);
    for (const request of requests) {
      expect(request.init?.method).toBe("GET");
      expect(new Headers(request.init?.headers).get("idempotency-key")).toBeNull();
      expect(new Headers(request.init?.headers).get("authorization")).toBe(`Bearer ${input.token}`);
    }
    expect(run.err).toEqual([]);
  });

  it("formats CPU, MiB/GiB, integer counts and empty series in a compact table", async () => {
    stub(); const run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(0);
    expect(run.out[0]).toMatch(/metric\s+unit\s+points\s+latest\s+min\s+max/i);
    expect(run.out[1]).toMatch(/cpu_usage\s+cores\s+2\s+1\.50 cores\s+0\.13 cores\s+1\.50 cores/);
    expect(run.out[2]).toMatch(/memory_usage\s+bytes\s+2\s+1\.00 GiB\s+1\.00 MiB\s+1\.00 GiB/);
    expect(run.out[3]).toMatch(/replica_count\s+count\s+2\s+3\s+1\s+3/);
    expect(run.out[4]).toMatch(/in_flight\s+count\s+0\s+-\s+-\s+-/);
    // Durable control planes keep the last 24 h (saved every 5 minutes); older ones lose it all, so the line stays version-neutral.
    expect(run.out[5]).toBe("Samples are every 30 s; a control-plane restart can lose samples (current control planes save the last 24 hours every 5 minutes).");
    expect(run.out.join("\n")).not.toContain("history resets");
  });

  it("chooses latest by sample time, not response position", async () => {
    const data = body(); data.series[0]!.points.reverse(); stub(data);
    const run = capture(); expect(await deployCommand((await remote()).args, run.io)).toBe(0);
    expect(run.out[1]).toMatch(/cpu_usage\s+cores\s+2\s+1\.50 cores/);
  });

  it.each([
    [{ calls: 12, ok2xx: 11, client4xx: 0, server5xx: 1, cut: false, errorRate: 0.0833, p50Ms: 20, p95Ms: 140, p99Ms: 300, series: [] }, "Requests: 12 calls, 8.3% errors, p95 140 ms."],
    [{ available: false, reason: "forwarder not wired" }, "Requests: not available on this control plane."]
  ])("adds one requests line in text mode: %j", async (requests, line) => {
    stub({ ...body(), requests }); const run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(0);
    expect(run.out.at(-1)).toBe(line);
  });

  it.each(["text", 7, [1], { calls: "many" }])("ignores a malformed requests value %j instead of failing", async (requests) => {
    stub({ ...body(), requests }); const run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(0);
    expect(run.out.at(-1)).toMatch(/every 30 s/);
  });

  // EE control planes may report the sampler's configured interval (an integer from 10 to 300 s); `step` stays nominal (30).
  it.each([10, 60, 300])("shows a reported sampleIntervalSeconds of %d in the text and keeps it in --json", async (seconds) => {
    stub({ ...body(), sampleIntervalSeconds: seconds }); const text = capture();
    expect(await deployCommand((await remote()).args, text.io)).toBe(0);
    expect(text.out[5]).toBe(`Samples are every ${seconds} s; a control-plane restart can lose samples (current control planes save the last 24 hours every 5 minutes).`);
    const input = await remote(["--json"]);
    stub({ ...body(), sampleIntervalSeconds: seconds }); const json = capture();
    expect(await deployCommand(input.args, json.io)).toBe(0);
    expect(JSON.parse(json.out[0]!).sampleIntervalSeconds).toBe(seconds);
  });

  it.each([9, 301, 12.5, "60", null])("ignores an out-of-range or non-integer sampleIntervalSeconds %j: 30 s in the text, absent from --json", async (seconds) => {
    stub({ ...body(), sampleIntervalSeconds: seconds }); const text = capture();
    expect(await deployCommand((await remote()).args, text.io)).toBe(0);
    expect(text.out[5]!.startsWith("Samples are every 30 s;")).toBe(true);
    const input = await remote(["--json"]);
    stub({ ...body(), sampleIntervalSeconds: seconds }); const json = capture();
    expect(await deployCommand(input.args, json.io)).toBe(0);
    expect(Object.hasOwn(JSON.parse(json.out[0]!), "sampleIntervalSeconds")).toBe(false);
  });

  it("projects --json onto the validated window, step and series fields", async () => {
    const data = body(), input = await remote(["--json"]);
    stub({ ...data, [input.token]: true, requests: { calls: 12 }, series: data.series.map((item) => ({ ...item, [input.token]: true, extra: 9 })) });
    const run = capture(); expect(await deployCommand(input.args, run.io)).toBe(0);
    // Check without printing captured output or the credential if a server-supplied key leaks.
    expect([...run.out, ...run.err].some((line) => line.includes(input.token))).toBe(false);
    expect(run.out).toHaveLength(1);
    // The documented deployment {id, name} and validated requests summary stay in --json.
    expect(JSON.parse(run.out[0]!)).toEqual({ deployment: { id: ID, name: "sample" }, start: START, end: END, step: 30, series: data.series, requests: { calls: 12 } });
  });

  it.each([
    [{ calls: 7, errorRate: 0.25, p95Ms: 40, [String("ignored")]: "x" }, { calls: 7, errorRate: 0.25, p95Ms: 40 }],
    [{ available: false }, { available: false }],
    [{ calls: -1 }, undefined],
  ] as const)("keeps a validated requests summary in --json (%j)", async (requests, expected) => {
    const input = await remote(["--json"]);
    stub({ ...body(), requests });
    const run = capture(); expect(await deployCommand(input.args, run.io)).toBe(0);
    const printed = JSON.parse(run.out[0]!) as Record<string, unknown>;
    expect(printed.deployment).toEqual({ id: ID, name: "sample" });
    expect(printed.requests).toEqual(expected);
    expect(Object.hasOwn(printed, "requests")).toBe(expected !== undefined);
  });

  it.each([
    ["--metrics", "unknown"], ["--metrics", "cpu_usage,"], ["--metrics="],
    ["--start", "yesterday"], ["--end", "2026-11-16"], ["--start", "2026-02-30T10:00:00Z"],
    ["--end", "2026-11-16T25:00:00Z"], ["--start", "2026-11-16T10:00:00"],
    ["--start", START, "--end", START], ["--start", END, "--end", START],
    ["--start", START, "--end", "2026-11-23T10:00:01Z"]
  ].map((extra) => ({ extra })))("refuses invalid input before any request: $extra", async ({ extra }) => {
    const requests = stub(), run = capture();
    expect(await deployCommand((await remote(extra)).args, run.io)).not.toBe(0);
    expect(requests).toHaveLength(0); expect(run.out).toEqual([]);
    expect(run.err.join("\n")).toMatch(/--metrics|--start|--end|7 days/);
  });

  // The control plane's route takes a window of up to 7 days (fi-deployment, deploy/deployment-operations.md).
  it("refuses a window over 7 days with the 7-day message, before any request", async () => {
    const requests = stub(), run = capture();
    expect(await deployCommand((await remote(["--start", "2026-11-14T07:49:28Z", "--end", "2026-11-22T07:49:28Z"])).args, run.io)).toBe(1);
    expect(requests).toHaveLength(0); expect(run.out).toEqual([]);
    expect(run.err).toEqual(["--end must be after --start, with a window of at most 7 days."]);
  });

  // Windows over 24 h come back as hourly points (step 3600) instead of 30-second samples.
  it("accepts an exactly 7-day window and shows the route's hourly step", async () => {
    const start = "2026-11-09T11:00:00Z", hourly = (value: number) => [[start, value], [END, value * 2]];
    const answer = { deploymentId: ID, step: 3600, start, end: END, series: [
      { metric: "cpu_usage", unit: "cores", points: hourly(0.25) }, { metric: "memory_usage", unit: "bytes", points: hourly(1048576) },
      { metric: "replica_count", unit: "count", points: hourly(1) }, { metric: "in_flight", unit: "count", points: hourly(2) }
    ] };
    const requests = stub(answer), run = capture();
    expect(await deployCommand((await remote(["--start", start, "--end", END])).args, run.io)).toBe(0);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.url.searchParams.get("start")).toBe(start);
    expect(run.err).toEqual([]);
    expect(run.out[1]).toMatch(/cpu_usage\s+cores\s+2\s+0\.50 cores\s+0\.25 cores\s+0\.50 cores/);
    expect(run.out).toContain("Points are hourly peaks (step 3600 s) because the window is over 24 h; the control plane keeps hourly peaks for up to 7 days.");
    const input = await remote(["--start", start, "--end", END, "--json"]);
    stub(answer); const json = capture();
    expect(await deployCommand(input.args, json.io)).toBe(0);
    expect(JSON.parse(json.out[0]!).step).toBe(3600);
  });

  // A failed, queued, building or deploying deployment with no live revision has nothing to sample: say so, not a zero table.
  // ("stopped" is not a control-plane status in omega-deploy/1 (queued, building, deploying, live, failed); deploy stop and
  // start are --local-docker only, and metrics --local-docker reports a stopped container itself.)
  it.each([
    ["failed", "It did not start for its checks.", "No samples: sample is failed (revision 1 failed: It did not start for its checks.)"],
    ["failed", null, "No samples: sample is failed (revision 1 failed)"],
    ["queued", "Revision 1 is queued to build.", "No samples yet: sample is queued (revision 1 is queued: Revision 1 is queued to build.)"],
    ["building", "Building revision 1.", "No samples yet: sample is building (revision 1 is building: Building revision 1.)"],
    ["deploying", null, "No samples yet: sample is deploying (revision 1 is deploying)"]
  ] as const)("says why a %s deployment (message %j) has no samples and exits 1", async (status, message, line) => {
    const empty = { ...body(), series: body().series.map((item) => ({ ...item, points: [] })) };
    const requests = stub(empty, 200, BASE, { status, message, liveRevision: null }), run = capture(), input = await remote();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    // No state echo in the answer: the list entry find() already read carries the state; no status request.
    expect(requests).toHaveLength(2);
    expect(run.out).toEqual([]);
    expect(run.err).toEqual([line, `Check it with: omega deploy status --control-plane '${BASE}' --token-file '${input.file}' --name 'sample'`]);
  });

  // Points from before it stopped serving are real samples: show them, but say it is not live (no "No samples").
  it("a deployment that is not live but has points in the window shows them, says it is not live and exits 1", async () => {
    stub(body(), 200, BASE, { status: "failed", message: "It stopped.", liveRevision: null }); const run = capture(), input = await remote();
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.out[1]).toMatch(/cpu_usage\s+cores\s+2\s+1\.50 cores/);
    expect(run.err).toEqual(["Not live: sample is failed (revision 1 failed: It stopped.); these points are from before it stopped serving.",
      `Check it with: omega deploy status --control-plane '${BASE}' --token-file '${input.file}' --name 'sample'`]);
  });

  it("keeps the table for a failed new revision while an older revision is still live", async () => {
    stub(body(), 200, BASE, { revision: 2, status: "failed", message: "It did not start.", liveRevision: 1 }); const run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(0);
    expect(run.out[1]).toMatch(/cpu_usage\s+cores\s+2\s+1\.50 cores/);
    expect(run.err).toEqual([]);
  });

  it.each([
    [{ status: "failed", message: "It did not start for its checks.", liveRevision: null }, { state: "failed", revision: 1, liveRevision: null, reason: "It did not start for its checks." }],
    [{ status: "building", message: null, liveRevision: null }, { state: "building", revision: 1, liveRevision: null }]
  ])("--json for a deployment that is not live keeps the shape, adds state and exits 1 (%j)", async (listed, state) => {
    const empty = { ...body(), series: body().series.map((item) => ({ ...item, points: [] })) };
    stub(empty, 200, BASE, listed); const run = capture();
    expect(await deployCommand((await remote(["--json"])).args, run.io)).toBe(1);
    expect(run.err).toEqual([]);
    expect(run.out).toHaveLength(1);
    expect(JSON.parse(run.out[0]!)).toEqual({ deployment: { id: ID, name: "sample" }, start: START, end: END, step: 30, series: empty.series, state });
  });

  // TODO(fidep #13155, PROVISIONAL names): the metrics answer may echo the deployment's state as `deploymentStatus` (the
  // values GET /workspace/deployments/{id} returns) and `liveRevision` (a number or null). With both well formed, the echo
  // decides and no status request is made; the revision comes from the list entry already read, and its message is the
  // reason only while the list reports the same status (the echo carries no reason of its own).
  it.each([
    // The echo wins over a list entry that says live; the list's message explains a different state, so no reason.
    [{}, { deploymentStatus: "failed", liveRevision: null }, "No samples: sample is failed (revision 1 failed)"],
    [{ status: "building", message: "Building revision 1.", liveRevision: null }, { deploymentStatus: "building", liveRevision: null },
      "No samples yet: sample is building (revision 1 is building: Building revision 1.)"]
  ])("fields present: reads the deploymentStatus/liveRevision echo and makes no status request (list %j, echo %j)", async (listed, echo, line) => {
    const empty = { ...body(), series: body().series.map((item) => ({ ...item, points: [] })), ...echo };
    const requests = stub(empty, 200, BASE, listed), run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(1);
    expect(requests).toHaveLength(2);
    expect(requests.some((request) => request.url.pathname === `/omega/workspace/deployments/${ID}`)).toBe(false);
    expect(run.err[0]).toBe(line);
  });

  it("fields present: an echo of live keeps the table without a status request, whatever the list entry said", async () => {
    const requests = stub({ ...body(), deploymentStatus: "live", liveRevision: 1 }, 200, BASE, { status: "failed", message: "Old news.", liveRevision: null });
    const run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(0);
    expect(requests).toHaveLength(2);
    expect(run.out[1]).toMatch(/cpu_usage\s+cores\s+2/);
    expect(run.err).toEqual([]);
  });

  it("fields absent, list status known: the list entry decides, with its message, and no status request is made", async () => {
    const empty = { ...body(), series: body().series.map((item) => ({ ...item, points: [] })) };
    // The detail would say live; it must never be read.
    const requests = stub(empty, 200, BASE, { status: "failed", message: "From the list.", liveRevision: null }, { status: "live", liveRevision: 1 }), run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(1);
    expect(requests).toHaveLength(2);
    expect(requests.some((request) => request.url.pathname === `/omega/workspace/deployments/${ID}`)).toBe(false);
    expect(run.err[0]).toBe("No samples: sample is failed (revision 1 failed: From the list.)");
  });

  it.each([
    { deploymentStatus: "paused", liveRevision: null }, { deploymentStatus: "failed", liveRevision: "1" }, { deploymentStatus: "failed" }, { liveRevision: null },
    { state: "failed", liveRevision: null }
  ])("fields malformed or partial (%j): ignored, and the list entry decides with no status request (live: the table)", async (echo) => {
    const requests = stub({ ...body(), ...echo }); const run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(0);
    expect(requests).toHaveLength(2);
    expect(run.out[1]).toMatch(/cpu_usage\s+cores\s+2/);
    expect(run.err).toEqual([]);
  });

  // The shipped DeploymentClient refuses a list entry with an unknown status (parseDeploymentView), so only another
  // DeploymentControlPlane can hand over one; then, and only then, ONE status request (get) decides.
  function fakeClient(listed: Record<string, unknown>, get: () => Promise<unknown>, answer: unknown) {
    const calls: string[] = [];
    const client = {
      find: async () => { calls.push("find"); return { id: ID, name: "sample", revision: 1, url: null, studioUrl: null, message: null, revisionCount: 1, createdAt: null, updatedAt: null, ...listed }; },
      metrics: async () => { calls.push("metrics"); return answer; },
      get: async () => { calls.push("get"); return get(); }
    } as unknown as DeploymentControlPlane;
    return { calls, connect: () => client };
  }

  it("fields absent, no usable list status: one status request decides, with the detail's message", async () => {
    const empty = { ...body(), series: body().series.map((item) => ({ ...item, points: [] })) };
    const { calls, connect } = fakeClient({ status: "stopped", liveRevision: null }, async () => ({
      id: ID, name: "sample", revision: 1, status: "failed", url: null, studioUrl: null, message: "From the detail.", liveRevision: null,
      revisionCount: 1, createdAt: null, updatedAt: null, revisions: [], operation: null
    }), empty);
    const run = capture(), input = await remote();
    expect(await deployMetricsCommand(parseDeployArgs(input.args), run.io, createDeployOutputRedactor(), connect)).toBe(1);
    expect(calls).toEqual(["find", "metrics", "get"]);
    expect(run.err[0]).toBe("No samples: sample is failed (revision 1 failed: From the detail.)");
  });

  it("a failed status request falls back to the list entry rather than failing the metrics read", async () => {
    const { calls, connect } = fakeClient({ status: "stopped", liveRevision: 1 }, async () => { throw new Error("unavailable"); }, body());
    const run = capture(), input = await remote();
    expect(await deployMetricsCommand(parseDeployArgs(input.args), run.io, createDeployOutputRedactor(), connect)).toBe(0);
    expect(calls).toEqual(["find", "metrics", "get"]);
    expect(run.out[1]).toMatch(/cpu_usage\s+cores\s+2/);
    expect(run.err).toEqual([]);
  });

  // A live deployment with no samples yet (just deployed) keeps the table and says when samples arrive.
  it.each([
    [undefined, "No samples yet: sample is live and samples arrive every 30 s; retry in a minute."],
    [10, "No samples yet: sample is live and samples arrive every 10 s; retry in a minute."],
    [120, "No samples yet: sample is live and samples arrive every 120 s; retry in 2 minutes."]
  ])("a live deployment with 0 points (interval %j) keeps the table, adds when to retry and exits 0", async (seconds, line) => {
    const empty = { ...body(), series: body().series.map((item) => ({ ...item, points: [] })), ...(seconds === undefined ? {} : { sampleIntervalSeconds: seconds }) };
    stub(empty); const run = capture();
    expect(await deployCommand((await remote()).args, run.io)).toBe(0);
    expect(run.out[1]).toMatch(/cpu_usage\s+cores\s+0\s+-\s+-\s+-/);
    expect(run.out[5]!.startsWith(`Samples are every ${seconds ?? 30} s;`)).toBe(true);
    expect(run.out.at(-1)).toBe(line);
    expect(run.err).toEqual([]);
  });

  it("a live deployment with 0 points in a chosen window says to widen it rather than retry", async () => {
    const empty = { ...body(), series: body().series.map((item) => ({ ...item, points: [] })) };
    stub(empty); const run = capture();
    expect(await deployCommand((await remote(["--start", START, "--end", END])).args, run.io)).toBe(0);
    expect(run.out.at(-1)).toBe(`No samples between ${START} and ${END}: samples arrive every 30 s while a revision is live; widen the window, or omit --start and --end for the last hour.`);
  });

  it("accepts RFC3339 offsets and an exactly 24-hour window", async () => {
    const requests = stub(), run = capture();
    const start = "2026-11-16T10:00:00+01:00", end = "2026-11-17T09:00:00Z";
    expect(await deployCommand((await remote(["--start", start, "--end", end])).args, run.io)).toBe(0);
    expect(requests[1]!.url.searchParams.get("start")).toBe(start);
    expect(requests[1]!.url.searchParams.get("end")).toBe(end);
  });

  it.each([400, 404])("renders HTTP %s via management errors without response credentials or controls", async (status) => {
    const input = await remote();
    stub({ error: { code: status === 400 ? "validation" : "not_found", message: `bad ${input.token}\u001b[31m\n` } }, status);
    const run = capture(); expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.out).toEqual([]); expect(run.err.join("\n")).toContain(String(status));
    expect(run.err.join("\n")).not.toContain(input.token); expect(run.err.join("\n")).not.toContain("\u001b");
  });

  it("says metrics are off when the control plane answers 404 metrics_off", async () => {
    const input = await remote();
    stub({ error: { code: "metrics_off", message: "metrics are disabled" } }, 404);
    const run = capture(); expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.out).toEqual([]); expect(run.err.join("\n")).toContain("Metrics are off on this control plane");
  });

  it.each([undefined, null, {}, [null], [{ metric: "cpu_usage", unit: "cores" }],
    [{ metric: "cpu_usage", unit: "cores", points: [[START, "bad"]] }],
    [{ metric: "cpu_usage", unit: "bytes", points: [] }],
    [{ metric: "cpu_usage", unit: "cores", points: [["invalid", 1]] }]
  ].map((series) => ({ series })))("reports malformed series instead of printing or crashing: $series", async ({ series }) => {
    stub({ ...body(), series }); const run = capture();
    expect(await deployCommand((await remote(["--json"])).args, run.io)).toBe(1);
    expect(run.out).toEqual([]); expect(run.err.join("\n")).toMatch(/invalid.*metrics/i);
  });

  it("selects the mapped regional endpoint while leaving metrics query defaults omitted", async () => {
    const base = "http://127.0.0.1:43124/regional", requests = stub(body(), 200, base), input = await remote();
    const run = capture({ OMEGA_DEPLOY_REGION_ENDPOINTS: JSON.stringify({ eu: base }) });
    expect(await deployCommand(["metrics", "--region", "eu", "--token-file", input.file, "--name", "sample"], run.io)).toBe(0);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.url.href).toBe(`${base}/workspace/deployments?region=eu`);
    expect(requests[1]!.url.href).toBe(`${base}/workspace/deployments/${ID}/metrics`);
  });

  it("rejects unsafe ids before the metrics client's transport", async () => {
    const transport = vi.fn();
    const client = new DeploymentClient({ baseUrl: BASE, token: randomUUID(), fetch: transport });
    await expect(client.metrics("../escape", {})).rejects.toThrow();
    expect(transport).not.toHaveBeenCalled();
  });
});
