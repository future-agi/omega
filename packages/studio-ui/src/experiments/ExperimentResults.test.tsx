// A row whose run waits for a person reads "Waiting for you" with its run link, never a score; a queued row
// reads "Queued"; a scored row its score and verdict. Rendered to static markup (no browser).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioExperiment, StudioExperimentResult } from "@omega/studio-protocol/client";
import { ExperimentResults } from "./ExperimentResults.js";

const AT = "2026-10-14T00:00:00.000Z";
const result = (index: number, patch: Partial<StudioExperimentResult>): StudioExperimentResult => ({
  index, rowId: `row_${index}`, status: "pending", runId: null, runStatus: null, score: null, passed: null, judges: [], error: null, ...patch
});

describe("ExperimentResults", () => {
  it("shows a row whose run waits for a person as waiting (with its run), never as a score", () => {
    const experiment: StudioExperiment = {
      protocol: "studio-experiments/1", id: "experiment_1", name: "gate · as written", dataset: "gate", entryId: "review-gate", preset: null,
      status: "running", total: 3, done: 1, scored: 1, passed: 1, score: 1, createdAt: AT, updatedAt: AT, endedAt: null, problem: null,
      evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }],
      results: [
        result(0, { status: "scored", runId: "run_0", runStatus: "succeeded", score: 1, passed: true }),
        result(1, { status: "waiting", runId: "run_1", runStatus: "waiting" }),
        result(2, {})
      ]
    };
    const html = renderToStaticMarkup(<ExperimentResults experiment={experiment} rows={[]} openRun={() => undefined} />);
    const lines = html.split('<li class="experiment-result"').slice(1);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("1.00 · passed");
    expect(lines[1]).toContain('data-status="waiting"');
    expect(lines[1]).toContain("Waiting for you");
    expect(lines[1]).toContain('data-testid="experiment-run-link"');
    expect(lines[1]).not.toMatch(/\d\.\d\d · (passed|failed)/);
    expect(lines[1]).not.toContain("Did not run");
    expect(lines[2]).toContain("Queued");
    expect(lines[2]).not.toContain("Waiting for you");
  });
});
