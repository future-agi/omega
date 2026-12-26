/**
 * What a chat did for its earlier messages. The conversation keeps the answer of a turn and not its steps, so "write to every
 * customer" after "write to the first twelve" wrote to those twelve again. The steps that may have done something hang on the row
 * of the answer, short and masked. No provider sees them there: the runtime makes one list of all of them for a request
 * (core/context-dropped-digest.ts) and takes them off. A turn that only read leaves nothing.
 */
import {
  type JsonObject,
  type JsonValue,
  type Message,
  screenToolResultSecrets,
} from "@omega/core";
import { heldSecretValuesNow, stringifyRedacted } from "../connect/known-secret-values.js";
import { ownField, regExpTest } from "../own-fields.js";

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
  ...["bash", "shell", "shell_kill", "terminal_exec"],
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
      if (end === "none") continue;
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

/*
 * How a step ended, by its whole answer: the rule by which core reads a stored one (context-dropped-digest.ts and
 * runtime-tool-guidance.ts there), which is no public name of it. finished-steps.test.ts holds the two together.
 */

/** Behind such an error nobody knows whether the call was done: it ran out of time, was cut off or lost its connection. */
const MAY_BE_DONE =
  /\btimed out\b|\bdue to timeout\b|\b(?:request|gateway|connection|socket) time-?out\b|\btimeout (?:of \S+ )?exceeded\b|\bsocket hang up\b|\b(?:ECONNRESET|EPIPE|ETIMEDOUT)\b|\bfetch failed\b|\boperation was aborted\b|\bnobody knows how far it came\b|(?:^|: )terminated$|\b(?:HTTP|status)(?: code)?:? 50[24]\b|^MCP (?:(?:HTTP |WebSocket )?request (?:was cancelled|failed(?! with status 4|:))|WebSocket connection |stdio (?:server|response|client closed))/i;
const NOT_REACHED = /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b/;
/** Reads like a failure, but may be about one ("Error report sent"), or words it as no rule knows. */
const MAY_HAVE_FAILED = /^\s*(?:(?:error|exception)\s+[a-z]|could(?: not|n.t)\b|can.t\b)/i;
const BEGINS_AS_ERROR =
  /^(?:error\b|exception\b|traceback\b|validation error\b|invalid (?:argument|input|parameter|request|payload|json)\b|bad request\b|not found\b|unauthorized\b|forbidden\b|http\s+[45]\d\d\b|status(?:\s+code)?[:\s]+[45]\d\d\b|failed to\b|cannot\b|unable to\b|tool (?:call )?failed\b)/i;

type Fields = Readonly<Record<string, unknown>>;
const isFields = (value: unknown): value is Fields =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";

/** An answer can hold an object that refuses to become a text: `{"toString":1}`. */
function asText(value: unknown): string {
  try {
    return String(value);
  } catch {
    return "";
  }
}

/** The object an answer is, or holds as JSON. */
function fieldsIn(content: unknown): Fields | undefined {
  if (isFields(content)) return content;
  if (!isText(content) || !regExpTest(/^\s*\{[^]*\}\s*$/, content)) return undefined;
  try {
    const parsed: unknown = JSON.parse(content);
    return isFields(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The text of a list of content parts, or of an MCP result that holds one. */
function textOfParts(content: unknown): string {
  const parts = isFields(content) ? ownField(content, "content") : content;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((part) => (isFields(part) ? ownField(part, "text") : undefined))
    .map((text) => (isText(text) ? text : ""))
    .join("\n");
}

function looksLikeError(content: unknown): boolean {
  const said = fieldsIn(content);
  if (said === undefined) return isText(content) && regExpTest(BEGINS_AS_ERROR, content.trim());
  const [exitCode, error] = [ownField(said, "exitCode"), ownField(said, "error")];
  return (
    ownField(said, "ok") === false ||
    ownField(said, "success") === false ||
    ownField(said, "isError") === true ||
    ownField(said, "timedOut") === true ||
    (typeof exitCode === "number" && exitCode !== 0) ||
    (isText(error) && error.trim() !== "") ||
    (isFields(error) && Object.keys(error).length > 0) ||
    statusesIn(said).some(
      (status) => Number.isInteger(status) && Number(status) >= 400 && Number(status) <= 599,
    )
  );
}
const statusesIn = (said: Fields): readonly unknown[] =>
  ["status", "statusCode", "status_code"].map((key) => ownField(said, key));

/** Whether an answer names a failure in a field that some services use for it. It may be of a part only: check first. */
function saysFailure(said: Fields): boolean {
  const [errors, exception] = [ownField(said, "errors"), ownField(said, "exception")];
  return (
    ["status", "state", "result", "outcome"].some((key) =>
      regExpTest(/^(?:error|failed|failure)$/i, asText(ownField(said, key))),
    ) ||
    (Array.isArray(errors) && errors.length > 0) ||
    (isFields(errors) && Object.keys(errors).length > 0) ||
    (isText(exception) && exception !== "")
  );
}

/** "none": it was not done. "unknown": nobody can know. A shortened answer can read otherwise, so whoever shortens one asks before. */
export function endOfStep(answer: Message["content"]): "done" | "unknown" | "none" {
  let content: unknown = answer;
  try {
    if (isText(answer)) content = JSON.parse(answer);
  } catch {
    // plain text
  }
  if (isFields(content) && ownField(content, "approval") === "edited")
    content = ownField(content, "result");
  // Refused, or a repeat that the runtime answered without making the call.
  if (
    isFields(content) &&
    (ownField(content, "approval") === "rejected" || ownField(content, "repeated") === true)
  )
    return "none";
  // An MCP result, and one with media, says how it ended in its text parts.
  const parts = textOfParts(content);
  const said: Fields = { ...fieldsIn(content), ...fieldsIn(parts) };
  if (ownField(said, "timedOut") === true) return "unknown";
  const told = ownField(said, "error");
  const answers = [content, parts].filter(isText).filter((text) => fieldsIn(text) === undefined);
  const errors = [isFields(told) ? ownField(told, "message") : told].filter(isText);
  const mayHaveFailed = answers.some((text) => regExpTest(MAY_HAVE_FAILED, text));
  if (!looksLikeError(content) && !looksLikeError(parts))
    return saysFailure(said) || mayHaveFailed ? "unknown" : "done";
  const isOpen =
    [...errors, ...answers].some(
      (text) => regExpTest(MAY_BE_DONE, text) && !regExpTest(NOT_REACHED, text),
    ) || statusesIn(said).some((status) => [502, 504].includes(Number(asText(status))));
  return isOpen || mayHaveFailed ? "unknown" : "none";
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
    : {
        ...row,
        metadata: { ...row.metadata, [FINISHED_STEPS_METADATA_KEY]: steps as unknown as JsonValue },
      };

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
