#!/usr/bin/env node
/**
 * Merge the docs test runners' results into docs-evidence.json, the file the site build stamps its
 * "Tested" chips from (docs spec A4.6 item 10; the schema is in stamp.mjs).
 *
 *     node scripts/docs/evidence/collect.mjs \
 *       --results "$RUNNER_TEMP/docs-results/cookbooks.json" \
 *       --results "$RUNNER_TEMP/docs-results/snippets.json" \
 *       --passed-step "check:guide-examples=docs/developer-guide/examples/run-all.mjs,docs/developer-guide/examples/0*.mjs" \
 *       --out "$RUNNER_TEMP/docs-evidence.json"
 *
 *   --results <file>        a runner's `--results` output: [{ file, runner, pass, durationMs, reason? }]
 *                           (examples/cookbook/run-all.mjs, scripts/docs/run-snippets.mjs). Repeatable.
 *   --passed-step <spec>    `<runner>=<glob>[,<glob>...]`: a CI step that already passed and writes no
 *                           results file; every repo file the globs match is recorded as passed by it.
 *                           `*` matches within one path segment. A glob that matches nothing fails.
 *   --sha <sha>             the commit the tests ran at (default: `git rev-parse HEAD`)
 *   --out <file>            where to write docs-evidence.json (required)
 *   --check                 exit 1 when any recorded result failed (after writing --out)
 *
 * A malformed or missing results file fails with exit 2: a runner that crashed before writing must
 * not read as "nothing to report". A file recorded twice with different outcomes counts as failed.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EVIDENCE_SCHEMA, evidenceProblems } from "./stamp.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** Problems with one results file's entries, each naming the entry. */
export function resultsProblems(entries) {
  if (!Array.isArray(entries)) return ["is not a JSON array"];
  const problems = [];
  entries.forEach((entry, index) => {
    const at = `entry ${index}`;
    if (!isObject(entry)) return problems.push(`${at} is not an object`);
    if (typeof entry.file !== "string" || entry.file === "") problems.push(`${at}: file must be a non-empty string`);
    else if (path.posix.isAbsolute(entry.file) || /^[A-Za-z]:/.test(entry.file) || entry.file.split("/").includes("..") || entry.file.includes("\\")) {
      problems.push(`${at}: file ${JSON.stringify(entry.file)} is not a repo-relative path`);
    }
    if (typeof entry.runner !== "string" || entry.runner === "") problems.push(`${at}: runner must be a non-empty string`);
    if (typeof entry.pass !== "boolean") problems.push(`${at}: pass must be true or false`);
    if (entry.durationMs !== null && !(Number.isFinite(entry.durationMs) && entry.durationMs >= 0)) problems.push(`${at}: durationMs must be a number of 0 or more, or null`);
    if (entry.reason !== undefined && typeof entry.reason !== "string") problems.push(`${at}: reason must be a string`);
  });
  return problems;
}

/** Repo files a `*`-only glob matches, sorted. `*` stays inside one path segment. */
export function expandGlob(root, glob) {
  const segments = glob.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0 || segments.includes("..")) throw new Error(`--passed-step glob ${JSON.stringify(glob)} is not a repo-relative path`);
  const matcher = (segment) => new RegExp(`^${segment.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`);
  let found = [""];
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1;
    const next = [];
    for (const base of found) {
      let names;
      try {
        names = segment.includes("*") ? readdirSync(path.join(root, base)).filter((name) => matcher(segment).test(name)) : [segment];
      } catch {
        continue;
      }
      for (const name of names) {
        const relative = base ? `${base}/${name}` : name;
        try {
          const stat = statSync(path.join(root, relative));
          if (last ? stat.isFile() : stat.isDirectory()) next.push(relative);
        } catch {
          // not there
        }
      }
    }
    found = next;
  });
  return found.sort();
}

/** `check:guide-examples=a.mjs,dir/0*.mjs` → { runner, files } */
export function parsePassedStep(spec, root = REPO) {
  const at = spec.indexOf("=");
  if (at <= 0 || at === spec.length - 1) throw new Error(`--passed-step ${JSON.stringify(spec)} must be <runner>=<glob>[,<glob>...]`);
  const runner = spec.slice(0, at);
  const files = [];
  for (const glob of spec.slice(at + 1).split(",")) {
    const matched = expandGlob(root, glob.trim());
    if (matched.length === 0) throw new Error(`--passed-step ${runner}: ${JSON.stringify(glob)} matches no file`);
    files.push(...matched);
  }
  return { runner, files: [...new Set(files)].sort() };
}

/**
 * Merge results into an evidence object.
 *
 * @param {{ results: Array<{ source: string, entries: object[] }>, passedSteps?: Array<{ runner: string, files: string[] }>,
 *   sha: string, dirty?: boolean, ci?: boolean, runUrl?: string | null, createdAt?: string }} input
 */
export function collectEvidence({ results, passedSteps = [], sha, dirty = false, ci = false, runUrl = null, createdAt = new Date().toISOString() }) {
  const files = new Map();
  const add = (entry) => {
    const record = { runner: entry.runner, pass: entry.pass, durationMs: entry.durationMs ?? null, ...(entry.reason ? { reason: entry.reason } : {}) };
    const seen = files.get(entry.file);
    if (!seen) return files.set(entry.file, record);
    if (seen.pass !== record.pass) {
      files.set(entry.file, { runner: seen.runner, pass: false, durationMs: seen.durationMs, reason: `conflicting results: ${seen.runner} ${seen.pass ? "passed" : "failed"}, ${record.runner} ${record.pass ? "passed" : "failed"}` });
    }
  };
  for (const { entries } of results) for (const entry of entries) add(entry);
  for (const step of passedSteps) for (const file of step.files) add({ file, runner: step.runner, pass: true, durationMs: null });

  const sorted = [...files].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([file, entry]) => ({ file, ...entry }));
  const runners = {};
  for (const entry of sorted) {
    runners[entry.runner] ??= { entries: 0, passed: 0, failed: 0 };
    runners[entry.runner].entries += 1;
    runners[entry.runner][entry.pass ? "passed" : "failed"] += 1;
  }
  const evidence = {
    schema: EVIDENCE_SCHEMA,
    sha,
    dirty,
    ci,
    createdAt,
    runUrl,
    runners: Object.fromEntries(Object.entries(runners).sort(([left], [right]) => (left < right ? -1 : 1))),
    results: sorted
  };
  const problems = evidenceProblems(evidence);
  if (problems.length > 0) throw new Error(`collected evidence is malformed: ${problems.join("; ")}`);
  return evidence;
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function parse(argv) {
  const options = { results: [], passedSteps: [], check: false };
  const takes = { "--results": "results", "--passed-step": "passedSteps", "--sha": "sha", "--out": "out" };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--check") options.check = true;
    else if (flag === "--help" || flag === "-h") options.help = true;
    else if (flag in takes) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
      if (Array.isArray(options[takes[flag]])) options[takes[flag]].push(value);
      else options[takes[flag]] = value;
      index += 1;
    } else throw new Error(`unknown argument ${flag} (see --help)`);
  }
  return options;
}

const USAGE =
  "Merge docs test results into docs-evidence.json.\n\n" +
  "  node scripts/docs/evidence/collect.mjs --results <file> [--results <file> ...]\n" +
  "    [--passed-step <runner>=<glob>[,<glob>...]] [--sha <sha>] --out <file> [--check]\n";

export function main(argv, { env = process.env, cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr } = {}) {
  let options;
  try {
    options = parse(argv);
    if (options.help) {
      stdout.write(USAGE);
      return 0;
    }
    if (!options.out) throw new Error("--out <file> is required");
    if (options.results.length === 0 && options.passedSteps.length === 0) throw new Error("nothing to collect: pass --results or --passed-step");
  } catch (error) {
    stderr.write(`${error.message}\n${USAGE}`);
    return 2;
  }
  try {
    const results = options.results.map((file) => {
      let entries;
      try {
        entries = JSON.parse(readFileSync(path.resolve(cwd, file), "utf8"));
      } catch (error) {
        throw new Error(`results file ${file}: ${error.code === "ENOENT" ? "does not exist (did its runner crash before writing it?)" : error.message}`);
      }
      const problems = resultsProblems(entries);
      if (problems.length > 0) throw new Error(`results file ${file}: ${problems.slice(0, 5).join("; ")}`);
      return { source: file, entries };
    });
    const passedSteps = options.passedSteps.map((spec) => parsePassedStep(spec, REPO));
    // dirty: the tree the tests ran on is not exactly `sha` (uncommitted changes, or --sha names
    // another commit). Without git, --sha is taken as given.
    let head = null;
    try {
      head = { sha: git(["rev-parse", "HEAD"], REPO), changed: git(["status", "--porcelain"], REPO) !== "" };
    } catch (error) {
      if (!options.sha) throw new Error(`cannot read the commit from git (${error.message.split("\n")[0]}); pass --sha`);
    }
    const sha = options.sha ?? head.sha;
    const dirty = head !== null && (head.changed || head.sha !== sha);
    const ci = env.GITHUB_ACTIONS === "true" || env.CI === "true";
    const runUrl = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : null;
    const evidence = collectEvidence({ results, passedSteps, sha, dirty, ci, runUrl });
    const out = path.resolve(cwd, options.out);
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(evidence, null, 2)}\n`);
    const summary = Object.entries(evidence.runners).map(([runner, count]) => `${runner} ${count.passed}/${count.entries}`).join(", ");
    stdout.write(`docs evidence: ${evidence.results.length} file(s) (${summary}) at ${sha.slice(0, 12)}${dirty ? " (uncommitted changes)" : ""} -> ${options.out}\n`);
    const failed = evidence.results.filter((entry) => !entry.pass);
    for (const entry of failed) stdout.write(`FAIL  ${entry.file}  (${entry.runner})${entry.reason ? `  ${entry.reason}` : ""}\n`);
    return options.check && failed.length > 0 ? 1 : 0;
  } catch (error) {
    stderr.write(`${error.message}\n`);
    return 2;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
