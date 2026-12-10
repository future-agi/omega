// fi-sandbox Core repair 1 (contract r3 section 2): the allocation ledger. One append-only log per allocation; every
// event is its own link-published file, so the tail is a compare-and-swap; ownership moves only on positive death.
import { chmodSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ContainerWorkspaceAllocationLedger,
  containerWorkspaceAllocationDigest,
  type AllocationOwnerProbe,
  type AllocationOwnerRecord,
  type ContainerWorkspaceAllocationIdentity
} from "./workspace-allocation-ledger.js";

let dir = "";
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-alloc-ledger-")));
  chmodSync(dir, 0o700);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const uid = process.getuid?.() ?? 0;
/** A deterministic probe: `self` is `instanceId`; a record whose instance is listed in `dead` is gone; others live. */
/** Each instance is its own process (pid from its name) unless `samePid` puts it at pid 4242 with the others. */
function probe(instanceId: string, dead: ReadonlySet<string> = new Set(), starts: { self?: string; samePid?: boolean } = {}): AllocationOwnerProbe {
  const pid = ownField(starts, "samePid") === true ? 4242 : 1000 + instanceId.charCodeAt(0);
  const self: AllocationOwnerRecord = { pid, hostname: "host-a", instanceId, ...(ownField(starts, "self") !== undefined ? { processStart: ownField(starts, "self")! } : {}) };
  return {
    self: () => self,
    classify: (record) => {
      if (record.hostname !== self.hostname) return "other-host";
      if (record.instanceId === self.instanceId) return "this-instance";
      if (dead.has(record.instanceId)) return record.pid === self.pid ? "previous-incarnation" : "gone";
      return "live";
    }
  };
}
function ledger(instanceId: string, dead?: ReadonlySet<string>, starts?: { self?: string; samePid?: boolean }): ContainerWorkspaceAllocationLedger {
  return new ContainerWorkspaceAllocationLedger(dir, uid, probe(instanceId, dead, starts));
}
function identity(key = "op-0001"): ContainerWorkspaceAllocationIdentity {
  return {
    allocationKey: key, keyOrigin: "caller", ownershipScope: "tenant-a", baseDir: "/base", baseDevice: "1", baseInode: "2",
    workspaceId: "csbx_0001", providerId: "csbx-provider-0001", recoveryToken: "a".repeat(64), createdAt: "2026-11-03T00:00:00.000Z", rootName: `omega-csbx-${"b".repeat(32)}`
  };
}
function shard(key = "op-0001"): string {
  const digest = containerWorkspaceAllocationDigest("tenant-a", key);
  return path.join(dir, "allocations", digest.slice(0, 2));
}
function entries(key = "op-0001"): string[] {
  const digest = containerWorkspaceAllocationDigest("tenant-a", key);
  return readdirSync(shard(key)).filter((name) => name.startsWith(`${digest}.`)).sort();
}

describe.skipIf(process.platform === "win32")("fi-sandbox repair 1: the allocation ledger", () => {
  it("the reservation is the first event and names its owner; a key reserves once, ever", async () => {
    const a = ledger("A");
    const state = await a.reserve(identity());
    expect(state.tail === 1 && state.ownerGen === 0 && state.owner.instanceId === "A", "reserved by A at gen 0").toBe(true);
    const read = await a.read("tenant-a", "op-0001");
    expect(read?.identity.workspaceId === "csbx_0001" && read.tail === 1, "read back").toBe(true);
    expect(await refusesCode(() => ledger("B").reserve(identity()), "invalid_workspace"), "invalid authority is refused with the expected code").toBe(true);
    expect(await a.read("tenant-a", "op-0002") === undefined, "an unknown key has no ledger").toBe(true);
    expect(containerWorkspaceAllocationDigest("tenant-b", "op-0001") !== containerWorkspaceAllocationDigest("tenant-a", "op-0001"), "scopes are separate").toBe(true);
  });

  it("the owner appends its phases; another live process cannot", async () => {
    const a = ledger("A");
    let state = await a.reserve(identity());
    state = await a.append(state, { kind: "created", device: "7", inode: "9" });
    state = await a.append(state, { kind: "registered", markerDigest: "c".repeat(64) });
    expect(await refusesCode(() => ledger("B").append(state, { kind: "returned" }), "unsafe_destroy"), "invalid authority is refused with the expected code").toBe(true);
    state = await a.append(state, { kind: "returned" });
    expect(state.tail === 4 && state.returned && state.created?.inode === "9", "phases recorded").toBe(true);
    expect(await refusesCode(() => a.append({ ...state, tail: 3 }, { kind: "settled", outcome: "removed" }), "unsafe_destroy"), "invalid authority is refused with the expected code").toBe(true);
  });

  it("ownership moves only when the owner is positively gone, and never while it lives or on another host", async () => {
    const reserved = await ledger("A").reserve(identity());
    expect(await refusesCode(() => ledger("B").takeOver(reserved), "unsafe_destroy"), "invalid authority is refused with the expected code").toBe(true);
    const otherHost = new ContainerWorkspaceAllocationLedger(dir, uid, { ...probe("C", new Set(["A"])), classify: () => "other-host" });
    expect(await refusesCode(() => otherHost.takeOver(reserved), "unsafe_destroy"), "invalid authority is refused with the expected code").toBe(true);
    const taken = await ledger("B", new Set(["A"])).takeOver(reserved);
    expect(taken.ownerGen === 1 && taken.owner.instanceId === "B" && taken.tail === 2, "B owns gen 1").toBe(true);
    expect(entries().length === 2, "nothing else was written").toBe(true);
  });

  it("a same-pid earlier owner is gone only when Linux start times prove it", async () => {
    const reserved = await ledger("A", undefined, { samePid: true }).reserve(identity());
    expect(await refusesCode(() => ledger("B", new Set(["A"]), { samePid: true }).takeOver(reserved), "unsafe_destroy"), "invalid authority is refused with the expected code").toBe(true);
    const other = await ledger("C", undefined, { samePid: true, self: "unknown-boot:100" }).reserve(identity("op-0002"));
    const proven = await ledger("D", new Set(["C"]), { samePid: true, self: "unknown-boot:200" }).takeOver(other);
    expect(proven.ownerGen === 1 && proven.owner.instanceId === "D", "a later start time on the same pid proves the earlier owner gone").toBe(true);
  });

  it("of two successors racing for one tail, exactly one takes over", async () => {
    const reserved = await ledger("A").reserve(identity());
    const dead = new Set(["A"]);
    const results = await Promise.allSettled([ledger("B", dead).takeOver(reserved), ledger("C", dead).takeOver(reserved)]);
    expect(results.filter((result) => result.status === "fulfilled").length === 1, "one winner").toBe(true);
    const after = await ledger("D").read("tenant-a", "op-0001");
    expect(after?.ownerGen === 1 && after.tail === 2, "one ownership event at seq 2").toBe(true);
  });

  it("a broken log is refused, never interpreted", async () => {
    const a = ledger("A");
    let state = await a.reserve(identity());
    state = await a.append(state, { kind: "created", device: "7", inode: "9" });
    await a.append(state, { kind: "registered", markerDigest: "c".repeat(64) });
    const digest = containerWorkspaceAllocationDigest("tenant-a", "op-0001");
    unlinkSync(path.join(shard(), `${digest}.2`));
    expect(await refusesCode(() => a.read("tenant-a", "op-0001"), "invalid_workspace"), "invalid authority is refused with the expected code").toBe(true);
    writeFileSync(path.join(shard(), `${digest}.2`), "{not json", { mode: 0o600 });
    expect(await refusesCode(() => a.read("tenant-a", "op-0001"), "invalid_workspace"), "invalid authority is refused with the expected code").toBe(true);
    writeFileSync(path.join(shard(), `${digest}.2`), JSON.stringify({ protocol: "omega-container-workspace-allocation-event/v1", seq: 2, kind: "created", device: "7", inode: "9" }));
    chmodSync(path.join(shard(), `${digest}.2`), 0o644);
    expect(await refusesCode(() => a.read("tenant-a", "op-0001"), "invalid_workspace"), "invalid authority is refused with the expected code").toBe(true);
    writeFileSync(path.join(shard(), `${digest}.bogus`), "x", { mode: 0o600 });
    expect(await refusesCode(() => a.read("tenant-a", "op-0001"), "invalid_workspace"), "invalid authority is refused with the expected code").toBe(true);
  });

  it("an oversized final keeps the complete terminal log rather than deleting facts or imposing an allocation cap", async () => {
    const a = ledger("A");
    let state = await a.reserve(identity());
    state = await a.append(state, { kind: "created", device: "7", inode: "9" });
    state = await a.append(state, { kind: "registered", markerDigest: "c".repeat(64) });
    for (let index = 0; index < 96; index += 1) {
      state = await a.append(state, { kind: "adoption-committed", providerId: `csbx-provider-adopt-${String(index)}`, recoveryToken: "d".repeat(64) });
    }
    state = await a.append(state, { kind: "settled", outcome: "removed" });
    await a.compact(state);
    const read = await a.read("tenant-a", "op-0001");
    expect(read?.settled === "removed" && !read.compacted && entries().length === state.tail, "oversized transcript retains every authoritative event").toBe(true);
    expect(await refusesCode(() => a.reserve(identity()), "invalid_workspace"), "uncompacted terminal keys are also never reused").toBe(true);
  }, 30_000);

  it("after it settles the owner compacts to the reservation and a final summary; the key stays used", async () => {
    const a = ledger("A");
    let state = await a.reserve(identity());
    state = await a.append(state, { kind: "settled", outcome: "never-created" });
    await a.compact(state);
    const digest = containerWorkspaceAllocationDigest("tenant-a", "op-0001");
    expect(entries().join(","), "first event and final summary only").toBe(`${digest}.1,${digest}.final`);
    const read = await ledger("B").read("tenant-a", "op-0001");
    expect(read?.compacted === true && read.settled === "never-created", "read as settled").toBe(true);
    expect(await refusesCode(() => ledger("B").reserve(identity()), "invalid_workspace"), "invalid authority is refused with the expected code").toBe(true);
    expect(await refusesCode(() => a.append(state, { kind: "returned" }), "unsafe_destroy"), "invalid authority is refused with the expected code").toBe(true);
    expect(existsSync(path.join(shard(), `${digest}.2`)), "the settled event was compacted away").toBe(false);
  });
});

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { ownField } from "../../own-fields.js";
async function refusesCode(operation: () => Promise<unknown>, code: string): Promise<boolean> {
  try { await operation(); return false; } catch (error) { return ownField(error, "code") === code; }
}
