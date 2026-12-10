#!/usr/bin/env node
/**
 * Proves that the live container tests RAN in CI, instead of skipping. The container tests skip
 * themselves when no daemon or no dedicated test uid is available, so a green vitest run alone says
 * nothing; this reads vitest's JSON report and fails unless every required group has at least one
 * test and every test in it passed. The only exception is a test in ROOT_ONLY_LIVE_TESTS, which may
 * skip, because the CI runner is not root.
 *
 *   node scripts/check-live-container-tests.mjs --report vitest-live.json
 *
 * Exit codes: 0 every required group ran and passed; 1 a group is missing, skipped or failed;
 * 2 bad arguments or an unreadable report.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Each group: a test file, and the describe block (or test title) whose tests must all pass. */
export const REQUIRED_LIVE_GROUPS = [
  { file: "sandbox.test.ts", title: "live Docker verifier scrubs image ENV and executes with network none (opt-in)" },
  { file: "harness-os-sandbox-docker.test.ts", title: "ContainerSandboxProvider host-side guards (Linux capability)" },
  { file: "harness-os-sandbox-docker.test.ts", title: "ContainerSandboxProvider real container actuation" },
  { file: "harness-os-sandbox-conformance.test.ts", title: "sandbox conformance - ContainerSandboxProvider" },
  { file: "harness-os-managed-sandbox.test.ts", title: "managed container durable lifecycle" }
];

/** Tests in a required group that run only as root (they mount); each may skip, and nothing else may. */
export const ROOT_ONLY_LIVE_TESTS = [
  { file: "harness-os-sandbox-docker.test.ts", title: "rejects real tmpfs and same-device bind mounts when mount privileges are available" }
];

const SKIPPED = new Set(["skipped", "pending"]);

/**
 * @param {{ testResults?: Array<{ name: string, assertionResults?: Array<{ ancestorTitles?: string[], title: string, status: string }> }> }} report
 * @param {ReadonlyArray<{ file: string, title: string }>} groups
 * @param {ReadonlyArray<{ file: string, title: string }>} rootOnly tests that may skip on a non-root runner
 * @returns {string[]} one problem per group that did not run and pass; empty when all did
 */
export function liveContainerProblems(report, groups = REQUIRED_LIVE_GROUPS, rootOnly = ROOT_ONLY_LIVE_TESTS) {
  const problems = [];
  for (const group of groups) {
    const tests = (report.testResults ?? [])
      .filter((file) => path.basename(file.name) === group.file)
      .flatMap((file) => file.assertionResults ?? [])
      .filter((test) => test.title === group.title || (test.ancestorTitles ?? []).includes(group.title));
    const label = `${group.file} > ${group.title}`;
    if (tests.length === 0) {
      problems.push(`${label}: no test ran (is the file in the run?)`);
      continue;
    }
    const mayRootSkip = (test) =>
      SKIPPED.has(test.status) && rootOnly.some((allowed) => allowed.file === group.file && allowed.title === test.title);
    const notPassed = tests.filter((test) => test.status !== "passed" && !mayRootSkip(test));
    if (notPassed.length === 0 && tests.every(mayRootSkip)) {
      problems.push(`${label}: only root-only tests were reported, and they all skipped`);
      continue;
    }
    if (notPassed.length > 0) {
      const statuses = [...new Set(notPassed.map((test) => test.status))].join(", ");
      problems.push(`${label}: ${notPassed.length} of ${tests.length} test(s) did not pass (${statuses})`);
    }
  }
  return problems;
}

function main(argv) {
  const index = argv.indexOf("--report");
  const reportPath = index >= 0 ? argv[index + 1] : undefined;
  if (reportPath === undefined) {
    console.error("usage: node scripts/check-live-container-tests.mjs --report <vitest-json-report>");
    return 2;
  }
  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, "utf8"));
  } catch (error) {
    console.error(`check-live-container-tests: cannot read ${reportPath}: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  const problems = liveContainerProblems(report);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`FAIL ${problem}`);
    return 1;
  }
  console.log(`check-live-container-tests: ${REQUIRED_LIVE_GROUPS.length} live container group(s) ran and passed.`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
