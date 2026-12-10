import type { JsonObject } from "@omega/core";
import type { StudioRunMemory } from "@omega/studio-protocol";
import type { StudioEntryBody } from "../project/types.js";

/**
 * The agents with memory on that a workflow entry's top-level agent steps run, resolved as core's runner does (workflow.ts
 * resolveAgent): an inline spec, an `agentId`, or the only agent. A run of the entry writes their conversation
 * turns under these ids: an agent whose memory scopes hold no session, or a user the run does not name, writes to the agent scope.
 */
export function workflowAgentIds(body: StudioEntryBody): readonly string[] {
  const ids = new Set<string>();
  // The entry's agents, then the ones its module's workflow and runner carry (a defineWorkflow() step names its agent by id).
  const definition = body.fixture?.definition;
  const carried = definition !== undefined && Object.hasOwn(definition, "agents") ? (definition as { readonly agents: unknown }).agents : undefined;
  // An OmegaAgent carries its AgentSpec as `spec` (kinds/workflow.ts agentSpecOf).
  const specOf = (value: unknown): unknown => value !== null && typeof value === "object" && Object.hasOwn(value, "spec") ? (value as { readonly spec: unknown }).spec : value;
  const known: readonly unknown[] = [...body.agents, ...(Array.isArray(carried) ? carried : []), ...(body.fixture?.runnerOptions?.agents ?? [])].map(specOf);
  const idOf = (spec: unknown): unknown => spec !== null && typeof spec === "object" && Object.hasOwn(spec, "id") ? (spec as { readonly id: unknown }).id : undefined;
  for (const node of body.workflow?.nodes ?? []) {
    if (node.kind !== "agent") continue;
    const config = (node.config ?? {}) as JsonObject;
    const inline = Object.hasOwn(config, "agent") ? config.agent : undefined;
    const named = Object.hasOwn(config, "agentId") ? config.agentId : undefined;
    const spec: unknown = inline !== undefined ? inline
      : typeof named === "string" && named !== "" ? known.find((agent) => idOf(agent) === named) : known.length === 1 ? known[0] : undefined;
    const id = idOf(spec);
    const memory = spec !== null && typeof spec === "object" && Object.hasOwn(spec, "memory") ? (spec as { readonly memory: unknown }).memory : undefined;
    const enabled = memory !== null && typeof memory === "object" && Object.hasOwn(memory, "enabled") && (memory as { readonly enabled: unknown }).enabled === true;
    if (enabled && typeof id === "string" && id !== "") ids.add(id);
  }
  return [...ids];
}

/**
 * The run's listing with the agent-scope records its agent steps wrote for this conversation (`byAgent`, each read with
 * the run's identity plus one agent id). They are read-only here: this run's edits act for the conversation, which names
 * no agent, so an edit of one could not find it. Newest first, at most 200, as the run's own listing.
 */
export function withAgentScopeRecords(listed: StudioRunMemory, byAgent: readonly StudioRunMemory[]): StudioRunMemory {
  if (!listed.available) return listed;
  const seen = new Set(listed.records.map((record) => record.id));
  const added = byAgent.flatMap((memory) => memory.available ? memory.records : [])
    .filter((record) => record.scope === "agent" && !seen.has(record.id) && (seen.add(record.id), true))
    .map((record) => ({ ...record, changeable: false }));
  if (added.length === 0) return listed;
  const scored = listed.searchMode !== undefined || listed.records.some((record) => record.score !== undefined) || added.some((record) => record.score !== undefined);
  const records = [...listed.records, ...added]
    .sort((a, b) => (scored ? (b.score ?? -1) - (a.score ?? -1) : 0) || Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 200);
  return { ...listed, records };
}
