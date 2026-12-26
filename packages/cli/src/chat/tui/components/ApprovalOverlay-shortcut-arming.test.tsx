import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { QUESTION_NEW_MS } from "../consent-gesture.js";
import { noAnswerBefore } from "../prompt-ready.test-helper.js";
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

describe("G6: the card promises no key that does not work yet", () => {
  let unmount: (() => void) | undefined;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    noAnswerBefore();
  });
  afterEach(() => {
    unmount?.();
    unmount = undefined;
    vi.useRealTimers();
  });
  const show = (onDecide: (decision: string) => void = () => {}) => {
    const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={onDecide} motion="off" />);
    unmount = view.unmount;
    return { frame: () => stripAnsi(view.lastFrame() ?? ""), stdin: view.stdin };
  };

  it("names no digit, and nothing on it moves when the digits begin to work, with motion off too", async () => {
    const { frame } = show();
    const before = frame();
    expect(before).not.toMatch(/\b(?:1 (?:once|yes)|2 (?:session|yes)|esc (?:deny|no))\b/iu);
    expect(before).toMatch(/^ {3}Yes\s*$/mu);
    expect(before).toMatch(/^ ❯ No\s*$/mu);

    await vi.advanceTimersByTimeAsync(QUESTION_NEW_MS - 1);
    expect(frame()).toBe(before);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(frame()).toBe(before);
  });

  it("does not take a digit that comes before it could be read, says so, and takes it when it is pressed again", async () => {
    const onDecide = vi.fn();
    const { frame, stdin } = show(onDecide);
    await vi.advanceTimersByTimeAsync(QUESTION_NEW_MS - 100);
    stdin.write("1");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onDecide).not.toHaveBeenCalled();
    expect(frame()).toContain("too early, this had only just opened: press 1 again");
    stdin.write("1");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onDecide.mock.calls).toEqual([["once"]]);
  });
});
