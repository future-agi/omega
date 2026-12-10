import { afterAll, describe, expect, it } from "vitest";

import { advanceConsoleValueWait, redactPageLogConsoleRecord, type ConsoleValueWait } from "./page-logs.js";
import { loadPinnedOracle } from "./page-logs-r19-oracles.test-support.js";

/**
 * Round 12 (W3): a scheme word or a key pattern, a C0 control character, a blank, then a terminal string control (OSC, DCS, APC, PM) that carries a
 * secret, with no backslash anywhere, must not export the payload. The markers are synthetic: `QZ9OSC` and `QZ9TOKEN`.
 */
const C0 = Array.from({ length: 0x1f }, (_, index) => String.fromCharCode(index + 1)).filter((character) => !"\t\n\r".includes(character));
const LEADS = ["Bearer", "Authorization:", "token=", "Authorization: Bearer", "x-api-key:", "password:"];
const BODY = "QZ9OSC";
const SEQUENCES: Readonly<Record<string, string>> = {
  "OSC BEL": `\x1b]0;${BODY}\x07`,
  "OSC ST": `\x1b]0;${BODY}\x1b\\`,
  "OSC C1 ST": `\x1b]0;${BODY}\x9c`,
  "OSC unterminated": `\x1b]0;${BODY}`,
  "DCS ST": `\x1bP${BODY}\x1b\\`,
  "DCS unterminated": `\x1bP${BODY}`,
  "APC ST": `\x1b_${BODY}\x1b\\`,
  "APC unterminated": `\x1b_${BODY}`,
  "PM ST": `\x1b^${BODY}\x1b\\`,
  "PM unterminated": `\x1b^${BODY}`,
};

function kept(text: string): string { return redactPageLogConsoleRecord(text).text; }

// Round 12c: every case is also a kept-text differential against the pinned round 10 oracle: HEAD keeps no marker that round 10's kept text lacks.
const r10 = await loadPinnedOracle("r10");
afterAll(() => r10.dispose());
const MARKERS = [BODY, "QZ9TOKEN"];
function keptNoMoreThanR10(text: string): void {
  const head = kept(text);
  const base = r10.module.redactPageLogConsoleRecord(text).text;
  for (const marker of MARKERS) if (!base.includes(marker)) expect(head, `${JSON.stringify(text)} kept ${marker} that round 10 withheld`).not.toContain(marker);
}

describe("round 12: a control character and a blank before a string control keep no payload", () => {
  for (const lead of LEADS) {
    for (const control of C0) {
      for (const [name, sequence] of Object.entries(SEQUENCES)) {
        for (const shape of ["control blank", "blank control", "control only"]) {
          const gap = shape === "control blank" ? `${control} ` : shape === "blank control" ? ` ${control}` : control;
          const text = `${lead}${gap}${sequence}`;
          it(`${JSON.stringify(text)} (${name})`, () => { expect(kept(text)).not.toContain(BODY); keptNoMoreThanR10(text); });
          const tail = `${text}tail`;
          it(`${JSON.stringify(tail)} (${name}, tail)`, () => { expect(kept(tail)).not.toContain(BODY); keptNoMoreThanR10(tail); });
        }
      }
    }
  }
});

describe("round 12: the string control in the next record while the first awaits", () => {
  for (const lead of LEADS) {
    for (const control of C0) {
      for (const [name, sequence] of Object.entries(SEQUENCES)) {
        const first = `${lead}${control} `;
        const second = `${control} ${sequence}`;
        it(`${JSON.stringify(first)} then ${JSON.stringify(second)} (${name})`, () => {
          const wait: ConsoleValueWait = { consoleAwaitingValue: undefined };
          const one = advanceConsoleValueWait(wait, "log", first, 0);
          const two = advanceConsoleValueWait(wait, "log", second, 10);
          const shown = [one.record.text, two.withheld ? "[REDACTED]" : two.record.text].join("\n");
          expect(shown).not.toContain(BODY);
          const baseWait: ConsoleValueWait = { consoleAwaitingValue: undefined };
          const baseOne = r10.module.advanceConsoleValueWait(baseWait, "log", first, 0);
          const baseTwo = r10.module.advanceConsoleValueWait(baseWait, "log", second, 10);
          const baseShown = [baseOne.record.text, baseTwo.withheld ? "[REDACTED]" : baseTwo.record.text].join("\n");
          for (const marker of MARKERS) if (!baseShown.includes(marker)) expect(shown).not.toContain(marker);
        });
      }
    }
  }
});
