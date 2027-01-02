/**
 * What the model is told when an edit does not match. The edit itself stays all-or-nothing (file-edit-apply.ts): this
 * names every edit that missed, and after two misses in a row on one file it asks for another way to do the change.
 */

/** Misses in a row on one file after which another edit of the same kind is unlikely to match. */
export const EDIT_MISSES_BEFORE_REWRITE = 2;

/** Files remembered at once; the one that missed longest ago is forgotten first. */
const MAX_FILES = 256;

/**
 * Counts the edits in a row that missed, by file. A miss counts on only while the file holds the same text: whatever
 * changed it, an edit, a whole write or a command, the next miss is the first again.
 */
export class EditMisses {
  readonly #misses = new Map<string, { readonly content: string; readonly count: number }>();

  /** Counts a miss on the file `key` whose text has the digest `content`, and returns how many there are now. */
  miss(key: string, content: string): number {
    const last = this.#misses.get(key);
    const count = last?.content === content ? last.count + 1 : 1;
    this.#misses.delete(key);
    this.#misses.set(key, { content, count });
    if (this.#misses.size > MAX_FILES) this.#misses.delete(this.#misses.keys().next().value!);
    return count;
  }
}

export interface EditMissReport {
  /** The edits that found no match, 1-based as in the error text. */
  readonly failedEdits: readonly number[];
  readonly consecutiveMisses: number;
  readonly hint?: string;
}

/** What a failed edit adds to its error: which edits missed, and from the second miss in a row on, what to do instead. */
export function reportEditMiss(
  consecutiveMisses: number,
  missingEdits: readonly number[],
  tools: { readonly read: string; readonly write: string },
): EditMissReport {
  return {
    failedEdits: missingEdits.map((index) => index + 1),
    consecutiveMisses,
    ...(consecutiveMisses >= EDIT_MISSES_BEFORE_REWRITE
      ? {
          hint:
            `${consecutiveMisses} edits in a row did not match this file. Do not guess again: read it with ` +
            `${tools.read}, then copy the exact lines into a new edit, or write the whole corrected file with ${tools.write}.`,
        }
      : {}),
  };
}
