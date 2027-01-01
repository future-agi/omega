import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { UndoPlan } from "../../undo-plan.js";
import { QUESTION_NEW_MS, TYPING_STOPS_MS } from "../consent-gesture.js";
import { defaultTuiTheme } from "../theme.js";
import { KEY_ALONE_MS, TYPING_PAUSE_MS } from "../typing-pause.js";
import { UNDO_KEEP_FILES_LABEL, UNDO_RESTORE_FILES_LABEL, UndoQuestion } from "./UndoQuestion.js";

const PLAN: UndoPlan = {
  question: "Take back 6 files of your last message: 4 changed, 1 new, 1 deleted?",
  notes: [],
  asks: true,
  takes: true,
  anyway: undefined,
};
const SINCE: UndoPlan = {
  ...PLAN,
  notes: ["a.txt changed since and stays as it is"],
  anyway: "also a.txt (a copy is kept)",
};
/** Every file changed since the message, so there is no plain yes. */
const CHANGED: UndoPlan = {
  ...PLAN,
  question: "a.txt changed since your last message, so /undo leaves it alone. Take back anyway?",
  takes: false,
  anyway: "yes (a copy is kept)",
};
const HINT = "Enter chooses · Esc no";
/** Words in their column on the card. */
const said = (words: string): string => `    ${words}`;
const UP = "\u001b[A";
const DOWN = "\u001b[B";
/** The question has stood long enough for a yes. */
const READABLE_MS = Math.max(QUESTION_NEW_MS, TYPING_STOPS_MS) + TYPING_PAUSE_MS + 50;
/** A key counts once nothing followed it for this long. */
const ALONE_MS = KEY_ALONE_MS + 50;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function ask(plan: UndoPlan, wait = READABLE_MS) {
  const onAnswer = vi.fn();
  const typed: string[] = [];
  const screen = render(
    <UndoQuestion
      theme={defaultTuiTheme}
      plan={plan}
      onAnswer={onAnswer}
      onStrayInput={(text) => typed.push(text)}
      draft={() => typed.join("")}
    />,
  );
  await pause(wait);
  const press = async (keys: string) => {
    screen.stdin.write(keys);
    await pause(25);
  };
  /** As they read: the half rows above and below the card are empty, and the star before the title is left out. */
  const rows = () =>
    (screen.lastFrame() ?? "").split("\n").map((row) => (/^\s*(?:▄+|▀+)\s*$/u.test(row) ? "" : row.replace(/^(\s*)✦ /u, "$1  ").trimEnd()))
      .filter((row, at, all) => row !== "" || at === 0 || all[at - 1] !== "");
  return {
    onAnswer,
    typed,
    press,
    write: (keys: string) => screen.stdin.write(keys),
    rows,
    /** Every row with a mark, without it. */
    marked: () => rows().flatMap((row) => (row.startsWith("  ❯ ") ? [row.slice(4)] : [])),
    frame: () => (screen.lastFrame() ?? "").replace(/\s+/gu, " ").trim(),
  };
}

describe("the question before /undo", () => {
  it("has its choices below each other, and Yes is marked", async () => {
    const { rows } = await ask(PLAN);
    expect(rows()).toEqual(["", said(PLAN.question), "", "  ❯ Yes", said("No"), "", said(HINT), ""]);
  });

  it("is marked on No when it passes over what a newer message did", async () => {
    const plan: UndoPlan = { ...PLAN, notes: ["your last message: what mv did stays"], passesOver: true };
    const { marked, frame, press, onAnswer } = await ask(plan);
    expect(marked()).toEqual(["No"]);
    expect(frame()).toContain("your last message: what mv did stays");
    await press("\r");
    expect(onAnswer.mock.calls).toEqual([["leave"]]);
    // A typed yes is a yes.
    const typed = await ask(plan);
    await typed.press("yes");
    await typed.press("\r");
    await vi.waitFor(() => expect(typed.onAnswer.mock.calls).toEqual([["take"]]));
  });

  it("says what stays, and offers a file that changed since as a choice of its own", async () => {
    const { rows } = await ask(SINCE);
    expect(rows()).toEqual([
      "",
      said(PLAN.question),
      "",
      said("a.txt changed since and stays as it is"),
      "",
      "  ❯ Yes",
      said("No"),
      said("Yes, also a.txt (a copy is kept)"),
      "",
      said(HINT),
      "",
    ]);
  });

  it("marks No where all files changed since, and has no plain yes", async () => {
    const { rows } = await ask(CHANGED);
    expect(rows()).toEqual([
      "",
      said("a.txt changed since your last message, so /undo leaves it alone. Take"),
      said("back anyway?"),
      "",
      said("Yes (a copy is kept)"),
      "  ❯ No",
      "",
      said(HINT),
      "",
    ]);
  });

  it.each([
    ["\r", "take"],
    ["y\r", "take"],
    ["yes\r", "take"],
    ["1", "take"],
    ["\u001b", "leave"],
    ["no\r", "leave"],
    ["\u0003", "leave"],
  ])("answers %j with %s, once", async (key, answer) => {
    const { onAnswer, press, typed } = await ask(PLAN);
    await press(key);
    await pause(ALONE_MS);
    await press("\r");
    expect(onAnswer.mock.calls).toEqual([[answer]]);
    expect(typed).toEqual([]);
  });

  it.each([
    ["Down, from Yes to No", PLAN, [DOWN], "No", "leave"],
    ["Down Down, where No is the next one", PLAN, [DOWN, DOWN], "No", "leave"],
    ["Up, from the first one", PLAN, [UP], "Yes", "take"],
    ["Down, to No, also with a changed file", SINCE, [DOWN], "No", "leave"],
    ["Down Down, to it", SINCE, [DOWN, DOWN], "Yes, also a.txt (a copy is kept)", "anyway"],
    ["Down Down Down, from the last one", SINCE, [DOWN, DOWN, DOWN], "Yes, also a.txt (a copy is kept)", "anyway"],
    ["Down Down Up", SINCE, [DOWN, DOWN, UP], "No", "leave"],
    ["Up, from No to the only yes", CHANGED, [UP], "Yes (a copy is kept)", "anyway"],
    ["Down, where No is marked", CHANGED, [DOWN], "No", "leave"],
  ] as const)("marks one choice, and Enter takes it: %s", async (_how, plan, keys, text, answer) => {
    const { onAnswer, press, marked } = await ask(plan);
    for (const key of keys) await press(key);
    expect(marked()).toEqual([text]);
    expect(onAnswer).not.toHaveBeenCalled();
    await press("\r");
    expect(onAnswer.mock.calls).toEqual([[answer]]);
  });

  it("takes No for Down Down Up Enter also when nothing was drawn between the keys", async () => {
    const { onAnswer, write } = await ask(SINCE);
    for (const key of [DOWN, DOWN, UP, "\r"]) write(key);
    await pause(ALONE_MS);
    expect(onAnswer.mock.calls).toEqual([["leave"]]);
  });

  it("does not take the Enter behind an arrow that came too early, and says so", async () => {
    const { onAnswer, press, frame, marked } = await ask(PLAN, 30);
    await press(DOWN);
    expect(frame()).toContain("too early, this had only just opened");
    expect(marked()).toEqual(["Yes"]);
    await pause(READABLE_MS);
    await press("\r");
    expect(onAnswer).not.toHaveBeenCalled();
    expect(frame()).toContain("the arrow came too early and moved nothing");
    await press(DOWN);
    await press("\r");
    expect(onAnswer.mock.calls).toEqual([["leave"]]);
  });

  it("does not take the Enter that sent /undo for an answer, and says so", async () => {
    const { onAnswer, press, frame } = await ask(PLAN, 30);
    await press("\r");
    expect(onAnswer).not.toHaveBeenCalled();
    expect(frame()).toContain("too early, this had only just opened: press Enter again");
    await pause(READABLE_MS + ALONE_MS);
    await press("\r");
    await pause(ALONE_MS);
    expect(onAnswer.mock.calls).toEqual([["take"]]);
  });

  it("does not take a held Enter for an answer, however long it is held", async () => {
    const { onAnswer, press } = await ask(PLAN, QUESTION_NEW_MS - 100);
    for (let at = 0; at < 20; at += 1) await press("\r");
    expect(onAnswer).not.toHaveBeenCalled();
    await pause(1_100);
    await press("\r");
    await pause(ALONE_MS);
    expect(onAnswer.mock.calls).toEqual([["take"]]);
  });

  it.each([
    ["Yes, also a.txt (a copy is kept)", SINCE],
    ["Yes (a copy is kept)", CHANGED],
  ])("2 marks %j on every question, and Enter takes it: who counts the lines can mean No with a 2", async (text, plan) => {
    const { onAnswer, press, marked, frame } = await ask(plan);
    await press("2");
    expect(marked()).toEqual([text]);
    await pause(ALONE_MS);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(marked()).toEqual([text]);
    expect(frame()).toContain(`Enter: y${text.slice(1)}`);
    await press("\r");
    expect(onAnswer.mock.calls).toEqual([["anyway"]]);
  });

  it("2 and Enter in one piece only mark", async () => {
    const { onAnswer, press, marked } = await ask(CHANGED);
    await press("2\r");
    await pause(ALONE_MS);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(marked()).toEqual(["Yes (a copy is kept)"]);
  });

  it("an arrow takes the place of a digit that still waits, and goes on from the line it has marked", async () => {
    const { onAnswer, press, marked } = await ask(SINCE);
    await press("2");
    expect(marked()).toEqual(["Yes, also a.txt (a copy is kept)"]);
    await press(UP);
    expect(marked()).toEqual(["No"]);
    await pause(ALONE_MS);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("the mark goes with a word that is typed, because Enter answers with that word", async () => {
    const { onAnswer, press, frame, marked } = await ask(PLAN);
    await press("n");
    await press("o");
    expect(marked()).toEqual(["No"]);
    expect(frame()).toContain("no Enter: no");
    await press("\r");
    expect(onAnswer.mock.calls).toEqual([["leave"]]);
  });

  it.each(["yeah", "yep", "ok."])(
    "waits for Enter behind the yes %j, which other questions take too",
    async (word) => {
      const { onAnswer, press, typed } = await ask(PLAN);
      for (const key of word) await press(key);
      expect(onAnswer).not.toHaveBeenCalled();
      await press("\r");
      expect(onAnswer.mock.calls).toEqual([["take"]]);
      expect(typed).toEqual([]);
    },
  );

  it("does not let 1 or Enter overwrite a file that changed since", async () => {
    const { onAnswer, press, frame } = await ask(CHANGED);
    await press("1");
    await pause(ALONE_MS);
    expect(frame()).toContain("there is no 1 here");
    expect(onAnswer).not.toHaveBeenCalled();
    await press("\r");
    expect(onAnswer.mock.calls).toEqual([["leave"]]);
  });

  it.each([0, 100])(
    "is closed by a message that begins %d ms after it, so the Enter behind that message takes nothing back",
    async (ms) => {
      const { onAnswer, press, typed } = await ask(PLAN, ms);
      for (const key of "wait") await press(key);
      await pause(1_200);
      await press("\r");
      await pause(ALONE_MS);
      expect(onAnswer.mock.calls).toEqual([["message"]]);
      expect(typed.join("")).toBe("wait");
    },
  );

  it.each([
    ["typed", [..."wait, y"]],
    ["typed from an n on", [..."now this"]],
    ["typed from a number on", [..."2 more"]],
    ["pasted", ["\u001b[200~wait, y\u001b[201~"]],
  ])(
    "takes nothing back when a message is %s, and gives all of it to the message box",
    async (how, keys) => {
      const { onAnswer, press, typed } = await ask(SINCE);
      for (const key of keys) await press(key);
      expect(onAnswer.mock.calls).toEqual([["message"]]);
      expect(typed.join("")).toBe(how === "pasted" ? "wait, y" : keys.join(""));
    },
  );

  it("offers Revert chat & restore files vs Revert chat, keep file changes and restores prompt on confirm", async () => {
    const onAnswer = vi.fn();
    const onRestorePrompt = vi.fn();
    const screen = render(
      <UndoQuestion
        theme={defaultTuiTheme}
        plan={PLAN}
        allowKeepFiles
        revertedPrompt="refactor the auth middleware"
        onRestorePrompt={onRestorePrompt}
        onAnswer={onAnswer}
        onStrayInput={() => {}}
        draft={() => ""}
      />,
    );
    await pause(READABLE_MS);
    const frame = screen.lastFrame() ?? "";
    expect(frame).toContain(UNDO_RESTORE_FILES_LABEL);
    expect(frame).toContain(UNDO_KEEP_FILES_LABEL);

    // Move down to "Revert chat, keep file changes" and confirm
    screen.stdin.write(DOWN);
    await pause(30);
    screen.stdin.write("\r");
    await pause(40);
    expect(onAnswer.mock.calls).toEqual([["keep-files"]]);
    expect(onRestorePrompt.mock.calls).toEqual([["refactor the auth middleware"]]);
  });
});
