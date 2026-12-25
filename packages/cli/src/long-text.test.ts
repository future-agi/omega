import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { looksOpaqueOrEgressCapable } from "./chat/approval-gate.js";
import { shellCommandRewritesTests } from "./chat/tui/red-green-shell-writes.js";
import { toolResultBody } from "./chat/tui/tool-card-body.js";
import { normaliseMaskCut, normalisedForDisplay } from "./environment-variable-name.js";

/** The shortest of up to three runs, so one pause of a busy machine does not decide. */
function shortest(run: () => unknown): number {
  let best = Number.POSITIVE_INFINITY;
  for (let round = 0; round < 3; round += 1) {
    const start = performance.now();
    run();
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

/** Four times the text may take about four times as long. Reading it again from every position takes sixteen times. */
function expectTimeToGrowWithLength(
  size: number,
  text: (size: number) => string,
  read: (text: string) => unknown,
): void {
  const [short, long] = [text(size), text(size * 4)];
  const shortTime = shortest(() => read(short));
  expect(shortest(() => read(long))).toBeLessThan(shortTime * 8 + 50);
}

describe("long text in commands, tool cards and display text", { timeout: 120_000 }, () => {
  it("looks for a snapshot update in time that grows with the length of the command", () => {
    expectTimeToGrowWithLength(
      16_000,
      (size) => `npm run ${"snap".repeat(size / 4)}x!`,
      shellCommandRewritesTests,
    );
    expect(shellCommandRewritesTests(`npm run ${"snap".repeat(2_000)}x!`)).toBe(false);
    expect(shellCommandRewritesTests(`npm run ${"snap".repeat(2_000)}x`)).toBe(true);
  });

  it("trims the end of a tool card in time that grows with its length", () => {
    expectTimeToGrowWithLength(
      10_000,
      (size) => `a${" ".repeat(size)}x`,
      (stdout) => toolResultBody("shell", { stdout }),
    );
    expect(toolResultBody("shell", { stdout: "a  x \t\n" })).toEqual(
      toolResultBody("shell", { stdout: "a  x" }),
    );
  });

  it("removes terminal sequences in time that grows with the length of the text", () => {
    for (const unit of ["\u0090", "\u0090\u009b", "\u009d\u009b0"]) {
      expectTimeToGrowWithLength(
        10_000,
        (size) => `a${unit.repeat(size / unit.length)}\u001b[0m b`,
        (text) => normalisedForDisplay(text),
      );
    }
  });

  it("masks a remembered value that a terminal string without an end splits", () => {
    const value = "sample-" + "value-0123456789-0123456789";
    for (const opener of [
      "\u001b]",
      "\u001bP",
      "\u001bX",
      "\u001b^",
      "\u001b_",
      "\u0090",
      "\u0098",
      "\u009d",
      "\u009e",
      "\u009f",
    ]) {
      for (const colour of ["", "\u009b0m", "\u009b0;1m", "\u009b31m"]) {
        const split = `${value.slice(0, 15)}${opener}${colour}${value.slice(15)}\u001b[0m`;
        const shown = normaliseMaskCut(`b ${split} e`, {
          prefixMin: 3,
          remembered: [value],
          max: 200,
        });
        expect(shown, JSON.stringify(opener + colour)).toBe("b [redacted] e");
      }
    }
  });

  it("removes both characters that open a terminal string without an end", () => {
    for (const opener of ["]", "P", "X", "^", "_"]) {
      expect(normalisedForDisplay(`a\u001b${opener}title\u001b[0mb`), opener).toBe("atitleb");
    }
  });
});

describe("the approval check for a shell that runs a command text", () => {
  it("asks when a text follows `-c`, and answers as before when none does", () => {
    for (const command of ["bash -c ls", "bash sh bash -c ls", "sh -x sh -c ls"]) {
      expect(looksOpaqueOrEgressCapable(command), command).toBe(true);
    }
    for (const command of ["bash -c", "sh sh -c", "sh bash -x -c"]) {
      expect(looksOpaqueOrEgressCapable(command), command).toBe(false);
    }
  });
});
