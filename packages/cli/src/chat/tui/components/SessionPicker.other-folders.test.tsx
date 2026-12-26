// The list of chats in a folder without any, and the question before a chat of another folder is opened.
import { homedir } from "node:os";
import path from "node:path";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { OtherFolderChat } from "../../session-controls.js";
import type { ChatSessionSummary } from "../../session-controls.js";
import { CONSENT_SHORTCUT_ARM_MS } from "../consent-gesture.js";
import { defaultTuiTheme } from "../theme.js";
import { SessionPicker, type SessionPickerProps } from "./SessionPicker.js";

const DOWN = "\u001b[B";
const UP = "\u001b[A";
const ENTER = "\r";
const ESC = "\u001b";
const NOW = Date.parse("2026-12-26T12:00:00Z");
/** The question has stood long enough, and a key that comes again was let go in between. */
const READABLE_MS = Math.max(CONSENT_SHORTCUT_ARM_MS, 1_100) + 80;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const other = (name: string, firstMessage: string, at: string): OtherFolderChat => ({
  id: `chat-${name}`,
  turns: 2,
  createdAt: at,
  current: false,
  firstMessage,
  folder: path.join(homedir(), "work", name),
  folderName: name,
});
const SHOP = other("shop", "fix the login page", "2026-12-26T10:00:00Z");
const BLOG = other("blog", "write the first post", "2026-12-24T12:00:00Z");
const OWN: readonly ChatSessionSummary[] = [
  {
    id: "chat-mine",
    turns: 1,
    createdAt: "2026-12-26T11:00:00Z",
    current: false,
    firstMessage: "my own chat",
  },
  {
    id: "chat-now",
    turns: 3,
    createdAt: "2026-12-26T11:30:00Z",
    current: true,
    firstMessage: "the open one",
  },
];

function open(more: Partial<SessionPickerProps> = {}, isRemote = false) {
  const [onResume, onOpenElsewhere, onCancel] = [vi.fn(), vi.fn(), vi.fn()];
  const screen = render(
    <SessionPicker
      theme={defaultTuiTheme}
      sessions={[]}
      elsewhere={[SHOP, BLOG]}
      folder="new"
      now={NOW}
      columns={100}
      onResume={onResume}
      {...(isRemote ? {} : { onOpenElsewhere })}
      onCancel={onCancel}
      {...more}
    />,
  );
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      screen.stdin.write(key);
      await pause(key === ESC ? 80 : 30);
    }
  };
  const lines = () => (screen.lastFrame() ?? "").split("\n").map((line) => line.trimEnd());
  return { screen, onResume, onOpenElsewhere, onCancel, press, lines };
}

describe("the chats of other folders in the list", () => {
  it("shows them at once in a folder without chats, each with its folder", () => {
    expect(open().lines()).toEqual([
      "",
      "  Chats in other folders",
      "  No chats in new yet. These are from your other folders.",
      "",
      "  ❯ fix the login page    shop · 2h ago · 2 messages",
      "    write the first post  blog · 2d ago · 2 messages",
      "",
      "  Enter chooses · Esc back",
    ]);
  });

  it("asks before it opens one, and says in which folder Omega then works", async () => {
    const { onOpenElsewhere, onCancel, press, lines } = open({ running: 2 });
    await press(DOWN, ENTER);
    expect(lines()).toEqual([
      "",
      '  Open "write the first post"?',
      "  Omega then works in ~/work/blog, no longer in new.",
      "  The 2 things that still run here end.",
      "",
      "  ❯ Yes",
      "    Not now",
      "",
      "  Enter chooses · Esc back",
    ]);
    expect(onOpenElsewhere).not.toHaveBeenCalled();
    await press(ESC);
    expect(lines()[5]).toContain("❯ write the first post");
    expect(onCancel).not.toHaveBeenCalled();
    await press(ENTER, DOWN);
    await pause(READABLE_MS);
    await press(ENTER);
    expect(lines()[1]).toBe("  Chats in other folders"); // "Not now" is the list again
    await press(ENTER);
    await pause(READABLE_MS);
    await press(ENTER);
    expect(onOpenElsewhere.mock.calls).toEqual([[BLOG]]);
  });

  it("takes no doubled or held Enter for a yes", async () => {
    const { screen, onOpenElsewhere, lines } = open();
    screen.stdin.write("\r\r");
    for (let at = 0; at < 14; at += 1) {
      await pause(60);
      screen.stdin.write(ENTER);
    }
    await pause(30);
    expect(onOpenElsewhere).not.toHaveBeenCalled();
    expect(lines().at(-1)).toBe("  That was too early: press Enter again · Esc back");
  });

  it("stands behind the last line where the folder has chats, and Esc goes back to them", async () => {
    const { onResume, onCancel, press, lines } = open({ sessions: OWN });
    expect(lines()).toEqual([
      "",
      "  Open a saved chat",
      "",
      "  ❯ my own chat   1h ago · 1 message",
      "    the open one  this chat · 3 messages",
      "    Chats in other folders",
      "",
      "  Enter chooses · Esc back",
    ]);
    await press(DOWN, DOWN, ENTER);
    expect(lines().slice(1, 5)).toEqual([
      "  Chats in other folders",
      "",
      "  ❯ fix the login page    shop · 2h ago · 2 messages",
      "    write the first post  blog · 2d ago · 2 messages",
    ]);
    await press(ESC);
    expect(lines()[1]).toBe("  Open a saved chat");
    expect(onCancel).not.toHaveBeenCalled();
    await press(ENTER);
    expect(onResume.mock.calls).toEqual([["chat-mine"]]);
  });

  it("finds one by the name of its folder", async () => {
    const { onOpenElsewhere, press, lines } = open();
    await press("blog");
    expect(lines().slice(1, 5)).toEqual([
      "  Chats in other folders",
      "  Search: blog · 1 found",
      "",
      "  ❯ write the first post  blog · 2d ago · 2 messages",
    ]);
    await press(ENTER, "y", "1");
    expect(onOpenElsewhere).not.toHaveBeenCalled(); // neither a letter nor a digit is a yes
  });

  it("says what a search finds in the other folders when it finds nothing here, and takes the search along", async () => {
    const { onOpenElsewhere, press, lines } = open({ sessions: OWN });
    await press("blog");
    expect(lines().slice(1, 6)).toEqual([
      "  Open a saved chat",
      "  Search: blog · 0 found",
      "",
      "  Nothing found here.",
      "  ❯ Chats in other folders  1 found",
    ]);
    await press(ENTER);
    expect(lines().slice(1, 5)).toEqual([
      "  Chats in other folders",
      "  Search: blog · 1 found",
      "",
      "  ❯ write the first post  blog · 2d ago · 2 messages",
    ]);
    expect(onOpenElsewhere).not.toHaveBeenCalled();
    await press(ESC);
    expect(lines()).toContain("  ❯ my own chat   1h ago · 1 message");
    await press("nowhere");
    expect(lines()).toContain("  Nothing found.");
  });

  it("keeps the mark in view in a small window, and every row on one line", async () => {
    const many = Array.from({ length: 30 }, (_, index) =>
      other(
        `folder-${index + 1}`,
        `message ${index + 1} ${"with many more words ".repeat(8)}`,
        "2026-12-26T10:00:00Z",
      ),
    );
    const { press, lines } = open({ elsewhere: many, columns: 80, rows: 24 });
    expect(lines()[2]).toBe("  No chats in new yet. These are from your other folders.");
    for (let at = 0; at < 22; at += 1) await press(DOWN);
    await press(UP);
    expect(lines().filter((line) => line.includes("❯"))[0]).toContain("❯ message 22 ");
    expect(lines().length).toBeLessThanOrEqual(24 - 5);
    for (const line of lines()) expect(Array.from(line).length).toBeLessThanOrEqual(80);
  });

  it("knows nothing of other folders where the chat runs on another machine", () => {
    const { lines } = open({}, true);
    expect(lines()).toContain("  There are no saved chats yet.");
  });
});
