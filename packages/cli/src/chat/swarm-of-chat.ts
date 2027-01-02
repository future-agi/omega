/**
 * What the chat itself knows of its agents, for the model and for the question before many of them start. It hears the
 * same reports as the board on the screen and counts them with the same rows (`tui/team-boards.ts`), without the texts: a
 * chat in lines has no board, and the board of the screen is not there yet when a tool answers.
 */
import type { JsonObject, JsonValue, SocietyTreeStreamEvent, ToolDefinition } from "@omega/core";
import type { SocietyBoardEvent } from "@omega/studio-protocol";
import { ownField } from "../own-fields.js";
import type { TeamWatchEvent } from "../society/member-watch.js";
import { agentsNamedIn } from "./agents-wished.js";
import { agentsWished, TASK_TREE_ORCHESTRATION_TOOL_NAMES } from "./approval-orchestration.js";
import { widthForParts } from "./delegate-society-wiring.js";
import { agentsWrite, askedAtOnce } from "./named-parts.js";
import {
  NOBODY,
  numbersOf,
  swarmAfter,
  swarmForModel,
  swarmSentence,
  type SwarmNumbers,
} from "./swarm-numbers.js";
import type { SwarmPrice } from "./swarm-question.js";
import { TeamPlaces } from "./team-folder.js";
import {
  buildLiveTeamSnapshot,
  type LiveTeamSnapshot,
  type LiveTeamSnapshotOptions,
} from "./live-team-snapshot.js";
import { agentsOf, agentStateOf, doesAgain } from "./tui/agent-tries.js";
import { TeamBoards } from "./tui/team-boards.js";
import { lastOf, type TeamHelper } from "./tui/team-rows.js";
import { couldNotDo, firstSentence } from "./tui/team-words.js";
import type { TuiEventHandlers } from "./tui/types.js";

/** Tools that start agents, or tell of those that were started. */
const STARTS: ReadonlySet<string> = new Set([
  ...TASK_TREE_ORCHESTRATION_TOOL_NAMES,
  "start_background_task",
  "wide_research",
]);

const TASK_CHARS = 400;

/** Whether the text says all of its work was done is decided from it, so that sentence is kept, and nothing else of it. */
const shorter = (text: string): string =>
  couldNotDo(text) ?? firstSentence(text).slice(0, TASK_CHARS);

/** The report without its long texts; undefined when it changes no number. */
function lean(event: TeamWatchEvent): TeamWatchEvent | undefined {
  switch (event.kind) {
    case "step":
      return {
        ...event,
        words: {
          doing: event.words.doing.slice(0, 40),
          did: event.words.did.slice(0, 40),
          subject: event.words.subject.slice(0, 120),
        },
      };
    case "step-end":
      return {
        ...event,
        words: {
          doing: event.words.doing.slice(0, 40),
          did: event.words.did.slice(0, 40),
          subject: event.words.subject.slice(0, 120),
        },
        output: "",
      };
    case "asks":
      return undefined;
    // Who waits for the answer of another agent does not work meanwhile.
    case "ask":
      return { ...event, question: "", context: "" };
    case "ask-end":
      return { ...event, question: "", context: "", reply: "" };
    case "result":
      return { ...event, text: shorter(event.text) };
    case "lane":
      return { ...event, task: event.task.slice(0, TASK_CHARS) };
    case "lane-end":
      return event.how === "done" ? { ...event, text: shorter(event.text) } : event;
    default:
      return event;
  }
}

export class SwarmOfChat {
  /** `price` is what the question before many agents says about money. */
  constructor(readonly price?: SwarmPrice) {}
  /** Whether a team works under a limit of money: then fewer of them work at the same time. The team's own answer to it. */
  hasMoneyLimit: () => boolean = () => false;
  /** Concise disclosure of verified read-only MCP tools admitted for a swarm in a trusted workspace. */
  readOnlyMcpSummary: (trusted: boolean) => string | undefined = () => undefined;
  /** Whether the model runs on this computer: then few of them work at the same time. */
  isOnThisComputer: () => boolean = () => false;
  /** Whether agents of a team called with these arguments change files. */
  agentsWrite: (args: JsonObject) => boolean = agentsWrite;
  /** The folders in which agents write when the chat was started in the home folder. */
  readonly places = new TeamPlaces(() => this.said);
  /** Whether the person is asked about files before they come into a folder. */
  filesAsk = true;

  private wish = { text: "", at: 0 };
  private readonly boardsByChat = new Map<string, TeamBoards>();
  /** Owning chat key for each beside task id or run id so events arriving while another chat is open land on the owner's board. */
  private readonly besideOwner = new Map<string, string>();
  private readonly runOwner = new Map<string, string>();
  private boards = this.newBoards();
  /** What the person wrote last, also while Omega answered. */
  private said = "";
  /** What the person has said yes to in this chat: so many agents for one message. */
  private allowed = 0;
  /** The same for agents that write files: a yes to some that only read is none for them. */
  private allowedToWrite = 0;
  /** So many agents for one task of a plan have they said yes to, for this message. */
  private allowedOnPlan = 0;
  private chat?: string;
  /** Calls of which the person let only some agents start, with what the model hears of it. */
  private readonly cut = new Map<string, string>();
  /** Agents of calls that have not answered yet, by call. One that still waits for a yes has started nobody. */
  private readonly starting = new Map<string, { readonly agents: number; isAllowed: boolean }>();
  /** Agents of this message when the first of these calls came. */
  private before = 0;
  /** Agents of the turns that Omega has begun itself since the person wrote. */
  private earlier = 0;

  private newBoards(): TeamBoards {
    return new TeamBoards(() => this.wish);
  }

  private chatKey(chat = this.chat): string {
    return chat ?? "";
  }

  private boardForChat(key: string): TeamBoards {
    let board = this.boardsByChat.get(key);
    if (board === undefined) {
      board = this.newBoards();
      this.boardsByChat.set(key, board);
    }
    return board;
  }

  /**
   * A message is sent. `text` is what the person wrote, empty for one that Omega sends itself: such a turn goes on with what
   * the person said last, so a no still holds, and its agents are counted with those before.
   */
  messageBegan(text: string, chat?: string): void {
    const prevKey = this.chatKey();
    if (!this.boardsByChat.has(prevKey)) this.boardsByChat.set(prevKey, this.boards);
    // Another chat was opened: permissions reset, while each chat keeps its own boards map so A -> B -> A preserves running swarms.
    const isAnother = chat !== this.chat;
    if (isAnother) {
      [this.allowed, this.allowedToWrite, this.allowedOnPlan] = [0, 0, 0];
      const nextKey = this.chatKey(chat);
      if (this.chat === undefined && chat !== undefined && this.boards.boards.length === 0) {
        this.boardsByChat.delete(prevKey);
        this.boardsByChat.set(nextKey, this.boards);
      } else if (this.chat !== undefined || chat !== undefined) {
        this.boards = this.boardForChat(nextKey);
      }
    }
    if (chat !== undefined) this.chat = chat;
    this.earlier = text === "" && !isAnother ? this.begun : 0;
    if (text !== "" || isAnother) this.personWrote(text);
    this.boards.messageEnded("ended", undefined);
    this.boards.sent();
    this.wish = { text, at: Date.now() };

    this.starting.clear();
    this.before = 0;
    this.cut.clear();
    this.boards.messageBegan();
  }

  /** The person wrote something, a message or a word while Omega answers: a no before it does not hold any more. */
  personWrote(text: string): void {
    this.said = text;
    this.saidNo = false;
    this.allowedOnPlan = 0;
    this.places.resetBringInRefusal();
  }

  /**
   * Whether the person's own words ask for so many agents. `requested`: they ask for some, as the chat reads it; undefined where
   * a rule asks, whatever they wrote. Where they named a number, a call for more is not what they asked for.
   */
  isAskedFor(agents: number, requested: boolean | undefined): boolean {
    if (requested === undefined) return false;
    const wished = agentsWished(this.said);
    if (wished === undefined) return requested;
    return agents <= wished.count || wished.words.endsWith(" of");
  }

  private tellScreen?: (event: TeamWatchEvent) => void;

  /** `handlers`, of which this hears what they are told of agents. */
  hears<Handlers extends Pick<TuiEventHandlers, "onSocietyBoardEvent" | "onTeamWatch">>(
    handlers: Handlers,
  ): Handlers {
    this.tellScreen = (event) => handlers.onTeamWatch?.(event);
    return {
      ...handlers,
      onSocietyBoardEvent: (event: SocietyBoardEvent) => {
        this.event(event);
        handlers.onSocietyBoardEvent?.(event);
      },
      onTeamWatch: (event: TeamWatchEvent) => {
        this.watch(event);
        handlers.onTeamWatch?.(event);
      },
    };
  }

  event(event: SocietyBoardEvent | SocietyTreeStreamEvent): void {
    if (event.kind === "agent.task.progress") return;
    const boardEvent = event as SocietyBoardEvent;
    const beside =
      boardEvent.metadata !== undefined ? ownField(boardEvent.metadata, "beside") : undefined;
    const ownerKey =
      (typeof boardEvent.runId === "string" ? this.runOwner.get(boardEvent.runId) : undefined) ??
      (typeof beside === "string" ? this.besideOwner.get(beside) : undefined);
    const target =
      ownerKey !== undefined ? (this.boardsByChat.get(ownerKey) ?? this.boards) : this.boards;
    const resolvedKey = ownerKey ?? this.chatKey();
    if (!this.boardsByChat.has(resolvedKey)) this.boardsByChat.set(resolvedKey, target);
    if (typeof boardEvent.runId === "string" && !this.runOwner.has(boardEvent.runId)) {
      this.runOwner.set(boardEvent.runId, resolvedKey);
    }
    if (typeof beside === "string" && !this.besideOwner.has(beside)) {
      this.besideOwner.set(beside, resolvedKey);
    }
    target.event(boardEvent);
  }

  watch(event: TeamWatchEvent): void {
    const kept = lean(event);
    if (kept === undefined) return;
    const ids = watchOwnerIds(kept);
    const ownerKey =
      (ids.runId !== undefined ? this.runOwner.get(ids.runId) : undefined) ??
      (ids.beside !== undefined ? this.besideOwner.get(ids.beside) : undefined) ??
      (ids.lane !== undefined ? this.besideOwner.get(ids.lane) : undefined) ??
      (ids.within !== undefined ? this.besideOwner.get(ids.within) : undefined);
    const resolvedKey = ownerKey ?? this.chatKey();
    const target =
      ownerKey !== undefined ? (this.boardsByChat.get(ownerKey) ?? this.boards) : this.boards;
    if (!this.boardsByChat.has(resolvedKey)) this.boardsByChat.set(resolvedKey, target);
    if (ids.runId !== undefined && !this.runOwner.has(ids.runId))
      this.runOwner.set(ids.runId, resolvedKey);
    if (ids.beside !== undefined && !this.besideOwner.has(ids.beside))
      this.besideOwner.set(ids.beside, resolvedKey);
    if (ids.lane !== undefined && !this.besideOwner.has(ids.lane))
      this.besideOwner.set(ids.lane, resolvedKey);
    target.watch(kept);
  }

  /** Bounded, sanitized snapshot of running and recently-ended teams in `chat` (defaults to the active chat). */
  liveSnapshot(options?: LiveTeamSnapshotOptions, chat?: string): LiveTeamSnapshot | undefined {
    const key = chat !== undefined ? chat : this.chatKey();
    const target = this.boardsByChat.get(key) ?? (key === this.chatKey() ? this.boards : undefined);
    return target === undefined ? undefined : buildLiveTeamSnapshot(target, options);
  }

  /** Forget team board state when a chat is deleted or reset. */
  forget(chat?: string): void {
    const key = chat ?? this.chatKey();
    this.boardsByChat.delete(key);
    for (const [id, owner] of this.besideOwner) if (owner === key) this.besideOwner.delete(id);
    for (const [id, owner] of this.runOwner) if (owner === key) this.runOwner.delete(id);
    if (chat === undefined || key === this.chatKey()) {
      this.boards = this.newBoards();
      this.boardsByChat.set(this.chatKey(), this.boards);
      this.starting.clear();
      this.cut.clear();
      [this.allowed, this.allowedToWrite, this.allowedOnPlan] = [0, 0, 0];
      this.earlier = 0;
      this.before = 0;
      this.personWrote("");
    }
  }

  /** The agents of this message, or of the background tasks that still work; undefined while there are none. */
  get numbers(): SwarmNumbers | undefined {
    const { running } = this.boards;
    return running?.exists === true ? numbersOf(running) : undefined;
  }

  /** What an agent of this chat used on average, once three have ended. */
  get usedByOne(): { readonly tokens: number; readonly usd: number | undefined } | undefined {
    let [tokens, usd, agents]: [number, number | undefined, number] = [0, 0, 0];
    for (const board of this.boards.boards)
      for (const one of board.helpers.values()) {
        if (one.end === undefined || one.tokens === undefined || one.tokens.unknown > 0) continue;
        agents += 1;
        tokens += one.tokens.input + one.tokens.output;
        usd = usd === undefined || one.tokens.usd === undefined ? undefined : usd + one.tokens.usd;
      }
    return agents < 3
      ? undefined
      : { tokens: tokens / agents, usd: usd === undefined ? undefined : usd / agents };
  }

  /**
   * How many of `parts` agents of one call would work at the same time now. It has to be the function that the team itself
   * uses: the question says this number before they start. `args` is the call.
   */
  widthOf: (parts: number, args: JsonObject) => number = (parts, args) =>
    widthForParts(
      parts,
      this.hasMoneyLimit(),
      process.env,
      askedAtOnce(args),
      this.isOnThisComputer(),
    );

  /** How many agents there are once `more` have begun: what is under way counts, or two calls at once count as one. */
  withMore(more: number, call?: string): number {
    let starting = 0;
    for (const [id, { agents }] of this.starting) if (id !== call) starting += agents;
    return this.earlier + Math.max(this.given, this.before + starting) + more;
  }

  /** The agents since the person wrote that were given a task, those too that wait for their turn. No call that waits for a yes. */
  get begun(): number {
    let starting = 0;
    for (const { agents, isAllowed } of this.starting.values()) if (isAllowed) starting += agents;
    return this.earlier + Math.max(this.given, this.before + starting);
  }

  /** Whether some of them still wait for their turn, or have not said yet that they work. */
  get someWait(): boolean {
    for (const { isAllowed } of this.starting.values()) if (isAllowed) return true;
    for (const { queued } of this.boards.message?.helpers.values() ?? [])
      if (queued === true) return true;
    return false;
  }

  /** The agents of this message that have a task. One that tries again is no second one. */
  private get given(): number {
    const agents = new Set<string>();
    for (const { team, memberId } of this.boards.message?.helpers.values() ?? [])
      agents.add(`${team.id} ${memberId}`);
    return agents.size;
  }

  isAllowed(agents: number, isToWrite = false): boolean {
    return (
      agents <= (isToWrite ? this.allowedToWrite : Math.max(this.allowed, this.allowedToWrite))
    );
  }

  isAllowedOnPlan(agents: number): boolean {
    return agents <= this.allowedOnPlan;
  }

  /** The person said no to agents. It holds for every way to start some, until they write again. */
  refuse(): void {
    if (this.saidNo) return;
    this.saidNo = true;
    this.tell({ kind: "said-no", at: Date.now() });
  }
  saidNo = false;

  /**
   * One question at a time: several calls of one answer come at once, and what is said to the first one decides about the
   * others. Comes back with the way to end this one; whoever waits looks again whether it still has to ask.
   */
  asksNow(): () => void {
    let end = (): void => undefined;
    const question = new Promise<void>((resolve) => {
      end = () => {
        if (this.question === question) this.question = undefined;
        resolve();
      };
    });
    this.question = question;
    return end;
  }
  question: Promise<void> | undefined;

  /** The person said yes to so many agents in all. */
  allow(agents: number, isToWrite = false): void {
    if (isToWrite) this.allowedToWrite = Math.max(this.allowedToWrite, agents);
    else this.allowed = Math.max(this.allowed, agents);
  }

  /** The person said yes to a plan whose tasks may have so many agents each. */
  allowOnPlan(agents: number): void {
    this.allowedOnPlan = Math.max(this.allowedOnPlan, agents);
  }

  /** The person let only the first `few` agents of the call `id` start, of `asked` in all. */
  startsSome(id: string | undefined, few: number, asked: number): void {
    if (id !== undefined)
      this.cut.set(
        id,
        `The person let only the first ${few} of ${asked} agents start. Tell them what these found and cost, and ask before you start the others.`,
      );
    this.tell({ kind: "first-only", at: Date.now(), asked });
  }

  /** The person let a plan start with at most `few` agents for one task, where `asked` were wanted. */
  startsSmallPlan(id: string | undefined, few: number, asked: number): void {
    if (id !== undefined)
      this.cut.set(
        id,
        `The person allowed at most ${few} agents for one task of this plan, not ${asked}. Ask them before you give a task more.`,
      );
  }

  private tell(event: TeamWatchEvent): void {
    this.watch(event);
    this.tellScreen?.(event);
  }

  /** The call `id` is to start `agents`. They count from now on, or several calls at once count as one. */
  starts(id: string | undefined, agents: number, isAllowed = false): void {
    if (id === undefined) return;
    if (this.starting.size === 0) this.before = this.given;
    this.starting.set(id, { agents, isAllowed });
  }

  /** What was decided about the call `id` in the end: whoever was not let start does not count. */
  decided(id: string | undefined, isApproved: boolean): void {
    const call = id === undefined ? undefined : this.starting.get(id);
    if (call === undefined) return;
    if (isApproved) call.isAllowed = true;
    else this.starting.delete(id!);
  }

  /** The call `id` has answered: from now on its agents count as they were reported. */
  private answered(id: string): void {
    const call = this.starting.get(id);
    if (call === undefined) return;
    this.starting.delete(id);
    this.before = this.starting.size === 0 ? this.given : this.before + call.agents;
  }

  /** It was allowed here and then refused: none of its agents begins. */
  startsNone(id: string | undefined): void {
    if (id !== undefined) this.starting.delete(id);
  }

  /** `tools` as they are; those that start agents say first in their answer how many worked. */
  tellsIn(tools: readonly ToolDefinition[]): ToolDefinition[] {
    return tools.map((tool) => (STARTS.has(String(tool.name)) ? this.tells(tool) : tool));
  }

  private tells(tool: ToolDefinition): ToolDefinition {
    return {
      ...tool,
      execute: async (input, context) => {
        const id = callIdOf(input, context);
        try {
          return this.withNumbers(
            await tool.execute(input, context),
            id === undefined ? undefined : this.cut.get(id),
          );
        } finally {
          if (id !== undefined) this.answered(id);
        }
      },
    };
  }

  private withNumbers(result: JsonValue, some?: string): JsonValue {
    if (result === null || typeof result !== "object" || Array.isArray(result)) return result;
    // A call that only started its agents answers with the number of its parts under the same name: how many work is in the numbers.
    const { agents: parts, ...rest } = result;
    // First: a long result is cut at its end. A call that started nobody says that too.
    return {
      agents: {
        ...swarmForModel(this.numbers ?? this.nobody),
        ...(some === undefined ? {} : { theirAnswer: some }),
      },
      ...(typeof parts === "number" ? { parts, ...rest } : result),
    };
  }

  /**
   * What ran of the swarm beside the chat whose background task is `id`, once it has ended, counted with the rows of the screen.
   * Several swarms of one message share a board. Each has its own numbers then, and the last one to end those of all of them too:
   * what the person asked for was said of the message. Undefined for a swarm of an earlier window.
   */
  numbersOfSwarm(id: string, chat?: string): JsonObject | undefined {
    const boards = this.boardsByChat.get(chat ?? this.chatKey()) ?? this.boards;
    const isOfIt = (helper: TeamHelper | undefined): boolean =>
      helper !== undefined && (helper.beside === id || isOfIt(helper.team.of));
    const board = lastOf(boards.boards, (one) => [...one.helpers.values()].some(isOfIt));
    if (board === undefined) return undefined;
    const helpers = [...board.helpers.values()].filter(isOfIt);
    const isAlone = helpers.length === board.helpers.size;
    const whole = numbersOf(board);
    const agents = [...agentsOf(board)].filter(isOfIt);
    const counts = board.counts(agents);
    const begun = helpers.filter(({ end, queued }) => queued !== true && end !== "not begun");
    let left = agents.filter(({ queued }) => queued === true).length;
    let toBegin = 0;
    for (const run of new Set(helpers.map(({ team }) => team.runId)))
      toBegin += board.toBeginOf(run);
    left += counts.notBegun + toBegin;
    const own = swarmForModel({
      ...(isAlone ? whole : NOBODY),
      agents: new Set(begun.map(({ team, memberId }) => `${team.id} ${memberId}`)).size,
      atWork: agents.filter((one) => agentStateOf(one) === "working").length,
      mostAtOnce: isAlone ? whole.mostAtOnce : mostTogether(begun),
      tasks: counts.all + toBegin,
      done: counts.done + agents.filter(doesAgain).length,
      couldNot: counts.couldNot,
      noResult: counts.failed + counts.stopped,
      waitingForYou: counts.needsYou,
      toCome: 0,
      notBegun: left,
      goesOn: false,
    });
    const isLast = !isAlone && whole.atWork + whole.waitingForYou + whole.toCome === 0;
    return isLast
      ? { ...own, allSwarmsOfThatMessage: swarmForModel({ ...whole, goesOn: false }) }
      : own;
  }

  private get nobody(): SwarmNumbers {
    const wished = agentsWished(this.wish.text);
    return wished === undefined ? NOBODY : { ...NOBODY, wished };
  }

  /**
   * The message is answered: what Omega itself says of its agents then, below the answer and never as a part of it. The model
   * does not read it as its own words. `hasRow`: the chat shows a team in a row of its own (`tui/team-draw.ts`), and says it there.
   */
  afterAnswer(answer: string, hasRow: boolean): string | undefined {
    const board = this.boards.message;
    // A turn that Omega sends itself goes on counting from here.
    this.earlier = this.begun;
    this.starting.clear();
    this.before = 0;
    // Whoever has reported no end by now will not any more, and nobody comes for a task that is left. Background tasks go on.
    this.boards.messageEnded("ended", undefined);
    if (board !== undefined && board.helpers.size > 0)
      return hasRow ? undefined : swarmAfter(numbersOf(board));
    // Nobody worked because the person said no: then no agents did what the answer tells of them.
    return this.saidNo && tellsOfAgents(answer) ? swarmSentence(NOBODY) : undefined;
  }

  private _coordinatorPolicy: SwarmCoordinatorPolicy = createSwarmCoordinatorPolicy({ enabled: false });

  /** Active Coordinator-First execution policy for this chat (shared 1:1 with `@ohm` Console). */
  get coordinatorPolicy(): SwarmCoordinatorPolicy {
    return this._coordinatorPolicy;
  }

  /** Enable or disable Swarm Coordinator-First off-main-thread execution mode. */
  setCoordinatorMode(enabled: boolean, options?: Partial<SwarmCoordinatorPolicy>): void {
    this._coordinatorPolicy = createSwarmCoordinatorPolicy({ ...options, enabled });
  }

  /** Set Swarm execution mode (`on` = coordinator-first, `off` = inline, `auto` = advisory). */
  setExecutionMode(mode: "on" | "off" | "auto"): SwarmCoordinatorPolicy {
    this._coordinatorPolicy = createSwarmCoordinatorPolicy({
      enabled: mode === "on",
      mode: mode === "on" ? "coordinator" : mode,
    });
    return this._coordinatorPolicy;
  }

  /** Filter tools for the main thread using the active coordinator policy (alias of `coordinatorAllowedTools`). */
  filterMainThreadTools<T extends { readonly name: string }>(
    tools: readonly T[],
    options?: { readonly includeLightweightInspect?: boolean; readonly forceEnabled?: boolean },
  ): T[] {
    const policy =
      options?.forceEnabled === true && !this._coordinatorPolicy.enabled
        ? createSwarmCoordinatorPolicy({ enabled: true })
        : this._coordinatorPolicy;
    return coordinatorAllowedTools(tools, policy, options);
  }

  /** Build the Coordinator-First system directive injected on the main thread when Swarm Mode is ON. */
  coordinatorDirective(options?: {
    readonly baseModel?: string;
    readonly availableProviders?: readonly SwarmProviderCandidate[];
    readonly overrides?: Readonly<Record<string, SwarmMemberRouteOverride>>;
    readonly forceEnabled?: boolean;
  }): string {
    const policy =
      options?.forceEnabled === true && !this._coordinatorPolicy.enabled
        ? createSwarmCoordinatorPolicy({ enabled: true })
        : this._coordinatorPolicy;
    return buildSwarmCoordinatorDirective({
      policy,
      ...(options?.baseModel !== undefined ? { baseModel: options.baseModel } : {}),
      ...(options?.availableProviders !== undefined
        ? { availableProviders: options.availableProviders }
        : {}),
      ...(options?.overrides !== undefined ? { overrides: options.overrides } : {}),
    });
  }

  /** Assess whether a prompt MUST be delegated off-main-thread while Swarm Coordinator Mode is ON. */
  assessMainThreadWork(
    prompt: string,
    options?: {
      readonly baseModel?: string;
      readonly baseEffort?: string;
      readonly availableProviders?: readonly SwarmProviderCandidate[];
      readonly overrides?: Readonly<Record<string, SwarmMemberRouteOverride>>;
    },
  ): SwarmDelegationAssessment {
    return shouldDelegateOnMainThread({
      prompt,
      policy: this._coordinatorPolicy,
      ...(options?.baseModel !== undefined ? { baseModel: options.baseModel } : {}),
      ...(options?.baseEffort !== undefined ? { baseEffort: options.baseEffort } : {}),
      ...(options?.availableProviders !== undefined
        ? { availableProviders: options.availableProviders }
        : {}),
      ...(options?.overrides !== undefined ? { overrides: options.overrides } : {}),
    });
  }

  /**
   * Tools offered to the main thread: when Swarm Coordinator Mode is ON, gates heavy coding/shell/research
   * tools off the main thread so the main thread acts strictly as a responsive Coordinator, while wrapping
   * orchestration tools with `tellsIn`. When OFF, behaves identically to `tellsIn(tools)`.
   */
  mainThreadTools(
    tools: readonly ToolDefinition[],
    options?: { readonly includeLightweightInspect?: boolean },
  ): ToolDefinition[] {
    const gated = coordinatorAllowedTools(tools, this._coordinatorPolicy, options);
    return this.tellsIn(gated);
  }
}

/** The most of them that worked at the same time. */
function mostTogether(helpers: readonly TeamHelper[]): number {
  const changes = helpers.flatMap(({ begunAt, handedAt, endedAt }) => [
    { at: begunAt ?? handedAt, by: 1 },
    { at: endedAt ?? Number.POSITIVE_INFINITY, by: -1 },
  ]);
  let now = 0;
  let most = 0;
  // Who ends in the same moment in which another one begins has made room for it.
  for (const { by } of changes.sort((a, b) => a.at - b.at || a.by - b.by)) {
    now += by;
    most = Math.max(most, now);
  }
  return most;
}

function watchOwnerIds(event: TeamWatchEvent): {
  readonly runId?: string;
  readonly beside?: string;
  readonly lane?: string;
  readonly within?: string;
} {
  switch (event.kind) {
    case "forming":
    case "tasks":
      return {
        ...(event.runId !== undefined ? { runId: event.runId } : {}),
        ...(event.beside !== undefined ? { beside: event.beside } : {}),
        ...(event.lane !== undefined ? { lane: event.lane } : {}),
      };
    case "lane":
      return {
        lane: event.id,
        ...(event.within !== undefined ? { within: event.within } : {}),
      };
    case "lane-turn":
    case "lane-end":
    case "job":
      return { lane: event.id };
    case "step":
    case "step-end":
    case "ask":
    case "ask-end":
    case "result":
      return {
        ...(event.of.runId !== undefined ? { runId: event.of.runId } : {}),
        ...(event.of.lane !== undefined ? { lane: event.of.lane } : {}),
      };
    case "usage":
      return {
        ...(event.of?.runId !== undefined ? { runId: event.of.runId } : {}),
        ...(event.of?.lane !== undefined ? { lane: event.of.lane } : {}),
      };
    default:
      return {};
  }
}

function callIdOf(input: unknown, context: unknown): string | undefined {
  for (const from of [context, input]) {
    const id = from !== null && typeof from === "object" ? ownField(from, "callId") : undefined;
    if (typeof id === "string") return id;
  }
  return undefined;
}

/** The sentence says itself that this many were only asked for, or that none came. */
const ONLY_ASKED =
  /\b(?:asked|requested|wanted|want|instead|no|not|none|without|\w+n['’]t|cannot|can|could|would|if|rather|only|but|up to|limit)\b/iu;

/** Whether an answer says of agents, with their number, that they did something. */
export function tellsOfAgents(answer: string): boolean {
  // An answer in JSON is for a program.
  if (/^\s*[{[]/u.test(answer)) return false;
  const said = answer.replace(/^\s*(```|~~~)[\s\S]*?^\s*\1/gmu, "");
  return said
    .split(/(?<=[.!?])\s|\n/u)
    .some((sentence) => agentsNamedIn(sentence).length > 0 && !ONLY_ASKED.test(sentence));
}

import {
  buildSwarmCoordinatorDirective,
  coordinatorAllowedTools,
  createSwarmCoordinatorPolicy,
  shouldDelegateOnMainThread,
  type SwarmCoordinatorPolicy,
  type SwarmDelegationAssessment,
  type SwarmMemberRouteOverride,
  type SwarmProviderCandidate,
} from "@omega/core/society-coordination";
