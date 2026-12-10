// BenchAdapter: a bench of your own. Each task asks for lines in a file, and the grader reads the
// file back from the attempt's workspace. The third task needs a fixture that does not exist, so its
// prepare throws and the runner records it as skipped. The agent is a stand-in that writes only the
// first line it is asked for, so no model is involved.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runBench,
  scoreRun,
  type AgentRunner,
  type BenchAdapter,
  type BenchTaskDescriptor,
  type TaskScore
} from "@omega/agent-harness";

interface FileTask {
  readonly file: string;
  readonly lines: readonly string[];
  readonly fixture?: string;
}

const TASKS: readonly BenchTaskDescriptor[] = [
  { id: "greeting", title: "One line", meta: { file: "greeting.txt", lines: ["hello"] } },
  { id: "csv", title: "Two lines", meta: { file: "people.csv", lines: ["name,age", "Ada,36"] } },
  { id: "copy", title: "Needs a file", meta: { file: "copy.txt", lines: ["x"], fixture: "in.txt" } }
];

export function createFileBench(fixtures: string): BenchAdapter {
  return {
    id: "file-tasks", // (1)
    title: "Write files",
    category: "coding",
    requires: [], // (2)
    async listTasks(options = {}) {
      const { taskIds, limit } = options; // (3)
      const picked = taskIds ? TASKS.filter((task) => taskIds.includes(task.id)) : TASKS;
      return limit !== undefined ? picked.slice(0, limit) : picked;
    },
    async prepare(task, ctx) {
      const spec = task.meta as unknown as FileTask;
      if (spec.fixture !== undefined && !existsSync(join(fixtures, spec.fixture))) {
        throw new Error(`missing fixture ${spec.fixture}`); // (4)
      }
      const workdir = join(ctx.workdirRoot, "workspace"); // (5)
      mkdirSync(workdir, { recursive: true });
      const goal = `Write to ${spec.file}: ${spec.lines.join(" | ")}`;
      return {
        input: { taskId: task.id, goal, workdir },
        async score(): Promise<TaskScore> {
          const path = join(workdir, spec.file);
          if (!existsSync(path)) {
            return { pass: false, score: 0, grader: "file-lines", reason: `no ${spec.file}` };
          }
          const got = readFileSync(path, "utf8").trim().split("\n");
          const found = spec.lines.filter((line) => got.includes(line)).length;
          const score = found / spec.lines.length; // (6)
          if (found === spec.lines.length) return { pass: true, score, grader: "file-lines" };
          const reason = `${found}/${spec.lines.length} lines in ${spec.file}`;
          return { pass: false, score, grader: "file-lines", reason, details: { got } };
        },
        async cleanup() {
          rmSync(workdir, { recursive: true, force: true }); // (7)
        }
      };
    }
  };
}

/** A stand-in agent: it writes only the first line each goal asks for. */
export const firstLineOnly: AgentRunner = async (task) => {
  const [, file, lines] = /^Write to (\S+): (.*)$/.exec(task.goal) ?? [];
  writeFileSync(join(task.workdir!, file!), `${lines!.split(" | ")[0]}\n`);
  return { taskId: task.taskId, status: "completed", output: "Done.", turns: 1, toolCalls: 1,
    toolsUsed: ["file_write"], toolFailures: 0, artifacts: [{ path: file! }], startedAtMs: 0,
    endedAtMs: 0 };
};

export async function main(outDir = mkdtempSync(join(tmpdir(), "omega-bench-"))) {
  const run = await runBench(createFileBench(join(outDir, "fixtures")), firstLineOnly, {
    benchId: "file-tasks",
    profileId: "first-line-only",
    model: "none",
    outDir
  });
  for (const { taskId, score } of run.attempts) {
    const verdict = score.pass ? "PASS" : "FAIL";
    const why = score.reason !== undefined ? `  (${score.reason})` : "";
    console.log(`${verdict}  ${taskId}  score ${score.score}  graded by ${score.grader}${why}`);
  }
  for (const skip of run.skipped) console.log(`SKIP  ${skip.taskId}  (${skip.reason})`);
  const { rollup } = await scoreRun(run);
  const meanScores = rollup.perTask.map((task) => `${task.taskId} ${task.meanScore}`);
  console.log(`pass rate ${rollup.passRate}; mean score per task: ${meanScores.join(", ")}`);
  return run;
}

/** A task-level timeout wins over the run's: this descriptor allows 50 ms, the run 10 s. */
export async function taskTimeout() {
  const quick: BenchAdapter = {
    ...createFileBench(tmpdir()),
    async listTasks() {
      return [{ ...TASKS[0]!, timeoutMs: 50 }];
    }
  };
  const waits: AgentRunner = (task) =>
    new Promise((resolve) => {
      task.signal?.addEventListener("abort", () =>
        resolve({ taskId: task.taskId, status: "canceled", output: "", turns: 0, toolCalls: 0,
          toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 0,
          error: String(task.signal?.reason) }));
    });
  return runBench(quick, waits, {
    benchId: "file-tasks",
    profileId: "waits",
    model: "none",
    outDir: mkdtempSync(join(tmpdir(), "omega-bench-")),
    timeoutMs: 10_000
  });
}

if (process.argv[1] === import.meta.filename) {
  const run = await main();
  rmSync(run.config.outDir, { recursive: true, force: true });
}
