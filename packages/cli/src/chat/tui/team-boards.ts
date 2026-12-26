/**
 * The teams of a chat, one board for each message that had one, and one for the background tasks that the person started.
 * What is reported goes to the board of the run or the background task it comes from, whichever message is answered at
 * that moment, and also when it comes after the message has ended: a board ends when nobody on it works any more.
 * Bounded: the last {@link BOARDS_KEPT} boards, and of older ones the oldest texts go first.
 */
import type { SocietyBoardEvent } from "@omega/studio-protocol";
import { ownField } from "../../own-fields.js";
import type { TeamWatchEvent, WatchedHelper } from "../../society/member-watch.js";
import type { SocietyTree } from "../../society/contract.js";
import type { TeamMessage } from "./team-feed.js";
import { teamText } from "./error-safety.js";
import {
  keptOf,
  readTeamLogs,
  TeamLogWriter,
  type TeamLogEntry,
  type TeamLogPlace,
} from "./team-log.js";
import {
  lastOf,
  TeamBoardModel,
  type TeamCard,
  type TeamEndHow,
  type TeamHelper,
} from "./team-rows.js";

export const BOARDS_KEPT = 20;
/** Characters of the texts of all boards together. */
const ALL_CHARS_KEPT = 12_000_000;
/** A failure is worth the row in the chat for this long, and every sentence there stays at least this long. */
const FAILURE_SHOWN_MS = 30_000;
const SENTENCE_STAYS_MS = 5_000;
/** So much of the kept teams is read at once, many times what an ordinary chat has; the rest in short stretches. */
const READ_AT_ONCE_BYTES = 1024 * 1024;
const READ_FOR_MS = 10;
/** The title of a board that no message began. */
export const TASKS_IN_THE_BACKGROUND = "tasks in the background";

/** The file of one board; it is made with the first helper, so a team that never came to be leaves none. */
interface BoardLog {
  writer?: TeamLogWriter;
  readonly unwritten: TeamLogEntry[];
  /** The cards that were open when they were written the last time. */
  cards: string;
}

export class TeamBoards {
  /** Newest last. */
  readonly boards: TeamBoardModel[] = [];
  /** The team of the message that is being answered. */
  message?: TeamBoardModel;
  /** The team that has just ended, until the next message is sent. */
  ended?: TeamBoardModel;
  /** The team of the newest message, also when it has ended: Ctrl+O is its key until the next message is sent. */
  ofNewest?: TeamBoardModel;
  private answering = false;
  /** A message was sent while another one is answered. */
  private oneWaits = false;
  private readonly runs = new Map<string, TeamBoardModel>();
  /** The board of each background task. */
  private readonly lanes = new Map<string, TeamBoardModel>();
  private readonly early: TeamWatchEvent[] = [];
  private quoted?: {
    readonly board: TeamBoardModel;
    readonly message: TeamMessage;
    readonly since: number;
  };
  private readonly logs = new Map<TeamBoardModel, BoardLog>();
  private restored = false;
  /** The files of this chat while they are read. */
  private files: ReturnType<typeof readTeamLogs> | undefined;
  /** The team whose file is being read, and how much of it is: it is not whole yet, so it stands on no list. */
  reading?: { readonly board: TeamBoardModel; readonly part: number };

  /** `wish` is asked for only when a team begins: what the person wrote. `place` is where the chat keeps its teams. */
  constructor(
    private readonly wish: () => { readonly text: string; readonly at: number },
    private readonly place?: TeamLogPlace,
  ) {
    place?.onDeleted?.(() => this.deleted());
  }

  /** Whether the background task `id` stands on a board. */
  hasTask(id: string): boolean {
    return this.lanes.has(id);
  }

  /** The person leaves the chat: whoever still works ends now, not at the last report of it. */
  leaving(): void {
    const at = Date.now();
    for (const board of this.boards)
      if (board.endedAt === undefined) this.log(board, { k: "closed", at });
  }

  /** The team that works: that of the message, otherwise the newest whose background tasks go on. */
  get running(): TeamBoardModel | undefined {
    return this.message?.exists === true ? this.message : (this.behind.at(-1) ?? this.message);
  }

  /** The team the row in the chat is about: the one that works, or the one that has just ended. */
  get inRow(): TeamBoardModel | undefined {
    return this.running ?? this.ended;
  }

  /**
   * The team that `/team` opens: the one the row names, so nobody is led to another one. Without a row it is the newest,
   * also while its file is still read.
   */
  get toOpen(): TeamBoardModel | undefined {
    return this.inRow ?? this.newest ?? this.reading?.board;
  }

  /** The teams that go on although their message has ended, newest last. */
  get behind(): readonly TeamBoardModel[] {
    return this.boards.filter((board) => board !== this.message && board.endedAt === undefined);
  }

  /**
   * The teams this chat had before Omega was started; read once, when somebody asks for them. An ordinary chat is read at
   * once. Of a large one the rest is read between the keys, the newest team first, and `changed` is called after each part.
   */
  restore(changed: () => void = () => {}): void {
    if (this.restored || this.place === undefined) return;
    this.restored = true;
    const known = new Set(this.boards.map((board) => board.startedAt));
    const files = readTeamLogs(this.place, BOARDS_KEPT - this.boards.length, known);
    this.files = files;
    let left = READ_AT_ONCE_BYTES;
    while (left > 0) {
      const bytes = this.readOn(files);
      if (bytes === undefined) return;
      left -= bytes;
    }
    const goOn = (): void => {
      // The chat was changed or deleted meanwhile.
      if (this.files !== files) return;
      const until = performance.now() + READ_FOR_MS;
      let more = true;
      while (more && performance.now() < until) more = this.readOn(files) !== undefined;
      changed();
      if (more) setImmediate(goOn).unref();
    };
    setImmediate(goOn).unref();
  }

  /** Reads one piece more: its bytes, or undefined when there is nothing left. */
  private readOn(files: ReturnType<typeof readTeamLogs>): number | undefined {
    const next = files.next();
    delete this.reading;
    if (next.done === true) {
      this.files = undefined;
      return undefined;
    }
    const { board, part, bytes } = next.value;
    if (board !== undefined && part < 1) this.reading = { board, part };
    else if (board !== undefined) this.boards.unshift(board);
    return bytes;
  }

  private stopReading(): void {
    this.files?.return();
    this.files = undefined;
    delete this.reading;
  }

  /** Another chat is open now. Background tasks that still work go on, and so do their boards. */
  forget(): void {
    this.stopReading();
    const work = this.behind;
    this.boards.splice(0, this.boards.length, ...work);
    this.leaveOut((board) => !work.includes(board));
    this.early.length = 0;
    delete this.ended;
    delete this.ofNewest;
    this.restored = false;
  }

  /**
   * The person has deleted the chat: nothing of its teams stays, neither here nor in a file that was about to be written.
   * Its background tasks go on, and what they report belongs to no board any more.
   */
  private deleted(): void {
    this.stopReading();
    for (const { writer } of this.logs.values()) writer?.discard();
    this.boards.length = 0;
    this.early.length = 0;
    this.runs.clear();
    this.lanes.clear();
    this.logs.clear();
    delete this.message;
    delete this.ended;
    delete this.ofNewest;
    delete this.quoted;
    // Its files go now, so there is nothing to read again.
    this.restored = true;
  }

  get newest(): TeamBoardModel | undefined {
    return this.boards.at(-1);
  }

  event(event: SocietyBoardEvent): void {
    let board = this.runs.get(event.runId);
    if (board === undefined) {
      const lane: unknown = event.metadata && ownField(event.metadata, "lane");
      if (typeof lane === "string") board = this.lanes.get(lane);
      else {
        // The first tree came before the first event: this chat is sent events after all.
        if (this.message?.treeOnly === true) this.drop(this.message);
        board = this.begun();
      }
      if (board === undefined) return;
      this.runs.set(event.runId, board);
    }
    board.apply(event);
    this.log(board, { k: "event", e: event });
    this.settled(board);
  }

  /** A message is sent: requests that are made before its team begins belong to it too. */
  messageBegan(): void {
    // A command keeps the chat busy too: only a message that was sent takes the row and the key.
    if (this.oneWaits) this.sent();
    this.answering = true;
    this.early.length = 0;
  }

  watch(event: TeamWatchEvent): void {
    const board = this.boardOf(event);
    if (board === undefined) {
      if (event.kind === "usage" && this.answering && event.of?.lane === undefined)
        this.early.push(event);
      return;
    }
    if (event.kind === "lane") this.lanes.set(event.id, board);
    board.watch(event);
    this.log(board, { k: "watch", w: keptOf(event) });
    this.settled(board);
  }

  private boardOf(event: TeamWatchEvent): TeamBoardModel | undefined {
    switch (event.kind) {
      case "forming":
        return event.lane === undefined ? this.begun() : this.lanes.get(event.lane);
      case "forming-over":
        return this.message;
      case "tasks":
        return event.lane === undefined
          ? (this.runs.get(event.runId) ?? this.begun())
          : this.lanes.get(event.lane);
      case "lane":
        return this.answering && event.by === "omega" ? this.begun() : this.byHand(event.at);
      case "lane-turn":
      case "lane-end":
        return this.lanes.get(event.id);
      default:
        return event.of === undefined ? this.message : this.ownerOf(event.of);
    }
  }

  /** The board on which a helper stands; one that is not there yet belongs to the message, or to the one that has just ended. */
  private ownerOf(of: WatchedHelper): TeamBoardModel | undefined {
    if (of.lane !== undefined) return this.lanes.get(of.lane);
    return (
      (of.runId === undefined ? undefined : this.runs.get(of.runId)) ??
      (this.message?.knows(of) === true ? this.message : undefined) ??
      lastOf(this.boards, (board) => board.knows(of)) ??
      this.message ??
      (this.answering ? undefined : this.newest)
    );
  }

  /** Only for a chat that is sent trees and no events, which a chat on this machine never is. */
  tree(tree: SocietyTree | undefined): void {
    if (tree?.rootId === undefined || this.place !== undefined) return;
    if (this.message !== undefined && !this.message.treeOnly && this.message.exists) return;
    this.begun()?.applyTree(tree, Date.now());
  }

  /** The cards that are open now, of helpers and of Omega itself. */
  asking(cards: readonly TeamCard[]): void {
    const at = Date.now();
    const clean = cards.map((card) => ({ ...card, what: teamText(card.what) }));
    for (const board of this.boards) {
      const log = this.logs.get(board);
      if (log === undefined || board.endedAt !== undefined) continue;
      const own = clean.filter(({ by }) =>
        by?.lane === undefined ? board === this.message : this.lanes.get(by.lane) === board,
      );
      const open = own.map((card) => card.id).join("\n");
      if (open === log.cards) continue;
      log.cards = open;
      board.openCards(own, at);
      this.log(board, { k: "cards", at, cards: own });
    }
  }

  /** What the person wrote to a helper, once it has read it. */
  said(helper: TeamHelper, words: string): void {
    const board = this.boards.find((one) => one.helper(helper.id) === helper);
    if (board === undefined || board.endedAt !== undefined) return;
    const at = Date.now();
    const clean = teamText(words);
    board.said(helper, clean, at);
    this.log(board, { k: "said", at, helper: helper.id, words: clean });
  }

  answered(id: string, words: string): void {
    const at = Date.now();
    for (const board of this.boards)
      if (board.answered(id, words, at)) this.log(board, { k: "answer", at, id, words });
  }

  /** A new message is sent: the row about the last team goes. */
  sent(): void {
    // One that is written while another is answered waits its turn: until then the row and the key stay with the team at work.
    this.oneWaits = this.answering;
    if (this.answering) return;
    delete this.ended;
    delete this.ofNewest;
  }

  messageEnded(how: TeamEndHow, answer: string | undefined): void {
    this.answering = false;
    this.early.length = 0;
    const board = this.message;
    if (board === undefined) return;
    delete this.message;
    const at = Date.now();
    const clean = answer === undefined ? undefined : teamText(answer);
    board.end(at, how, clean);
    // A team that never came to be leaves no board.
    if (board.helpers.size === 0) {
      this.drop(board);
      return;
    }
    this.log(board, { k: "end", at, how, ...(clean !== undefined ? { answer: clean } : {}) });
    this.settled(board);
  }

  /** The sentence for the row in the chat: the newest failure for a while, otherwise the newest answer or question, otherwise a result. */
  sentence(board: TeamBoardModel, now: number): TeamMessage | undefined {
    if (this.quoted?.board === board && now - this.quoted.since < SENTENCE_STAYS_MS)
      return this.quoted.message;
    const list = board.feed.kept;
    let talk: TeamMessage | undefined;
    let result: TeamMessage | undefined;
    let failure: TeamMessage | undefined;
    for (let index = list.length - 1; index >= 0 && index >= list.length - 200; index -= 1) {
      const message = list[index]!;
      if (
        (message.kind === "failed" || message.kind === "stopped") &&
        now - message.at < FAILURE_SHOWN_MS
      )
        failure ??= message;
      else if (message.kind === "question" || message.kind === "answer") talk ??= message;
      else if (message.kind === "result") result ??= message;
    }
    const message = failure ?? talk ?? result;
    if (message !== undefined && message !== this.quoted?.message)
      this.quoted = { board, message, since: now };
    return message;
  }

  /** The board of the message; none begins while no message is answered. */
  private begun(): TeamBoardModel | undefined {
    if (this.message !== undefined || !this.answering) return this.message;
    const { text, at } = this.wish();
    const board = new TeamBoardModel(teamText(text), at);
    this.message = board;
    this.ofNewest = board;
    this.add(board);
    for (const event of this.early.splice(0)) {
      board.watch(event);
      this.log(board, { k: "watch", w: event });
    }
    return board;
  }

  /** The board of the background tasks that no message began: one for all that work at the same time. */
  private byHand(at: number): TeamBoardModel {
    const known = lastOf(this.behind, (board) => board.byHand);
    if (known !== undefined) return known;
    const board = new TeamBoardModel(TASKS_IN_THE_BACKGROUND, at, true);
    this.add(board);
    return board;
  }

  private add(board: TeamBoardModel): void {
    this.boards.push(board);
    this.logs.set(board, { unwritten: [], cards: "" });
    this.log(board, {
      k: "begin",
      v: 1,
      at: board.startedAt,
      job: board.job,
      ...(board.byHand ? { hand: true as const } : {}),
    });
    if (this.boards.length > BOARDS_KEPT) {
      const oldest = this.boards.find((one) => one.endedAt !== undefined);
      if (oldest !== undefined) this.drop(oldest);
    }
    let over = this.boards.reduce((sum, one) => sum + one.feed.size, 0) - ALL_CHARS_KEPT;
    for (const one of this.boards) {
      if (over <= 0 || one === board) break;
      over -= one.feed.shortenAll();
    }
  }

  private drop(board: TeamBoardModel): void {
    const at = this.boards.indexOf(board);
    if (at !== -1) this.boards.splice(at, 1);
    if (this.message === board) delete this.message;
    if (this.ofNewest === board) delete this.ofNewest;
    this.leaveOut((one) => one === board);
  }

  private leaveOut(gone: (board: TeamBoardModel) => boolean): void {
    for (const owners of [this.runs, this.lanes])
      for (const [id, owner] of owners) if (gone(owner)) owners.delete(id);
    for (const board of this.logs.keys()) if (gone(board)) this.logs.delete(board);
  }

  /** Once nobody on `board` works any more its row stays in the chat until the next message. */
  private settled(board: TeamBoardModel): void {
    if (board.endedAt === undefined || this.shownEnd.has(board)) return;
    this.shownEnd.add(board);
    this.ended = board;
  }
  private readonly shownEnd = new WeakSet<TeamBoardModel>();

  private log(board: TeamBoardModel, entry: TeamLogEntry): void {
    const log = this.logs.get(board);
    if (this.place === undefined || log === undefined) return;
    if (log.writer === undefined) {
      log.unwritten.push(entry);
      if (entry.k !== "event" && !(entry.k === "watch" && entry.w.kind === "lane")) return;
      log.writer = new TeamLogWriter(this.place, board.startedAt);
      for (const one of log.unwritten.splice(0)) log.writer.write(one);
      return;
    }
    log.writer.write(entry);
  }
}
