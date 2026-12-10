/**
 * @module gates/fence-lang
 *
 * One language, TypeScript, and shell commands that CI runs (spec P2, 4.4, 5.4 rules 2 and 10).
 *
 *   python-fence      a `py`/`python` fence on a shipped page, with or without metadata.
 *   js-not-ts         on a `how-to`, `tutorial` or `recipe` page, a `js`/`mjs`/`cjs`/`javascript`/
 *                     `jsx` fence that is not included from `examples/cookbook/` (recipes stay .mjs
 *                     until phase 6; new code is .ts).
 *   shell-unverified  on a `how-to`, `tutorial` or `recipe` page, or a v2 page under `get-started/`,
 *                     a `bash`/`sh`/`shell`/`zsh`/`console` fence with neither `verified-by` nor
 *                     `output-of` above it. A command that needs a key or a live service names the
 *                     key-gated live test that runs it (`*.live.test.ts`, `*.docker.test.ts`). A
 *                     `text` fence is no way around it: the untested-code gate fails an unmarked
 *                     command in any fence.
 *
 * The type-based rules apply to pages with line-2 metadata (v2 pages) only; the page type is never
 * guessed from the slug, so moving a v1 page does not change what applies to it. On stub pages the
 * findings are warnings.
 */

import { fenceMarkers } from "./_page.mjs";

export const PYTHON_PAGES = new Set(["deploy/connect-from-python", "deploy/python-agent", "how-to/deploy/add-dataset-rows-in-bulk", "how-to/deploy/deploy-from-python", "how-to/deploy/filter-runs-from-code", "how-to/deploy/protect-a-deployment-with-python-auth", "how-to/deploy/schedule-runs-from-python", "how-to/memory/use-omega-as-a-langgraph-store", "how-to/deploy/record-run-feedback", "how-to/deploy/read-a-trace-as-a-tree", "how-to/production/evaluate-from-code", "how-to/observability/trace-your-own-python-functions"]);
const PYTHON = new Set(["py", "python"]);
const JAVASCRIPT = new Set(["js", "mjs", "cjs", "javascript", "jsx"]);
const SHELL = new Set(["bash", "sh", "shell", "zsh", "console"]);
const TYPED_PAGES = new Set(["how-to", "tutorial", "recipe"]);

export const gate = {
  name: "fence-lang",
  description: "ts on shipped pages; shell fences verified",
  check(context, report) {
    for (const page of context.pages) {
      const type = page.meta?.values.type ?? null;
      const typed = TYPED_PAGES.has(type);
      const shellRule = typed || (page.meta !== null && (page.slug ?? "").startsWith("get-started/"));
      const severity = page.stub ? "warning" : undefined;
      for (const fence of page.scan.fences) {
        const markers = fenceMarkers(page, fence);
        if (PYTHON.has(fence.lang) && !PYTHON_PAGES.has(page.slug)) {
          report(page.file, fence.open, "python-fence", `\`${fence.lang}\` fence: this release documents the TypeScript runtime; show the TypeScript`, {
            key: fence.lang,
            severity
          });
        }
        if (typed && JAVASCRIPT.has(fence.lang)) {
          const include = markers.find((marker) => marker.kind === "include");
          if (!include || !include.value.startsWith("examples/cookbook/")) {
            report(page.file, fence.open, "js-not-ts", `\`${fence.lang}\` fence on a ${type} page: new code is TypeScript (\`ts\`, included from examples/docs/); only recipe code from examples/cookbook/ stays JavaScript`, {
              key: include ? include.value.replace(/#.*$/, "") : fence.lang,
              severity
            });
          }
        }
        if (shellRule && SHELL.has(fence.lang) && !markers.some((marker) => marker.kind === "verified-by" || marker.kind === "output-of")) {
          report(page.file, fence.open, "shell-unverified", `\`${fence.lang}\` fence has no <!-- verified-by: --> or <!-- output-of: --> marker; name the test that runs it (a command that needs a key or a service names its *.live.test.ts or *.docker.test.ts); an untested command fails the untested-code gate, in any fence`, {
            key: `${fence.lang}: ${page.lines[fence.open + 1]?.trim() ?? ""}`,
            severity
          });
        }
      }
    }
  }
};
