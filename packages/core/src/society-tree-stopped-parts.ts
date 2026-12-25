/**
 * What the person's stop of one member leaves undone, and what a tree may still do about it.
 *
 * The part a member had when it was stopped is the person's decision, not a struggle: no helper team is grown for it, no
 * other member takes it over, and a helper grown for other work is told to leave it alone. It stays undone, the node says
 * so in its `terminationReason`, and it is done only when the person asks again. Parts that member had not started are
 * not what was stopped: they go to the rest of the team ({@link memberForPart}). Which parts were stopped comes from the
 * stop itself, never from the text of an error, and a part that failed before the stop is still a failure.
 */
import type { SocietyRunResult } from "./society-runtime.js";

/** One part of a node's plan that is not done because the person stopped its member. */
export interface SocietyStoppedPart {
  readonly subtaskId: string;
  readonly objective: string;
  /** It was not stopped itself: it never started, because it needs a part that was. */
  readonly waits?: true;
}

/** The stopped parts below and in a node, and whether they are all that keeps the node from having succeeded. */
export interface SocietyStoppedWork {
  readonly parts: readonly SocietyStoppedPart[];
  readonly only: boolean;
}

/**
 * Who does a part that is about to start: its planned member, or, when the person stopped that one, the member with the
 * fewest parts among those that go on (`owners` then keeps the new one). With every member stopped it stays as planned.
 */
export function memberForPart(
  subtaskId: string,
  owners: Map<string, string>,
  members: readonly string[],
  stopped: ReadonlySet<string>,
): string {
  const planned = owners.get(subtaskId) ?? members[0] ?? "unknown";
  if (!stopped.has(planned)) return planned;
  const partsOf = (member: string): number =>
    [...owners.values()].filter((owner) => owner === member).length;
  const [next] = members
    .filter((member) => !stopped.has(member))
    .sort((a, b) => partsOf(a) - partsOf(b));
  if (next === undefined) return planned;
  owners.set(subtaskId, next);
  return next;
}

/**
 * A run's parts that are not done, split into what the person stopped and what failed by itself. A part that never
 * started because it needs a stopped one belongs to the stop: nobody could do it without doing the stopped part.
 */
export function splitUndoneParts(
  run: SocietyRunResult,
  stopped: ReadonlySet<string>,
): { readonly stopped: readonly SocietyStoppedPart[]; readonly open: number } {
  const lanes = run.subtaskExecution ?? [];
  const objectives = new Map(run.dispatchedSubtasks.map(({ id, objective }) => [id, objective]));
  const undone = lanes.filter((lane) => lane.state !== "done");
  const held = new Map<string, SocietyStoppedPart>();
  const hold = (subtaskId: string, waits: boolean): void => {
    const objective = objectives.get(subtaskId) ?? subtaskId;
    held.set(subtaskId, { subtaskId, objective, ...(waits ? { waits } : {}) });
  };
  for (const lane of undone) if (stopped.has(lane.subtaskId)) hold(lane.subtaskId, false);
  for (let before = -1; before !== held.size; ) {
    before = held.size;
    for (const lane of undone) {
      const needsHeld = lane.attempts === 0 && lane.dependsOn.some((id) => held.has(id));
      if (needsHeld && !held.has(lane.subtaskId)) hold(lane.subtaskId, true);
    }
  }
  // A run that ended before it dispatched anything has no lanes: its whole goal is open.
  return { stopped: [...held.values()], open: lanes.length === 0 ? 1 : undone.length - held.size };
}

/** Whether the run has something else to repair: a conflict left open, finished parts not integrated, or an answer not accepted. */
export function hasOtherShortfall(run: SocietyRunResult): boolean {
  return (
    run.terminatedBy !== undefined ||
    (run.workDirectory?.conflicts ?? []).some((conflict) => conflict.resolved !== true) ||
    (run.integration !== undefined &&
      run.integration.outcome !== "integrated" &&
      (run.subtaskExecution ?? []).some((lane) => lane.state === "done")) ||
    (run.completionCheck !== undefined && !run.completionCheck.passed)
  );
}

/** The run as a helper is planned from: without the stopped parts, so neither its role nor its goal names them as work. */
export function withoutStoppedParts(
  run: SocietyRunResult,
  stopped: readonly SocietyStoppedPart[],
): SocietyRunResult {
  if (stopped.length === 0) return run;
  const ids = new Set<unknown>(stopped.map((part) => part.subtaskId));
  return {
    ...run,
    dispatchedSubtasks: run.dispatchedSubtasks.filter((subtask) => !ids.has(subtask.id)),
    ...(run.subtaskExecution !== undefined
      ? { subtaskExecution: run.subtaskExecution.filter((lane) => !ids.has(lane.subtaskId)) }
      : {}),
    redelegatedSubtaskIds: run.redelegatedSubtaskIds.filter((id) => !ids.has(id)),
    trace: {
      ...run.trace,
      events: run.trace.events.filter(
        (event) =>
          event.kind !== "agent.task.delegated" || !ids.has(event.task?.metadata?.["workItemId"]),
      ),
    },
  };
}

const LISTED_PARTS = 5;
const LISTED_CHARS = 100;

function listed(parts: readonly SocietyStoppedPart[]): string {
  const names = parts.slice(0, LISTED_PARTS).map(({ objective, waits }) => {
    const line = objective.replace(/\s+/gu, " ").trim();
    const name = JSON.stringify(
      line.length > LISTED_CHARS ? `${line.slice(0, LISTED_CHARS - 3)}...` : line,
    );
    return waits === true ? `${name} (needs a stopped part)` : name;
  });
  return `${names.join(", ")}${parts.length > names.length ? `, and ${parts.length - names.length} more` : ""}`;
}

/** The start of a `terminationReason` whose only shortfall is what the person stopped. */
export const SOCIETY_STOPPED_BY = "stopped by ";

/** The `terminationReason` clause for stopped parts: who stopped them, and which. */
export function stoppedPartsReason(actor: string, parts: readonly SocietyStoppedPart[]): string {
  return `${SOCIETY_STOPPED_BY}${actor}: ${parts.length} part${parts.length === 1 ? "" : "s"} not done, and not to be done again unless asked: ${listed(parts)}`;
}

/** The sentence a helper's goal carries, so that it leaves the stopped work alone. */
export function stoppedPartsCharterNote(parts: readonly SocietyStoppedPart[]): string {
  return `The user stopped this work, so do not do it, not even as a step of your own part: ${listed(parts)}.`;
}
