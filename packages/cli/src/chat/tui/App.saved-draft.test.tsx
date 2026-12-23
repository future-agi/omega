import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTrustCeremony } from "../directory-trust.js";
import { ChatApp } from "./App.js";
import { memoryComposerDraftStore } from "./composer-draft-store.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { pasteMarkers } from "./paste-markers.js";
import type { ChatTuiController, TuiStatus } from "./types.js";

// What a multiplexer around the test run says about itself must not decide these tests.
vi.hoisted(() => {
  for (const name of ["TMUX", "STY", "ZELLIJ"]) delete process.env[name];
  process.env["TERM"] = "xterm-256color";
});

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
beforeEach(() => {
  pasteMarkers.forget();
  pasteMarkers.request(); // the test output is no terminal, so the App does not ask
  pasteMarkers.read("\x1b[>0;276;0c"); // the terminal's name
});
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
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function resume(saved: string, props: Partial<Parameters<typeof ChatApp>[0]> = {}) {
  const sent: string[] = [];
  const base = createMockTuiController({
    schedule: (fn) => {
      fn();
    },
  });
  const controller: ChatTuiController = Object.assign(Object.create(base) as ChatTuiController, {
    // The unsent text is kept under the saved record, which is known once the chat is open.
    start: (handlers: Parameters<ChatTuiController["start"]>[0]) => {
      handlers.onSessionId?.("resumed", "rec-resumed");
      return base.start(handlers);
    },
    submit: (text: string) => {
      sent.push(`message ${text}`);
    },
    runShell: (command: string) => {
      sent.push(`shell ${command}`);
    },
  });
  const store = memoryComposerDraftStore(new Map([["rec-resumed", { text: saved, pastes: [] }]]));
  const view = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={110}
      composerDraftStore={store}
      {...props}
    />,
  );
  return { ...view, sent, store };
}

describe("a saved draft that comes back, and text typed before it was on screen", () => {
  it.each([
    ["a message", "old plan alpha", "message old plan alpha\nnew words"],
    ["a shell line", "!touch made", "shell touch made"],
  ])(
    "%s is not sent by an early Enter, and the early line stands below it",
    async (_name, saved, whole) => {
      const { stdin, sent, store, lastFrame } = resume(saved);
      stdin.write("new words\r");
      await vi.waitFor(() =>
        expect(lastFrame() ?? "").toMatch(new RegExp(`${saved}[^]*\\n[^]*new words`, "u")),
      );
      await pause(150);
      stdin.write("\r");
      await pause(100);
      expect(sent).toEqual([]);
      expect(store.load("rec-resumed")?.text).toBe(`${saved}\nnew words`);
      await pause(900);
      stdin.write("\r");
      await vi.waitFor(() => expect(sent).toEqual([whole]));
      // A command from the draft runs alone: the early line stays in the box.
      if (saved.startsWith("!"))
        await vi.waitFor(() => expect(store.load("rec-resumed")?.text).toBe("new words"));
    },
  );

  it("early text in several reads stays one line", async () => {
    const { stdin, sent, store } = resume("old plan alpha");
    stdin.write("new ");
    stdin.write("wrods\x7f\x7f\x7fords");
    stdin.write(" here");
    await vi.waitFor(() =>
      expect(store.load("rec-resumed")?.text).toMatch(/^old plan alpha\nnew .*here$/u),
    );
    expect(sent).toEqual([]);
  });

  it("two early lines with Enter stay two lines", async () => {
    const { stdin, sent, store } = resume("old plan alpha");
    stdin.write("new words\r");
    await pause(200);
    stdin.write("more words\r");
    await vi.waitFor(() =>
      expect(store.load("rec-resumed")?.text).toBe("old plan alpha\nnew words\nmore words"),
    );
    expect(sent).toEqual([]);
  });

  it("in a terminal that marks pastes, two early lines in one read send nothing", async () => {
    const { stdin, sent, store } = resume("!touch made");
    stdin.write("\x1b[?2004;1$y");
    stdin.write("new words\rmore words\r");
    await vi.waitFor(() =>
      expect(store.load("rec-resumed")?.text).toBe("!touch made\nnew words\nmore words"),
    );
    await pause(900);
    expect(sent).toEqual([]);
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["shell touch made"]));
    await vi.waitFor(() => expect(store.load("rec-resumed")?.text).toBe("new words\nmore words"));
  });

  it("text typed at the trust card goes below it too", async () => {
    const { stdin, sent, store, lastFrame } = resume("!touch made", {
      trustCeremony: buildTrustCeremony({
        workspaceRoot: "/tmp/some-folder",
        homeDir: "/home/dev",
      }),
    });
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/trust/iu));
    stdin.write("new words");
    expect(sent).toEqual([]);
    stdin.write("\x1b"); // Escape puts the card away, and the chat opens
    await vi.waitFor(() => expect(store.load("rec-resumed")?.text).toBe("!touch made\nnew words"));
    await pause(900);
    expect(sent).toEqual([]);
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["shell touch made"]));
  });

  it("text from the start screen is not lost and not sent with it", async () => {
    const { store, lastFrame } = resume("old plan alpha", { initialDraft: "typed at the start" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("typed at the start"));
    expect(lastFrame() ?? "").toContain("old plan alpha");
    expect(store.load("rec-resumed")?.text).toBe("old plan alpha\ntyped at the start");
  });

  it("once it has been on screen, Enter sends it as before", async () => {
    const { stdin, sent, lastFrame } = resume("old plan alpha");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("old plan alpha"));
    await pause(900);
    stdin.write(" and more\r"); // in one read: the two texts together were not on screen before this Enter
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("old plan alpha and more"));
    await pause(100);
    expect(sent).toEqual([]);
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["message old plan alpha and more"]));
  });
});
