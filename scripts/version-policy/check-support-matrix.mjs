#!/usr/bin/env node
/**
 * Keep `release/support-matrix.json` honest (E17: "the support matrix (Node versions, OS)").
 *
 *   node scripts/version-policy/check-support-matrix.mjs [--json <file>]
 *
 * Fails when:
 *   - a `tested` or `partial` row names a CI job that does not exist, runs on another runner, or
 *     does not set the Node version the row claims;
 *   - a `tested` row rests only on jobs that do not gate merges (continue-on-error), or a `partial`
 *     row's job gates merges after all (then it is `tested`, or the row is wrong);
 *   - a `not tested` row names CI jobs (a claim belongs in `tested` or nowhere);
 *   - a shipped package declares an `engines.node` other than `>=<node.floor>`, the Dockerfile's
 *     base image is not the `docker.baseImage` named here;
 *   - the docs page (SUPPORT_PAGE) does not list a row in its section's table with the same status.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { REPO_ROOT, STABILITY_FILE, SUPPORT_MATRIX_FILE, packageDirectory, readJson } from "./lib/policy.mjs";
import { readWorkflows } from "./lib/workflow-jobs.mjs";

export const STATUSES = Object.freeze(["tested", "partial", "not tested"]);
export const SUPPORT_PAGE = "docs/public-docs/reference/supported-environments.md";

/** Table rows of a Markdown page, per `## ` section: Map heading -> [[cell, ...], ...]. */
export function pageTables(text) {
  const tables = new Map();
  let heading = null;
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const h2 = /^## (.+)$/.exec(line);
    if (h2) {
      heading = h2[1].trim();
      continue;
    }
    if (!heading || !/^\|.*\|\s*$/.test(line) || /^\|\s*-{3}/.test(line)) continue;
    const cells = line.trim().slice(1, -1).split("|").map((cell) => cell.trim());
    if (!tables.has(heading)) tables.set(heading, []);
    tables.get(heading).push(cells);
  }
  return tables;
}

/** Where each row kind is listed on the page: the section, and the first cell that names the row. */
const PAGE_ROWS = {
  node: { section: "Node.js", cell: (row) => row.line },
  os: { section: "Operating systems", cell: (row) => `${row.os} ${row.arch}` },
  docker: { section: "Docker", cell: null }
};

function checkPage(root, all, problems) {
  const full = path.join(root, SUPPORT_PAGE);
  if (!existsSync(full)) {
    problems.push(`${SUPPORT_PAGE} is missing; it renders this matrix for users`);
    return;
  }
  const tables = pageTables(readFileSync(full, "utf8"));
  for (const row of all) {
    const where = PAGE_ROWS[row.kind];
    const table = (tables.get(where.section) ?? []).slice(1);
    const listed = where.cell ? table.find((cells) => cells[0] === where.cell(row)) : table[0];
    const status = row.status === "not tested" ? "Not tested" : row.status[0].toUpperCase() + row.status.slice(1);
    if (!listed) problems.push(`${SUPPORT_PAGE} has no row for ${row.label} in its "${where.section}" table`);
    else if (listed[1] !== status) problems.push(`${SUPPORT_PAGE} lists ${row.label} as "${listed[1]}"; the matrix says "${status}"`);
  }
}

function rows(matrix) {
  const out = [];
  for (const line of matrix.node?.lines ?? []) out.push({ label: `Node ${line.line}`, ...line, kind: "node" });
  for (const os of matrix.os ?? []) out.push({ label: `${os.os} ${os.arch}`, ...os, kind: "os" });
  if (matrix.docker) out.push({ label: "Docker image", ...matrix.docker, kind: "docker" });
  return out;
}

export function checkSupportMatrix(root = REPO_ROOT, { page = true } = {}) {
  const problems = [];
  const matrix = readJson(root, SUPPORT_MATRIX_FILE);
  if (matrix.schemaVersion !== 1) problems.push(`${SUPPORT_MATRIX_FILE}: schemaVersion must be 1`);
  const all = rows(matrix);
  const workflows = readWorkflows(root, all.flatMap((row) => (row.ci ?? []).map((ci) => ci.workflow)));
  const report = [];
  for (const row of all) {
    if (!STATUSES.includes(row.status)) {
      problems.push(`${row.label}: status ${JSON.stringify(row.status)}; use ${STATUSES.join(", ")}`);
      continue;
    }
    const ci = row.ci ?? [];
    if (row.status === "not tested") {
      if (ci.length) problems.push(`${row.label} is "not tested" and names CI jobs; move it to tested or partial, or drop the jobs`);
      report.push({ row: row.label, status: row.status, jobs: [] });
      continue;
    }
    if (ci.length === 0) problems.push(`${row.label} is "${row.status}" and names no CI job`);
    let gating = 0;
    for (const claim of ci) {
      const jobs = workflows.get(claim.workflow);
      const where = `${row.label}: ${claim.workflow} job ${claim.job}`;
      if (jobs === null || jobs === undefined) {
        problems.push(`${where}: the workflow file does not exist`);
        continue;
      }
      const facts = jobs.get(claim.job);
      if (!facts) {
        problems.push(`${where}: no such job`);
        continue;
      }
      if (claim.runsOn && facts.runsOn !== claim.runsOn) problems.push(`${where} runs on ${facts.runsOn}, not ${claim.runsOn}`);
      if (claim.nodeVersion && !facts.nodeVersions.has(claim.nodeVersion)) problems.push(`${where} sets Node ${[...facts.nodeVersions].join(", ") || "(none)"}, not ${claim.nodeVersion}`);
      if (claim.pythonVersion && !facts.pythonVersions.has(claim.pythonVersion)) problems.push(`${where} sets Python ${[...facts.pythonVersions].join(", ") || "(none)"}, not ${claim.pythonVersion}`);
      if (Boolean(claim.continueOnError) !== facts.continueOnError) problems.push(`${where}: continue-on-error is ${facts.continueOnError} in the workflow and ${Boolean(claim.continueOnError)} here`);
      if (!facts.continueOnError) gating += 1;
    }
    if (row.status === "tested" && ci.length && gating === 0) problems.push(`${row.label} is "tested", but none of its jobs gates merges; call it partial`);
    if (row.status === "partial" && ci.length && gating === ci.length && !row.note) problems.push(`${row.label} is "partial" with only gating jobs; say what is partial in a note, or call it tested`);
    report.push({ row: row.label, status: row.status, jobs: ci.map((c) => `${c.workflow}#${c.job}`) });
  }

  const floor = matrix.node?.floor;
  const expected = `>=${floor}`;
  const stability = readJson(root, STABILITY_FILE);
  const shipped = [...Object.keys(stability.packages ?? {}), ...(stability.cli?.package ? [stability.cli.package] : [])];
  for (const name of shipped) {
    const manifest = readJson(root, `${packageDirectory(name)}/package.json`);
    const declared = manifest.engines?.node;
    if (declared !== undefined && declared !== expected) problems.push(`${name} declares engines.node ${declared}; the support matrix floor is ${expected}`);
  }
  const dockerfile = path.join(root, "Dockerfile");
  if (matrix.docker?.baseImage && existsSync(dockerfile)) {
    const images = [...readFileSync(dockerfile, "utf8").matchAll(/^FROM\s+(\S+)/gm)].map((match) => match[1]);
    if (!images.length || images.some((image) => image !== matrix.docker.baseImage)) problems.push(`Dockerfile builds FROM ${images.join(", ")}; the support matrix says ${matrix.docker.baseImage}`);
  }
  if (page) checkPage(root, all, problems);
  return { problems, rows: report };
}

function main() {
  const { values } = parseArgs({ options: { json: { type: "string" }, root: { type: "string" } } });
  const result = checkSupportMatrix(values.root ? path.resolve(values.root) : REPO_ROOT);
  if (values.json) writeFileSync(values.json, `${JSON.stringify(result, null, 2)}\n`);
  for (const row of result.rows) process.stdout.write(`${row.status.padEnd(10)} ${row.row}${row.jobs.length ? `  (${row.jobs.join(", ")})` : ""}\n`);
  for (const problem of result.problems) process.stdout.write(`FAIL ${problem}\n`);
  process.stdout.write(`support-matrix: ${result.rows.length} rows, ${result.problems.length} problem(s)\n`);
  if (result.problems.length) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
