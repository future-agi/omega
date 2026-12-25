import { describe, expect, it } from "vitest";
import { renderToString } from "ink";
import { MessageLine } from "./MessageLine.js";
import { Transcript } from "./Transcript.js";
import { forgeTuiTheme, plainTuiTheme } from "../theme.js";
import type { TuiMessage } from "../types.js";

const picture = { id: 0x010203, columns: 40, rows: 10 };
const toolText: TuiMessage = {
  id: "view",
  role: "tool",
  text: "",
  tool: { name: "view_image", state: "ok", detail: "shot.png", output: "done", elapsedMs: 50 },
};
const tool: TuiMessage = { ...toolText, tool: { ...toolText.tool!, picture } };
const attachedText: TuiMessage = { id: "attached", role: "system", text: "[image: shot.png]" };
const attached: TuiMessage = { ...attachedText, picture };
const plain = (frame: string): string[] => frame.replace(/\u001b\[[0-9;]*m/gu, "").split("\n");
const cells = (line: string): number => [...line].filter((char) => char === "\u{10EEEE}").length;

describe("a picture in the transcript", () => {
  it("has rows of its own inside the tool card, below the header and above the result", () => {
    const lines = plain(
      renderToString(<MessageLine theme={forgeTuiTheme} message={tool} columns={80} />, {
        columns: 80,
      }),
    );
    const drawn = lines.flatMap((line, at) => (cells(line) > 0 ? [at] : []));
    expect(drawn).toHaveLength(10);
    expect(drawn.at(-1)! - drawn[0]!).toBe(9);
    expect(drawn.every((at) => cells(lines[at]!) === 40)).toBe(true);
    // Nothing but the frame of the card shares a row with the picture.
    expect(
      drawn.every((at) => /^\s*│\s+│\s*$/u.test(lines[at]!.replace(/\u{10EEEE}\p{M}{3}/gu, ""))),
    ).toBe(true);
    expect(lines.findIndex((line) => line.includes("shot.png"))).toBeLessThan(drawn[0]!);
    expect(lines.findIndex((line) => line.includes("done"))).toBeGreaterThan(drawn.at(-1)!);
  });

  it("stands below the line that names an attached file", () => {
    const lines = plain(
      renderToString(<MessageLine theme={plainTuiTheme} message={attached} columns={80} />, {
        columns: 80,
      }),
    );
    const named = lines.findIndex((line) => line.includes("[image: shot.png]"));
    expect(named).toBeGreaterThanOrEqual(0);
    expect(lines.slice(named + 1, named + 11).map(cells)).toEqual(
      Array.from({ length: 10 }, () => 40),
    );
  });

  it.each([
    ["tool card", tool, toolText, 45, 46],
    ["attached file", attached, attachedText, 41, 42],
  ] as const)(
    "leaves no empty rows in a window that is too narrow: %s",
    (_name, message, text, narrow, wide) => {
      const height = (value: TuiMessage, columns: number) =>
        plain(
          renderToString(<MessageLine theme={plainTuiTheme} message={value} columns={columns} />, {
            columns,
          }),
        ).length;
      expect(height(message, narrow)).toBe(height(text, narrow));
      expect(height(message, wide)).toBe(height(text, wide) + 10);
    },
  );

  it("does not run into the messages around it", () => {
    const frame = renderToString(
      <Transcript
        theme={plainTuiTheme}
        columns={80}
        messages={[
          { id: "u", role: "user", text: "look at it" },
          attached,
          tool,
          { id: "a", role: "assistant", text: "A chart." },
        ]}
      />,
      { columns: 80 },
    );
    const lines = plain(frame);
    expect(lines.filter((line) => cells(line) > 0)).toHaveLength(20);
    for (const text of ["look at it", "[image: shot.png]", "View Image", "A chart."]) {
      expect(lines.filter((line) => line.includes(text) && cells(line) === 0)).toHaveLength(1);
    }
  });
});
