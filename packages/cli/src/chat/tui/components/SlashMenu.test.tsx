import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import {
  SlashMenu,
  SlashCommandHint,
  SlashNoMatchesHint,
  menuRows,
  activeSlashCommandHint,
  filterSlashEntries,
  slashMenuAction,
  slashMenuNoMatchSuggestions,
  slashMenuWindow,
  slashMenuRowBudget,
  truncatePathMiddle,
  SLASH_MENU_RESERVED_ROWS,
  type SlashMenuEntry
} from "./SlashMenu.js";
import { Composer } from "./Composer.js";
import { defaultTuiTheme } from "../theme.js";
import { allSlashCommandEntries } from "../slash.js";
import { slashCommandOpensArgumentComposer } from "../slash-command-preview.js";
// Loaded here, because the command list loads it on first use and a test's time limit should not cover that.
import "../../command-palette.js";

const plainFrame = (frame: string | undefined): string => (frame ?? "").replace(/\x1b\[[0-9;]*m/g, "");

const settleInkInput = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const entries: readonly SlashMenuEntry[] = [
  {
    name: "/model",
    summary: "switch the model",
    category: "core",
    categoryLabel: "Core",
    usage: "/model [model]",
    acceptsArgs: true,
    effectLabel: "instant — nothing sent to the AI",
    safetyLabel: "No model turn",
    examples: ["/model claude-opus"],
    safeNext: ["/models --json"]
  },
  { name: "/models", summary: "list models", category: "core", categoryLabel: "Core" },
  { name: "/memory", summary: "governed memory", aliases: ["/memories"], category: "memory", categoryLabel: "Memory" },
  { name: "/mcp", summary: "manage MCP servers", category: "capabilities", categoryLabel: "Capabilities" },
  { name: "/clear", summary: "clear the transcript", category: "session", categoryLabel: "Sessions" }
];

describe("filterSlashEntries", () => {
  it("returns [] when the value is not a sole slash token", () => {
    expect(filterSlashEntries("hello", entries)).toEqual([]);
    expect(filterSlashEntries("/model foo", entries)).toEqual([]); // space → command chosen
  });
  it("returns all entries for a bare '/'", () => {
    expect(filterSlashEntries("/", entries)).toHaveLength(entries.length);
  });
  it("lists every command on a bare '/': the everyday ones first, then the rest by name, the rare ones last", () => {
    const catalog: readonly SlashMenuEntry[] = [
      { name: "/zebra", summary: "extension command", category: "extension" },
      { name: "/help", summary: "show commands", category: "core" },
      { name: "/permissions", summary: "safety settings", category: "operator" },
      { name: "/memory", summary: "inspect memory", category: "memory" },
      { name: "/home", summary: "command center", category: "core" },
      { name: "/model", summary: "switch the model", category: "core" },
      { name: "/login", summary: "log in", category: "setup" },
      { name: "/stop", summary: "stop", category: "core" },
      { name: "/exit", summary: "quit", category: "session" },
      { name: "/heapdump", summary: "heap snapshot", category: "operator" },
      { name: "/models", summary: "alias for /model", isAlias: true, category: "core" },
    ];
    const shown = filterSlashEntries("/", catalog);
    // /zebra is a person's own command. /heapdump is not listed before it is typed, and an alias stub never is.
    expect(shown.map((entry) => entry.name)).toEqual(["/model", "/login", "/help", "/memory", "/exit", "/permissions", "/stop", "/zebra", "/home"]);
    expect(shown.every((entry) => entry.matchKind === "browse")).toBe(true);
  });
  it("prefix-matches the typed token", () => {
    expect(filterSlashEntries("/mo", entries).map((e) => e.name)).toEqual(["/model", "/models"]);
    expect(filterSlashEntries("/mem", entries).map((e) => e.name)).toEqual(["/memory"]);
    expect(filterSlashEntries("/zzz", entries)).toEqual([]);
  });
  it("looks a typed word up in the sentences too, behind the commands it names", () => {
    const catalog: readonly SlashMenuEntry[] = [
      { name: "/status", summary: "session glance", menuText: "model, level, folder and cost of this chat" },
      { name: "/cost", summary: "session token + USD total", menuText: "what this chat has cost so far" },
      { name: "/costume", summary: "dress up without debts" },
      { name: "/accost", summary: "talk to somebody" },
      { name: "/debug", summary: "runtime snapshot", menuText: "what debugging costs" },
    ];
    const names = (typed: string): readonly string[] => filterSlashEntries(typed, catalog).map((entry) => entry.name);
    // The exact name stays on top, then the sentences, then the advanced ones. Letters inside a word do not count.
    expect(names("/cost")).toEqual(["/cost", "/status", "/debug"]);
    expect(names("/cos")).toEqual(["/cost", "/costume", "/status", "/debug"]);
    expect(names("/co")).toEqual(["/cost", "/costume"]);
    // A name goes before a sentence, also the name of an advanced command.
    expect(names("/deb")).toEqual(["/debug", "/costume"]);
    expect(filterSlashEntries("/cost", catalog).map((entry) => entry.matchKind)).toEqual(["exact", "semantic", "semantic"]);
  });
  it("never lists alias stubs; typing the alias surfaces the canonical command", () => {
    const withAlias: readonly SlashMenuEntry[] = [
      { name: "/workflow", summary: "choose how tasks run", aliases: ["/route"], category: "workflow" },
      { name: "/route", summary: "alias for /workflow", isAlias: true, category: "workflow" },
    ];
    expect(filterSlashEntries("/rou", withAlias).map((e) => e.name)).toEqual(["/workflow"]);
    expect(filterSlashEntries("/w", withAlias).map((e) => e.name)).toEqual(["/workflow"]);
  });
  it("a typed word finds advanced commands too, behind the others; the exact name brings one to the top", () => {
    const tiered: readonly SlashMenuEntry[] = [
      { name: "/release", summary: "ship checklist (maintainers)", category: "core" },
      { name: "/resume", summary: "pick up a past conversation", category: "session" },
      { name: "/heapdump", summary: "heap snapshot", category: "operator" },
    ];
    expect(filterSlashEntries("/re", tiered).map((e) => e.name)).toEqual(["/resume", "/release"]);
    expect(filterSlashEntries("/release", tiered).map((e) => e.name)).toEqual(["/release"]);
    expect(filterSlashEntries("/heapd", tiered).map((e) => e.name)).toEqual(["/heapdump"]);
  });
  it("narrows as the query lengthens: a name match never falls back to the full catalog", () => {
    // Regression: every command's helper metadata mentions "/help <name>", so the old filter let
    // "/hel"/"/help" substring-match the ENTIRE catalog (145 rows) while "/he" matched 2.
    const catalog: readonly SlashMenuEntry[] = [
      { name: "/help", summary: "see what you can do here", category: "core", categoryLabel: "Core" },
      { name: "/health", summary: "runtime health", category: "operator", categoryLabel: "Operator Controls" },
      { name: "/model", summary: "switch the model", category: "core", categoryLabel: "Core" },
      { name: "/diff", summary: "see changes", category: "workflow", categoryLabel: "Workflow and Code" },
      { name: "/sessions", summary: "list sessions", category: "session", categoryLabel: "Sessions" },
      { name: "/memory", summary: "governed memory", category: "memory", categoryLabel: "Memory" },
    ];
    expect(filterSlashEntries("/he", catalog).map((e) => e.name)).toEqual(["/help", "/health"]);
    expect(filterSlashEntries("/hel", catalog).map((e) => e.name)).toEqual(["/help"]);
    expect(filterSlashEntries("/help", catalog).map((e) => e.name)).toEqual(["/help"]);
  });
  it("exact /continue is the continue verb — not /handoff (continuation) or /resume (alias)", () => {
    const catalog: readonly SlashMenuEntry[] = [
      { name: "/continue", summary: "resume cancelled work, or pick a past conversation", category: "session", categoryLabel: "Sessions" },
      { name: "/resume", summary: "pick up a past conversation", aliases: ["/continue"], category: "session", categoryLabel: "Sessions" },
      { name: "/handoff", summary: "package this session for another person or later pickup", category: "session", categoryLabel: "Sessions" },
      { name: "/help", summary: "see what you can do here", category: "core", categoryLabel: "Core" },
    ];
    expect(filterSlashEntries("/continue", catalog).map((e) => e.name)).toEqual(["/continue"]);
    const contPrefix = filterSlashEntries("/cont", catalog).map((e) => e.name);
    expect(contPrefix[0]).toBe("/continue");
    expect(contPrefix).not.toContain("/handoff");
    expect(filterSlashEntries("/handoff", catalog).map((e) => e.name)).toEqual(["/handoff"]);
  });
  it("live catalog: typing /continue is the continue verb, not /handoff args", async () => {
    const catalog = await allSlashCommandEntries();
    expect(filterSlashEntries("/continue", catalog).map((e) => e.name)).toEqual(["/continue"]);
    const cont = catalog.find((e) => e.name === "/continue");
    expect(cont).toBeDefined();
    expect(cont?.isAlias).not.toBe(true);
    expect(slashCommandOpensArgumentComposer(cont!)).toBe(false);
    expect(catalog.find((e) => e.name === "/handoff")?.summary.toLowerCase()).not.toContain("continue");
    // `allSlashCommandEntries()` loads the LIVE catalog: measured 4.2-4.5s on a machine at load
    // average ~14, against vitest's 5s default. That margin makes this test fail intermittently
    // whenever the box is busy — a false red that costs more than the wait it saves.
  }, 30_000);
  it("matches aliases, summary text, and helper metadata so users can search by intent", () => {
    expect(filterSlashEntries("/memories", entries).map((e) => e.name)).toEqual(["/memory"]);
    expect(filterSlashEntries("/server", entries).map((e) => e.name)).toEqual(["/mcp"]);
    expect(filterSlashEntries("/claude", entries).map((e) => e.name)).toEqual(["/model"]);
    expect(filterSlashEntries("/team", [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/agents", summary: "agent roster", category: "team", categoryLabel: "Agents and Background" },
    ]).map((e) => e.name)).toEqual(["/agents"]);
    expect(filterSlashEntries("/organism", [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/workflow", summary: "choose route", category: "workflow", categoryLabel: "Workflow and Code" },
    ]).map((e) => e.name)).toEqual(["/workflow"]);
    expect(filterSlashEntries("/safety", [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/permissions", summary: "permission posture", category: "operator", categoryLabel: "Operator Controls" },
    ]).map((e) => e.name)).toEqual(["/permissions"]);
    expect(filterSlashEntries("/connector", [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/connect", summary: "connection handoff", category: "setup", categoryLabel: "Setup and Safety" },
    ]).map((e) => e.name)).toEqual(["/connect"]);
    expect(filterSlashEntries("/whatsapp", [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/platforms", summary: "platform parity and integrations", category: "capabilities", categoryLabel: "Capabilities and MCP" },
    ]).map((e) => e.name)).toEqual(["/platforms"]);
    expect(filterSlashEntries("/live", [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/realtime", summary: "session continuity", category: "capabilities", categoryLabel: "Capabilities and MCP" },
    ]).map((e) => e.name)).toEqual(["/realtime"]);
  });
});

describe("activeSlashCommandHint", () => {
  it("finds the chosen command after whitespace so argument help can stay visible", () => {
    expect(activeSlashCommandHint("/model ", entries)?.name).toBe("/model");
    expect(activeSlashCommandHint("/memories exact", entries)?.name).toBe("/memory");
    expect(activeSlashCommandHint("/model", entries)).toBeUndefined();
    expect(activeSlashCommandHint("plain text", entries)).toBeUndefined();
  });
});

describe("slashMenuAction (pure)", () => {
  it("↓/↑ move within bounds", () => {
    expect(slashMenuAction("", { downArrow: true }, 0, 3)).toEqual({ kind: "move", index: 1 });
    expect(slashMenuAction("", { downArrow: true }, 2, 3)).toEqual({ kind: "move", index: 2 });
    expect(slashMenuAction("", { upArrow: true }, 0, 3)).toEqual({ kind: "move", index: 0 });
  });
  it("Tab/Enter apply the highlighted row", () => {
    expect(slashMenuAction("", { tab: true }, 1, 3)).toEqual({ kind: "apply", index: 1 });
    expect(slashMenuAction("", { return: true }, 2, 3)).toEqual({ kind: "apply", index: 2 });
  });
  it("digits 1-9 quick-pick when the whole list is visible", () => {
    expect(slashMenuAction("2", {}, 0, 5)).toEqual({ kind: "apply", index: 1 });
  });
  it("digit quick-pick is DISABLED once the list scrolls (would pick an off-screen row)", () => {
    // count > SLASH_MENU_MAX (8) ⇒ scrolling window ⇒ absolute 1-9 is ambiguous, so a digit is a no-op.
    expect(slashMenuAction("2", {}, 0, 20)).toEqual({ kind: "none" });
    // ↑/↓ still navigate the scrolled list.
    expect(slashMenuAction("", { downArrow: true }, 0, 20)).toEqual({ kind: "move", index: 1 });
  });
  it("Esc dismisses; unrelated keys are none", () => {
    expect(slashMenuAction("", { escape: true }, 0, 3)).toEqual({ kind: "dismiss" });
    expect(slashMenuAction("x", {}, 0, 3)).toEqual({ kind: "none" });
  });
  it("does nothing when the menu is closed (count 0)", () => {
    expect(slashMenuAction("", { return: true }, 0, 0)).toEqual({ kind: "none" });
  });
});

/** The rows of a list, without the empty one that keeps it apart from the chat. */
const linesOf = (frame: string | undefined): readonly string[] =>
  plainFrame(frame).split("\n").map((line) => line.trimEnd()).filter((line, at) => at > 0 || line !== "");

describe("SlashMenu (render)", () => {
  const rows = (props: Omit<Parameters<typeof SlashMenu>[0], "theme">): readonly string[] =>
    linesOf(render(<SlashMenu theme={defaultTuiTheme} {...props} />).lastFrame());

  it("is two columns, a plain name and what it does, as high as it has lines: no frame, no groups, no counts, no usage", () => {
    expect(rows({ entries: entries.slice(0, 3), selected: 0, columns: 60 })).toEqual([
      "  ❯ model   Switch the model",
      "    models  List models",
      "    memory  Governed memory",
    ]);
    const catalog: readonly SlashMenuEntry[] = [
      { name: "/help", summary: "show commands", category: "core" },
      { name: "/model", summary: "switch the model — /model add · edit", menuText: "choose the AI model", usage: "/model [model]", category: "core" },
      { name: "/sandbox-add-read-dir", summary: "read one more folder", category: "operator" },
    ];
    for (const columns of [60, 110])
      expect(rows({ entries: filterSlashEntries("/", catalog), selected: 1, columns })).toEqual([
        "    model                 Choose the AI model",
        "  ❯ help                  Show commands",
        "    sandbox-add-read-dir  Read one more folder",
      ]);
  });

  it("marks nothing while Enter sends what is typed", () => {
    expect(rows({ entries: entries.slice(0, 2), selected: -1, columns: 60 }).join("\n")).not.toContain("❯");
  });

  it("shows ten lines at most and fewer in a low window, always with the marked one, and no line about the others", () => {
    const many: readonly SlashMenuEntry[] = Array.from({ length: 40 }, (_, i) => ({ name: `/cmd${i}`, summary: `summary ${i}` }));
    for (const [maxRows, height] of [[30, 10], [12, 10], [7, 6], [4, 4], [1, 1]] as const) {
      for (const selected of [0, 1, 9, 10, 25, 39]) {
        const lines = rows({ entries: many, selected, columns: 60, maxRows });
        expect(lines).toHaveLength(height);
        expect(lines.filter((line) => line.startsWith("  ❯ "))).toEqual([expect.stringMatching(new RegExp(`^  ❯ cmd${selected} +Summary ${selected}$`, "u"))]);
        expect(lines.every((line) => /^  [❯ ] cmd\d+ +Summary \d+$/u.test(line)), lines.join("\n")).toBe(true);
      }
    }
  });

  it("every line fits the window, one line a command, and the sentences keep one column", () => {
    const long: readonly SlashMenuEntry[] = [
      { name: "/permissions", summary: "what Omega can do without asking — plus extra words to force overflow", category: "operator" },
      { name: "/a-very-long-command-name-that-nobody-types", summary: "long one", category: "setup" },
      { name: "/x", summary: "short one", category: "memory" },
    ];
    for (const columns of [20, 30, 40, 60, 100]) {
      const lines = rows({ entries: long, selected: 1, columns });
      expect(lines).toHaveLength(3);
      for (const line of lines) expect([...line].length, `${columns}: ${line}`).toBeLessThanOrEqual(columns);
      if (columns >= 40) expect(new Set(lines.map((line) => line.search(/What|Long|Short/u))).size).toBe(1);
    }
  });

  it("the files stand with their names whole, a long path keeps its end; the values with what they mean", () => {
    expect(rows({ entries: [{ name: "@api.ts", summary: "" }, { name: "@src/", summary: "" }], selected: 1, columns: 80, surface: "file" })).toEqual(["    @api.ts", "  ❯ @src/"]);
    const deep = "@packages/cli/src/chat/tui/components/deeply/nested/";
    const lines = rows({ entries: [{ name: `${deep}retry_policy.ts`, summary: "" }, { name: deep, summary: "" }], selected: 0, columns: 50, surface: "file" });
    expect(lines[0]).toMatch(/…\/retry_policy\.ts$/u);
    expect(lines[1]).toMatch(/…\/nested\/$/u);
    for (const line of lines) expect([...line].length, line).toBeLessThanOrEqual(50);
    expect(rows({ entries: [{ name: "low", summary: "least native reasoning" }, { name: "medium", summary: "default native reasoning · now" }], selected: 1, columns: 80, surface: "value" })).toEqual([
      "    low     Least native reasoning",
      "  ❯ medium  Default native reasoning · now",
    ]);
  });

  it("behind a command that takes free words stand what it does and the form it takes", () => {
    const hint = (entry: SlashMenuEntry, columns = 80): readonly string[] =>
      linesOf(render(<SlashCommandHint theme={defaultTuiTheme} entry={entry} columns={columns} />).lastFrame());
    expect(hint(entries[0]!)).toEqual(["    model  Switch the model", "    /model [model]"]);
    expect(hint(entries[1]!)).toEqual(["    models  List models"]);
    expect(hint({ ...entries[0]!, enter: "Enter opens the board" })[0]).toBe("    model  Enter opens the board");
    for (const line of hint(entries[0]!, 20)) expect([...line].length).toBeLessThanOrEqual(20);
  });

  it("a command that does not exist is said plainly, with what sounds like it", () => {
    const near = [{ name: "/connect", summary: "connect apps and tools — see what is linked", menuText: "connect apps and tools" }, { name: "/platforms", summary: "platform parity" }];
    const hint = (suggestions: readonly SlashMenuEntry[], selected: number): readonly string[] =>
      linesOf(render(<SlashNoMatchesHint theme={defaultTuiTheme} token="/watsap" suggestions={suggestions} selected={selected} columns={80} />).lastFrame());
    expect(hint(near, 1)).toEqual(["  There is no /watsap. Did you mean:", "    connect    Connect apps and tools", "  ❯ platforms  Platform parity"]);
    expect(hint(near, -1).join("\n")).not.toContain("❯");
    expect(hint([], -1)).toEqual(["  There is no /watsap."]);
  });

  it("suggests likely commands for typo-heavy no-match tokens", () => {
    const commandCenterEntries: readonly SlashMenuEntry[] = [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/workflow", summary: "choose route", category: "workflow", categoryLabel: "Workflow and Code" },
      { name: "/connect", summary: "connection handoff", category: "setup", categoryLabel: "Setup and Safety" },
      { name: "/platforms", summary: "platform parity and integrations", category: "capabilities", categoryLabel: "Capabilities and MCP" },
      { name: "/channels", summary: "local messaging channels", category: "capabilities", categoryLabel: "Capabilities and MCP" },
    ];
    expect(slashMenuNoMatchSuggestions("/worflow", commandCenterEntries).map((entry) => entry.name)).toEqual(["/workflow"]);
    expect(slashMenuNoMatchSuggestions("/watsap", commandCenterEntries).map((entry) => entry.name)).toEqual([
      "/connect",
      "/platforms",
      "/channels",
    ]);
  });

});

describe("Composer slash dropdown (integration)", () => {
  const noop = { onChange: () => {}, onSubmit: () => {} };

  it("shows the vertical menu when typing a slash token", () => {
    const { lastFrame } = render(
      <Composer theme={defaultTuiTheme} value="/mo" {...noop} commandEntries={entries} columns={60} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("❯ model");
    expect(frame).toContain("models");
    expect(frame).toContain("List models");
    // The line that Enter takes is marked, and the keys are said once.
    expect(frame).toContain("❯ model");
    expect(frame).toContain("Enter chooses · Esc back");
    expect(frame.match(/⏎|Enter/gu)).toHaveLength(1);
  });

  it("Enter runs the highlighted command (Tab is the key that completes)", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const { stdin } = render(
      <Composer theme={defaultTuiTheme} value="/mo" onChange={onChange} onSubmit={onSubmit} commandEntries={entries} columns={60} />
    );
    stdin.write("\r"); // Enter while menu open
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/model"));
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("Enter runs an exact no-argument slash command instead of requiring a second Enter", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const { stdin } = render(
      <Composer
        theme={defaultTuiTheme}
        value="/help"
        onChange={onChange}
        onSubmit={onSubmit}
        commandEntries={[
          { name: "/help", summary: "show commands", acceptsArgs: false, category: "core", categoryLabel: "Core" },
          { name: "/helpful", summary: "nearby command", acceptsArgs: false, category: "core", categoryLabel: "Core" },
        ]}
        columns={70}
      />
    );
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/help"));
    expect(onChange).toHaveBeenCalledWith("");
  });

  // BLOCKER 2 (RELEASE-READINESS-200.md §3) — Enter used to mean two different things depending on
  // whether the exact-typed command was classified as argument-taking: a no-argument command (the
  // test above) ran on the first Enter, while an argument-taking command instead completed the
  // composer to `/name ` and swallowed the keystroke, requiring a SECOND identical Enter to actually
  // run. Nothing on screen distinguished the two classes before the keystroke — the decisive repro
  // was `/memory`, sitting unrun under a hint panel whose own footer read "⏎ run command". Both
  // classes must now submit on the SAME first Enter; Tab is the only "complete without submitting"
  // gesture (tested below).
  it("BLOCKER 2 — Enter runs an exact argument-taking slash command on the FIRST press, same as a no-argument one", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const { stdin } = render(
      <Composer theme={defaultTuiTheme} value="/model" onChange={onChange} onSubmit={onSubmit} commandEntries={entries} columns={70} />
    );
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/model"));
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("BLOCKER 2 — Enter runs an exact usage-only argument command on the FIRST press", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const { stdin } = render(
      <Composer
        theme={defaultTuiTheme}
        value="/review"
        onChange={onChange}
        onSubmit={onSubmit}
        commandEntries={[
          {
            name: "/review",
            summary: "review a diff",
            usage: "/review [--uncommitted|--staged|scope]",
            category: "workflow",
            categoryLabel: "Workflow and Code",
          }
        ]}
        columns={70}
      />
    );
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/review"));
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("BLOCKER 2 — the decisive repro: /memory runs on the FIRST Enter, no second press needed", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const memoryEntry: SlashMenuEntry = {
      name: "/memory",
      summary: "project memory — facts, conventions, session notes — /memory search <q>",
      usage: "/memory | /memory search <query>",
      acceptsArgs: true,
      category: "memory",
      categoryLabel: "Memory",
    };
    const { stdin } = render(
      <Composer theme={defaultTuiTheme} value="/memory" onChange={onChange} onSubmit={onSubmit} commandEntries={[memoryEntry]} columns={70} />
    );
    stdin.write("\r"); // ONE Enter — not two.
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/memory"));
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("Tab still completes an exact argument-taking command WITHOUT submitting (the one true 'accept, keep typing' gesture)", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const { stdin } = render(
      <Composer theme={defaultTuiTheme} value="/model" onChange={onChange} onSubmit={onSubmit} commandEntries={entries} columns={70} />
    );
    stdin.write("\t");
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith("/model "));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("a bare slash over the real catalog lists only what a person can use now, the everyday ones first", () => {
    const catalog: readonly SlashMenuEntry[] = [
      { name: "/help", summary: "show commands", category: "core" },
      { name: "/model", summary: "switch the model", category: "core" },
      { name: "/login", summary: "log in", category: "setup" },
      { name: "/exit", summary: "quit", category: "session" },
      { name: "/heapdump", summary: "heap snapshot", category: "operator" },
    ];
    const frame = render(
      <Composer theme={defaultTuiTheme} value="/" onChange={() => {}} onSubmit={() => {}} commandEntries={catalog} columns={80} />
    ).lastFrame() ?? "";
    expect([...frame.matchAll(/^ {2}[❯ ] ([\w-]+) {2}/gmu)].map((match) => match[1])).toEqual(["model", "login", "help", "exit"]);
    expect(frame).not.toContain("heapdump");
    // One line names the keys, under the draft; the list has none of its own.
    expect(frame.match(/⏎|Enter/gu)).toHaveLength(1);
  });

  it("no menu for plain text", () => {
    const { lastFrame } = render(
      <Composer theme={defaultTuiTheme} value="hello world" {...noop} commandEntries={entries} columns={60} />
    );
    expect(lastFrame() ?? "").not.toContain("List models");
  });

  it("keeps recovery visible when the typed slash token has no matches", () => {
    const frame = render(
      <Composer theme={defaultTuiTheme} value="/watsap" {...noop} commandEntries={entries} columns={80} />
    ).lastFrame() ?? "";
    const flattened = frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(flattened).toContain("There is no /watsap");
    expect(frame).toContain("Enter sends · Esc back");
    expect(frame).not.toContain("List models");
  });

  it("suggests and applies the best slash typo recovery with Enter", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const commandEntries: readonly SlashMenuEntry[] = [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/workflow", summary: "choose route", category: "workflow", categoryLabel: "Workflow and Code" },
      { name: "/connect", summary: "connection handoff", category: "setup", categoryLabel: "Setup and Safety" },
    ];
    const { lastFrame, stdin } = render(
      <Composer theme={defaultTuiTheme} value="/wrokflow" onChange={onChange} onSubmit={onSubmit} commandEntries={commandEntries} columns={80} />
    );
    const flattened = (lastFrame() ?? "").replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    // A transposition is a typo, not a letter match (the picker finds `/worflow` by its letters; the
    // did-you-mean card is for what the letters cannot reach).
    expect(flattened).toContain("There is no /wrokflow. Did you mean:");
    expect(flattened).toContain("workflow Choose route");
    // Nothing is marked before an arrow key: Enter sends what is typed.
    expect(lastFrame() ?? "").not.toMatch(/^ {2}❯ /mu);
    // GATE-TUI-001..004 — Enter used to APPLY the suggestion here, rewriting the composer to
    // `/workflow ` in argument mode. The menu cannot tell a typo from a real command it simply does
    // not list, and it was wrong about the second: `/changelog`, `/offload`, `/privacy` and
    // `/profiles` all run, and typing any of them had the user's NEXT line swallowed as an argument
    // to a command they never chose. So Enter runs what was typed and the layer that knows answers:
    // a genuine typo gets the unknown-command card naming the suggestion, one keystroke away.
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/wrokflow"));
    expect(onChange).not.toHaveBeenCalledWith("/workflow ");
  });

  it("Tab still applies the suggestion in one keystroke", async () => {
    // The affordance is not removed, only moved to the gesture that means "I chose this".
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const commandEntries: readonly SlashMenuEntry[] = [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/workflow", summary: "choose route", category: "workflow", categoryLabel: "Workflow and Code" },
      { name: "/connect", summary: "connection handoff", category: "setup", categoryLabel: "Setup and Safety" },
    ];
    const { stdin } = render(
      <Composer theme={defaultTuiTheme} value="/wrokflow" onChange={onChange} onSubmit={onSubmit} commandEntries={commandEntries} columns={80} />
    );
    stdin.write("\t");
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith("/workflow "));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("suggests connector commands for WhatsApp typos in one light card", () => {
    const commandEntries: readonly SlashMenuEntry[] = [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/connect", summary: "connect apps and tools", category: "setup", categoryLabel: "Setup and Safety" },
      { name: "/platforms", summary: "platform parity and integrations", category: "capabilities", categoryLabel: "Capabilities and MCP" },
      { name: "/channels", summary: "local messaging channels", category: "capabilities", categoryLabel: "Capabilities and MCP" },
    ];
    const frame = render(
      <Composer theme={defaultTuiTheme} value="/watsap" onChange={() => {}} onSubmit={() => {}} commandEntries={commandEntries} columns={80} />
    ).lastFrame() ?? "";
    const flattened = frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(flattened).toContain("There is no /watsap. Did you mean:");
    expect(flattened).toContain("connect Connect apps and tools");
    expect(flattened).toContain("channels Local messaging channels");
    expect(flattened).toContain("platforms Platform parity and integrations");
  });

  it("lets arrow keys choose among no-match suggestions before applying", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn();
    const commandEntries: readonly SlashMenuEntry[] = [
      { name: "/home", summary: "command center", category: "core", categoryLabel: "Core" },
      { name: "/connect", summary: "connect apps and tools", category: "setup", categoryLabel: "Setup and Safety" },
      { name: "/platforms", summary: "platform parity and integrations", category: "capabilities", categoryLabel: "Capabilities and MCP" },
      { name: "/channels", summary: "local messaging channels", category: "capabilities", categoryLabel: "Capabilities and MCP" },
    ];
    const { lastFrame, stdin } = render(
      <Composer theme={defaultTuiTheme} value="/watsap" onChange={onChange} onSubmit={onSubmit} commandEntries={commandEntries} columns={80} />
    );
    stdin.write("\x1B[B");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ connect"));
    stdin.write("\x1B[B");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ platforms"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith("/platforms "));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("shows passive argument help after a free-form command is chosen", () => {
    const commandEntries: readonly SlashMenuEntry[] = [
      {
        name: "/review",
        summary: "code-review a diff",
        usage: "/review [--uncommitted|--staged|scope]",
        category: "workflow",
        categoryLabel: "Workflow and Code",
        effectLabel: "asks the AI",
        safetyLabel: "Starts a model turn",
        examples: ["/review --staged"],
        safeNext: ["/diff --json"]
      }
    ];
    const frame = render(
      <Composer theme={defaultTuiTheme} value="/review " onChange={() => {}} onSubmit={() => {}} commandEntries={commandEntries} columns={80} />
    ).lastFrame() ?? "";
    const flattened = frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(flattened).toContain("review Code-review a diff /review [--uncommitted|--staged|scope]");
    expect(frame).toContain("Enter sends · Esc back");
  });
});

describe("slashMenuWindow (scrolling — fixes 'can't scroll the / list past row N')", () => {
  it("shows everything when the list fits", () => {
    expect(slashMenuWindow(5, 0, 8)).toEqual({ start: 0, count: 5 });
    expect(slashMenuWindow(8, 7, 8)).toEqual({ start: 0, count: 8 });
  });

  it("keeps start at 0 while the selection is near the top", () => {
    expect(slashMenuWindow(20, 0, 8).start).toBe(0);
    expect(slashMenuWindow(20, 3, 8).start).toBe(0); // 3 - 4 clamps to 0
  });

  it("centers the selection in the middle of a long list", () => {
    expect(slashMenuWindow(20, 10, 8).start).toBe(6); // 10 - floor(8/2)
  });

  it("clamps the window at the bottom so the last rows stay visible", () => {
    expect(slashMenuWindow(20, 19, 8)).toEqual({ start: 12, count: 8 }); // 20 - 8
    expect(slashMenuWindow(20, 17, 8).start).toBe(12);
  });
});

describe("SlashMenu fits the terminal height (X01: ROB-04)", () => {
  it("budgets the rows the composer, its hint, the status bar and Ink's last row leave", () => {
    expect(SLASH_MENU_RESERVED_ROWS).toBe(6);
    expect(slashMenuRowBudget(18)).toBe(12);
    expect(slashMenuRowBudget(24)).toBe(18);
    expect(slashMenuRowBudget(undefined)).toBe(Number.POSITIVE_INFINITY);
    expect(slashMenuRowBudget(4)).toBe(1);
  });


});

describe("a list of values that does not fit", () => {
  it("says how many more there are and that typing finds one, below its ten lines", () => {
    const values: readonly SlashMenuEntry[] = Array.from({ length: 108 }, (_, i) => ({ name: `model-${i}`, summary: "shop" }));
    const drawn = (selected: number, saysMore: boolean): readonly string[] =>
      plainFrame(render(<SlashMenu theme={defaultTuiTheme} entries={values} selected={selected} columns={80} surface="value" saysMore={saysMore} />).lastFrame()).split("\n").filter((line) => line.trim() !== "");
    expect(drawn(0, true)).toHaveLength(11);
    expect(drawn(0, true).at(-1)?.trim()).toBe("98 more · type a name to find one");
    expect(drawn(107, true).join("\n")).toContain("❯ model-107");
    expect(drawn(0, false)).toHaveLength(10);
    expect(drawn(0, false).join("\n")).not.toContain("more");
  });

  it("the list of commands says it on a bare /, with the true number, and no more once something is typed", async () => {
    const commands: readonly SlashMenuEntry[] = Array.from({ length: 30 }, (_, i) => ({ name: `/order-${i}`, summary: "does it" }));
    const { stdin, lastFrame } = render(<Composer theme={defaultTuiTheme} value="/" onChange={() => {}} onSubmit={() => {}} commandEntries={commands} columns={80} />);
    await settleInkInput();
    expect(plainFrame(lastFrame())).toContain("20 more · type to find one");
    expect(plainFrame(lastFrame()).split("\n").filter((line) => line.includes("order-"))).toHaveLength(10);
    for (let i = 0; i < 29; i += 1) stdin.write("\u001b[B");
    await vi.waitFor(() => expect(plainFrame(lastFrame())).toContain("❯ order-29"));
    expect(plainFrame(lastFrame())).toContain("20 more · type to find one");
    const typed = render(<Composer theme={defaultTuiTheme} value="/ord" onChange={() => {}} onSubmit={() => {}} commandEntries={commands} columns={80} />);
    await settleInkInput();
    expect(plainFrame(typed.lastFrame())).toContain("order-");
    expect(plainFrame(typed.lastFrame())).not.toContain("more");
  });

  it("a low window gives one line of the list for it, and a very low one leaves it out", () => {
    expect(menuRows(108, 18, true)).toEqual({ rows: 10, hasMore: true });
    expect(menuRows(108, 12, true)).toEqual({ rows: 10, hasMore: true });
    expect(menuRows(108, 11, true)).toEqual({ rows: 9, hasMore: true });
    expect(menuRows(108, 7, true)).toEqual({ rows: 6, hasMore: true });
    expect(menuRows(108, 2, true)).toEqual({ rows: 2, hasMore: false });
    expect(menuRows(10, 18, true)).toEqual({ rows: 10, hasMore: false });
    expect(menuRows(108, 18, false)).toEqual({ rows: 10, hasMore: false });
  });
});

describe("SlashMenu file rows use the width and keep the file name (X30: PAR-03)", () => {
  it("cuts a path in the middle and keeps its last segment", () => {
    expect(truncatePathMiddle("@tests/sub/deep/test_case_12.py", 24)).toBe("@tests/…/test_case_12.py");
    expect(truncatePathMiddle("@tests/test_case_12.py", 20)).toBe("@te…/test_case_12.py");
    expect(truncatePathMiddle("@src/components/forms/", 16)).toBe("@src/com…/forms/");
    expect(truncatePathMiddle("@a-very-long-file-name.ts", 12)).toBe("…ile-name.ts");
    expect(truncatePathMiddle("@short.ts", 20)).toBe("@short.ts");
    expect(truncatePathMiddle("@x", 0)).toBe("");
  });

  it("shows whole file names across the panel where the command column used to cut them at 16", () => {
    const files: readonly SlashMenuEntry[] = Array.from({ length: 8 }, (_, i) => ({ name: `@tests/test_case_${i + 1}.py`, summary: "" }));
    const frame = plainFrame(render(<SlashMenu theme={defaultTuiTheme} entries={files} selected={0} columns={120} surface="file" />).lastFrame());
    for (let i = 1; i <= 8; i += 1) expect(frame).toContain(`@tests/test_case_${i}.py`);
    expect(frame).not.toContain("@tests/test_cas…");
  });

});
