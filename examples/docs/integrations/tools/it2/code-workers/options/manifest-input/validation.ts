// The builders check their input and throw before anything runs. Each call below is refused, and
// the message names the field.
import {
  createOmegaCodeWorkerAdapterManifest,
  createOmegaCodeWorkerLanePolicy,
  createOmegaTerminalWorkerProfile
} from "@omega/code-worker-adapter";
import type { CreateOmegaCodeWorkerAdapterManifestInput } from "@omega/code-worker-adapter";

const manifest = createOmegaCodeWorkerAdapterManifest({ command: "my-coding-cli" });

const ATTEMPTS: Record<string, () => unknown> = {
  "empty command": () => createOmegaCodeWorkerAdapterManifest({ command: " " }),
  "no roles": () => createOmegaCodeWorkerAdapterManifest({ command: "my-coding-cli", roles: [] }),
  "unknown role": () =>
    createOmegaCodeWorkerAdapterManifest({
      command: "my-coding-cli",
      roles: ["architect"]
    } as unknown as CreateOmegaCodeWorkerAdapterManifestInput), // (1)
  "unknown capability": () =>
    createOmegaCodeWorkerAdapterManifest({
      command: "my-coding-cli",
      capabilityRefs: ["code-edit"]
    } as unknown as CreateOmegaCodeWorkerAdapterManifestInput),
  "negative timeout": () =>
    createOmegaCodeWorkerAdapterManifest({ command: "my-coding-cli", timeoutMs: -1 }),
  "zero lanes": () => createOmegaCodeWorkerLanePolicy(manifest, { maxConcurrentLanes: 0 }),
  "fractional patch limit": () =>
    createOmegaTerminalWorkerProfile({ command: "my-coding-cli", patchMaxFiles: 2.5 })
};

export async function main() {
  const lines: string[] = [];
  for (const [label, attempt] of Object.entries(ATTEMPTS)) {
    try {
      attempt();
      lines.push(`${label}: accepted`);
    } catch (error) {
      lines.push(`${label}: ${(error as Error).message}`);
    }
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
