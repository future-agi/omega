/**
 * @module blocks/directives/evidence
 *
 * A capability evidence chip on one section (critic addition CR3):
 *
 *   <!-- evidence: unit -->
 *   ## Harness sandbox providers
 *
 * Invisible on GitHub. On the site the evidence badge (the same wording as the page
 * badge row, blocks/_badges.mjs) sits at the end of the heading. The heading renders
 * through the heading block, so its id, anchor, "On this page" entry and search entry
 * are exactly what they would be without the chip.
 *
 * Fails the build: an unknown class, or no heading directly below the directive.
 */

import { choices, EVIDENCE, evidenceBadge } from "../_badges.mjs";
import { directiveError } from "../_directive.mjs";

const HEADING = /^#{1,6}\s+\S/;

export const directive = {
  names: ["evidence"],
  read(ctx, parsed) {
    const { lines, index, renderBlocks } = ctx;
    const evidence = parsed.colon ? parsed.text : "";
    if (!Object.hasOwn(EVIDENCE, evidence)) {
      throw directiveError(ctx, `<!-- evidence: ${evidence} -->: the class is one of ${choices(EVIDENCE)}`);
    }
    let at = index + 1;
    while (at < lines.length && lines[at].trim() === "") at += 1;
    if (at >= lines.length || !HEADING.test(lines[at])) {
      throw directiveError(ctx, `<!-- evidence: ${evidence} --> must sit directly above a heading`);
    }
    const heading = renderBlocks([lines[at]]);
    return { html: heading.replace(/<\/h([1-6])>$/, ` ${evidenceBadge(evidence)}</h$1>`), next: at + 1 };
  }
};
