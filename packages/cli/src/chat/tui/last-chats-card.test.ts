import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { ChatSessionSummary } from "../session-controls.js";
import { cardFitsBeside, chatsAtStart } from "./components/Branding.js";
import { chatsForCard } from "./last-chat.js";
import { allChatsWords, cardPlace, mayHaveChats, sizeSaid, whenSaid } from "./last-chats-card.js";
import { rowsOfStart, starSize } from "./start-picture.js";
import type { StarSize } from "./start-star.js";

const NOW = new Date(2026, 11, 27, 9, 5);
const at = (...parts: [number, number, number, number, number]): string =>
  new Date(...parts).toISOString();
const NONE: ReadonlySet<string> = new Set();
const chat = (
  id: string,
  day: number,
  more: Partial<ChatSessionSummary> = {},
): ChatSessionSummary => ({
  id,
  turns: 2,
  current: false,
  createdAt: at(2026, 11, 1, 8, 0),
  updatedAt: at(2026, 11, day, 8, 0),
  firstMessage: `question ${id}`,
  ...more,
});

describe("the day of a chat", () => {
  it("is said as people say it", () => {
    expect(whenSaid(at(2026, 11, 27, 0, 0), NOW)).toBe("today");
    expect(whenSaid(at(2026, 11, 26, 23, 59), NOW)).toBe("yesterday");
    expect(whenSaid(at(2026, 11, 22, 11, 20), NOW)).toBe("Tuesday");
    expect(whenSaid(at(2026, 11, 20, 11, 20), NOW)).toBe("20 Dec");
    expect(whenSaid(at(2025, 11, 14, 11, 20), NOW)).toBe("14 Dec 2025");
    // The clock of another computer can be ahead.
    expect(whenSaid(at(2026, 11, 28, 11, 20), NOW)).toBe("28 Dec");
    expect(whenSaid("no time", NOW)).toBeUndefined();
    expect(whenSaid(undefined, NOW)).toBeUndefined();
  });
});

describe("the last chats of a folder", () => {
  it("are the four newest that no other window has open, and how many there are", () => {
    const card = chatsForCard(
      [
        chat("a", 3),
        chat("b", 9, { wasCutOff: true }),
        chat("open", 20),
        chat("c", 5),
        chat("d", 1),
        chat("now", 21, { current: true }),
      ],
      new Set(["open"]),
      NOW,
    );
    expect(card).toEqual({
      total: 4,
      chats: [
        { id: "b", name: "question b", wasCutOff: true, size: "2 messages", when: "9 Dec" },
        { id: "c", name: "question c", wasCutOff: false, size: "2 messages", when: "5 Dec" },
        { id: "a", name: "question a", wasCutOff: false, size: "2 messages", when: "3 Dec" },
        { id: "d", name: "question d", wasCutOff: false, size: "2 messages", when: "1 Dec" },
      ],
    });
    expect(allChatsWords(card!.total)).toBe("All 4 chats");
    expect(allChatsWords(4, 4)).toBe("All chats");
    expect(allChatsWords(5, 4)).toBe("All 5 chats");
    expect(allChatsWords(2)).toBe("All chats");
    expect(chatsForCard([chat("now", 21, { current: true })], NONE)).toBeUndefined();
  });

  it("say nothing that is not known", () => {
    expect(sizeSaid({ turns: 1 })).toBe("1 message");
    expect(sizeSaid({ turns: 0, turnsUnknown: true })).toBeUndefined();
  });

  it("are looked for only where chats were ever kept", () => {
    const folder = mkdtempSync(path.join(tmpdir(), "omega-card-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    expect(mayHaveChats(folder)).toBe(false);
    mkdirSync(path.join(folder, ".omega", "chat-sessions.v2"), { recursive: true });
    expect(mayHaveChats(folder)).toBe(true);
    expect(mayHaveChats(path.join(folder, "gone"))).toBe(false);
  });
});

describe("the place of the card", () => {
  const place = (
    columns: number,
    rows: number,
    more: Partial<Parameters<typeof cardPlace>[0]> = {},
    news: readonly string[] = [],
  ) => {
    const size = "size" in more ? more.size : ("small" as const);
    return cardPlace({
      size,
      columns,
      rows,
      fitsBeside: cardFitsBeside(size, columns, news),
      ...more,
    });
  };

  it("is beside the star where that is drawn again with the box, and else one row", () => {
    expect(place(200, 50)).toBe("beside");
    expect(place(100, 36)).toBe("beside");
    expect(place(80, 36)).toBe("beside");
    expect(place(100, 33)).toBe("row"); // the star was printed there
    expect(place(70, 36)).toBe("row");
    expect(place(70, 42)).toBe("above");
  });

  it("is over the box without a star, where a menu has room too", () => {
    expect(place(80, 30, { size: undefined })).toBe("above");
    expect(place(80, 29, { size: undefined })).toBe("row");
    expect(place(49, 50, { size: undefined })).toBe("row");
  });

  it("is beside the star or below it on the full-screen start, with as many chats as have room", () => {
    const at = (
      columns: number,
      rows: number,
      size: StarSize | undefined,
      news: readonly string[] = [],
    ) => {
      const { place, chats, isAiry } = chatsAtStart({ size, columns, rows, news });
      return `${place} ${chats}${isAiry ? " airy" : ""}`;
    };
    expect(at(200, 50, "large")).toBe("beside 4 airy");
    expect(at(150, 40, "large")).toBe("beside 4 airy");
    expect(at(120, 34, "small")).toBe("beside 4");
    expect(at(100, 30, "small")).toBe("beside 4");
    expect(at(80, 24, "small")).toBe("beside 4");
    expect(at(80, 24, "small", ["one", "two", "three"])).toBe("beside 4");
    expect(at(80, 21, "small", ["one", "two", "three"])).toBe("beside 3"); // the news need the rows
    expect(at(60, 30, "small")).toBe("below 4");
    expect(at(60, 26, "small")).toBe("below 2");
    expect(at(60, 25, "small")).toBe("row 0");
    expect(at(80, 24, undefined)).toBe("below 4");
    expect(at(49, 50, undefined)).toBe("row 0");
  });

  it("never lets the start reach the rows over the message box", () => {
    const news = [[], ["one"], ["one", "two", "three"]];
    for (let rows = 12; rows <= 60; rows += 1)
      for (let columns = 40; columns <= 240; columns += 5)
        for (const lines of news) {
          const size = starSize(columns, rows);
          const { place, chats, isAiry } = chatsAtStart({ size, columns, rows, news: lines });
          if (place === "row") continue;
          // Whose it is, what answers and where; beside the small star two rows have to do where something is new.
          const facts = size === "small" && lines.length > 0 ? 2 : 5;
          const words = facts + (lines.length === 0 ? 0 : lines.length + 3);
          const card = isAiry ? 2 * chats + 6 : chats + 3;
          const above = place === "beside" || size === undefined ? words : 13;
          const free = rowsOfStart(size, columns, rows) + 2; // the row over the box is not there then
          expect(
            above + 1 + card - 2,
            `${columns}x${rows} ${lines.length} ${place} ${chats}`,
          ).toBeLessThanOrEqual(free);
        }
  });

  it("is never beside words that need the room", () => {
    const news = ["one", "two", "three"];
    expect(cardFitsBeside("small", 200, news)).toBe(false);
    expect(cardFitsBeside("large", 200, news)).toBe(true);
    expect(cardFitsBeside(undefined, 200, [])).toBe(false);
  });
});
