import { describe, expect, it } from "vitest";
import {
  OmegaModelSelectionError,
  OmegaSubagentModelError,
  readSubagentModelPolicy,
  resolveSubagentModel,
  validateModelSelection,
  type ConfiguredModel,
  type SubagentModelPolicy
} from "./index.js";

const configured: readonly ConfiguredModel[] = [
  { id: "subagent-parent", provider: "subagent-parent", displayName: "subagent-parent", available: true },
  { id: "subagent-fast", provider: "subagent-fast", displayName: "subagent-fast", available: true },
  { id: "subagent-deep", provider: "subagent-deep", displayName: "subagent-deep", available: true },
  { id: "subagent-locked", provider: "subagent-locked", displayName: "subagent-locked", available: false, reason: "no_credentials" }
];
const parentModel = "subagent-parent";

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

describe("resolveSubagentModel", () => {
  it("returns undefined without a policy or a model id", () => {
    expect(resolveSubagentModel({ parentModel, configured })).toBeUndefined();
  });

  it("inherit runs subagents on the parent model and records no requested id", () => {
    const selection = resolveSubagentModel({ policy: { mode: "inherit" }, parentModel, configured });
    expect(selection).toEqual({ policy: "inherit", effective: parentModel });
    expect(Object.hasOwn(selection!, "requested")).toBe(false);
  });

  it("inherit refuses a model id", () => {
    expect(caught(() => resolveSubagentModel({ policy: { mode: "inherit" }, modelId: "subagent-deep", parentModel, configured })))
      .toMatchObject({ name: "OmegaSubagentModelError", code: "subagent_model_invalid" });
  });

  it("fixed runs subagents on the sent model id", () => {
    expect(resolveSubagentModel({ policy: { mode: "fixed" }, modelId: "subagent-deep", parentModel, configured }))
      .toEqual({ policy: "fixed", requested: "subagent-deep", effective: "subagent-deep" });
  });

  it("a model id without a policy is fixed", () => {
    expect(resolveSubagentModel({ modelId: "subagent-fast", parentModel, configured }))
      .toEqual({ policy: "fixed", requested: "subagent-fast", effective: "subagent-fast" });
  });

  it("fixed without a model id is invalid", () => {
    const error = caught(() => resolveSubagentModel({ policy: { mode: "fixed" }, parentModel, configured }));
    expect(error).toBeInstanceOf(OmegaSubagentModelError);
    expect(error).toMatchObject({ code: "subagent_model_invalid" });
  });

  it.each([
    { catalogue: "configured models", models: configured,
      hint: "Choose a configured model: subagent-parent, subagent-fast, subagent-deep, subagent-locked." },
    { catalogue: "no configured models", models: [], hint: "No models configured; register a model provider first." }
  ])("fixed names the unknown subagentModelId with $catalogue", ({ models, hint }) => {
    const error = caught(() => resolveSubagentModel({ policy: { mode: "fixed" }, modelId: "subagent-missing", parentModel, configured: models }));
    expect(error).toBeInstanceOf(OmegaModelSelectionError);
    expect(error).toMatchObject({ code: "model_unknown", field: "subagentModelId", model: "subagent-missing",
      message: `Unknown subagentModelId "subagent-missing". ${hint}`, hint });
  });

  it("fixed refuses an unavailable model with the reason", () => {
    const expected = caught(() => validateModelSelection("subagent-locked", configured)) as OmegaModelSelectionError;
    const error = caught(() => resolveSubagentModel({ policy: { mode: "fixed" }, modelId: "subagent-locked", parentModel, configured }));
    expect(error).toBeInstanceOf(OmegaModelSelectionError);
    expect(error).toMatchObject({ code: "model_unavailable", field: "subagentModelId", model: "subagent-locked", reason: "no_credentials", message: expected.message });
  });

  it("allowed-list picks a listed model id", () => {
    const policy: SubagentModelPolicy = { mode: "allowed-list", modelIds: ["subagent-fast", "subagent-deep"] };
    expect(resolveSubagentModel({ policy, modelId: "subagent-deep", parentModel, configured }))
      .toEqual({ policy: "allowed-list", requested: "subagent-deep", effective: "subagent-deep" });
  });

  it("allowed-list without a model id uses the parent model when listed", () => {
    const selection = resolveSubagentModel({ policy: { mode: "allowed-list", modelIds: [parentModel] }, parentModel, configured });
    expect(selection).toEqual({ policy: "allowed-list", effective: parentModel });
    expect(Object.hasOwn(selection!, "requested")).toBe(false);
  });

  it("allowed-list refuses an unlisted model id", () => {
    const error = caught(() => resolveSubagentModel({
      policy: { mode: "allowed-list", modelIds: ["subagent-fast"] }, modelId: "subagent-deep", parentModel, configured
    }));
    expect(error).toBeInstanceOf(OmegaSubagentModelError);
    expect(error).toMatchObject({ code: "subagent_model_not_allowed", model: "subagent-deep", allowedModelIds: ["subagent-fast"] });
  });

  it("allowed-list names at most five listed models in its refusal", () => {
    const listed = Array.from({ length: 12 }, (_, index) => `listed-model-${String(index).padStart(2, "0")}`);
    const error = caught(() => resolveSubagentModel({ policy: { mode: "allowed-list", modelIds: listed }, modelId: "subagent-deep", parentModel, configured }));
    expect(error).toMatchObject({ code: "subagent_model_not_allowed", allowedModelIds: listed });
    for (const unnamed of listed.slice(5)) expect((error as Error).message).not.toContain(unnamed);
  });

  it("accepts an allowed-list id of exactly 200 characters", () => {
    expect(readSubagentModelPolicy({ mode: "allowed-list", modelIds: ["m".repeat(200)] })).toEqual({ mode: "allowed-list", modelIds: ["m".repeat(200)] });
  });

  it("allowed-list refuses an unlisted parent model when no id is sent", () => {
    expect(caught(() => resolveSubagentModel({ policy: { mode: "allowed-list", modelIds: ["subagent-fast"] }, parentModel, configured })))
      .toMatchObject({ code: "subagent_model_not_allowed", model: parentModel });
  });

  it("allowed-list checks a listed id against the configured models", () => {
    const policy: SubagentModelPolicy = { mode: "allowed-list", modelIds: ["subagent-missing", "subagent-locked"] };
    expect(caught(() => resolveSubagentModel({ policy, modelId: "subagent-missing", parentModel, configured })))
      .toMatchObject({ name: "OmegaModelSelectionError", code: "model_unknown" });
    expect(caught(() => resolveSubagentModel({ policy, modelId: "subagent-locked", parentModel, configured })))
      .toMatchObject({ name: "OmegaModelSelectionError", code: "model_unavailable", reason: "no_credentials" });
  });

  it.each([
    ["a non-object policy", "fixed"],
    ["a null policy", null],
    ["an array policy", []],
    ["an unknown mode", { mode: "random" }],
    ["an inherited mode", Object.create({ mode: "inherit" }) as unknown],
    ["allowed-list without ids", { mode: "allowed-list" }],
    ["allowed-list with an empty list", { mode: "allowed-list", modelIds: [] }],
    ["allowed-list with an empty id", { mode: "allowed-list", modelIds: [""] }],
    ["allowed-list with a non-string id", { mode: "allowed-list", modelIds: [7] }],
    ["allowed-list with too many ids", { mode: "allowed-list", modelIds: Array.from({ length: 101 }, (_, index) => `m${index}`) }],
    ["allowed-list with an id longer than 200 characters", { mode: "allowed-list", modelIds: ["subagent-fast", "m".repeat(201)] }],
    ["allowed-list with an id with whitespace", { mode: "allowed-list", modelIds: ["subagent-fast", "subagent deep"] }]
  ])("refuses %s as subagent_model_invalid", (_label, policy) => {
    const error = caught(() => resolveSubagentModel({
      policy: policy as SubagentModelPolicy, modelId: "subagent-fast", parentModel, configured
    }));
    expect(error).toBeInstanceOf(OmegaSubagentModelError);
    expect(error).toMatchObject({ code: "subagent_model_invalid" });
  });

  it.each([
    ["an empty id", ""],
    ["a non-string id", 42]
  ])("refuses %s as subagent_model_invalid", (_label, modelId) => {
    expect(caught(() => resolveSubagentModel({ policy: { mode: "fixed" }, modelId: modelId as string, parentModel, configured })))
      .toMatchObject({ name: "OmegaSubagentModelError", code: "subagent_model_invalid" });
  });

  it.each([
    ["an id with whitespace", "subagent fast"],
    ["an over-long id", "m".repeat(201)]
  ])("checks %s against the catalogue, as the per-run model does (model_unknown when unlisted)", (_label, modelId) => {
    expect(caught(() => resolveSubagentModel({ policy: { mode: "fixed" }, modelId, parentModel, configured })))
      .toMatchObject({ name: "OmegaModelSelectionError", code: "model_unknown", model: modelId });
  });
});

describe("readSubagentModelPolicy", () => {
  it("returns undefined for undefined and the policy for a valid shape", () => {
    expect(readSubagentModelPolicy(undefined)).toBeUndefined();
    expect(readSubagentModelPolicy({ mode: "inherit" })).toEqual({ mode: "inherit" });
    expect(readSubagentModelPolicy({ mode: "fixed" })).toEqual({ mode: "fixed" });
    expect(readSubagentModelPolicy({ mode: "allowed-list", modelIds: ["subagent-fast"] }))
      .toEqual({ mode: "allowed-list", modelIds: ["subagent-fast"] });
  });

  it("gives each malformed policy its own reason", () => {
    const cases: ReadonlyArray<readonly [unknown, string]> = [
      ["inherit", "subagentModelPolicy must be a plain object."],
      [{ mode: "other" }, 'subagentModelPolicy.mode must be one of "inherit", "fixed", "allowed-list".'],
      [{ mode: "allowed-list", modelIds: "subagent-fast" }, "subagentModelPolicy.modelIds must be an array of model ids."],
      [{ mode: "allowed-list", modelIds: [] }, "subagentModelPolicy.modelIds must list 1 to 100 model ids; it lists 0."],
      [{ mode: "allowed-list", modelIds: ["subagent-fast", 7] }, "subagentModelPolicy.modelIds[1] must be a string model id."],
      [{ mode: "allowed-list", modelIds: ["subagent-fast", ""] }, "subagentModelPolicy.modelIds[1] must not be empty."],
      [{ mode: "allowed-list", modelIds: ["m".repeat(201)] }, "subagentModelPolicy.modelIds[0] must be at most 200 characters."],
      [{ mode: "allowed-list", modelIds: ["subagent deep"] }, "subagentModelPolicy.modelIds[0] must not contain whitespace."]
    ];
    for (const [value, message] of cases) {
      expect(caught(() => readSubagentModelPolicy(value)), JSON.stringify(value)).toMatchObject({ code: "subagent_model_invalid", message });
    }
    expect(new Set(cases.map(([, message]) => message)).size).toBe(cases.length);
  });

  it("gives a non-string and an empty model id their own reasons", () => {
    expect(caught(() => resolveSubagentModel({ modelId: 7 as unknown as string, parentModel, configured })))
      .toMatchObject({ code: "subagent_model_invalid", message: "subagentModelId must be a string model id." });
    expect(caught(() => resolveSubagentModel({ modelId: "", parentModel, configured })))
      .toMatchObject({ code: "subagent_model_invalid", message: "subagentModelId must not be empty." });
  });

  it("refuses a bad shape", () => {
    for (const value of [null, "inherit", { mode: "other" }, { mode: "allowed-list", modelIds: "subagent-fast" }]) {
      expect(caught(() => readSubagentModelPolicy(value))).toMatchObject({ code: "subagent_model_invalid" });
    }
  });
});
