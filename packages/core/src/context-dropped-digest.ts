import { argumentTexts, carriesFinishedCalls, DROPPED_DIGEST_METADATA_KEY, finishedCallsText, READ_TOOLS, recordedResult, turnResults } from "./finished-calls.js";
import { regExpReplace } from "./own-fields.js";
import type { JsonObject, Message, ToolCall } from "./types.js";

/**
 * A record of the actions in the part of a transcript that a context window dropped from view.
 *
 * When ContextViewWindow drops the oldest messages to fit the budget, the model loses its own record of what it
 * already did. On a LAB rollout (2026-10-18) the full profile wrote and validated its deliverable by tool call 47,
 * then spent about 150 more calls re-reading the documents and its own draft until the 202-turn cap: every drop
 * erased the evidence that the work was finished. This digest keeps that evidence: each dropped tool call with its
 * main argument and its outcome, consecutive reads of one file collapsed into one line, and the complete list of
 * files written or edited. It is built only from the dropped messages, so it changes only when the window drops
 * again, and the request's prefix stays the same between drops.
 *
 * Dropping messages also drops what the user said in them. `omega chat` passes the conversation as history, and its
 * view began dropping turns at about 105,000 estimated tokens on a 1,048,576-token model with nothing in the request
 * to say so: asked for a codeword given in the first turn, the model could not know it had been told one (framework
 * audit F-L03-02, 2026-10-22). So when the dropped part held the user's messages, the digest also says how many
 * messages it held, lists the first lines of up to 20 of the user's, and tells the model to ask rather than guess.
 */
export { DROPPED_DIGEST_METADATA_KEY };

/** The digest's first sentence, whatever the dropped part held. */
const DIGEST_HEADER = "[EARLIER IN THIS TASK] The oldest part of this conversation was dropped from view to fit the context window.";
/** Most of the user's messages a digest lists by their first line: the oldest half and the newest half of this. */
const MAX_USER_LINES = 20;
/** Longest rendering of the first line of one of the user's messages. */
const MAX_USER_LINE_CHARS = 160;

/** Most action lines a digest lists; the rest are counted, not listed (listedActions picks which). */
const MAX_ACTION_LINES = 40;
/**
 * Past that cap, a digest always lists this many of the oldest writes, of the oldest commands or failures (each call
 * counted once), and of the newest plain reads.
 */
const OLDEST_WRITE_LINES = 10;
const OLDEST_COMMAND_LINES = 15;
const NEWEST_READ_LINES = 5;
/** Most file paths the written-files line lists. */
const MAX_WRITTEN_FILES = 30;
/** Longest rendering of one argument (a command line, a path). */
const MAX_ARG_CHARS = 120;

const WRITE_TOOLS = new Set(["write", "edit", "file_write", "edit_file", "file_move", "apply_patch", "multi_edit"]);
const PATH_KEYS = ["path", "filePath", "file_path", "target", "destination"] as const;

interface Action {
  readonly tool: string;
  readonly subject: string;
  readonly outcome: string;
  readonly lines?: readonly [number, number];
}

/**
 * The digest message for these dropped messages' actions, or undefined when they hold no tool call. When it cannot list
 * them all, it ends with the list of the finished steps (finished-calls.ts).
 *
 * @param roomTokens - How much larger than its smallest form the digest may be. The smallest form names each call by its
 *   main argument alone and counts the steps it does not name.
 */
export function droppedActionsDigest(dropped: readonly Message[], roomTokens?: number): Message | undefined {
  return digestOf(dropped, undefined, roomTokens);
}

/**
 * The digest message for these dropped messages: the actions in them (as {@link droppedActionsDigest} lists them) and,
 * when they hold any of the user's messages, how many messages they hold and the first lines of up to 20 of the user's.
 * Undefined when they hold neither a tool call nor a message of the user's. `roomTokens` is {@link droppedActionsDigest}'s.
 */
export function droppedContextDigest(dropped: readonly Message[], roomTokens?: number): Message | undefined {
  return digestOf(dropped, conversationLines(dropped), roomTokens);
}

function digestOf(dropped: readonly Message[], conversation: readonly string[] | undefined, roomTokens = Infinity): Message | undefined {
  const calls = callsOf(dropped);
  const carried = dropped.some(carriesFinishedCalls);
  if (calls.length === 0 && !carried) return conversation === undefined ? undefined : digestMessage([`${DIGEST_HEADER} It ${conversation[0]}`, ...conversation.slice(1)]);
  const said = conversation === undefined ? [] : [`That part ${conversation[0]}`, ...conversation.slice(1)];
  const lines = (actions: readonly string[]): string[] => [`${DIGEST_HEADER} ${actions[0] ?? ""}`.trimEnd(), ...actions.slice(1), ...said];
  const length = (text: readonly string[]): number => text.reduce((sum, line) => sum + line.length + 1, 0);
  const plain = lines(actionLines(actionsOf(calls, calls.map(() => "")), calls));
  const room = Math.max(0, roomTokens) * 4; // an estimated token is 4 characters
  if (calls.length <= MAX_ACTION_LINES && !carried) {
    const others = argumentTexts(calls.map(({ name, args }) => ({ name, args: otherArguments(name, args) })));
    const full = lines(actionLines(actionsOf(calls, others), calls));
    if (length(full) <= length(plain) + room) return digestMessage(full);
  }
  // The action lines leave steps out, or what they were about: their list, or how many they are, comes last.
  const list = finishedCallsText(dropped, room);
  return digestMessage(list === undefined ? plain : [...plain, list]);
}

/**
 * Whether a message is one of the user's: a `user` message the runtime or the context manager did not write. The
 * runtime marks its own continuations (`metadata.runtimeContinuation`), and a fresh start's brief begins with
 * `[ANCHOR:GOAL]`.
 */
export function isUserTurn(message: Message): boolean {
  if (message.role !== "user") return false;
  if (message.metadata?.runtimeContinuation !== undefined || message.metadata?.[DROPPED_DIGEST_METADATA_KEY] === true) return false;
  return !textOf(message.content).startsWith("[ANCHOR:GOAL]");
}

function digestMessage(lines: readonly string[]): Message {
  return { role: "user", content: lines.join("\n"), metadata: { [DROPPED_DIGEST_METADATA_KEY]: true } };
}

/**
 * The conversation part of a digest, or undefined when the dropped messages hold none of the user's: what they held
 * (the first line, to follow "It" or "That part"), the first line of each of the user's messages (past
 * MAX_USER_LINES, the oldest and the newest, with a count of the rest), and what to do about the rest.
 */
function conversationLines(dropped: readonly Message[]): string[] | undefined {
  const said = dropped.filter(isUserTurn).map((message) => clip(firstTextLine(message.content), MAX_USER_LINE_CHARS));
  if (said.length === 0) return undefined;
  const held =
    said.length < dropped.length
      ? `held ${plural(dropped.length, "message")}, ${said.length} of them from the user.`
      : said.length === 1
        ? "held 1 message, from the user."
        : `held ${said.length} messages, all from the user.`;
  const half = MAX_USER_LINES / 2;
  const listed =
    said.length <= MAX_USER_LINES
      ? said.map((line) => `- ${line}`)
      : [...said.slice(0, half).map((line) => `- ${line}`), `- (${said.length - MAX_USER_LINES} more, not listed)`, ...said.slice(-half).map((line) => `- ${line}`)];
  return [
    `${held} ${said.length === 1 ? "The user's message, by its first line:" : "The user's messages, by their first lines, oldest first:"}`,
    ...listed,
    "If you need something from that part that is not shown here, ask the user for it rather than guess."
  ];
}

interface Call {
  readonly name: string;
  readonly args: JsonObject;
  readonly outcome: string;
}

/** The dropped tool calls, oldest first. */
function callsOf(dropped: readonly Message[]): Call[] {
  const calls: Call[] = [];
  for (const [index, message] of dropped.entries()) {
    if (message.role !== "assistant") continue;
    const results = turnResults(dropped, index);
    for (const call of message.toolCalls ?? []) {
      const result = results.get(call.id)?.shift();
      // A call an approver edited ran with the approver's arguments, not the model's.
      calls.push({ name: call.name, args: (result?.ranWith ?? call.arguments ?? {}) as JsonObject, outcome: result?.outcome ?? "no result recorded" });
    }
  }
  return calls;
}

/** The actions these calls were. `others`: each call's arguments beside its main one, as text. */
function actionsOf(calls: readonly Call[], others: readonly string[]): Action[] {
  const actions: Action[] = [];
  for (const [i, { name, args, outcome }] of calls.entries()) {
    const subject = subjectOf(args, others[i]!);
    const lines = lineRange(args);
    const previous = actions[actions.length - 1];
    // Paging through one file is one action, not ten.
    if (previous !== undefined && previous.tool === name && previous.subject === subject && lines !== undefined && previous.lines !== undefined && outcome === previous.outcome) {
      actions[actions.length - 1] = { ...previous, lines: [Math.min(previous.lines[0], lines[0]), Math.max(previous.lines[1], lines[1])] };
      continue;
    }
    actions.push({ tool: name, subject, outcome, ...(lines !== undefined ? { lines } : {}) });
  }
  return actions;
}

/** The files these calls wrote or edited. */
function filesWritten(calls: readonly Call[]): string[] {
  const written = new Set<string>();
  for (const { name, args, outcome } of calls) {
    const path = firstString(args, PATH_KEYS);
    // A write that failed or was refused did not change the file.
    if (path !== undefined && WRITE_TOOLS.has(name) && !/^(error|refused)\b/.test(outcome)) written.add(oneLine(path));
  }
  return [...written];
}

/** The action part of a digest. Its first line follows the digest's header sentence. */
function actionLines(actions: readonly Action[], calls: readonly Call[]): string[] {
  if (actions.length === 0) return [];
  const written = filesWritten(calls);
  const listed = listedActions(actions);
  const omitted = actions.length - listed.length;
  return [
    "These are the actions you took in it, oldest first:",
    ...(omitted > 0 ? [`(${omitted} other actions not listed)`] : []),
    ...listed.map((n) => `${n + 1}. ${actionLine(actions[n]!)}`),
    ...(written.length > 0
      ? [
          `Files you wrote or edited in that part: ${written.slice(0, MAX_WRITTEN_FILES).join(", ")}${written.length > MAX_WRITTEN_FILES ? ` (and ${written.length - MAX_WRITTEN_FILES} more)` : ""}.`,
          "Those files are on disk as you left them; read one again only if you need a detail from it."
        ]
      : [])
  ];
}

/**
 * The positions of the actions a digest lists, in order. Past MAX_ACTION_LINES, a write, command or failure counts
 * once per call (its tool, argument and lines, whatever the outcome), at the call's newest occurrence, and these are
 * always listed:
 * - the oldest writes, and the oldest commands or failures, ranked by where each call first wrote, ran or failed: the
 *   record that the deliverable was written and checked. A validation re-run later keeps that slot and shows its
 *   newest result, a pass after a failure or a failure after a pass; a failed read that later succeeded no longer
 *   holds one, since its newest result is a plain read;
 * - the newest plain reads (calls to a tool in READ_TOOLS that returned "ok"), so the digest still says what was read.
 * The other writes, commands and failures fill the rest newest first, then plain reads and the older occurrences of a
 * call. Picked by age alone, or newest first among writes, commands and failures, the record was gone once 40 newer
 * lines followed it, and shell reads count among those: every `bash` result reads "exit N".
 */
function listedActions(actions: readonly Action[]): number[] {
  if (actions.length <= MAX_ACTION_LINES) return actions.map((_, i) => i);
  const isRead = (action: Action) => READ_TOOLS.has(action.tool) && action.outcome === "ok";
  // Each call that wrote, ran or failed, in the order it first did, at the position of its newest occurrence from then
  // on, whatever the outcome there (a Map keeps its keys in insertion order; `set` on a key it holds changes only the
  // value). Keyed by the line, outcome included, a re-run whose outcome changed was a line of its own, ranked by its own
  // first run, so a slot could keep a stale pass while the newer failure went unlisted.
  const newest = new Map<string, number>();
  for (const [i, action] of actions.entries()) {
    const call = callOf(action);
    if (!isRead(action) || newest.has(call)) newest.set(call, i);
  }
  const lines = [...newest.values()].filter((i) => !isRead(actions[i]!));
  const listed = new Set([
    ...lines.filter((i) => WRITE_TOOLS.has(actions[i]!.tool)).slice(0, OLDEST_WRITE_LINES),
    ...lines.filter((i) => !WRITE_TOOLS.has(actions[i]!.tool)).slice(0, OLDEST_COMMAND_LINES),
    ...actions.flatMap((action, i) => (isRead(action) ? [i] : [])).slice(-NEWEST_READ_LINES)
  ]);
  const newestFirst = [...lines.sort((a, b) => b - a), ...actions.map((_, n) => actions.length - 1 - n)];
  for (const i of newestFirst) {
    if (listed.size >= MAX_ACTION_LINES) break;
    listed.add(i);
  }
  return [...listed].sort((a, b) => a - b);
}

/** An action's line in the digest, without its number. */
function actionLine(a: Action): string {
  return `${callOf(a)} → ${a.outcome}`;
}

/** What an action called: its line without the outcome, so running a command again is the same call. */
function callOf(a: Action): string {
  return `${a.tool}${a.subject.length > 0 ? ` ${a.subject}` : ""}${a.lines !== undefined ? ` (lines ${a.lines[0]}-${a.lines[1]})` : ""}`;
}

/**
 * One tool call as the digest lists it, such as `read output/memo.md (lines 1-200) → ok`, from the call and the
 * content of its result (undefined when none is recorded). The context-overflow guard words its receipts with it.
 */
export function describeToolAction(call: ToolCall, result: Message["content"] | undefined): string {
  const recorded = result !== undefined ? recordedResult(result, call.name) : undefined;
  // As in the digest: a call an approver edited ran with the approver's arguments, not the model's.
  const args = (recorded?.ranWith ?? call.arguments ?? {}) as JsonObject;
  const lines = lineRange(args);
  return actionLine({
    tool: call.name,
    subject: subjectOf(args, argumentTexts([{ name: call.name, args: otherArguments(call.name, args) }])[0]!),
    outcome: recorded?.outcome ?? "no result recorded",
    ...(lines !== undefined ? { lines } : {})
  });
}

/**
 * The call the tool result at `index` answers: the call with its id in the nearest assistant message before it that
 * made one, the second such call for the second result with that id, and so on. Ids are not unique: a route that omits
 * them gets `tool_0` for every turn's first call, and a non-streamed reply can repeat one within a turn.
 */
export function answeredCall(messages: readonly Message[], index: number): ToolCall | undefined {
  const id = messages[index]?.toolCallId;
  if (id === undefined) return undefined;
  let earlier = 0;
  for (let i = index - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role === "tool" && message.toolCallId === id) earlier += 1;
    const calls = message.role === "assistant" ? (message.toolCalls ?? []).filter((call) => call.id === id) : [];
    if (calls.length > 0) return calls[Math.min(earlier, calls.length - 1)];
  }
  return undefined;
}

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

/** What a call was about: its main argument, and the others as {@link otherArguments} has them. */
function subjectOf(args: JsonObject, others: string): string {
  const main = mainArgument(args).text;
  return others === "" ? main : `${main}${main === "" ? "" : " "}(${others})`;
}

/**
 * The arguments beside the main one, for a call that is not a read, a file or a command. They tell its steps apart:
 * mails with one subject to different people are different steps.
 */
function otherArguments(tool: string, args: JsonObject): JsonObject {
  if (READ_TOOLS.has(tool) || WRITE_TOOLS.has(tool) || typeof args.command === "string" || lineRange(args) !== undefined) return NO_ARGUMENTS;
  const main = mainArgument(args).keys;
  if (main.length === 0) return args;
  // The same object for the same call: what argumentTexts knows of it is kept from one turn to the next.
  const others = otherArgumentsOf.get(args) ?? Object.fromEntries(Object.entries(args).filter(([key]) => !main.includes(key)));
  otherArgumentsOf.set(args, others);
  return others;
}
const NO_ARGUMENTS: JsonObject = {};
const otherArgumentsOf = new WeakMap<JsonObject, JsonObject>();

function mainArgument(args: JsonObject): { readonly text: string; readonly keys: readonly string[] } {
  const given = (keys: readonly string[]) => keys.find((key) => typeof args[key] === "string" && (args[key] as string).length > 0);
  const methodRaw = typeof args.method === "string" ? args.method.trim().toUpperCase() : undefined;
  if (methodRaw !== undefined && HTTP_METHODS.has(methodRaw)) {
    const target = given(["url", "endpoint", "uri", "path"]);
    if (target !== undefined) return { text: `${methodRaw} ${clip(oneLine(args[target] as string))}`, keys: ["method", target] };
  }
  const path = given(PATH_KEYS);
  if (path !== undefined) return { text: clip(oneLine(args[path] as string)), keys: [path] };
  if (typeof args.command === "string") return { text: `\`${clip(args.command.replace(/\s+/g, " ").trim())}\``, keys: ["command"] };
  const named = given(["name", "pattern", "query", "url", "endpoint", "uri", "action"]);
  return named === undefined ? { text: "", keys: [] } : { text: clip(oneLine(args[named] as string)), keys: [named] };
}

function lineRange(args: JsonObject): readonly [number, number] | undefined {
  const offset = typeof args.offset === "number" && Number.isFinite(args.offset) ? args.offset : undefined;
  const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
  if (offset === undefined && limit === undefined) return undefined;
  const first = Math.max(1, Math.floor(offset ?? 1));
  return [first, first + Math.max(1, Math.floor(limit ?? 1)) - 1];
}

function firstString(args: JsonObject, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

const LINE_BREAKS = /[\r\n\u0085\u2028\u2029]+/g;

/** On one line: nothing a call holds may write a line of its own in the digest. */
const oneLine = (text: string): string => regExpReplace(text, LINE_BREAKS, " ");

function clip(text: string, max = MAX_ARG_CHARS): string {
  return text.length <= max ? text : `${textStart(text, max - 1)}…`;
}

/** A message's text as the model reads it, with each non-text part named by its type (`[image]`). */
function textOf(content: Message["content"]): string {
  return typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join(" ");
}

/** The first line of a message that holds any text, trimmed; "(no text)" when it holds none. */
function firstTextLine(content: Message["content"]): string {
  return textOf(content).replace(/^<recalled-memory>\n[\s\S]*?\n<\/recalled-memory>/u, "").split("\n").map((line) => line.trim()).find((line) => line.length > 0) ?? "(no text)";
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
import { textStart } from "./society-text-cut.js";
