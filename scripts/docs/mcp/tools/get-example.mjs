/**
 * @module docs-mcp/tools/get-example
 *
 * `get_example`: a tested example file from the checkout, with its test, the CI runner that runs
 * it, and the docs pages that include it.
 *
 * Only files the docs show are served: a file some page includes (its code blocks carry the file
 * path), or a file git tracks under `examples/`. Anything else, including every path outside the
 * repository and every untracked file (a local `.env`, say), is refused, so the tool cannot be
 * used to read arbitrary files from the reader's machine.
 *
 * The runner, test and including pages come from the site's `api/examples.json` when the build
 * writes one. Otherwise they are derived the way the docs gates derive them (scripts/docs/gates/
 * _coverage.mjs): a package.json script that a CI workflow runs, whose entry files execute the
 * file or reach it through imports and path literals; and the pages whose code blocks carry the
 * file's path.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readApi } from "../catalog.mjs";
import { EVIDENCE, PROVENANCE, S } from "../schema.mjs";
import { citeLine, pageCanonical, ToolError } from "./_shared.mjs";

const MAX_BYTES = 256 * 1024;
let coverage = null;
const includesCache = new WeakMap();

/** Pages whose code blocks come from each repository file, for one catalog: path -> [page]. */
function includeIndex(catalog) {
  if (!includesCache.has(catalog)) {
    const index = new Map();
    for (const page of catalog.pages) {
      for (const line of catalog.twin(page)) {
        const match = /^\s*(?:`{3,}|~{3,})\S*\s+title="([^"#]+)(?:#[^"]*)?"/.exec(line);
        if (!match) continue;
        const list = index.get(match[1]) ?? [];
        if (!list.includes(page)) list.push(page);
        index.set(match[1], list);
      }
    }
    includesCache.set(catalog, index);
  }
  return includesCache.get(catalog);
}

function tracked(repoRoot, file) {
  return spawnSync("git", ["ls-files", "--error-unmatch", "--", file], { cwd: repoRoot, encoding: "utf8" }).status === 0;
}

/** The sibling test file of an example, when one exists. */
export function testFileOf(repoRoot, file) {
  if (/\.test\.[cm]?[jt]s$/.test(file)) return file;
  const parsed = path.posix.parse(file);
  for (const candidate of [`${parsed.name}.test${parsed.ext}`, `${parsed.name}.test.mjs`, `${parsed.name}.test.ts`, "index.test.mjs", "index.test.ts"]) {
    const test = path.posix.join(parsed.dir, candidate);
    if (test !== file && existsSync(path.join(repoRoot, test))) return test;
  }
  return null;
}

async function runnerOf(repoRoot, file, test) {
  if (!coverage) {
    const { ciCoverage } = await import(pathToFileURL(path.join(repoRoot, "scripts", "docs", "gates", "_coverage.mjs")).href);
    coverage = ciCoverage(repoRoot);
  }
  const { isConfigurationFile } = await import(pathToFileURL(path.join(repoRoot, "scripts", "docs", "gates", "include-tested.mjs")).href);
  if (isConfigurationFile(file)) return { runner: "configuration file (shown, not executed)", covered: false };
  const direct = coverage.runners.find((runner) => runner.entries.includes(file) || (test && runner.entries.includes(test)));
  if (direct) return { runner: `pnpm ${direct.script}`, covered: true };
  return { runner: coverage.covers(file) ? "a CI test that imports it" : null, covered: coverage.covers(file) };
}

export const tool = {
  name: "get_example",
  title: "Get a tested Omega example",
  description:
    "Get a tested example file that Omega's docs show (for example examples/cookbook/01-first-agent/index.mjs): its full text, its test file, the CI runner that runs it, and the docs pages that include it. " +
    "Paths come from the code-block titles in get_page, or from examples/.",
  inputSchema: S.object({ path: S.string("The file's path from the repository root.", { minLength: 1, maxLength: 500 }) }, ["path"]),
  outputSchema: S.object(
    {
      path: S.string("The file's path from the repository root."),
      ...PROVENANCE,
      evidence: EVIDENCE,
      text: S.string("The file's text (cut at 256 KB)."),
      truncated: S.boolean("True when the file is larger than 256 KB."),
      test_file: { type: ["string", "null"], description: "The test that runs it, when one sits beside it." },
      runner: { type: ["string", "null"], description: "The CI script that runs it, or null when no CI job does." },
      covered_by_ci: S.boolean("True when a CI job executes the file or reaches it."),
      ci_status: { type: ["string", "null"], description: "The result of its runner in the CI run the site was stamped with (passed, failed, not-run, no-evidence-file), or null when the build recorded none." },
      included_by: S.array(S.object({ page: S.string("A page path."), canonical: PROVENANCE.canonical }, ["page", "canonical"]), "Pages that include it.")
    },
    ["path", "doc-version", "canonical", "evidence", "text", "truncated", "test_file", "runner", "covered_by_ci", "ci_status", "included_by"]
  ),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(args, ctx) {
    const catalog = await ctx.catalog();
    const raw = args.path.trim();
    const file = raw.replace(/#.*$/, "").replace(/^\.\//, "");
    if (file === "" || file.includes("\0") || file.includes("\\") || path.posix.isAbsolute(file) || file.split("/").some((part) => part === ".." || part === ".")) {
      throw new ToolError(`"${raw}" is not a path inside the repository. Pass a path from the repository root, such as examples/cookbook/01-first-agent/index.mjs.`);
    }
    const absolute = path.join(ctx.repoRoot, ...file.split("/"));
    if (!existsSync(absolute) || !statSync(absolute).isFile()) throw new ToolError(`No file ${file} in this checkout.`);
    if (!realpathSync(absolute).startsWith(realpathSync(ctx.repoRoot) + path.sep)) throw new ToolError(`${file} resolves outside the repository.`);
    const api = (readApi(catalog.dir, "examples.json")?.examples ?? []).find((entry) => entry?.path === file) ?? null;
    const apiPages = (api?.pages ?? []).map((entry) => catalog.page(entry.page)).filter(Boolean);
    const pages = apiPages.length > 0 ? [...new Set(apiPages)] : includeIndex(catalog).get(file) ?? [];
    if (pages.length === 0 && !(file.startsWith("examples/") && tracked(ctx.repoRoot, file))) {
      throw new ToolError(`${file} is not an example the docs show: no page includes it and git does not track it under examples/.`);
    }
    const bytes = readFileSync(absolute);
    const text = bytes.subarray(0, MAX_BYTES).toString("utf8");
    const test = api?.test ?? testFileOf(ctx.repoRoot, file);
    const derived = await runnerOf(ctx.repoRoot, file, test);
    const runner = api?.runner ? (/^[\w:-]+$/.test(api.runner) ? `pnpm ${api.runner}` : api.runner) : derived.runner;
    const covered = derived.covered || Boolean(api?.runner);
    const includedBy = pages.map((page) => ({ page: page.slug, canonical: pageCanonical(catalog, page) }));
    const evidence = pages.map((page) => page.evidence).find(Boolean) ?? (covered ? "ci" : "none");
    const canonical = includedBy[0]?.canonical ?? null;
    const header = [
      citeLine(catalog, canonical, evidence),
      `File: ${file}${test && test !== file ? ` · test: ${test}` : ""} · runner: ${runner ?? "none (no CI job runs it)"}`,
      includedBy.length ? `Included by: ${includedBy.map((entry) => entry.page).join(", ")}` : "Included by no page"
    ].join("\n");
    return {
      structured: {
        path: file,
        "doc-version": catalog.docVersion,
        canonical,
        evidence,
        text,
        truncated: bytes.length > MAX_BYTES,
        test_file: test,
        runner,
        covered_by_ci: covered,
        ci_status: api?.evidence?.status ?? null,
        included_by: includedBy
      },
      text: `${header}\n\n${text}`
    };
  }
};
