import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  bin,
  docsRoot,
  inBatches,
  linesWithFamily,
  markdownFiles,
  run,
  useScratch,
} from "./help-family-filter.test-helper.js";
import { hiddenOptions, OPTION_SOURCES, publicCommand } from "./help-option-sources.js";
import { PUBLIC_HELP_GROUPS, usageWords } from "./help-public.js";
import { RELEASE_SUBCOMMAND_FLAGS } from "./release-flag-table.js";

// The built-CLI checks of help-family-filter.test.ts after its first, so the two files run side by side.

useScratch();

describe.skipIf(!existsSync(bin))("public help pages (built CLI)", () => {
  it("list only public subcommands, name no internal one in their prose, and never fall back to another page", async () => {
    // runtime-adapter's page listed `promote|accept|reject|retire` (read as no subcommand, so never filtered) and its
    // prose named `invocation-poll`; `runtime-adapter promote --help` then fell through to the internal family page.
    const internal = new Map<string, Set<string>>();
    for (const line of (await run(["help", "--internal"])).stdout.split("\n")) {
      const words = usageWords(line);
      for (const subcommand of words?.subcommands ?? []) {
        if (!publicCommand(`${words!.family} ${subcommand}`, PUBLIC_HELP_GROUPS))
          internal.set(words!.family, (internal.get(words!.family) ?? new Set()).add(subcommand));
      }
    }
    const problems: string[] = [];
    const entries = PUBLIC_HELP_GROUPS.flatMap((group) => group.families);
    const pages = entries.flatMap((entry) => [
      [entry.family],
      ...(entry.subcommands ?? []).map((word) => [entry.family, word]),
    ]);
    for (const [args, result] of await inBatches(
      pages,
      10,
      async (words) => [words, await run([...words, "--help"])] as const,
    )) {
      const page = `${args.join(" ")} --help`;
      expect(result.status, page).toBe(0);
      if (result.stdout.includes("No separate usage line documents"))
        problems.push(`${page}: falls back to another page`);
      for (const line of result.stdout.split("\n")) {
        const words = usageWords(line);
        for (const subcommand of words?.subcommands ?? []) {
          if (!publicCommand(`${words!.family} ${subcommand}`, PUBLIC_HELP_GROUPS))
            problems.push(`${page}: lists ${words!.family} ${subcommand}`);
        }
        if (words !== undefined) continue;
        for (const subcommand of internal.get(args[0]!) ?? []) {
          if (
            subcommand.includes("-") &&
            new RegExp(`(?<![\\w-])${subcommand}(?![\\w-])`, "u").test(line)
          )
            problems.push(`${page}: prose names ${subcommand}`);
        }
      }
    }
    expect(problems).toEqual([]);
  }, 600_000);

  it("every option the registry feeds is on a page, and every command the registry names exists", async () => {
    const complete = (await run(["help", "--internal"])).stdout;
    const commands = new Set<string>();
    const optionsOf = new Map<string, Set<string>>();
    const note = (family: string, text: string): void => {
      const known = optionsOf.get(family) ?? new Set<string>();
      for (const option of text.match(/--[a-z0-9][a-z0-9-]*/gu) ?? []) known.add(option);
      optionsOf.set(family, known);
    };
    for (const [family, line] of linesWithFamily("help --internal", complete)) {
      const words = usageWords(line);
      if (words !== undefined) {
        commands.add(words.family);
        for (const subcommand of words.subcommands) commands.add(`${words.family} ${subcommand}`);
      }
      if (family !== undefined) note(family, line);
    }
    // A family's own complete page also documents options in prose and option tables.
    const publicFamilies = PUBLIC_HELP_GROUPS.flatMap((group) =>
      group.families.map((entry) => entry.family),
    );
    for (const [family, result] of await inBatches(
      publicFamilies,
      10,
      async (family) => [family, await run([family, "--help", "--internal"])] as const,
    )) {
      note(family, result.stdout);
    }
    // `help --all` folds a long usage line to its synopsis, so a subcommand page is where the rest of its options are read.
    for (const [family, words] of [["workflow", ["communication-policy"]]] as const)
      note(family, (await run([family, ...words, "--help"])).stdout);
    // So does each `omega release <subcommand>` page: it lists every flag that subcommand reads, aliases included.
    for (const [, result] of await inBatches(
      Object.keys(RELEASE_SUBCOMMAND_FLAGS),
      10,
      async (name) => [name, await run(["release", name, "--help", "--internal"])] as const,
    )) {
      note("release", result.stdout);
    }
    const missingCommands = OPTION_SOURCES.flatMap((source) =>
      (source.writtenBy ?? []).filter((command) => !commands.has(command)),
    );
    expect(missingCommands).toEqual([]);
    for (const source of OPTION_SOURCES.filter((candidate) => candidate.tool !== undefined)) {
      expect(existsSync(path.join(docsRoot, source.tool!.guide)), source.tool!.guide).toBe(true);
    }
    // Every option the registry names is one some printed page shows for a family in its scope: nothing is hidden.
    const stale = OPTION_SOURCES.flatMap((source) =>
      source.options.filter(
        (option) =>
          !(source.families ?? publicFamilies).some((family) => optionsOf.get(family)?.has(option)),
      ),
    );
    expect(stale).toEqual([]);
    const releaseCreate = (await run(["release", "create", "--help", "--internal"])).stdout;
    expect(releaseCreate).toContain("--agent-orchestration-receipt");
    expect(releaseCreate).toContain("--require-a2a-trust-recovery-rehearsal");
  }, 120_000);

  it("every `omega <family> <subcommand>` the guides teach is on public help", async () => {
    const guides = markdownFiles(docsRoot)
      .filter((file) => !file.endsWith(path.join("reference", "cli.md")))
      .map((file) => readFileSync(file, "utf8"));
    const complete = (await run(["help", "--all"])).stdout;
    const hidden = new Set<string>();
    for (const line of complete.split("\n")) {
      const words = usageWords(line);
      for (const subcommand of words?.subcommands ?? []) {
        if (!publicCommand(`${words!.family} ${subcommand}`, PUBLIC_HELP_GROUPS))
          hidden.add(`${words!.family} ${subcommand}`);
      }
    }
    // Every family and subcommand is listed, so nothing a guide teaches can be left out of help.
    expect(
      [...hidden].filter((command) =>
        guides.some((text) => new RegExp(`omega ${command}(?![a-z0-9-])`, "u").test(text)),
      ),
    ).toEqual([]);
  }, 120_000);

  it("the public docs do not document an option the help hides", () => {
    const leaks: string[] = [];
    for (const file of markdownFiles(docsRoot).filter(
      (candidate) => !candidate.endsWith(path.join("reference", "cli.md")),
    )) {
      const text = readFileSync(file, "utf8");
      // A family's own reference page (reference/cli/<family>.md) tables that family's flags: its rows are another
      // family's options only where the row names that family's command.
      const pageFamily = /^reference\/cli\/([a-z0-9-]+)\.md$/u.exec(
        path.relative(docsRoot, file).split(path.sep).join("/"),
      )?.[1];
      for (const entry of PUBLIC_HELP_GROUPS.flatMap((group) => group.families)) {
        if (!text.includes(`omega ${entry.family}`)) continue;
        const hidden = hiddenOptions(entry.family, PUBLIC_HELP_GROUPS);
        const rowsAreThisFamily = pageFamily === undefined || pageFamily === entry.family;
        text.split("\n").forEach((line, index) => {
          if (
            !line.includes(`omega ${entry.family}`) &&
            !(line.startsWith("|") && rowsAreThisFamily)
          )
            return;
          for (const option of line.match(/--[a-z0-9][a-z0-9-]*/gu) ?? []) {
            if (hidden.has(option))
              leaks.push(`${path.relative(docsRoot, file)}:${index + 1} ${option}`);
          }
        });
      }
    }
    expect(leaks).toEqual([]);
  });
});
