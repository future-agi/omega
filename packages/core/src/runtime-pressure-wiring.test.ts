import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  RuntimePressure,
  ToolRegistry,
  defineTool,
  type AgentSpec,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";

/**
 * Proves the OmegaRuntime <-> RuntimePressure wiring ACTUATES (not just compiles):
 *   - repeated-identical-FAILURE collapses controllability into the freeze gate, emitting a
 *     `pressure.observed` event whose regime is `freeze-break` with `changeActionClass: true`;
 *   - the freeze regime's "[PRESSURE] change the CLASS of action" hint is INJECTED into a later
 *     turn's request — the capturing provider sees it, proving the hint is consumed by the model;
 *   - the organ never spuriously `mobilized` under failure (the anti-naive guarantee: the old
 *     monotone model would have escalated here);
 *   - with NO pressure organ configured, ZERO pressure.observed events fire and NO hint is injected
 *     (default-OFF, byte-identical).
 *
 * This is the "named-not-called" guard: a dormant organ would leave the trace empty and the
 * messages hint-free.
 */

/** Repeats the SAME failing action class every turn and records the messages it is given. */
class CapturingSpinProvider implements ModelProvider {
  readonly id: string;
  readonly supports = ["text"] as const;
  readonly seenMessages: Message[][] = [];
  private turn = 0;

  constructor(id = "spin-fail-model") {
    this.id = id;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.toolChoice === "none") {
      return { content: "Done." };
    }
    this.seenMessages.push(request.messages);
    this.turn += 1;
    return {
      content: "Trying the same thing again.",
      // Same name + same args every turn → a stable, repeated action class.
      toolCalls: [{ id: `spin_${this.turn}`, name: "spin_fail", arguments: { q: "same" } }]
    };
  }
}

/** Always throws the same way → the runtime records ok:false (failure is signalled by throwing). */
const failingTool = defineTool({
  name: "spin_fail",
  description: "A tool that fails the same way every time.",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  async execute() {
    throw new Error("same failure every time");
  }
});

const pressureAgent: AgentSpec = {
  id: "pressure-agent",
  name: "Pressure Agent",
  instructions: "Solve the task.",
  model: "spin-fail-model",
  tools: ["spin_fail"],
  sandbox: { mode: "none" }
};

function hasHint(seen: Message[][], needle: string): boolean {
  return seen.some((msgs) =>
    msgs.some((m) => typeof m.content === "string" && m.content.includes(needle))
  );
}

describe("runtime <-> pressure wiring (actuation)", () => {
  it("repeated identical FAILURE trips the freeze gate and injects a change-action-class hint into a later turn", async () => {
    const trace = new InMemoryTraceSink();
    const pressure = new RuntimePressure({ recentWindow: 5 });
    const provider = new CapturingSpinProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(failingTool),
      trace,
      maxTurns: 8,
      pressure
    });

    await runtime.run(pressureAgent, { input: "do the thing", sessionId: "prs-1" });

    const observed = trace.events.filter((e) => e.kind === "pressure.observed");
    expect(observed.length).toBeGreaterThanOrEqual(4); // ran on every tool-bearing turn

    // The repeated-identical-failure loop collapses controllability into the freeze gate.
    const freeze = observed.filter((e) => e.data?.["regime"] === "freeze-break");
    expect(freeze.length).toBeGreaterThanOrEqual(1);
    expect(freeze.some((e) => e.data?.["changeActionClass"] === true)).toBe(true);

    // ACTUATION (not just named): the freeze regime's hint reached the model on a later turn.
    expect(hasHint(provider.seenMessages, "[PRESSURE]")).toBe(true);
    const freezeHintTurn = provider.seenMessages.findIndex((msgs) =>
      msgs.some((m) => typeof m.content === "string" && m.content.includes("change the CLASS of action"))
    );
    expect(freezeHintTurn).toBeGreaterThan(0);

    // Anti-naive: the organ never mobilizes under failure (the old monotone model would have).
    expect(observed.every((e) => e.data?.["mobilized"] === false)).toBe(true);
  });

  it("emits NO pressure.observed events and injects NO hint when no pressure organ is configured (default-OFF)", async () => {
    const trace = new InMemoryTraceSink();
    const provider = new CapturingSpinProvider("spin-fail-model-off");
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(failingTool),
      trace,
      maxTurns: 6
      // no pressure organ
    });

    await runtime.run(
      { ...pressureAgent, model: "spin-fail-model-off" },
      { input: "do the thing", sessionId: "prs-off" }
    );

    expect(trace.events.map((e) => e.kind)).not.toContain("pressure.observed");
    expect(hasHint(provider.seenMessages, "[PRESSURE]")).toBe(false);
  });
});
