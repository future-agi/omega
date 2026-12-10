// SandboxWorkspaceSpec: the fields of provider.createWorkspace(spec). `ownershipScope` records who
// owns the workspace, so a provider started after a restart adopts the saved handle only for that owner.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { SandboxError, createLocalSandboxProvider, supportsWorkspaceAdoption } from "@omega/core";

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-spec-"));
  const tenantBase = join(root, "tenant-a");
  const before = createLocalSandboxProvider();
  const workspace = await before.createWorkspace({
    baseDir: tenantBase, // (1)
    prefix: "ticket-",
    label: "ticket-7",
    files: { "notes.md": "Refund approved." },
    ownershipScope: "tenant-a" // (2)
  });
  const saved = JSON.parse(JSON.stringify(workspace)); // (3)

  const after = createLocalSandboxProvider(); // (4)
  if (!supportsWorkspaceAdoption(after)) throw new Error("this provider cannot adopt workspaces");
  const approvedBaseDir = tenantBase;
  let refusal = "adopted";
  try {
    await after.adoptWorkspace(saved, { approvedBaseDir, ownershipScope: "tenant-b" }); // (5)
  } catch (error) {
    if (!(error instanceof SandboxError)) throw error;
    refusal = error.code;
  }
  const adopted = await after.adoptWorkspace(saved, { approvedBaseDir, ownershipScope: "tenant-a" });
  try {
    const notes = await after.exec(adopted, { command: "cat", args: ["notes.md"] });
    console.log(`created:  ${workspace.label}, ${basename(workspace.rootDir).slice(0, 7)}..., in ${basename(tenantBase)}/`);
    console.log(`tenant-b: ${refusal}`);
    console.log(`tenant-a: adopted, notes.md says ${JSON.stringify(notes.stdout)}`);
    return { workspace, refusal, adopted, notes };
  } finally {
    await after.destroyWorkspace(adopted);
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
