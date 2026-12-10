// support.json is the provider matrix's evidence: every assertion in it becomes a test here, run
// against the route's own wire format with no key and no network. An assertion that names another
// test file must name a test that exists there, so no matrix cell can point at nothing.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { CAPABILITIES, SUPPORT, SUPPORT_FILE, check, type SupportAssertion } from "./support-checks.ts";

const THIS_FILE = "examples/docs/integrations/models/im1/support.test.ts";
const REPO = new URL("../../../../../", import.meta.url);

for (const assertion of SUPPORT.assertions.filter((entry) => entry.test.file === THIS_FILE)) {
  test(assertion.test.title, async () => {
    assert.deepEqual(await check(assertion), [], `${SUPPORT_FILE}: ${assertion.route} ${assertion.capability} = ${assertion.expect}`);
  });
}

test("every assertion names a route, a known capability and a test that exists", () => {
  const routes = new Set(SUPPORT.routes.map((route) => route.id));
  const titles = new Set<string>();
  const problems: string[] = [];
  for (const assertion of SUPPORT.assertions as readonly SupportAssertion[]) {
    const where = `${assertion.route} ${assertion.capability}`;
    if (!routes.has(assertion.route)) problems.push(`${where}: no such route`);
    if (!(CAPABILITIES as readonly string[]).includes(assertion.capability)) problems.push(`${where}: unknown capability`);
    if (!["yes", "no", "partial"].includes(assertion.expect)) problems.push(`${where}: expect must be yes, no or partial`);
    const key = `${assertion.test.file}\u0000${assertion.test.title}`;
    if (titles.has(key)) problems.push(`${where}: test title used twice`);
    titles.add(key);
    if (assertion.test.file === THIS_FILE) continue;
    const file = new URL(assertion.test.file, REPO);
    if (!existsSync(file)) problems.push(`${where}: ${assertion.test.file} does not exist`);
    else if (!readFileSync(file, "utf8").includes(JSON.stringify(assertion.test.title))) {
      problems.push(`${where}: ${assertion.test.file} has no test titled ${JSON.stringify(assertion.test.title)}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("every route that is not an alias has an assertion for tool calls, streaming and usage", () => {
  const missing: string[] = [];
  for (const route of SUPPORT.routes.filter((candidate) => candidate.aliasOf === undefined)) {
    for (const capability of ["tool-calls", "streaming", "usage", "output-cap"]) {
      if (!SUPPORT.assertions.some((entry) => entry.route === route.id && entry.capability === capability)) {
        missing.push(`${route.id} ${capability}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});
