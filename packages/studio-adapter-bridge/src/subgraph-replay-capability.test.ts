import { describe, expect, it } from "vitest";
import { bridgeWorkflow } from "./kind.js";
import { parseDescription } from "./protocol.js";

const description = (entry: Record<string, unknown>) => ({ protocol: "omega-bridge/1", agent: { language: "python", version: null },
  entries: [{ id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: [], interrupts: true, requiredEnv: [], ...entry }] });

describe("bridgeSubgraphReplay: the entry's subgraph replay capability reaches the Studio workflow metadata", () => {
  it("SUBGRAPH-REPLAY-FLAG: an entry that describes subgraphReplay carries bridgeSubgraphReplay; one without it does not", () => {
    const entry = parseDescription(description({ checkpointReplay: "idle-root-sdk-v1", subgraphReplay: "declared-subgraph-v1" })).entries[0]!;
    expect(entry).toHaveProperty("subgraphReplay", "declared-subgraph-v1");
    expect(bridgeWorkflow(entry).metadata).toMatchObject({ bridgeSubgraphReplay: "declared-subgraph-v1" });
    const rootOnly = parseDescription(description({ checkpointReplay: "idle-root-sdk-v1" })).entries[0]!;
    expect(bridgeWorkflow(rootOnly).metadata).not.toHaveProperty("bridgeSubgraphReplay");
  });
});
