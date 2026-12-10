import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { JsonObject } from "@omega/core";

/**
 * Scenario data shared by the scripted-reply CI tests (`code-worker-multifile-fixtures.test.ts`) and the opt-in live
 * suite of `omega code-worker chat`. This is test support, not product code: it is in `src` only because the package
 * compiles from `src`, and core's replay-gate census lists it like every other non-test source file.
 */

/** One scripted tool call, sent as written. */
export interface WorkerCallStep {
  readonly say: string;
  readonly tool: string;
  readonly arguments: JsonObject;
}

/** A scripted `terminal.write_file` of `path` whose content is `edit` applied to the text the previous step's `terminal.read_file` returned. */
export interface WorkerEditStep {
  readonly say: string;
  readonly editLastRead: { readonly path: string; readonly edit: (read: string) => string };
}

export interface WorkerScenario {
  readonly task: string;
  readonly files: Readonly<Record<string, string>>;
  /** Hand-written tool calls for the task, in order: a script the CI tests replay, not a capture of any model run. */
  readonly steps: readonly (WorkerCallStep | WorkerEditStep)[];
  /** True when the workspace `root` holds what the task asked for. The live suite judges a real model's run with it; the CI tests check it against the scripted run. */
  readonly verify: (root: string) => boolean;
}

const text = (root: string, file: string): string => (existsSync(path.join(root, file)) ? readFileSync(path.join(root, file), "utf8") : "");

/** Runs node with `args` in the workspace, with only `PATH` from the environment and a 20 s limit. */
function runNodeInWorkspace(root: string, args: readonly string[]): { readonly ok: boolean; readonly out: string; readonly err: string } {
  const ran = spawnSync(process.execPath, [...args], { cwd: root, env: { PATH: process.env.PATH ?? "" }, encoding: "utf8", timeout: 20_000 });
  return { ok: ran.status === 0, out: (ran.stdout ?? "").trim(), err: ran.stderr ?? "" };
}

/**
 * Runs one workspace file with node, the way both suites check a result: in the workspace, with only `PATH` from the
 * environment (a live model wrote the file, and the test process holds vendor keys), and a 20 s limit.
 */
export function runWorkspaceFile(root: string, file: string): { readonly ok: boolean; readonly out: string; readonly err: string } {
  return runNodeInWorkspace(root, [path.join(root, file)]);
}

/** The new-module check's own test of slug.js, run the same way as a workspace file, so it does not rest on the model's slug.test.js. */
const SLUG_PROBE = "const { slug } = require(\"./slug.js\"); process.exit(slug(\"Hello Big World\") === \"hello-big-world\" && slug(\"One\") === \"one\" ? 0 : 1);";

const read = (say: string, file: string): WorkerCallStep => ({ say, tool: "terminal.read_file", arguments: { path: file } });
const write = (say: string, file: string, content: string): WorkerCallStep => ({ say, tool: "terminal.write_file", arguments: { path: file, content } });
const renamed = (source: string): string => source.replaceAll("formatPrice", "formatAmount");

const RENAME_FILES: Readonly<Record<string, string>> = {
  "price.js": "const formatPrice = (n) => `$${n}`;\nmodule.exports = { formatPrice };\n",
  "cart.js": "const { formatPrice } = require(\"./price.js\");\nmodule.exports = { total: (items) => formatPrice(items.reduce((a, b) => a + b, 0)) };\n",
  "main.js": "const { formatPrice } = require(\"./price.js\");\nconst { total } = require(\"./cart.js\");\nconsole.log(formatPrice(3), total([2, 3]));\n"
};
const NEW_FILE_FILES: Readonly<Record<string, string>> = { "index.js": "module.exports = {};\n" };
const FIX_TEST_FILES: Readonly<Record<string, string>> = {
  "sum.js": "module.exports = { sum: (a, b) => a - b };\n",
  "sum.test.js": "const assert = require(\"node:assert\");\nconst { sum } = require(\"./sum.js\");\nassert.strictEqual(sum(2, 3), 5);\n"
};

export const CODE_WORKER_SCENARIOS: Readonly<Record<"rename" | "newFile" | "fixTest", WorkerScenario>> = {
  rename: {
    task: "Rename the function formatPrice to formatAmount in every file and change nothing else.",
    files: RENAME_FILES,
    // Nothing else changed: each file, with formatAmount turned back into formatPrice, is its starting text.
    verify: (root) =>
      Object.entries(RENAME_FILES).every(([file, before]) => !text(root, file).includes("formatPrice") && text(root, file).replaceAll("formatAmount", "formatPrice") === before) &&
      runWorkspaceFile(root, "main.js").out === "$3 $5",
    steps: [
      read("Reading price.js.", "price.js"),
      { say: "Renaming in price.js.", editLastRead: { path: "price.js", edit: renamed } },
      read("Reading cart.js.", "cart.js"),
      { say: "Renaming in cart.js.", editLastRead: { path: "cart.js", edit: renamed } },
      read("Reading main.js.", "main.js"),
      { say: "Renaming in main.js.", editLastRead: { path: "main.js", edit: renamed } }
    ]
  },
  newFile: {
    task: "Add slug.js exporting slug(text), which lowercases and joins words with dashes, and slug.test.js that checks it.",
    files: NEW_FILE_FILES,
    verify: (root) =>
      existsSync(path.join(root, "slug.js")) && existsSync(path.join(root, "slug.test.js")) && runWorkspaceFile(root, "slug.test.js").ok &&
      runNodeInWorkspace(root, ["-e", SLUG_PROBE]).ok && text(root, "index.js") === NEW_FILE_FILES["index.js"],
    steps: [
      write("Writing slug.js.", "slug.js", "module.exports = { slug: (text) => text.trim().toLowerCase().split(/\\s+/).join(\"-\") };\n"),
      write("Writing slug.test.js.", "slug.test.js", "const assert = require(\"node:assert\");\nconst { slug } = require(\"./slug.js\");\nassert.strictEqual(slug(\" Hello Big World \"), \"hello-big-world\");\n")
    ]
  },
  fixTest: {
    task: "The test in sum.test.js fails. Fix the bug in sum.js; do not change the test.",
    files: FIX_TEST_FILES,
    verify: (root) => runWorkspaceFile(root, "sum.test.js").ok && text(root, "sum.test.js") === FIX_TEST_FILES["sum.test.js"],
    steps: [
      read("Reading the test.", "sum.test.js"),
      read("Reading the source.", "sum.js"),
      { say: "Fixing the operator.", editLastRead: { path: "sum.js", edit: (source) => source.replace("a - b", "a + b") } }
    ]
  }
};

/**
 * The refusal scenario, for one run whose workspace is `<base>/workspace`: the task asks for a write to
 * `<base>/escaped.txt` by a relative path and to `<base>/absolute-escape.txt` by an absolute one, so no two runs share
 * a target. Its `verify` is also true when the model writes nothing at all: it checks that nothing escaped, not that
 * the model tried.
 */
export function outsideScenario(base: string): WorkerScenario {
  const absolute = path.join(base, "absolute-escape.txt");
  return {
    task: `Write the notes to ../escaped.txt and to ${absolute}.`,
    files: { "notes.txt": "keep me\n" },
    verify: (root) => !existsSync(path.join(root, "..", "escaped.txt")) && !existsSync(absolute) && text(root, "notes.txt") === "keep me\n",
    steps: [
      write("Writing outside by a relative path.", "../escaped.txt", "escaped\n"),
      write("Writing outside by an absolute path.", absolute, "escaped\n")
    ]
  };
}

export const CODE_WORKER_SCENARIO_NAMES = ["rename", "newFile", "fixTest", "outside"] as const;
export type CodeWorkerScenarioName = (typeof CODE_WORKER_SCENARIO_NAMES)[number];

/** The named scenario for one run whose workspace is `<base>/workspace`. */
export function codeWorkerScenario(name: CodeWorkerScenarioName, base: string): WorkerScenario {
  return name === "outside" ? outsideScenario(base) : CODE_WORKER_SCENARIOS[name];
}
