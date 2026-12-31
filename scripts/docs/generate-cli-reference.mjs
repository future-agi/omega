#!/usr/bin/env node
/**
 * Generate docs/public-docs/reference/cli.md from the BUILT CLI.
 *
 *   node scripts/docs/generate-cli-reference.mjs            # write the page and the report
 *   node scripts/docs/generate-cli-reference.mjs --check    # exit 1 if either is out of date
 *
 * What it runs. `node packages/cli/dist/index.js --help`, `help --all`, `help --internal`, and
 * `<family> --help` for every command family that main() dispatches (read from
 * packages/cli/dist/cli-main.js, the same way packages/cli/src/cli-registered-commands.ts reads the
 * source). Each call gets its own scratch HOME and cwd under os.tmpdir(), a 20 s timeout, no inherited
 * environment (so no model credentials), OMEGA_NO_UPDATE_CHECK=1 and OMEGA_OFFLINE=1.
 *
 * What it writes.
 *   - docs/public-docs/reference/cli.md: one section per public family (a family `help --all` lists),
 *     its lines from `help --all` in a text fence, grouped by the headings `omega --help` prints, hosted
 *     surfaces badged from scripts/docs/cli-ee-families.json. Every other dispatched family gets one
 *     sentence, from scripts/docs/cli-family-summaries.json, under its heading.
 *   - scripts/docs/cli-reference.report.json: families whose `--help` did something other than print
 *     help (created files, timed out, exited non-zero, or fell back to the whole reference), families
 *     dispatched but absent from `help --all` and the reverse, and EE entries that no longer match.
 *     Defects go in the report, never on the page.
 *
 * Idempotent: the scratch paths are replaced before anything is rendered, and nothing time- or
 * machine-dependent reaches either output.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  REPO_ROOT,
  fence,
  finishOutputs,
  generatedBanner,
  inlineCode,
  parseGeneratorArgs,
  readDataFile,
  stableJson,
  tableCell,
  writeOutput
} from "./lib.mjs";

const SCRIPT = "generate-cli-reference.mjs";
const CLI_ENTRY = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");
const CLI_MAIN = path.join(REPO_ROOT, "packages", "cli", "dist", "cli-main.js");
const PAGE = path.join(REPO_ROOT, "docs", "public-docs", "reference", "cli.md");
const REPORT = path.join(REPO_ROOT, "scripts", "docs", "cli-reference.report.json");
const EE_DATA_FILE = "cli-ee-families.json";
const EXPERIMENTAL_DATA_FILE = "cli-experimental-families.json";
const INTERNAL_DATA_FILE = "cli-family-summaries.json";
const TIMEOUT_MS = 20_000;
// packages/cli/src/help-public.ts HELP_LINE_LIMIT: the longest line any help page may print.
const HELP_LINE_LIMIT = 160;
const CONCURRENCY = 4;
const NOT_FAMILIES = new Set(["--version", "-v", "version", "help", "--help", "-h"]);
// Families whose `--help` is a short first page; the reference captures their full page (`--help --all`), unchanged.
const FULL_HELP_FAMILIES = new Set(["deploy"]);
// Prose under a family's usage lines
export const FAMILY_FLAG_PAGES = {
  dev: [
    "#### Debug the Python LangGraph bridge child",
    "",
    "`omega dev --debug-port <n>` starts [debugpy](https://github.com/microsoft/debugpy) in the Python child that serves a LangGraph project, listening on `127.0.0.1:<n>`. `--wait-for-client` (only with `--debug-port`) holds the child before it imports your project and serves, with no start deadline, and releases it when a debugger attaches. Without `--debug-port` nothing listens and debugpy is not imported.",
    "",
    "- `--debug-port` takes a port from 1 to 65535 (`127.0.0.1:<n>` and `localhost:<n>` are accepted). Unlike `langgraph dev`, which binds every interface, debugpy here listens on loopback only.",
    "- debugpy must be installed in the project's Python environment (`pip install debugpy`). If it is missing, the entry shows one load error, `--debug-port needs debugpy in the project's Python environment (pip install debugpy)`.",
    "- Only one Python child listens per `omega dev` session. A reload (`--reload restart`) starts a new child that listens on the same port again.",
    "",
    "Attach from VS Code with this `launch.json` entry:",
    "",
    "```text",
    "{",
    "  \"name\": \"Attach to omega dev (Python bridge)\",",
    "  \"type\": \"debugpy\",",
    "  \"request\": \"attach\",",
    "  \"connect\": { \"host\": \"127.0.0.1\", \"port\": 5678 }",
    "}",
    "```"
  ].join("\n"),
  interrupts: [
    "#### Approve with edited arguments from the CLI",
    "",
    "Run `omega interrupts resolve <interruptId> --approve --edit <name>=<json>` (repeatable) or `--edits-file <path>` to approve a tool call or approval step with edited arguments. Values after `=` are parsed as JSON, validated against the interrupt's server-exposed schema, and sent as the full `edits` object Studio sends. See [`omega interrupts`](cli/interrupts.md) for all flags, validation refusals and `--json` fields.",
    "",
    "```text",
    "Resolved int-refund-1: approve with edits by you (local) (receipt rcpt-edit-1); run run-1 is succeeded",
    "Input      {\"order\":\"A-1001\",\"amount\":80} (as asked, before the edit)",
    "Runs with  order: A-1001",
    "           amount: 25 (edited; was 80)",
    "```",
    "",
    "With content capture off, edited argument values in the resolve response and CLI echo read `Edited value withheld (content capture off)` (`reviewer note withheld` applies only to reviewer notes and instructions).",
    "",
    "#### Read a decided interrupt and its edited arguments",
    "",
    "Run `omega interrupts get <interruptId>` with the active profile, or `omega interrupts get <interruptId> --server <url> --token-file <path>` to select the Studio server explicitly. If you get `interrupt not found`, run `omega interrupts list --status resolved --json` with the same connection and use the matching interrupt's `id`.",
    "",
    "For a refund approved with edits on a server with content capture off, look for these lines:",
    "",
    "```text",
    "Input      {\"order\":\"A-1001\",\"amount\":80} (as asked, before the edit)",
    "Resolved   approve with edits by you (local) at 2026-11-28T18:51:39.183Z (receipt receipt_686e2eaf-6e6a-43c6-b21b-209f4a2bb8ac)",
    "Runs with  amount: Edited value withheld (content capture off) (edited; was 80)",
    "           order: A-1001",
    "```",
    "",
    "- `Input` is what the request asked for before the edit.",
    "- `Resolved` marks the decision `approve with edits`. `you (local)` means the person using Studio on this machine, the actor Studio displays as `you`.",
    "- `Runs with` lists the arguments the approval sent. `Edited value withheld (content capture off)` means the Studio server is running with content capture off and withheld the new value. The [Studio Run record and decided Chat card](../components/approvals-and-hitl.md#studio-approval-cards) use the same label. `(edited; was 80)` gives the amount before the edit, not the amount sent to the tool.",
    "",
    "Run `omega interrupts get <interruptId> --json` to read the same decision in JSON. Under content capture off, `resolution.edits` carries `Edited value withheld (content capture off)` for changed arguments (`reviewer note withheld` is used for reviewer reasons and Respond instructions). For an edited approval, the top-level `editedArguments` array lists arguments in the same order as `Runs with`. Each has a `name`, `edited` and `withheld` flags, the Studio `label` for a withheld value or the raw `value` otherwise, and `was` if an edited argument had a value in the request.",
    "",
    "If an edited value holds a withheld marker and the request did not already have that value for the same argument, `get` and `resolve` send one `GET /studio/v1/info` to check capture. They treat capture as off if `capabilities` contains `content-lane-off` or, on older servers, `chat` without `call-try`. If the check fails or the response cannot be read, they treat capture as on and display the raw value. If you expected the Studio label, check the server URL and capture setting as described in [Studio content capture off](cli/dev.md#studio-content-capture-off), then retry `get`.",
    "",
    "Tool results, model replies and run outputs can still contain the edited value; see the limits in [Studio content capture off](cli/dev.md#studio-content-capture-off). To see edited values on a new decision, restart with `omega dev --content-lane=local` (keeping your other flags), approve with an edit, then run `get` for the new interrupt. Receipts written with capture off keep their sealed placeholders."
  ].join("\n"),
  threads:
    "`omega threads state`, `history`, `create`, `update`, `delete`, `prune` and `copy` administer the threads of a Studio server. `state` and `history` read, through a `--server` and `--token-file` pair, the `OMEGA_THREADS_SERVER` and `OMEGA_THREADS_TOKEN_FILE` pair, or the active profile. The five writes never use a profile: give an explicit pair or the environment pair. Each write is sent once and never retried. On `create`, `update`, `delete` and `copy`, `--idempotency-key` makes a repeat with the same key return the first answer; `prune` takes no key, because the server ignores one there. Without a key, a rerun of `create` without `--thread-id`, or of `copy`, after a lost answer can make a second thread; both say so on standard error only on a terminal, and never with `--json`. `delete` and `prune` ask first on a terminal, refuse with exit 2 off a terminal unless `--yes` is given, and with `--dry-run` list what would go and send no write; `prune` with ids reads which of them the server has, and a `prune --dry-run` that finds threads ends with the command that deletes them (`--yes` in place of `--dry-run`). `prune` takes up to 100 thread ids per request and sends a longer list in batches; `--older-than`, at most 100 years back, first lists the matching threads by id and age, oldest first. When a batch fails, the threads earlier batches deleted or skipped are printed before the error. `update` replaces the thread's metadata whole. They exit 0 when done, 1 when the server refused or could not be reached, when a `prune` batch failed, or when `prune` skipped a thread (a busy thread is named, with the server's reason, never retried), and 2 for a bad argument, before any request. With `--json` each command prints one line: `state` gives `{server, threadId, runId, status, checkpointId, phase, superstep, values, next, createdAt, interrupts}`, and with `--subgraphs` also `subgraphs` and, for a run kind that records no child state, `subgraphsUnavailable: {runKind, reason}`; `history` gives `{server, threadId, checkpoints: [{id, runId, step, phase, next, createdAt}], before}`; `create` gives `{server, created, thread: {id, name, status, createdAt, updatedAt, metadataKeys}}`, with `created` false when `--if-exists do_nothing` found the thread; `update` gives `{server, thread}` and `copy` gives `{server, copiedFrom, thread}`; `delete` gives `{server, deleted: {threadId, deletedRunIds, keptRunIds}}`, or `{server, dryRun: true, wouldDelete}` with `--dry-run`; `prune` gives `{server, dryRun: false, strategy, deleted, skipped: [{threadId, code}], prunedCount, complete}`, plus `receiptFailed` when a deleted thread's receipt was not written, and `failedBatch` (counted from 1) and `error` when `complete` is false; `prune --dry-run` gives `{server, dryRun: true, strategy, wouldDelete}`, plus `notFound` for named ids.",
  serve:
    "`omega serve` serves threads, runs, streams, state and history without hot reload or an `--inspect` option; the Studio page is served on a loopback address, or with an auth handler, unless `--no-studio` is given, and after origin and bearer-token checks only the deployment's operator can read and save node source, set and forget session model keys, use Try this call, read deploy status, start a deploy or read its token, and list and create samples: the front server refuses an app user with `403 forbidden`.",
  memory:
    "The flags behind `[options]` on the `omega memory list`, `search` and `delete` lines, `--tenancy` among them, are on [omega memory flags](../memory/cli-options.md).",
  runs:
    "`omega runs search <query>` with `--remote`, or with `--server` and `--token-file`, queries a Studio server. It exits 0 when runs match, 1 when no run matches over a complete scan, 2 for a usage or query error, and 3 when the server cannot be reached or read, or when nothing matched over an incomplete scan (a run's detail could not be read, or the scan stopped at `--max-scan`). Without a connection it is the local run-store question search, which prints a one-line hint on stderr when the question reads as a server query.",
  team: [
    "An entry's code can carry agents that are not on its team. `omega team add` puts one on the team, and the entry's other agents can ask it from the next run on, in the same project. The add is sent once and prints the server's receipt:",
    "",
    "```text",
    "Added Reviewer to the Desk team. Desk's agents can ask Reviewer.",
    "Reviewer is already on the Desk team.",
    "```",
    "",
    "An agent the entry does not carry is refused with exit 1 and the server's message: `Desk carries no agent \"ghost\". Run omega team list --entry desk to see its agents.` `omega team list` prints one line per agent:",
    "",
    "```text",
    "planner  Planner  on the team",
    "reviewer  Reviewer  not on the team · add it: omega team add reviewer --entry desk",
    "```",
    "",
    "The connection is `--server` with `--token-file`, or `OMEGA_TEAM_SERVER` with `OMEGA_TEAM_TOKEN_FILE`, or the active profile. Adding an agent needs the operator's token."
  ].join("\n"),
  deploy:
    "`omega deploy teardown`, local or remote, does not clear the Docker build cache of the Docker that built the deployment, which can still hold the project's files. To remove its unused cache, run `docker builder prune --all` using the deployment build's Docker daemon, context and builder, and answer its confirmation prompt. It removes every unused build cache entry there, other projects' included; cache still in use stays."
};

// ── Reading the dispatch ──────────────────────────────────────────────────────────────────────────

/** The text of a condition from just after its "(" to the ")" that closes it; the formatter may have set it over several lines. */
function conditionAt(source, from) {
  let depth = 1;
  let at = from;
  for (; at < source.length && depth > 0; at += 1) {
    if (source[at] === "(") depth += 1;
    else if (source[at] === ")") depth -= 1;
  }
  return source.slice(from, at - 1);
}

/**
 * The command families main() dispatches, in dispatch order. One `if (command === "a" || command ===
 * "b")` branch is one family; its first literal is the canonical name and the rest are aliases. A name
 * that is canonical for an earlier branch is not recorded again as an alias (`learn` has its own
 * branch and also appears in `learning || learn`).
 */
export function readDispatchFamilies(source) {
  const start = source.indexOf("export async function main(");
  const end = source.indexOf("throw new Error(`Unknown command: ${command}`);", start);
  if (start < 0 || end <= start) {
    throw new Error("cli-main.js no longer exposes a findable main() dispatch to read commands from");
  }
  const families = [];
  const canonical = new Set();
  const seen = new Set();
  const dispatch = source.slice(start, end);
  for (const branch of dispatch.matchAll(/^[ \t]*if\s*\((?=\s*command === ")/gm)) {
    const literals = [...conditionAt(dispatch, branch.index + branch[0].length).matchAll(/command === "([^"]+)"/g)].map((match) => match[1]);
    const names = literals.filter((name) => !NOT_FAMILIES.has(name));
    if (names.length === 0) continue;
    const [first, ...rest] = names;
    if (canonical.has(first)) continue;
    const aliases = rest.filter((name) => !canonical.has(name) && !seen.has(name));
    canonical.add(first);
    for (const name of names) seen.add(name);
    families.push({ dispatchName: first, aliases });
  }
  return families;
}

// ── Running the CLI in a sandbox of its own ───────────────────────────────────────────────────────

function listTree(root) {
  const out = [];
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
      out.push(entry.isDirectory() ? `${rel}/` : rel);
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
    }
  };
  walk(root, "");
  return out.sort();
}

function aliasesOf(dir) {
  const forms = new Set([dir]);
  try {
    forms.add(realpathSync(dir));
  } catch {
    // The directory is created before this runs; a failed realpath only loses one spelling.
  }
  return [...forms];
}

/** Replace scratch and checkout spellings only at path-token boundaries, never inside prose. */
export function sanitizer({ home, cwd, tmp, root, repoRoot = REPO_ROOT }) {
  // Letters (including Unicode), marks, digits and filename punctuation continue a path token.
  // A slash may follow a matched root, but must not precede it as part of another path.
  const pathChars = String.raw`\p{L}\p{N}\p{M}_./\\~@%+-`;
  const pairs = [
    ...aliasesOf(home).map((form) => [form, "~"]),
    ...aliasesOf(cwd).map((form) => [form, "."]),
    ...aliasesOf(tmp).map((form) => [form, "$TMPDIR"]),
    ...aliasesOf(root).map((form) => [form, "$TMPDIR"]),
    ...aliasesOf(repoRoot).map((form) => [form, "<repo>"])
  ].sort((a, b) => b[0].length - a[0].length);
  const replacements = new Map();
  for (const [from, to] of pairs) {
    // Preserve the first role's precedence when two roots share a spelling.
    if (!replacements.has(from)) replacements.set(from, to);
  }
  const alternatives = [...replacements.keys()].map((from) => from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const pattern = new RegExp(`(?<![${pathChars}])(?:${alternatives})(?=$|/|[^${pathChars}])`, "gu");
  // Match once against the original stripped text: an alias must not expose a new child token.
  return (text) => String(text)
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(pattern, (from) => replacements.get(from))
    .replace(/[ \t]+$/gm, "");
}

function scratchEnv(home, tmp) {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: tmp,
    NO_COLOR: "1",
    TERM: "dumb",
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_OFFLINE: "1",
    // Node 22 prints an ExperimentalWarning for node:sqlite on stderr and Node 26 does not; keep
    // runtime warnings out of the recorded output so CI (Node 22) and local runs agree.
    NODE_NO_WARNINGS: "1"
  };
}

function killGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** Run the built CLI once in fresh scratch dirs and describe what it did. */
/** Runs one help call of the built CLI, or of another bin `entry`, in its own scratch HOME and working directory. */
export function runCli(scratchRoot, label, args, entry = CLI_ENTRY) {
  const root = path.join(scratchRoot, label.replace(/[^A-Za-z0-9_-]/g, "_"));
  rmSync(root, { recursive: true, force: true });
  const home = path.join(root, "home");
  const cwd = path.join(root, "cwd");
  const tmp = path.join(root, "tmp");
  for (const dir of [home, cwd, tmp]) mkdirSync(dir, { recursive: true });
  const clean = sanitizer({ home, cwd, tmp, root });
  const beforeCwd = listTree(cwd);
  const beforeHome = listTree(home);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd,
      env: scratchEnv(home, tmp),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true
    });
    const stdout = [];
    const stderr = [];
    let timedOut = false;
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, TIMEOUT_MS);
    const finish = (status, signal, spawnError) => {
      clearTimeout(timer);
      // A help call must leave nothing running; anything it started dies with its group.
      killGroup(child.pid);
      const afterCwd = listTree(cwd);
      const afterHome = listTree(home);
      const before = { cwd: new Set(beforeCwd), home: new Set(beforeHome) };
      resolve({
        args,
        status,
        signal: timedOut ? "SIGKILL(timeout)" : signal,
        timedOut,
        spawnError: spawnError ? String(spawnError.message ?? spawnError) : undefined,
        stdout: clean(Buffer.concat(stdout).toString("utf8")),
        stderr: clean(Buffer.concat(stderr).toString("utf8")),
        createdInCwd: afterCwd.filter((entry) => !before.cwd.has(entry)),
        createdInHome: afterHome.filter((entry) => !before.home.has(entry))
      });
    };
    child.on("error", (error) => finish(null, null, error));
    child.on("close", (status, signal) => finish(status, signal));
  });
}

async function runPool(items, worker) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(lanes);
  return results;
}

// ── Reading help text ─────────────────────────────────────────────────────────────────────────────

const USAGE_LINE = /^\s*omega\s+([A-Za-z0-9][A-Za-z0-9-]*)/;

/** Second token of every `omega <x> …` usage line, in first-seen order. */
export function helpFamilyTokens(helpText) {
  const tokens = [];
  const seen = new Set();
  for (const line of helpText.split("\n")) {
    const match = USAGE_LINE.exec(line);
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    tokens.push(match[1]);
  }
  return tokens;
}

/**
 * The slice of the complete reference that documents one family: its usage lines plus the
 * more-indented continuation lines beneath them (the rule packages/cli/src/cli-command-help.ts uses).
 */
export function referenceSlice(fullHelp, names) {
  const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const start = new RegExp(`^\\s*omega (?:${escaped.join("|")})(\\s|$)`);
  const picked = [];
  let inCommand = false;
  for (const line of fullHelp.split("\n")) {
    if (start.test(line)) {
      inCommand = true;
      picked.push(line.replace(/^\t+/, ""));
      continue;
    }
    if (inCommand && /^\s{4,}\S/.test(line) && !/^\s*omega\s/.test(line)) {
      picked.push(line);
      continue;
    }
    inCommand = false;
  }
  return dedent(picked.filter((line, index) => picked.indexOf(line) === index || /^\s{4,}\S/.test(line)).join("\n"));
}

/**
 * `omega <command> --help` prints each usage line in full, folded at HELP_LINE_LIMIT or wrapped by hand; `omega help
 * --all` cuts a line longer than the limit to its synopsis ending in `[options]`. This puts the full line back, in any
 * family and at any indentation. A usage entry of the `--help` page is a line starting with `omega ` plus the lines
 * after it that are indented deeper or start with `[`, `--` or `<`; each prefix of the entry is a candidate, and the
 * longest candidate whose synopsis (`usageSynopsis`, from the CLI's own help-public module) is a collapsed line of
 * `slice` replaces it. A line with no match, or whose synopsis two different entries share, stays collapsed.
 * `report` (optional) receives `expanded` (the full lines) and `collapsed` (`{ line, reason }` for lines left).
 */
export function expandCollapsedUsage(slice, printed, { usageSynopsis }, report = { expanded: [], collapsed: [] }) {
  const indentOf = (line) => /^ */.exec(line)[0].length;
  const lines = String(printed).replace(/\t/g, "  ").split("\n");
  const bySynopsis = new Map();
  // An entry the page already shows in full is not a candidate: it cannot be what a collapsed line stands for.
  const onPage = new Set(String(slice).split("\n").map((line) => line.trim()));
  // A usage entry ends where its description starts: three or more spaces, or a piece that holds one.
  const usagePart = (text) => {
    const cut = text.trim().search(/\s{3,}\S/);
    return cut < 0 ? { text: text.trim(), ended: false } : { text: text.trim().slice(0, cut), ended: true };
  };
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^\s*omega\s/.test(lines[index])) continue;
    const base = indentOf(lines[index]);
    const first = usagePart(lines[index]);
    let joined = first.text;
    let ended = first.ended;
    // Pieces in brackets leave the synopsis as it is, so the longest prefix with a given synopsis is the whole usage line.
    const own = new Map([[usageSynopsis(joined), joined]]);
    while (!ended && index + 1 < lines.length) {
      const next = lines[index + 1];
      const trimmed = next.trim();
      if (trimmed.length === 0 || /^omega\s/.test(trimmed)) break;
      if (!(indentOf(next) > base || /^(\[|--|<)/.test(trimmed))) break;
      const piece = usagePart(next);
      joined += ` ${piece.text}`;
      ended = piece.ended;
      own.set(usageSynopsis(joined), joined);
      index += 1;
    }
    for (const [key, candidate] of own) if (!onPage.has(candidate)) bySynopsis.set(key, bySynopsis.has(key) && bySynopsis.get(key) !== candidate ? null : candidate);
  }
  return slice
    .split("\n")
    .map((line) => {
      if (!/ \[options\]$/.test(line) || !/^\s*omega\s/.test(line)) return line;
      const indent = /^\s*/.exec(line)[0];
      const key = line.trim();
      const full = [...bySynopsis.entries()].find(([synopsis]) => synopsis.trim() === key)?.[1];
      if (full === undefined) {
        report.collapsed.push({ line: key, reason: "no usage entry of the family's --help has this synopsis" });
        return line;
      }
      if (full === null) {
        report.collapsed.push({ line: key, reason: "two different usage entries of the family's --help have this synopsis" });
        return line;
      }
      report.expanded.push(full);
      return `${indent}${full}`;
    })
    .join("\n");
}

/** Remove the indentation every non-blank line shares. */
export function dedent(text) {
  const lines = String(text).replace(/\t/g, "  ").split("\n");
  const indents = lines.filter((line) => line.trim().length > 0).map((line) => /^ */.exec(line)[0].length);
  const common = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((line) => line.slice(common)).join("\n");
}

/** Headings of `omega --help` (`Getting started:` …) and the families listed under each. */
export function shortHelpGroups(shortHelp) {
  const groups = [];
  let current;
  for (const line of shortHelp.split("\n")) {
    const heading = /^([A-Z][^:]*):\s*$/.exec(line);
    if (heading) {
      current = { title: heading[1], tokens: [] };
      groups.push(current);
      continue;
    }
    const usage = USAGE_LINE.exec(line);
    if (current && usage && !usage[1].startsWith("<") && !current.tokens.includes(usage[1])) {
      current.tokens.push(usage[1]);
    }
  }
  return groups;
}

/** The prose paragraphs that close `help --all` (unindented lines after the last usage line). */
export function helpAllFooter(helpAll) {
  const lines = helpAll.replace(/\s+$/, "").split("\n");
  let lastUsage = -1;
  lines.forEach((line, index) => {
    if (/^\s/.test(line) && line.trim().length > 0) lastUsage = index;
  });
  return lines.slice(lastUsage + 1).join("\n").trim();
}

function mentionsFamily(text, names) {
  return names.some((name) => new RegExp(`omega ${name.replace(/[-]/g, "\\-")}(\\s|$|\\b)`, "m").test(text));
}

/**
 * Subcommand words a family's usage lines name, including alternations: `omega gateway
 * <connect|approve|status>` and `omega runtime-adapter promote|accept|reject|retire` both count.
 */
export function listedSubcommands(text, names) {
  const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const usage = new RegExp(`^\\s*omega (?:${escaped.join("|")})\\s+(\\S+)`);
  const found = new Set();
  for (const line of String(text).split("\n")) {
    const match = usage.exec(line);
    if (!match || match[1].startsWith("-")) continue;
    for (const word of match[1].replace(/^[<(\[]|[>)\]]$/g, "").split("|")) {
      if (/^[a-z][a-z0-9-]*$/.test(word)) found.add(word);
    }
  }
  return found;
}

// ── The EE data file ──────────────────────────────────────────────────────────────────────────────

export function eeFor(data, family) {
  const names = [family.name, family.dispatchName, ...family.aliases];
  const pick = (table) => names.map((name) => table?.[name]).find((value) => value !== undefined);
  return {
    family: pick(data.families),
    subcommands: pick(data.subcommands) ?? {},
    flags: pick(data.flags) ?? {},
    interactive: pick(data.interactive)
  };
}

function validateEeData(data, families, helpAll, helpByFamily) {
  const known = new Map();
  for (const family of families) {
    for (const name of [family.name, family.dispatchName, ...family.aliases]) known.set(name, family);
  }
  const problems = [];
  for (const section of ["families", "subcommands", "flags", "interactive"]) {
    for (const name of Object.keys(data[section] ?? {})) {
      if (!known.has(name)) problems.push({ section, entry: name, problem: "not a family the CLI dispatches" });
    }
  }
  for (const [name, subs] of Object.entries(data.subcommands ?? {})) {
    const family = known.get(name);
    if (!family) continue;
    const text = `${helpAll}\n${helpByFamily.get(family.name) ?? ""}`;
    const listed = listedSubcommands(text, [family.name, family.dispatchName, ...family.aliases]);
    for (const sub of Object.keys(subs)) {
      if (!listed.has(sub)) problems.push({ section: "subcommands", entry: `${name} ${sub}`, problem: "not listed in help --all or the family's --help (the CLI withholds it from help, or it was renamed)" });
    }
  }
  for (const [name, flags] of Object.entries(data.flags ?? {})) {
    const family = known.get(name);
    if (!family) continue;
    const text = `${referenceSlice(helpAll, [family.name, family.dispatchName, ...family.aliases])}\n${helpByFamily.get(family.name) ?? ""}`;
    for (const flag of Object.keys(flags)) {
      if (!text.includes(flag)) problems.push({ section: "flags", entry: `${name} ${flag}`, problem: "flag not found in the family's usage" });
    }
  }
  return problems;
}

// ── The experimental data file ────────────────────────────────────────────────────────────────────

/** A family's experimental note (`family`) and per-subcommand notes, from cli-experimental-families.json. */
export function experimentalFor(data, family) {
  const names = [family.name, family.dispatchName, ...family.aliases];
  const pick = (table) => names.map((name) => table?.[name]).find((value) => value !== undefined);
  return { family: pick(data.families), subcommands: pick(data.subcommands) ?? {} };
}

/** The Experimental column's cell: the whole command, the listed subcommands, or No. */
export function experimentalStatus(data, family) {
  const experimental = experimentalFor(data, family);
  if (experimental.family) return "The whole command";
  const subs = Object.keys(experimental.subcommands);
  return subs.length > 0 ? subs.map((sub) => inlineCode(`omega ${family.name} ${sub}`)).join(", ") : "No";
}

/** The note printed under a family's heading: one line per experimental surface. */
export function experimentalBadgeLines(data, family) {
  const experimental = experimentalFor(data, family);
  const lines = [];
  if (experimental.family) lines.push(`**Experimental.** ${experimental.family}`);
  for (const [sub, why] of Object.entries(experimental.subcommands)) {
    lines.push(`- **Experimental:** ${inlineCode(`omega ${family.name} ${sub}`)}. ${why}`);
  }
  return lines;
}

function validateExperimentalData(data, families, helpAll, helpByFamily) {
  return validateEeData({ families: data.families, subcommands: data.subcommands }, families, helpAll, helpByFamily);
}

// ── Rendering ─────────────────────────────────────────────────────────────────────────────────────

function eeBadgeLines(ee, family) {
  const lines = [];
  if (ee.family) {
    lines.push(`**Needs a hosted server.** ${ee.family}`);
  }
  const parts = [
    ...Object.entries(ee.subcommands).map(([sub, why]) => [`omega ${family.name} ${sub}`, why]),
    ...Object.entries(ee.flags).map(([flag, why]) => [`omega ${family.name} ${flag}`, why])
  ];
  for (const [surface, why] of parts) {
    lines.push(`- **Needs a hosted server:** ${inlineCode(surface)}. ${why}`);
  }
  return lines;
}

export function renderPage({ families, internal, groups, shortHelp, footer, eeData, experimentalData, summaries = {} }) {
  const out = [];
  out.push("# CLI reference", "");
  out.push(
    generatedBanner(
      SCRIPT,
      "Regenerate it after `pnpm build` with `node scripts/docs/generate-cli-reference.mjs`."
    ),
    ""
  );
  out.push(
    `\`omega\` is the terminal entry point to Omega. This page is the CLI's own help, captured by running the built CLI in this repository (\`node packages/cli/dist/index.js\`): \`omega help --all\` lists the ${families.length} public command families, and each section below shows that family's lines from it. Each call ran with an empty scratch home directory, no model credentials, \`OMEGA_NO_UPDATE_CHECK=1\` and \`OMEGA_OFFLINE=1\`. \`~\` in the usage text stands for your home directory.`,
    ""
  );
  out.push(
    "From a checkout, run the CLI as `node packages/cli/dist/index.js <command>`. The usage lines below call it `omega`. A line that ends in `[options]` has more options: `omega <command> --help` lists every option of one command.",
    ""
  );
  out.push(
    "`omega run`, every `omega release` subcommand and `omega memory list` check their flags before anything runs. A flag they do not read exits 2, and `--flag=value` is read as `--flag value`. Other usage refusals also exit 2, such as `omega workflow approve --reject` without `--reason`. A flag that takes a value needs one: given last, followed by a token that starts with `--` (another flag, or `--`), or written `--flag=` with nothing after the `=`, it exits 2 with `<command>: <flag> needs a value.` An empty value, `--flag \"\"` or `--flag=`, is refused the same way. Write a value that starts with `--` as `--flag=--value`.",
    ""
  );
  out.push(
    `**Needs a hosted server** marks a command, subcommand or flag that talks to a hosted Omega server, which this repository does not ship; it is part of the hosted Future AGI product, which the open-source packages do not include. \`omega serve\` serves a Studio project, which is a different thing. The list lives in \`scripts/docs/${EE_DATA_FILE}\`.`,
    ""
  );
  const anyExperimental = families.some((family) => experimentalStatus(experimentalData, family) !== "No");
  if (anyExperimental) {
    out.push(
      `**Experimental** marks an open-source command or subcommand that is an internal or research surface: its flags, output and exit codes may change without a deprecation period. The list lives in \`scripts/docs/${EXPERIMENTAL_DATA_FILE}\`.`,
      ""
    );
  }

  out.push("## Command families", "");
  out.push(`The ${families.length} families \`omega help --all\` lists, in the order of the sections below.`, "");
  const header = ["Command", "Aliases", "Section", "Needs a hosted server", ...(anyExperimental ? ["Experimental"] : [])];
  out.push(`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`);
  for (const family of families) {
    const ee = eeFor(eeData, family);
    const partial = [
      ...Object.keys(ee.subcommands).map((sub) => `omega ${family.name} ${sub}`),
      ...Object.keys(ee.flags).map((flag) => `omega ${family.name} ${flag}`)
    ];
    const status = ee.family ? "The whole command" : partial.length > 0 ? partial.map((surface) => inlineCode(surface)).join(", ") : "No";
    const cells = [
      `[${inlineCode(`omega ${family.name}`)}](#omega-${family.name})`,
      tableCell(family.aliases.map((alias) => inlineCode(alias)).join(", ")),
      tableCell(family.group),
      tableCell(status),
      ...(anyExperimental ? [tableCell(experimentalStatus(experimentalData, family))] : [])
    ];
    out.push(`| ${cells.join(" | ")} |`);
  }
  out.push("");

  out.push("## Top-level help", "", "`omega --help` prints:", "", fence("text", shortHelp), "");
  if (footer.length > 0) {
    out.push("`omega help --all` ends with:", "", fence("text", footer), "");
  }

  for (const group of groups) {
    out.push(`## ${group.title}`, "");
    for (const family of group.families) {
      out.push(`### ${inlineCode(`omega ${family.name}`)}`, "");
      if (summaries[family.name]) out.push(summaries[family.name], "");
      if (family.aliases.length > 0) {
        out.push(`Aliases: ${family.aliases.map((alias) => inlineCode(`omega ${alias}`)).join(", ")}.`, "");
      }
      const ee = eeFor(eeData, family);
      const badges = eeBadgeLines(ee, family);
      if (badges.length > 0) out.push(...badges, "");
      const experimentalBadges = experimentalBadgeLines(experimentalData, family);
      if (experimentalBadges.length > 0) out.push(...experimentalBadges, "");
      if (ee.interactive) {
        out.push(
          `**Interactive terminal UI.** ${ee.interactive} This page shows its usage lines from \`omega help --all\` and does not document the UI itself.`,
          ""
        );
      }
      if (family.usage.trim().length > 0) {
        out.push(fence("text", family.usage), "");
        out.push(`Source: ${inlineCode(family.usageSource)}.`, "");
        if (FAMILY_FLAG_PAGES[family.name]) out.push(FAMILY_FLAG_PAGES[family.name], "");
      } else {
        out.push("`omega help --all` has no usage line for this command.", "");
      }
    }
  }

  if (internal.length > 0) {
    out.push("## Internal and experimental commands", "");
    out.push(
      "The CLI also dispatches these families. They are benchmark, research and operator tooling that Omega's own development uses, and they are not part of the public command set: their flags, output and exit codes can change without notice. `omega <family> --help` prints one of them; `omega help --internal` lists them all.",
      ""
    );
    for (const family of internal) {
      out.push(`### ${inlineCode(`omega ${family.name}`)}`, "");
      const aliases = family.aliases.length > 0 ? ` Aliases: ${family.aliases.map((alias) => inlineCode(`omega ${alias}`)).join(", ")}.` : "";
      out.push(`${family.description ?? ""}${aliases}`.trim(), "");
    }
  }
  return `${out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "")}\n`;
}

/**
 * Runs the built CLI's help screens in a scratch HOME and working directory and sorts the dispatched
 * families into public (listed by `help --all`) and internal ones, grouped the way `help --all` groups
 * them. main() renders cli.md from it, and the API reference extractor (scripts/reference/cli) reads the
 * same capture, so both document one family list. Throws when `help --all` or `help --internal` fails.
 */
export async function captureOmegaHelp({ scratchRoot, eeData, internalData = readDataFile(INTERNAL_DATA_FILE) }) {
  const [shortRun, allRun, internalRun] = await Promise.all([
    runCli(scratchRoot, "top-help", ["--help"]),
    runCli(scratchRoot, "help-all", ["help", "--all"]),
    runCli(scratchRoot, "help-internal", ["help", "--internal"])
  ]);
  for (const [label, run] of [["help --all", allRun], ["help --internal", internalRun]]) {
    if (run.status !== 0 || run.stdout.trim().length === 0) {
      throw new Error(`${SCRIPT}: \`${label}\` failed (status ${run.status}): ${run.stderr.slice(0, 400)}`);
    }
  }
  const helpAll = allRun.stdout;
  // The complete reference: what the hosted-server and experimental data files are checked against, since
  // `help --all` leaves internal subcommands and the options behind `[options]` out.
  const helpInternal = internalRun.stdout;
  const shortHelp = shortRun.stdout.trim();
  const helpTokens = helpFamilyTokens(helpAll);
  const helpTokenSet = new Set(helpTokens);

  const dispatched = readDispatchFamilies(readFileSync(CLI_MAIN, "utf8"));
  const internalTokenSet = new Set(helpFamilyTokens(helpInternal));
  const families = dispatched.map((family) => {
    const names = [family.dispatchName, ...family.aliases];
    const name =
      names.find((candidate) => helpTokenSet.has(candidate)) ?? names.find((candidate) => internalTokenSet.has(candidate)) ?? family.dispatchName;
    const isPublic = names.some((candidate) => helpTokenSet.has(candidate));
    return { name, dispatchName: family.dispatchName, aliases: names.filter((candidate) => candidate !== name), isPublic };
  });

  const runs = await runPool(families, async (family) => {
    const ee = eeFor(eeData, family);
    if (ee.interactive) return undefined;
    return runCli(scratchRoot, `family-${family.name}`, [family.name, "--help", ...(FULL_HELP_FAMILIES.has(family.dispatchName) ? ["--all"] : [])]);
  });

  const usageHelp = await import(pathToFileURL(path.join(REPO_ROOT, "packages", "cli", "dist", "help-public.js")).href);
  const helpByFamily = new Map();
  const reportFamilies = [];
  families.forEach((family, index) => {
    const run = runs[index];
    const names = [family.name, family.dispatchName, ...family.aliases];
    const slice = referenceSlice(helpAll, names);
    if (run === undefined) {
      family.usage = slice;
      family.usageSource = "omega help --all";
      reportFamilies.push({ family: family.name, executed: false, skipped: "interactive (not run)" });
      return;
    }
    const printed = run.status === 0 && run.stdout.trim().length === 0 ? run.stderr : run.stdout;
    const fullReference =
      printed.trim().length > 0 &&
      [helpAll, helpInternal].some((reference) => printed.trim() === reference.trim() || printed.includes(reference.trim().split("\n").slice(0, 6).join("\n")));
    const executed = run.createdInCwd.length > 0 || run.createdInHome.length > 0;
    const usable = !run.timedOut && !executed && !fullReference && printed.trim().length > 0 && mentionsFamily(printed, names);
    helpByFamily.set(family.name, usable ? printed : "");
    // A public family's section is its lines from `help --all`, each long line in the full form `<family> --help` prints.
    const usageReport = { expanded: [], collapsed: [] };
    family.usage = usable ? expandCollapsedUsage(slice, printed, usageHelp, usageReport) : slice;
    family.usageSource = "omega help --all";
    const overLimit = printed.split("\n").filter((line) => line.replace(/\t/g, "  ").length > HELP_LINE_LIMIT).length;
    const signals = [];
    if (run.createdInCwd.length > 0) signals.push("created files in the working directory");
    if (run.createdInHome.length > 0) signals.push("created files in HOME");
    if (run.timedOut) signals.push(`did not exit within ${TIMEOUT_MS / 1000} s`);
    if (run.spawnError) signals.push(`spawn error: ${run.spawnError}`);
    if (run.status !== 0 && !run.timedOut) signals.push(`exited ${run.status ?? run.signal}`);
    if (fullReference) signals.push("printed the whole help --all instead of the family's help");
    if (overLimit > 0) signals.push(`printed ${overLimit} lines longer than ${HELP_LINE_LIMIT} characters`);
    if (printed.trim().length === 0) signals.push("printed nothing");
    else if (!fullReference && !mentionsFamily(printed, names)) signals.push("output never names the command");
    reportFamilies.push({
      family: family.name,
      executed: executed || run.timedOut,
      status: run.status,
      signal: run.signal ?? null,
      createdInCwd: run.createdInCwd,
      createdInHome: run.createdInHome,
      signals,
      pageSource: family.isPublic ? family.usageSource : "internal (one sentence)",
      expandedUsage: usageReport.expanded,
      collapsedUsage: usageReport.collapsed,
      ...(signals.length > 0 ? { outputHead: `${run.stdout}\n${run.stderr}`.trim().split("\n").slice(0, 8).join("\n") } : {})
    });
  });

  // Sections: the headings `omega help --all` prints, each in that listing's order, then any other
  // public family alphabetically under "More commands". Internal families get one sentence each.
  const publicFamilies = families.filter((family) => family.isPublic);
  const internal = families
    .filter((family) => !family.isPublic)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((family) => Object.assign(family, { description: internalData.families?.[family.name] }));
  const assigned = new Map();
  const headed = [];
  for (const group of shortHelpGroups(helpAll)) {
    const members = [];
    for (const token of group.tokens) {
      const family = publicFamilies.find((candidate) => [candidate.name, candidate.dispatchName, ...candidate.aliases].includes(token));
      if (family && !assigned.has(family.name)) {
        assigned.set(family.name, group.title);
        members.push(family);
      }
    }
    if (members.length > 0) headed.push({ title: group.title, families: members });
  }
  const OTHER = "More commands";
  const rest = publicFamilies.filter((family) => !assigned.has(family.name)).sort((a, b) => a.name.localeCompare(b.name));
  for (const family of publicFamilies) family.group = assigned.get(family.name) ?? OTHER;
  const groups = [...headed, { title: OTHER, families: rest }].filter((group) => group.families.length > 0);
  const ordered = groups.flatMap((group) => group.families);

  return { shortHelp, helpAll, helpInternal, helpTokens, helpTokenSet, internalTokenSet, families, publicFamilies, internal, groups, ordered, helpByFamily, reportFamilies };
}

// ── Main ──────────────────────────────────────────────────────────────────────────────────────────

async function main() {
  const options = parseGeneratorArgs(process.argv.slice(2));
  for (const required of [CLI_ENTRY, CLI_MAIN]) {
    if (!existsSync(required)) {
      process.stderr.write(`${SCRIPT}: ${path.relative(REPO_ROOT, required)} is missing; run pnpm build first\n`);
      process.exit(2);
    }
  }
  const eeData = readDataFile(EE_DATA_FILE);
  const experimentalData = readDataFile(EXPERIMENTAL_DATA_FILE);
  const internalData = readDataFile(INTERNAL_DATA_FILE);
  // A folder of its own: a second run at the same time must not delete this one's.
  const scratchRoot = mkdtempSync(path.join(os.tmpdir(), "omega-cli-reference-"));

  let capture;
  try {
    capture = await captureOmegaHelp({ scratchRoot, eeData, internalData });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
  const { shortHelp, helpAll, helpInternal, helpTokens, internalTokenSet, families, publicFamilies, internal, groups, ordered, helpByFamily, reportFamilies } = capture;

  const dispatchedNames = new Set(families.flatMap((family) => [family.name, family.dispatchName, ...family.aliases]));
  const eeProblems = validateEeData(eeData, families, helpInternal, helpByFamily);
  const experimentalProblems = validateExperimentalData(experimentalData, families, helpInternal, helpByFamily);
  const internalProblems = [
    ...internal.filter((family) => !family.description).map((family) => ({ entry: family.name, problem: "internal family with no sentence" })),
    ...Object.keys(internalData.families ?? {})
      .filter((name) => !families.some((family) => [family.name, family.dispatchName, ...family.aliases].includes(name)))
      .map((name) => ({ entry: name, problem: "not a family the CLI dispatches" }))
  ];
  const executedInsteadOfHelp = reportFamilies.filter((entry) => entry.executed).map((entry) => entry.family);
  const helpDefects = reportFamilies.filter((entry) => (entry.signals ?? []).length > 0).map((entry) => entry.family);
  const eeLabelled = families.filter((family) => {
    const ee = eeFor(eeData, family);
    return ee.family || Object.keys(ee.subcommands).length > 0 || Object.keys(ee.flags).length > 0;
  });

  const report = {
    generator: `scripts/docs/${SCRIPT}`,
    cli: "packages/cli/dist/index.js",
    heuristic:
      "A family's `--help` counts as EXECUTED when it creates files in its scratch working directory or scratch HOME, or does not exit within the timeout. Other signals (non-zero exit, printing the whole reference, never naming the command, a line over the help line limit) are listed per family. The page shows each public family's slice of `help --all`, and one sentence for each internal family.",
    counts: {
      families: families.length,
      publicFamilies: publicFamilies.length,
      internalFamilies: internal.length,
      familiesWithAliases: families.filter((family) => family.aliases.length > 0).length,
      eeLabelledFamilies: eeLabelled.length,
      eeWholeFamilies: families.filter((family) => eeFor(eeData, family).family).length,
      interactiveListedNotRun: families.filter((family) => eeFor(eeData, family).interactive).length,
      experimentalFamilies: families.filter((family) => experimentalStatus(experimentalData, family) !== "No").length,
      executedInsteadOfHelp: executedInsteadOfHelp.length,
      familiesWithHelpDefects: helpDefects.length
    },
    executedInsteadOfHelp,
    familiesWithHelpDefects: helpDefects,
    internalFamilies: internal.map((family) => family.name),
    dispatchedButNotInHelpInternal: families.filter((family) => ![family.name, family.dispatchName, ...family.aliases].some((name) => internalTokenSet.has(name))).map((family) => family.name),
    inHelpAllButNotDispatched: helpTokens.filter((token) => !dispatchedNames.has(token)),
    eeDataProblems: eeProblems,
    experimentalDataProblems: experimentalProblems,
    internalDataProblems: internalProblems,
    families: reportFamilies
  };

  const page = renderPage({ families: ordered, internal, groups, shortHelp, footer: helpAllFooter(helpAll), eeData, experimentalData, summaries: internalData.families ?? {} });
  rmSync(scratchRoot, { recursive: true, force: true });

  const outputs = [writeOutput(PAGE, page, options), writeOutput(REPORT, stableJson(report), options)];
  finishOutputs(
    SCRIPT,
    outputs,
    options,
    `${families.length} families (${publicFamilies.length} public, ${internal.length} internal), ${eeLabelled.length} hosted-labelled (${report.counts.eeWholeFamilies} whole-family), ${executedInsteadOfHelp.length} executed instead of printing help, ${helpDefects.length} with help defects, ${internalProblems.length} internal-list problems`
  );
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith(SCRIPT)) {
  await main();
}
