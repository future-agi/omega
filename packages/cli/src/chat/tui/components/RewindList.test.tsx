import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { RewindFiles, RewindPoint } from "../../rewind-list.js";
import { CONSENT_SHORTCUT_ARM_MS } from "../consent-gesture.js";
import { defaultTuiTheme } from "../theme.js";
import { RewindList } from "./RewindList.js";
import { rowsInFrame } from "./list-frame.test-helper.js";

const DOWN = "\u001b[B";
const UP = "\u001b[A";
const ENTER = "\r";
const ESC = "\u001b";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const READABLE_MS = CONSENT_SHORTCUT_ARM_MS + 80;
/** After this long a key that comes again was let go in between. */
const LET_GO_MS = 1_100;

const NOTHING: RewindFiles = { back: [], gone: [], stays: [] };
const point = (turn: number, text: string, files: readonly string[] = []): RewindPoint => ({
  turn,
  text,
  files,
});
const POINTS = [
  point(3, "and the docs"),
  point(2, "fix the login page", ["login.js", "new.js"]),
  point(1, "what is this?"),
];
const FILES: RewindFiles = {
  back: ["login.js"],
  gone: ["new.js"],
  stays: [
    "cart.js stays as it is: you or a command changed it since.",
    "What npm install did is not taken back.",
  ],
};

async function open(points = POINTS, { rows = 40, columns = 120, wait = READABLE_MS } = {}) {
  const onChoose = vi.fn();
  const onRestorePrompt = vi.fn();
  const onCancel = vi.fn();
  const screen = render(
    <RewindList
      theme={defaultTuiTheme}
      points={points}
      filesOf={({ turn }) => (turn === 3 ? NOTHING : FILES)}
      columns={columns}
      rows={rows}
      onChoose={onChoose}
      onRestorePrompt={onRestorePrompt}
      onCancel={onCancel}
    />,
  );
  await pause(wait);
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      screen.stdin.write(key);
      await pause(key === ENTER ? READABLE_MS : 30);
    }
  };
  const lines = () => rowsInFrame(screen.lastFrame());
  return {
    screen,
    onChoose,
    onRestorePrompt,
    onCancel,
    press,
    lines,
    marked: () => lines().filter((line) => line.includes("❯")),
  };
}

describe("the list behind /rewind", () => {
  it("shows the messages, the newest first, with the files that each one changed", async () => {
    const { lines } = await open();
    expect(lines()).toEqual([
      "",
      "Go back to before which message?",
      "❯ and the docs",
      "fix the login page  changed login.js, new.js",
      "what is this?",
      "Up and Down choose · Enter chooses · Esc back",
    ]);
  });

  it("asks what goes back, says what stays, and gives both to the chat", async () => {
    const { onChoose, onRestorePrompt, press, lines } = await open();
    await press(DOWN, ENTER);
    expect(lines()).toEqual([
      "",
      'Go back to before "fix the login page"?',
      "cart.js stays as it is: you or a command changed it since.",
      "What npm install did is not taken back.",
      "❯ Revert chat & restore files     login.js as it was, new.js goes away",
      "Revert chat, keep file changes  the files stay as they are",
      "Not now",
      "Up and Down choose · Enter chooses · Esc back",
    ]);
    expect(onChoose).not.toHaveBeenCalled();
    await pause(LET_GO_MS);
    await press(ENTER);
    expect(onChoose.mock.calls).toEqual([[POINTS[1], FILES]]);
    expect(onRestorePrompt.mock.calls).toEqual([["fix the login page", POINTS[1]]]);
  });

  it("takes only the chat back (keep file changes) and restores prompt, or cancels without restoring", async () => {
    const chat = await open();
    await chat.press(DOWN, ENTER, DOWN, ENTER);
    expect(chat.onChoose.mock.calls).toEqual([[POINTS[1], undefined]]);
    expect(chat.onRestorePrompt.mock.calls).toEqual([["fix the login page", POINTS[1]]]);
    const none = await open();
    await none.press(DOWN, ENTER, DOWN, DOWN, DOWN, ENTER);
    expect(none.onChoose).not.toHaveBeenCalled();
    expect(none.onRestorePrompt).not.toHaveBeenCalled();
    expect(none.onCancel).toHaveBeenCalledTimes(1);
  });

  it("does not offer the files when none can go back", async () => {
    const { press, lines } = await open();
    await press(ENTER);
    expect(lines().join("\n")).not.toContain("Revert chat & restore files");
    expect(lines()).toContain("❯ Revert chat, keep file changes  the files stay as they are");
  });

  it("goes back one step with each Esc", async () => {
    const { onCancel, press, marked } = await open();
    await press(DOWN, ENTER, ESC);
    await pause(80);
    expect(marked()).toEqual(["❯ fix the login page  changed login.js, new.js"]);
    expect(onCancel).not.toHaveBeenCalled();
    await press(ESC);
    await pause(80);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("does not take the Enter that sent /rewind, nor a doubled or a held one, for an answer", async () => {
    const early = await open(POINTS, { wait: 20 });
    early.screen.stdin.write(ENTER);
    await pause(60);
    expect(early.lines()[1]).toBe("Go back to before which message?");
    // The first of two opens the question, the second answers nothing, however long the key is held.
    const { onChoose, press, lines, screen } = await open();
    await press(DOWN);
    screen.stdin.write("\r\r");
    for (let at = 0; at < 12; at += 1) {
      await pause(60);
      screen.stdin.write(ENTER);
    }
    expect(lines()[1]).toBe('Go back to before "fix the login page"?');
    expect(onChoose).not.toHaveBeenCalled();
    expect(lines().at(-1)).toBe("That was too early: press Enter again · Esc back");
    await pause(LET_GO_MS);
    await press(ENTER);
    expect(onChoose).toHaveBeenCalledTimes(1);
  });

  it("types nothing into the list", async () => {
    const { onChoose, onCancel, press, marked } = await open();
    await press("2", "hello\r");
    expect(marked()).toEqual(["❯ and the docs"]);
    expect(onChoose).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("keeps the mark in view in a small window, and each message on its row", async () => {
    const many = Array.from({ length: 40 }, (_, index) =>
      point(40 - index, `message number ${40 - index} ${"and some more words ".repeat(12)}`, [
        "a.js",
        "b.js",
        "c.js",
        "d.js",
      ]),
    );
    const { press, lines, marked, screen } = await open(many, { rows: 24, columns: 80 });
    // With the empty rows, which `lines` leaves out.
    const height = (): number => (screen.lastFrame() ?? "").split("\n").length;
    expect(height()).toBeLessThanOrEqual(24 - 5);
    for (let at = 0; at < 25; at += 1) await press(DOWN);
    expect(marked()[0]).toContain("message number 15 ");
    expect(lines().every((line) => line.length <= 80)).toBe(true);
    expect(height()).toBeLessThanOrEqual(24 - 5);
  });
});
