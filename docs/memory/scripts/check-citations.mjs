/**
 * Citation integrity gate for `docs/memory/`.
 *
 * The memory doc set makes one structural promise, in `docs/memory/README.md`: every claim is
 * either traceable to `file:line` or is a command with its real output reproduced in the page.
 * Nothing enforced that promise. A line number is the most perishable thing a document can carry —
 * a refactor 200 lines *above* a cited symbol invalidates the citation without touching a
 * character near it, no reviewer notices because the diff does not include the doc, and the page
 * goes on looking rigorous while pointing at nothing.
 *
 * Four questions, per citation:
 *
 *   1. Does the path exist?                       -> `missing-file`
 *   2. Would a CLONE contain it?                  -> `untracked-file`
 *   3. Does the file have that many lines?        -> `line-out-of-range`
 *   4. Is the thing the prose names still there?  -> `anchor-missing`
 *
 * (2) is the newest and was the widest hole. Every other question is asked of the local disk, and
 * the local disk is not what a reader receives: on 2026-08-02 six of the seven reports this doc set
 * cites were UNTRACKED, and this gate exited 0 over them because `existsSync` is true on the machine
 * that wrote them. Markdown LINKS are checked for the same two things and were not checked at all —
 * all six untracked reports were reached by link, never by `path:line`.
 *
 * (3) is the only one worth having, and it is only possible because the pages have a consistent
 * habit: the symbol under discussion sits in backticks immediately before the citation, or the
 * citation abuts a fenced quote of the source. Either yields a literal string that must occur
 * within a small window of the cited line. Where the page offers neither, the citation is checked
 * for existence and range only, and counted separately — see `14-doc-integrity.md`, which states
 * plainly what this cannot know.
 *
 *   node docs/memory/scripts/check-citations.mjs           # report, exit 1 if stale
 *   node docs/memory/scripts/check-citations.mjs --json    # machine-readable
 *   node docs/memory/scripts/check-citations.mjs --fix     # rewrite the unambiguous ones
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DOC_DIRECTORY,
  REPOSITORY_ROOT,
  collectPageCitations,
  collectPageLinks,
  createTrackedPredicate,
} from "./citation-scan.mjs";

export { DOC_DIRECTORY, REPOSITORY_ROOT };

/** How far from the cited line an anchor may sit and still count as "on" it. */
export const ANCHOR_WINDOW = 2;

/**
 * Citations that are known to be unverifiable here, each with the reason and the owner who can
 * retire it. This list is checked in both directions: a waiver whose citation has stopped failing
 * is itself an error, so the list cannot quietly outlive its cause. It is deliberately tiny — a
 * waiver is a promise that someone else will fix it, and a long list of those is just a red build
 * with extra steps.
 */
export const WAIVERS = [
  {
    page: "07-boundaries.md",
    citation: "drive.ts:2347",
    // §D3 names this inline: "(private product repo — not checkable here)". The basename also
    // exists in this repository at packages/cli/src/chat/task-tree-run/drive.ts, an unrelated
    // 115-line file, so the checker resolves it and reports a range error. Documenting the leak's
    // location is worth more than deleting the only pointer to it.
    reason: "cited file lives in the private product repository; the page says so at the citation",
    owner: "docs/memory 07-boundaries",
  },
];

/** Pages this tool must never rewrite, even with `--fix`. */
export const UNWRITABLE_PAGES = new Set(["05-evaluation.md", "06-comparison.md", "README.md"]);

const fileCache = new Map();
function readLines(repositoryRoot, relative) {
  const key = `${repositoryRoot}\u0000${relative}`;
  if (!fileCache.has(key)) {
    fileCache.set(key, readFileSync(join(repositoryRoot, relative), "utf8").split("\n"));
  }
  return fileCache.get(key);
}

/**
 * The file as a CLONE would receive it — the committed blob, not the working copy.
 *
 * `untracked-file` closed half of "the gate asks the local disk". This is the other half, and it is
 * the half that has already produced a published error: `14-doc-integrity.md` was updated against an
 * UNCOMMITTED `memory.ts` (the page said 10,857 lines; the committed file had 10,856), so seven
 * citations were correct here and wrong for everybody else, and every existing question passed them
 * because the path exists and is tracked. Tracking is binary; it cannot see content.
 *
 * Measured on 2026-08-03: this checkout reported **10 stale** while the same commit in an isolated
 * tree reported **100**. Ninety citations were true on one machine. The cheap invocation was the
 * flattering one, which is the defect the vendor-parity gate was fixed for, in a second place.
 *
 * `null` means the blob does not exist at that revision — a file added but not committed. That is
 * already `untracked-file`'s business, so it is not re-reported here.
 */
const committedCache = new Map();
export function readCommittedLines(repositoryRoot, relative, revision = "HEAD") {
  const key = `${repositoryRoot}\u0000${revision}\u0000${relative}`;
  if (!committedCache.has(key)) {
    const result = spawnSync("git", ["-C", repositoryRoot, "show", `${revision}:${relative}`], {
      encoding: "utf8",
      maxBuffer: 1 << 28,
    });
    committedCache.set(key, result.status === 0 ? (result.stdout ?? "").split("\n") : null);
  }
  return committedCache.get(key);
}

/**
 * Case-insensitive on purpose. The pages name a concept the way a reader says it — `hybrid`,
 * `exact`, `keyword` — and the code spells it `scoreHybridMemoryRecord`. An exact-case rule
 * rejects a citation that points squarely at the right function, and a checker that fails on
 * correct citations gets switched off within a week.
 */
function containsAnchor(text, anchor) {
  return text.toLowerCase().includes(anchor.toLowerCase());
}

const COMMENT_LINE = /^\s*(\/\*|\*|\/\/|#)/;

/**
 * A doc comment belongs to the declaration under it, and the pages cite doc comments constantly —
 * the argument for a design lives in the comment, not in the signature. So when EVERY cited line
 * is a comment, the anchor is allowed to sit below the range, as far as the next non-comment,
 * non-blank line plus a small margin. When any cited line is code, the window stays ±2: that is
 * what catches `types.ts:443` for an interface that moved to 449, six lines away.
 */
const COMMENT_ATTACHMENT_REACH = 12;

function findAnchor(sourceLines, anchor, start, end, window) {
  let from = Math.max(1, start - window);
  let to = Math.min(sourceLines.length, end + window);
  const cited = Array.from({ length: end - start + 1 }, (_, offset) => sourceLines[start - 1 + offset] ?? "");
  const isBlank = (text) => text.trim() === "";
  if (cited.every((text) => isBlank(text) || COMMENT_LINE.test(text))) {
    to = Math.min(sourceLines.length, end + COMMENT_ATTACHMENT_REACH);
  } else {
    // Symmetric case: the citation names the DECLARATION and the prose quotes its doc comment.
    // `cosineSimilarity` returns 0 "rather than NaN" — and `NaN` appears only in the comment three
    // lines above the function. Walk the contiguous comment block immediately above the range.
    let cursor = start - 1;
    while (cursor >= 1 && COMMENT_LINE.test(sourceLines[cursor - 1])) cursor -= 1;
    if (cursor < start - 1) from = Math.max(1, Math.min(from, cursor + 1));
  }
  for (let line = from; line <= to; line += 1) {
    if (containsAnchor(sourceLines[line - 1], anchor)) return line;
  }
  return null;
}

/**
 * Where else the anchor appears, declaration-shaped lines first. A symbol has one definition and
 * many call sites; a suggestion list headed by call sites sends the person fixing the doc to the
 * wrong line, which is how a citation gets "fixed" into being wrong in a new way.
 */
const DECLARED_NAME_PATTERNS = [
  /^\s*(?:export\s+)?(?:declare\s+)?(?:async\s+)?(?:function|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
  /^\s*(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\??\s*[:(]/,
  /^\s*\|\s*"([^"]+)"/,
];

/**
 * The name a line DECLARES, if it declares one. Naming it matters: the first version of this
 * asked only whether a line looked declaration-shaped and contained the anchor anywhere, so
 * `const mode = retrieval.mode ?? "keyword";` was ranked as the declaration of `keyword` and
 * `--fix` rewrote a citation of the keyword *scorer* to point at the line that picks the default
 * mode. A confidently wrong rewrite is worse than the stale citation it replaced, so the rule is
 * now that the declared name must itself contain the anchor.
 */
function declaredName(text) {
  for (const pattern of DECLARED_NAME_PATTERNS) {
    const match = pattern.exec(text);
    if (match) return match[1];
  }
  return null;
}

export function locateElsewhere(sourceLines, anchor, limit = 6) {
  const declarations = [];
  const others = [];
  for (let line = 1; line <= sourceLines.length; line += 1) {
    const text = sourceLines[line - 1];
    if (!containsAnchor(text, anchor)) continue;
    const name = declaredName(text);
    (name !== null && containsAnchor(name, anchor) ? declarations : others).push(line);
    if (declarations.length + others.length >= limit * 4) break;
  }
  return { declarations, all: [...declarations, ...others].slice(0, limit) };
}

/**
 * The sentence a reader needs, not the word `untracked`. Someone hitting this has to know that the
 * file is fine here and absent there, and that the fix is a commit rather than a doc edit.
 */
function untrackedReason(relative, what) {
  return (
    `${relative} exists in this checkout but git does not track it — a clone of this repository ` +
    `would not contain it, so this ${what} points at nothing for every reader but you. ` +
    `Commit the file (or stop citing it); do not waive it.`
  );
}

function verifyAgainstFile(citation, relative, { repositoryRoot, window, isTracked, readSource = readLines }) {
  // Asked FIRST, and before the file is even read: a citation to an untracked file is wrong for a
  // reader no matter how perfectly it anchors, and reporting `anchor-missing` for it would send the
  // owner to fix the line number of a file that is not there.
  if (isTracked && !isTracked(relative)) {
    return { severity: "error", code: "untracked-file", relative, reason: untrackedReason(relative, "citation") };
  }
  const sourceLines = readSource(repositoryRoot, relative);
  // The committed blob is absent — the file is tracked at HEAD but this citation is being checked
  // against a revision that predates it. Nothing to say; `untracked-file` owns that complaint.
  if (sourceLines === null) return { severity: "skipped", relative, reason: "not present at the compared revision" };
  if (citation.end > sourceLines.length) {
    return {
      severity: "error",
      code: "line-out-of-range",
      relative,
      reason: `${relative} has ${sourceLines.length} lines; citation names ${citation.end}`,
    };
  }
  const anchors = [...citation.anchors.strong];
  // The fenced quote is the highest-precision anchor there is — a literal line of the file rather
  // than a name — but only against a file that actually contains it. A candidate that does not is
  // not thereby exonerated; it simply has nothing to say, which `verifyCitation` handles.
  if (citation.quote && locateElsewhere(sourceLines, citation.quote, 1).all.length > 0) {
    anchors.unshift(citation.quote);
  }
  if (anchors.length === 0) {
    return { severity: "ok", relative, unanchored: true, reason: "path and line range exist; no anchor available" };
  }
  const hit = anchors.find((anchor) => findAnchor(sourceLines, anchor, citation.start, citation.end, window) !== null);
  if (hit) return { severity: "ok", relative, reason: `anchored on \`${hit}\`` };
  const suggestions = [];
  const targets = [];
  let present = false;
  for (const anchor of anchors) {
    const { declarations, all } = locateElsewhere(sourceLines, anchor);
    if (all.length === 0) continue;
    present = true;
    suggestions.push(`\`${anchor}\` is at ${relative}:${all.join(", :")}`);
    // A rewrite is only offered when the anchor lands somewhere unarguable: one declaration, or
    // one occurrence in the whole file. Anything else is a guess, and a guessed citation is worse
    // than the stale one because it looks freshly checked.
    if (declarations.length === 1) targets.push({ anchor, line: declarations[0], basis: "sole declaration" });
    else if (all.length === 1) targets.push({ anchor, line: all[0], basis: "sole occurrence" });
  }
  // Staleness means the symbol is IN this file but no longer where the page says it is. A symbol
  // that appears nowhere in the file is not evidence of drift: the pages routinely backtick a term
  // precisely because it is ABSENT — "pattern bodies are `string`, not `RegExp`", "returns `0`
  // rather than `NaN`", "`acl.ts:4-7` vs dead `get_document_ids_for_user`". Failing those is
  // failing correct citations for saying something true about what the code does not do.
  if (!present) {
    return { severity: "ok", relative, unanchored: true, reason: "no named symbol occurs in this file; nothing to anchor on" };
  }
  const range = citation.end === citation.start ? `${citation.start}` : `${citation.start}-${citation.end}`;
  return {
    severity: "error",
    code: "anchor-missing",
    relative,
    reason: `none of ${anchors.map((a) => `\`${a}\``).join(", ")} appears within ±${window} lines of ${relative}:${range}`,
    suggestions,
    ...(targets.length > 0 ? { target: targets[0] } : {}),
  };
}

export function verifyCitation(citation, { repositoryRoot, window, isTracked, readSource }) {
  const { resolved } = citation;
  if (resolved.kind === "external") return { severity: "external", reason: "outside this repository; not verifiable here" };
  if (resolved.kind === "glob" || resolved.kind === "unknown-extension") return { severity: "skipped", reason: `not a checkable path (${resolved.kind})` };
  if (resolved.kind === "missing") return { severity: "error", code: "missing-file", reason: `no such file; tried ${resolved.attempted.join(", ")}` };

  // The first candidate is the one the surrounding prose points at, and it decides. A later
  // candidate may RESCUE the citation by containing the anchor at the cited line; it may never
  // condemn it. The inverse rule fails a correct `memory.ts:7330` because an unrelated 40-line
  // `chat/capability-operating-instructions/memory.ts` happens to share the basename.
  const [primary, ...alternates] = resolved.candidates;
  const outcome = verifyAgainstFile(citation, primary, { repositoryRoot, window, isTracked, readSource });
  if (outcome.severity === "ok") return outcome;
  for (const candidate of alternates) {
    const rescue = verifyAgainstFile(citation, candidate, { repositoryRoot, window, isTracked, readSource });
    if (rescue.severity === "ok" && !rescue.unanchored) return rescue;
  }
  if (alternates.length > 0) {
    const shown = alternates.slice(0, 2).join(", ");
    outcome.reason += ` (also checked ${shown}${alternates.length > 2 ? ` and ${alternates.length - 2} more` : ""})`;
  }
  return outcome;
}

/**
 * A link makes a weaker claim than a citation — "this artifact exists" rather than "this line says
 * X" — so it is judged on exactly that claim and nothing more. No anchor, no line range: a link that
 * resolves to a tracked file or directory is correct, and a checker that invented more to say about
 * it would generate the noise that gets checkers deleted.
 */
export function verifyLink(link, { isTracked }) {
  const { resolved } = link;
  if (resolved.kind === "external") return { severity: "external", reason: "not a path in this repository" };
  if (resolved.kind === "missing") {
    return { severity: "error", code: "missing-link", relative: resolved.relative, reason: `no such file or directory: ${resolved.relative}` };
  }
  if (isTracked && !isTracked(resolved.relative)) {
    return { severity: "error", code: "untracked-link", relative: resolved.relative, reason: untrackedReason(resolved.relative, "link") };
  }
  return { severity: "ok", relative: resolved.relative };
}

export function listPages(docDirectory) {
  return readdirSync(docDirectory)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => ({ name, absolute: join(docDirectory, name) }));
}

function waiverFor(page, citation) {
  return WAIVERS.find((waiver) => waiver.page === page && waiver.citation === citation);
}

/**
 * `isTracked` is INJECTED rather than looked up inside, for the same reason the grammar is a
 * separate module: the tracking half has to be drivable against a known answer. A gate whose newest
 * question can only be exercised by the repository it guards is a gate nobody can prove bites, and
 * this one is asserted against a synthetic predicate in `docs-memory-citations.test.ts` before it is
 * ever pointed at git.
 *
 * `undefined` means "ask git"; `null` means "do not ask" and is recorded as an UNANSWERED half, not
 * a passed one — see `runCli`.
 */
export function checkCitations({
  repositoryRoot = REPOSITORY_ROOT,
  docDirectory = DOC_DIRECTORY,
  window = ANCHOR_WINDOW,
  isTracked: injected,
  readSource,
} = {}) {
  const isTracked = injected === undefined ? createTrackedPredicate(repositoryRoot) : injected;
  const findings = [];
  const waived = [];
  const stats = {
    pages: 0, citations: 0, verified: 0, anchored: 0, unanchored: 0, external: 0, skipped: 0, suppressed: 0,
    links: 0, linksVerified: 0, linksExternal: 0,
  };
  for (const page of listPages(docDirectory)) {
    stats.pages += 1;
    const markdown = readFileSync(page.absolute, "utf8");
    for (const link of collectPageLinks(markdown, { pageDirectory: docDirectory, repositoryRoot })) {
      const result = verifyLink(link, { isTracked });
      if (result.severity === "external") { stats.linksExternal += 1; continue; }
      stats.links += 1;
      if (result.severity === "ok") { stats.linksVerified += 1; continue; }
      const finding = {
        page: page.name,
        pageLine: link.pageLine,
        citation: link.target,
        citedPath: link.target,
        resolvedPath: result.relative ?? null,
        code: result.code,
        reason: result.reason,
        suggestions: [],
        isLink: true,
      };
      const waiver = waiverFor(page.name, link.target);
      if (waiver) waived.push({ ...finding, waiver });
      else findings.push(finding);
    }
    const citations = collectPageCitations(markdown, { repositoryRoot });
    stats.suppressed += citations.suppressed ?? 0;
    for (const citation of citations) {
      stats.citations += 1;
      const result = verifyCitation(citation, { repositoryRoot, window, isTracked, readSource });
      if (result.severity === "ok") {
        stats.verified += 1;
        if (result.unanchored) stats.unanchored += 1;
        else stats.anchored += 1;
        continue;
      }
      if (result.severity === "external") { stats.external += 1; continue; }
      if (result.severity === "skipped") { stats.skipped += 1; continue; }
      const finding = {
        page: page.name,
        pageLine: citation.pageLine,
        citation: citation.text,
        citedPath: citation.citedPath,
        resolvedPath: result.relative ?? null,
        code: result.code,
        reason: result.reason,
        suggestions: result.suggestions ?? [],
        ...(result.target ? { target: result.target } : {}),
      };
      const waiver = waiverFor(page.name, citation.text);
      if (waiver) waived.push({ ...finding, waiver });
      else findings.push(finding);
    }
  }
  const usedWaivers = new Set(waived.map((item) => `${item.page} :: ${item.citation}`));
  const staleWaivers = WAIVERS.filter((waiver) => !usedWaivers.has(`${waiver.page} :: ${waiver.citation}`));
  return {
    ok: findings.length === 0 && staleWaivers.length === 0,
    trackingAvailable: isTracked !== null,
    findings,
    waived,
    staleWaivers,
    stats,
  };
}

/**
 * Citations that are true HERE and false for a reader — the content half of "the gate asks the
 * local disk".
 *
 * Only DIVERGENCE is reported, never dirtiness. A citation that fails both against the working tree
 * and against HEAD is ordinary staleness and is already reported by `checkCitations`; a file that is
 * merely modified is nobody's business, because most edits break no citation. What is reported is
 * the pair `(passes on disk, fails at HEAD)`, which is exactly the claim "this page is verifiable on
 * one machine". That precision is the point: a check that went red whenever a cited file had
 * uncommitted edits would be red permanently in a repository with live lanes, and a permanently red
 * check is a deleted check.
 *
 * The run is skipped entirely, and SAID to be skipped, when git cannot answer — an unrunnable half
 * must not render as a passed one.
 */
export function divergentFromClone({
  repositoryRoot = REPOSITORY_ROOT,
  docDirectory = DOC_DIRECTORY,
  window = ANCHOR_WINDOW,
  revision = "HEAD",
  readWorking = readLines,
  readCommitted = readCommittedLines,
} = {}) {
  const probe = spawnSync("git", ["-C", repositoryRoot, "rev-parse", "--verify", revision], { encoding: "utf8" });
  if (probe.status !== 0) return { available: false, revision, divergent: [] };

  // BOTH sides are injected, and the working side is read through the SAME cache for both passes.
  // The first version let the working pass use the default disk reader and the revision pass read
  // fresh, and it reported five divergences on a tree where nothing diverged: other lanes were
  // editing files BETWEEN the two passes. A comparison whose two halves are taken at different
  // instants is measuring the clock.
  const onDisk = checkCitations({ repositoryRoot, docDirectory, window, isTracked: null, readSource: readWorking });
  const atRevision = checkCitations({
    repositoryRoot,
    docDirectory,
    window,
    isTracked: null,
    readSource: (root, relative) => readCommitted(root, relative, revision),
  });
  const failingOnDisk = new Set(onDisk.findings.map((finding) => `${finding.page} ${finding.pageLine} ${finding.citation}`));
  const divergent = atRevision.findings.filter(
    (finding) => !failingOnDisk.has(`${finding.page} ${finding.pageLine} ${finding.citation}`),
  );
  return { available: true, revision, divergent, onDisk: onDisk.findings.length, atRevision: atRevision.findings.length };
}

/**
 * Rewrite the citations whose correct line is unarguable. Everything else is left alone and
 * reported: a tool that guesses at the ambiguous ones converts a visible staleness into an
 * invisible falsehood, which is the failure this whole exercise exists to prevent.
 */
export function fixCitations({ repositoryRoot = REPOSITORY_ROOT, docDirectory = DOC_DIRECTORY, window = ANCHOR_WINDOW } = {}) {
  const { findings } = checkCitations({ repositoryRoot, docDirectory, window });
  const applied = [];
  const declined = [];
  const byPage = new Map();
  for (const finding of findings) {
    if (!finding.target) { declined.push(finding); continue; }
    if (UNWRITABLE_PAGES.has(finding.page)) { declined.push(finding); continue; }
    if (!byPage.has(finding.page)) byPage.set(finding.page, []);
    byPage.get(finding.page).push(finding);
  }
  for (const [page, pageFindings] of byPage) {
    const absolute = join(docDirectory, page);
    const lines = readFileSync(absolute, "utf8").split("\n");
    const citations = collectPageCitations(lines.join("\n"), { repositoryRoot });
    // Right to left within a line so an earlier rewrite cannot move a later span.
    const ordered = [...pageFindings].sort((a, b) => b.pageLine - a.pageLine);
    for (const finding of ordered) {
      const citation = citations.find((item) => item.pageLine === finding.pageLine && item.text === finding.citation);
      if (!citation) { declined.push(finding); continue; }
      const width = citation.end - citation.start;
      const replacement = width === 0
        ? `${finding.target.line}`
        : `${finding.target.line}-${finding.target.line + width}`;
      const updated = citation.text.replace(/:\d+(-\d+)?$/, `:${replacement}`);
      const line = lines[citation.pageLine - 1];
      const before = line.slice(0, citation.spanStart);
      const body = citation.spanBody.replace(citation.text, updated);
      lines[citation.pageLine - 1] = `${before}\`${body}\`${line.slice(citation.spanEnd)}`;
      applied.push({ ...finding, from: citation.text, to: updated, basis: finding.target.basis });
    }
    writeFileSync(absolute, lines.join("\n"));
  }
  return { applied, declined };
}

export function formatFindings(result) {
  const lines = [];
  for (const finding of result.findings) {
    lines.push(`${finding.page}:${finding.pageLine}  ${finding.isLink ? `-> ${finding.citation}` : finding.citation}  [${finding.code}]`);
    lines.push(`    ${finding.reason}`);
    for (const suggestion of finding.suggestions) lines.push(`    -> ${suggestion}`);
  }
  for (const waiver of result.staleWaivers) {
    lines.push(`WAIVER NO LONGER NEEDED  ${waiver.page}  ${waiver.citation}`);
    lines.push(`    the citation it excuses now passes; delete the waiver (owner: ${waiver.owner})`);
  }
  return lines.join("\n");
}

function summarize(result) {
  const { stats } = result;
  const untracked = result.findings.filter((finding) => finding.code === "untracked-file" || finding.code === "untracked-link").length;
  return (
    `docs/memory citations: ${stats.citations} parsed across ${stats.pages} pages — ` +
    `${stats.verified} verified (${stats.anchored} anchored, ${stats.unanchored} range-only), ` +
    `${stats.external} external, ${stats.skipped} unparseable, ${stats.suppressed} suppressed as examples, ` +
    `${result.waived.length} waived, ${result.findings.length} stale.\n` +
    `docs/memory links: ${stats.links} into this repository (${stats.linksExternal} external) — ` +
    `${stats.linksVerified} resolve to a tracked path.\n` +
    `clone check: ${result.trackingAvailable ? `git answered; ${untracked} citation(s)/link(s) point at untracked paths` : "NOT RUN — git could not list tracked files"}.`
  );
}

function runCli(argv) {
  const windowFlag = argv.find((arg) => arg.startsWith("--window="));
  const window = windowFlag ? Number(windowFlag.split("=")[1]) : ANCHOR_WINDOW;
  if (argv.includes("--fix")) {
    const { applied, declined } = fixCitations({ window });
    for (const fix of applied) console.log(`FIXED ${fix.page}:${fix.pageLine}  ${fix.from} -> ${fix.to}  (${fix.basis})`);
    for (const skip of declined) console.log(`LEFT  ${skip.page}:${skip.pageLine}  ${skip.citation}  ${skip.reason}`);
    console.log(`\n${applied.length} rewritten, ${declined.length} left for a human.`);
    return;
  }
  // `--no-clone-check` is a flag and not a fallback, for the reason the parity gate learned the hard
  // way: a check that silently downgrades when it cannot run reports the SAME exit code as one that
  // ran and passed, and the most convenient invocation becomes the most flattering one. Asking for
  // it prints that the half did not run; not asking makes an unanswerable question a failure.
  const skipTracking = argv.includes("--no-clone-check");
  const result = checkCitations({ window, ...(skipTracking ? { isTracked: null } : {}) });
  const divergence = skipTracking ? { available: false, divergent: [] } : divergentFromClone({ window });
  if (argv.includes("--json")) {
    console.log(JSON.stringify({ ...result, divergence }, null, 2));
  } else {
    if (result.findings.length > 0 || result.staleWaivers.length > 0) console.log(`${formatFindings(result)}\n`);
    for (const finding of divergence.divergent) {
      console.log(`${finding.page}:${finding.pageLine}  ${finding.citation}  [true-here-only]`);
      console.log(`    verifies against your working tree but NOT at ${divergence.revision}: ${finding.reason}`);
      console.log("    the cited file has uncommitted edits; a reader gets the committed version. Commit it.");
    }
    if (divergence.divergent.length > 0) console.log("");
    console.log(summarize(result));
    console.log(
      divergence.available
        ? `content check: ${divergence.onDisk} stale against this working tree, ${divergence.atRevision} against ` +
          `${divergence.revision} — ${divergence.divergent.length} citation(s) are true HERE ONLY.`
        : "content check: NOT RUN — git could not resolve the revision to compare against.",
    );
    if (skipTracking) console.log("clone check: SKIPPED (--no-clone-check) — this run does not gate what a clone contains.");
  }
  process.exitCode =
    result.ok && divergence.divergent.length === 0 && (result.trackingAvailable || skipTracking) ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCli(process.argv.slice(2));
