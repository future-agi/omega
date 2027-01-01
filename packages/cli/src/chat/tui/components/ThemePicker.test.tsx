import { stripVTControlCharacters } from "node:util";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultTuiTheme } from "../theme.js";
import { TUI_THEME_NAMES } from "../theme-catalog.js";
import {
  buildThemePickerEntries,
  filterThemeEntries,
  THEME_PREVIEW_DIFF_HUNK,
  ThemePicker,
} from "./ThemePicker.js";

afterEach(() => {
  cleanup();
});

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 15));

describe("ThemePicker catalog & fuzzy filtering", () => {
  it("loads every theme dynamically from TUI_THEME_NAMES", () => {
    const entries = buildThemePickerEntries();
    expect(entries.map((entry) => entry.name)).toEqual([...TUI_THEME_NAMES]);
    expect(entries.length).toBeGreaterThanOrEqual(10);
  });

  it("ranks exact/prefix/substring/fuzzy matches cleanly", () => {
    const entries = buildThemePickerEntries();
    expect(filterThemeEntries(entries, "")).toEqual(entries);
    const cat = filterThemeEntries(entries, "cat");
    expect(cat[0]?.name).toBe("catppuccin-mocha");
    const fuzzy = filterThemeEntries(entries, "tkn");
    expect(fuzzy.some((e) => e.name === "tokyo-night")).toBe(true);
    expect(filterThemeEntries(entries, "zzzz-nonexistent")).toEqual([]);
  });
});

describe("ThemePicker live side-by-side diff preview modal", () => {
  it("renders theme list + live TypeScript diff hunk, previews on arrow move, and commits on Enter", async () => {
    const previewed: string[] = [];
    const committed: string[] = [];
    const cancelled = vi.fn();
    const view = render(
      <ThemePicker
        theme={defaultTuiTheme}
        currentName="future-agi"
        onPreview={(name) => previewed.push(name)}
        onCommit={(name) => committed.push(name)}
        onCancel={cancelled}
        columns={120}
      />,
    );

    const initialFrame = stripVTControlCharacters(view.lastFrame() ?? "");
    expect(initialFrame).toContain("Select Syntax Theme");
    expect(initialFrame).toContain("future-agi (current)");
    // Live TypeScript diff hunk on right pane with line numbers and +/- signs
    expect(initialFrame).toContain("summarize");
    expect(initialFrame).toContain("31");
    expect(initialFrame).toContain("33");
    expect(THEME_PREVIEW_DIFF_HUNK.some((l) => l.kind === "add")).toBe(true);
    expect(THEME_PREVIEW_DIFF_HUNK.some((l) => l.kind === "del")).toBe(true);

    // Move down twice -> live preview updates instantaneously without committing
    view.stdin.write("\u001B[B");
    await tick();
    view.stdin.write("\u001B[B");
    await tick();

    expect(previewed).toEqual(["midnight-obsidian", "tokyo-night"]);
    expect(committed).toEqual([]);
    const movedFrame = stripVTControlCharacters(view.lastFrame() ?? "");
    expect(movedFrame).toContain("Tokyo Night");
    expect(movedFrame).toContain("previewing tokyo-night");

    // Enter commits the currently previewed theme
    view.stdin.write("\r");
    await tick();
    expect(committed).toEqual(["tokyo-night"]);
    expect(cancelled).not.toHaveBeenCalled();
  });

  it("supports fuzzy typing filter and cleanly reverts via onCancel on Esc", async () => {
    const previewed: string[] = [];
    const committed: string[] = [];
    const cancelled = vi.fn();
    const view = render(
      <ThemePicker
        theme={defaultTuiTheme}
        currentName="future-agi"
        onPreview={(name) => previewed.push(name)}
        onCommit={(name) => committed.push(name)}
        onCancel={cancelled}
        columns={120}
      />,
    );

    // Type "nord" to filter directly to nord-frost
    for (const ch of "nord") {
      view.stdin.write(ch);
      await tick();
    }
    expect(previewed.at(-1)).toBe("nord-frost");
    const filteredFrame = stripVTControlCharacters(view.lastFrame() ?? "");
    expect(filteredFrame).toContain("Filter: nord");
    expect(filteredFrame).toContain("nord-frost");

    // Esc reverts without committing
    view.stdin.write("\u001B");
    await tick();
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(committed).toEqual([]);
  });
});

describe("ThemePicker in a low window, and words that name no theme", () => {
  const show = (rows: number, columns = 100) => {
    const [given, previewed, committed]: [[string, boolean][], string[], string[]] = [[], [], []];
    const view = render(
      <ThemePicker
        theme={defaultTuiTheme}
        currentName="auto"
        onPreview={(name) => previewed.push(name)}
        onCommit={(name) => committed.push(name)}
        onCancel={() => {}}
        onText={(text, isPaste) => given.push([text, isPaste])}
        columns={columns}
        rows={rows}
      />,
    );
    const type = async (...keys: string[]): Promise<void> => {
      for (const key of keys) {
        view.stdin.write(key);
        await tick();
      }
    };
    return {
      given,
      previewed,
      committed,
      type,
      lines: () => stripVTControlCharacters(view.lastFrame() ?? "").split("\n"),
    };
  };

  it.each([18, 24, 29, 30, 42])(
    "leaves the question above it in sight in a window of %i rows",
    async (rows) => {
      const { lines, type } = show(rows);
      expect(lines().length).toBeLessThanOrEqual(rows - 7);
      expect(lines()[0]).toMatch(/^╭─+╮$/u);
      expect(lines().at(-1)).toMatch(/^╰─+╯$/u);
      expect(lines().join("\n")).toContain("enter select · esc back");
      for (let step = 0; step < 4; step += 1) {
        expect(lines().filter((line) => line.includes("❯"))).toHaveLength(1);
        await type("\u001B[B");
      }
    },
  );

  it("is a list alone where the window is too narrow for two panes", () => {
    const { lines } = show(24, 60);
    expect(lines().length).toBeLessThanOrEqual(17);
    expect(lines().join("\n")).toContain("❯ auto (current)");
    expect(lines().join("\n")).not.toContain("session-summary.ts");
  });

  it("looks for one word, and gives several that name no theme to the message", async () => {
    const { given, committed, type } = show(24);
    await type(..."tokio");
    expect(given).toEqual([]); // a slip of the finger closes nothing
    await type("\r");
    expect([given, committed]).toEqual([[["tokio", false]], []]);
    cleanup();
    const sentence = show(24);
    await sentence.type(..."just fix");
    expect(sentence.given[0]?.[0]).toMatch(/^just /u);
    expect(sentence.committed).toEqual([]);
  });

  it("looks for a pasted name, and keeps every other paste whole", async () => {
    const name = show(24);
    await name.type("\u001B[200~tokyo-night\u001B[201~");
    expect(name.given).toEqual([]);
    expect(name.previewed.at(-1)).toBe("tokyo-night");
    cleanup();
    const lines = show(24);
    await lines.type("\u001B[200~dark one\r", "two\u001B[201~");
    expect(lines.given).toEqual([["dark one\ntwo", true]]);
    expect(lines.committed).toEqual([]);
  });
});
