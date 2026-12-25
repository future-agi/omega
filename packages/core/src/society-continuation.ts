/**
 * Going on with a society run that ended with parts open.
 *
 * The next run keeps the plan and the answers of the finished parts, and gives out only the others: a part that failed
 * runs again as it was written, one that was never started runs for the first time, and a part that joins them gets the
 * finished answers like any other. No finished part is paid for twice, and no planning call is made.
 *
 * A part that cannot be done as it was written is planned again, that part alone: its answer was not accepted, its change
 * to the work directory was not merged, its model refused the request itself, or it failed in the run that already went on
 * from another one. A plan its host fixed is never planned again.
 */
import type { SocietyChildHandoff } from "./society-child-handoff.js";
import type { SocietyRole } from "./society-emergence.js";
import type { SocietyPlannedOwner } from "./society-goal-planner.js";
import type { OrderedSubtask } from "./tb-task-decomposition.js";

/** The `runSociety` option a tree gives a run that goes on from another one. */
export const SOCIETY_CONTINUATION: unique symbol = Symbol("omega.societyContinuation");

interface FinishedPart {
  readonly assignee: string;
  readonly artifact: string;
}

/** An answer to a part that is open again. It is dropped once every part in `by` is done. */
interface EarlierAnswer extends FinishedPart {
  readonly reason: string;
  readonly by: readonly string[];
}

export interface SocietyContinuation {
  /** The run it goes on from. */
  readonly societyId: string;
  /** What the first of these runs was asked. */
  readonly goal: string;
  readonly plan: readonly OrderedSubtask[];
  readonly finished: ReadonlyMap<string, FinishedPart>;
  /** The parts to plan again, each with the reason. */
  readonly replan: ReadonlyMap<string, string>;
  readonly owners: ReadonlyMap<string, string>;
  /** By part, the answers to those open again: paid for, so they stay in the text until a later one replaces them. */
  readonly earlier: ReadonlyMap<string, EarlierAnswer>;
  readonly roles: readonly SocietyRole[];
  readonly childHandoffs?: readonly SocietyChildHandoff[];
}

/** A part when its run ended, as the progress ledger has it. */
export interface SocietyPartOutcome {
  readonly assignee: string;
  readonly state: string;
  readonly attempts: number;
  readonly artifact?: string;
  readonly failReason?: string;
}

/**
 * A request the model itself refused: sending the same part again gives the same answer. A failed part keeps only the
 * text of its error, so the status is read as `modelProviderHttpError` writes it.
 */
const REFUSED_REQUEST =
  /\bModel provider .{1,200}? failed: (?:400|413|422)\b|context[ _](?:length|window)|(?:prompt|input|request) is too (?:long|large)/iu;

const continuations = new WeakMap<object, SocietyContinuation>();

/** Keep what a run that ended with parts open needs to be gone on with. */
export function keepSocietyContinuation(
  result: object,
  run: Pick<SocietyContinuation, "societyId" | "goal" | "roles" | "childHandoffs"> & {
    readonly subtasks: readonly OrderedSubtask[];
    readonly parts: ReadonlyMap<string, SocietyPartOutcome>;
    /** Parts that ended done and still count as open, each with the reason. */
    readonly notAccepted: ReadonlyMap<string, string>;
    /** The host chose the plan: its parts only ever run as they are written. */
    readonly fixedPlan: boolean;
    /** Whether an artifact is the runtime's own note of a failure, and no answer. */
    readonly isFailure: (artifact: string) => boolean;
    /** The run this one went on from, and the earlier answers it was given. */
    readonly from: SocietyContinuation | undefined;
    readonly earlier: SocietyContinuation["earlier"] | undefined;
  },
): void {
  const { subtasks, parts, notAccepted, fixedPlan, isFailure, from, earlier: given, ...rest } = run;
  const own = new Map(subtasks.map((part) => [part.id, part]));
  const plan = [
    ...(from?.plan ?? []).filter((part) => !own.has(part.id) && parts.has(part.id)),
    ...subtasks,
  ];
  const finished = new Map<string, FinishedPart>();
  // A part that built on an answer which was not accepted is open too. Dependencies come first in a plan's waves, not in
  // its list, so this repeats until nothing changes.
  for (let before = -1; before !== finished.size; ) {
    before = finished.size;
    for (const { id, dependsOn } of plan) {
      const part = parts.get(id);
      if (finished.has(id) || notAccepted.has(id)) continue;
      if (part?.state !== "done" || part.artifact === undefined) continue;
      if (dependsOn.every((dep) => finished.has(dep)))
        finished.set(id, { assignee: part.assignee, artifact: part.artifact });
    }
  }
  if (finished.size === 0 || finished.size === plan.length) return;
  const replan = new Map<string, string>();
  for (const { id } of fixedPlan ? [] : subtasks) {
    const part = parts.get(id);
    if (part === undefined || part.attempts === 0 || finished.has(id)) continue;
    const refusal = notAccepted.get(id);
    if (refusal !== undefined) replan.set(id, refusal);
    if (part.state === "done") continue;
    const reason = part.failReason ?? part.artifact ?? "";
    const ranAsWritten = from?.plan.some((earlier) => earlier.id === id) === true;
    if (part.state === "degraded" || ranAsWritten || REFUSED_REQUEST.test(reason))
      replan.set(id, reason);
  }
  // A part between two of these is planned again with them: the new parts build on what the old ones built on, so it
  // would wait for them and they for it.
  const above = new Map<string, string[]>();
  for (const { id, dependsOn } of plan)
    for (const dep of dependsOn) {
      const users = above.get(dep);
      if (users === undefined) above.set(dep, [id]);
      else users.push(id);
    }
  const below = new Map(plan.map(({ id, dependsOn }) => [id, dependsOn]));
  const builtOn = reached(replan.keys(), below);
  for (const id of reached(replan.keys(), above))
    if (builtOn.has(id) && !replan.has(id))
      replan.set(id, "it builds on a part that is planned again");
  const earlier = new Map(unreplaced(given, parts));
  for (const { id } of subtasks) {
    const { state, assignee, artifact, failReason } = parts.get(id) ?? {};
    if (finished.has(id) || (state !== "done" && state !== "degraded")) continue;
    if (assignee === undefined || artifact === undefined || isFailure(artifact)) continue;
    const reason =
      notAccepted.get(id) ??
      (state === "done"
        ? "it builds on a part that is still open"
        : (failReason ?? "not accepted"));
    earlier.set(id, { assignee, artifact, reason, by: [id] });
  }
  continuations.set(result, {
    ...rest,
    earlier,
    goal: from?.goal ?? rest.goal,
    plan,
    finished,
    replan,
    owners: new Map([...parts].map(([id, part]) => [id, part.assignee])),
  });
}

/** Every part that can be reached from `starts`, one step or more away. */
function reached(
  starts: Iterable<string>,
  next: ReadonlyMap<string, readonly string[]>,
): ReadonlySet<string> {
  const seen = new Set<string>();
  const todo = [...starts];
  for (let id = todo.pop(); id !== undefined; id = todo.pop())
    for (const one of next.get(id) ?? []) {
      if (seen.has(one)) continue;
      seen.add(one);
      todo.push(one);
    }
  return seen;
}

const unreplaced = (
  earlier: SocietyContinuation["earlier"] | undefined,
  parts: ReadonlyMap<string, SocietyPartOutcome>,
): readonly (readonly [string, EarlierAnswer])[] =>
  [...(earlier ?? [])].filter(([, { by }]) => !by.every((id) => parts.get(id)?.state === "done"));

/** The earlier answers no later one replaced, each saying what it is. */
export function earlierAnswers(
  earlier: SocietyContinuation["earlier"] | undefined,
  parts: ReadonlyMap<string, SocietyPartOutcome>,
): readonly FinishedPart[] {
  return unreplaced(earlier, parts).map(([id, { assignee, artifact, reason }]) => ({
    assignee,
    artifact: `${artifact}\n(An earlier answer to ${id}, kept because no later one was finished: ${line(reason, 200)})`,
  }));
}

/** How to go on from a run: undefined when it finished all of its plan or none of it. */
export function societyContinuationOf(result: object): SocietyContinuation | undefined {
  return continuations.get(result);
}

/** The same, without the parts in `left`: the person stopped them, so the run that goes on neither has nor plans them. */
export function continuationWithout(
  from: SocietyContinuation | undefined,
  left: ReadonlySet<string>,
): SocietyContinuation | undefined {
  if (from === undefined || left.size === 0) return from;
  const kept = <Value>(map: ReadonlyMap<string, Value>): ReadonlyMap<string, Value> =>
    new Map([...map].filter(([id]) => !left.has(id)));
  return {
    ...from,
    plan: from.plan.filter(({ id }) => !left.has(id)),
    replan: kept(from.replan),
    owners: kept(from.owners),
    earlier: kept(from.earlier),
  };
}

/** The goal of the run that goes on, which its members and whoever watches read. */
export function continuationGoal(from: SocietyContinuation): string {
  const open = from.plan.length - from.finished.size;
  return `Finish the ${open} of ${from.plan.length} parts that are still open; the other ${from.finished.size} are done and their answers are kept. The goal: ${from.goal}`;
}

const line = (text: string, max: number): string => {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length <= max ? flat : `${textStart(flat, max - 3)}...`;
};

/** What the planner is asked: other parts for those that could not be done, and nothing else. */
export function replanGoal(from: SocietyContinuation): string {
  const parts = from.plan
    .filter((part) => from.replan.has(part.id))
    .map(
      (part) =>
        `- ${line(part.objective, 600)} (what went wrong: ${line(from.replan.get(part.id)!, 200)})`,
    );
  return [
    "plan ONLY the parts listed here again. Members could not do them as they are written, so split or word them differently:",
    ...parts,
    `They belong to this goal, given for context: ${line(from.goal, 1_000)}`,
    "Every other part of it is done or still assigned: plan none of them, and no part that joins them.",
  ].join("\n");
}

/** The finished parts, as the plan has them. */
export function finishedParts(from: SocietyContinuation | undefined): readonly OrderedSubtask[] {
  return from?.plan.filter((part) => from.finished.has(part.id)) ?? [];
}

const words = (text: string): string => text.replace(/\s+/gu, " ").trim().toLowerCase();

/** The parts the run gives out: those still open, and in place of the ones planned again their new parts. */
export function continuedParts(
  from: SocietyContinuation,
  answered: readonly OrderedSubtask[] | undefined,
  owners: Map<string, SocietyPlannedOwner>,
): Pick<SocietyContinuation, "earlier"> & {
  readonly subtasks: readonly OrderedSubtask[];
  readonly renamed: ReadonlyMap<string, string>;
} {
  // A planner may answer with the whole plan: a part it repeats that needed no new plan stays the part it is.
  const kept = new Map(
    from.plan.flatMap((part) =>
      from.replan.has(part.id) ? [] : [[words(part.objective), part.id]],
    ),
  );
  const repeats = new Map<string, string>();
  for (const part of answered ?? []) {
    const id = kept.get(words(part.objective));
    if (id !== undefined) repeats.set(part.id, id);
  }
  const news = answered?.filter((part) => !repeats.has(part.id)) ?? [];
  const planned = news.length > 0 ? news : undefined;
  const replan = planned === undefined ? new Map<string, string>() : from.replan;
  const taken = new Set(from.plan.map((part) => part.id));
  const renamed = new Map<string, string>();
  const plannedOwners = new Map(owners);
  owners.clear();
  for (const { id } of planned ?? []) {
    let name = `again-${id}`;
    while (taken.has(name)) name = `again-${name}`;
    taken.add(name);
    renamed.set(id, name);
    const owner = plannedOwners.get(id);
    if (owner !== undefined) owners.set(name, owner);
  }
  const replaced = from.plan.filter((part) => replan.has(part.id));
  const needed = [...new Set(replaced.flatMap((part) => part.dependsOn))].filter(
    (id) => !replan.has(id),
  );
  // A repeated part that is still open may itself wait for the new parts, so only a finished one is built on.
  const dependency = (id: string): string | undefined => {
    const repeated = repeats.get(id);
    return repeated === undefined || from.finished.has(repeated)
      ? (repeated ?? renamed.get(id))
      : undefined;
  };
  const fresh = (planned ?? []).map((part) => ({
    ...part,
    id: renamed.get(part.id)!,
    dependsOn: [...new Set([...needed, ...part.dependsOn.flatMap((id) => dependency(id) ?? [])])],
  }));
  const open = from.plan.filter((part) => !from.finished.has(part.id) && !replan.has(part.id));
  for (const part of open) {
    const owner = from.owners.get(part.id);
    if (owner !== undefined) owners.set(part.id, { owner, objective: part.objective });
  }
  return {
    subtasks: [
      ...open.map((part) =>
        part.dependsOn.some((id) => replan.has(id))
          ? {
              ...part,
              dependsOn: [
                ...part.dependsOn.filter((id) => !replan.has(id)),
                ...fresh.map(({ id }) => id),
              ],
            }
          : part,
      ),
      ...fresh,
    ],
    renamed,
    earlier: new Map(
      [...from.earlier].map(([id, answer]) => [
        id,
        {
          ...answer,
          by: answer.by.flatMap((part) => (replan.has(part) ? fresh.map((one) => one.id) : [part])),
        },
      ]),
    ),
  };
}

/** The parts as they are dispatched: an answer that is already there is nothing to wait for. */
export function withoutFinishedDependencies(
  from: SocietyContinuation,
  subtasks: readonly OrderedSubtask[],
): readonly OrderedSubtask[] {
  return subtasks.map((part) => ({
    ...part,
    dependsOn: part.dependsOn.filter((id) => !from.finished.has(id)),
  }));
}

/** The dispatched parts with the finished answers they build on named again, in the plan's order. */
export function withFinishedDependencies(
  from: SocietyContinuation,
  subtasks: readonly OrderedSubtask[],
  whole: readonly OrderedSubtask[],
): readonly OrderedSubtask[] {
  const planned = new Map(whole.map((part) => [part.id, part.dependsOn]));
  return subtasks.map((part) => {
    const kept = (planned.get(part.id) ?? []).filter(
      (id) => from.finished.has(id) || part.dependsOn.includes(id),
    );
    return { ...part, dependsOn: [...new Set([...kept, ...part.dependsOn])] };
  });
}
import { textStart } from "./society-text-cut.js";
