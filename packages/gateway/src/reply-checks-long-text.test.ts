import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { dropAttachedClaim } from "./files.js";

/** The best of three times for one text; one run is enough when it is already slow. */
async function bestTime(run: (text: string) => unknown, text: string): Promise<number> {
  let best = Number.POSITIVE_INFINITY;
  for (let round = 0; round < 3 && (round === 0 || best < 500); round += 1) {
    const start = performance.now();
    await run(text);
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

/** Eight times the text may take about eight times as long. The bound leaves room for a busy machine. */
async function expectGrowsWithLength(
  run: (text: string) => unknown,
  make: (repeats: number) => string,
  repeats: number,
): Promise<void> {
  const small = await bestTime(run, make(repeats / 2));
  const large = await bestTime(run, make(repeats * 4));
  expect(large).toBeLessThan(small * 24 + 150);
}

const drop = (text: string) => dropAttachedClaim(text, [{ filename: "a.pdf" }]);

describe("dropAttachedClaim on a long reply", () => {
  it(
    "takes time in proportion to the length of the reply",
    () => expectGrowsWithLength(drop, (repeats) => `Look${"!".repeat(repeats)}x`, 12_288),
    60_000,
  );

  it("keeps a mark that opens the reply with the sentence it stands in", () => {
    expect(drop("!The chart a.pdf is attached.")).toBe("");
    expect(drop("!a.pdf is attached. Done.")).toBe("Done.");
    expect(drop("Up 4.5 points?! a.pdf is attached... Done")).toBe("Up 4.5 points?! Done");
    expect(drop("? The chart a.pdf is attached. Done.")).toBe("Done.");
    expect(drop("!! a.pdf is attached. Done.")).toBe("!! Done.");
  });
});
