import { describe, expect, it } from "vitest";
import { KeyParts, type ConsentKey } from "./consent-gesture.js";
import {
  hasWordsEnter,
  markedIn,
  NO_KEY_YET,
  pressed,
  readOf,
  signsOf,
  type FolderAct,
  type FolderKeys,
  type FolderNow,
  type FolderPart,
} from "./folder-question-keys.js";
import { KEY_ALONE_MS } from "./typing-pause.js";

const YES = 0;
const NO = 1;
const SHOW = 2;
const READABLE_MS = 1_200;

const enter: FolderPart = { kind: "enter" };
const up: FolderPart = { kind: "move", delta: -1 };
const down: FolderPart = { kind: "move", delta: 1 };
const erase: FolderPart = { kind: "erase" };
const key = (sign: string): FolderPart => ({ kind: "press", key: sign, text: sign });
const typed = (text: string): FolderPart => ({ kind: "text", text });
const pasted = (text: string): FolderPart => ({ kind: "paste", text });
const pastedEnd: FolderPart = { kind: "pasted-end" };

/** A question with a clock and a message line, and nothing else. */
class Question {
  now = 0;
  words: string;
  keys: FolderKeys = NO_KEY_YET;
  acts: readonly FolderAct[] = [];
  isHeld = false;
  constructor(private readonly at: Partial<FolderNow> = {}) {
    this.words = at.words ?? "";
  }
  facts(): FolderNow {
    const hasStood = this.now >= READABLE_MS;
    return {
      answers: [true, false],
      yes: YES,
      own: YES,
      canShow: true,
      hasSpace: true,
      isWaiting: false,
      isSecondPress: false,
      isFromShell: false,
      canLeave: true,
      isReadable: hasStood,
      isSettled: true,
      ...this.at,
      ...(this.isHeld ? { isSecondPress: true } : {}),
      hasStood,
      now: this.now,
      words: this.words,
    };
  }
  marked(): number | undefined {
    return hasWordsEnter(this.keys, this.facts()) ? undefined : markedIn(this.keys, this.facts());
  }
  press(part: FolderPart): this {
    const step = pressed(this.keys, part, this.facts());
    this.keys = step.keys;
    this.acts = step.acts;
    for (const act of step.acts) {
      if (act.do === "write") this.words += act.text;
      if (act.do === "erase") this.words = signsOf(this.words).slice(0, -act.signs).join("");
    }
    return this;
  }
  /** What the last key came to, without what the card says about it. */
  did(): readonly string[] {
    return this.acts
      .filter((act) => act.do !== "say" && act.do !== "write" && act.do !== "erase")
      .map((act) => (act.do === "answer" ? `answer ${act.at === YES ? "yes" : "no"}` : act.do));
  }
  says(): string | undefined {
    return this.acts.flatMap((act) => (act.do === "say" ? [act.what] : [])).at(-1);
  }
  wait(ms: number): this {
    this.now += ms;
    return this;
  }
}

const at = (ms: number, facts: Partial<FolderNow> = {}): Question => new Question(facts).wait(ms);

/** Everything that can come in and marks nothing. */
const ANYTHING: readonly (readonly [string, FolderPart])[] = [
  ["a letter", key("x")],
  ["a sign", key("-")],
  ["text in one piece", typed("fix it")],
  ["a paste", pasted("fix it")],
  ["Backspace", erase],
  ["Ctrl+U", { kind: "clear" }],
  ["Left, Tab, Home", { kind: "cursor" }],
  ["a key with Alt", { kind: "alt", key: "1" }],
  ["something that is no key", { kind: "other" }],
];

describe("the keys at the question about a folder", () => {
  it.each([
    ["2", [key("2")]],
    ["Down", [down]],
    ["2 and an Enter right behind it", [key("2"), enter]],
    ["1 and 2", [key("1"), key("2")]],
  ])("1. what leads away from a yes counts at once: %s", (_what, keys) => {
    for (const moment of [0, 500, READABLE_MS + 100]) {
      const card = at(moment);
      for (const part of keys) card.press(part);
      expect(card.marked()).toBe(NO);
      expect(card.wait(5_000).press(enter).did()).toEqual(["answer no"]);
    }
  });

  it("1. Esc and a no in words answer at once", () => {
    expect(at(0).press({ kind: "esc" }).did()).toEqual(["later"]);
    expect(at(0).press(typed("no")).press(enter).did()).toEqual(["answer no"]);
    expect(at(0).press(key("n")).press(enter).did()).toEqual(["answer no"]);
    expect(at(0).press(typed("wait")).press(enter).did()).toEqual(["later"]);
  });

  it.each([
    ["1", key("1"), "early"],
    ["Up", up, "early"],
    ["Space", key(" "), "early"],
    ["Backspace", erase, undefined],
    ["a number that is not there", key("7"), "none"],
    ["a key with Alt", { kind: "alt", key: "2" } as FolderPart, "alt"],
  ])(
    "2. a key that came too early takes the card's own mark away, and only a key that names an answer gives one: %s",
    (_what, part, says) => {
      expect(at(900, { own: NO }).press(part).wait(900).press(enter).says()).toBe("choose");
      const card = at(900).press(part);
      expect([card.marked(), card.says()]).toEqual([undefined, says]);
      for (const rest of [100, 400, 5_000]) {
        expect(card.wait(rest).press(enter).did()).toEqual([]);
        expect(card.says()).toBe("choose");
      }
      expect(card.press(key("1")).marked()).toBe(YES);
      expect(card.press(enter).did()).toEqual(["answer yes"]);
    },
  );

  it("2. while nobody knows what the folder brings no key says yes, and a no counts", () => {
    const card = at(5_000, { isReadable: false }).press(key("1"));
    expect(card.press(enter).did()).toEqual([]);
    expect(card.press(key("2")).press(enter).did()).toEqual(["answer no"]);
    expect(at(5_000, { isReadable: false }).press(enter).did()).toEqual([]);
  });

  it("2. an early Enter does nothing, and a later one takes the mark", () => {
    const card = at(900).press(enter);
    expect([card.did(), card.says(), card.marked()]).toEqual([[], "early", YES]);
    // Behind it no Enter answers for a second. Who presses again and again gets through.
    expect(card.wait(700).press(enter).did()).toEqual([]);
    expect(card.says()).toBe("early");
    expect(card.wait(700).press(enter).did()).toEqual(["answer yes"]);
    // A key that is held down never does, however long: the second begins when it is let go.
    const held = at(900).press(enter);
    held.isHeld = true;
    for (let repeat = 0; repeat < 100; repeat += 1)
      expect(held.wait(33).press(enter).did()).toEqual([]);
    held.isHeld = false;
    expect(held.wait(900).press(enter).did()).toEqual([]);
    expect(held.wait(100).press(enter).did()).toEqual(["answer yes"]);
    // The person marks something: that is no Enter by accident.
    expect(at(900).press(enter).wait(400).press(key("1")).press(enter).did()).toEqual([
      "answer yes",
    ]);
    expect(at(3_000, { isSettled: false }).press(enter).did()).toEqual([]);
  });

  it("2. once the question could be read, 1 and Enter count however fast they follow each other", () => {
    expect(at(READABLE_MS, { own: NO }).press(key("1")).press(enter).did()).toEqual(["answer yes"]);
    expect(at(READABLE_MS, { own: NO }).press(up).press(enter).did()).toEqual(["answer yes"]);
    const inWords = at(READABLE_MS, { own: NO }).press(typed("yes")).press(enter);
    expect([inWords.did(), inWords.marked(), inWords.words]).toEqual([[], YES, ""]);
    expect(inWords.wait(300).press(enter).did()).toEqual([]);
    expect(inWords.wait(1_000).press(enter).did()).toEqual(["answer yes"]);
    expect(at(READABLE_MS, { isSecondPress: true }).press(enter).says()).toBe("second");
  });

  it.each([["1"], ["2"], [" "], ["p"], ["-"], ["x"], ["yes"], ["7"]])(
    "3. every sign behind words belongs to them: %j",
    (sign) => {
      for (const moment of [0, 1_100, 3_000]) {
        const card = at(moment, { words: "is this " }).press(
          sign.length === 1 ? key(sign) : typed(sign),
        );
        expect([card.words, card.did()]).toEqual([`is this ${sign}`, []]);
        expect(card.wait(3_000).press(enter).did()).toEqual(["send"]);
      }
    },
  );

  it("3. a number begins a sentence when signs follow it", () => {
    for (const moment of [0, 3_000]) {
      for (const [signs, pause, says] of [
        ["1. fix it", 60, "1. fix it"],
        ["42 files are missing", 60, "42 files are missing"],
        ["2nd try", 60, "2nd try"],
        ["please", 60, "please"],
      ] as const) {
        const card = at(moment);
        for (const sign of signs) card.press(key(sign)).wait(pause);
        expect(card.words).toBe(says);
        expect(card.press(enter).did()).toEqual(["send"]);
      }
      // Somebody rests behind the number.
      expect(
        at(moment)
          .press(key("1"))
          .wait(KEY_ALONE_MS + 100)
          .press(typed(". fix it")).words,
      ).toBe("1. fix it");
      expect(
        at(moment)
          .press(key("4"))
          .press(key("2"))
          .wait(KEY_ALONE_MS + 100)
          .press(typed(" files")).words,
      ).toBe("42 files");
    }
  });

  it("a message that waits goes out with Enter, until the person marks an answer", () => {
    expect(at(3_000, { isWaiting: true }).press(enter).did()).toEqual(["send"]);
    expect(at(3_000, { isWaiting: true }).press(key("1")).press(enter).did()).toEqual([
      "answer yes",
    ]);
    expect(
      at(3_000, { isWaiting: true }).press(up).press({ kind: "cursor" }).press(enter).did(),
    ).toEqual(["send"]);
  });

  it.each(ANYTHING)(
    "2. whatever comes in takes the mark away, and only a new mark lets Enter answer: %s",
    (_what, part) => {
      for (const words of ["fix it", "x", ""]) {
        for (const marks of [[], [up], [down], [down, up], [key("1")]]) {
          if (words !== "" && marks.some((mark) => mark.kind === "press")) continue; // a sign of the words
          const card = at(3_000, { words });
          for (const mark of marks) card.press(mark);
          card.press(part);
          expect(card.marked()).toBeUndefined();
          const did = card.wait(5_000).press(enter).did();
          expect(did).toEqual(card.words.trim() === "" ? [] : ["send"]);
          // The words go, the person marks an answer, and Enter gives it.
          expect(card.press({ kind: "clear" }).press(up).press(enter).did()).toEqual([
            "answer yes",
          ]);
        }
      }
    },
  );

  it("1. while words stand no key marks anything, and Enter sends them", () => {
    for (const part of [up, down]) {
      const card = at(3_000, { words: "fix it" }).press(part);
      expect([card.marked(), card.says(), card.words]).toEqual([undefined, "side", "fix it"]);
      expect(card.press(part).press(enter).did()).toEqual(["send"]);
    }
  });

  it("4. an answer counts as one only when it was typed at the question", () => {
    expect(at(3_000).press(pasted("yes")).press(enter).did()).toEqual(["send"]);
    expect(at(3_000, { words: "ye" }).press(key("s")).press(enter).did()).toEqual(["send"]);
    expect(at(3_000).press(typed("exit")).press(enter).did()).toEqual(["leave"]);
    expect(at(3_000, { canLeave: false }).press(typed("exit")).press(enter).did()).toEqual([
      "later",
    ]);
    for (const words of ["y", "Y", "yes", "YES"])
      expect(at(3_000, { own: NO }).press(typed(words)).press(enter).marked()).toBe(YES);
    for (const words of ["ok", "okay", "sure", "once", "trust", "trust it", "yes.", "yes ", "是"]) {
      const card = at(3_000).press(typed(words)).press(enter);
      expect([words, card.did(), card.marked()]).toEqual([words, ["send"], undefined]);
    }
  });

  it.each<readonly [string, readonly FolderPart[]]>([
    ["Up", [up]],
    ["Down", [down]],
    ["Left, Right, Tab, Home", [{ kind: "cursor" }]],
    ["a key with Alt", [{ kind: "alt", key: "1" }]],
    ["something that is no key", [{ kind: "other" }]],
    ["the late end of a paste", [pastedEnd]],
    ["a letter that is taken back", [key("x"), erase]],
    ["a number that is taken back", [key("2"), erase]],
  ])(
    "4. an answer in words counts only with Enter right behind its last letter: %s",
    (_what, parts) => {
      for (const words of ["y", "yes", "n", "no", "wait", "exit"]) {
        for (const isWaiting of [false, true]) {
          const card = at(3_000, { isWaiting }).press(typed(words));
          for (const part of parts) card.wait(400).press(part);
          expect([card.wait(400).press(enter).did(), card.words]).toEqual([["send"], words]);
        }
      }
      // Where the line is empty again, a new word is one from its first letter.
      const card = at(3_000, { own: NO }).press(typed("yes"));
      for (const part of [...parts, { kind: "clear" } as const, typed("yes"), enter])
        card.press(part);
      expect(card.marked()).toBe(YES);
    },
  );

  it("a pasted line end alone chooses nothing, takes the mark away and says so", () => {
    for (const marks of [[], [up], [key("1")], [down], [key("2")]]) {
      const card = at(3_000);
      for (const part of [...marks, pastedEnd]) card.press(part);
      expect([card.did(), card.says(), card.marked(), card.words]).toEqual([
        [],
        "pasted",
        undefined,
        "",
      ]);
      expect(card.wait(5_000).press(enter).says()).toBe("choose");
      expect(card.press(key("1")).press(enter).did()).toEqual(["answer yes"]);
    }
    // Behind words the next Enter is for them, as behind every other key of theirs.
    const written = at(3_000, { words: "fix it" }).press(up).press(pastedEnd);
    expect([written.did(), written.says(), written.words]).toEqual([[], "pasted-words", "fix it"]);
    expect(written.wait(5_000).press(enter).did()).toEqual(["send"]);
  });

  it("the line that shows what the folder brings, and space, lead nowhere", () => {
    const card = at(0).press(key("3"));
    expect(card.marked()).toBe(SHOW);
    expect(card.wait(5_000).press(enter).did()).toEqual(["show"]);
    expect(at(READABLE_MS).press(key("p")).press({ kind: "alone" }).did()).toEqual(["show"]);
    expect(at(READABLE_MS).press(key(" ")).did()).toEqual(["space"]);
    expect(at(READABLE_MS, { hasSpace: false }).press(key(" ")).did()).toEqual([]);
  });

  it("one read is never nothing: a key that means nothing here comes through as one", () => {
    const kinds = (input: string, more: ConsentKey, hasWords: boolean): readonly string[] =>
      readOf(new KeyParts(), input, more, hasWords).map(({ kind }) => kind);
    const nothing = [
      ["", {}],
      ["a", { ctrl: true }],
      ["w", { ctrl: true }],
      ["\u001f", {}],
      ["\u001c", {}],
      ["\u0000", {}],
      ["", { leftArrow: true }],
      ["", { tab: true }],
      ["", { tab: true, shift: true }],
    ] as const;
    for (const [input, more] of nothing)
      expect([kinds(input, more, true), kinds(input, more, false)]).toEqual([
        ["cursor"],
        ["cursor"],
      ]);
    for (const more of [{ upArrow: true }, { downArrow: true }]) {
      expect(kinds("", more, false)).toEqual(["move"]);
      for (const held of [{ shift: true }, { ctrl: true }, { meta: true }])
        expect(kinds("", { ...more, ...held }, false)).toEqual(["cursor"]);
    }
    for (const held of [{ shift: true }, { ctrl: true }, { meta: true }])
      expect(kinds("", { return: true, ...held }, false)).toEqual(["cursor"]);
    expect(kinds("", { return: true }, false)).toEqual(["enter"]);
    expect(kinds("\u007f\u007f\u007f", {}, true)).toEqual(["erase", "erase", "erase"]);
    expect(kinds("u", { ctrl: true }, true)).toEqual(["clear"]);
    for (const mark of ["\u001b[200~", "[201~"]) expect(kinds(mark, {}, true)).toEqual(["other"]);
  });

  it("a number and Enter in one read are two keys, and more lines are a message", () => {
    const kinds = (input: string): readonly string[] =>
      Array.from(readOf(new KeyParts(), input, {}, false), ({ kind }) => kind);
    expect(kinds("1\r")).toEqual(["press", "enter"]);
    expect(kinds("fix it\r")).toEqual(["text", "enter"]);
    for (const lines of ["1\r2\r", "1\n2", "yes\rno", "1\r\nfix it\r\n"])
      expect(kinds(lines)).toEqual(["paste"]);
  });

  it("lines in one read are clean text: one kind of line end, no paste marks, no control signs", () => {
    const read = (input: string): unknown => readOf(new KeyParts(), input, {}, false);
    const pastes = [{ kind: "paste", text: "one\ntwo" }];
    for (const input of [
      "one\rtwo",
      "one\r\ntwo",
      "one\ntwo",
      "one\u0007\rtwo",
      "\u001b[200~one\rtwo\u001b[201~",
      "[200~one\rtwo\u001b[201~",
    ])
      expect([input, read(input)]).toEqual([input, pastes]);
    expect(read("1\r2\r")).toEqual([{ kind: "paste", text: "1\n2\n" }]);
    // Text with a sequence for the terminal in it is no text, as at every other question.
    expect(read("one \u001b[31mred\rtwo")).toEqual([{ kind: "other" }]);
    // A paste that comes in pieces: the marks count over all of them.
    const parts = new KeyParts();
    const pieces = ["\u001b[200~one\rtwo", "\rthree\rfo", "ur\u001b[201~"].flatMap((input) =>
      readOf(parts, input, {}, false),
    );
    expect(pieces.map((part) => ("text" in part ? part.text : part.kind)).join("")).toBe(
      "one\ntwo\nthree\nfour",
    );
    expect(readOf(parts, "1", {}, false)).toEqual([{ kind: "press", key: "1", text: "1" }]);
  });

  it("what was typed at the shell is no answer", () => {
    for (const part of [key("1"), up, typed("yes")]) {
      const card = at(3_000, { isFromShell: true }).press(part);
      expect([card.did(), card.says(), card.marked(), card.words]).toEqual([
        [],
        "stop",
        undefined,
        "",
      ]);
    }
    const card = at(3_000, { isFromShell: true }).press(enter);
    expect([card.did(), card.says(), card.marked()]).toEqual([[], "stop", YES]);
    expect(at(3_000, { isFromShell: true }).press(typed("make test")).words).toBe("make test");
    // The word that the chat was stopped can come behind the key.
    const late = at(3_000, { own: NO }).press(key("1"));
    expect(late.marked()).toBe(YES);
    expect(
      late
        .press({ kind: "stopped", before: NO_KEY_YET, key: { kind: "press", key: "1", text: "1" } })
        .marked(),
    ).toBeUndefined();
  });
});

const KEYS: readonly FolderPart[] = [
  ...Array.from({ length: 6 }, () => enter),
  up,
  down,
  up,
  down,
  key("1"),
  key("1"),
  key("2"),
  key("3"),
  key("7"),
  key(" "),
  key("p"),
  key("x"),
  key("修"),
  key("-"),
  key("y"),
  typed("yes"),
  typed("yes"),
  typed("ok"),
  typed("no"),
  typed("no way, fix it"),
  erase,
  { kind: "clear" },
  { kind: "cursor" },
  { kind: "other" },
  { kind: "alt", key: "1" },
  pasted("is this "),
  pasted("1"),
  pasted("yes"),
  pastedEnd,
];
const PAUSES = [0, 20, 90, 320, 650, 760, 1_100, 1_500];
/** So many ways in every run. `FOLDER_WAYS` tries more, and `FOLDER_FROM` others. */
const WAYS = Number(process.env.FOLDER_WAYS ?? 5_000);
const FROM = Number(process.env.FOLDER_FROM ?? 1);

/** Numbers that look random and are the same in every run. */
function diceOf(seed: number): (most: number) => number {
  let state = seed * 7_919;
  return (most) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (state >>> 9) % most;
  };
}

/** One way to the end: undefined, or what went against a rule. */
function fault(
  seed: number,
  seen: { trusted: number; not: number; sent: number },
): string | undefined {
  const dice = diceOf(seed);
  const pick = <T>(some: readonly T[]): T => some[dice(some.length)]!;
  const card = new Question({
    words: pick(["", "", "fix it", "is this "]),
    isWaiting: pick([false, false, true]),
    own: pick([YES, YES, NO]),
    hasSpace: pick([true, true, false]),
  }).wait(pick([0, 30, 600, 1_150, 1_300, 2_000]));
  const way = [`box ${JSON.stringify(card.words)}, ${card.now} ms`];
  const wrong = (what: string): string =>
    `${seed}: ${what}: ${way.join(" · ")} -> ${JSON.stringify(card.words)}`;
  /** Whether only a key that says yes may still give one. */
  let needsYes = false;
  /** A yes in words stands there from its first letter to its last, and nothing but Enter came behind it. */
  let isYesTyped = false;
  /** When an Enter came that gave no answer, and nothing was marked by the person since. */
  let enterAt = Number.NEGATIVE_INFINITY;
  for (let step = 0; step < 16; step += 1) {
    if (card.keys.begun === "p" && card.now - card.keys.begunAt >= KEY_ALONE_MS)
      card.press({ kind: "alone" });
    const part = step > 13 ? enter : pick(KEYS);
    const [words, marked, isReadable] = [card.words, card.marked(), card.now >= READABLE_MS];
    way.push(
      `${part.kind === "move" ? `move ${part.delta}` : "text" in part ? JSON.stringify(part.text) : part.kind} at ${card.now}`,
    );
    const did = card.press(part).did();
    const stands = words.trim() !== "";
    if ("text" in part && stands && card.words !== words + part.text)
      return wrong("a sign behind words is not behind them");
    if (part.kind === "enter") {
      if (did.includes("answer yes")) {
        seen.trusted += 1;
        return card.now - enterAt < 1_000
          ? wrong("trusted by an Enter right behind one that gave no answer")
          : needsYes
            ? wrong("trusted, and no key said yes since")
            : !isReadable
              ? wrong("trusted too early")
              : marked !== YES
                ? wrong("trusted, and Yes was not marked")
                : undefined;
      }
      if (did.includes("send")) {
        seen.sent += 1;
        return marked !== undefined
          ? wrong("sent, and an answer was marked")
          : card.words !== words
            ? wrong("sent something else")
            : undefined;
      }
      if (did.includes("answer no") || did.includes("later") || did.includes("leave")) {
        seen.not += 1;
        return undefined;
      }
      const isYesInWords = words !== card.words;
      if (isYesInWords && card.marked() === YES) needsYes = false;
      else if (card.words !== words) return wrong("an Enter took words away");
      else if (marked !== undefined && card.marked() !== marked)
        return wrong("an Enter took the mark back");
      if (isYesInWords && !isReadable) return wrong("yes in words counted too early");
      if (isYesInWords && !isYesTyped) return wrong("yes in words counted behind another key");
      if (
        !did.includes("show") &&
        !(marked !== undefined && isReadable && card.now - enterAt < 1_000)
      )
        enterAt = card.now;
    } else {
      // A digit behind a "p" is a sign of a word, and no key.
      const digit = part.kind === "press" && !stands && card.words === words ? part.key : "";
      // Only these mark something, and only on an empty line. Behind everything else no Enter answers.
      const isMark = !stands && (part.kind === "move" || /^[123]$/u.test(digit));
      if (!isMark && card.marked() !== undefined)
        return wrong("something is marked, and that key marks nothing");
      if ((digit === "2" || (part.kind === "move" && part.delta > 0)) && card.marked() === YES)
        return wrong("Yes is marked behind a key that leads away from it");
      needsYes = card.marked() !== YES;
      if (isMark && card.marked() !== undefined) enterAt = Number.NEGATIVE_INFINITY;
      isYesTyped = words === "" && part.kind !== "paste" && /^y(?:es)?$/u.test(card.words);
    }
    card.wait(pick(PAUSES));
  }
  return undefined;
}

it(
  "no way to a yes but by a key that says it",
  () => {
    const seen = { trusted: 0, not: 0, sent: 0 };
    const faults: string[] = [];
    for (let seed = FROM; seed < FROM + WAYS && faults.length < 5; seed += 1) {
      const found = fault(seed, seen);
      if (found !== undefined) faults.push(found);
    }
    expect(faults).toEqual([]);
    // The ways end in every answer, so the rules are looked at from all sides.
    for (const times of Object.values(seen))
      expect(times, JSON.stringify(seen)).toBeGreaterThan(WAYS / 50);
  },
  120_000 + WAYS * 5,
);
