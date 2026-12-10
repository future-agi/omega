function unreleasedBreaking(text, headings = PACKAGE_HEADINGS) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((line) => headings.some((heading) => line.trim() === `## ${heading}`));
  if (start === -1) return [];
  const end = lines.findIndex((line, index) => index > start && /^## /.test(line));
  const section = lines.slice(start + 1, end === -1 ? undefined : end);
  const from = section.findIndex((line) => line.trim() === "### Breaking");
  if (from === -1) return [];
  const entries = [];
  let fence = false;
  let topic = null;
  let entry = null;
  let held = [];
  for (const line of section.slice(from + 1)) {
    if (/^### /.test(line)) break;
    const marker = /^```/.test(line.trim());
    const code = fence || marker;
    if (marker) fence = !fence;
    if (!line.trim()) {
      if (entry) held.push(line);
      continue;
    }
    if (!code && /^- /.test(line)) entries.push((entry = { topic, first: line.slice(2).trim(), lines: [line] }));
    else if (!code && /^#{1,6} /.test(line)) {
      if (/^#### /.test(line)) topic = line.slice(5).trim();
      entry = null;
    } else if (entry && (!held.length || code || /^\s/.test(line))) entry.lines.push(...held, line);
    else entry = null;
    held = [];
  }
  return entries.map((item) => ({ topic: item.topic, first: item.first, text: item.lines.join("\n") }));
}

/** `entries` split by whether their first line is one of `firsts`; each of `firsts` claims one entry. */
function byFirstLine(entries, firsts) {
  const left = [...firsts];
  const listed = [];
  const rest = [];
  for (const entry of entries) {
    const index = left.indexOf(entry.first);
    if (index === -1) rest.push(entry);
    else {
      left.splice(index, 1);
      listed.push(entry);
    }
  }
  return { listed, rest };
}
