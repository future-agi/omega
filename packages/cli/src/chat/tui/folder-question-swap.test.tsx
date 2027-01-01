import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { render as renderToTest } from "ink-testing-library";
import type { ReactElement, ReactNode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FolderBegun } from "./folder-question-words.js";

/** What the app is given when it takes the place of the first screen. */
interface AppProps {
  readonly initialDraft?: string;
  readonly initialSubmits?: readonly { readonly text: string }[];
  readonly folderBegun?: FolderBegun;
}

const seen = vi.hoisted(() => ({
  screen: undefined as unknown,
  app: undefined as unknown,
  left: 0,
  load: () => {},
  behindCore: undefined as (() => Promise<void>) | undefined,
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
vi.mock("./load-app.js", async (original) => ({
  ...(await original<typeof import("./load-app.js")>()),
  loadChatApp: async (behindCore?: () => Promise<void>) => {
    seen.behindCore = behindCore;
    await new Promise<void>((resolve) => {
      seen.load = resolve;
    });
    return {
      prepareChatTuiLaunch: async () => ({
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
      }),
    };
  },
}));

const { recordDirectoryTrustDecision } = await import("../directory-trust.js");
const { tryRunFastChatTui } = await import("./fast-boot.js");
const { TRUST_MEANS } = await import("./components/TrustPrompt.js");
const { readFolder } = await import("./use-directory-trust-inventory.js");

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-fq-")));
const env: NodeJS.ProcessEnv = {
  ...process.env,
  HOME: home,
  OMEGA_HOME: path.join(home, ".omega"),
};
for (const name of ["OMEGA_MANAGED_SETTINGS_PATH", "OMEGA_MANAGED_POLICY_CACHE_PATH", "CI"])
  delete env[name];
const exitCode = process.exitCode;
const terminals = [process.stdin, process.stdout].map(
  (stream) => [stream, Object.getOwnPropertyDescriptor(stream, "isTTY")] as const,
);

beforeAll(() => {
  for (const [stream] of terminals)
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
  Object.defineProperty(process.stdout, "columns", { value: 100, configurable: true });
  Object.defineProperty(process.stdout, "rows", { value: 30, configurable: true });
});
afterEach(() => {
  process.exitCode = exitCode;
  seen.app = undefined;
  seen.left = 0;
});
afterAll(() => {
  for (const [stream, was] of terminals) {
    if (was === undefined) delete (stream as { isTTY?: boolean }).isTTY;
    else Object.defineProperty(stream, "isTTY", was);
  }
  rmSync(home, { recursive: true, force: true });
});

async function start(name: string, ...options: readonly string[]) {
  const folder = path.join(home, name);
  mkdirSync(folder, { recursive: true });
  await tryRunFastChatTui(["--workspace", folder, ...options], {
    env,
    stdinIsTty: true,
    markOwnsProcess: () => {},
    startUpdateNotice: () => {},
    exit: () => void (seen.left += 1),
  });
  const screen = renderToTest(seen.screen as ReactElement);
  await settle();
  const type = async (...keys: readonly string[]): Promise<void> => {
    for (const key of keys) {
      screen.stdin.write(key);
      await settle(300);
    }
  };
  const app = async (): Promise<AppProps> => {
    seen.app = undefined;
    seen.load();
    await vi.waitFor(() => expect(seen.app).toBeDefined());
    return seen.app as AppProps;
  };
  return { type, app, frame: () => screen.lastFrame() ?? "", unmount: screen.unmount };
}

describe("a folder without an answer", () => {
  it("is asked about on the first screen, in place of the box", async () => {
    const { type, app, frame, unmount } = await start("shop");
    expect(frame()).toContain("Do you trust the folder shop?");
    expect(frame()).not.toContain("Ask anything");
    expect(frame()).not.toContain("❯");
    await type("fix the l", "ogin page");
    expect(frame()).toContain("› fix the login page▍");
    const props = await app();
    expect(props.initialDraft).toBe("fix the login page");
    expect(props.initialSubmits).toBeUndefined();
    expect(props.folderBegun).toMatchObject({ keys: { typed: "fix the login page" } });
    expect(props.folderBegun?.choice).toBeUndefined();
    unmount();
  });

  it("is asked about in the first picture of the full-screen chat too, below what the chat works with", async () => {
    const { type, app, frame, unmount } = await start("shop", "--fullscreen");
    const rows = frame().split("\n");
    expect(rows.length).toBe(24); // all of the window, which has no size in a test
    expect(rows.findIndex((row) => row.includes("Omega"))).toBeLessThan(6);
    const title = rows.findIndex((row) => row.includes("Do you trust the folder shop?"));
    expect(title).toBeGreaterThan(8);
    expect(rows.findIndex((row) => row.includes("Omega is still starting"))).toBeGreaterThan(title);
    expect(frame()).not.toContain("Ask anything");
    await type("\u001b");
    expect(frame()).toContain("Ask anything"); // Esc answers later, and the box comes
    expect((await app()).folderBegun).toMatchObject({ choice: { kind: "later" } });
    unmount();
  });

  it("is read behind the first screen, which says what a yes means, and the chat goes on with it", async () => {
    const { app, frame, unmount } = await start("shop");
    await seen.behindCore?.();
    await settle();
    expect(
      Object.values(TRUST_MEANS).some((rows) => rows.every((row) => frame().includes(row))),
    ).toBe(true);
    expect(frame()).toContain("❯ Yes");
    const { folderBegun } = await app();
    expect(folderBegun?.read).toMatchObject({
      directory: path.join(home, "shop"),
      brings: { state: "read", mayMarkYes: true },
    });
    expect(folderBegun?.stood?.words).toBe(folderBegun?.read?.words?.join("\n"));
    unmount();
  });

  it("an Enter counts from the first picture of the chat on, when its words have been read by then", async () => {
    const { app, unmount } = await start("shop");
    await seen.behindCore?.();
    await settle(620);
    const { folderBegun } = await app();
    expect(folderBegun?.stood).toMatchObject({ isRead: true });
    unmount();
    const soon = await start("shop");
    await seen.behindCore?.();
    await settle(200);
    expect((await soon.app()).folderBegun?.stood).toMatchObject({ isRead: false });
    soon.unmount();
  });

  it("has nothing more to say there when a yes would mean more", async () => {
    const make = (name: string, file: string, text = "{}"): string => {
      const folder = path.join(home, name);
      mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
      writeFileSync(path.join(folder, file), text);
      return folder;
    };
    make("whole", ".git/HEAD", "ref: refs/heads/main\n");
    const words = async (folder: string) => (await readFolder(folder, env)).words;
    expect(await words(make("notes", "AGENTS.md", "Be kind."))).toEqual([
      expect.any(String),
      expect.any(String),
      "It has its own instructions for agents (AGENTS.md).",
    ]);
    expect(await words(path.join(home, "whole"))).toHaveLength(3);
    for (const [name, file, text] of [
      ["whole/part", "package.json", "{}"], // the whole project is asked about
      ["hooked", ".omega/hooks.json", '{"hooks":[]}'],
      ["set", ".omega/chat.config.json", '{"permissionMode":"full"}'],
      ["models", ".omega/models.json", '{"providers":{}}'],
    ] as const)
      expect(await words(make(name, file, text)), name).toBeUndefined();
  });

  it("the chat goes on with what the keys came to there", async () => {
    const { type, app, unmount } = await start("shop");
    await type("1");
    expect((await app()).folderBegun).toMatchObject({
      says: "One moment ...",
      keys: { isOwnGone: true },
    });
    unmount();
    const other = await start("shop");
    await other.type("2");
    expect((await other.app()).folderBegun).toMatchObject({ keys: { chosen: 1 } });
    other.unmount();
  });

  it("words with Enter go out, and nothing is decided", async () => {
    const { type, app, frame, unmount } = await start("shop");
    await type("fix it", "\r");
    expect(frame()).not.toContain("Do you trust the folder");
    expect(frame()).toContain("Ask anything");
    const props = await app();
    expect(props.initialSubmits?.map(({ text }) => text)).toEqual(["fix it"]);
    expect(props.initialDraft).toBeUndefined();
    expect(props.folderBegun?.choice).toEqual({ kind: "later", wrote: true });
    unmount();
  });

  it("Esc answers it, and exit leaves", async () => {
    const { type, app, frame, unmount } = await start("shop");
    await type("\u001b");
    expect(frame()).toContain("Ask anything");
    expect((await app()).folderBegun?.choice).toEqual({ kind: "later" });
    unmount();
    const other = await start("shop");
    await other.type("exit", "\r");
    await vi.waitFor(() => expect(seen.left).toBe(1));
    other.unmount();
  });
});

it("a folder with an answer has the box at once", async () => {
  for (const decision of ["trusted", "reduced"] as const) {
    mkdirSync(path.join(home, decision), { recursive: true });
    recordDirectoryTrustDecision({
      workspaceRoot: path.join(home, decision),
      decision,
      sessionId: "s",
      env,
    });
    const { app, frame, unmount } = await start(decision);
    expect(frame()).toContain("Ask anything");
    expect(seen.behindCore).toBeUndefined(); // nothing is read or loaded for it
    expect((await app()).folderBegun).toBeUndefined();
    unmount();
  }
});
