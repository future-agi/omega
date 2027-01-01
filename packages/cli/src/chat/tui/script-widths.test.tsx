/**
 * Text of Hindi, Tamil and the other scripts of India in everything that has an edge: a card, a table, the input line, the
 * list of steps. Measured with 134 texts on 25 December 2026: tmux 3.4 and iTerm2 3.7.10 give a sign beside its letter a
 * cell of its own and a sign above or below it none; the console of Linux 7.0 gives neither one. The third terminal here is
 * an older one that knows no signs at all.
 */
import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/** Ink paints nothing interactive when it believes it runs in CI (read once at import): pin it off first. */
const savedCiEnv = vi.hoisted(() => {
  const saved = {
    CI: process.env.CI,
    CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION,
  };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return saved;
});

import { Terminal } from "@xterm/headless";
import { Box, Text, cellsAtMost, render as inkRender, useStdout } from "ink";
import type { ReactElement } from "react";
import stringWidth from "string-width";
import { cellRows, cellWidth, cutToCells, padToCells, tailOf } from "../cell-width.js";
import { ApprovalOverlay } from "./components/ApprovalOverlay.js";
import { Markdown } from "./components/Markdown.js";
import { composerVisualLines, displayWidth } from "./components/Composer.js";
import { cells, fit, spread } from "./step-words.js";
import { marginOf } from "./page.js";
import { defaultTuiTheme } from "./theme.js";
import { wrapPagerLines } from "./transcript-source.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** What tmux and iTerm2 both moved the cursor by. */
const MEASURED: Readonly<Record<string, number>> = {
  कि: 2,
  कु: 1,
  क्: 1,
  क्ष: 2,
  क्षि: 3,
  हिन्दी: 5,
  नमस्ते: 4,
  स्त्री: 4,
  विश्वविद्यालय: 11,
  "मेरी फ़ाइल को ठीक करें और परीक्षण चलाएँ": 33,
  বাংলা: 5,
  ਪੰਜਾਬੀ: 5,
  ગુજરાતી: 6,
  ଓଡ଼ିଆ: 3,
  தமிழ்: 4,
  கொ: 2,
  "கோப்பைச் சரிசெய்து சோதனையை இயக்கு": 29,
  తెలుగు: 5,
  ಕನ್ನಡ: 4,
  മലയാളം: 6,
  සිංහල: 4,
  ภาษาไทย: 7,
  น้ำ: 2,
  "ဖိုင်ကို ပြင်ပါ": 9,
  世界: 4,
  // Korean as the names of files on a Mac hold it, in parts
  ["안녕하세요".normalize("NFD")]: 10,
  "e\u0301": 1,
  abc: 3,
  "║": 1,
};

const isSignAbove = (point: number): boolean =>
  /^[\p{Mn}\p{Me}\p{Cf}]$/u.test(String.fromCodePoint(point));
const TERMINALS: Readonly<Record<string, (point: number) => 0 | 1 | 2>> = {
  "that counts as tmux and iTerm2 do": (point) => {
    if (isSignAbove(point)) return 0;
    const character = String.fromCodePoint(point);
    return /^\p{Mc}$/u.test(character) ? 1 : (Math.max(1, stringWidth(character)) as 1 | 2);
  },
  "that joins every sign to its letter, as the Linux console does": (point) =>
    /^[\p{M}\p{Cf}]$/u.test(String.fromCodePoint(point))
      ? 0
      : (Math.max(1, stringWidth(String.fromCodePoint(point))) as 1 | 2),
  "that knows no signs and gives each a cell": (point) =>
    Math.max(1, stringWidth(String.fromCodePoint(point))) as 1 | 2,
};
const USUAL = "that counts as tmux and iTerm2 do";
const UNKNOWN = "that knows no signs and gives each a cell";

function terminalOf(table: string, columns: number, rows: number): Terminal {
  const terminal = new Terminal({ cols: columns, rows, allowProposedApi: true, convertEol: true });
  const wcwidth = TERMINALS[table]!;
  terminal.unicode.register({
    version: table,
    wcwidth,
    charProperties: (point, before) => {
      const own = wcwidth(point);
      const previous = (before >> 1) & 3;
      return own === 0 && previous > 0 ? (previous << 1) | 1 : Math.max(1, own) << 1;
    },
  });
  terminal.unicode.activeVersion = table;
  return terminal;
}

/** Draws trees one after the other the ordinary way: below what is there, with the terminal's own line wrap on. */
async function screenOf(
  trees: readonly ReactElement[],
  columns: number,
  rows: number,
  table = USUAL,
): Promise<{ readonly rows: string[]; readonly terminal: Terminal }> {
  const terminal = terminalOf(table, columns, rows);
  const stream = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns,
    rows,
    write: (chunk: string) => {
      terminal.write(chunk);
      return true;
    },
    setRawMode() {},
    setEncoding() {},
    ref() {},
    unref() {},
    resume() {},
    pause() {},
    read: () => null,
  });
  // Ink holds a frame back for a moment when the one before was slow to draw.
  let paintPending = (): void => {};
  const Painter = () => {
    ({ paintPending } = useStdout());
    return null;
  };
  const instance = inkRender(<Text> </Text>, {
    stdout: stream as unknown as NodeJS.WriteStream,
    stdin: stream as unknown as NodeJS.ReadStream,
    stderr: stream as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
    maxFps: 0,
  });
  cleanups.push(() => {
    instance.unmount();
    instance.cleanup();
    terminal.dispose();
  });
  for (const tree of trees) {
    instance.rerender(
      <Box flexDirection="column">
        {tree}
        <Painter />
      </Box>,
    );
    paintPending();
  }
  await new Promise<void>((resolve) => terminal.write("", resolve));
  const buffer = terminal.buffer.active;
  return {
    rows: Array.from(
      { length: buffer.length },
      (_, y) => buffer.getLine(y)?.translateToString(true) ?? "",
    ),
    terminal,
  };
}

/** The columns in which `sign` stands, row by row, as the terminal counts them. */
function columnsOf(terminal: Terminal, sign: string): number[][] {
  const buffer = terminal.buffer.active;
  return Array.from({ length: buffer.length }, (_, y) => {
    const line = buffer.getLine(y)!;
    return Array.from({ length: terminal.cols }, (_, x) => x).filter(
      (x) => line.getCell(x)?.getChars() === sign,
    );
  }).filter((found) => found.length > 0);
}

const LINES = [
  "मेरी फ़ाइल को ठीक करें और परीक्षण चलाएँ",
  "हिन्दी ".repeat(6),
  "क्षि ".repeat(6),
  "தமிழ் ".repeat(6),
  "கோப்பைச் சரிசெய்து சோதனையை இயக்கு",
  "বাংলা ".repeat(6),
  "മലയാളം ".repeat(6),
  "plain letters",
];

describe("the measure", () => {
  it("is what terminals draw", () => {
    for (const [text, measured] of Object.entries(MEASURED))
      expect(cellWidth(text), text).toBe(measured);
  });

  it("is the one Ink wraps and writes the rows with", () => {
    for (const text of [
      ...Object.keys(MEASURED),
      ...LINES,
      "👩‍👩‍👧 ❤️ 👍🏽 🇮🇳 1️⃣",
      "\u001b[31mहिन्दी\u001b[39m",
    ])
      expect(cellWidth(text), text).toBe(cellsAtMost(text));
    for (let code = 0x20; code <= 0x1ffff; code += 1) {
      if ((code >= 0x7f && code < 0xa0) || (code >= 0xd800 && code < 0xe000)) continue;
      const character = String.fromCodePoint(code);
      if (cellWidth(character) !== cellsAtMost(character)) expect.fail(`U+${code.toString(16)}`);
    }
  }, 30_000);

  it("cuts and pads between letters, and loses none in rows", () => {
    for (const line of LINES) {
      for (const width of [1, 2, 7, 20]) {
        expect(cellWidth(cutToCells(line, width))).toBeLessThanOrEqual(width);
        expect(cellWidth(tailOf(line, width))).toBeLessThanOrEqual(width);
        expect(cellRows(line, width).join("")).toBe(line);
        expect(
          wrapPagerLines([{ text: line, kind: "code" }], width)
            .map((row) => row.text)
            .join(""),
        ).toBe(line);
      }
      expect(cellRows(line, 7).every((row) => cellWidth(row) <= 7)).toBe(true);
      expect(cellWidth(padToCells(cutToCells(line, 12), 12))).toBe(12);
      expect(cells(fit(line, 12))).toBeLessThanOrEqual(12);
      expect(cells(spread(line, "5 lines", 40))).toBe(40);
    }
  });
});

/** A row of the card inside its frame. */
const inside = (row: string): string => row.replace(/^ *│ ?/u, "").replace(/ *│ *$/u, "").trimEnd();

const card = (detail: string, columns = 110) => (
  <ApprovalOverlay
    theme={defaultTuiTheme}
    columns={columns}
    rows={40}
    motion="off"
    onDecide={() => {}}
    request={{
      id: "A",
      command: "write notes.txt",
      detail,
      risk: "high",
      kind: "command",
      allowedDecisions: ["deny", "once"],
    }}
  />
);

describe.each(Object.keys(TERMINALS))("on a terminal %s", (table) => {
  it("a card keeps its height, its top and the place of its choices, and shows every letter", async () => {
    const places = new Set<string>();
    for (const line of LINES) {
      const { rows, terminal } = await screenOf([card(line)], 110, 40, table);
      const mark = marginOf(110) - 2;
      const place = (text: string): number => rows.findIndex((row) => row.trimEnd().slice(mark) === text);
      const top = place("✦ Omega wants to run write notes.txt");
      const [yes, no] = [place("  Yes"), place("❯ No")];
      const bottom = place("  Or write what it should do instead.");
      expect(top, rows.join("\n")).toBeGreaterThanOrEqual(0);
      expect([yes, no, bottom], rows.join("\n")).toEqual([no - 1, no, no + 2]);
      expect(no, rows.join("\n")).toBeGreaterThan(top);
      expect(columnsOf(terminal, "❯"), rows.join("\n")).toEqual([[mark]]);
      expect(rows.join("").replace(/\s/gu, ""), rows.join("\n")).toContain(
        line.replaceAll(" ", ""),
      );
      places.add([top, yes, no, bottom].join(" "));
    }
    expect(places.size, [...places].join(" | ")).toBe(1);
  });
});

// Of a terminal that needs more cells than those we measured nobody can promise this.
describe.each(Object.keys(TERMINALS).filter((table) => table !== UNKNOWN))(
  "on a terminal %s",
  (table) => {
    it("a card wraps long text itself, before the edge, and loses no letter of it", async () => {
      const heights = new Set<number>();
      for (const line of LINES) {
        // One or two rows here, as many as a question shows without "Show the whole text".
        const { rows, terminal } = await screenOf([card(line, 44)], 44, 40, table);
        const buffer = terminal.buffer.active;
        const folded = rows.filter((_, y) => buffer.getLine(y)?.isWrapped === true);
        expect(folded, rows.join("\n")).toEqual([]); // the terminal folded no row
        expect(columnsOf(terminal, "❯"), rows.join("\n")).toEqual([[marginOf(44) - 2]]);
        expect(rows.map(inside).join("").replace(/\s/gu, ""), rows.join("\n")).toContain(
          line.replaceAll(" ", ""),
        );
        const at = (text: string): number => rows.findIndex((row) => row.startsWith(text));
        heights.add(at("❯ No") - at("✦ Omega wants"));
      }
      expect(heights.size).toBe(2); // some of them did wrap
    });

    it("nothing of a frame stays when the next one is drawn", async () => {
      const frame = (n: number) => (
        <Box flexDirection="column" width={60} borderStyle="double" backgroundColor="#202020">
          {LINES.map((line) => (
            <Text key={line} wrap="truncate-end">{`${n} ${line} ${line}`}</Text>
          ))}
        </Box>
      );
      const { rows } = await screenOf([frame(1), frame(2), frame(3)], 60, 40, table);
      expect(rows.filter((row) => row.startsWith("╔"))).toHaveLength(1);
      expect(rows.filter((row) => row.includes("1 ") || row.includes("2 "))).toEqual([]);
    });

    it("the lines of a table stand below each other", async () => {
      const text = [
        "| भाषा | @नाम | @வேலை |",
        "| --- | --- | --- |",
        "| हिन्दी | @नमस्ते | @தமிழ் |",
        "| plain | @words | @here |",
        "| স্ত্রী বাংলা | @क्षि | @കോ |",
      ].join("\n");
      const { terminal } = await screenOf(
        [
          <Box key="t" width={80}>
            <Markdown theme={defaultTuiTheme} text={text} columns={80} />
          </Box>,
        ],
        80,
        30,
        table,
      );
      const places = columnsOf(terminal, "@").map((row) => row.join(" "));
      expect(places).toHaveLength(4);
      expect(new Set(places).size).toBe(1);
    });
  },
);

describe("the input line", () => {
  it("puts the cursor where the terminal has it", async () => {
    for (const text of ["कि", "क्ष", "क्षि", "हिन्दी", "தமிழ்", "मेरी फ़ाइल को ठीक करें", "世界", "abc"]) {
      const terminal = terminalOf(USUAL, 80, 5);
      await new Promise<void>((resolve) => terminal.write(text, resolve));
      expect(displayWidth(text), text).toBe(terminal.buffer.active.cursorX);
      terminal.dispose();
    }
    // Emoji of several parts: tmux and iTerm2 draw them in two cells, whatever room Ink leaves for them.
    for (const text of ["👍🏽", "👩‍👩‍👧", "🇮🇳", "⚠️"]) expect(displayWidth(text), text).toBe(2);
  });

  it("wraps before the edge and loses nothing", () => {
    for (const line of LINES) {
      const rows = composerVisualLines(line, line.length, 20);
      expect(rows.map((row) => row.text).join("")).toBe(line);
      expect(rows.every((row) => cellWidth(row.text.replace(/ $/u, "")) <= 20)).toBe(true); // the blank that ends a full row has a cell of its own
    }
  });
});
