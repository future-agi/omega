/**
 * A plugin must never be installed by an answer to a screen that did not show it: whatever the window's size, and however it
 * changes while the question is open, every row of the preview is on the screen while Omega waits, before a yes counts. The
 * screen is read from a headless terminal: first with a made answer, then with the real CLI in a real pseudo-terminal.
 */
import { Terminal } from "@xterm/headless";
import { describe, expect, it } from "vitest";
import {
  CASES,
  compact,
  drive,
  inPseudoTerminal,
  READ_AGAIN,
  read,
  TALL,
  visible,
  write,
} from "./consent-question.test-helper.js";
import { CONSENT_SCROLL_UP } from "./consent-text.js";
import { askAfterReading } from "./plugin-server-preview.js";

describe("a text on a screen of any size", { timeout: 100_000 }, () => {
  const long = Array.from({ length: 40 }, (_, i) => `row ${i} ${"word ".repeat(i % 9)}end`);
  const TEXTS: readonly (readonly [string, string])[] = [
    ["short lines", long.join("\n")],
    ["one long line", `start ${"x".repeat(1_500)} end`],
    ["wide characters", "\u6771\u4eac ".repeat(200)],
    ["emoji and accents", "\u{1f680}\u00e9\u00b1 ".repeat(150)],
  ];
  it.each(TEXTS)("%s: every row is on the screen while Omega waits", async (_name, text) => {
    for (const question of ["Install a@1.0.0?", `Install acme.${"n".repeat(58)}@1.0.0?`]) {
      for (const columns of [20, 33, 40, 61, 80, 200]) {
        for (const rows of [8, 12, 24, 25, 60]) {
          const terminal = new Terminal({
            ...{ cols: columns, rows, allowProposedApi: true, convertEol: true },
          });
          const screens: string[][] = [];
          const shown: string[] = [];
          await askAfterReading({
            text,
            question: `${question} [y/N] `,
            screen: { columns, rows },
            write: (chunk) => void shown.push(chunk),
            readAnswer: async (asked) => {
              await write(terminal, `${shown.splice(0).join("")}${asked}`);
              screens.push(visible(terminal));
              await write(terminal, "\r\n");
              return "";
            },
          });
          expect(read(screens), `${columns}x${rows}`).toBe(compact(text));
          terminal.dispose();
        }
      }
    }
  });
});

inPseudoTerminal(() => {
  it("a terminal that gives no size: says to scroll up", async () => {
    const { raw } = await drive(CASES[0]!, [0, 0], []);
    expect(compact(raw)).toContain(compact(CONSENT_SCROLL_UP));
  }, 100_000);

  it("text typed before the window changed does not answer the question asked after it", async () => {
    const before = await drive(
      CASES[1]!,
      [80, 40],
      [["send", "y"], TALL, ...READ_AGAIN, ["send", "\\r"], ["wait", "ended with", 30]],
    );
    expect(before.raw).toContain("Nothing was installed.");
    expect(before.installed).toBe(false);
    const after = await drive(
      CASES[1]!,
      [80, 40],
      [
        ["resize", 80, 12],
        ...READ_AGAIN,
        ["send", "y\\r"],
        ["wait", "Installed acme.fmt@1.0.0", 30],
      ],
    );
    expect(after.installed).toBe(true);
  }, 200_000);

  it.each([20, 50, 100, 140])(
    "a key typed %d ms after the window changed does not answer the question asked after it",
    async (ms) => {
      const typed = await drive(
        CASES[1]!,
        [80, 40],
        [
          TALL,
          ["sleep", ms / 1000],
          ["send", "y"],
          ...READ_AGAIN,
          ["send", "\\r"],
          ["wait", "ended with", 30],
        ],
      );
      expect(typed.raw).toContain("Nothing was installed.");
      expect(typed.installed).toBe(false);
    },
    100_000,
  );
});
