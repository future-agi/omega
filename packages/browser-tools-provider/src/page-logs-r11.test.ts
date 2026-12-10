import { describe, expect, it } from "vitest";

import { redactPageLogConsoleText } from "./page-logs.js";

/**
 * Round 11: four limits of the console redactor are closed: octal escapes, control characters inside a word, Cyrillic and Greek
 * letters that look like Latin ones, and credential words of other languages. Every value is made up and carries the marker `QZ9`.
 * A record "redacts" when no marker survives; each form is also tried stringified once to three times.
 */
const MARK = "QZ9";
const DEPTHS = [0, 1, 2, 3] as const;

function stringifyTimes(text: string, depth: number): string {
  let out = text;
  for (let level = 0; level < depth; level += 1) out = JSON.stringify(out);
  return out;
}

function leakingDepths(text: string): number[] {
  return DEPTHS.filter((depth) => redactPageLogConsoleText(stringifyTimes(text, depth)).includes(MARK));
}

function redactsAtEveryDepth(forms: readonly string[]): void {
  for (const record of forms) {
    it(`redacts ${JSON.stringify(record)} at depths 0 to 3`, () => {
      expect(leakingDepths(record)).toEqual([]);
    });
  }
}

function staysUnchanged(forms: readonly string[]): void {
  for (const line of forms) {
    it(`keeps ${JSON.stringify(line)}`, () => {
      expect(redactPageLogConsoleText(line)).toBe(line);
    });
  }
}

describe("round 11 item 1: octal escapes", () => {
  redactsAtEveryDepth([
    `\\160\\141\\163\\163=${MARK}`, `\\0160\\0141\\0163\\0163=${MARK}`, `\\164oken=${MARK}`, `to\\153en: ${MARK}`, `pass\\167ord=${MARK}`,
    `\\160\\141\\163\\163\\167\\157\\162\\144 = ${MARK}`, `"\\163ecret":"${MARK}"`, `api\\137key=${MARK}`, `token\\075${MARK}`,
  ]);
  staysUnchanged(["it cost \\12 dollars", "path C:\\temp\\160 ok"]);
});

describe("round 11 item 2: control characters inside a word", () => {
  redactsAtEveryDepth([
    `pa\\x01ss=${MARK}`, `tok\\u0007en=${MARK}`, `pa\x01ss=${MARK}`, `tok\x07en=${MARK}`, `pass\x7fword: ${MARK}`, `se\x02cr\x03et=${MARK}`,
    `pa\\u0001ss\\u0002word=${MARK}`, `to\x00ken=${MARK}`, `to\\u0000ken=${MARK}`, `pass\x1fword=${MARK}`, `se\x9fcret=${MARK}`,
  ]);
});

describe("round 11 item 3: Cyrillic and Greek lookalike letters", () => {
  redactsAtEveryDepth([
    `t\u043eken=${MARK}`, `p\u0430ssword=${MARK}`, `s\u0435cret: ${MARK}`, `\u0440\u0430ssw\u043erd=${MARK}`, `\u0455ession=${MARK}`, `t\u043ek\u0435n = ${MARK}`,
    `\u03a4\u03bfken=${MARK}`, `p\u03b1ssword=${MARK}`, `t\\u043eken=${MARK}`, `\u0430pi_key=${MARK}`,
    `pass\u0432ord=${MARK}`.replace("\u0432", "w"),
  ]);
});

describe("round 11 item 4: credential words of other languages", () => {
  const words = [
    "Passwort", "Kennwort", "contrase\u00f1a", "clave", "mot de passe", "senha", "parola", "wachtwoord", "has\u0142o",
    "\u043f\u0430\u0440\u043e\u043b\u044c", "\u0442\u043e\u043a\u0435\u043d", "\u5bc6\u7801", "\u53e3\u4ee4", "\u30d1\u30b9\u30ef\u30fc\u30c9", "\ube44\ubc00\ubc88\ud638",
  ];
  for (const word of words) {
    redactsAtEveryDepth([`${word}: ${MARK}`, `${word}=${MARK}`, `{"${word}":"${MARK}"}`, `${word} ${MARK}`, `${word.toUpperCase()}: ${MARK}`]);
  }
  redactsAtEveryDepth([`Passwort\uff1a${MARK}`, `\u5bc6\u7801\uff1a${MARK}`, `mot_de_passe: ${MARK}`, `Mot de Passe : ${MARK}`, `dbPasswort=${MARK}`, `\u043f\u0430\u0440\u043e\u043b\u044c\uff1a${MARK}`]);
});

describe("round 11: the limits that stay", () => {
  staysUnchanged(["key=QZ9", "refresh=QZ9", "hello world", "caf\u00e9 \u00fcber stra\u00dfe"]);
  it("an escape nested past 8 levels is cut from its first character (round 12 item 1)", () => {
    expect(redactPageLogConsoleText(`%${"25".repeat(8)}74oken=QZ9`)).toBe("[REDACTED]");
  });
  it("the redactor reads one record: a value in the next record is for the page log (page-logs-r12.test.ts)", () => {
    expect(redactPageLogConsoleText("Your token is:")).toBe("Your token [REDACTED]");
    expect(redactPageLogConsoleText(MARK)).toBe(MARK);
  });
  it("keeps the text before the key and cuts after its separator", () => {
    expect(redactPageLogConsoleText("login ok, \u043f\u0430\u0440\u043e\u043b\u044c: QZ9 tail")).toBe("login ok, \u043f\u0430\u0440\u043e\u043b\u044c: [REDACTED]");
    expect(redactPageLogConsoleText("a \\160\\141\\163\\163=QZ9")).toBe("a \\160\\141\\163\\163=[REDACTED]");
  });
});

describe("round 11: cost stays linear", () => {
  const repeat = (unit: string, size: number): string => unit.repeat(Math.max(1, Math.floor(size / unit.length))).slice(0, size);
  const shapes: Record<string, (size: number) => string> = {
    "octal escapes": (size) => repeat("\\160\\141\\163", size),
    "pass with octal escapes and a control": (size) => repeat("pa\\163\x01", size),
    "controls between letters": (size) => repeat("t\x01o\x02k\x03", size),
    "Cyrillic lookalikes": (size) => repeat("\u0440\u0430\u0455\u0455 ", size),
    "foreign words": (size) => repeat("Passwort Kennwort clave senha parola ", size),
    "foreign word then 255-backslash-quote units": (size) => {
      const head = repeat("mot de passe", Math.floor(size / 2));
      const unit = `${"\\".repeat(255)}"`;
      return head + unit.repeat(Math.ceil(size / unit.length)).slice(0, size - head.length);
    },
    "CJK words": (size) => repeat("\u5bc6\u7801\u53e3\u4ee4", size),
  };
  const time = (text: string): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 3; round += 1) {
      let calls = 0;
      const started = performance.now();
      while (performance.now() - started < 20 || calls < 3) {
        redactPageLogConsoleText(text);
        calls += 1;
      }
      best = Math.min(best, (performance.now() - started) / calls);
    }
    return best;
  };
  const RATIO_BOUND = 32;
  for (const [name, make] of Object.entries(shapes)) {
    it(`shape ${name}: the cost of 4096 characters is at most ${RATIO_BOUND} times the cost of 256`, () => {
      const small = make(256);
      const large = make(4096);
      expect(small.length).toBeLessThanOrEqual(256);
      expect(large.length).toBeLessThanOrEqual(4096);
      time(small);
      const smallMs = time(small);
      const largeMs = time(large);
      const ratio = largeMs / Math.max(smallMs, 0.02);
      process.stdout.write(`round 11 linear ${name}: ${smallMs.toFixed(3)} ms at 256, ${largeMs.toFixed(3)} ms at 4096, ratio ${ratio.toFixed(1)}\n`);
      expect(ratio).toBeLessThan(RATIO_BOUND);
      expect(largeMs).toBeLessThan(100);
    });
  }
});
