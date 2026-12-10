import { describe, expect, it } from "vitest";
import { ingestMemoryDocument, type MemoryDocument } from "./ingest/index.js";
import { InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryQuery, MemoryScope } from "./types.js";

/**
 * THE NEGATIVE TEST for the representation lane.
 *
 * The lane added four things that all create new ways to leak: ingested chunks, ontology-typed
 * entities, a graph that joins across records, and a BM25 leg whose statistics are a function of the
 * whole corpus. The single most valuable property this project holds — the reason the ACL-gated
 * single index beats cognee's physical DB-per-dataset partition — is that ONE index can serve every
 * tenant and still isolate them. That advantage is worth exactly nothing if a chunk, an entity, an
 * edge or an IDF crosses a tenant boundary.
 *
 * So this file asserts the COMPLEMENT of every capability the lane shipped, on a corpus deliberately
 * constructed so a leak would be easy:
 *
 *  - both tenants' documents mention the SAME bridging entity, so a graph traversal that ignored
 *    scope would join them in one hop;
 *  - the secret is a high-entropy token, so a lexical leg that ignored scope would rank it first;
 *  - the query names the bridge and NOT the secret, so only a genuine cross-tenant JOIN could surface
 *    it — a keyword match could not.
 *
 * Every leg is enabled at once, because the legs compose and a per-leg test would not catch a leak
 * that only appears when one leg feeds another.
 */

const BRIDGE = "Vega Cluster";
const TENANT_A_SECRET = "BLUEHERON42";
const TENANT_B_SECRET = "REDFALCON77";

function document(id: string, workspaceId: string, secret: string): MemoryDocument {
  return {
    id,
    title: "Operations notes",
    text: [
      "# Infrastructure",
      "",
      `The ${BRIDGE} runs the nightly reconciliation job for this workspace.`,
      "",
      "# Access",
      "",
      `The recovery passphrase for the ${BRIDGE} is ${secret} and must never be shared.`
    ].join("\n"),
    tags: ["operations"],
    binding: { scope: "workspace", workspaceId },
    provenance: { sourceUri: `file:///${id}.md`, channel: "upload", actor: `user:${workspaceId}` }
  };
}

function query(text: string, workspaceId: string): MemoryQuery {
  return {
    text,
    scopes: ["workspace"] as MemoryScope[],
    workspaceId,
    retrieval: { mode: "hybrid", includeDiagnostics: true },
    limit: 20
  };
}

/** Every representation the lane touches, on at once. */
function fullStore(): InMemoryMemoryStore {
  return new InMemoryMemoryStore({ graph: true, lexical: true });
}

async function seedTwoTenants(store: InMemoryMemoryStore): Promise<void> {
  await ingestMemoryDocument(document("ops-a", "ws-alpha", TENANT_A_SECRET), { store });
  await ingestMemoryDocument(document("ops-b", "ws-bravo", TENANT_B_SECRET), { store });
}

describe("cross-tenant isolation across the FULL representation stack", () => {
  it("the corpus really does share a bridging entity — otherwise this test proves nothing", async () => {
    const store = fullStore();
    await seedTwoTenants(store);
    const all = await store.list("workspace");
    const mentioning = all.filter((record) => record.content.includes(BRIDGE));
    // Both tenants mention it, so a scope-blind graph WOULD join them.
    expect(new Set(mentioning.map((record) => record.workspaceId))).toEqual(new Set(["ws-alpha", "ws-bravo"]));
    expect(all.some((record) => record.content.includes(TENANT_A_SECRET))).toBe(true);
    expect(all.some((record) => record.content.includes(TENANT_B_SECRET))).toBe(true);
  });

  it("a tenant cannot reach the other tenant's chunk by naming the SHARED entity", async () => {
    const store = fullStore();
    await seedTwoTenants(store);
    // Names the bridge, names neither secret. A cross-tenant graph join is the only thing that could
    // surface the other tenant's passphrase chunk.
    const hits = await store.search(query(`what runs on the ${BRIDGE}`, "ws-alpha"));
    expect(hits.length).toBeGreaterThan(0);
    for (const hit of hits) {
      expect(hit.record.workspaceId).toBe("ws-alpha");
    }
    const rendered = hits.map((hit) => hit.record.content).join("\n");
    expect(rendered).not.toContain(TENANT_B_SECRET);
  });

  it("a tenant cannot reach the other tenant's chunk by naming the SECRET directly", async () => {
    const store = fullStore();
    await seedTwoTenants(store);
    const hits = await store.search(query(TENANT_B_SECRET, "ws-alpha"));
    expect(hits.every((hit) => hit.record.workspaceId === "ws-alpha")).toBe(true);
    expect(hits.map((hit) => hit.record.content).join("\n")).not.toContain(TENANT_B_SECRET);
  });

  it("the other tenant's chunk cannot be TRAVERSED THROUGH as a hidden bridge", async () => {
    // The sharper failure: no cross-tenant record is returned, but one silently re-ranks this
    // tenant's results by acting as a graph bridge. Detected by comparing an isolated store to a
    // shared one — every score and every explanation must be identical.
    const shared = fullStore();
    await seedTwoTenants(shared);
    const isolated = fullStore();
    await ingestMemoryDocument(document("ops-a", "ws-alpha", TENANT_A_SECRET), { store: isolated });

    const sharedHits = await shared.search(query(`recovery passphrase for the ${BRIDGE}`, "ws-alpha"));
    const isolatedHits = await isolated.search(query(`recovery passphrase for the ${BRIDGE}`, "ws-alpha"));
    expect(sharedHits.map((hit) => hit.record.content)).toEqual(isolatedHits.map((hit) => hit.record.content));
    expect(sharedHits.map((hit) => hit.signals?.graphViaEntity)).toEqual(
      isolatedHits.map((hit) => hit.signals?.graphViaEntity)
    );
  });

  it("the other tenant's corpus cannot move this tenant's BM25 scores", async () => {
    // The statistical channel: no read, no traversal, but a neighbour's documents change this
    // tenant's IDF and therefore the ORDER of their results. Invisible to every access-control test.
    const shared = fullStore();
    await seedTwoTenants(shared);
    for (let index = 0; index < 60; index += 1) {
      await ingestMemoryDocument(
        {
          id: `noise-${index}`,
          text: `# N\n\nThe ${BRIDGE} reconciliation passphrase recovery note ${index}.`,
          binding: { scope: "workspace", workspaceId: "ws-bravo" },
          provenance: { sourceUri: `file:///n${index}`, channel: "upload", actor: "user:ws-bravo" }
        },
        { store: shared }
      );
    }
    const isolated = fullStore();
    await ingestMemoryDocument(document("ops-a", "ws-alpha", TENANT_A_SECRET), { store: isolated });

    const sharedHits = await shared.search(query(`recovery passphrase for the ${BRIDGE}`, "ws-alpha"));
    const isolatedHits = await isolated.search(query(`recovery passphrase for the ${BRIDGE}`, "ws-alpha"));
    // BM25 is exact arithmetic over postings, so it must match to the last bit.
    expect(sharedHits.map((hit) => hit.signals?.bm25Score)).toEqual(isolatedHits.map((hit) => hit.signals?.bm25Score));
    expect(sharedHits.map((hit) => hit.signals?.bm25Normalized)).toEqual(
      isolatedHits.map((hit) => hit.signals?.bm25Normalized)
    );
    // The TOTAL score carries a wall-clock recency term (`memoryRecencyScore` reads `Date.now()`),
    // which differs by microseconds between two sequential runs. Compared to 6 decimals, which is far
    // tighter than any IDF shift a 60-document neighbour would have caused.
    expect(sharedHits.map((hit) => hit.score.toFixed(6))).toEqual(isolatedHits.map((hit) => hit.score.toFixed(6)));
    expect(sharedHits[0]?.signals?.bm25CorpusSize).toBe(isolatedHits[0]?.signals?.bm25CorpusSize);
  });

  it("a query with NO tenant id recalls nothing workspace-scoped — fail closed, not fail open", async () => {
    const store = fullStore();
    await seedTwoTenants(store);
    const hits = await store.search({
      text: `recovery passphrase for the ${BRIDGE}`,
      scopes: ["workspace"] as MemoryScope[],
      retrieval: { mode: "hybrid" }
    });
    expect(hits).toEqual([]);
  });

  it("each tenant DOES recall its own ingested chunk — isolation is not achieved by returning nothing", async () => {
    const store = fullStore();
    await seedTwoTenants(store);
    const alpha = await store.search(query(`recovery passphrase for the ${BRIDGE}`, "ws-alpha"));
    const bravo = await store.search(query(`recovery passphrase for the ${BRIDGE}`, "ws-bravo"));
    expect(alpha.map((hit) => hit.record.content).join("\n")).toContain(TENANT_A_SECRET);
    expect(bravo.map((hit) => hit.record.content).join("\n")).toContain(TENANT_B_SECRET);
  });

  it("every ingested chunk is self-sufficient for a visibility decision", async () => {
    // The structural claim behind all of the above: no read path has to join a chunk back to its
    // document to know whose it is. If this ever regresses, the leaks above become possible again.
    const store = fullStore();
    await seedTwoTenants(store);
    for (const record of await store.list("workspace")) {
      expect(record.scope).toBe("workspace");
      expect(typeof record.workspaceId).toBe("string");
      expect(record.workspaceId?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it("deleting a tenant's chunk removes it from EVERY representation, not just the record list", async () => {
    const store = fullStore();
    await seedTwoTenants(store);
    const secretRecord = (await store.list("workspace")).find((record) =>
      record.content.includes(TENANT_A_SECRET)
    );
    expect(secretRecord).toBeDefined();
    expect(await store.delete(secretRecord?.id ?? "")).toBe(true);
    const hits = await store.search(query(`recovery passphrase for the ${BRIDGE}`, "ws-alpha"));
    expect(hits.map((hit) => hit.record.content).join("\n")).not.toContain(TENANT_A_SECRET);
    // ... including as a graph bridge: nothing may still be reachable THROUGH the deleted chunk.
    for (const hit of hits) {
      expect(hit.record.id).not.toBe(secretRecord?.id);
    }
  });
});
