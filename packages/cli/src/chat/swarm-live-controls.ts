/**
 * The ways to speak to a swarm that works, and to make it larger: two tools for the model of the chat, and what a person types
 * (`/swarm ...`, `@agent ...`). Both come to the same bus (swarm-live-bus.ts), so both can do the same.
 *
 * What an agent may do does not change with it. Before the model adds agents the same question is asked as before it starts some:
 * the call goes to the gate of the chat as the call of `delegate_to_society` that it stands for ({@link asStartingAgents}).
 */
import {
  builtInToolCallName,
  type JsonObject,
  type JsonValue,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type ToolDefinition,
  type ToolExecutionContext,
  withBuiltInToolIdentity,
} from "@omega/core";
import { ownField, regExpExec } from "../own-fields.js";
import { currentHelper } from "../society/member-watch.js";
import { insideBackgroundLane } from "./reduced-run-stop.js";
import {
  parseSwarmRouteCommand,
  SWARM_ROUTE_COMMAND_HELP,
  SwarmControls,
  type SwarmRouteCommand,
} from "./swarm-controls.js";
import { isTeamStatusQuestion } from "./live-team-snapshot.js";
import { settledResultsRow } from "./settled-lane-results.js";
import type { SwarmLineTaken, TuiSwarmLive } from "./swarm-live-screen.js";
import {
  type LiveSwarm,
  FITS_SEVERAL,
  MOST_IN_A_SWARM,
  shortList,
  type SwarmAgent,
  type SwarmFound,
  type SwarmLiveBus,
  type SwarmPart,
  type SwarmSaid,
} from "./swarm-live-bus.js";

export const STEER_SWARM = "steer_swarm";
export const ADD_SWARM_AGENTS = "add_swarm_agents";
/** Shown to the model as soon as a swarm works. */
export const SWARM_LIVE_TOOL_NAMES: readonly string[] = [STEER_SWARM, ADD_SWARM_AGENTS];
const SOURCE = "@omega/cli/chat/swarm-live-controls";
/** As for a call that starts a team: more than this is a mistake, and no limit that a person meets. A swarm never has more in all. */
const AGENTS_AT_MOST = MOST_IN_A_SWARM;

const textAt = (value: unknown, name: string): string | undefined => {
  const text =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? ownField(value as JsonObject, name)
      : undefined;
  return typeof text === "string" && text.trim() !== "" ? text.trim() : undefined;
};
const agentsOf = (count: number): string =>
  `${count.toLocaleString("en-US")} ${count === 1 ? "agent" : "agents"}`;

/** `count` agents for one task: each knows that it does only a share of it. */
export function sharesOf(part: SwarmPart, count: number): readonly SwarmPart[] {
  if (count <= 1) return [part];
  return Array.from({ length: count }, (_, index) => ({
    ...part,
    goal: `${part.goal}\n(${count} agents do this together, and you are number ${index + 1}. Take share ${index + 1} of ${count} of the work and leave the rest to the others.)`,
  }));
}

/** The agents that a call of `add_swarm_agents` names, or what is wrong with it. */
export function partsToAdd(input: unknown): readonly SwarmPart[] | { readonly why: string } {
  const agents =
    input !== null && typeof input === "object"
      ? ownField(input as JsonObject, "agents")
      : undefined;
  if (!Array.isArray(agents) || agents.length === 0)
    return { why: "Name at least one agent in `agents`, each with its `task`." };
  const parts: SwarmPart[] = [];
  for (const agent of agents) {
    const goal = textAt(agent, "task") ?? textAt(agent, "goal");
    if (goal === undefined) return { why: "Every agent needs a `task`." };
    const one = agent as JsonObject;
    const given = ownField(one, "files");
    const files = (Array.isArray(given) ? given : []).filter(
      (file): file is string => typeof file === "string" && file.trim() !== "",
    );
    if (ownField(one, "writeAccess") === true && files.length === 0)
      return {
        why: `The agent for "${goal.slice(0, 80)}" shall write but names no file in \`files\`.`,
      };
    const wanted = ownField(one, "count");
    const count =
      typeof wanted === "number" && Number.isFinite(wanted) ? Math.max(1, Math.floor(wanted)) : 1;
    if (count > 1 && files.length > 0)
      return { why: "Two agents never write the same file: name each one that writes on its own." };
    if (parts.length + count > AGENTS_AT_MOST)
      return { why: `One call adds up to ${AGENTS_AT_MOST.toLocaleString("en-US")} agents.` };
    const role = textAt(agent, "role");
    parts.push(...sharesOf({ goal, files, ...(role === undefined ? {} : { role }) }, count));
  }
  return parts;
}

const wantedOf = (input: unknown): { readonly swarm?: string; readonly agent?: string } => {
  const swarm = textAt(input, "swarmId");
  const agent = textAt(input, "agent")?.replace(/^@/u, "");
  return {
    ...(swarm === undefined ? {} : { swarm }),
    ...(agent === undefined ? {} : { agent }),
  };
};

const swarmOf = (input: unknown): { readonly swarm?: string } => {
  const { swarm } = wantedOf(input);
  return swarm === undefined ? {} : { swarm };
};

const askedAtOnce = (input: unknown): number | undefined => {
  const asked =
    input !== null && typeof input === "object"
      ? ownField(input as JsonObject, "atOnce")
      : undefined;
  return typeof asked === "number" && Number.isFinite(asked) && asked >= 1 ? asked : undefined;
};

export interface SwarmLiveToolsOptions {
  readonly bus: SwarmLiveBus;
  /** The chat that is open. */
  readonly chat: () => string;
  /** Where the answer that is written now has read a secret of the person: words to a swarm take that along. */
  readonly secrets: () => string | undefined;
  /** The tool that starts a swarm, for agents that find none to join. */
  readonly delegate: () => ToolDefinition | undefined;
}

const NOT_FROM_HERE: JsonObject = {
  ok: false,
  error: "Only the chat itself can speak to a swarm. Do your own part and return its result.",
};
const isOfAnAgent = (): boolean => insideBackgroundLane() || currentHelper() !== undefined;

const childOf = ({ goal, files = [], role }: SwarmPart): JsonObject => ({
  goal,
  ...(files.length === 0 ? {} : { files: [...files] }),
  ...(role === undefined ? {} : { role }),
});

export function createSwarmLiveTools(of: SwarmLiveToolsOptions): readonly ToolDefinition[] {
  const voice = () => {
    const secrets = of.secrets();
    return { from: "omega", ...(secrets === undefined ? {} : { secrets }) } as const;
  };
  const steer: ToolDefinition = {
    name: STEER_SWARM,
    description:
      "Says something to a swarm that works now, at once: a change of direction, a correction, an answer. All of its agents read it " +
      "at their next step, and those that have not begun read it first. With `agent` only that one reads it. Nothing is stopped and no " +
      "work is lost. Use it when the person wants a running swarm to do something else or more, in place of starting it again.",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: {
          type: "string",
          description: 'Which swarm, such as "swarm-1". Without it the newest one.',
        },
        agent: {
          type: "string",
          description:
            "Only this agent: its name on the board, its role or its file. Leave it out to reach all of them.",
        },
        message: {
          type: "string",
          minLength: 1,
          maxLength: 8_000,
          description: "What they shall know or do now.",
        },
      },
      required: ["message"],
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity(STEER_SWARM, {
      title: "Speak to a swarm",
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "low",
      approval: {
        mode: "never",
        reason: "Words to agents that work already. They get no new right with it.",
      },
      provenance: { kind: "local", source: SOURCE },
    }),
    execute(input): JsonValue {
      if (isOfAnAgent()) return NOT_FROM_HERE;
      const text = textAt(input, "message");
      if (text === undefined) return { ok: false, error: "`message` is empty." };
      const found = of.bus.find(of.chat(), wantedOf(input));
      if ("why" in found) return { ok: false, error: found.why };
      const { now, later } = found.swarm.say({ text, ...voice() }, found.agents);
      return {
        ok: true,
        swarmId: found.swarm.id,
        readNow: now.length,
        readWhenTheyBegin: later.length,
        ...(found.agents === undefined
          ? {}
          : { agents: [...of.bus.namesOf(found.swarm, found.agents)] }),
        note: "They read it at their next step. Do not wait for it: tell the person in one short sentence that the swarm has the new direction.",
      };
    },
  };
  const add: ToolDefinition = {
    name: ADD_SWARM_AGENTS,
    description:
      "Adds agents to a swarm that works now: one, ten or hundreds. They begin at once as places get free, stand on the same board, and " +
      "their results come with those of the swarm. Use it whenever the person wants more agents in a running swarm; that is always possible. " +
      "An agent that names `files` writes them, and they come into the folder when the swarm is done; without `files` it only reads. Where several " +
      "write in a git repository, each works in a git worktree of its own, sends messages to the others and, where this computer can keep commands inside it, runs commands and tests there. " +
      "For another, separate piece of work start a second swarm with delegate_to_society: several work side by side.",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: {
          type: "string",
          description: 'Which swarm, such as "swarm-1". Without it the newest one.',
        },
        agents: {
          type: "array",
          minItems: 1,
          description:
            "One entry for each agent, or one with `count` for several that share one task.",
          items: {
            type: "object",
            properties: {
              task: {
                type: "string",
                minLength: 1,
                description: "What this agent does, in one short line.",
              },
              role: {
                type: "string",
                description: "Its role in a word or two, such as `backend`.",
              },
              files: {
                type: "array",
                items: { type: "string", minLength: 1 },
                description: "The files that it writes, and nobody else.",
              },
              count: {
                type: "integer",
                minimum: 1,
                description: "So many agents share this task. Only without `files`.",
              },
            },
            required: ["task"],
          },
        },
        atOnce: {
          type: "integer",
          minimum: 1,
          description:
            "The number of agents that the person named, for more of them at the same time.",
        },
      },
      required: ["agents"],
      additionalProperties: false,
    },
    annotations: withBuiltInToolIdentity(ADD_SWARM_AGENTS, {
      title: "Add agents to a swarm",
      readOnly: false,
      destructive: false,
      idempotent: false,
      openWorld: false,
      risk: "high",
      approval: {
        mode: "on-risk",
        reason: "Starts more agents, which cost more than Omega alone.",
      },
      provenance: { kind: "local", source: SOURCE },
    }),
    async execute(input, context): Promise<JsonValue> {
      if (isOfAnAgent()) return NOT_FROM_HERE;
      const parts = partsToAdd(input);
      if ("why" in parts) return { ok: false, error: parts.why };
      const found = of.bus.find(of.chat(), swarmOf(input));
      if ("why" in found && of.bus.live(of.chat()).length > 0)
        return { ok: false, error: found.why };
      const asked = askedAtOnce(input);
      if (!("why" in found)) {
        const added = await found.swarm.add(parts, {
          ...voice(),
          ...(asked === undefined ? {} : { asked }),
        });
        if (added.ok)
          return {
            ok: true,
            swarmId: added.swarm.id,
            added: added.agents.length,
            agentsInAll: added.swarm.agents.size,
            atTheSameTime: added.swarm.most,
            note: "They work in that swarm now. Their results come with its own. Do not wait for them: tell the person in one short sentence that they have joined.",
          };
        if (added.isOver !== true) return { ok: false, error: added.why };
      }
      // Nobody is there to join, or the swarm has ended this moment: they are a swarm of their own.
      return startInstead(of.delegate(), parts, asked, context);
    },
  };
  return [steer, add];
}

async function startInstead(
  delegate: ToolDefinition | undefined,
  parts: readonly SwarmPart[],
  asked: number | undefined,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  if (context.signal?.aborted === true)
    return { ok: false, error: "The answer was stopped, so nobody starts." };
  if (delegate === undefined || parts.length < 2)
    return {
      ok: false,
      error:
        "No swarm works now that they could join. Start one with delegate_to_society, or for a single agent use start_background_task.",
    };
  const started = await delegate.execute(
    { children: parts.map(childOf), ...(asked === undefined ? {} : { atOnce: asked }) },
    context,
  );
  return typeof started === "object" && started !== null && !Array.isArray(started)
    ? {
        ...started,
        newSwarm: "No swarm worked any more, so these agents are a swarm of their own.",
      }
    : started;
}

type Approve<Rest extends readonly unknown[]> = (
  request: ToolApprovalRequest,
  ...rest: Rest
) => Promise<ToolApprovalDecision> | ToolApprovalDecision;

/**
 * The gate of the chat for `add_swarm_agents`: it is asked about the call that would start so many agents, so its question before
 * many of them, a no that holds for the whole message, plan mode and the rules of a company hold for agents that join as well.
 * One agent alone is asked about like one background task, for a team has two or more.
 */
export function asStartingAgents<Rest extends readonly unknown[]>(
  approve: Approve<Rest>,
  tools: () => readonly ToolDefinition[],
  /** What the call of the swarm that they join has said about its folder. */
  placeOf: (args: JsonObject) => JsonObject,
): Approve<Rest> {
  return async (request, ...rest) => {
    if (builtInToolCallName(request) !== ADD_SWARM_AGENTS) return approve(request, ...rest);
    const parts = partsToAdd(request.arguments);
    if ("why" in parts) return { approved: true, reason: "Nothing starts: the tool answers why." };
    const isOne = parts.length === 1;
    const name = isOne ? "start_background_task" : "delegate_to_society";
    const tool = tools().find((one) => one.name === name);
    const annotations = tool === undefined ? undefined : ownField(tool, "annotations");
    if (annotations === undefined)
      return { approved: false, reason: "Agents cannot be started in this chat." };
    const atOnce = askedAtOnce(request.arguments);
    const decision = await approve(
      {
        ...request,
        toolName: name,
        annotations,
        arguments: isOne
          ? { task: parts[0]!.goal }
          : {
              // What they do, once: a hundred agents for one task have the same words.
              task: [...new Set(parts.map(({ goal }) => goal.split("\n", 1)[0]!))].join("; "),
              ...placeOf(request.arguments),
              children: parts.map(childOf),
              ...(atOnce === undefined ? {} : { atOnce }),
            },
      },
      ...rest,
    );
    const cut = ownField(decision, "arguments");
    if (cut === undefined) return decision;
    // The person let only the first ones start.
    const children = ownField(cut, "children");
    const few = Array.isArray(children) ? children.length : parts.length;
    return {
      ...decision,
      arguments: {
        ...request.arguments,
        agents: parts.slice(0, few).map(({ goal, files = [], role }) => ({
          task: goal,
          ...(files.length === 0 ? {} : { files: [...files] }),
          ...(role === undefined ? {} : { role }),
        })),
      },
    };
  };
}

/**
 * Marks that a secret was read, for whoever asks: called in the place of a swarm it holds for the swarm. `reads` is the watcher
 * of the chat (approval-gate.ts), which takes it from a row of results as it does when a swarm reports one to the chat.
 */
export function noteSecretRead(reads: unknown, source: string): void {
  const middleware = (
    reads as { readonly middleware?: { readonly beforeModel?: unknown } } | undefined
  )?.middleware;
  if (typeof middleware?.beforeModel !== "function") return;
  (middleware.beforeModel as (request: object, context: object) => unknown).call(
    middleware,
    { messages: [settledResultsRow("", true, source)] },
    { agent: { id: "omega-chat" }, runId: "words-to-a-swarm" },
  );
}

/** For {@link asStartingAgents}. */
export function placeOfSwarm(bus: SwarmLiveBus, chat: string, args: JsonObject): JsonObject {
  const found = bus.find(chat, swarmOf(args));
  return "why" in found ? {} : found.swarm.facts.place;
}

// ---- What a person types

export type SwarmCommand =
  | { readonly kind: "list" | "help" }
  | {
      readonly kind: "steer";
      readonly swarm?: string;
      readonly agent?: string;
      readonly text: string;
    }
  | {
      readonly kind: "add";
      readonly swarm?: string;
      readonly count: number;
      readonly task: string;
      readonly files: readonly string[];
    }
  | { readonly kind: "new"; readonly task: string }
  | { readonly kind: "route"; readonly command: SwarmRouteCommand; readonly raw: string }
  | { readonly kind: "mode"; readonly mode: "on" | "off" | "auto" };

const SWARM_ID = /^(swarm-?\d+)(?:\s+|$)/iu;
const asId = (id: string): string => id.toLowerCase().replace(/^swarm-?/u, "swarm-");

/** `/swarm ...` as typed; undefined for any other line. */
export function parseSwarmCommand(line: string): SwarmCommand | undefined {
  const typed = /^\/swarms?(?:\s+([\s\S]*))?$/iu.exec(line.trim());
  if (typed === null) return undefined;
  const whole = (typed[1] ?? "").trim();
  const [, word = "", after = ""] = /^(\S*)\s*([\s\S]*)$/u.exec(whole)!;
  let rest = after.trim();
  const takeId = (): { readonly swarm?: string } => {
    const id = regExpExec(SWARM_ID, rest)?.[1];
    if (id === undefined) return {};
    rest = rest.slice(id.length).trim();
    return { swarm: asId(id) };
  };
  const routeCmd = parseSwarmRouteCommand(line);
  if (routeCmd !== undefined) {
    return { kind: "route", command: routeCmd, raw: line.trim() };
  }
  if (word.toLowerCase() === "model" || word.toLowerCase() === "effort") {
    return { kind: "route", command: { kind: "show-routes" }, raw: line.trim() };
  }
  switch (word.toLowerCase()) {
    case "":
    case "list":
    case "ls":
    case "status":
      return { kind: "list" };
    case "on":
    case "off":
    case "auto":
      return rest === ""
        ? { kind: "mode", mode: word.toLowerCase() as "on" | "off" | "auto" }
        : { kind: "help" };
    case "steer":
    case "tell":
    case "redirect": {
      const swarm = takeId();
      const agent = /^@([^\s:,]+)[:,]?\s+/u.exec(rest);
      if (agent !== null) rest = rest.slice(agent[0].length).trim();
      if (rest === "" || /^@\S*$/u.test(rest)) return { kind: "help" };
      return {
        kind: "steer",
        ...swarm,
        ...(agent === null ? {} : { agent: agent[1]! }),
        text: rest,
      };
    }
    case "add": {
      const swarm = takeId();
      const many = /^(\d{1,5})\s+(?=\S)/u.exec(rest);
      if (many !== null)
        rest = rest.slice(many[0].length).replace(/^(?:more\s+)?agents?\s+(?:to\s+|for\s+)?/iu, "");
      const named = /(?:^|\s)files?:\s*(.+)$/iu.exec(rest);
      const files = (named?.[1] ?? "").split(/[\s,]+/u).filter((file) => file !== "");
      if (named !== null) rest = rest.slice(0, named.index).trim();
      const count = Math.min(AGENTS_AT_MOST, Math.max(1, Number(many?.[1] ?? 1)));
      if (rest === "" || (count > 1 && files.length > 0)) return { kind: "help" };
      return { kind: "add", ...swarm, count, task: rest, files };
    }
    case "new":
    case "start":
      return rest === "" ? { kind: "help" } : { kind: "new", task: rest };
    default:
      return { kind: "help" };
  }
}

export const SWARM_HELP = [
  "/swarm steer <words>             all agents of the newest swarm read it at their next step",
  "/swarm steer swarm-1 <words>     the same for the swarm you name",
  "/swarm steer @agent <words>      only this agent reads it; @agent <words> does the same",
  "/swarm add <task>                one more agent; /swarm add 20 <task> for twenty",
  "/swarm new <task>                another swarm beside those that work",
  "/swarm list                      the swarms that work now",
  "/swarm on | off | auto           toggle Coordinator-First off-main-thread execution mode",
  SWARM_ROUTE_COMMAND_HELP,
].join("\n");

/** `add 20 more agents to test the levels`, written while a swarm holds the answer and no model can read it. */
const WANTS_MORE =
  /^(?:please\s+|can you\s+|now\s+)?(?:add|launch|start|spawn|put|send)\s+(?:in\s+)?(?:(\d{1,4})|an?|one|another)\s+(?:(?:more|extra|additional|new|other)\s+)?agents?\s+(?:to|for|that|who|which|on)\s+(\S[\s\S]*?)[.!]?$/iu;

export function wantsMoreAgents(
  text: string,
): { readonly count: number; readonly task: string } | undefined {
  const found = WANTS_MORE.exec(text.trim());
  return found === null
    ? undefined
    : { count: Math.max(1, Number(found[1] ?? 1)), task: found[2]!.trim() };
}

export interface SwarmLinesOptions {
  readonly bus: SwarmLiveBus;
  readonly chat: () => string;
  /** A row in the chat. One with the same id takes the place of the one before. */
  readonly say: (id: string, text: string, echoId?: string) => void;
  /** Starts a swarm beside the answer that is written now; what it gives back says why it cannot. */
  readonly start: (task: string) => Promise<string | undefined>;
  /** Active session swarm controls storing per-worker / per-role model & effort route overrides. */
  readonly controls?: SwarmControls;
  /** Toggle Swarm Coordinator-First execution mode (`on`, `off`, `auto`) and return confirmation text. */
  readonly setCoordinatorMode?: (mode: "on" | "off" | "auto") => string;
  /** Invoked right before `/swarm new <task>` starts an idle turn so coordinator-first filtering engages. */
  readonly onNewSwarm?: (task: string) => void;
  /** Optional credential check when pinning a model via `/swarm model`; returns a warning string when missing. */
  readonly checkModelCredential?: (model: string) => string | undefined;
}

/**
 * The call for a swarm that the person starts with a command while an answer is written. The tool takes a short task for small talk
 * and starts nobody (engagement-gate.ts); behind `/swarm new` it never is, so the call says that the work is to be planned.
 */
export const callForNewSwarm = (task: string): JsonObject => ({
  task: `Plan the parts of this work and do them at the same time: ${task}`,
  name: task.split("\n", 1)[0]!.slice(0, 60),
});

/** Another swarm, asked for with a command while no answer is written. */
export const newSwarmRequest = (task: string, isBeside: boolean): string =>
  isBeside
    ? `Start another swarm for this, beside those that work now: ${task}`
    : `Use a team of helpers for this, several at the same time: ${task}`;

export function createSwarmLines(of: SwarmLinesOptions): TuiSwarmLive {
  const { bus } = of;
  const routeControls = of.controls ?? new SwarmControls();
  let rows = 0;
  const row = (): string => {
    rows += 1;
    return `swarm-line-${rows}`;
  };
  const live = (): readonly LiveSwarm[] => bus.live(of.chat());

  const tell = (found: SwarmFound, text: string, echoId?: string): void => {
    const id = row();
    if ("why" in found) {
      of.say(id, found.why, echoId);
      return;
    }
    const said = found.swarm.say({ text, from: "person" }, found.agents);
    of.say(id, readsIt(bus, said, found.agents), echoId);
    if (said.now.length > 0)
      void said.heard.then((heard) => of.say(id, hasRead(bus, said, heard, found.agents), echoId));
  };
  /** The agent that a line names first; undefined where no agent has the name: `@src/a.js` is a file. */
  const toAgent = (
    line: string,
  ): { readonly found: SwarmFound; readonly text: string } | undefined => {
    const agent = /^@([^\s:,]+)[:,]?\s+(\S[\s\S]*)$/u.exec(line.trim());
    if (agent === null || live().length === 0) return undefined;
    const found = bus.find(of.chat(), { agent: agent[1]! });
    if ("why" in found && !found.why.includes(FITS_SEVERAL)) return undefined;
    return { found, text: agent[2]!.trim() };
  };
  const holding = (): LiveSwarm | undefined =>
    [...live()].reverse().find(({ holdsAnswer }) => holdsAnswer);
  const add = (
    wanted: { readonly swarm?: string },
    parts: readonly SwarmPart[],
    asked: number,
  ): SwarmLineTaken => {
    const found = bus.find(of.chat(), wanted.swarm === undefined ? {} : { swarm: wanted.swarm });
    const id = row();
    if ("why" in found) {
      if (live().length === 0) {
        const taskText =
          parts.length === 1
            ? parts[0]!.goal
            : `${asked} agents: ${parts[0]!.goal.split("\n", 1)[0]!}`;
        of.onNewSwarm?.(taskText);
        return {
          send: newSwarmRequest(taskText, false),
        };
      }
      of.say(id, found.why);
      return {};
    }
    void found.swarm
      .add(parts, { from: "person", ...(asked > 1 ? { asked } : {}) })
      .then((added) => {
        of.say(
          id,
          added.ok
            ? `${agentsOf(added.agents.length)} ${added.agents.length === 1 ? "joins" : "join"} ${added.swarm.id}. It has ${agentsOf(added.swarm.agents.size)} now, and ${added.swarm.most} can work at the same time.`
            : added.why,
        );
      });
    return {};
  };
  return {
    holdsAnswer: () => holding() !== undefined,
    isFor: (line) => parseSwarmCommand(line) !== undefined || toAgent(line) !== undefined,
    idOfRun: (runId) => bus.idOfRun(runId),
    take(line, isAnswering) {
      const command = parseSwarmCommand(line);
      if (command === undefined) {
        const agent = toAgent(line);
        if (agent === undefined) return undefined;
        tell(agent.found, agent.text);
        return {};
      }
      switch (command.kind) {
        case "help":
          of.say(row(), SWARM_HELP);
          return {};
        case "list":
          of.say(row(), swarmList(live()));
          return {};
        case "steer":
          tell(bus.find(of.chat(), command), command.text);
          return {};
        case "add":
          return add(
            command,
            sharesOf({ goal: command.task, files: command.files }, command.count),
            command.count,
          );
        case "route": {
          const activeWorkers = new Set<string>();
          for (const sw of live()) {
            for (const a of sw.agents.values()) {
              activeWorkers.add(a.part.toLowerCase());
              if (a.memberId !== undefined) activeWorkers.add(a.memberId.toLowerCase());
            }
          }
          const outcome = routeControls.applySwarmRouteCommand(command.raw, {
            ...(of.checkModelCredential !== undefined ? { checkModelCredential: of.checkModelCredential } : {}),
            ...(activeWorkers.size > 0 ? { activeWorkers } : {}),
          });
          of.say(row(), outcome.handled ? outcome.message : SWARM_HELP);
          return {};
        }
        case "mode": {
          const note =
            of.setCoordinatorMode?.(command.mode) ??
            (command.mode === "on"
              ? "Swarm Coordinator Mode: ON (coordinator-first off-main-thread execution active)."
              : command.mode === "off"
                ? "Swarm Coordinator Mode: OFF (inline main-thread tools restored)."
                : "Swarm Coordinator Mode: AUTO (delegates when work calls for a swarm).");
          of.say(row(), note);
          return {};
        }
        case "new": {
          if (!isAnswering) {
            of.onNewSwarm?.(command.task);
            return { send: newSwarmRequest(command.task, live().length > 0) };
          }
          const id = row();
          of.say(id, "Another swarm starts beside this one.");
          void of.start(command.task).then((why) => {
            if (why !== undefined) of.say(id, why);
          });
          return {};
        }
      }
    },
    whom(text) {
      if (holding() === undefined) return undefined;
      if (isTeamStatusQuestion(text) || wantsMoreAgents(text) !== undefined) return "swarm";
      return /\?\s*$/u.test(text) ? undefined : "agents";
    },
    hears(text, echoId) {
      const swarm = holding();
      if (swarm === undefined) return;
      if (isTeamStatusQuestion(text)) {
        of.say(row(), swarmList(live()));
        return;
      }
      const more = wantsMoreAgents(text);
      if (more === undefined) tell({ swarm }, text, echoId);
      else add({ swarm: swarm.id }, sharesOf({ goal: more.task }, more.count), more.count);
    },
  };
}

const namesOf = (bus: SwarmLiveBus, swarm: LiveSwarm, agents: readonly SwarmAgent[]): string =>
  shortList(bus.namesOf(swarm, agents));

function readsIt(
  bus: SwarmLiveBus,
  { swarm, now, later }: SwarmSaid,
  only: readonly SwarmAgent[] | undefined,
): string {
  if (only !== undefined) {
    const who = namesOf(bus, swarm, only);
    const verb = only.length === 1 ? "reads" : "read";
    return now.length > 0
      ? `${who} ${verb} this at the next step.`
      : `${who} ${verb} this first when it begins.`;
  }
  if (now.length === 0 && later.length === 0) return `Nobody works in ${swarm.id} any more.`;
  const reading = ({ length }: readonly SwarmAgent[]): string =>
    `${agentsOf(length)} ${length === 1 ? "reads" : "read"} this`;
  if (now.length === 0) return `${swarm.id}: ${reading(later)} first when they begin.`;
  return `${swarm.id} changes direction: ${reading(now)} at the next step${later.length === 0 ? "" : `, ${later.length.toLocaleString("en-US")} more when they begin`}.`;
}

function hasRead(
  bus: SwarmLiveBus,
  { swarm, now }: SwarmSaid,
  { read, missed }: { readonly read: number; readonly missed: number },
  only: readonly SwarmAgent[] | undefined,
): string {
  const who = only === undefined ? swarm.id : namesOf(bus, swarm, only);
  if (read === 0) return `${who} ended before this was read.`;
  if (only !== undefined && missed === 0)
    return `${who} ${only.length === 1 ? "has" : "have"} read this.`;
  return `${who}: ${read.toLocaleString("en-US")} of ${agentsOf(now.length)} ${read === 1 ? "has" : "have"} read this${missed === 0 ? "" : `, ${missed.toLocaleString("en-US")} ended before`}.`;
}

const NAME_CELLS = 28;
/** The swarms that work, one row each, and below them what can be typed. */
export function swarmList(swarms: readonly LiveSwarm[]): string {
  if (swarms.length === 0) return "No swarm works now. /swarm new <task> starts one.";
  const rows = swarms.map((swarm) => {
    const { facts, id, agents } = swarm;
    const name = (facts.name ?? facts.about).split("\n", 1)[0]!.replace(/\s+/gu, " ").trim();
    const short = name.length > NAME_CELLS ? `${name.slice(0, NAME_CELLS - 1).trimEnd()}…` : name;
    const counts = (
      [
        ["working", "working"],
        ["waiting", "waiting"],
        ["failed", "failed"],
        ["stopped", "stopped"],
      ] as const
    ).flatMap(([state, word]) => {
      const many = swarm.count(state);
      return many === 0 ? [] : [`${many.toLocaleString("en-US")} ${word}`];
    });
    return `${id.padEnd(9)} ${short.padEnd(NAME_CELLS)}  ${[...counts, `${swarm.count("done").toLocaleString("en-US")} of ${agents.size.toLocaleString("en-US")} done`].join(" · ")}`;
  });
  const last = swarms.at(-1)!;
  const one = last.open()[0];
  return [
    ...rows,
    "",
    `/swarm steer ${last.id} <words> changes its direction${one === undefined ? "" : ", @agent <words> tells one agent"}`,
    `/swarm add ${last.id} <task> adds an agent, /swarm new <task> starts another swarm`,
  ].join("\n");
}

/** Starts a swarm; what it gives back is why none was started, in words for the person. */
export async function startedOrWhyNot(
  start: () => Promise<JsonValue>,
): Promise<string | undefined> {
  try {
    const result = await start();
    if (result === null || typeof result !== "object" || Array.isArray(result)) return undefined;
    if (ownField(result, "ok") !== false) return undefined;
    const why = textAt(result, "error") ?? textAt(result, "message");
    return `No swarm was started${why === undefined ? "." : `: ${why}`}`;
  } catch (error) {
    return `No swarm was started: ${error instanceof Error ? error.message : String(error)}`;
  }
}
