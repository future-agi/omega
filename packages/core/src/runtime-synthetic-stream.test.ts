import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, createOmega, defineTeam, type AgentSpec, type ModelProvider, type ModelStreamEvent } from "./index.js";

const agent: AgentSpec = {
  id: "echoer",
  name: "Echoer",
  instructions: "Repeat the question.",
  model: "echo"
};

describe("stream callback for a provider without stream()", () => {
  it("receives started, one delta with the whole answer, and completed, all marked synthetic", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ trace });
    const events: ModelStreamEvent[] = [];

    const output = await runtime.run(agent, { input: "hello" }, {
      onModelStreamEvent: (event) => {
        events.push(event);
      }
    });

    expect(events.map((event) => event.kind)).toEqual([
      "model.stream.started",
      "model.stream.delta",
      "model.stream.completed"
    ]);
    expect(events[1]?.content).toEqual(output.content);
    expect(events[2]?.response?.content).toEqual(output.content);
    for (const event of events) {
      expect(event.metadata).toMatchObject({ providerId: "echo", fallback: true, synthetic: true });
    }
    // Only the callback sees the synthetic events; the trace is unchanged.
    expect(trace.events.some((event) => event.kind.startsWith("model.stream."))).toBe(false);
  });

  it("ends a failed call with failed, carrying the error, so a consumer is not left with a call that never finished", async () => {
    const trace = new InMemoryTraceSink();
    const failing: ModelProvider = {
      id: "failing",
      supports: ["text"],
      generate: async () => {
        throw new Error("Model provider failing failed: 503 upstream unavailable");
      }
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(failing), trace });
    const events: ModelStreamEvent[] = [];
    const watching: string[] = [];

    await expect(runtime.run({ ...agent, model: "failing" }, { input: "hello" }, {
      onModelStreamEvent: (event) => {
        events.push(event);
        // A callback that throws on the notice does not hide the provider's error.
        if (event.kind === "model.stream.failed") throw new Error("display gone");
        watching.push(event.kind);
      }
    })).rejects.toThrow("503 upstream unavailable");

    expect(events.map((event) => event.kind)).toEqual(["model.stream.started", "model.stream.failed"]);
    expect(events[1]).toMatchObject({ error: "Model provider failing failed: 503 upstream unavailable", metadata: { providerId: "failing", fallback: true, synthetic: true } });
    expect(watching).toEqual(["model.stream.started"]);
    expect(trace.events.some((event) => event.kind.startsWith("model.stream."))).toBe(false);
  });

  it("emits nothing when streaming is off", async () => {
    const runtime = new OmegaRuntime({ streaming: "off" });
    const events: ModelStreamEvent[] = [];

    await runtime.run(agent, { input: "hello" }, { onModelStreamEvent: (event) => void events.push(event) });

    expect(events).toEqual([]);
  });

  it("a workflow neither records nor emits the synthetic events, so its trace and run record keep their shape", async () => {
    const trace = new InMemoryTraceSink();
    const writer: AgentSpec = { ...agent, id: "writer", name: "Writer" };
    const app = createOmega({ agents: [agent, writer], trace });

    const emitted: string[] = [];

    const result = await app.runWorkflow(defineTeam({ name: "Desk", agents: [agent, writer] }), "hello", {
      onEvent: (event) => void emitted.push(event.kind)
    });

    expect(result.status).toBe("succeeded");
    expect(emitted).toContain("workflow.started");
    expect(emitted).not.toContain("workflow.model.stream");
    expect(trace.events.some((event) => event.kind === "workflow.model.stream")).toBe(false);
  });
});
