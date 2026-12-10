import { describe, expect, it } from "vitest";
import {
  parseStudioExperimentCreate, parseStudioExperimentEvaluators,
  type StudioExperimentCreateRequest, type StudioExperimentEvaluatorRef
} from "./experiment.js";
import { StudioProtocolError } from "./errors.js";

const request = (evaluators: unknown) => parseStudioExperimentCreate({ dataset: "cases", entry: "router", evaluators });
function invalid(run: () => unknown, path: string): void {
  let caught: unknown;
  try { run(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(StudioProtocolError);
  expect(caught).toMatchObject({ code: "invalid_experiment", status: 422, details: { path } });
}

describe("experiment evaluator references", () => {
  it.each(["quality", "quality@2", "a@9007199254740991", "a".repeat(40)])("parses reference %s without resolving it", (ref) => {
    const evaluator = { ref } satisfies StudioExperimentEvaluatorRef;
    const input = { dataset: "cases", entry: "router", evaluators: [evaluator] } satisfies StudioExperimentCreateRequest;
    expect(parseStudioExperimentCreate(input)).toEqual(input);
  });

  it("keeps inline judges unchanged alongside references and defers reference id collisions to resolution", () => {
    const inline = { kind: "workflow.status", id: "inline", params: { status: "succeeded" }, weight: 2, threshold: 0.5, required: false };
    expect(request([inline, { ref: "quality" }, { ref: "quality@1" }]).evaluators)
      .toEqual([inline, { ref: "quality" }, { ref: "quality@1" }]);
    expect(request([inline]).evaluators).toEqual([inline]);
    invalid(() => request([inline, inline]), "$.evaluators[1].id");
  });

  it.each([
    "", "Quality", "-quality", "a_b", "a.b", " quality", "quality ", "quality\n", "a".repeat(41),
    "quality@", "quality@0", "quality@-1", "quality@1.5", "quality@+1", "quality@01", "quality@1e2",
    "quality@Infinity", "quality@9007199254740992", "quality@1@2", "quality@2\n", 2, null, {}, []
  ])("refuses malformed reference %j at its indexed ref path", (ref) => {
    invalid(() => request([{ kind: "workflow.status" }, { ref }]), "$.evaluators[1].ref");
  });

  it.each(["kind", "params", "id", "weight", "threshold", "required", "source", "unknown"])("refuses a reference mixed with %s", (key) => {
    invalid(() => request([{ ref: "quality", [key]: "not-allowed" }]), `$.evaluators[0].${key}`);
  });

  it("refuses client provenance on inline specs and preserves the default registry judge parser", () => {
    const judge = { kind: "workflow.status", source: { name: "quality", version: 1 } };
    invalid(() => request([judge]), "$.evaluators[0].source");
    invalid(() => parseStudioExperimentEvaluators([judge]), "$.evaluators[0].source");
    invalid(() => parseStudioExperimentEvaluators([{ ref: "quality" }]), "$.evaluators[0].ref");
  });

  it("accepts and retains provenance only in the resolved response parser", () => {
    const judges = [{ kind: "workflow.status", id: "quality", source: { name: "quality", version: 2 } }];
    expect(parseStudioExperimentEvaluators(judges, "resolved")).toEqual(judges);
    invalid(() => parseStudioExperimentEvaluators([{ ref: "quality" }], "resolved"), "$.evaluators[0].ref");
  });

  it.each([
    [null, "source"], [{ name: "Quality", version: 1 }, "source.name"],
    [{ version: 1 }, "source.name"], [{ name: "quality" }, "source.version"],
    [{ name: "quality", version: 0 }, "source.version"], [{ name: "quality", version: 1.5 }, "source.version"],
    [{ name: "quality", version: 9007199254740992 }, "source.version"],
    [{ name: "quality", version: 1, extra: true }, "source.extra"]
  ])("validates response provenance %j", (source, suffix) => {
    invalid(() => parseStudioExperimentEvaluators([{ kind: "workflow.status", source }], "resolved"), `$.evaluators[0].${suffix}`);
  });

  it("retains the one-to-twenty evaluator limit", () => {
    for (const evaluators of [[], Array.from({ length: 21 }, () => ({ ref: "quality" })), { ref: "quality" }]) {
      invalid(() => request(evaluators), "$.evaluators");
    }
  });
});
