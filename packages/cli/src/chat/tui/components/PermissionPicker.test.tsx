import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import { PermissionPicker, type PermissionLevel } from "./PermissionPicker.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const [UP, DOWN, ENTER, ESC] = ["\u001b[A", "\u001b[B", "\r", "\u001b"];

const npmTest = { named: '"npm test" with plain options, in shop', words: "npm test", later: false };
const lint = { named: "npm run lint", words: "npm run lint", narrow: "exactly as it was asked", later: true };

function open(current?: PermissionLevel, editsAllowed = false, stand = [npmTest, lint], leftAlone?: string) {
  const [onLevel, onCancel] = [vi.fn(), vi.fn()];
  const onTakeBack = vi.fn((yes: (typeof stand)[number]) => {
    stand = stand.filter((other) => other !== yes);
    return `Your yes to ${yes.words} no longer counts.`;
  });
  const view = render(
    <PermissionPicker
      theme={defaultTuiTheme}
      current={current}
      editsAllowed={editsAllowed}
      onLevel={onLevel}
      rows={34}
      yeses={() => stand}
      onTakeBack={onTakeBack}
      onCancel={onCancel}
      leftAlone={leftAlone}
    />,
  );
  const frame = (): string => view.lastFrame() ?? "";
  const press = async (key: string, shows: string): Promise<void> => {
    view.stdin.write(key);
    await vi.waitFor(() => expect(frame()).toContain(shows));
  };
  return { ...view, frame, press, onLevel, onTakeBack, onCancel };
}

describe("what Omega may do without asking", () => {
  it("says what it leaves alone in a folder that nobody has said yes to", () => {
    const says = "Omega does not use the skill of this folder (deploy-check).";
    expect(open("default", false, [], says).frame()).toContain(says);
    expect(open("default", false, []).frame()).not.toContain("does not use");
  });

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
    expect(view.frame()).toContain("Now: asks before commands, because you allowed all edits in this chat.");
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

  it("below the levels stands each yes in words; Enter takes one back at once, says so, and the next one is marked", async () => {
    const view = open("full-access");
    view.stdin.write(`hello${ENTER}`); // typed text is not for this screen
    await view.press(DOWN, "❯ Take back your yes to npm test");
    expect(view.frame()).toContain("  Take back your yes to npm run lint, exactly as it was asked, in later chats too");
    expect(view.onCancel).not.toHaveBeenCalled();
    await view.press(ENTER, "no longer counts.");
    expect(view.onTakeBack).toHaveBeenCalledWith(npmTest);
    await vi.waitFor(() => expect(view.frame()).toContain("❯ Take back your yes to npm run lint"));
    await view.press(ENTER, "Your yes to npm run lint no longer counts.");
    expect(view.frame()).not.toContain("Take back");
    expect(view.onCancel).not.toHaveBeenCalled();
  });

  it("without a yes there is nothing to take back, and many of them move under the mark in a low window", async () => {
    expect(open("default", false, []).frame()).not.toContain("Take back");
    const many = Array.from({ length: 30 }, (_, at) => ({ named: `cmd ${at}`, words: `cmd ${at}`, later: false }));
    const view = open("default", false, many);
    expect(view.frame().split("\n").length).toBeLessThan(34);
    for (let at = 0; at < 32; at += 1) view.stdin.write(DOWN);
    await view.press(DOWN, "❯ Take back your yes to cmd 29");
  });
});
