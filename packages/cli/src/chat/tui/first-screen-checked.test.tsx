/** The first screen while the whole `chatCommand` runs behind it: which starts have it, and what becomes of what was typed. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { render as renderToTest } from "ink-testing-library";
import type { ReactElement, ReactNode } from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { firstScreen } from "../first-screen.js";
import { writeOut } from "../utils.js";
import { chatStart } from "./fast-boot-start.js";

interface AppProps {
  readonly initialDraft?: string;
  readonly initialSubmits?: readonly { readonly text: string }[];
}

const seen = vi.hoisted(() => ({
  screen: undefined as unknown,
  app: undefined as unknown,
  aboveScreen: [] as string[],
  writeAboveScreen: (text: string) => void seen.aboveScreen.push(text),
  /** What `chatCommand` does behind the screen. */
  command: async (_args: readonly string[]): Promise<number> => 0,
  clear: () => {},
}));

vi.mock("ink", async (original) => {
  const ink = await original<typeof import("ink")>();
  return {
    ...ink,
    useStdout: () => ({ ...ink.useStdout(), write: seen.writeAboveScreen }),
    render: (screen: unknown) => {
      seen.screen = screen;
      return {
        waitUntilExit: () => new Promise(() => {}),
        unmount: () => {},
        clear: () => seen.clear(),
      };
    },
  };
});
vi.mock("./load-app.js", async (original) => ({
  ...(await original<typeof import("./load-app.js")>()),
  loadChatApp: async () => ({}),
}));
vi.mock("../../chat-command.js", () => ({
  chatCommand: (args: readonly string[]) => seen.command(args),
}));

const { tryRunFastChatTui } = await import("./fast-boot.js");

const home = mkdtempSync(path.join(os.tmpdir(), "omega-fb-checked-"));
const omegaHome = path.join(home, ".omega");
const workspace = path.join(home, "shop");
mkdirSync(omegaHome, { recursive: true });
mkdirSync(workspace);
afterAll(() => rmSync(home, { recursive: true, force: true }));

function envOf(more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_HOME: omegaHome, ...more };
  for (const name of Object.keys(env))
    if (/_API_KEY$|^OMEGA_MANAGED_/u.test(name)) delete env[name];
  return env;
}

const settle = (ms = 50): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The chat as `chatCommand` hands it over. */
const chat = (appProps: object = {}) =>
  ({
    appProps,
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
  }) as unknown as Parameters<NonNullable<ReturnType<typeof firstScreen>>["show"]>[0];

let go: () => void = () => {};
const exit = vi.fn();
const clear = vi.fn();

beforeEach(() => {
  seen.clear = clear;
});
afterEach(() => {
  rmSync(path.join(omegaHome, "composer-drafts"), { recursive: true, force: true }); // each start is the first one here
  seen.app = undefined;
  seen.aboveScreen.length = 0;
  exit.mockClear();
  clear.mockClear();
});

/** Starts with `args`; `behind` runs as `chatCommand` once {@link go} is called. */
async function start(args: readonly string[], behind: () => Promise<number>) {
  const mayGo = new Promise<void>((resolve) => {
    go = resolve;
  });
  const given = vi.fn();
  seen.command = async (typed) => {
    given(typed);
    await mayGo;
    return await behind();
  };
  void tryRunFastChatTui([...args, "--workspace", workspace], {
    env: envOf(),
    stdinIsTty: true,
    markOwnsProcess: () => {},
    exit,
  });
  await vi.waitFor(() => expect(seen.screen).toBeDefined());
  const screen = renderToTest(seen.screen as ReactElement);
  seen.screen = undefined;
  await vi.waitFor(() =>
    expect(given).toHaveBeenCalledExactlyOnceWith([...args.map((arg) => arg.replace(/^-c(?==|$)/u, "--continue")), "--workspace", workspace]),
  );
  const type = async (...keys: readonly string[]) => {
    for (const key of keys) {
      screen.stdin.write(key);
      await settle(300); // a key right behind an Enter would make it a line break of a paste
    }
  };
  return { ...screen, type };
}

describe("which starts have the first screen with the checks behind it", () => {
  const starts = async (args: readonly string[], env = envOf()) =>
    await chatStart([...args, "--workspace", workspace], env, true);

  it.each([
    [["--continue"], { opening: "Opening your last chat" }],
    [["-c"], { opening: "Opening your last chat" }],
    [["--resume"], {}], // it begins with the list of chats
    [["--continue=the login"], { opening: "Opening your chat" }],
    [["-c=the login"], { opening: "Opening your chat" }],
    [["--resume", "the login"], { opening: "Opening your chat" }],
    [["--session", "chat-1"], { opening: "Getting your chat ready" }],
    [["--tui", "fix the login"], { prompt: "fix the login" }],
    [["--tui", "--continue=the login", "go on"], { opening: "Opening your chat", prompt: "go on" }],
  ])("%j", async (args, checked) => {
    expect(await starts(args)).toEqual({
      kind: "screen",
      args: [...args.map((arg) => arg.replace(/^-c(?==|$)/u, "--continue")), "--workspace", workspace],
      checked,
    });
  });

  it("a provider of the person's own, wherever it is defined", async () => {
    expect(await starts(["--backend", "corp"])).toEqual({ kind: "other" });
    const file = path.join(home, "providers-elsewhere.json");
    writeFileSync(file, JSON.stringify({ providers: [{ id: "Corp" }, null, { id: 7 }] }));
    expect(
      await starts(["--backend", "corp"], envOf({ OMEGA_PROVIDERS_FILE: file })),
    ).toMatchObject({
      kind: "screen",
      checked: {},
    });
    writeFileSync(path.join(omegaHome, "models.json"), JSON.stringify({ providers: { lab: {} } }));
    writeFileSync(path.join(omegaHome, "config.json"), JSON.stringify({ backend: "lab" }));
    expect(await starts([])).toMatchObject({ kind: "screen", checked: {} });
    writeFileSync(path.join(omegaHome, "config.json"), JSON.stringify({ backend: "gone" }));
    expect(await starts([])).toEqual({ kind: "other" });
    for (const name of ["models.json", "config.json"]) rmSync(path.join(omegaHome, name));
  });

  it.each([
    [["fix the login"]],
    [["--continue", "the login"]],
    [["-c", "the login"]],
    [["-p", "--", "-c"]],
    [["--continue", "--worktree", "x"]],
    [["--continue", "--moodel", "x"]],
    [["--continue", "--json"]],
  ])("not %j", async (args) => {
    expect(await starts(args)).toEqual({ kind: "other" });
  });

  it("not under the settings of a company, which refuse a start before anything is drawn", async () => {
    const env = { ...envOf(), OMEGA_MANAGED_SETTINGS_PATH: path.join(home, "managed.json") };
    expect(await starts(["--continue"], env)).toEqual({ kind: "other" });
  });

  it("not on Windows, where a question about the folder can come first", async () => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      expect(await starts(["--continue"])).toEqual({ kind: "other" });
    } finally {
      platform.mockRestore();
    }
  });
});

describe("the first screen while the checks run", () => {
  it("names the chat that is opened, says no model, and gives it what was typed, in order", async () => {
    const { type, lastFrame, unmount } = await start(["--continue"], async () => {
      const screen = firstScreen()!;
      screen.opens({ title: "fix the \u001b[31mlogin" });
      await settle();
      return await screen.show(chat());
    });
    expect(lastFrame()).toContain("Opening your last chat");
    expect(lastFrame()).not.toContain("offline echo");
    await type("first", "\r", "second", "\r", "not sent yet");
    go();
    await vi.waitFor(() => expect(lastFrame()).toMatch(/Opening your last chat: fix the +login/u));
    await vi.waitFor(() => expect(seen.app).toBeDefined());
    const app = seen.app as AppProps;
    expect(app.initialSubmits?.map(({ text }) => text)).toEqual(["first", "second"]);
    expect(app.initialDraft).toBe("not sent yet");
    unmount();
  });

  it("carries the empty-session notice for chat -c when nothing is saved", async () => {
    const { lastFrame, unmount } = await start(["-c"], async () => {
      const screen = firstScreen()!;
      screen.opens(undefined);
      writeOut({}, "no saved sessions in this project yet — starting a new session.\n");
      await settle();
      expect(lastFrame()).not.toContain("Opening");
      return await screen.show(chat());
    });
    expect(lastFrame()).toContain("Opening your last chat");
    go();
    await vi.waitFor(() => expect(seen.app).toBeDefined());
    expect(seen.aboveScreen).toEqual([
      "no saved sessions in this project yet — starting a new session.\n",
    ]);
    unmount();
  });

  it("puts what was typed back into the box when the saved chat is not there", async () => {
    const { type, lastFrame, unmount } = await start(["--continue"], async () => {
      const screen = firstScreen()!;
      screen.opens(undefined);
      writeOut({}, "no saved sessions in this project yet: starting a new session.\n");
      await settle();
      expect(lastFrame()).not.toContain("Opening");
      return await screen.show(chat());
    });
    await type("go on with the login", "\r", "and then");
    go();
    await vi.waitFor(() => expect(seen.app).toBeDefined());
    const app = seen.app as AppProps;
    expect(app.initialSubmits).toBeUndefined();
    expect(app.initialDraft).toBe("go on with the login\nand then");
    expect(seen.app).toMatchObject({ linesKept: true }); // so the chat says that it was not sent
    expect(seen.aboveScreen).toEqual([
      "no saved sessions in this project yet: starting a new session.\n",
    ]);
    unmount();
  });

  it("sends the prompt of the command line first, and shows it as waiting", async () => {
    const { type, lastFrame, unmount } = await start(
      ["--tui", "fix the login"],
      async () => await firstScreen()!.show(chat({ initialSubmits: [{ text: "fix the login" }] })),
    );
    expect(lastFrame()).toContain("fix the login");
    await type("then the tests", "\r");
    go();
    await vi.waitFor(() => expect(seen.app).toBeDefined());
    expect((seen.app as AppProps).initialSubmits?.map(({ text }) => text)).toEqual([
      "fix the login",
      "then the tests",
    ]);
    unmount();
  });

  it("writes what the checks say above the box, and only while it stands", async () => {
    const write = process.stderr.write;
    const { unmount } = await start(["--continue"], async () => {
      process.stderr.write("omega chat: one notice\n");
      writeOut({}, "another one");
      return await firstScreen()!.show(chat());
    });
    expect(process.stderr.write).not.toBe(write);
    go();
    await vi.waitFor(() => expect(seen.app).toBeDefined());
    expect(seen.aboveScreen).toEqual(["omega chat: one notice\n", "another one\n"]);
    expect(process.stderr.write).toBe(write);
    expect(firstScreen()).toBeUndefined();
    unmount();
  });

  it("ends with the exit code of a refusal: an empty box goes, and one with words in it stays to be read", async () => {
    for (const words of [[], ["go on with the login"]]) {
      const { type, unmount } = await start(["--continue"], async () => {
        writeOut({}, "omega chat did not start.\n");
        return 2;
      });
      await type(...words);
      go();
      // With words in the box it waits for the code that knows what a key is.
      await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(2), { timeout: 5_000 });
      expect(clear).toHaveBeenCalledTimes(words.length === 0 ? 1 : 0);
      expect(firstScreen()).toBeUndefined();
      expect(seen.app).toBeUndefined();
      unmount();
      exit.mockClear();
      clear.mockClear();
    }
  });

  it("asks once more before Ctrl-C leaves while the prompt of the command line waits", async () => {
    const { type, lastFrame, unmount } = await start(["--tui", "fix the login"], async () => 0);
    await type("\u0003");
    expect(exit).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("Ctrl+C again leaves");
    await type("\u0003");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 5_000 });
    unmount();
  });
});
