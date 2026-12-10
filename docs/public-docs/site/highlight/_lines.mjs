/**
 * @module highlight/_lines
 *
 * Per-line features of a code block, for blocks/code.mjs: line numbers, highlighted
 * lines, and numbered annotations. Not registered itself (the `_` prefix).
 *
 * All three are drawn with EMPTY spans whose visible text comes from CSS (`::before`
 * content from a `data-n` attribute, styled in assets/css/62-code-frame.css). Generated
 * content is not part of the element's text, so the copy button (which copies the
 * `<code>` element's textContent) and a mouse selection copy the code alone:
 *
 *   <span class="ln" data-n="12" aria-hidden…>  a line number (repo line 12)
 *   <span class="ln hl" aria-hidden…></span>    a highlighted line, without numbers
 *   <span class="code-anno" data-n="1" …></span> annotation badge 1, at the end of a line
 *
 * The spans are inserted at line boundaries of the highlighted HTML. That is safe
 * because highlight/_scan.mjs never lets a `<span>` cross a newline, and an escaped or
 * unhighlighted block has no tags at all.
 *
 * Annotations (spec 4.1). The source file carries a trailing `// (1)` (or `# (1)`)
 * comment on a line, and the page follows the fence with the directive and an ordered
 * list, one item per number:
 *
 *   ```ts
 *   const app = createOmega({ model }); // (1)
 *   ```
 *   <!-- annotations -->
 *   1. `createOmega` builds the application once; reuse it.
 *
 * On GitHub the comment vanishes and the list reads as a list under the code. On the
 * site the markers become badges, the list becomes the notes under the code, and the
 * markers (with the spaces before them) are not part of the copied code.
 *
 * A marker may also open a trailing comment, `const now = next(); // (1) one week later`:
 * the badge is drawn, and the comment stays in the code without its number
 * (`// one week later`), so the copied code keeps the comment the example file has.
 */

/** A trailing annotation marker: `// (1)` or `# (1)`, with the spaces before it. */
const MARKER = /[ \t]*(?:\/\/|#)[ \t]*\((\d{1,2})\)[ \t]*$/;
/** A marker that opens a trailing comment: `// (1) text` or `# (1) text`, the comment after a space or at the line start. */
const MARKER_WITH_TEXT = /(^|[ \t]+)(\/\/|#)[ \t]*\((\d{1,2})\)[ \t]+(\S.*?)[ \t]*$/;
const DIRECTIVE = /^\s*<!--\s*annotations\s*-->\s*$/;
const ITEM = /^\s{0,3}(\d{1,2})[.)]\s+(.*)$/;
const CONTINUATION = /^\s{2,}\S/;

/**
 * `{3,5-7}` → Set {3, 5, 6, 7}. Throws on anything that is not a list of line numbers and
 * ranges, or on a number past `lineCount`.
 */
export function parseLineSet(text, lineCount) {
  const lines = new Set();
  if (text === undefined || text === null) return lines;
  for (const part of text.split(",").map((piece) => piece.trim())) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!match) throw new Error(`line highlights {${text}}: "${part}" is not a line number or a range like 5-7`);
    const from = Number(match[1]);
    const to = Number(match[2] ?? match[1]);
    if (from < 1 || to < from) throw new Error(`line highlights {${text}}: ${part} is an empty range`);
    if (to > lineCount) throw new Error(`line highlights {${text}}: line ${to} is past the end of the block (${lineCount} lines)`);
    for (let line = from; line <= to; line += 1) lines.add(line);
  }
  return lines;
}

/**
 * The annotations that follow a fence: the `<!-- annotations -->` directive (after blank
 * lines, if any) and the ordered list under it. Null when the next non-blank line is not
 * the directive.
 *
 * @param {string[]} lines  the document's lines
 * @param {number} from  the index just past the closing fence
 * @returns {{ notes: string[], next: number } | null}  one text per list item, in order
 */
export function readAnnotations(lines, from) {
  let at = from;
  while (at < lines.length && lines[at].trim() === "") at += 1;
  if (at >= lines.length || !DIRECTIVE.test(lines[at])) return null;
  at += 1;
  while (at < lines.length && lines[at].trim() === "") at += 1;
  const notes = [];
  while (at < lines.length) {
    const item = ITEM.exec(lines[at]);
    if (item) {
      notes.push(item[2]);
      at += 1;
    } else if (notes.length > 0 && CONTINUATION.test(lines[at])) {
      notes[notes.length - 1] += ` ${lines[at].trim()}`;
      at += 1;
    } else if (notes.length > 0 && lines[at].trim() === "" && ITEM.test(lines[at + 1] ?? "")) {
      at += 1; // a loose list: a blank line between items
    } else {
      break;
    }
  }
  if (notes.length === 0) throw new Error("<!-- annotations --> must be followed by an ordered list (1. …), one item per // (n) marker");
  return { notes, next: at };
}

/**
 * Take the annotation markers out of the code.
 *
 * @returns {{ code: string, marks: Map<number, number[]> }}  `marks`: line index → note numbers
 */
export function stripMarkers(code, noteCount) {
  const marks = new Map();
  const used = new Set();
  const lines = code.split("\n").map((line, index) => {
    const bare = MARKER.exec(line);
    const texted = bare ? null : MARKER_WITH_TEXT.exec(line);
    if (!bare && !texted) return line;
    const number = Number(bare ? bare[1] : texted[3]);
    if (number < 1 || number > noteCount) {
      throw new Error(`annotation marker (${number}) has no note: the list under the code has ${noteCount} item(s)`);
    }
    marks.set(index, [number]);
    used.add(number);
    return bare ? line.slice(0, bare.index) : `${line.slice(0, texted.index)}${texted[1]}${texted[2]} ${texted[4]}`;
  });
  for (let number = 1; number <= noteCount; number += 1) {
    if (!used.has(number)) throw new Error(`annotation ${number} is not marked in the code: add a trailing // (${number}) to its line`);
  }
  return { code: lines.join("\n"), marks };
}

/**
 * Insert the line spans into highlighted HTML. Returns `html` unchanged when there is
 * nothing to add, so a plain block's HTML is exactly the highlighter's.
 *
 * @param {string} html  highlighted HTML (no tag crosses a newline)
 * @param {{ start?: number | null, highlights?: Set<number>, marks?: Map<number, number[]>,
 *   anchor?: ((line: number) => string | null) | null }} features
 *   `start`: the number of the first line (null for no numbers); `highlights`: 1-based
 *   lines of the block to highlight; `marks`: line index → annotation numbers; `anchor`: the id
 *   of a numbered line (blocks/_line-anchors.mjs), or null to leave that line without one
 */
export function decorateLines(html, { start = null, highlights = new Set(), marks = new Map(), anchor = null } = {}) {
  if (start === null && highlights.size === 0 && marks.size === 0) return html;
  return html
    .split("\n")
    .map((line, index) => {
      const lit = highlights.has(index + 1);
      let prefix = "";
      const id = start !== null && anchor ? anchor(start + index) : null;
      if (id) prefix = `<a class="${lit ? "ln hl" : "ln"}" id="${id}" href="#${id}" data-n="${start + index}" aria-hidden="true" tabindex="-1"></a>`;
      else if (start !== null) prefix = `<span class="${lit ? "ln hl" : "ln"}" data-n="${start + index}" aria-hidden="true"></span>`;
      else if (lit) prefix = `<span class="ln hl" aria-hidden="true"></span>`;
      const badges = (marks.get(index) ?? [])
        .map((number) => `<span class="code-anno" data-n="${number}" role="img" aria-label="note ${number}"></span>`)
        .join("");
      return `${prefix}${line}${badges}`;
    })
    .join("\n");
}

/** The notes under an annotated block, numbered to match the badges. */
export function notesHtml(notes, inline) {
  const items = notes.map((text, index) => `<li data-n="${index + 1}">${inline(text)}</li>`).join("");
  return `<ol class="code-notes">${items}</ol>`;
}
