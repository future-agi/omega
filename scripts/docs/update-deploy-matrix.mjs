#!/usr/bin/env node
/**
 * Generate or verify the `Deployment-verified (live)` column and the
 * `## Runnable deploy starters` table in
 * `docs/public-docs/deploy/frameworks/index.md` from
 * `docs/public-docs/deploy/frameworks/matrix-results.json`.
 *
 * Usage:
 *   node scripts/docs/update-deploy-matrix.mjs          # update index.md in place
 *   node scripts/docs/update-deploy-matrix.mjs --check  # exit 1 if index.md drifts
 *   node scripts/docs/update-deploy-matrix.mjs --from <file>  # record a live run: the results file of
 *                                                       # check-framework-deploy-matrix.mjs --out
 *
 * "Verified (live)" is written only for a row that carries its run (`matrixProblems`).
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..", "..");
export const MATRIX_RESULTS_PATH = path.join(
  REPO_ROOT,
  "docs",
  "public-docs",
  "deploy",
  "frameworks",
  "matrix-results.json",
);
export const FRAMEWORKS_INDEX_PATH = path.join(
  REPO_ROOT,
  "docs",
  "public-docs",
  "deploy",
  "frameworks",
  "index.md",
);

const LIVE_STATUSES = new Set(["Not yet", "Failed", "Verified (live)"]);

/** Every reason the matrix may not be shown: a dry run's plan, a live claim without its run, tables that disagree. Pure. */
export function matrixProblems(matrix) {
  if (matrix?.dryRun === true) return ["it is a dry run's plan; nothing was deployed"];
  const problems = [];
  const frameworks = new Map((matrix?.frameworks ?? []).map((row) => [row.id, row]));
  for (const row of [...frameworks.values(), ...(matrix?.starters ?? [])]) {
    if (!LIVE_STATUSES.has(row.liveStatus))
      problems.push(`${row.id}: unknown liveStatus ${row.liveStatus}`);
    if (row.liveVerified !== (row.liveStatus === "Verified (live)")) {
      problems.push(
        `${row.id}: liveVerified ${row.liveVerified} does not match "${row.liveStatus}"`,
      );
    }
  }
  for (const row of frameworks.values()) {
    if (row.liveVerified !== true) continue;
    const run = row.liveRun ?? {};
    if (!row.starterDir && !row.initTemplate)
      problems.push(`${row.id}: verified live without a starter`);
    if (!(row.modelCalls >= 1)) problems.push(`${row.id}: verified live without a model call`);
    if (
      Number.isNaN(Date.parse(run.at)) ||
      !/^[0-9a-f]{40}$/u.test(run.commit ?? "") ||
      !run.providerHost
    ) {
      problems.push(`${row.id}: verified live without its run (liveRun.at, commit, providerHost)`);
    }
  }
  for (const starter of matrix?.starters ?? []) {
    const row = frameworks.get(starter.frameworkId);
    if (!row)
      problems.push(`starter ${starter.id}: no framework ${starter.frameworkId} in the matrix`);
    else if (row.liveStatus !== starter.liveStatus) {
      problems.push(
        `starter ${starter.id}: "${starter.liveStatus}", but ${row.id} is "${row.liveStatus}"`,
      );
    }
  }
  return problems;
}

/** The matrix as committed: two spaces, short lists on one line. */
export function formatMatrix(matrix) {
  const text = JSON.stringify(matrix, null, 2);
  return `${text.replace(/\[\n\s+("[A-Z_]+"(?:,\n\s+"[A-Z_]+")*)\n\s+\]/gu, (_all, items) => `[${items.replace(/,\n\s+/gu, ", ")}]`)}\n`;
}

/** `matrix-results.json` with a run's results in it: the frameworks' rows, and the starters' through `frameworkId`. */
export function mergeMatrixResults(spec, results, updatedAt) {
  const byId = new Map(results.map((result) => [result.id, result]));
  const frameworks = (spec.frameworks ?? []).map((fw) => {
    const result = byId.get(fw.id);
    // "Not yet" says that this run proved nothing either way, so what is on record stays.
    if (!result || result.liveStatus === "Not yet") return fw;
    const { liveRun: _previous, ...registered } = fw;
    const { liveStatus, liveVerified, modelCalls, reason, liveRun } = result;
    const row = { ...registered, liveStatus, liveVerified, modelCalls, reason };
    return liveRun ? { ...row, liveRun } : row;
  });
  const live = new Map(frameworks.map((fw) => [fw.id, fw]));
  const starters = (spec.starters ?? []).map((starter) => {
    const { liveVerified, liveStatus } = live.get(starter.frameworkId) ?? starter;
    return { ...starter, liveVerified, liveStatus };
  });
  return { ...spec, updatedAt, starters, frameworks };
}

/** The committed matrix with an artifact's run in it: only what that run deployed changes. */
export function recordedMatrix(committed, artifact) {
  const results = artifact?.runResults;
  if (!Array.isArray(results) || results.length === 0) {
    throw new Error("the results file holds no run (runResults); it is not one of --out");
  }
  const known = new Set((committed.frameworks ?? []).map((row) => row.id));
  const unknown = results.map((row) => row.id).filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new Error(`matrix-results.json has no framework ${unknown.join(", ")}`);
  }
  return mergeMatrixResults(committed, results, artifact.updatedAt);
}

export function renderStartersTable(matrix) {
  const starters = Array.isArray(matrix.starters) ? matrix.starters : [];
  const rows = [
    "| Starter | Framework | Directory | Secret forwarded | Starter harness | Deployment-verified (live) |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const s of starters) {
    const secrets =
      (s.requiredSecrets ?? []).map((name) => `\`--secret ${name}\``).join(", ") || "None";
    rows.push(
      `| \`${s.id}\` | ${s.name} | \`${s.starterDir}\` | ${secrets} | ${s.starterStatus} | ${s.liveStatus} |`,
    );
  }
  return rows;
}

export function renderFrameworksTableWithLiveColumn(markdown, matrix) {
  const byName = new Map((matrix.frameworks ?? []).map((entry) => [entry.name, entry]));
  const lines = markdown.split("\n");
  const headerIdx = lines.findIndex((line) =>
    line.startsWith("| Framework | Verification status | State tier |"),
  );
  if (headerIdx === -1) {
    throw new Error("Could not find the Frameworks markdown table header in frameworks/index.md");
  }

  const out = [...lines];
  out[headerIdx] =
    "| Framework | Verification status | State tier | Deployment-verified (live) | Verified scope |";
  out[headerIdx + 1] = "| --- | --- | --- | --- | --- |";

  for (let i = headerIdx + 2; i < out.length; i += 1) {
    const line = out[i];
    if (!line.startsWith("|")) break;
    const rawCells = line
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (rawCells.length === 4) {
      const [framework, status, stateTier, scope] = rawCells;
      const entry = byName.get(framework);
      if (!entry) {
        throw new Error(
          `Framework row '${framework}' in index.md is missing from matrix-results.json`,
        );
      }
      out[i] = `| ${framework} | ${status} | ${stateTier} | ${entry.liveStatus} | ${scope} |`;
    } else if (rawCells.length === 5) {
      const [framework, status, stateTier, _oldLive, scope] = rawCells;
      const entry = byName.get(framework);
      if (!entry) {
        throw new Error(
          `Framework row '${framework}' in index.md is missing from matrix-results.json`,
        );
      }
      out[i] = `| ${framework} | ${status} | ${stateTier} | ${entry.liveStatus} | ${scope} |`;
    } else {
      throw new Error(`Unexpected table column count (${rawCells.length}) at line ${i + 1}`);
    }
  }

  const starterHeaderIdx = out.findIndex((line) =>
    line.startsWith("| Starter | Framework | Directory | Secret forwarded |"),
  );
  if (starterHeaderIdx !== -1 && Array.isArray(matrix.starters) && matrix.starters.length > 0) {
    let endIdx = starterHeaderIdx;
    while (endIdx < out.length && out[endIdx].startsWith("|")) {
      endIdx += 1;
    }
    const rendered = renderStartersTable(matrix);
    out.splice(starterHeaderIdx, endIdx - starterHeaderIdx, ...rendered);
  }

  return out.join("\n");
}

export function runUpdateDeployMatrix(
  argv = process.argv.slice(2),
  paths = { matrixPath: MATRIX_RESULTS_PATH, indexPath: FRAMEWORKS_INDEX_PATH },
) {
  const checkOnly = argv.includes("--check");
  const fromIdx = argv.indexOf("--from");
  const from = fromIdx === -1 ? undefined : argv[fromIdx + 1];
  if (fromIdx !== -1 && (checkOnly || !from || from.startsWith("--"))) {
    return { ok: false, changed: false, message: "--from needs a results file, without --check" };
  }
  const committed = JSON.parse(readFileSync(paths.matrixPath, "utf8"));
  const artifact = from ? JSON.parse(readFileSync(from, "utf8")) : committed;
  let problems = matrixProblems(artifact);
  const matrix = from && problems.length === 0 ? recordedMatrix(committed, artifact) : committed;
  // The run's own rows are what gets written, so the merged matrix has to hold as well.
  if (from && problems.length === 0) problems = matrixProblems(matrix);
  if (problems.length > 0) {
    return {
      ok: false,
      changed: false,
      message: `${from ?? "matrix-results.json"} is refused:\n- ${problems.join("\n- ")}`,
    };
  }
  const current = readFileSync(paths.indexPath, "utf8");
  const updated = renderFrameworksTableWithLiveColumn(current, matrix);
  if (checkOnly) {
    if (updated !== current) {
      return {
        ok: false,
        changed: true,
        message:
          "docs/public-docs/deploy/frameworks/index.md deploy-matrix tables are out of sync with matrix-results.json. Run node scripts/docs/update-deploy-matrix.mjs.",
      };
    }
    return { ok: true, changed: false, message: "deploy-matrix docs check passed" };
  }
  if (from) writeFileSync(paths.matrixPath, formatMatrix(matrix), "utf8");
  if (updated !== current) {
    writeFileSync(paths.indexPath, updated, "utf8");
  }
  return {
    ok: true,
    changed: updated !== current,
    message: "updated docs/public-docs/deploy/frameworks/index.md",
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const res = runUpdateDeployMatrix();
  if (!res.ok) {
    process.stderr.write(`${res.message}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`${res.message}\n`);
  }
}
