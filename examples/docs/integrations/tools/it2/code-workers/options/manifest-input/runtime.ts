// envVarRefs, cwd and timeoutMs: which host variables the worker may see, where it starts, and how
// long it may run. A sandbox that does not inherit the environment keeps every other variable out.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CommandSubagentRunner,
  LocalSandbox,
  delegatedWorkerAdapterEnvironment
} from "@omega/core";
import {
  createOmegaCodeWorkerAdapterManifest,
  createOmegaCodeWorkerAdapterSubagentProfile
} from "@omega/code-worker-adapter";

const WORKER = fileURLToPath(new URL("./report-worker.sh", import.meta.url));

export async function main(hostEnv: Record<string, string | undefined> = process.env) {
  const repo = await mkdtemp(join(tmpdir(), "omega-runtime-"));
  await mkdir(join(repo, "service"));
  const sandbox = new LocalSandbox({ mode: "local", root: repo, inheritEnv: false });
  const runner = new CommandSubagentRunner();
  try {
    const manifest = createOmegaCodeWorkerAdapterManifest({
      command: "/bin/sh",
      args: [WORKER],
      envVarRefs: ["DEPLOY_REGION"], // (1)
      cwd: "service", // (2)
      timeoutMs: 10_000
    });
    const env = delegatedWorkerAdapterEnvironment(manifest, hostEnv); // (3)
    const profile = createOmegaCodeWorkerAdapterSubagentProfile(manifest, env ? { env } : {});
    const done = await runner.run({ task: "Report", profile, sandbox });

    const slow = createOmegaCodeWorkerAdapterManifest({
      command: "/bin/sh",
      args: [WORKER, "--sleep"],
      timeoutMs: 500 // (4)
    });
    const stuck = await runner.run({
      task: "Report",
      profile: createOmegaCodeWorkerAdapterSubagentProfile(slow),
      sandbox
    });

    const lines = [...done.stdout.trim().split("\n").slice(2), `slow worker: ${stuck.status}`];
    for (const line of lines) console.log(line);
    return { env, done, stuck, lines };
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
