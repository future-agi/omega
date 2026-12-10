// Run a coding CLI as a worker: describe it with a manifest, turn the manifest into a subagent
// profile, and run one task in a sandbox rooted at the repository. The CLI here is a stand-in shell
// script; pass your coding CLI's command and arguments instead.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CommandSubagentRunner, LocalSandbox } from "@omega/core";
import {
  createOmegaCodeWorkerAdapterManifest,
  createOmegaCodeWorkerAdapterSubagentProfile
} from "@omega/code-worker-adapter";

const STAND_IN = fileURLToPath(new URL("./typo-worker.sh", import.meta.url));

export async function main(command = "/bin/sh", args: string[] = [STAND_IN]) {
  const manifest = createOmegaCodeWorkerAdapterManifest({
    name: "Typo fixer",
    command, // (1)
    args,
    capabilityRefs: ["code_edit", "shell"],
    timeoutMs: 60_000
  });
  const profile = createOmegaCodeWorkerAdapterSubagentProfile(manifest); // (2)

  const repo = await mkdtemp(join(tmpdir(), "omega-worker-"));
  try {
    await writeFile(join(repo, "greet.sh"), 'echo "Helo, $1"\n');
    const result = await new CommandSubagentRunner().run({
      task: "Fix the typo in greet.sh.", // (3)
      profile,
      sandbox: new LocalSandbox({ mode: "local", root: repo, inheritEnv: false }) // (4)
    });
    console.log(`status: ${result.status}, exit code ${result.exitCode}`);
    console.log(result.stdout.trim());
    console.log(`greet.sh now: ${(await readFile(join(repo, "greet.sh"), "utf8")).trim()}`);
    return { manifest, profile, result };
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
