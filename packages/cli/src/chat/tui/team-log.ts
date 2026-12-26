/**
 * The teams of a chat on the disk, so `/team` shows them on another day. One file for each team in the chat's own folder
 * (beside its long outputs, so it goes with the chat), one line for each thing that happened, in the order it happened.
 * Playing the lines again gives the same board. Only what happened is written, collected for a moment; the clock is
 * nothing that happens. Folder 0700, files 0600, a random word in each name: two windows on one chat never share a file.
 */
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import type { SocietyBoardEvent } from "@omega/studio-protocol";
import { maskedJsonLine } from "../../connect/known-secret-values.js";
import { regExpExec, regExpTest } from "../../own-fields.js";
import type { TeamWatchEvent, WatchedHelper } from "../../society/member-watch.js";
import {
  sanitizeExternalTerminalText,
  withoutUnseenCharacters,
} from "../terminal-text-sanitizer.js";
import { teamText } from "./error-safety.js";
import { TeamBoardModel, type TeamCard, type TeamEndHow } from "./team-rows.js";

/** What happened, with its texts cleaned. */
export type TeamLogEntry =
  | {
      readonly k: "begin";
      readonly v: 1;
      readonly at: number;
      readonly job: string;
      /** No message began it: these are background tasks. */
      readonly hand?: true;
    }
  | { readonly k: "event"; readonly e: SocietyBoardEvent }
  | { readonly k: "watch"; readonly w: TeamWatchEvent }
  | { readonly k: "cards"; readonly at: number; readonly cards: readonly TeamCard[] }
  | { readonly k: "said"; readonly at: number; readonly helper: string; readonly words: string }
  | { readonly k: "answer"; readonly at: number; readonly id: string; readonly words: string }
  | { readonly k: "end"; readonly at: number; readonly how: TeamEndHow; readonly answer?: string }
  /** The chat was left while somebody still worked. */
  | { readonly k: "closed"; readonly at: number };

/**
 * Where a chat keeps its teams, and how a line of JSON is masked before it is written ({@link maskedTexts}); undefined when
 * nothing may be written.
 */
export interface TeamLogPlace {
  readonly directory: () => string;
  readonly mask: (line: string) => string | undefined;
  /** `wipe` is called when the person deletes the chat, before its files go. */
  readonly onDeleted?: (wipe: () => void) => void;
  /** The newest message of the person in the open chat, with its number (transcript-turns.ts). */
  readonly newestMessage?: () => { readonly number: number; readonly text: string } | undefined;
}

/** A line of JSON, each text in it masked by itself. */
export const maskedTexts = (line: string): string | undefined => maskedJsonLine(JSON.parse(line));

const FILE_NAME = /^team-\d+-[0-9a-f]{8}\.jsonl$/u;
/** Bytes of one team, and of all teams of a chat; then the oldest team goes. */
const TEAM_BYTES = 64 * 1024 * 1024;
const CHAT_BYTES = 144 * 1024 * 1024;
/** From here on only the beginning of long texts is written, so 100,000 messages fit. */
const WHOLE_TEXT_BYTES = 32 * 1024 * 1024;
const SHORT_TEXT_CHARS = 160;
/** Characters of a step's output that are kept with the team; all of it stands in the chat's own record of the step. */
const OUTPUT_CHARS = 2_000;
const FLUSH_MS = 250;
/** Characters of a task beside the name of a helper: they only tell two of one name apart. */
const WHO_TASK_CHARS = 200;

/** Reports without which a board would say something false, however full its file is. */
const ALWAYS_KEPT: ReadonlySet<TeamWatchEvent["kind"]> = new Set([
  "forming",
  "forming-over",
  "lane",
  "lane-turn",
  "lane-end",
  "tasks",
]);

/** What stands in the file only: a helper is named once and then by its number, so no line repeats its task. */
type KeptLine =
  | Exclude<TeamLogEntry, { readonly k: "watch" }>
  | { readonly k: "watch"; readonly w: object }
  | { readonly k: "who"; readonly n: number; readonly of: WatchedHelper }
  /** The file is full: from here on only how the helpers and the team ended is written. The numbers come with the end. */
  | {
      readonly k: "gap";
      readonly at: number;
      readonly messages?: number;
      readonly steps?: number;
    };

type Usage = Extract<TeamWatchEvent, { readonly kind: "usage" }>;

export class TeamLogWriter {
  private readonly file: string;
  private readonly waiting: string[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private bytes = 0;
  private made = false;
  private readonly who = new Map<string, number>();
  /** Questions that stand in the file and have no answer there yet. */
  private readonly asked = new Set<string>();
  /** What was left out since the file was full; tokens are kept as one sum for each helper. */
  private left?: { messages: number; steps: number; readonly usage: Map<string, Usage> };
  /** Set when a line could not be written: the disk is full, or the folder is not ours. Nothing is written after it. */
  failed = false;

  constructor(
    private readonly place: TeamLogPlace,
    begun: number,
  ) {
    this.file = path.join(place.directory(), `team-${begun}-${randomUUID().slice(0, 8)}.jsonl`);
  }

  write(entry: TeamLogEntry): void {
    if (this.failed) return;
    if (this.bytes > TEAM_BYTES && !this.keepsRoom(entry)) return;
    if (entry.k === "end") this.closeGap(entry.at);
    this.add(this.lineOf(entry));
    if (entry.k === "end" || entry.k === "closed") this.flush();
  }

  /** Whether `entry` is written although the file is full: how somebody ended always is. */
  private keepsRoom(entry: TeamLogEntry): boolean {
    if (entry.k !== "watch") return entry.k !== "event" || entry.e.kind !== "agent.task.progress";
    const { w } = entry;
    if (ALWAYS_KEPT.has(w.kind)) return true;
    if (this.left === undefined) {
      this.left = { messages: 0, steps: 0, usage: new Map() };
      this.add({ k: "gap", at: w.at });
    }
    if (w.kind === "step") this.left.steps += 1;
    else if (w.kind === "ask" || (w.kind === "ask-end" && w.ok)) this.left.messages += 1;
    else if (w.kind === "usage") {
      const { inputTokens: input, outputTokens: output } = w;
      const unknown = [input, output, w.usd].map((one) => one === undefined);
      const key = JSON.stringify([w.of, w.model, w.planPays, unknown]);
      const sum = this.left.usage.get(key);
      this.left.usage.set(key, {
        ...w,
        ...(input !== undefined ? { inputTokens: input + (sum?.inputTokens ?? 0) } : {}),
        ...(output !== undefined ? { outputTokens: output + (sum?.outputTokens ?? 0) } : {}),
        cachedTokens: w.cachedTokens + (sum?.cachedTokens ?? 0),
        ...(w.usd !== undefined ? { usd: w.usd + (sum?.usd ?? 0) } : {}),
      });
    }
    return false;
  }

  private closeGap(at: number): void {
    if (this.left === undefined) return;
    const { messages, steps, usage } = this.left;
    for (const w of usage.values()) this.add(this.lineOf({ k: "watch", w }));
    this.add({ k: "gap", at, messages, steps });
  }

  private lineOf(entry: TeamLogEntry): KeptLine {
    if (entry.k === "event" && entry.e.kind === "agent.task.progress") {
      // A sign of life: the board reads who it was and when, never its words.
      const { memberId, subtaskId } = entry.e.metadata ?? {};
      const metadata = {
        ...(memberId !== undefined ? { memberId } : {}),
        ...(subtaskId !== undefined ? { subtaskId } : {}),
      };
      return { k: "event", e: { ...entry.e, metadata } };
    }
    if (entry.k !== "watch") return entry;
    const { w } = entry;
    if (!("of" in w) || w.of === undefined) return entry;
    const of = this.numberOf(w.of);
    if (w.kind === "ask") this.asked.add(`${of} ${w.id}`);
    return {
      k: "watch",
      w: {
        ...w,
        of,
        // The question stands above its answer already.
        ...(w.kind === "ask-end" && this.asked.delete(`${of} ${w.id}`)
          ? { question: "", context: "" }
          : {}),
      },
    };
  }

  private numberOf(helper: WatchedHelper): number {
    const of = { ...helper, task: helper.task.slice(0, WHO_TASK_CHARS) };
    const key = JSON.stringify([of.runId, of.teamId, of.memberId, of.partId, of.task]);
    const known = this.who.get(key);
    if (known !== undefined) return known;
    const n = this.who.size;
    this.who.set(key, n);
    this.add({ k: "who", n, of });
    return n;
  }

  private add(kept: KeptLine): void {
    const line = this.place.mask(
      JSON.stringify(kept, (_, value: unknown) =>
        typeof value === "string" &&
        value.length > SHORT_TEXT_CHARS &&
        this.bytes > WHOLE_TEXT_BYTES &&
        kept.k !== "end"
          ? `${value.slice(0, SHORT_TEXT_CHARS)}…`
          : value,
      ),
    );
    if (line === undefined) return;
    this.bytes += Buffer.byteLength(line) + 1;
    this.waiting.push(line);
    this.timer ??= setTimeout(() => this.flush(), FLUSH_MS);
    this.timer.unref?.();
  }

  /** The chat is deleted: what was not written yet never is, and nothing comes after it. */
  discard(): void {
    clearTimeout(this.timer);
    this.waiting.length = 0;
    this.failed = true;
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.waiting.length === 0) return;
    const text = `${this.waiting.splice(0).join("\n")}\n`;
    try {
      const directory = path.dirname(this.file);
      // A folder that a checked-in link leads somewhere else is not ours to write to.
      if (
        [path.dirname(path.dirname(directory)), path.dirname(directory), directory].some(
          (folder) => lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink() === true,
        )
      ) {
        this.failed = true;
        return;
      }
      if (!this.made) {
        this.made = true;
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        chmodSync(directory, 0o700);
        makeRoom(directory);
      }
      appendFileSync(this.file, text, { encoding: "utf8", mode: 0o600 });
    } catch {
      this.failed = true;
    }
  }
}

function filesOf(
  directory: string,
): { readonly file: string; readonly begun: number; readonly bytes: number }[] {
  if (lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() !== true) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && regExpExec(FILE_NAME, entry.name) !== null)
    .map((entry) => {
      const file = path.join(directory, entry.name);
      return { file, begun: Number(entry.name.split("-")[1]), bytes: statSync(file).size };
    })
    .sort((a, b) => a.begun - b.begun);
}

function makeRoom(directory: string): void {
  const files = filesOf(directory);
  let bytes = files.reduce((sum, one) => sum + one.bytes, 0);
  for (const { file, bytes: size } of files) {
    if (bytes <= CHAT_BYTES - TEAM_BYTES) return;
    unlinkSync(file);
    bytes -= size;
  }
}

/** So much of a file is read and played at once: a few milliseconds of work. */
const PIECE_BYTES = 256 * 1024;

export interface TeamLogPiece {
  /** The team so far; at the end undefined when there is none in the file, or nobody worked in it. */
  readonly board: TeamBoardModel | undefined;
  /** How much of its file is read: 1 when it is whole. */
  readonly part: number;
  readonly bytes: number;
}

/**
 * The teams this chat had, the newest first, at most `most` of them and none that began at a moment of `known`, a piece at
 * a time: a team of a whole night is a file of 64 MB, and nothing else moves while a piece is played. A team is not to be
 * shown before it is whole: until then its helpers seem to work. What cannot be read is left out.
 */
export function* readTeamLogs(
  place: TeamLogPlace,
  most: number,
  known: ReadonlySet<number> = new Set(),
): Generator<TeamLogPiece, void> {
  if (most <= 0) return;
  let files: ReturnType<typeof filesOf>;
  try {
    files = filesOf(place.directory())
      .filter(({ begun }) => !known.has(begun))
      .slice(-most)
      .reverse();
  } catch {
    return;
  }
  for (const { file } of files) {
    const player = new TeamLogPlayer();
    let whole = false;
    try {
      for (const { lines, part, bytes } of piecesOf(file)) {
        for (const line of lines) player.play(line);
        yield { board: player.board, part, bytes };
      }
      whole = true;
    } catch {
      /* the next one may be readable */
    }
    const board = player.end();
    yield { board: whole ? board : undefined, part: 1, bytes: 0 };
  }
}

/** The whole lines of `file`, a piece of it at a time. */
function* piecesOf(file: string): Generator<{ lines: string[]; part: number; bytes: number }> {
  const handle = openSync(file, "r");
  try {
    const { size } = fstatSync(handle);
    const piece = Buffer.allocUnsafe(PIECE_BYTES);
    let rest = Buffer.alloc(0);
    for (let at = 0; ; ) {
      const bytes = readSync(handle, piece, 0, PIECE_BYTES, at);
      at += bytes;
      const text = Buffer.concat([rest, piece.subarray(0, bytes)]);
      const end = bytes === 0 ? text.length : text.lastIndexOf("\n") + 1;
      rest = text.subarray(end);
      // Never 1: that is said once the team is whole.
      const part = Math.min(0.99, size === 0 ? 0 : at / size);
      yield { lines: text.toString("utf8", 0, end).split("\n"), part, bytes };
      if (bytes === 0) return;
    }
  } finally {
    closeSync(handle);
  }
}

/** What JSON writes as such an escape, a text that was cleaned does not hold. */
const ESCAPES = /\\[bfrtu]/u;
/** What a cleaned text holds only inside a word or an emoji, if at all: a line with such a sign is looked at closely. */
const SELDOM_SEEN =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|\p{M}{3}/u;
/** Letters and signs that cannot move a cursor or hide. */
const PLAIN_TEXT = /^[\x20-\x7e\n…–—’‘“”•·→✓]*$/u;

/**
 * Every text was cleaned, and saved keys were masked, before it was written, so a line is taken as it is. Only a file that
 * somebody changed by hand can hold what moves a cursor or hides: such a line is cleaned like any foreign text.
 */
export function cleanedLine(line: string): unknown {
  const asWritten =
    !regExpTest(ESCAPES, line) &&
    (!regExpTest(SELDOM_SEEN, line) ||
      (sanitizeExternalTerminalText(line) === line && withoutUnseenCharacters(line) === line));
  if (asWritten) return JSON.parse(line) as unknown;
  return JSON.parse(line, (_, value: unknown) =>
    typeof value === "string" && !PLAIN_TEXT.test(value) ? teamText(value) : value,
  ) as unknown;
}

/** Plays the lines of one team again. A line that makes no sense is passed over. */
export class TeamLogPlayer {
  board?: TeamBoardModel;
  private last = 0;
  private readonly who = new Map<unknown, WatchedHelper>();

  play(line: string): void {
    if (line === "") return;
    try {
      this.take(cleanedLine(line) as KeptLine);
    } catch {
      /* it changes nothing */
    }
  }

  /** Nothing more comes: whoever has no end there worked when Omega was closed, or killed. */
  end(): TeamBoardModel | undefined {
    const { board } = this;
    board?.close(Math.max(this.last, board.startedAt));
    return board === undefined || board.helpers.size === 0 ? undefined : board;
  }

  private take(entry: KeptLine): void {
    if (entry.k === "begin")
      this.board ??= new TeamBoardModel(entry.job, entry.at, entry.hand === true);
    const { board } = this;
    if (board === undefined) return;
    if (entry.k === "event") {
      board.apply(entry.e);
      this.last = Math.max(this.last, Date.parse(entry.e.timestamp) || 0);
    } else if (entry.k === "who") this.who.set(entry.n, entry.of);
    else if (entry.k === "watch") {
      const { of, ...rest } = entry.w as { readonly of?: unknown };
      const helper = this.who.get(of);
      const event = {
        ...rest,
        ...(helper !== undefined ? { of: helper } : {}),
      } as TeamWatchEvent;
      board.watch(event);
      this.last = Math.max(this.last, event.at);
    } else if (entry.k === "gap") board.leftOut(entry.at, entry.messages, entry.steps);
    else if (entry.k === "cards") board.openCards(entry.cards, entry.at);
    else if (entry.k === "said") {
      const helper = board.helper(entry.helper);
      if (helper !== undefined) board.said(helper, entry.words, entry.at);
    } else if (entry.k === "answer") board.answered(entry.id, entry.words, entry.at);
    else if (entry.k === "end") board.end(entry.at, entry.how, entry.answer);
    else if (entry.k === "closed") this.last = Math.max(this.last, entry.at);
  }
}

/** What of an event is kept: a step's output only at its beginning. */
export function keptOf(event: TeamWatchEvent): TeamWatchEvent {
  return event.kind === "step-end" && event.output.length > OUTPUT_CHARS
    ? { ...event, output: `${event.output.slice(0, OUTPUT_CHARS)}\n… the rest stands in the chat` }
    : event;
}
