// The smallest example, keyless: the coder model is a recorded reply served in the vendor's wire
// format; the spec battery and the probes really run against every version it proposes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./smallest-output.ts";
import { MODEL, V0, V1, V2, V3, responder } from "./smallest-replies.ts";
import { main } from "./smallest.ts";

export const EXPECTED = [
  "generation 0  fitness 0.167",
  "generation 1  fitness 0.800",
  "generation 2  fitness 1.000",
  "stopped: no_improvement, 3 candidates tried",
  "kept: spec 3/3, probes 5/5",
  "improved: slugify fitness 0.167 -> 1.000 (2 of 3 candidates kept)",
  "gate: fitness gate (passes && fitness > prior) pass 2 of 3 (0.167 -> 0.800 -> 1.000), " +
    "refuse candidate 3 (passes false, fitness 0.167 <= 1.000)",
  "rollback: await result.rollback() -> restores generation 0 source sha256 fd1865058c3f " +
    "(prior to generation 2 sha256 d385c63a5d4c)"
];
const sha = (source: string) => createHash("sha256").update(source).digest("hex").slice(0, 12);

test("the loop keeps each better version and refuses the one that breaks a spec check", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(result.source, V2, "the refused third proposal was never written");
  assert.equal(result.result.lineage.length, 3);
  assert.equal(requests.length, 3, "one coder call per candidate");
  assert.deepEqual(
    requests.map((request) => lastUserText(request.view).split("Current version:\n")[1]),
    [V0, V1, V2],
    "the coder is shown the version it improves"
  );
});

test("a version that throws on an edge case scores below one that does not", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.ok(result.result.lineage[1]!.fitness < result.result.lineage[2]!.fitness);
  assert.deepEqual(result.final.failedProbes, []);
  assert.notEqual(result.source, V3);
});

test("only the model string changes on another provider", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  for (const model of [MODELS.anthropic, MODELS.groq]) {
    log.mock.resetCalls();
    await withRoutedReplay(model, responder(), () => main(model));
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED, model);
  }
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});

test("the output ends with what improved, the gate's decision and the rollback call", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  const lastThree = lines.slice(-3);
  assert.deepEqual(lastThree, EXPECTED.slice(-3));
  // Every value in the three lines comes from the loop's records: the lineage, the refused proposal
  // and the source hashes that result.rollback() restores (generation 0 is V0, the kept one is V2).
  const [first, , last] = result.result.lineage;
  assert.equal(first!.sourceHash.slice(0, 12), sha(V0));
  assert.equal(last!.sourceHash.slice(0, 12), sha(V2));
  assert.equal(result.refused?.passes, false, "the third proposal is the refused one");
  assert.ok(result.refused!.fitness <= result.result.finalFitness);
  assert.match(lastThree[0]!, /^improved: /);
  assert.match(lastThree[1]!, /^gate: .* pass 2 of 3 .*refuse candidate 3/);
  assert.match(lastThree[2]!, /^rollback: await result\.rollback\(\) -> restores generation 0 /);
  log.mock.restore();
  process.stdout.write(`${lastThree.join("\n")}\n`);
});
