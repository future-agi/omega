import { withoutFrame } from "./card-frame.test-helper.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { noAnswerBefore, ownPromptTime, promptTakesEnter } from "../prompt-ready.test-helper.js";
import {
  APPROVAL_ALWAYS_NEEDS_TRUST_GLOSS,
  APPROVAL_SESSION_NEEDS_TRUST_GLOSS,
  APPROVAL_OPTION_GLOSS,
  APPROVAL_PERMISSION_RANK,
  APPROVAL_TIMEOUT_MS,
  ApprovalOverlay,
  approvalOpeningIndex,
  approvalOptionsForRequest,
  approvalWords,
  approvalQueueLabel,
  approvalTimedOut,
  approvalAutoDenyRemainingMs,
  approvalTimeoutFromEnv,
  APPROVAL_REVEAL_GRACE_MS,
  APPROVAL_UNATTENDED_ENV_MARKERS,
  approvalTimeoutRemainingMs,
  approvalWaitMs,
  browserLoginDestination,
  formatApprovalCountdown,
  formatApprovalWait
} from "./ApprovalOverlay.js";
import { approvalDiffHiddenLine, fitApprovalDiff } from "./approval-card-text.js";
import type { LocalSandbox, ToolApprovalRequest } from "@omega/core";
import { writeApprovalPreview } from "../../approval-edit-preview.js";
import { makeChatApproveTool } from "../../approval-gate.js";
import { asBuiltInCall } from "../../built-in-request.test-helper.js";
import type { ChatConfirmRequest } from "../../types.js";
import { safeTuiHandlers } from "../error-safety.js";
import { ASKED_FOR_LACK_OF_TRUST } from "../../approval-decline-copy.js";
import { APPROVAL_WINDOW_TOO_SMALL, approvalCardRowBudget, planApprovalCard } from "./approval-card-layout.js";
import { QUESTION_NEW_MS, QUESTION_OVER_WINDOW_MS, WRITING_OVER_MS } from "../consent-gesture.js";
import { defaultTuiTheme } from "../theme.js";
import { KEY_ALONE_MS } from "../typing-pause.js";
import type { TuiApprovalDecision, TuiApprovalRequest } from "../types.js";

// A card left mounted keeps drawing, and the next test would wait for it.
const { render, cleanup } = createTrackedInkRenderer();
beforeEach(noAnswerBefore);
afterEach(cleanup);

/** The choices a request offers, least permissive first ({@link APPROVAL_PERMISSION_RANK}). The card draws the plain yes
 *  first, "No" below it, and then what covers more than this one time ({@link CHOICES}). */
const ALL = ["deny", "once", "session", "always"] as const;
const NO_ALWAYS = ["deny", "once", "session"] as const;
/** The choices of `baseRequest` as they stand on the card, from the first to the last. */
const CHOICES = ["Yes", "No", "Yes, for exactly this until I close Omega", "Yes, also after I close Omega"] as const;
const HINT = "Or write what it should do instead.";
/** The end of the card for `baseRequest` as it opens. */
const OPENS_ON_NO = `Yes ❯ No ${CHOICES[2]} ${CHOICES[3]} ${HINT}`;
/** A key in front of a choice: the keys work, and stand on no card. */
const KEYS_ON_CHOICES = /\besc (?:deny|no)\b|\b1 (?:once|yes)\b|\b2 (?:session|allow)\b|\b3 always\b/iu;

/** Raw terminal bytes for the keys that actually decide. */
const ESC = "\u001b";
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const RIGHT = `${ESC}[C`;
const LEFT = `${ESC}[D`;
const TAB = "\t";
const ENTER = "\r";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Ink attaches its stdin listener on mount — a chunk written before that is dropped on the floor. */
const SETTLE = 50;
/** Moves the mark from "No", where `baseRequest` opens, up to the plain yes above it. */
async function toYes(stdin: { write: (s: string) => void }): Promise<void> {
  stdin.write(UP);
  await sleep(SETTLE);
}
/** Moves it from "No" down to the last choice, the yes that is saved. */
async function toSavedYes(stdin: { write: (s: string) => void }): Promise<void> {
  for (let step = 0; step < 2; step += 1) {
    stdin.write(DOWN);
    await sleep(SETTLE);
  }
}
/** A fresh card takes keys after this. */
const takesKeys = (): Promise<void> => sleep(QUESTION_NEW_MS + 100);
/** A key of the card counts once nothing has followed it. */
const alone = (): Promise<void> => sleep(KEY_ALONE_MS + 100);
/** Longer than the mark that a 2 or a 3 has moved stands before an Enter takes it. */
const MARK_STANDS_MS = 1_100;

/** In a wide window "You" stands in the margin beside the marked answer. */
const withoutName = (text: string): string => text.replace(/^(\s*)You(?= +❯)/gmu, "$1   ");
/** A frame as one line of words: no colour codes, no card border, whitespace collapsed (the pill row). */
const plain = (text: string): string =>
  withoutName(text
    .split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join(""))
    .replace(/[║╔╗╚╝═│╭╮╰╯─]/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .join(" ")
    .replace(/\s+/g, " ");

/** Type a sentence one character at a time, the way a terminal delivers it. */
async function type(stdin: { write: (s: string) => void }, sentence: string): Promise<void> {
  for (const ch of sentence) {
    stdin.write(ch);
    await sleep(1);
  }
}

const baseRequest: TuiApprovalRequest = {
  id: "req-1",
  command: "rm -rf /tmp/build && pnpm install",
  risk: "high",
  factor: "filesystem write"
};

describe("what an Enter does with text on the card", () => {
  it.each([
    ["y", "yes"], ["yes", "yes"], ["YES", "yes"], ["ok", "yes"], ["Ok.", "yes"], ["once", "yes"], ["oui", "yes"], ["हाँ", "yes"],
    ["n", "no"], ["no", "no"], ["No!", "no"], ["deny", "no"], ["nope", "no"], ["no \\", "no"], ["no??", "no"],
    ["stop", "wish"], ["cancel", "wish"], ["wait", "wish"], ["don't", "wish"], ["later", "wish"],
    ["ok do this instead", "wish"], ["stop, run the tests first", "wish"], ["yes but only the first one", "wish"], ["no, use npm ci", "wish"],
    ["x", "none"], ["?!", "none"], ["yes?", "none"], ["ok?", "none"], ["yse", "none"], ["session", "none"], ["always", "none"],
    ["/model", "message"], ["!ls", "message"]
  ] as const)("%j is %s", (line, kind) => {
    expect(approvalWords(line, "").kind).toBe(kind);
  });

  it("goes on with a message that was begun before the card, and approves nothing with its end", () => {
    expect(approvalWords("ok do it", "is this ").kind).toBe("message");
    expect(approvalWords("only the first one", "also look at the").kind).toBe("message");
    // A yes or a no that stands alone on the card is an answer: with a message in the box a second Enter gives it.
    expect(approvalWords("yes", "also look at the").kind).toBe("yes");
    expect(approvalWords("n", "also look at the").kind).toBe("no");
  });
});

describe("ApprovalOverlay (render + keystrokes)", () => {
  it("renders the factor, command, and all four options", () => {
    const { lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={() => {}} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Omega wants to run rm -rf /tmp/build && pnpm install");
    expect(frame).toContain("Risk: filesystem write."); // the reason stands below the question, not in it
    expect(plain(frame)).toContain(OPENS_ON_NO);
  });

  it("shows the trusted remote execution target on an approval card", () => {
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ ...baseRequest, executionTarget: "https://workspace.example" }}
        onDecide={() => {}}
      />
    );
    expect(lastFrame() ?? "").toContain("On the computer https://workspace.example.");
  });

  it("keeps every choice in its place while the mark moves (UXC-7: no width jump on the active row)", async () => {
    const { lastFrame, stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={() => {}} />
    );
    /** The rows without colour and without the mark: what must not move. */
    const still = (): string => withoutFrame((lastFrame() ?? "").split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("")).replace("❯", " ");
    const before = still();
    for (const choice of CHOICES) expect(before.split("\n").map((row) => row.trimEnd())).toContain(`    ${choice}`);
    await promptTakesEnter();
    for (const [key, marked] of [[UP, "❯ Yes No"], [DOWN, "Yes ❯ No"], [DOWN, `No ❯ ${CHOICES[2]}`], [DOWN, `${CHOICES[2]} ❯ ${CHOICES[3]}`]] as const) {
      stdin.write(key);
      await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain(marked));
      expect(still()).toBe(before);
    }
  });

  it("says in plain words what each choice covers, and names no key (Y2 clarity)", () => {
    const { lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={() => {}} />
    );
    const frame = plain(lastFrame() ?? "");
    // T4 — the overlay OPENS on "No". Running is never the resting state of a security prompt: it always
    // costs a deliberate navigation gesture.
    expect(frame).toContain("❯ No");
    expect(frame).toContain("for exactly this until I close Omega");
    expect(frame).toContain("also after I close Omega");
    expect(frame).toContain(HINT);
    expect(frame).not.toMatch(KEYS_ON_CHOICES);
    expect(frame).not.toMatch(/\btip:|HMAC|\bonce\b|\bsession\b|\bdeny\b/u);
    // Shift+Tab is consumed as Tab on this overlay (and App's mode-cycle is gated off while it is
    // up). Advertising it here was a lie; the mode change is after this prompt.
    expect(frame).not.toMatch(/Shift\+Tab/);
  });

  it("opens on deny, and on the smallest choice of a card without one", () => {
    expect(approvalOpeningIndex(ALL, baseRequest)).toBe(ALL.indexOf("deny"));
    expect(approvalOpeningIndex(NO_ALWAYS, baseRequest)).toBe(NO_ALWAYS.indexOf("deny"));
    expect(approvalOpeningIndex(["once", "session", "always"], baseRequest)).toBe(0);
  });

  // T4b — the ordering is what keeps the grants FAR from the opening index, so it is pinned against an
  // independently declared permission rank. A future reorder of the menu cannot silently put a grant
  // back beside the safe option.
  it("orders every option list least-permissive first, by permission rank", () => {
    expect(APPROVAL_PERMISSION_RANK).toEqual({ deny: 0, once: 1, session: 2, always: 3 });
    const ordered = (opts: readonly TuiApprovalDecision[]): boolean =>
      opts.every((opt, i) => i === 0 || APPROVAL_PERMISSION_RANK[opts[i - 1]!] < APPROVAL_PERMISSION_RANK[opt]);

    const full = approvalOptionsForRequest(baseRequest);
    expect(full).toEqual(["deny", "once", "session", "always"]);
    expect(ordered(full)).toBe(true);
    expect(full[0]).toBe("deny");
    expect(full[full.length - 1]).toBe("always"); // the SAVED grant is the farthest option

    expect(approvalOptionsForRequest({ ...baseRequest, allowPermanent: false })).toEqual(["deny", "once", "session"]);
    // even when the REQUEST lists its decisions most-permissive first, the menu order stays ours
    expect(approvalOptionsForRequest({ ...baseRequest, allowedDecisions: ["always", "once", "deny"] }))
      .toEqual(["deny", "once", "always"]);
    expect(approvalOptionsForRequest({
      ...baseRequest,
      takeover: { kind: "browser_login_takeover", loginUrl: "https://example.test/in" }
    })).toEqual(["deny", "once"]);
  });

  it("'session' and 'always' glosses describe DIFFERENT grants (they used to read identically)", () => {
    expect(APPROVAL_OPTION_GLOSS.once).toBe("run it just this time");
    expect(APPROVAL_OPTION_GLOSS.session).toContain("until you close Omega");
    expect(APPROVAL_OPTION_GLOSS.always).toContain("always allow this exact command in this project");
    expect(APPROVAL_OPTION_GLOSS.always).toMatch(/HMAC/i);
    expect(APPROVAL_OPTION_GLOSS.always).toMatch(/sandbox still applies/i);
    expect(APPROVAL_OPTION_GLOSS.always).toContain("/permissions");
    expect(APPROVAL_OPTION_GLOSS.always).not.toBe(APPROVAL_OPTION_GLOSS.session);
  });

  /**
   * GATE-CT-011 — the gate observed that "always" needs a SECOND Enter while deny/once/session commit
   * on one, so the same gesture means different things per row. The gesture is asymmetric on purpose:
   * "always" is the only choice that writes a rule outliving the process, and rules 6 and 7 do not
   * cover every single-Enter path to it (three absent-minded arrows, or one overshoot past "session",
   * reach it with no typing barrier armed). The fix is to stop the asymmetry being a SURPRISE: the
   * cost is now stated on the row, while the operator is choosing.
   */
  it("announces the two-Enter cost on the 'always' row, and only there", () => {
    expect(APPROVAL_OPTION_GLOSS.always).toMatch(/takes two enters/i);
    expect(APPROVAL_OPTION_GLOSS.always).toMatch(/because this grant is saved/i);
    for (const option of ["once", "session", "deny"] as const) {
      expect(APPROVAL_OPTION_GLOSS[option], option).not.toMatch(/two enters/i);
    }
  });

  it("says in a folder without trust that Omega asks each time, and only there", () => {
    const cardOf = (request: TuiApprovalRequest): string => plain(render(
      <ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={() => {}} columns={120} rows={40} />
    ).lastFrame() ?? "");
    // The gate offers no wider yes there (`withoutRememberedAnswers` in approval-gate.ts).
    const untrusted = cardOf({ ...baseRequest, askedForLackOfTrust: true, permanentNeedsTrust: true, allowPermanent: false, allowedDecisions: ["deny", "once"] });
    expect(untrusted).toContain(ASKED_FOR_LACK_OF_TRUST);
    expect(untrusted).toMatch(/not trusted.*asks each time.*\/trust.* Yes ❯ No /u);
    expect(cardOf(baseRequest)).not.toContain("trusted");
    // The card for very few rows still says it at the choice.
    expect(APPROVAL_SESSION_NEEDS_TRUST_GLOSS).toMatch(/not trusted.*can ask again/i);
    expect(APPROVAL_ALWAYS_NEEDS_TRUST_GLOSS).toMatch(/not trusted.*can ask again.*"\/trust" makes it last.*takes two enters/i);
  });

  it("hides 'always' when allowPermanent is false", () => {
    const { lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, allowPermanent: false }} onDecide={() => {}} />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).not.toContain(CHOICES[3]);
    expect(frame).toContain(`Yes ❯ No ${CHOICES[2]} ${HINT}`);
  });

  it("renders browser login pauses as sign-in-and-resume, without reusable permission choices", () => {
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{
          ...baseRequest,
          allowPermanent: false,
          takeover: {
            kind: "browser_login_takeover",
            loginUrl: "https://accounts.example.test/sign-in?state=secret#callback"
          }
        }}
        onDecide={() => {}}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Sign in to continue");
    expect(frame).toContain("managed browser");
    expect(frame).toMatch(/ resume\b/u);
    expect(frame).toContain("https://accounts.example.test/sign-in");
    expect(frame).not.toContain("state=secret");
    expect(frame).not.toContain(" session ");
    expect(frame).not.toContain(" always ");
  });

  it("never renders wider than a 16-column terminal", () => {
    const columns = 16;
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={baseRequest}
        columns={columns}
        rows={16}
        onDecide={() => {}}
      />
    );
    const frame = lastFrame() ?? "";
    const widest = Math.max(
      0,
      ...frame
        .split("\n")
        .map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").length)
    );

    expect(widest).toBeLessThanOrEqual(columns);
    expect(frame).toMatch(/^\s+Yes\s*$/mu);
    expect(frame).toMatch(/❯ No\b/u);
  });

  it("redacts login query and fragment text from the terminal destination", () => {
    expect(browserLoginDestination("https://accounts.example.test/sign-in?state=secret#callback"))
      .toBe("https://accounts.example.test/sign-in");
    expect(browserLoginDestination("javascript:alert(1)")).toBeUndefined();
  });

  it("Enter confirms the highlighted option — navigate to \"once\", Enter approves", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} />
    );
    await promptTakesEnter();
    // The card opens on "No", its second choice; the plain yes is its first.
    await toYes(stdin);
    stdin.write("\r");
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"));
  });

  it("the end of a word that was begun before the card goes back to that message as it was typed", async () => {
    // An end that is an answer too, "deplo" and "y", asks for a second Enter: a-yes-for-this-card.test.tsx.
    for (const [begun, end] of [["only then deplo", "y it"], ["also look at", " the tests"]] as const) {
      let draft: string = begun;
      const onDecide = vi.fn();
      const { stdin, unmount } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} draft={() => draft} onStrayInput={(text) => { draft += text; }} />
      );
      await promptTakesEnter();
      stdin.write(end);
      await alone();
      stdin.write(ENTER);
      await vi.waitFor(() => expect(draft).toBe(begun + end));
      expect(onDecide).not.toHaveBeenCalled();
      unmount();
    }
  }, 20_000);

  it("an Enter on the no that the card had marked is a no at once, and no key behind it makes a yes of it", async () => {
    for (const then of [ENTER, "1", "yes\r", ESC]) {
      noAnswerBefore();
      const onDecide = vi.fn();
      const { stdin, lastFrame, unmount } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} />
      );
      await promptTakesEnter();
      expect(plain(lastFrame() ?? "")).toContain("❯ No");
      stdin.write(ENTER);
      await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["deny"]]));
      await alone();
      stdin.write(then);
      await alone();
      expect(onDecide.mock.calls, then).toEqual([["deny"]]);
      unmount();
    }
  }, 30_000);

  it("a message typed behind that Enter approves nothing, also one that begins with u or a digit", async () => {
    for (const message of ["update the readme", "1 more thing"]) {
      noAnswerBefore();
      const onDecide = vi.fn();
      const { stdin, unmount } = render(<ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onWish={() => {}} />);
      await promptTakesEnter();
      stdin.write(ENTER);
      await sleep(SETTLE);
      for (const ch of message) {
        stdin.write(ch);
        await sleep(30);
      }
      stdin.write(ENTER);
      await alone();
      expect(onDecide.mock.calls).toEqual([["deny"]]);
      unmount();
    }
  }, 30_000);

  it("a sentence and Enter say no, and what Omega should do instead goes along with it", async () => {
    noAnswerBefore();
    const onDecide = vi.fn();
    const onWish = vi.fn();
    const { stdin, unmount } = render(<ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onWish={onWish} />);
    await promptTakesEnter();
    for (const ch of "use pnpm instead") {
      stdin.write(ch);
      await sleep(30);
    }
    await sleep(100);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["deny", undefined, "use pnpm instead"]]));
    expect(onWish.mock.calls).toEqual([["use pnpm instead"]]);
    unmount();
  }, 30_000);

  // T4 — the live reproduction, at the component level: typing a sentence while the approval is
  // parked must decide NOTHING and must hand the text back for the composer.
  it("typing a sentence decides nothing and is reported as stray input", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={baseRequest}
        onDecide={onDecide}
        onStrayInput={onStrayInput}
      />
    );
    for (const ch of "ok do this instead") {
      stdin.write(ch);
    }
    await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalled());
    expect(onDecide).not.toHaveBeenCalled();
    expect(onStrayInput.mock.calls.map((c) => c[0]).join("")).toBe("ok do this instead");
  });

  it('Esc calls onDecide("deny")', async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} />
    );
    await takesKeys();
    stdin.write(ESC);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
  });
});

// ── T4 · PROSE MUST NEVER MAKE A SECURITY DECISION ────────────────────────────────────────────────
// The three sentences below are the ones reproduced live against a real parked `rm -rf`. Before the
// fix the leading `o` approved and RAN it, the `s` approved it for the session, and the `d` in
// "mind" denied — and the user's message was destroyed or truncated every time. Making letters inert
// was only half of it: with letters already inert, "ok do this instead" + Enter still approved, because
// a trailing Enter is how you send a message.
describe("ApprovalOverlay · a typed sentence never decides (T4)", () => {
  const SENTENCES = ["ok do this instead", "stop, run the tests first", "actually never mind just say hello"];

  for (const sentence of SENTENCES) {
    it(`"${sentence}" decides nothing and reaches the composer intact`, async () => {
      const onDecide = vi.fn();
      const onStrayInput = vi.fn();
      const { stdin } = render(
        <ApprovalOverlay
          theme={defaultTuiTheme}
          request={baseRequest}
          onDecide={onDecide}
          onStrayInput={onStrayInput}
        />
      );
      await sleep(SETTLE);
      await type(stdin, sentence);
      await sleep(SETTLE);
      expect(onDecide).not.toHaveBeenCalled();
      // not truncated, not partially eaten: the whole sentence survives (the `s` used to be swallowed
      // and only "ts first" reached the composer)
      expect(onStrayInput.mock.calls.map((c) => c[0] as string).join("")).toBe(sentence);
    });

    it(`"${sentence}" + Enter is a no that Omega gets to read, and never a yes`, async () => {
      const onDecide = vi.fn();
      const onWish = vi.fn();
      const onStrayInput = vi.fn();
      const { stdin, lastFrame } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} onWish={onWish} />
      );
      await promptTakesEnter();
      await type(stdin, sentence);
      await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain(`› ${sentence}▍ Enter: no, and Omega reads this`));
      expect(onDecide).not.toHaveBeenCalled();
      stdin.write("\r");
      await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["deny", undefined, sentence]]));
      expect(onWish.mock.calls).toEqual([[sentence]]);
      expect(onStrayInput).not.toHaveBeenCalled();
    });

    it(`"${sentence}" + Enter typed while the card comes goes on in the message and answers nothing`, async () => {
      const onDecide = vi.fn();
      const onStrayInput = vi.fn();
      const { stdin } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} />
      );
      await sleep(SETTLE);
      for (const ch of sentence) {
        stdin.write(ch);
        await sleep(40);
      }
      stdin.write("\r");
      await alone();
      expect(onDecide).not.toHaveBeenCalled();
      expect(onStrayInput.mock.calls.map((c) => c[0] as string).join("")).toBe(sentence);
    });
  }

  it("hammering Enter after typing never breaks through", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await sleep(SETTLE);
    await type(stdin, "just run it");
    for (let i = 0; i < 5; i += 1) {
      stdin.write("\r");
      await sleep(5);
    }
    await sleep(SETTLE);
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("a character and Enter inside one commit window cannot approve", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await sleep(SETTLE);
    stdin.write("o");
    stdin.write("\r"); // no await — same commit window
    await sleep(SETTLE);
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("text on the card can be deleted, and then the keys of the card work again", async () => {
    for (const rubbed of ["\u007f\u007f\u007f", "\u0015"]) {
      const onDecide = vi.fn();
      const { stdin, lastFrame, unmount } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
      );
      await promptTakesEnter();
      await type(stdin, "hmm");
      await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("› hmm▍"));
      for (const key of rubbed) stdin.write(key);
      await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain(OPENS_ON_NO));
      expect(plain(lastFrame() ?? "")).not.toContain("hmm");
      await promptTakesEnter();
      stdin.write("1");
      await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["once"]]));
      unmount();
    }
  }, 30_000);

  it.each([["y", "once"], ["yes", "once"], ["ok", "once"], ["n", "deny"], ["no", "deny"]] as const)("%j + Enter is the answer, for this one time", async (word, decision) => {
    const onDecide = vi.fn();
    const onWish = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onWish={onWish} />
    );
    await promptTakesEnter();
    await type(stdin, `${word}\r`);
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([[decision]]));
    expect(onWish).not.toHaveBeenCalled();
  });

  it("a message begun before the card keeps Enter from answering, and goes on when text is typed", async () => {
    const onDecide = vi.fn();
    let draft = "is this ";
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={(text) => { draft += text; }} draft={() => draft} />
    );
    await promptTakesEnter();
    stdin.write(ENTER);
    await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("You were typing, so nothing was chosen. Up or Down, then Enter."));
    await type(stdin, "ok");
    await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("Enter twice: yes, this one time"));
    stdin.write(ENTER);
    await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("Enter again: yes, this one time"));
    await type(stdin, " for you?");
    await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("Enter: kept for your message"));
    stdin.write(ENTER);
    await alone();
    expect(onDecide).not.toHaveBeenCalled();
    expect(draft).toBe("is this ok for you?");
    await sleep(WRITING_OVER_MS); // before that a digit alone can belong to the message
    stdin.write("1");
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["once"]]));
  }, 15_000);

  // Esc is the one key that always works: it can only ever choose the SAFE outcome.
  it("Esc still denies even after the user has typed", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await takesKeys();
    await type(stdin, "no wait");
    stdin.write(ESC);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
  });

  it("terminal control sequences are never typed into the user's draft", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} />
    );
    await sleep(SETTLE);
    for (const key of [DOWN, UP]) { // an arrow is navigation, not text
      stdin.write(key);
      await sleep(SETTLE);
    }
    expect(onStrayInput).not.toHaveBeenCalled();
    expect(onDecide).not.toHaveBeenCalled();
  });
});

// ── T4b · A TYPED SENTENCE PLUS ONE REFLEX KEYSTROKE MUST NOT APPROVE ─────────────────────────────
// Reproduced on the real binary against a parked `chmod -R 777` (victim file 0o600 → 0o777): type an
// ordinary sentence, press Tab, press Enter → APPROVED as `always`, a SAVED rule. Tab is the
// completion key and ↑ the history key of the composer this overlay REPLACES, so it is a gesture users
// produce by reflex. Every one of these FAILS on the pre-fix code.
describe("ApprovalOverlay · one reflex keystroke after typing cannot approve (T4b)", () => {
  const REFLEX_KEYS: readonly (readonly [string, string])[] = [
    ["Tab", TAB],
    ["Up", UP],
    ["Down", DOWN],
    ["Left", LEFT],
    ["Right", RIGHT],
    ["Enter", ENTER],
    ["Space", " "]
  ];

  for (const [name, bytes] of REFLEX_KEYS) {
    it(`sentence + ${name} + Enter never approves — it takes the safe outcome or nothing`, async () => {
      const onDecide = vi.fn();
      const { stdin } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
      );
      await promptTakesEnter();
      await type(stdin, "ok do this instead");
      stdin.write(bytes);
      await sleep(SETTLE);
      stdin.write(ENTER);
      await alone();
      for (const grant of ["once", "session", "always"]) {
        expect(onDecide, `${name} must not approve`).not.toHaveBeenCalledWith(grant);
      }
      // it either decided the SAFE outcome or decided nothing at all
      for (const call of onDecide.mock.calls) {
        expect(call[0]).toBe("deny");
      }
    });
  }

  it("sentence + Esc denies (the one key that always works, and only toward safety)", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await takesKeys();
    await type(stdin, "ok do this instead");
    stdin.write(ESC);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
  });

  it("the reproduction: sentence, Tab, Enter → deny, and the card says what Enter does", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await promptTakesEnter();
    await type(stdin, "please just run the tests first");
    stdin.write(TAB);
    await sleep(SETTLE);
    expect(plain(lastFrame() ?? "")).toContain("Enter: no, and Omega reads this");
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["deny"]]));
  });

  it("two distracted keystrokes still cannot reach the SAVED grant", async () => {
    for (const pair of [[TAB, TAB], [UP, UP], [TAB, UP], [DOWN, DOWN]]) {
      const onDecide = vi.fn();
      const { stdin } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
      );
      await takesKeys();
      await type(stdin, "hmm hold on");
      for (const bytes of pair) {
        stdin.write(bytes);
        await sleep(SETTLE);
      }
      stdin.write(ENTER);
      await sleep(SETTLE);
      expect(onDecide).not.toHaveBeenCalledWith("always");
      expect(onDecide).not.toHaveBeenCalledWith("session");
    }
  });

  // Rule 8 — `always` writes a rule that outlives the session, so it does not ride a single Enter.
  it("`always` takes a SECOND explicit Enter, and says so before it commits", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await promptTakesEnter();
    await toSavedYes(stdin);
    stdin.write(ENTER);
    // Ink can render later than SETTLE under suite load. The second Enter must follow
    // the actual confirmation frame, not a guessed delay after the first keystroke.
    await vi.waitFor(() => {
      expect(onDecide).not.toHaveBeenCalled();
      expect(plain(lastFrame() ?? "")).toMatch(/enter once more/i);
      // GATE-CT-011 — and it is clear nothing has been written yet.
      expect(plain(lastFrame() ?? "")).toMatch(/nothing is saved yet/i);
    }, { timeout: 2_000 });
    await sleep(500);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("always"));
  });

  // GATE-CT-011 — which yes outlives Omega is on screen before any key. Its second Enter is asked for when the first one
  // came, and the first one saves nothing.
  it("says from the start which yes outlives Omega, and asks for its second Enter only behind the first", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    expect(plain(lastFrame() ?? "")).toContain("Yes, also after I close Omega");
    await promptTakesEnter();
    await toSavedYes(stdin);
    await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("❯ Yes, also after I close Omega"));
    expect(plain(lastFrame() ?? "")).not.toMatch(/once more/i);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("is saved and holds next time too: press Enter once more"));
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("any other key backs the `always` confirmation out instead of inheriting it", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await promptTakesEnter();
    await toSavedYes(stdin);
    stdin.write(ENTER); // asks
    await sleep(SETTLE);
    stdin.write(UP);    // backs out — and moves to the yes until Omega closes
    await sleep(SETTLE);
    stdin.write(ENTER);
    await alone();
    expect(onDecide).not.toHaveBeenCalledWith("always");
    expect(onDecide).toHaveBeenCalledWith("session");
  });

  // The affordance must survive the fix: a user who MEANS to approve can still do it in a few keys.
  it("a deliberate user still approves efficiently: ↑ to the plain yes + Enter runs it once", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await promptTakesEnter();
    await toYes(stdin);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"));
  });
});

describe("approval risk copy (WOW-2: never leak the internal factor id)", () => {
  it("says WHY in English for a known factor instead of printing `destructive_tool`", () => {
    // Observed live: `ls -la` produced `risk: destructive_tool`. The classification is a TOOL-class
    // fact and is unchanged; only the sentence is. A gate that reads like noise gets clicked through.
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ id: "req-2", command: 'Shell (shell) command="ls -la"', risk: "high", factor: "destructive_tool" }}
        onDecide={() => {}}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("This tool can change or destroy state, so it asks first.");
    expect(frame).not.toContain("destructive_tool");
  });

  it("keeps an UNKNOWN factor visible verbatim — nothing is hidden from the operator", () => {
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ id: "req-3", command: "do a thing", risk: "high", factor: "some_future_rule" }}
        onDecide={() => {}}
      />
    );
    expect(lastFrame() ?? "").toContain("Risk: some_future_rule.");
  });
});

describe("approval wait timer + one-card queue (UX, not the floor)", () => {
  it("formats elapsed wait without a raw ISO timestamp", () => {
    expect(formatApprovalWait(0)).toBeUndefined();
    expect(formatApprovalWait(999)).toBeUndefined();
    expect(formatApprovalWait(1_000)).toBe("waiting 1s");
    expect(formatApprovalWait(12_000)).toBe("waiting 12s");
    expect(formatApprovalWait(65_000)).toBe("waiting 1m 05s");
    expect(formatApprovalWait(3_661_000)).toBe("waiting 1h 01m");
    expect(formatApprovalWait(90_000_000)).toBe("waiting 1d");
  });

  it("prefers requestedAt over mount time so a queued card tells the truth", () => {
    const requestedAt = new Date(1_000).toISOString();
    expect(approvalWaitMs(requestedAt, 13_000, 12_000)).toBe(12_000);
    expect(approvalWaitMs(undefined, 13_000, 12_000)).toBe(1_000);
    expect(approvalWaitMs("not-a-date", 13_000, 12_000)).toBe(1_000);
    expect(approvalWaitMs(requestedAt, 500, 0)).toBe(0); // never negative
  });

  it("queue copy names the rest waiting; a single card stays quiet", () => {
    expect(approvalQueueLabel(1)).toBeUndefined();
    expect(approvalQueueLabel(0)).toBeUndefined();
    expect(approvalQueueLabel(2)).toBe("1 of 2 · next waits");
    expect(approvalQueueLabel(3)).toBe("1 of 3 · 2 wait");
  });

  it("shows no clock at a card that has waited, and never dumps the ISO", () => {
    const requestedAt = new Date(Date.now() - 12_000).toISOString();
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ ...baseRequest, requestedAt }}
        onDecide={() => {}}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toMatch(/waiting|\b1[0-9]s\b/u);
    expect(frame).not.toContain(requestedAt);
    expect(frame).not.toMatch(/T\d{2}:\d{2}:\d{2}/);
    // The question is whole: nothing is drawn over it.
    const first = frame.split("\n").find((row) => /[a-z]/iu.test(plain(row))) ?? "";
    expect(plain(first).trim()).toMatch(/^(?:✦ )?Omega wants to run rm -rf \/tmp\/build && pnpm install$/u);
  });

  it("names the queued remainder without showing a second command", () => {
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={baseRequest}
        pendingCount={3}
        onDecide={() => {}}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain(`${HINT} 2 more questions wait.`);
    expect(frame.split("Omega wants to")).toHaveLength(2);
    expect(frame).toContain("rm -rf /tmp/build && pnpm install");
  });

  it("a freshly opened card does not shout waiting 0s", () => {
    const { lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={() => {}} />
    );
    expect(lastFrame() ?? "").not.toMatch(/waiting 0s/);
  });
});

// ── A CARD THAT COMES UP OVER ANOTHER WINDOW ──────────────────────────────────────────────────────
// Keys on their way were aimed at the window underneath (Esc to close the pager, ↓⏎ in a list, a digit that picks a
// row), so such a card takes keys only after a longer moment, and shows none before that.
describe("ApprovalOverlay over another window (preempted)", () => {
  it("takes no key at first and says so, and takes it once it has stood long enough", async () => {
    for (const [key, decision] of [[ESC, "deny"], ["1", "once"], ["2", undefined]] as const) {
      const onDecide = vi.fn();
      const onStrayInput = vi.fn();
      const { stdin, lastFrame, unmount } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} preempted />
      );
      await takesKeys();
      expect(plain(lastFrame() ?? "")).toContain(OPENS_ON_NO);
      stdin.write(key);
      await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("too early, this had only just opened"));
      await alone();
      expect(onDecide).not.toHaveBeenCalled();
      await sleep(QUESTION_OVER_WINDOW_MS);
      stdin.write(key);
      if (decision !== undefined) {
        await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([[decision]]));
      } else {
        // The digit of a wider yes is taken too: it moves the mark, and answers nothing.
        await alone();
        expect(plain(lastFrame() ?? "")).toContain(`Yes No ❯ ${CHOICES[2]}`);
        expect(onDecide).not.toHaveBeenCalled();
      }
      expect(onStrayInput).not.toHaveBeenCalled();
      unmount();
    }
  }, 30_000);

  it("arrows and Enter aimed at that window never approve, on a card that opens on yes either", async () => {
    const edit: TuiApprovalRequest = {
      id: "edit", command: "edit a.js", risk: "high", factor: "file_edit", kind: "file_edit", detail: "@@ -1,1 +1,1 @@\n-old\n+new",
      allowedDecisions: ["deny", "once"], workspaceContained: true, fromLocalGate: true
    };
    for (const request of [baseRequest, edit]) {
      for (const keys of [[ENTER, ENTER], [DOWN, ENTER, ENTER], [DOWN, DOWN, ENTER], [UP, ENTER, ENTER], [UP, UP, UP, ENTER]]) {
        const onDecide = vi.fn();
        const { stdin, unmount } = render(<ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={onDecide} preempted />);
        await sleep(SETTLE);
        for (const key of keys) {
          stdin.write(key);
          await sleep(200);
        }
        await alone();
        expect(onDecide).not.toHaveBeenCalled();
        unmount();
      }
    }
  }, 30_000);

  it("typing goes into the message and decides nothing", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} preempted />
    );
    await sleep(SETTLE);
    await type(stdin, "gpt");
    stdin.write(ENTER);
    await sleep(SETTLE);
    expect(onStrayInput.mock.calls.map((call) => call[0]).join("")).toBe("gpt");
    expect(onDecide).not.toHaveBeenCalled();
    expect(QUESTION_OVER_WINDOW_MS).toBeGreaterThan(QUESTION_NEW_MS);
  });
});

// ── BLOCKER 4 · A CONSENT DIALOG THAT WAITS FOREVER IS A HANG, NOT SAFETY ─────────────────────────
// Measured live: a `pwd` approval sat 3m45s with no bound at all (RELEASE-READINESS-200.md §3). The
// default (`APPROVAL_TIMEOUT_MS`, 120s — long enough to read a multi-line command and decide, short
// enough to bound an unattended session) is real in the component; these tests inject a small
// `timeoutMs` so the suite proves the mechanism without actually waiting two minutes.
describe("approval auto-deny timeout (BLOCKER 4 — no more infinite wait)", () => {
  it("APPROVAL_TIMEOUT_MS is the unattended bound (120s) — no longer the interactive default", () => {
    expect(APPROVAL_TIMEOUT_MS).toBe(120_000);
  });

  it("approvalTimeoutRemainingMs counts down to zero and never goes negative", () => {
    expect(approvalTimeoutRemainingMs(0, 120_000)).toBe(120_000);
    expect(approvalTimeoutRemainingMs(45_000, 120_000)).toBe(75_000);
    expect(approvalTimeoutRemainingMs(120_000, 120_000)).toBe(0);
    expect(approvalTimeoutRemainingMs(999_999, 120_000)).toBe(0); // already past the deadline
    expect(approvalTimeoutRemainingMs(-50, 120_000)).toBe(120_000); // never negative elapsed either
  });

  it("approvalTimedOut flips exactly at the deadline, not one tick early or late", () => {
    expect(approvalTimedOut(119_999, 120_000)).toBe(false);
    expect(approvalTimedOut(120_000, 120_000)).toBe(true);
    expect(approvalTimedOut(200_000, 120_000)).toBe(true);
  });

  it("formatApprovalCountdown reads like formatApprovalWait's own clock, not a competing one", () => {
    expect(formatApprovalCountdown(45_000)).toBe("auto-deny in 45s");
    expect(formatApprovalCountdown(65_000)).toBe("auto-deny in 1m 05s");
    expect(formatApprovalCountdown(0)).toBe("auto-deny in 0s");
  });

  it("fires onDecide(\"deny\") on its own once the injected timeout elapses — no keypress at all", async () => {
    const onDecide = vi.fn();
    render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} timeoutMs={40} />
    );
    // Confirm it does NOT fire early — the whole point is a BOUND, not a hair-trigger.
    await sleep(15);
    expect(onDecide).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny", "timed_out"), { timeout: 1000 });
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  it("a real decision before the deadline wins — the timer never overrides or double-fires", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} timeoutMs={900} />
    );
    await takesKeys();
    stdin.write(ESC); // the operator answers before the deadline
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
    // Wait well past the deadline the timer was armed for; it must not fire a second decision.
    await sleep(900);
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  it("the browser sign-in takeover is exempt — an OAuth wait in another window must not auto-deny", async () => {
    const onDecide = vi.fn();
    render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ ...baseRequest, takeover: { kind: "browser_login_takeover", loginUrl: "https://accounts.example.com/oauth" } }}
        onDecide={onDecide}
        timeoutMs={30}
      />
    );
    await sleep(150);
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("never arms when deny is not one of the offered options — a timeout may not fire onto a grant", async () => {
    const onDecide = vi.fn();
    render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ ...baseRequest, allowedDecisions: ["once"] }}
        onDecide={onDecide}
        timeoutMs={30}
      />
    );
    await sleep(150);
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("a TIMER deny fires onAutoDeny (the transcript-receipt hook); a keypress deny never does", async () => {
    // Audit: with /motion off the countdown freezes, so the auto-deny landed with no visible cause.
    // The hook is how the host prints "auto-denied after timeout" — it must fire for the clock only.
    const onDecide = vi.fn();
    const onAutoDeny = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={baseRequest}
        onDecide={onDecide}
        onAutoDeny={onAutoDeny}
        motion="off"
        timeoutMs={900}
      />
    );
    await takesKeys();
    stdin.write(ESC); // a human deny: the receipt would be a lie here
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
    await sleep(900); // past the armed deadline — the timer must not also fire
    expect(onAutoDeny).not.toHaveBeenCalled();

    const second = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ ...baseRequest, id: "req-timer" }}
        onDecide={onDecide}
        onAutoDeny={onAutoDeny}
        motion="off"
        timeoutMs={40}
      />
    );
    await vi.waitFor(() => expect(onAutoDeny).toHaveBeenCalledTimes(1), { timeout: 1000 });
    expect(onDecide).toHaveBeenCalledWith("deny");
    second.unmount();
  });

  it("shows when an unattended card answers itself, counted from the request, and no other clock", () => {
    const requestedAt = new Date(Date.now() - 12_000).toISOString();
    const { lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, requestedAt }} onDecide={() => {}} timeoutMs={APPROVAL_TIMEOUT_MS} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/auto-deny in 1m 4[0-9]s/);
    expect(frame).not.toContain("waiting");
  });
});

// ── P2 · A MOUSE REPORT IS NOT THE USER'S TEXT ────────────────────────────────────────────────────
describe("approval card drops stray mouse reports", () => {
  it("an ESC-stripped SGR wheel report never reaches the draft and does not arm the Enter barrier", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} />
    );
    await sleep(SETTLE);
    stdin.write("[<65;10;5M");
    await sleep(SETTLE);
    stdin.write("[<64;10;5M[<65;12;7m");
    await sleep(SETTLE);
    expect(onStrayInput).not.toHaveBeenCalled();
    await takesKeys();
    stdin.write("1"); // no typing happened, so the keys of the card work
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"));
  });

  it("real text around a report is kept, minus the report", async () => {
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={() => {}} onStrayInput={onStrayInput} />
    );
    await sleep(SETTLE);
    stdin.write("q[<65;10;5M");
    await sleep(SETTLE);
    expect(onStrayInput.mock.calls.map((call) => call[0]).join("")).toBe("q");
  });
});

// ── F3/F4 · WHAT THE CARD SAYS ────────────────────────────────────────────────────────────────────
describe("approval card content by kind (F3/F4)", () => {
  /** The frame as a reader sees it: borders and colour stripped, wrapped rows rejoined with a space. */
  const readable = (text: string): string =>
    text
      .split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("")
      .replace(/[║╔╗╚╝═│╭╮╰╯─]/g, " ")
      .split("\n")
      .map((line) => line.trim())
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();

  it("an orchestration card is one sentence under a plain headline — no argument dump", () => {
    const sentence = "Plan and run this as a task tree: fix the off-by-one in utils.ts and rerun the test so the suite goes green again";
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ id: "o1", command: sentence, risk: "high", factor: "orchestration", kind: "orchestration", allowedDecisions: ["deny", "once", "session"] }}
        onDecide={() => {}}
        columns={90}
        rows={40}
      />
    );
    const frame = readable(lastFrame() ?? "");
    expect(frame).toContain("Omega wants to split this into several tasks");
    expect(frame).toContain("their file edits and shell commands stay behind the approval gate and sandbox");
    // Word-boundary wrap: rejoining the rows gives back the exact sentence (a mid-word cut would not).
    expect(frame).toContain(sentence);
    expect(frame).not.toContain("also after I close Omega");
    // The gate then stops asking about every later split into tasks (approval-gate.ts, `consent.session.approved`), so the
    // choice must not say that it covers only this one.
    expect(frame).not.toContain("exactly this");
    expect(frame).toContain("Yes, for splitting work into tasks until I close Omega");
    for (const leaked of ["run_task_tree", "environmentSnapshot", "complexitySignals", "orchestration ·"]) {
      expect(frame).not.toContain(leaked);
    }
  });

  it("a card about agents says what they would do and what a yes covers, without Omega's own words for it", () => {
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{
          id: "o2",
          command: "Delegate this to a team of 3 agents: build the coupon module",
          risk: "high",
          factor: "orchestration",
          kind: "orchestration",
          origin: "foreground",
          allowedDecisions: ["deny", "once", "session"],
          yes: {
            title: "let 3 agents work on this",
            about: "task",
            because: "agents cost more than Omega alone",
            again: "don't ask again about agents until you close Omega",
            brief: "agents on my messages",
            note: "What an agent wants to change or run is still a question of its own."
          }
        }}
        onDecide={() => {}}
        columns={100}
        rows={30}
      />
    );
    const frame = readable(lastFrame() ?? "");
    expect(frame).toContain("Omega wants to let 3 agents work on this");
    expect(frame).toContain("Asks because agents cost more than Omega alone.");
    expect(frame).toContain("build the coupon module");
    expect(frame).toContain("Yes, for agents on my messages until I close Omega");
    for (const ours of ["lanes", "gate", "sandbox", "task tree", "/workflow", "Delegate", "several tasks"]) {
      expect(frame).not.toContain(ours);
    }
  });

  it("a command wraps between words, never inside one (the measured `functio` / `n add`)", () => {
    const command = "node -e \"function add(a, b) { return a + b }\" && pnpm vitest run the tests then rerun the test";
    for (const columns of [56, 61, 67, 73, 79]) {
      const { lastFrame, unmount } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, command }} onDecide={() => {}} columns={columns} rows={40} />
      );
      expect(readable(lastFrame() ?? ""), `columns=${columns}`).toContain(command);
      unmount();
    }
  });

  it("an edit card names the file and shows the diff, coloured, using the terminal's height (X06)", () => {
    const hunk = ["@@ -1,3 +1,3 @@", " export function add(a, b) {", "-  return a - b;", "+  return a + b;", " }"];
    const tail = Array.from({ length: 20 }, (_, i) => `+extra line ${i}`);
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ id: "e1", command: "edit src/math.ts", risk: "high", factor: "file_edit", kind: "file_edit", detail: [...hunk, ...tail].join("\n"), allowedDecisions: ["deny", "once"] }}
        onDecide={() => {}}
        columns={90}
        rows={40}
      />
    );
    const raw = lastFrame() ?? "";
    const frame = readable(raw);
    expect(frame).toContain("Omega wants to change src/math.ts");
    expect(frame).toContain("21 lines added, 1 removed");
    // (readable() folds runs of spaces, so the diff's indentation reads as one space here.)
    expect(frame).toContain("- return a - b;");
    expect(frame).toContain("+ return a + b;");
    // The card used to stop after 12 diff lines at any height; at 40 rows the whole 25-line diff fits.
    expect(frame).toContain("+ extra line 19");
    expect(frame).not.toMatch(/more diff lines|hidden|Show the whole text/u);
    expect(raw.split("\n").length).toBeLessThanOrEqual(38);
  });

  it("an edit card names the file first and says what its wider yes covers, and nothing on it moves when its keys begin to work", async () => {
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ id: "e2", command: "edit src/math.ts", risk: "high", factor: "file_edit", kind: "file_edit", detail: "@@ -1,1 +1,1 @@\n-a\n+b", allowedDecisions: ["deny", "once", "session"] }}
        onDecide={() => {}}
        columns={90}
        rows={40}
      />
    );
    const opening = readable(lastFrame() ?? "");
    expect(opening).toMatch(/^(?:▄+ )?(?:✦ )?Omega wants to change src\/math\.ts /u);
    expect(opening).toContain("Yes, and all edits in this folder in this chat");
    expect(opening).not.toMatch(KEYS_ON_CHOICES);
    expect(opening).not.toMatch(/tip:|⇧⇥/u);
    const drawn = lastFrame();
    await promptTakesEnter();
    expect(lastFrame()).toBe(drawn);
  });
});

// ── F5 · AN INTERACTIVE CARD WAITS FOR THE PERSON ────────────────────────────────────────────────
// Measured with gpt-6-luna: a user who stepped away came back to "auto-denied after timeout — nothing
// ran" and the agent had carried on without the work. The auto-deny is now opt-in for unattended runs.
describe("interactive approvals wait indefinitely (F5)", () => {
  it("with no timeoutMs a card that has waited 10 minutes shows no countdown and never auto-denies", async () => {
    const onDecide = vi.fn();
    const onAutoDeny = vi.fn();
    const requestedAt = new Date(Date.now() - 600_000).toISOString();
    const { lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, requestedAt }} onDecide={onDecide} onAutoDeny={onAutoDeny} />
    );
    await sleep(120);
    expect(onDecide).not.toHaveBeenCalled();
    expect(onAutoDeny).not.toHaveBeenCalled();
    expect(plain(lastFrame() ?? "")).toContain(OPENS_ON_NO);
    expect(lastFrame() ?? "").not.toMatch(/auto-deny|waiting/u);
  });

  // Review finding — no default auto-deny meant a PTY/bench driver that relied on the old 120s bound
  // hung on a card instead of failing closed. The markers those drivers already set arm it again.
  it("approvalTimeoutFromEnv arms the default bound for an unattended driver's marker; an explicit 0 still wins", () => {
    for (const marker of APPROVAL_UNATTENDED_ENV_MARKERS) {
      expect(approvalTimeoutFromEnv({ [marker]: "1" }), marker).toBe(APPROVAL_TIMEOUT_MS);
      expect(approvalTimeoutFromEnv({ [marker]: "0" }), marker).toBeUndefined();
    }
    expect(APPROVAL_UNATTENDED_ENV_MARKERS).toEqual(expect.arrayContaining(["OMEGA_TUI_UNATTENDED", "OMEGA_TUI_SIM_HARD_ISOLATION"]));
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_SIM_HARD_ISOLATION: "1", OMEGA_TUI_APPROVAL_TIMEOUT_MS: "900" })).toBe(900);
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_SIM_HARD_ISOLATION: "1", OMEGA_TUI_APPROVAL_TIMEOUT_MS: "0" })).toBeUndefined();
    // A typo in an unattended run falls back to the marker's bound (deny is the safe outcome there).
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_UNATTENDED: "1", OMEGA_TUI_APPROVAL_TIMEOUT_MS: "2m" })).toBe(APPROVAL_TIMEOUT_MS);
  });

  // Review finding — the deadline runs from requestedAt, so a card that waited behind the setup wizard
  // or a secret prompt could be auto-denied the instant it appeared. It now gets a reveal grace.
  it("the unattended auto-deny never fires within the reveal grace of the card appearing", () => {
    expect(approvalAutoDenyRemainingMs(600_000, 0, APPROVAL_TIMEOUT_MS)).toBe(APPROVAL_REVEAL_GRACE_MS);
    expect(approvalAutoDenyRemainingMs(600_000, 5_000, APPROVAL_TIMEOUT_MS)).toBe(APPROVAL_REVEAL_GRACE_MS - 5_000);
    expect(approvalAutoDenyRemainingMs(30_000, 30_000, APPROVAL_TIMEOUT_MS)).toBe(90_000);
    expect(approvalAutoDenyRemainingMs(200_000, 20_000, APPROVAL_TIMEOUT_MS)).toBe(0);
    // A short bound caps the grace, so a 40ms test bound behaves as before.
    expect(approvalAutoDenyRemainingMs(0, 0, 40)).toBe(40);
  });

  it("a card revealed long after it was requested is not denied on sight, and its countdown says so", async () => {
    const onDecide = vi.fn();
    const requestedAt = new Date(Date.now() - 600_000).toISOString();
    const { lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, id: "req-late", requestedAt }} onDecide={onDecide} timeoutMs={80} />
    );
    await sleep(30);
    expect(onDecide).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny", "timed_out"), { timeout: 1000 });

    const held = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, id: "req-held", requestedAt }} onDecide={() => {}} timeoutMs={APPROVAL_TIMEOUT_MS} />
    );
    expect(held.lastFrame() ?? "").toMatch(/auto-deny in 1[45]s/);
    held.unmount();
  });

  it("approvalTimeoutFromEnv arms the bound only for a positive whole number of ms", () => {
    expect(approvalTimeoutFromEnv({})).toBeUndefined();
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "" })).toBeUndefined();
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "0" })).toBeUndefined();
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "-5" })).toBeUndefined();
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "2m" })).toBeUndefined();
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "1.5" })).toBeUndefined();
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "120000" })).toBe(120_000);
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: " 900 " })).toBe(900);
  });
});

// ── BLOCKER 4 · THE FOOTER MUST SAY EXACTLY WHAT THE KEYS DO ──────────────────────────────────────
// The verdict's own reading of this footer was against the WRONG state (it quoted the typed-barrier
// line as if it were the only one): the untyped footer's "select" and "enter confirm" are literally
// true — proven above by the "Enter confirms the highlighted option" and "bare Enter … denies" tests.
// These assert the exact copy for both states side by side, tied to the gesture that produces each.
describe("approval overlay footer matches the real keys (BLOCKER 4)", () => {
  // `wrap="wrap"` line-breaks this footer sentence mid-word inside the bordered box at test width, so a
  // literal multi-word `toContain` on the raw frame fails on the wrap, not on the copy. Strip the
  // border/ANSI and rejoin wrapped lines with a space so the assertion reads the SENTENCE, matching how
  // an operator reads it on screen rather than how Ink laid out the bytes.
  const flattenFrame = (text: string): string =>
    text
      .split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("")
      .replace(/[║╔╗╚╝═│╭╮╰╯─]/g, " ")
      .split("\n")
      .map((line) => line.trim())
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();

  it("untyped: the one mark stands before what Enter picks — and it does", async () => {
    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} />
    );
    const frame = flattenFrame(lastFrame() ?? "");
    // A high-risk command card opens on "No", and the mark says so: Enter picks no.
    expect(frame).toContain(OPENS_ON_NO);
    expect(frame.split("❯")).toHaveLength(2);
    expect(frame).not.toContain("Enter: ");
    await promptTakesEnter();
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["deny"]]));
  });

  it("typed: the footer says what Enter does with the text on the card", async () => {
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={() => {}} onStrayInput={() => {}} />
    );
    await takesKeys();
    stdin.write("o");
    await vi.waitFor(() => expect(flattenFrame(lastFrame() ?? "")).toMatch(/› o▍ Enter: no answer.* · Backspace deletes/u));
    expect(flattenFrame(lastFrame() ?? "")).not.toContain(HINT);
  });
});

// ── F24 · ONE-KEY ANSWERS, SHOWN ON THE CARD, ARMED ONLY WHEN THEY CANNOT BE PROSE ─────────────────
// Persona simulation (gpt-6-luna as developers): → pressed again and again without Enter, "once" typed
// out, Tab — and the card sat until timeout. The mark in front of a choice shows what Enter takes, and the digits answer
// in one press once the card has stood for a moment with nothing typed at it; they stand on no choice.
describe("ApprovalOverlay · one-key answers (F24) and a first-press Esc (F20)", () => {
  it("each choice is a line of its own in the roomy and compact layouts, and names no key", async () => {
    for (const [columns, rows] of [[110, 30], [48, 20], [40, 16]] as const) {
      const { lastFrame, unmount } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={() => {}} columns={columns} rows={rows} />
      );
      try {
        await promptTakesEnter();
        const frame = plain(lastFrame() ?? "");
        expect(frame, `${columns}x${rows}`).toContain(OPENS_ON_NO);
        expect(frame, `${columns}x${rows}`).not.toMatch(KEYS_ON_CHOICES);
        expect((lastFrame() ?? "").split("\n").length).toBeLessThanOrEqual(approvalCardRowBudget(rows));
      } finally {
        unmount();
      }
    }
  });

  it("offers only the choices the request allows, and the digit of another one answers nothing", async () => {
    for (const [request, offered, digit] of [
      [{ ...baseRequest, allowedDecisions: ["once", "deny"] }, "Yes ❯ No", "2"],
      [{ ...baseRequest, allowPermanent: false }, `Yes ❯ No ${CHOICES[2]}`, "3"]
    ] as const) {
      const onDecide = vi.fn();
      const { lastFrame, stdin, unmount } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={onDecide} />
      );
      expect(plain(lastFrame() ?? "")).toContain(`filesystem write. ${offered} ${HINT}`);
      await promptTakesEnter();
      stdin.write(digit);
      await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain(`this card has no ${digit}`), { timeout: 2_000 });
      expect(onDecide).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("1 answers in one key, for this one time", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} />
    );
    await promptTakesEnter();
    stdin.write("1");
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"));
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onStrayInput).not.toHaveBeenCalled();
  });

  // The second line is "No": who counts the lines and presses 2 means that one, and must not get a yes that lasts.
  it.each([
    ["2", CHOICES[2], "Enter: yes, for exactly this until I close Omega"],
    ["3", CHOICES[3], "Enter: yes, also after I close Omega"]
  ])("%s only marks %j and says what Enter does, and never answers alone", async (digit, choice, says) => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} />
    );
    await promptTakesEnter();
    for (let press = 0; press < 2; press += 1) {
      stdin.write(digit);
      await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain(`❯ ${choice}`));
      await alone();
      expect(plain(lastFrame() ?? "")).toContain(says);
      await sleep(MARK_STANDS_MS);
      expect(onDecide).not.toHaveBeenCalled();
    }
    expect(plain(lastFrame() ?? "").split("❯")).toHaveLength(2);
    expect(onStrayInput).not.toHaveBeenCalled();
    stdin.write(ESC);
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["deny"]]));
  }, 15_000);

  it("an Enter in one piece with a 2, or right behind it, chooses nothing yet; once the mark has stood there it does", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} />
    );
    await promptTakesEnter();
    stdin.write("2");
    stdin.write(ENTER);
    // Each Enter that comes too soon begins the second anew. Much sooner it would be the same press, still held down.
    for (let soon = 0; soon < 3; soon += 1) {
      await sleep(450);
      expect(plain(lastFrame() ?? "")).toContain(`❯ ${CHOICES[2]}`);
      expect(onDecide).not.toHaveBeenCalled();
      stdin.write(ENTER);
      await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("Not chosen yet. Enter: yes, for exactly this until I close Omega"));
    }
    await sleep(MARK_STANDS_MS);
    expect(onDecide).not.toHaveBeenCalled();
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["session"]]));
  });

  it("who moves the mark with an arrow after a 2 does not wait: the arrow and Enter answer as ever", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} />
    );
    await promptTakesEnter();
    stdin.write("2");
    stdin.write(ENTER);
    await sleep(SETTLE);
    for (const key of [UP, DOWN, ENTER]) {
      stdin.write(key);
      await sleep(SETTLE);
    }
    expect(onDecide.mock.calls).toEqual([["session"]]);
  });

  it("the highlight follows a digit, so the submitting line names what was chosen", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame, rerender } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} />
    );
    await promptTakesEnter();
    stdin.write("2");
    await alone();
    await sleep(MARK_STANDS_MS);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("session"));
    rerender(<ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} submitting />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Submitting session..."));
  });

  it("a held 3 only marks `always`, an Enter asks once more, and then Enter or a new 3 saves it", async () => {
    for (const second of [ENTER, "3"]) {
      const onDecide = vi.fn();
      const { stdin, lastFrame, unmount } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
      );
      await promptTakesEnter();
      for (let held = 0; held < 20; held += 1) {
        stdin.write("3");
        await sleep(30);
      }
      await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("Enter: yes, also after I close Omega"));
      expect(plain(lastFrame() ?? "")).not.toContain("once more");
      expect(onDecide).not.toHaveBeenCalled();
      await sleep(MARK_STANDS_MS);
      stdin.write(ENTER);
      await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("press Enter once more, or 3, to save it"));
      expect(plain(lastFrame() ?? "")).toContain("nothing is saved yet");
      expect(onDecide).not.toHaveBeenCalled();
      await alone();
      stdin.write(second);
      await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["always"]]));
      unmount();
    }
  }, 30_000);

  it("a digit that comes too early is not used, says so, and works when it is pressed again", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} />
    );
    await sleep(SETTLE);
    stdin.write("1");
    await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("too early, this had only just opened: press 1 again"));
    await promptTakesEnter();
    expect(onDecide).not.toHaveBeenCalled();
    expect(plain(lastFrame() ?? "")).toContain("❯ No");
    stdin.write("1");
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["once"]]));
    expect(onStrayInput).not.toHaveBeenCalled();
  });

  it("a digit that this card does not offer says so, and 1 goes on working", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, allowedDecisions: ["deny", "once"] }} onDecide={onDecide} />
    );
    await promptTakesEnter();
    stdin.write("2");
    await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("this card has no 2 · 1 once · Esc deny"));
    stdin.write("1");
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["once"]]));
  });

  it.each(["1 more thing: run the tests", "2 files only", "3 of them are wrong"])("%j typed at a card that takes keys answers nothing with its digit", async (sentence) => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(<ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} />);
    await promptTakesEnter();
    for (const ch of sentence) {
      stdin.write(ch);
      await sleep(90);
    }
    await alone();
    expect(onDecide).not.toHaveBeenCalled();
    expect(plain(lastFrame() ?? "")).toContain(`› ${sentence}▍`);
  }, 30_000);



  // Ink hands a pasted `1` to the card as three events: `[200~` (ESC stripped), `1`, `[201~`. Measured on a real PTY,
  // such a `1` once ran the command.
  describe("a bracketed paste is for the message, never an answer", () => {
    const PASTE_START = `${ESC}[200~`;
    const PASTE_END = `${ESC}[201~`;
    const shapes: ReadonlyArray<readonly [string, (text: string) => readonly string[]]> = [
      ["in one write", (text) => [`${PASTE_START}${text}${PASTE_END}`]],
      ["split across writes, like a terminal flush", (text) => [PASTE_START, text, PASTE_END]]
    ];
    for (const [shape, writesFor] of shapes) {
      for (const text of ["1", "2", "3", "yes", "y\n"]) {
        it(`pasting ${JSON.stringify(text)} ${shape} decides nothing, also with an Enter behind it, and 1 goes on working`, async () => {
          const onDecide = vi.fn();
          const onStrayInput = vi.fn();
          const { stdin, lastFrame, unmount } = render(
            <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} />
          );
          await promptTakesEnter();
          for (const chunk of writesFor(text)) {
            stdin.write(chunk);
            await sleep(5);
          }
          await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("pasted text is kept for your message"));
          stdin.write(ENTER);
          await alone();
          expect(onDecide).not.toHaveBeenCalled();
          expect(onStrayInput.mock.calls).toEqual([[text]]);
          stdin.write("1");
          await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["once"]]));
          unmount();
        });
      }
    }
  });
});

// ── TIERED DEFAULT · WHAT A BARE ENTER PICKS ───────────────────────────────────────────────────────
// Release persona simulation: five of thirty users (coder-perf, coder-flag, coder-py-stats,
// coder-rename, coder-py-cli) pressed Enter on an EDIT card meaning "approve" and got "Tool edit_file
// was declined … [TUI-TOOL-002]", because every card opened on deny. An edit inside the workspace (the
// gate stamps `workspaceContained`; /undo reverts it) now opens on `once`; everything else still opens
// on deny.
describe("ApprovalOverlay · tiered default (Enter picks once on a workspace edit, deny elsewhere)", () => {
  const editRequest: TuiApprovalRequest = {
    id: "edit-1",
    command: "edit dedupe.js",
    risk: "high",
    factor: "file_edit",
    kind: "file_edit",
    detail: "@@ -1,1 +1,1 @@\n-old\n+new",
    allowedDecisions: ["deny", "once"],
    workspaceContained: true,
    fromLocalGate: true
  };
  const flat = (text: string): string =>
    text
      .split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("")
      .replace(/[║╔╗╚╝═│╭╮╰╯─]/g, " ")
      .split("\n")
      .map((line) => line.trim())
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();

  it("an edit card inside the workspace opens on once and says so; after arming, Enter approves it once", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={editRequest} onDecide={onDecide} columns={100} rows={40} />
    );
    expect(flat(lastFrame() ?? "")).toContain(`❯ Yes No ${HINT}`);
    await promptTakesEnter();
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"));
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  it("a high-risk command card still opens on deny: after arming, Enter denies", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, factor: "recursive_force_remove" }} onDecide={onDecide} columns={100} rows={40} />
    );
    expect(flat(lastFrame() ?? "")).toContain("❯ No");
    await promptTakesEnter();
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["deny"]]));
  });

  it("a /plan step card the model rated low but irreversible opens on deny: after arming, Enter denies", async () => {
    // stepNeedsApproval (chat-plan.ts) cards a low/moderate step only when it is irreversible, and both
    // flags are the model's own plan JSON — a bare Enter must not approve the step (and the low-rated
    // `npm publish` inside it).
    for (const risk of ["low", "moderate"]) {
      const onDecide = vi.fn();
      const { stdin, lastFrame, unmount } = render(
        <ApprovalOverlay
          theme={defaultTuiTheme}
          request={{ id: `step-${risk}`, command: "step 3: publish the package", risk, factor: "irreversible_step" }}
          onDecide={onDecide}
          columns={100}
          rows={40}
        />
      );
      expect(flat(lastFrame() ?? ""), risk).toContain("❯ No");
      await promptTakesEnter();
      stdin.write(ENTER);
      await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["deny"]]));
      unmount();
    }
  });

  it("an edit whose target the gate did not place inside the workspace opens on deny", async () => {
    for (const workspaceContained of [false, undefined]) {
      const onDecide = vi.fn();
      const request: TuiApprovalRequest = { ...editRequest, id: `edit-${String(workspaceContained)}` };
      const { stdin, lastFrame, unmount } = render(
        <ApprovalOverlay
          theme={defaultTuiTheme}
          request={workspaceContained === undefined
            ? (({ workspaceContained: _unknown, ...rest }) => rest)(request)
            : { ...request, workspaceContained }}
          onDecide={onDecide}
          columns={100}
          rows={40}
        />
      );
      expect(flat(lastFrame() ?? ""), String(workspaceContained)).toContain("❯ No");
      await promptTakesEnter();
      stdin.write(ENTER);
      await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["deny"]]));
      unmount();
    }
  });

  it("an Enter inside the arming window does NOT grant the untouched once — it is refused visibly; the next one does", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={editRequest} onDecide={onDecide} columns={100} rows={40} />
    );
    await sleep(SETTLE);
    stdin.write(ENTER); // e.g. the Enter that submitted the user's message, landing on the new card
    await vi.waitFor(() => expect(flat(lastFrame() ?? "")).toContain("Wait a moment, then press Enter once."));
    expect(onDecide).not.toHaveBeenCalled();
    await promptTakesEnter();
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"));
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  // Right behind a message it waits longer: approval-interaction.test.tsx.
  it("an Enter takes the yes that the card marked itself as soon as the card could be read, when no message was sent before it", async () => {
    ownPromptTime();
    try {
      const onDecide = vi.fn();
      const { stdin, lastFrame, unmount } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={editRequest} onDecide={onDecide} columns={100} rows={40} motion="off" />
      );
      await sleep(20);
      expect(flat(lastFrame() ?? "")).toContain("❯ Yes No");
      vi.advanceTimersByTime(700); // the card takes keys by now
      stdin.write(ENTER);
      await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["once"]]));
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a sentence at it is a no, although it opened on once", async () => {
    const onDecide = vi.fn();
    const onWish = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={editRequest} onDecide={onDecide} onWish={onWish} columns={100} rows={40} />
    );
    await promptTakesEnter();
    await type(stdin, "ok do this instead");
    stdin.write(UP);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["deny", undefined, "ok do this instead"]]));
    expect(onWish.mock.calls).toEqual([["ok do this instead"]]);
  });

  it("an Enter behind a paste answers nothing, in the same read or later", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={editRequest} onDecide={onDecide} onStrayInput={() => {}} columns={100} rows={40} />
    );
    await promptTakesEnter();
    stdin.write(`${ESC}[200~some text${ESC}[201~${ENTER}`);
    await alone();
    stdin.write(ENTER);
    await alone();
    expect(onDecide).not.toHaveBeenCalled();
  });





  it("arrows and Enter that come too early answer nothing, and work when they are pressed again", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, allowedDecisions: ["deny", "once"] }} onDecide={onDecide} columns={100} rows={40} />
    );
    await sleep(SETTLE);
    stdin.write(UP);
    await takesKeys();
    stdin.write(ENTER);
    await vi.waitFor(() => expect(flat(lastFrame() ?? "")).toContain("the arrow came too early and moved nothing: press it again, then Enter"));
    await promptTakesEnter();
    expect(onDecide).not.toHaveBeenCalled();
    stdin.write(UP);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["once"]]));
  });

  it("Esc still denies an edit card that opened on once", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={editRequest} onDecide={onDecide} columns={100} rows={40} />
    );
    await promptTakesEnter();
    stdin.write(ESC);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
  });

});

// ── X01 · X06 · X07 · THE CARD FITS, SHOWS THE CHANGE, AND OFFERS THE SESSION SWITCH ──────────────────
// LOOP-01: an edit card as tall as the terminal made Ink wipe the scrollback on every repaint. PAR-04 /
// LOOP-11: at 60x20 the card showed the hunk's leading context and no changed line, and Enter approved it;
// no key showed the rest. LOOP-12 / PAR-16: an edit card offered only `once`, and Shift+Tab did nothing.
describe("ApprovalOverlay · height budget, changed lines first, v, and allow-edits-this-session", () => {
  const ARMED_AFTER_MS = 700;
  const SHIFT_TAB = `${ESC}[Z`;
  /** Without colours, and the lines of a change without their numbers. */
  const strip = (text: string): string => withoutName(text.split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("")).replace(/^(\s*)\d+ ([+ -]) {2}/gmu, "$1$2");
  const readable = (text: string): string =>
    strip(text).replace(/[║╔╗╚╝═│╭╮╰╯─]/g, " ").split("\n").map((line) => line.trim()).join(" ").replace(/\s+/g, " ").trim();
  /** The first line of a card whose text was not read. It stands in the place of every yes. */
  const HAS_MORE = /❯ Show the rest first, \d+ more lines No Or write/u;
  /** The same below the opened text. */
  const NEXT_LINES = /❯ Show the next (?:\d+ lines|line), \d+ (?:is|are) left No /u;
  /** Below the choices of the opened text. */
  const OPENED = "Nothing has run yet · Enter chooses · Esc back";
  /** Goes on with Enter, each one alone, until all of the text was on the screen. */
  const readToTheEnd = async (stdin: { write: (s: string) => void }, lastFrame: () => string | undefined): Promise<void> => {
    for (let pages = 0; pages < 12 && NEXT_LINES.test(readable(lastFrame() ?? "")); pages += 1) {
      await sleep(1_200);
      stdin.write(ENTER);
      await sleep(400);
    }
    expect(readable(lastFrame() ?? "")).not.toMatch(NEXT_LINES);
  };
  /** The audit's `#edit`: one changed line inside a 5-line file. */
  const smallEdit: TuiApprovalRequest = {
    id: "small", command: "edit notes.md", risk: "high", factor: "file_edit", kind: "file_edit",
    detail: ["@@ -1,5 +1,5 @@", " # Notes", " ", " project: demo", "-status: draft", "+status: ready for review", " owner: team"].join("\n"),
    allowedDecisions: ["deny", "once", "session"], workspaceContained: true, fromLocalGate: true
  };
  /** A 60-line rewrite: more changed lines than any of these terminals can show. */
  const bigWrite: TuiApprovalRequest = {
    id: "big", command: "write src/app.py", risk: "high", factor: "file_edit", kind: "file_edit",
    detail: ["@@ -1,5 +1,60 @@", ...Array.from({ length: 5 }, (_, i) => `-old ${i + 1}`), ...Array.from({ length: 60 }, (_, i) => `+def step_${i + 1}(x): return x + ${i + 1}`)].join("\n"),
    allowedDecisions: ["deny", "once", "session"], workspaceContained: true, fromLocalGate: true
  };

  for (const [columns, rows] of [[100, 18], [80, 24], [60, 20], [120, 40]] as const) {
    it(`an edit card at ${columns}x${rows} fits in rows - 2 and shows its changed lines`, async () => {
      const { lastFrame } = render(<ApprovalOverlay theme={defaultTuiTheme} request={smallEdit} onDecide={() => {}} columns={columns} rows={rows} />);
      const first = lastFrame();
      const frame = strip(first ?? "");
      expect(frame.split("\n").length, frame).toBeLessThanOrEqual(approvalCardRowBudget(rows));
      expect(frame).toContain("-status: draft");
      expect(frame).toContain("+status: ready for review");
      expect(readable(frame)).toMatch(/❯ Yes .*\bNo\b/u);
      // Nothing on it moves later: no line comes after a second, only the name beside the marked answer.
      await promptTakesEnter();
      expect(strip(lastFrame() ?? "")).toBe(frame);
    }, 30_000);

    it(`a diff with more changes than fit at ${columns}x${rows} is not approved by one Enter, and says how many are hidden`, async () => {
      const onDecide = vi.fn();
      const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={bigWrite} onDecide={onDecide} columns={columns} rows={rows} />);
      await promptTakesEnter();
      const frame = strip(lastFrame() ?? "");
      expect(frame.split("\n").length, frame).toBeLessThanOrEqual(approvalCardRowBudget(rows));
      expect(readable(frame)).toMatch(HAS_MORE);
      stdin.write(ENTER);
      await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toMatch(NEXT_LINES), { timeout: 5_000 });
      expect(readable(lastFrame() ?? "")).not.toMatch(/\bYes\b/u);
      const opened = strip(lastFrame() ?? "");
      expect(opened.split("\n").length, opened).toBeLessThanOrEqual(approvalCardRowBudget(rows));
      expect(readable(opened)).toContain(OPENED);
      await alone();
      expect(onDecide).not.toHaveBeenCalled();
      stdin.write(ESC); // back to the card, and no answer
      await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toMatch(HAS_MORE), { timeout: 5_000 });
      await takesKeys();
      expect(onDecide).not.toHaveBeenCalled();
      stdin.write(ESC);
      await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["deny"]]), { timeout: 5_000 });
    }, 30_000);
  }

  it("fits changed lines before context: at 60x20 the -/+ lines of a one-line edit are on the card", () => {
    const window = fitApprovalDiff(smallEdit.detail!, 52, 4);
    expect(window.rows.map((row) => row.text)).toEqual(["@@ -1,5 +1,5 @@", "-status: draft", "+status: ready for review"]);
    expect(window.hiddenChanged).toBe(0);
    expect(window.hiddenRows).toBe(4);
    expect(approvalDiffHiddenLine(window, true)).toBe("… +4 context lines hidden — v to view");
    // With more room a ⋯ row says the hunk's first lines were left out, then the nearest context comes back.
    expect(fitApprovalDiff(smallEdit.detail!, 52, 6).rows.map((row) => row.text)).toEqual(["@@ -1,5 +1,5 @@", "⋯", "-status: draft", "+status: ready for review"]);
    expect(fitApprovalDiff(smallEdit.detail!, 52, 7).rows).toHaveLength(7);
    const longer = [smallEdit.detail!, " line 7", " line 8"].join("\n");
    expect(fitApprovalDiff(longer, 52, 8).rows.map((row) => row.text)).toEqual(["@@ -1,5 +1,5 @@", "⋯", " project: demo", "-status: draft", "+status: ready for review", " owner: team"]);
    // A diff that fits is shown whole, and says nothing.
    const whole = fitApprovalDiff(smallEdit.detail!, 52, 8);
    expect(whole.rows).toHaveLength(7);
    expect(approvalDiffHiddenLine(whole, true)).toBeUndefined();
  });

  it("marks context left out between two kept changes with a ⋯ row", () => {
    const detail = ["@@ -1,9 +1,9 @@", "-a", "+A", " c1", " c2", " c3", " c4", " c5", "-b", "+B"].join("\n");
    const rows = fitApprovalDiff(detail, 40, 7).rows.map((row) => row.text);
    expect(rows).toEqual(["@@ -1,9 +1,9 @@", "-a", "+A", "⋯", "-b", "+B"]);
  });

  it("v opens the whole change inside the card, scrolls it, and v, q or Esc go back without deciding", async () => {
    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={bigWrite} onDecide={onDecide} columns={80} rows={24} />);
    await promptTakesEnter();
    stdin.write("v");
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toContain(OPENED), { timeout: 5_000 });
    const first = strip(lastFrame() ?? "");
    expect(first.split("\n").length, first).toBeLessThanOrEqual(approvalCardRowBudget(24));
    expect(readable(first)).toMatch(/src\/app\.py \+60 −5 -old 1 .*❯ Show the next/u);
    stdin.write("G");
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toContain("+def step_60(x): return x + 60"), { timeout: 5_000 });
    // The end is on the screen, and what was jumped over is still left before a yes.
    expect(readable(lastFrame() ?? "")).toMatch(NEXT_LINES);
    expect(readable(lastFrame() ?? "")).not.toMatch(/\bYes\b/u);
    for (const key of ["q", "v", ESC]) {
      if (key !== "q") {
        await promptTakesEnter();
        stdin.write("v");
        await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toContain(OPENED), { timeout: 5_000 });
      }
      stdin.write(key);
      await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toMatch(HAS_MORE), { timeout: 5_000 });
      expect(readable(lastFrame() ?? "")).not.toContain(OPENED);
    }
    expect(onDecide).not.toHaveBeenCalled();
  }, 30_000);

  it.each([["v", ["v"]], ["its last choice", [DOWN, DOWN, DOWN, ENTER]]] as const)("%s shows all parked file edits before the active card is answered", async (_way, way) => {
    const nextEdit: TuiApprovalRequest = {
      ...smallEdit,
      id: "next",
      command: "edit src/next.ts",
      detail: ["@@ -1,1 +1,1 @@", "-const ready = false;", "+const ready = true;"].join("\n")
    };
    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={smallEdit}
        pendingRequests={[smallEdit, nextEdit]}
        onDecide={onDecide}
        columns={120}
        rows={40}
      />
    );
    await promptTakesEnter();
    for (const key of way) {
      stdin.write(key);
      await sleep(SETTLE);
    }
    await vi.waitFor(() => {
      const frame = readable(lastFrame() ?? "");
      expect(frame).toContain("more pending file changes");
      expect(frame).toContain(OPENED);
      expect(frame).toContain("edit src/next.ts");
      expect(frame).toContain("+const ready = true;");
    }, { timeout: 5_000 });
    expect(onDecide).not.toHaveBeenCalled();
  }, 30_000);

  it("the review of all parked file edits writes hidden characters out as codes, as each card does", async () => {
    const nextEdit: TuiApprovalRequest = {
      ...smallEdit,
      id: "next",
      command: "edit src/ne\u200bxt.ts",
      detail: ["@@ -1,1 +1,1 @@", "-const ready = false;", "+const re\u2060ady = true;"].join("\n")
    };
    const { lastFrame, stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={smallEdit} pendingRequests={[smallEdit, nextEdit]} onDecide={() => {}} columns={120} rows={40} />
    );
    await sleep(ARMED_AFTER_MS);
    stdin.write("v");
    await vi.waitFor(() => {
      const frame = readable(lastFrame() ?? "");
      expect(frame).toContain("edit src/ne\\u200bxt.ts");
      expect(frame).toContain("+const re\\u2060ady = true;");
    }, { timeout: 5_000 });
  }, 30_000);

  it("the full-view pager counts the remote execution target in its row budget", async () => {
    const request = { ...bigWrite, executionTarget: "https://workspace.example" };
    const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={() => {}} columns={80} rows={24} />);
    await promptTakesEnter();
    stdin.write("v");
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toContain(OPENED), { timeout: 5_000 });
    const frame = strip(lastFrame() ?? "");
    expect(frame.split("\n").length, frame).toBeLessThanOrEqual(approvalCardRowBudget(24));
    expect(readable(frame)).toContain("On the computer https://workspace.example.");
  }, 30_000);

  it("v is text before the card takes keys, as the start of a word, and on a card that hides nothing", async () => {
    const onStray = vi.fn();
    const early = render(<ApprovalOverlay theme={defaultTuiTheme} request={bigWrite} onDecide={() => {}} onStrayInput={onStray} columns={80} rows={24} />);
    await sleep(SETTLE);
    early.stdin.write("v");
    await vi.waitFor(() => expect(onStray).toHaveBeenCalledWith("v"), { timeout: 5_000 });
    expect(readable(early.lastFrame() ?? "")).not.toContain(OPENED);
    early.unmount();

    const sentence = render(<ApprovalOverlay theme={defaultTuiTheme} request={bigWrite} onDecide={() => {}} columns={80} rows={24} />);
    await promptTakesEnter();
    await type(sentence.stdin, "very good");
    await vi.waitFor(() => expect(readable(sentence.lastFrame() ?? "")).toContain("› very good▍"), { timeout: 5_000 });
    sentence.unmount();

    const fits = render(<ApprovalOverlay theme={defaultTuiTheme} request={smallEdit} onDecide={() => {}} columns={120} rows={40} />);
    await promptTakesEnter();
    fits.stdin.write("v");
    await vi.waitFor(() => expect(readable(fits.lastFrame() ?? "")).toContain("› v▍"), { timeout: 5_000 });
    expect(readable(fits.lastFrame() ?? "")).not.toContain(OPENED);
  }, 30_000);

  it("an edit card offers a yes for all edits in this folder, and says so; 2 marks it and Enter chooses it", async () => {
    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={smallEdit} onDecide={onDecide} columns={120} rows={40} />);
    await promptTakesEnter();
    expect(readable(lastFrame() ?? "")).toContain("❯ Yes No Yes, and all edits in this folder in this chat");
    stdin.write(DOWN);
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toContain("Yes ❯ No Yes, and all edits in this folder in this chat"));
    stdin.write("2");
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toContain("Yes No ❯ Yes, and all edits in this folder in this chat"));
    await alone();
    expect(readable(lastFrame() ?? "")).toContain("Enter: yes, and all edits in this folder in this chat");
    await sleep(MARK_STANDS_MS);
    expect(onDecide).not.toHaveBeenCalled();
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["session"]]), { timeout: 5_000 });
  }, 30_000);

  it("Shift+Tab on an armed edit card marks the yes for all edits, as 2 does, and Enter chooses it; unarmed or after typing it decides nothing", async () => {
    const armed = vi.fn();
    const one = render(<ApprovalOverlay theme={defaultTuiTheme} request={smallEdit} onDecide={armed} columns={100} rows={30} />);
    await promptTakesEnter();
    one.stdin.write(SHIFT_TAB);
    await alone();
    expect(readable(one.lastFrame() ?? "")).toContain("Yes No ❯ Yes, and all edits in this folder in this chat");
    await sleep(MARK_STANDS_MS);
    expect(armed).not.toHaveBeenCalled();
    one.stdin.write(ENTER);
    await vi.waitFor(() => expect(armed.mock.calls).toEqual([["session"]]), { timeout: 5_000 });
    one.unmount();

    const early = vi.fn();
    const two = render(<ApprovalOverlay theme={defaultTuiTheme} request={smallEdit} onDecide={early} columns={100} rows={30} />);
    await sleep(SETTLE);
    two.stdin.write(SHIFT_TAB);
    await sleep(SETTLE * 3);
    expect(early).not.toHaveBeenCalled();
    two.unmount();

    const typed = vi.fn();
    const three = render(<ApprovalOverlay theme={defaultTuiTheme} request={smallEdit} onDecide={typed} onStrayInput={() => {}} columns={100} rows={30} />);
    await promptTakesEnter();
    await type(three.stdin, "wait");
    three.stdin.write(SHIFT_TAB);
    await sleep(SETTLE * 3);
    expect(typed).not.toHaveBeenCalled();
  }, 30_000);

  it("Shift+Tab on a command card, and on an edit card without that choice, leaves the mark and says so", async () => {
    for (const request of [baseRequest, { ...smallEdit, allowedDecisions: ["deny", "once"] as const }]) {
      const onDecide = vi.fn();
      const { stdin, lastFrame, unmount } = render(<ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={onDecide} columns={100} rows={30} />);
      await promptTakesEnter();
      if (request !== baseRequest) stdin.write(TAB); // that card opens on its first choice
      await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toContain("❯ No"));
      stdin.write(SHIFT_TAB);
      await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toContain("Shift+Tab does nothing here. Up or Down, then Enter."));
      expect(readable(lastFrame() ?? "")).toContain("❯ No");
      expect(onDecide).not.toHaveBeenCalled();
      await sleep(MARK_STANDS_MS);
      stdin.write(ENTER);
      await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["deny"]]));
      unmount();
    }
  }, 30_000);

  it("Shift+Tab right behind a digit takes the digit back, as every key does", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(<ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} columns={100} rows={30} />);
    await promptTakesEnter();
    stdin.write("1");
    stdin.write(SHIFT_TAB);
    await sleep(2_000);
    expect(onDecide).not.toHaveBeenCalled();
    expect(readable(lastFrame() ?? "")).toContain("❯ No");
  }, 30_000);

  /** The gate's own preview of a new 200-line file: its header, lines 1-78, then `… +122 more diff lines`. */
  const longWrite: TuiApprovalRequest = {
    id: "long", command: "write big.txt", risk: "high", factor: "file_edit", kind: "file_edit",
    detail: writeApprovalPreview("big.txt", undefined, `${Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n")}\n`),
    allowedDecisions: ["deny", "once", "session"], workspaceContained: true, fromLocalGate: true
  };
  /** An edit whose preview was cut: its one change fits any card, but 40 diff lines are past the preview. */
  const cutEdit: TuiApprovalRequest = {
    ...smallEdit, id: "cut",
    detail: [smallEdit.detail!, ...Array.from({ length: 72 }, (_, i) => ` tail ${i + 1}`), "… +40 more diff lines"].join("\n")
  };

  it("a change longer than the gate's preview keeps `… +N more diff lines` on the card and is not approved by one Enter; its yes says what Omega does not show", async () => {
    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={longWrite} onDecide={onDecide} columns={120} rows={40} />);
    await promptTakesEnter();
    const card = readable(lastFrame() ?? "");
    expect(card).toContain("… +122 more diff lines");
    expect(card).toMatch(HAS_MORE);
    expect(card).not.toContain("all edits"); // what cannot be shown to its end is allowed one time only
    stdin.write("v");
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toMatch(NEXT_LINES), { timeout: 5_000 });
    stdin.write("G");
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toMatch(/\+line 78 … \+122 more diff lines/u), { timeout: 5_000 });
    stdin.write("q");
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toMatch(HAS_MORE), { timeout: 5_000 });
    await sleep(500);
    stdin.write(ENTER);
    // The first and the last page were read: what follows the closed card can be the rest.
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toMatch(/❯ (?:Show the next|Yes, also to 122 lines)/u), { timeout: 5_000 });
    await readToTheEnd(stdin, lastFrame);
    expect(readable(lastFrame() ?? "")).toContain("❯ Yes, also to 122 lines that Omega does not show No ");
    await alone();
    expect(onDecide).not.toHaveBeenCalled();
  }, 30_000);

  it("an edit whose every previewed change is on the card is not approved by one Enter when the preview was cut", async () => {
    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={cutEdit} onDecide={onDecide} columns={120} rows={40} />);
    await promptTakesEnter();
    const card = readable(lastFrame() ?? "");
    expect(card).toContain("+status: ready for review");
    expect(card).toContain("… +40 more diff lines");
    stdin.write(ENTER);
    // Both changed lines are on this page. What is below it did not change, so the yes stands here, and says what is missing.
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toContain("❯ Yes, also to 40 lines that Omega does not show No Show more"), { timeout: 5_000 });
    expect(readable(lastFrame() ?? "")).toContain("-status: draft +status: ready for review");
    await alone();
    expect(onDecide).not.toHaveBeenCalled();
  }, 30_000);

  it("a one-line edit is approved at 40x12, where the larger layouts do not fit", async () => {
    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={smallEdit} onDecide={onDecide} columns={40} rows={12} />);
    await promptTakesEnter();
    const card = readable(lastFrame() ?? "");
    for (const part of ["change notes.md", "-status: draft", "+status: ready for review", "❯ Yes", " No "]) expect(card).toContain(part);
    expect((lastFrame() ?? "").split("\n").length).toBeLessThanOrEqual(approvalCardRowBudget(12));
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["once"]]), { timeout: 5_000 });
  }, 30_000);

  it.each([
    [4, new RegExp(APPROVAL_WINDOW_TOO_SMALL, "u")],
    [16, NEXT_LINES],
  ])("a yes that does not allow yet says why at once: 80x%i", async (rows, reason) => {
    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={bigWrite} onDecide={onDecide} columns={80} rows={rows} />);
    await sleep(ARMED_AFTER_MS);
    stdin.write("1");
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toMatch(reason), { timeout: 5_000 });
    expect(onDecide).not.toHaveBeenCalled();
    stdin.write(ESC); // where the whole text is open, this one only goes back to the card
    await takesKeys();
    if (rows === 16) {
      expect(onDecide).not.toHaveBeenCalled();
      stdin.write(ESC);
    }
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["deny"]]), { timeout: 5_000 });
  }, 30_000);

  it("plans a small card at 60x20 for a change that does not fit, with most of the rows for the diff", () => {
    const plan = planApprovalCard({
      request: bigWrite, columns: 60, rows: 20,
      headline: { full: "⚠ Omega wants to change a file · a file edit — review the diff before it lands", short: "Approval required · a file edit — review the diff before it lands" },
      metaLines: 0, pills: [" esc deny ", " 1 once ", " 2 allow edits this session "],
      gloss: { text: "deny: don't run it (Esc)", notice: false },
      footer: { full: "↑/↓ or tab select · ⏎ deny · esc deny · or type what to do instead · ctrl-c deny + stop the turn", tight: "↑/↓ select · ⏎ deny · esc deny · ctrl-c deny + stop" },
      viewKey: true,
      previewLines: 12
    });
    expect(plan.tier).toBe("small");
    expect(plan.detail.length).toBeGreaterThanOrEqual(12);
    expect(plan.hiddenChanged).toBeGreaterThan(0);
    expect(plan.anythingHidden).toBe(true);
  });

  it("discloses masked spans on the approval overlay when redaction hid a span, while keeping env checks intact", () => {
    const cleanCode = [
      "+api_key_set = 'OPENROUTER_API_KEY' in os.environ",
      "+api_key_length = len(os.environ['OPENROUTER_API_KEY']) if api_key_set else 0"
    ].join("\n");
    const cleanFrame = readable(render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ ...smallEdit, id: "req-clean-code", detail: cleanCode }}
        onDecide={() => {}}
        columns={110}
        rows={36}
      />
    ).lastFrame() ?? "");
    expect(cleanFrame).toContain("OPENROUTER_API_KEY");
    expect(cleanFrame).not.toMatch(/hidden here|masked/u);

    const maskedFrame = readable(render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{
          ...smallEdit,
          id: "req-masked-code",
          detail: "+api_key = \"sk-proj-Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0A\""
        }}
        onDecide={() => {}}
        columns={110}
        rows={36}
      />
    ).lastFrame() ?? "");
    expect(maskedFrame).not.toContain("sk-proj-Zq3vT8bLm2Xr7Kp1");
    expect(maskedFrame).toContain("[redacted");
    expect(maskedFrame).toContain("1 secret is hidden here.");

    const pathFrame = readable(render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{
          ...smallEdit,
          id: "req-path-preserved",
          command: "edit /home/alice/.ssh/authorized_keys",
          origin: "workspace /home/alice/work",
          detail: "+ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixture ~/.ssh/id_rsa"
        }}
        onDecide={() => {}}
        columns={120}
        rows={36}
      />
    ).lastFrame() ?? "");
    expect(pathFrame).toContain("/home/alice/.ssh/authorized_keys");
    expect(pathFrame).toContain("/home/alice/work");
    expect(pathFrame).toContain("~/.ssh/id_rsa");
    expect(pathFrame).not.toContain("[redacted");
    expect(pathFrame).not.toMatch(/hidden here|masked/u);
  });

  it("discloses masked spans end-to-end on new-file file_write approvals while leaving ordinary code intact", async () => {
    const syntheticKey = ["sk", "proj", "syntheticFixture0123456789"].join("-");
    const prompts: ChatConfirmRequest[] = [];
    const emptySandbox = {
      async readFile(filePath: string): Promise<string> {
        throw new Error(`ENOENT: ${filePath}`);
      }
    } as unknown as LocalSandbox;
    const approve = makeChatApproveTool(
      {
        confirm: async (prompt) => {
          prompts.push(prompt);
          return false;
        }
      },
      true,
      emptySandbox,
      true,
      () => [],
      undefined,
      undefined,
      () => "default",
      undefined,
      () => true
    );

    await approve(
      asBuiltInCall({
        id: "approval-new-file-secret",
        toolName: "file_write",
        callId: "call-new-file-secret",
        arguments: {
          path: "config.py",
          content: [
            `api_key = "${syntheticKey}"`,
            "api_key_set = 'OPENROUTER_API_KEY' in os.environ",
            "retries = 3",
            ""
          ].join("\n")
        },
        reason: "write new config",
        risk: "high",
        annotations: { destructive: true, risk: "high" }
      } as ToolApprovalRequest)
    );

    expect(prompts).toHaveLength(1);
    const confirmPrompt = prompts[0]!;
    expect(confirmPrompt.kind).toBe("file_edit");
    expect(confirmPrompt.maskedSpanCount).toBe(1);
    expect(confirmPrompt.detail).not.toContain(syntheticKey);
    expect(confirmPrompt.detail).toContain("OPENROUTER_API_KEY");
    expect(confirmPrompt.detail).toContain("retries = 3");

    const directRequest: TuiApprovalRequest = {
      id: "req-new-file-secret-direct",
      command: confirmPrompt.command,
      risk: String(confirmPrompt.risk),
      ...(confirmPrompt.factor !== undefined ? { factor: confirmPrompt.factor } : {}),
      ...(confirmPrompt.kind !== undefined ? { kind: confirmPrompt.kind } : {}),
      ...(confirmPrompt.detail !== undefined ? { detail: confirmPrompt.detail } : {}),
      ...(confirmPrompt.maskedSpanCount !== undefined ? { maskedSpanCount: confirmPrompt.maskedSpanCount } : {})
    };
    const directFrame = readable(render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={directRequest}
        onDecide={() => {}}
        columns={110}
        rows={36}
      />
    ).lastFrame() ?? "");
    expect(directFrame).not.toContain(syntheticKey);
    expect(directFrame).toContain("[redacted");
    expect(directFrame).toContain("OPENROUTER_API_KEY");
    expect(directFrame).toContain("retries = 3");
    expect(directFrame).toContain("1 secret is hidden here.");

    let safeRequest: TuiApprovalRequest | undefined;
    const safe = safeTuiHandlers({
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: () => {},
      onApproval: (req) => { safeRequest = req; },
      onModelOptions: () => {},
      onExit: () => {}
    });
    safe.onApproval({ ...directRequest, id: "req-new-file-secret-safe" });
    expect(safeRequest?.maskedSpanCount).toBe(1);
    const safeFrame = readable(render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={safeRequest!}
        onDecide={() => {}}
        columns={110}
        rows={36}
      />
    ).lastFrame() ?? "");
    expect(safeFrame).not.toContain(syntheticKey);
    expect(safeFrame).toContain("OPENROUTER_API_KEY");
    expect(safeFrame).toContain("1 secret is hidden here.");

    await approve(
      asBuiltInCall({
        id: "approval-new-file-clean",
        toolName: "file_write",
        callId: "call-new-file-clean",
        arguments: {
          path: "plain.py",
          content: "api_key_set = 'OPENROUTER_API_KEY' in os.environ\nretries = 3\n"
        },
        reason: "write clean config",
        risk: "high",
        annotations: { destructive: true, risk: "high" }
      } as ToolApprovalRequest)
    );
    const cleanPrompt = prompts[1]!;
    expect(cleanPrompt.maskedSpanCount).toBeUndefined();
    const cleanFrame = readable(render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{
          id: "req-new-file-clean",
          command: cleanPrompt.command,
          risk: String(cleanPrompt.risk),
          ...(cleanPrompt.factor !== undefined ? { factor: cleanPrompt.factor } : {}),
          ...(cleanPrompt.kind !== undefined ? { kind: cleanPrompt.kind } : {}),
          ...(cleanPrompt.detail !== undefined ? { detail: cleanPrompt.detail } : {}),
          ...(cleanPrompt.maskedSpanCount !== undefined ? { maskedSpanCount: cleanPrompt.maskedSpanCount } : {})
        }}
        onDecide={() => {}}
        columns={110}
        rows={36}
      />
    ).lastFrame() ?? "");
    expect(cleanFrame).toContain("OPENROUTER_API_KEY");
    expect(cleanFrame).toContain("retries = 3");
    expect(cleanFrame).not.toContain("[redacted");
    expect(cleanFrame).not.toMatch(/hidden here|masked/u);
  });
});
