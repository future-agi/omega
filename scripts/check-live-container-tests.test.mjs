import assert from "node:assert/strict";
import { test } from "node:test";
import { REQUIRED_LIVE_GROUPS, ROOT_ONLY_LIVE_TESTS, liveContainerProblems } from "./check-live-container-tests.mjs";

const passedReport = () => ({
  testResults: REQUIRED_LIVE_GROUPS.map((group) => ({
    name: `/repo/packages/core/src/${group.file}`,
    assertionResults: [{ ancestorTitles: [group.title], title: "does the thing", status: "passed" }]
  }))
});

test("every required group ran and passed", () => {
  assert.deepEqual(liveContainerProblems(passedReport()), []);
});

test("a skipped group fails the check", () => {
  const report = passedReport();
  report.testResults[1].assertionResults[0].status = "skipped";
  const problems = liveContainerProblems(report);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /did not pass \(skipped\)/);
});

test("a group with no test in the report fails the check", () => {
  const report = passedReport();
  report.testResults.pop();
  assert.match(liveContainerProblems(report).join("\n"), /no test ran/);
});

test("a test matched by its own title counts (sandbox.test.ts names one test)", () => {
  const report = passedReport();
  report.testResults[0].assertionResults = [{ ancestorTitles: ["Sandbox"], title: REQUIRED_LIVE_GROUPS[0].title, status: "passed" }];
  assert.deepEqual(liveContainerProblems(report), []);
});

test("a root-only test may skip, because the runner is not root", () => {
  const report = passedReport();
  const [rootOnly] = ROOT_ONLY_LIVE_TESTS;
  const group = REQUIRED_LIVE_GROUPS.findIndex((candidate) => candidate.file === rootOnly.file);
  report.testResults[group].assertionResults.push({ ancestorTitles: [REQUIRED_LIVE_GROUPS[group].title], title: rootOnly.title, status: "skipped" });
  assert.deepEqual(liveContainerProblems(report), []);
});

test("another skipped test beside a root-only one still fails the check", () => {
  const report = passedReport();
  const [rootOnly] = ROOT_ONLY_LIVE_TESTS;
  const group = REQUIRED_LIVE_GROUPS.findIndex((candidate) => candidate.file === rootOnly.file);
  const ancestorTitles = [REQUIRED_LIVE_GROUPS[group].title];
  report.testResults[group].assertionResults.push(
    { ancestorTitles, title: rootOnly.title, status: "skipped" },
    { ancestorTitles, title: "some other guard", status: "skipped" }
  );
  assert.match(liveContainerProblems(report).join("\n"), /1 of 3 test\(s\) did not pass \(skipped\)/);
});

test("a root-only test that fails still fails the check", () => {
  const report = passedReport();
  const [rootOnly] = ROOT_ONLY_LIVE_TESTS;
  const group = REQUIRED_LIVE_GROUPS.findIndex((candidate) => candidate.file === rootOnly.file);
  report.testResults[group].assertionResults.push({ ancestorTitles: [REQUIRED_LIVE_GROUPS[group].title], title: rootOnly.title, status: "failed" });
  assert.match(liveContainerProblems(report).join("\n"), /did not pass \(failed\)/);
});

test("a group whose only tests are skipped root-only tests fails the check", () => {
  const report = passedReport();
  const [rootOnly] = ROOT_ONLY_LIVE_TESTS;
  const group = REQUIRED_LIVE_GROUPS.findIndex((candidate) => candidate.file === rootOnly.file);
  report.testResults[group].assertionResults = [{ ancestorTitles: [REQUIRED_LIVE_GROUPS[group].title], title: rootOnly.title, status: "skipped" }];
  assert.match(liveContainerProblems(report).join("\n"), /only root-only tests were reported/);
});
