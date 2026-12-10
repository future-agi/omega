// A test run with repetitions: each test's repetitions are grouped under it with their scores and a mean; a run without
// repetitions reads as before.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioExperiment, StudioExperimentResult } from "@omega/studio-protocol/client";
import { ExperimentResults } from "./ExperimentResults.js";

const AT = "2026-11-17T00:00:00.000Z";
const result = (index: number, rowId: string, repetition: number, score: number): StudioExperimentResult & { repetition: number } => ({
  index, rowId, repetition, status: "scored", runId: `run_${index}`, runStatus: "succeeded", score, passed: score === 1, judges: [], error: null
});
const experiment = (extra: Record<string, unknown>, results: StudioExperimentResult[]): StudioExperiment => ({
  protocol: "studio-experiments/1", id: "experiment_1", name: "lanes · as written", dataset: "lanes", entryId: "router", preset: null,
  status: "completed", total: results.length, done: results.length, scored: results.length, passed: 1, score: 0.75, createdAt: AT, updatedAt: AT,
  endedAt: AT, problem: null, evaluators: [{ kind: "workflow.status" }], results, ...extra
});

describe("ExperimentResults with repetitions", () => {
  it("groups each test's repetitions under it with the score of every repetition and the mean", () => {
    const results = [result(0, "a", 1, 1), result(1, "a", 2, 0.5), result(2, "b", 1, 1), result(3, "b", 2, 0.5)];
    const html = renderToStaticMarkup(<ExperimentResults rows={[]} openRun={() => undefined}
      experiment={experiment({ repetitions: 2, rows: [
        { rowId: "a", index: 0, scores: [1, 0.5], mean: 0.75, passed: 1 }, { rowId: "b", index: 1, scores: [1, 0.5], mean: 0.75, passed: 1 }
      ] }, results)} />);
    const groups = html.split('data-testid="experiment-row-group"').slice(1);
    expect(groups).toHaveLength(2);
    for (const group of groups) {
      expect(group).toContain("Mean 0.75");
      expect(group.match(/data-testid="experiment-result"/g)).toHaveLength(2);
      expect(group).toContain("Repetition 1");
      expect(group).toContain("Repetition 2");
    }
    expect(html).toContain("2 repetitions each");
  });

  it("a run without repetitions shows no groups and no repetition labels", () => {
    const html = renderToStaticMarkup(<ExperimentResults rows={[]} openRun={() => undefined} experiment={experiment({}, [result(0, "a", 1, 1)])} />);
    expect(html).not.toContain("experiment-row-group");
    expect(html).not.toContain("Repetition");
  });
});
