import { createHash } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ownField, regExpTest } from "../../own-fields.js";
import { supportsWorkspaceAllocationRecovery, type SandboxWorkspaceAllocationOutcome } from "../sandbox/types.js";
import {
  fixture, provider, options, launch, stopChild, cleanFixture, refused, ledgerPaths, reservedRoot, reservation,
  snapshot, waitFor, hasSignal, readHandle, type AllocationFixture, type RunningChild, type ChildPlan
} from "./workspace-allocation.fixture.js";

const fixtures: AllocationFixture[] = [], children: RunningChild[] = [];
function fresh(): AllocationFixture { const f = fixture(); fixtures.push(f); return f; }
function child(f: AllocationFixture, plan: ChildPlan, label: string): RunningChild {
  const c = launch(f, plan, label); children.push(c); return c;
}
afterEach(async () => {
  for (const c of children.splice(0)) await stopChild(c);
  for (const f of fixtures.splice(0)) cleanFixture(f);
});
async function success<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); } catch { throw new Error("Public allocation operation did not complete."); }
}
async function unsafeRefusal(operation: () => Promise<unknown>): Promise<boolean> {
  try { await operation(); return false; } catch (error) { return ownField(error, "code") === "unsafe_destroy"; }
}
async function killed(f: AllocationFixture, plan: ChildPlan, label: string): Promise<void> {
  expect((await child(f, plan, label).done).signal === "SIGKILL", "the real process stopped at the requested crash seam").toBe(true);
}
function markerPath(f: AllocationFixture): string {
  const id = ownField(ownField(reservation(f), "identity"), "workspaceId");
  if (typeof id !== "string") throw new Error("Fixture workspace identity is unavailable.");
  return path.join(f.baseDir, ".omega-container-workspace-ownership", `${createHash("sha256").update(id).digest("hex")}.json`);
}
function markerValue(f: AllocationFixture): object {
  const value: unknown = JSON.parse(readFileSync(markerPath(f), "utf8"));
  if (typeof value !== "object" || value === null) throw new Error("Fixture marker is unavailable.");
  return value;
}
function aliasPath(f: AllocationFixture): string {
  const marker = markerPath(f), prefix = `${path.basename(marker)}.`;
  const names = readdirSync(path.dirname(marker)).filter((name) => name.startsWith(prefix) && name.endsWith(".tmp"));
  if (names.length !== 1) throw new Error("Fixture initial alias is unavailable.");
  return path.join(path.dirname(marker), names[0]!);
}
function tailKind(f: AllocationFixture): unknown {
  const { digest, shard } = ledgerPaths(f);
  const numbers = readdirSync(shard).filter((name) => name.startsWith(`${digest}.`) && regExpTest(/^[1-9][0-9]*$/u, name.slice(65)))
    .map((name) => Number(name.slice(65))).sort((a, b) => a - b);
  return ownField(JSON.parse(readFileSync(path.join(shard, `${digest}.${String(numbers[numbers.length - 1])}`), "utf8")) as unknown, "kind");
}
function contracted(outcome: SandboxWorkspaceAllocationOutcome, key: string, state: "allocated" | "absent"): boolean {
  const expected = state === "absent" ? "allocationKey,state" : "allocationKey,phase,state,workspace";
  return outcome.state === state && outcome.allocationKey === key && Object.keys(outcome).sort().join(",") === expected;
}
function runtimeCalls(f: AllocationFixture): number {
  return existsSync(f.calls) ? readFileSync(f.calls, "utf8").split("\n").filter((line) => line === "ps").length : 0;
}
function exactTrash(f: AllocationFixture, providerId: string, workspaceId: string, token: string): string {
  const suffix = createHash("sha256").update(providerId).digest("hex").slice(0, 32);
  const parent = path.join(f.baseDir, `.omega-csbx-trash-${suffix}`);
  if (!existsSync(parent)) mkdirSync(parent, { mode: 0o700 });
  return path.join(parent, `${workspaceId}-${token}`);
}

// These are real-files/process crash tests with a simulated CLI, not daemon or power-loss qualification.
describe.skipIf(process.platform === "win32")("allocation truth: missing durability and initial publication cuts", () => {
  it("FS-TRUTH-01: a successor syncs already-absent paths after ownership and before terminal publication", async () => {
    const f = fresh();
    await killed(f, { mode: "create", cut: "after-created" }, "creator");
    await killed(f, { mode: "reconcile", cut: "after-unregistered-rmdir" }, "remover");
    expect(!existsSync(reservedRoot(f)), "the crash happened after rmdir, before the base durability barrier").toBe(true);
    const rows = await success(() => provider(f).listWorkspaceAllocations(options(f)));
    expect(rows[0]?.phase === "created" && rows[0].owner.state === "gone", "unflushed absence did not become a terminal fact").toBe(true);
    let owned = false, synced = false, terminalAfterSync = false;
    const p = provider(f, { workspaceAllocationCheckpoint: (cut) => {
      if (cut === "after-owner-append") owned = true;
      if (cut === "after-allocation-absence-sync") synced = owned && !existsSync(reservedRoot(f));
      if (cut === "after-event-link" && tailKind(f) === "settled") terminalAfterSync = synced;
    } });
    const outcome = await success(() => p.reconcileWorkspaceAllocation(f.request));
    expect(contracted(outcome, f.request.allocationKey, "absent") && terminalAfterSync,
      "the contracted absent result follows an owned base fsync, then terminal publication").toBe(true);
    expect(await refused(() => p.createAllocatedWorkspace(f.request)), "the recovered key remains permanently retired").toBe(true);
  }, 60_000);

  it.each(["before-allocation-absence-sync", "after-allocation-absence-sync"] as const)("FS-TRUTH-01: barrier interruption at %s retains debt", async (cut) => {
    const f = fresh();
    await killed(f, { mode: "create", cut: "after-created" }, "creator");
    await killed(f, { mode: "reconcile", cut: "after-unregistered-rmdir" }, "remover");
    const p = provider(f, { workspaceAllocationCheckpoint: (seen) => { if (seen === cut) throw new Error("Durability barrier interrupted."); } });
    expect(await refused(() => p.reconcileWorkspaceAllocation(f.request)), "an interrupted barrier is not reported as successful settlement").toBe(true);
    const rows = await success(() => p.listWorkspaceAllocations(options(f)));
    expect(rows[0]?.phase === "created" && !existsSync(path.join(ledgerPaths(f).shard, `${ledgerPaths(f).digest}.final`)),
      "terminal debt remains until the full durability barrier completes").toBe(true);
    const outcome = await success(() => provider(f).reconcileWorkspaceAllocation(f.request));
    expect(contracted(outcome, f.request.allocationKey, "absent"), "a fresh retry completes the barrier and retires the key").toBe(true);
  }, 60_000);

  it("FS-TRUTH-02: listing is read-only and reconciliation repairs a proved initial private alias", async () => {
    const f = fresh();
    await killed(f, { mode: "create", cut: "after-initial-marker-link" }, "publisher");
    const marker = markerPath(f), alias = aliasPath(f), before = snapshot(f.baseDir);
    expect(lstatSync(marker, { bigint: true }).nlink === 2n && lstatSync(alias, { bigint: true }).ino === lstatSync(marker, { bigint: true }).ino,
      "the real crash retained the complete linked marker and its original temporary inode").toBe(true);
    const p = provider(f), rows = await success(() => p.listWorkspaceAllocations(options(f)));
    expect(rows[0]?.phase === "registered" && rows[0].owner.state === "gone" && snapshot(f.baseDir) === before,
      "listing recognizes marker-before-registered without acquiring ownership or unlinking aliases").toBe(true);
    const outcome = await success(() => p.reconcileWorkspaceAllocation(f.request));
    expect(contracted(outcome, f.request.allocationKey, "allocated") && outcome.state === "allocated" && outcome.phase === "registered",
      "the public outcome uses the contracted discriminant, key, workspace and phase").toBe(true);
    expect(!existsSync(alias) && lstatSync(marker, { bigint: true }).nlink === 1n,
      "only the proved Core-private alias was removed before ordinary readers resumed").toBe(true);
    if (outcome.state !== "allocated") throw new Error("Expected an allocated recovery result.");
    await success(() => p.recoverWorkspaceCleanup(outcome.workspace, options(f)));
    expect(contracted(await success(() => p.reconcileWorkspaceAllocation(f.request)), f.request.allocationKey, "absent"),
      "repaired publication supports ordinary cleanup and terminal nonreuse").toBe(true);
  }, 60_000);

  it("FS-TRUTH-02: another crash after alias unlink remains recoverable by the next owner", async () => {
    const f = fresh();
    await killed(f, { mode: "create", cut: "after-initial-marker-link" }, "publisher");
    await killed(f, { mode: "reconcile", cut: "after-initial-marker-alias-unlink" }, "successor");
    expect(lstatSync(markerPath(f), { bigint: true }).nlink === 1n, "the interrupted repair removed only the alias").toBe(true);
    const p = provider(f), outcome = await success(() => p.reconcileWorkspaceAllocation(f.request));
    expect(contracted(outcome, f.request.allocationKey, "allocated"), "the next owner syncs the now-single-link publication before registration").toBe(true);
    if (outcome.state === "allocated") await success(() => p.recoverWorkspaceCleanup(outcome.workspace, options(f)));
  }, 60_000);

  it("FS-TRUTH-02: a live publisher cannot have its alias removed by a reconciler", async () => {
    const f = fresh(), c = child(f, { mode: "create", cut: "after-initial-marker-link", pause: true }, "publisher");
    await waitFor(() => hasSignal(f, "cut-publisher"));
    const before = snapshot(f.baseDir), p = provider(f);
    expect(await refused(() => p.reconcileWorkspaceAllocation(f.request)), "initial publication repair requires positive-death takeover").toBe(true);
    expect(snapshot(f.baseDir) === before && lstatSync(markerPath(f), { bigint: true }).nlink === 2n,
      "live-owner refusal changes neither marker aliases nor ledger").toBe(true);
    await stopChild(c);
  }, 60_000);

  it.each(["outside-alias", "extra-alias", "wrong-publisher", "foreign-identity", "legacy-marker"] as const)("FS-TRUTH-02: %s cannot be treated as interrupted Core publication", async (kind) => {
    const f = fresh();
    await killed(f, { mode: "create", cut: "after-initial-marker-link" }, "publisher");
    const marker = markerPath(f), alias = aliasPath(f);
    if (kind === "outside-alias") renameSync(alias, path.join(f.scratch, "outside-alias"));
    else if (kind === "extra-alias") linkSync(marker, path.join(f.scratch, "extra-alias"));
    else if (kind === "wrong-publisher") renameSync(alias, `${marker}.0.0123456789abcdef.tmp`);
    else {
      const value = markerValue(f);
      const changed: Record<string, unknown> = Object.fromEntries(Object.entries(value));
      if (kind === "legacy-marker") delete changed["allocationDigest"];
      else changed["ownershipScope"] = "foreign-scope";
      writeFileSync(marker, `${JSON.stringify(changed)}\n`, { mode: 0o600 });
    }
    const before = snapshot(f.baseDir), outside = snapshot(f.scratch), p = provider(f);
    expect(await refused(() => p.listWorkspaceAllocations(options(f))), "listing refuses an unproved publication instead of hiding debt").toBe(true);
    expect(await refused(() => p.reconcileWorkspaceAllocation(f.request)), "reconciliation refuses unproved aliases or identity").toBe(true);
    expect(snapshot(f.baseDir) === before && snapshot(f.scratch) === outside,
      "refusal leaves all original, foreign and legacy links untouched").toBe(true);
  }, 60_000);

  it("FS-TRUTH-02: registered-marker hardlinks do not enter the initial-publication exception", async () => {
    const f = fresh(), p = provider(f), workspace = await success(() => p.createAllocatedWorkspace(f.request));
    linkSync(markerPath(f), path.join(path.dirname(markerPath(f)), `${path.basename(markerPath(f))}.${String(process.pid)}.0123456789abcdef.tmp`));
    const before = snapshot(f.baseDir);
    expect(await refused(() => p.reconcileWorkspaceAllocation(f.request)), "registered allocation markers retain strict single-link validation").toBe(true);
    expect(await refused(() => p.recoverWorkspaceCleanup(workspace, options(f))), "ordinary persisted-handle cleanup does not relax hardlink checks").toBe(true);
    expect(snapshot(f.baseDir) === before, "arbitrary registered aliases are never removed").toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("missing-root remaining-marker recovery and contracted outcomes", () => {
  it.each(["compact", "rollback"] as const)("Q1: crash after root removal during %s settles only with runtime and durable all-path absence", async (mode) => {
    const f = fresh();
    await killed(f, { mode, cut: "after-root-removed" }, "remover");
    expect(!existsSync(reservedRoot(f)) && existsSync(markerPath(f)), "the crash left the missing-root remaining-marker cut").toBe(true);
    const beforeCalls = runtimeCalls(f);
    let prepared = 0, syncedWhileMarked = false;
    const p = provider(f, { workspaceRemovalPreparation: async () => { prepared += 1; }, workspaceAllocationCheckpoint: (cut) => {
      if (cut === "after-allocation-absence-sync" && existsSync(markerPath(f))) syncedWhileMarked = runtimeCalls(f) > beforeCalls;
    } });
    const outcome = await success(() => p.reconcileWorkspaceAllocation(f.request));
    expect(contracted(outcome, f.request.allocationKey, "absent") && syncedWhileMarked && prepared === 0,
      "owned runtime absence and all-path durability precede marker unlink without a second preparation").toBe(true);
    const rows = await success(() => p.listWorkspaceAllocations(options(f)));
    expect(rows[0]?.phase === "settled" && !existsSync(markerPath(f)), "successful recovery records removed and only then reports absence").toBe(true);
    expect(await refused(() => p.createAllocatedWorkspace(f.request)), "rollback and destroy recovery both retain permanent nonreuse").toBe(true);
  }, 60_000);

  it("Q1: a live remover at the missing-root cut retains its ownership fence", async () => {
    const f = fresh(), c = child(f, { mode: "compact", cut: "after-root-removed", pause: true }, "remover");
    await waitFor(() => hasSignal(f, "cut-remover"));
    const before = snapshot(f.baseDir), calls = runtimeCalls(f), p = provider(f);
    expect(await refused(() => p.reconcileWorkspaceAllocation(f.request)), "missing-root recovery cannot take over a live remover").toBe(true);
    expect(snapshot(f.baseDir) === before && runtimeCalls(f) === calls, "the live-owner fence precedes runtime and marker mutation").toBe(true);
    await stopChild(c);
  }, 60_000);

  it("Q2: marker-only debt stays scoped and a known wrong-scope handle is refused", async () => {
    const f = fresh();
    await killed(f, { mode: "compact", cut: "after-root-removed" }, "remover");
    const handle = readHandle(f), before = snapshot(f.baseDir), p = provider(f);
    const outcome = await success(() => p.reconcileWorkspaceAllocation({ ...f.request, ownershipScope: "wrong-scope" }));
    expect(contracted(outcome, f.request.allocationKey, "absent"), "an unreserved scope-key lookup cannot discover marker-only debt in another scope").toBe(true);
    expect(await refused(() => p.recoverWorkspaceCleanup(handle, { ...options(f), ownershipScope: "wrong-scope" })),
      "a missing root does not waive the known handle's scope proof").toBe(true);
    expect(snapshot(f.baseDir) === before, "scope refusal does not append ownership or remove the retained marker").toBe(true);
  }, 60_000);

  it.each(["missing-runtime", "runtime-error", "remaining-runtime", "malformed-runtime"] as const)("Q1: %s preserves the remaining marker and never settles from root ENOENT", async (kind) => {
    const f = fresh();
    await killed(f, { mode: "compact", cut: "after-root-removed" }, "remover");
    const marker = readFileSync(markerPath(f), "utf8");
    const binaryPath = kind === "missing-runtime" ? path.join(f.scratch, "missing-runtime") : f.runtime;
    if (kind !== "missing-runtime") writeFileSync(f.runtime, kind === "runtime-error" ? "#!/bin/sh\nexit 42\n" :
      `#!/bin/sh\nprintf '%s\\n' '${kind === "remaining-runtime" ? "a".repeat(64) : "not-a-container-id"}'\nexit 0\n`, { mode: 0o700 });
    let prepared = 0;
    const p = provider(f, { binaryPath, workspaceRemovalPreparation: async () => { prepared += 1; } });
    expect(await unsafeRefusal(() => p.reconcileWorkspaceAllocation(f.request)), "runtime uncertainty is a typed refusal, never marker-only settlement").toBe(true);
    const rows = await success(() => p.listWorkspaceAllocations(options(f)));
    expect(rows[0]?.phase === "returned" && readFileSync(markerPath(f), "utf8") === marker && prepared === 0,
      "runtime refusal retains the exact marker and nonterminal debt without preparation").toBe(true);
  }, 60_000);

  it.each(["foreign-marker", "replacement-root", "exact-trash"] as const)("Q1: %s refuses before ownership or filesystem mutation", async (kind) => {
    const f = fresh(), replacement = path.join(f.scratch, "replacement");
    mkdirSync(replacement, { mode: 0o700 }); // Alive before the original inode is allocated: cannot reuse it.
    writeFileSync(path.join(replacement, "keep"), "foreign fixture", { mode: 0o600 });
    await killed(f, { mode: "compact", cut: "after-root-removed" }, "remover");
    const handle = readHandle(f);
    if (kind === "foreign-marker") writeFileSync(markerPath(f), `${JSON.stringify({ ...markerValue(f), ownershipScope: "foreign-scope" })}\n`, { mode: 0o600 });
    else if (kind === "replacement-root") renameSync(replacement, reservedRoot(f));
    else mkdirSync(exactTrash(f, handle.providerId, handle.id, handle.recoveryToken!), { mode: 0o700 });
    const before = snapshot(f.baseDir), calls = runtimeCalls(f), p = provider(f);
    expect(await refused(() => p.reconcileWorkspaceAllocation(f.request)), "foreign identity or a retained exact target cannot settle removed").toBe(true);
    expect(snapshot(f.baseDir) === before && runtimeCalls(f) === calls, "all-path identity refusal precedes ownership and runtime effects").toBe(true);
  }, 60_000);

  it("Q1: exact trash from a superseded epoch also blocks missing-root settlement", async () => {
    const f = fresh(), original = await success(() => provider(f).createAllocatedWorkspace(f.request));
    const middleProvider = provider(f), middle = await success(() => middleProvider.adoptWorkspace(original, options(f)));
    const p = provider(f, { workspaceAllocationCheckpoint: (cut) => { if (cut === "after-root-removed") throw new Error("Removal acknowledgement interrupted."); } });
    const current = await success(() => p.adoptWorkspace(middle, options(f)));
    expect(await refused(() => p.destroyWorkspace(current)), "the removal interruption retains the marker for recovery").toBe(true);
    const retained = exactTrash(f, original.providerId, original.id, original.recoveryToken!);
    mkdirSync(retained, { mode: 0o700 });
    const before = snapshot(f.baseDir), calls = runtimeCalls(f);
    expect(await refused(() => p.reconcileWorkspaceAllocation(f.request)), "the log retains older exact targets beyond the latest marker handoff").toBe(true);
    expect(snapshot(f.baseDir) === before && runtimeCalls(f) === calls, "older-epoch trash is neither ignored nor reclaimed implicitly").toBe(true);
    rmdirSync(retained);
    const outcome = await success(() => p.reconcileWorkspaceAllocation(f.request));
    expect(contracted(outcome, f.request.allocationKey, "absent") && runtimeCalls(f) - calls === 3,
      "all three retained runtime epochs must positively enumerate empty before settlement").toBe(true);
  });

  it("FS-TRUTH-03/Q2: public guard, allocated/absent shapes, namespace-relative absence and wrong-handle-scope refusal", async () => {
    const f = fresh(), p = provider(f), before = snapshot(f.baseDir);
    expect(supportsWorkspaceAllocationRecovery(p), "the public provider advertises the allocation capability").toBe(true);
    const unknown = await success(() => p.reconcileWorkspaceAllocation(f.request));
    expect(contracted(unknown, f.request.allocationKey, "absent") && snapshot(f.baseDir) === before,
      "unknown key absence has the agreed shape and makes no writes").toBe(true);
    const workspace = await success(() => p.createAllocatedWorkspace(f.request));
    const allocated = await success(() => p.reconcileWorkspaceAllocation(f.request));
    expect(contracted(allocated, f.request.allocationKey, "allocated") && allocated.state === "allocated" &&
      allocated.workspace === workspace && allocated.phase === "returned", "returned public results retain the canonical issued handle and contracted fields").toBe(true);
    const live = snapshot(f.baseDir);
    const wrongScope = await success(() => p.reconcileWorkspaceAllocation({ ...f.request, ownershipScope: "wrong-scope" }));
    expect(contracted(wrongScope, f.request.allocationKey, "absent"), "absence is relative to the requested scope, base and key").toBe(true);
    expect(await refused(() => p.recoverWorkspaceCleanup(workspace, { ...options(f), ownershipScope: "wrong-scope" })),
      "a known handle with the wrong scope does not acquire recovery authority").toBe(true);
    expect(snapshot(f.baseDir) === live, "wrong-scope lookup and refusal preserve the real allocation").toBe(true);
    await success(() => p.destroyWorkspace(workspace));
    expect(contracted(await success(() => p.reconcileWorkspaceAllocation(f.request)), f.request.allocationKey, "absent"),
      "settled results retain the exact public absent shape").toBe(true);
  });
});
