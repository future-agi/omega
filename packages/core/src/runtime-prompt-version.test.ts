import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  applyPromptVersionToAgentSpec,
  createPromptVersion,
  createPromptVersionFromAgentSpec,
  type AgentSpec
} from "./index.js";

const base: AgentSpec = { id: "support", name: "Support", instructions: "Answer briefly.", model: "echo" };

describe("a run records the prompt version it ran", () => {
  it("puts promptVersionId on run.started and on RunOutput.metadata", async () => {
    const version = createPromptVersion(createPromptVersionFromAgentSpec({ ...base, instructions: "Answer in one line." }));
    const agent = applyPromptVersionToAgentSpec(base, version);
    const trace = new InMemoryTraceSink();

    const output = await new OmegaRuntime({ trace }).run(agent, { input: "hi" });

    expect(output.metadata).toMatchObject({
      promptVersionId: version.id,
      promptId: version.promptId,
      promptFingerprint: version.fingerprint
    });
    expect(trace.events.find((event) => event.kind === "run.started")?.data).toMatchObject({
      agentId: "support",
      promptVersionId: version.id
    });
  });

  it("adds nothing for an agent with no prompt version", async () => {
    const trace = new InMemoryTraceSink();

    const output = await new OmegaRuntime({ trace }).run(base, { input: "hi" });

    expect(output.metadata).not.toHaveProperty("promptVersionId");
    expect(trace.events.find((event) => event.kind === "run.started")?.data).not.toHaveProperty("promptVersionId");
  });
});
