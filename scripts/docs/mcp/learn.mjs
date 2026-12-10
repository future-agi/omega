/**
 * @module docs-mcp/learn
 *
 * The learning path served one step at a time (`learning_step` and the `omega-learning-path`
 * prompt), so a coding agent can teach Omega inside the reader's editor: the lesson, the command
 * to run, and the output that command prints when it works.
 *
 * The path is read from the first of these pages that the site has and that holds a step:
 *   `get-started/learning-path`, `get-started/quickstart`, `quickstart`.
 * A step is a section of that page (an H2, or an H3 inside a `<!-- steps -->` block) that shows a
 * command CI runs: its first `<!-- output-of: <command> -->` block gives the command and the
 * expected output, and its first `<!-- verified-by: <test> -->` names the test that proves it.
 * The markers are HTML comments, which the Markdown twin drops, so they are read from the page's
 * source; the lesson text is read from the twin.
 *
 * Progress is a small JSON file, `<repo>/.omega/learn-progress.json` by default (gitignored):
 * `{ page, steps: { "<n>": { served, completed? } } }`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sectionRange, slugger, ToolError, twinHeadings } from "./catalog.mjs";

export const PATH_PAGES = ["get-started/learning-path", "get-started/quickstart", "quickstart"];
const LESSON_LINES = 120;

/** The steps of a page source: `[{ heading, depth, command, expected, verifiedBy }]`, in order. */
export function parseSteps(sourceText) {
  const lines = sourceText.replace(/\r\n/g, "\n").split("\n");
  const stepsBlock = lines.findIndex((line) => /^<!--\s*steps\b.*-->\s*$/.test(line.trim()));
  const depth = stepsBlock >= 0 ? 3 : 2;
  const steps = [];
  let current = null;
  let fence = null;
  let pendingOutput = null;
  let expected = null;
  lines.forEach((line, index) => {
    if (fence) {
      if (new RegExp(`^\\s*${fence[0] === "`" ? "`" : "~"}{${fence.length},}\\s*$`).test(line)) {
        if (expected && current && current.expected === null) current.expected = expected.join("\n");
        fence = null;
        expected = null;
      } else if (expected) expected.push(line);
      return;
    }
    const opener = /^\s*(`{3,}|~{3,})/.exec(line);
    if (opener) {
      fence = opener[1];
      expected = pendingOutput !== null ? [] : null;
      pendingOutput = null;
      return;
    }
    const heading = /^(#{2,6})\s+(.*)$/.exec(line);
    if (heading && heading[1].length <= depth && (stepsBlock < 0 || index > stepsBlock)) {
      current = heading[1].length === depth ? { heading: heading[2].trim(), depth, command: null, expected: null, verifiedBy: null } : null;
      if (current) steps.push(current);
      return;
    }
    if (!current) return;
    const output = /^<!--\s*output-of:\s*(.*?)\s*-->\s*$/.exec(line.trim());
    if (output) {
      const command = output[1].replace(/(?:\s+(?:cwd|timeout)=\S+)+$/, "");
      if (current.command === null) {
        current.command = command;
        pendingOutput = command;
      }
      return;
    }
    const verified = /^<!--\s*verified-by:\s*(\S+)\s*-->\s*$/.exec(line.trim());
    if (verified && current.verifiedBy === null) current.verifiedBy = verified[1];
  });
  return steps.filter((step) => step.command !== null || step.verifiedBy !== null);
}

/**
 * The whole path: `{ page, steps: [{ n, title, anchor, lesson, command, expected, verifiedBy }] }`,
 * from the first page of PATH_PAGES that the site has and that holds at least one step (a stub
 * learning-path page falls through to the quickstart).
 */
export async function learningPath(catalog, repoRoot) {
  const { headingText } = await slugger();
  for (const slug of PATH_PAGES) {
    const page = catalog.page(slug);
    const source = page?.source ? path.join(repoRoot, page.source) : null;
    if (!source || !existsSync(source)) continue;
    const parsed = parseSteps(readFileSync(source, "utf8"));
    if (parsed.length === 0) continue;
    const lines = catalog.twin(page);
    const headings = await twinHeadings(lines);
    const steps = parsed.map((step, index) => {
      const title = headingText(step.heading.replace(/\s+#+\s*$/, ""));
      const at = headings.findIndex((heading) => heading.depth === step.depth && heading.text === title);
      const range = at >= 0 ? sectionRange(headings, lines, at) : null;
      return {
        n: index + 1,
        title,
        anchor: at >= 0 ? headings[at].id : null,
        lesson: range ? lines.slice(range.from, Math.min(range.to, range.from + LESSON_LINES)).join("\n").trim() : "",
        command: step.command,
        expected: step.expected,
        verifiedBy: step.verifiedBy
      };
    });
    return { page, steps };
  }
  throw new ToolError(`This docs build has no learning path: none of ${PATH_PAGES.join(", ")} has a step with a command CI runs.`);
}

/** Read the progress file (an empty record when it is missing or unreadable). */
export function readProgress(file) {
  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    return value && typeof value === "object" && value.steps && typeof value.steps === "object" ? value : { steps: {} };
  } catch {
    return { steps: {} };
  }
}

/** Write the progress file, creating its directory. */
export function writeProgress(file, progress) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(progress, null, 2)}\n`);
}

/** The first step not completed yet, or null when all are. */
export function nextOpenStep(steps, progress) {
  return steps.find((step) => !progress.steps[String(step.n)]?.completed)?.n ?? null;
}
