import assert from "node:assert/strict";
import { test } from "node:test";
import { createModelCascadePasses, extractMemoryCascade } from "@omega/memory";
import { withReplay } from "@omega/core/testing";
import { main } from "./model-passes.ts";
import { main as output } from "./model-passes-output.ts";
import { MODEL_PASS_REPLIES } from "./model-replies.ts";
import { trials } from "./trials-ontology.ts";

const text = "Patients in the placebo group received ZX-4410 twice daily, the steering board reported.";

test("each pass asks one question; only grounded, declared, admitted proposals land", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: MODEL_PASS_REPLIES }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "Patients: thing, surface, confidence 0.8",
    "placebo group: cohort, surface, confidence 0.9",
    "placebo group received: cohort, surface, confidence 0.9",
    "ZX-4410: compound, surface, confidence 0.9",
    "twice daily: thing, model, confidence 0.5",
    "steering board: thing, surface, confidence 0.5",
    "ent:identifier:zx-4410 --requires--> ent:noun_phrase:placebo group: model, verified",
    '{"modelProposedEntities":3,"modelAcceptedEntities":2,"modelRejectedUngrounded":1}'
  ]);
  assert.equal(requests.length, 3);
  const [candidates, typing, relations] = requests.map((request) => request.view.messages.at(-1)?.text ?? "");
  assert.match(candidates!, /ALREADY FOUND \(do not restate\):\n- Patients/);
  assert.match(typing!, /ENTITIES TO TYPE:\n- steering board\n\n/, "typing sees only what was left untyped");
  assert.match(relations!, /- ZX-4410 \(compound\)/);
  assert.deepEqual(result.stats.passFallbacks, []);
  assert.equal(result.entities.find((e) => e.name === "steering board")?.typeEvidence, "none");
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.equal(log.mock.calls.length, 8);
});

test("the fallback law: failing passes give the deterministic result and are counted", async () => {
  const plain = await extractMemoryCascade(text, { ontology: trials });
  const down = createModelCascadePasses({
    id: "down",
    complete: async () => {
      throw new Error("model unavailable");
    }
  });
  const broken = await extractMemoryCascade(text, { ontology: trials, passes: down });
  assert.deepEqual(broken.entities, plain.entities);
  assert.deepEqual(broken.relations, plain.relations);
  assert.deepEqual(broken.stats.passFallbacks, ["candidates", "typing", "relations"]);
});
