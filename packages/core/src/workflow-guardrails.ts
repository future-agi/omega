import type { GuardrailCheck, GuardrailCheckRegistry } from "./guardrails.js";
import type { AgentSpec } from "./types.js";
import type { AgentWorkflow, AgentWorkflowNode } from "./workflow.js";
import { MAX_WORKFLOW_NESTING_DEPTH } from "./workflow-nested.js";

// Executable checks travel with the original spec by reference, never through JSON. Studio's bundle
// and the installed project can load separate core copies; share the versioned weak registries.
export const AGENT_SPEC_GUARDRAIL_CHECKS = ((globalThis as Record<symbol, unknown>)[Symbol.for("omega.agentSpecGuardrailChecks.v1")] ??=
  new WeakMap<object, readonly GuardrailCheck[]>()) as WeakMap<object, readonly GuardrailCheck[]>;
// App preparation can select explicit OmegaAgent checks. A subsequent bare runner sees only specs;
// retain that selection per runtime/spec across copies instead of replacing it with older agent() checks.
const preparedChecks = ((globalThis as Record<symbol, unknown>)[Symbol.for("omega.preparedGuardrailChecks.v1")] ??=
  new WeakMap<GuardrailCheckRegistry, WeakMap<AgentSpec, readonly GuardrailCheck[]>>()) as WeakMap<GuardrailCheckRegistry, WeakMap<AgentSpec, readonly GuardrailCheck[]>>;

interface CarriedAgent {
  readonly spec: AgentSpec;
  readonly guardrailChecks?: readonly GuardrailCheck[];
}

/** Shared preparation for app runs/evals and bare runner run/resume, including Studio. */
export function attachCarriedGuardrailChecks(registry: GuardrailCheckRegistry, agents: readonly CarriedAgent[], graph: AgentWorkflow): void {
  const inline = workflowNodesWithChildren(graph).flatMap((node): CarriedAgent[] => {
    const spec = node.kind === "agent" ? node.config?.agent : undefined;
    return isAgentSpec(spec) ? [{ spec }] : [];
  });
  for (const item of [...agents, ...inline]) {
    const runtimeChecks = preparedChecksFor(registry).get(item.spec);
    const checks = carriedChecks(item) ?? runtimeChecks ?? AGENT_SPEC_GUARDRAIL_CHECKS.get(item.spec); // the agent's own (PPOLL-RUNTIME-OPTS)
    // A plain spec must not clear explicit runtime checks or a previously attached check.
    if (checks !== undefined && checks.length > 0) {
      registry.setAgentChecks(item.spec.id, checks);
      preparedChecksFor(registry).set(item.spec, checks);
    }
  }
}

function preparedChecksFor(registry: GuardrailCheckRegistry): WeakMap<AgentSpec, readonly GuardrailCheck[]> {
  let prepared = preparedChecks.get(registry);
  if (prepared === undefined) { prepared = new WeakMap(); preparedChecks.set(registry, prepared); }
  return prepared;
}

function isAgentSpec(value: unknown): value is AgentSpec {
  if (typeof value !== "object" || value === null) return false;
  const spec = value as Record<string, unknown>;
  return typeof spec.id === "string" && typeof spec.name === "string" &&
    typeof spec.instructions === "string" && typeof spec.model === "string";
}

function workflowNodesWithChildren(graph: AgentWorkflow, depth = 0): AgentWorkflowNode[] {
  return graph.nodes.flatMap((node) => {
    const child = node.kind === "workflow" || node.kind === "map" ? node.config?.workflow : undefined;
    const nested = depth < MAX_WORKFLOW_NESTING_DEPTH && typeof child === "object" && child !== null && !Array.isArray(child) && Array.isArray(child.nodes)
      ? workflowNodesWithChildren(child as unknown as AgentWorkflow, depth + 1)
      : [];
    return [node, ...nested];
  });
}
// PPOLL-RUNTIME-OPTS verify repair (HIGH-2): an agent's carried checks are its own. At the end so that no line above it
// moves (the docs cite this file by line number).
import { restrictingField } from "./declared-field.js";
/**
 * The checks `item` carries, as it holds them, never `Object.prototype`'s, by rule R (declared-field.ts
 * `restrictingField`): absent, the checks prepared for the spec or attached with `agent()` apply, so a list only a
 * Proxy's traps answer throws a `TypeError` naming "The agent" and the field. Before, `item.guardrailChecks` took
 * `Object.prototype.guardrailChecks` for an agent that carries none, and a check there under a declared guardrail's id
 * replaced that guardrail's built-in check in the workflow run.
 */
function carriedChecks(item: CarriedAgent): readonly GuardrailCheck[] | undefined {
  return restrictingField(item, "guardrailChecks", "The agent");
}
