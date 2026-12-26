import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import { PermissionPicker, type PermissionLevel } from "./PermissionPicker.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const [UP, DOWN, ENTER, ESC] = ["\u001b[A", "\u001b[B", "\r", "\u001b"];

function open(current?: PermissionLevel, editsAllowed = false) {
  const [onLevel, onAllowed, onCancel] = [vi.fn(), vi.fn(), vi.fn()];
  const view = render(
    <PermissionPicker
      theme={defaultTuiTheme}
      current={current}
      editsAllowed={editsAllowed}
      onLevel={onLevel}
      onAllowed={onAllowed}
      onCancel={onCancel}
    />,
  );
  const frame = (): string => view.lastFrame() ?? "";
  const press = async (key: string, shows: string): Promise<void> => {
    view.stdin.write(key);
    await vi.waitFor(() => expect(frame()).toContain(shows));
  };
  return { ...view, frame, press, onLevel, onAllowed, onCancel };
}

describe("what Omega may do without asking", () => {
  it("shows every level in plain words with the one of now marked; Enter there keeps it", async () => {
    const view = open("auto-edit");
    expect(view.frame()).toMatch(/❯ \S[^\n]* · now/u);
    expect(view.frame()).not.toMatch(/auto-edit|default|full-access|posture/u);
    expect(view.frame().match(/Enter chooses · Esc back/gu)).toHaveLength(1);
    view.stdin.write(ENTER);
    await vi.waitFor(() => expect(view.onCancel).toHaveBeenCalledTimes(1));
    expect(view.onLevel).not.toHaveBeenCalled();
  });

  it("with a yes to all edits of this chat it does not say that it asks first, and Enter on that line takes the yes back", async () => {
    const view = open("default", true);
    expect(view.frame()).not.toContain("· now");
    expect(view.frame()).toContain("Now: asks before commands. You allowed all edits in this chat");
    expect(view.frame()).toContain("❯ Asks first");
    view.stdin.write(ENTER);
    await vi.waitFor(() => expect(view.onLevel).toHaveBeenCalledWith("default"));
    expect(view.onCancel).not.toHaveBeenCalled();
  });

  it("the arrows and Enter take another level", async () => {
    const view = open("auto-edit");
    await view.press(UP, "❯ Asks first");
    view.stdin.write(ENTER);
    await vi.waitFor(() => expect(view.onLevel).toHaveBeenCalledWith("default"));
    expect(view.onLevel).toHaveBeenCalledTimes(1);
  });

  it("full access is asked once more with No marked: Enter twice, a held Enter and a digit do not turn it on", async () => {
    const view = open("plan");
    await view.press(DOWN, "❯ Rarely asks");
    view.stdin.write(`${ENTER}${ENTER}`);
    await vi.waitFor(() => expect(view.frame()).toContain("❯ No"));
    view.stdin.write("2");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(view.onLevel).not.toHaveBeenCalled();
    view.stdin.write(ENTER);
    await vi.waitFor(() => expect(view.onCancel).toHaveBeenCalledTimes(1));
    expect(view.onLevel).not.toHaveBeenCalled();
  });

  it("full access is turned on by its own line; Esc on the question goes back to the levels", async () => {
    const view = open("plan");
    await view.press(DOWN, "❯ Rarely asks");
    await view.press(ENTER, "❯ No");
    await view.press(ESC, "❯ Rarely asks");
    expect(view.onCancel).not.toHaveBeenCalled();
    await view.press(ENTER, "❯ No");
    await view.press(DOWN, "❯ Yes, turn it on");
    view.stdin.write(ENTER);
    await vi.waitFor(() => expect(view.onLevel).toHaveBeenCalledWith("full-access"));
  });

  it("the last line shows what was allowed so far, and typed text is not for this screen", async () => {
    const view = open("full-access");
    view.stdin.write(`hello${ENTER}`);
    await view.press(DOWN, "❯ What I allowed so far");
    expect(view.onCancel).not.toHaveBeenCalled();
    view.stdin.write(ENTER);
    await vi.waitFor(() => expect(view.onAllowed).toHaveBeenCalledTimes(1));
  });
});
