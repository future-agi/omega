// Challenge 1 of the research-assistant tutorial: research a third part of the question,
// alternatives to SQLite, in the same superstep as the other two.
import { createOmega, createProviderFromModel } from "@future-agi/omega-core";
import { QUESTION, liveWeb, researchTools } from "../01-researcher.ts";
import { PARTS, researcher, researchWorkflow } from "../02-fan-out.ts";

export const MORE_PARTS: Readonly<Record<string, string>> = {
  ...PARTS,
  alternatives: "Which databases let several workers claim jobs at the same time?"
};

export async function main(model = "openai:gpt-6-luna", web = liveWeb()) {
  const tools = researchTools(web);
  const researchers = Object.entries(MORE_PARTS).map(([id, part]) =>
    researcher(id, part, model, tools)
  );
  const app = createOmega({ providers: [createProviderFromModel(model)], toolConcurrency: 4 });
  const run = await app.runWorkflow(researchWorkflow(researchers), QUESTION);
  for (const finding of run.output as string[]) console.log(finding);
  return run;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
