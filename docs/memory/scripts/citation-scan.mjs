/**
 * Citation grammar and path resolution for `docs/memory/`.
 *
 * This module answers one question and no others: given a markdown page, what `path:line` claims
 * does it make, and what file does each claim point at. Verification lives in
 * `check-citations.mjs`, page-reading in `citation-anchors.mjs`. Keeping the grammar separate is
 * what lets it be unit-tested against synthetic pages with no repository underneath.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative as relativeTo, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { annotateLines, collectAnchors, collectQuote, fenceAnchor, inlineSpans, parseFenceLine } from "./citation-anchors.mjs";

export { annotateLines, inlineSpans } from "./citation-anchors.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPOSITORY_ROOT = resolve(HERE, "../../..");
export const DOC_DIRECTORY = resolve(HERE, "..");

/**
 * Prefixes a partial citation is tried against, in order. The pages write `memory.ts:8575` and
 * `harness-os/memory-graph/graph.ts:5-15` far more often than they write the full path, because a
 * reader who has the section header already knows which package they are in. Resolution has to
 * mirror that, or the checker rejects citations a human reads without effort.
 */
export const SEARCH_BASES = [
  "",
  "packages/core/src",
  "packages/core/src/harness-os",
  "packages/memory/src",
  "packages/bench/src",
  "packages/cli/src",
  "docs/memory",
  "docs",
];

/**
 * Paths that are deliberately outside this repository: a competitor's source, read at a pinned
 * version and cited so the comparison can be checked by someone who fetches that version. We do
 * not vendor cognee or graphiti, so these can be parsed but never verified. They are reported as
 * `external`, counted, and never fail the build — claiming to have checked them would be the
 * exact dishonesty this script exists to prevent.
 */
export const EXTERNAL_PATH_PREFIXES = [
  "cognee/",
  "graphiti_core/",
  "eval_framework/",
  "mem0/",
  "letta/",
  "zep/",
  // Only public projects belong here: a prefix says "fetch that project at the pinned version and
  // you can check this citation by hand". A path outside this repository that no prefix names
  // resolves to nothing and is reported as a broken citation, not as an external one. So a page
  // must not cite a tree nobody outside can fetch, such as a private product repository: it cites
  // what this repository holds, or says in words where the claim comes from, and the gate holds
  // it to that.
];

const SOURCE_EXTENSIONS = new Set(["ts", "tsx", "mjs", "js", "json", "py", "md", "sh", "yml", "yaml"]);



const CITATION_TOKEN = /(?:(?<path>[^\s`:,()[\]]*[A-Za-z0-9_}*][.][A-Za-z]{1,6}))?:(?<start>\d+)(?:-(?<end>\d+))?/g;

/**
 * Citations inside one inline-code span. A span may hold a path with one line (`types.ts:449`),
 * a range (`graph.ts:5-15`), or a path followed by bare continuations
 * (`edges.py:54, :271, :274`). A span that is *only* `:8622` inherits its path from the last
 * citation seen earlier in the page — the pages use that form when two lines of the same file
 * are named in one sentence.
 */
export function parseSpan(body) {
  const found = [];
  let inheritedInSpan = null;
  CITATION_TOKEN.lastIndex = 0;
  let match;
  while ((match = CITATION_TOKEN.exec(body)) !== null) {
    const path = match.groups.path ?? null;
    const bareOnly = path === null;
    // A bare `:12` is only a citation when the span is nothing but references; otherwise it is
    // a time, a ratio, or a URL port.
    if (bareOnly && inheritedInSpan === null && !/^\s*:\d+(-\d+)?\s*$/.test(body)) continue;
    const start = Number(match.groups.start);
    const end = match.groups.end === undefined ? start : Number(match.groups.end);
    if (start < 1 || end < start) continue;
    if (path !== null) inheritedInSpan = path;
    found.push({ path, start, end, raw: match[0], inheritsPath: bareOnly });
  }
  return found;
}


export function isExternalPath(path) {
  return EXTERNAL_PATH_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/**
 * What a CLONE of this repository would contain.
 *
 * Every question above this line is asked of the local disk, and the local disk is not the artifact
 * anyone else receives. On 2026-08-02 the memory-eval program published seven reports; SIX OF THEM
 * WERE UNTRACKED. Tracked pages linked to them, `existsSync` said yes on the machine that wrote
 * them, the gate exited 0, and a reader who cloned got a page of links to nothing. That is the same
 * defect class as the product vendoring an uncommitted tree: a claim measured against a working
 * directory nobody else has.
 *
 * `git ls-files` is the only definition of "would be in the clone" that cannot drift from what git
 * actually hands out. It is read once per root and cached, because it is ~10k paths and the checker
 * asks about ~900 of them.
 *
 * A FAILURE TO ANSWER IS NOT AN ANSWER. If git is absent, or the root is not a repository, this
 * returns `null` rather than an empty set — an empty set would mark every citation untracked, and a
 * permissive default would restore exactly the blind spot this exists to close. `check-citations.mjs`
 * turns `null` into a stated, non-zero outcome instead of choosing one of the two lies for you.
 */
const trackedCache = new Map();
export function trackedPaths(repositoryRoot) {
  if (trackedCache.has(repositoryRoot)) return trackedCache.get(repositoryRoot);
  let tracked = null;
  try {
    const listing = execFileSync("git", ["-C", repositoryRoot, "ls-files", "-z"], {
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    }).toString();
    const paths = listing.split("\0").filter((entry) => entry.length > 0);
    tracked = paths.length > 0 ? new Set(paths) : null;
  } catch {
    tracked = null;
  }
  trackedCache.set(repositoryRoot, tracked);
  return tracked;
}

/**
 * A predicate over repository-relative paths, or `null` when the question cannot be asked here.
 *
 * A DIRECTORY is tracked when git tracks anything beneath it — git has no directory entries, and
 * `11-extending.md` legitimately points a reader at `probes/first-backend/` rather than at one file
 * inside it. Answering "untracked" for a directory full of tracked files would be a false red, and a
 * gate that fails on correct citations is switched off within a week.
 */
export function createTrackedPredicate(repositoryRoot) {
  const tracked = trackedPaths(repositoryRoot);
  if (tracked === null) return null;
  let directories = null;
  return (relative) => {
    if (tracked.has(relative)) return true;
    const prefix = relative.endsWith("/") ? relative : `${relative}/`;
    if (directories === null) {
      directories = new Set();
      for (const path of tracked) {
        let cut = path.lastIndexOf("/");
        while (cut > 0) {
          directories.add(`${path.slice(0, cut)}/`);
          cut = path.lastIndexOf("/", cut - 1);
        }
      }
    }
    return directories.has(prefix);
  };
}

/** Directories the basename index is built from, and the ones it must never descend into. */
const INDEX_ROOTS = ["packages", "docs", "scripts", "tools", "schemas", "examples"];
const INDEX_SKIP = new Set([
  "node_modules", "dist", "build", ".git", ".omega", "trees", "comparisons",
  "coverage", "__pycache__", ".venv", ".pytest_cache",
]);

const INDEX_FALLBACK_LIMIT = 4;

let basenameIndex = null;
function indexBasenames(repositoryRoot) {
  if (basenameIndex) return basenameIndex;
  basenameIndex = new Map();
  const walk = (relative) => {
    let entries;
    try {
      entries = readdirSync(join(repositoryRoot, relative), { withFileTypes: true });
    } catch { return; }
    for (const entry of entries) {
      if (INDEX_SKIP.has(entry.name)) continue;
      const next = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) { walk(next); continue; }
      const extension = entry.name.split(".").pop()?.toLowerCase() ?? "";
      if (!SOURCE_EXTENSIONS.has(extension)) continue;
      const bucket = basenameIndex.get(entry.name);
      if (bucket) bucket.push(next);
      else basenameIndex.set(entry.name, [next]);
    }
  };
  for (const root of INDEX_ROOTS) walk(root);
  return basenameIndex;
}

/**
 * Every repository-relative path a reader could reasonably take a citation to mean, in preference
 * order. Resolution is deliberately *plural*: the pages elide `packages/core/src/` and
 * `harness-os/` and often cite a bare basename whose directory the surrounding section already
 * established. Guessing one base and failing on a miss would reject citations a human resolves
 * without effort. Instead every plausible target is offered, and the anchor check — which knows
 * what the prose claims is on the line — picks the one that satisfies it. A citation resolves to
 * the file that still contains the symbol, or it fails everywhere and is genuinely stale.
 */
export function candidatePaths(path, { repositoryRoot, bindings }) {
  // `}` as well as `{`: the brace form is written `memory-{graph,ontology}.ts:252`, and the token
  // regex starts matching at the comma, so only the closing brace survives into `path`.
  if (/[*{}]/.test(path) || path.endsWith("/")) return { kind: "glob" };
  if (isExternalPath(path)) return { kind: "external" };
  // `.../memory-lexical-association.ts:67` — a table whose first row gave the full path and whose
  // remaining rows elide it. The ellipsis IS the elision, so strip it and resolve what follows the
  // same way any other partial path is resolved. Before this, four correct citations in
  // BRIDGE-2026-07-29.md read as pointers to nothing.
  if (path.startsWith(".../")) path = path.slice(4);
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  if (!SOURCE_EXTENSIONS.has(extension)) return { kind: "unknown-extension" };
  const basename = path.split("/").pop();
  const attempts = [];
  for (const base of SEARCH_BASES) attempts.push(base === "" ? path : `${base}/${path}`);
  if (!path.includes("/") && bindings.has(basename)) attempts.push(bindings.get(basename));
  const indexed = indexBasenames(repositoryRoot).get(basename) ?? [];
  if (!path.includes("/")) {
    // A bare basename only falls back to the tree-wide index when the name is nearly unique.
    // `types.ts` exists 75 times; offering all 75 as candidates makes the anchor check a
    // tree-wide symbol search, which would pass a citation pointing at the wrong package.
    if (indexed.length <= INDEX_FALLBACK_LIMIT) attempts.push(...indexed);
  } else {
    // `memory-graph/graph.ts` when the tree says `harness-os/memory-graph/graph.ts`: accept any
    // indexed file whose tail is the cited suffix.
    for (const hit of indexed) if (hit.endsWith(`/${path}`)) attempts.push(hit);
  }
  const seen = new Set();
  const files = [];
  for (const candidate of attempts) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    const absolute = join(repositoryRoot, candidate);
    if (existsSync(absolute) && statSync(absolute).isFile()) files.push(candidate);
  }
  if (files.length > 0) return { kind: "file", relative: files[0], candidates: files };
  if (extension === "py") return { kind: "external" };
  return { kind: "missing", attempted: attempts.slice(0, 4) };
}

/**
 * Every citation a page makes, in reading order, each already carrying its resolved target, its
 * anchors, and the exact span it occupies so a rewrite can be byte-precise.
 */
/**
 * The one escape hatch: `<!-- citation-check: off -->` … `<!-- citation-check: on -->`.
 *
 * It exists because 14-doc-integrity.md is a page ABOUT stale citations, so it necessarily quotes
 * some — `memory.ts:7927` appears there as an example of a citation that was 648 lines wrong, and
 * checking it would be checking the example rather than the claim. No other page in this directory
 * needs it, and a page that reaches for it is almost certainly hiding something instead of fixing
 * it, which is why the suppressed count is reported in the summary rather than silently dropped.
 */
const SUPPRESS_OFF = /<!--\s*citation-check:\s*off\s*-->/;
const SUPPRESS_ON = /<!--\s*citation-check:\s*on\s*-->/;

export function collectPageCitations(markdown, { repositoryRoot }) {
  const lines = annotateLines(markdown);
  const bindings = new Map();
  const citations = [];
  let lastPath = null;
  let suppressed = 0;
  let suppressing = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (SUPPRESS_OFF.test(line.text)) { suppressing = true; continue; }
    if (SUPPRESS_ON.test(line.text)) { suppressing = false; continue; }
    if (suppressing) {
      const found = line.inFence && !line.isFenceMarker
        ? parseFenceLine(line.text).length
        : inlineSpans(line.text).reduce((total, span) => total + parseSpan(span.body).length, 0);
      suppressed += found;
      continue;
    }
    if (line.inFence) {
      if (line.isFenceMarker) continue;
      for (const parsed of parseFenceLine(line.text)) {
        const path = parsed.path ?? lastPath;
        if (path === null) continue;
        const resolved = candidatePaths(path, { repositoryRoot, bindings });
        if (resolved.kind === "file" && path.includes("/")) bindings.set(path.split("/").pop(), resolved.relative);
        lastPath = path;
        citations.push({
          pageLine: line.number,
          inFence: true,
          spanStart: parsed.index,
          spanEnd: parsed.index + parsed.length,
          spanBody: parsed.raw,
          text: parsed.raw,
          citedPath: path,
          start: parsed.start,
          end: parsed.end,
          inherited: parsed.inheritsPath,
          resolved,
          anchors: fenceAnchor(line.text, parsed.index),
          quote: null,
        });
      }
      continue;
    }
    let priorCitationEnd = -1;
    for (const span of inlineSpans(line.text)) {
      const bare = span.body.trim();
      // A bare path mention with no line number still binds the name and still sets the referent
      // for a following `:44`. §1.9 of 01-model.md names `memory-operational-lessons.ts` once and
      // then cites four lines of it as `:44`, `:54-57` — inheriting from the last *citation*
      // instead of the last *mention* silently pointed all four at the wrong file.
      //
      // A TEST file is the one exception, and it matters: 11-extending.md opens every section with
      // "**Level: PUBLISHED.** `connector-types.ts:160`. Tests that break if it changes:
      // `harness-os-memory-connectors.test.ts`" and then annotates a fenced interface with bare
      // `// :166`. A test named as corroboration is never the subject of the lines that follow, so
      // letting it capture the referent reported 20 correct citations as stale — the exact failure
      // mode that gets a checker deleted.
      if (/^[^\s:]+\.[A-Za-z]{1,6}$/.test(bare) && !/\.test\.[a-z]+$/.test(bare)) {
        const mentioned = candidatePaths(bare, { repositoryRoot, bindings });
        if (mentioned.kind === "file") {
          lastPath = bare;
          if (bare.includes("/")) bindings.set(bare.split("/").pop(), mentioned.relative);
        }
      }
      for (const parsed of parseSpan(span.body)) {
        const path = parsed.path ?? lastPath;
        if (path === null) continue;
        const resolved = candidatePaths(path, { repositoryRoot, bindings });
        if (resolved.kind === "file" && path.includes("/")) bindings.set(path.split("/").pop(), resolved.relative);
        lastPath = path;
        citations.push({
          pageLine: line.number,
          spanStart: span.start,
          spanEnd: span.end,
          spanBody: span.body,
          text: parsed.raw,
          citedPath: path,
          start: parsed.start,
          end: parsed.end,
          inherited: parsed.inheritsPath,
          resolved,
          anchors: collectAnchors(lines, index, span, priorCitationEnd),
          quote: collectQuote(lines, index),
        });
        priorCitationEnd = span.end;
      }
    }
  }
  citations.suppressed = suppressed;
  return citations;
}

/**
 * Markdown links into this repository — the OTHER half of what a page promises.
 *
 * A `path:line` citation and a `[label](../programs/…)` link make the same claim: "this artifact
 * exists and you can read it". Only the first was ever checked, and the six untracked reports of
 * 2026-08-02 were reached exclusively by the second. `docs/memory/README.md` carried three links to
 * a page that no clone contained and the gate said 715 citations, 0 stale.
 *
 * Fenced lines are skipped: a fence is a transcript or an example, and `[x](y)` inside one is not a
 * promise. Schemes (`http:`, `mailto:`) and bare `#anchors` are not repository paths and are counted
 * as external rather than judged. A target that escapes the repository root is external too — the
 * page is allowed to point at the machine, it is just not making a claim this gate can keep.
 */
const MARKDOWN_LINK = /\[(?:[^\][]|\[[^\]]*\])*\]\(([^)\s]+)\)/g;

export function collectPageLinks(markdown, { pageDirectory, repositoryRoot }) {
  const lines = annotateLines(markdown);
  const links = [];
  for (const line of lines) {
    if (line.inFence) continue;
    MARKDOWN_LINK.lastIndex = 0;
    let match;
    while ((match = MARKDOWN_LINK.exec(line.text)) !== null) {
      const raw = match[1];
      if (raw.startsWith("#") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) {
        links.push({ pageLine: line.number, target: raw, resolved: { kind: "external" } });
        continue;
      }
      const target = raw.split("#")[0];
      if (target === "") {
        links.push({ pageLine: line.number, target: raw, resolved: { kind: "external" } });
        continue;
      }
      const rel = relativeTo(repositoryRoot, resolve(pageDirectory, decodeURI(target)));
      if (rel === "" || rel.startsWith("..")) {
        links.push({ pageLine: line.number, target: raw, resolved: { kind: "external" } });
        continue;
      }
      const relative = rel.split(sep).join("/");
      const absolute = join(repositoryRoot, relative);
      if (!existsSync(absolute)) {
        links.push({ pageLine: line.number, target: raw, resolved: { kind: "missing", relative } });
        continue;
      }
      links.push({
        pageLine: line.number,
        target: raw,
        resolved: { kind: statSync(absolute).isDirectory() ? "directory" : "file", relative },
      });
    }
  }
  return links;
}

