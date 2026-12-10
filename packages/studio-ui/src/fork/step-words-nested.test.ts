// A step's id in words, as its card names it: a step inside a nested graph is named by its own last segment, never as
// "Research:deep".
import { describe, expect, it } from "vitest";
import { editWords, runVersionName, stepWords } from "./fork-name.js";

describe("a step's id in words", () => {
  it("names a nested step by its own segment", () => {
    expect(stepWords("research:deep")).toBe("Deep");
    expect(stepWords("review:fetch_docs")).toBe("Fetch docs");
    expect(stepWords("outer/inner")).toBe("Inner");
    expect(stepWords("research")).toBe("Research");
    expect(stepWords("fetch-docs")).toBe("Fetch docs");
    expect(stepWords("__start__")).toBe("Input");
    expect(stepWords("research:")).toBe("Research");
  });

  it("names a fork edited in a nested step by that step", () => {
    expect(editWords([{ key: "research:deep.content", value: 1 }], ["research:deep"])).toBe("content changed at Deep");
    expect(runVersionName({ relation: "fork", editedNodeIds: ["research:deep"] })).toBe("Fork: edited at Deep");
  });
});
