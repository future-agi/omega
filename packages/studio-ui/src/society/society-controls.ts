// What a person stopped for a while in a society, read from its events: one concern, pure. Pause, Resume and Stop act on a
// member's work in one team (its society or a sub-society), named by a task it had there; its work in another team goes on.
// The board keeps one row for each member, with its latest task, so which team is paused has to be told from here.

import type { StudioSocietyFrame } from "@omega/studio-protocol/client";

/** A member's work in one team. */
export interface MemberTeam {
  readonly nodeId: string;
  /** A task it had there: the id the run's controls take. */
  readonly taskId: string;
  readonly paused: boolean;
  readonly stopped: boolean;
}

export interface SocietyControlState {
  /** Nobody starts a new task until the swarm is released. */
  readonly held: boolean;
  /** Each member's teams, the one with its latest task first. */
  readonly teams: ReadonlyMap<string, readonly MemberTeam[]>;
}

interface MutableState {
  held: boolean;
  readonly teams: Map<string, readonly MemberTeam[]>;
}

/** The state after the first `position` frames, of the society the last of them is from: several can run at once in one run. */
export function societyControls(
  frames: readonly StudioSocietyFrame[],
  position: number,
): SocietyControlState {
  const societies = new Map<string, MutableState>();
  let last: MutableState = { held: false, teams: new Map() };
  for (const frame of frames.slice(0, position)) {
    last = societies.get(frame.society) ?? { held: false, teams: new Map() };
    societies.set(frame.society, last);
    if (frame.type === "event") apply(last, frame);
  }
  return last;
}

function apply(
  state: MutableState,
  frame: Extract<StudioSocietyFrame, { readonly type: "event" }>,
): void {
  const { memberId, taskId, action } = frame.metadata ?? {};
  const control = frame.kind === "agent.control" ? action : undefined;
  if (control === "held" || control === "released") state.held = control === "held";
  if (typeof memberId !== "string" || typeof taskId !== "string") return;
  const known = state.teams.get(memberId) ?? [];
  const before = known.find((team) => team.nodeId === frame.nodeId);
  const given = frame.kind === "agent.task.delegated";
  if (before === undefined && !given && control === undefined) return;
  const ends = control === "stopped" || control === "stopping";
  const team: MemberTeam = {
    nodeId: frame.nodeId,
    taskId,
    paused: control === "paused" || (control !== "resumed" && !ends && before?.paused === true),
    stopped: ends || before?.stopped === true,
  };
  // A new task brings its team to the front; a control or a finished task leaves the order as it is.
  state.teams.set(
    memberId,
    given || before === undefined
      ? [team, ...known.filter((item) => item !== before)]
      : known.map((item) => (item === before ? team : item)),
  );
}
