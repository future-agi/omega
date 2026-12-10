import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPullRequest } from "../src/index.mjs";

const community = (github, extra = {}) => ({ id: "x", author: { github, kind: "community" }, ...extra });
const rules = (findings) => findings.map((found) => `${found.rule}:${found.file.split("/")[1]}`).sort();

test("P1: one community entry per pull request (ported from one-entry-per-pr)", () => {
  const now = (id) => community("octocat", { id });
  assert.deepEqual(rules(checkPullRequest({ changed: ["a-one", "b-two"], author: "octocat" }, now, () => null)), ["P1:a-one", "P1:b-two"]);
});

test("P2: the author is the submitter unless hub-on-behalf (ported from author-not-submitter)", () => {
  const now = () => community("someone-else");
  assert.deepEqual(rules(checkPullRequest({ changed: ["a-one"], author: "octocat" }, now, () => null)), ["P2:a-one"]);
  assert.deepEqual(checkPullRequest({ changed: ["a-one"], author: "octocat", labels: ["hub-on-behalf"] }, now, () => null), []);
  assert.deepEqual(checkPullRequest({ changed: ["a-one"], author: "" }, now, () => null), [], "no author on push: skipped");
});

test("P3: featured needs hub-featured (ported from featured-needs-label); unchanged featured passes", () => {
  const featured = { week: "2026-10-05", why: "A compact example of checking work before trusting it." };
  const now = () => community("octocat", { featured });
  assert.deepEqual(rules(checkPullRequest({ changed: ["a-one"], author: "octocat" }, now, () => null)), ["P3:a-one"]);
  assert.deepEqual(checkPullRequest({ changed: ["a-one"], author: "octocat" }, now, () => community("octocat", { featured })), []);
  assert.deepEqual(checkPullRequest({ changed: ["a-one"], author: "octocat", labels: ["hub-featured"] }, now, () => null), []);
});

test("P4: hidden needs hub-moderation", () => {
  const now = () => community("octocat", { hidden: true });
  assert.deepEqual(rules(checkPullRequest({ changed: ["a-one"], author: "octocat" }, now, () => null)), ["P4:a-one"]);
  assert.deepEqual(checkPullRequest({ changed: ["a-one"], author: "octocat", labels: ["hub-moderation"] }, now, () => null), []);
});

test("P5: a new maintainer entry needs hub-maintainer", () => {
  const now = () => ({ id: "x", author: { github: "future-agi", kind: "maintainer" } });
  assert.deepEqual(rules(checkPullRequest({ changed: ["a-one"], author: "someone" }, now, () => null)), ["P5:a-one"]);
  assert.deepEqual(checkPullRequest({ changed: ["a-one"], author: "someone" }, now, now), [], "already a maintainer entry");
  assert.deepEqual(checkPullRequest({ changed: ["a-one"], author: "someone", labels: ["hub-maintainer"] }, now, () => null), []);
});

test("deleted entries are ignored", () => {
  assert.deepEqual(checkPullRequest({ changed: ["gone"], author: "octocat" }, () => null, () => null), []);
});
