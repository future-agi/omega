// The agents an entry carries besides its own entry agent: one concern, read where the entry's code is. A module's own
// agents (`StudioEntryBody.agents`) and the agents registered on the entry's app (createOmega) count; a workflow whose
// agents live on its app declares none in its graph. Each is described by id, name and whether its code lets the entry's
// agents ask it (`askPolicy.from` other than "none"); an agent that waits for a person to add it is not on the team.

import type { AgentSpec } from "@omega/core";
import type { StudioEntryAgent } from "@omega/studio-protocol";
import type { StudioEntryBody } from "../project/types.js";

/** One carried agent as the code declares it. `waits`: its policy is `none`, so it is on the team only when a person adds it. */
export interface StudioCarriedAgent {
  readonly id: string;
  readonly name: string;
  readonly waits: boolean;
}

const own = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;

/** The specs registered on an app. A createOmega app keeps them in its `agents` map; an app without one registers none. */
function appSpecs(app: unknown): readonly AgentSpec[] {
  // A chat entry's app is a view of the real one (chat/chat-app.ts): it lists the real app's agents through `studioAgents`.
  const list = own(app, "studioAgents");
  if (typeof list === "function") return (list as () => readonly AgentSpec[])();
  const registered = own(app, "agents");
  return registered instanceof Map ? [...registered.values()].filter((spec): spec is AgentSpec => typeof own(spec, "id") === "string") : [];
}

/** The specs team/register.ts put on an app in place of a waiting agent: the code's policy is still `none` for them. */
const registeredForTeam = new WeakSet<object>();

/** Records a spec the team registered, so an entry sharing the app still reads the agent as waiting (team/register.ts). */
export function markTeamRegistered(spec: unknown): void {
  if (spec !== null && typeof spec === "object") registeredForTeam.add(spec);
}

/** Whether the code's `askPolicy` is `{ from: "none" }`: the spec's own, or the one a copy the team registered replaced. */
export function specWaitsForTeam(spec: AgentSpec): boolean {
  return registeredForTeam.has(spec) || own(own(spec, "askPolicy"), "from") === "none";
}

/** The carried agents of an entry whose code is in this process, or the list its worker described. */
export function studioCarriedAgents(body: StudioEntryBody): readonly StudioCarriedAgent[] {
  if (body.carriedAgents !== undefined) return body.carriedAgents;
  const own_ = body.agent?.id;
  const specs = new Map<string, AgentSpec>();
  for (const spec of [...body.agents, ...(body.fixture?.runnerOptions?.agents ?? []).map(specOf), ...appSpecs(body.fixture?.app)]) specs.set(spec.id, spec);
  if (own_ !== undefined) specs.delete(own_);
  return [...specs.values()].map((spec) => ({ id: spec.id, name: spec.name ?? spec.id, waits: specWaitsForTeam(spec) }));
}

function specOf(agent: unknown): AgentSpec {
  const spec = own(agent, "spec");
  return (typeof spec === "object" && spec !== null ? spec : agent) as AgentSpec;
}

/** `StudioEntry.agents` for an entry: each carried agent with whether it is on the team. Undefined when the entry carries none. */
export function studioEntryAgents(body: StudioEntryBody | undefined, membersOf: () => readonly string[]): readonly StudioEntryAgent[] | undefined {
  if (body === undefined) return undefined;
  const carried = studioCarriedAgents(body);
  if (carried.length === 0) return undefined;
  const members = carried.some((agent) => agent.waits) ? membersOf() : [];
  return carried.map((agent) => ({ id: agent.id, name: agent.name, team: !agent.waits || members.includes(agent.id) }));
}
