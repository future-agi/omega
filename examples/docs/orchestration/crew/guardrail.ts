// A task's `guardrail` checks each answer. A rejected answer is retried, up to `guardrailMaxRetries`
// more times, with the answer and the feedback attached; then the kickoff fails.
import {
  CrewTaskError, agent, createOmega, createProviderFromModel, defineCrew,
  type CrewGuardrailVerdict, type CrewTask
} from "@future-agi/omega-core";

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-6-luna")],
    agents: [agent({ id: "writer", name: "Writer", instructions: "Write plainly.",
      model: "openai:gpt-6-luna" })]
  });
  const headline: CrewTask = {
    id: "headline",
    agent: "writer",
    description: "Write a headline about {topic}.",
    expectedOutput: "One headline of at most six words.",
    guardrail: (output): CrewGuardrailVerdict => { // (1)
      const words = String(output).split(" ").length;
      return words <= 6
        ? { ok: true, output: { headline: String(output), words } } // (2)
        : { ok: false, feedback: `Use at most 6 words; this has ${words}.` };
    },
    guardrailMaxRetries: 1 // (3)
  };
  const written = await defineCrew({ app, tasks: [headline] }).kickoff({ topic: "tides" });

  const strict = defineCrew({ app, tasks: [{ ...headline, guardrailMaxRetries: 0 }] });
  let failure = "";
  try {
    await strict.kickoff({ topic: "tides" });
  } catch (error) {
    if (error instanceof CrewTaskError) failure = `${error.code}: ${error.message}`; // (4)
  }
  return { written: written.tasks[0], failure };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
