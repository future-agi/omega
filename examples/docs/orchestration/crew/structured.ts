// A task with `outputSchema` returns parsed JSON. An answer that fails the schema is retried, up to
// `maxRetries` more times, with the bad answer and the errors attached; then the kickoff fails.
import {
  CrewTaskError, agent, createOmega, createProviderFromModel, defineCrew
} from "@future-agi/omega-core";

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-6-luna")],
    agents: [agent({ id: "grader", name: "Grader", instructions: "Grade the essay.",
      model: "openai:gpt-6-luna" })]
  });
  const grade = {
    id: "grade",
    agent: "grader",
    description: "Grade this essay from 1 to 5: {essay}",
    expectedOutput: "A JSON object with a numeric score.",
    outputSchema: { // (1)
      type: "object",
      properties: { score: { type: "number" } },
      required: ["score"],
      additionalProperties: false
    },
    maxRetries: 1 // (2)
  };
  const graded = await defineCrew({ app, tasks: [grade] }).kickoff({ essay: "Tides are..." });

  const strict = defineCrew({ app, tasks: [{ ...grade, maxRetries: 0 }] });
  let failure = "";
  try {
    await strict.kickoff({ essay: "Tides are..." });
  } catch (error) {
    if (error instanceof CrewTaskError) failure = `${error.code}: ${error.message}`; // (3)
  }
  return { graded: graded.tasks[0], failure };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
