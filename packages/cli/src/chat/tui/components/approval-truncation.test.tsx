/**
 * PPOLL-SANDBOX-b, lead ruling 226: approving the visible part of a longer command is approving blind. Every approval
 * surface that shows only part of a command says how many bytes it does not show and how long the command is, offers
 * the whole command, and names on its approve action that the whole command runs.
 *
 * - The TUI approval card folds a long command to its preview rows: it says `<n> more bytes not shown (the command is
 *   <total> bytes)`, Ctrl-O shows every byte across bounded scrolling pages, and each approving option reads `<option> · runs full
 *   command`. A short command shows no notice (the control), and neither does a short one whose every row is on the
 *   card: one that ends in a newline, or a short heredoc (the verify's HIGH-2: at 4ab4092b9 both showed `1 more bytes not
 *   shown`, because the card's last row is empty and nothing was folded).
 * - The line-mode card (`renderConfirmGate`) prints the whole command, every byte, so it hides nothing and shows no
 *   notice (the control that holds that).
 */
import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { approvalAction } from "./approval-keys.js";
import { wrapWords } from "./approval-card-text.js";
import { defaultTuiTheme } from "../theme.js";
import { renderConfirmGate } from "../../approval-gate.js";
import type { TuiApprovalRequest } from "../types.js";

const ESC = "\u001b";
const CTRL_O = "\u000f";
const COLUMNS = 100;
const ROWS = 40;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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

/** The frame's text rows, colour codes and the card's border taken off. */
const rowsOf = (frame: string): string[] =>
  frame.split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("").split("\n").map((row) => row.replace(/^[\s║]+|[\s║]+$/gu, ""));

/** The bytes of `command` up to the end of its first `count` wrapped rows, counted the test's own way. */
function bytesOfFirstRows(command: string, width: number, count: number): number {
  let at = 0;
  for (const row of command.split("\n").flatMap((line) => wrapWords(line, width)).slice(0, count)) {
    at = command.indexOf(row, at) + row.length;
  }
  return Buffer.byteLength(command.slice(0, at), "utf8");
}

const request = (command: string): TuiApprovalRequest => ({
  id: "ap-ruling-226",
  command,
  risk: "high",
  kind: "command",
  requestedAt: new Date().toISOString(),
  allowedDecisions: ["once", "session", "deny"]
});

describe("lead ruling 226: the TUI approval card says what it does not show, shows it on request, and names the full command on approve", () => {
  it("a 4,100-byte command: the byte notice, Ctrl-O reaches every byte in bounded pages, and approving names the full command", async () => {
    // BLOCKS.md 2026-10-27 07:01:37: the incoming full-command intent must preserve the integrated height/consent contract.
    const command = commandOf(4_100);
    const onDecide = vi.fn();
    expect(Buffer.byteLength(command, "utf8")).toBe(4_100);
    const { lastFrame, stdin, unmount } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={request(command)} onDecide={onDecide} columns={COLUMNS} rows={ROWS} />
    );
    await sleep(50);
    // Phrases read across the card's wrapped rows.
    const folded = rowsOf(lastFrame() ?? "").join(" ").replace(/\s+/gu, " ");
    // The card's body is `columns - 7` wide and a non-compact card folds a long command to its first 11 rows.
    const hidden = 4_100 - bytesOfFirstRows(command, COLUMNS - 7, 11);
    expect(hidden).toBeGreaterThan(0);
    expect(folded).toContain(`${hidden.toLocaleString("en-US")} more bytes not shown (the command is 4,100 bytes)`);
    expect(folded).toContain("ctrl-o shows the whole command");
    expect(folded).toContain("once · runs full command");
    expect(folded).toContain("session · runs full command");
    expect(folded).not.toContain("deny · runs full command");
    expect(folded).not.toContain(command.slice(-20));

    stdin.write(CTRL_O);
    await sleep(80);
    const seen = new Map<number, string>();
    let total = 0;
    let pages = 0;
    for (; pages < 100; pages += 1) {
      const frame = lastFrame() ?? "";
      expect(frame.split("\n").length).toBeLessThan(ROWS);
      const rows = rowsOf(frame);
      const position = rows.findIndex((row) => /the whole request · lines \d+–\d+ of \d+/u.test(row));
      expect(position).toBeGreaterThan(0);
      const match = /lines (\d+)–(\d+) of (\d+)/u.exec(rows[position]!);
      expect(match).not.toBeNull();
      const first = Number(match![1]);
      const last = Number(match![2]);
      total = Number(match![3]);
      const body = rows.slice(position + 1, position + 1 + last - first + 1);
      expect(body).toHaveLength(last - first + 1);
      body.forEach((row, offset) => {
        const index = first - 1 + offset;
        if (seen.has(index)) expect(row).toBe(seen.get(index));
        seen.set(index, row);
      });
      expect(rows.join(" ")).not.toContain("more bytes not shown");
      // Enter and a shortcut while viewing cannot approve; arrows/pages are viewer navigation only.
      stdin.write("\r");
      stdin.write("1");
      await sleep(20);
      expect(onDecide).not.toHaveBeenCalled();
      if (last === total) break;
      stdin.write(" ");
      await sleep(80);
    }
    expect(pages).toBeGreaterThan(0);
    expect(pages).toBeLessThan(100);
    expect(seen.size).toBe(total);
    // Row zero is the body label. Reassemble every remaining rendered row, including page overlaps only once.
    const complete = Array.from({ length: total - 1 }, (_, index) => seen.get(index + 1)).join(" ");
    expect(complete).toBe(command);
    expect(Buffer.from(complete, "utf8")).toEqual(Buffer.from(command, "utf8"));

    stdin.write(CTRL_O);
    await sleep(80);
    expect(onDecide).not.toHaveBeenCalled();
    const returned = rowsOf(lastFrame() ?? "").join(" ").replace(/\s+/gu, " ");
    expect(returned).toContain(`${hidden.toLocaleString("en-US")} more bytes not shown`);
    expect(returned).toContain("once · runs full command");
    expect(returned).toContain("session · runs full command");
    expect(returned).not.toContain("deny · runs full command");
    // Back at the choice, the initial safe highlight still needs a deliberate navigation gesture.
    stdin.write(`${ESC}[B`);
    await sleep(80);
    const refolded = rowsOf(lastFrame() ?? "").join(" ").replace(/\s+/gu, " ");
    expect(refolded).toContain(`once · runs full command: runs the full 4,100-byte command, the ${hidden.toLocaleString("en-US")} bytes not shown included ·`);
    expect((lastFrame() ?? "").split("\n").length).toBeLessThan(ROWS);
    expect(onDecide).not.toHaveBeenCalled();
    unmount();
  });

  it("control: a short command shows no notice, and its options keep their plain labels", async () => {
    const { lastFrame, unmount } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={request("rm -rf build")} onDecide={() => undefined} columns={COLUMNS} rows={ROWS} />
    );
    await sleep(50);
    const frame = rowsOf(lastFrame() ?? "").join(" ").replace(/\s+/gu, " ");
    expect(frame).toContain("rm -rf build");
    expect(frame).not.toContain("bytes not shown");
    expect(frame).not.toContain("runs full command");
    expect(frame).not.toContain("ctrl-o");
    unmount();
  });

  for (const [name, command] of [
    ["a command that ends in a newline", "echo hi\n"],
    ["a short heredoc", "cat <<EOF\nhello\nEOF\n"]
  ] as const) {
    it(`a short command whose every row is on the card shows no notice: ${name}`, async () => {
      const { lastFrame, unmount } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={request(command)} onDecide={() => undefined} columns={COLUMNS} rows={ROWS} />
      );
      await sleep(50);
      const frame = rowsOf(lastFrame() ?? "").join(" ").replace(/\s+/gu, " ");
      for (const line of command.split("\n").filter((line) => line.length > 0)) expect(frame).toContain(line);
      expect(frame).not.toContain("bytes not shown");
      expect(frame).not.toContain("more line");
      expect(frame).not.toContain("runs full command");
      expect(frame).not.toContain("ctrl-o");
      unmount();
    });
  }

  it("Ctrl-O is the card's expand key, never a decision or the person's text", () => {
    expect(approvalAction("o", { ctrl: true }, 0, ["deny", "once"], false)).toEqual({ kind: "expand" });
    expect(approvalAction("c", { ctrl: true }, 0, ["deny", "once"], false)).toEqual({ kind: "interrupt" });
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
