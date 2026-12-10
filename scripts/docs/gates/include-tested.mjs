/**
 * @module gates/include-tested
 *
 * Every file a page includes is run by CI (spec P1, 4.4, 5.4 rule 1). The include check proves a
 * fence shows what its file says; this gate proves the file also runs.
 *
 * "Run by CI" is derived from the runners, not listed by hand (see _coverage.mjs): a file is
 * covered when a workflow reaches a package.json script whose runner executes it or reaches it
 * through imports and path literals. Today that is the cookbook tests (`docs:cookbooks`), the
 * developer-guide examples (`check:guide-examples`), the SDK example tests (`test:sdk-examples`),
 * `test:dockerignore` and every other `node --test` script CI runs; `docs:snippets` joins once a
 * workflow runs it.
 *
 *   include-untested          an included file no CI runner reaches.
 *   before-outside-migration  an include from `examples/docs/migrate/<framework>/before/`, the one
 *                             directory that is never run (the "Before" side of a migration page),
 *                             on a page whose type is not `migration`.
 *
 * Allowed without a runner: configuration files, which nothing executes (spec CR4.10): Dockerfile,
 * Containerfile, `.dockerignore`, `.env*` examples, YAML, TOML, INI and `.conf` files. A missing
 * include target is left to the include check. On stub pages the findings are warnings.
 */

import path from "node:path";

const BEFORE = /^examples\/docs\/migrate\/[^/]+\/before\//;

/** A configuration file: shown, never executed (spec CR4.10). */
export function isConfigurationFile(file) {
  const base = path.posix.basename(file);
  return /^(?:Dockerfile|Containerfile)(?:\..+)?$/.test(base) || /(?:^|\.)dockerignore$/.test(base) || /^\.env(?:\..+)?$/.test(base) || /\.(?:ya?ml|toml|ini|conf|cfg)$/.test(base);
}

export const gate = {
  name: "include-tested",
  description: "every included file is executed by a CI job",
  check(context, report) {
    let coverage = null;
    for (const page of context.pages) {
      for (const marker of page.scan.markers) {
        if (marker.kind !== "include" || marker.malformed) continue;
        const target = path.posix.normalize(marker.path.replace(/^\.\//, ""));
        if (target.startsWith("..") || !context.isFile(target)) continue;
        const severity = page.stub ? "warning" : undefined;
        if (BEFORE.test(target)) {
          if (page.meta?.values.type !== "migration") {
            report(page.file, marker.line, "before-outside-migration", `\`${target}\` is migration "Before" code, which CI never runs; only a type=migration page may include it`, { key: target, severity });
          }
          continue;
        }
        if (isConfigurationFile(target)) continue;
        coverage ??= context.coverage();
        if (coverage.covers(target)) continue;
        report(
          page.file,
          marker.line,
          "include-untested",
          `included file \`${target}\` is not run by any CI job (${coverage.summary}); include it from a file a CI runner executes, or add a test that runs it`,
          { key: target, severity }
        );
      }
    }
  }
};
