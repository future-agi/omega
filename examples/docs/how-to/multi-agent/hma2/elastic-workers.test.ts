// "Scale workers elastically": one worker per missing section, at most two at a time; a worker the
// vendor rate-limits leaves a gap that the next round fills; and the limits stop a run that cannot
// succeed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runElasticSociety } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { withReplay } from "@omega/core/testing";
import { main as output } from "./elastic-workers-output.ts";
import {
  RATE_LIMIT_MESSAGE,
  elasticExchanges,
  rateLimited,
  section
} from "./elastic-workers-replies.ts";
import { CHANGES, check, join, main, units, writeSection } from "./elastic-workers.ts";

const EXPECTED_LOG = [
  "round 1: 3 written, 1 failed",
  "round 2: 1 written, 0 failed",
  "accepted=true rounds=2 peak=4",
  Object.keys(CHANGES).map(section).join("\n")
];

test("step 1: a unit per package that has no section yet", () => {
  assert.deepEqual(units(new Map()).map((unit) => unit.id), ["api", "billing", "search", "web"]);
  assert.deepEqual(units(new Map([["api", "## api"]])).map((unit) => unit.id), ["billing", "search", "web"]);
  assert.equal(units(new Map())[0]!.subtask, "Package api:\n- Orders return 409 on a duplicate idempotency key.");
});

test("step 2: a worker is one agent turn, shown only its unit, and a vendor error rejects", async () => {
  const [unit] = units(new Map());
  const { result, requests } = await withReplay({ exchanges: elasticExchanges.slice(0, 1) }, () =>
    writeSection(unit!)
  );
  assert.equal(result, section("api"));
  assert.equal(requests[0]!.view.model, MODELS.openai.split(":")[1]);
  assert.deepEqual(requests[0]!.view.messages, [{ role: "user", text: unit!.subtask }]);

  await assert.rejects(
    withReplay({ exchanges: [rateLimited("api")] }, () => writeSection(unit!)),
    (error: Error) => error.message.includes("429") && error.message.includes(RATE_LIMIT_MESSAGE)
  );
});

test("step 3: failed and empty members leave a gap, and the check names it", () => {
  const sections = new Map<string, string>();
  const [api, billing, search] = units(sections);
  join(sections, [
    { unit: api!, output: "## api\n- x\n" },
    { unit: billing!, output: "", error: "429" },
    { unit: search!, output: "   " }
  ]);
  assert.deepEqual([...sections.entries()], [["api", "## api\n- x"]]);
  assert.deepEqual(check(sections), { passed: false, reason: "missing sections: billing, search, web" });
});

test("check that it works: round 2 re-forks only the rate-limited section", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: elasticExchanges }, main);
  assert.equal(run.result.accepted, true);
  assert.equal(run.result.rounds, 2);
  assert.equal(run.result.peakMembers, 4);
  assert.deepEqual(run.result.lastVerdict, { passed: true, reason: "every package has a section" });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED_LOG);
  // Five calls: four in round 1 (one refused), then only web again.
  assert.deepEqual(
    requests.map((request) => /^Package (\w+):/.exec(request.view.messages[0]!.text)?.[1]),
    ["api", "billing", "search", "web", "web"]
  );
});

test("the circuit breaker stops after three rounds in which every worker failed", async (t) => {
  t.mock.method(console, "log", () => {});
  const allRefused = Array.from({ length: 3 }, () => Object.keys(CHANGES).map(rateLimited)).flat();
  const { result: run, requests } = await withReplay({ exchanges: allRefused }, main);
  assert.equal(run.result.accepted, false);
  assert.equal(run.result.rounds, 3);
  assert.equal(requests.length, 12);
  assert.equal(run.result.lastVerdict?.inconclusive, true);
  assert.equal(
    run.result.lastVerdict?.reason,
    "elastic society stopped after 3 consecutive rounds where every member failed"
  );
  assert.match(String(run.result.lastVerdict?.observed), /429/);
});

// The limits, on the library itself: solveMember here only counts how many run at once.
const counting = () => {
  let inFlight = 0;
  let peak = 0;
  const solved: string[] = [];
  return {
    solveMember: async (unit: { id: string }) => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      solved.push(unit.id);
      return `done ${unit.id}`;
    },
    peak: () => peak,
    solved
  };
};
const tenUnits = async () => Array.from({ length: 10 }, (_, i) => ({ id: `u${i}`, subtask: "x" }));

test("maxConcurrent caps how many workers run at once", async () => {
  const worker = counting();
  const result = await runElasticSociety({
    decomposeParallel: tenUnits,
    solveMember: worker.solveMember,
    collaborate: async () => {},
    verify: async () => ({ passed: true }),
    maxMembers: 10,
    maxConcurrent: 2
  });
  assert.equal(worker.peak(), 2);
  assert.equal(result.peakMembers, 10);
});

test("units past maxMembers wait for a free worker in the same round", async () => {
  const worker = counting();
  const result = await runElasticSociety({
    decomposeParallel: tenUnits,
    solveMember: worker.solveMember,
    collaborate: async () => {},
    verify: async () => ({ passed: true })
  });
  assert.equal(result.peakMembers, 8, "maxMembers defaults to 8");
  assert.equal(worker.peak(), 8, "never more than maxMembers at once");
  assert.equal(result.rounds, 1);
  assert.deepEqual(worker.solved.sort(), ["u0", "u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8", "u9"]);
});

test("deadlineMs is a point in time: a duration stops the run before its first round", async () => {
  const worker = counting();
  const result = await runElasticSociety({
    decomposeParallel: tenUnits,
    solveMember: worker.solveMember,
    collaborate: async () => {},
    verify: async () => ({ passed: true }),
    deadlineMs: 60_000
  });
  assert.deepEqual(result, { accepted: false, lastVerdict: undefined, rounds: 0, peakMembers: 0 });
  assert.equal(worker.solved.length, 0);
});

test("the output script prints the rounds, the result and the notes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED_LOG);
});
