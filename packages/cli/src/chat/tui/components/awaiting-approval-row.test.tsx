import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { ActivityLane } from "./ActivityLane.js";
import { StreamingAssistant } from "./StreamingAssistant.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiTool } from "../types.js";

const held: TuiTool = { id: "t1", name: "shell", state: "awaiting-approval", detail: "ls -la" };

describe("a tool call held on an approval card", () => {
  it("reads awaiting approval in the activity lane, not queued", () => {
    const { lastFrame, unmount } = render(<ActivityLane theme={defaultTuiTheme} tools={[held]} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("awaiting approval");
    expect(frame).not.toContain("queued");
    unmount();
  });

  it("names the wait, not thinking, when the row does not fit the live block", () => {
    const { lastFrame, unmount } = render(
      <StreamingAssistant
        theme={defaultTuiTheme}
        streamingText=""
        tools={[held]}
        maxRows={2}
        columns={70}
        motion="off"
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("thinking…");
    expect(frame).toContain("awaiting approval");
    unmount();
  });
});
