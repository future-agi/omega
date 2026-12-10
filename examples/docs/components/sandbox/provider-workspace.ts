// A harness sandbox provider: create a workspace from a spec, then run a command in it and watch its
// output as it streams. The local provider is used here; the container provider takes the same calls.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createLocalSandboxProvider, type SandboxOutputChunk } from "@omega/core";

const APP = "console.log('built'); setTimeout(() => console.error('warning: slow disk'), 200)";

export async function main() {
  const baseDir = await mkdtemp(join(tmpdir(), "omega-provider-"));
  const provider = createLocalSandboxProvider({ baseDir });
  const workspace = await provider.createWorkspace({
    label: "build-42", // (1)
    prefix: "build-", // (2)
    files: { "src/app.js": APP } // (3)
  });
  try {
    const chunks: SandboxOutputChunk[] = [];
    const result = await provider.exec(
      workspace,
      { command: "node", args: ["src/app.js"] },
      (chunk) => chunks.push(chunk) // (4)
    );
    console.log(`workspace: ${workspace.label}, ${basename(workspace.rootDir).slice(0, 6)}...`);
    for (const chunk of chunks) console.log(`${chunk.stream}: ${chunk.data.trim()}`);
    console.log(`result: exit ${result.exitCode}, stdout ${JSON.stringify(result.stdout)}`);
    return { workspace, chunks, result };
  } finally {
    await provider.destroyWorkspace(workspace); // (5)
    await rm(baseDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
