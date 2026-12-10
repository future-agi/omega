// label, outputCapBytes, timeoutKillMs and artifactBaseDir: what the report is called, and the
// bounds the truncation, timeout and artifact cases run against.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalSandboxProvider, runSandboxConformance } from "@omega/core";

export async function main() {
  const baseDir = await mkdtemp(join(tmpdir(), "omega-conformance-"));
  const artifacts = await mkdtemp(join(tmpdir(), "omega-conformance-artifacts-"));
  try {
    const report = await runSandboxConformance(createLocalSandboxProvider({ baseDir }), {
      label: "local, tight limits", // (1)
      outputCapBytes: 256, // (2)
      timeoutKillMs: 500, // (3)
      artifactBaseDir: artifacts // (4)
    });
    const detail = (name: string) => report.cases.find((c) => c.name === name)?.detail;
    console.log(`provider: ${report.provider}`);
    console.log(`output-cap-truncation: ${detail("output-cap-truncation")}`);
    console.log(`timeout-kill: ${detail("timeout-kill")?.replace(/ via signal .*/, "")}`);
    return { report, artifacts };
  } finally {
    await rm(baseDir, { recursive: true, force: true });
    await rm(artifacts, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
