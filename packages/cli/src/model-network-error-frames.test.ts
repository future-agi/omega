import { describe, expect, it } from "vitest";
import { stackFrames } from "./model-network-error.js";

// stackFrames told internal frames apart with this pattern before. It is kept here only as the oracle the scan is
// compared with; on a long frame with many "(" in it, it takes quadratic time.
const PREVIOUS_INTERNAL_FRAME =
  /(?:\(|at (?:async )?)(?:node:|.*[\\/]node_modules[\\/]|.*[\\/]packages[\\/][^\\/]+[\\/](?:dist|src)[\\/])/u;

const TOP = "    at first (node:internal/process/task_queues:95:5)";
const MINE = "    at mine (/home/me/app.js:3:7)";

/**
 * What stackFrames shows for a stack of an internal top frame, `frame`, then a frame of the caller's own. When `frame`
 * is internal, the caller's frame is the one shown after the top; otherwise `frame` is.
 */
function shownSecond(frame: string): string {
  const error = new Error("boom");
  error.stack = `Error: boom\n${TOP}\n${frame}\n${MINE}`;
  const shown = stackFrames(error);
  expect(shown).toHaveLength(3);
  return shown[1]!;
}
const expectedSecond = (frame: string): string =>
  PREVIOUS_INTERNAL_FRAME.test(frame) ? MINE : frame;

/** Every string of 0 to `maxLength` symbols drawn from `alphabet`. */
function* allStrings(alphabet: readonly string[], maxLength: number): Generator<string> {
  let layer = [""];
  yield "";
  for (let length = 1; length <= maxLength; length += 1) {
    const next: string[] = [];
    for (const prefix of layer) for (const symbol of alphabet) next.push(prefix + symbol);
    yield* next;
    layer = next;
  }
}

/** A small fixed-seed generator (mulberry32), so every run draws the same strings. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// A frame is a line of the stack that starts with white space and "at "; `\r`, U+2028 and U+2029 can sit inside one.
const LEADS = ["    at ", "\r at ", "\u2028at "];
const PIECES = [
  "(",
  "at ",
  "async ",
  "node:",
  "/node_modules/",
  "/packages/",
  "x",
  "/src/",
  "/dist/",
  "/",
  "\\",
  "\r",
  "\u2028",
  "\u2029",
  " ",
];
const LETTERS = [
  "(",
  ")",
  "a",
  "t",
  " ",
  "s",
  "y",
  "n",
  "c",
  "o",
  "d",
  "e",
  ":",
  "/",
  "\\",
  "\r",
  "\u2028",
  "\u2029",
  "_",
  "m",
  "u",
  "l",
  "p",
  "k",
  "g",
  "r",
  "i",
  "x",
];

describe("stackFrames: which frames are internal", () => {
  it("keeps the previous answers on frames with line ends inside them", () => {
    for (const [frame, internal] of [
      ["    at x\r (/a/node_modules/b)", true], // the "(" on the second line starts the path
      ["    at f (/packages/x\ry/src/z.js:1:1)", true], // a package name may run past a line end
      ["    at z\r/packages/a\r(b/src/node_modules/", true], // the package match would hold the slash node_modules starts at
      ["    at x\r/a/node_modules/b", false], // no "(" or "at " before the path on its line
      ["    at async node:internal/x", true],
      ["\u2028at (node:fs)", true],
      ["    at async /packages/a/dist/x.js", true],
      ["    at mine (/home/me/packages/app/lib/x.js:1:1)", false],
    ] as const) {
      expect(PREVIOUS_INTERNAL_FRAME.test(frame), JSON.stringify(frame)).toBe(internal);
      expect(shownSecond(frame), JSON.stringify(frame)).toBe(internal ? MINE : frame);
    }
  });

  it("gives the previous answer for every frame of up to 4 pieces after each lead", () => {
    let compared = 0;
    const differ: string[] = [];
    for (const lead of LEADS) {
      for (const body of allStrings(PIECES, 4)) {
        const frame = lead + body;
        compared += 1;
        if (shownSecond(frame) !== expectedSecond(frame) && differ.length < 5)
          differ.push(JSON.stringify(frame));
      }
    }
    expect(compared).toBe(3 * 54_241);
    expect(differ).toEqual([]);
  }, 30_000);

  it("gives the previous answer for 150,000 seeded frames mixing pieces and single characters", () => {
    const random = seeded(233);
    const symbols = [...PIECES, ...LETTERS];
    const differ: string[] = [];
    let internal = 0;
    for (let n = 0; n < 150_000; n += 1) {
      let frame = LEADS[Math.floor(random() * LEADS.length)]!;
      const length = Math.floor(random() * 16);
      for (let i = 0; i < length; i += 1) frame += symbols[Math.floor(random() * symbols.length)]!;
      if (PREVIOUS_INTERNAL_FRAME.test(frame)) internal += 1;
      if (shownSecond(frame) !== expectedSecond(frame) && differ.length < 5)
        differ.push(JSON.stringify(frame));
    }
    expect(differ).toEqual([]);
    // The comparison can fail both ways: many frames are internal and many are not.
    expect(internal).toBeGreaterThan(15_000);
    expect(internal).toBeLessThan(135_000);
  }, 30_000);

  it("reads a 100,000-character frame within a second, however its parentheses and line ends fall", () => {
    // Written out, not read from the previous pattern, which takes seconds on the first frame.
    for (const [body, internal] of [
      ["(a".repeat(50_000), false],
      ["(a\r".repeat(33_334), false],
      ["(/packages/a\r".repeat(7_700), false], // no /dist/ or /src/ after any package name
      ["at /x\u2028".repeat(14_286), false],
      [`${"(a".repeat(50_000)}(/node_modules/`, true],
    ] as const) {
      const frame = `    at ${body}`;
      const started = performance.now();
      expect(shownSecond(frame)).toBe(internal ? MINE : frame);
      expect(performance.now() - started).toBeLessThan(1_000);
    }
  });
});
