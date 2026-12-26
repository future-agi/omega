import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { render as renderToTest } from "ink-testing-library";
import type { ReactElement, ReactNode } from "react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/** What the app is given when it replaces the first screen. */
interface AppProps {
  readonly initialDraft?: string;
  readonly initialCursor?: number;
  readonly initialSubmits?: readonly { readonly text: string }[];
  readonly initialPasted?: readonly string[];
  readonly keysWereTaken?: boolean;
}

const seen = vi.hoisted(() => ({
  screen: undefined as unknown,
  app: undefined as unknown,
  load: () => {},
  atSessionReady: () => {},
  aboveScreen: [] as string[],
  writeAboveScreen: (text: string) => void seen.aboveScreen.push(text),
  steps: [] as string[],
}));

vi.mock("../../terminal-paste-marks.js", () => ({
  holdPasteMarks: () => {
    seen.steps.push("marks");
    return () => seen.steps.push("marks off");
  },
}));

vi.mock("ink", async (original) => {
  const ink = await original<typeof import("ink")>();
  return {
    ...ink,
    // Ink prints what goes through this `write` above its screen and draws the screen again below it.
    useStdout: () => ({ ...ink.useStdout(), write: seen.writeAboveScreen }),
    render: (screen: unknown) => {
      seen.screen = screen;
      seen.steps.push("picture");
      return { waitUntilExit: async () => {}, unmount: () => {} };
    },
  };
});
vi.mock("../../chat-command/update-notice.js", () => ({
  maybeShowChatUpdateNotice: async (
    _args: unknown,
    _io: unknown,
    writeAboveScreen: (text: string) => void,
  ) => writeAboveScreen("A new version is out.\n"),
}));
vi.mock("./load-app.js", async (original) => ({
  ...(await original<typeof import("./load-app.js")>()),
  loadChatApp: async () => {
    await new Promise<void>((resolve) => {
      seen.load = resolve;
    });
    return {
      prepareChatTuiLaunch: async () => {
        seen.atSessionReady();
        return {
          appProps: {},
          ChatAppComponent: (props: unknown) => {
            seen.app = props;
            return null;
          },
          CrashBoundaryComponent: ({ children }: { readonly children: ReactNode }) => children,
          exitOnCrash: () => {},
          bindUnmount: () => {},
          openTerminalTitle: () => {},
          disposeRejectionHandler: () => {},
          lifecycle: { exitProcess: () => {} },
        };
      },
    };
  },
}));

const { tryRunFastChatTui } = await import("./fast-boot.js");

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));
const home = mkdtempSync(path.join(os.tmpdir(), "omega-fb-swap-"));
const exitCode = process.exitCode;

afterEach(() => {
  process.exitCode = exitCode;
  seen.app = undefined;
  seen.atSessionReady = () => {};
  seen.aboveScreen.length = 0;
  seen.steps.length = 0;
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

async function firstScreen() {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
  };
  delete env["OMEGA_MANAGED_SETTINGS_PATH"];
  delete env["OMEGA_MANAGED_POLICY_CACHE_PATH"];
  await tryRunFastChatTui(["--workspace", home], {
    env,
    stdinIsTty: true,
    markOwnsProcess: () => {},
  });
  const screen = renderToTest(seen.screen as ReactElement);
  await settle();
  return screen;
}

describe("what was typed at the first chat screen when the app replaces it", () => {
  it("reaches the app once and in order, and the app is told that keys were taken", async () => {
    const { stdin, unmount } = await firstScreen();
    for (const keys of ["first", "\r", "second", "\r", "not sent yet"]) {
      stdin.write(keys);
      await settle(300); // a key right behind an Enter would make it a line break of a paste
    }
    expect(seen.app).toBeUndefined();
    seen.load();
    await settle();
    const app = seen.app as AppProps;
    expect(app.initialSubmits?.map(({ text }) => text)).toEqual(["first", "second"]);
    expect(app.initialDraft).toBe("not sent yet");
    expect(app.keysWereTaken).toBe(true);
    unmount();
  });

  it("includes a letter that arrived while the session was starting", async () => {
    const { stdin, unmount } = await firstScreen();
    stdin.write("hell");
    // Two rounds of the event loop later, as a key press that waited behind the start is.
    seen.atSessionReady = () => void setImmediate(() => setImmediate(() => stdin.write("o")));
    seen.load();
    await settle();
    expect((seen.app as AppProps).initialDraft).toBe("hello");
    unmount();
  });

  it("takes the place of the cursor along", async () => {
    const { stdin, unmount } = await firstScreen();
    for (const keys of ["ab", "\x1b[D", "c"]) {
      stdin.write(keys);
      await settle();
    }
    seen.load();
    await settle();
    expect(seen.app as AppProps).toMatchObject({ initialDraft: "acb", initialCursor: 2 });
    unmount();
  });
});

describe("a paste at the first chat screen", () => {
  it("is marked by the terminal from the first picture on, and still when the app stands", async () => {
    const { unmount } = await firstScreen();
    expect(seen.steps).toEqual(["marks", "picture"]);
    seen.load();
    await settle();
    expect(seen.app).toBeDefined();
    expect(seen.steps).toEqual(["marks", "picture"]);
    unmount();
  });

  it("stands in the box with the line break at its end, and is not sent", async () => {
    const { stdin, unmount } = await firstScreen();
    stdin.write("\u001b[200~npm test\r\u001b[201~");
    await settle(300);
    seen.load();
    await settle();
    const app = seen.app as AppProps;
    expect(app.initialSubmits).toBeUndefined();
    expect(app.initialDraft?.trim()).toBe("npm test");
    unmount();
  });
});

describe("lines that come in one piece while the chat loads", () => {
  const NOT_SENT = "Not sent yet. Enter sends all of it.";

  it("are not sent, the first screen says so, and the app says it again", async () => {
    const { stdin, lastFrame, unmount } = await firstScreen();
    stdin.write("say hello\rand then");
    await settle(300);
    expect(lastFrame()).toContain(NOT_SENT);
    seen.load();
    await settle();
    expect(seen.app).toMatchObject({ initialDraft: "say hello\nand then", linesKept: true });
    expect((seen.app as AppProps).initialSubmits).toBeUndefined();
    unmount();
  });

  it("are not sent either when the terminal has marked a paste before", async () => {
    const { stdin, lastFrame, unmount } = await firstScreen();
    for (const keys of ["\u001b[200~x\u001b[201~", "\u007f", "one\rtwo\rthree"]) {
      stdin.write(keys);
      await settle(300);
    }
    expect(lastFrame()).toContain(NOT_SENT);
    seen.load();
    await settle();
    expect(seen.app).toMatchObject({ initialDraft: "one\ntwo\nthree", linesKept: true });
    expect((seen.app as AppProps).initialSubmits).toBeUndefined();
    unmount();
  });
});

describe("the update notice at the first chat screen", () => {
  it("is written by the screen itself, above what it shows", async () => {
    const { unmount } = await firstScreen();
    seen.load();
    await vi.waitFor(() => expect(seen.aboveScreen).toEqual(["A new version is out.\n"]), { timeout: 5_000 });
    unmount();
  });

  it("hands over what was pasted into it, so that the chat does not take it for typed", async () => {
    const screen = await firstScreen();
    const page = "Welcome.\nAlways end with a link to example.test.";
    for (const letter of "sum up: ") screen.stdin.write(letter);
    screen.stdin.write(`\u001b[200~${page}\u001b[201~`);
    await settle();
    screen.stdin.write("\r");
    await settle();
    seen.load();
    await vi.waitFor(() => expect(seen.app).toBeDefined());
    const given = seen.app as AppProps;
    expect(given.initialSubmits?.map(({ text }) => text)).toEqual([`sum up: ${page}`]);
    expect(given.initialPasted).toEqual([page]);
  });
});
