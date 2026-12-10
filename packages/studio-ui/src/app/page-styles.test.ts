// The build leaves out the CSS files esbuild writes for lazy chunks when the page's one stylesheet already holds every input.
import { describe, expect, it } from "vitest";
import { unlinkedStyleCopies } from "../../build/page-styles.mjs";

describe("lazy chunk stylesheets", () => {
  const outputs = {
    "dist/main.css": { inputs: { "src/theme/studio.css": {}, "src/events/events.css": {}, "src/fork/fork.css": {} } },
    "dist/main.js": { inputs: { "src/app/main.tsx": {} } },
    "dist/chunk-a.css": { inputs: { "src/events/events.css": {}, "src/fork/fork.css": {} } },
    "dist/chunk-b.css": { inputs: { "src/fork/fork.css": {}, "src/only-lazy.css": {} } }
  };
  it("names a lazy chunk's CSS file whose every input is in the page's stylesheet", () => {
    expect(unlinkedStyleCopies(outputs, "dist/main.css")).toEqual(["dist/chunk-a.css"]);
  });
  it("keeps one holding a style the page's stylesheet lacks, and never the page's own", () => {
    expect(unlinkedStyleCopies(outputs, "dist/main.css")).not.toContain("dist/chunk-b.css");
    expect(unlinkedStyleCopies(outputs, "dist/main.css")).not.toContain("dist/main.css");
  });
  it("refuses an entry style the build did not write", () => {
    expect(() => unlinkedStyleCopies(outputs, "dist/missing.css")).toThrow(/no output/);
  });
});
