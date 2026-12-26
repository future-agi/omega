import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { UndoPlan } from "../../undo-plan.js";
import { QUESTION_NEW_MS, TYPING_STOPS_MS } from "../consent-gesture.js";
import { defaultTuiTheme } from "../theme.js";
import { KEY_ALONE_MS, TYPING_PAUSE_MS } from "../typing-pause.js";
import { UndoQuestion } from "./UndoQuestion.js";

const PLAN: UndoPlan = {
  question: "6 files of your last message: 4 changed, 1 new, 1 deleted. Take back?",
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
  return {
    onAnswer,
    typed,
    press,
    frame: () => (screen.lastFrame() ?? "").replace(/\s+/gu, " ").trim(),
  };
}

describe("the question before /undo", () => {
  it("is one line with its two keys", async () => {
    const { frame } = await ask(PLAN);
    expect(frame()).toBe(`${PLAN.question} Enter yes · Esc no`);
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

  it("does not take the Enter that sent /undo for an answer, and says so", async () => {
    const { onAnswer, press, frame } = await ask(PLAN, 30);
    await press("\r");
    expect(onAnswer).not.toHaveBeenCalled();
    expect(frame()).toContain("too early, this had only just opened: press Enter again");
    await pause(READABLE_MS + ALONE_MS);
    await press("\r");
    expect(onAnswer.mock.calls).toEqual([["take"]]);
  });

  it("does not take a held Enter for an answer, however long it is held", async () => {
    const { onAnswer, press } = await ask(PLAN, QUESTION_NEW_MS - 100);
    for (let at = 0; at < 20; at += 1) await press("\r");
    expect(onAnswer).not.toHaveBeenCalled();
    await pause(1_100);
    await press("\r");
    expect(onAnswer.mock.calls).toEqual([["take"]]);
  });

  it("offers a file that changed since with a key of its own", async () => {
    const { onAnswer, press, frame } = await ask(SINCE);
    expect(frame()).toContain("2 also a.txt (a copy is kept)");
    expect(frame()).toContain("a.txt changed since and stays as it is");
    await press("2");
    await pause(ALONE_MS);
    expect(onAnswer.mock.calls).toEqual([["anyway"]]);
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

  it("says why Enter and an arrow do nothing where only 2 and Esc answer", async () => {
    const { onAnswer, press, frame } = await ask({ ...SINCE, takes: false });
    await press("\r");
    expect(frame()).toContain("Enter is no answer here");
    await press("\u001b[B");
    expect(frame()).toContain("the arrows choose nothing here");
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("does not let Enter overwrite a file that changed since", async () => {
    const { onAnswer, press, frame } = await ask({ ...SINCE, takes: false });
    expect(frame()).not.toContain("Enter");
    for (const key of ["\r", "1"]) {
      await press(key);
      await pause(ALONE_MS);
    }
    expect(onAnswer).not.toHaveBeenCalled();
    await press("2");
    await pause(ALONE_MS);
    expect(onAnswer.mock.calls).toEqual([["anyway"]]);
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
});
