// Runs the part-f demo end to end on the replies recorded from its --live run (fixtures/live-run.json),
// with no key and no network, and checks every step of the story.
//   node --import tsx --test examples/demos/rsi-f/demo.test.ts
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { installNetworkGuard } from "@omega/core/testing";
import { FIXTURE_FILE, MAX_MODEL_CALLS, main, type DemoFixture } from "./demo.ts";

installNetworkGuard();

test("part f replays its live run: promote on held-out + replay, refuse on forgetting, skip known-bad", async () => {
  assert.ok(existsSync(FIXTURE_FILE), `no recorded live run at ${FIXTURE_FILE}: run the demo with --live first`);
  const fixture = JSON.parse(readFileSync(FIXTURE_FILE, "utf8")) as DemoFixture;
  const recorded = fixture.exchanges.length;
  assert.ok(["anthropic", "openai-compat"].includes(fixture.provider?.kind), "the fixture names the route it was recorded on");
  const lines: string[] = [];
  const result = await main({ mode: "replay", print: (line) => lines.push(line) });

  assert.deepEqual(result.steps.map((s) => s.id),
    ["eval", "mode", "loop1-candidate", "loop1-promote", "loop2-candidate", "loop2-refuse", "loop3-skip"]);
  for (const s of result.steps) assert.ok(s.ok, `step ${s.id} did not come out as expected: ${s.line}`);
  assert.equal(lines.length, result.steps.length + 1, "one line per step, then the call count");

  // a. ten failed eval cases go in.
  assert.equal(result.evalCases, 10);
  assert.equal(result.evalFailed, 10);
  const [first, second, third] = result.loops;
  // b. the smallest adaptation for missing facts.
  assert.equal(first!.selectedAdaptationMode, "memory/prompt/policy");
  // c. a cohort, rows held out, a candidate.
  assert.ok(first!.provenance.holdoutRowIds.length > 0 && first!.provenance.trainRowIds.length > 0);
  assert.ok(first!.provenance.holdoutRowIds.every((id) => !first!.provenance.trainRowIds.includes(id)));
  // d. promote only on a held-out win and a clean replay; refuse when replay finds forgetting.
  assert.equal(first!.outcome, "promoted");
  assert.equal(first!.replayGate?.decision, "promote");
  assert.ok((first!.gate?.improved.length ?? 0) > 0 && first!.gate?.regressed.length === 0);
  assert.equal(second!.decision, "promote", "loop 2 wins on its own held-out rows");
  assert.equal(second!.outcome, "rejected", "and is refused by the replay of older tasks");
  assert.ok(second!.replayGate?.regressedCapabilities.includes("shipping"));
  assert.equal(third!.outcome, "skipped-known-bad");
  assert.equal(result.deployedModel, first!.candidateModelId, "the promoted loop 1 model stays in service");

  // Replay builds the provider the live run used, for either wire format.
  assert.deepEqual(result.provider, fixture.provider);
  // Every recorded exchange was used, in order, and the cost guard held.
  assert.equal(result.modelCalls, recorded);
  assert.ok(result.modelCalls <= MAX_MODEL_CALLS);
});
