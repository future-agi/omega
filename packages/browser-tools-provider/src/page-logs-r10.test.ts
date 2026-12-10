import { describe, expect, it } from "vitest";

import { redactPageLogConsoleText } from "./page-logs.js";

/**
 * Round 10: lower-case glued credential names (`usersid`, `dbpass`, `awskey`) with every separator the key grammar knows and with a
 * blank, the `Key` endings that round 8 redacted, one cost shape over the bound, and two-byte ESC escapes as separators. Every value is
 * made up and carries the marker `QZ9`. A record "redacts" when no marker survives; each form is also tried stringified once to three
 * times, as the console shows nested values. The items are the numbered items of the round-10 task.
 */
const MARK = "QZ9";

function stringifyTimes(text: string, depth: number): string {
  let out = text;
  for (let level = 0; level < depth; level += 1) out = JSON.stringify(out);
  return out;
}

const DEPTHS = [0, 1, 2, 3] as const;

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

describe("round 10 item 1: lower-case glued names with the separators of the key grammar", () => {
  redactsAtEveryDepth([
    `["usersid","${MARK}"]`, `setDbpass("${MARK}")`, `dbpass,${MARK}`, `awskey(${MARK})`, `sshkey, ${MARK}`, `adminpass|${MARK}`, `usersid∶${MARK}`, `dbpass → ${MARK}`,
    `dbpass;${MARK}`, `dbpass&${MARK}`, `dbpass+${MARK}`, `dbpass=>${MARK}`, `dbpass->${MARK}`, `dbpass>${MARK}`, `dbpass=${MARK}`, `dbpass:${MARK}`,
    `dbpass&#58;${MARK}`, `dbpass&#x3a;${MARK}`, `dbpass&colon;${MARK}`, `dbpass&equals;${MARK}`, `dbpass%3A${MARK}`, `dbpass%3D${MARK}`, `dbpass%253A${MARK}`, `dbpass-&gt;${MARK}`,
    `"dbpass" , "${MARK}"`, `dbpass\\",${MARK}`, `awskey→${MARK}`, `usersid»${MARK}`, `masterkey、${MARK}`, `sshkey (${MARK})`, `{'adminpass',${MARK}}`,
  ]);
});

describe("round 10 item 2: a blank after a lower-case glued name is a separator", () => {
  redactsAtEveryDepth([
    `dbpass ${MARK}`, `awskey ${MARK}`, `usersid ${MARK}`, `AWSkey ${MARK}`, `console.log("dbpass", "${MARK}")`, `console.log("dbpass", ${JSON.stringify(MARK)})`, `sshkey  ${MARK}`, `adminpass\\ ${MARK}`,
  ]);
  it("the prose that reads as a key is redacted from the blank on", () => {
    expect(redactPageLogConsoleText("the monkey sat on the donkey")).toBe("the monkey [REDACTED]");
    expect(redactPageLogConsoleText("hotkey fired")).toBe("hotkey [REDACTED]");
  });
  staysUnchanged(["SIDEBAR x", "PASSPORT y", "OTPLIB z", "myKeyboard x", "PWA installed ok", "keyboard shortcut", "ping the server", "pinned version"]);
});

describe("round 10 item 3: Key endings round 8 redacted", () => {
  redactsAtEveryDepth([
    `primary_key=${MARK}`, `primary-key: ${MARK}`, `primary_key ${MARK}`, `primary_KEY=${MARK}`, `onKey ${MARK}`, `handleKey(${MARK})`, `primary_key_id=${MARK}`,
    `onKeyDown=${MARK}`, `handleKeyPress: ${MARK}`, `onKey=${MARK}`, `handleKey=${MARK}`,
  ]);
  staysUnchanged(["myKeyboard x", "keyboard shortcut"]);
});

describe("round 10 item 4: one cost shape over the bound", () => {
  const ESCAPE8 = "%2525252525252541";
  const words = (unit: string, size: number): string => unit.repeat(Math.max(1, Math.min(85, Math.floor(size / 2 / unit.length))));
  const units = (text: string, size: number): string => {
    const unit = `${"\\".repeat(255)}"`;
    return text + unit.repeat(Math.ceil((size - text.length) / unit.length)).slice(0, Math.max(0, size - text.length));
  };
  const shapes: Record<string, (size: number) => string> = {
    "pwd x85 then 255-backslash-quote units": (size) => units(words("pwd", size), size),
    "pwd x85 then units and the 8-level escape": (size) => units(words("pwd", size), size - ESCAPE8.length) + ESCAPE8,
    "pwd x85 with fillers then units and the 8-level escape": (size) => units(words("pwdㅤ", size), size - ESCAPE8.length) + ESCAPE8,
    "pwd x85 with ANSI escapes then units and the 8-level escape": (size) => units(words("pwd\x1b[1m", size), size - ESCAPE8.length) + ESCAPE8,
    "pwd x85 with entities then units": (size) => units(words("pwd&NegativeThinSpace;", size), size),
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
      process.stdout.write(`round 10 linear ${name}: ${smallMs.toFixed(3)} ms at 256, ${largeMs.toFixed(3)} ms at 4096, ratio ${ratio.toFixed(1)}\n`);
      expect(ratio).toBeLessThan(RATIO_BOUND);
      expect(largeMs).toBeLessThan(100);
    });
  }
  it("a key followed by a long run of backslash-quote units still redacts the value", () => {
    for (const count of [1, 5, 40, 300]) {
      const record = `token${"\\\"".repeat(count)}:${MARK}`;
      expect(redactPageLogConsoleText(record)).not.toContain(MARK);
    }
  });
});

describe("round 10 item 5: two-byte ESC escapes are separators", () => {
  redactsAtEveryDepth([
    `\x1bMpw ${MARK}`, `\x1bcsid ${MARK}`, `x\x1bDpw=${MARK}`, `x\x1bEsid ${MARK}`, `x\x1bHpw ${MARK}`, `\\x1bMpw ${MARK}`, `\\u001bcsid ${MARK}`, `\x1b7pw=${MARK}`, `\x1b=sid ${MARK}`,
    // `pin` is read only after a non-letter, so these records leak unless the escape is a separator.
    `\x1bMpin ${MARK}`, `x\x1bcpin ${MARK}`, `\x1bEpin ${MARK}`, `\x1bHpin=${MARK}`, `\x1bDpin: ${MARK}`, `\\x1bMpin ${MARK}`, `\\u001bcpin ${MARK}`,
  ]);
  staysUnchanged(["\x1bMplain line", "x\x1bc ok", "\x1b[1mbold\x1b[0m text"]);
});

describe("round 10: prose and names that earlier rounds pinned unchanged, now read", () => {
  // The lower-case glued word with a blank (item 2) and the `Key` endings (item 3) over-redact these lines, as the rulings accept. Each keeps what stands before the name.
  const read: readonly (readonly [string, string])[] = [
    ["the monkey sat on the donkey", "the monkey [REDACTED]"],
    ["hotkey fired", "hotkey [REDACTED]"],
    ["keyboard key pressed, keycode 13, hotkey fired", "keyboard key pressed, keycode 13, hotkey [REDACTED]"],
    ["bypass the proxy and compass north", "bypass [REDACTED]"],
    ["compass bypass passed and passing the passage", "compass [REDACTED]"],
    ["onKeyDown handler attached", "onKeyDown [REDACTED]"],
    ["handleKeyPress fired for Enter", "handleKeyPress [REDACTED]"],
    ["keydown on onKeyUp listener", "keydown on onKeyUp [REDACTED]"],
    ["primary_key_id was set to 7", "primary_key_id [REDACTED]"],
  ];
  for (const [line, expected] of read) {
    it(`reads ${JSON.stringify(line)}`, () => {
      expect(redactPageLogConsoleText(line)).toBe(expected);
    });
  }
});
