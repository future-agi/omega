// Small tests for the internal fan-out overhead tool. Run: node --test "bench/fan-out-overhead/*.test.mjs"
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const LABEL = "deterministic fixture, not a live provider";
const script = fileURLToPath(new URL("./run.mjs", import.meta.url));

async function load() {
  return import("./run.mjs");
}

test("the stub path makes no network call", async () => {
  const { runOnce } = await load();
  const calls = [];
  const saved = {
    fetch: globalThis.fetch,
    connect: net.Socket.prototype.connect,
    httpRequest: http.request,
    httpsRequest: https.request
  };
  const trip = (name) => (...args) => {
    calls.push(name);
    throw new Error(`unexpected network use: ${name} ${String(args[0])}`);
  };
  globalThis.fetch = trip("fetch");
  net.Socket.prototype.connect = trip("net.connect");
  http.request = trip("http.request");
  https.request = trip("https.request");
  try {
    const result = await runOnce({ size: 20, maxConcurrency: undefined });
    assert.equal(result.status, "succeeded");
    assert.equal(result.modelCalls, 20);
  } finally {
    globalThis.fetch = saved.fetch;
    net.Socket.prototype.connect = saved.connect;
    http.request = saved.httpRequest;
    https.request = saved.httpsRequest;
  }
  assert.deepEqual(calls, []);
});

test("maxConcurrency 100 with 100 stub nodes completes within the bound", async () => {
  const { runOnce } = await load();
  const result = await runOnce({ size: 100, maxConcurrency: 100, yieldTurn: true });
  assert.equal(result.status, "succeeded");
  assert.equal(result.modelCalls, 100);
  assert.ok(result.maxInFlight <= 100, `max in-flight ${result.maxInFlight}`);
  assert.ok(result.maxInFlight > 1, "the probe must observe real overlap");
});

test("maxConcurrency 10 with 100 stub nodes never exceeds 10 in flight", async () => {
  const { runOnce } = await load();
  const bounded = await runOnce({ size: 100, maxConcurrency: 10, yieldTurn: true });
  assert.equal(bounded.status, "succeeded");
  assert.equal(bounded.modelCalls, 100);
  assert.ok(bounded.maxInFlight <= 10, `max in-flight ${bounded.maxInFlight}`);
  const unbounded = await runOnce({ size: 100, maxConcurrency: undefined, yieldTurn: true });
  assert.ok(unbounded.maxInFlight > 10, "without a bound the probe sees more than 10");
});

test("report JSON carries the label, the sizes and a median", async () => {
  const { runBench } = await load();
  const report = await runBench({ sizes: [4, 8], runs: 2 });
  assert.equal(report.label, LABEL);
  assert.deepEqual(report.sizes.map((entry) => entry.size), [4, 8]);
  for (const entry of report.sizes) {
    assert.equal(typeof entry.parallel.wallMs.median, "number");
    assert.equal(typeof entry.parallel.wallMs.min, "number");
    assert.equal(typeof entry.parallel.wallMs.max, "number");
    assert.equal(typeof entry.sequential.wallMs.median, "number");
    assert.equal(typeof entry.ratio.median, "number");
    assert.equal(typeof entry.parallel.eventLoopDelayMs.max.median, "number");
  }
});

test("the command writes labelled JSON and prints the label", () => {
  const dir = mkdtempSync(join(tmpdir(), "fan-out-overhead-"));
  try {
    const out = join(dir, "report.json");
    const stdout = execFileSync(process.execPath, [script, "--sizes", "4,8", "--runs", "2", "--out", out], { encoding: "utf8" });
    assert.ok(stdout.includes(LABEL));
    const json = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(json.label, LABEL);
    assert.deepEqual(json.sizes.map((entry) => entry.size), [4, 8]);
    assert.equal(json.runs, 2);
    assert.equal(typeof json.sizes[0].parallel.wallMs.median, "number");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("peak RSS comes from the OS high-water mark of a fresh child process per run", async () => {
  const { runBench } = await load();
  const report = await runBench({ sizes: [8], runs: 2 });
  assert.equal(report.rssSource, "child process resourceUsage().maxRSS");
  const [entry] = report.sizes;
  for (const mode of ["parallel", "sequential"]) {
    assert.ok(entry[mode].maxRssBytes.median > 0, `${mode} maxRssBytes`);
    assert.equal(entry[mode].childPids.length, 2);
  }
  const pids = [...entry.parallel.childPids, ...entry.sequential.childPids];
  assert.equal(new Set(pids).size, 4, "every run has its own process");
  assert.ok(!pids.includes(process.pid), "no run is measured in the bench process");
});

test("the report note says what peak RSS means", async () => {
  const { runBench } = await load();
  const report = await runBench({ sizes: [4], runs: 1 });
  assert.match(report.note, /fresh child process/);
  assert.match(report.note, /high-water/);
  assert.match(report.note, /includes the process's start-up memory/);
  assert.doesNotMatch(report.note, /process-wide/);
});

test("the wide-research page states the width limits correctly", () => {
  const page = readFileSync(fileURLToPath(new URL("../../docs/public-docs/orchestration/wide-research.md", import.meta.url)), "utf8");
  assert.ok(page.includes("A wide sweep takes up to 100 items per call and runs up to 32 at once."));
  assert.ok(page.includes("Society fan-out runs as many lanes at once as its width, and admits 8 children per `delegate_to_society` call unless the host sets `admissionMaxChildren` (the terminal agent sets no limit)."));
  assert.ok(!page.includes("narrower than a wide sweep"));
  assert.ok(page.includes("The terminal agent's society lanes take their width from `OMEGA_SOCIETY_FAN_OUT_CONCURRENCY`, 1 to 32 with a default of 4."));
});
