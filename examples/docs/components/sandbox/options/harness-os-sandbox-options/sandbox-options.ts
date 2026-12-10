// HarnessConfig.sandboxOptions (HarnessOsSandboxOptions): where the governed runtime creates each
// process's workspace, and the default timeout and output cap for the commands it runs there.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { defineHarness } from "@omega/core";

export async function main() {
  const rootDir = await mkdtemp(join(tmpdir(), "omega-harness-"));
  const baseDir = join(rootDir, "workspaces");
  const harness = await defineHarness({
    name: "sandbox-options",
    rootDir,
    sandbox: "local",
    sandboxOptions: { baseDir, defaultTimeoutMs: 1_000, maxOutputBytes: 64 } // (1)
  }).start();
  try {
    const probe = harness.defineAgentProcess({
      name: "probe",
      duty: "show the sandbox defaults",
      budget: { maxCostUsd: 0.1 },
      main: async (ctx) => {
        const node = (code: string) => ctx.exec({ command: "node", args: ["-e", code] });
        const loud = await node("console.log('x'.repeat(500))");
        const slow = await node("setTimeout(() => {}, 5000)");
        return {
          workspaceParent: basename(dirname(ctx.workspace.rootDir)),
          loud: { bytes: loud.stdout.length, truncated: loud.truncated },
          slow: { timedOut: slow.timedOut }
        };
      }
    });
    const run = await probe.start();
    console.log(JSON.stringify(run.value));
    return run.value;
  } finally {
    await harness.stop();
    await rm(rootDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
