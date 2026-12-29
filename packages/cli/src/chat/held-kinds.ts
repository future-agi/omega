/**
 * Which kinds of yes hold for more than the call on the card. A kind that is off is not offered by any card and covers
 * nothing: Omega asks as it did before that kind was there. A yes to exactly the same program and arguments in a trusted
 * folder is older than these kinds and has no switch.
 */
export interface HeldKinds {
  /** Edits, new files and renames in the folder on the card. Off: each change asks, unless the mode is auto-edit. */
  readonly edits: boolean;
  /** A script or tool of the project (`npm test`), also kept after a restart. */
  readonly scripts: boolean;
  /** Git commands of this project that lose nothing and go to its own remotes, for this chat only. */
  readonly git: boolean;
  /** The same command line, word for word, once it was allowed before. */
  readonly sameLine: boolean;
  /** A line that only looks needs no card, also in a folder that is not trusted. */
  readonly looking: boolean;
  /** Searches and public pages. */
  readonly pages: boolean;
  /** Several new files of one answer in one question. Off: each file has a question of its own. */
  readonly newFiles: boolean;
  /** Several edited files of one answer in one question. Off: each file has a question of its own. */
  readonly changedFiles: boolean;
}

export const HELD: HeldKinds = {
  edits: true,
  scripts: true,
  git: true,
  sameLine: true,
  looking: true,
  pages: true,
  newFiles: true,
  changedFiles: true,
};
