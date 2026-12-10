import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, runMain } from "./cli-main.js";
import { needsCentralHelp } from "./cli-command-help.js";
import { usagePaths } from "./cli-subcommand-help.js";
import { readDispatch } from "./dispatch-inventory.js";
import { canonicalHelpNames, FAMILY_HELP_ALIASES, familyHelpFilter, SUBCOMMAND_HELP_ALIASES, subcommandHelpFilter } from "./help-family-filter.js";
import { hiddenOptions, optionsIn } from "./help-option-sources.js";
import { entryShows, PUBLIC_HELP_GROUPS } from "./help-public.js";
import { RELEASE_SUBCOMMAND_FLAGS } from "./release-flag-table.js";

// Lead ruling 252: the bin filtered a help page by the word typed. `omega release scorecard --help` (scorecard is report's
// alias) printed report's page whole, with the option report's public page leaves out, under a footer that says the page
// leaves such options out; `omega releases --help` printed release's internal subcommands. A page is now filtered by the
// canonical family and subcommand, so an alias's page is its command's page.

/** Text written to stdout while `run` runs (runMain binds the stdout writer it finds, so it writes through this spy). The event loop turns once first: an in-process run settles on promises alone, so a row of them would keep the test worker from reading Vitest's task-update replies, which it gives up on after 60 s. */
async function capture(run: () => Promise<unknown>): Promise<string> {
  await new Promise<void>((resolve) => setImmediate(resolve)); let out = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => ((out += chunk.toString()), true));
  try {
    await run();
  } finally {
    write.mockRestore();
  }
  return out;
}
/** A page as the bin prints it: runMain is the bin's entry (index.ts), with the help filter and the line folding. */
const binPage = (args: readonly string[]): Promise<string> => capture(() => runMain([...args]));

const complete = await capture(() => main(["help", "--internal"]));
const documented = usagePaths(complete);
const publicEntries = new Map(PUBLIC_HELP_GROUPS.flatMap((group) => group.families).map((entry) => [entry.family, entry] as const));

// Every alias main()'s dispatch answers to, read out of the dispatch itself (dispatch-inventory.ts): in a branch that
// names a public family or a public family's subcommand, a name with no usage line of its own in the complete reference.
// A name with its own line (`runtime-adapter accept` beside `promote`, `schema proof-receipt`) is a command, not an alias.
const familyAliases = new Map<string, string>();
const subcommandAliases: Array<{ readonly family: string; readonly alias: string; readonly canonical: string }> = [];
const dispatchedNames = new Map<string, string[]>();
for (const command of readDispatch().commands) {
  if (command.parents.length === 0) {
    const family = command.names.find((name) => publicEntries.has(name));
    if (family === undefined) continue;
    for (const name of command.names) if (name !== family && !documented.has(name)) familyAliases.set(name, family);
  } else if (command.parents.length === 1) {
    const family = command.parents[0]!.find((name) => publicEntries.has(name));
    if (family === undefined) continue;
    dispatchedNames.set(family, [...(dispatchedNames.get(family) ?? []), ...command.names]);
    const canonical = command.names.find((name) => documented.has(`${family} ${name}`)) ?? command.names[0]!;
    for (const name of command.names) {
      if (name !== canonical && !documented.has(`${family} ${name}`)) subcommandAliases.push({ family, alias: name, canonical });
    }
  }
}
const partlyPublic = (family: string): boolean => publicEntries.get(family)?.subcommands !== undefined;
const releaseAliases = Object.entries(RELEASE_SUBCOMMAND_FLAGS).flatMap(([name, entry]) => entry.aliases.map((alias) => ({ alias, name })));

/** Two filters the bin could pick act the same: both absent, or both present and equal on every line of the complete reference. */
function sameFilter(a: ((text: string) => string) | undefined, b: ((text: string) => string) | undefined): boolean {
  return a === undefined || b === undefined ? a === b : a(complete) === b(complete);
}

let tmp: string;
let cwd: string;
beforeEach(() => {
  // A help request runs nothing; were one to run, its default stores land in a scratch folder.
  tmp = mkdtempSync(path.join(os.tmpdir(), "omega-help-aliases-"));
  cwd = process.cwd();
  process.chdir(tmp);
});
afterEach(() => {
  process.chdir(cwd);
  rmSync(tmp, { recursive: true, force: true });
});

describe("the help filter's alias map is the dispatch's", () => {
  it("reads the aliases this ruling is about out of the dispatch", () => {
    expect(familyAliases.get("releases")).toBe("release");
    expect(familyAliases.get("providers")).toBe("provider");
    expect(subcommandAliases).toContainEqual({ family: "release", alias: "scorecard", canonical: "report" });
    expect(subcommandAliases).toContainEqual({ family: "proof", alias: "ls", canonical: "list" });
    expect(subcommandAliases).toContainEqual({ family: "model", alias: "route-policies", canonical: "route-policy" });
    // Names that share a branch but have usage lines of their own are commands, not aliases.
    expect(subcommandAliases.filter((entry) => entry.family === "runtime-adapter" && entry.alias === "accept")).toEqual([]);
    expect(subcommandAliases.filter((entry) => entry.family === "schema" && entry.alias === "proof-receipt")).toEqual([]);
    expect(familyAliases.has("learn")).toBe(false);
  });

  it("every family alias of a public family, and nothing else, is in FAMILY_HELP_ALIASES", () => {
    expect(Object.fromEntries([...familyAliases].sort())).toEqual(Object.fromEntries(Object.entries(FAMILY_HELP_ALIASES).sort()));
  });

  it("every subcommand alias of a family only partly public, and nothing else, is in the map (release's in its generated table)", () => {
    const expected: Record<string, Record<string, string>> = {};
    for (const { family, alias, canonical } of subcommandAliases) {
      if (!partlyPublic(family) || family === "release") continue;
      (expected[family] ??= {})[alias] = canonical;
    }
    expect(expected).toEqual(SUBCOMMAND_HELP_ALIASES);
    const release = subcommandAliases.filter((entry) => entry.family === "release").map(({ alias, canonical }) => `${alias}>${canonical}`).sort();
    expect(release).toEqual(releaseAliases.map(({ alias, name }) => `${alias}>${name}`).sort());
    expect(release).toContain("scorecard>report");
  });

  it("an alias becomes its canonical name, and a canonical name stays as it is (control)", () => {
    for (const [alias, family] of familyAliases) expect(canonicalHelpNames(alias).family, alias).toBe(family);
    for (const { family, alias, canonical } of subcommandAliases) {
      if (!partlyPublic(family)) continue;
      expect(canonicalHelpNames(family, alias), `${family} ${alias}`).toEqual({ family, subcommand: canonical });
    }
    for (const family of publicEntries.keys()) {
      expect(canonicalHelpNames(family).family).toBe(family);
      for (const subcommand of publicEntries.get(family)!.subcommands ?? []) {
        expect(canonicalHelpNames(family, subcommand), `${family} ${subcommand}`).toEqual({ family, subcommand });
      }
    }
  });
});

describe("the bin filters an alias's page as its command's", () => {
  it.each(subcommandAliases.map((entry) => [`${entry.family} ${entry.alias}`, `${entry.family} ${entry.canonical}`, entry] as const))(
    "omega %s --help gets the filter of omega %s --help",
    (_typed, _canonical, { family, alias, canonical }) => {
      expect(sameFilter(subcommandHelpFilter(family, alias), subcommandHelpFilter(family, canonical))).toBe(true);
    }
  );

  it.each([...familyAliases])("omega %s gets the filters of omega %s, on its own page and on every subcommand's", (alias, family) => {
    expect(sameFilter(familyHelpFilter(alias), familyHelpFilter(family))).toBe(true);
    const differ = [...new Set(dispatchedNames.get(family) ?? [])].filter(
      (subcommand) => !sameFilter(subcommandHelpFilter(alias, subcommand), subcommandHelpFilter(family, subcommand))
    );
    expect(differ).toEqual([]);
  });
});

describe("through the bin, every release alias's --help page is byte-identical to its subcommand's", () => {
  it("omega release scorecard --help is report's page, with every option report reads", async () => {
    const scorecard = await binPage(["release", "scorecard", "--help"]);
    expect(scorecard.split("\n")[0]).toBe("omega release report (also: scorecard)");
    expect(scorecard).toContain("--ship-cockpit-target-closure-latency-ms");
    expect(scorecard).toBe(await binPage(["release", "report", "--help"]));
    // --internal is an alias, not a switch: the page is the same with it.
    const internal = await binPage(["release", "scorecard", "--help", "--internal"]);
    expect(internal).toContain("--ship-cockpit-target-closure-latency-ms");
    expect(internal).toBe(scorecard);
    expect(internal).toBe(await binPage(["release", "report", "--help", "--internal"]));
  }, 120_000);

  it.each(releaseAliases.map(({ alias, name }) => [alias, name] as const))("omega release %s --help is omega release %s --help", async (alias, name) => {
    expect(await binPage(["release", alias, "--help"])).toBe(await binPage(["release", name, "--help"]));
  }, 120_000);

  it.each(releaseAliases.map(({ alias, name }) => [alias, name] as const))(
    "omega release %s --help --internal is omega release %s --help --internal (control)",
    async (alias, name) => {
      expect(await binPage(["release", alias, "--help", "--internal"])).toBe(await binPage(["release", name, "--help", "--internal"]));
    },
    120_000
  );

  it.each(Object.entries(RELEASE_SUBCOMMAND_FLAGS).flatMap(([name, entry]) => [name, ...entry.aliases].map((typed) => [typed, name] as const)))(
    "omega releases %s --help is omega release %s --help",
    async (typed, name) => {
      expect(await binPage(["releases", typed, "--help"])).toBe(await binPage(["release", name, "--help"]));
    },
    120_000
  );
});

describe("through the bin, a family alias's own --help page is its family's", () => {
  it("omega releases --help is omega release --help, every subcommand listed", async () => {
    const releases = await binPage(["releases", "--help"]);
    expect(releases).toMatch(/omega release a2a-trust-/u);
    expect(releases).toBe(await binPage(["release", "--help"]));
  }, 120_000);

  it.each([...familyAliases])("omega %s --help is omega %s --help", async (alias, family) => {
    const page = await binPage([alias, "--help"]);
    const canonical = await binPage([family, "--help"]);
    if (needsCentralHelp(alias)) {
      // The shared layer's page for an alias names it in its first line (cli-command-help.ts), by design.
      const [first, ...rest] = page.split("\n");
      expect(first).toBe(`omega ${family} (alias: omega ${alias})`);
      expect(rest).toEqual(canonical.split("\n").slice(1));
    } else {
      expect(page).toBe(canonical);
    }
  }, 120_000);
});

// Outside release an alias's page is not yet byte-identical to its command's: the shared help layer prints the typed path,
// or the family's whole section when the alias has no usage line of its own. These pages are pinned on what they leave out.
describe("through the bin, no alias page of a public subcommand shows an option its family hides", () => {
  it("omega workflow compare-eval --help, the alias of eval-compare, prints the same page with and without --internal", async () => {
    // release report writes the plan --ship-cockpit-route-dispatch-plan reads, so workflow hides nothing.
    expect(hiddenOptions("workflow", PUBLIC_HELP_GROUPS).has("--ship-cockpit-route-dispatch-plan")).toBe(false);
    // --internal is an alias, not a switch.
    expect(await binPage(["workflow", "compare-eval", "--help", "--internal"])).toBe(await binPage(["workflow", "compare-eval", "--help"]));
  }, 120_000);

  const publicAliases = subcommandAliases.filter(({ family, canonical }) => family !== "release" && entryShows(publicEntries.get(family)!, canonical));
  it.each(publicAliases.map((entry) => [`${entry.family} ${entry.alias}`, entry] as const))(
    "omega %s --help shows no option its family hides",
    async (_typed, { family, alias }) => {
      const hidden = hiddenOptions(family, PUBLIC_HELP_GROUPS);
      expect(optionsIn(await binPage([family, alias, "--help"])).filter((option) => hidden.has(option))).toEqual([]);
    },
    120_000
  );
});

const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.resolve(here, "..", "dist", "index.js");
const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-help-aliases-bin-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const run = (args: readonly string[]): Promise<{ status: number | null; stdout: string }> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: scratch,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: scratch, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", OMEGA_OFFLINE: "1", NODE_NO_WARNINGS: "1" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.on("close", (status) => resolve({ status, stdout }));
  });

describe.skipIf(!existsSync(bin))("the built bin: every alias's --help page is its command's", () => {
  it("every release alias, every releases page and every family alias's own page", async () => {
    const pairs: Array<readonly [readonly string[], readonly string[]]> = [
      ...releaseAliases.map(({ alias, name }) => [["release", alias, "--help"], ["release", name, "--help"]] as const),
      [["releases", "--help"], ["release", "--help"]],
      ...Object.entries(RELEASE_SUBCOMMAND_FLAGS).flatMap(([name, entry]) =>
        [name, ...entry.aliases].map((typed) => [["releases", typed, "--help"], ["release", name, "--help"]] as const)
      ),
      ...[...familyAliases].filter(([alias]) => !needsCentralHelp(alias)).map(([alias, family]) => [[alias, "--help"], [family, "--help"]] as const)
    ];
    const pages = new Map<string, { status: number | null; stdout: string }>();
    const keys = [...new Set(pairs.flatMap(([typed, canonical]) => [typed.join(" "), canonical.join(" ")]))];
    for (let start = 0; start < keys.length; start += 10) {
      await Promise.all(keys.slice(start, start + 10).map(async (key) => pages.set(key, await run(key.split(" ")))));
    }
    const differ = pairs.filter(([typed, canonical]) => pages.get(typed.join(" "))!.stdout !== pages.get(canonical.join(" "))!.stdout);
    expect(differ.map(([typed]) => typed.join(" "))).toEqual([]);
    for (const [key, result] of pages) expect(result.status, key).toBe(0);
    // Nothing is hidden: report's latency target and workflow's route-dispatch plan are on their pages.
    expect(pages.get("release scorecard --help")!.stdout).toContain("--ship-cockpit-target-closure-latency-ms");
    const workflowAlias = await run(["workflow", "compare-eval", "--help"]);
    expect(workflowAlias.status).toBe(0);
    expect(optionsIn(workflowAlias.stdout)).toContain("--ship-cockpit-route-dispatch-plan");
  }, 600_000);
});
