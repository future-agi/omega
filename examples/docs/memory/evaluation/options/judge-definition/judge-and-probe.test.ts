// runJudge sends the definition's system message with every prompt, calls the model once per request
// per run, averages, and stamps the run count on the provenance. The probe scores a judge that
// accepts everything at 0 and one that reads the answer at 1.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./judge-and-probe.ts";

test("judge definition and discrimination probe", async (t) => {
  t.mock.method(console, "log", () => {});
  const { graded, prompts, yesProbe, readProbe } = await main();
  assert.equal(prompts.length, 3, "one call per run");
  assert.ok(prompts.every((system) => system === "You grade answers. Reply yes or no."));
  assert.equal(graded.provenance.runs, 3);
  assert.equal(graded.graded[0]?.score, 1);
  assert.equal(yesProbe.acceptedCorrect, 1);
  assert.equal(yesProbe.acceptedNearMiss, 1);
  assert.equal(yesProbe.discrimination, 0);
  assert.equal(readProbe.discrimination, 1);
});
