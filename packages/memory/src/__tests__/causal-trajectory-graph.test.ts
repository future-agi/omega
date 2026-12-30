import { describe, expect, it } from "vitest";
import { CausalTrajectoryGraph } from "../causal-trajectory-graph.js";

describe("CausalTrajectoryGraph", () => {
  it("traces entity state history and merges latest state deterministically", () => {
    const graph = new CausalTrajectoryGraph();
    graph.recordSteps([
      {
        episodeId: "ep-1",
        step: 1,
        actor: "planner",
        action: "create_config",
        target: "service-api",
        observation: "initialized default port 8080",
        stateDelta: { port: 8080, tls: false },
        outcome: "success",
        timestamp: "2026-01-01T10:00:00Z",
      },
      {
        episodeId: "ep-1",
        step: 2,
        actor: "deployer",
        action: "enable_tls",
        target: "service-api",
        observation: "enabled TLS on port 8443",
        stateDelta: { port: 8443, tls: true },
        outcome: "success",
        timestamp: "2026-01-01T10:05:00Z",
        causedByStep: 1,
      },
    ]);

    const history = graph.traceEntityStateHistory("service-api");
    expect(history.entries).toHaveLength(2);
    expect(history.latestState).toEqual({ port: 8443, tls: true });
  });

  it("walks ancestor and descendant cause-effect chains and summarizes episodes", () => {
    const graph = new CausalTrajectoryGraph();
    graph.recordSteps([
      {
        episodeId: "ep-2",
        step: 1,
        actor: "worker",
        action: "migrate_schema",
        target: "orders_table",
        observation: "added column status",
        outcome: "success",
      },
      {
        episodeId: "ep-2",
        step: 2,
        actor: "worker",
        action: "run_backfill",
        target: "orders_table",
        observation: "backfilled 100 rows",
        outcome: "partial",
        causedByStep: 1,
      },
      {
        episodeId: "ep-2",
        step: 3,
        actor: "verifier",
        action: "check_nulls",
        target: "orders_table",
        observation: "found 2 null rows",
        outcome: "failure",
        causedByStep: 2,
      },
    ]);

    const chain = graph.traceCauseEffectChain("ep-2", 2);
    expect(chain.ancestors.map((s) => s.step)).toEqual([1]);
    expect(chain.anchor?.step).toBe(2);
    expect(chain.descendants.map((s) => s.step)).toEqual([3]);

    const summaries = graph.summarizeEpisodes();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.outcomeCounts).toEqual({
      success: 1,
      failure: 1,
      partial: 1,
      pending: 0,
      unknown: 0,
    });

    const hits = graph.searchCausalEvents("null rows", { outcome: "failure" });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.step).toBe(3);
  });
});
