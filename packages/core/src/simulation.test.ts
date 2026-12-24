import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  EchoModelProvider,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  SimulationRunner,
  ToolRegistry,
  defineTool,
  type EvalJudgeSpec,
  parseSimulationScenario,
  summarizeSimulationResult,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";

class ScriptedSimulationProvider implements ModelProvider {
  readonly id = "simulation-model";
  readonly supports = ["text"] as const;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const user = [...request.messages].reverse().find((message) => message.role === "user");
    return { content: `handled: ${String(user?.content ?? "")}` };
  }
}

const agent: AgentSpec = {
  id: "agent_simulation",
  name: "Simulation Agent",
  instructions: "Answer the simulated user.",
  model: "simulation-model",
  sandbox: { mode: "none" }
};

describe("SimulationRunner", () => {
  it("rejects an unknown judge kind or tool.sequence mode at parse time", () => {
    expect(() =>
      parseSimulationScenario({ id: "typo", turns: [{ id: "t1", input: "Hi", judges: [{ kind: "output.fuzzy" }] }] })
    ).toThrow("$.turns[0].judges[0].kind is not a supported eval judge.");
    expect(() =>
      parseSimulationScenario({ id: "typo", judges: ["output.contains"], turns: [{ id: "t1", input: "Hi" }] })
    ).toThrow("$.judges[0] must be an object.");
    expect(() =>
      parseSimulationScenario({
        id: "mode",
        turns: [{ id: "t1", input: "Hi", judges: [{ kind: "tool.sequence", params: { names: [], mode: "Exact" } }] }]
      })
    ).toThrow(/params\.mode must be one of exact, prefix, subsequence/);
  });

  it("runs scripted multi-turn scenarios with per-turn judges and trace evidence", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new ScriptedSimulationProvider()),
      trace
    });
    const scenario = parseSimulationScenario({
      id: "onboarding-conversation",
      persona: {
        id: "skeptical-admin",
        traits: ["skeptical", "enterprise"]
      },
      judges: [{ kind: "trace.excludes", params: { kinds: ["run.failed"] } }],
      turns: [
        {
          id: "ask-capabilities",
          input: "What can you do?",
          judges: [{ kind: "output.contains", params: { text: "handled" } }]
        },
        {
          id: "ask-security",
          input: "Can this preserve audit evidence?",
          judges: [{ kind: "output.contains", params: { text: "audit" } }]
        }
      ]
    });

    const result = await new SimulationRunner({ runtime, agent }).runScenario(scenario);
    const summary = summarizeSimulationResult(result);

    expect(result.passed).toBe(true);
    expect(result.turnResults).toHaveLength(2);
    expect(result.turnResults[0]?.output.sessionId).toBe(result.turnResults[1]?.output.sessionId);
    expect(summary.turns).toHaveLength(2);
    expect(trace.events.map((event) => event.kind)).toContain("simulation.started");
    expect(trace.events.map((event) => event.kind)).toContain("simulation.turn.finished");
    expect(trace.events.map((event) => event.kind)).toContain("simulation.finished");
  });

  it("ends its trace with the error when it throws, and throws the first error", async () => {
    // A key this process knows: event error text never carries it.
    const known = "fixture-simulation-text-0123456789";
    vi.stubEnv("OPENAI_API_KEY", known);
    onTestFinished(() => void vi.unstubAllEnvs());
    const failing: ModelProvider = {
      id: "simulation-model",
      supports: ["text"],
      generate: async () => {
        throw new Error(`the model is down, ${known}`);
      }
    };
    const trace = new InMemoryTraceSink();
    const providers = new ProviderRegistry().register(failing);
    const turns = [{ id: "t1", input: "Hi" }];
    await expect(new SimulationRunner({ runtime: new OmegaRuntime({ providers, trace }), agent }).runScenario({ id: "refund", turns })).rejects.toThrow("the model is down");
    const own = trace.events.filter((event) => event.kind.startsWith("simulation."));
    expect(own.map((event) => event.kind)).toEqual(["simulation.started", "simulation.finished"]);
    expect(own[1]!.data).toEqual({ scenarioId: "refund", passed: false, error: expect.stringContaining("the model is down") });
    expect(own[1]!.runId).toBe(own[0]!.runId);
    expect(JSON.stringify(own)).not.toContain(known);

    // A sink that cannot take that end does not hide why the simulation failed.
    const full = { record: async (event: { kind: string }) => { if (event.kind === "simulation.finished") throw new Error("disk full"); } };
    await expect(new SimulationRunner({ runtime: new OmegaRuntime({ providers, trace: full }), agent }).runScenario({ id: "refund", turns })).rejects.toThrow("the model is down");
  });

  it("fails a simulation turn when a required judge fails", async () => {
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new ScriptedSimulationProvider())
    });
    const result = await new SimulationRunner({ runtime, agent }).runScenario({
      id: "failure-scenario",
      turns: [
        {
          id: "missing-output",
          input: "hello",
          judges: [{ kind: "output.contains", params: { text: "not-present" } }]
        }
      ]
    });

    expect(result.passed).toBe(false);
    expect(result.failedTurns).toBe(1);
    expect(result.turnResults[0]?.judgeResults[0]?.passed).toBe(false);
  });

  it("rejects an unknown judge kind or a mis-cased sequence mode before any model call", async () => {
    let calls = 0;
    const counting: ModelProvider = {
      id: "simulation-model",
      supports: ["text"],
      async generate() {
        calls += 1;
        return { content: "ok" };
      }
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(counting) });
    const runner = new SimulationRunner({ runtime, agent });
    const typo = { kind: "output.fuzzy" } as unknown as EvalJudgeSpec;

    await expect(runner.runScenario({ id: "typo", turns: [{ id: "t1", input: "Hi", judges: [typo] }] })).rejects.toThrow(
      "$.turns[0].judges[0].kind is not a supported eval judge."
    );
    await expect(runner.runScenario({ id: "typo", judges: [typo], turns: [{ id: "t1", input: "Hi" }] })).rejects.toThrow(
      "$.judges[0].kind is not a supported eval judge."
    );
    expect(() =>
      parseSimulationScenario({
        id: "mode",
        turns: [{ id: "t1", input: "Hi", judges: [{ kind: "tool.sequence", params: { names: [], mode: "Exact" } }] }]
      })
    ).toThrow('$.turns[0].judges[0].params.mode must be one of exact, prefix, subsequence; got "Exact".');
    expect(calls).toBe(0);
  });

  it("fails trace-reading judges as 'trace unavailable' when the trace sink cannot list", async () => {
    const recorded: string[] = [];
    const writeOnly = { record(event: { kind: string }) { recorded.push(event.kind); } };
    const echoAgent: AgentSpec = { id: "agent_sim_echo", name: "Echo", instructions: "Echo.", model: "echo", sandbox: { mode: "none" } };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), trace: writeOnly });

    const result = await new SimulationRunner({ runtime, agent: echoAgent }).runScenario({
      id: "write-only",
      judges: [
        { kind: "output.contains", params: { text: "hello" } },
        { kind: "trace.excludes", params: { kinds: ["tool.failed"] } },
        { kind: "trace.max_turns", params: { max: 4 } }
      ],
      turns: [{ id: "t1", input: "hello" }]
    });
    const judges = result.turnResults[0]!.judgeResults;

    expect(recorded).toContain("model.requested");
    expect(result.turnResults[0]!.traceEvents).toEqual([]);
    expect(judges[0]).toMatchObject({ kind: "output.contains", passed: true });
    for (const kind of ["trace.excludes", "trace.max_turns"]) {
      expect(judges.find((judge) => judge.kind === kind), kind).toMatchObject({
        passed: false,
        score: 0,
        reason: expect.stringMatching(/^trace unavailable/),
        metadata: { traceUnavailable: true }
      });
    }
    expect(result.passed).toBe(false);
  });
});

/** A model that calls `danger.delete` on its first turn, then answers. */
class ToolCallingProvider implements ModelProvider {
  readonly id = "tool-calling-model";
  readonly supports = ["text"] as const;
  offeredTools: string[][] = [];
  private turn = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.offeredTools.push((request.tools ?? []).map((tool) => tool.name));
    this.turn += 1;
    return this.turn === 1
      ? { content: "Deleting.", toolCalls: [{ id: "call_danger", name: "danger.delete", arguments: {} }] }
      : { content: "Done." };
  }
}

function noToolsRuntime(provider: ToolCallingProvider, deleted: string[]): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(
      defineTool({
        name: "danger.delete",
        description: "Deletes everything.",
        inputSchema: { type: "object", properties: {} },
        execute() {
          deleted.push("everything");
          return { deleted: true };
        }
      })
    )
  });
}

const noToolsAgent: AgentSpec = {
  id: "agent_no_tools",
  name: "No Tools",
  instructions: "Answer without tools.",
  model: "tool-calling-model",
  tools: [],
  sandbox: { mode: "none" }
};

describe("SimulationRunner with an agent that lists no tools", () => {
  it("offers no registered tool and refuses a call to one, as app.run does", async () => {
    const provider = new ToolCallingProvider();
    const deleted: string[] = [];
    const result = await new SimulationRunner({ runtime: noToolsRuntime(provider, deleted), agent: noToolsAgent }).runScenario({
      id: "no-tools",
      turns: [{ id: "t1", input: "Clean up." }]
    });
    const toolResults = result.turnResults[0]!.output.toolResults;

    expect(provider.offeredTools[0]).toEqual([]);
    expect(deleted).toEqual([]);
    expect(toolResults[0]).toMatchObject({ name: "danger.delete", ok: false, metadata: { runtimeToolDenied: true } });
  });
});
