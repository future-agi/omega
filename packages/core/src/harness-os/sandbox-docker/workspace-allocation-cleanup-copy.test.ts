import { createHash } from "node:crypto";
import { existsSync, lstatSync, renameSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { ownField } from "../../own-fields.js";
import {
  fixture, provider, launch, stopChild, cleanFixture, snapshot, signalFile, hasSignal, waitFor,
  type AllocationFixture, type RunningChild, type ChildPlan
} from "./workspace-allocation.fixture.js";
import { deadline, success } from "./removal-preparation.fixture.js";

const fixtures: AllocationFixture[] = [], children: RunningChild[] = [];
function fresh(): AllocationFixture { const f = fixture(); fixtures.push(f); return f; }
afterEach(async () => {
  for (const child of children.splice(0)) await stopChild(child);
  for (const f of fixtures.splice(0)) cleanFixture(f);
});

/** Include the existing parent's own identity, permissions and mutation times, but not read-induced atime. */
function parentSnapshot(directory: string): string {
  const info = lstatSync(directory, { bigint: true });
  return createHash("sha256").update(snapshot(directory))
    .update([info.dev, info.ino, info.mode, info.uid, info.gid, info.mtimeNs, info.ctimeNs].join(":"))
    .digest("hex");
}
async function fixedRefusal(operation: () => Promise<unknown>, forbidden: readonly string[]): Promise<boolean> {
  try { await deadline(operation()); return false; }
  catch (error) {
    if (!(error instanceof Error)) return false;
    const projections = [String(error), JSON.stringify(error), JSON.stringify(error, Object.getOwnPropertyNames(error)), inspect(error, { showHidden: true })];
    return ownField(error, "code") === "unsafe_destroy" &&
      ownField(error, "message") === "Workspace allocation cleanup refused." &&
      ownField(error, "stack") === "ContainerSandboxError: Workspace allocation cleanup refused." &&
      !("cause" in error) && !Object.hasOwn(error, "errors") &&
      projections.every((value) => forbidden.every((secret) => !value.includes(secret)));
  }
}

// Real public-provider child and descriptor I/O; the runtime CLI remains simulated, not daemon qualification.
describe.skipIf(process.platform !== "linux")("allocation cleanup while verifier target I/O is admitted", () => {
  it.each(["drain", "copy-error"] as const)("keeps the open target read-only until release (%s)", async (ending) => {
    const f = fresh();
    const child = launch(f, { mode: ending === "drain" ? "create" : "rollback" }, "copy", new URL("./workspace-allocation-cleanup-copy.child.ts", import.meta.url));
    children.push(child);
    try {
      await waitFor(() => hasSignal(f, "copy-target-open"));
      await waitFor(() => hasSignal(f, "copy-refusal-proved"));
      expect(hasSignal(f, "copy-refusal-proved") && child.process.exitCode === null,
        "the live copy actor proved fixed refusals with its target descriptor open and all custody state unchanged").toBe(true);
    } finally { signalFile(f, "release-copy"); }
    const exit = await child.done;
    expect(exit.code === 0 && exit.signal === null && hasSignal(f, "copy-cleaned"),
      "copy completion or failure releases admission before cleanup and terminal absence").toBe(true);
  }, 60_000);
});

describe.skipIf(process.platform === "win32")("allocation cleanup never provisions its capability", () => {
  it.each(["empty-key", "wrong-base", "valid-key"] as const)("refuses an absent configured base without parent mutation (%s)", async (shape) => {
    const f = fresh(), baseDir = path.join(f.scratch, "missing-parent", "missing-base");
    const p = provider(f, { baseDir });
    const request = {
      allocationKey: shape === "empty-key" ? "" : f.request.allocationKey,
      ownershipScope: f.request.ownershipScope,
      approvedBaseDir: shape === "wrong-base" ? f.baseDir : baseDir
    };
    const before = parentSnapshot(f.scratch);
    expect(!existsSync(path.dirname(baseDir)), "the configured base and its immediate parent begin absent").toBe(true);
    expect(await fixedRefusal(() => p.cleanupWorkspaceAllocation(request), [f.scratch, baseDir]),
      "malformed, mismatched and unavailable-base cleanup requests expose only the fixed refusal").toBe(true);
    expect(!existsSync(baseDir) && !existsSync(path.dirname(baseDir)) && parentSnapshot(f.scratch) === before,
      "cleanup creates no parents or base and changes no existing entry or parent permission").toBe(true);
  }, 60_000);

  it("does not recreate a disappeared cached base or change the retained allocation", async () => {
    const f = fresh(), p = provider(f);
    const workspace = await success(() => p.createAllocatedWorkspace(f.request, { files: { "one.txt": "fixture" } }));
    // Rename retains the original inode and debt, so replacement cannot accidentally reuse the old inode.
    renameSync(f.baseDir, path.join(f.scratch, "retained-base"));
    const before = parentSnapshot(f.scratch);
    expect(!existsSync(f.baseDir), "the provider's previously verified base is now absent").toBe(true);
    expect(await fixedRefusal(() => p.cleanupWorkspaceAllocation(f.request), [f.scratch, workspace.id, workspace.recoveryToken!]),
      "a cached capability cannot authorize replacement of its missing base").toBe(true);
    expect(!existsSync(f.baseDir) && parentSnapshot(f.scratch) === before,
      "revalidation leaves the base absent and the retained allocation and parent unchanged").toBe(true);
  }, 60_000);

  it("revalidation stays non-provisioning when the base disappears during cleanup", async () => {
    const f = fresh();
    let moved = false, before = "";
    const p = provider(f, { workspaceAllocationCheckpoint: (cut) => {
      if (cut !== "before-cleanup-preparation" || moved) return;
      moved = true;
      renameSync(f.baseDir, path.join(f.scratch, "retained-base"));
      before = parentSnapshot(f.scratch);
    } });
    const workspace = await success(() => p.createAllocatedWorkspace(f.request, { files: { "one.txt": "fixture" } }));
    expect(await fixedRefusal(() => p.cleanupWorkspaceAllocation(f.request), [f.scratch, workspace.id, workspace.recoveryToken!]),
      "a later capability recheck also emits only the fixed refusal").toBe(true);
    expect(moved && !existsSync(f.baseDir) && parentSnapshot(f.scratch) === before,
      "late revalidation does not provision a replacement or mutate the retained original debt").toBe(true);
  }, 60_000);
});

// These scenarios run in separate real processes, using only the public provider and real filesystem.
// The runtime remains the existing simulated CLI; this is not daemon qualification.

type CapabilityRegressionPlan = ChildPlan & {
  readonly capabilityCase: "overlap" | "revalidation" | "preparation-move" | "reach";
  readonly creation?: "workspace" | "allocated";
  readonly cache?: "fresh" | "cached";
  readonly order?: "cleanup-first" | "creation-first";
};
async function capabilityActorProved(plan: CapabilityRegressionPlan): Promise<boolean> {
  const f = fresh();
  const child = launch(f, plan, "capability", new URL("./workspace-allocation-cleanup-copy.child.ts", import.meta.url));
  children.push(child);
  const exit = await child.done;
  return ownField(exit, "code") === 0 && ownField(exit, "signal") === null && hasSignal(f, "capability-proved");
}

describe.skipIf(process.platform === "win32")("cleanup capability mode isolation", () => {
  it.each([
    ["workspace", "cleanup-first"], ["workspace", "creation-first"],
    ["allocated", "cleanup-first"], ["allocated", "creation-first"]
  ] as const)("T4 isolates same-turn cold cleanup from ordinary creation (%s, %s)", async (creation, order) => {
    expect(await capabilityActorProved({ mode: "race", capabilityCase: "overlap", creation, order }),
      "cold cleanup gives only the fixed refusal while ordinary creation provisions and succeeds in either call order").toBe(true);
  }, 60_000);

  it.each(["workspace", "allocated"] as const)("T5 preserves ordinary disappeared-base revalidation (%s)", async (creation) => {
    expect(await capabilityActorProved({ mode: "race", capabilityCase: "revalidation", creation }),
      "ordinary revalidation still provisions then refuses the changed identity, without inheriting cleanup-only policy").toBe(true);
  }, 60_000);
});


describe.skipIf(process.platform === "win32")("cleanup preparation keeps its explicit capability", () => {
  it.each(["fresh", "cached"] as const)("T6 refuses base disappearance after target binding without provisioning (%s)", async (cache) => {
    expect(await capabilityActorProved({ mode: "race", capabilityCase: "preparation-move", cache }),
      "bound preparation retains reentrancy protection and the branded owner checks leave the parent and retained debt unchanged").toBe(true);
  }, 60_000);

  it.each(["fresh", "cached"] as const)("T6 reach records no provisioning resolution during full cleanup (%s)", async (cache) => {
    expect(await capabilityActorProved({ mode: "race", capabilityCase: "reach", cache }),
      "successful prepared root and marker removal uses only existing-mode resolutions and leaves the ordinary cache unchanged").toBe(true);
  }, 60_000);
});
