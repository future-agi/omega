/**
 * What a chat did for its earlier messages. The conversation keeps the answer of a turn and not its steps, so "write to every
 * customer" after "write to the first twelve" wrote to those twelve again. The steps that may have done something hang on the row
 * of the answer, short and masked. No provider sees them there: the runtime makes one list of all of them for a request
 * (core/context-dropped-digest.ts) and takes them off. A turn that only read leaves nothing.
 */
import {
  endOfStep,
  exitCodeOfStep,
  type JsonObject,
  type JsonValue,
  type Message,
  reservedBuiltInToolNameReason,
  screenToolResultSecrets,
} from "@omega/core";
import { heldSecretValuesNow, stringifyRedacted } from "../connect/known-secret-values.js";
import { endOfLine } from "../exit-code-of-line.js";
import { ownField, regExpTest } from "../own-fields.js";
import { saidBy } from "./command-said.js";
import { DID_BEFORE, omegaWrote } from "./request-lines.js";

/** Core reads this key (context-dropped-digest.ts); finished-steps.test.ts holds the two spellings together. */
export const FINISHED_STEPS_METADATA_KEY = "omegaFinishedSteps";
const FINISHED_STEPS_PROTOCOL = "omega-chat-finished-steps/v1";

export interface FinishedSteps {
  /** Each call in an assistant row, and behind it how it ended. A step that was not done is not here. */
  readonly rows: readonly Message[];
  /** How many older ones are not kept, by tool. */
  readonly older?: Readonly<Record<string, number>>;
  /** Where the model was that took them (words-of-chats.ts). */
  readonly ranAt?: string;
}

/**
 * Nothing of these goes out twice like a letter. Files that were written stand on the disk, a command says for itself what it found,
 * a page is read again, a tab is there or not, and work in the background can be looked at. What is remembered comes from the
 * memory, and what was forgotten is not told again.
 */
const SEEN_ELSEWHERE = new Set([
  ...["bash", "shell", "shell_kill", "shell_input", "terminal_exec"],
  ...["write", "edit", "file_write", "edit_file", "file_edit", "multi_edit", "apply_patch"],
  ...["file_move", "file_delete", "todo_write", "update_plan", "remember", "forget"],
  ...["web_fetch", "web_fetch_many", "browser_navigate", "browser_activate_tab"],
  ...["browser_close_tab", "browser_read_record", "browser_wait_for_download"],
  ...["continue_background_task", "request_background_merge", "continue_task_tree"],
  ...["drive_task_tree", "advance_task_tree", "run_task_tree_society", "run_task_tree_direct"],
  ...["run_task_tree_elastic", "submit_candidate_resolution"],
  "submit_unresolved_candidate_resolution",
]);

/**
 * Of an answer only how the step ended is kept, judged on the whole of it: cut anywhere, a long failure can read as done. Core reads
 * these two back as what they say.
 */
const DONE = '{"ok":true}';
const NOT_KNOWN = '{"ok":false,"error":"Nobody knows how far it came."}';

const MOST_ARGUMENT_CHARS = 200;
const MOST_STEP_CHARS = 600;
/** For all turns of a chat together: the newest are kept, the older ones counted. */
const MOST_CHAT_CHARS = 40_000;
const MOST_TOOLS_COUNTED = 20;
/** What the list of core takes of a request at most, in characters, with the line above it. */
export const ROOM_OF_FINISHED_STEPS = 2_600;

/** Which tools only read, as their own annotations say. */
export const onlyReadsOf =
  (tools: {
    get(name: string): { readonly annotations?: { readonly readOnly?: boolean } } | undefined;
  }) =>
  (name: string): boolean => {
    const tool = tools.get(name);
    const annotations = tool === undefined ? undefined : ownField(tool, "annotations");
    return annotations !== undefined && ownField(annotations, "readOnly") === true;
  };

/** The steps of a turn that may have done something. Undefined when there is none: then the chat grows by nothing. */
export function finishedStepsOf(
  rows: readonly Message[],
  onlyReads: (tool: string) => boolean,
  ranAt?: string,
): FinishedSteps | undefined {
  const held = heldNow();
  const kept: Message[] = [];
  const counted = new Map<string, number>();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.role !== "assistant") continue;
    const calls = (row.toolCalls ?? []).filter(
      ({ name }) => !SEEN_ELSEWHERE.has(name) && !onlyReads(name),
    );
    for (const call of calls) {
      const answer = answerOf(rows, index, call.id);
      const end = answer === undefined ? "none" : endOfStep(answer);
      if (end === "none" || goesOnBeside(call.name, answer)) continue;
      if (held === undefined) {
        counted.set(call.name, (counted.get(call.name) ?? 0) + 1);
        continue;
      }
      const id = `f${kept.length / 2}`; // the ids of a provider can be long, and the same in every turn
      kept.push(
        {
          role: "assistant",
          content: "",
          toolCalls: [
            { id, name: call.name, arguments: shortArguments(masked(call.arguments ?? {}, held)) },
          ],
        },
        {
          role: "tool",
          name: call.name,
          toolCallId: id,
          content: end === "done" ? DONE : NOT_KNOWN,
        },
      );
    }
  }
  if (kept.length + counted.size === 0) return undefined;
  return newestOf(
    {
      rows: kept,
      ...(counted.size === 0
        ? {}
        : { older: Object.fromEntries([...counted].slice(-MOST_TOOLS_COUNTED)) }),
      ...(ranAt === undefined ? {} : { ranAt }),
    },
    MOST_CHAT_CHARS,
  );
}

/** A swarm that goes on beside the chat (swarm-beside.ts): it was started, and is no step that is done. */
function goesOnBeside(tool: string, answer: string | undefined): boolean {
  const said =
    tool !== "delegate_to_society" || answer === undefined ? undefined : fieldsIn(answer);
  return said !== undefined && ownField(said, "started") === true;
}

/** The keys that this process holds. Undefined once one of them was refused: what cannot be masked for certain is only counted then. */
function heldNow(): readonly string[] | undefined {
  try {
    return heldSecretValuesNow();
  } catch {
    return undefined;
  }
}

function answerOf(rows: readonly Message[], at: number, id: string): string | undefined {
  for (let index = at + 1; index < rows.length && rows[index]!.role === "tool"; index += 1) {
    const { toolCallId, content } = rows[index]!;
    if (toolCallId === id) return typeof content === "string" ? content : JSON.stringify(content);
  }
  return undefined;
}

/** Core's rule; it goes by the whole answer. */
export { endOfStep };

type Fields = Readonly<Record<string, unknown>>;

/** The object an answer is, or holds as JSON. */
function fieldsIn(content: string): Fields | undefined {
  if (!regExpTest(/^\s*\{[^]*\}\s*$/, content)) return undefined;
  try {
    return JSON.parse(content) as Fields;
  } catch {
    return undefined;
  }
}

/** Masked whole before any cut: a secret without its start is not recognised any more. */
const masked = <Value>(value: Value, held: readonly string[]): Value =>
  JSON.parse(
    stringifyRedacted(screenToolResultSecrets(value as unknown as JsonValue).value, held),
  ) as Value;

/** Both ends of a long text: two letters often differ only at the end. */
const ends = (text: string, most: number): string =>
  text.length <= most
    ? text
    : `${whole(text.slice(0, Math.ceil((most * 2) / 3)))}…${whole(text.slice(-Math.floor(most / 3)))}`;
const whole = (piece: string): string => piece.replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/gu, "");

function shortArguments(given: JsonObject): JsonObject {
  const short: JsonObject = {};
  let left = MOST_STEP_CHARS;
  for (const [key, value] of Object.entries(given)) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (text === undefined || left <= key.length) continue;
    const most = Math.min(MOST_ARGUMENT_CHARS, left - key.length);
    // What is not a text and too long is kept as a text: cut JSON is no value.
    short[key] = typeof value === "string" || text.length > most ? ends(text, most) : value;
    left -= key.length + Math.min(text.length, most);
  }
  return short;
}

export const withFinishedSteps = (row: Message, steps: FinishedSteps | undefined): Message =>
  steps === undefined
    ? row
    : didAsWell(row, {
        ...row,
        metadata: { ...row.metadata, [FINISHED_STEPS_METADATA_KEY]: steps as unknown as JsonValue },
      });

export function finishedStepsIn(row: Message): FinishedSteps | undefined {
  return row.metadata === undefined
    ? undefined
    : (ownField(row.metadata, FINISHED_STEPS_METADATA_KEY) as FinishedSteps | undefined);
}

export function withoutFinishedSteps(row: Message): Message {
  if (finishedStepsIn(row) === undefined) return row;
  const { [FINISHED_STEPS_METADATA_KEY]: _, ...rest } = row.metadata!;
  const { metadata: __, ...plain } = row;
  return Object.keys(rest).length === 0 ? plain : { ...plain, metadata: rest };
}

/** After `/forget`: texts are short here, so nobody can tell which step holds the forgotten fact. How many there were holds none. */
export function onlyCounted(row: Message): Message {
  const steps = finishedStepsIn(row);
  return steps === undefined ? row : withFinishedSteps(row, newestOf(steps, 0));
}

/** Each call with its answer. */
const pairsOf = (rows: readonly Message[]): (readonly Message[])[] =>
  Array.from({ length: Math.floor(rows.length / 2) }, (_, index) =>
    rows.slice(2 * index, 2 * index + 2),
  );

/** The newest steps within `most` characters; of the others only how many they were, by tool. */
function newestOf(steps: FinishedSteps, most: number): FinishedSteps {
  const pairs = pairsOf(steps.rows);
  let first = pairs.length;
  let taken = 0;
  while (first > 0) {
    taken += JSON.stringify(pairs[first - 1]).length;
    if (taken > most) break;
    first -= 1;
  }
  if (first === 0) return steps;
  const older = new Map(Object.entries(steps.older ?? {}));
  for (const [call] of pairs.slice(0, first)) {
    const { name } = call!.toolCalls![0]!;
    older.set(name, (older.get(name) ?? 0) + 1);
  }
  return {
    ...steps,
    rows: pairs.slice(first).flat(),
    older: Object.fromEntries([...older].slice(-MOST_TOOLS_COUNTED)),
  };
}

/**
 * The steps of these rows as one, for the row that takes their place (`/compact`). Taken in two places, they may go only where both
 * may go, and a row has one place: of the others only how many they were goes along, which holds nobody's words.
 */
export function joinedSteps(
  rows: readonly Message[],
  most = MOST_CHAT_CHARS,
): FinishedSteps | undefined {
  const all = rows.flatMap((row) => finishedStepsIn(row) ?? []);
  const place = all.at(-1)?.ranAt;
  const here = all.filter(({ ranAt }) => ranAt === place);
  const older = new Map<string, number>();
  for (const steps of all)
    for (const [name, times] of Object.entries(
      (steps.ranAt === place ? steps : newestOf(steps, 0)).older ?? {},
    ))
      older.set(name, (older.get(name) ?? 0) + times);
  return all.length === 0
    ? undefined
    : newestOf(
        {
          rows: here
            .flatMap(({ rows: kept }) => pairsOf(kept))
            .flatMap(([call, answer], index) => [
              { ...call!, toolCalls: [{ ...call!.toolCalls![0]!, id: `f${index}` }] },
              { ...answer!, toolCallId: `f${index}` },
            ]),
          ...(older.size === 0 ? {} : { older: Object.fromEntries(older) }),
          ...(place === undefined ? {} : { ranAt: place }),
        },
        most,
      );
}

/** Keeps the steps of a whole chat within their room: the newest rows first. */
export function keepWithinChat(history: Message[], most = MOST_CHAT_CHARS): void {
  let left = most;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const steps = finishedStepsIn(history[index]!);
    if (steps === undefined || steps.rows.length === 0) continue;
    const fitting = newestOf(steps, Math.max(0, left));
    if (fitting !== steps) history[index] = withFinishedSteps(history[index]!, fitting);
    left -= pairsOf(fitting.rows).reduce((sum, pair) => sum + JSON.stringify(pair).length, 0);
  }
}

/** As a saved chat keeps them. */
export const savedFinishedSteps = (row: Message): JsonObject | undefined => {
  const steps = finishedStepsIn(row);
  return steps === undefined
    ? undefined
    : ({ protocol: FINISHED_STEPS_PROTOCOL, ...steps } as unknown as JsonObject);
};

/** Reads them back. A file of the project can be written by others: only calls and answers in pairs are taken, and counts that are numbers. */
export function restoredFinishedSteps(
  value: unknown,
  readRows: (rows: unknown) => Message[] | undefined,
): FinishedSteps | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const field = (name: string): unknown => ownField(value as Record<string, unknown>, name);
  if (field("protocol") !== FINISHED_STEPS_PROTOCOL) return undefined;
  const rows = readRows(field("rows"));
  if (
    rows === undefined ||
    rows.some(({ role }, index) => role !== (index % 2 === 0 ? "assistant" : "tool")) ||
    JSON.stringify(rows).length > 2 * MOST_CHAT_CHARS
  )
    return undefined;
  const [older, ranAt] = [field("older"), field("ranAt")];
  const counted =
    older === null || typeof older !== "object" || Array.isArray(older)
      ? []
      : Object.entries(older)
          .filter(([, times]) => Number.isSafeInteger(times) && (times as number) > 0)
          .slice(-MOST_TOOLS_COUNTED);
  return {
    rows,
    ...(counted.length === 0
      ? {}
      : { older: Object.fromEntries(counted) as Record<string, number> }),
    ...(typeof ranAt === "string" ? { ranAt } : {}),
  };
}

/*
 * What was done at all. The conversation has the answer "I ran it, the test passes" and no trace of the call, and a model that is told to
 * claim nothing without evidence took its own true report back. So the next requests say which tools ran for the messages before, on
 * which files and with which command, and how that ended. It stands with the row of the answer in the saved chat, so a chat that is
 * opened again has it too. No result and nothing that was written is in it.
 */

/** One kind of step of a message: the same tool with the same end. */
interface Did {
  readonly tool: string;
  readonly end: string;
  readonly times: number;
  /** The newest files, or what the newest commands were to do. Short and masked. */
  readonly about: readonly string[];
  /** So many others are not named. */
  readonly others: number;
}

/** What was done for one message, the newest last, and how many older kinds of steps are not kept. */
interface DoneFor {
  readonly steps: readonly Did[];
  readonly older: number;
}

/** So many messages and so many tools of one message are told, the newest ones. */
const MOST_TOLD = 10;
const MOST_TOOLS_TOLD = 8;
const MOST_NAMES_TOLD = 3;
const MOST_NAME_CHARS = 80;
/** A summary stands for many messages. */
const MOST_MESSAGES_KEPT = 200;
/** They look for a tool or keep the model's own list: nothing that a person was told of. */
const NOT_TOLD = new Set(["tool_search", "todo_write", "update_plan"]);
/** What one of them could not write, another one can have written. */
const WRITES = new Set([
  ...["write", "edit", "file_write", "edit_file", "file_edit", "multi_edit", "apply_patch"],
]);
/** Omega's own tools, beside the reserved names: their answer says whether it was done. */
const OWN = new Set([
  ...WRITES,
  ...["file_read", "read_file", "file_list", "file_move", "view_image", "extract_pdf"],
  ...["extract_spreadsheet", "file_search", "find_files", "grep", "workspace_search"],
  ...["workspace_snapshot", "shell_output", "shell_kill", "shell_input", "code_interpreter"],
  ...["create_visualization"],
  ...["web_search", "wide_research", "recall", "remember", "forget", "session_search"],
  ...["schedule_task", "search_connectors", "forge_tool", "improve_tool"],
  ...["start_background_task", "inspect_background_tasks", "continue_background_task"],
  ...["request_background_merge", "plan_task_tree", "inspect_task_tree", "task_tree_receipts"],
  ...["submit_candidate_resolution", "submit_unresolved_candidate_resolution"],
  ...["component_status", "framework_status", "harness_status", "memory_status"],
  ...["organism_status", "realtime_status", "safety_status", "society_status"],
  ...["tooling_status", "workflow_status", "steer_swarm", "add_swarm_agents"],
]);
const isOwn = (tool: string): boolean =>
  OWN.has(tool) || reservedBuiltInToolNameReason(tool) !== undefined;
/** Fields in which a service says that it did it. */
const SAYS_DONE = ["ok", "success", "sent", "delivered", "done", "created", "saved", "completed"];
/** Words of a service for what it only took in: `{"success":true,"status":"queued"}`. */
const NOT_YET =
  /^(?:accepted|draft|in[ _-]?progress|pending|processing|queued|running|scheduled)$/iu;
/** By the row of the answer, or of a summary, what was done for each message that it stands for. The saved chat has it as a field of the row. */
const didBy = new WeakMap<Message, readonly DoneFor[]>();
/** Beside-swarm IDs launched in an assistant row (from `delegate_to_society`'s `{ started: true, id }`). */
const startedSwarmIdsByRow = new WeakMap<Message, readonly string[]>();
const MAX_ENDED_SWARM_IDS = 512;
const endedSwarmIds = new Set<string>();
const SWARM_EVIDENCE_PREFIX = "- swarm_evidence ";

/** Mark a beside swarm as ended (completed, stopped, or closed) so its stale `started, not known how it ended` deed is cleared. */
export function markSwarmEnded(id: string): void {
  const trimmed = id.trim();
  if (trimmed === "") return;
  endedSwarmIds.delete(trimmed);
  endedSwarmIds.add(trimmed);
  if (endedSwarmIds.size > MAX_ENDED_SWARM_IDS) {
    const oldest = endedSwarmIds.values().next().value;
    if (oldest !== undefined) endedSwarmIds.delete(oldest);
  }
}

function startedSwarmIdOf(tool: string, answer: string | undefined): string | undefined {
  if (tool !== "delegate_to_society" || answer === undefined) return undefined;
  const said = fieldsIn(answer);
  if (said === undefined || ownField(said, "started") !== true) return undefined;
  const id = ownField(said, "id");
  return typeof id === "string" && id.trim() !== "" ? id.trim() : undefined;
}

function didAsWell(from: Message, to: Message): Message {
  const done = didBy.get(from);
  if (done !== undefined) didBy.set(to, done);
  const swarmIds = startedSwarmIdsByRow.get(from);
  if (swarmIds !== undefined) startedSwarmIdsByRow.set(to, swarmIds);
  return to;
}

const NOT_SEEN = "not known how it ended";
/** `npm run dev &`: the shell gives back 0 as soon as it runs. */
const STARTED = `started, ${NOT_SEEN}`;
/** A connector's tool gave an answer in its own words. Whether they mean that it was done, nobody can say here. */
const ANSWERED = "answered";
const OWN_REPEAT = "omega-runtime-tool-repeat-guard/v0";

/** `2>&1`, `> out.txt`: where a command writes, not what it does. */
const OUTPUT_GOES = /(?:\b\d|&)?>>?[ \t]*(?:&\d|[^\s;|&<>()]+)/gu;
const withoutOutput = (command: string): string => command.replace(OUTPUT_GOES, "").trim();

/** Whether the exit code of `line` speaks for all of it: one command, or each one ran only because the one in front went well. */
const speaksForAll = (line: string): boolean =>
  !regExpTest(/[;|\n`]|\$\(|(?<!&)&(?!&)|(?:^|\s)!\s/u, withoutOutput(line));

/** Whether the last command of `line` runs on behind the shell. */
const goesOn = (line: string): boolean => regExpTest(/(?<![&\\])&[\s)}"']*$/u, withoutOutput(line));

const isText = (value: unknown): value is string => typeof value === "string";

/** What the exit code of `command` says, in the words of the record. The words `ok` and `failed` are for what is known. */
function commandInWords(command: string, code: number, said: Fields | undefined): string {
  const [stdout, stderr] = ["stdout", "stderr"].map((name) =>
    said === undefined ? undefined : ownField(said, name),
  );
  const isKnown = isText(stdout) && isText(stderr);
  const end = endOfLine(command, code, isKnown ? saidBy(stdout, stderr) : undefined);
  if (end === "found nothing") return "ok (its last search found nothing)";
  if (end === "is different") return "ok (its last comparison found a difference)";
  return end === "is not so" || end === "well" ? "ok" : `ended with exit code ${code}`;
}

/** `line`: the command of the call with its words, undefined for another tool. */
function endInWords(
  tool: string,
  answer: string | undefined,
  line: string | undefined,
): string | undefined {
  if (answer === undefined) return NOT_SEEN;
  const said = fieldsIn(answer);
  const isRepeat = said !== undefined && ownField(said, "repeated") === true;
  if (isRepeat && ownField(said!, "protocol") === OWN_REPEAT) return undefined; // answered without making the call
  if (said !== undefined && ownField(said, "approval") === "rejected") {
    const refusedBy = ownField(said, "refusedBy");
    const reason = ownField(said, "reason");
    if (
      refusedBy === "operator" ||
      (refusedBy === undefined &&
        typeof reason === "string" &&
        regExpTest(/\b(?:the operator chose deny|the person said no to)\b/u, reason))
    ) {
      return DECLINED_BY_PERSON;
    }
    return "refused, not run";
  }
  const end = endOfStep(answer);
  if (line === undefined) {
    if (goesOnBeside(tool, answer)) return STARTED;
    if (end !== "done") return end === "none" ? "failed" : NOT_SEEN;
    if (isOwn(tool)) return "ok";
    const isYet = ["status", "state"].some((name) =>
      regExpTest(NOT_YET, String(said === undefined ? "" : ownField(said, name))),
    );
    const saysDone = said !== undefined && SAYS_DONE.some((name) => ownField(said, name) === true);
    return saysDone && !isYet ? "ok" : ANSWERED;
  }
  // What a command prints can read as anything: only its exit code says that it went well.
  const code = exitCodeOfStep(answer);
  if (code === undefined || (code === 0 && end === "none"))
    return end === "none" ? "failed" : NOT_SEEN;
  if (code === 0 && goesOn(line)) return STARTED;
  if (code !== 0) return commandInWords(line, code, said);
  // `npm test | tail` ends with 0 when the tests fail.
  return speaksForAll(line) ? "ok" : "ended with exit code 0";
}

const SHELLS = new Set(["bash", "shell", "terminal_exec"]);

/** The command of a call as one line, or undefined. Another tool can call its own kind of work `command`: there an exit code tells. */
function lineIn(
  tool: string,
  given: JsonObject | undefined,
  answer: string | undefined,
): string | undefined {
  const command = given === undefined ? undefined : ownField(given, "command");
  if (command === undefined) return undefined;
  if (!SHELLS.has(tool) && (answer === undefined || exitCodeOfStep(answer) === undefined))
    return undefined;
  const words = ownField(given!, "args");
  return [command, ...(Array.isArray(words) ? words : [])].map(String).join(" ");
}

/** What a call was about, to tell a second try from another call; undefined for a command, which can fail for any reason. */
function subjectOf(given: JsonObject | undefined, isCommand: boolean): string | undefined {
  if (given === undefined || isCommand) return undefined;
  const file = ownField(given, "path") ?? ownField(given, "file_path");
  return JSON.stringify(file ?? given);
}

/** Programs whose next word is a command of theirs. Behind any other one a word can be anything, also a password. */
const HAS_COMMANDS = new Set([
  ...["npm", "pnpm", "yarn", "pip", "poetry", "uv", "bundle", "cargo", "go", "dotnet", "mvn"],
  ...["gradle", "make", "git", "gh", "docker", "podman", "kubectl", "helm", "terraform", "brew"],
  ...["apt", "systemctl"],
]);
/** Programs whose next word is a file or a package, when it looks like one. */
const RUNS_A_FILE = new Set([
  ...["node", "deno", "bun", "npx", "tsc", "python", "python3", "pytest", "ruby"],
]);
const PLAIN_WORD = /^[A-Za-z0-9_][A-Za-z0-9_./:+-]{0,39}$/u;
const IS_PLACE_OR_PACKAGE = /[./-]|^(?:run|test|install)$/u;
/** In front of the program: a variable for it alone, a program that only starts the next one, or a word of the shell. */
const IN_FRONT = /^(?:[A-Za-z_]\w*=.*|sudo|env|time|nohup|if|elif|then|else|while|until|do)$/u;

/** Stands where something is not told. */
const LEFT_OUT = "…";
/** Not an `&` inside a word: behind it can be the rest of an address or of a value. */
const BETWEEN = /(&&|\|\||[;|\n]|&(?=\s|$))/u;
/** `NAME=value` alone. What stands in the value is told nowhere. */
const SETS_A_VALUE = /^[A-Za-z_]\w*\+?=/u;
/** How a program is written. In any other word a piece behind a slash can be a part of a value: `$env:NAME=ab/cd`. */
const PROGRAM_OR_ITS_PLACE = /^(?:[A-Za-z]:)?[\w./+~-]+$/u;
/** They do nothing that a name would help with. */
const SAYS_NOTHING = new Set(["", "cd", "fi", "done", "esac"]);

/** The program of one command, and the next word of those above; LEFT_OUT when it cannot be told, "" when there is nothing to tell. */
function programIn(part: string): string {
  const isTold = (word: string): boolean => regExpTest(PLAIN_WORD, word) && !word.includes("://");
  const all = part.trim().split(/\s+/u);
  let front = 0;
  while (front + 1 < all.length && regExpTest(IN_FRONT, all[front]!)) {
    if (regExpTest(/["'`$\\(]/u, all[front]!)) return LEFT_OUT;
    front += 1;
  }
  const words = all.slice(front);
  const [word = ""] = words;
  if (word === "" || regExpTest(SETS_A_VALUE, word)) return "";
  if (!regExpTest(PROGRAM_OR_ITS_PLACE, word)) return LEFT_OUT;
  const program = word.split("/").at(-1)!;
  if (SAYS_NOTHING.has(program)) return "";
  if (!isTold(program)) return LEFT_OUT;
  const isRun = words[1] === "run" && regExpTest(/^(?:npm|pnpm|yarn|bun)$/u, program);
  const next = HAS_COMMANDS.has(program)
    ? words.slice(1, isRun ? 3 : 2)
    : RUNS_A_FILE.has(program)
      ? words
          .slice(1, isRun ? 3 : 2)
          .filter((word) => isRun || regExpTest(IS_PLACE_OR_PACKAGE, word))
      : [];
  return [program, ...next.filter(isTold)].join(" ");
}

/**
 * What a command was to do: its programs, with the signs between them as they were, and `…` for what is not told. Nobody can say here
 * where a text in quotes ends, so a line with quotes, variables or brackets is told by its first program, and not at all when such a
 * text stands in front of that.
 */
export function commandInShort(command: string): string {
  const line = withoutOutput(command);
  if (regExpTest(/["'`$\\<>(){}]/u, line)) {
    const first = programIn(line);
    if (first === "" || first === LEFT_OUT) return "";
    return regExpTest(BETWEEN, line) ? `${first} ${LEFT_OUT}` : first;
  }
  const pieces = line.split(BETWEEN);
  const told: { readonly name: string; readonly sign: string }[] = [];
  let sign = "";
  for (let at = 0; at < pieces.length; at += 2) {
    // An `&` stays, also when nothing is told of what stands between it and the next command.
    if (at > 0 && sign !== "&") sign = pieces[at - 1]!;
    const name = programIn(pieces[at]!);
    if (name === "" || (name === LEFT_OUT && told.at(-1)?.name === LEFT_OUT)) continue;
    told.push({ name, sign });
    sign = "";
  }
  if (told.every(({ name }) => name === LEFT_OUT)) return "";
  // The last one is what the exit code is of.
  if (told.length > MOST_NAMES_TOLD)
    told.splice(MOST_NAMES_TOLD - 1, told.length - MOST_NAMES_TOLD, { name: LEFT_OUT, sign: "&&" });
  return told
    .map(({ name, sign }, at) => {
      if (at === 0) return name;
      return name === LEFT_OUT
        ? ` ${name}`
        : `${sign === ";" || sign === "\n" ? ";" : ` ${sign}`} ${name}`;
    })
    .join("")
    .concat(sign === "&" ? " &" : "");
}

/** In quotes, which the name itself cannot end: it can be somebody else's words. */
const nameOf = (file: string, held: readonly string[]): string =>
  `"${ends(masked(file, held).replace(/[\p{Cc}\p{Zl}\p{Zp}"`]+/gu, " "), MOST_NAME_CHARS - 4)}"`;

/**
 * How many agents of a team worked, and how many at the same time, as the program counted them (swarm-numbers.ts, writing-team.ts).
 * Asked about it in the next message, a model that was not told said the numbers of a setting.
 */
function teamInShort(answer: string | undefined): string {
  const said = answer === undefined ? undefined : fieldsIn(answer);
  for (const name of ["agents", "parts"]) {
    const counted = said === undefined ? undefined : ownField(said, name);
    if (counted === null || typeof counted !== "object") continue;
    const [worked, most] = ["worked", "mostAtTheSameTime"].map((field) =>
      ownField(counted as Fields, field),
    );
    if (isCount(worked) && isCount(most) && worked > 0)
      return `\`${worked} agent${worked === 1 ? "" : "s"} worked; at most ${most} at the same time\``;
  }
  return "";
}
const TEAM_IN_SHORT = /^`\d+ agents? worked; at most \d+ at the same time`$/u;

/** What a step was about in a few words, or "": the file, or what the command was to do. */
function aboutOf(
  given: JsonObject | undefined,
  held: readonly string[] | undefined,
  isCommand: boolean,
): string {
  if (given === undefined || held === undefined) return "";
  const command = isCommand ? ownField(given, "command") : undefined;
  const file = ownField(given, "path") ?? ownField(given, "file_path");
  if (typeof command === "string") {
    const short = commandInShort(masked(command, held)); // masked whole: of a cut key the rest would be told
    return short === "" ? "" : `\`${ends(short, MOST_NAME_CHARS - 4)}\``;
  }
  return typeof file === "string" && file.trim() !== "" ? nameOf(file, held) : "";
}

/**
 * `row`, with the tools that `steps` called and how each ended. A failed try is left out when the same was done well after it: the same
 * tool, or another one that writes, with the same file. A command that failed always stays.
 */
export function withWhatItDid(row: Message, steps: readonly Message[]): Message {
  const ended: {
    readonly tool: string;
    readonly end: string;
    readonly subject: string | undefined;
    readonly given: JsonObject | undefined;
    readonly isCommand: boolean;
    readonly team: string;
  }[] = [];
  const startedSwarmIds: string[] = [];
  steps.forEach((step, at) => {
    for (const { id, name, arguments: given } of step.role === "assistant"
      ? (step.toolCalls ?? [])
      : []) {
      if (NOT_TOLD.has(name)) continue;
      const answer = answerOf(steps, at, id);
      const line = lineIn(name, given, answer);
      const end = endInWords(name, answer, line);
      const isCommand = line !== undefined;
      const startedId = end === STARTED ? startedSwarmIdOf(name, answer) : undefined;
      if (startedId !== undefined && !startedSwarmIds.includes(startedId)) {
        startedSwarmIds.push(startedId);
      }
      if (end !== undefined)
        ended.push({
          tool: name,
          end,
          subject: subjectOf(given, isCommand),
          given,
          isCommand,
          team: name === "delegate_to_society" ? teamInShort(answer) : "",
        });
    }
  });
  if (ended.length === 0) return row;
  const isMadeGood = ({ tool, end, subject }: (typeof ended)[number], at: number): boolean =>
    end !== "ok" &&
    end !== DECLINED_BY_PERSON &&
    subject !== undefined &&
    ended
      .slice(at + 1)
      .some(
        (next) =>
          next.end === "ok" &&
          next.subject === subject &&
          (next.tool === tool || (WRITES.has(tool) && WRITES.has(next.tool))),
      );
  const held = heldNow();
  // The kind that came last stands last: "ok" behind "exit code 1" says that the second try went well.
  const kinds = new Map<string, { tool: string; end: string; times: number; names: string[] }>();
  for (const { tool, end, given, isCommand, team } of ended.filter(
    (one, at) => !isMadeGood(one, at),
  )) {
    const key = JSON.stringify([tool, end]);
    const kind = kinds.get(key) ?? { tool, end, times: 0, names: [] };
    const name = team || aboutOf(given, held, isCommand);
    kinds.delete(key);
    kinds.set(key, {
      ...kind,
      times: kind.times + 1,
      names: name === "" ? kind.names : [...kind.names.filter((known) => known !== name), name],
    });
  }
  const all = [...kinds.values()].map(
    ({ names, ...kind }): Did => ({
      ...kind,
      about: names.slice(-MOST_NAMES_TOLD),
      others: Math.max(0, names.length - MOST_NAMES_TOLD),
    }),
  );
  didBy.set(row, [keepMostTools(all)]);
  if (startedSwarmIds.length > 0) startedSwarmIdsByRow.set(row, startedSwarmIds);
  return row;
}

/** The row that takes the place of `rows` (`/compact`) has what they did. */
export function didInTheirPlace(row: Message, rows: readonly Message[]): Message {
  const done = rows.flatMap((one) => didBy.get(one) ?? []);
  if (done.length === 0) return row;
  const mergedSwarmIds = [...new Set(rows.flatMap((one) => startedSwarmIdsByRow.get(one) ?? []))];
  if (mergedSwarmIds.length > 0) startedSwarmIdsByRow.set(row, mergedSwarmIds);
  if (done.length <= MOST_MESSAGES_KEPT) {
    didBy.set(row, done);
    return row;
  }
  const olderDeclined = mergeDeclined(done.slice(0, done.length - MOST_MESSAGES_KEPT));
  didBy.set(row, [
    ...(olderDeclined === undefined ? [] : [olderDeclined]),
    ...done.slice(-MOST_MESSAGES_KEPT),
  ]);
  return row;
}

const TAKEN_BACK = { undo: "taken back by the person", redo: "put in again by the person" };

/**
 * `/undo` took changes of `files` back, or `/redo` brought them back: the newest message for which something was done says so. Whether
 * one does: then the chat is to be saved, because it can be closed now.
 */
export function noteTakenBack(
  history: readonly Message[],
  command: "undo" | "redo",
  files: readonly string[],
): boolean {
  const row = [...history].reverse().find((one) => didBy.has(one));
  const last = row === undefined ? undefined : didBy.get(row)!.at(-1);
  if (row === undefined || last === undefined || files.length === 0) return false;
  const held = heldNow();
  const names = held === undefined ? [] : files.map((file) => nameOf(file, held));
  const step: Did = {
    tool: `/${command}`,
    end: TAKEN_BACK[command],
    times: 1,
    about: names.slice(0, MOST_NAMES_TOLD),
    others: Math.max(0, names.length - MOST_NAMES_TOLD),
  };
  const kept = keepMostTools([...last.steps, step]);
  didBy.set(row, [
    ...didBy.get(row)!.slice(0, -1),
    { steps: kept.steps, older: last.older + kept.older },
  ]);
  return true;
}

/** After `/forget`: the name of a file, and a command, can hold the forgotten fact. That something was done, and how it ended, holds none. */
export function withoutNamesOfSteps(row: Message): Message {
  const done = didBy.get(row);
  if (done === undefined) return row;
  const plain = (did: Did): Did => ({ ...did, about: [], others: 0 });
  didBy.set(
    row,
    done.map((one) => ({ ...one, steps: one.steps.map(plain) })),
  );
  return row;
}

/** As a saved chat keeps it. */
export const savedWhatItDid = (row: Message): JsonValue | undefined =>
  didBy.get(row) as unknown as JsonValue | undefined;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isShortLine = (value: unknown, most: number): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= most &&
  !regExpTest(/[\p{Cc}\p{Zl}\p{Zp}]/u, value);
const TOOL_NAME = /^[\w./:-]{1,128}$/u;
const DECLINED_BY_PERSON = "declined by the person, not run";
const KNOWN_END =
  /^(?:ok(?: \(its last (?:search found nothing|comparison found a difference)\))?|answered|failed|(?:refused|declined by the person), not run|(?:started, )?not known how it ended|ended with exit code -?\d{1,10}|(?:taken back|put in again) by the person)$/u;
/** A name as `aboutOf` writes it: the name of a file in quotes, or programs. */
const KNOWN_NAME = /^(?:"[^"`]+"|`[\w./:+ ;|&…-]+`)$/u;
const listIn = (value: unknown, most: number): readonly unknown[] =>
  Array.isArray(value) ? value.slice(-most) : [];

/** Reads it back. A file of the project can be written by others: only what Omega can have written itself is taken. */
export function withSavedDeeds(row: Message, value: unknown): Message {
  const field = (from: unknown, name: string): unknown =>
    from !== null && typeof from === "object" && !Array.isArray(from)
      ? ownField(from as Record<string, unknown>, name)
      : undefined;
  const done = listIn(value, MOST_MESSAGES_KEPT).flatMap((one): DoneFor[] => {
    const steps = listIn(field(one, "steps"), MOST_TOOLS_TOLD).flatMap((did): Did[] => {
      const [tool, end, times] = [field(did, "tool"), field(did, "end"), field(did, "times")];
      const about = listIn(field(did, "about"), MOST_NAMES_TOLD);
      const others = field(did, "others");
      if (
        typeof tool !== "string" ||
        !regExpTest(TOOL_NAME, tool) ||
        typeof end !== "string" ||
        !regExpTest(KNOWN_END, end)
      )
        return [];
      if (!isCount(times) || times === 0 || !isCount(others)) return [];
      const names = about.filter(
        (name): name is string =>
          isShortLine(name, MOST_NAME_CHARS) && regExpTest(KNOWN_NAME, name),
      );
      return names.length === about.length ? [{ tool, end, times, about: names, others }] : [];
    });
    const older = field(one, "older");
    return steps.length === 0 ? [] : [{ steps, older: isCount(older) ? older : 0 }];
  });
  if (done.length > 0) didBy.set(row, done);
  return row;
}

function lineOf({ steps, older }: DoneFor): string {
  const told = steps.map(({ tool, end, times, about, others }) => {
    const what = `${about.length === 0 ? "" : ` ${about.join(", ")}`}${others > 0 ? ` and ${others} more` : ""}`;
    const isOften = times > Math.max(1, about.length + others);
    return `${tool}${what}: ${end}${isOften ? ` (${times} times)` : ""}`;
  });
  return `- ${told.join(", ")}${older > 0 ? `, and ${older} more` : ""}`;
}

function completedSwarmEvidenceInHistory(history: readonly Message[]): {
  readonly ids: ReadonlySet<string>;
  readonly lastIndex: number;
} {
  const ids = new Set<string>();
  let lastIndex = -1;
  for (let idx = 0; idx < history.length; idx += 1) {
    const content = history[idx]?.content;
    if (typeof content !== "string" || !content.includes(SWARM_EVIDENCE_PREFIX)) continue;
    for (const line of content.split("\n")) {
      if (!line.startsWith(SWARM_EVIDENCE_PREFIX)) continue;
      const parsed = fieldsIn(line.slice(SWARM_EVIDENCE_PREFIX.length).trim());
      if (parsed === undefined) continue;
      const status = ownField(parsed, "status");
      if (status !== "completed" && status !== "stopped" && status !== "closed") continue;
      lastIndex = idx;
      const id = ownField(parsed, "id");
      if (typeof id === "string" && id.trim() !== "") ids.add(id.trim());
    }
  }
  return { ids, lastIndex };
}

/** What a request says of the earlier messages of its chat, with an empty line behind it; "" when nothing was done for them. */
export function didBefore(history: readonly Message[]): string {
  const evidence = completedSwarmEvidenceInHistory(history);
  const done: DoneFor[] = [];
  for (let rowIdx = 0; rowIdx < history.length; rowIdx += 1) {
    const row = history[rowIdx]!;
    const entries = didBy.get(row);
    if (entries === undefined || entries.length === 0) continue;
    const rowSwarmIds = startedSwarmIdsByRow.get(row);
    const startedSwarmCleared =
      rowSwarmIds !== undefined && rowSwarmIds.length > 0
        ? rowSwarmIds.every((id) => endedSwarmIds.has(id) || evidence.ids.has(id))
        : evidence.lastIndex > rowIdx;
    for (const one of entries) {
      if (!startedSwarmCleared) {
        done.push(one);
        continue;
      }
      const keptSteps = one.steps.filter(
        (step) => !(step.tool === "delegate_to_society" && step.end === STARTED),
      );
      if (keptSteps.length > 0 || one.older > 0) {
        done.push(keptSteps.length === one.steps.length ? one : { ...one, steps: keptSteps });
      }
    }
  }
  if (done.length === 0) return "";
  const left = done.length - MOST_TOLD;
  // A name comes from outside: from the person, a repository or a mail. So a row with one is not marked as Omega's own words.
  const rowOf = (one: DoneFor): string =>
    one.steps.every(({ about }) => about.every((name) => regExpTest(TEAM_IN_SHORT, name)))
      ? omegaWrote(lineOf(one))
      : lineOf(one);
  const older = `- (tools ran for ${left} older message${left === 1 ? "" : "s"}, too)`;
  const olderDeclined = left > 0 ? mergeDeclined(done.slice(0, left)) : undefined;
  const rows = [
    DID_BEFORE,
    ...(left > 0 ? [omegaWrote(older)] : []),
    ...(olderDeclined === undefined ? [] : [rowOf(olderDeclined)]),
    ...done.slice(-MOST_TOLD).map(rowOf),
  ].join("\n");
  return `${rows}\n\n`;
}

/** Keeps up to `MOST_TOOLS_TOLD` steps in chronological order without evicting user permission denials. */
function keepMostTools(all: readonly Did[]): DoneFor {
  if (all.length <= MOST_TOOLS_TOLD) return { steps: [...all], older: 0 };
  const declinedIndexes: number[] = [];
  const otherIndexes: number[] = [];
  for (let index = 0; index < all.length; index += 1) {
    if (all[index]!.end === DECLINED_BY_PERSON) declinedIndexes.push(index);
    else otherIndexes.push(index);
  }
  const keptDeclined = declinedIndexes.slice(-MOST_TOOLS_TOLD);
  const remaining = MOST_TOOLS_TOLD - keptDeclined.length;
  const keptOther = remaining > 0 ? otherIndexes.slice(-remaining) : [];
  const chosen = [...keptDeclined, ...keptOther].sort((a, b) => a - b);
  return {
    steps: chosen.map((index) => all[index]!),
    older: all.length - chosen.length,
  };
}

/** Rolls user permission denials from pruned older turns into one compact marker so the model never claims they did not happen. */
function mergeDeclined(done: readonly DoneFor[]): DoneFor | undefined {
  const byTool = new Map<string, { tool: string; times: number; names: string[]; others: number }>();
  for (const one of done) {
    for (const step of one.steps) {
      if (step.end !== DECLINED_BY_PERSON) continue;
      const existing = byTool.get(step.tool) ?? { tool: step.tool, times: 0, names: [], others: 0 };
      const names = [...existing.names];
      let dropped = existing.others + step.others;
      for (const name of step.about) {
        const prev = names.indexOf(name);
        if (prev >= 0) names.splice(prev, 1);
        names.push(name);
      }
      if (names.length > MOST_NAMES_TOLD) {
        dropped += names.length - MOST_NAMES_TOLD;
        names.splice(0, names.length - MOST_NAMES_TOLD);
      }
      byTool.delete(step.tool);
      byTool.set(step.tool, {
        tool: step.tool,
        times: existing.times + step.times,
        names,
        others: dropped,
      });
    }
  }
  if (byTool.size === 0) return undefined;
  const steps: Did[] = [...byTool.values()].slice(-MOST_TOOLS_TOLD).map(({ tool, times, names, others }) => ({
    tool,
    end: DECLINED_BY_PERSON,
    times,
    about: names,
    others,
  }));
  return { steps, older: 0 };
}
