/**
 * @module gates/hub-decision
 *
 * Every section hub opens a reader's way in with a decision table: "If you want X → read Y →
 * tested example" (A4.10, E5, UX-16). A hub is a page whose line-2 metadata says `type=landing`;
 * the site's own landing page (`index`) is the one exemption. Generated hubs are not exempt
 * (A4-CR3.17: R10's vendor index writes its own table).
 *
 * A decision table is a Markdown table (outside fences and comments) in which every body row
 * links
 *   - a built page: a relative link to a Markdown source the site builds (a directory link
 *     counts when its README.md or index.md is a page); and
 *   - a tested example: a link to a repository file that a CI runner executes or reaches
 *     (the include-tested gate's coverage, gates/_coverage.mjs), a link to a cookbook recipe
 *     (`examples/cookbook/<nn>-<slug>/`, its README or any file in it: recipes run in
 *     `docs:cookbooks`), or the same named in inline code (`examples/docs/x/y.ts`).
 *
 *   decision-table-missing  the hub has no table with a row that links a built page
 *   decision-row-no-page    a row of the hub's decision table links no built page
 *   decision-row-no-example a row links no tested example
 *
 * The table checked is the one with the most complete rows, so a second, unrelated table on the
 * hub does not count against it. Every finding is a warning (A4 rule E13.8). Keys: the row's
 * first cell.
 */

import path from "node:path";
import { proseLines } from "./_page.mjs";

const NAME = "hub-decision";
const RECIPE = /^examples\/cookbook\/\d{2}-[a-z0-9-]+(?:\/|$)/;
const SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const warn = (key) => ({ key, severity: "warning" });

/** Tables among a page's prose lines: `[{ start, rows: [{ index, cells: [raw] }] }]`. */
export function tables(prose) {
  const out = [];
  for (let index = 0; index + 1 < prose.length; index += 1) {
    const line = prose[index];
    if (line === null || !line.includes("|") || prose[index + 1] === null || !SEPARATOR.test(prose[index + 1])) continue;
    const table = { start: index, rows: [] };
    let at = index + 2;
    while (at < prose.length && prose[at] !== null && prose[at].includes("|") && prose[at].trim() !== "") {
      const cells = prose[at].trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/);
      table.rows.push({ index: at, cells });
      at += 1;
    }
    out.push(table);
    index = at - 1;
  }
  return out;
}

/** Repo-relative targets of the relative links and inline-code paths in `text`, written in `file`. */
export function relativeTargets(file, text) {
  const directory = path.posix.dirname(file);
  const links = [...text.matchAll(/\]\(\s*<?([^)\s>]+)>?[^)]*\)/g)]
    .map((match) => match[1])
    .filter((href) => !/^[a-z][a-z0-9+.-]*:|^\/\/|^#|^\//i.test(href))
    .map((href) => {
      let decoded = href.split("#")[0].split("?")[0];
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        // keep it as written
      }
      return path.posix.normalize(path.posix.join(directory, decoded)).replace(/\/+$/, "");
    });
  const code = [...text.matchAll(/`([^`\s]+\/[^`\s]+)`/g)].map((match) => match[1].replace(/^\.\//, "").replace(/\/+$/, ""));
  return { links, code };
}

/** Whether a repo path is a built page (a source, or a directory whose README/index is one). */
export function isPage(context, target) {
  const page = context.pageByFile.get(target) ?? context.pageByFile.get(`${target}/README.md`) ?? context.pageByFile.get(`${target}/index.md`);
  return Boolean(page?.slug);
}

/** `isExample(target)` for one run: a cookbook recipe, or a non-page repo file a CI runner reaches. */
export function exampleTest(context) {
  let coverage = null;
  return (target) => {
    if (RECIPE.test(target)) return true;
    if (isPage(context, target) || !context.isFile(target)) return false;
    coverage ??= context.coverage();
    return coverage.covers(target);
  };
}

export const gate = {
  name: NAME,
  description: "every landing page except the site index has a decision table whose rows link a page and a tested example",
  check(context, report) {
    const isExample = exampleTest(context);
    for (const page of context.pages) {
      if (page.meta?.values.type !== "landing" || page.slug === null || page.slug === "index") continue;
      const judged = tables(proseLines(page))
        .map((table) => ({
          table,
          rows: table.rows.map((row) => {
            const { links, code } = relativeTargets(page.file, row.cells.join(" | "));
            const hasPage = links.some((target) => isPage(context, target));
            const hasExample = [...links, ...code].some(isExample);
            return { row, hasPage, hasExample };
          })
        }))
        .filter((candidate) => candidate.rows.some((row) => row.hasPage));
      if (judged.length === 0) {
        report(page.file, page.meta.line, "decision-table-missing", `${page.slug} is a hub (type=landing) with no decision table: add "If you want X | Read | Tested example" rows that link a page and a tested example`, warn("decision-table"));
        continue;
      }
      const score = (candidate) => candidate.rows.filter((row) => row.hasPage && row.hasExample).length;
      const best = judged.reduce((left, right) => (score(right) > score(left) ? right : left));
      for (const { row, hasPage, hasExample } of best.rows) {
        const key = row.cells[0]?.trim() || `row ${row.index + 1}`;
        if (!hasPage) report(page.file, row.index, "decision-row-no-page", `the decision-table row "${key}" links no built page`, warn(key));
        if (!hasExample) report(page.file, row.index, "decision-row-no-example", `the decision-table row "${key}" links no tested example (a CI-run file or a cookbook recipe)`, warn(key));
      }
    }
  }
};
