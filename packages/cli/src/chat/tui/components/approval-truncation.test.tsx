/**
 * PPOLL-SANDBOX-b, lead ruling 226: approving the visible part of a longer command is approving blind. Every approval
 * surface that shows only part of a command says how much it does not show, offers the whole command, and names on its
 * approve action that it goes to more than was seen.
 *
 * - The TUI approval card shows the first rows of a long command: until all of it was on the screen its first line says
 *   `Show the rest first, <n> more lines` and no yes stands there, Ctrl-O shows every byte across bounded scrolling pages,
 *   and a key for a yes opens the text, which says how many lines are left. A short command shows no notice (the control), and neither
 *   does a short one whose every row is on the card: one that ends in a newline, or a short heredoc (the verify's HIGH-2:
 *   at 4ab4092b9 both showed `1 more bytes not shown`, because the card's last row is empty and nothing was folded).
 * - The line-mode card (`renderConfirmGate`) prints the whole command, every byte, so it hides nothing and shows no
 *   notice (the control that holds that).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { keyAlone, noAnswerBefore, promptTakesEnter } from "../prompt-ready.test-helper.js";
import { render } from "ink-testing-library";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { approvalCardRowBudget } from "./approval-card-layout.js";
import { wrapWords } from "./approval-card-text.js";
import { defaultTuiTheme } from "../theme.js";
import { renderConfirmGate } from "../../approval-gate.js";
import type { TuiApprovalRequest } from "../types.js";

const ESC = "\u001b";
const CTRL_O = "\u000f";
const COLUMNS = 100;
const ROWS = 40;
/** The text of a card is this wide: one cell in front of the card, one behind it, and two for the text to stand in. */
const TEXT_COLUMNS = COLUMNS - 4;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
beforeEach(noAnswerBefore);

/** A `/bin/echo` line of exactly `bytes` UTF-8 bytes, of numbered words (each word appears once). */
function commandOf(bytes: number): string {
  const words = ["/bin/echo"];
  let length = words[0]!.length;
  for (let index = 0; length + 6 <= bytes; index += 1) {
    const word = `w${String(index).padStart(4, "0")}`;
    words.push(word);
    length += 1 + word.length;
  }
  const line = words.join(" ");
  return line + "x".repeat(bytes - Buffer.byteLength(line, "utf8"));
}

/** The frame's text rows, colour codes taken off. */
const rowsOf = (frame: string): string[] =>
  frame.split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("").split("\n").map((row) => row.trim());
/** Phrases read across the card's wrapped rows. */
const folded = (frame: string): string => rowsOf(frame).join(" ").replace(/\s+/gu, " ").trim();

/** The rows of the text itself: what stands between the first empty row and the next one. */
function textRowsOf(frame: string): string[] {
  const all = rowsOf(frame);
  const rows = all.slice(all.findIndex((row) => row !== "")); // without the empty row above the question
  const from = rows.indexOf("") + 1;
  return rows.slice(from, rows.indexOf("", from));
}

const request = (command: string): TuiApprovalRequest => ({
  id: "ap-ruling-226",
  command,
  risk: "high",
  kind: "command",
  requestedAt: new Date().toISOString(),
  allowedDecisions: ["once", "session", "deny"]
});

describe("lead ruling 226: the TUI approval card says what it does not show, shows it on request, and names on approve what was not seen", () => {
  it("a 4,100-byte command: the lines that are left are counted, Ctrl-O reaches every byte in bounded pages, and a yes before that allows nothing", async () => {
    // BLOCKS.md 2026-10-27 07:01:37: the incoming full-command intent must preserve the integrated height/consent contract.
    const command = commandOf(4_100);
    const onDecide = vi.fn();
    expect(Buffer.byteLength(command, "utf8")).toBe(4_100);
    const { lastFrame, stdin, unmount } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={request(command)} onDecide={onDecide} columns={COLUMNS} rows={ROWS} />
    );
    await promptTakesEnter();
    const all = wrapWords(command, TEXT_COLUMNS);
    const card = lastFrame() ?? "";
    const onCard = textRowsOf(card);
    expect(onCard.length).toBeGreaterThan(0);
    expect(onCard).toEqual(all.slice(0, onCard.length));
    const left = all.length - onCard.length;
    const more = `Show the rest first, ${left} more lines`;
    expect(folded(card)).toContain("Omega wants to run this command");
    expect(folded(card)).toContain(`${more} ❯ No`);
    expect(folded(card)).not.toContain("Yes");
    expect(folded(card)).not.toContain(command.slice(-20));

    // The key of a yes now: the text opens, and the line below it says what is left.
    stdin.write("1");
    await keyAlone();
    await vi.waitFor(() => expect(folded(lastFrame() ?? "")).toContain("Nothing has run yet"));
    const firstPage = textRowsOf(lastFrame() ?? "");
    expect(folded(lastFrame() ?? "")).toContain(`lines, ${all.length - firstPage.length} are left`);
    expect(onDecide).not.toHaveBeenCalled();
    stdin.write(CTRL_O);
    await vi.waitFor(() => expect(folded(lastFrame() ?? "")).toContain(more));

    await sleep(600);
    stdin.write(CTRL_O);
    await vi.waitFor(() => expect(folded(lastFrame() ?? "")).toContain("Nothing has run yet"));
    const seen: string[] = [];
    let pages = 0;
    for (; pages < 100; pages += 1) {
      const frame = lastFrame() ?? "";
      expect(frame.split("\n").length).toBeLessThanOrEqual(approvalCardRowBudget(ROWS));
      const body = textRowsOf(frame);
      // The page goes on where the last one ended, or a little before: no row is left out.
      const at = all.indexOf(body[0]!);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThanOrEqual(seen.length);
      expect(body).toEqual(all.slice(at, at + body.length));
      seen.push(...body.slice(seen.length - at));
      await keyAlone();
      expect(onDecide).not.toHaveBeenCalled();
      const isEnd = seen.length === all.length;
      expect(/Show the next (?:\d+ lines|line), \d+ (?:is|are) left/u.test(folded(lastFrame() ?? ""))).toBe(!isEnd);
      // The choices come when all of it was on the screen, and not before.
      expect(folded(lastFrame() ?? "").includes("Yes")).toBe(isEnd);
      if (isEnd) break;
      stdin.write(" ");
      stdin.write("1"); // a yes right behind the key that turned the page cannot approve
      await sleep(80);
    }
    expect(pages).toBeGreaterThan(0);
    expect(pages).toBeLessThan(100);
    const complete = seen.join(" ");
    expect(complete).toBe(command);
    expect(Buffer.from(complete, "utf8")).toEqual(Buffer.from(command, "utf8"));

    stdin.write(CTRL_O);
    // Back at the choice nothing is decided, and "No" is still what an Enter takes. What has no room there is still counted.
    await vi.waitFor(() => expect(folded(lastFrame() ?? ""))
      .toContain(`Yes ❯ No Yes, for exactly this until I close Omega Show the whole text, ${left} more lines`));
    expect((lastFrame() ?? "").split("\n").length).toBeLessThanOrEqual(approvalCardRowBudget(ROWS));
    expect(onDecide).not.toHaveBeenCalled();
    unmount();
  }, 30_000);

  it("control: a short command shows no notice, and its choices keep their plain words", async () => {
    const { lastFrame, unmount } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={request("rm -rf build")} onDecide={() => undefined} columns={COLUMNS} rows={ROWS} />
    );
    await sleep(50);
    const frame = folded(lastFrame() ?? "");
    expect(frame).toContain("Omega wants to run rm -rf build");
    expect(frame).toContain("Yes ❯ No Yes, for exactly this until I close Omega Or write what it should do instead.");
    expect(frame).not.toMatch(/whole text|the rest first|more line|not shown|not seen/u);
    unmount();
  });

  for (const [name, command] of [
    ["a command that ends in a newline", "echo hi\n"],
    ["two lines that end in a newline", "echo hi\nls\n"]
  ] as const) {
    it(`a short command whose every row is on the card shows no notice: ${name}`, async () => {
      const { lastFrame, unmount } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={request(command)} onDecide={() => undefined} columns={COLUMNS} rows={ROWS} />
      );
      await sleep(50);
      const frame = folded(lastFrame() ?? "");
      for (const line of command.split("\n").filter((line) => line.length > 0)) expect(frame).toContain(line);
      expect(frame).not.toMatch(/whole text|the rest first|more line|not shown|not seen/u);
      unmount();
    });
  }

  it("a short heredoc: the card counts the lines that do not stand on it, and no empty one behind the last", async () => {
    const command = "cat <<EOF\nhello\nEOF\n";
    const { lastFrame, unmount } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={request(command)} onDecide={() => undefined} columns={COLUMNS} rows={ROWS} />
    );
    await sleep(50);
    const lines = command.trimEnd().split("\n");
    const onCard = textRowsOf(lastFrame() ?? "").filter((row) => row !== "");
    expect(onCard).toEqual(lines.slice(0, onCard.length));
    const left = lines.length - onCard.length;
    expect(/Show the rest first, (\d+) more lines?/u.exec(folded(lastFrame() ?? ""))?.[1]).toBe(left === 0 ? undefined : String(left));
    unmount();
  });
});

describe("lead ruling 226, line mode: the line-mode card prints every byte of the command (control: nothing hidden, no notice)", () => {
  it("a 4,100-byte command is printed whole", () => {
    const command = commandOf(4_100);
    const card = renderConfirmGate({ command, risk: "high", factor: "recursive_force_remove" });
    const body = card.split("\n").filter((line) => line.startsWith("  | ")).map((line) => line.slice(4));
    expect(body[0]).toBe(`command: ${command}`);
    expect(card).not.toContain("bytes not shown");
  });
});
