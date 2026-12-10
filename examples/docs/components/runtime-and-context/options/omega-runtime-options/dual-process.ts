// dualProcess: route each model call to a fast or a slow executor from a signal you derive. The
// executors return the model response; the agent's own provider is not called.
import { runAgent, type ModelResponse } from "@omega/core";

export async function main() {
  const answeredBy: string[] = [];
  const answer = (path: string, content: string): ModelResponse => {
    answeredBy.push(path);
    return { content };
  };
  const desk = { name: "Desk", instructions: "Answer the customer.", model: "openai:gpt-4o-mini" };
  for (const question of ["Where is my order?", "Can you refund a gift card bought abroad?"]) {
    await runAgent(desk, question, {
      dualProcess: {
        deriveSignal: (messages) => ({ // (1)
          novelty: JSON.stringify(messages.at(-1)?.content).includes("refund") ? 0.9 : 0.1,
          risk: "low"
        }),
        fast: () => answer("fast", "It ships today."), // (2)
        slow: () => answer("slow", "A specialist will review the refund.") // (3)
      }
    });
  }
  console.log(`answered by: ${answeredBy.join(", ")}`);
  return answeredBy;
}

if (process.argv[1] === import.meta.filename) await main();
