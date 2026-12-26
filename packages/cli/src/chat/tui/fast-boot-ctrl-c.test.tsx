import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { render as renderToTest } from "ink-testing-library";
import type { ReactElement, ReactNode } from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatApp, IDLE_CTRL_C_EXIT_WINDOW_MS } from "./App.js";
import { createMockTuiController } from "./mock-controller.js";

const seen = vi.hoisted(() => ({
  screen: undefined as unknown,
  app: undefined as unknown,
  ended: () => {},
  exit: () => {},
  open: () => {},
  hooks: undefined as { readonly leftAltScreen?: () => boolean } | undefined,
}));

vi.mock("ink", async (original) => ({
  ...(await original<typeof import("ink")>()),
  render: (screen: unknown) => {
    seen.screen = screen;
    return { waitUntilExit: async () => {}, unmount: () => seen.ended() };
  },
}));
vi.mock("../../chat-command/update-notice.js", () => ({
  maybeShowChatUpdateNotice: async () => {},
}));
vi.mock("./load-app.js", async (original) => ({
  ...(await original<typeof import("./load-app.js")>()),
  loadChatApp: () => import("./entry.js"),
}));
vi.mock("./entry.js", () => ({
  prepareChatTuiLaunch: async (_args: unknown, _io: unknown, hooks: typeof seen.hooks) => {
    seen.hooks = hooks;
    await new Promise<void>((resolve) => {
      seen.open = resolve;
    });
    return {
      ...(seen.app as object),
      CrashBoundaryComponent: ({ children }: { readonly children: ReactNode }) => children,
      exitOnCrash: () => {},
      bindUnmount: () => {},
      openTerminalTitle: () => {},
      disposeRejectionHandler: () => {},
      lifecycle: { exitProcess: () => {} },
    };
  },
}));

const { tryRunFastChatTui } = await import("./fast-boot.js");
const { askBackground } = await import("./background-question.js");

const CTRL_C = "\u0003";
const home = mkdtempSync(path.join(os.tmpdir(), "omega-fb-ctrl-c-"));
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const stop = vi.fn();
let exitCode: typeof process.exitCode;
let now = 0;

beforeEach(() => {
  exitCode = process.exitCode;
  now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  stop.mockClear();
});
afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

/** The first screen of `omega chat`, and `openApp`, which puts the real chat app in its place. */
async function firstScreen(app: { readonly ChatAppComponent?: () => null } = {}) {
  const controller = createMockTuiController({ schedule: (run) => run() });
  controller.stop = stop;
  const initialStatus = {
    model: "model-of-the-app",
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
  seen.app = {
    ChatAppComponent: ChatApp,
    appProps: { controller, initialStatus, columns: 100 },
    ...app,
  };
  const ended = vi.fn();
  seen.ended = ended;
  const exit = vi.fn();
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
    exit,
  });
  const { stdin, lastFrame, unmount } = renderToTest(seen.screen as ReactElement);
  const setRawMode = vi.spyOn(stdin, "setRawMode");
  await settle();
  const openApp = async () => {
    seen.open();
    await vi.waitFor(() => expect(lastFrame()).toContain("model-of-the-app"));
    await settle();
  };
  const press = async (key: string) => {
    stdin.write(key);
    await settle();
  };
  /** A message that waits for the app, so that leaving would lose something. */
  const send = async (text: string) => {
    await press(text);
    await press("\r");
  };
  return { press, send, openApp, ended, exit, lastFrame, setRawMode, unmount };
}

describe("Ctrl-C at the first chat screen, and again when the app has replaced it", () => {
  it("ends the start at once while nothing is typed and nothing waits, and does not wait for the rest to load", async () => {
    const { press, ended, exit, unmount } = await firstScreen();
    await press(CTRL_C);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    unmount();
  });

  it("asks once more while a message waits", async () => {
    const { press, send, ended, exit, lastFrame, unmount } = await firstScreen();
    await send("hello there");
    await press(CTRL_C);
    expect(ended).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("Ctrl+C again leaves");
    await press(CTRL_C);
    expect(exit).toHaveBeenCalled();
    unmount();
  });

  it("ends the chat when the second press is inside the window", async () => {
    const { press, send, openApp, ended, unmount } = await firstScreen();
    await send("hello there");
    await press(CTRL_C);
    now += 350;
    await openApp();
    expect(stop).not.toHaveBeenCalled();
    await press(CTRL_C);
    expect(stop).toHaveBeenCalled();
    expect(ended).not.toHaveBeenCalled(); // the app ends the chat, not the first screen under it
    unmount();
  });

  it("does not count a press older than the window: the next one is a first press again", async () => {
    const { press, send, openApp, unmount } = await firstScreen();
    await send("hello there");
    await press(CTRL_C);
    await openApp();
    now += IDLE_CTRL_C_EXIT_WINDOW_MS;
    await press(CTRL_C);
    expect(stop).not.toHaveBeenCalled();
    now += 350;
    await press(CTRL_C);
    expect(stop).toHaveBeenCalled();
    unmount();
  });

  it("does not count a press that cleared a draft", async () => {
    const { press, openApp, lastFrame, unmount } = await firstScreen();
    await press("not this");
    await press(CTRL_C);
    expect(lastFrame()).not.toContain("not this");
    await openApp();
    now += 350;
    await press(CTRL_C);
    expect(stop).not.toHaveBeenCalled();
    unmount();
  });

  it("clears a draft typed after the first press before a press can end the chat", async () => {
    const { press, send, ended, lastFrame, unmount } = await firstScreen();
    await send("hello there");
    await press(CTRL_C);
    await press("typed later");
    await press(CTRL_C);
    expect(ended).not.toHaveBeenCalled();
    expect(lastFrame()).not.toContain("typed later");
    unmount();
  });

  it("counts two presses that arrive in one read as two, in the app and on the first screen", async () => {
    const app = await firstScreen();
    await app.openApp();
    await app.press(CTRL_C + CTRL_C);
    expect(stop).toHaveBeenCalled();
    app.unmount();

    const start = await firstScreen();
    expect(start.ended).not.toHaveBeenCalled();
    await start.press(CTRL_C + CTRL_C);
    expect(start.ended).toHaveBeenCalledTimes(1);
    start.unmount();
  });

  it("takes two presses in one read on a draft as one that clears it and a first one", async () => {
    for (const inApp of [false, true]) {
      const { press, send, openApp, ended, unmount } = await firstScreen();
      if (inApp) await openApp();
      else await send("hello there");
      await press("not this");
      await press(CTRL_C + CTRL_C);
      expect(ended).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      await press(CTRL_C);
      expect(inApp ? stop : ended).toHaveBeenCalled();
      unmount();
      stop.mockClear();
    }
  });

  it("clears a draft first and leaves with the next press", async () => {
    const { press, ended, lastFrame, unmount } = await firstScreen();
    await press("not this");
    await press(CTRL_C);
    expect(lastFrame()).not.toContain("not this");
    expect(ended).not.toHaveBeenCalled();
    await press(CTRL_C);
    expect(ended).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("takes text read with a Ctrl-C as typed before or after it, on both screens", async () => {
    for (const inApp of [false, true]) {
      const { press, send, openApp, ended, lastFrame, unmount } = await firstScreen();
      if (inApp) await openApp();
      else await send("hello there");
      await press(`abc${CTRL_C}`);
      expect(lastFrame()).not.toContain("abc");
      expect(lastFrame()).not.toContain("Ctrl+C again leaves");
      await press(`${CTRL_C}def`);
      expect(lastFrame()).toContain("Ctrl+C again leaves");
      expect(lastFrame()).toContain("def");
      expect(ended).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("keeps the terminal in raw mode while the app replaces the first screen", async () => {
    const { openApp, setRawMode, unmount } = await firstScreen();
    await openApp();
    expect(setRawMode).not.toHaveBeenCalledWith(false);
    unmount();
    expect(setRawMode).toHaveBeenLastCalledWith(false);
  });

  it("lets go of raw mode once the app is there, so a screen that reads no keys has it off", async () => {
    const { setRawMode, unmount } = await firstScreen({ ChatAppComponent: () => null });
    seen.open();
    await vi.waitFor(() => expect(setRawMode).toHaveBeenLastCalledWith(false));
    unmount();
  });

  it("keeps the chat open after one press in the app alone", async () => {
    const { press, openApp, unmount } = await firstScreen();
    await openApp();
    await press(CTRL_C);
    expect(stop).not.toHaveBeenCalled();
    unmount();
  });
});

describe("leaving at the first chat screen", () => {
  it("says how many sent lines were not sent on, without their text", async () => {
    const { press, ended, unmount } = await firstScreen();
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await press("hello there");
    await press("\r");
    await press("!deploy --token value-in-shell");
    await press("\r");
    // The start goes on behind it. Leaving the screen again at its end would put the next output over the line.
    expect(seen.hooks?.leftAltScreen?.()).toBe(false);
    await press(CTRL_C + CTRL_C);
    await press("\u0004");
    expect(ended).toHaveBeenCalledTimes(1);
    expect(seen.hooks?.leftAltScreen?.()).toBe(true);
    const text = write.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(text.split("2 waiting messages and commands were not sent.")).toHaveLength(2);
    expect(text).not.toContain("value-in-shell");
    unmount();
  });

  it("says nothing when nothing waited", async () => {
    const { press, unmount } = await firstScreen();
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await press("\u0004");
    expect(write.mock.calls.map(([chunk]) => String(chunk)).join("")).not.toContain("waiting");
    unmount();
  });
});

describe("leaving while the terminal has not said its background yet", () => {
  const ask = () => askBackground({ isTTY: true, write: () => {}, subscribe: () => () => {} });

  it("waits for the answer, which would be typed text for the shell", async () => {
    ask();
    const { press, exit, unmount } = await firstScreen();
    await press(CTRL_C);
    expect(exit).not.toHaveBeenCalled();
    await press("\u001b[?62;22c");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(0));
    unmount();
  });

  it("waits half a second at the most, and not at all for a second press", async () => {
    ask();
    const first = await firstScreen();
    await first.press(CTRL_C);
    expect(first.exit).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(first.exit).toHaveBeenCalledExactlyOnceWith(0));
    first.unmount();

    const second = await firstScreen();
    await second.press(CTRL_C);
    await second.press(CTRL_C);
    expect(second.exit).toHaveBeenCalledExactlyOnceWith(0);
    second.unmount();
  });
});
