import { beforeAll, describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { CommandPalette } from "./CommandPalette.js";
import { defaultTuiTheme } from "../theme.js";
import { allSlashCommandEntries, type TuiSlashCommandInfo } from "../slash.js";
import { SLASH_MENU_FIRST, slashMenuOffers } from "../slash-menu-words.js";

const CMDS: TuiSlashCommandInfo[] = [
  {
    name: "/review",
    summary: "code-review a diff",
    usage: "/review [--uncommitted|--staged|scope]",
    acceptsArgs: true,
    category: "workflow",
    categoryLabel: "Workflow and Code",
    effectLabel: "asks the AI",
    safetyLabel: "Starts a model turn",
    examples: ["/review --staged"],
    safeNext: ["/diff --json"],
  },
  { name: "/forge", summary: "agent builds its own tools" }
];

const COMMAND_CENTER_CMDS: TuiSlashCommandInfo[] = [
  { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
  { name: "/workflow", summary: "choose route", category: "workflow", categoryLabel: "Workflow and Code" },
  { name: "/society", summary: "agent teams", category: "team", categoryLabel: "Agents and Background" },
  { name: "/task-tree", summary: "task progress", category: "team", categoryLabel: "Agents and Background" },
  { name: "/permissions", summary: "permission settings", category: "operator", categoryLabel: "Operator Controls" },
];

// The full command list loads its modules on first use. That is setup, not part of what a test here measures.
beforeAll(async () => {
  await allSlashCommandEntries();
}, 60_000);

describe("CommandPalette", () => {
  it("renders the prompt + command list with a compact detail card", () => {
    const frame = render(<CommandPalette theme={defaultTuiTheme} commands={CMDS} onSelect={() => {}} onCancel={() => {}} />).lastFrame() ?? "";
    const flattened = frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(frame).toContain("search commands");
    // It opens on All, like a bare "/": every command, and its tab beside the others.
    expect(frame).toContain("[All 2]  Code");
    expect(frame).toContain("/review");
    expect(frame).toContain("/forge");
    // The compact detail card: usage + example + next + plain-words meta.
    expect(flattened).toContain("about /review");
    // The card does NOT re-print the summary the highlighted row already shows: one sentence, once.
    expect(flattened).not.toContain("about /review code-review a diff");
    expect(flattened.match(/code-review a diff/g)?.length ?? 0).toBe(1);
    expect(flattened).toContain("usage /review [--uncommitted|--staged|scope]");
    expect(flattened).toContain("try /review --staged");
    expect(flattened).toContain("next /diff --json");
    expect(flattened).toContain("asks the AI");
    // The old duplicated coach block is gone.
    expect(flattened).not.toContain("do select /review");
    expect(flattened).not.toContain("goal ");
    expect(frame).toContain("Enter chooses · Esc back");
  });

  it("switches group tabs and returns the selected command object", async () => {
    const onSelect = vi.fn();
    const { lastFrame, stdin } = render(
      <CommandPalette theme={defaultTuiTheme} commands={CMDS} onSelect={onSelect} onCancel={() => {}} />
    );
    stdin.write("\x1B[C");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("[Code 1]"));
    expect(lastFrame() ?? "").not.toContain("/forge");
    stdin.write("\x1B[C");
    // The rare command is in no other tab: round the strip it is found in All, at the end.
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("[All 2]"));
    stdin.write("\x1B[B");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/❯ \/forge/u));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSelect).toHaveBeenCalledWith(CMDS[1]));
  });

  it("renders plain group tabs for command-center catalogs without journey chrome", () => {
    const frame = render(
      <CommandPalette theme={defaultTuiTheme} commands={COMMAND_CENTER_CMDS} onSelect={() => {}} onCancel={() => {}} />
    ).lastFrame() ?? "";
    const flattened = frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(frame).toContain("[All 5]  Agents  Settings");
    // The journey/flow guide chrome no longer renders in the palette.
    expect(flattened).not.toContain("plain type the task normally");
    expect(flattened).not.toContain("path /home ->");
  });

  // The palette listed rows as unbudgeted sibling <Text> nodes. Ink wraps siblings independently and
  // interleaves the wrapped lines by position, so an overrunning row lost its 2-space selection gutter
  // and dropped an orphaned tail into the list:
  //     ▸/actions      show after-turn copy, review, verify, and
  //                   handoff shortcuts
  //      /activity    show loading states, active-turn queue
  // Every content row must occupy exactly one line, whatever the width.
  it("never wraps a row: one line per command, gutter intact, at narrow widths", () => {
    // All three in one group: the names carry a suffix that no list knows, so they share the tab of a person's own commands.
    const wordy: TuiSlashCommandInfo[] = [
      { name: "/actions-x", summary: "show after-turn copy, review, verify, and handoff shortcuts", category: "extension", categoryLabel: "Extensions" },
      { name: "/activity-x", summary: "show loading states, active-turn queue behavior, and interrupt commands", category: "extension", categoryLabel: "Extensions" },
      { name: "/ask-x", summary: "ask/read-only mode prompt", category: "extension", categoryLabel: "Extensions" },
    ];
    for (const columns of [56, 64, 72, 100]) {
      const frame = render(
        <CommandPalette theme={defaultTuiTheme} commands={wordy} onSelect={() => {}} onCancel={() => {}} columns={columns} />
      ).lastFrame() ?? "";
      const lines = frame.split("\n");
      // A LIST row is "│ " + gutter("❯ " | "  ") + name — the detail card's "about /actions" and
      // "usage /actions" lines do not have that shape.
      const rowLines = lines.filter((line) => /^│ (❯ |  )\/(actions|activity|ask)\b/.test(line));
      // One line per command — a wrapped row would produce a second, gutter-less fragment.
      expect(rowLines.length, `columns=${columns}`).toBe(3);
      // No orphaned continuation: the tail words of the long summaries never appear alone on a line.
      for (const line of lines) {
        expect(line.trim(), `orphan at columns=${columns}`).not.toBe("handoff shortcuts");
        expect(line.trim(), `orphan at columns=${columns}`).not.toBe("commands");
      }
    }
  });

  // Without `columns` the detail card budgeted against a default 80 while the palette box was 60 wide,
  // so Ink truncated the card's own FIXED prefix and printed "abou/action …" for "about /actions".
  it("passes its real width to the detail card, so the card's own label is never shredded", () => {
    const long: TuiSlashCommandInfo[] = [{
      name: "/actions",
      summary: "show after-turn copy, review, verify, and handoff shortcuts",
      usage: "/actions [--json] | /shortcuts [--json] | /after-turn [--json]",
    }];
    const frame = render(
      <CommandPalette theme={defaultTuiTheme} commands={long} onSelect={() => {}} onCancel={() => {}} columns={64} />
    ).lastFrame() ?? "";
    expect(frame).toContain("about /actions");
    expect(frame).not.toContain("abou/");     // the label itself, clipped mid-word
    expect(frame).not.toMatch(/usage\/[a-z]/); // "usage/actions" — label collided with value
    // The usage value is longer than the box: it must be truncated onto ONE line, not wrapped into
    // a second line indented under nothing ("         [--json]").
    expect(frame.split("\n").filter((line) => line.trim() === "[--json]")).toEqual([]);
  });

  // TUI-B09 (X19; audit p22-palette, PWR-06). The real command list, as the App passes it: at 60x20 the palette
  // was 21 lines and its search line scrolled off the top; Basics held 54 commands; "perm" listed /bug, /color
  // and /effort after the one name match.
  it("fits the terminal: at most rows - 2 lines, search line first, at 60x20 and 80x24", async () => {
    const commands = await allSlashCommandEntries();
    for (const [columns, rows] of [[60, 20], [80, 24], [100, 30], [60, 12]] as const) {
      const frame = render(
        <CommandPalette theme={defaultTuiTheme} commands={commands} onSelect={() => {}} onCancel={() => {}} columns={columns} rows={rows} />
      ).lastFrame() ?? "";
      const lines = frame.split("\n");
      expect(lines.length, `${columns}x${rows}:\n${frame}`).toBeLessThanOrEqual(rows - 2);
      expect(lines[1], `${columns}x${rows}`).toContain("search commands");
      expect(lines.at(-2), `${columns}x${rows}`).toContain("Esc back");
    }
  });

  it("keeps every result reachable with ↓ when fewer rows fit", async () => {
    const commands = await allSlashCommandEntries();
    const { lastFrame, stdin } = render(
      <CommandPalette theme={defaultTuiTheme} commands={commands} onSelect={() => {}} onCancel={() => {}} columns={60} rows={12} />
    );
    const first = (lastFrame() ?? "").split("\n").filter((line) => /^│ (❯ |  )\//u.test(line));
    expect(first.length).toBeLessThan(10);
    for (let i = 0; i < first.length; i += 1) {
      stdin.write("\x1B[B");
    }
    await vi.waitFor(() => {
      const rowsNow = (lastFrame() ?? "").split("\n").filter((line) => /^│ (❯ |  )\//u.test(line));
      expect(rowsNow.at(-1)).toMatch(/^│ ❯ /u);
      expect(rowsNow[0]).not.toBe(first[0]);
    });
  });

  it("opens on All, in the order of the menu of /, with one plain sentence a row", async () => {
    const commands = await allSlashCommandEntries();
    const frame = render(
      <CommandPalette theme={defaultTuiTheme} commands={commands} onSelect={() => {}} onCancel={() => {}} columns={100} rows={40} />
    ).lastFrame() ?? "";
    const offered = commands.filter((command) => command.isAlias !== true && slashMenuOffers(command));
    expect(frame).toContain(`[All ${offered.length}]  Chat  Code  Agents  Settings`);
    const rows = [...frame.matchAll(/^│ (?:❯ | {2})(\/[\w-]+) +(.*?) *│$/gmu)];
    expect(rows.map((row) => row[1])).toEqual(SLASH_MENU_FIRST.slice(0, 10));
    expect(rows[0]?.[2]).toBe("choose the AI model");
  });

  // TUI-B09 verify, HIGH 2: the palette kept only the first ten results, so ↓ stopped before the end of a group.
  it("reaches every command of the open tab with ↓, more than ten included, then Enter runs the last", async () => {
    const commands = await allSlashCommandEntries();
    const onSelect = vi.fn();
    const { lastFrame, stdin } = render(
      <CommandPalette theme={defaultTuiTheme} commands={commands} onSelect={onSelect} onCancel={() => {}} columns={100} rows={40} />
    );
    const selectedName = () => /^│ ❯ (\/[\w-]+)/mu.exec(lastFrame() ?? "")?.[1];
    for (const label of ["Chat", "Code", "Agents"]) {
      stdin.write("\x1B[C");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`[${label} `));
    }
    const count = Number(/\[Agents (\d+)\]/u.exec(lastFrame() ?? "")?.[1]);
    expect(count).toBeGreaterThan(10);
    const seen = [selectedName()];
    for (let press = 1; press < count; press += 1) {
      stdin.write("\x1B[B");
      await vi.waitFor(() => expect(selectedName()).not.toBe(seen.at(-1)));
      seen.push(selectedName());
    }
    expect(new Set(seen).size).toBe(count);
    // At most ten rows are on screen at once; the window moved down to the last row.
    const rowsOnScreen = (lastFrame() ?? "").split("\n").filter((line) => /^│ (❯ |  )\//u.test(line));
    expect(rowsOnScreen.length).toBeLessThanOrEqual(10);
    expect(rowsOnScreen.at(-1)).toMatch(/^│ ❯ /u);
    stdin.write("\x1B[B");
    stdin.write("\r");
    await vi.waitFor(() => expect(onSelect).toHaveBeenCalledTimes(1));
    expect(onSelect.mock.calls[0]![0].name).toBe(seen.at(-1));
  });

  // TUI-B09 repair check, LOW R1: no cap on results. A search with more than twelve hits is walked past its
  // twelfth row; a 12-row cap (filteredResults.slice(0, 12)) would stop the selection there.
  it("reaches a search result past the twelfth with ↓: se has more than twelve hits", async () => {
    const commands = await allSlashCommandEntries();
    const { lastFrame, stdin } = render(
      <CommandPalette theme={defaultTuiTheme} commands={commands} onSelect={() => {}} onCancel={() => {}} columns={100} rows={40} />
    );
    const selectedName = () => /^│ ❯ (\/[\w-]+)/mu.exec(lastFrame() ?? "")?.[1];
    stdin.write("se");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("⌘ se"));
    const seen = [selectedName()];
    for (let press = 1; press <= 13; press += 1) {
      stdin.write("\x1B[B");
      await vi.waitFor(() => expect(selectedName()).not.toBe(seen.at(-1)));
      seen.push(selectedName());
    }
    expect(new Set(seen).size).toBe(14);
  });

  it("ranks a name match first when searching: perm → /permissions, /permission-profile, then the /permission-mode alias of /mode", async () => {
    const commands = await allSlashCommandEntries();
    const { lastFrame, stdin } = render(
      <CommandPalette theme={defaultTuiTheme} commands={commands} onSelect={() => {}} onCancel={() => {}} columns={100} rows={40} />
    );
    stdin.write("perm");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("⌘ perm"));
    const names = (lastFrame() ?? "").split("\n")
      .map((line) => /^│ (?:❯ | {2})(\/[\w-]+)/u.exec(line)?.[1])
      .filter((name): name is string => name !== undefined);
    expect(names.slice(0, 3)).toEqual(["/permissions", "/permission-profile", "/mode"]);
    expect(names).not.toContain("/experimental");
    expect(names).not.toContain("/fewer-permission-prompts");
  });
});


describe("DX8-CORE-06 palette paste", () => {
  it.each(["combined", "split"])("consumes %s paste framing and leaves the command selectable", async (mode) => {
    const command: TuiSlashCommandInfo = { name: "/model", summary: "select a model" };
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    const { stdin, lastFrame, unmount } = render(<CommandPalette theme={defaultTuiTheme} commands={[command]} onSelect={onSelect} onCancel={onCancel} />);
    try {
      if (mode === "combined") stdin.write("\x1b[200~model\x1b[201~");
      else { stdin.write("\x1b[200~"); stdin.write("model"); stdin.write("\x1b[201~"); }
      await vi.waitFor(() => {
        expect(lastFrame() ?? "").toContain("⌘ model");
        expect(lastFrame() ?? "").not.toMatch(/20[01]~/);
        expect(lastFrame() ?? "").toContain("❯ /model");
      });
      expect(onSelect).not.toHaveBeenCalled();
      expect(onCancel).not.toHaveBeenCalled();
      stdin.write("\r");
      await vi.waitFor(() => expect(onSelect).toHaveBeenCalledWith(command));
    } finally { unmount(); }
  });
  it("never treats pasted Enter or Ctrl-C as palette actions", async () => {
    const onSelect = vi.fn(); const onCancel = vi.fn();
    const { stdin, lastFrame, unmount } = render(<CommandPalette theme={defaultTuiTheme} commands={[{ name: "/model", summary: "select a model" }]} onSelect={onSelect} onCancel={onCancel} />);
    try {
      stdin.write("\x1b[200~"); stdin.write("model"); stdin.write("\r"); stdin.write("\u0003"); stdin.write("\x1b[201~");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("⌘ model"));
      expect(onSelect).not.toHaveBeenCalled(); expect(onCancel).not.toHaveBeenCalled();
      stdin.write("\x1b");
      await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
    } finally { unmount(); }
  });
});
