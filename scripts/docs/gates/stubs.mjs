/**
 * @module gates/stubs
 *
 * A stub page (`<!-- page: ... status=stub -->`) is a placeholder S1 creates so links resolve while
 * a content packet writes the page (spec 6.1). It must not ship.
 *
 *   stub  the page is a stub: a warning in development builds, a violation with `--release`.
 *
 * Other gates also treat stub pages leniently (their template and budget findings are warnings);
 * that is spec CR5.7's rule that stub violations are warnings, never baseline entries.
 */

export const gate = {
  name: "stubs",
  description: "status=stub pages warn in development and fail --release",
  check(context, report) {
    for (const page of context.pages) {
      if (!page.stub) continue;
      report(page.file, page.meta.line, "stub", `${page.slug ?? page.file} is a stub (status=stub); write it before a release build`, { key: "stub", severity: "warning" });
    }
  }
};
