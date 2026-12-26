import { CONSENT_SHORTCUT_ARM_MS, QUESTION_NEW_MS } from "../consent-gesture.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import {
  TRUST_ENTER_SENDS, TRUST_ENTER_TAKES, TRUST_KEY_HELD, TRUST_MEANS, TRUST_TEXT_KEPT, TRUST_TOO_EARLY, TrustPrompt, trustCardOpensOn, trustCommandCard, type TrustPromptChoice, type TrustPromptProps
} from "./TrustPrompt.js";
import { buildTrustCeremony } from "../../directory-trust.js";
import type { DirectoryTrustInventory } from "../../directory-trust-inventory.js";
import { noAnswerBefore, promptTakesEnter } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import { KEY_ALONE_MS, TYPING_PAUSE_MS } from "../typing-pause.js";

// Most of the time of a test here is a hand's pauses, up to five seconds of them.
vi.setConfig({ testTimeout: 15_000 });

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
/** An Enter behind a word or a number that moved the mark is a new one after this. */
const newEnter = (): Promise<void> => sleep(1_100);

beforeEach(noAnswerBefore);
afterEach(() => void vi.useRealTimers());

/** Type a sentence one character at a time, the way a terminal delivers it. */
async function type(stdin: { write: (s: string) => void }, sentence: string): Promise<void> {
  for (const ch of sentence) {
    if (ch === "\r") await sleep(80); // as fast as a hand, not as fast as a paste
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

describe("TrustPrompt render", () => {
  const rowsOf = (props: Partial<Parameters<typeof TrustPrompt>[0]>): readonly string[] =>
    (render(<TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={() => {}} reach="held" keepsAnswer {...props} />).lastFrame() ?? "")
      .split("\n").map((line) => line.trimEnd());
  const AGENTS = { kind: "instructions" as const, label: "instruction files", items: ["AGENTS.md"] };
  const inventoryOf = (...groups: DirectoryTrustInventory["groups"]): DirectoryTrustInventory =>
    ({ directory: "/work/standalone", groups, total: groups.reduce((sum, { items }) => sum + items.length, 0) });

  it("asks in plain words, says what a yes allows, and has two answers and one hint", () => {
    expect(rowsOf({})).toEqual([
      "",
      "  Do you trust the folder standalone?",
      "  /work/standalone",
      "  It can then run this project's own tests and scripts without asking.",
      "  They can change files here, read your other files and use the internet.",
      "",
      "  ❯ Yes",
      "    Not now, allow nothing more",
      "",
      "  Enter chooses · Esc back",
    ]);
    for (const columns of [40, 60, 80, 200]) {
      const rows = rowsOf({ columns });
      for (const row of rows) expect(row.length, `${columns}: ${row}`).toBeLessThanOrEqual(columns);
      expect(rows.join(" ")).toContain("❯ Yes");
      expect(rows.join(" ")).toContain("Not now, allow nothing more");
      expect(rows.join("\n")).not.toMatch(/reduced|receipt|posture|remember|\bp\b|space|AGENTS|▲|⚠|[│╭╰]/iu);
    }
  });

  it("says what is true on this computer: held in the folder, asked about each time, or neither", () => {
    for (const reach of ["held", "asks", "free"] as const) {
      const text = rowsOf({ reach }).join(" ").replace(/\s+/gu, " ");
      expect(text).toContain(TRUST_MEANS[reach].join(" "));
    }
    expect(TRUST_MEANS.asks.join(" ")).not.toMatch(/without asking/u);
    expect(TRUST_MEANS.free.join(" ")).toContain("all your files");
  });

  it("a yes does not count before that is known, a no does", async () => {
    for (const [key, calls] of [["1", 0], ["2", 1]] as const) {
      const onDecide = vi.fn();
      const { stdin, unmount } = render(<TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} reach="unread" />);
      await takesKeys();
      stdin.write(key);
      await alone();
      stdin.write("\r");
      await alone();
      expect(onDecide).toHaveBeenCalledTimes(calls);
      unmount();
    }
  });

  it("warns when the trusted folder is larger than the one that was opened", () => {
    expect(rowsOf({ ceremony: CEREMONY_ESCALATED }).join(" ")).toMatch(/repository extends above/iu);
    expect(rowsOf({}).join(" ")).not.toContain("▲");
  });

  it("says in one line what the folder brings, and shows it all behind a line of its own", async () => {
    const line = (...groups: DirectoryTrustInventory["groups"]): string | undefined => /It has[^❯]*\./u.exec(flatten(rowsOf({ inventory: inventoryOf(...groups) }).join("\n")))?.[0];
    expect(line(AGENTS)).toBe("It has its own instructions for agents (AGENTS.md).");
    expect(line({ ...AGENTS, items: ["AGENTS.md", "CLAUDE.md"] }, { kind: "skills", label: "skills", items: ["a", "b"] }, { kind: "hooks", label: "hooks", items: ["x"] }))
      .toBe("It has its own instructions for agents (AGENTS.md and 1 more) and 2 skills.");
    expect(line({ ...AGENTS, items: [] })).toBeUndefined();
    expect(rowsOf({ inventory: inventoryOf({ ...AGENTS, items: [] }) }).join(" ")).not.toContain("Show what");

    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(<TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} opensOn="trusted" inventory={inventoryOf(AGENTS)} />);
    await takesKeys();
    for (const shows of ["❯ Not now", "❯ Show what the folder brings"]) {
      stdin.write(DOWN);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(shows));
    }
    await sleep(SETTLE);
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("instruction files (1): AGENTS.md"));
    expect(lastFrame() ?? "").toContain("❯ Hide what the folder brings");
    expect(onDecide).not.toHaveBeenCalled();
    await alone();
    for (const shows of ["❯ Not now", "❯ Yes"]) {
      stdin.write(UP);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(shows));
    }
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([[TRUSTED_SESSION]]));
  });

  it("names what starts by itself in a row of its own, once, also in a small window, where a yes needs that row", () => {
    const hooks = { kind: "hooks" as const, label: "hooks", items: [".omega/hooks.json PreToolUse (1)", ".omega/hooks.json Stop (2)"] };
    const planned = { kind: "tools" as const, label: "agents, commands and tools", items: ["scheduled tasks (.omega/scheduled-tasks.json)"] };
    const inventory = inventoryOf(AGENTS, hooks, planned);
    const said = "This project starts 3 programs of its own (.omega/hooks.json). It has planned work that starts by itself.";
    const text = flatten(rowsOf({ inventory }).join(" "));
    expect(text).toContain(`${said} It has its own instructions for agents (AGENTS.md).`);
    expect(text).not.toContain("tools of its own");
    expect(rowsOf({ inventory: inventoryOf({ ...hooks, items: [".omega/hooks.json (unreadable)"] }) }).join(" ")).toContain("Omega cannot read this project's .omega/hooks.json.");
    expect(rowsOf({ inventory, columns: 60, rows: 14 }).join(" ")).toContain("This project starts 3 programs of its own");
    const models = { kind: "models" as const, label: "models and providers", items: [".omega/models.json (invalid)"] };
    expect(rowsOf({ inventory: { ...inventory, groups: [models], total: 1 } }).join(" ")).toContain("It has a models file of its own.");
    expect(rowsOf({ folder: "late" }).join(" ")).toContain("Omega could not read what this folder brings.");
  });

  it("while the folder is read, nothing is marked and no key says yes; an arrow marks a line", async () => {
    const onDecide = vi.fn();
    const props = { theme: defaultTuiTheme, ceremony: CEREMONY_PLAIN, columns: 100, onDecide, reach: "held" as const, keepsAnswer: true };
    const view = render(<TrustPrompt {...props} opensOn="reduced" folder="reading" />);
    await takesKeys();
    expect(view.lastFrame() ?? "").not.toContain("❯");
    view.stdin.write("\r");
    await alone();
    expect(flatten(view.lastFrame() ?? "")).toContain(TRUST_TOO_EARLY);
    view.stdin.write("1");
    await alone();
    expect(onDecide).not.toHaveBeenCalled();
    view.unmount();
    const other = render(<TrustPrompt {...props} opensOn="reduced" folder="reading" />);
    await takesKeys();
    expect(other.lastFrame() ?? "").not.toContain("❯");
    other.rerender(<TrustPrompt {...props} opensOn="trusted" folder="read" />);
    await vi.waitFor(() => expect(other.lastFrame() ?? "").toContain("❯ Yes"));
    other.stdin.write("\r"); // the mark has only just come
    await alone();
    expect(onDecide).not.toHaveBeenCalled();
    await promptTakesEnter();
    other.stdin.write("\r");
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([[{ kind: "decide", decision: "trusted", remember: true }]]));
  });

  it("takes other answers and one line more, and gives back which one it was", async () => {
    const answers = [
      { words: "Yes, but keep asking me", decision: "trusted" as const, id: "asks" },
      { words: "Yes, as the folder wants", decision: "trusted" as const, id: "folder" },
      { words: "Not now", decision: "reduced" as const, id: "no" },
    ];
    const loosens = "This folder also switches Omega's questions off.";
    const rows = rowsOf({ answers, loosens });
    expect(rows).toContain(`  ${loosens}`);
    expect(rows).toContain("  ❯ Yes, but keep asking me");
    for (const [keys, id, decision] of [["1", "asks", "trusted"], ["2", "folder", "trusted"], ["3", "no", "reduced"], ["yes\r", "asks", "trusted"], ["no\r", "no", "reduced"]] as const) {
      noAnswerBefore();
      const onDecide = vi.fn();
      const { stdin, unmount } = render(<TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} answers={answers} loosens={loosens} />);
      await takesKeys();
      await type(stdin, keys);
      await alone();
      if (keys !== "no\r") {
        expect(onDecide).not.toHaveBeenCalled();
        await newEnter();
        stdin.write("\r");
        await alone();
      }
      expect(onDecide.mock.calls).toEqual([[{ kind: "decide", decision, remember: false, id }]]);
      unmount();
    }
  }, 30_000);

  it("where something came into a trusted folder later, yes in words means the answer that leaves it out, and a number the one it stands for", async () => {
    const answers = [
      { words: "Yes, use it", decision: "trusted" as const },
      { words: "Yes, but leave out what is new", decision: "trusted" as const, id: "leave-out" },
      { words: "No, do not trust this folder", decision: "reduced" as const },
    ];
    for (const [keys, marked, answer] of [
      ["yes\r", "❯ Yes, but leave out", { decision: "trusted", id: "leave-out" }],
      ["1", "❯ Yes, use it", { decision: "trusted" }],
      ["3", "❯ No, do not trust", { decision: "reduced" }],
    ] as const) {
      noAnswerBefore();
      const onDecide = vi.fn();
      const { stdin, lastFrame, unmount } = render(<TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} rows={40} onDecide={onDecide} answers={answers} marks="leave-out" leftOut="New in this project: a hook." current="Now: yes." />);
      await promptTakesEnter();
      expect(lastFrame() ?? "").toContain("❯ Yes, but leave out");
      await type(stdin, keys);
      await alone();
      expect(onDecide).not.toHaveBeenCalled();
      expect(lastFrame() ?? "").toContain(marked);
      await newEnter();
      stdin.write("\r");
      await alone();
      expect(onDecide.mock.calls).toEqual([[{ kind: "decide", remember: false, ...answer }]]);
      unmount();
    }
  }, 30_000);

  it("/trust says what holds now, and says it when an answer is not kept", () => {
    expect(rowsOf({ current: "Now: yes." })).toContain("  Now: yes.");
    expect(rowsOf({}).join(" ")).not.toMatch(/kept|counts for/u);
    expect(rowsOf({ keepsAnswer: false }).join(" ")).toContain("This answer counts for this chat only.");
    expect(rowsOf({ keepsAnswer: false, notKept: "Your home folder is more than one project, so this counts for this chat only." }).join(" ")).toContain("this counts for this chat only.");
  });

  it.each([true, false])("Space keeps an answer that is not kept by itself, unless none is kept there: %s", async (neverKept) => {
    const onDecide = vi.fn();
    const notKept = "Your home folder is more than one project, so this counts for this chat only.";
    const { stdin, lastFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} notKept={notKept} neverKept={neverKept} />
    );
    await takesKeys();
    stdin.write(" ");
    await alone();
    expect(flatten(lastFrame() ?? "")).toContain(neverKept ? notKept : "This answer is kept for the next time.");
    stdin.write(UP); // Space takes the mark away
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([[{ kind: "decide", decision: "trusted", remember: !neverKept }]]));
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
    let message = "";
    const view = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={columns} {...(rows !== undefined ? { rows } : {})} opensOn={opensOn}
        onDecide={onDecide} onStrayInput={(text) => { message += text; }} onStrayErase={() => { message = message.slice(0, -1); }} />
    );
    await takesKeys();
    return { ...view, onDecide, message: () => message, frame: () => flatten(view.lastFrame() ?? "") };
  };

  it.each([
    ["1", TRUSTED_SESSION], ["2", REDUCED_SESSION],
    ["y\r", TRUSTED_SESSION], ["yes\r", TRUSTED_SESSION], ["Yes\r", TRUSTED_SESSION]
  ])("%j only moves the mark, whichever row the card opened on, and a new Enter takes it", async (keys, expected) => {
    for (const opensOn of ["trusted", "reduced"] as const) {
      noAnswerBefore();
      const card = await open(opensOn);
      await type(card.stdin, keys);
      await sleep(100);
      if (keys.endsWith("\r")) card.stdin.write("\r"); // pressed twice, as many do
      await alone();
      expect(card.onDecide).not.toHaveBeenCalled();
      expect(card.frame()).toContain(expected === TRUSTED_SESSION ? "❯ Yes" : "❯ Not now");
      expect(card.frame()).toContain(TRUST_ENTER_TAKES);
      await newEnter();
      card.stdin.write("\r");
      await alone();
      expect(card.onDecide.mock.calls).toEqual([[expected]]);
      expect(card.message()).toBe("");
      card.unmount();
    }
  }, 20_000);

  it.each([
    ["1\r", TRUSTED_SESSION], ["2\r", REDUCED_SESSION], ["n\r", REDUCED_SESSION], ["no\r", REDUCED_SESSION]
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
    expect(card.frame()).toContain("This answer is kept for the next time.");
    expect(card.onDecide).not.toHaveBeenCalled();
    card.stdin.write("1");
    await alone();
    card.stdin.write("\r");
    await alone();
    expect(card.onDecide.mock.calls).toEqual([[{ kind: "decide", decision: "trusted", remember: true }]]);
  });

  it("p shows the preview and hides it, and a word that begins with it is a word", async () => {
    const card = await open();
    card.stdin.write("p");
    await alone();
    expect(card.frame()).toContain("nothing: no instruction files");
    let said = "";
    for (const text of ["p value is wrong", "please run the tests", "pp value"]) {
      await type(card.stdin, text);
      said += text;
      await vi.waitFor(() => expect(card.frame()).toContain(`› ${said}▍`));
      card.stdin.write("\r");
      await vi.waitFor(() => expect(card.frame()).toContain(TRUST_TEXT_KEPT));
      await alone();
    }
    expect(card.message()).toBe(said);
    expect(card.onDecide).not.toHaveBeenCalled();
    expect(card.frame()).not.toContain("is kept for the next time");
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
      expect(card.frame()).not.toContain("is kept for the next time");
      card.stdin.write("\u0015"); // while words stand, every key is for them
      await sleep(SETTLE);
      card.stdin.write("2");
      await alone();
      card.stdin.write("\r");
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
    it(`with text on it at ${columns}x${rows}, the card says what Enter does`, async () => {
      const card = await open("reduced", columns, rows);
      card.stdin.write("t");
      await sleep(SETTLE);
      expect(card.frame()).toContain("› t▍");
      expect(card.frame()).toMatch(/Enter sends (?:it|your message) · Esc back/u);
      expect((card.lastFrame() ?? "").split("\n").every((line) => line.length <= columns)).toBe(true);
      card.stdin.write("\u007f");
      await sleep(SETTLE);
      for (const says of ["Choose with Up or Down, then Enter.", "Esc back"]) expect(card.frame()).toContain(says);
      expect(card.frame()).not.toContain("Enter chooses");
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
    expect(flatten(lastFrame() ?? "")).toContain("Ctrl+C again leaves");
  });
});

/** The question over a chat, whose message line gets the words and which sends them. */
describe("TrustPrompt · a message typed at the question", () => {
  const WROTE = { kind: "later", wrote: true };
  const over = (opensOn: "trusted" | "reduced", keysWereTaken = false, waiting?: string, more: Partial<TrustPromptProps> = {}) => {
    noAnswerBefore();
    const box = { text: "" };
    const onDecide = vi.fn(), onSent = vi.fn();
    const view = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} opensOn={opensOn} keysWereTaken={keysWereTaken} onDecide={onDecide}
        onStrayInput={(text) => { box.text += text; }} onStrayErase={() => { box.text = box.text.slice(0, -1); }} draft={() => box.text} onSent={onSent} waiting={waiting} {...more} />
    );
    return { ...view, box, onDecide, onSent, frame: () => flatten(view.lastFrame() ?? "") };
  };

  it.each([
    "fix the login page", "1. fix the login page", "1) fix it", "2 files are missing", "修复这个错误", "1、修复", "बग ठीक करो", "/help", "yes but only the tests", "?!", "continue", "go on", "run it", "ok do it", "yes please", "on", "sure",
  ])("goes out with its Enter and says nothing about the folder: %s", async (message) => {
    for (const opensOn of ["trusted", "reduced"] as const) {
      const card = over(opensOn);
      await takesKeys();
      await type(card.stdin, message);
      await vi.waitFor(() => expect(card.frame()).toContain("Enter sends your message · Esc back"));
      await type(card.stdin, "\r");
      await alone();
      expect(card.onDecide.mock.calls).toEqual([[WROTE]]);
      expect(card.onSent).toHaveBeenCalledTimes(1);
      expect(card.box.text).toBe(message);
      card.unmount();
    }
  }, 20_000);

  // The number moves the mark first, and then the rest of the sentence comes.
  it.each([["1", ". fix the login page"], ["2", ") fix the login page"], ["1", " fix the login page"], ["1 ", "fix the login page"]] as const)("the same when somebody rests behind the number: %j and %j", async (first, rest) => {
    const card = over("reduced");
    await takesKeys();
    for (const key of first) {
      card.stdin.write(key);
      await alone();
    }
    await alone();
    expect(card.onDecide).not.toHaveBeenCalled();
    await type(card.stdin, rest);
    await vi.waitFor(() => expect(card.frame()).toContain(`› ${first}${rest}▍`));
    await type(card.stdin, "\r");
    await alone();
    expect(card.onDecide.mock.calls).toEqual([[WROTE]]);
    expect(card.box.text).toBe(first + rest);
  });

  it.each(["1. fix the login page", "1", "yes"])("pasted, it waits for its Enter: %s", async (message) => {
    const card = over("trusted");
    await takesKeys();
    for (const chunk of [`${ESC}[200~`, message, `${ESC}[201~`]) card.stdin.write(chunk);
    await alone();
    expect(card.onDecide).not.toHaveBeenCalled();
    await type(card.stdin, "\r");
    await alone();
    expect(card.onDecide.mock.calls).toEqual([[WROTE]]);
    expect(card.box.text).toBe(message);
  });

  it.each(["1", "1\r", "yes", "\r", "\r\r"])("%j in the first second behind a box that took keys decides nothing", async (keys) => {
    const card = over("trusted", true);
    await sleep(700);
    await type(card.stdin, keys);
    await sleep(300);
    expect(card.onDecide).not.toHaveBeenCalled();
    await alone();
    await newEnter();
    expect(card.onDecide).not.toHaveBeenCalled();
  });

  it("a yes in words waits like every other key that says yes", async () => {
    const card = over("trusted", true);
    await sleep(300);
    await type(card.stdin, "yes\r");
    await sleep(100);
    expect(card.frame()).toContain(TRUST_TOO_EARLY);
    expect(card.box.text).toBe("yes");
    await sleep(1_300);
    card.stdin.write("\r");
    await alone();
    expect(card.onDecide).not.toHaveBeenCalled();
    expect(card.frame()).toContain("❯ Yes");
    expect(card.box.text).toBe("");
    await newEnter();
    card.stdin.write("\r");
    await alone();
    expect(card.onDecide.mock.calls).toEqual([[{ kind: "decide", decision: "trusted", remember: false }]]);
  });

  it.each(["fix it", "1. fix it"])("words and Enter in that second go out at once: %s", async (words) => {
    const card = over("trusted", true);
    await sleep(300);
    await type(card.stdin, `${words}\r`);
    await sleep(300);
    expect(card.onDecide.mock.calls).toEqual([[WROTE]]);
    expect(card.box.text).toBe(words);
  });

  it("words that stood in the box before the question go out with the Enter, however often it is pressed, and give no yes", async () => {
    const card = over("trusted", true);
    card.box.text = "fix it";
    for (const gap of [300, 500, 900, 1_100]) {
      await sleep(gap);
      card.stdin.write("\r");
    }
    await alone();
    expect(card.onDecide.mock.calls).toEqual([[WROTE]]);
    expect(card.box.text).toBe("fix it");
  });

  it.each([["1", 200, "trusted"], ["2", 200, "reduced"], ["1", 500, "trusted"], ["2", 650, "reduced"]] as const)("a hand that knows the question: %s and Enter %i ms later", async (key, rest, decision) => {
    const card = over(decision === "trusted" ? "reduced" : "trusted");
    await sleep(1_500);
    card.stdin.write(key);
    await sleep(rest);
    card.stdin.write("\r");
    await alone();
    expect(card.onDecide.mock.calls).toEqual([[{ kind: "decide", decision, remember: false }]]);
  });

  it("a number and its Enter count however fast they come, and more lines behind them are a message", async () => {
    const card = over("reduced");
    await sleep(1_500);
    card.stdin.write("1\r");
    await alone();
    expect(card.onDecide.mock.calls).toEqual([[{ kind: "decide", decision: "trusted", remember: false }]]);
    card.unmount();
    const lines = over("reduced");
    await sleep(1_500);
    lines.stdin.write("1\r2\r");
    await alone();
    expect(lines.onDecide).not.toHaveBeenCalled();
    expect(lines.box.text.replace(/\s/gu, " ").trim()).toBe("1 2");
  });

  it.each([["1", "1"], ["Up", UP], ["Space", " "], ["Backspace", "\u007f"], ["a number that is not there", "7"]])("behind %s that came too early nothing is marked, and no Enter answers until a key does", async (_name, key) => {
    const card = over("trusted", true);
    await sleep(700);
    card.stdin.write(key);
    await sleep(SETTLE);
    expect(card.frame()).not.toContain("❯");
    expect(card.frame()).toMatch(/Choose with Up or Down, then Enter\. .*Esc back/u);
    for (const rest of [300, 700, 900]) {
      await sleep(rest);
      card.stdin.write("\r");
    }
    await alone();
    expect(card.onDecide).not.toHaveBeenCalled();
    card.stdin.write("1");
    await sleep(SETTLE);
    card.stdin.write("\r");
    await alone();
    expect(card.onDecide.mock.calls).toEqual([[{ kind: "decide", decision: "trusted", remember: false }]]);
  });

  it.each([["2", "2"], ["Down", DOWN], ["Esc", ESC]])("%s counts as soon as it is pressed", async (_name, key) => {
    for (const at of [20, 500, 1_150]) {
      const card = over("trusted", true);
      await sleep(at);
      card.stdin.write(key);
      await sleep(SETTLE);
      expect(card.frame()).not.toContain("too early");
      await sleep(1_250);
      card.stdin.write("\r");
      await alone();
      expect(card.onDecide.mock.calls).toEqual([[key === ESC ? { kind: "later" } : { kind: "decide", decision: "reduced", remember: false }]]);
      card.unmount();
    }
  }, 15_000);

  it("words that were pasted change the last line at once, and no answer is marked while Enter sends them", async () => {
    const card = over("trusted");
    await takesKeys();
    expect(card.frame()).toContain("❯ Yes");
    card.stdin.write(`${ESC}[200~fix it${ESC}[201~`);
    await sleep(SETTLE);
    expect(card.frame()).toContain("Enter sends your message · Esc back");
    expect(card.frame()).not.toContain("❯");
    expect(card.frame()).not.toContain("Enter chooses");
  });

  it("Backspace takes away the words that stand there, and then the person marks an answer", async () => {
    const card = over("trusted");
    card.box.text = "no";
    await takesKeys();
    for (const left of ["n", ""]) {
      card.stdin.write("\u007f");
      await sleep(SETTLE);
      expect(card.box.text).toBe(left);
    }
    expect(card.frame()).not.toContain("❯");
    expect(card.frame()).toMatch(/Choose with Up or Down, then Enter\. .*Esc back/u);
    card.stdin.write(UP);
    await sleep(SETTLE);
    expect(card.frame()).toContain("Enter chooses");
    expect(card.frame()).toContain("❯ Yes");
  });

  it.each([["with marks", `${ESC}[200~fix the login page\rand the total\rthen run the tests${ESC}[201~`], ["without marks", "fix the login page\rand the total\rthen run the tests"]])("a message of several lines, pasted %s, keeps its lines and goes out with Enter", async (_how, pasted) => {
    const card = over("trusted");
    await takesKeys();
    card.stdin.write(pasted);
    await sleep(SETTLE);
    expect(card.box.text).toBe("fix the login page\nand the total\nthen run the tests");
    expect(card.onDecide).not.toHaveBeenCalled();
    await alone();
    card.stdin.write("\r");
    await alone();
    expect(card.onDecide.mock.calls).toEqual([[WROTE]]);
  });

  it("Backspace that is held down over a slow line comes in one piece, and takes as many signs", async () => {
    const card = over("trusted");
    card.box.text = "fix it now";
    await takesKeys();
    card.stdin.write("\u007f".repeat(4));
    await sleep(SETTLE);
    expect(card.box.text).toBe("fix it");
  });

  it.each([
    ["ok", ""], ["once", ""], ["trust", ""], ["是", ""], ["yes", UP], ["yes", DOWN], ["y", DOWN], ["yes", "\t"], ["yes", `${ESC}[D`], ["no", UP]
  ])("%s and then %j is a message: the card says that Enter sends it, and it goes out", async (words, key) => {
    const { stdin, frame, box, onDecide } = over("trusted");
    await takesKeys();
    await type(stdin, words);
    if (key !== "") { stdin.write(key); await alone(); }
    await vi.waitFor(() => expect(frame()).toContain(TRUST_ENTER_SENDS));
    expect(frame()).not.toMatch(/❯ (?:Yes|Not now)|Enter marks Yes/u);
    stdin.write("\r");
    await alone();
    expect([onDecide.mock.calls, box.text]).toEqual([[[WROTE]], words]);
  });

  it("exit leaves at a start, and closes the question of /trust", async () => {
    for (const [current, word] of [[undefined, "exit"], [undefined, "/exit"], [undefined, "quit"], ["Now: yes.", "exit"]] as const) {
      const onLeave = vi.fn();
      const { stdin, unmount, onDecide } = over("trusted", false, undefined, { onLeave, ...(current === undefined ? {} : { current }) });
      await takesKeys();
      await type(stdin, `${word}\r`);
      await alone();
      expect([word, onLeave.mock.calls.length, onDecide.mock.calls]).toEqual([word, current === undefined ? 1 : 0, current === undefined ? [] : [[{ kind: "later" }]]]);
      unmount();
    }
  }, 15_000);

  it("the number behind the answers marks the line that shows what the folder brings, and answers nothing", async () => {
    noAnswerBefore();
    const onDecide = vi.fn();
    const inventory: DirectoryTrustInventory = { directory: "/work/standalone", total: 1, groups: [{ kind: "instructions", label: "instruction files", items: ["AGENTS.md"] }] };
    const { stdin, lastFrame } = render(<TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} rows={40} inventory={inventory} onDecide={onDecide} />);
    await takesKeys();
    stdin.write("3");
    await alone();
    expect(lastFrame() ?? "").toContain("❯ Show what the folder brings");
    stdin.write("\r");
    await alone();
    expect(lastFrame() ?? "").toContain("❯ Hide what the folder brings");
    expect(onDecide).not.toHaveBeenCalled();
  });

  it.each(["typed", "pasted"])("words that were %s take the mark from that line too, and Enter sends them", async (how) => {
    noAnswerBefore();
    const box = { text: "" };
    const onDecide = vi.fn(), onSent = vi.fn();
    const inventory: DirectoryTrustInventory = { directory: "/work/standalone", total: 1, groups: [{ kind: "instructions", label: "instruction files", items: ["AGENTS.md"] }] };
    const { stdin, lastFrame } = render(<TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} rows={40} inventory={inventory} onDecide={onDecide}
      onStrayInput={(text) => { box.text += text; }} draft={() => box.text} onSent={onSent} />);
    await takesKeys();
    stdin.write("3");
    await alone();
    expect(lastFrame() ?? "").toContain("❯ Show what the folder brings");
    if (how === "typed") await type(stdin, "fix it");
    else stdin.write(`${ESC}[200~fix it${ESC}[201~`);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Enter sends"));
    expect(lastFrame() ?? "").not.toMatch(/❯ (?:Yes|Not now|Show|Hide)/u);
    await promptTakesEnter();
    stdin.write("\r");
    await alone();
    expect([onSent.mock.calls.length, box.text, lastFrame()?.includes("Show what the folder brings")]).toEqual([1, "fix it", true]);
  });

  it("a long message without blanks that waits shows its beginning", () => {
    const words = "请帮我看看这个项目里的登录页面为什么一直在转圈并且修好它".repeat(3);
    const rows = (render(<TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={60} onDecide={() => undefined} onSent={() => undefined} draft={() => ""} waiting={words} />).lastFrame() ?? "").split("\n");
    expect(rows.find((row) => row.includes("Your message:"))).toMatch(/Your message: 请帮我看看这个项目.+…$/u);
  });

  // "is this 1" is a message: the person reads it once more, and presses Enter.
  it.each([["1", 90], ["1", 1_100], ["2", 1_100], [" ", 1_100], ["p", 1_100], ["12", 300]] as const)("a number or a sign behind words that stand in the box is a part of them: %j", async (end, rest) => {
    for (const [opensOn, waiting] of [["trusted", undefined], ["reduced", undefined], ["trusted", "fix the login page"]] as const) {
      const card = over(opensOn, true, waiting);
      await sleep(1_700);
      for (const chunk of [`${ESC}[200~`, "is this ", `${ESC}[201~`]) card.stdin.write(chunk);
      await sleep(rest);
      await type(card.stdin, end);
      await sleep(900);
      expect(card.frame()).not.toContain("is kept for the next time");
      card.stdin.write("\r");
      await alone();
      expect(card.onDecide.mock.calls, `${opensOn} ${waiting}`).toEqual([[WROTE]]);
      expect(card.box.text.trimEnd()).toBe(`is this ${end}`.trimEnd());
      card.unmount();
    }
  }, 40_000);

  it.each([["a space", " "], ["Backspace", "\u007f"], ["a letter", "x"]])("%s behind the arrow gives Enter back to the words", async (_name, key) => {
    const card = over("trusted");
    card.box.text = "fix it";
    await takesKeys();
    for (const pressed of [UP, key]) {
      card.stdin.write(pressed);
      await alone();
    }
    card.stdin.write("\r");
    await alone();
    expect(card.onDecide.mock.calls).toEqual([[WROTE]]);
  });

  it.each([["Up", UP], ["Down", DOWN], ["Left", `${ESC}[D`], ["Tab", "\t"], ["Shift+Tab", `${ESC}[Z`], ["Home", `${ESC}[H`], ["Ctrl+A", "\u0001"], ["Ctrl+_", "\u001f"]])("while words stand %s marks nothing, and Enter sends them", async (_name, key) => {
    const card = over("trusted");
    card.box.text = "fix it";
    await takesKeys();
    card.stdin.write(key);
    await sleep(SETTLE);
    expect(card.frame()).not.toContain("❯");
    expect(card.frame()).toContain("delete your text to answer here · Enter sends your message · Esc back");
    await alone();
    card.stdin.write("\r");
    await alone();
    expect(card.onDecide.mock.calls).toEqual([[WROTE]]);
    expect(card.box.text).toBe("fix it");
  });

  it("without the words a new mark answers, and what was marked before them is gone", async () => {
    const card = over("trusted");
    await takesKeys();
    for (const key of [UP, "x", "\u0015"]) {
      card.stdin.write(key);
      await sleep(SETTLE);
    }
    for (let enter = 0; enter < 2; enter += 1) {
      await newEnter();
      card.stdin.write("\r");
    }
    await alone();
    expect(card.onDecide).not.toHaveBeenCalled();
    expect(card.frame()).toMatch(/Choose with Up or Down, then Enter\. .*Esc back/u);
    card.stdin.write(UP);
    await sleep(SETTLE);
    card.stdin.write("\r");
    await alone();
    expect(card.onDecide.mock.calls).toEqual([[{ kind: "decide", decision: "trusted", remember: false }]]);
  });

  it("behind an Enter that came too early none answers for a second, and who presses again gets through", async () => {
    const card = over("trusted", true);
    await sleep(900);
    for (const rest of [0, 650]) {
      await sleep(rest);
      card.stdin.write("\r");
    }
    await sleep(100);
    expect(card.onDecide).not.toHaveBeenCalled();
    expect(card.frame()).toContain(TRUST_TOO_EARLY);
    await sleep(600);
    card.stdin.write("\r");
    await alone();
    expect(card.onDecide.mock.calls).toEqual([[{ kind: "decide", decision: "trusted", remember: false }]]);
  });

  it("an Enter that is held down never answers, and one that is pressed after it does", async () => {
    const card = over("trusted", true);
    for (let repeat = 0; repeat < 120; repeat += 1) {
      card.stdin.write("\r");
      await sleep(30);
    }
    expect(card.onDecide).not.toHaveBeenCalled();
    await sleep(1_100);
    card.stdin.write("\r");
    await alone();
    expect(card.onDecide.mock.calls).toEqual([[{ kind: "decide", decision: "trusted", remember: false }]]);
  }, 15_000);
});

// Reproduced on the real binary: "stop, run the tests first" once fired SEVEN decisions and settled on trusted.
describe("TrustPrompt · a typed sentence never decides", () => {
  const SENTENCES = ["ok do this instead", "stop, run the tests first", "1 more thing, run the tests", "yes but only here"];

  it.each(SENTENCES)("%j, with a reflex key and Enter behind it, is kept for the message whole", async (sentence) => {
    for (const reflex of ["", " "]) {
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

  it("an arrow behind it marks nothing: the message stays whole, and Enter is for it", async () => {
    for (const arrow of [DOWN, UP, "\t"]) {
      const onDecide = vi.fn();
      let message = "";
      const { stdin, lastFrame, unmount } = render(
        <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} opensOn="trusted" onStrayInput={(text) => { message += text; }} />
      );
      await takesKeys();
      await type(stdin, SENTENCES[0]!);
      stdin.write(arrow);
      await sleep(SETTLE);
      expect(lastFrame() ?? "").not.toContain("❯");
      expect(flatten(lastFrame() ?? "")).toContain("delete your text to answer here · Enter sends your message · Esc back");
      await promptTakesEnter();
      stdin.write("\r");
      await sleep(SETTLE);
      expect(onDecide).not.toHaveBeenCalled();
      expect(message).toBe(SENTENCES[0]);
      unmount();
    }
  }, 20_000);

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

  it("trustCardOpensOn: Yes at the start; 'Not now' for /trust over a saved `reduced`", () => {
    expect(trustCardOpensOn({ card: "command", saved: "reduced", now: verified("reduced") })).toBe("reduced");
    // ruling 270 keys /trust on the saved `reduced` even while this session is trusted over it
    expect(trustCardOpensOn({ card: "command", saved: "reduced", now: verified("trusted") })).toBe("reduced");
    expect(trustCardOpensOn({ card: "launch", isKept: true, mayMarkYes: true })).toBe("trusted");
    expect(trustCardOpensOn({ card: "launch", isKept: true, mayMarkYes: false })).toBe("reduced"); // it brings more than files to read
    expect(trustCardOpensOn({ card: "launch", isKept: false, mayMarkYes: true })).toBe("reduced"); // the home folder, or earlier answers that cannot be read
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
  });

  it("trustCommandCard: the /trust card's `now` line and its opening, from the SAVED decision and this session's", () => {
    const savedReduced = { decision: "reduced", posture: "reduced", chainOk: true, decidedAt: "2026-10-24T00:00:00.000Z" } as const;
    expect(trustCommandCard(savedReduced, "reduced")).toStrictEqual({
      current: "Now: no. Omega asks before it does more than read, unless you have allowed it.",
      opensOn: "reduced",
      saved: "reduced"
    });
    // this session trusted over a saved `reduced`: the card says so, and still opens on "run reduced"
    const sessionTrusted = { decision: "trusted", posture: "full", chainOk: true, decidedAt: "2026-10-24T01:00:00.000Z", inHand: true } as const;
    expect(trustCommandCard(sessionTrusted, "reduced")).toStrictEqual({
      current: "Now: yes, for this chat only.",
      opensOn: "reduced",
      saved: "reduced"
    });
    // nothing saved, this session reduced after Esc: it opens on "run reduced" too
    const sessionReduced = { decision: "reduced", posture: "reduced", chainOk: true, decidedAt: "2026-10-24T01:00:00.000Z", inHand: true } as const;
    expect(trustCommandCard(sessionReduced, undefined)).toStrictEqual({
      current: "Now: no, for this chat only. Omega asks before it does more than read, unless you have allowed it.",
      opensOn: "reduced",
      saved: undefined
    });
    // a log that fails verification
    expect(trustCommandCard({ posture: "reduced", chainOk: false }, undefined).opensOn).toBe("reduced");
    // Expected change (undecided directories are reduced): an undecided session opens on "run reduced" as well
    expect(trustCommandCard({ posture: "reduced", chainOk: true }, undefined).opensOn).toBe("reduced");
    const savedTrusted = { decision: "trusted", posture: "full", chainOk: true, decidedAt: "2026-10-24T00:00:00.000Z" } as const;
    expect(trustCommandCard(savedTrusted, "trusted")).toMatchObject({ current: "Now: yes.", opensOn: "trusted", saved: "trusted" });
  });

  it("opened on 'Not now', ONE Enter keeps it so for this session", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(<TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} opensOn="reduced" current="Now: no. Omega asks before it does more than read, unless you have allowed it." />);
    await takesKeys();
    expect(lastFrame() ?? "").toContain("❯ Not now, allow nothing more");
    stdin.write("\r");
    await sleep(SETTLE);
    expect(onDecide.mock.calls).toEqual([[REDUCED_SESSION]]);
  });

  it("behind a screen that took keys: an early Enter chooses nothing and says so; a later Enter takes the option it opened on", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} opensOn="reduced" keysWereTaken />
    );
    await sleep(5);
    stdin.write("\r");
    await sleep(60);
    expect(onDecide).not.toHaveBeenCalled();
    expect(flatten(lastFrame() ?? "")).toContain(TRUST_TOO_EARLY);
    await sleep(1_200 + TYPING_PAUSE_MS + SETTLE); // at a start the question takes keys after this
    stdin.write("\r");
    await alone();
    expect(onDecide.mock.calls).toEqual([[REDUCED_SESSION]]);
  });

  it.each([["Enter", "\r"], ["1", "1"], ["Space", " "]])("behind a screen that took keys: %s that waited while the program was busy is an early key too", async (_name, key) => {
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
    expect(flatten(lastFrame() ?? "")).not.toContain("is kept for the next time");
  });

  it("a reflexive double Enter on a card opened on 'Not now' decides reduced, once", async () => {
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

  it("the default card still opens on Yes (control)", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} opensOn="trusted" />
    );
    await promptTakesEnter();
    expect(lastFrame() ?? "").toContain("❯ Yes");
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

  it("remember is a toggle of its own: Space, ↓ and Enter save `reduced`; Space, ↑ and Enter save `trusted`", async () => {
    for (const [keys, decision] of [[[" ", DOWN], "reduced"], [[" ", UP], "trusted"]] as const) {
      const onDecide = vi.fn();
      const { stdin, lastFrame, unmount } = render(
        <TrustPrompt theme={defaultTuiTheme} ceremony={CEREMONY_PLAIN} columns={100} onDecide={onDecide} opensOn="reduced" />
      );
      await takesKeys();
      for (const bytes of keys) {
        stdin.write(bytes);
        await alone();
      }
      expect(flatten(lastFrame() ?? "")).toContain("This answer is kept for the next time.");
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
    expect(frame.split("\n").filter((line) => line.trim().length > 0).length).toBeLessThanOrEqual(8);
  });
});
