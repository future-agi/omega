/**
 * What a society run left undone, by name. A run that stops at its budget or time limit used to say only that it
 * stopped; the reader could not tell which parts of the request the partial answer is missing.
 *
 * The plan log keeps each society's latest result as the tree reports it (`onNodeDiagnostic`: when its members settle,
 * when it ends and when it is canceled), so the parts are known even when the run throws at its deadline. A part is
 * undone when its lane did not end `done`; a named team that never got a plan is one entry, the whole team. A society
 * with a joining step (member copies) that stopped before it is one more entry: its finished parts are kept, not joined.
 * A helper that went on with a society's plan speaks for that society: its result has every part, with the finished
 * answers it was given.
 */
import type { SocietyNodeDiagnosticInput } from "@omega/core";

import { cutForDisplay } from "../display-cut.js";
import { maskEchoedValue } from "../environment-variable-name.js";

/** One part of the request the run did not finish. */
export interface SocietyUnfinishedPart {
  /** The named team that had it (`parallelTeams`), when it was a team's. */
  readonly team?: string;
  /**
   * The part, in the plan's words; `the whole team` when the team never got a plan; `joining its finished parts` when
   * the run stopped before the step that joins them.
   */
  readonly part: string;
  readonly reason: string;
  /**
   * It is not done by anyone until the user asks again: the user stopped its member on the board (`member`), or it
   * never started because it needs such a part (`waits`).
   */
  readonly stopped?: "member" | "waits";
}

/** The finished work of one team, or of the root when `team` is absent. */
export interface SocietyFinishedWork {
  readonly team?: string;
  readonly text: string;
}

export interface SocietyPlanLog {
  /** Said once, as the societies start: the run's named teams, by the goal each team's society runs. */
  readonly expect: (teams: ReadonlyMap<string, string>) => void;
  readonly observe: (input: SocietyNodeDiagnosticInput) => void;
  /**
   * Resolves once every named team and the root have reported, or after `ms`: a canceled run reports in the
   * same moment. At once when no society was started.
   */
  readonly settled: (ms: number) => Promise<void>;
  /** The undone parts, teams in the order they were named. `covered`: societies whose work another one did. */
  readonly unfinished: (covered?: ReadonlySet<string>) => readonly SocietyUnfinishedPart[];
  readonly finished: () => readonly SocietyFinishedWork[];
  /** The user stopped a member of this society at this part: not done, it counts as stopped, not as failed. */
  readonly stopPart: (nodeId: string, subtaskId: string) => void;
  /** The stopped parts, in every society of the run; `unfinished` has them too. */
  readonly stopped: () => readonly SocietyUnfinishedPart[];
}

type RunResult = NonNullable<SocietyNodeDiagnosticInput["runResult"]>;

export const SOCIETY_WHOLE_TEAM = "the whole team";
export const SOCIETY_JOINING_PARTS = "joining its finished parts";
/** The parts the note under an answer names; the result's `unfinished` has every one. */
const NOTED_PARTS = 30;
const PART_CHARS = 160;
const SAID_PARTS = 3;

const oneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();

export function createSocietyPlanLog(): SocietyPlanLog {
  const results = new Map<
    string,
    { readonly root: boolean; readonly run: RunResult | undefined }
  >();
  let teams: ReadonlyMap<string, string> = new Map(),
    started = false;
  let changed: (() => void) | undefined;
  const stops = new Map<string, Set<string>>();
  const complete = (): boolean => results.size >= teams.size + 1;
  const byGoal = (): Map<string, { readonly nodeId: string; readonly run: RunResult }> => {
    const found = new Map<string, { nodeId: string; run: RunResult }>();
    for (const [nodeId, { run }] of results)
      if (run !== undefined && !found.has(run.goal)) found.set(run.goal, { nodeId, run });
    return found;
  };
  const latest = (first: RunResult | undefined): RunResult | undefined => {
    const next = new Map<string, RunResult>();
    for (const { run } of results.values())
      if (run?.continues !== undefined) next.set(run.continues.societyId, run);
    let run = first;
    for (let on = first; on !== undefined; on = next.get(on.societyId)) run = on;
    return run;
  };
  const root = (): RunResult | undefined =>
    latest([...results.values()].find((entry) => entry.root)?.run);
  const stopped = (): SocietyUnfinishedPart[] =>
    [...stops].flatMap(([nodeId, parts]) => {
      const run = results.get(nodeId)?.run;
      const team = run !== undefined ? teams.get(run.goal) : undefined;
      return stoppedOf(run, team, parts).map(({ subtaskId: _, ...part }) => part);
    });
  return {
    stopPart: (nodeId, subtaskId) => {
      stops.set(nodeId, (stops.get(nodeId) ?? new Set()).add(subtaskId));
    },
    stopped,
    expect: (named) => {
      teams = named;
      started = true;
    },
    observe: (input) => {
      const before = results.get(input.nodeId);
      results.set(input.nodeId, {
        root: input.parentId === undefined,
        run: input.runResult ?? before?.run,
      });
      if (complete()) changed?.();
    },
    settled: (ms) => {
      if (!started || complete()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        changed = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    },
    unfinished: (covered = new Set()) => {
      const seen = byGoal();
      const parts: SocietyUnfinishedPart[] = [];
      const joins: SocietyUnfinishedPart[] = [];
      const partsStopped = (run: RunResult | undefined): ReadonlySet<string> | undefined =>
        stops.get([...results].find(([, entry]) => entry.run === run)?.[0] ?? "");
      const add = (run: RunResult | undefined, team: string | undefined): void => {
        const rest = withoutStoppedLanes(run, partsStopped(run));
        if (rest !== undefined || run === undefined) parts.push(...undoneOf(rest, team));
        joins.push(...notJoinedOf(run, team));
      };
      for (const [goal, team] of teams) {
        const found = seen.get(goal);
        if (found !== undefined && covered.has(found.nodeId)) continue;
        add(latest(found?.run), team);
      }
      const own = root();
      if (own !== undefined) add(own, undefined);
      return [...parts, ...stopped(), ...joins];
    },
    finished: () => {
      const seen = byGoal();
      const work = [...teams].map(([goal, team]) => ({ team, run: latest(seen.get(goal)?.run) }));
      return [...work, { team: undefined, run: root() }].flatMap(({ team, run }) => {
        const done = run !== undefined && hasFinishedParts(run);
        const text = run?.mergedArtifact.trim() ?? "";
        return done && text !== "" ? [{ ...(team !== undefined ? { team } : {}), text }] : [];
      });
    },
  };
}

/** A society's stopped parts that are not done, and those that never started because they need one of them. */
function stoppedOf(
  run: RunResult | undefined,
  team: string | undefined,
  parts: ReadonlySet<string>,
): (SocietyUnfinishedPart & { readonly subtaskId: string })[] {
  const undone = (run?.subtaskExecution ?? []).filter((lane) => lane.state !== "done");
  const held = new Map<string, "member" | "waits">();
  for (const lane of undone) if (parts.has(lane.subtaskId)) held.set(lane.subtaskId, "member");
  for (let before = -1; before !== held.size; ) {
    before = held.size;
    for (const lane of undone)
      if (
        lane.attempts === 0 &&
        !held.has(lane.subtaskId) &&
        lane.dependsOn.some((id) => held.has(id))
      )
        held.set(lane.subtaskId, "waits");
  }
  const objectives = new Map(run?.dispatchedSubtasks.map(({ id, objective }) => [id, objective]));
  return [...held].map(([subtaskId, stopped]) => ({
    ...(team !== undefined ? { team } : {}),
    part: oneLine(objectives.get(subtaskId) ?? subtaskId),
    reason: stopped === "member" ? "the user stopped it" : "it needs a part that the user stopped",
    stopped,
    subtaskId,
  }));
}

/** The run without the lanes {@link stoppedOf} names; undefined when none is left. */
function withoutStoppedLanes(
  run: RunResult | undefined,
  parts: ReadonlySet<string> | undefined,
): RunResult | undefined {
  if (run?.subtaskExecution === undefined || parts === undefined) return run;
  const held = new Set(stoppedOf(run, undefined, parts).map((part) => part.subtaskId));
  const left = run.subtaskExecution.filter((lane) => !held.has(lane.subtaskId));
  return left.length === 0 ? undefined : { ...run, subtaskExecution: left };
}

function undoneOf(run: RunResult | undefined, team: string | undefined): SocietyUnfinishedPart[] {
  const owner = team !== undefined ? { team } : {};
  const lanes = run?.subtaskExecution ?? [];
  const undone = lanes.filter((lane) => lane.state !== "done");
  const stopped = run?.terminatedBy;
  const planFailure = run === undefined ? undefined : societyPlanningFailure(run);
  if (team !== undefined && planFailure !== undefined && stopped === undefined) {
    return [{ team, part: SOCIETY_WHOLE_TEAM, reason: planFailure }];
  }
  // The runtime's own fallback lanes are not the request's parts, and a team stopped before its plan has no lanes.
  if (
    run === undefined ||
    lanes.length === 0 ||
    (run.planSubstituted === true && undone.length === lanes.length)
  ) {
    if (team === undefined) return [];
    return [
      {
        team,
        part: SOCIETY_WHOLE_TEAM,
        reason: stopped !== undefined ? `not started: ${oneLine(stopped)}` : "not started",
      },
    ];
  }
  if (run.planSubstituted === true)
    return undone.length === 0
      ? []
      : [{ ...owner, part: "part of its work", reason: "it had no plan" }];
  const objectives = new Map(
    run.dispatchedSubtasks.map((subtask) => [subtask.id, subtask.objective]),
  );
  return undone.map((lane) => ({
    ...owner,
    part: oneLine(objectives.get(lane.subtaskId) ?? lane.subtaskId),
    reason:
      lane.state === "pending"
        ? "not started"
        : lane.state === "claimed" || lane.state === "running"
          ? "stopped while it ran"
          : cutForDisplay(maskEchoedValue(oneLine(lane.failReason ?? lane.state)), 200),
  }));
}

/** Its own, or those it was given when it went on from another run. */
const hasFinishedParts = (run: RunResult): boolean =>
  run.continues !== undefined || (run.subtaskExecution ?? []).some((lane) => lane.state === "done");

/** The joining step the run stopped before, for a society with finished parts to join. */
function notJoinedOf(
  run: RunResult | undefined,
  team: string | undefined,
): SocietyUnfinishedPart[] {
  if (run?.integration?.outcome !== "not-run") return [];
  if (!hasFinishedParts(run)) return [];
  const reason = cutForDisplay(maskEchoedValue(oneLine(run.integration.reason ?? "not run")), 200);
  return [{ ...(team !== undefined ? { team } : {}), part: SOCIETY_JOINING_PARTS, reason }];
}

/**
 * The note under a partial answer: each undone part by name, grouped by team, the first {@link NOTED_PARTS} of them,
 * then the teams whose finished parts were not joined, with the reason. Undefined when nothing is known to be undone.
 */
export function societyUnfinishedNote(
  unfinished: readonly SocietyUnfinishedPart[],
): string | undefined {
  const isJoin = (part: SocietyUnfinishedPart): boolean => part.part === SOCIETY_JOINING_PARTS;
  const parts = unfinished.filter((part) => !isJoin(part) && part.stopped === undefined);
  const notes = [
    partsNote(parts, "Not done"),
    societyStoppedNote(unfinished),
    joinsNote(unfinished.filter(isJoin)),
  ];
  const said = notes.filter((note) => note !== undefined);
  return said.length > 0 ? said.join("\n\n") : undefined;
}

/** One line for stderr: how many parts were not done, and the first {@link SAID_PARTS} with the reason. */
export function societyUnfinishedLine(
  unfinished: readonly SocietyUnfinishedPart[],
): string | undefined {
  const parts = unfinished.filter((part) => part.part !== SOCIETY_JOINING_PARTS);
  if (parts.length === 0) return undefined;
  const said = parts.slice(0, SAID_PARTS).map(({ team, part, reason }) => {
    const owner = team !== undefined ? `${cutForDisplay(oneLine(team), 80)}: ` : "";
    return `${owner}${cutForDisplay(part, 80)} (${reason})`;
  });
  const more = parts.length > SAID_PARTS ? `; and ${parts.length - SAID_PARTS} more` : "";
  return `${parts.length} part${parts.length === 1 ? " was" : "s were"} not done: ${said.join("; ")}${more}.`;
}

/** The parts the user stopped, by name, those that need one of them, and how to get them done after all. */
export function societyStoppedNote(parts: readonly SocietyUnfinishedPart[]): string | undefined {
  const stopped = parts.filter((part) => part.stopped === "member");
  if (stopped.length === 0) return undefined;
  const waits = parts.filter((part) => part.stopped === "waits");
  const notes = [
    partsNote(stopped, "Stopped by you, so not done"),
    partsNote(waits, "Not done either, as it needs what you stopped"),
    "Omega tries this again only when you ask.",
  ];
  return notes.filter((note) => note !== undefined).join("\n");
}

/** What a model that goes on from the team's work is told: the stopped parts are not its work. */
export function societyStoppedInstruction(
  parts: readonly SocietyUnfinishedPart[],
): string | undefined {
  const stopped = parts.filter((part) => part.stopped !== undefined);
  if (stopped.length === 0) return undefined;
  const names = stopped.map((part) => `- ${cutForDisplay(part.part, PART_CHARS)} (${part.reason})`);
  return `The user stopped work while the team ran, so these parts are not done:\n${names.join("\n")}\nDo not do them, also not in part, and do not say that they are done. The user asks again when they are wanted.`;
}

function joinsNote(joins: readonly SocietyUnfinishedPart[]): string | undefined {
  const first = joins[0];
  if (first === undefined) return undefined;
  const why = `the parts are as each member wrote them (${first.reason}).`;
  if (joins.length === 1 && first.team === undefined)
    return `Finished, but not joined into one answer: ${why}`;
  const names = joins
    .slice(0, NOTED_PARTS)
    .map((join) =>
      join.team !== undefined ? cutForDisplay(oneLine(join.team), 80) : "the request's own parts",
    );
  const more = joins.length > NOTED_PARTS ? `, and ${joins.length - NOTED_PARTS} more` : "";
  return `Finished, but not joined into one answer for ${names.join(", ")}${more}: ${why}`;
}

function partsNote(parts: readonly SocietyUnfinishedPart[], title: string): string | undefined {
  if (parts.length === 0) return undefined;
  const groups = new Map<string | undefined, SocietyUnfinishedPart[]>();
  for (const part of parts.slice(0, NOTED_PARTS))
    groups.set(part.team, [...(groups.get(part.team) ?? []), part]);
  const lines = [...groups].map(([team, own]) => {
    const names = own.map((part) =>
      part.part === SOCIETY_WHOLE_TEAM ? part.part : `"${cutForDisplay(part.part, PART_CHARS)}"`,
    );
    return `- ${team !== undefined ? `${cutForDisplay(oneLine(team), 80)}: ` : ""}${names.join("; ")}`;
  });
  const more = parts.length - NOTED_PARTS;
  if (more > 0) lines.push(`- and ${more} more`);
  return `${title} (${parts.length} part${parts.length === 1 ? "" : "s"}):\n${lines.join("\n")}`;
}

/**
 * Why a society has no plan of its own when its planning call failed, else undefined: a provider's error text, so it is
 * masked as any caught error is where a command prints it, and only then shortened.
 */
export function societyPlanningFailure(run: RunResult): string | undefined {
  if (run.planSubstituted !== true || run.planningFailure === undefined) return undefined;
  return cutForDisplay(maskEchoedValue(oneLine(run.planningFailure)), 300);
}
