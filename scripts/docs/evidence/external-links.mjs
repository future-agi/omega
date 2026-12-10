#!/usr/bin/env node
/**
 * The weekly docs link job (.github/workflows/docs-links.yml; docs spec A4.12 G6): fetch every
 * external link in the public docs, and flag every "Checked on" date older than 90 days in a
 * comparison table (E9). It writes the body of the one tracking issue the workflow opens, updates
 * or closes. It makes network calls, so it never runs on a pull request and is never a docs gate.
 *
 *     node scripts/docs/evidence/external-links.mjs                       # check, print the report
 *     node scripts/docs/evidence/external-links.mjs --list                # no network: what would be checked
 *     node scripts/docs/evidence/external-links.mjs --body-file issue.md --json report.json
 *
 *   --paths <file|dir>      Markdown to read instead of the public docs (repeatable)
 *   --skip <url prefix>     never fetch URLs under this prefix (repeatable; the repository itself is
 *                           always skipped while it is not public: the site's link gate checks those)
 *   --today <YYYY-MM-DD>    the date "Checked on" ages are measured from (default: today, UTC)
 *   --max-age-days <n>      a "Checked on" date older than this is stale (default 90)
 *   --timeout-ms <n>        per request (default 20000); --concurrency <n> (default 8, 2 per host)
 *   --body-file <file>      write the issue body there instead of printing it; --json <file> the data
 *   --sha <sha>             the commit the report names (default: $GITHUB_SHA, else git HEAD)
 *
 * Exit 0: nothing to fix. Exit 1: a broken link (404, 410 or another 4xx after a GET retry), or a
 * "Checked on" cell that is stale or has no date. Exit 2: the job itself failed. A link whose site
 * refuses automated requests (401, 403, 429) or does not answer (timeout, 5xx twice) is listed as
 * "not verified" and does not fail the job: it says nothing either way about the page.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkedOnRows, externalLinks, skipReason } from "./_markdown-links.mjs";
import { expandGlob } from "./collect.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const REPO_URL = "https://github.com/future-agi/omega";
const USER_AGENT = "omega-docs-link-check/1 (weekly external link check of the Omega docs)";
const DAY_MS = 86_400_000;

/**
 * The public Markdown: what the site renders (docs/public-docs, the INCLUDEd trees and root files),
 * plus the cookbook and package READMEs and the agent skills, which readers meet on GitHub.
 * Directories starting with `_` or `.` are skipped, as the site builder skips them.
 */
export const PUBLIC_DOCS = [
  "docs/public-docs",
  "docs/developer-guide/*.md",
  "docs/memory/*.md",
  "docs/adr/*.md",
  "docs/OPEN-CORE-BOUNDARY.md",
  "README.md",
  "CONTRIBUTING.md",
  "ARCHITECTURE.md",
  "SECURITY.md",
  "examples/cookbook/README.md",
  "examples/cookbook/*/README.md",
  "packages/*/README.md",
  "skills"
];

function markdownUnder(root, relative) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(path.join(root, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name.startsWith(".") || entry.name.startsWith("_") || entry.name === "node_modules") continue;
      const child = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile() && entry.name.endsWith(".md")) out.push(child);
    }
  };
  walk(relative);
  return out;
}

/** Repo-relative Markdown files for a list of files, directories and globs (`*` within one segment). */
export function resolveSources(root, specs) {
  const files = new Set();
  for (const spec of specs) {
    const clean = spec.replace(/\/+$/, "");
    if (clean.includes("*")) {
      for (const file of expandGlob(root, clean)) if (file.endsWith(".md")) files.add(file);
      continue;
    }
    let stat;
    try {
      stat = statSync(path.join(root, clean));
    } catch {
      continue;
    }
    if (stat.isDirectory()) for (const file of markdownUnder(root, clean)) files.add(file);
    else if (clean.endsWith(".md")) files.add(clean);
  }
  return [...files].sort();
}

/** Read the pages: every external link (by URL, with where it appears) and every "Checked on" row. */
export function scan(root, files, { skip = [] } = {}) {
  const links = new Map();
  const skipped = new Map();
  const checkedOn = [];
  for (const file of files) {
    const markdown = readFileSync(path.join(root, file), "utf8");
    for (const { url, line } of externalLinks(markdown)) {
      const why = skipReason(url, skip);
      const target = why ? skipped : links;
      if (!target.has(url)) target.set(url, { url, why, where: [] });
      target.get(url).where.push(`${file}:${line}`);
    }
    for (const row of checkedOnRows(markdown)) checkedOn.push({ file, ...row });
  }
  return { files, links: [...links.values()], skipped: [...skipped.values()], checkedOn };
}

/** Age findings for "Checked on" rows: a missing date, or one older than `maxAgeDays` before `today`. */
export function staleRows(rows, { today, maxAgeDays }) {
  const now = Date.parse(`${today}T00:00:00Z`);
  const out = [];
  for (const row of rows) {
    if (!row.date) {
      out.push({ ...row, problem: "no date", ageDays: null });
      continue;
    }
    const ageDays = Math.floor((now - Date.parse(`${row.date}T00:00:00Z`)) / DAY_MS);
    if (!Number.isFinite(ageDays)) out.push({ ...row, problem: `unreadable date ${row.date}`, ageDays: null });
    else if (ageDays > maxAgeDays) out.push({ ...row, problem: `older than ${maxAgeDays} days`, ageDays });
  }
  return out;
}

/** One request; the body is never read. */
async function request(url, method, { timeoutMs, fetchImpl }) {
  const response = await fetchImpl(url, {
    method,
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml,*/*;q=0.8" }
  });
  try {
    await response.body?.cancel();
  } catch {
    // already closed
  }
  return response.status;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Check one URL: HEAD, then GET when HEAD is refused or fails (many servers mishandle HEAD), and one
 * retry after a network error or a 5xx.
 *
 * @returns {Promise<{ result: "ok" | "broken" | "unverified", status: number | null, detail: string }>}
 */
export async function checkUrl(url, { timeoutMs = 20_000, fetchImpl = fetch, retryDelayMs = 2_000 } = {}) {
  const target = url.split("#")[0];
  let last = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await sleep(retryDelayMs);
    try {
      let status = await request(target, "HEAD", { timeoutMs, fetchImpl });
      if (status >= 400) status = await request(target, "GET", { timeoutMs, fetchImpl });
      if (status < 400) return { result: "ok", status, detail: String(status) };
      if ([401, 403, 407, 429, 451].includes(status)) return { result: "unverified", status, detail: `${status}: the site refuses automated requests` };
      if (status < 500) return { result: "broken", status, detail: String(status) };
      last = { result: "unverified", status, detail: `${status} twice: the site did not answer` };
    } catch (error) {
      const code = error?.cause?.code ?? error?.name ?? "error";
      last = { result: "unverified", status: null, detail: `${code === "TimeoutError" ? `no answer in ${timeoutMs / 1000} s` : code}, twice` };
    }
  }
  return last;
}

/** Check every link, at most `concurrency` at once and `perHost` per host. */
export async function checkAll(links, { concurrency = 8, perHost = 2, ...options } = {}) {
  const hosts = new Map();
  const queue = [...links];
  const results = new Map();
  const hostOf = (url) => new URL(url).host;
  const worker = async () => {
    while (queue.length > 0) {
      const index = queue.findIndex((link) => (hosts.get(hostOf(link.url)) ?? 0) < perHost);
      if (index === -1) {
        await sleep(25);
        continue;
      }
      const [link] = queue.splice(index, 1);
      const host = hostOf(link.url);
      hosts.set(host, (hosts.get(host) ?? 0) + 1);
      try {
        results.set(link.url, { ...link, ...(await checkUrl(link.url, options)) });
      } finally {
        hosts.set(host, hosts.get(host) - 1);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, links.length)) }, worker));
  return links.map((link) => results.get(link.url));
}

const where = (list) => list.slice(0, 4).map((at) => `\`${at}\``).join(", ") + (list.length > 4 ? ` and ${list.length - 4} more` : "");
const cell = (text) => String(text).replace(/\|/g, "\\|");

/** The tracking issue's body. */
export function reportBody({ scanned, checked, stale, sha, today, maxAgeDays, runUrl }) {
  const broken = checked.filter((link) => link.result === "broken");
  const unverified = checked.filter((link) => link.result === "unverified");
  const lines = [
    "<!-- omega-docs-links-report -->",
    "## Docs: external links and \"Checked on\" dates",
    "",
    `Checked ${checked.length} external link(s) in ${scanned.files.length} page(s) and ${scanned.checkedOn.length} "Checked on" date(s)` +
      ` at \`${sha ?? "unknown"}\` on ${today}${runUrl ? ` ([run](${runUrl}))` : ""}.` +
      ` ${scanned.skipped.length} link(s) were not fetched (loopback, example or templated hosts, and the repository itself).`,
    ""
  ];
  lines.push(`### Broken links (${broken.length})`, "");
  if (broken.length === 0) lines.push("None.", "");
  else lines.push("| Link | Status | Where |", "| --- | --- | --- |", ...broken.map((link) => `| ${cell(link.url)} | ${link.status} | ${where(link.where)} |`), "");
  lines.push(`### "Checked on" dates to re-check (${stale.length})`, "");
  if (stale.length === 0) lines.push(`None: every "Checked on" date is at most ${maxAgeDays} days old.`, "");
  else {
    lines.push("| Where | Row | Checked on | Problem |", "| --- | --- | --- | --- |");
    for (const row of stale) lines.push(`| \`${row.file}:${row.line}\` | ${cell(row.label)} | ${cell(row.date ?? row.cell ?? "")} | ${row.problem}${row.ageDays !== null ? ` (${row.ageDays} days)` : ""} |`);
    lines.push("", "Re-read each row against the competitor doc it links, then update the date.", "");
  }
  if (unverified.length > 0) {
    lines.push(`<details><summary>Not verified (${unverified.length}): the site refused an automated request or did not answer</summary>`, "");
    lines.push("| Link | Result | Where |", "| --- | --- | --- |", ...unverified.map((link) => `| ${cell(link.url)} | ${cell(link.detail)} | ${where(link.where)} |`), "", "</details>", "");
  }
  lines.push("Reproduce locally: `node scripts/docs/evidence/external-links.mjs` (add `--list` to see what is checked without fetching).");
  return `${lines.join("\n")}\n`;
}

function parse(argv) {
  const options = { paths: [], skip: [], maxAgeDays: 90, timeoutMs: 20_000, concurrency: 8 };
  const takes = { "--paths": "paths", "--skip": "skip", "--today": "today", "--max-age-days": "maxAgeDays", "--timeout-ms": "timeoutMs", "--concurrency": "concurrency", "--body-file": "bodyFile", "--json": "json", "--sha": "sha" };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--list") options.list = true;
    else if (flag === "--help" || flag === "-h") options.help = true;
    else if (flag in takes) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
      const key = takes[flag];
      if (Array.isArray(options[key])) options[key].push(value);
      else options[key] = ["maxAgeDays", "timeoutMs", "concurrency"].includes(key) ? Number(value) : value;
      index += 1;
    } else throw new Error(`unknown argument ${flag} (see --help)`);
  }
  for (const key of ["maxAgeDays", "timeoutMs", "concurrency"]) if (!Number.isInteger(options[key]) || options[key] < 1) throw new Error(`--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} needs a whole number of 1 or more`);
  if (options.today !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(options.today)) throw new Error("--today needs YYYY-MM-DD");
  return options;
}

/** The commit `root` is at, or null outside a git checkout. */
function gitHead(root) {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

function write(file, text) {
  const target = path.resolve(file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, text);
}

export async function main(argv, { root = REPO, env = process.env, fetchImpl = fetch, stdout = process.stdout, stderr = process.stderr } = {}) {
  let options;
  try {
    options = parse(argv);
  } catch (error) {
    stderr.write(`${error.message}\n`);
    return 2;
  }
  if (options.help) {
    stdout.write(readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0].replace(/^#!.*\n\/\*\*\n?/, "").replace(/^ \* ?/gm, "").trimEnd() + "\n");
    return 0;
  }
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  const files = resolveSources(root, options.paths.length > 0 ? options.paths : PUBLIC_DOCS);
  if (files.length === 0) {
    stderr.write("no Markdown files to read\n");
    return 2;
  }
  const scanned = scan(root, files, { skip: [REPO_URL, ...options.skip] });
  const stale = staleRows(scanned.checkedOn, { today, maxAgeDays: options.maxAgeDays });
  if (options.list) {
    for (const link of scanned.links) stdout.write(`check  ${link.url}  (${where(link.where).replace(/`/g, "")})\n`);
    for (const link of scanned.skipped) stdout.write(`skip   ${link.url}  ${link.why}\n`);
    for (const row of scanned.checkedOn) stdout.write(`dated  ${row.file}:${row.line}  ${row.label}  ${row.date ?? "(no date)"}\n`);
    stdout.write(`${scanned.links.length} to check, ${scanned.skipped.length} skipped, ${scanned.checkedOn.length} "Checked on" row(s), ${stale.length} stale, in ${files.length} file(s)\n`);
    return stale.length > 0 ? 1 : 0;
  }
  const checked = await checkAll(scanned.links, { concurrency: options.concurrency, timeoutMs: options.timeoutMs, fetchImpl });
  const runUrl = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : null;
  const sha = options.sha ?? env.GITHUB_SHA ?? gitHead(root);
  const body = reportBody({ scanned, checked, stale, sha, today, maxAgeDays: options.maxAgeDays, runUrl });
  const broken = checked.filter((link) => link.result === "broken");
  const findings = broken.length + stale.length;
  if (options.bodyFile) write(options.bodyFile, body);
  if (options.json) {
    write(options.json, `${JSON.stringify({ today, sha, findings, files: files.length, links: checked, skipped: scanned.skipped, checkedOn: scanned.checkedOn, stale }, null, 2)}\n`);
  }
  if (!options.bodyFile) stdout.write(body);
  const unverified = checked.length - broken.length - checked.filter((link) => link.result === "ok").length;
  stderr.write(`docs links: ${checked.length} checked, ${broken.length} broken, ${unverified} not verified, ${stale.length} "Checked on" to re-check\n`);
  return findings > 0 ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`docs link check failed: ${error?.stack ?? error}\n`);
      process.exitCode = 2;
    }
  );
}
