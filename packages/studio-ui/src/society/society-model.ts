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
import { societyControls, type SocietyControlState } from "./society-controls.js";

export interface SocietyScreenState {
  readonly fold: StudioSocietyFold;
  readonly board: SocietyBoardView;
  readonly boardMembers: ReadonlyMap<string, SocietyBoardMember>;
  /** What a person holds or has paused. */
  readonly controls: SocietyControlState;
}

/** What events said was spent. A figure that no event carried is null: not known, which is never a zero. */
export interface SocietyCountedSpend {
  readonly tokens: number | null;
  readonly usd: number | null;
  /** Whether a finished task brought no figure, so the ones here are only a part. */
  readonly partial: boolean;
}

export type SocietyTaskState = "running" | "done" | "failed" | "stopping" | "stopped" | "abandoned";

/** One task a member was given, in the society (`nodeId`) that gave it. */
export interface SocietyMemberTask {
  readonly nodeId: string;
  readonly subtaskId: string | null;
  /** The id the run's controls take; null when the run has no controls. */
  readonly taskId: string | null;
  readonly objective: string | null;
  readonly state: SocietyTaskState;
  /** Whether the member is paused in this task's society: its next task there waits for Resume. */
  readonly paused: boolean;
}

/** What the board model leaves out of a member: what is known of its spend, every task it has, and the swarm's hold. */
export interface SocietyMemberDetail {
  readonly spend: SocietyCountedSpend;
  /** Oldest first. */
  readonly tasks: readonly SocietyMemberTask[];
  /** Whether the society is held, so that nobody gets a new task until a release. */
  readonly held: boolean;
  /** The spend of every member together. */
  readonly societySpend: SocietyCountedSpend;
}

interface BoardCheckpoint {
  readonly position: number;
  readonly society: string | null;
  readonly ledger: MemberLedger;
  readonly snapshot: SocietyBoardSnapshot;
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
  private ledger = new MemberLedger();
  /** Whether the current society has ended: a settled run is judged at its own last event, never at today. */
  private ended = false;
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

  public setItems(items: readonly StudioSocietyFrame[]): this {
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
    const board = this.boardAt(target);
    const state = {
      fold: this.foldModel.at(target),
      board: board.view,
      boardMembers: board.members,
      controls: societyControls(this.items, target),
    };
    this.lastRead = { position: target, state };
    return state;
  }

  private boardAt(position: number): {
    readonly view: SocietyBoardView;
    readonly members: ReadonlyMap<string, SocietyBoardMember>;
  } {
    if (position === this.applied)
      return {
        view: this.board.view({ rows: 40, ...(this.ended ? {} : { now: this.wallClock() }) }),
        members: this.ledger.describe(this.board.members),
      };
    const checkpoint = [...this.checkpoints].reverse().find((entry) => entry.position <= position);
    let board =
      checkpoint === undefined
        ? new SocietyBoardModel(this.boardOptions)
        : SocietyBoardModel.restore(checkpoint.snapshot, this.boardOptions);
    let ledger = checkpoint?.ledger.copy() ?? new MemberLedger();
    let society = checkpoint?.society ?? null;
    const start = checkpoint?.position ?? 0;
    for (let index = start; index < position; index += 1) {
      const frame = this.items[index]!;
      if (frame.society !== society) {
        society = frame.society;
        board = new SocietyBoardModel(this.boardOptions);
        ledger = new MemberLedger();
      }
      applyFrame(board, frame);
      ledger.apply(frame);
    }
    return { view: board.view({ rows: 40 }), members: ledger.describe(board.members) };
  }

  private apply(frame: StudioSocietyFrame): void {
    if (frame.society !== this.society) {
      this.society = frame.society;
      this.board = new SocietyBoardModel(this.boardOptions);
      this.ledger = new MemberLedger();
      this.ended = false;
    }
    if (frame.type === "end") this.ended = true;
    applyFrame(this.board, frame);
    this.ledger.apply(frame);
  }

  private saveCheckpoint(): void {
    this.checkpoints.push({
      position: this.applied,
      society: this.society,
      ledger: this.ledger.copy(),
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
    this.ledger = new MemberLedger();
    this.ended = false;
    this.checkpoints = [];
    this.checkpointEvery = SNAPSHOT_EVERY;
  }
}

function applyFrame(board: SocietyBoardModel, frame: StudioSocietyFrame): void {
  const at = frame.type === "event" ? frame.timestamp : new Date().toISOString();
  if (frame.type === "start") {
    for (const candidate of frame.candidates)
      board.ensureMember(candidate.id, frame.rootNodeId ?? "society", undefined, at);
    return;
  }
  if (frame.type === "bid") {
    // A bid asks for a role; only a roster gives one.
    board.ensureMember(frame.memberId, frame.nodeId ?? "society", undefined, at);
    return;
  }
  if (frame.type === "formed") {
    for (const member of frame.members)
      board.ensureMember(member.memberId, frame.nodeId, { role: member.role }, at);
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

type LedgerTask = Omit<SocietyMemberTask, "paused">;

/** One member's entry. Entries are replaced, never changed, so a checkpoint shares them with the live ledger. */
interface LedgerMember {
  readonly tokens: number | null;
  readonly usd: number | null;
  readonly tasksWithoutTokens: number;
  readonly tasksWithoutUsd: number;
  readonly tasks: readonly LedgerTask[];
  /** The tasks given and not finished: the figures of tasks done at the same time come with the last of them. */
  readonly open: readonly string[];
  /** The societies (node ids) it is paused in: a pause covers one member in one society. */
  readonly pausedIn: readonly string[];
}

const NEW_MEMBER: LedgerMember = {
  tokens: null,
  usd: null,
  tasksWithoutTokens: 0,
  tasksWithoutUsd: 0,
  tasks: [],
  open: [],
  pausedIn: [],
};

const details = new WeakMap<SocietyBoardMember, SocietyMemberDetail>();

/** The detail of a member read from `SocietyScreenState.boardMembers`; undefined for one of any other board. */
export function societyMemberDetail(member: SocietyBoardMember): SocietyMemberDetail | undefined {
  return details.get(member);
}

/** A member's known spend. Without a detail, the board's zero can mean "nobody said", so it counts as not known. */
export function memberSpend(member: SocietyBoardMember): SocietyCountedSpend {
  return (
    details.get(member)?.spend ?? {
      tokens: member.spend.tokens > 0 ? member.spend.tokens : null,
      usd: member.spend.usd > 0 ? member.spend.usd : null,
      partial: false,
    }
  );
}

/** The members' tasks, pauses and reported spend, and the swarm's hold, from the same frames the board folds. */
class MemberLedger {
  private lastFrame = 0;
  private held = false;
  private members = new Map<string, LedgerMember>();

  public copy(): MemberLedger {
    const copy = new MemberLedger();
    copy.lastFrame = this.lastFrame;
    copy.held = this.held;
    copy.members = new Map(this.members);
    return copy;
  }

  public describe(
    boardMembers: ReadonlyMap<string, SocietyBoardMember>,
  ): ReadonlyMap<string, SocietyBoardMember> {
    const societySpend = spendOf([...this.members.values()]);
    for (const [id, boardMember] of boardMembers) {
      const member = this.members.get(id) ?? NEW_MEMBER;
      details.set(boardMember, {
        spend: spendOf([member]),
        tasks: member.tasks.map((task) => ({
          ...task,
          paused: member.pausedIn.includes(task.nodeId),
        })),
        held: this.held,
        societySpend,
      });
    }
    return boardMembers;
  }

  public apply(frame: StudioSocietyFrame): void {
    if (frame.frame <= this.lastFrame) return;
    this.lastFrame = frame.frame;
    if (frame.type !== "event") return;
    const metadata = (frame.metadata ?? {}) as SocietyBoardEventMetadata;
    if (frame.kind === "agent.control") {
      if (metadata.action === "held") this.held = true;
      if (metadata.action === "released") this.held = false;
    }
    const memberId = metadata.memberId ?? metadata.agentId;
    if (memberId === undefined) return;
    const tokens = figure(metadata.tokensDelta, metadata.tokenDelta, metadata.tokens);
    const usd = figure(metadata.usdDelta, metadata.costUsd, metadata.spendUsd, metadata.usd);
    const before = this.members.get(memberId) ?? NEW_MEMBER;
    const member: LedgerMember = {
      ...before,
      tokens: tokens === null ? before.tokens : (before.tokens ?? 0) + tokens,
      usd: usd === null ? before.usd : (before.usd ?? 0) + usd,
    };
    this.members.set(memberId, applyTaskEvent(member, frame, metadata, tokens, usd));
  }
}

function applyTaskEvent(
  member: LedgerMember,
  frame: Extract<StudioSocietyFrame, { type: "event" }>,
  metadata: SocietyBoardEventMetadata,
  tokens: number | null,
  usd: number | null,
): LedgerMember {
  const { nodeId } = frame;
  const known = member.tasks.find((task) => isTask(task, nodeId, metadata));
  const key = JSON.stringify([nodeId, metadata.subtaskId ?? metadata.taskId]);
  const others = member.open.filter((item) => item !== key);
  switch (frame.kind) {
    case "agent.task.delegated":
      return {
        ...member,
        open: [...others, key],
        tasks: withTask(member, nodeId, metadata, "running"),
      };
    case "agent.task.completed": {
      // A stopped member's task also ends as a failed one: it stays stopped.
      const ended = metadata.ok === false ? "failed" : "done";
      const stopped = known?.state === "stopped" || known?.state === "abandoned";
      const last = member.open.includes(key) && others.length === 0;
      return {
        ...member,
        open: others,
        tasksWithoutTokens: member.tasksWithoutTokens + (last && tokens === null ? 1 : 0),
        tasksWithoutUsd: member.tasksWithoutUsd + (last && usd === null ? 1 : 0),
        tasks: stopped ? member.tasks : withTask(member, nodeId, metadata, ended),
      };
    }
    case "agent.control":
      switch (metadata.action) {
        case "paused":
          return {
            ...member,
            pausedIn: [...member.pausedIn.filter((id) => id !== nodeId), nodeId],
            tasks: withTask(member, nodeId, metadata, known?.state ?? "running"),
          };
        case "resumed":
          return { ...member, pausedIn: member.pausedIn.filter((id) => id !== nodeId) };
        case "stopping":
          return {
            ...member,
            pausedIn: member.pausedIn.filter((id) => id !== nodeId),
            tasks: member.tasks.map((task) =>
              task.nodeId === nodeId && task.state === "running"
                ? { ...task, state: "stopping" as const }
                : task,
            ),
          };
        case "stopped":
        case "abandoned":
          return { ...member, tasks: withTask(member, nodeId, metadata, metadata.action) };
        default:
          return member;
      }
    default:
      return member;
  }
}

/** The member's tasks with the one an event names in `state`; a task not seen before is added at the end. */
function withTask(
  member: LedgerMember,
  nodeId: string,
  metadata: SocietyBoardEventMetadata,
  state: SocietyTaskState,
): readonly LedgerTask[] {
  const { taskId, subtaskId } = metadata;
  if (taskId === undefined && subtaskId === undefined && metadata.objective === undefined)
    return member.tasks;
  const known = member.tasks.find((task) => isTask(task, nodeId, metadata));
  const next: LedgerTask = {
    nodeId,
    subtaskId: subtaskId ?? known?.subtaskId ?? null,
    taskId: taskId ?? known?.taskId ?? null,
    objective: metadata.objective ?? known?.objective ?? null,
    state,
  };
  return known === undefined
    ? [...member.tasks, next]
    : member.tasks.map((task) => (task === known ? next : task));
}

function isTask(task: LedgerTask, nodeId: string, metadata: SocietyBoardEventMetadata): boolean {
  if (task.nodeId !== nodeId) return false;
  if (metadata.taskId !== undefined && task.taskId !== null) return task.taskId === metadata.taskId;
  return metadata.subtaskId !== undefined && task.subtaskId === metadata.subtaskId;
}

function spendOf(members: readonly LedgerMember[]): SocietyCountedSpend {
  const sum = (pick: (member: LedgerMember) => number | null): number | null =>
    members.reduce<number | null>((total, member) => {
      const value = pick(member);
      return value === null ? total : (total ?? 0) + value;
    }, null);
  const tokens = sum((member) => member.tokens);
  const usd = sum((member) => member.usd);
  return {
    tokens,
    usd,
    partial:
      usd !== null
        ? members.some((member) => member.tasksWithoutUsd > 0)
        : tokens !== null && members.some((member) => member.tasksWithoutTokens > 0),
  };
}

/** The first finite number, as the board reads it: a negative one counts as none. */
function figure(...values: readonly unknown[]): number | null {
  const value = values.find(
    (item): item is number => typeof item === "number" && Number.isFinite(item),
  );
  return value === undefined || value < 0 ? null : value;
}

export function lastBoardLine(member: SocietyBoardMember): string {
  return member.lines.at(-1)?.text ?? "No activity yet";
}
