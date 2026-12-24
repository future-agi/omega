// The length GitHub takes for the text of a release, and the short form of release notes that are longer.
// A release whose text is too long is refused after npm already has its packages, so the plan checks it.

/** What GitHub takes. It puts its own list of merged pull requests behind the notes, inside the same limit (9,021 characters in v1.1.0). */
export const GITHUB_RELEASE_TEXT_MAX = 125_000;
export const PULL_REQUEST_LIST_ROOM = 10_000;
export const RELEASE_NOTES_MAX = GITHUB_RELEASE_TEXT_MAX - PULL_REQUEST_LIST_ROOM;

/** The file with the full notes (`release-plan.mjs --full-notes`) that is attached to a release with short ones. */
export const FULL_NOTES_FILE = "release-notes.md";

const NEXT_SENTENCE = /^\s+[A-Z0-9`"“(@/~$[-]/u;
const ABBREVIATION = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|incl|approx)\.$/iu;

/** The first sentence of `text`: a period in code, in quotes or in brackets does not end it. All of it when none ends. */
export function firstSentence(text) {
  let code = false;
  let quoted = false;
  let depth = 0;
  for (let at = 0; at < text.length; at += 1) {
    const sign = text[at];
    if (sign === "`") code = !code;
    if (code || sign === "`") continue;
    if (sign === '"') quoted = !quoted;
    else if (sign === "“" || sign === "”") quoted = sign === "“";
    else if (sign === "(" || sign === "[") depth += 1;
    else if (sign === ")" || sign === "]") depth = Math.max(0, depth - 1);
    else if ((sign === "." || sign === "!" || sign === "?") && !quoted && depth === 0) {
      if (
        NEXT_SENTENCE.test(text.slice(at + 1, at + 9)) &&
        !ABBREVIATION.test(text.slice(Math.max(0, at - 8), at + 1))
      )
        return text.slice(0, at + 1);
    }
  }
  return text;
}

/** The forms of the notes, the longest first: a release shows the first one that fits. */
export const NOTES_FORMS = Object.freeze(["full", "short", "counted"]);
/** The sections whose changes the `counted` form counts and does not list. */
const COUNTED = new Set(["Fixed", "Docs"]);

/**
 * A changeset as the short form lists it: its first sentence, with what a user has to change. A Breaking or Security
 * one stays whole. A Fixed or Docs one says only whether there is something to change, and that the full notes have it.
 */
export function shortChangeset(item) {
  if (item.label === "Breaking" || item.label === "Security") return item;
  let { upgrade } = item;
  if (upgrade && COUNTED.has(item.label)) {
    const first = /^nothing to (?:change|do)\b/iu.test(upgrade) ? firstSentence(upgrade) : null;
    if (first !== upgrade)
      upgrade = first === null ? "see the full notes." : `${first} More in the full notes.`;
  }
  return { ...item, summary: firstSentence(item.summary), upgrade };
}

/** The line that stands for the `count` changes of a section in the `counted` form, or null where they are listed. */
export function countedChanges(form, label, count) {
  return form === "counted" && COUNTED.has(label)
    ? `- ${count} change${count === 1 ? "" : "s"}, listed in the full notes.`
    : null;
}

/** The line under the title of a shorter form. `changesets` is the address of the change notes at the release's tag, or null. */
export function fullNotesLine(form, changesets) {
  const what =
    form === "counted"
      ? "the first sentence of each change, and only the number of the fixes"
      : "the first sentence of each change";
  const folder = changesets ? `[the change notes at this tag](${changesets}) and in ` : "";
  return `This is the short form: ${what}. The full text is in ${folder}\`${FULL_NOTES_FILE}\`, attached to this release.`;
}
