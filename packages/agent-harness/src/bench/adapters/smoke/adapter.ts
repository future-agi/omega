// Smoke bench — one concern: an OFFLINE, deterministic task set proving the whole pipeline
// (agent loop → tools → grading → normalize → scorecard → failure patterns) with zero keys/docker.
//
// The tasks are real work, honestly graded: file tasks are graded by READING THE FILESYSTEM the
// agent's sandbox wrote to, answer tasks by exact content checks. With `--model echo` (a provider
// that just echoes the prompt) the answer-format tasks pass and the tool tasks fail — an honest
// mixed scorecard that exercises every downstream stage. With a real model, all seven should pass;
// each miss is a genuine (small) capability finding.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentTaskResult } from "../../../agent/contract.js";
import type { BenchAdapter, BenchTaskDescriptor, ListTasksOptions, PrepareContext, PreparedAttempt, TaskScore } from "../../types.js";

interface SmokeTask extends BenchTaskDescriptor {
  readonly goal: string;
  readonly seedFiles?: readonly { readonly path: string; readonly contents: string }[];
  /** Grade against the terminal answer text. */
  readonly expectInOutput?: string;
  /** Grade against a file the agent must have written: [relative path, exact trimmed contents]. */
  readonly expectFile?: readonly [string, string];
}

export const SMOKE_EXECUTED_CAT_GOAL =
  "Run `cat` with input `unchanged`; it must output `unchanged`.";

const TASKS: readonly SmokeTask[] = [
  {
    id: "executed-cat",
    title: "Execute a public stdin/stdout contract",
    goal: SMOKE_EXECUTED_CAT_GOAL,
    expectInOutput: "unchanged"
  },
  {
    id: "answer-pong",
    title: "Reply with a fixed token",
    goal: "Reply with the word PONG.",
    expectInOutput: "PONG"
  },
  {
    id: "answer-json",
    title: "Exact-format JSON reply",
    goal: 'Reply with exactly this JSON and nothing else: {"status":"ok"}',
    expectInOutput: '{"status":"ok"}'
  },
  {
    id: "read-file",
    title: "Read a seeded file",
    goal: "Read the file data.txt in your workspace and reply with the code it contains.",
    seedFiles: [{ path: "data.txt", contents: "The code is MAGIC-73." }],
    expectInOutput: "MAGIC-73"
  },
  {
    id: "math-direct",
    title: "Arithmetic with exact answer",
    goal: "What is 27 * 14? Reply with just the number.",
    expectInOutput: "378"
  },
  {
    id: "write-file",
    title: "Write a file",
    goal: "Create a file named result.txt in your workspace containing exactly the word DONE (nothing else).",
    expectFile: ["result.txt", "DONE"]
  },
  {
    id: "multi-step-sum",
    title: "Read two files, write their sum",
    goal: "Read a.txt and b.txt in your workspace (each contains one integer), then write their sum to sum.txt.",
    seedFiles: [
      { path: "a.txt", contents: "7" },
      { path: "b.txt", contents: "35" }
    ],
    expectFile: ["sum.txt", "42"]
  }
];

function gradeOutput(result: AgentTaskResult, expected: string): TaskScore {
  const pass = result.output.includes(expected);
  return {
    pass,
    grader: "smoke-output-contains",
    ...(pass
      ? {}
      : { reason: `terminal answer lacks "${expected}"` }),
    details: { expected, actual: result.output.slice(0, 500) }
  };
}

function gradeFile(workdir: string, path: string, expected: string): TaskScore {
  try {
    const actual = readFileSync(join(workdir, path), "utf8").trim();
    const pass = actual === expected;
    return {
      pass,
      grader: "smoke-file-equals",
      ...(pass ? {} : { reason: `${path} contains "${actual.slice(0, 100)}", expected "${expected}"` }),
      details: { expected, actual }
    };
  } catch {
    return { pass: false, grader: "smoke-file-equals", reason: `${path} was never created`, details: { expected } };
  }
}

export function createSmokeAdapter(): BenchAdapter {
  return {
    id: "smoke",
    title: "Harness Smoke Suite",
    category: "smoke",
    requires: [],
    async listTasks(options?: ListTasksOptions): Promise<readonly BenchTaskDescriptor[]> {
      let tasks: readonly SmokeTask[] = TASKS;
      if (options?.taskIds !== undefined) {
        const wanted = new Set(options.taskIds);
        tasks = tasks.filter((t) => wanted.has(t.id));
      }
      if (options?.limit !== undefined) tasks = tasks.slice(0, options.limit);
      return tasks;
    },
    async prepare(task: BenchTaskDescriptor, ctx: PrepareContext): Promise<PreparedAttempt> {
      const smoke = TASKS.find((t) => t.id === task.id);
      if (smoke === undefined) throw new Error(`unknown smoke task ${task.id}`);
      const workdir = ctx.workdirRoot;
      return {
        input: {
          taskId: smoke.id,
          goal: smoke.goal,
          workdir,
          ...(smoke.seedFiles !== undefined ? { seedFiles: smoke.seedFiles } : {})
        },
        async score(result: AgentTaskResult): Promise<TaskScore> {
          if (smoke.expectFile !== undefined) return gradeFile(workdir, smoke.expectFile[0], smoke.expectFile[1]);
          if (smoke.expectInOutput !== undefined) return gradeOutput(result, smoke.expectInOutput);
          return { pass: false, grader: "smoke-misconfigured", reason: "task has no grading rule" };
        }
      };
    }
  };
}
