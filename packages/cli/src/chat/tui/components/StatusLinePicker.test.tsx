import { stripVTControlCharacters } from "node:util";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STATUS_LINE_ITEM_IDS, type StatusLineItemId } from "../preferences.js";
import { defaultTuiTheme } from "../theme.js";
import {
  buildStatusLinePreviewSegments,
  createStatusLinePickerState,
  reorderStatusLineRow,
  STATUS_LINE_ITEM_CATALOG,
  type StatusLineConfig,
  StatusLinePicker,
  statusLineConfigFromState,
  toggleStatusLineRow,
} from "./StatusLinePicker.js";

afterEach(() => {
  cleanup();
});

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 15));

describe("StatusLinePicker pure state & catalog", () => {
  it("covers every canonical status-line item id", () => {
    expect(STATUS_LINE_ITEM_CATALOG.map((item) => item.id)).toEqual([...STATUS_LINE_ITEM_IDS]);
    expect(STATUS_LINE_ITEM_CATALOG).toHaveLength(11);
  });

  it("toggles theme colors & items and reorders items deterministically", () => {
    let state = createStatusLinePickerState(["model", "cwd", "git-branch"], true);
    expect(statusLineConfigFromState(state)).toEqual({
      items: ["model", "cwd", "git-branch"],
      useThemeColors: true,
    });

    // Row 0 toggles theme colors
    state = toggleStatusLineRow(state, 0);
    expect(state.useThemeColors).toBe(false);

    // Row 2 ("cwd") moved left -> swaps before "model"
    state = reorderStatusLineRow({ ...state, cursor: 2 }, -1);
    expect(state.cursor).toBe(1);
    expect(statusLineConfigFromState(state).items).toEqual(["cwd", "model", "git-branch"]);

    // Row 1 ("cwd") toggled off
    state = toggleStatusLineRow(state, 1);
    expect(statusLineConfigFromState(state).items).toEqual(["model", "git-branch"]);

    // Live preview reflects exact enabled order and custom sample values
    const preview = buildStatusLinePreviewSegments(state, {
      model: "Claude Opus",
      "git-branch": "feat/tui",
    });
    expect(preview.map((s) => s.text)).toEqual(["Claude Opus", "feat/tui"]);
  });
});

describe("StatusLinePicker interactive modal", () => {
  it("renders checkboxes + live preview row, toggles with Space, reorders with Left/Right, and saves on Enter", async () => {
    const committed: StatusLineConfig[] = [];
    const cancelled = vi.fn();
    const initial: readonly StatusLineItemId[] = ["model", "cwd", "git-branch"];

    const view = render(
      <StatusLinePicker
        theme={defaultTuiTheme}
        initialItems={initial}
        initialThemeColors={true}
        previewValues={{
          model: "Opus 5.6",
          cwd: "~/work/omega",
          "git-branch": "main",
          "branch-diff": "+18 -4",
        }}
        onCommit={(cfg) => committed.push(cfg)}
        onCancel={cancelled}
        columns={120}
      />,
    );

    const frame0 = stripVTControlCharacters(view.lastFrame() ?? "");
    expect(frame0).toContain("Configure Status Line");
    expect(frame0).toContain("[x] Use theme colors");
    expect(frame0).toContain("Preview");
    expect(frame0).toContain("Opus 5.6 · ~/work/omega · main");

    // Space on row 0 toggles Use theme colors off
    view.stdin.write(" ");
    await tick();
    expect(stripVTControlCharacters(view.lastFrame() ?? "")).toContain("[ ] Use theme colors");

    // Move down to row 2 ("cwd") and press Left to move it before "model"
    view.stdin.write("\u001B[B");
    await tick();
    view.stdin.write("\u001B[B");
    await tick();
    view.stdin.write("\u001B[D");
    await tick();

    const frameReordered = stripVTControlCharacters(view.lastFrame() ?? "");
    expect(frameReordered).toContain("~/work/omega · Opus 5.6 · main");

    // Move down to row 4 ("branch-diff", initially unchecked) and press Space to enable it
    view.stdin.write("\u001B[B");
    await tick();
    view.stdin.write("\u001B[B");
    await tick();
    view.stdin.write("\u001B[B");
    await tick();
    view.stdin.write(" ");
    await tick();

    const frameToggled = stripVTControlCharacters(view.lastFrame() ?? "");
    expect(frameToggled).toContain("+18 -4");

    // Enter commits the updated ordered items + useThemeColors: false
    view.stdin.write("\r");
    await tick();
    expect(committed).toEqual([
      {
        items: ["cwd", "model", "git-branch", "branch-diff"],
        useThemeColors: false,
      },
    ]);
    expect(cancelled).not.toHaveBeenCalled();
  });

  it("cancels cleanly on Esc without committing changes", async () => {
    const committed: StatusLineConfig[] = [];
    const cancelled = vi.fn();
    const view = render(
      <StatusLinePicker
        theme={defaultTuiTheme}
        initialItems={["model", "cwd"]}
        onCommit={(cfg) => committed.push(cfg)}
        onCancel={cancelled}
        columns={120}
      />,
    );

    // Toggle theme colors then cancel
    view.stdin.write(" ");
    await tick();
    view.stdin.write("\u001B");
    await tick();

    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(committed).toEqual([]);
  });
});

describe("StatusLinePicker in a low window", () => {
  const show = (columns: number, rows: number) => {
    const view = render(
      <StatusLinePicker
        theme={defaultTuiTheme}
        initialItems={["approval-mode", "model", "git-branch", "context-remaining", "session-cost"]}
        onCommit={() => {}}
        onCancel={() => {}}
        columns={columns}
        rows={rows}
      />,
    );
    return { view, lines: () => stripVTControlCharacters(view.lastFrame() ?? "").split("\n") };
  };

  it("stands whole in 80x24: title, every item, the preview, the keys and the border", () => {
    const { lines } = show(80, 24);
    const frame = lines().join("\n");
    // The bottom rows of the screen and one row of the chat stay free.
    expect(lines().length).toBeLessThanOrEqual(21);
    expect(lines()[0]).toMatch(/^╭─+╮$/u);
    expect(lines().at(-1)).toMatch(/^╰─+╯$/u);
    expect(frame).toContain("Configure Status Line");
    for (const { label } of STATUS_LINE_ITEM_CATALOG) expect(frame).toContain(` ${label} `);
    expect(frame).toContain("enter save · esc back");
    expect(new Set(lines().map((line) => line.length))).toEqual(new Set([78]));
  });

  it("keeps the blanks between the name of the preview and a preview that is too long for its row", () => {
    const frame = show(80, 24).lines().join("\n");
    expect(frame).toContain("Preview  asks first · Opus 5.6");
    expect(frame).not.toContain("Previewasks");
  });

  it.each([12, 16, 18, 20, 24, 27, 28, 42])(
    "keeps the marked item in sight, and its height, in a window of %i rows",
    async (rows) => {
      const { view, lines } = show(80, rows);
      const height = lines().length;
      if (rows >= 14) expect(height).toBeLessThanOrEqual(rows - 3);
      for (const { id } of [undefined, ...STATUS_LINE_ITEM_CATALOG].map(
        (item) => item ?? { id: "" },
      )) {
        const marked = lines().filter((line) => line.includes("❯"));
        expect(marked, `${id}\n${lines().join("\n")}`).toHaveLength(1);
        expect(lines()).toHaveLength(height);
        expect(lines().at(-1)).toMatch(/^╰─+╯$/u);
        view.stdin.write("\u001B[B");
        await tick();
      }
    },
  );
});
