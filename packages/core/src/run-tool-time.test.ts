// A run's deadline and its tool calls, through the runtime: every call ends in time for the final answer, whoever set the
// deadline, and a run without one is untouched. Scripted models and tools; the short waits are real time.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  InMemoryTraceSink,
  LocalSandbox,
  OmegaRuntime,
  PidBudgetController,
  ProviderRegistry,
  resolvePidBudgetControllerOptionsFromEnv,
  ToolRegistry,
  type AgentSpec,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type OmegaRuntimeRunOptions,
  type Sandbox,
  type SandboxRunCommand,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolResult,
} from "./index.js";
import { registerBaselineBashTools } from "./baseline-bash-tools.js";
import { registerCorePersonalTools } from "./personal-tools.js";
import { createRunToolTime, RUN_DEADLINE_LIMIT } from "./run-tool-time.js";
import type { ToolRegistryExecutionOptions } from "./tools.js";

interface Setup {
  readonly tools: ToolRegistry;
  readonly call: { readonly name: string; readonly arguments: JsonObject };
  readonly options?: Partial<OmegaRuntimeRunOptions>;
  readonly sandbox?: Sandbox;
  readonly calls?: number;
}

/** One run that calls a tool `calls` times and then answers. */
async function run({ tools, call, options = {}, sandbox, calls = 1 }: Setup) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "time-model",
    supports: ["text", "tools"],
    generate: async (request) => {
      requests.push(request);
      return requests.length <= calls && request.toolChoice !== "none"
        ? {
            content: "",
            toolCalls: [{ id: `c${requests.length}`, name: call.name, arguments: call.arguments }],
          }
        : { content: "done" };
    },
  };
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools,
    trace,
    streaming: "off",
    maxTurns: 8,
    ...(sandbox === undefined ? {} : { sandboxFactory: () => sandbox }),
  });
  const agent: AgentSpec = {
    id: "time-agent",
    name: "Time",
    instructions: "Work.",
    model: provider.id,
    tools: [call.name],
    ...(sandbox === undefined ? { sandbox: { mode: "none" as const } } : {}),
  };
  const started = Date.now();
  const output = await runtime.run(agent, { input: "go" }, options as OmegaRuntimeRunOptions);
  const warnings = trace.events
    .filter((event) => event.kind === "runtime.budget_warning")
    .map((event) => event.data);
  return { output, requests, warnings, tookMs: Date.now() - started };
}

/** A tool that never ends by itself, and notes the context it got and whether its signal fired. */
function hangingTool(annotations: ToolDefinition["annotations"] = {}) {
  const seen: { context?: ToolExecutionContext; aborted: boolean } = { aborted: false };
  const tool: ToolDefinition = {
    name: "hang",
    description: "Never ends.",
    inputSchema: { type: "object" },
    annotations: { approval: { mode: "never" }, ...annotations },
    execute: (_input, context) => {
      seen.context = context;
      return new Promise((_resolve) => {
        context.signal?.addEventListener("abort", () => (seen.aborted = true), { once: true });
      });
    },
  };
  return { tool, seen };
}
const quickTool: ToolDefinition = {
  name: "quick",
  description: "Ends at once.",
  inputSchema: { type: "object" },
  annotations: { approval: { mode: "never" } },
  execute: () => ({ ok: true }),
};
const bashTools = () =>
  registerBaselineBashTools(new ToolRegistry(), {
    permissionEnforcement: false,
    allowNetwork: false,
    shellApproval: { mode: "never" },
  });

/** A sandbox that notes each command's limit, and ends it when `ends` says so. */
function notedSandbox(
  ends: (command: SandboxRunCommand) => { timedOut: boolean; stdout: string } = () => ({
    timedOut: false,
    stdout: "ok",
  }),
) {
  const limits: (number | undefined)[] = [];
  const sandbox = {
    mode: "local" as const,
    run: async (command: SandboxRunCommand) => {
      limits.push(command.timeoutMs);
      const { timedOut, stdout } = ends(command);
      return { exitCode: timedOut ? 124 : 0, stdout, stderr: "", timedOut };
    },
    readFile: async () => "",
    writeFile: async () => undefined,
  } as unknown as Sandbox;
  return { sandbox, limits };
}

describe("a tool call in a run with a deadline", () => {
  it("ends in time for the final answer although the tool has no limit of its own", async () => {
    const { tool, seen } = hangingTool();
    const { output, tookMs } = await run({
      tools: new ToolRegistry().register(tool),
      call: { name: "hang", arguments: {} },
      options: { deadline: { inMs: 4_000 } },
    });
    // The reserve of so short a run is half of it, so the call gets the other half.
    expect(tookMs).toBeLessThan(4_000);
    expect(output.content).toBe("done");
    expect(seen.aborted).toBe(true);
    expect(output.toolResults[0]).toMatchObject({
      ok: false,
      error: expect.stringMatching(
        /^Tool hang timed out after \d+ ms\. Limit: the run's deadline\.$/u,
      ),
      metadata: {
        timedOut: true,
        timeoutLimitSource: RUN_DEADLINE_LIMIT,
        timeBudget: { phase: "cut" },
      },
    });
  });

  it("does the same for the wall budget of a budget controller, which OMEGA_WALL_BUDGET_MS sets", async () => {
    const { tool, seen } = hangingTool();
    const options = resolvePidBudgetControllerOptionsFromEnv({ OMEGA_WALL_BUDGET_MS: "4000" });
    const { output, tookMs } = await run({
      tools: new ToolRegistry().register(tool),
      call: { name: "hang", arguments: {} },
      options: { pidBudgetController: new PidBudgetController(options) },
    });
    expect(tookMs).toBeLessThan(4_000);
    expect(seen.context).toMatchObject({
      deadlineAtMs: options.deadlineAtMs,
      commandTimeoutReserveMs: 2_000,
      minToolTimeoutMs: 1_000,
    });
    expect(output.toolResults[0]).toMatchObject({
      ok: false,
      metadata: { timeoutLimitSource: RUN_DEADLINE_LIMIT },
    });
  });

  it("takes the earlier of the two deadlines", async () => {
    const { sandbox, limits } = notedSandbox();
    const startedAtMs = Date.now();
    await run({
      tools: bashTools(),
      sandbox,
      call: { name: "shell", arguments: { command: "make", timeoutMs: 3_600_000 } },
      options: {
        deadline: { inMs: 3_600_000 },
        pidBudgetController: new PidBudgetController({
          startedAtMs,
          deadlineAtMs: startedAtMs + 100_000,
        }),
      },
    });
    expect(limits[0]).toBeLessThanOrEqual(90_000);
    expect(limits[0]).toBeGreaterThan(80_000);
  });

  it.each(["shell", "terminal_exec"])(
    "cuts the limit a %s call asks for to the time before the reserve",
    async (name) => {
      const { sandbox, limits } = notedSandbox();
      const options = { deadline: { inMs: 200_000 } };
      const tools = () =>
        name === "shell"
          ? bashTools()
          : registerCorePersonalTools(new ToolRegistry(), {
              permissionEnforcement: false,
              terminalApproval: { mode: "never" },
            });
      await run({
        tools: tools(),
        sandbox,
        options,
        call: { name, arguments: { command: "make", timeoutMs: 600_000 } },
      });
      await run({
        tools: tools(),
        sandbox,
        options,
        call: { name, arguments: { command: "make", timeoutMs: 7_000 } },
      });
      // 200 s less a tenth of it.
      expect(limits[0]).toBeLessThanOrEqual(180_000);
      expect(limits[0]).toBeGreaterThan(170_000);
      expect(limits[1]).toBe(7_000);
    },
  );

  it("still gives a last command the floor once the reserve has begun, and none after the deadline", async () => {
    const { sandbox, limits } = notedSandbox();
    const shell = bashTools().get("shell")!;
    const copy = (leftMs: number) => {
      const controller = new PidBudgetController({
        startedAtMs: Date.now() - 600_000,
        deadlineAtMs: Date.now() + leftMs,
      });
      const fields = createRunToolTime([controller], {}).contextFields({});
      expect(fields).toMatchObject({ minToolTimeoutMs: 5_000 });
      return shell.execute({ command: "cp best.txt answer.txt" }, {
        sandbox,
        ...fields,
      } as unknown as ToolExecutionContext);
    };
    // 20 s of about 620 s are left, and the reserve is 62 s.
    expect(await copy(20_000)).toMatchObject({ exitCode: 0 });
    expect(limits).toEqual([5_000]);
    expect(await copy(-1)).toMatchObject({
      exitCode: 1,
      stderr: "Command not started: deadline reserve exhausted.",
    });
    expect(limits).toEqual([5_000]);
  });

  it("leaves a shorter limit, and the name of the setting it came from, alone", async () => {
    const { tool } = hangingTool({ timeoutMs: 60 });
    const { output } = await run({
      tools: new ToolRegistry().register(tool),
      call: { name: "hang", arguments: {} },
      options: { deadline: { inMs: 60_000 } },
    });
    expect(output.toolResults[0]).toMatchObject({
      ok: false,
      error: "Tool hang timed out after 60 ms.",
      metadata: { timeoutMs: 60 },
    });
    expect(output.toolResults[0]?.metadata).not.toHaveProperty("timeBudget");
  });

  it("sets no timer for a deadline that is further away than a timer can wait", async () => {
    const { output } = await run({
      tools: new ToolRegistry().register(quickTool),
      call: { name: "quick", arguments: {} },
      options: { deadline: { inMs: 60 * 24 * 3_600_000 } },
    });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { ok: true } });
  });
});

describe("what the results and the trace say about the time", () => {
  it("tells the model that the deadline ended a command, and not to try a longer limit", async () => {
    const { sandbox } = notedSandbox(() => ({ timedOut: true, stdout: "step 3 of 9\n" }));
    const { output, requests } = await run({
      tools: bashTools(),
      sandbox,
      call: { name: "shell", arguments: { command: "make", timeoutMs: 900_000 } },
      options: { deadline: { inMs: 300_000 } },
    });
    const content = output.toolResults[0]?.content as JsonObject;
    expect(content).toMatchObject({
      timedOut: true,
      timeoutCutByDeadline: true,
      stdout: "step 3 of 9\n",
      timeBudget: { phase: "cut" },
    });
    expect(content.timeoutHint).not.toMatch(/re-run/u);
    const message = requests[1]!.messages.find((entry) => entry.role === "tool")!;
    expect(message.content).toContain("The run's deadline ended this call early.");
  });

  it("keeps the usual hint for a command that ran into its own limit", async () => {
    const { sandbox } = notedSandbox(() => ({ timedOut: true, stdout: "" }));
    const { output } = await run({
      tools: bashTools(),
      sandbox,
      call: { name: "shell", arguments: { command: "make", timeoutMs: 1_000 } },
      options: { deadline: { inMs: 300_000 } },
    });
    expect(output.toolResults[0]?.content).toMatchObject({
      timeoutHint: expect.stringMatching(/larger timeoutMs/u),
    });
    expect(output.toolResults[0]?.content).not.toHaveProperty("timeBudget");
  });

  /** A run whose clock moves on by `stepMs` with each tool call. */
  async function aging(
    stepMs: number,
    calls: number,
    options: Partial<OmegaRuntimeRunOptions> = {},
  ) {
    let now = Date.now();
    const tool: ToolDefinition = { ...quickTool, execute: () => ((now += stepMs), { ok: true }) };
    return run({
      tools: new ToolRegistry().register(tool),
      call: { name: "quick", arguments: {} },
      calls,
      options: {
        deadline: { inMs: 600_000, now: () => now },
        deadlineFinishNudge: false,
        ...options,
      },
    });
  }

  it("records one warning when the reserve is near, and puts the notice on each result from then on", async () => {
    const { output, warnings } = await aging(120_000, 5);
    // After the calls 480, 360, 240, 120 and 0 s are left; the reserve is 60 s, so the notice starts at 120 s.
    expect(
      output.toolResults.map(
        (result) => (result.metadata?.timeBudget as JsonObject | undefined)?.phase,
      ),
    ).toEqual([undefined, undefined, undefined, "approaching", "reserve"]);
    expect(warnings).toEqual([
      expect.objectContaining({
        limitSource: "deadline",
        phase: "approaching",
        remainingBudgetMs: 120_000,
        finalizationReserveMs: 60_000,
        nextToolTimeoutMs: 60_000,
      }),
    ]);
  });

  it("changes neither the content of other tools nor the requests to the model", async () => {
    const timed = await aging(130_000, 4);
    const plain = await run({
      tools: new ToolRegistry().register(quickTool),
      call: { name: "quick", arguments: {} },
      calls: 4,
    });
    expect(timed.output.toolResults.map((result) => result.content)).toEqual(
      plain.output.toolResults.map((result) => result.content),
    );
    const sent = ({ requests }: { requests: ModelRequest[] }) =>
      requests.map((request) => request.messages.map(({ role, content }) => ({ role, content })));
    expect(sent(timed)).toEqual(sent(plain));
  });

  it("records no warning when budget warnings are off", async () => {
    expect((await aging(140_000, 4, { budgetWarning: false })).warnings).toEqual([]);
  });
});

describe("a run without a deadline", () => {
  it("adds no field to the context, no limit to the call and nothing to the result", async () => {
    const { sandbox, limits } = notedSandbox();
    const { output, warnings } = await run({
      tools: bashTools(),
      sandbox,
      call: { name: "shell", arguments: { command: "make", timeoutMs: 600_000 } },
      options: { pidBudgetController: new PidBudgetController({ headlessAutonomous: false }) },
    });
    expect(limits).toEqual([600_000]);
    expect(warnings).toEqual([]);
    expect(output.toolResults[0]?.content).not.toHaveProperty("timeBudget");
    expect(output.toolResults[0]?.metadata).not.toHaveProperty("timeBudget");
  });

  it("hands on the very options and the very result it was given", () => {
    const options: ToolRegistryExecutionOptions = { timeoutMs: 5 };
    const result: ToolResult = { id: "c1", name: "shell", ok: true, content: { exitCode: 0 } };
    for (const states of [[], [undefined, undefined], [{}], [new PidBudgetController()]]) {
      const time = createRunToolTime(states, {});
      expect(time.contextFields({ commandTimeoutReserveMs: 1 })).toEqual({});
      expect(time.takeWarning()).toBeUndefined();
      expect(time.limit(quickTool, "quick", {}, options)).toBe(options);
      expect(time.note(result, {})).toBe(result);
    }
  });
});

describe.skipIf(process.platform === "win32")("a real command that would outlive its run", () => {
  it("is stopped early, keeps the output it had, and the run still answers before its deadline", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-run-tool-time-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const { output, tookMs } = await run({
      tools: bashTools(),
      sandbox: new LocalSandbox({ mode: "local", root }),
      call: {
        name: "shell",
        arguments: { command: "echo best so far: 42; sleep 30", timeoutMs: 300_000 },
      },
      options: { deadline: { inMs: 6_000 } },
    });
    expect(tookMs).toBeLessThan(6_000);
    expect(output.content).toBe("done");
    expect(output.toolResults[0]).toMatchObject({
      ok: true,
      content: {
        timedOut: true,
        timeoutCutByDeadline: true,
        stdout: "best so far: 42\n",
        timeBudget: { phase: "cut" },
      },
    });
  }, 20_000);
});
