/**
 * The teams of a chat, one board for each message that had one, and one for the background tasks that the person started.
 * What is reported goes to the board of the run or the background task it comes from, whichever message is answered at
 * that moment, and also when it comes after the message has ended: a board ends when nobody on it works any more.
 * Bounded: the last {@link BOARDS_KEPT} boards, and of older ones the oldest texts go first.
 */
import type { SocietyBoardEvent } from "@omega/studio-protocol";
import { ownField } from "../../own-fields.js";
import { PLAN_JOB, type TeamWatchEvent, type WatchedHelper } from "../../society/member-watch.js";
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
  /** The newest team of a chat that was opened again, until a message is sent. */
  fromBefore?: TeamBoardModel;
  /** What went up when a board came or went, beside the versions of the boards. */
  private changes = 0;
  private answering = false;
  /** A message was sent while another one is answered. */
  private oneWaits = false;
  private readonly runs = new Map<string, TeamBoardModel>();
  /** The board of each background task. */
  private readonly lanes = new Map<string, TeamBoardModel>();
  /** The board of each swarm that goes on beside the chat, by its background task. */
  private readonly besides = new Map<string, TeamBoardModel>();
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

  /** Goes up with everything that a drawing of the teams could show; while it stays the same nothing has to be counted again. */
  get version(): number {
    return this.boards.reduce((sum, board) => sum + board.version, this.changes);
  }

  /** Whether the background task `id` stands on a board. */
  hasTask(id: string): boolean {
    const board = this.lanes.get(id);
    // No agent stands for a workflow itself: between two steps, and while it waits for you, nothing here would speak of it.
    return (board !== undefined && board.jobs.get(id) === undefined) || this.besides.has(id);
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
    const { newest } = this;
    return (
      this.inRow ??
      (newest?.exists === false ? lastOf(this.boards, ({ exists }) => exists) : undefined) ??
      newest ??
      this.reading?.board
    );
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
    if (this.restored) return;
    this.restored = true;
    this.read(changed, () => false);
  }

  /**
   * The chat was opened: its newest team, so that what came out of it stands there again. Read as {@link restore} does, and that
   * goes on from there. `changed` is called when it could not be read at once.
   */
  openedAgain(changed: () => void = () => {}): void {
    if (this.restored || this.files !== undefined || this.ofNewest !== undefined) return;
    this.mayStand = true;
    // Once somebody has asked for all of them it does not stop at the newest.
    this.read(changed, () => !this.restored && !this.mayStand);
  }
  /** No message was sent since the chat was opened. */
  private mayStand = false;

  private read(changed: () => void, isEnough: () => boolean): void {
    if (this.place === undefined) return;
    const known = new Set(this.boards.map((board) => board.startedAt));
    const files = this.files ?? readTeamLogs(this.place, BOARDS_KEPT - this.boards.length, known);
    this.files = files;
    let left = READ_AT_ONCE_BYTES;
    while (left > 0) {
      const bytes = this.readOn(files);
      if (bytes === undefined || isEnough()) return;
      left -= bytes;
    }
    const goOn = (): void => {
      // The chat was changed or deleted meanwhile.
      if (this.files !== files) return;
      const until = performance.now() + READ_FOR_MS;
      let more = true;
      while (more && performance.now() < until)
        more = this.readOn(files) !== undefined && !isEnough();
      changed();
      if (more) setImmediate(goOn).unref();
    };
    setImmediate(goOn).unref();
  }

  /** Reads one piece more: its bytes, or undefined when there is nothing left. */
  private readOn(files: ReturnType<typeof readTeamLogs>): number | undefined {
    const next = files.next();
    delete this.reading;
    if (next.done === true || this.boards.length >= BOARDS_KEPT) {
      this.files = undefined;
      return undefined;
    }
    const { board, part, bytes } = next.value;
    if (board !== undefined && part < 1) this.reading = { board, part };
    else if (board !== undefined) {
      if (this.mayStand) this.fromBefore = board;
      this.mayStand = false;
      this.boards.unshift(board);
      this.changes += 1;
    }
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
    this.changes = this.version + 1;
    this.boards.splice(0, this.boards.length, ...work);
    this.changes -= work.reduce((sum, board) => sum + board.version, 0);
    delete this.fromBefore;
    this.mayStand = false;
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
    this.changes = this.version + 1;
    this.boards.length = 0;
    delete this.fromBefore;
    this.mayStand = false;
    this.early.length = 0;
    this.runs.clear();
    this.lanes.clear();
    this.besides.clear();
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
      const beside: unknown = event.metadata && ownField(event.metadata, "beside");
      if (typeof beside === "string") board = this.besides.get(beside);
      else if (typeof lane === "string") board = this.lanes.get(lane);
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
    if (event.kind === "lane") {
      this.lanes.set(event.id, board);
      if (event.group?.kind === "workflow") this.lanes.set(event.group.id, board);
    }
    if (event.kind === "job" && event.id !== PLAN_JOB) this.lanes.set(event.id, board);
    if (event.kind === "forming" && event.beside !== undefined)
      this.besides.set(event.beside, board);
    board.watch(event);
    if (event.kind !== "asks" && event.kind !== "in-line" && event.kind !== "in-line-over")
      this.log(board, { k: "watch", w: keptOf(event) });
    this.settled(board);
  }

  private boardOf(event: TeamWatchEvent): TeamBoardModel | undefined {
    switch (event.kind) {
      case "forming":
        // A team inside a swarm that goes on is put together after its message is over.
        if (event.beside !== undefined) return this.besides.get(event.beside) ?? this.begun();
        return event.lane === undefined ? this.begun() : this.lanes.get(event.lane);
      case "in-line":
        return this.begun();
      case "forming-over":
        return this.boards.find((board) => board.isMade(event.way)) ?? this.message;
      case "in-line-over":
      case "said-no":
        return this.message;
      case "first-only":
        return this.begun();
      case "tasks":
        if (event.beside !== undefined) return this.besides.get(event.beside);
        return event.lane === undefined
          ? (this.runs.get(event.runId) ?? this.begun())
          : this.lanes.get(event.lane);
      case "lane":
        return (
          (event.group === undefined ? undefined : this.lanes.get(event.group.id)) ??
          (this.answering && event.by === "omega" ? this.begun() : this.byHand(event.at))
        );
      case "lane-turn":
      case "lane-end":
        return this.lanes.get(event.id);
      case "job":
        return this.boardOfJob(event);
      default:
        return event.of === undefined ? this.message : this.ownerOf(event.of);
    }
  }

  /** A plan and a script belong to the message, a saved workflow to nobody's: the person started it with a command. */
  private boardOfJob(event: Extract<TeamWatchEvent, { kind: "job" }>): TeamBoardModel | undefined {
    const { id, what, at, steps } = event;
    if (id === PLAN_JOB) return what === undefined ? this.message : this.begun();
    const known = this.lanes.get(id);
    if (known !== undefined || what === undefined) return known;
    return steps.length > 0 ? this.byHand(at) : (this.begun() ?? this.byHand(at));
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

  /**
   * A chat on this machine makes its boards from events, and one that is sent only trees from those. What the agents of a swarm tell each other
   * comes with the tree alone, so a board that has its agents already takes that from it.
   */
  tree(tree: SocietyTree | undefined): void {
    if (tree?.rootId === undefined) return;
    const [first] = tree.messages ?? [];
    if (first !== undefined) lastOf(this.boards, (board) => !board.treeOnly && board.hasAgent(first.from))?.messagesIn(tree, Date.now());
    if (this.place !== undefined) return;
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
        by === undefined ? board === this.message : this.ownerOf(by) === board,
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

  /** A new message is sent: the row about the last team goes. `isAnswered`: it is the one that is being answered already. */
  sent(isAnswered = false): void {
    // One that is written while another is answered waits its turn: until then the row and the key stay with the team at work.
    this.oneWaits = this.answering && !isAnswered;
    if (this.oneWaits) return;
    this.changes += 1;
    delete this.fromBefore;
    this.mayStand = false;
    delete this.ended;
    // The team of the message itself can be there before the message stands in the chat.
    if (this.ofNewest !== this.message) delete this.ofNewest;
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
    if (board.helpers.size + board.jobs.size === 0 && !board.goesOnBeside) {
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
    this.changes += 1;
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
    if (at !== -1) {
      this.changes += board.version + 1;
      this.boards.splice(at, 1);
    }
    if (this.fromBefore === board) delete this.fromBefore;
    if (this.message === board) delete this.message;
    if (this.ofNewest === board) delete this.ofNewest;
    this.leaveOut((one) => one === board);
  }

  private leaveOut(gone: (board: TeamBoardModel) => boolean): void {
    for (const owners of [this.runs, this.lanes, this.besides])
      for (const [id, owner] of owners) if (gone(owner)) owners.delete(id);
    for (const board of this.logs.keys()) if (gone(board)) this.logs.delete(board);
  }

  /** Once nobody on `board` works any more its row stays in the chat until the next message. */
  private settled(board: TeamBoardModel): void {
    if (board.endedAt === undefined || this.shownEnd.has(board)) return;
    this.shownEnd.add(board);
    this.changes += 1;
    this.ended = board;
  }
  private readonly shownEnd = new WeakSet<TeamBoardModel>();

  private log(board: TeamBoardModel, entry: TeamLogEntry): void {
    const log = this.logs.get(board);
    if (this.place === undefined || log === undefined) return;
    if (log.writer === undefined) {
      log.unwritten.push(entry);
      if (entry.k !== "event" && !(entry.k === "watch" && ["lane", "job"].includes(entry.w.kind)))
        return;
      log.writer = new TeamLogWriter(this.place, board.startedAt);
      for (const one of log.unwritten.splice(0)) log.writer.write(one);
      return;
    }
    log.writer.write(entry);
  }
}
