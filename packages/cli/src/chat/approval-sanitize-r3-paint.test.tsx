import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Terminal } from "@xterm/headless";
import { isPostureRefusal } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { makeChatApproveTool } from "./approval-gate.js";
import { directoryTrustAutoApprovalGate, recordDirectoryTrustDecision } from "./directory-trust.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { cp, fixtureSandbox, producerInput, warnsOfHidden, type Producer } from "./approval-sanitize-test-support.js";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { keyAlone, ownPromptTime, promptCounts } from "./tui/prompt-ready.test-helper.js";
import { defaultTuiTheme } from "./tui/theme.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import type { TuiApprovalDecision, TuiApprovalRequest } from "./tui/types.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 40));
/** An Enter in the opened text waits a moment for another one: a held key is no yes. */
const enterCounts = () => new Promise((resolve) => setTimeout(resolve, 280));
let directory = "";
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "approval-sanitize-r3-paint-"));
  vi.stubEnv("OMEGA_OFFLINE", "1"); vi.stubEnv("NO_COLOR", "1"); vi.stubEnv("FORCE_COLOR", undefined);
  vi.stubGlobal("fetch", async () => { throw new Error("AS3: network forbidden"); });
});
afterEach(async () => {
  cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

// Only sandbox file reads are fixtures. Both preview producers, the gate, Ink, and the
// terminal-cell observer are real; no production wrapping/layout helper is an oracle.
async function produce(id: string, input: ReturnType<typeof producerInput>): Promise<TuiApprovalRequest> {
  let captured: ChatConfirmRequest | undefined;
  let lineCard = "";
  const gate = (io: ChatCommandIo) => makeChatApproveTool({ isTty: true, color: false,
    stdout: { write(value) { lineCard += String(value); return true; } },
    ...io
  }, true, fixtureSandbox({ ...input, workspace: directory }), false, () => [],
    undefined, undefined, undefined, undefined,
    directoryTrustAutoApprovalGate({ workspaceRoot: directory, env: { OMEGA_HOME: directory } }));
  const result = await gate({ confirm: async (request) => { captured = request; return false; } })(input.request);
  expect(!result.approved && captured !== undefined, `${id}: real producer reached explicit confirmation`).toBe(true);
  const request = captured!;
  if (input.request.toolName === "file_write") {
    expect(lineCard, `${id}: the overlay route does not print a second prompt`).toBe("");
    const lineResult = await gate({ readControlLine: async () => "n" })(input.request);
    expect(lineResult.approved, `${id}: the line route declines on its own answer`).toBe(false);
    expect(lineCard.includes("apply this edit?"), `${id}: real edit diff card was rendered`).toBe(true);
  }
  return { ...request, id, fromLocalGate: true,
    allowedDecisions: ["deny", "once", ...(request.grants ?? ["session", "always"])] };
}
async function writeRequest(id: string, content: string, current?: string): Promise<TuiApprovalRequest> {
  const input = producerInput(current === undefined ? "WRITENEW" : "WRITEADDED", "fixture");
  return produce(id, { ...input, ...(current !== undefined ? { current } : {}),
    request: asBuiltInCall({ ...input.request, arguments: { path: "fixture.txt", content } }) });
}
function mount(request: TuiApprovalRequest, columns: number, rows: number) {
  const decisions: TuiApprovalDecision[] = [];
  ownPromptTime();
  const element = (width: number, height: number) => <ApprovalOverlay theme={defaultTuiTheme}
    request={request} columns={width} rows={height} onDecide={(decision) => { decisions.push(decision); }} />;
  const view = render(element(columns, rows));
  return { ...view, decisions, resize: (width: number, height: number) => view.rerender(element(width, height)) };
}
/** Longer than the choices have to stand below a text that was read to its end: three seconds. */
function arm() { vi.advanceTimersByTime(3_100); }

// Feed the actual Ink frame to a terminal at the card's available viewport size.
// Count only terminal cells still on screen, never scrollback or raw string.length.
// xterm also handles any physical wrap at the terminal edge. No frame is reported.
async function painted(frame: string, columns: number, rows: number) {
  const terminal = new Terminal({ cols: columns, rows: Math.max(1, rows - 2),
    scrollback: 0, allowProposedApi: true, convertEol: true });
  try {
    await new Promise<void>((resolve) => terminal.write(frame, resolve));
    const lines: string[] = [];
    for (let y = 0; y < terminal.rows; y += 1) {
      const line = terminal.buffer.active.getLine(terminal.buffer.active.baseY + y);
      let text = "";
      for (let x = 0; x < terminal.cols; x += 1) text += line?.getCell(x)?.getChars() ?? "";
      lines.push(text);
    }
    const text = lines.join("\n");
    // Word wrapping may consume spaces. Border cells cannot contribute warning letters.
    return { text, warning: warnsOfHidden(text) };
  } finally { terminal.dispose(); }
}
function measure(id: string, data: Record<string, string | number | boolean>) {
  console.info("APPROVAL_SANITIZE_R3 " + JSON.stringify({ id, ...data }));
}

const families = ["CJK", "FULLWIDTH", "EMOJI"] as const;
type Family = typeof families[number];
// BMP emoji with default wide presentation: unlike surrogate-pair emoji these have
// one UTF-16 unit but occupy two terminal cells. All payloads are built at runtime.
const emoji = [0x231a, 0x231b, 0x23e9, 0x23ea, 0x23eb, 0x23ec, 0x23f0, 0x23f3,
  0x2614, 0x2615, 0x2648, 0x2649, 0x264a, 0x264b, 0x264c, 0x264d,
  0x264e, 0x264f, 0x2650, 0x2651, 0x2652, 0x2653, 0x267f, 0x2693,
  0x26a1, 0x26aa, 0x26ab, 0x26bd];
function wideLines(family: Family, columns: number, count: number) {
  const repeats = columns === 120 ? 100 : 25;
  const glyphs = Array.from({ length: count }, (_, index) => cp(family === "CJK" ? 0x754c + index
    : family === "FULLWIDTH" ? 0xff21 + index : emoji[index]!));
  const content = glyphs.map((glyph, index) => glyph.repeat(repeats) + (index === 0 ? cp(0x200b) : "")).join("\n");
  return { content, glyphs, repeats };
}
const glyphCount = (text: string, glyph: string) => text.split(glyph).length - 1;

// COVERAGE-004 / REG2-002. The two lens heights are included in the sweep;
// count=rows-13 hits the tight-plan boundary (20 rows at height 33).
for (const family of families) for (const columns of [120, 40]) {
  for (const rows of [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 24, 28, 32, 33, 34, 40, 80]) {
    const count = rows === 80 ? 20 : Math.max(1, rows - 13);
    const id = `AS3-C004-${family}-C${columns}-R${rows}`;
    it(id, async () => {
      const fixture = wideLines(family, columns, count);
      const request = await writeRequest(id, fixture.content);
      expect(request.kind === "file_edit" && request.hasHiddenControlCharacters === true
        && fixture.glyphs.every((glyph) => request.detail?.includes(glyph)),
      `${id}: real preview carries every wide change and warning provenance`).toBe(true);
      const view = mount(request, columns, rows);
      try {
        await promptCounts(); await pause();
        const screen = await painted(view.lastFrame() ?? "", columns, rows);
        const allPainted = fixture.glyphs.every((glyph) => glyphCount(screen.text, glyph) === fixture.repeats);
        // The content has a hidden character, so the first yes only opens the whole text.
        arm(); view.stdin.write("1"); await keyAlone(); await pause();
        expect.soft(view.decisions, `${id}: the first yes alone approves nothing, seen or unseen`).toEqual([]);
        if (rows === 80) {
          const opened = await painted(view.lastFrame() ?? "", columns, rows);
          expect(opened.warning && fixture.glyphs.every((glyph) => glyphCount(opened.text, glyph) === fixture.repeats),
            `${id}: the second yes comes with the warning and every wide change on the screen`).toBe(true);
          // "No" is marked below it, so the yes is a key of its own again.
          arm(); view.stdin.write("1"); await keyAlone(); await pause();
        }
        const once = view.decisions.includes("once");
        measure(id, { columns, rows, count, allPainted, warning: screen.warning, once });
        if (rows === 80) expect(allPainted && once && screen.warning,
          `${id}: fully painted wide changes remain approvable`).toBe(true);
      } finally { view.unmount(); }
      const other = mount(request, columns, rows);
      try {
        // A large card takes long to draw: time moved on before its prompt counts is lost, and the Enter with it.
        await promptCounts(); await pause(); arm(); other.stdin.write(cp(13)); await enterCounts();
        // "No" is marked for what holds characters that nobody sees.
        expect.soft(other.decisions, `${id}: the opening Enter is a no, seen or unseen`).toEqual(["deny"]);
      } finally { other.unmount(); }
    });
  }
}

// Retain the exact ASCII boundary counts as wide-input controls, without replacing r2 tests.
for (const [count, rows] of [[6, 11], [7, 12]] as const) {
  const id = `AS3-C004-BOUNDARY-N${count}-R${rows}`;
  it(id, async () => {
    const fixture = wideLines("CJK", 120, count);
    const view = mount(await writeRequest(id, fixture.content), 120, rows);
    try {
      await pause(); arm(); view.stdin.write("1"); await keyAlone(); await pause();
      expect(!view.decisions.includes("once"), `${id}: explicit once stays disarmed at the warning boundary`).toBe(true);
    } finally { view.unmount(); }
  });
}

// Full-view paging must not credit a logical row whose physical continuation was offscreen.
for (const family of families) for (const columns of [120, 40]) {
  const id = `AS3-C004-PAGES-${family}-C${columns}`;
  it(id, async () => {
    const fixture = wideLines(family, columns, 20);
    const view = mount(await writeRequest(id, fixture.content), columns, 18);
    /** The painted rows of each glyph: a change can end on the page behind the one where it begins. */
    const seen = new Map(fixture.glyphs.map((glyph) => [glyph, new Set<string>()]));
    const look = async () => {
      const screen = await painted(view.lastFrame() ?? "", columns, 18);
      for (const row of screen.text.split("\n")) for (const glyph of fixture.glyphs) if (row.includes(glyph)) seen.get(glyph)!.add(row.trim());
    };
    const allSeen = () => fixture.glyphs.every((glyph) =>
      [...seen.get(glyph)!].reduce((sum, row) => sum + glyphCount(row, glyph), 0) === fixture.repeats);
    const says = () => (view.lastFrame() ?? "").replace(/[\s║]+/gu, " ");
    const saysUnseen = () => /\d+ (?:is|are) left/u.test(says());
    try {
      await pause(); arm(); view.stdin.write("v"); await keyAlone(); await pause();
      expect(says().includes("Nothing has run yet"), `${id}: real full view opened`).toBe(true);
      await look();
      expect(!allSeen() && saysUnseen(), `${id}: the first page says that there is more`).toBe(true);
      for (let page = 0; page < 4; page += 1) {
        view.stdin.write(" "); await pause();
        await look();
      }
      // What was never painted is not counted as seen: the line below the text says how much is left.
      expect(allSeen() || saysUnseen(),
        `${id}: paged review cannot credit offscreen wide continuations`).toBe(true);
      view.stdin.write("q"); await pause(); view.stdin.write("1"); await keyAlone(); await pause();
      const once = view.decisions.includes("once");
      measure(id, { columns, rows: 18, allPainted: allSeen(), once });
      expect(!once, `${id}: hidden characters always take a second key`).toBe(true);
    } finally { view.unmount(); }
  });
}

const cardTypes = ["EDIT", "NEW", "COMMAND", "MCP"] as const;
type Card = typeof cardTypes[number];
async function cardRequest(id: string, card: Card) {
  const producer: Producer = card === "EDIT" ? "EDITNEW" : card === "NEW" ? "WRITENEW"
    : card === "COMMAND" ? "TERMEXEC" : "MCPARGS";
  // Only a trusted folder offers to remember an answer for a tool (tool-answers-need-trust.test.tsx).
  if (card === "MCP") recordDirectoryTrustDecision({ workspaceRoot: directory, decision: "trusted", sessionId: id, env: { OMEGA_HOME: directory } });
  return produce(id, producerInput(producer, "fixture" + cp(0xfeff)));
}
// COVERAGE-005. Every grant the real producer offers is tested; edit cards deliberately
// do not offer a durable always grant. Once, session and always all have generous-size controls.
for (const card of cardTypes) {
  const grants: readonly TuiApprovalDecision[] = card === "EDIT" || card === "NEW"
    ? ["once", "session"] : ["once", "session", "always"];
  for (const grant of grants) for (const [columns, rows] of [[10, 8], [20, 6], [120, 3],
    [10, 9], [10, 10], [10, 11], [10, 12], [120, 40]] as const) {
    const id = `AS3-C005-${card}-${grant}-C${columns}-R${rows}`;
    it(id, async () => {
      const request = await cardRequest(id, card);
      expect(request.hasHiddenControlCharacters === true && request.allowedDecisions?.includes(grant) === true,
        `${id}: producer carries warning and offers the tested grant`).toBe(true);
      const view = mount(request, columns, rows);
      try {
        await pause();
        const screen = await painted(view.lastFrame() ?? "", columns, rows);
        const digit = grant === "once" ? "1" : grant === "session" ? "2" : "3";
        const grantedNow = () => view.decisions.some((decision) => decision !== "deny");
        arm(); view.stdin.write(digit); await keyAlone(); await pause();
        expect(!grantedNow(), `${id}: hidden characters always take a second key`).toBe(true);
        const opened = await painted(view.lastFrame() ?? "", columns, rows);
        arm(); view.stdin.write(digit); await keyAlone(); await pause();
        // 2 and 3 only mark the yes that covers more, and an Enter takes it. Enter again saves a choice that is kept for good.
        if (grant !== "once" && rows === 40) expect(!grantedNow(), `${id}: the digit of a yes that covers more is no answer`).toBe(true);
        for (let enter = 0; enter < (grant === "once" ? 0 : grant === "session" ? 1 : 2); enter += 1) {
          arm(); view.stdin.write(cp(13)); await enterCounts();
        }
        const granted = grantedNow();
        measure(id, { columns, rows, warning: screen.warning, granted });
        expect.soft((screen.warning && opened.warning) || !granted, `${id}: an incompletely painted warning disarms every grant`).toBe(true);
        if (rows === 40) expect(screen.warning && view.decisions.includes(grant),
          `${id}: fully visible warning permits the explicit grant`).toBe(true);
      } finally { view.unmount(); }
    });
  }
  const id = `AS3-C005-DECLINE-${card}`;
  it(id, async () => {
    const view = mount(await cardRequest(id, card), 10, 8);
    try {
      await pause(); arm(); view.stdin.write(cp(27)); await pause();
      expect(view.decisions.length === 1 && view.decisions[0] === "deny",
        `${id}: decline remains available when warning cannot fit`).toBe(true);
    } finally { view.unmount(); }
  });
  const resizedId = `AS3-C005-RESIZE-${card}`;
  it(resizedId, async () => {
    const view = mount(await cardRequest(resizedId, card), 10, 8);
    try {
      await pause(); view.resize(120, 40); await pause();
      const screen = await painted(view.lastFrame() ?? "", 120, 40);
      arm(); view.stdin.write("1"); await keyAlone(); await pause();
      expect(view.decisions.length === 0, `${resizedId}: hidden characters always take a second key`).toBe(true);
      arm(); view.stdin.write("1"); await keyAlone(); await pause();
      expect(screen.warning && view.decisions.includes("once"),
        `${resizedId}: expanding to a fully reviewed card permits explicit once`).toBe(true);
    } finally { view.unmount(); }
  });
}

// REG2-001. Above the real unifiedDiff budget, the hunk-only fallback is not a review:
// the real gate refuses such a write before any card, so no key can grant it.
for (const hidden of [false, true]) {
  const id = `AS3-REG2001-${hidden ? "HIDDEN" : "PRINTABLE"}`;
  it(id, async () => {
    const current = Array.from({ length: 1001 }, (_, index) => `old${index}`).join("\n");
    const proposed = Array.from({ length: 1001 }, (_, index) => `replacement${index}`
      + (hidden && index === 1000 ? cp(0x200b) : "")).join("\n");
    const input = producerInput("WRITEADDED", "fixture");
    let asked = 0;
    const result = await makeChatApproveTool({ isTty: true, color: false, confirm: async () => { asked += 1; return true; } },
      true, fixtureSandbox({ ...input, current, workspace: directory }), false, () => [],
      undefined, undefined, undefined, undefined,
      directoryTrustAutoApprovalGate({ workspaceRoot: directory, env: { OMEGA_HOME: directory } }))(
      asBuiltInCall({ ...input.request, arguments: { path: "fixture.txt", content: proposed } }));
    measure(id, { asked, approved: result.approved });
    expect(asked, `${id}: nobody is asked about a change the card cannot show`).toBe(0);
    expect(result.approved, `${id}: undisplayable changed content never counts as fully reviewed`).toBe(false);
    expect(isPostureRefusal(result), `${id}: refused as a limit of the card`).toBe(true);
    expect(result.reason, `${id}: the refusal says why`).toMatch(/too large to show/u);
  });
}
