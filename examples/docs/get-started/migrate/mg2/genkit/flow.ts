// Migrate from Genkit: `ai.defineFlow`. The flows guide's menuSuggestionFlow as a workflow: an input
// step, an agent step that writes the suggestion, and an output step that shapes the result.
import {
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep
} from "@omega/core";

export const menuSuggestionFlow = defineWorkflow({
  name: "menuSuggestionFlow",
  steps: [
    inputStep(), // (1)
    agentStep(
      "suggest",
      {
        id: "chef",
        name: "Chef",
        instructions: "Reply with the name of one menu item and nothing else.",
        model: "google:gemini-3.5-flash",
        tools: []
      },
      { input: "Invent a menu item for a {{input.theme}} themed restaurant." } // (2)
    ),
    outputStep("final", { input: { menuItem: "{{nodes.suggest.content}}" } }) // (3)
  ]
});

export async function main() {
  const app = createOmega({ providers: [createProviderFromModel("google:gemini-3.5-flash")] });
  const run = await app.runWorkflow(menuSuggestionFlow, { theme: "pirate" }); // (4)
  console.log(`${run.status}: ${JSON.stringify(run.output)}`);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
