/**
 * Reading a markdown page: line structure, inline spans, and what the prose says is on a line.
 *
 * An "anchor" is a literal string lifted from the page — a backticked symbol beside the citation,
 * or the first substantive line of the fenced quote it abuts — that must occur within a small
 * window of the cited line for the citation to still be true. Getting this wrong in either
 * direction is expensive: too greedy and the checker fails correct citations until someone deletes
 * it; too timid and the exercise degrades to "the file still has that many lines".
 *
 * Every rule below exists because a specific correct citation was reported stale, or a specific
 * stale one passed. Each is named at the rule it produced.
 */

/** Backticked words that are prose or primitives, never a symbol worth anchoring on. */
const NON_ANCHOR_WORDS = new Set([
  "true", "false", "null", "undefined", "string", "number", "boolean", "void", "any",
  "readonly", "export", "import", "return", "const", "let", "var", "async", "await",
  "this", "self", "and", "not", "the", "for", "with", "from", "into", "one", "two",
]);



/** Split a markdown source into lines with fenced-code regions marked. */
export function annotateLines(markdown) {
  const lines = markdown.split("\n");
  let fenced = false;
  return lines.map((text, index) => {
    const opensOrCloses = /^\s{0,3}(```|~~~)/.test(text);
    const wasFenced = fenced;
    if (opensOrCloses) fenced = !fenced;
    return { number: index + 1, text, inFence: wasFenced || opensOrCloses, isFenceMarker: opensOrCloses };
  });
}

/** Every inline-code span on a line, with the column it starts at. */
export function inlineSpans(text) {
  const spans = [];
  const pattern = /`([^`\n]+)`/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    spans.push({ body: match[1], start: match.index, end: match.index + match[0].length });
  }
  return spans;
}

/**
 * Citations inside a fenced block, which is where this doc set puts its call-path diagrams:
 *
 *     → assertPersistableMemoryRecord                memory.ts:7573      the write/read gate
 *
 * Those are the citations a reader trusts most and the ones nothing was checking, because the
 * scanner skipped fences wholesale to avoid mistaking reproduced command output for a claim. The
 * rule that separates them is strictness: inside a fence only a bare `name.ext:NNN` counts, and a
 * continuation `:NNN` counts only after a `/` or `,`, which is how the diagrams write an
 * alternative implementation (`memory.ts:1374 (in-memory) / :1739 (file)`). A duration, a ratio
 * and a `10:30` all fail that shape.
 */
// The path may contain `/`: fenced interface listings annotate themselves with the full
// `// harness-os/memory/event-log.ts:67`, and a pattern that stopped at the slash matched nothing,
// so every bare `// :68` under it inherited a referent from several sections earlier.
const FENCE_CITATION = /(?<![\w.-])(?<path>[A-Za-z0-9_./-]*[A-Za-z0-9_-]\.(?:ts|tsx|mjs|js|py|md)):(?<start>\d+)(?:-(?<end>\d+))?/g;
const FENCE_CONTINUATION = /(?<=[/,]\s{0,4}):(?<start>\d+)(?:-(?<end>\d+))?/g;

export function parseFenceLine(text) {
  const found = [];
  for (const [pattern, hasPath] of [[FENCE_CITATION, true], [FENCE_CONTINUATION, false]]) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const start = Number(match.groups.start);
      const end = match.groups.end === undefined ? start : Number(match.groups.end);
      if (start < 1 || end < start) continue;
      found.push({
        path: hasPath ? match.groups.path : null,
        start,
        end,
        raw: match[0],
        index: match.index,
        length: match[0].length,
        inheritsPath: !hasPath,
      });
    }
  }
  return found.sort((a, b) => a.index - b.index);
}

/** The last identifier-shaped word before a fenced citation — the diagrams put the symbol there. */
function fenceAnchor(text, index) {
  const before = text.slice(0, index);
  const words = before.match(/[A-Za-z_$][A-Za-z0-9_$]{3,}/g) ?? [];
  const last = words[words.length - 1];
  if (last === undefined || NON_ANCHOR_WORDS.has(last.toLowerCase())) return { identifiers: [], strong: [] };
  return { identifiers: [last], strong: [last] };
}

/**
 * Anchors are literal strings the cited window must contain for the citation to still be true.
 *
 * `priorCitationEnd` is where the previous citation on this line stopped, and it hard-truncates
 * the search. Without it, the second half of `(`memory.ts:8575`, `:8255-8277`)` inherits the
 * identifier that belongs to the first half — the pages use that construction whenever one
 * sentence names two different places in one file, so every such pair produced one false failure.
 */
function collectAnchors(lines, index, span, priorCitationEnd = -1) {
  const line = lines[index];
  const identifiers = [];
  const forced = [];
  const push = (body) => {
    const cleaned = body.replace(/\(\)$/, "").trim();
    // `MemorySearchResult.temporal` is a member reference, not an identifier, and dropping it lost
    // the only anchor on a citation that was then six lines wrong for a day. Both halves are real
    // names in the file, so both are offered.
    if (/^[A-Za-z_$][A-Za-z0-9_$]*\.[A-Za-z_$][A-Za-z0-9_$]*$/.test(cleaned)) {
      // `InMemoryMemoryStore.search` names a MEMBER, and the member is the specific half — the
      // class sits 70 lines above the method. Both halves are admitted as strong regardless of
      // shape, because the usual "long or capitalised" filter drops `search` and then anchors the
      // citation on the class declaration, failing a citation that points exactly at the method.
      for (const part of cleaned.split(".")) {
        if (/^[A-Za-z_$][A-Za-z0-9_$]{2,}$/.test(part) && !NON_ANCHOR_WORDS.has(part.toLowerCase())) {
          identifiers.push(part);
          forced.push(part);
        }
      }
      return;
    }
    if (!/^[A-Za-z_$][A-Za-z0-9_$]{2,}$/.test(cleaned)) return;
    if (NON_ANCHOR_WORDS.has(cleaned.toLowerCase())) return;
    identifiers.push(cleaned);
  };
  // Only spans that PRECEDE the citation. The pages write `symbol` (`file:line`), never the
  // reverse, and the reverse direction is actively hostile: 06-comparison.md contrasts our file
  // against a competitor symbol on the same line — `acl.ts:4-7` vs dead `get_document_ids_for_user`
  // — and an after-window anchors our citation on *their* identifier, which can never be found,
  // producing a permanent false failure on a citation that is correct.
  // A markdown table row is a set of independent claims, and the pipe is the boundary between
  // them. `| `memory.ts:8275` | a fourth `combineWith…` statement |` puts the citation in one cell
  // and an unrelated symbol in the next; without the boundary the citation is anchored on the
  // neighbouring cell's symbol, or worse on the row ABOVE, and reports a correct citation as
  // stale. Rows are also never continuations of the prose line before them.
  const isTableRow = /^\s*\|/.test(line.text);
  const cellStart = isTableRow ? line.text.lastIndexOf("|", Math.max(0, span.start - 1)) : -1;
  // Walk BACKWARDS from the citation and stop at the first span that is not a bare symbol. A
  // citation attaches to the thing immediately before it; reaching past an intervening span
  // finds a symbol from a different clause. `which `ordinal` alone would not. `channel:
  // "connector:icalendar"` (`connector-types.ts:208-210`)` cites the *channel* line, and reaching
  // over the non-identifier span in between anchored it on `ordinal` and called it stale.
  const preceding = inlineSpans(line.text)
    .filter((other) => other.end <= span.start && other.start >= priorCitationEnd && other.start >= cellStart)
    .filter((other) => span.start - other.end <= 120)
    .reverse();
  // On the citation's OWN line, the nearest span only. Reaching further finds a symbol from a
  // different clause, and — worse — a far symbol can outrank the near one on the strength filter:
  // "ends in one private `flush` (`memory.ts:2243`)" is preceded on the same line by
  // `applyTemporalEnvelope` and `restoreSnapshot`, neither of which the citation is about.
  if (preceding[0]) push(preceding[0].body);
  const nearestOnLine = identifiers.length;
  // A parenthetical citation that opens its own line belongs to the sentence above it, and there
  // the whole line is fair game: the sentence has ended, so every symbol in it is part of the
  // claim. "The only `proposal.typeId` read in the module is on `ProposedType` from the typing
  // pass\n(`admit.ts:156`)" cites the line that reads `proposal.typeId`, not the one that declares
  // `ProposedType` — taking only the last span anchors on the wrong half of the sentence.
  if (identifiers.length === 0 && !isTableRow && priorCitationEnd < 0 && span.start < 20 && index > 0 && !lines[index - 1].inFence) {
    for (const other of inlineSpans(lines[index - 1].text).reverse()) {
      const before = identifiers.length;
      push(other.body);
      if (identifiers.length === before) break;
    }
  }
  // The nearest symbol is always a candidate even when it is short and lowercase; otherwise a
  // `flush` next to the citation loses to a `restoreSnapshot` three words away.
  const near = new Set(identifiers.slice(0, Math.max(nearestOnLine, 1)));
  const strong = identifiers.filter((id) => near.has(id) || forced.includes(id) || /[A-Z_]/.test(id) || id.length >= 8);
  return { identifiers, strong: strong.length > 0 ? strong : identifiers.filter((id) => id.length >= 4) };
}

function firstSubstantiveLine(lines, from, direction) {
  for (let inner = from; inner >= 0 && inner < lines.length; inner += direction) {
    if (lines[inner].isFenceMarker) return null;
    const candidate = lines[inner].text.trim();
    if (candidate === "" || candidate === "{" || candidate === "}" || candidate.startsWith("//") || candidate.startsWith("$")) continue;
    return candidate;
  }
  return null;
}

/**
 * The fenced source quote a citation belongs to, if there is one. This is the highest-precision
 * anchor available — it is a literal line of the file, not a name — and it is checked in both
 * directions because the pages use both layouts: `path:line:` then the fence (§1.1 of 01-model),
 * and the fence then `(path:line)` underneath it (§1.3). Checking only forwards left every
 * citation of the second shape unanchored, which is how `types.ts:441` sat six lines wrong.
 */
function collectQuote(lines, index) {
  for (let cursor = index + 1; cursor <= index + 3 && cursor < lines.length; cursor += 1) {
    if (lines[cursor].text.trim() === "") continue;
    if (!lines[cursor].isFenceMarker) break;
    return firstSubstantiveLine(lines, cursor + 1, 1);
  }
  for (let cursor = index - 1; cursor >= index - 2 && cursor >= 0; cursor -= 1) {
    if (lines[cursor].text.trim() === "") continue;
    if (!lines[cursor].isFenceMarker) break;
    return firstSubstantiveLine(lines, cursor - 1, -1);
  }
  return null;
}

export { collectAnchors, collectQuote, fenceAnchor };
