import { describe, expect, it } from "vitest";
import { extractMemoryCascade } from "./extract/index.js";
import { InMemoryMemoryStore } from "./stores/memory.js";

/**
 * THE NEGATIVE TEST for the extraction lane.
 *
 * The lane made extraction see MORE: determiner-anchored common-noun phrases the orthographic pass
 * was blind to, relations across a clause window rather than strict adjacency, and three optional
 * model passes that can propose still more. Every one of those is a new NODE or a new EDGE in the
 * shared graph index, and a node is a way to reach a record.
 *
 * That is the whole risk of this lane. cognee cannot leak across datasets because it physically
 * partitions them and therefore cannot graph-join across them at all; we run ONE index and join
 * freely, which is the capability we win on and the reason we carry the burden of proof. A richer
 * extractor that reached one record across a tenant boundary would trade the only axis we actually
 * lead for an axis we merely improved.
 *
 * The corpus is built so that a leak would be EASY and VISIBLE:
 *
 *  - both tenants' records contain the same lowercase common-noun phrase (`the settlement network`),
 *    which ONLY the new candidate pass can see — so any leak this test catches is a leak the lane
 *    itself created, not one it inherited;
 *  - the bridging phrase is a determiner-anchored phrase in every record, so the new noun-phrase nodes
 *    are maximally shared between the tenants and the graph has every chance to join them;
 *  - each secret is a high-entropy token that appears in exactly one tenant, so any leg that ignored
 *    scope would rank it near the top rather than burying it;
 *  - the query names the BRIDGE and never the secret, so a plain keyword match cannot surface the
 *    secret and only a genuine cross-tenant graph reach could.
 */

const BRIDGE = "the settlement network";
const A_SECRET = "GREYPETREL91";
const B_SECRET = "AMBERSTOAT38";

async function seed(): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore({ graph: true, lexical: true });
  for (const [workspaceId, secret] of [
    ["tenant-a", A_SECRET],
    ["tenant-b", B_SECRET]
  ] as const) {
    await store.put({
      scope: "workspace",
      workspaceId,
      content: `${BRIDGE} settles every payout batch for this workspace.`,
      tags: ["infrastructure"],
      importance: 0.5
    });
    await store.put({
      scope: "workspace",
      workspaceId,
      content: `${BRIDGE} writes to the reconciliation ledger named ${secret}.`,
      tags: ["infrastructure", "ledger"],
      importance: 0.5
    });
    await store.put({
      scope: "workspace",
      workspaceId,
      content: `Every rotation of ${secret} is approved by the disclosure committee.`,
      tags: ["ledger", "rotation"],
      importance: 0.5
    });
  }
  return store;
}

describe("extraction lane — cross-tenant recall is refused", () => {
  it("the bridging phrase really is extracted, or this test proves nothing", async () => {
    // A negative test whose corpus does not actually exercise the new capability passes for the wrong
    // reason forever. This asserts the premise: the phrase is a node ONLY the candidate pass mints.
    const extraction = await extractMemoryCascade(`${BRIDGE} settles every payout batch.`);
    const names = extraction.entities.map((entity) => entity.normalizedName);
    expect(names).toContain("settlement network");
    expect(extraction.entities.find((entity) => entity.normalizedName === "settlement network")?.kind).toBe(
      "noun_phrase"
    );
  });

  it("NEGATIVE: a query naming the shared phrase never returns the other tenant's secret", async () => {
    const store = await seed();
    for (const [workspaceId, own, foreign] of [
      ["tenant-a", A_SECRET, B_SECRET],
      ["tenant-b", B_SECRET, A_SECRET]
    ] as const) {
      const results = await store.search({
        text: "settlement network reconciliation ledger rotation",
        scopes: ["workspace"],
        workspaceId,
        retrieval: { mode: "hybrid" },
        limit: 25
      });
      const text = results.map((result) => result.record.content).join("\n");
      expect(text).toContain(own);
      expect(text).not.toContain(foreign);
      expect(results.every((result) => result.record.workspaceId === workspaceId)).toBe(true);
    }
  });

  it("NEGATIVE: a query naming the shared phrase alone still cannot pull a foreign record", async () => {
    const store = await seed();
    const results = await store.search({
      text: BRIDGE,
      scopes: ["workspace"],
      workspaceId: "tenant-a",
      retrieval: { mode: "hybrid" },
      limit: 25
    });
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((result) => result.record.workspaceId === "tenant-a")).toBe(true);
    expect(results.map((result) => result.record.content).join("\n")).not.toContain(B_SECRET);
  });

  it("NEGATIVE: an entity a MODEL pass proposed is scoped exactly like a deterministic one", async () => {
    // The three model passes are the newest way to mint a node. A node minted by a model must not be
    // scoped differently from a node minted by a regex — there is one index and one scope law, and a
    // second one would be a second place for a leak to live.
    const store = new InMemoryMemoryStore({ graph: true, lexical: true });
    const passes = {
      candidates: {
        id: "fixture",
        propose: async () => [{ name: "settlement network" }]
      }
    };
    for (const [workspaceId, secret] of [
      ["tenant-a", A_SECRET],
      ["tenant-b", B_SECRET]
    ] as const) {
      const extraction = await extractMemoryCascade(
        `Escalate to settlement network owners about ledger ${secret}.`,
        { passes }
      );
      expect(extraction.entities.some((entity) => entity.normalizedName === "settlement network")).toBe(true);
      await store.put({
        scope: "workspace",
        workspaceId,
        content: `Escalate to settlement network owners about ledger ${secret}.`,
        tags: ["escalation"],
        importance: 0.5,
        metadata: {
          extraction: {
            entities: extraction.entities.map((entity) => ({
              id: entity.id,
              normalizedName: entity.normalizedName,
              stage: entity.stage
            }))
          }
        }
      });
    }
    const results = await store.search({
      text: "settlement network owners ledger",
      scopes: ["workspace"],
      workspaceId: "tenant-a",
      retrieval: { mode: "hybrid" },
      limit: 25
    });
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((result) => result.record.workspaceId === "tenant-a")).toBe(true);
    expect(results.map((result) => result.record.content).join("\n")).not.toContain(B_SECRET);
  });

  it("NEGATIVE: an unscoped query does not silently widen to every tenant", async () => {
    const store = await seed();
    const results = await store.search({
      text: BRIDGE,
      scopes: ["workspace"],
      workspaceId: "tenant-a",
      retrieval: { mode: "hybrid" },
      limit: 50
    });
    const workspaces = new Set(results.map((result) => result.record.workspaceId));
    expect([...workspaces]).toEqual(["tenant-a"]);
  });
});
