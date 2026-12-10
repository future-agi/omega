import { describe, expect, it } from "vitest";
import { createOmegaSpeechTextSegmenter } from "./speech-text-segmenter.js";

/** Feed `deltas` one at a time and collect what the segmenter releases after each, then at the end. */
function run(deltas: readonly string[], options?: Parameters<typeof createOmegaSpeechTextSegmenter>[0]) {
  const segmenter = createOmegaSpeechTextSegmenter(options);
  const released = deltas.map((delta) => segmenter.push(delta));
  return { released, end: segmenter.finish() };
}

describe("createOmegaSpeechTextSegmenter", () => {
  it("releases a sentence once the text after its full stop arrives", () => {
    const { released, end } = run(["The Soma branch opens", " at 10:00 today.", " It closes", " at 20:00."]);
    expect(released).toEqual([[], [], ["The Soma branch opens at 10:00 today."], []]);
    expect(end).toEqual(["It closes at 20:00."]);
  });

  it("does not cut inside a number, a time or a decimal", () => {
    const { released, end } = run(["It costs $3.", "50 and opens at 10:", "00. Bring", " a card."]);
    expect(released.flat()).toEqual(["It costs $3.50 and opens at 10:00."]);
    expect(end).toEqual(["Bring a card."]);
  });

  it("cuts after question marks, exclamation marks, closing quotes and line breaks", () => {
    const { released, end } = run(["Are you open today? Yes!", " She said \"come by.\" Then", " we went home\nand slept"], { minChars: 1 });
    expect(released).toEqual([["Are you open today?"], ["Yes!", "She said \"come by.\""], ["Then we went home"]]);
    expect(end).toEqual(["and slept"]);
  });

  it("joins a sentence shorter than minChars to the next one", () => {
    const { released, end } = run(["Sure. The Soma branch opens at ten. ", "Ok."], { minChars: 12 });
    expect(released.flat()).toEqual(["Sure. The Soma branch opens at ten."]);
    expect(end).toEqual(["Ok."]);
  });

  it("in clause mode also cuts after commas, semicolons and colons", () => {
    const { released, end } = run(["First, check the branch hours; then call ahead: it helps."], { boundary: "clause", minChars: 1 });
    expect(released.flat()).toEqual(["First,", "check the branch hours;", "then call ahead:"]);
    expect(end).toEqual(["it helps."]);
  });

  it("cuts a long run without punctuation at the last space before maxChars", () => {
    const words = "word ".repeat(30);
    const { released, end } = run([words], { maxChars: 40 });
    expect(released.flat().length).toBe(3);
    for (const segment of released.flat()) expect(segment.length).toBeLessThanOrEqual(40);
    expect([...released.flat(), ...end].join(" ")).toBe(words.trim());
  });

  it("speaks nothing for whitespace, and finish() releases the rest once", () => {
    const segmenter = createOmegaSpeechTextSegmenter();
    expect(segmenter.push("   ")).toEqual([]);
    expect(segmenter.finish()).toEqual([]);
    expect(segmenter.push("late")).toEqual([]);
    expect(segmenter.finish()).toEqual([]);
  });

  it("takes your own split function", () => {
    const split = (pending: string, complete: boolean) => (complete ? pending.length : pending.lastIndexOf("|") + 1);
    const { released, end } = run(["a|b", "|c"], { split });
    expect(released).toEqual([["a|"], ["b|"]]);
    expect(end).toEqual(["c"]);
  });

  it("refuses a split function that returns more than it was given", () => {
    const segmenter = createOmegaSpeechTextSegmenter({ split: (pending) => pending.length + 1 });
    expect(() => segmenter.push("abc")).toThrow(RangeError);
  });

  it("refuses minChars and maxChars that are not positive integers, or a maxChars below minChars", () => {
    expect(() => createOmegaSpeechTextSegmenter({ minChars: -1 })).toThrow(RangeError);
    expect(() => createOmegaSpeechTextSegmenter({ maxChars: 0 })).toThrow(RangeError);
    expect(() => createOmegaSpeechTextSegmenter({ minChars: 50, maxChars: 10 })).toThrow(RangeError);
  });
});
