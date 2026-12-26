import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import {
  MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS,
  McpToolsChecklistOverlay,
} from "./McpToolsChecklistOverlay.js";
import type { McpToolChecklistItem } from "../../mcp-tool-selection.js";

const theme = {
  accent: "cyan",
  accentBright: "cyan",
  panel: "black",
  highlight: "white",
  muted: "gray",
  dim: "gray",
  text: "white",
  success: "green",
} as never;
const items: readonly McpToolChecklistItem[] = [
  { tool: "get_page", grade: "read-only", checked: true },
  { tool: "create_page", grade: "mutating", checked: false },
];

describe("McpToolsChecklistOverlay", () => {
  it("names the connector, how many tools are on, what each tool may do, and one hint", () => {
    const view = render(
      <McpToolsChecklistOverlay
        theme={theme}
        server="notion"
        items={items}
        onToggle={vi.fn()}
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect((view.lastFrame() ?? "").split("\n").map((line) => line.trimEnd())).toEqual([
      "",
      "  What Omega may use of notion",
      "  1 of 2 tools are on. Enter switches the marked one.",
      "",
      "    Save",
      "  ❯ [x] get_page  read-only",
      "    [ ] create_page  mutating",
      "",
      "  Enter chooses · Esc back",
    ]);
  });

  it("Enter and Space switch the marked tool, and only the first line saves", async () => {
    const onToggle = vi.fn();
    const onSave = vi.fn();
    const onClose = vi.fn();
    const view = render(
      <McpToolsChecklistOverlay
        theme={theme}
        server="notion"
        items={items}
        onToggle={onToggle}
        onSave={onSave}
        onClose={onClose}
      />,
    );
    await settleTypeAhead();
    view.stdin.write("\r");
    await vi.waitFor(() => expect(onToggle.mock.calls).toEqual([[0]]));
    view.stdin.write(" ");
    await vi.waitFor(() => expect(onToggle.mock.calls).toEqual([[0], [0]]));
    view.stdin.write("\u001b[B\u001b[B\r");
    await vi.waitFor(() => expect(onToggle.mock.calls).toEqual([[0], [0], [1]]));
    expect(onSave).not.toHaveBeenCalled();
    view.stdin.write("\u001b[A\u001b[A\u001b[A \r");
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onToggle).toHaveBeenCalledTimes(3);
    view.stdin.write("\u001b");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("Up and Enter save", async () => {
    const onSave = vi.fn();
    const view = render(
      <McpToolsChecklistOverlay
        theme={theme}
        server="notion"
        items={items}
        onToggle={vi.fn()}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    await settleTypeAhead();
    view.stdin.write("\u001b[A");
    await new Promise((resolve) => setTimeout(resolve, 50));
    view.stdin.write("\r");
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  });

  it("a message typed ahead into the opening overlay neither toggles a tool nor saves", async () => {
    const onToggle = vi.fn();
    const onSave = vi.fn();
    const view = render(
      <McpToolsChecklistOverlay
        theme={theme}
        server="notion"
        items={items}
        onToggle={onToggle}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    // The tail of "fix it" + Enter, arriving as separate keypresses right after the overlay opens.
    for (const key of ["f", "i", "x", " ", "i", "t", "\r"]) view.stdin.write(key);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onToggle).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    // Even after the type-ahead window, Space then Enter does not save.
    await settleTypeAhead();
    view.stdin.write(" ");
    view.stdin.write("x");
    view.stdin.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onSave).not.toHaveBeenCalled();
    // Shift+Tab belongs to the app (permission mode), so it does not move the mark either.
    view.stdin.write("\u001b[Z");
    view.stdin.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onSave).not.toHaveBeenCalled();
  });

  it("drops a typed-ahead burst of any length, arrow keys and Enter included", async () => {
    const onToggle = vi.fn();
    const onSave = vi.fn();
    const view = render(
      <McpToolsChecklistOverlay
        theme={theme}
        server="notion"
        items={items}
        onToggle={onToggle}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    // A steady stream of keys, one every 100 ms, runs well past the first 300 ms.
    for (const key of ["f", "i", "x", "\u001b[B", " ", "i", "t", "\r"]) {
      view.stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(onToggle).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    // Once the typing pauses, the checklist answers.
    await settleTypeAhead();
    view.stdin.write("\u001b[A");
    await new Promise((resolve) => setTimeout(resolve, 50));
    view.stdin.write("\r");
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  });
});

function settleTypeAhead(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS + 50));
}
