/**
 * @module gates/_fixture-a4
 *
 * Fixture pieces for the A4 gates' tests (packet G4: md-fidelity, llms-contract, agent-rules,
 * orphans, generated-claims, repo-paths, public-links, hub-decision), on top of gates/_fixture.mjs.
 * Not a gate: the leading `_` keeps it out of discovery.
 *
 * The shared clean tree's `site/build.mjs` is a stub holding INCLUDES only. The gates that build
 * the site (gates/_site.mjs) read NAV and EXCLUDE from that stub, so `a4Tree` replaces it with one
 * whose NAV places every fixture page; without it every page would land under "More".
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { CHECKER, tree } from "./_fixture.mjs";

export const SITE_STUB = [
  "export const INCLUDES = [",
  '  { from: "examples/cookbook", to: "cookbook", readmes: true },',
  '  { from: "docs/memory", to: "reference/memory" }',
  "];",
  "export const EXCLUDE = [];",
  "export const NAV = [",
  '  { title: "Start here", items: ["index"] },',
  '  { title: "How-to", items: ["how-to/*"] },',
  '  { title: "Cookbook", items: ["cookbook/index", "cookbook/*"] },',
  '  { title: "Memory", items: ["reference/memory/*"] }',
  "];",
  ""
].join("\n");

/** A clean tree whose site stub has a NAV, with `changes` applied (see _fixture.mjs `tree`). */
export function a4Tree(t, changes = {}) {
  return tree(t, { "docs/public-docs/site/build.mjs": SITE_STUB, ...changes });
}

/** Run the checker on `root` with JSON output and extra environment variables. */
export function checkEnv(root, args = [], env = {}) {
  const clean = { ...process.env, NODE_NO_WARNINGS: "1" };
  delete clean.OMEGA_DOCS_REPO_PUBLIC;
  const result = spawnSync(process.execPath, [CHECKER, "--root", root, "--json", ...args], { encoding: "utf8", env: { ...clean, ...env } });
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    // the assertions print the output
  }
  return { status: result.status, json, stdout: result.stdout, stderr: result.stderr };
}

/** Every finding of one gate, warnings and violations: `[file, code, key]`, sorted. */
export function findings(result, gate) {
  assert.ok(result.json, `checker printed no JSON (exit ${result.status}): ${result.stdout}${result.stderr}`);
  return [...result.json.violations, ...(result.json.warnings ?? [])]
    .filter((entry) => entry.check === gate)
    .map((entry) => [entry.file, entry.code, entry.detail.key])
    .sort((left, right) => left.join("\0").localeCompare(right.join("\0")));
}

/**
 * The A4 severity contract (rule E13.8) for one gate on one tree: a development run passes with
 * the findings as warnings, and `--release` fails with the same findings as violations.
 * Returns the development run's findings.
 */
export function assertWarnsThenBlocks(root, gate, env = {}) {
  const development = checkEnv(root, ["--only", gate], env);
  assert.equal(development.status, 0, development.stdout + development.stderr);
  assert.ok(development.json, development.stdout + development.stderr);
  assert.deepEqual(development.json.violations.filter((entry) => entry.check === gate), [], "no violation on a development run");
  const warned = findings(development, gate);
  assert.ok(warned.length > 0, `${gate} found nothing on the known positive`);
  const release = checkEnv(root, ["--only", gate, "--release"], env);
  assert.equal(release.status, 1, release.stdout + release.stderr);
  assert.deepEqual(findings(release, gate), warned, "--release reports the same findings, as violations");
  return warned;
}

/** Assert a gate reports nothing at all on a tree (no violation, no warning) and exits 0. */
export function assertSilent(root, gate, env = {}) {
  const result = checkEnv(root, ["--only", gate], env);
  assert.deepEqual(findings(result, gate), [], JSON.stringify(result.json?.warnings, null, 2));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result;
}
