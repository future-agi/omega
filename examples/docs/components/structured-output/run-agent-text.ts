// Only runJson validates. runAgent and app.run show the model the same contract, but return the
// reply as text, checked or not.
import { runAgent, jsonObjectOutput } from "@omega/core";

export async function main() {
  const result = await runAgent(
    {
      name: "Triage",
      instructions: "Classify the ticket.",
      model: "openai:gpt-4o-mini",
      output: jsonObjectOutput({ category: { type: "string", enum: ["billing", "bug", "other"] } })
    },
    "The export button does nothing."
  );
  return result.content;
}

if (process.argv[1] === import.meta.filename) await main();
