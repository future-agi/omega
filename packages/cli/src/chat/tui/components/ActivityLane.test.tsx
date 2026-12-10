import { Box } from "ink";
import stringWidth from "string-width";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { ActivityLane } from "./ActivityLane.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiTool } from "../types.js";
import { TUI_SPINNER_FRAMES } from "../theme.js";

describe("ActivityLane (Ink)", () => {
  it("shows a running tool name with a spinner frame", () => {
    const tools: TuiTool[] = [{ id: "t1", name: "file_search", state: "running", detail: "*.ts" }];
    const { lastFrame, unmount } = render(<ActivityLane theme={defaultTuiTheme} tools={tools} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Search");            // UXC-1: humanized (file_search → Search)
    expect(frame).not.toContain("file_search");
    expect(frame).toContain("*.ts");
    // First synchronous frame is deterministic at frame index 0.
    expect(frame).toContain(TUI_SPINNER_FRAMES[0]);
    unmount();
  });

  it.each([80, 96])("displays an orchestration chip on one %i-column row", (columns) => {
    const tools: TuiTool[] = [{
      id: "t1", name: "run_orchestration_script", state: "running",
      detail: `script osr-aaaaaaaaaaaaaaaa · phase ${"界".repeat(50)} · 1 running · 3s`
    }];
    const { lastFrame, unmount } = render(<Box width={columns}><ActivityLane theme={defaultTuiTheme} tools={tools} columns={columns} /></Box>);
    try {
      const frame = lastFrame() ?? "";
      expect(frame).toContain("script osr-aaaaaaaaaaaaaaaa · phase");
      expect(frame).not.toContain("\n");
      expect(stringWidth(frame)).toBeLessThanOrEqual(columns);
    } finally {
      unmount();
    }
  });

  it("marks a completed tool with a ✓", () => {
    const tools: TuiTool[] = [{ id: "t1", name: "read_file", state: "ok", elapsedMs: 1200 }];
    const { lastFrame, unmount } = render(<ActivityLane theme={defaultTuiTheme} tools={tools} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Read");              // UXC-1: read_file → Read
    expect(frame).not.toContain("read_file");
    expect(frame).toContain("✓");
    unmount();
  });

  it("marks a failed tool with a ✗", () => {
    const tools: TuiTool[] = [{ id: "t1", name: "terminal_exec", state: "failed", detail: "exit 1" }];
    const { lastFrame, unmount } = render(<ActivityLane theme={defaultTuiTheme} tools={tools} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Shell");             // UXC-1: terminal_exec → Shell
    expect(frame).not.toContain("terminal_exec");
    expect(frame).toContain("✗");
    expect(frame).toContain("exit 1");
    unmount();
  });

  it("renders nothing when there are no tools", () => {
    const { lastFrame, unmount } = render(<ActivityLane theme={defaultTuiTheme} tools={[]} />);
    expect(lastFrame() ?? "").toBe("");
    unmount();
  });

  it("shows a live elapsed counter on a running tool with no fixed elapsedMs (ST5a)", () => {
    const tools: TuiTool[] = [{ id: "t1", name: "long_task", state: "running" }];
    const { lastFrame, unmount } = render(<ActivityLane theme={defaultTuiTheme} tools={tools} />);
    expect(lastFrame() ?? "").toContain("(0s)"); // deterministic first frame, then ticks
    unmount();
  });
});
