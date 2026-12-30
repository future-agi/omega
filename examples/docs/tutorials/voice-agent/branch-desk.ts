// Voice agent tutorial, step 1: the agent, in text. A voice turn only wraps it, so its tool and its
// instructions are settled here, before any audio is involved.
import { runAgent, tool, type OmegaAppRunOptions } from "@future-agi/omega-core";
import { providerFromModel } from "./model.ts";

const HOURS = {
  mission: { opens: "09:00", closes: "18:00" },
  soma: { opens: "10:00", closes: "20:00" }
} as const;
type Branch = keyof typeof HOURS;

export const branchHours = tool({
  name: "branch_hours",
  description: "Today's opening hours for one branch.",
  inputSchema: { branch: { type: "string", enum: ["mission", "soma"] } },
  annotations: { readOnly: true },
  execute: ({ branch }: { branch: Branch }) => ({ branch, ...HOURS[branch] })
});

export const branchLine = {
  id: "branch-line",
  name: "Branch line",
  instructions:
    "You answer phone calls for a bank. Call branch_hours for any question about opening times. " +
    "Answer in one short sentence with no markdown, because it is read aloud.", // (1)
  model: "openai:gpt-6-luna",
  tools: [branchHours]
};

type AnswerOptions = Pick<OmegaAppRunOptions, "signal" | "onModelStreamEvent"> & {
  readonly model?: string;
};

export async function answer(question: string, { model, ...run }: AnswerOptions = {}) {
  return runAgent({ ...branchLine, model: model ?? branchLine.model }, question, {
    maxTurns: 1, // (2)
    providerFromModel, // (3)
    run
  });
}

export async function main(question = "What time does the Mission branch close today?") {
  const result = await answer(question);
  for (const call of result.toolResults) {
    console.log(`tool ${call.name} -> ${JSON.stringify(call.content)}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
