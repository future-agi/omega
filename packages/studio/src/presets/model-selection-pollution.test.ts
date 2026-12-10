// A run's model selection (metadata.studioModel, frozen by the server at admission) is read from own fields only:
// a value a polluted Object.prototype carries never picks the model an agent runs with.
import type { AgentSpec } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioWorkflowFixture } from "../server.js";
import { studioPresetAgents } from "./apply.js";

const agent = { id: "support", name: "Support", instructions: "Help.", model: "base:model" } as AgentSpec;
const fixture = { definition: { agents: [agent] } } as unknown as StudioWorkflowFixture;
const proto = Object.prototype as Record<string, unknown>;

afterEach(() => {
  for (const key of ["studioModel", "agentId", "effective"]) delete proto[key];
});

describe("run model selection under a polluted Object.prototype", () => {
  it("an inherited studioModel selects no model", () => {
    proto.studioModel = { agentId: "support", effective: "polluted:model" };
    expect(studioPresetAgents(fixture, {})).toBeUndefined();
  });

  it("inherited agentId and effective on an own studioModel select no model", () => {
    proto.agentId = "support";
    proto.effective = "polluted:model";
    expect(studioPresetAgents(fixture, { studioModel: {} })).toBeUndefined();
  });

  it("an own selection still picks the agent's model", () => {
    const agents = studioPresetAgents(fixture, { studioModel: { agentId: "support", effective: "own:model", source: "run" } });
    expect(agents?.map((spec) => [spec.id, spec.model])).toEqual([["support", "own:model"]]);
  });
});
