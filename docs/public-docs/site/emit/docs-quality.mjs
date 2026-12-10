/**
 * @module emit/docs-quality
 *
 * `docs-quality.json`: the numbers behind the generated `contributing/docs-quality` page,
 * read from every built page's Markdown source.
 *
 *   byType, byStatus, byTypeAndStatus   pages per line-2 `<!-- page: type=… status=… -->` value
 *                                        ("none" when a page has no metadata yet)
 *   stubs                                pages with status=stub
 *   code                                 fenced blocks: in an include language (the docs gate's
 *                                        list) and included; included from a file a CI runner
 *                                        runs; verified-by; output-of; mermaid; other
 *   citations                            `path:line` citations visible in prose, and inside
 *                                        `<details>` Source blocks (found as the docs gate finds them)
 *   overBudget                           pages whose prose words pass their type's budget
 *   howTosPerRecipe                      how-to pages naming each cookbook recipe in `backed-by=`
 *   redirects                            redirect stubs written (emit/redirect-stubs.mjs)
 *   pages                                all of the above per page, in sidebar order
 *
 * A report, not a gate: the rules it counts by (which runner covers an include, the word
 * budget) follow the docs spec (4.4, 3.x and A1.5) and are the docs gates' to enforce.
 * Keys are sorted and there is no timestamp, so two builds of one tree write one file.
 */

import { readdirSync } from "node:fs";
import path from "node:path";
import { extractCitations } from "./_citations.mjs";
import { detailsLines, headingOf, pageMeta, proseWords, scanSource } from "./_source.mjs";

/** Words of prose per page type (docs spec 3.2–3.10). Troubleshooting pages get TROUBLESHOOTING_ENTRY per H2. */
export const WORD_BUDGETS = {
  landing: 400,
  "core-component": 2500,
  "how-to": 800,
  tutorial: 3500,
  recipe: 1800,
  integration: 1200,
  migration: 2500,
  concept: 1200
};
export const TROUBLESHOOTING_ENTRY = 150;

/** Fence languages the docs gate requires an include on (INCLUDE_LANGUAGES and aliases in scripts/check-public-docs.mjs). */
const INCLUDE_LANGUAGES = new Set(["js", "mjs", "ts", "tsx", "json", "jsonc", "py", "python", "javascript", "typescript", "jsx", "cjs", "mts", "cts"]);

/**
 * The CI runner that executes an included file (docs spec 4.4, `include-tested`), "comparison"
 * for a migration page's `before/` code (shown, never run), or null.
 */
export function runnerFor(file, repoRoot) {
  if (/^examples\/cookbook\/\d{2}-[^/]+\//.test(file)) return "docs:cookbooks";
  if (/^docs\/developer-guide\/examples\/[^/]+\.mjs$/.test(file)) return "check:guide-examples";
  if (/^examples\/docs\/migrate\/[^/]+\/before\//.test(file)) return "comparison";
  if (/^examples\/docs\//.test(file)) {
    try {
      if (readdirSync(path.join(repoRoot, path.posix.dirname(file))).some((name) => name.endsWith(".test.ts"))) return "docs:snippets";
    } catch {
      return null;
    }
  }
  return null;
}

const ratio = (part, whole) => (whole === 0 ? null : Math.round((part / whole) * 10000) / 10000);
const sortKeys = (object) => Object.fromEntries(Object.entries(object).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
const count = (map, key) => {
  map[key] = (map[key] ?? 0) + 1;
};

/** The report entry of one page. */
export function pageQuality(page, repoRoot) {
  const scan = scanSource(page.markdown);
  const meta = pageMeta(scan.lines);
  const text = (value) => (typeof value === "string" && value !== "" ? value : null);
  const type = text(meta.type);
  const prose = (index) => !scan.inFence[index] && !scan.inComment[index];
  const entries = scan.lines.filter((line, index) => prose(index) && headingOf(line)?.depth === 2).length;
  const budget = type === "troubleshooting" ? TROUBLESHOOTING_ENTRY * Math.max(1, entries) : (WORD_BUDGETS[type] ?? null);
  const words = proseWords(scan);

  const code = { fences: 0, codeFences: 0, codeFencesIncluded: 0, included: 0, includedAndTested: 0, includedComparison: 0, verifiedBy: 0, outputOf: 0, diagrams: 0, other: 0 };
  const untested = new Set();
  for (const fence of scan.fences) {
    const kinds = new Set(fence.markers.map((marker) => marker.kind));
    const include = fence.markers.find((marker) => marker.kind === "include" && !marker.malformed);
    code.fences += 1;
    if (INCLUDE_LANGUAGES.has(fence.language)) {
      code.codeFences += 1;
      if (include) code.codeFencesIncluded += 1;
    }
    if (include) {
      code.included += 1;
      const runner = runnerFor(include.path, repoRoot);
      if (runner === "comparison") code.includedComparison += 1;
      else if (runner) code.includedAndTested += 1;
      else untested.add(include.path);
    }
    if (kinds.has("verified-by")) code.verifiedBy += 1;
    if (kinds.has("output-of")) code.outputOf += 1;
    if (fence.language === "mermaid") code.diagrams += 1;
    if (!include && !kinds.has("verified-by") && !kinds.has("output-of") && fence.language !== "mermaid") code.other += 1;
  }

  const details = detailsLines(scan);
  const citations = { visible: 0, inDetails: 0 };
  scan.lines.forEach((line, index) => {
    if (!prose(index)) return;
    const found = extractCitations(line).length;
    if (details[index]) citations.inDetails += found;
    else citations.visible += found;
  });

  return {
    slug: page.slug,
    source: page.sourcePath,
    type,
    status: text(meta.status),
    evidence: text(meta.evidence),
    requires: text(meta.requires),
    backedBy: text(meta["backed-by"]),
    words,
    budget,
    overBudget: budget !== null && words > budget,
    code,
    untestedIncludes: [...untested].sort(),
    citations
  };
}

/** The whole report for one build. */
export function docsQuality({ sequence, repoRoot, config, result }) {
  const pages = sequence.map((page) => pageQuality(page, repoRoot));
  const byType = {};
  const byStatus = {};
  const byTypeAndStatus = {};
  const code = { fences: 0, codeFences: 0, codeFencesIncluded: 0, included: 0, includedAndTested: 0, includedComparison: 0, verifiedBy: 0, outputOf: 0, diagrams: 0, other: 0 };
  const citations = { visible: 0, visibleOutsideReference: 0, inDetails: 0 };
  for (const page of pages) {
    const type = page.type ?? "none";
    const status = page.status ?? "none";
    count(byType, type);
    count(byStatus, status);
    count((byTypeAndStatus[type] ??= {}), status);
    for (const key of Object.keys(code)) code[key] += page.code[key];
    citations.visible += page.citations.visible;
    citations.inDetails += page.citations.inDetails;
    if (page.type !== "reference") citations.visibleOutsideReference += page.citations.visible;
  }

  const howTosPerRecipe = {};
  for (const page of sequence) {
    const recipe = /^(examples\/cookbook\/\d{2}-[^/]+)\/README\.md$/.exec(page.sourcePath);
    if (recipe) howTosPerRecipe[recipe[1]] = [];
  }
  for (const page of pages) {
    if (page.type !== "how-to" || !page.backedBy) continue;
    const recipe = /^(examples\/cookbook\/\d{2}-[^/]+)(?:\/|$)/.exec(page.backedBy)?.[1];
    if (recipe && howTosPerRecipe[recipe]) howTosPerRecipe[recipe].push(page.slug);
  }

  return {
    version: 1,
    repoRef: config.repoRef,
    totals: {
      pages: pages.length,
      stubs: pages.filter((page) => page.status === "stub").length,
      overBudget: pages.filter((page) => page.overBudget).length,
      redirects: result.redirects ?? 0
    },
    byType: sortKeys(byType),
    byStatus: sortKeys(byStatus),
    byTypeAndStatus: sortKeys(Object.fromEntries(Object.entries(byTypeAndStatus).map(([type, statuses]) => [type, sortKeys(statuses)]))),
    code: {
      ...code,
      includedShare: ratio(code.codeFencesIncluded, code.codeFences),
      testedShare: ratio(code.includedAndTested, code.included - code.includedComparison)
    },
    citations,
    stubs: pages.filter((page) => page.status === "stub").map((page) => page.slug),
    overBudget: pages.filter((page) => page.overBudget).map(({ slug, type, words, budget }) => ({ slug, type, words, budget })),
    howTosPerRecipe: sortKeys(howTosPerRecipe),
    agentOutputs: result.agentOutputs ?? null, // sizes and caps of the agent outputs (emit/_agent.mjs `record`)
    pages
  };
}

export const emitter = {
  name: "docs-quality",
  order: 80,
  async emit(site) {
    await site.writeFile("docs-quality.json", `${JSON.stringify(docsQuality(site), null, 2)}\n`);
  }
};
