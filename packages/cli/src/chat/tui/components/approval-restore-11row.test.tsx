import { Terminal } from "@xterm/headless";
import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { keyAlone, ownPromptTime } from "../prompt-ready.test-helper.js";
import * as layout from "./approval-card-layout.js";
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
function lastPlan(plans: { mock: { results: readonly { type: string; value?: unknown }[] } }): layout.ApprovalCardPlan {
  const result = plans.mock.results.at(-1);
  expect(result?.type).toBe("return");
  return result!.value as layout.ApprovalCardPlan;
}
const plain = (frame: string) => frame.split(new RegExp(`${String.fromCodePoint(27)}\\[[0-9;]*m`, "g")).join("");

// The protected ruling-226 fixture is deliberately independent of planner-derived
// expectations: at 100 columns, eleven command rows cover 993 of its 4,100 bytes (the protected
// ruling-226 count ends at row eleven's text; the break space after it is consumed, not shown).
describe("approval preview restores the protected notice slot", () => {
  it("AS11-R226: eleven source rows plus the collapsed-tail notice, not twelve source rows", async () => {
    const command = commandOf(4_100);
    const plans = vi.spyOn(layout, "planApprovalCard");
    const onDecide = vi.fn();
    const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={request(command)}
      columns={100} rows={40} onDecide={onDecide} />);
    try {
      await pause();
      const plan = lastPlan(plans);
      const frame = plain(view.lastFrame() ?? "");
      expect(Buffer.byteLength(command, "utf8")).toBe(4_100);
      expect(plan.shown).toHaveLength(11);
      expect(plan.overflow).toBe(35);
      expect(plan.body.filter((row) => row.tone === "main").map((row) => row.text)).toEqual(plan.shown);
      const notices = plan.body.filter((row) => row.tone === "muted");
      expect(notices).toHaveLength(1);
      expect(notices[0]!.text).toContain("3,107 more bytes not shown (the command is 4,100 bytes)");
      expect(plan.shown.length + notices.length).toBe(12);
      expect(frame.split("\n").filter((row) => /w\d{4}/u.test(row))).toHaveLength(11);
      expect(frame).toContain("w0163");
      expect(frame).not.toContain("w0164");
      expect(frame.replace(/[║\s]+/gu, " ")).toContain("3,107 more bytes not shown (the command is 4,100 bytes)");
      expect(plan.paintFits).toBe(true);
      expect(frame.split("\n").length).toBeLessThanOrEqual(38);
      expect(onDecide).not.toHaveBeenCalled();
    } finally { view.unmount(); }
  });

  // The cap reserves one logical notice slot only when a tail is hidden. The
  // notice's full physical height remains charged to the whole-card budget.
  for (const count of [11, 12, 13]) {
    it(`AS11-BOUNDARY-${count}: only an overflowing preview reserves the notice slot`, async () => {
      const lines = Array.from({ length: count }, (_, index) => `source${String(index).padStart(2, "0")}`);
      const plans = vi.spyOn(layout, "planApprovalCard");
      const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={request(lines.join("\n"))}
        columns={100} rows={40} onDecide={() => undefined} />);
      try {
        await pause();
        const plan = lastPlan(plans);
        const expected = count > 12 ? 11 : count;
        expect(plan.shown).toEqual(lines.slice(0, expected));
        expect(plan.overflow).toBe(count - expected);
        expect(plan.body.filter((row) => row.tone === "muted")).toHaveLength(count > 12 ? 1 : 0);
        expect(plan.paintFits).toBe(true);
        const frame = plain(view.lastFrame() ?? "");
        expect(frame.split("\n").filter((row) => /source\d{2}/u.test(row))).toHaveLength(expected);
        if (count <= 12) expect(frame).not.toContain("bytes not shown");
      } finally { view.unmount(); }
    });
  }

  // Reuse the unit's repeated-Jamo and wide-glyph schedules. Observe actual Ink
  // output in xterm; the plan cannot certify its own physical-row count.
  for (const point of [0x1100, 0x1112, 0x754c, 0x1f260]) {
    it(`AS11-PAINT-U${point.toString(16).toUpperCase()}: the eleven-row preview retains renderer paint units`, async () => {
      const glyph = String.fromCodePoint(point);
      const command = Array.from({ length: 20 }, () => glyph.repeat(100)).join("\n");
      const plans = vi.spyOn(layout, "planApprovalCard");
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
        expect(plan.shown).toHaveLength(11);
        expect(physical).toHaveLength(11);
        const occurrences = (text: string) => text.split(glyph).length - 1;
        expect(occurrences(physical.join(""))).toBe(occurrences(plan.shown.join("")));
        expect(occurrences(physical.join(""))).toBeGreaterThan(0);
        expect(plan.body.filter((row) => row.tone === "muted")).toHaveLength(1);
        expect(plan.paintFits).toBe(true);
        expect(frame.split("\n").length).toBeLessThanOrEqual(38);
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
