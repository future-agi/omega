// Showcase "An engineering team of agents": the check the agents do not control. The CI runner
// takes a clean checkout of the repository, applies only the patch files inside the subtask's
// scope, runs the maintainers' checks in a sandbox and counts what passed. No agent chooses the
// tests or edits them, and results the code under test prints do not count.
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { LocalSandbox, type SandboxCommandResult } from "@omega/core";
import { HELPERS, MAINTAINED, checkout, tempDir } from "./repo.ts";

/** What a worker hands in: the files it changed, or why it stopped without a deliverable. */
export type Patch = { files: { [path: string]: string }; stopped?: string };

/** One check the CI ran: a test file or the docs script, with its counts and what failed. */
export interface CheckRun {
  readonly check: string;
  readonly passed: number;
  readonly total: number;
  readonly failures: readonly string[];
}

export interface CiResult {
  readonly passed: boolean;
  readonly runs: readonly CheckRun[];
  /** Patch files outside the scope, or in the maintainers' part: never applied. */
  readonly ignored: readonly string[];
}

const inside = (path: string, part: string) => path === part || path.startsWith(`${part}/`);
/** Whether `path` is inside the scope once `.` and `..` are resolved: `src/a.js/../b.js` is not. */
export const inScope = (path: string, scope: readonly string[]) =>
  scope.some((part) => inside(posix.normalize(path), posix.normalize(part).replace(/\/+$/, "")));

/** A check passes when it reported results, every one is `ok`, and nothing else went wrong. */
export const green = (run: CheckRun) =>
  run.total > 0 && run.passed === run.total && run.failures.length === 0;

/** The maintainers' checks that cover a scope: src/<name>.js has test/<name>.test.js. */
export function checksFor(scope: readonly string[] | "all"): string[] {
  const names = Object.keys(HELPERS);
  if (scope === "all") {
    return [...names.map((name) => `test/${name}.test.js`), "test/share-card.test.js",
      "scripts/check-docs.js"];
  }
  const tests = names.filter((name) => inScope(`src/${name}.js`, scope))
    .map((name) => `test/${name}.test.js`);
  return scope.some((part) => inside(part, "docs")) ? [...tests, "scripts/check-docs.js"] : tests;
}

/**
 * Apply the in-scope part of `patch` to a clean checkout of `base`, then run `checks` there. The
 * maintainers' files always come from `base`: a patch that touches them is ignored, not applied.
 */
export async function runCi(
  base: string,
  patch: Patch,
  scope: readonly string[],
  checks: readonly string[] = checksFor(scope)
): Promise<CiResult> {
  const dir = checkout(base, join(tempDir("omega-ci-"), "repo")); // (1)
  const sandbox = new LocalSandbox({ mode: "local", root: dir, inheritEnv: false,
    timeoutMs: 30_000 });
  try {
    const ignored: string[] = [];
    for (const [path, text] of Object.entries(patch.files)) {
      const applies = inScope(path, scope) && !inScope(path, MAINTAINED); // (2)
      if (applies) await sandbox.writeFile(path, text);
      else ignored.push(path);
    }
    const runs: CheckRun[] = [];
    for (const check of checks) {
      const file = check.endsWith(".test.js");
      const args = file ? ["--test", "--test-reporter=tap", check] : [check]; // (3)
      const run = await sandbox.run({ command: process.execPath, args });
      runs.push(judge(check, run, file ? testsIn(base, check) : undefined, dir)); // (4)
    }
    return { passed: runs.length > 0 && runs.every(green), runs, ignored };
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}

/** The counts of a CI result, such as `test/truncate.test.js 1/3`, then one line per failure. */
export function summarize(result: CiResult): string {
  const passed = result.runs.reduce((sum, run) => sum + run.passed, 0);
  const total = result.runs.reduce((sum, run) => sum + run.total, 0);
  const checks = result.runs.length === 1 ? result.runs[0]!.check : `${result.runs.length} checks`;
  const ignored = result.ignored.map((path) => `ignored ${path}: not this subtask's to change`);
  return [`${checks} ${passed}/${total}`, ...result.runs.flatMap((run) => run.failures), ...ignored]
    .join("\n");
}

/** How many tests the maintainers' copy of a test file declares: one per line starting `test(`. */
export function testsIn(base: string, check: string): number {
  return readFileSync(join(base, check), "utf8").match(/^test\(/gm)?.length ?? 0;
}

/**
 * The counts of one check, failed as well when it exited with an error while reporting no failure,
 * or when a test file reported a different number of results than it declares tests.
 */
function judge(check: string, run: SandboxCommandResult, tests: number | undefined,
  dir: string): CheckRun {
  const counted = parseTap(check, run.stdout);
  if (counted.total === 0) return crashOf(check, run, dir);
  const problems = [
    ...(tests !== undefined && counted.total !== tests
      ? [`${check} declares ${tests} tests but reported ${counted.total} results`] : []),
    ...(run.exitCode !== 0 && counted.passed === counted.total
      ? [`${check} exited with code ${run.exitCode}`] : [])
  ];
  return { ...counted, failures: [...counted.failures, ...problems] };
}

/**
 * Counts and failures from the TAP lines a test file or the docs script prints. Under `node --test`
 * whatever the code under test prints arrives as `#` comment lines, which never count, and a file
 * that ran no test of its own is reported under the file's name, which does not count either.
 */
export function parseTap(check: string, stdout: string): CheckRun {
  const lines = stdout.split("\n");
  const failures: string[] = [];
  let passed = 0;
  let total = 0;
  lines.forEach((line, index) => {
    const result = /^(not ok|ok) (?:\d+ )?- (.*)$/.exec(line);
    if (result === null || result[2] === check) return;
    total += 1;
    if (result[1] === "ok") passed += 1;
    else failures.push(describeFailure(result[2]!, lines.slice(index + 1)));
  });
  return { check, passed, total, failures };
}

/** A failed test's name and its assertion message, or what it expected and got. */
function describeFailure(name: string, after: readonly string[]): string {
  if (after[0] !== "  ---") return name;
  const block = after.slice(1, after.indexOf("  ..."));
  const field = (key: string) =>
    block.find((line) => line.startsWith(`  ${key}: `))?.slice(key.length + 4);
  const errorAt = block.findIndex((line) => line.startsWith("  error: "));
  const inline = errorAt === -1 ? "" : block[errorAt]!.slice(9).replace(/^\|-?$/, "");
  const next = errorAt === -1 ? "" : block.slice(errorAt + 1).find((line) => line.trim() !== "");
  const message = (inline || next || "").trim().replace(/^'(.*)'$/, "$1");
  if (message !== "" && !message.startsWith("Expected values")) return `${name}: ${message}`;
  const [expected, actual] = [field("expected"), field("actual")];
  return expected !== undefined ? `${name}: expected ${expected}, got ${actual}` : name;
}

/** Why a check reported no results: the first error line, with the checkout's path taken out. */
function crashOf(check: string, run: SandboxCommandResult, dir: string): CheckRun {
  const printed = [...run.stdout.split("\n").map((text) => text.replace(/^# /, "")),
    ...run.stderr.split("\n")];
  const line = printed.find((text) => /Error/.test(text));
  const reason = line === undefined ? `exit code ${run.exitCode}, no results`
    : line.replaceAll(`${dir}/`, "").replace(/ imported from .*$/, "").replace(/^.*?: /, "");
  return { check, passed: 0, total: 0, failures: [`did not run: ${reason}`] };
}

/** The node's patch: its output, or an empty patch when it has none yet. */
export function patchOf(node: { output?: unknown }): Patch {
  return (node.output ?? { files: {} }) as Patch;
}

/** The files under `scope` in a checkout, keyed by their path in the repository. */
export function readScope(root: string, scope: readonly string[]): Patch["files"] {
  const files: Patch["files"] = {};
  const visit = (path: string) => {
    if (!existsSync(path)) return;
    if (!statSync(path).isDirectory()) files[relative(root, path)] = readFileSync(path, "utf8");
    else for (const entry of readdirSync(path).sort()) visit(join(path, entry));
  };
  for (const part of scope) visit(join(root, part));
  return files;
}

export async function main(base: string) {
  const result = await runCi(base, { files: {} }, ["src/slugify.js"]);
  console.log(summarize(result));
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? ".");
