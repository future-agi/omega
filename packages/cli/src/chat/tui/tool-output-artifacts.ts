import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { DurableRunStore, JsonValue, Message } from "@omega/core";
import { isDeletedSince, restAfterWrite } from "../save-pace.js"; import { CUT_OFF } from "../turn-work.js";
import { ownField, regExpTest } from "../../own-fields.js";
import type { TuiMessage, TuiToolCard, TuiToolState } from "./types.js";
import type { OutputFile } from "./whole-output.js";

/** The directory below the session store root that holds every session's long tool outputs. */
export const TOOL_OUTPUT_DIRECTORY = "tool-output";

/** Keep the in-memory settled card bounded; the complete body lives in the sibling artifact file. */
const MAX_CARD_TEXT_CHARS = 16_384;
/** Compact preview length for older cards within {@link CARDS_WITH_TEXT}; the complete body lives in `outputPath`. */
const OLDER_CARD_PREVIEW_CHARS = 1_024;
/** Newest cards that retain full capped `output` and `raw` text in session metadata; older cards keep compact previews. */
const RECENT_FULL_CARDS = 24;
/** So many of the newest cards keep their text in the saved chat too. An older one has it in its file. */
const CARDS_WITH_TEXT = 200;
const detachArtifactText = (value: string): string =>
  value.length === 0 ? "" : Buffer.from(value, "utf16le").toString("utf16le");
export const CHAT_TOOL_OUTPUTS_METADATA_KEY = "chatToolOutputArtifacts";

export interface WrittenToolOutput {
  readonly artifactId: string;
  readonly outputPath: string;
}

export interface StoredToolOutputArtifact {
  readonly artifactId: string;
  readonly name: string;
  readonly state: TuiToolState;
  readonly outputPath: string;
  readonly detail?: string;
  readonly output?: string;
  readonly raw?: string;
  readonly summary?: string;
  readonly elapsedMs?: number;
  readonly turn?: number;
}

function safeSegment(value: string): string {
  const normalized = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|(?<!-)-+$/g, "");
  const readable = normalized.length > 0 ? normalized.slice(0, 64) : "item";
  const digest = createHash("sha256").update(value).digest("hex").slice(0, 8);
  return `${readable}-${digest}`;
}

/** Ends a text that was cut here before: it is not cut a second time. */
const CUT_CARD_TEXT = /\n…\(\d{1,15} chars truncated\)$/u;

function capCardText(value: string | undefined, maxChars = MAX_CARD_TEXT_CHARS): string | undefined {
  if (value === undefined || value.length <= maxChars) return value;
  if (value.length <= maxChars + 40 && regExpTest(CUT_CARD_TEXT, value)) return value;
  return `${detachArtifactText(value.slice(0, maxChars))}\n…(${value.length - maxChars} chars truncated)`;
}

function compactOlderCard(card: StoredToolOutputArtifact): StoredToolOutputArtifact {
  const output = capCardText(card.output, OLDER_CARD_PREVIEW_CHARS);
  if (card.raw === undefined && output === card.output) return card;
  const { raw: _raw, ...rest } = card;
  return { ...rest, ...(output === undefined ? {} : { output }) };
}

/** The directory one chat session's long tool outputs are written to, below `outputRoot`. */
export function toolOutputSessionDirectory(outputRoot: string, sessionId: string): string {
  return path.join(outputRoot, safeSegment(sessionId));
}

/**
 * Whether `outputPath` has the shape {@link writeToolOutputFile} writes: a `.txt` file in a session
 * directory directly below a `tool-output` directory. A record's metadata names the path, so this keeps
 * a crafted record from pointing the pager or `/copy` at any other file.
 */
export function isToolOutputFilePath(outputPath: string): boolean {
  const resolved = path.resolve(outputPath);
  return (
    path.extname(resolved) === ".txt" &&
    path.basename(path.dirname(path.dirname(resolved))) === TOOL_OUTPUT_DIRECTORY
  );
}

/** Whether one of `folders` is a symbolic link; a folder that does not exist is not. */
function anyLinked(...folders: readonly string[]): boolean {
  return folders.some((folder) => lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink());
}

/**
 * The saved output files that go with a session: those of its folder, then those its record lists that are files in
 * another session folder of this store. Nothing is reached through a linked folder.
 */
export function savedToolOutputFiles(
  outputRoot: string,
  sessionId: string,
  record: { readonly metadata?: Record<string, unknown> },
): string[] {
  const own = toolOutputSessionDirectory(outputRoot, sessionId);
  const listed = restoreToolOutputArtifacts(record).map((artifact) =>
    path.resolve(artifact.outputPath),
  );
  const files = [
    ...(anyLinked(outputRoot, own) || !existsSync(own)
      ? []
      : readdirSync(own, { withFileTypes: true })
          .filter((entry) => !entry.isDirectory())
          .map((entry) => path.join(own, entry.name))),
    ...listed.filter(
      (file) =>
        path.dirname(path.dirname(file)) === path.resolve(outputRoot) &&
        path.extname(file) === ".txt" &&
        !anyLinked(outputRoot, path.dirname(file)) &&
        lstatSync(file, { throwIfNoEntry: false })?.isFile() === true,
    ),
  ];
  return [...new Set(files)].sort();
}

/** Write a complete sanitized tool body below the local session store, atomically and owner-only. */
export function writeToolOutputFile(
  outputRoot: string,
  sessionId: string,
  toolId: string,
  output: string,
): WrittenToolOutput | undefined {
  try {
    const directory = toolOutputSessionDirectory(outputRoot, sessionId);
    // A checked-in `.omega` can carry a linked folder, which would put the output (and a chmod) somewhere else.
    if (anyLinked(path.dirname(outputRoot), outputRoot, directory)) return undefined;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const artifactId = `${safeSegment(toolId)}-${randomUUID()}`;
    const filename = `${artifactId}.txt`;
    const target = path.join(directory, filename);
    const temporary = `${target}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, output, { encoding: "utf8", mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, target);
    } catch (error) {
      rmSync(temporary, { force: true }); // a full disk leaves a part of it
      throw error;
    }
    return { artifactId, outputPath: target };
  } catch {
    return undefined;
  }
}

/** Read an artifact referenced by a TUI card; a missing/removed artifact falls back to its preview. */
export function readToolOutputFile(outputPath: string): string | undefined {
  try {
    if (!isToolOutputFilePath(outputPath) || !lstatSync(outputPath).isFile()) return undefined;
    const directory = path.dirname(path.resolve(outputPath));
    if (anyLinked(path.dirname(directory), directory)) return undefined;
    return readFileSync(outputPath, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * A tool body that comes in pieces: `first` is written as {@link writeToolOutputFile} writes a whole one, the rest behind
 * it. The file stays open meanwhile, so a chat that is deleted in between does not get its file back.
 */
export function openToolOutputFile(
  outputRoot: string,
  sessionId: string,
  toolId: string,
  first: string,
  onWritten: (chars: number) => void = () => undefined,
): (WrittenToolOutput & OutputFile) | undefined {
  const written = writeToolOutputFile(outputRoot, sessionId, toolId, first);
  if (written === undefined) return undefined;
  onWritten(first.length);
  let chars = first.length;
  let fd: number | undefined;
  const end = (): void => {
    if (fd !== undefined) closeSync(fd);
    fd = undefined;
  };
  return {
    ...written,
    append: (text) => {
      try {
        fd ??= openSync(written.outputPath, constants.O_WRONLY | constants.O_APPEND);
        writeSync(fd, text);
        chars += text.length;
        onWritten(text.length);
        return true;
      } catch {
        return false;
      }
    },
    end,
    remove: () => {
      end();
      rmSync(written.outputPath, { force: true });
      onWritten(-chars);
    },
  };
}

/** What stays free beside a long output: the chat itself has to be saved on the same disk. */
const KEPT_FREE_BYTES = 4 * 1024 * 1024;

/** Whether the disk that holds `folder` has room for so many characters, and for the chat beside them. */
export function hasRoomFor(folder: string, chars: number): boolean {
  let at = path.resolve(folder);
  while (!existsSync(at) && at !== path.dirname(at)) at = path.dirname(at);
  try {
    const { bavail, bsize } = statfsSync(at);
    return bavail * bsize > 4 * chars + KEPT_FREE_BYTES;
  } catch {
    return true; // The disk does not say.
  }
}

/** A saved body of this many bytes or more is read a window at a time, never whole for the screen. */
export const PAGED_OUTPUT_BYTES = 512 * 1024;
const BLOCK_BYTES = 1024 * 1024;
/** A line is drawn in stretches of at most so many bytes, so that no line has to be read whole. */
const STRETCH_BYTES = 64 * 1024;
/** Rows between two places of the file that are remembered. */
const ROWS_APART = 512;

/** The rows of a text as they stand in a window of some width. */
export interface OutputRows {
  readonly count: number;
  /** Lines that a file has until now: a very long output is written while the chat goes on. */
  readonly lines?: number;
  readonly page: (from: number, count: number) => readonly string[];
  /** The first row from `from` on that holds these words, in any case of the letters. */
  readonly find: (words: string, from?: number) => number | undefined;
}

/** The size of a saved body; undefined when it is gone or is no file of ours. */
export function toolOutputBytes(outputPath: string): number | undefined {
  try {
    const stat = isToolOutputFilePath(outputPath) ? lstatSync(outputPath) : undefined;
    const directory = path.dirname(path.resolve(outputPath));
    return stat?.isFile() !== true || anyLinked(path.dirname(directory), directory)
      ? undefined
      : stat.size;
  } catch {
    return undefined;
  }
}

/** The rows of a saved body without holding it: one pass counts them, and a page reads only its part of the file. */
export function openOutputRows(
  outputPath: string,
  width: number,
  rowsOf: (line: string, width: number) => readonly string[],
): OutputRows | undefined {
  if (toolOutputBytes(outputPath) === undefined) return undefined;
  const places: { readonly row: number; readonly at: number }[] = [{ row: 0, at: 0 }];
  let count = 0;
  let lines = 1;
  const heightOf = ({ bytes, isPlain }: Stretch): number =>
    isPlain
      ? Math.max(1, Math.ceil(bytes.length / width))
      : rowsOf(bytes.toString("utf8"), width).length;
  try {
    for (const stretch of stretchesOf(outputPath, 0)) {
      if (count - places.at(-1)!.row >= ROWS_APART) places.push({ row: count, at: stretch.at });
      count += heightOf(stretch);
      if (stretch.endsLine) lines += 1;
    }
  } catch {
    return undefined;
  }
  return {
    count,
    lines,
    page: (from, wanted) => {
      let place = places[0]!;
      for (const one of places) {
        if (one.row > from) break;
        place = one;
      }
      const rows: string[] = [];
      let row = place.row;
      try {
        for (const stretch of stretchesOf(outputPath, place.at)) {
          const height = heightOf(stretch);
          if (row + height > from)
            rows.push(
              ...rowsOf(stretch.bytes.toString("utf8"), width).slice(Math.max(0, from - row)),
            );
          row += height;
          if (row >= from + wanted) break;
        }
      } catch {
        // Gone meanwhile: what was read stands.
      }
      return rows.slice(0, wanted);
    },
    find: (words, from = 0) => {
      const low = words.toLowerCase();
      let row = 0;
      try {
        for (const stretch of stretchesOf(outputPath, 0)) {
          const text = stretch.bytes.toString("utf8");
          const height = heightOf(stretch);
          if (row + height > from && text.toLowerCase().includes(low)) {
            const inside = rowsOf(text, width).findIndex(
              (one, at) => row + at >= from && one.toLowerCase().includes(low),
            );
            if (inside >= 0) return row + inside;
            // The words are broken at the edge of the window.
            if (row >= from) return row;
          }
          row += height;
        }
      } catch {
        // As above.
      }
      return undefined;
    },
  };
}

/** Whether a saved body holds the words, in any case of the letters. The screen breathes between two blocks. */
export async function toolOutputHolds(
  outputPath: string,
  words: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (toolOutputBytes(outputPath) === undefined) return false;
  const wanted = words.toLowerCase();
  const decoder = new StringDecoder("utf8");
  let before = "";
  try {
    for (const block of blocksOf(outputPath, 0)) {
      const text = before + decoder.write(block).toLowerCase();
      if (text.includes(wanted)) return true;
      before = text.slice(Math.max(0, text.length - wanted.length + 1));
      await new Promise((resolve) => setImmediate(resolve));
      if (signal?.aborted === true) return false;
    }
  } catch {
    // Gone meanwhile.
  }
  return false;
}

/** A line of a file, or a part of a very long one, without its line break. */
interface Stretch {
  readonly at: number;
  readonly bytes: Buffer;
  /** One cell for every byte. */
  readonly isPlain: boolean;
  /** A line break follows. */
  readonly endsLine: boolean;
}

function* stretchesOf(file: string, from: number): Generator<Stretch, void> {
  let rest: Buffer = Buffer.alloc(0);
  let at = from;
  for (const block of blocksOf(file, from)) {
    const bytes = rest.length === 0 ? block : Buffer.concat([rest, block]);
    let start = 0;
    let isPlain = true;
    for (let i = 0; i < bytes.length; i += 1) {
      const byte = bytes[i]!;
      if (byte === 10) {
        yield { at: at + start, bytes: bytes.subarray(start, i), isPlain, endsLine: true };
        start = i + 1;
        isPlain = true;
      } else {
        // A character of several bytes is not divided.
        if (i - start >= STRETCH_BYTES && (byte & 0xc0) !== 0x80) {
          yield { at: at + start, bytes: bytes.subarray(start, i), isPlain, endsLine: false };
          start = i;
          isPlain = true;
        }
        if (byte < 32 || byte > 126) isPlain = false;
      }
    }
    rest = bytes.subarray(start);
    at += start;
  }
  if (rest.length > 0)
    yield {
      at,
      bytes: rest,
      isPlain: rest.every((byte) => byte >= 32 && byte <= 126),
      endsLine: false,
    };
}

/** Each block is a new buffer: what was handed out before stays as it is. */
function* blocksOf(file: string, from: number): Generator<Buffer, void> {
  const fd = openSync(file, constants.O_RDONLY);
  try {
    for (let at = from; ; ) {
      const block = Buffer.allocUnsafe(BLOCK_BYTES);
      const read = readSync(fd, block, 0, BLOCK_BYTES, at);
      if (read === 0) return;
      yield block.subarray(0, read);
      at += read;
    }
  } finally {
    closeSync(fd);
  }
}

function removeToolOutputFile(outputPath: string): void {
  try {
    if (isToolOutputFilePath(outputPath)) rmSync(outputPath, { force: true });
  } catch {
    // Another program holds it open (Windows).
  }
}

function artifactFromJson(value: unknown): StoredToolOutputArtifact | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (
    typeof row.artifactId !== "string" ||
    typeof row.name !== "string" ||
    (row.state !== "ok" &&
      row.state !== "failed" &&
      row.state !== "queued" &&
      row.state !== "running") ||
    typeof row.outputPath !== "string"
  )
    return undefined;
  const output = typeof row.output === "string" ? capCardText(row.output) : undefined;
  const raw = typeof row.raw === "string" ? capCardText(row.raw) : undefined;
  return {
    artifactId: row.artifactId,
    name: row.name,
    state: row.state,
    outputPath: row.outputPath,
    ...(typeof row.detail === "string" ? { detail: row.detail } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(raw !== undefined ? { raw } : {}),
    ...(typeof row.summary === "string" ? { summary: row.summary } : {}),
    ...(typeof row.elapsedMs === "number" ? { elapsedMs: row.elapsedMs } : {}),
    ...(typeof row.turn === "number" ? { turn: row.turn } : {}),
  };
}

export function restoreToolOutputArtifacts(record: {
  readonly metadata?: Record<string, unknown>;
}): StoredToolOutputArtifact[] {
  const raw = record.metadata?.[CHAT_TOOL_OUTPUTS_METADATA_KEY];
  if (!Array.isArray(raw)) return [];
  return raw
    .map(artifactFromJson)
    .filter((artifact): artifact is StoredToolOutputArtifact => artifact !== undefined);
}

/** Whether `file` resolves to a path inside `root` (not `root` itself). */
export function isInsideDirectory(root: string, file: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * The long outputs that no card of the saved chat names: the process ended before it was written again. `steps` are what is known of
 * the turn; the id of a call begins the name of its file. `others` counts the outputs of steps that are not known any more.
 */
export function outputsWithoutCard(
  record: { readonly metadata?: Record<string, unknown> },
  directory: string,
  steps: readonly Message[],
): { readonly found: readonly StoredToolOutputArtifact[]; readonly others: number } {
  const listed = new Set(
    restoreToolOutputArtifacts(record).map(({ outputPath }) => path.basename(outputPath)),
  );
  let left: string[] = [];
  try {
    if (!anyLinked(path.dirname(directory), directory))
      left = readdirSync(directory).filter((name) => regExpTest(OUTPUT_NAME, name) && !listed.has(name));
  } catch {
    // The chat has no folder.
  }
  if (left.length === 0) return { found: [], others: 0 };
  const byCall = new Map(left.map((name) => [name.slice(0, -UUID_CHARS - ".txt".length), name]));
  const found: StoredToolOutputArtifact[] = [];
  const failed = new Set(
    steps.flatMap(({ toolCallId, content }) =>
      toolCallId !== undefined && String(content).startsWith('{"ok":false') ? [toolCallId] : [],
    ),
  );
  for (const call of steps.flatMap((row) => row.toolCalls ?? [])) {
    const name = byCall.get(safeSegment(call.id));
    if (name === undefined) continue;
    byCall.delete(safeSegment(call.id));
    const about = [
      call.arguments["path"],
      call.arguments["command"],
      ...Object.values(call.arguments),
    ];
    const detail = about.find((value): value is string => typeof value === "string");
    found.push({
      artifactId: name.slice(0, -".txt".length),
      name: call.name,
      state: failed.has(call.id) ? "failed" : "ok",
      outputPath: path.join(directory, name),
      ...(detail === undefined ? {} : { detail: detail.slice(0, 200) }),
    });
  }
  return { found, others: byCall.size };
}
/**
 * The cards for a turn that another window works on. Its steps stand in files at once, while the saved chat names them from time to time,
 * so for this turn the steps are taken and not the saved `cards`.
 */
export function cardsOfRunningTurn(steps: readonly Message[], cards: readonly TuiMessage[]): TuiMessage[] {
  const calls = steps.flatMap((row) => row.toolCalls ?? []);
  const results = new Map(steps.flatMap(({ toolCallId, content }) => (toolCallId === undefined ? [] : [[toolCallId, String(content)] as const])));
  const own = new Set(calls.map(({ id }) => safeSegment(id)));
  const isOfIt = ({ id }: TuiMessage): boolean => own.has(id.slice("tool-output-".length, -UUID_CHARS));
  const shown = calls.map((call): TuiMessage => {
    const result = results.get(call.id);
    const about = [call.arguments["path"], call.arguments["command"], ...Object.values(call.arguments)].find((value): value is string => typeof value === "string") ?? "";
    // What has no result yet stands in the file as a step that was broken off.
    const now = result === undefined || result.includes(CUT_OFF) ? undefined : printedOf(result);
    const tool: TuiToolCard = { name: call.name, detail: about.slice(0, 200), ...(now === undefined ? { state: "running" } : { state: now.isFailed ? "failed" : "ok", output: now.text }) };
    return { id: `elsewhere-${call.id}`, role: "tool", text: about.slice(0, 200), tool };
  });
  return [...cards.filter((card) => !isOfIt(card)), ...shown];
}

/** What a step gave back, out of the row that the model reads. */
function printedOf(result: string): { readonly text: string; readonly isFailed: boolean } {
  try {
    const read: unknown = JSON.parse(result);
    const of = (from: unknown, name: string): unknown => ownField(from, name);
    const output = of(read, "output"), inside = typeof output === "object" && output !== null ? output : read;
    const said = [of(inside, "stdout"), of(inside, "stderr"), output, of(read, "error")].filter((text): text is string => typeof text === "string" && text.trim() !== "");
    const exitCode = of(inside, "exitCode");
    return { text: said.length > 0 ? said.map((text) => text.trimEnd()).join("\n") : result, isFailed: of(read, "ok") === false || (typeof exitCode === "number" && exitCode !== 0) };
  } catch {
    return { text: result, isFailed: false }; // shortened, or a text as it is
  }
}

/** The sentence under the cards of a chat whose process ended: these outputs cannot be opened from here. */
export const outputsNotListed = (others: number, directory: string): TuiMessage => ({
  id: "outputs-not-listed",
  role: "system",
  text: `${others} more long output${others === 1 ? " is" : "s are"} not listed here, because the chat ended in the middle of a message. ${others === 1 ? "It stands" : "They stand"} in ${directory}.`,
});

/** A dash and a UUID end the name of each file. */
const UUID_CHARS = 37;
/** Other files of the chat stand in its folder too, such as its kept steps: they are no output that lost its card. */
const OUTPUT_NAME = /-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.txt$/iu;

/**
 * Repaint saved long-output cards after a session resume; the pager lazily reads their full files. A
 * saved path outside `outputRoot` (the store's own tool-output directory) is dropped, so a record's
 * metadata cannot point the pager or `/copy` at another file; that card shows its preview only.
 */
export function restoredToolOutputMessages(
  record: {
    readonly metadata?: Record<string, unknown>;
  },
  outputRoot: string,
): TuiMessage[] {
  return restoreToolOutputArtifacts(record).map((artifact): TuiMessage => {
    const tool: TuiToolCard = {
      name: artifact.name,
      state: artifact.state,
      ...(isInsideDirectory(outputRoot, artifact.outputPath)
        ? { outputPath: artifact.outputPath }
        : {}),
      ...(artifact.detail !== undefined ? { detail: artifact.detail } : {}),
      ...(artifact.output !== undefined ? { output: artifact.output } : {}),
      ...(artifact.raw !== undefined ? { raw: artifact.raw } : {}),
      ...(artifact.summary !== undefined ? { summary: artifact.summary } : {}),
      ...(artifact.elapsedMs !== undefined ? { elapsedMs: artifact.elapsedMs } : {}),
    };
    return {
      id: `tool-output-${artifact.artifactId}`,
      role: "tool",
      text: artifact.detail ?? "",
      tool,
    };
  });
}

const persistenceQueues = new WeakMap<object, Map<string, Promise<void>>>();

/** The cards of one record that no write has taken yet, how many stand there, what the last write took, and how to end the rest after it. */
interface WaitingCards {
  /** `since`: when the turn began that made it, or the card itself between two turns. */
  cards: { readonly card: StoredToolOutputArtifact; readonly since: number }[];
  saved: number;
  lastWriteMs: number;
  endRest: (() => void) | undefined;
}
const waitingCards = new WeakMap<object, Map<string, WaitingCards>>();

function waitingFor(store: DurableRunStore, recordId: string): WaitingCards {
  let byRecord = waitingCards.get(store);
  if (byRecord === undefined) waitingCards.set(store, (byRecord = new Map()));
  let waiting = byRecord.get(recordId);
  if (waiting === undefined)
    byRecord.set(recordId, (waiting = { cards: [], saved: 0, lastWriteMs: 0, endRest: undefined }));
  return waiting;
}

/** Runs `work` once the cards of `recordId` that wait are saved, and before any later one. */
export function afterPendingToolOutputs(
  store: DurableRunStore,
  recordId: string,
  work: () => Promise<void>,
): Promise<void> {
  const waiting = waitingFor(store, recordId);
  waiting.lastWriteMs = 0; // somebody waits: no rest now
  waiting.endRest?.();
  if (waiting.cards.length > 0) void saveCards(store, recordId, waiting);
  return enqueue(store, recordId, work);
}

/** Saves the cards that wait, of every chat of `store`. */
export async function saveWaitingToolOutputs(store: DurableRunStore): Promise<void> {
  const recordIds = [...(waitingCards.get(store)?.keys() ?? [])];
  await Promise.all(recordIds.map((id) => afterPendingToolOutputs(store, id, async () => {})));
}

function enqueue(
  store: DurableRunStore,
  recordId: string,
  work: () => Promise<void>,
): Promise<void> {
  let byRecord = persistenceQueues.get(store);
  if (byRecord === undefined) {
    byRecord = new Map();
    persistenceQueues.set(store, byRecord);
  }
  const previous = byRecord.get(recordId) ?? Promise.resolve();
  const next = previous.then(work);
  const ended = next.catch(() => undefined);
  byRecord.set(recordId, ended);
  void ended.finally(() => {
    if (byRecord?.get(recordId) === ended) byRecord.delete(recordId);
  });
  return next;
}

/**
 * Append only the small card index to the durable record; the large body remains a file. Every write is one of the whole record.
 * So the cards of a turn that runs, which began at `turnBegan`, wait until as many wait as stand there, and at most to its end
 * (`saveWaitingToolOutputs`). When another window deletes the chat meanwhile, they go with it, and so do their files.
 * Cards that come while the record is written, or while the writes rest after a long one, go into the next write together.
 */
export function persistToolOutputArtifact(
  store: DurableRunStore,
  recordId: string,
  artifact: StoredToolOutputArtifact,
  turnBegan?: number,
): Promise<void> {
  const waiting = waitingFor(store, recordId);
  waiting.cards.push({ card: artifact, since: turnBegan ?? Date.now() });
  const old = waiting.cards.at(-CARDS_WITH_TEXT - 1);
  if (old !== undefined)
    waiting.cards[waiting.cards.length - CARDS_WITH_TEXT - 1] = {
      ...old,
      card: withoutText(old.card),
    };
  if (turnBegan !== undefined && waiting.cards.length < waiting.saved) return Promise.resolve();
  return saveCards(store, recordId, waiting);
}

function saveCards(store: DurableRunStore, recordId: string, waiting: WaitingCards): Promise<void> {
  return enqueue(store, recordId, async () => {
    if (waiting.cards.length === 0) return; // an earlier write took it
    const rest = restAfterWrite(waiting.lastWriteMs);
    if (rest > 0) {
      await new Promise<void>((resolve) => {
        waiting.endRest = resolve;
        setTimeout(resolve, rest).unref?.();
      });
      waiting.endRest = undefined;
    }
    const cards = waiting.cards;
    waiting.cards = [];
    const started = Date.now();
    const record = await store.get(recordId);
    if (record === undefined) {
      // It was erased meanwhile (`omega memory erase`).
      for (const { card } of cards) removeToolOutputFile(card.outputPath);
      return;
    }
    const existing = savedCards(record);
    const known = new Set(existing.map((row) => row.artifactId));
    for (const { card, since } of cards)
      if (isDeletedSince(record, since)) removeToolOutputFile(card.outputPath);
    const added = cards.flatMap(({ card, since }) =>
      known.has(card.artifactId) || isDeletedSince(record, since) ? [] : [withShortText(card)],
    );
    waiting.saved = existing.length + added.length;
    if (added.length === 0) return;
    await store.update(recordId, {
      metadata: {
        [CHAT_TOOL_OUTPUTS_METADATA_KEY]: withoutOldText([
          ...existing,
          ...added,
        ]) as unknown as JsonValue,
      },
    });
    waiting.lastWriteMs = Date.now() - started;
  }).catch(() => undefined);
}

function withoutOldText(
  cards: readonly StoredToolOutputArtifact[],
): readonly StoredToolOutputArtifact[] {
  const fullStart = cards.length - RECENT_FULL_CARDS;
  const textStart = cards.length - CARDS_WITH_TEXT;
  return cards.map((card, index) => {
    if (index >= fullStart) return card;
    if (index >= textStart) return compactOlderCard(card);
    return card.output === undefined && card.raw === undefined ? card : withoutText(card);
  });
}

/** The saved cards as they stand in the record. The store knows an entry that did not change, so it is not made anew here. */
function savedCards(record: {
  readonly metadata?: Record<string, unknown>;
}): StoredToolOutputArtifact[] {
  const rows = record.metadata?.[CHAT_TOOL_OUTPUTS_METADATA_KEY];
  if (!Array.isArray(rows)) return [];
  return (rows as unknown[]).flatMap((row) => {
    const read = artifactFromJson(row);
    if (read === undefined) return [];
    const saved = row as StoredToolOutputArtifact;
    return [saved.output === read.output && saved.raw === read.raw ? saved : read];
  });
}

const withShortText = (card: StoredToolOutputArtifact): StoredToolOutputArtifact => {
  const [output, raw] = [capCardText(card.output), capCardText(card.raw)];
  return output === card.output && raw === card.raw
    ? card
    : { ...card, ...(output === undefined ? {} : { output }), ...(raw === undefined ? {} : { raw }) };
};

function withoutText({
  output: _output,
  raw: _raw,
  ...rest
}: StoredToolOutputArtifact): StoredToolOutputArtifact {
  return rest;
}
