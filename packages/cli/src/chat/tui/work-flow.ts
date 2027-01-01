/**
 * The work behind one message as it stands in the chat, between what the person wrote and the answer. At first it is one row:
 *
 *     ▸ Worked for 2m 25s · 5 reads · 4 commands · 3 agents
 *
 * A click opens it in place, and it lists what was done in the order in which it happened. Steps of one kind that came right after each other
 * are one row, what failed always has a row of its own, and the agents stand together. Each of these rows opens again: a command with what it
 * printed, an agent with what it does and what it told the others.
 *
 * This file only finds the words (pure). What is open and what lies under the pointer is kept in work-flow-state.ts; WorkFlowCard.tsx draws.
 */
import type { StepWords } from "../../society/member-watch.js";
import type { TeamMessage } from "./team-feed.js";
import type { TeamBoardModel, TeamHelper } from "./team-rows.js";
import type { StepRow } from "./step-source.js";
import type { Word } from "./components/surface/Words.js";
import { jobsOf, sumOf, type Job, type JobPage } from "./agent-groups.js";
import { agentStateOf, newestFirst, type AgentState } from "./agent-tries.js";
import { screenToolName } from "./plain-screen.js";
import {
  capital,
  cells,
  count,
  countsInWords,
  isOwnStep,
  isTeamStep,
  isWebSearch,
  longTime,
  plural,
  runsAgents,
  shortNames,
  stepKind,
  stepTime,
  type StepKind,
} from "./step-words.js";

/**
 * What a run has done, in numbers and in the few words that matter most. It is found when the run ends (run-closing.ts) and is kept with its
 * row, so the row says the same when the chat is opened again and its steps are long gone. Nothing in it is guessed.
 */
export interface WorkFacts {
  /** Of the run, as in the id of its row (`run-closed-7`) and on each of its steps. */
  readonly run: number;
  readonly since: number;
  /** When it ended; undefined while it goes on. */
  readonly until?: number;
  /** Without the time in which it rested. */
  readonly ms: number;
  readonly reads?: number;
  readonly commands?: number;
  readonly searches?: number;
  readonly pages?: number;
  readonly lists?: number;
  /** Calls of all other tools, those of MCP servers among them. */
  readonly tools?: number;
  readonly agents?: number;
  /** All steps that failed, and those of them that nothing later has made good. */
  readonly failed?: number;
  readonly unsolved?: number;
  /** The only step by name, `read cart.js`: it says more than `1 read`. */
  readonly only?: string;
  /** `changed cart.js and cart.test.js` */
  readonly files?: string;
  readonly added?: number;
  readonly removed?: number;
  /** `14 tests pass` */
  readonly proof?: string;
  /** What still fails at the end: `npm test failed: 2 of 14 tests`. */
  readonly open?: string;
  /** In place of `Worked for …`, when the work did not simply end: `Stopped by you after 9s`. It has the numbers in it. */
  readonly lead?: string;
  /** What the person has to know also while the row is closed: what did not run, and why. */
  readonly notes?: readonly string[];
}

/** The numbers of {@link WorkFacts} that come from a chat on the disk are numbers, and its words are words. */
export function isWorkFacts(value: unknown): value is WorkFacts {
  if (typeof value !== "object" || value === null) return false;
  const facts = value as Record<keyof WorkFacts, unknown>;
  const isNumber = (one: unknown): boolean =>
    typeof one === "number" && Number.isFinite(one) && one >= 0;
  const {
    run,
    since,
    until,
    ms,
    reads,
    commands,
    searches,
    pages,
    lists,
    tools,
    agents,
    failed,
    unsolved,
    added,
    removed,
  } = facts;
  const { only, files, proof, open, lead, notes } = facts;
  return (
    [run, since, ms].every(isNumber) &&
    [
      until,
      reads,
      commands,
      searches,
      pages,
      lists,
      tools,
      agents,
      failed,
      unsolved,
      added,
      removed,
    ].every((one) => one === undefined || isNumber(one)) &&
    [only, files, proof, open, lead].every((one) => one === undefined || typeof one === "string") &&
    (notes === undefined || (Array.isArray(notes) && notes.every((one) => typeof one === "string")))
  );
}

// ── the one row ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** How the agents of a run stand now, for a row that is still at work. Each agent counts for one of the states. */
export interface AgentsNow {
  readonly all: number;
  /** Who does something now. Who waits for a turn, or for agents of its own, is not among them. */
  readonly working: number;
  readonly needsYou: number;
  readonly stopping?: number;
  readonly waiting?: number;
  readonly failed?: number;
  readonly stopped?: number;
  readonly done?: number;
}

/** Whether anybody of them has not ended. */
export const agentsGoOn = ({ working, needsYou, stopping = 0, waiting = 0 }: AgentsNow): boolean =>
  working + needsYou + stopping + waiting > 0;

export interface HeadAsked {
  readonly facts: WorkFacts;
  readonly room: number;
  /** While the work goes on. */
  readonly live?: { readonly isResting: boolean } | undefined;
  /** Agents can go on after the answer has come. */
  readonly agents?: AgentsNow | undefined;
}

const DOT: Word = { text: " · ", tone: "dim" };

/** `Worked for 2m 25s`, `Working · 18s`; what took no second is not timed. */
function leadOf({ facts, live }: HeadAsked): readonly Word[] {
  if (facts.lead !== undefined) return [{ text: facts.lead }];
  const time = facts.ms < 1_000 ? undefined : longTime(facts.ms);
  if (live !== undefined)
    return [
      { text: live.isResting ? "Paused" : "Working" },
      ...(time === undefined ? [] : [DOT, { text: time }]),
    ];
  return [{ text: time === undefined ? "Worked" : `Worked for ${time}` }];
}

/** `5 reads`, `4 commands`: what was done most often is not first, the order is always the same. */
function countsOf({ facts, live, agents: now }: HeadAsked): readonly Word[] {
  const {
    reads = 0,
    commands = 0,
    searches = 0,
    pages = 0,
    lists = 0,
    tools = 0,
    agents = 0,
  } = facts;
  if (facts.lead !== undefined) return [];
  const many = (n: number, one: string, more?: string): readonly Word[] =>
    n > 0 ? [{ text: plural(n, one, more), tone: "muted" }] : [];
  const done: readonly Word[] =
    facts.only !== undefined
      ? [{ text: facts.only, tone: "muted" }]
      : [
          ...many(reads, "read"),
          ...many(searches, "search", "searches"),
          ...many(pages, "page"),
          ...many(lists, "listing"),
          ...many(commands, "command"),
          ...many(tools, "tool call"),
        ];
  if (now === undefined || now.all === 0) return [...done, ...many(agents, "agent")];
  if (live === undefined && !agentsGoOn(now)) return [...done, ...many(now.all, "agent")];
  // The same number as in the bottom row (`sumWords`): who works, and only when nobody does, who stops or waits.
  const { working, stopping = 0, waiting = 0 } = now;
  const parts: Word[] = [
    ...(working > 0
      ? [{ text: `${plural(working, "agent")} running`, tone: "omega" as const }]
      : stopping > 0
        ? [{ text: `${plural(stopping, "agent")} stopping`, tone: "muted" as const }]
        : waiting > 0 && now.needsYou === 0
          ? [{ text: `${plural(waiting, "agent")} waiting`, tone: "muted" as const }]
          : []),
    ...(now.needsYou > 0
      ? [{ text: `${count(now.needsYou)} needs you`, tone: "waits" as const }]
      : []),
  ];
  return [
    ...done,
    ...(parts.length > 0
      ? parts
      : [{ text: `${plural(now.all, "agent")} done`, tone: "muted" as const }]),
  ];
}

/** What came out of it: the files, whether it was proved, what is still wrong. */
function outcomeOf({ facts }: HeadAsked): readonly (readonly Word[])[] {
  const { files, added = 0, removed = 0, proof, open, failed = 0, unsolved = 0 } = facts;
  const lines = added + removed > 0 ? `, ${countsInWords(added, removed)}` : "";
  return [
    ...(files === undefined || facts.lead !== undefined
      ? []
      : [[{ text: files, tone: "text" as const }, ...lineCounts(lines)]]),
    ...(proof === undefined
      ? []
      : [
          [
            {
              text: proof,
              tone: /pass|ended well/u.test(proof) ? ("good" as const) : ("muted" as const),
            },
          ],
        ]),
    ...(open !== undefined
      ? [[{ text: open, tone: "bad" as const }]]
      : failed > 0
        ? [
            [
              {
                text: `${count(failed)} failed`,
                tone: unsolved > 0 ? ("bad" as const) : ("muted" as const),
              },
            ],
          ]
        : []),
  ];
}

/** `, +12 −3` with the colours of lines that come and go. */
export const lineCounts = (text: string): readonly Word[] =>
  text === ""
    ? []
    : text
        .split(/([+−][\d,]+)/u)
        .filter((part) => part !== "")
        .map(
          (part): Word =>
            part.startsWith("+")
              ? { text: part, tone: "good" }
              : part.startsWith("−")
                ? { text: part, tone: "bad" }
                : { text: part, tone: "muted" },
        );

const widthOf = (words: readonly Word[]): number =>
  words.reduce((sum, { text }) => sum + cells(text), 0);

/**
 * The words of the one row. What came out of the work matters more than how often something was done: where there is no room the counts go
 * first, from the end, and then the rest is cut.
 */
export function headWords(asked: HeadAsked): readonly Word[] {
  const lead = leadOf(asked);
  const outcome = outcomeOf(asked);
  const counts = countsOf(asked);
  for (let kept = counts.length; kept >= 0; kept -= 1) {
    const parts = [lead, ...counts.slice(0, kept).map((word) => [word]), ...outcome];
    const words = parts.flatMap((part, at) => (at === 0 ? part : [DOT, ...part]));
    if (kept === 0 || widthOf(words) <= asked.room) return words;
  }
  return lead;
}

/** Whether there is anything to say but the time: of a run that only looked in vain the answer tells it. */
export const saysSomething = (facts: WorkFacts): boolean =>
  facts.lead !== undefined ||
  countsOf({ facts, room: 0 }).length > 0 ||
  outcomeOf({ facts, room: 0 }).length > 0;

// ── what was done, in order ───────────────────────────────────────────────────────────────────────────────────────────

export type FlowItem =
  | { readonly kind: "step"; readonly key: string; readonly row: StepRow }
  | {
      readonly kind: "steps";
      readonly key: string;
      readonly of: StepKind;
      readonly rows: readonly StepRow[];
    }
  | { readonly kind: "said"; readonly key: string; readonly text: string }
  | { readonly kind: "agents"; readonly key: string; readonly helpers: readonly TeamHelper[] };

const kindOf = (row: StepRow): StepKind => stepKind({ name: row.tool ?? "" });
/** Rows that say the same thing about different files or commands. Calls of other tools belong together only when it is the same tool. */
const sameAs = (a: StepRow, b: StepRow): boolean =>
  kindOf(a) === kindOf(b) && (kindOf(a) !== "use" || a.tool === b.tool);

/**
 * The rows of a run as one reads them, oldest first. What Omega looked up about itself is left out, as everywhere. Where the agents are known
 * their row stands in the place of the call that began them, and their own steps stand with each of them.
 */
export function flowItems(
  rows: readonly StepRow[],
  team?: Pick<TeamOfRun, "helpers" | "begunAt">,
): readonly FlowItem[] {
  const items: FlowItem[] = [];
  const { helpers = [], begunAt: begun = Infinity } = team ?? {};
  let agentsStand = helpers.length === 0;
  const agents = (): void => {
    if (agentsStand) return;
    agentsStand = true;
    items.push({ kind: "agents", key: "agents", helpers });
  };
  for (const row of [...rows].sort((a, b) => a.seq - b.seq)) {
    const name = row.tool ?? "";
    if (row.state === "text") {
      if (row.word !== "said" || row.what === "") continue;
      if (row.at > begun) agents();
      items.push({ kind: "said", key: `s${row.seq}`, text: row.what });
      continue;
    }
    if (helpers.length > 0 && (isTeamStep(name) || runsAgents(name))) {
      agents();
      continue;
    }
    if (isOwnStep(name)) continue;
    if (row.at > begun) agents();
    const last = items.at(-1);
    const isPlain = row.state === "ok";
    if (isPlain && last?.kind === "step" && last.row.state === "ok" && sameAs(last.row, row))
      items[items.length - 1] = {
        kind: "steps",
        key: `g${last.row.seq}`,
        of: kindOf(row),
        rows: [last.row, row],
      };
    else if (isPlain && last?.kind === "steps" && sameAs(last.rows[0]!, row))
      items[items.length - 1] = { ...last, rows: [...last.rows, row] };
    else items.push({ kind: "step", key: `s${row.seq}`, row });
  }
  agents();
  return items;
}

/** What stands behind the word of the kind when there are several of them. */
const GROUPED: Readonly<Record<StepKind, readonly [one: string, many?: string]>> = {
  read: ["file"],
  search: ["time"],
  list: ["folder"],
  open: ["page"],
  run: ["command"],
  change: ["file"],
  delete: ["file"],
  move: ["file"],
  copy: ["file"],
  answer: ["time"],
  use: ["call"],
};
/** Kinds whose rows are about files: the same file twice is one. */
const OF_FILES: ReadonlySet<StepKind> = new Set(["read", "change", "delete"]);

/** `Read 5 files` and `cart.ts, tax.ts and 3 more`. */
export function groupWords({ of, rows }: Extract<FlowItem, { kind: "steps" }>): {
  readonly label: readonly Word[];
  readonly names: readonly string[];
} {
  const about = [...new Set(rows.map(({ what }) => what))];
  const names = OF_FILES.has(of)
    ? shortNames(about)
    : of === "use"
      ? rows.map((row) => toolWords(row).about).filter((one) => one !== "")
      : about;
  const many = OF_FILES.has(of) ? about.length : rows.length;
  if (of === "use")
    return {
      label: [
        { text: toolWords(rows[0]!).name },
        { text: ` ${plural(many, "call")}`, tone: "muted" },
      ],
      names,
    };
  const word: Word = { text: capital(rows[0]!.word), tone: "muted" };
  // One file read twice is no group of files.
  if (OF_FILES.has(of) && many === 1)
    return { label: [word, { text: ` ${names[0]!}` }], names: [plural(rows.length, "time")] };
  return { label: [word, { text: ` ${plural(many, ...GROUPED[of])}` }], names };
}

/** As many names as have room, and how many there are besides. */
export function namesIn(names: readonly string[], room: number): string {
  for (let kept = Math.min(names.length, 6); kept > 0; kept -= 1) {
    const more = names.length - kept;
    const text = `${names.slice(0, kept).join(", ")}${more > 0 ? ` and ${count(more)} more` : ""}`;
    if (cells(text) <= room) return text;
  }
  return "";
}

/** `mcp:superhuman search` and `"Series A"`: the tool, and what it was called for. */
function toolWords(row: StepRow): { readonly name: string; readonly about: string } {
  const name = screenToolName((row.tool ?? "").replace(/^(?:society|elastic):/u, ""));
  const about = row.what.startsWith(name)
    ? row.what.slice(name.length).replace(/^ · /u, "")
    : row.what === name
      ? ""
      : row.what;
  return { name, about };
}

const NO_TIME_BELOW_MS = 100;

/** One step: what it did, and at the right how it ended and how long it took. */
export function stepWords(
  row: StepRow,
  now: number,
): { readonly label: readonly Word[]; readonly result: string } {
  const kind = kindOf(row);
  // How the tests went says more than how many lines they printed.
  const ended =
    row.verdict?.replace(/^failed: /u, "") ?? (row.right[0] ?? "").replace(/(?:^| · )0\.0s$/u, "");
  const isRunning = row.state === "running";
  const ms = isRunning ? now - row.at : row.elapsedMs;
  const time =
    ms === undefined || ms < (isRunning ? 1_000 : NO_TIME_BELOW_MS)
      ? ""
      : isRunning
        ? longTime(ms)
        : stepTime(ms);
  const result = [
    ended.replace(/^failed(?: · |$)/u, ""),
    time !== "" && !ended.endsWith(time) ? time : "",
  ]
    .filter((part) => part !== "")
    .join(" · ");
  if (kind === "use" && !isRunning) {
    const { name, about } = toolWords(row);
    return {
      label: [
        { text: name },
        ...(about === "" ? [] : [{ text: ` ${about}`, tone: "muted" as const }]),
      ],
      result,
    };
  }
  const word = capital(isWebSearch(row.what) && row.word === "searched" ? "searched" : row.word);
  return { label: [{ text: word, tone: "muted" }, { text: ` ${row.what}` }], result };
}

// ── the agents ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Those that work or wait first, then those that failed, then those that are done; among each other as they began. */
const AGENT_ORDER: readonly AgentState[] = [
  "needs you",
  "working",
  "stopping",
  "waiting",
  "failed",
  "stopped",
  "done",
];

export function agentsInOrder(helpers: readonly TeamHelper[]): readonly TeamHelper[] {
  const place = (helper: TeamHelper): number => AGENT_ORDER.indexOf(agentStateOf(helper));
  return [...helpers].sort((a, b) => place(a) - place(b) || a.handedAt - b.handedAt);
}

export function agentsNow(helpers: readonly TeamHelper[]): AgentsNow {
  const states = helpers.map(agentStateOf);
  const many = (wanted: AgentState): number => states.filter((state) => state === wanted).length;
  return {
    all: states.length,
    needsYou: many("needs you"),
    working: many("working"),
    stopping: many("stopping"),
    waiting: many("waiting"),
    failed: many("failed"),
    stopped: many("stopped"),
    done: many("done"),
  };
}

/**
 * The same out of the picture of all jobs that the rows below the message box and the bottom row are drawn from (rows-below.ts): what stands
 * above an answer and what stands below the box are then one count, taken at one moment. Undefined while the picture has nobody of this board.
 */
export function agentsInPicture(
  jobs: readonly Job[],
  board: Pick<TeamBoardModel, "startedAt">,
): AgentsNow | undefined {
  const ofBoard = jobs.filter(({ open }) => !("task" in open) && open.board === board.startedAt);
  if (ofBoard.length === 0) return undefined;
  const { numbers } = sumOf(ofBoard);
  if (numbers.all === 0) return undefined;
  const { again = 0 } = numbers;
  // A part that is done once more is at work, and counts there.
  return { ...numbers, working: numbers.working + again, done: numbers.done - again };
}

export interface TeamOfRun {
  readonly board: TeamBoardModel;
  /** One for each part, whichever try it is. */
  readonly helpers: readonly TeamHelper[];
  /** When the first of them got its task. */
  readonly begunAt: number;
}

/**
 * The agents of a run. A board belongs to one message, so it is the one whose first agents began in this time; one that is tried again later is
 * still there. What a person started by hand is not of a message.
 */
export function teamBetween(
  boards: readonly TeamBoardModel[],
  since: number,
  until: number,
): TeamOfRun | undefined {
  for (const board of [...boards].reverse()) {
    if (board.byHand) continue;
    const begunAt = [...board.helpers.values()].reduce(
      (least, { handedAt }) => Math.min(least, handedAt),
      Infinity,
    );
    if (begunAt >= since - AT_ONCE_MS && begunAt <= until && Number.isFinite(begunAt))
      return { board, helpers: [...newestFirst(board.roots)], begunAt };
  }
  return undefined;
}
/** The clocks of the run and of its board are read one after the other. */
const AT_ONCE_MS = 1_000;

/** The page of an agent on the team board, or of the job it belongs to. */
export function pageOfAgent(
  boards: readonly TeamBoardModel[],
  helper: string,
  isTeam: boolean,
): JobPage | undefined {
  const board = [...boards].reverse().find(({ helpers }) => helpers.has(helper));
  if (board === undefined) return undefined;
  const job = jobsOf(board).find((one) => [...one.agents()].some(({ id }) => id === helper));
  const open: JobPage = job?.open ?? { board: board.startedAt };
  return isTeam || "task" in open ? open : { ...open, agent: helper };
}

/** `2 working · 1 done`, the most urgent first. */
export function agentsWords(now: AgentsNow): readonly Word[] {
  const { needsYou, working, stopping = 0, waiting = 0, failed = 0, stopped = 0, done = 0 } = now;
  const many: Readonly<Record<AgentState, number>> = {
    "needs you": needsYou,
    working,
    stopping,
    waiting,
    failed,
    stopped,
    done,
  };
  const parts = AGENT_ORDER.flatMap((state): readonly Word[] => {
    const n = many[state];
    if (n === 0) return [];
    const tone =
      state === "failed"
        ? "bad"
        : state === "needs you"
          ? "waits"
          : state === "working"
            ? "omega"
            : "muted";
    return [
      {
        text: `${count(n)} ${state === "needs you" ? (n === 1 ? "needs you" : "need you") : state}`,
        tone,
      },
    ];
  });
  return parts.flatMap((part, at) => (at === 0 ? [part] : [DOT, part]));
}

export const AGENT_SIGNS: Readonly<Record<AgentState, Word>> = {
  "needs you": { text: "!", tone: "waits", bold: true },
  working: { text: "●", tone: "omega" },
  stopping: { text: "●", tone: "muted" },
  waiting: { text: "○", tone: "dim" },
  failed: { text: "✗", tone: "bad" },
  stopped: { text: "■", tone: "muted" },
  done: { text: "✓", tone: "good" },
};

/** What an agent told the others and what they told it: questions, answers, findings, handoffs. Tasks and results stand elsewhere. */
const TOLD: ReadonlySet<TeamMessage["kind"]> = new Set([
  "question",
  "answer",
  "finding",
  "handoff",
  "said",
]);

export interface ToldLine {
  readonly isOwn: boolean;
  /** Whom it spoke to, or who spoke to it. */
  readonly who: string;
  readonly text: string;
}

/** Steps with which an agent talks to the others: what it said stands beside its steps. */
export const isTalk = ({ did, subject }: Pick<StepWords, "did" | "subject">): boolean =>
  /^(?:used )?(?:send message|read messages|post finding|read findings)\b/iu.test(
    `${did} ${subject}`,
  );

export function toldBy(
  board: TeamBoardModel,
  helper: TeamHelper,
  most: number,
): readonly ToldLine[] {
  const nameOf = (party: string): string =>
    party === "omega"
      ? "Omega"
      : party === "you"
        ? "you"
        : party.toLowerCase() === "board"
          ? "everyone"
          : board.nameOf(party);
  return board.feed
    .shown({ party: helper.id })
    .filter(({ kind, text }) => TOLD.has(kind) && text.trim() !== "")
    .slice(-most)
    .map(({ from, to, text }) => {
      const isOwn = from === helper.id;
      return {
        isOwn,
        who: isOwn ? to.map(nameOf).join(", ") : nameOf(from),
        text: text.replace(/\s+/gu, " ").trim(),
      };
    });
}
