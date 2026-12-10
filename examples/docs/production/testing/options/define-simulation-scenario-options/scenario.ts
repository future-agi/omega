// DefineSimulationScenarioOptions: a scripted conversation with a persona. The turns run in order in
// one session; the agent's session memory is what lets the second turn see the first.
import { agent, createOmega, createProviderFromModel } from "@omega/core";

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Support desk",
        instructions: "Answer billing questions in one sentence.",
        model: "openai:gpt-4o-mini",
        memory: "session" // (1)
      })
    ]
  });

  const result = await app.simulate({
    name: "Charged twice", // (2)
    persona: {
      id: "frustrated-customer", // (3)
      name: "Frustrated customer",
      traits: ["impatient"],
      goals: ["Get the duplicate charge refunded"]
    },
    judges: [
      { id: "no-run-failure", kind: "trace.excludes", params: { kinds: ["run.failed"] } } // (4)
    ],
    turns: [
      {
        id: "complaint",
        input: "I was charged twice for order A-100.",
        expectedOutputContains: "refund" // (5)
      },
      {
        id: "follow-up",
        input: "How long does the refund take?",
        expectedOutputContains: ["A-100", "5 business days"]
      }
    ]
  });
  for (const turn of result.turnResults) {
    console.log(`${turn.passed ? "PASS" : "FAIL"}  ${turn.id}: ${String(turn.output.content)}`);
  }
  return { result, app };
}

if (process.argv[1] === import.meta.filename) await main();
