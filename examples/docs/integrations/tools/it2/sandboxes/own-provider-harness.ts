// The directory provider from own-provider.ts, plugged into the governed runtime: defineHarness
// creates each process's workspace through it and runs the process's commands through its exec.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { defineHarness } from "@omega/core";
import { createDirectorySandboxProvider } from "./own-provider.ts";

export async function main() {
  const rootDir = await mkdtemp(join(tmpdir(), "omega-own-harness-"));
  const baseDir = await mkdtemp(join(tmpdir(), "omega-own-workspaces-"));
  const harness = await defineHarness({
    name: "own-backend",
    rootDir,
    sandbox: createDirectorySandboxProvider(baseDir) // (1)
  }).start();
  try {
    const builder = harness.defineAgentProcess({
      name: "builder",
      main: async (ctx) => {
        const made = await ctx.exec({ command: "sh", args: ["-c", "echo built > out.txt && pwd -P"] }); // (2)
        const workspace = basename(ctx.workspace.rootDir);
        return {
          workspace,
          ranInWorkspace: basename(made.stdout.trim()) === workspace,
          exitCode: made.exitCode,
          outTxt: (await readFile(join(baseDir, workspace, "out.txt"), "utf8")).trim() // (3)
        };
      }
    });
    const run = await builder.start();
    if (run.value === undefined) throw new Error("the builder process returned no value");
    const { workspace, ranInWorkspace, exitCode, outTxt } = run.value;
    const lines = [
      `workspace made by the provider: ${workspace.startsWith("ws-")}`,
      `command ran in it: ${ranInWorkspace}, exit code ${exitCode}, out.txt says "${outTxt}"`
    ];
    for (const line of lines) console.log(line);
    return { ...run.value, lines };
  } finally {
    await harness.stop();
    await rm(rootDir, { recursive: true, force: true });
    await rm(baseDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
