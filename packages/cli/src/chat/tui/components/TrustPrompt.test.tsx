import { CONSENT_SHORTCUT_ARM_MS, QUESTION_NEW_MS } from "../consent-gesture.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import {
  TRUST_KEY_HELD, TRUST_OPTIONS, TRUST_TEXT_KEPT, TRUST_TOO_EARLY, TrustPrompt, trustCardFooterKeysForWidth, trustCardOpensOn,
  trustCommandCard, trustDefaultIndex, trustRememberLine, trustSafeIndex, type TrustPromptChoice
} from "./TrustPrompt.js";
import { buildTrustCeremony } from "../../directory-trust.js";
import { noAnswerBefore, promptTakesEnter } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import { KEY_ALONE_MS, TYPING_PAUSE_MS } from "../typing-pause.js";

/** Raw terminal bytes: Esc, and the arrow sequences. */
const ESC = "\u001b";
const DOWN = `${ESC}[B`;
const UP = `${ESC}[A`;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Ink attaches its stdin listener on mount — a chunk written before that is dropped on the floor. */
const SETTLE = 50;

/** The card takes keys after this. */
const takesKeys = (): Promise<void> => sleep(QUESTION_NEW_MS + TYPING_PAUSE_MS + 100);
/** A key of the card counts once nothing has followed it. */
const alone = (): Promise<void> => sleep(KEY_ALONE_MS + 100);

beforeEach(noAnswerBefore);
afterEach(() => void vi.useRealTimers());

/** Type a sentence one character at a time, the way a terminal delivers it. */
async function type(stdin: { write: (s: string) => void }, sentence: string): Promise<void> {
  for (const ch of sentence) {
    stdin.write(ch);
    await sleep(1);
  }
}

const flatten = (value: string): string => value.replace(/[│╭╮╰╯─]/gu, " ").replace(/\s+/gu, " ").trim();

const CEREMONY_ESCALATED = buildTrustCeremony({
  workspaceRoot: "/work/project-a/sub",
  gitRoot: "/work/project-a",
  homeDir: "/home/dev",
});

const CEREMONY_PLAIN = buildTrustCeremony({
  workspaceRoot: "/work/standalone",
  homeDir: "/home/dev",
});

const TRUSTED_SESSION: TrustPromptChoice = { kind: "decide", decision: "trusted", remember: false };
const REDUCED_SESSION: TrustPromptChoice = { kind: "decide", decision: "reduced", remember: false };

describe("the rows of the trust card", () => {
  it("opens on 'trust this directory' by default, and on 'run reduced' where the session runs reduced", () => {
    expect(TRUST_OPTIONS[trustDefaultIndex()]).toBe("trusted");
    expect(TRUST_OPTIONS[trustDefaultIndex("reduced")]).toBe("reduced");
    expect(TRUST_OPTIONS[trustSafeIndex()]).toBe("reduced");
  });

  it("the remember row says exactly what saving means in each state", () => {
    expect(trustRememberLine({ remember: false })).toBe("[ ] remember (space) — off: this session only; asked again next launch");
    expect(trustRememberLine({ remember: true })).toBe("[x] remember (space) — saved with a receipt; /trust changes it later");
    // One row each inside the card at 80 columns (76 inner) and at 60 (56 inner).
    for (const state of [
      { remember: false },
      { remember: true },
      { remember: false, saved: "reduced" as const },
      { remember: false, saved: "trusted" as const }
    ]) {
      expect(trustRememberLine(state).length).toBeLessThanOrEqual(76);
      expect(trustRememberLine(state, true).length).toBeLessThanOrEqual(56);
    }
  });

  // TUI-B08-b verify HIGH 2 — on the `/trust` card over a saved choice the next launch uses that choice; it does not ask.
  it("over a saved decision (the /trust card), the off row says the next launch uses it, not 'asked again'", () => {
    expect(trustRememberLine({ remember: false, saved: "reduced" })).toBe(
      "[ ] remember (space) — off: this session only; next launch: saved reduced"
    );
    expect(trustRememberLine({ remember: false, saved: "trusted" })).toBe(
      "[ ] remember (space) — off: this session only; next launch: saved trusted"
    );
    // nothing saved: the next launch does ask again
    expect(trustRememberLine({ remember: false, saved: undefined })).toBe(
      "[ ] remember (space) — off: this session only; asked again next launch"
    );
    // the other rows make no next-launch claim, so `saved` does not change them
    for (const saved of ["reduced", "trusted"] as const) {
      expect(trustRememberLine({ remember: true, saved })).toBe(trustRememberLine({ remember: true }));
      expect(trustRememberLine({ remember: false, saved }, true)).toBe("[ ] remember (space) · off: this session only");
    }
  });
});

describe("TrustPrompt render", () => {
  it("uses the standard confirm pattern and keeps the trust facts reachable", () => {
    const { lastFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_ESCALATED} columns={100} onDecide={() => {}} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/Trust check: do you trust this folder\?/);
    expect(frame).toContain("/work/project-a/sub");
    expect(frame).toMatch(/Omega can read, edit and run files here/i);
    expect(frame).toMatch(/repository extends above/i);
    expect(frame).toContain("❯ 1 trust this directory");
    expect(frame).toContain("run reduced");
    expect(frame).toContain("space remember");
    const flat = flatten(frame);
    expect(flat).toContain("Enter confirm · ↑↓ move · p preview · space remember · esc decide later");
    expect(flat).not.toContain("Always:");
    expect(flat).not.toContain("gate-policy contract");
    expect(flat).not.toContain("~/.omega/directory-trust");
    expect(flat).not.toMatch(/cannot self-approve|out-of-repo|· v1/);
    // TUI-B08 — the old footer promised an undo that was "delete that file" (which fails every directory closed).
    expect(flat).not.toMatch(/delete that file/);
  });

  it("no longer advertises a bare-letter bind", () => {
    for (const columns of [40, 100]) {
      const { lastFrame } = render(
        <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={columns} onDecide={() => {}} />
      );
      const frame = lastFrame() ?? "";
      expect(frame).not.toMatch(/\[t\]/);
      expect(frame).not.toMatch(/\[r\]/);
    }
  });

  it("opens the preview from its key without putting preview in the choice list", async () => {
    const { lastFrame, stdin } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={() => {}} />
    );
    await takesKeys();
    expect(lastFrame() ?? "").not.toContain("preview what would load");
    stdin.write("p");
    await alone();
    const frame = flatten(lastFrame() ?? "");
    expect(frame).toContain("would load if trusted (names only; nothing runs)");
    expect(frame).not.toMatch(/❯ preview|\n\s+preview/);
  });

  it("shows only non-empty inventory groups and a one-line notice for an empty folder", () => {
    const groups = [
      { kind: "instructions" as const, label: "instruction files", items: ["AGENTS.md"] },
      { kind: "skills" as const, label: "skills", items: [] },
      { kind: "mcpServers" as const, label: "MCP servers", items: [] },
      { kind: "hooks" as const, label: "hooks", items: [] },
      { kind: "approvalSettings" as const, label: "approval settings", items: [] },
      { kind: "tools" as const, label: "tools", items: [] }
    ];
    const inventory = { directory: "/work/standalone", groups, total: 1 };
    const { lastFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={() => {}} inventory={inventory} />
    );
    const frame = flatten(lastFrame() ?? "");
    expect(frame).toContain("instruction files (1): AGENTS.md");
    expect(frame).not.toContain("skills (0)");
    expect(frame).not.toContain("hooks (0)");

    const empty = { ...inventory, total: 0, groups: groups.map((group) => ({ ...group, items: [] })) };
    const { lastFrame: emptyFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={() => {}} inventory={empty} />
    );
    expect(flatten(emptyFrame() ?? "")).toContain("Loads from this folder: nothing");
  });

  it("a non-escalated directory shows no ▲ escalation warning", () => {
    const { lastFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={() => {}} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("▲");
    expect(frame).toMatch(/Omega can read, edit and run files here/i);
  });

  it("keeps both decisions legible within a 40-column terminal", () => {
    const { lastFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={40} onDecide={() => {}} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("trust this directory");
    expect(frame).toContain("run reduced");
    expect(frame).toMatch(/p preview|esc decide later/i);
    expect(frame.split("\n").every((line) => line.length <= 40)).toBe(true);
  });

  it("on /trust it says what applies now, and Esc is 'no change'", () => {
    const { lastFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={() => {}} current="reduced (saved 2026-10-24T00:00:00.000Z)" />
    );
    const flat = flatten(lastFrame() ?? "");
    expect(flat).toContain("Directory trust check");
    expect(flat).not.toContain("New directory");
    expect(flat).toContain("now reduced (saved 2026-10-24T00:00:00.000Z)");
    expect(flat).toContain("esc no change");
  });

  it("Esc decides nothing ('decide later')", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} />
    );
    await takesKeys();
    stdin.write(ESC);
    await sleep(SETTLE);
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide).toHaveBeenCalledWith({ kind: "later" });
  });

  // TUI-B08 (X16) — the audit's repro: one Enter, and the card is answered.
  it("ONE Enter trusts the directory for this session — nothing saved", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} />
    );
    await promptTakesEnter();
    stdin.write("\r");
    await sleep(SETTLE);
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide).toHaveBeenCalledWith(TRUSTED_SESSION);
  });

  it("↓ then Enter runs reduced for this session", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} />
    );
    await takesKeys();
    stdin.write(DOWN);
    await sleep(SETTLE);
    stdin.write("\r");
    await sleep(SETTLE);
    expect(onDecide).toHaveBeenCalledWith(REDUCED_SESSION);
  });

  /** The card, open on `opensOn`, taking keys. */
  const open = async (opensOn: "trusted" | "reduced" = "reduced", columns = 100, rows?: number) => {
    const onDecide = vi.fn();
    const onKeyState = vi.fn();
    let message = "";
    const view = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={columns} {...(rows !== undefined ? { rows } : {})} opensOn={opensOn}
        onDecide={onDecide} onKeyState={onKeyState} onStrayInput={(text) => { message += text; }} onStrayErase={() => { message = message.slice(0, -1); }} />
    );
    await takesKeys();
    return { ...view, onDecide, onKeyState, message: () => message, frame: () => flatten(view.lastFrame() ?? "") };
  };

  it.each([
    ["1", TRUSTED_SESSION], ["2", REDUCED_SESSION],
    ["y\r", TRUSTED_SESSION], ["yes\r", TRUSTED_SESSION], ["ok\r", TRUSTED_SESSION],
    ["n\r", REDUCED_SESSION], ["no\r", REDUCED_SESSION]
  ])("%j answers, whichever row the card opened on", async (keys, expected) => {
    for (const opensOn of ["trusted", "reduced"] as const) {
      noAnswerBefore();
      const card = await open(opensOn);
      await type(card.stdin, keys);
      await alone();
      expect(card.onDecide.mock.calls).toEqual([[expected]]);
      expect(card.message()).toBe("");
      card.unmount();
    }
  });

  it("Space switches remember, before and after typing, and the row shows it before the answer", async () => {
    const card = await open("reduced");
    await type(card.stdin, "hm");
    await vi.waitFor(() => expect(card.frame()).toContain("› hm▍"));
    await type(card.stdin, "\u007f\u007f");
    await alone();
    card.stdin.write(" ");
    await alone();
    expect(card.frame()).toContain("[x] remember (space) — saved with a receipt; /trust changes it later");
    expect(card.onDecide).not.toHaveBeenCalled();
    card.stdin.write("1");
    await alone();
    expect(card.onDecide.mock.calls).toEqual([[{ kind: "decide", decision: "trusted", remember: true }]]);
  });

  it("p shows the preview and hides it, and a word that begins with it is a word", async () => {
    const card = await open();
    card.stdin.write("p");
    await alone();
    expect(card.frame()).toContain("would load if trusted");
    for (const text of ["p value is wrong", "please run the tests", "pp value"]) {
      await type(card.stdin, text);
      await vi.waitFor(() => expect(card.frame()).toContain(`› ${text}▍`));
      card.stdin.write("\r");
      await vi.waitFor(() => expect(card.frame()).toContain(TRUST_TEXT_KEPT));
      await alone();
    }
    expect(card.message()).toBe("p value is wrongplease run the testspp value");
    expect(card.onDecide).not.toHaveBeenCalled();
    expect(card.frame()).not.toContain("[x] remember");
  });

  it("a paste goes to the message, answers nothing and saves nothing, and the keys go on working", async () => {
    for (const text of ["1", " ", "yes", "run the tests"]) {
      const card = await open("trusted");
      for (const chunk of [`${ESC}[200~`, text, `${ESC}[201~`]) {
        card.stdin.write(chunk);
        await sleep(5);
      }
      await alone();
      expect(card.onDecide).not.toHaveBeenCalled();
      expect(card.message()).toBe(text);
      expect(card.frame()).not.toContain("[x] remember");
      card.stdin.write("2");
      await alone();
      expect(card.onDecide.mock.calls).toEqual([[REDUCED_SESSION]]);
      card.unmount();
    }
  }, 30_000);

  it("a key that is held down since before the card answers nothing and says so", async () => {
    const card = render(<TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={() => { throw new Error("answered"); }} opensOn="trusted" />);
    for (let held = 0; held < 25; held += 1) {
      card.stdin.write("\r");
      await sleep(30);
    }
    expect(flatten(card.lastFrame() ?? "")).toContain(TRUST_KEY_HELD);
  });

  for (const { columns, rows } of [{ columns: 40, rows: 24 }, { columns: 40, rows: 16 }, { columns: 56, rows: 30 }, { columns: 100, rows: 34 }]) {
    it(`with text on it at ${columns}x${rows}, the card and the footer both say what Enter does`, async () => {
      const card = await open("reduced", columns, rows);
      card.stdin.write("t");
      await sleep(SETTLE);
      expect(card.frame()).toContain("› t▍");
      expect(card.frame()).toMatch(/Enter answers with (?:it|what you typed)/u);
      expect(card.onKeyState.mock.lastCall).toEqual(["typed"]);
      expect((card.lastFrame() ?? "").split("\n").every((line) => line.length <= columns)).toBe(true);
      const footer = trustCardFooterKeysForWidth(columns, { compact: columns <= 60, state: "typed" });
      expect(footer).toMatch(/Enter answers/u);
      expect(footer.length).toBeLessThanOrEqual(columns);
      card.stdin.write("\u007f");
      await sleep(SETTLE);
      expect(card.onKeyState.mock.lastCall).toEqual(["ready"]);
    });
  }

  it("Ctrl-C stays on the trust card with an exit warning instead of deciding later (BUG-007)", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin, lastFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} onStrayInput={onStrayInput} />
    );
    await sleep(SETTLE);
    stdin.write("\u0003");
    await sleep(SETTLE);
    expect(onDecide).not.toHaveBeenCalled();
    expect(onStrayInput).not.toHaveBeenCalled();
    expect(flatten(lastFrame() ?? "")).toContain("press Ctrl-C again to exit");
  });
});

// Reproduced on the real binary: "stop, run the tests first" once fired SEVEN decisions and settled on trusted.
describe("TrustPrompt · a typed sentence never decides", () => {
  const SENTENCES = ["ok do this instead", "stop, run the tests first", "1 more thing, run the tests", "yes but only here"];
  const REFLEX = ["", "\t", UP, DOWN, " "];

  it.each(SENTENCES)("%j, with a reflex key and Enter behind it, is kept for the message whole", async (sentence) => {
    for (const reflex of REFLEX) {
      for (const opensOn of ["trusted", "reduced"] as const) {
        const onDecide = vi.fn();
        let message = "";
        const { stdin, lastFrame, unmount } = render(
          <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} opensOn={opensOn} onStrayInput={(text) => { message += text; }} />
        );
        await takesKeys();
        await type(stdin, sentence);
        stdin.write(reflex);
        await sleep(SETTLE);
        stdin.write("\r");
        await sleep(SETTLE);
        expect(onDecide, JSON.stringify(reflex)).not.toHaveBeenCalled();
        expect(message.trimEnd()).toBe(sentence);
        expect(flatten(lastFrame() ?? "")).toContain(TRUST_TEXT_KEPT);
        unmount();
      }
    }
  }, 60_000);

  it("typed while the card comes it stays in the message, and decides nothing", async () => {
    const onDecide = vi.fn();
    let message = "";
    const { stdin } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} opensOn="trusted" onStrayInput={(text) => { message += text; }} />
    );
    for (const ch of "run step 1\r") {
      stdin.write(ch);
      await sleep(70);
    }
    await alone();
    expect(onDecide).not.toHaveBeenCalled();
    expect(message).toBe("run step 1");
  });

  it("sentence + Esc decides nothing, and keeps the text", async () => {
    const onDecide = vi.fn();
    let message = "";
    const { stdin } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} onStrayInput={(text) => { message += text; }} />
    );
    await takesKeys();
    await type(stdin, "hold on");
    stdin.write(ESC);
    await sleep(SETTLE);
    expect(onDecide.mock.calls).toEqual([[{ kind: "later" }]]);
    expect(message).toBe("hold on");
  });
});

describe("TrustPrompt · where the card opens (lead rulings 270 and 307)", () => {
  const verified = (decision?: "trusted" | "reduced") => ({ chainOk: true, ...(decision !== undefined ? { decision } : {}) });

  it("trustCardOpensOn: 'run reduced' for /trust over a saved `reduced` and for every launch card", () => {
    expect(trustCardOpensOn({ card: "command", saved: "reduced", now: verified("reduced") })).toBe("reduced");
    // ruling 270 keys /trust on the saved `reduced` even while this session is trusted over it
    expect(trustCardOpensOn({ card: "command", saved: "reduced", now: verified("trusted") })).toBe("reduced");
    // the launch card opens only on a directory with no verified decision, which is reduced
    expect(trustCardOpensOn({ card: "launch" })).toBe("reduced");
  });

  it("trustCardOpensOn: 'run reduced' for /trust whenever this session runs reduced, with nothing saved `reduced`", () => {
    // after "decide later", or a session-only "run reduced": this session's decision is `reduced`, nothing saved
    expect(trustCardOpensOn({ card: "command", saved: undefined, now: verified("reduced") })).toBe("reduced");
    // a session-only "run reduced" over a saved `trusted`
    expect(trustCardOpensOn({ card: "command", saved: "trusted", now: verified("reduced") })).toBe("reduced");
    // a log that fails verification, with nothing held for this session (or the log broke mid-session)
    expect(trustCardOpensOn({ card: "command", saved: undefined, now: { chainOk: false } })).toBe("reduced");
    // Expected change (undecided directories are reduced): an undecided session runs reduced, so /trust opens there too
    expect(trustCardOpensOn({ card: "command", saved: undefined, now: verified() })).toBe("reduced");
  });

  it("trustCardOpensOn: 'trust this directory' only for /trust in a trusted session with nothing saved `reduced`", () => {
    expect(trustCardOpensOn({ card: "command", saved: "trusted", now: verified("trusted") })).toBe("trusted");
    expect(trustCardOpensOn({ card: "command", saved: undefined, now: verified("trusted") })).toBe("trusted");
    // a `trusted` the log cannot verify is not trusted
    expect(trustCardOpensOn({ card: "command", saved: undefined, now: { chainOk: false, decision: "trusted" } })).toBe("reduced");
    expect(TRUST_OPTIONS[trustDefaultIndex()]).toBe("trusted");
    expect(TRUST_OPTIONS[trustDefaultIndex("reduced")]).toBe("reduced");
  });

  it("trustCommandCard: the /trust card's `now` line and its opening, from the SAVED decision and this session's", () => {
    const savedReduced = { decision: "reduced", posture: "reduced", chainOk: true, decidedAt: "2026-10-24T00:00:00.000Z" } as const;
    expect(trustCommandCard(savedReduced, "reduced")).toStrictEqual({
      current: "reduced (saved 2026-10-24T00:00:00.000Z)",
      opensOn: "reduced",
      saved: "reduced"
    });
    // this session trusted over a saved `reduced`: the card says so, and still opens on "run reduced"
    const sessionTrusted = { decision: "trusted", posture: "full", chainOk: true, decidedAt: "2026-10-24T01:00:00.000Z", inHand: true } as const;
    expect(trustCommandCard(sessionTrusted, "reduced")).toStrictEqual({
      current: "trusted for this session (not saved; the next launch uses the saved choice, reduced)",
      opensOn: "reduced",
      saved: "reduced"
    });
    // nothing saved, this session reduced after Esc: it opens on "run reduced" too
    const sessionReduced = { decision: "reduced", posture: "reduced", chainOk: true, decidedAt: "2026-10-24T01:00:00.000Z", inHand: true } as const;
    expect(trustCommandCard(sessionReduced, undefined)).toStrictEqual({
      current: "reduced for this session (not saved; the next launch asks again)",
      opensOn: "reduced",
      saved: undefined
    });
    // a log that fails verification
    expect(trustCommandCard({ posture: "reduced", chainOk: false }, undefined).opensOn).toBe("reduced");
    // Expected change (undecided directories are reduced): an undecided session opens on "run reduced" as well
    expect(trustCommandCard({ posture: "reduced", chainOk: true }, undefined).opensOn).toBe("reduced");
    const savedTrusted = { decision: "trusted", posture: "full", chainOk: true, decidedAt: "2026-10-24T00:00:00.000Z" } as const;
    expect(trustCommandCard(savedTrusted, "trusted")).toMatchObject({ opensOn: "trusted", saved: "trusted" });
  });

  // TUI-B08-b verify HIGH 2 — the card said "asked again next launch" over a saved choice, then the note after Enter
  // said the next launch uses it. The row now names the saved choice, at 80 columns as at 100.
  it("the /trust card over a saved choice: the remember row names it for the next launch, at 80 and 100 columns", async () => {
    for (const columns of [80, 100]) {
      for (const saved of ["reduced", "trusted"] as const) {
        const { lastFrame, unmount } = render(
          <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={columns} onDecide={() => {}}
            current={`${saved} (saved 2026-10-24T00:00:00.000Z)`} opensOn={trustCardOpensOn({ card: "command", saved, now: verified(saved) })} saved={saved} />
        );
        await sleep(SETTLE);
        // standard trust card — the saved choice is named once, on the "now" row; the remember row no longer repeats it.
        expect(flatten(lastFrame() ?? "")).not.toContain("asked again next launch");
        expect((lastFrame() ?? "").split("\n").some((line) => line.includes(`now ${saved} (saved 2026-10-24T00:00:00.000Z)`))).toBe(true);
        unmount();
      }
      // control: nothing saved (the launch card, or /trust with nothing saved) — the next launch does ask again
      const { lastFrame, unmount } = render(
        <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={columns} onDecide={() => {}} />
      );
      await sleep(SETTLE);
      expect(flatten(lastFrame() ?? "")).toContain("space remember");
      unmount();
    }
  });

  it("opened on 'run reduced', the highlight and its gloss are on that option, and ONE Enter keeps reduced for this session", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} opensOn="reduced"
        current="reduced (saved 2026-10-24T00:00:00.000Z)" />
    );
    await takesKeys();
    expect(flatten(lastFrame() ?? "")).toContain("run reduced: its AGENTS.md stays out, commands and pages ask first");
    stdin.write("\r");
    await sleep(SETTLE);
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide).toHaveBeenCalledWith(REDUCED_SESSION);
  });

  it("behind a screen that took keys: an early Enter, Esc, or up then Enter, chooses nothing and says so; a later Enter takes the option it opened on", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} opensOn="reduced" keysWereTaken />
    );
    await sleep(5);
    for (const key of ["\r", "\u001b", UP, "\r"]) {
      stdin.write(key);
      await sleep(60);
    }
    expect(onDecide).not.toHaveBeenCalled();
    expect(flatten(lastFrame() ?? "")).toContain(TRUST_TOO_EARLY);
    await sleep(CONSENT_SHORTCUT_ARM_MS + TYPING_PAUSE_MS + SETTLE);
    stdin.write("\r");
    await alone();
    expect(onDecide).not.toHaveBeenCalled(); // the arrow before it was not used either, and the card says so
    stdin.write("\r");
    await alone();
    expect(onDecide.mock.calls).toEqual([[REDUCED_SESSION]]);
  });

  it.each([["Enter", "\r"], ["Esc", "\u001b"], ["Space", " "]])("behind a screen that took keys: %s that waited while the program was busy is an early key too", async (_name, key) => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} keysWereTaken />
    );
    await sleep(5);
    // The key is read right after a hold longer than the reaction time: the timer is due by then, but runs first.
    const heldUntil = Date.now() + CONSENT_SHORTCUT_ARM_MS * 2;
    const read = new Promise<void>((resolve) => setTimeout(() => queueMicrotask(() => { stdin.write(key); resolve(); }), CONSENT_SHORTCUT_ARM_MS));
    while (Date.now() < heldUntil);
    await read;
    await sleep(SETTLE);
    expect(onDecide).not.toHaveBeenCalled();
    expect(flatten(lastFrame() ?? "")).not.toContain("[x] remember");
  });

  it("a reflexive double Enter on a card opened on 'run reduced' decides reduced, once", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} opensOn="reduced" />
    );
    await takesKeys();
    stdin.write("\r");
    await sleep(5);
    stdin.write("\r");
    await sleep(SETTLE);
    expect(onDecide.mock.calls).toEqual([[REDUCED_SESSION]]);
  });

  it("the default card still opens on 'trust this directory' (control)", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} opensOn="trusted" />
    );
    await promptTakesEnter();
    expect(flatten(lastFrame() ?? "")).toContain("trust this directory: its AGENTS.md and saved approvals apply");
    stdin.write("\r");
    await sleep(SETTLE);
    expect(onDecide).toHaveBeenCalledWith(TRUSTED_SESSION);
  });

  it("arrow keys still move the highlight: ↑ then Enter trusts for this session; ↑ then ↓ then Enter runs reduced (control)", async () => {
    for (const [keys, expected] of [[[UP], TRUSTED_SESSION], [[UP, DOWN], REDUCED_SESSION]] as const) {
      const onDecide = vi.fn();
      const { stdin, unmount } = render(
        <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} opensOn="reduced" />
      );
      await promptTakesEnter();
      for (const bytes of keys) {
        stdin.write(bytes);
        await sleep(SETTLE);
      }
      stdin.write("\r");
      await sleep(SETTLE);
      expect(onDecide.mock.calls).toEqual([[expected]]);
      unmount();
    }
  });

  it("remember is a toggle of its own: Space and Enter save `reduced`; ↑, Space, Enter save `trusted`", async () => {
    for (const [keys, decision] of [[[" "], "reduced"], [[UP, " "], "trusted"]] as const) {
      const onDecide = vi.fn();
      const { stdin, lastFrame, unmount } = render(
        <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} opensOn="reduced" />
      );
      await takesKeys();
      for (const bytes of keys) {
        stdin.write(bytes);
        await alone();
      }
      expect(flatten(lastFrame() ?? "")).toContain("[x] remember (space)");
      expect(onDecide).not.toHaveBeenCalled();
      stdin.write("\r");
      await sleep(SETTLE);
      expect(onDecide.mock.calls).toEqual([[{ kind: "decide", decision, remember: true }]]);
      unmount();
    }
  });
});

describe("TrustPrompt short card (polish #4)", () => {
  it("stays a short card, not a 26-line threat-model wall", () => {
    const { lastFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={() => {}} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toMatch(/Why this matters/i);
    expect(frame).not.toMatch(/These stay in force either way/i);
    // TUI-B08 — no taller than the card it replaced (15 rows at 100 columns, borders included).
    const lines = frame.split("\n").filter((line) => line.trim().length > 0);
    expect(lines.length).toBeLessThanOrEqual(15);
  });
});
