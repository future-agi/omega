// adversarialVerify: before a final answer is accepted, an independent verifier tries to refute it.
// A refuted answer goes back to the agent with the flaw, and the run continues.
import { createModelAdversarialVerifier, runAgent } from "@omega/core";

export async function main() {
  const verifier = createModelAdversarialVerifier({ // (1)
    generate: async (prompt) => {
      const skeptic = await runAgent(
        { name: "Skeptic", instructions: "Find what is wrong.", model: "openai:gpt-4o-mini" },
        prompt
      );
      return String(skeptic.content);
    }
  });
  const result = await runAgent(
    { name: "Calculator", instructions: "Reply with the number.", model: "openai:gpt-4o-mini" },
    "What is 17 * 23?",
    { adversarialVerify: { verifier, maxRetries: 1 } } // (2)
  );
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
