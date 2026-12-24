/** What the tests of commands that open a form have in common. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { expect, vi } from "vitest";
import { buildTrustCeremony } from "../directory-trust.js";
import type { ChatTuiController, TuiStatus } from "./types.js";
import { ChatApp } from "./App.js";
import { memoryComposerDraftStore } from "./composer-draft-store.js";
import { asksForSecret } from "./form-command.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { pasteMarkers } from "./paste-markers.js";
import { allSlashCommandEntries } from "./slash.js";

const { render, cleanup: removeViews } = createTrackedInkRenderer();
export const cleanup = (): void => removeViews();

/** The chat on a test screen, what it sent, and what it saved as its draft. */
interface ChatView {
  readonly stdin: { readonly write: (keys: string) => void };
  readonly lastFrame: () => string | undefined;
  readonly frames: readonly string[];
  readonly unmount: () => void;
  readonly messages: string[];
  readonly saved: string[];
}

export const newTerminal = (): void => {
  pasteMarkers.forget();
  pasteMarkers.request(); // the test output is no terminal, so the App does not ask
  pasteMarkers.read("\x1b[>0;276;0c"); // the terminal's name
};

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
export const MARKS_PASTES = "\x1b[?2004;1$y";
export const TYPED = "typed-too-early-5d1f";
export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const folders: string[] = [];
export const removeFolders = (): void =>
  folders.forEach((folder) => rmSync(folder, { recursive: true, force: true }));
function untrustedFolder() {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "omega-form-command-"));
  folders.push(workspaceRoot);
  writeFileSync(join(workspaceRoot, "AGENTS.md"), "Answer briefly.\n");
  return { workspaceRoot, env: { OMEGA_HOME: join(workspaceRoot, "omega-home") } };
}

/** `trust`: a folder nobody was asked about yet, so `/trust` has its card. `controller`, `chatStatus`: other than usual. */
export async function open({
  trust = false,
  card,
  first,
  controller: own = {},
  chatStatus = {},
}: {
  readonly trust?: boolean;
  readonly card?: "setup" | "login";
  /** Typed on the first screen: a command, and what came behind it. */
  readonly first?: { readonly command: string; readonly typed: readonly string[] };
  readonly controller?: Partial<ChatTuiController>;
  readonly chatStatus?: Partial<TuiStatus>;
} = {}): Promise<ChatView> {
  await allSlashCommandEntries();
  const messages: string[] = [];
  const saved: string[] = [];
  const base = createMockTuiController({
    schedule: (fn) => {
      fn();
    },
  });
  const controller: ChatTuiController = Object.assign(Object.create(base) as ChatTuiController, {
    // The unsent text is kept under the saved record, so these tests see each text that would be kept.
    start: (handlers: Parameters<ChatTuiController["start"]>[0]) => {
      handlers.onSessionId?.("session", "rec-session");
      return base.start(handlers);
    },
    submit: (text: string) => {
      messages.push(text);
    },
    dispatchSlash: () => undefined,
    listSessions: async () => {
      await pause(20);
      return [];
    },
    ...own,
  });
  const store = memoryComposerDraftStore();
  const composerDraftStore = {
    ...store,
    save: (...args: Parameters<typeof store.save>) => {
      saved.push(args[1].text);
      store.save(...args);
    },
    clear: (recordId: string) => {
      saved.push(""); // an emptied box: its saved text is removed
      store.clear(recordId);
    },
  };
  const folder = trust ? untrustedFolder() : undefined;
  const view = render(
    createElement(ChatApp, {
      controller,
      initialStatus: { ...STATUS, ...chatStatus },
      columns: 110,
      composerDraftStore,
      ...folder,
      // A chat that starts there asks about it first.
      ...(folder !== undefined && first !== undefined
        ? {
            trustCeremony: buildTrustCeremony({
              workspaceRoot: folder.workspaceRoot,
              homeDir: "/home/dev",
            }),
          }
        : {}),
      ...(card !== undefined ? { onboarding: true, autoOpenLoginMenu: card === "login" } : {}),
      ...(first !== undefined
        ? { initialSubmits: [{ text: first.command }], initialHeld: first.typed }
        : {}),
    }),
  );
  if (card === undefined && first === undefined)
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("type a task"));
  else await pause(900);
  const { stdin, lastFrame, frames, unmount } = view;
  return { stdin, lastFrame, frames, unmount, messages, saved };
}

export const OPENING = [
  "/login",
  "/login openai",
  "/login --api-key",
  "/login openai --api-key",
  "/auth",
  "/model",
  "/provider add",
  "/provider add openai",
  "/provider rotate",
  "/secret DEMO_TOKEN",
  "/mcp key DEMO_TOKEN",
  "/mcp add demo npx demo",
  "/mcp tools demo",
  "/sessions",
  "/continue",
  "/manage",
  "/theme",
  "/skin",
  "/indicator",
  "/ps",
  "/credits",
  "/subscribe",
  "/migrate",
  "/tools",
  "/trust",
  "/onboard",
  "/setup",
  "/cd ..",
  "/connect github",
];
/** Those of them that open no form in this chat: there is nothing to add, to show or to ask. */
export const OPENS_NOTHING = [
  "/mcp add demo npx demo",
  "/mcp tools demo",
  "/credits",
  "/tools",
  "/trust",
  "/setup",
  "/cd ..",
  "/connect github",
];
/** It looks for other tools first, so its card can come before or after the text is taken. */
export const OPENS_LATER = "/migrate";
export const WITH_FORM = OPENING.filter(
  (command) => command !== OPENS_LATER && !OPENS_NOTHING.includes(command),
);
/** What comes in one piece with one of these can be the secret, so it is for no box once the form is there. */
export const SECRET_FORM = WITH_FORM.filter(asksForSecret);
export const CARD = WITH_FORM.filter((command) => !asksForSecret(command));
/** The made-up key of these tests. */
export const KEY = "sk-fake-745ddb889cd777e9";
export const WAYS: readonly (readonly [string, (command: string) => readonly string[]])[] = [
  ["in one read", (command) => [`${command}\r1\r${TYPED}\r`]],
  ["with no Enter at its end", (command) => [`${command}\r1\r${TYPED}`]],
  ["as a marked paste", (command) => [`${command}\r1\r\x1b[200~${TYPED}\x1b[201~\r`]],
  ["right behind the command", (command) => [`${command}\r${TYPED}\r`]],
  [
    "as a marked paste right behind the command",
    (command) => [`${command}\r\x1b[200~${TYPED}\x1b[201~\r`],
  ],
];
