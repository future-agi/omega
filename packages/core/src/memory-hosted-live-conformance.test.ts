import { describe, expect, it } from "vitest";

/**
 * The nine-store view of the hosted live-conformance runner: the eight stores in `@omega/memory` plus
 * Vertex AI Vector Search, which lives in this package. Runs with an empty environment and the
 * Vertex fake; it proves the runner's gating, not the service. The module loads inside each test so a
 * missing module fails by name.
 */
const load = async () => import("./memory-hosted-live-conformance.js");

const NINE = ["neptune", "neptune-analytics", "turbopuffer", "upstash-vector", "azure-ai-search", "databricks-vector-search", "s3-vectors", "mochow", "vertex-vector-search"];

describe("nine-store hosted live conformance", () => {
  it("covers all nine stores and skips each, naming its missing variable, with an empty environment", async () => {
    const { runAllHostedLiveConformance } = await load();
    const summary = await runAllHostedLiveConformance({ env: {} });
    expect(summary.stores.map((row) => row.store)).toEqual(NINE);
    expect(summary.counts).toEqual({ PASS: 0, FAIL: 0, SKIPPED: 9 });
    expect(summary.stores.find((row) => row.store === "vertex-vector-search")?.missing).toContain("OMEGA_TEST_VVS_INDEX");
  }, 60_000);

  it("names Vertex's account, resource and variables in the requirements table", async () => {
    const { describeAllHostedLiveRequirements } = await load();
    const vertex = describeAllHostedLiveRequirements().find((row) => row.store === "vertex-vector-search");
    expect(vertex?.variables).toEqual(expect.arrayContaining(["OMEGA_TEST_VVS_INDEX", "OMEGA_TEST_VVS_ENDPOINT", "OMEGA_TEST_VVS_DEPLOYED_ID", "OMEGA_TEST_VVS_PUBLIC_DOMAIN"]));
  });

  it("runs the kit against the Vertex fake when its variables are present and cleans up what it wrote", async () => {
    const { runAllHostedLiveConformance } = await load();
    const { createVertexVectorSearchFakeService } = await import("./memory-vertex-vector-search-fake.js");
    const service = createVertexVectorSearchFakeService();
    const summary = await runAllHostedLiveConformance({
      env: {
        OMEGA_TEST_VVS_INDEX: service.indexName,
        OMEGA_TEST_VVS_ENDPOINT: service.endpointName,
        OMEGA_TEST_VVS_DEPLOYED_ID: service.deployedIndexId,
        OMEGA_TEST_VVS_PUBLIC_DOMAIN: new URL(service.queryBaseUrl).host,
        OMEGA_VERTEX_CREDS: "/nonexistent/sa.json"
      },
      stores: ["vertex-vector-search"],
      connect: { "vertex-vector-search": () => service.transport }
    });
    expect(summary.stores[0]?.status).toBe("PASS");
    // Every datapoint the run wrote is removed again: the shared index is left as found.
    expect(service.datapoints.size).toBe(0);
  }, 180_000);
});
