import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatSessionSummary } from "../session-controls.js";
import { liveSessionsDir } from "../live-sessions.js";
import { chatsOpenNow, lastChatOf, lastChatRow } from "./last-chat.js";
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
const lastChatName = (...from: Parameters<typeof lastChatOf>): string | undefined => lastChatOf(...from)?.name;

describe("the last chat of a folder", () => {
  it("is the one that was used last, by its title or its first message", () => {
    expect(lastChatName([chat("a", 3), chat("b", 9), chat("c", 5)], NONE)).toBe("question b");
    expect(lastChatName([chat("a", 3), chat("b", 9, { title: "Fix the login" })], NONE)).toBe(
      "Fix the login",
    );
  });

  it("is named by what was done last in it, and never by \"go on\"", () => {
    const evening = { firstMessage: "create me a game like gta" };
    const last = (lastMessage: string): string | undefined =>
      lastChatName([chat("a", 3, { ...evening, lastMessage })], NONE);
    expect(last("now please make a page with a quiz about notes")).toBe("make a page with a quiz about notes");
    expect(last("go on")).toBe("create me a game like gta");
    expect(last("my password is hunter2")).toBe("my password");
    expect(lastChatName([chat("a", 3, { ...evening, title: "Evening" })], NONE)).toBe("Evening");
  });

  it("says of one that was closed in the middle that it is not finished, and what Enter does", () => {
    const cut = { firstMessage: "a game", lastMessage: "now a quiz page", wasCutOff: true as const };
    expect(lastChatOf([chat("a", 3, cut)], NONE)).toEqual({ id: "a", name: "a quiz page", wasCutOff: true });
    // What is not finished is the message, whatever the chat is called.
    expect(lastChatName([chat("a", 3, { ...cut, title: "Evening" })], NONE)).toBe("a quiz page");
    expect(lastChatRow({ name: "a quiz page", wasCutOff: true }, 100)).toBe("Not finished: a quiz page · Enter opens it");
    expect(lastChatRow({ name: "a quiz page", wasCutOff: true }, 100, true)).toBe("Not finished: a quiz page · Enter goes on");
    expect(lastChatRow({ name: "", wasCutOff: true }, 100)).toBe("Your last message is not finished · Enter opens it");
    expect(cells(lastChatRow({ name: "word ".repeat(30), wasCutOff: true }, 40))).toBeLessThanOrEqual(40);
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
    expect(lastChatRow({ name: "What does this project do?", wasCutOff: false }, 100)).toBe(
      "Last chat: What does this project do? · /resume",
    );
    for (const width of [40, 60, 100]) {
      const row = lastChatRow({ name: "プロジェクト ".repeat(30), wasCutOff: false }, width);
      expect(cells(row)).toBeLessThanOrEqual(width);
      expect(row).toMatch(/^Last chat: .*… · \/resume$/u);
    }
    expect(lastChatName([chat("a", 1, { firstMessage: "a\u001b[31mb\nc\u202e  d" })], NONE)).toBe("ab");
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
