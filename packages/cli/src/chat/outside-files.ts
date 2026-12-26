/** In the result of such a write, for the record of /undo. */
export const OUTSIDE_FILE = "outsideOpenFolder";

/** What a write outside the open folder did. The text of the file is not in it. */
export interface OutsideWriteDone {
  readonly created: boolean;
  readonly added: number;
  readonly removed: number;
}

interface CallToRun {
  readonly name: unknown;
  readonly arguments: unknown;
}

const wordsOf = (call: CallToRun): string => JSON.stringify([String(call.name), call.arguments]);

/**
 * What a person allowed outside the open folder: single files, by their real path. In memory only, until the chat ends or
 * a new one starts. A mode or a yes to anything else never comes in here, so it never opens a file outside.
 */
export class OutsideFiles {
  readonly #forChat = new Set<string>();
  /** The writes that were allowed and did not run yet, by the id of their call. */
  readonly #allowed = new Map<
    string,
    { readonly words: string; readonly write: () => OutsideWriteDone }
  >();

  /** Further changes to exactly this file need no card. */
  allowForChat(file: string): void {
    this.#forChat.add(file);
  }

  allowsForChat(file: string): boolean {
    return this.#forChat.has(file);
  }

  /** For the lists. */
  get files(): readonly string[] {
    return [...this.#forChat];
  }

  /** The files a person can mean with a path or with the end of one. */
  meant(named: string): readonly string[] {
    if (this.#forChat.has(named)) return [named];
    const end = named.replace(/^~(?=[\\/])/u, "");
    const isMeant = (file: string): boolean =>
      file.endsWith(end) && (/^[\\/]/u.test(end) || /[\\/]/u.test(file.at(-end.length - 1) ?? ""));
    return end === "" ? [] : this.files.filter(isMeant);
  }

  /** The person takes the answer for a file back, by its path or by its name when only one of them has it. */
  forget(named: string): boolean {
    const [file, ...more] = this.meant(named);
    return file !== undefined && more.length === 0 && this.#forChat.delete(file);
  }

  /** One call may write, as it stood on the card. */
  allow(callId: string, call: CallToRun, write: () => OutsideWriteDone): void {
    this.#allowed.set(callId, { words: wordsOf(call), write });
  }

  /** The write of exactly this call, when it was allowed. The yes is used up here. */
  take(callId: string, call: CallToRun): (() => OutsideWriteDone) | undefined {
    const one = this.#allowed.get(callId);
    this.#allowed.delete(callId);
    return one !== undefined && one.words === wordsOf(call) ? one.write : undefined;
  }

  /** The person sent a message: a yes to a call that never ran is over. */
  nextMessage(): void {
    this.#allowed.clear();
  }

  /** The answers for the chat, for a copy of it; not those for a single call. */
  copy(): OutsideFiles {
    const copy = new OutsideFiles();
    for (const file of this.#forChat) copy.#forChat.add(file);
    return copy;
  }
}
