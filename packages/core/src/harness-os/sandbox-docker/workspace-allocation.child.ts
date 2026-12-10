/** Real crash actor for allocation tests. Private files carry handles; stdout/stderr never carry custody material. */
import { readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ownField } from "../../own-fields.js";
import { provider, options, ledgerPaths, signalFile, hasSignal, waitFor, type AllocationFixture, type ChildPlan } from "./workspace-allocation.fixture.js";
import type { ContainerSandboxProvider } from "./provider.js";
import type { ContainerWorkspaceAllocationCut } from "./types.js";

const input: unknown = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
const f = ownField(input, "fixture") as AllocationFixture;
const plan = ownField(input, "plan") as ChildPlan;
const label = String(ownField(input, "label"));
const mode = ownField(plan, "mode");
let armed = mode !== "compact";
let seen = 0;
let retrying = false;
function result(value: { allocated: boolean; refused: boolean; liveOwnerNamed: boolean; gen: number }): void {
  const temporary = path.join(f.scratch, `result-${label}.tmp`);
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, path.join(f.scratch, `result-${label}.json`));
}
function kill(): never { process.kill(process.pid, "SIGKILL"); throw new Error("SIGKILL did not terminate the crash actor."); }
function corrupt(): void {
  const kind = ownField(plan, "corrupt");
  if (kind === undefined) return;
  const { digest, shard } = ledgerPaths(f);
  if (kind === "temp") {
    const temporary = readdirSync(shard).find((name) => name.startsWith(`.${digest}.`) && name.endsWith(".tmp"));
    if (temporary === undefined) throw new Error("Crash temp was not present.");
    writeFileSync(path.join(shard, temporary), "garbled private temp", { mode: 0o600 });
  } else if (kind === "torn") {
    writeFileSync(path.join(shard, `${digest}.1`), "{", { mode: 0o600 });
  } else if (kind === "gap") {
    unlinkSync(path.join(shard, `${digest}.2`));
  } else if (kind === "owner") {
    // Negative corruption only: the public provider created the real reservation and root.
    writeFileSync(path.join(shard, `${digest}.3`), JSON.stringify({ protocol: "omega-container-workspace-allocation-event/v1", seq: 3, kind: "owner", gen: 9 }), { mode: 0o600 });
  } else if (kind === "final") {
    const file = path.join(shard, `${digest}.final`);
    const final: unknown = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...(final as object), ownerGen: 99 }), { mode: 0o600 });
  } else if (kind === "intermediate") {
    const file = path.join(shard, `${digest}.2`);
    const event: unknown = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...(event as object), inode: "1" }), { mode: 0o600 });
  } else if (kind === "beyond-final") {
    writeFileSync(path.join(shard, `${digest}.999`), "{}", { mode: 0o600 });
  } else if (kind === "after-settled") {
    writeFileSync(path.join(shard, `${digest}.6`), JSON.stringify({ protocol: "omega-container-workspace-allocation-event/v1", seq: 6, kind: "returned" }), { mode: 0o600 });
  }
}
const p: ContainerSandboxProvider = provider(f, {
  workspaceAllocationCheckpoint: async (cut: ContainerWorkspaceAllocationCut) => {
    if (mode === "race" || mode === "mirror") {
      if (cut === "before-owner-append") {
        signalFile(f, `barrier-${label}`);
        await waitFor(() => hasSignal(f, `release-${label}`));
      }
      if (cut === "after-owner-append") {
        const entries = await p.listWorkspaceAllocations(options(f));
        const gen = entries[0]?.owner.gen ?? -1;
        signalFile(f, `owner-${label}`);
        if (mode === "mirror" && gen === 1) kill();
        // Hold the winner live so the other process must report its live owner, not race terminal settlement.
        signalFile(f, `winner-${label}`);
        await waitFor(() => hasSignal(f, `finish-${label}`));
      }
      return;
    }
    if (!armed || cut !== ownField(plan, "cut")) return;
    seen += 1;
    if (seen !== (ownField(plan, "occurrence") ?? 1)) return;
    corrupt();
    signalFile(f, `cut-${label}`);
    if (ownField(plan, "pause") === true) await waitFor(() => hasSignal(f, `finish-${label}`));
    kill();
  }
});
try {
  if (mode === "race" || mode === "mirror") {
    for (;;) {
      try {
        const outcome = await p.reconcileWorkspaceAllocation(f.request);
        const entries = await p.listWorkspaceAllocations(options(f));
        result({ allocated: outcome.state === "allocated", refused: false, liveOwnerNamed: false, gen: entries[0]?.owner.gen ?? -1 });
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        result({ allocated: false, refused: true, liveOwnerNamed: message.includes("owner pid") && message.includes("live"), gen: -1 });
        if (mode !== "mirror" || retrying) break;
        signalFile(f, `retry-ready-${label}`);
        await waitFor(() => hasSignal(f, `retry-${label}`));
        retrying = true;
      }
    }
  } else if (mode === "reconcile") {
    const outcome = await p.reconcileWorkspaceAllocation(f.request);
    result({ allocated: outcome.state === "allocated", refused: false, liveOwnerNamed: false, gen: -1 });
  } else {
    const spec: { ownershipScope: string; files: Record<string, string> } = { ownershipScope: f.request.ownershipScope, files: mode === "rollback" ? { "../refused.txt": "refused" } : { "one.txt": "one", "two.txt": "two" } };
    const workspace = ownField(plan, "legacy") === true ? await p.createWorkspace(spec) : await p.createAllocatedWorkspace(f.request, spec);
    if (mode === "live") {
      writeFileSync(path.join(f.scratch, "handle.json"), JSON.stringify(workspace), { mode: 0o600 });
      signalFile(f, "handle-ready");
      await waitFor(() => hasSignal(f, "finish-live"));
      kill();
    }
    if (mode === "compact") {
      writeFileSync(path.join(f.scratch, "handle.json"), JSON.stringify(workspace), { mode: 0o600 });
      armed = true; await p.destroyWorkspace(workspace);
    }
    result({ allocated: true, refused: false, liveOwnerNamed: false, gen: 0 });
  }
} catch {
  // Do not serialize thrown errors, handles, records, or runtime output into failure reports.
  signalFile(f, `failed-${label}`);
  process.exitCode = 2;
}
