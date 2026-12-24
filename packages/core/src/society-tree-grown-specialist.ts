/**
 * Grown specialists that are real (EMG-07).
 *
 * When a society tree node struggled and `decideGrowth` asked for a specialist, the tree used to run a helper
 * that was the SAME roster rerunning the WHOLE goal ("Resolve the unmet goal ...: <goal>"), and the admitted
 * specialist's record was a failure-class label (`role: "partial-coverage"`) that nothing read. Now:
 *
 * - the specialist's role is named for the work the node left unmet: by one bounded model call when the tree
 *   has a model, else a role called `specialist` whose description is that unmet work;
 * - the helper bids the FULL candidate pool against that one role, outsiders (candidates the struggling node
 *   did not seat) first, so a candidate who fits the missing capability is seated even when the node left them
 *   out, and an outsider wins any tie;
 * - the helper's goal is the unmet part (the lanes that did not finish, and the reviewer's finding), with the
 *   node's goal given only as context, and its member gets the role and its description as instructions;
 * - an admitted specialist's record carries that role and description, and later formations of a tree given the
 *   same registry offer it as a standing role (`admittedSpecialistRoles`).
 *
 * @module society-tree-grown-specialist
 */

import type { SocietyCandidate, SocietyRole } from "./society-emergence.js";
import { oneLine } from "./society-emergence.js";
import { proposeSocietyRoles } from "./society-goal-roles.js";
import type { SpecialistRegistry } from "./specialist-admission.js";
import type { ModelProvider } from "./types.js";

/** The name of a grown specialist's role when no model names it. */
export const DEFAULT_SPECIALIST_ROLE_NAME = "specialist";

const MAX_DESCRIPTION_CHARS = 400;
const MAX_CONTEXT_GOAL_CHARS = 400;

/** The parts of a society run (`SocietyRunResult`) a grown specialist is planned from. */
export interface GrownSpecialistRunView {
  readonly trace: {
    readonly events: readonly {
      readonly kind: string;
      readonly society?: { readonly members: readonly { readonly endpoint: { readonly id: string } }[] };
    }[];
  };
  readonly dispatchedSubtasks: readonly { readonly id: string; readonly objective: string }[];
  readonly subtaskExecution?: readonly { readonly subtaskId: string; readonly state: string }[];
}

/** What the tree knows when it grows a specialist. */
export interface GrownSpecialistInput {
  /** The struggling node's goal. */
  readonly goal: string;
  /** The struggling node's run. */
  readonly runResult: GrownSpecialistRunView;
  /** The node verifier's reason, when it rejected the node's output. */
  readonly verifyReason?: string;
  /** The capability or failure class `decideGrowth` named. */
  readonly capability: string;
  /** The tree's candidate pool. */
  readonly candidates: readonly SocietyCandidate[];
  /** The model that names the role. Absent: the role is called `specialist`. */
  readonly model?: ModelProvider;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** The specialist the tree grows: its role, the helper's goal, and the pool it is bid from. */
export interface GrownSpecialistPlan {
  /** The one role the helper fills. */
  readonly role: SocietyRole;
  /** `model` when a model named the role, `derived` when it is the default `specialist` role. */
  readonly roleSource: "model" | "derived";
  /** Why a model did not name it (roleSource `derived` with a model). */
  readonly roleFallbackReason?: string;
  /** The helper's goal: the unmet part of the node's goal. */
  readonly subGoal: string;
  /** The unmet work, one line each. */
  readonly unmet: readonly string[];
  /** The full pool, candidates the node did not seat first. */
  readonly pool: readonly SocietyCandidate[];
  /** The ids of the candidates the node did not seat. */
  readonly outsiderIds: readonly string[];
}

/** The member ids a society run seated (its `agent.society.formed` event). */
export function seatedMemberIds(runResult: GrownSpecialistRunView | undefined): string[] {
  const formed = runResult?.trace.events.find((event) => event.kind === "agent.society.formed");
  return [...new Set((formed?.society?.members ?? []).map((member) => member.endpoint.id))];
}

function clip(text: string, max: number): string {
  const line = oneLine(text);
  return line.length > max ? `${textStart(line, max - 3)}...` : line;
}

/** The lanes a run left unfinished, and the verifier's finding, as lines. */
function unmetWork(runResult: GrownSpecialistRunView, verifyReason: string | undefined): string[] {
  const objectives = new Map(runResult.dispatchedSubtasks.map((subtask) => [subtask.id, subtask.objective]));
  const lines: string[] = [];
  for (const lane of runResult.subtaskExecution ?? []) {
    if (lane.state === "done") continue;
    const objective = objectives.get(lane.subtaskId);
    if (objective === undefined) continue;
    lines.push(`${lane.subtaskId} (${lane.state}): ${clip(objective, 300)}`);
  }
  if (verifyReason !== undefined && verifyReason.trim().length > 0) {
    lines.push(`the reviewer's finding: ${clip(verifyReason, 300)}`);
  }
  return lines;
}

/**
 * Plan the specialist a struggling node grows. Makes at most one model call (to name the role), and never
 * throws for a model failure; rethrows when `signal` is aborted.
 */
export async function planGrownSpecialist(input: GrownSpecialistInput): Promise<GrownSpecialistPlan> {
  const unmet = unmetWork(input.runResult, input.verifyReason);
  const unmetText = unmet.length > 0 ? unmet.join("; ") : `the goal, which the team did not meet (${input.capability})`;
  let role: SocietyRole = {
    name: DEFAULT_SPECIALIST_ROLE_NAME,
    description: clip(`Covers the work the team left unmet: ${unmetText}`, MAX_DESCRIPTION_CHARS),
    required: true,
  };
  let roleSource: GrownSpecialistPlan["roleSource"] = "derived";
  let roleFallbackReason: string | undefined;
  if (input.model !== undefined) {
    const proposal = await proposeSocietyRoles({
      goal: input.goal,
      provider: input.model,
      minRoles: 1,
      maxRoles: 1,
      context: [
        "A team worked on the goal above and left this part of it unmet:",
        ...unmet.map((line) => `- ${line}`),
        ...(unmet.length === 0 ? [`- ${input.capability}`] : []),
        "Name the ONE specialist role, missing from that team, whose member would complete the unmet part.",
      ].join("\n"),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    if (proposal.ok && proposal.roles[0] !== undefined) {
      role = { ...proposal.roles[0], required: true };
      roleSource = "model";
    } else if (!proposal.ok) {
      roleFallbackReason = proposal.reason;
    }
  }
  const seated = new Set(seatedMemberIds(input.runResult));
  const outsiders = input.candidates.filter((candidate) => !seated.has(candidate.id));
  const insiders = input.candidates.filter((candidate) => seated.has(candidate.id));
  const subGoal = [
    roleSource === "model"
      ? `As the ${role.name} (${role.description}), complete the part of the team's goal that it left unmet: ${unmetText}.`
      : `As the ${role.name}, complete the part of the team's goal that it left unmet: ${unmetText}.`,
    `The team's goal, for context only: ${clip(input.goal, MAX_CONTEXT_GOAL_CHARS)}`,
  ].join(" ");
  return {
    role,
    roleSource,
    ...(roleFallbackReason !== undefined ? { roleFallbackReason } : {}),
    subGoal,
    unmet,
    pool: [...outsiders, ...insiders],
    outsiderIds: outsiders.map((candidate) => candidate.id),
  };
}

/**
 * The admitted, unretired specialists of a registry as standing roles: each record's role and duty, each name
 * once. `runSocietyTree` adds them to every later node's formation as optional roles.
 */
export function admittedSpecialistRoles(registry: SpecialistRegistry): SocietyRole[] {
  const roles: SocietyRole[] = [];
  const seen = new Set<string>();
  for (const entry of registry.list()) {
    if (entry.retirement !== undefined) continue;
    const name = oneLine(entry.record.role);
    const key = name.toLowerCase();
    if (name.length === 0 || seen.has(key)) continue;
    seen.add(key);
    roles.push({ name, description: clip(entry.record.duty, MAX_DESCRIPTION_CHARS), required: false });
  }
  return roles;
}
import { textStart } from "./society-text-cut.js";
