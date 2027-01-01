import { render } from "ink-testing-library";
import { Box } from "ink";
import { describe, expect, it } from "vitest";
import { MessageLine } from "./components/MessageLine.js";
import { CHAT_START, ChatScroll, type DrawnItem } from "./fullscreen-scroll.js";
import { inPieces } from "./long-run.js";
import { defaultTuiTheme } from "./theme.js";
import type { TuiMessage } from "./types.js";

const run = (steps: number, id = "run", failed: readonly number[] = []): TuiMessage => ({
  id,
  role: "tool",
  text: "",
  toolGroup: Array.from({ length: steps }, (_, step) => ({
    name: "file_read",
    state: failed.includes(step) ? ("failed" as const) : ("ok" as const),
    detail: `src/part-${step}.ts`,
    summary: "2 lines",
    output: `first of ${step}\nsecond of ${step}`,
    elapsedMs: 100,
  })),
});
const said = (id: string): TuiMessage => ({ id, role: "assistant", text: `words of ${id}` });
const rowsOf = (messages: readonly TuiMessage[], outputMax?: number): string =>
  render(
    <Box flexDirection="column">
      {messages.map((message) => (
        <MessageLine
          key={message.id}
          theme={defaultTuiTheme}
          message={message}
          columns={100}
          fullscreen
          {...(outputMax === undefined ? {} : { outputMax })}
        />
      ))}
    </Box>,
  ).lastFrame() ?? "";

describe("a long run of steps in the full screen", () => {
  it("is drawn in pieces that hold every step once, in order", () => {
    const [long, other] = [run(401), said("a")];
    const pieces = inPieces([CHAT_START, long, other]);
    expect(pieces[0]).toBe(CHAT_START);
    expect(pieces.at(-1)).toBe(other);
    expect(pieces.slice(1, -1).flatMap(({ toolGroup }) => toolGroup)).toEqual(long.toolGroup);
    expect(Math.max(...pieces.map(({ toolGroup }) => toolGroup?.length ?? 0))).toBe(8);
    expect(new Set(pieces.map(({ id }) => id)).size).toBe(pieces.length);
    expect(pieces[1]!.id).toBe("run");
  });

  it("gives the same pieces again when something new stands below it", () => {
    const long = run(60);
    const [before, after] = [inPieces([long]), inPieces([long, said("a")])];
    expect(before.every((piece, at) => piece === after[at])).toBe(true);
  });

  it("stays one message while it is short, in the same list", () => {
    const messages = [run(24), said("a")];
    expect(inPieces(messages)).toBe(messages);
  });

  it("has the same rows in pieces as in one, with every step open", () => {
    const long = run(40, "run", [9]);
    const whole = rowsOf([long], 1000);
    expect(whole).toContain("second of 39");
    expect(rowsOf(inPieces([long]), 1000)).toBe(whole);
  });

  it("is one line when the steps are closed, with the count of all and of those that failed", () => {
    const line = rowsOf([run(400)]).trim();
    expect(line.split("\n")).toHaveLength(1);
    expect(line).toContain("400 files read");
    expect(line).not.toContain("failed");
    const withFailed = rowsOf([run(400, "run", [3, 200])]).trim();
    // What failed is never folded away with the rest.
    expect(withFailed.split("\n")[0]).toContain("2 failed");
    // A short one names its steps, as before.
    expect(rowsOf([run(3)])).toContain("src/part-2.ts");
  });

  it("keeps the place of who reads in the middle of it: at its line when the steps close, inside it when they open", () => {
    const chat = [said("before"), run(80), said("after")];
    const [open, scroll] = [inPieces(chat), new ChatScroll(20)];
    const show = (
      messages: readonly TuiMessage[],
      key: string,
      rows: number,
    ): string | undefined => {
      scroll.setMessages(messages, 100, key);
      const drawn: DrawnItem[] = messages.map(({ id }, at) => ({ id, top: at * rows, rows }));
      const top = scroll.layout(drawn, messages.length * rows, 20);
      return drawn.find((item) => item.top + item.rows + top > 0)?.id;
    };
    show(open, "verbose", 30);
    scroll.scrollBy(150);
    const inside = show(open, "verbose", 30);
    expect(inside).toMatch(/^run\/\d+$/u);
    const closed = [
      chat[0]!,
      chat[1]!,
      ...Array.from({ length: 20 }, (_, at) => said(`more-${at}`)),
    ];
    expect(show(closed, "compact", 3)).toBe("run");
    expect(show(inPieces(closed), "verbose", 30)).toBe("run");
  });

  it("reuses prior prefix pieces when messages are appended", () => {
    const longMsg = run(32);
    const first = [said("a"), longMsg];
    const firstPieces = inPieces(first);
    expect(inPieces(first)).toBe(firstPieces);
    const second = [...first, said("b")];
    const secondPieces = inPieces(second);
    expect(secondPieces.slice(0, firstPieces.length)).toEqual(firstPieces);
    expect(secondPieces.at(-1)).toBe(second.at(-1));
    const plain = [said("x"), said("y")];
    const plainNext = [...plain, said("z")];
    expect(inPieces(plain)).toBe(plain);
    expect(inPieces(plainNext)).toBe(plainNext);
  });
});
