// Coding bench adapter — one concern: turn a CodingTask into an AgentTaskInput and grade the finished
// attempt by REAL execution. The verifier never trusts prose: it builds a sandbox over the SAME workspace
// the agent edited, writes any hidden (anti-peek) tests AFTER the attempt, runs the fixed verify command,
// and the exit code is the verdict. A verify that never ran (a sandbox throw) is an honest FAIL, never a
// pass — an ungradable attempt is a fail with a reason.

import { createSandbox } from "@omega/core";
import type { Sandbox, SandboxCommandResult } from "@omega/core";
import type { AgentTaskResult } from "../../../agent/contract.js";
import type {
  BenchAdapter,
  BenchTaskDescriptor,
  ListTasksOptions,
  PrepareContext,
  PreparedAttempt,
  TaskScore
} from "../../types.js";
import { BUNDLED_CODING_TASKS, loadCodingTasks, type CodingTask } from "./dataset.js";

const TAIL_CHARS = 1_500;
const ARTIFACT_CHARS = 2_000;
const REASON_CHARS = 300;

/** Recover the full CodingTask a descriptor was built from (carried opaquely in `meta.task`). */
function codingTaskFromDescriptor(descriptor: BenchTaskDescriptor): CodingTask {
  const carried = descriptor.meta?.task;
  if (carried !== undefined) {
    return carried as CodingTask;
  }
  const bundled = BUNDLED_CODING_TASKS.find((t) => t.taskId === descriptor.id);
  if (bundled === undefined) {
    throw new Error(`unknown coding task ${descriptor.id} (no meta payload and not bundled)`);
  }
  return bundled;
}

/** Build the failure reason: the assertion-failure region of stderr (fallback stdout), capped. */
function failureReason(stderr: string, stdout: string): string {
  const text = stderr.trim() !== "" ? stderr : stdout;
  const lines = text.split("\n");
  const idx = lines.findIndex((line) => /assert/i.test(line));
  const region = idx >= 0 ? lines.slice(idx).join("\n") : text;
  return region.trim().slice(0, REASON_CHARS);
}

/** Read the produced artifact for diagnosis, capped; undefined when not requested or absent. */
async function readArtifact(sandbox: Sandbox, expectedArtifact: string | undefined): Promise<string | undefined> {
  if (expectedArtifact === undefined) {
    return undefined;
  }
  try {
    return (await sandbox.readFile(expectedArtifact)).slice(0, ARTIFACT_CHARS);
  } catch {
    return undefined;
  }
}

/** Grade one finished attempt over `workdir` by executing the task's verify command. */
async function scoreByExecution(task: CodingTask, workdir: string): Promise<TaskScore> {
  const sandbox = createSandbox({ mode: "local", root: workdir, inheritEnv: true }); // benchmark runs keep the host environment

  // Write withheld verification files only after the attempt, so the agent cannot read or tamper with them.
  for (const file of task.hiddenTestFiles ?? []) {
    await sandbox.writeFile(file.path, file.contents);
  }

  let run: SandboxCommandResult;
  try {
    run = await sandbox.run({
      command: task.verify.command,
      args: [...task.verify.args],
      timeoutMs: task.verify.timeoutMs
    });
  } catch (error) {
    // The verify command never executed — that is a fail with a distinct grader, never a silent pass.
    return {
      pass: false,
      grader: "coding-verify-error",
      reason: `verify command did not run: ${(error as Error).message}`.slice(0, REASON_CHARS),
      details: { error: (error as Error).message, command: task.verify.command, args: task.verify.args }
    };
  }

  const pass = run.exitCode === 0 && !run.timedOut;
  const artifact = await readArtifact(sandbox, task.expectedArtifact);
  const details: Record<string, unknown> = {
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    stdoutTail: run.stdout.slice(-TAIL_CHARS),
    stderrTail: run.stderr.slice(-TAIL_CHARS),
    ...(artifact !== undefined ? { actual: artifact } : {})
  };

  if (pass) {
    return { pass: true, grader: "coding-verify-exec", details };
  }
  const reason = run.timedOut
    ? `verify timed out after ${task.verify.timeoutMs}ms`
    : failureReason(run.stderr, run.stdout);
  return { pass: false, grader: "coding-verify-exec", reason, details };
}

/** The coding adapter: a bundled coding-style smoke set (or an external JSONL), graded by real exec. */
export function createCodingAdapter(): BenchAdapter {
  return {
    id: "coding-local",
    title: "Coding (local exec)",
    category: "coding",
    requires: [],
    async listTasks(options?: ListTasksOptions): Promise<readonly BenchTaskDescriptor[]> {
      let tasks = loadCodingTasks(options?.datasetPath);
      if (options?.taskIds !== undefined) {
        const wanted = new Set(options.taskIds);
        tasks = tasks.filter((t) => wanted.has(t.taskId));
      }
      if (options?.limit !== undefined) {
        tasks = tasks.slice(0, options.limit);
      }
      // Carry the full task opaquely in `meta.task` so prepare() reconstructs it even from a JSONL dataset.
      return tasks.map((task) => ({
        id: task.taskId,
        title: task.goal.slice(0, 80),
        tags: [task.language],
        meta: { task }
      }));
    },
    async prepare(task: BenchTaskDescriptor, ctx: PrepareContext): Promise<PreparedAttempt> {
      const coding = codingTaskFromDescriptor(task);
      const workdir = ctx.workdirRoot;
      return {
        input: {
          taskId: coding.taskId,
          goal: coding.goal,
          workdir,
          seedFiles: coding.seedFiles.map((f) => ({ path: f.path, contents: f.contents }))
        },
        async score(_result: AgentTaskResult): Promise<TaskScore> {
          return scoreByExecution(coding, workdir);
        }
      };
    }
  };
}
