import { describe, expect, it } from "vitest";
import { chatOrganAwarenessFromManifest } from "./organ-awareness.js";
import {
  CHAT_RUNTIME_CAPABILITY_MANIFEST_PROTOCOL,
  type ChatRuntimeCapabilityManifest,
  type ChatRuntimeOrganManifest
} from "./omega-runtime.js";
import { chatAgent } from "./agent-runtime.js";

const ALL_OFF: ChatRuntimeOrganManifest = {
  contextManager: false,
  metacognition: false,
  curiosity: false,
  toolSkill: false,
  embodiedToolLoop: false,
  foraging: false,
  pressure: false,
  embodiment: false,
  embodiedCuriosity: false,
  contextRot: false,
  toolForgeEngine: false
};

function manifestWith(
  organs: Partial<ChatRuntimeOrganManifest>,
  tools: readonly string[] = []
): ChatRuntimeCapabilityManifest {
  return {
    protocol: CHAT_RUNTIME_CAPABILITY_MANIFEST_PROTOCOL,
    organs: { ...ALL_OFF, ...organs },
    tools
  };
}

describe("chatOrganAwarenessFromManifest", () => {
  it("names live organs by mechanism, with metacognition qualifying the context manager", () => {
    const awareness = chatOrganAwarenessFromManifest(manifestWith({
      contextManager: true,
      metacognition: true,
      curiosity: true,
      foraging: true,
      pressure: true,
      embodiment: true,
      embodiedCuriosity: true,
      toolSkill: true,
      embodiedToolLoop: true
    }));
    expect(awareness.organs).toEqual([
      "context manager (metacognition-gated)",
      "curiosity",
      "foraging",
      "pressure regime",
      "embodiment + stall detection",
      "embodied curiosity",
      "tool-skill",
      "forge hints"
    ]);
    expect(awareness.coordination).toBeUndefined();
  });

  it("drops the metacognition qualifier when the manifest reports it off", () => {
    const awareness = chatOrganAwarenessFromManifest(manifestWith({ contextManager: true }));
    expect(awareness.organs).toEqual(["context manager"]);
  });

  it("returns nothing for a fail-closed manifest or a missing one — absence, not a lie", () => {
    expect(chatOrganAwarenessFromManifest(manifestWith({}))).toEqual({});
    expect(chatOrganAwarenessFromManifest(undefined)).toEqual({});
  });

  it("announces only the coordination tools the manifest actually carries", () => {
    const partial = chatOrganAwarenessFromManifest(
      manifestWith({ curiosity: true }, ["plan_task_tree", "delegate_to_society", "file_search"])
    );
    expect(partial.coordination).toEqual(["plan_task_tree", "delegate_to_society"]);

    const none = chatOrganAwarenessFromManifest(manifestWith({ curiosity: true }, ["file_search"]));
    expect(none.coordination).toBeUndefined();
  });
});

describe("organ-aware operating environment prompt", () => {
  it("renders the organs block and coordination guidance when the manifest reports them live", () => {
    const awareness = chatOrganAwarenessFromManifest(manifestWith(
      { contextManager: true, metacognition: true, curiosity: true, pressure: true },
      ["plan_task_tree", "dispatch_task_tree", "run_task_tree", "delegate_to_society"]
    ));
    const agent = chatAgent("model-x", [], undefined, awareness);
    expect(agent.spec.instructions).toContain(
      "Active cognitive organs: context manager (metacognition-gated), curiosity, pressure regime"
    );
    expect(agent.spec.instructions).toContain(
      "Coordination surfaces: plan_task_tree, dispatch_task_tree, run_task_tree, delegate_to_society"
    );
    expect(agent.spec.instructions).toContain(
      "decompose genuinely complex multi-part work through the task tree or society; answer simple turns directly"
    );
  });

  it("renders no organs or coordination lines for a fail-closed manifest", () => {
    const agent = chatAgent("model-x", [], undefined, chatOrganAwarenessFromManifest(manifestWith({})));
    expect(agent.spec.instructions).not.toContain("Active cognitive organs:");
    expect(agent.spec.instructions).not.toContain("Coordination surfaces:");
  });

  it("renders the coordination line only when the manifest tools carry the surfaces", () => {
    const organsOnly = chatAgent("model-x", [], undefined, chatOrganAwarenessFromManifest(
      manifestWith({ curiosity: true }, ["file_search"])
    ));
    expect(organsOnly.spec.instructions).toContain("Active cognitive organs: curiosity");
    expect(organsOnly.spec.instructions).not.toContain("Coordination surfaces:");
  });
});
