// Stale Studio docs: shipped Studio features must not be listed as missing. Each test asserts the new text is present,
// not only that the old text is gone.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");
const langgraph = read("docs/public-docs/get-started/migrate/from-langgraph.md");
const readme = read("packages/studio/README.md");
const issues = read("docs/public-docs/help/known-issues.md");

/** The text from the heading line `heading` up to the next `## ` heading (or the end). */
const section = (text, heading) => {
  const start = text.indexOf(`\n${heading}\n`);
  assert.ok(start >= 0, `${heading} section exists`);
  const next = text.indexOf("\n## ", start + heading.length + 2);
  return text.slice(start, next < 0 ? undefined : next);
};

test("stale-claims: the LangGraph guide says described bridge entries take per-run breakpoints", () => {
  assert.ok(!langgraph.includes("an imported LangGraph entry refuses them"));
  const bullet = langgraph.split("\n").find((line) => line.startsWith("> - An `interrupt` in the middle of an agent step"));
  assert.ok(bullet, "the interrupt bullet exists");
  assert.ok(bullet.includes("../../deploy/frameworks/langgraph.md#static-breakpoints"));
  assert.ok(bullet.includes("describes no graph refuses them"));
});

test("stale-claims: the LangGraph guide points to Omega Studio instead of listing it as given up", () => {
  const giveUp = langgraph.split("\n").find((line) => line.startsWith("**What you give up.**"));
  assert.ok(giveUp, "the give-up paragraph exists");
  assert.ok(!giveUp.includes("LangSmith and Studio"));
  assert.ok(giveUp.includes("from-langsmith.md#project-scaffolding-and-local-studio"));
  assert.ok(!section(langgraph, "## What has no equivalent").includes("graph debugger such as LangGraph Studio"));
});

test("stale-claims: the Studio README says a described LangGraph bridge entry pauses at its own nodes", () => {
  assert.ok(!readme.includes("Bridge and Omega Agents runs have no steps Studio can pause"));
  const durable = section(readme, "## Durable runs");
  assert.ok(durable.includes("describes its native graph pauses at that graph's own nodes"));
  assert.ok(durable.includes("interrupt_before"));
});

test("stale-claims: Studio known issues no longer say retention keeps run policies or never truncates the write-ahead log", () => {
  const studio = section(issues, "## Studio");
  assert.ok(!studio.includes("leaves their per-run policy metadata"));
  assert.ok(!studio.includes("does not explicitly compact"));
  assert.ok(studio.includes("truncates the write-ahead log"));
});
