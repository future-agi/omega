// Migrate from CrewAI: a task `guardrail` with `guardrail_max_retries`. A proof checks the agent's
// answer, and a failed check's evidence goes back into the next attempt's prompt.
import { returnWithProof, runAgent, type Proof } from "@omega/core";

const writer = {
  name: "Blog writer",
  instructions: "Write the blog summary you are asked for.",
  model: "openai:gpt-4o-mini",
  tools: []
};

export const underFortyWords: Proof<string> = (text) => { // (1)
  const words = text.trim().split(/\s+/).length;
  return words <= 40
    ? { proven: true, evidence: `${words} words` }
    : { proven: false, evidence: `The summary has ${words} words; the limit is 40.` };
};

export async function main() {
  const task = "Summarize the release notes of version 2.4 for the blog.";
  const gated = await returnWithProof({
    produce: async ({ lastEvidence }) => { // (2)
      const input = lastEvidence === undefined ? task : `${task}\nFix this: ${lastEvidence}`;
      return (await runAgent(writer, input)).content as string;
    },
    proof: underFortyWords,
    maxAttempts: 3 // (3)
  });
  console.log(`proven=${gated.proven} after ${gated.attempts} attempt(s): ${gated.evidence}`);
  return gated;
}

if (process.argv[1] === import.meta.filename) await main();
