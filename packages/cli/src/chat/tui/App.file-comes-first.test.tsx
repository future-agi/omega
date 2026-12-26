/** A file dragged onto the window as the first thing in a message is no command. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../../chat-command.js";
import {
  beginsWithFile,
  beginsWithTopFile,
  resolveActiveTurnInputLine,
} from "../active-turn-input.js";
import { detectAttachmentRefs } from "../image-input.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { computeSlashMenus } from "./slash-menu-state.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const status: TuiStatus = {
  model: "gpt-5.6",
  branch: "main",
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
const paste = (text: string): string => `\u001b[200~${text}\u001b[201~`;

async function chat() {
  const sent: string[] = [];
  const commands: string[] = [];
  let handlers: TuiEventHandlers | undefined;
  const controller = {
    start: (given: TuiEventHandlers) => {
      handlers = given;
      given.onStatus({ statusLabel: "ready", busy: false });
    },
    submit: (text: string) => {
      sent.push(text);
      handlers?.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    },
    dispatchSlash: (line: string) => commands.push(line),
    interrupt: () => {},
    resolveApproval: () => {},
    stop: () => {},
  } as unknown as ChatTuiController;
  const { stdin, lastFrame } = render(
    <ChatApp controller={controller} initialStatus={status} columns={110} />,
  );
  const frame = (): string => lastFrame() ?? "";
  await vi.waitFor(() => expect(frame()).toContain("What should we do?"));
  // The names of the commands come a moment later.
  stdin.write("/");
  await vi.waitFor(() => expect(frame()).toMatch(/Enter chooses · Esc back/u), { timeout: 10_000 });
  stdin.write("\u007f");
  await vi.waitFor(() => expect(frame()).not.toMatch(/Enter chooses · Esc back/u));
  return { stdin, frame, sent, commands };
}

describe("a file dragged onto the window", () => {
  it.each(["/Users/alice/Shop/Logo.PNG", "/Users/alice/My\\ Shots/a.png what is this?"])(
    "%s is sent as it stands, and no menu opens over it",
    async (line) => {
      const { stdin, frame, sent, commands } = await chat();
      stdin.write(paste(line));
      await vi.waitFor(() => expect(frame()).toContain("/Users/alice/"));
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(frame()).not.toMatch(/did you mean|No command|Enter chooses/iu);
      stdin.write("\r");
      await vi.waitFor(() => expect(sent).toEqual([line]));
      expect(commands).toEqual([]);
      expect(frame()).not.toContain("Unknown command");
    },
  );

  it.each(["/no-such-thing please", "/no-such-thing web/search"])(
    "a command keeps its way, also with a `/` in what follows it: %s",
    async (line) => {
      const { stdin, frame, sent, commands } = await chat();
      stdin.write(line);
      await vi.waitFor(() => expect(frame()).toContain(line));
      stdin.write("\r");
      await vi.waitFor(() => expect(commands).toEqual([line]));
      expect(sent).toEqual([]);
    },
  );

  it("what counts as a file", () => {
    for (const line of [
      "/Users/alice/a.png",
      "/mnt/c/a b",
      "/a\\ b/c",
      "//server/share/x",
      " /etc/hosts",
    ])
      expect(beginsWithFile(line), line).toBe(true);
    for (const line of [
      "/model",
      "/model openai/gpt-5.6",
      "/",
      "/notes.md",
      "see /etc/hosts",
      "C:\\a.png",
      "",
    ])
      expect(beginsWithFile(line), line).toBe(false);
    expect(beginsWithFile("/git/Commit now", (word) => word === "/git/commit")).toBe(false);
  });

  it("at the top of the disk the disk is asked, never for the name of a command and never on Windows", () => {
    const nothing = (): boolean => false;
    if (process.platform !== "win32") {
      expect(beginsWithTopFile("/tmp what is in here", nothing)).toBe(true);
      expect(beginsWithTopFile("/tmp", (word) => word === "/tmp")).toBe(false);
    }
    expect(beginsWithTopFile("/no-such-file-here", nothing)).toBe(false);
    expect(beginsWithTopFile("/tmp", nothing, "win32")).toBe(false);
  });

  it("the menu stays away, unless the word is a command of the person's own", () => {
    const menus = (value: string, known: string[] = []) =>
      computeSlashMenus({
        value,
        commandEntries: [{ name: "/model", summary: "" }],
        knownCommandTokens: new Set(known),
        menuDismissed: false,
        slashArgDismissed: false,
      });
    expect(menus("/users/nik")).toMatchObject({ slashNoMatchToken: undefined, menuMatches: [] });
    expect(menus("/mdl-x").slashNoMatchToken).toBe("/mdl-x");
  });

  it("the picture is found in the line, in each way a terminal writes it", () => {
    const found = (line: string) => detectAttachmentRefs(line).refs.map(({ value }) => value);
    expect(found("/Users/alice/Shop/Logo.PNG what is this")).toEqual([
      "/Users/alice/Shop/Logo.PNG",
    ]);
    expect(found("/Users/alice/My\\ Shots/a.png")).toEqual(["/Users/alice/My Shots/a.png"]);
    expect(found("'/Users/alice/My Shots/a.png' and now")).toEqual(["/Users/alice/My Shots/a.png"]);
    expect(found("C:\\Pictures\\a.png")).toEqual(["C:\\Pictures\\a.png"]);
    expect(found('"C:\\My Shots\\a.png" what is this')).toEqual(["C:\\My Shots\\a.png"]);
  });

  it("the line chat sends it too, also while an answer is written", async () => {
    expect(resolveActiveTurnInputLine("/Users/alice/a.md", [])).toMatchObject({
      disposition: "queue",
      interrupt: false,
    });
    expect(resolveActiveTurnInputLine("/Users/alice/a.md", []).notice).toMatch(
      /^queued next-turn prompt/u,
    );
    const home = mkdtempSync(path.join(tmpdir(), "omega-file-first-"));
    const out: string[] = [];
    const lines = ["/Users/alice/notes.md what is in it", "/exit"];
    try {
      await chatCommand(
        ["--no-tui", "--trust-directory", "trusted", "--backend", "echo", "--model", "echo"],
        {
          isTty: true,
          workspace: home,
          memory: new InMemoryMemoryStore(),
          sessionStore: new InMemoryDurableRunStore(),
          env: {
            PATH: process.env.PATH,
            HOME: home,
            OMEGA_HOME: path.join(home, ".omega"),
            OMEGA_TELEMETRY: "0",
          },
          stdout: { write: (text: string) => (out.push(text), true) } as never,
          stdin: {
            async *[Symbol.asyncIterator]() {
              for (const line of lines) yield `${line}\n`;
            },
          } as never,
        },
      );
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
    expect(out.join("")).not.toMatch(/Unknown (?:slash )?command/u);
    expect(out.join("")).toMatch(/Echo: .*notes\.md what is in it/u);
  }, 60_000);
});
