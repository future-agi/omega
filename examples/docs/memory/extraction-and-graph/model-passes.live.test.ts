// Extraction's model passes on a real model: modelCascadePassesFromProvider over Gemini 3.5 Flash on
// Vertex AI, on the page's trial sentence. Whatever the model proposes, an entity is kept only when its
// name is in the text, so every entity the cascade returns can be found in the sentence.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json node --import tsx --test examples/docs/memory/extraction-and-graph/model-passes.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { extractMemoryCascade, modelCascadePassesFromProvider } from "@omega/core";
import { liveLog, liveModel } from "../../_shared/live-model.ts";
import { trials } from "./trials-ontology.ts";

const live = liveModel();
const text = "Patients in the placebo group received ZX-4410 twice daily, the steering board reported.";

test("a real model's proposals are kept only when grounded in the text", { skip: live.skip }, async () => {
  const passes = modelCascadePassesFromProvider(live.provider!, { id: "gemini-3.5-flash" });
  const result = await extractMemoryCascade(text, { ontology: trials, passes });
  liveLog(`model: ${live.label}`);
  for (const e of result.entities) liveLog(`${e.name}: ${e.typeId ?? "untyped"}, ${e.stage}, confidence ${e.confidence}`);
  for (const r of result.relations) liveLog(`${r.subjectId} --${r.predicate}--> ${r.objectId}: ${r.stage}, ${r.conformance}`);
  const { modelProposedEntities, modelAcceptedEntities, modelRejectedUngrounded } = result.stats;
  liveLog(JSON.stringify({ modelProposedEntities, modelAcceptedEntities, modelRejectedUngrounded }));
  for (const e of result.entities) assert.ok(text.toLowerCase().includes(e.name.toLowerCase()), `${e.name} is in the text`);
  assert.equal(result.entities.find((e) => e.name === "ZX-4410")?.typeId, "compound");
  assert.ok(modelAcceptedEntities <= modelProposedEntities);
});
