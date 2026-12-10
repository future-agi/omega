import { describe, expect, it } from "vitest";
import { OmegaRuntime, ProviderRegistry, ToolRegistry, type AgentSpec, type ModelProvider, type OmegaRuntimeRunOptions } from "./index.js";
import { registerBaselineBashTools } from "./baseline-bash-tools.js";
import type { Sandbox, SandboxRunCommand, ToolDefinition, ToolExecutionContext } from "./types.js";

// Loaded per test so each case reports on its own while the helper module is absent.
type Span = { readonly deadlineAtMs?: number; readonly commandTimeoutReserveMs?: number };
type Helpers = {
  readonly registerRunDeadlineSpan?: <T extends object>(state: T, endsAt: number, total: number) => T;
  readonly toolRunDeadline?: (state: object | undefined, caller: Span) => Span;
};
async function helpers(): Promise<Required<Helpers>> {
  const loaded = (await import("./tool-run-deadline.js").catch(() => ({}))) as Helpers;
  if (loaded.registerRunDeadlineSpan === undefined || loaded.toolRunDeadline === undefined) throw new Error("tool-run-deadline helpers are missing");
  return loaded as Required<Helpers>;
}

/** One run: a call to the probe tool, then the answer. Returns the tool context each call saw and the clock then. */
async function runWithProbe(options: Record<string, unknown>, clock: () => number = Date.now) {
  const seen: Array<{ context: ToolExecutionContext; at: number }> = [];
  const probe: ToolDefinition = {
    name: "probe",
    description: "Records its context.",
    inputSchema: { type: "object" },
    annotations: { approval: { mode: "never" } },
    execute: (_input, context) => { seen.push({ context, at: clock() }); return { ok: true }; }
  };
  let turn = 0;
  const provider: ModelProvider = {
    id: "probe-model", supports: ["text"],
    async generate() {
      turn += 1;
      return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name: "probe", arguments: {} }] } : { content: "done" };
    }
  };
  const spec: AgentSpec = { id: "probe-agent", name: "Probe", instructions: "Probe.", model: "probe-model", tools: ["probe"], sandbox: { mode: "none" } };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(probe), streaming: "off", maxTurns: 4 });
  const output = await runtime.run(spec, { input: "go" }, options as OmegaRuntimeRunOptions);
  return { seen, output };
}

describe("run deadline in the tool context", () => {
  it("hands the tool the run's end and a tenth of the span as command reserve", async () => {
    const start = 1_700_000_000_000;
    const { seen } = await runWithProbe({ deadline: { inMs: 600_000, now: () => start } }, () => start);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.context.deadlineAtMs).toBe(start + 600_000);
    expect(seen[0]!.context.commandTimeoutReserveMs).toBe(60_000);
  });

  it("gives a short run the 5 s reserve floor, leaving time for a command at the first tool call", async () => {
    const start = 1_700_000_000_000;
    const { seen } = await runWithProbe({ deadline: { inMs: 30_000, now: () => start } }, () => start);
    expect(seen).toHaveLength(1);
    const { context, at } = seen[0]!;
    expect(context.deadlineAtMs).toBe(start + 30_000);
    expect(context.commandTimeoutReserveMs).toBe(5_000);
    expect(context.deadlineAtMs! - at - context.commandTimeoutReserveMs!).toBeGreaterThan(0);
  });

  it("caps the reserve of a long run at 120 s", async () => {
    const before = Date.now();
    const { seen } = await runWithProbe({ deadline: { inMs: 3_600_000 } });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.context.commandTimeoutReserveMs).toBe(120_000);
    expect(seen[0]!.context.deadlineAtMs).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(seen[0]!.context.deadlineAtMs).toBeLessThanOrEqual(Date.now() + 3_600_000);
  });

  it("adds no deadline fields to the tool context of a run without a deadline", async () => {
    const { seen } = await runWithProbe({});
    expect(seen).toHaveLength(1);
    expect("deadlineAtMs" in seen[0]!.context).toBe(false);
    expect("commandTimeoutReserveMs" in seen[0]!.context).toBe(false);
    // Guards against a vacuous pass: the deadline run above does carry the fields.
    const timed = await runWithProbe({ deadline: { inMs: 600_000 } });
    expect("deadlineAtMs" in timed.seen[0]!.context).toBe(true);
  });

  it("lets the shell tool run its first command in a 30 s run, capped below the reserve", async () => {
    const commands: SandboxRunCommand[] = [];
    const sandbox = {
      mode: "local" as const,
      run: async (command: SandboxRunCommand) => { commands.push(command); return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false }; },
      readFile: async () => "",
      writeFile: async () => undefined
    } as unknown as Sandbox;
    let turn = 0;
    const provider: ModelProvider = {
      id: "shell-model", supports: ["text"],
      async generate() {
        turn += 1;
        return turn === 1 ? { content: "", toolCalls: [{ id: "s1", name: "shell", arguments: { command: "true", timeoutMs: 600_000 } }] } : { content: "done" };
      }
    };
    const tools = registerBaselineBashTools(new ToolRegistry(), { permissionEnforcement: false, allowNetwork: false, shellApproval: { mode: "never" } });
    const spec: AgentSpec = { id: "shell-agent", name: "Shell", instructions: "Run.", model: "shell-model", tools: ["shell"] };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, streaming: "off", maxTurns: 4, sandboxFactory: () => sandbox });
    const output = await runtime.run(spec, { input: "go" }, { deadline: { inMs: 30_000 } } as unknown as OmegaRuntimeRunOptions);
    expect(output.toolResults).toHaveLength(1);
    expect(JSON.stringify(output.toolResults[0]!.output ?? null)).not.toContain("deadline reserve exhausted");
    expect(commands).toHaveLength(1);
    expect(commands[0]!.timeoutMs).toBeGreaterThan(0);
    expect(commands[0]!.timeoutMs).toBeLessThanOrEqual(25_000);
  });

  it("lets the shell tool run its first command in a 3 s run, with the reserve at half the run", async () => {
    const commands: SandboxRunCommand[] = [];
    const sandbox = {
      mode: "local" as const,
      run: async (command: SandboxRunCommand) => { commands.push(command); return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false }; },
      readFile: async () => "",
      writeFile: async () => undefined
    } as unknown as Sandbox;
    let turn = 0;
    const provider: ModelProvider = {
      id: "shell-model", supports: ["text"],
      async generate() {
        turn += 1;
        return turn === 1 ? { content: "", toolCalls: [{ id: "s1", name: "shell", arguments: { command: "true", timeoutMs: 600_000 } }] } : { content: "done" };
      }
    };
    const tools = registerBaselineBashTools(new ToolRegistry(), { permissionEnforcement: false, allowNetwork: false, shellApproval: { mode: "never" } });
    const spec: AgentSpec = { id: "shell-agent", name: "Shell", instructions: "Run.", model: "shell-model", tools: ["shell"] };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, streaming: "off", maxTurns: 4, sandboxFactory: () => sandbox });
    const output = await runtime.run(spec, { input: "go" }, { deadline: { inMs: 3_000 } } as unknown as OmegaRuntimeRunOptions);
    expect(output.toolResults).toHaveLength(1);
    expect(JSON.stringify(output.toolResults[0]!.output ?? null)).not.toContain("deadline reserve exhausted");
    expect(commands).toHaveLength(1);
    expect(commands[0]!.timeoutMs).toBeGreaterThan(0);
    expect(commands[0]!.timeoutMs).toBeLessThanOrEqual(1_500);
  });
});

describe("toolRunDeadline", () => {
  const load = async () => {
    const { registerRunDeadlineSpan, toolRunDeadline } = await helpers();
    return { registerRunDeadlineSpan, toolRunDeadline, span: (endsAt: number, total: number) => registerRunDeadlineSpan({}, endsAt, total) };
  };

  it("returns an empty object with no span and no caller deadline", async () => {
    const { toolRunDeadline } = await load();
    expect(toolRunDeadline(undefined, {})).toEqual({});
    expect(toolRunDeadline({}, { commandTimeoutReserveMs: 1_000 })).toEqual({});
  });

  it("returns the span's end and the proportional reserve for a span only", async () => {
    const { toolRunDeadline, span } = await load();
    expect(toolRunDeadline(span(1_000_000, 600_000), {})).toEqual({ deadlineAtMs: 1_000_000, commandTimeoutReserveMs: 60_000 });
    expect(toolRunDeadline(span(1_000_000, 30_000), {})).toEqual({ deadlineAtMs: 1_000_000, commandTimeoutReserveMs: 5_000 });
    expect(toolRunDeadline(span(9_000_000, 3_600_000), {})).toEqual({ deadlineAtMs: 9_000_000, commandTimeoutReserveMs: 120_000 });
  });

  it("caps a derived reserve at half the run's span", async () => {
    const { toolRunDeadline, span } = await load();
    expect(toolRunDeadline(span(1_000_000, 3_000), {})).toEqual({ deadlineAtMs: 1_000_000, commandTimeoutReserveMs: 1_500 });
    expect(toolRunDeadline(span(1_000_000, 600_000), {})).toEqual({ deadlineAtMs: 1_000_000, commandTimeoutReserveMs: 60_000 });
    expect(toolRunDeadline(span(9_000_000, 3_600_000), {})).toEqual({ deadlineAtMs: 9_000_000, commandTimeoutReserveMs: 120_000 });
    expect(toolRunDeadline(span(1_000_000, 3_001), {})).toEqual({ deadlineAtMs: 1_000_000, commandTimeoutReserveMs: 1_500 });
  });

  it("keeps a caller's reserve above half the run's span", async () => {
    const { toolRunDeadline, span } = await load();
    expect(toolRunDeadline(span(1_000_000, 3_000), { commandTimeoutReserveMs: 2_500 })).toEqual({ deadlineAtMs: 1_000_000, commandTimeoutReserveMs: 2_500 });
  });

  it("returns an empty object for a caller deadline only, so the caller's fields stand", async () => {
    const { toolRunDeadline } = await load();
    expect(toolRunDeadline(undefined, { deadlineAtMs: 500 })).toEqual({});
    expect(toolRunDeadline({}, { deadlineAtMs: 500, commandTimeoutReserveMs: 10 })).toEqual({});
  });

  it("takes the earlier deadline when both are set", async () => {
    const { toolRunDeadline, span } = await load();
    expect(toolRunDeadline(span(1_000_000, 600_000), { deadlineAtMs: 900_000 })).toEqual({ deadlineAtMs: 900_000, commandTimeoutReserveMs: 60_000 });
    expect(toolRunDeadline(span(1_000_000, 600_000), { deadlineAtMs: 2_000_000 })).toEqual({ deadlineAtMs: 1_000_000, commandTimeoutReserveMs: 60_000 });
  });

  it("keeps the caller's reserve when it sets one", async () => {
    const { toolRunDeadline, span } = await load();
    expect(toolRunDeadline(span(1_000_000, 600_000), { commandTimeoutReserveMs: 7 })).toEqual({ deadlineAtMs: 1_000_000, commandTimeoutReserveMs: 7 });
    expect(toolRunDeadline(span(1_000_000, 600_000), { deadlineAtMs: 900_000, commandTimeoutReserveMs: 0 })).toEqual({ deadlineAtMs: 900_000, commandTimeoutReserveMs: 0 });
  });

  it("ignores a span whose total is not a positive finite number", async () => {
    const { toolRunDeadline, span } = await load();
    expect(toolRunDeadline(span(1_000_000, 0), {})).toEqual({});
    expect(toolRunDeadline(span(1_000_000, -5), {})).toEqual({});
    expect(toolRunDeadline(span(1_000_000, Number.NaN), {})).toEqual({});
    expect(toolRunDeadline(span(1_000_000, Number.POSITIVE_INFINITY), { deadlineAtMs: 500 })).toEqual({});
  });

  it("returns the state it registers", async () => {
    const { registerRunDeadlineSpan } = await load();
    const state = {};
    expect(registerRunDeadlineSpan(state, 1, 1)).toBe(state);
  });
});
