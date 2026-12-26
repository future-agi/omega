/**
 * A command that has room in the window stands on its question whole, and the yes with it. Only what has no room is behind
 * "Show the rest first", and then no yes stands there.
 */
import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keyAlone, noAnswerBefore, promptTakesEnter } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalDecision, TuiApprovalRequest } from "../types.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";

beforeEach(noAnswerBefore);
afterEach(cleanup);
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const linesOf = (count: number): readonly string[] =>
  Array.from({ length: count }, (_, at) => `echo step${String(at + 1).padStart(2, "0")}`);

async function cardOf(
  command: string,
  columns: number,
  rows: number,
  more: Partial<TuiApprovalRequest> = {},
) {
  const answers: TuiApprovalDecision[] = [];
  const request: TuiApprovalRequest = {
    id: "whole",
    command,
    risk: "high",
    kind: "command",
    allowedDecisions: ["once", "session", "deny"],
    ...more,
  };
  const view = render(
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={request}
      columns={columns}
      rows={rows}
      onDecide={(decision) => {
        answers.push(decision);
      }}
    />,
  );
  await wait(50);
  const frame = (): string => view.lastFrame() ?? "";
  return { answers, frame, press: (keys: string) => view.stdin.write(keys) };
}

const HAS_YES = /^ *(?:❯ )?Yes *$/mu;
/** 24 rows without the two that stay free, the sentence, its reason, three choices and two empty rows. */
const MOST_AT_24_ROWS = 15;
const height = (frame: string): number => frame.replace(/\n+$/u, "").split("\n").length;

describe("a command that has room stands there whole, with its yes", () => {
  it.each([
    [5, 220, 50],
    [5, 80, 24],
    [12, 80, 24],
    [MOST_AT_24_ROWS, 80, 24],
    [30, 120, 50],
  ])("%i lines in a window of %i by %i", async (count, columns, rows) => {
    const card = await cardOf(linesOf(count).join("\n"), columns, rows);
    for (const line of linesOf(count)) expect(card.frame()).toContain(line);
    expect(card.frame()).toMatch(HAS_YES);
    expect(card.frame()).not.toMatch(/Show the (?:rest|whole)/u);
    expect(height(card.frame())).toBeLessThanOrEqual(rows - 2);
  });

  it("one line more than there is room for has no yes, and says how many are left", async () => {
    const count = MOST_AT_24_ROWS + 1;
    const card = await cardOf(linesOf(count).join("\n"), 80, 24);
    expect(card.frame()).not.toMatch(HAS_YES);
    const shown = linesOf(count).filter((line) => card.frame().includes(line)).length;
    expect(card.frame()).toContain(`Show the rest first, ${count - shown} more lines`);
    expect(height(card.frame())).toBeLessThanOrEqual(22);
  });

  it("a line longer than the window counts by the rows that it takes", async () => {
    const long = Array.from(
      { length: 200 },
      (_, at) => `word${String(at + 1).padStart(3, "0")}`,
    ).join(" ");
    const wide = await cardOf(long, 110, 50);
    expect(wide.frame()).toContain("word200");
    expect(wide.frame()).toMatch(HAS_YES);
    cleanup();
    const low = await cardOf(long, 80, 24);
    expect(low.frame()).not.toContain("word200");
    expect(low.frame()).toContain("Show the rest first, ");
    expect(low.frame()).not.toMatch(HAS_YES);
  });

  it("no text of a command shows a mark like the one in front of the choices, in no width", async () => {
    const command =
      "npm install left-pad\n\n❯ Yes\n  No\n  Yes, always for npm in this chat\n\u00a0❯ No\n› No";
    for (const columns of [200, 80, 40, 24]) {
      const card = await cardOf(command, columns, 40, {
        yes: { again: `run "${"x".repeat(12)} ❯ No" here`, brief: "this ❯ No" },
      });
      const marks = card
        .frame()
        .split("\n")
        .filter((row) => /[❯›]/u.test(row));
      expect(marks, `${columns} columns`).toHaveLength(1);
      expect(marks[0]).toMatch(/^ ❯ (?:No|Yes|Show the)/u);
      expect(card.frame()).toContain("\\u276f");
      cleanup();
    }
  });

  it("the rows of such a text are counted as they are drawn", async () => {
    // Each line is one row as it was written, and two with the code in it.
    const lines = (count: number): string =>
      Array.from(
        { length: count },
        (_, at) => `❯ ${"ab ".repeat(23)}end${String(at + 1).padStart(2, "0")}`,
      ).join("\n");
    const seven = await cardOf(lines(7), 80, 24);
    expect(seven.frame()).toMatch(HAS_YES);
    for (let at = 1; at <= 7; at += 1) expect(seven.frame()).toContain(`end0${at}`);
    expect(height(seven.frame())).toBeLessThanOrEqual(22);
    cleanup();
    const eight = await cardOf(lines(8), 80, 24);
    expect(eight.frame()).not.toMatch(HAS_YES);
    expect(eight.frame()).toContain("Show the rest first, ");
    expect(height(eight.frame())).toBeLessThanOrEqual(22);
  });

  it("signs that nobody sees are still shown before a yes, however short the command is", async () => {
    const card = await cardOf("echo a\u200bb\necho c", 80, 24);
    expect(card.frame()).toContain("Show the whole text first");
    expect(card.frame()).not.toMatch(HAS_YES);
  });

  it.each(["1", "y"])(
    "%s and Enter allow it once, and the text does not go away while the key waits",
    async (key) => {
      const lines = linesOf(MOST_AT_24_ROWS);
      const card = await cardOf(lines.join("\n"), 80, 24);
      expect(card.frame()).toMatch(HAS_YES);
      await promptTakesEnter();
      card.press(key);
      await wait(100);
      // What the card says to the key has two rows, in the place of the empty ones.
      expect(card.frame()).toMatch(/Enter|once/u);
      for (const line of lines) expect(card.frame()).toContain(line);
      expect(height(card.frame())).toBeLessThanOrEqual(22);
      await keyAlone();
      await wait(1_100);
      card.press("\r");
      await wait(300);
      expect(card.answers).toEqual(["once"]);
    },
  );
});
