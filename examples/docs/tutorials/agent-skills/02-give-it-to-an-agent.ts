// Tutorial "Give an agent skills, and keep only the ones that help", step 2: give the skill to an
// analyst agent. The agent names the skill, and the skill's body joins its system message.
import {
  agent,
  createProviderFromModel,
  runAgent,
  SkillRegistry,
  tool,
  type ModelProvider,
  type OmegaAgentTool,
  type RunOutput
} from "@future-agi/omega-core";
import { readSkill, SALES_ANALYTICS } from "./01-read-the-skill.ts";
import { createShop, readRows } from "./shop.ts";

export function runSql(db: string) {
  return tool({
    name: "run_sql",
    description: "Run one read-only SQLite query on the shop database and return the rows. " +
      "Table: orders(id, customer, total_cents, status, placed_on).",
    inputSchema: { sql: "string" },
    annotations: { readOnly: true, risk: "low" },
    execute: ({ sql }: { sql: string }) => ({ rows: readRows(db, sql) }) // (1)
  });
}

export function analyst(model: string, skills: string[], tools: OmegaAgentTool[]) {
  return agent({
    id: "analyst",
    name: "Analyst",
    instructions: "You answer questions about the shop's data. Query it with run_sql, then " +
      "answer in one sentence with the figure.",
    model,
    tools, // (2)
    skills // (3)
  });
}

/** Print each query the model ran, what it returned, and the answer. */
export function printRun(result: RunOutput) {
  for (const call of result.messages.flatMap((message) => message.toolCalls ?? [])) {
    const outcome = result.toolResults.find((toolResult) => toolResult.id === call.id);
    for (const line of String(call.arguments.sql).split("\n")) console.log(`  ${line}`);
    console.log(`  -> ${outcome?.ok ? JSON.stringify(outcome.content) : outcome?.error}`);
  }
  console.log(`answer: ${result.content}`);
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  db = createShop()
) {
  const { skill } = await readSkill(SALES_ANALYTICS);
  const skills = new SkillRegistry().register(skill); // (1)
  const result = await runAgent(
    analyst(provider.id, [skill.name], [runSql(db)]),
    "What was our revenue in March 2026?",
    { providers: [provider], skills } // (2)
  );
  printRun(result);
  return result;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
