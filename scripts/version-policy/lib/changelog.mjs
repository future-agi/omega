/**
 * Read the entries of one section of `CHANGELOG.md` (default: the **Breaking** entries under
 * `## Unreleased`), and name the lines that reading passes over (changelogFormatProblems).
 *
 * The changelog is written by hand, newest first: `## Unreleased`, then one `## <date>` per day,
 * each with `### Breaking`, `### Added`, ... headings, and optional `#### <topic>` groups inside a
 * section. An entry is a top-level `- ` list item; its continuation lines belong to it. A heading or
 * an item inside fenced code (fencedLines) is example text: it is read as neither.
 */

/**
 * Ignore fenced examples without discarding their text. Fence recognition deliberately ignores
 * list context and indentation: spaces/tabs, then 3+ backticks or tildes, opens; only a trimmed
 * run of the same character at least as long closes. Diagnostics and link masking share this scan.
 * `onFence` receives each inclusive { start, end } range; end is null for an unclosed fence.
 */
export function structuralLines(lines, onUnterminated = () => {}, onFence = () => {}) {
  let fence = null;
  const structure = lines.map((line, index) => {
    const marker = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const closer = line.trim();
      if (closer.length >= fence.marker.length && [...closer].every((char) => char === fence.marker[0])) {
        onFence({ start: fence.index, end: index });
        fence = null;
      }
      return null;
    }
    if (marker) {
      fence = { marker: marker[1], index };
      return null;
    }
    return line;
  });
  if (fence) {
    onFence({ start: fence.index, end: null });
    onUnterminated(fence.index);
  }
  return structure;
}

/** Lines of the first matching `## ` section, up to the next `## ` heading outside an example. */
function h2Section(lines, headings) {
  const structure = structuralLines(lines);
  const start = structure.findIndex((line) => headings.some((heading) => line?.trim() === `## ${heading}`));
  if (start === -1) return null;
  const end = structure.findIndex((line, index) => index > start && line !== null && /^## /.test(line));
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

/** Complete top-level entries with body identity and the original text/topic for release notes. */
function entriesUnder(lines, label) {
  const structure = structuralLines(lines);
  const start = structure.findIndex((line) => line?.trim() === `### ${label}`);
  if (start === -1) return [];
  const entries = [];
  let topic = null;
  let entry = null;
  const flush = () => {
    if (entry) {
      // Separating blank lines are not rendered; internal whitespace stays as written.
      while (!entry.lines.at(-1).trim()) entry.lines.pop();
      const first = entry.lines[0].slice(2).trim();
      entries.push({ topic: entry.topic, first, body: [first, ...entry.lines.slice(1)].join("\n").trimEnd(), text: entry.lines.join("\n") });
    }
    entry = null;
  };
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index], structural = structure[index];
    if (structural !== null && /^#{3,6} /.test(structural)) {
      flush();
      if (/^### /.test(structural)) break;
      if (/^#### /.test(structural)) topic = line.slice(5).trim();
    } else if (structural !== null && /^- /.test(structural)) {
      flush();
      entry = { topic, lines: [line] };
    } else if (entry) entry.lines.push(line);
  }
  flush();
  return entries;
}

/**
 * One shared boundary/fence parser for counted bodies and release-note metadata. `headings` are
 * aliases for the section (package changelogs also accept `[Unreleased]`); only the first is read.
 */
export function changelogEntryRecords(text, { headings = ["Unreleased"], label = "Breaking" } = {}) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const part = h2Section(lines, headings);
  if (!part) return { found: false, entries: [] };
  return { found: true, entries: entriesUnder(part, label) };
}

/** `{ found: boolean, entries: string[] }` for one section and label. */
export function changelogEntries(text, { section = "Unreleased", label = "Breaking" } = {}) {
  const result = changelogEntryRecords(text, { headings: [section], label });
  return { found: result.found, entries: result.entries.map((entry) => entry.body) };
}

/**
 * The lines of `file` that the reading above passes over although they look like Breaking entries
 * under Unreleased, one problem each (`<file>:<line>: ...`, in line order), so none is skipped
 * without a word. The rules are the reader's own, and like it they skip every fenced line:
 *   - a heading that starts with "Unreleased" but is none of `headings` (`## [Unreleased] - <date>`),
 *     or a second Unreleased section (the reader takes the first);
 *   - in that section, a heading that starts with "Breaking" but is not `### Breaking` (`### Breaking
 *     changes`), or a second `### Breaking` (the reader takes the first);
 *   - under that `### Breaking`, a top-level `* `, `+ ` or numbered item: only a `- ` line is an entry.
 */
export function changelogFormatProblems(text, { file = "CHANGELOG.md", headings = ["Unreleased"] } = {}) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const { structure, unclosed } = fences(lines);
  const found = [];
  const say = (index, why) => found.push({ index, problem: `${file}:${index + 1}: "${lines[index].trim().slice(0, 100)}" ${why}` });
  if (unclosed !== -1) say(unclosed, "opens an unterminated fence; subsequent headings and entries may be hidden");
  const unreleased = (line) => headings.some((heading) => line?.trim() === `## ${heading}`);
  const start = structure.findIndex(unreleased);
  const read = headings.map((heading) => `"## ${heading}"`).join(" or ");
  structure.forEach((line, index) => {
    if (line === null) return;
    if (unreleased(line) && index !== start) say(index, "is a second Unreleased section; only the first one is read");
    else if (!unreleased(line) && /^##(?!#)\s*\[?\s*unreleased/i.test(line.trim())) say(index, `is not read as the Unreleased section, so no Breaking entry under it is counted or listed; the heading is ${read}`);
  });
  const end = start === -1 ? -1 : structure.findIndex((line, index) => index > start && line !== null && /^## /.test(line));
  const last = end === -1 ? lines.length : end;
  let from = -1;
  for (let index = start + 1; start !== -1 && index < last; index += 1) {
    if (structure[index] === null) continue;
    const line = structure[index].trim();
    if (line === "### Breaking" && from !== -1) say(index, "is a second Breaking section under Unreleased; only the first one is read");
    else if (line === "### Breaking") from = index;
    else if (/^###(?!#)\s*[^A-Za-z0-9]*breaking/i.test(line)) say(index, 'is not read as the Breaking section, so no entry under it is counted or listed; the heading is "### Breaking"');
  }
  for (let index = from + 1; from !== -1 && index < last; index += 1) {
    const line = structure[index];
    if (line === null) continue;
    if (/^### /.test(line)) break;
    if (/^(?:[*+]|\d+[.)])[ \t]/.test(line)) say(index, 'is not a "- " item, so it is neither counted nor listed');
  }
  return found.sort((a, b) => a.index - b.index).map((item) => item.problem);
}

/** RN diagnostics and link masking adapt the single B5 fence scan, never a second marker grammar. */
function fences(lines) {
  let unclosed = -1;
  const structure = structuralLines(lines, (index) => { unclosed = index; });
  return { structure, fenced: structure.map((line) => line === null), unclosed };
}

export function fencedLines(lines) {
  return fences(lines).fenced;
}
