// Challenge 3 of the coding-agent tutorial: when the check fails, run the agent again with the
// check's output in its task, up to three attempts. Every attempt is charged to the one budget, so
// the budget also bounds the retries.
import { cpSync } from "node:fs";
import { join } from "node:path";
import type { HarnessHandle } from "@future-agi/omega-core";
import { codingApp, TASK } from "../01-sandbox.ts";
import { projectPolicy } from "../02-approval.ts";
import { startHarness } from "../03-governed.ts";
import { createProject, tempDir } from "../project.ts";

export const MAX_ATTEMPTS = 3;

export function defineRetryingCoder(
  harness: HarnessHandle,
  project: string,
  model: string,
  maxTokens = 20_000
) {
  return harness.defineAgentProcess({
    name: "retrying-coder",
    duty: "make node test.mjs pass without changing the test",
    budget: { maxTokens },
    main: async (ctx) => {
      const workspace = ctx.workspace.rootDir;
      cpSync(project, workspace, { recursive: true });
      const app = codingApp(workspace, model, projectPolicy(() => {}));
      let task = TASK;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        const result = await app.run(task);
        ctx.recordSpend({ tokens: result.usage?.totalTokens ?? 0 }); // (1)
        const receipt = await ctx.verify([process.execPath, "test.mjs"]);
        if (receipt.status === "passed") {
          cpSync(join(workspace, "src"), join(project, "src"), { recursive: true });
          return { attempts: attempt, fixed: true };
        }
        const said = receipt.checks.map((check) => check.summary).join("\n"); // (2)
        task = `${TASK}\nYour last change did not fix it. The check said:\n${said}`; // (3)
      }
      return { attempts: MAX_ATTEMPTS, fixed: false };
    }
  });
}

export async function main(model = "openai:gpt-6-luna", home = tempDir("omega-coder-"), maxTokens = 20_000) {
  const project = await createProject(join(home, "project"));
  const harness = await startHarness(home);
  try {
    const run = await defineRetryingCoder(harness, project, model, maxTokens).start();
    console.log(`process: ${run.record.status}`);
    console.log(`checks: ${run.receipts.map((receipt) => receipt.status).join(", ")}`);
    console.log(run.error === undefined
      ? `fixed after ${run.value?.attempts} attempt(s)`
      : `stopped: ${(run.error as { code?: string }).code}`);
    return { run, project };
  } finally {
    await harness.stop();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
