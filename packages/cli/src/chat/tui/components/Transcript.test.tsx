import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { Transcript } from "./Transcript.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiMessage } from "../types.js";

describe("Transcript (Ink)", () => {
  it("renders every message in order with role labels", () => {
    const messages: TuiMessage[] = [
      { id: "u1", role: "user", text: "first question" },
      { id: "a1", role: "assistant", text: "first answer" },
      { id: "u2", role: "user", text: "second question" }
    ];
    const { lastFrame, unmount } = render(<Transcript theme={defaultTuiTheme} messages={messages} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("first question");
    expect(frame).toContain("first answer");
    expect(frame).toContain("second question");
    // Order preserved.
    expect(frame.indexOf("first question")).toBeLessThan(frame.indexOf("first answer"));
    expect(frame.indexOf("first answer")).toBeLessThan(frame.indexOf("second question"));
    unmount();
  });

  it("renders an empty transcript without crashing", () => {
    const { lastFrame, unmount } = render(<Transcript theme={defaultTuiTheme} messages={[]} />);
    expect(lastFrame() ?? "").toBe("");
    unmount();
  });
});
