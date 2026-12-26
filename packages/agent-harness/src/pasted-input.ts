import { randomInt } from "node:crypto";
import { writeSync } from "node:fs";
import { createInterface, type Interface, type Key } from "node:readline";
import { Writable } from "node:stream";
import { isatty } from "node:tty";
import { goOnAfterStop, type StopHandlers, stopForegroundJob } from "./foreground-stop.js";

export { goOnAfterStop, type StopHandlers, stopForegroundJob };

/**
 * Pasted text for the readline prompts of line-mode chat, `omega-agents` and the commands that ask a question. Readline
 * submits at every line break, so a pasted block became one model turn per line and could answer whatever question was
 * open. Here a paste is collected whole and handed over as one text.
 */

/** The editing state readline keeps on the live interface, plus the key handler Node's own REPL also replaces. */
type PasteEditor = Omit<Interface, "line" | "cursor"> & {
  line: string;
  cursor: number;
  historyIndex: number;
  readonly history: string[];
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
  clearLine(): void;
  _ttyWrite(text: string | undefined, key: Key | undefined): void;
};

/** What {@link attachPasteInput} hands over for one paste. */
export interface PastedText {
  /** Line breaks are `\n`; control characters and trailing line breaks are removed. */
  readonly text: string;
  /**
   * The terminal sent no paste markers and the block ended with a line break, so no Enter will follow. This may also
   * be typing or a script that arrived in one read.
   */
  readonly entered: boolean;
  /** The terminal marked it as a paste. */
  readonly marked: boolean;
}

/** What a prompt does with a paste, and whether a question is open at it. */
export interface PasteHandlers {
  /** A paste for the line being edited. */
  readonly onPaste: (paste: PastedText) => void;
  /** Identifies the question that is open, `undefined` while a prompt is being composed. A new question is a new object. */
  readonly openQuestion: () => object | undefined;
  /**
   * A pasted block a question did not take. The answer line is already empty; the caller reports it. `early`: the
   * block began before the question was open.
   */
  readonly onRefused: (text: string, early: boolean) => void;
  /** Only typing answers a question: a pasted value of one line is refused like a block. */
  readonly typedAnswersOnly?: boolean;
}

/** The paste reader attached to one readline interface. */
export interface PasteInput {
  /** A paste is still arriving: its keys are not commands. */
  active(): boolean;
  /** Ask for paste markers again after something else used the terminal. */
  refresh(): void;
}

/** Input that arrives closer together than this is one block. An answer is taken once nothing followed it this long. */
const QUIET_MS = 100;
/** A marked paste whose end marker was lost is handed over after this silence, so the prompt cannot stay stuck. */
const LOST_END_MARKER_MS = 2_000;

/** Runs `done` after `ms` of silence. Input already waiting in the terminal is read before that, however late the timer was. */
function silence(): { wait(ms: number, done: () => void): void; stop(): void } {
  let timer: NodeJS.Timeout | undefined;
  let afterReads: NodeJS.Immediate | undefined;
  const stop = (): void => {
    clearTimeout(timer);
    clearImmediate(afterReads);
  };
  return {
    wait: (ms, done) => {
      stop();
      timer = setTimeout(() => {
        afterReads = setImmediate(done);
      }, ms);
    },
    stop,
  };
}

interface Block {
  marked: boolean;
  /** The end marker arrived. */
  ended: boolean;
  raw: string;
  /** The question that was open when the block started. */
  readonly question: object | undefined;
  /** It began as one whole line ({@link isLine}), so a key that is not text still belongs to the prompt. */
  readonly line?: boolean;
  /** Enter on an answer: it is taken if only line breaks follow within the quiet time. */
  held?: Key | undefined;
}

/** What the terminal is in the middle of sending. It outlives one readline interface: each question may open its own. */
interface TerminalInput {
  block: Block | undefined;
  /** A marked paste went silent without its end marker, so later input may still be the rest of it. */
  unfinished: boolean;
  /** Input since the last line break that a question withheld while a paste is unfinished. */
  withheld: string;
  /** Everything withheld since the paste went silent, kept if its end does arrive. */
  rest: string;
  /** What to type to answer although the paste never ended, and the question it was shown at. */
  release: { readonly code: string; readonly question: object } | undefined;
  /** When a read last ended a line, and the question open then. */
  lineEndedAt: number;
  lineEndedFor: object | undefined;
  /** The current read is Ctrl-C, or Ctrl-D at a question, and nothing else. */
  interrupt: boolean;
}

const terminals = new WeakMap<object, TerminalInput>();

function terminalInput(input: object): TerminalInput {
  let state = terminals.get(input);
  if (state === undefined) {
    state = {
      block: undefined,
      unfinished: false,
      withheld: "",
      rest: "",
      release: undefined,
      lineEndedAt: Number.NEGATIVE_INFINITY,
      lineEndedFor: undefined,
      interrupt: false,
    };
    terminals.set(input, state);
  }
  return state;
}

/** Printable text, a tab or a line break. Escape sequences and other control characters are left out of a paste. */
function isPastedText(sequence: string): boolean {
  const code = sequence.charCodeAt(0);
  return code === 9 || code === 10 || code === 13 || (code >= 32 && code < 127) || code >= 160;
}

const plainText = (raw: string): string => raw.replace(/\r\n?/g, "\n").replace(/\n+$/, "");

/**
 * Text and its line break in one read: a line typed quickly, or the start of a paste that a slow connection cut right
 * there. Such a line is taken once nothing followed it.
 */
const isLine = (read: string): boolean => /^[^\u0000-\u001f\u007f-\u009f]{2,}[\r\n]+$/.test(read);

/** One read that holds a line break and then more text is a block, not a key press. Escape sequences are not text. */
function isBlock(read: string): boolean {
  const unmarked = read.split("\u001b[200~", 1)[0]!;
  return /[\r\n][^\r\n]/.test(
    unmarked.replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]?|O[^\r\n]?|[^\r\n])?/g, ""),
  );
}

/**
 * Take over pastes on `rl` until it closes, and ask the terminal to mark them. Every other key still reaches readline,
 * and a line that holds line breaks is submitted by Enter as one `line` event.
 *
 * While a question is open, a pasted block does not answer it: Enter counts once the terminal has been quiet for
 * {@link QUIET_MS} (an unmarked block that pauses for longer looks like typing), and a marked paste that has not ended
 * keeps withholding input. If its end marker never
 * comes, the operator types a code that is made up then and shown on screen, which an earlier paste cannot know. The
 * code only opens the question for typing again.
 */
export function attachPasteInput(rl: Interface, handlers: PasteHandlers): PasteInput {
  const editor = rl as PasteEditor;
  const readlineKey = editor._ttyWrite.bind(editor);
  const mode = holdPasteMode();
  const { openQuestion } = handlers;
  const state = terminalInput(editor.input);
  const { wait: whenQuiet, stop: stopWaiting } = silence();

  const refuse = (raw: string, early: boolean): void => {
    const text = plainText(raw);
    editor.clearLine();
    if (text.length > 0) handlers.onRefused(text, early);
    else rl.prompt(true);
  };
  const finish = (): void => {
    stopWaiting();
    const block = state.block;
    if (block === undefined) return;
    state.block = undefined;
    const current = openQuestion();
    if (block.held !== undefined) {
      if (current !== block.question) return; // the question it answered is gone
      if (editor.line.includes("\n")) submitEditedLine(rl);
      else readlineKey(block.held.sequence, block.held);
      return;
    }
    const lost = block.marked && !block.ended;
    if (lost)
      Object.assign(state, { unfinished: true, withheld: "", rest: "", release: undefined });
    const text = plainText(block.raw);
    if (current !== undefined) {
      // One pasted value may be an answer, once the operator presses Enter on it.
      const oneValue =
        handlers.typedAnswersOnly !== true &&
        block.marked &&
        !lost &&
        block.question === current &&
        !text.includes("\n");
      if (!oneValue) refuse(block.raw, block.question !== current);
      else if (text.length > 0) handlers.onPaste({ text, entered: false, marked: true });
      if (lost) showRelease(current);
      return;
    }
    const entered =
      !block.marked && !block.ended && block.question === undefined && /[\r\n]$/.test(block.raw);
    if (text.length > 0) handlers.onPaste({ text, entered, marked: block.marked });
  };
  const waitForMore = (): void => {
    const block = state.block;
    if (block !== undefined)
      whenQuiet(block.marked && !block.ended ? LOST_END_MARKER_MS : QUIET_MS, finish);
    else if (state.unfinished && openQuestion() !== undefined) whenQuiet(QUIET_MS, checkRelease);
  };

  const showRelease = (current: object): void => {
    const code = String(randomInt(1_000, 10_000));
    state.withheld = "";
    state.release = { code, question: current };
    editor.clearLine(); // below a question of several rows, where the next prompt does not cover it
    editor.output.write(
      `  The end of the paste has not arrived, so input is not used as an answer yet.\n  To answer now, type ${code} and press Enter (it is not shown as you type).\n`,
    );
    rl.prompt(true);
  };
  const checkRelease = (): void => {
    const current = openQuestion();
    if (!state.unfinished || current === undefined) return;
    const entered = /[\r\n]/.test(state.withheld);
    if (state.release?.question === current && !entered) return;
    if (state.release?.question === current && plainText(state.withheld) === state.release.code) {
      state.unfinished = false;
      state.withheld = "";
      state.release = undefined;
      editor.clearLine();
      editor.output.write("  You can answer now.\n");
      rl.prompt(true);
      return;
    }
    showRelease(current); // a new code each time, so a paste cannot work through them
  };

  // Runs before readline decodes the same read.
  const onData = (chunk: Buffer | string): void => {
    const read = typeof chunk === "string" ? chunk : chunk.toString("latin1");
    const current = openQuestion();
    const now = performance.now();
    const continues = now - state.lineEndedAt < QUIET_MS && state.lineEndedFor !== current;
    if (/[\r\n]/.test(read)) Object.assign(state, { lineEndedAt: now, lineEndedFor: current });
    state.interrupt = read === "\u0003" || (read === "\u0004" && current !== undefined);
    if (state.block === undefined && !state.interrupt) {
      // A question opened in the middle of a block: the rest of the block is not its answer.
      if (current !== undefined && continues && !state.unfinished) {
        state.block = { marked: false, ended: false, raw: "", question: undefined };
      } else if (current === undefined && (isLine(read) || isBlock(read))) {
        state.block = {
          marked: false,
          ended: false,
          raw: "",
          question: undefined,
          line: isLine(read),
        };
      }
    }
    if (!state.interrupt) waitForMore();
  };
  editor.input.prependListener("data", onData);

  const pasteStart = (): void => {
    const current = openQuestion();
    state.unfinished = false;
    state.withheld = "";
    if (state.block !== undefined && current !== undefined) {
      Object.assign(state.block, { marked: true, ended: false, held: undefined });
    } else {
      finish();
      state.block = { marked: true, ended: false, raw: "", question: current };
    }
    waitForMore();
  };
  const pasteEnd = (): void => {
    const current = openQuestion();
    if (state.unfinished) {
      state.unfinished = false;
      state.withheld = "";
      state.release = undefined;
      if (current !== undefined)
        state.block ??= { marked: true, ended: true, raw: state.rest, question: undefined };
    }
    if (state.block === undefined) return;
    Object.assign(state.block, { ended: true, held: undefined });
    if (current === undefined) finish();
    else waitForMore();
  };

  editor._ttyWrite = (text, key) => {
    const name = key?.name;
    const enter = name === "return" || name === "enter";
    const block = state.block;
    if (key?.sequence === undefined) {
      readlineKey(text, key); // `rl.write()`: Omega editing the line itself
    } else if (name === "paste-start") {
      pasteStart();
    } else if (name === "paste-end") {
      pasteEnd();
    } else if (
      state.interrupt &&
      (block === undefined || !block.marked || block.ended || openQuestion() !== undefined)
    ) {
      // Pressed on its own it always works, and never answers anything.
      stopWaiting();
      state.block = undefined;
      readlineKey(text, key);
    } else if (block?.line === true && !block.marked && !isPastedText(key.sequence)) {
      finish();
      readlineKey(text, key);
    } else if (block !== undefined) {
      if (isPastedText(key.sequence)) block.raw += key.sequence;
      if (!enter) block.held = undefined;
    } else if (state.unfinished && openQuestion() !== undefined) {
      if (name === "backspace") {
        state.withheld = state.withheld.slice(0, -1);
      } else if (isPastedText(key.sequence)) {
        state.withheld += key.sequence;
        state.rest += key.sequence;
      }
    } else if (enter && openQuestion() !== undefined) {
      state.block = {
        marked: false,
        ended: false,
        raw: `${editor.line}\n`,
        question: openQuestion(),
        held: key,
      };
      waitForMore();
    } else if (enter && editor.line.includes("\n")) {
      submitEditedLine(rl);
    } else {
      readlineKey(text, key);
    }
  };
  goOnAfterStop(rl, editor.input as Partial<NodeJS.ReadStream>, {
    onStop: () => mode.pause(),
    onContinue: (byKey) => {
      // Not over the output of a turn: there only Ctrl-Z itself shows the prompt again.
      if (byKey || openQuestion() !== undefined) rl.emit("SIGCONT");
      else mode.refresh();
    },
  });
  rl.on("SIGCONT", () => {
    mode.refresh();
    rl.prompt(true);
  });
  rl.once("close", () => {
    stopWaiting();
    if (state.block?.marked !== true || state.block.ended) state.block = undefined;
    editor.input.removeListener("data", onData);
    mode.release();
  });
  waitForMore();
  return {
    active: () => state.block !== undefined || (state.unfinished && openQuestion() !== undefined),
    refresh: () => {
      mode.refresh();
      if (state.block === undefined) waitForMore();
    },
  };
}

/** Pastes at a prompt that takes a message: a block of several lines is one line that holds line breaks. */
export function takePastesAsText(rl: Interface): void {
  attachPasteInput(rl, {
    openQuestion: () => undefined,
    onRefused: () => undefined,
    onPaste: ({ text, entered }) => {
      insertPaste(rl, text);
      if (entered) submitEditedLine(rl);
    },
  });
}

/** Put pasted text into the line being edited, as if typed, without submitting it. */
export function insertPaste(rl: Interface, text: string): void {
  const editor = rl as PasteEditor;
  editor.line = editor.line.slice(0, editor.cursor) + text + editor.line.slice(editor.cursor);
  editor.cursor += text.length;
  editor.prompt(true);
}

/** Enter for a line that may hold line breaks. Readline's own Enter rewrites them for history in newer Node releases. */
export function submitEditedLine(rl: Interface): void {
  const editor = rl as PasteEditor;
  const line = editor.line;
  editor.clearLine();
  if (editor.history[0] !== line) editor.history.unshift(line);
  editor.historyIndex = -1;
  rl.emit("line", line);
}

/** How long the terminal must stay quiet before a question is shown, and the longest wait for that. */
export const QUIET_INPUT_MS = 60;
const QUIET_INPUT_LIMIT_MS = 1_000;
/**
 * Drop what was typed before a question is on the screen: it cannot be an answer to it. Resolves `false` when Ctrl-C or
 * Ctrl-D was among it, which answers nothing. `keepRaw` leaves the terminal in raw mode for the question that follows at
 * once: in line mode a Ctrl-D typed between the two would be lost, and a Ctrl-C would end the process without its last words.
 */
export async function typedNothingToStop(
  input: NodeJS.ReadStream,
  quietMs: number = QUIET_INPUT_MS,
  keepRaw = false,
  onDropped?: (text: string) => void,
): Promise<boolean> {
  return await dropUntilQuiet(input, { quietMs, keepRaw, onDropped, limited: true });
}

/** Without `limited` only silence, Ctrl-C, Ctrl-D or `signal` ends the wait, so input that is still arriving never does. */
async function dropUntilQuiet(
  input: NodeJS.ReadStream,
  options: {
    readonly quietMs: number;
    readonly keepRaw: boolean;
    readonly limited: boolean;
    readonly onDropped?: ((text: string) => void) | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<boolean> {
  if (input.isTTY !== true) return true;
  const { quietMs, keepRaw, onDropped, signal } = options;
  let stopped = false;
  await new Promise<void>((resolve) => {
    const quiet = silence();
    let limit: NodeJS.Timeout | undefined;
    const startLimit = (): void => {
      limit ??= setTimeout(finish, QUIET_INPUT_LIMIT_MS);
    };
    quiet.wait(quietMs, finish);
    if (options.limited) startLimit();
    function drop(chunk: Buffer | string): void {
      const text = chunk.toString();
      if (/[\u0003\u0004]/u.test(text)) {
        stopped = true;
        startLimit();
      }
      // Still arriving when the question opens, it is a block that began before it.
      if (/[\r\n]/.test(text))
        Object.assign(terminalInput(input), {
          lineEndedAt: performance.now(),
          lineEndedFor: undefined,
        });
      onDropped?.(text);
      quiet.wait(quietMs, finish);
    }
    function finish(): void {
      quiet.stop();
      clearTimeout(limit);
      signal?.removeEventListener("abort", finish);
      input.off("data", drop);
      input.pause();
      if (stopped || !keepRaw) input.setRawMode(false);
      resolve();
    }
    // Raw mode also hands over a line that has no Enter yet, which would otherwise be the start of the answer.
    input.setRawMode(true);
    input.on("data", drop);
    input.resume();
    if (signal?.aborted) finish();
    else signal?.addEventListener("abort", finish, { once: true });
  });
  return !stopped;
}

/**
 * `output` for a prompt that shows each key as it is typed. Omega's secret masking holds back letters and digits until
 * something else follows them, and a cursor move ends in such a run (`ESC[14G`): what is typed next would not be seen
 * until Enter. A shift-in, "use the normal characters", after every write changes nothing and ends the run.
 */
export function echoAtOnce(output: NodeJS.WritableStream): NodeJS.WritableStream {
  if (!isTerminal(output)) return output;
  const echo = new Writable({
    write(chunk, _encoding, done) {
      output.write(`${chunk}\u000f`);
      done();
    },
  });
  return Object.defineProperty(echo, "columns", {
    get: () => (output as Partial<NodeJS.WriteStream>).columns,
  });
}

const isTerminal = (output: NodeJS.WritableStream): boolean =>
  (output as Partial<NodeJS.WriteStream>).isTTY === true;

const IGNORED = "  Pasted input was ignored. Type your answer and press Enter.\n";

/**
 * Ask one question at the terminal, outside the chat, and return the line typed after it was shown. A paste and a line
 * sent before the question are reported and leave it open. Rejects like `readline/promises`: with "Aborted with Ctrl+C"
 * or "Aborted with Ctrl+D", and when `signal` aborts. Only for a terminal: piped input keeps its own plain reader.
 *
 * When `output` is not the terminal, such as a log file, the terminal keeps its own line editing, echo and Ctrl-C, and
 * the end of input leaves the question open, also as `readline/promises` does. With `endsWithInput` the end of input
 * rejects there too; with `ownEditor` the line is edited here all the same.
 */
export async function readTypedAnswer(
  question: string,
  options: {
    readonly output?: NodeJS.WritableStream;
    readonly signal?: AbortSignal;
    readonly ownEditor?: boolean;
    readonly endsWithInput?: boolean;
  } = {},
): Promise<string> {
  const input = process.stdin;
  const shown = options.output ?? process.stdout;
  const plain = options.ownEditor !== true && !isTerminal(shown);
  const output = echoAtOnce(shown);
  const { signal } = options;
  let dropped = "";
  const onDropped = (text: string): void => {
    dropped += text;
  };
  // The line editor knows a block that is still arriving when it opens; without it the question waits for the end.
  const go = plain
    ? await dropUntilQuiet(input, {
        quietMs: QUIET_MS,
        keepRaw: false,
        limited: false,
        onDropped,
        signal,
      })
    : await typedNothingToStop(input, QUIET_INPUT_MS, true, onDropped);
  if (!go) throw aborted(`Aborted with ${dropped.includes("\u0003") ? "Ctrl+C" : "Ctrl+D"}`);
  if (/[\r\n]/.test(dropped))
    output.write(
      "  A line sent before this question was ready is not taken as an answer. Type your answer and press Enter.\n",
    );
  if (plain) {
    for (;;) {
      output.write(question);
      const line = await readPlainLine(input, output, signal, options.endsWithInput === true);
      if (line !== undefined) return line;
      output.write(IGNORED);
    }
  }
  const rl = createInterface({ input, output, terminal: true, historySize: 0 });
  const onAbort = (): void => rl.close();
  try {
    return await new Promise<string>((resolve, reject) => {
      // The first of these wins; closing the reader comes last in all of them.
      let ended = false;
      const stop = (message: string): void => {
        if (ended) return;
        ended = true;
        output.write("\n"); // what follows starts on its own line
        reject(aborted(message));
      };
      rl.once("SIGINT", () => stop("Aborted with Ctrl+C"));
      rl.once("close", () =>
        stop(signal?.aborted ? "The operation was aborted" : "Aborted with Ctrl+D"),
      );
      const open = {};
      const ignored = (): void => {
        output.write(IGNORED);
        rl.prompt(true);
      };
      attachPasteInput(rl, {
        openQuestion: () => open,
        onPaste: ignored,
        onRefused: ignored,
        typedAnswersOnly: true,
      });
      rl.question(question, (answer) => {
        ended = true;
        resolve(answer);
      });
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
  } finally {
    signal?.removeEventListener("abort", onAbort);
    rl.close();
  }
}

/** One line of a terminal in line mode, `undefined` when more came with it, also text that has no Enter yet. */
async function readPlainLine(
  input: NodeJS.ReadStream,
  output: NodeJS.WritableStream,
  signal: AbortSignal | undefined,
  endsWithInput: boolean,
): Promise<string | undefined> {
  const rl = createInterface({ input, terminal: false });
  const quiet = silence();
  const lines: string[] = [];
  let more = false;
  const withdrawn = (): Error => {
    output.write("\n");
    return aborted("The operation was aborted");
  };
  let onRead = (_chunk: Buffer | string): void => {};
  let onAbort = (): void => {};
  await new Promise<void>((resolve, reject) => {
    rl.on("line", (line) => lines.push(line));
    let answered = false;
    // Readline has already taken the lines out of the same read. Text after them, and every further read, is a block.
    onRead = (chunk) => {
      if (lines.length === 0) return;
      more = answered || !/[\r\n]$/.test(String(chunk));
      answered = true;
      quiet.wait(QUIET_MS, resolve);
    };
    input.on("data", onRead);
    rl.once("close", () => {
      if (endsWithInput && lines.length === 0) reject(aborted("Aborted with Ctrl+D"));
    });
    onAbort = () => reject(withdrawn());
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  }).finally(() => {
    quiet.stop();
    signal?.removeEventListener("abort", onAbort);
    input.off("data", onRead);
    rl.close();
  });
  let rest = "";
  const go = await dropUntilQuiet(input, {
    quietMs: QUIET_MS,
    keepRaw: false,
    limited: false,
    onDropped: (text) => {
      rest += text;
    },
    signal,
  });
  if (!go) throw aborted(`Aborted with ${rest.includes("\u0003") ? "Ctrl+C" : "Ctrl+D"}`);
  if (signal?.aborted) throw withdrawn();
  return lines.length === 1 && !more && rest === "" ? lines[0] : undefined;
}

/** The error `readline/promises` rejects with. */
const aborted = (message: string): Error =>
  Object.assign(new Error(message), { name: "AbortError", code: "ABORT_ERR" });

const PASTE_MODE_ON = "\u001b[?2004h";
const PASTE_MODE_OFF = "\u001b[?2004l";
/**
 * Not SIGHUP: the terminal is gone then, and with a listener readline fails on the closed terminal (a crash, exit
 * status 1) before the signal ends the process.
 */
const FATAL_SIGNALS = ["SIGINT", "SIGTERM"] as const;
let pasteModeHolders = 0;

/** Written to the terminal itself: the secret-masking stdout wrapper can hold back the end of the sequence. */
function writePasteMode(sequence: string): void {
  // Standard output can be a file while the question is on standard error.
  const fd = [process.stdout.fd, process.stderr.fd].find((candidate) => isatty(candidate));
  if (fd === undefined) return;
  try {
    writeSync(fd, sequence);
  } catch {
    // The terminal is gone.
  }
}

const pasteModeOff = (): void => writePasteMode(PASTE_MODE_OFF);

/** With no other listener the signal ends the process without an `exit` event: restore the terminal, then let it. */
const onFatalSignal = (signal: NodeJS.Signals): void => {
  if (process.listenerCount(signal) > 1) return;
  pasteModeOff();
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  process.removeListener(signal, onFatalSignal);
  process.kill(process.pid, signal);
};

/** Ask the terminal to mark pastes until the returned function is called or the process ends, however it ends. */
function holdPasteMode(): { pause(): void; refresh(): void; release(): void } {
  if (pasteModeHolders === 0) {
    process.on("exit", pasteModeOff);
    for (const signal of FATAL_SIGNALS) process.on(signal, onFatalSignal);
  }
  pasteModeHolders += 1;
  writePasteMode(PASTE_MODE_ON);
  let held = true;
  return {
    pause: pasteModeOff,
    refresh() {
      if (held) writePasteMode(PASTE_MODE_ON);
    },
    release() {
      if (!held) return;
      held = false;
      pasteModeHolders -= 1;
      if (pasteModeHolders > 0) return;
      pasteModeOff();
      process.removeListener("exit", pasteModeOff);
      for (const signal of FATAL_SIGNALS) process.removeListener(signal, onFatalSignal);
    },
  };
}
