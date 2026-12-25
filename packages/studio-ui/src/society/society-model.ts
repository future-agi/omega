import {
  SOCIETY_BOARD_EVENT_PROTOCOL,
  SocietyBoardModel,
  StudioSocietyFoldModel,
  type SocietyBoardEventMetadata,
  type SocietyBoardMember,
  type SocietyBoardModelOptions,
  type SocietyBoardView,
  type SocietyBoardSnapshot,
  type StudioSocietyFrame,
  type StudioSocietyFold,
} from "@omega/studio-protocol/client";

export interface SocietyScreenState {
  readonly fold: StudioSocietyFold;
  readonly board: SocietyBoardView;
  readonly boardMembers: ReadonlyMap<string, SocietyBoardMember>;
  /** Whether the society on screen is over by now, also when an earlier position is shown. */
  readonly over: boolean;
  /** Whether the run is over and its log has no end for this society: it was cut off, and stands as ended here. */
  readonly cutOff: boolean;
}

interface BoardCheckpoint {
  readonly position: number;
  readonly society: string | null;
  readonly snapshot: SocietyBoardSnapshot;
}

interface BoardAt {
  readonly view: SocietyBoardView;
  readonly members: ReadonlyMap<string, SocietyBoardMember>;
}

const SNAPSHOT_EVERY = 256;
const MAX_SNAPSHOTS = 64;
/**
 * Board checkpoints kept for the scrubber. Each holds every member, so at 5,000 members a checkpoint is megabytes: a
 * full set thins to every other one and doubles the interval, so a few checkpoints always span the whole log.
 */
const MAX_BOARD_CHECKPOINTS = 8;

/** Incremental frame state for the Studio board and its historical scrubber. */
export class SocietyScreenModel {
  private readonly boardOptions: SocietyBoardModelOptions;
  private readonly wallClock: () => number;
  private readonly foldModel = new StudioSocietyFoldModel({
    snapshotEvery: SNAPSHOT_EVERY,
    maxSnapshots: MAX_SNAPSHOTS,
  });
  private items: readonly StudioSocietyFrame[] = [];
  private applied = 0;
  private society: string | null = null;
  private board: SocietyBoardModel;
  /** Whether the current society has ended: a settled run is judged at its own last event, never at today. */
  private ended = false;
  /** Whether the run is over, which its log says only when the society could still write its end. */
  private runOver = false;
  private readonly endedSocieties = new Set<string>();
  private checkpoints: BoardCheckpoint[] = [];
  private checkpointEvery = SNAPSHOT_EVERY;
  /** The last state read, so a re-render with no new frame does not clone every member again. */
  private lastRead: { readonly position: number; readonly state: SocietyScreenState } | undefined;

  public constructor(options: SocietyBoardModelOptions = {}) {
    // Every board here replays frames, so its watchdog runs on event time: a member running at a scrubbed position is
    // judged against that position, never against today. The live position alone is judged at the wall clock.
    this.boardOptions = { ...options, watchdogClock: "events" };
    this.wallClock = options.clock ?? options.now ?? Date.now;
    this.board = new SocietyBoardModel(this.boardOptions);
  }

  /** `runOver`: the run is over and `items` is its whole log. */
  public setItems(items: readonly StudioSocietyFrame[], runOver = false): this {
    if (runOver !== this.runOver) this.lastRead = undefined;
    this.runOver = runOver;
    const changedPrefix =
      this.items.length > 0 &&
      (items.length < this.applied ||
        items[0] !== this.items[0] ||
        items[this.applied - 1] !== this.items[this.applied - 1]);
    if (changedPrefix) this.reset();
    if (changedPrefix || items.length !== this.applied) this.lastRead = undefined;
    this.items = items;
    this.foldModel.setItems(items);
    for (let index = this.applied; index < items.length; index += 1) {
      this.apply(items[index]!);
      this.applied = index + 1;
      if (this.applied % this.checkpointEvery === 0) this.saveCheckpoint();
    }
    return this;
  }

  public at(position: number): SocietyScreenState {
    const target = Math.max(0, Math.min(this.applied, Math.floor(position)));
    if (this.lastRead?.position === target) return this.lastRead.state;
    const cutOff = this.runOver && target > 0 && target === this.applied && !this.ended;
    const board = cutOff ? this.cutOffBoard() : this.boardAt(target);
    const fold = this.foldModel.at(target);
    const state = {
      fold: cutOff ? { ...fold, ended: true } : fold,
      board: board.view,
      boardMembers: board.members,
      over: this.runOver || (fold.society !== null && this.endedSocieties.has(fold.society)),
      cutOff,
    };
    this.lastRead = { position: target, state };
    return state;
  }

  /** The latest board, ended. A copy, because a Continue can still add to the live one. */
  private cutOffBoard(): BoardAt {
    const board = SocietyBoardModel.restore(this.board.snapshot(), this.boardOptions).end();
    return { view: board.view({ rows: 40 }), members: board.members };
  }

  private boardAt(position: number): BoardAt {
    if (position === this.applied)
      return {
        view: this.board.view({ rows: 40, ...(this.ended ? {} : { now: this.wallClock() }) }),
        members: this.board.members,
      };
    const checkpoint = [...this.checkpoints].reverse().find((entry) => entry.position <= position);
    let board =
      checkpoint === undefined
        ? new SocietyBoardModel(this.boardOptions)
        : SocietyBoardModel.restore(checkpoint.snapshot, this.boardOptions);
    let society = checkpoint?.society ?? null;
    const start = checkpoint?.position ?? 0;
    for (let index = start; index < position; index += 1) {
      const frame = this.items[index]!;
      if (frame.society !== society) {
        society = frame.society;
        board = new SocietyBoardModel(this.boardOptions);
      }
      applyFrame(board, frame);
    }
    return { view: board.view({ rows: 40 }), members: board.members };
  }

  private apply(frame: StudioSocietyFrame): void {
    if (frame.society !== this.society) {
      this.society = frame.society;
      this.board = new SocietyBoardModel(this.boardOptions);
      this.ended = false;
    }
    if (frame.type === "end") {
      this.ended = true;
      this.endedSocieties.add(frame.society);
    }
    applyFrame(this.board, frame);
  }

  private saveCheckpoint(): void {
    this.checkpoints.push({
      position: this.applied,
      society: this.society,
      snapshot: this.board.snapshot(),
    });
    if (this.checkpoints.length > MAX_BOARD_CHECKPOINTS) {
      this.checkpoints = this.checkpoints.filter((_, index) => index % 2 === 1);
      this.checkpointEvery *= 2;
    }
  }

  private reset(): void {
    this.lastRead = undefined;
    this.items = [];
    this.applied = 0;
    this.society = null;
    this.board = new SocietyBoardModel(this.boardOptions);
    this.ended = false;
    this.endedSocieties.clear();
    this.checkpoints = [];
    this.checkpointEvery = SNAPSHOT_EVERY;
  }
}

function applyFrame(board: SocietyBoardModel, frame: StudioSocietyFrame): void {
  if (frame.type === "start") {
    for (const candidate of frame.candidates)
      board.ensureMember(candidate.id, frame.rootNodeId ?? "society");
    return;
  }
  if (frame.type === "bid") {
    // A bid asks for a role; only a roster gives one.
    board.ensureMember(frame.memberId, frame.nodeId ?? "society");
    return;
  }
  if (frame.type === "formed") {
    for (const member of frame.members)
      board.ensureMember(member.memberId, frame.nodeId, { role: member.role });
    return;
  }
  if (frame.type === "end") {
    board.end();
    return;
  }
  if (frame.type !== "event") return;
  board.apply({
    protocol: SOCIETY_BOARD_EVENT_PROTOCOL,
    runId: frame.runId,
    sequence: frame.sequence,
    timestamp: frame.timestamp,
    kind: frame.kind,
    nodeId: frame.nodeId,
    metadata: frame.metadata as SocietyBoardEventMetadata | null,
  });
}

export function lastBoardLine(member: SocietyBoardMember): string {
  return member.lines.at(-1)?.text ?? "No activity yet";
}
