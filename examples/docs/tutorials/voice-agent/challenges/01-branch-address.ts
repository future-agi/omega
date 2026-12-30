// Challenge 1 of the voice agent tutorial: give the agent a second tool, so callers can also ask
// where a branch is. The voice turn does not change: only the agent does.
import { runAgent, tool } from "@future-agi/omega-core";
import { branchHours, branchLine } from "../branch-desk.ts";

const ADDRESSES = { mission: "2 Mission Street", soma: "90 Folsom Street" } as const;

export const branchAddress = tool({
  name: "branch_address",
  description: "The street address of one branch.",
  inputSchema: { branch: { type: "string", enum: ["mission", "soma"] } },
  annotations: { readOnly: true },
  execute: ({ branch }: { branch: keyof typeof ADDRESSES }) => ({
    branch,
    address: ADDRESSES[branch]
  })
});

export async function main(question = "Where is the Soma branch?") {
  const result = await runAgent(
    {
      ...branchLine,
      instructions: `${branchLine.instructions} Call branch_address when asked where a branch is.`,
      tools: [branchHours, branchAddress]
    },
    question,
    { maxTurns: 1 }
  );
  console.log(`answer: ${result.content}`);
  return result;
}
