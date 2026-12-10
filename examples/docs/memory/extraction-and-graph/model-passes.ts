// The three model passes on a real model. `complete` is any function from a prompt to the reply
// text; here each prompt is one agent run. Every proposal is checked before it is believed.
import { createModelCascadePasses, extractMemoryCascade } from "@omega/memory";
import { runAgent } from "@omega/sdk";
import { trials } from "./trials-ontology.ts";

export async function complete(prompt: string): Promise<string> {
  const extractor = {
    name: "Extractor",
    instructions: "Follow the rules in the prompt. Reply with one JSON object only.",
    model: "openai:gpt-4o-mini"
  };
  const { content } = await runAgent(extractor, prompt); // (1)
  return typeof content === "string" ? content : "";
}

const text =
  "Patients in the placebo group received ZX-4410 twice daily, the steering board reported.";

export async function main() {
  const passes = createModelCascadePasses({ id: "gpt-4o-mini", complete }); // (2)
  const result = await extractMemoryCascade(text, { ontology: trials, passes });

  for (const e of result.entities) {
    const type = e.typeId ?? "untyped";
    console.log(`${e.name}: ${type}, ${e.stage}, confidence ${e.confidence}`); // (3)
  }
  for (const r of result.relations) {
    console.log(`${r.subjectId} --${r.predicate}--> ${r.objectId}: ${r.stage}, ${r.conformance}`);
  }
  const { modelProposedEntities, modelAcceptedEntities, modelRejectedUngrounded } = result.stats;
  const counts = { modelProposedEntities, modelAcceptedEntities, modelRejectedUngrounded };
  console.log(JSON.stringify(counts)); // (4)
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
