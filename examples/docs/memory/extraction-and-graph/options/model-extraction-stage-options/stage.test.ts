import assert from "node:assert/strict";
import { test } from "node:test";
import { createModelExtractionStage, extractMemoryCascade } from "@omega/memory";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { trials } from "../../trials-ontology.ts";
import { main } from "./stage.ts";

// What the model replied: prose, then a fenced JSON object with self-reported confidences.
const reply =
  "Here is the extraction.\n```json\n" +
  JSON.stringify({
    entities: [
      { name: "steering board", typeId: "thing", confidence: 0.99 },
      { name: "Nowhere Inc", typeId: "thing" }
    ],
    relations: [{ subject: "ZX-4410", predicate: "requires", object: "placebo group", confidence: 1 }]
  }) +
  "\n```";

test("one call; the reply is parsed through prose and a fence; confidences are capped", async () => {
  const exchange = replyExchange(MODELS.openai, { text: reply }, { userIncludes: ["Emit at most 5 entities."] });
  const { result } = await withReplay({ exchanges: [exchange] }, main);
  assert.deepEqual(result, {
    board: "thing (none), confidence 0.5",
    relations: ["requires: model, 0.5"],
    rejectedUngrounded: 1,
    passFallbacks: []
  });
});

test("a failing completion gives the deterministic result and counts no fallback", async () => {
  const text = "Patients in the placebo group received ZX-4410 twice daily, the steering board reported.";
  const plain = await extractMemoryCascade(text, { ontology: trials });
  const modelStage = createModelExtractionStage({
    id: "down",
    complete: async () => {
      throw new Error("model unavailable");
    }
  });
  const result = await extractMemoryCascade(text, { ontology: trials, modelStage });
  assert.deepEqual(result.entities, plain.entities);
  assert.deepEqual(result.stats.passFallbacks, []);
});

test("a stage without an id is refused", async () => {
  const modelStage = { id: "", propose: async () => ({ entities: [], relations: [] }) };
  await assert.rejects(extractMemoryCascade("x", { modelStage }), { code: "MEMEXT_INVALID_MODEL_STAGE" });
});
