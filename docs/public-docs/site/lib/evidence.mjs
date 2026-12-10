/**
 * @module lib/evidence
 *
 * The evidence stamp (docs spec A4.6 item 10): what a code block's "Tested" chip says when the
 * site is built with the test results of one run (`--evidence docs-evidence.json`).
 *
 * scripts/docs/evidence/collect.mjs writes docs-evidence.json from the test runners' `--results`
 * files. This module reads it and answers, for the test path a chip names
 * (`highlight/_frame.mjs` `testedBy(...).path`):
 *
 *   passed    "Passed in CI · docs:snippets · 1a2b3c4"  (or "Passed locally" for a run outside CI)
 *   failed    "Failed in CI · docs:snippets · 1a2b3c4"
 *   not-run   "Not run in this build": the build has no evidence, or the evidence has no result
 *             for that path.
 *   stale     "Passed in CI at 1a2b3c4, not this page's commit" (or "Failed in CI at …"): the
 *             page's repository links pin a commit (`pinned`, a sha) and the evidence was recorded
 *             at another one, so the result is for other code than the page shows (OME-994).
 *
 * A build keeps one stamp (`createStamp`). Each chip it renders asks `stamp.chip(path)`, which also
 * records what the page showed, so `stamp.releaseProblems()` can fail a `--release` build whose
 * chips claim a test that did not pass in the stamped run. It lives in the builder (the builder's
 * tests copy site/ elsewhere, so a builder module cannot import from scripts/), uses Node built-ins
 * only, and does no I/O except `loadEvidence`.
 *
 * docs-evidence.json:
 *
 *   {
 *     "schema": "omega-docs-evidence/1",
 *     "sha": "<commit the tests ran at>", "dirty": false, "ci": true,
 *     "createdAt": "<ISO time>", "runUrl": "<CI run URL>" | null,
 *     "runners": { "docs:snippets": { "entries": 12, "passed": 12, "failed": 0 }, ... },
 *     "results": [{ "file": "<repo path>", "runner": "docs:snippets", "pass": true, "durationMs": 812, "reason"?: "..." }, ...]
 *   }
 *
 * `results` is one entry per file, sorted by path, in the runners' own `--results` shape, so a
 * reader that takes a runner's results file (`[{ file, runner, pass }]` or `{ results }`) reads this
 * file too. Its `schema` and `sha` say which run it is.
 */

import { readFileSync } from "node:fs";

export const EVIDENCE_SCHEMA = "omega-docs-evidence/1";

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** Problems with an evidence object, as strings; empty when it is valid. */
export function evidenceProblems(evidence) {
  if (!isObject(evidence)) return ["is not a JSON object"];
  const problems = [];
  if (evidence.schema !== EVIDENCE_SCHEMA) problems.push(`schema is ${JSON.stringify(evidence.schema)}, not "${EVIDENCE_SCHEMA}"`);
  if (typeof evidence.sha !== "string" || evidence.sha === "") problems.push("sha must be a non-empty string");
  for (const key of ["dirty", "ci"]) if (typeof evidence[key] !== "boolean") problems.push(`${key} must be true or false`);
  if (!isObject(evidence.runners)) problems.push("runners must be an object");
  if (!Array.isArray(evidence.results)) return [...problems, "results must be an array"];
  const seen = new Set();
  evidence.results.forEach((entry, index) => {
    if (!isObject(entry) || typeof entry.file !== "string" || typeof entry.runner !== "string" || typeof entry.pass !== "boolean") {
      problems.push(`results[${index}] must be { file: string, runner: string, pass: boolean, ... }`);
    } else if (seen.has(entry.file)) problems.push(`results[${index}]: ${entry.file} is listed twice`);
    else seen.add(entry.file);
  });
  return problems;
}

const byFile = new WeakMap();

/** The result recorded for one repo path, or null. */
export function resultFor(evidence, path) {
  if (!byFile.has(evidence)) byFile.set(evidence, new Map(evidence.results.map((entry) => [entry.file, entry])));
  return byFile.get(evidence).get(path) ?? null;
}

/**
 * The evidence a build was given: `null`/`""` (none), the path of docs-evidence.json, or the parsed
 * object. Throws when a path cannot be read or either form is malformed: a build told to stamp its
 * chips from a file must not quietly stamp none.
 */
export function resolveEvidence(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "string") return loadEvidence(value);
  const problems = evidenceProblems(value);
  if (problems.length > 0) throw new Error(`evidence: ${problems.join("; ")}`);
  return value;
}

/** Read and check docs-evidence.json. Throws, naming the file, when it is missing or malformed. */
export function loadEvidence(file) {
  let evidence;
  try {
    evidence = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`evidence file ${file}: ${error.code === "ENOENT" ? "does not exist" : error.message}`);
  }
  const problems = evidenceProblems(evidence);
  if (problems.length > 0) throw new Error(`evidence file ${file}: ${problems.join("; ")}`);
  return evidence;
}

const short = (sha) => (/^[0-9a-f]{12,}$/.test(sha) ? sha.slice(0, 7) : sha);

/** A ref that names one commit (a hex sha of 7 to 40 digits), or null for a branch or tag name. */
export function commitRef(ref) {
  return typeof ref === "string" && /^[0-9a-f]{7,40}$/i.test(ref) ? ref.toLowerCase() : null;
}

/** True when `pinned` (a sha, or null) names a commit other than the one the evidence was recorded at. */
export function isStale(evidence, pinned) {
  const page = commitRef(pinned);
  if (!evidence || !page) return false;
  const run = String(evidence.sha).toLowerCase();
  return !(run.startsWith(page) || page.startsWith(run));
}

/**
 * What the chip for the test at `path` says.
 *
 * @param {string} path  repo-relative path of the test (or runner) the chip names
 * @param {object | null} evidence  a loaded docs-evidence.json, or null for a build without one
 * @param {string | null} [pinned]  the ref the page's repository links pin; a sha marks a result
 *   recorded at another commit stale
 * @returns {{ state: "passed" | "failed" | "not-run" | "stale", text: string, title: string }}
 */
export function chipLabel(path, evidence, pinned = null) {
  if (!evidence) {
    return { state: "not-run", text: "Not run in this build", title: `CI runs ${path}; this build carries no test results` };
  }
  const entry = resultFor(evidence, path);
  const at = `${evidence.sha}${evidence.dirty ? " with uncommitted changes" : ""}`;
  if (!entry) {
    return { state: "not-run", text: "Not run in this build", title: `No result for ${path} in the test run at ${at}` };
  }
  const where = evidence.ci ? "in CI" : "locally";
  const outcome = entry.pass ? "Passed" : "Failed";
  const why = entry.pass || !entry.reason ? "" : `: ${entry.reason}`;
  if (isStale(evidence, pinned)) {
    return {
      state: "stale",
      text: `${outcome} ${where} at ${short(evidence.sha)}, not this page's commit`,
      title: `${path} ${outcome.toLowerCase()} ${where} (${entry.runner}) at ${at}${why}; this page's links pin ${pinned}, so the result is for another commit than the code shown`
    };
  }
  return {
    state: entry.pass ? "passed" : "failed",
    text: `${outcome} ${where} · ${entry.runner} · ${short(evidence.sha)}`,
    title: `${path} ${outcome.toLowerCase()} ${where} (${entry.runner}) at ${at}${why}`
  };
}

/**
 * One build's stamp: labels chips and remembers what the pages showed.
 *
 * @param {object | null} evidence  a loaded docs-evidence.json, or null
 * @param {{ pinned?: string | null }} [page]  the ref the pages' repository links pin
 */
export function createStamp(evidence, { pinned = null } = {}) {
  const shown = new Map();
  return {
    evidence,
    /** The label for one chip; call it once per chip rendered. */
    chip(path) {
      const label = chipLabel(path, evidence, pinned);
      shown.set(path, label.state);
      return label;
    },
    /** Counts for a report such as docs-quality.json. */
    summary() {
      // `stale` is counted only on a build that shows one, so a report's shape is the same otherwise.
      const counts = { passed: 0, failed: 0, "not-run": 0 };
      for (const state of shown.values()) counts[state] = (counts[state] ?? 0) + 1;
      return { sha: evidence?.sha ?? null, ci: evidence?.ci ?? false, chips: shown.size, ...counts };
    },
    /**
     * Why a `--release` build must fail, or []: a chip whose test did not pass in the stamped run,
     * or evidence that is not a clean CI run of the commit being built.
     *
     * @param {{ headSha?: string | null }} [build]  the commit being built, when known
     */
    releaseProblems({ headSha = null } = {}) {
      if (shown.size === 0) return [];
      if (!evidence) {
        return [{ path: null, why: `${shown.size} Tested chip(s) and no test results: build a release with --evidence <docs-evidence.json>` }];
      }
      const problems = [];
      if (!evidence.ci) problems.push({ path: null, why: "the evidence was not recorded in CI" });
      if (evidence.dirty) problems.push({ path: null, why: "the evidence was recorded on a tree with uncommitted changes" });
      if (headSha && evidence.sha !== headSha) problems.push({ path: null, why: `the evidence is for ${evidence.sha}, the build is ${headSha}` });
      for (const [path, state] of [...shown].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
        if (state === "failed") problems.push({ path, why: `failed in the stamped run${resultFor(evidence, path).reason ? `: ${resultFor(evidence, path).reason}` : ""}` });
        else if (state === "not-run") problems.push({ path, why: "has no result in the stamped run" });
        else if (state === "stale") problems.push({ path, why: `has a result from ${evidence.sha}, and the page's links pin ${pinned}` });
      }
      return problems;
    }
  };
}
