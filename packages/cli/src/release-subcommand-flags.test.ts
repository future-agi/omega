import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli-main.js";
import { subcommandHelpFilter } from "./help-family-filter.js";
import { hiddenOptions, inputOptionsIn, sourcesOf } from "./help-option-sources.js";
import { PUBLIC_HELP_GROUPS } from "./help-public.js";
import { releaseCommand, type ReleaseCommandIo } from "./release-command.js";
import { suggestFlag } from "./strict-flags.js";

// With one table for the whole family, `omega release list --policy release` was
// accepted because `create` reads `--policy`, and the flag was dropped. Each subcommand now accepts only
// the flags it reads, and its help lists exactly those.

interface Entry {
  readonly aliases: readonly string[];
  readonly valueFlags: readonly string[];
  readonly booleanFlags: readonly string[];
}

// The derivation is plain JavaScript outside src/ (it is also the generator), loaded by URL so the
// package build does not compile it.
const generator = new URL("../scripts/release-flag-inventory.mjs", import.meta.url).href;
const { deriveReleaseFlagInventory } = (await import(generator)) as { deriveReleaseFlagInventory: () => Record<string, Entry> };
const inventory = deriveReleaseFlagInventory();
const names = Object.keys(inventory);
const own = (name: string) => new Set([...inventory[name]!.valueFlags, ...inventory[name]!.booleanFlags]);

/** A flag a sibling reads and `name` does not: a sibling's switch when there is one, so nothing follows it. */
function siblingFlag(name: string): { readonly flag: string; readonly takesValue: boolean } {
  const mine = own(name);
  const siblings = names.filter((other) => other !== name);
  const switches = siblings.flatMap((other) => inventory[other]!.booleanFlags).filter((flag) => !mine.has(flag)).sort();
  if (switches.length > 0) return { flag: switches[0]!, takesValue: false };
  const values = siblings.flatMap((other) => inventory[other]!.valueFlags).filter((flag) => !mine.has(flag)).sort();
  return { flag: values[0]!, takesValue: true };
}

let tmp: string;
let cwd: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-release-subcommand-flags-"));
  cwd = process.cwd();
  // A subcommand that ignored the flag would run here, so its default stores land in the scratch folder.
  process.chdir(tmp);
});
afterEach(async () => {
  process.chdir(cwd);
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

async function release(args: string[]): Promise<{ code: number | string; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((stderr += chunk.toString()), true));
  const io: ReleaseCommandIo = {
    stdout: { write: (chunk: string) => void (stdout += chunk) },
    stdin: { async *[Symbol.asyncIterator]() {} } as unknown as ReleaseCommandIo["stdin"],
    env: {},
    fetch: (async () => {
      throw new Error("no network in this test");
    }) as unknown as typeof fetch
  };
  let code: number | string;
  try {
    code = await releaseCommand(args, io);
  } catch (error) {
    // A subcommand that ran past the flag check: the case fails on this value, not on the throw.
    code = `threw: ${(error as Error).message.split("\n")[0]}`;
  }
  vi.restoreAllMocks();
  return { code, stdout, stderr };
}

describe("the generated table is what release-command.ts reads", () => {
  it("RELEASE_SUBCOMMAND_FLAGS equals the derivation, subcommand by subcommand", async () => {
    const { RELEASE_SUBCOMMAND_FLAGS } = (await import("./release-flag-table.js")) as { RELEASE_SUBCOMMAND_FLAGS?: Record<string, Entry> };
    expect(JSON.parse(JSON.stringify(RELEASE_SUBCOMMAND_FLAGS ?? {}))).toEqual(inventory);
    // Every subcommand releaseCommand dispatches is in the table (21 at this head, with their aliases).
    expect(names).toContain("create");
    expect(names).toContain("promote");
    expect(names.length).toBeGreaterThanOrEqual(21);
  });
});

describe("a flag only a sibling subcommand reads exits 2", () => {
  it("omega release list --policy release: --policy is create's, so list refuses it", async () => {
    const r = await release(["list", "--policy", "release"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("omega release list: unknown flag --policy.\nNothing was run. `omega release list --help` lists its options.\n");
  });

  it("omega release promote rel_1 --eval-result e.json --json: --eval-result is create's", async () => {
    const r = await release(["promote", "rel_1", "--eval-result", "e.json", "--json"]);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout)).toEqual({
      ok: false,
      error: {
        code: "unknown-flag",
        command: "omega release promote",
        message: "omega release promote: unknown flag --eval-result.\nNothing was run. `omega release promote --help` lists its options.",
        problems: [{ token: "--eval-result", flag: "--eval-result", kind: "unknown" }]
      }
    });
  });

  it("an alias keeps its own name in the message: omega release ls --policy release", async () => {
    const r = await release(["ls", "--policy", "release"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toBe("omega release ls: unknown flag --policy.\nNothing was run. `omega release ls --help` lists its options.\n");
  });

  it.each(names)("omega release %s refuses a sibling's flag with the unknown-flag message", async (name) => {
    const { flag, takesValue } = siblingFlag(name);
    expect(own(name).has(flag)).toBe(false);
    const r = await release([name, flag, ...(takesValue ? ["x"] : [])]);
    const suggestion = suggestFlag(flag, [...own(name)]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe(
      `omega release ${name}: unknown flag ${flag}${suggestion !== undefined ? ` (did you mean ${suggestion}?)` : ""}.\n` +
        `Nothing was run. \`omega release ${name} --help\` lists its options.\n`
    );
  });
});

describe("each subcommand accepts every flag it reads", () => {
  it.each(names)("omega release %s: every flag in its own table passes the check", async (name) => {
    const { parseReleaseSubcommandFlags } = await import("./release-subcommand-flags.js");
    for (const flag of inventory[name]!.valueFlags) {
      expect(parseReleaseSubcommandFlags(name, [flag, "x"]), `${name} ${flag}`).toEqual({ ok: true, args: [flag, "x"] });
    }
    for (const flag of inventory[name]!.booleanFlags) {
      expect(parseReleaseSubcommandFlags(name, [flag]), `${name} ${flag}`).toEqual({ ok: true, args: [flag] });
    }
  });

  // The family table matched only lower-case flags, so create's --contractPolicy (read beside
  // --contract-policy, release-command.ts:402) and online-evals' --minPassRate were refused as unknown.
  it("omega release create --contractPolicy release records the release as --contract-policy release does", async () => {
    const spec = path.join(tmp, "omega.agent.json");
    await writeFile(spec, JSON.stringify({ id: "support", name: "Support", instructions: "Answer briefly.", model: "echo", tools: [] }), "utf8");
    type CreatedRelease = { release: { status: string; evidence?: { kind: string; summary?: string }[] } };
    const runs: CreatedRelease[] = [];
    for (const flag of ["--contract-policy", "--contractPolicy"]) {
      const r = await release(["create", "--spec", spec, flag, "release", "--store", path.join(tmp, `${flag}.json`), "--json"]);
      expect(JSON.parse(r.stdout).error, flag).toBeUndefined();
      expect(r.stderr, flag).toBe("");
      runs.push(JSON.parse(r.stdout) as CreatedRelease);
    }
    // The contract policy the spec was evaluated under is recorded as the release's contract_policy evidence.
    const policyOf = (run: CreatedRelease) => run.release.evidence?.find((item) => item.kind === "contract_policy")?.summary;
    expect(policyOf(runs[0]!)).toMatch(/^Contract policy \S+ /u);
    expect(policyOf(runs[0]!)).not.toContain("development");
    expect(policyOf(runs[1]!)).toBe(policyOf(runs[0]!));
    expect(runs[1]!.release.status).toBe(runs[0]!.release.status);
  });
});

describe("each subcommand's help lists exactly the flags it accepts", () => {
  // `--help` and `--internal` are answered before the flag check: they ask for this page.
  const helpFlags = (text: string) =>
    new Set([...text.matchAll(/--[A-Za-z0-9][A-Za-z0-9-]*/gu)].map((match) => match[0]).filter((flag) => flag !== "--help" && flag !== "--internal"));

  it.each(names.flatMap((name) => [name, ...inventory[name]!.aliases].map((typed) => [typed, name] as const)))(
    "omega release %s --help lists the flags of %s, and no other",
    async (typed, name) => {
      const r = await release([typed, "--help"]);
      expect(r.code).toBe(0);
      expect(r.stdout.split("\n")[0]).toBe(`omega release ${name}${inventory[name]!.aliases.length > 0 ? ` (also: ${inventory[name]!.aliases.join(", ")})` : ""}`);
      expect([...helpFlags(r.stdout)].sort()).toEqual([...own(name)].sort());
    }
  );

  it("omega release list --help, whole", async () => {
    const r = await release(["list", "--help"]);
    expect(r.stdout).toBe(
      [
        "omega release list (also: ls)",
        "",
        "Usage:",
        "  omega release list [--store .omega/releases.json] [--agent-id agent] [--environment production] [--status ready] [--json]",
        "",
        "Flags list reads (a flag it does not read exits 2):",
        "  --agent-id <value>",
        "  --environment <value>",
        "  --full",
        "  --json",
        "  --limit <value>",
        "  --release-store <value>",
        "  --status <value>",
        "  --store <value>",
        ""
      ].join("\n")
    );
  });

  // The header used to say "(any other flag exits 2)", also above create's public page, which leaves out 71 flags create
  // accepts (--require-tau-bench among them); and the footer said the help leaves flags out on an internal page that
  // prints every flag. Then a footer said the page "leaves out a flag whose input no command writes", without naming
  // one: 22 flags create reads were off the page. Every flag is listed now, so there is no footer.
  it("the header holds on the page the bin filters, which lists every flag, and there is no leaves-out footer", async () => {
    const create = subcommandHelpFilter("release", "create")!((await release(["create", "--help"])).stdout).split("\n");
    expect(create).toContain("Flags create reads (a flag it does not read exits 2):");
    // `omega bench` is listed now, so the benchmark gates it feeds are on create's page.
    expect(create).toContain("  --require-tau-bench");
    expect(own("create").has("--require-tau-bench")).toBe(true);
    expect(create.filter((line) => /leaves out/u.test(line))).toEqual([]);
    expect([...own("create")].filter((flag) => !create.some((line) => line === `  ${flag}` || line === `  ${flag} <value>`))).toEqual([]);
    expect(subcommandHelpFilter("release", "a2a-trust-recovery-rollback")).toBeDefined();
    const rollback = (await release(["a2a-trust-recovery-rollback", "--help"])).stdout.split("\n");
    expect(rollback).toContain("Flags a2a-trust-recovery-rollback reads (a flag it does not read exits 2):");
    expect(rollback).toContain("  --a2a-trust-recovery-rehearsal <value>");
    expect(rollback.filter((line) => /leaves out/u.test(line))).toEqual([]);
  });

  // The inputs of these flags are written by no omega command in this release, so each is named on a line of prose
  // that says what it reads and who writes it, not only in a usage line or a bare flag row.
  const CREATE_READER_WRITTEN = [
    "--workflow-room-proof-link", "--workflow-room-proof-repair-execution", "--require-workflow-room-proof-repair-execution",
    "--require-workflow-room-proof-repair-execution-evidence", "--require-workflow-proof-repair-execution",
    "--launch-evidence-command-center-proof-receipt", "--require-launch-evidence-command-center-ready",
    "--require-launch-evidence-command-center", "--require-launch-evidence-command-center-evidence", "--require-evidence-command-center",
    "--require-evidence-command-center-ready", "--require-builder-evidence-command-center", "--require-builder-evidence-command-center-ready",
    "--shared-memory-lease-learning-proof", "--require-shared-memory-lease-learning-applied", "--require-shared-memory-lease-learning",
    "--require-shared-memory-lease-learning-evidence", "--require-shared-memory-lease-learning-ready",
    "--ship-cockpit-route-dispatch", "--require-ship-cockpit-route-dispatch", "--require-ship-cockpit-route-dispatch-evidence",
    "--require-ship-route-dispatch"
  ];
  const prose = (page: string): string[] =>
    page.split("\n").filter((line) => !/^\s*omega /u.test(line) && !/^ {2}--/u.test(line) && /\S/u.test(line));
  const named = (lines: readonly string[], flag: string): boolean =>
    lines.some((line) => new RegExp(`(?<![\\w-])${flag}(?![\\w-])`, "u").test(line));

  it("names each create flag whose input no command writes on a line of prose, with who writes the file", async () => {
    expect(CREATE_READER_WRITTEN).toHaveLength(22);
    const create = subcommandHelpFilter("release", "create")!((await release(["create", "--help"])).stdout);
    expect(CREATE_READER_WRITTEN.filter((flag) => !named(prose(create), flag))).toEqual([]);
    expect(create).toContain("no omega command writes in this release");
  });

  it("names report's --ship-cockpit-target-closure-latency-ms on a line of prose that says what it sets", async () => {
    const report = subcommandHelpFilter("release", "report")!((await release(["report", "--help"])).stdout);
    expect(named(prose(report), "--ship-cockpit-target-closure-latency-ms")).toBe(true);
    expect(report).toContain("closure latency");
  });

  // The bin (runMain) passes a public subcommand's page through subcommandHelpFilter: it drops the options whose input no
  // public command writes (help-option-sources.ts), and help-family-filter.test.ts fails on a public page that shows an
  // input option the registry does not know. The alias gates release create reads (--require-benchmark beside
  // --require-benchmark-evidence) first reached a page here, so each is registered with the gate it stands for.
  const publicNames = names.filter((name) => subcommandHelpFilter("release", name) !== undefined);
  it.each(publicNames)("omega release %s --help from the bin lists its flags but those whose input no public command writes", async (name) => {
    const hidden = hiddenOptions("release", PUBLIC_HELP_GROUPS);
    const shown = subcommandHelpFilter("release", name)!((await release([name, "--help"])).stdout);
    expect([...helpFlags(shown)].sort()).toEqual([...own(name)].filter((flag) => !hidden.has(flag)).sort());
    const unknown = shown.split("\n").flatMap((line) => inputOptionsIn(line)).filter((option) => sourcesOf("release", option).length === 0);
    expect(unknown).toEqual([]);
  });

  it("every subcommand has a page, and create's leaves out only inputs no command writes", async () => {
    expect(publicNames).toEqual(expect.arrayContaining(["create", "list", "promote", "online-eval-worker"]));
    expect(publicNames.some((name) => name.startsWith("a2a-trust-"))).toBe(true);
    const create = subcommandHelpFilter("release", "create")!((await release(["create", "--help"])).stdout);
    expect(create).toContain("  --eval-result <value>");
    expect(create).toContain("--require-benchmark-evidence");
    expect(create).toContain("--require-tau-bench");
    // No command writes the ship-cockpit dispatch input, but create reads it, so its flag is on the page.
    expect(create).toMatch(/--ship-cockpit-route-dispatch(?![-a-z])/u);
    expect((await release(["create", "--help"])).stdout).toContain("  --require-tau-bench\n");
  });

  it("a note under a sibling's entry that names the subcommand is part of its help", async () => {
    const note = "      online-evals and online-eval-worker also take [--include-unpinned|--include-unpinned-agent-observations].";
    for (const name of ["online-evals", "online-eval-worker"]) {
      const lines = (await release([name, "--help"])).stdout.split("\n");
      expect(lines.filter((line) => line === note), name).toHaveLength(1);
    }
    expect((await release(["list", "--help"])).stdout).not.toContain("also take");
  });

  it("omega release --help still prints the whole family", async () => {
    const r = await release(["--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout.startsWith("omega release\n\nCommands:\n")).toBe(true);
    for (const name of names) expect(r.stdout).toContain(`omega release ${name}`);
  });
});

// The CLI's dispatch (main) answered `omega release <subcommand> --help` itself, with the subcommand's one line of the
// complete reference, before releaseCommand could: the page above never reached the terminal, and that line names only
// some of the flags (list's names five of its eight). Now release answers its own subcommands' help (cli-subcommand-help.ts).
describe("omega release <subcommand> --help through the CLI's dispatch", () => {
  async function cli(args: string[]): Promise<string> {
    let out = "";
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => ((out += chunk.toString()), true));
    try {
      await main(args);
    } finally {
      write.mockRestore();
    }
    return out;
  }
  const pageFlags = (text: string) =>
    new Set([...text.matchAll(/--[A-Za-z0-9][A-Za-z0-9-]*/gu)].map((match) => match[0]).filter((flag) => flag !== "--help" && flag !== "--internal"));

  it.each(names)("main(['release', '%s', '--help']) prints that subcommand's page with exactly its flags", async (name) => {
    const page = await cli(["release", name, "--help"]);
    expect(page.split("\n")[0]).toBe(`omega release ${name}${inventory[name]!.aliases.length > 0 ? ` (also: ${inventory[name]!.aliases.join(", ")})` : ""}`);
    expect([...pageFlags(page)].sort()).toEqual([...own(name)].sort());
  });

  it("a help request after other arguments still runs nothing: omega release create --spec missing.json --help", async () => {
    const page = await cli(["release", "create", "--spec", path.join(tmp, "missing.json"), "--store", path.join(tmp, "r.json"), "--help"]);
    expect(page.split("\n")[0]).toBe("omega release create");
    await expect(readFile(path.join(tmp, "r.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});
