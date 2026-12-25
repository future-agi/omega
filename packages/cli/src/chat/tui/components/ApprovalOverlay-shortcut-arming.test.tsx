import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { QUESTION_NEW_MS } from "../consent-gesture.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalRequest } from "../types.js";

const stripAnsi = (value: string): string => value.replace(/\u001b\[[0-9;]*m/gu, "");

const request: TuiApprovalRequest = {
  id: "ome-74-shortcut-arming",
  command: "echo safe",
  risk: "medium",
  factor: "shell command",
  allowedDecisions: ["once", "session", "deny"],
};

describe("G6: approval shortcut labels follow arming", () => {
  it("does not advertise the digit before it works, then advertises it, with motion off too", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let unmount: (() => void) | undefined;
    try {
      const view = render(
        <ApprovalOverlay
          theme={defaultTuiTheme}
          request={request}
          onDecide={() => {}}
          motion="off"
        />,
      );
      unmount = view.unmount;
      const before = stripAnsi(view.lastFrame() ?? "");
      expect(before).not.toMatch(/\b1 once\b/u);
      expect(before).toContain("once");

      await vi.advanceTimersByTimeAsync(QUESTION_NEW_MS - 1);
      expect(stripAnsi(view.lastFrame() ?? "")).not.toMatch(/\b1 once\b/u);
      await vi.advanceTimersByTimeAsync(100);
      await vi.waitFor(() => expect(stripAnsi(view.lastFrame() ?? "")).toMatch(/\b1 once\b/u));
    } finally {
      unmount?.();
      vi.useRealTimers();
    }
  });
});
