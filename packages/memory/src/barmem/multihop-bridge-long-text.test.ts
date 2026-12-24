import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { parseMultiHopPlan } from "./multihop-bridge.js";

const isMultiHop = (query: string): boolean => parseMultiHopPlan(undefined, query, 3).isMultiHop;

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

describe("the multi-hop reading of a question when the model gave no plan", {
  timeout: 120_000,
}, () => {
  it("takes time that grows with the length of the question", () => {
    for (const end of ["?", ""]) {
      expectTimeToGrowWithLength(
        20_000,
        (size) => `${"who born ".repeat(size / 9)}${end}`,
        isMultiHop,
      );
    }
  });

  it("reads each question of the text, up to its own question mark", () => {
    expect(isMultiHop("Quick question? Who founded the company and where is it?")).toBe(true);
    expect(
      isMultiHop("Can you help? Which city was the person who wrote Dune born in, and is it large"),
    ).toBe(true);
    expect(isMultiHop("who workshopped it and is here")).toBe(true);
    expect(isMultiHop("Who founded the company? Where is it?")).toBe(false);
  });
});
