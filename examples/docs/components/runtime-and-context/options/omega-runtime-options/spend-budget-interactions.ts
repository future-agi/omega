// spendBudget in its default "block" mode refuses a run whose model calls it cannot see: dualProcess
// executors always, and verifier or context-manager calls unless the provider is budgeted.
import { createModelAdversarialVerifier, runAgent, type RunAgentOptions } from "@omega/core";

export async function main() {
  const agent = { name: "Desk", instructions: "Answer the customer.", model: "openai:gpt-4o-mini" };
  const verifier = createModelAdversarialVerifier({ generate: async () => "VERDICT: CORRECT" });
  const cases: Record<string, RunAgentOptions> = {
    "block + dualProcess": {
      spendBudget: { maxRunTokens: 50_000 }, // (1)
      dualProcess: {
        deriveSignal: () => ({ novelty: 0.1, risk: "low" }),
        fast: () => ({ content: "It ships today." }),
        slow: () => ({ content: "A specialist will check." })
      }
    },
    "block + adversarialVerify": {
      spendBudget: { maxRunTokens: 50_000 },
      adversarialVerify: { verifier } // (2)
    },
    "warn + dualProcess": {
      spendBudget: { maxRunTokens: 50_000, mode: "warn" }, // (3)
      dualProcess: {
        deriveSignal: () => ({ novelty: 0.1, risk: "low" }),
        fast: () => ({ content: "It ships today." }),
        slow: () => ({ content: "A specialist will check." })
      }
    }
  };
  const lines: string[] = [];
  for (const [label, options] of Object.entries(cases)) {
    try {
      const result = await runAgent(agent, "Where is my order?", options);
      lines.push(`${label}: answered "${result.content}"`);
    } catch (error) {
      lines.push(`${label}: ${(error as Error).name}`);
    }
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
