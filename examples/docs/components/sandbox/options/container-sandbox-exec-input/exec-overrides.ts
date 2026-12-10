// ContainerSandboxExecInput: one command in the container provider, with the two fields the
// container adds to SandboxExecInput. `network` opens the network for this command only;
// `extraRunArgs` is refused before the container CLI is called.
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContainerSandboxProvider, type ContainerSandboxExecInput } from "@omega/core";

export const COMMANDS: Record<string, ContainerSandboxExecInput> = {
  defaults: { command: "node", args: ["--version"] }, // (1)
  overrides: {
    command: "npm",
    args: ["ci"],
    cwd: "app", // (2)
    network: "bridge", // (3)
    env: { NODE_ENV: "production" },
    envPassthrough: ["NPM_TOKEN"], // (4)
    stdin: "" // (5)
  },
  extraRunArgs: { command: "node", extraRunArgs: ["--privileged"] } // (6)
};

export async function main(binaryPath = "docker") {
  const base = await realpath(await mkdtemp(join(tmpdir(), "omega-exec-")));
  const provider = createContainerSandboxProvider({
    binaryPath,
    baseDir: join(base, "workspaces"),
    image: "node:22-slim",
    memory: "1g",
    cpus: "2",
    pidsLimit: 128,
    user: "1000:1000"
  });
  const outcomes: Record<string, string> = {};
  try {
    const workspace = await provider.createWorkspace({ files: { "app/package.json": "{}" } });
    for (const [label, input] of Object.entries(COMMANDS)) {
      try {
        const result = await provider.exec(workspace, input);
        outcomes[label] = `exit ${result.exitCode}`;
      } catch (error) {
        outcomes[label] = (error as { code?: string }).code ?? (error as Error).message;
      }
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
  return outcomes;
}
