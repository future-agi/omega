/**
 * The team of one message (pure): who works for whom, what each helper does, how it ended, and what was said.
 *
 * One row is one task of a helper: run + team + helper + part. A helper with two tasks has two rows, and when a whole
 * team starts again its second try has rows of its own. A row with a result never works again; one that gave nothing
 * works again when its helper gets the same task once more. Only a task that was handed over opens a row. A background
 * task is a helper too: it can outlive the message, and then the team does. It has not begun before it had its turn.
 * Nothing here is guessed: an end that was never reported is shown as such, and silence as silence.
 */
import { authoredObjectiveText, SOCIETY_FAILURE_ARTIFACT_MARKERS } from "@omega/core";
import type { SocietyBoardEvent } from "@omega/studio-protocol";
import {
  type LaneGroup,
  PLAN_JOB,
  PLAN_RUN,
  type StepWords,
  type TeamWatchEvent,
  type WatchedHelper,
} from "../../society/member-watch.js";
import type { SocietyMemberWorktree, SocietyTree } from "../../society/contract.js";
import { BoardJobs } from "./board-jobs.js";
import {
  classifyBoardPostTag,
  SWARM_BOARD_RING_CAPACITY,
  TeamFeed,
  type BoardHandoffEntry,
  type TeamMessage,
  type TeamParty,
} from "./team-feed.js";
import { helperName, jobName, nameKey, roleOfId, taskName } from "./team-names.js";
import { ownField } from "../../own-fields.js";
import { agentsWished } from "../approval-orchestration.js";
import type { AgentsWished } from "../agents-wished.js";
import { teamRow, teamText } from "./error-safety.js";
import {
  AGENT,
  couldNotDo,
  countOf,
  doingNow,
  firstSentence,
  IT_WAS_STOPPED,
  limitWords,
  lineCount,
  plainNumber,
  quoted,
  teamClock,
  teamEndOf,
  timeOfDay,
  tokenCount,
  type TeamEndKind,
} from "./team-words.js";

export type HelperState =
  | "needs you"
  | "working"
  | "waiting"
  | "done"
  | "unconfirmed"
  /** It ended well and says itself that it could not do its part, or not all of it. */
  | "could not"
  | "failed"
  | "stopped"
  | "no end"
  | "not begun";

/** After this long without a word from its step the row says so; the helper is still working. */
export const QUIET_AFTER_MS = 60_000;
/** After this long the row of a helper says what it waits for. */
const LONG_WAIT_MS = 30_000;
const NAMED_IN_A_SENTENCE = 5;
/** A step this short is not timed. */
const STEP_TIME_AFTER_MS = 5_000;
/** Two helpers of one role that come within this time get names from their tasks. */
const SAME_MOMENT_MS = 500;
const TASK_CHARS = 400;
const LINE_CHARS = 200;

export interface TeamTokens {
  input: number;
  output: number;
  cached: number;
  /** Requests for which the provider reported no count. */
  unknown: number;
  /** Undefined as soon as one request has no price. */
  usd: number | undefined;
}

export interface TeamStep {
  readonly id: string;
  readonly at: number;
  readonly words: StepWords;
  endedAt?: number;
  ok?: boolean;
  /** What it gave, until older outputs have to go. */
  output?: string;
  /** The lines of it that hold something. */
  lines?: number;
}

/** A card that is open: which helper asks, when that is known, and what for. */
export interface TeamCard {
  readonly id: string;
  readonly what: string;
  readonly by?: WatchedHelper;
}

/** One task of one try. */
export interface TeamHelper {
  readonly id: TeamParty;
  readonly team: TeamGroup;
  readonly memberId: string;
  readonly partId: string | undefined;
  /** What the controls of a run take. */
  taskId: string | undefined;
  name: string;
  readonly role: string | undefined;
  readonly task: string;
  /** What Omega added to the task: what it may do. */
  readonly may: string | undefined;
  readonly handedAt: number;
  /** A background task that has not had its turn yet: nothing of it was sent. */
  queued?: boolean;
  /** When it had its turn; the time before that it only waited. */
  begunAt?: number;
  /** When something was last heard of it. */
  heardAt: number;
  /** How it ended; undefined while it has not. */
  end?: Exclude<HelperState, "needs you" | "working" | "waiting">;
  endedAt?: number;
  /** The end was not reported: a report that comes later still counts. */
  assumed?: boolean;
  /** Why it failed or stopped. */
  reason?: string;
  /** The first sentence of its result, and its lines. */
  sentence?: string;
  resultLines?: number;
  /** You paused it: it goes on with this task and begins no other one. */
  paused?: boolean;
  /** Who asked to stop it: its end is a stop then, whatever the run says about it. */
  stoppedBy?: string;
  /** Its newest words, in a chat that is sent the tree of the team only. */
  says?: string;
  /** Clean live status text from `agent.task.progress`, cleared when a real step starts or the helper ends. */
  activity?: { readonly text: string; readonly at: number };
  /** Latest finding snippet posted by this helper to the swarm board (`board.finding` / `board.message`). */
  finding?: string;
  /** Its question to you that is open. */
  needs?: { readonly id: string; readonly what: string; readonly at: number };
  /** How long its questions to you were open in all: meanwhile it did nothing. */
  waitedMs?: number;
  /** That time before its newest try. */
  waitedBefore?: number;
  /** A helper that works for this one had a question to you: its clock may have stood too, for how long is not known here. */
  belowWaited?: boolean;
  /** When its question to you was closed without your answer. */
  unanswered?: number;
  /** The background task in whose run it works; that task itself has it too. It goes on when the message has ended. */
  readonly lane: string | undefined;
  /** The file its part named. */
  readonly file?: string;
  /** The background task of its swarm, when that goes on beside the chat after its message has ended. */
  readonly beside?: string;
  /** The helpers this one put to work. */
  readonly teams: TeamGroup[];
  /** How often its task was given to it, once that was more than once, and since when the newest try runs. */
  tries?: number;
  triedAt?: number;
  readonly steps: TeamStep[];
  stepCount: number;
  readonly changed: Set<string>;
  /** The git worktree it writes in. Its branch goes when the work of all is joined; one in conflict stays. */
  worktree?: {
    readonly branch: string;
    readonly path?: string;
    readonly is: SocietyMemberWorktree["state"];
  };
  /** What the provider reported for its requests; undefined until the first report. */
  tokens?: TeamTokens;
  model?: string;
  /** Optional reasoning effort level from per-worker routing (`low`, `medium`, `high`, `xhigh`, `max`, etc.). */
  effort?: string;
  /** Optional parent agent id when delegated recursively under another helper. */
  parentId?: string;
  /** Optional explicit nesting depth (0 = coordinator/root, 1 = sub-agent, 2 = sub-sub-agent, ...). */
  depth?: number;
  /** All of its result, when its run handed it over. */
  whole?: string;
  /** Its request to the model is open: since when, or when the last words of the answer came. */
  asks?: { readonly is: "in line" | "sent" | "answers"; readonly at: number };
  /** When the current model request started, and total ms waited on models so active-work endsIn stays honest. */
  askedSince?: number;
  modelWaitedMs?: number;
  modelWaitedBefore?: number;
  /** Its open questions to others, by step. */
  readonly asking: Map<
    string,
    { readonly to: TeamParty; readonly at: number; readonly message: number }
  >;
  /** With whom it talked: questions it asked and answers it gave. */
  readonly asked: Map<TeamParty, number>;
  readonly answered: Map<TeamParty, number>;
}

/** Helpers that belong together: the whole team, a team inside it, or a second try of one. */
export interface TeamGroup {
  readonly id: TeamParty;
  readonly runId: string;
  readonly nodeId: string;
  readonly parent: TeamGroup | undefined;
  /** The helper that put it together. */
  readonly of: TeamHelper | undefined;
  readonly name: string;
  /** What it is for, when that was said. */
  readonly about: string;
  /** Right below Omega: the script or the plan it belongs to. */
  readonly job?: Pick<LaneGroup, "id" | "kind">;
  readonly at: number;
  /** 1 for the first try. */
  readonly attempt: number;
  /** The try before this one, whose rows are closed. */
  readonly before?: TeamGroup;
  readonly helpers: TeamHelper[];
  /** The names its helpers have, and the roles that were used for one. */
  readonly names: Set<string>;
  readonly roles: Set<string>;
  readonly teams: TeamGroup[];
  readonly talk: boolean;
  readonly helperLimitMs: number | undefined;
  /** When Omega ends the whole team, as long as none of it had a question to you. */
  readonly endsAt: number | undefined;
  /** One of it had a question to you. The clock of the team stands while all who work wait for you. */
  hasWaited?: boolean;
  /** Why the whole run was ended, when Omega recorded that. */
  stopped?: string;
}

/** Steps that keep their own row in memory: of one helper, and of all together. */
const STEPS_OF_ONE = 500;
const STEPS_OF_ALL = 20_000;
/** Characters of all outputs of one team in memory, and of one. */
const OUTPUT_CHARS_KEPT = 4_000_000;
const OUTPUT_CHARS = 200_000;

export interface TeamCounts {
  readonly needsYou: number;
  readonly working: number;
  readonly waiting: number;
  readonly done: number;
  /** Ended, and say themselves that they could not do all of it. */
  readonly couldNot: number;
  readonly failed: number;
  readonly stopped: number;
  /** Helpers that were stopped before their turn came. */
  readonly notBegun: number;
  readonly all: number;
}

/** `closed`: Omega was closed, or killed, while the team worked. */
/** A swarm of the same answer that waits for the one before it. */
export interface SwarmInLine {
  readonly id: string;
  readonly at: number;
  readonly name: string | undefined;
  readonly about: string;
  readonly tasks: number;
  /** Its turn has come, and its first agent is not there yet. */
  begins?: true;
}

export type TeamEndHow = "ended" | "stopped by you" | "failed" | "closed";

/** The run and the group in which background tasks stand. */
const BACKGROUND = PLAN_RUN;
const YOU_STOPPED = "you stopped it";
/** Before the number of a team that does a task of the plan; background tasks have an id there. */
const A_TEAM = "team ";

/** A part of a run that was told before anybody had it. */
interface ToldPart {
  /** The id of its first helper, given now: who opens it while it waits still has it open when it begins. */
  readonly id: TeamParty;
  readonly name: string;
  readonly task: string;
  readonly file?: string;
  waits?: TeamHelper;
}
type Tasks = Extract<TeamWatchEvent, { kind: "tasks" }>;
type Way = Extract<TeamWatchEvent, { kind: "forming" }>;
type Asked = Omit<Extract<TeamWatchEvent, { kind: "ask" }>, "kind">;

export class TeamBoardModel {
  /** What the person asked for; the title of the board. */
  readonly job: string;
  readonly startedAt: number;
  /** No message began it: these are background tasks that the person started. */
  readonly byHand: boolean;
  /** The message is over. The team ends with it, or when its last background task does. */
  over?: { readonly at: number; readonly how: TeamEndHow };
  endedAt?: number;
  endedHow?: TeamEndHow;
  /** The first sentence of Omega's answer. */
  answer?: string;
  /** A question of Omega itself, or of a helper whose name is not known, waits for you since then. */
  omegaAsks?: { readonly at: number };
  readonly feed = new TeamFeed();
  /** Bounded live inter-agent board findings & handoffs (deduplicated across SocietyBoardEvent and SocietyTree.messages). */
  readonly boardFeed: BoardHandoffEntry[] = [];
  private boardSeq = 0;
  private readonly seenBoardEntries = new Set<string>();
  /** The teams right below Omega. */
  readonly roots: TeamGroup[] = [];
  readonly helpers = new Map<TeamParty, TeamHelper>();
  /** Who has changed a file, or does so now, by its path. */
  readonly writers = new Map<string, Set<TeamHelper>>();
  /** Swarms that wait for their turn, in the order they get it. */
  readonly inLine: SwarmInLine[] = [];
  /** Set once Omega began to put a team together. */
  formingAt?: number;
  /** When the model last answered anybody of this message, or was first asked. */
  heardAt?: number;
  /** You hold the team: who works goes on, nobody begins a new task. */
  held = false;
  /** False once a way was used whose helpers cannot ask each other. */
  talk = true;
  /** This chat is sent the tree of the team only, no events: what they say does not reach it. */
  treeOnly = false;
  /** All requests of the message: those of the helpers and Omega's own. */
  tokens?: TeamTokens;
  planPays = false;
  /** Counts every change, so a drawing knows when it is old. */
  version = 0;
  /** The most of them that worked at the same time. */
  mostAtOnce = 0;
  /** How many may work at the same time, as the newest team said it. */
  atOnce?: number;
  /** The person let only the first ones start, of so many. */
  firstOf?: number;
  /** They said no to agents, or to more of them. */
  saidNo = false;
  private readonly openRows = new Set<TeamHelper>();
  /** Its workflows, plans and scripts, with their steps. */
  readonly jobs = new BoardJobs((what, name) =>
    what === "plan" ? this.planName : this.jobCalled(name, "Script", true),
  );

  private readonly groups = new Map<string, TeamGroup>();
  private readonly groupById = new Map<TeamParty, TeamGroup>();
  /** The newest row of each run + team + helper + part. */
  private readonly newest = new Map<string, TeamHelper>();
  /** The rows of each helper + part, whichever team: what reports of a run are looked up in. */
  private readonly byHelper = new Map<string, TeamHelper[]>();
  /** The rows of each helper of a team, whichever part. */
  private readonly byMember = new Map<string, TeamHelper[]>();
  /** Helpers that somebody spoke to before they had a task: they have no row yet. */
  private readonly strangers = new Map<TeamParty, string>();
  private readonly namedByRole = new Set<TeamHelper>();
  private readonly sequences = new Map<string, number>();
  private readonly outputs: TeamStep[] = [];
  private outputChars = 0;
  private readonly cards = new Map<
    string,
    { readonly helper: TeamHelper | undefined; readonly at: number; answered?: true }
  >();
  private readonly ways: Way[] = [];
  private readonly runWays = new Map<string, Way | undefined>();
  /** The ways of swarms that go on beside the chat and are not over. */
  private readonly besides = new Map<string, Way>();
  /** Into how many tasks a run has cut its job, and the helpers that began one. */
  private readonly plans = new Map<
    string,
    { readonly tasks: number; readonly begun: Set<string> }
  >();
  /** What a run has told of its parts and of itself, by its id. */
  private readonly runsTold = new Map<
    string,
    {
      readonly parts: ReadonlyMap<string, ToldPart>;
      readonly job?: string;
      readonly about?: string;
    }
  >();
  private partsTold = 0;
  /** The names of the jobs of this message, each as {@link nameKey}. */
  private readonly jobNames = new Set<string>();
  private planCalled?: string;
  /** The runs whose work is over: no second try comes any more. */
  private readonly runsOver = new Set<string>();
  /** The plan that Omega laid aside for another team. It counts again when somebody works on it again. */
  private aside?: { readonly tasks: number; readonly begun: Set<string> };
  /** Parts of a run that began before it said how many there are. */
  private readonly early = new Map<string, Set<string>>();
  /** The try that is under way, with the number of its message in the feed. */
  private tries = new Map<TeamParty, number>();
  private gap?: TeamMessage;

  constructor(job: string, startedAt: number, byHand = false) {
    this.job = job;
    this.startedAt = startedAt;
    this.byHand = byHand;
    if (byHand) this.over = { at: startedAt, how: "ended" };
    else if (job !== "")
      this.feed.add({ at: startedAt, kind: "wish", from: "you", to: ["omega"], text: job });
  }

  /** Omega answered while background tasks still worked: what came out of them is not in its answer. */
  get answeredBefore(): boolean {
    return this.over !== undefined && this.endedAt !== undefined && this.endedAt > this.over.at;
  }

  /** How many agents the person asked for, in the message that began this team. */
  get wished(): AgentsWished | undefined {
    if (this.byHand) return undefined;
    this.asked ??= { wish: agentsWished(this.job) };
    return this.asked.wish;
  }
  private asked?: { readonly wish: AgentsWished | undefined };

  /** The tasks of the plan, by their ids, on which a team works now. A background task has a state of its own. */
  private readonly planned = new Map<string, string>();
  get inHand(): readonly string[] {
    return [...this.planned.values()];
  }

  /** Omega cut the work into tasks itself, before it gave any of them out. */
  get hasPlan(): boolean {
    return this.plans.has(PLAN_RUN);
  }

  /** True to the rows after every change of one: who works now counts, whoever waits for its turn does not. */
  private counted(row: TeamHelper | undefined): void {
    if (row === undefined) return;
    if (row.end !== undefined || row.queued === true) this.openRows.delete(row);
    else this.openRows.add(row);
    this.mostAtOnce = Math.max(this.mostAtOnce, this.openRows.size);
  }

  /** Whether there is anything of a team to show. */
  get exists(): boolean {
    return this.formingAt !== undefined || this.helpers.size > 0;
  }

  /** Tasks that are known and have not begun. */
  get toBegin(): number {
    let left = 0;
    for (const { tasks, begun } of this.plans.values()) left += Math.max(0, tasks - begun.size);
    return left;
  }

  /** How many tasks of one run are known and have not begun. */
  toBeginOf(runId: string): number {
    const plan = this.plans.get(runId);
    return plan === undefined ? 0 : Math.max(0, plan.tasks - plan.begun.size);
  }

  /** The parts of the run of `group` that nobody has begun, as those who will do them. They stand in no list of this board. */
  *waitingIn(group: TeamGroup): Generator<TeamHelper> {
    const begun = this.plans.get(group.runId)?.begun;
    for (const [partId, part] of this.runsTold.get(group.runId)?.parts ?? [])
      if (begun?.has(partId) !== true) yield (part.waits ??= waitingRow(part, partId, group));
  }

  /** What a run says that all of it is for. */
  aboutOf(group: TeamGroup): string {
    return this.runsTold.get(group.runId)?.about ?? "";
  }

  /** The name of the plan of this message, also before anybody works on it. */
  get planName(): string {
    this.planCalled ??= this.jobCalled(this.byHand ? "" : this.job, "Plan");
    return this.planCalled;
  }

  /** Whether nothing more comes from the work `group` belongs to: no second try, and no other task of its plan. */
  isOver({ runId, job }: Pick<TeamGroup, "runId" | "job">): boolean {
    if (this.endedAt !== undefined) return true;
    if (job?.kind === "plan") return this.over !== undefined && this.toBeginOf(PLAN_RUN) === 0;
    // A swarm beside the chat is over when its own run is, not with the message.
    const way = this.runWays.get(runId);
    if (way?.beside !== undefined && way.way !== undefined && this.besides.has(way.way))
      return this.runsOver.has(runId);
    return this.over !== undefined || this.runsOver.has(runId);
  }

  /** Whether a swarm of it goes on beside the chat. */
  get goesOnBeside(): boolean {
    return this.besides.size > 0;
  }

  /** Whether the team announced as `way` belongs here. */
  isMade(way: string): boolean {
    return this.besides.has(way);
  }

  helper(id: TeamParty): TeamHelper | undefined {
    return this.helpers.get(id);
  }

  /** The announcement that a team came from. */
  wayOf({ runId }: TeamGroup): string | undefined {
    return this.runWays.get(runId)?.way;
  }

  /** Whether the helper of a run stands here. */
  knows({ teamId, memberId, partId }: WatchedHelper): boolean {
    const rows = this.byHelper.get(`${memberId} ${partId ?? ""}`);
    return (
      rows !== undefined &&
      (teamId === undefined || rows.some(({ team }) => team.nodeId === teamId))
    );
  }

  /** Who gave the helpers of `group` their work. */
  bossOf(group: TeamGroup): TeamParty {
    return (
      group.of?.id ??
      (group.parent !== undefined
        ? group.id
        : group.runId === BACKGROUND && this.byHand
          ? "you"
          : "omega")
    );
  }

  group(id: TeamParty): TeamGroup | undefined {
    return this.groupById.get(id);
  }

  /** `Login reader`; with the leader behind it when two teams have one of the same name. */
  nameOf(party: TeamParty, withTeam = false): string {
    if (party === "you") return "you";
    if (party === "omega") return "Omega";
    const helper = this.helpers.get(party);
    if (helper === undefined)
      return this.groupById.get(party)?.name ?? this.strangers.get(party) ?? "an agent";
    const twice =
      withTeam &&
      this.groupById.size > 1 &&
      [...this.groupById.values()].some(
        (group) =>
          group !== helper.team &&
          group.attempt === helper.team.attempt &&
          group.helpers.some((other) => other.name === helper.name),
      );
    return twice ? `${helper.name}, ${helper.team.of?.name ?? helper.team.name}` : helper.name;
  }

  /** Interface Contract #8: accept SocietyBoardEvent (including `board.finding` | `board.message`). */
  event(event: SocietyBoardEvent): void {
    this.apply(event);
  }

  /** Direct SocietyBoard message hook (`{ from, to, text, at }`) into the live inter-agent handoff feed. */
  onMessage(input: {
    readonly from: string;
    readonly to?: string;
    readonly text?: string;
    readonly content?: string;
    readonly at?: number;
    readonly kind?: "finding" | "handoff";
    readonly topic?: string;
  }): void {
    const content = (input.content ?? input.text ?? "").trim();
    if (content.length === 0) return;
    const from = input.from.trim() || "agent";
    const to = (input.to?.trim() ?? "") || "board";
    const kind =
      input.kind ??
      (to.toLowerCase() === "board" || to.toLowerCase() === "all" ? "finding" : "handoff");
    this.recordBoardHandoff({
      at: input.at ?? Date.now(),
      kind,
      from,
      to,
      content,
      ...(input.topic !== undefined ? { topic: input.topic } : {}),
    });
  }

  /** Most recent bounded live board handoffs (oldest → newest). */
  recentBoardFeed(limit = 4): readonly BoardHandoffEntry[] {
    const cap = Math.max(0, Math.floor(limit));
    return cap === 0 ? [] : this.boardFeed.slice(-cap);
  }

  private findHelperByLabel(ref: string): TeamHelper | undefined {
    const direct = this.helpers.get(ref);
    if (direct !== undefined) return direct;
    const lower = ref.toLowerCase();
    for (const helper of this.helpers.values()) {
      if (
        helper.memberId.toLowerCase() === lower ||
        helper.partId?.toLowerCase() === lower ||
        helper.name.toLowerCase() === lower
      ) {
        return helper;
      }
    }
    return undefined;
  }

  private recordBoardHandoff(input: {
    readonly at: number;
    readonly kind: "finding" | "handoff";
    readonly from: string;
    readonly to: string;
    readonly content: string;
    readonly topic?: string;
  }): void {
    const cleanFrom = teamRow(input.from, 64) || "agent";
    const cleanTo = teamRow(input.to, 64) || "board";
    const cleanContent = teamRow(input.content, LINE_CHARS);
    if (cleanContent.length === 0) return;
    const dedupeKey = `${cleanFrom}\u0000${cleanTo}\u0000${cleanContent}\u0000${input.at}`;
    if (this.seenBoardEntries.has(dedupeKey)) return;
    this.seenBoardEntries.add(dedupeKey);
    if (this.seenBoardEntries.size > 400) {
      const oldest = this.seenBoardEntries.values().next().value;
      if (oldest !== undefined) this.seenBoardEntries.delete(oldest);
    }

    this.version += 1;
    this.boardSeq += 1;
    const tag = classifyBoardPostTag({ kind: input.kind, content: cleanContent });
    const entry: BoardHandoffEntry = {
      no: this.boardSeq,
      at: input.at,
      kind: input.kind,
      from: cleanFrom,
      to: cleanTo,
      content: cleanContent,
      ...(input.topic !== undefined && input.topic.length > 0
        ? { topic: teamRow(input.topic, 64) }
        : {}),
      ...(tag !== undefined ? { tag } : {}),
    };
    this.boardFeed.push(entry);
    if (this.boardFeed.length > SWARM_BOARD_RING_CAPACITY) {
      this.boardFeed.splice(0, this.boardFeed.length - SWARM_BOARD_RING_CAPACITY);
    }

    const fromHelper = this.findHelperByLabel(cleanFrom);
    if (fromHelper !== undefined) {
      fromHelper.heardAt = Math.max(fromHelper.heardAt, input.at);
      fromHelper.finding = cleanContent;
    }
    const toHelper =
      cleanTo.toLowerCase() === "board" ? undefined : this.findHelperByLabel(cleanTo);
    const fromParty = fromHelper?.id ?? cleanFrom;
    const toParty = toHelper?.id ?? cleanTo;
    if (fromHelper === undefined && !this.strangers.has(fromParty)) {
      this.strangers.set(fromParty, cleanFrom);
    }
    if (
      toHelper === undefined &&
      toParty !== "you" &&
      toParty !== "omega" &&
      !this.strangers.has(toParty)
    ) {
      this.strangers.set(toParty, cleanTo);
    }
    this.feed.add({
      at: input.at,
      kind: input.kind,
      from: fromParty,
      to: [toParty],
      text: cleanContent,
      ...(entry.topic !== undefined ? { note: entry.topic } : {}),
    });
  }

  apply(event: SocietyBoardEvent): void {
    const last = this.sequences.get(event.runId);
    if (last !== undefined && event.sequence <= last) return;
    this.sequences.set(event.runId, event.sequence);
    this.version += 1;
    const data = event.metadata ?? {};
    const parsed = Date.parse(event.timestamp);
    const at = Number.isFinite(parsed) ? parsed : Date.now();
    const text = (key: string): string | undefined => {
      const value: unknown = ownField(data, key);
      return typeof value === "string" && value !== "" ? value : undefined;
    };
    const memberId = text("memberId");
    const lane = text("lane");
    // After the message only its background tasks and the swarms beside the chat can give out work.
    if (
      this.over !== undefined &&
      lane === undefined &&
      text("beside") === undefined &&
      event.kind === "agent.task.delegated"
    )
      return;
    switch (event.kind) {
      case "agent.society.expanded":
        this.expand(
          event,
          at,
          text("parentId"),
          text("goal") ?? "",
          text("trigger") === "grow-on-struggle",
        );
        return;
      case "agent.task.delegated":
        // Without a helper it only says that a team got its order.
        if (memberId !== undefined) {
          const rawDepth: unknown = ownField(data, "depth");
          const depth =
            typeof rawDepth === "number" && Number.isFinite(rawDepth) && rawDepth >= 0
              ? Math.floor(rawDepth)
              : undefined;
          this.handOver(
            event,
            at,
            memberId,
            text("subtaskId"),
            text("taskId"),
            text("objective") ?? "",
            text("role"),
            lane,
            {
              model: text("model"),
              effort: text("effort") ?? text("reasoningEffort"),
              parentId: text("parentId") ?? text("parentMemberId") ?? text("parentAgentId"),
              depth,
            },
          );
        }
        return;
      case "agent.task.progress": {
        const row =
          memberId === undefined ? undefined : this.openRow(event, memberId, text("subtaskId"));
        if (row !== undefined) {
          row.heardAt = Math.max(row.heardAt, at);
          const model = text("model");
          if (model !== undefined) row.model = model;
          const effort = text("effort") ?? text("reasoningEffort");
          if (effort !== undefined) row.effort = effort;
          const line = progressActivity(text("text") ?? text("detail") ?? text("line"));
          if (line !== undefined) row.activity = { text: line, at };
        }
        return;
      }
      case "agent.task.completed": {
        const row =
          memberId === undefined ? undefined : this.openRow(event, memberId, text("subtaskId"));
        if (row !== undefined) this.finish(row, at, data.ok === true, text("summary") ?? "");
        return;
      }
      case "agent.control":
        this.controlled(
          at,
          text("action"),
          text("actor"),
          memberId === undefined
            ? undefined
            : (this.openRow(event, memberId, text("subtaskId")) ?? this.byTaskId(text("taskId"))),
          text("note"),
        );
        return;
      case "agent.negotiation.updated":
        this.checked(
          event,
          at,
          text("kind"),
          data.verifiedOk === true,
          text("reason"),
          text("escalationReason"),
        );
        return;
      case "board.finding":
      case "board.message": {
        const from =
          text("from") ??
          text("author") ??
          text("sender") ??
          memberId ??
          text("agentId") ??
          "agent";
        const defaultTo = event.kind === "board.finding" ? "board" : (text("channel") ?? "board");
        const to =
          text("to") ?? text("recipient") ?? text("target") ?? text("channel") ?? defaultTo;
        const content =
          text("content") ??
          text("text") ??
          text("finding") ??
          text("message") ??
          text("summary") ??
          text("body") ??
          text("detail");
        const topic = text("topic") ?? text("key");
        if (content !== undefined) {
          const kind =
            event.kind === "board.finding" ||
            to.toLowerCase() === "board" ||
            to.toLowerCase() === "all"
              ? "finding"
              : "handoff";
          this.recordBoardHandoff({
            at,
            kind,
            from,
            to,
            content,
            ...(topic !== undefined ? { topic } : {}),
          });
        }
        return;
      }
      default:
        // `agent.mesh.message` is a form that Omega fills in when a part ends: no helper wrote it.
        return;
    }
  }

  /** What the runs of the helpers themselves report. */
  watch(event: TeamWatchEvent): void {
    this.version += 1;
    if (event.kind === "job") {
      this.jobs.tell(event);
      if (event.end !== undefined)
        this.closeWhenDone(event.at, event.end.how === "stopped" ? "stopped by you" : "ended");
      return;
    }
    if (event.kind === "forming") {
      this.jobs.teamBegins(event.way, event.node, event.at);
      if (event.lane === undefined) this.formingAt ??= event.at;
      this.heardAt = Math.max(this.heardAt ?? 0, event.at);
      this.ways.push(event);
      if (event.beside !== undefined && event.way !== undefined) this.besides.set(event.way, event);
      if (event.atOnce !== undefined) this.atOnce = event.atOnce;
      if (event.node !== undefined && event.way !== undefined)
        this.planned.set(event.way, event.node);
      if (event.planned === true && this.aside !== undefined && !this.hasPlan) {
        this.plans.set(PLAN_RUN, this.aside);
        delete this.aside;
      }
      const plan = this.plans.get(PLAN_RUN);
      if (event.planned === true) plan?.begun.add(`${A_TEAM}${plan.begun.size}`);
      // Another team begins: Omega has laid its plan aside, and nobody comes for the tasks of it that are left.
      else if (event.lane === undefined && plan !== undefined) {
        this.aside = plan;
        this.plans.delete(PLAN_RUN);
      }
      return;
    }
    if (event.kind === "first-only") {
      this.firstOf = event.asked;
      return;
    }
    if (event.kind === "in-line") {
      this.inLine.push({
        id: event.id,
        at: event.at,
        name: event.name === undefined ? undefined : teamRow(event.name, LINE_CHARS),
        about: teamRow(purposeOf(event.about), LINE_CHARS),
        tasks: event.tasks,
      });
      return;
    }
    if (event.kind === "in-line-over") {
      const at = this.inLine.findIndex(({ id }) => id === event.id);
      if (at === -1) return;
      // Its row stays until its first agent takes the place.
      if (event.begins) this.inLine[at]!.begins = true;
      else this.inLine.splice(at, 1);
      return;
    }
    if (event.kind === "said-no") {
      this.saidNo = true;
      return;
    }
    if (event.kind === "forming-over") {
      this.planned.delete(event.way);
      this.jobs.teamOver(event.way);
      this.besides.delete(event.way);
      const at = this.ways.findIndex((one) => one.way === event.way);
      if (at === -1) {
        for (const [runId, way] of this.runWays)
          if (way?.way === event.way) this.runsOver.add(runId);
        // It did come to be. Whoever of it has reported no end by now will not any more.
        for (const row of this.helpers.values())
          if (this.runWays.get(row.team.runId)?.way === event.way)
            this.settle(row, event.at, "ended");
        this.closeWhenDone(event.at, "ended");
        return;
      }
      // It never came to be, and nobody is put together now unless another one was announced.
      this.ways.splice(at, 1);
      this.nextIsHere();
      if (this.helpers.size === 0 && this.ways.length === 0) delete this.formingAt;
      this.closeWhenDone(event.at, "ended");
      return;
    }
    if (event.kind === "tasks") {
      this.plans.set(event.runId, {
        tasks: event.tasks,
        begun: this.early.get(event.runId) ?? new Set(),
      });
      this.early.delete(event.runId);
      this.hears(event);
      return;
    }
    if (event.kind === "lane") {
      const group = this.groupFor(
        BACKGROUND,
        event.group?.id ?? BACKGROUND,
        event.at,
        undefined,
        "",
        false,
        undefined,
        event.group,
      );
      const key = rowKey(BACKGROUND, BACKGROUND, event.id, undefined);
      this.plans.get(PLAN_RUN)?.begun.add(event.id);
      this.give(key, group, event.at, {
        memberId: event.id,
        objective: event.task,
        role: event.role,
        lane: event.within ?? event.id,
        called: event.name,
      });
      const row = this.newest.get(key);
      if (row !== undefined) {
        row.queued = true;
        this.jobs.joins(row, event);
      }
      this.counted(row);
      return;
    }
    if (event.kind === "lane-turn") {
      const row = this.newest.get(rowKey(BACKGROUND, BACKGROUND, event.id, undefined));
      if (row !== undefined && row.end === undefined) begins(row, event.at);
      this.counted(row);
      return;
    }
    if (event.kind === "lane-end") {
      this.laneEnded(event);
      return;
    }
    if (event.kind === "usage") {
      this.heardAt = Math.max(this.heardAt ?? 0, event.at);
      this.tokens = added(this.tokens, event);
      this.planPays = event.planPays === true;
      const helper = event.of === undefined ? undefined : this.watchedRow(event.of);
      if (helper !== undefined) {
        begins(helper, event.at);
        this.counted(helper);
        helper.tokens = added(helper.tokens, event);
        helper.model = event.model;
        helper.heardAt = Math.max(helper.heardAt, event.at);
      }
      return;
    }
    const row = this.watchedRow(event.of);
    if (row === undefined) return;
    if (event.kind === "worktree") {
      // Most of it is told when the agent has ended: nothing begins again, and nothing was heard of it.
      const { branch, path, is } = event;
      row.worktree = { branch, ...(path === undefined ? {} : { path }), is };
      return;
    }
    begins(row, event.at);
    this.counted(row);
    if (event.kind === "asks") {
      if (event.is === "over") {
        if (row.askedSince !== undefined) {
          row.modelWaitedMs = (row.modelWaitedMs ?? 0) + Math.max(0, event.at - row.askedSince);
          delete row.askedSince;
        }
        delete row.asks;
      } else {
        row.askedSince ??= event.at;
        row.asks = { is: event.is, at: event.at };
        clocksMayStand(row.team);
      }
      // That a request goes out is nothing that was heard of the helper.
      if (event.is === "sent" || event.is === "in line") return;
    }
    row.heardAt = Math.max(row.heardAt, event.at);
    if (event.kind === "asks") return;
    if (event.kind === "retry") {
      row.tries = Math.max(row.tries ?? 1, event.attempt);
      delete row.asks;
      delete row.askedSince;
      return;
    }
    if (event.kind === "result") {
      row.whole = event.text;
      return;
    }
    if (event.kind === "ask") {
      this.ask(row, event);
      return;
    }
    if (event.kind === "ask-end") {
      this.askEnded(row, event);
      return;
    }
    // A step that was refused before it began has no beginning of its own.
    const step =
      lastOf(row.steps, (one) => one.id === event.id) ??
      this.addStep(row, {
        id: event.id,
        at: event.at,
        words: { ...event.words, subject: teamRow(event.words.subject, LINE_CHARS) },
      });
    const file = event.file === undefined ? undefined : teamRow(event.file, LINE_CHARS);
    if (event.kind === "step") {
      delete row.activity;
      if (file !== undefined) this.writersOf(file).add(row);
      return;
    }
    step.endedAt = event.at;
    step.ok = event.ok;
    this.keepOutput(step, event.output);
    if (file === undefined) return;
    if (event.ok) row.changed.add(file);
    if (row.changed.has(file)) this.writersOf(file).add(row);
    else this.writersOf(file).delete(row);
  }

  /** The names of all parts are given at once, when they are told, and nobody is called something else later. */
  private hears({ runId, names = [], job, about }: Tasks): void {
    if (runId === PLAN_RUN) {
      this.planCalled ??= this.jobCalled(job ?? about ?? this.job, "Plan", job !== undefined);
      return;
    }
    if (names.length === 0 && this.runsTold.has(runId)) return;
    const taken = new Set<string>();
    const parts = new Map<string, ToldPart>();
    let before: string | undefined;
    for (const { id, name: task, file } of names) {
      const name = helperName(
        {
          task,
          part: teamText(id),
          taken,
          ...(file !== undefined ? { file } : {}),
          ...(before !== undefined ? { taskBefore: before } : {}),
        },
        false,
      );
      taken.add(nameKey(name));
      before = task;
      this.partsTold += 1;
      parts.set(id, {
        id: `p${this.partsTold}`,
        name,
        task,
        ...(file !== undefined ? { file } : {}),
      });
    }
    this.runsTold.set(runId, {
      parts,
      ...(job !== undefined ? { job } : {}),
      ...(about !== undefined ? { about } : {}),
    });
  }

  private jobCalled(text: string, otherwise: string, isChosen = false): string {
    const name = jobName(text, this.jobNames, otherwise, isChosen);
    this.jobNames.add(nameKey(name));
    return name;
  }

  /** What the work right below Omega is called, from its first moment on. */
  private nameOfRoot(runId: string, about: string, job: LaneGroup | undefined): string {
    const known = this.jobs.get(job?.id ?? "");
    if (known !== undefined) return known.name;
    if (job?.kind === "plan") {
      this.planCalled ??= this.jobCalled(job.name ?? (this.byHand ? "" : this.job), "Plan");
      return this.planCalled;
    }
    if (job !== undefined) return this.jobCalled(job.name ?? "", "Script", true);
    if (runId === BACKGROUND) return "In the background";
    const told = this.runsTold.get(runId);
    return this.jobCalled(
      told?.job ?? told?.about ?? (about === "" ? this.job : about),
      "Swarm",
      told?.job !== undefined,
    );
  }

  private writersOf(file: string): Set<TeamHelper> {
    const known = this.writers.get(file);
    if (known !== undefined) return known;
    const writers = new Set<TeamHelper>();
    this.writers.set(file, writers);
    return writers;
  }

  /** The cards that are open now: whose helper is known stands there with its name, any other is Omega's own. */
  openCards(cards: readonly TeamCard[], at: number): void {
    const open = new Set(cards.map((card) => card.id));
    for (const [id, { helper, answered }] of this.cards) {
      if (open.has(id)) continue;
      this.cards.delete(id);
      if (helper?.needs?.id === id) {
        questionCloses(helper, at);
        if (answered === undefined) helper.unanswered = at;
      }
      this.version += 1;
    }
    for (const { id, what, by } of cards) {
      if (this.cards.has(id)) continue;
      const helper = by === undefined ? undefined : this.watchedRow(by);
      this.cards.set(id, { helper, at });
      this.version += 1;
      if (helper === undefined || helper.end !== undefined) continue;
      begins(helper, at);
      helper.needs ??= { id, what: teamRow(what, LINE_CHARS), at };
      clocksMayStand(helper.team);
      this.feed.add({ at, kind: "needs", from: helper.id, to: ["you"], text: what });
    }
    const own = [...this.cards.values()].find(({ helper }) => helper === undefined);
    if (own === undefined) delete this.omegaAsks;
    else this.omegaAsks = { at: own.at };
  }

  /** In a team of another day: its file was full, and what came after that is missing. */
  leftOut(at: number, messages?: number, steps?: number): void {
    this.version += 1;
    this.gap ??= this.feed.add({ at, kind: "gap", from: "omega", to: [], text: "" });
    const counts = [
      ...(messages === undefined || messages === 0 ? [] : [countOf(messages, "message")]),
      ...(steps === undefined || steps === 0 ? [] : [countOf(steps, "step")]),
    ];
    this.gap.note =
      counts.length === 0
        ? "From here on only the results are kept, the file of this team was full"
        : `${counts.join(" and ")} from here on ${messages === 1 && steps === 0 ? "is" : "are"} not kept, the file of this team was full`;
  }

  /** The person's answer to a card of a helper; false when the card is not one of this team. */
  answered(id: string, words: string, at: number): boolean {
    const card = this.cards.get(id);
    if (card === undefined) return false;
    card.answered = true;
    const { helper } = card;
    // An answer after its end reached nobody.
    if (helper !== undefined && helper.end === undefined)
      this.feed.add({ at, kind: "allowed", from: "you", to: [helper.id], text: "", note: words });
    return true;
  }

  private keepOutput(step: TeamStep, output: string): void {
    step.output = output.length > OUTPUT_CHARS ? `${output.slice(0, OUTPUT_CHARS)}\n…` : output;
    step.lines = lineCount(step.output);
    this.outputs.push(step);
    this.outputChars += step.output.length;
    while (this.outputChars > OUTPUT_CHARS_KEPT) {
      const oldest = this.outputs.shift();
      if (oldest === undefined) break;
      this.outputChars -= oldest.output?.length ?? 0;
      delete oldest.output;
    }
  }

  /** The message is over: whoever reported no end gets the words for it. Its background tasks go on. */
  end(at: number, how: TeamEndHow, answer?: string): void {
    if (this.over !== undefined) return;
    this.version += 1;
    this.over = { at, how };
    delete this.omegaAsks;
    // Omega has answered without it. After a stop or a failure it stays: the person asked for it and it never began.
    if (how === "ended") this.inLine.length = 0;
    // Omega began no background task of its plan and has answered: it laid the plan aside, and nothing of it is left over.
    // Nor is it when all helpers were done before the answer: the rest was in its own hands, and no helper is missing.
    const plan = this.plans.get(PLAN_RUN);
    if (how === "ended" && plan !== undefined)
      if (
        [...plan.begun].every((one) => one.startsWith(A_TEAM)) ||
        [...this.helpers.values()].every((row) => row.end === "done")
      )
        this.plans.delete(PLAN_RUN);
    for (const row of this.helpers.values()) {
      if (goesOnAlone(row)) continue;
      this.settle(row, at, how);
      // It ended with the stop a moment before the message did.
      if (how === "stopped by you" && row.reason === IT_WAS_STOPPED) row.reason = YOU_STOPPED;
    }
    this.jobs.messageEnded(at, how);
    if (answer !== undefined && answer !== "") {
      this.answer = teamRow(firstSentence(answer), LINE_CHARS);
      const [, notice = ""] = /^\s*(_[^_\n]+_)[ \t]*\n/u.exec(answer) ?? [];
      const text =
        notice === "" ? answer : `${answer.replace(notice, "").trim()}\n\n${this.notConfirmed()}`;
      this.feed.add({ at, kind: "final", from: "omega", to: ["you"], text });
    }
    this.closeWhenDone(at, how);
  }

  /** What the engine's notice in front of an answer means, in one sentence. */
  private notConfirmed(): string {
    const names = [...this.current()].flatMap(({ end, name }) =>
      end === "failed" || end === "stopped" || end === "no end" ? [name] : [],
    );
    if (names.length === 0) return "What the agents reported was not confirmed.";
    if (names.length === 1) return `One agent gave no result: ${names[0]}.`;
    const who = names.length > NAMED_IN_A_SENTENCE ? "" : `: ${names.join(", ")}`;
    return `${plainNumber(names.length)} agents gave no result${who}.`;
  }

  /** Omega was closed, or killed: nobody works any more. */
  close(at: number): void {
    if (this.endedAt !== undefined) return;
    this.version += 1;
    delete this.omegaAsks;
    this.over ??= { at, how: "closed" };
    this.besides.clear();
    for (const row of this.helpers.values()) this.settle(row, at, "closed");
    this.jobs.close(at);
    this.closeWhenDone(at, "closed");
  }

  /** The team ends with its last helper once the message is over. */
  private closeWhenDone(at: number, how: TeamEndHow): void {
    if (
      this.over === undefined ||
      this.endedAt !== undefined ||
      this.jobs.goOn ||
      this.goesOnBeside
    )
      return;
    for (const row of this.helpers.values()) if (row.end === undefined) return;
    this.endedAt = Math.max(at, this.over.at);
    this.endedHow = how;
  }

  /** A background task has ended, and everybody it put to work with it. */
  private laneEnded({
    id,
    at,
    how,
    text,
  }: Extract<TeamWatchEvent, { readonly kind: "lane-end" }>): void {
    const row = this.newest.get(rowKey(BACKGROUND, BACKGROUND, id, undefined));
    if (row === undefined || (row.end !== undefined && row.assumed !== true)) return;
    if (how === "closed") {
      this.close(at);
      return;
    }
    if (how === "stopped") row.stoppedBy ??= YOU_STOPPED;
    if (how === "stopped" && row.queued === true) {
      neverBegan(row, at, YOU_STOPPED);
      this.counted(row);
      this.closeWhenDone(at, "stopped by you");
      return;
    }
    for (const below of this.current(row.teams)) {
      this.settle(below, at, "ended");
      if (how === "stopped" && below.reason === IT_WAS_STOPPED) below.reason = YOU_STOPPED;
    }
    if (how === "done") this.finish(row, at, text.trim() !== "", text.trim() || "empty-artifact:");
    else this.finish(row, at, false, `executor-error:${how === "stopped" ? "cancelled" : text}`);
  }

  /** The person has asked to stop a workflow, and everybody in it. */
  stoppingJob(id: string): void {
    this.version += 1;
    this.jobs.stopping(id);
  }

  /** The person has asked to stop a background task: its end is a stop then, and so is that of its helpers. */
  stopping(helper: TeamHelper): void {
    this.version += 1;
    if (helper.end === undefined) helper.stoppedBy = YOU_STOPPED;
  }

  /** What stands at a helper that reported no end. A report that comes later still counts. */
  private settle(row: TeamHelper, at: number, how: TeamEndHow): void {
    if (row.end !== undefined) return;
    this.openRows.delete(row);
    if (row.queued === true) {
      neverBegan(
        row,
        at,
        how === "closed" ? `Omega was closed at ${timeOfDay(at)}` : "its turn did not come",
      );
      return;
    }
    row.assumed = true;
    row.endedAt = row.heardAt;
    row.asking.clear();
    const ended = this.stoppedRun(row.team);
    const limit =
      ended !== undefined && waitedForYou(row, at) ? `nobody answered before ${ended}` : ended;
    const why =
      limit ?? this.stopperOf(row) ?? (how === "stopped by you" ? YOU_STOPPED : undefined);
    questionCloses(row, how === "closed" ? at : row.heardAt);
    if (how === "closed") {
      row.end = "stopped";
      row.reason = `Omega was closed at ${timeOfDay(at)}`;
      row.endedAt = at;
    } else if (why !== undefined) {
      row.end = "stopped";
      row.reason = `${why}, no end reported`;
      row.endedAt = at;
    } else {
      row.end = "no end";
      row.reason = `no end reported, last sign at ${timeOfDay(row.heardAt)}`;
    }
  }

  /** Who asked to stop a helper, or the background task it works for. */
  private stopperOf(row: TeamHelper): string | undefined {
    return (
      row.stoppedBy ??
      (row.lane === undefined || row.lane === row.memberId
        ? undefined
        : this.newest.get(rowKey(BACKGROUND, BACKGROUND, row.lane, undefined))?.stoppedBy)
    );
  }

  /** A chat that is sent only the tree of a team, without events: who there is and how they stand. */
  applyTree(tree: SocietyTree, at: number): void {
    this.version += 1;
    if (tree.rootId === undefined) return;
    this.treeOnly = true;
    for (const node of tree.nodes.values()) {
      const group = this.groupFor("tree", node.id, at, node.parentId, node.title);
      for (const agent of node.agents) {
        const key = `tree ${node.id} ${agent.id}`;
        const row =
          this.newest.get(key) ??
          this.open(
            key,
            group,
            agent.id,
            undefined,
            undefined,
            agent.startedAt ?? at,
            "",
            agent.label === agent.id ? undefined : agent.label,
          );
        const agentModel: unknown = ownField(agent, "model");
        if (typeof agentModel === "string" && agentModel.trim() !== "")
          row.model = agentModel.trim();
        const agentEffort: unknown =
          ownField(agent, "effort") ?? ownField(agent, "reasoningEffort");
        if (typeof agentEffort === "string" && agentEffort.trim() !== "")
          row.effort = agentEffort.trim();
        const agentParent: unknown =
          ownField(agent, "parentId") ?? ownField(agent, "parentAgentId");
        if (typeof agentParent === "string" && agentParent.trim() !== "")
          row.parentId = agentParent.trim();
        const agentDepth: unknown = ownField(agent, "depth");
        if (typeof agentDepth === "number" && Number.isFinite(agentDepth) && agentDepth >= 0)
          row.depth = Math.floor(agentDepth);
        if (agent.activity !== undefined)
          row.says = teamRow(firstSentence(agent.activity), LINE_CHARS);
        else if (agent.lastTool !== undefined && agent.lastTool.length > 0)
          row.activity = { text: teamRow(agent.lastTool, LINE_CHARS), at };
        if (agent.status === "running") row.heardAt = at;
        else if (row.end === undefined) {
          row.end = agent.status === "ok" ? "done" : "failed";
          row.endedAt = agent.endedAt ?? at;
          if (row.says !== undefined) row.sentence = row.says;
        }
      }
    }
    this.messagesIn(tree, at);
  }

  /** Whether one of its agents has this name, or did this part. */
  hasAgent(name: string): boolean {
    return this.findHelperByLabel(name) !== undefined;
  }

  /** What the agents told each other. The tree has all of it each time, and each message counts once. */
  messagesIn(tree: Pick<SocietyTree, "messages">, at: number): void {
    if (Array.isArray(tree.messages)) {
      for (const msg of tree.messages) {
        if (typeof msg.content !== "string" || msg.content.trim().length === 0) continue;
        const to = typeof msg.to === "string" && msg.to.trim().length > 0 ? msg.to.trim() : "board";
        const kind =
          to.toLowerCase() === "board" || to.toLowerCase() === "all" ? "finding" : "handoff";
        this.recordBoardHandoff({
          at: typeof msg.at === "number" && Number.isFinite(msg.at) ? msg.at : at,
          kind,
          from:
            typeof msg.from === "string" && msg.from.trim().length > 0 ? msg.from.trim() : "agent",
          to,
          content: msg.content,
        });
      }
    }
  }

  /** Every helper of the tries that are under way, in the order they were given work. */
  *current(groups: readonly TeamGroup[] = this.roots): Generator<TeamHelper> {
    for (const group of groups) {
      // Without a team below it nothing is made for a helper: a board of a thousand is gone through many times a second.
      for (const helper of group.helpers) {
        yield helper;
        if (helper.teams.length > 0) yield* this.current(helper.teams);
      }
      if (group.teams.length > 0) yield* this.current(group.teams);
    }
  }

  counts(helpers: Iterable<TeamHelper> = this.current()): TeamCounts {
    const counts = {
      needsYou: 0,
      working: 0,
      waiting: 0,
      done: 0,
      couldNot: 0,
      failed: 0,
      stopped: 0,
      notBegun: 0,
      all: 0,
    };
    for (const helper of helpers) {
      counts.all += 1;
      const state = stateOf(helper);
      if (state === "needs you") counts.needsYou += 1;
      else if (state === "done" || state === "unconfirmed") counts.done += 1;
      else if (state === "stopped" || state === "no end") counts.stopped += 1;
      else if (state === "not begun") counts.notBegun += 1;
      else if (state === "could not") counts.couldNot += 1;
      else counts[state] += 1;
    }
    return counts;
  }

  /** Below Omega there are helpers of one team, or several teams. */
  get teamsShown(): readonly TeamGroup[] {
    const only = this.roots.length === 1 ? this.roots[0] : undefined;
    return only === undefined ? this.roots : only.teams;
  }

  private groupFor(
    runId: string,
    nodeId: string,
    at: number,
    parentNodeId?: string,
    about = "",
    again = false,
    lane?: string,
    laneGroup?: LaneGroup,
  ): TeamGroup {
    const key = `${runId} ${nodeId}`;
    const known = this.groups.get(key);
    if (known !== undefined) return known;
    const parentHelper =
      !again &&
      parentNodeId !== undefined &&
      parentNodeId !== nodeId &&
      !this.groups.has(`${runId} ${parentNodeId}`)
        ? this.findHelperByLabel(parentNodeId)
        : undefined;
    const above =
      parentNodeId === undefined || parentNodeId === nodeId || parentHelper !== undefined
        ? undefined
        : this.groupFor(runId, parentNodeId, at);
    const before = again ? above : undefined;
    const parent = again ? above?.parent : above;
    const inBackground = runId === BACKGROUND;
    if (!inBackground && !this.runWays.has(runId)) {
      const own = this.ways.findIndex((one) => one.runId === runId);
      const next =
        own !== -1
          ? own
          : this.ways.findIndex((one) => one.runId === undefined && one.lane === lane);
      this.runWays.set(runId, next === -1 ? undefined : this.ways.splice(next, 1)[0]);
    }
    const way = this.runWays.get(runId);
    const of =
      parentHelper ??
      (lane === undefined || parent !== undefined
        ? undefined
        : this.newest.get(rowKey(BACKGROUND, BACKGROUND, lane, undefined)));
    const siblings = parent?.teams ?? of?.teams ?? this.roots;
    const isFor = teamRow(purposeOf(about), LINE_CHARS);
    const job: LaneGroup | undefined =
      siblings !== this.roots
        ? undefined
        : way?.planned === true
          ? { id: PLAN_JOB, kind: "plan" }
          : laneGroup;
    const group: TeamGroup = {
      id: `t${this.groupById.size + 1}`,
      runId,
      nodeId,
      parent,
      of,
      name:
        before?.name ??
        (siblings === this.roots
          ? this.nameOfRoot(runId, isFor, job)
          : `Team ${siblings.length + 1}`),
      about: before?.about ?? isFor,
      ...(job !== undefined ? { job: { id: job.id, kind: job.kind } } : {}),
      at,
      attempt: (before?.attempt ?? 0) + 1,
      ...(before !== undefined ? { before } : {}),
      helpers: [],
      names: new Set(),
      roles: new Set(),
      teams: [],
      talk: way?.talk ?? !(inBackground || runId.startsWith("elastic-")),
      helperLimitMs: way?.helperLimitMs,
      endsAt: way?.teamLimitMs === undefined ? undefined : way.at + way.teamLimitMs,
    };
    if (!group.talk) this.talk = false;
    this.groups.set(key, group);
    this.groupById.set(group.id, group);
    const place = before === undefined ? -1 : siblings.indexOf(before);
    if (!inBackground && siblings === this.roots && before === undefined) this.nextIsHere();
    if (place === -1) siblings.push(group);
    else siblings[place] = group;
    return group;
  }

  /** The swarm whose turn has come has agents of its own now, or none will come: nobody stands twice. */
  private nextIsHere(): void {
    const at = this.inLine.findIndex(({ begins }) => begins === true);
    if (at !== -1) this.inLine.splice(at, 1);
  }

  private expand(
    event: SocietyBoardEvent,
    at: number,
    parentId: string | undefined,
    goal: string,
    again: boolean,
  ): void {
    const group = this.groupFor(event.runId, event.nodeId, at, parentId, goal, again);
    if (!again || group.before === undefined) return;
    const earlier = [...this.current([group.before])];
    const named = (what: string, of: readonly TeamHelper[], all = ""): string[] =>
      of.length === 0
        ? []
        : [
            `${of.length}${all} ${what}: ${of
              .slice(0, 6)
              .map(({ name }) => name)
              .join(", ")}${of.length > 6 ? ` and ${of.length - 6} more` : ""}`,
          ];
    const missing = [
      ...named(
        "gave no result",
        earlier.filter(({ end }) => end !== "done" && end !== "could not"),
        ` of ${earlier.length}`,
      ),
      ...named(
        "could not do all of it",
        earlier.filter(({ end }) => end === "could not"),
      ),
    ];
    const message = this.feed.add({
      at,
      kind: "try",
      from: "omega",
      to: [],
      text: "",
      note: `${tryName(group.attempt)}\n${missing.length > 0 ? `${missing.join(", ")}.` : ""}`,
    });
    this.tries.set(group.id, message.no);
  }

  private handOver(
    event: SocietyBoardEvent,
    at: number,
    memberId: string,
    partId: string | undefined,
    taskId: string | undefined,
    objective: string,
    role: string | undefined,
    lane: string | undefined,
    meta?: {
      readonly model?: string | undefined;
      readonly effort?: string | undefined;
      readonly parentId?: string | undefined;
      readonly depth?: number | undefined;
    },
  ): void {
    const group = this.groupFor(event.runId, event.nodeId, at, undefined, "", false, lane);
    const plan = this.plans.get(event.runId);
    const begun = plan?.begun ?? this.early.get(event.runId) ?? new Set<string>();
    begun.add(partId ?? memberId);
    if (plan === undefined) this.early.set(event.runId, begun);
    const key = rowKey(event.runId, event.nodeId, memberId, partId);
    this.give(key, group, at, { memberId, partId, taskId, objective, role, lane });
    const row = this.newest.get(key);
    if (row !== undefined && meta !== undefined) {
      if (meta.model !== undefined) row.model = meta.model;
      if (meta.effort !== undefined) row.effort = meta.effort;
      if (meta.parentId !== undefined) row.parentId = meta.parentId;
      if (meta.depth !== undefined) row.depth = meta.depth;
    }
    this.counted(row);
  }

  /** A task is given to a helper: a new row, or the row of its last try when that gave nothing. */
  private give(
    key: string,
    group: TeamGroup,
    at: number,
    {
      memberId,
      partId,
      taskId,
      objective,
      role,
      lane,
      called,
    }: {
      readonly memberId: string;
      readonly partId?: string | undefined;
      readonly taskId?: string | undefined;
      readonly objective: string;
      readonly role: string | undefined;
      readonly lane: string | undefined;
      /** The name it was given, for a background task. */
      readonly called?: string | undefined;
    },
  ): void {
    this.formingAt ??= at;
    const last = this.newest.get(key);
    const authored = teamRow(authoredObjectiveText(objective).trim(), TASK_CHARS);
    const repeated =
      last?.end !== undefined &&
      last.end !== "done" &&
      last.end !== "unconfirmed" &&
      last.task === authored;
    if (repeated) tryAgain(last, at, taskId);
    const row = repeated
      ? last
      : this.open(key, group, memberId, partId, taskId, at, objective, role, lane, called);
    this.feed.addTask(
      at,
      this.bossOf(group),
      row.id,
      row.may === undefined
        ? authoredObjectiveText(objective).trim()
        : `${authoredObjectiveText(objective).trim()}\nMay ${row.may}.`,
    );
    const again = this.feed.get(this.tries.get(group.id) ?? 0);
    if (again?.note !== undefined) {
      const count = group.helpers.length;
      again.note = `${again.note.split("\n").slice(0, 2).join("\n")}\n${count === 1 ? "1 task is handed out again; it uses tokens again." : `${count} tasks are handed out again; they use tokens again.`}`;
    }
  }

  private open(
    key: string,
    team: TeamGroup,
    memberId: string,
    partId: string | undefined,
    taskId: string | undefined,
    at: number,
    objective: string,
    role: string | undefined,
    lane?: string,
    called?: string,
  ): TeamHelper {
    const authored = authoredObjectiveText(objective).trim();
    // An id is never cleaned, so the role inside it is.
    const idRole = roleOfId(memberId);
    const ownRole = role ?? (idRole === undefined ? undefined : teamText(idRole));
    const before = team.helpers.at(-1);
    // Its name was given when its part was told, and a background task is called by its task: neither ever gets another one.
    const told =
      partId === undefined ? undefined : this.runsTold.get(team.runId)?.parts.get(partId);
    const isTask = lane === memberId || called !== undefined;
    // Several of one role at the same moment: all of them are called by what they work on.
    const twins =
      !isTask &&
      told === undefined &&
      before !== undefined &&
      before.role === ownRole &&
      at - before.handedAt <= SAME_MOMENT_MS;
    const named = (
      task: string,
      part: string | undefined,
      useRole: boolean,
      other = before?.task,
    ): string => {
      const name = helperName(
        {
          task,
          ...(part !== undefined ? { part: teamText(part) } : {}),
          taken: team.names,
          ...(ownRole !== undefined ? { role: ownRole } : {}),
          ...(other !== undefined ? { taskBefore: other } : {}),
          ...(team.of !== undefined ? { leader: team.of.name } : {}),
        },
        useRole,
      );
      team.names.add(nameKey(name));
      return name;
    };
    if (twins && this.namedByRole.delete(before)) {
      team.names.delete(nameKey(before.name));
      before.name = named(before.task, before.partId, false, authored);
    }
    const name =
      told?.name ??
      (isTask
        ? called === undefined
          ? taskName(authored, team.names)
          : jobName(called, team.names, "Agent", true)
        : named(authored, partId, !twins && !team.roles.has(ownRole ?? "")));
    team.names.add(nameKey(name));
    const beside = this.runWays.get(team.runId)?.beside;
    const row: TeamHelper = {
      ...(beside === undefined ? {} : { beside }),
      id: told !== undefined && !this.helpers.has(told.id) ? told.id : `h${this.helpers.size + 1}`,
      team,
      memberId,
      partId,
      taskId,
      name,
      role: ownRole,
      task: teamRow(authored, TASK_CHARS),
      may: mayOf(objective.slice(authoredObjectiveText(objective).length)),
      handedAt: at,
      heardAt: at,
      lane,
      ...(told?.file !== undefined ? { file: told.file } : {}),
      teams: [],
      steps: [],
      stepCount: 0,
      changed: new Set(),
      asking: new Map(),
      asked: new Map(),
      answered: new Map(),
    };
    if (!twins && !isTask && told === undefined) this.namedByRole.add(row);
    if (ownRole !== undefined) team.roles.add(ownRole);
    team.helpers.push(row);
    this.helpers.set(row.id, row);
    this.newest.set(key, row);
    for (const [map, same] of [
      [this.byHelper, `${memberId} ${partId ?? ""}`],
      [this.byMember, `${team.id} ${memberId}`],
    ] as const) {
      const rows = map.get(same);
      if (rows === undefined) map.set(same, [row]);
      else rows.push(row);
    }
    this.meet(row);
    return row;
  }

  private openRow(
    event: SocietyBoardEvent,
    memberId: string,
    partId: string | undefined,
  ): TeamHelper | undefined {
    return this.newest.get(rowKey(event.runId, event.nodeId, memberId, partId));
  }

  private byTaskId(taskId: string | undefined): TeamHelper | undefined {
    return taskId === undefined
      ? undefined
      : lastOf([...this.helpers.values()], (row) => row.taskId === taskId);
  }

  /** The row of a helper's run, by its ids: the task arrives here whole and in an event cut, so it only decides between two. */
  private watchedRow(of: WatchedHelper): TeamHelper | undefined {
    const { runId, teamId, memberId, partId, task } = of;
    const rows = this.byHelper.get(`${memberId} ${partId ?? ""}`) ?? [];
    return (
      (teamId === undefined ? undefined : lastOf(rows, (row) => row.team.nodeId === teamId)) ??
      (runId === undefined ? undefined : lastOf(rows, (row) => row.team.runId === runId)) ??
      lastOf(rows, (row) => row.end === undefined && task.startsWith(row.task.slice(0, 80))) ??
      rows.at(-1)
    );
  }

  private addStep(row: TeamHelper, step: TeamStep): TeamStep {
    row.steps.push(step);
    row.stepCount += 1;
    const most = Math.max(10, Math.min(STEPS_OF_ONE, Math.floor(STEPS_OF_ALL / this.helpers.size)));
    if (row.steps.length > most) row.steps.splice(0, row.steps.length - most);
    return step;
  }

  private finish(row: TeamHelper, at: number, ok: boolean, summary: string): void {
    if (row.end !== undefined && row.assumed !== true) return;
    const { kind, reason } = teamEndOf(
      ok,
      withoutReceipt(summary),
      SOCIETY_FAILURE_ARTIFACT_MARKERS,
      waitedForYou(row, at),
    );
    // Core hands over the first 200 characters; the helper's own run handed over all of it.
    const text =
      (kind === "done" || kind === "unconfirmed") &&
      row.whole !== undefined &&
      row.whole.trim() !== ""
        ? row.whole.trim()
        : withoutReceipt(summary);
    delete row.whole;
    delete row.activity;
    const stoppedBy =
      kind === "failed" || reason === IT_WAS_STOPPED
        ? (this.stopperOf(row) ??
          (reason === IT_WAS_STOPPED && !goesOnAlone(row) && this.over?.how === "stopped by you"
            ? YOU_STOPPED
            : undefined))
        : undefined;
    const gave = kind === "done" || kind === "unconfirmed";
    const held = gave ? couldNotDo(text) : undefined;
    row.end = stoppedBy !== undefined ? "stopped" : held !== undefined ? "could not" : kind;
    this.openRows.delete(row);
    delete row.reason;
    const why = stoppedBy ?? (held === undefined ? reason : teamRow(held, LINE_CHARS));
    if (why !== undefined) row.reason = why;
    delete row.assumed;
    row.endedAt = at;
    row.heardAt = Math.max(row.heardAt, at);
    row.asking.clear();
    questionCloses(row, at);
    for (const step of row.steps) step.endedAt ??= at;
    this.told(row, at, kind, text);
    this.closeWhenDone(
      at,
      row.end === "stopped" && row.stoppedBy === YOU_STOPPED ? "stopped by you" : "ended",
    );
  }

  /** The end of a helper as a message. */
  private told(row: TeamHelper, at: number, kind: TeamEndKind, text: string): void {
    const to = this.bossOf(row.team);
    if (kind === "done" || kind === "unconfirmed") {
      row.sentence = teamRow(
        row.end === "could not" ? (row.reason ?? "") : firstSentence(text),
        LINE_CHARS,
      );
      row.resultLines = lineCount(text);
      this.feed.add({
        at,
        kind: "result",
        from: row.id,
        to: [to],
        text,
        ...(kind === "unconfirmed" ? { note: "Omega could not confirm it" } : {}),
      });
      return;
    }
    this.feed.add({
      at,
      kind: row.end === "failed" ? "failed" : "stopped",
      from: row.id,
      to: [to],
      text: row.reason === YOU_STOPPED ? "" : faultText(text),
      note: `${row.tries === undefined ? "" : `${tryName(row.tries)}, `}${row.reason ?? ""}`,
    });
  }

  private controlled(
    at: number,
    action: string | undefined,
    actor: string | undefined,
    row: TeamHelper | undefined,
    note: string | undefined,
  ): void {
    if (action === undefined) return;
    if (row === undefined) {
      if (action === "held" || action === "released") this.held = action === "held";
      return;
    }
    row.heardAt = Math.max(row.heardAt, at);
    if (action === "paused" || action === "resumed") {
      // It is the helper that is paused, whichever of its tasks the key was pressed on.
      for (const one of this.byMember.get(`${row.team.id} ${row.memberId}`) ?? [row])
        one.paused = action === "paused";
    }
    // The event of a delivered note says that it was read, seldom what it was: the words come from where they were typed.
    else if (action === "steered" && note !== undefined) this.said(row, note, at);
    else if (action === "stopping" || action === "stopped" || action === "abandoned") {
      row.stoppedBy = actor === "user" ? YOU_STOPPED : "Omega stopped it";
      if (action === "stopping" || row.end !== undefined) return;
      row.end = "stopped";
      this.openRows.delete(row);
      row.endedAt = at;
      row.reason = row.stoppedBy;
      row.assumed = true;
    }
  }

  /** What the person wrote to a helper, once it has read it. */
  said(helper: TeamHelper, words: string, at: number): void {
    this.version += 1;
    this.feed.add({ at, kind: "said", from: "you", to: [helper.id], text: words });
  }

  private checked(
    event: SocietyBoardEvent,
    at: number,
    kind: string | undefined,
    passed: boolean,
    reason: string | undefined,
    escalation: string | undefined,
  ): void {
    const group = this.groups.get(`${event.runId} ${event.nodeId}`);
    if (escalation !== undefined && group !== undefined) {
      const ms = Number(/^maxWallClockMs:(\d+)$/u.exec(escalation)?.[1] ?? Number.NaN);
      group.stopped = Number.isFinite(ms)
        ? `Omega's limit of ${limitWords(ms)}`
        : "Omega's limit for this team";
      return;
    }
    // With nothing to run there was no check.
    if (
      kind !== "verify" ||
      (!passed && (reason === undefined || reason.startsWith("no executable artifact")))
    )
      return;
    this.feed.add({
      at,
      kind: "check",
      from: "omega",
      to: [],
      text: "",
      note: `Omega checked it: ${passed ? "passed" : `not passed${reason === undefined ? "" : ` · ${reason}`}`}`,
    });
  }

  private stoppedRun(group: TeamGroup): string | undefined {
    for (const one of this.groups.values())
      if (one.runId === group.runId && one.stopped !== undefined) return one.stopped;
    return undefined;
  }

  private party(group: TeamGroup, id: string): TeamParty {
    const rows = this.byMember.get(`${group.id} ${id}`) ?? [];
    const row = lastOf(rows, (one) => one.end === undefined) ?? rows.at(-1);
    if (row !== undefined) return row.id;
    const stranger = strangerOf(group, id);
    if (!this.strangers.has(stranger))
      this.strangers.set(
        stranger,
        id === ""
          ? "nobody"
          : `${helperName({ task: "", taken: group.names, role: teamText(roleOfId(id) ?? "helper") })} (not begun)`,
      );
    return stranger;
  }

  /** Somebody that others have spoken to already gets its task: one name for one helper, also in what was said before. */
  private meet(row: TeamHelper): void {
    const stranger = strangerOf(row.team, row.memberId);
    if (!this.strangers.delete(stranger)) return;
    this.feed.becomes(stranger, row.id);
    for (const { asking, asked } of row.team.helpers) {
      for (const [id, question] of asking)
        if (question.to === stranger) asking.set(id, { ...question, to: row.id });
      const questions = asked.get(stranger);
      if (questions !== undefined && asked.delete(stranger))
        asked.set(row.id, (asked.get(row.id) ?? 0) + questions);
    }
  }

  private ask(row: TeamHelper, { id, at, to: memberId, question, context }: Asked): void {
    const to = this.party(row.team, memberId);
    const message = this.feed.add({
      at,
      kind: "question",
      from: row.id,
      to: [to],
      text: question,
      ...(context === "" ? {} : { context }),
    });
    row.asking.set(id, { to, at, message: message.no });
    row.asked.set(to, (row.asked.get(to) ?? 0) + 1);
  }

  private askEnded(row: TeamHelper, asked: Extract<TeamWatchEvent, { kind: "ask-end" }>): void {
    const { id, at, ok, reply } = asked;
    if (!row.asking.has(id)) this.ask(row, asked);
    const question = row.asking.get(id)!;
    row.asking.delete(id);
    if (ok) {
      const answerer = this.helpers.get(question.to);
      if (answerer !== undefined) {
        answerer.answered.set(row.id, (answerer.answered.get(row.id) ?? 0) + 1);
        answerer.heardAt = Math.max(answerer.heardAt, at);
      }
      this.feed.add({
        at,
        kind: "answer",
        from: question.to,
        to: [row.id],
        text: reply,
        answers: question.message,
        afterMs: at - question.at,
      });
      return;
    }
    const message = this.feed.get(question.message);
    if (message === undefined) return;
    const waited = /did not reply within (\d+) ms/u.exec(reply)?.[1];
    message.note =
      waited !== undefined
        ? `no answer after ${teamClock(Number(waited))}`
        : /could not reply/u.test(reply)
          ? "could not be answered"
          : /stopped while waiting/u.test(reply)
            ? "stopped before the answer"
            : "was not sent";
  }
}

/** Who will do a part that nobody has begun: whole like any other, so that whoever shows agents can show this one. */
function waitingRow(
  { id, name, task, file }: ToldPart,
  partId: string,
  team: TeamGroup,
): TeamHelper {
  return {
    id,
    team,
    memberId: "",
    partId,
    taskId: undefined,
    name,
    role: undefined,
    task,
    may: undefined,
    handedAt: team.at,
    queued: true,
    heardAt: team.at,
    lane: undefined,
    ...(file !== undefined ? { file } : {}),
    teams: [],
    steps: [],
    stepCount: 0,
    changed: new Set(),
    asking: new Map(),
    asked: new Map(),
    answered: new Map(),
  };
}

function strangerOf(group: TeamGroup, memberId: string): TeamParty {
  return `x ${group.id} ${memberId}`;
}

/** Its turn has come, or something was heard of it, which says the same. */
function begins(row: TeamHelper, at: number): void {
  if (row.queued !== true) return;
  delete row.queued;
  row.begunAt ??= at;
  row.heardAt = at;
}

/** It ended before its turn came: nothing of it was sent, so it neither worked nor stopped working. */
function neverBegan(row: TeamHelper, at: number, why: string): void {
  delete row.queued;
  row.end = "not begun";
  row.endedAt = at;
  row.reason = why;
}

/** The helper has its task once more after it gave nothing: the same row works again, and the messages keep what happened. */
function tryAgain(row: TeamHelper, at: number, taskId: string | undefined): void {
  // One that never had its turn was not tried yet.
  if (row.end !== "not begun") row.tries = (row.tries ?? 1) + 1;
  row.triedAt = at;
  row.waitedBefore = row.waitedMs ?? 0;
  row.modelWaitedBefore = row.modelWaitedMs ?? 0;
  row.heardAt = at;
  row.taskId = taskId;
  delete row.end;
  delete row.endedAt;
  delete row.assumed;
  delete row.reason;
  delete row.stoppedBy;
  delete row.unanswered;
  delete row.whole;
  delete row.asks;
  delete row.askedSince;
}

/** Human-readable status text from `agent.task.progress`; ignores raw JSON, tiny fragments, and bare internal tool ids. */
function progressActivity(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.startsWith("{") || trimmed.startsWith("[")) return undefined;
  if (/^[a-z][a-z0-9_.-]*$/u.test(trimmed)) return undefined;
  const line = teamRow(firstSentence(trimmed), LINE_CHARS);
  return /[\p{L}]{3}/u.test(line) ? line : undefined;
}

function added(
  sum: TeamTokens | undefined,
  { inputTokens, outputTokens, cachedTokens, usd }: Extract<TeamWatchEvent, { kind: "usage" }>,
): TeamTokens {
  return {
    input: (sum?.input ?? 0) + (inputTokens ?? 0),
    output: (sum?.output ?? 0) + (outputTokens ?? 0),
    cached: (sum?.cached ?? 0) + cachedTokens,
    unknown:
      (sum?.unknown ?? 0) + (inputTokens === undefined || outputTokens === undefined ? 1 : 0),
    usd:
      usd === undefined || (sum !== undefined && sum.usd === undefined)
        ? undefined
        : (sum?.usd ?? 0) + usd,
  };
}

/** In and out together; `≥` when a request was cut off or not counted by the provider; `–` before the first report; `?` when none ever came. */
export function tokensOf(helper: TeamHelper): string {
  if (helper.tokens === undefined)
    return helper.end === "not begun" || (helper.end === undefined && helper.stepCount === 0)
      ? "–"
      : "?";
  const cut = helper.end === "stopped" || helper.end === "no end";
  return countedTokens(helper.tokens, cut);
}

/** `39k`; `≥ 39k` when some of it was not reported; `?` when nothing was. Never 0 for what is not known. */
export function countedTokens(
  { input, output, unknown }: Omit<TeamTokens, "cached" | "usd">,
  more = false,
): string {
  if (input + output === 0) return "?";
  return `${more || unknown > 0 ? "≥ " : ""}${tokenCount(input + output)}`;
}

export function lastOf<T>(list: readonly T[], fits: (one: T) => boolean): T | undefined {
  for (let index = list.length - 1; index >= 0; index -= 1)
    if (fits(list[index]!)) return list[index];
  return undefined;
}

function rowKey(
  runId: string,
  nodeId: string,
  memberId: string,
  partId: string | undefined,
): string {
  return `${runId} ${nodeId} ${memberId} ${partId ?? ""}`;
}

export function tryName(attempt: number): string {
  return `${["first", "second", "third", "fourth", "fifth"][attempt - 1] ?? `${attempt}th`} try`;
}

/** `Parallel team 1: the login and the mail` and what Omega put below it → `the login and the mail`. */
function purposeOf(goal: string): string {
  return (goal.split("\n", 1)[0] ?? "").replace(/^Parallel team \d+:\s*/u, "").trim();
}

/** The rows Omega adds to a task (`Authorized scope: src/login.ts.` and what kind of helper it is), as one fact. */
function mayOf(added: string): string | undefined {
  const scope = /Authorized scope:\s*(.*?)\.?\s*(?:\n|$)/u.exec(added)?.[1];
  if (scope === undefined) return undefined;
  const onlyReads = /Read-only lane:/u.test(added);
  // A part without files has its own number there (named-parts.ts), which tells a person nothing.
  if (/^part-\d+(?:-b)*$/u.test(scope)) return onlyReads ? "only read" : undefined;
  return `${onlyReads ? "only read, " : ""}in ${scope}`;
}

/** With a checker core writes about its receipt in front of the helper's own words, which then are not all there. */
function withoutReceipt(summary: string): string {
  if (!/^\w+ criterion receipt /u.test(summary)) return summary;
  const words = summary.indexOf("; advisory artifact: ");
  return words === -1 ? "" : summary.slice(words + "; advisory artifact: ".length);
}

/** What the provider itself said about a refused request. */
function faultText(summary: string): string {
  const message = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/u.exec(summary)?.[1];
  return message === undefined
    ? ""
    : message.replace(/\\(["\\/])/gu, "$1").replace(/\\[nrt]/gu, " ");
}

/** A question that ends with its helper is closed a moment before the end is told. */
const CLOSED_WITH_ITS_HELPER_MS = 30_000;

/** Whether `row` waited for the person's answer when it ended at `at`. */
function waitedForYou({ needs, unanswered }: TeamHelper, at: number): boolean {
  return (
    needs !== undefined ||
    (unanswered !== undefined && at - unanswered <= CLOSED_WITH_ITS_HELPER_MS)
  );
}

export function stateOf(helper: TeamHelper): HelperState {
  if (helper.end !== undefined) return helper.end;
  if (helper.needs !== undefined) return "needs you";
  if (helper.queued === true || helper.asks?.is === "in line") return "waiting";
  return helper.asking.size > 0 && helper.steps.every((step) => step.endedAt !== undefined)
    ? "waiting"
    : "working";
}

/** How long it has been working, or worked; what it waited for its turn or for your answer is no work. */
export function timeOfHelper(helper: TeamHelper, now: number): number {
  if (!hasBegun(helper)) return 0;
  const { end, endedAt, heardAt, begunAt, handedAt, needs, waitedMs = 0 } = helper;
  const until = end === undefined ? (needs?.at ?? now) : (endedAt ?? heardAt);
  return Math.max(0, until - (begunAt ?? handedAt) - waitedMs);
}

function questionCloses(helper: TeamHelper, at: number): void {
  if (helper.needs === undefined) return;
  helper.waitedMs = (helper.waitedMs ?? 0) + Math.max(0, at - helper.needs.at);
  delete helper.needs;
}

/** A helper of `team` has a question to you: from now on the end of the teams it belongs to is not known here. */
function clocksMayStand(team: TeamGroup): void {
  for (let group: TeamGroup | undefined = team; group !== undefined; ) {
    group.hasWaited = true;
    if (group.of !== undefined) group.of.belowWaited = true;
    group = group.parent ?? group.of?.team;
  }
}

export function hasBegun(helper: TeamHelper): boolean {
  return helper.queued !== true && helper.end !== "not begun";
}

/**
 * When Omega will end it, or undefined while that is far away or not known. While it has a question to you its clock stands
 * still (society/person-wait.ts), so nothing is counted down, and it has the rest of its time after your answer.
 */
export function endsIn(helper: TeamHelper, now: number): number | undefined {
  if (helper.end !== undefined || helper.needs !== undefined || helper.asks !== undefined)
    return undefined;
  const never = Number.POSITIVE_INFINITY;
  const { helperLimitMs = never, endsAt = never, hasWaited } = helper.team;
  const from = helper.triedAt ?? helper.handedAt;
  const stoodMs =
    (helper.waitedMs ?? 0) -
    (helper.waitedBefore ?? 0) +
    (helper.modelWaitedMs ?? 0) -
    (helper.modelWaitedBefore ?? 0);
  const own = helper.belowWaited === true ? never : from + helperLimitMs + stoodMs;
  const end = Math.min(own, hasWaited === true ? never : endsAt);
  if (!Number.isFinite(end)) return undefined;
  const left = end - now;
  return left > 0 && (left < (end - from) / 2 || now - helper.heardAt >= QUIET_AFTER_MS)
    ? left
    : undefined;
}

/** The second row of a helper: what it does now, for whom it waits, what it found, why it ended. */
export function doingOf(board: TeamBoardModel, helper: TeamHelper, now: number): string {
  const { tries } = helper;
  const doing =
    tries === undefined
      ? doingNowOf(board, helper, now)
      : helper.end === undefined
        ? `${tryName(tries)} · ${doingNowOf(board, helper, now)}`
        : `${tries} tries · ${doingNowOf(board, helper, now)}`;
  // What it needs from you stands first: Omega's row says that it is paused.
  return helper.paused === true && helper.end === undefined && helper.needs === undefined
    ? `stops before its next task · ${doing}`
    : doing;
}

/** So much may be the same at the beginning of two tasks before it is left out. */
const SAME_BEGINNING = 16;

/** Its task, from where it differs from the one before it or after it: tasks that begin alike would all read the same. */
export function taskApart(helper: TeamHelper): string {
  const { task, team } = helper;
  const at = team.helpers.indexOf(helper);
  const other = (team.helpers[at - 1] ?? team.helpers[at + 1])?.task;
  if (other === undefined || other === task) return task;
  let same = 0;
  while (same < task.length && task[same] === other[same]) same += 1;
  const from = task.lastIndexOf(" ", same) + 1;
  return from < SAME_BEGINNING ? task : `… ${task.slice(from)}`;
}

/** Steps that are about one file, by what they are called while they run. */
const FILE_STEPS: ReadonlySet<string> = new Set([
  "reading",
  "writing",
  "changing",
  "deleting",
  "moving",
]);

export interface TeamFiles {
  /** Those it has changed or changes now, the newest first. */
  readonly changes: readonly string[];
  /** Those it has only read, the newest first. */
  readonly reads: readonly string[];
}

/** The files a helper works on, as far as its steps are kept; a file it has changed is always there. */
export function filesOf(helper: TeamHelper): TeamFiles {
  const changes = new Set<string>();
  const reads = new Set<string>();
  for (let index = helper.steps.length - 1; index >= 0; index -= 1) {
    const { words, endedAt } = helper.steps[index]!;
    if (!FILE_STEPS.has(words.doing) || words.subject === "") continue;
    const writes = words.doing !== "reading" && endedAt === undefined;
    if (writes || helper.changed.has(words.subject)) changes.add(words.subject);
    else if (words.doing === "reading") reads.add(words.subject);
  }
  for (const file of [...helper.changed].reverse()) changes.add(file);
  return { changes: [...changes], reads: [...reads].filter((file) => !changes.has(file)) };
}

/** What takes long while a helper does no step, and for how long by now. */
export interface LongWait {
  /**
   * `not answered`: its request is out, and no word has come back. `no word`: the answer had begun. `checked`: it has handed over
   * its result. `quiet`: nobody has told what it does.
   */
  readonly is: "not answered" | "no word" | "checked" | "quiet";
  readonly ms: number;
  /** It is said of several at once. */
  readonly ofMany?: true;
}

/** Undefined while a step runs, while words come in, while it waits for somebody else, and in the first half minute. */
export function longWaitOf(helper: TeamHelper, now: number): LongWait | undefined {
  const { asks, heardAt, steps, teams, whole } = helper;
  if (stateOf(helper) !== "working" || steps.some(({ endedAt }) => endedAt === undefined))
    return undefined;
  if (asks === undefined && teams.length > 0) return undefined;
  const ms = now - (asks?.at ?? heardAt);
  if (ms < LONG_WAIT_MS) return undefined;
  if (asks !== undefined) return { is: asks.is === "sent" ? "not answered" : "no word", ms };
  return { is: whole === undefined ? "quiet" : "checked", ms };
}

/**
 * The same for the whole team: all who work wait, and this one the shortest, or the team is still being put together.
 * Undefined as soon as one of them gets on.
 */
export function longWaitOfAll(board: TeamBoardModel, now: number): LongWait | undefined {
  let shortest: LongWait | undefined;
  let waiting = 0;
  for (const helper of board.current()) {
    if (helper.end !== undefined || helper.queued === true) continue;
    const wait = longWaitOf(helper, now);
    if (wait === undefined || wait.is === "checked") return undefined;
    waiting += 1;
    if (shortest === undefined || wait.ms < shortest.ms) shortest = wait;
  }
  if (shortest !== undefined && waiting > 1) return { ...shortest, ofMany: true };
  if (board.helpers.size > 0 || board.heardAt === undefined) return shortest;
  const ms = now - board.heardAt;
  return ms < LONG_WAIT_MS ? undefined : { is: "quiet", ms };
}

/** One that waits is not stuck, so its row says for what. */
export function waitWords({ is, ms, ofMany }: LongWait): string {
  const clock = teamClock(ms);
  switch (is) {
    case "not answered":
      return `${ofMany === true ? "all wait" : "waits"} for the model, ${clock}`;
    case "no word":
      return `no word from the model for ${clock}`;
    case "checked":
      return `Omega checks its result · ${clock}`;
    case "quiet":
      return `no word for ${clock}`;
  }
}

function doingNowOf(board: TeamBoardModel, helper: TeamHelper, now: number): string {
  const ends = endsIn(helper, now);
  const tail = ends === undefined ? "" : ` · ends in ${teamClock(ends)}`;
  switch (stateOf(helper)) {
    case "waiting": {
      if (helper.queued === true) return "for its turn, one begins after another";
      if (helper.asks?.is === "in line") return `until the provider takes more requests${tail}`;
      const [question] = helper.asking.values();
      return question === undefined
        ? tail
        : `for ${board.nameOf(question.to)} to answer · ${teamClock(now - question.at)}${tail}`;
    }
    case "done":
    case "could not":
      return `“${helper.sentence ?? ""}”${(helper.resultLines ?? 1) > 1 ? ` · ${helper.resultLines} lines` : ""}`;
    case "unconfirmed":
      return `“${helper.sentence ?? ""}” · not confirmed`;
    case "needs you":
      // The time first: an address or a command can be longer than the row.
      return `waits ${teamClock(now - (helper.needs?.at ?? now))} · a yes for ${quoted(helper.needs?.what ?? "")}`;
    case "working": {
      const below = board.counts(board.current(helper.teams));
      const open = below.working + below.waiting + below.needsYou;
      if (open > 0)
        return `waits for ${open === below.all ? "its" : `${plainNumber(open)} of its`} ${countOf(below.all, AGENT)}${tail}`;
      const quiet = now - helper.heardAt;
      const step = helper.steps.find((one) => one.endedAt === undefined);
      if (step !== undefined) {
        const ran = now - step.at;
        const silent =
          quiet >= QUIET_AFTER_MS
            ? `, nothing heard for ${teamClock(quiet)}`
            : ran >= STEP_TIME_AFTER_MS
              ? ` · ${teamClock(ran)}`
              : "";
        return `${doingNow(step.words)}${silent}${tail}`;
      }
      if (helper.says !== undefined) return `“${helper.says}”`;
      const wait = longWaitOf(helper, now);
      if (wait !== undefined) return `${waitWords(wait)}${tail}`;
      return helper.stepCount === 0 && helper.task !== ""
        ? `task “${taskApart(helper)}”${tail}`
        : `thinks${tail}`;
    }
    default:
      return helper.reason ?? "";
  }
}

/** Whether it goes on when its message is over: a background task, or an agent of a swarm beside the chat. */
export function goesOnAlone({ lane, beside }: TeamHelper): boolean {
  return lane !== undefined || beside !== undefined;
}
