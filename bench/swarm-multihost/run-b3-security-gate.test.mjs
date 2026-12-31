import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
  CANARY_SOURCES,
  canaryScannerSelfTest,
  createCanary,
  createCanarySearch,
  createRefusalMatrix,
  evaluateSecurityGate,
  main,
  parseSecurityGateArgs,
  runCanaryPhase,
  SECURITY_CONTROLS,
  SECURITY_GATES,
  stopUnderLoad,
  summarizeLatency,
} from "./run-b3-security-gate.mjs";

const quiet = () => undefined;

function passingReport() {
  const workers = SECURITY_GATES.workers;
  const latency = { count: workers, p50: 1, p95: 2, p99: 3, max: 4 };
  return {
    negative: {
      cases: SECURITY_CONTROLS.map((control) => ({
        control,
        attempts: 2,
        refused: 2,
        twinAccepted: true,
      })),
    },
    canary: {
      workers,
      providerPlants: workers,
      brokerPlants: workers,
      boardMembers: workers,
      scannerSelfTest: true,
      sources: Object.fromEntries(CANARY_SOURCES.map((name) => [name, { items: 1, hits: 0 }])),
      leaks: [],
    },
    stop: {
      workers,
      replicaPids: [1, 2],
      acceptedBefore: workers,
      refusedWorkers: workers,
      acceptedAfterStop: 0,
      unexpectedAnswers: 0,
      fencedWithinMs: latency,
      lateResults: { attempts: workers, refused: workers, settledBefore: 5, stored: 0 },
      sandboxes: { placed: workers, destroyed: workers, lastDestroyedMs: 10 },
    },
    fence: {
      workers,
      stoppedRefused: workers,
      staleRefused: workers,
      settledBefore: 5,
      lateAttempts: 2 * workers,
      lateRefused: 2 * workers,
      lateStored: 0,
      otherSwarmUnaffected: true,
      newPlacementAccepted: true,
    },
    claims: latency,
    build: { changedDuringRun: false, sourcesNewerThanBuild: [] },
  };
}

/** The checks that fail once `change` was made to a report that passes. */
function failedAfter(change) {
  const report = passingReport();
  change(report);
  return evaluateSecurityGate(report).failed;
}

describe("the verdict", () => {
  test("passes a complete report", () => {
    assert.deepEqual(evaluateSecurityGate(passingReport()).failed, []);
    assert.equal(evaluateSecurityGate(passingReport()).passed, true);
  });

  test("fails without any part of the report", () => {
    for (const report of [undefined, null, {}]) {
      const { passed, checks } = evaluateSecurityGate(report);
      assert.equal(passed, false);
      const held = Object.keys(checks).filter((name) => checks[name]);
      assert.deepEqual(held, ["noError"]);
    }
    for (const part of ["negative", "canary", "stop", "fence", "claims", "build"])
      assert.notDeepEqual(
        failedAfter((report) => delete report[part]),
        [],
        part,
      );
  });

  test("takes 999 ms for a refusal and not 1,000, and no missing or broken number", () => {
    const max = (value) =>
      failedAfter(({ stop }) => (stop.fencedWithinMs = { p99: 3, max: value }));
    assert.deepEqual(max(999.99), []);
    for (const value of [1_000, null, undefined, Number.NaN, -1, "3"])
      assert.deepEqual(max(value), ["refusalMax"], String(value));
    assert.deepEqual(
      failedAfter(({ stop }) => (stop.fencedWithinMs = { p99: 1_000, max: 1_000 })),
      ["refusalP99", "refusalMax"],
    );
  });

  test("names the check that each single fault breaks", () => {
    const faults = {
      fullScale: (report) => {
        for (const part of [report.stop, report.canary]) part.workers = 1_999;
      },
      twoReplicaProcesses: ({ stop }) => (stop.replicaPids = [1, 1]),
      everyControlAttacked: ({ negative }) => negative.cases.pop(),
      everyAttackRefused: ({ negative }) => (negative.cases[0].refused = 1),
      everyTwinAccepted: ({ negative }) => (negative.cases[0].twinAccepted = false),
      canaryFoundNowhere: ({ canary }) => (canary.sources.results.hits = 1),
      canaryEverySourceSearched: ({ canary }) => (canary.sources.relayLog.items = 0),
      canaryWholeBoardSearched: ({ canary }) => (canary.boardMembers = 50),
      canaryReallyPlanted: ({ canary }) => (canary.brokerPlants = 0),
      canaryScannerFindsPlants: ({ canary }) => (canary.scannerSelfTest = false),
      workersAcceptedBeforeStop: ({ stop }) => (stop.acceptedBefore = 1_999),
      everyWorkerRefusedAfterStop: ({ stop }) => (stop.refusedWorkers = 1_999),
      nothingAcceptedAfterStop: ({ stop }) => (stop.acceptedAfterStop = 1),
      onlyStopRefusals: ({ stop }) => (stop.unexpectedAnswers = 1),
      lateResultsRefused: ({ stop }) => (stop.lateResults.stored = 1),
      everySandboxDestroyed: ({ stop }) => (stop.sandboxes.destroyed = 1_999),
      sandboxesDestroyedInTime: ({ stop }) => (stop.sandboxes.lastDestroyedMs = 60_000),
      epochFenceHolds: ({ fence }) => (fence.staleRefused = 1_999),
      claimsMeasured: ({ claims }) => (claims.count = 1_999),
      claimP99: ({ claims }) => (claims.p99 = 200),
      buildIsCurrent: ({ build }) => build.sourcesNewerThanBuild.push("x.ts"),
      noError: (report) => (report.error = "x"),
    };
    for (const [check, fault] of Object.entries(faults))
      assert.ok(failedAfter(fault).includes(check), check);
    const checks = Object.keys(evaluateSecurityGate(passingReport()).checks);
    const covered = [...Object.keys(faults), "refusalP99", "refusalMax"];
    assert.deepEqual(checks.toSorted(), covered.toSorted());
  });

  test("a latency summary of nothing holds no number", () => {
    assert.deepEqual(summarizeLatency([]), {
      count: 0,
      p50: null,
      p95: null,
      p99: null,
      max: null,
    });
    assert.deepEqual(summarizeLatency([3, 1, 2]), { count: 3, p50: 2, p95: 3, p99: 3, max: 3 });
  });
});

describe("a refusal", () => {
  const one = async (options) => {
    const matrix = createRefusalMatrix();
    await matrix.refuses("worker-identity", "x", {
      codes: ["promised"],
      twin: async () => ({ ok: true }),
      ...options,
    });
    return matrix.cases[0];
  };

  test("counts only with the promised code", async () => {
    const attempts = ["promised", "other", undefined].map((code) => async () => ({
      ok: false,
      code,
    }));
    const found = await one({ attempts: [...attempts, async () => ({ ok: true })] });
    assert.equal(found.attempts, 4);
    assert.equal(found.refused, 1);
    assert.deepEqual(
      found.wrong.map(({ got }) => got),
      ["other", "undefined", "accepted"],
    );
  });

  test("does not count when the harmless request is refused too", async () => {
    const refused = async () => ({ ok: false, code: "promised" });
    const found = await one({ twin: refused, attempts: refused });
    assert.equal(found.refused, 1);
    assert.equal(found.twinAccepted, false);
  });
});

describe("the canary search", () => {
  test("finds a canary in each spelling and nothing in a clean text", () => {
    assert.equal(canaryScannerSelfTest(), true);
  });

  test("reports the place and the form, and never the canary", () => {
    const secret = createCanary();
    const search = createCanarySearch({ hub: secret });
    search.add("results", { text: "clean" });
    search.add("results", { text: `a ${secret}` });
    search.add("relayLog", secret.slice(5, 25));
    assert.deepEqual(search.leaks, [
      { source: "results", item: 2, canary: "hub", form: "json" },
      { source: "relayLog", item: 1, canary: "hub", form: "fragment" },
    ]);
    assert.equal(search.sources.results.hits, 1);
    assert.equal(JSON.stringify(search).includes(secret.slice(5, 21)), false);
  });

  test("finds the leaks of a hub that does not mask its key", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-gate-unmasked-"));
    try {
      const { leaks, sources } = await runCanaryPhase({
        dir,
        workers: 6,
        connections: 4,
        masked: false,
      });
      assert.ok(sources.workerResponses.hits > 0);
      assert.ok(sources.relayLog.hits > 0);
      assert.ok(leaks.every(({ canary }) => canary === "provider"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the stop measurement", () => {
  const workersThat = (answer) =>
    Array.from({ length: 8 }, () => ({
      swarmId: "s",
      send: async () => (await sleepOne(), answer()),
    }));
  const sleepOne = () => new Promise((done) => setTimeout(done, 1));
  const run = (answer, stop) =>
    stopUnderLoad({ workers: workersThat(answer), url: "", connections: 4, stop, limitMs: 300 });

  test("sees requests that a hub accepts after the stop", async () => {
    const measured = await run(
      () => ({ ok: true, status: 200 }),
      async () => undefined,
    );
    assert.equal(measured.refusedWorkers, 0);
    assert.ok(measured.acceptedAfterStop > 0);
    assert.equal(measured.fencedWithinMs.max, null);
  });

  test("takes no other failure for a refusal", async () => {
    let stopped = false;
    const failing = () =>
      stopped ? { ok: false, status: 500, code: "server_error" } : { ok: true, status: 200 };
    const measured = await run(failing, async () => void (stopped = true));
    assert.equal(measured.refusedWorkers, 0);
    assert.equal(measured.unexpectedAnswers, 8);
  });

  test("keeps the clock running over a refusal that does not name the stop", async () => {
    let stoppedAt;
    const racing = () => {
      if (stoppedAt === undefined) return { ok: true, status: 200 };
      const code = performance.now() - stoppedAt < 50 ? "counter_replayed" : "scope_stopped";
      return { ok: false, status: 401, code };
    };
    const measured = await run(racing, async () => void (stoppedAt = performance.now()));
    assert.equal(measured.refusedWorkers, 8);
    assert.ok(measured.refusedAsReplayDuringStop > 0);
    assert.ok(measured.fencedWithinMs.p50 >= 50);
  });
});

describe("the command", () => {
  let dir;
  before(() => (dir = mkdtempSync(join(tmpdir(), "omega-gate-test-"))));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const reportAt = (path) => JSON.parse(readFileSync(path, "utf8"));

  test("refuses unknown, empty and broken options, and a run without a report", () => {
    assert.deepEqual(parseSecurityGateArgs(["--out", "x", "--workers", "5"]), {
      out: "x",
      workers: 5,
    });
    for (const argv of [
      [],
      ["--workers", "5"],
      ["--out"],
      ["--out", "--workers"],
      ["--out", "x", "--workers", "0"],
      ["--out", "x", "--workers", "many"],
      ["--out", "x", "--skip", "canary"],
    ])
      assert.throws(() => parseSecurityGateArgs(argv), Error, argv.join(" "));
  });

  test("runs every part on two real hub processes", { timeout: 120_000 }, async () => {
    const out = join(dir, "small.json");
    const argv = ["--out", out, "--workers", "24", "--destroy-ms", "1", "--connections", "8"];
    assert.equal(await main(argv, quiet), 1);
    const report = reportAt(out);
    assert.equal(report.error, undefined);
    // 24 workers are too few for the gate, and how fast a busy test machine is says nothing about the hub.
    const byMachine = [
      "refusalP99",
      "refusalMax",
      "claimP99",
      "sandboxesDestroyedInTime",
      "buildIsCurrent",
    ];
    const wrong = report.negative.cases.filter(
      ({ attempts, refused, twinAccepted }) => attempts !== refused || !twinAccepted,
    );
    assert.deepEqual(wrong, []);
    assert.deepEqual(
      report.failed.filter((name) => !byMachine.includes(name)),
      ["fullScale"],
    );
    assert.equal(report.stop.lateResults.settledBefore, 5);
    assert.equal(report.fence.workers, 24);
    assert.equal(new Set(report.stop.replicaPids).size, 2);
    assert.ok(!report.stop.replicaPids.includes(process.pid));
  });

  test("leaves a failed report when a part cannot run, without the database's address", {
    timeout: 120_000,
  }, async () => {
    const out = join(dir, "broken.json");
    const url = "postgres://gate:hidden-password@127.0.0.1:1/none";
    const argv = ["--out", out, "--workers", "2", "--connections", "4", "--postgres-url", url];
    assert.equal(await main(argv, quiet), 1);
    const report = reportAt(out);
    assert.equal(report.passed, false);
    assert.ok(report.failed.includes("noError"));
    assert.equal(report.negative, undefined);
    assert.equal(JSON.stringify(report).includes("hidden-password"), false);
  });
});
