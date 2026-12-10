// task-lifecycle-organ-adapters - read-only bridges from live task-cell work
// into omega-task-lifecycle/v1 hooks. The adapters never replay an organ call:
// callers record the result of the real inline evaluation/action, and a hook
// emits bounded evidence only when such a result exists.

import { fileURLToPath } from "node:url";

export const TASK_LIFECYCLE_ORGAN_ADAPTER_PROTOCOL = "omega-task-lifecycle-organ-adapters/v0";
export const ORGAN_HOOK_CONTRACT_VERSION = "omega-organ-hook/v1";

export const CORE_TASK_CELL_ORGAN_IDS = Object.freeze([
  "task-rotation-policy",
  "task-attempt-store",
  "task-cell-capacity",
  "task-cell-context",
  "society-cell-committee",
  "cell-staffing-policy",
  "task-cell-scheduler",
  "task-cell-mesh-protocol",
  "task-cell-role-evidence",
  "task-cell-artifact-policy",
  "member-context-manager",
  "society-cell-genome",
]);

const ORGAN_POINTS = Object.freeze({
  "task-rotation-policy": Object.freeze(["pre-solve", "post-solve"]),
  "task-attempt-store": Object.freeze(["pre-solve"]),
  "task-cell-capacity": Object.freeze(["pre-solve"]),
  "task-cell-context": Object.freeze(["pre-solve"]),
  "society-cell-committee": Object.freeze(["pre-solve", "post-solve"]),
  "cell-staffing-policy": Object.freeze(["post-solve"]),
  "task-cell-scheduler": Object.freeze(["pre-solve", "post-solve"]),
  "task-cell-mesh-protocol": Object.freeze(["post-solve"]),
  "task-cell-role-evidence": Object.freeze(["post-solve"]),
  "task-cell-artifact-policy": Object.freeze(["post-solve"]),
  "member-context-manager": Object.freeze(["post-solve"]),
  "society-cell-genome": Object.freeze(["pre-solve"]),
});

function cleanText(value, max = 1200) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, Math.max(0, Number(max) || 0));
}

function cleanId(value, fallback = "task") {
  return cleanText(value || fallback, 240).toLowerCase().replace(/[^a-z0-9_.:-]+/g, "_").replace(/^_+|_+$/g, "") || fallback;
}

function taskIdentity(task) {
  const benchmark = cleanId(task && task.benchmark, "task");
  const taskId = cleanText(task && (task.id || task.taskId || task.name || task._file), 200).replace(/\.json$/i, "") || "task";
  return { benchmark, taskId, taskKey: benchmark + ":" + cleanId(taskId, "task") };
}

function invocationKey(event) {
  return [event.runId, event.treeId, event.nodeId, event.point, event.organId].map((part) => String(part || "")).join("\u0000");
}

function effectOutcome(effects) {
  const kinds = [...new Set((Array.isArray(effects) ? effects : []).map((effect) => effect && effect.kind).filter(Boolean))];
  return kinds.length ? kinds.join("+") : "none";
}

/**
 * Build immutable observe hooks plus a mutable, task-local fact journal.
 * `record()` must be called only after the corresponding real organ function
 * was evaluated or its existing inline action completed.
 */
export function createTaskLifecycleOrganAdapters({
  task = null,
  runId = "",
  treeId = "",
  team = "",
  appendAudit = null,
  now = () => Date.now(),
} = {}) {
  const identity = taskIdentity(task);
  const effectiveTreeId = cleanText(treeId, 300) || "omega-task-tree:" + identity.taskKey;
  const effectiveRunId = cleanText(runId, 300) || effectiveTreeId + ":" + String(now());
  const facts = [];
  const pendingAuditFacts = new Map();
  let factSequence = 0;

  const enqueueAuditFacts = (key, batch) => {
    const queue = pendingAuditFacts.get(key) || [];
    queue.push(batch);
    pendingAuditFacts.set(key, queue);
  };

  const takeAuditFacts = (key) => {
    const queue = pendingAuditFacts.get(key);
    if (!queue || !queue.length) return null;
    const batch = queue.shift();
    if (!queue.length) pendingAuditFacts.delete(key);
    return batch;
  };

  const hooks = CORE_TASK_CELL_ORGAN_IDS.map((organId) => Object.freeze({
    version: ORGAN_HOOK_CONTRACT_VERSION,
    id: organId,
    mode: "observe",
    points: ORGAN_POINTS[organId],
    producer: Object.freeze({
      id: "omega-org:" + organId,
      lineage: Object.freeze(["omega-org-task-cell-runtime"]),
    }),
    invoke: (context) => {
      const batch = facts.filter((fact) => !fact.consumed && fact.organId === organId && fact.point === context.point);
      if (!batch.length) return undefined;
      for (const fact of batch) fact.consumed = true;
      const evidence = batch.map((fact) => fact.organId + " " + fact.outcome + ": " + fact.evidence).join(" | ").slice(0, 4000);
      const effects = Object.freeze([Object.freeze({ kind: "evidence", evidence })]);
      enqueueAuditFacts(invocationKey({
        runId: context.runId,
        treeId: context.tree.id,
        nodeId: context.node.id,
        point: context.point,
        organId,
      }), batch.map((fact) => ({ ...fact })));
      return Object.freeze({ effects });
    },
  }));

  return Object.freeze({
    protocol: TASK_LIFECYCLE_ORGAN_ADAPTER_PROTOCOL,
    runId: effectiveRunId,
    treeId: effectiveTreeId,
    taskKey: identity.taskKey,
    hooks: Object.freeze(hooks),

    matchesTask(candidate) {
      return taskIdentity(candidate).taskKey === identity.taskKey;
    },

    record(organId, { point = "pre-solve", outcome = "evaluated", evidence = "" } = {}) {
      if (!CORE_TASK_CELL_ORGAN_IDS.includes(organId)) throw new TypeError("unknown task-cell organ: " + String(organId));
      if (!ORGAN_POINTS[organId].includes(point)) throw new TypeError("illegal lifecycle point for " + organId + ": " + String(point));
      const boundedEvidence = cleanText(evidence, 1200);
      if (!boundedEvidence) throw new TypeError("task-cell organ evidence must be non-empty");
      const fact = {
        sequence: ++factSequence,
        organId,
        point,
        outcome: cleanId(outcome, "evaluated"),
        evidence: boundedEvidence,
        consumed: false,
      };
      facts.push(fact);
      return Object.freeze({
        sequence: fact.sequence,
        organId: fact.organId,
        point: fact.point,
        outcome: fact.outcome,
        evidence: fact.evidence,
      });
    },

    recordedFacts() {
      return facts.map((fact) => Object.freeze({
        sequence: fact.sequence,
        organId: fact.organId,
        point: fact.point,
        outcome: fact.outcome,
        evidence: fact.evidence,
        consumed: fact.consumed,
      }));
    },

    onLifecycleEvent(event) {
      if (!event || event.kind !== "completed" || !Array.isArray(event.effects) || !event.effects.length) return false;
      const batch = takeAuditFacts(invocationKey(event));
      if (!batch || !batch.length) return false;
      if (typeof appendAudit !== "function") return false;
      const outcomes = [...new Set(batch.map((fact) => fact.outcome))];
      try {
        appendAudit({
          ts: new Date(now()).toISOString(),
          kind: "task-lifecycle-organ-effect",
          protocol: TASK_LIFECYCLE_ORGAN_ADAPTER_PROTOCOL,
          lifecycleVersion: event.version,
          runId: event.runId,
          treeId: event.treeId,
          rootNodeId: event.rootNodeId,
          nodeId: event.nodeId,
          point: event.point,
          organId: event.organId,
          mode: event.mode,
          effectOutcome: effectOutcome(event.effects),
          organOutcomes: outcomes,
          factCount: batch.length,
          benchmark: identity.benchmark,
          task: identity.taskId,
          team,
          durationMs: Math.max(0, Number(event.durationMs) || 0),
          evidence: cleanText(event.evidence, 4000),
          facts: batch.slice(0, 24).map((fact) => ({
            sequence: fact.sequence,
            outcome: fact.outcome,
            evidence: fact.evidence,
          })),
        });
        return true;
      } catch {
        return false;
      }
    },
  });
}

async function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass += 1;
    else {
      fail += 1;
      console.error("[task-lifecycle-organ-adapters-selftest] FAIL " + name);
    }
  };
  const audit = [];
  const adapters = createTaskLifecycleOrganAdapters({
    task: { benchmark: "tb2", id: "hard-task" },
    runId: "run-1",
    treeId: "tree-1",
    team: 2,
    appendAudit: (row) => audit.push(row),
    now: () => 1000,
  });
  ok("exposes exactly the twelve core task-cell organs", adapters.hooks.length === 12 && CORE_TASK_CELL_ORGAN_IDS.every((id) => adapters.hooks.some((hook) => hook.id === id)));
  ok("all adapters are read-only observe hooks", adapters.hooks.every((hook) => hook.version === ORGAN_HOOK_CONTRACT_VERSION && hook.mode === "observe"));

  const committeeHook = adapters.hooks.find((hook) => hook.id === "society-cell-committee");
  const context = {
    version: "omega-task-lifecycle/v1",
    runId: "run-1",
    point: "pre-solve",
    node: { id: "n1" },
    tree: { id: "tree-1", rootNodeId: "n1", nodes: [] },
  };
  ok("missing inline evidence emits no hook effect", await committeeHook.invoke(context) === undefined);
  adapters.onLifecycleEvent({ kind: "activated", organId: "society-cell-committee" });
  ok("bare activation is never appended as organ evidence", audit.length === 0);

  adapters.record("society-cell-committee", { point: "pre-solve", outcome: "advised", evidence: "planned 8 roles" });
  const result = await committeeHook.invoke(context);
  const completed = {
    version: "omega-task-lifecycle/v1",
    kind: "completed",
    runId: "run-1",
    treeId: "tree-1",
    rootNodeId: "n1",
    nodeId: "n1",
    point: "pre-solve",
    organId: "society-cell-committee",
    mode: "observe",
    durationMs: 3,
    effects: result.effects,
    evidence: result.effects[0].evidence,
  };
  ok("completed real evaluation appends one audit row", adapters.onLifecycleEvent(completed) && audit.length === 1);
  ok("audit names mode, effect, and actual organ outcome", audit[0].mode === "observe" && audit[0].effectOutcome === "evidence" && audit[0].organOutcomes[0] === "advised");
  ok("consumed facts cannot claim a second activation", await committeeHook.invoke(context) === undefined && audit.length === 1);

  adapters.record("task-cell-mesh-protocol", { point: "post-solve", outcome: "acted", evidence: "delivered=4 blocked=0" });
  const meshHook = adapters.hooks.find((hook) => hook.id === "task-cell-mesh-protocol");
  const meshContext = { ...context, point: "post-solve" };
  const meshResult = await meshHook.invoke(meshContext);
  ok("post-solve action becomes bounded evidence", meshResult.effects[0].kind === "evidence" && /delivered=4/.test(meshResult.effects[0].evidence));

  let rejected = false;
  try { adapters.record("task-cell-capacity", { point: "post-solve", evidence: "wrong point" }); } catch { rejected = true; }
  ok("record rejects lifecycle points that could fake placement", rejected);
  console.log("[task-lifecycle-organ-adapters-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = await runSelftest() ? 0 : 1;
}
