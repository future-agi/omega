import { expect } from "vitest";

/** The best time of `run` for a short text and for one eight times as long: it grows with the length, not with its square. */
export async function expectGrowthWithLength(
  run: (size: number) => unknown,
  size: number,
): Promise<void> {
  const time = async (length: number): Promise<number> => {
    const started = performance.now();
    await run(length);
    return performance.now() - started;
  };
  const short = Math.min(await time(size), await time(size), await time(size));
  // Another process can slow one try down; the growth has to show in one of three.
  let long = await time(size * 8);
  for (let tries = 1; tries < 3 && long >= short * 16 + 50; tries += 1)
    long = Math.min(long, await time(size * 8));
  expect(long).toBeLessThan(short * 16 + 50);
}
