import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { Shimmer } from "./Shimmer.js";
import { defaultTuiTheme } from "../theme.js";

describe("Shimmer", () => {
  it("renders a shade-bar frame on the first synchronous render (deterministic)", () => {
    const { lastFrame, unmount } = render(<Shimmer theme={defaultTuiTheme} />);
    const frame = lastFrame() ?? "";
    // The dim base cell "░" is the distinctive shimmer glyph, and the bright head "▓" sits at cell 0 on frame 0.
    expect(frame).toContain("░");
    expect(frame).toContain("▓");
    unmount();
  });

  it("renders an optional calm status label beside the shimmer bar", () => {
    const { lastFrame, unmount } = render(<Shimmer theme={defaultTuiTheme} label="thinking…" />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("▓");
    expect(frame).toContain("thinking…");
    unmount();
  });
});
