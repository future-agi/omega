import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  evaluateGates,
  lognormalDuration,
  missingLiveFlags,
  percentile,
  P2_GATES,
  peakRate,
  syntheticItems,
} from "./run-bench.mjs";

test("lognormal durations stay inside the P2 work envelope", () => {
  let state = 11;
  const next = () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
  const values = Array.from({ length: 10_000 }, () => lognormalDuration(next));
  assert.ok(Math.min(...values) >= 5_000);
  assert.ok(Math.max(...values) <= 120_000);
  assert.ok(percentile(values, 50) > 5_000);
  assert.ok(percentile(values, 50) < 120_000);
});

test("the synthetic item plan is deterministic and carries idempotency effects", () => {
  const first = syntheticItems({ count: 400, seed: 7 });
  const second = syntheticItems({ count: 400, seed: 7 });
  assert.deepEqual(first, second);
  assert.equal(new Set(first.map((item) => item.payload.effectKey)).size, first.length);
  assert.ok(
    first.every((item) => item.payload.durationMs >= 5_000 && item.payload.durationMs <= 120_000),
  );
  const failures = first.filter((item) => item.payload.syntheticFailure).length;
  assert.ok(failures > 0 && failures < first.length);
});

test("P2 gate evaluation names every threshold and passes a complete report", () => {
  const report = {
    workerCount: 20,
    lostItems: 0,
    duplicateDoneEffects: 0,
    missingDoneEffects: 0,
    leaseP99Ms: P2_GATES.leaseP99Ms - 1,
    boardLagP99Ms: P2_GATES.boardLagP99Ms - 1,
    failoverMs: P2_GATES.failoverMs - 1,
    workersReattached: 20,
    subscriberMaxEventsPerSecond: P2_GATES.subscriberEventsPerSecond,
    hubRss: {
      samples: [
        { progress: 0.2, rssBytes: 100 },
        { progress: 0.5, rssBytes: 118 },
        { progress: 1, rssBytes: 80 },
      ],
    },
  };
  const verdict = evaluateGates(report);
  assert.equal(verdict.passed, true);
  assert.equal(verdict.rssFraction, 0.2);
  assert.deepEqual(Object.keys(verdict.checks), [
    "finished",
    "noLostItems",
    "noDuplicateDoneEffects",
    "noMissingDoneEffects",
    "leaseP99",
    "boardLagP99",
    "hubRss",
    "failover",
    "everyWorkerReattached",
    "subscriberRate",
  ]);
});

test("a missing measurement fails closed rather than becoming a pass", () => {
  const verdict = evaluateGates({
    workerCount: 20,
    lostItems: 0,
    duplicateDoneEffects: 0,
    missingDoneEffects: 0,
    leaseP99Ms: null,
    boardLagP99Ms: null,
    failoverMs: null,
    workersReattached: 0,
    subscriberMaxEventsPerSecond: null,
    hubRss: { samples: [] },
  });
  assert.equal(verdict.passed, false);
  assert.equal(verdict.checks.leaseP99, false);
  assert.equal(verdict.checks.hubRss, false);
});

test("a live run names the project, owner and login it needs instead of assuming one", () => {
  assert.deepEqual(missingLiveFlags({}), ["--project"]);
  assert.deepEqual(missingLiveFlags({ directSsh: true }), ["--ssh-user"]);
  assert.deepEqual(missingLiveFlags({ provision: true, provisioned: true, project: "p" }), [
    "--owner",
    "--source-instance",
  ]);
  assert.deepEqual(
    missingLiveFlags({
      provision: true,
      provisioned: true,
      project: "p",
      owner: "o",
      sourceInstance: "s",
    }),
    [],
  );
});

test("a viewer's rate is its busiest five seconds, not its average", () => {
  const quiet = Array.from({ length: 10 }, (_, index) => index * 10_000);
  const burst = Array.from({ length: 200 }, (_, index) => 200_000 + index * 10);
  assert.equal(peakRate([...quiet, ...burst]), 40);
  assert.equal(peakRate([]), 0);
});

const built = existsSync(new URL("../../packages/cli/dist/index.js", import.meta.url));
test("a hub and a worker killed at half way lose nothing and repeat nothing", {
  skip: built ? false : "needs a build of this repository",
  timeout: 120_000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-swarm-bench-test-"));
  const out = join(dir, "report.json");
  try {
    await promisify(execFile)(process.execPath, [
      fileURLToPath(new URL("./run-bench.mjs", import.meta.url)),
      ...["--local", "--worker-count", "3", "--slots", "4", "--items", "120"],
      ...[
        "--min-duration-ms",
        "300",
        "--max-duration-ms",
        "2500",
        "--poll-ms",
        "200",
        "--out",
        out,
      ],
    ]).catch((error) => {
      if (error.code !== 1) throw error; // 1: a gate failed; a small run is not held to the timing gates
    });
    const report = JSON.parse(await readFile(out, "utf8"));
    assert.equal(report.machines, 1);
    assert.equal(report.settled.done + report.settled.failed, 120);
    assert.ok(report.settled.failed > 0, "the injected failures are settled as failed");
    const { checks } = report.gates;
    for (const name of [
      "finished",
      "noLostItems",
      "noDuplicateDoneEffects",
      "noMissingDoneEffects",
      "failover",
      "everyWorkerReattached",
    ])
      assert.equal(checks[name], true, `${name}: ${JSON.stringify(report)}`);
    assert.ok(report.subscribers.every((viewer) => viewer.connections >= 2 && viewer.events > 0));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
