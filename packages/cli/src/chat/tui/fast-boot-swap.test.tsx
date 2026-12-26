import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { render as renderToTest } from "ink-testing-library";
import type { ReactElement, ReactNode } from "react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/** What the app is given when it replaces the first screen. */
interface AppProps {
  readonly initialDraft?: string;
  readonly initialSubmits?: readonly { readonly text: string }[];
  readonly keysWereTaken?: boolean;
}

const seen = vi.hoisted(() => ({
  screen: undefined as unknown,
  app: undefined as unknown,
  load: undefined as (() => void) | undefined,
  atSessionReady: () => {},
  aboveScreen: [] as string[],
  writeAboveScreen: (text: string) => void seen.aboveScreen.push(text),
}));

vi.mock("ink", async (original) => {
  const ink = await original<typeof import("ink")>();
  return {
    ...ink,
    // Ink prints what goes through this `write` above its screen and draws the screen again below it.
    useStdout: () => ({ ...ink.useStdout(), write: seen.writeAboveScreen }),
    render: (screen: unknown) => {
      seen.screen = screen;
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
const { FORM_TEXT_WAITS, SECRET_TEXT_WAITS } = await import("./form-command.js");

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const home = mkdtempSync(path.join(os.tmpdir(), "omega-fb-swap-"));
const exitCode = process.exitCode;

afterEach(() => {
  process.exitCode = exitCode;
  seen.app = undefined;
  seen.load = undefined;
  seen.atSessionReady = () => {};
  seen.aboveScreen.length = 0;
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
  await vi.waitFor(() => expect(seen.load).toBeDefined()); // the screen is up and loads the app
  return screen;
}

describe("what was typed at the first chat screen when the app replaces it", () => {
  it("reaches the app once and in order, and the app is told that keys were taken", async () => {
    const { stdin, unmount } = await firstScreen();
    for (const keys of ["first", "\r", "second", "\r", "not sent yet"]) {
      stdin.write(keys);
      await pause(300); // a key right behind an Enter would make it a line break of a paste
    }
    expect(seen.app).toBeUndefined();
    seen.load?.();
    await vi.waitFor(() => expect(seen.app).toBeDefined());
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
    seen.load?.();
    await vi.waitFor(() => expect(seen.app).toBeDefined());
    expect((seen.app as AppProps).initialDraft).toBe("hello");
    unmount();
  });
});

it.each([
  ["/theme", FORM_TEXT_WAITS],
  ["/login", SECRET_TEXT_WAITS],
  ["/setup", SECRET_TEXT_WAITS],
  ["/connect openai", SECRET_TEXT_WAITS],
  ["/model groq", SECRET_TEXT_WAITS],
])("text behind %s at the first chat screen: a line says where it goes", async (command, line) => {
  const { stdin, frames, unmount } = await firstScreen();
  for (const read of [command, "\r", "do not"]) {
    stdin.write(read);
    await pause(300);
  }
  const shown = frames.at(-1)?.replace(/\s+/gu, " ");
  expect(shown).toContain(line);
  expect(shown).not.toContain("do not");
  unmount();
});

describe("a key typed at the first chat screen behind a command that can open a form", () => {
  // The first screen has no rules of @omega/core, and the second key is one that only those can see.
  const keys = ["sk-" + "live-abcdefghijklmnopqrst", "AKIA" + "ABCDEFGHIJKLMNOP"];
  it.each(
    keys.flatMap((key) => [
      { key, reads: ["/setup", "\r", key] },
      { key, reads: ["/setup", "\r", ...key] },
      { key, reads: [`/setup\r${key}`] },
    ]),
  )("is in no box, draft or file: $reads", async ({ key, reads }) => {
    const { stdin, frames, unmount } = await firstScreen();
    for (const read of reads) {
      stdin.write(read);
      await pause(read.length === 1 && read !== "\r" ? 10 : 300);
    }
    await pause(200);
    seen.load?.();
    await vi.waitFor(() => expect(seen.app).toBeDefined());
    expect(frames.join("\n")).not.toContain(key.slice(0, 8));
    expect((seen.app as AppProps).initialDraft ?? "").not.toContain(key.slice(0, 4));
    const files = readdirSync(home, { recursive: true, withFileTypes: true }).filter((entry) =>
      entry.isFile(),
    );
    for (const file of files) {
      expect(readFileSync(path.join(file.parentPath, file.name), "utf8")).not.toContain(
        key.slice(0, 8),
      );
    }
    unmount();
  });
});

describe("the update notice at the first chat screen", () => {
  it("is written by the screen itself, above what it shows", async () => {
    const { unmount } = await firstScreen();
    seen.load?.();
    await vi.waitFor(() => expect(seen.app).toBeDefined());
    expect(seen.aboveScreen).toEqual(["A new version is out.\n"]);
    unmount();
  });
});
