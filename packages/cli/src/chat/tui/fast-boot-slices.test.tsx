/** The chat is drawn for the first time in slices, behind the first screen. What is typed between two of them is in the chat's box. */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { render as renderToTest } from "ink-testing-library";
import type { ReactElement, ReactNode } from "react";
import { afterAll, afterEach, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({
  screen: undefined as unknown,
  load: () => {},
  /** The drafts of each drawing that was begun, and of the one that stands. */
  begun: [] as (string | undefined)[],
  stands: undefined as string | undefined,
  inPiece: (_piece: number) => {},
}));

vi.mock("ink", async (original) => ({
  ...(await original<typeof import("ink")>()),
  render: (screen: unknown) => {
    seen.screen = screen;
    return { waitUntilExit: async () => {}, unmount: () => {} };
  },
}));
vi.mock("../../chat-command/update-notice.js", () => ({
  maybeShowChatUpdateNotice: async () => {},
}));
vi.mock("./load-app.js", async (original) => {
  const { createElement, useEffect } = await import("react");
  const PIECES = 6;
  const Piece = ({ number }: { readonly number: number }): null => {
    // Longer than the slice that React takes, on every machine.
    for (const until = performance.now() + 8; performance.now() < until; );
    seen.inPiece(number);
    return null;
  };
  const App = ({ initialDraft }: { readonly initialDraft?: string }): ReactElement[] => {
    seen.begun.push(initialDraft);
    useEffect(() => {
      seen.stands = initialDraft ?? "";
    }, []);
    return Array.from({ length: PIECES }, (_, number) =>
      createElement(Piece, { key: number, number }),
    );
  };
  return {
    ...(await original<typeof import("./load-app.js")>()),
    loadChatApp: async () => {
      await new Promise<void>((resolve) => {
        seen.load = resolve;
      });
      return {
        prepareChatTuiLaunch: async () => ({
          appProps: {},
          ChatAppComponent: App,
          CrashBoundaryComponent: ({ children }: { readonly children: ReactNode }) => children,
          exitOnCrash: () => {},
          bindUnmount: () => {},
          openTerminalTitle: () => {},
          disposeRejectionHandler: () => {},
          lifecycle: { exitProcess: () => {} },
        }),
      };
    },
  };
});

const { tryRunFastChatTui } = await import("./fast-boot.js");
const home = mkdtempSync(path.join(os.tmpdir(), "omega-fb-slices-"));
const exitCode = process.exitCode;
afterEach(() => {
  process.exitCode = exitCode;
  seen.begun.length = 0;
  seen.stands = undefined;
  seen.inPiece = () => {};
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

async function firstScreen() {
  const env = { ...process.env, HOME: home, OMEGA_HOME: path.join(home, ".omega") };
  await tryRunFastChatTui(["--workspace", home], {
    env,
    stdinIsTty: true,
    markOwnsProcess: () => {},
  });
  const screen = renderToTest(seen.screen as ReactElement);
  await new Promise((resolve) => setTimeout(resolve, 50));
  return screen;
}

it("the event loop has a turn while the chat is drawn, and a letter typed there is in its box", async () => {
  const { stdin, unmount } = await firstScreen();
  stdin.write("a");
  let turns = 0;
  let typed = false;
  seen.inPiece = (piece) => {
    setImmediate(() => {
      if (seen.stands === undefined) turns += 1;
    });
    if (piece !== 2 || typed) return;
    typed = true;
    setImmediate(() => stdin.write("b"));
  };
  seen.load();
  await vi.waitFor(() => expect(seen.stands).toBeDefined());
  expect(turns).toBeGreaterThan(1);
  expect(seen.begun[0]).toBe("a");
  expect(seen.stands).toBe("ab");
  unmount();
});

it("letters that do not stop keep nobody waiting: the chat is drawn in one piece then, with all of them", async () => {
  const { stdin, unmount } = await firstScreen();
  let letters = "";
  seen.inPiece = (piece) => {
    if (piece !== 1) return;
    setImmediate(() => {
      if (seen.stands !== undefined) return;
      letters += "x";
      stdin.write("x");
    });
  };
  const began = performance.now();
  seen.load();
  await vi.waitFor(() => expect(seen.stands).toBeDefined(), { timeout: 4_000 });
  expect(performance.now() - began).toBeLessThan(4_000);
  expect(letters.length).toBeGreaterThan(1);
  // The last letter can come while the one piece is drawn: then the chat itself reads it.
  expect(letters.startsWith(seen.stands ?? "?")).toBe(true);
  expect(letters.length - (seen.stands ?? "").length).toBeLessThanOrEqual(1);
  unmount();
});
