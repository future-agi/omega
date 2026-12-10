// taskDelivery and taskArgFlag: how the task reaches the worker. The profile puts it on the command
// line for "args"; for "args" and "none", pass stdin: "" so the runner does not also send it.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CommandSubagentRunner, LocalSandbox } from "@omega/core";
import {
  createOmegaCodeWorkerAdapterManifest,
  createOmegaCodeWorkerAdapterSubagentProfile
} from "@omega/code-worker-adapter";

const WORKER = fileURLToPath(new URL("./report-worker.sh", import.meta.url));
const TASK = "Fix the flaky test";

export async function main() {
  const repo = await mkdtemp(join(tmpdir(), "omega-delivery-"));
  const sandbox = new LocalSandbox({ mode: "local", root: repo, inheritEnv: false });
  const lines: string[] = [];
  try {
    for (const taskDelivery of ["stdin", "args", "none"] as const) {
      const manifest = createOmegaCodeWorkerAdapterManifest({
        command: "/bin/sh",
        args: [WORKER],
        taskDelivery, // (1)
        ...(taskDelivery === "args" ? { taskArgFlag: "--task" } : {}) // (2)
      });
      const profile = createOmegaCodeWorkerAdapterSubagentProfile(manifest, { task: TASK }); // (3)
      const result = await new CommandSubagentRunner().run({
        task: TASK,
        profile,
        sandbox,
        ...(taskDelivery === "stdin" ? {} : { stdin: "" }) // (4)
      });
      const [args, stdin] = result.stdout.split("\n");
      lines.push(`${taskDelivery}: ${args}; ${stdin}`);
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
