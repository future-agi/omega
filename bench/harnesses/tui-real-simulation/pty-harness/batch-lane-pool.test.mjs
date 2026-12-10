import assert from "node:assert/strict";
import test from "node:test";
import {
  isLaneResultBasename,
  laneResultBasename,
  laneToken,
  nextLaneWidth,
  providerSaturationSignal,
  resolveBatchWidth,
  runLanePool,
  DEFAULT_BATCH_WIDTH,
  MAX_BATCH_WIDTH,
} from "./batch-lane-pool.mjs";

test("width defaults to serial, so an existing campaign is unchanged unless asked", () => {
  assert.equal(resolveBatchWidth({}), DEFAULT_BATCH_WIDTH);
  assert.equal(resolveBatchWidth({}), 1);
  assert.equal(resolveBatchWidth({ TUI_SIM_BATCH_WIDTH: "  " }), 1);
});

test("width parses, and refuses everything that is not a usable width", () => {
  assert.equal(resolveBatchWidth({ TUI_SIM_BATCH_WIDTH: "4" }), 4);
  for (const bad of ["0", "-2", "2.5", "many", ""]) {
    if (bad === "") continue;
    assert.throws(() => resolveBatchWidth({ TUI_SIM_BATCH_WIDTH: bad }), /positive integer/u);
  }
});

/**
 * The ceiling is a blast radius, not a performance opinion: each lane holds a
 * PTY, a node tree and at least one container, and the VM's OOM killer is
 * global. A fat-fingered width must not be what decides how many containers
 * exist beside the operator's 25.
 */
test("a width past the ceiling is refused rather than clamped", () => {
  assert.equal(resolveBatchWidth({ TUI_SIM_BATCH_WIDTH: String(MAX_BATCH_WIDTH) }), MAX_BATCH_WIDTH);
  assert.throws(
    () => resolveBatchWidth({ TUI_SIM_BATCH_WIDTH: String(MAX_BATCH_WIDTH + 1) }),
    /exceeds the maximum supported width/u,
  );
});

test("lane tokens are unique per task and per attempt", () => {
  const first = laneToken(0, "abc123def456");
  const second = laneToken(0, "ffffffffffff");
  assert.notEqual(first, second);
  assert.match(first, /^lane-1-[a-z0-9]+$/u);
  assert.equal(laneToken(6, "DEAD-BEEF-99"), "lane-7-deadbeef99");
  assert.throws(() => laneToken(-1, "abc"), /non-negative/u);
  assert.throws(() => laneToken(0, "!!!"), /alphanumeric/u);
});

/**
 * `select-batch --skip-attempted` walks the runs directory for paths ending in
 * `/result.json`. A lane ledger must never match that, or a half-finished lane
 * becomes campaign truth and a task that never completed stops being offered.
 */
test("a lane ledger is never named result.json", () => {
  const name = laneResultBasename("lane-3-abc123");
  assert.equal(name, "result.lane-3-abc123.json");
  assert.ok(!`/runs/${name}`.endsWith("/result.json"));
  assert.ok(isLaneResultBasename(name));
  assert.ok(!isLaneResultBasename("result.json"));
  assert.ok(!isLaneResultBasename("result.lane-.json"));
  assert.throws(() => laneResultBasename("../result"), /invalid lane token/u);
  assert.throws(() => laneResultBasename("result.json"), /invalid lane token/u);
});

test("width halves under pressure and never falls below the floor", () => {
  assert.equal(nextLaneWidth(8, { memoryBreached: true }), 4);
  assert.equal(nextLaneWidth(4, { providerSaturated: true }), 2);
  assert.equal(nextLaneWidth(2, { memoryBreached: true }), 1);
  assert.equal(nextLaneWidth(1, { memoryBreached: true }), 1);
  assert.equal(nextLaneWidth(8, { memoryBreached: true, floor: 4 }), 4);
});

test("width is unchanged when nothing is wrong — it never rises on its own", () => {
  assert.equal(nextLaneWidth(4, {}), 4);
  assert.equal(nextLaneWidth(4, { memoryBreached: false, providerSaturated: false }), 4);
});

/**
 * A wrong answer, a failing oracle and an exhausted turn budget are MODEL
 * results. If they lowered the width, a hard family would look like a rate
 * limit and the runner would slow itself down for a reason that is not ours.
 */
test("saturation needs consecutive provider failures, not merely failures", () => {
  assert.equal(providerSaturationSignal([true], 2), false);
  assert.equal(providerSaturationSignal([true, true], 2), true);
  assert.equal(providerSaturationSignal([true, false, true], 2), false);
  assert.equal(providerSaturationSignal([], 2), false);
});

test("the pool never exceeds its width and completes every task", async () => {
  let live = 0;
  let peak = 0;
  const tasks = Array.from({ length: 11 }, (_, index) => index);
  const result = await runLanePool({
    tasks,
    width: 3,
    start: async (task) => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise((done) => { setTimeout(done, 1); });
      live -= 1;
      return { task };
    },
  });
  assert.equal(peak, 3);
  assert.equal(result.outcomes.length, 11);
  assert.deepEqual(result.outcomes.map((outcome) => outcome.task), tasks);
  assert.equal(result.skipped.length, 0);
});

/**
 * Completion order is not task order — a shard's ledger must not depend on
 * which task happened to finish first, or two runs of one spec would produce
 * different files for reasons that have nothing to do with the tasks.
 */
test("outcomes come back in task order however they finish", async () => {
  const delays = [40, 5, 25, 1];
  const result = await runLanePool({
    tasks: delays,
    width: 4,
    start: async (delay, index) => {
      await new Promise((done) => { setTimeout(done, delay); });
      return index;
    },
  });
  assert.deepEqual(result.outcomes, [0, 1, 2, 3]);
});

test("a task that throws becomes an outcome, not a dead pool", async () => {
  const result = await runLanePool({
    tasks: ["ok", "boom", "ok"],
    width: 2,
    start: async (task) => {
      if (task === "boom") throw new Error("lane exploded");
      return { task };
    },
  });
  assert.equal(result.outcomes.length, 3);
  assert.match(result.outcomes[1].error.message, /lane exploded/u);
  // The task travels with the error: a failure that cannot name its task cannot
  // be recorded against it, and therefore cannot be re-offered by the campaign.
  assert.equal(result.outcomes[1].task, "boom");
  assert.deepEqual(result.outcomes[0], { task: "ok" });
});

test("consecutive provider failures halve the width", async () => {
  const widths = [];
  await runLanePool({
    tasks: [1, 2, 3, 4, 5, 6],
    width: 4,
    start: async () => ({ providerFailed: true }),
    isProviderFailure: (outcome) => outcome?.providerFailed === true,
    onWidthChange: (next, previous, reason) => widths.push([previous, next, reason]),
  });
  assert.ok(widths.length > 0);
  assert.deepEqual(widths[0], [4, 2, "provider"]);
});

test("a breached memory floor lowers the width instead of crashing the shard", async () => {
  const widths = [];
  let healthy = false;
  const result = await runLanePool({
    tasks: [1, 2, 3, 4],
    width: 4,
    start: async (task) => ({ task }),
    health: () => {
      const verdict = { ok: healthy };
      healthy = true; // breached once, then recovers
      return verdict;
    },
    onWidthChange: (next, previous, reason) => widths.push([previous, next, reason]),
    wait: async () => {},
  });
  assert.deepEqual(widths[0], [4, 2, "memory"]);
  assert.equal(result.outcomes.filter(Boolean).length, 4);
  assert.equal(result.skipped.length, 0);
});

/**
 * Sustained memory pressure must not be answered by launching anyway. The shard
 * stops OFFERING work and reports what it never started, so the campaign
 * re-offers those tasks rather than banking a verdict the machine decided.
 */
test("sustained memory pressure stops launching and reports the unstarted tasks", async () => {
  const started = [];
  const skipped = [];
  const result = await runLanePool({
    tasks: ["a", "b", "c"],
    width: 2,
    start: async (task) => {
      started.push(task);
      return { task };
    },
    health: () => ({ ok: false }),
    healthMaxWaits: 3,
    wait: async () => {},
    onSkipped: (task) => skipped.push(task),
  });
  assert.deepEqual(started, []);
  assert.deepEqual(skipped, ["a", "b", "c"]);
  assert.equal(result.skipped.length, 3);
  assert.equal(result.finalWidth, 1);
});

// The incident these guard against: on 2026-07-28 a half-written harness made every lane throw at
// module load, and nine tasks were consumed in nineteen seconds because a crash costs ~2s where a
// real attempt costs ~10min. Each failure was reported loudly and nothing stopped.
test("consecutive lanes that never reach a model stop the shard launching", async () => {
  const started = [];
  const skipped = [];
  let halted;
  const result = await runLanePool({
    tasks: ["a", "b", "c", "d", "e", "f"],
    width: 1,
    start: async (task) => {
      started.push(task);
      return { task, rows: [{ summary: { reason: "runner-setup-failed" } }] };
    },
    isSetupFailure: (outcome) => outcome.rows?.every((row) => row.summary.reason === "runner-setup-failed"),
    onSkipped: (task) => skipped.push(task),
    onHalt: (reason, count) => { halted = { reason, count }; },
  });
  // Three burned, three saved — the point of the breaker.
  assert.deepEqual(started, ["a", "b", "c"]);
  assert.deepEqual(skipped, ["d", "e", "f"]);
  assert.deepEqual(halted, { reason: "setup-failures", count: 3 });
  // The caller needs this to label the skips as a broken build, not a small host.
  assert.equal(result.haltReason, "setup-failures");
});

test("setup failures must be CONSECUTIVE to halt, so one bad fixture cannot stop a shard", async () => {
  const started = [];
  let halted = false;
  // Fails, fails, SUCCEEDS, fails, fails — never three in a row, so all six must run.
  const bad = new Set(["a", "b", "d", "e"]);
  await runLanePool({
    tasks: ["a", "b", "c", "d", "e", "f"],
    width: 1,
    start: async (task) => {
      started.push(task);
      return { task, rows: [{ summary: { reason: bad.has(task) ? "runner-setup-failed" : "pass" } }] };
    },
    isSetupFailure: (outcome) => outcome.rows?.every((row) => row.summary.reason === "runner-setup-failed"),
    onHalt: () => { halted = true; },
  });
  assert.equal(halted, false);
  assert.deepEqual(started, ["a", "b", "c", "d", "e", "f"]);
});

test("a halt bounds the damage but overshoots by the width, and grades everything it launched", async () => {
  // The breaker observes SETTLES, and settles lag launches: a free slot is refilled before the
  // failure that would have stopped it is counted. So at width W the pool overshoots the
  // threshold by up to W-1 lanes. This is a real property, asserted rather than hidden — the
  // guarantee is "bounded loss", not "exactly three".
  const tasks = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
  const result = await runLanePool({
    tasks,
    width: 3,
    start: async (task) => ({ task, rows: [{ summary: { reason: "runner-setup-failed" } }] }),
    isSetupFailure: (outcome) => outcome.rows?.every((row) => row.summary.reason === "runner-setup-failed"),
  });
  const graded = result.outcomes.filter((outcome) => outcome !== undefined);
  // 3 to trip the breaker, plus at most width-1 already in flight.
  assert.ok(graded.length >= 3 && graded.length <= 3 + 2, `launched ${graded.length}, want 3..5`);
  // Every lane that RAN is still evidence and must come back graded.
  assert.deepEqual(graded.map((outcome) => outcome.task), tasks.slice(0, graded.length));
  // The rest is saved for re-offer — the whole point.
  assert.equal(graded.length + result.skipped.length, tasks.length);
  assert.ok(result.skipped.length >= 5, `saved ${result.skipped.length} of 10`);
  assert.equal(result.haltReason, "setup-failures");
});

test("a healthy shard never halts, so the breaker cannot cost a working campaign", async () => {
  let halted = false;
  const result = await runLanePool({
    tasks: ["a", "b", "c", "d"],
    width: 2,
    start: async (task) => ({ task, rows: [{ summary: { reason: "pass" } }] }),
    isSetupFailure: (outcome) => outcome.rows?.every((row) => row.summary.reason === "runner-setup-failed"),
    onHalt: () => { halted = true; },
  });
  assert.equal(halted, false);
  assert.equal(result.haltReason, undefined);
  assert.equal(result.skipped.length, 0);
});

test("an empty queue is not an error", async () => {
  const result = await runLanePool({ tasks: [], width: 4, start: async () => ({}) });
  assert.deepEqual(result.outcomes, []);
  assert.equal(result.peakInFlight, 0);
});
