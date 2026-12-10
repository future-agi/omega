/**
 * Read the entries of one section of `CHANGELOG.md` (default: the **Breaking** entries under
 * `## Unreleased`), and name the lines that reading passes over (changelogFormatProblems).
 *
 * The changelog is written by hand, newest first: `## Unreleased`, then one `## <date>` per day,
 * each with `### Breaking`, `### Added`, ... headings, and optional `#### <topic>` groups inside a
 * section. An entry is a top-level `- ` list item; its continuation lines belong to it.
 */

/** Ignore fenced examples when finding headings or top-level entries, without discarding their text. */
function structuralLines(lines) {
  let fence = null;
  return lines.map((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && marker[2].trim() === "") fence = null;
      return null;
    }
    if (marker) {
      fence = marker[1];
      return null;
    }
    return line;
  });
}

/** Lines of the `## <heading>` section, up to the next `## ` heading outside an example. */
function h2Section(lines, heading) {
  const structure = structuralLines(lines);
  const start = structure.findIndex((line) => line?.trim() === `## ${heading}`);
  if (start === -1) return null;
  const end = structure.findIndex((line, index) => index > start && line !== null && /^## /.test(line));
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

/** Complete top-level entry bodies, without the first `- ` but with continuation indentation intact. */
function entriesUnder(lines, label) {
  const structure = structuralLines(lines);
  const start = structure.findIndex((line) => line?.trim() === `### ${label}`);
  if (start === -1) return [];
  const entries = [];
  let body = [];
  const flush = () => {
    if (body.length) entries.push(body.join("\n").trimEnd());
    body = [];
  };
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index], structural = structure[index];
    if (structural !== null && /^#{3,6} /.test(structural)) {
      flush();
      if (/^### /.test(structural)) break;
    } else if (structural !== null && /^- /.test(structural)) {
      flush();
      body.push(line.slice(2).trim());
    } else if (body.length) body.push(line);
  }
  flush();
  return entries;
}

/** `{ found: boolean, entries: string[] }` for one section and label. */
export function changelogEntries(text, { section = "Unreleased", label = "Breaking" } = {}) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const part = h2Section(lines, section);
  if (!part) return { found: false, entries: [] };
  return { found: true, entries: entriesUnder(part, label) };
}

/**
 * The lines of `file` that the reading above passes over although they look like Breaking entries
 * under Unreleased, one problem each (`<file>:<line>: ...`, in line order), so none is skipped
 * without a word. The rules are the reader's own:
 *   - a heading that starts with "Unreleased" but is none of `headings` (`## [Unreleased] - <date>`),
 *     or a second Unreleased section (the reader takes the first);
 *   - in that section, a heading that starts with "Breaking" but is not `### Breaking` (`### Breaking
 *     changes`), or a second `### Breaking` (the reader takes the first);
 *   - under that `### Breaking`, outside fenced code, a top-level `* `, `+ ` or numbered item: only a
 *     `- ` line is an entry.
 */
export function changelogFormatProblems(text, { file = "CHANGELOG.md", headings = ["Unreleased"] } = {}) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const found = [];
  const say = (index, why) => found.push({ index, problem: `${file}:${index + 1}: "${lines[index].trim().slice(0, 100)}" ${why}` });
  const unreleased = (line) => headings.some((heading) => line.trim() === `## ${heading}`);
  const start = lines.findIndex(unreleased);
  const read = headings.map((heading) => `"## ${heading}"`).join(" or ");
  lines.forEach((line, index) => {
    if (unreleased(line) && index !== start) say(index, "is a second Unreleased section; only the first one is read");
    else if (!unreleased(line) && /^##(?!#)\s*\[?\s*unreleased/i.test(line.trim())) say(index, `is not read as the Unreleased section, so no Breaking entry under it is counted or listed; the heading is ${read}`);
  });
  const end = start === -1 ? -1 : lines.findIndex((line, index) => index > start && /^## /.test(line));
  const last = end === -1 ? lines.length : end;
  let from = -1;
  for (let index = start + 1; start !== -1 && index < last; index += 1) {
    const line = lines[index].trim();
    if (line === "### Breaking" && from !== -1) say(index, "is a second Breaking section under Unreleased; only the first one is read");
    else if (line === "### Breaking") from = index;
    else if (/^###(?!#)\s*[^A-Za-z0-9]*breaking/i.test(line)) say(index, 'is not read as the Breaking section, so no entry under it is counted or listed; the heading is "### Breaking"');
  }
  let fence = false;
  for (let index = from + 1; from !== -1 && index < last && !/^### /.test(lines[index]); index += 1) {
    if (/^```/.test(lines[index].trim())) fence = !fence;
    else if (!fence && /^(?:[*+]|\d+[.)])[ \t]/.test(lines[index])) say(index, 'is not a "- " item, so it is neither counted nor listed');
  }
  return found.sort((a, b) => a.index - b.index).map((item) => item.problem);
}
