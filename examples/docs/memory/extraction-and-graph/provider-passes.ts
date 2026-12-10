// The model passes on a ModelProvider you already have. The adapter sends each prompt as one
// tool-free call and hands the reply text to the cascade, which checks it like any other.
import { extractMemoryCascade, modelCascadePassesFromProvider, type ModelProvider } from "@omega/core";
import { trials } from "./trials-ontology.ts";

export async function main(provider: ModelProvider) {
  const passes = modelCascadePassesFromProvider(provider); // (1)
  const text = "Patients in the placebo group received ZX-4410 twice daily, the steering board reported.";
  const result = await extractMemoryCascade(text, { ontology: trials, passes });
  return result.stats; // (2)
}
