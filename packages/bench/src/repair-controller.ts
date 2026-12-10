import { createId, type ContentPart, type JsonValue, type RunOutput } from "@omega/core";
import {
  analyzeTerminalBenchRepairFailure,
  formatRepairFailureSignal,
  summarizeRepairFailureSignal
} from "./failure-taxonomy.js";
import { formatTerminalBenchRepairLoop, validateTerminalBenchTask } from "./terminal-bench.js";
import { terminalBenchRepairCheckpointId } from "./repair-checkpoints.js";
import type {
  TerminalBenchRepairRunOptions,
  TerminalBenchRepairRunResult,
  TerminalBenchRepairCheckpointStatus,
  TerminalBenchRepairStepResult,
  TerminalBenchRepairToolEvidence,
  TerminalBenchRunIntegrity,
  TerminalBenchRunIntegrityOptions,
  TerminalBenchRunPlan,
  TerminalBenchValidationResult
} from "./types.js";

export async function runTerminalBenchRepairLoop(
  plan: TerminalBenchRunPlan,
  options: TerminalBenchRepairRunOptions
): Promise<TerminalBenchRepairRunResult> {
  const runId = options.runId ?? createId("tb_repair");
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const inheritedSteps = options.previousSteps ?? [];
  const resumeMetadata = repairResumeMetadata(options, inheritedSteps.length);
  const steps: TerminalBenchRepairStepResult[] = [...inheritedSteps];
  const completedStepKeys = new Set(
    inheritedSteps
      .filter((step) => step.status !== "error")
      .map((step) => repairStepKey(step.iteration, step.stepId))
  );
  const stopOnValidationPass = options.stopOnValidationPass ?? true;
  let finalValidation: TerminalBenchValidationResult | undefined = latestValidation(inheritedSteps);
  let finalRun: RunOutput | undefined;
  let iterationsCompleted = 0;
  let checkpointSequence = 0;
  let checkpointCount = 0;
  let lastCheckpointId: string | undefined;
  let latestCheckpointStatus: TerminalBenchRepairCheckpointStatus | undefined;

  const writeCheckpoint = async (
    status: TerminalBenchRepairCheckpointStatus,
    iteration: number,
    step?: TerminalBenchRunPlan["repairLoop"]["steps"][number],
    error?: string
  ): Promise<void> => {
    if (!options.onCheckpoint) {
      return;
    }
    checkpointSequence += 1;
    const checkpointId = terminalBenchRepairCheckpointId({ runId, sequence: checkpointSequence });
    const lastCompletedStep = steps.at(-1);
    const workspaceSnapshot = options.captureWorkspaceSnapshot && options.sandbox
      ? await options.captureWorkspaceSnapshot({
          runId,
          taskId: plan.task.id,
          checkpointId,
          status,
          sequence: checkpointSequence,
          iteration,
          ...(step !== undefined ? { stepId: step.id, phase: step.phase } : {}),
          ...(resumeMetadata.branchId !== undefined ? { branchId: resumeMetadata.branchId } : {}),
          ...(resumeMetadata.parentRunId !== undefined ? { parentRunId: resumeMetadata.parentRunId } : {}),
          ...(resumeMetadata.resumeFromRunId !== undefined ? { resumeFromRunId: resumeMetadata.resumeFromRunId } : {}),
          sandbox: options.sandbox,
          ...(options.checkpointMetadata !== undefined ? { metadata: options.checkpointMetadata } : {})
        })
      : undefined;
    const saved = await options.onCheckpoint({
      runId,
      taskId: plan.task.id,
      status,
      sequence: checkpointSequence,
      iteration,
      ...(resumeMetadata.branchId !== undefined ? { branchId: resumeMetadata.branchId } : {}),
      ...(resumeMetadata.parentRunId !== undefined ? { parentRunId: resumeMetadata.parentRunId } : {}),
      ...(resumeMetadata.resumeFromRunId !== undefined ? { resumeFromRunId: resumeMetadata.resumeFromRunId } : {}),
      inheritedSteps: resumeMetadata.inheritedSteps,
      iterationsCompleted,
      ...(step !== undefined ? { stepId: step.id, phase: step.phase } : {}),
      steps,
      ...(finalValidation !== undefined ? { latestValidation: finalValidation } : {}),
      ...(lastCompletedStep?.runId !== undefined ? { lastRunId: lastCompletedStep.runId } : {}),
      ...(lastCompletedStep?.traceId !== undefined ? { lastTraceId: lastCompletedStep.traceId } : {}),
      ...(workspaceSnapshot !== undefined ? { workspaceSnapshot } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(options.checkpointMetadata !== undefined ? { metadata: options.checkpointMetadata } : {})
    });
    checkpointCount += 1;
    lastCheckpointId = saved?.id ?? `${runId}-checkpoint-${String(checkpointSequence).padStart(4, "0")}`;
    latestCheckpointStatus = status;
  };

  try {
    await writeCheckpoint("started", 0);
    for (let iteration = 1; iteration <= plan.repairLoop.maxIterations; iteration += 1) {
      iterationsCompleted = iteration;
      for (const step of plan.repairLoop.steps) {
        if (completedStepKeys.has(repairStepKey(iteration, step.id))) {
          continue;
        }

        const phaseStartedAt = Date.now();
        const input = buildPhasePrompt(plan, iteration, step.id, steps);
        await writeCheckpoint("phase_started", iteration, step);

        try {
          const output = await options.runtime.run(plan.agent, {
            input,
            sessionId: `${options.sessionId ?? `terminal-bench-${plan.task.id}`}-i${iteration}-${step.phase}`,
            metadata: {
              benchmark: "terminal-bench",
              taskId: plan.task.id,
              repairLoop: true,
              iteration,
              phase: step.phase,
              stepId: step.id
            }
          });
          finalRun = output;

          let validation: TerminalBenchValidationResult | undefined;
          if (step.phase === "full-test" && options.sandbox) {
            validation = await validateTerminalBenchTask(plan.task, {
              sandbox: options.sandbox,
              ...(options.testTimeoutMs !== undefined ? { testTimeoutMs: options.testTimeoutMs } : {}),
              ...(options.env !== undefined ? { env: options.env } : {}),
              ...(repairPristineGradeOptions(plan, options) ?? {})
            });
            finalValidation = validation;
          }

          const status = validation
            ? validation.passed
              ? "validation-passed"
              : "validation-failed"
            : "completed";
          steps.push({
            iteration,
            stepId: step.id,
            phase: step.phase,
            title: step.title,
            status,
            durationMs: Date.now() - phaseStartedAt,
            runId: output.id,
            traceId: output.traceId,
            outputPreview: previewContent(output.content),
            toolResults: output.toolResults.map(summarizeToolEvidence),
            ...(validation ? { validation } : {})
          });
          await writeCheckpoint(validation?.passed ? "validation_passed" : "phase_completed", iteration, step);

          if (validation?.passed && stopOnValidationPass) {
            await writeCheckpoint("finalized", iteration, step);
            return buildRepairResult({
              id: runId,
              taskId: plan.task.id,
              status: "passed",
              ...resumeMetadata,
              startedAt,
              startedAtMs,
              iterationsCompleted,
              steps,
              finalRun,
              finalValidation,
              integrityOptions: options.integrity,
              ...(options.surfaceParityAttestation !== undefined
                ? { surfaceParityAttestation: options.surfaceParityAttestation }
                : {}),
              checkpointSummary: checkpointCount > 0
                ? {
                    checkpointCount,
                    ...(lastCheckpointId !== undefined ? { lastCheckpointId } : {}),
                    ...(latestCheckpointStatus !== undefined ? { latestStatus: latestCheckpointStatus } : {}),
                    resumableSteps: resumableRepairSteps(steps).length
                  }
                : undefined
            });
          }
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          steps.push({
            iteration,
            stepId: step.id,
            phase: step.phase,
            title: step.title,
            status: "error",
            durationMs: Date.now() - phaseStartedAt,
            outputPreview: "",
            toolResults: [],
            error: errorMessage
          });
          await writeCheckpoint("error", iteration, step, errorMessage);
          return buildRepairResult({
            id: runId,
            taskId: plan.task.id,
            status: "error",
            ...resumeMetadata,
            startedAt,
            startedAtMs,
            iterationsCompleted,
            steps,
            finalRun,
            finalValidation,
            integrityOptions: options.integrity,
            ...(options.surfaceParityAttestation !== undefined
              ? { surfaceParityAttestation: options.surfaceParityAttestation }
              : {}),
            checkpointSummary: checkpointCount > 0
              ? {
                  checkpointCount,
                  ...(lastCheckpointId !== undefined ? { lastCheckpointId } : {}),
                  ...(latestCheckpointStatus !== undefined ? { latestStatus: latestCheckpointStatus } : {}),
                  resumableSteps: resumableRepairSteps(steps).length
                }
              : undefined
          });
        }
      }
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    steps.push({
      iteration: iterationsCompleted,
      stepId: "controller",
      phase: "full-test",
      title: "Repair controller",
      status: "error",
      durationMs: 0,
      outputPreview: "",
      toolResults: [],
      error: errorMessage
    });
    await writeCheckpoint("error", iterationsCompleted, undefined, errorMessage);
    return buildRepairResult({
      id: runId,
      taskId: plan.task.id,
      status: "error",
      ...resumeMetadata,
      startedAt,
      startedAtMs,
      iterationsCompleted,
      steps,
      finalRun,
      finalValidation,
      integrityOptions: options.integrity,
      ...(options.surfaceParityAttestation !== undefined
        ? { surfaceParityAttestation: options.surfaceParityAttestation }
        : {}),
      checkpointSummary: checkpointCount > 0
        ? {
            checkpointCount,
            ...(lastCheckpointId !== undefined ? { lastCheckpointId } : {}),
            ...(latestCheckpointStatus !== undefined ? { latestStatus: latestCheckpointStatus } : {}),
            resumableSteps: resumableRepairSteps(steps).length
          }
        : undefined
    });
  }

  await writeCheckpoint("finalized", iterationsCompleted);
  return buildRepairResult({
    id: runId,
    taskId: plan.task.id,
    status: finalValidation?.passed ? "passed" : "failed",
    ...resumeMetadata,
    startedAt,
    startedAtMs,
    iterationsCompleted,
    steps,
    finalRun,
    finalValidation,
    integrityOptions: options.integrity,
    ...(options.surfaceParityAttestation !== undefined
      ? { surfaceParityAttestation: options.surfaceParityAttestation }
      : {}),
    checkpointSummary: checkpointCount > 0
      ? {
          checkpointCount,
          ...(lastCheckpointId !== undefined ? { lastCheckpointId } : {}),
          ...(latestCheckpointStatus !== undefined ? { latestStatus: latestCheckpointStatus } : {}),
          resumableSteps: resumableRepairSteps(steps).length
        }
      : undefined
  });
}

function buildPhasePrompt(
  plan: TerminalBenchRunPlan,
  iteration: number,
  stepId: string,
  priorSteps: readonly TerminalBenchRepairStepResult[]
): string {
  const step = plan.repairLoop.steps.find((candidate) => candidate.id === stepId);
  if (!step) {
    throw new Error(`Unknown Terminal-Bench repair step: ${stepId}`);
  }

  const recentEvidence = priorSteps.slice(-6).map((result) => {
    const tools = result.toolResults.length
      ? result.toolResults.map((tool) => `${tool.name}:${tool.ok ? "ok" : "failed"}`).join(", ")
      : "no tool calls";
    const validation = result.validation
      ? ` validation=${result.validation.passed ? "passed" : "failed"} exit=${result.validation.result.exitCode}`
      : "";
    const error = result.error ? ` error=${result.error}` : "";
    return `- i${result.iteration} ${result.phase}/${result.stepId}: ${result.status}; tools=${tools}${validation}${error}; output=${result.outputPreview}`;
  });

  // Reuse the failure taxonomy to classify the blocker observed so far and hand
  // the next phase the prescribed narrower action, instead of leaving the model
  // to re-derive the failure family from raw output every iteration.
  const failureSignalBlock = formatRepairFailureSignal(summarizeRepairFailureSignal(priorSteps));

  return [
    plan.benchmarkObjective,
    "",
    `Current repair phase: iteration ${iteration}/${plan.repairLoop.maxIterations}, ${step.phase} (${step.id})`,
    `Phase objective: ${step.objective}`,
    `Required evidence: ${step.evidence.join("; ")}`,
    `Stop condition: ${step.stopCondition}`,
    step.commandHint ? `Command hint: ${step.commandHint}` : undefined,
    "",
    "Controller instruction:",
    "Perform only the current phase. Use terminal tools when filesystem, shell, or test evidence is needed. Report the evidence you collected and the next action.",
    "",
    failureSignalBlock !== "" ? failureSignalBlock : undefined,
    failureSignalBlock !== "" ? "" : undefined,
    "Recent phase evidence:",
    recentEvidence.length ? recentEvidence.join("\n") : "None yet.",
    "",
    formatTerminalBenchRepairLoop(plan.repairLoop)
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function buildRepairResult(input: {
  readonly id: string;
  readonly taskId: string;
  readonly status: "passed" | "failed" | "error";
  readonly branchId?: string;
  readonly parentRunId?: string;
  readonly resumeFromRunId?: string;
  readonly inheritedSteps: number;
  readonly startedAt: string;
  readonly startedAtMs: number;
  readonly iterationsCompleted: number;
  readonly steps: readonly TerminalBenchRepairStepResult[];
  readonly finalRun?: RunOutput | undefined;
  readonly finalValidation?: TerminalBenchValidationResult | undefined;
  readonly checkpointSummary?: TerminalBenchRepairRunResult["checkpointSummary"] | undefined;
  readonly integrityOptions?: TerminalBenchRunIntegrityOptions | undefined;
  readonly surfaceParityAttestation?: TerminalBenchRepairRunResult["surfaceParityAttestation"] | undefined;
}): TerminalBenchRepairRunResult {
  const endedAtMs = Date.now();
  const integrity = buildRunIntegrity(input.integrityOptions, input.finalValidation);
  const result: TerminalBenchRepairRunResult = {
    id: input.id,
    taskId: input.taskId,
    status: input.status,
    ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
    ...(input.parentRunId !== undefined ? { parentRunId: input.parentRunId } : {}),
    ...(input.resumeFromRunId !== undefined ? { resumeFromRunId: input.resumeFromRunId } : {}),
    inheritedSteps: input.inheritedSteps,
    startedAt: input.startedAt,
    endedAt: new Date(endedAtMs).toISOString(),
    durationMs: endedAtMs - input.startedAtMs,
    iterationsCompleted: input.iterationsCompleted,
    steps: input.steps,
    ...(input.finalValidation ? { finalValidation: input.finalValidation } : {}),
    ...(input.finalRun ? { finalRun: input.finalRun } : {}),
    ...(input.checkpointSummary ? { checkpointSummary: input.checkpointSummary } : {}),
    ...(input.surfaceParityAttestation !== undefined
      ? { surfaceParityAttestation: input.surfaceParityAttestation }
      : {}),
    ...(integrity ? { integrity } : {})
  };
  const failureAnalysis = analyzeTerminalBenchRepairFailure(result);
  return failureAnalysis !== undefined ? { ...result, failureAnalysis } : result;
}

/**
 * Snapshots the anti-leak violations collected during the run into a
 * gate-failing integrity signal. Returns undefined when no integrity policy was
 * supplied, keeping the result byte-identical to before.
 */
function buildRunIntegrity(
  options: TerminalBenchRunIntegrityOptions | undefined,
  finalValidation: TerminalBenchValidationResult | undefined
): TerminalBenchRunIntegrity | undefined {
  if (!options) {
    return undefined;
  }
  const violations = options.collectedViolations.map((violation) => ({
    operation: violation.operation,
    rule: violation.rule,
    requested: violation.requested,
    matched: violation.matched,
    message: violation.message
  }));
  const integrityFailed = violations.length > 0;
  return {
    antiLeakChecksPassed: !integrityFailed,
    integrityFailed,
    pristineGraded: finalValidation?.pristineGraded === true,
    violations
  };
}

/**
 * Builds pristine-grade options when the run was started with an integrity
 * policy that names harness paths. The worker's sandbox root is the task root
 * (or its configured sandboxRoot); the harness is overlaid from the same task
 * source's untouched harness files. Returns undefined when no policy is set, so
 * grading is unchanged.
 */
function repairPristineGradeOptions(
  plan: TerminalBenchRunPlan,
  options: TerminalBenchRepairRunOptions
): { pristineGrade: NonNullable<Parameters<typeof validateTerminalBenchTask>[1]["pristineGrade"]> } | undefined {
  const harnessPaths = options.integrity?.pristineHarnessPaths;
  if (!harnessPaths || harnessPaths.length === 0) {
    return undefined;
  }
  const workerRoot = options.integrity?.workerRoot ?? plan.agent.sandbox?.root ?? plan.task.taskDir;
  const harnessSourceDir = options.integrity?.pristineHarnessSourceDir ?? plan.task.taskDir;
  return {
    pristineGrade: {
      workerRoot,
      harnessSourceDir,
      harnessPaths
    }
  };
}

function resumableRepairSteps(steps: readonly TerminalBenchRepairStepResult[]): TerminalBenchRepairStepResult[] {
  return steps.filter((step) => step.status !== "error");
}

function repairStepKey(iteration: number, stepId: string): string {
  return `${iteration}:${stepId}`;
}

function latestValidation(steps: readonly TerminalBenchRepairStepResult[]): TerminalBenchValidationResult | undefined {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const validation = steps[index]?.validation;
    if (validation !== undefined) {
      return validation;
    }
  }
  return undefined;
}

function repairResumeMetadata(options: TerminalBenchRepairRunOptions, inheritedSteps: number): {
  readonly branchId?: string;
  readonly parentRunId?: string;
  readonly resumeFromRunId?: string;
  readonly inheritedSteps: number;
} {
  return {
    ...(options.branchId !== undefined ? { branchId: options.branchId } : {}),
    ...(options.parentRunId !== undefined ? { parentRunId: options.parentRunId } : {}),
    ...(options.resumeFromRunId !== undefined ? { resumeFromRunId: options.resumeFromRunId } : {}),
    inheritedSteps
  };
}

function summarizeToolEvidence(result: RunOutput["toolResults"][number]): TerminalBenchRepairToolEvidence {
  return {
    id: result.id,
    name: result.name,
    ok: result.ok,
    ...(result.error ? { error: result.error } : {}),
    contentPreview: previewJson(result.content),
    ...(result.metadata ? { metadata: result.metadata } : {})
  };
}

function previewContent(content: string | ContentPart[]): string {
  return truncate(typeof content === "string" ? content : JSON.stringify(content), 600);
}

function previewJson(value: JsonValue): string {
  return truncate(JSON.stringify(value), 600);
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, maxChars)}...[truncated ${value.length - maxChars} chars]`;
}
