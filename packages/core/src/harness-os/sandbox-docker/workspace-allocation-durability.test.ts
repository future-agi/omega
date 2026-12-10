import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statfsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ownField } from "../../own-fields.js";
import type { ContainerWorkspaceAllocationCut } from "./types.js";
import {
  fixture, provider, options, launch, stopChild, cleanFixture, refused, ledgerPaths, snapshot, baseInvariant,
  readHandle, type AllocationFixture, type RunningChild, type ChildPlan
} from "./workspace-allocation.fixture.js";

const fixtures: AllocationFixture[] = [], children: RunningChild[] = [];
function fresh(): AllocationFixture { const f = fixture(); fixtures.push(f); return f; }
function child(f: AllocationFixture, plan: ChildPlan): RunningChild { const c = launch(f, plan); children.push(c); return c; }
afterEach(async () => {
  for (const c of children.splice(0)) await stopChild(c);
  for (const f of fixtures.splice(0)) cleanFixture(f);
});

const earlyCuts: readonly ContainerWorkspaceAllocationCut[] = [
  "after-ownership-directory-sync", "after-ownership-parent-sync", "after-allocations-directory-sync", "after-allocations-parent-sync",
  "after-shard-directory-sync", "after-shard-parent-sync", "after-event-partial-write", "after-event-write", "after-event-fsync"
];
const compactionCuts: readonly { cut: ContainerWorkspaceAllocationCut; occurrence?: number }[] = [
  { cut: "after-final-write" }, { cut: "after-final-fsync" }, { cut: "after-final-link" }, { cut: "after-final" },
  { cut: "after-compact-unlink", occurrence: 1 }, { cut: "after-compact-unlink", occurrence: 2 },
  { cut: "after-compact-unlink", occurrence: 3 }, { cut: "after-compact-unlink", occurrence: 4 },
  { cut: "after-compact-directory-sync" }
];

describe.skipIf(process.platform === "win32")("allocation durability and exact ledger validation", () => {
  it.each(earlyCuts)("D1/D4: crash at %s before reservation publication has no workspace effect", async (cut) => {
    const f = fresh();
    expect((await child(f, { mode: "create", cut }).done).signal === "SIGKILL", "real child died at the requested durability seam").toBe(true);
    expect(baseInvariant(f), "pre-publication crash created no unnamed root").toBe(true);
    const p = provider(f), before = snapshot(f.baseDir);
    expect((await p.listWorkspaceAllocations(options(f))).length === 0, "unpublished temps are not reservations").toBe(true);
    expect((await p.reconcileWorkspaceAllocation(f.request)).state === "absent", "no reservation means positively absent").toBe(true);
    expect(snapshot(f.baseDir) === before, "unknown reconciliation did not mutate temporary or foreign files").toBe(true);
    // No key was reserved. Its first successful reservation is allowed, unlike every published-reservation cut.
    const workspace = await p.createAllocatedWorkspace(f.request); await p.destroyWorkspace(workspace);
    expect(await refused(() => p.createAllocatedWorkspace(f.request)), "the eventual published reservation permanently retires the key").toBe(true);
  }, 60_000);

  it.each(["after-event-link", "after-event-directory-sync"] as const)("D4: reservation crash at %s preserves naming and nonreuse", async (cut) => {
    const f = fresh();
    expect((await child(f, { mode: "create", cut }).done).signal === "SIGKILL", "child died after the exclusive publication").toBe(true);
    const p = provider(f);
    expect(baseInvariant(f), "publication before any workspace effect preserves the naming invariant").toBe(true);
    expect((await p.listWorkspaceAllocations(options(f))).length === 1, "the linked reservation is visible after process death").toBe(true);
    expect((await p.reconcileWorkspaceAllocation(f.request)).state === "absent", "uncreated reservation settles never-created").toBe(true);
    expect(await refused(() => p.createAllocatedWorkspace(f.request)), "published key is never reusable").toBe(true);
  }, 60_000);

  it.each((["after-event-partial-write", "after-event-write", "after-event-fsync", "after-event-link", "after-event-directory-sync"] as const)
    .flatMap((cut) => [2, 3, 4].map((occurrence) => ({ cut, occurrence }))))("D4: phase event crash at $cut number $occurrence", async ({ cut, occurrence }) => {
    const f = fresh();
    expect((await child(f, { mode: "create", cut, occurrence }).done).signal === "SIGKILL", "the real child stopped during a later phase publication").toBe(true);
    expect(baseInvariant(f), "later event publication cannot orphan an unnamed root").toBe(true);
    const p = provider(f), outcome = await p.reconcileWorkspaceAllocation(f.request);
    const linkedReturn = occurrence === 4 && (cut === "after-event-link" || cut === "after-event-directory-sync");
    expect(occurrence === 2 ? outcome.state === "absent" : outcome.state === "allocated" && outcome.phase === (linkedReturn ? "returned" : "registered"),
      "the surviving event prefix and marker select exactly the reconcile row").toBe(true);
    if (outcome.state === "allocated") await p.recoverWorkspaceCleanup(outcome.workspace, options(f));
    expect((await p.reconcileWorkspaceAllocation(f.request)).state === "absent", "later-event crash recovery settles after cleanup").toBe(true);
    expect(await refused(() => p.createAllocatedWorkspace(f.request)), "later-event crashes retain permanent nonreuse").toBe(true);
  }, 60_000);

  it("allocation reconciliation seals the crash gap after marker unlink and before settled append", async () => {
    const f = fresh();
    expect((await child(f, { mode: "compact", cut: "after-marker-removed" }).done).signal === "SIGKILL", "producer died in the markerless terminal gap").toBe(true);
    const handle = readHandle(f), p = provider(f);
    expect((await p.listWorkspaceAllocations(options(f)))[0]?.phase === "returned", "missing marker is not falsely reported as a recorded settlement").toBe(true);
    expect((await p.reconcileWorkspaceAllocation(f.request)).state === "absent", "allocation reconciliation proves both identity paths absent").toBe(true);
    await p.recoverWorkspaceCleanup(handle, options(f));
    const rows = await p.listWorkspaceAllocations(options(f));
    expect(rows[0]?.phase === "settled" && rows[0].owner.gen === 1, "reconciliation takes ownership and appends the missing terminal fact").toBe(true);
    expect(await refused(() => p.createAllocatedWorkspace(f.request)), "markerless cleanup never frees an allocation key").toBe(true);
  }, 60_000);

  it("D4: garbled partial private temp is ignored, never interpreted as an event", async () => {
    const f = fresh();
    expect((await child(f, { mode: "create", cut: "after-event-partial-write", corrupt: "temp" }).done).signal === "SIGKILL", "child left a garbled unpublished temp").toBe(true);
    const before = snapshot(f.baseDir), p = provider(f);
    expect((await p.reconcileWorkspaceAllocation(f.request)).state === "absent", "garbled unpublished bytes grant no allocation authority").toBe(true);
    expect(snapshot(f.baseDir) === before, "reconciliation did not modify unpublished debris").toBe(true);
  }, 60_000);

  it.each([
    { cut: "after-event-link", corrupt: "torn" },
    { cut: "after-registered", corrupt: "gap" },
    { cut: "after-created", corrupt: "owner" }
  ] as const)("D2/D4: published $corrupt corruption refuses without foreign mutation", async ({ cut, corrupt }) => {
    const f = fresh();
    expect((await child(f, { mode: "create", cut, corrupt }).done).signal === "SIGKILL", "corruption fixture stopped a real producer").toBe(true);
    const foreign = path.join(f.baseDir, "foreign-sibling"); mkdirSync(foreign, { mode: 0o700 });
    writeFileSync(path.join(foreign, "keep.txt"), "foreign");
    const before = snapshot(f.baseDir), p = provider(f);
    expect(await refused(() => p.listWorkspaceAllocations(options(f))), "listing refuses a corrupt authoritative ledger").toBe(true);
    expect(await refused(() => p.reconcileWorkspaceAllocation(f.request)), "reconcile refuses corrupt authority").toBe(true);
    expect(snapshot(f.baseDir) === before, "corruption refusal changes neither control records nor foreign content").toBe(true);
  }, 60_000);

  it.each(compactionCuts)("D3/D4: crash at $cut occurrence $occurrence remains terminal and readable", async (point) => {
    const f = fresh();
    expect((await child(f, { mode: "compact", ...point }).done).signal === "SIGKILL", "real process died at the selected compaction step").toBe(true);
    const p = provider(f);
    const entries = await p.listWorkspaceAllocations(options(f));
    expect(entries.length === 1 && entries[0]?.phase === "settled", "full log or final plus surviving intermediates proves settlement").toBe(true);
    const before = snapshot(f.baseDir);
    expect((await p.reconcileWorkspaceAllocation(f.request)).state === "absent", "compaction never reactivates an allocation").toBe(true);
    expect(snapshot(f.baseDir) === before, "terminal reconciliation has no effects").toBe(true);
    expect(await refused(() => p.createAllocatedWorkspace(f.request)), "every compaction crash retains first-event nonreuse").toBe(true);
    expect(baseInvariant(f), "compaction leaves no untracked workspace root").toBe(true);
  }, 60_000);

  it.each(["final", "intermediate", "beyond-final"] as const)("D2: final inconsistency %s is refused even with a terminal summary", async (corrupt) => {
    const f = fresh();
    expect((await child(f, { mode: "compact", cut: "after-final", corrupt }).done).signal === "SIGKILL", "child left a final and its contradictory intermediates").toBe(true);
    const before = snapshot(f.baseDir), p = provider(f);
    expect(await refused(() => p.listWorkspaceAllocations(options(f))), "final summary does not bypass exact validation").toBe(true);
    expect(await refused(() => p.reconcileWorkspaceAllocation(f.request)), "inconsistent compacted state grants no authority").toBe(true);
    expect(snapshot(f.baseDir) === before, "final inconsistency refusal changes nothing").toBe(true);
  }, 60_000);

  it("D2/D4: a full uncompacted log cannot continue after its settled event", async () => {
    const f = fresh();
    expect((await child(f, { mode: "compact", cut: "after-final-write", corrupt: "after-settled" }).done).signal === "SIGKILL", "child left a contiguous event after a real settlement").toBe(true);
    const before = snapshot(f.baseDir), p = provider(f);
    expect(await refused(() => p.reconcileWorkspaceAllocation(f.request)), "terminal validation is required even before a final exists").toBe(true);
    expect(snapshot(f.baseDir) === before, "terminal-sequence refusal is read-only").toBe(true);
  }, 60_000);

  it("D2: owner generation must name exactly its predecessor and events cannot follow settled", async () => {
    const f = fresh();
    await child(f, { mode: "create", cut: "after-registered" }).done;
    const p = provider(f), outcome = await p.reconcileWorkspaceAllocation(f.request);
    expect(outcome.state === "allocated", "real takeover created an authentic owner event").toBe(true);
    const { digest, shard } = ledgerPaths(f);
    const ownerPath = path.join(shard, `${digest}.4`);
    const realOwner: unknown = JSON.parse(readFileSync(ownerPath, "utf8"));
    writeFileSync(ownerPath, JSON.stringify({ ...(realOwner as object), previousGen: 7 }), { mode: 0o600 });
    const before = snapshot(f.baseDir);
    expect(await refused(() => p.reconcileWorkspaceAllocation(f.request)), "a forged generation jump refuses").toBe(true);
    expect(snapshot(f.baseDir) === before, "generation refusal is read-only").toBe(true);
    writeFileSync(ownerPath, JSON.stringify(realOwner), { mode: 0o600 });
    if (outcome.state === "allocated") await p.recoverWorkspaceCleanup(outcome.workspace, options(f));
    writeFileSync(path.join(shard, `${digest}.999`), "{}", { mode: 0o600 });
    expect(await refused(() => p.reconcileWorkspaceAllocation(f.request)), "nothing may follow a compacted settlement").toBe(true);
  }, 60_000);

  it("D2: every event read validates protocol, exact sequence, schema, and reservation identity", async () => {
    const f = fresh(); await child(f, { mode: "create", cut: "after-created" }).done;
    const { digest, shard } = ledgerPaths(f), file = path.join(shard, `${digest}.1`);
    const original = readFileSync(file, "utf8"), record: unknown = JSON.parse(original);
    const value = record as Record<string, unknown>;
    const variants = [
      { ...value, protocol: "wrong-protocol" }, { ...value, seq: 2 }, { ...value, extraField: true },
      { ...value, identity: { ...(ownField(value, "identity") as object), rootName: "../outside" } },
      { ...value, identity: { ...(ownField(value, "identity") as object), baseInode: "0" } }
    ];
    for (const variant of variants) {
      writeFileSync(file, JSON.stringify(variant), { mode: 0o600 });
      const before = snapshot(f.baseDir);
      expect(await refused(() => provider(f).reconcileWorkspaceAllocation(f.request)), "malformed or mismatched reservation is refused").toBe(true);
      expect(snapshot(f.baseDir) === before, "exact-validation refusal changes nothing").toBe(true);
    }
    writeFileSync(file, original, { mode: 0o600 });
    expect((await provider(f).reconcileWorkspaceAllocation(f.request)).state === "absent", "only authentic restored event bytes permit empty-root cleanup").toBe(true);
  }, 60_000);

  it("retention records measurable filesystem usage without assuming an eight-KiB cost bound", async () => {
    const f = fresh(), p = provider(f);
    const workspace = await p.createAllocatedWorkspace(f.request);
    const { digest, shard } = ledgerPaths(f);
    const before = lstatSync(shard, { bigint: true });
    await p.destroyWorkspace(workspace);
    const after = lstatSync(shard, { bigint: true });
    const names = readdirSync(shard).filter((name) => name.startsWith(`${digest}.`));
    const first = lstatSync(path.join(shard, `${digest}.1`), { bigint: true });
    const final = lstatSync(path.join(shard, `${digest}.final`), { bigint: true });
    expect(names.length === 2 && first.isFile() && final.isFile(), "ordinary compaction retains exactly two allocation inodes").toBe(true);
    expect(first.blocks >= 0n && final.blocks >= 0n && before.blocks >= 0n && after.blocks >= 0n, "the venue exposes real stat-block measurements").toBe(true);
    // Non-secret evidence only, for the E2B runner to collect alongside its filesystem/mount identity.
    const fsType = statfsSync(shard, { bigint: true }).type;
    const filesystem = fsType === 0xef53n ? "ext-family" : fsType === 0x794c7630n ? "overlayfs" :
      fsType === 0x58465342n ? "xfs" : fsType === 0x9123683en ? "btrfs" : fsType === 0x01021994n ? "tmpfs" : "other";
    console.info(JSON.stringify({ evidence: "allocation-retention", platform: process.platform, filesystem,
      filesystemTypeHex: fsType.toString(16), allocationInodes: names.length,
      reservationBlocks512: String(first.blocks), finalBlocks512: String(final.blocks),
      shardBlocks512Before: String(before.blocks), shardBlocks512After: String(after.blocks) }));
  });

  it("E: pre-ledger marker encoding remains recoverable and adoptable, explicitly unfenced", async () => {
    const f = fresh();
    // Start with genuine public-provider identities and bytes. Removing ONLY the additive field models the old wire
    // encoding; no pid, provider id, nonce, inode, scope, or deletion capability is fabricated.
    const first = await provider(f).createAllocatedWorkspace(f.request);
    const control = path.join(f.baseDir, ".omega-container-workspace-ownership");
    const marker = readdirSync(control).find((name) => name.endsWith(".json"))!;
    const file = path.join(control, marker), value: unknown = JSON.parse(readFileSync(file, "utf8"));
    const legacy = Object.fromEntries(Object.entries(value as object).filter(([key]) => key !== "allocationDigest"));
    writeFileSync(file, JSON.stringify(legacy), { mode: 0o600 });
    let preparations = 0;
    const recovery = provider(f, { workspaceRemovalPreparation: async () => { preparations += 1; } });
    await recovery.recoverWorkspaceCleanup(first, options(f));
    expect(preparations === 1 && !existsSync(first.rootDir), "a genuine legacy-format handle still recovers cleanup").toBe(true);
    const second = await provider(f).createAllocatedWorkspace({ ...f.request, allocationKey: "legacy-adopt" });
    const nextMarker = readdirSync(control).find((name) => name.endsWith(".json"))!;
    const nextFile = path.join(control, nextMarker), next: unknown = JSON.parse(readFileSync(nextFile, "utf8"));
    writeFileSync(nextFile, JSON.stringify(Object.fromEntries(Object.entries(next as object).filter(([key]) => key !== "allocationDigest"))), { mode: 0o600 });
    const adopter = provider(f), adopted = await adopter.adoptWorkspace(second, options(f));
    await adopter.destroyWorkspace(adopted);
    expect(!existsSync(second.rootDir), "legacy-format adoption still yields a destroyable provider-issued handle").toBe(true);
  });

  it.skipIf(process.platform !== "linux" || process.geteuid?.() === 0)("registered exact trash remains authoritative across a failed cleanup retry", async () => {
    const f = fresh(), p = provider(f), workspace = await p.createAllocatedWorkspace(f.request);
    const locked = path.join(workspace.rootDir, "locked"); mkdirSync(locked); writeFileSync(path.join(locked, "keep"), "fixture"); chmodSync(locked, 0o000);
    expect(await refused(() => p.destroyWorkspace(workspace)), "unreadable nested tree leaves exact trash for retry").toBe(true);
    expect(!existsSync(workspace.rootDir), "the owned inode was detached before recursive cleanup failed").toBe(true);
    const trashDirectory = readdirSync(f.baseDir).find((name) => name.startsWith(".omega-csbx-trash-"))!;
    const trashRoot = path.join(f.baseDir, trashDirectory, `${workspace.id}-${workspace.recoveryToken!}`);
    chmodSync(path.join(trashRoot, "locked"), 0o700);
    await p.destroyWorkspace(workspace);
    expect((await p.reconcileWorkspaceAllocation(f.request)).state === "absent", "exact trash retry settles the ledger").toBe(true);
  });
});
