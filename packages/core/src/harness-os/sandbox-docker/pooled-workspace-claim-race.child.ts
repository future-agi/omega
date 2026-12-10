/** Real racing actor for pooled-claim tests: it claims one shared neutral pool workspace after a start barrier. */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ownField } from "../../own-fields.js";
import { createPooledContainerSandboxProvider, isPooledClaimRefusal } from "./index.js";
import { hasSignal, readHandle, signalFile, waitFor, type AllocationFixture } from "./workspace-allocation.fixture.js";

const input: unknown = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
const f = ownField(input, "fixture") as AllocationFixture;
const label = ownField(input, "label") as string;
const plan = ownField(input, "plan") as { readonly poolScope: string; readonly tenant: string; readonly sandboxId: string };
const p = createPooledContainerSandboxProvider({ baseDir: f.baseDir, binaryPath: f.runtime, workspaceDeletion: { mode: "portable" } }, { pooledWorkspaceScope: plan.poolScope });
signalFile(f, `ready-${label}`);
await waitFor(() => hasSignal(f, "go"), "Race start barrier was never released.");
let result: { won: boolean; refusal: boolean };
try {
  await p.claimPooledWorkspace(readHandle(f), { ownershipScope: plan.tenant, sandboxId: plan.sandboxId });
  result = { won: true, refusal: false };
} catch (error) {
  result = { won: false, refusal: isPooledClaimRefusal(error) };
}
const temporary = path.join(f.scratch, `result-${label}.tmp`);
writeFileSync(temporary, JSON.stringify(result), { mode: 0o600 });
renameSync(temporary, path.join(f.scratch, `result-${label}.json`));
process.exit(0);
