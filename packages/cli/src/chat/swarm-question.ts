/**
 * The one question before many agents start: how many, how many at the same time, about what they may cost. Where the person
 * asked for them Enter starts them, Esc does not. A few agents start as the level allows, without it.
 *
 * It is asked at every level, also at the one that rarely asks: that level allows what Omega does on this computer, and
 * this is about money. A yes counts in this chat, up to the number that stood in the question. Where nobody can answer
 * (a script, a run without a terminal) nothing is asked and nothing is refused, as before.
 */
import {
  builtInToolCallName,
  type JsonObject,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
} from "@omega/core";
import { ownField } from "../own-fields.js";
import { partGoals } from "./delegate-parts.js";
import type { SwarmOfChat } from "./swarm-of-chat.js";
import { type TeamFolder, whatTheyDo } from "./team-folder.js";
import { DEFAULT_MAX_NODES } from "./task-tree-tool.js";
import { AGENT, countOf, money, plainNumber } from "./tui/team-words.js";
import { CHAT_PLAN_BILLED_REASON, type ChatTurnCost, type TurnUsageTokens } from "./turn-cost.js";
import type { CardYes } from "./types.js";

/** So many agents of one message start without this question. */
export const FEW_AGENTS = 10;
/** Only offer "start with 10 first" when asking for more than twice that many (never for 12 agents). */
export const OFFER_ONLY_SOME_FROM = 2 * FEW_AGENTS + 1;

/** What the chat knows about its model: what so many tokens cost. */
export interface SwarmPrice {
  readonly costOf: (usage: TurnUsageTokens) => ChatTurnCost | undefined;
  /** The limit of money that the person has set for this chat. */
  readonly limitUsd?: () => number | undefined;
}

/** What a call can start. `isMost`: so many may work on one task of a plan, and nobody knows yet how many tasks there are. */
export interface AgentsOfCall {
  readonly agents: number;
  readonly isMost: boolean;
  readonly atOnce: number | undefined;
}

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
const length = (value: unknown): number => (Array.isArray(value) ? value.length : 0);

/** The tools that let a team of `maxMembers` work on a plan. */
const TEAM_ON_A_PLAN: ReadonlySet<string> = new Set([
  "run_task_tree",
  "drive_task_tree",
  "advance_task_tree",
  "run_task_tree_elastic",
]);

/** The place in Omega of the tool that is called; undefined for a tool of somebody else. */
function placeInOmega(request: Partial<ToolApprovalRequest>): string | undefined {
  const annotations = ownField(request, "annotations");
  const provenance = annotations && ownField(annotations, "provenance");
  const source = provenance && ownField(provenance, "source");
  return provenance !== undefined &&
    ownField(provenance, "kind") === "local" &&
    typeof source === "string" &&
    source.startsWith("@omega/")
    ? source
    : undefined;
}

/** Omega's own tool for a task in the background. It carries no built-in identity, so its place in Omega names it. */
const isBackgroundTask = (request: Partial<ToolApprovalRequest>): boolean =>
  ownField(request, "toolName") === "start_background_task" &&
  placeInOmega(request) === "@omega/cli/chat/background-task-tool";

/** How many agents this call can start, as far as the call itself says it. */
export function agentsOfCall(
  request: Pick<ToolApprovalRequest, "toolName" | "arguments"> & Partial<ToolApprovalRequest>,
  widthFor: (parts: number, args: JsonObject) => number,
): AgentsOfCall | undefined {
  const name = builtInToolCallName(request as ToolApprovalRequest);
  const args = request.arguments;
  if (name === "delegate_to_society") {
    const agents = Math.max(
      partGoals(args).length,
      length(ownField(args, "children")),
      length(ownField(args, "parts")),
      length(ownField(args, "roles")),
    );
    return agents === 0
      ? undefined
      : { agents, isMost: false, atOnce: Math.min(agents, widthFor(agents, args)) };
  }
  if (isBackgroundTask(request)) return { agents: 1, isMost: false, atOnce: undefined };
  if (name === undefined || !TEAM_ON_A_PLAN.has(name)) return undefined;
  const agents = count(ownField(args, "maxMembers"));
  return agents === 0 ? undefined : { agents, isMost: true, atOnce: undefined };
}

/**
 * What one agent uses, where this chat has not seen three of them yet. Measured on 27 Dec 2026: twelve agents with
 * claude-opus-5-6 that each wrote one file of a small game and its test, 40 requests in all. These are the one that used least
 * (2 requests) and the one that used most (6). Most of the money is for what is sent the first time.
 */
const SMALL_TASK: TurnUsageTokens = {
  inputTokens: 45_554,
  cacheReadInputTokens: 21_274,
  cacheWriteInputTokens: 24_276,
  outputTokens: 3_422,
};
const LARGE_TASK: TurnUsageTokens = {
  inputTokens: 214_257,
  cacheReadInputTokens: 167_644,
  cacheWriteInputTokens: 46_601,
  outputTokens: 24_226,
};

/** To the first figure, the second only as a half: a guess must not look like a measurement. */
function roughly(value: number): number {
  if (value <= 0) return 0;
  const step = 10 ** Math.floor(Math.log10(value));
  const share = value / step;
  return (share < 3 ? Math.round(share * 2) / 2 : Math.round(share)) * step;
}

const dollars = (usd: number): string => {
  const about = roughly(usd);
  return about >= 1 && Number.isInteger(about) ? `$${plainNumber(about)}` : money(about);
};

const between = (low: string, high: string): string => (low === high ? low : `${low} to ${high}`);

/** The same with the limit of money, where one is set: it ends the work before more is spent. */
export function costReason(
  agents: number,
  price: SwarmPrice | undefined,
  usedByOne: SwarmOfChat["usedByOne"],
): string {
  const limit = price?.limitUsd?.();
  const cost = costWords(agents, price, usedByOne);
  return limit === undefined ? cost : `${cost}. All stop at your limit of ${money(limit)}`;
}

/** `200 agents may cost about $20 to $80`, behind "Asks because". A price that is not known is never guessed. */
function costWords(
  agents: number,
  price: SwarmPrice | undefined,
  usedByOne: SwarmOfChat["usedByOne"],
): string {
  const many = countOf(agents, AGENT);
  const [small, large] = [SMALL_TASK, LARGE_TASK].map((usage) => price?.costOf(usage));
  if (small?.unpricedReason === CHAT_PLAN_BILLED_REASON)
    return `your plan pays for them, and ${many} use a lot of it`;
  if (usedByOne?.usd !== undefined && usedByOne.usd > 0)
    return `${many} may cost about ${dollars(agents * usedByOne.usd)}, as much for each as the ones before in this chat`;
  if (small?.usd !== undefined && large?.usd !== undefined && large.usd > 0)
    return `${many} may cost about ${between(dollars(agents * small.usd), dollars(agents * large.usd))}`;
  return `the cost of ${many} is not known for this model`;
}

/** The same call with its first ten agents only: parts that wait for one that is left out are left out too. */
export function firstOnly(args: JsonObject): JsonObject {
  const most = ownField(args, "maxMembers");
  const cut = (list: unknown): JsonObject[] => {
    const kept: JsonObject[] = [];
    const ids = new Set<unknown>();
    for (const part of list as JsonObject[]) {
      if (kept.length === FEW_AGENTS) break;
      const needs =
        part !== null && typeof part === "object" ? ownField(part, "dependsOn") : undefined;
      if (Array.isArray(needs) && needs.some((id) => !ids.has(id))) continue;
      kept.push(part);
      if (part !== null && typeof part === "object") ids.add(ownField(part, "id"));
    }
    return kept;
  };
  return {
    ...args,
    ...Object.fromEntries(
      PART_LISTS.flatMap((name) => {
        const list = ownField(args, name);
        return Array.isArray(list) && list.length > FEW_AGENTS ? [[name, cut(list)]] : [];
      }),
    ),
    ...(typeof most === "number" ? { maxMembers: Math.min(most, FEW_AGENTS) } : {}),
  };
}
/** Where a call names its parts, one agent for each. */
const PART_LISTS = ["children", "parts", "roles"] as const;

/** `, 32 at the same time` */
function paceOf(agents: number, atOnce: number | undefined): string {
  if (atOnce === undefined || agents === 1) return "";
  if (atOnce >= agents) return ", all at the same time";
  return atOnce === 1 ? ", one after the other" : `, ${plainNumber(atOnce)} at the same time`;
}

export interface SwarmQuestion {
  /** The agents since the person wrote, once a yes to this is used up. */
  readonly inAll: number;
  /** Those of this call. Of a plan: how many may work on one task of it. */
  readonly agents: number;
  /** They write files: a yes to agents that only read is none to these. */
  readonly writes?: true;
  readonly isPlan?: true;
  /** What starts, for a line of its own. */
  readonly what: string;
  readonly yes: CardYes;
}

/** For a run that nobody can answer: one line on its error channel, because its bill can be a large one. */
export function manyStart({ what }: SwarmQuestion, price: SwarmPrice | undefined): string {
  const limit = price?.limitUsd?.();

  return `omega chat: starts ${what}. ${limit === undefined ? "No limit of money is set, --max-budget-usd sets one." : `All stop at the limit of ${money(limit)}.`}\n`;
}

/**
 * What to ask before this call starts its agents; undefined for a few, and for as many as the person has allowed. It changes
 * nothing. `requested`: the person's own words ask for agents; undefined where a rule asks. Only where they do the card opens
 * on the yes: a call that a page or a file has led to is never one habitual Enter away.
 */
export function swarmQuestion(
  request: ToolApprovalRequest,
  swarm: SwarmOfChat | undefined,
  requested: boolean | undefined = false,
  trusted = false,
): SwarmQuestion | undefined {
  if (swarm === undefined) return undefined;
  const call = agentsOfCall(request, swarm.widthOf);
  if (call === undefined) return undefined;
  const { agents, isMost, atOnce } = call;
  if (isMost && agents > FEW_AGENTS)
    return swarm.isAllowedOnPlan(agents)
      ? undefined
      : aboutPlan(request, agents, swarm, swarm.isAskedFor(agents, requested));
  const some = isMost ? 1 : agents;
  const inAll = swarm.withMore(some, request.callId);
  const writers = isMost ? undefined : writersOf(request, swarm);
  if (inAll <= FEW_AGENTS || swarm.isAllowed(inAll, writers !== undefined)) {
    // A folder of the person that they did not name is never taken without a word.
    if (writers?.place?.isKnown === false)
      return aboutTheFolder(writers.place, writers.do, inAll, agents);
    return undefined;
  }
  const isAsked = swarm.isAskedFor(inAll, requested);
  const readOnlyMcp =
    builtInToolCallName(request) === "delegate_to_society"
      ? swarm.readOnlyMcpSummary(trusted)
      : undefined;
  const baseWarns = writers?.do ?? ONLY_READ;
  const warnsText = readOnlyMcp === undefined ? baseWarns : `${baseWarns} Admits ${readOnlyMcp}.`;
  if (agents <= FEW_AGENTS)
    return aboutSomeMore(isMost || isBackgroundTask(request) ? undefined : agents, inAll, swarm, {
      isAsked,
      writes: writers !== undefined,
      does: isMost || isBackgroundTask(request) ? undefined : { warns: warnsText },
    });
  const what = `${plainNumber(agents)} ${swarm.begun > 0 ? "more " : ""}${AGENT}s`;
  return {
    inAll,
    agents,
    ...(writers === undefined ? {} : { writes: true as const }),
    what: `${what}${paceOf(agents, atOnce)}`,
    yes: {
      title: `start ${what} for this${paceOf(agents, atOnce)}`,
      about: "task",
      because: costReason(agents, swarm.price, swarm.usedByOne),
      warns: warnsText,
      once: `start ${what}`,
      ...(agents >= OFFER_ONLY_SOME_FROM ? { onlySome: `start with ${FEW_AGENTS} first` } : {}),
      inBothChats: true,
      ...(isAsked ? { enterStarts: true as const } : {}),
    },
  };
}

/** Nobody knows yet how many tasks the plan will have, and a task can have a team of its own: both are said, and no sum. */
function aboutPlan(
  request: ToolApprovalRequest,
  agents: number,
  swarm: SwarmOfChat,
  isAsked: boolean,
): SwarmQuestion {
  const most = plainNumber(agents);
  const isNew = builtInToolCallName(request) === "run_task_tree";
  return {
    inAll: agents,
    agents,
    isPlan: true,
    what: `a plan of at most ${DEFAULT_MAX_NODES} tasks, up to ${most} agents for one of them`,
    yes: {
      title: isNew
        ? `split this up into at most ${DEFAULT_MAX_NODES} tasks for agents`
        : `go on with the plan, up to ${most} agents for one task`,
      about: "task",
      because: `one task can get up to ${most} agents, and ${costReason(DEFAULT_MAX_NODES, swarm.price, swarm.usedByOne)}`,
      onlySome: `at most ${FEW_AGENTS} agents for a task`,
      inBothChats: true,
      ...(isAsked ? { enterStarts: true as const } : {}),
    },
  };
}

/** How many more than were counted a yes to a few covers, so that a person is not asked about each. */
const ROOM = 20;

/**
 * Tasks in the background and small teams come one after the other, and nobody knows how many there will be: a yes to them
 * is one for some more. `agents` is how many this call names.
 */
function aboutSomeMore(
  agents: number | undefined,
  counted: number,
  swarm: SwarmOfChat,
  {
    isAsked,
    writes = false,
    does = {},
  }: {
    readonly isAsked: boolean;
    readonly writes?: boolean;
    readonly does?: Pick<CardYes, "warns"> | undefined;
  },
): SwarmQuestion {
  const inAll =
    Math.ceil((counted + Math.min(Math.floor(counted / 2), ROOM)) / FEW_AGENTS) * FEW_AGENTS;
  const { begun } = swarm;
  const more = begun > 0 ? " more" : "";
  const what =
    agents === undefined
      ? `${more.trim()} agents`.trim()
      : `${agents}${more} ${agents === 1 ? AGENT : `${AGENT}s`}`;
  const one = begun === 1;
  const before =
    begun === 0
      ? ""
      : swarm.someWait
        ? `${plainNumber(begun)} ${one ? "is" : "are"} started or ${one ? "waits for its" : "wait for their"} turn, and `
        : `${plainNumber(begun)} ${one ? "has" : "have"} begun, and `;
  return {
    inAll,
    agents: agents ?? 1,
    ...(writes ? { writes: true as const } : {}),
    what: `${what}, ${plainNumber(inAll)} in all at most`,
    yes: {
      title: `start ${what} for this, ${plainNumber(inAll)} in all at most`,
      about: "task",
      because: `${before}${costReason(inAll, swarm.price, swarm.usedByOne)}`,
      ...does,
      inBothChats: true,
      ...(isAsked ? { enterStarts: true as const } : {}),
    },
  };
}

/** Counts the agents of this call from now on: another call that comes meanwhile has to know of them. */
export function countCall(
  request: ToolApprovalRequest,
  swarm: SwarmOfChat,
  isAllowed = false,
): void {
  const call = agentsOfCall(request, (parts) => parts);
  if (call !== undefined && !call.isMost) swarm.starts(request.callId, call.agents, isAllowed);
}

/**
 * Asks before this call starts many agents. Undefined: nothing has to be asked, or not any more, because what the person
 * said to another call of the same answer covers this one.
 *
 * `isLook`: only whether a card is needed is asked, for a call whose card waits behind another one. It waits for nobody: the
 * question that is open then can be its own.
 */
export async function askBeforeMany(
  request: ToolApprovalRequest,
  swarm: SwarmOfChat,
  {
    requested,
    isLook,
    trusted = false,
  }: {
    readonly requested: boolean | undefined;
    readonly isLook: boolean;
    readonly trusted?: boolean;
  },
  ask: (question: SwarmQuestion) => Promise<ToolApprovalDecision>,
): Promise<ToolApprovalDecision | undefined> {
  while (!isLook && swarm.question !== undefined) await swarm.question;
  const none = noneAfterANo(request, swarm);
  if (none !== undefined) return { approved: false, reason: none };
  const question = swarmQuestion(request, swarm, requested, trusted);
  if (question === undefined) return undefined;
  if (isLook) return ask(question);
  const isOver = swarm.asksNow();
  try {
    return await ask(question);
  } finally {
    isOver();
  }
}

/** What the model hears after a no. */
export const saidNo = ({ yes }: SwarmQuestion): string =>
  `Declined: the operator does not want Omega to ${yes.title}. No agent of this call has begun. Do the work yourself, or ask how many agents they want.`;

const ONLY_READ = "They read and look things up. Omega writes the files itself.";
/** What the agents of this call do when they write files; undefined when none does. */
export function writersOf(
  request: ToolApprovalRequest,
  swarm: SwarmOfChat | undefined,
): { readonly place: TeamFolder | undefined; readonly do: string } | undefined {
  if (swarm === undefined || builtInToolCallName(request) !== "delegate_to_society")
    return undefined;
  if (!swarm.agentsWrite(request.arguments)) return undefined;
  const found = swarm.places.of(request.arguments);
  const place = found !== undefined && "why" in found ? undefined : found;
  return { place, do: whatTheyDo(place, swarm.filesAsk) };
}

function aboutTheFolder(
  { name }: TeamFolder,
  does: string,
  inAll: number,
  agents: number,
): SwarmQuestion {
  return {
    inAll,
    agents,
    writes: true,
    what: agents === 1 ? "an agent" : countOf(agents, AGENT),
    yes: {
      title: `let ${agents === 1 ? "an agent" : countOf(agents, AGENT)} write in your folder ~/${name}`,
      about: "task",
      because: "you did not name this folder",
      warns: does,
      inBothChats: true,
    },
  };
}

/** Calls that put agents to work, whatever they say about how many. */
const STARTS_AGENTS: ReadonlySet<string> = new Set([
  ...TEAM_ON_A_PLAN,
  "delegate_to_society",
  "run_task_tree",
  "run_task_tree_direct",
  "run_task_tree_society",
  "dispatch_task_tree",
  "continue_task_tree",
  "wide_research",
  "start_background_task",
  "continue_background_task",
  "run_orchestration_script",
]);

/** Whether this call puts agents to work. Some of these tools carry no built-in identity: there their place in Omega counts. */
export function startsAgents(request: ToolApprovalRequest): boolean {
  const name = builtInToolCallName(request) ?? String(request.toolName);
  if (!STARTS_AGENTS.has(name)) return false;
  return builtInToolCallName(request) !== undefined || placeInOmega(request) !== undefined;
}

/**
 * A no to agents holds for the whole message: no other way starts some, not few of them, not one by one, not on a plan or in a
 * script, and nobody is asked a second time. The next message of the person begins anew. Undefined: nothing speaks against it.
 */
export function noneAfterANo(
  request: ToolApprovalRequest,
  swarm: SwarmOfChat | undefined,
): string | undefined {
  if (swarm?.saidNo !== true || !startsAgents(request)) return undefined;
  return "Declined: the operator said no to agents for this message, and that holds for every way to start them. No agent has begun. Do the work yourself, or ask how many agents they want.";
}
