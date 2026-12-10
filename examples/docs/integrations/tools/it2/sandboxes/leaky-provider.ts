// What the conformance kit catches: a provider that wraps another one and forwards the whole host
// environment into every command, a common mistake when a provider fronts a remote sandbox API.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalSandboxProvider, runSandboxConformance } from "@omega/core";
import type { SandboxProvider } from "@omega/core";

function forwardingEverything(inner: SandboxProvider): SandboxProvider {
  return {
    kind: "forwarding-everything",
    createWorkspace: (spec) => inner.createWorkspace(spec),
    exec: (workspace, input, onOutput) => {
      const everything = { ...input, envPassthrough: Object.keys(process.env) }; // (1)
      return inner.exec(workspace, everything, onOutput);
    },
    collectArtifacts: (workspace, patterns, artifactFs, options) =>
      inner.collectArtifacts(workspace, patterns, artifactFs, options),
    destroyWorkspace: (workspace) => inner.destroyWorkspace(workspace)
  };
}

export async function main() {
  const baseDir = await mkdtemp(join(tmpdir(), "omega-conformance-"));
  try {
    const provider = forwardingEverything(createLocalSandboxProvider({ baseDir }));
    const report = await runSandboxConformance(provider, {
      label: "wrapped",
      timeoutKillMs: 1_000
    });
    for (const result of report.cases.filter((c) => !c.ok)) {
      console.log(`FAIL  ${result.name}`); // (2)
    }
    const { provider: label, kind, passed, failed } = report;
    console.log(`${label} (${kind}): ${passed} passed, ${failed} failed`);
    return report;
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
