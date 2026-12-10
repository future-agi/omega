// Migrate from the OpenAI Agents SDK, "After (Omega)": the SDK quickstart's homework desk. A triage
// agent hands the question to a history or a math tutor, and the history tutor has one tool.
import { agent, createOmega, createProviderFromModel, tool } from "@omega/core";

export async function main() {
  const model = "openai:gpt-4o-mini";
  const historyFunFact = tool({
    name: "history_fun_fact",
    description: "Give a fun fact about a historical event.",
    inputSchema: {}, // (1)
    execute: () => "Sharks are older than trees."
  });

  const historyTutor = agent({
    id: "history-tutor", // (2)
    name: "History Tutor",
    instructions: "You provide assistance with historical queries. Explain events clearly.",
    model,
    tools: [historyFunFact]
  });
  const mathTutor = agent({
    id: "math-tutor",
    name: "Math Tutor",
    instructions: "You provide help with math problems. Explain your reasoning at each step.",
    model,
    tools: []
  });
  const triage = agent({
    id: "triage",
    name: "Triage Agent",
    instructions: "You determine which agent to use based on the user's homework question.",
    model,
    tools: [],
    handoffs: ["history-tutor", "math-tutor"] // (3)
  });

  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [triage, historyTutor, mathTutor]
  });
  const question = "Why did the Roman Empire fall?";
  const result = await app.run("triage", question, { maxHandoffs: 1 }); // (4)
  console.log(`route: ${(result.metadata?.handoffChain as string[]).join(" -> ")}`);
  console.log(`answer: ${result.content}`); // (5)
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
