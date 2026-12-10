import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MemorySnapshotBundle } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// Erased-list r3 (P3), reversed by r4 (P1-3): the scrub that follows a restore reads the erased-id list by id alone. A record id is the
// table's primary key, so an id erased under one organization names that record whatever organization a bundle files its history under:
// the scrub takes every listed id the bundle names, never narrowed by the bundle's own organizations. The names are synthetic.

const ADMIN = { userId: "platform-admin" } as const;
const ANA = "Ana keeps ERASURE_CANARY_R3_ORG";
const BO_HISTORY = "Bo keeps BO_OWN_HISTORY_R3";

async function scratch<T>(run: (a: string, b: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-erased-org-"));
  try {
    return await run(join(dir, "a"), join(dir, "b"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Bo's bundle (organization globex) names `id` in its log and in a link, and holds no live record with that id. */
async function boBundleNaming(dir: string, id: string): Promise<MemorySnapshotBundle> {
  const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy: "multi-tenant" });
  const named = await store.put({ scope: "user", orgId: "globex", ownerId: "bo", content: BO_HISTORY, tags: [], importance: 0.5 });
  const plain = await store.put({ scope: "user", orgId: "globex", ownerId: "bo", content: "Bo keeps a plain note", tags: [], importance: 0.5 });
  await store.createLink({ sourceId: plain.id, targetId: named.id, kind: "supports", label: "bo-link-label" });
  const bundle: MemorySnapshotBundle = JSON.parse(JSON.stringify(await store.exportSnapshot()).split(named.id).join(id));
  store.close();
  return { ...bundle, records: bundle.records.filter((record) => record.id !== id) };
}

describe("a restore scrubs every listed id the bundle names, whatever organization the erase listed (erased-list r4, P1-3)", () => {
  it("an id erased under Ana's org is scrubbed from a bundle's log history and links of that id, in any organization", { timeout: 60_000 }, async () => {
    await scratch(async (aDir, bDir) => {
      const target = await SqliteMemoryStore.open(join(bDir, "mem.db"), { tenancy: "multi-tenant" });
      const ana = await target.put({ scope: "user", orgId: "acme", ownerId: "ana", content: ANA, tags: [], importance: 0.5 });
      expect(await target.delete(ana.id, { allTenants: true, actor: ADMIN, redactContent: true })).toBe(true);
      await target.redactMemoryOperations(ana.id);
      const bundle = await boBundleNaming(aDir, ana.id);
      expect(JSON.stringify(bundle)).toContain(BO_HISTORY); // the bundle names the id in Bo's history
      expect(bundle.records.map((record) => record.id)).not.toContain(ana.id);

      await target.restoreSnapshot(bundle, { actor: ADMIN, allowFingerprintMismatch: true, allowOrgRehome: true });
      const log = JSON.stringify(await target.listOperations(undefined, { allTenants: true }));
      expect(log).not.toContain(BO_HISTORY); // the id is erased: its log entries leave whatever organization they are filed under
      expect(JSON.stringify(await target.listLinks(undefined, { allTenants: true }))).not.toContain("bo-link-label"); // and so does its link
      expect(log).not.toContain("ERASURE_CANARY_R3_ORG");
      target.close();
    });
  });

  it("an id erased for every organization (the bundle's own list) is still scrubbed from Bo's history", { timeout: 60_000 }, async () => {
    await scratch(async (aDir, bDir) => {
      const target = await SqliteMemoryStore.open(join(bDir, "mem.db"), { tenancy: "multi-tenant" });
      const bundle = await boBundleNaming(aDir, "mem_r3-carried-everywhere");
      await target.restoreSnapshot({ ...bundle, erasedIds: ["mem_r3-carried-everywhere"] }, { actor: ADMIN, allowFingerprintMismatch: true, allowOrgRehome: true });
      expect(JSON.stringify(await target.listOperations(undefined, { allTenants: true }))).not.toContain(BO_HISTORY);
      expect(JSON.stringify(await target.listLinks(undefined, { allTenants: true }))).not.toContain("bo-link-label");
      expect(await target.erasedIds()).toEqual(["mem_r3-carried-everywhere"]);
      target.close();
    });
  });
});
