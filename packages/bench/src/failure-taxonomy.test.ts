import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  type AgentSpec,
  type ModelProvider,
  type ModelResponse,
  type RunInput,
  type RunOutput
} from "@omega/core";
import {
  formatRepairFailureSignal,
  summarizeRepairFailureSignal
} from "./failure-taxonomy.js";
import { createTerminalBenchRunPlan, loadTerminalBenchTask } from "./terminal-bench.js";
import { registerTerminalTools } from "./terminal-tools.js";
import { runTerminalBenchRepairLoop } from "./repair-controller.js";
import type {
  TerminalBenchRepairStepResult,
  TerminalBenchRuntimeRunner,
  TerminalBenchValidationResult
} from "./types.js";

function failedValidationStep(
  stdout: string,
  options: {
    readonly iteration?: number;
    readonly stepId?: string;
    readonly exitCode?: number;
    readonly timedOut?: boolean;
  } = {}
): TerminalBenchRepairStepResult {
  const validation: TerminalBenchValidationResult = {
    taskId: "demo-task",
    passed: false,
    durationMs: 12,
    command: "bash run-tests.sh",
    result: {
      exitCode: options.exitCode ?? 1,
      stdout,
      stderr: "",
      timedOut: options.timedOut ?? false
    }
  };
  return {
    iteration: options.iteration ?? 1,
    stepId: options.stepId ?? "full-test",
    phase: "full-test",
    title: "Full test",
    status: "validation-failed",
    durationMs: 12,
    runId: "run-1",
    traceId: "trace-1",
    outputPreview: stdout,
    toolResults: [],
    validation
  };
}

function inspectStep(): TerminalBenchRepairStepResult {
  return {
    iteration: 1,
    stepId: "inspect",
    phase: "inspect",
    title: "Inspect",
    status: "completed",
    durationMs: 4,
    runId: "run-0",
    traceId: "trace-0",
    outputPreview: "Listed files.",
    toolResults: [{ id: "t0", name: "terminal.list_dir", ok: true, contentPreview: "[]" }]
  };
}

describe("summarizeRepairFailureSignal", () => {
  it("returns undefined when no failing validation, tool, or controller signal exists", () => {
    expect(summarizeRepairFailureSignal([])).toBeUndefined();
    expect(summarizeRepairFailureSignal([inspectStep()])).toBeUndefined();
  });

  it("classifies an assertion failure as test_assertion with the reproducer remediation", () => {
    const signal = summarizeRepairFailureSignal([
      inspectStep(),
      failedValidationStep("FAILED tests/test_app.py::test_sum - AssertionError: expected 6 actual 5")
    ]);

    expect(signal).toBeDefined();
    expect(signal?.primaryCategory).toBe("test_assertion");
    expect(signal?.primaryRemediation).toContain("narrower reproducer");
    expect(signal?.lastExitCode).toBe(1);
    expect(signal?.lastTimedOut).toBe(false);
  });

  it("classifies a missing artifact failure", () => {
    const signal = summarizeRepairFailureSignal([
      failedValidationStep("cat: answer.txt: No such file or directory")
    ]);

    expect(signal?.primaryCategory).toBe("missing_artifact");
    expect(signal?.primaryRemediation).toContain("output paths");
  });

  it("prefers a critical category over a warning category as the primary blocker", () => {
    // A single failing validation can match both a critical (dependency_missing)
    // and a warning (test_assertion) signature; the critical one must lead.
    const signal = summarizeRepairFailureSignal([
      failedValidationStep("ModuleNotFoundError: No module named 'numpy'. FAILED: expected import to succeed")
    ]);

    expect(signal?.primaryCategory).toBe("dependency_missing");
    expect(signal?.categories[0]).toBe("dependency_missing");
    expect(signal?.categories).toContain("test_assertion");
    // categories are deduped and most-severe-first.
    expect(new Set(signal?.categories).size).toBe(signal?.categories.length);
  });

  it("captures a timeout as critical with lastTimedOut set", () => {
    const signal = summarizeRepairFailureSignal([
      failedValidationStep("tests still running...", { timedOut: true, exitCode: 124 })
    ]);

    expect(signal?.primaryCategory).toBe("timeout");
    expect(signal?.lastTimedOut).toBe(true);
    expect(signal?.lastExitCode).toBe(124);
    expect(signal?.primaryRemediation).toContain("narrow");
  });

  it("classifies a controller/phase error step", () => {
    const errorStep: TerminalBenchRepairStepResult = {
      iteration: 1,
      stepId: "controller",
      phase: "full-test",
      title: "Repair controller",
      status: "error",
      durationMs: 0,
      outputPreview: "",
      toolResults: [],
      error: "runtime crashed mid-phase"
    };

    const signal = summarizeRepairFailureSignal([errorStep]);
    expect(signal?.primaryCategory).toBe("controller_error");
    expect(signal?.lastExitCode).toBeUndefined();
    expect(signal?.lastTimedOut).toBeUndefined();
  });

  it("reads the most recent failing validation for exit metadata", () => {
    const signal = summarizeRepairFailureSignal([
      failedValidationStep("SyntaxError: invalid syntax", { iteration: 1, exitCode: 2 }),
      failedValidationStep("AssertionError: mismatch", { iteration: 2, exitCode: 7 })
    ]);
    // Latest failing validation drives the exit code.
    expect(signal?.lastExitCode).toBe(7);
    // Critical syntax error still outranks the warning-level assertion as primary.
    expect(signal?.primaryCategory).toBe("syntax_or_compile_error");
  });

  it("dedupes remediations and orders the primary remediation first", () => {
    const signal = summarizeRepairFailureSignal([
      failedValidationStep("AssertionError: expected 1", { iteration: 1 }),
      failedValidationStep("AssertionError: expected 2", { iteration: 2 })
    ]);
    expect(signal?.remediations[0]).toBe(signal?.primaryRemediation);
    expect(new Set(signal?.remediations).size).toBe(signal?.remediations.length);
  });
});

describe("formatRepairFailureSignal", () => {
  it("returns an empty string for an undefined signal", () => {
    expect(formatRepairFailureSignal(undefined)).toBe("");
  });

  it("renders a deterministic classified-blocker block the next phase can act on", () => {
    const signal = summarizeRepairFailureSignal([
      failedValidationStep("FAILED test_sum - AssertionError: expected 6 actual 5")
    ]);
    const block = formatRepairFailureSignal(signal);

    expect(block).toContain("Classified blocker (do not re-derive it; act on it):");
    expect(block).toContain("Primary failure category: test_assertion (exit 1).");
    expect(block).toContain("Prescribed next action for this blocker:");
    expect(block).toContain("narrower reproducer");
    // Same input renders byte-identically (determinism).
    expect(formatRepairFailureSignal(summarizeRepairFailureSignal([
      failedValidationStep("FAILED test_sum - AssertionError: expected 6 actual 5")
    ]))).toBe(block);
  });

  it("annotates a timeout and surfaces secondary categories", () => {
    const signal = summarizeRepairFailureSignal([
      failedValidationStep("ModuleNotFoundError: No module named 'x'; tests still running", {
        timedOut: true,
        exitCode: 124
      })
    ]);
    const block = formatRepairFailureSignal(signal);
    expect(block).toContain("(timed out)");
    expect(block).toContain("Also observed:");
  });

  it("caps the rendered remediations at three lines", () => {
    const signal = summarizeRepairFailureSignal([
      failedValidationStep(
        "ModuleNotFoundError: No module named 'x'. SyntaxError: bad. permission denied. cat: a: No such file or directory"
      )
    ]);
    const block = formatRepairFailureSignal(signal);
    const remediationLines = block.split("\n").filter((line) => line.startsWith("- "));
    expect(remediationLines.length).toBeLessThanOrEqual(3);
    expect(remediationLines.length).toBeGreaterThan(0);
  });
});

class NoChangeProvider implements ModelProvider {
  readonly id = "no-change";
  readonly supports = ["text", "file", "event"] as const;

  async generate(): Promise<ModelResponse> {
    return { content: "Inspected the workspace but made no filesystem change." };
  }
}

/** Records the prompt each phase receives so we can assert what the next phase sees. */
class CapturingRuntime implements TerminalBenchRuntimeRunner {
  readonly inputs: string[] = [];

  constructor(private readonly inner: OmegaRuntime) {}

  async run(agent: AgentSpec, input: RunInput): Promise<RunOutput> {
    this.inputs.push(typeof input.input === "string" ? input.input : JSON.stringify(input.input));
    return this.inner.run(agent, input);
  }
}

describe("repair controller feeds the classified blocker into the next phase prompt", () => {
  it("injects the failure signal after the first failing full-test", async () => {
    const taskDir = await mkdtemp(path.join(tmpdir(), "omega-tbench-failure-signal-"));
    await writeFile(
      path.join(taskDir, "task.yaml"),
      [
        "instruction: |-",
        "  Write omega into answer.txt.",
        "difficulty: signal",
        "category: controller",
        "parser_name: bash",
        "max_agent_timeout_sec: 10",
        "max_test_timeout_sec: 10"
      ].join("\n"),
      "utf8"
    );
    await writeFile(
      path.join(taskDir, "run-tests.sh"),
      "#!/usr/bin/env bash\nset -euo pipefail\ntest \"$(cat answer.txt)\" = \"omega\"\n",
      { encoding: "utf8", mode: 0o755 }
    );

    const task = await loadTerminalBenchTask(taskDir);
    const plan = createTerminalBenchRunPlan(task, {
      model: "no-change",
      sandboxRoot: taskDir,
      maxRepairIterations: 2
    });
    const inner = new OmegaRuntime({
      providers: new ProviderRegistry().register(new NoChangeProvider()),
      tools: registerTerminalTools(),
      maxTurns: 1,
      sandboxFactory: () => new LocalSandbox(taskDir)
    });
    const runtime = new CapturingRuntime(inner);

    const result = await runTerminalBenchRepairLoop(plan, {
      runtime,
      sandbox: new LocalSandbox(taskDir),
      runId: "tb_repair_failure_signal"
    });

    expect(result.status).toBe("failed");
    // Iteration 1 has no prior failure, so its prompts must NOT carry the block.
    const stepsPerIteration = plan.repairLoop.steps.length;
    const iterationOnePrompts = runtime.inputs.slice(0, stepsPerIteration);
    for (const prompt of iterationOnePrompts) {
      expect(prompt).not.toContain("Classified blocker (do not re-derive it; act on it):");
    }
    // Iteration 2 ran after a failing full-test, so at least one of its prompts
    // must carry the classified blocker plus the prescribed missing-artifact action.
    const iterationTwoPrompts = runtime.inputs.slice(stepsPerIteration);
    expect(iterationTwoPrompts.length).toBeGreaterThan(0);
    const withSignal = iterationTwoPrompts.filter((prompt) =>
      prompt.includes("Classified blocker (do not re-derive it; act on it):")
    );
    expect(withSignal.length).toBeGreaterThan(0);
    expect(withSignal[0]).toContain("Primary failure category: missing_artifact");
    expect(withSignal[0]).toContain("output paths");
  });
});
