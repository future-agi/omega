// Prove a sandbox backend keeps the contract: the conformance kit runs real workspaces and commands
// against a provider and reports each case. Here it checks the local provider; the same call
// checks a container provider or one you wrote.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalSandboxProvider, runSandboxConformance } from "@omega/core";

export async function main() {
  const baseDir = await mkdtemp(join(tmpdir(), "omega-conformance-"));
  try {
    const provider = createLocalSandboxProvider({ baseDir }); // (1)
    const report = await runSandboxConformance(provider, {
      label: "local",
      timeoutKillMs: 1_000 // (2)
    });
    for (const result of report.cases) {
      console.log(`${result.ok ? "pass" : "FAIL"}  ${result.name}`); // (3)
    }
    const { provider: label, kind, passed, failed } = report;
    console.log(`${label} (${kind}): ${passed} passed, ${failed} failed`);
    return report;
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
