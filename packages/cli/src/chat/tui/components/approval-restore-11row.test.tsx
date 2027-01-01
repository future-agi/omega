import { withoutFrame } from "./card-frame.test-helper.js";
import { Terminal } from "@xterm/headless";
import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { keyAlone, ownPromptTime } from "../prompt-ready.test-helper.js";
import * as questions from "./approval-question.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalRequest } from "../types.js";

const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
beforeEach(() => {
  vi.stubEnv("OMEGA_OFFLINE", "1");
  vi.stubEnv("NO_COLOR", "1");
  vi.stubEnv("FORCE_COLOR", undefined);
  vi.stubGlobal("fetch", async () => { throw new Error("AS11: network forbidden"); });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

function request(command: string): TuiApprovalRequest {
  return { id: "AS11", command, risk: "high", kind: "command", allowedDecisions: ["once", "session", "deny"] };
}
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
function lastPlan(plans: { mock: { results: readonly { type: string; value?: unknown }[] } }): questions.QuestionPlan {
  const result = plans.mock.results.at(-1);
  expect(result?.type).toBe("return");
  return result!.value as questions.QuestionPlan;
}
const plain = (frame: string) => withoutFrame(frame.split(new RegExp(`${String.fromCodePoint(27)}\\[[0-9;]*m`, "g")).join(""));
/** The rows that the first line of the choices says are not here, or none when there is no such line. */
const saidHidden = (frame: string): number => Number(/Show the rest first, (\d+) more lines?/u.exec(frame)?.[1] ?? 0);
/** A yes stands on the card, marked or not. */
const hasYes = (frame: string): boolean => /^\s*(?:❯ )?Yes\b/mu.test(frame);

// The protected ruling-226 fixture is deliberately independent of planner-derived expectations: in a window of 100 columns
// a row holds 89 cells, so its 4,100 bytes are rows of fourteen words, and a last one: 49 rows, two of them on the question.
describe("approval preview restores the protected notice slot", () => {
  it("AS11-R226: two source rows plus the line that counts the other 44 in the place of every yes, not three source rows", async () => {
    const command = commandOf(4_100);
    const plans = vi.spyOn(questions, "planQuestion");
    const onDecide = vi.fn();
    const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={request(command)}
      columns={100} rows={40} onDecide={onDecide} />);
    try {
      await pause();
      const plan = lastPlan(plans);
      const frame = plain(view.lastFrame() ?? "");
      expect(Buffer.byteLength(command, "utf8")).toBe(4_100);
      expect(plan.hiddenRows).toBe(44);
      const source = frame.split("\n").filter((row) => /w\d{4}/u.test(row)).map((row) => row.trim());
      expect(source).toHaveLength(2);
      expect(plan.body.map((row) => row.text.trim())).toEqual(source);
      expect(command.startsWith(source.join(" "))).toBe(true);
      expect(frame).toContain("w0027");
      expect(frame).not.toContain("w0028");
      expect(frame.split("\n").filter((row) => row.replace(/^ *(?:❯ )?/u, "").trimEnd() === "Show the rest first, 44 more lines")).toHaveLength(1);
      expect(hasYes(frame)).toBe(false);
      expect(plan.fits).toBe(true);
      expect((view.lastFrame() ?? "").split("\n").length).toBeLessThanOrEqual(38);
      expect(onDecide).not.toHaveBeenCalled();
    } finally { view.unmount(); }
  });

  // The line that counts the rest stands there only when a tail is hidden, and then no yes does. The rows of all choices
  // remain charged to the whole-card budget, so the same rows of the text stand there before and after it was read. In a
  // window of 40 rows 31 lines have room beside the sentence and the three choices, and then they all stand there.
  const HAS_ROOM = 31;
  for (const count of [1, 4, 13, HAS_ROOM - 1, HAS_ROOM, HAS_ROOM + 1, 60]) {
    it(`AS11-BOUNDARY-${count}: only an overflowing preview has the line that shows the rest, and only a whole one has a yes`, async () => {
      const lines = Array.from({ length: count }, (_, index) => `source${String(index).padStart(2, "0")}`);
      const plans = vi.spyOn(questions, "planQuestion");
      const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={request(lines.join("\n"))}
        columns={100} rows={40} onDecide={() => undefined} />);
      try {
        await pause();
        const plan = lastPlan(plans);
        const frame = plain(view.lastFrame() ?? "");
        const source = frame.split("\n").flatMap((row) => /source\d{2}/u.exec(row) ?? []);
        expect(source).toEqual(count <= HAS_ROOM ? lines : lines.slice(0, 2));
        expect(plan.hiddenRows).toBe(count - source.length);
        expect(saidHidden(frame)).toBe(count - source.length);
        expect(frame.includes("Show the rest first")).toBe(count > HAS_ROOM);
        expect(hasYes(frame)).toBe(count <= HAS_ROOM);
        expect(plan.fits).toBe(true);
        expect((view.lastFrame() ?? "").split("\n").length).toBeLessThanOrEqual(38);
      } finally { view.unmount(); }
    });
  }

  // Reuse the unit's repeated-Jamo and wide-glyph schedules. Observe actual Ink
  // output in xterm; the plan cannot certify its own physical-row count.
  for (const point of [0x1100, 0x1112, 0x754c, 0x1f260]) {
    it(`AS11-PAINT-U${point.toString(16).toUpperCase()}: the preview of a question retains renderer paint units`, async () => {
      const glyph = String.fromCodePoint(point);
      const command = Array.from({ length: 20 }, () => glyph.repeat(100)).join("\n");
      const plans = vi.spyOn(questions, "planQuestion");
      const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={request(command)}
        columns={120} rows={40} onDecide={() => undefined} />);
      const terminal = new Terminal({ cols: 120, rows: 38, scrollback: 0, convertEol: true, allowProposedApi: true });
      try {
        await pause();
        const plan = lastPlan(plans);
        const frame = view.lastFrame() ?? "";
        await new Promise<void>((resolve) => terminal.write(frame, resolve));
        const physical: string[] = [];
        for (let y = 0; y < terminal.rows; y += 1) {
          const line = terminal.buffer.active.getLine(terminal.buffer.active.baseY + y)?.translateToString() ?? "";
          if (line.includes(glyph)) physical.push(line);
        }
        // A row holds 108 cells, so a line of a hundred takes two rows: forty in all, two of them here.
        expect(plan.body).toHaveLength(2);
        expect(physical).toHaveLength(2);
        const occurrences = (text: string) => text.split(glyph).length - 1;
        expect(occurrences(physical.join(""))).toBe(occurrences(plan.body.map((row) => row.text).join("")));
        expect(occurrences(physical.join(""))).toBeGreaterThan(0);
        expect(plan.hiddenRows).toBe(38);
        expect(saidHidden(plain(frame))).toBe(38);
        expect(plan.fits).toBe(true);
        expect((view.lastFrame() ?? "").split("\n").length).toBeLessThanOrEqual(38);
      } finally { terminal.dispose(); view.unmount(); }
    });
  }

  it("AS11-WARNING: a too-small warning-bearing card still refuses a grant", async () => {
    ownPromptTime();
    const onDecide = vi.fn();
    const view = render(<ApprovalOverlay theme={defaultTuiTheme}
      request={request("echo fixture\n".repeat(20) + String.fromCodePoint(0x200b))}
      columns={10} rows={8} onDecide={onDecide} />);
    try {
      await pause();
      expect(view.lastFrame() ?? "").not.toContain(String.fromCodePoint(0x200b));
      vi.advanceTimersByTime(2_000);
      view.stdin.write("1"); await keyAlone(); await pause();
      expect(onDecide).not.toHaveBeenCalled();
      view.stdin.write(String.fromCodePoint(27)); await pause();
      expect(onDecide).toHaveBeenCalledWith("deny");
    } finally { view.unmount(); }
  });
});
