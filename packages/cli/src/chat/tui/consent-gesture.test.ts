import { describe, expect, it } from "vitest";
import {
  CONSENT_DISARM_NOTICE,
  CONSENT_TYPING_REFUSAL,
  type ConsentKey,
  consentConfirmNotice,
  consentGesture,
  printableRun,
  safeDefaultIndex
} from "./consent-gesture.js";

/** Menu order after T4b: least permissive FIRST, so the prompt opens on index 0 and every grant is
 *  farther away. (It used to be `once · session · always · deny`, which left the SAVED grant one
 *  wrapping Tab from the opening index.) */
const OPTS = ["deny", "once", "session", "always"] as const;
const PERSISTED = ["always"] as const;

/** Every navigation key a distracted user can hit at a parked prompt, by name. */
const NAV_KEYS: readonly (readonly [string, ConsentKey])[] = [
  ["Tab", { tab: true }],
  ["Up", { upArrow: true }],
  ["Down", { downArrow: true }],
  ["Left", { leftArrow: true }],
  ["Right", { rightArrow: true }]
];
const ESC = "\u001b";

/** Every sentence below was typed at a REAL parked prompt during the T4 investigation. */
const SENTENCES = [
  "ok do this instead",
  "stop, run the tests first",
  "actually never mind just say hello",
  "yes please go ahead and do it",
  "deny that and start over"
];

describe("consentGesture · prose can never decide", () => {
  it("no character of any real sentence produces a decision", () => {
    for (const sentence of SENTENCES) {
      for (const ch of sentence) {
        for (let sel = 0; sel < OPTS.length; sel += 1) {
          const g = consentGesture(ch, {}, sel, OPTS, false);
          expect(g.kind).not.toBe("commit");
          expect(g.kind).not.toBe("cancel");
        }
      }
    }
  });

  it("every character of a sentence is preserved as text, so nothing is silently eaten", () => {
    for (const sentence of SENTENCES) {
      const rebuilt = [...sentence]
        .map((ch) => {
          const g = consentGesture(ch, {}, 0, OPTS, false);
          return g.kind === "text" ? g.text : "";
        })
        .join("");
      expect(rebuilt).toBe(sentence);
    }
  });

  // The half-fix that shipped first: letters inert, but a trailing Enter still decided — and a
  // trailing Enter is exactly how a user finishes typing a message.
  it("Enter after typing is REFUSED, with a reason to show the user", () => {
    const g = consentGesture("", { return: true }, 0, OPTS, true);
    expect(g).toEqual({ kind: "refuse", reason: CONSENT_TYPING_REFUSAL });
    expect(CONSENT_TYPING_REFUSAL).toMatch(/typing/i);
  });

  it("the refusal holds at every option and however many times Enter is pressed", () => {
    for (let sel = 0; sel < OPTS.length; sel += 1) {
      for (let press = 0; press < 5; press += 1) {
        expect(consentGesture("", { return: true }, sel, OPTS, true).kind).toBe("refuse");
      }
    }
  });
});

describe("consentGesture · the deliberate gesture still works", () => {
  it("Enter commits the highlighted option when the user has not been typing", () => {
    expect(consentGesture("", { return: true }, 0, OPTS, false)).toEqual({ kind: "commit", option: "deny" });
    expect(consentGesture("", { return: true }, 1, OPTS, false)).toEqual({ kind: "commit", option: "once" });
  });

  it("Esc always cancels — including after typing (it can only choose the safe outcome)", () => {
    expect(consentGesture("", { escape: true }, 0, OPTS, false)).toEqual({ kind: "cancel" });
    expect(consentGesture("", { escape: true }, 0, OPTS, true)).toEqual({ kind: "cancel" });
  });

  // T4b · rule 7 — Tab used to WRAP here (`sel < last ? +1 : -1`) while the arrows clamped, so from the
  // end of the menu one Tab stepped BACKWARD into the neighbouring option. Every key now clamps.
  it("arrows and Tab move within bounds, and NOTHING wraps", () => {
    expect(consentGesture("", { downArrow: true }, 0, OPTS, false)).toEqual({ kind: "move", delta: 1 });
    expect(consentGesture("", { upArrow: true }, 1, OPTS, false)).toEqual({ kind: "move", delta: -1 });
    expect(consentGesture("", { upArrow: true }, 0, OPTS, false)).toEqual({ kind: "noop" });
    expect(consentGesture("", { tab: true }, 0, OPTS, false)).toEqual({ kind: "move", delta: 1 });
    expect(consentGesture("", { tab: true }, OPTS.length - 1, OPTS, false)).toEqual({ kind: "noop" });
    expect(consentGesture("", { downArrow: true }, OPTS.length - 1, OPTS, false)).toEqual({ kind: "noop" });
    expect(consentGesture("", { rightArrow: true }, OPTS.length - 1, OPTS, false)).toEqual({ kind: "noop" });
  });

  it("an empty option list cannot be committed", () => {
    expect(consentGesture("", { return: true }, 0, [], false)).toEqual({ kind: "noop" });
  });
});

// ── T4b · ONE REFLEX KEYSTROKE MUST NOT REACH A GRANT ─────────────────────────────────────────────
// Reproduced on the real binary against a parked `chmod -R 777` (victim file 0o600 → 0o777): type an
// ordinary sentence, press Tab (the completion key of the composer this prompt REPLACES), press Enter
// → APPROVED as `always`, a SAVED rule. The barrier-clearing key was also the key that moved the
// highlight, and it moved it onto the most permissive option.
describe("consentGesture · a typed sentence plus ONE keystroke cannot reach a grant (T4b)", () => {
  it("every navigation key after typing DISARMS and moves nothing", () => {
    for (const [name, key] of NAV_KEYS) {
      const g = consentGesture("", key, 0, OPTS, true, { persisted: PERSISTED });
      expect(g, `${name} after typing`).toEqual({ kind: "disarm" });
    }
  });

  it("the disarm holds at every index — no key both lifts the barrier and moves", () => {
    for (let sel = 0; sel < OPTS.length; sel += 1) {
      for (const [name, key] of NAV_KEYS) {
        expect(consentGesture("", key, sel, OPTS, true, { persisted: PERSISTED }), `${name}@${sel}`)
          .toEqual({ kind: "disarm" });
      }
    }
  });

  // The pin the missing test would have caught: WHICH option is highlighted after one keystroke from
  // the opening state. A future reorder of the menu cannot silently re-create the trap.
  it("pins the landing option for every key from the opening state (typed, then one key, then Enter)", () => {
    const opening = safeDefaultIndex(OPTS, "deny");
    const landings: Record<string, string> = {};
    for (const [name, key] of NAV_KEYS) {
      const g = consentGesture("", key, opening, OPTS, true, { persisted: PERSISTED });
      // disarm moves nothing, so the landing index is still the opening one
      const sel = g.kind === "move" ? opening + g.delta : opening;
      landings[name] = OPTS[sel] ?? "(none)";
      // …and the Enter that follows takes exactly that option, which must never be a grant
      const after = consentGesture("", { return: true }, sel, OPTS, g.kind === "disarm" ? false : true, {
        persisted: PERSISTED
      });
      expect(after, `${name} then Enter`).toEqual({ kind: "commit", option: "deny" });
    }
    expect(landings).toEqual({ Tab: "deny", Up: "deny", Down: "deny", Left: "deny", Right: "deny" });
  });

  it("the disarm is announced — a user who thinks their Tab moved the choice will press Enter on it", () => {
    expect(CONSENT_DISARM_NOTICE).toMatch(/did NOT move/i);
  });

  it("Enter never disarms: it is refused again and again while the user has typed", () => {
    for (let press = 0; press < 5; press += 1) {
      expect(consentGesture("", { return: true }, 0, OPTS, true, { persisted: PERSISTED }))
        .toEqual({ kind: "refuse", reason: CONSENT_TYPING_REFUSAL });
    }
  });

  it("after the disarm, choosing still costs a SECOND, aimed keystroke", () => {
    // key 1: disarm (barrier down, highlight unmoved) — key 2: the actual move
    expect(consentGesture("", { tab: true }, 0, OPTS, true, { persisted: PERSISTED })).toEqual({ kind: "disarm" });
    expect(consentGesture("", { tab: true }, 0, OPTS, false, { persisted: PERSISTED }))
      .toEqual({ kind: "move", delta: 1 });
  });
});

// ── T4b · rule 8 — A GRANT THAT PERSISTS TAKES A SECOND, EXPLICIT ENTER ───────────────────────────
describe("consentGesture · persisted grants confirm twice", () => {
  const alwaysAt = OPTS.indexOf("always");

  it("the first Enter on a persisted option asks; it does NOT commit", () => {
    expect(consentGesture("", { return: true }, alwaysAt, OPTS, false, { persisted: PERSISTED }))
      .toEqual({ kind: "confirm", option: "always" });
  });

  it("the second Enter on the SAME option commits it", () => {
    expect(consentGesture("", { return: true }, alwaysAt, OPTS, false, { persisted: PERSISTED, awaiting: "always" }))
      .toEqual({ kind: "commit", option: "always" });
  });

  it("a confirmation armed for one option never commits another", () => {
    const onceAt = OPTS.indexOf("once");
    expect(consentGesture("", { return: true }, onceAt, OPTS, false, { persisted: PERSISTED, awaiting: "always" }))
      .toEqual({ kind: "commit", option: "once" });
  });

  it("non-persisted options still commit on the first Enter — the deliberate user is not slowed down", () => {
    for (const option of ["deny", "once", "session"] as const) {
      expect(consentGesture("", { return: true }, OPTS.indexOf(option), OPTS, false, { persisted: PERSISTED }))
        .toEqual({ kind: "commit", option });
    }
  });

  it("the confirmation says what it is confirming and that it outlives the run", () => {
    expect(consentConfirmNotice("always")).toContain("always");
    expect(consentConfirmNotice("always")).toMatch(/enter once more/i);
    expect(consentConfirmNotice("always")).toMatch(/outlive this run/i);
    // GATE-CT-011 — a reader who did not read the row must be able to tell from this line alone
    // that they are mid-gesture, not refused, and that the grant has NOT been written yet.
    expect(consentConfirmNotice("always")).toMatch(/would be saved/i);
    expect(consentConfirmNotice("always")).toMatch(/nothing is saved yet/i);
  });

  // F24 review — with digit shortcuts, "any other key to back out" was a promise the approval card broke:
  // `1` or `2` at the confirm step answers once / session (neither is saved). What every other key DOES
  // do is skip the SAVE, so that is what the notice says — true at the approval card and at the trust
  // ceremony alike, whether Enter or a digit asked.
  it("promises only what every other key does: it skips the SAVE, it does not undo the answer", () => {
    for (const viaShortcut of [false, true]) {
      const notice = consentConfirmNotice("always", viaShortcut);
      expect(notice).toMatch(/any other key to skip saving it/i);
      expect(notice).not.toMatch(/any other key to back out/i);
      expect(notice).toMatch(/nothing is saved yet/i);
    }
  });
});

describe("safeDefaultIndex", () => {
  it("opens on the safe option when it is offered", () => {
    expect(safeDefaultIndex(OPTS, "deny")).toBe(0);
    expect(safeDefaultIndex(["deny", "once"] as const, "deny")).toBe(0);
    expect(safeDefaultIndex(["once", "deny"] as const, "deny")).toBe(1);
  });

  // T4b — the fallback flipped from LAST to FIRST when the menus flipped to least-permissive-first.
  // Falling back to the last option of an escalating menu would open the prompt on the MOST permissive
  // choice on offer, which is the same class of mistake this file exists to prevent.
  it("falls back to the FIRST (least permissive) option when the safe one is absent", () => {
    expect(safeDefaultIndex(["once", "session"] as const, "deny" as never)).toBe(0);
    expect(safeDefaultIndex([] as const, "deny" as never)).toBe(0);
  });
});

describe("printableRun", () => {
  it("keeps ordinary typing", () => {
    expect(printableRun("ok do this instead")).toBe("ok do this instead");
    expect(printableRun("é 漢字 🙂")).toBe("é 漢字 🙂");
  });

  // T2's `[201~` reached the composer and got SENT. A control sequence is not typing, and must never
  // be handed to the draft as if it were.
  it("rejects any chunk containing ESC, so sequence garbage never enters the draft", () => {
    expect(printableRun(`${ESC}[B`)).toBeUndefined();
    expect(printableRun(`${ESC}[200~`)).toBeUndefined();
    expect(printableRun(`${ESC}[201~`)).toBeUndefined();
    expect(printableRun(ESC)).toBeUndefined();
  });

  it("normalises line breaks to content — a coalesced chunk is a paste, never a submit", () => {
    expect(printableRun("ship it\r")).toBe("ship it\n");
    expect(printableRun("a\r\nb")).toBe("a\n\nb");
  });

  it("drops other control bytes and reports nothing when there is no content", () => {
    expect(printableRun("")).toBeUndefined();
    expect(printableRun("\u0001")).toBeUndefined();
    expect(printableRun("\u0003")).toBeUndefined();
    expect(printableRun("\u007f")).toBeUndefined();
    // control bytes mixed into real typing are dropped; the typing survives
    expect(printableRun("a\u0001bc")).toBe("abc");
  });
});
