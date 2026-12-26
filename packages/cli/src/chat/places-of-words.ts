/** The names of the places where a model can be (words-of-chats.ts). In a file of their own: the stores that keep the mark need no more. */
import { AsyncLocalStorage } from "node:async_hooks";

/** Where a record says what its turn ran on. */
export const RAN_AT = "omegaRanAt";
/** A model on this computer, as the choice of another model after a failure takes it (`isLocalChatProvider`). */
export const ON_THIS_COMPUTER = "this-computer";
/** Any provider in the cloud: words that went to one may go to another, as before. */
export const AT_A_PROVIDER = "provider";

const forThePerson = new AsyncLocalStorage<true>();

/** Runs a command of the person's own, such as /memory or /forget: it sends nothing to a model, and sees the words of every place. */
export function asThePerson<T>(command: () => T): T {
  return forThePerson.run(true, command);
}

export const isForThePerson = (): boolean => forThePerson.getStore() === true;

/** The same for a slash command. */
export function ofThePerson<C extends { readonly run: (...given: never[]) => unknown }>(
  command: C,
): C {
  const { run } = command;
  return { ...command, run: (...given: never[]) => asThePerson(() => run.apply(command, given)) };
}
