import type { Interface } from "node:readline";
import type { Readable } from "node:stream";
import { stopForegroundJob } from "@omega/agent-harness/foreground-stop";

/** What a question in the terminal needs of its readline interface, also the one of `node:readline/promises`. */
interface LineReader {
  on(event: "SIGCONT" | "SIGTSTP" | "close", listener: () => void): unknown;
  emit(event: "SIGCONT"): unknown;
  pause(): unknown;
  resume(): unknown;
  prompt(preserveCursor?: boolean): void;
}

interface WaitingReads {
  /** What was read and waits is not handed on: it was typed for something else. */
  readonly drop: () => void;
  readonly end: () => void;
}

/**
 * What is read at a question waits for two turns of the event loop before anybody sees it. A process that was stopped finds
 * keys in the terminal that were typed meanwhile, such as an answer in one go behind `fg`, and Node can read them before it
 * tells SIGCONT. Nothing else says that it was stopped: Ctrl-Z does it, but so do `bg` with a read in the background, and
 * `kill -STOP`. `question` gives the one that is open, undefined while none is.
 */
function letReadsWait(
  input: Readable,
  question: () => unknown,
  handedOn: () => void,
): WaitingReads {
  const { emit } = input;
  let reads: { readonly read: string | Buffer; readonly at: unknown }[] = [];
  let turn: NodeJS.Immediate | undefined;
  let isOver = false;
  const handOn = (): void => {
    clearImmediate(turn);
    turn = undefined;
    // An answer to a question that is gone by now is none to the next one, and no message either.
    const current = question();
    reads = reads.filter(({ at }) => at === current);
    while (reads.length > 0 && !input.isPaused()) {
      const next = reads.shift();
      const now = question();
      if (now !== undefined && now !== current) continue; // the read before this one ended the question, and another one is open
      emit.call(input, "data", next?.read);
      handedOn();
    }
    // Nobody listens now, so the stream keeps the rest. Behind its end it cannot.
    for (const { read } of reads.splice(0).reverse()) if (!input.readableEnded) input.unshift(read);
  };
  const waiting = (event: string | symbol, ...values: unknown[]): boolean => {
    const at = event === "data" && !isOver ? question() : undefined;
    if (at !== undefined) {
      reads.push({ read: values[0] as string | Buffer, at });
      turn ??= setImmediate(() => {
        turn = setImmediate(handOn);
      });
      return true;
    }
    if ((event === "data" || event === "end") && reads.length > 0) handOn();
    const isHeard = emit.call(input, event, ...values);
    if (event === "data") handedOn();
    return isHeard;
  };
  Object.assign(input, { emit: waiting });
  return {
    drop: () => {
      reads = [];
    },
    end: () => {
      isOver = true;
      reads = [];
      clearImmediate(turn);
      if (input.emit === waiting) Object.assign(input, { emit }); // else somebody put his own over it, and it only passes on
    },
  };
}

/** What a terminal has more than another stream. */
interface TerminalMode {
  readonly isTTY?: boolean;
  readonly isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
}

/** Single keys once more, for a terminal that sent them before a stop. */
function keysAgain(input: TerminalMode | undefined): void {
  if (input?.isRaw !== true) return;
  // Node skips a mode it believes is set already, so switch it off first.
  input.setRawMode?.(false);
  input.setRawMode?.(true);
}

/** Readline has them, its types do not name them. */
const streams = (readline: LineReader) =>
  readline as {
    readonly input?: Readable & TerminalMode;
    readonly output?: NodeJS.WritableStream;
  };

/**
 * For a question that is asked again after a stop, whatever stopped the program. `forget` runs as soon as the stop is told,
 * for what was read before. `ask` runs a moment later, and once: two stops can be told one after the other.
 *
 * The terminal is set again in between. In the background the system stops a program that does so until `fg`, like every
 * program that fills the screen. Without that it would run on there after `bg`, and a shell sends no signal to a job that
 * runs: nothing would tell that the next keys were typed behind `fg`. Returns what ends this.
 */
export function onceMoreAfterStop(
  input: TerminalMode | undefined,
  forget: () => void,
  ask: () => void,
): () => void {
  let isDue = false;
  const onContinue = (): void => {
    forget();
    keysAgain(input);
    if (isDue) return;
    isDue = true;
    setImmediate(() =>
      setImmediate(() => {
        isDue = false;
        ask();
      }),
    );
  };
  process.on("SIGCONT", onContinue);
  return () => {
    process.off("SIGCONT", onContinue);
  };
}

/**
 * Ctrl-Z stops the whole job. Readline's own Ctrl-Z stops this process alone: under `npx`, or a script that waits for
 * Omega, the shell does not come back then, and the terminal takes nothing until a second Ctrl-Z. Readline leaves the
 * rest of its work to whoever listens, so that is done here too, and the terminal sends single keys again also where the
 * system drops the stop: in line mode it would show what is typed at a hidden question.
 */
function stopWholeJob(readline: LineReader): void {
  const { input } = streams(readline);
  const waiting = new Set<() => void>();
  let isClosed = false;
  readline.on("SIGTSTP", () => {
    let turn: NodeJS.Immediate | undefined;
    const goesOn = (): void => {
      clearImmediate(turn);
      process.off("SIGCONT", goesOn);
      waiting.delete(goesOn);
      if (isClosed) return;
      readline.pause();
      readline.emit("SIGCONT");
      readline.prompt(true); // writes the line again
    };
    waiting.add(goesOn);
    process.once("SIGCONT", goesOn);
    input?.setRawMode?.(false);
    stopForegroundJob();
    input?.setRawMode?.(true);
    // The signal that the process runs again is told in the next turn. Without one the stop was dropped.
    turn = setImmediate(() => {
      turn = setImmediate(goesOn);
    });
  });
  readline.on("close", () => {
    isClosed = true;
    for (const goesOn of waiting) goesOn();
  });
}

/** {@link goOnAfterStop}, and the reads that wait. `onKeyBehindStop`: a key in one piece with Ctrl-Z, the stop comes after it. */
function goOn(
  readline: LineReader,
  question: (() => unknown) | undefined,
  onKeyBehindStop?: () => void,
): WaitingReads | undefined {
  const { input } = streams(readline);
  let isBehindStop = false;
  const onKey = (_: unknown, key?: { readonly ctrl?: boolean; readonly name?: string }): void => {
    if (key?.ctrl === true && key.name === "z") isBehindStop = true;
    if (isBehindStop) onKeyBehindStop?.();
  };
  // On Windows Ctrl-Z stops nothing, and readline sends no signal for it: no key there stands behind a stop.
  if (process.platform !== "win32") input?.on("keypress", onKey);
  // Nobody types into a pipe, and keys do not wait there for a program that was stopped.
  const reads =
    input?.isTTY === true && question !== undefined
      ? letReadsWait(input, question, () => {
          isBehindStop = false;
        })
      : undefined;
  stopWholeJob(readline);
  readline.on("SIGCONT", () => {
    readline.resume();
  });
  // After a stop that was not Ctrl-Z the shell left the terminal in line mode, where it shows what is typed at a hidden question.
  const onContinue = (): void => keysAgain(input);
  process.on("SIGCONT", onContinue);
  readline.on("close", () => {
    process.off("SIGCONT", onContinue);
    input?.off("keypress", onKey);
    reads?.end();
  });
  return reads;
}

/**
 * Lets a question go on after Ctrl-Z and `fg`. Readline pauses its input when the process runs again and leaves it to its
 * owner to go on. Without that nothing is read any more, and a program with nothing else to do ends without a word.
 * With `question`, which gives the open one, what was read at it before Node tells of the stop comes after that: whoever
 * listens for SIGCONT knows of the stop first.
 */
export function goOnAfterStop<Reader extends LineReader>(
  readline: Reader,
  question?: () => unknown,
): Reader {
  goOn(readline, question);
  return readline;
}

/**
 * Other programs wrote on the screen while the process was stopped, and a yes counts only for what stands there. So the
 * open question is written again, and its prompt behind it. `question` gives what writes it, undefined while none is open.
 */
export function askAgainAfterStop(
  readline: Interface,
  question: () => (() => void) | undefined,
): void {
  let isClosed = false;
  // The answer begins anew, without what was typed before the stop.
  const forget = (): void => {
    if (question() !== undefined) Object.assign(readline, { line: "", cursor: 0 });
  };
  const ask = (): void => {
    const write = isClosed ? undefined : question();
    if (write === undefined) return;
    process.stdout.write("\n  Stopped. Please answer again:\n");
    write();
    Object.assign(readline, { prevRows: 0 }); // else readline goes up into the question for its own last prompt
    readline.prompt(true);
  };
  const end = onceMoreAfterStop(streams(readline).input, forget, ask);
  readline.once("close", () => {
    isClosed = true;
    end();
  });
}

const NOT_ANSWERED =
  "Stopped while this question was open. What it asks about may be off the screen now, so it is not answered.";

/**
 * {@link goOnAfterStop} for a command that asks once about text it wrote before. It does not ask again: the answer is
 * empty, which is never a yes, and the command says what that means. `isOpen`: whether the question is open now.
 */
export function noAnswerAfterStop<
  Reader extends LineReader & Pick<Interface, "write" | "terminal"> & { readonly closed?: boolean },
>(readline: Reader, isOpen: () => boolean = () => true): Reader {
  const forgetLine = (): void => {
    Object.assign(readline, { line: "", cursor: 0 });
  };
  // Keys in one piece with Ctrl-Z are no answer either.
  const reads = goOn(readline, () => (isOpen() ? readline : undefined), forgetLine);
  let isDue = false;
  // Not the event of readline, which it has only for a stop by its own Ctrl-Z.
  const onContinue = (): void => {
    if (isDue || readline.closed === true || !isOpen()) return; // two stops can be told at once
    isDue = true;
    reads?.drop();
    // Behind the prompt that readline writes once more, and before the next key is read.
    process.nextTick(() => {
      isDue = false;
      if (readline.closed === true || !isOpen()) return;
      // Where the question stands: the output of the command may be a file.
      (streams(readline).output ?? process.stdout).write(`\n${NOT_ANSWERED}\n`);
      forgetLine(); // by its keys readline would write the question once more
      // Without a terminal behind its output, as in `| tee log`, readline knows no keys.
      if (readline.terminal) readline.write(null, { name: "return" });
      else readline.write("\n");
    });
  };
  process.on("SIGCONT", onContinue);
  readline.on("close", () => process.off("SIGCONT", onContinue));
  return readline;
}

/**
 * {@link goOnAfterStop} for a reader that asks one question after the other, some of them for a yes. The open one is asked
 * anew after a stop: nothing that was typed before it, or meanwhile for the shell, is a part of the answer. `question`
 * gives what writes the open question where its prompt does not say it, undefined while none is open.
 */
export function askAnewAfterStop<Reader extends Interface>(
  readline: Reader,
  question: () => (() => void) | undefined,
): Reader {
  const forgetLine = (): void => {
    Object.assign(readline, { line: "", cursor: 0 });
  };
  const reads = goOn(readline, question, forgetLine);
  const forget = (): void => {
    if (question() === undefined) return;
    reads?.drop();
    forgetLine();
  };
  let isClosed = false;
  const end = onceMoreAfterStop(streams(readline).input, forget, () => {
    const write = isClosed ? undefined : question();
    if (write === undefined) return;
    forget();
    process.stdout.write("\n  Stopped. Please answer again:\n");
    write();
    Object.assign(readline, { prevRows: 0 }); // else readline goes up into what was written before
    readline.prompt(true);
  });
  readline.once("close", () => {
    isClosed = true;
    end();
  });
  return readline;
}
