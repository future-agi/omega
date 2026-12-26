import { useState, type ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { Composer, type ComposerSubmitOptions } from "./Composer.js";
import {
  SLASH_MENU_RECENT_MAX,
  SlashMenu,
  filterSlashEntries,
  highlightMatches,
  slashMenuAction,
  type SlashMenuEntry,
} from "./SlashMenu.js";
import { defaultTuiTheme, plainTuiTheme } from "../theme.js";
import { allSlashCommandEntries, unlistedSlashTokens } from "../slash.js";
// Loaded here, because the command list loads them on first use and a test's time limit should not cover that.
import "../../command-palette.js";
import "../../external-platform-surface.js";
import { resolveSlashMenuEnter } from "../slash-menu-enter.js";
import { SLASH_NAMES_THAT_RAN_ANOTHER } from "../slash-newer-commands.js";
import { slashRecency } from "../slash-fuzzy.js";
import { slashMenuOffers, slashMenuPlace } from "../slash-menu-words.js";
import { computeSlashMenus } from "../slash-menu-state.js";
import type { SlashArgSources } from "../slash-args.js";

/**
 * The slash-command picker: fuzzy search with highlighted matches, recent-first ranking, value completion, and keys that mean one thing each (Tab completes, Enter runs, Esc
 * closes) — including when the keys arrive faster than the screen repaints.
 */

const ESC = String.fromCharCode(27);
const DOWN = `${ESC}[B`;
const LEFT = `${ESC}[D`;
const RIGHT = `${ESC}[C`;
const plain = (frame: string | undefined): string => (frame ?? "").replace(/\x1b\[[0-9;]*m/g, "");
const settle = (ms = 40): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Shaped like the live catalog where it matters: command-center seeds, hyphenated names, aliases, usages. */
const CATALOG: readonly SlashMenuEntry[] = [
  { name: "/help", summary: "see what you can do here", category: "core" },
  { name: "/home", summary: "command center", category: "core" },
  {
    name: "/model",
    summary: "choose which AI model to use",
    aliases: ["/models"],
    usage: "/model [model]",
    category: "core",
  },
  { name: "/models", summary: "alias for /model", isAlias: true, category: "core" },
  {
    name: "/mode",
    summary: "permission mode",
    usage: "/mode [default|auto-edit|plan|full-access]",
    category: "operator",
  },
  { name: "/motion", summary: "animation motion", category: "operator" },
  { name: "/code-review", summary: "review the uncommitted diff", category: "workflow" },
  { name: "/review", summary: "review a diff", category: "workflow", turnEffect: "model-turn" },
  { name: "/society-mode", summary: "agent team routing", category: "team" },
  { name: "/status", summary: "where things stand", category: "core" },
  { name: "/stop", summary: "stop the current response", category: "core" },
  { name: "/exit", summary: "leave the chat", category: "session" },
  { name: "/export", summary: "write the transcript to a file", category: "session" },
  { name: "/effort", summary: "reasoning effort", category: "operator" },
  {
    name: "/background",
    summary: "start an agent in the background",
    usage: "/background <agent> <task>",
    category: "team",
  },
  { name: "/memory", summary: "project memory", category: "memory" },
  { name: "/login", summary: "connect a provider", category: "setup" },
  { name: "/new", summary: "start a fresh chat", category: "session" },
];

describe("filterSlashEntries — fuzzy, highlighted, recent-aware", () => {
  it("finds a command by its letters when no name starts with the query, and says which letters matched", () => {
    const [first] = filterSlashEntries("/mdl", CATALOG);
    expect(first?.name).toBe("/model");
    expect(first?.matchKind).toBe("fuzzy");
    expect(first?.matchPositions).toEqual([1, 3, 5]);
    expect(filterSlashEntries("/cr", CATALOG).map((entry) => entry.name)[0]).toBe("/code-review");
  });

  it("a name prefix narrows the list: letter matches never pad a prefix result", () => {
    const names = filterSlashEntries("/mo", CATALOG).map((entry) => entry.name);
    expect(names).toEqual(expect.arrayContaining(["/model", "/mode", "/motion"]));
    expect(names).not.toContain("/society-mode");
    const [model] = filterSlashEntries("/mo", CATALOG);
    expect(model?.matchKind).toBe("prefix");
    expect(model?.matchPositions).toEqual([1, 2]);
  });

  it("orders ties by recent use, and an empty history keeps the catalog order", () => {
    const before = filterSlashEntries("/mo", CATALOG).map((entry) => entry.name);
    expect(
      filterSlashEntries("/mo", CATALOG, { recency: slashRecency([]) }).map((entry) => entry.name),
    ).toEqual(before);
    const recency = slashRecency(["/motion reduced", "/motion off"]);
    expect(filterSlashEntries("/mo", CATALOG, { recency })[0]?.name).toBe("/motion");
  });

  it("a command that ends, deletes or starts something again does not come first because it was used last", async () => {
    const catalog = await allSlashCommandEntries();
    const used = ["/status", "/delete", "/logout", "/new", "/continue", "/exit"];
    const view = filterSlashEntries("/", catalog, { recency: slashRecency(used) });
    expect(view.filter((entry) => entry.recent === true).map((entry) => entry.name)).toEqual(["/status"]);
    expect(view[1]?.name).toBe("/model");
    expect(view.some((entry) => entry.name === "/exit")).toBe(true);
  }, 30_000);

  it("bare / lists the recently used commands first, then every other command once", () => {
    const plainView = filterSlashEntries("/", CATALOG);
    expect(plainView.some((entry) => entry.recent === true)).toBe(false);
    const recency = slashRecency(["/code-review", "/status", "/code-review", "/review"]);
    const view = filterSlashEntries("/", CATALOG, { recency });
    const recent = view.filter((entry) => entry.recent === true).map((entry) => entry.name);
    expect(recent).toEqual(["/code-review", "/review", "/status"]);
    expect(recent.length).toBeLessThanOrEqual(SLASH_MENU_RECENT_MAX);
    expect(view.slice(0, 3).map((entry) => entry.name)).toEqual(recent);
    expect(view[3]?.name).toBe("/model");
    expect(new Set(view.map((entry) => entry.name)).size).toBe(view.length);
    expect(view).toHaveLength(CATALOG.filter((entry) => entry.isAlias !== true).length);
  });
});

describe("Enter never swaps a command typed in full for another (live catalog)", () => {
  it("every listed name, alias and maintainer token, typed whole, runs itself", async () => {
    const catalog = await allSlashCommandEntries();
    const known = new Set<string>(
      [
        ...catalog.flatMap((entry) => [entry.name, ...(entry.aliases ?? [])]),
        ...(await unlistedSlashTokens()),
      ].map((token) => token.toLowerCase()),
    );
    const offenders: string[] = [];
    for (const token of known) {
      if (!/^\/\S+$/u.test(token)) continue;
      const [top] = filterSlashEntries(token, catalog);
      if (top === undefined) continue;
      const outcome = resolveSlashMenuEnter({
        typed: token,
        picked: top,
        fromEnter: true,
        navigated: false,
        knownTokens: known,
      });
      const ranItself =
        outcome.kind === "run" &&
        (outcome.text.toLowerCase() === token || top.name.toLowerCase() === token);
      // A new name that used to run another command is filled in, never swapped: the next Enter runs it.
      const filledIn =
        SLASH_NAMES_THAT_RAN_ANOTHER.has(token) &&
        outcome.kind === "complete" &&
        outcome.name === token;
      if (!ranItself && !filledIn) offenders.push(`${token} → ${JSON.stringify(outcome)}`);
    }
    expect(offenders).toEqual([]);
  }, 30_000);
});

describe("SlashMenu rows — highlighted matches", () => {
  it("marks the matched letters bold and underlined without changing the row's text", () => {
    const nodes = highlightMatches("/model", [1, 3, 5], defaultTuiTheme) as readonly (
      | string
      | ReactElement<{ underline?: boolean; bold?: boolean; children?: string }>
    )[];
    const marked = nodes.filter(
      (node): node is ReactElement<{ underline?: boolean; bold?: boolean; children?: string }> =>
        typeof node !== "string",
    );
    expect(marked.map((node) => node.props.children)).toEqual(["m", "d", "l"]);
    expect(marked.every((node) => node.props.underline === true && node.props.bold === true)).toBe(
      true,
    );
    expect(
      nodes.map((node) => (typeof node === "string" ? node : node.props.children)).join(""),
    ).toBe("/model");
    expect(highlightMatches("/model", [], defaultTuiTheme)).toBe("/model");
    // Under NO_COLOR (the plain theme has no hues) the matched letters are still marked: by weight and
    // underline, not by colour alone.
    const mono = highlightMatches("/model", [1, 3, 5], plainTuiTheme) as readonly (
      | string
      | ReactElement<{ underline?: boolean; bold?: boolean; children?: string }>
    )[];
    const monoMarked = mono.filter(
      (node): node is ReactElement<{ underline?: boolean; bold?: boolean; children?: string }> =>
        typeof node !== "string",
    );
    expect(monoMarked.map((node) => node.props.children)).toEqual(["m", "d", "l"]);
    expect(monoMarked.every((node) => node.props.underline === true)).toBe(true);
    const entries = filterSlashEntries("/mdl", CATALOG);
    const frame =
      render(
        <SlashMenu theme={defaultTuiTheme} entries={entries} selected={0} columns={100} />,
      ).lastFrame() ?? "";
    expect(plain(frame)).toContain("❯ model");
  });

  it("a value row shows a long id whole, so ids that share a prefix stay apart", () => {
    const ids = ["anthropic/claude-opus-4-5-20251101", "anthropic/claude-sonnet-4-5-20250929"];
    for (const columns of [80, 200]) {
      const frame = plain(
        render(
          <SlashMenu
            theme={defaultTuiTheme}
            entries={ids.map((name) => ({
              name,
              summary: "Anthropic · switches provider",
              digitsOff: true,
            }))}
            selected={0}
            surface="value"
            columns={columns}
          />,
        ).lastFrame(),
      );
      for (const id of ids) expect(frame, frame).toContain(id);
    }
  });

  it("a single digit quick-picks only when digits are allowed, and a digit-led chunk is never a pick", () => {
    expect(slashMenuAction("2", {}, 0, 3)).toEqual({ kind: "apply", index: 1 });
    expect(slashMenuAction("2", {}, 0, 3, { digits: false })).toEqual({ kind: "none" });
    expect(slashMenuAction("2x", {}, 0, 3)).toEqual({ kind: "none" });
  });
});

interface HarnessProps {
  readonly onSubmit?: (v: string, options?: ComposerSubmitOptions) => void;
  readonly commandEntries?: readonly SlashMenuEntry[];
  readonly history?: readonly string[];
  readonly argumentChoices?: SlashArgSources;
  readonly argumentNow?: (command: string) => string | undefined;
  readonly columns?: number;
}

/** Controlled wrapper — the draft lives in the parent and is echoed back, exactly as App wires it. */
function Harness(props: HarnessProps) {
  const [value, setValue] = useState("");
  return (
    <Composer
      theme={defaultTuiTheme}
      value={value}
      onChange={setValue}
      onSubmit={(text, options) => {
        props.onSubmit?.(text, options);
      }}
      columns={props.columns ?? 100}
      commandEntries={props.commandEntries ?? CATALOG}
      {...(props.history !== undefined ? { history: props.history } : {})}
      {...(props.argumentChoices !== undefined ? { argumentChoices: props.argumentChoices } : {})}
      {...(props.argumentNow !== undefined ? { argumentNow: props.argumentNow } : {})}
    />
  );
}

/** The draft line inside the composer box. */
function draftLine(frame: string | undefined): string {
  const lines = plain(frame).split("\n");
  const prompt = [...lines].reverse().find((line) => line.includes("❯ "));
  return (prompt ?? "").replace(/^.*❯ /u, "").replace(/[▍│\s]+$/u, "");
}

describe("Composer slash picker — keys outrun frames", () => {
  it("`/mo` + Tab in ONE chunk completes the command the keys name (not the stale bare-/ list)", async () => {
    const { stdin, lastFrame } = render(<Harness />);
    await settle();
    stdin.write("/mo\t");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/model"));
    expect(plain(lastFrame())).not.toContain("❯ help");
  });

  it("`/mo` + Enter in one chunk runs /model — Enter runs the highlighted command", async () => {
    const onSubmit = vi.fn();
    const { stdin } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    stdin.write("/mo\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/model", undefined));
  });

  it("per-character typing with no pause, then Enter, runs the letter match (`/mdl` → /model)", async () => {
    const onSubmit = vi.fn();
    const { stdin } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    for (const ch of ["/", "m", "d", "l", "\r"]) stdin.write(ch);
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/model", undefined));
  });

  it("`/eff` Tab `hi` Enter in one chunk sets /effort high: Tab completes, the value list narrows, Enter runs", async () => {
    const onSubmit = vi.fn();
    const { stdin } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    stdin.write("/eff\thi\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/effort high", undefined));
  });

  it("↓ inside the same burst moves the highlight, and Enter runs the row moved to", async () => {
    const onSubmit = vi.fn();
    const { stdin } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    expect(filterSlashEntries("/st", CATALOG).map((entry) => entry.name)).toEqual([
      "/stop",
      "/status",
    ]);
    stdin.write(`/st${DOWN}\r`);
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/status", undefined));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});

describe("Composer slash picker — what each key does", () => {
  it("Enter on a partial query never quits: `/ex` highlighting /exit fills it and waits", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(
      <Harness
        onSubmit={onSubmit}
        commandEntries={CATALOG.filter((entry) => entry.name !== "/export")}
      />,
    );
    await settle();
    stdin.write("/ex");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("❯ exit"));
    stdin.write("\r");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/exit"));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("Enter on a command that needs an argument fills it and opens that step", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    stdin.write("/backg");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("❯ background"));
    stdin.write("\r");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/background"));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("on a bare / Enter runs the marked command at once; Tab puts it into the box", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness onSubmit={onSubmit} history={["/status"]} />);
    await settle();
    stdin.write("/");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("❯ status"));
    stdin.write("\t");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/status"));
    expect(onSubmit).not.toHaveBeenCalled();
    stdin.write("\u0015");
    await vi.waitFor(() => expect(draftLine(lastFrame())).not.toContain("/status"));
    stdin.write("/");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("❯ status"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(onSubmit.mock.calls[0]![0]).toBe("/status");
  });

  it("from a partial name, a command that asks the AI is filled in, never run", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    stdin.write("/revi");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("❯ review"));
    stdin.write("\r");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/review"));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("a hidden name the chat answers (`/profile`) runs itself, not the listed command it prefixes", async () => {
    const onSubmit = vi.fn();
    const catalog = [
      ...CATALOG,
      { name: "/profiles", summary: "list profiles", category: "setup" },
    ];
    const { stdin } = render(
      <Composer
        theme={defaultTuiTheme}
        value="/profile"
        onChange={() => {}}
        onSubmit={onSubmit}
        commandEntries={catalog}
        unlistedCommandTokens={await unlistedSlashTokens()}
        columns={100}
      />,
    );
    await settle();
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/profile"));
  });

  it("the line that Enter takes is marked before it is pressed, and the keys are said in one hint", async () => {
    const { stdin, lastFrame } = render(<Harness />);
    await settle();
    stdin.write("/stat");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("❯ status"));
    expect(plain(lastFrame())).toContain("Enter chooses · Esc back");
    expect(plain(lastFrame())).not.toMatch(/⏎|⇥|1-9|esc dismiss/u);
  });

  it("←/→ move the cursor once a query is typed (they browse group tabs only on a bare /)", async () => {
    const { stdin, lastFrame } = render(<Harness />);
    await settle();
    stdin.write("/mo");
    await settle();
    stdin.write(LEFT);
    await settle();
    stdin.write("d");
    // The caret sits between `d` and `o` now (drawn as ▍ or, mid-blink, a space).
    await vi.waitFor(() => expect(draftLine(lastFrame()).replace(/[▍ ]/gu, "")).toBe("/mdo"));
  });

  it("Esc closes the menu and keeps the text", async () => {
    const { stdin, lastFrame } = render(<Harness />);
    await settle();
    stdin.write("/mo");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("❯ model"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(plain(lastFrame())).not.toContain("❯ model"));
    expect(draftLine(lastFrame())).toBe("/mo");
  });
});

describe("Composer slash picker — value completion", () => {
  const IDS = [
    { value: "gpt-5", summary: "OpenAI · current model" },
    { value: "gpt-5-mini", summary: "OpenAI" },
    { value: "claude-opus-5", summary: "Anthropic" },
  ];
  const MODELS: SlashArgSources = (command) => (command === "/model" ? IDS : undefined);

  it("`/model ` lists the ids; typing filters them fuzzily with the matched letters marked", async () => {
    const { stdin, lastFrame } = render(<Harness argumentChoices={MODELS} />);
    await settle();
    stdin.write("/model ");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("claude-opus-5"));
    stdin.write("opus");
    await vi.waitFor(() => expect(plain(lastFrame())).not.toContain("gpt-5-mini"));
    // `/model` takes any id, alias or shorthand, so Enter runs what was typed and nothing is marked yet; the arrows or Tab pick a row.
    expect(plain(lastFrame())).toContain("  claude-opus-5");
    expect(plain(lastFrame())).not.toContain("❯ claude-opus-5");
  });

  it("in the open `/model` list, Enter runs the typed id, ↓ then Enter runs the row, ⇥ fills it", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness argumentChoices={MODELS} onSubmit={onSubmit} />);
    await settle();
    stdin.write("/model o3");
    await settle();
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/model o3", undefined));
    stdin.write("/model gpt");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("  gpt-5-mini"));
    stdin.write(DOWN);
    await vi.waitFor(() => expect(plain(lastFrame())).toMatch(/❯ gpt-5 /u));
    stdin.write(DOWN);
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("❯ gpt-5-mini"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/model gpt-5-mini", undefined));
    stdin.write("/model clau\t");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/model claude-opus-5"));
  });

  it("digits are typed into a model id, never taken as a 1-9 pick", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness argumentChoices={MODELS} onSubmit={onSubmit} />);
    await settle();
    stdin.write("/model gpt-");
    await settle();
    stdin.write("5");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/model gpt-5"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/model gpt-5", undefined));
  });

  it("an arrow pressed before typing does not choose the value the typing narrows to: `/mode ` ↓ `fu` ⏎ fills", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    stdin.write("/mode ");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("  default"));
    stdin.write(DOWN);
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("❯ default"));
    stdin.write(DOWN);
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("❯ auto-edit"));
    stdin.write("fu");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("❯ full-access"));
    stdin.write("\r");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/mode full-access"));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("the value in use is marked and says so; Enter there keeps it, and an arrow goes on from it", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness onSubmit={onSubmit} argumentNow={(command) => (command === "/effort" ? "medium" : undefined)} />);
    await settle();
    stdin.write("/effort ");
    await vi.waitFor(() => expect(plain(lastFrame())).toMatch(/❯ medium .* · now/u));
    expect(plain(lastFrame()).match(/· now/gu)).toHaveLength(1);
    expect(plain(lastFrame())).toContain("Enter chooses · Esc back");
    stdin.write(DOWN);
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("❯ high"));
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/effort high", undefined));
    stdin.write("/effort ");
    await vi.waitFor(() => expect(plain(lastFrame())).toMatch(/❯ medium/u));
    stdin.write("\r"); // says which one is in use, and sets nothing
    await vi.waitFor(() => expect(onSubmit).toHaveBeenLastCalledWith("/effort", undefined));
  });

  it("a digit on a value that discards something fills it and waits: `/clear ` then `2`", async () => {
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    stdin.write("/clear ");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("context"));
    stdin.write("2");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/clear context"));
    expect(onSubmit).not.toHaveBeenCalled();
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/clear context", undefined));
  });

  it("an untouched, empty value runs the bare command (the current setting), never row 0", async () => {
    const onSubmit = vi.fn();
    const { stdin } = render(<Harness onSubmit={onSubmit} />);
    await settle();
    stdin.write("/effort ");
    await settle();
    stdin.write("\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("/effort", undefined));
  });
});

describe("Composer slash picker — every width", () => {
  it("at 80 and at 40 columns every line of every card fits the width", async () => {
    const catalog = await allSlashCommandEntries();
    for (const columns of [80, 40]) {
      for (const draft of ["/", "/mo", "/mdl", "/effort ", "/zzqx"]) {
        const frame = plain(
          render(
            <Composer
              theme={defaultTuiTheme}
              value={draft}
              onChange={() => {}}
              onSubmit={() => {}}
              commandEntries={catalog}
              columns={columns}
            />,
          ).lastFrame(),
        );
        for (const line of frame.split("\n"))
          expect([...line].length, `${columns} ${draft}: ${line}`).toBeLessThanOrEqual(columns);
      }
    }
  }, 30_000);
});

describe("Composer slash picker — a bare / (live catalog)", () => {
  it("lists every command the menu offers, the everyday ones first and the rare ones last", async () => {
    const catalog = await allSlashCommandEntries();
    const { menuMatches } = computeSlashMenus({
      value: "/",
      commandEntries: catalog,
      knownCommandTokens: new Set<string>(),
      menuDismissed: false,
      slashArgDismissed: false,
    });
    const offered = catalog.filter((entry) => entry.isAlias !== true && slashMenuOffers(entry));
    expect(menuMatches.map((entry) => entry.name).sort()).toEqual(offered.map((entry) => entry.name).sort());
    const rare = offered.filter((entry) => slashMenuPlace(entry) === "rare").map((entry) => entry.name);
    expect(menuMatches.slice(-rare.length).map((entry) => entry.name).sort()).toEqual([...rare].sort());
    expect(menuMatches.every((entry) => entry.matchKind === "browse")).toBe(true);
    // Commands that do nothing in this version, or only with a start flag, are found when typed and not listed here.
    for (const name of ["/focus", "/offload", "/scripts", "/debug", "/forge"]) {
      expect(offered.some((entry) => entry.name === name), name).toBe(false);
      expect(filterSlashEntries(name, catalog)[0]?.name).toBe(name);
    }
  }, 30_000);

  it("/help is on the screen without scrolling at 60x20, also behind three recent commands", async () => {
    const catalog = await allSlashCommandEntries();
    const entries = filterSlashEntries("/", catalog, { recency: slashRecency(["/theme", "/tasks", "/review"]) });
    expect(entries.slice(0, 3).every((entry) => entry.recent === true)).toBe(true);
    const lines = plain(render(<SlashMenu theme={defaultTuiTheme} entries={entries} selected={0} columns={60} maxRows={14} />).lastFrame()).split("\n");
    expect(lines).toHaveLength(1 + 10);
    expect(lines.filter((line) => /^ {4}help +See what you can do here *$/u.test(line)), lines.join("\n")).toHaveLength(1);
  }, 30_000);

  it("← and → move the cursor in the line, as they do everywhere, and change nothing in the list", async () => {
    const catalog = await allSlashCommandEntries();
    const { stdin, lastFrame } = render(<Harness commandEntries={catalog} />);
    await settle();
    stdin.write("/");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("❯ model"));
    const list = (): string => plain(lastFrame()).split("\n").filter((line) => /^ {2}[❯ ] \w/u.test(line)).join("\n");
    const before = list();
    stdin.write(RIGHT);
    stdin.write(RIGHT);
    await settle();
    expect(list()).toBe(before);
    stdin.write("mo");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("❯ mo"));
    stdin.write(LEFT);
    await settle();
    stdin.write("d");
    await vi.waitFor(() => expect(draftLine(lastFrame()).replace(/[▍ ]/gu, "")).toBe("/mdo"));
  }, 30_000);
});

describe("Composer slash picker — recent use never arms a restart (live catalog)", () => {
  it("after /continue, `/co` highlights it, and Enter fills it instead of re-running cancelled work", async () => {
    const catalog = await allSlashCommandEntries();
    const onSubmit = vi.fn();
    const { stdin, lastFrame } = render(
      <Harness commandEntries={catalog} history={["/continue"]} onSubmit={onSubmit} />,
    );
    await settle();
    stdin.write("/co");
    await vi.waitFor(() => expect(plain(lastFrame())).toContain("❯ continue"));
    stdin.write("\r");
    await vi.waitFor(() => expect(draftLine(lastFrame())).toBe("/continue"));
    expect(onSubmit).not.toHaveBeenCalled();
  }, 30_000);
});

