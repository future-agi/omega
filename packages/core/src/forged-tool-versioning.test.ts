import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeForgedToolRecord, compileForgedToolDefinition } from "./forged-tool-persistence.js";
import { VersionedFileForgedToolStore, VersionedForgedToolLog } from "./forged-tool-versioning.js";

describe("forged-tool-versioning (keep old versions + rollback)", () => {
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "omega-versioning-")); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const v1 = makeForgedToolRecord({ name: "gun", description: "musket", code: "const gun = () => ({ shots: 1 });" });
  const v2 = makeForgedToolRecord({ name: "gun", description: "revolver", code: "const gun = () => ({ shots: 6 });" });
  const v3 = makeForgedToolRecord({ name: "gun", description: "auto", code: "const gun = () => ({ shots: 30 });" });

  it("retains EVERY version; current is the newest; old versions are not discarded", () => {
    const log = new VersionedForgedToolLog();
    expect(log.saveVersion(v1)).toBe(1);
    expect(log.saveVersion(v2)).toBe(2);
    expect(log.saveVersion(v3)).toBe(3);

    expect(log.versionsOf("gun").map((r) => r.version)).toEqual([1, 2, 3]); // all kept
    expect(log.currentOf("gun")?.description).toBe("auto"); // newest current
    expect(log.versionsOf("gun")[0]?.description).toBe("musket"); // the OLD gun is still in the armory
  });

  it("ROLLBACK makes an old version current again, keeping the newer ones available", () => {
    const log = new VersionedForgedToolLog();
    log.saveVersion(v1); log.saveVersion(v2); log.saveVersion(v3);

    const back = log.rollback("gun", 1);
    expect(back?.record.description).toBe("musket");
    expect(back).toMatchObject({ rolledBack: true, tested: false, failedTests: [] }); // these versions store no tests
    expect(log.currentOf("gun")?.version).toBe(1); // current is the old gun again
    expect(log.versionsOf("gun").map((r) => r.version)).toEqual([1, 2, 3]); // v2/v3 NOT lost
    // and we can roll forward again
    expect(log.rollback("gun", 3)?.record.description).toBe("auto");
  });

  it("file-backed store persists lineage across instances and load() returns the current code that RUNS", async () => {
    const path = join(dir, "versioned.json");
    const store = new VersionedFileForgedToolStore(path);
    store.save([v1]);
    store.save([v2]); // code changed → new version
    store.save([v2]); // same code → NOT a new version (no churn)

    const reopened = new VersionedFileForgedToolStore(path);
    expect(reopened.versionsOf("gun").map((r) => r.version)).toEqual([1, 2]); // exactly two versions, not three

    const current = reopened.load();
    expect(current).toHaveLength(1);
    const def = compileForgedToolDefinition(current[0]!);
    expect(def).not.toBeNull();
    // current is the revolver (v2) — and it actually runs.
    await expect(def!.execute({} as never, {} as never) as Promise<{ shots: number }>).resolves.toEqual({ shots: 6 });

    // rollback persists, and a third instance sees the rolled-back current.
    reopened.rollback("gun", 1);
    const third = new VersionedFileForgedToolStore(path);
    expect(third.load()[0]?.description).toBe("musket");
  });

  it("SOCIETY SHARING: two members on one shared store never clobber each other (re-read before save)", () => {
    // Models the TB society: every member's forge points at ONE shared store path. Member B saving its tool
    // must NOT wipe member A's tool — VersionedFileForgedToolStore re-reads the latest lineage before appending.
    const path = join(dir, "society-shared.json");
    const toolA = makeForgedToolRecord({ name: "parse_spectrum", description: "A's tool", code: "const parse_spectrum = (i) => ({ ok: true });" });
    const toolB = makeForgedToolRecord({ name: "fit_lorentzian", description: "B's tool", code: "const fit_lorentzian = (i) => ({ ok: true });" });

    // Member A and Member B each load the shared store at construction (both initially empty), as separate procs would.
    const memberA = new VersionedFileForgedToolStore(path);
    const memberB = new VersionedFileForgedToolStore(path);

    memberA.save([toolA]); // A forges + persists
    memberB.save([toolB]); // B forges + persists — re-reads first, so A's tool survives

    const shared = new VersionedFileForgedToolStore(path).load();
    const names = shared.map((r) => r.name).sort();
    expect(names).toEqual(["fit_lorentzian", "parse_spectrum"]); // BOTH present — no clobber
  });
});
