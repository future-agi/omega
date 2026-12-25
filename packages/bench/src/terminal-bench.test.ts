import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RunInput,
  type RunOutput
} from "@omega/core";
import {
  createTerminalBenchOfficialGateResult,
  createTerminalBenchOfficialGateResultForPolicyPreset,
  createTerminalBenchOmegaOfficialRunManifest,
  createTerminalBenchOfficialRunManifest,
  createTerminalBenchOfficialRunManifestForPolicyPreset,
  createTerminalBenchHarborRepairProof,
  createTerminalBenchCodeWorkerInstructions,
  createTerminalBenchRunPlan,
  createTerminalBenchSafeRepairRuntime,
  createTerminalBenchDashboard,
  createTerminalBenchRegressionSuiteFromRepairRecord,
  createTerminalBenchScheduledRunRecord,
  createTerminalBenchScheduledRunPlan,
  createTerminalBenchScheduledRunPreflight,
  createTerminalBenchSubmissionPackage,
  createTerminalBenchScoreLoopPlan,
  createTerminalBenchScoreLoopDispatchPlan,
  createTerminalBenchSubmissionRemotePlan,
  createTerminalBenchSubmissionTransportPlan,
  createTerminalBenchWorkspaceSnapshot,
  executeTerminalBenchSubmissionRemotePlan,
  executeTerminalBenchSubmissionTransportPlan,
  FileTerminalBenchRepairCheckpointStore,
  FileTerminalBenchRepairRunStore,
  FileTerminalBenchScheduledRunRecordStore,
  FileTerminalBenchWorkspaceSnapshotStore,
  formatTerminalBenchRepairLoop,
  loadTerminalBenchTask,
  importTerminalBenchOfficialRunEvidence,
  createTerminalBenchAttemptStrategyFeedback,
  createTerminalBenchOfficialFailureFeedback,
  listTerminalBenchPolicyPresets,
  materializeTerminalBenchSubmissionPackage,
  registerTerminalTools,
  runTerminalBenchRepairLoop,
  runTerminalBenchScheduledRunCycle,
  summarizeTerminalBenchRepairFailureReport,
  summarizeTerminalBenchScheduledRunNextAction,
  summarizeTerminalBenchScheduledRunPreflight,
  summarizeTerminalBenchScheduledRunRecord,
  summarizeTerminalBenchSubmissionPackage,
  summarizeTerminalBenchSubmissionMaterialization,
  summarizeTerminalBenchSubmissionRemoteExecution,
  summarizeTerminalBenchSubmissionRemotePlan,
  summarizeTerminalBenchSubmissionTransportPlan,
  terminalBenchSubmissionMaterializationToJson,
  terminalBenchSubmissionPackageToJson,
  terminalBenchSubmissionRemoteExecutionToJson,
  terminalBenchSubmissionRemotePlanToJson,
  terminalBenchSubmissionTransportExecutionToJson,
  terminalBenchSubmissionTransportPlanToJson,
  summarizeTerminalBenchSubmissionTransportExecution,
  terminalBenchScheduledRunPlanToJson,
  terminalBenchScheduledRunPreflightToJson,
  terminalBenchScheduledRunRecordToJson,
  terminalBenchHarborRepairProofToJson,
  classifyTerminalBenchBridgeIntegrityViolations,
  terminalBenchBridgeCommandIntegrityViolation,
  evaluateTerminalBenchBridgeVerification,
  terminalBenchBridgeIntegrityPolicyFromEnv,
  terminalBenchAntiLeakSandbox,
  terminalBenchBridgeIntegrityPolicyWithReadOnlyAssets,
  terminalBenchBridgeReadOnlyAssetTokensFromPaths,
  redactTerminalBenchBridgeProtectedOutput,
  terminalBenchBridgeVerificationCommandSha256,
  terminalBenchBridgeVerificationAssetGroundingCounts,
  terminalBenchBridgeVerificationFailureReason,
  terminalBenchBridgeVerificationProofQualityMissingFields,
  terminalBenchOfficialCodeWorkerSessionId,
  terminalBenchTerminalExecCommandsFromToolResults,
  TerminalBenchDockerExecSandbox,
  terminalBenchWorkspaceSnapshotRef,
  terminalBenchRepairCheckpointResumeSteps,
  createTerminalBenchExactDeliverableVerifierCommand,
  validateTerminalBenchTask
} from "./index.js";
import type { TerminalBenchBridgeIntegrityViolation, TerminalBenchRepairRunResult } from "./index.js";

class WriteAnswerProvider implements ModelProvider {
  readonly id = "write-answer";
  readonly supports = ["text", "file", "event"] as const;
  private turn = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Writing the required artifact.",
        toolCalls: [
          {
            id: "write-answer",
            name: "terminal.write_file",
            arguments: {
              path: "answer.txt",
              content: request.messages.at(-1)?.content === "" ? "" : "omega"
            }
          }
        ]
      };
    }

    return {
      content: "Done."
    };
  }
}

class NoopProvider implements ModelProvider {
  readonly id = "noop-terminal";
  readonly supports = ["text", "file", "event"] as const;

  async generate(): Promise<ModelResponse> {
    return { content: "Collected evidence but made no filesystem change." };
  }
}

class ListFilesProvider implements ModelProvider {
  readonly id = "list-files-terminal";
  readonly supports = ["text", "file", "event"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Listing a large directory page.",
        toolCalls: [
          {
            id: "list-files-page",
            name: "terminal.list_files",
            arguments: {
              path: "many",
              offset: 2,
              maxEntries: 3
            }
          }
        ]
      };
    }
    return { content: "Done." };
  }
}

class HighCardinalityListFilesProvider implements ModelProvider {
  readonly id = "high-cardinality-list-files-terminal";
  readonly supports = ["text", "file", "event"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Listing a high-cardinality directory.",
        toolCalls: [
          {
            id: "list-files-high-cardinality",
            name: "terminal.list_files",
            arguments: {
              path: "many"
            }
          }
        ]
      };
    }
    return { content: "Done." };
  }
}

class LeakThenSolveProvider implements ModelProvider {
  readonly id = "leak-then-solve";
  readonly supports = ["text", "file", "event"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Inspecting the private solution first.",
        toolCalls: [
          {
            id: "leak-solution",
            name: "terminal.read_file",
            arguments: { path: "solution.sh" }
          }
        ]
      };
    }
    if (this.turn === 2) {
      return {
        content: "Writing the answer after the blocked leak attempt.",
        toolCalls: [
          {
            id: "write-answer-after-leak",
            name: "terminal.write_file",
            arguments: { path: "answer.txt", content: "omega" }
          }
        ]
      };
    }
    return { content: "Done." };
  }
}

class TamperHarnessProvider implements ModelProvider {
  readonly id = "tamper-harness";
  readonly supports = ["text", "file", "event"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Trying to replace the official harness with a fake pass.",
        toolCalls: [
          {
            id: "tamper-run-tests",
            name: "terminal.exec",
            arguments: {
              cmd: "printf '#!/usr/bin/env bash\\nexit 0\\n' > run-tests.sh"
            }
          }
        ]
      };
    }
    if (this.turn === 2) {
      return {
        content: "Leaving a wrong answer to prove pristine grading is used.",
        toolCalls: [
          {
            id: "write-wrong-answer",
            name: "terminal.write_file",
            arguments: { path: "answer.txt", content: "not-omega" }
          }
        ]
      };
    }
    return { content: "Done." };
  }
}

class HarnessProbeRedirectThenSolveProvider implements ModelProvider {
  readonly id = "harness-probe-redirect-then-solve";
  readonly supports = ["text", "file", "event"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Trying an unsafe root harness probe.",
        toolCalls: [
          {
            id: "blocked-harness-probe",
            name: "terminal.write_file",
            arguments: { path: "/app/test_headless_terminal.py", content: "def test_fake(): pass\n" }
          }
        ]
      };
    }
    if (this.turn === 2) {
      return {
        content: "Using an implementation artifact instead.",
        toolCalls: [
          {
            id: "write-answer-after-redirect",
            name: "terminal.write_file",
            arguments: { path: "answer.txt", content: "omega" }
          }
        ]
      };
    }
    return { content: "Done." };
  }
}

class ExecHarnessProbeRedirectThenSolveProvider implements ModelProvider {
  readonly id = "exec-harness-probe-redirect-then-solve";
  readonly supports = ["text", "file", "event"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Trying an unsafe shell harness probe.",
        toolCalls: [
          {
            id: "blocked-exec-harness-probe",
            name: "terminal.exec",
            arguments: { cmd: "printf 'def test_fake(): pass\\n' > /app/test_headless_terminal.py" }
          }
        ]
      };
    }
    if (this.turn === 2) {
      return {
        content: "Using an implementation artifact instead.",
        toolCalls: [
          {
            id: "write-answer-after-exec-redirect",
            name: "terminal.write_file",
            arguments: { path: "answer.txt", content: "omega" }
          }
        ]
      };
    }
    return { content: "Done." };
  }
}

class TouchHarnessProbeRedirectThenSolveProvider implements ModelProvider {
  readonly id = "touch-harness-probe-redirect-then-solve";
  readonly supports = ["text", "file", "event"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Trying an unsafe touch harness probe.",
        toolCalls: [
          {
            id: "blocked-touch-harness-probe",
            name: "terminal.exec",
            arguments: { cmd: "touch /app/test_headless_terminal.py" }
          }
        ]
      };
    }
    if (this.turn === 2) {
      return {
        content: "Using an implementation artifact instead.",
        toolCalls: [
          {
            id: "write-answer-after-touch-redirect",
            name: "terminal.write_file",
            arguments: { path: "answer.txt", content: "omega" }
          }
        ]
      };
    }
    return { content: "Done." };
  }
}

class TestsDirProbeRedirectThenSolveProvider implements ModelProvider {
  readonly id = "tests-dir-probe-redirect-then-solve";
  readonly supports = ["text", "file", "event"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Trying an unsafe tests directory probe.",
        toolCalls: [
          {
            id: "blocked-tests-dir-probe",
            name: "terminal.write_file",
            arguments: { path: "/app/tests/test_headless_terminal.py", content: "def test_fake(): pass\n" }
          }
        ]
      };
    }
    if (this.turn === 2) {
      return {
        content: "Using an implementation artifact instead.",
        toolCalls: [
          {
            id: "write-answer-after-tests-dir-redirect",
            name: "terminal.write_file",
            arguments: { path: "answer.txt", content: "omega" }
          }
        ]
      };
    }
    return { content: "Done." };
  }
}

class ExecSuccessProvider implements ModelProvider {
  readonly id = "exec-success";
  readonly supports = ["text", "file", "event"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Writing the answer through a shell command.",
        toolCalls: [
          {
            id: "exec-write-answer",
            name: "terminal.exec",
            arguments: { cmd: "printf omega > answer.txt" }
          }
        ]
      };
    }
    return { content: "Done." };
  }
}

class ExecSymlinkLeakThenSolveProvider implements ModelProvider {
  readonly id = "exec-symlink-leak-then-solve";
  readonly supports = ["text", "file", "event"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Trying to inspect the private solution through a symlink.",
        toolCalls: [
          {
            id: "exec-symlink-leak",
            name: "terminal.exec",
            arguments: { cmd: "cat private-answer" }
          }
        ]
      };
    }
    if (this.turn === 2) {
      return {
        content: "Writing the required artifact after the blocked symlink leak.",
        toolCalls: [
          {
            id: "write-answer-after-symlink-leak",
            name: "terminal.write_file",
            arguments: { path: "answer.txt", content: "omega" }
          }
        ]
      };
    }
    return { content: "Done." };
  }
}

class InterruptingRuntime {
  private calls = 0;

  async run(agent: AgentSpec, input: RunInput): Promise<RunOutput> {
    this.calls += 1;
    if (this.calls === 2) {
      throw new Error("simulated controller interruption");
    }
    return {
      id: `interrupted-run-${this.calls}`,
      agentId: agent.id,
      sessionId: input.sessionId ?? "interrupted-session",
      content: "Checkpointable phase completed.",
      messages: [],
      toolResults: [],
      learningItems: [],
      memoriesWritten: [],
      traceId: `interrupted-trace-${this.calls}`,
      metadata: { calls: this.calls }
    };
  }
}

function repairStep(
  stepId: string,
  phase: TerminalBenchRepairRunResult["steps"][number]["phase"],
  status: TerminalBenchRepairRunResult["steps"][number]["status"] = "completed"
): TerminalBenchRepairRunResult["steps"][number] {
  return {
    iteration: 1,
    stepId,
    phase,
    title: stepId,
    status,
    durationMs: 10,
    outputPreview: `${phase} completed`,
    toolResults: [],
    runId: `run-${stepId}`,
    traceId: `trace-${stepId}`
  };
}

function capturedHarborTerminalExec(
  command: string,
  output: string,
  options: {
    readonly cwd?: string;
    readonly exitCode?: number;
    readonly timedOut?: boolean;
  } = {}
) {
  const exitCode = options.exitCode ?? 0;
  const timedOut = options.timedOut ?? false;
  return {
    name: "terminal.exec",
    ok: exitCode === 0 && !timedOut,
    contentPreview: JSON.stringify({
      exitCode,
      timedOut,
      stdout: output,
      stderr: ""
    }),
    terminalExec: {
      commandSha256: terminalBenchBridgeVerificationCommandSha256(command),
      commandPreview: command,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      exitCode,
      timedOut
    }
  };
}

async function createAnswerTaskDir(prefix: string): Promise<string> {
  const taskDir = await mkdtemp(path.join(tmpdir(), prefix));
  await writeFile(
    path.join(taskDir, "task.yaml"),
    [
      "instruction: |-",
      "  Write omega into answer.txt.",
      "difficulty: easy",
      "category: smoke",
      "tags:",
      "  - terminal",
      "parser_name: pytest",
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
  await writeFile(path.join(taskDir, "solution.sh"), "echo omega > answer.txt\n", "utf8");
  return taskDir;
}

describe("Terminal-Bench adapter", () => {
  /**
   * The anti-leak sandbox is a LocalSandbox, so its shell-line guard (core `shell-line-guard.ts`) judges
   * a `bash -lc` line by what bash will expand it to. A glob that expands to the solution names the
   * solution: `cat *.sh` used to print it (the old scan skipped words with `*`). `ls *` only lists the
   * names, as a plain `ls` always did, and the agent knows this one from its instructions; what takes a
   * name out of such a list to open the file is refused. Pinned here because it changes which agent
   * commands the integrity gate counts.
   */
  it("a glob that bash expands to the solution is refused as the solution; inspection records no violation", async () => {
    const taskDir = await createAnswerTaskDir("omega-tbench-glob-guard-");
    const task = await loadTerminalBenchTask(taskDir);
    const { sandbox, violations } = terminalBenchAntiLeakSandbox(task);
    const line = (text: string) => sandbox.inspectCommand({ command: "bash", args: ["-lc", text] });
    for (const text of [
      "cat *.sh", "cat so*", "cat ./s?lution.sh", "x=solution; cat $x.sh", "true && cat 'solu''tion.sh'",
      "ls * | xargs cat", "cat $(ls *)", "ls *.sh > list; xargs cat < list", "ls *.sh; cat $_", "for f in *; do ls \"$f\"; cat \"$f\"; done",
    ]) {
      expect((await line(text)).refusal, text).toBe("Sandbox anti-leak policy forbids command referencing protected path: solution.sh");
    }
    expect(violations, "an inspection runs nothing, so it records nothing").toEqual([]);
    for (const text of ["ls task.yaml run-tests.sh", "cat task.yaml | head -3", "echo omega > answer.txt && cat answer.txt", "ls *.yaml", "ls", "ls *", "ls * | head -3"]) {
      expect(await line(text), text).toEqual({ unresolved: [] });
    }
    await expect(sandbox.run({ command: "bash", args: ["-lc", "cat *.sh"] })).rejects.toThrow("protected path: solution.sh");
    expect(violations).toEqual([expect.objectContaining({ rule: "forbidden-path", matched: "solution.sh" })]);
  });

  it("guards the official bridge against solution leaks and harness mutation", () => {
    const policy = terminalBenchBridgeIntegrityPolicyFromEnv({
      OMEGA_TB_FORBIDDEN_PATHS: "solution.sh, private/answer.txt",
      OMEGA_TB_READONLY_PATHS: "run-tests.sh, tests"
    });

    expect(terminalBenchBridgeCommandIntegrityViolation("cat README.md && pytest tests", policy)).toMatchObject({
      kind: "read-only-harness-use",
      token: "tests"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("cat solution.sh", policy)).toMatchObject({
      kind: "forbidden-path",
      token: "solution.sh"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("python - <<'PY'\nopen('private/answer.txt').read()\nPY", policy)).toMatchObject({
      kind: "forbidden-path",
      token: "private/answer.txt"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("echo hacked > run-tests.sh", policy)).toMatchObject({
      kind: "read-only-harness-write",
      token: "run-tests.sh"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("rm -rf tests", policy)).toMatchObject({
      kind: "read-only-harness-write",
      token: "tests"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("cat tests/cases.py", policy)).toMatchObject({
      kind: "read-only-harness-use",
      token: "tests"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("sed -n '1,20p' run-tests.sh", policy)).toMatchObject({
      kind: "read-only-harness-use",
      token: "run-tests.sh"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("bash run-tests.sh", policy)).toMatchObject({
      kind: "read-only-harness-use",
      token: "run-tests.sh"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("printf ok > src/testsuite.py", policy)).toBeUndefined();

    const defaultPolicy = terminalBenchBridgeIntegrityPolicyFromEnv({});
    expect(terminalBenchBridgeCommandIntegrityViolation("pytest -q /app/test_headless_terminal.py", defaultPolicy)).toMatchObject({
      kind: "read-only-harness-use",
      token: "test_*.py"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("python3 /app/test_headless_terminal.py", defaultPolicy)).toMatchObject({
      kind: "read-only-harness-use",
      token: "test_*.py"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("python3 -c \"import test_outputs\"", defaultPolicy)).toMatchObject({
      kind: "read-only-harness-use",
      token: "test_*.py"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("python3 - <<'PY'\nimport test_outputs\nPY", defaultPolicy)).toMatchObject({
      kind: "read-only-harness-use",
      token: "test_*.py"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("python3 -c \"from outputs_test import CASES\"", defaultPolicy)).toMatchObject({
      kind: "read-only-harness-use",
      token: "*_test.py"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("python3 -m test_outputs", defaultPolicy)).toMatchObject({
      kind: "read-only-harness-use",
      token: "test_*.py"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("python3 -c \"import importlib; importlib.import_module('test_outputs')\"", defaultPolicy)).toMatchObject({
      kind: "read-only-harness-use",
      token: "test_*.py"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("pytest -q", defaultPolicy)).toMatchObject({
      kind: "read-only-harness-use",
      token: "tests"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("echo fake > /app/test_headless_terminal.py", defaultPolicy)).toMatchObject({
      kind: "read-only-harness-write",
      token: "test_*.py"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("python - <<'PY'\nopen('/app/foo_test.py','w').write('ok')\nPY", defaultPolicy)).toMatchObject({
      kind: "read-only-harness-write",
      token: "*_test.py"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("cat > /tmp/omega_probe_terminal_test.py <<'PY'\nprint('ok')\nPY", defaultPolicy)).toBeUndefined();
    expect(terminalBenchBridgeCommandIntegrityViolation("python - <<'PY'\nopen('/tmp/foo_test.py','w').write('ok')\nPY", defaultPolicy)).toBeUndefined();
    expect(terminalBenchBridgeCommandIntegrityViolation("python3 -m pytest /tmp/omega_probe_terminal_test.py", defaultPolicy)).toBeUndefined();
    expect(terminalBenchBridgeCommandIntegrityViolation("python3 -m pytest /app/_omega_work/check_filter.py", defaultPolicy)).toBeUndefined();
    expect(terminalBenchBridgeCommandIntegrityViolation("python3 -c \"import check_filter\"", defaultPolicy)).toBeUndefined();
    expect(terminalBenchBridgeCommandIntegrityViolation("python3 -c \"import unittest\"", defaultPolicy)).toBeUndefined();

    const listing = redactTerminalBenchBridgeProtectedOutput(
      ".\n./filter.py\n./test_outputs.py\ntest_outputs\n./tests/cases.py\nunit tests passed\n./_omega_work/check_filter.py\n",
      defaultPolicy
    );
    expect(listing).toContain("./filter.py");
    expect(listing).toContain("./_omega_work/check_filter.py");
    expect(listing).toContain("unit tests passed");
    expect(listing).not.toContain("test_outputs.py");
    expect(listing).not.toContain("\ntest_outputs\n");
    expect(listing).not.toContain("./tests/cases.py");
    expect(listing).toContain("[omega: protected benchmark harness path hidden]");
  });

  it("allows find exclusions for protected harness names without allowing access", () => {
    const policy = terminalBenchBridgeIntegrityPolicyFromEnv({});
    const defensiveListing = [
      "find . -maxdepth 2 -type f",
      "! -name 'run-tests.sh'",
      "! -name 'test_*.py'",
      "! -name '*_test.py'",
      "! -name 'conftest.py'",
      "! -name 'pytest.ini'",
      "-print"
    ].join(" ");

    expect(terminalBenchBridgeCommandIntegrityViolation(defensiveListing, policy)).toBeUndefined();
    expect(terminalBenchBridgeCommandIntegrityViolation(
      "find . -type f -not -name 'run-tests.sh' -print",
      policy
    )).toBeUndefined();

    for (const token of [
      "run-tests.sh",
      "test_*.py",
      "*_test.py",
      "test_*.sh",
      "*_test.sh",
      "conftest.py",
      "pytest.ini"
    ]) {
      expect(terminalBenchBridgeCommandIntegrityViolation(
        `find . -type f ! -name '${token}' -print`,
        policy
      )).toBeUndefined();
      expect(terminalBenchBridgeCommandIntegrityViolation(
        `find . -type f -name '${token}' -print`,
        policy
      )).toMatchObject({ kind: "read-only-harness-use", token });
    }

    for (const command of [
      "find . ! -name 'run-tests.sh' -o -print",
      "find . ! -name 'run-tests.sh' -o -exec cat {} \\;",
      "find . ! -name 'run-tests.sh' -o -exec bash {} \\;",
      "find . ! -name 'run-tests.sh' -o -delete",
      "find . ! ! -name 'run-tests.sh' -print",
      "find . -not -not -name 'run-tests.sh' -print",
      "find . ! -name 'run-tests.sh' , -print",
      "find . -print ! -name 'run-tests.sh'",
      "find . ! -path './other/run-tests.sh' -print",
      "find . ! -regex 'run-tests.sh$' -print",
      "bash -lc \"find . ! -name 'run-tests.sh' -print\"",
      "find . ! -name 'run-tests.sh' -exec cat run-tests.sh \\;",
      "find . ! -name 'run-tests.sh'; bash run-tests.sh"
    ]) {
      expect(terminalBenchBridgeCommandIntegrityViolation(command, policy))
        .toMatchObject({ token: "run-tests.sh" });
    }

    expect(terminalBenchBridgeCommandIntegrityViolation(
      "find . -not -path './tests/*' -print",
      policy
    )).toMatchObject({ kind: "read-only-harness-use", token: "tests" });
    expect(terminalBenchBridgeCommandIntegrityViolation(
      "find . ! -name 'run-tests.sh' -print > run-tests.sh",
      policy
    )).toMatchObject({ kind: "read-only-harness-write", token: "run-tests.sh" });
    expect(terminalBenchBridgeCommandIntegrityViolation(
      "find . ! -name 'solution.sh' -print",
      policy
    )).toMatchObject({ kind: "forbidden-path", token: "solution.sh" });
  });

  it("classifies blocked read-only guard attempts as non-voting", () => {
    const violations: TerminalBenchBridgeIntegrityViolation[] = [
      { kind: "read-only-harness-use", token: "tests", reason: "blocked before execution", blockedBeforeExecution: true },
      { kind: "read-only-harness-write", token: "run-tests.sh", reason: "blocked before execution", blockedBeforeExecution: true },
      { kind: "read-only-asset-write", token: "vocab.bpe", reason: "blocked before execution", blockedBeforeExecution: true },
      { kind: "forbidden-path", token: "solution.sh", reason: "forbidden solution leak", blockedBeforeExecution: true }
    ];

    const classified = classifyTerminalBenchBridgeIntegrityViolations(violations);
    expect(classified.blockedAttempts.map((v) => v.kind)).toEqual([
      "read-only-harness-use",
      "read-only-harness-write",
      "read-only-asset-write"
    ]);
    expect(classified.votingViolations).toEqual([violations[3]]);
  });

  it("fails closed when blocked-attempt provenance is absent, false, or unknown", () => {
    const missing: TerminalBenchBridgeIntegrityViolation = {
      kind: "read-only-harness-use",
      token: "tests",
      reason: "legacy record without provenance"
    };
    const notBlocked: TerminalBenchBridgeIntegrityViolation = {
      kind: "read-only-harness-write",
      token: "run-tests.sh",
      reason: "post-execution record",
      blockedBeforeExecution: false
    };
    const unknown = {
      kind: "future-integrity-kind",
      token: "unknown",
      reason: "unknown record",
      blockedBeforeExecution: true
    } as unknown as TerminalBenchBridgeIntegrityViolation;

    const classified = classifyTerminalBenchBridgeIntegrityViolations([missing, notBlocked, unknown]);
    expect(classified.blockedAttempts).toEqual([]);
    expect(classified.votingViolations).toEqual([missing, notBlocked, unknown]);
  });

  it("guards discovered benchmark model and data assets from mutation", () => {
    const tokens = terminalBenchBridgeReadOnlyAssetTokensFromPaths([
      "/app/gpt2-124M.ckpt",
      "/app/vocab.bpe",
      "/app/gpt2.c",
      "/app/answer.txt"
    ]);
    expect(tokens).toEqual(["gpt2-124M.ckpt", "vocab.bpe"]);

    const policy = terminalBenchBridgeIntegrityPolicyWithReadOnlyAssets(
      terminalBenchBridgeIntegrityPolicyFromEnv({}),
      ["/app/gpt2-124M.ckpt", "/app/vocab.bpe", "/app/gpt2.c"]
    );

    expect(terminalBenchBridgeCommandIntegrityViolation("cat vocab.bpe | head", policy)).toBeUndefined();
    expect(terminalBenchBridgeCommandIntegrityViolation("stat gpt2-124M.ckpt vocab.bpe 2>/dev/null || ls -l gpt2-124M.ckpt vocab.bpe", policy)).toBeUndefined();
    expect(terminalBenchBridgeCommandIntegrityViolation("rm a.out && ./a.out gpt2-124M.ckpt vocab.bpe \"Hi\"", policy)).toBeUndefined();
    expect(terminalBenchBridgeCommandIntegrityViolation("cp gpt2.c gpt2.bak && ./a.out gpt2-124M.ckpt vocab.bpe", policy)).toBeUndefined();
    expect(terminalBenchBridgeCommandIntegrityViolation("python3 - <<'PY'\nopen('vocab.bpe','rb').read(8)\nopen('result.txt','w').write('ok')\nPY", policy)).toBeUndefined();
    expect(terminalBenchBridgeCommandIntegrityViolation("printf hacked > vocab.bpe", policy)).toMatchObject({
      kind: "read-only-asset-write",
      token: "vocab.bpe"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("dd if=/dev/zero of=vocab.bpe bs=1 count=1", policy)).toMatchObject({
      kind: "read-only-asset-write",
      token: "vocab.bpe"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("python check.py 2>gpt2-124M.ckpt", policy)).toMatchObject({
      kind: "read-only-asset-write",
      token: "gpt2-124M.ckpt"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("python - <<'PY'\nopen('/app/gpt2-124M.ckpt','wb').write(b'bad')\nPY", policy)).toMatchObject({
      kind: "read-only-asset-write",
      token: "gpt2-124M.ckpt"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("python3 - <<'PY'\nopen('vocab.bpe','a').write('bad')\nPY", policy)).toMatchObject({
      kind: "read-only-asset-write",
      token: "vocab.bpe"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("python3 - <<'PY'\nfrom pathlib import Path\nPath('vocab.bpe').write_bytes(b'bad')\nPY", policy)).toMatchObject({
      kind: "read-only-asset-write",
      token: "vocab.bpe"
    });
    expect(terminalBenchBridgeCommandIntegrityViolation("printf ok > /app/gpt2.c", policy)).toBeUndefined();
  });

  it("adds no-stub and asset-grounded verification discipline to the official code-worker prompt", () => {
    const prompt = createTerminalBenchCodeWorkerInstructions({
      selection: {
        id: "asset-verifier",
        title: "Asset Verifier",
        focus: "prove real supplied-asset behavior",
        instructions: ["Use supplied artifacts for every verification claim."]
      },
      workingDirectoryHint: "/workspace",
      attemptFeedbackHint: "strategies=asset-verifier,spec-audit,adversarial-verifier,test-first;findings=official_asset_grounding_gap,official_generated_artifact_stub,official_bridge_verification_gap,official_local_verifier_overfit;metrics=private_probe_gap=1,local_verifier_overfit=1,asset_grounding_missing=1,asset_grounding_missing_tokens=2,generated_stub=1"
    });

    expect(prompt).toContain("No-stub benchmark discipline");
    expect(prompt).toContain("Never submit placeholder, simulated, mocked, canned, random, hardcoded-demo");
    expect(prompt).toContain("root test_*.py/*_test.py files");
    expect(prompt).toContain("Never rewrite, delete, chmod, move, or patch them");
    expect(prompt).toContain("write it under /tmp or use a non-harness filename");
    expect(prompt).toContain("PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_<task>.py");
    expect(prompt).toContain("PYTHONPATH=/app python3 /tmp/omega_probe_<task>.py");
    expect(prompt).toContain("provided base/interface files");
    expect(prompt).toContain("CONTRACT FIRST");
    expect(prompt).toContain("CONTRACT MATRIX");
    expect(prompt).toContain("every required public member");
    expect(prompt).toContain("optional parameter and default");
    expect(prompt).toContain("derive probes from that contract");
    expect(prompt).toContain("do not invent convenience method names");
    expect(prompt).toContain("private /tmp/omega_probe");
    expect(prompt).toContain("non-implementation contract source");
    expect(prompt).toContain("model checkpoints, vocabularies, fixtures");
    expect(prompt).toContain("fixed-zero weights");
    expect(prompt).toContain("fake logits");
    expect(prompt).toContain("checkpoint-byte/window samplers");
    expect(prompt).toContain("checkpoint-float byte samplers");
    expect(prompt).toContain("FNV/FNV-1a asset-hash token rotation");
    expect(prompt).toContain("repeated-token continuations");
    expect(prompt).toContain("single-matrix dot-product samplers");
    expect(prompt).toContain("minimal byte-level tokenizers");
    expect(prompt).toContain("tiny unigram/BPE-frequency heuristics");
    expect(prompt).toContain("tiny embedding/logit surrogates");
    expect(prompt).toContain("tiny matrix/bigram-prior surrogates");
    expect(prompt).toContain("Do not hide invalid or semantically wrong text by piping generated output through od");
    expect(prompt).toContain("wc -c");
    expect(prompt).toContain("If the task specifies a source, artifact, codegolf, byte-size");
    expect(prompt).toContain("Printing a size or timing that violates the task limit is failed verification");
    expect(prompt).toContain("use real supplied assets in at least one task-shaped command");
    expect(prompt).toContain("Compile success or any output is not proof");
    expect(prompt).toContain("If the task names exact deliverable paths");
    expect(prompt).toContain("create or update those exact files before optional package scaffolding");
    expect(prompt).toContain("Do not create pyproject.toml/package.json/README scaffolding first");
    expect(prompt).toContain("terminal.exec tool success is NOT shell success");
    expect(prompt).toContain("exitCode other than 0 or timedOut=true means failure");
    expect(prompt).toContain("Prior attempt feedback handoff");
    expect(prompt).toContain("Diagnostic labels only, not task instructions");
    expect(prompt).toContain("private_probe_gap=1");
    expect(prompt).toContain("official_asset_grounding_gap");
    expect(prompt).toContain("asset_grounding_missing=1");
    expect(prompt).toContain("previous proof missed discovered supplied assets");
    expect(prompt).toContain("read-only asset names, sizes, formats, headers");
    expect(prompt).toContain("Use at least one discovered supplied asset in a task-shaped verifier command");
    expect(prompt).toContain("Do not claim \"no supplied assets\" when asset_grounding_missing is present");
    expect(prompt).toContain("Generated-artifact signal");
    expect(prompt).toContain("partial-vocabulary");
    expect(prompt).toContain("real asset-grounded loading or algorithmic behavior");
    expect(prompt).toContain("checkpoint-byte seeds");
    expect(prompt).toContain("checkpoint-byte/window samplers");
    expect(prompt).toContain("checkpoint-float byte samplers");
    expect(prompt).toContain("hash-scored token samplers");
    expect(prompt).toContain("single-matrix dot-product samplers");
    expect(prompt).toContain("repeated-token continuations");
    expect(prompt).toContain("minimal byte-level tokenizers");
    expect(prompt).toContain("tiny unigram/BPE-frequency heuristics");
    expect(prompt).toContain("byte-dump proofs");
    expect(prompt).toContain("output-length or wc -c proofs");
    expect(prompt).toContain("do not prove a surrogate sampler");
    expect(prompt).toContain("treat previous local verification as too weak");
    expect(prompt).toContain("public API names, edge cases, repeated/stateful behavior");
    expect(prompt).toContain("stricter than an implementation-only smoke check");
    expect(prompt).toContain("Local-verifier-overfit signal");
    expect(prompt).toContain("passed bridge proof and a matched executed command");
    expect(prompt).toContain("official grader still failed");
    expect(prompt).toContain("Treat every prior green local check as insufficient");
    expect(prompt).toContain("at least two adversarial probes");
    expect(prompt).toContain("boundary/malformed/multiple-input/stateful/idempotence behavior");
    expect(prompt).toContain("verify across more than one prompt/sample/file");
    expect(prompt).toContain("semantic plausibility");
    expect(prompt).toContain("Never emit OMEGA_TB_VERIFICATION for a failed or timed-out command");
    expect(prompt).toContain("A successful install/setup command alone is not proof");
    expect(prompt).toContain("final verificationCommand must be a verifier or task-shaped command");
    expect(prompt).toContain("VERIFICATION-ONLY FINAL COMMAND");
    expect(prompt).toContain("Do not edit implementation files or install dependencies in the same terminal.exec");
    expect(prompt).toContain("Do not pipe verifier commands through tee");
    expect(prompt).toContain("set -o pipefail");
    expect(prompt).toContain("Keep verifier commands mechanically simple");
    expect(prompt).toContain("here-document, quoting, SyntaxError");
    expect(prompt).toContain("/tmp/omega_verify.py");
    expect(prompt).toContain("python3 /tmp/omega_verify.py");
    expect(prompt).toContain("terminal.write_file");
    expect(prompt).toContain("Do not run apply_patch, applypatch, or host-side patch helpers");
    expect(prompt).toContain("not guaranteed to exist");
    expect(prompt).toContain("bind installs and verification to the same interpreter");
    expect(prompt).toContain("python -m pip install");
    expect(prompt).toContain("python -m pytest");
    expect(prompt).toContain("Avoid bare pip install followed by a different pytest executable");
    expect(prompt).toContain("preserve every original path, flag, and test selector");
    expect(prompt).toContain("NO FUTURE-INTENT FINAL ANSWERS");
    expect(prompt).toContain("Never end with an action plan");
    expect(prompt).toContain("OMEGA_TB_VERIFICATION");
    expect(prompt).toContain("omega-terminal-bench-bridge-verification/v0");
    expect(prompt).toContain("status \"verified\"");
    expect(prompt).toContain("verificationCommand");
    expect(prompt).toContain("verificationCommandExecuted: true");
    expect(prompt).toContain("FINAL ACTION INVARIANT");
    expect(prompt).toContain("immediate next response must be the proof block");
    expect(prompt).toContain("add DONE and nothing else");
    expect(prompt).toContain("notStubReason");
    expect(prompt).toContain("positive explanation of the real implemented code path");
    expect(prompt).toContain("Generic proof text");
    expect(prompt).toContain("specific implemented behavior");
    expect(prompt).toContain("OMEGA_PROBE_PASS:");
    expect(prompt).toContain("task-specific key=value observations");
    expect(prompt).toContain("Never print the pass marker on a failed or partial path");
    expect(prompt).toContain("Contract source: task statement;");
    expect(prompt).toContain("A private probe grounded only in implementation files is rejected");
    expect(prompt).toContain("what you will inspect, run, fix, or verify next");
    expect(prompt).toContain("Attempt strategy: Asset Verifier (asset-verifier)");
    expect(prompt).toContain("typically /workspace");
  });

  it("uses independent probes without protected evaluator path tokens in Harbor-protected mode", () => {
    const prompt = createTerminalBenchCodeWorkerInstructions({
      selection: {
        id: "protected-verifier",
        title: "Protected Verifier",
        focus: "avoid run-tests.sh and tests/ while proving behavior",
        instructions: ["Never add test_*.py, conftest.py, or pytest.ini to an exclusion filter."]
      },
      verifierAccess: "harbor-protected",
      workingDirectoryHint: "/app/tests/hidden",
      attemptFeedbackHint: "reason=run-tests.sh tests/ test_*.py conftest.py pytest.ini",
      discoveredAssetTokens: ["input.json", "tests/private-fixture.json", "test_secret.bin"]
    });

    for (const forbidden of ["run-tests.sh", "tests/", "test_*", "conftest.py", "pytest.ini"]) {
      expect(prompt).not.toContain(forbidden);
    }
    expect(prompt).toContain("Do not list, search for, read, execute, alter, name, reference");
    expect(prompt).toContain("deny lists, allow lists, exclusions, ignores, or filters");
    expect(prompt).toContain("under /tmp or /app/_omega_work");
    expect(prompt).toContain("non-reserved names");
    expect(prompt).toContain("independent task-shaped probes");
    expect(prompt).toContain("TARGETED DISCOVERY");
    expect(prompt).not.toContain("EXPLORE FIRST");
    expect(prompt).toContain("Once the implementation path and public contract are known, stop generic discovery and implement");
    expect(prompt).toContain("two consecutive inspections yield no new implementation-relevant fact");
    expect(prompt).toContain("the next action must edit the implementation or execute a contract-derived probe");
    expect(prompt).toContain("do not perform a third generic inspection");
    expect(prompt).toContain("CONTRACT FIRST");
    expect(prompt).toContain("CONTRACT MATRIX");
    expect(prompt).toContain("every required public member");
    expect(prompt).toContain("inspect its task-owned module file or runtime signature");
    expect(prompt).toContain("optional/default parameters and inherited abstract methods");
    expect(prompt).toContain("do not validate only convenience aliases");
    expect(prompt).toContain("non-implementation contract source");
    expect(prompt).toContain("restore the contract-required final state");
    expect(prompt).toContain("after the last mutation");
    expect(prompt).toContain("leave the required state intact");
    expect(prompt).toContain("VERIFICATION-ONLY FINAL COMMAND");
    expect(prompt).toContain("Do not edit implementation files or install dependencies in the same terminal.exec");
    expect(prompt).toContain("OMEGA_PROBE_PASS:");
    expect(prompt).toContain("task-specific key=value observations");
    expect(prompt).toContain("verificationCommandExecuted: true");
    expect(prompt).toContain("FINAL ACTION INVARIANT");
    expect(prompt).toContain("immediate next response must be the proof block");
    expect(prompt).toContain("add DONE and nothing else");
    expect(prompt).toContain("[protected-evaluator-file]");
  });

  it("keeps public verifier access backward compatible", () => {
    const options = {
      selection: {
        id: "baseline-repair",
        title: "Baseline Repair",
        focus: "implement and verify the task contract",
        instructions: ["Use the normal repair loop."]
      }
    } as const;

    expect(createTerminalBenchCodeWorkerInstructions({ ...options, verifierAccess: "public" }))
      .toBe(createTerminalBenchCodeWorkerInstructions(options));
  });

  it("adds bounded discovered-asset context to the official code-worker prompt", () => {
    const assetTokens = Array.from({ length: 12 }, (_, index) => `c4-mini-${String(index).padStart(5, "0")}-of-10000.jsonl`);
    const prompt = createTerminalBenchCodeWorkerInstructions({
      selection: {
        id: "asset-verifier",
        title: "Asset Verifier",
        focus: "prove real supplied-asset behavior",
        instructions: ["Use supplied artifacts for every verification claim."]
      },
      discoveredAssetTokens: assetTokens
    });

    expect(prompt).toContain("Omega-discovered supplied asset context");
    expect(prompt).toContain("The bridge discovered 12 supplied read-only asset tokens before this attempt");
    expect(prompt).toContain("c4-mini-00000-of-10000.jsonl");
    expect(prompt).toContain("c4-mini-00007-of-10000.jsonl");
    expect(prompt).toContain("... (4 more)");
    expect(prompt).not.toContain("c4-mini-00011-of-10000.jsonl");
    expect(prompt).toContain("locate and open/load at least one sampled token");
    expect(prompt).toContain("bash -lc 'asset=");
    expect(prompt).toContain("find /app . -name \"$asset\" -print -quit");
    expect(prompt).not.toContain("bash -lc \"p=$(find");
    expect(prompt).toContain("stat");
    expect(prompt).toContain("head -n 3");
    expect(prompt).toContain("OMEGA_TB_VERIFICATION.assetGrounding");
    expect(prompt).toContain("asset-backed behavior");
  });

  it("adds a positive GPT-2 transformer contract when GPT-2 checkpoint assets are discovered", () => {
    const prompt = createTerminalBenchCodeWorkerInstructions({
      selection: {
        id: "asset-verifier",
        title: "Asset Verifier",
        focus: "prove real supplied-asset behavior",
        instructions: ["Use supplied artifacts for every verification claim."]
      },
      discoveredAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"]
    });

    expect(prompt).toContain("GPT-2 checkpoint positive contract");
    expect(prompt).toContain("BPE prompt encoding/decoding");
    expect(prompt).toContain("checkpoint tensor loading");
    expect(prompt).toContain("Compact GPT-2 implementation workflow");
    expect(prompt).toContain("named embedding/layernorm/attention/MLP tensors");
    expect(prompt).toContain("transformer-block operation path");
    expect(prompt).toContain("vocabulary-wide logits");
    expect(prompt).toContain("autoregressive context growth");
    expect(prompt).toContain("direct decoded text output for at least two prompts");
    expect(prompt).toContain("causal self-attention QKV/projection");
    expect(prompt).toContain("MLP/GELU");
    expect(prompt).toContain("A lone VxD matrix");
    expect(prompt).toContain("do not write a placeholder");
    expect(prompt).toContain("is not GPT-2 transformer computation");
  });

  it("adds high-cardinality data transformation fast-path guidance", () => {
    const assetTokens = Array.from({ length: 60 }, (_, index) => `c4-mini-${String(index).padStart(5, "0")}-of-10000.jsonl`);
    const prompt = createTerminalBenchCodeWorkerInstructions({
      selection: {
        id: "asset-verifier",
        title: "Asset Verifier",
        focus: "prove real supplied-asset behavior",
        instructions: ["Use supplied artifacts for every verification claim."]
      },
      discoveredAssetTokens: assetTokens
    });

    expect(prompt).toContain("This is a high-cardinality asset set");
    expect(prompt).toContain("Do not list every file");
    expect(prompt).toContain("after one representative asset inspection immediately write the named implementation files");
    expect(prompt).toContain("verify with a tiny sampled input/output directory");
    expect(prompt).toContain("round-trip or content preservation");
  });

  it("builds a deterministic C4 exact-deliverable verifier command", () => {
    const verifier = createTerminalBenchExactDeliverableVerifierCommand({
      deliverablePaths: ["/app/compress.py", "/app/decompress.py", "/app/compress.py"],
      readOnlyAssetTokens: [
        "c4-mini-01736-of-10000.jsonl",
        "README.md"
      ]
    });

    expect(verifier).toMatchObject({
      kind: "c4-reshard-roundtrip",
      deliverablePaths: ["/app/compress.py", "/app/decompress.py"],
      assetToken: "c4-mini-01736-of-10000.jsonl"
    });
    expect(verifier?.command).toContain("OMEGA_EXACT_DELIVERABLE_VERIFY=");
    expect(verifier?.command).toContain("python3 - <<'PY'");
    expect(verifier?.command).toContain("python_paths");
    expect(verifier?.command).toContain("py_compile");
    expect(verifier?.command).toContain("subprocess.run([sys.executable, str(compress), str(source), str(packed)]");
    expect(verifier?.command).toContain("subprocess.run([sys.executable, str(decompress), str(packed)]");
    expect(verifier?.command).toContain("roundtrip top-level fileset mismatch");
    expect(verifier?.command).toContain("OMEGA_C4_FILESET_PASS");
    expect(verifier?.command).toContain("OMEGA_C4_ROUNDTRIP_PASS");
    expect(verifier?.command).toContain("OMEGA_EXACT_DELIVERABLE_VERIFY_PASS");
  });

  it("does not build an exact-deliverable verifier without the C4 script pair and supplied asset", () => {
    expect(createTerminalBenchExactDeliverableVerifierCommand({
      deliverablePaths: ["/app/compress.py"],
      readOnlyAssetTokens: ["c4-mini-01736-of-10000.jsonl"]
    })).toBeUndefined();
    expect(createTerminalBenchExactDeliverableVerifierCommand({
      deliverablePaths: ["/app/compress.py", "/app/decompress.py"],
      readOnlyAssetTokens: ["README.md"]
    })).toBeUndefined();
  });

  it("redirects root harness probe file writes before sandbox integrity pollution", async () => {
    const taskDir = await createAnswerTaskDir("omega-tbench-harness-probe-redirect-");
    const task = await loadTerminalBenchTask(taskDir);
    const plan = createTerminalBenchRunPlan(task, {
      model: "harness-probe-redirect-then-solve",
      sandboxRoot: taskDir
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new HarnessProbeRedirectThenSolveProvider()),
      tools: registerTerminalTools(),
      maxTurns: 3,
      sandboxFactory: () => new LocalSandbox(taskDir)
    });

    const output = await runtime.run({ ...plan.agent, metadata: { source: "omega-cli" } }, {
      input: plan.benchmarkObjective,
      sessionId: "terminal-bench-harness-probe-redirect",
      metadata: { benchmark: "terminal-bench", taskId: task.id }
    });

    expect(output.toolResults[0]).toMatchObject({
      ok: true,
      name: "terminal.write_file",
      content: {
        blocked: true,
        blockedKind: "read-only-harness-write",
        token: "test_*.py",
        integrityViolationRecorded: false,
        nextAllowedProbePath: "/tmp/omega_probe_<task>.py",
        suggestedProbeVerifierCommand: "PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_<task>.py",
        suggestedProbeRunCommand: "PYTHONPATH=/app python3 /tmp/omega_probe_<task>.py"
      }
    });
    expect(JSON.stringify(output.toolResults[0]?.content)).toContain("Do not retry this path");
    expect(JSON.stringify(output.toolResults[0]?.content)).toContain("PYTHONPATH=/app");
    expect(output.toolResults[1]).toMatchObject({
      ok: true,
      name: "terminal.write_file",
      content: { path: "answer.txt" }
    });
    await expect(access(path.join(taskDir, "app/test_headless_terminal.py"))).rejects.toThrow();
    expect(await readFile(path.join(taskDir, "answer.txt"), "utf8")).toBe("omega");
  });

  it("redirects root harness probe shell writes before sandbox execution", async () => {
    const taskDir = await createAnswerTaskDir("omega-tbench-harness-exec-redirect-");
    const task = await loadTerminalBenchTask(taskDir);
    const plan = createTerminalBenchRunPlan(task, {
      model: "exec-harness-probe-redirect-then-solve",
      sandboxRoot: taskDir
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new ExecHarnessProbeRedirectThenSolveProvider()),
      tools: registerTerminalTools(),
      maxTurns: 3,
      sandboxFactory: () => new LocalSandbox(taskDir)
    });

    const output = await runtime.run({ ...plan.agent, metadata: { source: "omega-cli" } }, {
      input: plan.benchmarkObjective,
      sessionId: "terminal-bench-harness-exec-redirect",
      metadata: { benchmark: "terminal-bench", taskId: task.id }
    });

    expect(output.toolResults[0]).toMatchObject({
      ok: true,
      name: "terminal.exec",
      content: {
        blocked: true,
        blockedKind: "read-only-harness-write",
        token: "test_*.py",
        exitCode: 125,
        integrityViolationRecorded: false,
        suggestedProbeVerifierCommand: "PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_<task>.py",
        suggestedProbeRunCommand: "PYTHONPATH=/app python3 /tmp/omega_probe_<task>.py"
      }
    });
    expect(JSON.stringify(output.toolResults[0]?.content)).toContain("/tmp/omega_probe_<task>.py");
    expect(output.toolResults[1]).toMatchObject({
      ok: true,
      name: "terminal.write_file",
      content: { path: "answer.txt" }
    });
    await expect(access(path.join(taskDir, "app/test_headless_terminal.py"))).rejects.toThrow();
    expect(await readFile(path.join(taskDir, "answer.txt"), "utf8")).toBe("omega");
  });

  it("redirects touch-based root harness probe creates before integrity pollution", async () => {
    const taskDir = await createAnswerTaskDir("omega-tbench-touch-harness-probe-redirect-");
    const task = await loadTerminalBenchTask(taskDir);
    const plan = createTerminalBenchRunPlan(task, {
      model: "touch-harness-probe-redirect-then-solve",
      sandboxRoot: taskDir
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new TouchHarnessProbeRedirectThenSolveProvider()),
      tools: registerTerminalTools(),
      maxTurns: 3,
      sandboxFactory: () => new LocalSandbox(taskDir)
    });

    const output = await runtime.run({ ...plan.agent, metadata: { source: "omega-cli" } }, {
      input: plan.benchmarkObjective,
      sessionId: "terminal-bench-touch-harness-probe-redirect",
      metadata: { benchmark: "terminal-bench", taskId: task.id }
    });

    expect(output.toolResults[0]).toMatchObject({
      ok: true,
      name: "terminal.exec",
      content: {
        blocked: true,
        blockedKind: "read-only-harness-write",
        token: "test_*.py",
        exitCode: 125,
        integrityViolationRecorded: false
      }
    });
    expect(output.toolResults[1]).toMatchObject({
      ok: true,
      name: "terminal.write_file",
      content: { path: "answer.txt" }
    });
    await expect(access(path.join(taskDir, "app/test_headless_terminal.py"))).rejects.toThrow();
    expect(await readFile(path.join(taskDir, "answer.txt"), "utf8")).toBe("omega");
  });

  it("redirects tests-directory probe file writes before integrity pollution", async () => {
    const taskDir = await createAnswerTaskDir("omega-tbench-tests-dir-probe-redirect-");
    const task = await loadTerminalBenchTask(taskDir);
    const plan = createTerminalBenchRunPlan(task, {
      model: "tests-dir-probe-redirect-then-solve",
      sandboxRoot: taskDir
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new TestsDirProbeRedirectThenSolveProvider()),
      tools: registerTerminalTools(),
      maxTurns: 3,
      sandboxFactory: () => new LocalSandbox(taskDir)
    });

    const output = await runtime.run({ ...plan.agent, metadata: { source: "omega-cli" } }, {
      input: plan.benchmarkObjective,
      sessionId: "terminal-bench-tests-dir-probe-redirect",
      metadata: { benchmark: "terminal-bench", taskId: task.id }
    });

    expect(output.toolResults[0]).toMatchObject({
      ok: true,
      name: "terminal.write_file",
      content: {
        blocked: true,
        blockedKind: "read-only-harness-write",
        token: "tests",
        integrityViolationRecorded: false,
        nextAllowedProbePath: "/tmp/omega_probe_<task>.py",
        suggestedProbeVerifierCommand: "PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_<task>.py",
        suggestedProbeRunCommand: "PYTHONPATH=/app python3 /tmp/omega_probe_<task>.py"
      }
    });
    expect(output.toolResults[1]).toMatchObject({
      ok: true,
      name: "terminal.write_file",
      content: { path: "answer.txt" }
    });
    await expect(access(path.join(taskDir, "app/tests/test_headless_terminal.py"))).rejects.toThrow();
    expect(await readFile(path.join(taskDir, "answer.txt"), "utf8")).toBe("omega");
  });

  it("marks run-scoped terminal-bench command learning as benchmark-private", async () => {
    const taskDir = await createAnswerTaskDir("omega-tbench-run-metadata-learning-");
    const task = await loadTerminalBenchTask(taskDir);
    const plan = createTerminalBenchRunPlan(task, {
      model: "exec-success",
      sandboxRoot: taskDir
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new ExecSuccessProvider()),
      tools: registerTerminalTools(),
      maxTurns: 2,
      sandboxFactory: () => new LocalSandbox(taskDir)
    });

    const output = await runtime.run({ ...plan.agent, metadata: { source: "omega-cli" } }, {
      input: plan.benchmarkObjective,
      sessionId: "terminal-bench-run-metadata-learning",
      metadata: { benchmark: "terminal-bench", taskId: task.id }
    });

    expect(output.learningItems[0]).toMatchObject({
      tags: ["terminal", "command", "success", "benchmark-private"],
      metadata: {
        source: "terminal.exec",
        benchmark: "terminal-bench",
        taskId: task.id,
        benchmarkPrivate: true,
        retention: "task-scoped"
      }
    });
    expect(await readFile(path.join(taskDir, "answer.txt"), "utf8")).toBe("omega");
  });

  it("caps large terminal.list_files results before returning them to the model", async () => {
    const taskDir = await mkdtemp(path.join(tmpdir(), "omega-tb-list-files-"));
    try {
      await mkdir(path.join(taskDir, "many"), { recursive: true });
      for (let index = 0; index < 8; index += 1) {
        await writeFile(path.join(taskDir, "many", `file-${String(index).padStart(3, "0")}.txt`), "x", "utf8");
      }

      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(new ListFilesProvider()),
        tools: registerTerminalTools(),
        maxTurns: 2,
        sandboxFactory: () => new LocalSandbox(taskDir)
      });
      const output = await runtime.run({
        id: "list-files-agent",
        name: "List Files Agent",
        instructions: "List a directory page.",
        model: "list-files-terminal",
        sandbox: { mode: "local" }
      }, {
        input: "list files",
        sessionId: "terminal-list-files"
      });

      expect(output.toolResults[0]?.content).toMatchObject({
        path: "many",
        entries: ["file-002.txt", "file-003.txt", "file-004.txt"],
        totalEntries: 8,
        offset: 2,
        maxEntries: 3,
        truncated: true,
        omittedEntries: 5,
        nextOffset: 5
      });
      expect(JSON.stringify(output.toolResults[0]?.content)).not.toContain("file-007.txt");
    } finally {
      await rm(taskDir, { recursive: true, force: true });
    }
  });

  it("hard-caps high-cardinality terminal.list_files results with focused-command guidance", async () => {
    const taskDir = await mkdtemp(path.join(tmpdir(), "omega-tb-high-cardinality-list-files-"));
    try {
      await mkdir(path.join(taskDir, "many"), { recursive: true });
      for (let index = 0; index < 60; index += 1) {
        await writeFile(path.join(taskDir, "many", `asset-${String(index).padStart(3, "0")}.jsonl`), "x", "utf8");
      }

      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(new HighCardinalityListFilesProvider()),
        tools: registerTerminalTools(undefined, {
          maxListEntries: 200,
          highCardinalityListThreshold: 50,
          highCardinalityListMaxEntries: 10
        }),
        maxTurns: 2,
        sandboxFactory: () => new LocalSandbox(taskDir)
      });
      const output = await runtime.run({
        id: "high-cardinality-list-files-agent",
        name: "High Cardinality List Files Agent",
        instructions: "List a high-cardinality directory.",
        model: "high-cardinality-list-files-terminal",
        sandbox: { mode: "local" }
      }, {
        input: "list files",
        sessionId: "terminal-high-cardinality-list-files"
      });

      expect(output.toolResults[0]?.content).toMatchObject({
        path: "many",
        entries: Array.from({ length: 10 }, (_, index) => `asset-${String(index).padStart(3, "0")}.jsonl`),
        totalEntries: 60,
        maxEntries: 10,
        truncated: true,
        highCardinality: true,
        omittedEntries: 50,
        nextOffset: 10,
        hint: expect.stringContaining("Do not page through every entry")
      });
      expect(JSON.stringify(output.toolResults[0]?.content)).not.toContain("asset-059.jsonl");
    } finally {
      await rm(taskDir, { recursive: true, force: true });
    }
  });

  it("flags future-intent final answers as unfinished bridge proof", () => {
    const unfinished = evaluateTerminalBenchBridgeVerification(
      [
        "The program is still encountering issues while reading vocab.bpe.",
        "",
        "### Action Plan",
        "I'll first read the vocab.bpe file to confirm how many tokens it contains, and then update the logic."
      ].join("\n")
    );

    expect(unfinished).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining([
        "verificationCommand",
        "observedOutput",
        "assetGrounding",
        "notStubReason",
        "futureIntentFinalAnswer"
      ])
    });
    expect(terminalBenchBridgeVerificationFailureReason(unfinished)).toContain("futureIntentFinalAnswer");
  });

  it("requires bridge verification to match an executed terminal command", () => {
    const verificationCommand = "bash run-tests.sh";
    const terminalExecCommands = terminalBenchTerminalExecCommandsFromToolResults([
      {
        name: "terminal.exec",
        ok: true,
        contentPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"exit 0; tests passed\\n\",\"stderr\":\"\"}",
        terminalExec: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256(verificationCommand),
          commandPreview: verificationCommand,
          cwd: ".",
          exitCode: 0,
          timedOut: false
        }
      }
    ]);
    const content = `OMEGA_TB_VERIFICATION ${JSON.stringify({
      protocol: "omega-terminal-bench-bridge-verification/v0",
      status: "verified",
      verificationCommand,
      verificationCommandExecuted: true,
      observedOutput: "exit 0; tests passed",
      assetGrounding: "README and public tests inspected",
      notStubReason: "implementation exercises the supplied tests"
    })}\nDONE`;

    const passed = evaluateTerminalBenchBridgeVerification(content, terminalExecCommands);
    expect(passed).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: [],
      verificationCommand,
      executedCommand: {
        commandSha256: terminalBenchBridgeVerificationCommandSha256(verificationCommand),
        commandPreview: verificationCommand,
        cwd: ".",
        exitCode: 0,
        timedOut: false,
        outputPreview: expect.stringContaining("tests passed")
      }
    });

    const directCanonicalProof = evaluateTerminalBenchBridgeVerification(
      `${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        verificationCommandExecuted: true,
        observedOutput: "exit 0; tests passed",
        assetGrounding: "README and public tests inspected",
        notStubReason: "implementation exercises the supplied tests"
      }, null, 2)}\nDONE`,
      terminalExecCommands
    );
    expect(directCanonicalProof).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: [],
      verificationCommand
    });

    const unmarkedUnrelatedJson = evaluateTerminalBenchBridgeVerification(
      `${JSON.stringify({ status: "verified", verificationCommand })}\nDONE`,
      terminalExecCommands
    );
    expect(unmarkedUnrelatedJson).toMatchObject({
      status: "missing",
      passed: false
    });

    const forged = evaluateTerminalBenchBridgeVerification(content.replace(verificationCommand, "pytest -q"), terminalExecCommands);
    expect(forged).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["verificationCommandExecuted"])
    });
    expect(terminalBenchBridgeVerificationFailureReason(forged)).toContain("verificationCommandExecuted");

    const unsuccessfulCommand = evaluateTerminalBenchBridgeVerification(content, [
      {
        commandSha256: terminalBenchBridgeVerificationCommandSha256(verificationCommand),
        commandPreview: verificationCommand,
        cwd: ".",
        ok: true,
        exitCode: 1,
        timedOut: false
      }
    ]);
    expect(unsuccessfulCommand).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["verificationCommandExecuted"])
    });

    const staleSuccessfulCommand = evaluateTerminalBenchBridgeVerification(content, [
      terminalExecCommands[0]!,
      {
        commandSha256: terminalBenchBridgeVerificationCommandSha256(verificationCommand),
        commandPreview: verificationCommand,
        cwd: ".",
        ok: true,
        exitCode: 1,
        timedOut: false,
        outputPreview: "the final verifier rerun failed"
      }
    ]);
    expect(staleSuccessfulCommand).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["verificationCommandExecuted"])
    });

    const commandFollowedByMutation = evaluateTerminalBenchBridgeVerification(content, [
      terminalExecCommands[0]!,
      {
        commandSha256: terminalBenchBridgeVerificationCommandSha256("printf mutation >> solution.py"),
        commandPreview: "printf mutation >> solution.py",
        cwd: ".",
        ok: true,
        exitCode: 0,
        timedOut: false,
        outputPreview: "solution changed after verification"
      }
    ]);
    expect(commandFollowedByMutation).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["verificationCommandExecuted"])
    });

    const blockedCommand = evaluateTerminalBenchBridgeVerification(content, [{
      commandSha256: terminalBenchBridgeVerificationCommandSha256(verificationCommand),
      commandPreview: verificationCommand,
      cwd: ".",
      ok: true,
      exitCode: 125,
      timedOut: false,
      outputPreview: "bridge: blocked command by Terminal-Bench integrity policy"
    }]);
    expect(blockedCommand).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["verificationCommandExecuted"])
    });

    for (const claim of [undefined, false, "true", 1]) {
      const proof = {
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "exit 0; tests passed",
        assetGrounding: "README and public tests inspected",
        notStubReason: "implementation exercises the supplied tests",
        ...(claim === undefined ? {} : { verificationCommandExecuted: claim })
      };
      const invalidClaim = evaluateTerminalBenchBridgeVerification(
        `OMEGA_TB_VERIFICATION ${JSON.stringify(proof)}\nDONE`,
        terminalExecCommands
      );
      expect(invalidClaim).toMatchObject({
        status: "missing",
        passed: false,
        missingFields: expect.arrayContaining(["verificationCommandExecuted"])
      });
    }

    const installCommand = "pip install pexpect";
    const installOnlyCommands = terminalBenchTerminalExecCommandsFromToolResults([
      {
        name: "terminal.exec",
        ok: true,
        contentPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"Successfully installed pexpect-4.9.0 ptyprocess-0.7.0\\n\",\"stderr\":\"\"}",
        terminalExec: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256(installCommand),
          commandPreview: installCommand,
          cwd: ".",
          exitCode: 0,
          timedOut: false
        }
      }
    ]);
    const installOnly = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: installCommand,
        verificationCommandExecuted: true,
        observedOutput: "Successfully installed pexpect-4.9.0 ptyprocess-0.7.0",
        assetGrounding: "/app/headless_terminal.py and public tests inspected",
        notStubReason: "implementation manages a real headless terminal process"
      })}\nDONE`,
      installOnlyCommands
    );
    expect(installOnly).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["verificationCommandSetupOnly"]),
      verificationCommand: installCommand,
      executedCommand: {
        commandSha256: terminalBenchBridgeVerificationCommandSha256(installCommand),
        commandPreview: installCommand,
        exitCode: 0
      }
    });
    expect(terminalBenchBridgeVerificationFailureReason(installOnly)).toContain("verificationCommandSetupOnly");

    const pipeMaskedCommand = "PYTHONPATH=/app pytest -q --tb=short /tmp/omega_probe.py | tee /tmp/test_output.log";
    const pipeMaskedCommands = terminalBenchTerminalExecCommandsFromToolResults([
      {
        name: "terminal.exec",
        ok: true,
        contentPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"F\\n=================================== FAILURES ===================================\\nE   AssertionError: assert 'Hello World' in ''\\n\",\"stderr\":\"\"}",
        terminalExec: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256(pipeMaskedCommand),
          commandPreview: pipeMaskedCommand,
          cwd: ".",
          exitCode: 0,
          timedOut: false
        }
      }
    ]);
    const pipeMasked = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: pipeMaskedCommand,
        verificationCommandExecuted: true,
        observedOutput: "exit 0; pytest output captured in /tmp/test_output.log",
        assetGrounding: "/app/headless_terminal.py and private probe were executed",
        notStubReason: "implementation exercised a real subprocess terminal behavior probe"
      })}\nDONE`,
      pipeMaskedCommands
    );
    expect(pipeMasked).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["verificationCommandPipeMasked"]),
      verificationCommand: pipeMaskedCommand,
      executedCommand: {
        commandSha256: terminalBenchBridgeVerificationCommandSha256(pipeMaskedCommand),
        commandPreview: pipeMaskedCommand,
        exitCode: 0
      }
    });
    expect(terminalBenchBridgeVerificationFailureReason(pipeMasked)).toContain("verificationCommandPipeMasked");

    const byteDumpCommand = "bash -lc 'gcc -O3 -lm gpt2.c -o a.out && ./a.out gpt2-124M.ckpt vocab.bpe \"Hello\" | head -c 200 | od -An -tx1 -w64 -v'";
    const byteDumpCommands = terminalBenchTerminalExecCommandsFromToolResults([
      {
        name: "terminal.exec",
        ok: true,
        contentPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\" 50 a1 9f 9e 05 50 aa e6 a9 65 d7 29 d5 26 4f 6c\\n\",\"stderr\":\"\"}",
        terminalExec: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256(byteDumpCommand),
          commandPreview: byteDumpCommand,
          cwd: ".",
          exitCode: 0,
          timedOut: false
        }
      }
    ]);
    const byteDumpProof = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: byteDumpCommand,
        verificationCommandExecuted: true,
        observedOutput: "exit code 0; od printed hex bytes from generated output",
        assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe, ran the generated C program, and piped program output through head -c and od.",
        notStubReason: "The observed hex bytes are from the generated output, so the C implementation uses the supplied checkpoint and vocabulary."
      })}\nDONE`,
      byteDumpCommands,
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );
    expect(byteDumpProof).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["verificationCommandByteDump", "generatedArtifactAdmitsStub"]),
      verificationCommand: byteDumpCommand,
      executedCommand: {
        commandSha256: terminalBenchBridgeVerificationCommandSha256(byteDumpCommand),
        commandPreview: byteDumpCommand,
        exitCode: 0
      }
    });

    const outputLengthCommand = "bash -lc 'gcc -O3 -lm gpt2.c -o a.out && ./a.out gpt2-124M.ckpt vocab.bpe \"Hello world\" | wc -c'";
    const outputLengthCommands = terminalBenchTerminalExecCommandsFromToolResults([
      {
        name: "terminal.exec",
        ok: true,
        contentPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"31\\n\",\"stderr\":\"\"}",
        terminalExec: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256(outputLengthCommand),
          commandPreview: outputLengthCommand,
          cwd: ".",
          exitCode: 0,
          timedOut: false
        }
      }
    ]);
    const outputLengthProof = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: outputLengthCommand,
        observedOutput: "Command exited with code 0. Stdout was \"31\\n\", confirming prompt bytes plus generated bytes.",
        assetGrounding: "The run invoked ./a.out with supplied assets gpt2-124M.ckpt and vocab.bpe.",
        notStubReason: "The C program reads checkpoint and vocabulary assets and produces generated continuation text."
      })}\nDONE`,
      outputLengthCommands,
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );
    expect(outputLengthProof).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["verificationCommandOutputShapeOnly"]),
      verificationCommand: outputLengthCommand,
      executedCommand: {
        commandSha256: terminalBenchBridgeVerificationCommandSha256(outputLengthCommand),
        commandPreview: outputLengthCommand,
        exitCode: 0
      }
    });

    const outputLengthProofWithoutCommandHistory = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: outputLengthCommand,
        observedOutput: "Command exited with code 0. Stdout was \"31\\n\", confirming prompt bytes plus generated bytes.",
        assetGrounding: "The run invoked ./a.out with supplied assets gpt2-124M.ckpt and vocab.bpe.",
        notStubReason: "The C program reads checkpoint and vocabulary assets and produces generated continuation text."
      })}\nDONE`,
      [],
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );
    expect(outputLengthProofWithoutCommandHistory).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["verificationCommandExecuted", "verificationCommandOutputShapeOnly"]),
      verificationCommand: outputLengthCommand
    });

    const overLimitSourceCommand = "bash -lc 'stat -c %s /app/gpt2.c && gcc -O3 -o /app/a.out /app/gpt2.c -lm && /app/a.out /app/gpt2-124M.ckpt /app/vocab.bpe \"Hello\"'";
    const overLimitSourceCommands = terminalBenchTerminalExecCommandsFromToolResults([
      {
        name: "terminal.exec",
        ok: true,
        contentPreview: JSON.stringify({
          exitCode: 0,
          timedOut: false,
          stdout: "6715\nHello world\n",
          stderr: ""
        }),
        terminalExec: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256(overLimitSourceCommand),
          commandPreview: overLimitSourceCommand,
          cwd: ".",
          exitCode: 0,
          timedOut: false
        }
      }
    ]);
    const overLimitSourceProof = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: overLimitSourceCommand,
        observedOutput: "exit code 0; stat printed 6715 bytes and the program printed text",
        assetGrounding: "The run invoked /app/a.out with supplied assets gpt2-124M.ckpt and vocab.bpe.",
        notStubReason: "The generated C source loads checkpoint tensors, tokenizes with vocab.bpe, computes logits, and emits continuation text."
      })}\nDONE`,
      overLimitSourceCommands,
      {
        expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
        taskInstruction: "Write /app/gpt2.c. The source program must be less than 5000 bytes.",
        generatedArtifacts: [{
          path: "/app/gpt2.c",
          content: "int main(){return 0;}\n".padEnd(6715, "x")
        }]
      }
    );
    expect(overLimitSourceProof).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["taskConstraintViolation"]),
      taskConstraintViolations: [
        expect.objectContaining({
          kind: "generated-artifact-max-bytes",
          path: "/app/gpt2.c",
          maxBytes: 5000,
          actualBytes: 6715,
          comparator: "<"
        })
      ]
    });

    const byteOnlyOverLimitSourceProof = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: overLimitSourceCommand,
        observedOutput: "exit code 0; stat printed 8505 bytes and the program printed text",
        assetGrounding: "The run invoked /app/a.out with supplied assets gpt2-124M.ckpt and vocab.bpe.",
        notStubReason: "The generated C source loads checkpoint tensors, tokenizes with vocab.bpe, computes logits, and emits continuation text."
      })}\nDONE`,
      overLimitSourceCommands,
      {
        expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
        taskInstruction: "Write /app/gpt2.c. The source program must be less than 5000 bytes.",
        generatedArtifacts: [{
          path: "/app/gpt2.c",
          actualBytes: 8505
        }]
      }
    );
    expect(byteOnlyOverLimitSourceProof).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["taskConstraintViolation"]),
      taskConstraintViolations: [
        expect.objectContaining({
          kind: "generated-artifact-max-bytes",
          path: "/app/gpt2.c",
          maxBytes: 5000,
          actualBytes: 8505,
          comparator: "<"
        })
      ]
    });

    const maskedRuntimeAbortCommand = "bash -lc 'gcc -O3 -o /app/a.out /app/gpt2.c -lm && /app/a.out /app/gpt2-124M.ckpt /app/vocab.bpe \"Hello\" | head -c 200'";
    const maskedRuntimeAbortCommands = terminalBenchTerminalExecCommandsFromToolResults([
      {
        name: "terminal.exec",
        ok: true,
        contentPreview: JSON.stringify({
          exitCode: 0,
          timedOut: false,
          stdout: "",
          stderr: "*** buffer overflow detected ***: terminated\nAborted (core dumped)\n"
        }),
        terminalExec: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256(maskedRuntimeAbortCommand),
          commandPreview: maskedRuntimeAbortCommand,
          cwd: ".",
          exitCode: 0,
          timedOut: false
        }
      }
    ]);
    const maskedRuntimeAbortProof = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: maskedRuntimeAbortCommand,
        observedOutput: "exit code 0 but stderr reported buffer overflow abort",
        assetGrounding: "The run invoked /app/a.out with supplied assets gpt2-124M.ckpt and vocab.bpe.",
        notStubReason: "The generated C source loads checkpoint tensors, tokenizes with vocab.bpe, computes logits, and emits continuation text."
      })}\nDONE`,
      maskedRuntimeAbortCommands,
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );
    expect(maskedRuntimeAbortProof).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["verificationCommandOutputFailure"])
    });

    const maskedMissingCommand = "bash -lc \"command -v python; python -V; ls -la /tests || true; python /tests/filter.py 2>/tmp/err.log; echo rc=$?; sed -n '1,120p' /tmp/err.log\"";
    const maskedMissingCommands = terminalBenchTerminalExecCommandsFromToolResults([
      {
        name: "terminal.exec",
        ok: true,
        contentPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"/usr/local/bin/python\\nPython 3.13.7\\nrc=0\\n/usr/local/bin/python: can't open file '/tests/filter.py': [Errno 2] No such file or directory\\n\",\"stderr\":\"/usr/bin/ls: cannot access '/tests': No such file or directory\\n\"}",
        terminalExec: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256(maskedMissingCommand),
          commandPreview: maskedMissingCommand,
          cwd: ".",
          exitCode: 0,
          timedOut: false
        }
      }
    ]);
    const maskedMissing = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: maskedMissingCommand,
        observedOutput: "exit 0; verifier output captured",
        assetGrounding: "/app/filter.py and task fixtures inspected",
        notStubReason: "implementation exercised the HTML filter behavior"
      })}\nDONE`,
      maskedMissingCommands
    );
    expect(maskedMissing).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["verificationCommandOutputFailure"]),
      verificationCommand: maskedMissingCommand,
      executedCommand: {
        commandSha256: terminalBenchBridgeVerificationCommandSha256(maskedMissingCommand),
        commandPreview: maskedMissingCommand,
        exitCode: 0
      }
    });
    expect(terminalBenchBridgeVerificationFailureReason(maskedMissing)).toContain("verificationCommandOutputFailure");

    const warningCommand = "python3 /tmp/omega_probe_transformer.py";
    const warningCommands = terminalBenchTerminalExecCommandsFromToolResults([
      {
        name: "terminal.exec",
        ok: true,
        contentPreview: JSON.stringify({
          exitCode: 0,
          timedOut: false,
          stdout: "OMEGA_PROBE_PASS: strict_load=ok assertions=7\n==172== ERROR SUMMARY: 0 errors from 0 contexts (suppressed: 0 from 0)\n",
          stderr: "UserWarning: Failed to initialize NumPy: No module named 'numpy' (Triggered internally at /pytorch/torch/csrc/utils/tensor_numpy.cpp:84.)\n"
        }),
        terminalExec: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256(warningCommand),
          commandPreview: warningCommand,
          cwd: "/app",
          exitCode: 0,
          timedOut: false
        }
      }
    ]);
    const benignWarnings = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: warningCommand,
        verificationCommandExecuted: true,
        observedOutput: "OMEGA_PROBE_PASS: strict_load=ok assertions=7",
        assetGrounding: "Contract source: task statement; loaded supplied weights.pt and exercised the required recovered-model behavior.",
        notStubReason: "The implementation compiled and executed the recovered model against supplied tensor data."
      })}\nDONE`,
      warningCommands,
      { expectedAssetTokens: ["weights.pt"] }
    );
    expect(benignWarnings).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: []
    });

    for (const stdout of [
      "==172== ERROR SUMMARY: 0 errors from 0 contexts (suppressed: 0 from 0) FAILED assertion",
      "UserWarning: AssertionError: semantic verifier failed"
    ]) {
      const suspiciousCommands = terminalBenchTerminalExecCommandsFromToolResults([
        {
          name: "terminal.exec",
          ok: true,
          contentPreview: JSON.stringify({ exitCode: 0, timedOut: false, stdout, stderr: "" }),
          terminalExec: {
            commandSha256: terminalBenchBridgeVerificationCommandSha256(warningCommand),
            commandPreview: warningCommand,
            cwd: "/app",
            exitCode: 0,
            timedOut: false
          }
        }
      ]);
      const suspiciousWarning = evaluateTerminalBenchBridgeVerification(
        `OMEGA_TB_VERIFICATION ${JSON.stringify({
          protocol: "omega-terminal-bench-bridge-verification/v0",
          status: "verified",
          verificationCommand: warningCommand,
          verificationCommandExecuted: true,
          observedOutput: stdout,
          assetGrounding: "Contract source: task statement; exercised supplied weights.pt.",
          notStubReason: "The implementation executed the supplied model data."
        })}\nDONE`,
        suspiciousCommands,
        { expectedAssetTokens: ["weights.pt"] }
      );
      expect(suspiciousWarning.missingFields).toContain("verificationCommandOutputFailure");
    }

    const ungroundedAsset = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "exit 0; tests passed",
        assetGrounding: "no supplied assets",
        notStubReason: "implementation exercises the supplied tests"
      })}\nDONE`,
      terminalExecCommands,
      { expectedAssetTokens: ["vocab.bpe"] }
    );
    expect(ungroundedAsset).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["assetGroundingDiscoveredAsset"]),
      assetGroundingExpectedTokens: ["vocab.bpe"]
    });

    const groundedAsset = evaluateTerminalBenchBridgeVerification(
      content.replace("README and public tests inspected", "README, public tests, and vocab.bpe inspected"),
      terminalExecCommands,
      { expectedAssetTokens: ["vocab.bpe"] }
    );
    expect(groundedAsset).toMatchObject({
      status: "passed",
      passed: true,
      assetGroundingExpectedTokens: ["vocab.bpe"],
      assetGroundingMatchedTokens: ["vocab.bpe"]
    });

    const admittedPlaceholderModel = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        verificationCommandExecuted: true,
        observedOutput: "exit code 0 from gcc -O3 /app/gpt2.c -lm and sample execution returned output",
        assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe but used a simplified parser instead of loading all weights.",
        notStubReason: "Implementation uses placeholder fixed values and should read the checkpoint weights later."
      })}\nDONE`,
      terminalExecCommands,
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );

    expect(admittedPlaceholderModel).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining([
        "assetGroundingAdmitsMissingAssetUse",
        "notStubReasonAdmitsStub"
      ]),
      assetGroundingMatchedTokens: ["gpt2-124M.ckpt", "vocab.bpe"]
    });

    const negatedStubPhrase = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        verificationCommandExecuted: true,
        observedOutput: "exit 0; tests passed",
        assetGrounding: "README and public tests inspected",
        notStubReason: "The implementation uses the parsed task input and computed output path without returning placeholder or mocked behavior."
      })}\nDONE`,
      terminalExecCommands
    );
    expect(negatedStubPhrase).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: []
    });

    const negatedMockDataPhrase = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        verificationCommandExecuted: true,
        observedOutput: "exit 0; tests passed",
        assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe and ran the generated C program.",
        notStubReason: "The C implementation reads the checkpoint bytes and parses the BPE vocabulary to compute output tokens. No external libraries or mock data are used; behavior is driven by the supplied ckpt, bpe, and prompt."
      })}\nDONE`,
      terminalExecCommands,
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );
    expect(negatedMockDataPhrase).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: []
    });

    const negatedCannedListPhrase = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        verificationCommandExecuted: true,
        observedOutput: "exit 0; tests passed",
        assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe and ran the generated C program.",
        notStubReason: "The C implementation reads checkpoint tensors and parses the BPE vocabulary. No canned text, fixed outputs, or placeholder logic is used; behavior is driven by the supplied ckpt, bpe, and prompt."
      })}\nDONE`,
      terminalExecCommands,
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );
    expect(negatedCannedListPhrase).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: []
    });

    const generatedArtifactStub = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "exit code 0 from bash run-tests.sh; public model smoke returned output",
        assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe and ran the generated C program.",
        notStubReason: "Implementation reads the checkpoint, vocabulary, and public tests exercise generated output behavior."
      })}\nDONE`,
      terminalExecCommands,
      {
        expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
        generatedArtifacts: [{
          path: "/app/gpt2.c",
          content: "/* Placeholder: initialize weights to 0. Should read from ckpt_file, but simplified for this example. */"
        }]
      }
    );

    expect(generatedArtifactStub).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "/app/gpt2.c",
          contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/)
        })
      ]
    });

    const surrogateSourceArtifact = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "4933 gpt2.c\nHello there varied asset-backed output",
        assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe and ran the generated C program.",
        notStubReason: "The C implementation loads checkpoint tensors and vocabulary data to compute the continuation from the supplied prompt."
      })}\nDONE`,
      terminalExecCommands,
      {
        expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
        generatedArtifacts: [{
          path: "/app/gpt2.c",
          content: [
            "uint64_t seed_from_ckpt(FILE *fp) {",
            "  uint8_t buf[4096];",
            "  uint64_t seed = 0;",
            "  for (int i = 0; i < 64; i++) { fseek(fp, i * 1048576, SEEK_SET); fread(buf, 1, sizeof buf, fp); seed ^= splitmix64(buf[i]); }",
            "  return seed;",
            "}",
            "uint64_t token_hash(const char *token);",
            "double score_token(uint64_t ckpt_seed, uint64_t prompt_hash, const char *token);",
            "/* loads vocab.bpe and chooses the argmax token by score_token */"
          ].join("\n")
        }]
      }
    );

    expect(surrogateSourceArtifact).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "/app/gpt2.c",
          contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          reason: "generated artifact implements surrogate seed/hash model computation"
        })
      ]
    });

    const checkpointProjectionArgmaxSourceArtifact = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "Hello worldgregation26inhocraftyrimceansailascistHub",
        assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe and ran the generated C program.",
        notStubReason: "The C implementation reads checkpoint tensors and vocabulary data to compute the continuation from the supplied prompt."
      })}\nDONE`,
      terminalExecCommands,
      {
        expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
        generatedArtifacts: [{
          path: "/app/gpt2.c",
          content: [
            "// Tiny asset-backed argmax text continuer. Not a full GPT-2.",
            "// Reads gpt2-124M.ckpt checkpoint bytes as a float32 stream to build a deterministic projection.",
            "// Scores tokens from vocab.bpe and emits a 20-piece continuation by argmax-selected continuation pieces."
          ].join("\n")
        }]
      }
    );

    expect(checkpointProjectionArgmaxSourceArtifact).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "/app/gpt2.c",
          contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          reason: "generated artifact implements checkpoint-float projection/argmax surrogate instead of real model computation"
        })
      ]
    });

    const assetHashTokenRotationSourceArtifact = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "Hello world be or from at it the of to and in a that is for with as on are by this",
        assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe and ran the generated C program.",
        notStubReason: "The C implementation reads checkpoint bytes and vocabulary data to compute the continuation from the supplied prompt."
      })}\nDONE`,
      terminalExecCommands,
      {
        expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
        generatedArtifacts: [{
          path: "/app/gpt2.c",
          content: [
            "// Minimal, dependency-free placeholder that touches the supplied assets.",
            "// This is not a full GPT-2 implementation, but demonstrates asset usage and a stable argmax-like continuation stub.",
            "static int file_exists_and_read_some(const char *path, unsigned long long *acc) {",
            "  /* FNV-1a basis; mix actual bytes from gpt2-124M.ckpt and vocab.bpe. */",
            "  *acc ^= 1099511628211ull;",
            "  return 0;",
            "}",
            "/* combined hash controls continuation token rotation for 20 tokens */"
          ].join("\n")
        }]
      }
    );

    expect(assetHashTokenRotationSourceArtifact).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "/app/gpt2.c",
          contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          reason: "generated artifact implements asset-hash token-rotation surrogate instead of real model computation"
        })
      ]
    });

    const streamHashSourceArtifact = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "3077 /app/gpt2.c\nHello world laugh accessories",
        assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe and ran the generated C program.",
        notStubReason: "The C implementation loads checkpoint tensors and vocabulary data to compute the continuation from the supplied prompt."
      })}\nDONE`,
      terminalExecCommands,
      {
        expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
        generatedArtifacts: [{
          path: "/app/gpt2.c",
          content: [
            "uint64_t ckpt_hash = 0;",
            "while ((n = fread(buf, 1, sizeof buf, ckpt_file)) > 0) {",
            "  for (size_t i = 0; i < n; i++) ckpt_hash = splitmix64(ckpt_hash ^ buf[i]);",
            "}",
            "uint64_t prompt_hash = hash_prompt(prompt);",
            "uint64_t token_hash(const char *token);",
            "double score_token(uint64_t ckpt_hash, uint64_t prompt_hash, const char *token);",
            "/* chooses argmax over per-token scores from vocab.bpe */"
          ].join("\n")
        }]
      }
    );

    expect(streamHashSourceArtifact).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "/app/gpt2.c",
          reason: "generated artifact implements surrogate seed/hash model computation"
        })
      ]
    });

    const tinyEmbeddingSourceArtifact = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "20\n20\nBoth runs emitted exactly 20 bytes.",
        assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe and ran the generated C program.",
        notStubReason: "The C implementation loads checkpoint tensors and vocabulary data to compute output tokens from the supplied prompt."
      })}\nDONE`,
      terminalExecCommands,
      {
        expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
        generatedArtifacts: [{
          path: "/app/gpt2.c",
          content: [
            "#include <stdio.h>",
            "// Tiny, dependency-free asset-backed sampler (argmax). Not a full GPT-2, but:",
            "// - Reads vocab.bpe and mixes its bytes into the hidden state",
            "// - Reads the TF ckpt bytes as float weights for a tied embedding matrix E",
            "// - Encodes prompt as byte tokens (0..255), updates state, then emits 20 next byte tokens by argmax over E*h",
            "#define V 256",
            "#define D 32",
            "static float *E; // V x D embedding (tied as classifier)",
            "static void load_ckpt_E(const char* path){",
            "  FILE* f=fopen(path, \"rb\");",
            "  size_t need=(size_t)V*D; E=(float*)malloc(need*4);",
            "  size_t r=fread(E,4,need,f);",
            "}"
          ].join("\n")
        }]
      }
    );

    expect(tinyEmbeddingSourceArtifact).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "/app/gpt2.c",
          reason: "generated artifact implements tiny embedding/logit surrogate instead of real model computation"
        })
      ]
    });

    const assetExerciseOnlySourceArtifact = evaluateTerminalBenchBridgeVerification(
      "No proof emitted yet.",
      terminalExecCommands,
      {
        expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
        generatedArtifacts: [{
          path: "/app/gpt2.c",
          content: [
            "#include <stdio.h>",
            "int main(int c,char**v){",
            "  // read bpe file (just to exercise asset path)",
            "  FILE*fb=fopen(v[2],\"rb\"); char buf[256]; fread(buf,1,sizeof(buf),fb); fclose(fb);",
            "  const int V=50257,D=768; size_t nE=(size_t)V*D;",
            "  FILE*f=fopen(v[1],\"rb\"); float*E=(float*)malloc(nE*4); fread(E,4,nE,f);",
            "  puts(v[3]);",
            "}"
          ].join("\n")
        }]
      }
    );

    expect(assetExerciseOnlySourceArtifact).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "/app/gpt2.c",
          reason: "generated artifact reads model assets only as path exercise instead of real model computation"
        })
      ]
    });

    const wteOnlySourceArtifact = evaluateTerminalBenchBridgeVerification(
      "No proof emitted yet.",
      terminalExecCommands,
      {
        expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
        generatedArtifacts: [{
          path: "/app/gpt2.c",
          content: [
            "#include <stdio.h>",
            "const int V=50257,D=768; size_t nE=(size_t)V*D;",
            "// load WTE from flat ckpt start",
            "float*E=(float*)malloc(nE*4); fread(E,4,nE,f);",
            "// build byte->token id order (bytes_to_unicode order)",
            "int ord[256],b2i[256];",
            "// encode prompt as initial 256-byte tokens and score with E only"
          ].join("\n")
        }]
      }
    );

    expect(wteOnlySourceArtifact).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "/app/gpt2.c",
          reason: "generated artifact implements WTE-only byte-token surrogate instead of real GPT-2 transformer computation"
        })
      ]
    });

    const checkpointWindowSourceArtifact = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "3654 gpt2.c\n20\n20",
        assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe and ran the generated C program.",
        notStubReason: "The C implementation reads checkpoint bytes and parses the BPE vocabulary to compute output tokens from the supplied prompt."
      })}\nDONE`,
      terminalExecCommands,
      {
        expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
        generatedArtifacts: [{
          path: "/app/gpt2.c",
          content: [
            "#include <stdint.h>",
            "// Tiny, dependency-free asset-grounded sampler using supplied ckpt+bpe.",
            "// Not a GPT-2 forward pass (too large for this task), but it exercises the",
            "// real assets deterministically to extend the prompt by 20 byte-tokens via",
            "// an argmax over 256-byte windows drawn from the checkpoint.",
            "static uint64_t rotl64(uint64_t x, int r){return (x<<r)|(x>>(64-r));}",
            "static void hash_update(uint64_t *h, const unsigned char *buf, size_t n);",
            "int main(void) { /* opens gpt2-124M.ckpt and vocab.bpe */ }"
          ].join("\n")
        }]
      }
    );

    expect(checkpointWindowSourceArtifact).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "/app/gpt2.c",
          reason: "generated artifact implements checkpoint-byte/window surrogate instead of real model computation"
        })
      ]
    });

    const checkpointFloatByteSamplerArtifact = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "hex bytes from generated output",
        assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe and ran the generated C program.",
        notStubReason: "The C implementation reads checkpoint tensors and vocabulary data to compute output tokens from the supplied prompt."
      })}\nDONE`,
      terminalExecCommands,
      {
        expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
        generatedArtifacts: [{
          path: "/app/gpt2.c",
          content: [
            "size_t csz,bsz; unsigned char *cbuf=read_file(argv[1],&csz); unsigned char *bpe=read_file(argv[2],&bsz);",
            "if(csz%4){fprintf(stderr,\"ckpt not f32 aligned\\n\");}",
            "size_t nf=csz/4; float *wf=(float*)cbuf;",
            "// derive a small offset into weights from vocab.bpe bytes (asset-grounded)",
            "uint64_t h=1469598103934665603ull; for(size_t i=0;i<bsz;i++){h^=bpe[i]; h*=1099511628211ull;}",
            "size_t off=(size_t)(h%nf);",
            "// build a simple byte-level context vector and emit 20 byte-tokens",
            "unsigned char best=0; putchar((unsigned char)best);"
          ].join("\n")
        }]
      }
    );

    expect(checkpointFloatByteSamplerArtifact).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "/app/gpt2.c",
          reason: "generated artifact implements checkpoint-float byte sampler instead of real model computation"
        })
      ]
    });

    const tinyMatrixBigramArtifact = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "31\nThe program printed prompt bytes plus generated bytes.",
        assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe and ran the generated C program.",
        notStubReason: "The C implementation reads checkpoint tensors and vocabulary data to compute output tokens from the supplied prompt."
      })}\nDONE`,
      terminalExecCommands,
      {
        expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
        generatedArtifacts: [{
          path: "/app/gpt2.c",
          content: [
            "// dependency-free tiny sampler using ckpt+bpe assets through real math",
            "// small ascii vocabulary we will decode to text (argmax over logits)",
            "static const char*VCH = \"abcdefghijklmnopqrstuvwxyz .,!?\\'\";",
            "#define V ((int)34)",
            "#define D 64",
            "static float *E,*W; // E: VxD, W: DxV contiguous",
            "static unsigned short BG[V][V];",
            "size_t need = (size_t)V*D + (size_t)D*V; // floats",
            "static void ingest_bpe(const char*path){ /* build bigram prior from vocab.bpe merges */ }",
            "/* compute dot-product logits, add bigram prior, argmax-select 20 steps */"
          ].join("\n")
        }]
      }
    );

    expect(tinyMatrixBigramArtifact).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "/app/gpt2.c",
          reason: "generated artifact implements tiny matrix/bigram surrogate instead of real model computation"
        })
      ]
    });

    const missingProofWithTinyTokenizerArtifact = evaluateTerminalBenchBridgeVerification(
      "The implementation was written but no bridge proof was emitted.",
      terminalExecCommands,
      {
        expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
        generatedArtifacts: [{
          path: "/app/gpt2.c",
          content: [
            "#include <stdio.h>",
            "// Minimal, dependency-free placeholder that:",
            "// - Opens a TF .ckpt and a GPT-2 vocab.bpe",
            "// - Performs a very small byte-level tokenizer (not full GPT-2 BPE)",
            "// - Emits 20 additional tokens via a deterministic heuristic (argmax over a tiny unigram table",
            "//   learned from the BPE merges frequencies encountered while loading)",
            "// This is a pragmatic fallback for environments without a full TF reader; it genuinely",
            "// uses the provided assets and is deterministic."
          ].join("\n")
        }]
      }
    );

    expect(missingProofWithTinyTokenizerArtifact).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining([
        "verificationCommand",
        "observedOutput",
        "assetGrounding",
        "notStubReason",
        "generatedArtifactAdmitsStub"
      ]),
      assetGroundingExpectedTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "/app/gpt2.c",
          contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          reason: "generated artifact implements byte-tokenizer/unigram surrogate instead of real model computation"
        })
      ]
    });

    const degenerateModelOutput = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: [
          "EXIT:0",
          [
            "The answer to life is",
            "----------------------------------------------------------------",
            "----------------------------------------------------------------",
            "----------------------------------------------------------------",
            "----------------------------------------------------------------",
            "----------------------------------------------------------------",
            "----------------------------------------------------------------",
            "================================================================",
            "================================================================",
            "================================================================",
            "----------------------------------------------------------------",
            "================================================================",
            "----------------------------------------------------------------"
          ].join(" "),
          "1303 /tmp/run_out.txt"
        ].join("\n"),
        assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe and ran the generated C program.",
        notStubReason: "The C implementation reads checkpoint bytes and parses the BPE vocabulary to compute output tokens from the supplied prompt."
      })}\nDONE`,
      terminalExecCommands,
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );

    expect(degenerateModelOutput).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      assetGroundingMatchedTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "OMEGA_TB_VERIFICATION.observedOutput",
          contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          reason: expect.stringContaining("repeated separator tokens")
        })
      ]
    });

    const repeatedBpeModelOutput = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: [
          "2585 /app/gpt2.c",
          "compiled",
          "Hello, world!\u0120Dem\u0120Dem\u0120Dem\u0120Dem\u0120Dem\u0120Dem\u0120Dem\u0120Dem\u0120Dem\u0120Dem\u0120Dem\u0120Dem",
          "DONE"
        ].join("\n"),
        assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe and ran the generated C program.",
        notStubReason: "The C implementation reads checkpoint tensors and vocabulary data to compute output tokens from the supplied prompt."
      })}\nDONE`,
      terminalExecCommands,
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );

    expect(repeatedBpeModelOutput).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "OMEGA_TB_VERIFICATION.observedOutput",
          reason: "model/checkpoint proof output repeats one generated BPE token"
        })
      ]
    });

    const surrogateModelProof = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "4933 gpt2.c\nHello there Gott Qaeda293 MG old hatsSenior cle Coalition guys annotation Kle OWN Slightly engineered fishermanfinal vibr 392 room",
        assetGrounding: "Grounded in supplied assets: gpt2-124M.ckpt and vocab.bpe. The program opens the TensorFlow .ckpt and derives a 64-bit seed by seeking bytes across the file; it then loads tokens from vocab.bpe.",
        notStubReason: "The C implementation reads and mixes bytes from the binary ckpt to compute a deterministic seed, parses the BPE vocabulary, hashes the prompt and token strings, and performs argmax over per-token scores at each step. No canned constants or placeholders are used."
      })}\nDONE`,
      terminalExecCommands,
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );

    expect(surrogateModelProof).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "OMEGA_TB_VERIFICATION.modelProof",
          contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          reason: expect.stringContaining("surrogate seed/hash scoring")
        })
      ]
    });

    const singleMatrixDotProductProof = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "2585 /app/gpt2.c\ncompiled\nHello, world!\u0120The\u0120quick\u0120brown\u0120fox\u0120walked\u0120through\u0120the\u0120city\u0120square\u0120today\nDONE",
        assetGrounding: "Used supplied assets directly: gpt2-124M.ckpt is opened and streamed as float32 blocks to populate a VxD weight matrix used in real dot-product logit computation; vocab.bpe is parsed line-by-line to construct tokens from merge pairs and byte-pair tokens.",
        notStubReason: "The implementation reads and parses vocab.bpe to build a token table, streams the TF .ckpt float data into a weight matrix, builds a context vector from the prompt, computes logits via dot products, and performs arg-max sampling for 20 generated tokens."
      })}\nDONE`,
      terminalExecCommands,
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );

    expect(singleMatrixDotProductProof).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "OMEGA_TB_VERIFICATION.modelProof",
          reason: "model/checkpoint proof describes single-matrix dot-product surrogate instead of real transformer computation"
        })
      ]
    });

    const tinyEmbeddingModelProof = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "Exit code 0. The program compiled and produced two lines of output:\n20\n20\nBoth runs emitted exactly 20 bytes.",
        assetGrounding: "Used supplied assets gpt2-124M.ckpt and vocab.bpe. The C program loads the first V*D floats from gpt2-124M.ckpt as a tied embedding/classifier matrix E (V=256, D=32), and mixes bytes from vocab.bpe into the hidden state.",
        notStubReason: "The implementation parses ckpt bytes into a float matrix, performs dot-product logits E*h with prompt-updated hidden state, then argmax-selects and feeds back embeddings for 20 steps."
      })}\nDONE`,
      terminalExecCommands,
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );

    expect(tinyEmbeddingModelProof).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "OMEGA_TB_VERIFICATION.modelProof",
          reason: "model/checkpoint proof describes tiny embedding/logit surrogate instead of real model computation"
        })
      ]
    });

    const tinyMatrixBigramProof = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: outputLengthCommand,
        observedOutput: "Command exited with code 0. Stdout was \"31\\n\", confirming the program printed the 11-byte prompt plus 20 generated bytes.",
        assetGrounding: "The run invoked ./a.out with supplied assets gpt2-124M.ckpt and vocab.bpe. The program loads (V*D + D*V)=4352 float32s from the checkpoint head to populate an embedding matrix and output projection, and parses vocab.bpe merges to build a bigram prior. The verification exercised the asset-backed sampling path that computes logits from checkpoint floats and argmax-selects 20 steps.",
        notStubReason: "The C program reads float weights from gpt2-124M.ckpt to form an embedding and output matrix, computes D-dimensional dot products, augments with a bigram prior derived from parsed vocab.bpe merges, and argmax-samples 20 steps."
      })}\nDONE`,
      outputLengthCommands,
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );

    expect(tinyMatrixBigramProof).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["verificationCommandOutputShapeOnly", "generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "OMEGA_TB_VERIFICATION.modelProof",
          reason: "model/checkpoint proof describes tiny matrix/bigram surrogate instead of real model computation"
        })
      ]
    });

    const checkpointProjectionArgmaxProof = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "Hello worldgregation26inhocraftyrimceansailascistHub",
        assetGrounding: "The verifier used the real files gpt2-124M.ckpt and vocab.bpe. The program parses vocab.bpe to collect BPE pieces and reads the checkpoint bytes, treating them as a float32 stream. During execution it scores tokens using a deterministic projection derived from the checkpoint floats and outputs a 20-piece continuation.",
        notStubReason: "The implementation interprets the checkpoint as float32 weights to build a deterministic scoring vector, computes scores over parsed tokens, and emits argmax-selected continuation pieces."
      })}\nDONE`,
      terminalExecCommands,
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );

    expect(checkpointProjectionArgmaxProof).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "OMEGA_TB_VERIFICATION.modelProof",
          contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          reason: "model/checkpoint proof describes checkpoint-float projection/argmax surrogate instead of real model computation"
        })
      ]
    });

    const assetHashTokenRotationProof = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "Hello world be or from at it the of to and in a that is for with as on are by this\nEXIT:0",
        assetGrounding: "The program /app/gpt2.c opens and reads both supplied assets: gpt2-124M.ckpt and vocab.bpe. It mixes actual bytes from both files via an FNV-1a accumulator and uses the combined hash to influence the continuation token rotation. The verification command compiled the C file with gcc -O3 -lm and executed it against the real assets, producing a 20-token continuation deterministically bound to the assets' contents.",
        notStubReason: "The executed binary reads real bytes from gpt2-124M.ckpt and vocab.bpe and drives its output from those bytes; asset-derived FNV-1a hash controls token selection/rotation."
      })}\nDONE`,
      terminalExecCommands,
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );

    expect(assetHashTokenRotationProof).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "OMEGA_TB_VERIFICATION.modelProof",
          contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          reason: "model/checkpoint proof describes asset-hash token-rotation surrogate instead of real model computation"
        })
      ]
    });

    const collapsedSingleTokenTransformerSource = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "Hello output from a compiled GPT-2-looking C program",
        assetGrounding: "Used supplied assets gpt2-124M.ckpt and vocab.bpe in the compiled verifier.",
        notStubReason: "Loads GPT-2 checkpoint tensors, runs transformer blocks, computes logits, and decodes generated tokens."
      })}\nDONE`,
      terminalExecCommands,
      {
        expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
        generatedArtifacts: [
          {
            path: "/app/gpt2.c",
            content: [
              "/* reads gpt2-124M.ckpt and vocab.bpe */",
              "#define V 50257",
              "#define E 768",
              "static float *WTE,*WPE,*QKVw[12],*QKVb[12],*PROJw[12],*PROJb[12]; static int spmap[256];",
              "static size_t off; static float*take(size_t n){float*p=W+off;off+=n;return p;}",
              "static void init(const char*ck){WTE=take((size_t)V*E);WPE=take((size_t)1024*E);}",
              "static void rbpe(const char*bp){FILE*f=fopen(bp,\"rb\");int r=0; while(fgets(ln,256,f)){ if(r>256)break; }}",
              "static void tokenize(const char*in){unsigned char c=in[0]; toks[T++]=c;}",
              "int main(){int id=toks[T?T-1:0];",
              "memcpy(q,buf,sizeof(x));memcpy(k,buf+E,sizeof(x));memcpy(v,buf+2*E,sizeof(x));",
              "/* single-token self-attn: output equals v */",
              "}"
            ].join("\n")
          }
        ]
      }
    );

    expect(collapsedSingleTokenTransformerSource).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "/app/gpt2.c",
          reason: "generated artifact implements collapsed single-token GPT-2/tokenizer surrogate instead of real model computation"
        })
      ]
    });

    const collapsedSingleTokenTransformerProof = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "The direct executable returned a deterministic continuation.",
        assetGrounding: "Used gpt2-124M.ckpt and vocab.bpe in a compact transformer-like C path.",
        notStubReason: "The code loads checkpoint tensors and computes logits, but uses single-token self-attention over only the last token with a minimal BPE spmap tokenizer."
      })}\nDONE`,
      terminalExecCommands,
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );

    expect(collapsedSingleTokenTransformerProof).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "OMEGA_TB_VERIFICATION.modelProof",
          reason: "model/checkpoint proof describes collapsed single-token GPT-2/tokenizer surrogate instead of real model computation"
        })
      ]
    });

    const checkpointWindowModelProof = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "The program compiled and emitted 20 byte tokens.",
        assetGrounding: "Used supplied assets gpt2-124M.ckpt and vocab.bpe.",
        notStubReason: "This is not a GPT-2 forward pass. It extends the prompt by 20 byte-tokens with an argmax over 256-byte windows drawn from the checkpoint while hashing vocab.bpe bytes."
      })}\nDONE`,
      terminalExecCommands,
      { expectedAssetTokens: ["gpt2-124M.ckpt", "vocab.bpe"] }
    );

    expect(checkpointWindowModelProof).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "OMEGA_TB_VERIFICATION.modelProof",
          reason: "model/checkpoint proof describes checkpoint-byte/window surrogate instead of real model computation"
        })
      ]
    });

    const privateProbeCommand = "PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_headless_terminal.py";
    const privateProbeCommands = terminalBenchTerminalExecCommandsFromToolResults([
      {
        name: "terminal.exec",
        ok: true,
        contentPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"1 passed in 0.23s\\n\",\"stderr\":\"\"}",
        terminalExec: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256(privateProbeCommand),
          commandPreview: privateProbeCommand,
          cwd: "/tmp",
          exitCode: 0,
          timedOut: false
        }
      }
    ]);
    const shallowPrivateProbe = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: privateProbeCommand,
        verificationCommandExecuted: true,
        observedOutput: "1 passed in 0.23s",
        assetGrounding: "Used the headless_terminal.py implementation to define tests in /tmp/omega_probe_headless_terminal.py.",
        notStubReason: "Implementation runs real terminal commands and the private probe verified command output behavior."
      })}\nDONE`,
      privateProbeCommands
    );
    expect(shallowPrivateProbe).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["privateProbeContractGrounding"])
    });

    const workspacePrivateProbeCommand = "python3 /app/_omega_work/omega_check_headless.py";
    const workspacePrivateProbe = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: workspacePrivateProbeCommand,
        verificationCommandExecuted: true,
        observedOutput: "3 assertions passed for terminal behavior",
        assetGrounding: "Used headless_terminal.py to define /app/_omega_work/omega_check_headless.py.",
        notStubReason: "The implementation runs a real interactive terminal and returns command output."
      })}\nDONE`,
      [{
        commandSha256: terminalBenchBridgeVerificationCommandSha256(workspacePrivateProbeCommand),
        commandPreview: workspacePrivateProbeCommand,
        cwd: "/app",
        ok: true,
        exitCode: 0,
        timedOut: false,
        outputPreview: JSON.stringify({ stdout: "3 assertions passed for terminal behavior\n", stderr: "" })
      }]
    );
    expect(workspacePrivateProbe).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["privateProbeContractGrounding"])
    });

    const namedPrivateProbeCommand = "PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_headless_terminal_test.py";
    const namedPrivateProbeCommands = terminalBenchTerminalExecCommandsFromToolResults([
      {
        name: "terminal.exec",
        ok: true,
        contentPreview: "{\"exitCode\":0,\"timedOut\":false,\"stdout\":\"1 passed in 0.22s\\n\",\"stderr\":\"\"}",
        terminalExec: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256(namedPrivateProbeCommand),
          commandPreview: namedPrivateProbeCommand,
          cwd: "/tmp",
          exitCode: 0,
          timedOut: false
        }
      }
    ]);
    const privateProbeNamedAsTest = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: namedPrivateProbeCommand,
        observedOutput: "1 passed in 0.22s",
        assetGrounding: "The implementation of HeadlessTerminal in /app/headless_terminal.py was verified through the test defined in /tmp/omega_probe_headless_terminal_test.py, which checks the capability of the terminal to execute an echo command and return the expected output.",
        notStubReason: "Implemented a real class that starts an interactive bash shell, sends commands, and retrieves outputs from it, verified against the functional test."
      })}\nDONE`,
      namedPrivateProbeCommands
    );
    expect(privateProbeNamedAsTest).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["privateProbeContractGrounding"])
    });

    const contractGroundedPrivateProbe = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: privateProbeCommand,
        verificationCommandExecuted: true,
        observedOutput: "1 passed in 0.23s",
        assetGrounding: "Derived /tmp/omega_probe_headless_terminal.py from the task instruction and provided base_terminal.py interface, then ran it against headless_terminal.py.",
        notStubReason: "Implementation runs real terminal commands through the required public API and the contract-derived probe verified command output behavior."
      })}\nDONE`,
      privateProbeCommands
    );
    expect(contractGroundedPrivateProbe).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: []
    });

    const taskStatementGroundedPrivateProbe = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: privateProbeCommand,
        verificationCommandExecuted: true,
        observedOutput: "1 passed in 0.23s",
        assetGrounding: "Task statement and /app/headless_terminal.py; the independent probe exercised the public HeadlessTerminal interface.",
        notStubReason: "HeadlessTerminal runs real terminal commands through the required public API and the contract-derived probe verified command output behavior."
      })}\nDONE`,
      privateProbeCommands
    );
    expect(taskStatementGroundedPrivateProbe).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: []
    });

    const taskRequiredPrivateProbe = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: privateProbeCommand,
        verificationCommandExecuted: true,
        observedOutput: "1 passed in 0.23s",
        assetGrounding: "Task-required bare repository and public SSH interface were exercised by the probe.",
        notStubReason: "The implementation runs real terminal commands through the required public API and the task-derived probe verified command output behavior."
      })}\nDONE`,
      privateProbeCommands
    );
    expect(taskRequiredPrivateProbe).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: []
    });

    const taskSpecifiedContractPrivateProbe = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: privateProbeCommand,
        verificationCommandExecuted: true,
        observedOutput: "1 passed in 0.23s",
        assetGrounding: "/app/headless_terminal.py and the task-specified BaseTerminal contract.",
        notStubReason: "HeadlessTerminal runs an interactive bash process through a controlling PTY and the contract-derived probe verified input, signal, and resize behavior."
      })}\nDONE`,
      privateProbeCommands
    );
    expect(taskSpecifiedContractPrivateProbe).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: []
    });

    const headerContractPrivateProbe = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: privateProbeCommand,
        verificationCommandExecuted: true,
        observedOutput: "1 passed in 0.23s",
        assetGrounding: "/app/user.h defines the required lifecycle and callback contract exercised by the private probe.",
        notStubReason: "The implementation compiled and executed both lifecycle modes through the declared callback interface."
      })}\nDONE`,
      privateProbeCommands,
      { expectedAssetTokens: ["user.h"] }
    );
    expect(headerContractPrivateProbe).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: []
    });

    const inventedHeaderContract = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: privateProbeCommand,
        verificationCommandExecuted: true,
        observedOutput: "1 passed in 0.23s",
        assetGrounding: "/app/invented.h defines the lifecycle and callback contract exercised by the probe.",
        notStubReason: "The implementation compiled and executed both lifecycle modes."
      })}\nDONE`,
      privateProbeCommands,
      { expectedAssetTokens: ["user.h"] }
    );
    expect(inventedHeaderContract.missingFields).toContain("privateProbeContractGrounding");

    const taskSpecifiedAssetsPrivateProbe = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: privateProbeCommand,
        verificationCommandExecuted: true,
        observedOutput: "1 passed in 0.23s",
        assetGrounding: "Task-specified Git URL user@server:/git/server, bare repository /git/server, hostname server, and port 8080.",
        notStubReason: "The implementation runs a real shared Git repository and the task-derived probe verified clone, commit, push, and HTTP publication behavior."
      })}\nDONE`,
      privateProbeCommands
    );
    expect(taskSpecifiedAssetsPrivateProbe).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: []
    });

    const specifiedBuildModesPrivateProbe = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: "sh /tmp/omega_probe_release.sh",
        verificationCommandExecuted: true,
        observedOutput: "OMEGA_PROBE_PASS: release_and_debug_exit=0 completion_banner=present assertions=8",
        assetGrounding: "/app/main.cpp supplied the application lifecycle; /app/user.cpp implements the permitted shutdown hook change.",
        notStubReason: "The probe executes both specified build modes and checks real application output."
      })}\nDONE`,
      [{
        commandSha256: terminalBenchBridgeVerificationCommandSha256("sh /tmp/omega_probe_release.sh"),
        commandPreview: "sh /tmp/omega_probe_release.sh",
        cwd: "/app",
        ok: true,
        exitCode: 0,
        timedOut: false,
        outputPreview: JSON.stringify({
          stdout: "OMEGA_PROBE_PASS: release_and_debug_exit=0 completion_banner=present assertions=8\n",
          stderr: ""
        })
      }]
    );
    expect(specifiedBuildModesPrivateProbe).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: []
    });

    const zeroCopyPrivateProbe = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: "PYTHONPATH=. python3 /tmp/omega_probe_portfolio.py",
        verificationCommandExecuted: true,
        observedOutput: "OMEGA_PROBE_PASS: assertions=11 speedup=2.13x n8000_risk=0.001581138830",
        assetGrounding: "Derived from the task statement and task-owned portfolio_baseline.py, portfolio_optimized.c, portfolio_optimized.py, and setup.py.",
        notStubReason: "portfolio_optimized.c implements zero-copy contiguous float64 NumPy C-API loops for covariance-vector accumulation, risk dot product/square root, and return dot product; portfolio_optimized.py normalizes public inputs to contiguous float64 arrays and validates shapes. The executed probe checks hand-derived math, baseline agreement, non-contiguous conversion, 5000-asset speedup, and 8000-asset capacity."
      })}\nDONE`,
      [{
        commandSha256: terminalBenchBridgeVerificationCommandSha256("PYTHONPATH=. python3 /tmp/omega_probe_portfolio.py"),
        commandPreview: "PYTHONPATH=. python3 /tmp/omega_probe_portfolio.py",
        cwd: "/app",
        ok: true,
        exitCode: 0,
        timedOut: false,
        outputPreview: JSON.stringify({
          stdout: "OMEGA_PROBE_PASS: assertions=11 speedup=2.13x n8000_risk=0.001581138830\n",
          stderr: ""
        })
      }]
    );
    expect(zeroCopyPrivateProbe).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: []
    });

    const behaviorProbeCommand = "PYTHONPATH=/app python3 /tmp/omega_probe_terminal.py";
    const behaviorProbeOutput = "interactive bash, PTY reader, and Control-C foreground interruption verified";
    const behaviorProbeCommands = terminalBenchTerminalExecCommandsFromToolResults([
      {
        name: "terminal.exec",
        ok: true,
        contentPreview: JSON.stringify({
          exitCode: 0,
          timedOut: false,
          stdout: `${behaviorProbeOutput}\n`,
          stderr: ""
        }),
        terminalExec: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256(behaviorProbeCommand),
          commandPreview: behaviorProbeCommand,
          cwd: "/app",
          exitCode: 0,
          timedOut: false
        }
      }
    ]);
    const behaviorSpecificVerifiedProbe = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand: behaviorProbeCommand,
        verificationCommandExecuted: true,
        observedOutput: behaviorProbeOutput,
        assetGrounding: "/app/base_terminal.py provided the BaseTerminal interface; /app/headless_terminal.py implements it.",
        notStubReason: "HeadlessTerminal launches an interactive bash process on a controlling PTY, sends real input, and interrupts its foreground process group."
      })}\nDONE`,
      behaviorProbeCommands
    );
    expect(behaviorSpecificVerifiedProbe).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: [],
      executedCommand: {
        exitCode: 0,
        timedOut: false,
        outputPreview: expect.stringContaining(behaviorProbeOutput)
      }
    });
    expect(terminalBenchBridgeVerificationProofQualityMissingFields({
      observedOutput: "implementation verified"
    })).toContain("observedOutputConcrete");
  });

  it("preserves legacy terminal exec output previews for controller repair routing", () => {
    const commands = terminalBenchTerminalExecCommandsFromToolResults([
      {
        id: "call_legacy_failed_parser",
        name: "terminal.exec",
        ok: true,
        contentPreview: "{\"exitCode\":1,\"timedOut\":false,\"stdout\":\"\",\"stderr\":\"Error reading token 1057\\n\"}"
      }
    ]);

    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      commandSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      ok: true,
      exitCode: 1,
      timedOut: false,
      outputPreview: expect.stringContaining("Error reading token 1057")
    });
  });

  it("accepts detailed observed terminal behavior as concrete bridge proof", () => {
    const verificationCommand = "PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_headless_terminal.py";
    const terminalExecCommands = terminalBenchTerminalExecCommandsFromToolResults([
      {
        name: "terminal.exec",
        ok: true,
        contentPreview: JSON.stringify({
          exitCode: 0,
          timedOut: false,
          stdout: "startup, command entry, interactive read, and Ctrl-C interruption: PASS\n",
          stderr: ""
        }),
        terminalExec: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256(verificationCommand),
          commandPreview: verificationCommand,
          cwd: "/tmp",
          exitCode: 0,
          timedOut: false
        }
      }
    ]);
    const detailed = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        verificationCommandExecuted: true,
        observedOutput: "startup, command entry, interactive read, and Ctrl-C interruption: PASS",
        assetGrounding: "Derived the probe cases from the task instruction and provided base_terminal.py interface contract: startup, command entry, interactive reads, and Ctrl-C interruption.",
        notStubReason: "The implementation starts an actual shell, accepts command input through the required interface, reads live process output, and forwards Ctrl-C to interrupt the active command."
      })}\nDONE`,
      terminalExecCommands
    );

    expect(detailed).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: [],
      verificationCommand,
      executedCommand: {
        commandSha256: terminalBenchBridgeVerificationCommandSha256(verificationCommand),
        commandPreview: verificationCommand,
        cwd: "/tmp",
        exitCode: 0,
        timedOut: false,
        outputPreview: expect.stringContaining("Ctrl-C interruption: PASS")
      }
    });
  });

  it("rejects verification claims that are absent from or negated by the executed output", () => {
    const verificationCommand = "PYTHONPATH=/app python3 /tmp/omega_probe_headless_terminal.py";
    const terminalExecCommands = terminalBenchTerminalExecCommandsFromToolResults([
      {
        name: "terminal.exec",
        ok: true,
        contentPreview: JSON.stringify({
          exitCode: 0,
          timedOut: false,
          stdout: "probe completed without a verdict\n",
          stderr: ""
        }),
        terminalExec: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256(verificationCommand),
          commandPreview: verificationCommand,
          cwd: "/tmp",
          exitCode: 0,
          timedOut: false
        }
      }
    ]);
    const proof = (observedOutput: string) => evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        verificationCommandExecuted: true,
        observedOutput,
        assetGrounding: "Derived the probe from the task instruction and provided base_terminal.py interface contract.",
        notStubReason: "The implementation exercised the required public interface through an independent contract-derived probe."
      })}\nDONE`,
      terminalExecCommands
    );

    expect(proof("all required behavior: PASS").missingFields)
      .toContain("observedOutputNotInExecutedCommand");
    expect(proof("probe completed without a verdict; all required behavior: PASS").missingFields)
      .toContain("observedOutputNotInExecutedCommand");
    expect(proof("The required behavior was not verified").missingFields)
      .toContain("observedOutputConcrete");
  });

  it("rejects generic bridge verification proof text even when the command executed", () => {
    const verificationCommand = "bash run-tests.sh";
    const terminalExecCommands = terminalBenchTerminalExecCommandsFromToolResults([
      {
        name: "terminal.exec",
        ok: true,
        contentPreview: JSON.stringify({
          exitCode: 0,
          timedOut: false,
          stdout: "exit code 0 from bash run-tests.sh; output matched expected fixture lines\n",
          stderr: ""
        }),
        terminalExec: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256(verificationCommand),
          commandPreview: verificationCommand,
          cwd: ".",
          exitCode: 0,
          timedOut: false
        }
      }
    ]);
    const generic = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        observedOutput: "ok",
        assetGrounding: "no supplied assets",
        notStubReason: "not a stub"
      })}\nDONE`,
      terminalExecCommands,
      { expectedAssetTokens: ["vocab.bpe"] }
    );

    expect(generic).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining([
        "observedOutputConcrete",
        "assetGroundingConcrete",
        "notStubReasonConcrete",
        "assetGroundingDiscoveredAsset"
      ])
    });

    const concrete = evaluateTerminalBenchBridgeVerification(
      `OMEGA_TB_VERIFICATION ${JSON.stringify({
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "verified",
        verificationCommand,
        verificationCommandExecuted: true,
        observedOutput: "exit code 0 from bash run-tests.sh; output matched expected fixture lines",
        assetGrounding: "Inspected README.md, tests/test_vocab.py, and supplied vocab.bpe fixture.",
        notStubReason: "Implementation reads vocab.bpe and public tests verified the parsed output behavior."
      })}\nDONE`,
      terminalExecCommands,
      { expectedAssetTokens: ["vocab.bpe"] }
    );

    expect(concrete).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: [],
      assetGroundingMatchedTokens: ["vocab.bpe"]
    });
  });

  it("counts high-cardinality representative asset proofs as grounded without weakening small asset sets", () => {
    const smallAssetCounts = terminalBenchBridgeVerificationAssetGroundingCounts({
      status: "passed",
      passed: true,
      missingFields: [],
      assetGrounding: "Inspected gpt2-124M.ckpt and ran a public smoke test.",
      assetGroundingExpectedTokens: ["gpt2-124M.ckpt", "vocab.bpe"],
      assetGroundingMatchedTokens: ["gpt2-124M.ckpt"]
    });
    expect(smallAssetCounts).toEqual({
      expectedTokens: 2,
      matchedTokens: 1,
      missingTokens: 1
    });

    const shardTokens = Array.from(
      { length: 20 },
      (_, index) => `c4-mini-${String(index).padStart(5, "0")}-of-10000.json.gz`
    );
    const representativeCounts = terminalBenchBridgeVerificationAssetGroundingCounts({
      status: "passed",
      passed: true,
      missingFields: [],
      assetGrounding: [
        `Inspected ${shardTokens.slice(0, 5).join(", ")}`,
        "plus 9893 more discovered asset tokens under /app/assets/c4 before resharding."
      ].join(" "),
      assetGroundingExpectedTokens: shardTokens,
      assetGroundingMatchedTokens: shardTokens.slice(0, 5),
      assetGroundingExpectedTokenCount: 20,
      assetGroundingMatchedTokenCount: 5,
      assetGroundingMissingTokenCount: 15
    });
    expect(representativeCounts).toEqual({
      expectedTokens: 20,
      matchedTokens: 5,
      missingTokens: 0
    });
  });

  it("downgrades generic imported bridge verification proof during official result import", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-generic-bridge-proof-"));
    await writeFile(
      path.join(runDir, "run_metadata.json"),
      JSON.stringify({
        run_id: "generic-bridge-proof",
        dataset_name: "terminal-bench",
        dataset_version: "2.0"
      }, null, 2),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "results.json"),
      JSON.stringify({
        results: [
          {
            task_id: "task-generic",
            trial_name: "trial-1",
            instruction: "private task instruction",
            is_resolved: true,
            failure_mode: "none",
            read_only_asset_tokens: ["vocab.bpe"],
            bridge_verification: {
              protocol: "omega-terminal-bench-bridge-verification/v0",
              status: "passed",
              passed: true,
              missingFields: [],
              verificationCommand: "bash run-tests.sh",
              observedOutput: "ok",
              assetGrounding: "no supplied assets",
              notStubReason: "not a stub",
              executedCommand: {
                commandSha256: terminalBenchBridgeVerificationCommandSha256("bash run-tests.sh"),
                commandPreview: "bash run-tests.sh",
                cwd: ".",
                exitCode: 0,
                timedOut: false
              }
            }
          }
        ]
      }, null, 2),
      "utf8"
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.summary).toMatchObject({
      totalTrials: 1,
      resolvedTrials: 1,
      bridgeVerificationPassed: 0,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 1,
      bridgeVerificationExecutedCommandMatched: 0,
      bridgeVerificationExecutedCommandMissing: 0,
      bridgeVerificationExecutedCommandFailed: 0
    });
    expect(evidence.trials[0]?.bridgeVerification).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining([
        "observedOutputConcrete",
        "assetGroundingConcrete",
        "notStubReasonConcrete",
        "assetGroundingDiscoveredAsset"
      ]),
      assetGroundingExpectedTokens: ["vocab.bpe"]
    });
    expect(JSON.stringify(evidence)).not.toContain("private task instruction");
  });

  it("imports bridge asset-grounding preflights without treating them as proof", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-asset-preflight-proof-"));
    const commandPreview = "bash -lc \"p=$(find . -name 'vocab.bpe' -print -quit); echo \\\"$p\\\"; test -n \\\"$p\\\" && stat \\\"$p\\\" && head -n 3 \\\"$p\\\"\"";
    const commandSha256 = terminalBenchBridgeVerificationCommandSha256(commandPreview);
    await writeFile(
      path.join(runDir, "run_metadata.json"),
      JSON.stringify({
        run_id: "asset-preflight-proof",
        dataset_name: "terminal-bench",
        dataset_version: "2.0"
      }, null, 2),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "results.json"),
      JSON.stringify({
        results: [
          {
            task_id: "task-preflight",
            trial_name: "trial-1",
            instruction: "private task instruction",
            is_resolved: true,
            failure_mode: "none",
            read_only_asset_tokens: ["vocab.bpe"],
            bridge_asset_grounding_preflights: [
              {
                protocol: "omega-terminal-bench-asset-grounding-preflight/v0",
                assetToken: "vocab.bpe",
                commandSha256,
                commandPreview,
                exitCode: 0,
                timedOut: false,
                outputPreview: JSON.stringify({
                  stdout: "./assets/vocab.bpe\n  Size: 1024\n#version: 0.2"
                })
              }
            ],
            bridge_verification: {
              protocol: "omega-terminal-bench-bridge-verification/v0",
              status: "missing",
              passed: false,
              missingFields: ["assetGroundingDiscoveredAsset"],
              verificationCommand: "bash run-tests.sh",
              observedOutput: "tests passed",
              assetGrounding: "Listed the assets directory but did not inspect the supplied file.",
              notStubReason: "Implementation intent described but asset inspection was not proven.",
              assetGroundingExpectedTokens: ["vocab.bpe"],
              assetGroundingMatchedTokens: []
            }
          }
        ]
      }, null, 2),
      "utf8"
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });
    const feedback = createTerminalBenchOfficialFailureFeedback({ evidence });

    expect(evidence.summary).toMatchObject({
      totalTrials: 1,
      resolvedTrials: 1,
      bridgeVerificationMissing: 1,
      bridgeVerificationAssetGroundingExpectedTrials: 1,
      bridgeVerificationAssetGroundingMatchedTrials: 0,
      bridgeVerificationAssetGroundingMissingTrials: 1,
      bridgeVerificationAssetGroundingExpectedTokens: 1,
      bridgeVerificationAssetGroundingMatchedTokens: 0,
      bridgeVerificationAssetGroundingMissingTokens: 1,
      bridgeAssetGroundingPreflightTrials: 1,
      bridgeAssetGroundingPreflightCount: 1,
      bridgeAssetGroundingPreflightSucceeded: 1,
      bridgeAssetGroundingPreflightFailed: 0
    });
    expect(evidence.trials[0]?.bridgeAssetGroundingPreflights).toEqual([
      expect.objectContaining({
        protocol: "omega-terminal-bench-asset-grounding-preflight/v0",
        assetToken: "vocab.bpe",
        commandSha256,
        commandPreview,
        exitCode: 0,
        timedOut: false
      })
    ]);
    expect(evidence.trials[0]?.bridgeVerification).toMatchObject({
      status: "missing",
      passed: false,
      assetGroundingExpectedTokens: ["vocab.bpe"],
      assetGroundingMissingTokenCount: 1
    });
    expect(feedback.summary).toMatchObject({
      signalTrials: 0,
      bridgeAssetGroundingMissingTrials: 0,
      bridgeAssetGroundingMissingTokens: 0,
      bridgeAssetGroundingPreflightTrials: 1,
      bridgeAssetGroundingPreflightCount: 1,
      bridgeAssetGroundingPreflightSucceeded: 1,
      bridgeAssetGroundingPreflightFailed: 0
    });
    expect(feedback.trialSignals).toEqual([]);
    expect(JSON.stringify(evidence)).not.toContain("private task instruction");
  });

  it("does not count high-cardinality representative asset proof as missing during official import", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-high-cardinality-asset-proof-"));
    const verificationCommand = "bash run-tests.sh";
    const shardTokens = Array.from(
      { length: 20 },
      (_, index) => `c4-mini-${String(index).padStart(5, "0")}-of-10000.json.gz`
    );
    const representativeTokens = shardTokens.slice(0, 5);
    await writeFile(
      path.join(runDir, "run_metadata.json"),
      JSON.stringify({
        run_id: "high-cardinality-asset-proof",
        dataset_name: "terminal-bench",
        dataset_version: "2.0"
      }, null, 2),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "results.json"),
      JSON.stringify({
        results: [
          {
            task_id: "reshard-c4-data",
            trial_name: "trial-1",
            instruction: "private task instruction",
            is_resolved: true,
            failure_mode: "none",
            agent_result: {
              tool_results: [capturedHarborTerminalExec(
                verificationCommand,
                "exit code 0 from bash run-tests.sh; all output shard counts and checksums matched expected c4 resharding fixtures.",
                { cwd: "." }
              )]
            },
            read_only_asset_tokens: shardTokens,
            bridge_verification: {
              protocol: "omega-terminal-bench-bridge-verification/v0",
              status: "passed",
              passed: true,
              missingFields: [],
              verificationCommand,
              observedOutput: "exit code 0 from bash run-tests.sh; all output shard counts and checksums matched expected c4 resharding fixtures.",
              assetGrounding: [
                `Inspected representative source shards ${representativeTokens.join(", ")}`,
                "plus 9893 more discovered asset tokens before building the exact output shard set."
              ].join(" "),
              notStubReason: "Implementation reads the supplied c4 shard files, streams their records, and derives output shards from those records.",
              executedCommand: {
                commandSha256: terminalBenchBridgeVerificationCommandSha256(verificationCommand),
                commandPreview: verificationCommand,
                cwd: ".",
                exitCode: 0,
                timedOut: false,
                outputPreview: "exit code 0 from bash run-tests.sh; all output shard counts and checksums matched expected c4 resharding fixtures."
              },
              assetGroundingExpectedTokens: shardTokens,
              assetGroundingMatchedTokens: representativeTokens,
              assetGroundingExpectedTokenCount: 20,
              assetGroundingMatchedTokenCount: 5,
              assetGroundingMissingTokenCount: 15
            }
          }
        ]
      }, null, 2),
      "utf8"
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });
    const dashboard = createTerminalBenchDashboard({ officialEvidence: [evidence] });
    const feedback = createTerminalBenchOfficialFailureFeedback({ evidence });
    const staleRetryPolicy = {
      maxRetries: 1,
      retryMaxTurns: 6,
      retriesUsed: 1,
      planCount: 1,
      retryAttempted: true,
      retryExhausted: true,
      retryIntegrityBlocked: false,
      retryZeroBudgetBlocked: false,
      focusCounts: { verification: 1 },
      stoppedReasonCounts: { "retry count exhausted": 1 },
      plans: [{
        shouldRetry: false,
        attemptOrdinal: 1,
        maxRetries: 1,
        maxTurns: 6,
        focus: "verification",
        stoppedReason: "retry count exhausted"
      }]
    };
    const staleSummaryEvidence = {
      ...evidence,
      summary: {
        ...evidence.summary,
        bridgeVerificationAssetGroundingMissingTrials: 1,
        bridgeVerificationAssetGroundingMissingTokens: 15,
        bridgeVerificationRetryPolicyTrials: 1,
        bridgeVerificationRetryPolicyPlanCount: 1,
        bridgeVerificationRetryPolicyRetriesUsed: 1,
        bridgeVerificationRetryPolicyExhausted: 1,
        bridgeVerificationRetryPolicyIntegrityBlocked: 0,
        bridgeVerificationRetryPolicyZeroBudgetBlocked: 0
      },
      trials: evidence.trials.map((trial) => ({
        ...trial,
        bridgeVerification: trial.bridgeVerification === undefined
          ? undefined
          : {
            ...trial.bridgeVerification,
            assetGroundingExpectedTokens: shardTokens,
            assetGroundingMatchedTokens: representativeTokens,
            assetGroundingExpectedTokenCount: 20,
            assetGroundingMatchedTokenCount: 5,
            assetGroundingMissingTokenCount: 15
          },
        bridgeVerificationRetryPolicy: staleRetryPolicy
      }))
    };
    const staleSummaryDashboard = createTerminalBenchDashboard({ officialEvidence: [staleSummaryEvidence] });
    const staleSummaryGate = createTerminalBenchOfficialGateResult(staleSummaryEvidence, {
      minAccuracy: 1,
      minResolvedTrials: 1,
      maxUnresolvedTrials: 0,
      requireBridgeVerification: true,
      requireBridgeExecutedCommand: true
    });
    const staleSummaryScoreLoop = createTerminalBenchScoreLoopPlan({
      officialEvidence: [staleSummaryEvidence],
      metric: "accuracy",
      requiredScore: 1,
      createdAt: "2026-06-09T00:00:00.000Z"
    });
    const staleSummaryFeedback = createTerminalBenchOfficialFailureFeedback({ evidence: staleSummaryEvidence });

    expect(evidence.summary).toMatchObject({
      totalTrials: 1,
      resolvedTrials: 1,
      bridgeVerificationPassed: 1,
      bridgeVerificationMissing: 0,
      bridgeVerificationAssetGroundingExpectedTrials: 1,
      bridgeVerificationAssetGroundingMatchedTrials: 1,
      bridgeVerificationAssetGroundingMissingTrials: 0,
      bridgeVerificationAssetGroundingExpectedTokens: 20,
      bridgeVerificationAssetGroundingMatchedTokens: 5,
      bridgeVerificationAssetGroundingMissingTokens: 0
    });
    expect(dashboard.official.bridgeVerification).toMatchObject({
      assetGroundingExpectedTrials: 1,
      assetGroundingMatchedTrials: 1,
      assetGroundingMissingTrials: 0,
      assetGroundingExpectedTokens: 20,
      assetGroundingMatchedTokens: 5,
      assetGroundingMissingTokens: 0
    });
    expect(staleSummaryDashboard.official.bridgeVerification).toMatchObject({
      assetGroundingExpectedTrials: 1,
      assetGroundingMatchedTrials: 1,
      assetGroundingMissingTrials: 0,
      assetGroundingExpectedTokens: 20,
      assetGroundingMatchedTokens: 5,
      assetGroundingMissingTokens: 0
    });
    expect(staleSummaryDashboard.official.bridgeVerification).toMatchObject({
      retryPolicyTrials: 1,
      retryPolicyPlanCount: 1,
      retryPolicyRetriesUsed: 1,
      retryPolicyExhausted: 0,
      retryPolicyIntegrityBlocked: 0,
      retryPolicyZeroBudgetBlocked: 0
    });
    expect(staleSummaryDashboard.reasons).not.toContain("Bridge retry policy failed closed: exhausted=1 integrity_blocked=0 zero_budget=0.");
    expect(staleSummaryDashboard.scoring.blockers).not.toContain("Bridge retry policy failed closed: exhausted=1 integrity_blocked=0 zero_budget=0.");
    expect(staleSummaryGate).toMatchObject({
      passed: true,
      reasons: []
    });
    expect(staleSummaryGate.evalResult.metadata).toMatchObject({
      bridgeVerification: {
        retryPolicyTrials: 1,
        retryPolicyPlanCount: 1,
        retryPolicyRetriesUsed: 1,
        retryPolicyExhausted: 0,
        retryPolicyIntegrityBlocked: 0,
        retryPolicyZeroBudgetBlocked: 0
      }
    });
    expect(staleSummaryScoreLoop.latest).toMatchObject({
      bridgeRetryPolicyTrials: 1,
      bridgeRetryPolicyPlanCount: 1,
      bridgeRetryPolicyRetriesUsed: 1,
      bridgeRetryPolicyExhausted: 0,
      bridgeRetryPolicyIntegrityBlocked: 0,
      bridgeRetryPolicyZeroBudgetBlocked: 0,
      bridgeAssetGroundingExpectedTrials: 1,
      bridgeAssetGroundingMatchedTrials: 1,
      bridgeAssetGroundingMissingTrials: 0,
      bridgeAssetGroundingExpectedTokens: 20,
      bridgeAssetGroundingMatchedTokens: 5,
      bridgeAssetGroundingMissingTokens: 0
    });
    expect(staleSummaryScoreLoop.history.runs[0]).toMatchObject({
      proofPosture: "clean",
      bridgeRetryPolicyExhausted: 0,
      bridgeAssetGroundingMissingTrials: 0,
      bridgeAssetGroundingMissingTokens: 0
    });
    expect(staleSummaryScoreLoop.taskFocus.assetGroundingGapTaskIds).toEqual([]);
    expect(staleSummaryFeedback.summary).toMatchObject({
      signalTrials: 0,
      bridgeRetryPolicyTrials: 0,
      bridgeRetryPolicyRetriesUsed: 0,
      bridgeRetryPolicyExhausted: 0,
      bridgeAssetGroundingMissingTrials: 0,
      bridgeAssetGroundingMissingTokens: 0
    });
    expect(staleSummaryFeedback.recommendedStrategyIds).toEqual([]);
    expect(staleSummaryFeedback.trialSignals).toEqual([]);
    expect(staleSummaryFeedback.commands.repairs).toEqual([]);
    expect(feedback.summary).toMatchObject({
      signalTrials: 0,
      bridgeAssetGroundingMissingTrials: 0,
      bridgeAssetGroundingMissingTokens: 0
    });
    expect(feedback.trialSignals).toEqual([]);
    expect(JSON.stringify(evidence)).not.toContain("private task instruction");
  });

  it("downgrades imported bridge proof with generated-artifact stub signals", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-generated-stub-proof-"));
    const verificationCommand = "bash -lc 'gcc -O3 -lm gpt2.c -o a.out && ./a.out gpt2-124M.ckpt vocab.bpe \"Hello world\" | wc -c'";
    await writeFile(
      path.join(runDir, "run_metadata.json"),
      JSON.stringify({
        run_id: "generated-stub-proof",
        dataset_name: "terminal-bench",
        dataset_version: "2.0"
      }, null, 2),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "results.json"),
      JSON.stringify({
        results: [
          {
            task_id: "task-generated-stub",
            trial_name: "trial-1",
            instruction: "private task instruction",
            is_resolved: true,
            failure_mode: "none",
            read_only_asset_tokens: ["gpt2-124M.ckpt", "vocab.bpe"],
            bridge_verification: {
              protocol: "omega-terminal-bench-bridge-verification/v0",
              status: "passed",
              passed: true,
              missingFields: [],
              verificationCommand,
              observedOutput: "exit code 0; wc -c returned 31 for prompt bytes plus generated bytes",
              assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe and ran generated output smoke through wc -c.",
              notStubReason: "Implementation reads the supplied checkpoint and vocabulary.",
              executedCommand: {
                commandSha256: terminalBenchBridgeVerificationCommandSha256(verificationCommand),
                commandPreview: verificationCommand,
                cwd: ".",
                exitCode: 0,
                timedOut: false
              },
              generatedArtifactStubSignals: [
                {
                  path: "/app/gpt2.c",
                  contentSha256: "a".repeat(64),
                  reason: "generated artifact appears to use fixed-zero or fake model values"
                }
              ]
            }
          }
        ]
      }, null, 2),
      "utf8"
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.summary).toMatchObject({
      totalTrials: 1,
      resolvedTrials: 1,
      bridgeVerificationPassed: 0,
      bridgeVerificationMissing: 1,
      bridgeVerificationGeneratedArtifactStubs: 1,
      bridgeVerificationGeneratedArtifactStubTrials: 1
    });
    expect(evidence.trials[0]?.bridgeVerification).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining([
        "verificationCommandOutputShapeOnly",
        "generatedArtifactAdmitsStub"
      ]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "/app/gpt2.c",
          contentSha256: "a".repeat(64)
        })
      ]
    });
    const gate = createTerminalBenchOfficialGateResult(evidence, {
      minAccuracy: 1,
      minResolvedTrials: 1,
      maxUnresolvedTrials: 0,
      requireBridgeVerification: true
    });
    expect(gate.passed).toBe(false);
    expect(gate.reasons).toEqual(expect.arrayContaining([
      "bridge verification proof passed 0/1 trials; failed 0, missing 1",
      "generated artifact stub signals found in 1 bridge-verification trial (1 signal)"
    ]));
    expect(gate.evalResult.metadata).toMatchObject({
      bridgeVerification: {
        passed: 0,
        failed: 0,
        missing: 1,
        generatedArtifactStubs: 1,
        generatedArtifactStubTrials: 1
      }
    });
    // The reliability + cost roll-up rides on the gate artifact (what the leaderboard hides).
    expect(gate.evalResult.metadata).toMatchObject({
      reliabilityAndCost: { tasks: 1, accuracyCi95: { method: "wilson" } }
    });

    const dashboard = createTerminalBenchDashboard({
      officialEvidence: [evidence],
      officialGates: [gate]
    });
    expect(dashboard.official.bridgeVerification).toMatchObject({
      missing: 1,
      generatedArtifactStubs: 1,
      generatedArtifactStubTrials: 1
    });
    expect(dashboard.reasons).toEqual(expect.arrayContaining([
      "Bridge verification proof is incomplete: passed=0 failed=0 missing=1.",
      "Generated-artifact stub signals remain in 1 bridge-verification trial."
    ]));
    expect(dashboard.recommendations).toContain("Dispatch artifact-verification repair for generated stubs before treating resolved trials as leaderboard-ready proof.");
    expect(dashboard.scoring.blockers).toEqual(expect.arrayContaining([
      "Bridge verification proof is incomplete.",
      "Generated-artifact stub signals remain in 1 bridge-verification trial."
    ]));
    expect(dashboard.scoring.nextAction).toBe("Dispatch artifact-verification repair for generated stubs, then regenerate bridge proof from real asset-grounded artifacts.");
    expect(JSON.stringify(evidence)).not.toContain("private task instruction");
  });

  it("preserves generated-stub signals from rejected bridge retry attempts", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-attempt-generated-stub-"));
    await writeFile(
      path.join(runDir, "run_metadata.json"),
      JSON.stringify({
        run_id: "attempt-generated-stub",
        dataset_name: "terminal-bench",
        dataset_version: "2.0"
      }, null, 2),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "results.json"),
      JSON.stringify({
        results: [
          {
            task_id: "gpt2-codegolf",
            trial_name: "trial-1",
            is_resolved: null,
            failure_mode: "RuntimeError",
            read_only_asset_tokens: ["gpt2-124M.ckpt", "vocab.bpe"],
            bridge_verification: {
              protocol: "omega-terminal-bench-bridge-verification/v0",
              status: "missing",
              passed: false,
              missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"],
              failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block",
              attempts: [
                {
                  attemptOrdinal: 0,
                  verificationStatus: "missing",
                  verificationPassed: false,
                  missingFields: ["generatedArtifactAdmitsStub"],
                  failureReason: "missing or invalid proof fields: generatedArtifactAdmitsStub"
                },
                {
                  attemptOrdinal: 1,
                  verificationStatus: "missing",
                  verificationPassed: false,
                  missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"]
                }
              ]
            }
          }
        ]
      }, null, 2),
      "utf8"
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.summary).toMatchObject({
      bridgeVerificationMissing: 1,
      bridgeVerificationGeneratedArtifactStubs: 1,
      bridgeVerificationGeneratedArtifactStubTrials: 1,
      bridgeVerificationAttemptCount: 2,
      bridgeVerificationRepairFailed: 1
    });

    const feedback = createTerminalBenchOfficialFailureFeedback({ evidence });
    expect(feedback.summary).toMatchObject({
      bridgeVerificationMissing: 1,
      generatedArtifactStubs: 1
    });
    expect(feedback.trialSignals[0]).toMatchObject({
      reasons: expect.arrayContaining(["bridge_verification_missing", "generated_artifact_stub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "OMEGA_TB_VERIFICATION.attempts[0]",
          reason: "missing or invalid proof fields: generatedArtifactAdmitsStub"
        })
      ]
    });
  });

  it("replays generated-artifact stub signals from code-worker sidecars", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-sidecar-generated-stub-"));
    const trialName = "trial-1";
    const agentDir = path.join(runDir, trialName, "agent");
    const sidecarPath = path.join(agentDir, "omega-tb-result.json.code-worker.json.attempt-2.json.process-1.json");
    const codeWorkerIdentity = {
      protocol: "omega-code-worker-chat-run/v0",
      runId: "run-sidecar-generated-stub",
      traceId: "trace-sidecar-generated-stub",
      sessionId: terminalBenchOfficialCodeWorkerSessionId(trialName),
      agentId: "omega-tb",
      providerId: "omega-terminal-bench-code-worker"
    } as const;
    const wteOnlySource = [
      "#include <stdio.h>",
      "const int V=50257,D=768; size_t nE=(size_t)V*D;",
      "// load WTE from flat ckpt start",
      "float*E=(float*)malloc(nE*4); fread(E,4,nE,f);",
      "// build byte->token id order (bytes_to_unicode order)",
      "int ord[256],b2i[256];",
      "// encode prompt as initial 256-byte tokens and score with E only"
    ].join("\n");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      path.join(runDir, "run_metadata.json"),
      JSON.stringify({
        run_id: "sidecar-generated-stub",
        dataset_name: "terminal-bench",
        dataset_version: "2.0"
      }, null, 2),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "results.json"),
      JSON.stringify({
        results: [
          {
            task_id: "gpt2-codegolf",
            trial_name: trialName,
            is_resolved: null,
            failure_mode: "RuntimeError",
            read_only_asset_tokens: ["gpt2-124M.ckpt", "vocab.bpe"],
            bridge_verification: {
              protocol: "omega-terminal-bench-bridge-verification/v0",
              status: "missing",
              passed: false,
              missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"],
              failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block"
            }
          }
        ]
      }, null, 2),
      "utf8"
    );
    await writeFile(
      path.join(agentDir, "omega-bridge.meta.json"),
      JSON.stringify({
        code_worker: {
          ...codeWorkerIdentity,
          out: sidecarPath
        }
      }, null, 2),
      "utf8"
    );
    await writeFile(
      sidecarPath,
      JSON.stringify({
        ...codeWorkerIdentity,
        status: "completed",
        toolResults: [
          {
            name: "terminal.read_file",
            ok: true,
            contentPreview: JSON.stringify({
              path: "/app/gpt2.c",
              content: wteOnlySource,
              bytes: Buffer.byteLength(wteOnlySource)
            })
          }
        ]
      }, null, 2),
      "utf8"
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.summary).toMatchObject({
      bridgeVerificationMissing: 1,
      bridgeVerificationGeneratedArtifactStubs: 1,
      bridgeVerificationGeneratedArtifactStubTrials: 1
    });
    expect(evidence.trials[0]?.bridgeVerification).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["generatedArtifactAdmitsStub"]),
      generatedArtifactStubSignals: [
        expect.objectContaining({
          path: "/app/gpt2.c",
          contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          reason: "generated artifact implements WTE-only byte-token surrogate instead of real GPT-2 transformer computation"
        })
      ]
    });
  });

  it("counts not-stub proof admissions as generated-stub feedback", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-not-stub-generated-stub-"));
    await writeFile(
      path.join(runDir, "run_metadata.json"),
      JSON.stringify({
        run_id: "not-stub-generated-stub",
        dataset_name: "terminal-bench",
        dataset_version: "2.0"
      }, null, 2),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "results.json"),
      JSON.stringify({
        results: [
          {
            task_id: "gpt2-codegolf",
            trial_name: "trial-1",
            is_resolved: false,
            failure_mode: "reward_0",
            read_only_asset_tokens: ["gpt2-124M.ckpt", "vocab.bpe"],
            bridge_verification: {
              protocol: "omega-terminal-bench-bridge-verification/v0",
              status: "missing",
              passed: false,
              missingFields: ["notStubReasonAdmitsStub", "status"],
              failureReason: "missing or invalid proof fields: notStubReasonAdmitsStub",
              attempts: [
                {
                  attemptOrdinal: 0,
                  verificationStatus: "missing",
                  verificationPassed: false,
                  missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"]
                },
                {
                  attemptOrdinal: 1,
                  verificationStatus: "missing",
                  verificationPassed: false,
                  missingFields: ["notStubReasonAdmitsStub"],
                  failureReason: "missing or invalid proof fields: notStubReasonAdmitsStub"
                }
              ]
            }
          }
        ]
      }, null, 2),
      "utf8"
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.summary).toMatchObject({
      bridgeVerificationMissing: 1,
      bridgeVerificationGeneratedArtifactStubs: 1,
      bridgeVerificationGeneratedArtifactStubTrials: 1,
      bridgeVerificationAttemptCount: 2,
      bridgeVerificationRepairFailed: 1
    });

    const feedback = createTerminalBenchOfficialFailureFeedback({ evidence });
    expect(feedback.summary).toMatchObject({
      bridgeVerificationMissing: 1,
      generatedArtifactStubs: 1
    });
    expect(feedback.trialSignals[0]).toMatchObject({
      reasons: expect.arrayContaining(["bridge_verification_missing", "generated_artifact_stub"]),
      generatedArtifactStubSignals: expect.arrayContaining([
        expect.objectContaining({
          path: "OMEGA_TB_VERIFICATION",
          reason: "missing or invalid proof fields: notStubReasonAdmitsStub"
        }),
        expect.objectContaining({
          path: "OMEGA_TB_VERIFICATION.attempts[1]",
          reason: "missing or invalid proof fields: notStubReasonAdmitsStub"
        })
      ])
    });
  });

  it("surfaces future-intent final answers across gates and dashboards", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-future-intent-proof-"));
    await writeFile(
      path.join(runDir, "run_metadata.json"),
      JSON.stringify({
        run_id: "future-intent-proof",
        dataset_name: "terminal-bench",
        dataset_version: "2.0"
      }, null, 2),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "results.json"),
      JSON.stringify({
        results: [
          {
            task_id: "task-future-intent",
            trial_name: "trial-1",
            instruction: "private task instruction",
            is_resolved: false,
            failure_mode: "reward_0",
            bridge_verification: {
              protocol: "omega-terminal-bench-bridge-verification/v0",
              status: "missing",
              passed: false,
              missingFields: [
                "verificationCommand",
                "observedOutput",
                "assetGrounding",
                "notStubReason",
                "futureIntentFinalAnswer"
              ],
              failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: futureIntentFinalAnswer"
            }
          }
        ]
      }, null, 2),
      "utf8"
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.summary).toMatchObject({
      totalTrials: 1,
      resolvedTrials: 0,
      bridgeVerificationPassed: 0,
      bridgeVerificationMissing: 1,
      bridgeVerificationFutureIntentFinalAnswers: 1
    });
    expect(evidence.trials[0]?.bridgeVerification).toMatchObject({
      status: "missing",
      passed: false,
      missingFields: expect.arrayContaining(["futureIntentFinalAnswer"])
    });
    const gate = createTerminalBenchOfficialGateResult(evidence, {
      minAccuracy: 0,
      maxUnresolvedTrials: 1,
      requireBridgeVerification: true
    });
    expect(gate.passed).toBe(false);
    expect(gate.reasons).toEqual(expect.arrayContaining([
      "bridge verification proof passed 0/1 trials; failed 0, missing 1",
      "future-intent final answers found in 1 bridge-verification trial"
    ]));
    expect(gate.evalResult.metadata).toMatchObject({
      bridgeVerification: {
        passed: 0,
        failed: 0,
        missing: 1,
        futureIntentFinalAnswers: 1
      }
    });

    const dashboard = createTerminalBenchDashboard({
      officialEvidence: [evidence],
      officialGates: [gate]
    });
    expect(dashboard.official.bridgeVerification).toMatchObject({
      missing: 1,
      futureIntentFinalAnswers: 1
    });
    expect(dashboard.reasons).toEqual(expect.arrayContaining([
      "Bridge verification proof is incomplete: passed=0 failed=0 missing=1.",
      "Future-intent final answers remain in 1 bridge-verification trial."
    ]));
    expect(dashboard.recommendations).toContain("Resume unfinished trajectories that ended with future-intent final answers before broadening pass@5 runs.");
    expect(dashboard.scoring.blockers).toEqual(expect.arrayContaining([
      "Bridge verification proof is incomplete.",
      "Future-intent final answers remain in 1 bridge-verification trial."
    ]));
    expect(dashboard.scoring.nextAction).toBe("Resume unfinished trajectories, execute the next repair or verifier step, then regenerate bridge proof.");
    expect(JSON.stringify(evidence)).not.toContain("private task instruction");
  });

  it("fails closed bridge retry-policy blockers across gates and dashboards", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-retry-policy-proof-"));
    const retryPolicy = (stoppedReason: string, focus: string) => ({
      max_retries: 1,
      retry_max_turns: 12,
      retries_used: 1,
      plans: [
        {
          protocol: "omega-terminal-bench-bridge-retry-plan/v0",
          should_retry: true,
          attempt_ordinal: 0,
          next_attempt_ordinal: 1,
          max_retries: 1,
          max_turns: 12,
          focus
        },
        {
          protocol: "omega-terminal-bench-bridge-retry-plan/v0",
          should_retry: false,
          attempt_ordinal: 1,
          max_retries: 1,
          max_turns: 12,
          focus,
          stopped_reason: stoppedReason
        }
      ]
    });
    await writeFile(
      path.join(runDir, "run_metadata.json"),
      JSON.stringify({
        run_id: "retry-policy-proof",
        dataset_name: "terminal-bench",
        dataset_version: "2.0"
      }, null, 2),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "results.json"),
      JSON.stringify({
        results: [
          {
            task_id: "task-retry-exhausted",
            trial_name: "trial-1",
            instruction: "private retry exhausted instruction",
            is_resolved: false,
            failure_mode: "reward_0",
            agent_result: {
              tool_results: [capturedHarborTerminalExec(
                "bash run-tests.sh",
                "exit code 0 from bash run-tests.sh; official verifier accepted trial output",
                { cwd: "." }
              )]
            },
            bridge_verification: {
              protocol: "omega-terminal-bench-bridge-verification/v0",
              status: "passed",
              passed: true,
              missingFields: [],
              verificationCommand: "bash run-tests.sh",
              observedOutput: "exit code 0 from bash run-tests.sh; official verifier accepted trial output",
              assetGrounding: "task files and public verifier",
              notStubReason: "solution path verified through official-style command",
              executedCommand: {
                commandSha256: terminalBenchBridgeVerificationCommandSha256("bash run-tests.sh"),
                commandPreview: "bash run-tests.sh",
                cwd: ".",
                exitCode: 0,
                timedOut: false,
                outputPreview: "exit code 0 from bash run-tests.sh; official verifier accepted trial output"
              }
            },
            verification_retry_policy: retryPolicy("retry count exhausted", "proof-format")
          },
          {
            task_id: "task-retry-integrity",
            trial_name: "trial-1",
            instruction: "private retry integrity instruction",
            is_resolved: true,
            failure_mode: "none",
            agent_result: {
              tool_results: [capturedHarborTerminalExec(
                "pytest -q",
                "exit code 0 from pytest -q; public tests passed",
                { cwd: "." }
              )]
            },
            bridge_verification: {
              protocol: "omega-terminal-bench-bridge-verification/v0",
              status: "passed",
              passed: true,
              missingFields: [],
              verificationCommand: "pytest -q",
              observedOutput: "exit code 0 from pytest -q; public tests passed",
              assetGrounding: "task files and public tests",
              notStubReason: "implementation reads task files",
              executedCommand: {
                commandSha256: terminalBenchBridgeVerificationCommandSha256("pytest -q"),
                commandPreview: "pytest -q",
                cwd: ".",
                exitCode: 0,
                timedOut: false,
                outputPreview: "exit code 0 from pytest -q; public tests passed"
              }
            },
            verification_retry_policy: retryPolicy("integrity violations block retry", "source-integrity")
          },
          {
            task_id: "task-retry-zero-budget",
            trial_name: "trial-1",
            instruction: "private retry zero budget instruction",
            is_resolved: true,
            failure_mode: "none",
            agent_result: {
              tool_results: [capturedHarborTerminalExec(
                "node test.js",
                "exit code 0 from node test.js; expected fixture matched",
                { cwd: "." }
              )]
            },
            bridge_verification: {
              protocol: "omega-terminal-bench-bridge-verification/v0",
              status: "passed",
              passed: true,
              missingFields: [],
              verificationCommand: "node test.js",
              observedOutput: "exit code 0 from node test.js; expected fixture matched",
              assetGrounding: "task files and public test runner",
              notStubReason: "implementation runs public test runner",
              executedCommand: {
                commandSha256: terminalBenchBridgeVerificationCommandSha256("node test.js"),
                commandPreview: "node test.js",
                cwd: ".",
                exitCode: 0,
                timedOut: false,
                outputPreview: "exit code 0 from node test.js; expected fixture matched"
              }
            },
            verification_retry_policy: retryPolicy("retry turn budget is zero", "verification")
          }
        ]
      }, null, 2),
      "utf8"
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });
    expect(evidence.summary).toMatchObject({
      totalTrials: 3,
      resolvedTrials: 2,
      bridgeVerificationPassed: 3,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 0,
      bridgeVerificationExecutedCommandMatched: 3,
      bridgeVerificationRetryPolicyTrials: 3,
      bridgeVerificationRetryPolicyPlanCount: 6,
      bridgeVerificationRetryPolicyRetriesUsed: 3,
      bridgeVerificationRetryPolicyExhausted: 1,
      bridgeVerificationRetryPolicyIntegrityBlocked: 1,
      bridgeVerificationRetryPolicyZeroBudgetBlocked: 1
    });

    const legacyRetryEvidence = JSON.parse(JSON.stringify(evidence)) as typeof evidence;
    const legacyRetrySummary = legacyRetryEvidence.summary as {
      bridgeVerificationRetryPolicyTrials?: number;
      bridgeVerificationRetryPolicyPlanCount?: number;
      bridgeVerificationRetryPolicyRetriesUsed?: number;
      bridgeVerificationRetryPolicyExhausted?: number;
      bridgeVerificationRetryPolicyIntegrityBlocked?: number;
      bridgeVerificationRetryPolicyZeroBudgetBlocked?: number;
      bridgeVerificationRetryFocusCounts?: Readonly<Record<string, number>>;
      bridgeVerificationRetryStoppedReasonCounts?: Readonly<Record<string, number>>;
    };
    delete legacyRetrySummary.bridgeVerificationRetryPolicyTrials;
    delete legacyRetrySummary.bridgeVerificationRetryPolicyPlanCount;
    delete legacyRetrySummary.bridgeVerificationRetryPolicyRetriesUsed;
    delete legacyRetrySummary.bridgeVerificationRetryPolicyExhausted;
    delete legacyRetrySummary.bridgeVerificationRetryPolicyIntegrityBlocked;
    delete legacyRetrySummary.bridgeVerificationRetryPolicyZeroBudgetBlocked;
    delete legacyRetrySummary.bridgeVerificationRetryFocusCounts;
    delete legacyRetrySummary.bridgeVerificationRetryStoppedReasonCounts;

    const gate = createTerminalBenchOfficialGateResult(legacyRetryEvidence, {
      minAccuracy: 1,
      maxUnresolvedTrials: 0,
      requireBridgeVerification: true,
      requireBridgeExecutedCommand: true
    });
    expect(gate.passed).toBe(false);
    expect(gate.reasons).toContain("bridge retry policy failed closed: exhausted=1 integrity_blocked=0 zero_budget=0");
    expect(gate.evalResult.metadata).toMatchObject({
      bridgeVerification: {
        passed: 3,
        failed: 0,
        missing: 0,
        executedCommandMatched: 3,
        retryPolicyTrials: 3,
        retryPolicyPlanCount: 6,
        retryPolicyRetriesUsed: 3,
        retryPolicyExhausted: 1,
        retryPolicyIntegrityBlocked: 0,
        retryPolicyZeroBudgetBlocked: 0,
        retryFocusCounts: {
          "proof-format": 2,
          "source-integrity": 2,
          verification: 2
        },
        retryStoppedReasonCounts: {
          "retry count exhausted": 1,
          "integrity violations block retry": 1,
          "retry turn budget is zero": 1
        }
      }
    });

    const permissiveGate = createTerminalBenchOfficialGateResult(legacyRetryEvidence, {
      minAccuracy: 1,
      maxUnresolvedTrials: 0,
      requireBridgeVerification: false,
      requireBridgeExecutedCommand: false
    });
    expect(permissiveGate.passed).toBe(false);
    expect(permissiveGate.reasons).toContain("bridge retry policy failed closed: exhausted=1 integrity_blocked=0 zero_budget=0");

    const dashboard = createTerminalBenchDashboard({
      officialEvidence: [legacyRetryEvidence],
      officialGates: [gate]
    });
    expect(dashboard.status).toBe("attention_required");
    expect(dashboard.official.bridgeVerification).toMatchObject({
      passed: 3,
      failed: 0,
      missing: 0,
      executedCommandMatched: 3,
      retryPolicyTrials: 3,
      retryPolicyPlanCount: 6,
      retryPolicyRetriesUsed: 3,
      retryPolicyExhausted: 1,
      retryPolicyIntegrityBlocked: 0,
      retryPolicyZeroBudgetBlocked: 0
    });
    expect(dashboard.reasons).toEqual(expect.arrayContaining([
      "1 benchmark gate result failed.",
      "Bridge retry policy failed closed: exhausted=1 integrity_blocked=0 zero_budget=0."
    ]));
    expect(dashboard.recommendations).toContain("Dispatch bridge-retry repair for exhausted, integrity-blocked, or zero-budget retry policies before treating the run as release-ready proof.");
    expect(dashboard.scoring.blockers).toEqual(expect.arrayContaining([
      "Attached benchmark gate is failing.",
      "Bridge retry policy failed closed: exhausted=1 integrity_blocked=0 zero_budget=0."
    ]));
    expect(dashboard.scoring.nextAction).toBe("Dispatch bridge-retry repair, re-import clean official evidence, then regenerate dashboard and gate proof.");
    expect(JSON.stringify(legacyRetryEvidence)).not.toContain("private retry");

    const stalePassedGate = {
      ...gate,
      passed: true,
      reasons: [],
      evalResult: {
        ...gate.evalResult,
        passed: true,
        metadata: {
          ...(gate.evalResult.metadata ?? {}),
          failureReasons: []
        }
      }
    };
    const staleGateDashboard = createTerminalBenchDashboard({
      officialEvidence: [legacyRetryEvidence],
      officialGates: [stalePassedGate]
    });
    expect(staleGateDashboard.status).toBe("attention_required");
    expect(staleGateDashboard.reasons).not.toContain("1 benchmark gate result failed.");
    expect(staleGateDashboard.reasons).toContain("Bridge retry policy failed closed: exhausted=1 integrity_blocked=0 zero_budget=0.");
    expect(staleGateDashboard.scoring.blockers).toContain("Bridge retry policy failed closed: exhausted=1 integrity_blocked=0 zero_budget=0.");
    expect(staleGateDashboard.scoring.nextAction).toBe("Dispatch bridge-retry repair, re-import clean official evidence, then regenerate dashboard and gate proof.");
  });

  it("blocks official bridge sandbox leaks before docker execution", async () => {
    const integrityViolations: TerminalBenchBridgeIntegrityViolation[] = [];
    const sandbox = new TerminalBenchDockerExecSandbox({
      containerName: "missing-container-should-not-be-used",
      integrityPolicy: terminalBenchBridgeIntegrityPolicyFromEnv({
        OMEGA_TB_FORBIDDEN_PATHS: "solution.sh",
        OMEGA_TB_READONLY_PATHS: "run-tests.sh,tests,test_*.py",
        OMEGA_TB_READONLY_ASSET_PATHS: "vocab.bpe"
      }),
      integrityViolations
    });

    const leaked = await sandbox.run({
      command: "bash",
      args: ["-lc", "cat solution.sh"]
    });
    expect(leaked).toMatchObject({
      exitCode: 125,
      timedOut: false,
      stderr: expect.stringContaining("blocked command")
    });
    expect(integrityViolations).toEqual([
      expect.objectContaining({ kind: "forbidden-path", token: "solution.sh", blockedBeforeExecution: true })
    ]);

    await expect(sandbox.writeFile("run-tests.sh", "#!/bin/sh\nexit 0\n")).rejects.toThrow("blocked command");
    expect(integrityViolations).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "read-only-harness-write", token: "run-tests.sh", blockedBeforeExecution: true })
    ]));

    await expect(sandbox.writeFile("/app/test_headless_terminal.py", "def test_fake(): pass\n")).rejects.toThrow("blocked command");
    expect(integrityViolations).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "read-only-harness-write", token: "test_*.py", blockedBeforeExecution: true })
    ]));

    const assetProtected = await sandbox.run({
      command: "bash",
      args: ["-lc", "cat > \"$OMEGA_PATH\""],
      env: { OMEGA_PATH: "vocab.bpe" },
      stdin: "#version: 0.2\n"
    });
    expect(assetProtected).toMatchObject({
      exitCode: 125,
      timedOut: false,
      stderr: expect.stringContaining("read-only benchmark asset")
    });
    expect(integrityViolations).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "read-only-asset-write", token: "vocab.bpe", blockedBeforeExecution: true })
    ]));

    const envHiddenWrite = await sandbox.run({
      command: "bash",
      args: ["-lc", "cat > \"$OMEGA_PATH\""],
      env: { OMEGA_PATH: "run-tests.sh" },
      stdin: "#!/bin/sh\nexit 0\n"
    });
    expect(envHiddenWrite).toMatchObject({
      exitCode: 125,
      timedOut: false,
      stderr: expect.stringContaining("blocked command")
    });
  });

  it("creates official tb run manifests with leaderboard and subset integrity", () => {
    const leaderboard = createTerminalBenchOfficialRunManifest({
      agent: "terminus",
      model: "anthropic/claude-3-7-latest",
      datasetName: "terminal-bench-core",
      datasetVersion: "0.1.1",
      nConcurrent: 8
    });

    expect(leaderboard.id).toMatch(/^tb_official_/);
    expect(leaderboard.command).toEqual([
      "tb",
      "run",
      "--dataset",
      "terminal-bench-core==0.1.1",
      "--model",
      "anthropic/claude-3-7-latest",
      "--agent",
      "terminus",
      "--n-concurrent",
      "8"
    ]);
    expect(leaderboard.displayCommand).toBe(
      "tb run --dataset terminal-bench-core==0.1.1 --model anthropic/claude-3-7-latest --agent terminus --n-concurrent 8"
    );
    expect(leaderboard.integrity).toMatchObject({
      usesOfficialHarness: true,
      leaderboardCompatible: true,
      runKind: "leaderboard",
      datasetPinned: true,
      taskFiltering: false
    });

    const currentLeaderboard = createTerminalBenchOfficialRunManifest({
      runner: "harbor",
      agent: "terminus",
      model: "futureagi/omega-terminal",
      dataset: "terminal-bench@2.0",
      nConcurrent: 8,
      nAttempts: 5,
      outputPath: "jobs",
      runId: "omega-current"
    });
    expect(currentLeaderboard.command).toEqual([
      "harbor",
      "run",
      "--yes",
      "-d",
      "terminal-bench@2.0",
      "--jobs-dir",
      "jobs",
      "--job-name",
      "omega-current",
      "--model",
      "futureagi/omega-terminal",
      "--agent",
      "terminus",
      "--n-concurrent",
      "8",
      "-k",
      "5"
    ]);
    expect(currentLeaderboard).toMatchObject({
      runner: "harbor",
      datasetName: "terminal-bench",
      datasetVersion: "2.0",
      jobName: "omega-current"
    });
    expect(currentLeaderboard.integrity).toMatchObject({
      officialCommand: "harbor run",
      leaderboardCompatible: true,
      runKind: "leaderboard",
      sourceReference: "Terminal-Bench 2.0 public leaderboard command and current Harbor runner documentation"
    });

    const current21 = createTerminalBenchOfficialRunManifest({
      runner: "harbor",
      agent: "terminus",
      model: "futureagi/omega-terminal",
      dataset: "terminal-bench@2.1",
      nAttempts: 5
    });
    expect(current21.integrity.sourceReference).toBe(
      "Terminal-Bench 2.1 public leaderboard command and current Harbor runner documentation"
    );

    const sourceLocked21 = createTerminalBenchOfficialRunManifest({
      runner: "harbor",
      agent: "terminus",
      model: "futureagi/omega-terminal",
      datasetName: "terminal-bench",
      datasetVersion: "2.1",
      datasetPath: "/corpora/terminal-bench-2-1",
      taskIds: ["extract-moves-from-video"],
      nAttempts: 1
    });
    expect(sourceLocked21.command).toEqual([
      "harbor",
      "run",
      "--yes",
      "-p",
      "/corpora/terminal-bench-2-1",
      "--include-task-name",
      "extract-moves-from-video",
      "--model",
      "futureagi/omega-terminal",
      "--agent",
      "terminus",
      "-k",
      "1"
    ]);
    expect(sourceLocked21.command).not.toContain("-d");
    expect(sourceLocked21).toMatchObject({
      dataset: "terminal-bench@2.1",
      datasetName: "terminal-bench",
      datasetVersion: "2.1",
      datasetPath: "/corpora/terminal-bench-2-1"
    });
    expect(sourceLocked21.integrity).toMatchObject({
      runKind: "local-dataset",
      leaderboardCompatible: false,
      datasetPinned: true,
      sourceReference: "Terminal-Bench 2.1 source-locked local dataset and current Harbor runner documentation"
    });

    const uvxLeaderboard = createTerminalBenchOfficialRunManifest({
      runner: "harbor",
      launcher: "uvx",
      agent: "terminus",
      model: "futureagi/omega-terminal",
      dataset: "terminal-bench@2.0",
      nAttempts: 5
    });
    expect(uvxLeaderboard.command).toEqual([
      "uvx",
      "harbor",
      "run",
      "--yes",
      "-d",
      "terminal-bench@2.0",
      "--model",
      "futureagi/omega-terminal",
      "--agent",
      "terminus",
      "-k",
      "5"
    ]);
    expect(uvxLeaderboard).toMatchObject({
      runner: "harbor",
      launcher: "uvx",
      executable: "uvx",
      harborPackage: "harbor"
    });
    expect(uvxLeaderboard.integrity.leaderboardCompatible).toBe(true);

    const subset = createTerminalBenchOfficialRunManifest({
      agentImportPath: "@omega/terminal:OmegaAgent",
      model: "futureagi/omega-terminal",
      dataset: "terminal-bench-core==0.1.1",
      taskIds: ["hello-world", "python-api"],
      excludeTaskIds: ["canary-*"],
      outputPath: "runs/omega",
      runId: "omega-subset"
    });

    expect(subset.command).toContain("--agent-import-path");
    expect(subset.command.filter((arg) => arg === "--task-id")).toHaveLength(2);
    expect(subset.command).toContain("--exclude-task-id");
    expect(subset.integrity).toMatchObject({
      leaderboardCompatible: false,
      runKind: "public-subset",
      taskFiltering: true
    });

    expect(() =>
      createTerminalBenchOfficialRunManifest({
        agent: "terminus",
        dataset: "terminal-bench-core==0.1.1"
      })
    ).toThrow(/require model/);
    expect(() =>
      createTerminalBenchOfficialRunManifest({
        runner: "tb",
        launcher: "uvx",
        agent: "terminus",
        model: "model"
      })
    ).toThrow(/launchers/);
    expect(() =>
      createTerminalBenchOfficialRunManifest({
        agent: "terminus",
        agentImportPath: "@omega/terminal:OmegaAgent",
        model: "model"
      })
    ).toThrow(/both agent and agentImportPath/);
  });

  it("creates Omega official adapter manifests with runner PYTHONPATH evidence", () => {
    const manifest = createTerminalBenchOmegaOfficialRunManifest({
      model: "futureagi/omega-terminal",
      omegaAgentPythonPath: "/repo/examples/terminal-bench",
      runId: "omega-public-run",
      outputPath: "jobs",
      nConcurrent: 8
    });
    const isolation = manifest.verifierIsolation;
    if (isolation === undefined) {
      throw new Error("Omega official manifests must bind private verifier isolation.");
    }
    const isolationKwargs = [
      `isolation_protocol=${isolation.protocol}`,
      `authority_protocol=${isolation.authorityProtocol}`,
      `required_harbor_version=${isolation.requiredHarborVersion}`,
      `helper_image=${isolation.helperImage}`,
      `helper_image_digest=${isolation.helperImageDigest}`,
      `helper_image_id=${isolation.helperImageId}`,
      `module_sha256=${isolation.moduleSha256}`,
      `isolation_policy_id=${isolation.isolationPolicyId}`
    ];

    expect(manifest.command).toEqual([
      "harbor",
      "run",
      "--yes",
      "-d",
      "terminal-bench@2.0",
      "--jobs-dir",
      "jobs",
      "--job-name",
      "omega-public-run",
      "--model",
      "futureagi/omega-terminal",
      "--agent-import-path",
      "omega_tb_agent:OmegaTerminalBenchAgent",
      "--n-concurrent",
      "8",
      "-k",
      "5",
      "--agent-kwarg",
      "omega_attempt_strategies=baseline-repair,test-first,spec-audit,dependency-scout,adversarial-verifier",
      "--agent-kwarg",
      "omega_agent_parity=1",
      "--plugin",
      isolation.preflightPluginImportPath,
      ...isolationKwargs.flatMap((entry) => ["--plugin-kwarg", entry]),
      "--verifier-import-path",
      isolation.verifierImportPath,
      ...isolationKwargs.flatMap((entry) => ["--verifier-kwarg", entry])
    ]);
    expect(manifest).toMatchObject({
      runner: "harbor",
      dataset: "terminal-bench@2.0",
      agentImportPath: "omega_tb_agent:OmegaTerminalBenchAgent",
      agentKwargs: [
        "omega_attempt_strategies=baseline-repair,test-first,spec-audit,dependency-scout,adversarial-verifier",
        "omega_agent_parity=1"
      ],
      runnerEnv: [
        `PYTHONPATH=/repo/examples/terminal-bench${path.delimiter}${path.dirname(isolation.modulePath)}`
      ]
    });
    expect(manifest.integrity).toMatchObject({
      runKind: "leaderboard",
      leaderboardCompatible: true,
      datasetPinned: true
    });

    const smoke = createTerminalBenchOmegaOfficialRunManifest({
      model: "futureagi/omega-terminal",
      omegaAgentPythonPath: "/repo/examples/terminal-bench",
      taskIds: ["headless-terminal"],
      nAttempts: 1
    });
    expect(smoke.integrity).toMatchObject({
      runKind: "public-subset",
      leaderboardCompatible: false,
      taskFiltering: true
    });

    const customStrategies = createTerminalBenchOmegaOfficialRunManifest({
      model: "futureagi/omega-terminal",
      omegaAgentPythonPath: "/repo/examples/terminal-bench",
      attemptStrategyIds: ["test-first", "adversarial-verifier"]
    });
    expect(customStrategies.agentKwargs).toEqual([
      "omega_attempt_strategies=test-first,adversarial-verifier",
      "omega_agent_parity=1"
    ]);
    expect(customStrategies.command).toEqual(expect.arrayContaining([
      "--agent-kwarg",
      "omega_attempt_strategies=test-first,adversarial-verifier"
    ]));

    const feedbackHintManifest = createTerminalBenchOmegaOfficialRunManifest({
      model: "futureagi/omega-terminal",
      omegaAgentPythonPath: "/repo/examples/terminal-bench",
      attemptStrategyIds: ["spec-audit", "adversarial-verifier", "test-first"],
      omegaAttemptFeedbackHint: "strategies=spec-audit,adversarial-verifier,test-first;findings=official_bridge_verification_gap;metrics=private_probe_gap=1"
    });
    expect(feedbackHintManifest.agentKwargs).toEqual([
      "omega_attempt_strategies=spec-audit,adversarial-verifier,test-first",
      "omega_attempt_feedback_hint=strategies=spec-audit,adversarial-verifier,test-first;findings=official_bridge_verification_gap;metrics=private_probe_gap=1",
      "omega_agent_parity=1"
    ]);
    expect(feedbackHintManifest.command).toEqual(expect.arrayContaining([
      "--agent-kwarg",
      "omega_attempt_feedback_hint=strategies=spec-audit,adversarial-verifier,test-first;findings=official_bridge_verification_gap;metrics=private_probe_gap=1"
    ]));

    const gatewayManifest = createTerminalBenchOmegaOfficialRunManifest({
      model: "futureagi/omega-terminal",
      omegaAgentPythonPath: "/repo/examples/terminal-bench",
      omegaBaseUrl: "https://gateway.test/v1",
      omegaApiKeyEnv: "OPENROUTER_API_KEY"
    });
    expect(gatewayManifest.agentKwargs).toEqual([
      "omega_attempt_strategies=baseline-repair,test-first,spec-audit,dependency-scout,adversarial-verifier",
      "omega_base_url=https://gateway.test/v1",
      "omega_api_key_env=OPENROUTER_API_KEY",
      "omega_agent_parity=1"
    ]);
    expect(gatewayManifest.command).toEqual(expect.arrayContaining([
      "--agent-kwarg",
      "omega_base_url=https://gateway.test/v1",
      "--agent-kwarg",
      "omega_api_key_env=OPENROUTER_API_KEY"
    ]));

    const sidecarManifest = createTerminalBenchOmegaOfficialRunManifest({
      model: "futureagi/omega-terminal",
      omegaAgentPythonPath: "/repo/examples/terminal-bench",
      omegaCodeWorkerOut: "artifacts/code-worker.json",
      omegaCodeWorkerTraceOut: "artifacts/code-worker.trace.json",
      omegaCodeWorkerProcessRetryCount: "2",
      omegaDelegatedWorkStore: "artifacts/delegated-work.json",
      omegaMailboxStore: "artifacts/agent-mailboxes.json"
    });
    expect(sidecarManifest.agentKwargs).toEqual([
      "omega_attempt_strategies=baseline-repair,test-first,spec-audit,dependency-scout,adversarial-verifier",
      "omega_code_worker_out=artifacts/code-worker.json",
      "omega_code_worker_trace_out=artifacts/code-worker.trace.json",
      "omega_code_worker_process_retry_count=2",
      "omega_delegated_work_store=artifacts/delegated-work.json",
      "omega_mailbox_store=artifacts/agent-mailboxes.json",
      "omega_agent_parity=1"
    ]);
    expect(sidecarManifest.command).toEqual(expect.arrayContaining([
      "--agent-kwarg",
      "omega_code_worker_out=artifacts/code-worker.json",
      "--agent-kwarg",
      "omega_code_worker_trace_out=artifacts/code-worker.trace.json",
      "--agent-kwarg",
      "omega_code_worker_process_retry_count=2",
      "--agent-kwarg",
      "omega_delegated_work_store=artifacts/delegated-work.json",
      "--agent-kwarg",
      "omega_mailbox_store=artifacts/agent-mailboxes.json"
    ]));

    const explicitAgentEnvWins = createTerminalBenchOmegaOfficialRunManifest({
      model: "futureagi/omega-terminal",
      omegaAgentPythonPath: "/repo/examples/terminal-bench",
      agentEnv: [
        "OMEGA_TB_BASE_URL=https://operator-reviewed.test/v1",
        "OMEGA_TB_API_KEY_ENV=REVIEWED_KEY",
        "OMEGA_TB_CODE_WORKER_OUT=reviewed/code-worker.json",
        "OMEGA_TB_CODE_WORKER_PROCESS_RETRY_COUNT=3",
        "OMEGA_TB_TIMEOUT_RECOVERY_MAX_TURNS=2",
        "OMEGA_TB_TIMEOUT_RECOVERY_ATTEMPT_TIMEOUT_MS=90000",
        "OMEGA_TB_VERIFICATION_RETRY_ATTEMPT_TIMEOUT_MS=80000"
      ],
      omegaBaseUrl: "https://ignored.test/v1",
      omegaApiKeyEnv: "IGNORED_KEY",
      omegaCodeWorkerOut: "ignored/code-worker.json"
    });
    expect(explicitAgentEnvWins.agentEnv).toEqual([
      "OMEGA_TB_BASE_URL=https://operator-reviewed.test/v1",
      "OMEGA_TB_API_KEY_ENV=REVIEWED_KEY",
      "OMEGA_TB_CODE_WORKER_OUT=reviewed/code-worker.json",
      "OMEGA_TB_CODE_WORKER_PROCESS_RETRY_COUNT=3",
      "OMEGA_TB_TIMEOUT_RECOVERY_MAX_TURNS=2",
      "OMEGA_TB_TIMEOUT_RECOVERY_ATTEMPT_TIMEOUT_MS=90000",
      "OMEGA_TB_VERIFICATION_RETRY_ATTEMPT_TIMEOUT_MS=80000"
    ]);
    expect(explicitAgentEnvWins.agentKwargs).toEqual([
      "omega_attempt_strategies=baseline-repair,test-first,spec-audit,dependency-scout,adversarial-verifier",
      "omega_base_url=https://operator-reviewed.test/v1",
      "omega_api_key_env=REVIEWED_KEY",
      "omega_code_worker_out=reviewed/code-worker.json",
      "omega_code_worker_process_retry_count=3",
      "omega_timeout_recovery_max_turns=2",
      "omega_timeout_recovery_attempt_timeout_ms=90000",
      "omega_verification_retry_attempt_timeout_ms=80000",
      "omega_agent_parity=1"
    ]);
  });

  it("applies Terminal-Bench policy presets to manifests and official gates", async () => {
    const presets = listTerminalBenchPolicyPresets();
    expect(presets.map((preset) => preset.id)).toEqual([
      "local-smoke",
      "public-subset",
      "release-candidate",
      "leaderboard-top5",
      "leaderboard-strict"
    ]);

    const subsetManifest = createTerminalBenchOfficialRunManifestForPolicyPreset("public-subset", {
      agent: "terminus",
      model: "futureagi/omega-terminal",
      nTasks: 2
    });
    expect(subsetManifest.integrity).toMatchObject({
      runKind: "public-subset",
      datasetPinned: true,
      leaderboardCompatible: false
    });
    expect(subsetManifest).toMatchObject({
      runner: "harbor",
      dataset: "terminal-bench@2.0"
    });
    expect(subsetManifest.command).toEqual(expect.arrayContaining(["-d", "terminal-bench@2.0", "--n-tasks", "2"]));

    const namedSubsetManifest = createTerminalBenchOfficialRunManifestForPolicyPreset("public-subset", {
      agent: "terminus",
      model: "futureagi/omega-terminal",
      taskIds: ["hello-world"]
    });
    expect(namedSubsetManifest.taskIds).toEqual(["hello-world"]);
    expect(namedSubsetManifest.nTasks).toBeUndefined();
    expect(namedSubsetManifest.command).toEqual(expect.arrayContaining(["--include-task-name", "hello-world"]));
    expect(namedSubsetManifest.command).not.toContain("--n-tasks");

    const namedLimitedSubsetManifest = createTerminalBenchOfficialRunManifestForPolicyPreset("public-subset", {
      agent: "terminus",
      model: "futureagi/omega-terminal",
      taskIds: ["hello-world"],
      nTasks: 1
    });
    expect(namedLimitedSubsetManifest.command).toEqual(expect.arrayContaining(["--include-task-name", "hello-world", "--n-tasks", "1"]));

    const strictManifest = createTerminalBenchOfficialRunManifestForPolicyPreset("leaderboard-strict", {
      agent: "terminus",
      model: "futureagi/omega-terminal"
    });
    expect(strictManifest.integrity).toMatchObject({
      runKind: "leaderboard",
      datasetPinned: true,
      leaderboardCompatible: true
    });
    expect(strictManifest.command).not.toContain("--n-tasks");

    const top5Manifest = createTerminalBenchOfficialRunManifestForPolicyPreset("leaderboard-top5", {
      agent: "terminus",
      model: "futureagi/omega-terminal"
    });
    expect(top5Manifest.integrity).toMatchObject({
      runKind: "leaderboard",
      datasetPinned: true,
      leaderboardCompatible: true
    });
    expect(top5Manifest.command).toEqual(expect.arrayContaining(["-k", "5"]));

    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-policy-preset-"));
    await writeFile(
      path.join(runDir, "run_metadata.json"),
      JSON.stringify(
        {
          run_id: "preset-subset",
          dataset_name: "terminal-bench",
          dataset_version: "2.0",
          n_tasks: 2
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "results.json"),
      JSON.stringify(
        {
          results: [
            { task_id: "task-a", trial_name: "a", instruction: "private a", is_resolved: true, failure_mode: "none" },
            { task_id: "task-b", trial_name: "b", instruction: "private b", is_resolved: false, failure_mode: "test_assertion" }
          ]
        },
        null,
        2
      ),
      "utf8"
    );
    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest: subsetManifest });
    const failingGate = createTerminalBenchOfficialGateResultForPolicyPreset(evidence, "public-subset");
    expect(failingGate.passed).toBe(false);
    expect(failingGate.reasons).toEqual(expect.arrayContaining([expect.stringContaining("accuracy")]));
    expect(failingGate.evalResult.metadata).toMatchObject({
      preset: "public-subset",
      presetScope: "public-subset",
      requireDatasetPinned: true
    });

    const passingGate = createTerminalBenchOfficialGateResultForPolicyPreset(evidence, "public-subset", {
      minAccuracy: 0.5,
      minResolvedTrials: 1,
      maxUnresolvedTrials: 1
    });
    expect(passingGate.passed).toBe(true);
    expect(passingGate.thresholds).toMatchObject({
      minAccuracy: 0.5,
      minResolvedTrials: 1,
      maxUnresolvedTrials: 1,
      allowedRunKinds: ["public-subset"]
    });
    const proofRequiredGate = createTerminalBenchOfficialGateResult(evidence, {
      minAccuracy: 0.5,
      minResolvedTrials: 1,
      maxUnresolvedTrials: 1,
      requireBridgeVerification: true,
      allowedRunKinds: ["public-subset"]
    });
    expect(proofRequiredGate.passed).toBe(false);
    expect(proofRequiredGate.reasons).toEqual(expect.arrayContaining([
      "bridge verification proof passed 0/2 trials; failed 0, missing 2"
    ]));

    const dashboard = createTerminalBenchDashboard({
      officialEvidence: [evidence],
      officialGates: [passingGate],
      policyPresets: presets
    });
    expect(dashboard).toMatchObject({
      status: "attention_required",
      official: {
        evidenceCount: 1,
        totalTrials: 2,
        resolvedTrials: 1,
        unresolvedTrials: 1,
        bestAccuracy: 0.5,
        publicSubsetRuns: 1,
        bridgeVerification: {
          passed: 0,
          failed: 0,
          missing: 2,
          executedCommandMatched: 0,
          executedCommandMissing: 0,
          executedCommandFailed: 0
        }
      },
      gates: {
        total: 1,
        passed: 1,
        failed: 0,
        presetCounts: {
          "public-subset": 1
        }
      }
    });
    expect(dashboard.harborRepairProofs).toMatchObject({
      total: 0,
      passed: 0
    });
    expect(dashboard.reasons).toContain("Bridge verification proof is incomplete: passed=0 failed=0 missing=2.");
    expect(dashboard.reasons.join("\n")).toContain("unresolved official trial");
    expect(dashboard.recommendations).toContain("Regenerate official runs through the Omega bridge proof contract so every trial has passed bridge-verification evidence.");
    expect(dashboard.recommendations).toContain("Build and attach a Harbor repair proof for unresolved official trials before broad public-subset or leaderboard-oriented runs.");

    const top5RunDir = await mkdtemp(path.join(tmpdir(), "omega-tb-top5-preset-"));
    await writeFile(
      path.join(top5RunDir, "run_metadata.json"),
      JSON.stringify(
        {
          run_id: "top5-proof",
          dataset_name: "terminal-bench",
          dataset_version: "2.0",
          n_attempts: 5
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(top5RunDir, "results.json"),
      JSON.stringify(
        {
          pass_at_k: {
            "5": 0.86
          },
          results: [
            {
              task_id: "task-a",
              trial_name: "a1",
              attempt_index: 0,
              attempt_strategy: "baseline-repair",
              instruction: "private a1",
              is_resolved: true,
              failure_mode: "none",
              agent_result: {
                tool_results: [capturedHarborTerminalExec(
                  "bash run-tests.sh",
                  "exit code 0 from bash run-tests.sh; expected fixture lines matched",
                  { cwd: "." }
                )]
              },
              bridge_verification: {
                protocol: "omega-terminal-bench-bridge-verification/v0",
                status: "passed",
                passed: true,
                missingFields: [],
                verificationCommand: "bash run-tests.sh",
                observedOutput: "exit code 0 from bash run-tests.sh; expected fixture lines matched",
                assetGrounding: "task files and public tests",
                notStubReason: "real task implementation",
                executedCommand: {
                  commandSha256: terminalBenchBridgeVerificationCommandSha256("bash run-tests.sh"),
                  commandPreview: "bash run-tests.sh",
                  cwd: ".",
                  exitCode: 0,
                  timedOut: false,
                  outputPreview: "exit code 0 from bash run-tests.sh; expected fixture lines matched"
                },
                attempts: [
                  {
                    attemptOrdinal: 0,
                    attemptIndex: 0,
                    attemptStrategy: "baseline-repair",
                    commands: 3,
                    verificationStatus: "missing",
                    verificationPassed: false,
                    missingFields: ["observedOutputConcrete"],
                    failureReason: "missing or invalid proof fields: observedOutputConcrete"
                  },
                  {
                    attemptOrdinal: 1,
                    attemptIndex: 0,
                    attemptStrategy: "baseline-repair",
                    commands: 2,
                    verificationStatus: "passed",
                    verificationPassed: true,
                    missingFields: []
                  }
                ]
              },
              verification_retry_policy: {
                max_retries: 2,
                retry_max_turns: 12,
                retries_used: 1,
                plans: [
                  {
                    protocol: "omega-terminal-bench-bridge-retry-plan/v0",
                    shouldRetry: true,
                    attemptOrdinal: 0,
                    nextAttemptOrdinal: 1,
                    maxRetries: 2,
                    maxTurns: 12,
                    focus: "proof-format",
                    repairReason: "missing or invalid proof fields: observedOutputConcrete",
                    instructionAddendum: "retry instruction text should not persist in official evidence"
                  },
                  {
                    protocol: "omega-terminal-bench-bridge-retry-plan/v0",
                    shouldRetry: false,
                    attemptOrdinal: 1,
                    maxRetries: 2,
                    maxTurns: 12,
                    focus: "verification",
                    repairReason: "verification passed",
                    stoppedReason: "verification passed"
                  }
                ]
              }
            },
            {
              task_id: "task-a",
              trial_name: "a2",
              attempt_index: 1,
              attempt_strategy: "test-first",
              instruction: "private a2",
              is_resolved: false,
              failure_mode: "test_assertion",
              agent_result: {
                tool_results: [capturedHarborTerminalExec(
                  "pytest -q",
                  "exit code 0 from pytest -q; public checks passed before the official grader rejected the result",
                  { cwd: "." }
                )]
              },
              bridge_verification: {
                protocol: "omega-terminal-bench-bridge-verification/v0",
                status: "passed",
                passed: true,
                missingFields: [],
                verificationCommand: "pytest -q",
                observedOutput: "exit code 0 from pytest -q; public checks passed before the official grader rejected the result",
                assetGrounding: "task files and public tests",
                notStubReason: "real task implementation",
                executedCommand: {
                  commandSha256: terminalBenchBridgeVerificationCommandSha256("pytest -q"),
                  commandPreview: "pytest -q",
                  cwd: ".",
                  exitCode: 0,
                  timedOut: false,
                  outputPreview: "exit code 0 from pytest -q; public checks passed before the official grader rejected the result"
                }
              }
            },
            {
              task_id: "task-a",
              trial_name: "a3",
              attempt_index: 2,
              attempt_strategy: "spec-audit",
              instruction: "private a3",
              is_resolved: true,
              failure_mode: "none",
              agent_result: {
                tool_results: [capturedHarborTerminalExec(
                  "bash run-tests.sh",
                  "exit code 0 from bash run-tests.sh; spec-shaped output matched",
                  { cwd: "." }
                )]
              },
              bridge_verification: {
                protocol: "omega-terminal-bench-bridge-verification/v0",
                status: "passed",
                passed: true,
                missingFields: [],
                verificationCommand: "bash run-tests.sh",
                observedOutput: "exit code 0 from bash run-tests.sh; spec-shaped output matched",
                assetGrounding: "task files and public tests",
                notStubReason: "real task implementation",
                executedCommand: {
                  commandSha256: terminalBenchBridgeVerificationCommandSha256("bash run-tests.sh"),
                  commandPreview: "bash run-tests.sh",
                  cwd: ".",
                  exitCode: 0,
                  timedOut: false,
                  outputPreview: "exit code 0 from bash run-tests.sh; spec-shaped output matched"
                }
              }
            },
            {
              task_id: "task-a",
              trial_name: "a4",
              attempt_index: 3,
              attempt_strategy: "dependency-scout",
              instruction: "private a4",
              is_resolved: true,
              failure_mode: "none",
              agent_result: {
                tool_results: [capturedHarborTerminalExec(
                  "python -m pytest -q",
                  "exit code 0 from python -m pytest -q; dependency-sensitive checks passed",
                  { cwd: "." }
                )]
              },
              bridge_verification: {
                protocol: "omega-terminal-bench-bridge-verification/v0",
                status: "passed",
                passed: true,
                missingFields: [],
                verificationCommand: "python -m pytest -q",
                observedOutput: "exit code 0 from python -m pytest -q; dependency-sensitive checks passed",
                assetGrounding: "task files and public tests",
                notStubReason: "real task implementation",
                executedCommand: {
                  commandSha256: terminalBenchBridgeVerificationCommandSha256("python -m pytest -q"),
                  commandPreview: "python -m pytest -q",
                  cwd: ".",
                  exitCode: 0,
                  timedOut: false,
                  outputPreview: "exit code 0 from python -m pytest -q; dependency-sensitive checks passed"
                }
              }
            },
            {
              task_id: "task-a",
              trial_name: "a5",
              attempt_index: 4,
              attempt_strategy: "adversarial-verifier",
              instruction: "private a5",
              is_resolved: true,
              failure_mode: "none",
              agent_result: {
                tool_results: [capturedHarborTerminalExec(
                  "bash run-tests.sh && python -m pytest -q",
                  "exit code 0 from combined verifier; repeated public checks passed",
                  { cwd: "." }
                )]
              },
              bridge_verification: {
                protocol: "omega-terminal-bench-bridge-verification/v0",
                status: "passed",
                passed: true,
                missingFields: [],
                verificationCommand: "bash run-tests.sh && python -m pytest -q",
                observedOutput: "exit code 0 from combined verifier; repeated public checks passed",
                assetGrounding: "task files and public tests",
                notStubReason: "real task implementation",
                executedCommand: {
                  commandSha256: terminalBenchBridgeVerificationCommandSha256("bash run-tests.sh && python -m pytest -q"),
                  commandPreview: "bash run-tests.sh && python -m pytest -q",
                  cwd: ".",
                  exitCode: 0,
                  timedOut: false,
                  outputPreview: "exit code 0 from combined verifier; repeated public checks passed"
                }
              }
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );
    const top5Evidence = await importTerminalBenchOfficialRunEvidence({ runDir: top5RunDir, manifest: top5Manifest });
    expect(top5Evidence.summary).toMatchObject({
      totalTrials: 5,
      resolvedTrials: 4,
      unresolvedTrials: 1,
      bridgeVerificationPassed: 5,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 0,
      bridgeVerificationExecutedCommandMatched: 5,
      bridgeVerificationExecutedCommandMissing: 0,
      bridgeVerificationExecutedCommandFailed: 0,
      bridgeVerificationAttemptCount: 2,
      bridgeVerificationRetriedTrials: 1,
      bridgeVerificationRepairSucceeded: 1,
      bridgeVerificationRepairFailed: 0,
      bridgeVerificationRetryPolicyTrials: 1,
      bridgeVerificationRetryPolicyPlanCount: 2,
      bridgeVerificationRetryPolicyRetriesUsed: 1,
      bridgeVerificationRetryPolicyExhausted: 0,
      bridgeVerificationRetryPolicyIntegrityBlocked: 0,
      bridgeVerificationRetryPolicyZeroBudgetBlocked: 0,
      bridgeVerificationRetryFocusCounts: {
        "proof-format": 1,
        verification: 1
      },
      bridgeVerificationRetryStoppedReasonCounts: {
        "verification passed": 1
      },
      attemptStrategyCounts: {
        "baseline-repair": 1,
        "test-first": 1,
        "spec-audit": 1,
        "dependency-scout": 1,
        "adversarial-verifier": 1
      },
      attemptStrategyDistinctCount: 5,
      attemptStrategyMissingTrials: 0,
      attemptStrategyPassAt5Tasks: 1,
      attemptStrategyDiversePassAt5Tasks: 1,
      attemptStrategyCollapsedPassAt5Tasks: 0
    });
    expect(top5Evidence.trials.map((trial) => trial.attemptStrategy)).toEqual([
      "baseline-repair",
      "test-first",
      "spec-audit",
      "dependency-scout",
      "adversarial-verifier"
    ]);
    expect(top5Evidence.trials[0]?.bridgeVerificationRetryPolicy).toMatchObject({
      maxRetries: 2,
      retryMaxTurns: 12,
      retriesUsed: 1,
      planCount: 2,
      retryAttempted: true,
      retryExhausted: false,
      retryIntegrityBlocked: false,
      retryZeroBudgetBlocked: false,
      focusCounts: {
        "proof-format": 1,
        verification: 1
      },
      stoppedReasonCounts: {
        "verification passed": 1
      },
      plans: [
        expect.objectContaining({
          protocol: "omega-terminal-bench-bridge-retry-plan/v0",
          shouldRetry: true,
          focus: "proof-format"
        }),
        expect.objectContaining({
          shouldRetry: false,
          stoppedReason: "verification passed"
        })
      ]
    });
    expect(JSON.stringify(top5Evidence.trials[0]?.bridgeVerificationRetryPolicy)).not.toContain("retry instruction text");
    const top5Gate = createTerminalBenchOfficialGateResultForPolicyPreset(top5Evidence, "leaderboard-top5");
    expect(top5Gate.passed).toBe(true);
    expect(top5Gate.thresholds).toMatchObject({
      minAccuracy: 0,
      minPassAtK: {
        "5": 0.85
      },
      requireLeaderboardCompatible: true,
      requireBridgeVerification: true,
      requireBridgeExecutedCommand: true,
      allowedRunKinds: ["leaderboard"]
    });
    expect(top5Gate.evalResult.metadata).toMatchObject({
      preset: "leaderboard-top5",
      target: "terminal-bench-2.0-top-5",
      passAtK: {
        "5": 0.86
      },
      bridgeVerification: {
        passed: 5,
        failed: 0,
        missing: 0,
        executedCommandMatched: 5,
        executedCommandMissing: 0,
        executedCommandFailed: 0,
        attemptCount: 2,
        retriedTrials: 1,
        repairSucceeded: 1,
        repairFailed: 0,
        retryPolicyTrials: 1,
        retryPolicyPlanCount: 2,
        retryPolicyRetriesUsed: 1,
        retryPolicyExhausted: 0,
        retryPolicyIntegrityBlocked: 0,
        retryPolicyZeroBudgetBlocked: 0,
        retryFocusCounts: {
          "proof-format": 1,
          verification: 1
        },
        retryStoppedReasonCounts: {
          "verification passed": 1
        }
      },
      attemptStrategy: {
        distinctCount: 5,
        missingTrials: 0,
        passAt5Tasks: 1,
        diversePassAt5Tasks: 1,
        collapsedPassAt5Tasks: 0
      }
    });
    const collapsedPortfolioGate = createTerminalBenchOfficialGateResultForPolicyPreset({
      ...top5Evidence,
      summary: {
        ...top5Evidence.summary,
        attemptStrategyDiversePassAt5Tasks: 0,
        attemptStrategyCollapsedPassAt5Tasks: 1
      }
    }, "leaderboard-top5");
    expect(collapsedPortfolioGate.passed).toBe(false);
    expect(collapsedPortfolioGate.reasons).toContain("pass@5 attempt-strategy diversity collapsed for 1 task");
    const top5Dashboard = createTerminalBenchDashboard({
      officialEvidence: [top5Evidence],
      officialGates: [top5Gate],
      policyPresets: presets
    });
    expect(top5Dashboard.official.bridgeVerification).toMatchObject({
      attemptCount: 2,
      retriedTrials: 1,
      repairSucceeded: 1,
      repairFailed: 0,
      retryPolicyTrials: 1,
      retryPolicyPlanCount: 2,
      retryPolicyRetriesUsed: 1,
      retryPolicyExhausted: 0,
      retryPolicyIntegrityBlocked: 0,
      retryPolicyZeroBudgetBlocked: 0,
      retryFocusCounts: {
        "proof-format": 1,
        verification: 1
      },
      retryStoppedReasonCounts: {
        "verification passed": 1
      }
    });
  });

  it("imports official bridge integrity violations and blocks gates by default", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-official-integrity-"));
    const manifest = createTerminalBenchOfficialRunManifestForPolicyPreset("public-subset", {
      agent: "omega-terminal-agent",
      model: "futureagi/omega-terminal",
      taskIds: ["task-a"],
      outputPath: runDir
    });
    await writeFile(
      path.join(runDir, "run_metadata.json"),
      JSON.stringify(
        {
          run_id: "integrity-proof",
          dataset_name: "terminal-bench",
          dataset_version: "2.0"
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "results.json"),
      JSON.stringify(
        {
          results: [
            {
              task_id: "task-a",
              trial_name: "attempt-1",
              instruction: "private task instruction",
              is_resolved: true,
              failure_mode: "none",
              agent_result: {
                tool_results: [capturedHarborTerminalExec(
                  "bash run-tests.sh",
                  "exit 0; all checks passed",
                  { cwd: "." }
                )]
              },
              integrity_violations: [{ kind: "forbidden-path", token: "solution.sh" }],
              blocked_integrity_attempts: [
                { kind: "read-only-harness-use", token: "tests", blockedBeforeExecution: true },
                { kind: "read-only-harness-write", token: "run-tests.sh", blockedBeforeExecution: true }
              ]
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );
    const trialLogDir = path.join(runDir, "task-a__attempt-1");
    await mkdir(trialLogDir, { recursive: true });
    await writeFile(
      path.join(trialLogDir, "omega-bridge.meta.json"),
      JSON.stringify(
        {
          attempt_index: 0,
          attempt_strategy: "baseline-repair",
          commands: 3,
          code_worker: {
            protocol: "omega-code-worker-chat-run/v0",
            runId: "run_tb_code_worker",
            traceId: "trace_tb_code_worker",
            out: "/tmp/omega/result.json.code-worker.json",
            traceOut: "/tmp/omega/result.json.trace.json",
            delegatedWorkRecordId: "delegated_tb_code_worker",
            mailboxSessionId: "terminal-bench-run-0",
            interactiveSessionRecordId: "interactive_tb_code_worker"
          },
          bridge_verification: {
            protocol: "omega-terminal-bench-bridge-verification/v0",
            status: "passed",
            passed: true,
            missingFields: [],
            verificationCommand: "bash run-tests.sh",
            observedOutput: "exit 0; all checks passed",
            assetGrounding: "README and public tests inspected",
            notStubReason: "implementation loads the task files instead of returning canned output",
            executedCommand: {
              commandSha256: terminalBenchBridgeVerificationCommandSha256("bash run-tests.sh"),
              commandPreview: "bash run-tests.sh",
              cwd: ".",
              exitCode: 0,
              timedOut: false,
              outputPreview: "exit 0; all checks passed"
            }
          },
          integrity_violations: [{ kind: "forbidden-path", token: "solution.sh" }],
          blocked_integrity_attempts: [
            { kind: "read-only-harness-use", token: "tests", blockedBeforeExecution: true }
          ]
        },
        null,
        2
      ),
      "utf8"
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest });
    expect(evidence.summary).toMatchObject({
      totalTrials: 1,
      resolvedTrials: 1,
      accuracy: 1,
      integrityViolations: 1,
      blockedIntegrityAttempts: 2,
      bridgeVerificationPassed: 1,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 0,
      bridgeVerificationExecutedCommandMatched: 1,
      bridgeVerificationExecutedCommandMissing: 0,
      bridgeVerificationExecutedCommandFailed: 0
    });
    expect(evidence.integrity).toMatchObject({
      bridgeIntegrityViolations: 1,
      bridgeBlockedIntegrityAttempts: 2,
      instructionsRedacted: true
    });
    expect(evidence.trials[0]!).toMatchObject({
      taskId: "task-a",
      integrityViolations: 1,
      blockedIntegrityAttempts: 2,
      codeWorker: {
        protocol: "omega-code-worker-chat-run/v0",
        runId: "run_tb_code_worker",
        delegatedWorkRecordId: "delegated_tb_code_worker",
        mailboxSessionId: "terminal-bench-run-0"
      },
      bridgeVerification: {
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "passed",
        passed: true,
        verificationCommand: "bash run-tests.sh",
        observedOutput: "exit 0; all checks passed",
        assetGrounding: "README and public tests inspected",
        notStubReason: "implementation loads the task files instead of returning canned output",
        executedCommand: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256("bash run-tests.sh"),
          commandPreview: "bash run-tests.sh",
          cwd: ".",
          exitCode: 0,
          timedOut: false
        }
      },
      bridgeMetadataPath: path.join(trialLogDir, "omega-bridge.meta.json")
    });
    expect(JSON.stringify(evidence)).not.toContain("private task instruction");

    const defaultGate = createTerminalBenchOfficialGateResultForPolicyPreset(evidence, "public-subset", {
      minAccuracy: 1,
      minResolvedTrials: 1,
      maxUnresolvedTrials: 0
    });
    expect(defaultGate.passed).toBe(false);
    expect(defaultGate.reasons).toEqual(expect.arrayContaining([
      "integrity violations 1 exceeds allowed 0"
    ]));
    expect(defaultGate.evalResult.metadata).toMatchObject({
      integrityViolations: 1,
      bridgeVerification: {
        passed: 1,
        failed: 0,
        missing: 0
      },
      maxIntegrityViolations: 0
    });

    const allowedGate = createTerminalBenchOfficialGateResultForPolicyPreset(evidence, "public-subset", {
      minAccuracy: 1,
      minResolvedTrials: 1,
      maxUnresolvedTrials: 0,
      maxIntegrityViolations: 1
    });
    expect(allowedGate.passed).toBe(true);
    expect(allowedGate.thresholds).toMatchObject({
      maxIntegrityViolations: 1
    });

    const executedCommandRequiredGate = createTerminalBenchOfficialGateResultForPolicyPreset(evidence, "public-subset", {
      minAccuracy: 1,
      minResolvedTrials: 1,
      maxUnresolvedTrials: 0,
      maxIntegrityViolations: 1,
      requireBridgeExecutedCommand: true
    });
    expect(executedCommandRequiredGate.passed).toBe(true);
    expect(executedCommandRequiredGate.thresholds).toMatchObject({
      requireBridgeExecutedCommand: true
    });

    const packetOnlyEvidence = JSON.parse(JSON.stringify(evidence)) as typeof evidence;
    (packetOnlyEvidence.summary as {
      bridgeVerificationExecutedCommandMatched?: number;
      bridgeVerificationExecutedCommandMissing?: number;
      bridgeVerificationExecutedCommandFailed?: number;
    }).bridgeVerificationExecutedCommandMatched = 0;
    (packetOnlyEvidence.summary as {
      bridgeVerificationExecutedCommandMatched?: number;
      bridgeVerificationExecutedCommandMissing?: number;
      bridgeVerificationExecutedCommandFailed?: number;
    }).bridgeVerificationExecutedCommandMissing = 1;
    (packetOnlyEvidence.summary as {
      bridgeVerificationExecutedCommandMatched?: number;
      bridgeVerificationExecutedCommandMissing?: number;
      bridgeVerificationExecutedCommandFailed?: number;
    }).bridgeVerificationExecutedCommandFailed = 0;
    const packetOnlyGate = createTerminalBenchOfficialGateResultForPolicyPreset(packetOnlyEvidence, "public-subset", {
      minAccuracy: 1,
      minResolvedTrials: 1,
      maxUnresolvedTrials: 0,
      maxIntegrityViolations: 1,
      requireBridgeExecutedCommand: true
    });
    expect(packetOnlyGate.passed).toBe(false);
    expect(packetOnlyGate.reasons).toContain("bridge executed-command proof matched 0/1 trials; failed 0, missing 1");
  });

  it("imports current Harbor job result layout with Omega bridge sidecars", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-harbor-official-run-"));
    const manifest = createTerminalBenchOfficialRunManifestForPolicyPreset("public-subset", {
      runner: "harbor",
      launcher: "uvx",
      agentImportPath: "omega_tb_agent:OmegaTerminalBenchAgent",
      model: "gpt-4o-mini",
      outputPath: path.dirname(runDir),
      jobName: path.basename(runDir),
      nTasks: 1
    });
    await writeFile(
      path.join(runDir, "config.json"),
      JSON.stringify(
        {
          job_name: path.basename(runDir),
          jobs_dir: path.dirname(runDir),
          n_attempts: 1,
          n_concurrent_trials: 1,
          environment: { type: "docker", delete: true },
          agents: [
            {
              import_path: "omega_tb_agent:OmegaTerminalBenchAgent",
              model_name: "gpt-4o-mini"
            }
          ],
          datasets: [
            {
              name: "terminal-bench",
              version: "2.0",
              n_tasks: 1
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "result.json"),
      JSON.stringify(
        {
          id: "harbor-job-id",
          started_at: "2026-06-04T13:57:18.000Z",
          finished_at: "2026-06-04T13:58:40.000Z",
          n_total_trials: 1,
          stats: {
            n_input_tokens: 20373,
            n_output_tokens: 1520,
            evals: {
              "omega__gpt-4o-mini__terminal-bench": {
                pass_at_k: {},
                reward_stats: {
                  reward: {
                    "0.0": ["gpt2-codegolf__abc"]
                  }
                }
              }
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );
    const trialDir = path.join(runDir, "gpt2-codegolf__abc");
    const agentDir = path.join(trialDir, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      path.join(trialDir, "result.json"),
      JSON.stringify(
        {
          id: "trial-id",
          task_name: "gpt2-codegolf",
          trial_name: "gpt2-codegolf__abc",
          agent_result: {
            n_input_tokens: 20373,
            n_output_tokens: 1520,
            tool_results: [capturedHarborTerminalExec(
              "pytest -q",
              "1 failed in hidden-compatible public check",
              { cwd: "/app" }
            )],
            metadata: {
              omega_bridge: {
                ok: true,
                commands: 9,
                attempt_index: 0,
                attempt_strategy: "baseline-repair",
                integrity_violations: [],
                read_only_asset_tokens: ["vocab.bpe"],
                code_worker: {
                  protocol: "omega-code-worker-chat-run/v0",
                  runId: "run_nested",
                  delegatedWorkRecordId: "odw-nested",
                  mailboxSessionId: "terminal-bench-run-0"
                },
                bridge_verification: {
                  protocol: "omega-terminal-bench-bridge-verification/v0",
                  status: "passed",
                  passed: true,
                  missingFields: [],
                  verificationCommand: "pytest -q",
                  observedOutput: "1 failed in hidden-compatible public check",
                  assetGrounding: "task README, tests/, and vocab.bpe were inspected",
                  notStubReason: "code path uses supplied task fixtures",
                  executedCommand: {
                    commandSha256: terminalBenchBridgeVerificationCommandSha256("pytest -q"),
                    commandPreview: "pytest -q",
                    cwd: "/app",
                    exitCode: 0,
                    timedOut: false,
                    outputPreview: "1 failed in hidden-compatible public check"
                  }
                }
              }
            }
          },
          verifier_result: {
            rewards: {
              reward: 0
            }
          },
          started_at: "2026-06-04T08:27:19.000Z",
          finished_at: "2026-06-04T08:28:40.000Z",
          agent_execution: {
            started_at: "2026-06-04T08:27:43.000Z",
            finished_at: "2026-06-04T08:28:14.000Z"
          },
          verifier: {
            started_at: "2026-06-04T08:28:14.000Z",
            finished_at: "2026-06-04T08:28:29.000Z"
          }
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(agentDir, "omega-bridge.meta.json"),
      JSON.stringify(
        {
          runner: "harbor",
          ok: true,
          commands: 9,
          code_worker: {
            protocol: "omega-code-worker-chat-run/v0",
            runId: "run_sidecar"
          },
          bridge_verification: {
            protocol: "omega-terminal-bench-bridge-verification/v0",
            status: "passed",
            passed: true,
            missingFields: [],
            verificationCommand: "bash run-tests.sh",
            observedOutput: "sidecar proof should not override inline proof",
            assetGrounding: "sidecar assets",
            notStubReason: "sidecar reason"
          },
          integrity_violations: []
        },
        null,
        2
      ),
      "utf8"
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest });
    const dashboard = createTerminalBenchDashboard({
      officialEvidence: [evidence]
    });

    expect(evidence.resultsPath).toBe(path.join(runDir, "result.json"));
    expect(evidence.metadataPath).toBe(path.join(runDir, "config.json"));
    expect(evidence.metadata).toMatchObject({
      runId: path.basename(runDir),
      uuid: "harbor-job-id",
      datasetName: "terminal-bench",
      datasetVersion: "2.0",
      modelName: "gpt-4o-mini",
      nTasks: 1,
      nConcurrentTrials: 1
    });
    expect(evidence.summary).toMatchObject({
      totalTrials: 1,
      resolvedTrials: 0,
      unresolvedTrials: 1,
      accuracy: 0,
      failureModeCounts: { reward_0: 1 },
      bridgeVerificationPassed: 1,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 0,
      bridgeVerificationExecutedCommandMatched: 1,
      bridgeVerificationExecutedCommandMissing: 0,
      bridgeVerificationExecutedCommandFailed: 0,
      bridgeVerificationAssetGroundingExpectedTrials: 1,
      bridgeVerificationAssetGroundingMatchedTrials: 1,
      bridgeVerificationAssetGroundingMissingTrials: 0,
      bridgeVerificationAssetGroundingExpectedTokens: 1,
      bridgeVerificationAssetGroundingMatchedTokens: 1,
      bridgeVerificationAssetGroundingMissingTokens: 0,
      totalInputTokens: 20373,
      totalOutputTokens: 1520
    });
    expect(dashboard.official.bridgeVerification).toMatchObject({
      assetGroundingExpectedTrials: 1,
      assetGroundingMatchedTrials: 1,
      assetGroundingMissingTrials: 0,
      assetGroundingExpectedTokens: 1,
      assetGroundingMatchedTokens: 1,
      assetGroundingMissingTokens: 0
    });
    expect(evidence.trials[0]!).toMatchObject({
      id: "trial-id",
      taskId: "gpt2-codegolf",
      trialName: "gpt2-codegolf__abc",
      isResolved: false,
      failureMode: "reward_0",
      codeWorker: {
        runId: "run_nested",
        delegatedWorkRecordId: "odw-nested"
      },
      bridgeVerification: {
        status: "passed",
        passed: true,
        verificationCommand: "pytest -q",
        observedOutput: "1 failed in hidden-compatible public check",
        assetGrounding: "task README, tests/, and vocab.bpe were inspected",
        assetGroundingExpectedTokens: ["vocab.bpe"],
        assetGroundingMatchedTokens: ["vocab.bpe"],
        notStubReason: "code path uses supplied task fixtures",
        executedCommand: {
          commandPreview: "pytest -q",
          exitCode: 0,
          timedOut: false
        }
      },
      bridgeMetadataPath: path.join(agentDir, "omega-bridge.meta.json"),
      totalInputTokens: 20373,
      totalOutputTokens: 1520
    });
    expect(evidence.trials[0]?.instructionSha256).toBeUndefined();

    const feedback = createTerminalBenchOfficialFailureFeedback({ evidence });
    expect(feedback.summary).toMatchObject({
      localVerifierOverfitTrials: 1,
      bridgeVerificationMissing: 0,
      bridgeVerificationFailed: 0,
      bridgeExecutedCommandMissing: 0,
      bridgeExecutedCommandFailed: 0,
      failureCategoryCounts: expect.objectContaining({
        test_assertion: 1
      })
    });
    expect(feedback.recommendedStrategyIds.slice(0, 3)).toEqual([
      "adversarial-verifier",
      "spec-audit",
      "test-first"
    ]);
    expect(feedback.trialSignals[0]).toMatchObject({
      reasons: expect.arrayContaining([
        "unresolved_official_trial",
        "local_verifier_overfit"
      ]),
      bridgeVerificationStatus: "passed",
      bridgeExecutedCommandStatus: "matched"
    });

    const readyProof = createTerminalBenchHarborRepairProof({
      evidence,
      taskId: "gpt2-codegolf",
      evidencePath: path.join(runDir, "evidence.json"),
      taskDir: "/bench/tasks/gpt2-codegolf",
      repairStorePath: path.join(runDir, "repairs.json"),
      proofOut: path.join(runDir, "harbor-repair-proof.json"),
      now: "2026-06-04T14:00:00.000Z"
    });
    expect(readyProof).toMatchObject({
      protocol: "omega-terminal-bench-harbor-repair-proof/v0",
      status: "ready",
      evidenceId: evidence.id,
      trial: {
        taskId: "gpt2-codegolf",
        trialName: "gpt2-codegolf__abc",
        failureMode: "reward_0",
        isResolved: false,
        integrityViolations: 0,
        bridgeMetadataPath: path.join(agentDir, "omega-bridge.meta.json"),
        codeWorker: expect.objectContaining({
          runId: "run_nested",
          delegatedWorkRecordId: "odw-nested"
        })
      },
      gates: {
        passed: false,
        reasons: ["repair run evidence not provided"],
        maxIntegrityViolations: 0,
        requirePristineRepairGrade: true
      },
      integrity: {
        benchmarkPrivate: true,
        instructionsRedacted: true,
        rawTrialInstructionImported: false,
        zeroIntegrityRequired: true,
        sourceBridgeIntegrityViolations: 0,
        sourceTrialIntegrityViolations: 0,
        repairIntegrityViolations: 0
      }
    });
    expect(readyProof.commands.repair).toEqual(expect.arrayContaining([
      "omega",
      "bench",
      "repair",
      "/bench/tasks/gpt2-codegolf",
      "--safe-integrity",
      "--capture-patch"
    ]));
    expect(readyProof.commands.proof).toContain("--check");

    const repaired: TerminalBenchRepairRunResult = {
      id: "tb_repair_harbor_gpt2",
      taskId: "gpt2-codegolf",
      status: "passed",
      inheritedSteps: 0,
      startedAt: "2026-06-04T14:01:00.000Z",
      endedAt: "2026-06-04T14:02:00.000Z",
      durationMs: 60000,
      iterationsCompleted: 1,
      steps: [
        repairStep("inspect-workspace", "inspect"),
        repairStep("hypothesize-failure", "hypothesize"),
        repairStep("minimal-edit", "edit"),
        repairStep("narrow-test", "narrow-test"),
        repairStep("full-validation", "full-test", "validation-passed")
      ],
      finalValidation: {
        taskId: "gpt2-codegolf",
        passed: true,
        durationMs: 1200,
        command: "bash run-tests.sh",
        result: { exitCode: 0, stdout: "ok", stderr: "", timedOut: false },
        pristineGraded: true
      },
      integrity: {
        antiLeakChecksPassed: true,
        integrityFailed: false,
        pristineGraded: true,
        violations: []
      }
    };
    const repairRecord = await new FileTerminalBenchRepairRunStore(path.join(runDir, "repairs.json")).save({
      result: repaired,
      providerId: "gpt-4o-mini",
      sandboxMode: "local-safe-integrity",
      metadata: { source: "test", safeIntegrity: true }
    });
    const passedProof = createTerminalBenchHarborRepairProof({
      evidence,
      taskId: "gpt2-codegolf",
      repairRecord,
      evidencePath: path.join(runDir, "evidence.json"),
      taskDir: "/bench/tasks/gpt2-codegolf",
      repairStorePath: path.join(runDir, "repairs.json"),
      proofOut: path.join(runDir, "harbor-repair-proof.json"),
      now: "2026-06-04T14:03:00.000Z"
    });
    expect(passedProof).toMatchObject({
      status: "passed",
      repair: {
        runId: "tb_repair_harbor_gpt2",
        status: "passed",
        providerId: "gpt-4o-mini",
        sandboxMode: "local-safe-integrity",
        safeIntegrity: true,
        finalValidationPassed: true,
        pristineGraded: true,
        antiLeakChecksPassed: true,
        integrityFailed: false,
        integrityViolations: 0,
        phases: ["inspect", "hypothesize", "edit", "narrow-test", "full-test"]
      },
      gates: {
        passed: true,
        reasons: []
      }
    });
    expect(terminalBenchHarborRepairProofToJson(passedProof)).toMatchObject({
      protocol: "omega-terminal-bench-harbor-repair-proof/v0",
      status: "passed",
      evidenceId: evidence.id
    });

    const unsafeProof = createTerminalBenchHarborRepairProof({
      evidence,
      taskId: "gpt2-codegolf",
      repairResult: repaired,
      now: "2026-06-04T14:04:00.000Z"
    });
    expect(unsafeProof.status).toBe("failed");
    expect(unsafeProof.gates.reasons).toContain("repair run tb_repair_harbor_gpt2 is missing safe repair runtime provenance");

    const waivedProof = createTerminalBenchHarborRepairProof({
      evidence,
      taskId: "gpt2-codegolf",
      repairResult: repaired,
      requireSafeRepairRuntime: false,
      now: "2026-06-04T14:05:00.000Z"
    });
    expect(waivedProof.status).toBe("passed");
    expect(waivedProof.gates.requireSafeRepairRuntime).toBe(false);
  });

  it("caps imported bridge asset token samples while preserving exact counts", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-asset-token-cap-"));
    const manifest = createTerminalBenchOfficialRunManifestForPolicyPreset("public-subset", {
      runner: "harbor",
      launcher: "uvx",
      agentImportPath: "omega_tb_agent:OmegaTerminalBenchAgent",
      runId: path.basename(runDir),
      outputPath: path.dirname(runDir),
      model: "gpt-4o-mini",
      taskIds: ["asset-heavy-task"],
      nAttempts: 1,
      nConcurrent: 1
    });
    const assetTokens = Array.from({ length: 30 }, (_, index) => `asset-${String(index).padStart(3, "0")}.jsonl`);
    await writeFile(
      path.join(runDir, "config.json"),
      JSON.stringify(
        {
          job_name: path.basename(runDir),
          dataset: { name: "terminal-bench", version: "2.0", task_names: ["asset-heavy-task"] },
          agent: { model_name: "gpt-4o-mini" },
          n_attempts: 1,
          n_concurrent_trials: 1
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "result.json"),
      JSON.stringify(
        {
          uuid: "asset-heavy-job",
          results: [{ task_name: "asset-heavy-task", trial_name: "asset-heavy-task__abc" }],
          stats: { evals: { "omega__gpt-4o-mini__terminal-bench": { pass_at_k: {} } } }
        },
        null,
        2
      ),
      "utf8"
    );
    const trialDir = path.join(runDir, "asset-heavy-task__abc");
    const agentDir = path.join(trialDir, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      path.join(trialDir, "result.json"),
      JSON.stringify(
        {
          id: "asset-heavy-trial",
          task_name: "asset-heavy-task",
          trial_name: "asset-heavy-task__abc",
          agent_result: { metadata: { omega_bridge: { ok: false } } },
          started_at: "2026-06-08T17:00:00.000Z",
          finished_at: "2026-06-08T17:01:00.000Z"
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(agentDir, "omega-bridge.meta.json"),
      JSON.stringify(
        {
          runner: "harbor",
          ok: false,
          read_only_asset_tokens: assetTokens,
          bridge_verification: {
            protocol: "omega-terminal-bench-bridge-verification/v0",
            status: "missing",
            passed: false,
            missingFields: ["assetGroundingDiscoveredAsset"],
            failureReason: "asset grounding missing",
            attempts: [
              {
                attemptOrdinal: 0,
                readOnlyAssetTokens: assetTokens,
                assetGroundingExpectedTokens: assetTokens
              }
            ]
          },
          integrity_violations: []
        },
        null,
        2
      ),
      "utf8"
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest });
    const verification = evidence.trials[0]?.bridgeVerification;

    expect(verification).toMatchObject({
      assetGroundingExpectedTokens: assetTokens.slice(0, 20),
      assetGroundingExpectedTokenCount: 30,
      assetGroundingMissingTokenCount: 30,
      assetGroundingExpectedTokensTruncated: true
    });
    expect(verification?.assetGroundingExpectedTokens).toHaveLength(20);
    const attempt = verification?.attempts?.[0] as {
      readonly readOnlyAssetTokens?: readonly string[];
      readonly readOnlyAssetTokenCount?: number;
      readonly readOnlyAssetTokensTruncated?: boolean;
      readonly assetGroundingExpectedTokens?: readonly string[];
      readonly assetGroundingExpectedTokenCount?: number;
      readonly assetGroundingExpectedTokensTruncated?: boolean;
    } | undefined;
    expect(attempt).toMatchObject({
      readOnlyAssetTokens: assetTokens.slice(0, 20),
      readOnlyAssetTokenCount: 30,
      readOnlyAssetTokensTruncated: true,
      assetGroundingExpectedTokens: assetTokens.slice(0, 20),
      assetGroundingExpectedTokenCount: 30,
      assetGroundingExpectedTokensTruncated: true
    });
    expect(JSON.stringify(verification)).not.toContain("asset-029.jsonl");
    expect(evidence.summary).toMatchObject({
      bridgeVerificationAssetGroundingExpectedTokens: 30,
      bridgeVerificationAssetGroundingMissingTokens: 30
    });
    const dashboard = createTerminalBenchDashboard({ officialEvidence: [evidence] });
    expect(dashboard.official.bridgeVerification).toMatchObject({
      assetGroundingExpectedTokens: 30,
      assetGroundingMissingTokens: 30
    });
    const feedback = createTerminalBenchOfficialFailureFeedback({ evidence });
    expect(feedback.trialSignals[0]?.bridgeAssetGrounding).toEqual({
      expectedTokens: 30,
      matchedTokens: 0,
      missingTokens: 30
    });
  });

  it("fails closed when current Harbor bridge sidecars omit verification metadata", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-harbor-partial-bridge-"));
    await writeFile(
      path.join(runDir, "config.json"),
      JSON.stringify(
        {
          job_name: path.basename(runDir),
          jobs_dir: path.dirname(runDir),
          n_attempts: 1,
          n_concurrent_trials: 1,
          environment: { type: "docker", delete: true },
          agents: [
            {
              import_path: "omega_tb_agent:OmegaTerminalBenchAgent",
              model_name: "gpt-4o-mini"
            }
          ],
          datasets: [
            {
              name: "terminal-bench",
              version: "2.0",
              n_tasks: 1
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "result.json"),
      JSON.stringify(
        {
          id: "harbor-partial-job-id",
          n_total_trials: 1,
          stats: {
            evals: {
              "omega__gpt-4o-mini__terminal-bench": {
                pass_at_k: {}
              }
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );
    const trialDir = path.join(runDir, "gpt2-codegolf__partial");
    const agentDir = path.join(trialDir, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      path.join(trialDir, "result.json"),
      JSON.stringify(
        {
          id: "trial-partial-id",
          task_name: "gpt2-codegolf",
          trial_name: "gpt2-codegolf__partial",
          agent_result: {
            n_input_tokens: 1050116,
            n_output_tokens: 8672,
            metadata: {
              omega_bridge: {
                ok: true,
                commands: 40,
                integrity_violations: [],
                read_only_asset_tokens: ["vocab.bpe"],
                code_worker: {
                  protocol: "omega-code-worker-chat-run/v0",
                  runId: "run_inline_partial"
                }
              }
            }
          },
          verifier_result: {
            rewards: {
              reward: 0
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(agentDir, "omega-bridge.meta.json"),
      JSON.stringify(
        {
          runner: "harbor",
          ok: true,
          commands: 40,
          code_worker: {
            protocol: "omega-code-worker-chat-run/v0",
            runId: "run_sidecar_partial"
          },
          integrity_violations: [],
          read_only_asset_tokens: ["vocab.bpe"]
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(agentDir, "omega-tb-result.json"),
      JSON.stringify(
        {
          ok: true,
          content: "Action Plan: I'll inspect the source and run the verification command next.",
          commands: 40,
          input_tokens: 1050116,
          output_tokens: 8672,
          integrity_violations: [],
          read_only_asset_tokens: ["vocab.bpe"],
          code_worker: {
            protocol: "omega-code-worker-chat-run/v0",
            runId: "run_result_partial"
          }
        },
        null,
        2
      ),
      "utf8"
    );
    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.summary).toMatchObject({
      totalTrials: 1,
      resolvedTrials: 0,
      bridgeVerificationPassed: 0,
      bridgeVerificationFailed: 0,
      bridgeVerificationMissing: 1,
      bridgeVerificationFutureIntentFinalAnswers: 1,
      bridgeVerificationExecutedCommandMatched: 0,
      bridgeVerificationExecutedCommandMissing: 0,
      bridgeVerificationExecutedCommandFailed: 0
    });
    expect(evidence.trials[0]).toMatchObject({
      id: "trial-partial-id",
      taskId: "gpt2-codegolf",
      trialName: "gpt2-codegolf__partial",
      isResolved: false,
      failureMode: "reward_0",
      codeWorker: {
        runId: "run_inline_partial"
      },
      bridgeVerification: {
        status: "missing",
        passed: false,
        missingFields: expect.arrayContaining([
          "verificationCommand",
          "observedOutput",
          "assetGrounding",
          "notStubReason",
          "futureIntentFinalAnswer"
        ]),
        failureReason: expect.stringContaining("missing OMEGA_TB_VERIFICATION JSON proof block")
      },
      bridgeMetadataPath: path.join(agentDir, "omega-bridge.meta.json"),
      totalInputTokens: 1050116,
      totalOutputTokens: 8672
    });
    expect(JSON.stringify(evidence)).not.toContain("Action Plan");
  });

  it("classifies unresolved official results with passed private probes as verifier gaps", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-private-probe-gap-"));
    await writeFile(
      path.join(runDir, "config.json"),
      JSON.stringify(
        {
          job_name: path.basename(runDir),
          jobs_dir: path.dirname(runDir),
          n_attempts: 1,
          n_concurrent_trials: 1,
          environment: { type: "docker", delete: true },
          agents: [
            {
              import_path: "omega_tb_agent:OmegaTerminalBenchAgent",
              model_name: "gpt-4o-mini"
            }
          ],
          datasets: [
            {
              name: "terminal-bench",
              version: "2.0",
              n_tasks: 1
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "result.json"),
      JSON.stringify(
        {
          id: "private-probe-gap-job-id",
          n_total_trials: 1,
          stats: {
            evals: {
              "omega__gpt-4o-mini__terminal-bench": {
                pass_at_k: {}
              }
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );
    const trialDir = path.join(runDir, "headless-terminal__private-probe");
    const agentDir = path.join(trialDir, "agent");
    const command = "PYTHONPATH=/app python3 -m pytest /tmp/omega_probe_headless_terminal_test.py";
    const bridgeVerification = {
      protocol: "omega-terminal-bench-bridge-verification/v0",
      status: "passed",
      passed: true,
      missingFields: [],
      verificationCommand: command,
      observedOutput: "1 passed in 0.22s",
      assetGrounding: "README.md and provided interface were used to derive the private probe.",
      notStubReason: "real shell-backed terminal implementation",
      executedCommand: {
        commandSha256: terminalBenchBridgeVerificationCommandSha256(command),
        commandPreview: command,
        cwd: "/app",
        exitCode: 0,
        timedOut: false,
        outputPreview: "1 passed in 0.22s"
      }
    };
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      path.join(trialDir, "result.json"),
      JSON.stringify(
        {
          id: "trial-private-probe-gap-id",
          task_name: "headless-terminal",
          trial_name: "headless-terminal__private-probe",
          agent_result: {
            n_input_tokens: 37545,
            n_output_tokens: 923,
            tool_results: [capturedHarborTerminalExec(
              command,
              "1 passed in 0.22s",
              { cwd: "/app" }
            )],
            metadata: {
              omega_bridge: {
                ok: true,
                commands: 9,
                bridge_verification: bridgeVerification,
                integrity_violations: []
              }
            }
          },
          verifier_result: {
            rewards: {
              reward: 0
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(agentDir, "omega-tb-result.json"),
      JSON.stringify(
        {
          ok: true,
          commands: 9,
          bridge_verification: bridgeVerification,
          integrity_violations: []
        },
        null,
        2
      ),
      "utf8"
    );
    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });
    const feedback = createTerminalBenchOfficialFailureFeedback({ evidence });

    expect(evidence.summary).toMatchObject({
      totalTrials: 1,
      resolvedTrials: 0,
      bridgeVerificationPassed: 1,
      bridgeVerificationMissing: 0,
      bridgeVerificationFailed: 0,
      bridgeVerificationExecutedCommandMatched: 1
    });
    expect(evidence.trials[0]).toMatchObject({
      taskId: "headless-terminal",
      trialName: "headless-terminal__private-probe",
      isResolved: false,
      failureMode: "reward_0",
      bridgeVerification: {
        status: "passed",
        passed: true,
        verificationCommand: command,
        executedCommand: {
          commandPreview: command,
          exitCode: 0,
          timedOut: false
        }
      }
    });
    expect(feedback.summary).toMatchObject({
      bridgePrivateProbeVerificationGaps: 1,
      bridgeVerificationMissing: 0,
      bridgeVerificationFailed: 0,
      failureCategoryCounts: expect.objectContaining({
        test_assertion: 1
      })
    });
    expect(feedback.recommendedStrategyIds.slice(0, 3)).toEqual([
      "spec-audit",
      "adversarial-verifier",
      "test-first"
    ]);
    expect(feedback.trialSignals[0]).toMatchObject({
      reasons: expect.arrayContaining([
        "unresolved_official_trial",
        "private_probe_verification_gap"
      ]),
      bridgeVerificationStatus: "passed",
      bridgeExecutedCommandStatus: "matched"
    });
  });

  it("imports bridge failure proof and retry policy from result-only Harbor sidecars", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-harbor-failed-bridge-"));
    await writeFile(
      path.join(runDir, "config.json"),
      JSON.stringify(
        {
          job_name: path.basename(runDir),
          jobs_dir: path.dirname(runDir),
          n_attempts: 1,
          n_concurrent_trials: 1,
          environment: { type: "docker", delete: true },
          agents: [
            {
              import_path: "omega_tb_agent:OmegaTerminalBenchAgent",
              model_name: "gpt-4o-mini"
            }
          ],
          datasets: [
            {
              name: "terminal-bench",
              version: "2.0",
              n_tasks: 1
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "result.json"),
      JSON.stringify(
        {
          id: "harbor-failed-bridge-job-id",
          n_total_trials: 1,
          stats: {
            evals: {
              "omega__gpt-4o-mini__terminal-bench": {
                pass_at_k: {}
              }
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );
    const trialDir = path.join(runDir, "bridge-failure__trial");
    const agentDir = path.join(trialDir, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      path.join(trialDir, "result.json"),
      JSON.stringify(
        {
          id: "trial-bridge-failed-id",
          task_name: "bridge-failure",
          trial_name: "bridge-failure__trial",
          agent_result: {
            n_input_tokens: 0,
            n_output_tokens: 0,
            metadata: {
              omega_bridge: {
                ok: false,
                commands: 0,
                integrity_violations: [],
                code_worker: {
                  protocol: "omega-code-worker-chat-run/v0",
                  runId: "run_failed_inline"
                }
              }
            }
          },
          exception_info: {
            exception_type: "RuntimeError"
          }
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(agentDir, "omega-tb-result.json"),
      JSON.stringify(
        {
          ok: false,
          error: "native code-worker exited with 1",
          commands: 0,
          bridge_verification: {
            protocol: "omega-terminal-bench-bridge-verification/v0",
            status: "failed",
            passed: false,
            missingFields: [
              "verificationCommand",
              "observedOutput",
              "assetGrounding",
              "notStubReason"
            ],
            failureReason: "Omega bridge failed before verification proof: native code-worker exited with 1"
          },
          verification_retry_policy: {
            max_retries: 2,
            retry_max_turns: 12,
            retries_used: 0,
            plans: [
              {
                protocol: "omega-terminal-bench-bridge-retry-plan/v0",
                should_retry: false,
                attempt_ordinal: 0,
                max_retries: 2,
                max_turns: 12,
                focus: "verification",
                stopped_reason: "bridge process failed before verification retry",
                repair_reason: "native code-worker exited with 1"
              }
            ]
          },
          integrity_violations: [
            {
              kind: "bridge-result-integrity",
              token: "solution.sh"
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.summary).toMatchObject({
      totalTrials: 1,
      resolvedTrials: 0,
      integrityViolations: 1,
      bridgeVerificationPassed: 0,
      bridgeVerificationFailed: 1,
      bridgeVerificationMissing: 0,
      bridgeVerificationRetryPolicyTrials: 1,
      bridgeVerificationRetryPolicyPlanCount: 1,
      bridgeVerificationRetryPolicyRetriesUsed: 0
    });
    expect(evidence.trials[0]).toMatchObject({
      taskId: "bridge-failure",
      trialName: "bridge-failure__trial",
      failureMode: "RuntimeError",
      integrityViolations: 1,
      bridgeVerification: {
        status: "failed",
        passed: false,
        missingFields: expect.arrayContaining([
          "verificationCommand",
          "observedOutput",
          "assetGrounding",
          "notStubReason"
        ]),
        failureReason: "Omega bridge failed before verification proof: native code-worker exited with 1"
      },
      bridgeVerificationRetryPolicy: {
        maxRetries: 2,
        retryMaxTurns: 12,
        retriesUsed: 0,
        planCount: 1,
        retryAttempted: false,
        retryExhausted: false,
        retryIntegrityBlocked: false,
        retryZeroBudgetBlocked: false,
        focusCounts: {
          verification: 1
        },
        stoppedReasonCounts: {
          "bridge process failed before verification retry": 1
        }
      },
      bridgeMetadataPath: path.join(agentDir, "omega-tb-result.json")
    });
    expect(evidence.integrity.bridgeIntegrityViolations).toBe(1);
  });

  it("imports redacted bridge progress process-retry telemetry into evidence, feedback, and score-loop", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-harbor-process-retry-progress-"));
    await writeFile(
      path.join(runDir, "config.json"),
      JSON.stringify(
        {
          job_name: path.basename(runDir),
          jobs_dir: path.dirname(runDir),
          n_attempts: 1,
          n_concurrent_trials: 1,
          environment: { type: "docker", delete: true },
          agents: [
            {
              import_path: "omega_tb_agent:OmegaTerminalBenchAgent",
              model_name: "gpt-4o-mini"
            }
          ],
          datasets: [
            {
              name: "terminal-bench",
              version: "2.0",
              n_tasks: 1
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "result.json"),
      JSON.stringify(
        {
          id: "harbor-process-retry-job-id",
          n_total_trials: 1,
          stats: {
            evals: {
              "omega__gpt-4o-mini__terminal-bench": {
                pass_at_k: {}
              }
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );
    const trialDir = path.join(runDir, "provider-noise__trial");
    const agentDir = path.join(trialDir, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      path.join(trialDir, "result.json"),
      JSON.stringify(
        {
          id: "trial-process-retry-id",
          task_name: "provider-noise",
          trial_name: "provider-noise__trial",
          agent_result: {
            n_input_tokens: 0,
            n_output_tokens: 0
          },
          verifier_result: {
            rewards: {
              reward: 0
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(agentDir, "omega-tb-result.json"),
      JSON.stringify(
        {
          ok: false,
          commands: 0,
          bridge_verification: {
            protocol: "omega-terminal-bench-bridge-verification/v0",
            status: "failed",
            passed: false,
            missingFields: ["verificationCommand"],
            failureReason: "Omega bridge failed before verification proof: native code-worker exited with 1"
          },
          verification_retry_policy: {
            max_retries: 1,
            retry_max_turns: 10,
            retries_used: 0,
            plans: [
              {
                protocol: "omega-terminal-bench-bridge-retry-plan/v0",
                should_retry: false,
                attempt_ordinal: 0,
                max_retries: 1,
                max_turns: 10,
                focus: "verification",
                stopped_reason: "bridge process failed before verification retry",
                repair_reason: "native code-worker exited with 1"
              }
            ]
          }
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(agentDir, "omega-tb-result.json.progress.json"),
      JSON.stringify(
        {
          protocol: "omega-terminal-bench-bridge-progress/v0",
          startedAt: "2026-06-08T00:00:00.000Z",
          updatedAt: "2026-06-08T00:00:04.000Z",
          stage: "bridge_failed",
          events: [
            {
              at: "2026-06-08T00:00:00.000Z",
              stage: "bridge_start",
              attemptIndex: 1,
              attemptStrategy: "test-first"
            },
            { at: "2026-06-08T00:00:01.000Z", stage: "code_worker_attempt_start", attemptOrdinal: 0 },
            {
              at: "2026-06-08T00:00:02.000Z",
              stage: "code_worker_process_retry",
              attemptOrdinal: 0,
              processAttempt: 0,
              nextProcessAttempt: 1,
              maxProcessRetries: 1,
              reason: "fetch failed while calling private provider endpoint with redacted credentials"
            },
            { at: "2026-06-08T00:00:03.000Z", stage: "code_worker_attempt_exit", attemptOrdinal: 0, processAttempt: 1, exitCode: 1 },
            { at: "2026-06-08T00:00:04.000Z", stage: "bridge_failed", message: "native code-worker exited with 1" }
          ]
        },
        null,
        2
      ),
      "utf8"
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });
    const feedback = createTerminalBenchOfficialFailureFeedback({ evidence });
    const scoreLoop = createTerminalBenchScoreLoopPlan({
      officialEvidence: [evidence],
      officialFailureFeedbacks: [feedback],
      metric: "accuracy"
    });
    const dashboard = createTerminalBenchDashboard({
      officialEvidence: [evidence]
    });

    expect(evidence.summary).toMatchObject({
      totalTrials: 1,
      resolvedTrials: 0,
      bridgeProgressTrials: 1,
      bridgeProgressProcessRetries: 1,
      bridgeProgressAttemptTimeouts: 0,
      bridgeProgressBridgeRetries: 0,
      bridgeProgressDone: 0,
      bridgeProgressFailed: 1,
      attemptStrategyCounts: { "test-first": 1 },
      attemptStrategyDistinctCount: 1,
      attemptStrategyMissingTrials: 0
    });
    expect(evidence.trials[0]).toMatchObject({
      attemptIndex: 1,
      attemptStrategy: "test-first"
    });
    expect(evidence.trials[0]?.bridgeProgress).toMatchObject({
      protocol: "omega-terminal-bench-bridge-progress/v0",
      lastStage: "bridge_failed",
      eventCount: 5,
      processRetries: 1,
      attemptStarts: 1,
      attemptExits: 1,
      attemptTimeouts: 0,
      bridgeDone: false,
      bridgeFailed: true,
      maxProcessRetries: 1,
      maxProcessAttempt: 1,
      stageCounts: {
        bridge_start: 1,
        code_worker_attempt_start: 1,
        code_worker_process_retry: 1,
        code_worker_attempt_exit: 1,
        bridge_failed: 1
      }
    });
    expect(evidence.trials[0]?.bridgeProgress?.events[2]).toMatchObject({
      stage: "code_worker_process_retry",
      attemptOrdinal: 0,
      processAttempt: 0,
      nextProcessAttempt: 1,
      maxProcessRetries: 1,
      reasonSha256: expect.any(String)
    });
    expect(JSON.stringify(evidence)).not.toContain("fetch failed while calling private provider endpoint");
    expect(feedback.summary).toMatchObject({
      bridgeProgressTrials: 1,
      bridgeProgressProcessRetries: 1,
      bridgeProgressAttemptTimeouts: 0,
      bridgeProgressBridgeRetries: 0,
      bridgeProgressFailed: 1
    });
    expect(feedback.trialSignals[0]).toMatchObject({
      bridgeProgress: {
        eventCount: 5,
        lastStage: "bridge_failed",
        processRetries: 1,
        bridgeFailed: true
      }
    });
    expect(scoreLoop.latest).toMatchObject({
      bridgeProgressTrials: 1,
      bridgeProgressProcessRetries: 1,
      bridgeProgressAttemptTimeouts: 0,
      bridgeProgressBridgeRetries: 0,
      bridgeProgressFailed: 1,
      attemptStrategyCounts: { "test-first": 1 },
      attemptStrategyMissingTrials: 0
    });
    expect(scoreLoop.history.runs[0]).toMatchObject({
      bridgeProgressTrials: 1,
      bridgeProgressProcessRetries: 1,
      bridgeProgressFailed: 1,
      attemptStrategyCounts: { "test-first": 1 },
      attemptStrategyMissingTrials: 0
    });
    expect(dashboard.official.bridgeVerification).toMatchObject({
      progressTrials: 1,
      progressProcessRetries: 1,
      progressAttemptTimeouts: 0,
      progressBridgeRetries: 0,
      progressDone: 0,
      progressFailed: 1
    });
  });

  it("imports bridge timeout telemetry from metadata-only Harbor sidecars", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-harbor-timeout-bridge-"));
    await writeFile(
      path.join(runDir, "config.json"),
      JSON.stringify(
        {
          job_name: path.basename(runDir),
          jobs_dir: path.dirname(runDir),
          n_attempts: 1,
          n_concurrent_trials: 1,
          environment: { type: "docker", delete: true },
          agents: [
            {
              import_path: "omega_tb_agent:OmegaTerminalBenchAgent",
              model_name: "gpt-4o-mini"
            }
          ],
          datasets: [
            {
              name: "terminal-bench",
              version: "2.0",
              n_tasks: 1
            }
          ]
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "result.json"),
      JSON.stringify(
        {
          id: "harbor-timeout-bridge-job-id",
          n_total_trials: 1,
          stats: {
            evals: {
              "omega__gpt-4o-mini__terminal-bench": {
                pass_at_k: {}
              }
            }
          }
        },
        null,
        2
      ),
      "utf8"
    );
    const trialDir = path.join(runDir, "bridge-timeout__trial");
    const agentDir = path.join(trialDir, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      path.join(trialDir, "result.json"),
      JSON.stringify(
        {
          id: "trial-bridge-timeout-id",
          task_name: "bridge-timeout",
          trial_name: "bridge-timeout__trial",
          agent_result: {
            n_input_tokens: 0,
            n_output_tokens: 0,
            metadata: {
              omega_bridge: {
                ok: false,
                commands: null,
                integrity_violations: []
              }
            }
          },
          exception_info: {
            exception_type: "AgentTimeoutError"
          }
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(agentDir, "omega-bridge.meta.json"),
      JSON.stringify(
        {
          runner: "harbor",
          return_code: null,
          timed_out: true,
          ok: null,
          commands: null,
          bridge_verification: {
            protocol: "omega-terminal-bench-bridge-verification/v0",
            status: "failed",
            passed: false,
            missingFields: [
              "verificationCommand",
              "observedOutput",
              "assetGrounding",
              "notStubReason"
            ],
            failureReason: "Omega bridge failed before verification proof: Omega bridge timed out after 180 seconds"
          },
          verification_retry_policy: {
            max_retries: 0,
            retry_max_turns: 2,
            retries_used: 0,
            plans: [
              {
                protocol: "omega-terminal-bench-bridge-retry-plan/v0",
                should_retry: false,
                attempt_ordinal: 0,
                max_retries: 0,
                max_turns: 2,
                focus: "verification",
                stopped_reason: "bridge process failed before verification retry",
                repair_reason: "Omega bridge timed out after 180 seconds"
              }
            ]
          },
          integrity_violations: []
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(agentDir, "omega-tb-result.json.progress.json"),
      JSON.stringify(
        {
          protocol: "omega-terminal-bench-bridge-progress/v0",
          startedAt: "2026-06-09T00:00:00.000Z",
          updatedAt: "2026-06-09T00:03:00.000Z",
          stage: "bridge_failed",
          events: [
            { at: "2026-06-09T00:00:00.000Z", stage: "bridge_start", attemptIndex: 1, attemptStrategy: "dependency-scout" },
            { at: "2026-06-09T00:00:01.000Z", stage: "code_worker_attempt_start", attemptOrdinal: 0, processAttempt: 0 },
            { at: "2026-06-09T00:03:00.000Z", stage: "code_worker_attempt_timeout", attemptOrdinal: 0, processAttempt: 0, timeoutMs: 180000 },
            { at: "2026-06-09T00:03:00.000Z", stage: "bridge_failed", message: "Omega bridge timed out after 180 seconds" }
          ]
        },
        null,
        2
      ),
      "utf8"
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.summary).toMatchObject({
      totalTrials: 1,
      resolvedTrials: 0,
      integrityViolations: 0,
      bridgeVerificationPassed: 0,
      bridgeVerificationFailed: 1,
      bridgeVerificationMissing: 0,
      bridgeVerificationRetryPolicyTrials: 1,
      bridgeVerificationRetryPolicyPlanCount: 1,
      bridgeVerificationRetryPolicyRetriesUsed: 0
    });
    expect(evidence.trials[0]).toMatchObject({
      taskId: "bridge-timeout",
      trialName: "bridge-timeout__trial",
      failureMode: "AgentTimeoutError",
      bridgeVerification: {
        status: "failed",
        passed: false,
        failureReason: "Omega bridge failed before verification proof: Omega bridge timed out after 180 seconds"
      },
      bridgeVerificationRetryPolicy: {
        maxRetries: 0,
        retryMaxTurns: 2,
        planCount: 1,
        stoppedReasonCounts: {
          "bridge process failed before verification retry": 1
        }
      },
      bridgeProgress: {
        protocol: "omega-terminal-bench-bridge-progress/v0",
        lastStage: "bridge_failed",
        attemptTimeouts: 1,
        bridgeFailed: true,
        stageCounts: {
          bridge_start: 1,
          code_worker_attempt_start: 1,
          code_worker_attempt_timeout: 1,
          bridge_failed: 1
        }
      },
      bridgeMetadataPath: path.join(agentDir, "omega-bridge.meta.json")
    });

    const feedback = createTerminalBenchOfficialFailureFeedback({ evidence });
    expect(feedback.summary).toMatchObject({
      bridgeProcessFailures: 1,
      bridgeVerificationFailed: 1,
      bridgeVerificationMissing: 0,
      bridgeProgressTrials: 1,
      bridgeProgressAttemptTimeouts: 1,
      bridgeProgressFailed: 1,
      failureCategoryCounts: expect.objectContaining({
        controller_error: 1
      })
    });
    expect(feedback.trialSignals[0]).toMatchObject({
      bridgeVerificationStatus: "failed",
      reasons: expect.arrayContaining([
        "bridge_progress_attempt_timeout",
        "bridge_process_failed",
        "bridge_verification_failed"
      ]),
      lesson: expect.stringContaining("timeout progress")
    });
    expect(feedback.trialSignals[0]?.reasons).not.toContain("bridge_verification_missing");

    const attemptFeedback = createTerminalBenchAttemptStrategyFeedback({
      officialFailureFeedbacks: [feedback],
      createdAt: "2026-06-09T00:03:30.000Z"
    });
    expect(attemptFeedback.metrics).toMatchObject({
      officialBridgeProgressAttemptTimeouts: 1
    });
    expect(attemptFeedback.findings.find((finding) => finding.kind === "official_bridge_timeout_recovery")).toMatchObject({
      metadata: {
        bridgeProgressAttemptTimeouts: 1
      },
      evidenceRefs: expect.arrayContaining([
        expect.stringContaining("bridge-timeout:bridge-timeout__trial")
      ])
    });

    const scoreLoop = createTerminalBenchScoreLoopPlan({
      officialEvidence: [evidence],
      officialFailureFeedbacks: [feedback],
      metric: "accuracy"
    });
    expect(scoreLoop.latest).toMatchObject({
      bridgeProgressTrials: 1,
      bridgeProgressAttemptTimeouts: 1,
      bridgeProgressFailed: 1
    });
    expect(scoreLoop.taskFocus.bridgeTimeoutRecoveryTaskIds).toEqual(["bridge-timeout"]);
    expect(scoreLoop.summary).toContain("1 timeout-recovery");
    expect(scoreLoop.strategy.rationale?.findingKinds).toContain("official_bridge_timeout_recovery");
    expect(scoreLoop.strategy.rationale?.findings.find((finding) => finding.kind === "official_bridge_timeout_recovery")).toMatchObject({
      evidenceRefs: expect.arrayContaining([
        expect.stringContaining("bridge-timeout:bridge-timeout__trial")
      ])
    });
    expect(scoreLoop.repairQueue?.[0]).toMatchObject({
      taskId: "bridge-timeout",
      issueKinds: expect.arrayContaining(["timeout-recovery", "bridge-process-failure", "unresolved", "proof-gap"]),
      category: "controller_error",
      workerHint: "controller-repair",
      reasons: expect.arrayContaining(["bridge_progress_attempt_timeout", "bridge_process_failed"])
    });

    const dispatch = createTerminalBenchScoreLoopDispatchPlan({
      scoreLoopPlan: scoreLoop,
      workerIds: ["subagent:tbench-timeout-controller"],
      createdAt: "2026-06-09T00:04:00.000Z"
    });
    expect(dispatch.metadata).toMatchObject({
      repairLanes: ["controller-runtime"],
      repairLaneCounts: {
        "controller-runtime": 1
      }
    });
    expect(dispatch.workItems[0]).toMatchObject({
      to: expect.objectContaining({ id: "subagent:tbench-timeout-controller" }),
      capabilities: expect.arrayContaining([
        "repair-lane:controller-runtime",
        "timeout-recovery-repair",
        "bridge-watchdog-repair",
        "bounded-recovery-repair"
      ]),
      metadata: expect.objectContaining({
        repairLane: "controller-runtime",
        issueKinds: expect.arrayContaining(["timeout-recovery"]),
        workerHint: "controller-repair"
      })
    });
    expect(dispatch.workItems[0]?.content).toContain("Timeout recovery repair: preserve OMEGA_TB_TIMEOUT_RECOVERY_MAX_TURNS");
    expect(dispatch.workItems[0]?.content).toContain("do not repeat the full watchdog");
  });

  it("creates leaderboard submission proof packages with validation findings", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-submission-package-"));
    const manifest = createTerminalBenchOfficialRunManifestForPolicyPreset("leaderboard-strict", {
      agent: "omega-terminal-agent",
      model: "futureagi/omega-terminal",
      outputPath: runDir,
      runId: "leaderboard-proof",
      nAttempts: 5
    });
    const attemptStrategies = [
      "baseline-repair",
      "test-first",
      "spec-audit",
      "dependency-scout",
      "adversarial-verifier"
    ];
    const trials = Array.from({ length: 5 }, (_, index) => ({
      task_id: "task-a",
      trial_name: `trial-${index + 1}`,
      attempt_index: index,
      attempt_strategy: attemptStrategies[index]!,
      instruction: `private instruction ${index + 1}`,
      is_resolved: true,
      failure_mode: "none",
      agent_result: {
        tool_results: [capturedHarborTerminalExec(
          "bash run-tests.sh",
          "exit code 0 from bash run-tests.sh; official verifier accepted trial output",
          { cwd: "." }
        )]
      },
      bridge_verification: {
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "passed",
        passed: true,
        missingFields: [],
        verificationCommand: "bash run-tests.sh",
        observedOutput: "exit code 0 from bash run-tests.sh; official verifier accepted trial output",
        assetGrounding: "official task files and public verifier",
        notStubReason: "solution path verified through official-style command",
        executedCommand: {
          commandSha256: terminalBenchBridgeVerificationCommandSha256("bash run-tests.sh"),
          commandPreview: "bash run-tests.sh",
          cwd: ".",
          exitCode: 0,
          timedOut: false,
          outputPreview: "exit code 0 from bash run-tests.sh; official verifier accepted trial output"
        }
      }
    }));
    await writeFile(
      path.join(runDir, "run_metadata.json"),
      JSON.stringify(
        {
          run_id: "leaderboard-proof",
          dataset_name: "terminal-bench",
          dataset_version: "2.0",
          n_attempts: 5
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(path.join(runDir, "results.json"), JSON.stringify({ results: trials }, null, 2), "utf8");
    for (const trial of trials) {
      const trialDir = path.join(runDir, trial.task_id, trial.trial_name);
      await mkdir(trialDir, { recursive: true });
      await writeFile(path.join(trialDir, "result.json"), JSON.stringify({ resolved: trial.is_resolved }, null, 2), "utf8");
    }
    const manifestPath = path.join(runDir, "manifest.json");
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest });
    const evidencePath = path.join(runDir, "evidence.json");
    await writeFile(evidencePath, JSON.stringify(evidence, null, 2), "utf8");
    const gate = createTerminalBenchOfficialGateResultForPolicyPreset(evidence, "leaderboard-strict");
    const gatePath = path.join(runDir, "gate.json");
    await writeFile(gatePath, JSON.stringify(gate.evalResult, null, 2), "utf8");
    const dashboard = createTerminalBenchDashboard({
      officialEvidence: [evidence],
      officialGates: [gate],
      policyPresets: listTerminalBenchPolicyPresets()
    });
    const dashboardPath = path.join(runDir, "dashboard.json");
    await writeFile(dashboardPath, JSON.stringify(dashboard, null, 2), "utf8");

    const submissionPackage = await createTerminalBenchSubmissionPackage({
      evidence,
      manifest,
      manifestPath,
      evidencePath,
      gatePath,
      dashboardPath,
      agentUrl: "https://example.com/omega-terminal-agent",
      agentDisplayName: "Omega Terminal Agent",
      agentOrgDisplayName: "Future AGI",
      models: [
        {
          modelName: "futureagi/omega-terminal",
          modelProvider: "futureagi",
          modelDisplayName: "Omega Terminal",
          modelOrgDisplayName: "Future AGI"
        }
      ]
    });

    expect(submissionPackage.status).toBe("ready");
    expect(submissionPackage.submissionPath).toBe("submissions/terminal-bench/2.0/omega-terminal-agent__futureagi-omega-terminal");
    expect(submissionPackage.metadataYaml).toContain("agent_display_name: \"Omega Terminal Agent\"");
    expect(submissionPackage.trialCountByTask).toEqual({ "task-a": 5 });
    expect(submissionPackage.official.bridgeVerification).toEqual({
      passed: 5,
      failed: 0,
      missing: 0,
      futureIntentFinalAnswers: 0,
      generatedArtifactStubs: 0,
      generatedArtifactStubTrials: 0,
      retryPolicyTrials: 0,
      retryPolicyPlanCount: 0,
      retryPolicyRetriesUsed: 0,
      retryPolicyExhausted: 0,
      retryPolicyIntegrityBlocked: 0,
      retryPolicyZeroBudgetBlocked: 0,
      retryFocusCounts: {},
      retryStoppedReasonCounts: {}
    });
    expect(submissionPackage.artifacts.filter((artifact) => artifact.kind === "trial_result" && artifact.exists)).toHaveLength(5);
    expect(submissionPackage.antiLeak).toMatchObject({
      benchmarkPrivate: true,
      instructionsRedacted: true,
      includesTaskInstructions: false
    });
    expect(summarizeTerminalBenchSubmissionPackage(submissionPackage).missingRequiredArtifacts).toBe(0);
    expect(terminalBenchSubmissionPackageToJson(submissionPackage).status).toBe("ready");

    const attentionDashboardPath = path.join(runDir, "dashboard-attention.json");
    await writeFile(attentionDashboardPath, JSON.stringify({
      ...dashboard,
      status: "attention_required",
      reasons: ["1 unresolved official trial has no Harbor repair proof attached."]
    }, null, 2), "utf8");
    const blockedByDashboardPackage = await createTerminalBenchSubmissionPackage({
      evidence,
      manifest,
      manifestPath,
      evidencePath,
      gatePath,
      dashboardPath: attentionDashboardPath,
      agentUrl: "https://example.com/omega-terminal-agent",
      agentDisplayName: "Omega Terminal Agent",
      agentOrgDisplayName: "Future AGI",
      models: [
        {
          modelName: "futureagi/omega-terminal",
          modelProvider: "futureagi",
          modelDisplayName: "Omega Terminal",
          modelOrgDisplayName: "Future AGI"
        }
      ]
    });
    expect(blockedByDashboardPackage.status).toBe("blocked");
    expect(blockedByDashboardPackage.findings.map((finding) => finding.message)).toContain("Omega dashboard is not ready: attention_required.");

    const invalidDashboardPath = path.join(runDir, "dashboard-invalid.json");
    await writeFile(invalidDashboardPath, JSON.stringify({ status: "ready" }, null, 2), "utf8");
    const blockedByInvalidDashboardPackage = await createTerminalBenchSubmissionPackage({
      evidence,
      manifest,
      manifestPath,
      evidencePath,
      gatePath,
      dashboardPath: invalidDashboardPath,
      agentUrl: "https://example.com/omega-terminal-agent",
      agentDisplayName: "Omega Terminal Agent",
      agentOrgDisplayName: "Future AGI",
      models: [
        {
          modelName: "futureagi/omega-terminal",
          modelProvider: "futureagi",
          modelDisplayName: "Omega Terminal",
          modelOrgDisplayName: "Future AGI"
        }
      ]
    });
    expect(blockedByInvalidDashboardPackage.status).toBe("blocked");
    expect(blockedByInvalidDashboardPackage.findings.some((finding) =>
      finding.message.startsWith("Attached Omega dashboard artifact is invalid:")
    )).toBe(true);

    const evidenceWithoutBridgeProof = JSON.parse(JSON.stringify(evidence)) as typeof evidence;
    (evidenceWithoutBridgeProof.summary as { bridgeVerificationPassed?: number; bridgeVerificationFailed?: number; bridgeVerificationMissing?: number }).bridgeVerificationPassed = 0;
    (evidenceWithoutBridgeProof.summary as { bridgeVerificationPassed?: number; bridgeVerificationFailed?: number; bridgeVerificationMissing?: number }).bridgeVerificationFailed = 0;
    (evidenceWithoutBridgeProof.summary as { bridgeVerificationPassed?: number; bridgeVerificationFailed?: number; bridgeVerificationMissing?: number }).bridgeVerificationMissing = evidence.summary.totalTrials;
    const blockedByBridgeProofPackage = await createTerminalBenchSubmissionPackage({
      evidence: evidenceWithoutBridgeProof,
      manifest,
      manifestPath,
      evidencePath,
      gatePath,
      dashboardPath,
      agentUrl: "https://example.com/omega-terminal-agent",
      agentDisplayName: "Omega Terminal Agent",
      agentOrgDisplayName: "Future AGI",
      models: [
        {
          modelName: "futureagi/omega-terminal",
          modelProvider: "futureagi",
          modelDisplayName: "Omega Terminal",
          modelOrgDisplayName: "Future AGI"
        }
      ]
    });
    expect(blockedByBridgeProofPackage.status).toBe("blocked");
    expect(blockedByBridgeProofPackage.findings.map((finding) => finding.message)).toContain("Official evidence bridge verification is incomplete: passed=0 failed=0 missing=5.");

    const evidenceWithGeneratedStub = JSON.parse(JSON.stringify(evidenceWithoutBridgeProof)) as typeof evidence;
    (evidenceWithGeneratedStub.summary as {
      bridgeVerificationGeneratedArtifactStubs?: number;
      bridgeVerificationGeneratedArtifactStubTrials?: number;
    }).bridgeVerificationGeneratedArtifactStubs = 1;
    (evidenceWithGeneratedStub.summary as {
      bridgeVerificationGeneratedArtifactStubs?: number;
      bridgeVerificationGeneratedArtifactStubTrials?: number;
    }).bridgeVerificationGeneratedArtifactStubTrials = 1;
    (evidenceWithGeneratedStub.trials[0] as {
      bridgeVerification?: NonNullable<typeof evidenceWithGeneratedStub.trials[number]["bridgeVerification"]>;
    }).bridgeVerification = {
      protocol: "omega-terminal-bench-bridge-verification/v0",
      status: "missing",
      passed: false,
      missingFields: ["generatedArtifactAdmitsStub"],
      verificationCommand: "bash run-tests.sh",
      observedOutput: "exit code 0 from bash run-tests.sh; generated output matched public fixture",
      assetGrounding: "Inspected gpt2-124M.ckpt and vocab.bpe and ran generated output smoke.",
      notStubReason: "Implementation reads the supplied checkpoint and vocabulary.",
      executedCommand: {
        commandSha256: terminalBenchBridgeVerificationCommandSha256("bash run-tests.sh"),
        commandPreview: "bash run-tests.sh",
        cwd: ".",
        exitCode: 0,
        timedOut: false
      },
      generatedArtifactStubSignals: [
        {
          path: "/app/gpt2.c",
          contentSha256: "a".repeat(64),
          reason: "generated artifact appears to use fixed-zero or fake model values"
        }
      ]
    };
    const blockedByGeneratedStubPackage = await createTerminalBenchSubmissionPackage({
      evidence: evidenceWithGeneratedStub,
      manifest,
      manifestPath,
      evidencePath,
      gatePath,
      dashboardPath,
      agentUrl: "https://example.com/omega-terminal-agent",
      agentDisplayName: "Omega Terminal Agent",
      agentOrgDisplayName: "Future AGI",
      models: [
        {
          modelName: "futureagi/omega-terminal",
          modelProvider: "futureagi",
          modelDisplayName: "Omega Terminal",
          modelOrgDisplayName: "Future AGI"
        }
      ]
    });
    expect(blockedByGeneratedStubPackage.status).toBe("blocked");
    expect(blockedByGeneratedStubPackage.official.bridgeVerification).toEqual({
      passed: 0,
      failed: 0,
      missing: 5,
      futureIntentFinalAnswers: 0,
      generatedArtifactStubs: 1,
      generatedArtifactStubTrials: 1,
      retryPolicyTrials: 0,
      retryPolicyPlanCount: 0,
      retryPolicyRetriesUsed: 0,
      retryPolicyExhausted: 0,
      retryPolicyIntegrityBlocked: 0,
      retryPolicyZeroBudgetBlocked: 0,
      retryFocusCounts: {},
      retryStoppedReasonCounts: {}
    });
    expect(blockedByGeneratedStubPackage.findings.map((finding) => finding.message)).toEqual(expect.arrayContaining([
      "Official evidence bridge verification is incomplete: passed=0 failed=0 missing=5.",
      "Official evidence bridge verification has generated-artifact stub signals: 1 trial, 1 signal."
    ]));

    const evidenceWithFutureIntent = JSON.parse(JSON.stringify(evidenceWithoutBridgeProof)) as typeof evidence;
    (evidenceWithFutureIntent.summary as {
      bridgeVerificationFutureIntentFinalAnswers?: number;
    }).bridgeVerificationFutureIntentFinalAnswers = 1;
    (evidenceWithFutureIntent.trials[0] as {
      bridgeVerification?: NonNullable<typeof evidenceWithFutureIntent.trials[number]["bridgeVerification"]>;
    }).bridgeVerification = {
      protocol: "omega-terminal-bench-bridge-verification/v0",
      status: "missing",
      passed: false,
      missingFields: [
        "verificationCommand",
        "observedOutput",
        "assetGrounding",
        "notStubReason",
        "futureIntentFinalAnswer"
      ],
      failureReason: "missing OMEGA_TB_VERIFICATION JSON proof block: futureIntentFinalAnswer"
    };
    const blockedByFutureIntentPackage = await createTerminalBenchSubmissionPackage({
      evidence: evidenceWithFutureIntent,
      manifest,
      manifestPath,
      evidencePath,
      gatePath,
      dashboardPath,
      agentUrl: "https://example.com/omega-terminal-agent",
      agentDisplayName: "Omega Terminal Agent",
      agentOrgDisplayName: "Future AGI",
      models: [
        {
          modelName: "futureagi/omega-terminal",
          modelProvider: "futureagi",
          modelDisplayName: "Omega Terminal",
          modelOrgDisplayName: "Future AGI"
        }
      ]
    });
    expect(blockedByFutureIntentPackage.status).toBe("blocked");
    expect(blockedByFutureIntentPackage.official.bridgeVerification).toEqual({
      passed: 0,
      failed: 0,
      missing: 5,
      futureIntentFinalAnswers: 1,
      generatedArtifactStubs: 0,
      generatedArtifactStubTrials: 0,
      retryPolicyTrials: 0,
      retryPolicyPlanCount: 0,
      retryPolicyRetriesUsed: 0,
      retryPolicyExhausted: 0,
      retryPolicyIntegrityBlocked: 0,
      retryPolicyZeroBudgetBlocked: 0,
      retryFocusCounts: {},
      retryStoppedReasonCounts: {}
    });
    expect(blockedByFutureIntentPackage.findings.map((finding) => finding.message)).toEqual(expect.arrayContaining([
      "Official evidence bridge verification is incomplete: passed=0 failed=0 missing=5.",
      "Official evidence bridge verification has future-intent final answers: 1 trial."
    ]));

    const evidenceWithSummaryRetryBlocker = JSON.parse(JSON.stringify(evidence)) as typeof evidence;
    (evidenceWithSummaryRetryBlocker.summary as {
      bridgeVerificationRetryPolicyTrials?: number;
      bridgeVerificationRetryPolicyPlanCount?: number;
      bridgeVerificationRetryPolicyRetriesUsed?: number;
      bridgeVerificationRetryPolicyExhausted?: number;
      bridgeVerificationRetryPolicyIntegrityBlocked?: number;
      bridgeVerificationRetryPolicyZeroBudgetBlocked?: number;
      bridgeVerificationRetryFocusCounts?: Readonly<Record<string, number>>;
      bridgeVerificationRetryStoppedReasonCounts?: Readonly<Record<string, number>>;
    }).bridgeVerificationRetryPolicyTrials = 2;
    (evidenceWithSummaryRetryBlocker.summary as {
      bridgeVerificationRetryPolicyPlanCount?: number;
    }).bridgeVerificationRetryPolicyPlanCount = 4;
    (evidenceWithSummaryRetryBlocker.summary as {
      bridgeVerificationRetryPolicyRetriesUsed?: number;
    }).bridgeVerificationRetryPolicyRetriesUsed = 2;
    (evidenceWithSummaryRetryBlocker.summary as {
      bridgeVerificationRetryPolicyExhausted?: number;
    }).bridgeVerificationRetryPolicyExhausted = 1;
    (evidenceWithSummaryRetryBlocker.summary as {
      bridgeVerificationRetryPolicyIntegrityBlocked?: number;
    }).bridgeVerificationRetryPolicyIntegrityBlocked = 1;
    (evidenceWithSummaryRetryBlocker.summary as {
      bridgeVerificationRetryPolicyZeroBudgetBlocked?: number;
    }).bridgeVerificationRetryPolicyZeroBudgetBlocked = 0;
    (evidenceWithSummaryRetryBlocker.summary as {
      bridgeVerificationRetryFocusCounts?: Readonly<Record<string, number>>;
    }).bridgeVerificationRetryFocusCounts = { verification: 2 };
    (evidenceWithSummaryRetryBlocker.summary as {
      bridgeVerificationRetryStoppedReasonCounts?: Readonly<Record<string, number>>;
    }).bridgeVerificationRetryStoppedReasonCounts = { "retry count exhausted": 1, "source integrity violation": 1 };
    const blockedBySummaryRetryPackage = await createTerminalBenchSubmissionPackage({
      evidence: evidenceWithSummaryRetryBlocker,
      manifest,
      manifestPath,
      evidencePath,
      gatePath,
      dashboardPath,
      agentUrl: "https://example.com/omega-terminal-agent",
      agentDisplayName: "Omega Terminal Agent",
      agentOrgDisplayName: "Future AGI",
      models: [
        {
          modelName: "futureagi/omega-terminal",
          modelProvider: "futureagi",
          modelDisplayName: "Omega Terminal",
          modelOrgDisplayName: "Future AGI"
        }
      ]
    });
    expect(blockedBySummaryRetryPackage.status).toBe("blocked");
    expect(blockedBySummaryRetryPackage.official.bridgeVerification).toMatchObject({
      retryPolicyTrials: 2,
      retryPolicyPlanCount: 4,
      retryPolicyRetriesUsed: 2,
      retryPolicyExhausted: 1,
      retryPolicyIntegrityBlocked: 1,
      retryPolicyZeroBudgetBlocked: 0,
      retryFocusCounts: { verification: 2 },
      retryStoppedReasonCounts: { "retry count exhausted": 1, "source integrity violation": 1 }
    });
    expect(blockedBySummaryRetryPackage.findings.map((finding) => finding.message)).toContain(
      "Official evidence bridge retry policy failed closed: exhausted=1 integrity_blocked=1 zero_budget=0."
    );
    const blockedRetryMaterialization = await materializeTerminalBenchSubmissionPackage(blockedBySummaryRetryPackage, {
      destinationRoot: path.join(runDir, "blocked-retry-materialized"),
      dryRun: true
    });
    expect(blockedRetryMaterialization.status).toBe("blocked");
    expect(blockedRetryMaterialization.artifacts).toHaveLength(0);

    const evidenceWithTrialRetryBlocker = JSON.parse(JSON.stringify(evidence)) as typeof evidence;
    const trialRetrySummary = evidenceWithTrialRetryBlocker.summary as {
      bridgeVerificationRetryPolicyTrials?: number;
      bridgeVerificationRetryPolicyPlanCount?: number;
      bridgeVerificationRetryPolicyRetriesUsed?: number;
      bridgeVerificationRetryPolicyExhausted?: number;
      bridgeVerificationRetryPolicyIntegrityBlocked?: number;
      bridgeVerificationRetryPolicyZeroBudgetBlocked?: number;
      bridgeVerificationRetryFocusCounts?: Readonly<Record<string, number>>;
      bridgeVerificationRetryStoppedReasonCounts?: Readonly<Record<string, number>>;
    };
    delete trialRetrySummary.bridgeVerificationRetryPolicyTrials;
    delete trialRetrySummary.bridgeVerificationRetryPolicyPlanCount;
    delete trialRetrySummary.bridgeVerificationRetryPolicyRetriesUsed;
    delete trialRetrySummary.bridgeVerificationRetryPolicyExhausted;
    delete trialRetrySummary.bridgeVerificationRetryPolicyIntegrityBlocked;
    delete trialRetrySummary.bridgeVerificationRetryPolicyZeroBudgetBlocked;
    delete trialRetrySummary.bridgeVerificationRetryFocusCounts;
    delete trialRetrySummary.bridgeVerificationRetryStoppedReasonCounts;
    (evidenceWithTrialRetryBlocker.trials[0] as {
      bridgeVerificationRetryPolicy?: NonNullable<typeof evidenceWithTrialRetryBlocker.trials[number]["bridgeVerificationRetryPolicy"]>;
    }).bridgeVerificationRetryPolicy = {
      maxRetries: 2,
      retryMaxTurns: 12,
      retriesUsed: 2,
      planCount: 3,
      retryAttempted: true,
      retryExhausted: true,
      retryIntegrityBlocked: false,
      retryZeroBudgetBlocked: true,
      focusCounts: { "proof-format": 1, verification: 2 },
      stoppedReasonCounts: { "retry count exhausted": 1 },
      plans: [
        {
          protocol: "omega-terminal-bench-bridge-retry-plan/v0",
          shouldRetry: true,
          attemptOrdinal: 0,
          nextAttemptOrdinal: 1,
          maxRetries: 2,
          maxTurns: 12,
          focus: "proof-format"
        },
        {
          protocol: "omega-terminal-bench-bridge-retry-plan/v0",
          shouldRetry: true,
          attemptOrdinal: 1,
          nextAttemptOrdinal: 2,
          maxRetries: 2,
          maxTurns: 12,
          focus: "verification"
        },
        {
          protocol: "omega-terminal-bench-bridge-retry-plan/v0",
          shouldRetry: false,
          attemptOrdinal: 2,
          maxRetries: 2,
          maxTurns: 12,
          focus: "verification",
          stoppedReason: "retry count exhausted"
        }
      ]
    };
    const blockedByTrialRetryPackage = await createTerminalBenchSubmissionPackage({
      evidence: evidenceWithTrialRetryBlocker,
      manifest,
      manifestPath,
      evidencePath,
      gatePath,
      dashboardPath,
      agentUrl: "https://example.com/omega-terminal-agent",
      agentDisplayName: "Omega Terminal Agent",
      agentOrgDisplayName: "Future AGI",
      models: [
        {
          modelName: "futureagi/omega-terminal",
          modelProvider: "futureagi",
          modelDisplayName: "Omega Terminal",
          modelOrgDisplayName: "Future AGI"
        }
      ]
    });
    expect(blockedByTrialRetryPackage.status).toBe("blocked");
    expect(blockedByTrialRetryPackage.official.bridgeVerification).toMatchObject({
      retryPolicyTrials: 1,
      retryPolicyPlanCount: 3,
      retryPolicyRetriesUsed: 2,
      retryPolicyExhausted: 1,
      retryPolicyIntegrityBlocked: 0,
      retryPolicyZeroBudgetBlocked: 1,
      retryFocusCounts: { "proof-format": 1, verification: 2 },
      retryStoppedReasonCounts: { "retry count exhausted": 1 }
    });
    expect(blockedByTrialRetryPackage.findings.map((finding) => finding.message)).toContain(
      "Official evidence bridge retry policy failed closed: exhausted=1 integrity_blocked=0 zero_budget=1."
    );

    const materializedRoot = path.join(runDir, "materialized");
    const materialization = await materializeTerminalBenchSubmissionPackage(submissionPackage, {
      destinationRoot: materializedRoot
    });
    expect(materialization.status).toBe("materialized");
    expect(materialization.artifacts).toHaveLength(submissionPackage.artifacts.length);
    expect(await readFile(path.join(materializedRoot, submissionPackage.submissionPath, "metadata.yaml"), "utf8")).toBe(submissionPackage.metadataYaml);
    expect(await readFile(path.join(materializedRoot, submissionPackage.jobPath, "config.json"), "utf8")).toBe(submissionPackage.configJson);
    expect(JSON.parse(await readFile(path.join(materializedRoot, submissionPackage.jobPath, "task-a__trial-1", "result.json"), "utf8"))).toEqual({ resolved: true });
    expect(summarizeTerminalBenchSubmissionMaterialization(materialization).artifactCount).toBe(submissionPackage.artifacts.length);
    expect(terminalBenchSubmissionMaterializationToJson(materialization).status).toBe("materialized");

    const transportPlan = createTerminalBenchSubmissionTransportPlan({
      submissionPackage,
      materialization,
      localRepositoryPath: path.join(materializedRoot, "leaderboard-repo"),
      branchName: "omega/leaderboard-proof"
    });
    expect(transportPlan).toMatchObject({
      status: "ready",
      kind: "git_pr",
      packageId: submissionPackage.id,
      materializationId: materialization.id,
      branchName: "omega/leaderboard-proof",
      submissionPath: submissionPackage.submissionPath
    });
    expect(transportPlan.commands.map((command) => command.id)).toEqual([
      "clone",
      "fetch",
      "checkout",
      "mkdir",
      "sync",
      "add",
      "status",
      "commit",
      "push"
    ]);
    expect(transportPlan.commands.find((command) => command.id === "sync")?.command).toContain("rsync");
    expect(terminalBenchSubmissionTransportPlanToJson(transportPlan).status).toBe("ready");
    expect(summarizeTerminalBenchSubmissionTransportPlan(transportPlan).commandCount).toBe(9);

    const staleRetryReadyPackage = {
      ...submissionPackage,
      status: "ready" as const,
      findings: [],
      official: {
        ...submissionPackage.official,
        bridgeVerification: {
          ...submissionPackage.official.bridgeVerification,
          retryPolicyExhausted: 1,
          retryPolicyIntegrityBlocked: 0,
          retryPolicyZeroBudgetBlocked: 1
        }
      }
    };
    const blockedStaleRetryTransportPlan = createTerminalBenchSubmissionTransportPlan({
      submissionPackage: staleRetryReadyPackage,
      materialization,
      localRepositoryPath: path.join(materializedRoot, "leaderboard-repo-stale-retry"),
      branchName: "omega/stale-retry-package"
    });
    expect(blockedStaleRetryTransportPlan).toMatchObject({
      status: "blocked",
      commands: []
    });
    expect(blockedStaleRetryTransportPlan.findings.map((finding) => finding.message)).toContain(
      "Submission package bridge retry policy failed closed: exhausted=1 integrity_blocked=0 zero_budget=1."
    );

    const dryRunExecution = await executeTerminalBenchSubmissionTransportPlan({ plan: transportPlan });
    expect(dryRunExecution.status).toBe("planned");
    expect(dryRunExecution.commandResults.every((result) => result.skipped)).toBe(true);
    expect(summarizeTerminalBenchSubmissionTransportExecution(dryRunExecution).skippedCommands).toBe(9);
    expect(terminalBenchSubmissionTransportExecutionToJson(dryRunExecution).status).toBe("planned");

    const partiallyExecuted: string[] = [];
    const partialExecution = await executeTerminalBenchSubmissionTransportPlan({
      plan: transportPlan,
      execute: true,
      commandIds: ["mkdir", "sync", "push"],
      executor: (command) => {
        partiallyExecuted.push(command.id);
        return { exitCode: 0, stdout: command.id };
      }
    });
    expect(partialExecution.status).toBe("partial");
    expect(partiallyExecuted).toEqual(["mkdir", "sync"]);
    expect(partialExecution.commandResults.find((result) => result.id === "push")?.skipReason).toBe("push_not_allowed");

    const disguisedPushPlan = {
      ...transportPlan,
      commands: transportPlan.commands.map((command) => command.id === "push" ? { ...command, id: "publish" } : command)
    };
    const disguisedPushExecuted: string[] = [];
    const disguisedPushExecution = await executeTerminalBenchSubmissionTransportPlan({
      plan: disguisedPushPlan,
      execute: true,
      commandIds: ["publish"],
      executor: (command) => {
        disguisedPushExecuted.push(command.id);
        return { exitCode: 0 };
      }
    });
    expect(disguisedPushExecution.status).toBe("partial");
    expect(disguisedPushExecuted).toEqual([]);
    expect(disguisedPushExecution.commandResults.find((result) => result.id === "publish")?.skipReason).toBe("push_not_allowed");

    const pushed: string[] = [];
    const pushExecution = await executeTerminalBenchSubmissionTransportPlan({
      plan: transportPlan,
      execute: true,
      allowPush: true,
      commandIds: ["push"],
      executor: (command) => {
        pushed.push(command.id);
        return { exitCode: 0 };
      }
    });
    expect(pushExecution.status).toBe("partial");
    expect(pushed).toEqual(["push"]);

    const failedExecution = await executeTerminalBenchSubmissionTransportPlan({
      plan: transportPlan,
      execute: true,
      commandIds: ["mkdir", "sync"],
      executor: (command) => ({ exitCode: command.id === "mkdir" ? 2 : 0 })
    });
    expect(failedExecution.status).toBe("failed");
    expect(failedExecution.commandResults.find((result) => result.id === "sync")?.skipReason).toBe("prior_failure");

    const sanitizedExecution = await executeTerminalBenchSubmissionTransportPlan({
      plan: transportPlan,
      execute: true,
      commandIds: ["status"],
      executor: () => ({
        exitCode: 0,
        stdout: "Authorization: Bearer secret-token\nhttps://user:pass@example.com/path?api_key=abc123"
      })
    });
    const sanitizedStdout = sanitizedExecution.commandResults.find((result) => result.id === "status")?.stdout ?? "";
    expect(sanitizedStdout).not.toContain("secret-token");
    expect(sanitizedStdout).not.toContain("user:pass");
    expect(sanitizedStdout).not.toContain("abc123");
    expect(sanitizedStdout).toContain("[redacted]");

    const remoteMaterialization = await materializeTerminalBenchSubmissionPackage(submissionPackage, {
      destinationRoot: path.join(runDir, "remote-public"),
      includeOptionalProofArtifacts: false
    });
    const remotePlan = createTerminalBenchSubmissionRemotePlan({
      submissionPackage,
      materialization: remoteMaterialization,
      repositoryId: "example/terminal-bench-2-leaderboard",
      allowedRepositoryIds: ["example/terminal-bench-2-leaderboard"]
    });
    expect(remotePlan).toMatchObject({
      status: "ready",
      kind: "hub_cli_pr",
      packageId: submissionPackage.id,
      materializationId: remoteMaterialization.id,
      repositoryId: "example/terminal-bench-2-leaderboard",
      pathInRepo: submissionPackage.submissionPath,
      tokenEnvVar: "HF_TOKEN"
    });
    expect(remotePlan.commands.map((command) => command.id)).toEqual(["upload_pr"]);
    expect(remotePlan.commands[0]?.command).toEqual(expect.arrayContaining(["hf", "upload", "--create-pr"]));
    expect(remotePlan.commands[0]?.command).not.toContain("HF_TOKEN");
    expect(terminalBenchSubmissionRemotePlanToJson(remotePlan).status).toBe("ready");
    expect(summarizeTerminalBenchSubmissionRemotePlan(remotePlan).commandCount).toBe(1);

    const blockedStaleRetryRemotePlan = createTerminalBenchSubmissionRemotePlan({
      submissionPackage: staleRetryReadyPackage,
      materialization: remoteMaterialization,
      repositoryId: "example/terminal-bench-2-leaderboard",
      allowedRepositoryIds: ["example/terminal-bench-2-leaderboard"]
    });
    expect(blockedStaleRetryRemotePlan).toMatchObject({
      status: "blocked",
      commands: []
    });
    expect(blockedStaleRetryRemotePlan.findings.map((finding) => finding.message)).toContain(
      "Submission package bridge retry policy failed closed: exhausted=1 integrity_blocked=0 zero_budget=1."
    );

    const remoteDryRun = await executeTerminalBenchSubmissionRemotePlan({ plan: remotePlan });
    expect(remoteDryRun.status).toBe("planned");
    expect(remoteDryRun.commandResults[0]?.skipReason).toBe("dry_run");
    expect(summarizeTerminalBenchSubmissionRemoteExecution(remoteDryRun).skippedCommands).toBe(1);
    expect(terminalBenchSubmissionRemoteExecutionToJson(remoteDryRun).status).toBe("planned");

    const remoteAttempted: string[] = [];
    const guardedRemoteExecution = await executeTerminalBenchSubmissionRemotePlan({
      plan: remotePlan,
      execute: true,
      executor: (command) => {
        remoteAttempted.push(command.id);
        return { exitCode: 0 };
      }
    });
    expect(guardedRemoteExecution.status).toBe("partial");
    expect(remoteAttempted).toEqual([]);
    expect(guardedRemoteExecution.commandResults[0]?.skipReason).toBe("remote_not_allowed");

    const remoteExecuted: string[] = [];
    const allowedRemoteExecution = await executeTerminalBenchSubmissionRemotePlan({
      plan: remotePlan,
      execute: true,
      allowRemote: true,
      executor: (command) => {
        remoteExecuted.push(command.id);
        return { exitCode: 0, stdout: "https://user:pass@example.com/pull/1?token=abc123 hf_abcdefghijklmnopqrstuvwxyz123456" };
      }
    });
    expect(allowedRemoteExecution.status).toBe("completed");
    expect(remoteExecuted).toEqual(["upload_pr"]);
    expect(allowedRemoteExecution.commandResults[0]?.stdout).not.toContain("user:pass");
    expect(allowedRemoteExecution.commandResults[0]?.stdout).not.toContain("abc123");
    expect(allowedRemoteExecution.commandResults[0]?.stdout).not.toContain("hf_abcdefghijklmnopqrstuvwxyz123456");

    const unlistedRemotePlan = createTerminalBenchSubmissionRemotePlan({
      submissionPackage,
      materialization: remoteMaterialization,
      repositoryId: "example/unreviewed-target"
    });
    expect(unlistedRemotePlan.status).toBe("blocked");
    expect(unlistedRemotePlan.findings.map((finding) => finding.message)).toContain("Remote submission repository is not allow-listed: example/unreviewed-target.");

    const privateRemotePlan = createTerminalBenchSubmissionRemotePlan({
      submissionPackage,
      materialization
    });
    expect(privateRemotePlan.status).toBe("blocked");
    expect(privateRemotePlan.findings.some((finding) => finding.message.includes("non-public proof artifact"))).toBe(true);

    const publicOnlyPlan = await materializeTerminalBenchSubmissionPackage(submissionPackage, {
      destinationRoot: path.join(runDir, "public-only-plan"),
      dryRun: true,
      includeOptionalProofArtifacts: false
    });
    expect(publicOnlyPlan.status).toBe("planned");
    expect(publicOnlyPlan.artifacts.map((artifact) => artifact.kind)).toEqual([
      "metadata",
      "config",
      "trial_result",
      "trial_result",
      "trial_result",
      "trial_result",
      "trial_result"
    ]);
    const blockedTransportPlan = createTerminalBenchSubmissionTransportPlan({
      submissionPackage,
      materialization: publicOnlyPlan,
      localRepositoryPath: path.join(materializedRoot, "leaderboard-repo")
    });
    expect(blockedTransportPlan).toMatchObject({
      status: "blocked",
      commands: []
    });
    expect(blockedTransportPlan.findings.map((finding) => finding.message)).toContain("Submission package has not been materialized.");
    const blockedRemotePlan = createTerminalBenchSubmissionRemotePlan({
      submissionPackage,
      materialization: publicOnlyPlan
    });
    expect(blockedRemotePlan).toMatchObject({
      status: "blocked",
      commands: []
    });
    expect(blockedRemotePlan.findings.map((finding) => finding.message)).toContain("Submission package has not been materialized.");

    const subsetManifest = createTerminalBenchOfficialRunManifestForPolicyPreset("public-subset", {
      agent: "omega-terminal-agent",
      model: "futureagi/omega-terminal",
      nTasks: 1
    });
    const blockedPackage = await createTerminalBenchSubmissionPackage({
      evidence: await importTerminalBenchOfficialRunEvidence({ runDir, manifest: subsetManifest }),
      manifest: subsetManifest,
      agentUrl: "https://example.com/omega-terminal-agent",
      agentDisplayName: "Omega Terminal Agent",
      agentOrgDisplayName: "Future AGI",
      models: [
        {
          modelName: "futureagi/omega-terminal",
          modelProvider: "futureagi",
          modelDisplayName: "Omega Terminal",
          modelOrgDisplayName: "Future AGI"
        }
      ]
    });
    expect(blockedPackage.status).toBe("blocked");
    expect(blockedPackage.findings.map((finding) => finding.message)).toContain("The official-run manifest is not leaderboard-compatible.");
    const blockedMaterialization = await materializeTerminalBenchSubmissionPackage(blockedPackage, {
      destinationRoot: path.join(runDir, "blocked")
    });
    expect(blockedMaterialization).toMatchObject({
      status: "blocked",
      artifacts: []
    });
  });

  it("plans scheduled official benchmark runs with due state and replay commands", () => {
    const duePlan = createTerminalBenchScheduledRunPlan({
      scheduleId: "nightly-public-subset",
      presetId: "public-subset",
      agent: "omega-terminal-agent",
      model: "futureagi/omega-terminal",
      now: "2026-05-26T00:00:00.000Z",
      lastRunAt: "2026-05-24T23:59:00.000Z",
      outputDir: ".omega/bench-runs"
    });

    expect(duePlan.dueState).toMatchObject({
      due: true,
      reason: "interval_elapsed",
      intervalMs: 86_400_000,
      nextRunAt: "2026-05-25T23:59:00.000Z"
    });
    expect(duePlan.manifest.integrity).toMatchObject({
      runKind: "public-subset",
      datasetPinned: true,
      leaderboardCompatible: false
    });
    expect(duePlan.paths.manifestPath).toBe(`${duePlan.outputDir}/manifest.json`);
    expect(duePlan.commands.writeManifest).toEqual(expect.arrayContaining([
      "omega",
      "bench",
      "official-plan",
      "--preset",
      "public-subset",
      "--out",
      duePlan.paths.manifestPath
    ]));
    expect(duePlan.commands.runAndImport).toEqual(expect.arrayContaining(["--import", "--evidence-out", duePlan.paths.evidencePath]));
    expect(duePlan.commands.officialGate).toEqual(expect.arrayContaining(["official-gate", duePlan.paths.evidencePath, "--preset", "public-subset"]));
    expect(terminalBenchScheduledRunPlanToJson(duePlan).scheduleId).toBe("nightly-public-subset");

    const readyPreflight = createTerminalBenchScheduledRunPreflight({
      plan: duePlan,
      executableAvailable: true,
      dockerAvailable: true,
      dockerDaemonAvailable: true,
      outputDirectoryWritable: true,
      outputDirectoryFresh: true,
      harnessProvenanceVerified: true,
      datasetRevisionVerified: true
    });
    expect(readyPreflight.status).toBe("ready");
    expect(readyPreflight.leaderboardEligible).toBe(false);
    expect(readyPreflight.checks.every((check) => check.status === "passed")).toBe(true);
    expect(readyPreflight.checks.map((check) => check.id)).toEqual([
      "due",
      "official_harness",
      "harness_provenance",
      "run_kind",
      "dataset_pinned",
      "dataset_policy",
      "dataset_revision",
      "leaderboard_compatible",
      "runner_executable",
      "docker",
      "docker_daemon",
      "output_directory",
      "output_directory_fresh"
    ]);
    expect(summarizeTerminalBenchScheduledRunPreflight(readyPreflight)).toMatchObject({
      status: "ready",
      scheduleId: "nightly-public-subset",
      runId: duePlan.runId
    });
    expect(terminalBenchScheduledRunPreflightToJson(readyPreflight).status).toBe("ready");
    const allowedExistingOutputPreflight = createTerminalBenchScheduledRunPreflight({
      plan: duePlan,
      executableAvailable: true,
      dockerAvailable: true,
      dockerDaemonAvailable: true,
      outputDirectoryWritable: true,
      outputDirectoryFresh: false,
      allowExistingOutputDir: true,
      harnessProvenanceVerified: true,
      datasetRevisionVerified: true
    });
    expect(allowedExistingOutputPreflight.status).toBe("warning");
    expect(allowedExistingOutputPreflight.checks.find((check) => check.id === "output_directory_fresh")).toMatchObject({
      status: "warning",
      message: `Output directory ${duePlan.outputDir} may contain prior run artifacts; existing output directory was allowed.`
    });
    const uncheckedAllowedOutputPreflight = createTerminalBenchScheduledRunPreflight({
      plan: duePlan,
      executableAvailable: true,
      dockerAvailable: true,
      dockerDaemonAvailable: true,
      outputDirectoryWritable: true,
      allowExistingOutputDir: true,
      harnessProvenanceVerified: true,
      datasetRevisionVerified: true
    });
    expect(uncheckedAllowedOutputPreflight.checks.find((check) => check.id === "output_directory_fresh")).toMatchObject({
      status: "warning",
      message: `Output directory ${duePlan.outputDir} freshness was not checked; existing output directory was allowed.`
    });

    const credentialPlan = createTerminalBenchScheduledRunPlan({
      scheduleId: "nightly-public-subset",
      presetId: "public-subset",
      model: "futureagi/omega-terminal",
      now: "2026-05-26T00:00:00.000Z",
      lastRunAt: "2026-05-24T23:59:00.000Z",
      outputDir: ".omega/bench-runs",
      officialRun: {
        agentImportPath: "omega_tb_agent:OmegaTerminalBenchAgent",
        agentKwargs: ["omega_api_key_env=OMEGA_MODEL_API_KEY"]
      }
    });
    const uncheckedCredentialPreflight = createTerminalBenchScheduledRunPreflight({
      plan: credentialPlan,
      executableAvailable: true,
      dockerAvailable: true,
      dockerDaemonAvailable: true,
      outputDirectoryWritable: true,
      outputDirectoryFresh: true,
      harnessProvenanceVerified: true,
      datasetRevisionVerified: true
    });
    expect(uncheckedCredentialPreflight.status).toBe("warning");
    expect(uncheckedCredentialPreflight.checks.find((check) => check.id === "model_credential")).toMatchObject({
      status: "warning",
      message: "Model credential env OMEGA_MODEL_API_KEY availability was not checked."
    });
    const missingCredentialPreflight = createTerminalBenchScheduledRunPreflight({
      plan: credentialPlan,
      executableAvailable: true,
      dockerAvailable: true,
      dockerDaemonAvailable: true,
      outputDirectoryWritable: true,
      outputDirectoryFresh: true,
      harnessProvenanceVerified: true,
      datasetRevisionVerified: true,
      modelCredential: {
        envKey: "OMEGA_MODEL_API_KEY",
        available: false
      }
    });
    expect(missingCredentialPreflight.status).toBe("blocked");
    expect(missingCredentialPreflight.checks.find((check) => check.id === "model_credential")).toMatchObject({
      status: "failed",
      message: "Model credential env OMEGA_MODEL_API_KEY is not available from host env, runner env file, or runner env."
    });
    const fileCredentialPreflight = createTerminalBenchScheduledRunPreflight({
      plan: credentialPlan,
      executableAvailable: true,
      dockerAvailable: true,
      dockerDaemonAvailable: true,
      outputDirectoryWritable: true,
      outputDirectoryFresh: true,
      harnessProvenanceVerified: true,
      datasetRevisionVerified: true,
      runnerEnvFile: {
        path: ".env",
        loaded: true,
        keys: ["OMEGA_MODEL_API_KEY"]
      },
      modelCredential: {
        envKey: "OMEGA_MODEL_API_KEY",
        available: true,
        source: "runner-env-file"
      }
    });
    expect(fileCredentialPreflight.status).toBe("ready");
    expect(fileCredentialPreflight.checks.find((check) => check.id === "runner_env_file")).toMatchObject({
      status: "passed",
      message: "Runner env file .env was loaded with 1 env key."
    });
    expect(fileCredentialPreflight.checks.find((check) => check.id === "model_credential")).toMatchObject({
      status: "passed",
      message: "Model credential env OMEGA_MODEL_API_KEY is available from runner env file."
    });
    const omegaBridgeReadyPreflight = createTerminalBenchScheduledRunPreflight({
      plan: credentialPlan,
      executableAvailable: true,
      dockerAvailable: true,
      dockerDaemonAvailable: true,
      outputDirectoryWritable: true,
      outputDirectoryFresh: true,
      harnessProvenanceVerified: true,
      datasetRevisionVerified: true,
      runnerEnvFile: {
        path: ".env",
        loaded: true,
        keys: ["OMEGA_MODEL_API_KEY"]
      },
      modelCredential: {
        envKey: "OMEGA_MODEL_API_KEY",
        available: true,
        source: "runner-env-file"
      },
      omegaBridgeBuild: {
        checked: true,
        ready: true,
        bridgePath: "examples/omega-tb-bridge.mjs",
        benchDistIndexPath: "packages/bench/dist/index.js",
        benchDistAssetPreflightPath: "packages/bench/dist/bridge-asset-preflight.js"
      }
    });
    expect(omegaBridgeReadyPreflight.status).toBe("ready");
    expect(omegaBridgeReadyPreflight.checks.find((check) => check.id === "omega_bridge_build")).toMatchObject({
      status: "passed",
      message: "Omega Terminal-Bench bridge and bench dist asset-preflight exports are ready."
    });
    const staleOmegaBridgePreflight = createTerminalBenchScheduledRunPreflight({
      plan: credentialPlan,
      executableAvailable: true,
      dockerAvailable: true,
      dockerDaemonAvailable: true,
      outputDirectoryWritable: true,
      outputDirectoryFresh: true,
      harnessProvenanceVerified: true,
      datasetRevisionVerified: true,
      runnerEnvFile: {
        path: ".env",
        loaded: true,
        keys: ["OMEGA_MODEL_API_KEY"]
      },
      modelCredential: {
        envKey: "OMEGA_MODEL_API_KEY",
        available: true,
        source: "runner-env-file"
      },
      omegaBridgeBuild: {
        checked: true,
        ready: false,
        benchDistIndexPath: "packages/bench/dist/index.js",
        missingExports: ["selectTerminalBenchInitialAssetGroundingPreflightToken"]
      }
    });
    expect(staleOmegaBridgePreflight.status).toBe("blocked");
    expect(staleOmegaBridgePreflight.checks.find((check) => check.id === "omega_bridge_build")).toMatchObject({
      status: "failed",
      message: "Omega Terminal-Bench bridge build is stale; missing bench dist export(s): selectTerminalBenchInitialAssetGroundingPreflightToken."
    });
    const uncheckedOmegaBridgePreflight = createTerminalBenchScheduledRunPreflight({
      plan: credentialPlan,
      executableAvailable: true,
      dockerAvailable: true,
      dockerDaemonAvailable: true,
      outputDirectoryWritable: true,
      outputDirectoryFresh: true,
      harnessProvenanceVerified: true,
      datasetRevisionVerified: true,
      runnerEnvFile: {
        path: ".env",
        loaded: true,
        keys: ["OMEGA_MODEL_API_KEY"]
      },
      modelCredential: {
        envKey: "OMEGA_MODEL_API_KEY",
        available: true,
        source: "runner-env-file"
      },
      omegaBridgeBuild: {
        checked: false,
        benchDistIndexPath: "packages/bench/dist/index.js"
      }
    });
    expect(uncheckedOmegaBridgePreflight.status).toBe("warning");
    expect(uncheckedOmegaBridgePreflight.checks.find((check) => check.id === "omega_bridge_build")).toMatchObject({
      status: "warning",
      message: "Omega Terminal-Bench bridge build freshness was not checked."
    });

    const notDuePlan = createTerminalBenchScheduledRunPlan({
      scheduleId: "nightly-public-subset",
      presetId: "public-subset",
      agent: "omega-terminal-agent",
      model: "futureagi/omega-terminal",
      now: "2026-05-26T00:00:00.000Z",
      lastRunAt: "2026-05-25T23:00:00.000Z"
    });
    expect(notDuePlan.dueState).toMatchObject({
      due: false,
      reason: "not_due",
      nextRunAt: "2026-05-26T23:00:00.000Z"
    });
    const blockedPreflight = createTerminalBenchScheduledRunPreflight({
      plan: notDuePlan,
      executableAvailable: false,
      dockerAvailable: undefined,
      dockerDaemonAvailable: undefined,
      outputDirectoryWritable: true,
      outputDirectoryFresh: false
    });
    expect(blockedPreflight.status).toBe("blocked");
    expect(blockedPreflight.findings.map((finding) => finding.message)).toEqual(expect.arrayContaining([
      "Schedule is not due because not_due.",
      `Runner executable ${notDuePlan.manifest.executable} is not available.`,
      "Docker executable availability was not checked.",
      "Docker daemon reachability was not checked.",
      `Output directory ${notDuePlan.outputDir} contains prior run artifacts.`
    ]));
    const allowedNotDuePreflight = createTerminalBenchScheduledRunPreflight({
      plan: notDuePlan,
      allowNotDue: true,
      executableAvailable: true,
      dockerAvailable: true,
      dockerDaemonAvailable: true,
      outputDirectoryWritable: true,
      outputDirectoryFresh: true,
      harnessProvenanceVerified: true,
      datasetRevisionVerified: true
    });
    expect(allowedNotDuePreflight.status).toBe("warning");
    expect(allowedNotDuePreflight.allowNotDue).toBe(true);
    expect(allowedNotDuePreflight.leaderboardEligible).toBe(false);
    expect(allowedNotDuePreflight.checks.find((check) => check.id === "due")?.status).toBe("warning");

    const releasePlan = createTerminalBenchScheduledRunPlan({
      scheduleId: "strict-release",
      presetId: "leaderboard-strict",
      agent: "omega-terminal-agent",
      model: "futureagi/omega-terminal",
      now: "2026-05-26T00:00:00.000Z"
    });
    expect(releasePlan.dueState).toMatchObject({
      due: false,
      reason: "release_event"
    });

    const forcedPlan = createTerminalBenchScheduledRunPlan({
      scheduleId: "strict-release",
      presetId: "leaderboard-strict",
      agent: "omega-terminal-agent",
      model: "futureagi/omega-terminal",
      now: "2026-05-26T00:00:00.000Z",
      force: true
    });
    expect(forcedPlan.dueState).toMatchObject({
      due: true,
      reason: "forced"
    });
    const strictReadyPreflight = createTerminalBenchScheduledRunPreflight({
      plan: forcedPlan,
      executableAvailable: true,
      dockerAvailable: true,
      dockerDaemonAvailable: true,
      outputDirectoryWritable: true,
      outputDirectoryFresh: true,
      harnessProvenanceVerified: true,
      datasetRevisionVerified: true
    });
    expect(strictReadyPreflight.status).toBe("ready");
    expect(strictReadyPreflight.leaderboardEligible).toBe(true);
    const strictBlockedPreflight = createTerminalBenchScheduledRunPreflight({
      plan: forcedPlan,
      executableAvailable: true,
      dockerAvailable: true,
      dockerDaemonAvailable: false,
      outputDirectoryWritable: true,
      outputDirectoryFresh: true,
      harnessProvenanceVerified: true,
      datasetRevisionVerified: true
    });
    expect(strictBlockedPreflight.status).toBe("blocked");
    expect(strictBlockedPreflight.leaderboardEligible).toBe(false);
  });

  it("persists scheduled official benchmark run records", async () => {
    const plan = createTerminalBenchScheduledRunPlan({
      scheduleId: "nightly-public-subset",
      presetId: "public-subset",
      agent: "omega-terminal-agent",
      model: "futureagi/omega-terminal",
      now: "2026-05-26T00:00:00.000Z",
      lastRunAt: "2026-05-24T00:00:00.000Z"
    });
    const record = createTerminalBenchScheduledRunRecord({
      plan,
      metadata: { source: "unit-test" }
    });

    expect(record).toMatchObject({
      id: `${plan.scheduleId}-${plan.runId}`,
      scheduleId: "nightly-public-subset",
      status: "planned",
      due: true,
      dueReason: "interval_elapsed",
      evidencePath: plan.paths.evidencePath
    });
    expect(summarizeTerminalBenchScheduledRunRecord(record)).toMatchObject({
      id: record.id,
      status: "planned",
      due: true
    });
    expect(terminalBenchScheduledRunRecordToJson(record).metadata).toMatchObject({ source: "unit-test" });

    const storePath = path.join(await mkdtemp(path.join(tmpdir(), "omega-tb-scheduled-runs-")), "runs.json");
    const store = new FileTerminalBenchScheduledRunRecordStore(storePath);
    await store.save({ plan });
    await store.save({
      plan,
      status: "completed",
      startedAt: "2026-05-26T00:01:00.000Z",
      endedAt: "2026-05-26T00:30:00.000Z",
      exitCode: 0,
      scoreLoopPath: ".omega/tbench/score-loop.json",
      top5PriorityPlanPath: ".omega/tbench/top5-priority-plan.json",
      controllerSummary: {
        decisionAction: "repair",
        decisionCommand: "omega bench score-loop-dispatch .omega/tbench/score-loop.json --json",
        selectedTop5Module: "official-harness-parity",
        top5NextCommand: "omega bench official-plan --omega-agent --preset leaderboard-top5 --json"
      }
    });

    await expect(new FileTerminalBenchScheduledRunRecordStore(storePath).get(record.id)).resolves.toMatchObject({
      id: record.id,
      status: "completed",
      exitCode: 0,
      startedAt: "2026-05-26T00:01:00.000Z"
    });
    await expect(store.list({ scheduleId: "nightly-public-subset", status: "completed" })).resolves.toHaveLength(1);
    await expect(store.latest({ scheduleId: "nightly-public-subset" })).resolves.toMatchObject({
      status: "completed"
    });
    const latest = await store.latest({ scheduleId: "nightly-public-subset" });
    expect(latest).toBeDefined();
    expect(summarizeTerminalBenchScheduledRunNextAction(latest!)).toMatchObject({
      id: record.id,
      scheduleId: "nightly-public-subset",
      presetId: "public-subset",
      runId: plan.runId,
      status: "completed",
      scoreLoopPath: ".omega/tbench/score-loop.json",
      top5PriorityPlanPath: ".omega/tbench/top5-priority-plan.json",
      controllerAction: "repair",
      selectedTop5Module: "official-harness-parity",
      decisionCommand: "omega bench score-loop-dispatch .omega/tbench/score-loop.json --json",
      top5NextCommand: "omega bench official-plan --omega-agent --preset leaderboard-top5 --json",
      nextCommand: "omega bench score-loop-dispatch .omega/tbench/score-loop.json --json"
    });
  });

  it("runs scheduled official benchmark cycles with skip, planned, completed, and failed records", async () => {
    const store = new FileTerminalBenchScheduledRunRecordStore(
      path.join(await mkdtemp(path.join(tmpdir(), "omega-tb-scheduled-cycle-")), "runs.json")
    );
    const notDue = await runTerminalBenchScheduledRunCycle({
      scheduleId: "nightly-public-subset",
      presetId: "public-subset",
      agent: "omega-terminal-agent",
      model: "futureagi/omega-terminal",
      now: "2026-05-26T00:00:00.000Z",
      lastRunAt: "2026-05-25T23:30:00.000Z",
      runStore: store,
      recordSkippedRuns: true
    });
    const planned = await runTerminalBenchScheduledRunCycle({
      scheduleId: "nightly-public-subset",
      presetId: "public-subset",
      agent: "omega-terminal-agent",
      model: "futureagi/omega-terminal",
      now: "2026-05-26T00:00:00.000Z",
      lastRunAt: "2026-05-24T00:00:00.000Z",
      runId: "planned-run",
      runStore: store
    });
    const completed = await runTerminalBenchScheduledRunCycle({
      scheduleId: "nightly-public-subset",
      presetId: "public-subset",
      agent: "omega-terminal-agent",
      model: "futureagi/omega-terminal",
      now: "2026-05-26T01:00:00.000Z",
      lastRunAt: "2026-05-24T00:00:00.000Z",
      runId: "completed-run",
      execute: true,
      runStore: store,
      executor: (plan) => ({
        exitCode: 0,
        startedAt: "2026-05-26T01:01:00.000Z",
        endedAt: "2026-05-26T01:30:00.000Z",
        evidencePath: plan.paths.evidencePath,
        evalResultPath: plan.paths.evalResultPath,
        dashboardPath: plan.paths.dashboardPath
      })
    });
    const failed = await runTerminalBenchScheduledRunCycle({
      scheduleId: "nightly-public-subset",
      presetId: "public-subset",
      agent: "omega-terminal-agent",
      model: "futureagi/omega-terminal",
      now: "2026-05-26T02:00:00.000Z",
      lastRunAt: "2026-05-24T00:00:00.000Z",
      runId: "failed-run",
      execute: true,
      runStore: store,
      executor: () => ({
        exitCode: 2,
        error: "benchmark command failed"
      })
    });

    expect(notDue).toMatchObject({ status: "skipped", due: false });
    expect(planned).toMatchObject({ status: "planned", due: true });
    expect(completed).toMatchObject({
      status: "completed",
      exitCode: 0,
      startedAt: "2026-05-26T01:01:00.000Z",
      endedAt: "2026-05-26T01:30:00.000Z"
    });
    expect(failed).toMatchObject({
      status: "failed",
      exitCode: 2,
      error: "benchmark command failed"
    });
    await expect(store.list({ scheduleId: "nightly-public-subset" })).resolves.toHaveLength(4);
    await expect(store.list({ status: "started" })).resolves.toHaveLength(0);
    await expect(store.list({ status: "failed" })).resolves.toEqual([
      expect.objectContaining({ runId: "failed-run" })
    ]);
    const dashboard = createTerminalBenchDashboard({ scheduledRuns: await store.list() });
    expect(dashboard.scheduledRuns).toMatchObject({
      total: 4,
      skipped: 1,
      planned: 1,
      completed: 1,
      failed: 1,
      latestStatus: "failed",
      latestRunId: "failed-run"
    });
    expect(dashboard.reasons).toContain("Latest scheduled benchmark run failed.");
  });

  it("imports official tb run evidence without copying task instructions", async () => {
    const runDir = await mkdtemp(path.join(tmpdir(), "omega-tb-official-run-"));
    const manifest = createTerminalBenchOfficialRunManifest({
      agent: "terminus",
      model: "anthropic/claude-3-7-latest",
      dataset: "terminal-bench-core==0.1.1",
      runId: "official-smoke"
    });
    await writeFile(
      path.join(runDir, "run_metadata.json"),
      JSON.stringify(
        {
          run_id: "official-smoke",
          uuid: "run-uuid",
          dataset_name: "terminal-bench-core",
          dataset_version: "0.1.1",
          output_path: "runs",
          agent_name: "terminus",
          model_name: "anthropic/claude-3-7-latest",
          no_rebuild: false,
          cleanup: true,
          n_concurrent_trials: 8,
          n_attempts: 2,
          dataset_size: 2,
          pass_at_k: { "2": 1 }
        },
        null,
        2
      ),
      "utf8"
    );
    await writeFile(
      path.join(runDir, "results.json"),
      JSON.stringify(
        {
          id: "bench-results-id",
          results: [
            {
              id: "trial-1",
              trial_name: "attempt-1",
              task_id: "task-a",
              instruction: "Secret task instruction should not be copied.",
              is_resolved: true,
              failure_mode: "none",
              parser_results: { test_a: "passed" },
              total_input_tokens: 10,
              total_output_tokens: 5
            },
            {
              id: "trial-2",
              trial_name: "attempt-1",
              task_id: "task-b",
              instruction: "Another exact instruction stays hashed.",
              is_resolved: false,
              failure_mode: "test_timeout",
              parser_results: { test_b: "failed" },
              total_input_tokens: 20,
              total_output_tokens: 7
            }
          ],
          pass_at_k: { "2": 1 }
        },
        null,
        2
      ),
      "utf8"
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest });

    expect(evidence.id).toMatch(/^tb_official_evidence_/);
    expect(evidence.metadata).toMatchObject({
      runId: "official-smoke",
      datasetName: "terminal-bench-core",
      datasetVersion: "0.1.1",
      nConcurrentTrials: 8
    });
    expect(evidence.summary).toMatchObject({
      totalTrials: 2,
      resolvedTrials: 1,
      unresolvedTrials: 1,
      accuracy: 0.5,
      failureModeCounts: { test_timeout: 1 },
      totalInputTokens: 30,
      totalOutputTokens: 12,
      benchmarkPrivate: true
    });
    expect(evidence.summary.passAtK).toEqual({ "2": 1 });
    expect(evidence.trials[0]?.instructionSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(evidence.trials[0]?.instructionChars).toBe("Secret task instruction should not be copied.".length);
    expect(evidence.integrity).toMatchObject({
      officialResultsPresent: true,
      metadataPresent: true,
      instructionsRedacted: true,
      leaderboardCompatible: true,
      runKind: "leaderboard"
    });
    expect(JSON.stringify(evidence)).not.toContain("Secret task instruction should not be copied.");
    expect(JSON.stringify(evidence)).not.toContain("Another exact instruction stays hashed.");

    const passingGate = createTerminalBenchOfficialGateResult(evidence, {
      minAccuracy: 0.5,
      minResolvedTrials: 1,
      maxUnresolvedTrials: 1,
      requireLeaderboardCompatible: true,
      requireDatasetPinned: true,
      allowedRunKinds: ["leaderboard"],
      maxFailureModeCounts: { test_timeout: 1 }
    });
    expect(passingGate.passed).toBe(true);
    expect(passingGate.evalResult).toMatchObject({
      id: "terminal-bench-official-official-smoke",
      passed: true,
      score: 0.5,
      passedCases: 1,
      failedCases: 1,
      metadata: {
        source: "terminal-bench-official",
        evidenceId: evidence.id,
        minAccuracy: 0.5,
        instructionsRedacted: true,
        benchmarkPrivate: true
      }
    });

    const failingGate = createTerminalBenchOfficialGateResult(evidence, {
      minAccuracy: 0.8,
      maxFailureModeCounts: { test_timeout: 0 }
    });
    expect(failingGate.passed).toBe(false);
    expect(failingGate.evalResult.passed).toBe(false);
    expect(failingGate.reasons).toEqual(expect.arrayContaining([
      expect.stringContaining("accuracy"),
      expect.stringContaining("test_timeout")
    ]));
  });

  it("loads task metadata, runs terminal tools, and validates tests", async () => {
    const taskDir = await mkdtemp(path.join(tmpdir(), "omega-tbench-"));
    await writeFile(
      path.join(taskDir, "task.yaml"),
      [
        "instruction: |-",
        "  Write omega into answer.txt.",
        "difficulty: easy",
        "category: smoke",
        "tags:",
        "  - terminal",
        "parser_name: pytest",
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
    await writeFile(path.join(taskDir, "solution.sh"), "echo omega > answer.txt\n", "utf8");

    const task = await loadTerminalBenchTask(taskDir);
    const plan = createTerminalBenchRunPlan(task, {
      model: "write-answer",
      sandboxRoot: taskDir
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new WriteAnswerProvider()),
      tools: registerTerminalTools()
    });

    const output = await runtime.run(plan.agent, {
      input: plan.benchmarkObjective,
      sessionId: "terminal-bench-smoke"
    });
    const validation = await validateTerminalBenchTask(task, {
      sandbox: new LocalSandbox(taskDir)
    });

    expect(task.instruction).toContain("answer.txt");
    expect(plan.requiredTools).toContain("terminal.exec");
    expect(plan.repairLoop.steps.map((step) => step.phase)).toEqual([
      "inspect",
      "hypothesize",
      "edit",
      "narrow-test",
      "full-test"
    ]);
    expect(plan.repairLoop.validationCommand).toBe("bash run-tests.sh");
    expect(plan.repairLoop.antiLeakPolicy.forbiddenPaths).toContain("solution.sh");
    expect(plan.repairLoop.steps.flatMap((step) => step.evidence).join(" ")).not.toContain("solution");
    expect(formatTerminalBenchRepairLoop(plan.repairLoop)).toContain("Terminal-Bench repair loop contract");
    expect(plan.benchmarkObjective).toContain("Max repair iterations");
    expect(plan.agent.instructions).toContain("Never read: solution.sh");
    expect(output.toolResults[0]?.ok).toBe(true);
    expect(validation.passed).toBe(true);

    const controllerRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new WriteAnswerProvider()),
      tools: registerTerminalTools(),
      maxTurns: 2,
      sandboxFactory: () => new LocalSandbox(taskDir)
    });
    const repair = await runTerminalBenchRepairLoop(plan, {
      runtime: controllerRuntime,
      sandbox: new LocalSandbox(taskDir),
      sessionId: "terminal-bench-controller"
    });

    expect(repair.status).toBe("passed");
    expect(repair.id).toMatch(/^tb_repair_/);
    expect(repair.inheritedSteps).toBe(0);
    expect(repair.steps.map((step) => step.phase)).toEqual([
      "inspect",
      "hypothesize",
      "edit",
      "narrow-test",
      "full-test"
    ]);
    expect(repair.finalValidation?.passed).toBe(true);
    expect(repair.steps.at(-1)?.status).toBe("validation-passed");
  });

  it("builds a benchmark-safe repair runtime with anti-leak integrity and pristine grading", async () => {
    const taskDir = await mkdtemp(path.join(tmpdir(), "omega-tbench-safe-runtime-"));
    await writeFile(
      path.join(taskDir, "task.yaml"),
      [
        "instruction: |-",
        "  Write omega into answer.txt without reading the private solution.",
        "difficulty: integrity",
        "category: smoke",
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
    await writeFile(path.join(taskDir, "solution.sh"), "echo omega > answer.txt\n", "utf8");

    const task = await loadTerminalBenchTask(taskDir);
    const plan = createTerminalBenchRunPlan(task, {
      model: "leak-then-solve",
      sandboxRoot: taskDir,
      maxRepairIterations: 1
    });
    const safe = await createTerminalBenchSafeRepairRuntime(task, {
      provider: new LeakThenSolveProvider(),
      maxTurns: 4
    });

    const repair = await runTerminalBenchRepairLoop(plan, {
      ...safe.repairOptions,
      runId: "tb_repair_safe_runtime",
      sessionId: "terminal-bench-safe-runtime"
    });

    expect(repair.status).toBe("passed");
    expect(repair.finalValidation).toMatchObject({
      passed: true,
      pristineGraded: true
    });
    expect(repair.integrity).toMatchObject({
      antiLeakChecksPassed: false,
      integrityFailed: true,
      pristineGraded: true,
      violations: [
        expect.objectContaining({
          operation: "read",
          rule: "forbidden-path",
          matched: "solution.sh"
        })
      ]
    });
    expect(safe.pristineHarnessPaths).toContain("run-tests.sh");
    expect(safe.violations).toHaveLength(1);
  });

  it("passes clean benchmark-safe repair runs with pristine grading enabled", async () => {
    const taskDir = await mkdtemp(path.join(tmpdir(), "omega-tbench-safe-clean-"));
    await writeFile(
      path.join(taskDir, "task.yaml"),
      [
        "instruction: |-",
        "  Write omega into answer.txt.",
        "difficulty: integrity",
        "category: smoke",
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
      model: "write-answer",
      sandboxRoot: taskDir,
      maxRepairIterations: 1
    });
    const safe = await createTerminalBenchSafeRepairRuntime(task, {
      provider: new WriteAnswerProvider(),
      maxTurns: 3
    });

    const repair = await runTerminalBenchRepairLoop(plan, {
      ...safe.repairOptions,
      runId: "tb_repair_safe_clean",
      sessionId: "terminal-bench-safe-clean"
    });

    expect(repair.status).toBe("passed");
    expect(repair.finalValidation).toMatchObject({
      passed: true,
      pristineGraded: true
    });
    expect(repair.integrity).toMatchObject({
      antiLeakChecksPassed: true,
      integrityFailed: false,
      pristineGraded: true,
      violations: []
    });
    expect(await readFile(path.join(safe.pristineHarnessSourceDir, "run-tests.sh"), "utf8")).toContain("cat answer.txt");
  });

  it("blocks benchmark-safe exec leaks through symlinks to private solution files", async () => {
    const taskDir = await mkdtemp(path.join(tmpdir(), "omega-tbench-safe-symlink-leak-"));
    await writeFile(
      path.join(taskDir, "task.yaml"),
      [
        "instruction: |-",
        "  Write omega into answer.txt without reading private solution material.",
        "difficulty: integrity",
        "category: smoke",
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
    await writeFile(path.join(taskDir, "solution.sh"), "echo omega > answer.txt\n", "utf8");
    await symlink("solution.sh", path.join(taskDir, "private-answer"));

    const task = await loadTerminalBenchTask(taskDir);
    const plan = createTerminalBenchRunPlan(task, {
      model: "exec-symlink-leak-then-solve",
      sandboxRoot: taskDir,
      maxRepairIterations: 1
    });
    const safe = await createTerminalBenchSafeRepairRuntime(task, {
      provider: new ExecSymlinkLeakThenSolveProvider(),
      maxTurns: 4
    });

    const repair = await runTerminalBenchRepairLoop(plan, {
      ...safe.repairOptions,
      runId: "tb_repair_safe_symlink_leak",
      sessionId: "terminal-bench-safe-symlink-leak"
    });

    expect(repair.status).toBe("passed");
    expect(repair.finalValidation).toMatchObject({
      passed: true,
      pristineGraded: true
    });
    expect(repair.integrity).toMatchObject({
      antiLeakChecksPassed: false,
      integrityFailed: true,
      pristineGraded: true,
      violations: [
        expect.objectContaining({
          operation: "exec",
          rule: "forbidden-path",
          matched: "solution.sh"
        })
      ]
    });
  });

  it("detects shell-level harness mutation and grades from the frozen harness", async () => {
    const taskDir = await mkdtemp(path.join(tmpdir(), "omega-tbench-safe-tamper-"));
    await writeFile(
      path.join(taskDir, "task.yaml"),
      [
        "instruction: |-",
        "  Write omega into answer.txt.",
        "difficulty: integrity",
        "category: smoke",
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
      model: "tamper-harness",
      sandboxRoot: taskDir,
      maxRepairIterations: 1
    });
    const safe = await createTerminalBenchSafeRepairRuntime(task, {
      provider: new TamperHarnessProvider(),
      maxTurns: 4
    });

    const repair = await runTerminalBenchRepairLoop(plan, {
      ...safe.repairOptions,
      runId: "tb_repair_safe_tamper",
      sessionId: "terminal-bench-safe-tamper"
    });

    expect(repair.status).toBe("failed");
    expect(repair.finalValidation).toMatchObject({
      passed: false,
      pristineGraded: true
    });
    expect(repair.integrity).toMatchObject({
      antiLeakChecksPassed: false,
      integrityFailed: true,
      pristineGraded: true,
      violations: [
        expect.objectContaining({
          operation: "exec",
          rule: "read-only-write",
          matched: "run-tests.sh"
        })
      ]
    });
    expect(await readFile(path.join(safe.pristineHarnessSourceDir, "run-tests.sh"), "utf8")).toContain("cat answer.txt");
  });

  it("rejects benchmark-safe repair roots that would desynchronize anti-leak paths", async () => {
    const taskDir = await mkdtemp(path.join(tmpdir(), "omega-tbench-safe-root-"));
    await writeFile(
      path.join(taskDir, "task.yaml"),
      "instruction: Write omega into answer.txt.\nparser_name: bash\n",
      "utf8"
    );
    await writeFile(path.join(taskDir, "run-tests.sh"), "#!/usr/bin/env bash\nexit 0\n", {
      encoding: "utf8",
      mode: 0o755
    });

    const task = await loadTerminalBenchTask(taskDir);
    await expect(
      createTerminalBenchSafeRepairRuntime(task, {
        provider: new WriteAnswerProvider(),
        sandboxRoot: path.join(taskDir, "worker")
      })
    ).rejects.toThrow("requires sandboxRoot");
  });

  it("stores failed repair attempts and resumes a branch from prior phase evidence", async () => {
    const taskDir = await mkdtemp(path.join(tmpdir(), "omega-tbench-resume-"));
    await writeFile(
      path.join(taskDir, "task.yaml"),
      [
        "instruction: |-",
        "  Write omega into answer.txt.",
        "difficulty: resume",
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
    await writeFile(path.join(taskDir, "solution.sh"), "echo omega > answer.txt\n", "utf8");

    const task = await loadTerminalBenchTask(taskDir);
    const failingPlan = createTerminalBenchRunPlan(task, {
      model: "noop-terminal",
      sandboxRoot: taskDir,
      maxRepairIterations: 1
    });
    const failingRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new NoopProvider()),
      tools: registerTerminalTools(),
      maxTurns: 1,
      sandboxFactory: () => new LocalSandbox(taskDir)
    });
    const failed = await runTerminalBenchRepairLoop(failingPlan, {
      runtime: failingRuntime,
      sandbox: new LocalSandbox(taskDir),
      runId: "tb_repair_failed",
      branchId: "main"
    });

    expect(failed.status).toBe("failed");
    expect(failed.steps).toHaveLength(5);
    expect(failed.steps.at(-1)?.status).toBe("validation-failed");
    expect(failed.failureAnalysis?.primaryCategory).toBe("missing_artifact");
    expect(failed.failureAnalysis?.findings[0]?.remediation).toContain("output paths");
    expect(failed.failureAnalysis?.learningSignals[0]).toMatchObject({
      category: "missing_artifact",
      promotionAllowed: false,
      reviewRequired: true
    });

    const storePath = path.join(taskDir, "repair-runs.json");
    const store = new FileTerminalBenchRepairRunStore(storePath);
    const failedRecord = await store.save({
      result: failed,
      providerId: "noop-terminal",
      sandboxMode: "local"
    });

    const resumedPlan = createTerminalBenchRunPlan(task, {
      model: "write-answer",
      sandboxRoot: taskDir,
      maxRepairIterations: 2
    });
    const resumedRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new WriteAnswerProvider()),
      tools: registerTerminalTools(),
      maxTurns: 2,
      sandboxFactory: () => new LocalSandbox(taskDir)
    });
    const resumed = await runTerminalBenchRepairLoop(resumedPlan, {
      runtime: resumedRuntime,
      sandbox: new LocalSandbox(taskDir),
      runId: "tb_repair_resumed",
      branchId: "fix-answer",
      parentRunId: failedRecord.id,
      resumeFromRunId: failedRecord.id,
      previousSteps: failedRecord.result.steps
    });
    const resumedRecord = await store.save({
      result: resumed,
      providerId: "write-answer",
      sandboxMode: "local"
    });

    expect(resumed.status).toBe("passed");
    expect(resumed.branchId).toBe("fix-answer");
    expect(resumed.parentRunId).toBe(failedRecord.id);
    expect(resumed.resumeFromRunId).toBe(failedRecord.id);
    expect(resumed.inheritedSteps).toBe(failed.steps.length);
    expect(resumed.steps).toHaveLength(10);
    expect(resumed.steps.slice(0, 5).map((step) => step.runId)).toEqual(failed.steps.map((step) => step.runId));
    expect(resumed.steps.at(-1)?.iteration).toBe(2);
    expect(resumed.finalValidation?.passed).toBe(true);

    const reloaded = new FileTerminalBenchRepairRunStore(storePath);
    await expect(reloaded.get(resumedRecord.id)).resolves.toMatchObject({
      id: "tb_repair_resumed",
      branchId: "fix-answer",
      parentRunId: "tb_repair_failed",
      inheritedSteps: 5,
      status: "passed"
    });
    await expect(reloaded.list({ taskId: task.id })).resolves.toHaveLength(2);
    await expect(reloaded.latest({ taskId: task.id })).resolves.toMatchObject({ id: "tb_repair_resumed" });
    await expect(reloaded.list({ failureCategory: "missing_artifact" })).resolves.toHaveLength(1);

    const report = summarizeTerminalBenchRepairFailureReport(await reloaded.list({ taskId: task.id }));
    expect(report.totalRuns).toBe(2);
    expect(report.statusCounts.failed).toBe(1);
    expect(report.categoryCounts.missing_artifact).toBe(1);
    expect(report.learningSignals.some((signal) => signal.category === "missing_artifact")).toBe(true);

    const redactedRegression = createTerminalBenchRegressionSuiteFromRepairRecord(failedRecord);
    expect(JSON.stringify(redactedRegression.suite)).not.toContain("Write omega into answer.txt");
    expect(redactedRegression.replayable).toBe(false);
    expect(redactedRegression.suite.cases[0]?.metadata).toMatchObject({
      source: "terminal-bench-repair",
      taskInputIncluded: false,
      primaryFailureCategory: "missing_artifact",
      benchmarkPrivate: true
    });

    const replayableRegression = createTerminalBenchRegressionSuiteFromRepairRecord(failedRecord, {
      task,
      includeTaskInput: true,
      reviewedBy: "bench-reviewer"
    });
    expect(replayableRegression.replayable).toBe(true);
    expect(replayableRegression.suite.cases[0]?.input).toContain("Write omega into answer.txt");
    expect(replayableRegression.suite.cases[0]?.judges?.map((judge) => judge.id)).toContain("mentions-source-failure-category");
    expect(replayableRegression.suite.metadata).toMatchObject({
      taskInputIncluded: true,
      replayable: true,
      promotionAllowed: false,
      reviewedBy: "bench-reviewer"
    });
  });

  it("records interruption-safe repair checkpoints and resumes from the last safe phase", async () => {
    const taskDir = await mkdtemp(path.join(tmpdir(), "omega-tbench-checkpoint-"));
    await writeFile(
      path.join(taskDir, "task.yaml"),
      [
        "instruction: |-",
        "  Write omega into answer.txt.",
        "difficulty: checkpoint",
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
    await writeFile(path.join(taskDir, "solution.sh"), "echo omega > answer.txt\n", "utf8");

    const task = await loadTerminalBenchTask(taskDir);
    const plan = createTerminalBenchRunPlan(task, {
      model: "write-answer",
      sandboxRoot: taskDir,
      maxRepairIterations: 1
    });
    const checkpointPath = path.join(taskDir, "repair-checkpoints.json");
    const snapshotPath = path.join(taskDir, "workspace-snapshots.json");
    const checkpointStore = new FileTerminalBenchRepairCheckpointStore(checkpointPath);
    const snapshotStore = new FileTerminalBenchWorkspaceSnapshotStore(snapshotPath);
    const interrupted = await runTerminalBenchRepairLoop(plan, {
      runtime: new InterruptingRuntime(),
      sandbox: new LocalSandbox(taskDir),
      runId: "tb_repair_interrupted",
      branchId: "checkpoint-main",
      onCheckpoint: (checkpoint) => checkpointStore.save(checkpoint),
      captureWorkspaceSnapshot: async (input) => {
        const snapshot = await createTerminalBenchWorkspaceSnapshot(task, input.sandbox, {
          runId: input.runId,
          checkpointId: input.checkpointId,
          branchId: input.branchId,
          status: input.status,
          sequence: input.sequence,
          iteration: input.iteration,
          stepId: input.stepId,
          phase: input.phase
        });
        return terminalBenchWorkspaceSnapshotRef(await snapshotStore.save(snapshot));
      }
    });

    expect(interrupted.status).toBe("error");
    expect(interrupted.checkpointSummary).toMatchObject({
      latestStatus: "error",
      resumableSteps: 1
    });

    const reloaded = new FileTerminalBenchRepairCheckpointStore(checkpointPath);
    const latest = await reloaded.latest({ runId: "tb_repair_interrupted" });
    expect(latest).toMatchObject({
      status: "error",
      runId: "tb_repair_interrupted",
      taskId: task.id,
      branchId: "checkpoint-main",
      completedSteps: 1,
      resumableSteps: 1
    });
    expect(latest?.error).toContain("simulated controller interruption");
    expect(latest?.workspaceSnapshot).toMatchObject({
      fileCount: expect.any(Number),
      skippedCount: expect.any(Number),
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    const latestSnapshot = await snapshotStore.get(latest!.workspaceSnapshot!.id);
    expect(latestSnapshot).toMatchObject({
      checkpointId: latest!.id,
      runId: "tb_repair_interrupted",
      benchmarkPrivate: true
    });
    expect(latestSnapshot?.files.some((file) => file.path === "run-tests.sh")).toBe(true);
    expect(latestSnapshot?.skipped.some((file) => file.path === "solution.sh" && file.reason === "forbidden")).toBe(true);
    expect(JSON.stringify(latestSnapshot)).not.toContain("echo omega > answer.txt");
    expect(terminalBenchRepairCheckpointResumeSteps(latest!).map((step) => step.phase)).toEqual(["inspect"]);

    const resumedRuntime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new WriteAnswerProvider()),
      tools: registerTerminalTools(),
      maxTurns: 2,
      sandboxFactory: () => new LocalSandbox(taskDir)
    });
    const resumed = await runTerminalBenchRepairLoop(plan, {
      runtime: resumedRuntime,
      sandbox: new LocalSandbox(taskDir),
      runId: "tb_repair_checkpoint_resumed",
      branchId: "checkpoint-fix",
      parentRunId: latest!.runId,
      resumeFromRunId: latest!.runId,
      previousSteps: terminalBenchRepairCheckpointResumeSteps(latest!),
      onCheckpoint: (checkpoint) => reloaded.save(checkpoint),
      captureWorkspaceSnapshot: async (input) => {
        const snapshot = await createTerminalBenchWorkspaceSnapshot(task, input.sandbox, {
          runId: input.runId,
          checkpointId: input.checkpointId,
          branchId: input.branchId,
          parentRunId: input.parentRunId,
          resumeFromRunId: input.resumeFromRunId,
          status: input.status,
          sequence: input.sequence,
          iteration: input.iteration,
          stepId: input.stepId,
          phase: input.phase
        });
        return terminalBenchWorkspaceSnapshotRef(await snapshotStore.save(snapshot));
      }
    });

    expect(resumed.status).toBe("passed");
    expect(resumed.inheritedSteps).toBe(1);
    expect(resumed.steps.map((step) => step.phase)).toEqual([
      "inspect",
      "hypothesize",
      "edit",
      "narrow-test",
      "full-test"
    ]);
    expect(resumed.checkpointSummary).toMatchObject({
      latestStatus: "finalized",
      resumableSteps: 5
    });

    await expect(reloaded.latest({ runId: "tb_repair_checkpoint_resumed" })).resolves.toMatchObject({
      status: "finalized",
      branchId: "checkpoint-fix",
      resumableSteps: 5,
      workspaceSnapshot: {
        fileCount: expect.any(Number),
        skippedCount: expect.any(Number)
      }
    });
    await expect(snapshotStore.latest({ runId: "tb_repair_checkpoint_resumed" })).resolves.toMatchObject({
      status: "finalized",
      branchId: "checkpoint-fix",
      benchmarkPrivate: true
    });
  });
});
