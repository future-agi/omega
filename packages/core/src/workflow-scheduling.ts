/**
 * How the workflow runner schedules: one concern, pure. Which nodes start a run, the incoming and outgoing edges of each
 * node, which outgoing edges a node's output matches (conditions, branch and fallback edges), and when a node is ready
 * (every incoming edge's source finished or can no longer be scheduled). Moved out of `workflow.ts` unchanged, so the
 * runner and the fork planner (`workflow-fork.ts`) route by one rule. `selectPath` and `jsonForWorkflowValue` moved with
 * them because `evaluateCondition` reads a condition's path through them; leaving them in `workflow.ts` would make this
 * module depend on it at runtime, a cycle.
 */
import type { AgentWorkflow, AgentWorkflowCondition, AgentWorkflowEdge, AgentWorkflowNode } from "./workflow.js";
import type { ContentPart, JsonObject, JsonValue } from "./types.js";
import { holdsField, ownField } from "./own-fields.js"; import { warnConditionPath } from "./workflow-path-warnings.js";

export function entryNodeIds(workflow: AgentWorkflow): string[] {
  if (workflow.entryNodeIds?.length) {
    return [...workflow.entryNodeIds];
  }
  // A loop edge's target is still an entry when nothing else leads to it.
  const targets = new Set(workflow.edges.filter((edge) => edge.loop === undefined).map((edge) => edge.target));
  return workflow.nodes.filter((node) => !targets.has(node.id)).map((node) => node.id);
}

export function groupIncomingEdges(workflow: AgentWorkflow): Map<string, AgentWorkflowEdge[]> {
  const grouped = new Map<string, AgentWorkflowEdge[]>();
  for (const edge of workflow.edges) {
    const bucket = grouped.get(edge.target);
    if (bucket === undefined) grouped.set(edge.target, [edge]);
    else bucket.push(edge);
  }
  return grouped;
}

export function groupOutgoingEdges(workflow: AgentWorkflow): Map<string, AgentWorkflowEdge[]> {
  const grouped = new Map<string, AgentWorkflowEdge[]>();
  for (const edge of workflow.edges) {
    const bucket = grouped.get(edge.source);
    if (bucket === undefined) grouped.set(edge.source, [edge]);
    else bucket.push(edge);
  }
  return grouped;
}

export function nodeCanStillBecomeScheduled(
  nodeId: string,
  incomingByTarget: ReadonlyMap<string, readonly AgentWorkflowEdge[]>,
  scheduled: Set<string>,
  completed: Set<string>,
  matchedEdges: Set<string>,
  visiting = new Set<string>()
): boolean {
  if (scheduled.has(nodeId)) {
    return !completed.has(nodeId);
  }
  if (completed.has(nodeId) || visiting.has(nodeId)) {
    return false;
  }
  visiting.add(nodeId);
  const incoming = incomingByTarget.get(nodeId) ?? [];
  // A matched loop edge schedules its target again; an unmatched one is never waited on (it closes a cycle).
  return incoming.some((edge) =>
    matchedEdges.has(edge.id) ||
    (edge.loop === undefined && nodeCanStillBecomeScheduled(edge.source, incomingByTarget, scheduled, completed, matchedEdges, visiting)));
}

export function nodeIsReady(
  nodeId: string,
  incoming: readonly AgentWorkflowEdge[],
  incomingByTarget: ReadonlyMap<string, readonly AgentWorkflowEdge[]>,
  scheduled: Set<string>,
  completed: Set<string>,
  matchedEdges: Set<string>
): boolean {
  if (!incoming.some((edge) => matchedEdges.has(edge.id))) {
    return false;
  }
  return incoming.every((edge) => {
    // A loop edge comes from later in the graph: its target never waits for it.
    if (edge.loop !== undefined) {
      return true;
    }
    if (!scheduled.has(edge.source)) {
      return !nodeCanStillBecomeScheduled(edge.source, incomingByTarget, scheduled, completed, matchedEdges);
    }
    if (!completed.has(edge.source)) {
      return false;
    }
    return true;
  });
}

export function edgeMatches(edge: AgentWorkflowEdge, output: JsonValue | ContentPart[] | null): boolean {
  const condition = edge.condition ?? conditionFromConfig(edge.config);
  if (edge.kind === "error") return false; // taken only for a handled failure (workflowCommandForStep), never by ordinary selection
  const matched = condition === undefined ? edge.kind !== "fallback" : evaluateCondition(condition, output);
  return condition?.not ? !matched : matched;
}

export function fallbackEdgeMatches(edge: AgentWorkflowEdge, output: JsonValue | ContentPart[] | null): boolean {
  const condition = edge.condition ?? conditionFromConfig(edge.config);
  if (condition === undefined) {
    return true;
  }
  const matched = evaluateCondition(condition, output);
  return condition.not ? !matched : matched;
}

export function matchedOutgoingEdges(outgoing: readonly AgentWorkflowEdge[], output: JsonValue | ContentPart[] | null): readonly AgentWorkflowEdge[] {
  const primary = outgoing.filter((edge) => edge.kind !== "fallback" && edge.kind !== "error" && edgeMatches(edge, output));
  if (primary.length > 0) {
    return primary;
  }
  return outgoing.filter((edge) => edge.kind === "fallback" && fallbackEdgeMatches(edge, output));
}

export function evaluateCondition(condition: AgentWorkflowCondition, output: JsonValue | ContentPart[] | null): boolean {
  return evaluateConditionAt(condition, output, 0);
}

const MAX_CONDITION_DEPTH = 16;

function evaluateConditionAt(condition: AgentWorkflowCondition, output: JsonValue | ContentPart[] | null, depth: number): boolean {
  const all = ownField(condition, "all");
  const any = ownField(condition, "any");
  if (Array.isArray(all) || Array.isArray(any)) {
    if (depth >= MAX_CONDITION_DEPTH) {
      return false;
    }
    const part = (item: unknown): boolean => {
      if (!isJsonObject(item)) {
        return false;
      }
      const matched = evaluateConditionAt(item as unknown as AgentWorkflowCondition, output, depth + 1);
      return ownField(item, "not") === true ? !matched : matched;
    };
    return (!Array.isArray(all) || (all as unknown[]).every(part)) && (!Array.isArray(any) || (any as unknown[]).some(part));
  }
  const path = ownField(condition, "path");
  const value = path ? selectPath({ output: jsonForWorkflowValue(output) }, path) : output; if (path) warnConditionPath(output, path);
  const exists = ownField(condition, "exists");
  if (exists !== undefined) {
    return exists ? value !== undefined : value === undefined;
  }
  const truthy = ownField(condition, "truthy");
  if (truthy !== undefined) {
    return Boolean(value) === truthy;
  }
  const hasEquals = holdsField(condition, "equals");
  const bounds = COMPARISONS.filter(([field]) => ownField(condition, field) !== undefined);
  if (!hasEquals && bounds.length === 0) {
    return Boolean(value);
  }
  if (hasEquals && !jsonEquals(value, ownField(condition, "equals"), ownField(condition, "ignoreCase") === true, ownField(condition, "coerce") === true)) {
    return false;
  }
  if (bounds.length === 0) {
    return true;
  }
  const number = numericValue(value);
  return number !== undefined && bounds.every(([field, test]) => {
    const bound = ownField(condition, field);
    return typeof bound === "number" && test(number, bound);
  });
}

const COMPARISONS: ReadonlyArray<readonly ["gt" | "gte" | "lt" | "lte", (value: number, bound: number) => boolean]> = [
  ["gt", (value, bound) => value > bound],
  ["gte", (value, bound) => value >= bound],
  ["lt", (value, bound) => value < bound],
  ["lte", (value, bound) => value <= bound]
];

function numericValue(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function jsonEquals(left: unknown, right: unknown, ignoreCase: boolean, coerce: boolean): boolean {
  let a = left;
  let b = right;
  if (coerce && isScalar(a) && isScalar(b) && typeof a !== typeof b) {
    a = String(a);
    b = String(b);
  }
  const text = (item: unknown): string | undefined => JSON.stringify(item, (_key, part: unknown) => ignoreCase && typeof part === "string" ? part.toLowerCase() : part);
  return text(a) === text(b);
}

export function selectPath(root: JsonValue, rawPath: string): JsonValue | ContentPart[] | undefined {
  const path = rawPath.startsWith("$.") ? rawPath.slice(2) : rawPath === "$" ? "" : rawPath;
  if (!path) {
    return root;
  }
  return path.split(".").reduce<JsonValue | ContentPart[] | undefined>((current, part) => {
    if (current === undefined || current === null) {
      return undefined;
    }
    if (Array.isArray(current)) {
      const index = Number(part);
      return Number.isInteger(index) ? (current as JsonValue[])[index] : undefined;
    }
    if (typeof current === "object") {
      return (current as JsonObject)[part];
    }
    return undefined;
  }, root);
}

export function conditionFromConfig(config: JsonObject | undefined): AgentWorkflowCondition | undefined {
  const raw = config?.condition;
  if (!isJsonObject(raw)) {
    return undefined;
  }
  return raw as unknown as AgentWorkflowCondition;
}

export function jsonForWorkflowValue(value: JsonValue | ContentPart[] | null | undefined): JsonValue {
  return value === undefined ? null : JSON.parse(JSON.stringify(value)) as JsonValue;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a step is deferred: it carries an own `defer: true` and is held until no other step would start. */
export function deferredNode(node: AgentWorkflowNode | undefined): boolean {
  return node !== undefined && ownField(node, "defer") === true;
}

/**
 * Whether a step's kind can end its round waiting (an approval, a wait, a child workflow or map, an agent behind a handoff
 * approval). Held deferred steps of these kinds are released ahead of the other held deferred steps, so no deferred step
 * runs beside a deferred approval or wait that may still be pending.
 */
export function nodeCanWait(node: AgentWorkflowNode | undefined): boolean {
  const kind = node === undefined ? undefined : ownField(node, "kind");
  return kind === "approval" || kind === "wait" || kind === "workflow" || kind === "map" || kind === "agent";
}
