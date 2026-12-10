import { expect, it } from "vitest";
import { loadHtml } from "./document-loaders.js";

/** Times loadHtml end to end, including the sanitizer and node reader it calls, whatever it returns or throws. */
function timeLoad(html: string): number {
  const start = performance.now();
  try {
    loadHtml(html);
  } catch {
    // A typed refusal is fine here; only the time matters.
  }
  return performance.now() - start;
}

const shapes: ReadonlyArray<readonly [string, (n: number) => string]> = [
  ["a tag with many quoted attributes and no closing '>'", (n) => "<p>kept</p><a" + ' x="y"'.repeat(n) + " text"]
];

for (const [name, build] of shapes) {
  it(`loadHtml stays fast end to end on ${name}`, () => {
    const small = timeLoad(build(4_000));
    const large = timeLoad(build(40_000));
    expect(large).toBeLessThan(3_000);
    expect(large).toBeLessThan(Math.max(30 * small, 300));
  }, 60_000);
}

it("loadHtml keeps a titlebar element's text next to a following sibling", () => {
  const [doc] = loadHtml("<main><titlebar>X</titlebar><p>A</p></main>");
  expect(doc!.pageContent).toContain("X");
  expect(doc!.pageContent).toContain("A");
});
