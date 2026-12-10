import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHarnessOs, type HarnessOs } from "../../harness-os-runtime.js";
import { createSocietyScheduler, type SocietyScheduler } from "../../harness-os-society-scheduler.js";

const NOW = Date.parse("2026-10-31T12:00:00.000Z");
const roots: string[] = [];
const runtimes: HarnessOs[] = [];

afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function rootDir(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-society-identity-"));
  roots.push(root);
  return root;
}

function open(root: string): HarnessOs {
  const runtime = createHarnessOs({ rootDir: root, now: () => NOW });
  runtimes.push(runtime);
  return runtime;
}

function close(runtime: HarnessOs): void {
  runtime.close();
  runtimes.splice(runtimes.indexOf(runtime), 1);
}

function populate(society: SocietyScheduler, member: string): void {
  society.spawn({ process: { id: member }, role: "worker" });
  society.admit(member);
  society.recordMessage({ sender: { id: member }, summary: `Message from ${member}` });
}

function seedLegacy(root: string, societyId: string) {
  const society = createSocietyScheduler({ societyId, nowIso: () => new Date(NOW).toISOString() });
  populate(society, "legacy-member");
  const stem = societyId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "society";
  const dir = path.join(root, "society");
  mkdirSync(dir, { recursive: true });
  const ledgerPath = path.join(dir, `${stem}.jsonl`);
  const snapshotPath = path.join(dir, `${stem}.snapshot.json`);
  const ledgerBytes = society.getLedger().map((event) => JSON.stringify(event) + "\n").join("");
  const snapshotBytes = JSON.stringify(society.snapshot()) + "\n";
  writeFileSync(ledgerPath, ledgerBytes);
  writeFileSync(snapshotPath, snapshotBytes);
  return { society, ledgerPath, snapshotPath, ledgerBytes, snapshotBytes };
}

describe("file-backed society identity", () => {
  it.each([
    ["team/a", "team_a"],
    ["x".repeat(120) + "a", "x".repeat(120) + "b"],
    ["team/α", "team/β"]
  ])("isolates simultaneous schedulers %s and %s across restart", (firstId, secondId) => {
    const root = rootDir();
    const first = open(root);
    const a = first.society(firstId);
    const b = first.society(secondId);
    populate(a, "member-a");
    populate(b, "member-b");
    const aSnapshot = a.snapshot();
    const bSnapshot = b.snapshot();

    expect(first.societyLedger(firstId)).toEqual(aSnapshot.ledger);
    expect(first.societyLedger(secondId)).toEqual(bSnapshot.ledger);
    expect(first.societySummaries().map((summary) => summary.id).sort()).toEqual([firstId, secondId].sort());
    close(first);

    const restarted = open(root);
    expect(restarted.society(firstId).snapshot()).toEqual(aSnapshot);
    expect(restarted.society(secondId).snapshot()).toEqual(bSnapshot);
    expect(restarted.societyLedger(firstId)).toEqual(aSnapshot.ledger);
    expect(restarted.societyLedger(secondId)).toEqual(bSnapshot.ledger);
    restarted.society(firstId).recordMessage({ sender: { id: "member-a" }, summary: "After restart" });
    const aAfter = restarted.society(firstId).snapshot();
    expect(restarted.societyLedger(secondId)).toEqual(bSnapshot.ledger);
    close(restarted);

    const again = open(root);
    expect(again.society(firstId).snapshot()).toEqual(aAfter);
    expect(again.societyLedger(firstId)).toEqual(aAfter.ledger);
    expect(again.society(secondId).snapshot()).toEqual(bSnapshot);
  });

  it("materializes dispatch for a colliding ID after the first society has persisted", () => {
    const root = rootDir();
    const first = open(root);
    populate(first.society("team/a"), "member-a");
    const aSnapshot = first.society("team/a").snapshot();
    expect(() => first.societyDispatch("team_a")).not.toThrow();
    first.processes.spawn({ id: "member-b", kind: "worker", identity: { role: "worker" } });
    first.processes.start("member-b");
    populate(first.society("team_a"), "member-b");
    first.societyDispatch("team_a").submitWork({ workItem: { id: "work-b", description: "Isolated work" } });
    close(first);

    const restarted = open(root);
    expect(() => restarted.societyDispatch("team/a")).not.toThrow();
    expect(() => restarted.societyDispatch("team_a")).not.toThrow();
    const grant = restarted.societyDispatch("team_a").dispatchItem("worker", "work-b");
    expect(grant?.assignment.memberId).toBe("member-b");
    expect(restarted.society("team/a").snapshot()).toEqual(aSnapshot);
    expect(restarted.societyLedger("team/a")).toEqual(aSnapshot.ledger);
    expect(restarted.societyLedger("team_a").every((event) => event.societyId === "team_a")).toBe(true);
  });

  it.each([
    ["team/a", "team_a"],
    ["x".repeat(120) + "a", "x".repeat(120) + "b"]
  ])("keeps legacy state for its recorded owner %s, never the colliding ID %s", (ownerId, otherId) => {
    const root = rootDir();
    const legacy = seedLegacy(root, ownerId);
    const first = open(root);

    // Read the non-owner first: asking for an ID must not claim another ID's files.
    expect(first.societyLedger(otherId)).toEqual([]);
    populate(first.society(otherId), "new-member");
    const otherSnapshot = first.society(otherId).snapshot();
    expect(readFileSync(legacy.ledgerPath, "utf8")).toBe(legacy.ledgerBytes);
    expect(readFileSync(legacy.snapshotPath, "utf8")).toBe(legacy.snapshotBytes);
    expect(first.society(ownerId).snapshot()).toEqual(legacy.society.snapshot());
    expect(first.societyLedger(ownerId)).toEqual(legacy.society.getLedger());
    first.society(ownerId).recordMessage({ sender: { id: "legacy-member" }, summary: "Legacy continuation" });
    const ownerSnapshot = first.society(ownerId).snapshot();
    expect(JSON.parse(readFileSync(legacy.snapshotPath, "utf8"))).toEqual(ownerSnapshot);
    expect(readFileSync(legacy.ledgerPath, "utf8").startsWith(legacy.ledgerBytes)).toBe(true);
    expect(first.societySummaries().map((summary) => summary.id).sort()).toEqual([ownerId, otherId].sort());
    close(first);

    const restarted = open(root);
    expect(restarted.society(ownerId).snapshot()).toEqual(ownerSnapshot);
    expect(restarted.societyLedger(ownerId)).toEqual(ownerSnapshot.ledger);
    expect(restarted.society(otherId).snapshot()).toEqual(otherSnapshot);
    expect(restarted.societyLedger(otherId)).toEqual(otherSnapshot.ledger);

    // Legacy suffixes are appended before joining: "." and ".." are valid IDs,
    // not directory navigation. Keep their pre-fix filenames readable too.
    for (const id of [".", ".."]) {
      const dot = seedLegacy(root, id);
      expect(restarted.society(id).snapshot()).toEqual(dot.society.snapshot());
      expect(restarted.societyLedger(id)).toEqual(dot.society.getLedger());
      expect(readFileSync(dot.snapshotPath, "utf8")).toBe(dot.snapshotBytes);
    }
  });

  it("retains an owned legacy ledger without a snapshot, but does not expose it to an alias", () => {
    const root = rootDir();
    const society = createSocietyScheduler({ societyId: "team/a" });
    populate(society, "legacy-member");
    const dir = path.join(root, "society");
    mkdirSync(dir, { recursive: true });
    const ledgerPath = path.join(dir, "team_a.jsonl");
    const bytes = society.getLedger().map((event) => JSON.stringify(event) + "\n").join("");
    writeFileSync(ledgerPath, bytes);
    const runtime = open(root);

    expect(runtime.societyLedger("team_a")).toEqual([]);
    expect(runtime.societyLedger("team/a")).toEqual(society.getLedger());
    populate(runtime.society("team_a"), "new-member");
    expect(readFileSync(ledgerPath, "utf8")).toBe(bytes);
  });

  it("retains an owned legacy snapshot without a ledger and routes an alias elsewhere", () => {
    const root = rootDir();
    const society = createSocietyScheduler({ societyId: "team/a", nowIso: () => new Date(NOW).toISOString() });
    populate(society, "legacy-member");
    const dir = path.join(root, "society");
    mkdirSync(dir, { recursive: true });
    const snapshotPath = path.join(dir, "team_a.snapshot.json");
    const bytes = JSON.stringify(society.snapshot()) + "\n";
    writeFileSync(snapshotPath, bytes);
    const runtime = open(root);

    expect(() => runtime.society("team_a")).not.toThrow();
    populate(runtime.society("team_a"), "new-member");
    expect(runtime.society("team/a").snapshot()).toEqual(society.snapshot());
    expect(readFileSync(snapshotPath, "utf8")).toBe(bytes);
  });

  it("refuses contradictory legacy ownership rather than importing mixed history", () => {
    const root = rootDir();
    const legacy = seedLegacy(root, "team/a");
    const foreign = createSocietyScheduler({ societyId: "team_a" });
    foreign.recordMessage({ sender: { id: "foreign" }, summary: "Foreign history" });
    const mixedBytes = legacy.ledgerBytes + foreign.getLedger().map((event) => JSON.stringify(event) + "\n").join("");
    writeFileSync(legacy.ledgerPath, mixedBytes);
    const runtime = open(root);

    for (const id of ["team/a", "team_a"]) {
      expect(() => runtime.societyLedger(id)).toThrow(/legacy society.*ownership/i);
      expect(() => runtime.society(id)).toThrow(/legacy society.*ownership/i);
    }
    expect(readFileSync(legacy.ledgerPath, "utf8")).toBe(mixedBytes);
    expect(readFileSync(legacy.snapshotPath, "utf8")).toBe(legacy.snapshotBytes);
  });
});
