/**
 * @module gates/visible-citations
 *
 * `path:line` citations stay out of the prose a reader sees (spec 0.6, 3.3, 5.2). Outside reference
 * pages, a citation must sit inside a `<details>` block, normally the collapsed
 * `<details><summary>Source</summary>` after the section it supports. There the citation and
 * citation-lock checks still read it, unlike an HTML comment, which they skip.
 *
 *   visible-citation  a citation (as the citation check finds it: prose and inline code, not
 *                     fences, comments, link targets or URLs) outside `<details>`.
 *
 * Exempt: `type=reference` pages (visible citations are allowed there, 5.2) and generated pages.
 * The baseline key is the citation text, so moving a baselined citation on its page keeps it
 * baselined and a new citation fails.
 */

import { insideDetails, proseLines } from "./_page.mjs";

export const gate = {
  name: "visible-citations",
  description: "file:line citations only inside <details> Source blocks, except on reference pages",
  check(context, report) {
    for (const page of context.pages) {
      if (page.generated || page.meta?.values.type === "reference") continue;
      const details = insideDetails(page);
      proseLines(page).forEach((line, index) => {
        if (line === null || details[index]) return;
        for (const citation of context.lib.extractCitations(line)) {
          report(page.file, index, "visible-citation", `citation \`${citation.raw}\` is visible prose; move it into a <details><summary>Source</summary> block after the section it supports (spec 5.2)`, {
            key: citation.raw
          });
        }
      });
    }
  }
};
