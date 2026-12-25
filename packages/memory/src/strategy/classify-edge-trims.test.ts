import { describe, expect, it } from "vitest";
import { classifyMemoryQueryShape } from "./classify.js";

// The query classifier trims each word's edges with linear scans. The patterns these replace
// (/^[^A-Za-z]+|[^A-Za-z]+$/g and /[^\p{L}\p{N}'\u2019]+$/u) backtrack: a word with a long run of punctuation before a
// letter took seconds at 100,000 characters. The scans give the word the patterns gave. Questions are synthetic.

const RUN = 100_000;
const BOUND_MS = 1_000;

describe("query classifier word edges", () => {
  it("a word with a long run of punctuation inside classifies as its short form does, well within a second", () => {
    const short = classifyMemoryQueryShape("Which a.a things");
    const start = performance.now();
    const long = classifyMemoryQueryShape(`Which a${".".repeat(RUN)}a things`);
    const ms = performance.now() - start;
    expect(long.strategy).toBe(short.strategy);
    expect(long.matched).toEqual(short.matched);
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it("names, plurals and possessives read through edge punctuation and astral characters as before", () => {
    const matched = (question: string) => classifyMemoryQueryShape(question).matched;
    expect(matched("Which (Paris) offices?")).toContain(
      "aggregate:set-valued question (plural head noun)",
    );
    expect(matched("Which offices did \u201CParis\u201D open?")).toContain(
      "aggregate:set-valued question (plural head noun)",
    );
    expect(matched("Which office is closest to Paris\u{1F600}?")).not.toContain(
      "aggregate:set-valued question (plural head noun)",
    );
    expect(matched("What is thomas\u2019s favourite drink?!")).not.toContain(
      "aggregate:set-valued question (plural head noun)",
    );
    expect(
      matched("--Vega-- ...Cluster... Helios!! Orion?").some((label) =>
        label.startsWith("entity:name-dense query"),
      ),
    ).toBe(true);
  });
});
