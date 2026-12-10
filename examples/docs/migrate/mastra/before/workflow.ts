// Before (Mastra 1.x): a one-step workflow (createStep, createWorkflow().then().commit(),
// createRun().start()), for "Workflows" on docs/public-docs/get-started/migrate/from-mastra.md.
// Written for that page, not copied. Not run by Omega's CI and not type-checked (tsconfig
// excludes before/). API checked on 2026-09-26 against https://mastra.ai/docs/workflows/overview

import { createStep, createWorkflow } from "@mastra/core/workflows";
import { z } from "zod";

const step1 = createStep({
  id: "step-1",
  inputSchema: z.object({ message: z.string() }),
  outputSchema: z.object({ output: z.string() }),
  execute: async ({ inputData }) => ({ output: inputData.message.toUpperCase() })
});

export const testWorkflow = createWorkflow({
  id: "test-workflow",
  inputSchema: z.object({ message: z.string() }),
  outputSchema: z.object({ output: z.string() })
})
  .then(step1)
  .commit();

export async function main() {
  const run = await testWorkflow.createRun();
  const result = await run.start({ inputData: { message: "hello" } });
  if (result.status === "success") {
    console.log(`${result.status}: ${JSON.stringify(result.result)}`);
  }
  return result;
}
