import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createAgentSociety } from "./agent-communication.js";
import { FileSharedMemoryPlanePersistence, createSharedMemoryPlane, type CasConflict } from "./shared-memory-plane.js";

/**
 * Many writers on shared state: several plane instances over one directory (as separate processes would
 * be) append and compare-and-swap at once. Nothing may be lost, no version may repeat, and a counter
 * incremented by retrying writers must end at the number of increments.
 */
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const MEMBERS = Array.from({ length: 5 }, (_, i) => `w${i}`);
function plane(root: string, tag: string) {
  let n = 0;
  return createSharedMemoryPlane({
    society: createAgentSociety({
      id: "soc", purpose: "writers",
      members: MEMBERS.map((agentId) => ({ endpoint: { id: `ep_${agentId}`, kind: "agent" as const, agentId }, role: "member" })),
      createdAt: "2026-01-01T00:00:00.000Z"
    }),
    policy: { scopes: { private: { read: true, write: true }, society: { read: true, write: true }, shared: { read: true, write: true } }, societyId: "soc", tenantId: "t" },
    persistence: new FileSharedMemoryPlanePersistence(root),
    idGen: (prefix) => `${prefix}_${tag}_${++n}`
  });
}
const ctx = (agentId: string) => ({ agentId, societyId: "soc", tenantId: "t" });
const isConflict = (r: unknown): r is CasConflict => typeof r === "object" && r !== null && (r as { conflict?: boolean }).conflict === true;

describe("shared state with concurrent writers across plane instances", () => {
  it("40 appends from 5 instances: every record kept, every version distinct", { timeout: 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-writers-"));
    roots.push(root);
    const planes = MEMBERS.map((m) => plane(root, m));
    const receipts = await Promise.all(Array.from({ length: 40 }, (_, i) => {
      const w = i % 5;
      return planes[w]!.appendShared({ content: `fact-${i}`, tags: ["fact"] }, ctx(MEMBERS[w]!));
    }));
    expect(new Set(receipts.map((r) => r.provenance.version)).size).toBe(40);
    const fresh = plane(root, "reader");
    const hits = await fresh.retrieve("fact", ctx("w0"), 100);
    expect(new Set(hits.map((h) => h.content)).size).toBe(40);
  });

  it("20 writers retrying a compare-and-swap on one record: each version has exactly one winner, none is lost", { timeout: 60_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-writers-"));
    roots.push(root);
    const planes = MEMBERS.map((m) => plane(root, m));
    const seed = await planes[0]!.appendShared({ content: "seed", tags: ["counter"] }, ctx("w0"));
    const wonAt: number[] = [];
    const write = async (w: number): Promise<void> => {
      const p = planes[w % 5]!;
      const c = ctx(MEMBERS[w % 5]!);
      let expected = seed.provenance.version;
      for (let attempt = 0; attempt < 100; attempt++) {
        const result = await p.casReplace(seed.id, expected, { content: `writer-${w}`, tags: ["counter"] }, c);
        if (!isConflict(result)) { wonAt.push(expected); return; }
        expect(result.reason).toBe("stale-version");
        expected = result.actualVersion;
      }
      throw new Error(`writer ${w} never won`);
    };
    await Promise.all(Array.from({ length: 20 }, (_, w) => write(w)));
    // 20 successes, each against a different version: nothing overwrote a version another writer had won
    expect(new Set(wonAt).size).toBe(20);
    const check = plane(root, "check");
    const after = await check.casReplace(seed.id, 0, { content: "late", tags: ["counter"] }, ctx("w0"));
    expect(after).toMatchObject({ conflict: true, actualVersion: expect.any(Number) });
    expect((after as CasConflict).actualVersion).toBeGreaterThan(Math.max(...wonAt));
  });
});
