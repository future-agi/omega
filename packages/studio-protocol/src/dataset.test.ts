import { describe, expect, it } from "vitest";
import {
  parseStudioDatasetName, parseStudioDatasetRow, parseStudioDatasetRowRequest, studioDatasetRowLine, type StudioDatasetRow
} from "./dataset.js";
import { StudioProtocolError } from "./errors.js";
import {
  parseStudioExperimentCreate, studioExperimentProgress, studioExperimentTagOf, STUDIO_EXPERIMENT_METADATA_KEY
} from "./experiment.js";

function refusal(parse: () => unknown): StudioProtocolError {
  try { parse(); } catch (error) { return error as StudioProtocolError; }
  throw new Error("expected a refusal");
}

describe("Local dataset shapes", () => {
  it("a dataset name is a file name, never a path", () => {
    expect(parseStudioDatasetName("routes_v2-a")).toBe("routes_v2-a");
    for (const bad of ["", "../x", "a/b", ".hidden", "a.jsonl", "x".repeat(65), 7]) {
      expect(refusal(() => parseStudioDatasetName(bad))).toMatchObject({ code: "invalid_request", status: 400 });
    }
  });

  it("a row request is a step of a run or an input with an optional output, nothing else", () => {
    const step = { runId: "r", nodeId: "route", superstep: 1 };
    expect(parseStudioDatasetRowRequest({ step })).toEqual({ step });
    expect(parseStudioDatasetRowRequest({ input: { q: 1 } })).toEqual({ input: { q: 1 } });
    expect(parseStudioDatasetRowRequest({ input: null, output: "x" })).toEqual({ input: null, output: "x" });
    expect(refusal(() => parseStudioDatasetRowRequest({ step: { runId: "r", nodeId: "n" }, input: 1 })).status).toBe(400);
    expect(refusal(() => parseStudioDatasetRowRequest({ step: { runId: "r", nodeId: "n", superstep: -1 } })).details).toEqual({ field: "step.superstep" });
    expect(refusal(() => parseStudioDatasetRowRequest({ output: 1 })).details).toEqual({ field: "input" });
  });

  it("a stored line reads back as the row it was written from; a broken one is a 409 naming the line", () => {
    const row: StudioDatasetRow = {
      id: "row_1", input: { question: "x" }, output: { content: "y" }, source: { runId: "run", nodeId: "route", superstep: 1, entryId: "router" },
      createdAt: "2026-10-14T00:00:00.000Z"
    };
    const line = studioDatasetRowLine(row);
    expect(line).not.toContain("\n");
    expect(parseStudioDatasetRow(JSON.parse(line), 1, "d")).toEqual(row);
    expect(parseStudioDatasetRow({ input: 3 }, 4, "d")).toEqual({ id: "line-4", input: 3, output: null, source: null, createdAt: null });
    expect(refusal(() => parseStudioDatasetRow({ output: 1 }, 2, "d")))
      .toMatchObject({ code: "invalid_dataset", status: 409, details: { dataset: "d", line: 2 } });
    expect(refusal(() => parseStudioDatasetRow({ input: 1, extra: 1 }, 3, "d")).message).toContain("d.jsonl line 3: extra is not a row field");
    expect(refusal(() => parseStudioDatasetRow({ input: 1, source: { runId: "r" } }, 5, "d")).status).toBe(409);
  });
});

describe("Local experiment shapes", () => {
  it("parses a request and refuses a judge that is not deterministic or not run-scored, with the path", () => {
    expect(parseStudioExperimentCreate({ dataset: "d", entry: "router", preset: null, evaluators: [{ kind: "output.contains", params: { text: "x" } }] }))
      .toEqual({ dataset: "d", entry: "router", preset: null, evaluators: [{ kind: "output.contains", params: { text: "x" } }] });
    expect(parseStudioExperimentCreate({ dataset: "d", entry: "router" })).toEqual({ dataset: "d", entry: "router" });
    expect(refusal(() => parseStudioExperimentCreate({ dataset: "d", entry: "e", evaluators: [{ kind: "trace.includes" }] })))
      .toMatchObject({ code: "invalid_experiment", status: 422, details: { path: "$.evaluators[0].kind" } });
    expect(refusal(() => parseStudioExperimentCreate({ dataset: "d", entry: "e", evaluators: [{ kind: "workflow.status", threshold: 2 }] })).details)
      .toEqual({ path: "$.evaluators[0].threshold" });
    expect(refusal(() => parseStudioExperimentCreate({
      dataset: "d", entry: "e", evaluators: [{ kind: "workflow.status" }, { kind: "workflow.status" }]
    })).details).toEqual({ path: "$.evaluators[1].id" });
    expect(refusal(() => parseStudioExperimentCreate({ dataset: "d", entry: "e", evaluators: [] })).details).toEqual({ path: "$.evaluators" });
    expect(refusal(() => parseStudioExperimentCreate({ dataset: "d/x", entry: "e" })).status).toBe(400);
    expect(refusal(() => parseStudioExperimentCreate({ dataset: "d", entry: "e", extra: 1 })).details).toEqual({ field: "extra" });
  });

  it("reads a run's experiment tag and says how far an experiment is", () => {
    const tag = { id: "experiment_1", dataset: "d", rowId: "row_1", index: 2 };
    expect(studioExperimentTagOf({ [STUDIO_EXPERIMENT_METADATA_KEY]: tag, other: 1 })).toEqual(tag);
    expect(studioExperimentTagOf({ [STUDIO_EXPERIMENT_METADATA_KEY]: { id: "x" } })).toBeUndefined();
    expect(studioExperimentTagOf(undefined)).toBeUndefined();
    expect(studioExperimentProgress({ done: 3, total: 3 })).toBe("3 of 3");
  });
});
