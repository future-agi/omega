import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalRequest } from "../types.js";

const stripAnsi = (value: string): string => value.replace(/\u001b\[[0-9;]*m/gu, "");

const realTimeout = globalThis.setTimeout;
/** Lets React draw, which it does in a real turn of the event loop; the fake clock stands still. */
const draw = async (): Promise<void> => {
  await new Promise<void>((resolve) => realTimeout(resolve, 30));
};

const request: TuiApprovalRequest = {
  id: "ome-74-shortcut-arming",
  command: "echo safe",
  risk: "medium",
  factor: "shell command",
  allowedDecisions: ["once", "session", "deny"],
};

describe("G6: approval shortcut labels follow arming", () => {
  it("does not advertise the digit before 600ms, then advertises it after arming with motion off", async () => {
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

      await vi.advanceTimersByTimeAsync(599);
      expect(stripAnsi(view.lastFrame() ?? "")).not.toMatch(/\b1 once\b/u);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(stripAnsi(view.lastFrame() ?? "")).toMatch(/\b1 once\b/u));
    } finally {
      unmount?.();
      vi.useRealTimers();
    }
  });

  it("advertises the digit as soon as it counts when the first look comes a moment too early", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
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
      await draw();
      await vi.advanceTimersByTimeAsync(10);
      vi.setSystemTime(Date.now() - 3); // the clock is 3 ms behind the timer

      await vi.advanceTimersByTimeAsync(591);
      await draw();
      expect(stripAnsi(view.lastFrame() ?? "")).not.toMatch(/\b1 once\b/u);
      await vi.advanceTimersByTimeAsync(40);
      await draw();
      expect(stripAnsi(view.lastFrame() ?? "")).toMatch(/\b1 once\b/u);
    } finally {
      unmount?.();
      vi.useRealTimers();
    }
  });
});
