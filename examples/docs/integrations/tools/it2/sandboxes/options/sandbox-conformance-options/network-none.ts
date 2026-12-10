// supportsNetworkNone: adds the case that expects an outbound request to fail inside the sandbox.
// No container runs here: stubNetwork stands in for a sandbox's network by turning wget and curl
// into `false` (the request fails) or `true` (it succeeds), so nothing leaves the machine.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalSandboxProvider, runSandboxConformance } from "@omega/core";
import type { SandboxProvider } from "@omega/core";

/** A stand-in network: every wget or curl becomes `false` (no network) or `true` (network open). */
export function stubNetwork(inner: SandboxProvider, open: boolean): SandboxProvider {
  const to = open ? "true" : "false";
  const stub = (word: string) => word.replace(/\b(wget|curl)\b/g, to); // (1)
  return {
    kind: open ? "network-open" : "network-none",
    createWorkspace: (spec) => inner.createWorkspace(spec),
    exec: (workspace, input, onOutput) => {
      const args = input.args?.map(stub) ?? [];
      return inner.exec(workspace, { ...input, command: stub(input.command), args }, onOutput);
    },
    collectArtifacts: (workspace, patterns, artifactFs, options) =>
      inner.collectArtifacts(workspace, patterns, artifactFs, options),
    destroyWorkspace: (workspace) => inner.destroyWorkspace(workspace)
  };
}

export async function main() {
  const baseDir = await mkdtemp(join(tmpdir(), "omega-conformance-"));
  const local = createLocalSandboxProvider({ baseDir });
  try {
    const plain = await runSandboxConformance(local, { label: "local", timeoutKillMs: 1_000 });
    const lines = [`local, flag not set: ${plain.cases.length} cases, none of them network`]; // (2)
    for (const provider of [stubNetwork(local, false), stubNetwork(local, true)]) {
      const report = await runSandboxConformance(provider, {
        label: provider.kind,
        timeoutKillMs: 1_000,
        supportsNetworkNone: true // (3)
      });
      const network = report.cases.find((c) => c.name === "network-none-blocks-outbound")!;
      lines.push(`${report.provider}: ${network.ok ? "pass" : "FAIL"}, ${network.detail}`); // (4)
    }
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
