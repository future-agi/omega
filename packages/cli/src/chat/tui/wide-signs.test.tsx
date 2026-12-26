import { EventEmitter } from "node:events";
import { Box, render, Text } from "ink";
import type { ReactElement } from "react";
import stringWidth from "string-width";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TuiApprovalRequest } from "./types.js";
import {
  asCounted,
  asWritten,
  cellWidth,
  countWideSigns,
  cutToCells,
  frameSigns,
  laidOut,
  lineAcross,
} from "../cell-width.js";
import { ApprovalOverlay } from "./components/ApprovalOverlay.js";
import { BottomList, useListPaste } from "./components/BottomList.js";
import { Composer } from "./components/Composer.js";
import { Markdown } from "./components/Markdown.js";
import { inkCountsWideSigns } from "./ink-widths.js";
import { cells, fit, padEnd, wrap } from "./team-cells.js";
import { TeamBoards } from "./team-boards.js";
import { drawTeam, FIRST_VIEW } from "./team-draw.js";
import { openedView } from "./team-keys.js";
import { cleaned, recordedTeam } from "./team-recorded.test-helper.js";
import { defaultTuiTheme as theme } from "./theme.js";

/**
 * With a Chinese, Japanese or Korean font a terminal can draw `●`, `…`, `─` and other signs in two cells. No row of the chat
 * may then be wider than the window: it would break, and every row below it would stand one too low.
 */
const open: ReturnType<typeof render>[] = [];
const ALL = { isWide: () => true };

beforeEach(() => inkCountsWideSigns());
afterEach(() => {
  for (const instance of open.splice(0)) instance.unmount();
  countWideSigns(undefined);
});

/** The cells of a row in such a terminal, measured by Unicode's own table and not by the code under test. */
const drawnCells = (row: string): number => stringWidth(row, { ambiguousIsNarrow: false });
const WIDTHS = [80, 81, 100, 137, 160, 220] as const;
const TEXT =
  "你好！“项目”里有 12 个文件 — 我看过了… 第一步 → 读 `README.md`，然后运行测试 · 大约 30 秒，再把“结果”写进文件。Русский текст тоже — длинная строка, которая переносится правильно…";
const MESSAGE = `${TEXT}\n\n- ${TEXT}\n\n| 名称 | 状态 | 说明 |\n|---|---|---|\n| src/a.ts | ● 好 | “没有”问题… |\n| src/b.ts | ▲ 慢 | ${TEXT} |\n\n\`\`\`ts\nconst line = "${"─".repeat(300)}"; // …\n\`\`\``;

/** The last frame of `element` in a window with so many columns. */
function rowsOf(element: ReactElement, columns: number): readonly string[] {
  let frame = "";
  const stdout = Object.assign(new EventEmitter(), {
    columns,
    rows: 50,
    write: (text: string): boolean => {
      frame = text;
      return true;
    },
  });
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    read: () => null,
    ...Object.fromEntries(
      ["setEncoding", "setRawMode", "resume", "pause", "ref", "unref"].map((name) => [
        name,
        () => {},
      ]),
    ),
  });
  const options = {
    stdout,
    stdin,
    stderr: stdout,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  };
  const instance = render(element, options as never);
  open.push(instance);
  return frame.split("\n");
}

const nothing = (): void => undefined;
function List({ columns }: { readonly columns: number }): ReactElement {
  const paste = useListPaste(nothing, nothing);
  return (
    <BottomList
      theme={theme}
      title={TEXT}
      facts={[TEXT]}
      choices={["一 → 二", TEXT].map((text) => ({ id: text, text, onChoose: nothing }))}
      columns={columns}
      rows={40}
      onBack={nothing}
      paste={paste}
    />
  );
}
const EDIT: TuiApprovalRequest = {
  id: "card",
  command: "edit 说明…·●.md",
  risk: "high",
  factor: "file_edit",
  kind: "file_edit",
  detail: `@@ -1,1 +1,3 @@\n-old\n+${TEXT}\n+${"─".repeat(230)}\n+● …`,
  allowedDecisions: ["deny", "once", "session"],
  workspaceContained: true,
  fromLocalGate: true,
};

const PARTS: Readonly<Record<string, (columns: number) => ReactElement>> = {
  "the message box and its line": (columns) => (
    <Composer theme={theme} value={TEXT} onChange={nothing} onSubmit={nothing} columns={columns} />
  ),
  "an answer with a table, a list and code": (columns) => (
    <Markdown theme={theme} text={MESSAGE} columns={columns} />
  ),
  "a list below the box": (columns) => <List columns={columns} />,
  "the card of an edit": (columns) => (
    <ApprovalOverlay theme={theme} request={EDIT} columns={columns} rows={45} onDecide={nothing} />
  ),
  "a frame around a text": () => (
    <Box borderStyle="round" paddingX={1}>
      <Text>{TEXT}</Text>
    </Box>
  ),
  "a text that is cut": () => <Text wrap="truncate-end">{TEXT.repeat(4)}</Text>,
  "a text that is cut in the middle": () => <Text wrap="truncate-middle">{TEXT.repeat(4)}</Text>,
};

describe.each([
  ["it says that they are wide", true],
  ["it says nothing", false],
])("a terminal with wide signs, %s", (_name, isTold) => {
  beforeEach(() => countWideSigns({ ...ALL, isTold }));

  it.each(Object.entries(PARTS))("%s: no row is wider than the window", (_part, element) => {
    for (const columns of WIDTHS) {
      const rows = rowsOf(element(columns), columns);
      expect(rows.join("").trim()).not.toBe("");
      expect([columns, rows.filter((row) => drawnCells(row) > columns)]).toEqual([columns, []]);
    }
  });

  it("the board of a team: every row fills the window and none goes over it", () => {
    const { start, steps } = recordedTeam("team5");
    const boards = new TeamBoards(() => ({ text: "检查 src → “全部”…", at: start }));
    boards.messageBegan();
    const to = cleaned({
      onSocietyBoardEvent: (event) => boards.event(event),
      onTeamWatch: (event) => boards.watch(event),
    });
    to.onTeamWatch({ kind: "forming", at: start, talk: true });
    for (const step of steps) step.play(to);
    const board = boards.running ?? boards.ended ?? boards.newest!;
    for (const columns of WIDTHS) {
      const screen = {
        board,
        view: openedView(FIRST_VIEW, { board }),
        now: start + 60_000,
        columns,
        rows: 40,
        controls: true,
      };
      const rows = drawTeam(screen).rows.map((row) => row.map(({ text }) => text).join(""));
      expect(rows).toHaveLength(39);
      expect([columns, rows.filter((row) => drawnCells(row) > columns)]).toEqual([columns, []]);
    }
  });
});

it("a Chinese text that is cut fits into every window, also where its letters end in the middle of a cell", () => {
  for (const columns of [20, 21, 22, 23, 80, 81])
    for (const wrap of ["truncate-end", "truncate-middle", "truncate-start"] as const) {
      const [row = ""] = rowsOf(
        <Text wrap={wrap}>{"登录页面没有检查输入的地址a也没有限制尝试的次数".repeat(4)}</Text>,
        columns,
      );
      expect([
        columns,
        wrap,
        stringWidth(row) <= columns && stringWidth(row) >= columns - 2,
      ]).toEqual([columns, wrap, true]);
    }
});

describe("counting", () => {
  it("changes nothing until somebody says that signs are wide", () => {
    for (const text of [TEXT, "●…→─“я", "plain"]) {
      expect(asCounted(text)).toBe(text);
      expect(cellWidth(text)).toBe(stringWidth(text));
    }
    expect(lineAcross(7)).toBe("───────");
    expect(frameSigns("─┼─│")).toBe("─┼─│");
  });

  it("counts, cuts and pads with two cells", () => {
    countWideSigns({ ...ALL, isTold: true });
    expect(asWritten(asCounted(TEXT))).toBe(TEXT);
    expect(cellWidth(TEXT)).toBe(drawnCells(TEXT));
    expect(cells(TEXT)).toBe(drawnCells(TEXT));
    expect(cutToCells("abcdef", 4)).toBe("ab…");
    expect(cutToCells("abcdef", 1)).toBe(".");
    expect(fit("abcdef", 4)).toBe("ab…");
    expect(fit("abcdef", 1)).toBe(".");
    expect(padEnd("●", 4)).toBe("●  ");
    expect(wrap("● ● ●", 5)).toEqual(["● ●", "●"]);
    expect(lineAcross(7)).toBe("───");
    expect(frameSigns("─┼─│")).toBe("-+-|");
    expect(laidOut("● a", (text) => text.toUpperCase())).toBe("● A");
  });

  it("draws a line of a sign that is never wide while the terminal has said nothing", () => {
    countWideSigns({ ...ALL, isTold: false });
    expect(lineAcross(7)).toBe("-------");
  });

  it("goes sign by sign: the old console of Windows draws lines in one cell and dots in two", () => {
    countWideSigns({ isWide: (sign) => /[●…→]/u.test(sign), isTold: true });
    expect(["─", "●", "…", "é", "中"].map(cellWidth)).toEqual([1, 2, 2, 1, 2]);
    expect(lineAcross(7)).toBe("───────");
    expect(frameSigns("─┼─│")).toBe("─┼─│");
  });
});
