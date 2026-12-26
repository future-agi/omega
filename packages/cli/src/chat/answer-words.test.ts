import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  answerInWords,
  askOnceMore,
  couldBeYes,
  lineChoice,
  noLineAnswer,
  QUICK_PICK_QUESTION,
  type QuestionLine,
  readableAnswer,
  saysNo,
  saysSomething,
  YES_OR_NO_QUESTION,
} from "./answer-words.js";

describe("words that answer", () => {
  it.each(["y", "Y", "yes", "YES", "yes.", "ok", "Okay!", "once", "oui", "हाँ"])(
    "%j is yes",
    (word) => {
      expect(answerInWords(word)).toBe("yes");
    },
  );
  it.each(["n", "no", "No.", "nope", "deny", "nein"])("%j is no", (word) => {
    expect(answerInWords(word)).toBe("no");
  });
  it.each([
    "",
    "yes?",
    "yes but only one",
    "ok do this instead",
    "no, use npm ci",
    "always",
    "all",
    "yy",
    "go ahead",
    "yes, please",
  ])("%j is neither", (word) => {
    expect(answerInWords(word)).toBeUndefined();
  });

  it("a yes or a no with a slip in it is no answer, and nothing for Omega to read either", () => {
    for (const text of ["yes \\", "yes?", "no??", "ok :)", "y,", "a", "/exit", "!ls", "…"])
      expect([answerInWords(text), saysSomething(text)], text).toEqual([undefined, false]);
    for (const text of ["yes but only one", "stop, run the tests first", "ls", "नहीं, रुको"])
      expect(saysSomething(text), text).toBe(true);
  });

  it("the line chat takes them, its letters and the digits, and nothing else", () => {
    expect(["o", "once", "y", "yes", "ok", "1", "१"].map(lineChoice)).toEqual(
      Array(7).fill("once"),
    );
    expect(["s", "session", "2"].map(lineChoice)).toEqual(Array(3).fill("session"));
    expect(["d", "deny", "n", "no"].map(lineChoice)).toEqual(Array(4).fill("deny"));
    expect([undefined, "", "a", "always", "3", "maybe", "11"].map(lineChoice)).toEqual(
      Array(7).fill(undefined),
    );
  });
});

describe("a wrong key or word in the line chat", () => {
  it.each(["x", "3", "11", "…", "/help", "yy", "yse", "yess", "ye", "oky", "always", "yes?", "ok?", "ok"])(
    "%j is asked for once more, with the keys that count",
    (word) => {
      expect(askOnceMore(` ${word} `, YES_OR_NO_QUESTION)).toBe(
        `“${word}” is not an answer here. Type y for yes, or n for no:\n`,
      );
    },
  );
  it.each([
    ...[undefined, "", "  ", "only the first one", "先运行测试", "stop, run the tests first"],
    ...["stop", "Stop!", "cancel", "wait", "don't", "don\u2019t", "dont", "never", "停", "/stop"],
    ...["no", "nope", "no??", "noo", "nn", "n?", "maybe", "later", "ls"],
  ])(
    "%j is a no, or a message for Omega",
    (answer) => {
      expect(askOnceMore(answer, QUICK_PICK_QUESTION)).toBeUndefined();
    },
  );
  it("nothing unclear is a yes, and no slip of a no is taken for one", () => {
    for (const text of ["yse", "ok?", "yy", "oky", "yes \\"]) {
      expect([couldBeYes(text), answerInWords(text)], text).toEqual([true, undefined]);
      expect(lineChoice(text), text).toBeUndefined();
    }
    for (const text of ["no??", "noo", "nn", "nope!", "stop", "wait", "halt", "later", "test"])
      expect(couldBeYes(text), text).toBe(false);
    expect(["no??", "noo", "n?", "nope!"].map(saysNo)).toEqual([true, true, true, true]);
    expect(["noon", "now", "no, use npm ci", "yes"].map(saysNo)).toEqual(Array(4).fill(false));
  });

  it("a long word, or one that cannot be shown, is not repeated", () => {
    for (const answer of [`/${"a".repeat(40)}`, "\u0007", "!\u001b[2J"])
      expect(askOnceMore(answer, QUICK_PICK_QUESTION)).toBe(
        "That is not an answer here. Type o to allow it once, or d for no:\n",
      );
  });
});

describe("an answer in the line chat", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** A question whose answers come `after` ms each, behind a message that was begun. */
  const ask = async (
    answers: ReadonlyArray<readonly [string, number]>,
    begun = "",
    yes = QUICK_PICK_QUESTION,
  ) => {
    let parked = begun;
    const sent: string[] = [];
    const said: string[] = [];
    const line: QuestionLine = {
      begun: () => parked,
      giveBack: (text) => {
        parked += text;
      },
      send: (text) => {
        sent.push(text);
      },
    };
    const left = [...answers];
    const answer = await readableAnswer(
      {
        line,
        readLine: async (render) => {
          render("foreground");
          const [text, after] = left.shift() ?? ["", 0];
          vi.setSystemTime(Date.now() + after);
          return text;
        },
      },
      (text) => said.push(text),
      yes,
      () => undefined,
    );
    return { answer, asked: answers.length - left.length, parked: () => parked, sent, said, line };
  };

  it("counts when the question could be read, and a letter on the question counts at once", async () => {
    expect(await ask([["yes", 600]])).toMatchObject({ answer: "yes", asked: 1 });
    expect(await ask([["o", 0]])).toMatchObject({ answer: "o", asked: 1 });
    expect(await ask([["no", 0]])).toMatchObject({ answer: "no", asked: 1 });
  });

  it.each(["yes", "ok", "1", "2"])(
    "%j that lands as the question comes is asked for once more, and then it is a no",
    async (word) => {
      const once = await ask([
        [word, 50],
        [word, 2_000],
      ]);
      expect(once).toMatchObject({ answer: word, asked: 2 });
      expect(once.said.join("")).toContain("before the question could be read");
      expect(
        await ask([
          [word, 50],
          [word, 50],
        ]),
      ).toMatchObject({ answer: "", asked: 2 });
    },
  );

  it("a question with [y]es on it takes that at once, and asks for no other word again", async () => {
    expect(await ask([["yes", 0]], "", YES_OR_NO_QUESTION)).toMatchObject({
      answer: "yes",
      asked: 1,
    });
    expect(await ask([["once", 0]], "", YES_OR_NO_QUESTION)).toMatchObject({
      answer: "once",
      asked: 1,
    });
    expect(
      await ask(
        [
          ["y", 0],
          ["", 0],
        ],
        "den",
        YES_OR_NO_QUESTION,
      ),
    ).toMatchObject({ answer: "", asked: 2 });
  });

  it.each([
    ["den", "y"],
    ["hell", "o"],
    ["this", "1"],
    ["only then deplo", "y"],
    ["is this ", "no"],
  ])(
    "%j begun before and %j behind it are one text, however late it comes",
    async (begun, rest) => {
      for (const after of [300, 9_000]) {
        const card = await ask(
          [
            [rest, after],
            ["", 2_000],
          ],
          begun,
        );
        expect(card).toMatchObject({ answer: "", asked: 2 });
        expect(card.parked()).toBe(begun + rest);
      }
    },
  );

  it("text that is no answer is not lost: it goes to Omega, or back behind the message that was begun", async () => {
    const free = await ask([["only the first one", 900]]);
    expect(noLineAnswer(free.answer, free.line)).toBe(
      "Not run. Omega reads what you wrote next.\n",
    );
    expect(free.sent).toEqual(["only the first one"]);
    const behind = await ask(
      [
        ["first one", 900],
        ["o", 900],
      ],
      "look at the ",
    );
    expect(behind).toMatchObject({ answer: "o", asked: 2 });
    expect(behind.said).toEqual(["Your message is kept. Your answer, please:\n"]);
    expect(behind.parked()).toBe("look at the first one");
    expect(noLineAnswer("and the second", behind.line)).toBe(
      "Not run. What you typed is back in your message.\n",
    );
    expect(behind.parked()).toBe("look at the first one and the second");
    expect(noLineAnswer("a", free.line)).toContain("The action did not run");
  });
});
