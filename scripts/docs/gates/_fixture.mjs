/**
 * @module gates/_fixture
 *
 * A small repository on which every docs gate passes, for the gates' tests. Each test copies it,
 * breaks one thing, and checks the gate fires (the known positive), and checks the untouched tree
 * passes (the clean fixture). Not a gate: the leading `_` keeps it out of discovery.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const CHECKER = fileURLToPath(new URL("../../check-public-docs.mjs", import.meta.url));

export function fence(lang, lines) {
  return [`\`\`\`${lang}`, ...lines, "```"].join("\n");
}

const RETRY = ["export async function main(): Promise<string> {", "  return retryModel(3);", "}", "", "export function retryModel(times: number): string {", "  return `retried ${times}`;", "}", ""];
const RECIPE = ["export const answer = 42;", ""];

export const HOW_TO = [
  "# Retry a failed model call",
  "<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/retry.ts -->",
  "",
  "Retry a model call that failed for a transient reason.",
  "",
  "## Before you start",
  "",
  "- A built checkout.",
  "",
  "## Steps",
  "",
  "Call `retryModel` with the number of attempts.",
  "",
  "<!-- include: examples/docs/how-to/retry.ts#L1-L3 -->",
  fence("ts", RETRY.slice(0, 3)),
  "",
  "## Check that it works",
  "",
  "<!-- verified-by: scripts/run.sh -->",
  fence("bash", ["node --test examples/docs/how-to/retry.test.ts"]),
  "",
  "## If something goes wrong",
  "",
  "See the recipe.",
  "",
  "## Related",
  "",
  "- [Cookbook 01](../../../examples/cookbook/01-demo/README.md)",
  ""
].join("\n");

/** Files of a tree on which every gate and every core check passes. */
export function cleanFiles() {
  return {
    "package.json": JSON.stringify({ scripts: { "docs:cookbooks": "node examples/cookbook/run-all.mjs", "docs:snippets": "node scripts/run-snippets.mjs" } }),
    ".github/workflows/ci.yml": ["jobs:", "  verify:", "    steps:", "      - run: pnpm docs:cookbooks", "      - run: pnpm docs:snippets", ""].join("\n"),
    "scripts/run.sh": "#!/bin/sh\nnode --test examples/docs/how-to/retry.test.ts\n",
    "scripts/run-snippets.mjs": "// discovers examples/docs/**/*.test.ts\n",
    "examples/cookbook/run-all.mjs": "// runs every <nn>-<slug>/index.test.mjs\n",
    "examples/cookbook/01-demo/index.mjs": RECIPE.join("\n"),
    "examples/cookbook/01-demo/index.test.mjs": 'import { answer } from "./index.mjs";\nif (answer !== 42) throw new Error("wrong");\n',
    "examples/cookbook/01-demo/README.md": [
      "# 01 · Demo",
      "<!-- page: type=recipe status=ready -->",
      "",
      "A recipe.",
      "",
      "## Run it",
      "",
      "<!-- verified-by: scripts/run.sh -->",
      fence("bash", ["node examples/cookbook/01-demo/index.mjs"]),
      "",
      "## How it works",
      "",
      "<!-- include: examples/cookbook/01-demo/index.mjs#L1-L1 -->",
      fence("js", RECIPE.slice(0, 1)),
      "",
      "## Try this",
      "",
      "Change the answer.",
      "",
      "## Next",
      "",
      "Read the how-to.",
      ""
    ].join("\n"),
    "examples/docs/how-to/retry.ts": RETRY.join("\n"),
    "examples/docs/how-to/retry.test.ts": 'import { main } from "./retry.ts";\nawait main();\n',
    "examples/docs/_shared/models.ts": 'export const OPENAI = "openai:gpt-4o-mini";\n',
    "docs/public-docs/site/build.mjs": 'export const INCLUDES = [{ from: "examples/cookbook", to: "cookbook", readmes: true }];\n',
    "docs/public-docs/site/published-slugs.json": JSON.stringify(["index", "how-to/retry", "how-to/old-retry", "cookbook/01-demo"]),
    "docs/public-docs/site/redirects.mjs": 'export const REDIRECTS = { "how-to/old-retry": "how-to/retry" };\n',
    "docs/public-docs/index.md": [
      "# Home",
      "<!-- page: type=landing status=ready -->",
      "",
      "Build agents. Start with [the how-to](how-to/retry.md) on `openai:gpt-4o-mini`.",
      ""
    ].join("\n"),
    "docs/public-docs/how-to/retry.md": HOW_TO,
    "scripts/docs/gates/feature-coverage.json": JSON.stringify({
      version: 1,
      rows: [{ feature: "demo/F01", name: "Model retry", status: "works_e2e", placement: "E", identifiers: ["retryModel"], destinations: [{ pages: ["how-to/retry"] }] }]
    })
  };
}

/** A tree from `cleanFiles()` with `changes` applied (a string replaces a file, a function edits it, null deletes it). */
export function tree(t, changes = {}) {
  const files = cleanFiles();
  for (const [file, change] of Object.entries(changes)) {
    if (change === null) delete files[file];
    else files[file] = typeof change === "function" ? change(files[file]) : change;
  }
  const root = mkdtempSync(join(tmpdir(), "omega-docs-gates-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  for (const [relative, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, relative)), { recursive: true });
    writeFileSync(join(root, relative), content);
  }
  return root;
}

/** Run the checker on `root` with JSON output. */
export function check(root, args = []) {
  const result = spawnSync(process.execPath, [CHECKER, "--root", root, "--json", ...args], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    // the assertion below prints the output
  }
  return { status: result.status, json, stdout: result.stdout, stderr: result.stderr };
}

/** `[file, code, key]` of each violation of one gate, sorted. */
export function found(result, gate) {
  assert.ok(result.json, `checker printed no JSON (exit ${result.status}): ${result.stdout}${result.stderr}`);
  return result.json.violations.filter((violation) => violation.check === gate).map((violation) => [violation.file, violation.code, violation.detail.key]);
}

/** The same for warnings. */
export function warned(result, gate) {
  assert.ok(result.json, `checker printed no JSON (exit ${result.status}): ${result.stdout}${result.stderr}`);
  return (result.json.warnings ?? []).filter((warning) => warning.check === gate).map((warning) => [warning.file, warning.code, warning.detail.key]);
}

/** Assert the clean tree passes one gate (and print what fired if not). */
export function assertClean(t, gate, changes = {}) {
  const result = check(tree(t, changes), ["--only", gate]);
  assert.deepEqual(found(result, gate), [], JSON.stringify(result.json?.violations, null, 2));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result;
}
