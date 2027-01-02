/**
 * Everything that runs in a chat, as a list of jobs: swarms, workflows, plans, single agents and commands. It reads the
 * teams of the chat (`team-boards.ts`) and the commands beside it (`background-tray.ts`); it takes no events, writes no
 * file and draws nothing. The rows below the message box, the right side, the pages and the bottom row all take their
 * numbers and their words for a state from here, so that no two places can say two numbers.
 */
import { PLAN_JOB, PLAN_RUN, type StepWords } from "../../society/member-watch.js";
import { numbersOf, whyFewer } from "../swarm-numbers.js";
import { type AgentState, agentStateOf, doesAgain, newestFirst, withTeams } from "./agent-tries.js";
import type { TrayEntry } from "./background-tray.js";
import type { TeamBoards } from "./team-boards.js";
import type { BoardHandoffEntry, TeamParty } from "./team-feed.js";
import { foldersIn, isReservedName, roleName, shortName } from "./team-names.js";
import { jobName, nameKey } from "./team-names.js";
import {
  lastOf,
  type TeamBoardModel,
  type TeamGroup,
  type TeamHelper,
  timeOfHelper,
} from "./team-rows.js";
import { AGENT, countOf, plainNumber, teamClock } from "./team-words.js";
import { toldJob } from "./told-jobs.js";

export { type AgentState, agentStateOf } from "./agent-tries.js";

export type JobKind = "swarm" | "workflow" | "plan" | "agent" | "command";

/**
 * How many agents of a job are in each state; `all` is the sum of the seven. Agents that nobody has begun yet are counted
 * as `waiting` before `Job.agents` knows them. A command counts as one, and stays out of `JobsNow.sum`.
 */
export interface JobNumbers {
  readonly all: number;
  readonly needsYou: number;
  readonly failed: number;
  readonly working: number;
  readonly stopping: number;
  readonly waiting: number;
  readonly done: number;
  readonly stopped: number;
  /** What the person asked for. */
  readonly asked?: number;
  /** How many may work at the same time. */
  readonly atOnce?: number;
  /** Why fewer work than the person asked for: a whole sentence, shown as it is. */
  readonly whyFewer?: string;
  /** In a second try: of those `done` so many are done once more now. They work too, and the words of a state count them. */
  readonly again?: number;
}

/** One step of a workflow or a plan. */
export interface JobStep {
  readonly id: string;
  readonly name: string;
  readonly state: AgentState;
  /** What it does now: `Reading src/map.js`. */
  readonly now?: string;
  /** When it began; for one that needs you, since when it waits for you. */
  readonly since?: number;
  readonly endedAt?: number;
  /** What came out of it, or why it failed; for one that asks you, the command that answers it. */
  readonly found?: string;
  /** The agent that does it, when one does: `TeamHelper.id`. */
  readonly agent?: TeamParty;
  /** What a workflow asks you here, in its own words, and the command that answers it. */
  readonly asks?: { readonly text: string; readonly command: string };
}

/** A folder, or a group of work, inside a large swarm. */
export interface JobPart {
  readonly name: string;
  readonly numbers: JobNumbers;
  /** As {@link Job.agents}, for this part only. */
  readonly agents?: () => Iterable<TeamHelper>;
}

export interface Job {
  /** `<startedAt of its board>/<group>`, `/<agent>` behind it for a single one; the same after the chat was opened again. */
  readonly id: string;
  readonly kind: JobKind;
  /** Whole words; it never changes. */
  readonly name: string;
  /** The job in one sentence, as it was written: a page begins it with a capital letter. Empty when nobody said it. */
  readonly about: string;
  readonly startedAt: number;
  readonly endedAt?: number;
  /** A workflow, a plan or a script that has not ended, also while no agent of it works. */
  readonly goesOn?: true;
  readonly numbers: JobNumbers;
  /** Workflow and plan. `numbers` counts their agents, never their steps. */
  readonly steps?: readonly JobStep[];
  /** From 25 agents on. */
  readonly parts?: readonly JobPart[];
  /** The newest step that runs. `who` is an agent or a step; for a single agent or a command it is the job's own name. */
  readonly now?: { readonly who: string; readonly does: string };
  /** After the end: a failure first, else the last result. It is a failure when `numbers.failed` is not 0. */
  readonly outcome?: { readonly who: string; readonly says: string };
  readonly isSecondTry?: true;
  /** Absent as soon as one price is unknown. */
  readonly usd?: number;
  /** 1 for the first try. */
  readonly tryNumber: number;
  /** Agents on demand, newest begun first, those that wait for their turn last; nothing is copied for a drawing. */
  readonly agents: () => Iterable<TeamHelper>;
  /** What Enter opens. */
  readonly open: JobPage;
  /** It has not begun and waits for the job of this name; `now` says so in words. */
  readonly waitsFor?: string;
  /** Root TeamGroups preserving recursive Agent -> Sub-agent -> Sub-sub-agent hierarchy. */
  readonly groups?: readonly TeamGroup[];
  /** Live bounded Message Board posts belonging to this job's board. */
  readonly boardFeed?: () => readonly BoardHandoffEntry[];
}

export interface JobsSum {
  /** The jobs that go on; when none of them does, all that have ended. */
  readonly swarms: number;
  readonly workflows: number;
  readonly plans: number;
  /** Agents that are a job of their own; `numbers` has all agents. */
  readonly agents: number;
  /** Commands that run. */
  readonly commands: number;
  /** All agents of all jobs, also of those that have ended. */
  readonly numbers: JobNumbers;
  /** How many jobs with agents go on; one does also while Omega puts together what its agents have found. */
  readonly goOn?: number;
}

export interface JobsNow {
  /** Goes up with each change; a drawing with the same number is not made again. */
  readonly version: number;
  /** In the order they began; commands stand behind all others. */
  readonly jobs: readonly Job[];
  readonly sum: JobsSum;
}

/**
 * `board` is `startedAt` of its board. `group` is the first try of a team, or the script or the plan, so the page stays open
 * when a second try begins: {@link groupOf} gives the one that is under way. `agent` is `TeamHelper.id`, `task` the id of a row of the tray.
 */
export type JobPage =
  | { readonly board: number; readonly group?: string; readonly agent?: TeamParty }
  | { readonly task: string };

// ---- States and their words

const FIELDS = {
  "needs you": "needsYou",
  failed: "failed",
  working: "working",
  stopping: "stopping",
  waiting: "waiting",
  done: "done",
  stopped: "stopped",
} as const satisfies Record<AgentState, keyof JobNumbers>;

const NONE = {
  all: 0,
  needsYou: 0,
  failed: 0,
  working: 0,
  stopping: 0,
  waiting: 0,
  done: 0,
  stopped: 0,
} as const satisfies JobNumbers;

/** The most urgent true thing first. */
const URGENT: readonly AgentState[] = [
  "needs you",
  "working",
  "stopping",
  "waiting",
  "failed",
  "stopped",
  "done",
];

/** Everybody who works, also at a part that has a result already. */
const atWork = ({ working, again = 0 }: JobNumbers): number => working + again;

export interface StateWords {
  /** For the colour. */
  readonly is: AgentState;
  readonly words: string;
}

/**
 * How a job stands, in the fewest words: `1 needs you`, `4 working`, `waiting`, `1 failed`, `3 stopped`, `done`. With
 * `needsYouBelow` whoever needs you has a row directly below, and the job says how many others work.
 */
export function jobStateWords(job: Job, needsYouBelow = false): StateWords {
  const { kind, steps = [], endedAt, goesOn } = job;
  const numbers = { ...job.numbers, working: atWork(job.numbers) };
  const has = (state: AgentState): boolean =>
    numbers[FIELDS[state]] > 0 || (numbers.all === 0 && steps.some((one) => one.state === state));
  let is = URGENT.find(has) ?? (endedAt === undefined ? "waiting" : "done");
  // Between two steps nobody works, and what is done is not all of it.
  if (goesOn === true && numbers.needsYou + numbers.working + numbers.stopping === 0)
    is = steps.some(({ state }) => state === "working") ? "working" : "waiting";
  if (needsYouBelow && is === "needs you" && has("working")) is = "working";
  if (kind === "command") return { is, words: is === "working" ? "running" : is };
  const count = numbers[FIELDS[is]];
  const isNumbered = is !== "waiting" && is !== "done" && (is !== "stopped" || kind === "swarm");
  if (kind === "agent" || count === 0 || !isNumbered) return { is, words: is };
  const said = is === "needs you" && count > 1 ? "need you" : is;
  return { is, words: `${plainNumber(count)} ${said}` };
}

/** `swarm of 50`, `workflow`, `plan`, `agent`, `command`. */
export function jobKindWords({ kind, numbers }: Job): string {
  // How many it will have is not known before Omega has cut the job up.
  if (kind === "swarm" && numbers.all === 0) return kind;
  return kind === "swarm" ? `swarm of ${plainNumber(numbers.all)}` : kind;
}

/** How far a job is, in the pieces that have colours of their own. */
export interface JobFar {
  /** `187`; absent where only a time stands. */
  readonly done?: string;
  /** `of 300 done`, `of 5 steps done`, or the time. */
  readonly rest: string;
  /** `3 failed`, while the others go on: `187 of 300 done, 3 failed`. */
  readonly failed?: string;
}

export function jobFar(job: Job, now: number): JobFar {
  const { kind, steps, numbers, startedAt, endedAt } = job;
  if (kind === "swarm" && numbers.all === 0) return { rest: "" };
  if (kind === "command") return { rest: teamClock((endedAt ?? now) - startedAt) };
  if (kind === "agent") {
    const [only] = job.agents();
    return { rest: teamClock(only === undefined ? 0 : timeOfHelper(only, now)) };
  }
  if (steps !== undefined) {
    const done = steps.filter(({ state }) => state === "done").length;
    return { done: plainNumber(done), rest: `of ${countOf(steps.length, "step")} done` };
  }
  return {
    done: plainNumber(numbers.done),
    rest: `of ${plainNumber(numbers.all)} done`,
    ...(numbers.failed > 0 && endedAt === undefined
      ? { failed: `${plainNumber(numbers.failed)} failed` }
      : {}),
  };
}

/** The sum of all jobs in words, for the bottom row and for the head of the right side. */
export interface SumWords {
  /** `1 needs you`, for amber. */
  readonly needsYou?: string;
  /** `2 swarms, 1 workflow`; empty when only single agents are there. */
  readonly kinds: string;
  /** `13 agents working`; `ended` when nobody goes on. */
  readonly agents: string;
  /** Both in one, the longest first: the first that has room is taken. Empty when there is no agent. */
  readonly forms: readonly string[];
  /** Only when nobody goes on. */
  readonly failed?: string;
  readonly stopped?: string;
  /** `1 command`. */
  readonly commands?: string;
}

export function sumWords({
  swarms,
  workflows,
  plans,
  agents,
  commands,
  numbers,
  goOn = 0,
}: JobsSum): SumWords {
  const { all, needsYou, stopping, waiting, done, failed, stopped } = numbers;
  const working = atWork(numbers);
  const nobodyWorks = needsYou + working + stopping + waiting === 0;
  const isOver = nobodyWorks && goOn === 0;
  const named = [
    ...(swarms > 0 ? [countOf(swarms, "swarm")] : []),
    ...(workflows > 0 ? [countOf(workflows, "workflow")] : []),
    ...(plans > 0 ? [countOf(plans, "plan")] : []),
  ];
  const kinds = named.join(", ");
  const beside = {
    ...(needsYou > 0
      ? { needsYou: `${plainNumber(needsYou)} ${needsYou === 1 ? "needs" : "need"} you` }
      : {}),
    ...(commands > 0 ? { commands: countOf(commands, "command") } : {}),
  };
  if (all === 0 && named.length === 0) return { kinds, agents: "", forms: [], ...beside };
  if (isOver && all > 0)
    return {
      kinds,
      agents: "ended",
      forms: [`${[...named, ...(agents > 0 ? [countOf(agents, AGENT)] : [])].join(", ")} ended`],
      ...(failed > 0 ? { failed: `${plainNumber(failed)} failed` } : {}),
      ...(stopped > 0 ? { stopped: `${plainNumber(stopped)} stopped` } : {}),
      ...beside,
    };
  // A step that no agent does, or a question to you: nobody works, and "0 agents" is no news.
  if (all === 0 || (needsYou > 0 && working + stopping + waiting === 0))
    return { kinds, agents: "", forms: kinds === "" ? [] : [kinds], ...beside };
  const [count, state] = nobodyWorks
    ? done > 0
      ? [done, "done"]
      : [failed, "failed"]
    : working > 0 || (stopping === 0 && waiting === 0)
      ? [working, "working"]
      : stopping > 0
        ? [stopping, "stopping"]
        : [waiting, "waiting"];
  const long = `${countOf(count, AGENT)} ${state}`;
  const short = `${plainNumber(count)} ${state}`;
  const both = [long, short].map((one) => [...named, one].join(", "));
  return {
    kinds,
    agents: long,
    forms: named.length === 0 ? [long, short] : [...both, long, short],
    ...beside,
  };
}

const capital = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** `Reading src/mail.js`, `Running npm test`, `Searching for fetch(`: whole, a row makes it shorter. */
export function stepNow({ doing, subject }: StepWords): string {
  if (subject === "") return capital(doing);
  return `${capital(doing)}${doing === "searching" ? " for" : ""} ${subject}`;
}

/** What an agent does now, or what it needs from you; undefined between two steps, and after its end. */
export function agentNow(helper: TeamHelper): string | undefined {
  if (helper.end !== undefined) return undefined;
  if (helper.needs !== undefined) {
    const page = /^https?:\/\/(\S+)$/u.exec(helper.needs.what)?.[1];
    return page === undefined ? `Needs your yes: ${helper.needs.what}` : `Wants to open ${page}`;
  }
  const step = runningStep(helper);
  return step === undefined ? undefined : stepNow(step.words);
}

function runningStep({ steps }: TeamHelper): TeamHelper["steps"][number] | undefined {
  return lastOf(steps, ({ endedAt }) => endedAt === undefined);
}

export { NAME_ROOM, NAME_ROOM_NARROW, shortName } from "./team-names.js";

// ---- Counting

interface Facts {
  readonly numbers: JobNumbers;
  readonly endedAt?: number;
  readonly now?: { readonly who: string; readonly does: string };
  readonly outcome?: { readonly who: string; readonly says: string };
  readonly usd?: number;
}

interface Counted {
  /** Tasks that nobody has yet, beside those that `agents` knows. */
  readonly toBegin?: number;
  /** Nobody will begin what has not begun. */
  readonly isLeft?: boolean;
  /** Nothing more comes, also when all of its agents have ended. */
  readonly isOver?: boolean;
}

/** All that is said about the agents of one job, in one pass. */
const factsMemo = new WeakMap<object, Map<string, Facts>>();

export function factsOf(
  agents: Iterable<TeamHelper>,
  { toBegin = 0, isLeft = false, isOver = true }: Counted = {},
): Facts {
  const source = agents as object;
  const all = Array.isArray(agents) ? agents : [...agents];
  const memoKey = `${toBegin}:${isLeft ? 1 : 0}:${isOver ? 1 : 0}`;
  const cachedForSource = factsMemo.get(source);
  const cached = cachedForSource?.get(memoKey);
  if (cached !== undefined) return cached;

  const count: { -readonly [Key in keyof typeof NONE]: number } = { ...NONE };
  const later = isLeft ? "stopped" : "waiting";
  let again = 0;
  let goesOn = false;
  let endedAt = 0;
  let newest: { readonly helper: TeamHelper; readonly at: number } | undefined;
  let last: TeamHelper | undefined;
  let lost: TeamHelper | undefined;
  let usd: number | undefined;
  let hasPrice = true;
  for (const helper of all) {
    count.all += 1;
    // Nobody has it yet, so nothing else is known of it.
    if (helper.memberId === "") {
      count[later] += 1;
      continue;
    }
    const state = agentStateOf(helper);
    const isAgain = doesAgain(helper);
    count[isAgain ? "done" : FIELDS[state]] += 1;
    if (isAgain) goesOn = true;
    if (isAgain && state === "working") again += 1;
    if (helper.tokens !== undefined) {
      if (helper.tokens.usd === undefined || helper.tokens.unknown > 0) hasPrice = false;
      else usd = (usd ?? 0) + helper.tokens.usd;
    }
    if (helper.end === undefined) {
      const at = state === "working" ? runningStep(helper)?.at : undefined;
      if (at !== undefined && (newest === undefined || at > newest.at)) newest = { helper, at };
      continue;
    }
    const at = helper.endedAt ?? helper.heardAt;
    endedAt = Math.max(endedAt, at);
    if (state === "failed" && at >= (lost?.endedAt ?? 0)) lost = helper;
    if (last === undefined || at >= (last.endedAt ?? last.heardAt)) last = helper;
  }
  count.all += toBegin;
  count[later] += toBegin;
  const isEnded =
    isOver &&
    count.all > 0 &&
    !goesOn &&
    count.needsYou + count.working + count.stopping + count.waiting === 0;
  const does = newest === undefined ? undefined : agentNow(newest.helper);
  const told = lost ?? last;
  const says =
    told === undefined
      ? undefined
      : lost === undefined
        ? (told.sentence ?? told.reason)
        : (told.reason ?? told.sentence);
  const facts: Facts = {
    numbers: again === 0 ? count : { ...count, again },
    ...(isEnded ? { endedAt } : {}),
    ...(newest !== undefined && does !== undefined
      ? { now: { who: newest.helper.name, does } }
      : {}),
    ...(isEnded && told !== undefined && says !== undefined
      ? { outcome: { who: told.name, says: capital(says) } }
      : {}),
    ...(hasPrice && usd !== undefined ? { usd } : {}),
  };
  const memo = cachedForSource ?? new Map<string, Facts>();
  memo.set(memoKey, facts);
  factsMemo.set(source, memo);
  return facts;
}

/** The sum over some jobs: also for a screen that shows only a part of {@link JobsNow.jobs}. */
export function sumOf(jobs: readonly Job[]): JobsSum {
  const numbers: { -readonly [Key in keyof typeof NONE]: number } = { ...NONE };
  const withAgents = jobs.filter(({ kind }) => kind !== "command");
  for (const job of withAgents)
    for (const key of Object.keys(NONE) as (keyof typeof NONE)[]) numbers[key] += job.numbers[key];
  const again = withAgents.reduce((sum, { numbers: one }) => sum + (one.again ?? 0), 0);
  const goOn = withAgents.filter(({ endedAt }) => endedAt === undefined);
  const counted = goOn.length > 0 ? goOn : withAgents;
  const of = (kind: JobKind): number => counted.filter((job) => job.kind === kind).length;
  return {
    swarms: of("swarm"),
    workflows: of("workflow"),
    plans: of("plan"),
    agents: of("agent"),
    commands: jobs.filter(({ kind, endedAt }) => kind === "command" && endedAt === undefined)
      .length,
    numbers: again === 0 ? numbers : { ...numbers, again },
    goOn: goOn.length,
  };
}

// ---- From the teams of the chat to jobs

/** The first try of a team: its id is the id of the job, whatever try is under way. */
function firstTry(group: TeamGroup): TeamGroup {
  let first = group;
  while (first.before !== undefined) first = first.before;
  return first;
}

/** What the teams right below Omega have in common that are one job. */
const keyOf = (group: TeamGroup): string => group.job?.id ?? firstTry(group).id;

/** A job of its own is each background task that belongs to no script and no plan. */
const isSingles = ({ runId, job }: TeamGroup): boolean => runId === PLAN_RUN && job === undefined;

/** The tasks that nobody has begun, of every run at work in `groups`, also of a team that one of the agents has started. */
export function laterIn(
  board: TeamBoardModel,
  groups: readonly TeamGroup[],
  seen: Set<string>,
): { readonly named: readonly TeamHelper[]; readonly unnamed: number } {
  const named: TeamHelper[] = [];
  let unnamed = 0;
  const look = (some: readonly TeamGroup[]): void => {
    for (const group of some) {
      const { runId, helpers, teams, before } = group;
      if (runId !== PLAN_RUN && !seen.has(runId)) {
        seen.add(runId);
        const left = board.toBeginOf(runId);
        // Somebody may have begun something that was not told: never more wait than there are tasks left.
        const told = left === 0 ? [] : [...board.waitingIn(group)].slice(0, left);
        named.push(...told);
        unnamed += left - told.length;
      }
      for (const { teams: below } of helpers) if (below.length > 0) look(below);
      if (teams.length > 0) look(teams);
      if (before !== undefined) look([before]);
    }
  };
  look(groups);
  return { named, unnamed };
}

const jobsByBoardVersion = new WeakMap<
  TeamBoardModel,
  { readonly version: number; readonly jobs: readonly Job[] }
>();

/** Jobs that a run of agents makes, memoized per board.version so unchanged boards stay O(1). */
export function jobsOf(board: TeamBoardModel): readonly Job[] {
  const cached = jobsByBoardVersion.get(board);
  if (cached !== undefined && cached.version === board.version) {
    return cached.jobs;
  }
  const built = buildJobsOf(board);
  jobsByBoardVersion.set(board, { version: board.version, jobs: built });
  return built;
}

function buildJobsOf(board: TeamBoardModel): Job[] {
  const jobs: Job[] = [];
  const isLeft = board.endedAt !== undefined;
  const planLeft = board.toBeginOf(PLAN_RUN);
  // Workflows, plans and scripts were told with their steps (`told-jobs.ts`), also before anybody works on them.
  const together = new Map<string, TeamGroup[]>([...board.jobs.all()].map(({ id }) => [id, []]));
  const arrival: (
    | { readonly kind: "group"; readonly key: string }
    | { readonly kind: "single"; readonly group: TeamGroup; readonly helper: TeamHelper }
  )[] = [...together.keys()].map((key) => ({ kind: "group", key }));
  /** The runs whose tasks to come are counted already: each stands at one job. */
  const seen = new Set<string>();
  for (const group of board.roots) {
    if (isSingles(group)) {
      for (const helper of group.helpers) arrival.push({ kind: "single", group, helper });
      continue;
    }
    const key = keyOf(group);
    const known = together.get(key);
    if (known === undefined) {
      together.set(key, [group]);
      arrival.push({ kind: "group", key });
    } else known.push(group);
  }
  // A plan is there as soon as its tasks are known and somebody is about to begin one.
  if (planLeft > 0 && !together.has(PLAN_JOB)) {
    together.set(PLAN_JOB, []);
    arrival.push({ kind: "group", key: PLAN_JOB });
  }
  for (const item of arrival) {
    if (item.kind === "single") {
      jobs.push(singleJob(board, item.group, item.helper, seen));
      continue;
    }
    const { key } = item;
    const groups = together.get(key)!;
    const told = board.jobs.get(key);
    if (told !== undefined) {
      jobs.push(toldJob(board, told, groups, seen));
      continue;
    }
    const [root] = groups;
    const first = root === undefined ? undefined : firstTry(root);
    const isPlan = key === PLAN_JOB;
    const isRun = !isPlan && root !== undefined && root.job === undefined;
    const runs = groups.filter(({ runId }) => runId !== PLAN_RUN);
    const later = laterIn(board, groups, seen);
    let orderedAgents: readonly TeamHelper[] | undefined;
    const agents = (): readonly TeamHelper[] =>
      (orderedAgents ??= [...newestFirst(groups), ...later.named]);
    const { numbers, ...facts } = factsOf(agents(), {
      toBegin: later.unnamed + (isPlan ? planLeft : 0),
      isLeft,
      isOver: root === undefined ? isLeft : groups.every((group) => board.isOver(group)),
    });
    if (numbers.all === 0) continue;
    const tryNumber = Math.max(1, ...runs.map(({ attempt }) => attempt));
    const about = first === undefined ? "" : first.about || board.aboutOf(first);
    const parts = numbers.all >= PARTS_FROM ? partsOf(board, key, agents, isLeft) : undefined;
    jobs.push({
      id: `${board.startedAt}/${key}`,
      kind: isPlan ? "plan" : (root?.job?.kind ?? (numbers.all === 1 ? "agent" : "swarm")),
      name: isPlan ? board.planName : root!.name,
      about: about || (board.byHand ? "" : board.job),
      startedAt: (isPlan ? board.formingAt : first?.at) ?? board.startedAt,
      numbers: { ...numbers, ...(isRun && together.size === 1 ? wishOf(board) : {}) },
      ...facts,
      ...(parts === undefined ? {} : { parts }),
      tryNumber,
      ...(tryNumber > 1 ? { isSecondTry: true as const } : {}),
      agents,
      open: { board: board.startedAt, group: key },
      ...(groups.length > 0 ? { groups } : {}),
      boardFeed: () => board.boardFeed,
    });
  }
  const result = [...jobs, ...jobsInLine(board, jobs)];
  return result;
}

/** The swarms of the same answer whose turn has not come. None is there before the first of them has agents. */
function jobsInLine(board: TeamBoardModel, before: readonly Job[]): Job[] {
  const isOver = board.over !== undefined;
  const names = new Set(before.map(({ name }) => nameKey(name)));
  const first = lastOf(before, ({ open }) => !("task" in open) && open.agent === undefined);
  if (first === undefined && !isOver) return [];
  let last = first?.name;
  const shown = isOver ? board.inLine.filter(({ tasks }) => tasks > 0) : board.inLine;
  return shown.map(({ id, at, name, about, tasks, begins }) => {
    // A name from the model goes the same way as that of an agent: none can pass for Omega, for you or for a state.
    const own = jobName(name ?? about, names, "Swarm", name !== undefined);
    names.add(nameKey(own));
    const waitsFor = isOver || begins === true ? undefined : last;
    last = own;
    return {
      id: `${board.startedAt}/${id}`,
      kind: "swarm",
      name: own,
      about,
      // It is told before the first one begins, and stands behind it.
      startedAt: Math.max(at, first?.startedAt ?? 0),
      ...(isOver ? { endedAt: board.over!.at } : {}),
      numbers: { ...NONE, all: tasks, [isOver ? "stopped" : "waiting"]: tasks },
      tryNumber: 1,
      agents: () => [],
      open: { board: board.startedAt, group: id },
      ...(waitsFor === undefined
        ? {}
        : { waitsFor, now: { who: "", does: `starts when ${waitsFor} is done` } }),
    };
  });
}

/** What the person asked for, and why it is less. It is said of a message, so only where the message has one swarm. */
function wishOf(board: TeamBoardModel): Pick<JobNumbers, "asked" | "atOnce" | "whyFewer"> {
  const { wished, atOnce } = board;
  const why = whyFewer(numbersOf(board));
  return {
    ...(wished === undefined ? {} : { asked: wished.count }),
    ...(atOnce === undefined ? {} : { atOnce }),
    ...(why === undefined ? {} : { whyFewer: why }),
  };
}

function singleJob(
  board: TeamBoardModel,
  group: TeamGroup,
  helper: TeamHelper,
  seen: Set<string>,
): Job {
  const later = laterIn(board, helper.teams, seen);
  const agentList = [...withTeams(helper), ...later.named];
  const agents = (): readonly TeamHelper[] => agentList;
  const isLeft = helper.end !== undefined || board.endedAt !== undefined;
  const { numbers, ...facts } = factsOf(agents(), { toBegin: later.unnamed, isLeft });
  const tryNumber = helper.tries ?? 1;
  return {
    id: `${board.startedAt}/${group.id}/${helper.id}`,
    kind: numbers.all > 1 ? "swarm" : "agent",
    name: helper.name,
    about: helper.task,
    startedAt: helper.handedAt,
    numbers,
    ...facts,
    tryNumber,
    ...(tryNumber > 1 ? { isSecondTry: true as const } : {}),
    agents,
    open: { board: board.startedAt, group: group.id, agent: helper.id },
    ...(helper.teams.length > 0 ? { groups: [group] } : {}),
    boardFeed: () => board.boardFeed,
  };
}

// ---- The parts of a large swarm

/** From so many agents on a job says how far each of its parts is. */
export const PARTS_FROM = 25;
/** With more parts than this they are no overview, and in the middle each has at least so many agents. */
const MOST_PARTS = 24;
const PART_AT_LEAST = 3;
/** At most this share of the agents belongs to none of them. */
const OTHERS_AT_MOST = 0.2;
const DEPTHS = [4, 3, 2, 1] as const;
const OTHERS = "others";
const NUMERIC = { numeric: true } as const;

const folders = new WeakMap<TeamHelper, readonly (string | undefined)[]>();
/** The folder it works in, at most `depth` deep: of the file its part names, else of the first one in its task. */
function folderOf(helper: TeamHelper, depth: number): string | undefined {
  let found = folders.get(helper);
  if (found === undefined)
    folders.set(helper, (found = foldersIn(helper.file === undefined ? helper.task : helper.file)));
  return found[Math.min(depth, found.length) - 1];
}

/** The team inside the job, right below its first one. */
function teamOf({ team }: TeamHelper): string | undefined {
  let group: TeamGroup = team;
  for (;;) {
    const above: TeamGroup | undefined = group.of?.team ?? group.parent;
    if (above === undefined) return undefined;
    if ((above.of?.team ?? above.parent) === undefined) return group.about || group.name;
    group = above;
  }
}

const PART_KINDS: readonly ((helper: TeamHelper) => string | undefined)[] = [
  teamOf,
  ({ role }) => roleName(role),
  ...DEPTHS.map((depth) => (helper: TeamHelper) => folderOf(helper, depth)),
];

/** `src/mail` and `src/tax` are `mail` and `tax`. */
function withoutSameFolders(names: readonly string[]): ReadonlyMap<string, string> {
  const paths = names.map((name) => name.split("/"));
  const shortest = Math.min(...paths.map(({ length }) => length));
  let same = 0;
  while (same < shortest - 1 && paths.every((path) => path[same] === paths[0]![same])) same += 1;
  return new Map(names.map((name, at) => [name, paths[at]!.slice(same).join("/")]));
}

interface Parted {
  readonly count: number;
  readonly version: number;
  readonly parts?: readonly JobPart[];
  /** The part of each agent, by its id; undefined when nothing tells them apart. */
  readonly names: ReadonlyMap<TeamParty, string> | undefined;
}
const parted = new WeakMap<TeamBoardModel, Map<string, Parted>>();

/** By what the agents are told apart: looked for again only when others have come. */
function partNames(all: readonly TeamHelper[]): Parted["names"] {
  for (const kindOf of PART_KINDS) {
    const sizes = new Map<string, number>();
    let others = 0;
    for (const helper of all) {
      const name = kindOf(helper);
      if (name === undefined) others += 1;
      else sizes.set(name, (sizes.get(name) ?? 0) + 1);
    }
    const many = sizes.size;
    if (many < 2 || many > MOST_PARTS || others > all.length * OTHERS_AT_MOST) continue;
    if (all.length < many * PART_AT_LEAST) continue;
    const short = withoutSameFolders([...sizes.keys()]);
    return new Map(all.map((helper) => [helper.id, short.get(kindOf(helper) ?? "") ?? OTHERS]));
  }
  return undefined;
}

/** The largest first, and always in the same order. */
export function partsOf(
  board: TeamBoardModel,
  key: string,
  agents: () => Iterable<TeamHelper>,
  isLeft: boolean,
): readonly JobPart[] | undefined {
  const iter = agents();
  const all = Array.isArray(iter) ? (iter as readonly TeamHelper[]) : [...iter];
  const known = parted.get(board) ?? new Map<string, Parted>();
  parted.set(board, known);
  const previous = known.get(key);
  if (
    previous !== undefined &&
    previous.parts !== undefined &&
    previous.version === board.version &&
    previous.count === all.length
  ) {
    return previous.parts;
  }
  let entry = previous;
  const currentNames = entry?.names;
  if (
    entry === undefined ||
    entry.count !== all.length ||
    (currentNames !== undefined && all.some(({ id }) => !currentNames.has(id)))
  ) {
    entry = { count: all.length, version: board.version, names: partNames(all) };
    known.set(key, entry);
  }
  if (entry === undefined || entry.names === undefined) return undefined;
  const of = new Map<string, TeamHelper[]>();
  for (const helper of all) {
    const name = entry.names.get(helper.id)!;
    const part = of.get(name);
    if (part === undefined) of.set(name, [helper]);
    else part.push(helper);
  }
  const last = ([name]: readonly [string, unknown]): number => Number(name === OTHERS);
  const result = [...of]
    .sort(
      (a, b) =>
        last(a) - last(b) || b[1].length - a[1].length || a[0].localeCompare(b[0], "en", NUMERIC),
    )
    .map(
      ([name, some]): JobPart => ({
        name,
        numbers: factsOf(some, { isLeft }).numbers,
        agents: () => some,
      }),
    );
  known.set(key, { ...entry, version: board.version, parts: result });
  return result;
}

const COMMAND_STATES: Readonly<Record<TrayEntry["status"], AgentState>> = {
  running: "working",
  done: "done",
  failed: "failed",
  stale: "stopped",
};

/** A command that is called like Omega, like you or like a state stands there as what it is: `$ done`. */
function commandName(label: string): string {
  const name = shortName(label);
  return isReservedName(name) ? `$ ${name}` : name;
}

function commandJob({ id, label, line, detail, since, status, endedAt, reason }: TrayEntry): Job {
  const printed = detail?.trimEnd().split("\n").at(-1)?.trim() ?? "";
  const isOver = status !== "running";
  const says = reason ?? printed;
  return {
    id,
    kind: "command",
    name: commandName(label),
    about: line ?? label,
    startedAt: since,
    ...(isOver ? { endedAt: endedAt ?? since } : {}),
    numbers: { ...NONE, all: 1, [FIELDS[COMMAND_STATES[status]]]: 1 },
    ...(!isOver && printed !== "" ? { now: { who: label, does: printed } } : {}),
    ...(isOver && says !== "" ? { outcome: { who: label, says } } : {}),
    tryNumber: 1,
    agents: () => [],
    open: { task: id },
  };
}

interface KeptJobsNow {
  readonly boards: readonly TeamBoardModel[];
  readonly versions: readonly number[];
  readonly commands: readonly TrayEntry[];
  readonly now: JobsNow;
}

const kept = new WeakMap<TeamBoards, KeptJobsNow>();

function sameKeptJobs(
  before: KeptJobsNow | undefined,
  shown: readonly TeamBoardModel[],
  commands: readonly TrayEntry[],
): boolean {
  if (
    before === undefined ||
    before.boards.length !== shown.length ||
    before.commands.length !== commands.length
  ) {
    return false;
  }
  for (let i = 0; i < shown.length; i += 1) {
    if (before.boards[i] !== shown[i] || before.versions[i] !== shown[i]!.version) return false;
  }
  for (let i = 0; i < commands.length; i += 1) {
    const a = before.commands[i]!;
    const b = commands[i]!;
    if (
      a !== b &&
      (a.id !== b.id ||
        a.status !== b.status ||
        a.label !== b.label ||
        a.line !== b.line ||
        a.detail !== b.detail ||
        a.since !== b.since ||
        a.endedAt !== b.endedAt ||
        a.reason !== b.reason)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * What runs in the chat, and the teams that have ended since the last message was sent. Counted once for each change: as long as
 * nothing changed the same object comes back. `_now` is for facts that change by time alone; there is none of them yet.
 */
export function jobsNow(boards: TeamBoards, tray: readonly TrayEntry[], _now: number): JobsNow {
  const shown = boards.boards.filter(
    (board) =>
      (board.exists || board.jobs.size > 0) &&
      (board.endedAt === undefined ||
        board === boards.ended ||
        board === boards.ofNewest ||
        board === boards.fromBefore),
  );
  const commands = tray.filter(({ kind }) => kind === "shell");
  const before = kept.get(boards);
  if (sameKeptJobs(before, shown, commands)) return before!.now;
  const inOrder = (jobs: Job[]): Job[] => jobs.sort((a, b) => a.startedAt - b.startedAt);
  const boardJobs = shown.flatMap(jobsOf);
  const superseded = isSupersededEndedJob(boardJobs);
  const dedupedBoardJobs = boardJobs.filter((job) => !superseded(job));
  const jobs = [...inOrder(dedupedBoardJobs), ...inOrder(commands.map(commandJob))];
  const now = { version: (before?.now.version ?? 0) + 1, jobs, sum: sumOf(jobs) };
  kept.set(boards, {
    boards: shown,
    versions: shown.map(({ version }) => version),
    commands,
    now,
  });
  return now;
}

function jobSupersedeScopeKey(
  kind: JobKind,
  name: string,
  agent: string | undefined,
  scope: "b" | "g",
  value: string,
): string {
  const lp = (s: string): string => `${s.length}:${s}`;
  const agentPart = agent === undefined ? "-" : `+${lp(agent)}`;
  return `${lp(kind)}:${lp(nameKey(name))}:${agentPart}:${scope}:${lp(value)}`;
}

/**
 * Returns a predicate identifying ended non-command board jobs superseded by a strictly newer copy
 * (`newer.startedAt > ended.startedAt`) sharing the same kind, normalized name, agent slot, and
 * either the same board or the same group identity. Unrelated boards/groups and equal-timestamp
 * distinct jobs are never dropped.
 */
/** Per-board group ids (`plan`, `t1`, `t2`, ...) reset on every board and never identify the same group across unrelated boards. */
const isBoardLocalGroupId = (group: string | undefined): boolean =>
  group === undefined || group === PLAN_JOB || /^t\d+$/u.test(group);

export function isSupersededEndedJob(candidates: readonly Job[]): (job: Job) => boolean {
  const latestStartedAt = new Map<string, number>();
  const record = (key: string, startedAt: number): void => {
    const prev = latestStartedAt.get(key);
    if (prev === undefined || startedAt > prev) latestStartedAt.set(key, startedAt);
  };
  for (const job of candidates) {
    if (job.kind === "command" || "task" in job.open) continue;
    record(
      jobSupersedeScopeKey(job.kind, job.name, job.open.agent, "b", String(job.open.board)),
      job.startedAt,
    );
    if (!isBoardLocalGroupId(job.open.group)) {
      record(
        jobSupersedeScopeKey(job.kind, job.name, job.open.agent, "g", job.open.group!),
        job.startedAt,
      );
    }
  }
  return (job: Job): boolean => {
    if (job.endedAt === undefined || job.kind === "command" || "task" in job.open) return false;
    const boardLatest = latestStartedAt.get(
      jobSupersedeScopeKey(job.kind, job.name, job.open.agent, "b", String(job.open.board)),
    );
    if (boardLatest !== undefined && boardLatest > job.startedAt) return true;
    if (!isBoardLocalGroupId(job.open.group)) {
      const groupLatest = latestStartedAt.get(
        jobSupersedeScopeKey(job.kind, job.name, job.open.agent, "g", job.open.group!),
      );
      if (groupLatest !== undefined && groupLatest > job.startedAt) return true;
    }
    return false;
  };
}

/** The job that `page` belongs to, or an agent of which it shows; undefined when it is not there any more. */
export function jobAt({ jobs }: Pick<JobsNow, "jobs">, page: JobPage): Job | undefined {
  return jobs.find(({ open }) => {
    if ("task" in page || "task" in open)
      return "task" in page && "task" in open && page.task === open.task;
    return (
      page.board === open.board &&
      page.group === open.group &&
      (open.agent === undefined || page.agent === open.agent)
    );
  });
}

/** The team that `page` shows, in the try that is under way. */
export function groupOf(boards: TeamBoards, page: JobPage): TeamGroup | undefined {
  if ("task" in page) return undefined;
  const board = boards.boards.find(({ startedAt }) => startedAt === page.board);
  const search = (groups: readonly TeamGroup[]): TeamGroup | undefined => {
    for (const group of groups) {
      const found =
        keyOf(group) === page.group
          ? group
          : (search(group.teams) ?? search(group.helpers.flatMap(({ teams }) => teams)));
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return board === undefined ? undefined : search(board.roots);
}

// ---- Made up, for tests and drawings: nothing below is ever shown to a person as their own

/** The moment of all made-up jobs: give it to the drawing as the time of day. */
export const MADE_UP_AT = Date.UTC(2026, 11, 27, 12, 0, 0);

interface Person {
  readonly name: string;
  readonly is: AgentState;
  /** What it does (`reading src/tax.js`), needs, found, or why it failed. */
  readonly what?: string;
  /** How long it has worked, or worked; for one that needs you, how long it waits. */
  readonly seconds?: number;
  /** When its running step began, or how long ago it ended. */
  readonly ago?: number;
  readonly usd?: number;
}

const person = (
  name: string,
  is: AgentState,
  what?: string,
  seconds?: number,
  usd?: number,
  ago?: number,
): Person => ({
  name,
  is,
  ...(what === undefined ? {} : { what }),
  ...(seconds === undefined ? {} : { seconds }),
  ...(usd === undefined ? {} : { usd }),
  ...(ago === undefined ? {} : { ago }),
});

interface MadeUp {
  readonly kind: JobKind;
  readonly name: string;
  readonly about: string;
  /** How long ago it began, in seconds. */
  readonly began: number;
  readonly people: readonly Person[];
  readonly steps?: readonly JobStep[];
  /** The part of each person, in the order of `people`. */
  readonly partOf?: readonly string[];
  readonly asked?: number;
  readonly atOnce?: number;
  /** For what a step says at the end, where no agent did it. */
  readonly outcome?: Job["outcome"];
}

function madeUpHelper(one: Person, index: number, team: TeamGroup): TeamHelper {
  const { name, is, what = "", seconds = 30, ago, usd } = one;
  const isOver = is === "done" || is === "failed" || is === "stopped";
  const until = isOver ? MADE_UP_AT - (ago ?? 5) * 1000 : MADE_UP_AT;
  // Who needs you had worked for a while before it asked.
  const begunAt = until - (is === "needs you" ? seconds + 30 : seconds) * 1000;
  const [doing = "", ...subject] = what.split(" ");
  const isBusy = is === "working" || is === "stopping";
  return {
    id: `${team.id}-h${index + 1}`,
    team,
    memberId: `member-${index + 1}`,
    partId: `part-${index + 1}`,
    taskId: undefined,
    name,
    role: undefined,
    task: `Look at ${name}`,
    may: undefined,
    handedAt: is === "waiting" ? team.at : begunAt,
    ...(is === "waiting" ? { queued: true } : { begunAt }),
    heardAt: is === "waiting" ? team.at : until,
    ...(isOver ? { end: is, endedAt: until } : {}),
    ...(is === "done" && what !== "" ? { sentence: what, resultLines: 1 } : {}),
    ...(isOver && is !== "done" && what !== "" ? { reason: what } : {}),
    ...(is === "stopping" ? { stoppedBy: "you stopped it" } : {}),
    ...(is === "needs you"
      ? { needs: { id: `card-${name}`, what, at: MADE_UP_AT - seconds * 1000 } }
      : {}),
    lane: undefined,
    teams: [],
    steps: isBusy
      ? [
          {
            id: `step-${index + 1}`,
            at: MADE_UP_AT - (ago ?? seconds) * 1000,
            words: { doing, did: doing, subject: subject.join(" ") },
          },
        ]
      : [],
    stepCount: isBusy ? 1 : 0,
    changed: new Set(),
    ...(usd === undefined
      ? {}
      : { tokens: { input: 20_000, output: 1_000, cached: 0, unknown: 0, usd } }),
    asking: new Map(),
    asked: new Map(),
    answered: new Map(),
  };
}

function madeUpJob(made: MadeUp, index: number): Job {
  const { kind, name, about, began, people, steps, partOf, asked, atOnce } = made;
  const at = MADE_UP_AT - began * 1000;
  const helpers: TeamHelper[] = [];
  const team: TeamGroup = {
    id: `t${index + 1}`,
    runId: `made-up-${index + 1}`,
    nodeId: `made-up-${index + 1}`,
    parent: undefined,
    of: undefined,
    name,
    about,
    at,
    attempt: 1,
    helpers,
    names: new Set(),
    roles: new Set(),
    teams: [],
    talk: true,
    helperLimitMs: undefined,
    endsAt: undefined,
  };
  people.forEach((one, place) => helpers.push(madeUpHelper(one, place, team)));
  const begun = ({ begunAt = 0 }: TeamHelper): number => begunAt;
  const newest = [...helpers].sort((a, b) => begun(b) - begun(a));
  const { numbers, ...facts } = factsOf(newest);
  const parts = [...new Set(partOf)].map((part): JobPart => {
    const own = new Set(helpers.filter((_, place) => partOf?.[place] === part));
    const agents = (): Iterable<TeamHelper> => newest.filter((helper) => own.has(helper));
    return { name: part, numbers: factsOf(agents()).numbers, agents };
  });
  return {
    id: `${MADE_UP_BOARD}/${team.id}`,
    kind,
    name,
    about,
    startedAt: at,
    numbers: {
      ...numbers,
      ...(asked === undefined ? {} : { asked }),
      ...(atOnce === undefined ? {} : { atOnce }),
    },
    ...facts,
    ...(made.outcome === undefined ? {} : { outcome: made.outcome }),
    ...(steps === undefined ? {} : { steps }),
    ...(parts.length === 0 ? {} : { parts }),
    tryNumber: 1,
    agents: () => newest,
    open: { board: MADE_UP_BOARD, group: team.id },
  };
}

const MADE_UP_BOARD = MADE_UP_AT - 420_000;

const SERVER: TrayEntry = {
  id: "shell:made-up",
  kind: "shell",
  label: "npm start",
  line: "npm start",
  detail: "localhost:3000",
  since: MADE_UP_AT - 35 * 60_000,
  status: "running",
};

const LANGUAGES = [
  ["german", "de", 11],
  ["french", "fr", 9],
  ["spanish", "es", 2],
  ["polish", "pl", 15],
  ["dutch", "nl", 4],
  ["czech", "cs", 8],
  ["greek", "el", 3],
  ["danish", "da", 6],
] as const;
const LANGUAGES_LATER = ["swedish", "finnish", "turkish"] as const;

const CHECKOUT = {
  kind: "swarm",
  name: "checkout",
  about: "make the checkout fast and safe",
} as const;
const LANGUAGE_CHECK = {
  kind: "swarm",
  name: "languages",
  about: "find what is missing in 12 languages",
} as const;
const RELEASE = {
  kind: "workflow",
  name: "release check",
  about: "runs the tests, then writes the notes",
} as const;

const ago = (seconds: number): number => MADE_UP_AT - seconds * 1000;

function stepDone(
  name: string,
  found: string,
  began: number,
  took: number,
  agent?: string,
): JobStep {
  const since = ago(began);
  return {
    id: name,
    name,
    state: "done",
    since,
    endedAt: since + took * 1000,
    found,
    ...(agent === undefined ? {} : { agent }),
  };
}

const stepLater = (name: string): JobStep => ({ id: name, name, state: "waiting" });

function twoSwarms(): MadeUp[] {
  return [
    {
      ...CHECKOUT,
      began: 74,
      people: [
        person("security", "working", "reading src/checkout.js", 68, 0.08, 12),
        person("mail", "working", "reading src/mail.js", 70, 0.09, 2),
        person("tax", "working", "reading src/tax.js", 65, 0.06, 7),
        person("search", "working", "searching fetch(", 46, 0.11, 9),
        person("tests", "done", "No test covers an empty cart", 41, 0.1, 20),
      ],
    },
    {
      ...LANGUAGE_CHECK,
      began: 60,
      people: [
        ...LANGUAGES.map(([name, code, seconds]) =>
          person(
            name,
            "working",
            `reading src/text/${code}.json`,
            seconds,
            0.03,
            name === "german" ? 1 : seconds,
          ),
        ),
        person("italian", "done", "Two texts are too long for the button", 31, 0.04, 16),
        ...LANGUAGES_LATER.map((name) => person(name, "waiting")),
      ],
    },
    {
      ...RELEASE,
      began: 58,
      people: [
        person("version", "done", "Set to 2.4.0", 4, 0.05, 54),
        person("links", "done", "All 41 links answer", 5, 0.07, 48),
        person("tests", "working", "running npm test", 48, 0.12),
      ],
      steps: [
        stepDone("version", "Set to 2.4.0", 58, 4, "t3-h1"),
        stepDone("links", "All 41 links answer", 53, 5, "t3-h2"),
        {
          id: "tests",
          name: "tests",
          state: "working",
          now: "Running npm test",
          since: ago(48),
          agent: "t3-h3",
        },
        stepLater("notes"),
        stepLater("publish"),
      ],
    },
  ];
}

interface MadeUpPart {
  readonly name: string;
  readonly done: number;
  readonly working: number;
  readonly all: number;
  /** Who has a name of its own; the others are numbered. */
  readonly known: readonly Person[];
}

const TOO_MUCH = "Too much for this model to read";
const PARTS: readonly MadeUpPart[] = [
  {
    name: "safety",
    done: 58,
    working: 9,
    all: 80,
    known: [
      person("reset link", "done", "The link in the email works twice", 38, undefined, 1),
      person("login", "working", "reading src/login.js", 11),
    ],
  },
  {
    name: "speed",
    done: 45,
    working: 8,
    all: 70,
    known: [
      person("orders", "done", "The list reads every customer again", 44, undefined, 4),
      person("menu", "working", "reading src/menu.js", 2),
      person("server log", "failed", TOO_MUCH, 21, undefined, 90),
    ],
  },
  {
    name: "tests",
    done: 34,
    working: 6,
    all: 60,
    known: [
      person("stock", "done", "No test covers a full stock", 52, undefined, 3),
      person("coupons", "working", "searching round( in src", 5),
      person("old pictures", "failed", TOO_MUCH, 17, undefined, 120),
    ],
  },
  {
    name: "words",
    done: 24,
    working: 4,
    all: 40,
    known: [
      person("returns", "done", "The page says 14 days, the terms say 30", 40, undefined, 2),
      person("stores", "working", "reading pages/stores.html", 9),
    ],
  },
  {
    name: "links",
    done: 17,
    working: 2,
    all: 30,
    known: [person("partners", "failed", "No answer from Anthropic", 52, undefined, 60)],
  },
  {
    name: "prices",
    done: 9,
    working: 2,
    all: 20,
    known: [person("rates", "needs you", "https://ecb.europa.eu/rates", 41)],
  },
];

function threeHundred(): MadeUp {
  const people: Person[] = [];
  const partOf: string[] = [];
  for (const { name, done, working, all, known } of PARTS) {
    const own = [...known];
    const count = (is: AgentState): number => own.filter((one) => one.is === is).length;
    const next = (): string => `${name} ${own.length + 1}`;
    while (count("done") < done)
      own.push(person(next(), "done", "Nothing is wrong here", 35, undefined, 10 + own.length * 4));
    while (count("working") < working)
      own.push(
        person(
          next(),
          "working",
          `reading src/${name}/${own.length + 1}.js`,
          12 + (own.length % 20),
        ),
      );
    while (own.length < all) own.push(person(next(), "waiting"));
    for (const one of own) {
      people.push(one);
      partOf.push(name);
    }
  }
  const begun = people.filter(({ is }) => is !== "waiting").length;
  return {
    kind: "swarm",
    name: "whole shop",
    about: "look at every part of the shop and find what is wrong",
    began: 400,
    people: people.map((one) => (one.is === "waiting" ? one : { ...one, usd: 24.1 / begun })),
    partOf,
    asked: 300,
    atOnce: 32,
  };
}

function thePlan(): MadeUp {
  return {
    kind: "plan",
    name: "create the game",
    about: "five steps, one after the other",
    began: 104,
    people: [person("Write the game", "working", "reading src/map.js", 28, 0.21, 6)],
    steps: [
      stepDone("Look at what is there", "The map and the cars exist", 104, 28),
      stepDone("Decide how to build it", "Three files, one for each part", 40, 9),
      {
        id: "Write the game",
        name: "Write the game",
        state: "working",
        now: "Reading src/map.js",
        since: ago(28),
        agent: "t1-h1",
      },
      stepLater("Check it"),
      stepLater("Bring it together"),
    ],
  };
}

function allDone(): MadeUp[] {
  const failed = "No answer from Anthropic";
  return [
    {
      ...CHECKOUT,
      began: 260,
      people: [
        person("security", "done", "The page shows no address of others", 122, 0.2, 90),
        person("mail", "done", "The mail can wait until the order is saved", 110, 0.18, 70),
        person("tax", "done", "The table never changes, so one read is enough", 130, 0.17, 30),
        person("search", "done", "It reads the whole product list for each letter", 48, 0.11, 190),
        person("tests", "done", "No test covers an empty cart", 41, 0.1, 205),
      ],
    },
    {
      ...LANGUAGE_CHECK,
      began: 246,
      people: [
        ...LANGUAGES.map(([name], index) =>
          name === "greek"
            ? person(name, "failed", failed, 52, undefined, 110)
            : person(name, "done", "Nothing is missing", 40, 0.05, 40 + index * 9),
        ),
        person("italian", "done", "Two texts are too long for the button", 31, 0.04, 202),
        ...LANGUAGES_LATER.map((name, index) =>
          person(name, "done", "Nothing is missing", 36, 0.05, 20 + index * 5),
        ),
      ],
    },
    {
      ...RELEASE,
      began: 244,
      people: [
        person("version", "done", "Set to 2.4.0", 4, 0.05, 240),
        person("links", "done", "All 41 links answer", 5, 0.07, 234),
        person("tests", "done", "npm test passed", 96, 0.3, 138),
      ],
      steps: [
        stepDone("version", "Set to 2.4.0", 244, 4, "t3-h1"),
        stepDone("links", "All 41 links answer", 239, 5, "t3-h2"),
        stepDone("tests", "npm test passed", 234, 96, "t3-h3"),
        stepDone("notes", "Written to NOTES.md", 138, 12),
        stepDone("publish", "Version 2.4.0 is ready", 20, 12),
      ],
      outcome: { who: "publish", says: "Version 2.4.0 is ready" },
    },
  ];
}

export type MadeUpScene = "two swarms" | "300" | "plan" | "all done";

const SCENES: Readonly<
  Record<MadeUpScene, { readonly jobs: () => readonly MadeUp[]; readonly server: boolean }>
> = {
  "two swarms": { jobs: twoSwarms, server: true },
  "300": { jobs: () => [threeHundred()], server: true },
  plan: { jobs: () => [thePlan()], server: false },
  "all done": { jobs: allDone, server: false },
};

/**
 * Four scenes of the plan with the numbers of its pictures, for the tests of whoever draws jobs. Give the drawing
 * {@link MADE_UP_AT} as the time. The agents are whole ones, so what reads a `TeamHelper` works with them too.
 */
export function madeUpJobs(scene: MadeUpScene): JobsNow {
  const { jobs, server } = SCENES[scene];
  const all = [...jobs().map(madeUpJob), ...(server ? [commandJob(SERVER)] : [])];
  return { version: Object.keys(SCENES).indexOf(scene) + 1, jobs: all, sum: sumOf(all) };
}
