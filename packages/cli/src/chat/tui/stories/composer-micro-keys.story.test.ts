/**
 * TUI micro-fortress — composer keys, IME, and paste that must not submit or lie.
 * Isolated from Composer.test.tsx so concurrent TUI lanes cannot drop these pins.
 */
import { describe, expect, it } from "vitest";
import { applyComposerKey, type ComposerKey } from "../components/Composer.js";

function k(partial: Partial<ComposerKey> = {}): ComposerKey {
  return {
    return: false,
    shift: false,
    backspace: false,
    delete: false,
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    ctrl: false,
    meta: false,
    tab: false,
    escape: false,
    ...partial
  };
}

const noKeys = k();

describe("story: composer micro-keys — Ctrl-D, Tab, IME, paste", () => {
  it("Ctrl-D does not insert a stray d, submit, or pretend to EOF-exit", () => {
    const empty = applyComposerKey({ value: "", historyIndex: 0, cursor: 0 }, "d", k({ ctrl: true }), []);
    expect(empty.value).toBe("");
    expect(empty.submit).toBeUndefined();
    const draft = applyComposerKey({ value: "hi", historyIndex: 0, cursor: 2 }, "d", k({ ctrl: true }), []);
    expect(draft.value).toBe("hi");
    expect(draft.submit).toBeUndefined();
  });

  it("Tab is a no-op on plain text (slash menu / busy-queue own Tab)", () => {
    const r = applyComposerKey({ value: "hello", historyIndex: 0, cursor: 5 }, "", k({ tab: true }), []);
    expect(r.value).toBe("hello");
    expect(r.submit).toBeUndefined();
  });

  it("Tab completes a unique slash prefix when commands are offered", () => {
    const r = applyComposerKey({ value: "/he", historyIndex: 0 }, "", k({ tab: true }), [], ["/help", "/resume"]);
    expect(r.value).toBe("/help ");
  });

  it("inserts CJK / Hangul / emoji IME commits with meta set, without submitting", () => {
    const runs = ["\u65e5\u672c\u8a9e", "\ud55c\uae00", "\ud83d\udc4d"];
    for (const run of runs) {
      const r = applyComposerKey({ value: "", historyIndex: 0, cursor: 0 }, run, k({ meta: true }), []);
      expect(r.value).toBe(run);
      expect(r.submit).toBeUndefined();
    }
  });

  it("a JSON object paste inserts intact and does not submit", () => {
    const json = '{\n  "ok": true,\n  "pipe": "a | b"\n}';
    const r = applyComposerKey({ value: "", historyIndex: 0, cursor: 0 }, json, noKeys, []);
    expect(r.value).toBe(json);
    expect(r.submit).toBeUndefined();
  });

  it("a markdown fence paste inserts intact and does not submit", () => {
    const md = ["```ts", "const x = 1;", "```"].join("\n");
    const r = applyComposerKey({ value: "", historyIndex: 0, cursor: 0 }, md, noKeys, []);
    expect(r.value).toBe(md);
    expect(r.submit).toBeUndefined();
  });

  it("a huge paste collapses to a token when collapse is opted in", () => {
    const payload = "x".repeat(700);
    const r = applyComposerKey(
      { value: "", historyIndex: 0, cursor: 0 },
      payload,
      noKeys,
      [],
      [],
      { collapsePastes: true }
    );
    expect(r.value).toContain("pasted 700 chars");
    expect(r.value).not.toContain(payload);
    expect(r.collapsedPaste?.payload).toBe(payload);
    expect(r.submit).toBeUndefined();
  });

  it("without the collapse opt-in a huge paste inserts verbatim — the token is never a lie", () => {
    const payload = "x".repeat(700);
    const r = applyComposerKey({ value: "", historyIndex: 0, cursor: 0 }, payload, noKeys, []);
    expect(r.value).toBe(payload);
    expect(r.collapsedPaste).toBeUndefined();
    expect(r.submit).toBeUndefined();
  });

  it("xterm Shift+Enter CSI is a newline — never typed as `[27;2;13~`", () => {
    // Live PTY: modifyOtherKeys sent CSI 27;2;13~; Ink stripped ESC and the composer inserted the
    // rest as literal text (`omega-shift-a[27;2;13~omega-shift-b` on one line).
    for (const seq of ["[27;2;13~", "\x1b[27;2;13~", "[13;2u", "\x1b[13;2u"]) {
      const r = applyComposerKey({ value: "omega-shift-a", historyIndex: 0, cursor: "omega-shift-a".length }, seq, noKeys, []);
      expect(r.value, seq).toBe("omega-shift-a\n");
      expect(r.submit, seq).toBeUndefined();
      expect(r.value, seq).not.toContain("27;2;13");
      expect(r.value, seq).not.toContain("13;2u");
    }
  });

  it("ESC CR (advertised Option+Enter) is a newline, not a submit", () => {
    const r = applyComposerKey({ value: "omega-alt-a", historyIndex: 0, cursor: "omega-alt-a".length }, "\x1b\r", noKeys, []);
    expect(r.value).toBe("omega-alt-a\n");
    expect(r.submit).toBeUndefined();
  });

  it("Enter submits; Shift+Enter and Option+Enter insert a newline", () => {
    expect(applyComposerKey({ value: "go", historyIndex: 0 }, "", k({ return: true }), []).submit).toBe("go");
    const shift = applyComposerKey({ value: "go", historyIndex: 0 }, "", k({ return: true, shift: true }), []);
    expect(shift.value).toBe("go\n");
    expect(shift.submit).toBeUndefined();
    const alt = applyComposerKey({ value: "go", historyIndex: 0, cursor: 2 }, "", k({ return: true, meta: true }), []);
    expect(alt.value).toBe("go\n");
    expect(alt.submit).toBeUndefined();
  });

  it("Esc is a no-op in the reducer (idle clear / busy cancel live in App)", () => {
    const r = applyComposerKey({ value: "keep me", historyIndex: 0, cursor: 7 }, "", k({ escape: true }), []);
    expect(r.value).toBe("keep me");
    expect(r.submit).toBeUndefined();
  });
});
