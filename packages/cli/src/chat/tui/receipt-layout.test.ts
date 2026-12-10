import { describe, expect, it } from "vitest";
import { receiptCellWidth, receiptHangingIndent, wrapReceiptLine, wrapReceiptText } from "./receipt-layout.js";

/**
 * OMEGA-QA-001 / OMEGA-QA-009 — the exact receipt rows the A.0 lane captured at 80x24, verbatim from
 * `status-formatters.ts`, `connection-surface.ts` and the `/apps` board. The transcript indents every
 * receipt by 2, so the usable width at an 80-column terminal is 78 and at 120 it is 118.
 */
const W80 = 78;
const W120 = 118;

const SETTINGS_OPERATOR =
  "    operator           : effort=medium · raw=off · verbose=off · theme=auto · keymap=default";
const SETTINGS_WORKSPACE =
  "    project/workspace  : ws / /home/dev/omega-workspaces/receipt-layout-fixture/xxan-over-long-project-folder-name/d3b16769/ws";
const AGENTS_WORKFLOW =
  "      workflow        no settled workflow route receipt yet | inspect=/route last --json | control=/route elastic|auto|direct|organism|society";
const TASKS_ROW =
  "    workflow no settled workflow route receipt yet | inspect=/route last --json | control=/route elastic|auto|direct|organism|society";
const CONNECT_ROW =
  "      Messaging apps: not set up — /copy-context prepares text you can paste anywhere";
const APPS_ROW =
  "      ● on  terminal-chat              builtin-chat       local        low    none · /apps";

/** Every physical line must fit the budget — that is the whole point of the primitive. */
const fitsWidth = (lines: readonly string[], width: number): boolean =>
  lines.every((line) => receiptCellWidth(line) <= width);

/** The atoms, in order, must survive a wrap exactly: nothing dropped, nothing invented. */
const atomsOf = (text: string): string[] => text.split(/\s+/u).filter((part) => part.length > 0);

/** Column (0-based) the continuation line starts its text at. */
const startColumn = (line: string): number => receiptCellWidth(line) - receiptCellWidth(line.trimStart());

describe("receiptCellWidth", () => {
  it("counts ASCII and the receipt separators as one cell", () => {
    expect(receiptCellWidth("effort=medium · raw=off")).toBe(23);
    expect(receiptCellWidth("── apps · 3 surface(s) ──")).toBe(25);
  });

  it("never under-counts a wide glyph", () => {
    expect(receiptCellWidth("日本")).toBe(4);
    expect(receiptCellWidth("🙂")).toBe(2);
  });
});

describe("wrapReceiptLine — a line that already fits", () => {
  it("returns it untouched at 80", () => {
    const row = "    backend            : echo";
    expect(wrapReceiptLine(row, W80)).toEqual([row]);
  });

  it("returns the 80-column offenders untouched at 120", () => {
    for (const row of [SETTINGS_OPERATOR, CONNECT_ROW, APPS_ROW]) {
      expect(wrapReceiptLine(row, W120)).toEqual([row]);
    }
  });
});

describe("wrapReceiptLine — column-aligned rows (OMEGA-QA-001)", () => {
  it("hangs the /settings operator continuation under the value column, not at column 0", () => {
    const lines = wrapReceiptLine(SETTINGS_OPERATOR, W80);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0]).toBe("    operator           : effort=medium · raw=off · verbose=off · theme=auto ·");
    // `operator` (4 indent + 8) + 11 spaces + `: ` → the value column is 25.
    expect(startColumn(lines[1]!)).toBe(25);
    expect(lines[1]!.trimStart()).toBe("keymap=default");
    expect(fitsWidth(lines, W80)).toBe(true);
  });

  it("never splits a key=value token", () => {
    const lines = wrapReceiptLine(SETTINGS_OPERATOR, W80);
    for (const token of ["effort=medium", "raw=off", "verbose=off", "theme=auto", "keymap=default"]) {
      expect(lines.some((line) => line.includes(token))).toBe(true);
    }
  });

  it("breaks a path too long for any line at the value column and loses nothing", () => {
    const lines = wrapReceiptLine(SETTINGS_WORKSPACE, W80);
    expect(fitsWidth(lines, W80)).toBe(true);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines.slice(1)) expect(startColumn(line)).toBe(25);
    // Removing each continuation's hanging indent must reconstruct the row byte for byte.
    expect(lines.join("\n").replaceAll(`\n${" ".repeat(25)}`, "")).toBe(SETTINGS_WORKSPACE);
  });

  it("keeps a label and the head of its over-long value on the same line", () => {
    const row = `      workspace   /private/tmp/${"segment/".repeat(20)}ws`;
    const lines = wrapReceiptLine(row, W80);
    expect(lines[0]).toContain("workspace   /private/tmp/");
    expect(fitsWidth(lines, W80)).toBe(true);
  });

  it("keeps the /agents workflow row's key=value atoms whole (OMEGA-QA-009)", () => {
    const lines = wrapReceiptLine(AGENTS_WORKFLOW, W80);
    expect(fitsWidth(lines, W80)).toBe(true);
    expect(lines.some((line) => line.includes("inspect=/route"))).toBe(true);
    expect(lines.some((line) => line.includes("control=/route"))).toBe(true);
    expect(atomsOf(lines.join(" "))).toEqual(atomsOf(AGENTS_WORKFLOW));
    for (const line of lines.slice(1)) expect(startColumn(line)).toBe(22);
  });

  it("hangs an /apps board row under its name column", () => {
    const lines = wrapReceiptLine(APPS_ROW, W80);
    expect(fitsWidth(lines, W80)).toBe(true);
    expect(lines.length).toBe(2);
    expect(startColumn(lines[1]!)).toBe(12);
    expect(lines[1]!.trimStart()).toBe("none · /apps");
  });
});

describe("wrapReceiptLine — sentence rows (OMEGA-QA-009)", () => {
  it("hangs a `label: sentence` row under the sentence, not at column 0", () => {
    const lines = wrapReceiptLine(CONNECT_ROW, W80);
    expect(fitsWidth(lines, W80)).toBe(true);
    expect(lines.length).toBe(2);
    // `Messaging apps` (14) + `: ` starts the sentence at 6 + 16 = 22.
    expect(startColumn(lines[1]!)).toBe(22);
    expect(lines[1]!.trimStart()).toBe("anywhere");
  });

  it("wraps a single-spaced row at word boundaries under its own indent", () => {
    const lines = wrapReceiptLine(TASKS_ROW, W80);
    expect(fitsWidth(lines, W80)).toBe(true);
    for (const line of lines.slice(1)) expect(startColumn(line)).toBe(4);
    expect(atomsOf(lines.join(" "))).toEqual(atomsOf(TASKS_ROW));
  });

  it("treats a sentence that merely contains a colon as prose, not as a label", () => {
    const prose = "      Nothing was changed by this command. Details: /connect --json plus more words here to force a wrap";
    const lines = wrapReceiptLine(prose, W80);
    for (const line of lines.slice(1)) expect(startColumn(line)).toBe(6);
  });

  it("word-wraps unindented prose at column 0", () => {
    const prose = "The diff couldn't complete. [TUI-FILE-002] Check the connection and configuration, then retry.";
    const lines = wrapReceiptLine(prose, W80);
    expect(fitsWidth(lines, W80)).toBe(true);
    expect(startColumn(lines[1]!)).toBe(0);
    expect(atomsOf(lines.join(" "))).toEqual(atomsOf(prose));
  });
});

describe("receiptHangingIndent", () => {
  it("abandons a label column that would leave no room for the value", () => {
    const row = `    ${"label".padEnd(60)} : value that keeps going and going and going and going and going`;
    expect(receiptHangingIndent(row, W80)).toBe(4);
  });

  it("falls back to the indent when there is no label at all", () => {
    expect(receiptHangingIndent("      just a run of ordinary words with no label column", W80)).toBe(6);
  });
});

describe("wrapReceiptText", () => {
  it("preserves blank lines and wraps only the rows that overflow", () => {
    const text = ["", "  config:", SETTINGS_OPERATOR, "", "    backend            : echo"].join("\n");
    const lines = wrapReceiptText(text, W80);
    expect(lines[0]).toBe("");
    expect(lines[1]).toBe("  config:");
    expect(lines[3]!.trimStart()).toBe("keymap=default");
    expect(lines[4]).toBe("");
    expect(lines[5]).toBe("    backend            : echo");
  });

  it("is a no-op when every row fits", () => {
    const text = ["  config:", "    backend            : echo"].join("\n");
    expect(wrapReceiptText(text, W120)).toEqual(text.split("\n"));
  });

  it("keeps every line inside the budget at 80 and at 120", () => {
    const text = [SETTINGS_OPERATOR, SETTINGS_WORKSPACE, AGENTS_WORKFLOW, CONNECT_ROW, APPS_ROW].join("\n");
    expect(fitsWidth(wrapReceiptText(text, W80), W80)).toBe(true);
    expect(fitsWidth(wrapReceiptText(text, W120), W120)).toBe(true);
  });

  it("returns a degenerate width unchanged rather than shredding the receipt", () => {
    expect(wrapReceiptLine(SETTINGS_OPERATOR, 4)).toEqual([SETTINGS_OPERATOR]);
  });
});

/**
 * OMEGA-QA-009 / QA-0045 — a continuation may not open with a separator.
 *
 * The hanging-indent primitive reached `/agents`, `/connect`, `/apps` and `/settings`, and the
 * verifier confirmed those. `/tasks` renders its cockpit row single-spaced with ` | ` between
 * clauses, so it has no label column and correctly hangs at its own indent — but the wrap put the
 * bare `|` at the head of the continuation, which reads as a new, empty row:
 *
 *     workflow no settled workflow route receipt yet | inspect=/route last --json
 *     | control=/route elastic|auto|direct|organism|society
 *
 * The row was already going through this primitive. What was missing is that a separator is not a
 * clause: it belongs to the clause it follows.
 */
describe("a clause separator never leads a continuation (OMEGA-QA-009 / QA-0045)", () => {
  /** The exact `/tasks` row the verifier captured, at the transcript's own indent. */
  const TASKS_WORKFLOW =
    "    workflow no settled workflow route receipt yet | inspect=/route last --json | control=/route elastic|auto|direct|organism|society";

  const LEADING_SEPARATOR_RE = /^\s*[|·—–→,;]/u;

  it("does not begin any physical line with a bare separator", () => {
    for (const width of [80, 100, 120]) {
      const lines = wrapReceiptLine(TASKS_WORKFLOW, width);
      expect(lines.length, `width ${width} should wrap`).toBeGreaterThan(1);
      for (const line of lines.slice(1)) {
        expect(LEADING_SEPARATOR_RE.test(line), `width ${width}: "${line}"`).toBe(false);
      }
    }
  });

  it("keeps the separator with the clause it follows, so it travels down with it", () => {
    // At 80 the `--json |` unit does not fit, so the whole unit moves to the continuation rather
    // than leaving its `|` behind to lead the next line.
    const lines = wrapReceiptLine(TASKS_WORKFLOW, 80);
    expect(lines).toHaveLength(2);
    expect(lines[0]!.trimEnd().endsWith("inspect=/route last")).toBe(true);
    expect(lines[1]!.trimStart().startsWith("--json | control=/route")).toBe(true);
  });

  it("leaves a separator INSIDE a token alone", () => {
    const lines = wrapReceiptLine(TASKS_WORKFLOW, 80);
    expect(lines.join("\n")).toContain("elastic|auto|direct|organism|society");
  });

  it("loses no content and stays inside the budget", () => {
    for (const width of [80, 100, 120]) {
      const lines = wrapReceiptLine(TASKS_WORKFLOW, width);
      expect(lines.join(" ").split(/\s+/u).filter((t) => t.length > 0))
        .toEqual(TASKS_WORKFLOW.split(/\s+/u).filter((t) => t.length > 0));
      expect(fitsWidth(lines, width), `width ${width}`).toBe(true);
    }
  });

  it("applies to the other separators a receipt uses, not just the pipe", () => {
    const dotted = `    workflow ${"clause ".repeat(9)}· inspect=/route last --json · control=/route auto`;
    for (const line of wrapReceiptLine(dotted, 80).slice(1)) {
      expect(LEADING_SEPARATOR_RE.test(line), line).toBe(false);
    }
  });
});
