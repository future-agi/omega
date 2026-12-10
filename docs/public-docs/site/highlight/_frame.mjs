/**
 * @module highlight/_frame
 *
 * The frame around a code block, for blocks/code.mjs: the info string's attributes,
 * the title bar, and the evidence chips. Not registered itself (the `_` prefix).
 *
 * The title bar (`.code-head`) holds, left to right:
 *   - the title: for an `<!-- include: path#Lx-Ly -->` block, the `Source:` caption
 *     (a link to the file at the repository ref) and the line range; else the info
 *     string's `title="x.ts"`; for an output block, `Output · <command>`;
 *   - a "Tested" chip linking to the test CI runs for this code (see `testedBy`), or,
 *     on an output block, a "Checked in CI" chip;
 *   - the language.
 * The copy button sits beside the bar, not in it: assets/js/30-copy.js copies the first
 * `<code>` of the button's parent, which must be the block's code.
 */

import path from "node:path";
import { escapeHtml } from "../lib/html.mjs";

/** Languages whose name is not worth a chip. */
const QUIET_LANGUAGES = new Set(["text", "txt", "plaintext", "plain", ""]);

/**
 * The attributes after the language in a fence's info string:
 *   ```ts title="agent.ts" {3,5-7} screen
 *
 * @returns {{ title: string | null, lines: string | null, words: Set<string> }}
 *   `lines` is the text inside `{…}` (see highlight/_lines.mjs parseLineSet); `words`
 *   are the other bare words (`screen`).
 */
export function parseInfo(info) {
  let rest = info.replace(/^[^\s{]*/, "");
  const title = /(?:^|\s)title=(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(rest);
  if (title) rest = rest.replace(title[0], " ");
  const lines = /\{([^}]*)\}/.exec(rest);
  if (lines) rest = rest.replace(lines[0], " ");
  return {
    title: title ? (title[1] ?? title[2] ?? title[3]) : null,
    lines: lines ? lines[1] : null,
    words: new Set(rest.split(/\s+/).filter(Boolean))
  };
}

/**
 * The runner that executes an included file in CI, by the rules of spec 4.4
 * (`include-tested`), as the repo path of the test a reader should see; null when the
 * file is not run by CI (a migration "before" file, a config file, any other path).
 *
 *   examples/cookbook/NN-slug/**        → examples/cookbook/NN-slug/index.test.mjs
 *                                          (examples/cookbook/run-all.mjs fails a recipe
 *                                          without one, so the file always exists)
 *   docs/developer-guide/examples/*.mjs → docs/developer-guide/examples/run-all.mjs
 *                                          (`pnpm check:guide-examples` in CI)
 *   examples/docs/**\/<name>.ts         → its sibling <name>.test.ts (`pnpm docs:snippets`;
 *                                          the include-tested gate fails a snippet
 *                                          without one). Not `_shared/`, `_fixtures/`,
 *                                          `_templates/` or a migration `before/` file.
 */
export function runnerFor(file) {
  const recipe = /^examples\/cookbook\/(\d{2}-[a-z0-9-]+)\//.exec(file);
  if (recipe) return `examples/cookbook/${recipe[1]}/index.test.mjs`;
  if (/^docs\/developer-guide\/examples\/(?!run-all)[^/]+\.mjs$/.test(file)) return "docs/developer-guide/examples/run-all.mjs";
  if (file.startsWith("examples/docs/")) {
    const segments = file.split("/").slice(2, -1);
    if (segments.some((segment) => segment.startsWith("_") || segment === "before")) return null;
    if (/\.test\.(?:ts|mts|tsx|mjs|js)$/.test(file)) return file;
    const snippet = /^(.*)\.(ts|mts|tsx|mjs|js)$/.exec(file);
    return snippet ? `${snippet[1]}.test.${snippet[2]}` : null;
  }
  return null;
}

const encodePath = (relative) => relative.split("/").map(encodeURIComponent).join("/");

/**
 * The test behind a block's "Tested" chip, or null.
 *
 * A `verified-by` marker names the test itself, and its link has been through the link
 * gate. For an include, the test comes from `runnerFor`, and its link is derived from the
 * include's (already gate-checked) link by swapping the file path, rather than resolved a
 * second time: the runners named above guarantee the file exists, and resolving it again
 * would count and report it as a second snippet source.
 *
 * @param {Array<{ kind: string, target: string, href: string | null }>} markers  the block's provenance
 * @returns {{ href: string, path: string } | null}
 */
export function testedBy(markers) {
  const verified = markers.find((marker) => marker.kind === "verified-by" && marker.href);
  if (verified) return { href: verified.href, path: verified.target };
  const include = markers.find((marker) => marker.kind === "include" && marker.href);
  if (!include) return null;
  const file = path.posix.normalize(include.target.split("#")[0]);
  const test = runnerFor(file);
  if (!test) return null;
  const base = include.href.split("#")[0];
  const encoded = encodePath(file);
  if (!base.endsWith(`/${encoded}`)) return null;
  return { href: `${base.slice(0, base.length - encoded.length)}${encodePath(test)}`, path: test };
}

/** `<!-- output-of: cmd [cwd=dir] [timeout=s] -->` → { command, cwd }, as scripts/check-doc-outputs.mjs reads it. */
export function parseOutputOf(text) {
  let command = text.trim();
  let cwd = null;
  for (;;) {
    const attribute = /\s+(cwd|timeout)=(\S+)$/.exec(command);
    if (!attribute) break;
    if (attribute[1] === "cwd") cwd = attribute[2];
    command = command.slice(0, attribute.index);
  }
  return { command, cwd };
}

/** The first line number of an include (`path#L12-L30` → 12), or 1 for a whole file. */
export function firstLine(target) {
  const range = /#L(\d+)-L\d+$/.exec(target);
  return range ? Number(range[1]) : 1;
}

/**
 * The title bar.
 *
 * @param {{ language: string, title: string | null, include: object | null, tested: object | null,
 *   output: { command: string, cwd: string | null } | null, stamp?: { chip(path: string): { state: string, text: string, title: string } } }} frame
 *   `stamp` (lib/evidence.mjs createStamp) words the Tested chip from the build's
 *   test evidence: "Passed in CI · runner · sha", "Failed in CI · …" or "Not run in this build".
 */
export function headHtml({ language, title, include, tested, output, stamp }) {
  const parts = [];
  if (output) {
    const where = output.cwd ? ` title="Run from ${escapeHtml(output.cwd)}/"` : "";
    parts.push(`<span class="code-title"${where}>Output · <code>${escapeHtml(output.command)}</code></span>`);
  } else if (include) {
    const [file, range] = include.target.split("#");
    const label = title ?? file;
    parts.push(
      `<span class="code-source">Source: <a href="${escapeHtml(include.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a></span>`
    );
    if (range) parts.push(`<span class="code-range">${escapeHtml(range.replace("-", "–"))}</span>`);
  } else if (title) {
    parts.push(`<span class="code-title">${escapeHtml(title)}</span>`);
  }
  parts.push(`<span class="code-fill"></span>`);
  if (output) {
    // The build carries test results (--evidence) per test file, and none for an output check, so
    // the chip says what CI does and, beside it, that this build has no result: no check mark.
    parts.push(
      `<span class="code-chip code-checked" data-evidence="not-run" title="CI runs this command and fails when its output differs from this block; this build carries no result for that check">Checked in CI</span>` +
        `<span class="code-check-state" data-evidence="not-run">· no result in this build</span>`
    );
  } else if (tested) {
    const label = stamp ? stamp.chip(tested.path) : null;
    parts.push(
      `<a class="code-chip code-tested"${label ? ` data-evidence="${label.state}"` : ""} href="${escapeHtml(tested.href)}" target="_blank" rel="noopener noreferrer" ` +
        `title="${escapeHtml(label ? label.title : `CI runs ${tested.path}`)}">${escapeHtml(label ? label.text : "Tested")}</a>`
    );
  }
  if (!output && !QUIET_LANGUAGES.has(language)) parts.push(`<span class="code-lang">${escapeHtml(language)}</span>`);
  return `<div class="code-head">${parts.join("")}</div>`;
}

/** What an output block's "Checked in CI" chip means, as visible text under the output. */
export function checkNoteHtml({ output }) {
  if (!output) return "";
  return `<p class="code-check-note">Checked in CI: CI runs this command and fails when its output differs from this block.</p>`;
}

/**
 * An Error that says where it happened. A block cannot see its page's file name, so the
 * message names the page title (its first H1) and the last heading before the block.
 */
export function codeError(state, message) {
  const headings = state?.headings ?? [];
  const title = headings.find((heading) => heading.depth === 1);
  const last = headings.at(-1);
  const where = [];
  if (title) where.push(`page "${title.text}"`);
  if (last && last !== title) where.push(`after "${last.text}"`);
  return new Error(`${where.length > 0 ? `${where.join(", ")}: ` : ""}code block: ${message}`);
}
