// DefineAgentOptions: `output`. agent() appends the structured-output contract to the instructions
// and records the schema in the spec's metadata; app.runJson validates the reply against it.
import { agent, jsonObjectOutput } from "@omega/core";

export function main() {
  const classifier = agent({
    name: "Ticket classifier",
    instructions: "Classify the support ticket.",
    output: jsonObjectOutput({
      category: { type: "string", enum: ["billing", "bug", "other"] } // (1)
    })
  });
  return classifier.spec;
}

if (process.argv[1] === import.meta.filename) main();
