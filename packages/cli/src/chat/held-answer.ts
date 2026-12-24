import { maskCutAnswer, maskKnownValues } from "../environment-variable-name.js";
import type { ChatCommandIo } from "./types.js";

/**
 * With `--output-schema`, the text a model streams waits here until the schema check has spoken, so stdout holds one
 * answer: the first one when it fits, the second one when only that fits, and the first one again when neither does.
 * Whatever ends the turn early (a stop, a failed second request, the process ending) prints the first answer.
 *
 * Known values are hidden when the text is printed, not before: only then does one that a cut divides stand there whole.
 */
export interface HeldAnswer {
  /** The chat's io, with stdout writes kept back while an answer is held. */
  readonly io: ChatCommandIo;
  /** Where a line about the request goes, such as a retry: in front of what is held, never between two parts of an answer. */
  readonly notices: ChatCommandIo;
  /** The model writes text that may be the answer: keep it back from here. */
  hold(): void;
  /** What is held is not the answer (a tool call follows it). Does nothing while a second answer is asked for. */
  pass(): void;
  /** A model call begins. What is held is an earlier part of the answer (a reply cut at the output limit), which it goes on with. */
  asked(): void;
  /** The reply of the call came whole: it counts, and no longer part that broke off before it. */
  whole(): void;
  /** The reply that came was cut at the output limit. */
  cut(): void;
  /** The reply of the call broke off and is asked for again. Returns true when none of it was printed. */
  withdraw(): boolean;
  /** The latest reply may not be used at all: it is not printed later either. Returns true when none of it was printed. */
  drop(): boolean;
  /** The reply of the call is the whole answer: the parts held from earlier calls do not count. Returns true when none of them was printed. */
  replace(): boolean;
  /** The held answer was rejected and a second one is asked for. */
  askAgain(): void;
  /** The last answer counts. */
  accept(): void;
  /** The first answer counts, whatever came after it. */
  settle(): void;
}

/** Text that waits, and where in it a reply ends that was cut or broke off. */
interface Held {
  readonly text: string;
  readonly cuts: readonly number[];
}

const NOTHING: Held = { text: "", cuts: [] };
const upTo = ({ text, cuts }: Held, end: number): Held => ({
  text: text.slice(0, end),
  cuts: cuts.filter((at) => at <= end),
});
const cutHere = ({ text, cuts }: Held): Held => ({ text, cuts: [...cuts, text.length] });
const longer = (held: Held, broken: Held): Held =>
  broken.text.length > held.text.length ? broken : held;

export function holdAnswer(io: ChatCommandIo): HeldAnswer {
  const out = io.stdout ?? process.stdout;
  let holding = false;
  let held = NOTHING;
  /** Where in `held` the reply of the current call begins. */
  let from = 0;
  /** Where the lines about requests end that stand in front of what is held. */
  let front = 0;
  let broken = NOTHING;
  let first: Held | undefined;
  /** What is held ends in a reply that broke off or was cut. */
  let endsCut = false;
  const heldNow = (): Held => (endsCut ? cutHere(held) : held);
  const print = ({ text, cuts }: Held): void => {
    holding = false;
    held = broken = NOTHING;
    from = front = 0;
    first = undefined;
    if (text.length > 0)
      out.write(
        cuts.length > 0 ? maskCutAnswer(text, cuts) : maskKnownValues(text, { isAnswer: true }),
      );
  };
  const ioThatHolds = (keep: (text: string) => void): ChatCommandIo => ({
    ...io,
    stdout: {
      ...(out.isTTY !== undefined ? { isTTY: out.isTTY } : {}),
      ...(out.columns !== undefined ? { columns: out.columns } : {}),
      write(text: string) {
        if (!holding) return out.write(text);
        keep(text);
        return true;
      },
    },
  });
  return {
    io: ioThatHolds((text) => {
      held = { ...held, text: held.text + text };
    }),
    notices: ioThatHolds((text) => {
      // Behind a part that broke off it goes with that part when the part is withdrawn.
      if (held.text.length > from) {
        const { cuts } = heldNow();
        held = { text: held.text + text, cuts };
      } else {
        held = {
          text: held.text.slice(0, front) + text + held.text.slice(front),
          cuts: held.cuts.map((at) => at + text.length),
        };
        from += text.length;
        front += text.length;
      }
    }),
    hold() {
      holding = true;
      endsCut = true;
    },
    pass() {
      if (first === undefined) print(held);
    },
    asked() {
      if (endsCut && held.text.length > from) held = cutHere(held);
      from = held.text.length;
    },
    whole() {
      broken = NOTHING;
      endsCut = false;
    },
    cut() {
      endsCut = true;
    },
    withdraw() {
      if (!holding) return false;
      broken = longer(broken, heldNow());
      held = upTo(held, from);
      return true;
    },
    replace() {
      if (!holding) return false;
      held = { text: held.text.slice(from), cuts: [] };
      from = front = 0;
      return true;
    },
    drop() {
      if (!holding) return false;
      held = upTo(held, from);
      return true;
    },
    askAgain() {
      first = longer(heldNow(), broken);
      held = broken = NOTHING;
      from = front = 0;
      holding = true;
    },
    accept() {
      print(held);
    },
    settle() {
      print(first ?? longer(heldNow(), broken));
    },
  };
}
