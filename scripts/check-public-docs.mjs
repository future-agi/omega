#!/usr/bin/env node
/**
 * Docs gate for the public documentation set: every code block comes from a file, every
 * `file:line` points at a line that exists, every relative link resolves.
 *
 * The public pages make promises that go stale without anyone touching them. A snippet pasted into
 * a page stops matching the code it was copied from on the next refactor. A `framework.ts:1370`
 * citation points at a different function once 200 lines move above it. A link to
 * `sandbox-and-permissions.md` survives the page being split in two. None of that shows up in a
 * diff, because the diff does not include the page. This gate reads the pages and checks them
 * against the tree.
 *
 * Files scanned (repo-relative): `docs/public-docs/**\/*.md`, `docs/developer-guide/*.md`,
 * `README.md`, and `examples/cookbook/**\/README.md`.
 *
 * The checks:
 *
 *   include      Every fence tagged js, mjs, ts, tsx, json, jsonc, py or python (plus the aliases
 *                javascript, typescript, jsx, cjs, mts, cts) must be preceded, on its previous
 *                non-empty line, by `<!-- include: <repo-relative path>[#L<start>-L<end>] -->`, and
 *                its body must equal exactly those lines of that file (the whole file when there
 *                is no range). The first differing line is reported. A marker may sit on any other
 *                fence too, and is then checked the same way. `--fix` rewrites each marked fence
 *                body from its file, so writers edit the file and sync the page.
 *   verified-by  `<!-- verified-by: <repo-relative path> -->` before a (shell) fence must name a
 *                file that exists. It names the script CI runs to execute those commands.
 *   citation     Every `path/to/file.ts:123` or `path/to/file.ts:123-140` outside a fence must name
 *                an existing repo-relative file with at least that many lines. URLs and link
 *                destinations are not citations. A bare `models.ts:12` is a violation (it is not
 *                repo-relative); the report suggests the matching repo paths.
 *                `citation-symbol-elsewhere`: where the text before a citation names exactly one code
 *                symbol and the citation follows it (`Name` at `x.ts:12`, `Name`: `x.ts:12`, `Name`
 *                (`x.ts:12`), or in the next table cell), the cited lines must show that name or lie
 *                inside its declaration. The report says where the symbol is declared. See
 *                namedCitations for what is compared.
 *   citation-lock Every citation the citation check accepts must still show the text recorded for it
 *                in `docs/citations.lock.json`. The lock holds, per page, per citation string, one
 *                entry per occurrence on that page (in page order): the trimmed first cited line and
 *                the first 12 hex digits of the sha256 of the trimmed cited lines joined by "\n".
 *                `citation-lock-changed`: the cited lines no longer hash to the entry; the message says
 *                where the locked text is now (searched in the cited file, nearest to the old line
 *                first), or that it is gone. `citation-lock-missing`: a citation with no entry. A
 *                citation repointed to its locked text under new numbers (by hand or by
 *                `scripts/docs/heal-citations.mjs --fix`) passes: it is matched to an entry of the same
 *                page and file that shows its current text and that no citation still claims (see
 *                checkCitationLock for the exact rule), and `--update-lock` then renames the entry.
 *                Citations the citation check rejects are skipped (an out-of-range one that has an
 *                entry is still compared).
 *                Sharded: when `docs/citations.lock/` exists, the lock is one file per page there,
 *                `docs/citations.lock/<page>.json`, each in this schema holding only its page
 *                (scripts/docs/gates/_citation-lock-shards.mjs), so packets editing different pages
 *                never rewrite one file.
 *                Skipped, with a note, while the lockfile does not exist. `--update-lock` rewrites the
 *                lockfile from the current tree for the selected pages (all pages: entries of pages
 *                no longer scanned are dropped) and reports every entry whose text it re-recorded.
 *                Run it only after a person or heal-citations has checked the citations: it records
 *                whatever the citations point at now.
 *   link        Every relative markdown link, reference definition, `href=` and `src=` outside a
 *                fence or inline code must resolve to an existing file or directory. Heading
 *                anchors are the site builder's job; a `#L10-L20` fragment on a non-markdown
 *                target is checked against that file's line count.
 *   cli-families (opt-in, `--cli-families`) The set of top-level command families documented in
 *                `docs/public-docs/reference/cli.md` must equal the set in
 *                `node packages/cli/dist/index.js help --all`. Skipped, with a note, when that
 *                page does not exist yet.
 *
 * Paths are matched CASE-SENSITIVELY on every platform. macOS resolves `readme.md` to `README.md`;
 * the Linux CI runner does not, and a page that passes locally must not fail there.
 *
 * How the cli-families check reads the page. A family counts as documented when the page shows
 * `omega <family>` in inline code, or at command position in a fenced block (line start, after a
 * `$ ` prompt, or after `&&`, `;`, `|`), or names it as a bare inline-code token in a heading or in
 * the first cell of a table whose header's first cell mentions "family" or "command". Never
 * "extra": the meta command `help`, aliases the help text declares with `(also: omega <alias>)`,
 * and aliases the page declares (a line starting "Aliases:", or a table column headed "Aliases").
 * Page-declared aliases are taken on trust; `help --all` does not list them, so nothing checks them.
 * Also never "extra": a family `help --all` leaves out on purpose but main() dispatches (the EE-only
 * `serve`), verified against `cli-main.js` beside the CLI entry with the reference generator's reader
 * (scripts/docs/generate-cli-reference.mjs); the report lists them as `hiddenFromHelp`. With
 * `--cli-help-file`, or without that file, nothing is exempt this way.
 *
 * A `--paths` entry that selects no page exits 2, so a typo cannot turn the gate into "0 files, OK".
 *
 * DOCS GATES (Docs v2, spec 4.4). Every module in `scripts/docs/gates/` (except `_*.mjs` and
 * `*.test.mjs`) is a further check, discovered by file name and run after the checks above:
 * include-tested, fence-lang, page-meta, no-internal-ids, visible-citations, model-ids, redirects,
 * stubs, feature-coverage, and any gate added later as a file. `scripts/docs/gates/_runner.mjs`
 * documents the contract. They scan the same files plus the pages the site renders through
 * INCLUDES. Their violations present when they were added are in `scripts/docs/gates/baseline.json`
 * and do not fail; that baseline may only shrink (`--update-baseline`). `--release` ignores it and
 * fails on stub pages. `--no-gates` runs only the checks above (their own tests use it).
 *
 * KNOWN GAPS, so a pass is not read as more than it is:
 *   - An include proves the page shows what the file says. It does not prove the file runs; that is
 *     the cookbook and snippet runners' job.
 *   - A citation is compared with a name only when that name stands directly before it. For any other
 *     citation ("the check runs in `x.ts:5-9`", two names, a plain word like `stream`) the citation
 *     check proves the line exists, and the citation-lock check proves the cited text is what it was
 *     when the lock was last written, which is only as good as the review done before `--update-lock`.
 *   - A bare `:12` after a citation (the same file, another line) is not read. Write it in full.
 *   - The lock keys an entry by the citation string and its occurrence on the page, so a second
 *     identical citation added above the first shifts which entry each one is compared with; both
 *     cite the same lines, so they compare equal anyway.
 *   - Heading anchors (`page.md#section`) are not checked here; `docs/public-docs/site/build.mjs`
 *     fails on those.
 *   - Fences inside blockquotes are not detected.
 *
 *   node scripts/check-public-docs.mjs                     # gate: exit 1 on any violation
 *   node scripts/check-public-docs.mjs --json              # machine output
 *   node scripts/check-public-docs.mjs --paths docs/public-docs/quickstart.md,README.md
 *   node scripts/check-public-docs.mjs --fix               # sync include fences from their files
 *   node scripts/check-public-docs.mjs --cli-families      # also compare reference/cli.md to help --all
 *   node scripts/check-public-docs.mjs --only link,citation
 *   node scripts/check-public-docs.mjs --update-lock --paths docs/public-docs/concepts.md   # re-record one page's citations
 *   node scripts/check-public-docs.mjs --lock-file <json>  # another lockfile (default docs/citations.lock.json)
 *
 * Exit codes: 0 no violations; 1 one or more violations; 2 bad arguments.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readDispatchFamilies } from "./docs/generate-cli-reference.mjs";
import { defaultCitationLock, isShardedLock, readShardedLock, writeShardedLock } from "./docs/gates/_citation-lock-shards.mjs";
import { formatGateSummary, GATE_NAMES, runGates } from "./docs/gates/_runner.mjs";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The checks in this file. The docs gates in scripts/docs/gates/ follow them in CHECKS. */
export const CORE_CHECKS = ["include", "verified-by", "citation", "citation-lock", "link", "cli-families"];
export const CHECKS = [...CORE_CHECKS, ...GATE_NAMES];
export const DEFAULT_CITATION_LOCK = "docs/citations.lock.json";
export const CITATION_LOCK_VERSION = 1;
export const INCLUDE_LANGUAGES = new Set(["js", "mjs", "ts", "tsx", "json", "jsonc", "py", "python"]);
/** Aliases for the same languages. Checked too, so a different tag is not a way around the rule. */
export const INCLUDE_LANGUAGE_ALIASES = new Set(["javascript", "typescript", "jsx", "cjs", "mts", "cts"]);
export const DEFAULT_CLI_DOC = "docs/public-docs/reference/cli.md";
export const DEFAULT_CLI_BIN = "packages/cli/dist/index.js";

const INCLUDE_CANDIDATE = /^<!--\s*include\s*:/;
const INCLUDE_MARKER = /^<!--\s*include:\s*([^\s#]+)(?:#L(\d+)-L(\d+))?\s*-->$/;
const VERIFIED_CANDIDATE = /^<!--\s*verified-by\s*:/;
const VERIFIED_MARKER = /^<!--\s*verified-by:\s*(\S+?)\s*-->$/;
const FENCE_OPEN = /^(\s*)(`{3,}|~{3,})(.*)$/;
const URL_PATTERN = /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s<>`'")\]]*/g;
const CITATION_EXTENSIONS =
  "tsx?|mts|cts|jsx?|mjs|cjs|jsonc?|jsonl|py|mdx?|sh|bash|zsh|ya?ml|toml|html?|s?css|sql|txt|rs|go|java|kt|swift|rb|example|lock|cfg|ini|conf|proto|graphql";
const CITATION = new RegExp(
  String.raw`(?<![\w.\/@+~$-])((?:\.{1,2}\/|\/)?(?:[\w@+.-]+\/)*(?:[\w@+-][\w@+.-]*\.(?:${CITATION_EXTENSIONS})|Dockerfile|Makefile|Containerfile)):(\d+)(?:-(\d+))?(?!\w)`,
  "g"
);

// ---------------------------------------------------------------------------------------------
// Markdown scanning
// ---------------------------------------------------------------------------------------------

/** Split text into lines the way every check counts them: `\r\n` folded, no phantom last line. */
export function toLines(text) {
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Fences, markers and comment state for one page. Fences follow CommonMark closely enough for
 * docs: a closer uses the same character, is at least as long as the opener, and carries no info
 * string; an unclosed fence runs to the end of the page.
 */
export function scanMarkdown(text) {
  const lines = toLines(text);
  const inFence = new Uint8Array(lines.length);
  const inComment = new Uint8Array(lines.length);
  const fences = [];
  const markers = [];
  let open = null;
  let commentOpen = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (open) {
      inFence[index] = 1;
      const close = /^(\s*)(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[2][0] === open.char && close[2].length >= open.length) {
        open.close = index;
        open = null;
      }
      continue;
    }
    if (commentOpen) {
      inComment[index] = 1;
      if (line.includes("-->")) commentOpen = false;
      continue;
    }
    const fence = FENCE_OPEN.exec(line);
    if (fence && !(fence[2][0] === "`" && fence[3].includes("`"))) {
      const info = fence[3].trim();
      open = {
        open: index,
        close: null,
        indent: fence[1],
        char: fence[2][0],
        length: fence[2].length,
        info,
        lang: (info.split(/[\s{]/)[0] ?? "").toLowerCase(),
        markers: []
      };
      fences.push(open);
      inFence[index] = 1;
      continue;
    }
    const trimmed = line.trim();
    if (INCLUDE_CANDIDATE.test(trimmed)) {
      const match = INCLUDE_MARKER.exec(trimmed);
      markers.push(
        match
          ? { kind: "include", line: index, path: match[1], start: match[2] ? Number(match[2]) : null, end: match[3] ? Number(match[3]) : null }
          : { kind: "include", line: index, malformed: true, raw: trimmed }
      );
      continue;
    }
    if (VERIFIED_CANDIDATE.test(trimmed)) {
      const match = VERIFIED_MARKER.exec(trimmed);
      markers.push(match ? { kind: "verified-by", line: index, path: match[1] } : { kind: "verified-by", line: index, malformed: true, raw: trimmed });
      continue;
    }
    const lastOpen = line.lastIndexOf("<!--");
    if (lastOpen !== -1 && !line.slice(lastOpen).includes("-->")) commentOpen = true;
  }
  // A fence owns the contiguous run of marker lines (blank lines allowed) directly above it.
  const markerAt = new Map(markers.map((marker) => [marker.line, marker]));
  for (const fence of fences) {
    for (let index = fence.open - 1; index >= 0; index -= 1) {
      if (lines[index].trim() === "") continue;
      const marker = markerAt.get(index);
      if (!marker || inFence[index]) break;
      marker.fence = fence;
      fence.markers.push(marker);
    }
  }
  return { lines, inFence, inComment, fences, markers };
}

/** Remove single-line HTML comments; they are not rendered, so they cite and link nothing. */
function stripComments(line) {
  return line.replace(/<!--.*?(?:-->|$)/g, (match) => " ".repeat(match.length));
}

/** Blank out inline code spans (for link extraction: `[a](b)` in code is not a link). */
export function stripInlineCode(line) {
  return line.replace(/(`+)(.+?)\1(?!`)/g, (match) => " ".repeat(match.length));
}

/** Inline code spans of one line, as their inner text. */
function inlineCodeSpans(line) {
  const spans = [];
  for (const match of line.matchAll(/(`+)(.+?)\1(?!`)/g)) spans.push(match[2].trim());
  return spans;
}

/**
 * `path:line` citations on one prose line; link destinations and URLs are not citations. `column` is
 * the citation's 0-based offset in `line` (every blanking below keeps the line's length).
 */
export function extractCitations(line) {
  const prose = stripComments(line)
    .replace(/\]\(\s*(<[^>]*>|[^)\s]*)[^)]*\)/g, (match) => "]" + " ".repeat(match.length - 1))
    .replace(/^(\s{0,3}\[[^\]]+\]:\s*)(\S+)/, (_match, head, target) => head + " ".repeat(target.length))
    .replace(/\b(href|src)\s*=\s*(["']).*?\2/gi, (match) => " ".repeat(match.length))
    .replace(URL_PATTERN, (match) => " ".repeat(match.length));
  const found = [];
  CITATION.lastIndex = 0;
  for (const match of prose.matchAll(CITATION)) {
    const start = Number(match[2]);
    found.push({ raw: match[0], path: match[1], start, end: match[3] === undefined ? start : Number(match[3]), column: match.index });
  }
  return found;
}

/** The name of a code span that is one symbol as code writes it (`runAgent()`, `store.putMany`, `MAX_TURNS`), else null. */
function symbolName(span) {
  const name = /^(?:[A-Za-z_$][\w$]*\.)*([A-Za-z_$][\w$]*)(?:\(\))?$/.exec(span)?.[1];
  return name && (/[a-z0-9][A-Z]/.test(name) || /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(name)) ? name : null;
}

/**
 * The citations of one prose line that a symbol's name stands directly before, as `{ name, citations }`.
 * The text read is what stands between the previous citation or sentence and this one. It must name
 * one symbol, and only a link word, punctuation or a table cell's edge may follow the name. Further
 * citations after a comma or "and" belong to the same name.
 */
export function namedCitations(line) {
  const citations = extractCitations(line);
  let text = line;
  for (const { raw, column } of citations) {
    const from = text[column - 1] === "`" ? column - 1 : column;
    const to = column + raw.length + (text[column + raw.length] === "`" ? 1 : 0);
    text = text.slice(0, from) + " ".repeat(to - from) + text.slice(to);
  }
  const groups = [];
  let open = null;
  let at = 0;
  for (const citation of citations) {
    const between = text.slice(at, citation.column);
    at = citation.column + citation.raw.length;
    if (open && /^[\s,;/]*(?:and\s+)?$/.test(between)) {
      open.citations.push(citation);
      continue;
    }
    const before = between.split(/[.;!?]\s+/).at(-1);
    const names = new Set(inlineCodeSpans(before).map(symbolName).filter(Boolean));
    const nearest = /`([^`]+)`\s*(?:[(:,]|(?:is\s+)?(?:at|in)|is|\|)?\s*$/.exec(before);
    const name = nearest ? symbolName(nearest[1]) : null;
    open = name && names.size === 1 ? { name, citations: [citation] } : null;
    if (open) groups.push(open);
  }
  return groups;
}

/** Link destinations on one prose line: inline links/images, reference definitions, href/src. */
export function extractLinks(line) {
  const prose = stripInlineCode(stripComments(line));
  const found = [];
  for (const match of prose.matchAll(/\]\(\s*(<[^>]*>|[^)\s]*)/g)) found.push(match[1]);
  const reference = /^\s{0,3}\[([^\]]+)\]:\s*(<[^>]*>|\S+)/.exec(prose);
  if (reference && !reference[1].startsWith("^")) found.push(reference[2]);
  for (const match of prose.matchAll(/\b(?:href|src)\s*=\s*(["'])(.*?)\1/gi)) found.push(match[2]);
  return found.map((target) => target.replace(/^<|>$/g, "").trim()).filter(Boolean);
}

// ---------------------------------------------------------------------------------------------
// The repository as the checks see it
// ---------------------------------------------------------------------------------------------

/** Case-exact existence, line counts, and a file index for suggestions, cached per run. */
export function createTree(root) {
  const directories = new Map();
  const lineCounts = new Map();
  let index = null;
  function entries(absolute) {
    if (!directories.has(absolute)) {
      try {
        directories.set(absolute, new Set(readdirSync(absolute)));
      } catch {
        directories.set(absolute, null);
      }
    }
    return directories.get(absolute);
  }
  function exists(relative) {
    if (relative === "." || relative === "") return true;
    let current = root;
    for (const part of relative.split("/").filter((segment) => segment !== "" && segment !== ".")) {
      const listing = entries(current);
      if (!listing || !listing.has(part)) return false;
      current = path.join(current, part);
    }
    return true;
  }
  function isFile(relative) {
    try {
      return statSync(path.join(root, relative)).isFile();
    } catch {
      return false;
    }
  }
  function lines(relative) {
    if (!lineCounts.has(relative)) lineCounts.set(relative, toLines(readFileSync(path.join(root, relative), "utf8")));
    return lineCounts.get(relative);
  }
  function fileIndex() {
    if (index) return index;
    const listed = spawnSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      encoding: "utf8",
      maxBuffer: 1 << 28
    });
    // `git -C <root> ls-files` lists paths relative to <root>, tracked plus untracked-not-ignored.
    const fromGit = listed.status === 0 ? listed.stdout.split("\0").filter(Boolean) : [];
    index = fromGit.length > 0 ? fromGit : walk(root, "", () => true);
    return index;
  }
  function suggest(relative) {
    const suffix = "/" + relative.replace(/^\.?\//, "");
    const matches = fileIndex().filter((entry) => entry.endsWith(suffix));
    return matches;
  }
  function describeMissing(relative) {
    if (existsSync(path.join(root, relative))) return "the path's case does not match the file on disk (case-sensitive filesystems, e.g. CI, will not find it)";
    return null;
  }
  return { root, exists, isFile, lines, files: fileIndex, suggest, describeMissing };
}

/** Repo-relative files under `relative`, skipping dependency and hidden directories. */
function walk(root, relative, keep) {
  const out = [];
  let dirents;
  try {
    dirents = readdirSync(path.join(root, relative), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const dirent of dirents) {
    if (dirent.name === "node_modules" || dirent.name.startsWith(".")) continue;
    const child = relative ? `${relative}/${dirent.name}` : dirent.name;
    if (dirent.isDirectory()) out.push(...walk(root, child, keep));
    else if (dirent.isFile() && keep(child)) out.push(child);
  }
  return out;
}

/** The default scan set, sorted. */
export function defaultDocFiles(root) {
  const files = new Set();
  for (const file of walk(root, "docs/public-docs", (child) => child.endsWith(".md"))) files.add(file);
  try {
    for (const name of readdirSync(path.join(root, "docs/developer-guide"))) {
      if (name.endsWith(".md") && statSync(path.join(root, "docs/developer-guide", name)).isFile()) files.add(`docs/developer-guide/${name}`);
    }
  } catch {
    // no developer guide in this tree
  }
  if (existsSync(path.join(root, "README.md"))) files.add("README.md");
  if (existsSync(path.join(root, "CHANGELOG.md"))) files.add("CHANGELOG.md"); // the site renders it as help/changelog
  for (const file of walk(root, "skills", (child) => child.endsWith(".md"))) files.add(file); // agent skills (A4.9; docs/public-docs/_agents/ is walked above)
  for (const file of walk(root, "examples/cookbook", (child) => path.posix.basename(child) === "README.md")) files.add(file);
  return [...files].sort();
}

/** A repo-relative path, or a reason it is not one. */
export function repoRelative(raw) {
  if (raw.startsWith("/")) return { error: "is absolute; paths must be repo-relative" };
  const normalized = path.posix.normalize(raw.replace(/^\.\//, ""));
  if (normalized === ".." || normalized.startsWith("../")) return { error: "leaves the repository; paths must be repo-relative" };
  return { path: normalized };
}

function clip(text, width = 120) {
  const value = JSON.stringify(text);
  return value.length > width ? `${value.slice(0, width - 4)}…"` : value;
}

function listSuggestions(matches) {
  if (matches.length === 0) return "";
  const shown = matches.slice(0, 3).join(", ");
  return `; did you mean ${shown}${matches.length > 3 ? ` (+${matches.length - 3} more)` : ""}?`;
}

// ---------------------------------------------------------------------------------------------
// Checks on one page
// ---------------------------------------------------------------------------------------------

function dedent(line, indent) {
  let cut = 0;
  while (cut < indent.length && cut < line.length && (line[cut] === " " || line[cut] === "\t")) cut += 1;
  return line.slice(cut);
}

/** What an include marker resolves to: the expected lines, or a violation. */
function resolveInclude(tree, marker) {
  const where = repoRelative(marker.path);
  if (where.error) return { violation: ["include-file-missing", `include path \`${marker.path}\` ${where.error}`] };
  if (!tree.exists(where.path)) {
    const hint = tree.describeMissing(where.path);
    return { violation: ["include-file-missing", `include path \`${where.path}\` does not exist${hint ? ` (${hint})` : listSuggestions(tree.suggest(where.path))}`] };
  }
  if (!tree.isFile(where.path)) return { violation: ["include-file-missing", `include path \`${where.path}\` is not a file`] };
  const all = tree.lines(where.path);
  if (marker.start === null) return { ref: where.path, expected: all, firstLine: 1 };
  const ref = `${where.path}#L${marker.start}-L${marker.end}`;
  if (marker.start < 1 || marker.end < marker.start || marker.end > all.length) {
    return { violation: ["include-range-invalid", `include range \`${ref}\` is out of bounds: the file has ${all.length} lines`] };
  }
  return { ref, expected: all.slice(marker.start - 1, marker.end), firstLine: marker.start };
}

/** The first difference between a fence body and its source lines, or null. */
export function firstDifference(actual, expected) {
  const length = Math.max(actual.length, expected.length);
  for (let index = 0; index < length; index += 1) {
    if (actual[index] !== expected[index]) return { index, found: actual[index], expected: expected[index] };
  }
  return null;
}

function checkInclude(tree, file, scan, report) {
  for (const marker of scan.markers) {
    if (marker.kind !== "include") continue;
    if (marker.malformed) {
      report(marker.line, "include", "include-malformed", `malformed include marker ${clip(marker.raw)}; expected <!-- include: <repo-relative path>[#L<start>-L<end>] -->`);
    } else if (!marker.fence) {
      report(marker.line, "include", "include-dangling", `include marker for \`${marker.path}\` is not followed by a code fence`);
    }
  }
  for (const fence of scan.fences) {
    const includes = fence.markers.filter((marker) => marker.kind === "include");
    const required = INCLUDE_LANGUAGES.has(fence.lang) || INCLUDE_LANGUAGE_ALIASES.has(fence.lang);
    if (fence.close === null) {
      report(fence.open, "include", "fence-unclosed", `\`${fence.char.repeat(fence.length)}${fence.lang}\` fence is never closed; it swallows the rest of the page`);
      continue;
    }
    if (includes.length === 0) {
      if (required) {
        report(fence.open, "include", "include-missing", `\`${fence.lang}\` fence has no include marker; put <!-- include: <repo-relative path>[#L<start>-L<end>] --> on the line before it`);
      }
      continue;
    }
    if (includes.length > 1) {
      report(fence.open, "include", "include-malformed", `fence has ${includes.length} include markers; use exactly one`);
      continue;
    }
    const marker = includes[0];
    if (marker.malformed) continue;
    const resolved = resolveInclude(tree, marker);
    if (resolved.violation) {
      report(marker.line, "include", ...resolved.violation);
      continue;
    }
    const body = scan.lines.slice(fence.open + 1, fence.close).map((line) => dedent(line, fence.indent));
    const difference = firstDifference(body, resolved.expected);
    if (!difference) continue;
    const pageLine = fence.open + 2 + difference.index;
    const sourceLine = resolved.firstLine + difference.index;
    let message;
    if (difference.expected === undefined) {
      message = `fence body has ${body.length} lines but \`${resolved.ref}\` has ${resolved.expected.length}; extra line at page line ${pageLine}: ${clip(difference.found)}`;
    } else if (difference.found === undefined) {
      message = `fence body has ${body.length} lines but \`${resolved.ref}\` has ${resolved.expected.length}; missing source line ${sourceLine}: ${clip(difference.expected)}`;
    } else {
      message = `fence body differs from \`${resolved.ref}\` at page line ${pageLine} (source line ${sourceLine}): expected ${clip(difference.expected)}, found ${clip(difference.found)}`;
    }
    report(fence.open, "include", "include-mismatch", message, {
      ref: resolved.ref,
      pageLine,
      sourceLine,
      expected: difference.expected ?? null,
      found: difference.found ?? null
    });
  }
}

function checkVerifiedBy(tree, file, scan, report) {
  for (const marker of scan.markers) {
    if (marker.kind !== "verified-by") continue;
    if (marker.malformed) {
      report(marker.line, "verified-by", "verified-by-malformed", `malformed verified-by marker ${clip(marker.raw)}; expected <!-- verified-by: <repo-relative script path> -->`);
      continue;
    }
    if (!marker.fence) report(marker.line, "verified-by", "verified-by-dangling", `verified-by marker for \`${marker.path}\` is not followed by a code fence`);
    const where = repoRelative(marker.path);
    if (where.error) {
      report(marker.line, "verified-by", "verified-by-missing", `verified-by path \`${marker.path}\` ${where.error}`);
    } else if (!tree.exists(where.path) || !tree.isFile(where.path)) {
      const hint = tree.exists(where.path) ? "is not a file" : `does not exist${listSuggestions(tree.suggest(where.path))}`;
      report(marker.line, "verified-by", "verified-by-missing", `verified-by script \`${where.path}\` ${hint}`);
    }
  }
}

/** A page's lines with fenced and commented lines as null: the lines citations and links are read from. */
export function proseLines(scan) {
  return scan.lines.map((line, index) => (scan.inFence[index] || scan.inComment[index] ? null : line));
}

/** 1-based lines of `lines` that declare `name`: at the top level, or as a method with its body. */
function declarationLines(lines, name) {
  const topLevel = new RegExp(
    String.raw`^(?:\/\*\*.*\*\/ )?(?:(?:export|default|declare|abstract|async)\s+)*(?:function\*?|class|interface|type|enum|const|let|var)\s+${escapeName(name)}(?![\w$])`
  );
  const method = new RegExp(String.raw`^\s+(?:(?:public|private|protected|static|override|async)\s+)*${escapeName(name)}\(.*\)(?:\s*:[^=]*)?\s*\{$`);
  // A signature over several lines: `name(` alone, closed by `): Result {` at the same indent. A call closes with `);`.
  const wrapped = new RegExp(String.raw`^(\s+)(?:(?:public|private|protected|static|override|async)\s+)*${escapeName(name)}\($`);
  const opensBody = (indent, index) => /^\)(?:\s*:.*)?\s*\{$/.test(lines.slice(index + 1).find((line) => line.startsWith(indent) && /^\S/.test(line.slice(indent.length)))?.slice(indent.length) ?? "");
  return lines.flatMap((line, index) => {
    const indent = wrapped.exec(line)?.[1];
    return topLevel.test(line) || method.test(line) || (indent !== undefined && opensBody(indent, index)) ? [index + 1] : [];
  });
}

const escapeName = (name) => name.replaceAll("$", String.raw`\$`);

/** Whether the cited lines show `name`: on one of them, or on the declaration they document or lie inside. */
function showsName(lines, { start, end }, word) {
  const isComment = (line) => /^\s*(?:\/\/|\/?\*|$)/.test(line);
  const cited = lines.slice(start - 1, end);
  if (cited.some((line) => word.test(line))) return true;
  if (cited.every(isComment)) return word.test(lines.slice(end).find((line) => !isComment(line)) ?? "");
  let indent = Math.min(...cited.filter((line) => line.trim() !== "").map((line) => line.search(/\S/)));
  for (let index = start - 2; index >= 0 && indent > 0; index -= 1) {
    const own = lines[index].search(/\S/);
    if (own === -1 || own >= indent) continue;
    if (word.test(lines[index])) return true;
    // `): Result {`, `} {` and `} else {` close what an earlier line at the same indent opened.
    indent = /^\s*[)}]/.test(lines[index]) ? own + 1 : own;
  }
  return false;
}

/** Where `name` is declared when no line of `citations` shows it: the cited file first, else the cited package. */
function symbolElsewhere(tree, name, citations) {
  const word = new RegExp(String.raw`(?<![\w$])${escapeName(name)}(?![\w$])`);
  const targets = citations.map((citation) => ({ ...citation, file: repoRelative(citation.path).path }));
  if (targets.some(({ file, start, end }) => !file || !tree.exists(file) || !tree.isFile(file) || start < 1 || end < start || end > tree.lines(file).length)) return [];
  if (targets.some((target) => showsName(tree.lines(target.file), target, word))) return [];
  const declaredIn = (files) => files.flatMap((file) => declarationLines(tree.lines(file), name).map((line) => `${file}:${line}`));
  const cited = [...new Set(targets.map(({ file }) => file))];
  if (cited.some((file) => tree.lines(file).some((line) => word.test(line)))) return declaredIn(cited);
  const source = /^(?:[\w@.-]+\/)*?src\//.exec(cited[0])?.[0];
  return source ? declaredIn(tree.files().filter((file) => file.startsWith(source) && /(?<!\.test)\.tsx?$/.test(file) && tree.exists(file))) : [];
}

function checkCitations(tree, file, scan, report) {
  proseLines(scan).forEach((line, index) => {
    if (line === null) return;
    for (const { name, citations } of namedCitations(line)) {
      const declared = symbolElsewhere(tree, name, citations);
      if (declared.length === 0) continue;
      const cited = citations.map(({ raw }) => `\`${raw}\``).join(", ");
      report(index, "citation", "citation-symbol-elsewhere", `the page names \`${name}\` before ${cited}, but the cited lines do not show it. It is declared at ${declared.slice(0, 3).map((where) => `\`${where}\``).join(", ")}; cite the lines the page means, or name what they show`, {
        citation: citations[0].raw,
        name,
        declared
      });
    }
    for (const citation of extractCitations(line)) {
      const where = repoRelative(citation.path);
      if (where.error) {
        report(index, "citation", "citation-not-repo-relative", `citation \`${citation.raw}\` ${where.error}`, { citation: citation.raw });
        continue;
      }
      if (!tree.exists(where.path)) {
        const hint = tree.describeMissing(where.path);
        const suggestions = hint ? [] : tree.suggest(where.path);
        const reason = hint ?? (suggestions.length > 0 ? "no such file at the repo root (citations must be repo-relative)" : "no such file");
        report(index, "citation", "citation-missing-file", `citation \`${citation.raw}\`: ${reason}${listSuggestions(suggestions)}`, {
          citation: citation.raw,
          suggestions: suggestions.slice(0, 10)
        });
        continue;
      }
      if (!tree.isFile(where.path)) {
        report(index, "citation", "citation-not-a-file", `citation \`${citation.raw}\` names a directory`, { citation: citation.raw });
        continue;
      }
      const count = tree.lines(where.path).length;
      if (citation.start < 1 || citation.end < citation.start || citation.end > count) {
        report(index, "citation", "citation-line-out-of-range", `citation \`${citation.raw}\` is out of range: \`${where.path}\` has ${count} lines`, {
          citation: citation.raw,
          lineCount: count
        });
      }
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Citation lock
// ---------------------------------------------------------------------------------------------

/**
 * What the lock records for a cited range: the trimmed first line, and the first 12 hex digits of the
 * sha256 of the trimmed lines joined by "\n". Trimming means re-indenting cited code is not a change.
 */
export function citedTextSignature(lines, start, end) {
  const cited = lines.slice(start - 1, end).map((line) => line.trim());
  return { text: cited[0] ?? "", sha: createHash("sha256").update(cited.join("\n")).digest("hex").slice(0, 12) };
}

/** 1-based numbers of the lines whose trimmed text is exactly `text`, nearest to `near` first. */
export function findTextLines(lines, text, near = 1) {
  const found = [];
  lines.forEach((line, index) => {
    if (line.trim() === text) found.push(index + 1);
  });
  return found.sort((left, right) => Math.abs(left - near) - Math.abs(right - near) || left - right);
}

/** A citation string with new line numbers, keeping the path as written and the single/range form. */
export function formatCitation(written, start, end, rangeForm = end > start) {
  return `${written}:${start}${rangeForm ? `-${end}` : ""}`;
}

/**
 * Every citation on a page's prose lines, in page order. `occurrence` counts earlier appearances of
 * the same citation string on the page. `state` is "ok" (a file with those lines), "out-of-range" (a
 * file, not those lines) or "invalid" (no such repo-relative file); the citation check reports the
 * last two.
 */
export function pageCitations(tree, scan) {
  const seen = new Map();
  const out = [];
  proseLines(scan).forEach((line, index) => {
    if (line === null) return;
    for (const citation of extractCitations(line)) {
      const occurrence = seen.get(citation.raw) ?? 0;
      seen.set(citation.raw, occurrence + 1);
      const where = repoRelative(citation.path);
      if (where.error || !tree.exists(where.path) || !tree.isFile(where.path)) {
        out.push({ ...citation, index, occurrence, state: "invalid", file: null, fileLines: null });
        continue;
      }
      const fileLines = tree.lines(where.path);
      const inRange = citation.start >= 1 && citation.end >= citation.start && citation.end <= fileLines.length;
      out.push({ ...citation, index, occurrence, state: inRange ? "ok" : "out-of-range", file: where.path, fileLines });
    }
  });
  return out;
}

/** The lock entries for one page: `{ "<citation>": [{ text, sha }, ... one per occurrence] }`. */
export function lockEntriesForPage(tree, scan) {
  const entries = {};
  for (const citation of pageCitations(tree, scan)) {
    if (citation.state !== "ok") continue;
    (entries[citation.raw] ??= [])[citation.occurrence] = citedTextSignature(citation.fileLines, citation.start, citation.end);
  }
  return entries;
}

/** The lockfile, or `{ exists: false }`, or `{ error }` when it cannot be used. */
export function readCitationLock(root, lockFile = DEFAULT_CITATION_LOCK) {
  if (isShardedLock(root, lockFile)) return readShardedLock(root, lockFile, CITATION_LOCK_VERSION);
  const absolute = path.resolve(root, lockFile);
  if (!existsSync(absolute)) return { exists: false, file: lockFile };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(absolute, "utf8"));
  } catch (error) {
    return { exists: true, file: lockFile, error: `is not JSON (${error.message})` };
  }
  if (parsed?.version !== CITATION_LOCK_VERSION || typeof parsed.docs !== "object" || parsed.docs === null || Array.isArray(parsed.docs)) {
    return { exists: true, file: lockFile, error: `is not a version ${CITATION_LOCK_VERSION} citation lock ({"version": ${CITATION_LOCK_VERSION}, "docs": {...}})` };
  }
  return { exists: true, file: lockFile, docs: parsed.docs };
}

const LOCK_ABOUT =
  "Written by `node scripts/check-public-docs.mjs --update-lock`. Per page, per citation string, one entry per occurrence in page order: " +
  "the trimmed first cited line and the first 12 hex of sha256(trimmed cited lines joined by \\n). The citation-lock check fails when the cited text changes. " +
  "Re-record only after checking the citations point at what the page means.";

/** Deterministic lockfile text: sorted pages and citations, one line per citation, trailing newline. */
export function serializeCitationLock(docs) {
  const pages = Object.keys(docs)
    .sort()
    .filter((page) => Object.keys(docs[page] ?? {}).length > 0);
  const out = ["{", `  "version": ${CITATION_LOCK_VERSION},`, `  "about": ${JSON.stringify(LOCK_ABOUT)},`, '  "docs": {'];
  pages.forEach((page, pageIndex) => {
    out.push(`    ${JSON.stringify(page)}: {`);
    const citations = Object.keys(docs[page]).sort();
    citations.forEach((citation, citationIndex) => {
      const entries = docs[page][citation].map((entry) => `{ "text": ${JSON.stringify(entry.text)}, "sha": ${JSON.stringify(entry.sha)} }`);
      out.push(`      ${JSON.stringify(citation)}: [${entries.join(", ")}]${citationIndex < citations.length - 1 ? "," : ""}`);
    });
    out.push(`    }${pageIndex < pages.length - 1 ? "," : ""}`);
  });
  out.push("  }", "}");
  return `${out.join("\n")}\n`;
}

/**
 * Rewrite the lockfile from the current tree for `files`. With `keepOthers` (a `--paths` run), pages
 * outside `files` keep their entries; otherwise they are dropped. Returns what changed.
 */
export function updateCitationLock(root, tree, files, { lockFile = DEFAULT_CITATION_LOCK, keepOthers = false } = {}) {
  const previous = readCitationLock(root, lockFile);
  const before = previous.docs ?? {};
  const docs = keepOthers ? { ...before } : {};
  for (const file of files) {
    const entries = lockEntriesForPage(tree, scanMarkdown(readFileSync(path.join(root, file), "utf8")));
    if (Object.keys(entries).length > 0) docs[file] = entries;
    else delete docs[file];
  }
  const flatten = (all) => {
    const map = new Map();
    for (const [page, citations] of Object.entries(all)) {
      for (const [citation, entries] of Object.entries(citations ?? {})) {
        (Array.isArray(entries) ? entries : []).forEach((entry, occurrence) => map.set(JSON.stringify([page, citation, occurrence]), entry));
      }
    }
    return map;
  };
  const was = flatten(before);
  const now = flatten(docs);
  const rerecorded = [];
  let added = 0;
  for (const [key, entry] of now) {
    const old = was.get(key);
    if (!old) added += 1;
    else if (old.sha !== entry.sha) {
      const [page, citation, occurrence] = JSON.parse(key);
      rerecorded.push({ file: page, citation, occurrence, was: old.text, now: entry.text });
    }
  }
  const removed = [...was.keys()].filter((key) => !now.has(key)).length;
  if (isShardedLock(root, lockFile)) writeShardedLock(root, lockFile, docs, serializeCitationLock, keepOthers ? files : null);
  else writeFileSync(path.resolve(root, lockFile), serializeCitationLock(docs));
  return { file: lockFile, entries: now.size, added, removed, rerecorded, ...(previous.error ? { replacedUnreadable: previous.error } : {}) };
}

/** Where a locked citation's text is now: `exact` (the whole range hashes the same) and `firstLine` matches, nearest first. */
export function relocateLockedText(lines, entry, length, near) {
  const firstLine = findTextLines(lines, entry.text, near);
  const exact = firstLine.filter((line) => line + length - 1 <= lines.length && citedTextSignature(lines, line, line + length - 1).sha === entry.sha);
  return { exact, firstLine };
}

function isLockEntry(entry) {
  return entry !== null && typeof entry === "object" && typeof entry.text === "string" && typeof entry.sha === "string";
}

/**
 * The citation-lock check for one page.
 *
 * A citation whose own entry (same string, same occurrence) hashes the same passes. Any other
 * citation can still be explained by a repoint: an entry for the same file whose text it now shows.
 * An entry is free to explain a repoint when no citation on the page carries its string and
 * occurrence; an entry whose own citation shows other text becomes free only once that citation is
 * itself explained. So a heal that shifts `x.ts:5`, `x.ts:6` to `x.ts:6`, `x.ts:7` passes (the new
 * `x.ts:6` is explained by the old `x.ts:5`, which frees the old `x.ts:6` for `x.ts:7`), while a page
 * left unhealed after the same shift fails on both: nothing frees either entry.
 */
function checkCitationLock(tree, file, scan, report, lock, stats) {
  const locked = lock.docs[file] ?? {};
  const keyOf = (raw, occurrence) => JSON.stringify([raw, occurrence]);
  const onPage = new Set();
  const pending = [];
  for (const citation of pageCitations(tree, scan)) {
    if (citation.state === "invalid") continue;
    const listed = Object.hasOwn(locked, citation.raw) && Array.isArray(locked[citation.raw]) ? locked[citation.raw][citation.occurrence] : undefined;
    const entry = isLockEntry(listed) ? listed : null;
    const current = citation.state === "ok" ? citedTextSignature(citation.fileLines, citation.start, citation.end) : null;
    if (entry) onPage.add(keyOf(citation.raw, citation.occurrence));
    if (entry && current && current.sha === entry.sha) stats.matched += 1;
    else if (entry || current) pending.push({ citation, entry, current, explainedBy: null });
  }
  const free = [];
  for (const [raw, entries] of Object.entries(locked)) {
    if (!Array.isArray(entries)) continue;
    const [parsed] = extractCitations(raw);
    const target = parsed ? repoRelative(parsed.path).path : undefined;
    entries.forEach((entry, occurrence) => {
      if (isLockEntry(entry) && !onPage.has(keyOf(raw, occurrence))) free.push({ raw, entry, target });
    });
  }
  for (let progress = true; progress; ) {
    progress = false;
    for (const item of pending) {
      if (item.explainedBy || !item.current) continue;
      const at = free.findIndex((candidate) => candidate.target === item.citation.file && candidate.entry.sha === item.current.sha);
      if (at === -1) continue;
      item.explainedBy = free.splice(at, 1)[0].raw;
      if (item.entry) free.push({ raw: item.citation.raw, entry: item.entry, target: item.citation.file });
      progress = true;
    }
  }
  for (const item of pending) {
    if (item.explainedBy) stats.renumbered.push({ file, citation: item.citation.raw, lockedAs: item.explainedBy });
    else if (item.entry) reportLockChanged(file, item, report);
    else reportLockMissing(file, item, report, lock.file);
  }
  stats.stale += free.length;
}

function reportLockChanged(file, { citation, entry, current }, report) {
  const length = citation.end - citation.start + 1;
  const where = relocateLockedText(citation.fileLines, entry, length, citation.start);
  const nth = citation.occurrence > 0 ? ` (occurrence ${citation.occurrence + 1} on this page)` : "";
  const now = current ? `line ${citation.start} now reads ${clip(current.text, 80)}` : `\`${citation.file}\` has ${citation.fileLines.length} lines`;
  let whereNow;
  let suggestion = null;
  if (where.exact.length > 0) {
    suggestion = formatCitation(citation.path, where.exact[0], where.exact[0] + length - 1, citation.end > citation.start);
    const others = where.exact.length > 1 ? ` (the same lines also appear at line ${where.exact.slice(1, 4).join(", ")})` : "";
    whereNow = `the locked text is now at \`${suggestion}\`${others}; repoint the citation there`;
  } else if (where.firstLine.length > 0) {
    whereNow = `the locked first line is now at line ${where.firstLine.slice(0, 3).join(", ")} of \`${citation.file}\`, but the lines after it changed; check what the page means and repoint it`;
  } else {
    whereNow = `the locked text is no longer in \`${citation.file}\`; the code it cited was changed or removed`;
  }
  report(
    citation.index,
    "citation-lock",
    "citation-lock-changed",
    `citation \`${citation.raw}\`${nth} no longer shows its locked text ${clip(entry.text, 80)}: ${now}; ${whereNow}. ` +
      `If the new text is what the page means, run \`node scripts/check-public-docs.mjs --update-lock --paths ${file}\``,
    { citation: citation.raw, occurrence: citation.occurrence, locked: entry, current, foundAt: where.exact, firstLineFoundAt: where.firstLine.slice(0, 10), suggestion }
  );
}

function reportLockMissing(file, { citation, current }, report, lockFile) {
  report(
    citation.index,
    "citation-lock",
    "citation-lock-missing",
    `citation \`${citation.raw}\` has no entry in ${lockFile}; check it points at the code the page means, then run ` +
      `\`node scripts/check-public-docs.mjs --update-lock --paths ${file}\``,
    { citation: citation.raw, occurrence: citation.occurrence, current }
  );
}

function checkLinks(tree, file, scan, report) {
  const directory = path.posix.dirname(file);
  proseLines(scan).forEach((line, index) => {
    if (line === null) return;
    for (const target of extractLinks(line)) {
      if (target.startsWith("#") || target.startsWith("//") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) continue;
      const hashAt = target.indexOf("#");
      const fragment = hashAt === -1 ? "" : target.slice(hashAt + 1);
      let pathPart = (hashAt === -1 ? target : target.slice(0, hashAt)).replace(/\?.*$/, "");
      if (pathPart === "") continue;
      try {
        pathPart = decodeURIComponent(pathPart);
      } catch {
        // keep the raw form; it will be reported if it does not resolve
      }
      const joined = pathPart.startsWith("/") ? pathPart.slice(1) : path.posix.join(directory, pathPart);
      const resolved = path.posix.normalize(joined || ".");
      if (resolved === ".." || resolved.startsWith("../")) {
        report(index, "link", "link-broken", `link \`${target}\` leaves the repository`, { target });
        continue;
      }
      if (!tree.exists(resolved)) {
        const hint = tree.describeMissing(resolved);
        report(index, "link", "link-broken", `link \`${target}\` resolves to \`${resolved}\`, which does not exist${hint ? ` (${hint})` : ""}`, { target, resolved });
        continue;
      }
      const lineRange = /^L(\d+)(?:-L(\d+))?$/.exec(fragment);
      if (lineRange && !resolved.endsWith(".md") && tree.isFile(resolved)) {
        const start = Number(lineRange[1]);
        const end = lineRange[2] ? Number(lineRange[2]) : start;
        const count = tree.lines(resolved).length;
        if (start < 1 || end < start || end > count) {
          report(index, "link", "link-line-out-of-range", `link \`${target}\` is out of range: \`${resolved}\` has ${count} lines`, { target, resolved, lineCount: count });
        }
      }
    }
  });
}

/** Rewrite every marked fence from its file. Returns how many fences changed. */
export function fixFile(tree, file) {
  const absolute = path.join(tree.root, file);
  const original = readFileSync(absolute, "utf8");
  const scan = scanMarkdown(original);
  const lines = [...scan.lines];
  let changed = 0;
  for (const fence of [...scan.fences].reverse()) {
    const includes = fence.markers.filter((marker) => marker.kind === "include" && !marker.malformed);
    if (fence.close === null || includes.length !== 1) continue;
    const resolved = resolveInclude(tree, includes[0]);
    if (resolved.violation) continue;
    const body = lines.slice(fence.open + 1, fence.close).map((line) => dedent(line, fence.indent));
    if (!firstDifference(body, resolved.expected)) continue;
    let length = fence.length;
    for (const line of resolved.expected) {
      const run = new RegExp(`^\\s*(${fence.char === "`" ? "`" : "~"}{3,})`).exec(line);
      if (run && run[1].length >= length) length = run[1].length + 1;
    }
    const delimiter = fence.char.repeat(length);
    const replacement = [
      `${fence.indent}${delimiter}${fence.info}`,
      ...resolved.expected.map((line) => (line === "" ? "" : fence.indent + line)),
      `${fence.indent}${delimiter}`
    ];
    lines.splice(fence.open, fence.close - fence.open + 1, ...replacement);
    changed += 1;
  }
  if (changed > 0) {
    const trailingNewline = /\n$/.test(original) ? "\n" : "";
    const newline = original.includes("\r\n") ? "\r\n" : "\n";
    writeFileSync(absolute, lines.join(newline) + trailingNewline.replace("\n", newline));
  }
  return changed;
}

// ---------------------------------------------------------------------------------------------
// CLI families
// ---------------------------------------------------------------------------------------------

/** Families and aliases in `omega help --all` output. */
export function parseHelpFamilies(text) {
  const families = new Map();
  for (const line of toLines(text)) {
    const match = /^ {2}omega ([a-z][a-z0-9-]*)(?=\s|$)/.exec(line);
    if (match) families.set(match[1], (families.get(match[1]) ?? 0) + 1);
  }
  const aliases = new Set();
  for (const match of String(text).matchAll(/\(also: omega ([a-z][a-z0-9-]*)\)/g)) aliases.add(match[1]);
  return { families, aliases };
}

function tableCells(line) {
  return line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/);
}

/** `omega <name>` or a bare `<name>` from an inline code span, or null. */
function commandName(span, allowBare) {
  const command = /^(?:\$\s+)?omega ([a-z][a-z0-9-]*)/.exec(span);
  if (command) return command[1];
  return allowBare && /^[a-z][a-z0-9-]*$/.test(span) ? span : null;
}

/**
 * Families a CLI reference page documents, each with the first page line (0-based) that names it,
 * plus the aliases the page declares: every name on a line that starts with "Aliases:", and every
 * name in a table column headed "Aliases". A declared alias is never reported as an extra family.
 */
export function parseDocFamilies(text) {
  const scan = scanMarkdown(text);
  const families = new Map();
  const aliases = new Set();
  const add = (family, index) => {
    if (!families.has(family)) families.set(family, index);
  };
  let table = null;
  scan.lines.forEach((line, index) => {
    if (scan.inComment[index]) return;
    if (scan.inFence[index]) {
      if (scan.fences.some((fence) => fence.open === index || fence.close === index)) return;
      for (const match of line.matchAll(/(?:^\s*(?:\$\s+)?|(?:&&|;|\|)\s*)omega ([a-z][a-z0-9-]*)/g)) add(match[1], index);
      return;
    }
    const isTableRow = /^\s*\|/.test(line);
    if (!isTableRow) table = null;
    const isSeparator = isTableRow && /^\s*\|?\s*:?-{3,}/.test(line);
    if (isTableRow && /^\s*\|?\s*:?-{3,}/.test(scan.lines[index + 1] ?? "")) {
      const headers = tableCells(line).map((cell) => cell.trim());
      table = { familyColumn: /famil|command/i.test(headers[0] ?? ""), aliasColumn: headers.findIndex((cell) => /^aliases?$/i.test(cell)), header: true };
    } else if (table) {
      table.header = false;
    }
    if (/^\s*(?:[-*]\s+)?(?:\*\*)?aliases?:/i.test(line)) {
      for (const span of inlineCodeSpans(line)) {
        const alias = commandName(span, true);
        if (alias) aliases.add(alias);
      }
      return;
    }
    const cells = isTableRow ? tableCells(line) : [];
    if (table && !table.header && !isSeparator && table.aliasColumn > 0) {
      for (const span of inlineCodeSpans(cells[table.aliasColumn] ?? "")) {
        const alias = commandName(span, true);
        if (alias) aliases.add(alias);
      }
    }
    const scope = table && table.aliasColumn > 0 && !table.header ? cells.filter((_cell, column) => column !== table.aliasColumn).join("|") : line;
    for (const span of inlineCodeSpans(scope)) {
      const name = commandName(span, false);
      if (name) add(name, index);
    }
    const bareScope = /^\s{0,3}#{1,6}\s/.test(line) ? line : table?.familyColumn && !table.header && !isSeparator ? (cells[0] ?? "") : null;
    if (bareScope !== null) {
      for (const span of inlineCodeSpans(bareScope)) {
        const name = commandName(span, true);
        if (name) add(name, index);
      }
    }
  });
  return { families, aliases };
}

function readHelpText(root, options) {
  if (options.cliHelpFile) {
    const file = path.resolve(options.cliHelpFile);
    if (!existsSync(file)) return { error: `--cli-help-file ${file} does not exist` };
    return { text: readFileSync(file, "utf8"), source: file };
  }
  const bin = path.resolve(root, options.cliBin ?? DEFAULT_CLI_BIN);
  if (!existsSync(bin)) return { error: `CLI entry ${path.relative(root, bin) || bin} does not exist; build the CLI (pnpm build) or pass --cli-bin / --cli-help-file` };
  const result = spawnSync(process.execPath, [bin, "help", "--all"], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 1 << 26,
    env: { ...process.env, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", OMEGA_OFFLINE: "1", NODE_NO_WARNINGS: "1" }
  });
  if (result.status !== 0) return { error: `\`node ${path.relative(root, bin)} help --all\` exited ${result.status ?? result.signal}: ${clip((result.stderr || result.stdout || "").trim(), 200)}` };
  return { text: result.stdout, source: `node ${path.relative(root, bin)} help --all` };
}

export function checkCliFamilies(root, options, report) {
  const docFile = options.cliDoc ?? DEFAULT_CLI_DOC;
  const docPath = path.join(root, docFile);
  if (!existsSync(docPath)) return { skipped: true, note: `${docFile} does not exist; cli-families check skipped` };
  const help = readHelpText(root, options);
  if (help.error) {
    report(docFile, 0, "cli-families", "cli-help-unavailable", help.error);
    return { skipped: false, error: help.error };
  }
  const { families, aliases } = parseHelpFamilies(help.text);
  if (families.size === 0) {
    report(docFile, 0, "cli-families", "cli-help-unavailable", `${help.source} listed no \`  omega <family>\` command lines`);
    return { skipped: false, error: "no families in help output" };
  }
  const page = parseDocFamilies(readFileSync(docPath, "utf8"));
  const documented = page.families;
  const missing = [...families.keys()].filter((family) => !documented.has(family)).sort();
  const notInHelp = [...documented.keys()]
    .filter((family) => !families.has(family) && !aliases.has(family) && !page.aliases.has(family) && family !== "help")
    .sort();
  const dispatch = notInHelp.length > 0 && !options.cliHelpFile ? readDispatchedNames(root, options) : { names: new Set() };
  const hiddenFromHelp = notInHelp.filter((family) => dispatch.names.has(family));
  const extra = notInHelp.filter((family) => !dispatch.names.has(family));
  for (const family of missing) {
    report(docFile, 0, "cli-families", "cli-family-missing", `family \`${family}\` (${families.get(family)} command lines in help --all) is not documented on this page`, { family });
  }
  for (const family of extra) {
    report(docFile, documented.get(family) + 1, "cli-families", "cli-family-extra", `family \`${family}\` is documented but \`help --all\` has no such family`, { family });
  }
  return {
    skipped: false,
    source: help.source,
    helpFamilies: [...families.keys()].sort(),
    documentedFamilies: [...documented.keys()].filter((family) => !page.aliases.has(family)).sort(),
    aliases: [...aliases].sort(),
    pageAliases: [...page.aliases].sort(),
    missing,
    extra,
    hiddenFromHelp,
    ...(dispatch.source ? { dispatchSource: dispatch.source } : {}),
    ...(dispatch.note && extra.length > 0 ? { note: dispatch.note } : {})
  };
}

/**
 * Every name main() dispatches (canonical names and aliases), read from the built `cli-main.js`
 * beside the CLI entry with the reference generator's own reader, so the two agree on what a family
 * is. A family the CLI dispatches but leaves out of `help --all` on purpose (the EE-only `serve`) may
 * be documented; a family nothing dispatches may not. Without the file, nothing is exempt.
 */
function readDispatchedNames(root, options) {
  const mainFile = path.join(path.dirname(path.resolve(root, options.cliBin ?? DEFAULT_CLI_BIN)), "cli-main.js");
  const shown = path.relative(root, mainFile).split(path.sep).join("/") || mainFile;
  if (!existsSync(mainFile)) return { names: new Set(), note: `${shown} does not exist, so no family hidden from help --all could be verified` };
  try {
    const families = readDispatchFamilies(readFileSync(mainFile, "utf8"));
    return { names: new Set(families.flatMap((family) => [family.dispatchName, ...family.aliases])), source: shown };
  } catch (error) {
    return { names: new Set(), note: `could not read main()'s dispatch in ${shown} (${error.message}), so no family hidden from help --all could be verified` };
  }
}

// ---------------------------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------------------------

/** A bad invocation (exit 2), as opposed to a violation (exit 1). */
export class UsageError extends Error {}

/**
 * The files to check. A `--paths` entry that selects no page is a usage error, not an empty pass:
 * a typo in a CI line (`--paths examples/cookbok`) must not turn the gate into "0 files, OK".
 */
export function selectFiles(root, paths) {
  const all = defaultDocFiles(root);
  if (!paths || paths.length === 0) return all;
  const selected = new Set();
  const unmatched = [];
  for (const raw of paths) {
    let absolute = path.resolve(process.cwd(), raw);
    if (path.relative(root, absolute).startsWith("..")) absolute = path.resolve(root, raw);
    const relative = path.relative(root, absolute).split(path.sep).join("/");
    const inScope = all.filter((file) => relative === "" || file === relative || file.startsWith(`${relative}/`));
    for (const file of inScope) selected.add(file);
    if (inScope.length === 0 && relative.endsWith(".md") && existsSync(absolute) && statSync(absolute).isFile()) selected.add(relative);
    else if (inScope.length === 0) unmatched.push(raw);
  }
  if (unmatched.length > 0) {
    throw new UsageError(
      `--paths ${unmatched.map((entry) => JSON.stringify(entry)).join(", ")} matched no page this gate checks ` +
        "(an existing .md file, or a directory holding pages under docs/public-docs, docs/developer-guide, README.md or examples/cookbook/**/README.md)"
    );
  }
  return [...selected].sort();
}

/** Run the checks and return the report object (also what `--json` prints). */
export function runChecks(options = {}) {
  const root = path.resolve(options.root ?? DEFAULT_ROOT);
  const only = options.only ? new Set(options.only) : null;
  const enabled = (check) =>
    only ? only.has(check) || (check === "citation-lock" && Boolean(options.updateLock)) : check !== "cli-families" || options.cliFamilies;
  const files = selectFiles(root, options.paths);
  let tree = createTree(root);
  const fixed = [];
  if (options.fix) {
    for (const file of files) {
      const count = fixFile(tree, file);
      if (count > 0) fixed.push({ file, fences: count });
    }
    tree = createTree(root);
  }
  const lockFile = options.lockFile ?? defaultCitationLock(root, DEFAULT_CITATION_LOCK);
  let lockUpdate;
  if (options.updateLock) {
    lockUpdate = updateCitationLock(root, tree, files, { lockFile, keepOthers: Boolean(options.paths && options.paths.length > 0) });
  }
  const violations = [];
  let citationLock = null;
  let lock = null;
  if (enabled("citation-lock")) {
    lock = readCitationLock(root, lockFile);
    if (!lock.exists) {
      citationLock = { skipped: true, file: lockFile, note: `${lockFile} does not exist; citation-lock check skipped (write it with --update-lock once the citations are checked)` };
      lock = null;
    } else if (lock.error) {
      violations.push({ file: lockFile, line: 1, check: "citation-lock", code: "citation-lock-unreadable", message: `${lockFile} ${lock.error}; fix it or rewrite it with --update-lock` });
      citationLock = { skipped: false, file: lockFile, error: lock.error };
      lock = null;
    } else {
      citationLock = { skipped: false, file: lockFile, matched: 0, renumbered: [], stale: 0 };
      if (!options.paths || options.paths.length === 0) {
        const scanned = new Set(files);
        for (const [page, citations] of Object.entries(lock.docs)) {
          if (scanned.has(page)) continue;
          for (const entries of Object.values(citations ?? {})) citationLock.stale += Array.isArray(entries) ? entries.length : 0;
        }
      }
    }
    if (lockUpdate) citationLock.updated = lockUpdate;
  }
  for (const file of files) {
    const scan = scanMarkdown(readFileSync(path.join(root, file), "utf8"));
    const report = (index, check, code, message, detail) => violations.push({ file, line: index + 1, check, code, message, ...(detail ? { detail } : {}) });
    if (enabled("include")) checkInclude(tree, file, scan, report);
    if (enabled("verified-by")) checkVerifiedBy(tree, file, scan, report);
    if (enabled("citation")) checkCitations(tree, file, scan, report);
    if (lock) checkCitationLock(tree, file, scan, report, lock, citationLock);
    if (enabled("link")) checkLinks(tree, file, scan, report);
  }
  let cliFamilies = null;
  if (enabled("cli-families")) {
    cliFamilies = checkCliFamilies(root, options, (file, line, check, code, message, detail) =>
      violations.push({ file, line, check, code, message, ...(detail ? { detail } : {}) })
    );
  }
  violations.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line || left.code.localeCompare(right.code));
  const byFile = {};
  const byCheck = {};
  const byCode = {};
  for (const violation of violations) {
    byFile[violation.file] = (byFile[violation.file] ?? 0) + 1;
    byCheck[violation.check] = (byCheck[violation.check] ?? 0) + 1;
    byCode[violation.code] = (byCode[violation.code] ?? 0) + 1;
  }
  return {
    ok: violations.length === 0,
    root,
    checks: CORE_CHECKS.filter(enabled),
    checkedFiles: files,
    violationCount: violations.length,
    summary: { byFile, byCheck, byCode },
    violations,
    cliFamilies,
    citationLock,
    fixed: options.fix ? fixed : undefined
  };
}

/** runChecks, then the docs gates in scripts/docs/gates/ (unless --no-gates). What main runs. */
export async function runAllChecks(options = {}) {
  const result = runChecks(options);
  if (!options.noGates) {
    await runGates(result, { ...options, root: result.root }, { scanMarkdown, extractCitations, defaultDocFiles, toLines, UsageError });
  }
  return result;
}

export function formatReport(result) {
  const out = [];
  out.push(`check-public-docs: ${result.checkedFiles.length} files, checks: ${result.checks.join(", ")}`);
  if (result.fixed) {
    const total = result.fixed.reduce((sum, entry) => sum + entry.fences, 0);
    out.push(`--fix: rewrote ${total} fence(s) in ${result.fixed.length} file(s)${result.fixed.map((entry) => `\n  ${entry.file} (${entry.fences})`).join("")}`);
  }
  const lock = result.citationLock;
  if (lock?.updated) {
    const update = lock.updated;
    out.push(
      `--update-lock: wrote ${update.file} (${update.entries} entries; ${update.added} added, ${update.removed} removed, ${update.rerecorded.length} re-recorded with new text)` +
        update.rerecorded.map((entry) => `\n  ${entry.file}: \`${entry.citation}\` was ${clip(entry.was, 60)}, now ${clip(entry.now, 60)}`).join("")
    );
  }
  if (lock?.note) out.push(`note: ${lock.note}`);
  if (lock?.renumbered?.length > 0) {
    out.push(`note: ${lock.renumbered.length} citation(s) show their locked text under new line numbers; --update-lock renames their entries`);
  }
  if (lock?.stale > 0) out.push(`note: ${lock.stale} entr${lock.stale === 1 ? "y" : "ies"} in ${lock.file} match no citation; --update-lock drops them`);
  if (result.cliFamilies?.note) out.push(`note: ${result.cliFamilies.note}`);
  if (result.cliFamilies?.hiddenFromHelp?.length > 0) {
    out.push(
      `note: documented, dispatched by main() in ${result.cliFamilies.dispatchSource}, but not in help --all (allowed): ${result.cliFamilies.hiddenFromHelp.join(", ")}`
    );
  }
  out.push(...formatGateSummary(result));
  let current = null;
  for (const violation of result.violations) {
    if (violation.file !== current) {
      current = violation.file;
      out.push("", `${current}  (${result.summary.byFile[current]})`);
    }
    out.push(`  L${String(violation.line).padEnd(5)} ${`${violation.check}/${violation.code}`.padEnd(40)} ${violation.message}`);
  }
  if (result.violations.length > 0) {
    out.push("", "violations by file:");
    for (const [file, count] of Object.entries(result.summary.byFile).sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))) {
      out.push(`  ${String(count).padStart(5)}  ${file}`);
    }
    out.push("", "violations by check:");
    for (const [code, count] of Object.entries(result.summary.byCode).sort((left, right) => right[1] - left[1])) out.push(`  ${String(count).padStart(5)}  ${code}`);
    const failing = Object.keys(result.summary.byFile).length;
    out.push("", `FAIL: ${result.violationCount} violation(s) in ${failing} file(s).`);
  } else {
    out.push("", "OK: no violations.");
  }
  return out.join("\n");
}

const USAGE = `usage: node scripts/check-public-docs.mjs [--json] [--fix] [--paths <p>[,<p>...]] [--only <check>[,...]]
       [--cli-families] [--cli-doc <md>] [--cli-bin <js>] [--cli-help-file <txt>] [--root <dir>]
       [--update-lock] [--lock-file <json>]
       [--no-gates] [--release] [--update-baseline] [--write-baseline] [--baseline <json>]
checks: ${CHECKS.join(", ")}`;

export function parseArgs(argv) {
  const options = { paths: [] };
  const takeValue = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    switch (argument) {
      case "--json":
        options.json = true;
        break;
      case "--fix":
        options.fix = true;
        break;
      case "--cli-families":
        options.cliFamilies = true;
        break;
      case "--update-lock":
        options.updateLock = true;
        break;
      case "--no-gates":
        options.noGates = true;
        break;
      case "--release":
        options.release = true;
        break;
      case "--update-baseline":
        options.updateBaseline = true;
        break;
      case "--write-baseline":
        options.writeBaseline = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--paths":
        options.paths.push(...takeValue(index, argument).split(",").filter(Boolean));
        index += 1;
        break;
      case "--only": {
        const checks = takeValue(index, argument).split(",").filter(Boolean);
        const unknown = checks.filter((check) => !CHECKS.includes(check));
        if (unknown.length > 0) throw new Error(`unknown check(s): ${unknown.join(", ")}`);
        options.only = checks;
        index += 1;
        break;
      }
      case "--root":
      case "--cli-doc":
      case "--cli-bin":
      case "--cli-help-file":
      case "--lock-file":
      case "--baseline": {
        const key = { "--root": "root", "--cli-doc": "cliDoc", "--cli-bin": "cliBin", "--cli-help-file": "cliHelpFile", "--lock-file": "lockFile", "--baseline": "baseline" }[argument];
        options[key] = takeValue(index, argument);
        index += 1;
        break;
      }
      default:
        throw new Error(`unknown argument: ${argument}`);
    }
  }
  if (options.cliFamilies && options.only && !options.only.includes("cli-families")) options.only.push("cli-families");
  if (options.updateLock && options.only && !options.only.includes("citation-lock")) options.only.push("citation-lock");
  return options;
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
    if ((options.updateBaseline || options.writeBaseline) && (options.noGates || options.release)) {
      throw new Error("--update-baseline and --write-baseline need the docs gates, without --no-gates or --release");
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  let result;
  try {
    result = await runAllChecks(options);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return 2;
  }
  process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatReport(result)}\n`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`check-public-docs: ${error?.stack ?? error}\n`);
      process.exitCode = 2;
    }
  );
}
