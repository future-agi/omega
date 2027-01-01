import { partGoals } from "./delegate-parts.js";
import { builtInToolCallName, type JsonObject, type ToolApprovalRequest } from "@omega/core";
import { ownField } from "../own-fields.js";
import { OMEGA_TASK_TREE_ORGANISM_ENTRYPOINT_TOOLS } from "./task-tree-core-catalog.js";
import { agentsWishedIn, mayNameNumber, type AgentsWished } from "./agents-wished.js";
import { mayAskForHelpers, sentenceAsksForHelpers } from "./asks-for-helpers.js";
import type { CardYes } from "./types.js";
import { parseTaskTreeBackgroundContinuationPrompt, taskTreeBackgroundContinuationPrompt } from "./task-tree-continuation-hint.js";
import {
  chatWorkflowTaskTreeContinuationControlMessage,
  parseChatWorkflowTaskTreeContinuationControl,
  taskTreeContinuationDriveInput,
} from "./workflow-task-tree-continuation-control.js";
import type { ChatWorkflowTurnRoute } from "./workflow-turn-route.js";

/**
 * F3 — the approval card for Omega's OWN orchestration tools.
 *
 * Measured with gpt-6-luna in the real TUI: a forced organism entry asked the user to approve
 * `Run task tree (run_task_tree) task="…" environmentSnapshot="Available Omega capability stack: …"
 * complexitySignals=[…]` under the headline "Omega wants to run this command · the tool can change
 * workspace or external state". Every word of that was about the mechanism. The user had asked for a
 * piece of work; what they were being asked to approve was "plan it and split it into lanes".
 *
 * These tools only PLAN and DISPATCH. Every lane they start is a governed agent whose file writes and
 * shell commands go through the same `makeChatApproveTool` gate and sandbox as the main turn (see
 * `background-runtime.ts` `createBackgroundApp`), so the orchestration call itself is not the action
 * that changes the workspace — the lanes' own tool calls are, and skipping THIS prompt approves none of
 * them. That is what makes it safe to skip it when the operator explicitly asked for orchestration.
 * (How a lane's gated call reaches a person in the TUI is that handler's wiring, not this consent: the
 * lane handler is built from the terminal io without a card bridge — tracked as a shell-lane hazard.)
 */

/**
 * The task-tree tools that plan or dispatch work. `inspect_task_tree`, `task_tree_receipts` and
 * `plan_task_tree` are declared read-only / `approval: never`, so they never reach the gate and are
 * deliberately absent. The organism entrypoints come from the catalog the route layer already uses;
 * the per-lane executors are listed here because no catalog groups them as one family.
 */
export const TASK_TREE_ORCHESTRATION_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  ...OMEGA_TASK_TREE_ORGANISM_ENTRYPOINT_TOOLS,
  "continue_task_tree",
  "run_task_tree_direct",
  "run_task_tree_elastic",
  "run_task_tree_society",
  // Chat's cooperative society delegation: it plans and dispatches lanes whose members run on the chat
  // runtime, so their own tool calls reach this same gate.
  "delegate_to_society"
]);

/** Every task-tree tool declares this provenance source prefix (`@omega/cli/chat/task-tree-run-tool`, …). */
const TASK_TREE_PROVENANCE_PREFIX = "@omega/cli/chat/task-tree-";

/** The provenance source of chat's cooperative `delegate_to_society` (delegate-society-wiring.ts). */
export const DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE = "@omega/cli/chat/delegate-society-wiring";

/**
 * True only for Omega's own task-tree orchestration tool. The NAME is not enough: an MCP server, a plugin or a
 * forged tool can take the name `run_task_tree`, and a borrowed name must not borrow this card or its consent
 * skip. So the request must carry Omega's built-in identity for that name and the local
 * task-tree provenance, and must not declare itself destructive or open-world — any of which sends it back.
 */
export function isTaskTreeOrchestrationRequest(request: ToolApprovalRequest): boolean {
  const builtIn = builtInToolCallName(request) ?? ""; // Omega's own tool, by identity
  if (!TASK_TREE_ORCHESTRATION_TOOL_NAMES.has(builtIn)) return false;
  // Every check below reads `builtIn`, never the call's name; here the identity and the name agree.
  const annotations = request.annotations;
  const provenance = annotations?.provenance;
  const source = provenance?.kind === "local" && typeof provenance.source === "string" ? provenance.source : undefined;
  const ownSource = builtIn === "delegate_to_society"
    ? source === DELEGATE_SOCIETY_TOOL_PROVENANCE_SOURCE
    : source?.startsWith(TASK_TREE_PROVENANCE_PREFIX) === true;
  return annotations?.destructive !== true
    && annotations?.openWorld !== true
    && ownSource;
}

/** Longest task text the one-line summary carries before it is clipped at a word boundary. */
const SUMMARY_TASK_CHARS = 160;

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Clip at the last word boundary inside the budget — never mid-word (F4). */
export function clipAtWord(value: string, maxChars: number): string {
  const text = oneLine(value);
  if (text.length <= maxChars) {
    return text;
  }
  const head = text.slice(0, Math.max(1, maxChars - 1));
  const boundary = head.replace(/\s+\S*$/u, "");
  const body = boundary.length >= head.length / 2 ? boundary : head;
  return `${body.trimEnd()}…`;
}

function stringArg(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/**
 * The one line the card, the notification and the line-mode gate show for a task-tree call. It says
 * what will happen in the user's words — plan, start lanes, continue — and names the task or the node,
 * never the argument object. The environment snapshot, complexity signals and knobs are planner input,
 * not something a person approves.
 */
export function taskTreeOrchestrationSummary(request: ToolApprovalRequest): string {
  const args = request.arguments;
  const task = stringArg(args, "task");
  const node = stringArg(args, "nodeId");
  const withTask = (lead: string): string => task !== undefined ? `${lead}: ${clipAtWord(task, SUMMARY_TASK_CHARS)}` : lead;
  const withNode = (lead: string): string => node !== undefined ? `${lead}: ${clipAtWord(node, 40)}` : lead;
  switch (String(request.toolName)) {
    case "run_task_tree":
      return withTask("Plan and run this as a task tree");
    case "dispatch_task_tree":
      return withTask("Plan this as a task tree and start its background lanes");
    case "drive_task_tree":
      return withNode("Go on with the next parts of the plan");
    case "advance_task_tree":
      return withNode("Start agents for the next parts of the plan");
    case "continue_task_tree":
      return "Start more agents for the parts of the plan that wait";
    case "run_task_tree_direct":
      return withNode("Do Omega's own part of the plan");
    case "run_task_tree_elastic":
      return withNode("Let a team of agents work on the plan");
    case "run_task_tree_society":
      return withNode("Let a team of agents work on the plan");
    case "delegate_to_society": {
      const goals = task === undefined ? partGoals(args) : [];
      return goals.length === 0
        ? withTask("Delegate this to a team of agents")
        : `Delegate this to a team of ${goals.length} agents: ${clipAtWord(goals.join("; "), SUMMARY_TASK_CHARS)}`;
    }
    case "start_background_task":
      return task === undefined ? "Start an agent in the background" : clipAtWord(task, SUMMARY_TASK_CHARS);
    default:
      return withTask("Do a part of the plan");
  }
}

/** Calls that let helpers go on who were asked about before. */
const GOES_ON: ReadonlySet<string> = new Set(["drive_task_tree", "advance_task_tree", "continue_task_tree"]);

/** The card when nobody asked for helpers. `forTheChat`: a yes for the whole chat can be given here. */
export function helpersCard(request: ToolApprovalRequest, forTheChat: boolean, /** An agent of a team may start a team of its own. */ mayGrow = false, /** What they do when they write files. */ writers?: string, /** Verified read-only MCP servers admitted for this swarm launch. */ readOnlyMcp?: string): CardYes {
  // The number stands here only when no more than that can start: a team whose parts this call names, one agent for each. Any other plan is made later, or grows.
  const isDelegate = builtInToolCallName(request) === "delegate_to_society", named = isDelegate && !mayGrow ? ownField(request.arguments, "children") : undefined;
  const count = Array.isArray(named) ? named.length : 0;
  const agents = count === 0 ? "agents" : count === 1 ? "an agent" : `${count.toLocaleString("en-US")} agents`;
  const goesOn = GOES_ON.has(String(request.toolName)), part = stringArg(request.arguments, "nodeId");
  const besides = Object.entries(request.arguments).filter(([name]) => name !== "nodeId").map(([name, value]) => `${name}: ${JSON.stringify(value)}`).join("\n"), warns = [writers, isDelegate && readOnlyMcp !== undefined ? `Admits ${readOnlyMcp}.` : undefined].filter((one): one is string => one !== undefined).join(" ") || undefined;
  return {
    title: goesOn ? `go on with ${part === undefined ? "the next parts" : `the part "${clipAtWord(part, 40)}"`} of its plan` : `let ${agents} work on this`,
    ...(goesOn ? { isSaid: true as const, ...(besides === "" ? {} : { fields: besides }) } : {}),
    about: "task",
    because: "agents cost more than Omega alone",
    ...(warns === undefined ? {} : { warns }),
    inBothChats: true as const,
    ...(forTheChat
      ? {
        again: `don't ask again about agents${writers === undefined ? "" : ", also those that write files,"} until you close Omega`,
        brief: "agents on my messages",
        note: "What an agent wants to change or run is still a question of its own.",
      }
      : {}),
  };
}

/**
 * The orchestration words a person uses when they ASK for a task tree or lanes. This is deliberately
 * narrower than the routing heuristic (`isExplicitOrganismWorkflowRequest`), which also fires on boasts
 * ("use all features", "full capability", "make it a chat OS", "better than Codex") because a false
 * positive there only costs a routing suggestion. Here a false positive starts paid background lanes
 * with no prompt — "use all features of pandas to clean this CSV" is not a request for orchestration —
 * so only the object of the ask counts: task tree, background lanes/agents, sub-agents, parallel
 * lanes, the organism workflow, the elastic society, task distribution, the three-lane breakdown.
 * The owner's own spellings ("socity", "distirbution", "breadkdown") are kept.
 */
const ORCHESTRATION_OBJECT = String.raw`(?:task[- ]?trees?|run_task_tree|tasks?[- ]?(?:distribution|distirbution)|background\s+(?:lanes?|agents?|workers?|tasks?)|sub[- ]?agents?|parallel\s+(?:lanes?|workers?|agents?)|(?:omega|full)\s+organism|organism\s+workflow|elastic\s+(?:society|socity)|(?:all\s+)?(?:three|3)\s+(?:based\s+)?(?:breakdown|breadkdown|lanes?))`;
const ORCHESTRATION_OBJECT_PATTERN = new RegExp(String.raw`\b${ORCHESTRATION_OBJECT}\b`, "iu");
/**
 * A word that rules something out: a mention after one, in the same sentence, is not an ask, however many words sit
 * between ("Don't under any circumstances ever actually use a task tree", "You cannot use a task tree"). Commas do not
 * end the sentence ("Do not, under any circumstances, use a task tree").
 */
const NEGATION_PATTERN = /\b(?:don[’']?t|do\s+not|cannot|never|without|not|no|nor|none|nothing|zero|avoid|skip|stop|refuse|refrain|forget|instead\s+of|rather\s+than)\b|n[’']t\b/iu;
const ORCHESTRATION_VERB = String.raw`\b(?:use|run|execute|do|make|build|wire|integrate|intergt(?:e|ed|ing)?|perfect|prefect|route|drive|start|launch|spawn|delegate|dispatch|split|break|plan|distribute)\b`;
const ORCHESTRATION_VERB_PATTERN = new RegExp(ORCHESTRATION_VERB, "iu");

/** Whether a sentence asks. `asked` is its part before a word that rules something out; empty when the sentence before it did. */
type IsAsk = (asked: string, sentence: string) => boolean;
const asksForOrchestration: IsAsk = (asked, sentence) => {
  const verb = ORCHESTRATION_VERB_PATTERN.exec(asked);
  return !sentence.includes("?") && verb !== null && ORCHESTRATION_OBJECT_PATTERN.test(asked.slice(verb.index + verb[0].length));
};

/**
 * Whether one sentence asks: it names the orchestration after the verb that asks for it, before any negation. A mention
 * ahead of the verb, in another sentence or in a question is not an ask ("A task tree is not what I want. Just do it").
 * A sentence this misreads asks the person on the card instead, which is the safe side. `negated`: a negation an earlier
 * sentence left open rules this whole sentence out. `ruledOut`: what stands after the negation. `negationOpen`: this
 * sentence leaves one open for the next.
 */
function sentenceAsks(sentence: string, negated: boolean, isAsk: IsAsk): { readonly asks: boolean; readonly ruledOut: string | undefined; readonly negationOpen: boolean } {
  const negation = negated ? null : NEGATION_PATTERN.exec(sentence);
  const asked = negated ? "" : negation === null ? sentence : sentence.slice(0, negation.index);
  const asks = !negated && isAsk(asked, sentence);
  // A negation with no word after it before its sentence ends ("Do not.", "Don't, e.") has what it rules out after the
  // break, so it rules out the next sentence too; "No rush." ends with what it ruled out.
  const ruledOut = negated ? sentence : negation === null ? undefined : sentence.slice(negation.index + negation[0].length);
  return { asks, ruledOut, negationOpen: ruledOut !== undefined && !/\p{L}{3}/u.test(ruledOut) };
}

/**
 * A negation that reports how the work went ("it has not worked", "the run did not finish", "it never worked"). Any other
 * may rule something out ("don't …", "you are not to …", "i did not say you may"), and what it rules out can go on after a
 * dot, so only these outcome words count.
 */
const REPORTED_NEGATION_PATTERN =
  /\b(?:(?:has|have|had|is|are|was|were|does|did)(?:\s+(?:still|also|yet))?(?:\s+not|n[’']t)(?:\s+(?:been|really|even|very))?\s+(?:work(?:ed|ing)?|finish(?:ed)?|completed?|pass(?:ed|ing)?|succeed(?:ed)?|help(?:ed|ing|ful)?|done|ready|good|great|enough|right|correct|fixed|integrated|intergt(?:e|ed))|never\s+(?:worked|finished|completed|passed|succeeded|helped))\b(?!\s+to\b)/giu;
/** A full stop after a whole word, not after a common abbreviation or a word that can point at what follows. */
const FINISHED_SENTENCE_PATTERN = /(?<!\p{L})(?!(?:etc|incl|excl|approx|esp|resp|viz|misc|mins?|max|secs?|hrs|ever|following|these|this)[.!])\p{L}{3,}[.!]\n*$/iu;
/** The next words start an instruction of their own; "or …", "nor …", "and …" or a noun goes on with the last sentence. */
const NEXT_INSTRUCTION_PATTERN = new RegExp(String.raw`(?:(?:please|now|then|so|instead|just)[\s,]+)*${ORCHESTRATION_VERB}`, "iuy");

/**
 * Where the sentence that starts at `start` ends. A break followed by a lowercase letter goes on with the same sentence
 * (the `.` of `e.g. use`, a line broken mid-sentence), so it never cuts a negation off from what it rules out. A person
 * who writes without capitals still ends a sentence with a full stop ("it has not worked. use a task tree"), but a dot
 * is also an abbreviation or a slip, and no list of those is complete. So such a stop ends the sentence only where that
 * can take no refusal away: every negation before it reports something, and an instruction starts after it.
 */
function sentenceEnd(text: string, start: number): number {
  const piece = /[^.!?;\n]*[.!?;\n]*/uy;
  const goesOn = /[^\S\n]*\p{Ll}/uy;
  let end = start;
  let instructed = false;
  for (;;) {
    piece.lastIndex = end;
    const read = piece.exec(text)?.[0] ?? "";
    end = piece.lastIndex;
    goesOn.lastIndex = end;
    if (!goesOn.test(text)) return end;
    instructed ||= NEGATION_PATTERN.test(read.replace(REPORTED_NEGATION_PATTERN, " "));
    if (instructed || !/\s/u.test(text.slice(end - 1, end + 1)) || !FINISHED_SENTENCE_PATTERN.test(read)) continue;
    NEXT_INSTRUCTION_PATTERN.lastIndex = end + (/^\s*/u.exec(text.slice(end, end + 40))?.[0].length ?? 0);
    if (NEXT_INSTRUCTION_PATTERN.test(text)) return end;
  }
}

/** A colon that introduces what stands on the next line, or a numbered list on its own line ("Never: 1. Use …"). */
const LEAD_IN_PATTERN = /:[\s*_]*?(?=\n|\s\(?\d+[.)])/gu;
const LIST_ITEM_PATTERN = /^\s*(?:[-+•–—]|\*\s|\(?(?:\d+|\p{L})[.)]\s)/u;

/**
 * Where the text a lead-in introduces ends, read from the end of its colon: the whole list, with its wrapped and
 * indented lines and the blank lines between items, or, when no list follows, the lines up to a blank one.
 */
function introducedEnd(text: string, start: number): number {
  let end = start;
  let list: boolean | undefined;
  let afterBlank = false;
  for (let from = start; from < text.length; ) {
    const next = text.indexOf("\n", from) + 1 || text.length;
    const line = text.slice(from, next);
    from = next;
    if (line.trim() === "") {
      afterBlank = true;
      continue;
    }
    const item = LIST_ITEM_PATTERN.test(line);
    if (list === undefined) list = item;
    else if (list ? !item && !(afterBlank ? /^\s/u : /^[\s\p{Ll}]/u).test(line) : afterBlank) break;
    afterBlank = false;
    end = next;
  }
  return end;
}

/** True only when the text asks for orchestration in orchestration words (see {@link ORCHESTRATION_OBJECT}). */
export function orchestrationVocabularyRequested(text: string): boolean {
  return anySentenceAsks(text, asksForOrchestration);
}

/**
 * Did the person ask for helpers in this message, in words of any kind: a team, five agents, a swarm? The team that Omega
 * then starts was asked for. For what a card says and skips only: how the message is worked on does not depend on it.
 */
export function helpersRequested(message: string): boolean {
  return mayAskForHelpers(message) && anySentenceAsks(message, sentenceAsksForHelpers);
}

/** A longer message holds text from somewhere else. */
const LONGEST_WISH = 1_500;

/** How many agents the person asks for in this message; undefined when it names no number. */
export function agentsWished(message: string): AgentsWished | undefined {
  if (message.length > LONGEST_WISH || !mayNameNumber(message)) return undefined;
  let wished: AgentsWished | undefined;
  anySentenceAsks(message, (asked, sentence) => (wished = agentsWishedIn(asked, sentence)) !== undefined);
  return wished;
}

function anySentenceAsks(text: string, isAsk: IsAsk): boolean {
  let negated = false;
  for (let start = 0; start < text.length; ) {
    let end = sentenceEnd(text, start);
    const read = sentenceAsks(text.slice(start, end), negated, isAsk);
    if (read.asks) return true;
    negated = read.negationOpen;
    // "Do not do the following:" rules out the list or the lines it introduces.
    const leadIn = read.ruledOut === undefined ? undefined : [...read.ruledOut.matchAll(LEAD_IN_PATTERN)].at(-1);
    if (leadIn !== undefined) {
      const introduced = end - read.ruledOut!.length + leadIn.index + leadIn[0].length;
      negated = false;
      end = Math.max(end, introducedEnd(text, introduced));
    }
    start = end;
  }
  return false;
}

/**
 * Did the OPERATOR ask for orchestration on this turn? Only then does a task-tree call skip its prompt.
 *
 *  - the user's own words asked for it in orchestration words ({@link orchestrationVocabularyRequested}:
 *    "use a task tree", "run this in background lanes", …);
 *  - the operator pinned an orchestrating route (`/workflow organism|society|elastic`);
 *  - the operator turned the team on (`/society on`), or asked to continue an existing tree / merge a
 *    lane (`continuation`).
 *
 * A route the CLASSIFIER inferred from signal counts or boast phrases is not consent — the user asked
 * for a result, and the card (now a plain sentence) still asks them whether to split it up.
 */
export function taskTreeOrchestrationRequested(input: {
  readonly route: Pick<ChatWorkflowTurnRoute, "routeMode" | "source">;
  /** The user's text for this turn (the routed text, as the route layer saw it). */
  readonly text: string;
}): boolean {
  if (orchestrationVocabularyRequested(input.text)) {
    return true;
  }
  switch (input.route.source) {
    case "operator":
      return input.route.routeMode === "organism" || input.route.routeMode === "society" || input.route.routeMode === "elastic";
    case "continuation":
    case "society":
      return true;
    default:
      return false;
  }
}

/**
 * Does the turn ask for this orchestration call? Either the person asked for orchestration (`requested`), or the turn is
 * Omega's continuation prompt and this is the one drive it names. That drive counts only for a tree this chat started
 * (`startedHere`), which was asked for or approved here: a tree restored with a session asks. With no tree at all the
 * drive has nothing to start.
 */
export function turnAsksForOrchestration(
  turn: { readonly requested: boolean; readonly text: string },
  request: ToolApprovalRequest,
  trees: readonly { readonly id: string }[],
  startedHere: ReadonlySet<string>
): boolean {
  const latest = trees.at(-1);
  return turn.requested || ((latest === undefined || startedHere.has(latest.id)) && continuationPromptNamesCall(turn.text, request));
}

/**
 * Is this the one call Omega's own continuation prompt asks for ({@link taskTreeBackgroundContinuationPrompt}, sent by the
 * person or by a schedule they approved)? It names one drive of the latest tree with its wait, step limit and route. Any
 * other tool, any other argument (a plan handed in as `dispatch`) and any other text is not that call, so it still asks.
 */
export function continuationPromptNamesCall(text: string, request: ToolApprovalRequest): boolean {
  const spec = parseTaskTreeBackgroundContinuationPrompt(text);
  if (spec === undefined || text.trim() !== taskTreeBackgroundContinuationPrompt(spec)) return false;
  if (!isTaskTreeOrchestrationRequest(request) || builtInToolCallName(request) !== "drive_task_tree") return false;
  const control = parseChatWorkflowTaskTreeContinuationControl(chatWorkflowTaskTreeContinuationControlMessage(spec).content);
  if (control === undefined) return false;
  const named = Object.entries(taskTreeContinuationDriveInput(control));
  return Object.keys(request.arguments).length === named.length
    && named.every(([key, value]) => ownField(request.arguments, key) === value);
}
