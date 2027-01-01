import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { allSlashCommandEntries } from "./slash.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiStatus } from "./types.js";

/** Tests must never read the developer's real home (saved logins reorder the auth menu). */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => cleanup());

const STATUS = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  busy: false,
  statusLabel: "ready",
} as TuiStatus;

describe("the command palette, with keys that arrive in one read", () => {
  async function openPalette() {
    await allSlashCommandEntries();
    const controller = createMockTuiController({
      schedule: (fn) => {
        fn();
      },
    });
    const view = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("Ask anything"));
    view.stdin.write("\x10"); // Ctrl-P
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toMatch(/Commands +1 to \d+ of \d+/u));
    return view;
  }

  it.each([
    ["typed text", "review\r"],
    ["corrected text", "reviex\x7fw\r"],
    ["pasted text", "\x1b[200~review\x1b[201~\r"],
    ["text and arrows", "review\x1b[B\x1b[A\r"],
  ])("%s and Enter choose the command they select", async (_name, keys) => {
    const { stdin, lastFrame } = await openPalette();
    stdin.write(keys);
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toMatch(/❯ \/review |^[ │]*\/review/mu); // still marked in the list, or in the box already
      expect(frame).not.toContain("Search: ");
    });
  });

  // A terminal without bracketed paste hands pasted lines over like this. Enter with more text after it is no Enter.
  it.each([
    ["clear\rmore text\r", " clear more text"],
    ["\rhello\rworld\r", " hello world"],
    ["review\rmore words\r", " review more words"],
  ])("pasted lines (%j) are a search and run no command", async (keys, search) => {
    const { stdin, lastFrame } = await openPalette();
    stdin.write(keys);
    await vi.waitFor(() => expect((lastFrame() ?? "").replace(/ +/gu, " ")).toContain(search));
    stdin.write("\r"); // still the paste: its last line break can come in a read of its own
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((lastFrame() ?? "").replace(/ +/gu, " ")).toContain(search);
  });

  it.each([["\x03\r"], ["\x03 now\r"]])(
    "Ctrl-C closes the palette, and an Enter behind it runs no command: %j",
    async (keys) => {
      const { stdin, lastFrame } = await openPalette();
      stdin.write("clear");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ /clear"));
      stdin.write(keys);
      await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("Enter chooses"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(lastFrame() ?? "").not.toMatch(/clear/iu);
    },
  );

  it("Enter does nothing when the typed text matches no command", async () => {
    const { stdin, lastFrame } = await openPalette();
    stdin.write("zzqqzz\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain('Nothing found for "zzqqzz".'));
    expect(lastFrame() ?? "").toContain("Search: zzqqzz▏");
  });
});
