// Components "Verification": spread repeated attempts across different readings of an ambiguous
// task. The readings come from a model's reply (here, already parsed); each attempt gets exactly
// one, chosen by its index, and a build constraint that tells the worker to commit to it.
import {
  bindConstraintPrompt,
  buildInterpretationExtractionPrompt,
  interpretationsFromEnumeration,
  selectInterpretation
} from "@omega/core";

export const TASK = "Export the users table as a CSV sorted by signup date.";

export async function main() {
  const ask = buildInterpretationExtractionPrompt(TASK); // (1)
  const reply = { // (2)
    ambiguity: "sort order",
    interpretations: ["Sort oldest signup first.", "Sort newest signup first."]
  };
  const readings = interpretationsFromEnumeration(reply.ambiguity, reply.interpretations);
  const lines = [`asked for readings in ${ask.length} message; got ${readings.length}`];
  for (const trialIndex of [0, 1, 2]) {
    const reading = selectInterpretation({ interpretations: readings, trialIndex }); // (3)
    const constraint = bindConstraintPrompt(reading); // (4)
    const bound = constraint.includes(reading.directive) ? "bound to the prompt" : "not bound";
    lines.push(`attempt ${trialIndex}: ${reading.directive} (${bound})`);
  }
  const none = interpretationsFromEnumeration("none", []);
  lines.push(`unambiguous task: ${none.length} readings, so nothing is bound`);
  for (const line of lines) console.log(line);
  return { lines, readings };
}

if (process.argv[1] === import.meta.filename) await main();
