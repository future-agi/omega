// CollectArtifactsOptions and SandboxVerificationWorkspaceOptions on the container provider. Both
// work on the host copy of the workspace, so neither starts a container.
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createArtifactFs, createContainerSandboxProvider } from "@omega/core";

export async function main() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "omega-artifacts-")));
  const provider = createContainerSandboxProvider({ baseDir: join(base, "workspaces") });
  const store = createArtifactFs({ root: join(base, "artifacts") });
  const lines: string[] = [];
  try {
    const workspace = await provider.createWorkspace({
      files: { "out/a.txt": "a", "out/b.txt": "b", "out/c.txt": "c", "out/run.log": "log" }
    });
    const all = await provider.collectArtifacts(workspace, ["out/*.txt"], store);
    const two = await provider.collectArtifacts(workspace, ["out/*.txt"], store, { maxFiles: 2 }); // (1)
    lines.push(`collected: ${all.length} without maxFiles, ${two.length} with maxFiles 2`);

    const cancel = new AbortController();
    cancel.abort(new Error("verification cancelled by the operator"));
    const attempt = await provider
      .beginIsolatedVerificationAttempt(workspace, { signal: cancel.signal }) // (2)
      .then(() => "started", (error: Error) => error.message);
    lines.push(`verification attempt: ${attempt}`);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
