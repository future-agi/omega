/**
 * Which steps of a workflow graph can hold a tool's result as plain data. A `tool` step routes by an `omegaCommand` in its
 * tool's result only when the tool declares `returnsCommand: true`; the result of any other tool, and an `agent` step's
 * output (its tool results and its answer), is data. A step that outputs a value it read (an `input`, `decision`, `output`,
 * `wait` or `approval` step, or a `workflow` or `map` step's child output) does not route by an `omegaCommand` in that value
 * when the value can come from such data: read through `inputFrom`, a `{{ ... }}` template, an edge, a shared state channel
 * an agent's `outputKey` writes, or a child graph. The answer is read from the graph's declarations, so a resumed run
 * reads the same one.
 */
import { ownField } from "./own-fields.js";
import type { JsonValue } from "./types.js";
import type { AgentWorkflow, AgentWorkflowNode } from "./workflow.js";
import { MAX_WORKFLOW_NESTING_DEPTH, isWorkflowShape } from "./workflow-shape.js";

/** What a graph receives from outside: whether its run input, or its shared state, can hold tool data. */
export interface WorkflowToolDataContext {
  readonly input: boolean;
  readonly state: boolean;
}

export interface WorkflowToolData {
  /** Nodes whose output can hold tool data. */
  readonly nodes: ReadonlySet<string>;
  /** Nodes (other than `tool` and `agent` steps) whose `omegaCommand` can come from tool data: it is data, not a route. */
  readonly commands: ReadonlySet<string>;
  /** `workflow` and `map` nodes whose value given to the child (its run input, or its items) can hold tool data. */
  readonly childInputs: ReadonlySet<string>;
  /** Whether the graph's shared state can hold tool data. */
  readonly state: boolean;
  /** Whether a step's `graph: "PARENT"` command can carry tool data in its `payload` to the enclosing graph's steps. */
  readonly parentPayload: boolean;
}

interface WorkflowToolDataMemo {
  readonly reads: WeakMap<object, Map<string, WorkflowToolData>>;
  readonly writes: WeakMap<object, boolean>;
}

/** Root sections of the template root that hold no step output (see workflowStateRoot in workflow.ts). */
const PLAIN_SECTIONS = new Set(["remainingSteps", "loops", "childSessionSeed", "toolJournalRunId", "childForkState", "gotoRun", "parentCommand"]);
/** A `{{ path }}` template. The end is optional so that an unfinished one is passed over in one step: it is no template. */
const TEMPLATE = /\{\{([^}]+)(\}\})?/g;

/**
 * The nodes of `workflow` whose output can hold tool data, given which tools declare `returnsCommand` and what the
 * graph receives from an enclosing step (nothing, for a top-level run: its caller's input is its own).
 */
export function workflowToolData(
  workflow: AgentWorkflow,
  declares: (tool: string) => boolean,
  outer: WorkflowToolDataContext = { input: false, state: false },
  depth = 0,
  /** Child graphs read in this call, by graph and context, so each is read once whatever its depth. */
  memo: WorkflowToolDataMemo = { reads: new WeakMap(), writes: new WeakMap() }
): WorkflowToolData {
  const nodes = Array.isArray(ownField(workflow, "nodes")) ? workflow.nodes : [];
  const edges = Array.isArray(ownField(workflow, "edges")) ? workflow.edges : [];
  const kinds = new Map(nodes.map((node) => [node.id, node.kind]));
  let state = outer.state || writesAgentState(workflow, 0, memo.writes);
  const held = new Set<string>();
  const commands = new Set<string>();
  const childInputs = new Set<string>();
  // `workflow` nodes whose child's PARENT command payload or update can hold tool data: their targets read it.
  const parentPayloads = new Set<string>();
  const anyHeld = () => outer.input || state || held.size > 0;
  const path = (raw: string): boolean => {
    const trimmed = raw.trim();
    const value = trimmed.startsWith("$.") ? trimmed.slice(2) : trimmed === "$" ? "" : trimmed;
    if (value === "") return anyHeld();
    const [section, id, field] = value.split(".");
    if (section === "input") return outer.input;
    if (section === "state") return state;
    if (section === "nodes") {
      if (id === undefined) return anyHeld();
      // A wait or approval step's answer fields come from the run's caller; only its `input` is the value it read.
      const kind = kinds.get(id);
      if ((kind === "wait" || kind === "approval") && field !== undefined && field !== "input") return false;
      return held.has(id);
    }
    return PLAIN_SECTIONS.has(section!) ? false : anyHeld();
  };
  const templates = (value: unknown): boolean => {
    if (typeof value === "string") {
      for (const match of value.matchAll(TEMPLATE)) if (match[2] !== undefined && path(match[1]!)) return true;
      return false;
    }
    if (Array.isArray(value)) return value.some(templates);
    if (value !== null && typeof value === "object") return Object.keys(value).some((key) => templates(ownField(value as Record<string, unknown>, key)));
    return false;
  };
  // The value a step reads, as resolveNodeInput reads it: inputFrom, else config.input, else its incoming edges
  // (an edge's source output, or its command payload), else the run input.
  const reads = (node: AgentWorkflowNode): boolean => {
    const config = configOf(node);
    const inputFrom = ownField(config, "inputFrom");
    if (typeof inputFrom === "string") return path(inputFrom);
    if (ownField(config, "input") !== undefined) return templates(ownField(config, "input"));
    return outer.input || edges.some((edge) => ownField(edge, "target") === node.id
      && (held.has(String(ownField(edge, "source"))) || parentPayloads.has(String(ownField(edge, "source")))));
  };
  // Whether the `omegaCommand` a step outputs can come from tool data. A `config.input` object keeps its own keys, so only
  // a literal `omegaCommand` key can route; inside it, templated `update` and `payload` values are data the author's
  // command carries, while its routing (`goto`, `graph`, `send`) and its shape come from the literal.
  const routesByData = (node: AgentWorkflowNode): boolean => {
    const config = configOf(node);
    const input = ownField(config, "input");
    if (typeof ownField(config, "inputFrom") === "string" || input === undefined || typeof input === "string") return reads(node);
    if (input === null || typeof input !== "object" || Array.isArray(input) || !Object.hasOwn(input, "omegaCommand")) return false;
    const command = ownField(input as Record<string, unknown>, "omegaCommand");
    if (command === null || typeof command !== "object" || Array.isArray(command)) return templates(command);
    return Object.keys(command).some((key) => key !== "update" && key !== "payload" && templates(ownField(command as Record<string, unknown>, key)));
  };
  const writesData = (node: AgentWorkflowNode): boolean => {
    const input = ownField(configOf(node), "input");
    if (input === null || typeof input !== "object" || Array.isArray(input) || !Object.hasOwn(input, "omegaCommand")) return false;
    const command = ownField(input as Record<string, unknown>, "omegaCommand");
    return command !== null && typeof command === "object" && !Array.isArray(command)
      && templates(ownField(command as Record<string, unknown>, "update"));
  };
  const childOf = (graph: AgentWorkflow, input: boolean): WorkflowToolData => {
    const key = `${input}:${state}`;
    const reads = memo.reads.get(graph) ?? new Map<string, WorkflowToolData>();
    memo.reads.set(graph, reads);
    const known = reads.get(key);
    if (known !== undefined) return known;
    const read = workflowToolData(graph, declares, { input, state }, depth + 1, memo);
    reads.set(key, read);
    return read;
  };
  const holds = (node: AgentWorkflowNode): boolean => {
    switch (node.kind) {
      case "tool": {
        const config = configOf(node);
        const name = stringOf(ownField(config, "tool")) ?? stringOf(ownField(config, "name"));
        return name === undefined || !declares(name);
      }
      case "agent":
        return true;
      case "workflow":
      case "map": {
        const input = reads(node);
        const child = ownField(configOf(node), "workflow");
        if (!isWorkflowShape(child) || depth >= MAX_WORKFLOW_NESTING_DEPTH) return true;
        const graph = child as unknown as AgentWorkflow;
        const inner = childOf(graph, input);
        // A child that writes tool data to its state writes it to the state it shares with this graph.
        if (inner.state && !state) state = true;
        if (node.kind === "workflow" && inner.parentPayload) parentPayloads.add(node.id);
        const outputNodeId = ownField(graph, "outputNodeId");
        const output = () => typeof outputNodeId === "string" && outputNodeId !== "" ? inner.nodes.has(outputNodeId) : inner.nodes.size > 0;
        const outputFrom = stringOf(ownField(configOf(node), "outputFrom"));
        if (outputFrom === undefined) return output();
        const value = outputFrom.startsWith("$.") ? outputFrom.slice(2) : outputFrom === "$" ? "" : outputFrom;
        const [section, id] = value.split(".");
        if (value === "") return input || output() || inner.nodes.size > 0 || inner.state;
        if (section === "input") return input;
        if (section === "output") return output();
        if (section === "nodes") return id === undefined ? inner.nodes.size > 0 : inner.nodes.has(id);
        // `state` is the child's final channel values (mappedChildOutput); a section this reading does not know fails closed.
        return section === "state" ? inner.state : true;
      }
      default:
        if (writesData(node) && !state) state = true;
        return reads(node);
    }
  };
  const routes = (node: AgentWorkflowNode): boolean => node.kind === "tool" || node.kind === "agent" ? false
    : node.kind === "workflow" || node.kind === "map" ? held.has(node.id) : routesByData(node);
  // Holding tool data only spreads along reads (and state only gains it), so repeating until nothing changes reaches
  // every holder. A held `workflow` or `map` step is read again on each pass: its child input can gain tool data from a
  // step listed after it, and the child then writes it to the shared state or to a PARENT payload. Both only grow, and
  // childOf reads each child once per context, so the passes stop.
  for (let changed = true; changed;) {
    changed = false;
    const before = state, payloads = parentPayloads.size;
    for (const node of nodes) {
      if (held.has(node.id)) {
        if (node.kind === "workflow" || node.kind === "map") holds(node);
      } else if (holds(node)) { held.add(node.id); changed = true; }
    }
    for (const node of nodes) {
      if (!commands.has(node.id) && routes(node)) { commands.add(node.id); changed = true; }
    }
    if (state !== before || parentPayloads.size !== payloads) changed = true;
  }
  for (const node of nodes) {
    if ((node.kind === "workflow" || node.kind === "map") && reads(node)) childInputs.add(node.id);
  }
  const parentPayload = nodes.some((node) => {
    if (node.kind === "tool" || node.kind === "agent" || commands.has(node.id)) return false;
    const input = ownField(configOf(node), "input");
    if (input === null || typeof input !== "object" || Array.isArray(input)) return false;
    const command = ownField(input as Record<string, unknown>, "omegaCommand");
    return command !== null && typeof command === "object" && !Array.isArray(command)
      && ownField(command as Record<string, unknown>, "graph") === "PARENT"
      // The parent reads `update` as the step's output and `payload` as its targets' input: both carry data to the parent.
      && (templates(ownField(command as Record<string, unknown>, "payload")) || templates(ownField(command as Record<string, unknown>, "update")));
  });
  return { nodes: held, commands, childInputs, state, parentPayload };
}

/** True when an `agent` node of the graph, or of a child graph at any depth, writes its answer to state (`outputKey`). */
function writesAgentState(workflow: AgentWorkflow, depth: number, known: WeakMap<object, boolean>): boolean {
  if (depth > MAX_WORKFLOW_NESTING_DEPTH) return true;
  const seen = known.get(workflow);
  if (seen !== undefined) return seen;
  const nodes = Array.isArray(ownField(workflow, "nodes")) ? workflow.nodes : [];
  const writes = nodes.some((node) => (node.kind === "agent" && typeof ownField(node, "outputKey") === "string")
    || ((node.kind === "workflow" || node.kind === "map") && isWorkflowShape(ownField(configOf(node), "workflow"))
      && writesAgentState(ownField(configOf(node), "workflow") as unknown as AgentWorkflow, depth + 1, known)));
  known.set(workflow, writes);
  return writes;
}

function configOf(node: AgentWorkflowNode): Record<string, JsonValue> {
  const config = ownField(node, "config");
  return config !== null && typeof config === "object" && !Array.isArray(config) ? config as Record<string, JsonValue> : {};
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}
