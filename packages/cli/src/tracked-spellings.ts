/**
 * Whether git tracks a file under another spelling of its name. A disk of macOS or Windows opens `.omega/memory.json` also where git lists
 * `.OMEGA/Memory.json`, and git compares names letter by letter, whatever `core.ignorecase` says.
 *
 * No `@omega/core` import: the chat fast start reads this before it loads anything else.
 */
import { lstatSync } from "node:fs";
import path from "node:path";

/** The entry a name leads to on this disk (a link itself, not its target); undefined when there is none. */
function entryAt(name: string): string | undefined {
  try {
    const { dev, ino } = lstatSync(name, { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    return undefined;
  }
}

const otherCapitals = (name: string): string =>
  name.replace(/[a-z]/giu, (letter) =>
    letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase(),
  );

/** Whether `file` opens under its name in other capitals too. The disk is asked, not the platform: one Windows folder or Linux mount can differ from the next. */
export function opensInOtherCapitals(file: string, top: string): boolean {
  for (let at = file; at !== top && at !== path.dirname(at); at = path.dirname(at)) {
    const other = path.join(path.dirname(at), otherCapitals(path.basename(at)));
    const entry = other === at ? undefined : entryAt(other);
    if (entry !== undefined && entry === entryAt(at)) return true;
  }
  return false;
}

/**
 * Whether one of the names in `listed` (`git ls-files -z`, run in `top`) is `file` or lies in it. A name in other capitals counts only when it leads
 * to the same entry, so two files that differ in their capitals stay two. A letter outside ASCII can stand for one inside (`K`, the Kelvin sign, for
 * `k`), and Windows opens `.omega` as `OMEGA~1` too, so the disk is asked about every name with such a letter or a `~`.
 */
export function listsAnySpelling(listed: string, file: string, top: string): boolean {
  const wanted = path.relative(top, file).split(path.sep).join("/");
  const lower = wanted.toLowerCase();
  const depth = wanted.split("/").length;
  const own = entryAt(file);
  const asked = new Set<string>();
  for (let start = 0, end = 0; start < listed.length; start = end + 1) {
    end = listed.indexOf("\0", start);
    if (end === -1) end = listed.length;
    const name = listed.slice(start, end);
    const after = name[wanted.length];
    const begins = after === undefined || after === "/" ? name.slice(0, wanted.length) : "";
    if (begins === wanted) return true;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: this is the range of ASCII.
    if (begins.toLowerCase() !== lower && !/[^\x00-\x7f]|~/u.test(name)) continue;
    const spelling = name.split("/").slice(0, depth).join("/");
    if (own === undefined || asked.has(spelling)) continue;
    asked.add(spelling);
    if (entryAt(path.join(top, spelling)) === own) return true;
  }
  return false;
}
