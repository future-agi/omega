// `omega --help` and a family's `--help` load only what they print (#12848, startup slice 2). Every case starts the
// BUILT bin (dist/index.js) as its own process with a test-only `--import` preload that registers a module resolve hook
// and records each resolved URL, with its specifier and importer, to a file. A preload makes the bin take its full path
// (slice 1's `--version` fast path stands down for any node flag), which is the path measured here: index.ts, the
// PREWARM imports, cli-main.js and whatever `main()` imports for the command.
//
// The heavy subgraphs named in the slice-2 plan (results t12-startup-slice2-writer.md section 1) must not be loaded by
// `omega --help` or `omega runs --help`. A failure prints the importer chain of every offending URL, so the first rig run
// names each leak. The timing case is a regression guard against the base's median (see its constant); the 300 ms and
// 600 ms targets are measured on the rig and are slice 3's.
//
// Help bytes: no existing test pins every family's `--help` output byte for byte (cli-main-help.test.ts pins -h equal to
// --help, dev's usage line, and a few families' content). The last case compares each family's output with a fixture
// generated on the rig from the BASE build: run this file once on the base code (7db51e19) with this test file added and
// OMEGA_STARTUP_HELP_BYTES_WRITE=1, which writes startup-module-graph.help-bytes.json beside this file (each page's text,
// with the run's scratch folder written as <scratch>); commit it. Without the fixture, a local comparison skips and CI fails.
import { execFile, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = process.env["OMEGA_STARTUP_CLI_UNDER_TEST"] ?? path.resolve(HERE, "../dist/index.js");
const HELP_BYTES_FIXTURE = path.join(HERE, "startup-module-graph.help-bytes.json");
const TIMEOUT_MS = 180_000;

/**
 * The heavy subgraphs, as substrings of a resolved file URL (workspace packages resolve to their real path,
 * packages/<name>/dist/...; the `node_modules/@omega/<name>/` form covers a layout that keeps the link).
 */
const HEAVY_SUBGRAPHS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["chat/TUI", [
    "/packages/cli/dist/chat-command.js",
    "/packages/cli/dist/chat-command/",
    "/packages/cli/dist/chat/tui/",
    "/packages/cli/dist/code-worker-command.js",
    "/node_modules/ink/",
    "/node_modules/react/"
  ]],
  ["studio/dev", [
    "/packages/studio/",
    "/node_modules/@omega/studio/",
    "/packages/agent-server/",
    "/node_modules/@omega/agent-server/",
    "/packages/cli/dist/dev/"
  ]],
  ["bench", [
    "/packages/bench/",
    "/node_modules/@omega/bench/",
    "/packages/cli/dist/bench-official-command.js",
    "/packages/cli/dist/bench-official-campaign-command.js",
    "/packages/cli/dist/bench-docker-command.js",
    "/packages/cli/dist/bench-schedule-command.js",
    "/packages/cli/dist/bench-readiness-command.js",
    "/packages/cli/dist/bench-repair-artifacts-command.js",
    "/packages/cli/dist/bench-run-stores.js",
    "/packages/cli/dist/bench-submission-command.js",
    "/packages/cli/dist/bench-sia-command.js",
    "/packages/cli/dist/bench-tau-command.js"
  ]],
  ["harness/agents", [
    "/packages/agent-harness/",
    "/node_modules/@omega/agent-harness/"
  ]]
];

/**
 * The most distinct files `omega --help` may load. The brief counts about 2,844 .js files in dist (a file count, not a
 * measured load count). This ceiling is that figure less the three heavy workspace packages' own non-test source files
 * (studio 344, agent-harness 123, bench 90: 557), rounded to 2,400. Measured since then: 2,390 files, and 2,407 with
 * 17 small modules that were split out of files of core and the CLI. Core is loaded whole, so its number of files grows
 * with each split and its weight does not; the time of the start is guarded by a case of its own below.
 */
const MAX_HELP_FILES = 2_450;

/** The preload: registers a resolve hook (in-thread registerHooks when Node has it, else the off-thread register). */
const PRELOAD = `import { appendFileSync } from "node:fs";
import * as nodeModule from "node:module";
const out = process.env.OMEGA_GRAPH_OUT;
const note = (specifier, parentURL, url) => appendFileSync(out, JSON.stringify([specifier, parentURL ?? "", url]) + "\\n");
const registerHooks = nodeModule.registerHooks;
if (typeof registerHooks === "function") {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      note(specifier, context.parentURL, resolved.url);
      return resolved;
    }
  });
} else {
  nodeModule.register(new URL("./graph-hooks.mjs", import.meta.url).href);
}
`;

const OFF_THREAD_HOOKS = `import { appendFileSync } from "node:fs";
export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  appendFileSync(process.env.OMEGA_GRAPH_OUT, JSON.stringify([specifier, context.parentURL ?? "", resolved.url]) + "\\n");
  return resolved;
}
`;

interface Edge {
  readonly specifier: string;
  readonly parent: string;
  readonly url: string;
}

let dir: string;
let preload: string;
let runs = 0;

beforeAll(() => {
  expect(existsSync(CLI), `build @omega/cli and its dependencies first: ${CLI}`).toBe(true);
  dir = mkdtempSync(path.join(tmpdir(), "omega-startup-graph-"));
  preload = path.join(dir, "graph-preload.mjs");
  writeFileSync(preload, PRELOAD, "utf8");
  writeFileSync(path.join(dir, "graph-hooks.mjs"), OFF_THREAD_HOOKS, "utf8");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function environment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, HOME: dir, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", OMEGA_ALLOW_INTRINSIC_MUTATION: "", NODE_OPTIONS: "", ...extra };
}

/** The bin with no node flag: what an operator runs. */
function plain(args: readonly string[]): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8", timeout: 90_000, env: environment() });
}

/** The bin under the recording preload: its output and every resolve it made. */
function recorded(args: readonly string[]): { readonly run: SpawnSyncReturns<string>; readonly edges: readonly Edge[] } {
  runs += 1;
  const out = path.join(dir, `graph-${runs}.jsonl`);
  writeFileSync(out, "", "utf8");
  const run = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, CLI, ...args], {
    cwd: dir,
    encoding: "utf8",
    timeout: 90_000,
    env: environment({ OMEGA_GRAPH_OUT: out })
  });
  const edges: Edge[] = [];
  for (const line of readFileSync(out, "utf8").split("\n")) {
    if (line === "") continue;
    const [specifier, parent, url] = JSON.parse(line) as [string, string, string];
    edges.push({ specifier, parent, url });
  }
  return { run, edges };
}

function loadedFiles(edges: readonly Edge[]): Set<string> {
  return new Set(edges.map((edge) => edge.url).filter((url) => url.startsWith("file:")));
}

/** Each loaded URL of a heavy subgraph, once, in load order. */
function offenders(edges: readonly Edge[], patterns: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const edge of edges) {
    if (patterns.some((pattern) => edge.url.includes(pattern))) seen.add(edge.url);
  }
  return [...seen];
}

/** The importers of an offender, walked back to the bin, so a red names the whole leak chain. */
function chainOf(edges: readonly Edge[], url: string): string {
  const firstParent = new Map<string, string>();
  for (const edge of edges) if (!firstParent.has(edge.url) && edge.parent !== "") firstParent.set(edge.url, edge.parent);
  const chain = [url];
  let at = url;
  for (let hop = 0; hop < 40; hop += 1) {
    const parent = firstParent.get(at);
    if (parent === undefined || chain.includes(parent)) break;
    chain.push(parent);
    at = parent;
  }
  return chain.reverse().map((step) => step.split("/packages/").at(-1) ?? step).join(" > ");
}

function expectNoHeavySubgraph(args: readonly string[]): void {
  const { run, edges } = recorded(args);
  expect(run.status, run.stderr).toBe(0);
  const files = loadedFiles(edges);
  // Non-vacuous: the recorder saw the bin's full path.
  expect([...files].some((url) => url.endsWith("/cli-main.js")), `the recorder saw ${files.size} files and no cli-main.js`).toBe(true);
  for (const [name, patterns] of HEAVY_SUBGRAPHS) {
    const found = offenders(edges, patterns);
    const chains = found.filter((_, index) => index < 12).map((url) => chainOf(edges, url));
    expect(found, `omega ${args.join(" ")} loaded the ${name} subgraph (${found.length} files); first chains:\n${chains.join("\n")}`).toEqual([]);
  }
}

describe("omega --help and a family's --help load none of the heavy subgraphs", () => {
  it("omega --help loads no chat/TUI, studio/dev, bench or harness module", () => {
    expectNoHeavySubgraph(["--help"]);
  }, TIMEOUT_MS);

  it(`omega --help loads at most ${MAX_HELP_FILES} files`, () => {
    const { run, edges } = recorded(["--help"]);
    expect(run.status, run.stderr).toBe(0);
    const count = loadedFiles(edges).size;
    console.info(`startup-module-graph: omega --help loaded ${count} distinct files (ceiling ${MAX_HELP_FILES})`);
    expect(count,`omega --help loaded ${count} distinct files`).toBeLessThanOrEqual(MAX_HELP_FILES);
  }, TIMEOUT_MS);

  it("omega runs --help loads no chat/TUI, studio/dev, bench or harness module", () => {
    expectNoHeavySubgraph(["runs", "--help"]);
  }, TIMEOUT_MS);

  it("omega chat --help still prints its help, the same text as without the recorder, exit 0", () => {
    const { run } = recorded(["chat", "--help"]);
    const bare = plain(["chat", "--help"]);
    expect(bare.status, bare.stderr).toBe(0);
    expect(run.status, run.stderr).toBe(0);
    expect(bare.stdout.length).toBeGreaterThan(0);
    expect(run.stdout).toBe(bare.stdout);
  }, TIMEOUT_MS);
});

/** The chat's MCP client, and the connector, `omega mcp` and sign-in modules behind it. */
const MCP_CLIENT = ["/packages/cli/dist/chat/mcp-bridge.js", "/packages/cli/dist/chat/connectors.js", "/packages/cli/dist/mcp-command.js", "/packages/cli/dist/auth-command.js"];

describe("a command that asks no MCP server does not load the chat's MCP client", () => {
  function expectNoMcpClient(args: readonly string[]): SpawnSyncReturns<string> {
    const { run, edges } = recorded(args);
    expect([...loadedFiles(edges)].some((url) => url.endsWith("/cli-main.js")), "the recorder saw no cli-main.js").toBe(true);
    expect(offenders(edges, MCP_CLIENT).map((url) => chainOf(edges, url)), `omega ${args.join(" ")}`).toEqual([]);
    return run;
  }

  it("omega doctor", () => {
    expect(expectNoMcpClient(["doctor"]).stdout).toContain("checking your setup");
  }, TIMEOUT_MS);

  it("omega run with a spec that names no missing tool", () => {
    writeFileSync(path.join(dir, "plain.agent.json"), JSON.stringify({ id: "plain", name: "Plain", instructions: "Answer.", model: "echo" }), "utf8");
    const run = expectNoMcpClient(["run", "--spec", "plain.agent.json", "--input", "hi"]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("hi");
  }, TIMEOUT_MS);
});

/** What the question about a folder needs in the chat without the full screen: the approval code, about 130 files. */
const FOLDER_QUESTION = ["/packages/cli/dist/chat/folder-review.js", "/packages/cli/dist/chat/approval-gate.js"];

it("a command that can ask a question at a terminal does not load what only the question about a folder needs", () => {
  const { run, edges } = recorded(["login", "--help"]);
  expect(run.status, run.stderr).toBe(0);
  expect([...loadedFiles(edges)].some((url) => url.endsWith("/cli-main.js")), "the recorder saw no cli-main.js").toBe(true);
  expect(offenders(edges, FOLDER_QUESTION).map((url) => chainOf(edges, url))).toEqual([]);
}, TIMEOUT_MS);

/**
 * A REGRESSION GUARD against the BASE, not a target. The rig's own timing loop measured `omega --help` at a median of
 * 1988 ms before slice 2 and 1292 ms after it (Linux, node 22.18). Inside vitest the same spawns run slower, because other
 * test FILES run in parallel workers on the same host, so this bound is the base's ~2000 ms plus margin: it fails when
 * the heavy subgraphs come back onto the help path, not when slice 2's gain is a little smaller on a busy host. The
 * targets stay 300 ms for `omega --help` and 600 ms for a family's help and a typical server-client command; they need
 * @omega/core off the help path, which is the proposed slice 3 (results t12-startup-slice2-writer.md section 1.1).
 */
const HELP_MEDIAN_REGRESSION_GUARD_MS = 2_500;

// Sequential, and alone in its file while it measures: every spawn here is spawnSync, which blocks this worker, and the
// describe is sequential, so no other case of this file runs during the five spawns.
describe.sequential("omega --help start-up time", () => {
  it(`the median of 5 spawns of node dist/index.js --help is under ${HELP_MEDIAN_REGRESSION_GUARD_MS} ms (a regression guard against the base's ~2000 ms plus margin, not a target)`, () => {
    const elapsed: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const started = performance.now();
      const run = plain(["--help"]);
      elapsed.push(performance.now() - started);
      expect(run.status, run.stderr).toBe(0);
    }
    const median = [...elapsed].sort((a, b) => a - b)[2] ?? Number.POSITIVE_INFINITY;
    expect(median, `spawns took ${elapsed.map((ms) => ms.toFixed(0)).join(", ")} ms`).toBeLessThan(HELP_MEDIAN_REGRESSION_GUARD_MS);
  }, TIMEOUT_MS);
});

/** True for a command word as the reference writes one: a lowercase letter, then lowercase letters, digits and dashes. */
function isCommandWord(word: string): boolean {
  if (word.length === 0) return false;
  for (let index = 0; index < word.length; index += 1) {
    const code = word.charCodeAt(index);
    const letter = code >= 97 && code <= 122;
    if (index === 0 ? !letter : !(letter || (code >= 48 && code <= 57) || code === 45)) return false;
  }
  return true;
}

/** Every family `omega help --all` lists: the first word after `omega` on each reference line, in first-seen order. */
function familiesInReference(reference: string): string[] {
  const families: string[] = [];
  for (const line of reference.split("\n")) {
    const words = line.trim().split(" ");
    if (words[0] !== "omega" || words[1] === undefined || !isCommandWord(words[1])) continue;
    if (!families.includes(words[1])) families.push(words[1]);
  }
  return families;
}

/**
 * A page's text with this run's scratch folder (HOME and cwd, a fresh temp dir each run, in both its given and its real
 * spelling) written as <scratch>, so a page that prints a home- or cwd-based path compares equal across runs. The text is
 * kept whole, so a difference shows as a diff, not as two hashes.
 */
function portable(text: string): string {
  let out = text;
  for (const spelling of new Set([realpathSync(dir), dir])) out = out.split(spelling).join("<scratch>");
  return out;
}

interface HelpPage {
  readonly status: number | null;
  readonly stdout: string;
}

function readHelpPage(args: readonly string[]): Promise<HelpPage & { readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8", timeout: 90_000, env: environment() }, (error, stdout, stderr) => {
      const status = error === null ? 0 : error.code;
      if (typeof status !== "number") {
        reject(error);
        return;
      }
      resolve({ status, stdout, stderr });
    });
  });
}

const HELP_PAGE_BATCH_SIZE = 4;
const IS_CI = process.env["CI"] === "1" || process.env["CI"] === "true";
const WRITE_HELP_BYTES = process.env["OMEGA_STARTUP_HELP_BYTES_WRITE"] === "1";
const SKIP_HELP_BYTES = !IS_CI && !WRITE_HELP_BYTES && !existsSync(HELP_BYTES_FIXTURE);
if (SKIP_HELP_BYTES) {
  console.info(
    `startup-module-graph: SKIPPED the help-bytes case: no fixture at ${HELP_BYTES_FIXTURE}. Generate it on the base build ` +
      "(7db51e19 with this test file) with OMEGA_STARTUP_HELP_BYTES_WRITE=1 and commit it."
  );
}

describe("every family's --help prints what the base build printed", () => {
  it.skipIf(SKIP_HELP_BYTES)("omega --help, omega help --all and each family's --help match the base fixture byte for byte (text and exit code)", async () => {
    if (IS_CI || !WRITE_HELP_BYTES) {
      expect(existsSync(HELP_BYTES_FIXTURE), `no fixture: run this file outside CI at the base build with OMEGA_STARTUP_HELP_BYTES_WRITE=1 to write ${HELP_BYTES_FIXTURE}`).toBe(true);
    }
    const reference = await readHelpPage(["help", "--all"]);
    expect(reference.status, reference.stderr).toBe(0);
    const families = familiesInReference(reference.stdout);
    expect(families.length, "help --all lists no families").toBeGreaterThan(10);
    const top = await readHelpPage(["--help"]);
    const pages: Record<string, HelpPage> = {
      "--help": { status: top.status, stdout: portable(top.stdout) },
      "help --all": { status: reference.status, stdout: portable(reference.stdout) }
    };
    // Keep the worker responsive to Vitest RPC and preserve reference order in the fixture.
    for (let start = 0; start < families.length; start += HELP_PAGE_BATCH_SIZE) {
      const batch = families.slice(start, start + HELP_PAGE_BATCH_SIZE);
      const outputs = await Promise.all(batch.map(async (family) => ({ family, page: await readHelpPage([family, "--help"]) })));
      for (const { family, page } of outputs) pages[`${family} --help`] = { status: page.status, stdout: portable(page.stdout) };
    }
    if (WRITE_HELP_BYTES) {
      writeFileSync(HELP_BYTES_FIXTURE, `${JSON.stringify(pages, null, 2)}\n`, "utf8");
      return;
    }
    const base = JSON.parse(readFileSync(HELP_BYTES_FIXTURE, "utf8")) as Record<string, HelpPage>;
    expect(Object.keys(pages)).toEqual(Object.keys(base));
    for (const name of Object.keys(base)) expect(pages[name], `omega ${name}`).toEqual(base[name]);
  }, 1_800_000);
});
