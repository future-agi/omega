// latencyMsThreshold + fasterModel: a p95 at or over the threshold switches `model`; the same model,
// a missing half, or no latency signal proposes nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { main } from "./faster-model.ts";
import { promoted } from "./promote.ts";
import { propose, SPEC } from "./propose.ts";

test("only a threshold under the measured p95 proposes the switch", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    `threshold 3000 ms         adjust_model_route on model: ${MODELS.openai} -> ${MODELS.groq}`,
    "threshold 5000 ms         no change",
    "no fasterModel            no change",
    "fasterModel is current    no change"
  ]);
});

test("the change targets `model`; without a latency signal nothing is proposed", () => {
  const criteria = { latencyMsThreshold: 3000, fasterModel: MODELS.groq };
  const { proposal } = propose("", { latencyMsP95: 3000 }, criteria);
  assert.equal(proposal.changes[0]?.kind, "adjust_model_route");
  assert.equal(proposal.changes[0]?.field, "model");
  assert.equal(promoted(SPEC, proposal).model, MODELS.groq);
  assert.equal(propose("", {}, criteria).proposal.changes.length, 0);
  assert.equal(propose("", { latencyMsP95: 9000 }, {}).proposal.changes.length, 0);
});
