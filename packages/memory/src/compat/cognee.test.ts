import { describe, expect, it } from "vitest";
import { recordActionEpisode, type LivingTenantBinding } from "../living/action-ledger.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { CogneeCompat } from "./cognee.js";

const TENANT: LivingTenantBinding = {
  orgId: "org-atlas",
  workspaceId: "ws-graph",
  agentId: "agent-cognee",
  ownerId: "dev-101"
};

describe("CogneeCompat (Drop-in Cognee ECL + Memify without graph paywalls)", () => {
  it("runs add -> cognify -> memify -> search(GRAPH_COMPLETION|CHUNKS|SUMMARIES|PROCEDURAL) -> prune", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const cognee = new CogneeCompat(store, {
      defaultTenant: TENANT,
      now: () => "2026-12-03T12:00:00.000Z"
    });
    const fakeSecret = "sk_live_" + "a1B2c3D4e5F6g7H8i9J0k1L2";

    // 1. Add dataset chunks (including a secret that MUST be redacted)
    const added = await cognee.add(
      [
        `VegaCluster runs NightlyIndexJob using CobaltDB (key ${fakeSecret}).`,
        "NightlyIndexJob exports Parquet snapshots to HeliosBucket.",
        "HeliosBucket triggers AlertRouter when snapshots exceed 50GB."
      ],
      { datasetName: "infra_ops" }
    );
    expect(added.addedCount).toBe(3);
    expect(added.redactedFindingCount).toBeGreaterThanOrEqual(1);

    // Also record an ActionEpisode so memify() distills a procedural playbook
    await recordActionEpisode(store, TENANT, {
      episodeId: "ep-vega-drain",
      goal: "Drain VegaCluster before NightlyIndexJob maintenance",
      actions: [
        { tool: "shell", argsSummary: "kubectl cordon vega-node-1", status: "ok" },
        { tool: "shell", argsSummary: "kubectl drain vega-node-1 --ignore-daemonsets", status: "ok" }
      ],
      resolution: "Cordon then drain with --ignore-daemonsets before maintenance",
      outcome: "success"
    });

    // 2. Cognify builds deterministic graph + entity resolution + reconciliation at $0 cost
    const cognified = await cognee.cognify({ datasetName: "infra_ops" });
    expect(cognified.indexedRecords).toBe(3);
    expect(cognified.entityCount).toBeGreaterThanOrEqual(3);
    expect(cognified.relationCount).toBeGreaterThanOrEqual(1);

    // 3. Memify composes runLivingReconciliation() (Dreaming + playbook distillation)
    const memified = await cognee.memify({ datasetName: "infra_ops" });
    expect(memified.dreamReceipt.dreamId).toBeTruthy();
    expect(memified.distilledPlaybooks.length).toBeGreaterThanOrEqual(1);

    // 4. Search across all 4 Cognee query types
    const graphHits = await cognee.search({
      queryText: "VegaCluster",
      queryType: "GRAPH_COMPLETION",
      datasetName: "infra_ops"
    });
    expect(graphHits.length).toBeGreaterThanOrEqual(1);
    expect(graphHits[0]!.queryType).toBe("GRAPH_COMPLETION");
    expect(JSON.stringify(graphHits)).not.toContain(fakeSecret);

    const chunkHits = await cognee.search({
      queryText: "Parquet snapshots HeliosBucket",
      queryType: "CHUNKS",
      datasetName: "infra_ops"
    });
    expect(chunkHits.length).toBeGreaterThanOrEqual(1);

    const summaryHits = await cognee.search({
      queryText: "VegaCluster",
      queryType: "SUMMARIES",
      datasetName: "infra_ops"
    });
    expect(summaryHits.length).toBeGreaterThanOrEqual(1);

    const proceduralHits = await cognee.search({
      queryText: "Drain VegaCluster maintenance",
      queryType: "PROCEDURAL",
      datasetName: "infra_ops"
    });
    expect(proceduralHits.length).toBeGreaterThanOrEqual(1);
    expect(proceduralHits[0]!.text).toContain("VegaCluster");

    // 5. Prune erases the dataset
    const pruned = await cognee.prune({ datasetName: "infra_ops" });
    // memify() merged a summary away; its text stays in the change history, so the answer is not a full success.
    expect(pruned).toMatchObject({ verified: false, cryptographicErasure: false });
    expect(pruned.unfinished!.every(({ recordDeleted }) => recordDeleted)).toBe(true);
    expect(pruned.erasedCount + pruned.unfinished!.length).toBeGreaterThanOrEqual(3);

    const afterPrune = await cognee.search({
      queryText: "HeliosBucket",
      queryType: "CHUNKS",
      datasetName: "infra_ops"
    });
    expect(afterPrune).toHaveLength(0);
  });
});
