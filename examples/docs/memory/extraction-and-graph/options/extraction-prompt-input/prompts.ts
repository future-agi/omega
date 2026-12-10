// ExtractionPromptInput and the three pass inputs: what each model call is shown. The builders are
// pure, so the same input always gives the same prompt. This prints the relation pass's prompt.
import {
  buildCandidatePrompt,
  buildExtractionPrompt,
  buildRelationPrompt,
  buildTypingPrompt
} from "@omega/memory";
import { trials } from "../../trials-ontology.ts";

const text = "ZX-4410 requires the placebo group.";

export async function main() {
  const prompts = {
    singleShot: buildExtractionPrompt({
      text,
      ontology: trials,
      known: ["ZX-4410"],
      maxEntities: 3
    }),
    candidates: buildCandidatePrompt({ text, ontology: trials, known: ["ZX-4410"] }, 3), // (1)
    typing: buildTypingPrompt({
      text,
      ontology: trials,
      untyped: [{ name: "placebo group", kind: "noun_phrase" }] // (2)
    }),
    relations: buildRelationPrompt({
      text,
      ontology: trials,
      entities: [{ name: "ZX-4410", typeId: "compound" }, { name: "placebo group" }] // (3)
    })
  };
  console.log(prompts.relations);
  return prompts;
}

if (process.argv[1] === import.meta.filename) await main();
