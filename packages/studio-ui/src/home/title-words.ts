// Titles cut to fit (STUDIO-10X §6.2: a conversation is titled by its first input, shown in 60 characters): one concern,
// pure. What is kept is the whole text (up to a thread name's limit), so a view that shows it cut keeps the full text one
// hover away (calm rule 15); only the words on screen are cut.

/** The longest name the server takes for a thread (`NAME_LIMIT` in @omega/studio-protocol's thread.ts). */
export const THREAD_NAME_LIMIT = 200;

const COPY = " (copy)";

/**
 * At most `limit` characters, cut at a word with an ellipsis (a title on screen: the full text is one hover or click
 * away). A copy's " (copy)" stays at the end of a cut title, so a copy still says it is one.
 */
export function titleOf(text: string, limit = 60): string {
  const flat = flatWords(text);
  if (flat.length <= limit) return flat;
  const copy = flat.endsWith(COPY) && limit > COPY.length + 8;
  const base = copy ? flat.slice(0, -COPY.length) : flat;
  const room = copy ? limit - COPY.length : limit;
  const cut = base.slice(0, room - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > room * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…${copy ? COPY : ""}`;
}

/** The text on one line, as a title holds it whole: runs of white space become one space. */
export function flatWords(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
