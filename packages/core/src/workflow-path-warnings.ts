// Findings about a workflow that runs, but not as its author meant: a template or `inputFrom` that names a step the
// workflow does not have, a retry count above the limit, a path that forgets the `content` part of a step's output, and
// a graph with more rounds of steps than `maxSupersteps` lets it take.
import type { AgentWorkflow, AgentWorkflowIssue, AgentWorkflowNode } from "./workflow.js";
import type { JsonObject } from "./types.js";
import { ownField } from "./own-fields.js";

/** The most attempts one step gets, the first one included. */
export const MAX_WORKFLOW_STEP_ATTEMPTS = 10;

/** The most warnings for one workflow: the arguments of its steps can hold any number of templates. */
const MAX_WARNINGS = 1000;

/** Steps that can end a run as `waiting`, themselves or through a child workflow. */
const PAUSING_KINDS: ReadonlySet<string> = new Set(["wait", "approval", "workflow", "map"]);

const TEMPLATE = /\{\{([^{}]+)\}\}/g; // no brace inside, so that many `{{` without an end take no time
const WARNED = Symbol.for("omega.workflowConfigWarned");

/** Warnings for `validateAgentWorkflow`: they never stop a workflow, and no result changes. */
export function workflowConfigWarnings(workflow: AgentWorkflow): AgentWorkflowIssue[] {
  const steps = new Set(workflow.nodes.map((node) => node.id));
  const found = workflow.nodes.flatMap((node, index) => {
    const config: unknown = ownField(node, "config");
    if (!isRecord(config)) return [];
    const path = `$.nodes[${index}].config`;
    return [
      ...unknownStepWarnings(node, config, path, steps),
      ...attemptWarnings(node, config, path),
    ];
  });
  return found.slice(0, MAX_WARNINGS);
}

/** Prints each of these warnings once in a process, when a run of the workflow starts. A child workflow prints its own. */
export function warnWorkflowConfig(issues: readonly AgentWorkflowIssue[]): void {
  for (const { code, message, nodeId } of issues) {
    if (message.startsWith("In child workflow ")) continue;
    if (code === "template_unknown_step")
      warnOnce(`Workflow step "${nodeId}": ${message}`, "OMEGA_WORKFLOW_UNKNOWN_STEP");
    if (code === "retry_attempts_capped")
      warnOnce(`Workflow step "${nodeId}": ${message}`, "OMEGA_WORKFLOW_ATTEMPTS_CAPPED");
  }
}

/**
 * Warns once, when a run or resume starts, that the graph has a step it cannot reach within `maxSupersteps`. The count is
 * the fewest rounds the edges allow, so a graph that merely has many parallel steps, or a loop that may end early, is not
 * named. A command's `goto` can jump ahead of the edges, which is why this warns and does not refuse the run.
 */
export function warnStepLimit(
  workflow: AgentWorkflow,
  from: {
    readonly current: readonly string[];
    readonly completed: ReadonlySet<string>;
    readonly superstep: number;
  },
  maxSupersteps: number,
  budget: "cumulative" | "per-invocation",
): void {
  const used = budget === "cumulative" ? from.superstep : 0;
  const left = maxSupersteps - used;
  if (workflow.nodes.length <= left) return; // The fewest rounds to a step are never more than the number of steps.
  const targets = new Map<string, string[]>();
  for (const { source, target } of workflow.edges) {
    const known = targets.get(source);
    if (known === undefined) targets.set(source, [target]);
    else known.push(target);
  }
  // A resume may also run a step whose source completed before the checkpoint, so those count from here as well.
  const rounds = new Map(from.current.map((id) => [id, 0]));
  for (const id of from.completed)
    for (const target of targets.get(id) ?? [])
      if (!from.completed.has(target)) rounds.set(target, 0);
  const pauses = new Set(
    budget === "cumulative"
      ? []
      : workflow.nodes.filter(({ kind }) => PAUSING_KINDS.has(kind)).map(({ id }) => id),
  );
  let first: string | undefined;
  let last: readonly [step: string, round: number] | undefined;
  // Breadth first: the map grows while it is read, and a step's first round is its lowest.
  for (const [id, round] of rounds) {
    if (round >= left) {
      first ??= id;
      last = [id, round];
    }
    if (pauses.has(id)) continue; // The resume after a pause has a budget of its own.
    for (const target of targets.get(id) ?? [])
      if (!rounds.has(target)) rounds.set(target, round + 1);
  }
  if (first === undefined || last === undefined) return;
  const needed = used + last[1] + 1;
  warnOnce(
    `Workflow "${workflow.id}" takes at least ${needed} supersteps to reach its step "${last[0]}", but maxSupersteps is ${maxSupersteps}: ` +
      `the run fails when it gets to step "${first}". Set maxSupersteps to ${needed} or more` +
      (budget === "cumulative" ? ", plus one for each resume." : "."),
    "OMEGA_WORKFLOW_STEP_LIMIT",
    // The numbers grow with each resume, which takes a round of its own: once per graph and limit is enough.
    `${workflow.id} ${workflow.nodes.length} ${maxSupersteps}`,
  );
}

/** {@link warnMissingContentPart} for the path of a template or an `inputFrom`, which reads from the workflow's root. */
export function warnTemplatePath(root: JsonObject, rawPath: string): void {
  const [section, step, ...rest] = (rawPath.startsWith("$.") ? rawPath.slice(2) : rawPath).split(
    ".",
  );
  const nodes: unknown =
    section === "nodes" && step !== undefined ? ownField(root, "nodes") : undefined;
  if (isRecord(nodes)) warnMissingContentPart(ownField(nodes, step!), `nodes.${step!}`, rest);
}

/** {@link warnMissingContentPart} for the path of an edge condition, which reads from `output`. */
export function warnConditionPath(output: unknown, rawPath: string): void {
  const [section, ...rest] = (rawPath.startsWith("$.") ? rawPath.slice(2) : rawPath).split(".");
  if (section === "output") warnMissingContentPart(output, "output", rest);
}

/**
 * Warns once when `{{nodes.<step>.<field>}}` or a condition's `output.<field>` skips `content`: what a tool step
 * returned is under its `content`. Only said when the field is really there.
 */
function warnMissingContentPart(output: unknown, prefix: string, rest: readonly string[]): void {
  // `ok` and `error` say how the tool call went, also when what the tool returned has an `ok` or an `error` of its own.
  if (rest.length === 0 || ["content", "ok", "error"].includes(rest[0]!) || !isRecord(output))
    return;
  const content: unknown = ownField(output, "content");
  if (!isRecord(content) || !Object.hasOwn(content, rest[0]!)) return;
  // A tool result has an `id` and a `name` of its own: those of the call, not those the tool returned.
  if (Object.hasOwn(output, rest[0]!) && typeof ownField(output, "ok") !== "boolean") return;
  const field = rest.join(".");
  warnOnce(
    `The workflow path "${prefix}.${field}" does not read what the step returned. Use "${prefix}.content.${field}".`,
    "OMEGA_WORKFLOW_PATH_WITHOUT_CONTENT",
  );
}

function unknownStepWarnings(
  node: AgentWorkflowNode,
  config: JsonObject,
  path: string,
  steps: ReadonlySet<string>,
): AgentWorkflowIssue[] {
  const found = new Map<string, AgentWorkflowIssue>();
  const check = (at: string, template: string): void => {
    const parts = (template.startsWith("$.") ? template.slice(2) : template).split(".");
    const step = parts[1];
    if (parts[0] !== "nodes" || step === undefined || steps.has(step) || found.has(step)) return;
    if (found.size >= MAX_WARNINGS) return;
    const rest = `${parts.slice(1).join(".")}.`;
    const dotted = [...steps].find((id) => id.includes(".") && rest.startsWith(`${id}.`));
    found.set(step, {
      severity: "warning",
      path: at,
      nodeId: node.id,
      code: "template_unknown_step",
      message:
        dotted === undefined
          ? `"${template}" names the step "${step}", which this workflow does not have, so it has no value.`
          : `"${template}" has no value: a template cannot read the step "${dotted}", because its id has a dot in it.`,
    });
  };
  const inputFrom = ownField(config, "inputFrom");
  if (typeof inputFrom === "string") check(`${path}.inputFrom`, inputFrom);
  for (const field of node.kind === "tool" ? ["arguments", "input"] : ["input"]) {
    for (const text of texts(ownField(config, field))) {
      for (const match of text.matchAll(TEMPLATE)) check(`${path}.${field}`, match[1]!.trim());
    }
  }
  return [...found.values()];
}

function attemptWarnings(
  node: AgentWorkflowNode,
  config: JsonObject,
  path: string,
): AgentWorkflowIssue[] {
  const retry = ownField(config, "retry");
  const given: ReadonlyArray<readonly [string, unknown]> = [
    ["retry.maxAttempts", isRecord(retry) ? ownField(retry, "maxAttempts") : undefined],
    ["maxAttempts", ownField(config, "maxAttempts")],
    ["retries", ownField(config, "retries")],
  ];
  const [field, attempts] = given.find(([, value]) => typeof value === "number") ?? [];
  if (field === undefined || !((attempts as number) > MAX_WORKFLOW_STEP_ATTEMPTS)) return [];
  return [
    {
      severity: "warning",
      path: `${path}.${field}`,
      nodeId: node.id,
      code: "retry_attempts_capped",
      message: `${field} is ${attempts as number}, but a step gets at most ${MAX_WORKFLOW_STEP_ATTEMPTS} attempts.`,
    },
  ];
}

/**
 * Every text in `value` with a template in it. The set grows while it is read, so depth and a value inside itself do no harm.
 * An object that throws when it is read is left out: the run that reads it fails and says so.
 */
function* texts(value: unknown): Generator<string> {
  const found = new Set([value]);
  for (const item of found) {
    if (typeof item === "string") {
      if (item.includes("{{")) yield item;
    } else if (typeof item === "object" && item !== null) {
      try {
        for (const inner of Object.values(item)) {
          if (typeof inner === "string" ? inner.includes("{{") : typeof inner === "object")
            found.add(inner);
        }
      } catch {}
    }
  }
}

function warnOnce(message: string, code: string, key = message): void {
  const holder = globalThis as unknown as Record<symbol, Set<string> | undefined>;
  const seen = (holder[WARNED] ??= new Set());
  // Bounded: a process that builds a new workflow for every run stops at a thousand texts.
  if (seen.has(key) || seen.size >= 1000) return;
  seen.add(key);
  process.emitWarning(message, { code });
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
