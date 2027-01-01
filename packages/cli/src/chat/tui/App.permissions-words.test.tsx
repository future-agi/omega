/** A message that is written while the page about permissions is open goes into the message box. No letter of it changes the level. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "stub-model",
  branch: "main",
  mode: "default",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};
const [DOWN, ENTER, ESC] = ["\u001b[B", "\r", "\u001b"];
const LEVELS = "What may Omega do without asking?";
const SURE = "Turn it on?";

async function open(command = "/permissions") {
  const levels: string[] = [];
  const sent: string[] = [];
  const { lastFrame, stdin } = render(
    <ChatApp
      controller={{
        ...createMockTuiController({ schedule: () => {} }),
        permissionMode: () => "default",
        cyclePermissionMode: () => "auto-edit",
        setPermissionMode: (level) => void levels.push(level),
        dispatchSlash: (line) => void levels.push(line),
        submit: (text) => void sent.push(text),
      }}
      initialStatus={STATUS}
      columns={100}
      rows={40}
    />,
  );
  const screen = (): string => lastFrame() ?? "";
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  };
  await vi.waitFor(() => expect(screen()).toContain("Ask anything"));
  await press(...command, ENTER);
  await vi.waitFor(() => expect(screen()).toContain(LEVELS));
  return { levels, sent, screen, press };
}

describe("words that are typed at the page about permissions", () => {
  // A j moves the mark in a list, and Enter takes the marked line: so the words must hold one.
  it.each([
    ["the levels", "adjust the sum", []],
    ["the levels, digits first", "2 files are missing", []],
    ["the levels, k and j first", "just keep the old one", []],
    ["the question before full access", "just do it please", [DOWN, DOWN, DOWN, ENTER]],
  ])("%s: they are the message, and no level changes", async (_, words, before) => {
    const { levels, sent, screen, press } = await open();
    await press(...before);
    if (before.length > 0) await vi.waitFor(() => expect(screen()).toContain(SURE));
    await press(...words);
    expect(levels).toEqual([]);
    await vi.waitFor(() => expect(screen()).toContain(words));
    expect(screen()).not.toContain(LEVELS);
    expect(screen()).not.toContain(SURE);
    await press(ENTER);
    await vi.waitFor(() => expect(sent).toEqual([words]));
    expect(levels).toEqual([]);
  });

  it("a whole line in one read with its Enter, and pasted lines, change nothing either", async () => {
    const { levels, sent, screen, press } = await open("/mode");
    await press("just a line\r");
    await vi.waitFor(() => expect(screen()).toContain("just a line"));
    expect([levels, sent]).toEqual([[], []]);
    await press("\u0015", ..."/permissions", ENTER);
    await vi.waitFor(() => expect(screen()).toContain(LEVELS));
    await press("\u001b[200~jjj\rkk\u001b[201~");
    await vi.waitFor(() => expect(screen()).not.toContain(LEVELS));
    await press(ENTER);
    await vi.waitFor(() => expect(sent).toEqual(["jjj\nkk"]));
    expect(levels).toEqual([]);
  });

  // One read of the terminal: a paste without marks, or a program that types. The mark stands on a line that changes something.
  it.each([
    ["fix the sum\n", "fix the sum"],
    ["fix the sum\r\n", "fix the sum"],
    ["name\tvalue", "name value"],
    ["name\tvalue\r", "name value"],
    ["\tjust do it\n", "just do it"],
    ["just\ndo it\n", "just\ndo it"],
  ])("%j in one read is the message, also with the mark on a yes", async (piece, words) => {
    for (const before of [[DOWN], [DOWN, DOWN, DOWN, ENTER, DOWN]]) {
      const { levels, sent, screen, press } = await open();
      await press(...before);
      if (before.length > 1) await vi.waitFor(() => expect(screen()).toMatch(/❯ Yes, turn it on/u));
      await press(piece);
      await vi.waitFor(() => expect(screen()).not.toContain(before.length > 1 ? SURE : LEVELS));
      expect(levels).toEqual([]);
      await press(ENTER);
      await vi.waitFor(() => expect(sent.map((text) => text.trim())).toEqual([words]));
      expect(levels).toEqual([]);
      cleanup();
    }
  });

  it("an Enter behind something that is no text and no key chooses nothing, until an arrow is pressed", async () => {
    const { levels, screen, press } = await open();
    await press(DOWN, "\t\t\n", ENTER, ENTER);
    expect(levels).toEqual([]);
    expect(screen()).toContain(LEVELS);
    await press("\u001b[A", DOWN, ENTER);
    await vi.waitFor(() => expect(levels).toEqual(["auto-edit"]));
  });

  it("arrows, Enter and Esc still choose a level or leave it", async () => {
    const { levels, screen, press } = await open();
    await press(DOWN, ENTER);
    await vi.waitFor(() => expect(levels).toEqual(["auto-edit"]));
    await press(..."/permissions", ENTER);
    await vi.waitFor(() => expect(screen()).toContain(LEVELS));
    await press(ESC);
    await vi.waitFor(() => expect(screen()).not.toContain(LEVELS));
    expect(levels).toHaveLength(1);
  });
});
