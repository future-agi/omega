import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatSessionSummary } from "../session-controls.js";
import { liveSessionsDir } from "../live-sessions.js";
import { chatsOpenNow, lastChatName, lastChatRow } from "./last-chat.js";
import { startNews } from "./start-news.js";
import { cells } from "./step-words.js";

const chat = (
  id: string,
  day: number,
  more: Partial<ChatSessionSummary> = {},
): ChatSessionSummary => ({
  id,
  turns: 2,
  current: false,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`,
  firstMessage: `question ${id}`,
  ...more,
});
const NONE: ReadonlySet<string> = new Set();

describe("the last chat of a folder", () => {
  it("is the one that was used last, by its title or its first message", () => {
    expect(lastChatName([chat("a", 3), chat("b", 9), chat("c", 5)], NONE)).toBe("question b");
    expect(lastChatName([chat("a", 3), chat("b", 9, { title: "Fix the login" })], NONE)).toBe(
      "Fix the login",
    );
  });

  it("is never this chat, one without a message, or one that is open in another window", () => {
    const chats = [
      chat("now", 20, { current: true }),
      chat("empty", 19, { turns: 0, firstMessage: "" }),
      chat("open", 18),
      chat("left", 17),
    ];
    expect(lastChatName(chats, new Set(["open"]))).toBe("question left");
    expect(lastChatName(chats.slice(0, 2), NONE)).toBeUndefined();
    expect(lastChatName([], NONE)).toBeUndefined();
  });

  it("is one clean row in every width, and never loses the way back", () => {
    expect(lastChatRow("What does this project do?", 100)).toBe(
      "Last chat: What does this project do? · /resume",
    );
    for (const width of [40, 60, 100]) {
      const row = lastChatRow("プロジェクト ".repeat(30), width);
      expect(cells(row)).toBeLessThanOrEqual(width);
      expect(row).toMatch(/^Last chat: .*… · \/resume$/u);
    }
    expect(lastChatName([chat("a", 1, { firstMessage: "a\u001b[31mb\nc\u202e  d" })], NONE)).toBe(
      "ab c d",
    );
  });
});

describe("which start names it", () => {
  const homes: string[] = [];
  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });
  const env = (): NodeJS.ProcessEnv => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-last-chat-"));
    homes.push(home);
    return { HOME: home, OMEGA_HOME: home };
  };

  it("is a new chat only, not one that is opened by name or begins with a prompt", () => {
    expect(startNews(env(), []).namesLastChat).toBe(true);
    expect(startNews(env(), ["--model", "x"]).namesLastChat).toBe(true);
    for (const args of [
      ["--continue"],
      ["-c"],
      ["--continue=fix"],
      ["--resume"],
      ["--session", "chat-1"],
      ["--session=chat-1"],
    ]) {
      expect(startNews(env(), args).namesLastChat, args.join(" ")).toBe(false);
    }
  });

  it("knows the chats that a window has open now, and none where that cannot be read", () => {
    const here = env();
    expect(chatsOpenNow(here).size).toBe(0);
    const folder = liveSessionsDir(here);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, `${process.pid}.json`), "not json");
    expect(chatsOpenNow(here).size).toBe(0);
  });
});
