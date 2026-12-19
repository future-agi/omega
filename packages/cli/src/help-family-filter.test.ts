import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { familyHelpFilter, subcommandHelpFilter } from "./help-family-filter.js";
import { AWAITING_OPTION_CLASSIFICATION, bin, inBatches, linesWithFamily, run, useScratch } from "./help-family-filter.test-helper.js";
import { feedable, hiddenOptions, inputOptionsIn, OPTION_SOURCES, publicCommand, sourcesOf, withoutHiddenGroups } from "./help-option-sources.js";
import { entryShows, PUBLIC_HELP_GROUPS, usageWords, type PublicHelpGroup } from "./help-public.js";
import { PERMISSIONS_COMMANDS } from "./family-command-lines.js";

/** PUBLIC_HELP_GROUPS with one family's subcommand list changed. */
function regrouped(family: string, change: (subcommands: readonly string[]) => readonly string[]): PublicHelpGroup[] {
  const known = PUBLIC_HELP_GROUPS.some((group) => group.families.some((entry) => entry.family === family));
  const groups = PUBLIC_HELP_GROUPS.map((group) => ({
    ...group,
    families: group.families.map((entry) => (entry.family === family ? { ...entry, subcommands: change(entry.subcommands ?? []) } : entry))
  }));
  return known ? groups : [...groups, { title: "extra", families: [{ family, subcommands: change([]) }] }];
}

describe("a public page's options follow from who writes their inputs (help-option-sources.ts)", () => {
  it("an option is hidden exactly when nothing public writes what it reads", () => {
    const hidden = hiddenOptions("release", PUBLIC_HELP_GROUPS);
    // No command writes these inputs in this release, but release create reads them and its gates use them, so they are
    // listed with a line that says the reader writes the file.
    for (const option of ["--launch-evidence-command-center-proof-receipt", "--workflow-room-proof-link", "--shared-memory-lease-learning-proof",
      "--ship-cockpit-route-dispatch"]) {
      expect(hidden.has(option), option).toBe(false);
    }
    // Written by commands that were internal before and are listed now: shown.
    for (const option of ["--agent-orchestration-receipt", "--runtime-session-communication-eval", "--prototype-readiness", "--delegated-work-store",
      "--a2a-trust-recovery", "--require-benchmark-evidence"]) {
      expect(hidden.has(option), option).toBe(false);
    }
    // Written by public commands, public tools, or the reader.
    for (const option of ["--model-route-policy", "--runtime-adapter-store", "--sdk-conformance-report", "--realtime-provider-conformance",
      "--release-artifact", "--a2a-trust-dispatch", "--eval-result"]) {
      expect(hidden.has(option), option).toBe(false);
    }
    // Hide a producer and its consumers' options go with it; make one public and they come back.
    expect(hiddenOptions("release", regrouped("model", (subs) => subs.filter((sub) => sub !== "route-policy"))).has("--model-route-policy")).toBe(true);
    expect(hiddenOptions("release", regrouped("runtime-session", () => ["orchestration-receipt"])).has("--agent-orchestration-receipt")).toBe(false);
    expect(publicCommand("release create", PUBLIC_HELP_GROUPS)).toBe(true);
    expect(publicCommand("release a2a-trust-remediation", PUBLIC_HELP_GROUPS)).toBe(true);
  });

  it("drops the bracketed group that names a hidden option, the innermost first, and nothing else", () => {
    const hidden = new Set(["--a", "--b"]);
    expect(withoutHiddenGroups("  omega x y --spec s.json [--a a.json] [--keep k] [--b|--c] [--json]", hidden)).toBe("  omega x y --spec s.json [--keep k] [--json]");
    expect(withoutHiddenGroups("  omega x [--c c (--a a.json|--d d)] [--json]", hidden)).toBe("  omega x [--json]");
    expect(withoutHiddenGroups("  omega x [--keep [--nested n]]", hidden)).toBe("  omega x [--keep [--nested n]]");
    // Nothing is hidden on a real page now: every option that runs is listed.
    const release = familyHelpFilter("release")!;
    const createLine = "  omega release create --spec a.json [--ship-cockpit-route-dispatch s.json] [--workflow-room-proof-link r.json] [--json]\n";
    expect(release(createLine)).toBe(createLine);
    expect(subcommandHelpFilter("release", "a2a-trust-repair-policy-apply")).toBeDefined();
    expect(subcommandHelpFilter("bench", "run")).toBeDefined();
    expect(familyHelpFilter("bench")).toBeDefined();
    expect(familyHelpFilter("nonesuch")).toBeUndefined();
  });

  it("reads a pipe run in the subcommand position as several subcommands, and shows the line only when all are public", () => {
    // `omega runtime-adapter promote|accept|reject|retire` read as no subcommand, so no filter could ever drop it and
    // no sweep saw the four (runtime-adapters.md teaches them, so they are public now).
    const line = "  omega runtime-adapter promote|accept|reject|retire <adapterId> [--reason text] [--json]";
    expect(usageWords(line)).toEqual({ family: "runtime-adapter", subcommand: "promote", subcommands: ["promote", "accept", "reject", "retire"] });
    expect(usageWords("  omega release create --spec a.json")).toEqual({ family: "release", subcommand: "create", subcommands: ["create"] });
    expect(usageWords("  omega auth <login|status|logout>")?.subcommands).toEqual([]);
    const entry = { family: "runtime-adapter", subcommands: ["save", "promote"] };
    expect(entryShows(entry, ["promote"])).toBe(true);
    expect(entryShows(entry, ["promote", "review"])).toBe(false);
    expect(entryShows(entry, [])).toBe(true);
    // Every runtime-adapter subcommand is listed, review included, so a pipe run that includes it stays, with the line under it.
    const page = familyHelpFilter("runtime-adapter")!(
      [
        "  omega runtime-adapter save <manifest.json> [--json]",
        line,
        "  omega runtime-adapter review|promote <adapterId> --status accepted [--json]",
        "      Record a lifecycle review.",
        "  omega runtime-adapter invoke <adapterId> --objective \"...\" [--json]",
        ""
      ].join("\n")
    );
    expect(page).toContain(line);
    expect(page).toContain("omega runtime-adapter review|promote");
    expect(page).toContain("Record a lifecycle review.");
    expect(page).toContain("omega runtime-adapter invoke");
  });

  it("finds the input options in help text: file values that are not outputs, and every --require-* gate", () => {
    expect(inputOptionsIn("[--spec omega.agent.json] [--out run.json] [--trace-out t.json] [--require-live] [--store <path>] [--port 8787] [--x a|b.json]").sort()).toEqual(
      ["--require-live", "--spec", "--store"]
    );
  });

  it("each input option resolves to one registry entry per family", () => {
    const families = PUBLIC_HELP_GROUPS.flatMap((group) => group.families.map((entry) => entry.family));
    const doubled = families.flatMap((family) =>
      [...new Set(OPTION_SOURCES.flatMap((source) => source.options))].filter((option) => sourcesOf(family, option).length > 1).map((option) => `${family} ${option}`)
    );
    expect(doubled).toEqual([]);
  });

  // Nothing ships hidden (owner order 11-19): an option that runs is listed. An input no command writes is listed with
  // a line saying the reader writes it (`authored`), never left off the page.
  it("every registry entry can be fed, so no page leaves an option out", () => {
    expect(OPTION_SOURCES.filter((source) => !feedable(source, PUBLIC_HELP_GROUPS)).flatMap((source) => source.options)).toEqual([]);
    const families = PUBLIC_HELP_GROUPS.flatMap((group) => group.families.map((entry) => entry.family));
    expect(families.flatMap((family) => [...hiddenOptions(family, PUBLIC_HELP_GROUPS)].map((option) => `${family} ${option}`))).toEqual([]);
    expect(OPTION_SOURCES.filter((source) => source.writtenBy !== undefined && source.writtenBy.length === 0 && source.authored === undefined)).toEqual([]);
  });

  it("splits the ship-cockpit pair by who supplies each: release report writes the plan, the reader picks the latency", () => {
    expect(sourcesOf("workflow", "--ship-cockpit-route-dispatch-plan").map((source) => source.writtenBy)).toEqual([["release report"]]);
    expect(sourcesOf("release", "--ship-cockpit-target-closure-latency-ms").every((source) => source.authored !== undefined)).toBe(true);
  });

  it("keeps no family prose out of --help: the workflow line about --ship-cockpit-route-dispatch-plan is shown", () => {
    expect(PUBLIC_HELP_GROUPS.flatMap((group) => group.families).filter((entry) => entry.hiddenProse !== undefined).map((entry) => entry.family)).toEqual([]);
  });

  it("says on omega permissions watch what --state reads and that this build does not include the command that writes it", () => {
    const watch = PERMISSIONS_COMMANDS.lines.find((line) => line.usage.startsWith("omega permissions watch "))!;
    expect(watch.detail).toContain("--state");
    expect(watch.detail).toContain(".omega/personal-process.json");
    expect(watch.detail).toContain("omega personal start");
    expect(sourcesOf("permissions", "--state").every((source) => source.authored !== undefined)).toBe(true);
  });
});

useScratch();

// The other built-CLI checks are in help-family-filter-part2.test.ts, side by side with this file.
describe.skipIf(!existsSync(bin))("public help pages (built CLI)", () => {
  it("show no input option the registry does not know, and none whose input nothing public writes", async () => {
    const families = PUBLIC_HELP_GROUPS.flatMap((group) => group.families);
    const familyPages = await inBatches(families, 10, async (entry) => [entry, await run([entry.family, "--help"])] as const);
    const pages: Array<[string, string[]]> = [["help", ["help"]], ["help --all", ["help", "--all"]]];
    for (const [entry, result] of familyPages) {
      expect(result.status, `${entry.family} --help`).toBe(0);
      pages.push([`${entry.family} --help`, [entry.family, "--help"]]);
      const words = entry.subcommands ?? [...new Set([...result.stdout.matchAll(new RegExp(`^\\s+omega ${entry.family} ([a-z][a-z0-9-]*)`, "gmu"))].map((match) => match[1]!))];
      for (const word of words) pages.push([`${entry.family} ${word}`, [entry.family, word, "--help"]]);
    }
    expect(pages.length).toBeGreaterThan(150);
    const outputs = await inBatches(pages, 10, async ([page, args]) => [page, await run(args)] as const);
    const unknown = new Set<string>();
    const shownHidden = new Set<string>();
    for (const [page, result] of outputs) {
      expect(result.status, page).toBe(0);
      for (const [family, line] of linesWithFamily(page, result.stdout)) {
        if (family === undefined) continue;
        for (const option of inputOptionsIn(line)) {
          if (sourcesOf(family, option).length === 0 && !AWAITING_OPTION_CLASSIFICATION.includes(family)) unknown.add(`${family} ${option} (${page})`);
        }
        const hidden = hiddenOptions(family, PUBLIC_HELP_GROUPS);
        for (const option of line.match(/--[a-z0-9][a-z0-9-]*/gu) ?? []) if (hidden.has(option)) shownHidden.add(`${page}: ${option}`);
      }
    }
    expect([...unknown], "add each to help-option-sources-data.ts with who writes what it reads").toEqual([]);
    expect([...shownHidden]).toEqual([]);
  }, 600_000);
});
