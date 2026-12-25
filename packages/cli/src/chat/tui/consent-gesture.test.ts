import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ConsentKey,
  printableRun,
  QUESTION_NEW_MS,
  QUESTION_OVER_WINDOW_MS,
  type QuestionInput,
  QuestionKeys,
} from "./consent-gesture.js";
import { keyRuns } from "./held-key.js";
import { KEY_ALONE_MS, TYPING_PAUSE_MS } from "./typing-pause.js";

const KEYS: Readonly<Record<string, ConsentKey>> = {
  "\r": { return: true },
  "\u001b": { escape: true },
  "\t": { tab: true },
  "\u001b[A": { upArrow: true },
  "\u001b[B": { downArrow: true },
  "\u007f": { backspace: true },
};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** A question with the keys 1 and 2, on the screen since `stood` ms. `answers` ends it, like a card. */
function question(stood = 5_000, options: { readonly last?: string; readonly typing?: boolean; readonly begun?: boolean; readonly overWindow?: boolean } = {}) {
  const emitter = new EventEmitter();
  const runs = keyRuns(emitter);
  const at = Date.now() - stood;
  let typingUntil = options.typing === true ? Date.now() + 800 : 0;
  const heard: QuestionInput[] = [];
  const keys = new QuestionKeys({
    shownMs: () => Date.now() - at,
    newForMs: () => (options.overWindow === true ? QUESTION_OVER_WINDOW_MS : QUESTION_NEW_MS),
    answeredLast: () => options.last,
    typing: () => Date.now() < typingUntil,
    typedOn: () => {
      typingUntil = Date.now() + 800;
    },
    begun: () => options.begun === true,
    sinceSameKey: () => runs.sinceSame,
    isKey: (key) => /^\d$/u.test(key),
    on: (input) => {
      if (input.kind !== "line") heard.push(input);
      return input.kind === "key" || input.kind === "enter" || input.kind === "words" || input.kind === "esc";
    },
  });
  const press = (event: string): void => {
    emitter.emit("input", event);
    keys.press(Object.hasOwn(KEYS, event) ? "" : event.replace(/^\u001b(?=\[)/u, ""), KEYS[event] ?? {});
  };
  const wait = (ms: number): void => void vi.advanceTimersByTime(ms);
  return {
    keys,
    heard,
    press,
    wait,
    /** One key after the other, `gap` ms apart. */
    type: (text: string, gap: number) => {
      for (const sign of text) {
        press(sign);
        wait(gap);
      }
    },
    /** What answered it, after everything has come to rest. */
    answer: () => {
      wait(KEY_ALONE_MS + 50);
      return heard.find(({ kind }) => kind === "key" || kind === "enter" || kind === "words" || kind === "esc");
    },
    message: () => heard.flatMap((input) => (input.kind === "message" ? [input.text] : [])).join(""),
  };
}

describe("a key of the question", () => {
  it.each(["1", "2", "१", "١", "１"])("%s answers when it is pressed alone", (key) => {
    const card = question();
    card.press(key);
    expect(card.heard).toEqual([]);
    expect(card.answer()).toEqual({ kind: "key", key: key === "2" ? "2" : "1" });
  });

  it("answers at once when Enter follows it", () => {
    const card = question();
    card.press("1");
    card.press("\r");
    expect(card.heard).toEqual([{ kind: "key", key: "1" }]);
  });

  it("a sign or a letter of another keyboard is no number", () => {
    for (const sign of ["&", "é", '"']) {
      const card = question();
      card.press(sign);
      expect(card.answer(), sign).toBeUndefined();
      expect(card.keys.line).toBe(sign);
    }
  });

  it("is taken back by any other key, and another number takes its place", () => {
    for (const [then, expected] of [["\u001b[B", undefined], ["\t", undefined], ["\u001b", { kind: "esc" }], ["\u007f", undefined], ["x", undefined], ["2", { kind: "key", key: "2" }]] as const) {
      const card = question();
      card.press("1");
      card.press(then);
      expect(card.answer(), JSON.stringify(then)).toEqual(expected);
    }
  });

  it("a number at the start of a sentence is no answer, however slowly it is typed", () => {
    for (const text of ["111 lines", "1111 lines", "2222 is the port", "222 files are missing", "11 o'clock", "33 tests fail"])
      for (const gap of [320, 470, 650]) {
        const card = question();
        card.type(text, gap);
        expect(card.answer(), `${text}, ${gap} ms`).toBeUndefined();
        expect(card.keys.line).toBe(text);
      }
  });

  it("counts after 0.7 seconds, and pressed again and again 0.7 seconds after the last press", () => {
    const once = question();
    once.press("1");
    once.wait(KEY_ALONE_MS - 1);
    expect(once.heard).toEqual([]);
    once.wait(1);
    vi.runOnlyPendingTimers();
    expect(once.heard).toEqual([{ kind: "key", key: "1" }]);
    for (const every of [320, 400, 500, 650]) {
      const card = question();
      card.type("1111", every);
      expect(card.answer(), `every ${every} ms`).toEqual({ kind: "key", key: "1" });
      expect(card.heard).toHaveLength(1);
    }
  });

  it("a sentence that begins with a number, however slowly it is typed", () => {
    for (const text of ["1 more thing", "2 files are missing", "11 files", "12 of them"])
      for (const gap of [350, 400]) {
        const card = question();
        card.type(text, gap);
        expect(card.heard, `${text}, ${gap}`).toEqual([]);
        expect(card.keys.line).toBe(text);
      }
  });

  it.each(["11", "111", "12", "1\r", "11\r"])("%j in one read is the first of them", (read) => {
    const card = question();
    card.press(read);
    expect(card.answer()).toEqual({ kind: "key", key: "1" });
    expect(card.heard).toHaveLength(1);
  });

  it("works again after the text before it was deleted", () => {
    const card = question();
    card.press("y");
    card.press("\u007f");
    card.press("1");
    expect(card.answer()).toEqual({ kind: "key", key: "1" });
  });

  it("works after a finished yes, a blank and a sign, once the person paused", () => {
    for (const before of ["y", "yes", " ", "¡", "?"]) {
      const card = question();
      card.type(before, 50);
      card.wait(TYPING_PAUSE_MS);
      card.press("1");
      expect(card.answer(), before).toEqual({ kind: "key", key: "1" });
    }
  });
});

describe("a sentence is no key", () => {
  const SENTENCES = [
    "ok do this instead",
    "stop, run the tests first",
    "1 more thing: run the tests",
    "2 files only, not the rest",
    "12 files are enough",
    "run step 1",
    "yes but only the first 2",
    "1. first the tests",
  ];
  it.each(SENTENCES.flatMap((text) => [30, 120, 250].map((gap) => [text, gap] as const)))(
    "%j, a key every %i ms, stands on the question whole, and Enter gives it",
    (text, gap) => {
      const card = question();
      card.type(text, gap);
      expect(card.keys.line).toBe(text);
      expect(card.heard).toEqual([]);
      card.press("\r");
      expect(card.heard).toEqual([{ kind: "words", text }]);
    },
  );

  it.each(SENTENCES)("%j and Enter in one read is the same", (text) => {
    const card = question();
    card.press(`${text}\r`);
    expect(card.heard).toEqual([{ kind: "words", text }]);
  });

  it("an arrow or Tab in it answers nothing", () => {
    const card = question();
    card.type("ok do this instead", 30);
    card.press("\t");
    card.press("\u001b[B");
    card.press("\r");
    expect(card.heard.at(-1)).toEqual({ kind: "words", text: "ok do this instead" });
    expect(card.heard.slice(0, -1).every(({ kind }) => kind === "unused")).toBe(true);
  });
});

describe("what came before the question", () => {
  it("a key that comes too early is not used, says so, and works when it is pressed again", () => {
    for (const key of ["1", "\r", "\u001b"]) {
      const card = question(50);
      card.press(key);
      expect(card.heard).toMatchObject([{ kind: "unused", why: "new" }]);
      card.wait(1_500);
      expect(card.heard).toHaveLength(1);
      card.press(key);
      expect(card.answer(), key).toBeDefined();
    }
  });

  it("text that was on its way goes on into the message, with its digits and its Enter", () => {
    const card = question(0, { typing: true });
    card.type("ep 1 and then ok", 120);
    card.press("\r");
    card.press("1");
    expect(card.answer()).toBeUndefined();
    expect(card.message()).toBe("ep 1 and then ok1");
    card.wait(900);
    card.press("1");
    expect(card.answer()).toEqual({ kind: "key", key: "1" });
  });

  it("a sentence that begins with an early digit keeps the digit", () => {
    const card = question(200);
    card.type("2 files only", 120);
    expect(card.answer()).toBeUndefined();
    expect(card.message()).toBe("2 files only");
  });

  it("Esc is a no as soon as the question can be read, also while text is on its way", () => {
    const card = question(400, { typing: true });
    card.press("\u001b");
    expect(card.heard).toEqual([{ kind: "esc" }]);
  });
});

describe("behind a message that was begun before the question", () => {
  it.each(["1", "2"])("%s and Enter are the end of that message, together or one after the other", (digit) => {
    for (const reads of [[digit, "\r"], [`${digit}\r`]]) {
      const card = question(5_000, { begun: true });
      for (const read of reads) card.press(read);
      expect(card.answer()).toEqual({ kind: "words", text: digit });
      expect(card.heard).toHaveLength(1);
    }
  });

  it("a digit alone still answers", () => {
    const card = question(5_000, { begun: true });
    card.press("1");
    expect(card.answer()).toEqual({ kind: "key", key: "1" });
  });
});

describe("the key that answered the question before this one", () => {
  it("is too early for 0.8 seconds, and the question says so", () => {
    for (const [event, last] of [["1", "1"], ["\r", "Enter"]] as const) {
      const card = question(500, { last });
      card.press(event);
      expect(card.answer(), last).toBeUndefined();
      expect(card.heard).toMatchObject([{ kind: "unused", key: last, why: "new" }]);
      card.press(event);
      expect(card.answer(), last).toBeDefined();
    }
  });

  it("counts at once when it is the Enter behind a word or a digit that was typed at this question", () => {
    for (const [event, answer] of [["y", { kind: "words", text: "y" }], ["1", { kind: "key", key: "1" }]] as const) {
      const card = question(400, { last: "Enter" });
      card.press(event);
      card.wait(50);
      card.press("\r");
      expect(card.answer(), event).toEqual(answer);
    }
  });
});

describe("in its first two moments", () => {
  it("a question takes a key and gives no answer yet", () => {
    for (const key of ["1", "\r"]) {
      const card = question(QUESTION_NEW_MS);
      card.press(key);
      card.wait((key === "1" ? KEY_ALONE_MS : TYPING_PAUSE_MS) - 1);
      expect(card.heard, key).toEqual([]);
      expect(card.answer(), key).toBeDefined();
    }
  });

  it("Enter behind a digit or behind a word gives no answer in them", () => {
    for (const [text, expected] of [["1", { kind: "key", key: "1" }], ["y", { kind: "words", text: "y" }]] as const) {
      const card = question(QUESTION_NEW_MS);
      card.press(`${text}\r`);
      card.wait(TYPING_PAUSE_MS - 1);
      expect(card.heard, text).toEqual([]);
      expect(card.answer(), text).toEqual(expected);
    }
  });

  it("a question that goes away gives back what was typed on it, also while its Enter waits", () => {
    const card = question(QUESTION_NEW_MS);
    card.press("only the first one\r");
    expect(card.keys.clear()).toBe("only the first one");
    expect(card.answer()).toBeUndefined();
    card.press("1");
    expect(card.keys.clear()).toBe("1");
  });

  it("an Enter behind an arrow that came too early does not take what is marked", () => {
    const card = question(100);
    card.press("\u001b[B");
    card.wait(300);
    card.press("\r");
    expect(card.answer()).toBeUndefined();
    expect(card.heard).toMatchObject([{ why: "new" }, { why: "arrow" }]);
  });
});

describe("over another window", () => {
  const over = (stood: number) => question(stood, { overWindow: true });

  it("a key that goes on with the keys for that window answers nothing, although the time is over", () => {
    for (const [first, then] of [["\u001b[B", "1"], ["2", "\r"], ["\r", "1"]] as const) {
      const card = over(QUESTION_OVER_WINDOW_MS - 100);
      card.press(first);
      card.wait(400);
      card.press(then);
      expect(card.answer(), JSON.stringify([first, then])).toBeUndefined();
      expect(card.heard.map((input) => input.kind)).toEqual(["unused", "unused"]);
      card.wait(1_000);
      card.press(then);
      expect(card.answer(), JSON.stringify([first, then])).toBeDefined();
    }
  });

  it("the same key pressed again and again is a new try each time, and Esc never waits longer", () => {
    const card = over(0);
    for (let ms = 0; ms < QUESTION_OVER_WINDOW_MS + 1_500 && card.heard.every(({ kind }) => kind === "unused"); ms += 750) {
      card.press("1");
      card.wait(750);
    }
    expect(card.heard.at(-1)).toEqual({ kind: "key", key: "1" });
    const other = over(QUESTION_OVER_WINDOW_MS - 100);
    other.press("\u001b[B");
    other.wait(200);
    other.press("\u001b");
    expect(other.heard.at(-1)).toEqual({ kind: "esc" });
  });
});

describe("a key that is held down", () => {
  it.each(["1", "\r"])("%j held since before the question answers nothing until it is let go", (key) => {
    const card = question(0);
    for (let repeat = 0; repeat < 40; repeat += 1) {
      card.press(key);
      card.wait(33);
    }
    expect(card.answer()).toBeUndefined();
    expect(card.heard.at(-1)).toMatchObject({ kind: "unused", why: "held" });
    card.wait(1_000);
    card.press(key);
    expect(card.answer()).toBeDefined();
  });

  it.each(["1", "\r"])("%j whose first repeat comes late answers nothing either", (key) => {
    const card = question(0);
    card.press(key);
    card.wait(660);
    for (let repeat = 0; repeat < 10; repeat += 1) {
      card.press(key);
      card.wait(33);
    }
    expect(card.answer()).toBeUndefined();
  });

  it("held at the question it is one press", () => {
    const card = question();
    for (let repeat = 0; repeat < 12; repeat += 1) {
      card.press("1");
      card.wait(35);
    }
    expect(card.answer()).toEqual({ kind: "key", key: "1" });
    expect(card.heard).toHaveLength(1);
  });

  it("pressed for one question after the other it is a press each time", () => {
    const card = question(300);
    card.press("1");
    card.wait(KEY_ALONE_MS + 100);
    expect(card.heard).toEqual([{ kind: "key", key: "1" }]);
  });
});

describe("a paste", () => {
  it.each(["1", "yes", "rm -rf build\nyes"])("%j is for the message and answers nothing", (text) => {
    const card = question();
    card.press("\u001b[200~");
    card.press(text);
    card.press("\u001b[201~");
    expect(card.answer()).toBeUndefined();
    expect(card.message()).toBe(text);
    card.press("1");
    expect(card.answer()).toEqual({ kind: "key", key: "1" });
  });

  it("goes into a text that stands on the question", () => {
    const card = question();
    card.type("use ", 30);
    card.press("[200~src/a.ts[201~");
    card.press("\r");
    expect(card.heard).toEqual([{ kind: "words", text: "use src/a.ts" }]);
  });
});

describe("printableRun", () => {
  it("keeps text and line breaks, and refuses an escape sequence", () => {
    expect(printableRun("a\u0007b\r\nc")).toBe("ab\nc");
    expect(printableRun("\u001b[31m")).toBeUndefined();
    expect(printableRun("\u007f")).toBeUndefined();
  });
});
