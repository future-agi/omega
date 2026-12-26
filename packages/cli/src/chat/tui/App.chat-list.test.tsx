// `omega chat --resume` begins with the list of chats, and one of another folder is handed to the controller only after a yes.
import { homedir } from "node:os";
import path from "node:path";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OtherFolderChat } from "../session-controls.js";
import type { ChatSessionSummary } from "../session-controls.js";
import { ChatApp } from "./App.js";
import { CONSENT_SHORTCUT_ARM_MS } from "./consent-gesture.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiEventHandlers, TuiStatus } from "./types.js";

const STATUS: TuiStatus = {
  model: "stand-in",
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
const SHOP: OtherFolderChat = {
  id: "chat-shop",
  turns: 2,
  createdAt: "2026-12-26T10:00:00Z",
  current: false,
  firstMessage: "fix the login page",
  folder: path.join(homedir(), "work", "shop"),
  folderName: "shop",
};
const MINE: ChatSessionSummary = {
  id: "chat-mine",
  turns: 1,
  createdAt: "2026-12-26T11:00:00Z",
  current: false,
  firstMessage: "my own chat",
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const mounted: { unmount(): void }[] = [];
afterEach(() => {
  for (const one of mounted.splice(0)) one.unmount();
});

function start(
  own: readonly ChatSessionSummary[],
  others: readonly OtherFolderChat[] | "never",
  answer?: string,
  opensChatList = true,
) {
  let handlers: TuiEventHandlers | undefined;
  const base = createMockTuiController({
    schedule: (fn) => {
      fn();
    },
  });
  const openOtherFolderChat = vi.fn(async () => answer);
  const controller = {
    ...base,
    start: (given: TuiEventHandlers) => {
      handlers = given;
      return base.start(given);
    },
    listSessions: async () => own,
    listOtherFolderChats: () =>
      others === "never" ? new Promise<never>(() => {}) : Promise.resolve(others),
    openOtherFolderChat,
  };
  const screen = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={110}
      rows={40}
      opensChatList={opensChatList}
    />,
  );
  mounted.push(screen);
  const frame = () => screen.lastFrame() ?? "";
  return {
    frame,
    openOtherFolderChat,
    ready: () => handlers!.onStatus({ busy: false, statusLabel: "ready", sessionReady: true }),
    press: async (key: string) => {
      screen.stdin.write(key);
      await pause(40);
    },
    shows: (text: string) => vi.waitFor(() => expect(frame()).toContain(text), { timeout: 10_000 }),
  };
}

describe("omega chat --resume without a title", () => {
  it("opens the list once, when the chat stands", async () => {
    const app = start([MINE], []);
    await pause(100);
    expect(app.frame()).not.toContain("Open a saved chat");
    app.ready();
    await app.shows("❯ my own chat");
    await app.press("\u001b");
    await vi.waitFor(() => expect(app.frame()).not.toContain("Open a saved chat"));
    app.ready();
    await pause(100);
    expect(app.frame()).not.toContain("Open a saved chat");
  });

  it("says so when nothing is saved anywhere, and does not open an empty list", async () => {
    const app = start([], []);
    app.ready();
    await app.shows("There are no saved chats yet.");
    expect(app.frame()).not.toContain("Enter chooses");
  });

  it("comes also when another folder never answers", async () => {
    const app = start([MINE], "never");
    app.ready();
    await app.shows("❯ my own chat");
    expect(app.frame()).not.toContain("Chats in other folders");
  });

  it("does not open by itself without the option", async () => {
    const app = start([MINE], [], undefined, false);
    app.ready();
    await pause(150);
    expect(app.frame()).not.toContain("Open a saved chat");
  });
});

describe("a chat of another folder", () => {
  it("is opened after a yes, and the reason is shown when it cannot be", async () => {
    const app = start([], [SHOP], "That chat is open in another window. This chat stays open.");
    app.ready();
    await app.shows("❯ fix the login page  shop");
    await app.press("\r");
    await app.shows("Omega then works in ~/work/shop");
    expect(app.openOtherFolderChat).not.toHaveBeenCalled();
    await pause(Math.max(CONSENT_SHORTCUT_ARM_MS, 1_100) + 100);
    await app.press("\r");
    await app.shows("That chat is open in another window.");
    expect(app.openOtherFolderChat.mock.calls).toEqual([[SHOP]]);
  });
});
