import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ownField, regExpTest } from "../../own-fields.js";
import { supportsWorkspaceAllocationRecovery } from "../sandbox/types.js";
import type { ContainerWorkspaceAllocationCut } from "./types.js";
import {
  fixture, provider, options, launch, stopChild, cleanFixture, refused, ledgerPaths, reservedRoot, snapshot, baseInvariant,
  waitFor, hasSignal, signalFile, readHandle, childResult, type AllocationFixture, type RunningChild, type ChildPlan
} from "./workspace-allocation.fixture.js";

const fixtures: AllocationFixture[] = [];
const children: RunningChild[] = [];
function fresh(): AllocationFixture { const f = fixture(); fixtures.push(f); return f; }
function child(f: AllocationFixture, plan: ChildPlan, label?: string): RunningChild { const c = launch(f, plan, label); children.push(c); return c; }
afterEach(async () => {
  for (const c of children.splice(0)) await stopChild(c);
  for (const f of fixtures.splice(0)) cleanFixture(f);
});
const cuts: readonly ContainerWorkspaceAllocationCut[] = ["after-reserve", "after-mkdir", "after-created", "after-ownership-marker", "after-registered", "after-seed:0", "after-seed:1", "after-returned"];

async function settleAndRetire(f: AllocationFixture, expected: "absent" | "registered" | "returned", key = f.request.allocationKey): Promise<void> {
  const p = provider(f), request = { ...f.request, allocationKey: key };
  const rows = await p.listWorkspaceAllocations(options(f));
  expect(rows.length === 1 && rows[0]?.owner.state === "gone", "restart lists the positively dead creator").toBe(true);
  const outcome = await p.reconcileWorkspaceAllocation(request);
  expect(expected === "absent" ? outcome.state === "absent" : outcome.state === "allocated" && outcome.phase === expected, "reconcile implements the cut's table row").toBe(true);
  if (outcome.state === "allocated") await p.recoverWorkspaceCleanup(outcome.workspace, options(f));
  expect((await p.reconcileWorkspaceAllocation(request)).state === "absent", "reconciliation is terminal after cleanup").toBe(true);
  expect(await refused(() => p.createAllocatedWorkspace(request)), "a listed or settled allocation key never allocates again").toBe(true);
  const terminal = await p.listWorkspaceAllocations(options(f));
  expect(terminal.length === 1 && terminal[0]?.phase === "settled", "terminal nonreuse remains listed").toBe(true);
  expect(baseInvariant(f), "every base entry belongs to Core control or an exact reservation").toBe(true);
}

describe.skipIf(process.platform === "win32")("allocation recovery: real process cuts, identity, and nonreuse", () => {
  it.each(cuts)("A/D5: restart after %s", async (cut) => {
    const f = fresh();
    const crash = await child(f, { mode: "create", cut }).done;
    expect(crash.signal === "SIGKILL", "the checkpoint terminated a real creator process").toBe(true);
    expect(baseInvariant(f), "the cut leaves only ledger-named roots and Core controls").toBe(true);
    expect(!existsSync(path.join(f.scratch, "handle.json")), "the caller never received a handle before this crash").toBe(true);
    await settleAndRetire(f, cut === "after-returned" ? "returned" : ["after-reserve", "after-mkdir", "after-created"].includes(cut) ? "absent" : "registered");
  }, 60_000);

  it.each(cuts)("A: legacy create uses the same cut %s and permanently retains its Core key", async (cut) => {
    const f = fresh();
    expect((await child(f, { mode: "create", cut, legacy: true }).done).signal === "SIGKILL", "legacy entry point uses the real allocation checkpoint").toBe(true);
    const rows = await provider(f).listWorkspaceAllocations(options(f));
    const key = rows[0]?.allocationKey;
    expect(typeof key === "string" && regExpTest(/^core:[a-f0-9]{64}$/u, key), "Core minted a full entropy allocation key").toBe(true);
    await settleAndRetire(f, cut === "after-returned" ? "returned" : ["after-reserve", "after-mkdir", "after-created"].includes(cut) ? "absent" : "registered", key!);
  }, 60_000);

  it("D1: the directory fsync chain and reservation publication precede exclusive root mkdir", async () => {
    const f = fresh(), observed: ContainerWorkspaceAllocationCut[] = [];
    let beforeRoot = false;
    const p = provider(f, { workspaceAllocationCheckpoint: (cut) => {
      observed.push(cut);
      if (cut !== "after-mkdir") return;
      const required: ContainerWorkspaceAllocationCut[] = ["after-ownership-directory-sync", "after-ownership-parent-sync", "after-allocations-directory-sync", "after-allocations-parent-sync", "after-shard-directory-sync", "after-shard-parent-sync", "after-event-fsync", "after-event-directory-sync", "after-reserve"];
      beforeRoot = required.every((name) => observed.indexOf(name) >= 0 && observed.indexOf(name) < observed.indexOf("after-mkdir")) &&
        required.every((name, index) => index === 0 || observed.indexOf(required[index - 1]!) < observed.indexOf(name));
    } });
    expect(supportsWorkspaceAllocationRecovery(p), "the public allocator capability guard recognizes the provider").toBe(true);
    const workspace = await p.createAllocatedWorkspace(f.request);
    expect(beforeRoot, "all required directory and reservation durability barriers ran before the root effect").toBe(true);
    const { digest, shard } = ledgerPaths(f);
    const registered: unknown = JSON.parse(readFileSync(path.join(shard, `${digest}.3`), "utf8"));
    const control = path.join(f.baseDir, ".omega-container-workspace-ownership");
    const marker = readdirSync(control).find((name) => name.endsWith(".json"))!;
    const markerHash = createHash("sha256").update(readFileSync(path.join(control, marker))).digest("hex");
    expect(ownField(registered, "markerDigest") === markerHash, "registered records the exact initial marker byte digest").toBe(true);
    expect(baseInvariant(f), "normal creation has no unnamed workspace").toBe(true);
    await p.destroyWorkspace(workspace);
  });

  it("in-process in-flight reconcile refuses even through another provider", async () => {
    const f = fresh();
    let inFlightRefused = false;
    const other = provider(f);
    const p = provider(f, { workspaceAllocationCheckpoint: async (cut) => {
      if (cut === "after-mkdir") inFlightRefused = await refused(() => other.reconcileWorkspaceAllocation(f.request));
    } });
    const workspace = await p.createAllocatedWorkspace(f.request);
    expect(inFlightRefused, "process-wide serialization refuses an in-flight allocation").toBe(true);
    await p.destroyWorkspace(workspace);
  });

  it("checkpoint throws leave recoverable state instead of performing an unobserved rollback", async () => {
    const f = fresh();
    const p = provider(f, { workspaceAllocationCheckpoint: (cut) => { if (cut === "after-returned") throw new Error("checkpoint interruption"); } });
    expect(await refused(() => p.createAllocatedWorkspace(f.request)), "checkpoint failure aborted delivery").toBe(true);
    const outcome = await p.reconcileWorkspaceAllocation(f.request);
    expect(outcome.state === "allocated" && outcome.phase === "returned", "returned is producer progress, not caller receipt").toBe(true);
    if (outcome.state === "allocated") await p.recoverWorkspaceCleanup(outcome.workspace, options(f));
    expect((await p.reconcileWorkspaceAllocation(f.request)).state === "absent", "same-process recovery uses its canonical registry handle").toBe(true);
  });

  it("list returns every scoped live and terminal record, not workspace-looking directory names", async () => {
    const f = fresh(), p = provider(f);
    const a = await p.createAllocatedWorkspace(f.request);
    const b = await p.createAllocatedWorkspace({ ...f.request, allocationKey: "second-key" });
    const c = await p.createAllocatedWorkspace({ ...f.request, allocationKey: "other-key", ownershipScope: "other-scope" });
    const foreign = path.join(f.baseDir, "omega-csbx-foreign-sibling"); mkdirSync(foreign, { mode: 0o700 });
    writeFileSync(path.join(foreign, "keep"), "foreign fixture");
    const foreignBefore = snapshot(foreign);
    await p.destroyWorkspace(a);
    const rows = await p.listWorkspaceAllocations(options(f));
    expect(rows.length === 2 && rows.some((row) => row.workspaceId === a.id && row.phase === "settled") &&
      rows.some((row) => row.workspaceId === b.id && row.phase === "returned"), "listing includes all scoped records including settled keys").toBe(true);
    expect((await p.listWorkspaceAllocations({ ...options(f), ownershipScope: "other-scope" })).length === 1, "other scopes are separate ledger listings").toBe(true);
    await p.destroyWorkspace(b); await p.destroyWorkspace(c);
    expect(snapshot(foreign) === foreignBefore, "foreign workspace-looking sibling was never inferred as authority").toBe(true);
  });

  it("adoption can chain a prepared target without losing its logged predecessor", async () => {
    const f = fresh(), original = await provider(f).createAllocatedWorkspace(f.request);
    const first = provider(f), prepared = await first.prepareWorkspaceAdoption(original, options(f));
    const second = provider(f), next = await second.prepareWorkspaceAdoption(prepared, options(f));
    await second.commitWorkspaceAdoption(next, options(f));
    const outcome = await second.reconcileWorkspaceAllocation(f.request);
    expect(outcome.state === "allocated" && outcome.workspace.id === original.id, "chained epochs retain the same allocated identity").toBe(true);
    await second.destroyWorkspace(next);
    expect((await second.reconcileWorkspaceAllocation(f.request)).state === "absent", "chained adoption remains cleanup-recoverable").toBe(true);
  });

  it("cleanup of an uncommitted prepared handoff records its real trash epoch before removal", async () => {
    const f = fresh(), original = await provider(f).createAllocatedWorkspace(f.request);
    await provider(f).prepareWorkspaceAdoption(original, options(f));
    const recovery = provider(f); await recovery.recoverWorkspaceCleanup(original, options(f));
    expect((await recovery.reconcileWorkspaceAllocation(f.request)).state === "absent", "the retained source handle completes pending-target cleanup").toBe(true);
  });

  it("an interrupted final publication leaves destroy retryable with no second preparation", async () => {
    const f = fresh(); let fail = true, preparations = 0;
    const p = provider(f, { workspaceRemovalPreparation: async () => { preparations += 1; }, workspaceAllocationCheckpoint: (cut) => {
      if (cut === "after-final" && fail) { fail = false; throw new Error("final acknowledgement interrupted"); }
    } });
    const workspace = await p.createAllocatedWorkspace(f.request);
    expect(await refused(() => p.destroyWorkspace(workspace)), "the interrupted compaction acknowledgement is reported").toBe(true);
    await p.destroyWorkspace(workspace);
    expect(preparations === 1 && (await p.reconcileWorkspaceAllocation(f.request)).state === "absent", "retry recognizes proved physical removal without preparing twice").toBe(true);
  });

  it("C: unknown key is absent with no write; duplicate, scope mismatch, and wrong base have no effects", async () => {
    const f = fresh(), p = provider(f);
    const before = snapshot(f.baseDir);
    expect((await p.reconcileWorkspaceAllocation(f.request)).state === "absent", "an unknown key is positively absent").toBe(true);
    expect(snapshot(f.baseDir) === before, "unknown reconciliation wrote nothing").toBe(true);
    const workspace = await p.createAllocatedWorkspace(f.request);
    const live = snapshot(f.baseDir);
    expect(await refused(() => p.createAllocatedWorkspace(f.request)), "duplicate creation is refused").toBe(true);
    expect(await refused(() => p.reconcileWorkspaceAllocation({ ...f.request, approvedBaseDir: f.scratch })), "wrong approved base is refused").toBe(true);
    expect((await p.reconcileWorkspaceAllocation({ ...f.request, ownershipScope: "wrong-scope" })).state === "absent", "an unreserved scope-key digest is absent and cannot expose another scope's handle").toBe(true);
    expect(await refused(() => p.recoverWorkspaceCleanup(workspace, { ...options(f), ownershipScope: "wrong-scope" })), "wrong ownership scope cannot recover a handle").toBe(true);
    expect(snapshot(f.baseDir) === live, "all identity refusals preserve the base bytes and inodes").toBe(true);
    await p.destroyWorkspace(workspace);
    const terminal = snapshot(f.baseDir);
    expect(await refused(() => p.createAllocatedWorkspace(f.request)), "a compacted key cannot be reused").toBe(true);
    expect(snapshot(f.baseDir) === terminal, "settled-key refusal changes nothing").toBe(true);
  });

  it("C: planted bytes at after-mkdir refuse empty-only cleanup without even appending an owner", async () => {
    const f = fresh();
    expect((await child(f, { mode: "create", cut: "after-mkdir" }).done).signal === "SIGKILL", "creator stopped at the unrecorded inode cut").toBe(true);
    writeFileSync(path.join(reservedRoot(f), "foreign.txt"), "foreign fixture", { mode: 0o600 });
    const sibling = path.join(f.baseDir, "foreign-sibling"); mkdirSync(sibling, { mode: 0o700 });
    writeFileSync(path.join(sibling, "keep.txt"), "foreign fixture");
    const before = snapshot(f.baseDir);
    expect(await refused(() => provider(f).reconcileWorkspaceAllocation(f.request)), "non-empty unregistered root is refused").toBe(true);
    expect(snapshot(f.baseDir) === before, "refusal changed neither ledger, planted content, nor sibling").toBe(true);
  });

  it("C: a replaced created inode refuses without touching the replacement or its displaced original", async () => {
    const f = fresh();
    expect((await child(f, { mode: "create", cut: "after-created" }).done).signal === "SIGKILL", "creator recorded its original inode").toBe(true);
    const root = reservedRoot(f), displaced = path.join(f.scratch, "displaced-root");
    renameSync(root, displaced); mkdirSync(root, { mode: 0o700 });
    const before = snapshot(f.baseDir), original = lstatSync(displaced, { bigint: true }).ino;
    expect(await refused(() => provider(f).reconcileWorkspaceAllocation(f.request)), "replacement inode is refused").toBe(true);
    expect(snapshot(f.baseDir) === before && lstatSync(displaced, { bigint: true }).ino === original, "identity refusal has no filesystem or ledger effects").toBe(true);
  });

  it("C: exclusive mkdir never adopts or replaces an occupied reservation path", async () => {
    const f = fresh();
    let occupied = "";
    const p = provider(f, { workspaceAllocationCheckpoint: (cut) => {
      if (cut === "after-reserve") { occupied = reservedRoot(f); mkdirSync(occupied, { mode: 0o700 }); writeFileSync(path.join(occupied, "keep"), "foreign"); }
    } });
    expect(await refused(() => p.createAllocatedWorkspace(f.request)), "EEXIST refuses exclusive root creation").toBe(true);
    expect(existsSync(path.join(occupied, "keep")), "occupied root is neither replaced nor recursively removed").toBe(true);
    expect(await refused(() => p.reconcileWorkspaceAllocation(f.request)), "occupied non-empty root is not a cleanup claim").toBe(true);
  });

  it("marker-present root-absent reconciliation refuses without runtime proof; a persisted handle still completes cleanup", async () => {
    const f = fresh(), p = provider(f), workspace = await p.createAllocatedWorkspace(f.request);
    rmdirSync(workspace.rootDir);
    const before = snapshot(f.baseDir);
    expect(await refused(() => provider(f, { binaryPath: path.join(f.scratch, "unavailable-runtime") }).reconcileWorkspaceAllocation(f.request)), "root absence without runtime proof never settles").toBe(true);
    expect(snapshot(f.baseDir) === before, "marker-only reconcile refusal leaves authority untouched").toBe(true);
    await p.recoverWorkspaceCleanup(workspace, options(f));
    expect((await p.reconcileWorkspaceAllocation(f.request)).state === "absent", "persisted-handle cleanup retains the existing already-absent behavior").toBe(true);
  });

  it("registered marker missing while exact trash remains refuses without touching the detached inode", async () => {
    const f = fresh(), p = provider(f), workspace = await p.createAllocatedWorkspace(f.request);
    const inode = lstatSync(workspace.rootDir, { bigint: true }).ino;
    const suffix = createHash("sha256").update(workspace.providerId).digest("hex").slice(0, 32);
    const trash = path.join(f.baseDir, `.omega-csbx-trash-${suffix}`); mkdirSync(trash, { mode: 0o700 });
    const exact = path.join(trash, `${workspace.id}-${workspace.recoveryToken!}`); renameSync(workspace.rootDir, exact);
    const control = path.join(f.baseDir, ".omega-container-workspace-ownership");
    const marker = readdirSync(control).find((name) => name.endsWith(".json"))!; unlinkSync(path.join(control, marker));
    const before = snapshot(f.baseDir);
    expect(await refused(() => p.reconcileWorkspaceAllocation(f.request)), "missing marker cannot authorize present exact trash").toBe(true);
    expect(snapshot(f.baseDir) === before && lstatSync(exact, { bigint: true }).ino === inode, "trash refusal neither appends an owner nor removes the detached root").toBe(true);
  });

  it("registered marker missing while a root remains refuses; both paths absent can settle", async () => {
    const f = fresh();
    expect((await child(f, { mode: "create", cut: "after-registered" }).done).signal === "SIGKILL", "creator reached registration").toBe(true);
    const control = path.join(f.baseDir, ".omega-container-workspace-ownership");
    const marker = readdirSync(control).find((name) => name.endsWith(".json"));
    expect(marker !== undefined, "a genuine marker was published").toBe(true);
    unlinkSync(path.join(control, marker!));
    const before = snapshot(f.baseDir);
    expect(await refused(() => provider(f).reconcileWorkspaceAllocation(f.request)), "missing marker with present root is refused").toBe(true);
    expect(snapshot(f.baseDir) === before, "missing-marker refusal changes nothing").toBe(true);
    // This fixture has no seeded bytes at the registered cut. Remove only its empty root to model completed deletion.
    rmdirSync(reservedRoot(f));
    expect((await provider(f).reconcileWorkspaceAllocation(f.request)).state === "absent", "missing marker with both exact paths absent settles removed").toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("allocation ownership: live processes and exclusive takeover", () => {
  it("B3: reconcile while a real creator is paused refuses without any mutation", async () => {
    const f = fresh(), c = child(f, { mode: "create", cut: "after-mkdir", pause: true });
    await waitFor(() => hasSignal(f, "cut-child"));
    const before = snapshot(f.baseDir);
    expect(await refused(() => provider(f).reconcileWorkspaceAllocation(f.request)), "a live creator cannot be taken over").toBe(true);
    expect(snapshot(f.baseDir) === before, "live-owner refusal is read-only").toBe(true);
    await stopChild(c);
    await settleAndRetire(f, "absent");
  }, 60_000);

  it("B5/B6/G7: cleanup and adoption refuse a live owner before runtime or preparation; death permits handoff", async () => {
    const f = fresh(), c = child(f, { mode: "live" });
    await waitFor(() => hasSignal(f, "handle-ready"));
    const workspace = readHandle(f);
    let preparations = 0;
    const p = provider(f, { workspaceRemovalPreparation: async () => { preparations += 1; } });
    const before = snapshot(f.baseDir);
    expect(await refused(() => p.recoverWorkspaceCleanup(workspace, options(f))), "cross-process cleanup refuses a live owner").toBe(true);
    expect(await refused(() => p.prepareWorkspaceAdoption(workspace, options(f))), "cross-process adoption refuses a live owner").toBe(true);
    expect(preparations === 0 && !existsSync(f.calls) && snapshot(f.baseDir) === before, "live-owner refusal preceded every mutation and runtime call").toBe(true);
    await stopChild(c);
    const adopted = await p.prepareWorkspaceAdoption(workspace, options(f));
    await p.commitWorkspaceAdoption(adopted, options(f));
    const rows = await p.listWorkspaceAllocations(options(f));
    expect(rows[0]?.owner.gen === 1 && rows[0].owner.state === "this-instance", "adoption retained the positively acquired owner generation").toBe(true);
    await p.destroyWorkspace(adopted);
    expect(preparations === 1 && (await p.reconcileWorkspaceAllocation(f.request)).state === "absent", "only the owning process prepared and settled deletion").toBe(true);
  }, 60_000);

  it("B5: after owner death cleanup recovery takes over and settles without reactivation", async () => {
    const f = fresh(), c = child(f, { mode: "live" });
    await waitFor(() => hasSignal(f, "handle-ready"));
    const workspace = readHandle(f); await stopChild(c);
    const p = provider(f); await p.recoverWorkspaceCleanup(workspace, options(f));
    const rows = await p.listWorkspaceAllocations(options(f));
    expect(rows[0]?.phase === "settled" && rows[0].owner.gen === 1, "cleanup took over and left a terminal nonreuse fact").toBe(true);
  }, 60_000);

  it("B1: two real successors at the same tail yield one owner and a refusal naming that live owner", async () => {
    const f = fresh(); await child(f, { mode: "create", cut: "after-registered" }, "creator").done;
    const a = child(f, { mode: "race" }, "a"), b = child(f, { mode: "race" }, "b");
    await waitFor(() => hasSignal(f, "barrier-a") && hasSignal(f, "barrier-b"));
    signalFile(f, "release-a"); signalFile(f, "release-b");
    await waitFor(() => (hasSignal(f, "winner-a") && hasSignal(f, "result-b.json")) || (hasSignal(f, "winner-b") && hasSignal(f, "result-a.json")));
    const winner = hasSignal(f, "winner-a") ? "a" : "b", loser = winner === "a" ? "b" : "a";
    expect(childResult(f, loser).refused && childResult(f, loser).liveOwnerNamed, "loser re-read the collision and named the live owner").toBe(true);
    signalFile(f, `finish-${winner}`);
    await Promise.all([a.done, b.done]);
    expect(childResult(f, winner).allocated && childResult(f, winner).gen === 1, "exactly one gen-one owner completed reconciliation").toBe(true);
    const p = provider(f), outcome = await p.reconcileWorkspaceAllocation(f.request);
    expect(outcome.state === "allocated", "next restart can recover the winner's allocation").toBe(true);
    if (outcome.state === "allocated") await p.recoverWorkspaceCleanup(outcome.workspace, options(f));
  }, 90_000);

  it("B2: a winner killed after its owner append lets the other successor acquire the next generation", async () => {
    const f = fresh(); await child(f, { mode: "create", cut: "after-registered" }, "creator").done;
    const a = child(f, { mode: "mirror" }, "a"), b = child(f, { mode: "mirror" }, "b");
    await waitFor(() => hasSignal(f, "barrier-a") && hasSignal(f, "barrier-b"));
    signalFile(f, "release-a"); signalFile(f, "release-b");
    await waitFor(() => a.process.signalCode === "SIGKILL" || b.process.signalCode === "SIGKILL");
    const killed = a.process.signalCode === "SIGKILL" ? a : b, survivor = killed === a ? b : a;
    expect((await killed.done).signal === "SIGKILL", "first owner died after a durable owner append").toBe(true);
    signalFile(f, `retry-${survivor.label}`);
    await waitFor(() => hasSignal(f, `winner-${survivor.label}`));
    signalFile(f, `finish-${survivor.label}`); await survivor.done;
    const result = childResult(f, survivor.label);
    expect(result.allocated && result.gen === 2, "loser re-evaluated death and completed as gen two").toBe(true);
    const p = provider(f), outcome = await p.reconcileWorkspaceAllocation(f.request);
    if (outcome.state === "allocated") await p.recoverWorkspaceCleanup(outcome.workspace, options(f));
    expect((await p.reconcileWorkspaceAllocation(f.request)).state === "absent", "mirror schedule ends in settled cleanup").toBe(true);
  }, 90_000);
});
