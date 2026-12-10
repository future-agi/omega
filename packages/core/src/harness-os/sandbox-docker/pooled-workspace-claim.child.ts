/** Real crash actor for pooled-claim tests: it allocates one neutral pool workspace, then dies inside its claim. */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ownField } from "../../own-fields.js";
import { createPooledContainerSandboxProvider } from "./index.js";
import type { AllocationFixture } from "./workspace-allocation.fixture.js";
import type { ContainerWorkspaceAllocationCut } from "./types.js";

const input: unknown = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
const f = ownField(input, "fixture") as AllocationFixture;
const plan = ownField(input, "plan") as { readonly cut: ContainerWorkspaceAllocationCut; readonly poolScope: string; readonly tenant: string; readonly sandboxId: string };
let armed = false;
// The claim's first ledger write is its own event: "after-event-fsync" is before it is published,
// "after-event-directory-sync" is after it is durable and before the identity handoff.
const p = createPooledContainerSandboxProvider({
  baseDir: f.baseDir, binaryPath: f.runtime, workspaceDeletion: { mode: "portable" },
  workspaceAllocationCheckpoint: (cut: ContainerWorkspaceAllocationCut) => {
    if (armed && cut === plan.cut) process.kill(process.pid, "SIGKILL");
  }
}, { pooledWorkspaceScope: plan.poolScope });
const handle = await p.createAllocatedWorkspace({ allocationKey: "pool-neutral-crash", ownershipScope: plan.poolScope, approvedBaseDir: f.baseDir });
const temporary = path.join(f.scratch, "handle.tmp");
writeFileSync(temporary, JSON.stringify(handle), { mode: 0o600 });
renameSync(temporary, path.join(f.scratch, "handle.json"));
armed = true;
await p.claimPooledWorkspace(handle, { ownershipScope: plan.tenant, sandboxId: plan.sandboxId });
// Reaching here means the cut never fired: exit cleanly so the parent sees no SIGKILL.
process.exit(0);
