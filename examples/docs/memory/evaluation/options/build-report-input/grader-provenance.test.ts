// An official port needs its upstream version, an LLM judge its model, temperature and run count;
// a labelled substitute only a name and a source. The shipped LoCoMo grader states its deviation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./grader-provenance.ts";

test("grader provenance obligations", async (t) => {
  t.mock.method(console, "log", () => {});
  const { results, locomo } = await main();
  assert.equal(results.locomoPort, "ok");
  assert.equal(results.judge, "ok");
  assert.equal(results.judgeWithoutRuns, "Grader provenance is incomplete (runs)");
  assert.equal(results.portWithoutVersion, "Grader provenance is incomplete (sourceVersion)");
  assert.equal(results.substitute, "ok");
  assert.equal(locomo.kind, "labelled-substitute");
  assert.match(locomo.deviations?.[0] ?? "", /^BERTScore is NOT ported/);
});
