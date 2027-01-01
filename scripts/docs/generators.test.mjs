// Tests for the reference-page generators in scripts/docs/.
//
//   node --test scripts/docs/generators.test.mjs
//
// The pure parsers are tested on inline fixtures. Each detector is also run against a known positive,
// so a pass means it can fire, not only that it stayed quiet: the CLI sandbox must see `omega init`
// create files, and the env scan must find a read that a lookup table hides.
import { test } from "node:test";
import { createHash } from "node:crypto";
import * as cliReference from "./generate-cli-reference.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  dedent,
  expandCollapsedUsage,
  experimentalBadgeLines,
  experimentalStatus,
  helpFamilyTokens,
  listedSubcommands,
  readDispatchFamilies,
  referenceSlice,
  runCli,
  shortHelpGroups
} from "./generate-cli-reference.mjs";
import { NAME_PATTERN, isScannedFile, scanText } from "./generate-env-reference.mjs";
import { findDeclaration, firstSentence, jsdocAbove, leadingModuleComment, readSdkManifest, resolveSpecifier, unbuiltEntryPoints } from "./generate-sdk-reference.mjs";
import { SECTIONS as EXIT_CODE_SECTIONS, runCases as runExitCodeCases } from "./generate-exit-codes-reference.mjs";
import { REPO_ROOT, fence, tableCell } from "./lib.mjs";

// ── lib ───────────────────────────────────────────────────────────────────────────────────────────

test("table cells escape pipes and newlines", () => {
  assert.equal(tableCell("a | b\nc"), "a \\| b c");
});

test("a fence is longer than any backtick run in its body", () => {
  assert.equal(fence("text", "x ``` y"), "````text\nx ``` y\n````");
});

// ── CLI ───────────────────────────────────────────────────────────────────────────────────────────

// Fixed paths reproduce the short /work archive root independently of the test checkout.
const SANITIZER_PATHS = {
  home: "/scratch/home",
  cwd: "/scratch/cwd",
  tmp: "/scratch/tmp",
  root: "/scratch",
  repoRoot: "/work"
};

test("CLI sanitizer: checkout tokens do not corrupt workspace or workflow prose", () => {
  const clean = cliReference.sanitizer(SANITIZER_PATHS);
  assert.equal(clean("/work/packages/cli /work"), "<repo>/packages/cli <repo>");
  const prose = "model/workspace .omega/workflow /workspace /worker";
  assert.equal(clean(prose), prose);
  assert.equal(clean("(/work),[/work];`/work`:\"/work\"='/work'!"), "(<repo>),[<repo>];`<repo>`:\"<repo>\"='<repo>'!");
  assert.equal(clean("/work\n/work\n/work"), "<repo>\n<repo>\n<repo>");
});

test("CLI sanitizer: every root spelling uses the same path-token boundaries", () => {
  const clean = cliReference.sanitizer(SANITIZER_PATHS);
  const pairs = [["/work", "<repo>"], ["/scratch/home", "~"], ["/scratch/cwd", "."], ["/scratch/tmp", "$TMPDIR"], ["/scratch", "$TMPDIR"]];
  for (const [from, to] of pairs) {
    assert.equal(clean(`${from} ${from}/child (${from})`), `${to} ${to}/child (${to})`);
    for (const prefix of ["a", "9", "_", ".", "/", "\\", "-", "~", "@", "%", "+", "é", "中", "́"]) {
      assert.equal(clean(`${prefix}${from}`), `${prefix}${from}`, `prefix ${JSON.stringify(prefix)} before ${from}`);
    }
    for (const suffix of ["space", "er", "9", "_next", ".bak", "-next", "~", "@next", "%20", "+next", "\\child", "é", "中", "́"]) {
      // A longer scratch spelling remains under the shorter, valid scratch-root token.
      const expected = from.startsWith("/scratch/") ? `$TMPDIR${from.slice("/scratch".length)}${suffix}` : `${from}${suffix}`;
      assert.equal(clean(`${from}${suffix}`), expected, `suffix ${JSON.stringify(suffix)} after ${from}`);
    }
  }
});

test("CLI sanitizer: longest spelling wins for nested scratch paths", () => {
  const clean = cliReference.sanitizer({ ...SANITIZER_PATHS, root: "/work/run", home: "/work/run/home", cwd: "/work/run/cwd", tmp: "/work/run/tmp" });
  assert.equal(clean("/work/run/home/a /work/run/cwd/b /work/run/tmp/c /work/run/d /work/e"), "~/a ./b $TMPDIR/c $TMPDIR/d <repo>/e");
});

test("CLI sanitizer: a realpath alias cannot expose a child as a new checkout token", () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-docs-alias-"));
  try {
    // Resolve the fixture parent so this tests our symlink, not the host's tmpdir aliases.
    const parent = realpathSync(scratch);
    const repoRoot = path.join(parent, "work");
    const realRoot = path.join(parent, "private", "work");
    mkdirSync(realRoot, { recursive: true });
    symlinkSync(realRoot, repoRoot, "dir");
    const clean = cliReference.sanitizer({ ...SANITIZER_PATHS, repoRoot });
    // The repeated short spelling is a child of the original token, never a second token.
    assert.equal(clean(`${realRoot}${repoRoot}/pkg`), `<repo>${repoRoot}/pkg`);
    assert.equal(clean(`${realRoot}${repoRoot}/pkg ${repoRoot} ${realRoot}`), `<repo>${repoRoot}/pkg <repo> <repo>`);
    assert.equal(clean(`${repoRoot}${repoRoot}/pkg`), `<repo>${repoRoot}/pkg`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("CLI sanitizer: colliding path spellings retain the first role's precedence", () => {
  const clean = cliReference.sanitizer({ home: "/work", cwd: "/work", tmp: "/work", root: "/work", repoRoot: "/work" });
  assert.equal(clean("/work /work/pkg"), "~ ~/pkg");
});

test("CLI sanitizer: regex metacharacters in path spellings are literal", () => {
  const home = "/home/user[1].+(x)$^?{y}|\\z";
  const repoRoot = "/checkout.[a]+(b)";
  const clean = cliReference.sanitizer({ ...SANITIZER_PATHS, home, repoRoot });
  assert.equal(clean(`${home}/file (${home}) ${repoRoot}/src ${repoRoot}`), "~/file (~) <repo>/src <repo>");
  const lookalike = "/checkoutXaaab/src /home/user1Xxxx";
  assert.equal(clean(lookalike), lookalike);
});

test("CLI sanitizer: ANSI stripping, trailing spaces and repeated calls are unchanged", () => {
  const clean = cliReference.sanitizer(SANITIZER_PATHS);
  assert.equal(clean("\u001b[31m/work\u001b[0m  \n  model/workspace\t\n/work/packages/cli\t"), "<repo>\n  model/workspace\n<repo>/packages/cli");
  assert.equal(clean("/work /work"), "<repo> <repo>");
  assert.equal(clean("/work /work"), "<repo> <repo>");
  assert.equal(clean(42), "42");
});

test("CLI sanitizer: the checkout defaults to REPO_ROOT", () => {
  const { repoRoot, ...scratch } = SANITIZER_PATHS;
  const clean = cliReference.sanitizer(scratch);
  assert.equal(clean(`${REPO_ROOT}/packages/cli`), "<repo>/packages/cli");
});

test("new: deploy build-cache disclosure survives CLI-reference regeneration", (t) => {
  const expected = "`omega deploy teardown`, local or remote, does not clear the Docker build cache of the Docker that built the deployment, which can still hold the project's files. To remove its unused cache, run `docker builder prune --all` using the deployment build's Docker daemon, context and builder, and answer its confirmation prompt. It removes every unused build cache entry there, other projects' included; cache still in use stays.";
  // The pre-T2 generator has neither the disclosure nor the pure-render exports. Check the
  // disclosure first so that replaying that exact historical blob fails an assertion, not loading.
  const source = readFileSync(new URL("./generate-cli-reference.mjs", import.meta.url), "utf8");
  assert.ok(source.includes(`deploy:\n    ${JSON.stringify(expected)}`), "FAMILY_FLAG_PAGES.deploy must retain the exact build-cache disclosure");
  const { FAMILY_FLAG_PAGES, renderPage } = cliReference;
  assert.equal(FAMILY_FLAG_PAGES.deploy, expected);
  // The deployment build's builder includes retained buildx builder-selection environment/configuration;
  // do not weaken this to whatever daemon, context or default builder happens to be current.
  assert.match(FAMILY_FLAG_PAGES.deploy, /using the deployment build's Docker daemon, context and builder/);
  assert.match(FAMILY_FLAG_PAGES.deploy, /answer its confirmation prompt/);
  assert.match(FAMILY_FLAG_PAGES.deploy, /other projects' included; cache still in use stays\./);
  assert.doesNotMatch(FAMILY_FLAG_PAGES.deploy, /--force/);
  const memory = "The flags behind `[options]` on the `omega memory list`, `search` and `delete` lines, `--tenancy` among them, are on [omega memory flags](../memory/cli-options.md).";
  const serve = "`omega serve` serves threads, runs, streams, state and history without hot reload or an `--inspect` option; the Studio page is served on a loopback address, or with an auth handler, unless `--no-studio` is given, and after origin and bearer-token checks only the deployment's operator can read and save node source, set and forget session model keys, use Try this call, read deploy status, start a deploy or read its token, and list and create samples: the front server refuses an app user with `403 forbidden`.";
  assert.equal(FAMILY_FLAG_PAGES.memory, memory);
  assert.equal(FAMILY_FLAG_PAGES.serve, serve);
  const teardown = "omega deploy teardown --local-docker [--project <dir>] [--name <name>] [--yes | --keep-data] [--json]";
  const helpAll = [
    "  omega memory list [options]",
    "  omega serve --token-file <path> [options]",
    "  omega deploy --local-docker [options]",
    `  ${teardown}`,
    "  omega web [options]"
  ].join("\n");
  const families = helpFamilyTokens(helpAll).map((name) => ({
    name, dispatchName: name, aliases: [], group: "Fixture",
    usage: referenceSlice(helpAll, [name]), usageSource: "omega help --all"
  }));
  const page = renderPage({
    families, internal: [], groups: [{ title: "Fixture", families }],
    shortHelp: "omega", footer: "", eeData: {}, experimentalData: {}
  });
  const deployStart = page.indexOf("### `omega deploy`\n");
  const webStart = page.indexOf("### `omega web`\n");
  assert.ok(deployStart >= 0 && webStart > deployStart, "deploy usage is followed by the web section");
  const deploy = page.slice(deployStart, webStart);
  assert.equal(page.split(expected).length - 1, 1, "the disclosure appears exactly once in the generated page");
  assert.equal(deploy.split(expected).length - 1, 1, "the disclosure appears exactly once inside deploy");
  assert.ok(deploy.includes(`${teardown}\n`), "the local teardown synopsis remains intact");
  assert.ok(deploy.includes(`Source: \`omega help --all\`.\n\n${expected}\n\n`), "the paragraph follows Source and precedes omega web");
  for (const [name, paragraph] of [["memory", memory], ["serve", serve]]) {
    const section = page.split(`### \`omega ${name}\`\n`)[1].split("### ")[0];
    assert.equal(section.split(paragraph).length - 1, 1, `${name} keeps its existing paragraph`);
  }

  // Re-render the committed help capture without running the CLI: only usage/ordering come from
  // cli.md; prose, badges and metadata come from the generator and its data files. This is a
  // byte-identity proof of the export-only change, not a fresh CLI-help capture or deployment test.
  const committed = readFileSync(path.join(REPO_ROOT, "docs/public-docs/reference/cli.md"), "utf8");
  const data = (name) => JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8"));
  const internalData = data("cli-family-summaries.json");
  // Every family is listed now, so the page has no "Internal and experimental commands" section.
  assert.equal(committed.indexOf("## Internal and experimental commands\n"), -1);
  const internalStart = committed.length;
  const sections = (text) => [...text.matchAll(/^### `omega ([^`]+)`\n([\s\S]*?)(?=^### |^## |$(?![\s\S]))/gm)];
  const publicSections = new Map(sections(committed.slice(0, internalStart)).map((match) => [match[1], match[2]]));
  const captureFamilies = [...committed.matchAll(/^\| \[`omega ([^`]+)`\]\(#omega-[^)]+\) \| ([^|]*) \| ([^|]*) \|/gm)].map(([, name, aliases, group]) => {
    const section = publicSections.get(name);
    assert.ok(section, `captured public section ${name}`);
    const usage = /```text\n([\s\S]*?)\n```/.exec(section);
    const usageSource = /^Source: `([^`]+)`\./m.exec(section);
    assert.ok(usage && usageSource, `captured usage and source for ${name}`);
    return { name, dispatchName: name, aliases: [...aliases.matchAll(/`([^`]+)`/g)].map((match) => match[1]), group: group.trim(), usage: usage[1], usageSource: usageSource[1] };
  });
  const captureGroups = [];
  for (const family of captureFamilies) {
    if (captureGroups.at(-1)?.title !== family.group) captureGroups.push({ title: family.group, families: [] });
    captureGroups.at(-1).families.push(family);
  }
  const internal = [];
  const topHelp = committed.slice(committed.indexOf("## Top-level help\n"), committed.indexOf(`## ${captureGroups[0].title}\n`));
  const captures = [...topHelp.matchAll(/```text\n([\s\S]*?)\n```/g)];
  assert.equal(captures.length, 2, "the committed capture contains short help and the footer");
  const regenerated = renderPage({
    families: captureFamilies, internal, groups: captureGroups, shortHelp: captures[0][1], footer: captures[1][1],
    eeData: data("cli-ee-families.json"), experimentalData: data("cli-experimental-families.json"), summaries: internalData.families
  });
  assert.deepEqual(Buffer.from(regenerated), Buffer.from(committed), "pure-render regeneration is byte-identical to committed cli.md");
  const sha256 = (text) => createHash("sha256").update(text).digest("hex");
  t.diagnostic(`CLI_BYTE_IDENTITY ${JSON.stringify({ kind: "PURE_RENDER_REPLAY", bytes: Buffer.byteLength(regenerated), committedSha256: sha256(committed), regeneratedSha256: sha256(regenerated), paragraphSha256: sha256(expected) })}`);
});

test("the omega dev bridge debugging section survives CLI-reference regeneration", () => {
  const heading = "#### Debug the Python LangGraph bridge child";
  const launchJson = [
    "```text",
    "{",
    "  \"name\": \"Attach to omega dev (Python bridge)\",",
    "  \"type\": \"debugpy\",",
    "  \"request\": \"attach\",",
    "  \"connect\": { \"host\": \"127.0.0.1\", \"port\": 5678 }",
    "}",
    "```"
  ].join("\n");
  const { FAMILY_FLAG_PAGES, renderPage } = cliReference;
  assert.equal(typeof FAMILY_FLAG_PAGES.dev, "string", "FAMILY_FLAG_PAGES.dev carries the debugging section");
  assert.ok(FAMILY_FLAG_PAGES.dev.startsWith(`${heading}\n\n`), "the section opens with its heading");
  const helpAll = ["  omega dev [options]", "  omega serve [options]"].join("\n");
  const families = helpFamilyTokens(helpAll).map((name) => ({
    name, dispatchName: name, aliases: [], group: "Fixture",
    usage: referenceSlice(helpAll, [name]), usageSource: "omega help --all"
  }));
  const page = renderPage({
    families, internal: [], groups: [{ title: "Fixture", families }],
    shortHelp: "omega", footer: "", eeData: {}, experimentalData: {}
  });
  const devStart = page.indexOf("### `omega dev`\n");
  const serveStart = page.indexOf("### `omega serve`\n");
  assert.ok(devStart >= 0 && serveStart > devStart, "dev usage is followed by the serve section");
  const dev = page.slice(devStart, serveStart);
  assert.equal(page.split(heading).length - 1, 1, "the heading appears exactly once in the generated page");
  assert.ok(dev.includes(`Source: \`omega help --all\`.\n\n${heading}\n\n`), "the heading follows the dev family's Source line");
  assert.ok(dev.includes(`${launchJson}\n\n`), "the launch.json fence is present inside dev");
  assert.ok(dev.endsWith(`${FAMILY_FLAG_PAGES.dev}\n\n`), "the section closes dev and precedes omega serve");
});

const DISPATCH = `
export async function main(args) {
  const command = args[0];
  if (command === "--version" || command === "-v" || command === "version") {}
  if (command === "help" || command === "--help" || command === "-h") {}
  if (command === "run") {}
  if (command === "prompt" || command === "prompts") {}
  const wantsCatalog = command === "models";
  if (command === "learn" && args[1] === "loop") {}
  if (command === "learn") {}
  if (command === "learning" || command === "learn") {}
  throw new Error(\`Unknown command: \${command}\`);
}`;

test("dispatch families: first literal is canonical, aliases follow, and no name is counted twice", () => {
  assert.deepEqual(readDispatchFamilies(DISPATCH), [
    { dispatchName: "run", aliases: [] },
    { dispatchName: "prompt", aliases: ["prompts"] },
    { dispatchName: "learn", aliases: [] },
    { dispatchName: "learning", aliases: [] }
  ]);
});

test("dispatch families: a condition that the formatter set over several lines keeps its aliases", () => {
  const source = [
    "export async function main(argv) {",
    "  if (",
    '    command === "setup" ||',
    '    command === "connect" ||',
    '    (command === "onboard" && argv.length > 0)',
    "  ) {",
    '    if (args[1] === "other" || command === "not-a-branch-of-its-own") return;',
    "  }",
    '  if (command === "run") return;',
    "  throw new Error(`Unknown command: ${command}`);",
    "}"
  ].join("\n");
  assert.deepEqual(readDispatchFamilies(source), [
    { dispatchName: "setup", aliases: ["connect", "onboard"] },
    { dispatchName: "run", aliases: [] }
  ]);
});

test("dispatch reader refuses a source it cannot find main() in", () => {
  assert.throws(() => readDispatchFamilies("export function other() {}"), /main\(\) dispatch/);
});

const HELP_ALL = [
  "omega",
  "",
  "Commands:",
  "  omega setup                 guided setup",
  "  omega gateway <connect|approve|status>   pairing",
  "\t  omega trace review --trace-file t.json",
  "  omega runtime-adapter promote|accept <id>",
  "      a continuation line for runtime-adapter",
  "  omega setup",
  ""
].join("\n");

test("help tokens are the second word of each usage line, first seen first", () => {
  assert.deepEqual(helpFamilyTokens(HELP_ALL), ["setup", "gateway", "trace", "runtime-adapter"]);
});

test("a family's reference slice keeps continuation lines, drops repeated usage lines, and dedents", () => {
  assert.equal(
    referenceSlice(HELP_ALL, ["runtime-adapter"]),
    "omega runtime-adapter promote|accept <id>\n    a continuation line for runtime-adapter"
  );
  assert.equal(referenceSlice(HELP_ALL, ["setup"]), "omega setup                 guided setup\nomega setup");
  assert.equal(referenceSlice(HELP_ALL, ["trace"]), "omega trace review --trace-file t.json");
});

test("listed subcommands expand <a|b> and a|b alternations", () => {
  assert.deepEqual([...listedSubcommands(HELP_ALL, ["gateway"])].sort(), ["approve", "connect", "status"]);
  assert.deepEqual([...listedSubcommands(HELP_ALL, ["runtime-adapter"])].sort(), ["accept", "promote"]);
});

test("experimental marker: whole family, listed subcommands, or No, and a note per surface", () => {
  const data = { families: { bench: "Internal." }, subcommands: { learn: { loop: "Research." } } };
  const family = (name, aliases = []) => ({ name, dispatchName: name, aliases });
  assert.equal(experimentalStatus(data, family("bench")), "The whole command");
  assert.equal(experimentalStatus(data, family("learn")), "`omega learn loop`");
  assert.equal(experimentalStatus(data, family("memory")), "No");
  assert.equal(experimentalStatus(data, family("prototypes-canonical", ["bench"])), "The whole command", "an alias matches");
  assert.deepEqual(experimentalBadgeLines(data, family("bench")), ["**Experimental.** Internal."]);
  assert.deepEqual(experimentalBadgeLines(data, family("learn")), ["- **Experimental:** `omega learn loop`. Research."]);
});

test("REAL REPO: the experimental list marks omega bench", () => {
  const data = JSON.parse(readFileSync(path.join(REPO_ROOT, "scripts/docs/cli-experimental-families.json"), "utf8"));
  assert.match(data.families.bench, /Harbor/);
});

test("REAL REPO: omega learn loop is discoverable, and help --all and the reference list omega learn", async () => {
  const data = JSON.parse(readFileSync(path.join(REPO_ROOT, "scripts/docs/cli-experimental-families.json"), "utf8"));
  const family = { name: "learn", dispatchName: "learn", aliases: [] };
  assert.equal(experimentalStatus(data, family), "`omega learn loop`");
  const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-learn-help-"));
  try {
    // `omega learn` is listed like every family (packages/cli/src/help-public.ts): `help --all`, its alias
    // `help --internal` and its own `--help` all list `learn loop`.
    for (const args of [["learn", "--help"], ["help", "--all"], ["help", "--internal"]]) {
      const run = await runCli(scratch, args.join("-"), args);
      assert.equal(run.status, 0);
      assert.equal(run.createdInCwd.length, 0);
      assert.equal(run.createdInHome.length, 0);
      assert.ok(listedSubcommands(run.stdout, ["learn"]).has("loop"));
    }
    const page = readFileSync(path.join(REPO_ROOT, "docs/public-docs/reference/cli.md"), "utf8");
    assert.equal(page.includes("## Internal and experimental commands"), false);
    assert.match(page, /### `omega learn`\n\n\S/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a collapsed usage line is replaced by the full line `--help` prints, folded pieces joined", () => {
  const help = {
    usageSynopsis: (line) => line.replace(/ \[[^\]]*\]/g, "").replace(/$/, " [options]"),
    usageSegments: (line) => line.split(/\s+(?![^[]*\])/)
  };
  const longLine = `omega demo run <id> --key <key> [--alpha <${"a".repeat(60)}>] [--beta <${"b".repeat(60)}>] [--json]`;
  const head = longLine.slice(0, longLine.lastIndexOf(" [--json]"));
  const printed = `${head}\n    [--json]\nomega demo list [--json]\n\nProse that is not a usage line.\n`;
  const slice = "omega demo run <id> --key <key> [options]\nomega demo list [--json]";
  assert.equal(expandCollapsedUsage(slice, printed, help), `${longLine}\nomega demo list [--json]`);
  // No page line over the limit, or no match for the synopsis: the collapsed line stays.
  assert.equal(expandCollapsedUsage(slice, "omega demo list [--json]\n", help), slice);
  assert.equal(expandCollapsedUsage("omega other [options]", printed, help), "omega other [options]");
});

test("an indented family's collapsed usage lines are replaced by the full line, hand-wrapped pieces joined, neighbours left alone", () => {
  const help = {
    usageSynopsis: (line) => {
      const indent = /^\s*/.exec(line)[0];
      return `${indent}${line.trim().replace(/ \[[^\]]*\]/g, "")} [options]`;
    },
    usageSegments: (line) => line.split(/\s+(?![^[]*\])/)
  };
  const printed = [
    "omega demo",
    "",
    "Commands:",
    "  omega demo first <id> [--alpha a] [--beta b]",
    "      [--gamma c] [--json]",
    "  omega demo second <id> [--other x]",
    "  omega demo third <id> [--one 1]",
    "      [--two 2]",
    "      --not-a-usage-piece-of-this-entry-but-a-row",
    "",
    "Prose."
  ].join("\n");
  const slice = "  omega demo first <id> [options]\n  omega demo second <id> [options]\n  omega demo third <id> [options]";
  const report = { expanded: [], collapsed: [] };
  assert.equal(
    expandCollapsedUsage(slice, printed, help, report),
    "  omega demo first <id> [--alpha a] [--beta b] [--gamma c] [--json]\n  omega demo second <id> [--other x]\n  omega demo third <id> [--one 1] [--two 2]"
  );
  assert.deepEqual(report.expanded, [
    "omega demo first <id> [--alpha a] [--beta b] [--gamma c] [--json]",
    "omega demo second <id> [--other x]",
    "omega demo third <id> [--one 1] [--two 2]"
  ]);
  assert.deepEqual(report.collapsed, []);
  const unmatched = { expanded: [], collapsed: [] };
  assert.equal(expandCollapsedUsage("  omega demo missing <id> [options]", printed, help, unmatched), "  omega demo missing <id> [options]");
  assert.deepEqual(unmatched.collapsed, [{ line: "omega demo missing <id> [options]", reason: "no usage entry of the family's --help has this synopsis" }]);
});

test("an entry that shares its synopsis with a line already on the page does not block the long one, and a trailing note stays out of the line", () => {
  const help = {
    usageSynopsis: (line) => {
      const indent = /^\s*/.exec(line)[0];
      return `${indent}${line.trim().replace(/ \[[^\]]*\]/g, "")} [options]`;
    },
    usageSegments: (line) => line.split(/\s+(?![^[]*\])/)
  };
  const printed = [
    "omega demo",
    "",
    "omega demo list [--store a.json|a.sqlite] [--status queued|running]",
    "    [--since <t>] [--json]",
    "omega demo list [--server <url>] [--json]",
    "omega demo serve --spec <file> [--http <port>]   (serve an agent; see 'omega demo serve --help')",
    ""
  ].join("\n");
  const slice = "omega demo list [options]\nomega demo list [--server <url>] [--json]\nomega demo serve --spec <file> [options]";
  const report = { expanded: [], collapsed: [] };
  assert.equal(
    expandCollapsedUsage(slice, printed, help, report),
    "omega demo list [--store a.json|a.sqlite] [--status queued|running] [--since <t>] [--json]\nomega demo list [--server <url>] [--json]\nomega demo serve --spec <file> [--http <port>]"
  );
  assert.deepEqual(report.collapsed, []);
});

test("REAL REPO: omega runs list and omega mcp serve carry their options on the page", () => {
  const page = readFileSync(path.join(REPO_ROOT, "docs/public-docs/reference/cli.md"), "utf8");
  assert.match(page, /^omega runs list \[--run-store /m);
  assert.equal(/^omega runs list \[options\]$/m.test(page), false);
  assert.match(page, /^\s*omega mcp serve --spec <file> \[--http /m);
});

test("REAL REPO: indented families list their long usage lines in full", async () => {
  const help = await import(pathToFileURL(path.join(REPO_ROOT, "packages/cli/dist/help-public.js")).href);
  const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-indented-usage-"));
  try {
    const all = await runCli(scratch, "help-all", ["help", "--all"]);
    const model = await runCli(scratch, "model-help", ["model", "--help"]);
    assert.equal(all.status, 0);
    assert.equal(model.status, 0);
    const lines = expandCollapsedUsage(referenceSlice(all.stdout, ["model"]), model.stdout, help).split("\n").map((line) => line.trim());
    for (const command of ["smoke-suite", "smoke", "conformance", "kit"]) {
      const line = lines.find((candidate) => candidate.startsWith(`omega model ${command} `));
      assert.ok(line, command);
      assert.equal(line.endsWith("[options]"), false, `${command}: ${line}`);
    }
    assert.ok(lines.some((line) => line.startsWith("omega model smoke-suite [--config") && line.endsWith("[--require-live] [--json]")));
    assert.equal(lines.filter((line) => line.startsWith("omega model smoke-suite ")).length, 1);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("REAL REPO: the reference lists omega runs fork and the five other long runs lines in full", async () => {
  const help = await import(pathToFileURL(path.join(REPO_ROOT, "packages/cli/dist/help-public.js")).href);
  const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-long-usage-"));
  try {
    const all = await runCli(scratch, "help-all", ["help", "--all"]);
    const runs = await runCli(scratch, "runs-help", ["runs", "--help"]);
    assert.equal(all.status, 0);
    assert.equal(runs.status, 0);
    const expanded = expandCollapsedUsage(referenceSlice(all.stdout, ["runs"]), runs.stdout, help);
    const lines = expanded.split("\n");
    for (const command of ["fork", "create", "evaluate", "feedback add", "to-dataset", "watch"]) {
      const line = lines.find((candidate) => candidate.startsWith(`omega runs ${command} `));
      assert.ok(line, command);
      assert.equal(line.endsWith("[options]"), false, `${command}: ${line}`);
    }
    assert.ok(
      lines.includes(
        "omega runs fork <runId> --checkpoint <id> [--input <json|@file>] [--acknowledge-drift] [--idempotency-key <key>] [--timeout <s>] [--json] [--server <url> --token-file <path>]"
      )
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("short-help groups map headings to the families under them", () => {
  const groups = shortHelpGroups("Getting started:\n  omega setup   x\n  omega chat\n\nMore:\n  omega <command> --help\n");
  assert.deepEqual(groups, [
    { title: "Getting started", tokens: ["setup", "chat"] },
    { title: "More", tokens: [] }
  ]);
});

test("dedent removes only the shared indentation", () => {
  assert.equal(dedent("  a\n    b\n\n  c"), "a\n  b\n\nc");
});

const CLI_BUILT = existsSync(path.join(REPO_ROOT, "packages", "cli", "dist", "index.js"));

test("KNOWN POSITIVE: the sandbox sees a command that writes files, and rewrites the scratch paths", { skip: !CLI_BUILT && "packages/cli/dist is not built" }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-docs-gen-test-"));
  try {
    const run = await runCli(root, "init", ["init", "demo", "--model", "echo"]);
    assert.equal(run.timedOut, false);
    assert.ok(run.createdInCwd.includes("demo/omega.agent.json"), `expected demo/omega.agent.json in ${run.createdInCwd.join(", ")}`);
    assert.ok(!run.stdout.includes(root), "scratch path leaked into the output");
    assert.match(run.stdout, /\.\/demo/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("KNOWN NEGATIVE: help creates nothing", { skip: !CLI_BUILT && "packages/cli/dist is not built" }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-docs-gen-test-"));
  try {
    const run = await runCli(root, "prompt-help", ["prompt", "--help"]);
    assert.equal(run.status, 0);
    assert.deepEqual(run.createdInCwd, []);
    assert.match(run.stdout, /omega prompt/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── env ───────────────────────────────────────────────────────────────────────────────────────────

const everything = (name) => NAME_PATTERN.test(name);

test("name pattern covers the prefixes and vendor keys, nothing else", () => {
  for (const name of ["OMEGA_HOME", "OTEL_SERVICE_NAME", "GOOGLE_CLOUD_PROJECT", "TELEGRAM_BOT_TOKEN", "ROS_DOMAIN_ID", "OPENAI_API_KEY"]) {
    assert.ok(NAME_PATTERN.test(name), name);
  }
  for (const name of ["HOME", "PATH", "OPENAI_BASE_URL", "OMEGA"]) assert.ok(!NAME_PATTERN.test(name), name);
});

test("the env reference describes every AWS variable the bedrock: route reads, and the scan sees each read", () => {
  const routeFiles = ["packages/core/src/aws-credentials.ts", "packages/core/src/bedrock-provider.ts"];
  const reads = new Set();
  for (const file of routeFiles) {
    for (const hit of scanText(readFileSync(path.join(REPO_ROOT, file), "utf8"), (name) => name.startsWith("AWS_"))) {
      if (hit.kind === "read") reads.add(hit.name);
    }
  }
  const expected = [
    "AWS_ACCESS_KEY_ID",
    "AWS_BEARER_TOKEN_BEDROCK",
    "AWS_CONFIG_FILE",
    "AWS_DEFAULT_REGION",
    "AWS_ENDPOINT_URL",
    "AWS_ENDPOINT_URL_BEDROCK",
    "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
    "AWS_ENDPOINT_URL_SSO",
    "AWS_ENDPOINT_URL_SSO_OIDC",
    "AWS_ENDPOINT_URL_STS",
    "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS",
    "AWS_PROFILE",
    "AWS_REGION",
    "AWS_ROLE_ARN",
    "AWS_ROLE_SESSION_NAME",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_WEB_IDENTITY_TOKEN_FILE"
  ];
  assert.deepEqual([...reads].sort(), expected);
  const described = JSON.parse(readFileSync(path.join(REPO_ROOT, "scripts", "docs", "env-descriptions.json"), "utf8")).variables;
  for (const name of expected) assert.ok(Object.hasOwn(described, name), `${name} has a description`);
});

test("scanned files: package sources and Harbor entry, no tests, TUI, or generated models.dev snapshot", () => {
  assert.equal(isScannedFile("integrations/harbor/omega-entry.mjs"), true);
  assert.equal(isScannedFile("integrations/harbor/omega-entry.test.mjs"), false);
  assert.equal(isScannedFile("packages/core/src/models.ts"), true);
  assert.equal(isScannedFile("packages/core/src/model-registry/models-dev-providers.ts"), false);
  assert.equal(isScannedFile("packages/core/src/model-registry/models-dev-routes.ts"), true);
  assert.equal(isScannedFile("packages/core/src/models.test.ts"), false);
  assert.equal(isScannedFile("packages/cli/src/chat/tui/app.ts"), false);
  assert.equal(isScannedFile("packages/cli/src/chat/vertex-backend.ts"), true);
  assert.equal(isScannedFile("packages/core/dist/models.js"), false);
});

test("every read shape is a read, on the line it is on", () => {
  const text = [
    "const a = process.env.OMEGA_A;",
    "const b = env?.OMEGA_B ?? env[\"OMEGA_C\"];",
    "const { OMEGA_D, OMEGA_E: renamed } = process.env;",
    "const KEY_ENV = \"OMEGA_F\";",
    "const f = env[KEY_ENV];"
  ].join("\n");
  const reads = scanText(text, everything).filter((hit) => hit.kind === "read");
  assert.deepEqual(
    reads.map((hit) => `${hit.name}:${hit.line}`).sort(),
    ["OMEGA_A:1", "OMEGA_B:2", "OMEGA_C:2", "OMEGA_D:3", "OMEGA_E:3", "OMEGA_F:5"]
  );
});

test("a line that reads a variable twice is one read site, so the page never cites a line twice", () => {
  const text = [
    "const set = typeof env.OMEGA_TWICE === \"string\" && env.OMEGA_TWICE.trim().length > 0;",
    "const named = pick(env, \"OMEGA_NAMED\") ?? pick(env, \"OMEGA_NAMED\");",
    "const both = env.OMEGA_BOTH ?? lookupEnv(\"OMEGA_BOTH\");"
  ].join("\n");
  assert.deepEqual(
    scanText(text, everything).map((hit) => `${hit.name}:${hit.line}:${hit.kind}`),
    ["OMEGA_TWICE:1:read", "OMEGA_NAMED:2:named", "OMEGA_BOTH:3:read"]
  );
});

test("hostVariable(\"X\") and hostVariable(ALIAS) are reads, and the alias's declaration names X (PPOLL-SANDBOX-c)", () => {
  const text = [
    "export const KEY_VARIABLE = \"OMEGA_HOSTED_KEY\";",
    "const key = options.key ?? hostVariable(KEY_VARIABLE);",
    "const url = options.url ?? hostVariable(\"OMEGA_HOSTED_URL\") ?? DEFAULT;",
    "const other = hostVariable( 'OMEGA_HOSTED_SPACED' );",
    "const computed = hostVariable(name);"
  ].join("\n");
  assert.deepEqual(
    scanText(text, everything).map((hit) => `${hit.name}:${hit.line}:${hit.kind}`),
    ["OMEGA_HOSTED_KEY:1:named", "OMEGA_HOSTED_KEY:2:read", "OMEGA_HOSTED_URL:3:read", "OMEGA_HOSTED_SPACED:4:read"]
  );
});

test("KNOWN POSITIVE: the hosted providers' key, URL and domain variables are read where they call hostVariable", () => {
  const described = JSON.parse(readFileSync(path.join(REPO_ROOT, "scripts", "docs", "env-descriptions.json"), "utf8")).variables;
  const expected = { "daytona.ts": ["DAYTONA_API_KEY", "DAYTONA_API_URL"], "e2b.ts": ["E2B_API_KEY", "E2B_DOMAIN"] };
  for (const [file, names] of Object.entries(expected)) {
    const text = readFileSync(path.join(REPO_ROOT, "packages", "sandbox-hosted-provider", "src", file), "utf8");
    const lines = text.split("\n");
    const reads = scanText(text, (name) => Object.hasOwn(described, name)).filter((hit) => hit.kind === "read");
    assert.deepEqual(reads.map((hit) => hit.name).sort(), names, file);
    for (const hit of reads) assert.match(lines[hit.line - 1], /\bhostVariable\(/, `${file}:${hit.line} calls hostVariable`);
  }
});

test("KNOWN POSITIVE: a lookup-table key is found as named, an error code is only a literal", () => {
  const text = [
    "const TABLE = {",
    "  openai: { apiKeyEnv: \"OPENAI_API_KEY\" },",
    "};",
    "const required = requiredEnv ?? [",
    "  \"OMEGA_ROOM_URL\",",
    "];",
    "if (code === \"OMEGA_PROVIDER_OVERLOADED\") retry();",
    "// process.env.OMEGA_IN_A_COMMENT"
  ].join("\n");
  const hits = scanText(text, everything);
  const kind = (name) => hits.filter((hit) => hit.name === name).map((hit) => hit.kind);
  assert.deepEqual(kind("OPENAI_API_KEY"), ["named"]);
  assert.deepEqual(kind("OMEGA_ROOM_URL"), ["named"]);
  assert.deepEqual(kind("OMEGA_PROVIDER_OVERLOADED"), ["literal"]);
  assert.deepEqual(kind("OMEGA_IN_A_COMMENT"), []);
});

// ── SDK ───────────────────────────────────────────────────────────────────────────────────────────

test("first sentence survives e.g. and pulls in a second sentence after a short first one", () => {
  assert.equal(
    firstSentence("Run one governed tool call, e.g. a shell command, end to end. Then more."),
    "Run one governed tool call, e.g. a shell command, end to end."
  );
  assert.equal(firstSentence("Compatibility shim. The module moved to `./x`. Old path kept."), "Compatibility shim. The module moved to `./x`.");
});

test("jsdoc above a declaration: first paragraph, tags dropped, links unwrapped", () => {
  const text = ["/**", " * Build a {@link Harness} handle.", " *", " * Long detail.", " * @param x the input", " */", "export function build(x) {}"].join("\n");
  assert.equal(jsdocAbove(text, 7), "Build a `Harness` handle.");
  assert.equal(jsdocAbove("const a = 1;\nexport function build() {}", 2), undefined);
});

test("a module's leading comment is read from // lines or a block", () => {
  assert.equal(leadingModuleComment("// Omega SDK shim.\n//\n// More.\nexport * from './x.js';\n"), "Omega SDK shim.");
  assert.equal(leadingModuleComment("import x from 'y';\n"), undefined);
});

test("REAL REPO: the SDK manifest resolves through @omega/core to declarations", () => {
  const manifest = readSdkManifest();
  assert.ok(manifest.names.includes("defineHarness"));
  const start = resolveSpecifier(path.join(REPO_ROOT, "packages", "sdk", "src", "index.ts"), "@omega/core/harness-os-sdk");
  assert.equal(path.relative(REPO_ROOT, start), path.join("packages", "core", "src", "harness-os-sdk.ts"));
  const found = findDeclaration("defineHarness", start);
  assert.ok(found, "defineHarness not found");
  assert.equal(found.file, "packages/core/src/harness-os/sdk/define-harness.ts");
  assert.equal(found.kind, "function");
});

test("the SDK reference names every entry point it would count but cannot, because its built file is missing", () => {
  // main() refuses to write or check the page while this list is not empty: a partial build would put a
  // dash where an entry point's value count belongs.
  const built = path.join(REPO_ROOT, "package.json");
  const missing = path.join(REPO_ROOT, "packages", "no-such-package", "dist", "index.js");
  assert.deepEqual(unbuiltEntryPoints([["@omega/built", built], ["@omega/missing", missing], ["@omega/built-too", built]]), ["@omega/missing"]);
  assert.deepEqual(unbuiltEntryPoints([["@omega/built", built]]), []);
});

// ── exit codes ────────────────────────────────────────────────────────────────────────────────────

test("every exit-code case names its code and the text it must print, and every shown case explains itself", () => {
  const cases = EXIT_CODE_SECTIONS.flatMap((section) => section.cases);
  assert.ok(cases.length > 30);
  for (const testCase of cases) {
    assert.ok(Number.isInteger(testCase.expect), `${testCase.args.join(" ")}: expect must be an integer`);
    assert.ok(testCase.says instanceof RegExp || (typeof testCase.says === "string" && testCase.says.length > 0), `${testCase.args.join(" ")}: says is empty`);
    if (!testCase.hidden) assert.ok(typeof testCase.note === "string" && testCase.note.length > 0, `${testCase.args.join(" ")}: note is empty`);
  }
});

test("the exit-code runner fires on a wrong code and on missing text (known positives)", { skip: !existsSync(path.join(REPO_ROOT, "packages", "cli", "dist", "index.js")) && "packages/cli/dist is not built" }, async () => {
  const { problems } = await runExitCodeCases([
    {
      title: "fixture",
      cases: [
        { args: ["serve"], expect: 0, says: "omega serve needs a bearer token" },
        { args: ["--version"], expect: 0, says: "text the CLI never prints" },
        { args: ["learn", "retention"], expect: 2, says: "Unknown learn subcommand" }
      ]
    }
  ]);
  assert.equal(problems.length, 2, problems.join("\n"));
  assert.match(problems[0], /omega serve: exited 1, expected 0/);
  assert.match(problems[1], /does not contain "text the CLI never prints"/);
});

test("REAL REPO: every citation of the CLI entry point on the exit-code page names the line that prints a thrown error, followed by exit code 1", () => {
  // The page's notes are written in the generator, so a change to packages/cli/src/index.ts that
  // moves these lines must move the generator's citations too, not only the generated page.
  const generator = readFileSync(path.join(REPO_ROOT, "scripts", "docs", "generate-exit-codes-reference.mjs"), "utf8");
  const cited = [...generator.matchAll(/packages\/cli\/src\/index\.ts:(\d+)/g)].map((match) => Number(match[1]));
  assert.equal(cited.length, 2, "the generator cites the entry point twice: the code-1 bullet and the no-such-command note");
  const lines = readFileSync(path.join(REPO_ROOT, "packages", "cli", "src", "index.ts"), "utf8").split("\n");
  for (const line of cited) {
    // fw107b r32 (c2.3) prints the thrown error with cli.writeStderrUnmasked, which writes to standard error with the
    // writer it had before runMainUntilExit masked it (cli-main.ts); before r32 the line called process.stderr.write.
    assert.match(lines[line - 1] ?? "", /(?:process\.stderr\.write|\bcli\.writeStderrUnmasked)\(/, `index.ts:${line} is not the line that prints a thrown error`);
    assert.match(lines[line] ?? "", /process\.exitCode = 1;/, `index.ts:${line + 1} does not set exit code 1`);
  }
});

test("the SDK reference calls the SDK and core published only when both have a publication receipt", async () => {
  const { sdkPublicationSentence } = await import("./generate-sdk-reference.mjs");
  const { loadDistribution, publishedNpmName } = await import("../release/coordinates.mjs");
  assert.equal(typeof sdkPublicationSentence, "function", "generate-sdk-reference.mjs exports sdkPublicationSentence");
  const distribution = loadDistribution();
  const sdk = publishedNpmName(distribution, "@omega/sdk");
  const core = publishedNpmName(distribution, "@omega/core");
  const receipt = (name, version = "0.1.0") => ({ package: name, version, registry: "https://registry.npmjs.org/", publishedAt: "2026-11-11T18:00:00Z" });
  const none = sdkPublicationSentence({ distribution, receipts: [] });
  assert.equal(/are published as|Install them in your project/.test(none), false, "no receipt: nothing is called published");
  assert.match(none, /has no publication receipt for either of them/);
  assert.equal(/installation|npm install/i.test(none), false, "no receipt: no pointer to install instructions");
  assert.ok(none.includes(sdk) && none.includes(core), "no receipt: the npm coordinates are named");
  const onlySdk = sdkPublicationSentence({ distribution, receipts: [receipt(sdk, "0.1.0")] });
  assert.equal(/are published as/.test(onlySdk), false, "one receipt is not both");
  assert.ok(onlySdk.includes(`has a publication receipt for \`${sdk}\` (version \`0.1.0\`) but not for \`${core}\``), "SDK-only: names the receipt it has and the one it lacks");
  const onlyCore = sdkPublicationSentence({ distribution, receipts: [receipt(core, "0.1.1")] });
  assert.ok(onlyCore.includes(`has a publication receipt for \`${core}\` (version \`0.1.1\`) but not for \`${sdk}\``) && !/are published as/.test(onlyCore), "core-only: names the receipt it has and the one it lacks");
  for (const text of [onlySdk, onlyCore]) assert.equal(/no publication receipt|installation|npm install/i.test(text), false, "a partial ledger neither denies the receipt it has nor points to install instructions");
  const both = sdkPublicationSentence({ distribution, receipts: [receipt(sdk, "0.1.0"), receipt(core, "0.1.1")] });
  assert.match(both, /are published as/);
  assert.ok(both.includes("`0.1.0`") && both.includes("`0.1.1`"), "each receipt's own version is quoted");
  // The real tree follows its own receipts, so recording a real publication needs no test change.
  const { loadPackagePublication } = await import("./generate-package-reference.mjs");
  const real = loadPackagePublication();
  const recorded = real.receipts.some((entry) => entry.package === sdk) && real.receipts.some((entry) => entry.package === core);
  assert.equal(/are published as/.test(sdkPublicationSentence()), recorded, "the real tree's sentence follows its publication receipts");
});
