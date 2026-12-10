// Read a subagent session's outcome before you use its output, and give the profile what the
// program needs: its full path or a PATH that has it, the variables it reads, and enough time.
import { CommandSubagentRunner, createShellSubagentProfile, LocalSandbox } from "@omega/core";

export async function main(root: string) {
  const profile = createShellSubagentProfile({
    id: "reviewer",
    name: "Code reviewer CLI",
    command: process.execPath, // (1)
    args: ["-e", "process.stdin.pipe(process.stdout)"],
    env: { REVIEW_STYLE: "terse" }, // (2)
    timeoutMs: 5 * 60_000 // (3)
  });
  const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false });
  const result = await new CommandSubagentRunner().run({
    task: "Review: add retry to upload()",
    profile,
    sandbox,
    parent: { agentId: "lead" }
  });
  if (result.status !== "succeeded") {
    const why = result.stderr.trim();
    throw new Error(`reviewer ${result.status} (exit ${result.exitCode}): ${why}`); // (4)
  }
  return result.stdout;
}
