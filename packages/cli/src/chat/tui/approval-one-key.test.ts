import { describe, expect, it } from "vitest";
import { consentGesture, type ConsentKey } from "./consent-gesture.js";
import { approvalAction, approvalOptionsForRequest } from "./components/ApprovalOverlay.js";
import type { TuiApprovalDecision, TuiApprovalRequest } from "./types.js";

/**
 * F24 / F20 — the key matrix for one-key approval answers (consent rule 9), pure: no Ink, no stdin.
 *
 * Persona simulation (gpt-6-luna playing developers against the real TUI): people pressed → again and
 * again without Enter, typed "once", pressed Tab, and cards sat until timeout. Digits now answer in one
 * key — `1` once, `2` session, `3` always (which still asks for Enter) — but ONLY when the card is armed:
 * on screen for 600 ms, no stray text since it appeared, and past any arrival barrier. Every other digit
 * is the user's text, exactly as before. (Literals, not the exported constants, so this file runs
 * unchanged against the code before the fix and fails there on behaviour.)
 */

const ALL = ["deny", "once", "session", "always"] as const;
const DIGITS = ["1", "2", "3"] as const;
const EXPECTED: Record<(typeof DIGITS)[number], TuiApprovalDecision> = { "1": "once", "2": "session", "3": "always" };
const ARM_MS = 600;
/** D4 — how long a preempting card's arrival barrier holds (keys in flight), from when it appeared. */
const ARRIVAL_MS = 1_500;

/** Armed: on screen past the window, nothing typed, no arrival barrier. */
const ARMED = { shownMs: 5_000, strayText: false, arrivalBarrier: false } as const;
/** A preempting card inside its arrival window, but past the digit-arming window. */
const IN_FLIGHT = { ...ARMED, shownMs: 1_000, arrivalBarrier: true } as const;

const NAV_KEYS: readonly (readonly [string, ConsentKey])[] = [
  ["Enter", { return: true }],
  ["Tab", { tab: true }],
  ["Up", { upArrow: true }],
  ["Down", { downArrow: true }],
  ["Left", { leftArrow: true }],
  ["Right", { rightArrow: true }],
  ["Esc", { escape: true }]
];

const request: TuiApprovalRequest = { id: "r", command: "rm -rf build", risk: "high" };

describe("consentGesture · rule 9 digit shortcuts", () => {
  const keys = { "1": "once", "2": "session", "3": "always" } as const;

  it("an ARMED digit commits the option it names, and asks (never commits) for a persisted one", () => {
    expect(consentGesture("1", {}, 0, ALL, false, { persisted: ["always"] }, { keys, armed: true }))
      .toEqual({ kind: "commit", option: "once" });
    expect(consentGesture("2", {}, 0, ALL, false, { persisted: ["always"] }, { keys, armed: true }))
      .toEqual({ kind: "commit", option: "session" });
    expect(consentGesture("3", {}, 0, ALL, false, { persisted: ["always"] }, { keys, armed: true }))
      .toEqual({ kind: "confirm", option: "always", viaShortcut: true });
  });

  // A held key auto-repeats: `333` must not be a saved grant. The second step is always Enter.
  it("repeating the digit of a persisted grant asks again; it never commits", () => {
    expect(consentGesture("3", {}, 3, ALL, false, { persisted: ["always"], awaiting: "always" }, { keys, armed: true }))
      .toEqual({ kind: "confirm", option: "always", viaShortcut: true });
  });

  it("an UNARMED digit is text, exactly as before shortcuts existed", () => {
    for (const d of DIGITS) {
      expect(consentGesture(d, {}, 0, ALL, false, { persisted: ["always"] }, { keys, armed: false }))
        .toEqual({ kind: "text", text: d });
    }
  });

  it("a prompt with no shortcuts (the trust ceremony) keeps every digit as text", () => {
    for (const d of DIGITS) {
      expect(consentGesture(d, {}, 0, ALL, false, { persisted: ["always"] })).toEqual({ kind: "text", text: d });
    }
  });

  it("the Enter barrier also bars digits, Alt+digit is never a key, and chunks are paste", () => {
    expect(consentGesture("1", {}, 0, ALL, true, undefined, { keys, armed: true })).toEqual({ kind: "text", text: "1" });
    expect(consentGesture("1", { meta: true }, 0, ALL, false, undefined, { keys, armed: true }))
      .toEqual({ kind: "text", text: "1" });
    expect(consentGesture("12", {}, 0, ALL, false, undefined, { keys, armed: true })).toEqual({ kind: "text", text: "12" });
  });

  it("a digit whose option is not on offer, or that names nothing, is text", () => {
    expect(consentGesture("3", {}, 0, ["deny", "once"] as const, false, undefined, { keys, armed: true }))
      .toEqual({ kind: "text", text: "3" });
    for (const d of ["0", "4", "9"]) {
      expect(consentGesture(d, {}, 0, ALL, false, undefined, { keys, armed: true })).toEqual({ kind: "text", text: d });
    }
  });

  it("letters stay text even while the digits are armed (T4 is untouched)", () => {
    for (const ch of "ok do this instead / stop, run the tests first") {
      const g = consentGesture(ch, {}, 0, ALL, false, { persisted: ["always"] }, { keys, armed: true });
      expect(g.kind).not.toBe("commit");
      expect(g.kind).not.toBe("confirm");
    }
  });
});

describe("approvalAction · when a digit may decide", () => {
  it("armed: 1 once, 2 session, 3 asks for always", () => {
    expect(approvalAction("1", {}, 0, ALL, false, undefined, ARMED)).toEqual({ kind: "decide", decision: "once" });
    expect(approvalAction("2", {}, 0, ALL, false, undefined, ARMED)).toEqual({ kind: "decide", decision: "session" });
    expect(approvalAction("3", {}, 0, ALL, false, undefined, ARMED))
      .toEqual({ kind: "confirm", decision: "always", viaShortcut: true });
  });

  it("…and only Enter, on `always`, commits the saved grant after a `3`", () => {
    expect(approvalAction("3", {}, 3, ALL, false, "always", ARMED))
      .toEqual({ kind: "confirm", decision: "always", viaShortcut: true });
    expect(approvalAction("", { return: true }, 3, ALL, false, "always", ARMED)).toEqual({ kind: "decide", decision: "always" });
  });

  it("a different digit while `always` is asking takes that grant instead — the ask is never inherited", () => {
    expect(approvalAction("1", {}, 3, ALL, false, "always", ARMED)).toEqual({ kind: "decide", decision: "once" });
  });

  it("arms at 600 ms on screen, not a millisecond before", () => {
    for (const shownMs of [0, 1, 50, 300, ARM_MS - 1]) {
      for (const d of DIGITS) {
        expect(approvalAction(d, {}, 0, ALL, false, undefined, { ...ARMED, shownMs }), `${d}@${shownMs}ms`)
          .toEqual({ kind: "text", text: d });
      }
    }
    for (const shownMs of [ARM_MS, ARM_MS + 1, 60_000]) {
      expect(approvalAction("1", {}, 0, ALL, false, undefined, { ...ARMED, shownMs })).toEqual({ kind: "decide", decision: "once" });
    }
  });

  it("a nonsense clock (NaN, negative, infinite) never arms", () => {
    for (const shownMs of [Number.NaN, -1_000, Number.POSITIVE_INFINITY]) {
      expect(approvalAction("1", {}, 0, ALL, false, undefined, { ...ARMED, shownMs }).kind).toBe("text");
    }
  });

  it("after ANY stray text since the card appeared, every digit is text — even with the Enter barrier lifted", () => {
    for (const d of DIGITS) {
      // typed=false: a navigation key already disarmed the Enter barrier; the digits stay off regardless
      expect(approvalAction(d, {}, 0, ALL, false, undefined, { ...ARMED, strayText: true })).toEqual({ kind: "text", text: d });
      expect(approvalAction(d, {}, 0, ALL, true, undefined, { ...ARMED, strayText: true })).toEqual({ kind: "text", text: d });
    }
  });

  it("behind the arrival barrier a digit is text (kept for the draft), never a decision", () => {
    for (const d of DIGITS) {
      expect(approvalAction(d, {}, 0, ALL, false, undefined, IN_FLIGHT)).toEqual({ kind: "text", text: d });
    }
  });

  it("with no arming state (every caller before F24) digits are text", () => {
    for (const d of DIGITS) {
      expect(approvalAction(d, {}, 0, ALL)).toEqual({ kind: "text", text: d });
    }
  });

  it("a sentence ending in a digit, typed at an armed card, never decides", () => {
    // The overlay sets strayText on the first character; replay that bookkeeping over real sentences.
    for (const sentence of ["run step 1", "use node 22", "retry 3 times", "1"]) {
      let strayText = false;
      for (const ch of sentence) {
        const action = approvalAction(ch, {}, 0, ALL, strayText, undefined, { ...ARMED, shownMs: 50, strayText });
        expect(action.kind, `${JSON.stringify(sentence)} at ${JSON.stringify(ch)}`).toBe("text");
        strayText = true;
      }
    }
  });

  it("offers only the digits the card allows (allowedDecisions / allowPermanent / browser sign-in)", () => {
    const cases: readonly (readonly [TuiApprovalRequest, Record<string, TuiApprovalDecision | "text">])[] = [
      [{ ...request, allowedDecisions: ["once", "deny"] }, { "1": "once", "2": "text", "3": "text" }],
      [{ ...request, allowPermanent: false }, { "1": "once", "2": "session", "3": "text" }],
      [{ ...request, allowedDecisions: ["deny", "once", "always"] }, { "1": "once", "2": "text", "3": "always" }],
      [{ ...request, allowedDecisions: ["deny"] }, { "1": "text", "2": "text", "3": "text" }],
      [{ ...request, takeover: { kind: "browser_login_takeover" } }, { "1": "once", "2": "text", "3": "text" }]
    ];
    for (const [req, expected] of cases) {
      const opts = approvalOptionsForRequest(req);
      for (const d of DIGITS) {
        const action = approvalAction(d, {}, 0, opts, false, undefined, ARMED);
        const got = action.kind === "decide" || action.kind === "confirm" ? action.decision : action.kind;
        expect(got, `${JSON.stringify(opts)} · ${d}`).toBe(expected[d]);
      }
    }
    for (const d of DIGITS) {
      expect(EXPECTED[d]).not.toBe("deny"); // no digit ever means deny: Esc is deny's key
    }
  });
});

describe("approvalAction · arrival barrier and Esc (F20)", () => {
  const BARRIER = IN_FLIGHT;

  it("behind the arrival barrier the first non-text key is spent handing over the keys", () => {
    // From a middle index every key would otherwise act (a clamped key at an edge is a noop, which never
    // spent the barrier and still does not: it does nothing at all).
    for (const [name, key] of NAV_KEYS) {
      expect(approvalAction("", key, 1, ALL, false, undefined, BARRIER), name).toEqual({ kind: "handover" });
    }
  });

  it("typing, Ctrl-C and other chords pass the barrier exactly as before", () => {
    expect(approvalAction("g", {}, 0, ALL, false, undefined, BARRIER)).toEqual({ kind: "text", text: "g" });
    expect(approvalAction("c", { ctrl: true }, 0, ALL, false, undefined, BARRIER)).toEqual({ kind: "interrupt" });
    expect(approvalAction("t", { ctrl: true }, 0, ALL, false, undefined, BARRIER)).toEqual({ kind: "noop" });
  });

  // F20 — the typing proves the card has the person's attention; the first Esc denies (the safe side).
  it("Esc after stray typing denies on the FIRST press, even behind the arrival barrier", () => {
    const typedAtBarrier = { ...BARRIER, strayText: true } as const;
    expect(approvalAction("", { escape: true }, 0, ALL, true, undefined, typedAtBarrier))
      .toEqual({ kind: "decide", decision: "deny" });
    expect(approvalAction("", { escape: true }, 2, ALL, false, undefined, typedAtBarrier))
      .toEqual({ kind: "decide", decision: "deny" });
  });

  it("Esc after stray typing over the plain composer denies too", () => {
    expect(approvalAction("", { escape: true }, 1, ALL, true, undefined, { ...ARMED, strayText: true }))
      .toEqual({ kind: "decide", decision: "deny" });
  });

  it("only ESC passes after typing: Enter and the arrows are still spent at the barrier", () => {
    const typedAtBarrier = { ...BARRIER, strayText: true } as const;
    for (const [name, key] of NAV_KEYS.filter(([n]) => n !== "Esc")) {
      expect(approvalAction("", key, 1, ALL, true, undefined, typedAtBarrier), name).toEqual({ kind: "handover" });
    }
  });

  it("Enter right after typing is still refused (it must not commit a choice)", () => {
    for (let sel = 0; sel < ALL.length; sel += 1) {
      expect(approvalAction("", { return: true }, sel, ALL, true, undefined, { ...ARMED, strayText: true }).kind).toBe("refuse");
    }
  });

  it("a barrier with nothing typed still spends the first Esc (keys in flight were aimed at the overlay underneath)", () => {
    expect(approvalAction("", { escape: true }, 0, ALL, false, undefined, BARRIER)).toEqual({ kind: "handover" });
  });

  // D4 (stuck-states lane) — the barrier is for keys IN FLIGHT when the card took over. PTY flow f0007:
  // a card that preempted /ps had been on screen for two minutes when the person pressed Esc, and that
  // Esc was spent ("an approval opened over what you were doing — that key was not used"). Past the
  // arrival window a DENY is the card's: Esc, or Enter with deny highlighted. Deny is the safe side.
  it("past the arrival window a deny passes the barrier: Esc, and Enter on the highlighted deny", () => {
    for (const shownMs of [ARRIVAL_MS, 120_000]) {
      const late = { ...IN_FLIGHT, shownMs } as const;
      expect(approvalAction("", { escape: true }, 0, ALL, false, undefined, late), `${shownMs}`).toEqual({ kind: "decide", decision: "deny" });
      expect(approvalAction("", { return: true }, 0, ALL, false, undefined, late), `${shownMs}`).toEqual({ kind: "decide", decision: "deny" });
      // Esc denies from any highlight (it is the card's safe outcome, never "the highlighted option").
      expect(approvalAction("", { escape: true }, 2, ALL, false, undefined, late), `${shownMs}`).toEqual({ kind: "decide", decision: "deny" });
    }
  });

  // Review of the stuck-states lane (blocker): letting EVERY key through after the window turned a `2`
  // aimed at the /model picker's quick-pick into a SESSION grant (PTY spec digitpick, 3/3). Only the
  // deny direction passes late; everything that could move toward a grant still waits for the hand-over.
  it("past the arrival window nothing that could grant passes: arrows, Tab and Enter on a grant are spent, digits stay text", () => {
    for (const shownMs of [ARRIVAL_MS, 120_000]) {
      const late = { ...IN_FLIGHT, shownMs } as const;
      for (const [name, key] of NAV_KEYS.filter(([n]) => n !== "Esc")) {
        // From index 1 (`once` highlighted) every one of these would otherwise act — Enter would GRANT.
        expect(approvalAction("", key, 1, ALL, false, undefined, late), `${name} @${shownMs}`).toEqual({ kind: "handover" });
      }
      expect(approvalAction("", { downArrow: true }, 0, ALL, false, undefined, late), `Down from deny @${shownMs}`).toEqual({ kind: "handover" });
      for (const d of DIGITS) {
        expect(approvalAction(d, {}, 0, ALL, false, undefined, late), `${d} @${shownMs}`).toEqual({ kind: "text", text: d });
      }
      // A card that offers no deny opens on its least-permissive grant: Enter there is not a deny.
      expect(approvalAction("", { return: true }, 0, ["once"], false, undefined, late), `once-only @${shownMs}`).toEqual({ kind: "handover" });
      // Typing is still text, and Enter after typing still decides nothing.
      expect(approvalAction("g", {}, 0, ALL, false, undefined, late)).toEqual({ kind: "text", text: "g" });
      expect(approvalAction("", { return: true }, 0, ALL, true, undefined, { ...late, strayText: true })).toEqual({ kind: "handover" });
    }
  });

  it("just inside the arrival window even a deny is spent, and an unreadable clock never counts as late", () => {
    expect(approvalAction("", { escape: true }, 0, ALL, false, undefined, { ...IN_FLIGHT, shownMs: ARRIVAL_MS - 1 })).toEqual({ kind: "handover" });
    expect(approvalAction("", { return: true }, 0, ALL, false, undefined, { ...IN_FLIGHT, shownMs: ARRIVAL_MS - 1 })).toEqual({ kind: "handover" });
    expect(approvalAction("", { escape: true }, 0, ALL, false, undefined, { ...IN_FLIGHT, shownMs: Number.NaN })).toEqual({ kind: "handover" });
  });

  it("after the hand-over the card is armed as usual: a digit decides", () => {
    // The host clears `arrivalBarrier` on the hand-over; from then on rule 9 alone governs the digits.
    expect(approvalAction("2", {}, 0, ALL, false, undefined, { ...IN_FLIGHT, shownMs: 120_000, arrivalBarrier: false }))
      .toEqual({ kind: "decide", decision: "session" });
  });
});
