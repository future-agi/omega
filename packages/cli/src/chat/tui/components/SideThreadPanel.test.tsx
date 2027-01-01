import { stripVTControlCharacters } from "node:util";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isAnswered, SideThreads, type SideTurn } from "../side-thread.js";
import { sideQuestionIn } from "../slash-asks.js";
import { defaultTuiTheme, plainTuiTheme } from "../theme.js";
import { sideThreadDock } from "../use-side-thread.js";
import { SideThreadPanel, type SideThreadPanelProps } from "./SideThreadPanel.js";

afterEach(cleanup);
const settle = (ms = 25): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const ANSWERED: SideTurn = {
  id: 1,
  question: "What does DECSET 1004 enable?",
  answer: "Reports of the **focus**: one when the window gets it, one when it goes.",
};

function open(more: Partial<SideThreadPanelProps> = {}) {
  const [asked, drafts, copied]: string[][] = [[], [], []];
  const onClose = vi.fn();
  const props: SideThreadPanelProps = {
    theme: defaultTuiTheme,
    turns: [ANSWERED],
    isDocked: true,
    columns: 54,
    rows: 30,
    motion: "off",
    onAsk: (question) => void asked!.push(question),
    onDraft: (words) => void drafts!.push(words),
    onClose,
    onCopy: (answer) => {
      copied!.push(answer);
      return "Copied";
    },
    ...more,
  };
  const view = render(<SideThreadPanel {...props} />);
  const screen = (): string => stripVTControlCharacters(view.lastFrame() ?? "");
  return {
    asked: asked!,
    drafts: drafts!,
    copied: copied!,
    onClose,
    screen,
    rows: () => screen().split("\n"),
    again: (next: Partial<SideThreadPanelProps>) =>
      view.rerender(<SideThreadPanel {...props} {...next} />),
    press: async (...keys: string[]) => {
      for (const key of keys) {
        view.stdin.write(key);
        await settle();
      }
    },
  };
}

describe("the threads beside the chats", () => {
  it("stands beside the chat from 110 columns on", () => {
    expect([140, 110, 109, 80].map(sideThreadDock)).toEqual([54, 46, 0, 0]);
  });

  /** The threads, and what the model was asked; each answer is given by hand. */
  const threadsOf = () => {
    const asked: { question: string; thread: readonly unknown[] }[] = [];
    const answers: ((answer: string | Error) => Promise<void>)[] = [];
    const threads = new SideThreads(
      (question, { thread }) =>
        new Promise((resolve, reject) => {
          asked.push({ question, thread });
          answers.push(async (answer) => {
            if (answer instanceof Error) reject(answer);
            else resolve(answer);
            await settle(0);
          });
        }),
    );
    return { threads, asked, answers };
  };

  it("keeps the thread of each chat while the panel is closed, and says what came meanwhile", async () => {
    const { threads, answers } = threadsOf();
    threads.open("a");
    threads.ask("a", "What does -z do in tar?");
    expect(threads.badge("a")).toBeUndefined();
    threads.close("a");
    expect(threads.badge("a")).toBe("btw · answering…");
    await answers[0]!("It filters the archive through gzip.");
    expect(threads.badge("a")).toBe("btw · 1 unread");
    expect([threads.of("b").turns, threads.badge("b")]).toEqual([[], undefined]);
    threads.open("a");
    expect(threads.of("a")).toMatchObject({ isOpen: true, unread: 0 });
    expect(threads.of("a").turns.every(isAnswered)).toBe(true);
  });

  it("gives a follow-up only what has its answer, and follows a chat that gets its name", async () => {
    const { threads, asked, answers } = threadsOf();
    for (const question of ["one?", "two?", "three?"]) threads.ask("unnamed", question);
    await answers[0]!("1");
    await answers[1]!(new Error("no key\n for it"));
    threads.keepDraft("unnamed", "and");
    threads.rename("unnamed", "chat-7");
    expect(threads.draftOf("chat-7")).toBe("and");
    expect(threads.of("unnamed").turns).toEqual([]);
    threads.ask("chat-7", "four?");
    expect(asked.at(-1)).toEqual({
      question: "four?",
      thread: [{ question: "one?", answer: "1" }],
    });
    // What was asked under the old name is answered under the new one.
    await answers[2]!("3");
    expect(threads.of("chat-7").turns.map(({ answer, failed }) => answer ?? failed)).toEqual([
      "1",
      "no key for it",
      "3",
      undefined,
    ]);
  });

  it("is asked with /btw alone: /side stays an instruction", () => {
    expect(sideQuestionIn("/btw what is OSC 11?")).toBe("what is OSC 11?");
    expect(sideQuestionIn("/BTW two\nlines")).toBe("two\nlines");
    expect(sideQuestionIn("/btw")).toBe("");
    for (const line of ["/side always answer in French", "/side", "/btwx", "/status", "btw hello"])
      expect(sideQuestionIn(line), line).toBeUndefined();
    // Its receipt is for the chat, as in line mode.
    expect(sideQuestionIn("/btw what is it? --json")).toBeUndefined();
  });
});

describe("the panel beside the chat", () => {
  it("shows who speaks by the signs of the chat, without a name, a box or a wall", () => {
    const { screen, rows } = open();
    expect(screen()).toContain("❯ What does DECSET 1004 enable?");
    expect(screen()).toMatch(/✦ Reports of the focus/u);
    expect(screen()).not.toMatch(/\bYou\b|Ω|Side thread/u);
    expect(screen()).not.toMatch(/[┌┐└┘╭╮╰╯]/u);
    // One hairline at its left, from the first row to the last, and none at its right.
    expect(rows()).toHaveLength(30);
    for (const row of rows()) expect(row.match(/│/gu)).toEqual(["│"]);
    for (const row of rows()) expect(row.startsWith("│")).toBe(true);
    expect(rows()[1]).toMatch(/^│ btw +tools off$/u);
  });

  it("stands with its box at the height of the message box of the chat", () => {
    for (const rowsBelow of [1, 2]) {
      const { rows } = open({ rowsBelow });
      expect(rows().findIndex((row) => /❯ Ask a follow-up/u.test(row))).toBe(30 - rowsBelow - 2);
      cleanup();
    }
  });

  it("takes every letter into its own field, also the one that a question begins with", async () => {
    const { asked, copied, press, screen } = open();
    await press(..."can you say it shorter?");
    expect(screen()).toContain("❯ can you say it shorter?");
    expect(copied).toEqual([]);
    await press("\r");
    expect(asked).toEqual(["can you say it shorter?"]);
    expect(screen()).toContain("Ask a follow-up");
    await press("\r");
    expect(asked).toHaveLength(1);
  });

  it("copies the newest answer with Ctrl+Y and closes with Esc, and what was typed is kept", async () => {
    const { copied, drafts, onClose, press, screen } = open();
    await press("\u0019");
    expect(copied).toEqual([ANSWERED.answer]);
    expect(screen()).toContain("Copied");
    await press("half a thou", "\u001b");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(drafts.at(-1)).toBe("half a thou");
    cleanup();
    expect(open({ draft: "half a thou" }).screen()).toContain("❯ half a thou");
  });

  it("takes pasted lines as text: none of them sends", async () => {
    const { asked, press, screen } = open();
    await press("\u001b[200~first\rsecond\u001b[201~");
    expect(asked).toEqual([]);
    expect(screen()).toMatch(/❯ first\n│ +second/u);
    await press("\r");
    expect(asked).toEqual(["first\nsecond"]);
  });

  it("hears nothing while something in the chat has the keys", async () => {
    const { asked, drafts, onClose, press, screen } = open({ isActive: false });
    await press("y", "\r", "\u001b");
    await settle(120);
    expect([asked, drafts]).toEqual([[], []]);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen()).not.toContain("Enter asks");
  });

  it("says that it is answering, and why there is no answer", () => {
    expect(open({ turns: [{ id: 1, question: "why?" }] }).screen()).toMatch(/✦ Answering/u);
    cleanup();
    const failed = open({ turns: [{ id: 1, question: "why?", failed: "no key" }] });
    expect(failed.screen()).toContain("✦ No answer: no key");
  });

  it("reads a long answer from its question on, up and down, and stays at the end when more is asked", async () => {
    const answer = Array.from({ length: 60 }, (_, at) => `- point ${at + 1}.`).join("\n");
    const { again, press, screen } = open({ turns: [{ id: 1, question: "all of them?" }] });
    again({ turns: [{ id: 1, question: "all of them?", answer }] });
    await vi.waitFor(() => expect(screen()).toContain("point 3."));
    expect(screen()).toContain("❯ all of them?");
    expect(screen()).not.toContain("point 60.");
    await press("\u001b[6~", "\u001b[6~", "\u001b[6~", "\u001b[6~");
    expect(screen()).toContain("point 60.");
    await press("\u001b[A");
    expect(screen()).not.toContain("point 60.");
    await press("\u001b[B");
    expect(screen()).toContain("point 60.");
  });

  it("takes the place of the message box in a narrow window, only as high as it has to be", async () => {
    const { rows, screen } = open({ isDocked: false, columns: 80, rows: 15 });
    await vi.waitFor(() => expect(rows().length).toBeLessThanOrEqual(12));
    expect(screen()).not.toContain("│");
    expect(screen()).toMatch(/❯ What does DECSET 1004 enable\?\n\n +✦ Reports/u);
    expect(screen()).toContain("Enter asks · Esc closes · Ctrl+Y copies");
    const long = Array.from({ length: 60 }, (_, at) => `- point ${at + 1}.`).join("\n");
    cleanup();
    const much = open({
      isDocked: false,
      columns: 80,
      rows: 15,
      turns: [{ ...ANSWERED, answer: long }],
    });
    await settle();
    expect(much.rows().length).toBeLessThanOrEqual(15);
    expect(much.screen()).toContain("Ask a follow-up");
  });

  it.each([24, 38, 46, 60, 80, 109])("has no row wider than %i columns", async (columns) => {
    for (const isDocked of columns < 38 ? [false] : [false, true]) {
      const { rows } = open({ isDocked, columns, theme: plainTuiTheme });
      await settle();
      for (const row of rows()) expect([...row].length, row).toBeLessThanOrEqual(columns);
      cleanup();
    }
  });
});
