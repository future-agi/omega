/** No page without a field keeps the words that a person types at it: they stand in the message box, and no letter chose anything. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
let home = "";
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-words-at-lists-"));
});
afterEach(() => {
  cleanup();
  rmSync(home, { recursive: true, force: true });
});

const STATUS: TuiStatus = {
  model: "gpt-5.6",
  effort: "medium",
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
const [ENTER, ESC] = ["\r", "\u001b"];

/** The command that opens the page, and words that only this page has. Not /auth: its list has a search, which takes the words. */
const PAGES = [
  ["/help", "Just type what you want."],
  ["/theme", "Select Syntax Theme"],
  ["/skin", "Look"],
  ["/indicator", "The sign while Omega works"],
  ["/manage", "What do you want to look at?"],
  ["/migrate", "to take over"],
  ["/subscribe", "Future AGI plans"],
  ["/rewind", "Go back to before which message?"],
  ["/ps", "Running work"],
] as const;

async function open(command: string, title: string) {
  const did: string[] = [];
  const sent: string[] = [];
  const { lastFrame, stdin } = render(
    <ChatApp
      controller={{
        ...createMockTuiController({ schedule: () => {} }),
        dispatchSlash: (line) => void did.push(line),
        submit: (text) => void sent.push(text),
        listProcesses: () => [
          { id: "bg-1", kind: "background-task", label: "the export", status: "running" },
        ],
        cancelBackgroundTask: (id: string) => void did.push(`stopped ${id}`),
        rewindPoints: () => [{ turn: 1, text: "an older one", files: [] }],
        rewindTo: async ({ text }) => {
          did.push(`rewind ${text}`);
          return { ok: true, text };
        },
      }}
      initialStatus={STATUS}
      columns={110}
      rows={40}
      env={{ HOME: home, OMEGA_HOME: path.join(home, ".omega") }}
    />,
  );
  const screen = (): string => lastFrame() ?? "";
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  };
  await vi.waitFor(() => expect(screen()).toContain("Ask anything"));
  await press(...command, ENTER);
  await vi.waitFor(() => expect(screen()).toContain(title), 5_000);
  did.length = 0; // the command itself
  return { did, sent, screen, press };
}

describe("words that are typed at a page without a field", () => {
  // With a j and a k, which move the mark in some lists, a digit, which takes a line, and letters that were keys once.
  it.each(PAGES)("%s: they are the message", async (command, title) => {
    const { did, sent, screen, press } = await open(command, title);
    const words = "just fix 2 docs quickly";
    await press(...words, ENTER);
    await vi.waitFor(() => expect(sent).toEqual([words]));
    expect(screen()).not.toContain(title);
    expect(did).toEqual([]);
  });

  it.each(PAGES)(
    "%s: pasted lines stay whole, and the wheel and Esc are no text",
    async (command, title) => {
      const { did, sent, screen, press } = await open(command, title);
      await press(`${ESC}[<65;10;12M`, `${ESC}[1;5P`);
      expect(screen()).toContain(title);
      await press(`${ESC}[200~just one\r2 lines${ESC}[201~`);
      await vi.waitFor(() => expect(screen()).not.toContain(title));
      await press(ENTER);
      await vi.waitFor(() => expect(sent).toEqual(["just one\n2 lines"]));
      expect(did).toEqual([]);
    },
  );
});
