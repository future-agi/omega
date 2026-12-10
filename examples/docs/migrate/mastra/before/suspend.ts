// Before (Mastra 1.x): a step that suspends until it is resumed with approval, for "Suspend and
// resume" on docs/public-docs/get-started/migrate/from-mastra.md. Written for that page, not
// copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against https://mastra.ai/docs/workflows/suspend-and-resume and
// https://mastra.ai/docs/memory/overview (LibSQLStore)

import { Mastra } from "@mastra/core";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import { LibSQLStore } from "@mastra/libsql";
import { z } from "zod";

const step1 = createStep({
  id: "step-1",
  inputSchema: z.object({ userEmail: z.string() }),
  outputSchema: z.object({ output: z.string() }),
  resumeSchema: z.object({ approved: z.boolean() }),
  execute: async ({ inputData, resumeData, suspend }) => {
    if (!resumeData?.approved) return await suspend({});
    return { output: `Email sent to ${inputData.userEmail}` };
  }
});

const testWorkflow = createWorkflow({
  id: "test-workflow",
  inputSchema: z.object({ userEmail: z.string() }),
  outputSchema: z.object({ output: z.string() })
})
  .then(step1)
  .commit();

export const mastra = new Mastra({
  workflows: { testWorkflow },
  storage: new LibSQLStore({ id: "mastra-storage", url: ":memory:" })
});

export async function main() {
  const run = await mastra.getWorkflow("testWorkflow").createRun();
  const parked = await run.start({ inputData: { userEmail: "alex@example.com" } });
  if (parked.status !== "suspended") return parked;

  const result = await run.resume({ step: parked.suspended[0], resumeData: { approved: true } });
  if (result.status === "success") {
    console.log(`${parked.status} -> ${result.status}: ${JSON.stringify(result.result)}`);
  }
  return result;
}
