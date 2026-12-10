// Independent, character-counting specification; no production regex/reader is used here.
export function scan(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n"), visible = [];
  let open = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (open) {
      const s = line.trim();
      let n = 0;
      while (s[n] === open.char) n++;
      if (n === s.length && n >= open.length) open = null;
      visible.push(null);
      continue;
    }
    let i = 0;
    while (line[i] === " " || line[i] === "\t") i++;
    const char = line[i];
    let n = 0;
    if (char === "`" || char === "~") while (line[i + n] === char) n++;
    if (n >= 3) { open = { char, length: n, index }; visible.push(null); }
    else visible.push(line);
  }
  return { lines, visible, unterminated: open?.index ?? null };
}
export function record(text) {
  const lines = text.split("\n");
  const first = lines[0].slice(2).trim();
  return { first, body: [first, ...lines.slice(1)].join("\n").trimEnd(), text };
}
export function projection(lines, visible, { headings = ["Unreleased", "[Unreleased]"], label = "Breaking" } = {}) {
  const start = visible.findIndex((l) => l !== null && headings.includes(l.trim().slice(3)) && l.trim().startsWith("## "));
  if (start < 0) return { found: false, bounds: [-1, -1, -1, -1], entries: [] };
  let end = start + 1;
  while (end < lines.length && !(visible[end]?.startsWith("## "))) end++;
  let from = start + 1;
  while (from < end && visible[from]?.trim() !== `### ${label}`) from++;
  if (from === end) return { found: true, bounds: [start, end, -1, -1], entries: [] };
  let to = from + 1;
  while (to < end && !(visible[to]?.startsWith("### "))) to++;
  const entries = [];
  let topic = null, pending = [];
  function flush() {
    if (pending.length) {
      while (pending.length && pending.at(-1).trim() === "") pending.pop();
      entries.push({ topic, ...record(pending.join("\n")) });
      pending = [];
    }
  }
  for (let i = from + 1; i < to; i++) {
    const v = visible[i];
    const heading = v !== null && [3, 4, 5, 6].some((n) => v.startsWith(`${"#".repeat(n)} `));
    if (heading) { flush(); if (v.startsWith("#### ")) topic = v.slice(5).trim(); }
    else if (v?.startsWith("- ")) { flush(); pending = [lines[i]]; }
    else if (pending.length) pending.push(lines[i]);
  }
  flush();
  return { found: true, bounds: [start, end, from, to], entries };
}
export function subtract(entries, shipped, key = "body") {
  const counts = new Map();
  for (const e of shipped) counts.set(e[key], (counts.get(e[key]) ?? 0) + 1);
  return entries.filter((e) => {
    const left = counts.get(e[key]) ?? 0;
    if (!left) return true;
    counts.set(e[key], left - 1);
    return false;
  });
}

// Vocabulary only, never an acceptance predicate. fence-divergences.mjs admits a difference
// only when the exact per-input staged transformation explains its full output and fields.
// Current output must also equal projection(scan(input)); real data permits NO differences.
export const EXPECTED = Object.freeze({
  indentation: "Indentation no longer exempts a fence (4+ spaces or tabs), including all six amended repair-3 assertions.",
  tildes: "The same fence rule recognizes tildes; the predecessor package parser recognized only backticks.",
  closer: "A closer must be the same character, at least the opener length, with no info string; the package predecessor toggled on any trimmed backtick prefix.",
  fencedHeadings: "Repair 2 retained: headings inside fences cannot end a section or start a topic; the package predecessor searched raw headings before fence handling.",
  continuation: "Repair 2 retained: complete entry bodies include an unindented continuation after a blank; the package predecessor dropped it.",
  bodyIdentity: "Repair 1 retained: maintenance subtracts complete bodies, not first lines, so changed continuations remain pending.",
  occurrenceTopic: "Repair 3 retained: root maintenance retains the surviving occurrence/topic, not the first record with that body."
});
