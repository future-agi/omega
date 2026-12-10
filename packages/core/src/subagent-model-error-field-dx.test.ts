import { expect, it } from "vitest";
import { OmegaSubagentModelError, resolveSubagentModel, type SubagentModelPolicy } from "./subagent-model.js";

const inputs = { parentModel: "lead-model", configured: [] };

it.each([
  { label: "a malformed policy", run: { policy: "inherit" as unknown as SubagentModelPolicy }, field: "subagentModelPolicy" },
  { label: "a malformed allowed-list entry", run: { policy: { mode: "allowed-list", modelIds: ["bad id"] } }, field: "subagentModelPolicy" },
  { label: "an empty allowed list", run: { policy: { mode: "allowed-list", modelIds: [] } }, field: "subagentModelPolicy" },
  { label: "a malformed id", run: { modelId: "" }, field: "subagentModelId" },
  { label: "fixed without an id", run: { policy: { mode: "fixed" } }, field: "subagentModelId" },
  { label: "inherit with an id", run: { policy: { mode: "inherit" }, modelId: "child" }, field: "subagentModelId" }
] as const)("reports the SDK error field for $label", ({ run, field }) => {
  const resolve = () => resolveSubagentModel({ ...inputs, ...run });
  expect(resolve).toThrow(OmegaSubagentModelError);
  expect(resolve).toThrow(expect.objectContaining({ code: "subagent_model_invalid", field }));
});

it("reports the id field even when the unlisted model was inferred from the parent", () => {
  expect(() => resolveSubagentModel({ ...inputs, policy: { mode: "allowed-list", modelIds: ["child"] } }))
    .toThrow(expect.objectContaining({ code: "subagent_model_not_allowed", field: "subagentModelId" }));
});
