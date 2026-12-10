// Normalization: one finished bench attempt → @omega/bench's WorkTaskRecord — so the ALREADY-PROVEN
// scorecard suite (pass^k + Wilson CI, cost/task, time-to-completion, regressions) scores every bench
// through one record shape.
//
// Honesty rules (the eval suite's own convention — never dress "no data" up as a value):
//   - `task.status` encodes the GRADED outcome (a bench pass is "completed", a graded fail is
//     "failed"), because reliability counts status === "completed" as pass. The loop's own
//     termination status is preserved at `task.metadata.agentStatus`.
//   - stepResults/approvals stay EMPTY — the harness auto-approves and does not run the managed
//     step executor, and we do not fabricate step records the runtime never produced.
//   - spend.costUsd is 0 with `metadata.costUsdKnown: false` when no price model reported cost;
//     the report layer must caveat cost aggregates when any record carries that flag.
//   - infra-skipped attempts are NEVER normalized (they are not evidence about the agent).

import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ManagedTaskRecord,
  type ManagedTaskStatus
} from "@omega/core/harness-os-managed-agents";
import { WORK_TASK_RECORD_VERSION, type WorkCategory, type WorkTaskRecord } from "@omega/bench";
import type { AttemptRecord, BenchCategory } from "./types.js";

/** Bench axis → the eval suite's seven work categories. */
const CATEGORY_MAP: Readonly<Record<BenchCategory, WorkCategory>> = {
  smoke: "operations",
  agentic: "operations",
  coding: "code",
  "tool-use": "operations",
  web: "browser",
  gui: "browser",
  reasoning: "research",
  knowledge: "research",
  math: "research",
  instruction: "documents",
  "long-context": "research"
};

/** Graded outcome → managed status. Timeout with a graded pass stays a pass (the verifier is the authority). */
function managedStatus(attempt: AttemptRecord): ManagedTaskStatus {
  if (attempt.score.pass) return "completed";
  if (attempt.result.status === "canceled") return "canceled";
  return "failed";
}

function failureReason(attempt: AttemptRecord): string | undefined {
  if (attempt.score.pass) return undefined;
  return attempt.score.reason ?? attempt.result.error ?? "graded fail (no reason recorded)";
}

/** Stable spec id: trials of the same bench task group under it for pass^k. */
export function taskSpecId(attempt: Pick<AttemptRecord, "benchId" | "taskId">): string {
  return `${attempt.benchId}/${attempt.taskId}`;
}

/** Normalize one attempt. Returns undefined for infra-skipped attempts (not agent evidence). */
export function normalizeAttempt(attempt: AttemptRecord): WorkTaskRecord | undefined {
  if (attempt.infra?.skipped === true) return undefined;
  const taskId = `${attempt.runId}/${attempt.taskId}/t${attempt.trialIndex}`;
  const status = managedStatus(attempt);
  const spend = {
    costUsd: attempt.result.usage?.costUsd ?? 0,
    tokens: attempt.result.usage?.totalTokens ?? 0
  };
  const reason = failureReason(attempt);
  const task: ManagedTaskRecord = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL,
    id: taskId,
    agentId: `harness:${attempt.profileId}`,
    title: `${attempt.benchId}: ${attempt.taskId}`,
    status,
    input: { kind: "agent-goal", goal: truncate(attempt.goal, 2_000) },
    lineage: {
      protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
      treeId: taskId,
      rootTaskId: taskId,
      nodeId: taskId,
      kind: "root",
      depth: 0,
      dependencies: []
    },
    cursor: 0,
    approvedStepIndexes: [],
    stepResults: [],
    approvals: [],
    spend,
    ...(status !== "canceled"
      ? {
          result: {
            status: status === "completed" ? ("completed" as const) : ("failed" as const),
            stepResults: [],
            receiptIds: [],
            artifactRefs: [],
            memoryEventIds: [],
            spend,
            ...(reason !== undefined ? { failureReason: reason } : {}),
            ...(!attempt.score.pass
              ? { failureCode: attempt.result.status === "budget_exhausted" ? "budget_exhausted" : attempt.score.grader }
              : {}),
            ...(status === "completed" && attempt.result.output.length > 0
              ? { finalMessage: { text: truncate(attempt.result.output, 4_000) } }
              : {})
          }
        }
      : {}),
    createdAt: new Date(attempt.result.startedAtMs).toISOString(),
    updatedAt: new Date(attempt.result.endedAtMs).toISOString(),
    metadata: {
      benchId: attempt.benchId,
      model: attempt.model,
      profileId: attempt.profileId,
      agentStatus: attempt.result.status,
      grader: attempt.score.grader,
      turns: attempt.result.turns,
      toolCalls: attempt.result.toolCalls,
      costUsdKnown: attempt.result.usage?.costUsd !== undefined,
      ...(attempt.score.score !== undefined ? { gradedScore: attempt.score.score } : {})
    }
  };
  const expected = stringDetail(attempt, "expected");
  const actual = stringDetail(attempt, "actual");
  return {
    version: WORK_TASK_RECORD_VERSION,
    taskSpecId: taskSpecId(attempt),
    category: CATEGORY_MAP[attempt.category],
    trialIndex: attempt.trialIndex,
    task,
    ...(expected !== undefined ? { expectedDeliverable: expected } : {}),
    ...(actual !== undefined ? { actualDeliverable: actual } : {})
  };
}

/** Normalize a whole run (infra-skips dropped). Order-stable. */
export function normalizeAttempts(attempts: readonly AttemptRecord[]): WorkTaskRecord[] {
  const out: WorkTaskRecord[] = [];
  for (const attempt of attempts) {
    const record = normalizeAttempt(attempt);
    if (record !== undefined) out.push(record);
  }
  return out;
}

function stringDetail(attempt: AttemptRecord, key: "expected" | "actual"): string | undefined {
  const value = attempt.score.details?.[key];
  return typeof value === "string" && value.length > 0 ? truncate(value, 4_000) : undefined;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…[truncated]`;
}
