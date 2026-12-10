import { nowIso } from "@omega/core";
import type {
  TerminalBenchFailureCategory,
  TerminalBenchFailureFinding,
  TerminalBenchRepairFailureAnalysis,
  TerminalBenchRepairFailureReport,
  TerminalBenchRepairFailureSignal,
  TerminalBenchRepairLearningSignal,
  TerminalBenchRepairRunRecord,
  TerminalBenchRepairRunResult,
  TerminalBenchRepairRunStatus,
  TerminalBenchRepairStepResult
} from "./types.js";

const blockedPromotionTags = [
  "benchmark-private",
  "containsTaskPrivateData",
  "task-instruction",
  "test-fixture",
  "solution",
  "terminal-bench-failure"
] as const;

const categories: readonly TerminalBenchFailureCategory[] = [
  "missing_artifact",
  "dependency_missing",
  "syntax_or_compile_error",
  "test_assertion",
  "timeout",
  "permission",
  "tool_error",
  "sandbox_error",
  "controller_error",
  "insufficient_action",
  "unknown"
];

export function analyzeTerminalBenchRepairFailure(result: TerminalBenchRepairRunResult): TerminalBenchRepairFailureAnalysis | undefined {
  if (result.status === "passed") {
    return undefined;
  }

  const findings = dedupeFindings([
    ...validationFindings(result.steps),
    ...toolFindings(result.steps),
    ...controllerFindings(result.steps),
    ...insufficientActionFindings(result)
  ]);
  const normalizedFindings = findings.length > 0
    ? findings
    : [
        finding({
          id: "unknown_failure",
          category: "unknown",
          severity: "warning",
          message: "Repair ended without a recognized failure signature.",
          remediation: "Capture more shell, file, and validator evidence before classifying the failed attempt.",
          evidencePreview: "No validator, tool, or controller signature matched the current taxonomy."
        })
      ];
  const primaryCategory = choosePrimaryCategory(normalizedFindings);
  return {
    generatedAt: nowIso(),
    primaryCategory,
    findings: normalizedFindings,
    learningSignals: learningSignalsForFindings(normalizedFindings),
    ...(result.finalValidation !== undefined ? { finalExitCode: result.finalValidation.result.exitCode } : {}),
    ...(result.finalValidation !== undefined ? { finalTimedOut: result.finalValidation.result.timedOut } : {})
  };
}

/**
 * Diagnose the failure evidence accumulated so far, mid-loop, reusing the same
 * taxonomy extractors that produce the end-of-run analysis. Returns undefined
 * when no failing validation, tool, or controller signal is present yet (e.g.
 * the loop is still in early inspect phases with nothing to act on), so the
 * caller can leave the prompt unchanged until there is a real blocker to target.
 *
 * Pure and deterministic: no timestamps, no run identifiers, no I/O.
 */
export function summarizeRepairFailureSignal(
  steps: readonly TerminalBenchRepairStepResult[]
): TerminalBenchRepairFailureSignal | undefined {
  const findings = dedupeFindings([
    ...validationFindings(steps),
    ...toolFindings(steps),
    ...controllerFindings(steps)
  ]);
  if (findings.length === 0) {
    return undefined;
  }
  const ordered = [...findings].sort((left, right) => severityRank(right.severity) - severityRank(left.severity));
  const primary = ordered[0];
  if (primary === undefined) {
    return undefined;
  }
  const categories = uniqueCategories(ordered.map((item) => item.category));
  const remediations = uniqueStrings([
    primary.remediation,
    ...ordered.map((item) => item.remediation)
  ]);
  const lastFailedValidation = latestFailedValidation(steps);
  return {
    primaryCategory: primary.category,
    categories,
    primaryRemediation: primary.remediation,
    remediations,
    ...(lastFailedValidation !== undefined ? { lastExitCode: lastFailedValidation.result.exitCode } : {}),
    ...(lastFailedValidation !== undefined ? { lastTimedOut: lastFailedValidation.result.timedOut } : {})
  };
}

/**
 * Render an in-loop failure signal as a compact, deterministic prompt block that
 * tells the next repair phase which blocker was classified and the narrower next
 * action the taxonomy prescribes for it. Returns "" when there is no signal so
 * callers can append unconditionally without introducing empty sections.
 */
export function formatRepairFailureSignal(signal: TerminalBenchRepairFailureSignal | undefined): string {
  if (signal === undefined) {
    return "";
  }
  const exit = signal.lastTimedOut === true
    ? "timed out"
    : signal.lastExitCode !== undefined
      ? `exit ${signal.lastExitCode}`
      : "no validation exit recorded";
  const remediationLines = signal.remediations
    .slice(0, 3)
    .map((remediation) => `- ${remediation}`);
  return [
    "Classified blocker (do not re-derive it; act on it):",
    `Primary failure category: ${signal.primaryCategory} (${exit}).`,
    signal.categories.length > 1 ? `Also observed: ${signal.categories.slice(1).join(", ")}.` : undefined,
    "Prescribed next action for this blocker:",
    ...remediationLines
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function latestFailedValidation(
  steps: readonly TerminalBenchRepairStepResult[]
): TerminalBenchRepairStepResult["validation"] | undefined {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const validation = steps[index]?.validation;
    if (validation !== undefined && !validation.passed) {
      return validation;
    }
  }
  return undefined;
}

function uniqueCategories(values: readonly TerminalBenchFailureCategory[]): TerminalBenchFailureCategory[] {
  return Array.from(new Set(values));
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.filter(Boolean)));
}

export function summarizeTerminalBenchRepairFailureReport(
  records: readonly TerminalBenchRepairRunRecord[]
): TerminalBenchRepairFailureReport {
  const statusCounts = {
    passed: 0,
    failed: 0,
    error: 0
  } satisfies Record<TerminalBenchRepairRunStatus, number>;
  const categoryCounts = Object.fromEntries(categories.map((category) => [category, 0])) as Record<TerminalBenchFailureCategory, number>;
  const findings: TerminalBenchFailureFinding[] = [];
  const learningSignals: TerminalBenchRepairLearningSignal[] = [];

  for (const record of records) {
    statusCounts[record.status] += 1;
    const analysis = record.failureAnalysis ?? analyzeTerminalBenchRepairFailure(record.result);
    if (analysis === undefined) {
      continue;
    }
    categoryCounts[analysis.primaryCategory] += 1;
    findings.push(...analysis.findings);
    learningSignals.push(...analysis.learningSignals);
  }

  return {
    generatedAt: nowIso(),
    totalRuns: records.length,
    statusCounts,
    categoryCounts,
    findings: dedupeFindings(findings),
    learningSignals: dedupeLearningSignals(learningSignals)
  };
}

function validationFindings(steps: readonly TerminalBenchRepairStepResult[]): TerminalBenchFailureFinding[] {
  const findings: TerminalBenchFailureFinding[] = [];
  for (const step of steps) {
    const validation = step.validation;
    if (validation === undefined || validation.passed) {
      continue;
    }

    const text = evidenceText(validation.result.stdout, validation.result.stderr, step.outputPreview);
    if (validation.result.timedOut) {
      findings.push(finding({
        id: scopedId(step, "validator_timeout"),
        category: "timeout",
        severity: "critical",
        message: "Official validation timed out.",
        remediation: "Run narrower checks first, inspect long-running services or tests, and avoid spending the full benchmark budget on repeated full validation.",
        evidencePreview: preview(text),
        step
      }));
    }
    if (matches(text, [/permission denied/i, /operation not permitted/i, /not executable/i])) {
      findings.push(finding({
        id: scopedId(step, "validator_permission"),
        category: "permission",
        severity: "critical",
        message: "Validation hit a permission or executable-bit failure.",
        remediation: "Check executable permissions, working directory, and sandbox path ownership before rerunning validation.",
        evidencePreview: preview(text),
        step
      }));
    }
    if (matches(text, [/command not found/i, /\bnot found\b/i, /ModuleNotFoundError/i, /Cannot find module/i, /No module named/i, /package .* not found/i])) {
      findings.push(finding({
        id: scopedId(step, "validator_dependency_missing"),
        category: "dependency_missing",
        severity: "critical",
        message: "Validation references a missing command, module, or package.",
        remediation: "Inspect task manifests and installed tooling, then install or select the intended dependency path before editing task logic.",
        evidencePreview: preview(text),
        step
      }));
    }
    if (matches(text, [/no such file or directory/i, /cannot stat/i, /ENOENT/i, /missing file/i, /cat: .*: No such file/i])) {
      findings.push(finding({
        id: scopedId(step, "validator_missing_artifact"),
        category: "missing_artifact",
        severity: "critical",
        message: "Validation failed because an expected file or artifact was missing.",
        remediation: "Verify required output paths and generated artifacts with file tools before full validation.",
        evidencePreview: preview(text),
        step
      }));
    }
    if (matches(text, [/SyntaxError/i, /syntax error/i, /ParseError/i, /Compilation failed/i, /compile error/i, /TS\d{4}/i, /TypeError:/i])) {
      findings.push(finding({
        id: scopedId(step, "validator_syntax_or_compile"),
        category: "syntax_or_compile_error",
        severity: "critical",
        message: "Validation exposed a syntax, type, or compile failure.",
        remediation: "Run the fastest language-specific syntax, type, or compile check immediately after edits.",
        evidencePreview: preview(text),
        step
      }));
    }
    if (matches(text, [/AssertionError/i, /\bassert\b/i, /\bexpected\b/i, /\bactual\b/i, /\bFAILED\b/i, /\bFAILURES?\b/i, /not equal/i, /\bdiff\b/i])) {
      findings.push(finding({
        id: scopedId(step, "validator_test_assertion"),
        category: "test_assertion",
        severity: "warning",
        message: "Validation reached the task tests but failed an assertion or diff.",
        remediation: "Map the exact assertion or diff to the smallest source area, then run a narrower reproducer before the next full test.",
        evidencePreview: preview(text),
        step
      }));
    }
    if (!findings.some((item) => item.id.startsWith(scopedId(step, "validator_")))) {
      findings.push(finding({
        id: scopedId(step, "validator_unknown"),
        category: "unknown",
        severity: "warning",
        message: "Official validation failed without a recognized validator signature.",
        remediation: "Capture bounded stdout/stderr and inspect the validator script to classify the failure before another broad edit.",
        evidencePreview: preview(text),
        step
      }));
    }
  }
  return findings;
}

function toolFindings(steps: readonly TerminalBenchRepairStepResult[]): TerminalBenchFailureFinding[] {
  const findings: TerminalBenchFailureFinding[] = [];
  for (const step of steps) {
    for (const tool of step.toolResults) {
      if (tool.ok) {
        continue;
      }
      const text = evidenceText(tool.error ?? "", tool.contentPreview, step.outputPreview);
      const sandboxLike = matches(text, [/sandbox/i, /docker/i, /container/i, /workdir/i, /escape/i]);
      findings.push(finding({
        id: scopedId(step, sandboxLike ? `sandbox_tool_${tool.id}` : `tool_${tool.id}`),
        category: sandboxLike ? "sandbox_error" : "tool_error",
        severity: "critical",
        message: sandboxLike ? "A terminal tool failed at the sandbox boundary." : "A terminal tool call failed during repair.",
        remediation: sandboxLike
          ? "Stabilize sandbox setup, paths, and container state before judging model repair quality."
          : "Treat failed tool calls as blockers and inspect their bounded stdout/stderr before continuing the loop.",
        evidencePreview: preview(text),
        step
      }));
    }
  }
  return findings;
}

function controllerFindings(steps: readonly TerminalBenchRepairStepResult[]): TerminalBenchFailureFinding[] {
  return steps
    .filter((step) => step.status === "error")
    .map((step) => finding({
      id: scopedId(step, step.stepId === "controller" ? "controller_error" : "phase_error"),
      category: step.stepId === "controller" ? "controller_error" : "tool_error",
      severity: "critical",
      message: step.stepId === "controller" ? "The repair controller failed." : "A repair phase failed before it could produce evidence.",
      remediation: "Preserve the failed phase evidence, fix controller/runtime stability, then resume from the last completed phase.",
      evidencePreview: preview(evidenceText(step.error ?? "", step.outputPreview)),
      step
    }));
}

function insufficientActionFindings(result: TerminalBenchRepairRunResult): TerminalBenchFailureFinding[] {
  if (result.status !== "failed") {
    return [];
  }
  const changedWorkspace = result.steps.some((step) =>
    step.toolResults.some((tool) => tool.ok && ["terminal.write_file", "terminal.exec"].includes(tool.name))
  );
  if (changedWorkspace) {
    return [];
  }
  const lastStep = result.steps.at(-1);
  return [
    finding({
      id: lastStep ? scopedId(lastStep, "insufficient_action") : "insufficient_action",
      category: "insufficient_action",
      severity: "warning",
      message: "Repair reached failure without evidence of a workspace-changing action.",
      remediation: "Do not advance to full validation until the edit phase has concrete file, command, or configuration evidence.",
      evidencePreview: lastStep ? preview(lastStep.outputPreview) : "No step evidence.",
      ...(lastStep ? { step: lastStep } : {})
    })
  ];
}

function learningSignalsForFindings(findings: readonly TerminalBenchFailureFinding[]): TerminalBenchRepairLearningSignal[] {
  return dedupeLearningSignals(findings.map((item) => ({
    id: `tbl_${item.category}`,
    category: item.category,
    lesson: lessonForCategory(item.category),
    evidenceRefs: item.iteration !== undefined && item.stepId !== undefined ? [`i${item.iteration}:${item.stepId}`] : [],
    promotionAllowed: false,
    reviewRequired: true,
    suggestedScope: item.category === "unknown" ? "task-workspace" : "procedural-review",
    blockedPromotionTags
  })));
}

function lessonForCategory(category: TerminalBenchFailureCategory): string {
  switch (category) {
    case "missing_artifact":
      return "Before full validation, verify every expected output artifact exists and matches the task path contract.";
    case "dependency_missing":
      return "Inspect task manifests and installed commands before assuming a dependency or module is available.";
    case "syntax_or_compile_error":
      return "After any edit, run the narrowest syntax, type, or compile check before the official validator.";
    case "test_assertion":
      return "Convert assertion diffs into a narrow reproducer, then repair the smallest source area tied to that diff.";
    case "timeout":
      return "Use narrow tests and process inspection to isolate long-running behavior before repeating full validation.";
    case "permission":
      return "Check executable bits, path ownership, and sandbox working directory before treating validation failure as logic failure.";
    case "tool_error":
      return "Failed tool calls are blockers; inspect their bounded output and retry only after the tool failure is understood.";
    case "sandbox_error":
      return "Separate sandbox/container setup failures from model repair failures before scoring the attempt.";
    case "controller_error":
      return "Persist phase evidence and resume from the last completed step after controller/runtime failures.";
    case "insufficient_action":
      return "Require concrete edit or command evidence before spending a full validation attempt.";
    case "unknown":
      return "Collect richer bounded stdout, stderr, file, and validator-script evidence before adding another broad edit.";
  }
}

function choosePrimaryCategory(findings: readonly TerminalBenchFailureFinding[]): TerminalBenchFailureCategory {
  return [...findings].sort((left, right) => severityRank(right.severity) - severityRank(left.severity))[0]?.category ?? "unknown";
}

function severityRank(severity: TerminalBenchFailureFinding["severity"]): number {
  return severity === "critical" ? 2 : severity === "warning" ? 1 : 0;
}

function finding(input: {
  readonly id: string;
  readonly category: TerminalBenchFailureCategory;
  readonly severity: TerminalBenchFailureFinding["severity"];
  readonly message: string;
  readonly remediation: string;
  readonly evidencePreview: string;
  readonly step?: TerminalBenchRepairStepResult;
}): TerminalBenchFailureFinding {
  return {
    id: input.id,
    category: input.category,
    severity: input.severity,
    message: input.message,
    remediation: input.remediation,
    evidencePreview: input.evidencePreview,
    ...(input.step !== undefined ? { iteration: input.step.iteration, stepId: input.step.stepId, phase: input.step.phase } : {})
  };
}

function scopedId(step: TerminalBenchRepairStepResult, suffix: string): string {
  return `i${step.iteration}_${step.stepId}_${suffix}`.replace(/[^a-zA-Z0-9_:-]/g, "_");
}

function evidenceText(...parts: readonly string[]): string {
  return parts.filter(Boolean).join("\n");
}

function matches(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

function preview(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= 500) {
    return normalized;
  }
  return `${normalized.slice(0, 500)}...[truncated ${normalized.length - 500} chars]`;
}

function dedupeFindings(findings: readonly TerminalBenchFailureFinding[]): TerminalBenchFailureFinding[] {
  const seen = new Set<string>();
  const output: TerminalBenchFailureFinding[] = [];
  for (const item of findings) {
    const key = `${item.id}:${item.category}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    output.push(item);
  }
  return output;
}

function dedupeLearningSignals(signals: readonly TerminalBenchRepairLearningSignal[]): TerminalBenchRepairLearningSignal[] {
  const byCategory = new Map<TerminalBenchFailureCategory, TerminalBenchRepairLearningSignal>();
  for (const signal of signals) {
    const existing = byCategory.get(signal.category);
    if (existing === undefined) {
      byCategory.set(signal.category, signal);
      continue;
    }
    byCategory.set(signal.category, {
      ...existing,
      evidenceRefs: Array.from(new Set([...existing.evidenceRefs, ...signal.evidenceRefs]))
    });
  }
  return Array.from(byCategory.values());
}
