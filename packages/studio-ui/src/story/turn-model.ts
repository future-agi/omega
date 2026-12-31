// A conversation as a list of turns: one concern, pure (STUDIO-10X §6.4, §6.4.1). A turn is one input and everything
// that ran because of it. A run started from its agent begins a turn; a run forked or replayed from another run of the
// conversation (Retry this step, a fork) is a VERSION of that run's turn, never a turn of its own. Versions are
// numbered in the order they were made ("Branch 2 of 3"), each with one name: "Original", "Fork: topic changed at Input" or
// "Replay after step 3" (versionName).
//
// A message of a chat records where it stands (`chat`: its turn, and the reply it follows). Messages that follow the same reply are versions
// of one turn, as Chat counts them: a message edited or answered again is a branch, never a turn of its own.
//
// The story never shows a history that did not happen. A chat's story is the way to one run: each turn as the later one continued it, by
// `chat.after`. For any other run, which version a later turn continued is read from time: the newest version of the turn
// made before the later turn's first run. So when the version shown was made after the next turn was asked, the next
// turn is on another branch, and the story stops with a note that says so instead of stacking it under this version.

import { runVersionName, type ForkEdit } from "../fork/fork-name.js";

/** One run of the conversation, as far as turns need it. */
export interface ConversationRun {
  readonly id: string;
  /** When it was made (ms); NaN while unknown (a run just started, not read yet). */
  readonly createdMs: number;
  /** The run it was forked or replayed from, when it was. */
  readonly parentRunId?: string | undefined;
  readonly relation?: "fork" | "replay" | "copy" | undefined;
  /** The steps (by node id) a fork edited, when the run's record says. */
  readonly editedNodeIds?: readonly string[] | undefined;
  /** The step it started from, as the strip numbers it: 0 or null for the start; undefined when the run is unread. */
  readonly parentStep?: number | null | undefined;
  /** What a fork's edit changed (key and new value), when the page read both runs. */
  readonly edits?: readonly ForkEdit[] | undefined;
  /** A fork whose edit changed nothing (its state at its step is the parent's). */
  readonly unchanged?: boolean | undefined;
  /** Where a message of a chat stands; undefined for any other run, and while it is unread on a server that does not list it. */
  readonly chat?: ChatPlace | undefined;
}

/** A message's turn, and the run whose reply it follows (null: it opened the chat). A message answered again keeps both; an edited one is a new turn there. */
export interface ChatPlace {
  readonly turn: string;
  readonly after: string | null;
}

export interface TurnVersion {
  readonly runId: string;
  /** 1 for the turn's first run, then in the order versions were made. */
  readonly number: number;
  readonly createdMs: number;
  /** How it came to be: as written (the turn's first run), a fork or replay of an earlier version, or in a chat the message edited or answered again. */
  readonly relation: "as-written" | "fork" | "replay" | "edit" | "retry";
  /** The version it was forked or replayed from. */
  readonly parentNumber: number | undefined;
  /** The nodes a fork edited (empty when it edited none); undefined when the run is unread. */
  readonly editedNodeIds?: readonly string[] | undefined;
  /** The step a fork or replay started from (0 or null: the start); undefined when the run is unread. */
  readonly fromStep?: number | null | undefined;
  /** What a fork's edit changed, when known. */
  readonly edits?: readonly ForkEdit[] | undefined;
  /** A fork whose edit changed nothing. */
  readonly unchanged?: boolean | undefined;
}

export interface Turn {
  /** 1 for the conversation's first turn. */
  readonly number: number;
  readonly versions: readonly TurnVersion[];
  /** In a chat: the run whose reply it follows (null: it opened the chat). Absent when that is only known from time. */
  readonly after?: string | null | undefined;
  /** In a chat: the place of its newest version among the conversation's runs, in the order they were made. */
  readonly newest?: number | undefined;
}

/** The turns of a conversation, from its runs in the order they were made (runs not read yet keep their place). */
export function turnsOf(runs: readonly ConversationRun[]): Turn[] {
  const ordered = [...runs].map((run, index) => ({ run, index }))
    .sort((a, b) => order(a.run.createdMs, b.run.createdMs) || a.index - b.index).map((item) => item.run);
  const turnOf = new Map<string, number>(), placeOf = new Map(ordered.map((run, index) => [run.id, index]));
  /** The turn of the messages that follow one reply. */
  const following = new Map<string | null, number>();
  const groups: Array<{ number: number; runs: ConversationRun[] }> = [];
  for (const run of ordered) {
    const parentTurn = (run.parentRunId !== undefined && run.relation !== "copy" ? turnOf.get(run.parentRunId) : undefined)
      ?? (run.chat === undefined ? undefined : following.get(run.chat.after));
    if (parentTurn !== undefined) {
      groups[parentTurn - 1]!.runs.push(run);
      turnOf.set(run.id, parentTurn);
      continue;
    }
    groups.push({ number: groups.length + 1, runs: [run] });
    turnOf.set(run.id, groups.length);
    if (run.chat !== undefined) following.set(run.chat.after, groups.length);
  }
  return groups.map((group) => {
    const numbers = new Map(group.runs.map((run, index) => [run.id, index + 1]));
    const chat = group.runs.find((run) => run.chat !== undefined)?.chat;
    return {
      number: group.number, ...(chat === undefined ? {} : { after: chat.after, newest: placeOf.get(group.runs.at(-1)!.id)! }),
      versions: group.runs.map((run, index) => ({
        runId: run.id,
        number: index + 1,
        createdMs: run.createdMs,
        ...cameFrom(group.runs, index, numbers),
        ...(run.editedNodeIds === undefined ? {} : { editedNodeIds: run.editedNodeIds }),
        ...(run.parentStep === undefined ? {} : { fromStep: run.parentStep }),
        ...(run.edits === undefined || run.edits.length === 0 ? {} : { edits: run.edits }),
        ...(run.unchanged === true && index > 0 && run.relation === "fork" ? { unchanged: true } : {})
      }) satisfies TurnVersion)
    };
  });
}

/** How the version at `index` of a turn came to be, and the version it came from. */
function cameFrom(runs: readonly ConversationRun[], index: number, numbers: ReadonlyMap<string, number>): Pick<TurnVersion, "relation" | "parentNumber"> {
  const run = runs[index]!;
  if (index === 0) return { relation: "as-written", parentNumber: undefined };
  if (run.parentRunId !== undefined) return { relation: run.relation === "fork" ? "fork" : "replay", parentNumber: numbers.get(run.parentRunId) };
  const asked = run.chat === undefined ? -1 : runs.findIndex((other) => other.chat?.turn === run.chat!.turn);
  return asked >= 0 && asked < index ? { relation: "retry", parentNumber: asked + 1 } : { relation: "edit", parentNumber: 1 };
}

/** NaN (not read yet) sorts last; otherwise by time. */
function order(a: number, b: number): number {
  if (Number.isNaN(a) && Number.isNaN(b)) return 0;
  if (Number.isNaN(a)) return 1;
  if (Number.isNaN(b)) return -1;
  return a - b;
}

/** "Branch 2 of 3": where a version stands among its turn's versions. */
export function branchWord(number: number, count: number): string {
  return `Branch ${number} of ${count}`;
}

/**
 * The one name a version goes by, wherever it is shown (fork-name.ts, the comparison's too): "Original" for the turn as
 * asked, "Fork: next changed at Route" for a fork by what its edit changed (else "Fork: edited at Route"), "Replay after step 3"
 * (or "from the start") for a replay.
 */
export function versionName(version: Pick<TurnVersion, "relation" | "editedNodeIds" | "fromStep" | "edits"> & Partial<Pick<TurnVersion, "parentNumber" | "unchanged">>
  & { readonly stepName?: ((id: string) => string) | undefined }): string {
  return runVersionName(version);
}

/** The turn a run belongs to, and its version there. */
export function findVersion(turns: readonly Turn[], runId: string | undefined): { readonly turn: Turn; readonly version: TurnVersion } | undefined {
  if (runId === undefined) return undefined;
  for (const turn of turns) {
    const version = turn.versions.find((item) => item.runId === runId);
    if (version !== undefined) return { turn, version };
  }
  return undefined;
}

/** The note that ends the story when the next turn continued another version than the one shown. */
export interface BranchNote {
  /** The turn on the other branch. */
  readonly turnNumber: number;
  readonly firstRunId: string;
  /** The version of the turn above it that it continued. */
  readonly continued: TurnVersion;
  /** In a chat the version shown can be continued all the same: a message follows the reply that it is sent after. */
  readonly inChat?: true | undefined;
}

export interface StoryPlan {
  readonly shown: ReadonlyArray<{ readonly turn: Turn; readonly version: TurnVersion }>;
  readonly branch: BranchNote | undefined;
}

/**
 * Which version of each turn the story shows, and where it stops. `chosen` holds a version picked for a turn (the
 * versions switcher, or the run in the URL); every other turn shows the version later turns continued, or its newest.
 */
export function storyPlan(turns: readonly Turn[], chosen: ReadonlyMap<number, string>): StoryPlan {
  if (turns.some((turn) => turn.after !== undefined)) return chatPlan(turns, chosen);
  const shown: Array<{ turn: Turn; version: TurnVersion }> = [];
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index]!;
    const next = turns[index + 1];
    const nextAsked = next?.versions[0]?.createdMs;
    const picked = turn.versions.find((version) => version.runId === chosen.get(turn.number));
    const version = picked ?? continuedVersion(turn, nextAsked) ?? turn.versions.at(-1)!;
    shown.push({ turn, version });
    if (next === undefined || nextAsked === undefined || Number.isNaN(nextAsked) || Number.isNaN(version.createdMs)) continue;
    if (version.createdMs > nextAsked) {
      const continued = continuedVersion(turn, nextAsked) ?? turn.versions[0]!;
      return { shown, branch: { turnNumber: next.number, firstRunId: next.versions[0]!.runId, continued } };
    }
  }
  return { shown, branch: undefined };
}

/** What the turns need of a run where its times are not known: a list of runs in the order they were made. */
type ListedRun = Pick<ConversationRun, "id" | "parentRunId" | "relation" | "chat">;
export function listedTurns(runs: readonly ListedRun[]): Turn[] {
  return turnsOf(runs.map(({ id, parentRunId, relation, chat }) => ({ id, createdMs: Number.NaN, parentRunId, relation, chat })));
}

/** The newest run of a conversation: a chat's own, however old the turn is that it answers again; else the last turn's newest version. */
export function newestRunOf(turns: readonly Turn[]): string | undefined {
  const last = turns.at(-1), chat = turns.filter((turn) => turn.newest !== undefined);
  const turn = chat.length === 0 || last?.newest === undefined ? last : chat.reduce((newest, each) => each.newest! > newest.newest! ? each : newest);
  return turn?.versions.at(-1)?.runId;
}

/** The story of a chat: the way to the run picked (else the newest one), and on from it as long as a turn continued it. */
function chatPlan(turns: readonly Turn[], chosen: ReadonlyMap<number, string>): StoryPlan {
  const places = new Map(turns.flatMap((turn, index) => turn.versions.map((version) => [version.runId, { turn, version, index }] as const)));
  /** The version that a turn continued: as its message records it, else by time. */
  const continuedBy = (turn: Turn, index: number) => {
    if (turn.after !== undefined) return turn.after === null ? undefined : places.get(turn.after);
    const asked = turn.versions[0]?.createdMs, before = turns.slice(0, index);
    const made = before.flatMap((each) => { const version = continuedVersion(each, asked); return version === undefined ? [] : [version]; }).sort((a, b) => a.createdMs - b.createdMs).at(-1);
    const runId = made?.runId ?? before.at(-1)?.versions.at(-1)?.runId;
    return runId === undefined ? undefined : places.get(runId);
  };
  const picked = turns.flatMap((turn) => chosen.get(turn.number) ?? []).filter((runId) => places.has(runId)).at(-1) ?? newestRunOf(turns);
  const target = picked === undefined ? undefined : places.get(picked);
  if (target === undefined) return { shown: [], branch: undefined };
  const shown = [target];
  // A turn only continues an earlier one, so the way up ends.
  for (let at = continuedBy(target.turn, target.index); at !== undefined && at.index < shown[0]!.index; at = continuedBy(at.turn, at.index)) shown.unshift(at);
  for (;;) {
    const at = shown.at(-1)!, later = turns.slice(at.index + 1).map((turn, index) => ({ turn, index: at.index + 1 + index }));
    const on = later.filter(({ turn, index }) => continuedBy(turn, index)?.version.runId === at.version.runId);
    if (on.length === 0) {
      const other = later.map((next) => ({ next, from: continuedBy(next.turn, next.index) })).find(({ from }) => from?.turn === at.turn);
      return { shown: shown.map(({ turn, version }) => ({ turn, version })), branch: other === undefined ? undefined
        : { turnNumber: other.next.turn.number, firstRunId: other.next.turn.versions[0]!.runId, continued: other.from!.version, inChat: true } };
    }
    // Only one turn follows a reply; its newest version is shown, as Chat opens it.
    const next = on.at(-1)!;
    shown.push({ ...next, version: next.turn.versions.at(-1)! });
  }
}

/** The newest version of `turn` made before `asked` (the next turn's first run): the one that turn continued. */
function continuedVersion(turn: Turn, asked: number | undefined): TurnVersion | undefined {
  if (asked === undefined || Number.isNaN(asked)) return undefined;
  return turn.versions.filter((version) => !Number.isNaN(version.createdMs) && version.createdMs <= asked).at(-1);
}
