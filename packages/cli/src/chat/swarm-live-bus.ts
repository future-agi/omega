/**
 * The swarms of a chat that work now, each under an id a person can type (`swarm-1`), and what is said to them meanwhile.
 *
 * - Words for a swarm or for one agent wait here until that agent makes its next step ({@link LiveSwarm.take}). Words for all of
 *   them reach those too that have not begun: they read them before anything else ({@link LiveSwarm.beforeItBegins}). An agent
 *   that ends before it read something goes on once more with it (swarm-live-run.ts), so nothing that was said is lost.
 * - More agents can join a swarm as long as it works ({@link LiveSwarm.add}).
 * - All swarms share one number of places ({@link SwarmPlaces}): a second swarm begins at once, however large the first one is.
 *
 * State only: no file, no clock that waits, no request to a model.
 */
import type { JsonObject } from "@omega/core";
import { MOST_AT_ONCE } from "../society/how-many-at-once.js";

/**
 * So many agents may one swarm have from its beginning to its end, those that are done counted too: as many as one call may start. More of
 * them come only from something that goes round in a circle, whatever was said yes to before.
 */
export const MOST_IN_A_SWARM = 10_000;
/** And so many all swarms that work now together. */
export const MOST_IN_ALL_SWARMS = 20_000;
/** So much of what was said to a swarm is kept for those that read it later; the oldest goes first. */
export const MOST_SAID_KEPT = 200;

/** Who speaks: the person, or the model of the chat. The agents are told which, and only the person's words count as theirs. */
export type SwarmVoice = "person" | "omega";

export interface SwarmNote {
  readonly text: string;
  readonly from: SwarmVoice;
  /** Where the answer in which the model says this has read a secret of the person: that holds for the swarm from now on too. */
  readonly secrets?: string;
  /** It was typed on the board, which shows it itself. */
  readonly isOnBoard?: true;
}

/** Who adds agents, and how many the person named. */
export interface SwarmGrowth extends Pick<SwarmNote, "from" | "secrets"> {
  readonly asked?: number;
}

/** One part of the work, as the call that asks for it names it. */
export interface SwarmPart {
  readonly goal: string;
  readonly role?: string;
  /** The files it writes; without them it reads only. */
  readonly files?: readonly string[];
}

export type SwarmAgentState = "waiting" | "working" | "done" | "failed" | "stopped";

export interface SwarmAgent {
  /** The id of its part: one for each agent of a swarm. */
  readonly part: string;
  readonly goal: string;
  readonly role?: string | undefined;
  readonly files: readonly string[];
  /** It joined while the swarm worked. */
  readonly isAdded: boolean;
  /** It joined the team itself, so the controls of the team know it as they know the first ones. */
  isOfTeam?: boolean;
  memberId?: string;
  /** What the board stops and writes to. */
  taskId?: string;
  state: SwarmAgentState;
}

/** What became of words that were said to a swarm. */
export interface SwarmHeard {
  /** So many agents have read them. */
  readonly read: number;
  /** So many ended without: they were stopped, or failed. */
  readonly missed: number;
}

export interface SwarmSaid {
  readonly swarm: LiveSwarm;
  /** They work now and read it at their next step. */
  readonly now: readonly SwarmAgent[];
  /** They have not begun, and read it first. */
  readonly later: readonly SwarmAgent[];
  /** Settles when every one of `now` has read it or has ended. */
  readonly heard: Promise<SwarmHeard>;
}

export type SwarmAdded =
  | { readonly ok: true; readonly swarm: LiveSwarm; readonly agents: readonly string[] }
  /** `isOver`: it ended meanwhile, so the work needs a swarm of its own. */
  | { readonly ok: false; readonly why: string; readonly isOver?: true };

export interface SwarmFacts {
  /** The chat it belongs to. */
  readonly chat: string;
  readonly name?: string | undefined;
  readonly about: string;
  readonly parts: readonly (SwarmPart & { readonly id: string })[];
  /** It goes on beside the chat; without that the answer waits for it. */
  readonly isBeside: boolean;
  /** What its call said about the folder: agents that join and write work in the same one. */
  readonly place: JsonObject;
  /** How many of so many agents may work at once. `asked`: the number the person named, if any. */
  readonly widthOf: (agents: number, asked: number | undefined) => number;
  readonly asked?: number | undefined;
}

/** What the run of the swarm does for it. */
export interface SwarmRun {
  /** Starts agents that were added; what it gives back says why it cannot. */
  readonly grows: (agents: readonly SwarmAgent[]) => Promise<string | undefined>;
  /** A secret was read by whoever speaks to it. */
  readonly secretRead: (source: string) => void;
  /** Stops one that joined. False for any other. */
  readonly stops: (part: string) => boolean;
  /** An agent has read what the person said. */
  readonly hasRead: (agent: SwarmAgent, note: SwarmNote) => void;
}

interface Waiting {
  readonly note: SwarmNote;
  readonly read: () => void;
  readonly missed: () => void;
}

const isOpen = ({ state }: SwarmAgent): boolean => state === "waiting" || state === "working";

export class LiveSwarm {
  readonly startedAt = Date.now();
  readonly agents = new Map<string, SwarmAgent>();
  /** The run and the node of its events, once the first one came. */
  runId?: string;
  nodeId?: string;
  private askedLater: number | undefined;
  private readonly unread = new Map<string, Waiting[]>();
  /** What was said to all of them: whoever begins later reads it first. */
  private readonly toAll: SwarmNote[] = [];
  /** What the person said to it, to all or to one: Omega hears of it with what the swarm found. */
  readonly saidByPerson: string[] = [];
  private run: SwarmRun | undefined;
  private isClosed = false;
  private wasStopped = false;
  /** Settles when nobody can join any more: whoever waits to be taken up is told at once. */
  private closes = (): void => undefined;
  private readonly closed = new Promise<void>((resolve) => (this.closes = resolve));
  /** The person holds it: who works goes on, nobody begins. */
  isHeld = false;

  constructor(
    readonly id: string,
    readonly facts: SwarmFacts,
    private readonly changed: () => void,
    /** How many agents all swarms that work now have. */
    private readonly inAll: () => number = () => this.agents.size,
  ) {
    for (const { id: part, goal, role, files } of facts.parts)
      this.agents.set(part, {
        part,
        goal,
        role,
        files: files ?? [],
        isAdded: false,
        state: "waiting",
      });
  }

  get chat(): string {
    return this.facts.chat;
  }

  /** The answer of the chat waits until this swarm is done. */
  get holdsAnswer(): boolean {
    return !this.facts.isBeside;
  }

  get isOver(): boolean {
    return this.isClosed;
  }

  /** How many of its agents may work at once now. Of a swarm that plans its parts itself nobody knows yet how many there will be. */
  get most(): number {
    const known = this.facts.parts.length === 0 ? 0 : this.agents.size;
    const { widthOf, asked } = this.facts;
    // Who asks for more agents later wants it to go faster: their number never makes the swarm slower.
    const later = this.askedLater === undefined ? 0 : widthOf(known, this.askedLater);
    return Math.max(1, widthOf(known, asked), later);
  }

  count(state: SwarmAgentState): number {
    let many = 0;
    for (const agent of this.agents.values()) if (agent.state === state) many += 1;
    return many;
  }

  /** Those that work or wait for their turn. */
  open(): readonly SwarmAgent[] {
    return [...this.agents.values()].filter(isOpen);
  }

  // ---- What its run tells

  /** From here on agents can join: the run takes them up. */
  opens(run: SwarmRun): void {
    this.run = run;
  }

  /** An agent begins. One that the plan of the swarm made itself is not known before. */
  begins(
    part: string,
    known: { readonly memberId?: string; readonly taskId?: string; readonly goal?: string },
  ): SwarmAgent {
    let agent = this.agents.get(part);
    if (agent === undefined) {
      agent = { part, goal: known.goal ?? "", files: [], isAdded: false, state: "waiting" };
      this.agents.set(part, agent);
    }
    // Nobody begins in a swarm that is over.
    if (this.isClosed) {
      agent.state = "stopped";
      return agent;
    }
    if (known.memberId !== undefined) agent.memberId = known.memberId;
    if (known.taskId !== undefined) agent.taskId = known.taskId;
    // One that failed and is tried again works again.
    agent.state = "working";
    this.changed();
    return agent;
  }

  ends(part: string, state: "done" | "failed" | "stopped"): void {
    const agent = this.agents.get(part);
    if (agent === undefined || !isOpen(agent)) return;
    agent.state = state;
    for (const { missed } of this.unread.get(part) ?? []) missed();
    this.unread.delete(part);
    this.changed();
  }

  /** What was said to all of them before this one began. It has read it with that. */
  beforeItBegins(part: string): readonly SwarmNote[] {
    const own = this.take(part);
    return [...this.toAll, ...own.filter((note) => !this.toAll.includes(note))];
  }

  /** What was said to this agent since its last step; it reads it now. */
  take(part: string): readonly SwarmNote[] {
    const waiting = this.unread.get(part);
    if (waiting === undefined || waiting.length === 0) return [];
    this.unread.delete(part);
    const agent = this.agents.get(part);
    for (const { note, read } of waiting) {
      if (agent !== undefined) this.run?.hasRead(agent, note);
      read();
    }
    return waiting.map(({ note }) => note);
  }

  hasUnread(part: string): boolean {
    return (this.unread.get(part)?.length ?? 0) > 0;
  }

  /** The person stops an agent that joined. */
  stop({ part }: SwarmAgent): boolean {
    return this.run?.stops(part) === true;
  }

  /** Nothing can join any more. Whoever has not read something never will. `isStopped`: the person ended it, so it does not go on elsewhere. */
  close(isStopped = false): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.wasStopped = isStopped;
    this.closes();
    for (const agent of this.agents.values()) if (isOpen(agent)) this.ends(agent.part, "stopped");
    this.changed();
  }

  // ---- What the person or the chat's model does

  /** Says something to all agents, or only to `to`. It comes back at once; `heard` tells when they have read it. */
  say(note: SwarmNote, to?: readonly SwarmAgent[]): SwarmSaid {
    if (note.secrets !== undefined) this.run?.secretRead(note.secrets);
    const whom = (to ?? [...this.agents.values()]).filter(isOpen);
    if (to === undefined) keepNewest(this.toAll, note);
    if (note.from === "person" && whom.length > 0)
      keepNewest(
        this.saidByPerson,
        to === undefined
          ? note.text
          : `(only to: ${whom.map(({ goal }) => goal.split("\n", 1)[0]!).join("; ")}) ${note.text}`,
      );
    const now = whom.filter(({ state }) => state === "working");
    const later = whom.filter(({ state }) => state === "waiting");
    let [read, missed] = [0, 0];
    const heard = new Promise<SwarmHeard>((resolve) => {
      const tell = (): void => {
        if (read + missed === now.length) resolve({ read, missed });
      };
      for (const { part } of now)
        this.wait(part, {
          note,
          read: () => {
            read += 1;
            tell();
          },
          missed: () => {
            missed += 1;
            tell();
          },
        });
      tell();
    });
    // Words for all are read by those that begin later in any case; words for one of them wait for it here.
    if (to !== undefined)
      for (const { part } of later)
        this.wait(part, { note, read: () => undefined, missed: () => undefined });
    return { swarm: this, now, later, heard };
  }

  private wait(part: string, waiting: Waiting): void {
    const list = this.unread.get(part);
    if (list === undefined) this.unread.set(part, [waiting]);
    else keepNewest(list, waiting)?.missed();
  }

  /** Named as the parts of a call are that has no ids: the board makes `Agent 9` of it where the task says no more. */
  private freePart(): string {
    let number = this.agents.size + 1;
    while (this.agents.has(`part-${number}`)) number += 1;
    return `part-${number}`;
  }

  private get over(): SwarmAdded {
    return this.wasStopped
      ? { ok: false, why: `${this.id} was stopped, so nobody joins it.` }
      : {
          ok: false,
          isOver: true,
          why: `${this.id} has ended, so nobody can join it any more.`,
        };
  }

  /** Why so many more agents are too many; undefined where there is room for all of them. */
  private noRoomFor(more: number): string | undefined {
    const [here, all] = [MOST_IN_A_SWARM - this.agents.size, MOST_IN_ALL_SWARMS - this.inAll()];
    if (more <= Math.min(here, all)) return undefined;
    const left = Math.max(0, Math.min(here, all)).toLocaleString("en-US");
    return here <= all
      ? `${this.id} has room for ${left} more agents: one swarm has up to ${MOST_IN_A_SWARM.toLocaleString("en-US")}, those that are done counted too.`
      : `There is room for ${left} more agents: all swarms that work now have up to ${MOST_IN_ALL_SWARMS.toLocaleString("en-US")} together.`;
  }

  /**
   * More agents for this swarm. Those that find no free place wait for one, as its first ones do. They have their room from the moment they
   * are asked for, so calls at the same time cannot pass the limit together. When the swarm ends meanwhile, nobody has joined.
   */
  async add(parts: readonly SwarmPart[], { asked, secrets }: SwarmGrowth): Promise<SwarmAdded> {
    const { run } = this;
    if (this.isClosed || run === undefined) return this.over;
    const full = this.noRoomFor(parts.length);
    if (full !== undefined) return { ok: false, why: full };
    if (secrets !== undefined) run.secretRead(secrets);
    const agents = parts.map(({ goal, role, files }): SwarmAgent => {
      const agent: SwarmAgent = {
        part: this.freePart(),
        goal,
        role,
        files: files ?? [],
        isAdded: true,
        state: "waiting",
      };
      this.agents.set(agent.part, agent);
      return agent;
    });
    if (asked !== undefined) this.askedLater = Math.max(this.askedLater ?? 0, asked);
    const why = await Promise.race([run.grows(agents), this.closed.then(() => "")]);
    if (why !== undefined || this.isClosed) {
      for (const { part } of agents) this.agents.delete(part);
      this.changed();
      return this.isClosed ? this.over : { ok: false, why: why! };
    }
    this.changed();
    return { ok: true, swarm: this, agents: agents.map(({ part }) => part) };
  }
}

/** Puts `one` behind the others, and gives back the oldest one where there are too many now. */
function keepNewest<One>(kept: One[], one: One): One | undefined {
  kept.push(one);
  return kept.length > MOST_SAID_KEPT ? kept.shift() : undefined;
}

/**
 * The places of all swarms together. A free one goes to the swarm with the fewest agents at work, so a large swarm does not
 * keep a small one waiting. A swarm of which nobody works yet begins with one agent also when all places are taken.
 */
export class SwarmPlaces {
  private readonly taken = new Map<LiveSwarm, Set<string>>();
  private waiting: {
    readonly swarm: LiveSwarm;
    readonly part: string;
    readonly go: () => void;
    readonly stop: () => void;
  }[] = [];

  constructor(private readonly most = MOST_AT_ONCE) {}

  get inUse(): number {
    let all = 0;
    for (const parts of this.taken.values()) all += parts.size;
    return all;
  }

  private isFree(swarm: LiveSwarm): boolean {
    if (swarm.isHeld || swarm.isOver) return false;
    const own = this.taken.get(swarm)?.size ?? 0;
    return own === 0 || (own < swarm.most && this.inUse < this.most);
  }

  private give(swarm: LiveSwarm, part: string): void {
    const parts = this.taken.get(swarm) ?? new Set();
    this.taken.set(swarm, parts.add(part));
  }

  /** Comes back with true when `part` has a place. False when `signal` or the end of the swarm ends the wait: then it has none, and must not begin. */
  async take(swarm: LiveSwarm, part: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted === true || swarm.isOver) return false;
    if (this.taken.get(swarm)?.has(part) === true) return true;
    if (!this.waiting.some((one) => one.swarm === swarm) && this.isFree(swarm)) {
      this.give(swarm, part);
      return true;
    }
    return new Promise<boolean>((resolve) => {
      const stop = (): void => {
        signal?.removeEventListener("abort", stop);
        this.waiting = this.waiting.filter((one) => one !== entry);
        resolve(false);
      };
      const entry = {
        swarm,
        part,
        go: () => {
          signal?.removeEventListener("abort", stop);
          this.give(swarm, part);
          resolve(true);
        },
        stop,
      };
      this.waiting.push(entry);
      signal?.addEventListener("abort", stop, { once: true });
      this.look();
    });
  }

  leave(swarm: LiveSwarm, part: string): void {
    const parts = this.taken.get(swarm);
    if (parts?.delete(part) === true) {
      if (parts.size === 0) this.taken.delete(swarm);
      this.look();
    }
  }

  /** The swarm is over: its places are free, and whoever still waits for one of them is sent away. */
  gone(swarm: LiveSwarm): void {
    this.taken.delete(swarm);
    for (const { stop } of this.waiting.filter((one) => one.swarm === swarm)) stop();
    this.look();
  }

  /** Gives away what is free. */
  look(): void {
    for (;;) {
      const [next] = this.waiting
        .filter(({ swarm }) => this.isFree(swarm))
        .sort(
          (a, b) => (this.taken.get(a.swarm)?.size ?? 0) - (this.taken.get(b.swarm)?.size ?? 0),
        );
      if (next === undefined) return;
      this.waiting = this.waiting.filter((one) => one !== next);
      next.go();
    }
  }
}

/** What a person can call an agent: its name on the screen, its role, its part or its file. */
export type NamesOfAgents = (swarm: LiveSwarm) => ReadonlyMap<string, string>;

export type SwarmFound =
  { readonly swarm: LiveSwarm; readonly agents?: readonly SwarmAgent[] } | { readonly why: string };

const plain = (name: string): string =>
  name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");

export class SwarmLiveBus {
  readonly places = new SwarmPlaces();
  /** The names on the board. Without a board an agent is known by its role and its part. */
  names: NamesOfAgents = () => new Map();
  /** Called when a swarm begins. */
  onBegin: (swarm: LiveSwarm) => void = () => undefined;
  private readonly living = new Set<LiveSwarm>();
  private readonly numbers = new Map<string, number>();
  private readonly listeners = new Set<() => void>();

  begin(facts: SwarmFacts): LiveSwarm {
    const number = (this.numbers.get(facts.chat) ?? 0) + 1;
    this.numbers.delete(facts.chat);
    this.numbers.set(facts.chat, number);
    while (this.numbers.size > 256) {
      const oldest = this.numbers.keys().next().value;
      if (oldest === undefined) break;
      this.numbers.delete(oldest);
    }
    const swarm = new LiveSwarm(
      `swarm-${number}`,
      facts,
      () => this.changed(),
      () => this.inAllSwarms(),
    );
    this.living.add(swarm);
    this.onBegin(swarm);
    this.changed();
    return swarm;
  }

  /** The agents of all swarms that work now, those that are done counted too. */
  private inAllSwarms(): number {
    let all = 0;
    for (const { agents } of this.living) all += agents.size;
    return all;
  }

  /** `isStopped`: the person ended it. */
  over(swarm: LiveSwarm, isStopped = false): void {
    swarm.close(isStopped);
    this.living.delete(swarm);
    this.places.gone(swarm);
    this.changed();
  }

  /** Of every chat. */
  all(): Iterable<LiveSwarm> {
    return this.living;
  }

  /** Those of one chat that work, the oldest first. */
  live(chat: string): readonly LiveSwarm[] {
    return [...this.living].filter((swarm) => swarm.chat === chat && !swarm.isOver);
  }

  /** The id of the swarm whose events have this run id, for the board. */
  idOfRun(runId: string | undefined): string | undefined {
    if (runId === undefined) return undefined;
    for (const swarm of this.living) if (swarm.runId === runId) return swarm.id;
    return undefined;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  /** The agent of a task on the board, in whichever swarm. */
  ofTask(taskId: string): { readonly swarm: LiveSwarm; readonly agent: SwarmAgent } | undefined {
    for (const swarm of this.living)
      for (const agent of swarm.agents.values())
        if (agent.taskId === taskId && isOpen(agent)) return { swarm, agent };
    return undefined;
  }

  /**
   * Whom somebody means. Without an id it is the newest swarm; with the name of an agent the newest one that has it. A name that
   * fits several agents of different names is sent back with those names, so that nobody hears what was meant for another.
   */
  find(chat: string, wanted: { readonly swarm?: string; readonly agent?: string }): SwarmFound {
    const live = this.live(chat);
    if (live.length === 0) return { why: "No swarm works now." };
    const ids = live.map(({ id }) => id).join(", ");
    let among = [...live].reverse();
    if (wanted.swarm !== undefined) {
      const id = wanted.swarm.trim().toLowerCase();
      among = among.filter((swarm) => swarm.id === id || swarm.id === `swarm-${id}`);
      if (among.length === 0)
        return { why: `${wanted.swarm} does not work now. These do: ${ids}.` };
    }
    if (wanted.agent === undefined) return { swarm: among[0]! };
    const name = plain(wanted.agent);
    let several: string[] = [];
    if (name !== "")
      for (const swarm of among) {
        const names = this.names(swarm);
        const found = called(swarm, name, names);
        if (found.length > 1 && !isOneName(found, name, names)) {
          several = found.map((agent) => nameIn(names, agent));
          continue;
        }
        if (found.length > 0) return { swarm, agents: found };
      }
    if (several.length > 0)
      return { why: `${wanted.agent}${FITS_SEVERAL}${shortList([...new Set(several)])}.` };
    const open = among.flatMap((swarm) => {
      const names = this.names(swarm);
      return swarm.open().map((agent) => nameIn(names, agent));
    });
    return {
      why: `No agent called ${wanted.agent} works now. ${open.length === 0 ? "" : `These do: ${shortList([...new Set(open)])}.`}`.trim(),
    };
  }

  /** What these agents are called, in their order. */
  namesOf(swarm: LiveSwarm, agents: readonly SwarmAgent[]): readonly string[] {
    const names = this.names(swarm);
    return agents.map((agent) => nameIn(names, agent));
  }
}

type Names = ReadonlyMap<string, string>;
const nameIn = (names: Names, { part, role }: SwarmAgent): string =>
  names.get(part) ?? role ?? part;

/** The agents with exactly this name, else with this role, part or file, else those whose name begins with it. */
function called(swarm: LiveSwarm, name: string, names: Names): readonly SwarmAgent[] {
  const open = swarm.open();
  const own = ({ part }: SwarmAgent): string => plain(names.get(part) ?? "");
  const ways: ((agent: SwarmAgent) => boolean)[] = [
    (agent) => own(agent) === name,
    ({ part, memberId, role }) =>
      [part, memberId, role].some((one) => one !== undefined && plain(one) === name),
    ({ files }) =>
      files.some((file) => {
        const base = file.split(/[/\\]/u).at(-1) ?? file;
        return plain(base) === name || plain(base.replace(/\.[^.]+$/u, "")) === name;
      }),
    ...(name.length < 3
      ? []
      : [
          (agent: SwarmAgent) => own(agent).startsWith(name),
          ({ role }: SwarmAgent) => role !== undefined && plain(role).startsWith(name),
        ]),
  ];
  for (const way of ways) {
    const found = open.filter(way);
    if (found.length > 0) return found;
  }
  return [];
}

/** Several agents of one role: whoever calls the role means all of them. */
const isOneName = (found: readonly SwarmAgent[], name: string, names: Names): boolean =>
  found.every(({ role }) => role !== undefined && plain(role) === name) ||
  (names.size > 0 && new Set(found.map(({ part }) => names.get(part))).size === 1);

/** Behind a name that is not enough. */
export const FITS_SEVERAL = " fits several agents: ";
const NAMED = 8;
export const shortList = (names: readonly string[]): string =>
  names.length <= NAMED
    ? names.join(", ")
    : `${names.slice(0, NAMED).join(", ")} and ${names.length - NAMED} more`;
