/**
 * @module blocks/code
 *
 * Fenced code blocks, read the way scripts/check-public-docs.mjs reads them. A block is
 * rendered as:
 *
 *   <div class="code-block[ code-output][ code-screen]" data-lang="ts">
 *     <div class="code-head">title · chips · language</div>   (highlight/_frame.mjs)
 *     <button class="copy">Copy</button>                        (not on output blocks)
 *     <pre><code class="language-ts">highlighted code</code></pre>
 *     <p class="code-check-note">what Checked in CI means</p>   (output blocks, checkNoteHtml)
 *     captions: one per verified-by marker stacked above the fence
 *     <ol class="code-notes">…</ol>                              (annotated blocks)
 *   </div>
 *
 * What the Markdown can say, all of it invisible or plain on GitHub:
 *   - `<!-- include: path#L12-L30 -->` above the fence: the title bar links the file at
 *     the repository ref, the lines are numbered 12 to 30 as in the repository, and a
 *     "Tested" chip links the test CI runs for that file (highlight/_frame.mjs testedBy);
 *   - `<!-- verified-by: script -->`: a "Verified by" caption and a "Tested" chip;
 *   - `<!-- output-of: cmd -->` (blocks/code-output.mjs): an output block, titled
 *     "Output · cmd" with a "Checked in CI" chip, muted, with no copy button;
 *   - the info string: ```ts title="agent.ts" {3,5-7} screen — a title for a block
 *     with no include, lines 3 and 5 to 7 of the block highlighted, and `screen` for a
 *     captured terminal screen (a `text` block, usually an output block, drawn as a terminal);
 *   - `<!-- annotations -->` and an ordered list right after the fence: numbered notes
 *     for the `// (n)` markers in the code (highlight/_lines.mjs).
 *
 * The text of the `<code>` element is always the fence body, less any annotation
 * markers, so the copy button copies what the reader would type. Line numbers, badges
 * and chips are drawn by CSS from attributes (assets/css/62-code-frame.css), and token
 * colours come from assets/css/61-code-tokens.css.
 *
 * Two registries plug in here, so neither needs this file edited:
 *   - highlight/: a highlighter registered for the fence's language colours the code;
 *     with none, the code is escaped as plain text;
 *   - diagram/: a renderer registered for the fence's language (`mermaid`) replaces the
 *     code block with its own HTML.
 */

import { escapeHtml } from "../lib/html.mjs";
import { diagramFor } from "../diagram/index.mjs";
import { highlight } from "../highlight/index.mjs";
import { checkNoteHtml, codeError, firstLine, headHtml, parseInfo, parseOutputOf, testedBy } from "../highlight/_frame.mjs";
import { decorateLines, notesHtml, parseLineSet, readAnnotations, stripMarkers } from "../highlight/_lines.mjs";
import { lineAnchorId, lineAnchors } from "./_line-anchors.mjs";

const CAPTION_LABELS = { include: "Source", "verified-by": "Verified by" };

/**
 * The name of a code block's scroll region: a long line scrolls the <pre> sideways, so it is
 * focusable and labelled for keyboard users (UX-21; axe `scrollable-region-focusable`).
 */
function regionLabel(title, language, output) {
  if (output) return "Output";
  return title ? `Code: ${title}` : language ? `Code (${language})` : "Code";
}

/**
 * A fence opener: three or more backticks or tildes, then an info string whose first
 * word is the language. A backtick fence's info string may not contain a backtick
 * (that line is inline code). `info` is the whole info string (`ts title="x.ts"`).
 */
export function fenceOpener(line) {
  const match = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match || (match[2][0] === "`" && match[3].includes("`"))) return null;
  const language = match[3].trim().split(/[\s{]/)[0] ?? "";
  return { indent: match[1].length, char: match[2][0], length: match[2].length, language, info: match[3].trim() };
}

/** The closer is the opener's character, at least as long, and nothing else. */
export function isFenceCloser(line, opener) {
  const match = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
  return Boolean(match) && match[1][0] === opener.char && match[1].length >= opener.length;
}

/**
 * The captions under a fenced block, one per provenance marker stacked above it, except
 * `shown`: the include the title bar already links (see highlight/_frame.mjs headHtml).
 */
export function provenanceCaption(provenance, shown = null) {
  if (!provenance) return "";
  return provenance
    .filter((entry) => entry !== shown && entry.href && CAPTION_LABELS[entry.kind])
    .map(
      (entry) =>
        `<div class="code-source">${CAPTION_LABELS[entry.kind]}: ` +
        `<a href="${escapeHtml(entry.href)}" target="_blank" rel="noopener noreferrer"><code>${escapeHtml(entry.target)}</code></a></div>`
    )
    .join("");
}

/** Run a step that may reject the author's Markdown, naming the page in the error. */
function checked(state, step) {
  try {
    return step();
  } catch (error) {
    throw codeError(state, error.message);
  }
}

export const block = {
  name: "code",
  order: 20,
  // Leading whitespace is allowed so a fence indented under a list item still renders
  // as code instead of leaking backticks into prose.
  read({ lines, index, line, provenance, options, state, inline }) {
    const fence = fenceOpener(line);
    if (!fence) return null;
    const language = fence.language || "text";
    const body = [];
    let at = index + 1;
    while (at < lines.length && !isFenceCloser(lines[at], fence)) {
      body.push(lines[at].slice(fence.indent));
      at += 1;
    }
    let next = at + 1; // past the closing fence
    let code = body.join("\n");

    const diagram = diagramFor(language);
    if (diagram) return { html: diagram.render(code, { language, info: fence.info, provenance, options }), next };

    const markers = provenance ?? [];
    const include = markers.find((entry) => entry.kind === "include" && entry.href) ?? null;
    const output = markers.find((entry) => entry.kind === "output-of") ?? null;
    const info = parseInfo(fence.info);

    // Annotations: the directive and its list follow the fence, and are consumed here.
    const annotations = checked(state, () => readAnnotations(lines, next));
    let marks = new Map();
    if (annotations) {
      ({ code, marks } = checked(state, () => stripMarkers(code, annotations.notes.length)));
      next = annotations.next;
    }
    const highlights = checked(state, () => parseLineSet(info.lines, code.split("\n").length));

    const highlighted = checked(state, () => highlight(code, language));
    const anchors = include ? lineAnchors(state) : null;
    const anchor = include ? (line) => anchors.take(lineAnchorId(include.target, line)) : null;
    const html = decorateLines(highlighted, { start: include ? firstLine(include.target) : null, highlights, marks, anchor });
    const numbered = include ? ` class="numbered ln-w${String(firstLine(include.target) + code.split("\n").length - 1).length}"` : "";
    const classes = ["code-block", output ? "code-output" : "", info.words.has("screen") ? "code-screen" : ""].filter(Boolean).join(" ");
    const head = headHtml({ language, title: info.title, include, tested: testedBy(markers), output: output ? parseOutputOf(output.target) : null, stamp: options.stamp });

    return {
      html:
        `<div class="${classes}" data-lang="${escapeHtml(language)}">` +
        head +
        (output ? "" : `<button class="copy" type="button" aria-label="Copy code">Copy</button><span class="copy-status sr-only" role="status" aria-live="polite" aria-atomic="true"></span>`) +
        `<pre${numbered} tabindex="0" role="region" aria-label="${escapeHtml(regionLabel(info.title, language, Boolean(output)))}"><code class="language-${escapeHtml(language)}">${html}</code></pre>` +
        checkNoteHtml({ output: output ? parseOutputOf(output.target) : null }) +
        provenanceCaption(provenance, include) +
        (annotations ? notesHtml(annotations.notes, inline) : "") +
        `</div>`,
      next
    };
  }
};
