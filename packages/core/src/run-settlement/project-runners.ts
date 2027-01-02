import type { TestOutcomes } from "./regression-comparator.js";

export function isProjectTest(file: string): boolean {
  return /(?:^|\/)(?:tests?\/.+\.(?:py|[cm]?[jt]sx?|rs)|test_[^/]+\.py|[^/]+_test\.(?:py|go)|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?)$/u.test(file)
    && !/(?:^|\/)(?:__init__|conftest)\.py$/u.test(file);
}

export interface ProjectRunner {
  kind: "pytest" | "node" | "vitest" | "jest" | "go" | "cargo";
  command: string;
  args: string[];
}

// Use lifecycle reports instead of summary totals or traceback text.
const pythonReport = String.raw`
import json, pytest, sys
passed, failed, errors = [], [], []
class Report:
    def pytest_runtest_makereport(self, item, call):
        if call.excinfo is None: return
        error = call.excinfo.value
        if isinstance(error, (SyntaxError, ImportError)) or type(error).__name__ in ("ImproperlyConfigured", "AppRegistryNotReady", "FixtureLookupError"):
            errors.append(item.nodeid)
    def pytest_runtest_logreport(self, report):
        if report.when == "call":
            if report.passed: passed.append(report.nodeid)
            if report.failed: failed.append(report.nodeid)
        elif report.failed: errors.append(report.nodeid)
    def pytest_collectreport(self, report):
        if report.failed: errors.append(report.nodeid)
code = pytest.main(["-q", "--tb=no", "-p", "no:cacheprovider", "-o", "addopts=", "--", *sys.argv[1:]], plugins=[Report()])
print("OMEGA_RESULTS " + json.dumps(dict(passed=passed, failed=failed, errors=errors)))
sys.exit(code)
`;

const nodeReport = String.raw`
const { run } = require("node:test");
const { relative } = require("node:path");
const passed = [], failed = [], errors = [], stack = [];
// A child must load the test, not inherit this -e reporter.
process.execArgv = [];
const stream = run({execArgv: [], files: process.argv.slice(1)});
stream.on("test:start", d => { stack[d.nesting] = d.name; });
for (const state of ["pass", "fail"]) stream.on("test:" + state, d => {
  if (d.skip || d.todo) return;
  if (d.details.error?.exitCode !== undefined || d.name === relative(process.cwd(), d.file) && d.line === 1 && d.column === 1) {
    errors.push(d.name);
    return;
  }
  if (d.details.type === "suite" || d.details.error?.failureType === "subtestsFailed") return;
  const id = relative(process.cwd(), d.file) + "::" + [...stack.slice(0,d.nesting),d.name].join("::");
  if (state === "pass") passed.push(id);
  else if (d.details.error?.failureType === "testCodeFailure" && d.details.error?.cause?.name !== "SyntaxError") failed.push(id);
  else errors.push(id);
});
stream.resume().on("end", () => {
  console.log("OMEGA_RESULTS " + JSON.stringify({passed, failed, errors}));
  process.exitCode = errors.length ? 2 : failed.length ? 1 : 0;
});
`;

export function discoverProjectRunners(files: readonly string[], available: (command: string) => boolean): ProjectRunner[] {
  const tests = files.filter(isProjectTest);
  const runners: ProjectRunner[] = [];
  const python = tests.filter(file => file.endsWith(".py"));
  if (python.length) {
    const local = [".venv/bin/python", ".venv/bin/python3", "venv/bin/python", "venv/bin/python3", ".venv/Scripts/python.exe", "venv/Scripts/python.exe"].find(available);
    const [command, ...prefix] = local ? [local]
      : files.includes("poetry.lock") && available("poetry") ? ["poetry", "run", "python"]
      : files.includes("uv.lock") && available("uv") ? ["uv", "run", "--offline", "--no-sync", "python"]
      : files.some(file => /^environment\.ya?ml$/u.test(file)) && available("conda") ? ["conda", "run", "python"]
      : [available("python3") ? "python3" : "python"];
    runners.push({ kind: "pytest", command: command!, args: [...prefix, "-B", "-c", pythonReport, ...python] });
  }
  const js = tests.filter(file => /\.[cm]?[jt]sx?$/u.test(file));
  if (js.length) {
    if (available("node_modules/.bin/vitest")) runners.push({ kind: "vitest", command: "node_modules/.bin/vitest", args: ["run", "--reporter=json", ...js] });
    else if (available("node_modules/.bin/jest")) runners.push({ kind: "jest", command: "node_modules/.bin/jest", args: ["--json", "--runInBand", "--runTestsByPath", ...js] });
    else runners.push({ kind: "node", command: "node", args: ["-e", nodeReport, "--", ...js] });
  }
  if (files.includes("go.mod") && tests.some(file => file.endsWith("_test.go"))) {
    runners.push({ kind: "go", command: "go", args: ["test", "-count=1", "-json", "./..."] });
  }
  if (files.includes("Cargo.toml")) runners.push({ kind: "cargo", command: "cargo", args: ["test", "--offline", "--", "--format", "pretty"] });
  return runners;
}

export interface RunnerReport extends TestOutcomes {
  testsExecuted: number;
  inconclusive: boolean;
}

/** Reject partial reports, ambiguous IDs and runner failures without a matching test. */
export function readRunnerReport(kind: ProjectRunner["kind"], stdout: string, exitCode: number, root: string): RunnerReport {
  const passed: string[] = [], failed: string[] = [];
  let inconclusive = exitCode !== 0 && exitCode !== 1;
  const lines = stdout.trim().split(/\r?\n/u);
  try {
    if (kind === "pytest" || kind === "node") {
      const report = JSON.parse(lines.at(-1)!.replace(/^OMEGA_RESULTS /u, ""));
      passed.push(...report.passed);
      failed.push(...report.failed);
      if (report.errors.length || !lines.at(-1)!.startsWith("OMEGA_RESULTS ")) inconclusive = true;
    } else if (kind === "go") {
      for (const line of lines) {
        const row = JSON.parse(line);
        if (row.Test && (row.Action === "pass" || row.Action === "fail")) {
          (row.Action === "pass" ? passed : failed).push(row.Package + "::" + row.Test);
        } else if (row.Action === "build-fail" || row.FailedBuild) inconclusive = true;
      }
    } else if (kind === "cargo") {
      for (const line of lines) {
        const test = /^test (.+) \.\.\. (ok|FAILED)$/u.exec(line);
        if (test) (test[2] === "ok" ? passed : failed).push(test[1]!);
      }
      if (!stdout.includes("test result:")) inconclusive = true;
    } else {
      const report = JSON.parse(stdout);
      if (report.numRuntimeErrorTestSuites || report.wasInterrupted) inconclusive = true;
      for (const suite of report.testResults) {
        if (suite.status === "failed" && !suite.assertionResults.some((test: { status: string }) => test.status === "failed")) inconclusive = true;
        for (const test of suite.assertionResults) {
          if (test.status !== "passed" && test.status !== "failed") continue;
          const name = suite.name.startsWith(root + "/") ? suite.name.slice(root.length + 1) : suite.name;
          (test.status === "passed" ? passed : failed).push(name + "::" + test.fullName);
        }
      }
    }
  } catch {
    inconclusive = true;
  }
  const ids = [...passed, ...failed];
  if (!ids.length || ids.some(id => typeof id !== "string" || !id) ||
      new Set(ids).size !== ids.length || (exitCode === 0) !== (failed.length === 0)) inconclusive = true;
  return { passed, failed, testsExecuted: ids.length, inconclusive };
}
