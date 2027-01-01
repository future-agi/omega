/**
 * What is open in the work above the answers (work-flow.ts), which row lies under the pointer, and which one the keys have marked. Each row has
 * an address, and that is also what a click on it opens:
 *
 *     omega://work/7               all of the work of run 7
 *     omega://work/7/s41           one step of it, or a group of steps (`g41`), or its agents
 *     omega://work/7/agent/<id>    one agent
 *     omega://work/7/thread/<id>   its page on the team board
 *     omega://work/7/team/<id>     the page of the whole team that it is in
 *
 * The answer above and the message box know nothing of this: a row that opens draws only its own card again.
 */
import { createContext } from "react";
import type { StepRow } from "./step-source.js";
import type { AgentsNow, TeamOfRun, WorkFacts } from "./work-flow.js";

const WORK = "omega://work/";
const THREAD = "thread";
const TEAM = "team";

export const workAddress = (run: number, ...parts: readonly string[]): string =>
  `${WORK}${[String(run), ...parts.map(encodeURIComponent)].join("/")}`;
export const threadAddress = (run: number, helper: string): string =>
  workAddress(run, THREAD, helper);
export const teamAddress = (run: number, helper: string): string => workAddress(run, TEAM, helper);
export const isWorkAddress = (address: string): boolean => address.startsWith(WORK);

/** The agent whose page an address opens, or `isTeam` that of its team; undefined for a row that opens in its place. */
export function pageIn(
  address: string,
): { readonly helper: string; readonly isTeam: boolean } | undefined {
  if (!isWorkAddress(address)) return undefined;
  const [, what, helper] = address.slice(WORK.length).split("/");
  return (what === THREAD || what === TEAM) && helper !== undefined
    ? { helper: decodeURIComponent(helper), isTeam: what === TEAM }
    : undefined;
}

/** The first row of a card: the work on one message. */
export const isCardAddress = (address: string): boolean => /^omega:\/\/work\/\d+$/u.test(address);
/** The agents are what one opens the card for: their rows are there at once. All other rows are closed at first. */
const isOpenAtFirst = (address: string): boolean => address.endsWith("/agents");

/** The run of a row that closes the work on a message; undefined for all other rows. */
export function runOfRow(id: string): number | undefined {
  const run = /^run-closed-(\d+)$/u.exec(id)?.[1];
  return run === undefined ? undefined : Number(run);
}

export class WorkFlowState {
  /** Rows that are not as they are at first: most are closed then, a few are open. */
  private readonly turned = new Set<string>();
  private lit: string | undefined;
  private pressed: string | undefined;
  private marked: string | undefined;
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  /** The same text as long as nothing changes that a card with these rows draws. */
  sign(card: string): string {
    const own = (address: string | undefined): string =>
      address === card || address?.startsWith(`${card}/`) === true ? address : "";
    return `${own(this.lit)}|${own(this.pressed)}|${own(this.marked)}|${[...this.turned].filter((address) => own(address) !== "").join(" ")}`;
  }

  isOpen(address: string): boolean {
    return this.turned.has(address) !== isOpenAtFirst(address);
  }

  turn(address: string): void {
    if (!this.turned.delete(address)) this.turned.add(address);
    this.tell();
  }

  /** The row under the pointer. */
  get litNow(): string | undefined {
    return this.lit;
  }

  light(address: string | undefined): void {
    if (this.lit === address) return;
    this.lit = address;
    this.tell();
  }

  /** The row currently pressed under the mouse button before release. */
  get pressedNow(): string | undefined {
    return this.pressed;
  }

  press(address: string | undefined): void {
    if (this.pressed === address) return;
    this.pressed = address;
    this.tell();
  }

  /** The row that the keys have marked; while there is one they belong to the work and not to the message box. */
  get markedNow(): string | undefined {
    return this.marked;
  }

  mark(address: string | undefined): void {
    if (this.marked === address) return;
    this.marked = address;
    this.tell();
  }

  private tell(): void {
    for (const listener of this.listeners) listener();
  }
}

/** Where the cards find what they show. The same object for as long as the chat is open. */
export interface WorkFlowSource {
  readonly state: WorkFlowState;
  /** So often the times are read anew while something runs: with less motion a screen that changes all the time is what one does not want. */
  readonly everyMs: number;
  /** Of the run that is still at work. */
  readonly factsNow: () => WorkFacts | undefined;
  readonly isResting: () => boolean;
  readonly steps: (run: number) => readonly StepRow[];
  readonly output: (row: StepRow) => string | undefined;
  /** The newest lines of a step that runs. */
  readonly printed: (row: StepRow) => readonly string[];
  /** The agents that began in this time, with their board; undefined when there were none, or nobody knows any more. */
  readonly team: (since: number, until: number) => TeamOfRun | undefined;
  /** How the agents of a team stand in the one picture that the bottom row and the rows below the message box are drawn from, too. */
  readonly agents?: ((team: TeamOfRun) => AgentsNow | undefined) | undefined;
  /** Tells whenever that picture is renewed, so that all of them change in one frame. */
  readonly onAgents?: ((listener: () => void) => () => void) | undefined;
}

/** Without one the rows are plain sentences: in a chat that is printed, and in one that is read aloud. */
export const WorkFlow = createContext<WorkFlowSource | undefined>(undefined);

// ── the keys ──────────────────────────────────────────────────────────────────────────────────────────────────────────

export type WorkKey = "begin" | "up" | "down" | "turn" | "open" | "close" | "leave";

const KEYS: readonly (readonly [WorkKey, RegExp])[] = [
  // F4 as the terminals send it: VT, xterm with modifiers, kitty.
  [
    "begin",
    /^\u001b(?:OS|\[(?:1;1(?::[12])?)?S|\[14(?:;1(?::[12])?)?~|\[57367(?:;1(?::[12])?)?u)$/u,
  ],
  ["up", /^\u001b(?:OA|\[(?:1;1(?::[12])?)?A|\[Z|\[9;2(?::[12])?u)$/u],
  ["down", /^(?:\u001b(?:OB|\[(?:1;1(?::[12])?)?B|\[9(?:;1(?::[12])?)?u)|\t)$/u],
  ["turn", /^(?:\r| |e|\u001b\[(?:13|32|101)(?:;1(?::[12])?)?u)$/u],
  ["open", /^\u001b(?:OC|\[(?:1;1(?::[12])?)?C)$/u],
  ["close", /^\u001b(?:OD|\[(?:1;1(?::[12])?)?D)$/u],
  ["leave", /^\u001b(?:\[27(?:;1(?::[12])?)?u)?$/u],
];

/** What a key, as the terminal sent it, means for the work; undefined for all that is typed into the message. */
export const workKey = (raw: string): WorkKey | undefined =>
  KEYS.find(([, shape]) => shape.test(raw))?.[0];

/** Up and down within what is on the screen. */
export function nextMarked(
  rows: readonly string[],
  marked: string | undefined,
  key: "up" | "down",
): string | undefined {
  const at = marked === undefined ? -1 : rows.indexOf(marked);
  if (at < 0) return rows.at(-1);
  return rows[Math.min(rows.length - 1, Math.max(0, at + (key === "up" ? -1 : 1)))];
}

/** The row that this one stands in: closing a step that is closed leads up to its card. */
export function rowAround(address: string): string | undefined {
  const parts = address.slice(WORK.length).split("/");
  if (parts.length < 2) return undefined;
  if (parts[1] === TEAM) return `${WORK}${parts[0]}/agents`;
  if (parts[1] === THREAD) return `${WORK}${parts[0]}/agent/${parts[2]}`;
  return parts[1] === "agent" ? `${WORK}${parts[0]}/agents` : `${WORK}${parts[0]}`;
}
