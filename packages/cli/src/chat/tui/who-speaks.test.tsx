/** The star of Omega stands once in a turn, beside the first thing that is really drawn; while it is written it is beside the live row. */
import { Box, renderToString } from "ink";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { MessageLine, hasNoRow } from "./components/MessageLine.js";
import { StreamingAssistant } from "./components/StreamingAssistant.js";
import { plainTuiTheme } from "./theme.js";
import type { TuiMessage } from "./types.js";
import { omegaBegins, timeSaid } from "./who-speaks.js";

afterEach(cleanup);

let made = 0;
const row = (
  role: TuiMessage["role"],
  text: string,
  more: Partial<TuiMessage> = {},
): TuiMessage => ({ id: `m${(made += 1)}`, role, text, ...more });
const TOOL = { name: "read_file", state: "ok", detail: "src/cart.js" } as const;
const isDrawn = (message: TuiMessage): boolean => !hasNoRow(message);
const drawChat = (messages: readonly TuiMessage[], columns = 100): string => {
  const begins = omegaBegins(messages, isDrawn);
  return renderToString(
    <Box flexDirection="column">
      {messages.map((message) => (
        <MessageLine
          key={message.id}
          theme={plainTuiTheme}
          message={message}
          columns={columns}
          beginsOmega={begins.has(message)}
        />
      ))}
    </Box>,
    { columns },
  );
};

describe("the star of Omega", () => {
  it("stands once in a turn, beside the first step or answer, and again after the person spoke", () => {
    const messages = [
      row("system", "a notice of the start"),
      row("user", "why is it slow?"),
      row("tool", "", { tool: TOOL }),
      row("assistant", "Because of the cart."),
      row("user", "and the mail?"),
      row("assistant", "It can wait."),
      row("assistant", "Shall I?"),
    ];
    expect([...omegaBegins(messages, isDrawn)]).toEqual([messages[2], messages[5]]);
    expect(drawChat(messages).match(/✦/gu)).toHaveLength(2);
  });

  it("waits for a row that is drawn", () => {
    const hidden = row("system", "nothing of this is said", { id: "start-safety-1" });
    const messages = [row("user", "hi"), hidden, row("assistant", "Hello.")];
    expect(hasNoRow(hidden)).toBe(true);
    expect([...omegaBegins(messages, isDrawn)]).toEqual([messages[2]]);
    // What the start had to say can come behind the person's first message, too: it is no answer.
    const late = row("system", "This folder is trusted.", { id: "before-chat-1" });
    const [asked, answer] = [row("user", "hi"), row("assistant", "Hello.")];
    expect([...omegaBegins([asked, late, answer], isDrawn)]).toEqual([answer]);
  });

  it("also stands beside an answer that nobody asked for, and not beside a notice", () => {
    const [notice, answer] = [row("system", "a notice"), row("assistant", "Welcome back.")];
    expect([...omegaBegins([notice, answer], isDrawn)]).toEqual([answer]);
    // The answer of a command is Omega's.
    const [asked, said] = [row("user", "/mode plan"), row("system", "Omega now only plans.")];
    expect([...omegaBegins([asked, said], isDrawn)]).toEqual([said]);
  });

  it.each([80, 100, 140])("%i columns: it stands beside the first row, of a sentence, of steps and of code, and takes no row", (columns) => {
    const rowsOf = (message: TuiMessage): string[] =>
      drawChat([row("user", "go"), message], columns)
        .split("\n")
        .slice(2)
        .map((line) => line.trimEnd());
    expect(rowsOf(row("assistant", "Done."))).toEqual(["", "  ✦ Done."]);
    expect(rowsOf(row("tool", "", { tool: TOOL })).slice(0, 2)).toEqual(["", expect.stringMatching(/^ {2}✦ \S/u)]);
    expect(rowsOf(row("assistant", "```\nnpm test\n```"))).toEqual(["", "  ✦ npm test"]);
  });

  it("never stands beside an empty row, whatever Omega says first", () => {
    const first: readonly TuiMessage[] = [
      row("assistant", "Done."),
      row("system", "Omega asks before it edits files. Commands can also change files outside this folder.", { id: "start-safety-2" }),
      row("system", "A sentence of the start.", { id: "before-chat-1" }),
      row("tool", "", { tool: { name: "shell", state: "failed", detail: "npm test", output: "one\ntwo" } }),
      row("tool", "", { toolGroup: [TOOL, { ...TOOL, state: "failed", output: "no such file" }] }),
    ];
    for (const columns of [60, 80, 100, 160])
      for (const message of first) {
        const picture = renderToString(
          <MessageLine theme={plainTuiTheme} message={message} columns={columns} fullscreen beginsOmega />,
          { columns },
        );
        const star = picture.split("\n").find((line) => line.includes("✦"));
        expect(star, `${columns} ${message.id}\n${picture}`).toMatch(/✦ \S/u);
      }
  });

  it.each([100, 60, 40])(
    "%i columns: while it is written the answer stands where it will stand",
    (columns) => {
      const text = "The order is saved before the mail goes out, so the mail can wait.\n";
      const { lastFrame } = render(
        <StreamingAssistant
          theme={plainTuiTheme}
          streamingText={text}
          tools={[]}
          columns={columns}
          activityLine
        />,
      );
      const settled = renderToString(
        <MessageLine
          theme={plainTuiTheme}
          message={row("assistant", text)}
          columns={columns}
          beginsOmega
        />,
        { columns },
      );
      const lines = (frame: string): string[] =>
        frame
          .trimEnd()
          .split("\n")
          .map((line) => line.trimEnd());
      // Only the star is missing: while Omega works it is beside the live row.
      expect(lines(lastFrame() ?? "").slice(0, lines(settled).length)).toEqual(
        lines(settled.replace("✦", " ")),
      );
      expect(settled).toContain("✦");
      expect(lastFrame()).not.toContain("✦");
    },
  );

  it("the running answer never takes more rows than it may", () => {
    const text = `${Array.from({ length: 40 }, (_, line) => `line ${line}`).join("\n\n")}\n`;
    for (const maxRows of [3, 5, 6, 8, 12, 20]) {
      const { lastFrame, unmount } = render(
        <StreamingAssistant
          theme={plainTuiTheme}
          streamingText={text}
          tools={[]}
          columns={60}
          maxRows={maxRows}
          activityLine
        />,
      );
      expect((lastFrame() ?? "").split("\n").length, `${maxRows} rows`).toBeLessThanOrEqual(
        maxRows,
      );
      unmount();
    }
  });
});

describe("when something was said", () => {
  const at = (...day: Parameters<typeof Date.UTC>): number =>
    new Date(...(day as [number, number, number, number, number])).getTime();
  it("is the hour today, with the day before that", () => {
    const now = at(2026, 11, 27, 9, 0);
    expect(timeSaid(at(2026, 11, 27, 8, 5), now)).toBe("08:05");
    expect(timeSaid(at(2026, 11, 26, 21, 37), now)).toBe("26 Dec, 21:37");
    expect(timeSaid(at(2025, 0, 2, 0, 0), now)).toBe("2 Jan 2025, 00:00");
    expect(timeSaid(undefined, now)).toBeUndefined();
    expect(timeSaid(Number.NaN, now)).toBeUndefined();
  });
});
