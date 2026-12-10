/** Cleanup crash actor. Only fixed signals leave the process; no handles or caught errors are serialized. */
import { readFileSync } from "node:fs";
import { ownField } from "../../own-fields.js";
import {
  provider, options, signalFile, hasSignal, waitFor, type AllocationFixture, type ChildPlan
} from "./workspace-allocation.fixture.js";
import { supportsWorkspaceAllocationCleanup } from "../sandbox/types.js";

async function main(): Promise<void> {
  const input: unknown = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
  const f = ownField(input, "fixture") as AllocationFixture;
  const plan = ownField(input, "plan") as ChildPlan;
  const label = String(ownField(input, "label"));
  const request = ownField(f, "request");
  if (request === undefined) throw new Error("Cleanup actor request is unavailable.");
  let seen = 0;
  const p = provider(f, { workspaceAllocationCheckpoint: async (cut) => {
    if (cut !== ownField(plan, "cut")) return;
    seen += 1;
    if (seen !== (ownField(plan, "occurrence") ?? 1)) return;
    signalFile(f, `cut-${label}`);
    if (ownField(plan, "pause") === true) await waitFor(() => hasSignal(f, `finish-${label}`));
    process.kill(process.pid, "SIGKILL");
    throw new Error("Cleanup crash actor did not terminate.");
  } });
  if (!supportsWorkspaceAllocationCleanup(p)) throw new Error("Cleanup capability is unavailable.");
  if (ownField(plan, "mode") === "compact" || ownField(plan, "mode") === "live") {
    // Real public handoff, deliberately not caller-committed. Cleanup must retain its target epoch.
    const creator = provider(f), original = await creator.createAllocatedWorkspace(request, { files: { "one.txt": "one", "two.txt": "two" } });
    await provider(f).prepareWorkspaceAdoption(original, options(f));
    if (ownField(plan, "mode") === "live") {
      signalFile(f, "handoff-ready");
      await waitFor(() => hasSignal(f, "finish-handoff"));
      process.kill(process.pid, "SIGKILL");
      throw new Error("Handoff seed actor did not terminate.");
    }
  }
  const outcome = await p.cleanupWorkspaceAllocation(request);
  if (outcome.state !== "absent" || Object.keys(outcome).sort().join(",") !== "allocationKey,state") {
    throw new Error("Cleanup actor received an invalid outcome.");
  }
  signalFile(f, `done-${label}`);
}

void main().catch(() => { process.exitCode = 2; });
