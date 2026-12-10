// SandboxPolicy.mode: which sandbox createSandbox builds. The runtime calls createSandbox with the
// agent's `sandbox` policy when no sandboxFactory is given.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSandbox, type SandboxPolicy } from "@omega/core";

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-modes-"));
  const policies: [string, SandboxPolicy | undefined][] = [
    ["no policy", undefined],
    ["none", { mode: "none" }],
    ["local", { mode: "local", root }],
    ["docker, no image", { mode: "docker", root }],
    ["remote, no provider", { mode: "remote" }]
  ];
  const lines: string[] = [];
  try {
    for (const [label, policy] of policies) {
      let line: string;
      try {
        const sandbox = createSandbox(policy); // (1)
        const ls = await sandbox.run({ command: "ls" }).then(
          (result) => `ran ls, exit ${result.exitCode}`,
          (error: Error) => `run refused: ${error.message}` // (2)
        );
        line = `${label}: ${sandbox.mode} sandbox, ${ls}`;
      } catch (error) {
        line = `${label}: createSandbox threw: ${(error as Error).message}`; // (3)
      }
      lines.push(line);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
