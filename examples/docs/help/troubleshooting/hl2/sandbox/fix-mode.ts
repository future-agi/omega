// Fix for createSandbox refusing a policy: use a mode that exists, and give a docker policy both
// the image to run and the host directory to mount.
import { createSandbox, type SandboxPolicy } from "@omega/core";

export function policies(root: string): Record<"local" | "docker", SandboxPolicy> {
  return {
    local: { mode: "local", root, inheritEnv: false }, // (1)
    docker: { mode: "docker", image: "node:22-bookworm-slim", root, network: "none" } // (2)
  };
}

export async function main(root: string) {
  const sandbox = createSandbox(policies(root).local);
  const result = await sandbox.run({ command: "node", args: ["--version"] });
  return { mode: sandbox.mode, exitCode: result.exitCode };
}
