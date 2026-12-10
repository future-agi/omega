// Terminal-Bench 2.0 adapter — one concern: turn the 89 TB2 task dirs into the ONE composed agent's
// task contract and grade its work HONESTLY from the in-container verifier.
//
// The flow, per attempt: start a fresh container from the task's docker_image, hand the agent the
// instruction.md as its goal with `metadata.tb2Container` set (the CLI's `sandboxFor` seam —
// tb2SandboxFor in docker.ts — reads that key and swaps the whole toolkit into the container), then
// grade by copying the task's tests/ in and running tests/test.sh, which writes /logs/verifier/
// reward.txt. The reward file is the ONLY source of truth: we capture the test exit code but never
// trust it, and a missing/unreadable reward is a fail-with-reason, NEVER a default pass.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentTaskInput, AgentTaskResult } from "../../../agent/contract.js";
import type {
  BenchAdapter,
  BenchTaskDescriptor,
  ListTasksOptions,
  PrepareContext,
  PreparedAttempt,
  TaskScore
} from "../../types.js";
import { dockerCp, dockerExec, dockerRemove, dockerRunDetached, sanitizeDockerName, TB2_CONTAINER_WORKDIR } from "./docker.js";
import { parseTb2TaskToml } from "./task-toml.js";

/** Fallback task set location; overridden by `--dataset` (datasetPath) or OMEGA_TB2_DIR. */
const DEFAULT_TB2_DIR = resolve(process.cwd(), "terminal-bench-2-1");
const DEFAULT_AGENT_TIMEOUT_MS = 900_000;
const DEFAULT_VERIFIER_TIMEOUT_MS = 900_000;
/** First `docker run` of an image may pull it; give the pull a generous ceiling. */
const DOCKER_RUN_TIMEOUT_MS = 10 * 60_000;
const DOCKER_CP_TIMEOUT_MS = 120_000;
const DOCKER_SHORT_TIMEOUT_MS = 60_000;
const TEST_STDOUT_TAIL_BYTES = 2000;

/** Parsed verdict of the in-container reward file. Pure — no docker, unit-tested directly. */
export interface RewardParse {
  readonly pass: boolean;
  /** "tb2-reward-txt" when the file held a legible reward; "tb2-verifier-error" when it did not. */
  readonly grader: "tb2-reward-txt" | "tb2-verifier-error";
  readonly reason?: string;
  readonly value?: number;
}

/**
 * Interpret /logs/verifier/reward.txt contents. `"1"` (or a float ≥ 0.99) ⇒ pass; `"0"`/other numeric
 * ⇒ fail with reason; empty/non-numeric ⇒ a verifier ERROR fail (the verifier never wrote a legible
 * reward). Only ever called when the file was readable — a missing file is handled by the caller.
 */
export function parseReward(raw: string): RewardParse {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { pass: false, grader: "tb2-verifier-error", reason: "verifier reward file empty" };
  }
  const token = trimmed.split(/\s+/)[0] ?? "";
  const value = Number(token);
  if (!Number.isFinite(value)) {
    return { pass: false, grader: "tb2-verifier-error", reason: `verifier reward not numeric: "${trimmed.slice(0, 50)}"` };
  }
  if (value >= 0.99) {
    return { pass: true, grader: "tb2-reward-txt", value };
  }
  return { pass: false, grader: "tb2-reward-txt", reason: `verifier reward ${value}`, value };
}

function resolveTasksDir(options?: ListTasksOptions): string {
  return options?.datasetPath ?? process.env["OMEGA_TB2_DIR"] ?? DEFAULT_TB2_DIR;
}

function tb2TaskDir(task: BenchTaskDescriptor): string {
  const fromMeta = task.meta?.["taskDir"];
  if (typeof fromMeta === "string" && fromMeta !== "") {
    return fromMeta;
  }
  return join(resolveTasksDir(), task.id);
}

function tail(text: string, maxBytes: number): string {
  return text.length <= maxBytes ? text : text.slice(text.length - maxBytes);
}

export function createTb2Adapter(): BenchAdapter {
  return {
    id: "tb2",
    title: "Terminal-Bench 2.0",
    category: "agentic",
    requires: ["docker", "dataset"],

    datasetLocation: (options?: ListTasksOptions) => resolveTasksDir(options),

    async listTasks(options?: ListTasksOptions): Promise<readonly BenchTaskDescriptor[]> {
      const dir = resolveTasksDir(options);
      if (!existsSync(dir)) {
        throw new Error(
          `Terminal-Bench 2.0 task set not found at "${dir}". Point OMEGA_TB2_DIR (or pass --dataset) ` +
            `at the terminal-bench-2-1 directory of 89 task folders.`
        );
      }
      const descriptors: BenchTaskDescriptor[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory()) {
          continue;
        }
        const taskDir = join(dir, entry.name);
        if (!existsSync(join(taskDir, "task.toml")) || !existsSync(join(taskDir, "instruction.md"))) {
          continue;
        }
        let meta;
        try {
          meta = parseTb2TaskToml(readFileSync(join(taskDir, "task.toml"), "utf8"));
        } catch {
          continue; // unreadable task.toml — skip rather than abort the whole listing
        }
        const timeoutMs = meta.agentTimeoutSec !== undefined ? Math.round(meta.agentTimeoutSec * 1000) : DEFAULT_AGENT_TIMEOUT_MS;
        const tags = [meta.category, meta.difficulty].filter((tag): tag is string => tag !== undefined);
        descriptors.push({
          id: entry.name,
          ...(meta.name !== undefined ? { title: meta.name } : {}),
          ...(tags.length > 0 ? { tags } : {}),
          timeoutMs,
          meta: {
            taskDir,
            ...(meta.dockerImage !== undefined ? { dockerImage: meta.dockerImage } : {}),
            ...(meta.verifierTimeoutSec !== undefined ? { verifierTimeoutSec: meta.verifierTimeoutSec } : {}),
            ...(meta.difficulty !== undefined ? { difficulty: meta.difficulty } : {}),
            ...(meta.category !== undefined ? { category: meta.category } : {})
          }
        });
      }
      let result: readonly BenchTaskDescriptor[] = descriptors;
      if (options?.taskIds !== undefined) {
        const wanted = new Set(options.taskIds);
        result = result.filter((descriptor) => wanted.has(descriptor.id));
      }
      if (options?.limit !== undefined) {
        result = result.slice(0, options.limit);
      }
      return result;
    },

    async prepare(task: BenchTaskDescriptor, ctx: PrepareContext): Promise<PreparedAttempt> {
      const taskDir = tb2TaskDir(task);
      const instructionPath = join(taskDir, "instruction.md");
      const tomlPath = join(taskDir, "task.toml");
      if (!existsSync(instructionPath) || !existsSync(tomlPath)) {
        throw new Error(`TB2 task "${task.id}" is missing task.toml/instruction.md under ${taskDir}`);
      }
      const goal = readFileSync(instructionPath, "utf8");
      const meta = parseTb2TaskToml(readFileSync(tomlPath, "utf8"));
      const dockerImage = meta.dockerImage;
      if (dockerImage === undefined || dockerImage === "") {
        throw new Error(`TB2 task "${task.id}" has no [environment].docker_image in task.toml`);
      }
      const verifierTimeoutMs =
        meta.verifierTimeoutSec !== undefined ? Math.round(meta.verifierTimeoutSec * 1000) : DEFAULT_VERIFIER_TIMEOUT_MS;

      const runHash = sanitizeDockerName(ctx.runId).slice(0, 8) || "run";
      const containerName = `omega-tb2-${sanitizeDockerName(task.id)}-t${ctx.trialIndex}-${runHash}`;
      const hostWorkdir = join(ctx.workdirRoot, "host");
      await mkdir(hostWorkdir, { recursive: true });

      // A prior aborted attempt may have left a same-named container; remove it first (idempotent).
      await dockerRemove(containerName);
      const run = await dockerRunDetached(containerName, dockerImage, DOCKER_RUN_TIMEOUT_MS);
      if (run.exitCode !== 0) {
        await dockerRemove(containerName);
        throw new Error(
          `docker run failed for TB2 task "${task.id}" (${dockerImage}): ${tail(run.stderr || run.stdout, 500)}`
        );
      }

      const input: AgentTaskInput = {
        taskId: task.id,
        goal,
        workdir: hostWorkdir,
        metadata: { tb2Container: containerName }
      };

      return {
        input,
        extraToolsHint: "replace-shell-with-container",
        async score(_result: AgentTaskResult): Promise<TaskScore> {
          // (a) copy the pristine tests/ into the container (never trust an agent-mutated copy).
          const cp = await dockerCp(join(taskDir, "tests"), `${containerName}:/tests`, DOCKER_CP_TIMEOUT_MS);
          if (cp.exitCode !== 0) {
            return {
              pass: false,
              grader: "tb2-verifier-error",
              reason: `docker cp tests failed: ${tail(cp.stderr || cp.stdout, 300)}`,
              details: { rewardRaw: null, testExitCode: null, testStdoutTail: "" }
            };
          }
          // (b) ensure the verifier's log dir exists.
          await dockerExec(containerName, ["mkdir", "-p", "/logs/verifier"], DOCKER_SHORT_TIMEOUT_MS);
          // (c) run the verifier. Its exit code is captured for evidence but NOT trusted.
          const test = await dockerExec(containerName, ["bash", "/tests/test.sh"], verifierTimeoutMs);
          const testStdoutTail = tail(`${test.stdout}${test.stderr}`, TEST_STDOUT_TAIL_BYTES);
          // (d) the reward file is the sole source of truth.
          const rewardRead = await dockerExec(containerName, ["cat", "/logs/verifier/reward.txt"], DOCKER_SHORT_TIMEOUT_MS);
          if (rewardRead.exitCode !== 0) {
            const timedNote = test.timedOut ? " (verifier timed out before writing reward)" : "";
            return {
              pass: false,
              grader: "tb2-verifier-error",
              reason: `verifier reward file missing/unreadable${timedNote}: ${tail(rewardRead.stderr, 200)}`,
              details: { rewardRaw: null, testExitCode: test.exitCode, testTimedOut: test.timedOut, testStdoutTail }
            };
          }
          const rewardRaw = rewardRead.stdout;
          const parsed = parseReward(rewardRaw);
          return {
            pass: parsed.pass,
            grader: parsed.grader,
            ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
            details: {
              rewardRaw: rewardRaw.trim(),
              testExitCode: test.exitCode,
              testTimedOut: test.timedOut,
              testStdoutTail
            }
          };
        },
        async cleanup(): Promise<void> {
          await dockerRemove(containerName);
        }
      };
    }
  };
}

export { tb2SandboxFor } from "./docker.js";
