// The crew the society option examples share: two candidates, two roles and a two-step plan in
// which the review depends on the research. No model runs: members are a function (`work`).
import {
  createMockDecompositionProvider,
  type SocietyCandidate,
  type SocietyRole,
  type SocietyRunResult,
  type SocietyRuntimeOptions
} from "@omega/core";

export const GOAL = "Research SQLite writers and review the findings";

export const ROLES: SocietyRole[] = [
  { name: "researcher", description: "gathers facts from primary sources", required: true },
  { name: "reviewer", description: "checks claims for errors and gaps", required: true }
];

export const CANDIDATES: SocietyCandidate[] = [
  { id: "ana", name: "Ana", capabilities: "gathers facts from primary sources" },
  { id: "cy", name: "Cy", capabilities: "checks claims for errors and gaps" }
];

export const PLAN = [
  {
    id: "research",
    objective: "Find two facts about SQLite writers",
    role: "explore",
    dependsOn: [],
    successCriterion: "two facts, each with a source"
  },
  {
    id: "review",
    objective: "Check each fact",
    role: "review",
    dependsOn: ["research"],
    successCriterion: "every fact marked supported or not"
  }
];

/** A member that answers at once: `<member> finished <subtask>`. */
export const work: NonNullable<SocietyRuntimeOptions["workerExecutor"]> = async (input) =>
  `${input.assignee} finished ${input.subtaskId}`;

/** The options every example starts from: the fixed plan, `work` as the member, no peer round. */
export function base(): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    decompositionProvider: createMockDecompositionProvider(PLAN),
    workerExecutor: work,
    maxPeerRounds: 0
  };
}

/** `subtask:assignee:state` for each subtask of a run. */
export function runs(result: SocietyRunResult): string[] {
  const executed = result.subtaskExecution ?? [];
  return executed.map((run) => `${run.subtaskId}:${run.assignee}:${run.state}`);
}

/** `member=role` for each role the society filled, read from its `agent.society.formed` event. */
export function members(result: SocietyRunResult): string[] {
  const formed = result.trace.events.find((event) => event.kind === "agent.society.formed");
  type Formed = { society?: { members: { endpoint: { id: string }; role: string }[] } };
  const list = (formed as unknown as Formed | undefined)?.society?.members ?? [];
  return list.map((member) => `${member.endpoint.id}=${member.role}`);
}
