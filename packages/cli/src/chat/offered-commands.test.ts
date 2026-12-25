/**
 * TUI-B09 (plan item X19; audit findings PWR-06 and FR-10; lead ruling 147: a command that does nothing is not
 * offered). What `/`, Ctrl-P, Tab completion and `/help all` offer: no dead-end or compatibility-only command, and
 * no maintainer command unless OMEGA_MAINTAINER=1.
 *
 * Only APIs that already existed before this batch are used here, so every case below fails at the base for
 * its own reason (the audit's repro), not because an import is missing.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { commandPaletteRecords, renderCommandPalette } from "./command-palette.js";
import { allSlashCommandEntries, allSlashCommandNames } from "./tui/slash.js";
import { slashMenuPlace } from "./tui/slash-menu-words.js";

/** The commands the audit ran (cmdrun batches cfg, dead and p02-helpall) plus the FR-10 rows; each changed nothing. */
const AUDIT_DEAD_ENDS = [
  "/yolo",
  "/tui",
  "/experimental",
  "/enable",
  "/disable",
  "/stickers",
  "/passes",
  "/scroll-speed",
  "/claude-api",
  "/desktop",
  "/fewer-permission-prompts",
  "/setup-bedrock",
  "/upgrade",
  "/image",
  "/heapdump",
  "/retry-start"
] as const;

/** The nine "(maintainers)" rows /help all listed, plus the compatibility inventory. */
const MAINTAINER_COMMANDS = [
  "/release",
  "/release-notes",
  "/dogfood",
  "/readiness",
  "/progress",
  "/blockers",
  "/todos",
  "/components",
  "/framework",
  "/platforms"
] as const;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the TUI command list (/, Ctrl-P and Tab completion) offers only commands that work", () => {
  it("lists none of the audit's dead-end commands", async () => {
    const listed = (await allSlashCommandEntries()).filter((entry) => entry.isAlias !== true).map((entry) => entry.name);
    const offered = AUDIT_DEAD_ENDS.filter((name) => listed.includes(name));
    expect(offered, `still offered: ${offered.join(", ")}`).toEqual([]);
  });

  it("does not complete them on Tab either", async () => {
    const names = await allSlashCommandNames();
    const completed = AUDIT_DEAD_ENDS.filter((name) => names.includes(name));
    expect(completed, `still completed: ${completed.join(", ")}`).toEqual([]);
  });

  it("lists no maintainer command unless OMEGA_MAINTAINER=1", async () => {
    const listed = (await allSlashCommandEntries()).map((entry) => entry.name);
    const offered = MAINTAINER_COMMANDS.filter((name) => listed.includes(name));
    expect(offered, `maintainer commands offered: ${offered.join(", ")}`).toEqual([]);
  });

  it("puts a built-in that has no tab of its own yet at the end of All, whatever its category", () => {
    for (const category of ["core", "setup", "native", undefined]) {
      expect(slashMenuPlace({ name: "/brand-new", ...(category !== undefined ? { category } : {}) }), category).toBe("rare");
    }
  });
});

describe("/help all lists every offered command once, in plain words", () => {
  it("lists none of the dead-end or maintainer commands", () => {
    const text = renderCommandPalette([], { showAll: true });
    const rowNames = [...text.matchAll(/^ {4}(\/[a-z][\w-]*)/gmu)].map((match) => match[1]);
    expect(rowNames.length).toBeGreaterThan(100);
    const offered = [...AUDIT_DEAD_ENDS, ...MAINTAINER_COMMANDS].filter((name) => rowNames.includes(name));
    expect(offered, `/help all still lists: ${offered.join(", ")}`).toEqual([]);
    // No row whose whole summary is a refusal ("/upgrade  does not open billing").
    expect(text).not.toMatch(/^ {4}\/\S+\s+(?:does not|sets up nothing|safety receipt)/mu);
    expect(text).not.toContain("(maintainers)");
  });

  it("names each command once, without alias lists, usage forms or release-proof lines", () => {
    const text = renderCommandPalette([], { showAll: true });
    const rowNames = [...text.matchAll(/^ {4}(\/[a-z][\w-]*)/gmu)].map((match) => match[1]);
    expect(new Set(rowNames).size).toBe(rowNames.length);
    expect(text).not.toContain("(aliases:");
    expect(text).not.toContain("Outcome tabs:");
    expect(text).not.toContain("Tab filters:");
    expect(text).not.toMatch(/Release (proof|checklist|run|evidence|package|notes|handoff)/u);
    expect(text).toContain("    /model ");
    expect(text).toContain("In-session: `@path` attaches a workspace file or image (or paste images with `Ctrl+V`)");
  });

  it("lists the maintainer commands for OMEGA_MAINTAINER=1, still without the retired ones", () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1");
    const names = commandPaletteRecords([], { includeHidden: true }).map((row) => row.name);
    expect(names).toEqual(expect.arrayContaining([...MAINTAINER_COMMANDS]));
    expect(AUDIT_DEAD_ENDS.filter((name) => names.includes(name))).toEqual([]);
  });

  it("control: a working command keeps its row, its aliases and its usage in /help <command>", () => {
    const detail = renderCommandPalette([], { query: "/exit" });
    expect(detail).toContain("/exit — end the session (or Ctrl-D / EOF)");
    expect(detail).toContain("also   /quit, :q");
  });
});
