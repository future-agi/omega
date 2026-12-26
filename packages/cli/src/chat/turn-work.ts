/**
 * The steps of a turn that ended without an answer, as the model saw them: its calls and what they gave back. They hang on the
 * row that says how the turn ended, and the next request holds them in place of the list in that row, so who says "go on" goes
 * on and pays for no step twice. The turn that then ends with an answer takes them off again, unless it was a plain question:
 * what counted of them is in the answer, as with every other turn. An older version reads the row's text and saves the row
 * without them.
 */
import {
  type JsonObject,
  type JsonValue,
  type Message,
  screenToolResultSecrets,
  type ToolCall,
  type ToolResult,
} from "@omega/core";
import { heldSecretValuesNow, stringifyRedacted } from "../connect/known-secret-values.js";
import { cutForDisplay } from "../display-cut.js";
import { ownField, regExpTest } from "../own-fields.js";
import { isOpenElsewhere } from "./live-sessions.js";
import {
  endOfStep,
  finishedStepsIn,
  finishedStepsOf,
  keepWithinChat,
  onlyCounted,
  ROOM_OF_FINISHED_STEPS,
  withFinishedSteps,
} from "./finished-steps.js";
import { isQuestionOnlyUserInput } from "./question-only.js";
import { onlyNamesAndEnds, saysTurnEnded } from "./turn-work-done.js";

export const TURN_WORK_METADATA_KEY = "omegaTurnWork";
const TURN_WORK_PROTOCOL = "omega-chat-turn-work/v1";

export interface TurnWork {
  /** How many steps the turn had taken. */
  readonly steps: number;
  /** The row's text without the list of the steps. */
  readonly text: string;
  /** What the teams gave back, for a view that has not every step whole. */
  readonly teams?: string;
  /** Each call in an assistant row, and what it gave back behind it. */
  readonly rows: readonly Message[];
  /** Where the model was that took the steps (words-of-chats.ts). */
  readonly ranAt?: string;
  /** Of a turn that still ran when it was saved: the files with its older steps (running-steps.ts). */
  readonly files?: readonly string[];
  /** Set when they were read: the saved chat that names them, and what stands in it. */
  readonly fromFiles?: SavedPlace;
  /** Set when they left this conversation and not the saved chat: another window has it open, and the turn can still run there. */
  readonly leftThere?: SavedPlace;
}

/** A saved chat, and what stands in it of the turn. */
interface SavedPlace {
  readonly recordId: string;
  readonly sessionId?: string | undefined;
  readonly work: TurnWork;
}

export const STEPS_FILE_NAME = /^steps-\d{1,16}-[0-9a-f]{8}\.jsonl$/u;

/** The most steps that are kept of a turn: more of them than a request has room for, and a save costs the same however long it runs. */
const MOST_STEPS = 10_000;

/** Stands for the result of a call that the end of the turn cut off. */
const CUT_OFF =
  "The turn ended while this ran, so nobody knows how far it came: it may have done its work, or a part of it. Look first at what it did, and only then run it again if that is needed.";

/**
 * The rows of a turn: `committed` are the ones the runtime made for the model, `calls` and `results` what the chat itself saw. A
 * call that had not begun is left out, as if it had not been made.
 */
export function turnWorkRows(
  committed: readonly Message[],
  calls: readonly ToolCall[],
  results: readonly ToolResult[],
  notBegun: ReadonlySet<string> = new Set(),
): Message[] {
  if (calls.length > MOST_STEPS) {
    // Whole rows of the runtime go, and as many calls and results: each step before the newest ones has all three.
    let row = 0;
    let gone = 0;
    while (
      row < committed.length &&
      (gone < calls.length - MOST_STEPS || committed[row]!.role === "tool")
    ) {
      gone += committed[row]!.toolCalls?.length ?? 0;
      row += 1;
    }
    gone = Math.max(gone, calls.length - MOST_STEPS);
    return turnWorkRows(committed.slice(row), calls.slice(gone), results.slice(gone), notBegun);
  }
  const steps: Message[][] = [];
  // Some providers name the first call of every step alike, so each id has its steps and its results in a line.
  const stepsOf = new Map<string, Message[][]>();
  for (const row of committed) {
    if (row.role === "assistant") steps.push([]);
    const step = steps.at(-1);
    step?.push(plainRow(row));
    for (const { id } of row.toolCalls ?? []) if (step !== undefined) inLine(stepsOf, id, step);
  }
  const given = new Map<string, ToolResult[]>();
  for (const result of results) inLine(given, result.id, result);
  // In the order in which the calls were made: a check of the answer runs behind the first pass, with rows of its own.
  const inOrder = new Set<Message[]>();
  for (const call of calls) {
    const result = given.get(call.id)?.shift();
    const known = stepsOf.get(call.id)?.shift();
    if (known !== undefined) inOrder.add(known);
    else if (!notBegun.has(call.id)) inOrder.add(uncommitted(call, result));
  }
  for (const step of steps) inOrder.add(step);
  return [...inOrder].flat();
}

function inLine<Value>(lines: Map<string, Value[]>, id: string, value: Value): void {
  const line = lines.get(id);
  if (line === undefined) lines.set(id, [value]);
  else line.push(value);
}

function uncommitted(call: ToolCall, result: ToolResult | undefined): Message[] {
  const content =
    result === undefined ? JSON.stringify({ ok: false, error: CUT_OFF }) : textOfResult(result);
  return [
    { role: "assistant", content: "", toolCalls: [call] },
    { role: "tool", name: call.name, toolCallId: call.id, content },
  ];
}

/**
 * What the runtime keeps for itself with a row stays behind: another run, and another provider, would read it wrongly. So does
 * what the model wrote beside its calls: the conversation has it as the person saw it, and what was taken back stays away.
 */
const plainRow = once((row: Message): Message => {
  const { role, content, name, toolCalls, toolCallId } = row;
  const plain: Message = {
    role,
    content: role === "assistant" ? "" : content,
    ...(name === undefined ? {} : { name }),
    ...(toolCalls === undefined ? {} : { toolCalls }),
    ...(toolCallId === undefined ? {} : { toolCallId }),
  };
  ofRuntime.add(plain);
  return plain;
});
const ofRuntime = new WeakSet<Message>();
/** Whether the runtime made the row for the model, so that it stays as it is. */
export const isOfRuntime = (row: Message): boolean => ofRuntime.has(row);

/** A running turn is saved again and again, and it can be long: each row is worked on once. */
function once<Key extends object, Value>(make: (key: Key) => Value): (key: Key) => Value {
  const made = new WeakMap<Key, { readonly value: Value }>();
  return (key) => {
    const known = made.get(key) ?? { value: make(key) };
    made.set(key, known);
    return known.value;
  };
}

/** The runtime takes the secrets out of a result before the model reads it; this one had not come so far. */
function textOfResult(result: ToolResult): string {
  try {
    const content = masked(result.content);
    const text = typeof content === "string" ? content : JSON.stringify(content);
    if (result.ok !== false) return text ?? "";
    return JSON.stringify({ ok: false, error: masked(result.error ?? text ?? "failed") });
  } catch {
    return JSON.stringify({
      ok: result.ok !== false,
      note: "It ended, and what it gave back was not kept.",
    });
  }
}

const hasFiles = (work: TurnWork): boolean =>
  ownField(work, "files") !== undefined || ownField(work, "leftThere") !== undefined;

export const withTurnWork = (row: Message, work: TurnWork | undefined): Message =>
  work === undefined || (work.rows.length === 0 && !hasFiles(work))
    ? row
    : {
        ...row,
        metadata: { ...row.metadata, [TURN_WORK_METADATA_KEY]: work as unknown as JsonValue },
      };

export function turnWorkOf(row: Message): TurnWork | undefined {
  const work =
    row.metadata === undefined ? undefined : ownField(row.metadata, TURN_WORK_METADATA_KEY);
  return work as TurnWork | undefined;
}

/** The row alone, for a reader that has no use for the steps. */
export function withoutTurnWork(row: Message): Message {
  if (turnWorkOf(row) === undefined) return row;
  const { [TURN_WORK_METADATA_KEY]: _, ...rest } = row.metadata!;
  const { metadata: __, ...plain } = row;
  return Object.keys(rest).length === 0 ? plain : { ...plain, metadata: rest };
}

/** Tools that look at one file and are given its path, nothing else. A written text, a command and a search can hold a fact. */
const IS_GIVEN_A_PATH = new Set([
  ...["file_read", "file_list", "read", "view_image", "extract_pdf", "extract_spreadsheet"],
]);

/**
 * The steps leave the conversation. Only their number stays, the names of the tools, how each ended and which files were looked
 * at: after `/forget` anything else of a step can hold the forgotten fact.
 */
export function dropTurnWork(history: Message[]): void {
  history.forEach((row, index) => {
    const plain = onlyCounted(withoutTurnWork(row));
    const text = plain.role === "assistant" ? String(plain.content) : "";
    history[index] = saysTurnEnded(text)
      ? { ...plain, content: onlyNamesAndEnds(text, (tool) => IS_GIVEN_A_PATH.has(tool)) }
      : plain;
  });
}

/**
 * The turn that `message` began has its answer: the steps of the turns before it leave the conversation. Behind a plain question
 * they stay: who stops the work to ask something goes on with it afterwards. What they did stays known (finished-steps.ts).
 */
export function dropAnsweredTurnWork(
  history: Message[],
  message: string,
  onlyReads: (tool: string) => boolean = () => false,
): void {
  if (!isQuestionOnlyUserInput(message))
    history.forEach((row, index) => (history[index] = withoutAnswered(row, onlyReads)));
  keepWithinChat(history);
}

/** A row that said how a turn ended, once its work is over: the steps themselves go, and what they did stays. */
export function doneRow(row: Message, onlyReads: (tool: string) => boolean): Message {
  const work = turnWorkOf(row);
  return work === undefined
    ? row
    : withFinishedSteps(
        withoutTurnWork(row),
        finishedStepsOf(work.rows, onlyReads, ownField(work, "ranAt")),
      );
}

/** Whether the turn can still run in another window: that one says in the saved chat what it did. */
export const isLeftThere = (row: Message): boolean => {
  const work = turnWorkOf(row);
  return work !== undefined && ownField(work, "leftThere") !== undefined;
};

/** The row of an answer, with what its turn did. */
export const answerRow = (
  content: string,
  steps: Pick<TurnWork, "rows" | "ranAt">,
  onlyReads: (tool: string) => boolean,
): Message =>
  withFinishedSteps(
    { role: "assistant", content },
    finishedStepsOf(steps.rows, onlyReads, ownField(steps, "ranAt")),
  );

function withoutAnswered(row: Message, onlyReads: (tool: string) => boolean): Message {
  const work = turnWorkOf(row);
  if (work === undefined || ownField(work, "leftThere") !== undefined) return row;
  const from = ownField(work, "fromFiles");
  const sessionId = from === undefined ? undefined : ownField(from, "sessionId");
  const plain = doneRow(row, onlyReads);
  // Without them in the saved chat its files would go, and a turn that still runs in the other window writes into them.
  if (from === undefined || sessionId === undefined || !isOpenElsewhere(sessionId)) return plain;
  const { steps, text } = work;
  return withTurnWork(plain, { steps, text, rows: [], leftThere: from });
}

/** The same for a saved chat in which an older version went on: it had the answer, and left the steps in the file. */
export function withoutAnsweredTurnWork(messages: readonly Message[]): Message[] {
  let asked = "";
  const answered = messages.map((row) => {
    if (row.role === "user") asked = String(row.content);
    const isAnswer =
      row.role === "assistant" &&
      turnWorkOf(row) === undefined &&
      !saysTurnEnded(String(row.content));
    return isAnswer && !isQuestionOnlyUserInput(asked);
  });
  return messages.map((row, index) =>
    index < answered.lastIndexOf(true) ? withoutTurnWork(row) : row,
  );
}

/** How much of the steps a request, or a saved chat, holds: the newest whole, the older ones shortened, the oldest not at all. */
export interface WorkRoom {
  readonly whole: number;
  readonly most: number;
}
/** To go on with the work: what the window has no room for, the runtime takes out itself, as in the middle of a turn. */
export const ROOM_TO_GO_ON: WorkRoom = { whole: 1_500_000, most: 2_000_000 };
/** With another message: it can be about something else, and then the steps are paid for nothing. A question even more so. */
export const ROOM_BESIDE_A_MESSAGE: WorkRoom = { whole: 60_000, most: 90_000 };
export const ROOM_BESIDE_A_QUESTION: WorkRoom = { whole: 16_000, most: 24_000 };
const ROOM_IN_A_SAVED_CHAT: WorkRoom = { whole: 400_000, most: 500_000 };
const SHORT_RESULT_CHARS = 240;

const lengthOf = once(
  (row: Message): number =>
    (typeof row.content === "string" ? row.content.length : JSON.stringify(row.content).length) +
    (row.toolCalls === undefined ? 0 : JSON.stringify(row.toolCalls).length),
);

/** The rows that fit, each as `read` gives it. A call and its result stay together, so a cut falls only in front of an assistant row. */
export function fitTurnWork(
  rows: readonly Message[],
  room: WorkRoom,
  read: (row: Message) => Message = (row) => row,
): { readonly rows: readonly Message[]; readonly shortened: number; readonly left: number } {
  const kept: Message[][] = [];
  let taken = 0;
  let shortened = 0;
  let end = rows.length;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index]!.role !== "assistant") continue;
    const step = rows.slice(index, end).map(read);
    const length = step.reduce((sum, row) => sum + lengthOf(row), 0);
    const isWhole = taken + length <= room.whole;
    // The newest step has what is left of the room for whole ones, as when somebody asks about the long file read last.
    const most = kept.length > 0 ? 0 : Math.floor((room.whole - taken) / step.length);
    const next = isWhole
      ? step
      : step.map((row) => (most > SHORT_RESULT_CHARS ? cutRow(row, most) : shortRow(row)));
    taken += isWhole ? length : next.reduce((sum, row) => sum + lengthOf(row), 0);
    if (taken > room.most) break;
    if (!isWhole && next.some((row, at) => row !== step[at])) shortened += 1;
    kept.push(next);
    end = index;
  }
  return { rows: kept.reverse().flat(), shortened, left: stepsIn(rows.slice(0, end)) };
}

const shortRow = once((row: Message): Message => cutRow(row, SHORT_RESULT_CHARS));
/** Whatever is shorter than a cut text with its last line stays: also a text that was cut before. */
const LAST_LINE_CHARS = 140;

function cutRow(row: Message, most: number): Message {
  if (row.role !== "tool") return row;
  const text = typeof row.content === "string" ? row.content : JSON.stringify(row.content);
  if (text.length <= most + LAST_LINE_CHARS) return row;
  const plain = cutText(text, most);
  const end = endOfStep(row.content);
  const isTold = end === "done" || endOfStep(plain) === end;
  return { ...row, content: isTold ? plain : endedAnswer(end, text, most) };
}

const cutText = (text: string, most: number): string =>
  text.length <= most
    ? text
    : `${cutForDisplay(text.slice(0, 2 * most), most, "…")}\n[${(text.length - most).toLocaleString("en-US")} more characters are left out here. Get them again only if you need them, and only with a call that reads.]`;

/** A shortened answer that says for itself how the step ended: cut in the middle, a long failure can read as done. */
function endedAnswer(end: "none" | "unknown", text: string, most: number): string {
  const error = end === "unknown" ? { error: "Nobody knows how far it came." } : {};
  const named = errorIn(text);
  const said = named.length * 2 > text.length ? named : text;
  const answer = (room: number): string =>
    JSON.stringify({ ok: false, ...error, answer: cutText(said, room) });
  let room = most;
  // A quote and a line end take two characters in there.
  while (room > 60 && answer(room).length > most + LAST_LINE_CHARS) room = Math.floor(room * 0.8);
  return answer(room);
}

/** What an answer names as its error; empty when it names none. */
function errorIn(text: string): string {
  try {
    const answer: unknown = JSON.parse(text);
    const error =
      answer !== null && typeof answer === "object" ? ownField(answer, "error") : undefined;
    return typeof error === "string" ? error : "";
  } catch {
    return "";
  }
}

const stepsIn = (rows: readonly Message[]): number =>
  rows.reduce((sum, row) => sum + (row.toolCalls?.length ?? 0), 0);

/**
 * The conversation as the next request holds it: the steps of a turn without an answer stand in front of the row that says how it
 * ended. `mayGo` says whether steps that were taken in a place may go where this request goes (words-of-chats.ts).
 */
export function historyWithTurnWork(
  history: readonly Message[],
  room: WorkRoom,
  mayGo: (steps: { readonly ranAt?: string }) => boolean,
): Message[] {
  let whole = room.whole;
  let most = room.most;
  // The newest turn first: it has the first claim on the room.
  return history
    .map((row, index) => ({ row, index }))
    .reverse()
    .map(({ row }): readonly Message[] => {
      const work = turnWorkOf(row);
      if (work === undefined || isUnread(work) || !mayGo(placeOf(work)) || most <= 0)
        return [goingAlong(withoutTurnWork(row), mayGo)];
      const fitted = fitTurnWork(work.rows, { whole, most });
      const length = fitted.rows.reduce((sum, one) => sum + lengthOf(one), 0);
      whole = Math.max(0, whole - length);
      most -= length;
      const left = fitted.left + Math.max(0, work.steps - stepsIn(work.rows));
      const isWhole = left === 0 && fitted.shortened === 0;
      const text = [
        work.text,
        ...(left > 0
          ? [`(${left} older step${left === 1 ? " is" : "s are"} not shown here.)`]
          : []),
        ...(isWhole || ownField(work, "teams") === undefined ? [] : [work.teams!]),
      ].join("\n\n");
      // Of the older ones core's list says what they did: without it nobody knows whom the turn had written to.
      const older = work.rows.slice(0, work.rows.length - fitted.rows.length);
      return [
        ...fitted.rows,
        withFinishedSteps(
          { ...withoutTurnWork(row), content: text },
          finishedStepsOf(older, () => false),
        ),
      ];
    })
    .reverse()
    .flat();
}

/** The row with what its turn did. Where that may not go with this request, only how many steps they were goes along. */
function goingAlong(row: Message, mayGo: (steps: { readonly ranAt?: string }) => boolean): Message {
  const steps = finishedStepsIn(row);
  const ranAt = steps === undefined ? undefined : ownField(steps, "ranAt");
  return steps === undefined || mayGo(ranAt === undefined ? {} : { ranAt })
    ? row
    : onlyCounted(row);
}

const GO_ON =
  /^(?:(?:can|could|would) you )?(?:please |bitte )?(?:go on|go ahead|carry on|continue|keep going|proceed|resume|weiter|mach weiter|weitermachen|continua|continúa|continuez|continuer|prossiga|継続|続けて|继续)(?: please| bitte| por favor)?$/u;

/** Whether the message says nothing but that the work goes on. Of any other one the steps take less room. */
const saysGoOn = (message: string): boolean =>
  GO_ON.test(
    message
      .trim()
      .toLowerCase()
      .replace(/[\s.!?,…]+$/u, "")
      .replace(/,/gu, ""),
  );

/** Its steps stand in files that were not read, or left the conversation: the row has the list of them in its text. */
const isUnread = (work: TurnWork): boolean =>
  hasFiles(work) && ownField(work, "fromFiles") === undefined;

const placeOf = (work: TurnWork): { readonly ranAt?: string } => {
  const ranAt = ownField(work, "ranAt");
  return ranAt === undefined ? {} : { ranAt };
};

/** Whether a request to the place of now holds steps of a stopped turn. */
export const hasSteps = (
  history: readonly Message[],
  mayGo: (steps: { readonly ranAt?: string }) => boolean,
): boolean =>
  history.some((row) => {
    const work = turnWorkOf(row);
    return work !== undefined && !isUnread(work) && mayGo(placeOf(work));
  });

/**
 * How much of the steps goes with this message. `goesOn`: the person typed `/continue`, or sends the same message again
 * (`/retry`). `chars` is what the model has room for (turn-checkpoint.ts `charsForSteps`).
 */
export function roomFor(message: string, goesOn: boolean, chars = Infinity): WorkRoom {
  const room = roomBeside(message, goesOn);
  if (chars >= room.most) return room;
  const most = Math.max(0, chars - ROOM_OF_FINISHED_STEPS); // the list of what the older ones did goes along
  return { whole: Math.floor((2 * most) / 3), most };
}

function roomBeside(message: string, goesOn: boolean): WorkRoom {
  if (goesOn || saysGoOn(message)) return ROOM_TO_GO_ON;
  return isQuestionOnlyUserInput(message) ? ROOM_BESIDE_A_QUESTION : ROOM_BESIDE_A_MESSAGE;
}

/**
 * Stands before the message of a stopped turn when the person says that it goes on. A row of its own and no part of the message:
 * memory and the check of the answer keep what the person said, and there it would begin finished work again.
 */
export const GOES_ON: Message = {
  role: "developer",
  content:
    "The work on the user's next message was stopped before it was finished, and the user now sends it again to go on with it. What was done stands above, step by step, with what each step gave back. " +
    "Take it up where it ends: do not read again what you have read, and do nothing a second time that changed something.",
};

/** A process that is gone saved its turn from time to time, not after each step. */
export const LAST_STEPS_CAN_BE_MISSING =
  "The last steps before the end can be missing here. Look at what is there before you do something that changes it.";

/** The steps as a saved chat keeps them: masked, and within the room that a file of a chat has for them. */
export function savedTurnWork(row: Message, recordId?: string): JsonObject | undefined {
  const work = turnWorkOf(row);
  if (work === undefined) return undefined;
  const there = ownField(work, "leftThere");
  if (there !== undefined) return there.recordId === recordId ? savedWork(there.work) : undefined;
  const from = ownField(work, "fromFiles");
  if (from === undefined) return savedWork(work);
  // The row is saved as it stood, also by a second window on a running chat. Another saved chat gets the steps themselves.
  return savedWork(from.recordId === recordId ? from.work : ofItsOwn(work));
}

/** For another saved chat, as `/fork` makes one: it holds the steps itself and names no file of this one. */
const ofItsOwn = once(({ files: _, fromFiles: __, ...work }: TurnWork): TurnWork => work);

const savedWork = once((work: TurnWork): JsonObject | undefined => {
  try {
    const held = heldSecretValuesNow();
    return {
      protocol: TURN_WORK_PROTOCOL,
      steps: work.steps,
      text: masked(work.text, held),
      ...(ownField(work, "teams") === undefined ? {} : { teams: masked(work.teams!, held) }),
      ...(ownField(work, "ranAt") === undefined ? {} : { ranAt: work.ranAt! }),
      ...(ownField(work, "files") === undefined ? {} : { files: [...work.files!] }),
      rows: fitTurnWork(work.rows, ROOM_IN_A_SAVED_CHAT, (row) => savedRow(row, held))
        .rows as unknown as JsonValue,
    };
  } catch {
    return undefined; // the process holds more keys than it can keep apart: then nothing of this is written
  }
});

/** The form of a row that a file has. One that was read from a file has it already. */
const inFiles = new WeakMap<Message, Message>();

/** One step as a file of its own has it: whole, but for a result that no saved chat would hold. */
export const stepOnDisk = (step: readonly Message[], held: readonly string[]): Message[] =>
  // Once more with the keys of now: the form of a row is kept, and a key can have become known since.
  step.map((row) => cutRow(masked(savedRow(row, held), held), ROOM_IN_A_SAVED_CHAT.whole));

/** Masked whole before any cut: a secret without its start is not recognised any more. */
function savedRow(row: Message, held: readonly string[]): Message {
  const known = inFiles.get(row);
  if (known !== undefined) return known;
  const parts = typeof row.content === "string" ? undefined : row.content;
  const text = parts
    ?.map((part) => (part.type === "text" ? part.text : `[${part.type} left out]`))
    .join("\n");
  const saved = masked({ ...row, ...(text === undefined ? {} : { content: text }) }, held);
  inFiles.set(row, saved);
  return saved;
}

const masked = <Value>(value: Value, held: readonly string[] = heldSecretValuesNow()): Value =>
  JSON.parse(
    stringifyRedacted(screenToolResultSecrets(value as unknown as JsonValue).value, held),
  ) as Value;

/** Reads the steps back. A file of the project can be written by others: only calls and results are taken, each with its pair. */
export function restoredTurnWork(value: unknown): TurnWork | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const field = (name: string): unknown => ownField(value as Record<string, unknown>, name);
  const [steps, text, teams, ranAt, rows] = ["steps", "text", "teams", "ranAt", "rows"].map(field);
  if (field("protocol") !== TURN_WORK_PROTOCOL || typeof text !== "string" || !Array.isArray(rows))
    return undefined;
  const read = readSteps(rows);
  if (read === undefined) return undefined;
  const files = field("files");
  return {
    steps:
      typeof steps === "number" && Number.isSafeInteger(steps) && steps >= 0
        ? steps
        : stepsIn(read),
    text,
    ...(typeof teams === "string" ? { teams } : {}),
    ...(typeof ranAt === "string" ? { ranAt } : {}),
    ...(isListOfFiles(files) ? { files } : {}),
    rows: read,
  };
}

const isListOfFiles = (files: unknown): files is string[] =>
  Array.isArray(files) &&
  files.length > 0 &&
  files.length <= 2 &&
  files.every((name) => typeof name === "string" && regExpTest(STEPS_FILE_NAME, name));

/** Rows from a file; undefined when one of them is no call or result, or has not its pair. */
export function readSteps(rows: unknown): Message[] | undefined {
  if (!Array.isArray(rows)) return undefined;
  const read = rows.map(restoredRow);
  if (read.some((row) => row === undefined) || !isPaired(read as Message[])) return undefined;
  for (const row of read as Message[]) inFiles.set(row, row);
  return read as Message[];
}

function restoredRow(value: unknown): Message | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const field = (name: string): unknown => ownField(value as Record<string, unknown>, name);
  const [role, content, name, toolCallId, toolCalls] = [
    "role",
    "content",
    "name",
    "toolCallId",
    "toolCalls",
  ].map(field);
  if (typeof content !== "string") return undefined;
  if (role === "tool" && typeof toolCallId === "string") {
    return { role, content, toolCallId, ...(typeof name === "string" ? { name } : {}) };
  }
  if (role !== "assistant" || !Array.isArray(toolCalls)) return undefined;
  const calls = toolCalls.map((call): ToolCall | undefined => {
    if (call === null || typeof call !== "object" || Array.isArray(call)) return undefined;
    const [id, called, given] = ["id", "name", "arguments"].map((key) =>
      ownField(call as Record<string, unknown>, key),
    );
    if (
      typeof id !== "string" ||
      typeof called !== "string" ||
      given === null ||
      typeof given !== "object" ||
      Array.isArray(given)
    )
      return undefined;
    return { id, name: called as ToolCall["name"], arguments: given as JsonObject };
  });
  return calls.some((call) => call === undefined)
    ? undefined
    : { role, content, toolCalls: calls as ToolCall[] };
}

/** Every call is followed by its result before the next call, as each provider wants it. */
function isPaired(rows: readonly Message[]): boolean {
  let open = new Set<string>();
  for (const row of rows) {
    if (row.role === "assistant") {
      if (open.size > 0) return false;
      open = new Set(row.toolCalls!.map(({ id }) => id));
    } else if (!open.delete(row.toolCallId!)) return false;
  }
  return open.size === 0;
}
