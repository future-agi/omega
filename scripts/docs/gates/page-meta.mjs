/**
 * @module gates/page-meta
 *
 * Every page declares what it is, and has the shape its type promises (spec 3, 4.4, P3, P8, P10,
 * owner amendment A1.5, CR5.9).
 *
 *   meta-missing            a site page has no line-2 `<!-- page: type=... status=... -->`. Exempt:
 *                           `contributing/*` (CONTRIBUTING, the ADRs, the site README; CR5.9) and
 *                           files that are not site pages (the repo README).
 *   meta-invalid            the metadata is not on line 2, has an unknown key or a bad value, or
 *                           lacks `type=` or `status=` (always a violation, stubs included).
 *   section-missing         a heading the type's template requires (by text, section 3) is absent.
 *   section-order           required headings are out of template order.
 *   over-budget             prose words over the type's budget (3.x). Not counted: fences, tables,
 *                           comments, `<details>` Source blocks, generated `<!-- fields -->` and
 *                           `<!-- gallery -->` regions, `## Options` / `## Configuration` (A1.5).
 *                           `*-options` pages and reference and meta pages have no budget.
 *   entry-over-budget       a troubleshooting entry (an H2) over 150 words.
 *   options-over-budget     an Options section over 4,000 words: split it into `<page>-options` (A1.5).
 *   limits-callout          a core-component or integration page's `## Limits` section does not hold
 *                           exactly one `> [!WARNING]` callout titled **Limits**.
 *   backed-by-missing       a how-to has no `backed-by=`.
 *   backed-by-not-found     `backed-by=` names a path that does not exist.
 *   backed-by-untested      `backed-by=` names something no CI runner executes (_coverage.mjs).
 *   evidence-missing        an integration page has no `evidence=` (its badge, 4.2).
 *   evidence-none-has-code  an `evidence=none` page shows a js/ts fence (3.6: no tested example, no code).
 *   evidence-chip-invalid   an `<!-- evidence: x -->` chip names no evidence class (CR3).
 *   prompt-missing          a migration page has no `<!-- prompt: ... -->` (3.9).
 *   diagram-missing         a concept page has no mermaid diagram (3.10).
 *   fence-in-blockquote     a code fence inside `>`: no gate can see it (4.4 rule 4). Every page.
 *   hosted-callout          a callout that mentions the hosted product outside concepts/open-core and
 *                           deploy/managed-offering (P8). Every page.
 *
 * On `status=stub` pages every finding except meta-invalid is a warning (CR5.7).
 */

import { EVIDENCE_CLASSES, blockquoteFences, budgetWords, normalizeHeading, sections } from "./_page.mjs";

const OPTIONS_HEADING = /^(?:options|configuration)$/;

/** Required H2 headings per page type, in template order (string: exact after normalising). */
export const REQUIRED_SECTIONS = {
  "core-component": ["Smallest working example", OPTIONS_HEADING, "How it behaves under failure", "Limits", "Related", "Next steps"],
  "how-to": ["Before you start", "Steps", "Check that it works", "If something goes wrong", "Related"],
  tutorial: ["What you'll build", "Before you start", /^\d+\.\s/, "Run it on a real model", "What you learned", "Next steps"],
  recipe: ["Run it", "How it works", "Try this", /^next(?: steps)?$/],
  integration: ["At a glance", "Set up", "Minimal example", OPTIONS_HEADING, "Limits", "Related"],
  migration: ["Concept map", "Port a working agent", "What has no equivalent", "Checklist"],
  concept: ["Why it exists", "How it works", "Where you meet it", "Terms", "Next steps"]
};

/** Prose word budgets per page type (spec 3.x); troubleshooting is per entry. */
export const BUDGETS = {
  landing: 400,
  concept: 1200,
  "core-component": 2500,
  "how-to": 800,
  tutorial: 3500,
  recipe: 1800,
  integration: 1200,
  migration: 2500
};
export const TROUBLESHOOTING_ENTRY_BUDGET = 150;
export const OPTIONS_SECTION_LIMIT = 4000;
export const HOSTED_CALLOUT_PAGES = new Set(["concepts/open-core", "deploy/managed-offering"]);

const matches = (required, text) => (typeof required === "string" ? normalizeHeading(text) === normalizeHeading(required) : required.test(normalizeHeading(text)));
const label = (required) => (typeof required === "string" ? required : required === OPTIONS_HEADING ? "Options (or Configuration)" : required.source);

function checkSections(page, type, report) {
  const required = REQUIRED_SECTIONS[type];
  if (!required) return;
  const found = sections(page).map((section) => section.heading);
  let after = -1;
  for (const want of required) {
    const next = found.findIndex((heading, position) => position > after && matches(want, heading.text));
    if (next !== -1) {
      after = next;
      continue;
    }
    const earlier = found.find((heading) => matches(want, heading.text));
    if (earlier) report(earlier.index, "section-order", `\`## ${earlier.text}\` is out of order: the ${type} template puts it after the sections before it (spec 3)`, `order:${label(want)}`);
    else report(0, "section-missing", `the ${type} template requires a \`## ${label(want)}\` section (spec 3)`, `section:${label(want)}`);
  }
}

function checkBudget(page, type, report) {
  const all = sections(page);
  for (const section of all.filter((candidate) => OPTIONS_HEADING.test(normalizeHeading(candidate.heading.text)))) {
    const words = budgetWords(page, { range: [section.start, section.end] });
    if (words > OPTIONS_SECTION_LIMIT) {
      report(section.start, "options-over-budget", `the \`## ${section.heading.text}\` section has ${words} words (limit ${OPTIONS_SECTION_LIMIT}); split it into \`${page.slug ?? page.file}-options\` and link to it (A1.5)`, "options-over-budget");
    }
  }
  if (type === "troubleshooting") {
    for (const section of all) {
      const words = budgetWords(page, { range: [section.start, section.end] });
      if (words > TROUBLESHOOTING_ENTRY_BUDGET) {
        report(section.start, "entry-over-budget", `entry \`## ${section.heading.text}\` has ${words} words (budget ${TROUBLESHOOTING_ENTRY_BUDGET} per entry, spec 3.8)`, `entry:${section.heading.text}`);
      }
    }
    return;
  }
  const budget = BUDGETS[type];
  if (!budget || (page.slug ?? "").endsWith("-options")) return;
  const words = budgetWords(page, { skip: (heading) => OPTIONS_HEADING.test(normalizeHeading(heading)) });
  if (words > budget) report(0, "over-budget", `${words} words of prose; a ${type} page's budget is ${budget} (spec 3). Split it along its sections`, "over-budget");
}

function checkLimitsCallout(page, type, report) {
  if (type !== "core-component" && type !== "integration") return;
  const limits = sections(page).find((section) => normalizeHeading(section.heading.text) === "limits");
  if (!limits) return;
  const lines = page.lines.slice(limits.start, limits.end);
  const warnings = lines.map((line, offset) => ({ line, offset })).filter(({ line }) => /^\s{0,3}>\s*\[!WARNING\]/.test(line));
  const titled = warnings.filter(({ line, offset }) => /\*\*Limits\.?\*\*/.test(line) || /^\s{0,3}>\s*\*\*Limits\.?\*\*/.test(lines[offset + 1] ?? ""));
  if (warnings.length !== 1 || titled.length !== 1) {
    report(limits.start, "limits-callout", `the Limits section holds ${warnings.length} \`> [!WARNING]\` callout(s)${warnings.length === 1 ? " without the **Limits.** title" : ""}; it needs exactly one, titled **Limits.** (spec 3.3, 5.2)`, "limits-callout");
  }
}

function checkBackedBy(context, page, type, report) {
  const backedBy = page.meta.values["backed-by"];
  if (!backedBy) {
    if (type === "how-to") report(page.meta.line, "backed-by-missing", "a how-to names its backing recipe or snippet: add `backed-by=examples/cookbook/<nn-slug>` or `backed-by=examples/docs/how-to/<file>` (spec 3.4)", "backed-by-missing");
    return;
  }
  const clean = backedBy.replace(/\/+$/, "");
  if (!context.exists(clean)) report(page.meta.line, "backed-by-not-found", `backed-by=${backedBy} does not exist`, `not-found:${clean}`);
  else if (!context.coverage().coversPath(clean)) report(page.meta.line, "backed-by-untested", `backed-by=${backedBy}: no CI runner executes it (${context.coverage().summary})`, `untested:${clean}`);
}

function checkEvidence(page, type, report) {
  const evidence = page.meta.values.evidence;
  if (type === "integration" && !evidence) report(page.meta.line, "evidence-missing", `an integration page carries its evidence badge: add \`evidence=<${EVIDENCE_CLASSES.join("|")}>\` (spec 4.2)`, "evidence-missing");
  if (evidence !== "none") return;
  for (const fence of page.scan.fences) {
    if (/^(?:js|mjs|cjs|ts|tsx|mts|javascript|typescript|jsx)$/.test(fence.lang)) {
      report(fence.open, "evidence-none-has-code", `evidence=none: a page with no tested example shows no code (spec 3.6); link to the source instead`, `code:${fence.lang}`);
    }
  }
}

function checkEveryPage(page, report) {
  for (const index of blockquoteFences(page)) {
    report(index, "fence-in-blockquote", "a code fence inside a blockquote: the include and citation gates cannot see it (spec 4.4 rule 4); move the code out of the callout", `fence:${page.lines[index].trim()}`);
  }
  if (!HOSTED_CALLOUT_PAGES.has(page.slug)) {
    page.lines.forEach((line, index) => {
      if (page.scan.inFence[index] || !/^\s{0,3}>\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/.test(line)) return;
      let end = index;
      while (end + 1 < page.lines.length && /^\s{0,3}>/.test(page.lines[end + 1])) end += 1;
      if (page.lines.slice(index, end + 1).some((text) => /hosted Future AGI product/.test(text))) {
        report(index, "hosted-callout", "a callout about the hosted product: \"Needs a hosted server\" is a pill on the names that need it, and callouts about the hosted product belong only on concepts/open-core and deploy/managed-offering (spec P8)", "hosted-callout");
      }
    });
  }
  page.lines.forEach((line, index) => {
    const chip = /^\s*<!--\s*evidence:\s*(\S*)\s*-->\s*$/.exec(line);
    if (chip && !EVIDENCE_CLASSES.includes(chip[1])) report(index, "evidence-chip-invalid", `\`<!-- evidence: ${chip[1]} -->\` names no evidence class (${EVIDENCE_CLASSES.join(", ")})`, `chip:${chip[1]}`);
  });
}

export const gate = {
  name: "page-meta",
  description: "line-2 page metadata, template sections, word budgets, badges and callout rules",
  check(context, report) {
    for (const page of context.pages) {
      const say = (index, code, message, key, always = false) => report(page.file, index, code, message, { key, severity: page.stub && !always ? "warning" : undefined });
      checkEveryPage(page, say);
      if (!page.meta) {
        const exempt = page.slug === null || page.slug.startsWith("contributing/");
        if (!exempt) say(0, "meta-missing", "no page metadata: line 2 must be `<!-- page: type=<type> status=<ready|stub> ... -->` (spec 3.1)", "meta-missing");
        continue;
      }
      for (const problem of page.meta.problems) say(page.meta.line, "meta-invalid", `page metadata: ${problem}`, problem.replace(/\bline \d+/g, "line #"), true);
      const type = page.meta.values.type;
      if (!type) continue;
      checkSections(page, type, say);
      checkBudget(page, type, say);
      checkLimitsCallout(page, type, say);
      checkBackedBy(context, page, type, say);
      checkEvidence(page, type, say);
      if (type === "migration" && !page.lines.some((line) => /^\s*<!--\s*prompt:/.test(line))) {
        say(0, "prompt-missing", "a migration page opens with a copyable prompt: `<!-- prompt: Migrate this project from <framework> to Omega -->` and a `text` fence (spec 3.9)", "prompt-missing");
      }
      if (type === "concept" && !page.scan.fences.some((fence) => fence.lang === "mermaid")) {
        say(0, "diagram-missing", "a concept page has a diagram: a ```mermaid fence (spec 3.10)", "diagram-missing");
      }
    }
  }
};
