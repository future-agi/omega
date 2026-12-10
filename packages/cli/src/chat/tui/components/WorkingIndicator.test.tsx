import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { WorkingIndicator } from "./WorkingIndicator.js";
import { defaultTuiTheme } from "../theme.js";
import { TUI_SPINNER_FRAMES } from "../theme.js";

describe("WorkingIndicator", () => {
  it("shows a spinner frame, the label, elapsed seconds, and the interrupt hint", () => {
    const { lastFrame } = render(<WorkingIndicator theme={defaultTuiTheme} label="thinking" />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain(TUI_SPINNER_FRAMES[0]); // deterministic first frame
    expect(frame).toContain("thinking");
    expect(frame).toContain("0s");
    expect(frame).toContain("esc to interrupt");
  });

  it("defaults the label to 'working'", () => {
    const { lastFrame } = render(<WorkingIndicator theme={defaultTuiTheme} />);
    expect(lastFrame() ?? "").toContain("working");
  });
});

describe("WorkingIndicator elapsed clock at /motion off", () => {
  // `off` stops decoration, not information: the working line used to read "0s · esc to interrupt"
  // for the whole turn, so every long turn looked hung.
  it("keeps counting (calmly) with motion off, while the spinner stays still", async () => {
    vi.useFakeTimers();
    try {
      const { lastFrame } = render(<WorkingIndicator theme={defaultTuiTheme} label="thinking" motion="off" />);
      expect(lastFrame() ?? "").toContain("0s");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(lastFrame() ?? "").toContain("10s");
      expect(lastFrame() ?? "").toContain(TUI_SPINNER_FRAMES[0]); // the spinner never moved
    } finally {
      vi.useRealTimers();
    }
  });
});
