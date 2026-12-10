// ContainerSandboxOptions: `baseDir` and `workspaceDeletion`. The provider proves its authority to
// delete workspaces when it creates the first one, before it calls the container runtime.
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createContainerSandboxProvider, type ContainerSandboxProviderConfig } from "@omega/core";

export async function main() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "omega-ws-"))); // (1)
  const shared = join(root, "shared");
  await mkdir(shared);
  await chmod(shared, 0o755);
  const configs: Record<string, ContainerSandboxProviderConfig> = {
    "portable, new base": { baseDir: join(root, "workspaces") }, // (2)
    "portable, shared base": { baseDir: shared, workspaceDeletion: { mode: "portable" } }, // (3)
    "dedicated-uid, uid 0": {
      baseDir: root,
      workspaceDeletion: {
        mode: "dedicated-uid",
        expectedUid: 0, // (4)
        deploymentMarkerPath: "/etc/omega/workspace-deletion.json"
      }
    },
    "dedicated-uid, marker in base": {
      baseDir: root,
      workspaceDeletion: {
        mode: "dedicated-uid",
        expectedUid: process.getuid?.() ?? 1000,
        deploymentMarkerPath: join(root, "marker.json") // (5)
      }
    }
  };
  const results: Record<string, string> = {};
  try {
    for (const [label, config] of Object.entries(configs)) {
      try {
        const workspace = await createContainerSandboxProvider(config).createWorkspace(); // (6)
        results[label] = `created in ${relative(root, dirname(workspace.rootDir))}/`;
      } catch (error) {
        results[label] = (error as Error).message;
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const [label, outcome] of Object.entries(results)) console.log(`${label}: ${outcome}`);
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
