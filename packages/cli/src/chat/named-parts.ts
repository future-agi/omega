/**
 * The parts that the model names for a team, one agent for each. A short line for a part is enough: two hundred parts with
 * an id, a role, a scope and a criterion each are more than ten thousand words, and nobody works while they are written.
 * What is missing is filled in here, before the plan is checked, and the answers come back under the names of their parts.
 */
import {
  societyCriterionIsMachineCheckable,
  type JsonObject,
  type JsonValue,
  type ToolDefinition,
} from "@omega/core";
import { ownField } from "../own-fields.js";
import {
  autoFanOutPartCount,
  howManyAtOnce,
  MIN_AUTO_FAN_OUT_PARTS,
  MOST_AT_ONCE,
  USUAL_AT_ONCE,
  type AtOnce,
  type TeamToSeat,
} from "../society/how-many-at-once.js";
import { omegaWrote } from "./request-lines.js";
import { isHomeFolder } from "./team-folder.js";
import { TASK_CONTRACT_DESCRIPTION } from "./writing-team-guidance.js";

/** What the agents of a team may do, for the model: in the description of the tool and in the facts about agents. */
export const theyRead = (): string =>
  "They read files, search the folder and the web, use available read-only MCP tools from connected servers, compare and answer" +
  ". A part that names `files` writes them: all at the same time, no file in two parts, and the person says yes once to " +
  "all files at the end; then you connect the parts, run the tests and repair. " +
  // A copy of the home folder would have to hold everything that a person owns (team-folder.ts).
  (isHomeFolder()
    ? "The open folder is the person's home folder, and agents never write in it: they work in one folder below it. Name it, in " +
      "`folder` one that is there and that the person means, or in `newFolder` a new one after the work, such as `space-game`. " +
      "`files` are paths from the top of that folder, and you work on in it afterwards. " +
      "When creating or working in a project subfolder below the home folder, go straight to that subfolder without listing the home folder or personal folders (such as Desktop, Documents, or Downloads) unless the person explicitly asks to inspect them. "
    : "");

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const textAt = (part: JsonObject, name: string): string | undefined => {
  const text = ownField(part, name);
  return typeof text === "string" && text.trim() !== "" ? text.trim() : undefined;
};

/** What the model reads about the parts. The other fields are for a part that waits for another one, or that is checked. */
const PART_FIELDS: Readonly<Record<string, string>> = {
  goal: "What this agent does, in one short line of at most fifteen words. What holds for all of them stands in `task`.",
  id: "Only for a part that another one waits for.",
  role: "Leave it out: an agent that looks and reads (`explore`).",
  independent: "Leave it out.",
  scope: "Leave it out.",
  dependsOn:
    "The ids of the parts whose answers this one needs. Without it the part begins at once.",
  successCriterion:
    'Leave it out, or the word "exactly" and the words in quotes that must stand in the answer.',
};

/** Only for a chat that was started in the home folder. */
const FOLDER_FIELDS: JsonObject = {
  folder: {
    type: "string",
    description:
      "For agents that write: the folder below the home folder that is there already and that the person means, such as `work/shop`.",
  },
  newFolder: {
    type: "string",
    description:
      "For agents that write, when the work is new: the name of a new folder for it, two or three words after what is made, such as `space-game`.",
  },
};

/** The schema of the call with parts that need nothing but their goal, and with the number of agents at the same time. */
export function schemaOfParts(
  schema: ToolDefinition["inputSchema"],
): ToolDefinition["inputSchema"] {
  const properties = ownField(schema, "properties");
  const children = isObject(properties) ? ownField(properties, "children") : undefined;
  const items = isObject(children) ? ownField(children, "items") : undefined;
  const fields = isObject(items) ? ownField(items, "properties") : undefined;
  if (!isObject(properties) || !isObject(children) || !isObject(items) || !isObject(fields))
    return schema;
  const files: JsonObject = {
    type: "array",
    items: { type: "string", minLength: 1 },
    description:
      "The files that this agent writes, and no other one. Without it the agent only reads.",
  };
  const described = Object.fromEntries(
    Object.entries(fields).map(([name, field]) => [
      name,
      isObject(field) && PART_FIELDS[name] !== undefined
        ? { ...field, description: PART_FIELDS[name] }
        : field,
    ]),
  );
  const taskField = ownField(properties, "task");
  return {
    ...schema,
    properties: {
      ...properties,
      ...(isObject(taskField)
        ? { task: { ...taskField, description: TASK_CONTRACT_DESCRIPTION } }
        : {}),
      children: {
        ...children,
        description:
          "One entry for each agent, as many as the person asked for or as the work has parts: 2 or 2,000. " +
          "Do not combine it with depth, roles or maxAgents.",
        items: { ...items, properties: { ...described, files }, required: ["goal"] },
      },
      atOnce: {
        type: "integer",
        minimum: 1,
        description: `The number of agents that the person named (200 for "use 200 agents"); up to ${MOST_AT_ONCE} of them then work at the same time. Without one leave it out.`,
      },
      ...(isHomeFolder() ? FOLDER_FIELDS : {}),
      name: {
        type: "string",
        maxLength: 60,
        description:
          'Two or three words for what this team does, such as "checkout" or "twelve languages": the person sees it as its name.',
      },
    },
  };
}

/** How many agents the person wants at the same time, if the call says so. */
export function askedAtOnce(input: unknown): number | undefined {
  const asked = isObject(input) ? ownField(input, "atOnce") : undefined;
  return typeof asked === "number" && Number.isFinite(asked) && asked >= 1 ? asked : undefined;
}

/** How many agents of this call will work at the same time, and why that many: for a question before they start. */
export function atOnceOfCall(
  call: unknown,
  chat: Pick<TeamToSeat, "hasMoneyLimit" | "isOnThisComputer"> = {},
): AtOnce {
  const lists = ["children", "roles"].map((name) => (isObject(call) ? ownField(call, name) : []));
  const parts = Math.max(...lists.map((list) => (Array.isArray(list) ? list.length : 0)));
  return howManyAtOnce({ ...chat, parts, asked: askedAtOnce(call) });
}

/** A word that asks for no check: there is nothing to look for in the answer. */
const NO_CHECK = "answered";

/** The call as the team's plan needs it: every part whole, and without {@link askedAtOnce}, which is no part of the plan. */
export function withWholeParts(input: JsonObject): JsonObject {
  const { atOnce: _atOnce, ...call } = input;
  const given = ownField(call, "children");
  if (!Array.isArray(given)) return call;
  const goals = given.map((part) => (isObject(part) ? textAt(part, "goal") : undefined));
  const same = new Map<string, number>();
  for (const goal of goals) if (goal !== undefined) same.set(goal, (same.get(goal) ?? 0) + 1);
  const nth = new Map<string, number>();
  const taken = new Set(given.flatMap((part) => (isObject(part) ? [textAt(part, "id")] : [])));
  const freeId = (place: number): string => {
    let id = `part-${place + 1}`;
    while (taken.has(id)) id += "-b";
    taken.add(id);
    return id;
  };
  const children = given.map((part, place): JsonValue => {
    const goal = goals[place];
    if (!isObject(part) || goal === undefined) return part; // the plan's own check says what is wrong with it
    const id = textAt(part, "id") ?? freeId(place);
    const waitsFor = ownField(part, "dependsOn");
    const waits = Array.isArray(waitsFor) && waitsFor.length > 0;
    const criterion = textAt(part, "successCriterion");
    const isChecked = criterion !== undefined && societyCriterionIsMachineCheckable(criterion);
    // Ten agents for ten ideas have the same goal: each is told that it is one of them.
    const times = same.get(goal)!;
    const mine = (nth.get(goal) ?? 0) + 1;
    nth.set(goal, mine);
    const lines = [
      goal,
      ...(times > 1 && textAt(part, "id") === undefined
        ? [`(Agent ${mine} of ${times} with this goal; the others answer on their own.)`]
        : []),
      // A goal in words is no check, and the plan was sent back for it with all its parts.
      ...(criterion !== undefined && !isChecked ? [`It is done when: ${criterion}`] : []),
    ];
    const files = filesOf(part);
    const scope = files.length > 0 ? files : ownField(part, "scope");
    const { files: _files, ...rest } = part;
    return {
      ...rest,
      id,
      goal: lines.join("\n"),
      role: ownField(part, "role") ?? (files.length > 0 ? "implement" : "explore"),
      independent: !waits,
      scope: Array.isArray(scope) && scope.length > 0 ? scope : [id],
      successCriterion: isChecked ? criterion : NO_CHECK,
    };
  });
  return { ...call, children };
}

const filesOf = (part: JsonObject): string[] => {
  const files = ownField(part, "files");
  return (Array.isArray(files) ? files : []).filter(
    (file): file is string => typeof file === "string" && file.trim() !== "",
  );
};

/** Whether an agent of this call writes files. */
export function agentsWrite(given: JsonObject): boolean {
  const parts = ownField(given, "children");
  return Array.isArray(parts) && parts.some((part) => isObject(part) && filesOf(part).length > 0);
}

/** What a helper reads above its own part: a short goal says little without what all the parts are for. */
export const FOR_ALL_PARTS = omegaWrote(
  "All the agents of this team work for this request. You do only your own part of it, which stands below:",
);

/** What every part is for, when the call says it and does not only repeat the parts. */
export function whatItIsFor(given: JsonObject): string | undefined {
  const parts = ownField(given, "children");
  return Array.isArray(parts) && parts.length > 1 ? textAt(given, "task") : undefined;
}

const BETWEEN = "\n---\n";
/** So much of a goal stands above its answer. */
const NAME_CHARS = 120;

/**
 * The answers one behind the other in the order of the parts, each under the name of its part. Without the names nobody can
 * tell which of two hundred answers is whose. Undefined when the parts are not named or none has answered.
 */
export function answersByPart(
  input: JsonObject,
  answers: ReadonlyMap<string, string>,
): string | undefined {
  const parts = ownField(input, "children");
  if (!Array.isArray(parts) || parts.length < 2) return undefined;
  const named = parts.flatMap((part, place) => {
    const id = isObject(part) ? textAt(part, "id") : undefined;
    const answer = id === undefined ? undefined : answers.get(id)?.trim();
    if (!isObject(part) || answer === undefined || answer === "") return [];
    const [goal = ""] = (textAt(part, "goal") ?? "").split("\n");
    const name = goal.length > NAME_CHARS ? `${goal.slice(0, NAME_CHARS - 1).trimEnd()}…` : goal;
    return [`[Part ${place + 1}: ${name}]\n${answer}`];
  });
  return named.length === 0 ? undefined : named.join(BETWEEN);
}

/** Of a list that names every part so many stay; the numbers count all of them. */
const LISTED = 40;

/**
 * A large team's result without the lists that say of every part that it went well: 200 short answers were 8 KB, and what
 * stood around them 88 KB, which the chat then paid for again with every step. What did not go well stays.
 */
export function withoutGoodLists(result: JsonValue): JsonValue {
  if (!isObject(result)) return result;
  const short: { [name: string]: JsonValue } = { ...result };
  const keep = (name: string, isGood: (one: JsonObject) => boolean): void => {
    const list = ownField(result, name);
    if (Array.isArray(list) && list.length > LISTED)
      short[name] = list.filter((one) => !isObject(one) || !isGood(one));
  };
  keep("criterionChecks", (one) => ownField(one, "satisfied") === true);
  keep("completedMemberResults", (one) => ownField(one, "status") === "succeeded");
  for (const name of ["admission", "roleFormation"]) {
    const object = ownField(result, name);
    if (!isObject(object)) continue;
    short[name] = Object.fromEntries(
      Object.entries(object).filter(([, value]) => !Array.isArray(value) || value.length <= LISTED),
    );
  }
  return short;
}

/** Behind the first words of the tool's description: when to use it, and how the parts are named. */
export const manyAgentsInWords = (): string =>
  "When the person asks for a number of agents, 100s, dozens, many agents, as many as possible, a swarm/swarms, fan-out/fanout, " +
  "or names the things to look at, name one part for each agent in `children` (at least 2, and 4+ for broad fan-out). Only `goal` is needed, one short line; what all of " +
  "them have to know stands once in `task`. " +
  `Each part gets an agent of its own. ${USUAL_AT_ONCE} work at the same time, up to ${MOST_AT_ONCE} with \`atOnce\`: the number the person named. The next ones begin as places ` +
  `get free (up to 10,000 queued). ${theyRead()}Cut the work finer until the number ` +
  "they named is reached, each part with real work of its own; only if even that gives fewer, tell the person the number. " +
  "If a multi-agent swarm or fan-out is requested with fewer than two `children`, Omega auto-decomposes the task into parallel workstreams so a requested swarm never collapses to 1 agent. " +
  "Small work, and steps that wait for each other, you do yourself. " +
  "The tool receipt reports the exact `admittedAgents` count, `activeConcurrency` window, and available `readOnlyMcpTools` — always report those exact numbers and never claim only 1 agent was admitted when a swarm launched. " +
  "The result holds the answer of each part. ";

/**
 * In a larger team nobody asks another one. Each helper was told the names of all the others, twice, and no two of them the
 * same: of two hundred, every request was half as long again, and no provider could keep a word of it for the next one.
 */
export const MOST_WHO_ASK_EACH_OTHER = 8;

/** Parsed natural-language multi-agent fan-out intent. */
export interface FanOutIntent {
  readonly requested: true;
  /** Minimum/target scale requested when a count or scale word was given (e.g. 12 for "dozens", 100 for "100s"). */
  readonly requestedCount?: number;
  /** Short diagnostic tag describing which phrase triggered fan-out detection. */
  readonly reason: string;
}

/** Pure definitional questions ("what is a swarm?") do not request launching agents. */
const DEFINITIONAL_QUESTION =
  /^\s*(?:what\s+(?:is|are)|define|explain\s+(?:what|how))\b/iu;

/** Adjacent transposition / single-edit match for minor typos of "swarm"/"swarms" (e.g. "swarmsn", "swamr", "swram"). */
function isNearlySwarmWord(raw: string): boolean {
  const word = raw.toLowerCase();
  if (word === "swarm" || word === "swarms") return true;
  if (word.length < 5 || !word.startsWith("sw")) return false;
  for (const target of ["swarm", "swarms"]) {
    if (Math.abs(word.length - target.length) > 1) continue;
    let at = 0;
    while (at < word.length && at < target.length && word[at] === target[at]) at += 1;
    const candidates = [
      [word.slice(at + 1), target.slice(at)],
      [word.slice(at), target.slice(at + 1)],
      [word.slice(at + 1), target.slice(at + 1)],
    ];
    if (word[at] === target[at + 1] && word[at + 1] === target[at]) {
      candidates.push([word.slice(at + 2), target.slice(at + 2)]);
    }
    if (candidates.some(([a, b]) => a === b)) return true;
  }
  return false;
}

const EXPLICIT_AGENT_COUNT =
  /\b(\d[\d,]*)\s*\+?\s*(?:(?:parallel|concurrent|independent|separate|distinct|sub[- ]?|ai|worker|background|read[- ]?only|more)\s+){0,3}(?:agents?|agnets?|aghents?|sub[- ]?agents?|workers?|helpers?|lanes?|members?|swarms?[a-z]?)\b/iu;

const SWARM_OF_COUNT =
  /\b(?:swarms?[a-z]?|teams?|fleets?|crews?|arm(?:y|ies))\s+of\s+(\d[\d,]*)\b/iu;

const HUNDREDS_PHRASE =
  /\b(?:100s|200s|300s|400s|500s|hundreds)(?:\s+of\s+(?:them|thme|tehm|agents?|agnets?|aghents?|sub[- ]?agents?|workers?|lanes?|helpers?|tasks?|swarms?[a-z]?))?\b/iu;

const THOUSANDS_PHRASE =
  /\b(?:1000s|1,?000s|thousands)(?:\s+of\s+(?:them|thme|tehm|agents?|agnets?|aghents?|sub[- ]?agents?|workers?|lanes?|helpers?|tasks?|swarms?[a-z]?))?\b/iu;

const DECADES_OF_PHRASE =
  /\b([1-9]0)s\s+of\s+(?:them|thme|tehm|agents?|agnets?|aghents?|sub[- ]?agents?|workers?|lanes?|helpers?|tasks?|swarms?[a-z]?)\b/iu;

const DOZENS_PHRASE = /\b(?:dozens|a\s+dozen)\b/iu;

const FAN_OUT_PHRASE =
  /\b(?:fan[\s-]?outs?|fanning\s+out|paralleliz(?:e|ing)|parallelis(?:e|ing)|as\s+many\s+(?:agents?\s+)?as\s+possible|multi[- ]?agents?|sub[- ]?agents?|agent\s+(?:army|fleet|crew|team))\b/iu;

const MANY_AGENTS_PHRASE =
  /\b(?:many|multiple|several|lots\s+of|tons\s+of|bunch\s+of|parallel|concurrent|independent|separate)\s+(?:(?:parallel|concurrent|independent|sub[- ]?|ai|read[- ]?only)\s+)?(?:agents?|agnets?|aghents?|workers?|helpers?|lanes?|workstreams?)\b/iu;

const IN_PARALLEL_PHRASE =
  /\b(?:in\s+parallel|concurrently|simultaneously|side\s+by\s+side|across\s+(?:multiple\s+|many\s+|all\s+)?(?:agents?|lanes?|workers?|streams?))\b/iu;

function parseCountDigits(raw: string): number | undefined {
  const value = Number(raw.replace(/,/gu, ""));
  return Number.isSafeInteger(value) && value >= 2 ? value : undefined;
}

/**
 * Recognizes natural-language multi-agent fan-out phrasing, including shorthand scales ("100s", "dozens"),
 * fan-out terms ("fanout", "swarms", "many agents"), and minor typos ("swarmsn", "100s of thme", "agnets").
 */
export function detectFanOutIntent(text: string | undefined): FanOutIntent | undefined {
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  if (DEFINITIONAL_QUESTION.test(trimmed) && /\?\s*$/u.test(trimmed)) return undefined;

  const explicit = EXPLICIT_AGENT_COUNT.exec(trimmed) ?? SWARM_OF_COUNT.exec(trimmed);
  if (explicit !== null) {
    const count = parseCountDigits(explicit[1] ?? "");
    if (count !== undefined) return { requested: true, requestedCount: count, reason: "explicit-count" };
  }

  if (THOUSANDS_PHRASE.test(trimmed)) {
    return { requested: true, requestedCount: 1_000, reason: "thousands" };
  }

  const hundreds = HUNDREDS_PHRASE.exec(trimmed);
  if (hundreds !== null) {
    const lead = /^(\d+)s$/u.exec(hundreds[0].split(/\s+/u)[0] ?? "");
    const count = lead !== null ? Number(lead[1]) : 100;
    return { requested: true, requestedCount: Math.max(100, count), reason: "hundreds" };
  }

  const decades = DECADES_OF_PHRASE.exec(trimmed);
  if (decades !== null) {
    const count = Number(decades[1]);
    if (Number.isSafeInteger(count) && count >= 10) {
      return { requested: true, requestedCount: count, reason: "tens-of" };
    }
  }

  if (DOZENS_PHRASE.test(trimmed)) {
    return { requested: true, requestedCount: 12, reason: "dozens" };
  }

  const words = trimmed.match(/[\p{L}\p{N}-]+/gu) ?? [];
  if (words.some(isNearlySwarmWord)) {
    return { requested: true, reason: "swarm" };
  }

  if (FAN_OUT_PHRASE.test(trimmed)) {
    return { requested: true, reason: "fanout" };
  }

  if (MANY_AGENTS_PHRASE.test(trimmed)) {
    return { requested: true, reason: "many-agents" };
  }

  if (IN_PARALLEL_PHRASE.test(trimmed)) {
    return { requested: true, reason: "in-parallel" };
  }

  return undefined;
}

const TARGET_STOP_WORDS = new Set([
  "etc",
  "more",
  "all",
  "them",
  "thme",
  "tehm",
  "everything",
  "agents",
  "agent",
  "swarm",
  "swarms",
  "swarmsn",
  "parallel",
  "fanout",
  "fan-out",
  "dozens",
  "hundreds",
  "100s",
]);

const TRAILING_TARGET_PUNCT = new Set([".", ",", ";", ":", "!", "?"]);

/** O(n) linear strip of trailing `[.,;:!?]+` (avoids unanchored trailing-quantifier backtracking). */
function stripTrailingTargetPunct(text: string): string {
  let end = text.length;
  while (end > 0 && TRAILING_TARGET_PUNCT.has(text[end - 1]!)) {
    end -= 1;
  }
  return end === text.length ? text : text.slice(0, end);
}

/** O(n) linear split on `,` / `;` and standalone whitespace-delimited `and` (case-insensitive). */
function splitTargetListLinear(listTail: string): string[] {
  const segments: string[] = [];
  for (const rawChunk of listTail.split(/[,;]/u)) {
    const trimmed = rawChunk.trim();
    if (trimmed.length === 0) continue;
    const words = trimmed.split(/\s+/u);
    let current: string[] = [];
    for (let i = 0; i < words.length; i += 1) {
      const word = words[i]!;
      if (word.toLowerCase() === "and" && current.length > 0 && i + 1 < words.length) {
        segments.push(current.join(" "));
        current = [];
      } else {
        current.push(word);
      }
    }
    if (current.length > 0) {
      segments.push(current.join(" "));
    }
  }
  return segments;
}

function cleanTargetCandidate(raw: string): string | undefined {
  const prefixStripped = raw
    .replace(/^[-*•\d.)\s]+/u, "")
    .replace(/^(?:and|or|plus|also|the|all|our|my|their)\s+/iu, "");
  const cleaned = stripTrailingTargetPunct(prefixStripped).trim();
  if (cleaned.length < 2 || cleaned.length > 80) return undefined;
  if (TARGET_STOP_WORDS.has(cleaned.toLowerCase())) return undefined;
  if (/^\d+s?$/u.test(cleaned)) return undefined;
  return cleaned;
}

/** Extracts concrete enumerated targets from a coarse task (bulleted/numbered lists or comma/"and" target lists). */
export function extractFanOutTargets(task: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string): void => {
    const candidate = cleanTargetCandidate(raw);
    if (candidate === undefined) return;
    const key = candidate.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(candidate);
  };

  const bulletLines = task
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => /^(?:[-*•]|\d+[.)])\s+\S/u.test(line));
  if (bulletLines.length >= 2) {
    for (const line of bulletLines) push(line);
    if (out.length >= 2) return out;
  }

  const listTail =
    /(?:across|for|on|in|inspect|audit|check|review|analyze|analyse|search|compare|investigate|scan|read|cover|summarize|summarise|explore)\s+([^.!?\n]{6,240})/iu.exec(
      task,
    )?.[1] ?? task;
  if (listTail.includes(",") || listTail.includes(";")) {
    const segments = splitTargetListLinear(listTail);
    if (segments.length >= 2 && segments.every((seg) => seg.split(/\s+/u).length <= 6)) {
      for (const seg of segments) push(seg);
      if (out.length >= 2) return out;
    }
  }

  return [];
}

const WORKSTREAM_LENSES: readonly { readonly id: string; readonly label: string }[] = [
  { id: "discovery", label: "Primary discovery and inventory" },
  { id: "deep-dive", label: "Deep inspection of core implementation and artifacts" },
  { id: "recent-activity", label: "Recent activity, changes, and active threads" },
  { id: "risks-blockers", label: "Risks, blockers, edge cases, and anomalies" },
  { id: "dependencies", label: "Dependencies, interfaces, and cross-system links" },
  { id: "config-ops", label: "Configuration, environment, and operational posture" },
  { id: "tests-evidence", label: "Tests, verification evidence, and failure modes" },
  { id: "docs-context", label: "Documentation, specs, and ownership context" },
  { id: "performance-scale", label: "Performance, scale, and concurrency bottlenecks" },
  { id: "security-boundaries", label: "Security, permissions, and data boundaries" },
  { id: "errors-recovery", label: "Error handling, retries, and recovery paths" },
  { id: "integrations", label: "External integrations and API contracts" },
  { id: "open-issues", label: "Open issues, regressions, and historical context" },
  { id: "ux-outputs", label: "User-facing behavior, outputs, and clarity" },
  { id: "state-schema", label: "Data consistency, schema, and state transitions" },
  { id: "cross-check", label: "Cross-check and contradiction audit across findings" },
];

function slugForPart(raw: string, fallback: string): string {
  const dashed = raw.toLowerCase().replace(/[^a-z0-9]+/gu, "-");
  let start = 0;
  let end = dashed.length;
  while (start < end && dashed[start] === "-") start += 1;
  while (end > start && dashed[end - 1] === "-") end -= 1;
  const slug = dashed.slice(start, end).slice(0, 28);
  return slug || fallback;
}

export interface AutoDecomposeFanOutOptions {
  /** Latest user message from the conversation context, if available. */
  readonly userMessage?: string;
  /** Connected read-only MCP server names available to members (e.g. ["superhuman-mail", "notion-futureagi", "github"]). */
  readonly mcpServers?: readonly string[];
  readonly hasMoneyLimit?: boolean;
  readonly isOnThisComputer?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly maxParts?: number;
}

export interface AutoDecomposeFanOutResult {
  readonly call: JsonObject;
  readonly autoDecomposed: boolean;
  readonly fanOutIntent?: FanOutIntent;
}

/**
 * When a multi-agent swarm/fan-out is requested but the tool call passes fewer than 2 `children`
 * (either none or a single coarse child), synthesizes concrete parallel workstreams (>= 4 distinct parts,
 * scaling smoothly with extracted targets, requested counts, and `howManyAtOnce`) so a requested swarm
 * never silently collapses to 1 single agent. Writing calls are never auto-decomposed.
 */
/** Concrete inspection/work verbs that distinguish an actionable task from pure greeting/chitchat. */
const ACTIONABLE_INSPECTION_VERB =
  /\b(?:check|inspect|search|find|read|scan|look|list|pull|fetch|triage|monitor|track|survey|gather|collect|browse|query|explore|verify|validate|audit|review|analy[sz]e|summari[sz]e|compare|investigate)\b/iu;

/** True when a coarse task is pure conversational chitchat (e.g. "hello", "What happened?") with no actionable work or fan-out intent. */
export function isPureChitchatTask(text: string | undefined, isConversational: (value: string) => boolean): boolean {
  if (typeof text !== "string" || text.trim() === "") return false;
  if (!isConversational(text)) return false;
  if (detectFanOutIntent(text) !== undefined) return false;
  return !ACTIONABLE_INSPECTION_VERB.test(text);
}

export function autoDecomposeFanOutCall(
  given: JsonObject,
  options: AutoDecomposeFanOutOptions = {},
): AutoDecomposeFanOutResult {
  if (agentsWrite(given)) return { call: given, autoDecomposed: false };

  const rawChildren = ownField(given, "children");
  const childList = Array.isArray(rawChildren) ? rawChildren : [];
  const rawRoles = ownField(given, "roles");
  const roleList = Array.isArray(rawRoles) ? rawRoles : [];
  if (childList.length >= 2 || roleList.length >= 2) {
    return { call: given, autoDecomposed: false };
  }

  const singleChild = childList.length === 1 && isObject(childList[0]) ? childList[0] : undefined;
  const taskText = textAt(given, "task");
  const singleGoal = singleChild !== undefined ? textAt(singleChild, "goal") : undefined;
  const coarseGoal = taskText ?? singleGoal;
  if (coarseGoal === undefined) return { call: given, autoDecomposed: false };

  const explicitAtOnce = askedAtOnce(given);
  const candidates = [coarseGoal, singleGoal, textAt(given, "name"), options.userMessage];
  let intent: FanOutIntent | undefined;
  for (const candidate of candidates) {
    const found = detectFanOutIntent(candidate);
    if (found === undefined) continue;
    if (
      intent === undefined ||
      (found.requestedCount !== undefined &&
        (intent.requestedCount === undefined || found.requestedCount > intent.requestedCount))
    ) {
      intent = found;
    }
  }

  if (intent === undefined && (explicitAtOnce === undefined || explicitAtOnce < 2)) {
    return { call: given, autoDecomposed: false };
  }

  const extracted = extractFanOutTargets(coarseGoal);
  const mcpServers = [...new Set((options.mcpServers ?? []).map((s) => s.trim()).filter((s) => s !== ""))];
  const targetCount = Math.max(
    MIN_AUTO_FAN_OUT_PARTS,
    autoFanOutPartCount(
      {
        requested: intent?.requestedCount,
        explicitAtOnce,
        extractedTargets: extracted.length,
        mcpServers: mcpServers.length,
        ...(options.maxParts !== undefined ? { maxParts: options.maxParts } : {}),
        ...(options.hasMoneyLimit !== undefined ? { hasMoneyLimit: options.hasMoneyLimit } : {}),
        ...(options.isOnThisComputer !== undefined
          ? { isOnThisComputer: options.isOnThisComputer }
          : {}),
      },
      options.env,
    ),
  );

  const brief = coarseGoal.length > 90 ? `${coarseGoal.slice(0, 89).trimEnd()}…` : coarseGoal;
  const usedIds = new Set<string>();
  const uniqueId = (base: string): string => {
    let candidate = base;
    let suffix = 2;
    while (usedIds.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(candidate);
    return candidate;
  };

  const parts: JsonObject[] = [];

  for (const target of extracted) {
    if (parts.length >= targetCount) break;
    parts.push({
      id: uniqueId(`target-${slugForPart(target, `item-${parts.length + 1}`)}`),
      goal: `Inspect ${target} for: ${brief}`,
    });
  }

  for (const server of mcpServers) {
    if (parts.length >= targetCount) break;
    const serverLower = server.toLowerCase();
    if (extracted.some((t) => t.toLowerCase().includes(serverLower) || serverLower.includes(t.toLowerCase()))) {
      continue;
    }
    parts.push({
      id: uniqueId(`mcp-${slugForPart(server, `server-${parts.length + 1}`)}`),
      goal: `Inspect read-only MCP tools on ${server} for: ${brief}`,
    });
  }

  let lensIndex = 0;
  while (parts.length < targetCount && lensIndex < WORKSTREAM_LENSES.length) {
    const lens = WORKSTREAM_LENSES[lensIndex]!;
    lensIndex += 1;
    parts.push({
      id: uniqueId(lens.id),
      goal: `${lens.label} for: ${brief}`,
    });
  }

  let partition = 1;
  while (parts.length < targetCount) {
    parts.push({
      id: uniqueId(`stream-${parts.length + 1}`),
      goal: `Parallel workstream ${parts.length + 1} of ${targetCount} (slice ${partition}) for: ${brief}`,
    });
    partition += 1;
  }

  const nextAtOnce = explicitAtOnce ?? intent?.requestedCount;
  return {
    call: {
      ...given,
      task: coarseGoal,
      children: parts,
      ...(nextAtOnce !== undefined ? { atOnce: nextAtOnce } : {}),
    },
    autoDecomposed: true,
    ...(intent !== undefined ? { fanOutIntent: intent } : {}),
  };
}
