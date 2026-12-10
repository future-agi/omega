import { createHash } from "node:crypto";
import { restrictingField } from "./declared-field.js";
import { createOmega, type OmegaApp, type OmegaAppOptions, type OmegaWorkflowRunOptions } from "./framework.js";
import { ownCopy, ownField, ownJsonCopy, regExpTest, splitLiteral } from "./own-fields.js";
import type { AgentId, AgentSpec, JsonValue } from "./types.js";
import { compiledAgentFlows, compiledAgentFlowFanIns } from "./agent-flow-registry.js";
import type {
  AgentWorkflow, AgentWorkflowEdge, AgentWorkflowNode, AgentWorkflowResumeOptions,
  AgentWorkflowRunInput, AgentWorkflowRunOutput, AgentWorkflowStepResult
} from "./workflow.js";

/** Syntax, registration and approval-safety failures; runtime failures retain the engine's failed result. */
export type OmegaAgentFlowErrorCode = "empty_flow" | "empty_step" | "unknown_agent" | "duplicate_agent" | "invalid_characters" | "approval_across_parallel_step";

/** A flow could not be parsed, names an unregistered agent, or would bypass an approval through a join. */
export class OmegaAgentFlowError extends Error {
  /** Stable machine-readable reason. */
  readonly code: OmegaAgentFlowErrorCode;
  /** Zero-based step containing the error, when known. */
  readonly stepIndex: number | undefined;
  /** Agent id responsible for a duplicate, missing registration or approval requirement. */
  readonly agentId: AgentId | undefined;

  constructor(code: OmegaAgentFlowErrorCode, stepIndex?: number, agentId?: AgentId, toAgentId?: AgentId) {
    super(`Invalid agent flow: ${code}${stepIndex === undefined ? "" : ` at step ${stepIndex + 1}`}${toAgentId === undefined ? "" : ` (${agentId} -> ${toAgentId})`}.`);
    this.name = "OmegaAgentFlowError";
    this.code = code;
    this.stepIndex = stepIndex;
    this.agentId = agentId;
  }
}

/** One superstep's agents, in declaration order; a single id is a sequential step. */
export interface OmegaAgentFlowStep {
  readonly agentIds: readonly AgentId[];
}

/**
 * Parses `->` (sequence) and `,` (parallel) into a deeply frozen list, without creating agents.
 * Whitespace around operators/names is ignored. Ids use ASCII letters, digits, `_`, `.`, `:` or `-`.
 * Duplicate ids within a step fail; reuse across steps is allowed. Registration is checked by create/rearrange.
 */
export function parseAgentFlow(flow: string): readonly OmegaAgentFlowStep[] {
  if (typeof flow !== "string" || flow.trim() === "") throw new OmegaAgentFlowError("empty_flow");
  return Object.freeze(splitLiteral(flow, "->").map((text, stepIndex) => {
    const agentIds = splitLiteral(text, ",").map((id) => id.trim());
    const seen = new Set<string>();
    for (const id of agentIds) {
      if (id === "") throw new OmegaAgentFlowError("empty_step", stepIndex);
      if (!regExpTest(/^[A-Za-z0-9_.:-]+$/, id)) throw new OmegaAgentFlowError("invalid_characters", stepIndex);
      if (seen.has(id)) throw new OmegaAgentFlowError("duplicate_agent", stepIndex, id);
      seen.add(id);
    }
    return Object.freeze({ agentIds: Object.freeze(agentIds) });
  }));
}

/** Supply an existing app, or specs and options for one app created once (not once per run). */
export interface OmegaAgentFlowOptions {
  /** For example, `Planner -> Tech, Market, Legal -> Writer`. */
  readonly flow: string;
  /** Registered spec ids are the names used by the flow; mutually exclusive with app. */
  readonly agents?: readonly AgentSpec[];
  /** Reuses this app's agents, providers, tools, runtime policies and stores. */
  readonly app?: OmegaApp;
  /** Passed to createOmega only with agents; not accepted alongside an existing app. */
  readonly options?: Omit<OmegaAppOptions, "agents" | "defaultAgent">;
}

/**
 * Workflow controls; input, tenancy and cancellation belong to the run input envelope.
 * Defaults use the plan's widest step for concurrency and its full execution depth for maxSupersteps
 * (two boundary nodes, one round per step, plus each parallel join). Resume adds the checkpoint's
 * superstep offset; explicit caller limits take precedence. Failures drain already-running siblings,
 * including when a step event hook rejects, before the flow settles.
 */
export type OmegaAgentFlowRunOptions = Pick<OmegaWorkflowRunOptions,
  "maxConcurrency" | "maxSupersteps" | "onEvent" | "subgraphs" | "breakpoints" | "stepHooks">;

/** The normal workflow result, plus results grouped by agent and failed agent identities. */
export interface OmegaAgentFlowRunOutput extends AgentWorkflowRunOutput {
  /** One record per executed occurrence, in flow order; a repeated agent retains both records. */
  readonly results: Readonly<Record<AgentId, readonly AgentWorkflowStepResult[]>>;
  /** Failed agent ids in flow order, once each. Empty on a successful run. */
  readonly failedAgentIds: readonly AgentId[];
}

/** A string-defined, checkpointable workflow backed by one app. */
export interface OmegaAgentFlow {
  readonly app: OmegaApp;
  /** Current immutable parsed steps. */
  readonly steps: readonly OmegaAgentFlowStep[];
  /** Current immutable, serializable graph; capture it before a run when saving checkpoints. */
  readonly workflow: AgentWorkflow;
  /** Resolves with succeeded/failed/waiting exactly as app.runWorkflow does. */
  run(input: AgentWorkflowRunInput, options?: OmegaAgentFlowRunOptions): Promise<OmegaAgentFlowRunOutput>;
  /** Continues the same plan from a stored checkpoint; completed agents are not re-run. */
  resume(input: AgentWorkflowRunInput, options: AgentWorkflowResumeOptions & OmegaAgentFlowRunOptions): Promise<OmegaAgentFlowRunOutput>;
  /** Atomically replaces the plan; invalid flows, including approvals crossing generated joins, leave it intact. */
  rearrange(flow: string): void;
}

interface CompiledFlow {
  readonly steps: readonly OmegaAgentFlowStep[];
  readonly workflow: AgentWorkflow;
  readonly agentsByNode: ReadonlyMap<string, AgentId>;
  readonly maxSupersteps: number;
  readonly maxConcurrency: number;
}

/**
 * Compiles flows onto the existing superstep engine: a flow step's output is captured as JSON when the step completes.
 * Stored outputs and step-finished output payloads are deeply frozen snapshots, detached from live references.
 * Resume detaches and deeply freezes restored step outputs from previousSteps or checkpoint step history,
 * protecting each restored output slot before workflow.started; caller-owned records remain untouched.
 * Generated fan-in reads only its predecessors' snapshots in declaration order; the serializable graph
 * retains ordinary JSON input mappings. There is no independent scheduler, provider loop or checkpoint format.
 * Creation/rearrangement rejects requireApproval (or trustLevel review_required) policies whose target occurs after a generated parallel join
 * with approval_across_parallel_step, naming source and target. This includes A, B -> Writer and
 * A -> B, C -> Writer when A requires Writer approval. Direct A -> Writer keeps the engine's approval gate.
 * Compilation is linear in the string, agent occurrences and their policies, including wide parallel transitions.
 */
export function createAgentFlow(options: OmegaAgentFlowOptions): OmegaAgentFlow {
  const initialSteps = parseAgentFlow(ownField(options, "flow")!);
  const existing = ownField(options, "app");
  const agents = ownField(options, "agents");
  const appOptions = ownField(options, "options");
  if (existing !== undefined ? agents !== undefined || appOptions !== undefined : agents === undefined) {
    throw new TypeError("Agent flow requires either app or agents with optional options.");
  }
  if (agents !== undefined) {
    const ids = new Set<string>();
    for (const agent of agents) {
      const id = ownField(agent, "id");
      if (id === undefined || ids.has(id)) throw new TypeError("Agent flow registrations must have unique ids.");
      ids.add(id);
    }
  }
  const app = existing ?? createOmega(ownCopy({ ...ownCopy(appOptions), agents: agents! }));
  let plan = compile(initialSteps, app);
  return {
    app,
    get steps() { return plan.steps; },
    get workflow() { return plan.workflow; },
    async run(input, runOptions = {}) {
      const captured = plan;
      const value = flowInput(input);
      return flowResult(captured, await app.runWorkflow(captured.workflow, value, workflowOptions(input, runOptions, captured)));
    },
    async resume(input, resumeOptions) {
      const captured = plan;
      const value = flowInput(input);
      const checkpoint = ownField(resumeOptions, "checkpoint");
      if (checkpoint === undefined) throw new TypeError("Agent flow resume requires a checkpoint.");
      const previousSteps = ownField(resumeOptions, "previousSteps");
      const previousCheckpoints = ownField(resumeOptions, "previousCheckpoints");
      const pauseAtStart = ownField(resumeOptions, "pauseAtStart");
      return flowResult(captured, await app.resumeWorkflow(captured.workflow, value, ownCopy({
        ...workflowOptions(input, resumeOptions, captured, ownField(checkpoint, "superstep")!), checkpoint,
        ...(previousSteps === undefined ? {} : { previousSteps }),
        ...(previousCheckpoints === undefined ? {} : { previousCheckpoints }),
        ...(pauseAtStart === undefined ? {} : { pauseAtStart })
      })));
    },
    rearrange(flow) { plan = compile(parseAgentFlow(flow), app); }
  };
}

function compile(steps: readonly OmegaAgentFlowStep[], app: OmegaApp): CompiledFlow {
  // Bind every node/edge id to the normalized plan. A checkpoint from a different rearrangement
  // cannot silently run a different agent at the same numeric step, even after a process restart.
  const id = `agent-flow-${createHash("sha256").update(JSON.stringify(ownJsonCopy(steps.map((step) => step.agentIds)))).digest("hex")}`;
  const nodes: AgentWorkflowNode[] = [];
  const edges: AgentWorkflowEdge[] = [];
  const agentsByNode = new Map<string, AgentId>();
  const entry = `${id}_input`;
  // Keep arbitrary user JSON (including an omegaCommand field) as data, not a routing command.
  nodes.push(Object.freeze({ id: entry, kind: "input", config: Object.freeze(ownCopy({ input: Object.freeze(ownCopy({ value: "{{input}}" })) })) }));
  let maxSupersteps = 2; // Input and output boundaries, in addition to the steps and joins below.
  let maxConcurrency = 1;
  let previous = entry;
  let inputFrom = `nodes.${entry}.value`;
  const edge = (source: string, target: string) => {
    edges.push(Object.freeze({ id: `${id}_edge_${edges.length}`, source, target }));
  };
  steps.forEach((step, stepIndex) => {
    maxSupersteps += 1;
    maxConcurrency = Math.max(maxConcurrency, step.agentIds.length);
    const members: string[] = [];
    step.agentIds.forEach((agentId, agentIndex) => {
      try { app.getAgent(agentId); }
      catch { throw new OmegaAgentFlowError("unknown_agent", stepIndex, agentId); }
      const nodeId = `${id}_step_${stepIndex}_${agentIndex}`;
      nodes.push(Object.freeze({ id: nodeId, kind: "agent", label: agentId, config: Object.freeze(ownCopy({ agentId, inputFrom })) }));
      agentsByNode.set(nodeId, agentId);
      members.push(nodeId);
      edge(previous, nodeId);
    });
    if (members.length === 1) {
      previous = members[0]!;
      inputFrom = `nodes.${previous}.content`;
    } else {
      // One join, not a complete bipartite edge set: O(agents) even between wide steps.
      maxSupersteps += 1;
      const joinId = `${id}_join_${stepIndex}`;
      const input: JsonValue[] = members.map((member, index) => Object.freeze(ownCopy({
        agentId: step.agentIds[index]!, content: `{{nodes.${member}.content}}`
      })));
      Object.freeze(input);
      const join: AgentWorkflowNode = Object.freeze({ id: joinId, kind: "output", config: Object.freeze(ownCopy({ input })) });
      nodes.push(join);
      compiledAgentFlowFanIns.set(join, Object.freeze(members.map((nodeId, index) => Object.freeze({
        nodeId, agentId: step.agentIds[index]!
      }))));
      for (const member of members) edge(member, joinId);
      previous = joinId;
      inputFrom = `nodes.${joinId}`;
    }
  });
  assertJoinApprovalSafety(steps, (agentId) => app.getAgent(agentId));
  const output = `${id}_output`;
  nodes.push(Object.freeze({ id: output, kind: "output", config: Object.freeze(ownCopy({ inputFrom })) }));
  edge(previous, output);
  const workflow: AgentWorkflow = Object.freeze({ id, name: "Agent flow", version: "1", entryNodeIds: Object.freeze([entry]),
    outputNodeId: output, nodes: Object.freeze(nodes), edges: Object.freeze(edges) });
  compiledAgentFlows.set(workflow, (agents) => assertJoinApprovalSafety(steps, (agentId) => agents.get(agentId)));
  return { steps, agentsByNode, maxSupersteps, maxConcurrency, workflow };
}

function assertJoinApprovalSafety(
  steps: readonly OmegaAgentFlowStep[], getAgent: (agentId: AgentId) => AgentSpec | undefined
): void {
  // The engine gates only direct agent edges. Never silently carry an approval through a join,
  // including a single source whose target is farther downstream than a parallel step.
  const lastStepByAgent = new Map<AgentId, number>();
  let nextJoin = steps.length;
  for (let stepIndex = steps.length - 1; stepIndex >= 0; stepIndex -= 1) {
    const step = steps[stepIndex]!;
    if (step.agentIds.length > 1) nextJoin = stepIndex;
    for (const agentId of step.agentIds) {
      const agent = getAgent(agentId);
      if (agent === undefined) throw new OmegaAgentFlowError("unknown_agent", stepIndex, agentId);
      for (const policy of ownField(agent, "handoffPolicies") ?? []) {
        const target = ownField(policy, "toAgentId");
        const targetStep = target === undefined ? undefined : lastStepByAgent.get(target);
        const required = ownField(policy, "requireApproval");
        const gated = required === undefined ? ownField(policy, "trustLevel") === "review_required" : required === true;
        if (gated && targetStep !== undefined && targetStep > nextJoin) {
          throw new OmegaAgentFlowError("approval_across_parallel_step", stepIndex, agentId, target);
        }
      }
    }
    for (const agentId of step.agentIds) {
      if (!lastStepByAgent.has(agentId)) lastStepByAgent.set(agentId, stepIndex);
    }
  }
}

function flowInput(input: AgentWorkflowRunInput): AgentWorkflowRunInput["input"] {
  const value = ownField(input, "input");
  if (value === undefined) throw new TypeError("Agent flow requires an own input field.");
  return value;
}

function workflowOptions(
  input: AgentWorkflowRunInput, options: OmegaAgentFlowRunOptions, plan: CompiledFlow, checkpointSuperstep = -1
): OmegaWorkflowRunOptions {
  const result: Record<string, unknown> = Object.create(null);
  // Validate the original envelope: copying first would hide trap-only restrictions from the app.
  for (const key of ["userId", "orgId", "workspaceId"] as const) {
    const value = restrictingField(input, key, "The agent flow run input");
    if (value !== undefined) result[key] = value;
  }
  // A width cap starts every ready sibling while selecting the engine's draining runBounded path.
  result.maxConcurrency = plan.maxConcurrency;
  result.maxSupersteps = plan.maxSupersteps + checkpointSuperstep + 1;
  for (const key of ["sessionId", "metadata", "signal", "traceParent"] as const) {
    const value = ownField(input, key);
    if (value !== undefined) result[key] = value;
  }
  for (const key of ["maxConcurrency", "maxSupersteps", "onEvent", "subgraphs", "breakpoints", "stepHooks"] as const) {
    const value = ownField(options, key);
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function flowResult(plan: CompiledFlow, run: AgentWorkflowRunOutput): OmegaAgentFlowRunOutput {
  const byNode = new Map(run.steps.map((step) => [step.nodeId, step]));
  const results: Record<AgentId, AgentWorkflowStepResult[]> = Object.create(null);
  const failed = new Set<AgentId>();
  for (const [nodeId, agentId] of plan.agentsByNode) {
    const step = byNode.get(nodeId);
    if (step === undefined) continue;
    (results[agentId] ??= []).push(step);
    if (step.status === "failed") failed.add(agentId);
  }
  for (const records of Object.values(results)) Object.freeze(records);
  return { ...run, results: Object.freeze(results), failedAgentIds: Object.freeze([...failed]) };
}
