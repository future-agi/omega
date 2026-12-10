/**
 * The Reference tab's "Full CLI help" sidebar link, from the real NAV (nav/reference.mjs).
 *
 * On a per-family page (`reference/cli/eval`) the link goes to that command's heading on the
 * all-families page (`reference/cli.html#omega-eval`), so the reader lands on the command they
 * were reading. On any other page, and where the all-families page has no such heading, it goes
 * to the top of that page.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { REFERENCE } from "../nav/reference.mjs";
import { resolveNav } from "../pages.mjs";
import { navFor } from "../shell/_nav.mjs";
import { sidebarHtml } from "../shell/_sidebar.mjs";

const heading = (depth, text, id) => ({ depth, text, id });
const page = (slug, title, headings = []) => ({ slug, title, headings, anchors: [] });

/** The pages the CLI group places, with the all-families page's command headings. */
function pages() {
  return [
    page("reference/cli", "CLI reference", [
      heading(1, "CLI reference", "cli-reference"),
      heading(3, "omega eval", "omega-eval"),
      heading(3, "omega deployment", "omega-deployment"),
      heading(3, "omega doctor", "omega-doctor")
    ]),
    page("reference/cli/index", "CLI families"),
    page("reference/cli/eval", "omega eval"),
    page("reference/cli/deployment", "omega deployment"),
    page("reference/cli/doctor", "omega doctor"),
    page("reference/cli/unlisted", "omega unlisted"),
    page("reference/env", "Environment variables")
  ];
}

const href = (slug) => `/${slug}.html`;

/** The href of the sidebar's "Full CLI help" link on the page `slug`. */
function fullCliHelpHref(slug) {
  const { groups } = resolveNav(REFERENCE, pages());
  const html = sidebarHtml(navFor(groups, slug), slug, href);
  const links = [...html.matchAll(/<a href="([^"]*)"[^>]*>Full CLI help<\/a>/gu)];
  assert.equal(links.length, 1, `one "Full CLI help" link in the sidebar of ${slug}:\n${html}`);
  return links[0][1];
}

test("Full CLI help on a per-family page links that command's heading on the CLI reference page", () => {
  for (const family of ["eval", "deployment", "doctor"]) {
    assert.equal(fullCliHelpHref(`reference/cli/${family}`), `/reference/cli.html#omega-${family}`, `on reference/cli/${family}`);
  }
});

test("Full CLI help links the top of the CLI reference page on a page with no family, or a family with no heading there", () => {
  assert.equal(fullCliHelpHref("reference/env"), "/reference/cli.html");
  assert.equal(fullCliHelpHref("reference/cli/index"), "/reference/cli.html");
  assert.equal(fullCliHelpHref("reference/cli/unlisted"), "/reference/cli.html");
  assert.equal(fullCliHelpHref("reference/cli"), "/reference/cli.html");
});

test("Full CLI help on a per-family page, with the URLs the site writes, is ../cli.html#omega-<family>", async () => {
  const { pageUrl } = await import("../links.mjs");
  for (const family of ["eval", "deployment", "doctor"]) {
    const slug = `reference/cli/${family}`;
    const { groups } = resolveNav(REFERENCE, pages());
    const html = sidebarHtml(navFor(groups, slug), slug, (target) => pageUrl(slug, target));
    const link = /<a href="([^"]*)"[^>]*>Full CLI help<\/a>/u.exec(html);
    assert.equal(link?.[1], `../cli.html#omega-${family}`, `on ${slug}`);
  }
  assert.equal(pageUrl("reference/env", "reference/cli"), "cli.html");
  assert.equal(pageUrl("reference/cli/index", "reference/cli"), "../cli.html");
});
