/** Omega's star and the first thing it says after it: beside each other in an ordinary and a wide window, below its name in a narrow one, in both views. */
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { defaultTuiTheme } from "../theme.js";
import type { TuiMessage } from "../types.js";
import { MessageLine } from "./MessageLine.js";

const VERBOSE_ROWS = 1000;
/** Too narrow for a column of its own for the star. */
const NARROW = 36;

function drawn(
  message: TuiMessage,
  columns: number,
  outputMax?: number,
  fullscreen = true,
): string[] {
  const app = render(
    <MessageLine
      theme={defaultTuiTheme}
      message={message}
      columns={columns}
      beginsOmega
      fullscreen={fullscreen}
      {...(outputMax === undefined ? {} : { outputMax })}
    />,
  );
  const rows = (app.lastFrame() ?? "").split("\n");
  app.unmount();
  return rows;
}
const rowsOf = (...asked: Parameters<typeof drawn>): string[] =>
  drawn(...asked).map((row) => row.trim());

const tool = {
  name: "shell",
  state: "ok",
  detail: "ls",
  output: "a.txt\nb.txt",
  elapsedMs: 200,
} as const;
const FIRST: readonly (readonly [string, TuiMessage, string])[] = [
  [
    "a notice",
    { id: "sys-1", role: "system", text: "Omega now edits without asking." },
    "Omega now edits",
  ],
  ["a step with its output", { id: "t1", role: "tool", text: "ls", tool }, "Shell"],
  [
    "several steps",
    { id: "t2", role: "tool", text: "", toolGroup: [tool, { ...tool, detail: "ls src" }] },
    "Shell",
  ],
];

describe("the first row after the name of Omega", () => {
  for (const [what, message, words] of FIRST) {
    for (const columns of [80, 120])
      it(`stands beside the star at ${columns} columns, with every step open: ${what}`, () => {
        const named = rowsOf(message, columns, VERBOSE_ROWS).find((row) => row.includes("✦"));
        expect(named).toContain(words);
      });

    it(`keeps one empty row above the star: ${what}`, () => {
      expect(rowsOf(message, 120, VERBOSE_ROWS).findIndex((row) => row.includes("✦"))).toBe(1);
    });
  }

  const JSON_SAID: readonly (readonly [string, string, string])[] = [
    ["in one row", '{"status":"ready","model":"echo"}', '{"status"'],
    ["in several rows", '{\n  "status": "ready"\n}', "{"],
    ["below a sentence", 'Signed export\n{"status":"ready"}', "Signed export"],
  ];
  for (const [how, text, begin] of JSON_SAID)
    for (const outputMax of [undefined, VERBOSE_ROWS])
      for (const fullscreen of [true, false])
        it(`leaves JSON ${how} its own rows, so that it can be copied whole (${outputMax === undefined ? "quiet" : "every step open"}, ${fullscreen ? "full screen" : "ordinary chat"})`, () => {
          const said: TuiMessage = { id: "cmd-1", role: "system", text };
          const rows = drawn(said, 120, outputMax, fullscreen);
          const named = rows.findIndex((row) => row.includes("✦"));
          expect(rows[named]!.trim()).toBe("✦");
          expect(rows[named + 1]!.trimStart().startsWith(begin)).toBe(true);
        });

  it("has no star in a window without a column before the words, and loses no row for it", () => {
    for (const [, message, words] of FIRST) {
      const rows = rowsOf(message, NARROW, VERBOSE_ROWS);
      expect(rows.findIndex((row) => row.includes(words))).toBe(1);
      expect(rows.join("")).not.toContain("✦");
    }
  });
});
