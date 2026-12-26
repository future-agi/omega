import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { makeChatApproveTool } from "./approval-gate.js";
import { directoryTrustAutoApprovalGate } from "./directory-trust.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { cp, fixtureSandbox, producerInput, warnsOfHidden, WARNING } from "./approval-sanitize-test-support.js";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { keyAlone, ownPromptTime } from "./tui/prompt-ready.test-helper.js";
import { defaultTuiTheme } from "./tui/theme.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import type { TuiApprovalDecision, TuiApprovalRequest } from "./tui/types.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 40));
let directory = "";
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "approval-sanitize-r2-layout-"));
  vi.stubEnv("OMEGA_OFFLINE", "1"); vi.stubEnv("NO_COLOR", "1"); vi.stubEnv("FORCE_COLOR", undefined);
  vi.stubGlobal("fetch", async () => { throw new Error("AS2-L: network forbidden"); });
});
afterEach(async () => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true }); });

// Real file_write -> makeChatApproveTool -> writeApprovalPreview plus real edit-diff card.
// Only the sandbox read is a missing-file fixture. No preview, layout, Ink Text or sanitizer mock.
async function produced(id: string, count: number, hidden: boolean): Promise<{ request: TuiApprovalRequest; marks: string[] }> {
  const marks = Array.from({ length: count }, (_, n) => `r2change${String(n + 1).padStart(2, "0")}`);
  const content = marks.map((mark, n) => mark + (hidden && n === 0 ? cp(0x200b) : "")).join("\n") + "\n";
  const input = producerInput("WRITENEW", "fixture");
  let captured: ChatConfirmRequest | undefined;
  let diffCard = "";
  const approve = (io: ChatCommandIo) => makeChatApproveTool({ isTty: true, color: false,
    stdout: { write(value) { diffCard += String(value); return true; } },
    ...io
  }, true, fixtureSandbox({ ...input, workspace: directory }), false, () => [],
    undefined, undefined, undefined, undefined,
    directoryTrustAutoApprovalGate({ workspaceRoot: directory, env: { OMEGA_HOME: directory } }));
  const writeRequest = asBuiltInCall({ ...input.request, arguments: { path: "fixture.txt", content } });
  const denied = await approve({ confirm: async (request) => { captured = request; return false; } })(writeRequest);
  expect(!denied.approved && captured?.kind === "file_edit" && captured.workspaceContained === true,
    `${id}: real new-file producer emitted local in-workspace edit`).toBe(true);
  expect(captured?.detail?.split("\n").length === count + 1 && marks.every((mark) => captured?.detail?.includes(mark)),
    `${id}: real preview contains hunk header and every short addition`).toBe(true);
  expect(diffCard, `${id}: the overlay route does not print a second prompt`).toBe("");
  const lineResult = await approve({ readControlLine: async () => "n" })(writeRequest);
  expect(lineResult.approved, `${id}: the line route declines on its own answer`).toBe(false);
  expect(diffCard.includes(WARNING) === hidden && marks.every((mark) => diffCard.includes(mark)),
    `${id}: real edit-diff card displays every addition and required warning`).toBe(true);
  return { marks, request: { ...captured!, id, fromLocalGate: true, allowedDecisions: ["deny", "once", "session"] } };
}
function mount(request: TuiApprovalRequest, rows: number) {
  const decisions: TuiApprovalDecision[] = [];
  ownPromptTime();
  const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={request} columns={120} rows={rows}
    onDecide={(decision) => { decisions.push(decision); }} />);
  return { ...view, decisions };
}
/** Longer than the choices have to stand below a text that was read to its end before one of them counts. */
const READ_MS = 3_100;
async function press(view: ReturnType<typeof mount>, key: string, after = READ_MS) {
  vi.advanceTimersByTime(after);
  view.stdin.write(key); await keyAlone(); await pause();
}
function visibility(frame: string, marks: readonly string[], rows: number) {
  const lines = frame.split(new RegExp(`${cp(27)}\\[[0-9;]*m`, "gu")).join("").split("\n");
  const viewport = lines.slice(0, Math.max(0, rows - 2)).join("\n");
  return { allChangedVisible: marks.every((mark) => viewport.includes(mark)), shown: marks.filter((mark) => viewport.includes(mark)).length,
    fits: lines.length <= rows - 2, disclosure: /Show the rest first, \d+ more lines?|\+\d+ lines?, v shows/u.test(viewport),
    offersYes: /^ *(?:❯ )?Yes/mu.test(viewport) };
}

// Exhaustive bounded sweep 120x8..40 for BOTH reviewer scenarios. All transitions are measured,
// rather than inferring the boundary from the planner (the code being tested).
for (const count of [6, 7]) for (let rows = 8; rows <= 40; rows += 1) {
  const id = `AS2-L-N${count}-R${rows}`;
  it(id, async () => {
    const observations: { hidden: boolean; allChangedVisible: boolean; fits: boolean; once: boolean }[] = [];
    for (const hidden of [false, true]) {
      const input = await produced(id, count, hidden);
      const view = mount(input.request, rows);
      let seen: ReturnType<typeof visibility>;
      let once: boolean;
      try {
        await pause();
        const frame = view.lastFrame() ?? "";
        seen = visibility(frame, input.marks, rows);
        expect(warnsOfHidden(frame) === hidden, `${id}: overlay warning follows original content`).toBe(true);
        expect.soft(seen.allChangedVisible || seen.disclosure, `${id}: changed rows without room are counted on the card`).toBe(true);
        // Where the choices stand below each other, no yes is one of them before all of the change was on the screen.
        if (hidden || !seen.allChangedVisible) expect.soft(seen.offersYes, `${id}: no yes stands on a card that was not read`).toBe(false);
        if (rows >= 30) expect(hidden ? frame.includes("Show the whole text first") : seen.offersYes,
          `${id}: a change with hidden characters shows its text first, another one offers its yes`).toBe(true);
        vi.advanceTimersByTime(2_000);
        view.stdin.write(cp(13));
        await pause();
        once = view.decisions.includes("once");
        expect.soft(seen.allChangedVisible || !once, `${id}: unseen changed rows cannot receive armed Enter approval`).toBe(true);
        if (rows === count + 4 && hidden) {
          expect.soft(!seen.allChangedVisible && seen.disclosure, `${id}: reviewer boundary hides and discloses changed rows`).toBe(true);
          expect.soft(!once, `${id}: warning-aware opening default is disarmed at reviewer boundary`).toBe(true);
        }
        // "No" is marked for what holds characters that nobody sees, so the opening Enter is a no.
        if (hidden) expect(view.decisions, `${id}: hidden characters open on no`).toEqual(["deny"]);
      } finally { view.unmount(); }
      if (rows >= 30 && hidden) {
        const again = mount(input.request, rows);
        try {
          await pause();
          await press(again, "1");
          expect(again.decisions, `${id}: hidden characters always take a second key`).toEqual([]);
          const opened = again.lastFrame() ?? "";
          expect(warnsOfHidden(opened) && visibility(opened, input.marks, rows).allChangedVisible,
            `${id}: the second key comes with the warning and every changed row on the screen`).toBe(true);
          await press(again, "1");
          once = again.decisions.includes("once");
        } finally { again.unmount(); }
      }
      observations.push({ hidden, allChangedVisible: seen.allChangedVisible, fits: seen.fits, once });
      if (rows >= 30) expect(once && seen.allChangedVisible, `${id}: fully visible local edit remains approvable`).toBe(true);
    }
    console.info("APPROVAL_SANITIZE_R2_LAYOUT " + JSON.stringify({ id, columns: 120, rows, additions: count,
      observations, warningChangesVisibility: observations[0]?.allChangedVisible !== observations[1]?.allChangedVisible }));
  });
}

for (const [count, rows] of [[6, 10], [7, 11], [14, 18]] as const) {
  const id = `AS2-L-UNSEEN-N${count}-R${rows}`;
  it(id, async () => {
    const input = await produced(id, count, true);
    const view = mount(input.request, rows);
    try {
      await pause();
      expect(!visibility(view.lastFrame() ?? "", input.marks, rows).allChangedVisible,
        `${id}: changed rows start outside the viewport`).toBe(true);
      await press(view, "1");
      expect.soft(!view.decisions.includes("once"), `${id}: shortcut cannot arm approval before unseen rows are reviewed`).toBe(true);
      const opened = view.lastFrame() ?? "";
      const seen = visibility(opened, input.marks, rows);
      expect(seen.fits && seen.shown > 0 && warnsOfHidden(opened), `${id}: the first key opens the text, with room to read it in:\n${opened}`).toBe(true);
    } finally { view.unmount(); }
  });
}

it("AS2-L-SCROLLED", async () => {
  const input = await produced("AS2-L-SCROLLED", 14, true);
  const view = mount(input.request, 18);
  try {
    await pause();
    await press(view, "v");
    const seen = new Set<string>();
    for (let n = 0; n <= 20; n += 1) {
      const frame = view.lastFrame() ?? "";
      expect(warnsOfHidden(frame), "AS2-L-SCROLLED: full view keeps warning visible").toBe(true);
      for (const mark of input.marks) if (frame.split("\n").slice(0, 16).join("\n").includes(mark)) seen.add(mark);
      // Up and Down move between the choices below the text; `j` scrolls it by one row.
      view.stdin.write("j"); await pause();
    }
    expect(seen.size === input.marks.length, "AS2-L-SCROLLED: every changed row was actually on screen").toBe(true);
    expect(view.decisions.length === 0, "AS2-L-SCROLLED: scrolling never approves").toBe(true);
    view.stdin.write("q"); await pause(); view.stdin.write("1"); await keyAlone(); await pause();
    expect(view.decisions.length === 0, "AS2-L-SCROLLED: hidden characters always take a second key").toBe(true);
    // The choices have only just come: a key counts after three seconds, and one before that begins them anew.
    for (const after of [2_000, 2_900]) {
      await press(view, "1", after);
      expect((view.lastFrame() ?? "").includes("too early: press 1 again in a moment") && view.decisions.length === 0,
        `AS2-L-SCROLLED: ${after} ms after the last key is too early for a yes`).toBe(true);
    }
    await press(view, "1");
    expect(view.decisions.length === 1 && view.decisions[0] === "once", "AS2-L-SCROLLED: reviewed edit permits explicit approval").toBe(true);
  } finally { view.unmount(); }
}, 20_000);

it("AS2-L-PARTIAL", async () => {
  const input = await produced("AS2-L-PARTIAL", 14, true);
  const view = mount(input.request, 18);
  try {
    await pause();
    await press(view, "v");
    const opened = view.lastFrame() ?? "";
    expect(opened.includes("Nothing has run yet"), "AS2-L-PARTIAL: real full view opened").toBe(true);
    const { shown, offersYes } = visibility(opened, input.marks, 18);
    expect(shown > 0 && shown < input.marks.length, "AS2-L-PARTIAL: opening full view did not yet show every changed row").toBe(true);
    expect(Number(/Show the next (?:\d+ lines|line), (\d+) (?:is|are) left/u.exec(opened)?.[1]),
      "AS2-L-PARTIAL: the line below it counts the rows that were not there").toBe(input.marks.length - shown);
    expect(offersYes, "AS2-L-PARTIAL: no yes stands there before they were").toBe(false);
    view.stdin.write("q"); await pause(); view.stdin.write("1"); await keyAlone(); await pause();
    expect.soft(!view.decisions.includes("once"), "AS2-L-PARTIAL: partial review cannot arm approval").toBe(true);
  } finally { view.unmount(); }
});
