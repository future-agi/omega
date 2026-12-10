import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The names `@omega/core/testing` promises (docs/public-docs/reference/core/testing.md lists each one). */
const VALUES = [
  "LIVE_ENV_VARS",
  "LIVE_MATRIX_VENDORS",
  "NetworkBlockedError",
  "createLiveModel",
  "createMockEmergenceProvider",
  "createReplayFetch",
  "expectationProblems",
  "functionModel",
  "installNetworkGuard",
  "installReplayFetch",
  "isLive",
  "isLoopbackHost",
  "lastToolOutputs",
  "lastUserText",
  "liveMatrixSummary",
  "liveModelMatrix",
  "liveModelName",
  "liveModelSpec",
  "liveOrScripted",
  "loadReplayFixture",
  "markTestFetch",
  "networkGuardInstalled",
  "probeLiveModelMatrix",
  "replyExchange",
  "scriptedModel",
  "startFakeOpenAIServer",
  "toolOutputs",
  "vendorEndpoint",
  "vendorReply",
  "viewRequest",
  "withCallBudget",
  "withReplay",
  "withRoutedReplay",
  "runCustodyConformance",
  "createCustodyConformanceFake"
];

/** The doubles the package root already exports, re-exported so one import path holds every double. */
const ROOT_DOUBLES = [
  "echoModel",
  "EchoModelProvider",
  "createMockDecompositionProvider",
  "createFakeBiddingModel",
  "createRelevanceJudgeMock",
  "createChunkerMock",
  "createSemanticDistillerMock",
  "createBriefSynthesizerMock",
  "createMetacognitionMock",
  "createForgeEmbedder"
];

describe("@omega/core/testing", () => {
  it("patches no global when it is imported", { timeout: 30_000 }, async () => {
    const before = globalThis.fetch;
    await import("./testing.js");
    expect(globalThis.fetch).toBe(before);
    expect((globalThis as Record<symbol, unknown>)[Symbol.for("omega.docs.networkGuard")]).toBeUndefined();
  }, 30_000); // the first import loads the whole module graph; 5 s is not enough on a busy host

  it("exports exactly the testing API and the existing doubles", { timeout: 30_000 }, async () => {
    const testing = (await import("./testing.js")) as Record<string, unknown>;
    // resetToolJournalDefaultsForTests: exported by fe172eed, used by tool-journal-default.test.ts (f13845fe); not in testing.md.
    expect(Object.keys(testing).sort()).toEqual([...VALUES, ...ROOT_DOUBLES, "createVertexVectorSearchFakeService", "InMemoryBrowserSessionProvider", "resetToolJournalDefaultsForTests"].sort());
  });

  it("re-exports the root doubles as the same objects the package root exports", { timeout: 30_000 }, async () => {
    const testing = (await import("./testing.js")) as Record<string, unknown>;
    const root = (await import("./index.js")) as Record<string, unknown>;
    for (const name of ROOT_DOUBLES) expect(testing[name], name).toBe(root[name]);
    expect(root.describeModelRoute).toBeTypeOf("function");
    expect(root.handRoutedModelVendorRoute, "the route-table accessor stays internal to models.ts").toBeUndefined();
    expect(root.default, "models.ts's default export (the accessor) does not reach the root").toBeUndefined();
    expect(root.scriptedModel, "test doubles stay out of the root barrel").toBeUndefined();
    expect(root.createMockEmergenceProvider, "the keyword-overlap bidding double lives in testing only; formation defaults to the capability scorer").toBeUndefined();
    expect(root.createCapabilityScorerProvider).toBeTypeOf("function");
    expect(root.InMemoryBrowserSessionProvider, "the browser fixture stays out of the root barrel").toBeUndefined();
  }, 30_000);

  it("is a subpath export of the package", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };
    expect(manifest.exports["./testing"]).toEqual({ types: "./dist/testing.d.ts", import: "./dist/testing.js" });
  });
});
