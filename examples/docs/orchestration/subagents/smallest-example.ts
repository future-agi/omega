// Subagents, smallest working example: run an outside program as a worker. A profile says how to
// launch it, the task goes to its stdin, and a sandbox decides what it can see.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CommandSubagentRunner,
  createShellSubagentProfile,
  InMemoryTraceSink,
  LocalSandbox
} from "@omega/core";
import { REVIEWER } from "./reviewer.ts";

export async function main() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-subagent-")));
  const profile = createShellSubagentProfile({
    id: "reviewer",
    name: "Code reviewer CLI",
    command: process.execPath, // (1)
    args: ["-e", REVIEWER],
    env: { REVIEW_STYLE: "terse" }, // (2)
    timeoutMs: 10_000
  });
  const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false }); // (3)
  const trace = new InMemoryTraceSink();

  const result = await new CommandSubagentRunner().run({
    task: "diff: add retry to upload() // TODO handle 429", // (4)
    profile,
    sandbox,
    trace,
    parent: { agentId: "lead" }
  });
  console.log(`status: ${result.status}, exit ${result.exitCode}`);
  console.log(result.stdout.trimEnd());
  console.log(`trace: ${trace.events.map((event) => event.kind).join(", ")}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
