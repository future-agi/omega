// Run the manifest and task from real-cli.ts end to end, with a stand-in in place of the real binary:
// the command line is the one the page shows, with only the command swapped for the stand-in. The task
// arrives as the last argument and only the named variable reaches the worker. Pass "claude" as the
// command to run the real CLI.
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CommandSubagentRunner, delegatedWorkerAdapterEnvironment, LocalSandbox } from "@omega/core";
import { createOmegaCodeWorkerAdapterSubagentProfile } from "@omega/code-worker-adapter";
import { claudeCodeManifest, TASK } from "./real-cli.ts";

export const STAND_IN = fileURLToPath(new URL("./fake-bin/claude", import.meta.url));

export async function main(command = STAND_IN, hostEnv: Record<string, string | undefined> = { ANTHROPIC_API_KEY: "placeholder", UPSTREAM_TOKEN: "placeholder" }) {
  const manifest = claudeCodeManifest(command); // (1)
  const env = delegatedWorkerAdapterEnvironment(manifest, hostEnv); // (2)
  const profile = createOmegaCodeWorkerAdapterSubagentProfile(manifest, { task: TASK, ...(env ? { env } : {}) });

  const repo = await mkdtemp(join(tmpdir(), "omega-real-cli-"));
  try {
    await writeFile(join(repo, "dates.test.ts"), "// a failing test\n");
    const result = await new CommandSubagentRunner().run({
      task: TASK,
      profile,
      sandbox: new LocalSandbox({ mode: "local", root: repo, inheritEnv: false }) // (3)
    });
    console.log(`status: ${result.status}, exit code ${result.exitCode}`);
    console.log(result.stdout.trim());
    console.log(`files now: ${(await readdir(repo)).sort().join(", ")}`);
    return { manifest, profile, result };
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
