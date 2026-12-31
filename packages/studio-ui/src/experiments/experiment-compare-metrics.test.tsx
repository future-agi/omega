import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type { StudioClient, StudioExperimentComparison, StudioExperimentSummary } from "@omega/studio-protocol/client";
import { ActionHost, change, controls } from "../presets/actions.test-helpers.js";
import { ExperimentCompare } from "./ExperimentCompare.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));

const hosts: ActionHost[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.unmount();
  vi.clearAllMocks();
});

const AT = "2026-12-01T00:00:00.000Z";
const summary = (id: string, name: string): StudioExperimentSummary => ({
  protocol: "studio-experiments/1",
  id,
  name,
  dataset: "orders",
  entryId: "triage",
  preset: null,
  status: "completed",
  total: 2,
  done: 2,
  scored: 2,
  passed: 1,
  score: 0.5,
  createdAt: AT,
  updatedAt: AT,
  endedAt: AT,
  problem: null
});

const textOf = (host: ActionHost, id: string) =>
  controls(host.tree, id).map((el) => [el.props.children].flat(4).join("")).join("|");

async function renderCompare(comparison: StudioExperimentComparison) {
  const client = {
    compareExperiments: vi.fn(async () => comparison)
  } satisfies Pick<StudioClient, "compareExperiments">;
  connectionState.connection.call.mockImplementation((call: (value: typeof client) => unknown) => call(client));
  const host = new ActionHost((): ReactElement => (
    <ExperimentCompare experiment={summary("cand", "Candidate")} others={[summary("base", "Baseline")]} rows={[]} />
  ));
  hosts.push(host);
  await host.settle();
  change(host, "compare-with", "base");
  await host.settle();
  return host;
}

describe("ExperimentCompare metrics strip and withinNoise display", () => {
  it("renders cost, tokens and duration deltas; a test that got worse is said before the noise of the mean", async () => {
    const host = await renderCompare({
      protocol: "studio-experiments/1",
      baselineId: "base",
      candidateId: "cand",
      entryId: "triage",
      dataset: "orders",
      baselinePreset: null,
      candidatePreset: null,
      status: "changed",
      verdict: "mixed",
      summary: "Mixed results",
      improvements: 1,
      regressions: 1,
      criticalRegressions: 0,
      changes: [],
      rows: [
        {
          rowId: "row_1",
          input: "order 1",
          direction: "improved",
          scoreDelta: 0.5,
          baseline: { runId: "r1", passed: false, score: 0.5, costUsd: 0.002, totalTokens: 200, durationMs: 400 },
          candidate: { runId: "r2", passed: true, score: 1, costUsd: 0.001, totalTokens: 150, durationMs: 300 }
        },
        {
          rowId: "row_2",
          input: "order 2",
          direction: "regressed",
          scoreDelta: -0.48,
          baseline: { runId: "r3", passed: true, score: 1, costUsd: 0.002, totalTokens: 200, durationMs: 400 },
          candidate: { runId: "r4", passed: false, score: 0.52, costUsd: 0.001, totalTokens: 150, durationMs: 300 }
        }
      ],
      metrics: {
        baseline: { costUsd: 0.004, totalTokens: 400, durationMs: 800, pricedRuns: 2, totalRuns: 2 },
        candidate: { costUsd: 0.002, totalTokens: 300, durationMs: 600, pricedRuns: 2, totalRuns: 2 },
        delta: { costUsd: -0.002, totalTokens: -100, durationMs: -200 }
      },
      withinNoise: true,
      noise: {
        withinNoise: true,
        scoreDelta: 0.01,
        noiseFloor: 0.96,
        sampleSize: 2,
        standardError: 0.49,
        reason: "Score delta +0.010 is within noise (±0.960 across 2 rows, SE 0.490)."
      },
      generatedAt: AT
    });

    expect(controls(host.tree, "compare-metrics")).toHaveLength(1);
    expect(textOf(host, "compare-worse")).toBe("1 test got worse. ");
    expect(controls(host.tree, "compare-within-noise-badge")).toHaveLength(0);
    expect(textOf(host, "compare-within-noise")).toContain("moved by no more than chance could move it");
    expect(textOf(host, "compare-before")).toContain("$0.0020");
    expect(textOf(host, "compare-after")).toContain("150 tok");
  });

  it("omits withinNoise badge when score change exceeds statistical noise", async () => {
    const host = await renderCompare({
      protocol: "studio-experiments/1",
      baselineId: "base",
      candidateId: "cand",
      entryId: "triage",
      dataset: "orders",
      baselinePreset: null,
      candidatePreset: null,
      status: "improved",
      verdict: "better",
      summary: "Improved",
      improvements: 2,
      regressions: 0,
      criticalRegressions: 0,
      changes: [],
      rows: [
        {
          rowId: "row_1",
          direction: "improved",
          scoreDelta: 1,
          baseline: { runId: "r1", passed: false, score: 0, costUsd: null, totalTokens: null, durationMs: 500 },
          candidate: { runId: "r2", passed: true, score: 1, costUsd: null, totalTokens: null, durationMs: 450 }
        }
      ],
      metrics: {
        baseline: { costUsd: null, totalTokens: null, durationMs: 500, pricedRuns: 0, totalRuns: 1 },
        candidate: { costUsd: null, totalTokens: null, durationMs: 450, pricedRuns: 0, totalRuns: 1 },
        delta: { costUsd: null, totalTokens: null, durationMs: -50 }
      },
      withinNoise: false,
      noise: {
        withinNoise: false,
        scoreDelta: 1,
        noiseFloor: 0.02,
        sampleSize: 1,
        standardError: null,
        reason: "Score delta +1.000 exceeds the ±0.02 floor on 1 row."
      },
      generatedAt: AT
    });

    expect(controls(host.tree, "compare-metrics")).toHaveLength(1);
    expect(controls(host.tree, "compare-within-noise-badge")).toHaveLength(0);
    expect(controls(host.tree, "compare-within-noise")).toHaveLength(0);
  });
});
