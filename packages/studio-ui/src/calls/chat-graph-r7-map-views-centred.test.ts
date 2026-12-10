// The map head's [Map | Timing | History] (or Timing alone, below 1280 px): each choice's words sit in the middle of its
// 44 px target, and the group sits in the middle of the head's row, not pinned to its top edge. Its choices share the
// .map-view class with the map's own column (story.css), so they set their own row direction.
// The map's own message box says what Chat's composer says ("Message <Agent>", no trailing ellipsis).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = readFileSync(path.join(src, "calls/calls.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const head = readFileSync(path.join(src, "app/MapHead.tsx"), "utf8");
const rule = (selector: string): string => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .filter((match) => match[1]!.split(",").map((part) => part.trim()).includes(selector)).map((match) => match[2]!).join(";");

describe("the map head's views switch", () => {
  it("centres each choice's words in its target and the group in the head's row", () => {
    const choice = rule(".map-timing-toggle .map-view");
    expect(/flex-direction:\s*row/.test(choice), "a choice lays its words out in a row").toBe(true);
    expect(/align-items:\s*center/.test(choice), "a choice centres its words").toBe(true);
    expect(/align-self:\s*center/.test(rule(".map-timing-toggle")), "the group sits in the middle of the row").toBe(true);
  });

  it("words the map's message box as Chat's composer: Message <Agent>, no ellipsis", () => {
    expect(head.includes("placeholder={`Message ${agent}`}"), "the map box's placeholder").toBe(true);
  });
});
