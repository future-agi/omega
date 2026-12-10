import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * The gate that keeps `docs/memory/`'s central promise true.
 *
 * That directory states, in its own README, that every claim is either traceable to `file:line` or
 * is a command with its real output reproduced in the page. Nothing enforced it, and on 2026-07-29
 * a first run found **62 stale citations** in an eleven-page set that was one day old — including
 * `memoryAdmissionVerdict` cited 648 lines from where it lives. A line number decays without the
 * page being touched, so only a machine catches it.
 *
 * This file is the CI half of `docs/memory/scripts/check-citations.mjs`. The first two blocks pin
 * the grammar against synthetic pages, because a parser bug shows up as *silence* — citations that
 * stop being extracted stop being checked, and the summary still says everything passed. The last
 * block runs the real check over the real directory: a future refactor that moves a cited symbol
 * fails here, in the same PR that moved it.
 */
const checker = await import("../../../docs/memory/scripts/check-citations.mjs");
const scanner = await import("../../../docs/memory/scripts/citation-scan.mjs");

const parse = (markdown: string) =>
  scanner.collectPageCitations(markdown, { repositoryRoot: checker.REPOSITORY_ROOT });

const linksIn = (markdown: string) =>
  scanner.collectPageLinks(markdown, {
    pageDirectory: checker.DOC_DIRECTORY,
    repositoryRoot: checker.REPOSITORY_ROOT,
  });

describe("docs/memory citation grammar", () => {
  it("reads the shapes the pages actually use", () => {
    const cites = parse(
      "`MemoryRecord` (`packages/core/src/types.ts:449`) and a range `types.ts:575-581`.\n",
    );
    expect(cites.map((c) => [c.citedPath, c.start, c.end])).toEqual([
      ["packages/core/src/types.ts", 449, 449],
      ["types.ts", 575, 581],
    ]);
  });

  it("inherits a bare `:NNN` from the last file NAMED, not the last file cited", () => {
    // 01-model.md §1.9 names `memory-operational-lessons.ts` with no line and then cites four
    // lines of it as `:44`, `:54-57`. Inheriting from the last *citation* pointed all four at
    // whatever file the previous section happened to end on.
    const cites = parse(
      "See `packages/memory/src/memory-promotion-queue.ts:81`.\n\n" +
        "`packages/memory/src/memory-operational-lessons.ts` makes it structural:\n" +
        "- scope `agent` (`:44`);\n",
    );
    expect(cites.at(-1)?.citedPath).toBe("packages/memory/src/memory-operational-lessons.ts");
  });

  it("does not let a test file named as corroboration capture the referent", () => {
    // 11-extending.md opens each section with the subject file AND the tests that cover it, then
    // annotates a fenced interface with bare `// :166`. Twenty correct citations were reported
    // stale when the test file won the inheritance.
    const cites = parse(
      "**Level: PUBLISHED.** `packages/memory/src/embedding.ts:38`. Tests:\n" +
        "`packages/memory/src/memory-embedding-default.test.ts` (9).\n\n" +
        "```ts\n" +
        "  embedMany?(texts): Promise<readonly MemoryEmbedding[]>; // :53\n" +
        "```\n",
    );
    expect(cites.at(-1)?.citedPath).toBe("packages/memory/src/embedding.ts");
    expect(cites.at(-1)?.start).toBe(53);
  });

  it("reads citations inside fenced call-path diagrams, where the set puts its architecture", () => {
    const cites = parse(
      "```\n" +
        "  → assertPersistableMemoryRecord                memory.ts:7573\n" +
        "  → flush()                                      memory.ts:2243\n" +
        "```\n",
    );
    expect(cites).toHaveLength(2);
    expect(cites[0]?.inFence).toBe(true);
    expect(cites[0]?.anchors.strong).toEqual(["assertPersistableMemoryRecord"]);
  });

  it("ignores things shaped like a citation but written as prose or output", () => {
    const cites = parse("Finished at `10:30` after `0.5568` on a 4:3 grid.\n");
    expect(cites).toHaveLength(0);
  });
});

describe("docs/memory citation anchoring", () => {
  const cited = "packages/core/src/types.ts";

  it("does not borrow an anchor across a markdown table cell", () => {
    // `| `memory.ts:8275` | a fourth `combineWith…` statement |` — the symbol is a different claim
    // in a different cell, and anchoring on it fails a citation that is correct.
    const cites = parse(`| \`${cited}:449\` | see \`searchMemoryRecords\` |\n`);
    expect(cites[0]?.anchors.strong).toEqual([]);
  });

  it("does not reach past a non-symbol span for an anchor", () => {
    const cites = parse("which `ordinal` alone would not. `channel: \"x\"` (`" + cited + ":449`)\n");
    expect(cites[0]?.anchors.strong).toEqual([]);
  });

  it("takes both halves of a member reference, because the member is the specific half", () => {
    const cites = parse("`InMemoryMemoryStore.search` (`packages/memory/src/stores/memory.ts:1490`)\n");
    expect(cites[0]?.anchors.strong).toEqual(["InMemoryMemoryStore", "search"]);
  });
});

/**
 * The half that asks what a CLONE contains, rather than what this disk contains.
 *
 * On 2026-08-02 the memory-eval program published seven reports and SIX were untracked. Tracked
 * pages linked to them; `existsSync` was true on the machine that wrote them; this gate said "715
 * parsed, 0 stale". Every assertion below is driven with an INJECTED tracking predicate, because a
 * gate whose newest question can only be exercised against the repository it guards is a gate nobody
 * can prove bites — and the two probes that mattered most in this programme both earned trust by
 * being made to go red on demand.
 */
describe("docs/memory citations against what a clone would contain", () => {
  const cited = "packages/memory/src/stores/memory.ts:1";

  it("fails a citation whose file is on this disk but not in the repository", () => {
    const [citation] = parse(`\`${cited}\`\n`);
    const outcome = checker.verifyCitation(citation, {
      repositoryRoot: checker.REPOSITORY_ROOT,
      window: checker.ANCHOR_WINDOW,
      isTracked: () => false,
    });
    expect(outcome.severity).toBe("error");
    expect(outcome.code).toBe("untracked-file");
    expect(outcome.reason).toContain("a clone of this repository would not contain it");
  });

  it("passes the same citation once git tracks the file — the only difference is the predicate", () => {
    const [citation] = parse(`\`${cited}\`\n`);
    const outcome = checker.verifyCitation(citation, {
      repositoryRoot: checker.REPOSITORY_ROOT,
      window: checker.ANCHOR_WINDOW,
      isTracked: () => true,
    });
    expect(outcome.severity).toBe("ok");
  });

  it("reads markdown links, which is how all six untracked reports were reached", () => {
    const links = linksIn("see [the verdict](../programs/memory-eval/VERDICT.md) and [a page](#anchor)\n");
    expect(links.map((link: { resolved: { kind: string; relative?: string } }) => link.resolved.relative ?? link.resolved.kind)).toEqual([
      "docs/programs/memory-eval/VERDICT.md",
      "external",
    ]);
  });

  it("fails a link to an untracked page and to a missing one, and passes a tracked one", () => {
    const [link] = linksIn("[report](../programs/memory-representation/README.md)\n");
    expect(checker.verifyLink(link, { isTracked: () => false }).code).toBe("untracked-link");
    expect(checker.verifyLink(link, { isTracked: () => true }).severity).toBe("ok");
    const [gone] = linksIn("[report](../programs/memory-representation/NO-SUCH-PAGE.md)\n");
    expect(checker.verifyLink(gone, { isTracked: () => true }).code).toBe("missing-link");
  });

  it("does not treat a link inside a fence as a promise — a fence is a transcript", () => {
    expect(linksIn("```\n[report](../programs/memory-representation/NO-SUCH-PAGE.md)\n```\n")).toEqual([]);
  });

  it("counts a directory as tracked when git tracks anything under it", () => {
    const isTracked = scanner.createTrackedPredicate(checker.REPOSITORY_ROOT);
    expect(isTracked).not.toBeNull();
    expect(isTracked?.("docs/programs/memory-representation")).toBe(true);
    expect(isTracked?.("docs/programs/memory-representation/there-is-no-such-file.md")).toBe(false);
  });

  /**
   * The failure mode this whole block guards against is not a wrong answer, it is NO answer reported
   * as a pass. `isTracked: null` is what an unanswerable question looks like, and it must not be
   * indistinguishable from a clean run.
   */
  it("records an unanswerable tracking question as unanswered, not as passed", () => {
    const result = checker.checkCitations({ isTracked: null });
    expect(result.trackingAvailable).toBe(false);
  });
});

/**
 * TRACKING IS BINARY AND CANNOT SEE CONTENT.
 *
 * `untracked-file` closed "would a clone contain this path". It cannot close "would a clone contain
 * this LINE": a tracked file with uncommitted edits is tracked, so every question above passes, and
 * the anchor is then checked against a version only the author has. That is not hypothetical —
 * `14-doc-integrity.md` was updated against an uncommitted `memory.ts` and seven citations shipped
 * correct here and wrong for everyone else.
 *
 * Measured 2026-08-03: this checkout reported 15 stale, the same commit in an isolated tree
 * reported 100. The source is injected here for the same reason `isTracked` is — a check that can
 * only be exercised by the state the repository happens to be in is a check nobody can prove bites.
 */
describe("docs/memory citations against what a clone would CONTAIN, not merely list", () => {
  const cited = "packages/memory/src/stores/memory.ts:1";
  const base = { repositoryRoot: checker.REPOSITORY_ROOT, window: checker.ANCHOR_WINDOW, isTracked: () => true };

  it("fails a citation that anchors on this disk but not in the committed file", () => {
    // An anchored citation: the symbol in backticks is what must sit on the cited line.
    const [citation] = parse(`\`scoreHybridMemoryRecord\` (\`${cited}\`)\n`);

    // Same citation, same predicate, same window — only the bytes differ. The working copy has the
    // symbol on line 1; the committed blob has it seven lines down, which is the ordinary result of
    // an edit above it that the author has not pushed.
    const working = checker.verifyCitation(citation, {
      ...base,
      readSource: () => ["export function scoreHybridMemoryRecord() {", "  return 0;", "}"],
    });
    expect(working.severity).toBe("ok");

    const committed = checker.verifyCitation(citation, {
      ...base,
      readSource: () => [
        "const unrelated = 1;", "", "", "", "", "",
        "export function scoreHybridMemoryRecord() {",
        "  return 0;",
        "}",
      ],
    });
    expect(committed.severity).toBe("error");
    expect(committed.code).toBe("anchor-missing");
  });

  it("says nothing about a file that is absent at the compared revision — that is untracked's job", () => {
    const [citation] = parse(`\`${cited}\`\n`);
    const outcome = checker.verifyCitation(citation, { ...base, readSource: () => null });
    expect(outcome.severity).toBe("skipped");
  });

  /**
   * The discipline that keeps this usable: a modified file is NOT a finding. Only a citation that
   * passes on disk and fails at the revision is, because only that pair means "true here only". A
   * check that went red on every work-in-progress edit would be red permanently, and a permanently
   * red check is a deleted one.
   */
  it("reports divergence only, never mere dirtiness", () => {
    // A ONE-PAGE synthetic doc directory rather than the real 15-page set. The first version scanned
    // all 767 citations four times and passed alone in 4s but TIMED OUT at 5s under full-suite load
    // — a test that only passes on an idle machine is a flaky test, and a flaky test in a gate is
    // worse than no gate. The property under test needs one citation, not seven hundred.
    const directory = mkdtempSync(join(tmpdir(), "omega-divergence-"));
    try {
      writeFileSync(
        join(directory, "page.md"),
        "`scoreHybridMemoryRecord` (`packages/memory/src/stores/memory.ts:1`)\n",
      );
      const at = { repositoryRoot: checker.REPOSITORY_ROOT, docDirectory: directory };
      const anchored = ["export function scoreHybridMemoryRecord() {", "  return 0;", "}"];

      // IDENTITY. When the compared revision has byte-identical content there is nothing true here
      // only. This is why an ISOLATED TREE — where the working copy IS the commit — is unaffected:
      // the caller measurements are taken from sees exactly what it saw before, and only the
      // convenient caller stops being flattered.
      const identical = checker.divergentFromClone({
        ...at,
        readWorking: () => anchored,
        readCommitted: () => anchored,
      });
      expect(identical.available).toBe(true);
      expect(identical.divergent).toEqual([]);
      expect(identical.atRevision).toBe(identical.onDisk);

      // And it is not vacuous: when the committed file no longer anchors, the citation that passes
      // here is reported, and it is reported ONLY because it passes here.
      const shredded = checker.divergentFromClone({
        ...at,
        readWorking: () => anchored,
        readCommitted: () => ["something else", "", "", "", "", "", "scoreHybridMemoryRecord"],
      });
      expect(shredded.onDisk).toBe(0);
      expect(shredded.divergent.length).toBe(1);
      expect(shredded.divergent[0].code).toBe("anchor-missing");

      // Dirtiness alone is NOT a finding: a citation already failing on disk is ordinary staleness,
      // reported by `checkCitations`, and must not be double-counted here.
      const brokenBothWays = checker.divergentFromClone({
        ...at,
        readWorking: () => ["nothing"],
        readCommitted: () => ["nothing"],
      });
      expect(brokenBothWays.divergent).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("reports NOT RUN when the revision cannot be resolved, rather than passing", () => {
    const result = checker.divergentFromClone({ revision: "no-such-revision-exists-here" });
    expect(result.available).toBe(false);
    expect(result.divergent).toEqual([]);
  });
});

describe("docs/memory citation integrity", () => {
  const result = checker.checkCitations();

  it("checks a non-trivial number of citations — a silent parser is the failure mode", () => {
    expect(result.stats.citations).toBeGreaterThan(300);
    expect(result.stats.anchored).toBeGreaterThan(120);
  });

  it("checks a non-trivial number of links, and could actually ask git", () => {
    // Same argument as the line above it, for the half that was missing entirely: if the link
    // scanner stops matching, every link becomes correct and the summary still reads clean.
    expect(result.stats.links).toBeGreaterThan(100);
    expect(result.trackingAvailable).toBe(true);
  });

  it("cites and links only paths a clone would contain", () => {
    const untracked = result.findings.filter(
      (finding: { code: string }) => finding.code === "untracked-file" || finding.code === "untracked-link",
    );
    const report = untracked
      .map((finding: { page: string; pageLine: number; citation: string; resolvedPath: string | null }) =>
        `\n  ${finding.page}:${finding.pageLine}  ${finding.citation}  ->  ${finding.resolvedPath}`)
      .join("");
    expect(
      untracked,
      `docs/memory points at ${untracked.length} path(s) that exist here and are not tracked. A reader` +
        ` who clones gets a page of links to nothing — the same defect as publishing a measurement from` +
        ` an uncommitted tree. COMMIT THE FILE; a waiver is not the fix.${report}\n`,
    ).toEqual([]);
  });

  it("has no stale citation in docs/memory", () => {
    const report = result.findings
      .map((f: { page: string; pageLine: number; citation: string; reason: string }) =>
        `\n  ${f.page}:${f.pageLine}  ${f.citation}\n    ${f.reason}`)
      .join("");
    expect(
      result.findings,
      `Stale file:line citations in docs/memory. Run \`node docs/memory/scripts/check-citations.mjs\`` +
        ` to reproduce, and \`--fix\` to rewrite the unambiguous ones (read the diff — it cannot know` +
        ` which line the PROSE meant).${report}\n`,
    ).toEqual([]);
  });

  it("carries no waiver that has outlived its cause", () => {
    // A waiver excuses a citation this repository cannot verify. When the citation stops failing,
    // the waiver is the stale thing, and an unexamined waiver list is how a gate stops being one.
    expect(result.staleWaivers).toEqual([]);
  });
});
