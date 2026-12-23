import type { ChatCommandIo } from "./types.js";

/**
 * With `--output-schema`, the text a model streams waits here until the schema check has spoken, so stdout holds one
 * answer: the first one when it fits, the second one when only that fits, and the first one again when neither does.
 * Whatever ends the turn early (a stop, a failed second request, the process ending) prints the first answer.
 */
export interface HeldAnswer {
  /** The chat's io, with stdout writes kept back while an answer is held. */
  readonly io: ChatCommandIo;
  /** The model writes text that may be the answer: keep it back from here. */
  hold(): void;
  /** What is held is not the answer (a tool call follows it). Does nothing while a second answer is asked for. */
  pass(): void;
  /** An answer that broke off and is asked for again. Returns true when none of it was printed. */
  withdraw(): boolean;
  /** The model is asked: `drop` takes back what comes after this. */
  asked(): void;
  /** The latest reply may not be used at all: it is not printed later either. Returns true when none of it was printed. */
  drop(): boolean;
  /** The held answer was rejected and a second one is asked for. */
  askAgain(): void;
  /** The last answer counts. */
  accept(): void;
  /** The first answer counts, whatever came after it. */
  settle(): void;
}

export function holdAnswer(io: ChatCommandIo): HeldAnswer {
  const out = io.stdout ?? process.stdout;
  let holding = false;
  let held = "";
  let broken = "";
  let first: string | undefined;
  let before = 0;
  const print = (text: string): void => {
    holding = false;
    held = "";
    broken = "";
    first = undefined;
    before = 0;
    if (text.length > 0) out.write(text);
  };
  return {
    io: {
      ...io,
      stdout: {
        ...(out.isTTY !== undefined ? { isTTY: out.isTTY } : {}),
        ...(out.columns !== undefined ? { columns: out.columns } : {}),
        write(text: string) {
          if (!holding) return out.write(text);
          held += text;
          return true;
        },
      },
    },
    hold() {
      holding = true;
    },
    pass() {
      if (first === undefined) print(held);
    },
    withdraw() {
      if (!holding) return false;
      if (held.length > broken.length) broken = held;
      held = "";
      before = 0;
      return true;
    },
    asked() {
      before = held.length;
    },
    drop() {
      if (!holding) return false;
      held = held.slice(0, before);
      return true;
    },
    askAgain() {
      first = held.length > 0 ? held : broken;
      held = "";
      broken = "";
      before = 0;
      holding = true;
    },
    accept() {
      print(held);
    },
    settle() {
      print(first ?? (held.length > 0 ? held : broken));
    },
  };
}
