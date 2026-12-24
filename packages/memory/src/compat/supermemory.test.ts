import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { SupermemoryCompat } from "./supermemory.js";

describe("SupermemoryCompat (Drop-in Supermemory API)", () => {
  it("supports add, search, profile({ static, dynamic, searchResults }), strict containerTag isolation, secret redaction, and cryptographic forget", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const sm = new SupermemoryCompat(store, { orgId: "org-atlas", agentId: "agent-sm" });
    const fakeSecret = "sk_live_" + "a1B2c3D4e5F6g7H8i9J0k1L2";

    const r1 = await sm.add({
      content: "Standing rule: always use pnpm and strict TypeScript mode.",
      containerTag: "team-alpha",
      kind: "preference",
      tags: ["standing-directive"]
    });
    expect(r1.status).toBe("stored");
    expect(r1.containerTag).toBe("team-alpha");

    const r2 = await sm.add({
      content: `Currently debugging CobaltWorker retry queue with token ${fakeSecret}.`,
      containerTag: "team-alpha",
      kind: "working"
    });
    expect(r2.redactedFindingCount).toBeGreaterThanOrEqual(1);
    expect(r2.content).not.toContain(fakeSecret);

    // Different containerTag MUST be completely isolated!
    const rOther = await sm.add({
      content: "Team Beta secret roadmap: migrating billing to Aurora.",
      containerTag: "team-beta",
      kind: "semantic"
    });

    // Search scoped to team-alpha returns alpha records and ZERO team-beta records
    const searchAlpha = await sm.search({ q: "CobaltWorker Aurora roadmap", containerTag: "team-alpha" });
    expect(searchAlpha.results.length).toBeGreaterThanOrEqual(1);
    expect(searchAlpha.results.every((hit) => hit.containerTag === "team-alpha")).toBe(true);
    expect(JSON.stringify(searchAlpha)).not.toContain("Aurora");

    // Profile returns Supermemory-shaped { profile: { static, dynamic }, searchResults }
    const prof = await sm.profile({ containerTag: "team-alpha", q: "pnpm TypeScript" });
    expect(prof.profile.static.some((s) => s.includes("pnpm"))).toBe(true);
    expect(prof.profile.dynamic.some((d) => d.includes("CobaltWorker"))).toBe(true);
    expect(prof.searchResults.length).toBeGreaterThanOrEqual(1);

    // Cross-container forget MUST fail closed (refuse deleting team-beta record from team-alpha!)
    const crossForget = await sm.forget({ id: rOther.id, containerTag: "team-alpha" });
    expect(crossForget.erased).toBe(false);
    expect(crossForget.erasedCount).toBe(0);

    // Same-container forget cryptographically erases the record
    const ownForget = await sm.forget({ id: r2.id, containerTag: "team-alpha" });
    expect(ownForget.erased).toBe(true);
    expect(ownForget).toMatchObject({ verified: true, cryptographicErasure: false });

    const afterForget = await sm.search({ q: "CobaltWorker", containerTag: "team-alpha" });
    expect(afterForget.results.some((hit) => hit.id === r2.id)).toBe(false);
  });

  it("fails closed when containerTag is missing or invalid", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const sm = new SupermemoryCompat(store);

    await expect(sm.add({ content: "test", containerTag: "   " })).rejects.toThrow(TypeError);
    await expect(sm.search({ q: "test" })).rejects.toThrow(/containerTag/u);
  });
});
