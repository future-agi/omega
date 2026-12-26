/**
 * The whole output of a command, for the person: masked as everything on the screen is, on the card as far as a card
 * holds it, and all of it in the file beside the chat (tool-output-artifacts.ts). A long one is masked piece by piece
 * while the chat goes on, so that neither the screen nor the memory has to wait for it.
 */
import { redactFindings, scanSecretsAndPii } from "@omega/memory";
import type { OutputListener, PrintedOutput } from "../printed-output.js";
import { failureLines, lastLines, linesOf, saysWhy } from "./step-words.js";

/** What the rows say about an output without reading it again. */
export interface OutputFacts {
  readonly lines: number;
  /** So many of them can be opened, when the middle of a very long output was not kept. */
  readonly kept?: number;
  /** Its last lines; of a command that failed, the one that says why with those behind it. */
  readonly end: readonly string[];
  readonly why?: string;
}

/** Where the output is kept. It can be long: it comes in pieces. */
export interface OutputFile {
  readonly outputPath: string;
  /** False when nothing more can be written. */
  readonly append: (text: string) => boolean;
  readonly end: () => void;
}

export interface WholeOutputOptions {
  /** Hides keys and paths in a text and keeps its lines. Throws when it cannot know the keys. */
  readonly mask: (text: string) => string;
  /** The characters a card holds. A longer output goes to a file. */
  readonly cardChars: number;
  readonly failed: boolean;
  readonly open: (first: string) => OutputFile | undefined;
  /** Characters that a file may still hold. */
  readonly room: () => number;
}

export interface WholeOutput {
  readonly output: string;
  readonly outputPath?: string;
  readonly facts: OutputFacts;
  /** The file has all of it. */
  readonly saved: Promise<void>;
}

/** What the files of one chat may hold of whole outputs. */
export const OUTPUT_CHARS_KEPT = 512 * 1024 * 1024;
/** Longer than a private key, the longest secret there is. */
const REACH = 8_192;
const PIECE = 64 * 1024;
/** A line of this length is cut between two pieces. */
const LONG_LINE = 4 * PIECE;
/** So much is masked in one go. */
const AT_ONCE = 2 * PIECE;
/** So much of it stays in the memory beside the file. */
const SHOWN = 64_000;
/** Characters at the beginning and at the end in which the reason of a failure is looked for. */
const LOOKED_AT = 4 * 1024 * 1024;

export function wholeOutput(
  printed: PrintedOutput,
  options: WholeOutputOptions,
): WholeOutput | undefined {
  const raw = [printed.stdout, printed.stderr]
    .map((text) => (printed.lines === undefined ? text : withPlainGap(text)).trimEnd())
    .filter((text) => text !== "")
    .join("\n");
  if (raw === "") return undefined;
  const mask = (text: string): string => options.mask(withoutSecrets(withoutOldFrames(text)));
  if (raw.length <= AT_ONCE) {
    const text = mask(raw);
    const facts = factsOf(text, options.failed, linesOf(text).all);
    if (text.length <= options.cardChars) return { output: text, facts, saved: Promise.resolve() };
    const file = options.open(text);
    file?.end();
    return {
      output: beginning(text),
      ...(file === undefined ? {} : { outputPath: file.outputPath }),
      facts,
      saved: Promise.resolve(),
    };
  }
  const pieces = piecesOf(raw, mask);
  const first = pieces.next().value!;
  const found = longFacts(raw, mask, options.failed);
  const facts =
    printed.lines === undefined || printed.lines <= found.lines
      ? found
      : { ...found, lines: printed.lines, kept: found.lines };
  const file = options.open(first);
  return {
    output: beginning(first),
    ...(file === undefined ? {} : { outputPath: file.outputPath }),
    facts,
    saved: file === undefined ? Promise.resolve() : write(file, pieces, options.room),
  };
}

/** The sentence of the sandbox at the place where it dropped the middle of an output, for the person. */
function withPlainGap(text: string): string {
  return text.replace(
    /^\[omega sandbox: (\d+) bytes of std(?:out|err) omitted here; .*\]$/mu,
    (_, bytes: string) =>
      `… ${Math.max(1, Math.round(Number(bytes) / 1_048_576))} MB that were printed here are not kept, only what is before and behind them.`,
  );
}

function beginning(text: string): string {
  return text.length <= SHOWN ? text : `${text.slice(0, SHOWN)}\n…(truncated)`;
}

async function write(
  file: OutputFile,
  pieces: Iterator<string, void>,
  room: () => number,
): Promise<void> {
  try {
    for (;;) {
      // The keys and the clock of the chat come first.
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (room() <= 0) {
        file.append("\n… The rest is not kept: the outputs of this chat take too much room.\n");
        return;
      }
      const next = pieces.next();
      if (next.done === true || !file.append(next.value)) return;
    }
  } catch {
    file.append("\n… The rest is not kept: Omega could not hide the keys in it.\n");
  } finally {
    file.end();
  }
}

function factsOf(text: string, failed: boolean, lines: number): OutputFacts {
  if (!failed) return { lines, end: lastLines(text, 3) };
  const { lines: end, why } = failureLines(text);
  return { lines, end, ...(why === undefined ? {} : { why }) };
}

function longFacts(raw: string, mask: (text: string) => string, failed: boolean): OutputFacts {
  let lines = 1;
  for (let at = raw.indexOf("\n"); at !== -1; at = raw.indexOf("\n", at + 1)) lines += 1;
  const endFrom = lineStart(raw, raw.length - REACH);
  const at = failed ? reasonAt(raw) : undefined;
  const from = at === undefined || at >= endFrom ? endFrom : at;
  return factsOf(maskedLines(raw, from, lineEnd(raw, from + REACH), mask), failed, lines);
}

/** The first line that says why the command failed, near the beginning or the end. */
function reasonAt(raw: string): number | undefined {
  const look = (start: number, end: number): number | undefined => {
    for (let from = start; from < end; ) {
      const newline = raw.indexOf("\n", from);
      const to = newline === -1 ? raw.length : newline;
      if (saysWhy(raw.slice(from, Math.min(to, from + REACH)))) return from;
      from = to + 1;
    }
    return undefined;
  };
  const late = lineStart(raw, raw.length - LOOKED_AT);
  return look(0, Math.min(LOOKED_AT, raw.length)) ?? look(late, raw.length);
}

/** `raw`, masked, in pieces that end at a line, or inside a very long one where no secret is cut. */
export function* piecesOf(raw: string, mask: (text: string) => string): Generator<string, void> {
  for (let from = 0; from < raw.length; ) {
    let to = raw.lastIndexOf("\n", from + PIECE) + 1;
    if (raw.length - from <= PIECE) to = raw.length;
    else if (to <= from) to = lineEnd(raw, from + PIECE);
    if (to - from > LONG_LINE) to = cutInLine(raw, from + PIECE, mask);
    const whole = (at: number): boolean => at === 0 || at === raw.length || raw[at - 1] === "\n";
    yield whole(from) && whole(to) ? maskedLines(raw, from, to, mask) : mask(raw.slice(from, to));
    from = to;
  }
}

/** A place near `at` where both sides masked alone are the same as masked together. */
function cutInLine(raw: string, at: number, mask: (text: string) => string): number {
  for (let cut = at; cut > at - PIECE / 2; cut -= 509) {
    const left = raw.slice(cut - REACH, cut);
    const right = raw.slice(cut, cut + REACH);
    if (mask(left + right) === mask(left) + mask(right)) return cut;
  }
  throw new Error("no place to cut");
}

/**
 * The lines from `from` to `to` as they are when the lines around them are masked with them: the name of a value can stand
 * one line above it, and the lines of a private key say nothing alone.
 */
function maskedLines(
  raw: string,
  from: number,
  to: number,
  mask: (text: string) => string,
): string {
  const start = lineStart(raw, from - REACH);
  const end = lineEnd(raw, to + REACH);
  // The first line keeps the text from being read as one JSON value, whose lines would be drawn anew.
  const head = openKey(raw, start) ?? "·";
  const lines = mask(`${head}\n${raw.slice(start, end)}`).split("\n");
  const expected = countLineEnds(raw, start, end) + 2;
  // A key of several lines that became one word: the lines behind it move up, and nothing unmasked comes in.
  const missing = Math.max(0, expected - lines.length);
  const before = Math.max(1, countLineEnds(raw, start, from) + 1 - missing);
  const behind = countLineEnds(raw, to, end) + (raw[to - 1] === "\n" ? 1 : 0);
  const text = lines.slice(before, Math.max(before, lines.length - behind)).join("\n");
  return raw[to - 1] === "\n" ? `${text}\n` : text;
}

/** The newest lines of a command that runs, as many as the opened step shows. */
const LIVE_LINES = 20;
/** They are looked at this often at most. */
const LIVE_MS = 400;
const LIVE_KEPT = 4 * REACH;

/** A line without an end is shown when nothing came for this long: `Proceed? [y/N] ` waits for somebody. */
const QUIET_MS = 1_000;
/** The end of such a line can be the first half of a key. */
const LONG_WORD_AT_END = /(?=\S*[\p{L}\p{N}])\S{12,}$/u;

/** What came on one of the two streams of a command. Each is masked by itself, as in the end. */
interface Heard {
  /** Whole lines, and a row that is written over again and again up to its last `\r`. */
  kept: string;
  /** For each line end in `kept` when it came, counted over both streams. */
  order: number[];
  /** The first line of a private key that began before `kept`. */
  key: string | undefined;
  /** The line that has no end yet. */
  open: string;
  /** That line is too long: nothing of it is shown until it ends, for a part of it could be a part of a key. */
  skips: boolean;
  /** When something came last. */
  at: number;
}

/**
 * The newest lines of a command while it runs, masked with the text in front of them. A line that is still being written
 * is shown only once the command is quiet.
 */
export function liveLines(
  mask: (text: string) => string,
  show: (lines: readonly string[]) => void,
): OutputListener {
  const nothing = (): Heard => ({
    kept: "",
    order: [],
    key: undefined,
    open: "",
    skips: false,
    at: 0,
  });
  const streams = { stdout: nothing(), stderr: nothing() };
  let count = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let shownAt = 0;
  let ended = false;
  let isCut = false;
  const linesOfStream = (
    { kept, order, key, open, at }: Heard,
    withOpenLine: boolean,
  ): readonly { readonly at: number; readonly text: string }[] => {
    const end = withOpenLine ? open.replace(LONG_WORD_AT_END, "…") : "";
    if (kept === "" && end === "") return [];
    const text = withoutOldFrames(`${key ?? "·"}\n${kept}${end}`);
    const lines = mask(withoutSecrets(text)).split("\n");
    // A key of several lines can become one word: what is behind it keeps its place.
    const places = [...order, at];
    return lines
      .slice(1)
      .slice(-places.length)
      .map((line, index, all) => ({ at: places[places.length - all.length + index]!, text: line }));
  };
  const textUntilNow = (withOpenLine: boolean): string => {
    try {
      return [streams.stdout, streams.stderr]
        .flatMap((stream) => linesOfStream(stream, withOpenLine))
        .sort((left, right) => left.at - right.at)
        .map(({ text }) => text)
        .join("\n");
    } catch {
      return ""; // The keys are not known: nothing can be shown.
    }
  };
  const draw = (withOpenLine = false): void => {
    timer = undefined;
    shownAt = Date.now();
    const lines = lastLines(textUntilNow(withOpenLine), LIVE_LINES);
    if (lines.length > 0) show(lines);
  };
  const forget = (stream: Heard): void => {
    const from = lineEnd(stream.kept, stream.kept.length - LIVE_KEPT);
    const before = stream.key === undefined ? "" : `${stream.key}\n`;
    stream.key = openKey(before + stream.kept, before.length + from);
    stream.order = stream.order.slice(countLineEnds(stream.kept, 0, from));
    stream.kept = stream.kept.slice(from);
    isCut = true;
  };
  return {
    hear: (name, chunk) => {
      if (ended || chunk === "") return;
      const stream = streams[name];
      let text = stream.open + chunk;
      if (stream.skips) {
        const newline = chunk.indexOf("\n");
        if (newline === -1) return;
        text = `…${chunk.slice(newline)}`;
        stream.skips = false;
      }
      const end = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
      stream.open = text.slice(end);
      if (stream.open.length > LIVE_KEPT) {
        stream.open = "";
        stream.skips = true;
      }
      const whole = text.slice(0, end);
      for (let at = whole.indexOf("\n"); at !== -1; at = whole.indexOf("\n", at + 1))
        stream.order.push((count += 1));
      stream.at = count += 1;
      stream.kept += whole;
      if (stream.kept.length > 2 * LIVE_KEPT) forget(stream);
      clearTimeout(quiet);
      if (stream.open !== "") {
        quiet = setTimeout(draw, QUIET_MS, true);
        quiet.unref?.();
      }
      if (end === 0) return;
      timer ??= setTimeout(draw, Math.max(0, LIVE_MS - (Date.now() - shownAt)));
      timer.unref?.();
    },
    heard: () => {
      const text = textUntilNow(true).trimEnd();
      if (text === "") return undefined;
      return isCut ? `… The lines before these are not kept.\n${text}` : text;
    },
    end: () => {
      ended = true;
      clearTimeout(timer);
      clearTimeout(quiet);
    },
  };
}

const KEY_BEGINS = "-----BEGIN ";

/** The first line of a private key that is still open at `at`. */
export function openKey(raw: string, at: number): string | undefined {
  const begin = at <= 0 ? -1 : raw.lastIndexOf(KEY_BEGINS, at - 1);
  if (begin === -1 || begin >= at) return undefined;
  const head = /^-----BEGIN [A-Z ]*PRIVATE KEY-----/u.exec(raw.slice(begin, begin + 100))?.[0];
  if (head === undefined) return undefined;
  const end = raw.indexOf(head.replace("BEGIN", "END"), begin);
  return end === -1 || end >= at ? head : undefined;
}

/** Every secret in `text` hidden, each line of it by itself, so that the lines stay what they are. */
function withoutSecrets(text: string): string {
  const findings = scanSecretsAndPii(text).flatMap((finding) => {
    if (finding.class !== "secret" || finding.span === undefined) return [];
    const parts: (typeof finding)[] = [];
    let { start } = finding.span;
    for (const line of text.slice(start, finding.span.end).split("\n")) {
      if (line !== "") parts.push({ ...finding, span: { start, end: start + line.length } });
      start += line.length + 1;
    }
    return parts;
  });
  return findings.length === 0 ? text : redactFindings(text, findings);
}

/** A row that was written over again and again (`45%`, `50%` …) as it stood at the end. */
export function withoutOldFrames(text: string): string {
  if (!text.includes("\r")) return text;
  return text
    .split("\n")
    .map((line) => {
      const row = line.replace(/\r+$/u, "");
      return row.slice(row.lastIndexOf("\r") + 1);
    })
    .join("\n");
}

function lineStart(text: string, at: number): number {
  return at <= 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;
}

/** Behind the line break that follows `at`. */
function lineEnd(text: string, at: number): number {
  const newline = at >= text.length ? -1 : text.indexOf("\n", at);
  return newline === -1 ? text.length : newline + 1;
}

function countLineEnds(text: string, from: number, to: number): number {
  let found = 0;
  for (let at = text.indexOf("\n", from); at !== -1 && at < to; at = text.indexOf("\n", at + 1))
    found += 1;
  return found;
}
