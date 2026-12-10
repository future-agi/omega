// How-to "Supervise CLI coding agents": run a coding-agent CLI as a supervised worker in a
// checkout, keep your environment away from it, stop a task that runs too long, and compare a
// rerun with a baseline before you trust it.
import { join } from "node:path";
import {
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  compareSubagentSessionReplays,
  createShellSubagentProfile,
  createSubagentSessionReplay,
  type SubagentSessionRecord
} from "@omega/core";
import { CODING_AGENT, demoCheckout } from "./coding-agent.ts";

// Step 1: say how to launch the agent.
export const coder = createShellSubagentProfile({
  id: "coder",
  name: "Coding agent",
  command: process.execPath, // (1)
  args: ["-e", CODING_AGENT],
  env: { CODER_STYLE: "minimal-diff" }, // (2)
  timeoutMs: 120_000
});

// Step 2: a workspace that runs it in the checkout and passes none of your environment.
export const workspace = (checkout: string) =>
  new LocalSandbox({ mode: "local", root: checkout, inheritEnv: false }); // (1)

// Step 3: run tasks as sessions in a store; a task may set its own time limit.
export type CodingTask = { readonly task: string; readonly timeoutMs?: number };

export async function runTasks(checkout: string, tasks: readonly CodingTask[]) {
  const store = new FileSubagentSessionStore(join(checkout, ".omega", "coder-sessions.json"));
  const supervisor = new SubagentSupervisor({ store }); // (1)
  try {
    const sandbox = workspace(checkout);
    const started = [];
    for (const task of tasks) {
      started.push(await supervisor.start({ ...task, profile: coder, sandbox }));
    }
    return await Promise.all(started.map((session) => supervisor.wait(session.id))); // (2)
  } finally {
    supervisor.dispose();
  }
}

// Step 4: compare a rerun with the baseline, with a tolerance for timing noise.
export function compareRuns(baseline: SubagentSessionRecord, candidate: SubagentSessionRecord) {
  return compareSubagentSessionReplays(
    createSubagentSessionReplay(baseline),
    createSubagentSessionReplay(candidate),
    { maxDurationRegressionMs: 5_000 } // (1)
  );
}

export async function main() {
  const rename = { task: "rename formatPrice to formatAmount in price.js" };
  const rewrite = { task: "rewrite the upload module", timeoutMs: 1_000 };
  const [done, runaway] = await runTasks(demoCheckout(), [rename, rewrite]);
  const [rerun] = await runTasks(demoCheckout(), [rename]);
  console.log(`rename: ${done!.status}; rewrite: ${runaway!.status}`);
  console.log(done!.result?.stdout.trimEnd());
  const comparison = compareRuns(done!, rerun!);
  console.log(`rerun vs baseline: passed=${comparison.passed} regressed=${comparison.regressed}`);
  return { done: done!, runaway: runaway!, rerun: rerun!, comparison };
}

if (process.argv[1] === import.meta.filename) await main();
