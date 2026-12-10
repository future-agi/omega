// Toolcall bench adapter — one concern: run the composed agent against tool-use tasks with REAL stub
// tools and grade the recorded call sequence.
//
// How it isolates tool-selection fidelity (from the verified audit):
//   - Each `ToolcallToolSpec` becomes a real ToolDefinition whose execute RECORDS { name, arguments }
//     and returns the task's canned response. The recorder order is deterministic because the stubs
//     carry NO `readOnly` annotation — the runtime then dispatches tool calls SERIALLY in the order
//     the model issued them (read-only tools may be parallelized, which would scramble the order).
//   - `AgentTaskInput.allowedTools` is set to exactly the stub names, narrowing the agent's ENTIRE
//     toolkit to the stubs (file/shell/web tools excluded). Even the no-tool negative task lists the
//     decoy stubs — the temptation must exist for a zero-call pass to mean anything.
//   - The runtime injects `callId` into a tool's arguments; the recorder strips it so recorded args
//     compare cleanly against `expected`.
//
// Per-attempt state (recorder + stubs) is bound by taskId in an internal Map. The runner is SERIAL,
// so one taskId is only ever live for one attempt at a time; `prepare` (re)installs it and `cleanup`
// removes it. `extraToolsFor` — wired into createHarnessAgent's per-task tool seam by the CLI — reads
// the stubs back out for the attempt currently running.

import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import { defineTool } from "@omega/core";
import type { AgentTaskInput, AgentTaskResult } from "../../../agent/contract.js";
import { dedupeToolCalls } from "../../../agent/dedupe-tools.js";
import type { BenchAdapter, BenchTaskDescriptor, ListTasksOptions, PrepareContext, PreparedAttempt, TaskScore } from "../../types.js";
import {
  BUNDLED_TOOLCALL_TASKS,
  loadToolcallTasks,
  validateToolcallTask,
  type ToolcallTask,
  type ToolcallToolSpec
} from "./dataset.js";
import { matchCallSequence, type CallRecord } from "./match.js";

/** The adapter plus the per-task stub factory the CLI wires into `createHarnessAgent.extraToolsFor`. */
export interface ToolcallWiring {
  readonly adapter: BenchAdapter;
  readonly extraToolsFor: (task: AgentTaskInput) => readonly ToolDefinition[];
}

export function createToolcallAdapter(): ToolcallWiring {
  // taskId → the stubs for the attempt currently prepared for that task (serial runner ⇒ one at a time).
  const activeStubs = new Map<string, readonly ToolDefinition[]>();

  const extraToolsFor = (task: AgentTaskInput): readonly ToolDefinition[] => activeStubs.get(task.taskId) ?? [];

  const adapter: BenchAdapter = {
    id: "toolcall",
    title: "Tool-Use (function-calling)",
    category: "tool-use",
    requires: [],

    async listTasks(options?: ListTasksOptions): Promise<readonly BenchTaskDescriptor[]> {
      let tasks = loadToolcallTasks(options?.datasetPath);
      if (options?.taskIds !== undefined) {
        const wanted = new Set(options.taskIds);
        tasks = tasks.filter((task) => wanted.has(task.taskId));
      }
      if (options?.limit !== undefined) tasks = tasks.slice(0, options.limit);
      // Stash the full task in `meta` so prepare has it even for an external dataset (no re-load path).
      return tasks.map((task) => ({ id: task.taskId, title: task.goal.slice(0, 80), meta: { task } }));
    },

    async prepare(descriptor: BenchTaskDescriptor, ctx: PrepareContext): Promise<PreparedAttempt> {
      const task = resolveTask(descriptor);
      const recorder: CallRecord[] = [];
      const stubs = task.tools.map((spec) => buildStub(spec, recorder));
      // A stub's response is fixed for the task's duration, so an exact-repeat call is ALWAYS safe to
      // collapse — this is what turns a model's redundant re-call (a real, observed gemini-3.5-flash
      // behavior) into a single recorded call instead of a scored failure. Opt-out via the dataset.
      const activeTools =
        task.dedupeRepeatedCalls ?? true
          ? dedupeToolCalls(stubs, { cacheableToolNames: new Set(stubs.map((s) => s.name)) })
          : stubs;
      activeStubs.set(task.taskId, activeTools);

      const toolNames = task.tools.map((tool) => tool.name);
      const input: AgentTaskInput = {
        taskId: task.taskId,
        goal: task.goal,
        workdir: ctx.workdirRoot,
        allowedTools: toolNames
      };

      return {
        input,
        extraToolsHint: "stub-tools-only",
        async score(result: AgentTaskResult): Promise<TaskScore> {
          return scoreToolcall(task, recorder, result, toolNames);
        },
        async cleanup(): Promise<void> {
          activeStubs.delete(task.taskId);
        }
      };
    }
  };

  return { adapter, extraToolsFor };
}

/** Build a recording stub. No annotations ⇒ serial dispatch ⇒ deterministic recorder order (see header). */
function buildStub(spec: ToolcallToolSpec, recorder: CallRecord[]): ToolDefinition {
  const response: JsonValue = jsonSafe(spec.response);
  return defineTool({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema as JsonObject,
    execute(input: JsonObject): JsonValue {
      // The runtime injects `callId` into the arguments; strip it so recorded args match `expected`.
      const { callId: _callId, ...args } = input as Record<string, unknown>;
      recorder.push({ name: spec.name, arguments: args });
      return response;
    }
  });
}

function scoreToolcall(
  task: ToolcallTask,
  recorder: readonly CallRecord[],
  result: AgentTaskResult,
  toolNames: readonly string[]
): TaskScore {
  const seq = matchCallSequence(recorder, task.expected, {
    orderMatters: task.orderMatters ?? true,
    allowExtraCalls: task.allowExtraCalls ?? false,
    toolNames
  });
  const mismatches = [...seq.mismatches];
  let pass = seq.pass;

  // Negative (no-tool) task: a zero-call agent must still ANSWER — an empty terminal output is a fail
  // even when it correctly made no tool calls.
  if (task.expected.length === 0 && pass && result.output.trim().length === 0) {
    pass = false;
    mismatches.push("no-tool task: made zero tool calls but produced no terminal answer");
  }

  return {
    pass,
    grader: "toolcall-sequence-match",
    ...(pass ? {} : { reason: mismatches.join("; ").slice(0, 300) }),
    details: { expected: task.expected, recorded: recorder }
  };
}

/** Prefer the task stashed in the descriptor's meta; fall back to the bundled set by id. */
function resolveTask(descriptor: BenchTaskDescriptor): ToolcallTask {
  const fromMeta = descriptor.meta?.["task"];
  if (fromMeta !== undefined) {
    try {
      return validateToolcallTask(fromMeta);
    } catch {
      // fall through to the bundled lookup
    }
  }
  const bundled = BUNDLED_TOOLCALL_TASKS.find((task) => task.taskId === descriptor.id);
  if (bundled !== undefined) return bundled;
  throw new Error(`toolcall: no task definition for descriptor "${descriptor.id}"`);
}

/** Round-trip through JSON so the stub returns an independent, guaranteed-JSON-safe value (never undefined). */
function jsonSafe(value: unknown): JsonValue {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}
