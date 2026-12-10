import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  RuntimeContextManager,
  ToolRegistry,
  createMetacognitionFromProvider,
  defineTool,
  type AgentSpec,
  type MetacognitionPort,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type MonitorThresholds,
  type TraceEvent
} from "./index.js";
import { METACOGNITION_PAYLOAD_MAX_CHARS } from "./metacognition-payload.js";

/**
 * The feeling-of-knowing monitor at the OmegaRuntime boundary: it must cost nothing on a healthy
 * run, still engage when the agent fixates, never read the system prompt or raw tool dumps, and
 * never hold the turn loop past its timeout. Measured before this gate: 25 monitor calls (131 s)
 * against 17 main-agent calls (119 s) for a one-line fix, each carrying ~83K chars.
 */

/** The chat/harness monitor thresholds (HARNESS_MONITOR_THRESHOLDS). */
const THRESHOLDS: MonitorThresholds = {
  compactAtTokenFraction: 0.7,
  consolidateAtEpisodicPressure: 1_000_000,
  stuckRepeatCount: 4,
  stallTurns: 6,
  maxFreshStarts: 3
};

/** Reads a DIFFERENT file every turn for `rounds` turns, then answers: steady, visible progress. */
class ProgressingProvider implements ModelProvider {
  readonly id = "progress-model";
  readonly supports = ["text"] as const;
  private turn = 0;
  constructor(private readonly rounds: number) {}

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn <= this.rounds) {
      return {
        content: `Reading file ${this.turn}.`,
        toolCalls: [{ id: `read_${this.turn}`, name: "read_file", arguments: { path: `src/file-${this.turn}.ts` } }]
      };
    }
    return { content: "Fixed the bug." };
  }
}

/** Repeats the SAME call for `spins` turns, then answers — the fixation signature. */
class FixatedProvider implements ModelProvider {
  readonly id = "fixated-model";
  readonly supports = ["text"] as const;
  private turn = 0;
  constructor(private readonly spins: number) {}

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn <= this.spins) {
      return {
        content: "Checking the status again.",
        toolCalls: [{ id: `status_${this.turn}`, name: "organism_status", arguments: { scope: "all" } }]
      };
    }
    return { content: "Done." };
  }
}

const readTool = defineTool({
  name: "read_file",
  description: "Read a file.",
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
  async execute(input) {
    return { path: String(input["path"]), text: `export const value = "${String(input["path"])}";` };
  }
});

const STATUS_DUMP = `STATUS_DUMP_BEGIN ${"organ=ok ".repeat(5_000)} STATUS_DUMP_END`;
const statusTool = defineTool({
  name: "organism_status",
  description: "Report organism status.",
  inputSchema: { type: "object", properties: { scope: { type: "string" } } },
  async execute() {
    // Identical every call (no new progress) and huge, like the real organism_status JSON.
    return { status: STATUS_DUMP };
  }
});

const SYSTEM_PROMPT = `SYSTEM_PROMPT_BEGIN You are a coding agent. ${"Follow the house rules. ".repeat(3_500)} SYSTEM_PROMPT_END`;

function agent(model: string): AgentSpec {
  return {
    id: "coder",
    name: "Coder",
    instructions: SYSTEM_PROMPT,
    model,
    tools: ["read_file", "organism_status"],
    sandbox: { mode: "none" }
  };
}

function countingPort(): MetacognitionPort & { readonly calls: () => number } {
  let calls = 0;
  return {
    id: "counting-monitor",
    calls: () => calls,
    async assessConfidence() {
      calls += 1;
      return { confidence: 0.8, rationale: "fixture" };
    }
  };
}

function reviewed(trace: InMemoryTraceSink): TraceEvent[] {
  return trace.events.filter((event) => event.kind === "context.reviewed");
}

function runtimeFor(provider: ModelProvider, contextManager: RuntimeContextManager, trace: InMemoryTraceSink): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(readTool).register(statusTool),
    trace,
    maxTurns: 14,
    contextManager
  });
}

describe("metacognition monitor gate at the runtime boundary", () => {
  it("a healthy 10-round run makes 0 model FOK calls and reviews every round on the proxy", async () => {
    const port = countingPort();
    const trace = new InMemoryTraceSink();
    const runtime = runtimeFor(
      new ProgressingProvider(10),
      new RuntimeContextManager({ thresholds: THRESHOLDS, windowMax: 180_000, metacognition: port }),
      trace
    );

    const output = await runtime.run(agent("progress-model"), { input: "Fix the off-by-one in the parser." });

    expect(output.content).toBe("Fixed the bug.");
    expect(port.calls()).toBe(0);
    const reviews = reviewed(trace);
    expect(reviews).toHaveLength(10);
    expect(reviews.every((event) => event.data?.["fokSource"] === "proxy")).toBe(true);
    expect(reviews.every((event) => event.data?.["action"] === "continue")).toBe(true);
  });

  it("with Rule 5 armed and nothing recalled, a healthy run is not halted on the proxy FOK", async () => {
    // A recall port that finds nothing makes recallCoverage 0, so the proxy FOK is 0. Rule 5a would
    // escalate on it every turn; the gate hands that turn to the model instead.
    const port = countingPort();
    const trace = new InMemoryTraceSink();
    const runtime = runtimeFor(
      new ProgressingProvider(3),
      new RuntimeContextManager({
        thresholds: { ...THRESHOLDS, lowConfidence: 0.3 },
        windowMax: 180_000,
        metacognition: port,
        recall: () => []
      }),
      trace
    );

    const output = await runtime.run(agent("progress-model"), { input: "Fix the off-by-one in the parser." });

    expect(output.content).toBe("Fixed the bug.");
    expect(trace.events.some((event) => event.kind === "context.escalated")).toBe(false);
    const reviews = reviewed(trace);
    expect(reviews).toHaveLength(3);
    expect(port.calls()).toBe(3);
    expect(reviews.every((event) => event.data?.["fokSource"] === "model")).toBe(true);
    expect(reviews.every((event) => String(event.data?.["metacognitionTrigger"]).includes("low proxy FOK"))).toBe(true);
    expect(reviews.every((event) => event.data?.["action"] === "continue")).toBe(true);
  });

  it("with Rule 5 armed and no recall port, there is no coverage to judge, so the model is not asked", async () => {
    const port = countingPort();
    const trace = new InMemoryTraceSink();
    const runtime = runtimeFor(
      new ProgressingProvider(3),
      new RuntimeContextManager({
        thresholds: { ...THRESHOLDS, lowConfidence: 0.3 },
        windowMax: 180_000,
        metacognition: port
      }),
      trace
    );

    const output = await runtime.run(agent("progress-model"), { input: "Fix the off-by-one in the parser." });

    expect(output.content).toBe("Fixed the bug.");
    expect(trace.events.some((event) => event.kind === "context.escalated")).toBe(false);
    expect(port.calls()).toBe(0);
    expect(reviewed(trace).every((event) => event.data?.["action"] === "continue")).toBe(true);
  });

  it("a fixated run consults the model at least once and still fresh-starts on the stuck rule", async () => {
    const port = countingPort();
    const trace = new InMemoryTraceSink();
    const contextManager = new RuntimeContextManager({ thresholds: THRESHOLDS, windowMax: 180_000, metacognition: port });
    const runtime = runtimeFor(new FixatedProvider(5), contextManager, trace);

    await runtime.run(agent("fixated-model"), { input: "Find out why the organ is unhealthy." });

    expect(port.calls()).toBeGreaterThanOrEqual(1);
    const consulted = reviewed(trace).filter((event) => event.data?.["fokSource"] === "model");
    expect(consulted.length).toBe(port.calls());
    expect(String(consulted[0]?.data?.["metacognitionTrigger"])).toContain("repeat");
    // Turn 1 is a first occurrence: nothing looked wrong yet, so no model call was spent on it.
    expect(reviewed(trace)[0]?.data?.["fokSource"]).toBe("proxy");
    // Trouble handling is unchanged: the 4th identical turn still trips the stuck rule.
    expect(trace.events.filter((event) => event.kind === "context.fresh_start")).toHaveLength(1);
    expect(contextManager.freshStartsUsed).toBe(1);
  });

  it("caps the monitor request and never sends the system prompt or the raw status dump", async () => {
    const monitorRequests: ModelRequest[] = [];
    const main = new FixatedProvider(3);
    const provider: ModelProvider = {
      id: "shared-model",
      supports: ["text"],
      async generate(request) {
        if (request.agent.id === "monitor") {
          monitorRequests.push(request);
          return { content: '{"confidence":0.4,"rationale":"Repeating the same status read."}' };
        }
        return main.generate();
      }
    };
    const trace = new InMemoryTraceSink();
    const runtime = runtimeFor(
      provider,
      new RuntimeContextManager({
        thresholds: THRESHOLDS,
        windowMax: 180_000,
        metacognition: createMetacognitionFromProvider(provider, {
          id: "monitor",
          name: "Monitor",
          model: "shared-model",
          instructions: "Assess the agent's calibrated confidence (feeling-of-knowing) for the current goal."
        })
      }),
      trace
    );

    await runtime.run(agent("shared-model"), { input: "Find out why the organ is unhealthy." });

    expect(monitorRequests.length).toBeGreaterThanOrEqual(1);
    for (const request of monitorRequests) {
      const text = request.messages.map((message) => (typeof message.content === "string" ? message.content : "")).join("");
      expect(text.length).toBeLessThanOrEqual(METACOGNITION_PAYLOAD_MAX_CHARS);
      expect(text).not.toContain("SYSTEM_PROMPT_BEGIN");
      expect(text).not.toContain("Follow the house rules.");
      expect(text).not.toContain("STATUS_DUMP_END");
      // The evidence it does carry is the goal, the last action/outcome and the recent episodes.
      expect(text).toContain("Goal: Find out why the organ is unhealthy.");
      expect(text).toContain("Last action: organism_status");
      expect(text).toContain("Last outcome: organism_status: ok");
      expect(text).toContain("STATUS_DUMP_BEGIN");
    }
  });

  it("falls back to the proxy FOK when the monitor overruns its timeout, and aborts the call", async () => {
    const signals: AbortSignal[] = [];
    const hangingPort: MetacognitionPort = {
      id: "hanging-monitor",
      assessConfidence(_goal, context) {
        if (context.signal !== undefined) signals.push(context.signal);
        return new Promise(() => undefined);
      }
    };
    const trace = new InMemoryTraceSink();
    const runtime = runtimeFor(
      new FixatedProvider(3),
      new RuntimeContextManager({
        thresholds: THRESHOLDS,
        windowMax: 180_000,
        metacognition: hangingPort,
        metacognitionTimeoutMs: 25
      }),
      trace
    );

    // Before the gate this run never finished: the turn loop awaited the hanging monitor.
    const output = await runtime.run(agent("fixated-model"), { input: "Find out why the organ is unhealthy." });

    expect(output.content).toBe("Done.");
    const timedOut = reviewed(trace).filter((event) => event.data?.["fokSource"] === "timeout");
    expect(timedOut.length).toBeGreaterThanOrEqual(1);
    expect(timedOut.every((event) => event.data?.["action"] === "continue")).toBe(true);
    expect(signals.length).toBe(timedOut.length);
    expect(signals.every((signal) => signal.aborted && (signal.reason as Error).name === "TimeoutError")).toBe(true);
  });
});
