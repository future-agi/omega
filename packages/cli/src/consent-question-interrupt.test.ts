/** Ctrl-C and Ctrl-D end the command however soon after a change of the window's size they are pressed. */
import { expect, it } from "vitest";
import { CASES, drive, inPseudoTerminal } from "./consent-question.test-helper.js";

inPseudoTerminal(() => {
  it.each(
    [20, 150, 280, 295, 600].flatMap((ms) => [
      ["Ctrl-C", "\\x03", ms] as const,
      ["Ctrl-D", "\\x04", ms] as const,
    ]),
  )(
    "%s (%s) %d ms after the window changed ends the command",
    async (_name, key, ms) => {
      const { raw, installed } = await drive(
        CASES[1]!,
        [80, 40],
        [
          ["resize", 80, 12],
          ["sleep", ms / 1000],
          ["send", key],
          ["wait", "ended with 1", 30],
        ],
      );
      expect(raw).toMatch(/Nothing was installed\.|Aborted with Ctrl\+/u);
      expect(installed).toBe(false);
    },
    100_000,
  );
});
