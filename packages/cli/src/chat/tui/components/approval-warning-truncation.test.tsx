import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { keyAlone, ownPromptTime } from "../prompt-ready.test-helper.js";
import * as layout from "./approval-card-layout.js";
import * as questions from "./approval-question.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalRequest } from "../types.js";

const ESC = String.fromCodePoint(27);
const CTRL_O = String.fromCodePoint(15);
const UP = `${ESC}[A`;
/** On a question and on every page of its opened text. */
const WARNING = "It holds characters that cannot be seen; they are shown here as codes.";
/** On the card of a window that has no room for the question. */
const SMALL_WARNING = "Hidden characters found. View hides unsafe types; you approve the original.";
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
const rowsOf = (frame: string): string[] => frame
  .split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("").replace(/You(\s+)❯/gu, "   $1❯")
  .split("\n").map((row) => row.replace(/^[\s║│╭╮╰╯─]+|[\s║│╭╮╰╯─]+$/gu, ""));
const prose = (frame: string) => rowsOf(frame).join(" ").replace(/\s+/gu, " ");

beforeEach(() => {
  ownPromptTime();
  vi.stubEnv("OMEGA_OFFLINE", "1");
  vi.stubEnv("NO_COLOR", "1");
  vi.stubEnv("FORCE_COLOR", undefined);
  vi.stubGlobal("fetch", async () => { throw new Error("ASWT: network forbidden"); });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

/** Longer than the choices have to stand below a text that was read to its end before one of them counts: three seconds. */
const READ_MS = 3_100;
/** Rows of a long command on the question. Known without consulting the planner. */
const SHOWN = 2;
// One warning originates in the first row that has no room on the question;
// the other originates in the visible prefix. Both requests need multiple pages.
const probes = [
  { id: "HIDDEN-TAIL", point: 0x200b, line: SHOWN },
  { id: "UNSAFE-PREFIX", point: 0x202e, line: 0 }
] as const;
function fixture(probe: (typeof probes)[number]) {
  const plainLines = Array.from({ length: 60 }, (_, index) => `/bin/echo w${String(index).padStart(4, "0")}`);
  const point = String.fromCodePoint(probe.point);
  const lines = plainLines.map((line, index) => line + (index === probe.line ? point : ""));
  const command = lines.join("\n");
  return { plainLines, point, command, total: Buffer.byteLength(command, "utf8") };
}
const request = (command: string): TuiApprovalRequest => ({
  id: "ASWT", command, risk: "high", kind: "command", allowedDecisions: ["once", "session", "deny"]
});
function lastResult<T>(plans: { mock: { results: readonly { type: string; value?: unknown }[] } }): T {
  const result = plans.mock.results.at(-1);
  expect(result?.type).toBe("return");
  return result!.value as T;
}
const lastPlan = (plans: Parameters<typeof lastResult>[0]) => lastResult<layout.ApprovalCardPlan>(plans);
const lastQuestion = (plans: Parameters<typeof lastResult>[0]) => lastResult<questions.QuestionPlan>(plans);

// K1 (c2.5) retains the lossless expectation below; c2.4 does not claim it.
// A lossless, terminal-safe escaped representation is acceptable; silently
// deleting the fixture code point is not. Do not use the production sanitizer
// to construct the expected command: that would bless the very byte loss at issue.
function decodeFixturePoint(text: string, point: number): string {
  const slash = String.fromCodePoint(92);
  for (const hex of [point.toString(16), point.toString(16).toUpperCase()]) {
    for (const spelling of [`${slash}u${hex.padStart(4, "0")}`, `${slash}u{${hex}}`]) {
      text = text.split(spelling).join(String.fromCodePoint(point));
    }
  }
  return text;
}

/** The parts of a question or of its opened text, with an empty row between them: what is asked, the text, the choices, the last line. */
function partsOf(frame: string): string[][] {
  const parts: string[][] = [[]];
  for (const each of rowsOf(frame)) {
    // Who chooses stands in the margin beside the choices; the edges of the surface are empty rows.
    const row = /^(?:▄+|▀+)$/u.test(each) ? "" : each;
    if (row === "") parts.push([]);
    else parts.at(-1)!.push(row);
  }
  const some = parts.filter(({ length }) => length > 0); // an empty row can stand above the question and below it
  // The title, and what has to be known before a yes, are the head; the text stands directly above the choices.
  const choices = some.findIndex((rows) => rows.some((row) => /^(?:❯ )?No$/u.test(row)));
  return [some.slice(0, choices - 1).flat(), ...some.slice(choices - 1)];
}
const isOpen = (frame: string): boolean => prose(frame).includes("Nothing has run yet");

async function readEveryPage(view: ReturnType<typeof render>, onDecide: ReturnType<typeof vi.fn>, rows: number): Promise<string> {
  // A first yes has opened it already.
  if (!isOpen(view.lastFrame() ?? "")) view.stdin.write(CTRL_O);
  await pause();
  expect(isOpen(view.lastFrame() ?? "")).toBe(true);
  const seen: string[] = [];
  let pages = 0;
  let reachedEnd = false;
  /** Checks what stands there now, and gives the number of rows that were on no screen yet. */
  const look = (): number => {
    const frame = view.lastFrame() ?? "";
    expect(frame.split("\n").length).toBeLessThanOrEqual(rows - 2);
    const [head, body, choices] = partsOf(frame);
    expect(head!.join(" "), `warning remains visible on pager page ${pages + 1}`).toContain(WARNING);
    expect(body!.length).toBeGreaterThan(0);
    // Each page goes on from a row of the one before, so no row was left out between them.
    const from = seen.length === 0 ? 0 : seen.indexOf(body![0]!);
    expect(from, `page ${pages + 1} goes on where the one before ended`).toBeGreaterThanOrEqual(0);
    for (const [offset, line] of body!.entries()) {
      if (from + offset < seen.length) expect(line).toBe(seen[from + offset]);
      else seen.push(line);
    }
    const said = choices!.join(" ").replace(/\s+/gu, " ");
    const left = Number(/Show the next (?:\d+ lines|line), (\d+) (?:is|are) left/u.exec(said)?.[1] ?? 0);
    expect(left, `page ${pages + 1} says how many rows were on no screen yet`).toBe(60 - seen.length);
    expect(/(?:^| )Yes/u.test(said), `page ${pages + 1}: a yes stands there when all rows were on the screen, and not before`).toBe(left === 0);
    return left;
  };
  for (; pages < 40; pages += 1) {
    look();
    // The clock stands still here: no key counts as consent before the text has stood there for its time. What the card says
    // to such a key can be shorter than its last line, and then one row more stands there.
    let left = 60;
    for (const key of ["\r", "1", "2"]) {
      view.stdin.write(key);
      await pause();
      expect(onDecide).not.toHaveBeenCalled();
      left = look();
    }
    if (left === 0) { reachedEnd = true; break; }
    view.stdin.write(" ");
    await pause();
  }
  expect(reachedEnd).toBe(true);
  expect(pages).toBeGreaterThan(0);
  expect(seen).toHaveLength(60);
  return seen.join("\n");
}

/** Presses 1 until something is decided. Gives the rows that stood there, page by page, before the last press. */
async function yesToTheEnd(view: ReturnType<typeof render>, onDecide: ReturnType<typeof vi.fn>): Promise<Set<string>> {
  const seen = new Set<string>();
  for (let presses = 0; presses < 40 && onDecide.mock.calls.length === 0; presses += 1) {
    vi.advanceTimersByTime(READ_MS);
    view.stdin.write("1"); await keyAlone(); await pause();
    if (onDecide.mock.calls.length > 0) break;
    const frame = view.lastFrame() ?? "";
    expect(isOpen(frame) && prose(frame).includes(WARNING)).toBe(true);
    for (const row of partsOf(frame)[1]!) seen.add(row);
  }
  return seen;
}

// FS-R3's new warning-plus-truncation spec. The approved wrapper runs this beside
// the ruling-226 and restore-11row specs; that is not certification.
describe("warning-plus-truncation retains disclosure before consent", () => {
  for (const probe of probes) {
    it(`ASWT-PREVIEW-${probe.id}: c2.4 warning discloses the codes and survives the cap of a question with the count of the other rows`, async () => {
      const input = fixture(probe);
      const plans = vi.spyOn(questions, "planQuestion");
      const onDecide = vi.fn();
      const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={request(input.command)}
        columns={100} rows={40} onDecide={onDecide} />);
      try {
        await pause();
        const frame = view.lastFrame() ?? "";
        const plan = lastQuestion(plans);
        expect(input.total).toBe(962);
        expect(plan.body).toHaveLength(SHOWN);
        expect(plan.hiddenRows).toBe(60 - SHOWN);
        expect(plan.reasons).toContain(WARNING);
        expect(plan.fits).toBe(true);
        expect(frame.split("\n").length).toBeLessThanOrEqual(38);
        const [head, body, choices, last] = partsOf(frame);
        expect(head!.filter((row) => row === WARNING), `card ${probe.id}`).toHaveLength(1);
        expect(body!.map((row) => decodeFixturePoint(row, probe.point).split(input.point).join("")))
          .toEqual(input.plainLines.slice(0, SHOWN));
        expect(frame).not.toContain(input.plainLines[SHOWN]);
        // No yes stands there for what was not read, and nothing is chosen ahead.
        expect(choices).toEqual([`Show the rest first, ${60 - SHOWN} more lines`, "❯ No"]);
        expect(last).toEqual(["Or write what it should do instead.", "Up and Down choose · Enter answers · Esc denies"]);
        expect(onDecide).not.toHaveBeenCalled();
      } finally { view.unmount(); }
    });

    it(`ASWT-PAGES-${probe.id}: c2.4 every safe byte is reachable with the warning on every page before a full-command grant`, async () => {
      const input = fixture(probe);
      // Both hidden characters are written out as codes, so every byte of the command can be read.
      const safeCommand = input.command;
      expect(Buffer.byteLength(safeCommand, "utf8")).toBe(962);
      const onDecide = vi.fn();
      const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={request(input.command)}
        columns={100} rows={40} onDecide={onDecide} />);
      try {
        await pause();
        vi.advanceTimersByTime(2_000);
        view.stdin.write("1"); await keyAlone(); await pause();
        expect(onDecide).not.toHaveBeenCalled();
        expect(prose(view.lastFrame() ?? "")).toContain(WARNING);
        const complete = decodeFixturePoint(await readEveryPage(view, onDecide, 40), probe.point);
        expect(Buffer.from(complete, "utf8"), "c2.4 FS-R2: every safe byte is reachable before a grant; only sanitizer-removed code points may be dropped")
          .toEqual(Buffer.from(safeCommand, "utf8"));
        expect(onDecide).not.toHaveBeenCalled();
        view.stdin.write(CTRL_O); await pause();
        const returned = prose(view.lastFrame() ?? "");
        expect(returned).toContain(WARNING);
        // All of it was read. A yes to characters that nobody sees still stands only below the text, so the card counts it as before, and marks no.
        expect(returned).toContain(`Show the rest first, ${60 - SHOWN} more lines ❯ No`);
        expect(returned).not.toContain("Yes");
        expect((view.lastFrame() ?? "").split("\n").length).toBeLessThanOrEqual(38);
        expect(onDecide).not.toHaveBeenCalled();
        // Hidden characters always take two keys: the first one shows the command again, with the warning above it.
        vi.advanceTimersByTime(READ_MS);
        view.stdin.write("1"); await keyAlone(); await pause();
        expect(onDecide).not.toHaveBeenCalled();
        expect(prose(view.lastFrame() ?? "")).toContain(WARNING);
        expect(isOpen(view.lastFrame() ?? "")).toBe(true);
        // 2 stands for the yes that covers more: it only moves the mark there, and the last line says what an Enter does.
        vi.advanceTimersByTime(READ_MS);
        view.stdin.write("2"); await keyAlone(); await pause();
        expect(prose(view.lastFrame() ?? "")).toContain("❯ Yes, for exactly this until I close Omega");
        expect(prose(view.lastFrame() ?? "")).toContain("Enter: yes, for exactly this until I close Omega");
        expect(prose(view.lastFrame() ?? "")).toContain(WARNING);
        expect(onDecide).not.toHaveBeenCalled();
        vi.advanceTimersByTime(READ_MS);
        view.stdin.write("1"); await keyAlone(); await pause();
        expect(onDecide).toHaveBeenCalledTimes(1);
        expect(onDecide).toHaveBeenCalledWith("once");
      } finally { view.unmount(); }
    }, 20_000);

    it.skip(`K1 (c2.5) ASWT-PAGES-${probe.id}: every original code point is reachable losslessly before a grant`, async () => {
      const input = fixture(probe);
      const onDecide = vi.fn();
      const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={request(input.command)}
        columns={100} rows={40} onDecide={onDecide} />);
      try {
        await pause();
        vi.advanceTimersByTime(2_000);
        // A shortcut may not bypass the still-unseen command tail.
        view.stdin.write("1"); await keyAlone(); await pause();
        expect(onDecide).not.toHaveBeenCalled();
        expect(prose(view.lastFrame() ?? "")).toContain(WARNING);
        const complete = decodeFixturePoint(await readEveryPage(view, onDecide, 40), probe.point);
        // Soft only so the same failing case still exercises the subsequent grant
        // and records whether a lossy review was treated as sufficient consent.
        expect.soft(Buffer.from(complete, "utf8"), "FS-R2: all original command bytes, including the hidden code point, must be reachable")
          .toEqual(Buffer.from(input.command, "utf8"));
        expect(onDecide).not.toHaveBeenCalled();
        view.stdin.write(CTRL_O); await pause();
        const returned = prose(view.lastFrame() ?? "");
        expect(returned).toContain(WARNING);
        expect(returned).toContain(`Show the rest first, ${60 - SHOWN} more lines`);
        view.stdin.write(UP); await pause();
        const selected = prose(view.lastFrame() ?? "");
        expect(selected).toContain("❯ Show the rest first");
        expect(selected).toContain(WARNING);
        expect((view.lastFrame() ?? "").split("\n").length).toBeLessThanOrEqual(38);
        expect(onDecide).not.toHaveBeenCalled();
        await yesToTheEnd(view, onDecide);
        expect(onDecide).toHaveBeenCalledTimes(1);
        expect(onDecide).toHaveBeenCalledWith("once");
      } finally { view.unmount(); }
    });
  }

  it("ASWT-NARROW: FS-R1/FS-R2 an already-reviewed command cannot receive a grant when its warning-bearing card no longer fits", async () => {
    const input = fixture(probes[0]);
    const approval = request(input.command);
    const asked = vi.spyOn(questions, "planQuestion");
    const plans = vi.spyOn(layout, "planApprovalCard");
    const onDecide = vi.fn();
    const card = (rows: number) => <ApprovalOverlay theme={defaultTuiTheme} request={approval}
      columns={40} rows={rows} onDecide={onDecide} />;
    const view = render(card(40));
    try {
      await pause();
      vi.advanceTimersByTime(2_000);
      await readEveryPage(view, onDecide, 40);
      view.stdin.write(CTRL_O); await pause();
      expect(lastQuestion(asked).fits).toBe(true);
      // Keep id, command and width fixed. The older card of a low window is drawn there, and has no room either.
      view.rerender(card(5)); await pause();
      expect(lastQuestion(asked).fits).toBe(false);
      expect(lastPlan(plans).paintFits).toBe(false);
      expect(lastPlan(plans).warningVisible).toBe(false);
      expect(lastPlan(plans).chrome.warning).toBe(SMALL_WARNING);
      expect(prose(view.lastFrame() ?? "")).toContain(SMALL_WARNING);
      // Each yes twice, with its time in between: a second key does not get past the refusal.
      for (const key of ["1", "1", "2", "2"]) {
        vi.advanceTimersByTime(READ_MS);
        view.stdin.write(key); await keyAlone(); await pause();
        expect(onDecide).not.toHaveBeenCalled();
        expect(prose(view.lastFrame() ?? "")).toContain("window too small");
      }
      // And so with the arrows: up from "no" to a yes, then Enter.
      for (const key of [UP, UP, "\r"]) {
        vi.advanceTimersByTime(READ_MS);
        view.stdin.write(key); await pause();
      }
      expect(onDecide).not.toHaveBeenCalled();
      // Non-vacuous positive control: the same request becomes explicitly
      // approvable once its complete warning-bearing card fits again.
      view.rerender(card(40)); await pause();
      expect(lastQuestion(asked).fits).toBe(true);
      expect(prose(view.lastFrame() ?? "")).toContain(WARNING);
      const seen = await yesToTheEnd(view, onDecide);
      expect(seen.size, "all of it stood there once more before the yes that counted").toBe(60);
      expect(onDecide).toHaveBeenCalledTimes(1);
      expect(onDecide).toHaveBeenCalledWith("once");
    } finally { view.unmount(); }
  }, 30_000);
});
describe("a command with tabs", () => {
  it("counts the rows of the real command, and shows every line in the full view before a grant", async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `\t/bin/echo t${String(i).padStart(4, "0")}\t# step`);
    const command = lines.join("\n");
    const drawn = lines.map((line) => line.replaceAll("\t", "  "));
    const onDecide = vi.fn();
    const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={request(command)} columns={100} rows={40} onDecide={onDecide} />);
    const body = (): string[] => rowsOf(view.lastFrame() ?? "").filter((row) => row.includes("/bin/echo"));
    try {
      await pause();
      vi.advanceTimersByTime(2_000);
      expect(prose(view.lastFrame() ?? "")).toContain(`Show the rest first, ${60 - SHOWN} more lines ❯ No`);
      expect(body()).toEqual(drawn.slice(0, SHOWN).map((row) => row.trim()));
      view.stdin.write(CTRL_O); await pause();
      const seen = new Set<string>();
      for (let page = 0; page < 20 && seen.size < 60; page += 1) {
        for (const row of body()) seen.add(row);
        view.stdin.write(" "); await pause();
      }
      expect([...seen]).toEqual(drawn.map((row) => row.trim()));
      expect(onDecide).not.toHaveBeenCalled();
      view.stdin.write(CTRL_O); await pause();
      // It was read to its end, so from here one yes is enough. "No" is marked, and the plain yes stands above it.
      expect(prose(view.lastFrame() ?? "")).toContain(`Yes ❯ No Yes, for exactly this until I close Omega Show the whole text, ${60 - SHOWN} more lines`);
      view.stdin.write(UP); await pause();
      expect(prose(view.lastFrame() ?? "")).toContain("❯ Yes ");
      expect(onDecide).not.toHaveBeenCalled();
      view.stdin.write("\r"); await pause();
      expect(onDecide.mock.calls).toEqual([["once"]]);
    } finally { view.unmount(); }
  });
});

// A 1 and an Enter in the opened text wait a moment to be alone. The last lines can come on the screen while they wait: the
// choices stand there then, but the key was pressed for the line that shows more, and nobody has read those lines.
describe("a key that waits to be alone in the opened text", () => {
  const LINES = 60;
  /** The card marks its own yes here, so that an Enter which counts too much would say yes. */
  const edit: TuiApprovalRequest = {
    id: "ASWT-WAITS", command: "edit src/long.ts", risk: "moderate", factor: "file_edit", kind: "file_edit", workspaceContained: true, fromLocalGate: true,
    detail: Array.from({ length: LINES }, (_, index) => `+const line${index + 1} = ${index + 1};`).join("\n"), allowedDecisions: ["deny", "once"]
  };
  for (const [name, key] of [["1", "1"], ["Enter", "\r"]] as const) {
    it(`${name}: it is no yes when the window grows and the rest comes while it waits`, async () => {
      const onDecide = vi.fn();
      const card = (rows: number) => <ApprovalOverlay theme={defaultTuiTheme} request={edit} columns={100} rows={rows} onDecide={onDecide} />;
      const view = render(card(40));
      try {
        await pause();
        vi.advanceTimersByTime(READ_MS);
        view.stdin.write("1"); await keyAlone(); await pause();
        expect(prose(view.lastFrame() ?? "")).toMatch(/❯ Show the next \d+ lines, \d+ are left No /u);
        vi.advanceTimersByTime(READ_MS);
        view.stdin.write(key);
        view.rerender(card(90));
        await keyAlone(); await pause();
        // All of it stands there now, and the yes is marked. Nothing is decided.
        expect(prose(view.lastFrame() ?? "")).toContain(`+const line${LINES} = ${LINES};`);
        expect(prose(view.lastFrame() ?? "")).toContain("❯ Yes No ");
        expect(onDecide).not.toHaveBeenCalled();
        vi.advanceTimersByTime(2_000);
        view.stdin.write(key); await keyAlone(); await pause();
        expect(onDecide, "two seconds are not enough").not.toHaveBeenCalled();
        // And the same key is a yes once the choices have stood there for their time.
        vi.advanceTimersByTime(READ_MS);
        view.stdin.write(key); await keyAlone(); await pause();
        expect(onDecide.mock.calls).toEqual([["once"]]);
      } finally { view.unmount(); }
    }, 20_000);
  }

  // What the card says to the 1 can be one row shorter than the line it replaces. Then the page has room for one line more,
  // and that can be the last one. The widths are those around the place where the longer of the two begins to wrap.
  it.each([44, 45, 46, 47, 48, 49, 50, 51])("1: it is no yes when the last line comes because of what the card says to it, at %i columns", async (columns) => {
    const command = (count: number) => Array.from({ length: count }, (_, index) => `/bin/echo w${String(index).padStart(4, "0")}`).join("\n");
    const onDecide = vi.fn();
    const open = async (count: number) => {
      const view = render(<ApprovalOverlay theme={defaultTuiTheme} request={{ ...request(command(count)), allowedDecisions: ["once", "deny"] }}
        columns={columns} rows={20} onDecide={onDecide} />);
      await pause();
      vi.advanceTimersByTime(READ_MS);
      view.stdin.write(CTRL_O); await pause();
      // On the second page: a text of one page and one line has room on the closed card, whole.
      vi.advanceTimersByTime(READ_MS);
      view.stdin.write("1"); await keyAlone(); await pause();
      return { view, left: Number(/Show the next (?:\d+ lines|line), (\d+) (?:is|are) left/u.exec(prose(view.lastFrame() ?? ""))?.[1] ?? 0) };
    };
    const probe = await open(LINES);
    const seen = LINES - probe.left;
    probe.view.unmount();
    // One line more than two pages hold.
    const { view, left } = await open(seen + 1);
    try {
      expect(left).toBe(1);
      vi.advanceTimersByTime(READ_MS);
      view.stdin.write("1"); await pause();
      const whileItWaits = view.lastFrame() ?? "";
      await keyAlone(); await pause();
      // The last line came, with what the card says to the 1 or behind it.
      expect(prose(whileItWaits + "\n" + (view.lastFrame() ?? ""))).toContain(`w${String(seen).padStart(4, "0")}`);
      expect(onDecide, "the 1 was for the last line").not.toHaveBeenCalled();
      vi.advanceTimersByTime(READ_MS);
      view.stdin.write("1"); await keyAlone(); await pause();
      expect(onDecide.mock.calls).toEqual([["once"]]);
    } finally { view.unmount(); }
  }, 20_000);
});
