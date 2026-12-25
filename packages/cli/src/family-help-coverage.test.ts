import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { registeredCommands } from "./cli-registered-commands.js";
import {
  commandGroups,
  familyAbsentFromReference,
  missingFromReference,
  parseFamilyHelp,
  referenceDocuments,
  unreadableFamilyHelp,
  type HelpSurface
} from "./family-help-coverage.js";
import { readCommandBlocks } from "./family-help-lexicon.js";
import { main } from "./index.js";
import { reviewedNestedHelpSurfaces } from "./reviewed-nested-help.js";
import { completeReference } from "./complete-reference.test-helper.js";

function separateTraceShipDescription(help: string): string {
  // Mark the column-zero overview as a description before discovering command groups.
  return help.replace(/^(omega trace ship) (sends the traces of the Studio runs\b)/mu, "$1  $2");
}

/**
 * The complete reference is `omega help --internal` (it was `help --all` until help-public.ts split the
 * public commands out). It
 * CALLS ITSELF "the complete command reference (every command + flag)". This test
 * is what can see a command that reference omits (OMEGA-QA-021 / GATE-RW-206, QA-0143).
 *
 * `family-command-coverage.test.ts` asserts every INVENTORY line reaches both surfaces. That is a
 * containment check in one direction only, so it is blind in the direction the defect actually ran:
 * a command in no inventory is missing from `help --all` and from the guard at the same time. At
 * f58c8374 it passed 29/29 while `omega memory put` and `omega workflow communication-policy
 * evolve-protocol` — both dispatched, both printed by their family's own `--help` — were absent
 * from the "complete" reference, along with FIFTY-SEVEN more across twenty other families (59 in
 * all; measured on this tree by stripping the supplement from the rendered reference and re-running
 * this sweep over all 100 registered commands and their groups).
 *
 * This guard has no inventory in it. It asks the CLI what `omega <family> --help` prints, for every
 * command main() dispatches and for every command group inside them, and asserts `help --all`
 * documents each one. Adding a command to a family's help without adding it to the reference fails
 * here, whether or not that family has an inventory.
 *
 * A guard that reads help is only as complete as its READER, which is how the first version of this
 * file went green while `omega bench --help` yielded nothing, so the third sweep below refuses to
 * accept a `Commands:` block that produces no command. Its limits are stated in
 * `family-help-lexicon.ts` and in the commit that added it; a blank line INSIDE a `Commands:` block
 * ends it, so a family that groups its commands that way would lose the tail quietly.
 *
 * In-process against `main()` for the same reason the other two help sweeps are: shelling out to
 * `dist/index.js` goes red whenever a build rewrites that directory underneath the run (QA-0147).
 */
describe("help --internal documents every command a family's own help advertises (GATE-RW-206)", () => {
  let cwd: string;
  let previousCwd: string;
  let home: string;

  beforeAll(() => {
    previousCwd = process.cwd();
    home = mkdtempSync(path.join(tmpdir(), "omega-family-help-home-"));
    cwd = mkdtempSync(path.join(tmpdir(), "omega-family-help-cwd-"));
    process.chdir(cwd);
    process.env.HOME = home;
    process.env.OMEGA_HOME = home;
  });

  afterAll(() => {
    process.chdir(previousCwd);
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  /** Run `omega <argv>` in-process and return everything it printed. */
  async function runCli(argv: readonly string[]): Promise<string> {
    let output = "";
    const capture = (chunk: string | Uint8Array): boolean => {
      output += chunk.toString();
      return true;
    };
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capture);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(capture);
    const previousExitCode = process.exitCode;
    try {
      process.exitCode = undefined;
      await main([...argv]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      process.exitCode = previousExitCode;
    }
    return output;
  }

  /** Every family help plus the help of every command group inside it. */
  async function helpSurfaces(family: string): Promise<HelpSurface[]> {
    const help = separateTraceShipDescription(await runCli([family, "--help"]));
    const surfaces: HelpSurface[] = [{ words: [family], help }, ...reviewedNestedHelpSurfaces(family)];
    const groups = new Set(commandGroups(parseFamilyHelp(help, [family])));
    // Ship has a dedicated help page even though it is a leaf. Include it alongside discovered groups.
    if (family === "trace") groups.add("ship");
    for (const group of groups) {
      const words = [family, ...group.split(" ")];
      surfaces.push({ words, help: await runCli([...words, "--help"]) });
    }
    return surfaces;
  }

  let fullHelp = "";
  const families = registeredCommands();
  beforeAll(async () => {
    fullHelp = completeReference();
  });

  it("reads the families out of main()'s own dispatch", () => {
    expect(families.length).toBeGreaterThan(40);
    expect(families).toContain("memory");
    expect(families).toContain("workflow");
  });

  it.each(families)("`omega help --internal` carries the family `omega %s --help` documents", async (family) => {
    const absent = familyAbsentFromReference(await runCli([family, "--help"]), family, fullHelp);
    expect(absent, `help --internal carries no line at all for omega ${family}`).toEqual([]);
  }, 60000);

  it.each(families)("`omega help --internal` documents every command `omega %s --help` advertises", async (family) => {
    const missing = missingFromReference(await helpSurfaces(family), fullHelp);
    expect(
      missing,
      `help --internal omits ${String(missing.length)} command(s) omega ${family} --help advertises`
    ).toEqual([]);
  }, 60000);

  /**
   * The guard against the guard. Two "green" runs on this row were a READER that met a layout it
   * did not know and said nothing: 29/29 while `omega memory put` was missing, then `paths=[]` for
   * `omega bench` — sixty-two commands, none seen — while three of them were missing from the
   * reference. A `Commands:` block that yields no command is now red here, so the next unknown
   * layout announces itself instead of passing.
   */
  it.each(families)("the parser can read every `Commands:` block `omega %s --help` prints", async (family) => {
    const unread: string[] = [];
    for (const surface of await helpSurfaces(family)) {
      unread.push(...unreadableFamilyHelp(surface.help, surface.words));
    }
    expect(
      unread,
      `omega ${family} --help has a Commands: block this guard cannot turn into commands`
    ).toEqual([]);
  }, 60000);
});

/**
 * The parser's judgement calls, pinned so a future red run is diagnosable.
 *
 * Each case is a shape that actually appears in this CLI's help and that a naive reader gets wrong.
 */
describe("family help parser", () => {
  it("reads a plain subcommand and its nested group", () => {
    const shape = parseFamilyHelp(
      [
        "omega workflow communication-policy evolve-protocol --workflow-eval-result workflow.eval.json [--json]",
        "omega workflow communication-policy get <policyRecordId> [--json]"
      ].join("\n"),
      ["workflow"]
    );
    expect([...shape.paths].sort()).toEqual([
      "communication-policy",
      "communication-policy evolve-protocol",
      "communication-policy get"
    ]);
  });

  it("treats a documented value alternative as an argument, not a subcommand", () => {
    // `omega login claude` is a VENDOR, and the family says so one line above.
    const shape = parseFamilyHelp(
      [
        "omega login [claude|anthropic|openai] [--api-key | --reuse | --oauth] [--key-stdin | --key <value>]",
        "  omega login claude        open the Anthropic Console's API-keys page, then paste the key (hidden prompt)"
      ].join("\n"),
      ["login"]
    );
    expect(shape.valueAlternatives.get("")).toEqual(new Set(["claude", "anthropic", "openai"]));
  });

  it("reads an unbracketed pipe run as sibling commands, not as one value", () => {
    // Both shapes are real: `omega plugins --help` and `omega runtime-adapter --help` print them.
    // Read as a value, all six commands vanish from the sweep — the guard's own version of the
    // defect it exists to catch.
    expect([...parseFamilyHelp("omega plugins enable|disable <id>", ["plugins"]).paths].sort()).toEqual([
      "disable",
      "enable"
    ]);
    const lifecycle = parseFamilyHelp(
      "omega runtime-adapter promote|accept|reject|retire <adapterId> [--reason text] [--json]",
      ["runtime-adapter"]
    );
    expect([...lifecycle.paths].sort()).toEqual(["accept", "promote", "reject", "retire"]);
    expect(lifecycle.valueAlternatives.get("")?.has("promote") ?? false).toBe(false);
  });

  it("still reads a BRACKETED pipe run as one value", () => {
    // The bracket is the whole distinction, so pin both sides of it.
    const shape = parseFamilyHelp("omega model smoke [echo|chat-completions-compatible] [--json]", ["model"]);
    expect([...shape.paths]).toEqual(["smoke"]);
    expect(shape.valueAlternatives.get("smoke")).toEqual(new Set(["echo", "chat-completions-compatible"]));
  });

  it("does not let a `<subcommand>` synopsis hide the real subcommands under it", () => {
    // `omega society <subcommand>` names no alternatives, so `form` and `optimize` still count.
    const shape = parseFamilyHelp(
      [
        "omega society <subcommand> [options]",
        "omega society optimize --fitness <fitness.json> [--json]",
        "omega society form --goal <text> --roster <roster.json> [--json]"
      ].join("\n"),
      ["society"]
    );
    expect([...shape.paths].sort()).toEqual(["form", "optimize"]);
    expect(shape.valueAlternatives.get("")?.has("form") ?? false).toBe(false);
  });

  it("stops at the description column and at placeholders", () => {
    const shape = parseFamilyHelp(
      ["omega account watch ID   pick a run already in flight back up", "omega account whoami     one line"].join("\n"),
      ["account"]
    );
    expect([...shape.paths].sort()).toEqual(["watch", "whoami"]);
  });

  it("ignores prose that happens to start with the family name", () => {
    const shape = parseFamilyHelp("omega account — sign in to an Omega deployment as a person.", ["account"]);
    expect([...shape.paths]).toEqual([]);
  });

  it("counts a command carried alongside others on one reference line", () => {
    const lines = ["omega mcp list | get <name> | remove <name> | add-json <name> '{…}'"];
    expect(referenceDocuments(lines, ["mcp"], "get")).toBe(true);
    expect(referenceDocuments(lines, ["mcp"], "enable")).toBe(false);
  });

  it("will not let one family's line satisfy another family's command", () => {
    expect(referenceDocuments(["omega prompt list [--json]"], ["proof"], "list")).toBe(false);
  });

  it("calls a path with two or more children a command group", () => {
    const shape = parseFamilyHelp(
      ["omega memory block create --label x", "omega memory block list [--json]", "omega memory put --content x"].join(
        "\n"
      ),
      ["memory"]
    );
    expect(commandGroups(shape)).toEqual(["block"]);
  });

  it("catches a family the reference carries no line for at all", () => {
    // `omega gateway --help` offers no command word to look up — only a bracketed synopsis — so the
    // subcommand sweep sees nothing while the whole family is missing.
    const help = "omega gateway <connect|approve|status|disconnect>   owner setup and pairing management";
    expect(familyAbsentFromReference(help, "gateway", "omega chat [--backend echo|gateway]\n")).toEqual([
      "omega gateway <connect|approve|status|disconnect>"
    ]);
    expect(familyAbsentFromReference(help, "gateway", "  omega gateway <connect|approve|status|disconnect>\n")).toEqual(
      []
    );
  });

  it("exempts an alias, whose help prints the canonical name", () => {
    // `omega prompts --help` prints `omega prompt list …`, so it advertises nothing under `prompts`
    // and must not be demanded of the reference. Forty-three commands share this shape.
    expect(familyAbsentFromReference("omega prompt list [--json]", "prompts", "omega chat\n")).toEqual([]);
  });

  it("does not mistake a family's one-line description for usage", () => {
    // `omega doctor — checking your setup` starts with the family name and documents no invocation.
    expect(familyAbsentFromReference("omega doctor — checking your setup", "doctor", "omega chat\n")).toEqual([]);
  });

  it("counts a bare invocation as the family being present", () => {
    expect(familyAbsentFromReference("omega setup [--add] [--force]", "setup", "  omega setup\n")).toEqual([]);
  });

  it("names the missing command the way a user would type it", () => {
    const surfaces: HelpSurface[] = [{ words: ["memory"], help: "omega memory put --content \"...\" [--json]" }];
    expect(missingFromReference(surfaces, "omega memory list [--json]\n")).toEqual(["omega memory put"]);
  });

  it("distinguishes trace shipping prose from command usage", () => {
    const help = separateTraceShipDescription([
      "omega trace", "", "Commands:",
      "  omega trace ship <target>",
      "  omega trace ship sends <target>", "",
      "omega trace ship sends the traces of the Studio runs in a time window to an OTLP/HTTP collector."
    ].join("\n"));
    const surfaces: HelpSurface[] = [{ words: ["trace"], help }];
    expect(missingFromReference(surfaces, "omega trace ship <target>\n")).toEqual(["omega trace ship sends"]);
  });
});

/**
 * The two layouts the FIRST version of this guard could not see, and the check that makes a third
 * one loud (GATE-RW-206, second review).
 *
 * Every string below is the shape the CLI actually prints: `omega bench --help` (a bare `Commands:`
 * block whose description column is sometimes one space wide and sometimes the next line down),
 * `omega blueprint --help` (description on the following line), `omega gaia --help` (a `usage: `
 * label), and `omega contexts --help` (an alias whose block spells the canonical family).
 */
describe("family help layouts the qualified reader alone cannot see", () => {
  const BENCH_HELP = [
    "omega bench",
    "",
    "Commands:",
    "  inspect <taskDir>       Read task.yaml and show the benchmark run plan.",
    "  official-campaign       Plan or run gated 1/10/100/1000/10000-trial official Harbor campaigns.",
    "  self-improvement-import Import generation-run self-improvement benchmark evidence.",
    "  submission-transport-execute",
    "                         Produce or execute a guarded transport receipt from a transport plan.",
    "",
    "Common options:",
    "  --json                  Print machine-readable output."
  ].join("\n");

  it("reads a bare `Commands:` block as this family's subcommands", () => {
    // Read as qualified lines only, `omega bench` yields NOTHING — sixty-two real commands, zero
    // seen, guard green. That is the defect this case exists to keep closed.
    expect([...parseFamilyHelp(BENCH_HELP, ["bench"]).paths].sort()).toEqual([
      "inspect",
      "official-campaign",
      "self-improvement-import",
      "submission-transport-execute"
    ]);
  });

  it("keeps a bare entry's description out of the command path", () => {
    // `self-improvement-import Import …` has a ONE-space gap, and the long entry's description is a
    // separate, deeper-indented line. Neither may become a subcommand.
    const paths = [...parseFamilyHelp(BENCH_HELP, ["bench"]).paths];
    expect(paths.some((path) => path.includes(" "))).toBe(false);
    expect(paths).not.toContain("produce");
  });

  it("reads a bare block whose descriptions sit on the next line", () => {
    const help = [
      "omega blueprint",
      "",
      "Commands:",
      "  from-spec --spec omega.agent.json --out omega.blueprint.json",
      "      Generate a portable AgentBlueprint graph from an AgentSpec.",
      "  validate <omega.blueprint.json> [--json]",
      "      Parse, validate, and summarize a builder blueprint."
    ].join("\n");
    expect([...parseFamilyHelp(help, ["blueprint"]).paths].sort()).toEqual(["from-spec", "validate"]);
  });

  it("does not read `Options:` entries as commands", () => {
    const help = ["omega blueprint", "", "Options:", "  --no-gates    Omit default release gates."].join("\n");
    expect([...parseFamilyHelp(help, ["blueprint"]).paths]).toEqual([]);
  });

  it("drops a `usage: ` label so the line underneath is still a usage line", () => {
    // `omega gaia --help` prints one line and it is labelled. Unlabelled, the family advertised
    // nothing, was exempted as if it were an alias, and was missing from help --all outright.
    const help = "usage: omega gaia run --tasks <tasks.json> [--max <n>] [--json]\n";
    expect([...parseFamilyHelp(help, ["gaia"]).paths]).toEqual(["run"]);
    expect(familyAbsentFromReference(help, "gaia", "omega chat\n")).toEqual([
      "omega gaia run --tasks <tasks.json> [--max <n>] [--json]"
    ]);
  });

  it("reports a `Commands:` entry it cannot classify instead of ignoring it", () => {
    const help = ["omega future", "", "Commands:", "  ==> do-a-thing <==   a layout nobody taught it"].join("\n");
    expect(readCommandBlocks(help).unread).toEqual(["==> do-a-thing <==   a layout nobody taught it"]);
    expect(unreadableFamilyHelp(help, ["future"])).toEqual(["==> do-a-thing <==   a layout nobody taught it"]);
  });

  it("reports a block that names no command for this family at all", () => {
    // A block of bracketed synopses yields no path: every alternative in it would be unguarded, so
    // it goes red rather than quiet.
    const help = ["omega future", "", "Commands:", "  omega future <list|verify|inspect>   everything"].join("\n");
    expect(parseFamilyHelp(help, ["future"]).paths.size).toBe(0);
    expect(unreadableFamilyHelp(help, ["future"])).toEqual(["omega future <list|verify|inspect>   everything"]);
  });

  it("exempts an alias whose block spells the canonical family", () => {
    // `omega contexts --help` prints `omega context …`. Zero paths under `contexts` is correct, not
    // blind, and the rule says so without a list of aliases to keep.
    const help = ["omega context", "", "Commands:", "  omega context list [--json]"].join("\n");
    expect(unreadableFamilyHelp(help, ["contexts"])).toEqual([]);
  });

  it("says nothing about a family that prints no `Commands:` block", () => {
    expect(unreadableFamilyHelp("omega auth <login|status|logout>\n", ["auth"])).toEqual([]);
  });
});
