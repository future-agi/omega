import { describe, expect, it } from "vitest";
import { belowLine, ChatScroll, estimateMessageLines, newBelow, RUNNING_ANSWER, type DrawnItem } from "./fullscreen-scroll.js";
import type { TuiMessage } from "./types.js";

const msg = (id: string, role: TuiMessage["role"], text: string): TuiMessage => ({ id, role, text });
const KEY = "80:compact";

/** A chat whose messages really are as high as `rows` says, laid out the way the hook does it. */
class Page {
  readonly scroll: ChatScroll;
  running = 0;
  top = 0;
  drawn: DrawnItem[] = [];
  columnRows = 0;
  messages: TuiMessage[] = [];
  rows = new Map<string, number>();
  constructor(readonly view: number) {
    this.scroll = new ChatScroll(view);
  }
  add(id: string, rows: number, role: TuiMessage["role"] = "assistant"): this {
    this.messages = [...this.messages, msg(id, role, id)];
    this.rows.set(id, rows);
    return this;
  }
  /** Frames until nothing more is asked for. */
  frame(columns = 80): this {
    for (let round = 0; round < 8; round += 1) {
      this.scroll.setMessages(this.messages, columns, "compact");
      const { start, end, gap } = this.scroll.window();
      let top = 0;
      this.drawn = [];
      for (const message of this.messages.slice(start, end)) {
        this.drawn.push({ id: message.id, top, rows: this.rows.get(message.id)! });
        top += this.rows.get(message.id)!;
      }
      top += gap;
      this.drawn.push({ id: RUNNING_ANSWER, top, rows: this.running });
      const free = this.scroll.atEnd ? this.view : this.view - 1;
      this.columnRows = top + this.running;
      this.top = this.scroll.layout(this.drawn, this.columnRows, this.view, free);
      const next = this.scroll.window();
      if (next.start >= start && next.end <= end && this.scroll.atEnd === (free === this.view)) return this;
    }
    throw new Error("never settles");
  }
  /** The row that stands at the top of the window: "<message>:<its row>". */
  firstRow(): string {
    const item = this.drawn.filter((one) => one.top + this.top <= 0 && one.rows > 0).at(-1)!;
    return `${item.id}:${-(item.top + this.top)}`;
  }
}

describe("ChatScroll", () => {
  it("stands at the end of a chat that fits, and does not scroll", () => {
    const page = new Page(20).add("a", 3).add("b", 5).frame();
    expect(page.top).toBe(12);
    page.scroll.scrollBy(3);
    expect(page.frame().scroll.atEnd).toBe(true);
    expect(newBelow(page.scroll)).toBeUndefined();
  });

  it("scrolls one tall answer row by row, from its last row to its first, and back to the end", () => {
    const page = new Page(10).add("you", 2, "user").add("tall", 40).frame();
    expect(page.firstRow()).toBe("tall:30");
    const seen: string[] = [];
    for (let step = 0; step < 32; step += 1) {
      page.scroll.scrollBy(1);
      seen.push(page.frame().firstRow());
    }
    expect(seen).toEqual([...Array.from({ length: 30 }, (_, row) => `tall:${29 - row}`), "you:1", "you:0"]);
    page.scroll.scrollBy(5);
    expect(page.frame().firstRow()).toBe("you:0");
    page.scroll.scrollBy(-31);
    expect(page.frame().firstRow()).toBe("tall:29");
    page.scroll.scrollBy(-1);
    expect(page.frame().scroll.atEnd).toBe(true);
  });

  it("draws only what is around the window, however far up and however long the chat", () => {
    const page = new Page(20);
    for (let i = 0; i < 2000; i += 1) page.add(`m${i}`, 4);
    page.frame();
    for (const rows of [0, 20, 400, 3000]) {
      page.scroll.scrollBy(rows);
      page.frame();
      expect(page.drawn.reduce((sum, item) => sum + item.rows, 0), `${rows} rows up`).toBeLessThanOrEqual(5 * 20);
    }
  });

  it("keeps the row that is read when messages come, grow, and turn out higher than expected", () => {
    const page = new Page(10).add("a", 30).add("b", 30).frame();
    page.scroll.scrollBy(25);
    const place = page.frame().firstRow();
    page.add("late", 77).frame();
    expect(page.firstRow()).toBe(place);
    page.running = 9;
    expect(page.frame().firstRow()).toBe(place);
    page.rows.set("b", 55);
    expect(page.frame().firstRow()).toBe(place);
  });

  it("goes on at the same row when the answer one reads in is finished", () => {
    const page = new Page(10).add("you", 3, "user");
    page.running = 40;
    page.frame();
    page.scroll.scrollBy(12);
    expect(page.frame().firstRow()).toBe(`${RUNNING_ANSWER}:18`);
    page.running = 60;
    expect(page.frame().firstRow()).toBe(`${RUNNING_ANSWER}:18`);
    // A row about a step comes in the same render, above the answer.
    page.running = 0;
    page.add("steps", 2, "system").add("answer", 60);
    expect(page.frame().firstRow()).toBe("answer:18");
  });

  it("follows the running answer at the end, also when it is finished", () => {
    const page = new Page(10).add("you", 3, "user");
    for (page.running = 1; page.running < 30; page.running += 1) {
      page.frame();
      expect(page.top + page.columnRows, "the newest row is the last one of the window").toBe(10);
    }
    page.running = 0;
    page.add("answer", 29).frame();
    expect(page.scroll.atEnd).toBe(true);
    expect(page.firstRow()).toBe("answer:19");
  });

  it("says how many rows came since the end was left", () => {
    const page = new Page(10).add("a", 50);
    page.running = 5;
    page.frame();
    page.scroll.scrollBy(20);
    page.frame();
    expect(newBelow(page.scroll)).toBe("");
    page.running = 6;
    page.frame();
    expect(newBelow(page.scroll)).toBe("1 new line");
    page.running = 8;
    page.frame();
    page.running = 0; // finished out of sight: 3 of its rows are new, and those of the next message
    page.add("answer", 8).add("next", 3, "user").frame();
    expect(newBelow(page.scroll)).toBe("6 new lines");
    page.scroll.toEnd();
    expect(newBelow(page.frame().scroll)).toBeUndefined();
  });

  it("names Enter only while nothing stands in the message box: it would send that", () => {
    expect(belowLine("3 new lines", "Enter")).toBe("3 new lines · Enter goes down");
    expect(belowLine("3 new lines", "End")).toBe("3 new lines · End goes down");
    expect(belowLine("", "End")).toBe("End goes down");
    expect(belowLine("", "Esc", "Ctrl+F")).toBe("Esc goes down · Ctrl+F finds words");
  });

  it("names no key while a question has the keys: Enter would answer it", () => {
    expect(belowLine("3 new lines", "none")).toBe("3 new lines below");
    expect(belowLine("", "none", "Ctrl+F")).toBe("More below");
  });

  it("finds the same words again in another width", () => {
    const page = new Page(10).add("a", 40).add("b", 40).frame();
    page.scroll.scrollBy(50);
    expect(page.frame().firstRow()).toBe("a:20");
    page.rows.set("a", 80);
    page.rows.set("b", 80);
    expect(page.frame(40).firstRow()).toBe("a:40");
  });

  it("goes to the nearest older message when the one that is read is gone", () => {
    const page = new Page(10).add("a", 20).add("b", 20).add("c", 20).frame();
    page.scroll.scrollBy(25);
    expect(page.frame().firstRow()).toBe("b:5");
    page.messages = page.messages.filter((message) => message.id !== "b");
    expect(page.frame().firstRow()).toBe("a:0");
    page.messages = [];
    page.add("new", 3);
    expect(page.frame().scroll.atEnd).toBe(true);
  });
});

describe("estimateMessageLines", () => {
  it("a tool card with output costs more than a short text", () => {
    const tool: TuiMessage = { id: "t", role: "tool", text: "", tool: { name: "shell", state: "ok", output: "a\nb\nc\nd" } as TuiMessage["tool"] & object };
    expect(estimateMessageLines(tool)).toBeGreaterThan(estimateMessageLines(msg("x", "user", "hi")));
  });
  it("counts wrapped rows in a narrow window", () => {
    expect(estimateMessageLines(msg("x", "user", "word ".repeat(40)), 40)).toBeGreaterThan(estimateMessageLines(msg("x", "user", "word ".repeat(40)), 200));
  });
});
