import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ConsentKey,
  printableRun,
  QUESTION_NEW_MS,
  QUESTION_OVER_WINDOW_MS,
  RIGHT_BEHIND_ANSWER_MS,
  SAME_KEY_AGAIN_MS,
  TAP_PAUSE_MS,
  TAPS_HEARD_MS,
  type QuestionInput,
  QuestionKeys,
  WRITING_OVER_MS,
} from "./consent-gesture.js";
import { keyRuns } from "./held-key.js";
import { KEY_ALONE_MS, TYPING_PAUSE_MS } from "./typing-pause.js";

const KEYS: Readonly<Record<string, ConsentKey>> = {
  "\r": { return: true },
  "\u001b": { escape: true },
  "\t": { tab: true },
  "\u001b[A": { upArrow: true },
  "\u001b[B": { downArrow: true },
  "\u001b[C": { rightArrow: true },
  "\u001b[D": { leftArrow: true },
  "\u007f": { backspace: true },
};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/**
 * A question with the keys 1 and 2, on the screen since `stood` ms. `answers` ends it, like a card. `last` answered the
 * question before, `lastBefore` ms before this one came. `sooner`: the digits that are heard sooner when they are tapped.
 * `wrote`: how long ago the last text of a message was typed (ms).
 */
function question(stood = 5_000, options: { readonly last?: string; readonly sooner?: string; readonly lastBefore?: number; readonly typing?: boolean; readonly wrote?: number; readonly begun?: boolean; readonly overWindow?: boolean; readonly asksAgain?: (text: string) => boolean; readonly answers?: string } = {}) {
  const emitter = new EventEmitter();
  const runs = keyRuns(emitter);
  const at = Date.now() - stood;
  let typingUntil = options.typing === true ? Date.now() + 800 : 0;
  let wroteAt = Date.now() - (options.typing === true ? 0 : (options.wrote ?? Number.POSITIVE_INFINITY));
  const heard: QuestionInput[] = [];
  const keys = new QuestionKeys({
    shownMs: () => Date.now() - at,
    newForMs: () => (options.overWindow === true ? QUESTION_OVER_WINDOW_MS : QUESTION_NEW_MS),
    answeredLast: (withinMs) => (Date.now() - at + (options.lastBefore ?? 0) <= withinMs ? options.last : undefined),
    typing: () => Date.now() < typingUntil,
    typedOn: () => {
      typingUntil = Date.now() + 800;
      wroteAt = Date.now();
    },
    writing: () => Date.now() - wroteAt < WRITING_OVER_MS,
    wroteOn: () => {
      wroteAt = Date.now();
    },
    begun: () => options.begun === true,
    ...(options.asksAgain === undefined ? {} : { asksAgain: options.asksAgain }),
    sinceSameKey: () => runs.sinceSame,
    isKey: (key) => /^\d$/u.test(key),
    answers: (key) => options.answers?.includes(key) === true,
    heardSooner: (key) => options.sooner?.includes(key) === true,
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
    /** A press that went to something else, `ms` before the question came. */
    before: (event: string, ms: number): void => {
      vi.setSystemTime(Date.now() - ms);
      emitter.emit("input", event);
      vi.advanceTimersByTime(ms);
    },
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

  it("a number at the start of a sentence is no answer at an ordinary speed", () => {
    for (const text of ["111 lines", "1111 lines", "2222 is the port", "222 files are missing", "11 o'clock", "33 tests fail"])
      for (const gap of [60, 120, 240, 320, TAP_PAUSE_MS - 10]) {
        const card = question();
        card.type(text, gap);
        expect(card.answer(), `${text}, ${gap} ms`).toBeUndefined();
        expect(card.keys.line).toBe(text);
      }
  });

  it.each([90, 150, 200, 280, 320, 390, 450, 500, 650])("who taps it every %i ms because nothing happens yet is heard while they tap", (every) => {
    const card = question(5_000, { sooner: "1" });
    let ms = 0;
    for (card.press("1"); card.heard.length === 0 && ms < 5_000; ms += every) {
      card.wait(every);
      if (card.heard.length === 0) card.press("1");
    }
    expect(card.heard).toEqual([{ kind: "key", key: "1" }]);
    // The second press at the latest when it comes slower than ordinary typing.
    expect(ms).toBeLessThanOrEqual((every > TAP_PAUSE_MS ? KEY_ALONE_MS + TAP_PAUSE_MS : TAPS_HEARD_MS) + every);
  });

  it.each([320, 450, 500, 650])("who began to tap before the question could be read, every %i ms, is heard too", (every) => {
    const card = question(100);
    let ms = 0;
    for (card.press("1"); card.heard.at(-1)?.kind !== "key" && ms < 5_000; ms += every) {
      card.wait(every);
      if (card.heard.at(-1)?.kind !== "key") card.press("1");
    }
    expect(card.heard.at(-1)).toEqual({ kind: "key", key: "1" });
    expect(ms).toBeLessThanOrEqual(TAPS_HEARD_MS + 2 * every);
  });

  it.each(["111 lines", "222 files are missing", "2222 is the port"])("%j stays a sentence up to a key every 0.39 s, for the wide answer too", (text) => {
    for (const gap of [100, 200, 300, 390]) {
      const card = question(5_000, { sooner: "12" });
      card.type(text, gap);
      expect(card.heard, `${gap} ms`).toEqual([]);
    }
  });

  // The 2 of every card, and the 1 of a card for what cannot be taken back.
  it.each([
    ["22 files", "1"],
    ["222 files are missing", "1"],
    ["11 of them", undefined],
    ["111 lines", undefined],
  ])("%j typed as slowly as a key every 0.65 s is no answer when that digit is not heard sooner, and tapping it is heard all the same", (text, sooner) => {
    const card = () => question(5_000, sooner === undefined ? {} : { sooner });
    for (const gap of [410, 500, 650]) {
      const one = card();
      one.type(text, gap);
      expect(one.heard, `${gap} ms`).toEqual([]);
    }
    const digit = text.slice(0, 1);
    for (const every of [200, 450, 650]) {
      const one = card();
      let ms = 0;
      for (one.press(digit); one.heard.length === 0 && ms < 5_000; ms += every) {
        one.wait(every);
        if (one.heard.length === 0) one.press(digit);
      }
      expect(one.heard).toEqual([{ kind: "key", key: digit }]);
      expect(ms).toBeLessThanOrEqual(TAPS_HEARD_MS + every);
    }
  });

  it("the other key takes its place and waits its own time", () => {
    const card = question();
    card.press("1");
    card.wait(KEY_ALONE_MS - 50);
    card.press("2");
    card.wait(KEY_ALONE_MS - 1);
    expect(card.heard).toEqual([]);
    card.wait(2);
    expect(card.heard).toEqual([{ kind: "key", key: "2" }]);
  });

  it("counts after 0.7 seconds, and once when it is pressed again and again", () => {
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

describe("a digit in a message that is being typed", () => {
  const typing = (stood = 0) => question(stood, { typing: true, answers: "12" });

  it("answers when it is pressed again, at any pace, and never by itself", () => {
    for (const every of [310, 350, 400, 500, 650, 750]) {
      const card = typing(400);
      card.press("2");
      expect(card.heard).toEqual([{ kind: "message", text: "2", again: "2" }]);
      let presses = 1;
      for (; presses < 4 && card.heard.every(({ kind }) => kind === "message"); presses += 1) {
        card.wait(every);
        card.press("2");
      }
      expect(card.answer(), `every ${every} ms`).toEqual({ kind: "key", key: "2" });
    }
    const once = typing(400);
    once.press("2");
    once.wait(5_000);
    expect(once.answer()).toBeUndefined();
  });

  it("is the digit of a sentence when more follows it", () => {
    for (const text of ["22 files", "111 lines", "2 files", "12 of 21", "1 or 2", "call 77 and 1", "2222 is the port"])
      for (const gap of [40, 120, 250, 310, 350, TAP_PAUSE_MS - 10]) {
        const card = typing();
        card.type(text, gap);
        expect(card.answer(), `${text}, ${gap} ms`).toBeUndefined();
        expect(card.message(), `${text}, ${gap} ms`).toBe(text);
      }
  });

  it("another digit takes its place, and Enter, an arrow or Backspace takes it back", () => {
    for (const [then, expected] of [["1", { kind: "key", key: "1" }], ["\u001b[B", undefined], ["\u007f", undefined], ["\u001b", { kind: "esc" }]] as const) {
      const card = typing(400);
      card.type("22", 510);
      card.press(then);
      expect(card.answer(), JSON.stringify(then)).toEqual(expected);
    }
  });

  it("with Enter behind it: the narrow yes asks for a second Enter, the wide one goes into the message", () => {
    for (const [digit, heard] of [["1", { kind: "again", text: "1" }], ["2", { kind: "words", text: "2" }]] as const) {
      const card = question(400, { typing: true, begun: true, answers: "12", asksAgain: (text) => text === "1" });
      card.type(digit + digit, 510);
      card.press("\r");
      expect(card.heard.slice(1), digit).toEqual([heard]);
      card.wait(5_000);
      expect(card.heard, digit).toHaveLength(2);
    }
  });

  it("that is no answer here, or at a question that does not know its answers, stays text", () => {
    for (const answers of ["12", undefined]) {
      const card = question(400, { typing: true, ...(answers === undefined ? {} : { answers }) });
      card.type("777", 510);
      expect(card.answer()).toBeUndefined();
      expect(card.message()).toBe("777");
    }
  });

  it("deleted and typed once more it is still the message", () => {
    const card = typing(400);
    card.press("2");
    card.wait(300);
    card.press("\u007f");
    card.wait(300);
    card.press("2");
    expect(card.answer()).toBeUndefined();
    expect(card.heard.map(({ kind }) => kind)).toEqual(["message", "erase", "message"]);
  });

  it("that answered the question right before waits its 0.8 seconds here too", () => {
    const card = question(100, { typing: true, answers: "12", last: "1", lastBefore: 100 });
    card.press("1");
    card.wait(510);
    card.press("1");
    expect(card.heard.every(({ kind }) => kind === "message")).toBe(true);
    card.wait(400);
    card.press("1");
    expect(card.answer()).toEqual({ kind: "key", key: "1" });
    expect(card.message()).toBe("11");
  });

  it("held down since before the question it answers nothing", () => {
    const card = typing();
    card.press("1");
    card.wait(660);
    for (let repeat = 0; repeat < 30; repeat += 1) {
      card.press("1");
      card.wait(33);
    }
    expect(card.answer()).toBeUndefined();
  });
});

describe("a digit while a message is being written", () => {
  const writing = (wrote = 1_000) => question(5_000, { begun: true, wrote, answers: "12", asksAgain: (text) => text === "1" });
  /** What the message has in the end, with what still stands on the question. */
  const whole = (card: ReturnType<typeof question>): string => card.message() + card.keys.line;

  it("does not answer alone, and Enter twice gives the yes for this one time", () => {
    const card = writing();
    card.press("1");
    card.wait(5_000);
    expect(card.heard).toEqual([]);
    expect(card.keys.standing()).toBe("1");
    card.press("\r");
    expect(card.heard).toEqual([{ kind: "again", text: "1" }]);
    card.wait(600);
    card.press("\r");
    card.wait(TYPING_PAUSE_MS + 50); // so soon behind the first it could be that Enter, still down
    expect(card.heard.at(-1)).toEqual({ kind: "key", key: "1" });
  });

  it("answers alone again when the last text, or the first press of it, is three seconds ago", () => {
    for (const early of [false, true]) {
      const card = writing();
      if (early) card.press("1");
      card.wait(WRITING_OVER_MS - (early ? 100 : 1_100));
      card.press("1");
      expect(card.answer()).toBeUndefined();
      const later = writing();
      if (early) later.press("1");
      later.wait(WRITING_OVER_MS - (early ? 0 : 900));
      later.press("1");
      expect(later.answer()).toEqual({ kind: "key", key: "1" });
    }
  });

  it("is a part of the message as well when the person thinks on the way", () => {
    // A blank 2.1 s behind "in the year", and then a digit every 0.55 to 2.8 seconds.
    for (const gap of [550, 1_200, 2_800]) {
      const card = writing(2_100);
      card.press(" ");
      card.wait(700);
      card.type("2022", gap);
      expect(card.answer(), `${gap} ms`).toBeUndefined();
      expect(whole(card).trim(), `${gap} ms`).toBe("2022");
    }
  });

  it.each(["2021", "11 files", "1 more thing", "1122 is it", "192.168.2.22", "22"])("%j is a part of the message, at any pace, and whole", (text) => {
    for (const gap of [40, 120, 310, 480, 690]) {
      const card = writing();
      card.type(text, gap);
      expect(card.answer(), `${gap} ms`).toBeUndefined();
      expect(whole(card), `${gap} ms`).toBe(text);
    }
  });

  it("goes into the message with digits that came in the same read", () => {
    const card = writing();
    card.press("1");
    card.press("23");
    expect(card.message()).toBe("123");
    expect(card.keys.standing()).toBeUndefined();
  });

  it("is taken back by an arrow, and Enter gives the row that was chosen", () => {
    const card = writing();
    card.press("2");
    card.press("\u001b[B");
    card.wait(200);
    card.press("\r");
    card.wait(TYPING_PAUSE_MS);
    expect(card.heard).toEqual([{ kind: "move", delta: 1 }, { kind: "enter" }]);
  });

  it("an arrow counts 0.8 seconds behind the last sign of the message, a word or a digit: before that it moves in the text", () => {
    for (const last of ["2", "a"]) {
      const card = question(5_000, { typing: true, begun: true, answers: "12", asksAgain: (text) => text === "1" });
      card.press(last);
      card.wait(700);
      card.press("\u001b[B");
      card.wait(150);
      card.press("\u001b[B");
      card.wait(150);
      card.press("\r");
      card.wait(TYPING_PAUSE_MS);
      expect(card.heard.map(({ kind }) => kind), last).toEqual(["message", "unused", "move", "enter"]);
    }
  });

  it("held down it answers nothing", () => {
    const card = writing();
    for (let repeat = 0; repeat < 40; repeat += 1) {
      card.press("1");
      card.wait(33);
    }
    expect(card.answer()).toBeUndefined();
    expect(card.keys.standing()).toBe("1");
  });
});

describe("a digit that waits to be alone goes nowhere when", () => {
  it("the sentence goes on that began before the question could be read", () => {
    for (const gap of [310, 340]) {
      const card = question(100, { answers: "12" });
      card.type("22 files", gap);
      expect(card.answer(), `${gap} ms`).toBeUndefined();
      expect(card.message(), `${gap} ms`).toBe("22 files");
    }
  });

  it("another digit follows that comes too early, and the sentence keeps both", () => {
    for (const typing of [true, false])
      for (const gap of [90, 150, 250]) {
        const card = question(320, { typing, answers: "12", last: "2", lastBefore: 100 });
        card.type("12 files", gap);
        expect(card.answer(), `typing ${typing}, ${gap} ms`).toBeUndefined();
        expect(card.message(), `typing ${typing}, ${gap} ms`).toBe("12 files");
      }
    const again = question(100, { typing: true, answers: "12", last: "2", lastBefore: 100 });
    again.press("1");
    again.wait(510);
    again.press("1");
    again.wait(100);
    again.type("2 files", 100);
    expect(again.answer()).toBeUndefined();
    expect(again.message()).toBe("112 files");
  });

  it("another key follows that is not used", () => {
    for (const then of ["1", "\u001b1"]) {
      const card = question(350, { last: "1" });
      card.press("2");
      card.wait(200);
      if (then === "1") card.press("1");
      else card.keys.press("1", { meta: true });
      expect(card.answer(), JSON.stringify(then)).toBeUndefined();
      expect(card.heard).toMatchObject([{ kind: "unused" }]);
    }
  });
});

describe("behind a message that was begun before the question", () => {
  /** An approval card: 1 is yes for this one time, 2 is wider. */
  const narrow = (text: string): boolean => ["1", "y", "yes", "n"].includes(text);
  const behind = () => question(5_000, { begun: true, asksAgain: narrow });

  it.each(["1", "y", "yes", "n"])("%s and Enter do not answer yet: a second Enter does", (said) => {
    for (const together of [false, true]) {
      const card = behind();
      if (together) card.press(`${said}\r`);
      else {
        card.type(said, 60);
        card.press("\r");
      }
      card.wait(5_000);
      expect(card.heard).toEqual([{ kind: "again", text: said }]);
      expect(card.keys.line).toBe(said);
      card.press("\r");
      card.wait(TYPING_PAUSE_MS);
      expect(card.heard.at(-1)).toEqual(said === "1" ? { kind: "key", key: "1" } : { kind: "words", text: said });
    }
  });

  it.each([[180, 1], [500, 30], [500, 250], [900, 33]])("the same Enter, tapped twice or held down (%i ms, then every %i ms), is no second one", (first, every) => {
    const card = behind();
    card.press("1");
    card.press("\r");
    card.wait(first);
    for (let repeat = 0; repeat < (every === 1 ? 1 : 12); repeat += 1) {
      card.press("\r");
      card.wait(every);
    }
    expect(card.heard.every(({ kind }) => kind === "again" || kind === "unused")).toBe(true);
    card.wait(1_100);
    card.press("\r");
    expect(card.answer()).toEqual({ kind: "key", key: "1" });
  });

  it("who writes on keeps the digit in the message, and Esc is a no", () => {
    const card = behind();
    card.press("1");
    card.press("\r");
    card.type(" more thing", 60);
    card.press("\r");
    expect(card.heard).toEqual([{ kind: "again", text: "1" }, { kind: "words", text: "1 more thing" }]);
    const other = behind();
    other.press("1");
    other.press("\r");
    other.press("\u001b");
    expect(other.heard.at(-1)).toEqual({ kind: "esc" });
  });

  it("the digit again behind that Enter answers alone, as it always did", () => {
    const card = behind();
    card.press("1");
    card.press("\r");
    card.wait(900);
    card.press("1");
    expect(card.answer()).toEqual({ kind: "key", key: "1" });
  });

  it.each(["2", "12", "11", "22", "222 files", "12 monkeys", "1 more", "stop it"])("%j and Enter are the end of that message", (text) => {
    const card = behind();
    card.type(text, 100);
    card.press("\r");
    expect(card.heard).toEqual([{ kind: "words", text }]);
  });

  it("a digit and Enter that belong to text on its way stay in the message", () => {
    const card = question(400, { begun: true, typing: true });
    card.type("version 2", 100);
    card.press("\r");
    expect(card.answer()).toBeUndefined();
    expect(card.message()).toBe("version 2");
  });

  it("a digit alone still answers", () => {
    const card = question(5_000, { begun: true });
    card.press("1");
    expect(card.answer()).toEqual({ kind: "key", key: "1" });
  });
});

describe("the key that answered the question before this one", () => {
  it("is a key like every other when this question came later than right behind that answer", () => {
    for (const [event, last] of [["1", "1"], ["\r", "Enter"]] as const) {
      const card = question(QUESTION_NEW_MS + 50, { last, lastBefore: RIGHT_BEHIND_ANSWER_MS + 1 });
      card.press(event);
      expect(card.answer(), last).toBeDefined();
      expect(card.heard).toHaveLength(1);
      const behind = question(QUESTION_NEW_MS + 50, { last, lastBefore: RIGHT_BEHIND_ANSWER_MS });
      behind.press(event);
      expect(behind.heard, last).toMatchObject([{ kind: "unused", why: "new" }]);
    }
  });

  it("left and right move nothing while a message is begun: they belong to its cursor", () => {
    for (const side of ["\u001b[C", "\u001b[D"]) {
      const card = question(5_000, { begun: true, wrote: 10_000 });
      card.press(side);
      card.wait(200);
      card.press("\r");
      expect(card.answer(), side).toBeUndefined();
      expect(card.heard.some(({ kind }) => kind === "move"), side).toBe(false);
      expect(card.heard[0], side).toEqual({ kind: "unused", key: "", why: "side" }); // or the card seems to hang
      // Up and down still choose, once the message rests.
      card.wait(WRITING_OVER_MS);
      card.press("\u001b[B");
      expect(card.heard.at(-1), side).toEqual({ kind: "move", delta: 1 });
    }
  });

  it("a digit with left or right behind it was a part of the message", () => {
    const card = question(5_000, { begun: true, wrote: 10_000 });
    card.press("1");
    card.wait(100);
    card.press("\u001b[D");
    expect(card.answer()).toBeUndefined();
    expect(card.message()).toBe("1");
  });

  it("left and right choose as before when no message is begun", () => {
    const card = question();
    card.press("\u001b[C");
    card.press("\u001b[D");
    expect(card.heard).toEqual([{ kind: "move", delta: 1 }, { kind: "move", delta: -1 }]);
  });

  it("an arrow and the Enter behind it are one gesture, also when Enter answered the last card a minute ago", () => {
    const card = question(QUESTION_NEW_MS + 10, { last: "Enter", lastBefore: 60_000 });
    card.press("\u001b[B");
    card.wait(40);
    card.press("\r");
    expect(card.heard).toEqual([{ kind: "move", delta: 1 }]);
    expect(card.answer()).toEqual({ kind: "enter" });
  });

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
  /** Held since 0.2 s before the question, with the usual and the slowest settings of Macs, Linux and Windows. */
  it.each([[225, 30], [375, 90], [375, 180], [500, 33], [660, 40], [990, 33], [500, 250], [500, 450]])(
    "since before the question, the first repeat after %i ms and then every %i ms, answers nothing",
    (first, every) => {
      // An Enter every 0.45 s is taken for somebody who taps through several cards, see the next test.
      for (const key of every < TYPING_PAUSE_MS ? ["1", "\r"] : ["1"]) {
        const card = question(0, { last: key === "1" ? "1" : "Enter" });
        card.before(key, 200);
        card.wait(first - 200);
        for (let at = first; at < 6_000; at += every) {
          card.press(key);
          card.wait(every);
        }
        expect(card.heard.every(({ kind }) => kind === "unused"), JSON.stringify(key)).toBe(true);
        card.wait(700);
        expect(card.heard.every(({ kind }) => kind === "unused"), "also after it is let go").toBe(true);
        card.press(key);
        expect(card.answer(), "a new press").toBeDefined();
      }
    },
  );

  it.each([310, 400, 480])("Enter tapped every %i ms answers the next card too, once that has stood for 0.8 seconds", (every) => {
    const card = question(0, { last: "Enter" });
    card.before("\r", 20);
    let taps = 0;
    for (; taps < 10 && card.heard.every(({ kind }) => kind === "unused"); taps += 1) {
      card.wait(every);
      card.press("\r");
      card.wait(1);
    }
    card.wait(TYPING_PAUSE_MS);
    expect(card.answer()).toEqual({ kind: "enter" });
    expect(taps * every).toBeLessThan(SAME_KEY_AGAIN_MS + 2 * every);
  });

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
