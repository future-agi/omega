import type { Interface } from "node:readline";

/** What a question in the terminal needs of its readline interface, also the one of `node:readline/promises`. */
interface LineReader {
  on(event: "SIGCONT" | "close", listener: () => void): unknown;
  resume(): unknown;
}

/**
 * Lets a question go on after Ctrl-Z and `fg`. Readline pauses its input when the process runs again and leaves it to its
 * owner to go on. Without that nothing is read any more, and a program with nothing else to do ends without a word.
 * `onHeld` runs at Ctrl-Z, and at each key that was read in one piece with it and so comes before the stop is known.
 */
export function goOnAfterStop<Reader extends LineReader>(readline: Reader, onHeld?: () => void): Reader {
  // Readline has it, its types do not name it.
  const { input } = readline as { readonly input?: NodeJS.ReadableStream };
  let turn: NodeJS.Immediate | undefined;
  // Keys typed behind `fg` are here as soon as the process runs again, and Node can read them before it tells SIGCONT. They
  // wait until it has had the turn for that. No longer: a process without a shell behind it is not stopped at all.
  const holdKeys = (_: unknown, key?: { readonly ctrl?: boolean; readonly name?: string }): void => {
    if (key?.ctrl === true && key.name === "z") {
      clearImmediate(turn);
      input?.pause();
      turn = setImmediate(() => {
        turn = setImmediate(() => {
          turn = undefined;
          input?.resume();
        });
      });
    }
    if (turn !== undefined) onHeld?.();
  };
  input?.on("keypress", holdKeys);
  const letGo = (): void => {
    clearImmediate(turn);
    turn = undefined;
  };
  readline.on("SIGCONT", () => {
    letGo();
    readline.resume();
  });
  readline.on("close", () => {
    letGo();
    input?.off("keypress", holdKeys);
  });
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
  const ask = (): void => {
    const write = question();
    if (write === undefined) return;
    process.stdout.write("\n  Stopped. Please answer again:\n");
    write();
    Object.assign(readline, { prevRows: 0 }); // else readline goes up into the question for its own last prompt
    readline.prompt(true);
  };
  process.on("SIGCONT", ask);
  readline.once("close", () => process.off("SIGCONT", ask));
}

const NOT_ANSWERED =
  "Stopped while this question was open. What it asks about may be off the screen now, so it is not answered.";

/**
 * {@link goOnAfterStop} for a command that asks once about text it wrote before. It does not ask again: the answer is
 * empty, which is never a yes, and the command says what that means. `isOpen`: whether the question is open now.
 */
export function noAnswerAfterStop<
  Reader extends LineReader & Pick<Interface, "write"> & { readonly closed?: boolean },
>(readline: Reader, isOpen: () => boolean = () => true): Reader {
  let isDue = false;
  const forgetLine = (): void => {
    Object.assign(readline, { line: "", cursor: 0 });
  };
  // Before goOnAfterStop, which lets the keys go on that wait already.
  readline.on("SIGCONT", () => {
    if (isDue) return; // two stops can be told at once
    isDue = true;
    // Behind the prompt that readline writes once more, and before the next key is read.
    process.nextTick(() => {
      isDue = false;
      if (readline.closed === true || !isOpen()) return;
      process.stdout.write(`\n${NOT_ANSWERED}\n`);
      forgetLine(); // by its keys readline would write the question once more
      readline.write(null, { name: "return" });
    });
  });
  return goOnAfterStop(readline, forgetLine);
}
